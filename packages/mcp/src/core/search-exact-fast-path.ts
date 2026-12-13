import { invocationJsonHeadroom } from "../telemetry/invocation.js";
import {
    hasFaithfulUtf8,
    selectVerifiedSymbolExcerpt,
    type SearchValidatedReferenceTarget,
} from "./search-evidence-composer.js";
import { buildExactRegistryGroupResult } from "./search-group-results.js";
import {
    perfSpan,
    summarizePublishedStructuralAnalysis,
    type JsonNavigationStore,
    type SymbolRecord,
    type SymbolRegistry,
} from "@satori-code/core";
import {
    buildVerifiedRelationshipAttachment,
    isRelationshipEligibleSymbolKind,
    queryExplicitSearchRelationships,
    queryFastReferencePeers,
    type SearchRelationshipEvidenceAttachment,
} from "./search-relationship-evidence.js";
import {
    SEARCH_CHANGED_FIRST_MAX_CHANGED_FILES,
    SEARCH_GROUPED_DEBUG_RESPONSE_MAX_UTF8_BYTES,
    SEARCH_GROUPED_RESPONSE_MAX_UTF8_BYTES,
    SEARCH_RERANK_DOC_MAX_CHARS,
    SEARCH_RERANK_DOC_MAX_LINES,
    SEARCH_RERANK_INPUT_MAX_UTF8_BYTES,
    SEARCH_RERANK_MAX_SUPPLEMENTAL_CHUNKS_PER_FAMILY,
    SEARCH_RERANK_TOP_K,
    SEARCH_RRF_K,
    type SearchGroupBy,
    type SearchResultMode,
    type SearchScope,
} from "./search-constants.js";
import { resolveFrozenSearchResultLimit } from "./search-policy.js";
import { classifyPathCategory } from "./search-ranking-policy.js";
import { buildExactRegistryHitEnvelope, buildHydratedExactSource, resolveHydrateExact } from "./search-exact-registry-hit.js";
import type { FinalizedSearchResults } from "./search-result-finalization.js";
import type { SearchQueryPlan } from "./search-lexical-scoring.js";
import type { ParsedSearchOperators } from "./search-query-planning.js";
import type { SearchQuerySupport } from "./search-query-support.js";
import {
    readCurrentSourceEvidence,
    sliceHashMatchedCurrentSourceSymbolContent,
    validateCurrentSourceSymbolSpansWithEvidence,
} from "./current-source-symbols.js";
import type {
    SearchDebugHint,
    SearchFreshnessSummary,
    SearchReadinessDebugHint,
    SearchResponseHints,
    SearchResponseEnvelope,
} from "./search-types.js";
import type { FreshnessDecision } from "./sync.js";
import type { CompletionProbeDebugHint } from "./tracked-root-readiness.js";
import { buildSearchDebugSummary, buildSearchGroupPreview } from "./search-response-helpers.js";
import { WARNING_CODES } from "./warnings.js";
import type { RequestedSearchSubdirectory } from "./search-requested-scope.js";
import { createSearchCandidateSurvivalTrace } from "./search-candidate-survival.js";
import type {
    RelationshipBackedCallGraphInput,
    RelationshipBackedCallGraphResult,
} from "./relationship-backed-call-graph.js";
import {
    findExactRegistryMatch,
    canResolveRegistryQuery,
    type ExactRegistryLookupDebug,
    type ExactRegistryLookupReason,
} from "./search/exact-registry.js";

type ChangedFilesState = {
    available: boolean;
    files: Set<string>;
};

type CallGraphUnavailableReason = "missing_symbol" | "stale_symbol_ref" | "unsupported_language" | "missing_relationship_navigation" | "incompatible_relationship_navigation" | "missing_symbol_registry" | "incompatible_symbol_registry";

type RegistryManifestState =
    | {
        status: "ok";
        registry: SymbolRegistry;
        manifestHash: string;
    }
    | {
        status: "missing" | "incompatible";
        reason: string;
    };

type NavigationState = {
    relationshipReady: boolean;
    relationshipBuiltAt?: string;
    relationshipUnavailableReason?: CallGraphUnavailableReason;
    warning?: string;
};

export type SearchExactFastPathInput = {
    absolutePath: string;
    effectiveRoot: string;
    requestedSubdirectory: RequestedSearchSubdirectory | null;
    query: string;
    scope: SearchScope;
    groupBy: SearchGroupBy;
    resultMode: SearchResultMode;
    limit: number;
    disclosureLimit: number;
    includeResultIndex: boolean;
    hydrateExact?: boolean;
    sourceExcerpts?: boolean;
    debugMode: "none" | "summary" | "ranking" | "freshness" | "full";
    rankingMode: "default" | "auto_changed_first";
    semanticQuery: string;
    parsedOperators: ParsedSearchOperators;
    queryPlan: SearchQueryPlan;
    freshnessDecision: FreshnessDecision;
    freshnessSummary: SearchFreshnessSummary;
    proofDebugHint?: CompletionProbeDebugHint;
    partialIndexSearchWarnings: string[];
    phaseTimings: NonNullable<SearchDebugHint["phaseTimingsMs"]>;
    readiness: SearchReadinessDebugHint;
    candidateLimit: number;
    maxAttempts: number;
    operatorSummary: SearchDebugHint["operatorSummary"];
    filterSummary: SearchDebugHint["filterSummary"];
    changedFilesState: ChangedFilesState;
    observedChangedFilesState: ChangedFilesState;
    debugChangedFilesState?: ChangedFilesState;
    changedFilesCount: number;
    changedFilesBoostSkippedForLargeChangeSet: boolean;
    dirtyFilesNotFreshened: boolean;
    rankingProvenance: SearchDebugHint["rankingProvenance"];
    previewMaxBytes: number;
    navigationAuthority: "valid" | "unavailable";
};

type SearchExactFastPathHandled = {
    kind: "handled";
    exactRegistryDebug: ExactRegistryLookupDebug;
    searchSymbolRegistry: SymbolRegistry;
    searchSymbolRegistryManifestHash: string;
    exactRegistryFallbackForTrackedLexical: boolean;
    finalized: FinalizedSearchResults;
    hydratedExactSource?: ReturnType<typeof buildHydratedExactSource>;
    sourceExcerpt?: ReturnType<typeof selectVerifiedSymbolExcerpt>;
    referenceTarget?: SearchValidatedReferenceTarget;
    relationshipEvidence?: SearchRelationshipEvidenceAttachment;
    resultsBeforeFilter: number;
    resultsAfterFilter: number;
};

type SearchExactFastPathContinue = {
    kind: "continue";
    exactRegistryDebug?: ExactRegistryLookupDebug;
    searchSymbolRegistry?: SymbolRegistry;
    searchSymbolRegistryManifestHash?: string;
    exactRegistryFallbackForTrackedLexical: boolean;
    referenceTarget?: SearchValidatedReferenceTarget;
    warning?: string;
};

export type SearchExactFastPathOutcome =
    | SearchExactFastPathHandled
    | SearchExactFastPathContinue;

export type SearchExactFastPathHost = {
    searchQuerySupport: SearchQuerySupport;
    measureSearchPhase: <T>(
        phase: "registryLoad" | "exactRegistry" | "navigationValidation",
        run: () => Promise<T>,
    ) => Promise<T>;
    loadRegistryManifest: (normalizedRootPath: string) => Promise<RegistryManifestState>;
    isPublishedSource: (symbol: SymbolRecord) => boolean;
    validatePreparedAuthority?: () => Promise<boolean>;
    loadRegistryValidatedRelationshipNavigation: (input: {
        codebaseRoot: string;
        registryManifestHash?: string;
        registryUnavailableReason?: CallGraphUnavailableReason;
    }) => Promise<NavigationState>;
    buildRelationshipBackedCallGraph: (
        input: Omit<RelationshipBackedCallGraphInput, 'publicationId' | 'navigationRoot'>,
    ) => Promise<RelationshipBackedCallGraphResult | null>;
    getNavigationStore?: () => JsonNavigationStore | undefined;
    navigationAddress?: { publicationId: string; navigationRoot: string } | null;
    buildChangedCodeDebug: (
        codebaseRoot: string,
        changedFilesState: ChangedFilesState,
    ) => Promise<SearchDebugHint["changedCode"] | undefined>;
    buildGeneratedArtifactsVerificationHint: (
        codebaseRoot: string,
        results: Array<{ file: string; span: { startLine: number; endLine: number } }>,
    ) => NonNullable<NonNullable<SearchResponseEnvelope["hints"]>["verification"]>["generatedArtifacts"] | undefined;
    getSearchNavigationHelpers: () => Parameters<typeof buildExactRegistryHitEnvelope>[0]["navigationHelpers"];
    now: () => number;
};

function isExactRegistryEligible(input: SearchExactFastPathInput, host: SearchExactFastPathHost): boolean {
    const hasExactPathFilter = input.parsedOperators.path.some((pattern) => {
        const normalized = host.searchQuerySupport.normalizeRelativePathForIgnoreCheck(pattern);
        return Boolean(normalized && host.searchQuerySupport.isExactSearchPathFilter(normalized));
    });

    return input.resultMode === "grouped"
        && input.groupBy === "symbol"
        && canResolveRegistryQuery(input.queryPlan, hasExactPathFilter);
}

const DEMOTED_DECLARATION_CATEGORIES = new Set([
    "tests",
    "fixture",
    "scriptRuntime",
    "example",
    "docs",
    "generated",
    "artifact",
    "landing",
]);

/**
 * An identifier that names several declarations is answered with all of them
 * rather than falling back to hybrid ranking, whose candidate pool depends on
 * the limit. Runtime declarations come first; tests, scripts and other
 * non-runtime paths follow, each group in the registry's deterministic order.
 * Returns undefined (hybrid fallback) when the set does not fit in one page,
 * when a declaration's file is dirty and would need current-source
 * validation, or when the matches are not exact name or qualified-name hits.
 */
function selectAmbiguousExactDeclarations(input: {
    matches: readonly SymbolRecord[];
    matchReason: ExactRegistryLookupReason;
    routeKind: SearchQueryPlan["route"]["kind"];
    limit: number;
    dirtyFiles?: ReadonlySet<string>;
}): SymbolRecord[] | undefined {
    if (input.routeKind === "references") return undefined;
    if (input.matchReason !== "symbol_name" && input.matchReason !== "qualified_name") return undefined;
    if (input.matches.length < 2 || input.matches.length > input.limit) return undefined;
    if (input.dirtyFiles && input.matches.some((symbol) => input.dirtyFiles!.has(
        symbol.file.replace(/\\/g, "/").replace(/^\/+/, ""),
    ))) {
        return undefined;
    }
    const runtime = input.matches.filter((symbol) => !DEMOTED_DECLARATION_CATEGORIES.has(classifyPathCategory(symbol.file)));
    const demoted = input.matches.filter((symbol) => DEMOTED_DECLARATION_CATEGORIES.has(classifyPathCategory(symbol.file)));
    return [...runtime, ...demoted];
}

export async function runExactRegistryFastPath(
    input: SearchExactFastPathInput,
    host: SearchExactFastPathHost,
): Promise<SearchExactFastPathOutcome> {
    const frozenResultLimit = resolveFrozenSearchResultLimit(input.limit);
    const eligible = isExactRegistryEligible(input, host);
    if (!eligible) {
        return {
            kind: "continue",
            exactRegistryFallbackForTrackedLexical: false,
        };
    }
    if (input.navigationAuthority !== "valid") {
        return {
            kind: "continue",
            exactRegistryDebug: {
                attempted: false,
                status: "miss",
                reason: "navigation_unavailable",
                inspectedSymbolCount: 0,
                filteredSymbolCount: 0,
            },
            exactRegistryFallbackForTrackedLexical: false,
        };
    }

    const registryState = await host.measureSearchPhase(
        "registryLoad",
        () => host.loadRegistryManifest(input.effectiveRoot),
    );
    if (registryState.status !== "ok") {
        return {
            kind: "continue",
            exactRegistryDebug: host.searchQuerySupport.buildUnavailableExactRegistryDebug(registryState.reason),
            exactRegistryFallbackForTrackedLexical: true,
        };
    }

    const exactLookupQuery = (
        input.queryPlan.route.kind === "ownership"
        || input.queryPlan.route.kind === "references"
    )
        ? (input.queryPlan.exactIdentifierTarget ?? input.semanticQuery)
        : input.semanticQuery;
    const filterSymbol = host.searchQuerySupport.buildExactRegistrySymbolFilter({
        scope: input.scope,
        parsedOperators: input.parsedOperators,
        requestedSubdirectory: input.requestedSubdirectory,
    });
    const exactRegistryMatch = await host.measureSearchPhase("exactRegistry", async () => findExactRegistryMatch({
        registry: registryState.registry,
        semanticQuery: exactLookupQuery,
        intent: exactLookupQuery === input.semanticQuery ? input.queryPlan.intent : "identifier",
        lexicalTerms: input.queryPlan.lexicalTerms.map((term) => term.value),
        quotedLiteralPhrases: input.queryPlan.quotedLiteralPhrases,
        operators: {
            path: [...input.parsedOperators.path],
        },
        filterSymbol,
    }));
    const exactRegistryDebug = exactRegistryMatch.debug;
    const publicationOnlyStaleRead = input.freshnessDecision.mode === "served_previous_generation";
    const ambiguousDeclarations = exactRegistryMatch.status === "ambiguous"
        ? selectAmbiguousExactDeclarations({
            matches: exactRegistryMatch.matches,
            matchReason: exactRegistryMatch.matchReason,
            routeKind: input.queryPlan.route.kind,
            limit: frozenResultLimit,
            dirtyFiles: input.dirtyFilesNotFreshened
                ? input.observedChangedFilesState.files
                : undefined,
        })
        : undefined;

    if (exactRegistryMatch.status !== "hit" && !ambiguousDeclarations) {
        return {
            kind: "continue",
            exactRegistryDebug,
            searchSymbolRegistry: registryState.registry,
            searchSymbolRegistryManifestHash: registryState.manifestHash,
            exactRegistryFallbackForTrackedLexical: true,
        };
    }

    let exactRegistrySymbol = exactRegistryMatch.status === "hit"
        ? exactRegistryMatch.symbol
        : ambiguousDeclarations![0];
    const normalizedExactPath = exactRegistrySymbol.file.replace(/\\/g, "/").replace(/^\/+/, "");
    const exactTargetWasDirty = !ambiguousDeclarations
        && input.dirtyFilesNotFreshened
        && input.observedChangedFilesState.files.has(normalizedExactPath);
    let currentSourceEvidence;
    if (exactTargetWasDirty) {
        const validationResult = await host.measureSearchPhase(
            "navigationValidation",
            () => validateCurrentSourceSymbolSpansWithEvidence({
                codebaseRoot: input.effectiveRoot,
                symbols: [exactRegistrySymbol],
                validatePreparedAuthority: host.validatePreparedAuthority,
            }),
        );
        const [validation] = validationResult.validations;
        currentSourceEvidence = validationResult.evidence;
        if (!validation || (validation.match !== "matched" && validation.match !== "not_applicable")) {
            return {
                kind: "continue",
                exactRegistryDebug,
                searchSymbolRegistry: registryState.registry,
                searchSymbolRegistryManifestHash: registryState.manifestHash,
                exactRegistryFallbackForTrackedLexical: true,
            };
        }
        exactRegistrySymbol = validation.symbol;
    }

    const rerankDecision = host.searchQuerySupport.resolveRerankDecision(input.scope, input.queryPlan);
    const callGraphNavigationState = input.queryPlan.route.kind === "references"
        ? await host.measureSearchPhase(
            "navigationValidation",
            () => host.loadRegistryValidatedRelationshipNavigation({
                codebaseRoot: input.effectiveRoot,
                registryManifestHash: registryState.manifestHash,
            }),
        )
        : input.navigationAuthority === "valid"
            ? { relationshipReady: true }
            : {
                relationshipReady: false,
                relationshipUnavailableReason: "missing_relationship_navigation" as const,
            };

    let resultSymbols = ambiguousDeclarations ?? [exactRegistrySymbol];
    let relationshipPassUsed = false;
    let validatedReferenceTarget: SearchValidatedReferenceTarget | undefined;
    let fastReferencePeers: Awaited<ReturnType<typeof queryFastReferencePeers>> | undefined;
    const dirtyFilesSet = input.dirtyFilesNotFreshened ? input.observedChangedFilesState.files : undefined;
    if (input.queryPlan.route.kind === "references") {
        const direction = input.queryPlan.referenceDirection;
        if (!direction || !callGraphNavigationState.relationshipReady || exactTargetWasDirty) {
            return {
                kind: "continue",
                exactRegistryDebug,
                searchSymbolRegistry: registryState.registry,
                searchSymbolRegistryManifestHash: registryState.manifestHash,
                exactRegistryFallbackForTrackedLexical: true,
            };
        }
        const navStore = host.getNavigationStore?.();
        const navAddress = host.navigationAddress;
        fastReferencePeers = navStore && navAddress
            ? await host.measureSearchPhase(
                "navigationValidation",
                () => queryFastReferencePeers({
                    codebaseRoot: input.effectiveRoot,
                    publicationId: navAddress.publicationId,
                    navigationRoot: navAddress.navigationRoot,
                    registry: registryState.registry,
                    registryManifestHash: registryState.manifestHash,
                    navigationStore: navStore,
                    targetSymbol: exactRegistrySymbol,
                    direction,
                    limit: frozenResultLimit,
                    filterSymbol,
                    testSeeking: input.queryPlan.testSeeking,
                }),
            )
            : null;
        let peerSymbols: SymbolRecord[];
        if (fastReferencePeers) {
            peerSymbols = fastReferencePeers.peerSymbols;
        } else {
            const relationshipGraph = await host.measureSearchPhase(
                "navigationValidation",
                () => host.buildRelationshipBackedCallGraph({
                    codebaseRoot: input.effectiveRoot,
                    registry: registryState.registry,
                    registryManifestHash: registryState.manifestHash,
                    resolvedSymbol: exactRegistrySymbol,
                    direction,
                    depth: 1,
                    limit: frozenResultLimit,
                }),
            );
            if (!relationshipGraph) {
                return {
                    kind: "continue",
                    exactRegistryDebug,
                    searchSymbolRegistry: registryState.registry,
                    searchSymbolRegistryManifestHash: registryState.manifestHash,
                    exactRegistryFallbackForTrackedLexical: true,
                };
            }

            const peerIds = new Set<string>();
            for (const edge of relationshipGraph.edges) {
                if (
                    (direction === "callers" || direction === "both")
                    && edge.dstSymbolId === exactRegistrySymbol.symbolInstanceId
                ) {
                    peerIds.add(edge.srcSymbolId);
                }
                if (
                    (direction === "callees" || direction === "both")
                    && edge.srcSymbolId === exactRegistrySymbol.symbolInstanceId
                ) {
                    peerIds.add(edge.dstSymbolId);
                }
            }
            peerSymbols = relationshipGraph.nodes.flatMap((node) => {
                if (!peerIds.has(node.symbolId)) return [];
                const symbol = registryState.registry.symbolsByInstanceId.get(node.symbolId);
                return symbol && filterSymbol(symbol) ? [symbol] : [];
            });
        }

        if (host.isPublishedSource(exactRegistrySymbol)) {
            const targetGroup = buildExactRegistryGroupResult({
                symbol: exactRegistrySymbol,
                indexedAt: registryState.registry.manifest.builtAt || null,
                navigationState: callGraphNavigationState,
                graphUnavailableReasonOverride: input.partialIndexSearchWarnings.includes(
                    "SEARCH_PARTIAL_INDEX_NAVIGATION_UNAVAILABLE",
                )
                    ? "partial_index_navigation_unavailable"
                    : undefined,
                debugMode: "none",
                now: host.now,
                previewMaxBytes: 0,
                navigationHelpers: host.getSearchNavigationHelpers(),
            });
            if (targetGroup?.navigation.graph === "ready" && targetGroup.target.symbolId) {
                validatedReferenceTarget = {
                    file: targetGroup.target.file,
                    symbolId: targetGroup.target.symbolId,
                    span: {
                        startLine: targetGroup.target.span.startLine,
                        endLine: targetGroup.target.span.endLine,
                    },
                };
            }
        }

        const relationshipTouchesDirtySource = input.dirtyFilesNotFreshened
            && peerSymbols.some((symbol) => input.observedChangedFilesState.files.has(
                symbol.file.replace(/\\/g, "/").replace(/^\/+/, ""),
            ));
        if (peerSymbols.length === 0 || relationshipTouchesDirtySource) {
            return {
                kind: "continue",
                exactRegistryDebug,
                searchSymbolRegistry: registryState.registry,
                searchSymbolRegistryManifestHash: registryState.manifestHash,
                exactRegistryFallbackForTrackedLexical: true,
                ...(validatedReferenceTarget ? { referenceTarget: validatedReferenceTarget } : {}),
            };
        }

        resultSymbols = peerSymbols.slice(0, frozenResultLimit);
        if (resultSymbols.length < frozenResultLimit) {
            resultSymbols = [...resultSymbols, exactRegistrySymbol];
        }
        relationshipPassUsed = true;
    }

    // Memoize per-file source reads within this request so exact source previews
    // and relationship endpoint freshness checks never read the same file twice.
    const sourceEvidenceCache = new Map<string, ReturnType<typeof readCurrentSourceEvidence>>();
    const readExactSource = (file: string) => {
        const normalized = file.replace(/\\/g, "/").replace(/^\/+/, "");
        let pending = sourceEvidenceCache.get(normalized);
        if (!pending) {
            pending = readCurrentSourceEvidence(input.effectiveRoot, file, {
                validatePreparedAuthority: host.validatePreparedAuthority,
            });
            sourceEvidenceCache.set(normalized, pending);
        }
        return pending;
    };
    const exactMatches = await perfSpan('search.exact_source_preview', () => Promise.all(resultSymbols.map(async (symbol) => {
        const sourceEvidence = publicationOnlyStaleRead || !host.isPublishedSource(symbol)
            ? undefined
            : (symbol.symbolInstanceId === exactRegistrySymbol.symbolInstanceId
                ? (currentSourceEvidence ??= await readExactSource(symbol.file))
                : await readExactSource(symbol.file));
        const sourceContent = sourceEvidence
            ? sliceHashMatchedCurrentSourceSymbolContent(
                sourceEvidence,
                sourceEvidence.canonicalRoot,
                symbol,
            )
            : undefined;
        return {
            symbol,
            sourceContent,
            ...(input.sourceExcerpts && sourceEvidence && hasFaithfulUtf8(sourceEvidence.sourceBytes)
                ? { faithfulSource: true } : {}),
            preview: sourceContent === undefined
                ? ""
                : buildSearchGroupPreview(symbol.label, sourceContent, input.previewMaxBytes),
        };
    })));
    const hydrationEligible = resolveHydrateExact(input.hydrateExact)
        && exactRegistryMatch.status === "hit"
        && resultSymbols.length === 1
        && exactMatches.length === 1
        && !relationshipPassUsed
        && !exactTargetWasDirty
        && !publicationOnlyStaleRead
        && typeof exactMatches[0]?.sourceContent === "string";
    const hydratedExactSource = hydrationEligible
        ? buildHydratedExactSource({
            symbol: exactMatches[0].symbol,
            sourceContent: exactMatches[0].sourceContent!,
        })
        : undefined;
    const exactPassesUsed = relationshipPassUsed
        ? ["exact_registry", "relationships"]
        : ["exact_registry"];
    const debugRankingProvenance = input.debugMode !== "none"
        ? {
            ...input.rankingProvenance,
            semanticPassesUsed: [],
            lexicalPassesUsed: [],
            livePathSupplementUsed: false,
            lexicalFileScanUsed: false,
            rerankApplied: false,
            exactMatchPinningApplied: false,
            registryRepairGroupCount: 0,
        }
        : undefined;
    const debugRerank = input.debugMode !== "none"
        ? {
            enabledByPolicy: rerankDecision.enabledByPolicy,
            skippedByScopeDocs: rerankDecision.skippedByScopeDocs,
            skippedByIdentifierIntent: rerankDecision.skippedByIdentifierIntent,
            orderAuthority: "retrieval_order" as const,
            skippedByExactPin: false,
            capabilityPresent: rerankDecision.capabilityPresent,
            rerankerPresent: rerankDecision.rerankerPresent,
            enabled: false,
            attempted: false,
            applied: false,
            exactMatchPinningEnabled: rerankDecision.exactMatchPinningEnabled,
            exactMatchPinningApplied: false,
            candidatesIn: resultSymbols.length,
            candidatesReranked: 0,
            topK: SEARCH_RERANK_TOP_K,
            docMaxLines: SEARCH_RERANK_DOC_MAX_LINES,
            docMaxChars: SEARCH_RERANK_DOC_MAX_CHARS,
            inputByteBudget: SEARCH_RERANK_INPUT_MAX_UTF8_BYTES,
            inputBytes: 0,
            byteBudgetOmittedCandidates: 0,
            requestedResultLimit: input.limit,
            selectionPolicy: {
                maxSupplementalChunksPerFamily: SEARCH_RERANK_MAX_SUPPLEMENTAL_CHUNKS_PER_FAMILY,
            },
        }
        : undefined;
    const changedCode = input.debugChangedFilesState && (input.debugMode === "freshness" || input.debugMode === "full")
        ? await host.buildChangedCodeDebug(input.effectiveRoot, input.debugChangedFilesState)
        : undefined;
    const rankingDebug = input.debugMode === "ranking" || input.debugMode === "full"
        ? {
            route: {
                ...input.queryPlan.route,
                allowedSources: [...input.queryPlan.route.allowedSources],
                currentProviderBudget: { ...input.queryPlan.route.currentProviderBudget },
            },
            queryIntent: {
                classification: input.queryPlan.intent,
                confidence: input.queryPlan.confidence,
                reasons: [...input.queryPlan.reasons],
                lexicalTerms: input.queryPlan.lexicalTerms.map((term) => term.value),
                semanticQuery: input.semanticQuery,
                ...(input.queryPlan.entrypointIntent.kinds.length > 0
                    ? {
                        entrypointIntent: {
                            kinds: [...input.queryPlan.entrypointIntent.kinds],
                            reasons: [...input.queryPlan.entrypointIntent.reasons],
                        },
                    }
                    : {}),
            },
            retrieval: {
                mode: input.queryPlan.retrievalMode,
                scorePolicyKind: input.queryPlan.scorePolicyKind,
                backendScoreKinds: [],
            },
            mcpFusion: {
                rrfK: SEARCH_RRF_K,
            },
            providerWork: {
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
            },
            rankingProvenance: debugRankingProvenance!,
            exactRegistry: exactRegistryDebug,
            passesUsed: exactPassesUsed,
            candidateLimit: input.candidateLimit,
            mustRetry: {
                attempts: 0,
                maxAttempts: input.maxAttempts,
                applied: input.parsedOperators.must.length > 0,
                satisfied: true,
                finalCount: resultSymbols.length,
            },
            operatorSummary: input.operatorSummary,
            filterSummary: input.filterSummary,
            changedFilesBoost: {
                enabled: false,
                applied: false,
                available: input.changedFilesState.available,
                changedCount: input.changedFilesCount,
                maxChangedFilesForBoost: SEARCH_CHANGED_FIRST_MAX_CHANGED_FILES,
                skippedForLargeChangeSet: input.changedFilesBoostSkippedForLargeChangeSet,
                multiplier: 1,
                boostedCandidates: 0,
            },
            rerank: debugRerank!,
        }
        : undefined;
    const debugSummary = input.debugMode !== "none"
        ? buildSearchDebugSummary({
            passesUsed: exactPassesUsed,
            rankingProvenance: debugRankingProvenance!,
            retrieval: {
                mode: input.queryPlan.retrievalMode,
                scorePolicyKind: input.queryPlan.scorePolicyKind,
                backendScoreKinds: [],
            },
            rerank: debugRerank,
            ...(changedCode ? { changedCode } : {}),
        }, input.freshnessSummary)
        : undefined;
    const candidateSurvival = input.debugMode === "full"
        ? createSearchCandidateSurvivalTrace()
        : undefined;
    const debugSearch: NonNullable<SearchResponseHints["debugSearch"]> | undefined = input.debugMode === "full"
        ? {
            ...rankingDebug!,
            phaseTimingsMs: input.phaseTimings,
            readiness: input.readiness,
            ...(changedCode ? { changedCode } : {}),
            ...(candidateSurvival ? { candidateSurvival } : {}),
        }
        : input.debugMode === "ranking"
            ? rankingDebug
            : input.debugMode === "freshness"
                ? { phaseTimingsMs: input.phaseTimings, readiness: input.readiness, ...(changedCode ? { changedCode } : {}) }
                : undefined;

    const finalized = await perfSpan('search.exact_envelope', () => buildExactRegistryHitEnvelope({
        actionIntent: input.queryPlan,
        structuralAnalysis: registryState.registry.manifest.files
            ? summarizePublishedStructuralAnalysis(registryState.registry.manifest.files) : undefined,
        codebaseRoot: input.effectiveRoot,
        absolutePath: input.absolutePath,
        query: input.query,
        scope: input.scope,
        groupBy: input.groupBy,
        limit: input.limit,
        disclosureLimit: input.disclosureLimit,
        includeResultIndex: input.includeResultIndex,
        maxResponseBytes: (input.debugMode === "full"
            ? SEARCH_GROUPED_DEBUG_RESPONSE_MAX_UTF8_BYTES
            : SEARCH_GROUPED_RESPONSE_MAX_UTF8_BYTES) - invocationJsonHeadroom(),
        freshnessDecision: input.freshnessDecision,
        freshnessSummary: input.freshnessSummary,
        proofDebugHint: input.proofDebugHint,
        matches: exactMatches.map(({ symbol, preview }) => ({ symbol, preview })),
        indexedAt: registryState.registry.manifest.builtAt || null,
        navigationState: callGraphNavigationState,
        navigationWarning: callGraphNavigationState.warning,
        debugMode: input.debugMode,
        ...(debugSummary ? { debugSummary } : {}),
        ...(debugSearch ? { debugSearch } : {}),
        ...(candidateSurvival ? { candidateSurvival } : {}),
        now: host.now,
        previewMaxBytes: input.previewMaxBytes,
        navigationHelpers: host.getSearchNavigationHelpers(),
        partialIndexSearchWarnings: input.partialIndexSearchWarnings,
        dirtyFilesNotFreshened: input.dirtyFilesNotFreshened,
        changedFilesBoostSkippedForLargeChangeSet: input.changedFilesBoostSkippedForLargeChangeSet,
        buildNoiseMitigationHint: (files) => host.searchQuerySupport.buildNoiseMitigationHint(
            input.effectiveRoot,
            files,
            input.scope,
            input.parsedOperators,
        ),
        buildGeneratedArtifactsVerificationHint: (results) => host.buildGeneratedArtifactsVerificationHint(input.effectiveRoot, results),
    }));

    if (!finalized) {
        return {
            kind: "continue",
            exactRegistryDebug,
            searchSymbolRegistry: registryState.registry,
            searchSymbolRegistryManifestHash: registryState.manifestHash,
            exactRegistryFallbackForTrackedLexical: true,
            warning: WARNING_CODES.SEARCH_INVALID_GROUP_TARGET_OMITTED,
        };
    }

    // Reuse the existing hash-matched preview observation; no additional
    // source read for exact-registry results. Select only the disclosed top
    // owner, including when A5 is ineligible or the initial page has a cursor.
    const top = finalized.envelope.resultMode === "grouped" && finalized.envelope.status === "ok"
        ? finalized.envelope.results[0] : undefined;
    const topMatch = input.sourceExcerpts && input.hydrateExact !== false && top && !publicationOnlyStaleRead
        ? exactMatches.find(match => match.symbol.file === top.target.file
            && match.symbol.symbolInstanceId === top.target.symbolId && match.faithfulSource)
        : undefined;
    const sourceExcerpt = topMatch?.sourceContent === undefined ? undefined : selectVerifiedSymbolExcerpt({
        symbol: topMatch.symbol,
        sourceContent: topMatch.sourceContent,
        terms: input.queryPlan.lexicalTerms.map(term => term.value),
        evidenceSpan: top?.evidenceSpan,
    });
    let relationshipEvidence: SearchRelationshipEvidenceAttachment | undefined;
    if (
        relationshipPassUsed
        && fastReferencePeers
        && validatedReferenceTarget
        && !publicationOnlyStaleRead
        && input.queryPlan.referenceDirection
    ) {
        relationshipEvidence = await host.measureSearchPhase(
            "navigationValidation",
            () => buildVerifiedRelationshipAttachment({
                codebaseRoot: input.effectiveRoot,
                targetSymbol: exactRegistrySymbol,
                registry: registryState.registry,
                neighbors: fastReferencePeers!.neighbors,
                direction: input.queryPlan.referenceDirection!,
                dirtyFiles: dirtyFilesSet,
                testRecords: fastReferencePeers!.testRecords,
                filterSymbol,
                isPublishedSource: host.isPublishedSource,
                validatePreparedAuthority: host.validatePreparedAuthority,
                readSourceEvidence: readExactSource,
            }),
        );
    } else if (
        !relationshipPassUsed
        && (input.queryPlan.referenceSeeking || input.queryPlan.testSeeking)
        && exactRegistryMatch.status === "hit"
        && resultSymbols.length === 1
        && exactMatches.length === 1
        && !exactTargetWasDirty
        && !publicationOnlyStaleRead
        && callGraphNavigationState.relationshipReady
        && host.isPublishedSource(exactMatches[0].symbol)
        && isRelationshipEligibleSymbolKind(exactMatches[0].symbol.kind)
        && !(hydratedExactSource?.truncated || sourceExcerpt?.truncated)
    ) {
        const navStore = host.getNavigationStore?.();
        const navAddress = host.navigationAddress;
        if (navStore && navAddress) {
            relationshipEvidence = await host.measureSearchPhase(
                "navigationValidation",
                () => queryExplicitSearchRelationships({
                    codebaseRoot: input.effectiveRoot,
                    publicationId: navAddress.publicationId,
                    navigationRoot: navAddress.navigationRoot,
                    registry: registryState.registry,
                    registryManifestHash: registryState.manifestHash,
                    navigationStore: navStore,
                    targetSymbol: exactMatches[0].symbol,
                    direction: input.queryPlan.referenceDirection ?? (input.queryPlan.testSeeking ? "callers" : "both"),
                    testSeeking: input.queryPlan.testSeeking,
                    dirtyFiles: dirtyFilesSet,
                    filterSymbol,
                    isPublishedSource: host.isPublishedSource,
                    validatePreparedAuthority: host.validatePreparedAuthority,
                    readSourceEvidence: readExactSource,
                }),
            );
        }
    }
    return {
        kind: "handled",
        exactRegistryDebug,
        searchSymbolRegistry: registryState.registry,
        searchSymbolRegistryManifestHash: registryState.manifestHash,
        exactRegistryFallbackForTrackedLexical: true,
        finalized,
        ...(hydratedExactSource ? { hydratedExactSource } : {}),
        ...(sourceExcerpt ? { sourceExcerpt } : {}),
        ...(validatedReferenceTarget ? { referenceTarget: validatedReferenceTarget } : {}),
        ...(relationshipEvidence ? { relationshipEvidence } : {}),
        resultsBeforeFilter: exactRegistryMatch.debug.inspectedSymbolCount,
        resultsAfterFilter: resultSymbols.length,
    };
}
