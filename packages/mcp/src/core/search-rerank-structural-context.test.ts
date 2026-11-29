import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import type { VerifiedRerankSourceCache } from "./search-rerank-projection.js";
import {
    SYMBOL_REGISTRY_SCHEMA_VERSION,
    buildSymbolRegistry,
    createSymbolInstanceId,
    createSymbolKey,
    type RelationshipAdjacencyRecord,
    type RelationshipRecord,
    type SymbolRecord,
    type SymbolRegistryManifest,
} from "@satori-code/core";
import type { SearchResultLike } from "./search-lexical-scoring.js";
import { SearchRequestCoordinator, type SearchRequestCoordinatorCollaborators } from "./search-request-coordinator.js";
import type { SearchQuerySupport } from "./search-query-support.js";
import {
    buildSearchRerankStructuralContext,

    prepareSearchRerankStructuralRelationships,
    type SearchRerankStructuralReference,
} from "./search-rerank-structural-context.js";
import { lookupOutgoingStructuralCalls, lookupOwnerStructuralRelationships } from "./search-rerank-adjacency.js";

function createSymbol(input: {
    file: string;
    name: string;
    qualifiedName?: string;
    label?: string;
    startLine: number;
    endLine: number;
    fileHash: string;
    language?: string;
    kind?: SymbolRecord["kind"];
}): SymbolRecord {
    const qualifiedName = input.qualifiedName || input.name;
    const label = input.label || `function ${input.name}()`;
    const language = input.language || "typescript";
    const kind = input.kind || "function";
    const parentQualifiedNamePath: string[] = [];
    const symbolKey = createSymbolKey({
        relativePath: input.file,
        language,
        kind,
        qualifiedName,
        parentQualifiedNamePath,
    });
    const span = { startLine: input.startLine, endLine: input.endLine };
    return {
        symbolKey,
        symbolInstanceId: createSymbolInstanceId({
            symbolKey,
            fileHash: input.fileHash,
            span,
            extractorVersion: "extractor-v1",
        }),
        language,
        kind,
        name: input.name,
        qualifiedName,
        label,
        file: input.file,
        span,
        parentQualifiedNamePath,
        fileHash: input.fileHash,
        extractorVersion: "extractor-v1",
    };
}

function navigationManifest(files: SymbolRegistryManifest["files"]): SymbolRegistryManifest {
    return {
        schemaVersion: SYMBOL_REGISTRY_SCHEMA_VERSION,
        normalizedRootPath: "/repo",
        rootFingerprint: "root-fingerprint",
        indexPolicyHash: "policy-hash",
        languageRouterVersion: "router-v1",
        extractorVersion: "extractor-v1",
        relationshipVersion: "relationship-v1",
        builtAt: "2026-06-17T00:00:00.000Z",
        files,
    };
}

function buildRegistry(symbols: SymbolRecord[]) {
    return buildSymbolRegistry({
        manifest: navigationManifest(symbols.map((symbol) => ({
            path: symbol.file,
            hash: symbol.fileHash,
            language: symbol.language,
            symbolCount: 1,
            definitionStatus: "definitions_present" as const,
        }))),
        symbols,
    });
}

function candidateFor(symbol: SymbolRecord): SearchResultLike {
    return {
        relativePath: symbol.file,
        startLine: symbol.span.startLine,
        endLine: symbol.span.endLine,
        ownerSymbolInstanceId: symbol.symbolInstanceId,
        ownerSymbolKey: symbol.symbolKey,
        language: symbol.language,
        symbolLabel: symbol.label,
    };
}

function calls(
    source: SymbolRecord,
    target: SymbolRecord,
    confidence: RelationshipRecord["confidence"] = "high",
    resolutionAuthority?: RelationshipRecord["resolutionAuthority"],
): RelationshipRecord {
    return {
        sourceKey: source.symbolKey,
        sourceInstanceId: source.symbolInstanceId,
        targetKey: target.symbolKey,
        targetInstanceId: target.symbolInstanceId,
        type: "CALLS",
        file: source.file,
        span: { startLine: source.span.startLine, endLine: source.span.endLine },
        confidence,
        ...(resolutionAuthority === undefined ? {} : { resolutionAuthority }),
    };
}

function tests(source: SymbolRecord, target: SymbolRecord): RelationshipRecord {
    return {
        sourceKey: source.symbolKey,
        sourceInstanceId: source.symbolInstanceId,
        targetKey: target.symbolKey,
        targetInstanceId: target.symbolInstanceId,
        type: "TESTS",
        file: source.file,
        span: { startLine: source.span.startLine, endLine: source.span.endLine },
        confidence: "high",
    };
}

function reference(relation: SearchRerankStructuralReference["relation"], symbol: SymbolRecord): SearchRerankStructuralReference {
    return {
        repository_relative_path: symbol.file,
        canonical_symbol_label: symbol.label,
        relation,
    };
}

test("structural context resolves direct callers and callees from exact instance identities", () => {
    const owner = createSymbol({ file: "src/veto.ts", name: "validate_order", startLine: 10, endLine: 20, fileHash: "h-owner" });
    const caller = createSymbol({ file: "src/core.ts", name: "execute", startLine: 1, endLine: 5, fileHash: "h-caller" });
    const callee = createSymbol({ file: "src/checks.ts", name: "check_shariah", startLine: 3, endLine: 8, fileHash: "h-callee" });
    const registry = buildRegistry([owner, caller, callee]);
    const context = buildSearchRerankStructuralContext({
        candidate: candidateFor(owner),
        registry,
        relationships: [
            calls(caller, owner),
            calls(owner, callee),
        ],
    });
    assert.deepEqual(context.directCallers, [reference("caller", caller)]);
    assert.deepEqual(context.directCallees, [reference("callee", callee)]);
    assert.deepEqual(context.supportingTests, []);
});

test("structural context resolves tests that support an implementation", () => {
    const owner = createSymbol({ file: "src/veto.ts", name: "validate_order", startLine: 10, endLine: 20, fileHash: "h-owner" });
    const testSymbol = createSymbol({ file: "tests/veto.test.ts", name: "test_vetoes_trades", startLine: 1, endLine: 9, fileHash: "h-test", kind: "test" });
    const registry = buildRegistry([owner, testSymbol]);
    const context = buildSearchRerankStructuralContext({
        candidate: candidateFor(owner),
        registry,
        relationships: [tests(testSymbol, owner)],
    });
    assert.deepEqual(context.supportingTests, [reference("test_support", testSymbol)]);
    assert.deepEqual(context.directCallers, []);
    assert.deepEqual(context.directCallees, []);
});

test("structural context omits ambiguous, unresolved, and low-confidence references", () => {
    const owner = createSymbol({ file: "src/veto.ts", name: "validate_order", startLine: 10, endLine: 20, fileHash: "h-owner" });
    const resolvedCaller = createSymbol({ file: "src/core.ts", name: "execute", startLine: 1, endLine: 5, fileHash: "h-caller" });
    const registry = buildRegistry([owner, resolvedCaller]);
    const unknownInstanceId = "instance-not-in-registry";
    const context = buildSearchRerankStructuralContext({
        candidate: candidateFor(owner),
        registry,
        relationships: [
            // Caller instance id does not resolve in the registry.
            {
                sourceKey: "key:unknown",
                sourceInstanceId: unknownInstanceId,
                targetKey: owner.symbolKey,
                targetInstanceId: owner.symbolInstanceId,
                type: "CALLS",
                file: "src/unknown.ts",
                span: { startLine: 1, endLine: 1 },
                confidence: "high",
            },
            // Key-only record without instance identity.
            {
                sourceKey: "key:keyonly",
                targetKey: owner.symbolKey,
                type: "CALLS",
                file: "src/keyonly.ts",
                span: { startLine: 1, endLine: 1 },
                confidence: "high",
            },
            // Low-confidence edge with exact identities.
            calls(resolvedCaller, owner, "low"),
            // Fuzzy suffix-only style match on the owner key is never admitted.
            {
                sourceKey: "key:validate_order_suffix",
                sourceInstanceId: "instance-suffix",
                targetKey: owner.symbolKey,
                targetInstanceId: owner.symbolInstanceId,
                type: "CALLS",
                file: "src/suffix.ts",
                span: { startLine: 1, endLine: 1 },
                confidence: "high",
            },
        ],
    });
    assert.deepEqual(context.directCallers, []);
    assert.deepEqual(context.directCallees, []);
    assert.deepEqual(context.supportingTests, []);
});

test("structural context admits the proof-backed cross-module TradingCore constructor caller", () => {
    const constructor = createSymbol({
        file: "src/trading_core.py",
        name: "__init__",
        qualifiedName: "TradingCore.__init__",
        label: "TradingCore.__init__",
        startLine: 12,
        endLine: 20,
        fileHash: "trading-core",
        language: "python",
        kind: "method",
    });
    const veto = createSymbol({
        file: "src/trading_entry_vetoes.py",
        name: "TradingEntryVetoes",
        label: "TradingEntryVetoes",
        startLine: 3,
        endLine: 18,
        fileHash: "trading-entry-vetoes",
        language: "python",
        kind: "class",
    });
    const registry = buildRegistry([constructor, veto]);
    const context = buildSearchRerankStructuralContext({
        candidate: candidateFor(veto),
        registry,
        relationships: [calls(constructor, veto, "low", "direct_binding")],
    });
    assert.deepEqual(context.directCallers, [reference("caller", constructor)]);
    assert.deepEqual(context.directCallees, []);
    assert.deepEqual(context.supportingTests, []);
});

test("structural context reuses a prepared relationship index without changing exact-instance output", () => {
    const owner = createSymbol({ file: "src/owner.ts", name: "owner", startLine: 10, endLine: 20, fileHash: "owner" });
    const caller = createSymbol({ file: "src/caller.ts", name: "caller", startLine: 1, endLine: 5, fileHash: "caller" });
    const registry = buildRegistry([owner, caller]);
    const preparedRelationships = prepareSearchRerankStructuralRelationships([calls(caller, owner)]);
    assert.deepEqual(buildSearchRerankStructuralContext({
        candidate: candidateFor(owner),
        registry,
        preparedRelationships,
    }).directCallers, [reference("caller", caller)]);
});

test("structural context returns empty context without an exact owner or any records", () => {
    const owner = createSymbol({ file: "src/veto.ts", name: "validate_order", startLine: 10, endLine: 20, fileHash: "h-owner" });
    const registry = buildRegistry([owner]);
    assert.deepEqual(buildSearchRerankStructuralContext({
        candidate: { relativePath: "src/veto.ts", startLine: 10, endLine: 20 },
        registry,
        relationships: [],
    }), { directCallers: [], directCallees: [], supportingTests: [] });
    assert.deepEqual(buildSearchRerankStructuralContext({
        candidate: candidateFor(owner),
        registry,
        relationships: [],
    }), { directCallers: [], directCallees: [], supportingTests: [] });
});

test("structural context is deterministically sorted and capped", () => {
    const owner = createSymbol({ file: "src/veto.ts", name: "validate_order", startLine: 10, endLine: 20, fileHash: "h-owner" });
    const callers = [1, 2, 3, 4].map((index) => createSymbol({
        file: `src/caller-${index}.ts`,
        name: `caller_${index}`,
        startLine: index,
        endLine: index + 2,
        fileHash: `h-caller-${index}`,
    }));
    const testSymbols = [1, 2, 3].map((index) => createSymbol({
        file: `tests/veto-${index}.test.ts`,
        name: `test_${index}`,
        startLine: index,
        endLine: index + 2,
        fileHash: `h-test-${index}`,
        kind: "test",
    }));
    const registry = buildRegistry([owner, ...callers, ...testSymbols]);
    const relationships = [
        ...callers.map((caller) => calls(caller, owner)),
        ...testSymbols.map((testSymbol) => tests(testSymbol, owner)),
    ].sort(() => -1); // adversarial order
    const context = buildSearchRerankStructuralContext({
        candidate: candidateFor(owner),
        registry,
        relationships,
    });
    assert.deepEqual(
        context.directCallers.map((entry) => entry.repository_relative_path),
        ["src/caller-1.ts", "src/caller-2.ts", "src/caller-3.ts"],
        "callers are sorted by path and capped at 3",
    );
    assert.deepEqual(
        context.supportingTests.map((entry) => entry.repository_relative_path),
        ["tests/veto-1.test.ts", "tests/veto-2.test.ts"],
        "tests are sorted by path and capped at 2",
    );
});

function adjacencyFor(records: readonly RelationshipRecord[]) {
    const bySource = new Map<string, RelationshipAdjacencyRecord[]>();
    const byTarget = new Map<string, RelationshipAdjacencyRecord[]>();
    let recordCount = 0;
    for (const record of records) {
        if (!record.sourceInstanceId || !record.targetInstanceId) continue;
        const compact: RelationshipAdjacencyRecord = {
            file: record.file,
            sourceKey: record.sourceKey,
            sourceInstanceId: record.sourceInstanceId,
            targetInstanceId: record.targetInstanceId,
            type: record.type,
            confidence: record.confidence,
            ...(record.resolutionAuthority ? { resolutionAuthority: record.resolutionAuthority } : {}),
        };
        for (const [index, key] of [[bySource, compact.sourceInstanceId], [byTarget, compact.targetInstanceId]] as const) {
            const rows = index.get(key);
            if (rows) rows.push(compact);
            else index.set(key, [compact]);
        }
        recordCount++;
    }
    return {
        recordsBySourceInstanceId: bySource, recordsByTargetInstanceId: byTarget,
        recordCount, validatedRecordCount: records.length,
    };
}

test("shared adjacency point views preserve trusted edges, traversal order, and full-context output", () => {
    const owner = createSymbol({ file: "src/owner.ts", name: "owner", startLine: 10, endLine: 20, fileHash: "owner" });
    const caller = createSymbol({ file: "src/caller.ts", name: "caller", startLine: 1, endLine: 5, fileHash: "caller" });
    const callee = createSymbol({ file: "src/callee.ts", name: "callee", startLine: 1, endLine: 5, fileHash: "callee" });
    const testing = createSymbol({ file: "test/owner.test.ts", name: "test_owner", startLine: 1, endLine: 5, fileHash: "test", kind: "test" });
    const registry = buildRegistry([owner, caller, callee, testing]);
    const records: RelationshipRecord[] = [
        { ...calls(owner, callee), confidence: "low", resolutionAuthority: "origin_flow" },
        { ...calls(owner, caller), confidence: "low", resolutionAuthority: "heuristic_reference" },
        calls(caller, owner),
        tests(testing, owner),
        { ...tests(caller, owner), confidence: "low" },
        { ...calls(owner, caller), type: "IMPORTS" },
        calls(owner, callee),
        calls(owner, owner),
    ];
    const adjacency = adjacencyFor(records);
    const lookedUp: string[] = [];
    const onlyPointReads = <T>(index: Map<string, T[]>) => new Proxy(index, {
        get(target, property) {
            assert.equal(property, "get", "the request must not enumerate the shared graph");
            return (key: string) => { lookedUp.push(key); return target.get(key); };
        },
    });
    const pointReads = {
        ...adjacency,
        recordsBySourceInstanceId: onlyPointReads(adjacency.recordsBySourceInstanceId),
        recordsByTargetInstanceId: onlyPointReads(adjacency.recordsByTargetInstanceId),
    };
    const relationships = lookupOwnerStructuralRelationships(pointReads, owner.symbolInstanceId);
    assert.equal(relationships.filter(record => record.sourceInstanceId === record.targetInstanceId).length, 1);
    assert.deepEqual(buildSearchRerankStructuralContext({ candidate: candidateFor(owner), registry, relationships }),
        buildSearchRerankStructuralContext({ candidate: candidateFor(owner), registry, relationships: records }));
    const outgoing = lookupOutgoingStructuralCalls(pointReads, owner.symbolInstanceId)!;
    assert.deepEqual(outgoing.map(record => record.targetInstanceId), [
        callee.symbolInstanceId, callee.symbolInstanceId, owner.symbolInstanceId,
    ], "lookup filtering preserves canonical duplicate/traversal order for bounded callee admission");
    assert.ok(Object.isFrozen(outgoing));
    assert.deepEqual(lookedUp, Array<string>(3).fill(owner.symbolInstanceId));
});

async function cacheLifecycleFixture(t: TestContext) {
    let now = 0;
    const scheduled = new Map<ReturnType<typeof setTimeout>, { due: number; run: () => void }>();
    const timers = {
        idleMs: 100,
        setTimeout(run: () => void, delayMs: number) {
            const timer = { unref() { return timer; } } as ReturnType<typeof setTimeout>;
            scheduled.set(timer, { due: now + delayMs, run });
            return timer;
        },
        clearTimeout(timer: ReturnType<typeof setTimeout>) { scheduled.delete(timer); },
        advance(ms: number) {
            now += ms;
            for (const [timer, entry] of [...scheduled]) {
                if (entry.due > now) continue;
                scheduled.delete(timer);
                entry.run();
            }
        },
        get pending() { return scheduled.size; },
        get nextCallback() { return scheduled.values().next().value?.run; },
    };
    const owner = createSymbol({ file: "src/owner.ts", name: "owner", startLine: 10, endLine: 20, fileHash: "owner" });
    const caller = createSymbol({ file: "src/caller.ts", name: "caller", startLine: 1, endLine: 5, fileHash: "caller" });
    const registry = buildRegistry([owner, caller]);
    const adjacency = adjacencyFor([calls(caller, owner)]);
    let beforeLoad = async () => {};
    let adjacencyLoads = 0;
    const coordinator = new SearchRequestCoordinator({
        preparedRead: {
            loadPreparedNavigationAdjacency: async () => {
                await beforeLoad();
                adjacencyLoads++;
                return { status: "ok", manifestHash: "relationships", adjacency };
            },
            loadPreparedNavigationCompatibility: async () => {
                throw new Error("ordinary search must not request a full relationship graph");
            },
        },
    } as unknown as SearchRequestCoordinatorCollaborators, {} as SearchQuerySupport, null, undefined, timers);
    t.after(() => coordinator.releaseContinuationOwnership());
    const state = coordinator as unknown as {
        verifiedRerankSourceCache: VerifiedRerankSourceCache;
        validateSearchRequest(): object;
        executeSearchAttempt(request: unknown, retry: number, signal?: AbortSignal): Promise<{
            content: Array<{ type: "text"; text: string }>;
        }>;
        loadRerankStructuralContext(read: object, hash: string): Promise<{
            adjacency?: ReturnType<typeof adjacencyFor>;
        }>;
    };
    state.validateSearchRequest = () => ({});
    state.executeSearchAttempt = async (_request, _retry, signal) => {
        signal?.throwIfAborted();
        const loaded = await state.loadRerankStructuralContext({}, "symbols");
        const result = buildSearchRerankStructuralContext({
            candidate: candidateFor(owner), registry,
            relationships: loaded.adjacency && lookupOwnerStructuralRelationships(loaded.adjacency, owner.symbolInstanceId),
        });
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
    };
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "satori-session-cache-idle-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.writeFileSync(path.join(root, "owner.ts"), "export function owner() { return 1; }");
    await state.verifiedRerankSourceCache.readVerifiedSource(root, root, "owner.ts");
    return {
        coordinator, state, timers,
        get adjacencyLoads() { return adjacencyLoads; },
        setBeforeLoad(callback: () => Promise<void>) { beforeLoad = callback; },
        request(signal?: AbortSignal) { return coordinator.attempt({ path: "/repo", query: "owner" }, 0, signal); },
    };
}

test("search source-cache expiry preserves output while adjacency stays owned by the navigation store", async (t) => {
    const fixture = await cacheLifecycleFixture(t);
    assert.ok(fixture.state.verifiedRerankSourceCache.bytes > 0);
    const first = await fixture.request();
    const staleCallback = fixture.timers.nextCallback;
    assert.ok(staleCallback, "a settled search arms source-cache idle eviction");
    fixture.timers.advance(99);
    assert.deepEqual(await fixture.request(), first);
    assert.equal(fixture.adjacencyLoads, 2, "each request binds its shared adjacency to its own Publication read");
    staleCallback();
    assert.equal(fixture.state.verifiedRerankSourceCache.size, 1, "an old idle callback cannot evict a renewed cache");
    fixture.timers.advance(99);
    assert.equal(fixture.state.verifiedRerankSourceCache.size, 1);
    fixture.timers.advance(1);
    assert.equal(fixture.state.verifiedRerankSourceCache.size, 0);
    assert.equal(fixture.state.verifiedRerankSourceCache.bytes, 0);
    assert.deepEqual(await fixture.request(), first, "eviction changes retention, never published graph context");
    assert.equal(fixture.adjacencyLoads, 3);
    assert.equal(fixture.timers.pending, 0, "a request-local adjacency view does not arm a session retention timer");
});

test("search source-cache idle expiry waits for every concurrent attempt including cancellation", async (t) => {
    const fixture = await cacheLifecycleFixture(t);
    await fixture.request();
    const completions: Array<() => void> = [];
    fixture.setBeforeLoad(() => new Promise<void>(resolve => { completions.push(resolve); }));
    const abort = new AbortController();
    const first = fixture.request();
    const second = fixture.request(abort.signal);
    const cancelled = assert.rejects(second, { name: "AbortError" });
    fixture.timers.advance(1_000);
    assert.equal(fixture.state.verifiedRerankSourceCache.size, 1);
    completions[0]!();
    await first;
    assert.equal(fixture.timers.pending, 0, "a remaining active attempt still pins retained source evidence");
    abort.abort();
    completions[1]!();
    await cancelled;
    assert.equal(fixture.timers.pending, 1);
    fixture.timers.advance(100);
    assert.equal(fixture.state.verifiedRerankSourceCache.size, 0);
});

test("session release clears source ownership while an active adjacency view remains usable", async (t) => {
    const fixture = await cacheLifecycleFixture(t);
    const first = await fixture.request();
    let complete!: () => void;
    fixture.setBeforeLoad(() => new Promise<void>(resolve => { complete = resolve; }));
    const active = fixture.request();
    fixture.coordinator.releaseContinuationOwnership();
    assert.equal(fixture.state.verifiedRerankSourceCache.size, 0);
    complete();
    assert.deepEqual(await active, first, "request-local graph state remains usable after session teardown");
    assert.equal(fixture.state.verifiedRerankSourceCache.size, 0);
    assert.equal(fixture.timers.pending, 0);
    fixture.coordinator.releaseContinuationOwnership();
});

test("prepared structural context follows relationship publications sharing one symbol manifest", async (t) => {
    const owner = createSymbol({ file: "src/owner.ts", name: "owner", startLine: 10, endLine: 20, fileHash: "owner" });
    const oldCaller = createSymbol({ file: "src/old.ts", name: "old", startLine: 1, endLine: 5, fileHash: "old" });
    const newCaller = createSymbol({ file: "src/new.ts", name: "new", startLine: 1, endLine: 5, fileHash: "new" });
    const registry = buildRegistry([owner, oldCaller, newCaller]);
    const symbolManifestHash = "shared-symbol-manifest";
    const publications = [
        { publication: { id: "old" }, relationshipHash: "relationships-old", caller: oldCaller },
        { publication: { id: "new" }, relationshipHash: "relationships-new", caller: newCaller },
        { publication: { id: "unsealed-old" }, relationshipHash: undefined, caller: oldCaller },
        { publication: { id: "unsealed-new" }, relationshipHash: undefined, caller: newCaller },
    ];
    const coordinator = new SearchRequestCoordinator({
        preparedRead: {
            loadPreparedNavigationAdjacency: async (read: { publication: { id: string } }, expectedHash: string) => {
                assert.equal(expectedHash, symbolManifestHash);
                const publication = publications.find(fixture => fixture.publication.id === read.publication.id)!;
                return {
                    status: "ok",
                    manifestHash: publication.relationshipHash,
                    adjacency: adjacencyFor([calls(publication.caller, owner)]),
                };
            },
        },
    } as unknown as SearchRequestCoordinatorCollaborators, {} as SearchQuerySupport, null);
    t.after(() => coordinator.releaseContinuationOwnership());
    const structuralLoader = coordinator as unknown as {
        loadRerankStructuralContext(
            read: { publication: { id: string } },
            hash: string,
        ): Promise<{ adjacency?: ReturnType<typeof adjacencyFor> }>;
    };
    for (const publication of [...publications, publications[0]!]) {
        const { adjacency } = await structuralLoader.loadRerankStructuralContext(publication, symbolManifestHash);
        assert.ok(adjacency);
        assert.deepEqual(buildSearchRerankStructuralContext({
            candidate: candidateFor(owner),
            registry,
            relationships: lookupOwnerStructuralRelationships(adjacency, owner.symbolInstanceId),
        }).directCallers, [reference("caller", publication.caller)]);
    }
});
