import type { Server, CallToolResult, Transport } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import type { Readable, Writable } from "node:stream";
import fs from "node:fs";
import { createHash } from "node:crypto";
import { withInvocationTelemetry, type InvocationReceiptSink } from "../telemetry/invocation.js";
import os from "node:os";
import path from "node:path";
import { withSourceMeasurementOperation } from "@satori-code/core";
import {
    createRootMutationLeasePort,
    createStorageMaintenanceReaderGuard,
    resolveRuntimeOwnerStateDir,
} from "@satori-code/core/integration";
import {
    DEFAULT_MAX_STORAGE_GIB,
    DEFAULT_WORKTREE_IDLE_DAYS,
    runPublicationStorageMaintenance,
} from "@satori-code/core/storage-maintenance";
import type { ContextMcpConfig, IndexFingerprint } from "../config.js";
import { CapabilityResolver } from "../core/capabilities.js";
import {
    SearchContinuationCoordinator,
    SearchContinuationCoordinatorPool,
    ToolHandlers,
} from "../core/handlers.js";
import {
    RootMutationRuntime,
    createSharedPublicationRuntime,
    type SharedPublicationRuntime,
} from "@satori-code/core/integration";
import {
    RuntimeOwnerRegistry,
    buildRuntimeOwnerIdentityFromConfig,
} from "../core/runtime-owner.js";
import {
    createSessionWorkspacePolicy,
    type SessionWorkspacePolicy,
} from "../core/session-workspace-policy.js";
import {
    SESSION_WORKSPACE_AGENT_GUIDANCE,
    SESSION_WORKSPACE_ROOTS_MAX,
    WorkspaceAuthorizationError,
    hasExplicitSessionWorkspaceRoots,
    resolveAllowBroadRoots,
    resolveSessionWorkspaceRoots,
} from "../core/session-workspace-roots.js";
import { SyncManager, type SyncSourceObservationCheckpoint } from "../core/sync.js";
import type { SourceObservationDriver } from "../core/source-observation-driver.js";
import { resolveSingleSessionLateOnExecutionPlan } from "./lateon-execution-plan.js";
import type { LateOnExecutionPlanObservation } from "./lateon-reranker.js";
import { getMcpToolList, isDirectMcpToolEnabled, resolveMcpTool, toolRegistry } from "../tools/registry.js";
import { normalizeToolArgumentsForTool } from "../tools/input-normalization.js";
import { parseContinueSearchRequest } from "../tools/continue_search.js";
import { CODEMODE_AGENT_GUIDANCE, FULL_PROFILE_GUIDANCE } from "../codemode/tool-guide.js";
import { createDownstreamClientPool, type DownstreamClientPool } from "../codemode/downstream.js";
import type {
    McpTool,
    MissingProviderConfigIssue,
    ProviderBackedOperation,
    ToolContext,
    ToolResponse,
} from "../tools/types.js";
import { createLocalOnlyContext, ProviderRuntime, type NativeProviderSourceObservations } from "./provider-runtime.js";
import { SHARED_RUNTIME_MAX_PENDING_REQUESTS } from "./shared-runtime-identity.js";
import { parseNativeSessionState, type NativeSessionState } from "./native-session-state.js";
import { NativeSessionServer } from "./native-session-transport.js";
import {
    encodeSearchResultSetCheckpoint, decodeSearchResultSetCheckpoint,
    type SearchContinuationOwnerBinding,
} from "../core/search-result-set-cache.js";

export type ServerRunMode = "mcp" | "cli" | "postflight" | "host";

type SessionOptions = {
    autoIndexOnStart?: boolean;
    compactToolProfile?: boolean;
    nativeState?: NativeSessionState;
};

export {
    SESSION_WORKSPACE_ROOTS_MAX,
    hasExplicitSessionWorkspaceRoots,
    resolveAllowBroadRoots,
    resolveSessionWorkspaceRoots,
};

export function createSessionWorkspacePolicyFromEnv(env: NodeJS.ProcessEnv): SessionWorkspacePolicy {
    return createSessionWorkspacePolicy({
        roots: resolveSessionWorkspaceRoots(env),
        homeDirectory: os.homedir(),
        stateRoot: env.SATORI_STATE_ROOT ?? path.join(env.HOME ?? os.homedir(), ".satori"),
        allowBroadRoots: resolveAllowBroadRoots(env),
        allowImplicitBroadContainerRoot: !hasExplicitSessionWorkspaceRoots(env),
    });
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function isMissingProviderConfigIssue(
    value: ToolContext | MissingProviderConfigIssue,
): value is MissingProviderConfigIssue {
    return "code" in value && value.code === "MISSING_PROVIDER_CONFIG";
}

function workspaceIndexRequests(
    workspacePolicy: SessionWorkspacePolicy,
    providerRuntime: ProviderRuntime,
): Pick<ProviderRuntime, "requestAutomaticCreate" | "requestAutomaticReindex"> {
    const indexRoot = (codebasePath: string): string | undefined => {
        try {
            return workspacePolicy.authorizeRoot(codebasePath).canonicalPath;
        } catch {
            return undefined;
        }
    };
    return {
        requestAutomaticCreate: (codebasePath) => {
            const root = indexRoot(codebasePath);
            return root !== undefined && providerRuntime.requestAutomaticCreate(root, workspacePolicy);
        },
        requestAutomaticReindex: async (codebasePath, reason) => {
            const root = indexRoot(codebasePath);
            return root === undefined ? { outcome: "unavailable" } : providerRuntime.requestAutomaticReindex(root, reason);
        },
    };
}

function awaitWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return promise;
    signal.throwIfAborted();
    return new Promise<T>((resolve, reject) => {
        const onAbort = (): void => {
            reject(signal.reason ?? new DOMException("The operation was aborted.", "AbortError"));
        };
        signal.addEventListener("abort", onAbort, { once: true });
        promise.then(
            (value) => {
                signal.removeEventListener("abort", onAbort);
                resolve(value);
            },
            (error) => {
                signal.removeEventListener("abort", onAbort);
                reject(error);
            },
        );
    });
}

class SessionProviderRuntime {
    private readonly contexts = new Map<ToolContext, ToolContext>();
    private readonly handlers = new Set<ToolHandlers>();
    private readonly roleHandlers = new Map<ProviderBackedOperation, ToolHandlers>();
    private readonly pendingBindings = new Map<ProviderBackedOperation, SearchContinuationOwnerBinding>();

    constructor(
        private readonly providerRuntime: ProviderRuntime,
        private readonly continuationCoordinator: SearchContinuationCoordinator,
        private readonly mutationRuntime: RootMutationRuntime,
        private readonly workspacePolicy: SessionWorkspacePolicy,
        restored?: NativeSessionState,
    ) {
        for (const role of ["vector_only", "embedding_vector"] as const) {
            const binding = restored?.owners[role];
            if (binding) this.pendingBindings.set(role, binding);
        }
    }

    hasReadyToolContext(operation: "embedding_vector"): boolean {
        return this.providerRuntime.hasReadyToolContext(operation);
    }

    async requireToolContext(
        operation: ProviderBackedOperation,
        request: { signal?: AbortSignal; exactCapability?: true } = {},
    ): Promise<ToolContext | MissingProviderConfigIssue> {
        request.signal?.throwIfAborted();
        const shared = await awaitWithAbort(
            this.providerRuntime.requireToolContext(operation, request.exactCapability ? { exactCapability: true } : undefined),
            request.signal,
        );
        request.signal?.throwIfAborted();
        if (isMissingProviderConfigIssue(shared)) {
            return shared;
        }

        const role = this.providerRuntime.getToolContextRole(shared);
        const existing = this.contexts.get(shared);
        if (existing) {
            return request.signal
                ? { ...existing, requestSignal: request.signal }
                : existing;
        }

        const toolHandlers = new ToolHandlers(
            shared.context,
            shared.syncManager,
            shared.runtimeFingerprint,
            shared.capabilities,
            this.mutationRuntime,
            () => Date.now(),
            shared.reranker,
            undefined,
            this.providerRuntime.navigationStore,
            shared.runtimeOwnerGate,
            this.continuationCoordinator,
            {
                readFileMaxBytes: shared.readFileMaxBytes,
                ownDetachedMutationCompletion: (completion) => this.providerRuntime.ownDetachedMutationCompletion(completion),
                isAutomaticIndexing: (codebasePath) => this.providerRuntime.isAutomaticIndexing(codebasePath),
                ...workspaceIndexRequests(this.workspacePolicy, this.providerRuntime),
                reclaimIdleMemoryForMutation: () => this.providerRuntime.reclaimIdleMemoryForMutation(),
                workspacePolicy: this.workspacePolicy,
            },
        );
        const restoredBinding = this.pendingBindings.get(role);
        if (restoredBinding) {
            toolHandlers.restoreSearchContinuationBinding(restoredBinding);
            this.pendingBindings.delete(role);
        }
        this.roleHandlers.set(role, toolHandlers);
        const sessionContext: ToolContext = {
            ...shared,
            toolHandlers,
            providerRuntime: this,
            // The provider-shared raw context carries the deny-all sentinel;
            // the session wrapper binds the immutable per-session policy so
            // every tool context obeys this session's roots and any unbind
            // path fails closed with WORKSPACE_POLICY_NOT_BOUND.
            workspacePolicy: this.workspacePolicy,
        };
        this.contexts.set(shared, sessionContext);
        this.handlers.add(toolHandlers);
        return request.signal
            ? { ...sessionContext, requestSignal: request.signal }
            : sessionContext;
    }

    exportBindings(): Partial<Record<ProviderBackedOperation, SearchContinuationOwnerBinding>> {
        const bindings = Object.fromEntries(this.pendingBindings) as Partial<Record<ProviderBackedOperation, SearchContinuationOwnerBinding>>;
        for (const [role, handler] of this.roleHandlers) bindings[role] = handler.getSearchContinuationBinding();
        return bindings;
    }

    async restoreOwnerForHandle(handle: string, signal: AbortSignal): Promise<void> {
        const lookup = this.continuationCoordinator.lookupOwnerBinding(handle, Date.now());
        if (lookup.status !== "hit") return;
        for (const [role, binding] of this.pendingBindings) {
            if (binding.ownerId !== lookup.binding.ownerId) continue;
            const context = await this.requireToolContext(role, { signal, exactCapability: true });
            if (isMissingProviderConfigIssue(context)) throw new Error(context.message);
            return;
        }
    }

    release(): void {
        for (const handler of this.handlers) {
            handler.releaseSearchContinuationOwnership();
        }
        this.handlers.clear();
        this.contexts.clear();
        this.roleHandlers.clear();
        this.pendingBindings.clear();
    }
}

type SessionResources = {
    toolContext: ToolContext;
    localHandlers: ToolHandlers;
    providerRuntime: SessionProviderRuntime;
};

export class SharedRuntimeHost {
    private readonly capabilities: CapabilityResolver;
    private readonly runtimeOwnerRegistry: RuntimeOwnerRegistry;
    private readonly mutationRuntime: RootMutationRuntime;
    private readonly publicationRuntime: SharedPublicationRuntime;
    private readonly localContext: ReturnType<typeof createLocalOnlyContext>;
    private readonly localSyncManager: SyncManager;
    private readonly searchContinuationPool = new SearchContinuationCoordinatorPool();
    private readonly providerRuntime: ProviderRuntime;
    private readonly readFileMaxLines: number;
    private readonly readFileMaxBytes: number;
    private readonly watchSyncEnabled: boolean;
    private readonly runtimeOwnerRegistered: boolean = false;
    private activeSessions = 0;
    private activeOperations = 0;
    private readonly detachedMutationCompletions = new Set<Promise<void>>();
    private nativeMaintenancePending = false;
    private maintenanceTimer?: NodeJS.Timeout;
    private shutdownStarted = false;
    private shutdownPromise: Promise<void> | null = null;
    private readonly activityListeners = new Set<() => void>();
    readonly invocationReceiptSink?: InvocationReceiptSink;

    constructor(
        readonly config: ContextMcpConfig,
        readonly runtimeFingerprint: IndexFingerprint,
        readonly runMode: ServerRunMode,
        native?: {
            sourceObservation: SourceObservationDriver;
            onExecutionPlanSelected?: (plan: LateOnExecutionPlanObservation) => void;
            lateOnExecutionPlan?: import("./lateon-execution-plan.js").LateOnExecutionPlan;
            invocationReceiptSink?: InvocationReceiptSink;
        },
    ) {
        this.invocationReceiptSink = native?.invocationReceiptSink;
        this.capabilities = new CapabilityResolver(config);
        this.readFileMaxLines = Math.max(1, config.readFileMaxLines ?? 1000);
        this.readFileMaxBytes = Math.max(1, config.readFileMaxBytes ?? 8 * 1024 * 1024);
        this.watchSyncEnabled = config.watchSyncEnabled === true;
        console.log(`[FINGERPRINT] Runtime index fingerprint: ${JSON.stringify(runtimeFingerprint)}`);

        this.runtimeOwnerRegistry = new RuntimeOwnerRegistry({
            identity: buildRuntimeOwnerIdentityFromConfig({
                config,
                runtimeFingerprint,
            }),
            stateDir: resolveRuntimeOwnerStateDir({
                stateRoot: config.stateRoot,
                vectorStoreProvider: config.vectorStoreProvider,
                homeDir: os.homedir(),
            }),
        });
        try {
            this.runtimeOwnerRegistry.registerCurrentOwner();
            this.runtimeOwnerRegistered = true;
        } catch (error: unknown) {
            if (this.runtimeOwnerRegistry.isMaintenanceLocked()) throw error;
            console.warn(
                "[RUNTIME-OWNER] Failed to register current Satori runtime owner; "
                + `index mutations will fail closed until the owner registry is writable: ${errorMessage(error)}`,
            );
        }

        this.mutationRuntime = new RootMutationRuntime({
            stateDir: path.join(config.stateRoot, "runtime", "mutation-leases"),
        });
        this.publicationRuntime = createSharedPublicationRuntime(this.mutationRuntime, {
            stateRoot: config.stateRoot,
        });
        this.providerRuntime = new ProviderRuntime({
            config,
            runtimeFingerprint,
            capabilities: this.capabilities,
            readFileMaxLines: this.readFileMaxLines,
            readFileMaxBytes: this.readFileMaxBytes,
            watchSyncEnabled: this.watchSyncEnabled,
            startSyncLifecycle: runMode === "mcp" || runMode === "host",
            sourceObservation: native?.sourceObservation,
            onExecutionPlanSelected: native?.onExecutionPlanSelected,
            lateOnExecutionPlan: native?.lateOnExecutionPlan
                ?? resolveSingleSessionLateOnExecutionPlan(process.env, os.availableParallelism()),
            runtimeOwnerGate: this.runtimeOwnerRegistry,
            mutationRuntime: this.mutationRuntime,
            publicationRuntime: this.publicationRuntime,
            searchContinuationCoordinator: new SearchContinuationCoordinator(
                this.searchContinuationPool,
            ),
            onLifecycleActivityChanged: () => this.notifyActivityChanged(),
        });
        this.localContext = createLocalOnlyContext(
            config,
            this.mutationRuntime,
            this.publicationRuntime,
            this.providerRuntime.navigationStore,
        );
        this.localSyncManager = new SyncManager(this.localContext, {
            watchEnabled: this.watchSyncEnabled,
            sourceObservation: native?.sourceObservation,
            mutationRuntime: this.mutationRuntime,
            onLifecycleActivityChanged: () => this.notifyActivityChanged(),
            preparedReadObservationSource: (codebasePath) => this.providerRuntime.getPreparedReadObservation(codebasePath),
            externalSyncFlightSource: (codebasePath) => this.providerRuntime.captureExternalSyncFlight(codebasePath),
        });

        if ((runMode === "mcp" || runMode === "host") && config.vectorStoreProvider === "Native") {
            if (native) this.nativeMaintenancePending = true;
            else this.ownDetachedMutationCompletion(Promise.resolve().then(() => this.runStartupStorageMaintenance()));
        }
    }

    private cancelMaintenanceTimer(): void {
        clearTimeout(this.maintenanceTimer);
        this.maintenanceTimer = undefined;
    }

    flushNativeMaintenance(): void {
        if (!this.nativeMaintenancePending) return;
        this.cancelMaintenanceTimer();
        this.runStartupStorageMaintenance();
    }

    private runStartupStorageMaintenance(): void {
        try {
            if (this.shutdownStarted) return;
            const parseNonNegativeNumber = (raw: string | undefined, fallback: number): number => {
                if (raw === undefined || raw.trim() === "") return fallback;
                const parsed = Number(raw);
                return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
            };
            const parseOptionalPositiveNumber = (raw: string | undefined): number | undefined => {
                if (raw === undefined || raw.trim() === "") return undefined;
                const parsed = Number(raw);
                return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
            };
            const worktreeIdleDays = parseNonNegativeNumber(
                process.env.SATORI_WORKTREE_IDLE_DAYS,
                DEFAULT_WORKTREE_IDLE_DAYS,
            );
            const idleDays = parseOptionalPositiveNumber(process.env.SATORI_MAX_IDLE_DAYS);
            const maxStorageGib = parseNonNegativeNumber(
                process.env.SATORI_MAX_STORAGE_GIB,
                DEFAULT_MAX_STORAGE_GIB,
            );
            const vectorDbPath = this.config.vectorDbPath
                ? path.resolve(this.config.vectorDbPath)
                : null;
            const leasePort = createRootMutationLeasePort(this.mutationRuntime);
            const readerGuard = createStorageMaintenanceReaderGuard(this.publicationRuntime, this.mutationRuntime);
            const runMaintenance = () => runPublicationStorageMaintenance({
                stateRoot: this.config.stateRoot,
                soleOwner: true,
                vectorStoreProvider: this.config.vectorStoreProvider,
                vectorDbPath,
                worktreeIdleDays,
                idleDays,
                maxStorageBytes: Math.round(maxStorageGib * (1024 ** 3)),
                isRootMutationActive: (canonicalRoot, rootKey) => (
                    leasePort.isRootMutationActive(canonicalRoot, rootKey)
                    || (canonicalRoot.length > 0 && Boolean(this.mutationRuntime.getActiveMutation(canonicalRoot)))
                ),
                hasAnyActiveOrUnverifiableLease: () => leasePort.hasAnyActiveOrUnverifiableLease(),
                runWithRootMutationLease: (canonicalRoot, rootKey, fn) => (
                    leasePort.runWithRootMutationLease(canonicalRoot, rootKey, fn)
                ),
                withGenerationLeaseGuard: (canonicalRoot, generationId, fn) => (
                    readerGuard.withGenerationLeaseGuard(canonicalRoot, generationId, fn)
                ),
                withRootLeaseGuard: (canonicalRoot, fn) => (
                    readerGuard.withRootLeaseGuard(canonicalRoot, fn)
                ),
            });
            let result: ReturnType<typeof runPublicationStorageMaintenance> | undefined;
            if (this.runtimeOwnerRegistered) {
                this.runtimeOwnerRegistry.withSoleRegisteredOwnerLock(() => {
                    this.nativeMaintenancePending = false;
                    if (!this.shutdownStarted) result = runMaintenance();
                });
            }
            if (!result) return;
            const soleOwner = result.soleOwner;
            if (
                result.reclaimedBytes > 0
                || result.removedRoots.length > 0
                || result.removedRetiredGenerations.length > 0
                || result.removedOrphanCollections.length > 0
            ) {
                const mib = (result.reclaimedBytes / (1024 * 1024)).toFixed(1);
                console.log(
                    `[STORAGE-GC] Reclaimed ${mib} MiB (roots=${result.removedRoots.length}, `
                    + `retiredGenerations=${result.removedRetiredGenerations.length}, `
                    + `orphanCollections=${result.removedOrphanCollections.length}, soleOwner=${soleOwner}).`,
                );
            }
        } catch (error: unknown) {
            console.warn(`[STORAGE-GC] Startup storage maintenance failed: ${errorMessage(error)}`);
        }
    }

    createSession(
        workspacePolicy: SessionWorkspacePolicy,
        options?: SessionOptions,
    ): McpSession {
        if (this.shutdownStarted) {
            throw new Error("Shared Satori runtime host is shutting down.");
        }
        return new McpSession(this, workspacePolicy, options);
    }

    async indexWorkspaceRoots(policy: SessionWorkspacePolicy): Promise<void> {
        if (!this.config.autoIndexWorkspace || this.config.executionProfile !== "offline") return;
        for (const root of policy.roots) {
            if (this.shutdownStarted) return;
            let authorized;
            try {
                authorized = policy.authorizeRoot(root);
            } catch (error) {
                if (error instanceof WorkspaceAuthorizationError) {
                    if (error.code === "BROAD_ROOT_NOT_ALLOWED" || error.code === "ROOT_NOT_AUTHORIZED") {
                        // Implicit IDE container roots ($HOME or /) and launch directories outside
                        // an approved_only allow list are skipped cleanly on session start.
                        continue;
                    }
                    if (error.code === "INVALID_WORKSPACE_ROOT") {
                        console.warn(`[AUTO-INDEX] '${root}': ${error.message}`);
                        continue;
                    }
                }
                throw error;
            }
            let targetPath = authorized.canonicalPath;
            let cursor = authorized.canonicalPath;
            for (;;) {
                if (fs.existsSync(path.join(cursor, ".git"))) {
                    try {
                        targetPath = policy.authorizeRoot(cursor).canonicalPath;
                    } catch {
                        targetPath = authorized.canonicalPath;
                    }
                    break;
                }
                const parent = path.dirname(cursor);
                if (parent === cursor) break;
                cursor = parent;
            }
            try {
                await this.providerRuntime.requestWorkspaceIndexing(targetPath, "session_open", policy);
            } catch (error) {
                console.warn(`[AUTO-INDEX] '${targetPath}': ${errorMessage(error)}`);
            }
        }
    }

    createSearchContinuationCoordinator(restoredScopeId?: string): SearchContinuationCoordinator {
        return new SearchContinuationCoordinator(this.searchContinuationPool, restoredScopeId);
    }

    exportNativeCheckpoint(): { body: Buffer; custodyUntilMs: number } {
        if (this.getActivity().operations !== 0 || this.mutationRuntime.listActiveMutations().length !== 0) {
            throw new Error("Cannot checkpoint an active runtime or mutation lease owner.");
        }
        const checkpoint = this.searchContinuationPool.exportCheckpoint(Date.now());
        return {
            body: encodeSearchResultSetCheckpoint(checkpoint),
            custodyUntilMs: Math.max(checkpoint.capturedAtMs, ...checkpoint.entries.map(entry => entry.expiresAtMs)),
        };
    }

    exportNativeSourceObservations(): {
        local: SyncSourceObservationCheckpoint[]; providers: NativeProviderSourceObservations;
    } {
        return {
            local: this.localSyncManager.exportSourceObservations(),
            providers: this.providerRuntime.exportNativeSourceObservations(),
        };
    }

    async restoreNativeSourceObservations(state: {
        local: SyncSourceObservationCheckpoint[]; providers: NativeProviderSourceObservations;
    }): Promise<void> {
        if (!state || !Array.isArray(state.local) || !state.providers || typeof state.providers !== "object") {
            throw new Error("Invalid native source observation checkpoint.");
        }
        this.providerRuntime.stageNativeSourceObservations(state.providers);
        await this.localSyncManager.restoreSourceObservations(state.local);
    }

    /** Best-effort wake prefetch of publication-bound navigation snapshots for restored roots. */
    prefetchNavigationSnapshots(roots: readonly string[]): void {
        const seen = new Set<string>();
        for (const root of roots) {
            if (seen.size >= 4) break;
            if (typeof root !== "string" || !path.isAbsolute(root) || seen.has(root)) continue;
            seen.add(root);
            try {
                const publication = this.localContext.getCurrentPublication(root);
                if (!publication) continue;
                const navigation = this.localContext.getPublicationNavigationAddress(publication);
                if (!navigation) continue;
                this.providerRuntime.navigationStore.prefetchSnapshot({
                    normalizedRootPath: publication.publication.canonicalRoot,
                    publicationId: navigation.publicationId,
                    navigationRoot: navigation.navigationRoot,
                });
            } catch {
                // Best-effort prefetch; authoritative read paths still validate or fall back.
            }
        }
    }

    restoreNativeCheckpoint(body: Buffer, liveStates: readonly NativeSessionState[]): void {
        const scopes = new Map<string, Set<string>>();
        for (const value of liveStates) {
            const state = parseNativeSessionState(value);
            if (scopes.has(state.scopeId)) throw new Error("Duplicate restored session continuation scope.");
            scopes.set(state.scopeId, new Set(Object.values(state.owners).map(binding => binding.ownerId)));
        }
        type Entry = ReturnType<SearchContinuationCoordinatorPool["exportCheckpoint"]>["entries"][number]["value"];
        const checkpoint = decodeSearchResultSetCheckpoint<Entry>(body);
        checkpoint.entries = checkpoint.entries.filter(entry => {
            const owners = scopes.get(entry.value.scopeId);
            if (!owners) return false; // A frontend closed while the opaque checkpoint was asleep.
            if (!owners.has(entry.value.ownerId)) throw new Error("Checkpoint owner does not belong to a restored session role.");
            return true;
        });
        this.searchContinuationPool.restoreCheckpoint(checkpoint, Date.now());
    }

    createSessionResources(
        continuationCoordinator: SearchContinuationCoordinator,
        workspacePolicy: SessionWorkspacePolicy,
        compactToolProfile?: boolean,
        restored?: NativeSessionState,
    ): SessionResources {
        const localHandlers = new ToolHandlers(
            this.localContext,
            this.localSyncManager,
            this.runtimeFingerprint,
            this.capabilities,
            this.mutationRuntime,
            () => Date.now(),
            null,
            undefined,
            this.providerRuntime.navigationStore,
            this.runtimeOwnerRegistry,
            continuationCoordinator,
            {
                readFileMaxBytes: this.readFileMaxBytes,
                collectPublicationGarbageAfterSync: async (codebasePath) => {
                    const providerContext = await this.providerRuntime.requireToolContext("vector_only");
                    if (isMissingProviderConfigIssue(providerContext)) {
                        throw new Error(providerContext.message);
                    }
                    return providerContext.context.collectPublicationGarbage(codebasePath);
                },
                ownDetachedMutationCompletion: (completion) => this.ownDetachedMutationCompletion(completion),
                isAutomaticIndexing: (codebasePath) => this.providerRuntime.isAutomaticIndexing(codebasePath),
                ...workspaceIndexRequests(workspacePolicy, this.providerRuntime),
                reclaimIdleMemoryForMutation: () => this.providerRuntime.reclaimIdleMemoryForMutation(),
                workspacePolicy,
            },
        );
        if (restored) localHandlers.restoreSearchContinuationBinding(restored.owners.local);
        const providerRuntime = new SessionProviderRuntime(
            this.providerRuntime,
            continuationCoordinator,
            this.mutationRuntime,
            workspacePolicy,
            restored,
        );
        return {
            localHandlers,
            providerRuntime,
            toolContext: {
                context: this.localContext,
                mutationRuntime: this.mutationRuntime,
                syncManager: this.localSyncManager,
                capabilities: this.capabilities,
                reranker: null,
                runtimeFingerprint: this.runtimeFingerprint,
                toolHandlers: localHandlers,
                readFileMaxLines: this.readFileMaxLines,
                readFileMaxBytes: this.readFileMaxBytes,
                codeMode: {
                    enabled: this.config.codeMode?.enabled !== false,
                    compact: this.config.codeMode?.enabled !== false
                        && (compactToolProfile ?? this.config.codeMode?.compact ?? false),
                    configPath: this.config.codeMode?.configPath,
                },
                runtimeOwnerGate: this.runtimeOwnerRegistry,
                providerRuntime,
                workspacePolicy,
            },
        };
    }

    registerSession(): void {
        this.activeSessions += 1;
        this.notifyActivityChanged();
    }

    unregisterSession(): void {
        this.activeSessions = Math.max(0, this.activeSessions - 1);
        this.notifyActivityChanged();
    }

    beginOperation(): void {
        if (this.maintenanceTimer) this.cancelMaintenanceTimer();
        this.activeOperations += 1;
        this.notifyActivityChanged();
    }

    endOperation(): void {
        this.activeOperations = Math.max(0, this.activeOperations - 1);
        // An immediate sweep blocks the next request in a burst. Wait for a quiet second.
        if (this.nativeMaintenancePending && !this.shutdownStarted && this.activeOperations === 0) {
            this.maintenanceTimer = setTimeout(() => this.flushNativeMaintenance(), 1000).unref();
        }
        this.notifyActivityChanged();
    }

    private ownDetachedMutationCompletion(completion: Promise<void>): void {
        if (this.detachedMutationCompletions.has(completion)) return;
        this.detachedMutationCompletions.add(completion);
        this.notifyActivityChanged();
        void completion.then(
            () => this.releaseDetachedMutationCompletion(completion),
            () => this.releaseDetachedMutationCompletion(completion),
        );
    }

    private releaseDetachedMutationCompletion(completion: Promise<void>): void {
        if (!this.detachedMutationCompletions.delete(completion)) return;
        this.notifyActivityChanged();
    }

    private async drainDetachedMutationCompletions(): Promise<void> {
        while (this.detachedMutationCompletions.size > 0) {
            await Promise.allSettled([...this.detachedMutationCompletions]);
        }
    }

    getActivity(): Readonly<{ sessions: number; operations: number }> {
        return Object.freeze({
            sessions: this.activeSessions,
            operations: this.activeOperations
                + this.detachedMutationCompletions.size
                + this.providerRuntime.getActiveLifecycleOperationCount()
                + this.localSyncManager.getActiveLifecycleOperationCount(),
        });
    }

    getProviderRuntime(): ProviderRuntime {
        return this.providerRuntime;
    }

    subscribeActivity(listener: () => void): () => void {
        this.activityListeners.add(listener);
        return () => this.activityListeners.delete(listener);
    }

    private notifyActivityChanged(): void {
        for (const listener of this.activityListeners) {
            listener();
        }
    }

    async shutdown(): Promise<void> {
        if (this.shutdownPromise) return this.shutdownPromise;
        this.shutdownStarted = true;
        this.cancelMaintenanceTimer();
        this.shutdownPromise = (async () => {
            await this.localSyncManager.stopAndDrainLifecycle();
            await this.drainDetachedMutationCompletions();
            await this.localContext.dispose?.();
            await this.providerRuntime.shutdown();
            this.searchContinuationPool.clear();
            this.runtimeOwnerRegistry.unregisterCurrentOwner();
        })();
        return this.shutdownPromise;
    }
}

const SATORI_MCP_INSTRUCTIONS = "Satori is a repository code-intelligence layer for coding agents. Start with search_codebase for unfamiliar behavior, ownership, symbols, configuration, OR quoted exact strings (\"...\") and error diagnostics. For plain-English questions, pass up to 4 likely code identifiers in alt_terms (omit alt_terms for quoted exact literals). Top grouped hits include verified inline source (sourceExcerpt or hydratedExactSource): if that already answers the question and recommendedNextAction is omitted, stop without calling read_file; otherwise follow recommendedNextAction into read_file, call_graph, file_outline, or continue_search. Use trace_path when both exact published symbol IDs are known and you need one bounded relationship path between them. Use find_references when a canonical symbol is known and exact published-source occurrence coverage is needed without ranking. Use read_file with targets for known file ranges. Use the host's native tools for edits and builds/tests. Treat call_graph as conservative navigation evidence, not complete blast-radius proof; observational source references never become CALLS without semantic proof. Use list_codebases or manage_index status detail=full when index readiness or structural coverage is uncertain; that coverage is bounded by the current Publication policy. Use read_file on a specific absolute path for an exact published-path coverage check. Satori gates background auto-indexing by eligible source bytes (with a 50k-file OOM fuse): offline runtimes auto-index <=20 MiB workspaces on session start and <=150 MiB workspaces on first tool call, and connected/Voyage runtimes auto-index <=8 MiB (~2M-token) workspaces on first tool call (reported via status=\"not_ready\" and indexing.mode=\"auto_indexing\"). Never ask the user whether to index or migrate within those automatic budgets—use native read/grep tools or wait briefly and retry. Only ask the user before manage_index action=\"create\" or \"reindex\" when status remains not_indexed/requires_reindex because a repository exceeds the paid API budget (>8 MiB on Voyage) or massive monorepo limits (>150 MiB or >50k files). Never run action=\"clear\" unless the user explicitly asks for a reset.";

export class McpSession {
    private readonly server: Server;
    private readonly continuationCoordinator: SearchContinuationCoordinator;
    private readonly resources: SessionResources;
    private readonly codeModeStore: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    private codeModeDownstreamPool: DownstreamClientPool | undefined;
    private activeToolCalls = 0;
    private connected = false;
    private closed = false;
    private shutdownPromise: Promise<void> | null = null;
    private resourcesReleased = false;
    private resourceReleasePromise: Promise<void> | null = null;
    private resolveResourceRelease: (() => void) | null = null;
    private keepAliveTimer: NodeJS.Timeout | null = null;

    private readonly autoIndexOnStart: boolean;

    constructor(
        private readonly host: SharedRuntimeHost,
        private readonly workspacePolicy: SessionWorkspacePolicy,
        options?: SessionOptions,
    ) {
        const nativeState = options?.nativeState ? parseNativeSessionState(options.nativeState) : undefined;
        if (nativeState && JSON.stringify(nativeState.workspaceRoots) !== JSON.stringify(workspacePolicy.roots)) {
            throw new Error("Restored session workspace roots differ from its original immutable scope.");
        }
        this.autoIndexOnStart = !nativeState && options?.autoIndexOnStart !== false;
        this.continuationCoordinator = host.createSearchContinuationCoordinator(nativeState?.scopeId);
        this.server = new NativeSessionServer(
            {
                name: host.config.name,
                version: host.config.version,
            },
            {
                capabilities: {
                    tools: {},
                },
                instructions: [
                    SATORI_MCP_INSTRUCTIONS,
                    SESSION_WORKSPACE_AGENT_GUIDANCE,
                    host.config.codeMode?.enabled === false ? "" : CODEMODE_AGENT_GUIDANCE,
                    "Use architecture_overview for repository-wide areas, cross-area boundaries, and hotspots.",
                ].filter(Boolean).join(" "),
            },
        );
        this.resources = host.createSessionResources(
            this.continuationCoordinator,
            workspacePolicy,
            options?.compactToolProfile,
            nativeState,
        );
        this.setupTools();
        this.server.oninitialized = () => {
            if (
                this.closed
                || !this.autoIndexOnStart
                || !host.config.autoIndexWorkspace
                || host.config.executionProfile !== "offline"
            ) return;
            this.activeToolCalls += 1;
            this.host.beginOperation();
            void this.host.indexWorkspaceRoots(this.workspacePolicy).catch((error) => {
                console.warn(`[AUTO-INDEX] ${errorMessage(error)}`);
            }).finally(() => {
                this.activeToolCalls -= 1;
                this.host.endOperation();
                this.releaseResourcesIfIdle();
            });
        };
    }

    exportNativeState(): NativeSessionState {
        if (this.activeToolCalls !== 0 || this.closed) throw new Error("Cannot checkpoint an active or closed session.");
        return {
            scopeId: this.continuationCoordinator.getScopeId(),
            workspaceRoots: [...this.workspacePolicy.roots],
            owners: {
                local: this.resources.localHandlers.getSearchContinuationBinding(),
                ...this.resources.providerRuntime.exportBindings(),
            },
        };
    }

    getActiveToolCallCount(): number {
        return this.activeToolCalls;
    }

    private unknownTool(name: string): ToolResponse {
        const { toolContext } = this.resources;
        const scriptOnly = resolveMcpTool(name, toolContext) && !isDirectMcpToolEnabled(name, toolContext);
        const message = scriptOnly
            ? `Use tools.${name} within run_script in the compact tool profile. ${FULL_PROFILE_GUIDANCE}`
            : `Unknown tool: ${name}. Supported tools: ${Object.keys(toolRegistry).filter((tool) => isDirectMcpToolEnabled(tool, toolContext)).join(", ")}`;
        return {
            content: [{ type: "text", text: message }],
            isError: true,
        };
    }

    private async invokeTool(tool: McpTool, args: unknown, signal: AbortSignal): Promise<ToolResponse> {
        const normalized = normalizeToolArgumentsForTool(tool, args, this.resources.toolContext);
        if (!normalized.ok) {
            return {
                content: [{ type: "text", text: normalized.error }],
                isError: true,
            };
        }
        const effectiveArgs = normalized.value;
        if (tool.name === "continue_search") {
            const continuation = parseContinueSearchRequest(effectiveArgs, this.resources.toolContext);
            if (continuation.success) {
                await this.resources.providerRuntime.restoreOwnerForHandle(continuation.data.handle, signal);
            }
        }
        const requestToolContext: ToolContext = {
            ...this.resources.toolContext,
            workspacePolicy: this.workspacePolicy,
            requestSignal: signal,
            ...(tool.name === "run_script" ? {
                codeModeStore: this.codeModeStore,
                ...(this.resources.toolContext.codeMode?.configPath ? {
                    codeModeDownstreamPool: (this.codeModeDownstreamPool ??= createDownstreamClientPool()),
                } : {}),
                callSessionTool: (name: string, nestedArgs: unknown, nestedSignal: AbortSignal) => {
                    const nested = resolveMcpTool(name, this.resources.toolContext);
                    return nested
                        ? this.invokeTool(nested, nestedArgs, nestedSignal)
                        : Promise.resolve(this.unknownTool(name));
                },
            } : {}),
        };
        return withSourceMeasurementOperation(
            { operation: tool.name },
            () => tool.execute(effectiveArgs || {}, requestToolContext),
        );
    }

    private setupTools(): void {
        const catalogHash = (tools: ReturnType<typeof getMcpToolList>) =>
            createHash("sha256").update(JSON.stringify(tools), "utf8").digest("hex").slice(0, 12);
        let advertisedCatalogHash: string | undefined;
        this.server.setRequestHandler('tools/list', async () => {
            const tools = getMcpToolList(this.resources.toolContext);
            advertisedCatalogHash = catalogHash(tools);
            return { tools };
        });

        this.server.setRequestHandler('tools/call', async (request, ctx): Promise<CallToolResult> => {
            const { name, arguments: args } = request.params;
            const { toolContext } = this.resources;
            return await withInvocationTelemetry({
                tool: Object.hasOwn(toolRegistry, name) ? name : "unknown_tool",
                toolsCatalogSha256: advertisedCatalogHash ??= catalogHash(getMcpToolList(toolContext)),
                indexSchemaVersion: toolContext.runtimeFingerprint?.schemaVersion,
                transportRequestId: request.params._meta?.["webharness/call-id"],
                sessionId: this.server.transport?.sessionId,
                receiptSink: this.host.invocationReceiptSink,
            }, async () => {
                const tool = isDirectMcpToolEnabled(name, toolContext) ? resolveMcpTool(name, toolContext) : undefined;
                if (!tool) return this.unknownTool(name);
                if (this.activeToolCalls >= SHARED_RUNTIME_MAX_PENDING_REQUESTS) {
                    return {
                        content: [{
                            type: "text",
                            text: `This Satori session already has ${SHARED_RUNTIME_MAX_PENDING_REQUESTS} active tool calls. Wait for one to finish, then retry.`,
                        }],
                        isError: true,
                    };
                }

                this.activeToolCalls += 1;
                this.host.beginOperation();
                try {
                    return await this.invokeTool(tool, args, ctx.mcpReq.signal);
                } finally {
                    this.activeToolCalls -= 1;
                    this.host.endOperation();
                    this.releaseResourcesIfIdle();
                }
            }) as CallToolResult;
        });
    }

    async connect(transport: Transport, resumeInput?: Readable): Promise<void> {
        if (this.connected) {
            throw new Error("MCP session is already connected.");
        }
        this.connected = true;
        this.host.registerSession();
        try {
            await this.server.connect(transport);
            resumeInput?.resume();
        } catch (error) {
            this.host.unregisterSession();
            this.connected = false;
            throw error;
        }
    }

    async connectStdio(input?: Readable, output?: Writable): Promise<void> {
        const transportInput = input ?? process.stdin;
        const transportOutput = output ?? process.stdout;
        await this.connect(
            new StdioServerTransport(transportInput, transportOutput),
            transportInput,
        );
        this.keepAliveTimer = setInterval(() => {
            // Keep direct stdio sessions alive when provider lifecycle is lazy.
        }, 60 * 60 * 1000);
    }

    shutdown(): Promise<void> {
        if (!this.shutdownPromise) {
            this.shutdownPromise = this.performShutdown();
        }
        return this.shutdownPromise;
    }

    private async performShutdown(): Promise<void> {
        this.closed = true;
        if (this.keepAliveTimer) {
            clearInterval(this.keepAliveTimer);
            this.keepAliveTimer = null;
        }
        if (this.connected) {
            this.connected = false;
            this.host.unregisterSession();
        }
        await this.server.close().catch(() => undefined);
        if (this.activeToolCalls > 0) {
            this.resourceReleasePromise = new Promise<void>((resolve) => {
                this.resolveResourceRelease = resolve;
            });
            await this.resourceReleasePromise;
        } else {
            this.releaseResourcesIfIdle();
        }
        const pool = this.codeModeDownstreamPool;
        this.codeModeDownstreamPool = undefined;
        await pool?.close().catch(() => undefined);
    }

    private releaseResourcesIfIdle(): void {
        if (!this.closed || this.activeToolCalls > 0 || this.resourcesReleased) return;
        this.resourcesReleased = true;
        for (const key of Object.keys(this.codeModeStore)) {
            delete this.codeModeStore[key];
        }
        this.resources.localHandlers.releaseSearchContinuationOwnership();
        this.resources.providerRuntime.release();
        this.continuationCoordinator.releaseScope();
        this.resolveResourceRelease?.();
        this.resolveResourceRelease = null;
    }
}
