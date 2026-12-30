import {
    Context,
    DEFAULT_VOYAGE_RERANKER_MODEL,
    Embedding,
    type ContextConfig,
    EmbeddingVector,
    type EmbeddingIdentity,
    JsonNavigationStore,
    perfSpan,
    type Reranker,
    VectorDatabase,
    type VoyageAIReranker,
} from "@satori-code/core";
import fs from "node:fs";
import { createRequire } from "node:module";
import { CapabilityResolver } from "../core/capabilities.js";
import type {
    SearchContinuationCoordinator,
    ToolHandlers,
} from "../core/handlers.js";
import type { RuntimeOwnerMutationGate } from "../core/runtime-owner.js";
import {
    IndexMaintenanceCoordinator,
    type AutomaticReindexReason,
    type AutomaticReindexScheduleResult,
} from "../core/index-maintenance-coordinator.js";
import {
    evaluateAutoIndexPolicy,
    type AutoIndexDecision,
    type AutoIndexTrigger,
} from "../core/auto-index-policy.js";
import {
    RootMutationRuntime,
    type RootMutationExecution,
    type SharedPublicationRuntime,
} from "@satori-code/core/integration";
import { SyncManager, type ExternalSyncFlight, type PreparedReadObservationResult } from "../core/sync.js";
import {
    ContextMcpConfig,
    IndexFingerprint,
    resolveConfiguredEmbeddingDimension,
    resolveRerankerProvider,
    summarizeIndexFingerprint,
} from "../config.js";
import { createEmbeddingInstance, logEmbeddingProviderInfo } from "../embedding.js";
import {
    WorkspaceAuthorizationError,
    type SessionWorkspacePolicy,
} from "../core/session-workspace-policy.js";
import { MissingProviderConfigIssue, ProviderBackedOperation, ToolContext } from "../tools/types.js";
import { startSupervisedSyncWorker } from "./supervised-sync-worker.js";
import type { NativeConfig } from "@satori-code/core/native";
import type { LateOnRuntimeProfileId } from "./lateon-reranker-protocol.js";

/**
 * Deny-all workspace policy for raw host-wide provider contexts that have
 * not been bound to an MCP session. Any tool path that accidentally uses the
 * raw context fails closed with WORKSPACE_POLICY_NOT_BOUND instead of
 * inheriting process.cwd() authority or a session-specific root set.
 */
export const UNBOUND_WORKSPACE_POLICY: SessionWorkspacePolicy = {
    roots: [],
    authorizeRoot() {
        throw new WorkspaceAuthorizationError(
            "WORKSPACE_POLICY_NOT_BOUND",
            "Tool context has not been bound to an MCP session.",
        );
    },
    authorizePath() {
        throw new WorkspaceAuthorizationError(
            "WORKSPACE_POLICY_NOT_BOUND",
            "Tool context has not been bound to an MCP session.",
        );
    },
    authorizeDestructiveRoot() {
        throw new WorkspaceAuthorizationError(
            "WORKSPACE_POLICY_NOT_BOUND",
            "Tool context has not been bound to an MCP session.",
        );
    },
};

type VectorSearchResults = Awaited<ReturnType<VectorDatabase["retrieveDense"]>>;
type VectorQueryRows = Awaited<ReturnType<VectorDatabase["queryDocuments"]>>;
type ProviderSyncLifecycle = Pick<
    SyncManager,
    "startBackgroundSync" | "stopBackgroundSync" | "startWatcherMode" | "stopWatcherMode"
>;
type SyncCompletionHook = NonNullable<
    NonNullable<ConstructorParameters<typeof SyncManager>[1]>['onSyncCompleted']
>;

export type ProviderSyncContext = Pick<ToolContext, "context" | "syncManager">;
type OwnedProviderContext = ProviderSyncContext & { toolHandlers?: ToolHandlers };

const requireFromProviderRuntime = createRequire(import.meta.url);

type ResolvedProviderRuntimeBootstrap = Readonly<{
    embedding: Readonly<
        | { kind: 'configured' }
        | {
            kind: 'metadata-only';
            provider: string;
            model: string;
            dimension: number;
            artifactDigest: string | null;
        }
    >;
    vectorBackend: Readonly<{
        kind: 'native';
        databasePath: string;
    }>;
    reranker: Readonly<
        | {
            kind: 'voyage';
            apiKey: string;
            model: NonNullable<ConstructorParameters<typeof VoyageAIReranker>[0]['model']>;
        }
        | {
            kind: 'lateon';
            modelDirectory: string;
            profileId?: LateOnRuntimeProfileId;
        }
    > | null;
    embeddingCapable: boolean;
}>;

export async function startProviderSyncLifecycle(
    syncManager: ProviderSyncLifecycle,
    options: {
        enabled: boolean;
        embeddingCapable: boolean;
        watcherEnabled: boolean;
    },
): Promise<void> {
    // Incremental synchronization may embed changed files, so the
    // metadata-only vector runtime must never schedule synchronization.
    if (!options.enabled || !options.embeddingCapable) return;

    syncManager.startBackgroundSync();
    try {
        if (options.watcherEnabled) {
            await syncManager.startWatcherMode();
        }
    } catch (error) {
        syncManager.stopBackgroundSync();
        await syncManager.stopWatcherMode().catch(() => undefined);
        throw error;
    }
}

class MetadataOnlyEmbedding extends Embedding {
    protected maxTokens = 1;
    private readonly provider: string;
    private readonly dimension: number;
    private readonly artifactDigest: string | null;
    readonly config: { model: string };

    constructor(provider: string, model: string, dimension: number, artifactDigest: string | null) {
        super();
        this.provider = provider;
        this.dimension = dimension;
        this.artifactDigest = artifactDigest;
        this.config = { model };
    }

    async detectDimension(): Promise<number> {
        return this.dimension;
    }

    async embedQuery(_text: string): Promise<EmbeddingVector> {
        throw new Error("MISSING_PROVIDER_CONFIG embedding provider is not configured");
    }

    async embedDocuments(_texts: string[]): Promise<EmbeddingVector[]> {
        throw new Error("MISSING_PROVIDER_CONFIG embedding provider is not configured");
    }

    getDimension(): number {
        return this.dimension;
    }

    getProvider(): string {
        return this.provider;
    }

    override getIdentity(): Readonly<EmbeddingIdentity> {
        return this.buildIdentity(this.config.model, this.artifactDigest);
    }
}

class UnconfiguredVectorDatabase implements VectorDatabase {
    private throwMissing(): never {
        throw new Error("MISSING_PROVIDER_CONFIG SATORI_VECTOR_PATH is not configured");
    }

    async createCollection(): Promise<void> { this.throwMissing(); }
    async createHybridCollection(): Promise<void> { this.throwMissing(); }
    async dropCollection(): Promise<void> { this.throwMissing(); }
    async hasCollection(): Promise<boolean> { this.throwMissing(); }
    async listCollections(): Promise<string[]> { this.throwMissing(); }
    async writeDocuments(): Promise<void> { this.throwMissing(); }
    async retrieveDense(): Promise<VectorSearchResults> { this.throwMissing(); }
    async retrieveLexical(): Promise<VectorSearchResults> { this.throwMissing(); }
    async deleteDocuments(): Promise<void> { this.throwMissing(); }
    async queryDocuments(): Promise<VectorQueryRows> { this.throwMissing(); }
    async checkCollectionLimit(): Promise<boolean> { this.throwMissing(); }
}

// Local-only startup scaffolding: these satisfy Context/ToolHandlers constructor
// contracts for provider-free tools. They must not perform provider I/O.
// Provider-backed tools must use ProviderRuntime.requireToolContext instead.
export { resolveConfiguredEmbeddingDimension } from "../config.js";

export function createLocalOnlyContext(
    config: ContextMcpConfig,
    mutationRuntime?: RootMutationRuntime,
    publicationRuntime?: SharedPublicationRuntime,
    navigationStore?: JsonNavigationStore,
): Context {
    return new Context({
        embedding: new MetadataOnlyEmbedding(
            config.encoderProvider,
            config.encoderModel,
            resolveConfiguredEmbeddingDimension(config),
            config.embeddingArtifactDigest ?? null,
        ),
        vectorDatabase: new UnconfiguredVectorDatabase(),
        vectorStoreProvider: config.vectorStoreProvider,
        ...(mutationRuntime ? { rootMutationRuntime: mutationRuntime } : {}),
        ...(publicationRuntime ? { publicationRuntime } : {}),
        ...(navigationStore ? { navigationStore } : {}),
    });
}

function createMissingConfigIssue(
    missingEnv: string[],
    message?: string,
    nextSteps?: string[],
): MissingProviderConfigIssue {
    const uniqueMissing = [...new Set(missingEnv)];
    return {
        ok: false,
        code: "MISSING_PROVIDER_CONFIG",
        missingEnv: uniqueMissing,
        message: message
            ?? `Satori provider setup is incomplete. Missing required environment variable(s): ${uniqueMissing.join(", ")}. MCP startup does not require provider credentials, but this tool call does.`,
        hints: {
            setup: {
                code: "MISSING_PROVIDER_CONFIG",
                missingEnv: uniqueMissing,
                nextSteps: nextSteps
                    ?? uniqueMissing.map((name) => `Set ${name}, restart the MCP server, then retry the tool call.`),
            }
        }
    };
}

/**
 * Local model files the configured runtime needs. Checked once before a
 * runtime is created (not on every call), so a deleted or moved model is
 * reported as setup, not as a failure deep inside embedding or reranking.
 */
function missingRuntimeArtifacts(config: ContextMcpConfig): MissingProviderConfigIssue | null {
    const configured: Array<[string, string | undefined]> = [];
    if (config.encoderProvider === "Potion") {
        configured.push(["POTION_HELPER_PATH", config.potionHelperPath], ["POTION_MODEL_PATH", config.potionModelPath]);
    }
    if (resolveRerankerProvider(config) === "lateon") {
        configured.push(["SATORI_LATEON_MODEL_PATH", config.lateOnModelPath]);
    }
    const missing = configured.filter(([, filePath]) => filePath && !fs.existsSync(filePath));
    if (missing.length === 0) return null;
    return createMissingConfigIssue(
        missing.map(([name]) => name),
        `Satori runtime files are missing: ${missing.map(([name, filePath]) => `${name}=${filePath}`).join(", ")}.`,
        [
            "Run `npx -y @satori-code/cli@latest install` to restore the runtime, then restart the MCP client.",
            "Run `npx -y @satori-code/cli@latest doctor` to check the installation.",
        ],
    );
}

export type NativeProviderSourceObservations = Partial<Record<ProviderBackedOperation | "sync", readonly import("../core/sync.js").SyncSourceObservationCheckpoint[]>>;

export class ProviderRuntime {
    private readonly config: ContextMcpConfig;
    private readonly runtimeFingerprint: IndexFingerprint;
    private readonly capabilities: CapabilityResolver;
    private readonly readFileMaxLines: number;
    private readonly readFileMaxBytes: number;
    private readonly watchSyncEnabled: boolean;
    private readonly startSyncLifecycle: boolean;
    private readonly sourceObservation?: import("../core/source-observation-driver.js").SourceObservationDriver;
    private readonly onExecutionPlanSelected?: (plan: import("./lateon-reranker.js").LateOnExecutionPlanObservation) => void;
    private readonly lateOnExecutionPlan?: import("./lateon-execution-plan.js").LateOnExecutionPlan;
    private restoredSourceObservations: NativeProviderSourceObservations = {};
    private readonly runtimeOwnerGate: RuntimeOwnerMutationGate | null;
    private readonly mutationRuntime: RootMutationRuntime;
    private readonly indexingResourcePlanner?: ContextConfig['indexingResourcePlanner'];
    private readonly canReadSiblingRoot?: ContextConfig['canReadSiblingRoot'];
    private readonly publicationRuntime?: SharedPublicationRuntime;
    private readonly now: () => number;
    private searchContinuationCoordinator?: SearchContinuationCoordinator;
    private readonly onLifecycleActivityChanged?: () => void;
    private readonly indexMaintenanceCoordinator: IndexMaintenanceCoordinator;
    private toolLifecycleSetup?: Promise<void>;
    private embeddingRuntimeReady: ToolContext | null = null;
    private embeddingRuntimePromise: Promise<ToolContext> | null = null;
    private vectorRuntimePromise: Promise<ToolContext> | null = null;
    private readonly toolContextRoles = new WeakMap<ProviderSyncContext, ProviderBackedOperation>();
    private syncRuntimePromise: Promise<ProviderSyncContext> | null = null;
    private readonly pendingBootstraps = new Set<Promise<void>>();
    private shutdownStarted = false;
    private sharedVectorBackendKey: string | null = null;
    private sharedVectorBackendPromise: Promise<VectorDatabase> | null = null;
    private activeContexts: OwnedProviderContext[] = [];
    private readonly activeVectorBackends = new Set<VectorDatabase>();
    private readonly inFlightVectorBackendConsumers = new Map<VectorDatabase, number>();
    private readonly activeEmbeddings = new Set<Embedding>();
    private readonly activeRerankers = new Set<Reranker>();
    private readonly detachedMutationCompletions = new Set<Promise<void>>();
    /**
     * The single owner of parsed navigation state in this process. Every
     * runtime and session handler shares it so one Publication is parsed and
     * held once, however many sessions or runtimes read it.
     */
    public readonly navigationStore: JsonNavigationStore;

    constructor(args: {
        config: ContextMcpConfig;
        runtimeFingerprint: IndexFingerprint;
        capabilities: CapabilityResolver;
        readFileMaxLines: number;
        readFileMaxBytes?: number;
        watchSyncEnabled: boolean;
        startSyncLifecycle?: boolean;
        sourceObservation?: import("../core/source-observation-driver.js").SourceObservationDriver;
        onExecutionPlanSelected?: (plan: import("./lateon-reranker.js").LateOnExecutionPlanObservation) => void;
        lateOnExecutionPlan?: import("./lateon-execution-plan.js").LateOnExecutionPlan;
        runtimeOwnerGate?: RuntimeOwnerMutationGate | null;
        mutationRuntime?: RootMutationRuntime;
        indexingResourcePlanner?: ContextConfig['indexingResourcePlanner'];
        canReadSiblingRoot?: ContextConfig['canReadSiblingRoot'];
        publicationRuntime?: SharedPublicationRuntime;
        searchContinuationCoordinator?: SearchContinuationCoordinator;
        onLifecycleActivityChanged?: () => void;
        now?: () => number;
    }) {
        this.config = args.config;
        this.runtimeFingerprint = args.runtimeFingerprint;
        this.capabilities = args.capabilities;
        this.readFileMaxLines = args.readFileMaxLines;
        this.readFileMaxBytes = args.readFileMaxBytes ?? 8 * 1024 * 1024;
        this.watchSyncEnabled = args.watchSyncEnabled;
        this.startSyncLifecycle = args.startSyncLifecycle === true;
        this.sourceObservation = args.sourceObservation;
        this.onExecutionPlanSelected = args.onExecutionPlanSelected;
        this.lateOnExecutionPlan = args.lateOnExecutionPlan;
        this.runtimeOwnerGate = args.runtimeOwnerGate || null;
        this.mutationRuntime = args.mutationRuntime || new RootMutationRuntime();
        this.indexingResourcePlanner = args.indexingResourcePlanner;
        this.canReadSiblingRoot = args.canReadSiblingRoot;
        this.publicationRuntime = args.publicationRuntime;
        this.searchContinuationCoordinator = args.searchContinuationCoordinator;
        this.onLifecycleActivityChanged = args.onLifecycleActivityChanged;
        this.now = args.now || (() => Date.now());
        this.navigationStore = new JsonNavigationStore({
            persistentSnapshots: true,
            onSnapshotActivityChanged: () => this.onLifecycleActivityChanged?.(),
        });
        this.indexMaintenanceCoordinator = new IndexMaintenanceCoordinator({
            enabled: this.config.autoIndexWorkspace !== false
                && (this.config.executionProfile === "offline" || Boolean(this.config.autoIndexWorkspace)),
            runtimeEpoch: summarizeIndexFingerprint(this.runtimeFingerprint),
            getActiveMutation: (codebasePath) => this.mutationRuntime.getActiveMutation(codebasePath),
            getOperation: (codebasePath) => this.mutationRuntime.getOperation(codebasePath),
            startCreate: async (codebasePath, workspacePolicy) => {
                const toolContext = await this.requireToolContext("embedding_vector");
                if (!("toolHandlers" in toolContext)) throw new Error(toolContext.message);
                return toolContext.toolHandlers.startAutomaticCreate(codebasePath, workspacePolicy);
            },
            startReindex: async (codebasePath, reason) => {
                const toolContext = await this.requireToolContext("embedding_vector");
                if (!("toolHandlers" in toolContext)) {
                    return Object.freeze({ accepted: false, operationId: "", completion: null });
                }
                return toolContext.toolHandlers.startAutomaticReindex(codebasePath, reason);
            },
        });
    }

    public evaluateAutoIndex(
        codebasePath: string,
        trigger: AutoIndexTrigger,
        requireGitRepository = false,
    ): AutoIndexDecision {
        return evaluateAutoIndexPolicy({
            rootPath: codebasePath,
            executionProfile: this.config.executionProfile,
            autoIndexWorkspace: Boolean(this.config.autoIndexWorkspace),
            trigger,
            requireGitRepository,
        });
    }

    public isAutomaticIndexing(codebasePath: string): boolean {
        return this.indexMaintenanceCoordinator.isAutomaticMaintenanceActive(codebasePath);
    }

    public requestWorkspaceIndexing(
        codebasePath: string,
        trigger: AutoIndexTrigger = "session_open",
        workspacePolicy?: SessionWorkspacePolicy,
    ): Promise<void> {
        if (this.validate("embedding_vector") !== null) return Promise.resolve();
        const decision = this.evaluateAutoIndex(codebasePath, trigger, true);
        if (!decision.allow) return Promise.resolve();
        const completion = this.indexMaintenanceCoordinator.requestWorkspaceIndexing(codebasePath, workspacePolicy);
        this.ownDetachedMutationCompletion(completion);
        return completion;
    }

    public requestAutomaticCreate(codebasePath: string, workspacePolicy?: SessionWorkspacePolicy): boolean {
        if (this.validate("embedding_vector") !== null) return false;
        const decision = this.evaluateAutoIndex(codebasePath, "tool_demand", true);
        if (!decision.allow) return false;
        // The coordinator owns classification, backoff, and the attempt budget.
        // A suppressed request must not be reported as indexing to readiness.
        const completion = this.indexMaintenanceCoordinator.admitWorkspaceIndexing(codebasePath, workspacePolicy);
        if (!completion) return false;
        this.ownDetachedMutationCompletion(completion);
        void completion.catch((error: unknown) => {
            console.warn(`[AUTO-INDEX] '${codebasePath}': ${error instanceof Error ? error.message : String(error)}`);
        });
        return true;
    }

    public requestAutomaticReindex(
        codebasePath: string,
        reason: AutomaticReindexReason,
    ): Promise<AutomaticReindexScheduleResult> {
        if (this.validate("embedding_vector") !== null) {
            return Promise.resolve(Object.freeze({ outcome: "unavailable" }));
        }
        const decision = evaluateAutoIndexPolicy({
            rootPath: codebasePath,
            executionProfile: this.config.executionProfile,
            autoIndexWorkspace: this.config.autoIndexWorkspace !== false
                && (this.config.executionProfile === "offline" || Boolean(this.config.autoIndexWorkspace)),
            trigger: "compatibility_reindex",
        });
        if (!decision.allow) {
            return Promise.resolve(Object.freeze({ outcome: "unavailable" }));
        }
        return this.indexMaintenanceCoordinator.requestAutomaticReindex(codebasePath, reason);
    }

    public validate(operation: ProviderBackedOperation): MissingProviderConfigIssue | null {
        const missing: string[] = [];
        if (operation === "embedding_vector") {
            if (!this.config.potionHelperPath) missing.push("POTION_HELPER_PATH");
            if (!this.config.potionModelPath) missing.push("POTION_MODEL_PATH");
            const rerankerProvider = resolveRerankerProvider(this.config);
            if (rerankerProvider === "lateon" && !this.config.lateOnModelPath) {
                missing.push("SATORI_LATEON_MODEL_PATH");
            }
            if (rerankerProvider === "voyage" && !this.config.voyageKey) {
                missing.push("VOYAGEAI_API_KEY");
            }
        }

        if (!this.config.vectorDbPath) {
            missing.push("SATORI_VECTOR_PATH");
        }

        return missing.length > 0 ? createMissingConfigIssue(missing) : null;
    }

    private trackPendingBootstrap<T>(promise: Promise<T>): Promise<T> {
        const settled = promise.then(() => undefined, () => undefined).finally(() => {
            this.pendingBootstraps.delete(settled);
        });
        this.pendingBootstraps.add(settled);
        return promise;
    }

    public exportNativeSourceObservations(): NativeProviderSourceObservations {
        const state: NativeProviderSourceObservations = { ...this.restoredSourceObservations };
        const exported = new Set<SyncManager>();
        for (const context of this.activeContexts) {
            if (exported.has(context.syncManager)) continue;
            exported.add(context.syncManager);
            const role = "toolHandlers" in context ? this.getToolContextRole(context) : "sync";
            state[role] = context.syncManager.exportSourceObservations();
        }
        return state;
    }

    public stageNativeSourceObservations(value: NativeProviderSourceObservations): void {
        if (this.activeContexts.length || this.pendingBootstraps.size) {
            throw new Error("Cannot restore native source state into an active provider runtime.");
        }
        for (const [role, records] of Object.entries(value)) {
            if (!["embedding_vector", "vector_only", "sync"].includes(role) || !Array.isArray(records)) {
                throw new Error("Invalid native provider source-observation role.");
            }
        }
        this.restoredSourceObservations = { ...value };
    }

    public getToolContextRole(context: ProviderSyncContext): ProviderBackedOperation {
        const role = this.toolContextRoles.get(context);
        if (!role) throw new Error("Provider tool context has no registered capability owner.");
        return role;
    }

    public hasReadyToolContext(operation: "embedding_vector"): boolean {
        return operation === "embedding_vector" && !this.shutdownStarted && this.embeddingRuntimeReady !== null;
    }

    public async requireToolContext(
        operation: ProviderBackedOperation,
        restore?: { exactCapability: true },
    ): Promise<ToolContext | MissingProviderConfigIssue> {
        if (this.shutdownStarted) {
            throw new Error("ProviderRuntime is shutting down.");
        }
        const validation = this.validate(operation);
        if (validation) {
            return validation;
        }
        if (operation !== "vector_only" && !this.embeddingRuntimePromise) {
            const artifacts = missingRuntimeArtifacts(this.config);
            if (artifacts) return artifacts;
        }

        if (operation === "vector_only") {
            // Reuse prepared state only once bootstrap has finished.
            if (this.embeddingRuntimeReady && !restore?.exactCapability) {
                return this.embeddingRuntimeReady;
            }
            if (!this.vectorRuntimePromise) {
                this.vectorRuntimePromise = this.trackPendingBootstrap(this.createRuntime(false).then((context) => {
                    this.toolContextRoles.set(context, "vector_only");
                    return context;
                }).catch((error) => {
                    this.vectorRuntimePromise = null;
                    throw error;
                }));
            }
            return this.vectorRuntimePromise;
        }

        if (!this.embeddingRuntimePromise) {
            this.embeddingRuntimePromise = this.trackPendingBootstrap(this.createRuntime(true).then((context) => {
                this.toolContextRoles.set(context, "embedding_vector");
                this.embeddingRuntimeReady = context;
                return context;
            }).catch((error) => {
                this.embeddingRuntimePromise = null;
                throw error;
            }));
        }
        return this.embeddingRuntimePromise;
    }

    /** Disposable mutation executors share provider ownership without allocating search services. */
    public async requireSyncContext(): Promise<ProviderSyncContext | MissingProviderConfigIssue> {
        if (this.shutdownStarted) {
            throw new Error("ProviderRuntime is shutting down.");
        }
        const validation = this.validate("embedding_vector");
        if (validation) return validation;
        if (!this.syncRuntimePromise) {
            const artifacts = missingRuntimeArtifacts(this.config);
            if (artifacts) return artifacts;
            this.syncRuntimePromise = this.trackPendingBootstrap(this.createRuntime(true, false).catch((error) => {
                this.syncRuntimePromise = null;
                throw error;
            }));
        }
        return this.syncRuntimePromise;
    }

    private createRuntime(requireEmbedding: boolean): Promise<ToolContext>;
    private createRuntime(requireEmbedding: true, withTools: false): Promise<ProviderSyncContext>;
    private async createRuntime(
        requireEmbedding: boolean,
        withTools = true,
    ): Promise<ToolContext | ProviderSyncContext> {
        const bootstrap = await perfSpan("provider.resolve_bootstrap", () => this.resolveRuntimeBootstrap(requireEmbedding));
        if (this.shutdownStarted) {
            throw new Error("ProviderRuntime shut down during bootstrap.");
        }
        const embedding = await perfSpan("provider.embedding_init", () => this.createEmbeddingProvider(bootstrap));
        let vectorDatabase: VectorDatabase | null = null;
        let vectorBackendTrackedInFlight = false;
        let context: Context | null = null;
        let syncManager: SyncManager | null = null;
        let reranker: Reranker | null = null;
        let toolHandlers: ToolHandlers | null = null;
        let releaseSetup: (() => void) | undefined;
        let sharingLifecycle = false;
        try {
            if (this.shutdownStarted) {
                throw new Error("ProviderRuntime shut down during bootstrap.");
            }
            vectorDatabase = await perfSpan("provider.vector_init", () => this.acquireSharedVectorBackend(bootstrap));
            this.inFlightVectorBackendConsumers.set(
                vectorDatabase,
                (this.inFlightVectorBackendConsumers.get(vectorDatabase) ?? 0) + 1,
            );
            vectorBackendTrackedInFlight = true;
            if (this.shutdownStarted) {
                throw new Error("ProviderRuntime shut down during bootstrap.");
            }
            context = new Context({
                embedding,
                vectorDatabase,
                vectorStoreProvider: this.config.vectorStoreProvider,
                rootMutationRuntime: this.mutationRuntime,
                indexingResourcePlanner: this.indexingResourcePlanner,
                navigationStore: this.navigationStore,
                ...(this.canReadSiblingRoot ? { canReadSiblingRoot: this.canReadSiblingRoot } : {}),
                ...(this.publicationRuntime ? { publicationRuntime: this.publicationRuntime } : {}),
            } satisfies ContextConfig);
            const shareToolLifecycle = withTools && this.startSyncLifecycle && this.watchSyncEnabled;
            const currentToolOwner = () => this.activeContexts.find(candidate => "toolHandlers" in candidate);
            // A settled owner already holds the publication list and watcher leases.
            const existing = shareToolLifecycle ? currentToolOwner() : undefined;
            sharingLifecycle = !!existing;
            syncManager = existing?.syncManager ?? new SyncManager(context, {
                watchEnabled: this.watchSyncEnabled,
                sourceObservation: this.sourceObservation,
                onSyncCompleted: this.createSyncCompletionHook(context),
                mutationRuntime: this.mutationRuntime,
                onLifecycleActivityChanged: this.onLifecycleActivityChanged,
                // The long-lived host syncs in a disposable worker so sync memory
                // leaves with it; workers need Linux process-group containment.
                ...(this.startSyncLifecycle && process.platform === "linux"
                    ? {
                        runSyncInWorker: async (codebasePath: string, execution: RootMutationExecution) => (
                            await startSupervisedSyncWorker({
                                codebasePath,
                                execution,
                                mutationRuntime: this.mutationRuntime,
                            })
                        ).completion,
                    }
                    : {}),
            });
            if (withTools) {
                reranker = await perfSpan("provider.reranker_init", () => this.createReranker(bootstrap));
                if (reranker) {
                    console.log(
                        `[RERANKER] ${bootstrap.reranker?.kind ?? "unknown"} reranker initialized.`,
                    );
                }
                const { ToolHandlers, SearchContinuationCoordinator } = await import("../core/handlers.js");
                if (shareToolLifecycle) {
                    // Serialize only the final attachment. Provider construction and
                    // model initialization must not block metadata-only requests.
                    while (this.toolLifecycleSetup) await this.toolLifecycleSetup;
                    this.toolLifecycleSetup = new Promise(resolve => { releaseSetup = resolve; });
                    // Another provider can finish bootstrap during reranker initialization.
                    const owner = currentToolOwner();
                    if (owner) {
                        syncManager = owner.syncManager;
                        sharingLifecycle = true;
                    } else if (!bootstrap.embeddingCapable) {
                        syncManager.startReadObservation();
                    }
                }
                this.searchContinuationCoordinator ??= new SearchContinuationCoordinator();
                toolHandlers = new ToolHandlers(
                    context,
                    syncManager,
                    this.runtimeFingerprint,
                    this.capabilities,
                    this.mutationRuntime,
                    this.now,
                    reranker,
                    undefined,
                    this.navigationStore,
                    this.runtimeOwnerGate,
                    this.searchContinuationCoordinator,
                    {
                        readFileMaxBytes: this.readFileMaxBytes,
                        ownDetachedMutationCompletion: (completion) => this.ownDetachedMutationCompletion(completion),
                        isAutomaticIndexing: (codebasePath) => this.isAutomaticIndexing(codebasePath),
                        requestAutomaticCreate: (codebasePath) => this.requestAutomaticCreate(codebasePath),
                        requestAutomaticReindex: (codebasePath, reason) => (
                            this.requestAutomaticReindex(codebasePath, reason)
                        ),
                        reclaimIdleMemoryForMutation: () => this.reclaimIdleMemoryForMutation(),
                    },
                );
            }

            await perfSpan("provider.sync_lifecycle", () => startProviderSyncLifecycle(syncManager!, {
                enabled: this.startSyncLifecycle && !sharingLifecycle,
                embeddingCapable: bootstrap.embeddingCapable,
                watcherEnabled: this.watchSyncEnabled,
            }));
            const observationRole = withTools ? (requireEmbedding ? "embedding_vector" : "vector_only") : "sync";
            // A shared manager exports once, under whichever tool role started first.
            const restoreRole = shareToolLifecycle && !sharingLifecycle && !this.restoredSourceObservations[observationRole]
                ? (requireEmbedding ? "vector_only" : "embedding_vector")
                : observationRole;
            const restoredObservations = this.restoredSourceObservations[restoreRole];
            if (restoredObservations) await syncManager.restoreSourceObservations(restoredObservations);
            if (sharingLifecycle && bootstrap.embeddingCapable) {
                await syncManager.watchCurrentPublications();
            }
            if (this.shutdownStarted) {
                throw new Error("ProviderRuntime shut down during bootstrap.");
            }

            if (sharingLifecycle && bootstrap.embeddingCapable) {
                syncManager.promoteReadObservation(context, this.createSyncCompletionHook(context));
            }
            const toolContext = toolHandlers ? {
                context,
                mutationRuntime: this.mutationRuntime,
                syncManager,
                capabilities: this.capabilities,
                reranker,
                runtimeFingerprint: this.runtimeFingerprint,
                toolHandlers,
                readFileMaxLines: this.readFileMaxLines,
                readFileMaxBytes: this.readFileMaxBytes,
                runtimeOwnerGate: this.runtimeOwnerGate,
                providerRuntime: this,
                // Raw host-wide provider contexts are never bound to an MCP
                // session: deny-all until a session wrapper supplies the
                // immutable per-session workspace policy.
                workspacePolicy: UNBOUND_WORKSPACE_POLICY,
            } : { context, syncManager };
            this.activeVectorBackends.add(vectorDatabase);
            if (vectorBackendTrackedInFlight) {
                const remaining = (this.inFlightVectorBackendConsumers.get(vectorDatabase) ?? 1) - 1;
                if (remaining <= 0) this.inFlightVectorBackendConsumers.delete(vectorDatabase);
                else this.inFlightVectorBackendConsumers.set(vectorDatabase, remaining);
                vectorBackendTrackedInFlight = false;
            }
            this.activeEmbeddings.add(embedding);
            if (reranker) this.activeRerankers.add(reranker);
            if (restoredObservations) delete this.restoredSourceObservations[restoreRole];
            this.activeContexts.push(toolContext);
            return toolContext;
        } catch (error) {
            // Until startup succeeds, these resources have no active runtime owner.
            // Drain work before releasing its dependencies, and preserve the startup
            // failure even when an individual cleanup throws or rejects.
            const cleanup = async (release: () => unknown): Promise<void> => {
                try {
                    await release();
                } catch {
                    // Every acquired resource must still get its cleanup attempt.
                }
            };
            if (!sharingLifecycle) await cleanup(() => syncManager?.stopAndDrainLifecycle());
            else if (bootstrap.embeddingCapable) await cleanup(() => syncManager?.rollbackReadObservationPromotion());
            await cleanup(() => toolHandlers?.releaseSearchContinuationOwnership());
            if (vectorDatabase) {
                let remainingInFlight = this.inFlightVectorBackendConsumers.get(vectorDatabase) ?? 0;
                if (vectorBackendTrackedInFlight) {
                    remainingInFlight = Math.max(0, remainingInFlight - 1);
                    if (remainingInFlight === 0) this.inFlightVectorBackendConsumers.delete(vectorDatabase);
                    else this.inFlightVectorBackendConsumers.set(vectorDatabase, remainingInFlight);
                }
                if (!this.activeVectorBackends.has(vectorDatabase) && remainingInFlight === 0) {
                    this.sharedVectorBackendPromise = null;
                    this.sharedVectorBackendKey = null;
                    await cleanup(() => vectorDatabase?.close?.());
                }
            }
            await cleanup(() => context?.dispose());
            await cleanup(() => reranker?.close?.());
            await cleanup(() => embedding.close());
            throw error;
        } finally {
            if (releaseSetup) {
                this.toolLifecycleSetup = undefined;
                releaseSetup();
            }
        }
    }

    private async resolveRuntimeBootstrap(
        requireEmbedding: boolean,
    ): Promise<ResolvedProviderRuntimeBootstrap> {
        const vectorBackend = this.config.vectorDbPath
            ? Object.freeze({
                kind: 'native' as const,
                databasePath: this.config.vectorDbPath,
            })
            : null;
        if (!vectorBackend) {
            throw new Error('MISSING_PROVIDER_CONFIG SATORI_VECTOR_PATH is not configured');
        }
        const rerankerProvider = resolveRerankerProvider(this.config);
        const reranker = !requireEmbedding || !this.capabilities.hasReranker()
            ? null
            : rerankerProvider === 'lateon'
                ? {
                    kind: 'lateon' as const,
                    modelDirectory: this.config.lateOnModelPath as string,
                    ...(this.config.lateOnProfileId !== undefined
                        ? { profileId: this.config.lateOnProfileId }
                        : {}),
                }
                : rerankerProvider === 'voyage'
                    ? {
                        kind: 'voyage' as const,
                        apiKey: this.config.voyageKey as string,
                        model: this.config.rankerModel || DEFAULT_VOYAGE_RERANKER_MODEL,
                    }
                    : null;
        const embedding = requireEmbedding
            ? Object.freeze({ kind: 'configured' as const })
            : Object.freeze({
                kind: 'metadata-only' as const,
                provider: this.config.encoderProvider,
                model: this.config.encoderModel,
                dimension: resolveConfiguredEmbeddingDimension(this.config),
                artifactDigest: this.config.embeddingArtifactDigest ?? null,
            });
        return Object.freeze({
            embedding,
            vectorBackend,
            reranker: reranker ? Object.freeze(reranker) : null,
            embeddingCapable: requireEmbedding,
        });
    }

    private async createEmbeddingProvider(
        bootstrap: ResolvedProviderRuntimeBootstrap,
    ): Promise<Embedding> {
        if (bootstrap.embedding.kind === 'metadata-only') {
            return new MetadataOnlyEmbedding(
                bootstrap.embedding.provider,
                bootstrap.embedding.model,
                bootstrap.embedding.dimension,
                bootstrap.embedding.artifactDigest,
            );
        }
        const embedding = await createEmbeddingInstance(this.config);
        logEmbeddingProviderInfo(this.config, embedding);
        return embedding;
    }

    private acquireSharedVectorBackend(
        bootstrap: ResolvedProviderRuntimeBootstrap,
    ): Promise<VectorDatabase> {
        const key = JSON.stringify(bootstrap.vectorBackend);
        if (this.sharedVectorBackendPromise && this.sharedVectorBackendKey === key) {
            return this.sharedVectorBackendPromise;
        }
        const created = this.createVectorBackend(bootstrap).catch((error) => {
            if (this.sharedVectorBackendPromise === created) {
                this.sharedVectorBackendPromise = null;
                this.sharedVectorBackendKey = null;
            }
            throw error;
        });
        this.sharedVectorBackendKey = key;
        this.sharedVectorBackendPromise = created;
        return created;
    }

    private async createVectorBackend(
        bootstrap: ResolvedProviderRuntimeBootstrap,
    ): Promise<VectorDatabase> {
        const moduleSpecifier = '@satori-code/core/native';
        // Core deliberately publishes this native boundary as CommonJS.
        // Requiring it lazily avoids Node's synthetic ESM named-export
        // module namespace object, which can observe getter-backed exports as undefined
        // in a detached compiled host.
        let NativeVectorDatabase: new (
            config: NativeConfig,
        ) => VectorDatabase;
        try {
            const resolvedModule = fs.realpathSync(
                requireFromProviderRuntime.resolve(moduleSpecifier),
            );
            const requireFromResolvedModule = createRequire(resolvedModule);
            ({ NativeVectorDatabase } = requireFromResolvedModule(resolvedModule) as {
                NativeVectorDatabase: new (
                    config: NativeConfig,
                ) => VectorDatabase;
            });
        } catch (error) {
            throw new Error(
                `${error instanceof Error ? error.message : String(error)} `
                + `(resolved through ${moduleSpecifier})`,
                { cause: error },
            );
        }
        return new NativeVectorDatabase({
            databasePath: bootstrap.vectorBackend.databasePath,
        });
    }

    private async createReranker(
        bootstrap: ResolvedProviderRuntimeBootstrap,
    ): Promise<Reranker | null> {
        if (!bootstrap.reranker) return null;
        switch (bootstrap.reranker.kind) {
            case 'voyage': {
                const { VoyageAIReranker } = await import("@satori-code/core");
                const { VoyageProjectionReranker } = await import("./voyage-reranker.js");
                return new VoyageProjectionReranker(new VoyageAIReranker({
                    apiKey: bootstrap.reranker.apiKey,
                    model: bootstrap.reranker.model,
                }));
            }
            case 'lateon': {
                const { LateOnReranker } = await import("./lateon-reranker.js");
                return new LateOnReranker({
                    modelDirectory: bootstrap.reranker.modelDirectory,
                    profileId: bootstrap.reranker.profileId,
                    getActiveMutationCount: () => this.mutationRuntime.listActiveMutations().length,
                    onExecutionPlanSelected: this.onExecutionPlanSelected,
                    executionPlan: this.lateOnExecutionPlan,
                });
            }
        }
    }

    private createSyncCompletionHook(context: Context): SyncCompletionHook {
        return async (codebasePath, _stats, assertMutationCurrent) => {
            assertMutationCurrent();
            const publication = context.getCurrentPublication(codebasePath);
            assertMutationCurrent();
            if (!publication || publication.publication.status !== 'complete') {
                throw new Error(`Incremental publication for '${codebasePath}' is not readable as one complete Publication.`);
            }
        };
    }

    public ownDetachedMutationCompletion(completion: Promise<void>): void {
        if (this.detachedMutationCompletions.has(completion)) return;
        this.detachedMutationCompletions.add(completion);
        this.onLifecycleActivityChanged?.();
        void completion.then(
            () => this.releaseDetachedMutationCompletion(completion),
            () => this.releaseDetachedMutationCompletion(completion),
        );
    }

    private releaseDetachedMutationCompletion(completion: Promise<void>): void {
        if (!this.detachedMutationCompletions.delete(completion)) return;
        this.onLifecycleActivityChanged?.();
    }

    private async drainDetachedMutationCompletions(): Promise<void> {
        while (this.detachedMutationCompletions.size > 0) {
            await Promise.allSettled([...this.detachedMutationCompletions]);
        }
    }

    private activeSyncManagers(): SyncManager[] {
        return [...new Set(this.activeContexts.map(context => context.syncManager))];
    }

    public getPreparedReadObservation(codebasePath: string): PreparedReadObservationResult | undefined {
        let firstUnavailable: PreparedReadObservationResult | undefined;
        for (const manager of this.activeSyncManagers()) {
            const result = manager.getPreparedReadObservation(codebasePath);
            if (result.available) return result;
            firstUnavailable ??= result;
        }
        return firstUnavailable;
    }

    public captureExternalSyncFlight(codebasePath: string): ExternalSyncFlight | undefined {
        if (this.activeContexts.length === 0) return undefined;
        const flights = this.activeSyncManagers().map((manager) => (
            manager.captureExternalSyncFlight(codebasePath)
        ));
        return {
            complete: async () => {
                for (const flight of flights) await flight.complete();
            },
        };
    }

    public getActiveLifecycleOperationCount(): number {
        return this.detachedMutationCompletions.size
            + this.navigationStore.getPendingSnapshotWriteCount()
            + this.activeSyncManagers().reduce(
                (count, manager) => count + manager.getActiveLifecycleOperationCount(),
                0,
            );
    }

    public async reclaimIdleMemoryForMutation(): Promise<void> {
        const tasks: Array<Promise<void>> = [];
        for (const reranker of this.activeRerankers) {
            const candidate = reranker as Reranker & { releaseIdleWorker?: () => Promise<void> };
            if (typeof candidate.releaseIdleWorker === "function") {
                tasks.push(candidate.releaseIdleWorker());
            }
        }
        for (const embedding of this.activeEmbeddings) {
            const candidate = embedding as Embedding & { releaseIdleWorker?: () => Promise<void> };
            if (typeof candidate.releaseIdleWorker === "function") {
                tasks.push(candidate.releaseIdleWorker());
            }
        }
        await Promise.allSettled(tasks);
    }

    public async shutdown(): Promise<void> {
        this.shutdownStarted = true;
        // Wait for any in-flight bootstrap to settle (and run its own cleanup
        // if it observed shutdownStarted) before tearing down active resources.
        while (this.pendingBootstraps.size > 0) {
            await Promise.all([...this.pendingBootstraps]);
        }
        this.embeddingRuntimeReady = null;
        this.embeddingRuntimePromise = null;
        this.vectorRuntimePromise = null;
        this.syncRuntimePromise = null;
        await this.drainDetachedMutationCompletions();
        const failures: unknown[] = [];
        const drain = async (tasks: (() => unknown)[]) => {
            const results = await Promise.allSettled(tasks.map(task => Promise.resolve().then(task)));
            for (const result of results) {
                if (result.status === "rejected") failures.push(result.reason);
            }
        };
        await drain([() => this.navigationStore.drainPendingSnapshotWrites()]);
        // A failed sibling must not allow shared providers to close while a
        // sync still uses them, or skip the later context snapshot drains.
        await drain(this.activeContexts.map(toolContext => () => toolContext.toolHandlers?.releaseSearchContinuationOwnership()));
        await drain(this.activeSyncManagers().map(manager => () => manager.stopAndDrainLifecycle()));
        const vectorBackends = new Set<VectorDatabase>(this.activeVectorBackends);
        for (const toolContext of this.activeContexts) {
            vectorBackends.add(toolContext.context.getVectorStore());
        }
        await drain([
            ...this.activeContexts.map(({ context }) => () => context.dispose?.()),
            ...Array.from(vectorBackends, backend => () => backend.close?.()),
            ...Array.from(this.activeEmbeddings, embedding => () => embedding.close()),
            ...Array.from(this.activeRerankers, reranker => () => reranker.close?.()),
        ]);
        this.activeContexts = [];
        this.activeVectorBackends.clear();
        this.sharedVectorBackendPromise = null;
        this.sharedVectorBackendKey = null;
        this.activeEmbeddings.clear();
        this.activeRerankers.clear();
        if (failures.length === 1) throw failures[0];
        if (failures.length) throw new AggregateError(failures, "Provider shutdown failed");
    }
}
