import { SEARCH_SOURCE_RECOVERY } from "./search-recovery.js";
import { DEFAULT_MANAGE_RETRY_AFTER_MS } from "../config.js";
import type { VectorBackendDiagnostic } from "./backend-diagnostics.js";
import type { CallGraphDirection, CallGraphSymbolRef } from "./search-types.js";
import type { CompletionProofReason } from "./completion-proof.js";
import type {
    ManageIndexAction,
    ManageIndexReason,
    ManageIndexResponseEnvelope,
    ManageIndexStatus,
} from "./manage-types.js";
import type { SearchGroupBy, SearchResultMode, SearchScope } from "./search-constants.js";
import type {
    CallGraphResponseEnvelope,
    CallGraphResponseReason,
    CallGraphResponseStatus,
    FileOutlineResponseEnvelope,
    FileOutlineStatus,
    FingerprintCompatibilityDiagnostics,
    NonOkReason,
    SearchDebugMode,
    SearchReadinessDebugHint,
    SearchRecommendedNextAction,
    SearchResponseEnvelope,
} from "./search-types.js";
import { SEARCH_RESPONSE_FORMAT_VERSION } from "./search-types.js";
import type { FreshnessDecision } from "./sync.js";
import type { WarningCode } from "./warnings.js";
import type { ReindexPreflightResult } from "./working-tree-state.js";

type SearchContext = {
    path: string;
    query: string;
    scope: SearchScope;
    groupBy: SearchGroupBy;
    resultMode: SearchResultMode;
    limit: number;
};

type FreshnessBlockProjection = Readonly<{
    debugMode: SearchDebugMode;
    freshnessDecision: FreshnessDecision;
    readiness: SearchReadinessDebugHint;
}>;

type CallGraphContext = {
    path: string;
    symbolRef: CallGraphSymbolRef;
    direction: CallGraphDirection;
    depth: number;
    limit: number;
};

export type ToolResponseBuildersHost = {
    buildManageIndexRecommendedAction(
        action: "create" | "reindex" | "sync" | "status",
        codebasePath: string,
        rationale: string,
    ): SearchRecommendedNextAction;
    buildCreateHint(codebasePath: string): { tool: string; args: { action: string; path: string } };
    buildReindexHint(codebasePath: string): { tool: string; args: { action: string; path: string } };
    buildSyncHint(codebasePath: string): { tool: string; args: { action: string; path: string } };
    buildStatusHint(codebasePath: string): { tool: string; args: { action: string; path: string } };
    buildStaleLocalHint(codebasePath: string, reason: CompletionProofReason): Record<string, unknown>;
    buildStaleLocalMessage(codebasePath: string, requestedPath: string, reason: CompletionProofReason): string;
    buildIndexingMetadata(codebasePath: string): {
        progressPct: number | null;
        lastUpdated: string | null;
        phase: string | null;
    };
    buildCompatibilityDiagnostics(codebasePath: string): FingerprintCompatibilityDiagnostics;
};

export class ToolResponseBuilders {
    constructor(private readonly host: ToolResponseBuildersHost) {}

    private buildCompactManageMessage(humanText: string): string {
        const firstLine = humanText
            .split(/\r?\n/)
            .map((line) => line.trim())
            .find((line) => line.length > 0);
        if (!firstLine) {
            return "";
        }
        return firstLine.length > 240
            ? `${firstLine.slice(0, 237)}...`
            : firstLine;
    }

    public buildManageResponseEnvelope(
        action: ManageIndexAction,
        codebasePath: string,
        status: ManageIndexStatus,
        humanText: string,
        options: {
            reason?: ManageIndexReason;
            code?: ManageIndexResponseEnvelope["code"];
            warnings?: WarningCode[];
            hints?: Record<string, unknown>;
            preflight?: ReindexPreflightResult;
            message?: string;
            detail?: ManageIndexResponseEnvelope["detail"];
            symbolQuality?: ManageIndexResponseEnvelope["symbolQuality"];
            languageCapabilities?: ManageIndexResponseEnvelope["languageCapabilities"];
            structuralCoverage?: ManageIndexResponseEnvelope["structuralCoverage"];
            operation?: ManageIndexResponseEnvelope["operation"];
            publication?: ManageIndexResponseEnvelope["publication"];
            sourceFreshness?: ManageIndexResponseEnvelope["sourceFreshness"];
            pendingSync?: ManageIndexResponseEnvelope["pendingSync"];
        } = {},
    ): ManageIndexResponseEnvelope {
        if (options.preflight?.explanation) {
            humanText += `\nPreflight: ${options.preflight.explanation}`;
        }
        const envelope: ManageIndexResponseEnvelope = {
            tool: "manage_index",
            version: 1,
            action,
            path: codebasePath,
            status,
            message: options.message || this.buildCompactManageMessage(humanText),
            humanText,
        };
        if (options.reason) {
            envelope.reason = options.reason;
        }
        if (action === "status" && options.detail) {
            envelope.detail = options.detail;
        }
        if (options.code) {
            envelope.code = options.code;
        }
        if (Array.isArray(options.warnings) && options.warnings.length > 0) {
            envelope.warnings = [...new Set(options.warnings)];
        }
        if (options.hints && Object.keys(options.hints).length > 0) {
            envelope.hints = options.hints;
        }
        if (options.preflight) {
            envelope.preflight = {
                outcome: options.preflight.outcome,
                confidence: options.preflight.confidence,
                probeFailed: options.preflight.probeFailed === true,
            };
        }
        if (options.symbolQuality) {
            envelope.symbolQuality = options.symbolQuality;
        }
        if (options.languageCapabilities) {
            envelope.languageCapabilities = options.languageCapabilities;
        }
        if (options.structuralCoverage) {
            envelope.structuralCoverage = options.structuralCoverage;
        }
        if (options.operation) {
            envelope.operation = options.operation;
        }
        if (options.publication) {
            envelope.publication = options.publication;
        }
        if (options.sourceFreshness) {
            envelope.sourceFreshness = options.sourceFreshness;
        }
        if (options.pendingSync) {
            envelope.pendingSync = options.pendingSync;
        }
        return envelope;
    }

    public manageResponseFromEnvelope(
        envelope: ManageIndexResponseEnvelope,
    ): { content: Array<{ type: "text"; text: string }> } {
        return {
            content: [{
                type: "text",
                text: JSON.stringify(envelope),
            }],
        };
    }

    public manageResponse(
        action: ManageIndexAction,
        codebasePath: string,
        status: ManageIndexStatus,
        humanText: string,
        options: {
            reason?: ManageIndexReason;
            code?: ManageIndexResponseEnvelope["code"];
            warnings?: WarningCode[];
            hints?: Record<string, unknown>;
            preflight?: ReindexPreflightResult;
            message?: string;
            detail?: ManageIndexResponseEnvelope["detail"];
            symbolQuality?: ManageIndexResponseEnvelope["symbolQuality"];
            languageCapabilities?: ManageIndexResponseEnvelope["languageCapabilities"];
            structuralCoverage?: ManageIndexResponseEnvelope["structuralCoverage"];
            operation?: ManageIndexResponseEnvelope["operation"];
            publication?: ManageIndexResponseEnvelope["publication"];
            sourceFreshness?: ManageIndexResponseEnvelope["sourceFreshness"];
            pendingSync?: ManageIndexResponseEnvelope["pendingSync"];
        } = {},
    ): { content: Array<{ type: "text"; text: string }> } {
        return this.manageResponseFromEnvelope(
            this.buildManageResponseEnvelope(action, codebasePath, status, humanText, options),
        );
    }

    public manageVectorBackendResponse(
        action: ManageIndexAction,
        codebasePath: string,
        diagnostic: VectorBackendDiagnostic,
        humanText = diagnostic.message,
        operation?: ManageIndexResponseEnvelope["operation"],
    ): { content: Array<{ type: "text"; text: string }> } {
        return this.manageResponse(action, codebasePath, "error", humanText, {
            reason: "vector_backend_unavailable",
            code: diagnostic.code,
            message: diagnostic.message,
            hints: diagnostic.hints,
            operation,
        });
    }

    public buildRequiresReindexPayload(
        codebasePath: string,
        detail?: string,
        searchContext?: SearchContext,
    ): Record<string, unknown> {
        const detailLine = detail ? `${detail}\n\n` : "";
        const base = searchContext ? {
            formatVersion: SEARCH_RESPONSE_FORMAT_VERSION,
            path: searchContext.path,
            query: searchContext.query,
            scope: searchContext.scope,
            groupBy: searchContext.groupBy,
            resultMode: searchContext.resultMode,
            limit: searchContext.limit,
        } : {};
        const compatibility = this.host.buildCompatibilityDiagnostics(codebasePath);
        const message = `${detailLine}The index at '${codebasePath}' is incompatible with the current runtime and must be rebuilt. Automatic maintenance did not recover this state; use manage_index with {"action":"reindex","path":"${codebasePath}"} as the explicit recovery override.`;
        return {
            ...base,
            status: "requires_reindex",
            reason: "requires_reindex" as NonOkReason,
            codebasePath,
            results: [],
            message,
            recommendedNextAction: this.host.buildManageIndexRecommendedAction(
                "reindex",
                codebasePath,
                "Rebuild the incompatible index before retrying search.",
            ),
            hints: {
                reindex: this.host.buildReindexHint(codebasePath),
            },
            compatibility,
        };
    }

    public buildRequiresReindexCallGraphPayload(
        codebasePath: string,
        detail: string | undefined,
        context: CallGraphContext,
        reason: Extract<
            NonOkReason,
            | "requires_reindex"
            | "partial_index_navigation_unavailable"
            | "missing_symbol_registry"
            | "missing_relationship_navigation"
            | "incompatible_symbol_registry"
            | "incompatible_relationship_navigation"
        > = "requires_reindex",
    ): CallGraphResponseEnvelope {
        const detailLine = detail ? `${detail}\n\n` : "";
        return {
            status: "requires_reindex",
            supported: false,
            reason,
            path: context.path,
            codebasePath,
            symbolRef: context.symbolRef,
            direction: context.direction,
            depth: context.depth,
            limit: context.limit,
            nodes: [],
            edges: [],
            notes: [],
            message: `${detailLine}The index at '${codebasePath}' is missing or has incompatible Publication navigation and must be rebuilt. Automatic maintenance did not recover this state; use manage_index with {"action":"reindex","path":"${codebasePath}"} as the explicit recovery override.`,
            hints: {
                reindex: this.host.buildReindexHint(codebasePath),
            },
            compatibility: this.host.buildCompatibilityDiagnostics(codebasePath),
        };
    }

    public buildNotReadySearchPayload(
        codebasePath: string,
        searchContext: SearchContext,
    ): SearchResponseEnvelope {
        const indexing = this.host.buildIndexingMetadata(codebasePath) as {
            progressPct: number | null;
            lastUpdated: string | null;
            phase: string | null;
            mode?: "indexing" | "auto_indexing";
            autoIndexing?: boolean;
        };
        const isAuto = indexing?.autoIndexing === true;
        const progressParts: string[] = [];
        if (typeof indexing?.progressPct === "number" && Number.isFinite(indexing.progressPct)) {
            progressParts.push(`${indexing.progressPct.toFixed(0)}% complete`);
        }
        if (typeof indexing?.phase === "string" && indexing.phase.trim().length > 0) {
            progressParts.push(`phase: ${indexing.phase.trim()}`);
        }
        const progressDetail = progressParts.length > 0 ? ` (${progressParts.join(", ")})` : "";
        return {
            formatVersion: SEARCH_RESPONSE_FORMAT_VERSION,
            status: "not_ready",
            reason: "indexing",
            retryAfterMs: DEFAULT_MANAGE_RETRY_AFTER_MS,
            codebasePath,
            path: searchContext.path,
            query: searchContext.query,
            scope: searchContext.scope,
            groupBy: searchContext.groupBy,
            resultMode: searchContext.resultMode,
            limit: searchContext.limit,
            message: isAuto
                ? `Codebase '${codebasePath}' is auto-indexing in the background${progressDetail}. Do not sleep or poll in a loop (including manage_index status): read entry files (for example with read_file) or search with rg/grep while indexing runs, then retry search_codebase after ${DEFAULT_MANAGE_RETRY_AFTER_MS}ms.`
                : `Codebase '${codebasePath}' is currently indexing${progressDetail}. Do not sleep or poll in a loop (including manage_index status): read entry files (for example with read_file) or search with rg/grep while indexing runs in the background, then retry search_codebase after ${DEFAULT_MANAGE_RETRY_AFTER_MS}ms.`,
            recommendedNextAction: this.host.buildManageIndexRecommendedAction(
                "status",
                codebasePath,
                isAuto
                    ? `Auto-indexing runs in the background. Do not sleep or poll in a loop; read entry files (for example with read_file) or search with rg/grep, then retry search_codebase after ${DEFAULT_MANAGE_RETRY_AFTER_MS}ms (or check manage_index status once).`
                    : `Indexing runs in the background. Do not sleep or poll in a loop; read entry files (for example with read_file) or search with rg/grep, then retry search_codebase after ${DEFAULT_MANAGE_RETRY_AFTER_MS}ms (or check manage_index status once).`,
            ),
            hints: {
                status: this.host.buildStatusHint(codebasePath),
                debugIndexing: {
                    completionProof: "current_publication",
                },
            },
            indexing,
            results: [],
        } as SearchResponseEnvelope;
    }

    public buildFreshnessBlockedSearchPayload(
        codebasePath: string,
        freshnessDecision: FreshnessDecision,
        searchContext: SearchContext,
    ): SearchResponseEnvelope | null {
        switch (freshnessDecision.mode) {
            case "skipped_indexing":
                return this.buildNotReadySearchPayload(codebasePath, searchContext);

            case "skipped_requires_reindex": {
                const detail = freshnessDecision.errorMessage
                    ? `Search blocked because this codebase requires reindex (${freshnessDecision.errorMessage}).`
                    : "Search blocked because this codebase requires reindex.";
                const payload = this.buildRequiresReindexPayload(codebasePath, detail, searchContext) as unknown as SearchResponseEnvelope;
                return payload;
            }

            case "skipped_missing_path":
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
                    message: `Indexed codebase path '${codebasePath}' no longer exists. Search cannot serve stale vector results for this path.`,
                    recommendedNextAction: this.host.buildManageIndexRecommendedAction(
                        "create",
                        searchContext.path,
                        "Recreate the index for the requested path after the previously indexed root disappeared.",
                    ),
                    hints: {
                        create: this.host.buildCreateHint(searchContext.path),
                    },
                    results: [],
                } as SearchResponseEnvelope;

            case "ignore_reload_failed": {
                const fallbackLine = freshnessDecision.fallbackSyncExecuted
                    ? " Fallback incremental sync was executed, but ignore-rule reconciliation did not complete deterministically."
                    : "";
                const detail = `Search blocked because ignore-rule reconciliation failed (${freshnessDecision.errorMessage || "unknown_ignore_reload_error"}).${fallbackLine}`;
                const payload = this.buildRequiresReindexPayload(codebasePath, detail, searchContext) as unknown as SearchResponseEnvelope;
                return payload;
            }

            case "coalesced":
                if (typeof freshnessDecision.errorMessage === "string"
                    && freshnessDecision.errorMessage.trim().length > 0) {
                    const fallbackLine = freshnessDecision.fallbackSyncExecuted
                        ? " Fallback incremental sync was executed, but freshness still could not be proven."
                        : "";
                    const detail = `Search blocked because coalesced in-flight sync failed (${freshnessDecision.errorMessage}).${fallbackLine}`;
                    const payload = this.buildRequiresReindexPayload(codebasePath, detail, searchContext) as unknown as SearchResponseEnvelope;
                    return payload;
                }
                return null;

            case "synced":
            case "skipped_recent":
            case "skipped_source_unchanged":
            case "reconciled_ignore_change":
            case "skipped_mutation_in_progress":
            case "served_previous_generation":
            case "skipped_source_checkpoint_unavailable":
            case "read_only":
                return null;

            default: {
                const exhaustive: never = freshnessDecision.mode;
                return exhaustive;
            }
        }
    }

    public buildSourceStateUnverifiedSearchPayload(
        codebasePath: string,
        searchContext: SearchContext,
        detail: string,
        reason: Extract<NonOkReason, "source_changed_during_request" | "source_state_unverified">
            = "source_state_unverified",
        projection?: FreshnessBlockProjection,
    ): SearchResponseEnvelope {
        const exposeFreshnessEvidence = projection?.debugMode === "freshness"
            || projection?.debugMode === "full";
        return {
            formatVersion: SEARCH_RESPONSE_FORMAT_VERSION,
            status: "not_ready",
            reason,
            codebaseRoot: codebasePath,
            path: searchContext.path,
            query: searchContext.query,
            scope: searchContext.scope,
            groupBy: searchContext.groupBy,
            resultMode: searchContext.resultMode,
            limit: searchContext.limit,
            message: detail,
            ...(exposeFreshnessEvidence
                ? { freshnessDecision: projection.freshnessDecision }
                : {}),
            recommendedNextAction: reason === "source_changed_during_request"
                ? {
                    tool: "search_codebase",
                    args: {
                        path: searchContext.path,
                        query: searchContext.query,
                        scope: searchContext.scope,
                        groupBy: searchContext.groupBy,
                        resultMode: searchContext.resultMode,
                        limit: searchContext.limit,
                    },
                    reason: "Retry the search after active source editing settles.",
                }
                : this.host.buildManageIndexRecommendedAction(
                    "sync",
                    codebasePath,
                    "Verify the active publication against the current source before retrying search.",
                ),
            hints: {
                ...(reason === "source_state_unverified"
                    ? { sync: this.host.buildSyncHint(codebasePath) }
                    : {}),
                ...(exposeFreshnessEvidence
                    ? { debugSearch: { readiness: projection.readiness } }
                    : {}),
            },
            results: [],
        } as SearchResponseEnvelope;
    }

    public buildVectorBackendSearchPayload(
        diagnostic: { code: string; message: string; hints?: Record<string, unknown> },
        searchContext: SearchContext,
    ): SearchResponseEnvelope {
        return {
            formatVersion: SEARCH_RESPONSE_FORMAT_VERSION,
            status: "not_ready",
            reason: "vector_backend_unavailable",
            code: diagnostic.code,
            path: searchContext.path,
            query: searchContext.query,
            scope: searchContext.scope,
            groupBy: searchContext.groupBy,
            resultMode: searchContext.resultMode,
            limit: searchContext.limit,
            message: diagnostic.message + SEARCH_SOURCE_RECOVERY,
            hints: diagnostic.hints,
            results: [],
        } as SearchResponseEnvelope;
    }

    public buildEmbeddingProviderSearchPayload(
        diagnostic: { code: string; message: string; hints?: Record<string, unknown> },
        searchContext: SearchContext,
    ): SearchResponseEnvelope {
        return {
            formatVersion: SEARCH_RESPONSE_FORMAT_VERSION,
            status: "not_ready",
            reason: "embedding_provider_unavailable",
            code: diagnostic.code,
            path: searchContext.path,
            query: searchContext.query,
            scope: searchContext.scope,
            groupBy: searchContext.groupBy,
            resultMode: searchContext.resultMode,
            limit: searchContext.limit,
            message: diagnostic.message + SEARCH_SOURCE_RECOVERY,
            hints: diagnostic.hints,
            results: [],
        } as SearchResponseEnvelope;
    }

    public buildInvalidSearchRequestPayload(
        searchContext: SearchContext,
        message: string,
        status: SearchResponseEnvelope["status"] = "not_ready",
        reason?: NonOkReason,
    ): SearchResponseEnvelope {
        return {
            formatVersion: SEARCH_RESPONSE_FORMAT_VERSION,
            status,
            ...(reason ? { reason } : {}),
            path: searchContext.path,
            query: searchContext.query,
            scope: searchContext.scope,
            groupBy: searchContext.groupBy,
            resultMode: searchContext.resultMode,
            limit: searchContext.limit,
            message,
            results: [],
        } as SearchResponseEnvelope;
    }

    public buildNotReadyFileOutlinePayload(
        codebasePath: string,
        file: string,
        requestedPath: string,
    ): FileOutlineResponseEnvelope & Record<string, unknown> {
        return {
            status: "not_ready",
            reason: "indexing",
            path: requestedPath,
            codebaseRoot: codebasePath,
            file,
            outline: null,
            hasMore: false,
            message: `Codebase '${codebasePath}' is currently indexing. Retry file_outline after indexing finishes.`,
            hints: {
                status: this.host.buildStatusHint(codebasePath),
                debugIndexing: {
                    completionProof: "current_publication",
                },
            },
            indexing: this.host.buildIndexingMetadata(codebasePath),
        };
    }

    public buildNotIndexedFileOutlinePayload(
        file: string,
        requestedPath: string,
        staleLocal?: { codebaseRoot: string; reason: CompletionProofReason },
    ): FileOutlineResponseEnvelope & Record<string, unknown> {
        if (staleLocal) {
            return {
                status: "requires_reindex",
                reason: "requires_reindex",
                path: requestedPath,
                file,
                outline: null,
                hasMore: false,
                message: this.host.buildStaleLocalMessage(staleLocal.codebaseRoot, requestedPath, staleLocal.reason),
                hints: {
                    reindex: this.host.buildReindexHint(staleLocal.codebaseRoot),
                    staleLocal: this.host.buildStaleLocalHint(staleLocal.codebaseRoot, staleLocal.reason),
                },
            };
        }
        return {
            status: "not_indexed",
            reason: "not_indexed",
            path: requestedPath,
            file,
            outline: null,
            hasMore: false,
            message: `Codebase '${requestedPath}' (or any parent) is not indexed.`,
            hints: {
                create: this.host.buildCreateHint(requestedPath),
            },
        };
    }

    public buildInvalidFileOutlineRequestPayload(
        requestedPath: string,
        file: string,
        message: string,
        status: FileOutlineStatus = "not_ready",
        reason?: NonOkReason | "invalid_request",
    ): FileOutlineResponseEnvelope {
        return {
            status,
            ...(reason ? { reason } : {}),
            path: requestedPath,
            file,
            outline: null,
            hasMore: false,
            message,
        };
    }

    public buildNotIndexedCallGraphPayload(
        context: CallGraphContext,
        staleLocal?: { codebaseRoot: string; reason: CompletionProofReason },
    ): CallGraphResponseEnvelope {
        const baseHints: Record<string, unknown> = staleLocal
            ? {
                reindex: this.host.buildReindexHint(staleLocal.codebaseRoot),
                staleLocal: this.host.buildStaleLocalHint(staleLocal.codebaseRoot, staleLocal.reason),
            }
            : {
                create: this.host.buildCreateHint(context.path),
            };
        return {
            status: staleLocal ? "requires_reindex" : "not_indexed",
            supported: false,
            reason: staleLocal ? "requires_reindex" : "not_indexed",
            path: context.path,
            symbolRef: context.symbolRef,
            direction: context.direction,
            depth: context.depth,
            limit: context.limit,
            nodes: [],
            edges: [],
            notes: [],
            message: staleLocal
                ? this.host.buildStaleLocalMessage(staleLocal.codebaseRoot, context.path, staleLocal.reason)
                : `Codebase '${context.path}' (or any parent) is not indexed.`,
            hints: baseHints,
        };
    }

    public buildNotReadyCallGraphPayload(
        codebasePath: string,
        context: CallGraphContext,
    ): CallGraphResponseEnvelope {
        return {
            status: "not_ready",
            supported: false,
            reason: "indexing",
            path: context.path,
            codebaseRoot: codebasePath,
            symbolRef: context.symbolRef,
            direction: context.direction,
            depth: context.depth,
            limit: context.limit,
            nodes: [],
            edges: [],
            notes: [],
            message: `Codebase '${codebasePath}' is currently indexing. Retry after indexing finishes.`,
            hints: {
                status: this.host.buildStatusHint(codebasePath),
                debugIndexing: {
                    completionProof: "current_publication",
                },
            },
            indexing: this.host.buildIndexingMetadata(codebasePath),
        };
    }

    public buildInvalidCallGraphRequestPayload(
        context: CallGraphContext,
        message: string,
        status: CallGraphResponseStatus = "not_ready",
        reason?: CallGraphResponseReason,
    ): CallGraphResponseEnvelope {
        return {
            status,
            supported: false,
            ...(reason ? { reason } : {}),
            path: context.path,
            symbolRef: context.symbolRef,
            direction: context.direction,
            depth: context.depth,
            limit: context.limit,
            nodes: [],
            edges: [],
            notes: [],
            notesTruncated: false,
            totalNoteCount: 0,
            returnedNoteCount: 0,
            message,
        };
    }
}
