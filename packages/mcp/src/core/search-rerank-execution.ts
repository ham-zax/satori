import type {
    RerankResult,
} from "@satori-code/core";
import {
    RerankerRequestError,
    type RerankerFailureKind,
} from "@satori-code/core";
import {
    SEARCH_RERANK_DOC_MAX_CHARS,
    SEARCH_RERANK_DOC_MAX_LINES,
    SEARCH_RERANK_INPUT_MAX_UTF8_BYTES,
} from "./search-constants.js";
import type {
    SearchCandidateSurvivalDebug,
    SearchCandidateSurvivalOccurrence,
    SearchRerankProjectionSummary,
    SearchRerankerOperationalReason,
} from "./search-types.js";
import { allowsDefinitionDiscovery, fuseDefinitionDiscovery, rerankerOrderNeedsDefinitionFusion } from "./search-definition-discovery.js";
import type { SearchOrderAuthority } from "./search-result-set-identity.js";
import {
    appendSearchCandidateRemoval,
    appendSearchCandidateStage,
    searchCandidateIdentity,
} from "./search-candidate-survival.js";
import { WARNING_CODES, type WarningCode } from "./warnings.js";
import {
    demoteBodylessSignatureCandidates,
    partitionImplementationCandidates,
    preferImplementationCandidates,
    promoteCoveringEnclosingOwner,
} from "./search-ranking-policy.js";
import type { SearchQueryPlan, SearchResultLike } from "./search-lexical-scoring.js";
import { splitIdentifierComponents } from "./search-symbol-metadata-bm25.js";
import {
    selectDenseReservedCandidates,
    selectRerankCandidates,
    selectRerankInputWithinUtf8Budget,
    shouldCallRerankerForProjectedCandidateCount,
    type RerankBudgetReason,
} from "./search-rerank-policy.js";
import {
    ADAPTIVE_RERANK_DEFAULT_DOCUMENT_BUDGET,
    blendValidatedRerankItems,
    decideAdaptiveTier0Skip,
    isAdaptiveLocalLateOnEligible,
    selectAdaptiveRerankDocumentBudget,
} from "./search-adaptive-rerank-policy.js";
import {
    applyNativeRerankToSelectedSlots,
    validateNativeRerankResults,
} from "./search-native-rerank.js";
import { resolveRerankBoundary, type RerankBoundaryDecision } from "./search-rerank-boundary.js";
import { extractIdentifierFromSymbolLabel } from "./search-response-helpers.js";
import type {
    SearchRerankProjectionFailureReason,
    SearchRerankProjectionResult,
    SearchRerankStructuralContextStatus,
} from "./search-rerank-projection-result.js";
import { resolveSearchFlags } from "./search-flags.js";
import { resolveSearchAltTerms } from "./search-expansion-terms.js";
import {
    resolveEvalOwnerId,
    serializeEvalCandidateList,
    captureEvalDefinitionInputs,
    sha256Hex,
    summarizeEvalPolicyOrder,
    type EvalCapturePostPolicy,
    type EvalCaptureRerankSink,
} from "./search-eval-capture.js";
import type {
    SearchCandidate,
    SearchDiagnostics,
    SearchExecutionHost,
    SearchExecutionInput,
} from "./search-execution.js";
import { resolveRerankFamilyKey } from "./search-rerank-policy.js";

export type RerankPhaseResult = {
    rerankerAttempted: boolean;
    rerankerApplied: boolean;
    orderAuthority: SearchOrderAuthority;
    skippedByExactPin: boolean;
    rerankerFailurePhase?: 'document_projection' | 'api_call' | 'parse_results';
    rerankerOperationalReason?: SearchRerankerOperationalReason;
    rerankerCandidatesIn: number;
    rerankerCandidatesReranked: number;
    rerankerFamilyCount: number;
    rerankerSupplementalCandidates: number;
    rerankerCandidatePoolCount: number;
    rerankerCandidateBudget: number;
    rerankerBudgetReason?: RerankBudgetReason;
    rerankerByteBudgetOmittedCandidates: number;
    warnings: string[];
    projection?: SearchRerankProjectionSummary;
    rerankerFailureKind?: RerankerFailureKind;
};

type RerankFailurePhase = 'document_projection' | 'api_call' | 'parse_results';

export type RerankInputStats = {
    rerankerFamilyCount: number;
    rerankerSupplementalCandidates: number;
    rerankerCandidatePoolCount: number;
    rerankerCandidateBudget: number;
    rerankerBudgetReason: RerankBudgetReason | undefined;
};

export type BuildRerankInputResult = RerankInputStats & {
    rerankerByteBudgetOmittedCandidates: number;
    warnings: WarningCode[];
    projection: SearchRerankProjectionSummary | undefined;
    /** Null when fewer than two safe documents remain: keep retrieval order. */
    ready: {
        rerankSlice: SearchCandidate[];
        rerankDocuments: string[];
        byteBudgetOmittedCandidates: SearchCandidate[];
        byteSelectionInputBytes: number;
        /** Size of the full selected window before omitting unconditionally-demoted supporting candidates. */
        selectedWindowSize: number;
        rerankInputMetadata: ReadonlyMap<
            string,
            NonNullable<SearchCandidateSurvivalOccurrence["rerankInput"]>
        > | undefined;
    } | null;
};

// Internal control flow: carries the failure phase plus whatever stats,
// warnings and projection the phase had recorded to the orchestrator catch,
// which counts the failure exactly once.
export class RerankPhaseFailure extends Error {
    readonly phase: RerankFailurePhase | undefined;
    readonly operationalReason?: SearchRerankerOperationalReason;
    stats?: RerankInputStats;
    byteBudgetOmittedCandidates?: number;
    warnings?: WarningCode[];
    projection?: SearchRerankProjectionSummary;
    constructor(
        phase: RerankFailurePhase | undefined,
        message: string,
        options?: {
            cause?: unknown;
            operationalReason?: SearchRerankerOperationalReason;
            stats?: RerankInputStats;
            byteBudgetOmittedCandidates?: number;
            warnings?: WarningCode[];
            projection?: SearchRerankProjectionSummary;
        },
    ) {
        super(message, options ? { cause: options.cause } : undefined);
        this.phase = phase;
        this.operationalReason = options?.operationalReason;
        this.stats = options?.stats;
        this.byteBudgetOmittedCandidates = options?.byteBudgetOmittedCandidates;
        this.warnings = options?.warnings;
        this.projection = options?.projection;
    }
}

const LATEON_OPERATIONAL_REASONS = new Set<SearchRerankerOperationalReason>([
    "lateon_not_ready",
    "lateon_execution_timeout",
    "lateon_cancelled",
    "lateon_invalid_output",
    "lateon_worker_failure",
]);

function resolveLateOnOperationalReason(error: unknown): SearchRerankerOperationalReason | undefined {
    if (!error || typeof error !== "object" || !("reason" in error)) return undefined;
    const reason = (error as { reason?: unknown }).reason;
    return typeof reason === "string"
        && LATEON_OPERATIONAL_REASONS.has(reason as SearchRerankerOperationalReason)
        ? reason as SearchRerankerOperationalReason
        : undefined;
}

export function assignAuthoritativeRanks(candidates: SearchCandidate[]): void {
    for (let index = 0; index < candidates.length; index += 1) {
        candidates[index]!.authoritativeRank = index + 1;
    }
}

/**
 * Plain rerank document for providers that do not receive the publication-bound
 * canonical projection (native rerankers). This is an unversioned provider
 * document, not a document projection: no projection policy or identity
 * attaches to it.
 */
function buildNativeProviderRerankDocument(result: SearchResultLike): string {
    const relativePath = typeof result?.relativePath === "string"
        ? result.relativePath
        : "";
    const language = typeof result?.language === "string"
        ? result.language
        : "unknown";
    const symbolLabel = typeof result?.symbolLabel === "string"
        ? result.symbolLabel
        : "";
    const content = typeof result?.content === "string" ? result.content : "";
    const contentLines = content.split(/\r?\n/).slice(0, SEARCH_RERANK_DOC_MAX_LINES);
    let normalizedContent = contentLines.join("\n");
    if (normalizedContent.length > SEARCH_RERANK_DOC_MAX_CHARS) {
        normalizedContent = normalizedContent.slice(0, SEARCH_RERANK_DOC_MAX_CHARS);
    }
    return `${relativePath}\n${language}\n${symbolLabel}\n${normalizedContent}`;
}

export async function buildRerankInput(args: {
    input: SearchExecutionInput;
    host: SearchExecutionHost;
    scored: SearchCandidate[];
    rerankBoundary: RerankBoundaryDecision;
    candidateSurvival?: SearchCandidateSurvivalDebug;
    adaptiveMaxDocuments?: number;
    evalCaptureSink?: EvalCaptureRerankSink;
}): Promise<BuildRerankInputResult> {
    const { input, host, scored, rerankBoundary, candidateSurvival, adaptiveMaxDocuments, evalCaptureSink } = args;
    const rerankInputCandidates = rerankBoundary.kind === "rerank"
        ? scored.slice(rerankBoundary.startIndex)
        : [];
    const providerMaxDocuments = host.reranker?.getMaxDocuments?.();
    const effectiveMaxDocuments = (
        typeof adaptiveMaxDocuments === "number"
        && Number.isSafeInteger(adaptiveMaxDocuments)
        && adaptiveMaxDocuments > 0
    )
        ? (typeof providerMaxDocuments === "number" && providerMaxDocuments > 0
            ? Math.min(providerMaxDocuments, adaptiveMaxDocuments)
            : adaptiveMaxDocuments)
        : providerMaxDocuments;
    const denseReserved = adaptiveMaxDocuments === undefined
        ? []
        : selectDenseReservedCandidates(rerankInputCandidates);
    const fileSymbolPreferred = rerankInputCandidates.filter((candidate) => (
        candidate.retrievalPasses.includes("file_symbols")
    ));
    const selection = selectRerankCandidates({
        candidates: rerankInputCandidates,
        preferredCandidates: [...fileSymbolPreferred, ...denseReserved],
        providerMaximumDocuments: effectiveMaxDocuments,
    });
    const executionFlags = resolveSearchFlags(input.flags, {
        rerankBlend: rerankerIdentity(host)?.provider === "lateon",
    });
    const hasPathConstraint = input.parsedOperators.path.length > 0
        || input.requestedSubdirectory != null;
    // Partition AFTER selectRerankCandidates so the candidate pool never pulls
    // deeper low-relevance candidates beyond the provider window. When
    // implementation role preference applies and enough production/adapter
    // candidates exist to fill the top-K window, skip projecting and reranking
    // supporting/test chunks that post-rerank role ordering would
    // unconditionally place below every production candidate.
    const implPartition = partitionImplementationCandidates({
        candidates: selection.selected,
        relativePath: (candidate) => candidate.result.relativePath,
        symbolKind: (candidate) => candidate.result.symbolKind,
        answerFocus: input.answerFocus,
        queryPlan: input.queryPlan,
        hasPathConstraint,
        neutralPrefersImplementation: executionFlags.neutral_owner_preference === true,
    });
    const productionInWindow = [...implPartition.implementations, ...implPartition.adapters];
    const minimumProductionToOmitSupporting = Math.max(input.limit, 8);
    const selectedWindowSize = selection.selected.length;
    const omittedSupporting = implPartition.applies && productionInWindow.length >= minimumProductionToOmitSupporting
        ? implPartition.supporting
        : [];
    const providerBoundedSelection = omittedSupporting.length > 0 ? productionInWindow : selection.selected;
    const stats: RerankInputStats = {
        rerankerFamilyCount: selection.familyCount,
        rerankerSupplementalCandidates: selection.supplementalCandidateCount,
        rerankerCandidatePoolCount: selection.candidatePoolCount,
        rerankerCandidateBudget: selection.budget,
        rerankerBudgetReason: selection.budgetReason,
    };
    const warnings: WarningCode[] = [];
    let projection: SearchRerankProjectionSummary | undefined;
    let rerankerByteBudgetOmittedCandidates = 0;
    try {
        let rerankSlice: SearchCandidate[];
        let rerankDocuments: string[];
        let byteBudgetOmittedCandidatesList: SearchCandidate[];
        let byteSelectionInputBytes = 0;
        let rerankInputMetadataMap: ReadonlyMap<
            string,
            NonNullable<SearchCandidateSurvivalOccurrence["rerankInput"]>
        > | undefined;
        if (host.buildRerankDocument) {
            const buildProjection = host.buildRerankDocument;
            const failureCounts: Partial<Record<SearchRerankProjectionFailureReason, number>> = {};
            let firstFailure: SearchRerankProjectionSummary["firstFailure"];
            const structuralContextStatuses = new Set<SearchRerankStructuralContextStatus>();
            const failedCandidateIds: string[] = [];
            type ProjectableRow = {
                candidate: SearchCandidate;
                projection: Extract<SearchRerankProjectionResult, { ok: true }>;
            };
            const project = async (candidates: readonly SearchCandidate[]): Promise<ProjectableRow[]> => {
                const rows = await Promise.all(candidates.map(async (candidate) => ({
                    candidate,
                    projection: await buildProjection(input.semanticQuery, candidate.result),
                })));
                const projectable: ProjectableRow[] = [];
                for (const row of rows) {
                    if (row.projection.ok && typeof row.projection.document === "string" && row.projection.document.length > 0) {
                        projectable.push({ candidate: row.candidate, projection: row.projection });
                        if (row.projection.structuralContextStatus !== undefined) {
                            structuralContextStatuses.add(row.projection.structuralContextStatus);
                        }
                        continue;
                    }
                    const reason = row.projection.ok ? "projection_contract_failed" : row.projection.reason;
                    const candidateId = row.projection.ok
                        ? searchCandidateIdentity(row.candidate.result).candidateId
                        : row.projection.candidateId;
                    failureCounts[reason] = (failureCounts[reason] ?? 0) + 1;
                    failedCandidateIds.push(candidateId);
                    firstFailure ??= { candidateId, reason };
                }
                return projectable;
            };
            const selectWithinBudget = (rows: readonly ProjectableRow[]) => selectRerankInputWithinUtf8Budget({
                candidates: rows,
                documents: rows.map((row) => row.projection.document),
                maxInputBytes: SEARCH_RERANK_INPUT_MAX_UTF8_BYTES,
            });
            const projectableRows = await project(providerBoundedSelection);
            let requestedCandidates = providerBoundedSelection.length;
            let byteSelection = selectWithinBudget(projectableRows);
            if (omittedSupporting.length > 0 && !shouldCallRerankerForProjectedCandidateCount(byteSelection.candidates.length)) {
                input.signal?.throwIfAborted();
                const supportingRows = await project(omittedSupporting);
                requestedCandidates += omittedSupporting.length;
                // The admitted production prefix still leads. Give supporting
                // rows a chance before the production row that exhausted the budget.
                projectableRows.splice(byteSelection.candidates.length, 0, ...supportingRows);
                byteSelection = selectWithinBudget(projectableRows);
            }
            if (candidateSurvival) {
                for (const failedCandidateId of failedCandidateIds) {
                    appendSearchCandidateRemoval(candidateSurvival, {
                        candidateId: failedCandidateId,
                        afterStage: "mcp_ranked",
                        reason: "reranker_document_projection_failed",
                    });
                }
            }
            const structuralContextStatus: SearchRerankStructuralContextStatus | undefined
                = structuralContextStatuses.has("incompatible")
                    ? "incompatible"
                    : structuralContextStatuses.has("unavailable")
                        ? "unavailable"
                        : structuralContextStatuses.has("available")
                            ? "available"
                            : undefined;
            projection = {
                requestedCandidates,
                projectedCandidates: projectableRows.length,
                skippedCandidates: failedCandidateIds.length,
                failureCounts,
                ...(firstFailure ? { firstFailure } : {}),
                ...(structuralContextStatus ? { structuralContextStatus } : {}),
            };
            if (structuralContextStatus === "incompatible") {
                warnings.push(WARNING_CODES.RERANKER_CONTEXT_DEGRADED);
            }
            rerankerByteBudgetOmittedCandidates = byteSelection.omittedCandidateCount;
            if (!shouldCallRerankerForProjectedCandidateCount(byteSelection.candidates.length)) {
                if (evalCaptureSink?.onWindowAndPackets) {
                    evalCaptureSink.onWindowAndPackets({
                        selectionSelected: selection.selected.map((candidate) => ({
                            candidateId: searchCandidateIdentity(candidate.result).candidateId,
                            ownerId: resolveEvalOwnerId(candidate.result),
                        })),
                        omittedSupporting: omittedSupporting.map((candidate) => ({
                            candidateId: searchCandidateIdentity(candidate.result).candidateId,
                            ownerId: resolveEvalOwnerId(candidate.result),
                        })),
                        providerBoundedSelection: providerBoundedSelection.map((candidate) => ({
                            candidateId: searchCandidateIdentity(candidate.result).candidateId,
                            ownerId: resolveEvalOwnerId(candidate.result),
                            familyKey: resolveRerankFamilyKey(candidate),
                        })),
                        rerankSlice: [],
                        byteBudgetOmissions: projectableRows.slice(byteSelection.candidates.length).map((row) => ({
                            candidateId: searchCandidateIdentity(row.candidate.result).candidateId,
                            ownerId: resolveEvalOwnerId(row.candidate.result),
                            utf8Bytes: row.projection.utf8Bytes,
                            reason: "byte_budget",
                        })),
                        packets: [],
                        enrichedScoredSnapshots: serializeEvalCandidateList(scored),
                    });
                }
                // Fewer than two safe documents remain: skip the provider
                // and preserve retrieval order without counting a
                // provider failure.
                warnings.push(WARNING_CODES.RERANKER_SKIPPED_INPUT);
                if (candidateSurvival) {
                    for (const [index, row] of projectableRows.entries()) {
                        appendSearchCandidateRemoval(candidateSurvival, {
                            candidateId: searchCandidateIdentity(row.candidate.result).candidateId,
                            afterStage: "mcp_ranked",
                            reason: index < byteSelection.candidates.length
                                ? "reranker_input_insufficient"
                                : "reranker_input_byte_budget",
                        });
                    }
                }
                return { ...stats, rerankerByteBudgetOmittedCandidates, warnings, projection, ready: null };
            }
            if (failedCandidateIds.length > 0) {
                warnings.push(WARNING_CODES.RERANKER_INPUT_DEGRADED);
            }
            rerankSlice = byteSelection.candidates.map((row) => row.candidate);
            rerankDocuments = [...byteSelection.documents];
            byteBudgetOmittedCandidatesList = projectableRows.slice(rerankSlice.length).map((row) => row.candidate);
            byteSelectionInputBytes = byteSelection.inputBytes;
            if (evalCaptureSink?.onWindowAndPackets) {
                evalCaptureSink.onWindowAndPackets({
                    selectionSelected: selection.selected.map((candidate) => ({
                        candidateId: searchCandidateIdentity(candidate.result).candidateId,
                        ownerId: resolveEvalOwnerId(candidate.result),
                    })),
                    omittedSupporting: omittedSupporting.map((candidate) => ({
                        candidateId: searchCandidateIdentity(candidate.result).candidateId,
                        ownerId: resolveEvalOwnerId(candidate.result),
                    })),
                    providerBoundedSelection: providerBoundedSelection.map((candidate) => ({
                        candidateId: searchCandidateIdentity(candidate.result).candidateId,
                        ownerId: resolveEvalOwnerId(candidate.result),
                        familyKey: resolveRerankFamilyKey(candidate),
                    })),
                    rerankSlice: rerankSlice.map((candidate, index) => ({
                        candidateId: searchCandidateIdentity(candidate.result).candidateId,
                        ownerId: resolveEvalOwnerId(candidate.result),
                        sliceRank: index + 1,
                        relativePath: candidate.result.relativePath,
                        ...(candidate.result.symbolLabel ? { symbolLabel: candidate.result.symbolLabel } : {}),
                        ...(candidate.result.symbolKind ? { symbolKind: candidate.result.symbolKind } : {}),
                        ...(typeof candidate.result.startLine === "number"
                            ? { startLine: candidate.result.startLine }
                            : {}),
                        ...(typeof candidate.result.endLine === "number"
                            ? { endLine: candidate.result.endLine }
                            : {}),
                    })),
                    byteBudgetOmissions: projectableRows.slice(byteSelection.candidates.length).map((row) => ({
                        candidateId: searchCandidateIdentity(row.candidate.result).candidateId,
                        ownerId: resolveEvalOwnerId(row.candidate.result),
                        utf8Bytes: row.projection.utf8Bytes,
                        reason: "byte_budget",
                    })),
                    packets: byteSelection.candidates.map((row) => ({
                        candidateId: searchCandidateIdentity(row.candidate.result).candidateId,
                        ownerId: resolveEvalOwnerId(row.candidate.result),
                        relativePath: row.candidate.result.relativePath,
                        ...(row.candidate.result.symbolLabel
                            ? { symbolLabel: row.candidate.result.symbolLabel }
                            : {}),
                        ...(row.candidate.result.symbolKind
                            ? { symbolKind: row.candidate.result.symbolKind }
                            : {}),
                        ...(typeof row.candidate.result.startLine === "number"
                            ? { startLine: row.candidate.result.startLine }
                            : {}),
                        ...(typeof row.candidate.result.endLine === "number"
                            ? { endLine: row.candidate.result.endLine }
                            : {}),
                        utf8Bytes: row.projection.utf8Bytes,
                        sha256: row.projection.sha256,
                        projectionIdentity: row.projection.projectionIdentity,
                        candidateRole: row.projection.candidateRole,
                        ...(row.projection.structuralContextStatus !== undefined
                            ? { structuralContextStatus: row.projection.structuralContextStatus }
                            : {}),
                        text: row.projection.document,
                    })),
                    enrichedScoredSnapshots: serializeEvalCandidateList(scored),
                });
            }
            rerankInputMetadataMap = new Map(
                byteSelection.candidates.map((row) => {
                    const { candidate } = row;
                    return [
                        searchCandidateIdentity(candidate.result).candidateId,
                        {
                            documentUtf8Bytes: row.projection.utf8Bytes,
                            documentSha256: row.projection.sha256,
                            candidateRole: row.projection.candidateRole,
                            answerFocus: input.answerFocus,
                            projectionIdentity: row.projection.projectionIdentity,
                            queryProjectionIdentity: input.rerankQueryProjectionIdentity,
                        },
                    ] as const;
                }),
            );
        } else {
            let selectedDocuments: string[];
            try {
                selectedDocuments = await Promise.all(providerBoundedSelection.map(async (candidate) => {
                    const document = buildNativeProviderRerankDocument(candidate.result);
                    if (typeof document !== "string" || document.length === 0) {
                        throw new Error("reranker_document_projection_unavailable");
                    }
                    return document;
                }));
            } catch {
                throw new RerankPhaseFailure(
                    "document_projection",
                    "reranker_document_projection_failed",
                    { stats },
                );
            }
            const byteSelection = selectRerankInputWithinUtf8Budget({
                candidates: providerBoundedSelection,
                documents: selectedDocuments,
                maxInputBytes: SEARCH_RERANK_INPUT_MAX_UTF8_BYTES,
            });
            rerankSlice = [...byteSelection.candidates];
            rerankDocuments = [...byteSelection.documents];
            byteBudgetOmittedCandidatesList = providerBoundedSelection.slice(byteSelection.candidates.length);
            byteSelectionInputBytes = byteSelection.inputBytes;
            rerankerByteBudgetOmittedCandidates = byteSelection.omittedCandidateCount;
            if (evalCaptureSink?.onWindowAndPackets) {
                evalCaptureSink.onWindowAndPackets({
                    selectionSelected: selection.selected.map((candidate) => ({
                        candidateId: searchCandidateIdentity(candidate.result).candidateId,
                        ownerId: resolveEvalOwnerId(candidate.result),
                    })),
                    omittedSupporting: omittedSupporting.map((candidate) => ({
                        candidateId: searchCandidateIdentity(candidate.result).candidateId,
                        ownerId: resolveEvalOwnerId(candidate.result),
                    })),
                    providerBoundedSelection: providerBoundedSelection.map((candidate) => ({
                        candidateId: searchCandidateIdentity(candidate.result).candidateId,
                        ownerId: resolveEvalOwnerId(candidate.result),
                        familyKey: resolveRerankFamilyKey(candidate),
                    })),
                    rerankSlice: rerankSlice.map((candidate, index) => ({
                        candidateId: searchCandidateIdentity(candidate.result).candidateId,
                        ownerId: resolveEvalOwnerId(candidate.result),
                        sliceRank: index + 1,
                        relativePath: candidate.result.relativePath,
                        ...(candidate.result.symbolLabel ? { symbolLabel: candidate.result.symbolLabel } : {}),
                        ...(candidate.result.symbolKind ? { symbolKind: candidate.result.symbolKind } : {}),
                        ...(typeof candidate.result.startLine === "number"
                            ? { startLine: candidate.result.startLine }
                            : {}),
                        ...(typeof candidate.result.endLine === "number"
                            ? { endLine: candidate.result.endLine }
                            : {}),
                    })),
                    byteBudgetOmissions: byteBudgetOmittedCandidatesList.map((candidate, offset) => ({
                        candidateId: searchCandidateIdentity(candidate.result).candidateId,
                        ownerId: resolveEvalOwnerId(candidate.result),
                        utf8Bytes: Buffer.byteLength(selectedDocuments[byteSelection.candidates.length + offset] ?? "", "utf8"),
                        reason: "byte_budget",
                    })),
                    packets: byteSelection.candidates.map((candidate, index) => {
                        const text = selectedDocuments[index] ?? "";
                        return {
                            candidateId: searchCandidateIdentity(candidate.result).candidateId,
                            ownerId: resolveEvalOwnerId(candidate.result),
                            relativePath: candidate.result.relativePath,
                            ...(candidate.result.symbolLabel ? { symbolLabel: candidate.result.symbolLabel } : {}),
                            ...(candidate.result.symbolKind ? { symbolKind: candidate.result.symbolKind } : {}),
                            ...(typeof candidate.result.startLine === "number"
                                ? { startLine: candidate.result.startLine }
                                : {}),
                            ...(typeof candidate.result.endLine === "number"
                                ? { endLine: candidate.result.endLine }
                                : {}),
                            utf8Bytes: Buffer.byteLength(text, "utf8"),
                            sha256: sha256Hex(text),
                            projectionIdentity: "native_provider_document",
                            candidateRole: "implementation",
                            text,
                        };
                    }),
                    enrichedScoredSnapshots: serializeEvalCandidateList(scored),
                });
            }
        }
        return {
            ...stats,
            rerankerByteBudgetOmittedCandidates,
            warnings,
            projection,
            ready: {
                rerankSlice,
                rerankDocuments,
                byteBudgetOmittedCandidates: byteBudgetOmittedCandidatesList,
                byteSelectionInputBytes,
                selectedWindowSize,
                rerankInputMetadata: rerankInputMetadataMap,
            },
        };
    } catch (error) {
        if (error instanceof RerankPhaseFailure) throw error;
        throw new RerankPhaseFailure(undefined, "reranker_rerank_input_failed", {
            cause: error,
            stats,
            byteBudgetOmittedCandidates: rerankerByteBudgetOmittedCandidates,
            warnings,
            projection,
        });
    }
}

export async function invokeReranker(args: {
    host: SearchExecutionHost;
    rerankQuery: string;
    signal?: AbortSignal;
    rerankSlice: SearchCandidate[];
    rerankDocuments: string[];
    byteSelectionInputBytes: number;
    searchDiagnostics: SearchDiagnostics;
}): Promise<RerankResult[]> {
    const { host, rerankQuery, signal, rerankSlice, rerankDocuments, byteSelectionInputBytes, searchDiagnostics } = args;
    searchDiagnostics.rerankerCalls += 1;
    searchDiagnostics.rerankerCandidates += rerankDocuments.length;
    searchDiagnostics.rerankerInputBytes += byteSelectionInputBytes;
    let rerankResults: RerankResult[];
    let rerankerExecutionDiagnosticsObserved = false;
    try {
        rerankResults = await host.measureSearchPhase(
            'rerank',
            () => host.reranker!.rerank(rerankQuery, rerankDocuments, {
                topK: rerankSlice.length,
                truncation: true,
                ...(signal ? { signal } : {}),
                returnDocuments: false,
                identities: rerankSlice.map((candidate) => (
                    searchCandidateIdentity(candidate.result).candidateId
                )),
                // Execution telemetry fires on success and terminal
                // failure alike, so retries hidden by a later success
                // are still counted. Max-based so repeated reports
                // never lose a higher count.
                onExecutionDiagnostics: (diagnostics) => {
                    rerankerExecutionDiagnosticsObserved = true;
                    searchDiagnostics.rerankerExecutionDiagnostics = diagnostics;
                    if (diagnostics.providerTokens !== undefined) {
                        searchDiagnostics.rerankerProviderTokens =
                            (searchDiagnostics.rerankerProviderTokens ?? 0) + diagnostics.providerTokens;
                    }
                    searchDiagnostics.rerankerRetries = Math.max(
                        searchDiagnostics.rerankerRetries,
                        diagnostics.retries,
                    );
                    searchDiagnostics.rerankerTimeouts = Math.max(
                        searchDiagnostics.rerankerTimeouts,
                        diagnostics.timeouts,
                    );
                },
            }),
        );
    } catch (error) {
        const operationalReason = resolveLateOnOperationalReason(error);
        if (error instanceof RerankerRequestError) {
            searchDiagnostics.rerankerFailureKind = error.kind;
            if (error.kind === 'permanent_http') {
                searchDiagnostics.rerankerFailureStatus = error.status;
                searchDiagnostics.rerankerFailureMessage = sanitizeProviderErrorMessage(error.message);
            }
            if (!rerankerExecutionDiagnosticsObserved) {
                // Fallback for rerankers that throw RerankerRequestError
                // without reporting execution diagnostics: the terminal
                // error still carries attempt counts.
                searchDiagnostics.rerankerRetries = Math.max(
                    searchDiagnostics.rerankerRetries,
                    Math.max(0, error.attempts - 1),
                );
                if (error.kind === 'timeout') {
                    searchDiagnostics.rerankerTimeouts = Math.max(
                        searchDiagnostics.rerankerTimeouts,
                        1,
                    );
                }
            }
        }
        throw new RerankPhaseFailure('api_call', 'reranker_api_call_failed', { cause: error, operationalReason });
    }
    return rerankResults;
}

/**
 * Worst rank a strong first-stage owner may hold after reranking when the
 * first_stage_owner_floor flag is on. The floor never promotes above rank 3,
 * so it cannot steal rank 1 from a reranker-preferred owner.
 */
const FIRST_STAGE_OWNER_FLOOR_RANK = 3;

/** Minimum fraction of identifier sub-tokens covered by whole query terms. */
const STRONG_OWNER_QUERY_COVERAGE = 0.5;

/**
 * A strong first-stage owner declares a symbol whose identifier sub-tokens
 * are at least half covered by the query's whole lexical terms. File and
 * symbol-less candidates declare no identifier and are never strong.
 */
function isStrongFirstStageOwner(candidate: SearchCandidate, queryPlan: SearchQueryPlan): boolean {
    const identifier = extractIdentifierFromSymbolLabel(candidate.result.symbolLabel);
    if (!identifier) return false;
    const components = new Set(
        splitIdentifierComponents(identifier)
            .map((part) => part.toLowerCase())
            .filter((part) => part.length > 0),
    );
    if (components.size === 0) return false;
    const queryTerms = new Set(
        queryPlan.lexicalTerms
            .filter((term) => term.kind === "whole")
            .map((term) => term.value.toLowerCase()),
    );
    let covered = 0;
    for (const part of components) {
        if (queryTerms.has(part)) covered += 1;
    }
    return covered / components.size >= STRONG_OWNER_QUERY_COVERAGE;
}

type ImplOwnerOrderStepCallbacks = {
    afterPreferImpl?: (candidates: SearchCandidate[]) => void;
    afterDemoteBodyless?: (candidates: SearchCandidate[]) => void;
    afterPromoteEnclosing?: (candidates: SearchCandidate[]) => void;
};

export function orderImplementationOwners(
    candidates: SearchCandidate[],
    input: SearchExecutionInput,
    host: SearchExecutionHost,
    neutralPrefersImplementation: boolean,
    adaptive: boolean,
    onSteps?: ImplOwnerOrderStepCallbacks,
): SearchCandidate[] {
    const policy = {
        answerFocus: input.answerFocus,
        queryPlan: input.queryPlan,
        hasPathConstraint: input.parsedOperators.path.length > 0 || input.requestedSubdirectory != null,
        neutralPrefersImplementation,
        candidateResult: (candidate: SearchCandidate) => candidate.result,
    };
    const ordered = preferImplementationCandidates({
        ...policy,
        candidates,
        relativePath: (candidate) => candidate.result.relativePath,
        symbolKind: (candidate) => candidate.result.symbolKind,
    });
    onSteps?.afterPreferImpl?.(ordered);
    if (!adaptive) return ordered;
    const withoutBodyless = demoteBodylessSignatureCandidates({ ...policy, candidates: ordered });
    onSteps?.afterDemoteBodyless?.(withoutBodyless);
    const promoted = promoteCoveringEnclosingOwner({
        ...policy,
        candidates: withoutBodyless,
        semanticQuery: input.semanticQuery,
        definitionMetadata: host.definitionMetadata,
    });
    onSteps?.afterPromoteEnclosing?.(promoted);
    return promoted;
}

export function buildZeroInferenceOrder(args: {
    input: SearchExecutionInput;
    host: SearchExecutionHost;
    scored: readonly SearchCandidate[];
    rerankBoundary: RerankBoundaryDecision;
    executionFlags: ReturnType<typeof resolveSearchFlags>;
}): { reordered: SearchCandidate[]; topCandidate: SearchCandidate | undefined; definitionFusionApplied: boolean } {
    const { input, host, scored, rerankBoundary, executionFlags } = args;
    const hasPathConstraint = input.parsedOperators.path.length > 0
        || input.requestedSubdirectory != null;
    const poolSlice = rerankBoundary.kind === "rerank"
        ? scored.slice(rerankBoundary.startIndex)
        : [];
    const selection = selectRerankCandidates({
        candidates: poolSlice,
        preferredCandidates: [],
        providerMaximumDocuments: ADAPTIVE_RERANK_DEFAULT_DOCUMENT_BUDGET,
    });
    const slice = selection.selected;
    if (slice.length === 0) {
        return { reordered: [...scored], topCandidate: scored[0], definitionFusionApplied: false };
    }
    const selectedCandidateIds = slice.map((candidate) => (
        searchCandidateIdentity(candidate.result).candidateId
    ));
    let items = slice.map((_, index) => ({
        candidateId: selectedCandidateIds[index]!,
        originalIndex: index,
        providerRank: index + 1,
        relevanceScore: 0,
    }));
    let definitionFusionApplied = false;
    if (allowsDefinitionDiscovery({
        enabled: executionFlags.definition_discovery === true,
        queryPlan: input.queryPlan,
        answerFocus: input.answerFocus,
        scope: input.scope,
        hasPathConstraint,
        hasMustConstraint: input.parsedOperators.must.length > 0,
    }) && host.definitionMetadata) {
        const definitionAltTerms = executionFlags.definition_alt_terms
            ? (input.resolvedAltTerms ?? resolveSearchAltTerms(input.alt_terms)).termsEmitted
            : [];
        const fusion = fuseDefinitionDiscovery({
            items,
            query: [input.semanticQuery, ...definitionAltTerms].join(" "),
            metadata: (index) => host.definitionMetadata!(slice[index]!.result),
            minimumMatchedTerms: 1,
            ...(input.parsedOperators.lang.length === 0
                ? {
                    candidateLanguage: (index) => slice[index]!.result.language,
                    candidatePath: (index) => slice[index]!.result.relativePath,
                }
                : {}),
        });
        if (fusion.applied) {
            items = fusion.items;
            definitionFusionApplied = true;
        }
    }
    const effectiveItems = preferImplementationCandidates({
        candidates: items,
        relativePath: (item) => slice[item.originalIndex]!.result.relativePath,
        symbolKind: (item) => slice[item.originalIndex]!.result.symbolKind,
        answerFocus: input.answerFocus,
        queryPlan: input.queryPlan,
        hasPathConstraint,
        neutralPrefersImplementation: executionFlags.neutral_owner_preference === true,
    });
    const slotReordered = applyNativeRerankToSelectedSlots({
        allCandidates: [...scored],
        selectedCandidateIds,
        orderedItems: effectiveItems,
        identify: (candidate) => searchCandidateIdentity(candidate.result).candidateId,
    });
    const finalOrder = orderImplementationOwners(
        slotReordered, input, host, executionFlags.neutral_owner_preference === true, true,
    );
    return {
        reordered: finalOrder,
        topCandidate: finalOrder[0],
        definitionFusionApplied,
    };
}

function rerankerIdentity(host: SearchExecutionHost): { provider: string; model: string } | undefined {
    try {
        return host.reranker?.getIdentity();
    } catch {
        return undefined;
    }
}

function sanitizeProviderErrorMessage(message: string): string {
    return message
        .replace(/[\p{Cc}\u2028\u2029]/gu, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 300);
}

export function applyRerankOrder(args: {
    input: SearchExecutionInput;
    host: SearchExecutionHost;
    scored: SearchCandidate[];
    rerankSlice: SearchCandidate[];
    rerankResults: RerankResult[];
    adaptive?: boolean;
    executionFlags?: ReturnType<typeof resolveSearchFlags>;
    selectedWindowSize?: number;
    candidateSurvival?: SearchCandidateSurvivalDebug;
    evalCaptureSink?: EvalCaptureRerankSink;
}): { rerankerApplied: boolean; orderAuthority: SearchOrderAuthority } {
    const { input, host, scored, rerankSlice, rerankResults, selectedWindowSize, candidateSurvival, evalCaptureSink } = args;
    let rerankerApplied: boolean;
    let orderAuthority: SearchOrderAuthority;
    try {
        if (!Array.isArray(rerankResults)) {
            throw new Error("reranker_result_malformed");
        }

        const selectedCandidateIds = rerankSlice.map((candidate) => (
            searchCandidateIdentity(candidate.result).candidateId
        ));
        const validatedItems = validateNativeRerankResults({
            candidateIds: selectedCandidateIds,
            results: rerankResults,
        });
        if (evalCaptureSink?.onRawProvider) {
            evalCaptureSink.onRawProvider({
                modelId: rerankerIdentity(host)?.model,
                rerankerApplied: validatedItems.length > 0,
                operationalReason: validatedItems.length > 0 && rerankerIdentity(host)?.provider === "lateon"
                    ? "lateon_applied"
                    : undefined,
                validatedItems: validatedItems.map((item) => ({
                    candidateId: selectedCandidateIds[item.originalIndex]!,
                    ownerId: resolveEvalOwnerId(rerankSlice[item.originalIndex]!.result),
                    originalIndex: item.originalIndex,
                    providerRank: item.providerRank,
                    relevanceScore: item.relevanceScore,
                })),
            });
        }
        if (candidateSurvival) {
            // Capture provider evidence before policy fusion changes order. Copies
            // keep diagnostic provider scores out of the published ranking state.
            appendSearchCandidateStage(
                candidateSurvival,
                "reranker_provider_output",
                validatedItems.map((item) => ({
                    ...rerankSlice[item.originalIndex]!,
                    finalScore: item.relevanceScore,
                })),
            );
        }
        const executionFlags = args.executionFlags ?? resolveSearchFlags(input.flags, {
            // LateOn is the only provider measured with the blend on. The
            // provider default still loses to SATORI_SEARCH_FLAGS and to an
            // explicit caller value.
            rerankBlend: rerankerIdentity(host)?.provider === "lateon",
        });
        evalCaptureSink?.onExecutionFlags?.(executionFlags);
        let itemsForPolicy = [...validatedItems];
        if (executionFlags.rerank_blend) {
            // originalIndex indexes rerankSlice, not the full fused pool,
            // so these are ranks WITHIN the rerank window. The blend
            // therefore weighs the provider rank against the candidate's
            // position in the slice the provider was handed, not its
            // position in the pool it was drawn from. Applying the blend
            // before definition discovery preserves LateOn's first-stage
            // consensus instead of discarding it when definition fusion runs.
            itemsForPolicy = blendValidatedRerankItems<(typeof itemsForPolicy)[number]>({
                items: itemsForPolicy,
                useConfidenceAwareLateOnBlend: args.adaptive === true,
                ...(evalCaptureSink?.onPostBlend
                    ? {
                        onDiagnostics: (diag) => {
                            evalCaptureSink.onPostBlend?.({
                                mode: diag.mode,
                                providerWeight: diag.providerWeight,
                                sliceWeight: diag.sliceWeight,
                                top2Margin: diag.top2Margin,
                                items: diag.items.map((entry) => ({
                                    candidateId: selectedCandidateIds[entry.item.originalIndex]!,
                                    ownerId: resolveEvalOwnerId(rerankSlice[entry.item.originalIndex]!.result),
                                    originalIndex: entry.item.originalIndex,
                                    providerRank: entry.item.providerRank,
                                    sliceRank: entry.sliceRank,
                                    blendRank: entry.blendRank,
                                    blendScore: entry.blendScore,
                                })),
                            });
                        },
                    }
                    : {}),
            }).items;
        } else if (evalCaptureSink?.onPostBlend) {
            evalCaptureSink.onPostBlend({
                mode: "equal_rank",
                providerWeight: 1,
                sliceWeight: 0,
                top2Margin: 0,
                items: itemsForPolicy.map((item, index) => ({
                    candidateId: selectedCandidateIds[item.originalIndex]!,
                    ownerId: resolveEvalOwnerId(rerankSlice[item.originalIndex]!.result),
                    originalIndex: item.originalIndex,
                    providerRank: item.providerRank,
                    sliceRank: item.originalIndex + 1,
                    blendRank: index + 1,
                    blendScore: item.relevanceScore,
                })),
            });
        }
        let definitionFusionApplied = false;
        let definitionFusionCaptured = false;
        if (allowsDefinitionDiscovery({
            enabled: executionFlags.definition_discovery === true,
            queryPlan: input.queryPlan,
            answerFocus: input.answerFocus,
            scope: input.scope,
            hasPathConstraint: input.parsedOperators.path.length > 0 || input.requestedSubdirectory != null,
            hasMustConstraint: input.parsedOperators.must.length > 0,
        }) && host.definitionMetadata && rerankerOrderNeedsDefinitionFusion(rerankerIdentity(host))) {
            const definitionAltTerms = executionFlags.definition_alt_terms
                ? (input.resolvedAltTerms ?? resolveSearchAltTerms(input.alt_terms)).termsEmitted : [];
            const fusionInputItems = executionFlags.rerank_blend
                ? itemsForPolicy.map((item, index) => ({ ...item, providerRank: index + 1 }))
                : itemsForPolicy;
            const fusion = fuseDefinitionDiscovery<(typeof fusionInputItems)[number]>({
                items: fusionInputItems,
                query: [input.semanticQuery, ...definitionAltTerms].join(" "),
                metadata: index => host.definitionMetadata!(rerankSlice[index]!.result),
                ...(executionFlags.rerank_blend ? { minimumMatchedTerms: 2 } : {}),
                ...(selectedWindowSize !== undefined && selectedWindowSize > validatedItems.length
                    ? { totalWindowSize: selectedWindowSize }
                    : {}),
                ...(input.parsedOperators.lang.length === 0
                    ? {
                        candidateLanguage: index => rerankSlice[index]!.result.language,
                        candidatePath: index => rerankSlice[index]!.result.relativePath,
                    }
                    : {}),
                ...(evalCaptureSink?.onPostDefinitionFusion
                    ? {
                        onDiagnostics: (diag) => {
                            definitionFusionCaptured = true;
                            evalCaptureSink.onPostDefinitionFusion?.({
                                applied: diag.applied,
                                minMatchedTerms: diag.minMatchedTerms,
                                totalWindowSize: diag.totalWindowSize,
                                queryTerms: diag.queryTerms,
                                metadataByOriginalIndex: diag.metadataByOriginalIndex,
                                items: diag.items.map((entry) => ({
                                    candidateId: selectedCandidateIds[entry.item.originalIndex]!,
                                    ownerId: resolveEvalOwnerId(rerankSlice[entry.item.originalIndex]!.result),
                                    originalIndex: entry.item.originalIndex,
                                    providerRank: entry.item.providerRank,
                                    defRank: entry.defRank,
                                    bm25Score: entry.bm25Score,
                                    fusedScore: entry.fusedScore,
                                    matchedTerms: entry.matchedTerms,
                                })),
                            });
                        },
                    }
                    : {}),
            });
            if (fusion.applied) {
                itemsForPolicy = fusion.items;
            }
            definitionFusionApplied = fusion.applied;
        }
        if (evalCaptureSink?.onPostDefinitionFusion && !definitionFusionCaptured) {
            const metadataByOriginalIndex: Record<number, NonNullable<ReturnType<NonNullable<SearchExecutionHost["definitionMetadata"]>>>> = {};
            if (host.definitionMetadata) {
                for (const item of itemsForPolicy) {
                    const meta = host.definitionMetadata(rerankSlice[item.originalIndex]!.result);
                    if (meta) metadataByOriginalIndex[item.originalIndex] = meta;
                }
            }
            evalCaptureSink.onPostDefinitionFusion({
                applied: false,
                minMatchedTerms: executionFlags.rerank_blend ? 2 : 1,
                totalWindowSize: selectedWindowSize ?? validatedItems.length,
                queryTerms: [],
                metadataByOriginalIndex,
                items: itemsForPolicy.map((item) => ({
                    candidateId: selectedCandidateIds[item.originalIndex]!,
                    ownerId: resolveEvalOwnerId(rerankSlice[item.originalIndex]!.result),
                    originalIndex: item.originalIndex,
                    providerRank: item.providerRank,
                    defRank: 0,
                    bm25Score: 0,
                    fusedScore: 0,
                    matchedTerms: 0,
                })),
            });
        }
        if (candidateSurvival) {
            appendSearchCandidateStage(
                candidateSurvival,
                "reranker_fusion_output",
                itemsForPolicy.map((item) => ({
                    ...rerankSlice[item.originalIndex]!,
                    finalScore: item.relevanceScore,
                })),
            );
        }
        const hasPathConstraint = input.parsedOperators.path.length > 0
            || input.requestedSubdirectory != null;
        const effectiveRerankItems = preferImplementationCandidates({
            candidates: itemsForPolicy,
            relativePath: (item) => rerankSlice[item.originalIndex]!.result.relativePath,
            symbolKind: (item) => rerankSlice[item.originalIndex]!.result.symbolKind,
            answerFocus: input.answerFocus,
            queryPlan: input.queryPlan,
            hasPathConstraint,
            neutralPrefersImplementation: executionFlags.neutral_owner_preference === true,
        });
        const slotReordered = applyNativeRerankToSelectedSlots({
            allCandidates: scored,
            selectedCandidateIds,
            orderedItems: effectiveRerankItems,
            identify: (candidate) => searchCandidateIdentity(candidate.result).candidateId,
        });
        const capturedPolicy: Partial<EvalCapturePostPolicy> | undefined = evalCaptureSink?.onPostPolicy
            ? {
                afterSlicePreferImpl: summarizeEvalPolicyOrder(
                    effectiveRerankItems.map((item) => rerankSlice[item.originalIndex]!),
                    resolveEvalOwnerId,
                ),
                afterApplySelectedSlots: summarizeEvalPolicyOrder(slotReordered, resolveEvalOwnerId),
            }
            : undefined;
        // Keep the full post-rerank list aligned with implementation role
        // ordering so supporting candidates skipped ahead of reranking never
        // remain ahead of reranked production candidates.
        const reordered = orderImplementationOwners(
            slotReordered,
            input,
            host,
            executionFlags.neutral_owner_preference === true,
            args.adaptive === true,
            capturedPolicy
                ? {
                    afterPreferImpl: (list) => {
                        capturedPolicy.afterOrderImplOwners_preferImpl = summarizeEvalPolicyOrder(list, resolveEvalOwnerId);
                    },
                    afterDemoteBodyless: (list) => {
                        capturedPolicy.afterDemoteBodyless = summarizeEvalPolicyOrder(list, resolveEvalOwnerId);
                    },
                    afterPromoteEnclosing: (list) => {
                        capturedPolicy.afterPromoteEnclosing = summarizeEvalPolicyOrder(list, resolveEvalOwnerId);
                    },
                }
                : undefined,
        );
        // scored is still in first-stage order here: a pinned top candidate
        // kept its slot above, otherwise the top may have been buried by the
        // provider order. The floor only lifts a strong owner back to rank 3,
        // preserving the relative order of every other candidate.
        if (executionFlags.first_stage_owner_floor === true && scored.length > 0) {
            const firstStageTop = scored[0]!;
            const floorIndex = FIRST_STAGE_OWNER_FLOOR_RANK - 1;
            const topId = searchCandidateIdentity(firstStageTop.result).candidateId;
            const currentIndex = reordered.findIndex((candidate) => (
                searchCandidateIdentity(candidate.result).candidateId === topId
            ));
            if (
                currentIndex > floorIndex
                && isStrongFirstStageOwner(firstStageTop, input.queryPlan)
            ) {
                const [held] = reordered.splice(currentIndex, 1);
                reordered.splice(floorIndex, 0, held!);
            }
        }
        for (const item of validatedItems) {
            const candidate = rerankSlice[item.originalIndex]!;
            candidate.rerankerRank = item.providerRank;
            candidate.rerankerScore = item.relevanceScore;
            candidate.rerankAdjusted = true;
        }
        scored.splice(0, scored.length, ...reordered);
        if (capturedPolicy && evalCaptureSink?.onPostPolicy) {
            const afterFloor = summarizeEvalPolicyOrder(reordered, resolveEvalOwnerId);
            evalCaptureSink.onPostPolicy({
                afterSlicePreferImpl: capturedPolicy.afterSlicePreferImpl,
                afterApplySelectedSlots: capturedPolicy.afterApplySelectedSlots,
                afterOrderImplOwners_preferImpl: capturedPolicy.afterOrderImplOwners_preferImpl,
                ...(capturedPolicy.afterDemoteBodyless
                    ? { afterDemoteBodyless: capturedPolicy.afterDemoteBodyless }
                    : {}),
                ...(capturedPolicy.afterPromoteEnclosing
                    ? { afterPromoteEnclosing: capturedPolicy.afterPromoteEnclosing }
                    : {}),
                afterFirstStageOwnerFloor: afterFloor,
                finalPolicyOrder: afterFloor,
            });
        }
        orderAuthority = definitionFusionApplied ? "definition_fusion_order" : "reranker_order";
        rerankerApplied = validatedItems.length > 0;
        if (candidateSurvival) {
            appendSearchCandidateStage(
                candidateSurvival,
                "reranker_output",
                effectiveRerankItems.map((item) => rerankSlice[item.originalIndex]!),
            );
        }
    } catch (error) {
        if (error instanceof RerankPhaseFailure) throw error;
        throw new RerankPhaseFailure('parse_results', 'reranker_parse_failed', { cause: error });
    }
    return { rerankerApplied, orderAuthority };
}

export function resolveSearchRerankPolicy(input: SearchExecutionInput, host: SearchExecutionHost) {
    const rerankDecision = host.searchQuerySupport.resolveRerankDecision(input.scope, input.queryPlan);
    const rerankerProviderIdentity = rerankerIdentity(host);
    const adaptiveLocalLateOn = rerankDecision.enabled && isAdaptiveLocalLateOnEligible({
        provider: rerankerProviderIdentity?.provider,
        scope: input.scope,
        queryPlan: input.queryPlan,
        skippedByExactPin: false,
        publicationOnlyStaleRead: input.freshnessMode === "served_previous_generation",
    });
    return { rerankDecision, rerankerProviderIdentity, adaptiveLocalLateOn };
}

export async function rerankSearchCandidates(
    input: SearchExecutionInput,
    host: SearchExecutionHost,
    searchDiagnostics: SearchDiagnostics,
    scored: SearchCandidate[],
    policy: ReturnType<typeof resolveSearchRerankPolicy>,
    candidateSurvival?: SearchCandidateSurvivalDebug,
): Promise<RerankPhaseResult> {
    const { rerankDecision, rerankerProviderIdentity, adaptiveLocalLateOn } = policy;
    let rerankerApplied = false;
    let rerankerAttempted = false;
    let orderAuthority: SearchOrderAuthority = "retrieval_order";
    let failurePhase: RerankFailurePhase | undefined;
    let rerankerOperationalReason: SearchRerankerOperationalReason | undefined;
    const lateOnProvider = rerankerProviderIdentity?.provider === "lateon";
    let rerankerCandidatesReranked = 0;
    let rerankerFamilyCount = 0;
    let rerankerSupplementalCandidates = 0;
    let rerankerCandidatePoolCount = 0;
    let rerankerCandidateBudget = 0;
    let rerankerBudgetReason: RerankBudgetReason | undefined;
    let rerankerByteBudgetOmittedCandidates = 0;
    const phaseWarnings: WarningCode[] = [];
    let projectionSummary: SearchRerankProjectionSummary | undefined;
    // When the caller's identifier-shaped alt_terms name the symbol declared by
    // the first-stage #1 candidate, that candidate is the exact owner: pin it
    // ahead of the rerank slice. The match is whole-identifier and
    // case-sensitive, so a partial or case-differing term does not pin.
    // Automatic repository vocabulary resolves through the same field but is
    // not caller intent, so it must not pin the top candidate out of the
    // rerank slice.
    const callerAltTerms = (input.resolvedAltTerms ?? resolveSearchAltTerms(input.alt_terms)).termsEmitted;
    const pinEligible = input.repositoryVocabulary === undefined;
    const evalCapture = input.evalCapture;
    const forceRerank = evalCapture?.record.forceRerank;
    const resolveBoundary = () => {
        const identifier = scored.length > 0
            ? extractIdentifierFromSymbolLabel(scored[0]!.result.symbolLabel)
            : undefined;
        const boundary = resolveRerankBoundary({
            candidates: scored,
            exactMatchPinningEnabled: rerankDecision.exactMatchPinningEnabled,
            mustTokenCount: input.parsedOperators.must.length,
            altTermsNameTopOwner: pinEligible && identifier !== undefined && callerAltTerms.includes(identifier),
        });
        return forceRerank && boundary.reason !== "full_set"
            ? { kind: "rerank", reason: "full_set", startIndex: 0 } as const
            : boundary;
    };
    let rerankBoundary = resolveBoundary();
    if (evalCapture) {
        evalCapture.record.adaptive.localLateOnEligible = adaptiveLocalLateOn;
        evalCapture.record.adaptive.initialRerankBoundary = rerankBoundary;
        evalCapture.record.adaptive.rerankBoundary = rerankBoundary;
    }
    const publicationOnlyStaleRead = input.freshnessMode === "served_previous_generation";
    let adaptiveSkippedRerank = false;
    // A pinned first result must not compete with the rest of the pool in
    // zero-inference ordering or signature and enclosing-owner promotion.
    if (!forceRerank && adaptiveLocalLateOn && rerankBoundary.reason === "full_set" && scored.length > 0) {
        const adaptiveFlags = resolveSearchFlags(input.flags, { rerankBlend: lateOnProvider });
        if (evalCapture) {
            evalCapture.record.adaptive.tier0Inputs = captureEvalDefinitionInputs(scored, host);
        }
        const hasPathConstraint = input.parsedOperators.path.length > 0
            || input.requestedSubdirectory != null;
        const zeroInference = buildZeroInferenceOrder({
            input,
            host,
            scored,
            rerankBoundary,
            executionFlags: adaptiveFlags,
        });
        if (evalCapture) {
            evalCapture.record.adaptive.zeroInferenceOrderIds = zeroInference.reordered.map(
                (candidate) => searchCandidateIdentity(candidate.result).candidateId,
            );
            evalCapture.record.adaptive.definitionFusionApplied = zeroInference.definitionFusionApplied;
        }
        const tier0 = decideAdaptiveTier0Skip<SearchCandidate>({
            scored,
            zeroInferenceOrder: zeroInference.reordered,
            zeroInferenceTop: zeroInference.topCandidate,
            definitionFusionApplied: zeroInference.definitionFusionApplied,
            semanticQuery: input.semanticQuery,
            answerFocus: input.answerFocus,
            queryPlan: input.queryPlan,
            hasPathConstraint,
            definitionMetadata: host.definitionMetadata,
            hasAttachedDeclaration: host.hasAttachedDeclaration,
            neutralPrefersImplementation: adaptiveFlags.neutral_owner_preference === true,
            ...(evalCapture
                ? {
                    onDiagnostics: (diag) => {
                        evalCapture.record.adaptive.tier0 = {
                            skip: diag.skip,
                            ...(diag.skip
                                ? {
                                    reason: diag.reason as Exclude<typeof diag.reason, "low_top1_coverage" | "higher_ratio_rival" | "cross_file_tie" | "equal_coverage_rival" | "native_file_disagreement">,
                                    authoritativeOrderIds: (diag.order ?? []).map(
                                        (cand) => searchCandidateIdentity(cand.result).candidateId,
                                    ),
                                }
                                : {
                                    vetoReason: diag.reason,
                                }),
                            ...(diag.vetoDetails ? { vetoDetails: diag.vetoDetails } : {}),
                            topCov: diag.topCov,
                            queryTokens: diag.queryTokens,
                            ...(diag.attachedDeclarationAligned
                                ? { attachedDeclarationAligned: diag.attachedDeclarationAligned }
                                : {}),
                            top12Rivals: diag.top12Rivals.map((rival) => ({
                                rank: rival.rank,
                                candidateId: searchCandidateIdentity(rival.result).candidateId,
                                ...(typeof rival.result.ownerSymbolInstanceId === "string"
                                    ? { ownerSymbolInstanceId: rival.result.ownerSymbolInstanceId }
                                    : {}),
                                ...(typeof rival.result.symbolKind === "string"
                                    ? { symbolKind: rival.result.symbolKind }
                                    : {}),
                                ...(typeof rival.result.symbolLabel === "string"
                                    ? { symbolLabel: rival.result.symbolLabel }
                                    : {}),
                                relativePath: rival.result.relativePath,
                                coverage: rival.coverage.ratio,
                                matchedTerms: rival.coverage.covered,
                                hasAttachedDeclaration: rival.hasAttachedDeclaration,
                                pathCategory: rival.pathCategory,
                            })),
                        };
                    },
                }
                : {}),
        });
        if (tier0.skip) {
            scored.splice(0, scored.length, ...tier0.order);
            orderAuthority = tier0.authority;
            adaptiveSkippedRerank = true;
        }
    }
    if (!adaptiveSkippedRerank && host.runDeferredEnrichment && rerankBoundary.kind !== "skip" && !publicationOnlyStaleRead) {
        await host.runDeferredEnrichment();
        rerankBoundary = resolveBoundary();
        if (evalCapture) {
            evalCapture.record.adaptive.rerankBoundary = rerankBoundary;
        }
    }
    const skippedByExactPin = rerankBoundary.kind === "skip";
    const adaptive = adaptiveLocalLateOn && rerankBoundary.reason === "full_set";
    if (evalCapture) {
        evalCapture.record.provider = rerankerProviderIdentity ?? null;
        evalCapture.record.adaptive.rerankPolicyAdaptive = adaptive;
        evalCapture.record.definitionAltTerms = callerAltTerms;
        if (evalCapture.record.adaptive.deferredEnrichment.ran) {
            evalCapture.record.adaptive.prePolicyScored = serializeEvalCandidateList(scored);
        }
    }
    const rerankerCandidatesIn = scored.length;
    let adaptiveMaxDocuments: number | undefined;
    if (adaptive && !adaptiveSkippedRerank && scored.length > 0) {
        if (forceRerank === "full24") {
            adaptiveMaxDocuments = host.reranker?.getMaxDocuments?.();
            if (evalCapture && adaptiveMaxDocuments !== undefined) {
                evalCapture.record.adaptive.adaptiveBudget = { tier: "full", maxDocuments: adaptiveMaxDocuments };
            }
        } else {
            adaptiveMaxDocuments = selectAdaptiveRerankDocumentBudget({
                scored,
                semanticQuery: input.semanticQuery,
                providerMaximumDocuments: host.reranker?.getMaxDocuments?.(),
                ...(evalCapture
                    ? {
                        onDiagnostics: (diag) => {
                            evalCapture.record.adaptive.adaptiveBudget = {
                                tier: diag.tier,
                                maxDocuments: diag.maxDocuments,
                            };
                        },
                    }
                    : {}),
            }).maxDocuments;
        }
    }

    const liveEvalSink: EvalCaptureRerankSink | undefined = evalCapture
        ? {
            onWindowAndPackets: (data) => {
                evalCapture.record.windowAndPackets = data;
            },
            onRawProvider: (data) => {
                evalCapture.record.rawProvider = data;
            },
            onExecutionFlags: (flags) => {
                evalCapture.record.executionFlags = flags;
            },
            onPostBlend: (data) => {
                evalCapture.record.postBlend = data;
            },
            onPostDefinitionFusion: (data) => {
                evalCapture.record.postDefinitionFusion = data;
            },
            onPostPolicy: (data) => {
                evalCapture.record.postPolicy = data;
            },
        }
        : undefined;

    if (!adaptiveSkippedRerank && rerankDecision.enabled && scored.length > 0 && host.reranker && !skippedByExactPin && !publicationOnlyStaleRead) {
        try {
            const build = await buildRerankInput({
                input,
                host,
                scored,
                rerankBoundary,
                candidateSurvival,
                adaptiveMaxDocuments,
                ...(liveEvalSink ? { evalCaptureSink: liveEvalSink } : {}),
            });
            rerankerFamilyCount = build.rerankerFamilyCount;
            rerankerSupplementalCandidates = build.rerankerSupplementalCandidates;
            rerankerCandidatePoolCount = build.rerankerCandidatePoolCount;
            rerankerCandidateBudget = build.rerankerCandidateBudget;
            rerankerBudgetReason = build.rerankerBudgetReason;
            rerankerByteBudgetOmittedCandidates = build.rerankerByteBudgetOmittedCandidates;
            phaseWarnings.push(...build.warnings);
            projectionSummary = build.projection;
            if (build.ready !== null) {
                const { rerankSlice, rerankDocuments } = build.ready;
                input.signal?.throwIfAborted();
                const rerankCount = rerankSlice.length;
                rerankerCandidatesReranked = rerankCount;
                if (candidateSurvival) {
                    appendSearchCandidateStage(
                        candidateSurvival,
                        "reranker_input",
                        rerankSlice,
                        undefined,
                        build.ready.rerankInputMetadata,
                    );
                    for (const candidate of build.ready.byteBudgetOmittedCandidates) {
                        appendSearchCandidateRemoval(candidateSurvival, {
                            candidateId: searchCandidateIdentity(candidate.result).candidateId,
                            afterStage: "mcp_ranked",
                            reason: "reranker_input_byte_budget",
                        });
                    }
                }
                if (rerankCount > 0) {
                    rerankerAttempted = true;
                    const rerankResults = await invokeReranker({
                        host,
                        rerankQuery: input.rerankQuery,
                        signal: input.signal,
                        rerankSlice,
                        rerankDocuments,
                        byteSelectionInputBytes: build.ready.byteSelectionInputBytes,
                        searchDiagnostics,
                    });
                    if (evalCapture) {
                        Object.assign(evalCapture.record, captureEvalDefinitionInputs(scored, host));
                    }
                    const applied = applyRerankOrder({
                        adaptive,
                        input,
                        host,
                        scored,
                        rerankSlice,
                        rerankResults,
                        selectedWindowSize: build.ready.selectedWindowSize,
                        candidateSurvival,
                        ...(liveEvalSink ? { evalCaptureSink: liveEvalSink } : {}),
                    });
                    rerankerApplied = applied.rerankerApplied;
                    orderAuthority = applied.orderAuthority;
                    if (rerankerApplied && lateOnProvider) {
                        rerankerOperationalReason = "lateon_applied";
                    }
                }
            }
        } catch (error) {
            // Cancellation is not a reranker failure: reject instead of
            // publishing the retrieval-order fallback.
            input.signal?.throwIfAborted();
            if (error instanceof RerankPhaseFailure) {
                failurePhase = error.phase;
                if (error.operationalReason !== undefined) {
                    rerankerOperationalReason = error.operationalReason;
                }
                if (error.stats) {
                    rerankerFamilyCount = error.stats.rerankerFamilyCount;
                    rerankerSupplementalCandidates = error.stats.rerankerSupplementalCandidates;
                    rerankerCandidatePoolCount = error.stats.rerankerCandidatePoolCount;
                    rerankerCandidateBudget = error.stats.rerankerCandidateBudget;
                    rerankerBudgetReason = error.stats.rerankerBudgetReason;
                }
                if (error.byteBudgetOmittedCandidates !== undefined) {
                    rerankerByteBudgetOmittedCandidates = error.byteBudgetOmittedCandidates;
                }
                if (error.warnings) {
                    phaseWarnings.push(...error.warnings);
                }
                if (error.projection !== undefined) {
                    projectionSummary = error.projection;
                }
            }
            failurePhase ??= 'parse_results';
            // Every terminal reranker failure -- api_call, document
            // projection, parse/invalid results -- counts exactly once here.
            searchDiagnostics.rerankerFailures += 1;
        }
    }

    if (evalCapture && !evalCapture.record.definitionMetadataByCandidateId) {
        Object.assign(evalCapture.record, captureEvalDefinitionInputs(scored, host));
    }
    if (!adaptiveSkippedRerank && !rerankerApplied && !skippedByExactPin && scored.length > 1) {
        // Apply the same in-memory answer-focus role ordering when reranking
        // did not run (e.g. served_previous_generation during active sync, no
        // reranker, or reranker fallback), so supporting/config/test files
        // never outrank runtime implementations on implementation-focus queries.
        const executionFlags = resolveSearchFlags(input.flags, {
            rerankBlend: rerankerProviderIdentity?.provider === "lateon",
        });
        if (evalCapture) evalCapture.record.executionFlags = executionFlags;
        const capturedUnreranked: Partial<EvalCapturePostPolicy> | undefined = evalCapture
            ? {}
            : undefined;
        const reordered = orderImplementationOwners(
            scored,
            input,
            host,
            executionFlags.neutral_owner_preference === true,
            adaptive,
            capturedUnreranked
                ? {
                    afterPreferImpl: (list) => {
                        capturedUnreranked.afterOrderImplOwners_preferImpl = summarizeEvalPolicyOrder(list, resolveEvalOwnerId);
                    },
                    afterDemoteBodyless: (list) => {
                        capturedUnreranked.afterDemoteBodyless = summarizeEvalPolicyOrder(list, resolveEvalOwnerId);
                    },
                    afterPromoteEnclosing: (list) => {
                        capturedUnreranked.afterPromoteEnclosing = summarizeEvalPolicyOrder(list, resolveEvalOwnerId);
                    },
                }
                : undefined,
        );
        scored.splice(0, scored.length, ...reordered);
        if (evalCapture && capturedUnreranked) {
            evalCapture.record.postPolicy = {
                ...capturedUnreranked,
                finalPolicyOrder: summarizeEvalPolicyOrder(scored, resolveEvalOwnerId),
            };
        }
    }

    assignAuthoritativeRanks(scored);
    if (evalCapture) {
        evalCapture.record.rerankApplied = rerankerApplied;
        evalCapture.record.rerankerFailurePhase = failurePhase;
        evalCapture.record.executionFlags ??= resolveSearchFlags(input.flags, { rerankBlend: lateOnProvider });
        evalCapture.record.adaptive.orderAuthority = orderAuthority;
        const finalOrder = summarizeEvalPolicyOrder(scored, resolveEvalOwnerId);
        if (evalCapture.record.postPolicy) {
            evalCapture.record.postPolicy.finalPolicyOrder = finalOrder;
        } else {
            evalCapture.record.postPolicy = { finalPolicyOrder: finalOrder };
        }
    }
    const permanentHttpFailureWarning = searchDiagnostics.rerankerFailureKind === 'permanent_http'
        && rerankerProviderIdentity?.provider === 'voyage'
        && searchDiagnostics.rerankerFailureStatus !== undefined
        && searchDiagnostics.rerankerFailureStatus !== null
        && searchDiagnostics.rerankerFailureMessage !== undefined
        ? `${WARNING_CODES.RERANKER_FAILED} - Voyage rejected the rerank request for model '${rerankerProviderIdentity.model}' (HTTP ${searchDiagnostics.rerankerFailureStatus}): ${searchDiagnostics.rerankerFailureMessage}. Results use retrieval ranking only.`
        : WARNING_CODES.RERANKER_FAILED;
    return {
        rerankerAttempted,
        rerankerApplied,
        orderAuthority,
        skippedByExactPin,
        rerankerFailurePhase: failurePhase,
        rerankerOperationalReason,
        rerankerCandidatesIn,
        rerankerCandidatesReranked,
        rerankerFamilyCount,
        rerankerSupplementalCandidates,
        rerankerCandidatePoolCount,
        rerankerCandidateBudget,
        rerankerBudgetReason,
        rerankerByteBudgetOmittedCandidates,
        rerankerFailureKind: searchDiagnostics.rerankerFailureKind,
        warnings: failurePhase
            ? [...phaseWarnings, permanentHttpFailureWarning]
            : phaseWarnings,
        ...(projectionSummary ? { projection: projectionSummary } : {}),
    };
}
