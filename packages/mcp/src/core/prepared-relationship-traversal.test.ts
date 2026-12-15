import assert from "node:assert/strict";
import test from "node:test";
import type { RelationshipRecord, SymbolRecord, SymbolRegistry } from "@satori-code/core";
import type { TraversalRelationshipsState } from "./prepared-read-cache-owner.js";
import { prepareRelationshipTraversals } from "./prepared-relationship-traversal.js";

const REGISTRY_HASH = "registry-manifest";

function makeSymbol(
    file: string,
    name: string,
    symbolInstanceId: string,
    kind: SymbolRecord["kind"] = "function",
): SymbolRecord {
    return {
        symbolInstanceId,
        symbolKey: `${file}::${name}`,
        name,
        qualifiedName: name,
        label: `function ${name}`,
        kind,
        language: "typescript",
        file,
        span: { startLine: 1, endLine: 3, startColumn: 1, endColumn: 2, startByte: 0, endByte: 40 },
        parentQualifiedNamePath: [],
        exported: true,
        fileHash: `${file}-hash`,
        extractorVersion: "extractor-v1",
    };
}

function makeRecord(
    source: SymbolRecord,
    target: SymbolRecord,
    overrides?: Partial<RelationshipRecord>,
): RelationshipRecord {
    return {
        sourceKey: source.symbolKey,
        sourceInstanceId: source.symbolInstanceId,
        targetKey: target.symbolKey,
        targetInstanceId: target.symbolInstanceId,
        type: "CALLS",
        file: source.file,
        span: { startLine: 10, endLine: 10, startColumn: 1, endColumn: 5, startByte: 0, endByte: 10 },
        confidence: "high",
        resolutionAuthority: "direct_binding",
        ...overrides,
    };
}

const target = makeSymbol("src/target.ts", "runTarget", "target");
const targetOwner = makeSymbol("src/target.ts", "target.ts", "target-owner", "file");
const imported = makeSymbol("src/imported.ts", "imported.ts", "imported-owner", "file");
const promoted = makeSymbol("src/imported.ts", "checkMutation", "promoted");
const suppressedCallee = makeSymbol("src/other.ts", "mysteryWork", "suppressed-callee");
const prodCaller = makeSymbol("src/prod.ts", "invokeProd", "prod-caller");
const testCaller = makeSymbol("src/target.test.ts", "invokeTest", "test-caller");
const lowCaller = makeSymbol("src/low.ts", "invokeLow", "low-caller");
const calleeHigh = makeSymbol("src/callee.ts", "workHigh", "callee-high");
const ignored = makeSymbol("src/callee.ts", "ignoredRef", "ignored");

const symbols = [
    target, targetOwner, imported, promoted, suppressedCallee,
    prodCaller, testCaller, lowCaller, calleeHigh, ignored,
];

function registryByFile(file: string) {
    return symbols.filter((symbol) => symbol.file === file);
}

const registry = {
    symbols,
    symbolsByInstanceId: new Map(symbols.map((entry) => [entry.symbolInstanceId, entry])),
    symbolsByKey: new Map(symbols.map((entry) => [entry.symbolKey, [entry]])),
    symbolsByFile: new Map([
        [target.file, registryByFile(target.file)],
        [imported.file, registryByFile(imported.file)],
        [suppressedCallee.file, registryByFile(suppressedCallee.file)],
        [prodCaller.file, registryByFile(prodCaller.file)],
        [testCaller.file, registryByFile(testCaller.file)],
        [lowCaller.file, registryByFile(lowCaller.file)],
        [calleeHigh.file, registryByFile(calleeHigh.file)],
    ]),
    symbolsByLabel: new Map(symbols.map((entry) => [entry.label, [entry]])),
    symbolsByQualifiedName: new Map(symbols.map((entry) => [entry.qualifiedName, [entry]])),
} as unknown as SymbolRegistry;

const low = { confidence: "low" as const, resolutionAuthority: undefined };

const records: RelationshipRecord[] = [
    // Deliberately test-first: production callers must be projected ahead.
    makeRecord(testCaller, target, { span: { startLine: 40, endLine: 40, startColumn: 1, endColumn: 5, startByte: 0, endByte: 10 } }),
    makeRecord(prodCaller, target),
    makeRecord(lowCaller, target, low),
    makeRecord(target, calleeHigh),
    makeRecord(target, promoted, { ...low, span: { startLine: 21, endLine: 21, startColumn: 1, endColumn: 5, startByte: 0, endByte: 10 } }),
    makeRecord(target, suppressedCallee, { ...low, span: { startLine: 22, endLine: 22, startColumn: 1, endColumn: 5, startByte: 0, endByte: 10 } }),
    makeRecord(targetOwner, imported, {
        type: "IMPORTS", targetPath: imported.file, resolutionAuthority: undefined,
    }),
    makeRecord(target, ignored, { type: "REFERENCES" }),
];

function recordsGate(
    manifestHash = REGISTRY_HASH,
    gateRecords: RelationshipRecord[] = records,
): Extract<TraversalRelationshipsState, { status: "ok" }> {
    return {
        status: "ok",
        rootPath: "/repo",
        manifestHash: "relationship-manifest",
        manifest: { symbolRegistryManifestHash: manifestHash },
        records: gateRecords,
        warnings: [],
    } as unknown as Extract<TraversalRelationshipsState, { status: "ok" }>;
}

/**
 * Records whose `confidence` reads are counted per edge label. Core index
 * building (cached per records array) never reads confidence; only a record
 * actually traversed and prepared does, so a zero count for an opposite
 * edge proves that direction was not traversed.
 */
function countingRecords(counts: Map<string, number>): RelationshipRecord[] {
    return records.map((record) => {
        const counted = { ...record };
        const label = `${record.sourceInstanceId}->${record.targetInstanceId}`;
        const confidence = record.confidence;
        Object.defineProperty(counted, "confidence", {
            enumerable: true,
            configurable: true,
            get: () => {
                counts.set(label, (counts.get(label) ?? 0) + 1);
                return confidence;
            },
        });
        return counted;
    });
}

const EMPTY_DIRECTION = {
    edges: [],
    availableCount: 0,
    suppressedCount: 0,
    suppressionNotes: [],
};

const CALLER_LABELS = [
    `${prodCaller.symbolInstanceId}->${target.symbolInstanceId}`,
    `${testCaller.symbolInstanceId}->${target.symbolInstanceId}`,
    `${lowCaller.symbolInstanceId}->${target.symbolInstanceId}`,
];
const CALLEE_LABELS = [
    `${target.symbolInstanceId}->${calleeHigh.symbolInstanceId}`,
    `${target.symbolInstanceId}->${promoted.symbolInstanceId}`,
    `${target.symbolInstanceId}->${suppressedCallee.symbolInstanceId}`,
];

test("prepared traversal projects multiple callers incl. test path ahead of suppression notes", async () => {
    const traversals = await prepareRelationshipTraversals({
        rootPath: "/repo",
        publicationId: "publication-1",
        navigationRoot: "/repo/navigation",
        registryManifestIdentity: REGISTRY_HASH,
        registry,
        target,
        gate: recordsGate(),
    });
    assert(traversals);

    assert.deepEqual(traversals.callers.edges.map((edge) => [edge.srcSymbolId, edge.dstSymbolId, edge.confidence]), [
        [prodCaller.symbolInstanceId, target.symbolInstanceId, 0.95],
        [testCaller.symbolInstanceId, target.symbolInstanceId, 0.95],
    ]);
    assert.equal(traversals.callers.edges[1].site.file, testCaller.file);
    assert.equal(traversals.callers.availableCount, 2);
    assert.equal(traversals.callers.suppressedCount, 1);
    assert.equal(traversals.callers.suppressionNotes.length, 1);
    assert.equal(traversals.callers.suppressionNotes[0].symbolId, lowCaller.symbolInstanceId);
    assert.match(traversals.callers.suppressionNotes[0].detail ?? "", /low-confidence caller/);

    assert.deepEqual(traversals.callees.edges.map((edge) => [edge.srcSymbolId, edge.dstSymbolId, edge.confidence, edge.strategy]), [
        [target.symbolInstanceId, calleeHigh.symbolInstanceId, 0.95, "rule"],
        [target.symbolInstanceId, promoted.symbolInstanceId, 0.65, "rule"],
    ]);
    assert.equal(traversals.callees.availableCount, 2);
    assert.equal(traversals.callees.suppressedCount, 1);
    assert.equal(traversals.callees.suppressionNotes[0].symbolId, suppressedCallee.symbolInstanceId);
    assert.match(traversals.callees.suppressionNotes[0].detail ?? "", /low-confidence callee/);
});

test("prepared traversal prepares only the requested direction, identical to the both-direction result for that direction", async () => {
    const base = {
        rootPath: "/repo",
        publicationId: "publication-1",
        navigationRoot: "/repo/navigation",
        registryManifestIdentity: REGISTRY_HASH,
        registry,
        target,
    };
    const both = await prepareRelationshipTraversals({ ...base, gate: recordsGate() });
    assert(both);
    const explicitBoth = await prepareRelationshipTraversals({
        ...base, gate: recordsGate(), include: { callers: true, callees: true },
    });
    assert.deepEqual(explicitBoth, both);

    const callersOnly = await prepareRelationshipTraversals({
        ...base, gate: recordsGate(), include: { callers: true, callees: false },
    });
    assert(callersOnly);
    assert.deepEqual(callersOnly.callers, both.callers);
    assert.deepEqual(callersOnly.callees, EMPTY_DIRECTION);

    const calleesOnly = await prepareRelationshipTraversals({
        ...base, gate: recordsGate(), include: { callers: false, callees: true },
    });
    assert(calleesOnly);
    assert.deepEqual(calleesOnly.callees, both.callees);
    assert.deepEqual(calleesOnly.callers, EMPTY_DIRECTION);
});

test("prepared traversal actually traverses only the requested direction", async () => {
    async function run(include: { callers: boolean; callees: boolean }) {
        const counts = new Map<string, number>();
        const traversals = await prepareRelationshipTraversals({
            rootPath: "/repo",
            publicationId: "publication-1",
            navigationRoot: "/repo/navigation",
            registryManifestIdentity: REGISTRY_HASH,
            registry,
            target,
            gate: recordsGate(REGISTRY_HASH, countingRecords(counts)),
            include,
        });
        assert(traversals);
        return counts;
    }
    const assertRead = (counts: Map<string, number>, labels: string[]) => {
        for (const label of labels) assert.ok((counts.get(label) ?? 0) > 0, `expected traversal reads for ${label}`);
    };
    const assertUnread = (counts: Map<string, number>, labels: string[]) => {
        for (const label of labels) assert.equal(counts.get(label) ?? 0, 0, `expected no traversal reads for ${label}`);
    };

    const bothCounts = await run({ callers: true, callees: true });
    assertRead(bothCounts, CALLER_LABELS);
    assertRead(bothCounts, CALLEE_LABELS);

    const callersCounts = await run({ callers: true, callees: false });
    assertRead(callersCounts, CALLER_LABELS);
    assertUnread(callersCounts, CALLEE_LABELS);

    const calleesCounts = await run({ callers: false, callees: true });
    assertRead(calleesCounts, CALLEE_LABELS);
    assertUnread(calleesCounts, CALLER_LABELS);
});

test("prepared traversal with neither direction requested performs no traversal work", async () => {
    const counts = new Map<string, number>();
    const traversals = await prepareRelationshipTraversals({
        rootPath: "/repo",
        publicationId: "publication-1",
        navigationRoot: "/repo/navigation",
        registryManifestIdentity: REGISTRY_HASH,
        registry,
        target,
        gate: recordsGate(REGISTRY_HASH, countingRecords(counts)),
        include: { callers: false, callees: false },
    });
    assert.deepEqual(traversals, { callers: EMPTY_DIRECTION, callees: EMPTY_DIRECTION });
    for (const label of [...CALLER_LABELS, ...CALLEE_LABELS]) {
        assert.equal(counts.get(label) ?? 0, 0, `expected no traversal reads for ${label}`);
    }

    const mismatched = await prepareRelationshipTraversals({
        rootPath: "/repo",
        publicationId: "publication-1",
        navigationRoot: "/repo/navigation",
        registryManifestIdentity: REGISTRY_HASH,
        registry,
        target,
        gate: recordsGate("other-registry"),
        include: { callers: false, callees: false },
    });
    assert.equal(mismatched, undefined);
});

test("prepared traversal abstains when the gate manifest binds another registry", async () => {
    const traversals = await prepareRelationshipTraversals({
        rootPath: "/repo",
        publicationId: "publication-1",
        navigationRoot: "/repo/navigation",
        registryManifestIdentity: REGISTRY_HASH,
        registry,
        target,
        gate: recordsGate("other-registry"),
    });
    assert.equal(traversals, undefined);
});
