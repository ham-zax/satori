import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
    JsonNavigationStore,
    type RelationshipManifest,
    type RelationshipRecord,
    type SymbolRecord,
    type SymbolRegistry,
} from "@satori-code/core";
import {
    attachSearchRelationshipEvidence,
    buildVerifiedRelationshipAttachment,
    queryFastReferencePeers,
} from "./search-relationship-evidence.js";
import { attachSearchEvidence } from "./search-evidence-composer.js";
import { runExactRegistryFastPath, type SearchExactFastPathHost, type SearchExactFastPathInput } from "./search-exact-fast-path.js";
import { buildSearchQueryPlan, parseSearchOperators } from "./search-query-planning.js";
import { SearchQuerySupport } from "./search-query-support.js";
import type { CapabilityResolver } from "./capabilities.js";
import type { SearchGroupedResponseEnvelope } from "./search-types.js";
import { callGraphInputSchema } from "../tools/call_graph.js";

function sha256(text: string): string {
    return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

function makeSupport(): SearchQuerySupport {
    return new SearchQuerySupport({
        normalizeSearchPath: (value) => value.replace(/\\/g, "/").replace(/^\/+/, ""),
        hasPathSegment: () => false,
        isGeneratedPath: () => false,
        isTestPath: (p) => /\.test\./.test(p),
        isFixturePath: () => false,
        isDocPath: () => false,
        getContextActiveIgnorePatterns: () => [],
        getContextTrackedRelativePaths: () => [],
        classifyPathCategory: (p) => (/\.test\./.test(p) ? "tests" : "core"),
        shouldIncludeCategoryInScope: () => true,
        capabilities: { hasReranker: () => false } as unknown as CapabilityResolver,
        runtimeFingerprint: {} as never,
        reranker: null,
        gitignoreForceReloadEveryN: 1000,
    });
}

function makeRegistry(symbols: SymbolRecord[]): SymbolRegistry {
    const symbolsByInstanceId = new Map<string, SymbolRecord>();
    const symbolsByKey = new Map<string, SymbolRecord[]>();
    const symbolsByFile = new Map<string, SymbolRecord[]>();
    const symbolsByLabel = new Map<string, SymbolRecord[]>();
    const symbolsByQualifiedName = new Map<string, SymbolRecord[]>();
    const symbolsByName = new Map<string, SymbolRecord[]>();
    const filesMap = new Map<string, { path: string; hash: string; language: string; symbolCount: number }>();
    for (const sym of symbols) {
        symbolsByInstanceId.set(sym.symbolInstanceId, sym);
        symbolsByKey.set(sym.symbolKey, [...(symbolsByKey.get(sym.symbolKey) ?? []), sym]);
        symbolsByFile.set(sym.file, [...(symbolsByFile.get(sym.file) ?? []), sym]);
        symbolsByLabel.set(sym.label, [...(symbolsByLabel.get(sym.label) ?? []), sym]);
        symbolsByQualifiedName.set(sym.qualifiedName, [...(symbolsByQualifiedName.get(sym.qualifiedName) ?? []), sym]);
        symbolsByName.set(sym.name, [...(symbolsByName.get(sym.name) ?? []), sym]);
        const prev = filesMap.get(sym.file);
        filesMap.set(sym.file, {
            path: sym.file,
            hash: sym.fileHash,
            language: sym.language,
            symbolCount: (prev?.symbolCount ?? 0) + 1,
        });
    }
    return {
        manifest: {
            builtAt: "2026-12-13T00:00:00.000Z",
            files: [...filesMap.values()].map((f) => ({
                ...f,
                definitionStatus: "definitions_present" as const,
                structuralStatus: "complete" as const,
            })),
        } as SymbolRegistry["manifest"],
        symbols,
        symbolsByInstanceId,
        symbolsByKey,
        symbolsByFile,
        symbolsByLabel,
        symbolsByQualifiedName,
        symbolsByName,
        warnings: [],
    };
}

function writeNavFixture(input: {
    root: string;
    manifestHash: string;
    records: RelationshipRecord[];
}): { navigationRoot: string; publicationId: string; store: JsonNavigationStore; firstShardPath: string } {
    const publicationId = "pub-rel-test";
    const navigationRoot = path.join(input.root, ".nav", publicationId, "navigation");
    const relRoot = path.join(navigationRoot, "relationships");
    const byFileDir = path.join(relRoot, "by-file");
    fs.mkdirSync(byFileDir, { recursive: true });
    const recordsByFile = new Map<string, RelationshipRecord[]>();
    for (const record of input.records) {
        recordsByFile.set(record.file, [...(recordsByFile.get(record.file) ?? []), record]);
    }
    const manifestFiles: RelationshipManifest["files"] = [];
    let firstShardPath = "";
    for (const [filePath, fileRecords] of [...recordsByFile.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
        const fileHash = sha256(filePath);
        const shardName = `${sha256(`${filePath}\0${fileHash}`).slice(0, 32)}.json`;
        const shardRelPath = path.posix.join("relationships", "by-file", shardName);
        const shardAbsPath = path.join(byFileDir, shardName);
        if (!firstShardPath) firstShardPath = shardAbsPath;
        const shardBody = JSON.stringify({
            schemaVersion: "relationship_file_contribution_v5",
            path: filePath,
            hash: fileHash,
            relationships: fileRecords,
        });
        fs.writeFileSync(shardAbsPath, shardBody, "utf8");
        manifestFiles.push({
            path: filePath,
            hash: fileHash,
            shardPath: shardRelPath,
            relationshipCount: fileRecords.length,
            analysisEvidencePresent: false,
            shardBytes: Buffer.byteLength(shardBody, "utf8"),
            shardSha256: sha256(shardBody),
        });
    }
    const manifest: RelationshipManifest = {
        schemaVersion: "relationship_v5",
        fileContributionSchemaVersion: "relationship_file_contribution_v5",
        symbolRegistryManifestHash: input.manifestHash,
        relationshipVersion: "rel-v1",
        builtAt: "2026-12-13T00:00:00.000Z",
        providerCoverage: [],
        files: manifestFiles,
    };
    fs.writeFileSync(path.join(relRoot, "manifest.json"), JSON.stringify(manifest), "utf8");
    return { navigationRoot, publicationId, store: new JsonNavigationStore(), firstShardPath };
}

function makeFastPathInput(
    root: string,
    query: string,
    overrides: Partial<SearchExactFastPathInput> = {},
): SearchExactFastPathInput {
    const parsedOperators = parseSearchOperators(query);
    const queryPlan = buildSearchQueryPlan(parsedOperators.semanticQuery, true, parsedOperators);
    return {
        absolutePath: root,
        effectiveRoot: root,
        requestedSubdirectory: null,
        query,
        scope: "runtime",
        groupBy: "symbol",
        resultMode: "grouped",
        limit: 20,
        disclosureLimit: 8,
        includeResultIndex: false,
        sourceExcerpts: true,
        debugMode: "none",
        rankingMode: "default",
        semanticQuery: parsedOperators.semanticQuery,
        parsedOperators,
        queryPlan,
        freshnessDecision: {
            mode: "skipped_recent",
            checkedAt: "2026-12-13T00:00:00.000Z",
            thresholdMs: 180_000,
        },
        freshnessSummary: {
            syncMode: "skipped_recent",
            lastSyncAt: null,
            changedFileCount: 0,
            gitDirtyFilesConsidered: true,
            changedFilesBoostApplied: false,
            changedFilesBoostSkippedForLargeChangeSet: false,
        },
        partialIndexSearchWarnings: [],
        phaseTimings: {
            prepareRead: 0, trackedRootResolution: 0, completionProof: 0, collectionProbe: 0,
            ensureFreshness: 0, exactRegistry: 0, semanticSearch: 0, trackedLexical: 0,
            rerank: 0, registryLoad: 0, grouping: 0, navigationValidation: 0,
            freshnessCheckpointProof: 0, freshnessExactPathComparison: 0,
            incrementalPublication: 0, publicationSourceNavigationLoad: 0, publicationFork: 0,
            publicationPayloadDelta: 0, publicationNavigationCheckpoint: 0,
            publicationNavigationDelta: 0, publicationRelationshipLoad: 0,
            publicationRelationshipDelta: 0, publicationSidecarStage: 0,
            publicationCheckpointStage: 0, publicationPayloadCount: 0,
            publicationActivation: 0, finalSourceValidation: 0,
        },
        readiness: {
            proofMode: "warm",
            invalidationReason: "none",
            operations: {
                preparedCacheLookups: 0, preparedCacheHits: 0, coldReadinessChecks: 0,
                postFreshnessColdChecks: 0, warmReceiptRevalidations: 0,
                registryLoads: 0, navigationValidationRuns: 0,
            },
        },
        candidateLimit: 20,
        maxAttempts: 1,
        operatorSummary: { prefixBlockChars: 0, lang: [], path: [], excludePath: [], must: [], exclude: [] },
        filterSummary: {
            removedByRequestedSubdirectory: 0, removedByScope: 0, removedByLanguage: 0,
            removedByPathInclude: 0, removedByPathExclude: 0, removedByMust: 0, removedByExclude: 0,
        },
        changedFilesState: { available: true, files: new Set() },
        observedChangedFilesState: { available: true, files: new Set() },
        changedFilesCount: 0,
        changedFilesBoostSkippedForLargeChangeSet: false,
        dirtyFilesNotFreshened: false,
        rankingProvenance: {
            semanticPassesUsed: [], lexicalPassesUsed: [], livePathSupplementUsed: false,
            lexicalFileScanUsed: false, rerankApplied: false, exactMatchPinningApplied: false,
            registryRepairGroupCount: 0,
        },
        previewMaxBytes: 768,
        navigationAuthority: "valid",
        ...overrides,
    };
}

function withTempRepo(run: (root: string) => Promise<void>): Promise<void> {
    const rawRoot = fs.mkdtempSync(path.join(os.tmpdir(), "satori-b3-rel-"));
    const root = fs.realpathSync(rawRoot);
    return run(root).finally(() => {
        fs.rmSync(root, { recursive: true, force: true });
    });
}

test("explicit caller/callee/test queries attach verified compact graph evidence and zero bytes on bare queries (B3)", async () => {
    await withTempRepo(async (root) => {
        const coreFile = "src/core.ts";
        const callerFile = "src/caller.ts";
        const calleeFile = "src/callee.ts";
        const testFile = "src/core.test.ts";

        const coreText = [
            "import { helperCallee } from './callee';",
            "export function targetService() {",
            "    return sameFileHelper() + helperCallee();",
            "}",
            "function sameFileHelper() {",
            "    return 1;",
            "}",
            "export function sameFileCaller() {",
            "    return targetService();",
            "}",
        ].join("\n");
        const callerText = "import { targetService } from './core';\nexport function crossFileCaller() {\n    return targetService();\n}\n";
        const calleeText = "export function helperCallee() {\n    return 2;\n}\n";
        const testText = "import { targetService } from './core';\nexport function testTargetService() {\n    return targetService();\n}\n";

        fs.mkdirSync(path.join(root, "src"), { recursive: true });
        fs.writeFileSync(path.join(root, coreFile), coreText, "utf8");
        fs.writeFileSync(path.join(root, callerFile), callerText, "utf8");
        fs.writeFileSync(path.join(root, calleeFile), calleeText, "utf8");
        fs.writeFileSync(path.join(root, testFile), testText, "utf8");

        const makeSym = (
            id: string, name: string, file: string, span: { startLine: number; endLine: number }, text: string,
        ): SymbolRecord => ({
            symbolKey: `${file}:${span.startLine}:${span.endLine}:function:${name}`,
            symbolInstanceId: id,
            name,
            qualifiedName: name,
            parentQualifiedNamePath: [],
            kind: "function",
            file,
            label: `function ${name}()`,
            span,
            language: "typescript",
            fileHash: sha256(text),
            extractorVersion: "1.0.0",
        });

        const symTarget = makeSym("sym_target", "targetService", coreFile, { startLine: 2, endLine: 4 }, coreText);
        const symSameCallee = makeSym("sym_same_callee", "sameFileHelper", coreFile, { startLine: 5, endLine: 7 }, coreText);
        const symSameCaller = makeSym("sym_same_caller", "sameFileCaller", coreFile, { startLine: 8, endLine: 10 }, coreText);
        const symCrossCaller = makeSym("sym_cross_caller", "crossFileCaller", callerFile, { startLine: 2, endLine: 4 }, callerText);
        const symCrossCallee = makeSym("sym_cross_callee", "helperCallee", calleeFile, { startLine: 1, endLine: 3 }, calleeText);
        const symTestCaller = makeSym("sym_test_caller", "testTargetService", testFile, { startLine: 2, endLine: 4 }, testText);

        const registry = makeRegistry([
            symTarget, symSameCallee, symSameCaller, symCrossCaller, symCrossCallee, symTestCaller,
        ]);
        const manifestHash = "man-b3-1";
        const records: RelationshipRecord[] = [
            {
                type: "CALLS", file: callerFile,
                sourceKey: symCrossCaller.symbolKey,
                sourceInstanceId: symCrossCaller.symbolInstanceId,
                targetKey: symTarget.symbolKey,
                targetInstanceId: symTarget.symbolInstanceId,
                span: { startLine: 3, endLine: 3 },
                confidence: "high", strategy: "rule", resolutionAuthority: "direct_binding",
            },
            {
                type: "CALLS", file: coreFile,
                sourceKey: symSameCaller.symbolKey,
                sourceInstanceId: symSameCaller.symbolInstanceId,
                targetKey: symTarget.symbolKey,
                targetInstanceId: symTarget.symbolInstanceId,
                span: { startLine: 9, endLine: 9 },
                confidence: "high", strategy: "rule", resolutionAuthority: "direct_binding",
            },
            {
                type: "CALLS", file: coreFile,
                sourceKey: symTarget.symbolKey,
                sourceInstanceId: symTarget.symbolInstanceId,
                targetKey: symCrossCallee.symbolKey,
                targetInstanceId: symCrossCallee.symbolInstanceId,
                span: { startLine: 3, endLine: 3 },
                confidence: "high", strategy: "rule", resolutionAuthority: "direct_binding",
            },
            {
                type: "CALLS", file: coreFile,
                sourceKey: symTarget.symbolKey,
                sourceInstanceId: symTarget.symbolInstanceId,
                targetKey: symSameCallee.symbolKey,
                targetInstanceId: symSameCallee.symbolInstanceId,
                span: { startLine: 3, endLine: 3 },
                confidence: "high", strategy: "rule", resolutionAuthority: "direct_binding",
            },
            {
                type: "TESTS", file: testFile,
                sourceKey: symTestCaller.symbolKey,
                sourceInstanceId: symTestCaller.symbolInstanceId,
                targetKey: symTarget.symbolKey,
                targetInstanceId: symTarget.symbolInstanceId,
                span: { startLine: 3, endLine: 3 },
                confidence: "high", strategy: "rule", resolutionAuthority: "direct_binding",
            },
        ];
        const nav = writeNavFixture({ root, manifestHash, records });

        let navStoreCalls = 0;
        const makeHostWithNav = (overrides: Partial<SearchExactFastPathHost> = {}): SearchExactFastPathHost => ({
            searchQuerySupport: makeSupport(),
            measureSearchPhase: async (_phase, run) => run(),
            isPublishedSource: (symbol) => registry.symbolsByInstanceId.has(symbol.symbolInstanceId),
            loadRegistryManifest: async () => ({ status: "ok", registry, manifestHash }),
            loadRegistryValidatedRelationshipNavigation: async () => ({ relationshipReady: true }),
            buildRelationshipBackedCallGraph: async () => {
                throw new Error("should not call full buildRelationshipBackedCallGraph when fast peers succeed");
            },
            getNavigationStore: () => {
                navStoreCalls += 1;
                return nav.store;
            },
            navigationAddress: { publicationId: nav.publicationId, navigationRoot: nav.navigationRoot },
            buildChangedCodeDebug: async () => undefined,
            buildGeneratedArtifactsVerificationHint: () => undefined,
            getSearchNavigationHelpers: () => ({
                now: () => Date.parse("2026-12-13T00:00:00.000Z"),
                sanitizeIndexedRelativeFilePath: (f: string) => f,
                isCallGraphLanguageSupported: () => true,
                getOutlineStatusForLanguage: () => "ok",
            }),
            now: () => Date.parse("2026-12-13T00:00:00.000Z"),
            ...overrides,
        });

        // 1. Bare symbol query -> ZERO navigation store lookups and ZERO relationship bytes.
        navStoreCalls = 0;
        const bareOut = await runExactRegistryFastPath(
            makeFastPathInput(root, "targetService"),
            makeHostWithNav(),
        );
        assert.equal(bareOut.kind, "handled");
        assert.equal(navStoreCalls, 0);
        if (bareOut.kind === "handled") {
            assert.equal(bareOut.relationshipEvidence, undefined);
            assert.equal(bareOut.referenceTarget, undefined);
        }

        // 2. Explicit callers query -> both cross-file and same-file callers verified in 1 call;
        //    complete 1-hop clears redundant call_graph action.
        const callersOut = await runExactRegistryFastPath(
            makeFastPathInput(root, "callers of targetService"),
            makeHostWithNav(),
        );
        assert.equal(callersOut.kind, "handled");
        if (callersOut.kind !== "handled" || callersOut.finalized.kind !== "ok") return;
        assert.equal(callersOut.finalized.envelope.resultMode, "grouped");
        if (callersOut.finalized.envelope.resultMode !== "grouped") return;
        assert.ok(callersOut.relationshipEvidence);
        let env = attachSearchEvidence({
            envelope: callersOut.finalized.envelope,
            sourceExcerpt: callersOut.sourceExcerpt,
            referenceSeeking: true,
            referenceDirection: "callers",
            referenceTarget: callersOut.referenceTarget,
            maxResponseBytes: 48 * 1024,
        });
        env = attachSearchRelationshipEvidence({
            envelope: env,
            attachment: callersOut.relationshipEvidence,
            maxResponseBytes: 48 * 1024,
        });
        assert.equal(env.edges?.length, 2);
        assert.deepEqual(
            env.edges?.map((e) => [e.srcSymbolId, e.dstSymbolId, e.site.file, e.site.startLine, e.siteProvenance]),
            [
                ["sym_cross_caller", "sym_target", callerFile, 3, "recorded_call_site"],
                ["sym_same_caller", "sym_target", coreFile, 9, "recorded_call_site"],
            ],
        );
        assert.equal(env.nodes?.every((n) => n.freshness?.sourceState === "fresh"), true);
        assert.equal(env.hints?.relationshipCoverage?.exhaustive, false);
        assert.equal(env.hints?.relationshipCoverage?.freshness, "verified");
        assert.equal(env.hints?.relationshipCoverage?.counts.returnedCallers, 2);
        assert.equal(env.recommendedNextAction, undefined);

        // 3. Explicit callees query -> both cross-file and same-file callees verified.
        const calleesOut = await runExactRegistryFastPath(
            makeFastPathInput(root, "what does targetService call"),
            makeHostWithNav(),
        );
        assert.equal(calleesOut.kind, "handled");
        if (calleesOut.kind !== "handled" || calleesOut.finalized.kind !== "ok") return;
        assert.equal(calleesOut.relationshipEvidence?.coverage.direction, "callees");
        assert.equal(calleesOut.relationshipEvidence?.edges.length, 2);
        assert.deepEqual(
            calleesOut.relationshipEvidence?.edges.map((e) => [e.dstSymbolId, e.confidence, e.strategy]),
            [
                ["sym_cross_callee", 0.95, "rule"],
                ["sym_same_callee", 0.95, "rule"],
            ],
        );

        // 4. Explicit caller+tests query attaches testReferences too.
        const testsOut = await runExactRegistryFastPath(
            makeFastPathInput(root, "who calls targetService tests"),
            makeHostWithNav(),
        );
        assert.equal(testsOut.kind, "handled");
        if (testsOut.kind !== "handled") return;
        assert.equal(testsOut.relationshipEvidence?.testReferences?.length, 1);
        assert.equal(testsOut.relationshipEvidence?.testReferences?.[0]?.symbolId, "sym_test_caller");
        assert.equal(testsOut.relationshipEvidence?.coverage.counts.returnedTestReferences, 1);

        // 5. Path scope filter (-path:) excludes out-of-scope peers and preserves call_graph follow-up.
        const scopedOut = await runExactRegistryFastPath(
            makeFastPathInput(root, "-path:src/caller.ts callers of targetService"),
            makeHostWithNav(),
        );
        assert.equal(scopedOut.kind, "handled");
        if (scopedOut.kind !== "handled" || scopedOut.finalized.kind !== "ok") return;
        if (scopedOut.finalized.envelope.resultMode !== "grouped") return;
        assert.deepEqual(
            scopedOut.relationshipEvidence?.edges.map((e) => e.srcSymbolId),
            ["sym_same_caller"],
        );
        assert.equal(scopedOut.relationshipEvidence?.coverage.counts.scopeFilteredOmitted, 1);
        let scopedEnv = attachSearchEvidence({
            envelope: scopedOut.finalized.envelope,
            sourceExcerpt: scopedOut.sourceExcerpt,
            referenceSeeking: true,
            referenceDirection: "callers",
            referenceTarget: scopedOut.referenceTarget,
            maxResponseBytes: 48 * 1024,
        });
        scopedEnv = attachSearchRelationshipEvidence({
            envelope: scopedEnv,
            attachment: scopedOut.relationshipEvidence,
            maxResponseBytes: 48 * 1024,
        });
        assert.equal(scopedEnv.recommendedNextAction?.tool, "call_graph");

        // 6. Tight byte budget drops optional relationship attachment while keeping source & B2 call_graph action.
        const baseWithB2 = attachSearchEvidence({
            envelope: callersOut.finalized.envelope,
            sourceExcerpt: callersOut.sourceExcerpt,
            referenceSeeking: true,
            referenceDirection: "callers",
            referenceTarget: callersOut.referenceTarget,
            maxResponseBytes: 48 * 1024,
        });
        const baseBytes = Buffer.byteLength(JSON.stringify(baseWithB2), "utf8");
        const tight = attachSearchRelationshipEvidence({
            envelope: baseWithB2,
            attachment: callersOut.relationshipEvidence,
            maxResponseBytes: baseBytes + 16,
        });
        assert.equal(tight.nodes, undefined);
        assert.equal(tight.edges, undefined);
        assert.equal(tight.hints?.relationshipCoverage, undefined);
        assert.deepEqual(tight, baseWithB2);
        assert.equal(tight.recommendedNextAction?.tool, "call_graph");
        assert.deepEqual(callGraphInputSchema.parse(tight.recommendedNextAction?.args), {
            path: root,
            symbolRef: { file: coreFile, symbolId: "sym_target", span: { startLine: 2, endLine: 4 } },
            direction: "callers",
        });

        // 7. Mutated caller file on disk (even without dirty flag) omits stale caller and preserves call_graph.
        fs.writeFileSync(path.join(root, callerFile), callerText + "\n// mutated on disk\n", "utf8");
        const dirtyPeerOut = await runExactRegistryFastPath(
            makeFastPathInput(root, "callers of targetService"),
            makeHostWithNav(),
        );
        assert.equal(dirtyPeerOut.kind, "handled");
        if (dirtyPeerOut.kind !== "handled" || dirtyPeerOut.finalized.kind !== "ok") return;
        if (dirtyPeerOut.finalized.envelope.resultMode !== "grouped") return;
        assert.deepEqual(
            dirtyPeerOut.relationshipEvidence?.edges.map((e) => e.srcSymbolId),
            ["sym_same_caller"],
        );
        assert.equal(dirtyPeerOut.relationshipEvidence?.coverage.freshness, "partial_dirty_omitted");
        assert.equal(dirtyPeerOut.relationshipEvidence?.coverage.counts.dirtyPeersOmitted, 1);
        assert.ok(dirtyPeerOut.relationshipEvidence?.coverage.warnings?.includes("RELATIONSHIP_DIRTY_PEERS_OMITTED"));
        let dirtyPeerEnv = attachSearchEvidence({
            envelope: dirtyPeerOut.finalized.envelope,
            sourceExcerpt: dirtyPeerOut.sourceExcerpt,
            referenceSeeking: true,
            referenceDirection: "callers",
            referenceTarget: dirtyPeerOut.referenceTarget,
            maxResponseBytes: 48 * 1024,
        });
        dirtyPeerEnv = attachSearchRelationshipEvidence({
            envelope: dirtyPeerEnv,
            attachment: dirtyPeerOut.relationshipEvidence,
            maxResponseBytes: 48 * 1024,
        });
        assert.equal(dirtyPeerEnv.recommendedNextAction?.tool, "call_graph");

        // 8. Mutated target file on disk (even without dirty flag) omits relationship evidence completely.
        fs.writeFileSync(path.join(root, coreFile), coreText + "\n// target mutated\n", "utf8");
        const dirtyTargetOut = await runExactRegistryFastPath(
            makeFastPathInput(root, "callers of targetService"),
            makeHostWithNav(),
        );
        assert.equal(dirtyTargetOut.kind, "handled");
        if (dirtyTargetOut.kind === "handled") {
            assert.equal(dirtyTargetOut.relationshipEvidence, undefined);
        }

        // 9. Authority loss fails closed without emitting relationship evidence.
        fs.writeFileSync(path.join(root, coreFile), coreText, "utf8");
        fs.writeFileSync(path.join(root, callerFile), callerText, "utf8");
        const deniedAuthOut = await runExactRegistryFastPath(
            makeFastPathInput(root, "callers of targetService"),
            makeHostWithNav({ validatePreparedAuthority: async () => false }),
        );
        assert.equal(deniedAuthOut.kind, "handled");
        if (deniedAuthOut.kind === "handled") {
            assert.equal(deniedAuthOut.relationshipEvidence, undefined);
        }
    });
});

test("queryFastReferencePeers falls back on Python suppressed low-confidence edges and corrupt shards", async () => {
    await withTempRepo(async (root) => {
        const pyFile = "src/service.py";
        const pyText = "def target_py():\n    return 1\n\ndef caller_py():\n    return target_py()\n";
        fs.mkdirSync(path.join(root, "src"), { recursive: true });
        fs.writeFileSync(path.join(root, pyFile), pyText, "utf8");

        const symTarget: SymbolRecord = {
            symbolKey: `${pyFile}:1:2:function:target_py`,
            symbolInstanceId: "sym_py_target",
            name: "target_py",
            qualifiedName: "target_py",
            parentQualifiedNamePath: [],
            kind: "function",
            file: pyFile,
            label: "def target_py()",
            span: { startLine: 1, endLine: 2 },
            language: "python",
            fileHash: sha256(pyText),
            extractorVersion: "1.0.0",
        };
        const symCaller: SymbolRecord = {
            ...symTarget,
            symbolKey: `${pyFile}:4:5:function:caller_py`,
            symbolInstanceId: "sym_py_caller",
            name: "caller_py",
            qualifiedName: "caller_py",
            label: "def caller_py()",
            span: { startLine: 4, endLine: 5 },
        };
        const registry = makeRegistry([symTarget, symCaller]);
        const manifestHash = "man-py-1";
        const nav = writeNavFixture({
            root,
            manifestHash,
            records: [{
                type: "CALLS",
                file: pyFile,
                sourceKey: symCaller.symbolKey,
                sourceInstanceId: symCaller.symbolInstanceId,
                targetKey: symTarget.symbolKey,
                targetInstanceId: symTarget.symbolInstanceId,
                span: { startLine: 5, endLine: 5 },
                confidence: "low",
                strategy: "heuristic",
            }],
        });

        // Python suppressed low-confidence edges must return null to preserve dynamic fallback path.
        const pyRes = await queryFastReferencePeers({
            codebaseRoot: root,
            publicationId: nav.publicationId,
            navigationRoot: nav.navigationRoot,
            registry,
            registryManifestHash: manifestHash,
            navigationStore: nav.store,
            targetSymbol: symTarget,
            direction: "callers",
            limit: 20,
            filterSymbol: () => true,
        });
        assert.equal(pyRes, null);

        // Corrupting the shard must fail closed (return null).
        fs.writeFileSync(nav.firstShardPath, "{corrupt json", "utf8");
        const corruptRes = await queryFastReferencePeers({
            codebaseRoot: root,
            publicationId: nav.publicationId,
            navigationRoot: nav.navigationRoot,
            registry,
            registryManifestHash: manifestHash,
            navigationStore: new JsonNavigationStore(),
            targetSymbol: { ...symTarget, language: "typescript" },
            direction: "callers",
            limit: 20,
            filterSymbol: () => true,
        });
        assert.equal(corruptRes, null);
    });
});

for (const warning of ["RELATIONSHIP_TRAVERSAL_LIMIT_REACHED", "RELATIONSHIP_TEST_CALLERS_CAPPED:1"]) {
    test(`attachSearchRelationshipEvidence abstains on truncated target source and keeps call_graph for ${warning}`, async () => {
        await withTempRepo(async (root) => {
            const file = "src/owner.ts";
            const text = "export function owner() {\n    return 1;\n}\n";
            fs.mkdirSync(path.join(root, "src"), { recursive: true });
            fs.writeFileSync(path.join(root, file), text, "utf8");
            const symTarget: SymbolRecord = {
                symbolKey: `${file}:1:3:function:owner`,
                symbolInstanceId: "sym_owner",
                name: "owner",
                qualifiedName: "owner",
                parentQualifiedNamePath: [],
                kind: "function",
                file,
                label: "function owner()",
                span: { startLine: 1, endLine: 3 },
                language: "typescript",
                fileHash: sha256(text),
                extractorVersion: "1.0.0",
            };
            const symCaller: SymbolRecord = {
                ...symTarget,
                symbolKey: `${file}:1:3:function:caller`,
                symbolInstanceId: "sym_caller",
                name: "caller",
                qualifiedName: "caller",
                label: "function caller()",
            };
            const registry = makeRegistry([symTarget, symCaller]);
            const attachment = await buildVerifiedRelationshipAttachment({
                codebaseRoot: root,
                targetSymbol: symTarget,
                registry,
                neighbors: {
                    status: "ok",
                    rootPath: root,
                    manifest: { providerCoverage: [] } as unknown as RelationshipManifest,
                    visitedSymbolInstanceIds: ["sym_owner", "sym_caller"],
                    records: [{
                        type: "CALLS", file,
                        sourceKey: symCaller.symbolKey,
                        sourceInstanceId: "sym_caller",
                        targetKey: symTarget.symbolKey,
                        targetInstanceId: "sym_owner",
                        confidence: "high", strategy: "rule",
                    }],
                    suppressedLowConfidenceRecords: [],
                    warnings: [warning],
                },
                direction: "callers",
                testRecords: [],
                isPublishedSource: () => true,
            });
            assert.ok(attachment);
            assert.equal(attachment.edges[0]?.siteProvenance, "symbol_start_fallback");
            assert.equal(attachment.coverage.counts.truncated, true);

            const truncatedTargetEnvelope = {
                status: "ok",
                resultMode: "grouped",
                path: root,
                codebaseRoot: root,
                results: [{
                    target: { file, symbolId: "sym_owner", span: { startLine: 1, endLine: 3 } },
                    displayLabel: "function owner()",
                    language: "typescript",
                    symbolKind: "function",
                    quality: { owner: "high", semantic: "high" },
                    preview: "owner",
                    navigation: { graph: "ready", inbound: "verify" },
                }],
                hydratedExactSource: {
                    file, symbolId: "sym_owner",
                    span: { startLine: 1, endLine: 3 },
                    returnedSpan: { startLine: 1, endLine: 2 },
                    completeSymbolReturned: false,
                    truncated: true,
                    content: "export function owner() {\n    return 1;",
                    sourceAuthority: "publication_hash_matched",
                },
            } as unknown as SearchGroupedResponseEnvelope;

            // Truncated target body must NOT receive relationship attachment.
            assert.strictEqual(
                attachSearchRelationshipEvidence({
                    envelope: truncatedTargetEnvelope,
                    attachment,
                    maxResponseBytes: 48 * 1024,
                }),
                truncatedTargetEnvelope,
            );

            // Complete target body with truncated graph keeps call_graph follow-up.
            const completeTargetEnvelope = {
                ...truncatedTargetEnvelope,
                hydratedExactSource: {
                    ...truncatedTargetEnvelope.hydratedExactSource!,
                    returnedSpan: { startLine: 1, endLine: 3 },
                    completeSymbolReturned: true,
                    truncated: false,
                    content: text,
                },
            } as unknown as SearchGroupedResponseEnvelope;
            const attached = attachSearchRelationshipEvidence({
                envelope: completeTargetEnvelope,
                attachment,
                maxResponseBytes: 48 * 1024,
            });
            assert.equal(attached.edges?.length, 1);
            assert.equal(attached.recommendedNextAction?.tool, "call_graph");
            assert.equal(attached.recommendedNextAction?.resultIndex, 0);
        });
    });
}
