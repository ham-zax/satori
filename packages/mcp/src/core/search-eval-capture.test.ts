import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type {
    RelationshipAdjacency,
    Reranker,
    RerankResult,
    SymbolRecord,
    SymbolRegistry,
} from "@satori-code/core";
import type { CapabilityResolver } from "./capabilities.js";
import { resolveSearchAnswerFocus } from "./search-answer-focus.js";
import { SEARCH_DEFAULT_DISCLOSURE_LIMIT } from "./search-constants.js";
import {
    collectTargetOwnerInstanceIdsForEval,
    createSearchEvalCaptureRecorder,
    extractStructuralGraphCapture,
    isEvalCaptureEnabled,
    resolveEvalForceRerank,
    SATORI_EVAL_CAPTURE_DIR_ENV,
    writeSearchEvalCaptureFile,
} from "./search-eval-capture.js";
import {
    runSearchExecution,
    type SearchDiagnostics,
    type SearchExecutionHost,
    type SearchExecutionInput,
} from "./search-execution.js";
import { resolveSearchPolicy } from "./search-policy.js";
import type { SearchResultLike } from "./search-lexical-scoring.js";
import { classifyPathCategory } from "./search-ranking-policy.js";
import { buildSearchQueryPlan, parseSearchOperators } from "./search-query-planning.js";
import { SearchQuerySupport } from "./search-query-support.js";
import { buildSearchRerankQuery, SEARCH_RERANK_QUERY_PROJECTION_IDENTITY } from "./search-rerank-query.js";
import { finalizeSearchResults, type SearchResultFinalizationHost } from "./search-result-finalization.js";
import type { SearchGroupedResponseEnvelope } from "./search-types.js";

function buildSupport(reranker: Reranker | null): SearchQuerySupport {
    return new SearchQuerySupport({
        normalizeSearchPath: (value) => value,
        hasPathSegment: () => false,
        isGeneratedPath: () => false,
        isTestPath: (p) => p.includes(".test."),
        isFixturePath: () => false,
        isDocPath: () => false,
        getContextActiveIgnorePatterns: () => [],
        getContextTrackedRelativePaths: () => [],
        classifyPathCategory: (p) => classifyPathCategory(p),
        shouldIncludeCategoryInScope: () => true,
        capabilities: {
            hasReranker: () => reranker !== null,
        } as unknown as CapabilityResolver,
        runtimeFingerprint: {} as never,
        reranker,
        gitignoreForceReloadEveryN: 25,
    });
}

function buildDiagnostics(): SearchDiagnostics {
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

function makeFixtureSymbols(): {
    registry: SymbolRegistry;
    adjacency: RelationshipAdjacency;
} {
    const syms: SymbolRecord[] = [
        {
            symbolKey: "k_other",
            symbolInstanceId: "sym_other",
            language: "typescript",
            kind: "function",
            name: "otherHelper",
            qualifiedName: "otherHelper",
            label: "function otherHelper",
            file: "src/other.ts",
            span: { startLine: 5, endLine: 20 },
            parentQualifiedNamePath: ["other"],
            fileHash: "h1",
            extractorVersion: "v1",
        },
        {
            symbolKey: "k_target",
            symbolInstanceId: "sym_target",
            language: "typescript",
            kind: "function",
            name: "validateToken",
            qualifiedName: "AuthService.validateToken",
            label: "function validateToken",
            file: "src/auth.ts",
            span: { startLine: 15, endLine: 45 },
            parentKey: "k_cls",
            parentQualifiedNamePath: ["AuthService"],
            fileHash: "h2",
            extractorVersion: "v1",
        },
        {
            symbolKey: "k_skip_a",
            symbolInstanceId: "sym_skip_a",
            language: "typescript",
            kind: "function",
            name: "dispatchWebhook",
            qualifiedName: "dispatchWebhook",
            label: "function dispatchWebhook",
            file: "src/webhook.ts",
            span: { startLine: 10, endLine: 40 },
            parentQualifiedNamePath: ["webhook"],
            fileHash: "h3",
            extractorVersion: "v1",
        },
    ];
    const registry = {
        manifest: { builtAt: "2026-01-01T00:00:00.000Z", files: [] },
        symbols: syms,
        symbolsByInstanceId: new Map(syms.map((s) => [s.symbolInstanceId, s])),
        symbolsByFile: new Map([
            ["src/other.ts", [syms[0]!]],
            ["src/auth.ts", [syms[1]!]],
            ["src/webhook.ts", [syms[2]!]],
        ]),
    } as unknown as SymbolRegistry;
    const edge = {
        sourceKey: "k_other",
        file: "src/other.ts",
        sourceInstanceId: "sym_other",
        targetInstanceId: "sym_target",
        type: "CALLS" as const,
        confidence: "high" as const,
        resolutionAuthority: "direct_binding" as const,
    };
    const adjacency: RelationshipAdjacency = {
        recordsBySourceInstanceId: new Map([["sym_other", [edge]]]),
        recordsByTargetInstanceId: new Map([["sym_target", [edge]]]),
        recordCount: 1,
        validatedRecordCount: 1,
    };
    return { registry, adjacency };
}

test("eval capture gating respects SATORI_EVAL_CAPTURE_DIR and debugMode === 'full'", () => {
    const prev = process.env[SATORI_EVAL_CAPTURE_DIR_ENV];
    try {
        delete process.env[SATORI_EVAL_CAPTURE_DIR_ENV];
        assert.equal(isEvalCaptureEnabled("none"), false);
        assert.equal(isEvalCaptureEnabled("full"), false);

        process.env[SATORI_EVAL_CAPTURE_DIR_ENV] = "   ";
        assert.equal(isEvalCaptureEnabled("full"), false);

        process.env[SATORI_EVAL_CAPTURE_DIR_ENV] = "/tmp/satori-eval-capture-test";
        assert.equal(isEvalCaptureEnabled("none"), false);
        assert.equal(isEvalCaptureEnabled("ranking"), false);
        assert.equal(isEvalCaptureEnabled("full"), true);
    } finally {
        if (prev === undefined) delete process.env[SATORI_EVAL_CAPTURE_DIR_ENV];
        else process.env[SATORI_EVAL_CAPTURE_DIR_ENV] = prev;
    }
});

test("eval capture records all pipeline stages cleanly with zero production drift", async () => {
    const prev = process.env[SATORI_EVAL_CAPTURE_DIR_ENV];
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-eval-cap-"));
    try {
        const { registry, adjacency } = makeFixtureSymbols();
        const query = "where are bearer tokens validated";
        const parsedOperators = parseSearchOperators(query);
        const queryPlan = buildSearchQueryPlan(parsedOperators.semanticQuery, true, parsedOperators);
        const answerFocus = resolveSearchAnswerFocus(queryPlan, undefined).focus;
        const rerankQuery = buildSearchRerankQuery({
            semanticQuery: parsedOperators.semanticQuery,
            answerFocus,
        });

        const baseResults = [
            {
                candidateId: "cid-other",
                relativePath: "src/other.ts",
                startLine: 5,
                endLine: 20,
                language: "typescript",
                content: "export function otherHelper() { return false; }",
                score: 0.08,
                symbolLabel: "function otherHelper",
                symbolKind: "function",
                ownerSymbolKey: "k_other",
                ownerSymbolInstanceId: "sym_other",
            },
            {
                candidateId: "cid-target",
                relativePath: "src/auth.ts",
                startLine: 15,
                endLine: 45,
                language: "typescript",
                content: "export function validateToken() { return verifyJwt(); }",
                score: 0.05,
                symbolLabel: "function validateToken",
                symbolKind: "function",
                ownerSymbolKey: "k_target",
                ownerSymbolInstanceId: "sym_target",
            },
        ];

        const reranker: Reranker = {
            getIdentity: () => ({ provider: "lateon", model: "lateon-edge-test", profile: "test" }),
            getMaxDocuments: () => 24,
            rerank: async (_q, docs) => docs.map((d, i) => ({
                document: d,
                index: i,
                relevanceScore: i === 1 ? 15.0 : 5.0,
            })).sort((a, b) => b.relevanceScore - a.relevanceScore) as RerankResult[],
        };

        const searchQuerySupport = buildSupport(reranker);
        const buildInput = (debugMode: "none" | "full", capture?: ReturnType<typeof createSearchEvalCaptureRecorder>): SearchExecutionInput => ({
            effectiveRoot: "/repo",
            scope: "runtime",
            rankingMode: "default",
            resultMode: "grouped",
            limit: 10,
            debugMode,
            semanticQuery: parsedOperators.semanticQuery,
            answerFocus,
            rerankQuery,
            rerankQueryProjectionIdentity: SEARCH_RERANK_QUERY_PROJECTION_IDENTITY,
            parsedOperators,
            queryPlan,
            exactRegistryEligible: false,
            exactRegistryFallbackForTrackedLexical: false,
            freshnessMode: "synced",
            observedChangedFilesState: { available: false, files: new Set() },
            dirtyFilesNotFreshened: false,
            retrievalPolicy: resolveSearchPolicy({ resultLimit: 10, hasMustOperators: false }),
            ...(capture ? { evalCapture: capture } : {}),
        });

        const buildHost = (): SearchExecutionHost => ({
            searchQuerySupport,
            semanticSearch: async () => ({
                results: baseResults,
                diagnosticCandidateArms: { dense: baseResults, preciseLexical: [], fallbackLexical: [] },
                candidateTrace: {
                    productCandidateLimit: 80,
                    queryEmbeddingSha256: "sha-test",
                    lexicalRequests: [],
                    stages: [{ stage: "core_fusion", totalOccurrences: 2, uniqueCandidates: 2, candidates: [] }],
                    removals: [],
                    omittedRemovals: 0,
                },
            }) as never,
            definitionMetadata: (res) => {
                const sym = res.ownerSymbolInstanceId ? registry.symbolsByInstanceId.get(res.ownerSymbolInstanceId) : undefined;
                return sym ? { name: sym.name, qualifiedName: sym.qualifiedName, file: sym.file, kind: sym.kind, span: sym.span } : undefined;
            },
            reranker,
            classifyEmbeddingProviderError: () => null,
            classifyVectorBackendError: () => null,
            measureSearchPhase: async (_p, run) => run(),
        });

        // 1. Clean baseline without capture
        delete process.env[SATORI_EVAL_CAPTURE_DIR_ENV];
        const baselineDiag = buildDiagnostics();
        const baselineOutcome = await runSearchExecution(buildInput("full"), buildHost(), baselineDiag);
        assert.equal(baselineOutcome.kind, "ok");

        // 2. Full capture run
        process.env[SATORI_EVAL_CAPTURE_DIR_ENV] = tmpDir;
        assert.equal(isEvalCaptureEnabled("full"), true);
        const recorder = createSearchEvalCaptureRecorder({
            query,
            semanticQuery: parsedOperators.semanticQuery,
            rerankQuery,
            rerankQueryProjectionIdentity: SEARCH_RERANK_QUERY_PROJECTION_IDENTITY,
            queryPlan,
            parsedOperators: { lang: [], path: [], must: [] },
            hasPathConstraint: false,
            answerFocus,
            publicationId: "pub-test",
            effectiveRoot: "/repo",
            scope: "runtime",
            rankingMode: "default",
            resultMode: "grouped",
            limit: 10,
            disclosureLimit: SEARCH_DEFAULT_DISCLOSURE_LIMIT,
        });
        const captureDiag = buildDiagnostics();
        const captureOutcome = await runSearchExecution(buildInput("full", recorder), buildHost(), captureDiag);
        assert.equal(captureOutcome.kind, "ok");
        if (baselineOutcome.kind !== "ok" || captureOutcome.kind !== "ok") throw new Error("expected ok");

        // Parity of live ranked scored output & reranker call counts
        assert.deepEqual(
            captureOutcome.scored.map((c) => c.result.candidateId),
            baselineOutcome.scored.map((c) => c.result.candidateId),
        );
        assert.deepEqual(captureOutcome.scored, baselineOutcome.scored);
        assert.deepEqual(captureDiag, baselineDiag);
        assert.equal(baselineOutcome.evalCapture, undefined);

        // Finalize grouped disclosure
        const finalized = await finalizeSearchResults({
            absolutePath: "/repo",
            effectiveRoot: "/repo",
            query,
            scope: "runtime",
            groupBy: "symbol",
            resultMode: "grouped",
            limit: 10,
            disclosureLimit: SEARCH_DEFAULT_DISCLOSURE_LIMIT,
            includeResultIndex: false,
            rerankerResultLimit: 10,
            debugMode: "full",
            rankingMode: "default",
            freshnessDecision: { mode: "synced" } as never,
            freshnessSummary: captureOutcome.freshnessSummary,
            partialIndexSearchWarnings: [],
            phaseTimings: {} as never,
            readiness: {} as never,
            parsedOperators,
            queryPlan,
            answerFocus,
            maxAttempts: 1,
            searchSymbolRegistry: registry,
            searchSymbolRegistryManifestHash: "mh",
            execution: captureOutcome,
            navigationAuthority: "valid",
            navigationStatus: "valid",
        }, {
            searchQuerySupport,
            measureSearchPhase: async <T,>(_p: string, run: () => Promise<T>) => run(),
            loadRegistryManifest: async () => ({ status: "ok", registry, manifestHash: "mh" }),
            loadRegistryValidatedRelationshipNavigation: async () => ({
                relationshipReady: true,
                relationshipBuiltAt: "2026-01-01T00:00:00.000Z",
            }),
            buildRequiresReindexPayload: () => ({} as never),
            buildChangedCodeDebug: async () => undefined,
            buildGeneratedArtifactsVerificationHint: () => undefined,
            getSearchNavigationHelpers: () => ({
                now: () => Date.now(),
                sanitizeIndexedRelativeFilePath: (v: string) => v,
                isCallGraphLanguageSupported: () => true,
                getOutlineStatusForLanguage: () => "supported",
            }),
            parseIndexedAtMs: () => undefined,
            resolveSearchOwnerFromRegistry: (res: SearchResultLike) => ({
                ownerSymbolKey: res.ownerSymbolKey,
                ownerSymbolInstanceId: res.ownerSymbolInstanceId,
                symbolKind: res.symbolKind ?? undefined,
                ownerSource: "owner_metadata",
            }),
            now: () => Date.now(),
        } as unknown as SearchResultFinalizationHost);
        assert.equal(finalized.kind, "ok");
        if (finalized.kind !== "ok") throw new Error("expected ok");
        assert.equal((finalized.envelope as SearchGroupedResponseEnvelope).results[0]?.target.file, "src/auth.ts");

        recorder.record.structuralGraph = extractStructuralGraphCapture({
            ownerInstanceIds: collectTargetOwnerInstanceIdsForEval({
                stage1Scored: recorder.record.stage1.postFilterScored,
                rerankSliceOwnerInstanceIds: recorder.record.windowAndPackets?.rerankSlice.map((e) => e.ownerId),
                postPolicyScored: captureOutcome.scored,
            }),
            registry,
            adjacency,
        });
        const written = writeSearchEvalCaptureFile(tmpDir, recorder.record);
        assert.ok(fs.existsSync(written));
        const loaded = JSON.parse(fs.readFileSync(written, "utf8"));
        assert.equal(loaded.schema, "satori_eval_capture");
        assert.equal(loaded.stage1.preTruncationByChunkKey.length, 2);
        assert.equal(loaded.adaptive.tier0.skip, false);
        assert.equal(loaded.windowAndPackets.packets.length, 2);
        assert.equal(loaded.rawProvider.rerankerApplied, true);
        assert.ok(loaded.postBlend.items.length === 2);
        assert.ok(loaded.postDefinitionFusion.metadataByOriginalIndex["0"]);
        assert.ok(loaded.postPolicy.afterFirstStageOwnerFloor.length === 2);
        assert.equal(loaded.postGrouping.rankedResults.length, 2);
        assert.equal(loaded.disclosed.results[0].file, "src/auth.ts");
        assert.equal(loaded.structuralGraph.edges.length, 1);
        assert.equal(loaded.structuralGraph.symbols.sym_target.parentKey, "k_cls");
        assert.equal(loaded.rerankApplied, true);
        assert.equal(loaded.provider.provider, "lateon");
        assert.equal(loaded.structuralGraph.adjacencyAvailable, true);
        assert.equal(loaded.resolvedOwnersByCandidateId["cid-target"].ownerSymbolInstanceId, "sym_target");
        assert.throws(() => writeSearchEvalCaptureFile(tmpDir, recorder.record), { code: "EEXIST" });
        assert.deepEqual(fs.readdirSync(tmpDir), [path.basename(written)]);
    } finally {
        if (prev === undefined) delete process.env[SATORI_EVAL_CAPTURE_DIR_ENV];
        else process.env[SATORI_EVAL_CAPTURE_DIR_ENV] = prev;
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test("forced capture runs through live enrichment and reranking only in its own request", async () => {
    const query = "where are webhooks dispatched";
    const parsedOperators = parseSearchOperators(query);
    const queryPlan = buildSearchQueryPlan(parsedOperators.semanticQuery, true, parsedOperators);
    const answerFocus = resolveSearchAnswerFocus(queryPlan, undefined).focus;
    const rerankQuery = buildSearchRerankQuery({
        semanticQuery: parsedOperators.semanticQuery,
        answerFocus,
    });

    // Two chunks of the same executable owner -> triggers Tier-0 same_owner_top2 skip!
    const skippedPool = [
        {
            candidateId: "cid-w1",
            relativePath: "src/webhook.ts",
            startLine: 10,
            endLine: 25,
            language: "typescript",
            content: "export function dispatchWebhook(ev) {",
            score: 0.09,
            symbolLabel: "function dispatchWebhook",
            symbolKind: "function",
            ownerSymbolKey: "k_skip_a",
            ownerSymbolInstanceId: "sym_skip_a",
        },
        {
            candidateId: "cid-w2",
            relativePath: "src/webhook.ts",
            startLine: 26,
            endLine: 40,
            language: "typescript",
            content: "return post(ev); }",
            score: 0.08,
            symbolLabel: "function dispatchWebhook",
            symbolKind: "function",
            ownerSymbolKey: "k_skip_a",
            ownerSymbolInstanceId: "sym_skip_a",
        },
        {
            candidateId: "cid-w3",
            relativePath: "src/webhook_real.ts",
            startLine: 1,
            endLine: 30,
            language: "typescript",
            content: "export function realWebhookSender() { return 1; }",
            score: 0.04,
            symbolLabel: "function realWebhookSender",
            symbolKind: "function",
            ownerSymbolKey: "k_real",
            ownerSymbolInstanceId: "sym_real",
        },
    ];

    const makeReranker = (): Reranker => ({
        getIdentity: () => ({ provider: "lateon", model: "lateon-edge-test", profile: "test" }),
        getMaxDocuments: () => 24,
        rerank: async (_q, docs) => {
            return docs.map((d, i) => ({
                document: d,
                index: i,
                relevanceScore: d.includes("webhook_real") ? 20.0 : 1.0,
            })).sort((a, b) => b.relevanceScore - a.relevanceScore) as RerankResult[];
        },
    });
    const execute = async () => {
        const reranker = makeReranker();
        const searchQuerySupport = buildSupport(reranker);
        const recorder = createSearchEvalCaptureRecorder({
            query,
            semanticQuery: parsedOperators.semanticQuery,
            rerankQuery,
            rerankQueryProjectionIdentity: SEARCH_RERANK_QUERY_PROJECTION_IDENTITY,
            queryPlan,
            debugMode: "full",
            answerFocus,
            effectiveRoot: "/repo",
            scope: "runtime",
            rankingMode: "default",
            resultMode: "grouped",
            limit: 10,
        });
        const diag = buildDiagnostics();
        const outcome = await runSearchExecution({
            effectiveRoot: "/repo",
            scope: "runtime",
            rankingMode: "default",
            resultMode: "grouped",
            limit: 10,
            debugMode: "full",
            semanticQuery: parsedOperators.semanticQuery,
            answerFocus,
            rerankQuery,
            rerankQueryProjectionIdentity: SEARCH_RERANK_QUERY_PROJECTION_IDENTITY,
            parsedOperators,
            queryPlan,
            exactRegistryEligible: false,
            exactRegistryFallbackForTrackedLexical: false,
            freshnessMode: "synced",
            observedChangedFilesState: { available: false, files: new Set() },
            dirtyFilesNotFreshened: false,
            retrievalPolicy: resolveSearchPolicy({ resultLimit: 10, hasMustOperators: false }),
            evalCapture: recorder,
        }, {
            searchQuerySupport,
            semanticSearch: async () => skippedPool,
            supplementCandidates: async () => [{
                candidateId: "cid-supp",
                relativePath: "src/webhook_real.ts",
                startLine: 1,
                endLine: 30,
                language: "typescript",
                content: "export function realWebhookSender() { return 1; }",
                score: 0,
                symbolLabel: "function realWebhookSender",
                symbolKind: "function",
                ownerSymbolKey: "k_real",
                ownerSymbolInstanceId: "sym_real",
            }],
            reranker,
            classifyEmbeddingProviderError: () => null,
            classifyVectorBackendError: () => null,
            measureSearchPhase: async (_p, run) => run(),
        }, diag);

        assert.equal(outcome.kind, "ok");
        if (outcome.kind !== "ok") throw new Error("expected ok");
        return { recorder, outcome, diag };
    };
    const savedCapture = process.env[SATORI_EVAL_CAPTURE_DIR_ENV];
    const savedForce = process.env.SATORI_EVAL_FORCE_RERANK;
    try {
        delete process.env[SATORI_EVAL_CAPTURE_DIR_ENV];
        process.env.SATORI_EVAL_FORCE_RERANK = "full24";
        assert.equal(resolveEvalForceRerank("full"), undefined);

        process.env[SATORI_EVAL_CAPTURE_DIR_ENV] = "/tmp/satori-eval-test";
        assert.equal(resolveEvalForceRerank("none"), undefined);
        delete process.env.SATORI_EVAL_FORCE_RERANK;
        const live = await execute();
        const liveRecord = JSON.stringify(live.recorder.record);
        const liveDiagnostics = structuredClone(live.diag);
        const liveScored = structuredClone(live.outcome.scored);
        assert.equal(live.outcome.rerankerApplied, false);
        assert.equal(live.diag.rerankerCalls, 0);
        assert.equal(live.recorder.record.adaptive.tier0?.skip, true);
        assert.equal(live.recorder.record.adaptive.deferredEnrichment.ran, false);
        assert.equal(live.outcome.scored[0]?.result.relativePath, "src/webhook.ts");

        for (const mode of ["adaptive", "full24"] as const) {
            process.env.SATORI_EVAL_FORCE_RERANK = mode;
            const forced = await execute();
            assert.equal(forced.recorder.record.forceRerank, mode);
            assert.equal(forced.recorder.record.adaptive.tier0, undefined);
            assert.equal(forced.recorder.record.adaptive.deferredEnrichment.ran, true);
            assert.equal(forced.outcome.rerankerApplied, true);
            assert.equal(forced.diag.rerankerCalls, 1);
            if (mode === "full24") {
                assert.deepEqual(forced.recorder.record.adaptive.adaptiveBudget, { tier: "full", maxDocuments: 24 });
            }
            assert.equal(forced.recorder.record.postPolicy?.finalPolicyOrder[0]?.relativePath, "src/webhook_real.ts");
        }
        assert.equal(JSON.stringify(live.recorder.record), liveRecord);
        assert.deepEqual(live.diag, liveDiagnostics);
        assert.deepEqual(live.outcome.scored, liveScored);
    } finally {
        if (savedCapture === undefined) delete process.env[SATORI_EVAL_CAPTURE_DIR_ENV];
        else process.env[SATORI_EVAL_CAPTURE_DIR_ENV] = savedCapture;
        if (savedForce === undefined) delete process.env.SATORI_EVAL_FORCE_RERANK;
        else process.env.SATORI_EVAL_FORCE_RERANK = savedForce;
    }
});
