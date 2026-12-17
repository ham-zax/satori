import { NAVIGATION_SHARD_ENCODING } from "@satori-code/core/runtime-contract";
import test, { type TestContext } from "node:test";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import chokidar from "chokidar";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CapabilityResolver } from "../core/capabilities.js";
import { SearchContinuationCoordinator } from "../core/handlers.js";
import type { SearchRequestCoordinator } from "../core/search-request-coordinator.js";
import { SyncManager } from "../core/sync.js";
import {
    buildRuntimeIndexFingerprint,
    ContextMcpConfig,
    resolveVectorStoreConfig,
    summarizeIndexFingerprint,
} from "../config.js";
import type { ToolContext } from "../tools/types.js";
import type {
    SourceObservationDriver,
    SourceObservationSnapshot,
} from "../core/source-observation-driver.js";
import { WorkspaceAuthorizationError } from "../core/session-workspace-policy.js";
import {
    UNBOUND_WORKSPACE_POLICY,
    createLocalOnlyContext,
    ProviderRuntime,
    resolveConfiguredEmbeddingDimension,
    startProviderSyncLifecycle,
} from "./provider-runtime.js";
import {
    Context,
    Embedding,
    EMBEDDING_PROJECTION_VERSION,
    LANGUAGE_PARSER_VERSION,
    LEXICAL_PROJECTION_VERSION,
    RELATIONSHIP_BUILDER_VERSION,
    SYMBOL_EXTRACTOR_VERSION,
    type Reranker,
    type VectorDatabase,
} from "@satori-code/core";

function baseConfig(overrides: Partial<ContextMcpConfig> = {}): ContextMcpConfig {
    return {
        name: "test",
        version: "1.0.0",
        stateRoot: path.join(os.tmpdir(), "satori-test-state-root"),
        executionProfile: "offline",
        networkPolicy: { kind: "local-only" },
        vectorStoreProvider: "Native",
        encoderProvider: "Potion",
        encoderModel: "minishlab/potion-code-16M-v2@e9d2a44ca6a05ac6685f3b23709ea57eb7352d5b",
        encoderOutputDimension: 256,
        readFileMaxLines: 1000,
        watchSyncEnabled: false,
        ...overrides,
    };
}

function createRuntime(
    config: ContextMcpConfig,
    searchContinuationCoordinator?: SearchContinuationCoordinator,
): ProviderRuntime {
    const runtimeFingerprint = buildRuntimeIndexFingerprint(config, resolveConfiguredEmbeddingDimension(config));
    return new ProviderRuntime({
        config,
        runtimeFingerprint,
        capabilities: new CapabilityResolver(config),
        readFileMaxLines: 1000,
        watchSyncEnabled: false,
        searchContinuationCoordinator,
    });
}

function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => { resolve = done; });
    return { promise, resolve };
}

class StartupTestEmbedding extends Embedding {
    protected maxTokens = 1;
    async detectDimension() { return this.getDimension(); }
    async embedQuery(): Promise<never> { throw new Error("unexpected embedding I/O"); }
    async embedDocuments(): Promise<never> { throw new Error("unexpected embedding I/O"); }
    getDimension() { return 256; }
    getProvider() { return "Potion"; }
    getIdentity() { return this.buildIdentity("minishlab/potion-code-16M-v2@e9d2a44ca6a05ac6685f3b23709ea57eb7352d5b"); }
}

function startupFixture(t: TestContext, injectCoordinator = true) {
    const config = baseConfig({
        potionHelperPath: process.execPath,
        potionModelPath: os.tmpdir(),
        vectorDbPath: "/tmp/satori-native",
    });
    const coordinator = new SearchContinuationCoordinator();
    const runtime = new ProviderRuntime({
        config,
        runtimeFingerprint: buildRuntimeIndexFingerprint(config, 256),
        capabilities: new CapabilityResolver(config),
        readFileMaxLines: 1000,
        watchSyncEnabled: true,
        startSyncLifecycle: true,
        ...(injectCoordinator ? { searchContinuationCoordinator: coordinator } : {}),
    });
    const internals = runtime as unknown as {
        createEmbeddingProvider(): Promise<Embedding>;
        createVectorBackend(): Promise<VectorDatabase>;
        createReranker(): Reranker | null;
        activeContexts: ToolContext[];
        activeEmbeddings: Set<Embedding>;
        activeRerankers: Set<Reranker>;
    };
    const events: string[] = [];
    const startupError = new Error("watcher startup failed");
    const state = {
        failStartup: true,
        failReranker: false,
        failContext: false,
        cleanupFailure: "",
        drain: async () => {},
        dispose: async () => {},
    };
    const cleanup = (name: string) => {
        events.push(name);
        if (state.cleanupFailure === name) throw new Error(`${name} cleanup failed`);
    };
    t.mock.method(internals, "createEmbeddingProvider", async () => {
        const embedding = new StartupTestEmbedding();
        t.mock.method(embedding, "close", async () => { cleanup("embedding"); });
        return embedding;
    });
    t.mock.method(internals, "createVectorBackend", async () => ({
        getBackendInfo: () => {
            if (state.failContext) throw startupError;
            return undefined;
        },
        close: () => { cleanup("backend"); },
    } as unknown as VectorDatabase));
    t.mock.method(internals, "createReranker", () => {
        if (state.failReranker) throw startupError;
        return {
            getIdentity: () => ({ provider: "test", model: "test", profile: "test" }),
            rerank: async () => [],
            close: async () => { cleanup("reranker"); },
        };
    });
    const background = t.mock.method(SyncManager.prototype, "startBackgroundSync", () => {});
    t.mock.method(SyncManager.prototype, "stopBackgroundSync", () => {});
    const startWatch = t.mock.method(SyncManager.prototype, "startWatcherMode", async () => {
        if (state.failStartup) throw startupError;
    });
    const stopWatch = t.mock.method(SyncManager.prototype, "stopWatcherMode", async () => {});
    const drainWatch = t.mock.method(SyncManager.prototype, "stopAndDrainLifecycle", async () => {
        events.push("drain_start");
        await state.drain();
        cleanup("drain_end");
    });
    const dispose = Context.prototype.dispose;
    t.mock.method(Context.prototype, "dispose", async function (this: Context) {
        await state.dispose();
        await dispose.call(this);
        cleanup("context");
    });
    const unregister = coordinator.unregisterOwner;
    t.mock.method(coordinator, "unregisterOwner", (owner: SearchRequestCoordinator) => {
        unregister.call(coordinator, owner);
        cleanup("owner");
    });
    const owners = (coordinator as unknown as { owners: Map<string, unknown> }).owners;
    const assertUnowned = () => {
        assert.equal(owners.size, 0);
        assert.equal(internals.activeContexts.length, 0);
        assert.equal(internals.activeEmbeddings.size, 0);
        assert.equal(internals.activeRerankers.size, 0);
    };
    return { runtime, events, state, startupError, owners, assertUnowned, startWatch, stopWatch, drainWatch, background };
}

test("sync-only runtime reuses its context without search or reranker ownership", async (t) => {
    const fixture = startupFixture(t);
    fixture.state.failStartup = false;
    fixture.state.failReranker = true;
    const [first, second] = await Promise.all([
        fixture.runtime.requireSyncContext(),
        fixture.runtime.requireSyncContext(),
    ]);
    assert.equal(first, second);
    assert.ok("syncManager" in first);
    assert.deepEqual(Object.keys(first).sort(), ["context", "syncManager"]);
    assert.equal(fixture.owners.size, 0);
    await fixture.runtime.shutdown();
    assert.deepEqual(fixture.events.slice(0, 2), ["drain_start", "drain_end"]);
    assert.deepEqual(fixture.events.slice(2).sort(), ["backend", "context", "embedding"]);
    fixture.assertUnowned();
    const afterShutdown = [...fixture.events];
    await fixture.runtime.shutdown();
    assert.deepEqual(fixture.events, afterShutdown);
});

test("sync-only bootstrap failure drains acquired resources before rejecting and retrying", async (t) => {
    const fixture = startupFixture(t);
    const draining = deferred();
    const releaseDrain = deferred();
    fixture.state.drain = async () => { draining.resolve(); await releaseDrain.promise; };
    let settled = false;
    const outcome = fixture.runtime.requireSyncContext().then(
        () => { settled = true; return undefined; },
        (error: unknown) => { settled = true; return error; },
    );
    try {
        assert.equal(await Promise.race([
            draining.promise.then(() => "draining"),
            outcome.then(() => "settled"),
        ]), "draining");
        assert.equal(settled, false);
        assert.equal(fixture.owners.size, 0);
        assert.deepEqual(fixture.events, ["drain_start"]);
    } finally {
        releaseDrain.resolve();
        await outcome;
    }
    assert.equal(await outcome, fixture.startupError);
    assert.deepEqual(fixture.events, ["drain_start", "drain_end", "backend", "context", "embedding"]);
    fixture.assertUnowned();
    fixture.state.failStartup = false;
    fixture.events.splice(0);
    const retried = await fixture.runtime.requireSyncContext();
    assert.ok("syncManager" in retried);
    await fixture.runtime.shutdown();
    fixture.assertUnowned();
    assert.deepEqual(fixture.events.slice(0, 2), ["drain_start", "drain_end"]);
    assert.deepEqual(fixture.events.slice(2).sort(), ["backend", "context", "embedding"]);
});

test("shutdown waits for sync-only bootstrap and its acquired resource cleanup", async (t) => {
    const fixture = startupFixture(t);
    fixture.state.failStartup = false;
    const started = deferred();
    const release = deferred();
    const internals = fixture.runtime as unknown as { createEmbeddingProvider(): Promise<Embedding> };
    const createEmbedding = internals.createEmbeddingProvider.bind(internals);
    t.mock.method(internals, "createEmbeddingProvider", async () => {
        started.resolve();
        await release.promise;
        return createEmbedding();
    });
    const context = fixture.runtime.requireSyncContext();
    const rejected = assert.rejects(context, /shut down during bootstrap/);
    await started.promise;
    let closed = false;
    const closing = fixture.runtime.shutdown().then(() => { closed = true; });
    await Promise.resolve();
    assert.equal(closed, false);
    release.resolve();
    await Promise.all([closing, rejected]);
    assert.deepEqual(fixture.events, ["embedding"]);
    fixture.assertUnowned();
    await assert.rejects(fixture.runtime.requireSyncContext(), /shutting down/);
});

test("sync-only context preserves provider and artifact validation", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "satori-sync-validation-"));
    try {
        for (const config of [
            baseConfig(),
            baseConfig({
                potionHelperPath: process.execPath,
                potionModelPath: os.tmpdir(),
                vectorDbPath: "/tmp/satori-native",
                rerankerProvider: "lateon",
                lateOnModelPath: path.join(root, "missing-lateon"),
            }),
        ]) {
            const runtime = createRuntime(config);
            const expected = await runtime.requireToolContext("embedding_vector");
            assert.ok("code" in expected);
            assert.deepEqual(await runtime.requireSyncContext(), expected);
            await runtime.shutdown();
        }
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("sync-only startup leaves default search ownership lazy while full contexts retain it", async (t) => {
    const fixture = startupFixture(t, false);
    fixture.state.failStartup = false;
    const internals = fixture.runtime as unknown as { searchContinuationCoordinator?: SearchContinuationCoordinator };
    assert.equal(internals.searchContinuationCoordinator, undefined);
    const sync = await fixture.runtime.requireSyncContext();
    assert.ok("syncManager" in sync);
    assert.equal(internals.searchContinuationCoordinator, undefined);
    const full = await fixture.runtime.requireToolContext("embedding_vector");
    assert.ok("toolHandlers" in full);
    assert.equal(await fixture.runtime.requireToolContext("embedding_vector"), full);
    const coordinator = internals.searchContinuationCoordinator;
    assert.ok(coordinator);
    const owners = (coordinator as unknown as { owners: Map<string, unknown> }).owners;
    assert.equal(owners.size, 1);
    await fixture.runtime.shutdown();
    assert.equal(owners.size, 0);
    fixture.assertUnowned();
});

test("watcher readiness and edits keep sync workers dormant until a mutation starts", { skip: process.platform !== "linux" }, async (t) => {
    const startWatcherMode = SyncManager.prototype.startWatcherMode;
    const stopWatcherMode = SyncManager.prototype.stopWatcherMode;
    const { runtime, state, startWatch } = startupFixture(t);
    state.failStartup = false;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "satori-watch-no-standby-"));
    const publication = { publicationId: "publication-1", publication: { canonicalRoot: root } };
    const watcher = new EventEmitter() as EventEmitter & { close(): Promise<void> };
    watcher.close = async () => {};
    t.mock.method(Context.prototype, "listCurrentPublications", () => [publication] as never);
    t.mock.method(Context.prototype, "getCurrentPublication", () => publication as never);
    t.mock.method(Context.prototype, "getActiveIgnorePatterns", () => []);
    t.mock.method(chokidar, "watch", () => watcher as never);
    startWatch.mock.mockImplementation(startWatcherMode);
    let forks = 0;
    const fork = t.mock.method(childProcess, "fork", () => {
        forks += 1;
        throw new Error("watch observation must not start a sync process");
    });
    syncBuiltinESMExports();
    let toolContext: ToolContext | undefined;
    try {
        const readyContext = await runtime.requireToolContext("embedding_vector");
        if ("code" in readyContext) throw new Error(readyContext.message);
        toolContext = readyContext;
        watcher.emit("ready");
        watcher.emit("change", path.join(root, "changed.ts"));
        watcher.emit("add", path.join(root, "added.ts"));
        assert.equal(forks, 0, "only an admitted mutation may allocate a supervised worker");
        const observation = readyContext.syncManager.getWatcherObservation(root);
        assert.equal(observation?.coverage, "ready");
        assert.ok(observation && observation.observedEventEpoch > 0, "edits still invalidate freshness");
    } finally {
        if (toolContext) await stopWatcherMode.call(toolContext.syncManager);
        await runtime.shutdown();
        fork.mock.restore();
        syncBuiltinESMExports();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("failed provider startup waits for active work to drain and all cleanup before rejecting", async (t) => {
    const fixture = startupFixture(t);
    const { runtime, events, state, startupError, owners } = fixture;
    const drainStarted = deferred();
    const drainGate = deferred();
    const disposalStarted = deferred();
    const disposalGate = deferred();
    state.drain = async () => { drainStarted.resolve(); await drainGate.promise; };
    state.dispose = async () => { disposalStarted.resolve(); await disposalGate.promise; };
    // A synchronous cleanup failure must neither skip later cleanup nor mask startup.
    state.cleanupFailure = "backend";
    let settled = false;
    const outcome = runtime.requireToolContext("embedding_vector").then(
        () => { settled = true; return undefined; },
        (error: unknown) => { settled = true; return error; },
    );
    try {
        assert.equal(await Promise.race([
            drainStarted.promise.then(() => "draining"),
            outcome.then(() => "settled"),
        ]), "draining");
        assert.equal(settled, false);
        assert.equal(owners.size, 1);
        assert.deepEqual(events, ["drain_start"]);
        drainGate.resolve();
        await disposalStarted.promise;
        assert.equal(settled, false);
        assert.deepEqual(events, ["drain_start", "drain_end", "owner", "backend"]);
    } finally {
        drainGate.resolve();
        disposalGate.resolve();
        await outcome;
    }
    assert.equal(await outcome, startupError);
    assert.deepEqual(events, ["drain_start", "drain_end", "owner", "backend", "context", "reranker", "embedding"]);
    fixture.assertUnowned();
    await runtime.shutdown();
    assert.equal(events.length, 7);
});

test("failed provider startup retries without retained owners or double cleanup", async (t) => {
    const fixture = startupFixture(t);
    const { runtime, events, state, startupError, owners } = fixture;
    const failureCleanup = ["drain_start", "drain_end", "owner", "backend", "context", "reranker", "embedding"];
    for (let attempt = 0; attempt < 2; attempt += 1) {
        await assert.rejects(runtime.requireToolContext("embedding_vector"), (error) => error === startupError);
        fixture.assertUnowned();
        assert.deepEqual(events.splice(0), failureCleanup);
    }
    state.failStartup = false;
    const result = await runtime.requireToolContext("embedding_vector");
    assert.ok("toolHandlers" in result);
    assert.equal(owners.size, 1);
    assert.deepEqual(events, []);
    await runtime.shutdown();
    assert.equal(owners.size, 0);
    for (const action of failureCleanup) assert.equal(events.filter((event) => event === action).length, 1, action);
    const afterShutdown = [...events];
    await runtime.shutdown();
    assert.deepEqual(events, afterShutdown);
});

test("startup unwind continues after rejected cleanup actions and preserves the original error", async (t) => {
    for (const action of ["drain_end", "owner", "context", "reranker", "embedding"]) {
        await t.test(action, async (t) => {
            const fixture = startupFixture(t);
            fixture.state.cleanupFailure = action;
            await assert.rejects(fixture.runtime.requireToolContext("embedding_vector"), (error) => error === fixture.startupError);
            assert.deepEqual(fixture.events, ["drain_start", "drain_end", "owner", "backend", "context", "reranker", "embedding"]);
            fixture.assertUnowned();
        });
    }
});

test("earlier provider construction failures unwind only successfully acquired resources", async (t) => {
    for (const phase of ["context", "reranker"]) {
        await t.test(phase, async (t) => {
            const fixture = startupFixture(t);
            fixture.state.failContext = phase === "context";
            fixture.state.failReranker = phase === "reranker";
            await assert.rejects(fixture.runtime.requireToolContext("embedding_vector"), (error) => error === fixture.startupError);
            assert.deepEqual(fixture.events, phase === "context"
                ? ["backend", "embedding"]
                : ["drain_start", "drain_end", "backend", "context", "embedding"]);
            fixture.assertUnowned();
        });
    }
});

test("embedding/vector operations require Potion paths, SATORI_VECTOR_PATH, and explicit reranker requirements", () => {
    const cases: Array<{ config: ContextMcpConfig; expected: string[] }> = [
        { config: baseConfig(), expected: ["POTION_HELPER_PATH", "POTION_MODEL_PATH", "SATORI_VECTOR_PATH"] },
        { config: baseConfig({ potionHelperPath: "/tmp/satori-potion", potionModelPath: "/tmp/satori-model" }), expected: ["SATORI_VECTOR_PATH"] },
        { config: baseConfig({ potionHelperPath: "/tmp/satori-potion", potionModelPath: "/tmp/satori-model", vectorDbPath: "/tmp/satori-native", rerankerProvider: "lateon" }), expected: ["SATORI_LATEON_MODEL_PATH"] },
        { config: baseConfig({ potionHelperPath: "/tmp/satori-potion", potionModelPath: "/tmp/satori-model", vectorDbPath: "/tmp/satori-native", rerankerProvider: "voyage" }), expected: ["VOYAGEAI_API_KEY"] },
    ];

    for (const item of cases) {
        const issue = createRuntime(item.config).validate("embedding_vector");
        assert.deepEqual(issue?.missingEnv, item.expected);
    }
});

test("a configured runtime file that does not exist is reported as setup before any runtime starts", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "satori-missing-artifacts-"));
    try {
        const helper = path.join(root, "satori-potion");
        fs.writeFileSync(helper, "");
        const runtime = createRuntime(baseConfig({
            vectorStoreProvider: "Native",
            vectorDbPath: path.join(root, "native"),
            encoderProvider: "Potion",
            encoderModel: "pinned-potion",
            encoderOutputDimension: 256,
            potionHelperPath: helper,
            potionModelPath: path.join(root, "missing-model"),
        }));
        const issue = await runtime.requireToolContext("embedding_vector");
        assert.ok("ok" in issue && issue.ok === false);
        assert.deepEqual(issue.missingEnv, ["POTION_MODEL_PATH"]);
        assert.match(issue.message, /runtime files are missing: POTION_MODEL_PATH=/);
        assert.match(issue.hints.setup.nextSteps.join("\n"), /install/);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("runtime fingerprint seals analysis and projection versions", () => {
    const fingerprint = buildRuntimeIndexFingerprint(baseConfig(), 1024);
    assert.equal(fingerprint.parserVersion, LANGUAGE_PARSER_VERSION);
    assert.equal(fingerprint.extractorVersion, SYMBOL_EXTRACTOR_VERSION);
    assert.equal(fingerprint.relationshipVersion, RELATIONSHIP_BUILDER_VERSION);
    assert.equal(fingerprint.embeddingProjectionVersion, EMBEDDING_PROJECTION_VERSION);
    assert.equal(fingerprint.lexicalProjectionVersion, LEXICAL_PROJECTION_VERSION);
});

test("runtime fingerprint invalidates indexes built before Flow and callback extraction", () => {
    const current = buildRuntimeIndexFingerprint(baseConfig(), 1024);
    const previous = { ...current, extractorVersion: `language-analysis-v17+${LANGUAGE_PARSER_VERSION}` };
    assert.notEqual(summarizeIndexFingerprint(current), summarizeIndexFingerprint(previous));
});

test("vector-store configuration defaults to Native and rejects retired Milvus and LanceDB", () => {
    assert.deepEqual(resolveVectorStoreConfig({ homeDir: "/home/test" }), {
        vectorStoreProvider: "Native",
        vectorDbPath: path.resolve("/home/test/.satori/vector/native"),
    });
    assert.deepEqual(resolveVectorStoreConfig({ homeDir: "/home/test", stateRoot: "/tmp/satori-state" }), {
        vectorStoreProvider: "Native",
        vectorDbPath: path.resolve("/tmp/satori-state/vector/native"),
    });
    assert.throws(() => resolveVectorStoreConfig({
        provider: "Milvus",
        homeDir: "/home/test",
    }), /VECTOR_STORE_PROVIDER='Milvus' is no longer supported/);
    assert.throws(() => resolveVectorStoreConfig({
        provider: "LanceDB",
        homeDir: "/home/test",
    }), /VECTOR_STORE_PROVIDER='LanceDB' is no longer supported/);
    assert.deepEqual(resolveVectorStoreConfig({
        provider: "Native",
        homeDir: "/home/test",
    }), {
        vectorStoreProvider: "Native",
        vectorDbPath: path.resolve("/home/test/.satori/vector/native"),
    });
    assert.throws(() => resolveVectorStoreConfig({
        provider: "Native",
        vectorDbPath: "relative/database",
        homeDir: "/home/test",
    }), /must be absolute/);
    assert.throws(() => resolveVectorStoreConfig({
        provider: "Unknown",
        homeDir: "/home/test",
    }), /Invalid VECTOR_STORE_PROVIDER/);
});

test("Native runtime selection seals backend identity", async (t) => {
    const databasePath = fs.mkdtempSync(path.join(os.tmpdir(), "satori-provider-native-"));
    t.after(() => fs.rmSync(databasePath, { recursive: true, force: true }));
    const config = baseConfig({
        vectorStoreProvider: "Native",
        vectorDbPath: databasePath,
        embeddingArtifactDigest: "a".repeat(64),
    });
    const fingerprint = buildRuntimeIndexFingerprint(config, 1024);
    assert.equal(fingerprint.vectorStoreProvider, "Native");

    const searchContinuationCoordinator = new SearchContinuationCoordinator();
    const runtime = createRuntime(config, searchContinuationCoordinator);
    assert.equal(runtime.validate("vector_only"), null);
    const toolContext = await runtime.requireToolContext("vector_only");
    assert.equal("ok" in toolContext, false);
    if ("ok" in toolContext) return;

    const vectorStore = toolContext.context.getVectorStore();
    assert.deepEqual(vectorStore.getBackendInfo?.(), {
        provider: "native",
        transport: "embedded",
        address: databasePath,
        lexicalMatchModes: ["all_terms", "any_terms"],
        defaultLexicalMatchMode: "all_terms",
    });
    await vectorStore.createCollection("runtime_probe", 2);
    assert.deepEqual(await vectorStore.listCollections(), ["runtime_probe"]);

    const embeddingIdentity = toolContext.context.getEmbeddingEngine().getIdentity();
    assert.equal(embeddingIdentity.artifactDigest, "a".repeat(64));

    const stored = searchContinuationCoordinator.store(
        (
            toolContext.toolHandlers as unknown as {
                searchRequestCoordinator: SearchRequestCoordinator;
            }
        ).searchRequestCoordinator,
        {
        value: {} as never,
        nextOffset: 0,
        reservedReplayBytes: 0,
        nowMs: 0,
    });
    assert.equal(stored.status, "stored");
    if (stored.status !== "stored") throw new Error("Expected stored result set.");
    assert.equal(searchContinuationCoordinator.lookup(stored.handle, 1).status, "hit");

    await runtime.shutdown();
    assert.equal(
        searchContinuationCoordinator.lookup(stored.handle, 1).status,
        "not_found",
    );
    await assert.rejects(vectorStore.listCollections(), /closed/);
});

test("raw provider contexts carry the deny-all workspace policy", async (t) => {
    const databasePath = fs.mkdtempSync(path.join(os.tmpdir(), "satori-provider-unbound-"));
    t.after(() => fs.rmSync(databasePath, { recursive: true, force: true }));
    const config = baseConfig({
        vectorStoreProvider: "Native",
        vectorDbPath: databasePath,
        embeddingArtifactDigest: "a".repeat(64),
    });
    const runtime = createRuntime(config);
    t.after(() => runtime.shutdown());
    const toolContext = await runtime.requireToolContext("vector_only");
    if ("code" in toolContext) {
        throw new Error("expected a raw provider context");
    }
    // The raw host-wide context is never bound to an MCP session: every
    // authorization attempt fails closed with WORKSPACE_POLICY_NOT_BOUND
    // instead of inheriting process.cwd() or any session's roots.
    assert.equal(toolContext.workspacePolicy, UNBOUND_WORKSPACE_POLICY);
    assert.throws(
        () => toolContext.workspacePolicy.authorizePath("/etc/passwd"),
        (error: unknown) => error instanceof WorkspaceAuthorizationError
            && error.code === "WORKSPACE_POLICY_NOT_BOUND",
    );
    assert.throws(
        () => toolContext.workspacePolicy.authorizeRoot("/"),
        (error: unknown) => error instanceof WorkspaceAuthorizationError
            && error.code === "WORKSPACE_POLICY_NOT_BOUND",
    );
});

test("local-only context derives the Native provider's Publication format", async (t) => {
    const databasePath = fs.mkdtempSync(path.join(os.tmpdir(), "satori-local-format-"));
    t.after(() => fs.rmSync(databasePath, { recursive: true, force: true }));
    const config = baseConfig({
        vectorStoreProvider: "Native",
        vectorDbPath: databasePath,
        embeddingArtifactDigest: "a".repeat(64),
    });
    const runtime = createRuntime(config);
    t.after(() => runtime.shutdown());
    const toolContext = await runtime.requireToolContext("vector_only");
    if ("code" in toolContext) {
        throw new Error("expected a provider context");
    }
    // Navigation reads validate Publications on the local-only context; a
    // format mismatch there schedules a reindex that can never converge.
    const formatOf = (context: unknown) => (
        context as { buildPublicationFormat(): unknown }
    ).buildPublicationFormat();
    assert.deepEqual(formatOf(createLocalOnlyContext(config)), formatOf(toolContext.context));
});

test("vector-only context preserves the configured embedding identity", () => {
    const config = baseConfig({
        encoderProvider: "Potion",
        encoderModel: "minishlab/potion-code-16M-v2@e9d2a44ca6a05ac6685f3b23709ea57eb7352d5b",
        embeddingArtifactDigest: "b".repeat(64),
    });
    const context = createLocalOnlyContext(config);
    const identity = context.getEmbeddingEngine().getIdentity();

    assert.equal(identity.model, "minishlab/potion-code-16M-v2@e9d2a44ca6a05ac6685f3b23709ea57eb7352d5b");
    assert.equal(identity.artifactDigest, "b".repeat(64));
});

test("clear only requires SATORI_VECTOR_PATH, not Potion paths", () => {
    const issue = createRuntime(baseConfig({
        vectorDbPath: "/tmp/satori-native",
    })).validate("vector_only");

    assert.equal(issue, null);
});

test("vector-only operations reuse an existing embedding-capable context", async () => {
    const runtime = createRuntime(baseConfig({
        potionHelperPath: process.execPath,
        potionModelPath: os.tmpdir(),
        vectorDbPath: "/tmp/satori-native",
    }));
    const embeddingContext = {} as ToolContext;
    const vectorContext = {} as ToolContext;
    const createdCapabilities: boolean[] = [];
    const runtimeInternals = runtime as unknown as {
        createRuntime(requireEmbedding: boolean): Promise<ToolContext>;
    };
    runtimeInternals.createRuntime = async (requireEmbedding) => {
        createdCapabilities.push(requireEmbedding);
        return requireEmbedding ? embeddingContext : vectorContext;
    };

    const searchContext = await runtime.requireToolContext("embedding_vector");
    const followUpReadContext = await runtime.requireToolContext("vector_only");

    assert.equal(searchContext, embeddingContext);
    assert.equal(followUpReadContext, searchContext);
    assert.deepEqual(createdCapabilities, [true]);
});

test("runtime shutdown closes each provider-owned embedding once", async () => {
    const runtime = createRuntime(baseConfig());
    let closeCalls = 0;
    const runtimeInternals = runtime as unknown as {
        activeEmbeddings: Set<Embedding>;
    };
    runtimeInternals.activeEmbeddings.add({
        close: async () => { closeCalls += 1; },
    } as Embedding);

    await runtime.shutdown();
    await runtime.shutdown();

    assert.equal(closeCalls, 1);
});

test("runtime shutdown closes each provider-owned reranker once", async () => {
    const runtime = createRuntime(baseConfig());
    let closeCalls = 0;
    const runtimeInternals = runtime as unknown as {
        activeRerankers: Set<Reranker>;
    };
    runtimeInternals.activeRerankers.add({
        getIdentity: () => ({
            provider: "test",
            model: "test-model",
            profile: "test-profile",
        }),
        rerank: async () => [],
        close: async () => { closeCalls += 1; },
    });

    await runtime.shutdown();
    await runtime.shutdown();

    assert.equal(closeCalls, 1);
});

test("runtime shutdown drains provider synchronization before closing its backend, embedding, and reranker", async () => {
    const runtime = createRuntime(baseConfig());
    let releaseDrain!: () => void;
    let markDrainStarted!: () => void;
    const drainGate = new Promise<void>((resolve) => {
        releaseDrain = resolve;
    });
    const drainStarted = new Promise<void>((resolve) => {
        markDrainStarted = resolve;
    });
    let backendClosed = false;
    let embeddingClosed = false;
    let rerankerClosed = false;
    const runtimeInternals = runtime as unknown as {
        activeContexts: ToolContext[];
        activeEmbeddings: Set<Embedding>;
        activeRerankers: Set<Reranker>;
    };
    runtimeInternals.activeEmbeddings.add({
        close: async () => { embeddingClosed = true; },
    } as Embedding);
    runtimeInternals.activeRerankers.add({
        getIdentity: () => ({ provider: "test", model: "test", profile: "test" }),
        rerank: async () => [],
        close: async () => { rerankerClosed = true; },
    });
    runtimeInternals.activeContexts.push({
        toolHandlers: {
            releaseSearchContinuationOwnership() {},
        },
        syncManager: {
            stopAndDrainLifecycle: async () => {
                markDrainStarted();
                await drainGate;
            },
        },
        context: {
            getVectorStore: () => ({
                close: async () => {
                    backendClosed = true;
                },
            }),
        },
    } as unknown as ToolContext);

    const shutdown = runtime.shutdown();
    await drainStarted;
    try {
        assert.equal(backendClosed, false);
        assert.equal(embeddingClosed, false);
        assert.equal(rerankerClosed, false);
    } finally {
        releaseDrain();
        await shutdown;
    }
    assert.equal(backendClosed, true);
    assert.equal(embeddingClosed, true);
    assert.equal(rerankerClosed, true);
});

function createSyncLifecycle(options: { watcherStartError?: Error } = {}) {
    const calls: string[] = [];
    return {
        calls,
        syncManager: {
            startBackgroundSync: () => { calls.push("start_background"); },
            stopBackgroundSync: () => { calls.push("stop_background"); },
            startWatcherMode: async () => {
                calls.push("start_watcher");
                if (options.watcherStartError) throw options.watcherStartError;
            },
            stopWatcherMode: async () => { calls.push("stop_watcher"); },
        },
    };
}

test("provider-owned embedding runtime starts background sync and watcher mode", async () => {
    const lifecycle = createSyncLifecycle();

    await startProviderSyncLifecycle(lifecycle.syncManager, {
        enabled: true,
        embeddingCapable: true,
        watcherEnabled: true,
    });

    assert.deepEqual(lifecycle.calls, ["start_background", "start_watcher"]);
});

test("provider-owned vector-only runtime does not start an embedding-dependent sync lifecycle", async () => {
    const lifecycle = createSyncLifecycle();

    await startProviderSyncLifecycle(lifecycle.syncManager, {
        enabled: true,
        embeddingCapable: false,
        watcherEnabled: true,
    });

    assert.deepEqual(lifecycle.calls, []);
});

test("provider-owned CLI runtime does not start background sync or watchers", async () => {
    const lifecycle = createSyncLifecycle();

    await startProviderSyncLifecycle(lifecycle.syncManager, {
        enabled: false,
        embeddingCapable: true,
        watcherEnabled: true,
    });

    assert.deepEqual(lifecycle.calls, []);
});

test("provider lifecycle rolls back background sync when watcher startup fails", async () => {
    const watcherStartError = new Error("watcher startup failed");
    const lifecycle = createSyncLifecycle({ watcherStartError });

    await assert.rejects(
        startProviderSyncLifecycle(lifecycle.syncManager, {
            enabled: true,
            embeddingCapable: true,
            watcherEnabled: true,
        }),
        watcherStartError,
    );
    assert.deepEqual(lifecycle.calls, [
        "start_background",
        "start_watcher",
        "stop_background",
        "stop_watcher",
    ]);
});

test("getPreparedReadObservation returns undefined without creating a runtime", () => {
    const runtime = createRuntime(baseConfig());
    assert.equal(runtime.getPreparedReadObservation("/some/root"), undefined);
    const internals = runtime as unknown as {
        activeContexts: ToolContext[];
        embeddingRuntimePromise: Promise<ToolContext> | null;
        vectorRuntimePromise: Promise<ToolContext> | null;
    };
    assert.equal(internals.activeContexts.length, 0);
    assert.equal(internals.embeddingRuntimePromise, null);
    assert.equal(internals.vectorRuntimePromise, null);
});

test("getPreparedReadObservation prefers an available result over an unavailable one", () => {
    const runtime = createRuntime(baseConfig());
    const internals = runtime as unknown as { activeContexts: ToolContext[] };
    internals.activeContexts.push({
        syncManager: {
            getPreparedReadObservation: () => ({
                available: false,
                reason: "watcher_starting",
                freshnessEpoch: 0,
            }),
        },
    } as unknown as ToolContext);
    const observation = { freshnessEpoch: 0, watcherState: "ready" as const };
    internals.activeContexts.push({
        syncManager: {
            getPreparedReadObservation: () => ({
                available: true,
                observation,
            }),
        },
    } as unknown as ToolContext);
    assert.deepEqual(runtime.getPreparedReadObservation("/some/root"), {
        available: true,
        observation,
    });

    const unavailableOnly = createRuntime(baseConfig());
    const unavailableInternals = unavailableOnly as unknown as { activeContexts: ToolContext[] };
    const first = { available: false as const, reason: "watcher_starting" as const, freshnessEpoch: 0 };
    const second = { available: false as const, reason: "sync_active" as const, freshnessEpoch: 0 };
    for (const result of [first, second]) {
        unavailableInternals.activeContexts.push({
            syncManager: { getPreparedReadObservation: () => result },
        } as unknown as ToolContext);
    }
    assert.deepEqual(unavailableOnly.getPreparedReadObservation("/some/root"), first);
});

test("local publication validation rejects both loose-shard formats", async (t) => {
    const context = createLocalOnlyContext(baseConfig({ vectorStoreProvider: "Native" }));
    t.after(() => context.dispose());
    type Format = { indexFormatVersion: string; embeddingIdentity: string; relationshipVersion: string };
    const internals = context as unknown as {
        buildPublicationFormat(): Format;
        isPublicationFormatCurrent(publication: { format: Format }): boolean;
    };
    const current = internals.buildPublicationFormat();
    const indexFormat = JSON.parse(current.indexFormatVersion) as Record<string, unknown>;
    assert.equal(indexFormat.navigationShardEncoding, NAVIGATION_SHARD_ENCODING);
    delete indexFormat.navigationShardEncoding;
    const legacy = { ...current, indexFormatVersion: JSON.stringify(indexFormat) };
    assert.equal(internals.isPublicationFormatCurrent({ format: current }), true);
    assert.equal(internals.isPublicationFormatCurrent({ format: legacy }), false);
    for (const format of [
        { ...legacy, indexFormatVersion: JSON.stringify({ ...indexFormat, navigationShardEncoding: "gzip_v1" }) },
        { ...legacy, indexFormatVersion: JSON.stringify({ ...indexFormat, parserVersion: "different" }) },
        { ...legacy, indexFormatVersion: JSON.stringify({ ...indexFormat, navigationShardEncoding: "unknown" }) },
        { ...legacy, embeddingIdentity: "different" },
        { ...legacy, relationshipVersion: "different" },
    ]) {
        assert.equal(internals.isPublicationFormatCurrent({ format }), false);
    }
});

for (const survivorState of ["in-flight", "active"] as const) {
    test(`failed vector-only startup preserves the shared backend of an ${survivorState} embedding context`, async (t) => {
        const { runtime, events, state, startupError, startWatch } = startupFixture(t);
        const vectorDraining = deferred();
        const finishVectorDrain = deferred();
        const embeddingWatching = deferred();
        const finishEmbeddingWatcher = deferred();
        const internals = runtime as unknown as {
            createReranker(bootstrap: { embeddingCapable: boolean }): Reranker | null;
            createVectorBackend: { mock: { calls: readonly { result: Promise<VectorDatabase> }[] } };
        };
        t.mock.method(internals, "createReranker", ({ embeddingCapable }: { embeddingCapable: boolean }) => {
            if (!embeddingCapable) throw startupError;
            return null;
        });
        startWatch.mock.mockImplementation(async () => {
            embeddingWatching.resolve();
            await finishEmbeddingWatcher.promise;
        });
        state.drain = async () => {
            vectorDraining.resolve();
            await finishVectorDrain.promise;
        };
        const vectorFailure = assert.rejects(runtime.requireToolContext("vector_only"), startupError);
        await vectorDraining.promise;
        const embedding = runtime.requireToolContext("embedding_vector");
        try {
            await embeddingWatching.promise;
            if (survivorState === "active") {
                finishEmbeddingWatcher.resolve();
                await embedding;
            }
            finishVectorDrain.resolve();
            await vectorFailure;
            assert.equal(events.includes("backend"), false);
            finishEmbeddingWatcher.resolve();
            const result = await embedding;
            assert.ok("context" in result);
            assert.equal(internals.createVectorBackend.mock.calls.length, 1);
            assert.equal(result.context.getVectorStore(), await internals.createVectorBackend.mock.calls[0]!.result);
            assert.equal(events.includes("backend"), false);
        } finally {
            finishVectorDrain.resolve();
            finishEmbeddingWatcher.resolve();
            await Promise.allSettled([vectorFailure, embedding]);
            await runtime.shutdown();
        }
        assert.equal(events.filter(event => event === "backend").length, 1);
    });
}

test("ProviderRuntime.shutdown waits for an in-flight bootstrap and cleans up acquired resources", async (t) => {
    const { runtime, events, startWatch } = startupFixture(t);
    const watching = deferred();
    const finishWatcher = deferred();
    startWatch.mock.mockImplementation(async () => {
        watching.resolve();
        await finishWatcher.promise;
    });

    const pendingBootstrap = runtime.requireToolContext("embedding_vector");
    await watching.promise;

    let shutdownCompleted = false;
    const shutdown = runtime.shutdown().then(() => { shutdownCompleted = true; });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(shutdownCompleted, false, "shutdown must await pending bootstrap settlement");

    finishWatcher.resolve();
    await assert.rejects(pendingBootstrap, /shut down during bootstrap/);
    await shutdown;
    assert.equal(shutdownCompleted, true);
    assert.equal(events.includes("backend"), true, "in-flight vector backend must be closed");
    assert.equal(events.includes("embedding"), true, "in-flight embedding provider must be closed");
});
test("vector-only reads finish while an embedding bootstrap is unresolved", { timeout: 5000 }, async () => {
    const runtime = createRuntime(baseConfig({
        potionHelperPath: process.execPath,
        potionModelPath: os.tmpdir(),
        vectorDbPath: "/tmp/satori-native",
    }));
    const gate = deferred();
    const started = deferred();
    const embeddingContext = {} as ToolContext;
    const vectorContext = {} as ToolContext;
    const calls: boolean[] = [];
    const internals = runtime as unknown as { createRuntime(requireEmbedding: boolean): Promise<ToolContext> };
    internals.createRuntime = async (requireEmbedding) => {
        calls.push(requireEmbedding);
        if (!requireEmbedding) return vectorContext;
        started.resolve();
        await gate.promise;
        return embeddingContext;
    };
    const pending = runtime.requireToolContext("embedding_vector");
    try {
        await started.promise;
        assert.equal(runtime.hasReadyToolContext("embedding_vector"), false);
        const [a, b] = await Promise.all([
            runtime.requireToolContext("vector_only"),
            runtime.requireToolContext("vector_only"),
        ]);
        assert.equal(a, vectorContext);
        assert.equal(b, vectorContext);
        assert.deepEqual(calls, [true, false]);
        gate.resolve();
        assert.equal(await pending, embeddingContext);
        assert.equal(runtime.hasReadyToolContext("embedding_vector"), true);
        assert.equal(await runtime.requireToolContext("vector_only"), embeddingContext);
    } finally {
        gate.resolve();
        await pending;
        await runtime.shutdown();
    }
    assert.equal(runtime.hasReadyToolContext("embedding_vector"), false);
});

for (const phase of ["stop", "close"] as const) {
    test(`provider shutdown drains siblings and preserves failures during ${phase}`, async () => {
        const runtime = createRuntime(baseConfig());
        const gate = deferred();
        const entered = deferred();
        const failure = new Error(phase);
        const contexts = (runtime as unknown as { activeContexts: ToolContext[] }).activeContexts;
        let closed = 0;
        for (const first of [true, false]) {
            const failOrBlock = async () => {
                if (first) throw failure;
                entered.resolve();
                await gate.promise;
            };
            contexts.push({
                syncManager: { stopAndDrainLifecycle: async () => { if (phase === "stop") await failOrBlock(); } },
                context: {
                    getVectorStore: () => ({ close: () => { closed++; } }),
                    dispose: async () => { if (phase === "close") await failOrBlock(); },
                },
            } as unknown as ToolContext);
        }
        let settled = false;
        const result = runtime.shutdown().finally(() => { settled = true; }).catch(error => error);
        await entered.promise;
        await new Promise<void>(resolve => setImmediate(resolve));
        const early = settled;
        const earlyCloses = closed;
        gate.resolve();
        assert.equal(await result, failure);
        assert.equal(early, false);
        if (phase === "stop") assert.equal(earlyCloses, 0);
        assert.equal(closed, 2);
    });
}

for (const failHandoff of [false, true]) {
    test(`literal-first observation stays root-scoped through provider handoff (failure=${failHandoff})`, async t => {
        const start = SyncManager.prototype.startWatcherMode;
        const stop = SyncManager.prototype.stopAndDrainLifecycle;
        const stopWatcher = SyncManager.prototype.stopWatcherMode;
        const { runtime, state, startupError, startWatch, stopWatch, drainWatch, background } = startupFixture(t);
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "satori-literal-first-"));
        t.after(() => fs.rmSync(root, { recursive: true, force: true }));
        const roots = ["one", "two"].map(name => path.join(root, name));
        for (const directory of roots) fs.mkdirSync(directory);
        const publications = roots.map(canonicalRoot => ({ publication: { canonicalRoot } }));
        t.mock.method(Context.prototype, "listCurrentPublications", () => publications as never);
        t.mock.method(Context.prototype, "getCurrentPublication", (p: string) => publications[roots.indexOf(p)] as never);
        t.mock.method(Context.prototype, "getActiveIgnorePatterns", () => []);
        const attached: string[] = [], closed: string[] = [];
        const watcher = new EventEmitter();
        t.mock.method(chokidar, "watch", (p: string) => {
            attached.push(p);
            return Object.assign(p === roots[0] ? watcher : new EventEmitter(), {
                close: async () => { closed.push(p); },
            }) as never;
        });
        startWatch.mock.mockImplementation(start);
        stopWatch.mock.mockImplementation(stopWatcher);
        drainWatch.mock.mockImplementation(stop);
        try {
            const metadata = await runtime.requireToolContext("vector_only");
            assert.ok("context" in metadata);
            assert.deepEqual(attached, []);
            const manager = metadata.syncManager;
            await manager.touchWatchedCodebase(roots[0]);
            assert.deepEqual(attached, [], "navigation alone must not start a watcher or force a cold scan");
            await Promise.all([
                manager.touchWatchedCodebase(roots[0], { search: true }),
                manager.touchWatchedCodebase(roots[0], { search: true }),
            ]);
            await manager.touchWatchedCodebase(roots[1]);
            assert.deepEqual(attached, [roots[0]]);
            assert.equal(manager.getWatcherObservation(roots[0]).coverage, "starting");
            watcher.emit("ready");
            watcher.emit("change", path.join(roots[0], "edit.ts"));
            const before = manager.getWatcherObservation(roots[0]);
            assert.equal(before.coverage, "ready");
            assert.equal(before.pending, true);
            assert.ok(before.observedEventEpoch > 0);
            assert.equal(background.mock.calls.length, 0);
            state.failReranker = failHandoff;
            if (failHandoff) {
                await assert.rejects(runtime.requireToolContext("embedding_vector"), startupError);
                assert.equal(background.mock.calls.length, 0);
                assert.deepEqual(attached, [roots[0]]);
            } else {
                const embedding = await runtime.requireToolContext("embedding_vector");
                assert.ok("context" in embedding);
                assert.equal(embedding.syncManager, manager);
                assert.equal(background.mock.calls.length, 1);
                assert.deepEqual(attached, roots);
            }
            assert.deepEqual(manager.getWatcherObservation(roots[0]), before);
            await manager.unwatchCodebase(roots[0]);
            assert.deepEqual(closed, [roots[0]]);
        } finally {
            await runtime.shutdown();
        }
        assert.deepEqual(closed, attached);
    });
}

test("shutdown during watcher handoff cannot activate a new sync provider", async t => {
    const { runtime, events, background } = startupFixture(t);
    const metadata = await runtime.requireToolContext("vector_only");
    assert.ok("context" in metadata);
    const started = deferred(), release = deferred();
    t.mock.method(metadata.syncManager, "refreshWatchersFromWatchList", async () => {
        started.resolve();
        await release.promise;
    });
    const handoff = runtime.requireToolContext("embedding_vector");
    await started.promise;
    const closing = runtime.shutdown();
    release.resolve();
    await closing;
    await assert.rejects(handoff, /shut down during bootstrap/);
    assert.equal(background.mock.calls.length, 0);
    assert.equal(events.filter(event => event === "drain_start").length, 1);
});

function nativeObservationRuntime(t: TestContext, sourceObservation: SourceObservationDriver): ProviderRuntime {
    const config = baseConfig({
        potionHelperPath: process.execPath,
        potionModelPath: os.tmpdir(),
        vectorDbPath: "/tmp/satori-native",
    });
    const runtime = new ProviderRuntime({
        config,
        runtimeFingerprint: buildRuntimeIndexFingerprint(config, 256),
        capabilities: new CapabilityResolver(config),
        readFileMaxLines: 1000,
        watchSyncEnabled: true,
        startSyncLifecycle: true,
        sourceObservation,
    });
    const internals = runtime as unknown as {
        createEmbeddingProvider(): Promise<Embedding>;
        createVectorBackend(): Promise<VectorDatabase>;
        createReranker(): Reranker | null;
    };
    t.mock.method(internals, "createEmbeddingProvider", async () => new StartupTestEmbedding());
    t.mock.method(internals, "createVectorBackend", async () => ({
        getBackendInfo: () => undefined,
        close: () => {},
    } as unknown as VectorDatabase));
    t.mock.method(internals, "createReranker", () => null);
    return runtime;
}

test("native source observation restore succeeds across shared tool roles regardless of startup order", async t => {
    for (const [firstRole, secondRole] of [
        ["vector_only", "embedding_vector"],
        ["embedding_vector", "vector_only"],
    ] as const) {
        await t.test(`${firstRole} then ${secondRole}`, async t => {
            const root = fs.mkdtempSync(path.join(os.tmpdir(), "satori-native-role-restore-"));
            t.after(() => fs.rmSync(root, { recursive: true, force: true }));
            const publication = {
                publicationId: "publication-1",
                publication: { status: "complete", canonicalRoot: root, policy: {} },
            };
            let sourceComparisons = 0;
            t.mock.method(Context.prototype, "listCurrentPublications", () => [publication] as never);
            t.mock.method(Context.prototype, "getCurrentPublication", () => publication as never);
            t.mock.method(Context.prototype, "getActiveIgnorePatterns", () => []);
            t.mock.method(Context.prototype, "inspectSourceFreshnessCheckpoint", async () => ({
                status: "valid",
                observationToken: "checkpoint-observation",
                publicationId: "publication-1",
            }) as never);
            t.mock.method(Context.prototype, "getCurrentPublicationSourceObservation", () => "checkpoint-observation");
            t.mock.method(Context.prototype, "compareSourceObservationToFreshnessCheckpoint", async () => {
                sourceComparisons += 1;
                return { status: "matches", changedFiles: [] } as never;
            });
            t.mock.method(SyncManager.prototype, "startBackgroundSync", () => {});
            t.mock.method(SyncManager.prototype, "stopBackgroundSync", () => {});
            t.mock.method(chokidar, "watch", () => {
                throw new Error("native source observation must not construct Chokidar");
            });

            let state: SourceObservationSnapshot = {
                generation: 1,
                dirtyEpoch: 10,
                coverageLost: true,
                ready: true,
            };
            const driver: SourceObservationDriver = {
                watch: async () => ({
                    getSnapshot: () => state,
                    acknowledge: async captured => {
                        const accepted = captured.generation === state.generation
                            && captured.dirtyEpoch === state.dirtyEpoch;
                        if (accepted) state = { ...state, coverageLost: false };
                        return { accepted, observation: state };
                    },
                    close: async () => {},
                }),
            };

            const runtime1 = nativeObservationRuntime(t, driver);
            let exported;
            try {
                const first = await runtime1.requireToolContext(firstRole);
                assert.ok("context" in first);
                if (firstRole === "vector_only") {
                    await first.syncManager.touchWatchedCodebase(root, { search: true });
                }
                await first.syncManager.assessReadFreshness(root, 60_000, { preparedPublication: publication as never });
                assert.equal(first.syncManager.getPreparedReadObservation(root).available, true);

                const second = secondRole === "vector_only"
                    ? await runtime1.requireToolContext(secondRole, { exactCapability: true })
                    : await runtime1.requireToolContext(secondRole);
                assert.ok("context" in second);
                assert.equal(second.syncManager, first.syncManager);

                exported = runtime1.exportNativeSourceObservations();
            } finally {
                await runtime1.shutdown();
            }

            const runtime2 = nativeObservationRuntime(t, driver);
            try {
                runtime2.stageNativeSourceObservations(exported);
                sourceComparisons = 0;
                const restarted = await runtime2.requireToolContext(secondRole);
                assert.ok("context" in restarted);
                if (secondRole === "vector_only") {
                    await restarted.syncManager.touchWatchedCodebase(root, { search: true });
                }
                assert.equal(restarted.syncManager.getPreparedReadObservation(root).available, true);
                await restarted.syncManager.assessReadFreshness(root, 60_000, { preparedPublication: publication as never });
                assert.equal(sourceComparisons, 0);
            } finally {
                await runtime2.shutdown();
            }
        });
    }
});

test("partial failed watchCurrentPublications during promotion keeps requested watchers and drops unrequested ones", async t => {
    const start = SyncManager.prototype.startWatcherMode;
    const stop = SyncManager.prototype.stopAndDrainLifecycle;
    const stopWatcher = SyncManager.prototype.stopWatcherMode;
    const { runtime, state, startupError, startWatch, stopWatch, drainWatch, background } = startupFixture(t);
    state.failStartup = false;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "satori-partial-promotion-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const roots = ["one", "two", "three", "four"].map(name => path.join(root, name));
    for (const directory of roots) fs.mkdirSync(directory);
    const publications = roots.map(canonicalRoot => ({ publication: { canonicalRoot } }));
    t.mock.method(Context.prototype, "listCurrentPublications", () => publications as never);
    t.mock.method(Context.prototype, "getCurrentPublication", (p: string) => publications[roots.indexOf(p)] as never);
    t.mock.method(Context.prototype, "getActiveIgnorePatterns", () => []);
    const openWatchers = new Set<string>();
    const closed: string[] = [];
    const watcher0 = new EventEmitter();
    t.mock.method(chokidar, "watch", (p: string) => {
        openWatchers.add(p);
        return Object.assign(p === roots[0] ? watcher0 : new EventEmitter(), {
            close: async () => {
                closed.push(p);
                openWatchers.delete(p);
            },
        }) as never;
    });
    startWatch.mock.mockImplementation(start);
    stopWatch.mock.mockImplementation(stopWatcher);
    drainWatch.mock.mockImplementation(stop);
    try {
        const metadata = await runtime.requireToolContext("vector_only");
        assert.ok("context" in metadata);
        const manager = metadata.syncManager;
        await manager.touchWatchedCodebase(roots[0], { search: true });
        assert.deepEqual([...openWatchers], [roots[0]]);
        watcher0.emit("ready");
        watcher0.emit("change", path.join(roots[0], "edit.ts"));
        const before = manager.getWatcherObservation(roots[0]);
        assert.equal(before.coverage, "ready");
        assert.ok(before.observedEventEpoch > 0);

        const register = manager.registerCodebaseWatcher.bind(manager);
        let failFourthOnce = true;
        t.mock.method(manager, "registerCodebaseWatcher", async (codebasePath: string) => {
            if (failFourthOnce && path.resolve(codebasePath) === roots[3]) {
                failFourthOnce = false;
                await manager.touchWatchedCodebase(roots[2], { search: true });
                throw startupError;
            }
            return register(codebasePath);
        });

        await assert.rejects(runtime.requireToolContext("embedding_vector"), startupError);
        assert.equal(background.mock.calls.length, 0);
        assert.equal(closed.includes(roots[0]), false);
        assert.deepEqual([...openWatchers], [roots[0], roots[2]]);
        assert.deepEqual(manager.getWatcherObservation(roots[0]), before);

        await manager.refreshWatchersFromWatchList();
        assert.deepEqual([...openWatchers], [roots[0], roots[2]]);
    } finally {
        await runtime.shutdown();
    }
    assert.equal(openWatchers.size, 0);
});

test("second provider role reuses the active sync manager without redundant publication scans", async t => {
    for (const [firstRole, secondRole, expectedSecondCalls] of [
        ["embedding_vector", "vector_only", 0],
        ["vector_only", "embedding_vector", 1],
    ] as const) {
        await t.test(`${firstRole} then ${secondRole}`, async t => {
            const { runtime, state } = startupFixture(t);
            state.failStartup = false;
            const listPublications = t.mock.method(Context.prototype, "listCurrentPublications", () => []);
            try {
                const first = await runtime.requireToolContext(firstRole);
                assert.ok("context" in first);
                const callsBeforeSecondRole = listPublications.mock.callCount();

                const second = secondRole === "vector_only"
                    ? await runtime.requireToolContext(secondRole, { exactCapability: true })
                    : await runtime.requireToolContext(secondRole);
                assert.ok("context" in second);
                assert.equal(second.syncManager, first.syncManager);
                assert.equal(listPublications.mock.callCount() - callsBeforeSecondRole, expectedSecondCalls);
            } finally {
                await runtime.shutdown();
            }
        });
    }
});
