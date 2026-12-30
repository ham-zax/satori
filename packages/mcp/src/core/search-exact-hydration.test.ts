import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
    buildSymbolRecordsForFile,
    createLanguageAnalysisService,
    type SymbolRecord,
    type SymbolRegistry,
} from "@satori-code/core";
import { attachSearchEvidence } from "./search-evidence-composer.js";
import { CapabilityResolver } from "./capabilities.js";
import type { ContextMcpConfig } from "../config.js";
import {
    runExactRegistryFastPath,
    type SearchExactFastPathHost,
    type SearchExactFastPathInput,
} from "./search-exact-fast-path.js";
import {
    EXACT_HYDRATION_MAX_LINES,
    EXACT_HYDRATION_MAX_SOURCE_BYTES,
    attachHydratedExactSource,
} from "./search-exact-registry-hit.js";
import { buildSearchQueryPlan, parseSearchOperators } from "./search-query-planning.js";
import { SearchQuerySupport } from "./search-query-support.js";
import { createSessionWorkspacePolicy } from "./session-workspace-policy.js";
import { searchCodebaseTool } from "../tools/search_codebase.js";
import type { ToolContext } from "../tools/types.js";

function sha256(text: string): string {
    return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

function makeSupport(): SearchQuerySupport {
    return new SearchQuerySupport({
        normalizeSearchPath: (value) => value,
        hasPathSegment: () => false,
        isGeneratedPath: () => false,
        isTestPath: () => false,
        isFixturePath: () => false,
        isDocPath: () => false,
        getContextActiveIgnorePatterns: () => [],
        getContextTrackedRelativePaths: () => [],
        classifyPathCategory: () => "core",
        shouldIncludeCategoryInScope: () => true,
        capabilities: {
            hasReranker: () => false,
        } as unknown as CapabilityResolver,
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
    for (const sym of symbols) {
        symbolsByInstanceId.set(sym.symbolInstanceId, sym);
        symbolsByKey.set(sym.symbolKey, [...(symbolsByKey.get(sym.symbolKey) ?? []), sym]);
        symbolsByFile.set(sym.file, [...(symbolsByFile.get(sym.file) ?? []), sym]);
        symbolsByLabel.set(sym.label, [...(symbolsByLabel.get(sym.label) ?? []), sym]);
        symbolsByQualifiedName.set(sym.qualifiedName, [...(symbolsByQualifiedName.get(sym.qualifiedName) ?? []), sym]);
        symbolsByName.set(sym.name, [...(symbolsByName.get(sym.name) ?? []), sym]);
    }
    return {
        manifest: { builtAt: "2026-11-24T00:00:00.000Z" } as SymbolRegistry["manifest"],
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

function makeHost(
    registry: SymbolRegistry,
    overrides: Partial<SearchExactFastPathHost> = {},
): SearchExactFastPathHost {
    return {
        searchQuerySupport: makeSupport(),
        measureSearchPhase: async (_phase, run) => run(),
        isPublishedSource: (symbol) => registry.symbolsByInstanceId.has(symbol.symbolInstanceId),
        loadRegistryManifest: async () => ({
            status: "ok",
            registry,
            manifestHash: "man-hydration-1",
        }),
        loadRegistryValidatedRelationshipNavigation: async () => ({ relationshipReady: true }),
        buildRelationshipBackedCallGraph: async () => null,
        buildChangedCodeDebug: async () => undefined,
        buildGeneratedArtifactsVerificationHint: () => undefined,
        getSearchNavigationHelpers: () => ({
            now: () => Date.parse("2026-11-24T00:00:00.000Z"),
            sanitizeIndexedRelativeFilePath: (f: string) => f,
            isCallGraphLanguageSupported: () => true,
            getOutlineStatusForLanguage: () => "ok",
        }),
        now: () => Date.parse("2026-11-24T00:00:00.000Z"),
        ...overrides,
    };
}

function makeInput(
    root: string,
    query: string,
    overrides: Partial<SearchExactFastPathInput> = {},
): SearchExactFastPathInput {
    const parsedOperators = parseSearchOperators(query);
    const queryPlan = buildSearchQueryPlan(query, true, parsedOperators);
    return {
        absolutePath: root,
        effectiveRoot: root,
        requestedSubdirectory: null,
        query,
        scope: "runtime",
        groupBy: "symbol",
        resultMode: "grouped",
        limit: 10,
        disclosureLimit: 10,
        includeResultIndex: false,
        debugMode: "none",
        rankingMode: "default",
        semanticQuery: parsedOperators.semanticQuery,
        parsedOperators,
        queryPlan,
        freshnessDecision: {
            mode: "skipped_recent",
            checkedAt: "2026-11-24T00:00:00.000Z",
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
        },
        readiness: {
            proofMode: "warm",
            invalidationReason: "none",
            operations: {
                preparedCacheLookups: 0,
                preparedCacheHits: 0,
                coldReadinessChecks: 0,
                postFreshnessColdChecks: 0,
                warmReceiptRevalidations: 0,
                registryLoads: 0,
                navigationValidationRuns: 0,
            },
        },
        candidateLimit: 10,
        maxAttempts: 1,
        operatorSummary: { prefixBlockChars: 0, lang: [], path: [], excludePath: [], must: [], exclude: [] },
        filterSummary: {
            removedByRequestedSubdirectory: 0,
            removedByScope: 0,
            removedByLanguage: 0,
            removedByPathInclude: 0,
            removedByPathExclude: 0,
            removedByMust: 0,
            removedByExclude: 0,
        },
        changedFilesState: { available: true, files: new Set() },
        observedChangedFilesState: { available: true, files: new Set() },
        changedFilesCount: 0,
        changedFilesBoostSkippedForLargeChangeSet: false,
        dirtyFilesNotFreshened: false,
        rankingProvenance: {
            semanticPassesUsed: [],
            lexicalPassesUsed: [],
            livePathSupplementUsed: false,
            lexicalFileScanUsed: false,
            rerankApplied: false,
            exactMatchPinningApplied: false,
            registryRepairGroupCount: 0,
        },
        previewMaxBytes: 768,
        navigationAuthority: "valid",
        ...overrides,
    };
}

function withTempRepo(run: (root: string) => Promise<void>): Promise<void> {
    const rawRoot = fs.mkdtempSync(path.join(os.tmpdir(), "satori-a5-hydration-"));
    const root = fs.realpathSync(rawRoot);
    return run(root).finally(() => {
        fs.rmSync(root, { recursive: true, force: true });
    });
}

test("default hydrateExact omitted hydrates clean unique exact hits while explicit false disables hydration", async () => {
    await withTempRepo(async (root) => {
        const relFile = "src/service.ts";
        const fileText = [
            "export const HEADER = 1;",
            "export function computeInvoiceTotal(items: number[]): number {",
            "    return items.reduce((sum, item) => sum + item, 0);",
            "}",
        ].join("\n");
        fs.mkdirSync(path.join(root, "src"), { recursive: true });
        fs.writeFileSync(path.join(root, relFile), fileText, "utf8");

        const sym: SymbolRecord = {
            symbolKey: "src/service.ts:2:4:function:computeInvoiceTotal",
            symbolInstanceId: "syminst_compute_invoice_total",
            name: "computeInvoiceTotal",
            qualifiedName: "computeInvoiceTotal",
            parentQualifiedNamePath: [],
            kind: "function",
            file: relFile,
            label: "function computeInvoiceTotal(items: number[]): number",
            span: { startLine: 2, endLine: 4 },
            language: "typescript",
            fileHash: sha256(fileText),
            extractorVersion: "1.0.0",
        };
        const host = makeHost(makeRegistry([sym]));

        const omitted = await runExactRegistryFastPath(
            makeInput(root, "computeInvoiceTotal"),
            host,
        );
        const explicitTrue = await runExactRegistryFastPath(
            makeInput(root, "computeInvoiceTotal", { hydrateExact: true }),
            host,
        );
        const explicitFalse = await runExactRegistryFastPath(
            makeInput(root, "computeInvoiceTotal", { hydrateExact: false, sourceExcerpts: true }),
            host,
        );

        const sourceInput = makeInput(root, "computeInvoiceTotal", { sourceExcerpts: true });
        // Force sourceExcerpt even for a clean, unique exact match.
        const previousHydrateExact = process.env.SATORI_HYDRATE_EXACT;
        process.env.SATORI_HYDRATE_EXACT = "0";
        try {
            const admitted = await runExactRegistryFastPath(sourceInput, host);
            assert.ok(admitted.kind === "handled" && admitted.sourceExcerpt);
            const denied = await runExactRegistryFastPath(sourceInput, {
                ...host, validatePreparedAuthority: async () => false,
            });
            assert.equal(denied.kind, "handled");
            assert.equal(denied.sourceExcerpt, undefined);
            assert.equal(denied.hydratedExactSource, undefined);
        } finally {
            if (previousHydrateExact === undefined) delete process.env.SATORI_HYDRATE_EXACT;
            else process.env.SATORI_HYDRATE_EXACT = previousHydrateExact;
        }

        assert.equal(omitted.kind, "handled");
        assert.equal(explicitTrue.kind, "handled");
        assert.equal(explicitFalse.kind, "handled");
        if (omitted.kind !== "handled" || explicitTrue.kind !== "handled" || explicitFalse.kind !== "handled") return;
        assert.equal(omitted.finalized.kind, "ok");
        assert.equal(explicitTrue.finalized.kind, "ok");
        assert.equal(explicitFalse.finalized.kind, "ok");
        if (omitted.finalized.kind !== "ok" || explicitTrue.finalized.kind !== "ok" || explicitFalse.finalized.kind !== "ok") return;
        assert.equal(omitted.finalized.envelope.resultMode, "grouped");
        assert.equal(explicitTrue.finalized.envelope.resultMode, "grouped");
        assert.equal(explicitFalse.finalized.envelope.resultMode, "grouped");
        if (omitted.finalized.envelope.resultMode !== "grouped" || explicitTrue.finalized.envelope.resultMode !== "grouped" || explicitFalse.finalized.envelope.resultMode !== "grouped") return;

        assert.deepEqual(omitted.hydratedExactSource, explicitTrue.hydratedExactSource);
        assert.equal(omitted.hydratedExactSource?.completeSymbolReturned, true);
        assert.equal(explicitFalse.hydratedExactSource, undefined);
        assert.equal(explicitFalse.sourceExcerpt, undefined);
    });
});

test("clean unique non-oversized exact hit with hydrateExact=true returns complete hydratedExactSource and preserves existing fields", async () => {
    await withTempRepo(async (root) => {
        const relFile = "src/service.ts";
        const bodyLines = [
            "export function resolveBillingPlan(tier: string): number {",
            "    if (tier === 'pro') return 20;",
            "    return 0;",
            "}",
        ];
        const fileText = `// prelude\n${bodyLines.join("\n")}\n// epilogue\n`;
        fs.mkdirSync(path.join(root, "src"), { recursive: true });
        fs.writeFileSync(path.join(root, relFile), fileText, "utf8");

        const sym: SymbolRecord = {
            symbolKey: "src/service.ts:2:5:function:resolveBillingPlan",
            symbolInstanceId: "syminst_resolve_billing_plan",
            name: "resolveBillingPlan",
            qualifiedName: "resolveBillingPlan",
            parentQualifiedNamePath: [],
            kind: "function",
            file: relFile,
            label: "function resolveBillingPlan(tier: string): number",
            span: { startLine: 2, endLine: 5 },
            language: "typescript",
            fileHash: sha256(fileText),
            extractorVersion: "1.0.0",
        };
        const host = makeHost(makeRegistry([sym]));

        const control = await runExactRegistryFastPath(
            makeInput(root, "resolveBillingPlan"),
            host,
        );
        const hydrated = await runExactRegistryFastPath(
            makeInput(root, "resolveBillingPlan", { hydrateExact: true }),
            host,
        );

        assert.equal(control.kind, "handled");
        assert.equal(hydrated.kind, "handled");
        if (control.kind !== "handled" || hydrated.kind !== "handled") return;
        assert.equal(control.finalized.kind, "ok");
        assert.equal(hydrated.finalized.kind, "ok");
        if (control.finalized.kind !== "ok" || hydrated.finalized.kind !== "ok") return;
        assert.equal(control.finalized.envelope.resultMode, "grouped");
        assert.equal(hydrated.finalized.envelope.resultMode, "grouped");
        if (control.finalized.envelope.resultMode !== "grouped" || hydrated.finalized.envelope.resultMode !== "grouped") return;

        const ctrlEnv = control.finalized.envelope;
        const hydEnv = attachHydratedExactSource(hydrated.finalized.envelope, hydrated.hydratedExactSource, 48 * 1024);

        assert.deepEqual(hydEnv.hydratedExactSource, {
            file: relFile,
            symbolId: sym.symbolInstanceId,
            span: { startLine: 2, endLine: 5 },
            returnedSpan: { startLine: 2, endLine: 5 },
            completeSymbolReturned: true,
            truncated: false,
            content: bodyLines.join("\n"),
            sourceAuthority: "publication_hash_matched",
        });

        // Existing result/count/continuation fields are preserved identically,
        // while recommendedNextAction shifts from redundant source-definition read
        // to source-free call_context when the complete symbol is already hydrated.
        assert.deepEqual(hydEnv.results, ctrlEnv.results);
        assert.deepEqual(hydEnv.resultCounts, ctrlEnv.resultCounts);
        assert.deepEqual(hydEnv.continuation, ctrlEnv.continuation);
        assert.ok(ctrlEnv.recommendedNextAction);
        assert.equal(hydEnv.recommendedNextAction?.tool, "read_file");
        const ctrlActionArgs = ctrlEnv.recommendedNextAction.args as { open_symbol: Record<string, unknown> };
        assert.deepEqual(hydEnv.recommendedNextAction?.args, {
            ...ctrlActionArgs,
            open_symbol: {
                ...ctrlActionArgs.open_symbol,
                context: {
                    preset: "call_context",
                    include: { source: false },
                },
            },
        });
        assert.match(hydEnv.recommendedNextAction?.reason ?? "", /already in hydratedExactSource/);

        // SATORI_HYDRATE_EXACT=0 disables hydration when hydrateExact is omitted,
        // while explicit hydrateExact=true still overrides it.
        const prevEnv = process.env.SATORI_HYDRATE_EXACT;
        process.env.SATORI_HYDRATE_EXACT = "0";
        try {
            const envDisabled = await runExactRegistryFastPath(
                makeInput(root, "resolveBillingPlan"),
                host,
            );
            assert.equal(envDisabled.kind, "handled");
            if (envDisabled.kind === "handled") {
                assert.equal(envDisabled.hydratedExactSource, undefined);
            }
            const explicitTrueOverride = await runExactRegistryFastPath(
                makeInput(root, "resolveBillingPlan", { hydrateExact: true }),
                host,
            );
            assert.equal(explicitTrueOverride.kind, "handled");
            if (explicitTrueOverride.kind === "handled") {
                assert.equal(explicitTrueOverride.hydratedExactSource?.completeSymbolReturned, true);
            }
        } finally {
            if (prevEnv === undefined) delete process.env.SATORI_HYDRATE_EXACT;
            else process.env.SATORI_HYDRATE_EXACT = prevEnv;
        }
    });
});

test("clean unique 434-line exact hit within 600-line/24KiB complete budget returns complete hydratedExactSource", async () => {
    await withTempRepo(async (root) => {
        const relFile = "src/search-exact-fast-path.ts";
        const prelude = Array.from({ length: 226 }, (_, i) => `// prelude ${i + 1}`);
        const symbolBody = Array.from({ length: 434 }, (_, i) => (
            i === 0
                ? "export async function runExactRegistryFastPath(): Promise<void> {"
                : i === 433
                    ? "}"
                    : `    const step${i} = ${i};`
        ));
        const fileText = [...prelude, ...symbolBody].join("\n");
        fs.mkdirSync(path.join(root, "src"), { recursive: true });
        fs.writeFileSync(path.join(root, relFile), fileText, "utf8");

        const sym: SymbolRecord = {
            symbolKey: `${relFile}:227:660:function:runExactRegistryFastPath`,
            symbolInstanceId: "syminst_run_exact_fast_path",
            name: "runExactRegistryFastPath",
            qualifiedName: "runExactRegistryFastPath",
            parentQualifiedNamePath: [],
            kind: "function",
            file: relFile,
            label: "function runExactRegistryFastPath()",
            span: { startLine: 227, endLine: 660 },
            language: "typescript",
            fileHash: sha256(fileText),
            extractorVersion: "1.0.0",
        };
        const registry = makeRegistry([sym]);
        registry.manifest.files = [{ path: relFile, hash: sym.fileHash, language: sym.language, symbolCount: 1,
            definitionStatus: "definitions_present", structuralStatus: "complete" }];
        const host = makeHost(registry);

        const outcome = await runExactRegistryFastPath(
            makeInput(root, "runExactRegistryFastPath", { hydrateExact: true }),
            host,
        );

        assert.equal(outcome.kind, "handled");
        if (outcome.kind !== "handled" || outcome.finalized.kind !== "ok") return;
        assert.equal(outcome.finalized.envelope.resultMode, "grouped");
        if (outcome.finalized.envelope.resultMode !== "grouped") return;
        const env = attachHydratedExactSource(outcome.finalized.envelope, outcome.hydratedExactSource, 48 * 1024);

        assert.ok(env.hydratedExactSource);
        assert.equal(env.structuralAnalysis?.completeFiles, 1);
        assert.equal(env.hydratedExactSource.file, relFile);
        assert.equal(env.hydratedExactSource.symbolId, sym.symbolInstanceId);
        assert.deepEqual(env.hydratedExactSource.span, { startLine: 227, endLine: 660 });
        assert.deepEqual(env.hydratedExactSource.returnedSpan, { startLine: 227, endLine: 660 });
        assert.equal(env.hydratedExactSource.completeSymbolReturned, true);
        assert.equal(env.hydratedExactSource.truncated, false);
        assert.equal(env.hydratedExactSource.sourceAuthority, "publication_hash_matched");
        assert.match(env.hydratedExactSource.content, /^export async function runExactRegistryFastPath/);
        assert.match(env.hydratedExactSource.content, /const step432 = 432;/);

        const delivered = attachSearchEvidence({ envelope: env, referenceSeeking: false, maxResponseBytes: 48 * 1024 });
        assert.equal(delivered.recommendedNextAction, undefined);
    });
});

test("clean unique oversized 650-line exact hit with hydrateExact=true returns bounded excerpt and preserves open_symbol action", async () => {
    await withTempRepo(async (root) => {
        const relFile = "src/search-request-coordinator.ts";
        const prelude = Array.from({ length: 226 }, (_, i) => `// prelude ${i + 1}`);
        const symbolBody = Array.from({ length: 650 }, (_, i) => (
            i === 0
                ? "export async function executeSearchAttempt(): Promise<void> {"
                : i === 649
                    ? "}"
                    : `    const step${i} = ${i};`
        ));
        const fileText = [...prelude, ...symbolBody].join("\n");
        fs.mkdirSync(path.join(root, "src"), { recursive: true });
        fs.writeFileSync(path.join(root, relFile), fileText, "utf8");

        const sym: SymbolRecord = {
            symbolKey: `${relFile}:227:876:function:executeSearchAttempt`,
            symbolInstanceId: "syminst_execute_search_attempt",
            name: "executeSearchAttempt",
            qualifiedName: "executeSearchAttempt",
            parentQualifiedNamePath: [],
            kind: "function",
            file: relFile,
            label: "function executeSearchAttempt()",
            span: { startLine: 227, endLine: 876 },
            language: "typescript",
            fileHash: sha256(fileText),
            extractorVersion: "1.0.0",
        };
        const registry = makeRegistry([sym]);
        registry.manifest.files = [{ path: relFile, hash: sym.fileHash, language: sym.language, symbolCount: 1,
            definitionStatus: "definitions_present", structuralStatus: "complete" }];
        const host = makeHost(registry);

        const outcome = await runExactRegistryFastPath(
            makeInput(root, "executeSearchAttempt", { hydrateExact: true }),
            host,
        );

        assert.equal(outcome.kind, "handled");
        if (outcome.kind !== "handled" || outcome.finalized.kind !== "ok") return;
        assert.equal(outcome.finalized.envelope.resultMode, "grouped");
        if (outcome.finalized.envelope.resultMode !== "grouped") return;
        const env = attachHydratedExactSource(outcome.finalized.envelope, outcome.hydratedExactSource, 48 * 1024);

        assert.ok(env.hydratedExactSource);
        assert.equal(env.structuralAnalysis?.completeFiles, 1);
        assert.equal(env.hydratedExactSource.file, relFile);
        assert.equal(env.hydratedExactSource.symbolId, sym.symbolInstanceId);
        assert.deepEqual(env.hydratedExactSource.span, { startLine: 227, endLine: 876 });
        assert.equal(env.hydratedExactSource.returnedSpan.startLine, 227);
        assert.ok(env.hydratedExactSource.returnedSpan.endLine < 876);
        assert.equal(
            env.hydratedExactSource.returnedSpan.endLine - env.hydratedExactSource.returnedSpan.startLine + 1,
            EXACT_HYDRATION_MAX_LINES,
        );
        assert.equal(env.hydratedExactSource.completeSymbolReturned, false);
        assert.equal(env.hydratedExactSource.truncated, true);
        assert.equal(env.hydratedExactSource.sourceAuthority, "publication_hash_matched");
        assert.ok(Buffer.byteLength(env.hydratedExactSource.content, "utf8") <= EXACT_HYDRATION_MAX_SOURCE_BYTES);
        assert.match(env.hydratedExactSource.content, /^export async function executeSearchAttempt/);

        const delivered = attachSearchEvidence({ envelope: env, referenceSeeking: false, maxResponseBytes: 48 * 1024 });
        assert.equal(delivered.recommendedNextAction?.args.start_line, 427);
        assert.equal(delivered.recommendedNextAction?.args.end_line, 626);
        assert.equal(delivered.recommendedNextAction?.args.open_symbol, undefined);

        // Preserves open_symbol recommendedNextAction on oversized exact hit
        assert.equal(env.recommendedNextAction?.tool, "read_file");
        assert.deepEqual(env.recommendedNextAction?.args, {
            path: path.join(root, relFile),
            mode: "plain",
            codebaseRoot: root,
            open_symbol: {
                contractVersion: 2,
                symbolId: sym.symbolInstanceId,
                context: { preset: "definition" },
            },
        });
    });
});

test("ambiguous, dirty, stale, hash-mismatched, and reference-pass hits fail closed without hydratedExactSource", async () => {
    await withTempRepo(async (root) => {
        const fileA = "src/alpha.ts";
        const fileB = "src/beta.ts";
        const textA = "export function duplicateHandler(): number {\n    return 1;\n}\n";
        const textB = "export function duplicateHandler(): number {\n    return 2;\n}\n";
        const textClean = "export function cleanSingleTarget(): number {\n    return 3;\n}\n";
        const fileClean = "src/clean.ts";
        const fileCaller = "src/caller.ts";
        const textCaller = "import { cleanSingleTarget } from './clean';\nexport function runCaller() { return cleanSingleTarget(); }\n";

        fs.mkdirSync(path.join(root, "src"), { recursive: true });
        fs.writeFileSync(path.join(root, fileA), textA, "utf8");
        fs.writeFileSync(path.join(root, fileB), textB, "utf8");
        fs.writeFileSync(path.join(root, fileClean), textClean, "utf8");
        fs.writeFileSync(path.join(root, fileCaller), textCaller, "utf8");

        const symDupA: SymbolRecord = {
            symbolKey: "src/alpha.ts:1:3:function:duplicateHandler",
            symbolInstanceId: "syminst_dup_a",
            name: "duplicateHandler",
            qualifiedName: "duplicateHandler",
            parentQualifiedNamePath: [],
            kind: "function",
            file: fileA,
            label: "function duplicateHandler()",
            span: { startLine: 1, endLine: 3 },
            language: "typescript",
            fileHash: sha256(textA),
            extractorVersion: "1.0.0",
        };
        const symDupB: SymbolRecord = {
            symbolKey: "src/beta.ts:1:3:function:duplicateHandler",
            symbolInstanceId: "syminst_dup_b",
            name: "duplicateHandler",
            qualifiedName: "duplicateHandler",
            parentQualifiedNamePath: [],
            kind: "function",
            file: fileB,
            label: "function duplicateHandler()",
            span: { startLine: 1, endLine: 3 },
            language: "typescript",
            fileHash: sha256(textB),
            extractorVersion: "1.0.0",
        };
        const analyzer = createLanguageAnalysisService({ chunkSize: 64 * 1024, chunkOverlap: 0 });
        const analysisClean = await analyzer.analyze({
            content: textClean,
            language: "typescript",
            relativePath: fileClean,
        });
        const builtCleanSymbols = buildSymbolRecordsForFile({
            relativePath: fileClean,
            language: "typescript",
            content: textClean,
            fileHash: sha256(textClean),
            extractorVersion: "1.0.0",
            chunks: [...analysisClean.chunks],
            extractedSymbols: analysisClean.symbols,
        });
        const symClean = builtCleanSymbols.find((s) => s.name === "cleanSingleTarget");
        assert.ok(symClean, "expected extracted symbol for cleanSingleTarget");
        const symCaller: SymbolRecord = {
            symbolKey: "src/caller.ts:2:2:function:runCaller",
            symbolInstanceId: "syminst_caller",
            name: "runCaller",
            qualifiedName: "runCaller",
            parentQualifiedNamePath: [],
            kind: "function",
            file: fileCaller,
            label: "function runCaller()",
            span: { startLine: 2, endLine: 2 },
            language: "typescript",
            fileHash: sha256(textCaller),
            extractorVersion: "1.0.0",
        };

        const registry = makeRegistry([symDupA, symDupB, symClean, symCaller]);
        const host = makeHost(registry, {
            buildRelationshipBackedCallGraph: async () => ({
                supported: true,
                direction: "callers",
                depth: 1,
                limit: 10,
                source: "relationship_sidecar",
                nodes: [
                    { symbolId: symClean.symbolInstanceId, label: "cleanSingleTarget", file: fileClean },
                    { symbolId: symCaller.symbolInstanceId, label: "runCaller", file: fileCaller },
                ],
                edges: [
                    { srcSymbolId: symCaller.symbolInstanceId, dstSymbolId: symClean.symbolInstanceId, kind: "CALLS" as const },
                ],
                metrics: { edgeCount: 1, nodeCount: 2, truncated: false },
            } as never),
        });

        // 1. Ambiguous exact hit (>= 2 declarations)
        const ambiguousOutcome = await runExactRegistryFastPath(
            makeInput(root, "duplicateHandler", { hydrateExact: true, sourceExcerpts: true }),
            host,
        );
        assert.equal(ambiguousOutcome.kind, "handled");
        if (ambiguousOutcome.kind === "handled" && ambiguousOutcome.finalized.kind === "ok") {
            assert.equal(ambiguousOutcome.finalized.envelope.resultMode, "grouped");
            if (ambiguousOutcome.finalized.envelope.resultMode === "grouped") {
                assert.equal(ambiguousOutcome.finalized.envelope.results.length, 2);
                assert.equal(ambiguousOutcome.hydratedExactSource, undefined);
                assert.equal(ambiguousOutcome.sourceExcerpt?.symbolId, ambiguousOutcome.finalized.envelope.results[0]?.target.symbolId);
                assert.equal(ambiguousOutcome.sourceExcerpt?.completeSymbolReturned, true);
                assert.match(ambiguousOutcome.sourceExcerpt?.content ?? "", / {4}return [12];/);
            }
        }

        // 2. Dirty target (exactTargetWasDirty === true, even if content happens to match)
        const dirtyOutcome = await runExactRegistryFastPath(
            makeInput(root, "cleanSingleTarget", {
                hydrateExact: true,
                dirtyFilesNotFreshened: true,
                changedFilesState: { available: true, files: new Set([fileClean]) },
                observedChangedFilesState: { available: true, files: new Set([fileClean]) },
            }),
            host,
        );
        assert.equal(dirtyOutcome.kind, "handled");
        if (dirtyOutcome.kind === "handled" && dirtyOutcome.finalized.kind === "ok") {
            assert.equal(dirtyOutcome.finalized.envelope.resultMode, "grouped");
            if (dirtyOutcome.finalized.envelope.resultMode === "grouped") {
                assert.equal(dirtyOutcome.finalized.envelope.results.length, 1);
                assert.equal(dirtyOutcome.hydratedExactSource, undefined);
            }
        }

        // 3. Stale publication (served_previous_generation)
        const staleOutcome = await runExactRegistryFastPath(
            makeInput(root, "cleanSingleTarget", {
                hydrateExact: true,
                sourceExcerpts: true,
                freshnessDecision: {
                    mode: "served_previous_generation",
                    checkedAt: "2026-11-24T00:00:00.000Z",
                    thresholdMs: 0,
                },
            }),
            host,
        );
        assert.equal(staleOutcome.kind, "handled");
        if (staleOutcome.kind === "handled" && staleOutcome.finalized.kind === "ok") {
            assert.equal(staleOutcome.finalized.envelope.resultMode, "grouped");
            if (staleOutcome.finalized.envelope.resultMode === "grouped") {
                assert.equal(staleOutcome.finalized.envelope.results.length, 1);
                assert.equal(staleOutcome.hydratedExactSource, undefined);
                assert.ok(staleOutcome.sourceExcerpt, "unchanged source is verified during a rebuild");
            }
        }

        // 4. Reference-seeking query (relationshipPassUsed === true)
        const refOutcome = await runExactRegistryFastPath(
            makeInput(root, "who calls cleanSingleTarget", { hydrateExact: true }),
            host,
        );
        assert.equal(refOutcome.kind, "handled");
        if (refOutcome.kind === "handled" && refOutcome.finalized.kind === "ok") {
            assert.equal(refOutcome.finalized.envelope.resultMode, "grouped");
            if (refOutcome.finalized.envelope.resultMode === "grouped") {
                assert.ok(refOutcome.finalized.envelope.results.length >= 1);
                assert.equal(refOutcome.hydratedExactSource, undefined);
            }
        }

        // 5. Disk file edited after Publication without git dirty flag (hash mismatch)
        fs.writeFileSync(path.join(root, fileClean), "export function cleanSingleTarget(): number {\n    return 999;\n}\n", "utf8");
        const hashMismatchOutcome = await runExactRegistryFastPath(
            makeInput(root, "cleanSingleTarget", { hydrateExact: true, sourceExcerpts: true }),
            host,
        );
        const staleMismatch = await runExactRegistryFastPath(
            makeInput(root, "cleanSingleTarget", {
                hydrateExact: true, sourceExcerpts: true,
                freshnessDecision: { mode: "served_previous_generation", checkedAt: new Date().toISOString(), thresholdMs: 0 },
            }), host,
        );
        assert.equal(staleMismatch.kind, "handled");
        assert.equal(staleMismatch.sourceExcerpt, undefined);
        assert.equal(hashMismatchOutcome.kind, "handled");
        if (hashMismatchOutcome.kind === "handled" && hashMismatchOutcome.finalized.kind === "ok") {
            assert.equal(hashMismatchOutcome.finalized.envelope.resultMode, "grouped");
            if (hashMismatchOutcome.finalized.envelope.resultMode === "grouped") {
                assert.equal(hashMismatchOutcome.finalized.envelope.results.length, 1);
                assert.equal(hashMismatchOutcome.hydratedExactSource, undefined);
                assert.equal(hashMismatchOutcome.sourceExcerpt, undefined);
            }
        }
    });
});

test("search_codebase tool forwards optional hydrateExact and rejects non-boolean values", async () => {
    const config: ContextMcpConfig = {
        name: "test",
        version: "1.0.0",
        stateRoot: path.join(os.tmpdir(), "satori-test-state-root"),
        executionProfile: "offline",
        networkPolicy: { kind: "local-only" },
        vectorStoreProvider: "Native",
        vectorDbPath: "/tmp/satori-native",
        encoderProvider: "Potion",
        encoderModel: "minishlab/potion-code-16M-v2@e9d2a44ca6a05ac6685f3b23709ea57eb7352d5b",
        encoderOutputDimension: 256,
        rankerModel: "rerank-3-lite",
    };
    const calls: Array<Record<string, unknown>> = [];
    const ctx = {
        capabilities: new CapabilityResolver(config),
        workspacePolicy: createSessionWorkspacePolicy({
            roots: ["/repo"],
            homeDirectory: os.homedir(),
            stateRoot: path.join(os.tmpdir(), "satori-hydration-tool-test"),
        }),
        toolHandlers: {
            handleSearchCode: async (args: Record<string, unknown>) => {
                calls.push(args);
                return { content: [{ type: "text" as const, text: '{"status":"ok","results":[]}' }] };
            },
        },
    } as unknown as ToolContext;

    const omitted = await searchCodebaseTool.execute({ path: "/repo", query: "computeInvoiceTotal" }, ctx);
    const enabled = await searchCodebaseTool.execute({ path: "/repo", query: "computeInvoiceTotal", hydrateExact: true }, ctx);
    const invalid = await searchCodebaseTool.execute({ path: "/repo", query: "computeInvoiceTotal", hydrateExact: "yes" }, ctx);

    assert.equal(omitted.isError, undefined);
    assert.equal(enabled.isError, undefined);
    assert.equal(invalid.isError, true);
    assert.equal(calls.length, 2);
    assert.equal(Object.prototype.hasOwnProperty.call(calls[0] ?? {}, "hydrateExact"), false);
    assert.equal(calls[1]?.hydrateExact, true);
});

test("reference queries carry validated referenceTarget across peers, off-page disclosure, and fail-closed guards", async () => {
    await withTempRepo(async (root) => {
        const targetFile = "src/target.ts";
        const targetText = "export function targetFn() {\n    return callee0();\n}\n";
        fs.mkdirSync(path.join(root, "src"), { recursive: true });
        fs.writeFileSync(path.join(root, targetFile), targetText, "utf8");

        const targetSym: SymbolRecord = {
            symbolKey: `${targetFile}:1:3:function:targetFn`,
            symbolInstanceId: "syminst_target_fn",
            name: "targetFn",
            qualifiedName: "targetFn",
            parentQualifiedNamePath: [],
            kind: "function",
            file: targetFile,
            label: "function targetFn()",
            span: { startLine: 1, endLine: 3 },
            language: "typescript",
            fileHash: sha256(targetText),
            extractorVersion: "1.0.0",
        };
        const peers: SymbolRecord[] = Array.from({ length: 4 }, (_, i) => {
            const pFile = `src/callee-${i}.ts`;
            const pText = `export function callee${i}() {\n    return ${i};\n}\n`;
            fs.writeFileSync(path.join(root, pFile), pText, "utf8");
            return {
                symbolKey: `${pFile}:1:3:function:callee${i}`,
                symbolInstanceId: `syminst_callee_${i}`,
                name: `callee${i}`,
                qualifiedName: `callee${i}`,
                parentQualifiedNamePath: [],
                kind: "function",
                file: pFile,
                label: `function callee${i}()`,
                span: { startLine: 1, endLine: 3 },
                language: "typescript",
                fileHash: sha256(pText),
                extractorVersion: "1.0.0",
            };
        });
        const registry = makeRegistry([targetSym, ...peers]);
        const graphHost = makeHost(registry, {
            buildRelationshipBackedCallGraph: async () => ({
                supported: true,
                direction: "callees",
                depth: 1,
                limit: 10,
                nodes: [targetSym, ...peers].map((s) => ({
                    symbolId: s.symbolInstanceId,
                    symbolLabel: s.label,
                    file: s.file,
                    language: s.language,
                    span: s.span,
                })),
                edges: peers.map((p) => ({
                    srcSymbolId: targetSym.symbolInstanceId,
                    dstSymbolId: p.symbolInstanceId,
                    kind: "call" as const,
                    site: { file: targetSym.file, startLine: 2 },
                    confidence: 1,
                })),
                notes: [],
                notesTruncated: false,
                totalNoteCount: 0,
                returnedNoteCount: 0,
                graph: { builtAt: "2026-11-24T00:00:00.000Z", nodeCount: 5, edgeCount: 4 },
            }),
        });

        // Target is off-page when disclosureLimit=2 (4 peers precede target).
        const offPage = await runExactRegistryFastPath(
            makeInput(root, "what does targetFn call", { disclosureLimit: 2, sourceExcerpts: true }),
            graphHost,
        );
        assert.equal(offPage.kind, "handled");
        if (offPage.kind !== "handled" || offPage.finalized.kind !== "ok") return;
        assert.equal(offPage.finalized.envelope.resultMode, "grouped");
        if (offPage.finalized.envelope.resultMode !== "grouped") return;
        assert.deepEqual(offPage.referenceTarget, {
            file: targetFile,
            symbolId: targetSym.symbolInstanceId,
            span: targetSym.span,
        });
        const attachedOffPage = attachSearchEvidence({
            envelope: offPage.finalized.envelope,
            sourceExcerpt: offPage.sourceExcerpt,
            referenceSeeking: true,
            referenceDirection: "callees",
            referenceTarget: offPage.referenceTarget,
            maxResponseBytes: 48 * 1024,
        });
        assert.equal(attachedOffPage.results[0]?.target.symbolId, "syminst_callee_0");
        assert.equal(attachedOffPage.results[0]?.sourceExcerpt?.symbolId, "syminst_callee_0");
        assert.equal(attachedOffPage.recommendedNextAction?.tool, "call_graph");
        assert.equal(attachedOffPage.recommendedNextAction?.resultIndex, undefined);
        assert.deepEqual(attachedOffPage.recommendedNextAction?.args.symbolRef, {
            file: targetFile,
            symbolId: targetSym.symbolInstanceId,
            span: targetSym.span,
        });
        assert.equal(attachedOffPage.recommendedNextAction?.args.direction, "callees");

        // Dirty target, missing navigation, invalid authority, and ambiguous names must NOT emit referenceTarget.
        const dirtyOut = await runExactRegistryFastPath(
            makeInput(root, "what does targetFn call", {
                dirtyFilesNotFreshened: true,
                observedChangedFilesState: { available: true, files: new Set([targetFile]) },
            }),
            graphHost,
        );
        assert.equal(dirtyOut.kind, "continue");
        assert.equal(dirtyOut.referenceTarget, undefined);

        const missingNavOut = await runExactRegistryFastPath(
            makeInput(root, "what does targetFn call"),
            makeHost(registry, {
                loadRegistryValidatedRelationshipNavigation: async () => ({
                    relationshipReady: false,
                    relationshipUnavailableReason: "missing_relationship_navigation",
                }),
            }),
        );
        assert.equal(missingNavOut.kind, "continue");
        assert.equal(missingNavOut.referenceTarget, undefined);

        const invalidAuthOut = await runExactRegistryFastPath(
            makeInput(root, "what does targetFn call", { navigationAuthority: "unavailable" }),
            graphHost,
        );
        assert.equal(invalidAuthOut.kind, "continue");
        assert.equal(invalidAuthOut.referenceTarget, undefined);

        const dupTarget: SymbolRecord = {
            ...targetSym,
            symbolKey: "src/dup-target.ts:1:3:function:targetFn",
            symbolInstanceId: "syminst_target_fn_dup",
            file: "src/dup-target.ts",
        };
        const ambigOut = await runExactRegistryFastPath(
            makeInput(root, "what does targetFn call"),
            makeHost(makeRegistry([targetSym, dupTarget, ...peers])),
        );
        assert.equal(ambigOut.kind, "continue");
        assert.equal(ambigOut.referenceTarget, undefined);
    });
});

test("prose acronym query bypasses exact registry fast path even when colliding JSON symbol exists (A1)", async () => {
    await withTempRepo(async (root) => {
        const relFile = "src/macros.rs";
        const fileText = "macro_rules! JSON {\n    ($v:expr) => { $v };\n}\n";
        fs.mkdirSync(path.join(root, "src"), { recursive: true });
        fs.writeFileSync(path.join(root, relFile), fileText, "utf8");

        const jsonMacro: SymbolRecord = {
            symbolKey: `${relFile}:1:3:macro:JSON`,
            symbolInstanceId: "syminst_json_macro",
            name: "JSON",
            qualifiedName: "JSON",
            parentQualifiedNamePath: [],
            kind: "macro",
            file: relFile,
            label: "macro JSON",
            span: { startLine: 1, endLine: 3 },
            language: "rust",
            fileHash: sha256(fileText),
            extractorVersion: "1.0.0",
        };
        const host = makeHost(makeRegistry([jsonMacro]));

        // Behavioral prose query must continue to normal retrieval, never match the JSON macro.
        const proseOutcome = await runExactRegistryFastPath(
            makeInput(root, "Where is a JSON value moved out and replaced with null"),
            host,
        );
        assert.equal(proseOutcome.kind, "continue");
        assert.equal(proseOutcome.exactRegistryDebug, undefined);

        // Bare acronym query still hits the exact registry fast path.
        const bareOutcome = await runExactRegistryFastPath(
            makeInput(root, "JSON"),
            host,
        );
        assert.equal(bareOutcome.kind, "handled");
    });
});
