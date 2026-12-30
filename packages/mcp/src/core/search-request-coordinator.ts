import { SEARCH_SOURCE_RECOVERY, RESTART_SEARCH } from "./search-recovery.js";
import { matchesCleanPublicationCheckout, type SearchWorkingTree } from "./working-tree-state.js";
import { invocationJsonHeadroom } from "../telemetry/invocation.js";
import { bindNavigationRevision, requestedRevision } from "./navigation-revision.js";
import { buildSearchContinuation } from "./search-continuation-cursor.js";
import crypto from "node:crypto";
import { readCurrentSourceEvidence } from "./current-source-symbols.js";
import { supplementSearchFileSymbols } from "./search-file-symbol-supplement.js";
import { retrieveSymbolMetadataBm25Candidates } from "./search-symbol-metadata-bm25.js";
import { resolveSearchFlags } from './search-flags.js';
import {
    collectTargetOwnerInstanceIdsForEval,
    createSearchEvalCaptureRecorder,
    extractStructuralGraphCapture,
    isEvalCaptureEnabled,
    resolveEvalCaptureDir,
    resolveEvalForceRerank,
    summarizeEvalDisclosedItem,
    writeSearchEvalCaptureFile,
} from "./search-eval-capture.js";
import { resolveBehaviorSearchTerms } from './search-behavior-aliases.js';
import { allowsRepositoryVocabulary, buildRepositoryVocabularyFilter, resolveRepositorySearchTerms } from './search-repository-vocabulary.js';
import {
    createNativeLiteralClient,
    getLanguageIdFromFilename,
    isRepositoryRelativePath,
    type NativeLiteralClient,
    type PublicationLease,
    type PublicationRef,
    JsonNavigationStore,
    isPerfTraceEnabled,
    perfSpan,
    perfTrace,
    type Reranker,
} from "@satori-code/core";
import type { SemanticSearchCandidateTraceOptions, SemanticSearchExecutionResult, SemanticSearchRequest, SemanticSearchResult } from "@satori-code/core";
import type { ProvenSourceFreshnessCheckpointEvidence, SourceFreshnessPathComparison } from "@satori-code/core/integration";
import type { SymbolRecord, SymbolRegistry } from "@satori-code/core";
import { CapabilityResolver } from "./capabilities.js";
import { absolutePathOrRaw } from "../utils.js";
import {
    SyncManager,
    type FreshnessDecision,
    type PreparedReadWatcherDiagnostics,
    type WatcherObservationSnapshot,
} from "./sync.js";
import {
    SEARCH_FRESHNESS_THRESHOLD_MS,
} from "../config.js";
import {
    SEARCH_GROUPED_DEBUG_RESPONSE_MAX_UTF8_BYTES,
    SEARCH_GROUPED_RESPONSE_MAX_UTF8_BYTES,
    SearchGroupBy,
    SearchRankingMode,
    SearchResultMode,
    SearchScope
} from "./search-constants.js";
import {
    CallGraphHint,
    FileOutlineStatus,
    CallGraphDirection,
    NonOkReason,
    SearchDebugHint,
    SearchFreshnessSummary,
    SearchGroupedResponseEnvelope,
    SearchGroupedResultV2,
    SearchReadinessDebugHint,
    SearchReadinessInvalidationReason,
    SearchRecommendedNextAction,
    SearchRequestInput,
    SearchResponseEnvelope,
    SearchResponseHints,
    SearchSpan,
} from "./search-types.js";
import {
    classifyEmbeddingProviderError,
    type EmbeddingProviderDiagnostic,
} from './embedding-provider-diagnostics.js';
import {
    ManageIndexAction,
} from "./manage-types.js";
import {
    type PythonSourceBackedSpanRepair,
} from "./python-call-fallback.js";
import type { RelationshipBackedCallGraphResult } from "./relationship-backed-call-graph.js";
import {
    resolveSearchOwnerFromRegistry as resolveSearchOwnerFromRegistryWithRepair,
} from "./search-owner-resolution.js";
import {
    buildSearchWarningDetails,
    SEARCH_GROUP_PREVIEW_MAX_BYTES,
} from "./search-response-helpers.js";
import { runSearchFrontDoor, type SearchFrontDoorReady } from "./search-frontdoor.js";
import { searchRebuildFallback } from "./search-rebuild-fallback.js";
import { resolveRequestedSearchSubdirectory } from "./search-requested-scope.js";
import { buildSearchRetrievalScope, selectSearchPublicationFiles } from "./search-retrieval-scope.js";
import {
    isWriterActionTerm as isWriterActionTermHelper,
} from "./search-ranking-policy.js";
import { SearchQuerySupport } from "./search-query-support.js";
import {
    TrackedRootReadiness,
    type ReadinessPhase,
    type TrackedRootReadinessState,
} from "./tracked-root-readiness.js";
import { ToolResponseBuilders } from "./tool-response-builders.js";
import { WARNING_CODES } from "./warnings.js";
import type {
    CompletionProofReason,
} from "./completion-proof.js";
import {
    classifyVectorBackendError,
} from "./backend-diagnostics.js";
import type {
    VectorBackendDiagnostic
} from "./backend-diagnostics.js";
import {
    type ExactRegistryLookupDebug,
} from "./search/exact-registry.js";
import {
    runSearchExecution,
    type SearchDiagnostics,
    type SearchFilterSummary,
} from "./search-execution.js";
import { resolveSearchPolicy } from './search-policy.js';
import { SEARCH_CANDIDATE_SURVIVAL_MAX_ENTRIES_PER_STAGE } from './search-candidate-survival.js';
import {
    prepareEntrypointOwnerEvidence,
    type EntrypointOwnerEvidenceResolution,
    type PreparedEntrypointOwnerEvidence,
} from "./entrypoint-owner-evidence.js";
import { runExactRegistryFastPath, type SearchExactFastPathOutcome } from "./search-exact-fast-path.js";
import { attachHydratedExactSource } from "./search-exact-registry-hit.js";
import { attachSearchEvidence, prepareSearchSourceExcerpt } from "./search-evidence-composer.js";
import {
    attachSearchRelationshipEvidence,
    isRelationshipEligibleSymbolKind,
    queryExplicitSearchRelationships,
    type SearchRelationshipEvidenceAttachment,
} from "./search-relationship-evidence.js";
import {
    extractIdentifierRunLiteralPhrases,
    extractLiteralPrefilterTermGroups,
    extractSingleIdentifierLiteralPhrases,
    findSearchLiteralOccurrences,
    LiteralUtf8WitnessStore,
    restrictIndexedPathsToUtf8Witnesses,
    resolveLiteralRequest,
    unavailableLiteralCoverage,
    type LiteralCandidatePrefilter,
} from "./search-literal-occurrences.js";
import { buildLiteralSearchResponse } from "./search-literal-response.js";
import { buildFreshnessWarningCodes } from "./warnings.js";
import { WorkspaceAuthorizationError, type SessionWorkspacePolicy } from "./session-workspace-policy.js";
import {
    finalizeSearchResults,
    type FinalizedSearchResultSet,
} from "./search-result-finalization.js";
import { attachCompactSearchResultIndex } from "./search-result-index.js";
import {
    SearchResultSetCoordinator,
    SearchResultSetCoordinatorPool,
    type SearchResultSetCoordinatorLookup,
    type SearchContinuationOwnerBinding,
} from "./search-result-set-cache.js";
import {
    SEARCH_DISCLOSURE_POLICY_VERSION,
    paginateSearchEnvelope,
    projectGroupedDisclosure,
} from "./search-disclosure.js";
import {
    SEARCH_DEFINITION_DISCOVERY_ORDER_POLICY_ID,
    buildSearchRankedSetBinding,
    resolveSearchRankingPolicyIdentity,
    resolveSearchRerankRequestIdentity,
    verifySearchRankedSetBinding,
    type SearchOrderAuthority,
    type SearchRankedSetBinding,
    type SearchRankedSetBindingInput,
    type SearchRerankRequestIdentityV1,
    type SearchRerankerBindingIdentity,
} from "./search-result-set-identity.js";
import {
    classifyPathCategory,
    shouldIncludeCategoryInScope,
} from "./search-ranking-policy.js";
import { candidateWithinRequestedSubdirectory } from "./search-requested-scope.js";
import {
    SEARCH_RERANK_DOCUMENT_POLICY,
    resolveSearchRerankDocumentProjectionIdentity,
} from "./search-rerank-document.js";
import {
    createSearchRerankProjectionRequestCache,
    projectPublicationBoundSearchRerankDocument,
    resolveCanonicalOwner,
    searchRerankCandidateId,
    VerifiedRerankSourceCache,
} from "./search-rerank-projection.js";
import type { SearchRerankProjectionResult } from "./search-rerank-projection-result.js";
import { lookupOutgoingStructuralCalls, lookupOwnerStructuralRelationships } from "./search-rerank-adjacency.js";
import { resolveSearchRerankStructuralContextStatus } from "./search-rerank-structural-status.js";
import { resolveSearchAnswerFocus } from "./search-answer-focus.js";
import {
    buildSearchRerankQuery,
    resolveSearchRerankQuery,
    SEARCH_RERANK_QUERY_RAW_IDENTITY,
} from "./search-rerank-query.js";
import { serializeCanonicalJson } from "./canonical-json.js";
import type {
    SearchQueryPlan,
    SearchResultLike,
} from "./search-lexical-scoring.js";
import { PreparedPublicationReadSession } from "./prepared-publication-read-session.js";

const SEARCH_PARTIAL_INDEX_LIMIT_REACHED_WARNING = 'SEARCH_PARTIAL_INDEX:limit_reached';
const SEARCH_PARTIAL_INDEX_NAVIGATION_UNAVAILABLE_WARNING = 'SEARCH_PARTIAL_INDEX_NAVIGATION_UNAVAILABLE';
type CallGraphUnavailableReason = Extract<CallGraphHint, { supported: false }>['reason'];
type SearchPhaseTimingKey =
    | 'prepareRead'
    | 'trackedRootResolution'
    | 'completionProof'
    | 'collectionProbe'
    | 'ensureFreshness'
    | 'exactRegistry'
    | 'semanticSearch'
    | 'trackedLexical'
    | 'rerank'
    | 'registryLoad'
    | 'grouping'
    | 'navigationValidation'
    | 'freshnessCheckpointProof'
    | 'freshnessExactPathComparison'
    | 'incrementalPublication'
    | 'publicationSourceNavigationLoad'
    | 'publicationFork'
    | 'publicationPayloadDelta'
    | 'publicationNavigationCheckpoint'
    | 'publicationNavigationDelta'
    | 'publicationRelationshipLoad'
    | 'publicationRelationshipDelta'
    | 'publicationSidecarStage'
    | 'publicationCheckpointStage'
    | 'publicationPayloadCount'
    | 'publicationActivation'
    | 'finalSourceValidation';

export type FrozenSearchResultSet = {
    revision?: string;
    canonicalRoot: string;
    /** Original canonicalized & authorized search scope (may be a subdirectory of `canonicalRoot`). */
    authorizedScopePath?: string;
    publication: PublicationRef;
    queryPolicyDigest: string;
    rankedSetBinding: SearchRankedSetBinding;
    responseByteLimit: number;
    pageSize: number;
    baseEnvelope: Omit<
        SearchGroupedResponseEnvelope,
        "results" | "disclosure" | "continuation" | "recommendedNextAction" | "resultIndex"
    >;
    orderedResults: SearchGroupedResultV2[];
    recommendedActions: Array<SearchRecommendedNextAction | null>;
};

/**
 * Phase 8 gate correction C - the search request coordinator owns the
 * continuation store. The coordinator registers itself as the owner token;
 * ToolHandlers only injects the shared pool/coordinator instance.
 */
export class SearchContinuationCoordinatorPool extends SearchResultSetCoordinatorPool<
    FrozenSearchResultSet
> {}

export class SearchContinuationCoordinator extends SearchResultSetCoordinator<
    FrozenSearchResultSet,
    SearchRequestCoordinator
> {
    constructor(
        pool: SearchContinuationCoordinatorPool = new SearchContinuationCoordinatorPool(),
        restoredScopeId?: string,
    ) {
        super(pool, restoredScopeId);
    }
}

function freezeContinuationHints(
    hints: SearchResponseHints | undefined,
): SearchResponseHints | undefined {
    if (!hints) return undefined;
    const frozen = structuredClone(hints);
    delete frozen.noiseMitigation;
    if (frozen.verification) {
        const verification = { ...frozen.verification };
        delete verification.generatedArtifacts;
        if (Object.keys(verification).length > 0) {
            frozen.verification = verification;
        } else {
            delete frozen.verification;
        }
    }
    if (frozen.debugSearch && "candidateSurvival" in frozen.debugSearch) {
        const debugSearch = structuredClone(frozen.debugSearch);
        if (debugSearch.candidateSurvival) {
            debugSearch.candidateSurvival.stages = debugSearch.candidateSurvival.stages.filter(
                (stage) => stage.stage !== "disclosed",
            );
            debugSearch.candidateSurvival.removals = debugSearch.candidateSurvival.removals.filter(
                (removal) => removal.afterStage !== "disclosed",
            );
        }
        frozen.debugSearch = debugSearch;
    }
    return Object.keys(frozen).length > 0 ? frozen : undefined;
}

function removeCacheAdmissionWarning(
    envelope: SearchGroupedResponseEnvelope,
): SearchGroupedResponseEnvelope {
    const warnings = envelope.warnings?.filter(
        (warning) => warning.code !== WARNING_CODES.SEARCH_RESULT_SET_NOT_CACHE_ADMISSIBLE,
    );
    const withoutWarnings = { ...envelope };
    delete withoutWarnings.warnings;
    return {
        ...withoutWarnings,
        ...(warnings && warnings.length > 0 ? { warnings } : {}),
    };
}

function resolveSearchRerankerBindingIdentity(
    reranker: Reranker | null,
    rerankerApplied: boolean,
): SearchRerankerBindingIdentity {
    if (!rerankerApplied) {
        return { kind: "deterministic_baseline", policy: "B" };
    }
    if (!reranker) {
        throw new Error("Applied search reranking requires a stable provider identity.");
    }
    const identity = reranker.getIdentity();
    return {
        kind: "provider",
        provider: identity.provider,
        model: identity.model,
        profile: identity.profile,
    };
}

function resolveSearchRerankerProjectionIdentity(
    reranker: Reranker | null,
    rerankerApplied: boolean,
): string {
    if (!rerankerApplied) return "not_applicable";
    return resolveSearchRerankDocumentProjectionIdentity(
        reranker?.getDocumentProjectionVersion?.(),
    );
}

function resolveSearchRerankRequestIdOrNone(
    reranker: Reranker | null,
    rerankerApplied: boolean,
): SearchRerankRequestIdentityV1 | null {
    if (!rerankerApplied) return null;
    if (!reranker) {
        throw new Error("Applied search reranking requires a complete rerank request identity.");
    }
    return resolveSearchRerankRequestIdentity(reranker);
}

function buildFrozenSearchRankedSetBindingInput(input: {
    publication: PublicationRef;
    queryPolicyDigest: string;
    rerankerIdentity: SearchRerankerBindingIdentity;
    rerankerProjectionIdentity: string;
    rerankerRequestIdentity: SearchRerankRequestIdentityV1 | null;
    rankingPolicyIdentity: string;
    orderedResults: readonly SearchGroupedResultV2[];
    recommendedActions: readonly (SearchRecommendedNextAction | null)[];
}): SearchRankedSetBindingInput {
    return {
        queryPolicyDigest: input.queryPolicyDigest,
        rankingPolicyIdentity: input.rankingPolicyIdentity,
        disclosurePolicyVersion: SEARCH_DISCLOSURE_POLICY_VERSION,
        publicationIdentity: {
            publicationId: input.publication.id,
            collectionName: input.publication.publication.vector.collectionName,
            policyHash: input.publication.publication.policy.policyHash,
            navigation: input.publication.publication.navigation
                ? { status: "bound" }
                : { status: "not_bound" },
        },
        rerankerIdentity: input.rerankerIdentity,
        rerankerProjectionIdentity: input.rerankerProjectionIdentity,
        rerankerRequestIdentity: input.rerankerRequestIdentity,
        orderedResults: input.orderedResults,
        recommendedActions: input.recommendedActions,
    };
}

type SearchPhaseTimings = Record<SearchPhaseTimingKey, number>;

type SearchOwnerSource = 'owner_metadata' | 'registry_repair' | 'fallback';

type SearchOwnerResolution = {
    ownerSymbolKey?: string;
    ownerSymbolInstanceId?: string;
    symbolKind?: string;
    ownerSource?: Extract<SearchOwnerSource, 'owner_metadata' | 'registry_repair'>;
};

type ToolArgs = Record<string, unknown>;

type ToolTextResponse = {
    content: Array<{ type: "text"; text: string }>;
    isError?: boolean;
};

type SearchToolTextResponse = ToolTextResponse & {
    meta?: Record<string, unknown>;
};

const PREFLIGHT_MISS = Symbol('search-preflight-miss');
type PreparedSearchResponse = typeof PREFLIGHT_MISS | SearchToolTextResponse | (() => SearchToolTextResponse);

function measureResponsePhase<T>(span: string, run: () => T): T {
    if (!isPerfTraceEnabled()) return run();
    const startedAt = performance.now();
    try {
        return run();
    } finally {
        perfTrace(span, performance.now() - startedAt);
    }
}

type ValidatedSearchRequest = {
    input: SearchRequestInput & {
        debugMode: NonNullable<SearchRequestInput['debugMode']>;
        hydrateExact?: boolean;
    };
    parsedOperators: ReturnType<SearchQuerySupport['parseSearchOperators']>;
};

type CachedPreparedReadResult =
    | {
        status: "hit";
        state: Extract<TrackedRootReadinessState, { state: "ready" }>;
    }
    | {
        status: "miss";
        reason: SearchReadinessInvalidationReason;
    };

type NavigationManifestState = Awaited<ReturnType<JsonNavigationStore['getManifest']>>;
type NavigationAdjacencyState = Awaited<ReturnType<JsonNavigationStore['getRelationshipAdjacency']>>;

type CompletionProbeDebugHint = {
    ok: false;
    reason: "probe_failed";
    message: string;
    action: string;
};

/**
 * Phase 8 gate correction B - grouped narrow collaborator seams for the
 * search request coordinator. Each collaborator owns one dependency cluster;
 * the coordinator receives the composed set, never ToolHandlers itself.
 */

export interface SearchReadinessCollaborator {
    touchWatchedCodebaseBestEffort(codebasePath: string): Promise<void>;

    assessReadFreshness(
        ...args: Parameters<SyncManager['assessReadFreshness']>
    ): Promise<FreshnessDecision>;
    getPreparedReadDiagnostics?(codebasePath: string): PreparedReadWatcherDiagnostics;

    prepareTrackedRootReadWithObservation(
        absolutePath: string,
        onPhase: (phase: ReadinessPhase, durationMs: number) => void,
        accessMode?: 'semantic' | 'navigation',
        options?: { allowAutomaticCreate?: boolean; allowAutomaticReindex?: boolean },
    ): Promise<TrackedRootReadinessState>;

    loadRegistryValidatedRelationshipNavigation(input: {
        codebaseRoot: string;
        registryManifestHash?: string;
        registryUnavailableReason?: CallGraphUnavailableReason;
        preparedRead?: Extract<TrackedRootReadinessState, { state: 'ready' }>;
        operations?: SearchReadinessDebugHint['operations'];
    }): Promise<{
        relationshipReady: boolean;
        relationshipBuiltAt?: string;
        relationshipUnavailableReason?: CallGraphUnavailableReason;
        warning?: string;
    }>;

    getWatcherObservation(codebasePath: string): WatcherObservationSnapshot;

    getChangedFilesForCodebase(
        codebasePath: string,
        options?: { forceRefresh?: boolean; signal?: AbortSignal },
    ): SearchWorkingTree | Promise<SearchWorkingTree>;

    getTrackedRootReadiness(): TrackedRootReadiness;

    isPartialIndexNavigationUnavailable(info: unknown): boolean;

    getIndexingOperationForReadiness(codebasePath: string):
        | { action: "create" | "reindex" | "sync"; phase: string; generation: number }
        | undefined;

    probeLocalSearchCollectionState(codebasePath: string, selectedCollection?: string): Promise<{
        state: 'ready' | 'missing' | 'unknown';
        collectionName?: string;
    }>;
}

export interface SearchHintPayloadCollaborator {
    stringifyToolJson(payload: unknown): string;

    getToolResponseBuilders(): ToolResponseBuilders;

    getSearchNavigationHelpers(): {
        now: () => number;
        sanitizeIndexedRelativeFilePath: (relativeFilePath: string) => string | undefined;
        isCallGraphLanguageSupported: (language: string, file: string) => boolean;
        getOutlineStatusForLanguage: (relativeFilePath: string) => FileOutlineStatus;
    };


    buildGeneratedArtifactsVerificationHint(
        codebaseRoot: string,
        results: Array<{ file: string; span: SearchSpan }>,
    ): NonNullable<NonNullable<SearchResponseEnvelope['hints']>['verification']>['generatedArtifacts'] | undefined;

    buildChangedCodeDebug(
        preparedRead: Extract<TrackedRootReadinessState, { state: 'ready' }>,
        changedFilesState: { available: boolean; files: Set<string> },
    ): Promise<SearchDebugHint['changedCode'] | undefined>;

    withProofDebugHint<T extends object>(payload: T, proofDebugHint?: CompletionProbeDebugHint): T;

    buildSyncHint(codebasePath: string): { tool: string; args: { action: string; path: string } };

    buildStaleLocalMessage(codebasePath: string, requestedPath: string, reason: CompletionProofReason): string;

    buildRelationshipBackedCallGraph(input: {
        codebaseRoot: string;
        publicationId: string;
        navigationRoot: string;
        registry: SymbolRegistry;
        registryManifestHash: string;
        resolvedSymbol: SymbolRecord;
        sourceSpanRepair?: PythonSourceBackedSpanRepair;
        direction: CallGraphDirection;
        depth: number;
        limit: number;
        readAuthorizedSourceLines?: (codebaseRoot: string, relativeFilePath: string) => Promise<string[] | undefined>;
    }): Promise<RelationshipBackedCallGraphResult | null>;

    buildManageIndexRecommendedAction(
        action: Extract<ManageIndexAction, "create" | "reindex" | "status" | "sync">,
        codebasePath: string,
        reason: string,
    ): SearchRecommendedNextAction;

    buildCreateHint(codebasePath: string): { tool: string; args: { action: string; path: string } };

    sanitizeIndexedRelativeFilePath(relativeFilePath: string): string | undefined;
}

export interface SearchPreparedReadCollaborator {
    getCurrentPublication?(root: string): PublicationRef | null;
    isPublishedSource(publication: PublicationRef, file: string, hash: string): boolean;
    getPublicationSourceHashes?(publication: PublicationRef): ReadonlyMap<string, string> | null;
    getPublicationSourceStats?(publication: PublicationRef): ReadonlyMap<string, import("@satori-code/core").SnapshotFileStatSignature> | null;
    resolvePublicationCandidatePathsForTerms?(
        publication: PublicationRef,
        termGroups: readonly (readonly string[])[],
        signal?: AbortSignal,
    ): Promise<import("@satori-code/core").CandidatePathsForTermsResult | null>;
    resolvePublicationIdentifierSubstringCandidates?(
        publication: PublicationRef,
        phrases: readonly string[],
        signal?: AbortSignal,
    ): Promise<import("@satori-code/core").IdentifierCandidatesResult | null>;

    loadPreparedNavigationManifest(
        preparedRead: Extract<TrackedRootReadinessState, { state: 'ready' }>,
        operations?: SearchReadinessDebugHint['operations'],
    ): Promise<NavigationManifestState>;

    getPreparedAuthorityObservation(codebasePath: string): string | null;

    getPublicationNavigationAddress(publication: PublicationRef): {
        publicationId: string;
        navigationRoot: string;
    } | null;

    getNavigationStore?(): JsonNavigationStore;

    seedPreparedRead(
        state: Extract<TrackedRootReadinessState, { state: 'ready' }>,
        preserveProofAge: boolean,
        statusPrepared?: boolean,
    ): void;

    evictPreparedRead(codebasePath: string): void;

    loadPreparedNavigationAdjacency(
        preparedRead: Extract<TrackedRootReadinessState, { state: 'ready' }>,
        expectedSymbolRegistryManifestHash: string,
        operations?: SearchReadinessDebugHint['operations'],
    ): Promise<NavigationAdjacencyState>;

    getCachedPreparedRead(
        absolutePath: string,
        operations: SearchReadinessDebugHint['operations'],
        requireNavigation?: boolean,
    ): Promise<CachedPreparedReadResult>;

    acquirePublicationLease(codebasePath: string, publicationId?: string): PublicationLease | undefined;
    isPublicationLeaseAdmitted(lease: PublicationLease): Promise<boolean>;
    isPublicationAdmitted(publication: PublicationRef): Promise<boolean>;
    getPublicationNavigationStatus(publication: PublicationRef): Promise<import("@satori-code/core").PublicationNavigationStatus>;
}

export interface SearchFreshnessCollaborator {
    inspectSourceFreshnessCheckpoint(
        codebasePath: string,
        publication?: PublicationRef,
    ): Promise<ProvenSourceFreshnessCheckpointEvidence>;

    compareAllSourceToFreshnessCheckpoint(
        codebasePath: string,
        publication?: PublicationRef,
    ): Promise<SourceFreshnessPathComparison>;

    compareSourceObservationToFreshnessCheckpoint(
        codebasePath: string,
        publication?: PublicationRef,
    ): Promise<SourceFreshnessPathComparison>;

    compareSourcePathsToFreshnessCheckpoint(
        codebasePath: string,
        relativePaths: readonly string[],
        publication?: PublicationRef,
    ): Promise<SourceFreshnessPathComparison>;
}

export interface SearchEnvironmentCollaborator {
    lookupRepositoryVocabularyInPublication?: (
        publication: PublicationRef, query: string, limit?: number,
        accepts?: import('@satori-code/core').RepositoryVocabularyFilter,
    ) => Promise<import('@satori-code/core').RepositoryVocabularyResult>;
    now(): number;

    getCapabilities(): CapabilityResolver;

    getReadFileMaxBytes(): number;

    parseIndexedAtMs(indexedAt?: string): number | undefined;

    getEmbeddingProviderName(): string;

    semanticSearch(request: SemanticSearchRequest): Promise<SemanticSearchResult[]>;
    semanticSearchInPublication?: (
        publication: PublicationRef,
        request: SemanticSearchRequest,
    ) => Promise<SemanticSearchResult[]>;
    semanticSearchWithCandidateTraceInPublication?: (
        publication: PublicationRef,
        request: SemanticSearchRequest,
        maxEntriesPerStage: number,
        options?: SemanticSearchCandidateTraceOptions,
    ) => Promise<SemanticSearchExecutionResult>;
}

export interface SearchRequestCoordinatorCollaborators {
    readonly readiness: SearchReadinessCollaborator;
    readonly hints: SearchHintPayloadCollaborator;
    readonly preparedRead: SearchPreparedReadCollaborator;
    readonly freshness: SearchFreshnessCollaborator;
    readonly environment: SearchEnvironmentCollaborator;
}

export interface SearchRequestCacheLifecycle {
    readonly idleMs?: number;
    readonly setTimeout?: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
    readonly clearTimeout?: (timer: ReturnType<typeof setTimeout>) => void;
}

const SEARCH_REQUEST_CACHE_IDLE_MS = 2 * 60_000;

type SearchContinuationLookup = SearchResultSetCoordinatorLookup<
    FrozenSearchResultSet,
    SearchRequestCoordinator
>;

/**
 * Phase 6.1 — owns the dominant search attempt: argument validation,
 * front-door readiness, prepared-read execution, retrieval, grouping,
 * diagnostics, and response projection. Depends on the bounded host
 * interface and leaf collaborators only.
 */
export class SearchRequestCoordinator {
    private readonly readiness: SearchReadinessCollaborator;
    private readonly hints: SearchHintPayloadCollaborator;
    private readonly preparedRead: SearchPreparedReadCollaborator;
    private readonly freshness: SearchFreshnessCollaborator;
    private readonly environment: SearchEnvironmentCollaborator;
    private readonly matchedDirtyPaths = new Map<string, { publicationId: string; paths: readonly string[] }>();
    private readonly verifiedRerankSourceCache = new VerifiedRerankSourceCache();
    private readonly literalUtf8Witnesses = new LiteralUtf8WitnessStore();
    // Lazy NativeLiteralClient (Lever 3): one serialized native worker
    // per coordinator, created on first literal scan, closed on release
    // and on idle-cache eviction. Absent/failing worker = exact JS path.
    private nativeLiteralClient: NativeLiteralClient | undefined;
    private cacheIdleTimer: ReturnType<typeof setTimeout> | undefined;
    private cacheIdleGeneration = 0;
    private activeSearchAttempts = 0;
    private cachesReleased = false;

    constructor(
        collaborators: SearchRequestCoordinatorCollaborators,
        private readonly searchQuerySupport: SearchQuerySupport,
        private readonly reranker: Reranker | null,
        private readonly continuationCoordinator: SearchResultSetCoordinator<
            FrozenSearchResultSet,
            SearchRequestCoordinator
        > = new SearchContinuationCoordinator(),
        private readonly cacheLifecycle: SearchRequestCacheLifecycle = {},
    ) {
        this.readiness = collaborators.readiness;
        this.hints = collaborators.hints;
        this.preparedRead = collaborators.preparedRead;
        this.freshness = collaborators.freshness;
        this.environment = collaborators.environment;
        this.continuationCoordinator.registerOwner(this);
    }

    public getContinuationBinding(): SearchContinuationOwnerBinding {
        return this.continuationCoordinator.getOwnerBinding(this);
    }

    public restoreContinuationBinding(binding: SearchContinuationOwnerBinding): void {
        this.continuationCoordinator.restoreOwnerBinding(this, binding);
    }

    public releaseContinuationOwnership(): void {
        this.cachesReleased = true;
        this.cancelCacheIdleEviction();
        this.nativeLiteralClient?.close();
        this.nativeLiteralClient = undefined;
        this.verifiedRerankSourceCache.dispose();
        this.literalUtf8Witnesses.clear();
        this.matchedDirtyPaths.clear();
        this.continuationCoordinator.unregisterOwner(this);
    }

    private cancelCacheIdleEviction(): void {
        this.cacheIdleGeneration += 1;
        if (this.cacheIdleTimer !== undefined) {
            (this.cacheLifecycle.clearTimeout ?? clearTimeout)(this.cacheIdleTimer);
            this.cacheIdleTimer = undefined;
        }
    }

    private finishSearchCacheUse(): void {
        this.activeSearchAttempts -= 1;
        if (this.activeSearchAttempts !== 0 || this.cachesReleased) return;
        if (this.verifiedRerankSourceCache.size === 0 && this.literalUtf8Witnesses.size === 0) return;
        const generation = this.cacheIdleGeneration;
        this.cacheIdleTimer = (this.cacheLifecycle.setTimeout ?? setTimeout)(() => {
            if (generation !== this.cacheIdleGeneration || this.activeSearchAttempts !== 0 || this.cachesReleased) return;
            this.cacheIdleTimer = undefined;
            // These are rebuildable acceleration caches; frozen continuation
            // results retain their own lifetime and are never evicted here.
            this.verifiedRerankSourceCache.clear();
            this.literalUtf8Witnesses.clear();
            this.nativeLiteralClient?.close();
            this.nativeLiteralClient = undefined;
        }, this.cacheLifecycle.idleMs ?? SEARCH_REQUEST_CACHE_IDLE_MS);
        this.cacheIdleTimer.unref?.();
    }

    private async loadRerankStructuralContext(
        preparedRead: Parameters<SearchPreparedReadCollaborator["loadPreparedNavigationAdjacency"]>[0],
        symbolManifestHash: string,
        operations?: SearchReadinessDebugHint["operations"],
    ): Promise<{
        status: ReturnType<typeof resolveSearchRerankStructuralContextStatus>;
        adjacency?: Extract<NavigationAdjacencyState, { status: "ok" }>["adjacency"];
    }> {
        const relationships = await this.preparedRead.loadPreparedNavigationAdjacency(
            preparedRead,
            symbolManifestHash,
            operations,
        );
        const status = resolveSearchRerankStructuralContextStatus({ relationshipStatus: relationships.status });
        if (status !== "available" || relationships.status !== "ok") return { status };
        // The publication-bound navigation store owns the shared compact indexes.
        return { status, adjacency: relationships.adjacency };
    }

    private createSearchPhaseTimings(): SearchPhaseTimings {
        return {
            prepareRead: 0,
            trackedRootResolution: 0,
            completionProof: 0,
            collectionProbe: 0,
            ensureFreshness: 0,
            exactRegistry: 0,
            semanticSearch: 0,
            trackedLexical: 0,
            rerank: 0,
            registryLoad: 0,
            grouping: 0,
            navigationValidation: 0,
            freshnessCheckpointProof: 0,
            freshnessExactPathComparison: 0,
            incrementalPublication: 0,
            publicationSourceNavigationLoad: 0,
            publicationFork: 0,
            publicationPayloadDelta: 0,
            publicationNavigationCheckpoint: 0,
            publicationNavigationDelta: 0,
            publicationRelationshipLoad: 0,
            publicationRelationshipDelta: 0,
            publicationSidecarStage: 0,
            publicationCheckpointStage: 0,
            publicationPayloadCount: 0,
            publicationActivation: 0,
            finalSourceValidation: 0,
        };
    }

    private searchPhaseNowMs(): number {
        return Date.now();
    }

    private addSearchPhaseTiming(timings: SearchPhaseTimings, phase: SearchPhaseTimingKey, startedAtMs: number): void {
        const elapsed = Math.max(0, this.searchPhaseNowMs() - startedAtMs);
        timings[phase] += elapsed;
    }

    private async measureSearchPhase<T>(
        timings: SearchPhaseTimings,
        phase: SearchPhaseTimingKey,
        fn: () => Promise<T>
    ): Promise<T> {
        const startedAtMs = this.searchPhaseNowMs();
        try {
            return await fn();
        } finally {
            this.addSearchPhaseTiming(timings, phase, startedAtMs);
        }
    }

    private buildNotReadySearchPayload(
        codebasePath: string,
        searchContext: {
            path: string;
            query: string;
            scope: SearchScope;
            groupBy: SearchGroupBy;
            resultMode: SearchResultMode;
            limit: number;
        }
    ): SearchResponseEnvelope {
        return this.hints.getToolResponseBuilders().buildNotReadySearchPayload(codebasePath, searchContext);
    }

    private buildFreshnessBlockedSearchPayload(
        codebasePath: string,
        freshnessDecision: FreshnessDecision,
        searchContext: {
            path: string;
            query: string;
            scope: SearchScope;
            groupBy: SearchGroupBy;
            resultMode: SearchResultMode;
            limit: number;
        }
    ): SearchResponseEnvelope | null {
        return this.hints.getToolResponseBuilders().buildFreshnessBlockedSearchPayload(codebasePath, freshnessDecision, searchContext);
    }

    private buildVectorBackendSearchPayload(
        diagnostic: VectorBackendDiagnostic,
        searchContext: {
            path: string;
            query: string;
            scope: SearchScope;
            groupBy: SearchGroupBy;
            resultMode: SearchResultMode;
            limit: number;
        }
    ): SearchResponseEnvelope {
        return this.hints.getToolResponseBuilders().buildVectorBackendSearchPayload(diagnostic, searchContext);
    }

    private buildEmbeddingProviderSearchPayload(
        diagnostic: EmbeddingProviderDiagnostic,
        searchContext: {
            path: string;
            query: string;
            scope: SearchScope;
            groupBy: SearchGroupBy;
            resultMode: SearchResultMode;
            limit: number;
        },
    ): SearchResponseEnvelope {
        return this.hints.getToolResponseBuilders().buildEmbeddingProviderSearchPayload(diagnostic, searchContext);
    }

    private buildInvalidSearchRequestPayload(
        searchContext: {
            path: string;
            query: string;
            scope: SearchScope;
            groupBy: SearchGroupBy;
            resultMode: SearchResultMode;
            limit: number;
        },
        message: string,
        status: SearchResponseEnvelope["status"] = "not_ready",
        reason?: NonOkReason
    ): SearchResponseEnvelope {
        return this.hints.getToolResponseBuilders().buildInvalidSearchRequestPayload(searchContext, message, status, reason);
    }

    private resolveSearchOwnerFromRegistry(result: SearchResultLike, registry?: SymbolRegistry, plan?: SearchQueryPlan): SearchOwnerResolution {
        return resolveSearchOwnerFromRegistryWithRepair({
            result,
            registry,
            lexicalTerms: plan?.lexicalTerms,
            sanitizeIndexedRelativeFilePath: (relativeFilePath: string) => this.hints.sanitizeIndexedRelativeFilePath(relativeFilePath),
            hasTokenBoundaryMatch: (haystack: string, needle: string) => this.searchQuerySupport.hasTokenBoundaryMatch(haystack, needle),
            isWriterActionTerm: (value: string) => isWriterActionTermHelper(value),
        });
    }

    public attempt(args: ToolArgs, sourceDriftRetryCount?: 0 | 1, signal?: AbortSignal, workspacePolicy?: SessionWorkspacePolicy): Promise<SearchToolTextResponse>;
    public attempt(args: ToolArgs, sourceDriftRetryCount: 0 | 1, signal: AbortSignal | undefined, workspacePolicy: SessionWorkspacePolicy | undefined, preflight: true): Promise<SearchToolTextResponse | undefined>;
    public async attempt(
        args: ToolArgs,
        sourceDriftRetryCount: 0 | 1 = 0,
        signal?: AbortSignal,
        workspacePolicy?: SessionWorkspacePolicy,
        preflight = false,
    ): Promise<SearchToolTextResponse | undefined> {
        this.activeSearchAttempts += 1;
        this.cancelCacheIdleEviction();
        try {
            return await perfSpan('search.coordinator_total', async () => {
                signal?.throwIfAborted();
                const request = this.validateSearchRequest(args);
                if ('content' in request) return request;
                for (const retryCount of [0, 1] as const) {
                    if (retryCount < sourceDriftRetryCount) continue;
                    const response = await this.executeSearchAttempt(request, retryCount, signal, workspacePolicy, preflight);
                    signal?.throwIfAborted();
                    if (response === PREFLIGHT_MISS) return undefined;
                    if (response) return typeof response === "function" ? response() : response;
                }
                throw new Error('Search exhausted its source-drift retry without a response.');
            });
        } finally {
            this.finishSearchCacheUse();
        }
    }

    private validateSearchRequest(args: ToolArgs): SearchToolTextResponse | ValidatedSearchRequest {
        const scope = (typeof args.scope === 'string' ? args.scope : 'runtime') as SearchScope;
        const resultMode = (typeof args.resultMode === 'string' ? args.resultMode : 'grouped') as SearchResultMode;
        const groupBy = (typeof args.groupBy === 'string' ? args.groupBy : 'symbol') as SearchGroupBy;
        const rankingMode = (typeof args.rankingMode === 'string' ? args.rankingMode : 'auto_changed_first') as SearchRankingMode;
        const debugMode = args.debugMode === 'summary'
            || args.debugMode === 'ranking'
            || args.debugMode === 'freshness'
            || args.debugMode === 'full'
            ? args.debugMode
            : 'none';
        const rawLimit = typeof args.limit === 'number' ? args.limit : Number(args.limit);
        const rawDisclosureLimit = typeof args.disclosureLimit === 'number'
            ? args.disclosureLimit
            : Number(args.disclosureLimit);
        const rawDebugCandidateLimit = typeof args.debugCandidateLimit === 'number'
            ? args.debugCandidateLimit
            : Number(args.debugCandidateLimit);
        const input: ValidatedSearchRequest['input'] = {
            path: typeof args.path === 'string' ? args.path : '',
            query: typeof args.query === 'string' ? args.query : '',
            scope,
            resultMode,
            groupBy,
            rankingMode,
            limit: args.limit === undefined ? 10 : rawLimit,
            ...(args.disclosureLimit !== undefined
                ? { disclosureLimit: rawDisclosureLimit }
                : {}),
            ...(args.literalOutput === "count" || args.literalOutput === "files"
                ? { literalOutput: args.literalOutput } : {}),
            ...(args.includeResultIndex !== undefined
                ? { includeResultIndex: args.includeResultIndex === true }
                : {}),
            ...(typeof args.hydrateExact === 'boolean'
                ? { hydrateExact: args.hydrateExact }
                : {}),
            debugMode,
            ...(Number.isFinite(rawDebugCandidateLimit)
                ? { debugCandidateLimit: Math.max(1, rawDebugCandidateLimit) }
                : {}),
            // An array is not a valid flag shape: the tool schema rejects it and
            // resolveSearchFlags throws on it, so it must not be forwarded as
            // if it were a record.
            ...(args.flags !== undefined && typeof args.flags === 'object' && !Array.isArray(args.flags)
                ? { flags: args.flags as Record<string, boolean> }
                : {}),
            ...(args.alt_terms !== undefined && (Array.isArray(args.alt_terms) || typeof args.alt_terms === 'string')
                ? { alt_terms: args.alt_terms }
                : {}),
            ...(args.reservation_policy === 'cap55' || args.reservation_policy === 'cap64' || args.reservation_policy === 'off'
                ? { reservation_policy: args.reservation_policy }
                : {}),
        };

        const isScopeValid = input.scope === 'runtime' || input.scope === 'mixed' || input.scope === 'docs';
        const isResultModeValid = input.resultMode === 'grouped' || input.resultMode === 'raw';
        const isGroupByValid = input.groupBy === 'symbol' || input.groupBy === 'file';
        const isRankingModeValid = input.rankingMode === 'default' || input.rankingMode === 'auto_changed_first';
        const isLimitValid = Number.isSafeInteger(input.limit)
            && input.limit > 0
            && input.limit <= this.environment.getCapabilities().getMaxSearchResultTotal();

        const isDebugCandidateLimitValid = input.debugCandidateLimit === undefined
            || (debugMode === 'full'
                && Number.isInteger(input.debugCandidateLimit)
                && input.debugCandidateLimit <= SEARCH_CANDIDATE_SURVIVAL_MAX_ENTRIES_PER_STAGE);
        const isDisclosureLimitValid = input.disclosureLimit === undefined
            || (input.resultMode === 'grouped'
                && Number.isInteger(input.disclosureLimit)
                && input.disclosureLimit > 0
                && input.disclosureLimit <= this.environment.getCapabilities().getMaxSearchPageSize()
                && input.disclosureLimit <= input.limit);
        const isResultIndexValid = args.includeResultIndex === undefined
            || (typeof args.includeResultIndex === "boolean"
                && input.resultMode === "grouped");
        const isHydrateExactValid = args.hydrateExact === undefined
            || typeof args.hydrateExact === "boolean";

        if (!isScopeValid || !isResultModeValid || !isGroupByValid || !isRankingModeValid || !isLimitValid || !isDebugCandidateLimitValid || !isDisclosureLimitValid || !isResultIndexValid || !isHydrateExactValid || typeof input.query !== 'string' || input.query.trim().length === 0) {
            const payload = this.buildInvalidSearchRequestPayload({
                path: typeof input.path === 'string' ? input.path : '',
                query: typeof input.query === 'string' ? input.query : '',
                scope: input.scope,
                groupBy: input.groupBy,
                resultMode: input.resultMode,
                limit: input.limit
            }, 'Invalid search arguments. Required: path, query. Valid scope: runtime|mixed|docs. Valid resultMode: grouped|raw. Valid groupBy: symbol|file. Valid rankingMode: default|auto_changed_first. disclosureLimit is a grouped-result integer no greater than limit. includeResultIndex is a grouped-result boolean. debugCandidateLimit is an integer from 1 to 160 and requires debugMode=full.');
            return {
                content: [{ type: "text", text: this.hints.stringifyToolJson(payload) }],
                isError: true,
            };
        }

        const parsedOperators = this.searchQuerySupport.parseSearchOperators(input.query);
        if (parsedOperators.semanticQuery.trim().length === 0) {
            const payload = this.buildInvalidSearchRequestPayload({
                path: input.path,
                query: input.query,
                scope: input.scope,
                groupBy: input.groupBy,
                resultMode: input.resultMode,
                limit: input.limit,
            }, 'Operator-only search requires semantic text or a positive must:, path:, or lang: value.');
            return {
                content: [{ type: "text", text: this.hints.stringifyToolJson(payload) }],
                isError: true,
            };
        }

        return { input, parsedOperators };
    }

    /** A retry is returned only after the read session and source evidence have released ownership. */
    private async executeSearchAttempt(
        request: ValidatedSearchRequest,
        sourceDriftRetryCount: 0 | 1,
        signal?: AbortSignal,
        workspacePolicy?: SessionWorkspacePolicy,
        preflight = false,
    ): Promise<PreparedSearchResponse | undefined> {
        const { input, parsedOperators } = request;
        const { debugMode } = input;
        const searchDiagnostics: SearchDiagnostics = {
            queryLength: input.query.length,
            limitRequested: input.limit,
            resultsBeforeFilter: 0,
            resultsAfterFilter: 0,
            excludedByIgnore: 0,
            excludedBySubdirectory: 0,
            filterPass: 'expanded' as 'initial' | 'expanded',
            freshnessMode: undefined as string | undefined,
            searchPassCount: 0,
            searchPassSuccessCount: 0,
            searchPassFailureCount: 0,
            rerankerAttempted: false,
            rerankerUsed: false,
            semanticSearchAttempts: 0,
            embeddingCallsByCurrentContract: 0,
            denseQueriesByCurrentContract: 0,
            sparseQueriesByCurrentContract: 0,
            rerankerCalls: 0,
            rerankerCandidates: 0,
            rerankerInputBytes: 0,
            rerankerFailures: 0,
            rerankerRetries: 0,
            rerankerTimeouts: 0,
            candidatesWithSemanticEvidence: 0,
            candidatesWithLexicalEvidence: 0,
            candidatesWithCurrentSourceEvidence: 0,
            semanticExpansionAttempted: false,
        };
        const phaseTimings = this.createSearchPhaseTimings();
        const readinessDebug: SearchReadinessDebugHint = {
            proofMode: "cold",
            invalidationReason: "cache_miss",
            operations: {
                preparedCacheLookups: 0,
                preparedCacheHits: 0,
                coldReadinessChecks: 0,
                postFreshnessColdChecks: 0,
                warmReceiptRevalidations: 0,
                registryLoads: 0,
                navigationValidationRuns: 0,
            },
        };
        let preservePreparedProofAge = false;
        let preparedEntrypointOwnerEvidence: PreparedEntrypointOwnerEvidence | undefined;
        let observedChangedFilesForSearch: { available: boolean; files: Set<string> } | undefined;

        const readinessPhaseToSearchPhase = {
            tracked_root_resolution: 'trackedRootResolution',
            completion_proof: 'completionProof',
            collection_probe: 'collectionProbe',
        } as const;

        const resolvedFlags = resolveSearchFlags(input.flags);
        const literalRequest = resolvedFlags.literal_occurrences
            ? resolveLiteralRequest(input.query, parsedOperators.prefixBlockChars) : undefined;
        const earlyQueryPlan = this.searchQuerySupport.buildSearchQueryPlan(
            parsedOperators.semanticQuery,
            parsedOperators,
        );
        if (
            !literalRequest && !preflight
            && (earlyQueryPlan.route.kind === "conceptual"
                || earlyQueryPlan.route.kind === "mixed")
            && this.readiness.getTrackedRootReadiness?.()?.resolveTrackedRoot?.(
                input.path,
                ['indexed'],
            )?.info.status === 'indexed'
        ) {
            // Overlap LateOn ONNX session startup with front-door readiness, freshness,
            // and vector retrieval for indexed roots instead of paying cold init in rerank.
            this.reranker?.warmUp?.();
        }

        // Only the speculative read must leave automatic indexing to the normal attempt.
        const readOptions = preflight
            ? { allowAutomaticCreate: false, allowAutomaticReindex: false }
            : undefined;
        try {
            const frontDoor = await runSearchFrontDoor({
                path: input.path,
                query: input.query,
                scope: input.scope,
                groupBy: input.groupBy,
                resultMode: input.resultMode,
                limit: input.limit,
            }, {
                trackedRootReadiness: this.readiness.getTrackedRootReadiness(),
                prepareInitialTrackedRootRead: async (absolutePath) => {
                    const cached = await this.preparedRead.getCachedPreparedRead(absolutePath, readinessDebug.operations);
                    if (cached.status === "hit") {
                        preservePreparedProofAge = true;
                        readinessDebug.proofMode = "warm";
                        readinessDebug.invalidationReason = "none";
                        return cached.state;
                    }
                    preservePreparedProofAge = false;
                    readinessDebug.proofMode = "cold";
                    readinessDebug.invalidationReason = cached.reason;
                    if (cached.reason === "proof_expired") {
                        readinessDebug.auditClassification = "proof_expiry_audit";
                    }
                    readinessDebug.operations.coldReadinessChecks += 1;
                    const prepareReadStartedAtMs = this.searchPhaseNowMs();
                    const trackedRootState = await this.readiness.prepareTrackedRootReadWithObservation(
                        absolutePath,
                        (phase, durationMs) => {
                            phaseTimings[readinessPhaseToSearchPhase[phase]] += durationMs;
                        },
                        undefined, readOptions,
                    );
                    this.addSearchPhaseTiming(phaseTimings, 'prepareRead', prepareReadStartedAtMs);
                    return trackedRootState;
                },
                preparePostFreshnessTrackedRootRead: async (absolutePath, invalidationReason) => {
                    if (invalidationReason === "freshness_unchanged") {
                        const cached = await this.preparedRead.getCachedPreparedRead(
                            absolutePath,
                            readinessDebug.operations,
                        );
                        if (cached.status === "hit") {
                            preservePreparedProofAge = true;
                            readinessDebug.proofMode = "warm";
                            readinessDebug.invalidationReason = "none";
                            readinessDebug.operations.warmReceiptRevalidations += 1;
                            return cached.state;
                        }
                        readinessDebug.invalidationReason = cached.reason;
                    } else {
                        readinessDebug.invalidationReason = invalidationReason;
                    }
                    preservePreparedProofAge = false;
                    readinessDebug.proofMode = "cold";
                    readinessDebug.operations.coldReadinessChecks += 1;
                    readinessDebug.operations.postFreshnessColdChecks += 1;
                    return this.measureSearchPhase(
                        phaseTimings,
                        'prepareRead',
                        async () => {
                            const trackedRootState = await this.readiness.prepareTrackedRootReadWithObservation(
                                absolutePath,
                                (phase, durationMs) => {
                                    phaseTimings[readinessPhaseToSearchPhase[phase]] += durationMs;
                                },
                                undefined, readOptions,
                            );
                            return trackedRootState;
                        },
                    );
                },
                getIndexingOperation: (codebasePath) => this.readiness.getIndexingOperationForReadiness(codebasePath),
                assessSearchFreshness: (effectiveRoot, preparedRead) => this.measureSearchPhase(
                    phaseTimings,
                    'ensureFreshness',
                    async () => {
                        const watcherObservation = this.readiness.getWatcherObservation(effectiveRoot);
                        if (watcherObservation.coverage !== 'ready') {
                            await this.readiness.touchWatchedCodebaseBestEffort(effectiveRoot);
                        }
                        let effectiveWatcherObservation = this.readiness.getWatcherObservation(effectiveRoot);
                        if (effectiveWatcherObservation.coverage === 'starting') {
                            const deadline = Date.now() + 150;
                            while (Date.now() < deadline) {
                                await new Promise((resolve) => setTimeout(resolve, 25));
                                effectiveWatcherObservation = this.readiness.getWatcherObservation(effectiveRoot);
                                if (effectiveWatcherObservation.coverage === 'ready') {
                                    break;
                                }
                            }
                        }
                        const publication = preparedRead?.publication?.publication;
                        const indexed = publication?.git;
                        const changedFilesState = await this.readiness.getChangedFilesForCodebase(
                            effectiveRoot, { forceRefresh: true, signal },
                        );
                        observedChangedFilesForSearch = changedFilesState;
                        const sameCommit = !!indexed?.commit && indexed.commit === changedFilesState.checkout?.commit;
                        // Git stops naming a reverted path. A dirty publication needs a previous
                        // whole-tree match and continued coverage of every path dirty at that match.
                        const matched = this.matchedDirtyPaths.get(effectiveRoot);
                        const publicationId = preparedRead?.publication?.id;
                        const covered = changedFilesState.files.size === 0
                            ? await matchesCleanPublicationCheckout(effectiveRoot, indexed, changedFilesState.checkout ?? null)
                            : sameCommit && (!indexed?.dirty || (!!matched && matched.publicationId === publicationId
                                && matched.paths.every(file => changedFilesState.files.has(file))));
                        const fullSourceComparisonRequired = effectiveWatcherObservation.coverage !== 'ready'
                            || effectiveWatcherObservation.pending
                            || sourceDriftRetryCount > 0
                            || !covered;
                        const exactSourceComparisonRequired = changedFilesState.available
                            && changedFilesState.files.size > 0
                            && (covered || changedFilesState.checkout === undefined);
                        const exactSourceComparisonPaths = sourceDriftRetryCount === 0 && exactSourceComparisonRequired
                            ? Array.from(changedFilesState.files).sort()
                            : undefined;
                        let sourceChangedPaths: readonly string[] | undefined;
                        const decision = await this.readiness.assessReadFreshness(
                            effectiveRoot,
                            exactSourceComparisonRequired || fullSourceComparisonRequired
                                ? 0
                                : SEARCH_FRESHNESS_THRESHOLD_MS,
                            {
                                ...(preparedRead?.publication
                                    ? { preparedPublication: preparedRead.publication }
                                    : {}),
                                ...(exactSourceComparisonPaths
                                    ? { exactSourceComparisonPaths }
                                    : {}),
                                ...(fullSourceComparisonRequired
                                    ? {
                                        fullSourceComparison: true,
                                        requireCurrentChangedPaths: !covered || sourceDriftRetryCount > 0,
                                        ...(!covered && sourceDriftRetryCount === 0 && effectiveWatcherObservation.coverage === "ready"
                                            ? { comparisonCheckout: changedFilesState } : {}),
                                        onSourceChangedPaths: (paths: readonly string[]) => {
                                            sourceChangedPaths = paths;
                                        },
                                    }
                                    : {}),
                                ...(debugMode === 'freshness' || debugMode === 'full'
                                    ? {
                                        onPhaseTiming: (
                                            phase:
                                                | 'checkpoint_proof'
                                                | 'exact_path_comparison'
                                                | 'incremental_publication'
                                                | 'publication_source_navigation_load'
                                                | 'publication_fork'
                                                | 'publication_payload_delta'
                                                | 'publication_navigation_checkpoint'
                                                | 'publication_navigation_delta'
                                                | 'publication_relationship_load'
                                                | 'publication_relationship_delta'
                                                | 'publication_sidecar_stage'
                                                | 'publication_checkpoint_stage'
                                                | 'publication_payload_count'
                                                | 'publication_activation',
                                            durationMs: number,
                                        ) => {
                                            const timingKey = {
                                                checkpoint_proof: 'freshnessCheckpointProof',
                                                exact_path_comparison: 'freshnessExactPathComparison',
                                                incremental_publication: 'incrementalPublication',
                                                publication_source_navigation_load:
                                                    'publicationSourceNavigationLoad',
                                                publication_fork: 'publicationFork',
                                                publication_payload_delta: 'publicationPayloadDelta',
                                                publication_navigation_checkpoint:
                                                    'publicationNavigationCheckpoint',
                                                publication_navigation_delta:
                                                    'publicationNavigationDelta',
                                                publication_relationship_load:
                                                    'publicationRelationshipLoad',
                                                publication_relationship_delta:
                                                    'publicationRelationshipDelta',
                                                publication_sidecar_stage:
                                                    'publicationSidecarStage',
                                                publication_checkpoint_stage:
                                                    'publicationCheckpointStage',
                                                publication_payload_count:
                                                    'publicationPayloadCount',
                                                publication_activation: 'publicationActivation',
                                            }[phase] as SearchPhaseTimingKey;
                                            phaseTimings[timingKey] += durationMs;
                                        },
                                    }
                                    : {}),
                            },
                        );
                        if (publicationId && sameCommit && indexed?.dirty
                            && decision.sourceFreshness?.state === 'verified'
                            && decision.sourceFreshness.reason === 'full_source_comparison') {
                            this.matchedDirtyPaths.set(effectiveRoot, { publicationId, paths: [...changedFilesState.files] });
                            if (this.matchedDirtyPaths.size > 32) {
                                this.matchedDirtyPaths.delete(this.matchedDirtyPaths.keys().next().value!);
                            }
                        }
                        // A full comparison also names edits after a commit or outside Git.
                        // Preserve Git availability separately for diagnostics.
                        if (sourceChangedPaths) {
                            observedChangedFilesForSearch = {
                                available: changedFilesState.available,
                                files: new Set([...changedFilesState.files, ...sourceChangedPaths]),
                            };
                        }
                        return decision;
                    },
                ),
                noteFreshnessMode: (mode) => {
                    searchDiagnostics.freshnessMode = mode;
                },
                buildInvalidSearchRequestPayload: (searchContext, message, status, reason) => this.buildInvalidSearchRequestPayload(
                    searchContext,
                    message,
                    status,
                    reason
                ),
                buildRequiresReindexPayload: (codebasePath, detail, searchContext) => this.hints.getToolResponseBuilders().buildRequiresReindexPayload(
                    codebasePath,
                    detail,
                    searchContext
                ) as unknown as SearchResponseEnvelope,
                buildNotReadySearchPayload: (codebasePath, searchContext) => this.buildNotReadySearchPayload(
                    codebasePath,
                    searchContext
                ),
                buildFreshnessBlockedSearchPayload: (codebasePath, freshnessDecision, searchContext) => this.buildFreshnessBlockedSearchPayload(
                    codebasePath,
                    freshnessDecision,
                    searchContext
                ),
                buildManageIndexRecommendedAction: (action, codebasePath, rationale) => this.hints.buildManageIndexRecommendedAction(
                    action,
                    codebasePath,
                    rationale
                ),
                buildCreateHint: (codebasePath) => this.hints.buildCreateHint(codebasePath),
                buildStaleLocalMessage: (codebasePath, requestedPath, reason) => this.hints.buildStaleLocalMessage(
                    codebasePath,
                    requestedPath,
                    reason
                ),
                withProofDebugHint: (payload, proofDebugHint) => this.hints.withProofDebugHint(payload, proofDebugHint),
                isPartialIndexNavigationUnavailable: (info) => this.readiness.isPartialIndexNavigationUnavailable(info),
                partialIndexWarnings: [
                    SEARCH_PARTIAL_INDEX_LIMIT_REACHED_WARNING,
                    SEARCH_PARTIAL_INDEX_NAVIGATION_UNAVAILABLE_WARNING,
                ],
            });

            if (frontDoor.kind === 'blocked') {
                if (preflight) return PREFLIGHT_MISS;
                const root = frontDoor.fallbackRoot;
                if (root && workspacePolicy && !requestedRevision()) {
                    const fallback = await searchRebuildFallback({
                        root, workspacePolicy, input, signal, literalRequest, parsedOperators,
                        querySupport: this.searchQuerySupport,
                        policy: this.preparedRead.getCurrentPublication?.(root)?.publication.policy,
                        navigationHelpers: this.hints.getSearchNavigationHelpers(),
                    });
                    if (fallback) {
                        searchDiagnostics.freshnessMode = "text_fallback";
                        searchDiagnostics.routeKind = "literal";
                        searchDiagnostics.retrievalMode = "lexical";
                        searchDiagnostics.resultsBeforeFilter = fallback.hints?.literalCoverage?.matchedOccurrences ?? 0;
                        searchDiagnostics.resultsAfterFilter = fallback.results.length;
                        searchDiagnostics.candidatesWithCurrentSourceEvidence = fallback.results.length;
                        return {
                            content: [{ type: "text", text: this.hints.stringifyToolJson(fallback) }],
                            meta: { searchDiagnostics },
                        };
                    }
                }
                return {
                    content: [{ type: "text", text: this.hints.stringifyToolJson(frontDoor.payload) }],
                    ...(frontDoor.isError ? { isError: true } : {}),
                    meta: { searchDiagnostics }
                };
            }

            let absolutePath: string = "";
            let effectiveRoot: string = "";
            let freshnessDecision!: SearchFrontDoorReady["freshnessDecision"];
            const session = new PreparedPublicationReadSession<SearchFrontDoorReady>({
                prepareReadiness: async () => frontDoor as SearchFrontDoorReady,
                acquirePublicationLease: (prepared) => this.preparedRead.acquirePublicationLease(
                    prepared.effectiveRoot,
                    prepared.publication.id,
                ),
                isLeaseAdmitted: async (prepared, lease) => {
                    if (prepared.publication.id !== lease.id
                        || !await this.preparedRead.isPublicationLeaseAdmitted(lease)) return false;
                    if (prepared.freshnessDecision.mode !== 'served_previous_generation') return true;

                    const selectedCollection = lease.publication.vector.collectionName;
                    const observation = await this.readiness.probeLocalSearchCollectionState(
                        prepared.effectiveRoot, selectedCollection,
                    );
                    return observation.state === 'ready' && observation.collectionName === selectedCollection;
                },
            });
            const outcome = await session.read(async (prepared, lease): Promise<PreparedSearchResponse | undefined> => {
                const {
                    absolutePath: absolutePathFromFrontDoor,
                    searchableRoot,
                    effectiveRoot: effectiveRootFromFrontDoor,
                    proofDebugHint,
                    partialIndexSearchWarnings: frontDoorWarnings,
                    freshnessDecision: freshnessDecisionFromFrontDoor,
                } = prepared;
                absolutePath = absolutePathFromFrontDoor;
                effectiveRoot = effectiveRootFromFrontDoor;
                freshnessDecision = freshnessDecisionFromFrontDoor;
                const navigationStatus = prepared.navigationStatus;
                const partialIndexSearchWarnings = [
                    ...frontDoorWarnings.filter((warning) => warning !== "NAVIGATION_REINDEX_REQUIRED"),
                    ...(navigationStatus !== "valid" && navigationStatus !== "not_bound"
                        ? ["NAVIGATION_REINDEX_REQUIRED"]
                        : []),
                ];
                if (debugMode === 'full') {
                    const getPreparedReadDiagnostics = this.readiness.getPreparedReadDiagnostics;
                    if (typeof getPreparedReadDiagnostics === 'function') {
                        readinessDebug.watcher = getPreparedReadDiagnostics.call(
                            this.readiness,
                            effectiveRoot,
                        );
                    }
                }

                if (searchableRoot.path !== absolutePath) {
                    console.log(`[SEARCH] Auto-resolved subdirectory '${absolutePath}' to indexed root '${searchableRoot.path}'`);
                }
                const requestedSubdirectory = resolveRequestedSearchSubdirectory({
                    indexedRoot: effectiveRoot,
                    requestedPath: absolutePath,
                });
                const semanticQuery = parsedOperators.semanticQuery;
                const queryPlan = earlyQueryPlan;
                const entrypointOwnerSeeking = queryPlan.entrypointIntent.kinds.some((kind) => (
                    kind === "installed_command_ownership"
                    || kind === "application_startup_ownership"
                ));
                searchDiagnostics.routeKind = queryPlan.route.kind;
                searchDiagnostics.retrievalMode = queryPlan.retrievalMode;
                const retrievalPolicy = resolveSearchPolicy({
                    resultLimit: input.limit,
                    ...(input.disclosureLimit !== undefined
                        ? { disclosureResultLimit: input.disclosureLimit }
                        : {}),
                    hasMustOperators: parsedOperators.must.length > 0,
                    ...(input.debugCandidateLimit !== undefined
                        ? { diagnosticCandidateLimit: input.debugCandidateLimit }
                        : {}),
                });
                const maxAttempts = retrievalPolicy.maxAttempts;
                const candidateLimit = retrievalPolicy.candidateLimit;
                const initialFilterSummary: SearchFilterSummary = {
                    removedByRequestedSubdirectory: 0,
                    removedByScope: 0,
                    removedByLanguage: 0,
                    removedByPathInclude: 0,
                    removedByPathExclude: 0,
                    removedByMust: 0,
                    removedByExclude: 0,
                };
                const initialOperatorSummary = this.searchQuerySupport.buildOperatorSummary(parsedOperators);
                const staleWhileSync = freshnessDecision.mode === "served_previous_generation";
                // The working tree is read in stale mode too, so the dirty overlay
                // can answer for files saved after the served publication.
                const initialObservedChangedFilesState = observedChangedFilesForSearch
                    ?? await this.readiness.getChangedFilesForCodebase(effectiveRoot, { forceRefresh: true, signal });
                const initialChangedFilesState = initialObservedChangedFilesState;
                const initialDebugChangedFilesState = debugMode === 'freshness' || debugMode === 'full'
                    ? initialObservedChangedFilesState
                    : undefined;
                const initialObservedChangedFilesCount = initialObservedChangedFilesState.files.size;
                const initialChangedFilesCount = initialObservedChangedFilesCount;
                const initialChangedFilesBoostSkippedForLargeChangeSet = false;
                const initialFreshnessSummary: SearchFreshnessSummary = {
                    syncMode: freshnessDecision.mode,
                    lastSyncAt: typeof freshnessDecision.lastSyncAt === 'string' ? freshnessDecision.lastSyncAt : null,
                    changedFileCount: initialObservedChangedFilesCount,
                    gitDirtyFilesConsidered: initialObservedChangedFilesState.available,
                    changedFilesBoostApplied: false,
                    changedFilesBoostSkippedForLargeChangeSet: initialChangedFilesBoostSkippedForLargeChangeSet,
                };
                const initialDirtyFilesNotFreshened = initialObservedChangedFilesCount > 0
                    && freshnessDecision.mode !== 'synced'
                    && freshnessDecision.mode !== 'skipped_source_unchanged'
                    && freshnessDecision.mode !== 'reconciled_ignore_change';
                const initialRankingProvenance = {
                    semanticPassesUsed: [] as string[],
                    lexicalPassesUsed: [] as string[],
                    livePathSupplementUsed: false,
                    lexicalFileScanUsed: false,
                    rerankApplied: false,
                    exactMatchPinningApplied: false,
                    registryRepairGroupCount: 0,
                };
                const navigationAddress = this.preparedRead.getPublicationNavigationAddress(lease);
                const navigationAuthority = navigationStatus === 'valid'
                    && navigationAddress
                    ? 'valid' as const
                    : 'unavailable' as const;
                const preparedReadState: Extract<TrackedRootReadinessState, { state: 'ready' }> = {
                    state: 'ready',
                    root: searchableRoot,
                    proofDebugHint,
                    publication: {
                        id: lease.id,
                        publication: lease.publication,
                    },
                    navigationStatus,
                };
                const sourceExcerpts = resolvedFlags.source_excerpts === true;
                const responseByteLimit = (debugMode === "full"
                    ? SEARCH_GROUPED_DEBUG_RESPONSE_MAX_UTF8_BYTES
                    : SEARCH_GROUPED_RESPONSE_MAX_UTF8_BYTES) - invocationJsonHeadroom();
                const attachSearchResultSet = (
                    envelope: SearchGroupedResponseEnvelope,
                    resultSet: FinalizedSearchResultSet | undefined,
                    rerankerApplied: boolean,
                    orderAuthority: SearchOrderAuthority,
                ): SearchGroupedResponseEnvelope => {
                    if (!resultSet) return envelope;
                    const successfulEnvelope = removeCacheAdmissionWarning(envelope);
                    const baseEnvelopeDraft: Partial<SearchGroupedResponseEnvelope> = structuredClone(
                        successfulEnvelope,
                    );
                    const resultSpecificHints = baseEnvelopeDraft.hints;
                    delete baseEnvelopeDraft.results;
                    delete baseEnvelopeDraft.disclosure;
                    delete baseEnvelopeDraft.continuation;
                    delete baseEnvelopeDraft.pagination;
                    delete baseEnvelopeDraft.recommendedNextAction;
                    delete baseEnvelopeDraft.rankedSetDigest;
                    delete baseEnvelopeDraft.resultIndex;
                    delete baseEnvelopeDraft.hints;
                    const frozenHints = freezeContinuationHints(resultSpecificHints);
                    const queryPolicyDigest = crypto.createHash("sha256").update(serializeCanonicalJson([
                        input.query,
                        input.scope,
                        input.groupBy,
                        input.rankingMode,
                        retrievalPolicy,
                        queryPlan,
                    ]), "utf8").digest("hex");
                    const rerankerIdentity = resolveSearchRerankerBindingIdentity(
                        this.reranker,
                        rerankerApplied,
                    );
                    const rerankerProjectionIdentity = resolveSearchRerankerProjectionIdentity(
                        this.reranker,
                        rerankerApplied,
                    );
                    const rerankerRequestIdentity = resolveSearchRerankRequestIdOrNone(
                        this.reranker,
                        rerankerApplied,
                    );
                    const bindingInput = buildFrozenSearchRankedSetBindingInput({
                        publication: lease,
                        queryPolicyDigest,
                        rerankerIdentity,
                        rerankerProjectionIdentity,
                        rerankerRequestIdentity,
                        rankingPolicyIdentity: resolveSearchRankingPolicyIdentity({
                            orderAuthority,
                        }),
                        orderedResults: resultSet.orderedResults,
                        recommendedActions: resultSet.recommendedActions,
                    });
                    const rankedSetBinding = buildSearchRankedSetBinding(bindingInput);
                    const baseEnvelope = {
                        ...baseEnvelopeDraft,
                        rankedSetDigest: rankedSetBinding.rankedSetDigest,
                        ...(frozenHints ? { hints: frozenHints } : {}),
                    } as FrozenSearchResultSet["baseEnvelope"];
                    let boundEnvelope: SearchGroupedResponseEnvelope;
                    if (envelope.continuation) {
                        const stored = this.continuationCoordinator.store(this, {
                            value: {
                                canonicalRoot: effectiveRoot,
                                authorizedScopePath: absolutePath,
                                revision: requestedRevision(),
                                publication: structuredClone({
                                    id: lease.id,
                                    publication: lease.publication,
                                }),
                                queryPolicyDigest,
                                rankedSetBinding,
                                responseByteLimit,
                                pageSize: retrievalPolicy.disclosureResultLimit,
                                baseEnvelope,
                                orderedResults: [...resultSet.orderedResults],
                                recommendedActions: [...resultSet.recommendedActions],
                            },
                            nextOffset: resultSet.initialReturnedCount,
                            reservedReplayBytes: responseByteLimit,
                            nowMs: this.environment.now(),
                        });
                        if (stored.status === "not_admissible") {
                            const initialEnvelope = { ...envelope };
                            delete initialEnvelope.continuation;
                            delete initialEnvelope.rankedSetDigest;
                            delete initialEnvelope.resultIndex;
                            return {
                                ...initialEnvelope,
                                pagination: {
                                    totalGroupCount: resultSet.orderedResults.length,
                                    returnedGroupCount: resultSet.initialReturnedCount,
                                    continuation: "not_admissible" as const,
                                },
                                warnings: buildSearchWarningDetails([
                                    ...(envelope.warnings?.map((warning) => warning.code) ?? []),
                                    WARNING_CODES.SEARCH_RESULT_SET_NOT_CACHE_ADMISSIBLE,
                                ]),
                            };
                        }
                        boundEnvelope = {
                            ...successfulEnvelope,
                            rankedSetDigest: rankedSetBinding.rankedSetDigest,
                            pagination: {
                                totalGroupCount: resultSet.orderedResults.length,
                                returnedGroupCount: resultSet.initialReturnedCount,
                                continuation: "attached" as const,
                            },
                            continuation: buildSearchContinuation(
                                stored.handle, envelope.continuation.nextOffset, envelope.continuation.remainingGroupCount,
                            ),
                        };
                    } else {
                        boundEnvelope = {
                            ...successfulEnvelope,
                            rankedSetDigest: rankedSetBinding.rankedSetDigest,
                        };
                    }
                    if (input.includeResultIndex !== true) return boundEnvelope;
                    const indexed = attachCompactSearchResultIndex({
                        envelope: boundEnvelope,
                        orderedResults: resultSet.orderedResults,
                        rankedSetDigest: rankedSetBinding.rankedSetDigest,
                        maxResponseBytes: responseByteLimit,
                    });
                    if (indexed.status === "attached") return indexed.envelope;
                    const warnedEnvelope: SearchGroupedResponseEnvelope = {
                        ...boundEnvelope,
                        warnings: buildSearchWarningDetails([
                            ...(boundEnvelope.warnings?.map((warning) => warning.code) ?? []),
                            WARNING_CODES.SEARCH_RESULT_INDEX_NOT_ADMISSIBLE,
                        ]),
                    };
                    return Buffer.byteLength(JSON.stringify(warnedEnvelope), "utf8")
                        <= responseByteLimit
                        ? warnedEnvelope
                        : boundEnvelope;
                };
                if (literalRequest) {
                    const literalOperators = this.searchQuerySupport.parseSearchOperators(literalRequest.operatorQuery ?? "");
                    const registryState = navigationAuthority === "valid"
                        ? await this.preparedRead.loadPreparedNavigationManifest(preparedReadState, readinessDebug.operations)
                        : undefined;
                    const registry = registryState?.status === "ok" ? registryState.registry : undefined;
                    const ignores = registry ? this.searchQuerySupport.buildActiveIgnoreMatcher(effectiveRoot) : undefined;
                    const literalScope = {
                        scope: input.scope, parsedOperators: literalOperators, requestedSubdirectory,
                        matchesPath: (file: string, patterns: string[]) => this.searchQuerySupport.pathMatchesAnyPattern(file, patterns),
                    };
                    const files = registry && selectSearchPublicationFiles({
                        ...literalScope, files: registry.manifest.files,
                    }).filter(file => !ignores?.(file.path));
                    const publishedHashes = files ? this.preparedRead.getPublicationSourceHashes?.(lease) : null;
                    let literalCandidatePrefilter: LiteralCandidatePrefilter | undefined;
                    if (workspacePolicy && files && publishedHashes != null) {
                        const termGroups = extractLiteralPrefilterTermGroups(literalRequest.phrases);
                        // Generalized identifier-run phrases (bare tokens,
                        // suffix/prefix runs like "runExactRegistryFastPath(",
                        // multi-run phrases like "foo.bar") resolve through
                        // whole-file identifier postings: case-sensitive,
                        // budget-safe, and lossless per run. They take
                        // precedence over lexical term groups; the lexical
                        // path remains the fallback when postings cannot
                        // eliminate (missing artifact or no proven witness).
                        const identifierRunPhrases = extractIdentifierRunLiteralPhrases(literalRequest.phrases);
                        const singleIdentifierPhrases = termGroups
                            ? null
                            : extractSingleIdentifierLiteralPhrases(literalRequest.phrases);
                        const sourceStats = (identifierRunPhrases || termGroups || singleIdentifierPhrases)
                            ? this.preparedRead.getPublicationSourceStats?.(lease)
                            : null;
                        if (sourceStats && sourceStats.size > 0) {
                            const dirtyFiles = initialDirtyFilesNotFreshened
                                ? new Set([...initialObservedChangedFilesState.files].map(
                                    (p) => p.replace(/\\/g, "/").replace(/^\/+/, ""),
                                ))
                                : undefined;
                            const applyResolved = (
                                resolved: import("@satori-code/core").IdentifierCandidatesResult
                                    | import("@satori-code/core").CandidatePathsForTermsResult,
                                budgetSafeElimination = false,
                            ) => {
                                if (resolved.indexedPaths.size > 0) {
                                    literalCandidatePrefilter = {
                                        indexedPaths: resolved.indexedPaths,
                                        candidatePaths: resolved.candidatePaths,
                                        sourceStats,
                                        ...(dirtyFiles ? { dirtyFiles } : {}),
                                        ...(budgetSafeElimination ? { budgetSafeElimination } : {}),
                                    };
                                }
                            };
                            // Identifier-postings resolution runs even on a cold
                            // (#1) request: files whose persisted valid-UTF-8
                            // witness matches the publication hash eliminate
                            // immediately, with no session witness needed. When
                            // neither witness source proves any file (version 1
                            // artifacts keep only session witnesses), the
                            // resolution eliminates nothing and the paths below
                            // fall through to lexical term groups or full scan;
                            // the scan harvests session witnesses meanwhile.
                            const identifierPhrases = identifierRunPhrases ?? singleIdentifierPhrases;
                            if (identifierPhrases && this.preparedRead.resolvePublicationIdentifierSubstringCandidates) {
                                try {
                                    const resolved = await this.preparedRead.resolvePublicationIdentifierSubstringCandidates(
                                        lease,
                                        identifierPhrases,
                                        signal,
                                    );
                                    if (resolved?.allSupported) {
                                        // Only files proven valid UTF-8 over the exact
                                        // publication bytes may be pre-eliminated and
                                        // counted as inspected: session witnesses
                                        // (fatal decode over hash-verified bytes,
                                        // harvested during earlier scans) or the
                                        // persisted postings witness. The hash must
                                        // still equal the current publication hash;
                                        // all other files keep exhaustive semantics.
                                        const witnessedIndexedPaths = restrictIndexedPathsToUtf8Witnesses(
                                            resolved.indexedPaths, publishedHashes, this.literalUtf8Witnesses,
                                            resolved.validUtf8Paths);
                                        // Budget-safe: eliminated files consume budgets at
                                        // their exhaustive positions, preserving cap outcomes.
                                        if (witnessedIndexedPaths.size > 0) {
                                            applyResolved({ ...resolved, indexedPaths: witnessedIndexedPaths }, true);
                                        }
                                    }
                                } catch {
                                    signal?.throwIfAborted();
                                }
                            }
                            if (!literalCandidatePrefilter && termGroups && this.preparedRead.resolvePublicationCandidatePathsForTerms) {
                                try {
                                    const resolved = await this.preparedRead.resolvePublicationCandidatePathsForTerms(
                                        lease,
                                        termGroups,
                                        signal,
                                    );
                                    if (resolved) applyResolved(resolved);
                                } catch {
                                    signal?.throwIfAborted();
                                }
                            }
                        }
                    }
                    // New files have no publication hash. Keep them outside the
                    // registry and apply the same scope and ignores before reading.
                    const additions = initialDirtyFilesNotFreshened && publishedHashes
                        ? selectSearchPublicationFiles({
                            ...literalScope,
                            files: [...new Set([...initialObservedChangedFilesState.files]
                                .map(file => file.replace(/\\/g, "/")))]
                                .filter(file => isRepositoryRelativePath(file) && !publishedHashes.has(file) && !ignores?.(file))
                                .map(file => ({ path: file, language: getLanguageIdFromFilename(file) })),
                        })
                        : [];
                    const scan = workspacePolicy && files && publishedHashes != null
                        ? await perfSpan("search.literal_occurrences", () => findSearchLiteralOccurrences({
                            root: effectiveRoot, workspacePolicy, files, request: literalRequest,
                            additions: { files: additions, extensions: lease.publication.policy.supportedExtensions },
                            publicationId: lease.id,
                            literalOutput: input.literalOutput,
                            limit: input.resultMode === "grouped" && (!input.literalOutput || input.disclosureLimit !== undefined)
                                ? Math.min(retrievalPolicy.disclosureResultLimit, retrievalPolicy.retrievalResultLimit)
                                : retrievalPolicy.retrievalResultLimit,
                            groupBy: input.resultMode === "grouped" ? input.groupBy : undefined,
                            registry,
                            publishedSource: publishedHashes ?? (file =>
                                this.preparedRead.isPublishedSource?.(lease, file.path, file.hash) === true),
                            accepts: (file, content) =>
                                literalOperators.must.every(token => this.searchQuerySupport.tokenMatchesAnyField(token, [file, content]))
                                && !literalOperators.exclude.some(token => this.searchQuerySupport.tokenMatchesAnyField(token, [file, content])),
                            ...(literalCandidatePrefilter ? { candidatePrefilter: literalCandidatePrefilter } : {}),
                            ...(this.preparedRead.resolvePublicationIdentifierSubstringCandidates
                                ? { utf8WitnessSink: this.literalUtf8Witnesses } : {}),
                            nativeLiteral: this.nativeLiteralClient ??= createNativeLiteralClient(),
                            signal,
                        }))
                        : { occurrences: [], coverage: unavailableLiteralCoverage(literalRequest, lease.id,
                            workspacePolicy ? "publication_manifest_unavailable" : "workspace_authority_unavailable") };
                    // Inspection completeness vs freshness (Lever 1 #3): when
                    // the scan inspected every published path, a freshness
                    // warning alone no longer downgrades inspection to
                    // partial — the warning stays in `warnings` and the
                    // (possibly stale) current bytes are what was scanned.
                    // Unpublished additions still make publication coverage partial.
                    const fullyInspected = scan.coverage.inspectionStatus === "complete"
                        && !scan.coverage.unavailableReason;
                    const incomplete = !fullyInspected && partialIndexSearchWarnings.some(warning =>
                        warning !== WARNING_CODES.SOURCE_SERVED_FROM_INDEX_SNAPSHOT);
                    if (staleWhileSync || incomplete || (scan.coverage.eligibleFiles ?? 0) > (files?.length ?? 0)) {
                        scan.coverage = { ...scan.coverage, status: "partial", inspectionStatus: "partial" };
                    }
                    const diagnosticMiss = literalRequest.kind === "diagnostic" && scan.occurrences.length === 0
                        && scan.coverage.inspectionStatus === "complete" && !scan.coverage.unavailableReason;
                    if (!diagnosticMiss) {
                        const envelope = buildLiteralSearchResponse({
                            navigationState: { relationshipReady: navigationAuthority === "valid" },
                            navigationHelpers: this.hints.getSearchNavigationHelpers(),
                            codebaseRoot: effectiveRoot, absolutePath, query: input.query,
                            literalOutput: input.literalOutput,
                            scope: input.scope, groupBy: input.groupBy, limit: input.limit, resultMode: input.resultMode,
                            debugMode, freshnessDecision, freshnessSummary: initialFreshnessSummary,
                            warnings: [...partialIndexSearchWarnings, ...buildFreshnessWarningCodes(freshnessDecision),
                                ...(initialDirtyFilesNotFreshened ? [WARNING_CODES.SEARCH_DIRTY_WORKTREE_NOT_SYNCED] : [])],
                            scan, includeResultIndex: input.includeResultIndex === true,
                            maxResponseBytes: input.resultMode === "raw" && debugMode !== "full"
                                ? 32768 - invocationJsonHeadroom() : responseByteLimit,
                        });
                        searchDiagnostics.routeKind = "literal";
                        searchDiagnostics.retrievalMode = "lexical";
                        searchDiagnostics.resultsBeforeFilter = scan.coverage.matchedOccurrences;
                        searchDiagnostics.resultsAfterFilter = envelope.results.length;
                        searchDiagnostics.candidatesWithCurrentSourceEvidence = envelope.results.length;
                        if (envelope.status !== "not_ready") {
                            await this.readiness.touchWatchedCodebaseBestEffort(effectiveRoot);
                            signal?.throwIfAborted();
                            this.preparedRead.seedPreparedRead(preparedReadState, preservePreparedProofAge);
                        }
                        signal?.throwIfAborted();
                        return {
                            content: [{ type: "text", text: this.hints.stringifyToolJson(envelope) }],
                            ...(envelope.status === "not_ready" ? { isError: true } : {}),
                            meta: { searchDiagnostics },
                        };
                    }
                }
                const captureEnabled = isEvalCaptureEnabled(debugMode);
                const exactFastPath: SearchExactFastPathOutcome = captureEnabled && resolveEvalForceRerank(debugMode)
                    ? { kind: "continue", exactRegistryFallbackForTrackedLexical: false }
                    : await runExactRegistryFastPath({
                    absolutePath,
                    effectiveRoot,
                    requestedSubdirectory,
                    query: input.query,
                    scope: input.scope,
                    groupBy: input.groupBy,
                    resultMode: input.resultMode,
                    limit: input.limit,
                    disclosureLimit: retrievalPolicy.disclosureResultLimit,
                    includeResultIndex: input.includeResultIndex === true,
                    ...(input.hydrateExact !== undefined ? { hydrateExact: input.hydrateExact } : {}),
                    sourceExcerpts,
                    debugMode,
                    rankingMode: input.rankingMode,
                    semanticQuery,
                    parsedOperators,
                    queryPlan,
                    freshnessDecision,
                    freshnessSummary: initialFreshnessSummary,
                    proofDebugHint,
                    partialIndexSearchWarnings,
                    phaseTimings,
                    readiness: readinessDebug,
                    candidateLimit,
                    maxAttempts,
                    operatorSummary: initialOperatorSummary,
                    filterSummary: initialFilterSummary,
                    changedFilesState: initialChangedFilesState,
                    observedChangedFilesState: initialObservedChangedFilesState,
                    debugChangedFilesState: initialDebugChangedFilesState,
                    changedFilesCount: initialChangedFilesCount,
                    changedFilesBoostSkippedForLargeChangeSet: initialChangedFilesBoostSkippedForLargeChangeSet,
                    dirtyFilesNotFreshened: initialDirtyFilesNotFreshened,
                    rankingProvenance: initialRankingProvenance,
                    previewMaxBytes: SEARCH_GROUP_PREVIEW_MAX_BYTES,
                    navigationAuthority,
                }, {
                    searchQuerySupport: this.searchQuerySupport,
                    measureSearchPhase: (phase, run) => this.measureSearchPhase(phaseTimings, phase, run),
                    loadRegistryManifest: () => this.preparedRead.loadPreparedNavigationManifest(
                        preparedReadState,
                        readinessDebug.operations,
                    ),
                    isPublishedSource: (symbol) => this.preparedRead.isPublishedSource?.(lease, symbol.file, symbol.fileHash) === true,
                    validatePreparedAuthority: () => this.preparedRead.isPublicationLeaseAdmitted(lease),
                    loadRegistryValidatedRelationshipNavigation: (exactInput) => this.readiness.loadRegistryValidatedRelationshipNavigation({
                        ...exactInput,
                        preparedRead: preparedReadState,
                        operations: readinessDebug.operations,
                    }),
                    buildRelationshipBackedCallGraph: (exactInput) => navigationAddress
                        ? this.hints.buildRelationshipBackedCallGraph({
                            ...exactInput,
                            publicationId: navigationAddress.publicationId,
                            navigationRoot: navigationAddress.navigationRoot,
                        })
                        : Promise.resolve(null),
                    getNavigationStore: () => this.preparedRead.getNavigationStore?.(),
                    navigationAddress,
                    buildChangedCodeDebug: (_codebaseRoot, changedFilesState) => this.hints.buildChangedCodeDebug(preparedReadState, changedFilesState),
                    buildGeneratedArtifactsVerificationHint: (codebaseRoot, results) => this.hints.buildGeneratedArtifactsVerificationHint(codebaseRoot, results),
                    getSearchNavigationHelpers: () => this.hints.getSearchNavigationHelpers(),
                    now: this.environment.now,
                });
                // A named reference query can rank a peer first. Only the validated
                // registry target can supply its graph, even after hybrid fallback.
                const referenceTargetRequired = queryPlan.route.kind === "references" && queryPlan.exactIdentifierTarget !== undefined;
                let exactRegistryDebug: ExactRegistryLookupDebug | undefined = exactFastPath.exactRegistryDebug;
                let searchSymbolRegistry: SymbolRegistry | undefined = exactFastPath.searchSymbolRegistry;
                let searchSymbolRegistryManifestHash: string | undefined = exactFastPath.searchSymbolRegistryManifestHash;
                let structuralContextLoad: ReturnType<SearchRequestCoordinator["loadRerankStructuralContext"]> | undefined;
                let exactRegistryFallbackForTrackedLexical = exactFastPath.exactRegistryFallbackForTrackedLexical;

                if (exactFastPath.kind === 'handled') {
                    let exactEnvelope = exactFastPath.finalized.envelope;
                    if (
                        (debugMode === 'freshness' || debugMode === 'full')
                        && exactEnvelope.hints?.debugSearch
                    ) {
                        exactEnvelope = {
                            ...exactEnvelope,
                            hints: {
                                ...exactEnvelope.hints,
                                debugSearch: {
                                    ...exactEnvelope.hints.debugSearch,
                                    readiness: structuredClone(readinessDebug),
                                },
                            },
                        };
                    }
                    await perfSpan('search.exact_watcher_touch', () => (
                        this.readiness.touchWatchedCodebaseBestEffort(effectiveRoot)
                    ));
                    this.preparedRead.seedPreparedRead(preparedReadState, preservePreparedProofAge);
                    return () => {
                        if (exactFastPath.finalized.kind === "ok" && exactEnvelope.resultMode === "grouped") {
                            const groupedEnvelope = exactEnvelope;
                            const resultSet = exactFastPath.finalized.resultSet;
                            const indexedEnvelope = measureResponsePhase('search.exact_result_set', () => attachSearchResultSet(
                                groupedEnvelope, resultSet, false, "retrieval_order",
                            ));
                            exactEnvelope = attachHydratedExactSource(indexedEnvelope, exactFastPath.hydratedExactSource, responseByteLimit);
                            if (sourceExcerpts || exactFastPath.referenceTarget) {
                                exactEnvelope = attachSearchEvidence({
                                    envelope: exactEnvelope,
                                    ...(sourceExcerpts ? { sourceExcerpt: exactFastPath.sourceExcerpt } : {}),
                                    referenceSeeking: queryPlan.referenceSeeking,
                                    referenceTargetRequired,
                                    referenceDirection: queryPlan.referenceDirection,
                                    ...(exactFastPath.referenceTarget ? { referenceTarget: exactFastPath.referenceTarget } : {}),
                                    maxResponseBytes: responseByteLimit,
                                });
                            }
                            if (exactFastPath.relationshipEvidence) {
                                exactEnvelope = attachSearchRelationshipEvidence({
                                    envelope: exactEnvelope,
                                    attachment: exactFastPath.relationshipEvidence,
                                    maxResponseBytes: responseByteLimit,
                                });
                            }
                        }
                        const responseText = measureResponsePhase('search.exact_serialize', () => this.hints.stringifyToolJson(exactEnvelope));
                        if (captureEnabled) {
                            try {
                                const dir = resolveEvalCaptureDir();
                                if (dir) {
                                    const { record } = createSearchEvalCaptureRecorder({
                                        query: input.query, semanticQuery, rerankQuery: semanticQuery,
                                        rerankQueryProjectionIdentity: SEARCH_RERANK_QUERY_RAW_IDENTITY,
                                        queryPlan, answerFocus: resolveSearchAnswerFocus(queryPlan, input.flags).focus,
                                        publicationId: lease.id, effectiveRoot, scope: input.scope,
                                        rankingMode: input.rankingMode, resultMode: input.resultMode,
                                        groupBy: input.groupBy, navigationAuthority, limit: input.limit,
                                        disclosureLimit: retrievalPolicy.disclosureResultLimit,
                                    });
                                    record.terminalPath = "exact_fast_path";
                                    record.adaptive.orderAuthority = "retrieval_order";
                                    const results = exactEnvelope.results.map((item, index) => summarizeEvalDisclosedItem(item, index + 1));
                                    record.disclosed = {
                                        results,
                                        eligibleResults: exactFastPath.finalized.kind === "ok" && exactFastPath.finalized.resultSet
                                            ? exactFastPath.finalized.resultSet.orderedResults.map((item, index) => summarizeEvalDisclosedItem(item, index + 1))
                                            : results,
                                    };
                                    writeSearchEvalCaptureFile(dir, record);
                                }
                            } catch (error) {
                                console.error("Search evaluation capture failed", error);
                            }
                        }
                        return {
                            content: [{ type: "text", text: responseText }],
                            ...(exactFastPath.finalized.kind === "page_too_large" ? { isError: true } : {}),
                            meta: {
                                searchDiagnostics: {
                                    ...searchDiagnostics,
                                    resultsBeforeFilter: exactFastPath.resultsBeforeFilter,
                                    resultsAfterFilter: exactFastPath.resultsAfterFilter,
                                    searchPassCount: 0,
                                    searchPassSuccessCount: 0,
                                    searchPassFailureCount: 0,
                                }
                            }
                        };
                    };
                }

                if (preflight) return PREFLIGHT_MISS;
                this.reranker?.warmUp?.();

                let entrypointOwnerEvidence: EntrypointOwnerEvidenceResolution | undefined;
                if (
                    !staleWhileSync
                    && entrypointOwnerSeeking
                    && navigationStatus === "valid"
                    && navigationAddress
                ) {
                    if (!searchSymbolRegistry) {
                        const registryState = await this.preparedRead.loadPreparedNavigationManifest(
                            preparedReadState,
                            readinessDebug.operations,
                        );
                        if (registryState.status === "ok") {
                            searchSymbolRegistry = registryState.registry;
                            searchSymbolRegistryManifestHash = registryState.manifestHash;
                        }
                    }
                    if (searchSymbolRegistry && searchSymbolRegistryManifestHash) {
                        const preparedEvidence = await prepareEntrypointOwnerEvidence({
                            codebaseRoot: effectiveRoot,
                            registry: searchSymbolRegistry,
                            publication: {
                                publicationId: lease.id,
                                collectionName: lease.publication.vector.collectionName,
                                policyHash: lease.publication.policy.policyHash,
                                navigationPublicationId: navigationAddress.publicationId,
                                symbolRegistryManifestHash: searchSymbolRegistryManifestHash,
                            },
                        });
                        if ("resolution" in preparedEvidence) {
                            preparedEntrypointOwnerEvidence = preparedEvidence;
                            const manifestComparison = await this.freshness.compareSourcePathsToFreshnessCheckpoint(
                                effectiveRoot,
                                ["pyproject.toml"],
                                lease,
                            );
                            if (manifestComparison.status === "matches") {
                                entrypointOwnerEvidence = preparedEvidence.resolution;
                            } else {
                                entrypointOwnerEvidence = {
                                    ...preparedEvidence.resolution,
                                    status: "publication_incompatible",
                                    owners: [],
                                    resolvedOwnerCount: 0,
                                    resolutionComplete: false,
                                };
                                await preparedEvidence.release();
                                preparedEntrypointOwnerEvidence = undefined;
                            }
                        } else {
                            entrypointOwnerEvidence = preparedEvidence;
                        }
                    }
                }

                const answerFocus = resolveSearchAnswerFocus(queryPlan, input.flags).focus;
                if (!searchSymbolRegistry && navigationStatus === "valid" && navigationAddress) {
                    const registryState = await this.preparedRead.loadPreparedNavigationManifest(
                        preparedReadState,
                        readinessDebug.operations,
                    );
                    if (registryState?.status === "ok") {
                        searchSymbolRegistry = registryState.registry;
                        searchSymbolRegistryManifestHash = registryState.manifestHash;
                    }
                }
                const vocabularyFilter = this.searchQuerySupport.buildExactRegistrySymbolFilter({
                    scope: input.scope, parsedOperators, requestedSubdirectory,
                });
                const vocabularyTerms = await resolveRepositorySearchTerms({
                    publication: lease, semanticQuery: parsedOperators.semanticQuery, callerTerms: input.alt_terms,
                    enabled: Boolean(resolveSearchFlags(input.flags).repo_vocab) && navigationStatus === 'valid'
                        && allowsRepositoryVocabulary(queryPlan) && Boolean(searchSymbolRegistry)
                        && parsedOperators.must.length === 0 && parsedOperators.exclude.length === 0,
                    accepts: searchSymbolRegistry
                        ? buildRepositoryVocabularyFilter(searchSymbolRegistry, vocabularyFilter)
                        : undefined,
                    lookup: this.environment.lookupRepositoryVocabularyInPublication,
                });
                const behaviorTerms = vocabularyTerms.resolved.termsEmitted.length > 0
                    ? undefined
                    : resolveBehaviorSearchTerms({
                        query: parsedOperators.semanticQuery,
                        callerTerms: input.alt_terms,
                        enabled: Boolean(resolveSearchFlags(input.flags).behavior_alt_terms)
                            && parsedOperators.must.length === 0 && parsedOperators.exclude.length === 0,
                        routeKind: queryPlan.route.kind,
                    });
                const resolvedAltTerms = behaviorTerms ?? vocabularyTerms.resolved;
                const behaviorAltTerms = (behaviorTerms?.termsEmitted.length ?? 0) > 0;
                const repositoryVocabulary = vocabularyTerms.vocabulary;
                const resolvedRerankQuery = resolveSearchRerankQuery({
                    semanticQuery: parsedOperators.semanticQuery,
                    focusedQueryV2: buildSearchRerankQuery({
                        semanticQuery: parsedOperators.semanticQuery,
                        answerFocus,
                        callerTerms: resolveSearchFlags(input.flags).rerank_alt_terms
                            ? resolvedAltTerms.termsEmitted
                            : [],
                    }),
                    projectionIdentity: this.reranker?.getQueryProjectionVersion?.(),
                });
                const rerankerDocumentProjectionIdentity = resolveSearchRerankDocumentProjectionIdentity(
                    this.reranker?.getDocumentProjectionVersion?.(),
                );
                const wantsStructuralContext = rerankerDocumentProjectionIdentity
                    === SEARCH_RERANK_DOCUMENT_POLICY.id;
                const rerankProjectionRequestCache = createSearchRerankProjectionRequestCache(
                    this.verifiedRerankSourceCache,
                );
                const readCachedSourceEvidence: typeof readCurrentSourceEvidence = async (
                    codebaseRoot,
                    relativeFile,
                    options,
                ) => {
                    options?.signal?.throwIfAborted();
                    if (options?.maxBytes !== undefined || options?.onBytesRead !== undefined) {
                        return readCurrentSourceEvidence(codebaseRoot, relativeFile, options);
                    }
                    const loaded = await rerankProjectionRequestCache.readSource(codebaseRoot, relativeFile);
                    options?.signal?.throwIfAborted();
                    return loaded?.evidence;
                };
                const retrievalFilter = searchSymbolRegistry
                    ? buildSearchRetrievalScope({
                        files: searchSymbolRegistry.manifest.files,
                        scope: input.scope,
                        parsedOperators,
                        requestedSubdirectory,
                        matchesPath: (relativePath, patterns) => (
                            this.searchQuerySupport.pathMatchesAnyPattern(relativePath, patterns)
                        ),
                    })
                    : undefined;
                const evalCapture = captureEnabled
                    ? createSearchEvalCaptureRecorder({
                        query: input.query,
                        semanticQuery,
                        rerankQuery: resolvedRerankQuery.query,
                        rerankQueryProjectionIdentity: resolvedRerankQuery.queryProjectionIdentity,
                        queryPlan,
                        debugMode,
                        groupBy: input.groupBy,
                        navigationAuthority,
                        parsedOperators: {
                            lang: parsedOperators.lang,
                            path: parsedOperators.path,
                            must: parsedOperators.must,
                        },
                        hasPathConstraint: parsedOperators.path.length > 0 || requestedSubdirectory != null,
                        flags: input.flags,
                        answerFocus,
                        publicationId: lease.id,
                        effectiveRoot,
                        scope: input.scope,
                        rankingMode: input.rankingMode,
                        resultMode: input.resultMode,
                        limit: input.limit,
                        disclosureLimit: retrievalPolicy.disclosureResultLimit,
                    })
                    : undefined;
                const execution = await runSearchExecution({
                    effectiveRoot,
                    ...(signal ? { signal } : {}),
                    scope: input.scope,
                    rankingMode: input.rankingMode,
                    resultMode: input.resultMode,
                    limit: input.limit,
                    debugMode,
                    semanticQuery,
                    answerFocus,
                    rerankQuery: resolvedRerankQuery.query,
                    rerankQueryProjectionIdentity: resolvedRerankQuery.queryProjectionIdentity,
                    parsedOperators,
                    queryPlan,
                    exactRegistryEligible: exactRegistryFallbackForTrackedLexical,
                    exactRegistryFallbackForTrackedLexical,
                    freshnessMode: freshnessDecision.mode,
                    observedChangedFilesState: initialObservedChangedFilesState,
                    retrievalPolicy,
                    entrypointOwnerEvidence,
                    requestedSubdirectory,
                    dirtyFilesNotFreshened: initialDirtyFilesNotFreshened,
                    retrievalFilter,
                    flags: input.flags,
                    alt_terms: input.alt_terms,
                    resolvedAltTerms,
                    behaviorAltTerms,
                    repositoryVocabulary,
                    ...(input.reservation_policy !== undefined ? { reservation_policy: input.reservation_policy } : {}),
                    ...(evalCapture ? { evalCapture } : {}),
                }, {
                    searchQuerySupport: this.searchQuerySupport,
                    symbolMetadataSearch: async (query = parsedOperators.semanticQuery) => {
                        if (!searchSymbolRegistry || !searchSymbolRegistryManifestHash
                            || freshnessDecision.mode === "served_previous_generation") return [];
                        return retrieveSymbolMetadataBm25Candidates({
                            registry: searchSymbolRegistry,
                            registryManifestHash: searchSymbolRegistryManifestHash,
                            query,
                            codebaseRoot: effectiveRoot,
                            accepts: vocabularyFilter,
                            readSourceEvidence: readCachedSourceEvidence,
                            ...(signal ? { signal } : {}),
                        });
                    },
                    supplementCandidates: async (candidates) => {
                        if (answerFocus !== "implementation" || !searchSymbolRegistry
                            || freshnessDecision.mode === "served_previous_generation") return [];
                        const structuralContext = wantsStructuralContext && searchSymbolRegistryManifestHash
                            ? await (structuralContextLoad ??= this.loadRerankStructuralContext(
                                preparedReadState,
                                searchSymbolRegistryManifestHash,
                                readinessDebug.operations,
                            ))
                            : undefined;
                        const activeIgnoreMatcher = this.searchQuerySupport.buildActiveIgnoreMatcher(effectiveRoot);
                        const suppressedDirtyPaths = initialDirtyFilesNotFreshened
                            ? initialObservedChangedFilesState.files
                            : undefined;
                        const acceptsFile = (relativePath: string, language?: string): boolean => {
                            const normalized = relativePath.replace(/\\/g, "/").replace(/^\/+/, "");
                            if (activeIgnoreMatcher?.(normalized)) return false;
                            if (suppressedDirtyPaths?.has(normalized)) return false;
                            if (!shouldIncludeCategoryInScope(input.scope, classifyPathCategory(normalized))) {
                                return false;
                            }
                            if (!candidateWithinRequestedSubdirectory(normalized, requestedSubdirectory ?? null)) {
                                return false;
                            }
                            if (parsedOperators.lang.length > 0) {
                                const lang = typeof language === "string" ? language.toLowerCase() : "unknown";
                                if (!parsedOperators.lang.includes(lang)) return false;
                            }
                            if (
                                parsedOperators.path.length > 0
                                && !this.searchQuerySupport.pathMatchesAnyPattern(normalized, parsedOperators.path)
                            ) {
                                return false;
                            }
                            if (
                                parsedOperators.excludePath.length > 0
                                && this.searchQuerySupport.pathMatchesAnyPattern(normalized, parsedOperators.excludePath)
                            ) {
                                return false;
                            }
                            return true;
                        };
                        const adjacency = structuralContext?.adjacency;
                        return supplementSearchFileSymbols({
                            candidates,
                            lexicalTerms: queryPlan.lexicalTerms,
                            registry: searchSymbolRegistry,
                            codebaseRoot: effectiveRoot,
                            acceptsFile,
                            readSourceEvidence: readCachedSourceEvidence,
                            ...(signal ? { signal } : {}),
                            ...(adjacency ? {
                                preparedStructuralRelationships: {
                                    outgoingCallsBySourceInstanceId: {
                                        get: ownerId => lookupOutgoingStructuralCalls(adjacency, ownerId),
                                    },
                                },
                            } : {}),
                        });
                    },
                    semanticSearch: (request) => {
                        if (
                            debugMode === 'full'
                            && this.environment.semanticSearchWithCandidateTraceInPublication
                        ) {
                            return this.environment.semanticSearchWithCandidateTraceInPublication(
                                lease,
                                request,
                                SEARCH_CANDIDATE_SURVIVAL_MAX_ENTRIES_PER_STAGE,
                                retrievalPolicy.diagnosticCandidateLimit !== undefined
                                    ? {
                                        captureLexicalFallback: true,
                                        diagnosticCandidateLimit: retrievalPolicy.diagnosticCandidateLimit,
                                        ...(request.lexicalFallbackTerms
                                            ? { lexicalFallbackTerms: request.lexicalFallbackTerms }
                                            : {}),
                                    }
                                    : {},
                            );
                        }
                        if (!this.environment.semanticSearchInPublication) {
                            throw new Error("Publication-bound semantic search is unavailable.");
                        }
                        return this.environment.semanticSearchInPublication(lease, request);
                    },
                    reranker: staleWhileSync ? null : this.reranker,
                    ...(!staleWhileSync && rerankerDocumentProjectionIdentity === SEARCH_RERANK_DOCUMENT_POLICY.id
                        ? {
                            hasAttachedDeclaration: (result) => {
                                if (navigationStatus !== "valid" || !searchSymbolRegistry || typeof result.endLine !== "number") {
                                    return false;
                                }
                                const text = result.content?.trim() ?? "";
                                const match = /^(?:}\s*)?(?:\/\/+|#)\s*([A-Za-z_$][\w$]*)\b/.exec(text);
                                if (!match || !text.split("\n").every((line) => /^\s*(?:}|(?:\/\/|#).*|)\s*$/.test(line))) {
                                    return false;
                                }
                                const nextLine = result.endLine + 1;
                                return searchSymbolRegistry.symbolsByFile.get(result.relativePath)?.some((symbol) => (
                                    (symbol.kind === "function" || symbol.kind === "method")
                                    && symbol.span.startLine === nextLine
                                    && symbol.label.split(/[. ]/).at(-1) === match[1]
                                )) ?? false;
                            },
                            definitionMetadata: (result) => {
                                if (!searchSymbolRegistry || navigationStatus !== "valid") return undefined;
                                const owner = resolveCanonicalOwner(result, searchSymbolRegistry);
                                if (owner?.file === result.relativePath) return owner;
                                // Manifest-backed file fallback remains a file target.
                                if (result.symbolKind !== "file") return undefined;
                                return searchSymbolRegistry.symbolsByFile.get(result.relativePath)
                                    ?.find(symbol => symbol.kind === "file");
                            },
                            buildRerankDocument: async (
                                rerankQuery: string,
                                result: SearchResultLike,
                            ): Promise<SearchRerankProjectionResult> => {
                                const candidateId = searchRerankCandidateId(result);
                                if (navigationStatus !== "valid" || !navigationAddress) {
                                    return {
                                        ok: false,
                                        candidateId,
                                        reason: "navigation_status_invalid",
                                    };
                                }
                                if (!searchSymbolRegistry || !searchSymbolRegistryManifestHash) {
                                    const registryState = await this.preparedRead.loadPreparedNavigationManifest(
                                        preparedReadState,
                                        readinessDebug.operations,
                                    );
                                    if (registryState.status !== "ok") {
                                        return {
                                            ok: false,
                                            candidateId,
                                            reason: "registry_load_failed",
                                        };
                                    }
                                    searchSymbolRegistry = registryState.registry;
                                    searchSymbolRegistryManifestHash = registryState.manifestHash;
                                }
                                const structuralContext = wantsStructuralContext
                                    ? await (structuralContextLoad ??= this.loadRerankStructuralContext(
                                        preparedReadState,
                                        searchSymbolRegistryManifestHash,
                                        readinessDebug.operations,
                                    ))
                                    : undefined;
                                return projectPublicationBoundSearchRerankDocument({
                                    candidateId,
                                    codebaseRoot: effectiveRoot,
                                    semanticQuery: rerankQuery,
                                    maxSourceBytes: this.environment.getReadFileMaxBytes(),
                                    result,
                                    registry: searchSymbolRegistry,
                                    requestCache: rerankProjectionRequestCache,
                                    ...(structuralContext?.adjacency ? {
                                        relationships: lookupOwnerStructuralRelationships(
                                            structuralContext.adjacency,
                                            resolveCanonicalOwner(result, searchSymbolRegistry)?.symbolInstanceId,
                                        ),
                                    } : {}),
                                    ...(structuralContext
                                        ? { structuralContextStatus: structuralContext.status }
                                        : {}),
                                });
                            },
                        }
                        : {}),
                    classifyEmbeddingProviderError,
                    classifyVectorBackendError,
                    measureSearchPhase: (phase, run) => this.measureSearchPhase(phaseTimings, phase, run),
                }, searchDiagnostics);

                if (execution.kind === 'vector_backend_unavailable') {
                    const payload = this.buildVectorBackendSearchPayload(execution.diagnostic, {
                        path: absolutePath,
                        query: input.query,
                        scope: input.scope,
                        groupBy: input.groupBy,
                        resultMode: input.resultMode,
                        limit: input.limit
                    });
                    return {
                        content: [{ type: "text", text: this.hints.stringifyToolJson(payload) }],
                        meta: {
                            searchDiagnostics: {
                                ...searchDiagnostics,
                                error: execution.diagnostic.code
                            }
                        }
                    };
                }

                if (execution.kind === 'embedding_provider_unavailable') {
                    const payload = this.buildEmbeddingProviderSearchPayload(execution.diagnostic, {
                        path: absolutePath,
                        query: input.query,
                        scope: input.scope,
                        groupBy: input.groupBy,
                        resultMode: input.resultMode,
                        limit: input.limit,
                    });
                    return {
                        content: [{ type: "text", text: this.hints.stringifyToolJson(payload) }],
                        isError: !execution.diagnostic.retryable,
                        meta: {
                            searchDiagnostics: {
                                ...searchDiagnostics,
                                error: execution.diagnostic.code,
                            },
                        },
                    };
                }

                if (execution.kind === 'all_semantic_passes_failed') {
                    const payload = this.buildInvalidSearchRequestPayload({
                        path: absolutePath,
                        query: input.query,
                        scope: input.scope,
                        groupBy: input.groupBy,
                        resultMode: input.resultMode,
                        limit: input.limit
                    }, "Search backend failed: all semantic search passes failed. Verify embedding/vector backends are reachable." + SEARCH_SOURCE_RECOVERY, "not_ready", "search_backend_failed");
                    if (debugMode === 'full') {
                        payload.hints = {
                            ...(payload.hints || {}),
                            debugSearch: {
                                semanticPassFailures: execution.semanticPassFailures.map((failure) => ({ ...failure })),
                            },
                        };
                    }
                    return {
                        content: [{ type: "text", text: this.hints.stringifyToolJson(payload) }],
                        isError: true,
                        meta: { searchDiagnostics }
                    };
                }

                if (exactFastPath.warning) {
                    execution.searchWarnings.push(exactFastPath.warning);
                }

                const finalized = await finalizeSearchResults({
                    absolutePath,
                    effectiveRoot,
                    query: input.query,
                    scope: input.scope,
                    groupBy: input.groupBy,
                    resultMode: input.resultMode,
                    limit: input.limit,
                    disclosureLimit: retrievalPolicy.disclosureResultLimit,
                    includeResultIndex: input.includeResultIndex === true,
                    rerankerResultLimit: retrievalPolicy.rerankerResultLimit,
                    debugMode,
                    rankingMode: input.rankingMode,
                    freshnessDecision,
                    freshnessSummary: {
                        ...execution.freshnessSummary,
                        lastSyncAt: typeof freshnessDecision.lastSyncAt === 'string' ? freshnessDecision.lastSyncAt : null,
                    },
                    proofDebugHint,
                    partialIndexSearchWarnings,
                    phaseTimings,
                    readiness: readinessDebug,
                    parsedOperators,
                    queryPlan,
                    answerFocus,
                    maxAttempts,
                    exactRegistryDebug,
                    searchSymbolRegistry,
                    searchSymbolRegistryManifestHash,
                    execution,
                    navigationAuthority,
                    navigationStatus,
                }, {
                    searchQuerySupport: this.searchQuerySupport,
                    measureSearchPhase: (phase, run) => this.measureSearchPhase(phaseTimings, phase, run),
                    loadRegistryManifest: () => this.preparedRead.loadPreparedNavigationManifest(
                        preparedReadState,
                        readinessDebug.operations,
                    ),
                    loadRegistryValidatedRelationshipNavigation: (finalizationInput) => this.readiness.loadRegistryValidatedRelationshipNavigation({
                        ...finalizationInput,
                        preparedRead: preparedReadState,
                        operations: readinessDebug.operations,
                    }),
                    buildRequiresReindexPayload: (codebasePath, detail, searchContext) => this.hints.getToolResponseBuilders().buildRequiresReindexPayload(codebasePath, detail, searchContext) as unknown as SearchResponseEnvelope,
                    buildChangedCodeDebug: (_codebaseRoot, changedFilesState) => this.hints.buildChangedCodeDebug(preparedReadState, changedFilesState),
                    buildGeneratedArtifactsVerificationHint: (codebaseRoot, results) => this.hints.buildGeneratedArtifactsVerificationHint(codebaseRoot, results),
                    getSearchNavigationHelpers: () => this.hints.getSearchNavigationHelpers(),
                    parseIndexedAtMs: (indexedAt?: string) => this.environment.parseIndexedAtMs(indexedAt),
                    resolveSearchOwnerFromRegistry: (result, registry, plan) => this.resolveSearchOwnerFromRegistry(result, registry, plan),
                    now: this.environment.now,
                });
                let envelope = finalized.envelope;
                const initialPageTooLarge = finalized.kind === "page_too_large";
                let barrierChanged = false;
                if (preparedEntrypointOwnerEvidence) {
                    const finalizedEntrypointEvidence = await preparedEntrypointOwnerEvidence.finalize({
                        validatePreparedAuthority: async () => {
                            if (!await this.preparedRead.isPublicationLeaseAdmitted(lease)) {
                                barrierChanged = true;
                                return;
                            }
                            const manifestComparison = await this.freshness.compareSourcePathsToFreshnessCheckpoint(
                                effectiveRoot,
                                ["pyproject.toml"],
                                lease,
                            );
                            barrierChanged = manifestComparison.status !== "matches";
                        },
                    });
                    if (finalizedEntrypointEvidence.status !== "available") {
                        barrierChanged = true;
                    }
                }
                if (barrierChanged) {
                    return undefined;
                }
                const sourceExcerpt = sourceExcerpts && input.hydrateExact !== false
                    && navigationAuthority === "valid" && finalized.kind === "ok"
                    && envelope.resultMode === "grouped" && envelope.status === "ok"
                    ? await perfSpan("search.source_excerpt", () => prepareSearchSourceExcerpt({
                        root: effectiveRoot,
                        result: envelope.resultMode === "grouped" ? envelope.results[0] : undefined,
                        registry: searchSymbolRegistry,
                        terms: [...queryPlan.quotedLiteralPhrases, ...queryPlan.lexicalTerms.map(term => term.value)],
                        isPublishedSource: symbol => this.preparedRead.isPublishedSource?.(lease, symbol.file, symbol.fileHash) === true,
                        validatePreparedAuthority: () => this.preparedRead.isPublicationLeaseAdmitted(lease),
                        signal,
                    }))
                    : undefined;
                let searchRelationshipEvidence: SearchRelationshipEvidenceAttachment | undefined;
                const explicitRelationshipIntent = queryPlan.referenceSeeking
                    || answerFocus === "references"
                    || (queryPlan.testSeeking && queryPlan.exactIdentifierTarget !== undefined);
                if (
                    explicitRelationshipIntent
                    && !staleWhileSync
                    && navigationAuthority === "valid"
                    && finalized.kind === "ok"
                    && envelope.resultMode === "grouped"
                    && envelope.status === "ok"
                    && navigationAddress
                    && searchSymbolRegistry
                    && searchSymbolRegistryManifestHash
                ) {
                    const navStore = this.preparedRead.getNavigationStore?.();
                    const dirtySet = initialDirtyFilesNotFreshened ? initialObservedChangedFilesState.files : undefined;
                    const topResult = envelope.results[0];
                    const topCandidateSym = !referenceTargetRequired && sourceExcerpt && !sourceExcerpt.truncated
                        && topResult?.target.symbolId && topResult.navigation?.graph === "ready"
                        ? searchSymbolRegistry.symbolsByInstanceId.get(topResult.target.symbolId)
                        : undefined;
                    const explicitTargetSym = exactFastPath.referenceTarget
                        ? searchSymbolRegistry.symbolsByInstanceId.get(exactFastPath.referenceTarget.symbolId)
                        : (topCandidateSym && topCandidateSym.file === topResult?.target.file
                            ? topCandidateSym
                            : undefined);
                    if (
                        navStore
                        && explicitTargetSym
                        && isRelationshipEligibleSymbolKind(explicitTargetSym.kind)
                        && this.preparedRead.isPublishedSource?.(lease, explicitTargetSym.file, explicitTargetSym.fileHash) === true
                    ) {
                        const relFilterSymbol = this.searchQuerySupport.buildExactRegistrySymbolFilter({
                            scope: input.scope,
                            parsedOperators,
                            requestedSubdirectory,
                        });
                        searchRelationshipEvidence = await perfSpan("search.relationship_evidence", () => queryExplicitSearchRelationships({
                            codebaseRoot: effectiveRoot,
                            publicationId: navigationAddress.publicationId,
                            navigationRoot: navigationAddress.navigationRoot,
                            registry: searchSymbolRegistry!,
                            registryManifestHash: searchSymbolRegistryManifestHash!,
                            navigationStore: navStore,
                            targetSymbol: explicitTargetSym,
                            direction: queryPlan.referenceDirection ?? (queryPlan.testSeeking && !queryPlan.referenceSeeking ? "callers" : "both"),
                            testSeeking: queryPlan.testSeeking,
                            dirtyFiles: dirtySet,
                            filterSymbol: relFilterSymbol,
                            isPublishedSource: (sym) => this.preparedRead.isPublishedSource?.(lease, sym.file, sym.fileHash) === true,
                            validatePreparedAuthority: () => this.preparedRead.isPublicationLeaseAdmitted(lease),
                        }));
                    }
                }
                signal?.throwIfAborted();
                await this.readiness.touchWatchedCodebaseBestEffort(effectiveRoot);
                signal?.throwIfAborted();
                this.preparedRead.seedPreparedRead(preparedReadState, preservePreparedProofAge);
                if (evalCapture) {
                    try {
                        const resolvedEvalRegistry = (finalized.kind === "ok" ? finalized.evalSearchSymbolRegistry : undefined)
                            ?? searchSymbolRegistry;
                        const manifestHash = (finalized.kind === "ok" ? finalized.evalRegistryManifestHash : undefined)
                            ?? searchSymbolRegistryManifestHash;
                        // An evaluation-only read must not warm the serving store.
                        const isolatedAdjacency = !structuralContextLoad && !staleWhileSync
                            && navigationStatus === "valid" && navigationAddress && manifestHash
                            ? await new JsonNavigationStore({ idleMs: 0 }).getRelationshipAdjacency({
                                ...navigationAddress,
                                normalizedRootPath: preparedReadState.root.path,
                                expectedSymbolRegistryManifestHash: manifestHash,
                            })
                            : undefined;
                        evalCapture.record.structuralGraph = extractStructuralGraphCapture({
                            ownerInstanceIds: collectTargetOwnerInstanceIdsForEval({
                                stage1Scored: evalCapture.record.stage1.postFilterScored,
                                postPolicyScored: execution.scored,
                                resolvedOwnersByCandidateId: evalCapture.record.resolvedOwnersByCandidateId,
                            }),
                            registry: resolvedEvalRegistry,
                            adjacency: (await structuralContextLoad)?.adjacency
                                ?? (isolatedAdjacency?.status === "ok" ? isolatedAdjacency.adjacency : undefined),
                        });
                    } catch (error) {
                        console.error("Search evaluation structural capture failed", error);
                    }
                }
                return () => {
                    if (finalized.kind === "ok" && envelope.resultMode === "grouped") {
                        envelope = attachSearchResultSet(
                            envelope, finalized.resultSet, searchDiagnostics.rerankerUsed, execution.orderAuthority,
                        );
                        const fallbackReferenceTarget = !staleWhileSync && navigationAuthority === "valid"
                            ? exactFastPath.referenceTarget
                            : undefined;
                        if (sourceExcerpt || fallbackReferenceTarget) {
                            envelope = attachSearchEvidence({
                                envelope,
                                ...(sourceExcerpt ? { sourceExcerpt } : {}),
                                referenceSeeking: queryPlan.referenceSeeking || answerFocus === "references",
                                referenceTargetRequired,
                                referenceDirection: queryPlan.referenceDirection,
                                ...(fallbackReferenceTarget ? { referenceTarget: fallbackReferenceTarget } : {}),
                                maxResponseBytes: responseByteLimit,
                            });
                        }
                        if (searchRelationshipEvidence) {
                            envelope = attachSearchRelationshipEvidence({
                                envelope,
                                attachment: searchRelationshipEvidence,
                                maxResponseBytes: responseByteLimit,
                            });
                        }
                    }
                    const responseText = this.hints.stringifyToolJson(envelope);
                    if (evalCapture) {
                        try {
                            const dir = resolveEvalCaptureDir();
                            if (dir) writeSearchEvalCaptureFile(dir, evalCapture.record);
                        } catch (error) {
                            console.error("Search evaluation capture failed", error);
                        }
                    }
                    return {
                        content: [{ type: "text", text: responseText }],
                        ...(initialPageTooLarge ? { isError: true } : {}),
                        meta: { searchDiagnostics }
                    };
                };
            }, { signal });
            signal?.throwIfAborted();
            if (outcome.status === 'stale' || outcome.result === undefined) {
                if (sourceDriftRetryCount === 0) {
                    return undefined;
                }
                const payload = this.hints.getToolResponseBuilders().buildSourceStateUnverifiedSearchPayload(
                    effectiveRoot,
                    {
                        path: absolutePath,
                        query: input.query,
                        scope: input.scope,
                        groupBy: input.groupBy,
                        resultMode: input.resultMode,
                        limit: input.limit,
                    },
                    "Source changed again while Satori was preparing this response.",
                    "source_changed_during_request",
                    {
                        debugMode,
                        freshnessDecision,
                        readiness: readinessDebug,
                    },
                );
                return {
                    content: [{ type: "text", text: this.hints.stringifyToolJson(payload) }],
                    meta: { searchDiagnostics },
                };
            }
            // The caller commits only after the session and source evidence release.
            return outcome.result;
        } catch (error) {
            if (signal?.aborted) {
                throw error;
            }
            const vectorBackendDiagnostic = classifyVectorBackendError(error);
            if (vectorBackendDiagnostic) {
                const payload = this.buildVectorBackendSearchPayload(vectorBackendDiagnostic, {
                    path: absolutePathOrRaw(input.path),
                    query: input.query,
                    scope: input.scope,
                    groupBy: input.groupBy,
                    resultMode: input.resultMode,
                    limit: input.limit
                });
                return {
                    content: [{ type: "text", text: this.hints.stringifyToolJson(payload) }],
                    meta: {
                        searchDiagnostics: {
                            tool: 'search_codebase',
                            error: vectorBackendDiagnostic.code
                        }
                    }
                };
            }
            const errorMessage = typeof error === 'string' ? error : (error instanceof Error ? error.message : String(error));

            const payload = this.buildInvalidSearchRequestPayload({
                path: typeof input.path === 'string' ? absolutePathOrRaw(input.path) : '',
                query: typeof input.query === 'string' ? input.query : '',
                scope: input.scope,
                groupBy: input.groupBy,
                resultMode: input.resultMode,
                limit: input.limit
            }, `Unexpected search_codebase failure: ${errorMessage}`, 'not_ready');
            return {
                content: [{ type: "text", text: this.hints.stringifyToolJson(payload) }],
                isError: true
            };
        } finally {
            await preparedEntrypointOwnerEvidence?.release();
        }
    }

    public async continueOwned(
        args: ToolArgs,
        routedLookup?: SearchContinuationLookup,
        signal?: AbortSignal,
        workspacePolicy?: SessionWorkspacePolicy,
    ): Promise<{
        content: Array<{ type: "text"; text: string }>;
        isError?: boolean;
    }> {
        signal?.throwIfAborted();
        const handle = typeof args.handle === "string" ? args.handle.trim() : "";
        const expectedOffset = typeof args.expectedOffset === "number"
            ? args.expectedOffset
            : Number(args.expectedOffset);
        const requestedLimit = typeof args.limit === "number" ? args.limit : Number(args.limit);
        const fail = (code: string, message: string) => ({
            content: [{
                type: "text" as const,
                text: this.hints.stringifyToolJson({ status: "not_ready", code, message }),
            }],
            isError: true,
        });
        if (!/^[a-f0-9]{48}$/.test(handle)) {
            return fail("SEARCH_RESULT_SET_HANDLE_INVALID", "Search continuation handle is invalid.");
        }
        if (
            !Number.isSafeInteger(expectedOffset)
            || expectedOffset < 0
            || expectedOffset > this.environment.getCapabilities().getMaxFrozenSearchResults()
        ) {
            return fail(
                "SEARCH_RESULT_SET_OFFSET_INVALID",
                `Search continuation expectedOffset must be an integer from 0 to ${this.environment.getCapabilities().getMaxFrozenSearchResults()}.`,
            );
        }
        if (
            args.limit !== undefined
            && (!Number.isSafeInteger(requestedLimit)
                || requestedLimit <= 0
                || requestedLimit > this.environment.getCapabilities().getMaxSearchPageSize())
        ) {
            return fail(
                "SEARCH_RESULT_SET_LIMIT_INVALID",
                `Search continuation limit must be an integer from 1 to ${this.environment.getCapabilities().getMaxSearchPageSize()}.`,
            );
        }

        const nowMs = this.environment.now();
        const lookup = routedLookup ?? this.continuationCoordinator.lookupForInspection(handle, nowMs);
        if (lookup.status === "expired") {
            return fail("SEARCH_RESULT_SET_EXPIRED", "Search continuation handle has expired." + RESTART_SEARCH);
        }
        if (lookup.status === "not_found") {
            return fail("SEARCH_RESULT_SET_NOT_FOUND", "Search continuation handle is unavailable for this session." + RESTART_SEARCH);
        }
        if (lookup.status === "owner_unavailable") {
            return fail("SEARCH_RESULT_SET_STALE", "Search continuation runtime is no longer available." + RESTART_SEARCH);
        }
        if (lookup.owner !== this) {
            return lookup.owner.continueOwned(args, lookup, signal, workspacePolicy);
        }

        const entry = lookup.entry;
        if (workspacePolicy) {
            const authorizedScope = entry.authorizedScopePath
                || entry.canonicalRoot
                || entry.publication.publication.canonicalRoot;
            try {
                workspacePolicy.authorizePath(authorizedScope);
            } catch (error) {
                if (error instanceof WorkspaceAuthorizationError) {
                    this.continuationCoordinator.remove(handle);
                    return {
                        content: [{
                            type: "text" as const,
                            text: this.hints.stringifyToolJson({
                                status: "error",
                                reason: error.code.toLowerCase(),
                                code: error.code,
                                path: authorizedScope,
                                message: error.message,
                            }),
                        }],
                        isError: true,
                    };
                }
                throw error;
            }
        }
        let bindingValid: boolean;
        try {
            const rerankerIdentity = resolveSearchRerankerBindingIdentity(
                this.reranker,
                entry.rankedSetBinding.rerankerIdentity.kind === "provider",
            );
            const rerankerProjectionIdentity = resolveSearchRerankerProjectionIdentity(
                this.reranker,
                entry.rankedSetBinding.rerankerIdentity.kind === "provider",
            );
            const rerankerRequestIdentity = resolveSearchRerankRequestIdOrNone(
                this.reranker,
                entry.rankedSetBinding.rerankerIdentity.kind === "provider",
            );
            bindingValid = entry.baseEnvelope.rankedSetDigest
                === entry.rankedSetBinding.rankedSetDigest
                && verifySearchRankedSetBinding(
                    entry.rankedSetBinding,
                    buildFrozenSearchRankedSetBindingInput({
                        publication: entry.publication,
                        queryPolicyDigest: entry.queryPolicyDigest,
                        rerankerIdentity,
                        rerankerProjectionIdentity,
                        rerankerRequestIdentity,
                        rankingPolicyIdentity: resolveSearchRankingPolicyIdentity({
                            orderAuthority: entry.rankedSetBinding.rankingPolicyIdentity === SEARCH_DEFINITION_DISCOVERY_ORDER_POLICY_ID
                                ? "definition_fusion_order"
                                : entry.rankedSetBinding.rerankerIdentity.kind === "provider"
                                    ? "reranker_order"
                                    : "retrieval_order",
                        }),
                        orderedResults: entry.orderedResults,
                        recommendedActions: entry.recommendedActions,
                    }),
                );
        } catch {
            bindingValid = false;
        }
        if (!bindingValid) {
            this.continuationCoordinator.remove(handle);
            return fail(
                "SEARCH_RESULT_SET_STALE",
                "Search result-set identity changed." + RESTART_SEARCH,
            );
        }
        signal?.throwIfAborted();
        const admitted = await this.preparedRead.isPublicationAdmitted(entry.publication);
        signal?.throwIfAborted();
        if (!admitted) {
            this.continuationCoordinator.remove(handle);
            return fail("SEARCH_RESULT_SET_STALE", "Search Publication is no longer admitted by current selection controls." + RESTART_SEARCH);
        }

        await bindNavigationRevision(entry.publication, entry.revision);
        const pageSize = Number.isFinite(requestedLimit)
            ? requestedLimit
            : entry.pageSize;
        if (lookup.nextOffset !== expectedOffset) {
            if (
                lookup.lastPage?.expectedOffset === expectedOffset
                && lookup.lastPage.pageSize === pageSize
            ) {
                return { content: [{ type: "text", text: lookup.lastPage.responseText }] };
            }
            return fail(
                "SEARCH_RESULT_SET_CONFLICT",
                "Search continuation offset or page size does not match the current cursor. Retry the exact prior request or use the latest continuation response.",
            );
        }
        const remainingResults = entry.orderedResults.slice(lookup.nextOffset);
        if (remainingResults.length === 0) {
            return fail(
                "SEARCH_RESULT_SET_CONSUMED",
                "Search continuation is complete. Reuse the prior expectedOffset only to retry its page, or run search_codebase again.",
            );
        }

        const projection = projectGroupedDisclosure({
            orderedResults: remainingResults,
            callerLimit: remainingResults.length,
            disclosureLimit: pageSize,
            maxResponseBytes: entry.responseByteLimit,
            includeSummary: true,
            buildEnvelope: (results, disclosure) => {
                const resultCounts = entry.baseEnvelope.resultCounts
                    ? {
                        ...entry.baseEnvelope.resultCounts,
                        returnedGroupCount: results.length,
                        remainingGroupCount: Math.max(
                            0,
                            entry.baseEnvelope.resultCounts.effectiveFrozenTotal
                                - lookup.nextOffset
                                - results.length,
                        ),
                    }
                    : undefined;
                const recommendedNextAction = entry.recommendedActions[lookup.nextOffset] ?? null;
                const noiseMitigationHint = this.searchQuerySupport.buildNoiseMitigationHint(
                    entry.canonicalRoot,
                    results.map((result) => result.target.file),
                    entry.baseEnvelope.scope,
                    this.searchQuerySupport.parseSearchOperators(entry.baseEnvelope.query),
                );
                const generatedArtifactsHint = this.hints.buildGeneratedArtifactsVerificationHint(
                    entry.canonicalRoot,
                    results.map((result) => ({
                        file: result.target.file,
                        span: result.target.span,
                    })),
                );
                const pageHints: SearchResponseHints = {
                    ...(entry.baseEnvelope.hints ?? {}),
                    ...(noiseMitigationHint ? { noiseMitigation: noiseMitigationHint } : {}),
                    ...(generatedArtifactsHint
                        ? {
                            verification: {
                                ...(entry.baseEnvelope.hints?.verification ?? {}),
                                generatedArtifacts: generatedArtifactsHint,
                            },
                        }
                        : {}),
                };
                const envelope: SearchGroupedResponseEnvelope = {
                    ...entry.baseEnvelope,
                    ...(resultCounts ? { resultCounts } : {}),
                    ...(Object.keys(pageHints).length > 0 ? { hints: pageHints } : {}),
                    ...(recommendedNextAction ? { recommendedNextAction } : {}),
                    ...(disclosure ? { disclosure } : {}),
                    results: [...results],
                };
                if (resultCounts) return paginateSearchEnvelope(envelope, resultCounts, handle);
                const remaining = remainingResults.length - results.length;
                return remaining > 0
                    ? { ...envelope, continuation: buildSearchContinuation(handle, lookup.nextOffset + results.length, remaining) }
                    : envelope;
            },
        });
        if (projection.status === "page_too_large") {
            return fail("SEARCH_RESULT_SET_PAGE_TOO_LARGE", "The next search result cannot fit within the response byte budget. Use read_file on an earlier target or run a narrower search.");
        }
        signal?.throwIfAborted();
        const stillAdmitted = await this.preparedRead.isPublicationAdmitted(entry.publication);
        signal?.throwIfAborted();
        if (!stillAdmitted) {
            this.continuationCoordinator.remove(handle);
            return fail(
                "SEARCH_RESULT_SET_STALE",
                "Search Publication selection controls changed while the continuation page was being projected." + RESTART_SEARCH,
            );
        }
        const nextOffset = lookup.nextOffset + projection.results.length;
        const responseText = this.hints.stringifyToolJson(projection.envelope);
        const advanced = this.continuationCoordinator.advance({
            handle,
            expectedOffset: lookup.nextOffset,
            nextOffset,
            nowMs: this.environment.now(),
            replay: {
                expectedOffset,
                pageSize,
                responseText,
            },
        });
        if (advanced !== "advanced") {
            if (advanced === "conflict") {
                const concurrent = this.continuationCoordinator.lookupForInspection(handle, this.environment.now());
                if (
                    concurrent.status === "hit"
                    && concurrent.lastPage?.expectedOffset === expectedOffset
                    && concurrent.lastPage.pageSize === pageSize
                ) {
                    return {
                        content: [{ type: "text", text: concurrent.lastPage.responseText }],
                    };
                }
            }
            return fail(
                advanced === "conflict"
                    ? "SEARCH_RESULT_SET_CONFLICT"
                    : advanced === "too_large"
                        ? "SEARCH_RESULT_SET_PAGE_TOO_LARGE"
                        : "SEARCH_RESULT_SET_STALE",
                advanced === "too_large"
                    ? "The continuation page plus its retry receipt exceeds the result-set cache byte budget. Run a narrower search."
                    : "Search continuation was consumed or expired concurrently. Retry the exact prior request, use the latest continuation response, or run search_codebase again.",
            );
        }
        return {
            content: [{ type: "text", text: responseText }],
        };
    }
}
