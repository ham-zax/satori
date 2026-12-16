import assert from "node:assert/strict";
import test from "node:test";
import type { Reranker, SemanticSearchResult } from "@satori-code/core";
import type { CapabilityResolver } from "./capabilities.js";
import {
    ADAPTIVE_CONFIDENCE_BLEND_MIN_MARGIN,
    ADAPTIVE_RERANK_NARROW_DOCUMENT_BUDGET,
    blendValidatedRerankItems,
    decideAdaptiveTier0Skip,
    isAdaptiveLocalLateOnEligible,
    selectAdaptiveRerankDocumentBudget,
} from "./search-adaptive-rerank-policy.js";
import {
    demoteBodylessSignatureCandidates,
    isBodylessSignatureCandidate,
    promoteCoveringEnclosingOwner,
} from "./search-ranking-policy.js";
import {
    selectDenseReservedCandidates,
    selectRerankCandidates,
    type RerankCandidateLike,
} from "./search-rerank-policy.js";
import { fuseCandidateSets } from "./search-candidate-fusion.js";
import { buildSearchQueryPlan, parseSearchOperators } from "./search-query-planning.js";
import { resolveSearchAnswerFocus } from "./search-answer-focus.js";
import { buildSearchRerankQuery, SEARCH_RERANK_QUERY_PROJECTION_IDENTITY } from "./search-rerank-query.js";
import { resolveSearchPolicy } from "./search-policy.js";
import {
    runSearchExecution,
    type SearchCandidate,
    type SearchDiagnostics,
    type SearchExecutionHost,
    type SearchExecutionInput,
} from "./search-execution.js";
import { SearchQuerySupport } from "./search-query-support.js";
import { buildRawSearchResults, buildVisibleGroupedSearchResults } from "./search-group-results.js";

function makeSearchCandidate(overrides: {
    id?: string;
    relativePath: string;
    symbolLabel?: string;
    symbolKind?: string;
    ownerSymbolInstanceId?: string;
    startLine?: number;
    endLine?: number;
    content?: string;
    score?: number;
    denseTopRank?: number;
    retrievalPasses?: string[];
}): SearchCandidate {
    const startLine = overrides.startLine ?? 1;
    const endLine = overrides.endLine ?? startLine + 4;
    return {
        result: {
            candidateId: overrides.id ?? `${overrides.relativePath}:${startLine}`,
            relativePath: overrides.relativePath,
            startLine,
            endLine,
            language: "typescript",
            content: overrides.content ?? `export function ${overrides.symbolLabel ?? "fn"}() {\n  return true;\n}`,
            score: overrides.score ?? 1,
            symbolLabel: overrides.symbolLabel ?? "function fn()",
            symbolKind: overrides.symbolKind ?? "function",
            ...(overrides.ownerSymbolInstanceId ? { ownerSymbolInstanceId: overrides.ownerSymbolInstanceId } : {}),
            ...(overrides.denseTopRank !== undefined ? { denseTopRank: overrides.denseTopRank } : {}),
        },
        baseScore: overrides.score ?? 1,
        backendScore: overrides.score ?? 1,
        backendScoreKind: "rrf_fusion",
        backendScoreKindsSeen: ["rrf_fusion"],
        fusionScore: overrides.score ?? 1,
        lexicalScore: 0,
        finalScore: overrides.score ?? 1,
        pathCategory: "srcRuntime",
        pathMultiplier: 1,
        changedFilesMultiplier: 1,
        agentFitMultiplier: 1,
        agentFitReason: "neutral",
        entrypointOwnerScoreBoost: 0,
        entrypointOwnerScoreReason: "not_applicable",
        passesMatchedMust: false,
        exactLexicalMatch: false,
        exactMatchPinned: false,
        rerankAdjusted: false,
        authoritativeRank: 0,
        retrievalPasses: overrides.retrievalPasses ?? ["primary"],
    };
}

function makeSupport(reranker: Reranker | null): SearchQuerySupport {
    return new SearchQuerySupport({
        normalizeSearchPath: (value) => value,
        hasPathSegment: () => false,
        isGeneratedPath: () => false,
        isTestPath: () => false,
        isFixturePath: () => false,
        isDocPath: () => false,
        getContextActiveIgnorePatterns: () => [],
        getContextTrackedRelativePaths: () => [],
        classifyPathCategory: () => "srcRuntime",
        shouldIncludeCategoryInScope: () => true,
        capabilities: { hasReranker: () => reranker !== null } as unknown as CapabilityResolver,
        runtimeFingerprint: {} as never,
        reranker,
        gitignoreForceReloadEveryN: 25,
    });
}

function makeExecutionInput(query: string, flags?: Record<string, boolean>): SearchExecutionInput {
    const parsedOperators = parseSearchOperators(query);
    const queryPlan = buildSearchQueryPlan(parsedOperators.semanticQuery, true, parsedOperators);
    const answerFocus = resolveSearchAnswerFocus(queryPlan, flags).focus;
    return {
        effectiveRoot: "/repo",
        scope: "runtime",
        rankingMode: "default",
        resultMode: "grouped",
        limit: 10,
        debugMode: "none",
        semanticQuery: parsedOperators.semanticQuery,
        answerFocus,
        rerankQuery: buildSearchRerankQuery({ semanticQuery: parsedOperators.semanticQuery, answerFocus }),
        rerankQueryProjectionIdentity: SEARCH_RERANK_QUERY_PROJECTION_IDENTITY,
        parsedOperators,
        queryPlan,
        exactRegistryEligible: false,
        exactRegistryFallbackForTrackedLexical: false,
        freshnessMode: "synced",
        observedChangedFilesState: { available: false, files: new Set() },
        dirtyFilesNotFreshened: false,
        retrievalPolicy: resolveSearchPolicy({ resultLimit: 10, hasMustOperators: false }),
        ...(flags ? { flags } : {}),
    };
}

function makeDiagnostics(): SearchDiagnostics {
    return {
        queryLength: 0,
        limitRequested: 10,
        resultsBeforeFilter: 0,
        resultsAfterFilter: 0,
        excludedByIgnore: 0,
        excludedBySubdirectory: 0,
        filterPass: "expanded",
        freshnessMode: undefined,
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
}

test("A3.1: dense reservation protects top-4 distinct families without leaking denseTopRank publicly", () => {
    const candidates: Array<RerankCandidateLike & { id: string }> = [
        ...Array.from({ length: 30 }, (_, index) => ({
            id: `lex-${index}`,
            result: { relativePath: `src/lex-${index}.ts`, startLine: 1, endLine: 3, language: "typescript" },
        })),
        { id: "dense-4", result: { relativePath: "src/diff.ts", startLine: 1, endLine: 10, language: "typescript", ownerSymbolInstanceId: "sym-diff", denseTopRank: 4 } },
        { id: "dense-1a", result: { relativePath: "src/top.ts", startLine: 1, endLine: 5, language: "typescript", ownerSymbolInstanceId: "sym-top", denseTopRank: 1 } },
        { id: "dense-1b", result: { relativePath: "src/top.ts", startLine: 6, endLine: 10, language: "typescript", ownerSymbolInstanceId: "sym-top", denseTopRank: 2 } },
        { id: "dense-3", result: { relativePath: "src/third.ts", startLine: 1, endLine: 5, language: "typescript", ownerSymbolInstanceId: "sym-third", denseTopRank: 3 } },
        { id: "dense-5", result: { relativePath: "src/fifth.ts", startLine: 1, endLine: 5, language: "typescript", ownerSymbolInstanceId: "sym-fifth", denseTopRank: 5 } },
    ];
    const denseReserved = selectDenseReservedCandidates(candidates);
    assert.deepEqual(denseReserved.map((c) => c.id), ["dense-1a", "dense-3", "dense-4"]);

    const selection = selectRerankCandidates({
        candidates,
        preferredCandidates: denseReserved,
        providerMaximumDocuments: 24,
    });
    const selectedIds = new Set(selection.selected.map((c) => c.id));
    assert.equal(selectedIds.has("dense-1a"), true);
    assert.equal(selectedIds.has("dense-3"), true);
    assert.equal(selectedIds.has("dense-4"), true);
    assert.equal(selectedIds.has("dense-5"), false);

    // Candidate fusion retains best denseTopRank across passes without mutating inputs.
    const byChunkKey = new Map<string, SearchCandidate>();
    const policy = {
        pathDemotionEligible: false,
        isTrueExpansionPass: false,
        dirtyFilesNotFreshened: false,
        rereadDirtyPaths: new Set<string>(),
        suppressedDirtyPaths: new Set<string>(),
        representedDirtyPaths: new Set<string>(),
        backendScoreKinds: new Set<SearchCandidate["backendScoreKind"]>(),
    };
    const firstPassResult = { relativePath: "src/diff.ts", startLine: 1, endLine: 5, language: "typescript", content: "diff()", score: 0.5 };
    const secondPassResult = { ...firstPassResult, denseTopRank: 2 };
    fuseCandidateSets(byChunkKey, { id: "lexical_files", results: [firstPassResult] }, policy);
    fuseCandidateSets(byChunkKey, { id: "primary", results: [secondPassResult] }, policy);
    const merged = [...byChunkKey.values()][0]!;
    assert.equal(merged.result.denseTopRank, 2);
    assert.equal("denseTopRank" in firstPassResult, false);

    // Public raw and grouped projections never serialize denseTopRank.
    const raw = buildRawSearchResults({ scored: [merged], limit: 5, debugMode: "full", now: () => 0 });
    assert.equal(JSON.stringify(raw).includes("denseTopRank"), false);
    const grouped = buildVisibleGroupedSearchResults({
        scored: [merged],
        codebaseRoot: "/repo",
        groupBy: "symbol",
        limit: 5,
        queryPlan: { intent: "semantic", referenceSeeking: false, exactMatchPinningEnabled: false },
        mustMatchesFirst: false,
        navigationState: { relationshipReady: false },
        debugMode: "full",
        now: () => 0,
        previewMaxBytes: 200,
        navigationHelpers: {
            now: () => 0,
            sanitizeIndexedRelativeFilePath: (p) => p,
            isCallGraphLanguageSupported: () => true,
            getOutlineStatusForLanguage: () => "ok",
        },
        parseIndexedAtMs: () => undefined,
        resolveOwner: () => ({}),
    });
    assert.equal(JSON.stringify(grouped.visibleResults).includes("denseTopRank"), false);
});

test("A3.2/A3.3: strict competitor veto blocks aggressive skips (ais6) and protects non-LateOn providers", () => {
    assert.equal(isAdaptiveLocalLateOnEligible({
        provider: "voyage", scope: "runtime", queryPlan: { rerankAllowed: true, intent: "semantic" },
        skippedByExactPin: false, publicationOnlyStaleRead: false,
    }), false);
    assert.equal(isAdaptiveLocalLateOnEligible({
        provider: "lateon", scope: "runtime", queryPlan: { rerankAllowed: true, intent: "semantic" },
        skippedByExactPin: false, publicationOnlyStaleRead: false,
    }), true);

    const query = "Where is a CreateDecision RPC request encoded into array wire format?";
    const plan = buildSearchQueryPlan(query, true);
    const caller = makeSearchCandidate({
        relativePath: "internal/aistudio/decision.go",
        symbolLabel: "method CreateDecision",
        ownerSymbolInstanceId: "sym-caller",
    });
    const encoder = makeSearchCandidate({
        relativePath: "internal/aistudio/decision.go",
        symbolLabel: "function EncodeCreateDecisionRequest",
        ownerSymbolInstanceId: "sym-encoder",
        startLine: 40,
    });
    // Caller covers 2/2 tokens (create, decision -> ratio 1.0), but encoder covers 4/4 (encode, create, decision, request -> ratio 1.0)
    // and cross-file tie or higher ratio rival triggers veto.
    const crossFileRival = makeSearchCandidate({
        relativePath: "internal/wire/encode_decision.go",
        symbolLabel: "function EncodeCreateDecisionRequest",
        ownerSymbolInstanceId: "sym-wire-encoder",
    });
    const crossFileDecision = decideAdaptiveTier0Skip({
        scored: [caller, crossFileRival],
        zeroInferenceOrder: [caller, crossFileRival],
        zeroInferenceTop: caller,
        definitionFusionApplied: false,
        semanticQuery: query,
        answerFocus: "implementation",
        queryPlan: plan,
        hasPathConstraint: false,
    });
    assert.equal(crossFileDecision.skip, false);
    assert.equal(crossFileDecision.reason, "cross_file_tie");

    // A wrapper or client helper covering half the query concepts is NOT an
    // uncontested owner: the neural reranker must read the bodies instead.
    const wrapper = makeSearchCandidate({
        relativePath: "src/remote/client.ts",
        symbolLabel: "function createDecisionRemoteClient",
        ownerSymbolInstanceId: "sym-wrapper",
    });
    const wrapperDecision = decideAdaptiveTier0Skip({
        scored: [wrapper, encoder],
        zeroInferenceOrder: [wrapper, encoder],
        zeroInferenceTop: wrapper,
        definitionFusionApplied: false,
        semanticQuery: query,
        answerFocus: "implementation",
        queryPlan: plan,
        hasPathConstraint: false,
    });
    assert.equal(wrapperDecision.skip, false);
    assert.equal(wrapperDecision.reason, "low_top1_coverage");

    // Higher-ratio rival in top-12 vetoes skip once the top clears the floor.
    const weakerTop = makeSearchCandidate({
        relativePath: "src/a.ts",
        symbolLabel: "function createDecisionRequestHelper",
        ownerSymbolInstanceId: "sym-weak",
    });
    const higherRatioDecision = decideAdaptiveTier0Skip({
        scored: [weakerTop, encoder],
        zeroInferenceOrder: [weakerTop, encoder],
        zeroInferenceTop: weakerTop,
        definitionFusionApplied: false,
        semanticQuery: query,
        answerFocus: "implementation",
        queryPlan: plan,
        hasPathConstraint: false,
    });
    assert.equal(higherRatioDecision.skip, false);
    assert.equal(higherRatioDecision.reason, "higher_ratio_rival");

    // Veto 1b reaches a rank-7 cross-file executable rival, not just the top 6.
    const nearRival = makeSearchCandidate({
        relativePath: "src/remote/rival.ts",
        symbolLabel: "function createDecisionThing",
        ownerSymbolInstanceId: "sym-near-rival",
    });
    const fillerPool = Array.from({ length: 6 }, (_, idx) => makeSearchCandidate({
        relativePath: `src/fill-${idx}.ts`,
        symbolLabel: `function fill${idx}`,
        ownerSymbolInstanceId: `sym-fill-${idx}`,
    }));
    const deepPool = [weakerTop, ...fillerPool, nearRival];
    const deepRivalDecision = decideAdaptiveTier0Skip({
        scored: deepPool,
        zeroInferenceOrder: deepPool,
        zeroInferenceTop: weakerTop,
        definitionFusionApplied: false,
        semanticQuery: query,
        answerFocus: "implementation",
        queryPlan: plan,
        hasPathConstraint: false,
    });
    assert.equal(deepRivalDecision.skip, false);
    assert.equal(deepRivalDecision.reason, "cross_file_tie");

    // Native file disagreement vetoes skip when fusion moved away from native top-1's file.
    const nativeOther = makeSearchCandidate({
        relativePath: "src/native-owner.ts",
        symbolLabel: "function encodePayload",
        ownerSymbolInstanceId: "sym-native",
    });
    const disagreement = decideAdaptiveTier0Skip({
        scored: [nativeOther, caller],
        zeroInferenceOrder: [caller, nativeOther],
        zeroInferenceTop: caller,
        definitionFusionApplied: true,
        semanticQuery: query,
        answerFocus: "implementation",
        queryPlan: plan,
        hasPathConstraint: false,
    });
    assert.equal(disagreement.skip, false);
    assert.equal(disagreement.reason, "native_file_disagreement");

    // Uncontested strong owner skips cleanly.
    const unrelated = makeSearchCandidate({
        relativePath: "src/other.ts",
        symbolLabel: "function unrelatedUtility",
        ownerSymbolInstanceId: "sym-other",
    });
    const uncontested = decideAdaptiveTier0Skip({
        scored: [encoder, unrelated],
        zeroInferenceOrder: [encoder, unrelated],
        zeroInferenceTop: encoder,
        definitionFusionApplied: false,
        semanticQuery: query,
        answerFocus: "implementation",
        queryPlan: plan,
        hasPathConstraint: false,
    });
    assert.equal(uncontested.skip, true);
    if (uncontested.skip) {
        assert.equal(uncontested.reason, "strong_uncontested_owner");
    }

    // Tier-1 narrow (14) vs Tier-2 full (24) budget selection.
    const bigPool = [
        encoder,
        ...Array.from({ length: 19 }, (_, idx) => makeSearchCandidate({ relativePath: `src/fill-${idx}.ts`, symbolLabel: `function fill${idx}` })),
    ];
    assert.deepEqual(selectAdaptiveRerankDocumentBudget({
        scored: bigPool,
        semanticQuery: query,
        providerMaximumDocuments: 24,
    }), { maxDocuments: ADAPTIVE_RERANK_NARROW_DOCUMENT_BUDGET, tier: "narrow" });
    assert.deepEqual(selectAdaptiveRerankDocumentBudget({
        scored: bigPool,
        semanticQuery: "completely unrelated query terms here",
        providerMaximumDocuments: 24,
    }), { maxDocuments: 24, tier: "full" });
    // Respect tighter provider caps.
    assert.deepEqual(selectAdaptiveRerankDocumentBudget({
        scored: bigPool,
        semanticQuery: query,
        providerMaximumDocuments: 10,
    }), { maxDocuments: 10, tier: "narrow" });
});

test("Tier-0: same-file equal-coverage rival and query-coverage floor block short-wrapper skips; structural top2 yields to a meaningful rival", () => {
    // f2 shape: beforeRequest covers 2/2 identifier parts (ratio 1.00) on a
    // long query, while same-file beforeAppRequest covers the same 2 query
    // concepts over 3 parts (0.667). Absolute coverage contests ownership.
    const flaskQuery = "where is flask before request handler invoked before the view function runs";
    const flaskPlan = buildSearchQueryPlan(flaskQuery, true);
    const beforeRequest = makeSearchCandidate({
        relativePath: "src/flask/app.py",
        symbolLabel: "function beforeRequest",
        ownerSymbolInstanceId: "sym-before-request",
    });
    const beforeAppRequest = makeSearchCandidate({
        relativePath: "src/flask/app.py",
        symbolLabel: "function beforeAppRequest",
        ownerSymbolInstanceId: "sym-before-app-request",
        startLine: 40,
    });
    const preprocessRequest = makeSearchCandidate({
        relativePath: "src/flask/app.py",
        symbolLabel: "function preprocessRequest",
        ownerSymbolInstanceId: "sym-preprocess-request",
        startLine: 80,
    });
    const flaskDecision = decideAdaptiveTier0Skip({
        scored: [beforeRequest, beforeAppRequest, preprocessRequest],
        zeroInferenceOrder: [beforeRequest, beforeAppRequest, preprocessRequest],
        zeroInferenceTop: beforeRequest,
        definitionFusionApplied: false,
        semanticQuery: flaskQuery,
        answerFocus: "implementation",
        queryPlan: flaskPlan,
        hasPathConstraint: false,
    });
    assert.equal(flaskDecision.skip, false);
    assert.equal(flaskDecision.reason, "equal_coverage_rival");

    // Without a rival, the same 2-covered top on this long query still must
    // not skip: identifier-part ratio is 1.00 but query coverage is 2/8.
    const unrelated = makeSearchCandidate({
        relativePath: "src/other.ts",
        symbolLabel: "function unrelatedUtility",
        ownerSymbolInstanceId: "sym-other",
    });
    const longQueryDecision = decideAdaptiveTier0Skip({
        scored: [beforeRequest, unrelated],
        zeroInferenceOrder: [beforeRequest, unrelated],
        zeroInferenceTop: beforeRequest,
        definitionFusionApplied: false,
        semanticQuery: flaskQuery,
        answerFocus: "implementation",
        queryPlan: flaskPlan,
        hasPathConstraint: false,
    });
    assert.equal(longQueryDecision.skip, false);
    assert.equal(longQueryDecision.reason, "low_top1_coverage");

    // g5 shape: same-owner top2 whose owner the query barely names must not
    // structurally skip when a different owner covers the query concepts.
    const ginQuery = "where is gin route pattern matched for the incoming request path";
    const ginPlan = buildSearchQueryPlan(ginQuery, true);
    const fullPathChunkA = makeSearchCandidate({
        relativePath: "src/gin/path.go",
        symbolLabel: "method FullPath",
        symbolKind: "method",
        ownerSymbolInstanceId: "sym-fullpath",
    });
    const fullPathChunkB = makeSearchCandidate({
        relativePath: "src/gin/path.go",
        symbolLabel: "method FullPath",
        symbolKind: "method",
        ownerSymbolInstanceId: "sym-fullpath",
        startLine: 30,
    });
    const routePattern = makeSearchCandidate({
        relativePath: "src/gin/tree.go",
        symbolLabel: "function routePatternForRequest",
        ownerSymbolInstanceId: "sym-route-pattern",
    });
    const ginContested = decideAdaptiveTier0Skip({
        scored: [fullPathChunkA, fullPathChunkB, routePattern],
        zeroInferenceOrder: [fullPathChunkA, fullPathChunkB, routePattern],
        zeroInferenceTop: fullPathChunkA,
        definitionFusionApplied: false,
        semanticQuery: ginQuery,
        answerFocus: "implementation",
        queryPlan: ginPlan,
        hasPathConstraint: false,
    });
    assert.equal(ginContested.skip, false, "meaningful rival must veto same_owner_top2");

    // The same top2 without a meaningful rival still preserves structurally.
    const ginUncontested = decideAdaptiveTier0Skip({
        scored: [fullPathChunkA, fullPathChunkB, unrelated],
        zeroInferenceOrder: [fullPathChunkA, fullPathChunkB, unrelated],
        zeroInferenceTop: fullPathChunkA,
        definitionFusionApplied: false,
        semanticQuery: ginQuery,
        answerFocus: "implementation",
        queryPlan: ginPlan,
        hasPathConstraint: false,
    });
    assert.equal(ginUncontested.skip, true);
    if (ginUncontested.skip) {
        assert.equal(ginUncontested.reason, "same_owner_top2");
    }
});

test("A3.4: multiline bodyless signatures demote on implementation queries and enclosing owners promote on higher coverage", () => {
    const multilineSig = makeSearchCandidate({
        relativePath: "packages/agent-runtime/src/types.ts",
        symbolLabel: "method compileTurn",
        symbolKind: "method",
        startLine: 10,
        endLine: 14,
        content: "compileTurn(\n  input: CompileTurnInput,\n  signal?: AbortSignal,\n): Promise<CompileTurnResult>;",
    });
    const realImpl = makeSearchCandidate({
        relativePath: "packages/agent-runtime/src/compiler.ts",
        symbolLabel: "function compileTurnWithProvider",
        symbolKind: "function",
        startLine: 20,
        endLine: 80,
        content: "export async function compileTurnWithProvider(input: CompileTurnInput) {\n  return run(input);\n}",
    });
    const shortArrow = makeSearchCandidate({
        relativePath: "packages/agent-runtime/src/short.ts",
        symbolLabel: "function shortCompile",
        symbolKind: "function",
        startLine: 1,
        endLine: 1,
        content: "const shortCompile = (x: string) => x.trim();",
    });
    assert.equal(isBodylessSignatureCandidate(multilineSig.result), true);
    assert.equal(isBodylessSignatureCandidate(realImpl.result), false);
    assert.equal(isBodylessSignatureCandidate(shortArrow.result), false);

    const implQuery = "where does the runtime compile a turn with the provider";
    const implPlan = buildSearchQueryPlan(implQuery, true);
    const demoted = demoteBodylessSignatureCandidates({
        candidates: [multilineSig, realImpl, shortArrow],
        candidateResult: (c) => c.result,
        answerFocus: "implementation",
        queryPlan: implPlan,
        hasPathConstraint: false,
    });
    assert.deepEqual(demoted.map((c) => c.result.symbolLabel), [
        "function compileTurnWithProvider",
        "function shortCompile",
        "method compileTurn",
    ]);

    // Declaration-seeking query must keep signature at rank 1.
    const declQuery = "show interface definition for compileTurn";
    const declPlan = buildSearchQueryPlan(declQuery, true);
    const preservedDecl = demoteBodylessSignatureCandidates({
        candidates: [multilineSig, realImpl],
        candidateResult: (c) => c.result,
        answerFocus: "implementation",
        queryPlan: declPlan,
        hasPathConstraint: false,
    });
    assert.equal(preservedDecl[0]?.result.symbolLabel, "method compileTurn");

    // Enclosing owner promotes over nested helper ONLY when it covers strictly more query tokens.
    const innerHelper = makeSearchCandidate({
        relativePath: "src/pipeline.ts",
        symbolLabel: "function verify",
        symbolKind: "function",
        startLine: 50,
        endLine: 60,
    });
    const enclosingOwner = makeSearchCandidate({
        relativePath: "src/pipeline.ts",
        symbolLabel: "function verifyTokenBudgetAndCommit",
        symbolKind: "function",
        startLine: 10,
        endLine: 100,
    });
    const promoted = promoteCoveringEnclosingOwner({
        candidates: [innerHelper, enclosingOwner],
        candidateResult: (c) => c.result,
        semanticQuery: "how does pipeline verify token budget and commit",
        answerFocus: "implementation",
        queryPlan: implPlan,
        hasPathConstraint: false,
    });
    assert.equal(promoted[0]?.result.symbolLabel, "function verifyTokenBudgetAndCommit");

    // Equal coverage must NOT promote.
    const equalCoverage = promoteCoveringEnclosingOwner({
        candidates: [innerHelper, enclosingOwner],
        candidateResult: (c) => c.result,
        semanticQuery: "where is verify executed",
        answerFocus: "implementation",
        queryPlan: implPlan,
        hasPathConstraint: false,
    });
    assert.equal(equalCoverage[0]?.result.symbolLabel, "function verify");
});

test("A3.5: confidence-aware RRF blend keeps Stage-1 rank as a prior instead of an equal vote for local LateOn", () => {
    assert.equal(ADAPTIVE_CONFIDENCE_BLEND_MIN_MARGIN, 0.2);
    const itemsAt = (top1: number, top2: number) => [
        { originalIndex: 2, providerRank: 1, relevanceScore: top1 },
        { originalIndex: 0, providerRank: 2, relevanceScore: top2 },
        { originalIndex: 3, providerRank: 3, relevanceScore: 0.2 },
        { originalIndex: 1, providerRank: 4, relevanceScore: 0.1 },
    ];
    const orderOf = (items: ReadonlyArray<{ originalIndex: number }>) => items.map((item) => item.originalIndex);

    // Strong margin (>= 0.20): the neural provider order wins, slice rank still
    // separates equal provider ranks.
    const strong = blendValidatedRerankItems({
        items: itemsAt(0.90, 0.60),
        useConfidenceAwareLateOnBlend: true,
    });
    assert.equal(strong.mode, "confidence_rrf");
    assert.deepEqual(orderOf(strong.items), [2, 0, 3, 1]);

    // Tight margin (< 0.20): no 50/50 cliff. Both ranks still count, so Stage-1
    // consensus wins a near-tie without erasing the provider's top pick.
    const tight = blendValidatedRerankItems({
        items: itemsAt(0.80, 0.78),
        useConfidenceAwareLateOnBlend: true,
    });
    assert.equal(tight.mode, "balanced_rrf");
    assert.deepEqual(orderOf(tight.items), [0, 2, 1, 3]);
    const justBelowCliff = blendValidatedRerankItems({
        items: itemsAt(0.80, 0.62),
        useConfidenceAwareLateOnBlend: true,
    });
    assert.equal(justBelowCliff.mode, "balanced_rrf");

    // Non-finite provider scores carry no margin evidence: balanced, never 50/50.
    const nonFinite = blendValidatedRerankItems({
        items: itemsAt(Number.NaN, 0.1),
        useConfidenceAwareLateOnBlend: true,
    });
    assert.equal(nonFinite.mode, "balanced_rrf");

    // Non-LateOn keeps the legacy equal-rank blend exactly.
    const nonLateOn = blendValidatedRerankItems({
        items: itemsAt(0.99, 0.10),
        useConfidenceAwareLateOnBlend: false,
    });
    assert.equal(nonLateOn.mode, "equal_rank");
    assert.deepEqual(orderOf(nonLateOn.items), [0, 2, 1, 3]);

    // A confident LateOn rank-1 body must beat both the Stage-1 rank-1 wrapper
    // and the provider's own rank-3/4 tail. Items arrive in provider rank order.
    const wrapperVsBody = (top1: number, top2: number) => [
        { originalIndex: 3, providerRank: 1, relevanceScore: top1 },
        { originalIndex: 1, providerRank: 2, relevanceScore: top2 },
        { originalIndex: 2, providerRank: 3, relevanceScore: 0.35 },
        { originalIndex: 0, providerRank: 4, relevanceScore: 0.30 },
    ];
    const strongBody = blendValidatedRerankItems({
        items: wrapperVsBody(0.95, 0.40),
        useConfidenceAwareLateOnBlend: true,
    });
    assert.equal(strongBody.mode, "confidence_rrf");
    assert.equal(strongBody.items[0]!.originalIndex, 3);
    assert.equal(strongBody.items[3]!.originalIndex, 0);

    const tightBody = blendValidatedRerankItems({
        items: wrapperVsBody(0.95, 0.90),
        useConfidenceAwareLateOnBlend: true,
    });
    assert.equal(tightBody.mode, "balanced_rrf");
    assert.equal(tightBody.items[0]!.originalIndex, 3);
    // Without a provider margin the Stage-1 rank-1 wrapper outranks the
    // provider's own tail, which is exactly the prior this blend preserves.
    assert.equal(tightBody.items[2]!.originalIndex, 0);

    // A tied LateOn #1/#2 still lets strong Stage-1 consensus win.
    const tiedProviders = [
        { originalIndex: 3, providerRank: 1, relevanceScore: 0.80 },
        { originalIndex: 0, providerRank: 2, relevanceScore: 0.78 },
    ];
    const tied = blendValidatedRerankItems({
        items: tiedProviders,
        useConfidenceAwareLateOnBlend: true,
    });
    assert.equal(tied.mode, "balanced_rrf");
    assert.deepEqual(orderOf(tied.items), [0, 3]);
});

test("A3.6: deferred metadata enrichment skips on Tier 0, runs once on Tier 1/2, and settles cleanly on rejection/abort", async () => {
    const lateOnReranker = (onCall: () => void): Reranker => ({
        getIdentity: () => ({ provider: "lateon", model: "lateon-test", profile: "v7" }),
        getMaxDocuments: () => 24,
        rerank: async (_q, docs) => {
            onCall();
            return docs.map((_, index) => ({ index, relevanceScore: 1 - index * 0.05 }));
        },
    });

    // 1. Tier 0 skip: avoids metadata search, supplements, and reranker call.
    let rerankCalls = 0;
    let metadataCalls = 0;
    let supplementCalls = 0;
    const strongCandidate: SemanticSearchResult = {
        candidateId: "src/decision.ts:1",
        relativePath: "src/decision.ts",
        startLine: 1,
        endLine: 5,
        language: "typescript",
        content: "export function encodeCreateDecisionRequest() {\n  return true;\n}",
        score: 0.9,
        symbolLabel: "function encodeCreateDecisionRequest",
        symbolKind: "function",
        ownerSymbolInstanceId: "sym-enc",
    };
    const weakCandidate: SemanticSearchResult = {
        candidateId: "src/misc.ts:1",
        relativePath: "src/misc.ts",
        startLine: 1,
        endLine: 5,
        language: "typescript",
        content: "export function unrelatedHelper() {\n  return true;\n}",
        score: 0.5,
        symbolLabel: "function unrelatedHelper",
        symbolKind: "function",
        ownerSymbolInstanceId: "sym-misc",
    };
    const stubDefinitionMetadata = (result: SearchCandidate["result"]) => ({
        name: result.symbolLabel ?? "fn",
        qualifiedName: result.symbolLabel ?? "fn",
        file: result.relativePath,
        kind: "function" as const,
    });
    const skipHost: SearchExecutionHost = {
        searchQuerySupport: makeSupport(lateOnReranker(() => { rerankCalls += 1; })),
        semanticSearch: async () => [strongCandidate, weakCandidate],
        reranker: lateOnReranker(() => { rerankCalls += 1; }),
        definitionMetadata: stubDefinitionMetadata,
        symbolMetadataSearch: async () => { metadataCalls += 1; return []; },
        supplementCandidates: async () => { supplementCalls += 1; return []; },
        classifyEmbeddingProviderError: () => null,
        classifyVectorBackendError: () => null,
        measureSearchPhase: async (_phase, run) => run(),
    };
    const skipOutcome = await runSearchExecution(
        makeExecutionInput("where is encode create decision request implemented"),
        skipHost,
        makeDiagnostics(),
    );
    assert.equal(skipOutcome.kind, "ok");
    assert.equal(rerankCalls, 0);
    assert.equal(metadataCalls, 0);
    assert.equal(supplementCalls, 0);

    // 2. Non-skip path: metadata runs exactly once and feeds reranker.
    rerankCalls = 0;
    metadataCalls = 0;
    supplementCalls = 0;
    const genericA: SemanticSearchResult = {
        candidateId: "src/a.ts:1",
        relativePath: "src/a.ts",
        startLine: 1,
        endLine: 5,
        language: "typescript",
        content: "export function alpha() {\n  return true;\n}",
        score: 0.9,
        symbolLabel: "function alpha",
        symbolKind: "function",
        ownerSymbolInstanceId: "sym-a",
    };
    const genericB: SemanticSearchResult = {
        candidateId: "src/b.ts:1",
        relativePath: "src/b.ts",
        startLine: 1,
        endLine: 5,
        language: "typescript",
        content: "export function beta() {\n  return true;\n}",
        score: 0.8,
        symbolLabel: "function beta",
        symbolKind: "function",
        ownerSymbolInstanceId: "sym-b",
    };
    const runReranker = lateOnReranker(() => { rerankCalls += 1; });
    const fullHost: SearchExecutionHost = {
        searchQuerySupport: makeSupport(runReranker),
        semanticSearch: async () => [genericA, genericB],
        reranker: runReranker,
        definitionMetadata: stubDefinitionMetadata,
        symbolMetadataSearch: async () => { metadataCalls += 1; return []; },
        supplementCandidates: async () => { supplementCalls += 1; return []; },
        classifyEmbeddingProviderError: () => null,
        classifyVectorBackendError: () => null,
        measureSearchPhase: async (_phase, run) => run(),
    };
    const fullOutcome = await runSearchExecution(
        makeExecutionInput("where is cache invalidation triggered"),
        fullHost,
        makeDiagnostics(),
    );
    assert.equal(fullOutcome.kind, "ok");
    assert.equal(rerankCalls, 1);
    assert.equal(metadataCalls, 1);
    assert.equal(supplementCalls, 1);

    // 3. Cancellation during parallel prefetch settles started metadata work before rejecting.
    let metadataStarted = false;
    let metadataSettled = false;
    const controller = new AbortController();
    const abortHost: SearchExecutionHost = {
        searchQuerySupport: makeSupport(runReranker),
        semanticSearch: async () => [genericA, genericB],
        reranker: runReranker,
        definitionMetadata: stubDefinitionMetadata,
        symbolMetadataSearch: async () => {
            metadataStarted = true;
            await new Promise((resolve) => setTimeout(resolve, 20));
            metadataSettled = true;
            return [];
        },
        classifyEmbeddingProviderError: () => null,
        classifyVectorBackendError: () => null,
        measureSearchPhase: async (_phase, run) => run(),
    };
    let semanticCount = 0;
    abortHost.semanticSearch = async () => {
        semanticCount += 1;
        if (semanticCount === 2) {
            await new Promise((resolve) => setTimeout(resolve, 5));
            controller.abort(new Error("cancelled_in_expanded"));
            throw new Error("cancelled_in_expanded");
        }
        return [genericA, genericB];
    };
    const abortInput = {
        ...makeExecutionInput("where is cache invalidation triggered"),
        signal: controller.signal,
    };
    await assert.rejects(
        () => runSearchExecution(abortInput, abortHost, makeDiagnostics()),
        /cancelled_in_expanded/,
    );
    assert.equal(metadataStarted, true, "prefetched symbolMetadataSearch must have started in parallel");
    assert.equal(metadataSettled, true, "prefetched symbolMetadataSearch must settle before runSearchExecution rejects");
});
