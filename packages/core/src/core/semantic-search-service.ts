import * as crypto from 'crypto';
import type {
    Embedding,
    EmbeddingVector,
} from '../embedding';
import type {
    SemanticSearchCandidateTrace,
    SemanticSearchCandidateTraceOccurrence,
    SemanticSearchDiagnosticRetrieval,
    SemanticSearchCandidateTraceOptions,
    SemanticSearchCandidateTraceStage,
    SemanticSearchCandidateTraceStageName,
    SemanticSearchExecutionResult,
    SemanticSearchRequest,
    SemanticSearchResult,
} from '../types';
import type {
    RetrievalMode,
    ScorePolicy,
    VectorCandidate,
    VectorDatabase,
    VectorFilter,
} from '../vectordb';
import { validateVectorFilter } from '../vectordb/filters';
import type { PublicationLease, PublicationRef } from '../generation/contracts';
import { compareContractStrings } from '../utils/compare-contract-strings';
import {
    annotateAndPreserveTopDenseCandidates,
    fuseVectorCandidatesWithRrf,
    orderVectorCandidateArm,
    vectorCandidateOwnerId,
    VECTOR_CANDIDATE_RRF_K_V1,
    type DenseRankedVectorCandidate,
} from './vector-candidate-fusion';

const MAX_SEMANTIC_SEARCH_TRACE_ENTRIES_PER_STAGE = 160;

type SemanticSearchAuthority = Readonly<{
    acquireCurrentRead: (codebasePath: string) => PublicationLease | null;
    isReadAdmitted: (publication: PublicationRef) => Promise<boolean>;
}>;

type EmbeddingAccess = Readonly<{
    getEmbedding: () => Embedding;
    assertEmbeddingIdentityCurrent: () => void;
}>;

type SemanticSearchServiceConfig = Readonly<{
    getVectorDatabase: () => VectorDatabase;
    embeddingAccess: EmbeddingAccess;
    authority: SemanticSearchAuthority;
    isHybridEnabled: () => boolean;
    canonicalizeCodebasePath: (codebasePath: string) => string;
}>;

function buildSemanticSearchTraceStage(
    stage: SemanticSearchCandidateTraceStageName,
    candidates: readonly VectorCandidate[],
    maxEntries: number,
): SemanticSearchCandidateTraceStage {
    const ordered = stage === 'raw_dense'
        || stage === 'raw_lexical'
        || stage === 'raw_lexical_fallback'
        || stage === 'diagnostic_dense'
        || stage === 'diagnostic_lexical'
        ? orderVectorCandidateArm(candidates)
        : [...candidates];
    const occurrences: SemanticSearchCandidateTraceOccurrence[] = ordered
        .slice(0, maxEntries)
        .map((candidate, index) => ({
            candidateId: candidate.document.id,
            ownerId: vectorCandidateOwnerId(candidate),
            evidenceOccurrenceId: JSON.stringify([candidate.document.id, stage, index + 1]),
            relativePath: candidate.document.relativePath,
            startLine: candidate.document.startLine,
            endLine: candidate.document.endLine,
            language: typeof candidate.document.metadata.language === 'string'
                ? candidate.document.metadata.language
                : 'unknown',
            rank: index + 1,
            score: candidate.score,
        }));
    return {
        stage,
        totalOccurrences: ordered.length,
        uniqueCandidates: new Set(ordered.map((candidate) => candidate.document.id)).size,
        omittedOccurrences: Math.max(0, ordered.length - occurrences.length),
        candidates: occurrences,
    };
}

export function buildSemanticSearchCandidateTrace(input: {
    productDense?: readonly VectorCandidate[];
    productLexical?: readonly VectorCandidate[];
    productLexicalFallback?: readonly VectorCandidate[];
    diagnosticDense?: readonly VectorCandidate[];
    diagnosticLexical?: readonly VectorCandidate[];
    diagnosticLexicalFallback?: readonly VectorCandidate[];
    diagnosticRetrievals: readonly SemanticSearchDiagnosticRetrieval[];
    result: readonly VectorCandidate[];
    hybrid: boolean;
    maxEntries: number;
    productCandidateLimit: number;
    queryEmbeddingSha256: string | null;
    lexicalRequests: SemanticSearchCandidateTrace['lexicalRequests'];
}): SemanticSearchCandidateTrace {
    const stages: SemanticSearchCandidateTraceStage[] = [];
    if (input.productDense) {
        stages.push(buildSemanticSearchTraceStage('raw_dense', input.productDense, input.maxEntries));
    }
    if (input.productLexical) {
        stages.push(buildSemanticSearchTraceStage('raw_lexical', input.productLexical, input.maxEntries));
    }
    if (input.diagnosticDense) {
        stages.push(buildSemanticSearchTraceStage(
            'diagnostic_dense',
            input.diagnosticDense,
            input.maxEntries,
        ));
    }
    if (input.diagnosticLexical) {
        stages.push(buildSemanticSearchTraceStage(
            'diagnostic_lexical',
            input.diagnosticLexical,
            input.maxEntries,
        ));
    }
    if (input.productLexicalFallback) {
        stages.push(buildSemanticSearchTraceStage(
            'raw_lexical_fallback',
            input.productLexicalFallback,
            input.maxEntries,
        ));
    }
    if (input.diagnosticLexicalFallback) {
        stages.push(buildSemanticSearchTraceStage(
            'diagnostic_fallback_lexical',
            input.diagnosticLexicalFallback,
            input.maxEntries,
        ));
    }
    stages.push(buildSemanticSearchTraceStage(
        input.hybrid ? 'core_fusion' : 'core_result',
        input.result,
        input.maxEntries,
    ));

    const resultIds = new Set(input.result.map((candidate) => candidate.document.id));
    const removedIds = [...new Set([
        ...(input.productDense ?? []).map((candidate) => candidate.document.id),
        ...(input.productLexical ?? []).map((candidate) => candidate.document.id),
        ...(input.productLexicalFallback ?? []).map((candidate) => candidate.document.id),
    ])]
        .filter((candidateId) => !resultIds.has(candidateId))
        .sort(compareContractStrings);
    const removals = removedIds.slice(0, input.maxEntries).map((candidateId) => ({
        candidateId,
        afterStage: 'core_fusion' as const,
        reason: 'core_fusion_limit' as const,
    }));
    return {
        schemaVersion: 'semantic_search_candidate_trace_v1',
        maxEntriesPerStage: input.maxEntries,
        productCandidateLimit: input.productCandidateLimit,
        queryEmbeddingSha256: input.queryEmbeddingSha256,
        lexicalRequests: input.lexicalRequests,
        diagnosticRetrievals: [...input.diagnosticRetrievals],
        stages,
        removals,
        omittedRemovals: Math.max(
            0,
            removedIds.length - removals.length,
        ),
    };
}

function hashSemanticSearchQueryEmbedding(vector: readonly number[]): string {
    if (!vector.every(Number.isFinite)) {
        throw new Error('Query embedding contains a non-finite value.');
    }
    return crypto.createHash('sha256').update(JSON.stringify(vector), 'utf8').digest('hex');
}

function hashSemanticSearchLexicalQuery(query: string): string {
    return crypto.createHash('sha256').update(query, 'utf8').digest('hex');
}

type DiagnosticRetrievalOutcome = Readonly<{
    retrieval: SemanticSearchDiagnosticRetrieval;
    candidates?: readonly VectorCandidate[];
}>;

async function retrieveDiagnosticCandidates(input: {
    arm: SemanticSearchDiagnosticRetrieval["arm"];
    requestedLimit: number;
    retrieve: () => Promise<VectorCandidate[]>;
}): Promise<DiagnosticRetrievalOutcome> {
    try {
        return {
            retrieval: {
                arm: input.arm,
                requestedLimit: input.requestedLimit,
                status: 'available',
            },
            candidates: await input.retrieve(),
        };
    } catch {
        return {
            retrieval: {
                arm: input.arm,
                requestedLimit: input.requestedLimit,
                status: 'unavailable',
                failureReason: 'backend_request_failed',
            },
        };
    }
}

function resolveLexicalMatchCapabilities(vectorDatabase: VectorDatabase): {
    supportedModes: readonly ('all_terms' | 'any_terms')[];
    defaultMode: 'all_terms' | 'any_terms' | 'provider_sparse';
} {
    const backend = vectorDatabase.getBackendInfo?.();
    // A backend that exposes no info declares no standardized modes.
    const supportedModes = backend ? backend.lexicalMatchModes : [];
    const defaultMode = backend ? backend.defaultLexicalMatchMode : 'provider_sparse';
    if (defaultMode !== 'provider_sparse' && !supportedModes.includes(defaultMode)) {
        throw new Error(
            `Backend declares default lexical mode '${defaultMode}' without listing it as supported.`,
        );
    }
    return { supportedModes, defaultMode };
}

/**
 * Raised when a request demands a standardized lexical match mode the active
 * vector backend does not declare. Callers must not silently degrade to
 * provider-defined sparse behavior.
 */
export class LexicalRetrievalModeUnsupportedError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'LexicalRetrievalModeUnsupportedError';
    }
}

function normalizeBreadcrumbs(value: unknown): string[] | undefined {
    if (!Array.isArray(value)) return undefined;
    const normalized = value
        .filter((item): item is string => typeof item === 'string')
        .map((item) => item.trim())
        .filter((item) => item.length > 0)
        .slice(0, 2);
    return normalized.length > 0 ? normalized : undefined;
}

function selectLexicalOwnerEvidenceCandidate(
    rankedResult: VectorCandidate,
    lexicalCandidates: readonly VectorCandidate[],
    representativeTerms: readonly string[] | undefined,
): VectorCandidate | undefined {
    const ownerSymbolInstanceId = rankedResult.document.metadata.ownerSymbolInstanceId;
    if (
        typeof ownerSymbolInstanceId !== 'string'
        || ownerSymbolInstanceId.length === 0
        || !representativeTerms
        || representativeTerms.length === 0
    ) {
        return undefined;
    }

    const termCoverage = (candidate: VectorCandidate): number => {
        const content = candidate.document.content.toLowerCase();
        return representativeTerms.reduce((count, term) => (
            term.length > 0 && content.includes(term)
                ? count + 1
                : count
        ), 0);
    };

    const baselineCoverage = termCoverage(rankedResult);
    const minimumRepresentativeCoverage = Math.ceil(representativeTerms.length / 2);
    if (baselineCoverage < minimumRepresentativeCoverage) {
        return undefined;
    }

    const ownerId = vectorCandidateOwnerId(rankedResult);
    let best = rankedResult;
    let bestCoverage = baselineCoverage;
    for (const candidate of orderVectorCandidateArm(lexicalCandidates)) {
        if (vectorCandidateOwnerId(candidate) !== ownerId) continue;
        const coverage = termCoverage(candidate);
        if (coverage > bestCoverage) {
            best = candidate;
            bestCoverage = coverage;
        }
    }

    return best.document.id === rankedResult.document.id ? undefined : best;
}

function toSemanticSearchResult(
    result: DenseRankedVectorCandidate,
    backendScoreKind: 'dense_similarity' | 'lexical_rank' | 'rrf_fusion',
    evidenceCandidate?: VectorCandidate,
): SemanticSearchResult {
    return {
        candidateId: result.document.id,
        content: result.document.content,
        relativePath: result.document.relativePath,
        startLine: result.document.startLine,
        endLine: result.document.endLine,
        ...(evidenceCandidate ? {
            evidenceContent: evidenceCandidate.document.content,
            evidenceStartLine: evidenceCandidate.document.startLine,
            evidenceEndLine: evidenceCandidate.document.endLine,
        } : {}),
        startByte: typeof result.document.metadata.startByte === 'number'
            ? result.document.metadata.startByte
            : undefined,
        endByte: typeof result.document.metadata.endByte === 'number'
            ? result.document.metadata.endByte
            : undefined,
        language: result.document.metadata.language || 'unknown',
        score: result.score,
        breadcrumbs: normalizeBreadcrumbs(result.document.metadata.breadcrumbs),
        indexedAt: typeof result.document.metadata.indexedAt === 'string'
            ? result.document.metadata.indexedAt
            : undefined,
        symbolId: typeof result.document.metadata.symbolId === 'string'
            ? result.document.metadata.symbolId
            : undefined,
        symbolLabel: typeof result.document.metadata.symbolLabel === 'string'
            ? result.document.metadata.symbolLabel
            : undefined,
        symbolKind: typeof result.document.metadata.symbolKind === 'string'
            ? result.document.metadata.symbolKind
            : undefined,
        ownerSymbolKey: typeof result.document.metadata.ownerSymbolKey === 'string'
            ? result.document.metadata.ownerSymbolKey
            : undefined,
        ownerSymbolInstanceId: typeof result.document.metadata.ownerSymbolInstanceId === 'string'
            ? result.document.metadata.ownerSymbolInstanceId
            : undefined,
        backendScore: result.score,
        backendScoreKind,
        ...(typeof result.denseTopRank === 'number' ? { denseTopRank: result.denseTopRank } : {}),
    };
}

export class SemanticSearchService {
    private readonly getVectorDatabase: () => VectorDatabase;
    private readonly embeddingAccess: EmbeddingAccess;
    private readonly authority: SemanticSearchAuthority;
    private readonly isHybridEnabled: () => boolean;
    private readonly canonicalizeCodebasePath: (codebasePath: string) => string;

    constructor(config: SemanticSearchServiceConfig) {
        this.getVectorDatabase = config.getVectorDatabase;
        this.embeddingAccess = config.embeddingAccess;
        this.authority = config.authority;
        this.isHybridEnabled = config.isHybridEnabled;
        this.canonicalizeCodebasePath = config.canonicalizeCodebasePath;
    }

    async search(
        requestOrCodebasePath: SemanticSearchRequest | string,
        query?: string,
        topK: number = 5,
        threshold: number = 0.5,
        filter?: VectorFilter,
    ): Promise<SemanticSearchResult[]> {
        const request = this.normalizeRequest(
            requestOrCodebasePath,
            query,
            topK,
            threshold,
            filter,
        );
        const codebasePath = this.resolveRequest(request).codebasePath;
        const lease = this.authority.acquireCurrentRead(codebasePath);
        if (!lease) return [];
        try {
            return await this.searchWithPublication(
                lease,
                request,
                undefined,
                topK,
                threshold,
                filter,
            );
        } finally {
            lease.release();
        }
    }

    async searchInPublication(
        publication: PublicationRef,
        request: SemanticSearchRequest,
    ): Promise<SemanticSearchResult[]> {
        return this.searchWithPublication(publication, request, undefined, 5, 0.5, undefined);
    }

    async searchWithCandidateTraceInPublication(
        publication: PublicationRef,
        request: SemanticSearchRequest,
        maxEntriesPerStage: number,
        options: SemanticSearchCandidateTraceOptions = {},
    ): Promise<SemanticSearchExecutionResult> {
        this.assertCandidateTraceOptions(maxEntriesPerStage, options);
        let candidateTrace: SemanticSearchCandidateTrace | undefined;
        let diagnosticCandidateArms: SemanticSearchExecutionResult['diagnosticCandidateArms'];
        const results = await this.searchWithPublication(
            publication,
            request,
            undefined,
            5,
            0.5,
            undefined,
            (trace) => {
                candidateTrace = trace;
            },
            maxEntriesPerStage,
            options,
            (arms) => {
                diagnosticCandidateArms = arms;
            },
        );
        if (!candidateTrace) {
            throw new Error('Candidate trace was not produced for the semantic search.');
        }
        return {
            results,
            candidateTrace,
            ...(diagnosticCandidateArms ? { diagnosticCandidateArms } : {}),
        };
    }

    private assertCandidateTraceOptions(
        maxEntriesPerStage: number,
        options: SemanticSearchCandidateTraceOptions,
    ): void {
        if (
            !Number.isSafeInteger(maxEntriesPerStage)
            || maxEntriesPerStage < 1
            || maxEntriesPerStage > MAX_SEMANTIC_SEARCH_TRACE_ENTRIES_PER_STAGE
        ) {
            throw new Error(
                `Candidate trace maxEntriesPerStage must be an integer from 1 through ${MAX_SEMANTIC_SEARCH_TRACE_ENTRIES_PER_STAGE}.`,
            );
        }
        if (
            options.diagnosticCandidateLimit !== undefined
            && (
                !Number.isSafeInteger(options.diagnosticCandidateLimit)
                || options.diagnosticCandidateLimit < 1
                || options.diagnosticCandidateLimit > maxEntriesPerStage
            )
        ) {
            throw new Error(
                `Diagnostic candidate limit must be an integer from 1 through maxEntriesPerStage (${maxEntriesPerStage}).`,
            );
        }
        if (
            options.lexicalFallbackTerms !== undefined
            && (
                options.captureLexicalFallback !== true
                || options.lexicalFallbackTerms.length < 1
                || options.lexicalFallbackTerms.length > 8
                || options.lexicalFallbackTerms.some((term) => (
                    typeof term !== 'string'
                    || term.length === 0
                    || term !== term.trim()
                ))
            )
        ) {
            throw new Error(
                'Lexical fallback terms require fallback capture and 1 through 8 non-empty canonical terms.',
            );
        }
    }

    private async searchWithPublication(
        publication: PublicationRef | undefined,
        requestOrCodebasePath: SemanticSearchRequest | string,
        query?: string,
        topK: number = 5,
        threshold: number = 0.5,
        filter?: VectorFilter,
        candidateTraceConsumer?: (trace: SemanticSearchCandidateTrace) => void,
        candidateTraceMaxEntries = MAX_SEMANTIC_SEARCH_TRACE_ENTRIES_PER_STAGE,
        candidateTraceOptions: SemanticSearchCandidateTraceOptions = {},
        diagnosticCandidateArmsConsumer?: (
            arms: NonNullable<SemanticSearchExecutionResult['diagnosticCandidateArms']>,
        ) => void,
    ): Promise<SemanticSearchResult[]> {
        const request = this.normalizeRequest(
            requestOrCodebasePath,
            query,
            topK,
            threshold,
            filter,
        );
        const resolvedRequest = this.resolveRequest(request);
        const signal = resolvedRequest.signal;
        signal?.throwIfAborted();
        const codebasePath = resolvedRequest.codebasePath;
        const diagnosticCandidateRetrievalLimit = candidateTraceConsumer
            ? Math.max(
                resolvedRequest.topK,
                candidateTraceOptions.diagnosticCandidateLimit ?? resolvedRequest.topK,
            )
            : resolvedRequest.topK;
        const vectorDatabase = this.getVectorDatabase();
        const hybridCollection = this.isHybridEnabled();
        const isSparseOnly = resolvedRequest.retrievalMode === 'lexical' && hybridCollection;
        const isHybrid = resolvedRequest.retrievalMode === 'hybrid' && hybridCollection;
        const lexicalCapabilities = resolveLexicalMatchCapabilities(vectorDatabase);
        const requestedMatchMode = resolvedRequest.lexicalMatchMode;
        if (requestedMatchMode && !lexicalCapabilities.supportedModes.includes(requestedMatchMode)) {
            const backend = vectorDatabase.getBackendInfo?.();
            throw new LexicalRetrievalModeUnsupportedError(
                `Lexical match mode '${requestedMatchMode}' is not supported by the ${backend?.provider ?? 'unknown'} backend.`,
            );
        }
        // Effective mode drives the primary request, candidate traces, and
        // diagnostic fallback eligibility -- never the backend-derived value.
        const effectivePrimaryMatchMode = requestedMatchMode
            ?? lexicalCapabilities.defaultMode;
        const productLexicalFallbackTerms = resolvedRequest.lexicalFallbackTerms;
        const productLexicalFallbackEligible = effectivePrimaryMatchMode === 'all_terms'
            && lexicalCapabilities.supportedModes.includes('any_terms')
            && (isSparseOnly || isHybrid)
            && productLexicalFallbackTerms !== undefined
            && productLexicalFallbackTerms.length > 0;
        const productLexicalFallbackQuery = productLexicalFallbackTerms?.join(' ')
            ?? resolvedRequest.query;
        const captureLexicalFallback = candidateTraceOptions.captureLexicalFallback === true
            && effectivePrimaryMatchMode === 'all_terms'
            && (isSparseOnly || isHybrid);
        const diagnosticLexicalFallbackTerms = candidateTraceOptions.lexicalFallbackTerms;
        const diagnosticLexicalFallbackQuery = diagnosticLexicalFallbackTerms?.join(' ')
            ?? productLexicalFallbackQuery;
        const canonicalRoot = this.canonicalizeCodebasePath(codebasePath);
        const admittedPublication = publication
            && publication.publication.canonicalRoot === canonicalRoot
            && await this.authority.isReadAdmitted(publication)
            ? publication
            : null;

        signal?.throwIfAborted();
        if (!admittedPublication) {
            console.log(
                `[Context] ⚠️  No admitted Publication exists for '${codebasePath}'. Please index the codebase first.`,
            );
            candidateTraceConsumer?.(buildSemanticSearchCandidateTrace({
                ...(isSparseOnly ? { productLexical: [] } : { productDense: [] }),
                ...(isHybrid ? { productLexical: [] } : {}),
                diagnosticRetrievals: [],
                result: [],
                hybrid: isHybrid,
                maxEntries: candidateTraceMaxEntries,
                productCandidateLimit: resolvedRequest.topK,
                queryEmbeddingSha256: null,
                lexicalRequests: [],
            }));
            return [];
        }

        const collectionName = admittedPublication.publication.vector.collectionName;
        // Native providers may not support per-request interruption. Keep the
        // publication read alive until the operation settles, then stop here.
        const retrieveDense: typeof vectorDatabase.retrieveDense = async (collection, request) => {
            signal?.throwIfAborted();
            try { return await vectorDatabase.retrieveDense(collection, { ...request, ...(signal ? { signal } : {}) }); }
            finally { signal?.throwIfAborted(); }
        };
        const retrieveLexical: typeof vectorDatabase.retrieveLexical = async (collection, request) => {
            signal?.throwIfAborted();
            try { return await vectorDatabase.retrieveLexical(collection, { ...request, ...(signal ? { signal } : {}) }); }
            finally { signal?.throwIfAborted(); }
        };

        if (isSparseOnly) {
            const productSearchResults = await retrieveLexical(collectionName, {
                query: resolvedRequest.query,
                limit: resolvedRequest.topK,
                filter: resolvedRequest.filter,
                ...(effectivePrimaryMatchMode !== 'provider_sparse'
                    ? { matchMode: effectivePrimaryMatchMode }
                    : {}),
            });
            const productLexicalFallbackAttempted = productSearchResults.length < resolvedRequest.topK
                && productLexicalFallbackEligible;
            let productLexicalFallback: VectorCandidate[] = [];
            if (productLexicalFallbackAttempted) {
                try {
                    productLexicalFallback = await retrieveLexical(collectionName, {
                        query: productLexicalFallbackQuery,
                        limit: resolvedRequest.topK,
                        filter: resolvedRequest.filter,
                        matchMode: 'any_terms',
                    });
                } catch (error) {
                    signal?.throwIfAborted();
                    console.warn(
                        '[Context] Lexical fallback retrieval failed; preserving the primary lexical result.',
                        error,
                    );
                }
            }
            const productResults = productLexicalFallback.length > 0
                ? fuseVectorCandidatesWithRrf({
                    dense: [],
                    lexical: productSearchResults.slice(0, resolvedRequest.topK),
                    lexicalFallback: productLexicalFallback.slice(0, resolvedRequest.topK),
                    lexicalFallbackLimit: resolvedRequest.topK,
                    k: VECTOR_CANDIDATE_RRF_K_V1,
                    limit: resolvedRequest.topK,
                })
                : productSearchResults.slice(0, resolvedRequest.topK);
            const diagnosticRequests: Array<Promise<DiagnosticRetrievalOutcome>> = [];
            if (diagnosticCandidateRetrievalLimit > resolvedRequest.topK) {
                diagnosticRequests.push(retrieveDiagnosticCandidates({
                    arm: 'precise_lexical',
                    requestedLimit: diagnosticCandidateRetrievalLimit,
                    retrieve: () => retrieveLexical(collectionName, {
                        query: resolvedRequest.query,
                        limit: diagnosticCandidateRetrievalLimit,
                        filter: resolvedRequest.filter,
                        ...(effectivePrimaryMatchMode !== 'provider_sparse'
                            ? { matchMode: effectivePrimaryMatchMode }
                            : {}),
                    }),
                }));
            }
            if (captureLexicalFallback) {
                diagnosticRequests.push(retrieveDiagnosticCandidates({
                    arm: 'fallback_lexical',
                    requestedLimit: diagnosticCandidateRetrievalLimit,
                    retrieve: () => retrieveLexical(collectionName, {
                        query: diagnosticLexicalFallbackQuery,
                        limit: diagnosticCandidateRetrievalLimit,
                        filter: resolvedRequest.filter,
                        matchMode: 'any_terms',
                    }),
                }));
            }
            const diagnosticOutcomes = await Promise.all(diagnosticRequests);
            signal?.throwIfAborted();
            const diagnosticLexical = diagnosticOutcomes.find(
                (outcome) => outcome.retrieval.arm === 'precise_lexical',
            )?.candidates;
            const diagnosticLexicalFallback = diagnosticOutcomes.find(
                (outcome) => outcome.retrieval.arm === 'fallback_lexical',
            )?.candidates;
            diagnosticCandidateArmsConsumer?.({
                ...(
                    diagnosticCandidateRetrievalLimit > resolvedRequest.topK
                        ? diagnosticLexical
                            ? {
                                preciseLexical: diagnosticLexical.map((result) => (
                                    toSemanticSearchResult(result, 'lexical_rank')
                                )),
                            }
                            : {}
                        : {
                            preciseLexical: productSearchResults.map((result) => (
                                toSemanticSearchResult(result, 'lexical_rank')
                            )),
                        }
                ),
                ...(diagnosticLexicalFallback
                    ? {
                        fallbackLexical: diagnosticLexicalFallback.map((result) => (
                            toSemanticSearchResult(result, 'lexical_rank')
                        )),
                    }
                    : {}),
            });
            const traceFallbackTerms = productLexicalFallbackAttempted
                ? productLexicalFallbackTerms
                : diagnosticLexicalFallbackTerms;
            const traceFallbackQuery = productLexicalFallbackAttempted
                ? productLexicalFallbackQuery
                : diagnosticLexicalFallbackQuery;
            candidateTraceConsumer?.(buildSemanticSearchCandidateTrace({
                productLexical: productSearchResults.slice(0, resolvedRequest.topK),
                ...(productLexicalFallback.length > 0
                    ? { productLexicalFallback: productLexicalFallback.slice(0, resolvedRequest.topK) }
                    : {}),
                ...(diagnosticLexical ? { diagnosticLexical } : {}),
                ...(diagnosticLexicalFallback ? { diagnosticLexicalFallback } : {}),
                diagnosticRetrievals: diagnosticOutcomes.map((outcome) => outcome.retrieval),
                result: productResults,
                hybrid: false,
                maxEntries: candidateTraceMaxEntries,
                productCandidateLimit: resolvedRequest.topK,
                queryEmbeddingSha256: null,
                lexicalRequests: [{
                    role: 'primary',
                    querySha256: hashSemanticSearchLexicalQuery(resolvedRequest.query),
                    matchMode: effectivePrimaryMatchMode,
                }, ...((productLexicalFallbackAttempted || captureLexicalFallback) ? [{
                    role: 'fallback_or' as const,
                    querySha256: hashSemanticSearchLexicalQuery(traceFallbackQuery),
                    matchMode: 'any_terms' as const,
                    ...(traceFallbackTerms ? { terms: [...traceFallbackTerms] } : {}),
                }] : [])],
            }));
            return productResults.map((result) => (
                toSemanticSearchResult(
                    result,
                    productLexicalFallback.length > 0 ? 'rrf_fusion' : 'lexical_rank',
                )
            ));
        }

        const embedding = this.embeddingAccess.getEmbedding();
        this.embeddingAccess.assertEmbeddingIdentityCurrent();
        signal?.throwIfAborted();
        let queryEmbedding: EmbeddingVector;
        try { queryEmbedding = await embedding.embedQuery(resolvedRequest.query, signal); }
        finally { signal?.throwIfAborted(); }
        this.embeddingAccess.assertEmbeddingIdentityCurrent();

        if (isHybrid) {
            const hybridRequests = [
                retrieveDense(collectionName, {
                    vector: queryEmbedding.vector,
                    limit: resolvedRequest.topK,
                    filter: resolvedRequest.filter,
                }),
                retrieveLexical(collectionName, {
                    query: resolvedRequest.query,
                    limit: resolvedRequest.topK,
                    filter: resolvedRequest.filter,
                    ...(effectivePrimaryMatchMode !== 'provider_sparse'
                        ? { matchMode: effectivePrimaryMatchMode }
                        : {}),
                }),
            ] as const;
            let productDenseCandidates: VectorCandidate[];
            let productLexicalCandidates: VectorCandidate[];
            try {
                [productDenseCandidates, productLexicalCandidates] = await Promise.all(hybridRequests);
            } catch (error) {
                // The other arm still owns its publication read until it settles.
                await Promise.allSettled(hybridRequests);
                signal?.throwIfAborted();
                throw error;
            }
            signal?.throwIfAborted();
            const productLexicalFallbackAttempted = productLexicalCandidates.length < resolvedRequest.topK
                && productLexicalFallbackEligible;
            let productLexicalFallback: VectorCandidate[] = [];
            if (productLexicalFallbackAttempted) {
                try {
                    productLexicalFallback = await retrieveLexical(collectionName, {
                        query: productLexicalFallbackQuery,
                        limit: resolvedRequest.topK,
                        filter: resolvedRequest.filter,
                        matchMode: 'any_terms',
                    });
                } catch (error) {
                    signal?.throwIfAborted();
                    console.warn(
                        '[Context] Hybrid lexical fallback retrieval failed; preserving dense retrieval.',
                        error,
                    );
                }
            }
            const searchResults = fuseVectorCandidatesWithRrf({
                dense: productDenseCandidates.slice(0, resolvedRequest.topK),
                lexical: productLexicalCandidates.slice(0, resolvedRequest.topK),
                lexicalFallback: productLexicalFallback.slice(0, resolvedRequest.topK),
                lexicalFallbackLimit: resolvedRequest.topK,
                k: VECTOR_CANDIDATE_RRF_K_V1,
                limit: resolvedRequest.topK,
            });

            const diagnosticRequests: Array<Promise<DiagnosticRetrievalOutcome>> = [];
            if (diagnosticCandidateRetrievalLimit > resolvedRequest.topK) {
                diagnosticRequests.push(
                    retrieveDiagnosticCandidates({
                        arm: 'dense',
                        requestedLimit: diagnosticCandidateRetrievalLimit,
                        retrieve: () => retrieveDense(collectionName, {
                            vector: queryEmbedding.vector,
                            limit: diagnosticCandidateRetrievalLimit,
                            filter: resolvedRequest.filter,
                        }),
                    }),
                    retrieveDiagnosticCandidates({
                        arm: 'precise_lexical',
                        requestedLimit: diagnosticCandidateRetrievalLimit,
                        retrieve: () => retrieveLexical(collectionName, {
                            query: resolvedRequest.query,
                            limit: diagnosticCandidateRetrievalLimit,
                            filter: resolvedRequest.filter,
                            ...(effectivePrimaryMatchMode !== 'provider_sparse'
                                ? { matchMode: effectivePrimaryMatchMode }
                                : {}),
                        }),
                    }),
                );
            }
            if (captureLexicalFallback) {
                diagnosticRequests.push(retrieveDiagnosticCandidates({
                    arm: 'fallback_lexical',
                    requestedLimit: diagnosticCandidateRetrievalLimit,
                    retrieve: () => retrieveLexical(collectionName, {
                        query: diagnosticLexicalFallbackQuery,
                        limit: diagnosticCandidateRetrievalLimit,
                        filter: resolvedRequest.filter,
                        matchMode: 'any_terms',
                    }),
                }));
            }
            const diagnosticOutcomes = await Promise.all(diagnosticRequests);
            signal?.throwIfAborted();
            const diagnosticDense = diagnosticOutcomes.find(
                (outcome) => outcome.retrieval.arm === 'dense',
            )?.candidates;
            const diagnosticLexical = diagnosticOutcomes.find(
                (outcome) => outcome.retrieval.arm === 'precise_lexical',
            )?.candidates;
            const diagnosticLexicalFallback = diagnosticOutcomes.find(
                (outcome) => outcome.retrieval.arm === 'fallback_lexical',
            )?.candidates;
            diagnosticCandidateArmsConsumer?.({
                ...(
                    diagnosticCandidateRetrievalLimit > resolvedRequest.topK
                        ? {
                            ...(diagnosticDense
                                ? {
                                    dense: diagnosticDense.map((result) => (
                                        toSemanticSearchResult(result, 'dense_similarity')
                                    )),
                                }
                                : {}),
                            ...(diagnosticLexical
                                ? {
                                    preciseLexical: diagnosticLexical.map((result) => (
                                        toSemanticSearchResult(result, 'lexical_rank')
                                    )),
                                }
                                : {}),
                        }
                        : {
                            dense: productDenseCandidates.map((result) => (
                                toSemanticSearchResult(result, 'dense_similarity')
                            )),
                            preciseLexical: productLexicalCandidates.map((result) => (
                                toSemanticSearchResult(result, 'lexical_rank')
                            )),
                        }
                ),
                ...(diagnosticLexicalFallback
                    ? {
                        fallbackLexical: diagnosticLexicalFallback.map((result) => (
                            toSemanticSearchResult(result, 'lexical_rank')
                        )),
                    }
                    : {}),
            });
            const traceFallbackTerms = productLexicalFallbackAttempted
                ? productLexicalFallbackTerms
                : diagnosticLexicalFallbackTerms;
            const traceFallbackQuery = productLexicalFallbackAttempted
                ? productLexicalFallbackQuery
                : diagnosticLexicalFallbackQuery;
            candidateTraceConsumer?.(buildSemanticSearchCandidateTrace({
                productDense: productDenseCandidates.slice(0, resolvedRequest.topK),
                productLexical: productLexicalCandidates.slice(0, resolvedRequest.topK),
                ...(productLexicalFallback.length > 0
                    ? { productLexicalFallback: productLexicalFallback.slice(0, resolvedRequest.topK) }
                    : {}),
                ...(diagnosticDense ? { diagnosticDense } : {}),
                ...(diagnosticLexical ? { diagnosticLexical } : {}),
                ...(diagnosticLexicalFallback ? { diagnosticLexicalFallback } : {}),
                diagnosticRetrievals: diagnosticOutcomes.map((outcome) => outcome.retrieval),
                result: searchResults,
                hybrid: true,
                maxEntries: candidateTraceMaxEntries,
                productCandidateLimit: resolvedRequest.topK,
                queryEmbeddingSha256: hashSemanticSearchQueryEmbedding(queryEmbedding.vector),
                lexicalRequests: [{
                    role: 'primary',
                    querySha256: hashSemanticSearchLexicalQuery(resolvedRequest.query),
                    matchMode: effectivePrimaryMatchMode,
                }, ...((productLexicalFallbackAttempted || captureLexicalFallback) ? [{
                    role: 'fallback_or' as const,
                    querySha256: hashSemanticSearchLexicalQuery(traceFallbackQuery),
                    matchMode: 'any_terms' as const,
                    ...(traceFallbackTerms ? { terms: [...traceFallbackTerms] } : {}),
                }] : [])],
            }));
            const lexicalEvidenceCandidates = [...productLexicalCandidates, ...productLexicalFallback];
            const enrichedSearchResults = request.onDenseReserves ? annotateAndPreserveTopDenseCandidates({
                fused: searchResults,
                dense: productDenseCandidates,
                k: VECTOR_CANDIDATE_RRF_K_V1,
                topK: resolvedRequest.topK,
            }) : searchResults;
            const results = enrichedSearchResults.map((result) => (
                toSemanticSearchResult(
                    result,
                    'rrf_fusion',
                    selectLexicalOwnerEvidenceCandidate(
                        result,
                        lexicalEvidenceCandidates,
                        productLexicalFallbackTerms,
                    ),
                )
            ));
            // Only the adaptive reranker consumes the appended candidates. The
            // public result and candidate trace describe the same fused cut.
            request.onDenseReserves?.(results.splice(searchResults.length));
            return results;
        }

        const denseThreshold = resolvedRequest.scorePolicy.kind === 'dense_similarity_min'
            ? resolvedRequest.scorePolicy.min
            : undefined;
        const productSearchResults = await retrieveDense(collectionName, {
            vector: queryEmbedding.vector,
            limit: resolvedRequest.topK,
            minimumScore: denseThreshold,
            filter: resolvedRequest.filter,
        });
        const productResults = productSearchResults.slice(0, resolvedRequest.topK);
        const diagnosticOutcome = diagnosticCandidateRetrievalLimit > resolvedRequest.topK
            ? await retrieveDiagnosticCandidates({
                arm: 'dense',
                requestedLimit: diagnosticCandidateRetrievalLimit,
                retrieve: () => retrieveDense(collectionName, {
                    vector: queryEmbedding.vector,
                    limit: diagnosticCandidateRetrievalLimit,
                    minimumScore: denseThreshold,
                    filter: resolvedRequest.filter,
                }),
            })
            : undefined;
        signal?.throwIfAborted();
        const diagnosticDense = diagnosticOutcome?.candidates;
        diagnosticCandidateArmsConsumer?.(
            diagnosticOutcome
                ? diagnosticDense
                    ? {
                        dense: diagnosticDense.map((result) => (
                            toSemanticSearchResult(result, 'dense_similarity')
                        )),
                    }
                    : {}
                : {
                    dense: productSearchResults.map((result) => (
                        toSemanticSearchResult(result, 'dense_similarity')
                    )),
                },
        );
        candidateTraceConsumer?.(buildSemanticSearchCandidateTrace({
            productDense: productSearchResults.slice(0, resolvedRequest.topK),
            ...(diagnosticDense ? { diagnosticDense } : {}),
            diagnosticRetrievals: diagnosticOutcome ? [diagnosticOutcome.retrieval] : [],
            result: productResults,
            hybrid: false,
            maxEntries: candidateTraceMaxEntries,
            productCandidateLimit: resolvedRequest.topK,
            queryEmbeddingSha256: hashSemanticSearchQueryEmbedding(queryEmbedding.vector),
            lexicalRequests: [],
        }));
        const results = productResults.map((result) => (
            toSemanticSearchResult(result, 'dense_similarity')
        ));
        return results;
    }

    private normalizeRequest(
        requestOrCodebasePath: SemanticSearchRequest | string,
        query?: string,
        topK: number = 5,
        threshold: number = 0.5,
        filter?: VectorFilter,
    ): SemanticSearchRequest {
        if (typeof requestOrCodebasePath !== 'string') return requestOrCodebasePath;
        return {
            codebasePath: requestOrCodebasePath,
            query: query ?? '',
            topK,
            filter,
            ...(threshold > 0
                ? {
                    retrievalMode: 'dense',
                    scorePolicy: { kind: 'dense_similarity_min', min: threshold } as const,
                }
                : {
                    scorePolicy: { kind: 'topk_only' } as const,
                }),
        };
    }

    private resolveRequest(request: SemanticSearchRequest): Omit<
        Required<SemanticSearchRequest>,
        'filter' | 'lexicalMatchMode' | 'lexicalFallbackTerms' | 'signal' | 'onDenseReserves'
    > & {
        filter?: VectorFilter;
        signal?: AbortSignal;
        lexicalMatchMode?: 'all_terms' | 'any_terms';
        lexicalFallbackTerms?: string[];
        retrievalMode: RetrievalMode;
        scorePolicy: ScorePolicy;
    } {
        const hybridEnabled = this.isHybridEnabled();
        const retrievalMode = request.retrievalMode ?? (hybridEnabled ? 'hybrid' : 'dense');
        const scorePolicy = request.scorePolicy ?? (retrievalMode === 'dense'
            ? { kind: 'dense_similarity_min', min: 0.5 }
            : { kind: 'topk_only' });

        if (
            request.retrievalMode !== undefined
            && retrievalMode !== 'dense'
            && !hybridEnabled
        ) {
            throw new Error(
                `${retrievalMode} retrieval requires hybrid search support, but HYBRID_MODE is disabled.`,
            );
        }
        if (retrievalMode !== 'dense' && scorePolicy.kind === 'dense_similarity_min') {
            throw new Error(
                `Dense similarity threshold score policy is invalid for ${retrievalMode} retrieval.`,
            );
        }
        if (retrievalMode === 'dense' && request.lexicalMatchMode !== undefined) {
            throw new Error(
                'lexicalMatchMode is invalid for dense retrieval; it applies only to lexical or hybrid retrieval.',
            );
        }
        if (retrievalMode === 'dense' && request.lexicalFallbackTerms !== undefined) {
            throw new Error(
                'lexicalFallbackTerms is invalid for dense retrieval; it applies only to lexical or hybrid retrieval.',
            );
        }
        if (
            request.lexicalFallbackTerms !== undefined
            && (
                request.lexicalFallbackTerms.length < 1
                || request.lexicalFallbackTerms.length > 8
                || request.lexicalFallbackTerms.some((term) => (
                    typeof term !== 'string'
                    || term.length === 0
                    || term !== term.trim()
                    || term !== term.toLowerCase()
                ))
            )
        ) {
            throw new Error(
                'lexicalFallbackTerms must contain 1 through 8 non-empty lowercase canonical terms.',
            );
        }
        return {
            codebasePath: request.codebasePath,
            ...(request.signal ? { signal: request.signal } : {}),
            query: request.query,
            topK: request.topK ?? 5,
            retrievalMode,
            lexicalMatchMode: request.lexicalMatchMode,
            ...(request.lexicalFallbackTerms !== undefined
                ? { lexicalFallbackTerms: [...request.lexicalFallbackTerms] }
                : {}),
            filter: request.filter === undefined
                ? undefined
                : validateVectorFilter(request.filter),
            scorePolicy,
        };
    }
}
