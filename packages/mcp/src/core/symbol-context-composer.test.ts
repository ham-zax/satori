import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import test from "node:test";
import { createLanguageAnalysisService, SYMBOL_REGISTRY_SCHEMA_VERSION, type SymbolRecord, type SymbolRegistry } from "@satori-code/core";
import type { CallGraphEdgeResult as CallGraphEdge } from "./search-types.js";
import type { CurrentSourceSymbolValidation } from "./current-source-symbols.js";
import type { SymbolContextRelationshipProjection } from "./symbol-context-composer.js";
import type {
    InspectableSourceFinalizationResult,
    PrepareInspectableSourceResult,
} from "./inspectable-source.js";
import {
    composeSymbolContext,
    type ComposeSymbolContextInput,
    type ComposeSymbolContextResult,
    type PreparedRelationshipSnapshot,
    type PreparedSymbolContextSnapshot,
    type SymbolContextComposerDependencies,
    type SymbolContextInclude,
} from "./symbol-context-composer.js";
import { SourceContextEvidenceOwner } from "./source-context-evidence.js";

function sha256(bytes: Uint8Array): string {
    return crypto.createHash("sha256").update(bytes).digest("hex");
}

function symbol(input: Partial<SymbolRecord> & Pick<SymbolRecord, "symbolInstanceId" | "name" | "label" | "span">): SymbolRecord {
    return {
        symbolKey: `key:${input.name}`,
        language: "typescript",
        kind: "function",
        qualifiedName: input.name,
        file: "src/example.ts",
        parentQualifiedNamePath: [],
        fileHash: "0".repeat(64),
        extractorVersion: "typescript-extractor-fixture",
        ...input,
    };
}

function registry(symbols: SymbolRecord[]): SymbolRegistry {
    const symbolsByInstanceId = new Map(symbols.map((entry) => [entry.symbolInstanceId, entry]));
    const symbolsByKey = new Map<string, SymbolRecord[]>();
    const symbolsByFile = new Map<string, SymbolRecord[]>();
    const symbolsByLabel = new Map<string, SymbolRecord[]>();
    const symbolsByQualifiedName = new Map<string, SymbolRecord[]>();
    for (const entry of symbols) {
        for (const [map, key] of [
            [symbolsByKey, entry.symbolKey],
            [symbolsByFile, entry.file],
            [symbolsByLabel, entry.label],
            [symbolsByQualifiedName, entry.qualifiedName],
        ] as const) {
            map.set(key, [...(map.get(key) || []), entry]);
        }
    }
    return {
        manifest: {
            schemaVersion: SYMBOL_REGISTRY_SCHEMA_VERSION,
            normalizedRootPath: "/repo",
            rootFingerprint: "root",
            indexPolicyHash: "policy",
            languageRouterVersion: "router",
            extractorVersion: "extractor",
            relationshipVersion: "relationships",
            builtAt: "2026-07-15T00:00:00.000Z",
            files: [],
        },
        symbols,
        symbolsByInstanceId,
        symbolsByKey,
        symbolsByFile,
        symbolsByLabel,
        symbolsByQualifiedName,
        warnings: [],
    };
}

function caller(index: number): CallGraphEdge {
    return {
        srcSymbolId: `caller-${index}`,
        dstSymbolId: "target",
        kind: "call",
        site: { file: `src/caller-${index}.ts`, startLine: 10 + index },
        confidence: 0.95,
    };
}

function callee(index: number): CallGraphEdge {
    return {
        srcSymbolId: "target",
        dstSymbolId: `callee-${index}`,
        kind: "call",
        site: { file: "src/example.ts", startLine: 3 + index },
        confidence: 0.9,
    };
}

function preparedDirection(edges: CallGraphEdge[]): Extract<PreparedRelationshipSnapshot, {
    status: "available";
}>["callers"] {
    return {
        edges,
        availableCount: edges.length,
        suppressedCount: 0,
        suppressionNotes: [],
    };
}

function defaultBudgets(): ComposeSymbolContextInput["budgets"] {
    return {
        source: {
            maxSourceBytes: 8_000,
            maxSourceLines: 200,
            maxExcerpts: 5,
            maxExcerptBytes: 2_000,
            maxExcerptLines: 40,
            contextLines: 1,
            maxSerializedSourceBytes: 12_000,
        },
        maxInspectableBytes: 64_000,
        maxSiblings: 10,
        maxEdgesPerDirection: 2,
        maxSerializedResponseBytes: 30_000,
    };
}

function sourceResult(
    source: string,
    finalObservation?: () => Promise<InspectableSourceFinalizationResult>,
): PrepareInspectableSourceResult {
    const sourceBytes = Buffer.from(source, "utf8");
    return {
        status: "available",
        evidence: {
            canonicalRoot: "/repo",
            relativeFile: "src/example.ts",
            sourceBytes,
            source,
            sourceByteLength: sourceBytes.length,
            observedHash: sha256(sourceBytes),
            identity: {
                platform: "linux",
                stableIdentity: "fixture-identity",
                canonicalRelativePath: "src/example.ts",
                strength: "target_only",
            },
            selectionCapabilities: {
                localLexical: "available",
                lineWindows: "available",
                syntaxBoundaries: "unavailable_streaming_source",
                controlFlowAnchors: "unavailable_streaming_source",
            },
        },
        finalizer: {
            finalize: async (input = {}) => {
                await input.validatePreparedAuthority?.();
                return finalObservation ? finalObservation() : {
                    status: "available",
                    freshness: "current_at_final_observation",
                };
            },
            release: async () => undefined,
        },
    };
}

function matchedCurrentValidation(
    entry: SymbolRecord,
    span: SymbolRecord["span"],
): CurrentSourceSymbolValidation {
    return {
        symbol: { ...entry, span },
        attempted: true,
        validated: true,
        repaired: true,
        startBeforeDefinition: false,
        endTruncated: false,
        match: "matched",
        resolutionEvidence: {
            resolutionDerivation: "exact_registry_rebuild_match",
            currentSpanIdentity: {
                kind: "resolved_symbol_instance",
                symbolInstanceId: entry.symbolInstanceId,
            },
            spanResolutionPolicyVersion: "current_source_span_resolution_v1",
            extractorLanguageImplementationVersion: entry.extractorVersion,
        },
    };
}

function missingCurrentValidation(entry: SymbolRecord): CurrentSourceSymbolValidation {
    return {
        symbol: entry,
        attempted: true,
        validated: false,
        repaired: false,
        startBeforeDefinition: false,
        endTruncated: false,
        match: "missing",
    };
}

function dependencies(input: {
    source: string;
    symbols: SymbolRecord[];
    relationships?: PreparedRelationshipSnapshot;
    validateAuthority?: () => Promise<boolean>;
    onPrepare?: (request: Parameters<SymbolContextComposerDependencies["prepareSnapshot"]>[0]) => void;
    onValidate?: () => void;
    finalSourceObservation?: () => Promise<InspectableSourceFinalizationResult>;
}): SymbolContextComposerDependencies {
    const preparedSource = sourceResult(input.source, input.finalSourceObservation);
    return {
        prepareSnapshot: async (snapshotRequest): Promise<{ status: "ready"; snapshot: PreparedSymbolContextSnapshot }> => {
            input.onPrepare?.(snapshotRequest);
            return {
                status: "ready",
                snapshot: {
                    canonicalRoot: "/repo",
                    registryManifestIdentity: "registry-manifest",
                    registry: registry(input.symbols),
                    navigationAuthority: "remote_generation_proven",
                    relationships: input.relationships || {
                        status: "available",
                        authority: "remote_generation_proven",
                        manifestIdentity: "relationship-manifest",
                        callers: preparedDirection([caller(2), caller(0), caller(1)]),
                        callees: preparedDirection([callee(2), callee(0), callee(1)]),
                    },
                    validateAuthority: async () => {
                        input.onValidate?.();
                        return input.validateAuthority ? input.validateAuthority() : true;
                    },
                },
            };
        },
        prepareSource: async () => preparedSource,
    };
}

function fixture(source: string): { symbols: SymbolRecord[]; target: SymbolRecord } {
    const sourceHash = sha256(Buffer.from(source, "utf8"));
    const parent = symbol({
        symbolInstanceId: "parent",
        name: "Parent",
        label: "class Parent",
        kind: "class",
        span: { startLine: 1, endLine: Math.max(4, source.split("\n").length) },
        symbolKey: "key:Parent",
        qualifiedName: "Parent",
        fileHash: sourceHash,
    });
    const target = symbol({
        symbolInstanceId: "target",
        name: "target",
        label: "function target()",
        span: { startLine: 2, endLine: Math.min(4, source.split("\n").length) },
        symbolKey: "key:target",
        qualifiedName: "Parent.target",
        parentKey: parent.symbolKey,
        parentQualifiedNamePath: ["Parent"],
        fileHash: sourceHash,
    });
    const sibling = symbol({
        symbolInstanceId: "sibling",
        name: "sibling",
        label: "function sibling()",
        span: { startLine: 5, endLine: 5 },
        symbolKey: "key:sibling",
        qualifiedName: "Parent.sibling",
        parentKey: parent.symbolKey,
        parentQualifiedNamePath: ["Parent"],
        fileHash: sourceHash,
    });
    return { symbols: [parent, target, sibling], target };
}

function request(overrides: Partial<ComposeSymbolContextInput> = {}): ComposeSymbolContextInput {
    return {
        codebaseRoot: "/repo",
        relativeFile: "src/example.ts",
        symbolId: "target",
        include: {
            source: true,
            siblings: true,
            callers: true,
            callees: true,
        },
        budgets: defaultBudgets(),
        ...overrides,
    } as ComposeSymbolContextInput;
}

function boundedGuardFixture() {
    const lines = ["class Parent {", "  settle(response: Response) {",
        ...Array.from({ length: 25 }, () => "    observeWorkerResponses();"),
        "    const stale = response.generation !== this.generation || response.id !== this.id;",
        "    if (stale) {", "      return;", "    }",
        ...Array.from({ length: 25 }, () => "    observeWorkerResponses();"),
        "    publish(response);", "  }", "}"];
    const source = lines.join("\n");
    const data = fixture(source);
    const input = request({ symbolId: "parent", query: "reject stale worker responses",
        include: { source: true, siblings: false, callers: false, callees: false },
        budgets: { ...defaultBudgets(), source: { ...defaultBudgets().source,
            maxSourceLines: 14, maxExcerptLines: 8, contextLines: 0 } } });
    return { source, data, input, guard: { startLine: 28, endLine: 31 } };
}

test("composer forwards include flags to prepareSnapshot so definition requests skip relationship preparation", async () => {
    const { source, data, input } = boundedGuardFixture();
    let captured: SymbolContextInclude | undefined;
    const deps = dependencies({ source, symbols: data.symbols,
        onPrepare: (snapshotRequest) => { captured = snapshotRequest.include; } });
    const result = await composeSymbolContext(input, deps);
    assert.equal(result.status, "ok");
    assert.deepEqual(captured, input.include);
    if (result.status !== "ok") return;
    assert.equal(result.context.relationships.callers.status, "not_requested");
    assert.equal(result.context.relationships.callees.status, "not_requested");
});

test("bounded context returns a complete internal guard through the source-evidence owner", async () => {
    const { source, data, input, guard } = boundedGuardFixture();
    const deps = dependencies({ source, symbols: data.symbols });
    const baseline = await composeSymbolContext(input, { ...deps,
        sourceContextEvidence: { collect: async () => undefined } });
    assert.equal(baseline.status, "ok");
    if (baseline.status !== "ok" || !("excerpts" in baseline.context.source)) return;
    assert.equal(baseline.context.source.excerpts.some(e => e.startLine <= guard.startLine && e.endLine >= guard.endLine), false);
    const result = await composeSymbolContext(input, { ...deps, sourceContextEvidence: new SourceContextEvidenceOwner() });
    assert.equal(result.status, "ok");
    if (result.status !== "ok" || !("excerpts" in result.context.source)) return;
    assert.ok(result.context.source.excerpts.some(e => e.startLine <= guard.startLine && e.endLine >= guard.endLine));
    assert.ok("returnedLines" in result.context.source);
    assert.ok(result.context.source.returnedLines <= input.budgets.source.maxSourceLines);
    assert.ok(result.context.source.excerptCount <= input.budgets.source.maxExcerpts);
    assert.equal(result.context.source.selectionCapabilities.controlFlowAnchors, "available");
});

test("bounded context keeps the exact query match ahead of unrelated syntax guards", async () => {
    const source = ["class Parent {", "  run() {",
        "    if (!enabled) return;",
        "    if (!connected) throw new Error('offline');",
        ...Array.from({ length: 40 }, () => "    observe();"),
        "    persistTransaction();", "    return result;", "  }", "}"].join("\n");
    const data = fixture(source);
    const input = request({ symbolId: "parent", query: "persist transaction",
        include: { source: true, siblings: false, callers: false, callees: false },
        budgets: { ...defaultBudgets(), source: { ...defaultBudgets().source,
            maxSourceLines: 3, maxExcerptLines: 1, maxExcerpts: 3, contextLines: 0 } } });
    const result = await composeSymbolContext(input, { ...dependencies({ source, symbols: data.symbols }),
        sourceContextEvidence: new SourceContextEvidenceOwner() });
    assert.equal(result.status, "ok");
    if (result.status !== "ok" || !("excerpts" in result.context.source)) return;
    assert.deepEqual(result.context.source.excerpts.map(excerpt => excerpt.startLine), [1, 45, 46]);
    assert.equal(result.context.source.excerpts[1].reason, "query_match");
});

test("empty syntax evidence preserves the lexical selection and unavailable capabilities", async () => {
    const source = ["class Parent {", "  run() {",
        ...Array.from({ length: 40 }, () => "    observe();"),
        "    persistTransaction();", "  }", "}"].join("\n");
    const data = fixture(source);
    const input = request({ symbolId: "parent", query: "persist transaction",
        include: { source: true, siblings: false, callers: false, callees: false },
        budgets: { ...defaultBudgets(), source: { ...defaultBudgets().source,
            maxSourceLines: 3, maxExcerptLines: 1, contextLines: 0 } } });
    const deps = dependencies({ source, symbols: data.symbols });
    const baseline = await composeSymbolContext(input, { ...deps,
        sourceContextEvidence: { collect: async () => undefined } });
    const owner = new SourceContextEvidenceOwner();
    let collections = 0;
    const result = await composeSymbolContext(input, { ...deps,
        sourceContextEvidence: { collect: async (evidence, language) => {
            collections += 1;
            const spans = await owner.collect(evidence, language);
            assert.deepEqual(spans, []);
            return spans;
        } } });
    assert.equal(result.status, "ok");
    assert.equal(collections, 1);
    assert.deepEqual(result, baseline);
});

test("source edits during syntax collection remove all source evidence and release the descriptor", async () => {
    const { source, data, input } = boundedGuardFixture();
    let edited = false;
    let released = 0;
    const deps = dependencies({ source, symbols: data.symbols });
    const prepared = sourceResult(source, async () => edited
        ? { status: "stale", reason: "source_changed_during_inspection" }
        : { status: "available", freshness: "current_at_final_observation" });
    assert.equal(prepared.status, "available");
    if (prepared.status !== "available") return;
    prepared.finalizer.release = async () => { released += 1; };
    const owner = new SourceContextEvidenceOwner();
    const result = await composeSymbolContext(input, { ...deps, prepareSource: async () => prepared,
        sourceContextEvidence: { collect: async (evidence, language) => {
            const spans = await owner.collect(evidence, language);
            edited = true;
            return spans;
        } } });
    assert.equal(result.status, "ok");
    if (result.status !== "ok") return;
    assert.equal(edited, true);
    assert.equal(result.context.source.status, "stale");
    assert.deepEqual(result.context.source.excerpts, []);
    assert.equal(JSON.stringify(result.context.source).includes("response.generation"), false);
    assert.equal(result.context.continuations.length, 0);
    assert.equal(released, 1);
});

test("syntax analysis failures preserve the first selection and capabilities and release the source", async () => {
    const { source, data, input } = boundedGuardFixture();
    const deps = dependencies({ source, symbols: data.symbols });
    const baseline = await composeSymbolContext(input, { ...deps,
        sourceContextEvidence: { collect: async () => undefined } });
    assert.equal(baseline.status, "ok");
    const prepared = sourceResult(source);
    assert.equal(prepared.status, "available");
    if (prepared.status !== "available") return;
    let released = false;
    prepared.finalizer.release = async () => { released = true; };
    let analyses = 0;
    const owner = new SourceContextEvidenceOwner({ ...createLanguageAnalysisService(), analyze: async () => {
        analyses += 1;
        throw new Error("injected syntax failure");
    } });
    const result = await composeSymbolContext(input, { ...deps, prepareSource: async () => prepared,
        sourceContextEvidence: owner });
    assert.equal(analyses, 1);
    assert.deepEqual(result, baseline);
    assert.equal(released, true);
});

test("composer uses one prepared snapshot and returns independent bounded domains", async () => {
    const source = [
        "class Parent {",
        "  target() {",
        "    return run();",
        "  }",
        "  sibling() {}",
        "}",
    ].join("\n");
    const data = fixture(source);
    let prepareCount = 0;
    let validationCount = 0;
    const result = await composeSymbolContext(
        request(),
        dependencies({
            source,
            symbols: data.symbols,
            onPrepare: () => { prepareCount += 1; },
            onValidate: () => { validationCount += 1; },
        }),
    );

    assert.equal(result.status, "ok");
    if (result.status !== "ok") return;
    assert.equal(prepareCount, 1);
    assert.equal(validationCount, 1);
    assert.equal(result.context.symbol.parentSymbolId, "parent");
    assert.equal(result.context.outline.siblings.items[0]?.symbolId, "sibling");
    assert.equal(result.context.source.status, "available");
    assert.equal(result.context.authority.source.spanResolution, "index_snapshot_matched");
    assert.equal(result.context.relationships.callers.status, "ok");
    assert.equal(result.context.relationships.callees.status, "ok");
    const callerHandle = result.context.continuations.find((entry) => entry.kind === "caller_page");
    const calleeHandle = result.context.continuations.find((entry) => entry.kind === "callee_page");
    assert.ok(callerHandle);
    assert.ok(calleeHandle);
    assert.notEqual(callerHandle.fingerprint, calleeHandle.fingerprint);
    assert.equal(Object.isFrozen(result.context), true);
});

test("bounded source and traversal fingerprints are deterministic and domain scoped", async () => {
    const source = Array.from({ length: 80 }, (_, index) => (
        index === 55 ? "  return importantCommit();" : `  const value${index} = ${index};`
    )).join("\n");
    const data = fixture(source);
    data.target.span = { startLine: 2, endLine: 78 };
    const sourceHash = sha256(Buffer.from(source, "utf8"));
    data.target.fileHash = sourceHash;
    const budgets = defaultBudgets();
    budgets.source = {
        ...budgets.source,
        maxSourceBytes: 350,
        maxSourceLines: 12,
        maxExcerptBytes: 300,
        maxExcerptLines: 8,
        maxSerializedSourceBytes: 4_000,
    };
    const first = await composeSymbolContext(
        request({ budgets, query: "important commit" }),
        dependencies({ source, symbols: data.symbols }),
    );
    const second = await composeSymbolContext(
        request({ budgets, query: "important commit" }),
        dependencies({ source, symbols: data.symbols }),
    );
    assert.equal(first.status, "ok");
    assert.equal(second.status, "ok");
    if (first.status !== "ok" || second.status !== "ok") return;
    assert.equal(JSON.stringify(first.context), JSON.stringify(second.context));
    const sourceHandle = first.context.continuations.find((entry) => entry.kind === "source_range");
    const callerHandle = first.context.continuations.find((entry) => entry.kind === "caller_page");
    assert.ok(sourceHandle);
    assert.ok(callerHandle);

    const changedRelationships = await composeSymbolContext(
        request({ budgets, query: "important commit" }),
        dependencies({
            source,
            symbols: data.symbols,
            relationships: {
                status: "available",
                authority: "remote_generation_proven",
                manifestIdentity: "changed-relationship-manifest",
                callers: preparedDirection([caller(0), caller(1), caller(2)]),
                callees: preparedDirection([callee(0), callee(1), callee(2)]),
            },
        }),
    );
    assert.equal(changedRelationships.status, "ok");
    if (changedRelationships.status !== "ok") return;
    const changedSource = changedRelationships.context.continuations.find(
        (entry) => entry.kind === "source_range",
    );
    const changedCaller = changedRelationships.context.continuations.find(
        (entry) => entry.kind === "caller_page",
    );
    assert.equal(changedSource?.fingerprint, sourceHandle.fingerprint);
    assert.notEqual(changedCaller?.fingerprint, callerHandle.fingerprint);
});

test("source continuations revalidate their fingerprint and return only the requested range", async () => {
    const source = Array.from({ length: 80 }, (_, index) => `line ${index + 1}`).join("\n");
    const data = fixture(source);
    data.target.span = { startLine: 2, endLine: 78 };
    const budgets = defaultBudgets();
    budgets.source = {
        ...budgets.source,
        maxSourceBytes: 120,
        maxSourceLines: 8,
        maxExcerptBytes: 120,
        maxExcerptLines: 8,
        maxSerializedSourceBytes: 4_000,
    };
    const initial = await composeSymbolContext(
        request({ budgets }),
        dependencies({ source, symbols: data.symbols }),
    );
    assert.equal(initial.status, "ok");
    if (initial.status !== "ok") return;
    const handle = initial.context.continuations.find((entry) => entry.kind === "source_range");
    assert.ok(handle && handle.kind === "source_range");

    const continued = await composeSymbolContext(
        request({
            budgets,
            include: { source: true, siblings: false, callers: false, callees: false },
            continuation: {
                kind: "source_range",
                fingerprint: handle.fingerprint,
                startLine: handle.startLine,
                endLine: handle.endLine,
            },
        }),
        dependencies({ source, symbols: data.symbols }),
    );
    assert.equal(continued.status, "ok");
    if (continued.status !== "ok") return;
    assert.equal(continued.context.source.status, "available");
    if (continued.context.source.status !== "available") return;
    assert.ok(continued.context.source.span.startLine >= handle.startLine);
    assert.ok(continued.context.source.span.endLine <= handle.endLine);
    assert.equal(continued.context.relationships.callers.status, "not_requested");
    assert.equal(continued.context.relationships.callees.status, "not_requested");

    const stale = await composeSymbolContext(
        request({
            budgets,
            include: { source: true, siblings: false, callers: false, callees: false },
            continuation: {
                kind: "source_range",
                fingerprint: `${handle.fingerprint}-stale`,
                startLine: handle.startLine,
                endLine: handle.endLine,
            },
        }),
        dependencies({ source, symbols: data.symbols }),
    );
    assert.deepEqual(stale, {
        status: "stale_continuation",
        reason: "continuation_identity_changed",
    });

    const outOfSymbolRange = await composeSymbolContext(
        request({
            budgets,
            include: { source: true, siblings: false, callers: false, callees: false },
            continuation: {
                kind: "source_range",
                fingerprint: handle.fingerprint,
                startLine: data.target.span.endLine + 1,
                endLine: data.target.span.endLine + 10,
            },
        }),
        dependencies({ source, symbols: data.symbols }),
    );
    assert.deepEqual(outOfSymbolRange, {
        status: "stale_continuation",
        reason: "continuation_identity_changed",
    });
});

test("relationship continuations resume after canonical cursors and reject cross-direction cursors", async () => {
    const source = "class Parent {\n  target() { return true; }\n}\n";
    const data = fixture(source);
    const deps = dependencies({ source, symbols: data.symbols, relationships: {
        status: "available",
        authority: "remote_generation_proven",
        manifestIdentity: "relationship-manifest",
        callers: preparedDirection([caller(2), caller(0), caller(1), caller(3)]),
        callees: preparedDirection([callee(2), callee(0), callee(1)]),
    } });
    const initial = await composeSymbolContext(
        request({ include: { source: false, siblings: false, callers: true, callees: true } }),
        deps,
    );
    assert.equal(initial.status, "ok");
    if (initial.status !== "ok") return;
    const callerHandle = initial.context.continuations.find((entry) => entry.kind === "caller_page");
    const calleeHandle = initial.context.continuations.find((entry) => entry.kind === "callee_page");
    assert.ok(callerHandle && callerHandle.kind === "caller_page");
    assert.ok(calleeHandle && calleeHandle.kind === "callee_page");

    const continued = await composeSymbolContext(
        request({
            include: { source: false, siblings: false, callers: true, callees: false },
            continuation: {
                kind: "caller_page",
                fingerprint: callerHandle.fingerprint,
                cursor: callerHandle.cursor,
                pageSize: 1,
            },
        }),
        deps,
    );
    assert.equal(continued.status, "ok");
    if (continued.status !== "ok") return;
    assert.equal(continued.context.relationships.callers.status, "ok");
    if (continued.context.relationships.callers.status !== "ok") return;
    assert.equal(continued.context.relationships.callers.returnedCount, 1);
    assert.equal(continued.context.relationships.callers.items[0]?.symbolId, "caller-2");

    const compactPage = await composeSymbolContext(
        request({
            include: { source: false, siblings: false, callers: true, callees: false },
            budgets: { ...request().budgets, maxSerializedResponseBytes: 200 },
            measureResponseBytes: (context) => 100 + ("returnedCount" in context.relationships.callers
                ? context.relationships.callers.returnedCount * 100 : 0),
            continuation: { kind: "caller_page", fingerprint: callerHandle.fingerprint, cursor: callerHandle.cursor, pageSize: 2 },
        }),
        deps,
    );
    assert.equal(compactPage.status, "ok");
    assert.equal(compactPage.context.relationships.callers.status, "ok");
    assert.deepEqual(compactPage.context.relationships.callers.items, continued.context.relationships.callers.items);
    assert.ok(compactPage.context.continuations.some((entry) => entry.kind === "caller_page"));

    const crossDirection = await composeSymbolContext(
        request({
            include: { source: false, siblings: false, callers: false, callees: true },
            continuation: {
                kind: "callee_page",
                fingerprint: calleeHandle.fingerprint,
                cursor: callerHandle.cursor,
                pageSize: 1,
            },
        }),
        deps,
    );
    assert.deepEqual(crossDirection, {
        status: "invalid_relationship_continuation",
        reason: "cursor_invalid_for_prepared_traversal",
    });
});

test("composer preserves prepared relationship suppression evidence", async () => {
    const source = "class Parent {\n  target() { return true; }\n}\n";
    const data = fixture(source);
    const suppressedNote = {
        type: "suppressed_edge" as const,
        file: "src/low-confidence.ts",
        startLine: 9,
        symbolId: "low-confidence-caller",
        confidence: 0.35,
        detail: "Suppressed low-confidence caller candidate.",
    };
    const callers = preparedDirection([caller(0)]);
    callers.suppressedCount = 1;
    callers.suppressionNotes = [suppressedNote];
    const result = await composeSymbolContext(
        request({ include: { source: false, siblings: false, callers: true, callees: false } }),
        dependencies({
            source,
            symbols: data.symbols,
            relationships: {
                status: "available",
                authority: "remote_generation_proven",
                manifestIdentity: "relationship-manifest",
                callers,
                callees: preparedDirection([]),
            },
        }),
    );

    assert.equal(result.status, "ok");
    if (result.status !== "ok") return;
    assert.equal(result.context.relationships.callers.status, "ok");
    if (result.context.relationships.callers.status !== "ok") return;
    assert.equal(result.context.relationships.callers.suppressedCount, 1);
    assert.deepEqual(result.context.relationships.callers.suppressionNotes, [suppressedNote]);
    assert.ok(result.context.relationships.callers.limitations.includes(
        "low_confidence_relationships_suppressed",
    ));
});

test("changed source without structural re-resolution returns no stale span evidence", async () => {
    const indexedSource = "class Parent {\n  target() { return oldValue; }\n}\n";
    const currentSource = "class Parent {\n  inserted() {}\n  target() { return currentValue; }\n}\n";
    const data = fixture(indexedSource);
    const result = await composeSymbolContext(
        request({ include: { source: true, siblings: false, callers: false, callees: false } }),
        {
            ...dependencies({ source: currentSource, symbols: data.symbols }),
            resolveCurrentSpans: async ({ symbols, evidence }) => ({
                evidence,
                validations: symbols.map((entry) => ({
                    symbol: entry,
                    attempted: false,
                    validated: false,
                    repaired: false,
                    startBeforeDefinition: false,
                    endTruncated: false,
                    match: "not_applicable" as const,
                })),
            }),
        },
    );

    assert.equal(result.status, "ok");
    if (result.status !== "ok") return;
    assert.equal(result.context.source.status, "unavailable");
    assert.equal(
        "emptyReason" in result.context.source ? result.context.source.emptyReason : undefined,
        "current_symbol_span_unavailable",
    );
    assert.equal(result.context.authority.source.freshness, "current_at_final_observation");
    assert.equal(result.context.authority.source.spanResolution, "unavailable");
    assert.equal(
        result.context.continuations.some((entry) => entry.kind === "source_range"),
        false,
    );
});

test("structural re-resolution publishes the current span and binds its continuation", async () => {
    const indexedSource = "class Parent {\n  target() { return oldValue; }\n}\n";
    const currentSource = [
        "class Parent {",
        "  inserted() {}",
        "  target() {",
        "    return currentValue;",
        "  }",
        "}",
    ].join("\n");
    const data = fixture(indexedSource);
    const budgets = defaultBudgets();
    budgets.source = {
        ...budgets.source,
        maxSourceBytes: 100,
        maxSourceLines: 1,
        maxExcerptBytes: 100,
        maxExcerptLines: 1,
    };
    const result = await composeSymbolContext(
        request({
            budgets,
            include: { source: true, siblings: false, callers: false, callees: false },
        }),
        {
            ...dependencies({ source: currentSource, symbols: data.symbols }),
            resolveCurrentSpans: async ({ symbols, evidence }) => ({
                evidence,
                validations: symbols.map((entry) => entry.symbolInstanceId === "target"
                    ? matchedCurrentValidation(entry, { startLine: 3, endLine: 5 })
                    : missingCurrentValidation(entry)),
            }),
        },
    );

    assert.equal(result.status, "ok");
    if (result.status !== "ok") return;
    assert.deepEqual(result.context.symbol.span, { startLine: 3, endLine: 5 });
    assert.equal(result.context.authority.source.spanResolution, "current_symbol_validated");
    assert.ok(result.context.continuations.some((entry) => (
        entry.kind === "source_range" && entry.fingerprint.startsWith("sha256_source_")
    )));
});

test("structural re-resolution budgets the current identity and reports a representable minimum", async () => {
    const indexedSource = "class Parent {\n  target() { return oldValue; }\n}\n";
    const currentSource = Array.from({ length: 1_100 }, (_, index) => {
        const line = index + 1;
        if (line === 1_000) return "function target() {";
        if (line === 1_040) return "  return importantCommit();";
        if (line === 1_080) return "}";
        return `const value${line} = ${line};`;
    }).join("\n");
    const data = fixture(indexedSource);
    const include = { source: true, siblings: false, callers: false, callees: false };
    const budgets = defaultBudgets();
    budgets.source = {
        ...budgets.source,
        maxSourceBytes: 1_000,
        maxSourceLines: 12,
        maxExcerptBytes: 300,
        maxExcerptLines: 3,
    };
    const currentSpan = { startLine: 1_000, endLine: 1_080 };
    const currentDependencies: SymbolContextComposerDependencies = {
        ...dependencies({ source: currentSource, symbols: data.symbols }),
        resolveCurrentSpans: async ({ symbols, evidence }) => ({
            evidence,
            validations: symbols.map((entry) => entry.symbolInstanceId === "target"
                ? matchedCurrentValidation(entry, currentSpan)
                : missingCurrentValidation(entry)),
        }),
    };
    const wide = await composeSymbolContext(
        request({ budgets, include, query: "important commit" }),
        currentDependencies,
    );
    assert.equal(wide.status, "ok");
    if (wide.status !== "ok") return;
    assert.equal(wide.context.source.status, "available");
    if (!("excerptCount" in wide.context.source)) return;
    assert.ok(wide.context.source.excerptCount >= 2);
    assert.equal(wide.context.symbol.span.startLine, currentSpan.startLine);

    const impossible = await composeSymbolContext(
        request({
            budgets: { ...budgets, maxSerializedResponseBytes: 1 },
            include,
            query: "important commit",
        }),
        currentDependencies,
    );
    assert.equal(impossible.status, "resource_limit");
    if (impossible.status !== "resource_limit") return;
    const minimum = await composeSymbolContext(
        request({
            budgets: {
                ...budgets,
                maxSerializedResponseBytes: impossible.minimumRequiredResponseBytes,
            },
            include,
            query: "important commit",
        }),
        currentDependencies,
    );
    assert.equal(minimum.status, "ok", JSON.stringify({ impossible, minimum }));
    if (minimum.status !== "ok") return;
    assert.ok(
        Buffer.byteLength(JSON.stringify(minimum.context), "utf8")
            <= impossible.minimumRequiredResponseBytes,
    );
});

test("composer rejects a prepared authority change at the final observation", async () => {
    const source = "class Parent {\n  target() { return true; }\n  sibling() {}\n}\n";
    const data = fixture(source);
    let validations = 0;
    const result = await composeSymbolContext(
        request(),
        dependencies({
            source,
            symbols: data.symbols,
            validateAuthority: async () => {
                validations += 1;
                return false;
            },
        }),
    );

    assert.deepEqual(result, {
        status: "stale",
        reason: "prepared_authority_changed",
    });
    assert.equal(validations, 1);
});

test("failed final source observation removes source evidence and current relationship sites", async () => {
    const source = "class Parent {\n  target() { return true; }\n  sibling() {}\n}\n";
    const data = fixture(source);
    const result = await composeSymbolContext(
        request(),
        dependencies({
            source,
            symbols: data.symbols,
            finalSourceObservation: async () => ({
                status: "stale",
                reason: "path_identity_changed_during_inspection",
            }),
        }),
    );

    assert.equal(result.status, "ok");
    if (result.status !== "ok") return;
    assert.equal(result.context.source.status, "stale");
    assert.equal(result.context.authority.source.freshness, "stale");
    assert.equal(result.context.authority.source.spanResolution, "unavailable");
    assert.equal(
        result.context.continuations.some((entry) => entry.kind === "source_range"),
        false,
    );
    const calleeSites = result.context.relationships.callees.status === "ok"
        ? result.context.relationships.callees.items.flatMap((item) => [item.sites.status])
        : [];
    assert.deepEqual(calleeSites, ["not_current_source_validated", "not_current_source_validated"]);
});

test("mandatory source survives response pressure before optional graph evidence", async () => {
    const source = "class Parent {\n  target() { return true; }\n  sibling() {}\n}\n";
    const data = fixture(source);
    const highBudget = await composeSymbolContext(
        request(),
        dependencies({ source, symbols: data.symbols }),
    );
    assert.equal(highBudget.status, "ok");
    if (highBudget.status !== "ok") return;

    const fullBytes = Buffer.byteLength(JSON.stringify(highBudget.context), "utf8");
    const budgets = defaultBudgets();
    budgets.maxSerializedResponseBytes = fullBytes - 400;
    const pressured = await composeSymbolContext(
        request({ budgets }),
        dependencies({ source, symbols: data.symbols }),
    );

    assert.equal(pressured.status, "ok");
    if (pressured.status !== "ok") return;
    assert.equal(pressured.context.source.status, "available");
    assert.equal(
        "completeSymbolReturned" in pressured.context.source
            ? pressured.context.source.completeSymbolReturned
            : false,
        true,
    );
    const countEdges = (
        projection: SymbolContextRelationshipProjection,
    ): number => "edges" in projection ? (projection.edges as readonly unknown[]).length : 0;
    assert.ok(
        countEdges(pressured.context.relationships.callers)
        + countEdges(pressured.context.relationships.callees)
        < 4,
    );
});

const DELEGATOR_TARGET_SOURCE = [
    "export function handleSearchCode() {",
    "  return searchRequestCoordinator.attempt(request);",
    "}",
].join("\n");
const DELEGATOR_CALLEE_SOURCE = [
    "export function attempt(request: Attempt) {",
    "  const prepared = prepareAttempt(request);",
    "  return runAttempt(prepared);",
    "}",
].join("\n");

function delegatorEdge(dstSymbolId: string, kind: CallGraphEdge["kind"] = "call", siteLine = 2): CallGraphEdge {
    return {
        srcSymbolId: "target",
        dstSymbolId,
        kind,
        site: { file: "src/example.ts", startLine: siteLine },
        confidence: 0.9,
    };
}

function delegatorSymbols(input: {
    targetSource?: string;
    calleeSource?: string;
    calleeFileHash?: string;
    extraCallee?: boolean;
} = {}): SymbolRecord[] {
    const targetSource = input.targetSource ?? DELEGATOR_TARGET_SOURCE;
    const calleeSource = input.calleeSource ?? DELEGATOR_CALLEE_SOURCE;
    const symbols = [
        symbol({
            symbolInstanceId: "target",
            name: "handleSearchCode",
            label: "function handleSearchCode()",
            span: { startLine: 1, endLine: targetSource.split("\n").length },
            fileHash: sha256(Buffer.from(targetSource, "utf8")),
        }),
        symbol({
            symbolInstanceId: "callee-0",
            name: "attempt",
            label: "function attempt(request)",
            file: "src/helper.ts",
            span: { startLine: 1, endLine: calleeSource.split("\n").length },
            fileHash: input.calleeFileHash ?? sha256(Buffer.from(calleeSource, "utf8")),
        }),
    ];
    if (input.extraCallee) {
        symbols.push(symbol({
            symbolInstanceId: "callee-1",
            name: "otherAttempt",
            label: "function otherAttempt(request)",
            file: "src/helper.ts",
            span: { startLine: 6, endLine: 8 },
            fileHash: sha256(Buffer.from(calleeSource, "utf8")),
        }));
    }
    return symbols;
}

function delegatorDependencies(input: {
    symbols: SymbolRecord[];
    edges: CallGraphEdge[];
    targetSource?: string;
    calleeSource?: string;
    calleePrepare?: () => Promise<PrepareInspectableSourceResult>;
}): SymbolContextComposerDependencies {
    return {
        prepareSnapshot: async () => ({
            status: "ready",
            snapshot: {
                canonicalRoot: "/repo",
                registryManifestIdentity: "registry-manifest",
                registry: registry(input.symbols),
                navigationAuthority: "remote_generation_proven",
                relationships: {
                    status: "available",
                    authority: "remote_generation_proven",
                    manifestIdentity: "relationship-manifest",
                    callers: preparedDirection([]),
                    callees: preparedDirection(input.edges),
                },
                validateAuthority: async () => true,
            },
        }),
        prepareSource: async (sourceInput) => sourceInput.relativeFile === "src/helper.ts"
            ? (input.calleePrepare
                ? input.calleePrepare()
                : sourceResult(input.calleeSource ?? DELEGATOR_CALLEE_SOURCE))
            : sourceResult(input.targetSource ?? DELEGATOR_TARGET_SOURCE),
    };
}

function delegatorRequest(overrides: Partial<ComposeSymbolContextInput> = {}): ComposeSymbolContextInput {
    return request({
        include: { source: true, siblings: false, callers: false, callees: true, followDelegator: true },
        ...overrides,
    });
}

async function composeDelegator(input: {
    symbols?: SymbolRecord[];
    edges?: CallGraphEdge[];
    targetSource?: string;
    calleeSource?: string;
    calleePrepare?: () => Promise<PrepareInspectableSourceResult>;
    requestOverrides?: Partial<ComposeSymbolContextInput>;
}): Promise<ComposeSymbolContextResult> {
    return composeSymbolContext(
        delegatorRequest(input.requestOverrides),
        delegatorDependencies({
            symbols: input.symbols ?? delegatorSymbols({
                targetSource: input.targetSource,
                calleeSource: input.calleeSource,
            }),
            edges: input.edges ?? [delegatorEdge("callee-0")],
            targetSource: input.targetSource,
            calleeSource: input.calleeSource,
            ...(input.calleePrepare ? { calleePrepare: input.calleePrepare } : {}),
        }),
    );
}

test("followDelegator inlines the single static callee of a thin delegator without changing fingerprints", async () => {
    const edges = [delegatorEdge("callee-0", "call", 2), delegatorEdge("callee-0", "call", 3), delegatorEdge("callee-0", "call", 4)];
    const followed = await composeDelegator({ edges });
    assert.equal(followed.status, "ok");
    if (followed.status !== "ok") return;
    assert.equal(followed.context.delegatedImplementation?.relation, "single_static_callee");
    assert.equal(followed.context.delegatedImplementation?.symbol.symbolId, "callee-0");
    assert.equal(followed.context.delegatedImplementation?.symbol.file, "src/helper.ts");
    assert.equal(followed.context.delegatedImplementation?.source.completeSymbolReturned, true);
    assert.equal(followed.context.delegatedImplementation?.source.truncated, false);
    assert.match(
        followed.context.delegatedImplementation?.source.excerpts.map((e) => e.content).join("\n") ?? "",
        /runAttempt\(prepared\)/,
    );
    assert.ok(followed.context.continuations.some((entry) => entry.kind === "callee_page"));

    const baseline = await composeDelegator({
        edges,
        requestOverrides: {
            include: { source: true, siblings: false, callers: false, callees: true },
        },
    });
    assert.equal(baseline.status, "ok");
    if (baseline.status !== "ok") return;
    assert.equal(baseline.context.delegatedImplementation, undefined);
    assert.deepEqual(followed.context.continuations, baseline.context.continuations);
});

test("followDelegator omitted or false leaves the composed response byte-identical", async () => {
    const omitted = await composeDelegator({
        requestOverrides: {
            include: { source: true, siblings: false, callers: false, callees: true },
        },
    });
    const disabled = await composeDelegator({
        requestOverrides: {
            include: { source: true, siblings: false, callers: false, callees: true, followDelegator: false },
        },
    });
    assert.equal(omitted.status, "ok");
    assert.equal(disabled.status, "ok");
    if (omitted.status !== "ok" || disabled.status !== "ok") return;
    assert.equal(omitted.context.delegatedImplementation, undefined);
    assert.equal(disabled.context.delegatedImplementation, undefined);
    assert.equal(JSON.stringify(disabled.context), JSON.stringify(omitted.context));
});

test("followDelegator omits a fat target over 20 non-blank lines", async () => {
    const targetSource = [
        "export function handleSearchCode() {",
        ...Array.from({ length: 23 }, (_, index) => `  const step${index} = ${index};`),
        "}",
    ].join("\n");
    const result = await composeDelegator({ targetSource });
    assert.equal(result.status, "ok");
    if (result.status !== "ok") return;
    assert.equal("completeSymbolReturned" in result.context.source ? result.context.source.completeSymbolReturned : false, true);
    assert.equal(result.context.delegatedImplementation, undefined);
});

test("followDelegator omits when the target has multiple distinct static callees", async () => {
    const result = await composeDelegator({
        symbols: delegatorSymbols({ extraCallee: true }),
        edges: [delegatorEdge("callee-0"), delegatorEdge("callee-1")],
    });
    assert.equal(result.status, "ok");
    if (result.status !== "ok") return;
    assert.equal(result.context.delegatedImplementation, undefined);
});

test("followDelegator omits dynamic-only and purely self-recursive callees but excludes self edges", async () => {
    const dynamicOnly = await composeDelegator({ edges: [delegatorEdge("callee-0", "dynamic")] });
    assert.equal(dynamicOnly.status, "ok");
    if (dynamicOnly.status === "ok") assert.equal(dynamicOnly.context.delegatedImplementation, undefined);

    const selfOnly = await composeDelegator({ edges: [delegatorEdge("target")] });
    assert.equal(selfOnly.status, "ok");
    if (selfOnly.status === "ok") assert.equal(selfOnly.context.delegatedImplementation, undefined);

    const selfPlusReal = await composeDelegator({
        edges: [delegatorEdge("target"), delegatorEdge("callee-0")],
    });
    assert.equal(selfPlusReal.status, "ok");
    if (selfPlusReal.status === "ok") {
        assert.equal(selfPlusReal.context.delegatedImplementation?.symbol.symbolId, "callee-0");
    }
});

test("followDelegator omits a hash-mismatched or stale callee without erroring the main response", async () => {
    const mismatched = await composeDelegator({
        symbols: delegatorSymbols({ calleeFileHash: "0".repeat(64) }),
    });
    assert.equal(mismatched.status, "ok");
    if (mismatched.status === "ok") assert.equal(mismatched.context.delegatedImplementation, undefined);

    const stale = await composeDelegator({
        calleePrepare: async () => ({
            status: "stale",
            reason: "source_changed_during_inspection",
        }) as PrepareInspectableSourceResult,
    });
    assert.equal(stale.status, "ok");
    if (stale.status === "ok") assert.equal(stale.context.delegatedImplementation, undefined);
});

test("followDelegator drops the callee cleanly under a tight response budget", async () => {
    const baseline = await composeDelegator({
        requestOverrides: {
            include: { source: true, siblings: false, callers: false, callees: true },
        },
    });
    assert.equal(baseline.status, "ok");
    if (baseline.status !== "ok") return;
    const baselineBytes = Buffer.byteLength(JSON.stringify(baseline.context), "utf8");
    const tightBudget = baselineBytes + 10;
    const result = await composeDelegator({
        requestOverrides: {
            budgets: { ...defaultBudgets(), maxSerializedResponseBytes: tightBudget },
        },
    });
    assert.equal(result.status, "ok");
    if (result.status !== "ok") return;
    assert.equal(result.context.delegatedImplementation, undefined);
    assert.ok(Buffer.byteLength(JSON.stringify(result.context), "utf8") <= tightBudget);
});

test("followDelegator omits an oversized callee that cannot be returned complete", async () => {
    const calleeSource = [
        "export function attempt(request: Attempt) {",
        ...Array.from({ length: 28 }, (_, index) => `  const step${index} = ${index};`),
        "}",
    ].join("\n");
    const result = await composeDelegator({
        symbols: delegatorSymbols({ calleeSource }),
        calleeSource,
        requestOverrides: {
            budgets: {
                ...defaultBudgets(),
                source: { ...defaultBudgets().source, maxSourceLines: 20, maxExcerptLines: 20 },
            },
        },
    });
    assert.equal(result.status, "ok");
    if (result.status !== "ok") return;
    assert.equal(result.context.delegatedImplementation, undefined);
});

test("followDelegator returns stale when prepared authority changes during callee finalization", async () => {
    let authorityChecks = 0;
    const baseDeps = delegatorDependencies({
        symbols: delegatorSymbols(),
        edges: [delegatorEdge("callee-0")],
    });
    const result = await composeSymbolContext(delegatorRequest(), {
        ...baseDeps,
        prepareSnapshot: async (input) => {
            const prepared = await baseDeps.prepareSnapshot(input);
            if (prepared.status !== "ready") return prepared;
            return {
                status: "ready",
                snapshot: {
                    ...prepared.snapshot,
                    // Target finalization passes (check #1), callee finalization sees stale authority (check #2).
                    validateAuthority: async () => ++authorityChecks === 1,
                },
            };
        },
    });
    assert.deepEqual(result, {
        status: "stale",
        reason: "prepared_authority_changed",
    });
});
