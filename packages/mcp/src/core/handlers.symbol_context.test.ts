import assert from "node:assert/strict";
import test from "node:test";
import type { PublicationLease, SymbolRecord, SymbolRegistry } from "@satori-code/core";
import { ToolHandlers } from "./handlers.js";
import type { PrepareSymbolContextSnapshotResult } from "./symbol-context-composer.js";

type SnapshotAdapterHost = {
    acquirePublicationLease(codebasePath: string): PublicationLease | undefined;
    isPublicationLeaseAdmitted(lease: PublicationLease): Promise<boolean>;
    context: {
        getPublicationSourceCheckpoint(lease: PublicationLease): { fileHashes: [string, string][] };
        getPublicationNavigationAddress(lease: PublicationLease): {
            publicationId: string;
            navigationRoot: string;
        } | undefined;
    };
    prepareNavigationRead(absolutePath: string): Promise<unknown>;
    loadPreparedNavigationSymbolsByFile(
        preparedRead: unknown,
        relativeFile: string,
    ): Promise<unknown>;
    loadPreparedNavigationCompatibility(
        preparedRead: unknown,
        manifestHash: string,
    ): Promise<unknown>;
    loadTraversalRelationships(
        preparedRead: unknown,
        manifestHash: string,
    ): Promise<unknown>;
};

type SnapshotAdapter = (this: SnapshotAdapterHost, input: {
    codebaseRoot: string;
    relativeFile: string;
    symbolId?: string;
    symbolLabel?: string;
    include?: { callers: boolean; callees: boolean };
}) => Promise<PrepareSymbolContextSnapshotResult>;

function fixtureSymbol(symbolInstanceId: string, file: string): SymbolRecord {
    return {
        symbolKey: `${symbolInstanceId}-key`,
        symbolInstanceId,
        language: "typescript",
        kind: "function",
        name: symbolInstanceId,
        qualifiedName: symbolInstanceId,
        label: `function ${symbolInstanceId}()`,
        file,
        span: { startLine: 1, endLine: 2 },
        parentQualifiedNamePath: [],
        fileHash: "0".repeat(64),
        extractorVersion: "fixture-extractor",
    };
}

const relationshipManifest = {
    schemaVersion: "relationship_manifest_v1",
    symbolRegistryManifestHash: "registry-manifest",
    relationshipVersion: "relationship-fixture-v1",
    builtAt: "2026-07-15T00:00:00.000Z",
    files: [],
};

const target = fixtureSymbol("target", "src/example.ts");
const caller = fixtureSymbol("caller", "src/caller.ts");
const callee = fixtureSymbol("callee", "src/callee.ts");
const fixtureSymbols = [target, caller, callee];
const fixtureRegistry = {
    symbols: fixtureSymbols,
    symbolsByInstanceId: new Map(fixtureSymbols.map((entry) => [entry.symbolInstanceId, entry])),
    symbolsByKey: new Map(fixtureSymbols.map((entry) => [entry.symbolKey, [entry]])),
    symbolsByFile: new Map([
        [target.file, [target]],
        [caller.file, [caller]],
        [callee.file, [callee]],
    ]),
    symbolsByLabel: new Map(fixtureSymbols.map((entry) => [entry.label, [entry]])),
    symbolsByQualifiedName: new Map(fixtureSymbols.map((entry) => [entry.qualifiedName, [entry]])),
} as unknown as SymbolRegistry;

const fixtureRecords = [
    {
        sourceInstanceId: "caller",
        targetInstanceId: "target",
        sourceKey: "caller-key",
        targetKey: "target-key",
        type: "CALLS",
        file: "src/caller.ts",
        span: { startLine: 12, endLine: 13 },
        confidence: "high",
    },
    {
        sourceInstanceId: "target",
        targetInstanceId: "callee",
        sourceKey: "target-key",
        targetKey: "callee-key",
        type: "CALLS",
        file: "src/example.ts",
        span: { startLine: 20, endLine: 20 },
        confidence: "low",
    },
    {
        sourceInstanceId: "target",
        targetInstanceId: "ignored",
        sourceKey: "target-key",
        targetKey: "ignored-key",
        type: "REFERENCES",
        file: "src/example.ts",
        span: { startLine: 30, endLine: 30 },
        confidence: "high",
    },
];

function recordsGateState(overrides?: {
    manifest?: typeof relationshipManifest;
    manifestHash?: string;
}) {
    return {
        status: "ok" as const,
        rootPath: "/repo",
        manifestHash: overrides?.manifestHash ?? "relationship-manifest",
        manifest: overrides?.manifest ?? relationshipManifest,
        records: fixtureRecords,
        warnings: [] as string[],
    };
}

function makeHost(options?: {
    gate?: () => Promise<unknown>;
    publishedHash?: string;
}) {
    const counts = { gate: 0, compatibility: 0 };
    let leaseAdmitted = true;
    const publicationId = "publication-1";
    const preparedRead = {
        state: "ready",
        root: { path: "/repo" },
        publication: { id: publicationId },
        navigationStatus: "valid",
    };
    const lease = {
        id: publicationId,
        publication: {},
        release: () => undefined,
    } as unknown as PublicationLease;
    const host: SnapshotAdapterHost = {
        acquirePublicationLease: (codebasePath) => {
            assert.equal(codebasePath, "/repo");
            return lease;
        },
        isPublicationLeaseAdmitted: async () => leaseAdmitted,
        context: {
            getPublicationSourceCheckpoint: () => ({
                fileHashes: [["src/example.ts", options?.publishedHash ?? "0".repeat(64)]],
            }),
            getPublicationNavigationAddress: () => ({
                publicationId,
                navigationRoot: "/state/publication-1/navigation",
            }),
        },
        prepareNavigationRead: async (absolutePath) => {
            assert.equal(absolutePath, "/repo");
            return preparedRead;
        },
        loadPreparedNavigationSymbolsByFile: async (read, relativeFile) => {
            assert.equal(read, preparedRead);
            assert.equal(relativeFile, "src/example.ts");
            return {
                status: "ok",
                manifestHash: "registry-manifest",
                registry: fixtureRegistry,
            };
        },
        // The full compatibility load must stay unused on every path below:
        // point traversal goes through the traversal gate instead.
        loadPreparedNavigationCompatibility: async () => {
            counts.compatibility += 1;
            throw new Error("full compatibility load must not be used for open_symbol");
        },
        loadTraversalRelationships: async (read, manifestHash) => {
            counts.gate += 1;
            assert.equal(read, preparedRead);
            assert.equal(manifestHash, "registry-manifest");
            return options?.gate ? options.gate() : recordsGateState();
        },
    };
    return {
        host,
        counts,
        setLeaseAdmitted: (value: boolean) => { leaseAdmitted = value; },
    };
}

const prepareSnapshot = (
    ToolHandlers.prototype as unknown as {
        prepareSymbolContextSnapshot: SnapshotAdapter;
    }
).prepareSymbolContextSnapshot;

test("symbol-context handler adapter binds prepared navigation and relationship manifests", async () => {
    const { host, counts, setLeaseAdmitted } = makeHost();

    const result = await prepareSnapshot.call(host, {
        codebaseRoot: "/repo",
        relativeFile: "src/example.ts",
        symbolId: "target",
    });

    assert.equal(result.status, "ready");
    if (result.status !== "ready") return;
    assert.equal(result.snapshot.registry, fixtureRegistry);
    assert.equal(result.snapshot.registryManifestIdentity, "registry-manifest");
    assert.equal(result.snapshot.relationships.status, "available");
    if (result.snapshot.relationships.status !== "available") return;
    assert.equal(result.snapshot.relationships.callers.edges.length, 1);
    assert.equal(result.snapshot.relationships.callees.edges.length, 0);
    assert.deepEqual(result.snapshot.relationships.callers.edges[0], {
        srcSymbolId: "caller",
        dstSymbolId: "target",
        kind: "call",
        site: { file: "src/caller.ts", startLine: 12, endLine: 13 },
        confidence: 0.95,
        strategy: "heuristic",
    });
    assert.equal(result.snapshot.relationships.callees.suppressedCount, 1);
    assert.match(
        result.snapshot.relationships.callees.suppressionNotes[0]?.detail || "",
        /low-confidence callee candidate/,
    );
    assert.equal(
        result.snapshot.relationships.manifestIdentity,
        "relationship-manifest",
    );
    assert.equal(counts.gate, 1);
    assert.equal(counts.compatibility, 0);
    assert.equal(await result.snapshot.validateAuthority(), true);

    setLeaseAdmitted(false);
    assert.equal(await result.snapshot.validateAuthority(), false);
});

test("symbol-context handler loads relationships when callers and callees are requested", async () => {
    const { host, counts } = makeHost();

    const result = await prepareSnapshot.call(host, {
        codebaseRoot: "/repo",
        relativeFile: "src/example.ts",
        symbolId: "target",
        include: { callers: true, callees: true },
    });

    assert.equal(result.status, "ready");
    if (result.status !== "ready") return;
    assert.equal(result.snapshot.relationships.status, "available");
    assert.equal(counts.gate, 1);
    assert.equal(counts.compatibility, 0);
});

const EMPTY_DIRECTION = {
    edges: [],
    availableCount: 0,
    suppressedCount: 0,
    suppressionNotes: [],
};

test("symbol-context handler prepares only callers for a callers-only request", async () => {
    const { host, counts } = makeHost();

    const result = await prepareSnapshot.call(host, {
        codebaseRoot: "/repo",
        relativeFile: "src/example.ts",
        symbolId: "target",
        include: { callers: true, callees: false },
    });

    assert.equal(result.status, "ready");
    if (result.status !== "ready") return;
    assert.equal(result.snapshot.relationships.status, "available");
    if (result.snapshot.relationships.status !== "available") return;
    assert.equal(result.snapshot.relationships.callers.edges.length, 1);
    assert.deepEqual(result.snapshot.relationships.callers.edges[0], {
        srcSymbolId: "caller",
        dstSymbolId: "target",
        kind: "call",
        site: { file: "src/caller.ts", startLine: 12, endLine: 13 },
        confidence: 0.95,
        strategy: "heuristic",
    });
    assert.equal(result.snapshot.relationships.callers.availableCount, 1);
    assert.equal(result.snapshot.relationships.callers.suppressedCount, 0);
    assert.deepEqual(result.snapshot.relationships.callees, EMPTY_DIRECTION);
    assert.equal(counts.gate, 1);
    assert.equal(counts.compatibility, 0);
});

test("symbol-context handler prepares only callees for a callees-only request", async () => {
    const { host, counts } = makeHost();

    const result = await prepareSnapshot.call(host, {
        codebaseRoot: "/repo",
        relativeFile: "src/example.ts",
        symbolId: "target",
        include: { callers: false, callees: true },
    });

    assert.equal(result.status, "ready");
    if (result.status !== "ready") return;
    assert.equal(result.snapshot.relationships.status, "available");
    if (result.snapshot.relationships.status !== "available") return;
    assert.deepEqual(result.snapshot.relationships.callers, EMPTY_DIRECTION);
    assert.equal(result.snapshot.relationships.callees.edges.length, 0);
    assert.equal(result.snapshot.relationships.callees.availableCount, 0);
    assert.equal(result.snapshot.relationships.callees.suppressedCount, 1);
    assert.match(
        result.snapshot.relationships.callees.suppressionNotes[0]?.detail || "",
        /low-confidence callee candidate/,
    );
    assert.equal(counts.gate, 1);
    assert.equal(counts.compatibility, 0);
});

test("definition/source-only symbol context performs no relationship work", async () => {
    const { host, counts } = makeHost({
        gate: async () => { throw new Error("relationship gate must not run"); },
    });

    const result = await prepareSnapshot.call(host, {
        codebaseRoot: "/repo",
        relativeFile: "src/example.ts",
        symbolId: "target",
        include: { callers: false, callees: false },
    });

    assert.equal(result.status, "ready");
    if (result.status !== "ready") return;
    assert.equal(result.snapshot.registry, fixtureRegistry);
    assert.equal(result.snapshot.registryManifestIdentity, "registry-manifest");
    assert.deepEqual(result.snapshot.relationships, {
        status: "unavailable",
        authority: "unavailable",
        reason: "relationship_not_requested",
    });
    assert.equal(counts.gate, 0);
    assert.equal(counts.compatibility, 0);
});

test("symbol-context handler preserves navigation failure reasons from the traversal gate", async () => {
    const { host, counts } = makeHost({
        gate: async () => ({
            status: "missing",
            rootPath: "/repo",
            reason: "relationship manifest is missing",
        }),
    });

    const result = await prepareSnapshot.call(host, {
        codebaseRoot: "/repo",
        relativeFile: "src/example.ts",
        symbolId: "target",
        include: { callers: true, callees: true },
    });

    assert.equal(result.status, "ready");
    if (result.status !== "ready") return;
    assert.deepEqual(result.snapshot.relationships, {
        status: "unavailable",
        authority: "unavailable",
        reason: "relationship_navigation_missing",
    });
    assert.equal(counts.gate, 1);
    assert.equal(counts.compatibility, 0);
});

test("symbol-context handler preserves incompatible navigation reasons from the traversal gate", async () => {
    const { host, counts } = makeHost({
        gate: async () => ({
            status: "incompatible",
            rootPath: "/repo",
            reason: "relationship shard checksum mismatch for 'src/example.ts'",
        }),
    });

    const result = await prepareSnapshot.call(host, {
        codebaseRoot: "/repo",
        relativeFile: "src/example.ts",
        symbolId: "target",
        include: { callers: true, callees: true },
    });

    assert.equal(result.status, "ready");
    if (result.status !== "ready") return;
    assert.deepEqual(result.snapshot.relationships, {
        status: "unavailable",
        authority: "unavailable",
        reason: "relationship_navigation_incompatible",
    });
    assert.equal(counts.gate, 1);
    assert.equal(counts.compatibility, 0);
});

test("symbol-context handler reports traversal unavailable on relationship manifest mismatch", async () => {
    const { host, counts } = makeHost({
        gate: async () => recordsGateState({
            manifest: { ...relationshipManifest, symbolRegistryManifestHash: "other-registry" },
        }),
    });

    const result = await prepareSnapshot.call(host, {
        codebaseRoot: "/repo",
        relativeFile: "src/example.ts",
        symbolId: "target",
        include: { callers: true, callees: true },
    });

    assert.equal(result.status, "ready");
    if (result.status !== "ready") return;
    assert.deepEqual(result.snapshot.relationships, {
        status: "unavailable",
        authority: "unavailable",
        reason: "relationship_traversal_unavailable",
    });
    assert.equal(counts.gate, 1);
    assert.equal(counts.compatibility, 0);
});

test("symbol-context handler gates without traversing when no exact symbol matches", async () => {
    const { host, counts } = makeHost();

    const result = await prepareSnapshot.call(host, {
        codebaseRoot: "/repo",
        relativeFile: "src/example.ts",
        symbolId: "missing-target",
        include: { callers: true, callees: true },
    });

    assert.equal(result.status, "ready");
    if (result.status !== "ready") return;
    assert.deepEqual(result.snapshot.relationships, {
        status: "unavailable",
        authority: "unavailable",
        reason: "relationship_traversal_unavailable",
    });
    assert.equal(counts.gate, 1);
    assert.equal(counts.compatibility, 0);
});

test("symbol-context handler refuses unpublished source before any relationship work", async () => {
    const { host, counts } = makeHost({ publishedHash: "f".repeat(64) });

    const result = await prepareSnapshot.call(host, {
        codebaseRoot: "/repo",
        relativeFile: "src/example.ts",
        symbolId: "target",
        include: { callers: true, callees: true },
    });

    assert.deepEqual(result, { status: "unavailable", reason: "prepared_source_not_published" });
    assert.equal(counts.gate, 0);
    assert.equal(counts.compatibility, 0);
});
