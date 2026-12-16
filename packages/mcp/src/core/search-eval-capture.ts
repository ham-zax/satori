import { createHash, randomUUID } from "node:crypto";
import { linkSync, mkdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
    lookupStructuralEdges,
    type RelationshipAdjacency,
    type RelationshipRecord,
    type SemanticSearchCandidateTrace,
    type SemanticSearchExecutionResult,
    type SymbolKind,
    type SymbolRecord,
    type SymbolRegistry,
} from "@satori-code/core";
import type { SearchExecutionHost, SearchCandidate } from "./search-execution.js";
import type { DefinitionDiscoveryMetadata } from "./search-definition-discovery.js";
import type {
    AdaptiveBlendMode,
    AdaptiveRerankTier,
    AdaptiveSkipReason,
} from "./search-adaptive-rerank-policy.js";
import type { SearchQueryPlan, SearchResultLike } from "./search-lexical-scoring.js";
import type { SearchAnswerFocus, SearchCandidateRole } from "./search-rerank-context.js";
import type { SearchRerankQueryProjectionIdentity } from "./search-rerank-query.js";
import type { SearchRerankStructuralContextStatus } from "./search-rerank-projection-result.js";
import type { SearchOrderAuthority } from "./search-result-set-identity.js";
import type {
    CallGraphHint,
    SearchChunkResult,
    SearchDebugMode,
    SearchDisclosureSummary,
    SearchGroupedResultV2,
    SearchNavigationUnavailableReasonV2,
    SearchGroupResult,
    SearchRerankerOperationalReason,
} from "./search-types.js";
import { searchCandidateIdentity } from "./search-candidate-survival.js";
import { SEARCH_DEFAULT_DISCLOSURE_LIMIT, type SearchGroupBy } from "./search-constants.js";
import type { RerankBoundaryDecision } from "./search-rerank-boundary.js";
import type { RerankerFailureKind } from "@satori-code/core";

import type { SearchOwnerResolutionResult } from "./search-owner-resolution.js";
import type { resolveSearchFlags } from "./search-flags.js";
import type { SearchNavigationHelpers } from "./search-navigation.js";

export const SATORI_EVAL_CAPTURE_DIR_ENV = "SATORI_EVAL_CAPTURE_DIR";

export interface EvalCaptureCandidateRef {
    candidateId: string;
    ownerSymbolInstanceId?: string;
    ownerSymbolKey?: string;
    symbolKind?: string;
    symbolLabel?: string;
    relativePath: string;
    startLine?: number;
    endLine?: number;
    language?: string;
    fusionScore?: number;
    backendScore?: number;
    backendScoreKind?: string;
    denseTopRank?: number;
    exactLexicalMatch?: boolean;
    retrievalPasses?: string[];
    pathCategory?: string;
}

export interface EvalCapturePolicyEntry {
    stepRank: number;
    candidateId: string;
    ownerId: string;
    ownerSymbolInstanceId?: string;
    ownerSymbolKey?: string;
    relativePath: string;
    symbolLabel?: string;
    symbolKind?: string;
    startLine?: number;
    endLine?: number;
    authoritativeRank: number;
    rerankerRank?: number;
    rerankerScore?: number;
    rerankAdjusted: boolean;
    exactMatchPinned: boolean;
    pathCategory: string;
}

export interface EvalCapturePacketEntry {
    candidateId: string;
    ownerId: string;
    relativePath: string;
    symbolLabel?: string;
    symbolKind?: string;
    startLine?: number;
    endLine?: number;
    utf8Bytes: number;
    sha256: string;
    projectionIdentity: string;
    candidateRole: SearchCandidateRole;
    structuralContextStatus?: SearchRerankStructuralContextStatus;
    text: string;
}

export interface EvalCaptureWindowAndPackets {
    selectionSelected: Array<{ candidateId: string; ownerId: string; sliceRank?: number }>;
    omittedSupporting: Array<{ candidateId: string; ownerId: string }>;
    providerBoundedSelection: Array<{ candidateId: string; ownerId: string; familyKey: string }>;
    rerankSlice: Array<{
        candidateId: string;
        ownerId: string;
        sliceRank: number;
        relativePath: string;
        symbolLabel?: string;
        symbolKind?: string;
        startLine?: number;
        endLine?: number;
    }>;
    byteBudgetOmissions: Array<{
        candidateId: string;
        ownerId: string;
        utf8Bytes: number;
        reason: string;
    }>;
    packets: EvalCapturePacketEntry[];
    enrichedScoredSnapshots?: SearchCandidate[];
}

export interface EvalCaptureRawProvider {
    modelId?: string;
    rerankerApplied: boolean;
    operationalReason?: SearchRerankerOperationalReason;
    failureKind?: RerankerFailureKind;
    errorMessage?: string;
    validatedItems: Array<{
        candidateId: string;
        ownerId: string;
        originalIndex: number;
        providerRank: number;
        relevanceScore: number;
    }>;
}

export interface EvalCapturePostBlend {
    mode: AdaptiveBlendMode;
    providerWeight: number;
    sliceWeight: number;
    top2Margin: number;
    items: Array<{
        candidateId: string;
        ownerId: string;
        originalIndex: number;
        providerRank: number;
        sliceRank: number;
        blendRank: number;
        blendScore: number;
    }>;
}

export interface EvalCapturePostDefinitionFusion {
    applied: boolean;
    minMatchedTerms: number;
    totalWindowSize: number;
    queryTerms: string[];
    items: Array<{
        candidateId: string;
        ownerId: string;
        originalIndex: number;
        providerRank: number;
        defRank: number;
        bm25Score: number;
        fusedScore: number;
        matchedTerms: number;
    }>;
    metadataByOriginalIndex: Record<number, DefinitionDiscoveryMetadata>;
}

export interface EvalCapturePostPolicy {
    afterSlicePreferImpl?: EvalCapturePolicyEntry[];
    afterApplySelectedSlots?: EvalCapturePolicyEntry[];
    afterOrderImplOwners_preferImpl?: EvalCapturePolicyEntry[];
    afterDemoteBodyless?: EvalCapturePolicyEntry[];
    afterPromoteEnclosing?: EvalCapturePolicyEntry[];
    afterFirstStageOwnerFloor?: EvalCapturePolicyEntry[];
    finalPolicyOrder: EvalCapturePolicyEntry[];
}

export interface EvalCaptureGroupEntry {
    groupId: string;
    candidateIds: string[];
    authoritativeRank?: number;
    path: string;
    symbol?: string;
    symbolId?: string;
    symbolKind?: string;
    granularity: "symbol" | "file";
    span: { startLine: number; endLine: number };
    exactLexicalMatch: boolean;
}

export interface EvalCapturePostGrouping {
    rankedResults: EvalCaptureGroupEntry[];
    postDiversityOrder: EvalCaptureGroupEntry[];
    diversityOmissions: Array<{
        groupId: string;
        path: string;
        symbol?: string;
        authoritativeRank?: number;
        reason: string;
    }>;
}

export interface EvalCaptureDisclosedItem {
    rank: number;
    file: string;
    span: { startLine: number; endLine: number };
    symbolId?: string;
    displayLabel: string;
    symbolKind?: string;
    language: string;
    granularity: "symbol" | "file";
    previewSha256?: string;
}

export interface EvalCaptureDisclosed {
    results: EvalCaptureDisclosedItem[];
    eligibleResults: EvalCaptureDisclosedItem[];
}

export interface EvalCaptureAdaptiveRivalDetail {
    rank: number;
    candidateId: string;
    ownerSymbolInstanceId?: string;
    symbolKind?: string;
    symbolLabel?: string;
    relativePath: string;
    coverage: number;
    matchedTerms: number;
    hasAttachedDeclaration: boolean;
    pathCategory: string;
}

export interface EvalCaptureAdaptiveTier0 {
    skip: boolean;
    reason?: AdaptiveSkipReason;
    vetoReason?: string;
    vetoDetails?: Record<string, unknown>;
    authoritativeOrderIds?: string[];
    topCov: { exec: boolean; covered: number; total: number; ratio: number; identifier: string };
    queryTokens: string[];
    attachedDeclarationAligned?: {
        firstIsFile: boolean;
        hasAttachedDeclaration: boolean;
        matchedTerms: number;
        coverageRatio: number;
        queryTokenCount: number;
        triggered: boolean;
    };
    top12Rivals: EvalCaptureAdaptiveRivalDetail[];
}

export interface EvalCaptureStructuralEdge {
    sourceInstanceId: string;
    targetInstanceId: string;
    type: string;
    confidence: RelationshipRecord["confidence"];
    resolutionAuthority?: string;
    sourceKey?: string;
    targetKey?: string;
    sourceFile?: string;
    targetFile?: string;
    sourceLabel?: string;
    targetLabel?: string;
}

export interface EvalCaptureStructuralSymbol {
    record: SymbolRecord;
    symbolInstanceId: string;
    symbolKey: string;
    parentKey?: string;
    parentQualifiedNamePath: string[];
    startLine: number;
    endLine: number;
    kind: SymbolKind;
    name: string;
    qualifiedName: string;
    label: string;
    file: string;
}

export interface EvalCaptureStructuralGraph {
    adjacencyAvailable: boolean;
    targetOwnerInstanceIds: string[];
    edges: EvalCaptureStructuralEdge[];
    symbols: Record<string, EvalCaptureStructuralSymbol>;
}

export interface SearchEvalCaptureRecord {
    schema: "satori_eval_capture";
    requestId: string;
    capturedAt: string;
    forceRerank?: "adaptive" | "full24";
    rerankApplied: boolean;
    provider?: { provider: string; model: string } | null;
    rerankerFailurePhase?: string;
    executionFlags?: ReturnType<typeof resolveSearchFlags>;
    definitionAltTerms?: readonly string[];
    definitionMetadataAvailable?: boolean;
    definitionMetadataByCandidateId?: Record<string, DefinitionDiscoveryMetadata | null>;
    hasAttachedDeclarationByCandidateId?: Record<string, boolean>;
    resolvedOwnersByCandidateId?: Record<string, SearchOwnerResolutionResult>;
    grouping?: {
        registryLoaded: boolean;
        registryUnavailableReason?: Extract<CallGraphHint, { supported: false }>["reason"];
        navigationState: { relationshipReady: boolean; relationshipBuiltAt?: string; relationshipUnavailableReason?: Extract<CallGraphHint, { supported: false }>["reason"] };
        graphUnavailableReasonOverride?: SearchNavigationUnavailableReasonV2;
        sanitizedPaths: Record<string, string | null>;
        indexedAtMs: Record<string, number | null>;
        outlineStatuses: Record<string, ReturnType<SearchNavigationHelpers["getOutlineStatusForLanguage"]>>;
        callGraphLanguages: Record<string, boolean>;
        now: number[];
        navigationNow: number[];
    };
    disclosureBudget?: {
        maxResponseBytes: number;
        envelopeOverheadBytes: Record<string, number>;
    };
    terminalPath?: "exact_fast_path" | "raw" | "page_too_large";
    captureFile?: string;
    request: {
        query: string;
        semanticQuery: string;
        rerankQuery: string;
        rerankQuerySha256: string;
        rerankQueryProjectionIdentity: SearchRerankQueryProjectionIdentity;
        queryPlan: SearchQueryPlan;
        parsedOperators: {
            lang: readonly string[];
            path: readonly string[];
            must: readonly string[];
        };
        hasPathConstraint: boolean;
        flags?: Record<string, boolean>;
        answerFocus: SearchAnswerFocus;
        publicationId?: string;
        effectiveRoot: string;
        scope: string;
        rankingMode: string;
        resultMode: string;
        groupBy: SearchGroupBy;
        navigationAuthority: "valid" | "unavailable";
        limit: number;
        disclosureLimit: number;
    };
    stage1: {
        coreArms: Array<{
            passId: string;
            coreFusion: EvalCaptureCandidateRef[];
            denseReserves: EvalCaptureCandidateRef[];
            diagnosticCandidateArms?: SemanticSearchExecutionResult["diagnosticCandidateArms"];
            candidateTraceStages?: SemanticSearchCandidateTrace["stages"];
        }>;
        mcpPasses: Record<string, EvalCaptureCandidateRef[]>;
        preTruncationByChunkKey: EvalCaptureCandidateRef[];
        postFilterScored: SearchCandidate[];
    };
    adaptive: {
        rerankBoundary: RerankBoundaryDecision;
        initialRerankBoundary?: RerankBoundaryDecision;
        rerankPolicyAdaptive?: boolean;
        localLateOnEligible?: boolean;
        tier0Inputs?: {
            definitionMetadataAvailable: boolean;
            definitionMetadataByCandidateId: Record<string, DefinitionDiscoveryMetadata | null>;
            hasAttachedDeclarationByCandidateId: Record<string, boolean>;
        };
        prePolicyScored?: SearchCandidate[];
        orderAuthority?: SearchOrderAuthority;
        zeroInferenceOrderIds: string[];
        definitionFusionApplied: boolean;
        tier0?: EvalCaptureAdaptiveTier0;
        deferredEnrichment: {
            ran: boolean;
            symbolMetadataAddedIds: string[];
            fileSymbolsAddedIds: string[];
            beforeCount: number;
            afterCount: number;
        };
        adaptiveBudget?: {
            tier: Exclude<AdaptiveRerankTier, "skip">;
            maxDocuments: number;
        };
    };
    windowAndPackets?: EvalCaptureWindowAndPackets;
    rawProvider?: EvalCaptureRawProvider;
    postBlend?: EvalCapturePostBlend;
    postDefinitionFusion?: EvalCapturePostDefinitionFusion;
    postPolicy?: EvalCapturePostPolicy;
    postGrouping?: EvalCapturePostGrouping;
    disclosed?: EvalCaptureDisclosed;
    structuralGraph?: EvalCaptureStructuralGraph;
}

export interface EvalCaptureRerankSink {
    onWindowAndPackets?: (data: EvalCaptureWindowAndPackets) => void;
    onRawProvider?: (data: EvalCaptureRawProvider) => void;
    onExecutionFlags?: (flags: ReturnType<typeof resolveSearchFlags>) => void;
    onPostBlend?: (data: EvalCapturePostBlend) => void;
    onPostDefinitionFusion?: (data: EvalCapturePostDefinitionFusion) => void;
    onPostPolicy?: (data: EvalCapturePostPolicy) => void;
}

export interface SearchEvalCaptureRecorder {
    record: SearchEvalCaptureRecord;
}

export function resolveEvalOwnerId(result: SearchCandidate["result"]): string {
    return typeof result.ownerSymbolInstanceId === "string" && result.ownerSymbolInstanceId.length > 0
        ? result.ownerSymbolInstanceId
        : `file:${result.relativePath}`;
}


export function resolveEvalCaptureDir(): string | undefined {
    const raw = process.env[SATORI_EVAL_CAPTURE_DIR_ENV]?.trim();
    return raw && raw.length > 0 ? path.resolve(raw) : undefined;
}

export function isEvalCaptureEnabled(debugMode: SearchDebugMode): boolean {
    return debugMode === "full" && resolveEvalCaptureDir() !== undefined;
}

export function resolveEvalForceRerank(debugMode: SearchDebugMode): SearchEvalCaptureRecord["forceRerank"] {
    if (!isEvalCaptureEnabled(debugMode)) return undefined;
    const mode = process.env.SATORI_EVAL_FORCE_RERANK;
    return mode === "adaptive" || mode === "full24" ? mode : undefined;
}

export function sha256Hex(value: string): string {
    return createHash("sha256").update(value, "utf8").digest("hex");
}

export function createSearchEvalCaptureRecorder(input: {
    query: string;
    semanticQuery: string;
    rerankQuery: string;
    rerankQueryProjectionIdentity: SearchRerankQueryProjectionIdentity;
    queryPlan: SearchQueryPlan;
    debugMode?: SearchDebugMode;
    parsedOperators?: {
        lang: readonly string[];
        path: readonly string[];
        must: readonly string[];
    };
    hasPathConstraint?: boolean;
    flags?: Record<string, boolean>;
    answerFocus: SearchAnswerFocus;
    publicationId?: string;
    effectiveRoot: string;
    scope: string;
    rankingMode: string;
    resultMode: string;
    groupBy?: SearchGroupBy;
    navigationAuthority?: "valid" | "unavailable";
    limit: number;
    disclosureLimit?: number;
}): SearchEvalCaptureRecorder {
    const nowIso = new Date().toISOString();
    const rerankQuerySha256 = sha256Hex(input.rerankQuery);
    const requestId = randomUUID();
    const forceRerank = input.debugMode ? resolveEvalForceRerank(input.debugMode) : undefined;
    return {
        record: {
            schema: "satori_eval_capture",
            requestId,
            capturedAt: nowIso,
            rerankApplied: false,
            ...(forceRerank ? { forceRerank } : {}),
            request: {
                query: input.query,
                semanticQuery: input.semanticQuery,
                rerankQuery: input.rerankQuery,
                rerankQuerySha256,
                rerankQueryProjectionIdentity: input.rerankQueryProjectionIdentity,
                queryPlan: input.queryPlan,
                parsedOperators: {
                    lang: [...(input.parsedOperators?.lang ?? [])],
                    path: [...(input.parsedOperators?.path ?? [])],
                    must: [...(input.parsedOperators?.must ?? [])],
                },
                hasPathConstraint: Boolean(input.hasPathConstraint),
                ...(input.flags ? { flags: { ...input.flags } } : {}),
                answerFocus: input.answerFocus,
                publicationId: input.publicationId,
                effectiveRoot: input.effectiveRoot,
                scope: input.scope,
                rankingMode: input.rankingMode,
                resultMode: input.resultMode,
                groupBy: input.groupBy ?? "symbol",
                navigationAuthority: input.navigationAuthority ?? "unavailable",
                limit: input.limit,
                disclosureLimit: input.disclosureLimit ?? SEARCH_DEFAULT_DISCLOSURE_LIMIT,
            },
            stage1: {
                coreArms: [],
                mcpPasses: {},
                preTruncationByChunkKey: [],
                postFilterScored: [],
            },
            adaptive: {
                rerankBoundary: {
                    kind: "rerank",
                    reason: "full_set",
                    startIndex: 0,
                },
                zeroInferenceOrderIds: [],
                definitionFusionApplied: false,
                deferredEnrichment: {
                    ran: false,
                    symbolMetadataAddedIds: [],
                    fileSymbolsAddedIds: [],
                    beforeCount: 0,
                    afterCount: 0,
                },
            },
        },
    };
}

export function cloneSearchCandidateForEval(candidate: SearchCandidate): SearchCandidate {
    return {
        ...candidate,
        result: { ...candidate.result },
        backendScoreKindsSeen: [...candidate.backendScoreKindsSeen],
        retrievalPasses: [...candidate.retrievalPasses],
    };
}

export function serializeEvalCandidateList(candidates: readonly SearchCandidate[]): SearchCandidate[] {
    return candidates.map(cloneSearchCandidateForEval);
}

export function summarizeEvalSemanticResultRef(result: SearchResultLike): EvalCaptureCandidateRef {
    const { candidateId } = searchCandidateIdentity(result);
    return {
        candidateId,
        ...(typeof result.ownerSymbolInstanceId === "string"
            ? { ownerSymbolInstanceId: result.ownerSymbolInstanceId }
            : {}),
        ...(typeof result.ownerSymbolKey === "string"
            ? { ownerSymbolKey: result.ownerSymbolKey }
            : {}),
        ...(typeof result.symbolKind === "string" ? { symbolKind: result.symbolKind } : {}),
        ...(typeof result.symbolLabel === "string" ? { symbolLabel: result.symbolLabel } : {}),
        relativePath: result.relativePath,
        ...(typeof result.startLine === "number" ? { startLine: result.startLine } : {}),
        ...(typeof result.endLine === "number" ? { endLine: result.endLine } : {}),
        ...(typeof result.language === "string" ? { language: result.language } : {}),
        ...(typeof result.score === "number" ? { backendScore: result.score } : {}),
        ...(typeof result.denseTopRank === "number" ? { denseTopRank: result.denseTopRank } : {}),
    };
}

export function summarizeEvalCandidateRef(candidate: SearchCandidate): EvalCaptureCandidateRef {
    const result = candidate.result;
    const { candidateId } = searchCandidateIdentity(result);
    return {
        candidateId,
        ...(typeof result.ownerSymbolInstanceId === "string"
            ? { ownerSymbolInstanceId: result.ownerSymbolInstanceId }
            : {}),
        ...(typeof result.ownerSymbolKey === "string"
            ? { ownerSymbolKey: result.ownerSymbolKey }
            : {}),
        ...(typeof result.symbolKind === "string" ? { symbolKind: result.symbolKind } : {}),
        ...(typeof result.symbolLabel === "string" ? { symbolLabel: result.symbolLabel } : {}),
        relativePath: result.relativePath,
        ...(typeof result.startLine === "number" ? { startLine: result.startLine } : {}),
        ...(typeof result.endLine === "number" ? { endLine: result.endLine } : {}),
        ...(typeof result.language === "string" ? { language: result.language } : {}),
        fusionScore: candidate.fusionScore,
        backendScore: candidate.backendScore,
        backendScoreKind: candidate.backendScoreKind,
        ...(typeof result.denseTopRank === "number" ? { denseTopRank: result.denseTopRank } : {}),
        exactLexicalMatch: candidate.exactLexicalMatch,
        retrievalPasses: [...candidate.retrievalPasses],
        pathCategory: candidate.pathCategory,
    };
}

export function summarizeEvalPolicyOrder(
    candidates: readonly SearchCandidate[],
    resolveOwnerId: (result: SearchCandidate["result"]) => string,
): EvalCapturePolicyEntry[] {
    return candidates.map((candidate, index) => {
        const { candidateId } = searchCandidateIdentity(candidate.result);
        return {
            stepRank: index + 1,
            candidateId,
            ownerId: resolveOwnerId(candidate.result),
            ...(typeof candidate.result.ownerSymbolInstanceId === "string"
                ? { ownerSymbolInstanceId: candidate.result.ownerSymbolInstanceId }
                : {}),
            ...(typeof candidate.result.ownerSymbolKey === "string"
                ? { ownerSymbolKey: candidate.result.ownerSymbolKey }
                : {}),
            relativePath: candidate.result.relativePath,
            ...(typeof candidate.result.symbolLabel === "string"
                ? { symbolLabel: candidate.result.symbolLabel }
                : {}),
            ...(typeof candidate.result.symbolKind === "string"
                ? { symbolKind: candidate.result.symbolKind }
                : {}),
            ...(typeof candidate.result.startLine === "number"
                ? { startLine: candidate.result.startLine }
                : {}),
            ...(typeof candidate.result.endLine === "number"
                ? { endLine: candidate.result.endLine }
                : {}),
            authoritativeRank: candidate.authoritativeRank,
            ...(candidate.rerankerRank !== undefined ? { rerankerRank: candidate.rerankerRank } : {}),
            ...(candidate.rerankerScore !== undefined ? { rerankerScore: candidate.rerankerScore } : {}),
            rerankAdjusted: candidate.rerankAdjusted,
            exactMatchPinned: candidate.exactMatchPinned,
            pathCategory: candidate.pathCategory,
        };
    });
}

export function summarizeEvalGroupEntry(group: SearchGroupResult): EvalCaptureGroupEntry {
    return {
        groupId: group.__groupId,
        candidateIds: [...group.__candidateIds],
        ...(group.__authoritativeRank !== undefined
            ? { authoritativeRank: group.__authoritativeRank }
            : {}),
        path: group.target.file,
        ...(group.displayLabel ? { symbol: group.displayLabel } : {}),
        ...(group.target.symbolId ? { symbolId: group.target.symbolId } : {}),
        ...(group.symbolKind ? { symbolKind: group.symbolKind } : {}),
        granularity: group.symbolKind === "file" || !group.target.symbolId ? "file" : "symbol",
        span: { ...group.target.span },
        exactLexicalMatch: group.__exactLexicalMatch,
    };
}

export function summarizeEvalDisclosedItem(
    item: SearchGroupedResultV2 | SearchChunkResult,
    rank: number,
): EvalCaptureDisclosedItem {
    if ("kind" in item) {
        return {
            rank,
            file: item.file,
            span: { ...item.span },
            ...(item.symbolId ? { symbolId: item.symbolId } : {}),
            displayLabel: item.symbolLabel ?? item.file,
            ...(item.symbolKind ? { symbolKind: item.symbolKind } : {}),
            language: item.language,
            granularity: item.symbolKind === "file" || !item.symbolId ? "file" : "symbol",
        };
    }
    return {
        rank,
        file: item.target.file,
        span: { ...item.target.span },
        ...(item.target.symbolId ? { symbolId: item.target.symbolId } : {}),
        displayLabel: item.displayLabel,
        ...(item.symbolKind ? { symbolKind: item.symbolKind } : {}),
        language: item.language,
        granularity: item.symbolKind === "file" || !item.target.symbolId ? "file" : "symbol",
        previewSha256: sha256Hex(item.preview),
    };
}

export function evalDisclosureProbeKey(
    results: readonly SearchGroupResult[],
    disclosure?: SearchDisclosureSummary,
): string {
    return JSON.stringify([
        results.map((result) => result.__groupId),
        disclosure ?? null,
        disclosure?.reasons.includes("group_content_truncated") ? results[0]?.preview : null,
    ]);
}

export function captureEvalDefinitionInputs(scored: readonly SearchCandidate[], host: SearchExecutionHost) {
    try {
        const definitionMetadataByCandidateId: Record<string, DefinitionDiscoveryMetadata | null> = Object.create(null);
        const hasAttachedDeclarationByCandidateId: Record<string, boolean> = Object.create(null);
        for (const { result } of scored) {
            const { candidateId } = searchCandidateIdentity(result);
            definitionMetadataByCandidateId[candidateId] = host.definitionMetadata?.(result) ?? null;
            hasAttachedDeclarationByCandidateId[candidateId] = host.hasAttachedDeclaration?.(result) ?? false;
        }
        return {
            definitionMetadataAvailable: host.definitionMetadata !== undefined,
            definitionMetadataByCandidateId,
            hasAttachedDeclarationByCandidateId,
        };
    } catch (error) {
        console.error("Search evaluation definition input capture failed", error);
        return undefined;
    }
}

function toEvalStructuralSymbol(record: SymbolRecord): EvalCaptureStructuralSymbol {
    return {
        record,
        symbolInstanceId: record.symbolInstanceId,
        symbolKey: record.symbolKey,
        ...(record.parentKey !== undefined ? { parentKey: record.parentKey } : {}),
        parentQualifiedNamePath: [...record.parentQualifiedNamePath],
        startLine: record.span.startLine,
        endLine: record.span.endLine,
        kind: record.kind,
        name: record.name,
        qualifiedName: record.qualifiedName,
        label: record.label,
        file: record.file,
    };
}

export function collectTargetOwnerInstanceIdsForEval(input: {
    stage1Scored: readonly SearchCandidate[];
    rerankSliceOwnerInstanceIds?: readonly (string | undefined)[];
    postPolicyScored?: readonly SearchCandidate[];
    resolvedOwnersByCandidateId?: SearchEvalCaptureRecord["resolvedOwnersByCandidateId"];
}): string[] {
    const seen = new Set<string>();
    const ordered: string[] = [];
    const addId = (id: unknown): void => {
        if (typeof id !== "string" || id.length === 0 || seen.has(id)) return;
        seen.add(id);
        ordered.push(id);
    };
    for (const candidate of input.stage1Scored) {
        addId(candidate.result.ownerSymbolInstanceId);
    }
    for (const id of input.rerankSliceOwnerInstanceIds ?? []) {
        addId(id);
    }
    for (const candidate of input.postPolicyScored ?? []) {
        addId(candidate.result.ownerSymbolInstanceId);
    }
    for (const owner of Object.values(input.resolvedOwnersByCandidateId ?? {})) {
        addId(owner.ownerSymbolInstanceId);
    }
    return ordered;
}

export function extractStructuralGraphCapture(input: {
    ownerInstanceIds: readonly string[];
    registry?: SymbolRegistry | null;
    adjacency?: RelationshipAdjacency | null;
}): EvalCaptureStructuralGraph {
    const symbols: Record<string, EvalCaptureStructuralSymbol> = {};
    const edgeByKey = new Map<string, EvalCaptureStructuralEdge>();
    const targetOwnerInstanceIds = [...input.ownerInstanceIds];

    for (const ownerId of targetOwnerInstanceIds) {
        const sym = input.registry?.symbolsByInstanceId.get(ownerId);
        if (sym) {
            symbols[ownerId] = toEvalStructuralSymbol(sym);
        }
        if (!input.adjacency) continue;
        const edges = lookupStructuralEdges(input.adjacency, ownerId);
        for (const edge of edges) {
            const key = `${edge.sourceInstanceId}\u0000${edge.targetInstanceId}\u0000${edge.type}`;
            if (edgeByKey.has(key)) continue;
            const sourceSym = input.registry?.symbolsByInstanceId.get(edge.sourceInstanceId);
            const targetSym = input.registry?.symbolsByInstanceId.get(edge.targetInstanceId);
            if (sourceSym) symbols[edge.sourceInstanceId] = toEvalStructuralSymbol(sourceSym);
            if (targetSym) symbols[edge.targetInstanceId] = toEvalStructuralSymbol(targetSym);
            edgeByKey.set(key, {
                sourceInstanceId: edge.sourceInstanceId,
                targetInstanceId: edge.targetInstanceId,
                type: edge.type,
                confidence: edge.confidence,
                ...(edge.resolutionAuthority !== undefined
                    ? { resolutionAuthority: edge.resolutionAuthority }
                    : {}),
                ...(sourceSym?.symbolKey || edge.sourceKey
                    ? { sourceKey: sourceSym?.symbolKey ?? edge.sourceKey }
                    : {}),
                ...(targetSym?.symbolKey ? { targetKey: targetSym.symbolKey } : {}),
                ...(sourceSym?.file ? { sourceFile: sourceSym.file } : {}),
                ...(targetSym?.file ? { targetFile: targetSym.file } : {}),
                ...(sourceSym?.label ? { sourceLabel: sourceSym.label } : {}),
                ...(targetSym?.label ? { targetLabel: targetSym.label } : {}),
            });
        }
    }

    return {
        adjacencyAvailable: input.adjacency != null,
        targetOwnerInstanceIds,
        edges: [...edgeByKey.values()],
        symbols,
    };
}

export function writeSearchEvalCaptureFile(
    captureDir: string,
    record: SearchEvalCaptureRecord,
): string {
    mkdirSync(captureDir, { recursive: true });
    const slug = record.request.query
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 40) || "query";
    const fileName = `${record.requestId}_${slug}.json`;
    const filePath = path.join(captureDir, fileName);
    const tmpPath = path.join(captureDir, `.${fileName}.${randomUUID()}.tmp`);
    record.captureFile = filePath;
    const data = `${JSON.stringify(record, null, 2)}\n`;
    try {
        writeFileSync(tmpPath, data, { encoding: "utf8", flag: "wx" });
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
            rmSync(tmpPath, { force: true });
        }
        throw error;
    }
    try {
        linkSync(tmpPath, filePath);
    } finally {
        unlinkSync(tmpPath);
    }
    return filePath;
}
