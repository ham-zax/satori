import fs from "node:fs";
import path from "node:path";
import {
    compareContractStrings,
    type PublicationNavigationStatus,
    type PublicationRef,
} from "@satori-code/core";
import type { CallGraphDirection, CallGraphSymbolRef } from "./search-types.js";
import type { FreshnessDecision } from "./sync.js";
import type {
    CompletionProofReason,
    CompletionProofValidationResult,
} from "./completion-proof.js";
import type { ManageIndexAction } from "./manage-types.js";
import type {
    AutomaticReindexReason,
    AutomaticReindexScheduleResult,
} from "./index-maintenance-coordinator.js";
import { classifyAutomaticMaintenanceFailure } from "./index-maintenance-coordinator.js";
import type {
    SearchGroupBy,
    SearchResultMode,
    SearchScope,
} from "./search-constants.js";
import type {
    CallGraphResponseEnvelope,
    FileOutlineResponseEnvelope,
    IndexingFailureMetadata,
    SearchRecommendedNextAction,
    SearchResponseEnvelope,
} from "./search-types.js";
import { SEARCH_RESPONSE_FORMAT_VERSION } from "./search-types.js";

type CodebaseStatus = "indexed" | "indexing" | "index_failed";

export type TrackedCodebaseInfo = Record<string, unknown> & {
    status: CodebaseStatus;
    lastUpdated?: string;
    indexStatus?: unknown;
    indexedFiles?: unknown;
    totalChunks?: unknown;
    added?: unknown;
    removed?: unknown;
    modified?: unknown;
    errorMessage?: unknown;
    lastAttemptedPercentage?: unknown;
};

export type TrackedRootEntry = {
    path: string;
    info: TrackedCodebaseInfo;
};

export type CompletionProbeDebugHint = {
    ok: false;
    reason: "probe_failed";
    message: string;
    action: string;
};

type SearchContext = {
    path: string;
    query: string;
    scope: SearchScope;
    groupBy: SearchGroupBy;
    resultMode: SearchResultMode;
    limit: number;
};

type CallGraphContext = {
    path: string;
    symbolRef: CallGraphSymbolRef;
    direction: CallGraphDirection;
    depth: number;
    limit: number;
};

export type TrackedRootIndexingOperation = {
    action: "create" | "reindex" | "sync";
    phase: string;
    generation: number;
};

/** Terminal failure of the latest create/reindex for a root that has no readable Publication. */
export type TrackedRootFailedIndexOperation = {
    error?: string;
    progress?: number;
    updatedAt: string;
};

export type TrackedRootReadinessState =
    | {
        state: "ready";
        root: TrackedRootEntry;
        proofDebugHint?: CompletionProbeDebugHint;
        publication: PublicationRef;
        navigationStatus: PublicationNavigationStatus;
        /** Set only when readiness was proven by the manifest-only light validator. */
        navigationProof?: "manifest_light";
        freshnessDecision?: FreshnessDecision;
    }
    | { state: "requires_reindex"; codebasePath: string; message?: string }
    | {
        state: "indexing";
        codebasePath: string;
        operation?: TrackedRootIndexingOperation;
        searchableGenerationAvailable: boolean;
        searchableRead?: Extract<TrackedRootReadinessState, { state: "ready" }>;
    }
    | { state: "index_failed"; codebasePath: string; info: TrackedCodebaseInfo }
    | { state: "not_indexed" }
    | { state: "stale_local"; codebasePath: string; reason: CompletionProofReason }
    | { state: "missing_collection"; codebasePath: string; collectionName?: string; proofDebugHint?: CompletionProbeDebugHint };

export type TrackedRootReadinessHost = {
    onReadinessPhase?(phase: ReadinessPhase, durationMs: number): void;
    isPathWithinCodebase(targetPath: string, rootPath: string): boolean;
    listTrackedRoots(): TrackedRootEntry[];
    getIndexingOperation?(codebasePath: string): TrackedRootIndexingOperation | undefined;
    getFailedIndexOperation?(codebasePath: string): TrackedRootFailedIndexOperation | undefined;
    hasSearchableGeneration?(codebasePath: string): boolean;
    validateCompletionProof(codebasePath: string): Promise<CompletionProofValidationResult>;
    /**
     * Optional manifest-only completion proof for status reads. When a
     * caller requests light navigation and this is present, readiness uses
     * it instead of the full proof; navigation reads never use it.
     */
    validateCompletionProofLight?(codebasePath: string): Promise<CompletionProofValidationResult>;
    probeLocalSearchCollectionState(codebasePath: string, selectedCollection?: string): Promise<{
        state: "ready" | "missing" | "unknown";
        collectionName?: string;
    }>;
    buildCreateHint(codebasePath: string): { tool: string; args: { action: string; path: string } };
    buildReindexHint(codebasePath: string): { tool: string; args: { action: string; path: string } };
    buildStatusHint(codebasePath: string): { tool: string; args: { action: string; path: string } };
    buildManageIndexRecommendedAction(action: ManageIndexAction, codebasePath: string, rationale: string): SearchRecommendedNextAction;
    buildStaleLocalMessage(codebasePath: string, requestedPath: string, reason: CompletionProofReason): string;
    requestAutomaticCreate?(codebasePath: string): boolean;
    requestAutomaticReindex?(
        codebasePath: string,
        reason: AutomaticReindexReason,
    ): Promise<AutomaticReindexScheduleResult>;
};

export type ReadinessPhase =
    | "tracked_root_resolution"
    | "completion_proof"
    | "collection_probe";

export class TrackedRootReadiness {
    private readonly evaluationFlights = new Map<string, Promise<TrackedRootReadinessState>>();

    constructor(private readonly host: TrackedRootReadinessHost) {}

    private measurePhase<T>(
        phase: ReadinessPhase,
        run: () => T,
        onPhase?: (phase: ReadinessPhase, durationMs: number) => void,
    ): T {
        const startedAt = performance.now();
        try {
            return run();
        } finally {
            const durationMs = Math.max(0, performance.now() - startedAt);
            this.host.onReadinessPhase?.(phase, durationMs);
            onPhase?.(phase, durationMs);
        }
    }

    // One caller's abort abandons only its own wait. The coalesced flight is
    // shared work owned by every waiter (and may schedule automatic
    // maintenance), so it is never cancelled or keyed by a signal here;
    // abandoning callers simply stop observing its outcome.
    private async awaitUnlessAborted<T>(
        promise: Promise<T>,
        signal: AbortSignal | undefined,
    ): Promise<T> {
        if (!signal) return promise;
        signal.throwIfAborted();
        let onAbort!: () => void;
        const cancelled = new Promise<never>((_resolve, reject) => {
            onAbort = () => reject(signal.reason);
            signal.addEventListener("abort", onAbort, { once: true });
        });
        // An abandoned wait must not surface the flight's later outcome.
        promise.catch(() => undefined);
        try {
            const result = await Promise.race([promise, cancelled]);
            signal.throwIfAborted();
            return result;
        } finally {
            signal.removeEventListener("abort", onAbort);
        }
    }

    private async measureAsyncPhase<T>(
        phase: ReadinessPhase,
        run: () => Promise<T>,
        onPhase?: (phase: ReadinessPhase, durationMs: number) => void,
    ): Promise<T> {
        const startedAt = performance.now();
        try {
            return await run();
        } finally {
            const durationMs = Math.max(0, performance.now() - startedAt);
            this.host.onReadinessPhase?.(phase, durationMs);
            onPhase?.(phase, durationMs);
        }
    }

    public resolveTrackedRoot(
        absolutePath: string,
        statuses: CodebaseStatus[],
    ): TrackedRootEntry | null {
        const statusSet = new Set(statuses);
        const matches = this.host.listTrackedRoots()
            .filter((entry) => (
                statusSet.has(entry.info.status)
                && this.host.isPathWithinCodebase(absolutePath, entry.path)
            ))
            .sort((a, b) => b.path.length - a.path.length || compareContractStrings(a.path, b.path));
        return matches[0] ?? null;
    }

    public buildMissingLocalCollectionMessage(codebasePath: string, requestedPath: string, collectionName?: string): string {
        const requestedPathDetail = requestedPath !== codebasePath
            ? ` Requested path: '${requestedPath}'.`
            : "";
        const collectionDetail = collectionName
            ? ` Vector collection is missing from the configured vector backend ('${collectionName}').`
            : " Vector collection is missing from the configured vector backend.";
        return `Codebase '${codebasePath}' has a current Publication whose configured vector collection is unavailable.${collectionDetail}${requestedPathDetail} Automatic maintenance did not recover this state; use manage_index with {"action":"reindex","path":"${codebasePath}"} as the explicit recovery override.`;
    }

    public buildMissingLocalCollectionSearchPayload(
        codebasePath: string,
        searchContext: SearchContext,
        collectionName?: string,
    ): SearchResponseEnvelope {
        return {
            formatVersion: SEARCH_RESPONSE_FORMAT_VERSION,
            status: "not_indexed",
            reason: "not_indexed",
            codebasePath,
            path: searchContext.path,
            query: searchContext.query,
            scope: searchContext.scope,
            groupBy: searchContext.groupBy,
            resultMode: searchContext.resultMode,
            limit: searchContext.limit,
            message: this.buildMissingLocalCollectionMessage(codebasePath, searchContext.path, collectionName),
            recommendedNextAction: this.host.buildManageIndexRecommendedAction(
                "reindex",
                codebasePath,
                "Rebuild the current Publication because its configured vector collection is unavailable.",
            ),
            hints: {
                reindex: this.host.buildReindexHint(codebasePath),
            },
            results: [],
        } as SearchResponseEnvelope;
    }

    private buildIndexingFailureMetadata(info: TrackedCodebaseInfo): IndexingFailureMetadata {
        return {
            errorMessage: typeof info.errorMessage === "string" ? info.errorMessage : null,
            lastAttemptedPercentage: typeof info.lastAttemptedPercentage === "number" && Number.isFinite(info.lastAttemptedPercentage)
                ? Number(info.lastAttemptedPercentage)
                : null,
            lastUpdated: typeof info.lastUpdated === "string" ? info.lastUpdated : null,
        };
    }

    private buildIndexFailedMessage(codebasePath: string, requestedPath: string, info: TrackedCodebaseInfo): string {
        const failure = this.buildIndexingFailureMetadata(info);
        const requestedPathDetail = requestedPath !== codebasePath
            ? ` Requested path: '${requestedPath}'.`
            : "";
        const errorDetail = failure.errorMessage
            ? ` Error: ${failure.errorMessage}`
            : " Error: unknown indexing failure.";
        const progressDetail = failure.lastAttemptedPercentage !== null
            ? ` Failed at: ${failure.lastAttemptedPercentage.toFixed(1)}% progress.`
            : "";
        const updatedDetail = failure.lastUpdated
            ? ` Failed at: ${failure.lastUpdated}.`
            : "";
        return `Codebase '${codebasePath}' has a failed indexing attempt.${requestedPathDetail}${errorDetail}${progressDetail}${updatedDetail} Satori will not serve semantic results from an unproven partial index. Run manage_index with {"action":"create","path":"${codebasePath}"} to restart indexing for this failed state.`;
    }

    public buildIndexFailedSearchPayload(
        codebasePath: string,
        searchContext: SearchContext,
        info: TrackedCodebaseInfo,
    ): SearchResponseEnvelope {
        return {
            formatVersion: SEARCH_RESPONSE_FORMAT_VERSION,
            status: "not_indexed",
            reason: "index_failed",
            codebasePath,
            path: searchContext.path,
            query: searchContext.query,
            scope: searchContext.scope,
            groupBy: searchContext.groupBy,
            resultMode: searchContext.resultMode,
            limit: searchContext.limit,
            message: this.buildIndexFailedMessage(codebasePath, searchContext.path, info),
            indexingFailure: this.buildIndexingFailureMetadata(info),
            recommendedNextAction: this.host.buildManageIndexRecommendedAction(
                "create",
                codebasePath,
                "Restart indexing because the previous attempt failed before a current Publication became readable.",
            ),
            hints: {
                create: this.host.buildCreateHint(codebasePath),
                status: this.host.buildStatusHint(codebasePath),
            },
            results: [],
        } as SearchResponseEnvelope;
    }

    public buildIndexFailedFileOutlinePayload(
        codebasePath: string,
        requestedPath: string,
        file: string,
        info: TrackedCodebaseInfo,
    ): FileOutlineResponseEnvelope {
        return {
            status: "not_indexed",
            reason: "index_failed",
            path: requestedPath,
            codebaseRoot: codebasePath,
            file,
            outline: null,
            hasMore: false,
            message: this.buildIndexFailedMessage(codebasePath, requestedPath, info),
            indexingFailure: this.buildIndexingFailureMetadata(info),
            hints: {
                create: this.host.buildCreateHint(codebasePath),
                status: this.host.buildStatusHint(codebasePath),
            },
        } as FileOutlineResponseEnvelope;
    }

    public buildIndexFailedCallGraphPayload(
        codebasePath: string,
        context: CallGraphContext,
        info: TrackedCodebaseInfo,
    ): CallGraphResponseEnvelope {
        return {
            status: "not_indexed",
            supported: false,
            reason: "index_failed",
            path: context.path,
            codebaseRoot: codebasePath,
            symbolRef: context.symbolRef,
            direction: context.direction,
            depth: context.depth,
            limit: context.limit,
            nodes: [],
            edges: [],
            notes: [],
            message: this.buildIndexFailedMessage(codebasePath, context.path, info),
            indexingFailure: this.buildIndexingFailureMetadata(info),
            hints: {
                create: this.host.buildCreateHint(codebasePath),
                status: this.host.buildStatusHint(codebasePath),
            },
        };
    }

    public buildMissingLocalCollectionFileOutlinePayload(
        codebasePath: string,
        requestedPath: string,
        file: string,
        collectionName?: string,
    ): FileOutlineResponseEnvelope {
        return {
            status: "not_indexed",
            reason: "not_indexed",
            path: requestedPath,
            file,
            outline: null,
            hasMore: false,
            message: this.buildMissingLocalCollectionMessage(codebasePath, requestedPath, collectionName),
            hints: {
                reindex: this.host.buildReindexHint(codebasePath),
            },
        };
    }

    public buildMissingLocalCollectionCallGraphPayload(
        codebasePath: string,
        context: CallGraphContext,
        collectionName?: string,
    ): CallGraphResponseEnvelope {
        return {
            status: "not_indexed",
            supported: false,
            reason: "not_indexed",
            path: context.path,
            codebaseRoot: codebasePath,
            symbolRef: context.symbolRef,
            direction: context.direction,
            depth: context.depth,
            limit: context.limit,
            nodes: [],
            edges: [],
            notes: [],
            message: this.buildMissingLocalCollectionMessage(codebasePath, context.path, collectionName),
            hints: {
                reindex: this.host.buildReindexHint(codebasePath),
            },
        };
    }

    public async prepareTrackedRootForRead(
        absolutePath: string,
        accessMode: "semantic" | "navigation" = "semantic",
        onPhase?: (phase: ReadinessPhase, durationMs: number) => void,
        options?: { allowAutomaticCreate?: boolean; allowAutomaticReindex?: boolean; signal?: AbortSignal; lightNavigation?: boolean },
    ): Promise<TrackedRootReadinessState> {
        options?.signal?.throwIfAborted();
        const root = this.measurePhase(
            "tracked_root_resolution",
            () => this.resolveTrackedRoot(absolutePath, ["indexed", "indexing"]),
            onPhase,
        );

        if (root?.info.status === "indexing") {
            const indexingRoot = root;
            const operation = this.host.getIndexingOperation?.(indexingRoot.path);
            const searchableGenerationAvailable =
                this.host.hasSearchableGeneration?.(indexingRoot.path) ?? false;
            let searchableRead: Extract<TrackedRootReadinessState, { state: "ready" }> | undefined;
            if (searchableGenerationAvailable && (operation?.action === "sync" || operation?.action === "reindex")) {
                const evaluated = await this.awaitUnlessAborted(
                    this.evaluateRootReadinessCoalesced(indexingRoot, accessMode, onPhase, options?.allowAutomaticReindex, options?.lightNavigation ?? false),
                    options?.signal,
                );
                if (evaluated.state === "ready") {
                    searchableRead = evaluated;
                }
            }
            return {
                state: "indexing",
                codebasePath: indexingRoot.path,
                ...(operation ? { operation } : {}),
                searchableGenerationAvailable,
                ...(searchableRead ? { searchableRead } : {}),
            };
        }

        if (!root) {
            const failed = this.host.getFailedIndexOperation?.(absolutePath);
            if (failed) {
                // A terminal failure is not a dead end for a transient cause:
                // the coordinator owns classification, backoff, and attempt
                // bounding, and reports whether it admitted a retry. Recovery
                // only targets the failed root itself; an ancestor create
                // would be a different root.
                const autoTarget = this.resolveAutomaticCreateTarget(absolutePath);
                const retryable = classifyAutomaticMaintenanceFailure({
                    phase: "failed",
                    error: failed.error,
                }) === "retryable_external";
                if (
                    retryable
                    && autoTarget === absolutePath
                    && options?.allowAutomaticCreate !== false
                    && this.host.requestAutomaticCreate?.(autoTarget)
                ) {
                    const operation = this.host.getIndexingOperation?.(autoTarget);
                    return {
                        state: "indexing",
                        codebasePath: autoTarget,
                        ...(operation ? { operation } : {}),
                        searchableGenerationAvailable: false,
                    };
                }
                return {
                    state: "index_failed",
                    codebasePath: absolutePath,
                    info: {
                        status: "index_failed",
                        lastUpdated: failed.updatedAt,
                        ...(failed.error !== undefined ? { errorMessage: failed.error } : {}),
                        ...(failed.progress !== undefined ? { lastAttemptedPercentage: failed.progress } : {}),
                    },
                };
            }
            if (options?.allowAutomaticCreate !== false && this.host.requestAutomaticCreate) {
                const autoTarget = this.resolveAutomaticCreateTarget(absolutePath);
                if (autoTarget && !this.host.getFailedIndexOperation?.(autoTarget) && this.host.requestAutomaticCreate(autoTarget)) {
                    const operation = this.host.getIndexingOperation?.(autoTarget);
                    return {
                        state: "indexing",
                        codebasePath: autoTarget,
                        ...(operation ? { operation } : {}),
                        searchableGenerationAvailable: false,
                    };
                }
            }
            return {
                state: "not_indexed",
            };
        }

        return this.awaitUnlessAborted(
            this.evaluateRootReadinessCoalesced(root, accessMode, onPhase, options?.allowAutomaticReindex, options?.lightNavigation ?? false),
            options?.signal,
        );
    }

    private resolveAutomaticCreateTarget(absolutePath: string): string | null {
        let candidate = absolutePath;
        for (;;) {
            if (fs.existsSync(path.join(candidate, ".git"))) {
                return candidate;
            }
            const parent = path.dirname(candidate);
            if (parent === candidate) return null;
            candidate = parent;
        }
    }

    private evaluateRootReadinessCoalesced(
        targetRoot: TrackedRootEntry,
        accessMode: "semantic" | "navigation",
        onPhase?: (phase: ReadinessPhase, durationMs: number) => void,
        allowAutomaticReindex = true,
        lightNavigation = false,
    ): Promise<TrackedRootReadinessState> {
        const key = `${targetRoot.path}\0${targetRoot.info.status}\0${accessMode}\0${allowAutomaticReindex}\0${lightNavigation ? 'light' : 'full'}`;
        const existing = this.evaluationFlights.get(key);
        if (existing) return existing;

        const flight = this.evaluateRootReadiness(targetRoot, accessMode, onPhase, allowAutomaticReindex, lightNavigation);
        this.evaluationFlights.set(key, flight);
        void flight.then(
            () => {
                if (this.evaluationFlights.get(key) === flight) {
                    this.evaluationFlights.delete(key);
                }
            },
            () => {
                if (this.evaluationFlights.get(key) === flight) {
                    this.evaluationFlights.delete(key);
                }
            },
        );
        return flight;
    }

    private async scheduleAutomaticReindex(
        codebasePath: string,
        reason: AutomaticReindexReason,
    ): Promise<Extract<TrackedRootReadinessState, { state: "indexing" }> | null> {
        if (!this.host.requestAutomaticReindex) return null;
        try {
            const scheduled = await this.host.requestAutomaticReindex(codebasePath, reason);
            if (scheduled.outcome !== "started" && scheduled.outcome !== "coalesced") {
                return null;
            }
            const operation = this.host.getIndexingOperation?.(codebasePath);
            return {
                state: "indexing",
                codebasePath,
                ...(operation ? { operation } : {}),
                searchableGenerationAvailable: this.host.hasSearchableGeneration?.(codebasePath) ?? false,
            };
        } catch {
            return null;
        }
    }

    private async evaluateRootReadiness(
        targetRoot: TrackedRootEntry,
        accessMode: "semantic" | "navigation",
        onPhase?: (phase: ReadinessPhase, durationMs: number) => void,
        allowAutomaticReindex = true,
        lightNavigation = false,
    ): Promise<TrackedRootReadinessState> {
        const effectiveRoot = targetRoot.path;
        const lightValidator = this.host.validateCompletionProofLight;
        const useLightValidator = lightNavigation
            && accessMode !== "navigation"
            && lightValidator !== undefined;

        const completionProof = await this.measureAsyncPhase(
            "completion_proof",
            () => (useLightValidator && lightValidator
                ? lightValidator(effectiveRoot)
                : this.host.validateCompletionProof(effectiveRoot)),
            onPhase,
        );
        if (completionProof.outcome === "policy_incompatible") {
            if (completionProof.reason === "runtime_policy_incompatible") {
                const indexing = allowAutomaticReindex && await this.scheduleAutomaticReindex(
                    effectiveRoot,
                    "runtime_policy_incompatible",
                );
                if (indexing) return indexing;
            }
            return {
                state: "requires_reindex",
                codebasePath: effectiveRoot,
                message: "The accepted index policy is incompatible with the repository's current runtime policy inputs.",
            };
        }
        if (completionProof.outcome === "stale_local") {
            if (completionProof.reason === "requires_reindex") {
                const indexing = allowAutomaticReindex && await this.scheduleAutomaticReindex(effectiveRoot, "requires_reindex");
                if (indexing) return indexing;
                return {
                    state: "requires_reindex",
                    codebasePath: effectiveRoot,
                    message: "The current Publication requires a fresh reindex for this runtime.",
                };
            }
            return {
                state: "stale_local",
                codebasePath: effectiveRoot,
                reason: completionProof.reason || "missing_publication",
            };
        }

        if (
            completionProof.outcome !== "valid"
            || !completionProof.publication
            || !completionProof.navigationStatus
        ) {
            return {
                state: "stale_local",
                codebasePath: effectiveRoot,
                reason: completionProof.reason ?? "probe_failed",
            };
        }

        if (
            accessMode === "navigation"
            && (completionProof.navigationStatus === "missing"
                || completionProof.navigationStatus === "incompatible")
        ) {
            const indexing = allowAutomaticReindex && await this.scheduleAutomaticReindex(
                effectiveRoot,
                "navigation_reindex_required",
            );
            if (indexing) return indexing;
        }

        const collectionName = completionProof.publication.publication.vector.collectionName;
        const collectionState = await this.measureAsyncPhase(
            "collection_probe",
            () => this.host.probeLocalSearchCollectionState(effectiveRoot, collectionName),
            onPhase,
        );
        if (targetRoot.info.status === "indexing" && (collectionState.state !== "ready"
            || collectionState.collectionName !== collectionName)) {
            return { state: "stale_local", codebasePath: effectiveRoot, reason: "probe_failed" };
        }
        if (collectionState.state === "missing") {
            const indexing = allowAutomaticReindex && await this.scheduleAutomaticReindex(
                effectiveRoot,
                "missing_collection",
            );
            if (indexing) return indexing;
            return {
                state: "missing_collection",
                codebasePath: effectiveRoot,
                collectionName: collectionState.collectionName ?? collectionName,
            };
        }

        return {
            state: "ready",
            root: targetRoot,
            publication: completionProof.publication,
            navigationStatus: completionProof.navigationStatus,
            ...(useLightValidator ? { navigationProof: "manifest_light" as const } : {}),
        };
    }
}
