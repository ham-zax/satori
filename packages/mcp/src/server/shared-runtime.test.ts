import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client, InMemoryTransport, SdkError, SdkErrorCode } from "@modelcontextprotocol/client";
import {
    buildRuntimeIndexFingerprint,
    type ContextMcpConfig,
} from "../config.js";
import {
    SearchContinuationCoordinator,
    ToolHandlers,
    type FrozenSearchResultSet,
} from "../core/handlers.js";
import type { SearchRequestCoordinator } from "../core/search-request-coordinator.js";
import { toolRegistry } from "../tools/registry.js";
import type { ToolContext } from "../tools/types.js";
import {
    WorkspaceAuthorizationError,
    createSessionWorkspacePolicy,
} from "../core/session-workspace-policy.js";
import {
    SATORI_WORKSPACE_POLICY_FILENAME,
    SATORI_WORKSPACE_POLICY_VERSION,
} from "@satori-code/core/runtime-contract";
import {
    buildSearchRankedSetBinding,
    resolveSearchRankingPolicyIdentity,
} from "../core/search-result-set-identity.js";
import { SEARCH_DISCLOSURE_POLICY_VERSION } from "../core/search-disclosure.js";
import {
    SharedRuntimeHost,
    createSessionWorkspacePolicyFromEnv,
    resolveSessionWorkspaceRoots,
} from "./shared-runtime.js";
import { ContextMcpServer } from "./start-server.js";
import { RuntimeOwnerRegistry } from "../core/runtime-owner.js";
import { NativeSourceObservationDriver } from "./native-source-observation.js";

test("native startup sweeps once after the tool response or at passive park, and drains on shutdown", async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "satori-native-maintenance-"));
    const driver = new NativeSourceObservationDriver({ send: async () => {}, onFrame: () => () => {} });
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const lock = t.mock.method(RuntimeOwnerRegistry.prototype, "withSoleRegisteredOwnerLock");
    const cfg = { ...config(), stateRoot: root, vectorDbPath: path.join(root, "vector", "native") };
    const create = () => new SharedRuntimeHost(cfg, buildRuntimeIndexFingerprint(cfg, 256), "host", { sourceObservation: driver });
    const host = create();
    t.after(async () => { await host.shutdown(); driver.close(); fs.rmSync(root, { recursive: true, force: true }); });
    const { client, session } = await connectClient(host, "maintenance", root);
    t.after(async () => { await client.close(); await session.shutdown(); });
    assert.equal(lock.mock.callCount(), 0);
    t.mock.method(toolRegistry.read_file, "execute", async () => ({ content: [{ type: "text", text: "{}" }] }));
    const call = () => client.callTool({ name: "read_file", arguments: { path: root, file: "main.ts" } });
    assert.equal((await call()).isError, undefined);
    assert.equal(lock.mock.callCount(), 0);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(lock.mock.callCount(), 0);
    t.mock.timers.tick(900);
    await call();
    t.mock.timers.tick(900);
    assert.equal(lock.mock.callCount(), 0);
    t.mock.timers.tick(100);
    assert.equal(lock.mock.callCount(), 1);
    await call();
    t.mock.timers.tick(1000);
    assert.equal(lock.mock.callCount(), 1);
    await client.close();
    await session.shutdown();
    await host.shutdown();
    const passive = create();
    try {
        await Promise.resolve();
        assert.equal(lock.mock.callCount(), 1);
        passive.exportNativeCheckpoint();
        assert.equal(lock.mock.callCount(), 1);
        lock.mock.mockImplementationOnce(() => false);
        passive.beginOperation();
        passive.endOperation();
        t.mock.timers.tick(1000);
        assert.equal(lock.mock.callCount(), 2);
        passive.flushNativeMaintenance();
        passive.flushNativeMaintenance();
        assert.equal(lock.mock.callCount(), 3);
    } finally { await passive.shutdown(); }
    const stopped = create();
    stopped.beginOperation();
    stopped.endOperation();
    await stopped.shutdown();
    t.mock.timers.tick(1000);
    assert.equal(lock.mock.callCount(), 3);
    assert.equal(stopped.getActivity().operations, 0);
});

function config(): ContextMcpConfig {
    return {
        name: "satori-shared-runtime-test",
        version: "1.0.0",
        stateRoot: path.join(os.tmpdir(), "satori-test-state-root"),
        executionProfile: "offline",
        networkPolicy: { kind: "local-only" },
        vectorStoreProvider: "Native",
        vectorDbPath: path.join(os.tmpdir(), "satori-test-native"),
        encoderProvider: "Potion",
        encoderModel: "minishlab/potion-code-16M-v2@e9d2a44ca6a05ac6685f3b23709ea57eb7352d5b",
        encoderOutputDimension: 256,
        potionHelperPath: process.execPath,
        potionModelPath: os.tmpdir(),
        readFileMaxLines: 1000,
        watchSyncEnabled: false,
    };
}

async function connectClient(host: SharedRuntimeHost, name: string, stateRoot: string) {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const session = host.createSession(createSessionWorkspacePolicy({
        roots: [path.join(stateRoot, "workspace")],
        homeDirectory: os.homedir(),
        stateRoot,
    }));
    const client = new Client({ name, version: "1.0.0" });
    await session.connect(serverTransport);
    await client.connect(clientTransport);
    return { client, session };
}

test('opted-in workspace indexing starts after handshake without blocking tools/list', async (t) => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-auto-index-session-'));
    const runtimeConfig: ContextMcpConfig = {
        ...config(), stateRoot, executionProfile: 'offline', autoIndexWorkspace: true,
    };
    const host = new SharedRuntimeHost(runtimeConfig, buildRuntimeIndexFingerprint(runtimeConfig, 1024), 'cli');
    let finish!: () => void;
    const completion = new Promise<void>((resolve) => { finish = resolve; });
    let started!: () => void;
    const startedPromise = new Promise<void>((resolve) => { started = resolve; });
    const roots: string[] = [];
    host.getProviderRuntime().requestWorkspaceIndexing = async (root) => {
        roots.push(root);
        started();
        await completion;
    };
    t.after(async () => {
        finish();
        await host.shutdown();
        fs.rmSync(stateRoot, { recursive: true, force: true });
    });
    assert.deepEqual(roots, []);
    const { client, session } = await connectClient(host, 'auto-index', stateRoot);
    t.after(async () => { await client.close(); await session.shutdown(); });
    await startedPromise;
    assert.deepEqual(roots, [path.join(stateRoot, 'workspace')]);
    assert.equal((await client.listTools()).tools.length, Object.keys(toolRegistry).length);
    assert.equal(host.getActivity().operations, 1);
    finish();
});

test("runtime host starts when a tracked root has an incompatible current Publication", async (t) => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "satori-incompatible-startup-"));
    const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "satori-incompatible-repo-")));
    // Publication layout owned by core: <state>/publications/<sha256(root)>/generations/<id>.
    const publicationRoot = path.join(stateRoot, "publications", crypto.createHash("sha256").update(repo).digest("hex"));
    const generationRoot = path.join(publicationRoot, "generations", "legacy-publication");
    fs.mkdirSync(generationRoot, { recursive: true });
    fs.writeFileSync(
        path.join(generationRoot, "publication.json"),
        JSON.stringify({ version: 1, id: "legacy-publication", canonicalRoot: repo }),
    );
    fs.writeFileSync(
        path.join(publicationRoot, "current.json"),
        JSON.stringify({ version: 1, publicationId: "legacy-publication" }),
    );
    const runtimeConfig: ContextMcpConfig = { ...config(), stateRoot };
    t.after(() => {
        fs.rmSync(stateRoot, { recursive: true, force: true });
        fs.rmSync(repo, { recursive: true, force: true });
    });

    const host = new SharedRuntimeHost(runtimeConfig, buildRuntimeIndexFingerprint(runtimeConfig, 1024), "cli");
    await host.shutdown();

    assert.ok(fs.existsSync(path.join(generationRoot, "publication.json")));
});

test("one runtime host serves independent MCP sessions over separate transports", async (t) => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "satori-shared-runtime-"));
    const previousStateRoot = process.env.SATORI_STATE_ROOT;
    process.env.SATORI_STATE_ROOT = stateRoot;
    t.after(() => {
        if (previousStateRoot === undefined) delete process.env.SATORI_STATE_ROOT;
        else process.env.SATORI_STATE_ROOT = previousStateRoot;
        fs.rmSync(stateRoot, { recursive: true, force: true });
    });

    const runtimeConfig = config();
    const host = new SharedRuntimeHost(
        runtimeConfig,
        buildRuntimeIndexFingerprint(runtimeConfig, 1024),
        "cli",
    );
    t.after(() => host.shutdown());

    const first = await connectClient(host, "first", stateRoot);
    const second = await connectClient(host, "second", stateRoot);
    t.after(async () => {
        await first.client.close();
        await first.session.shutdown();
        await second.client.close();
        await second.session.shutdown();
    });

    assert.deepEqual(host.getActivity(), { sessions: 2, operations: 0 });
    assert.equal(host.getProviderRuntime(), host.getProviderRuntime());

    const [firstTools, secondTools] = await Promise.all([
        first.client.listTools(),
        second.client.listTools(),
    ]);
    assert.deepEqual(
        firstTools.tools.map((tool) => tool.name),
        secondTools.tools.map((tool) => tool.name),
    );
    assert.equal(firstTools.tools.length, Object.keys(toolRegistry).length);

    const firstInternals = first.session as unknown as {
        continuationCoordinator: SearchContinuationCoordinator;
        resources: {
            localHandlers: ToolHandlers;
            providerRuntime: {
                providerRuntime: unknown;
                continuationCoordinator: SearchContinuationCoordinator;
            };
            toolContext: {
                context: unknown;
                syncManager: unknown;
                runtimeOwnerGate: unknown;
            };
        };
    };
    const secondInternals = second.session as unknown as {
        continuationCoordinator: SearchContinuationCoordinator;
        resources: typeof firstInternals.resources;
    };
    assert.equal(
        (firstInternals.continuationCoordinator as unknown as { pool: unknown }).pool,
        (secondInternals.continuationCoordinator as unknown as { pool: unknown }).pool,
    );
    assert.equal(
        firstInternals.resources.providerRuntime.continuationCoordinator,
        firstInternals.continuationCoordinator,
    );
    assert.equal(
        secondInternals.resources.providerRuntime.continuationCoordinator,
        secondInternals.continuationCoordinator,
    );
    assert.equal(
        firstInternals.resources.toolContext.context,
        secondInternals.resources.toolContext.context,
    );
    assert.equal(
        firstInternals.resources.toolContext.syncManager,
        secondInternals.resources.toolContext.syncManager,
    );
    assert.equal(
        firstInternals.resources.providerRuntime.providerRuntime,
        host.getProviderRuntime(),
    );
    assert.equal(
        secondInternals.resources.providerRuntime.providerRuntime,
        host.getProviderRuntime(),
    );
    assert.equal(
        firstInternals.resources.toolContext.runtimeOwnerGate,
        secondInternals.resources.toolContext.runtimeOwnerGate,
    );
    assert.equal(
        (firstInternals.resources.localHandlers as unknown as {
            mutationLeaseCoordinator: unknown;
        }).mutationLeaseCoordinator,
        (secondInternals.resources.localHandlers as unknown as {
            mutationLeaseCoordinator: unknown;
        }).mutationLeaseCoordinator,
    );
    const stored = firstInternals.continuationCoordinator.store(
        (
            firstInternals.resources.localHandlers as unknown as {
                searchRequestCoordinator: SearchRequestCoordinator;
            }
        ).searchRequestCoordinator,
        {
            value: {} as FrozenSearchResultSet,
            nextOffset: 1,
            reservedReplayBytes: 0,
            nowMs: 1,
        },
    );
    assert.equal(stored.status, "stored");
    if (stored.status !== "stored") throw new Error("Expected stored result set.");
    assert.equal(
        secondInternals.continuationCoordinator.lookup(stored.handle, 1).status,
        "not_found",
    );

    await first.client.close();
    await first.session.shutdown();
    assert.equal(
        firstInternals.continuationCoordinator.lookup(stored.handle, 1).status,
        "not_found",
    );
    assert.deepEqual(host.getActivity(), { sessions: 1, operations: 0 });

    const stillAvailable = await second.client.listTools();
    assert.equal(stillAvailable.tools.length, Object.keys(toolRegistry).length);
});

test("session shutdown waits for its active operation without stopping the host", async (t) => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "satori-shared-operation-"));
    const previousStateRoot = process.env.SATORI_STATE_ROOT;
    process.env.SATORI_STATE_ROOT = stateRoot;
    const runtimeConfig = config();
    const host = new SharedRuntimeHost(
        runtimeConfig,
        buildRuntimeIndexFingerprint(runtimeConfig, 1024),
        "cli",
    );
    const connected = await connectClient(host, "operation-owner", stateRoot);
    const originalTool = toolRegistry.manage_index!;
    let releaseOperation!: () => void;
    const operationGate = new Promise<void>((resolve) => {
        releaseOperation = resolve;
    });
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
        markStarted = resolve;
    });
    let markAborted!: () => void;
    const aborted = new Promise<void>((resolve) => {
        markAborted = resolve;
    });
    let observedSignal: AbortSignal | undefined;
    toolRegistry.manage_index = {
        ...originalTool,
        execute: async (_args, ctx) => {
            observedSignal = ctx.requestSignal;
            ctx.requestSignal?.addEventListener("abort", () => markAborted(), { once: true });
            markStarted();
            await operationGate;
            return { content: [{ type: "text", text: "{}" }] };
        },
    };
    t.after(async () => {
        releaseOperation();
        toolRegistry.manage_index = originalTool;
        await connected.client.close().catch(() => undefined);
        await connected.session.shutdown();
        await host.shutdown();
        if (previousStateRoot === undefined) delete process.env.SATORI_STATE_ROOT;
        else process.env.SATORI_STATE_ROOT = previousStateRoot;
        fs.rmSync(stateRoot, { recursive: true, force: true });
    });

    const call = connected.client.callTool({
        name: "manage_index",
        arguments: { action: "status", path: stateRoot },
    }).catch(() => undefined);
    await started;
    let shutdownCompleted = false;
    const shutdown = connected.session.shutdown().then(() => {
        shutdownCompleted = true;
    });
    await aborted;
    assert.equal(observedSignal?.aborted, true);
    assert.ok(observedSignal?.reason instanceof SdkError);
    assert.equal(observedSignal.reason.code, SdkErrorCode.ConnectionClosed);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(host.getActivity(), { sessions: 0, operations: 1 });
    assert.equal(shutdownCompleted, false);

    releaseOperation();
    await Promise.all([call, shutdown]);
    assert.deepEqual(host.getActivity(), { sessions: 0, operations: 0 });
    assert.equal(shutdownCompleted, true);
});

test("disconnecting one session does not cancel shared provider bootstrap", async (t) => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "satori-shared-bootstrap-"));
    const previousStateRoot = process.env.SATORI_STATE_ROOT;
    process.env.SATORI_STATE_ROOT = stateRoot;
    const runtimeConfig = {
        ...config(),
        vectorDbPath: path.join(stateRoot, "vector", "native"),
    };
    const host = new SharedRuntimeHost(
        runtimeConfig,
        buildRuntimeIndexFingerprint(runtimeConfig, 256),
        "cli",
    );
    const first = await connectClient(host, "bootstrap-first", stateRoot);
    const second = await connectClient(host, "bootstrap-second", stateRoot);
    const firstInternals = first.session as unknown as {
        resources: { toolContext: ToolContext };
    };
    const providerRuntime = host.getProviderRuntime() as unknown as {
        createRuntime(requireEmbedding: boolean): Promise<ToolContext>;
    };
    const originalCreateRuntime = providerRuntime.createRuntime.bind(providerRuntime);
    const originalSearch = toolRegistry.search_codebase!;
    let releaseBootstrap!: () => void;
    const bootstrapGate = new Promise<void>((resolve) => {
        releaseBootstrap = resolve;
    });
    let markBootstrapStarted!: () => void;
    const bootstrapStarted = new Promise<void>((resolve) => {
        markBootstrapStarted = resolve;
    });
    let bootstrapCount = 0;
    providerRuntime.createRuntime = async () => {
        bootstrapCount += 1;
        markBootstrapStarted();
        await bootstrapGate;
        return firstInternals.resources.toolContext;
    };
    toolRegistry.search_codebase = {
        ...originalSearch,
        execute: async (_args, context) => {
            const providerContext = await context.providerRuntime!.requireToolContext(
                "embedding_vector",
            );
            if ("code" in providerContext) {
                throw new Error(providerContext.message);
            }
            return { content: [{ type: "text", text: "{}" }] };
        },
    };
    t.after(async () => {
        releaseBootstrap();
        providerRuntime.createRuntime = originalCreateRuntime;
        toolRegistry.search_codebase = originalSearch;
        await first.client.close().catch(() => undefined);
        await first.session.shutdown();
        await second.client.close().catch(() => undefined);
        await second.session.shutdown();
        await host.shutdown();
        if (previousStateRoot === undefined) delete process.env.SATORI_STATE_ROOT;
        else process.env.SATORI_STATE_ROOT = previousStateRoot;
        fs.rmSync(stateRoot, { recursive: true, force: true });
    });

    const firstCall = first.client.callTool({
        name: "search_codebase",
        arguments: { path: stateRoot, query: "first" },
    }).catch(() => undefined);
    const secondCall = second.client.callTool({
        name: "search_codebase",
        arguments: { path: stateRoot, query: "second" },
    });
    await bootstrapStarted;

    let firstShutdownCompleted = false;
    const firstShutdown = first.session.shutdown().then(() => {
        firstShutdownCompleted = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(firstShutdownCompleted, false);
    assert.equal(bootstrapCount, 1);

    releaseBootstrap();
    await Promise.all([firstCall, secondCall, firstShutdown]);
    assert.equal(firstShutdownCompleted, true);
    assert.equal(bootstrapCount, 1);
    assert.equal((await second.client.listTools()).tools.length, Object.keys(toolRegistry).length);
    assert.deepEqual(host.getActivity(), { sessions: 1, operations: 0 });
});

test("tool context receives the session policy", async (t) => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "satori-session-policy-"));
    const previousStateRoot = process.env.SATORI_STATE_ROOT;
    process.env.SATORI_STATE_ROOT = stateRoot;
    const runtimeConfig = config();
    const host = new SharedRuntimeHost(
        runtimeConfig,
        buildRuntimeIndexFingerprint(runtimeConfig, 1024),
        "cli",
    );
    const session = host.createSession(createSessionWorkspacePolicy({
        roots: [path.join(stateRoot, "workspace")],
        homeDirectory: os.homedir(),
        stateRoot,
    }));
    t.after(async () => {
        await session.shutdown();
        await host.shutdown();
        if (previousStateRoot === undefined) delete process.env.SATORI_STATE_ROOT;
        else process.env.SATORI_STATE_ROOT = previousStateRoot;
        fs.rmSync(stateRoot, { recursive: true, force: true });
    });
    const internals = session as unknown as {
        resources: { toolContext: ToolContext };
    };
    assert.equal(
        internals.resources.toolContext.workspacePolicy.authorizePath(
            path.join(stateRoot, "workspace", "src", "main.ts"),
        ).relativePath,
        "src/main.ts",
    );
    assert.equal(
        internals.resources.toolContext.workspacePolicy.roots.length,
        1,
    );
});

test("implicit automatic mode admits sibling $HOME Git repos across read/index seams, rejects non-Git warm publications, and keeps clear launch-scoped", async (t) => {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "satori-session-automatic-")));
    const home = path.join(base, "home");
    const stateRoot = path.join(home, ".satori");
    const workspace = path.join(home, "repo", "workspace");
    const externalGit = path.join(home, "repo", "external-git");
    const nonGitPublished = path.join(home, "non-git-published");
    for (const dir of [
        path.join(workspace, ".git"),
        path.join(externalGit, ".git"),
        nonGitPublished,
    ]) {
        fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(path.join(externalGit, "main.ts"), "export function run() {}\n");
    fs.writeFileSync(path.join(nonGitPublished, "main.ts"), "export function secret() {}\n");
    for (const root of [externalGit, nonGitPublished]) {
        const publicationRoot = path.join(stateRoot, "publications", crypto.createHash("sha256").update(root).digest("hex"));
        const generation = path.join(publicationRoot, "generations", "pub");
        fs.mkdirSync(generation, { recursive: true });
        fs.writeFileSync(path.join(publicationRoot, "current.json"), JSON.stringify({ version: 1, publicationId: "pub" }));
        fs.writeFileSync(path.join(generation, "publication.json"), JSON.stringify({
            version: 2, id: "pub", canonicalRoot: root, createdAt: "2026-01-01T00:00:00.000Z",
            status: "partial", navigation: null, packageOwnership: false,
            policy: { profile: "default", customExtensions: [], customIgnorePatterns: [], effectiveIgnorePatterns: [], fileBasedIgnorePatterns: [], supportedExtensions: [".ts"], policyHash: "fixture", controlSignature: "fixture" },
            format: { indexFormatVersion: "test", embeddingIdentity: "test", relationshipVersion: "test" },
            vector: { collectionName: "fixture", indexedFiles: 0, totalChunks: 0 },
        }));
    }
    const runtimeConfig = { ...config(), stateRoot };
    const host = new SharedRuntimeHost(runtimeConfig, buildRuntimeIndexFingerprint(runtimeConfig, 1024), "cli");
    const policy = createSessionWorkspacePolicy({ roots: [workspace], homeDirectory: home, stateRoot, allowImplicitBroadContainerRoot: true });
    const session = host.createSession(policy, { autoIndexOnStart: false });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "automatic-policy", version: "1" });
    await session.connect(serverTransport);
    await client.connect(clientTransport);
    t.after(async () => { await client.close(); await session.shutdown(); await host.shutdown(); fs.rmSync(base, { recursive: true, force: true }); });

    const resources = (session as unknown as { resources: { toolContext: ToolContext } }).resources;
    t.mock.method(resources.toolContext.context, "getPublicationSourceCheckpoint", () => ({
        fileHashes: [["main.ts", "fixture"]],
    }) as never);
    const provider = host.getProviderRuntime();
    const sharedProviderContext = {
        context: resources.toolContext.context, syncManager: resources.toolContext.syncManager,
        runtimeFingerprint: resources.toolContext.runtimeFingerprint, capabilities: resources.toolContext.capabilities,
        reranker: null, runtimeOwnerGate: resources.toolContext.runtimeOwnerGate, readFileMaxBytes: resources.toolContext.readFileMaxBytes,
    };
    t.mock.method(provider, "requireToolContext", async () => sharedProviderContext);
    t.mock.method(provider, "getToolContextRole", () => "vector_only");
    const resolved = await resources.toolContext.providerRuntime!.requireToolContext("vector_only");
    assert.ok("toolHandlers" in resolved);
    const handlers = resolved.toolHandlers;
    const receivedPolicies: Array<typeof policy> = [];
    for (const method of ["handleCallGraph", "handleFileOutline"] as const) {
        const original = handlers[method].bind(handlers);
        t.mock.method(handlers, method, ((args: never, requestPolicy: typeof policy, ...rest: never[]) => {
            receivedPolicies.push(requestPolicy);
            return original(args, requestPolicy, ...rest);
        }) as typeof handlers[typeof method]);
    }
    for (const [name, args] of [
        ["call_graph", { path: externalGit, symbolRef: { file: "main.ts", symbolLabel: "run" } }],
        ["file_outline", { path: externalGit, file: "main.ts" }],
    ] as const) {
        const response = await client.callTool({ name, arguments: args });
        const payload = JSON.parse((response.content as Array<{ text: string }>)[0]!.text);
        assert.equal(payload.status, "requires_reindex");
        assert.equal(payload.path, externalGit);
        const received = receivedPolicies.shift();
        assert.ok(received, `${name} reached its provider-backed handler: ${JSON.stringify(response)}`);
        assert.equal(received.authorizePath(path.join(externalGit, "main.ts")).workspaceRoot, externalGit);
        // Warm publication on a non-Git dir is denied (published-read exception retired).
        const denied = await client.callTool({ name, arguments: { ...args, path: nonGitPublished } });
        assert.equal(JSON.parse((denied.content as Array<{ text: string }>)[0]!.text).code, "ROOT_NOT_AUTHORIZED");
    }
    const source = await client.callTool({ name: "read_file", arguments: { path: path.join(externalGit, "main.ts") } });
    assert.equal(source.isError, undefined, JSON.stringify(source));
    assert.match((source.content as Array<{ text: string }>)[0]!.text, /export function run/);
    const deniedSource = await client.callTool({ name: "read_file", arguments: { path: path.join(nonGitPublished, "main.ts") } });
    assert.equal(deniedSource.isError, true);
    assert.equal(JSON.parse((deniedSource.content as Array<{ text: string }>)[0]!.text).code, "ROOT_NOT_AUTHORIZED");

    const status = await client.callTool({ name: "manage_index", arguments: { action: "status", path: externalGit } });
    const statusPayload = JSON.parse((status.content as Array<{ text: string }>)[0]!.text);
    assert.equal(statusPayload.status, "requires_reindex");
    assert.equal(statusPayload.path, externalGit);

    // Clear stays launch-scoped in automatic mode: denied on ambient sibling Git repo.
    const deniedClear = await client.callTool({ name: "manage_index", arguments: { action: "clear", path: externalGit } });
    assert.equal(JSON.parse((deniedClear.content as Array<{ text: string }>)[0]!.text).code, "ROOT_NOT_AUTHORIZED");

    // Automatic reindex/create shares the same admission gate: admits sibling Git repo, denies non-Git warm dir.
    const reindexRequests: string[] = [];
    const createRequests: string[] = [];
    t.mock.method(provider, "requestAutomaticReindex", async (root: string) => { reindexRequests.push(root); return { outcome: "unavailable" }; });
    t.mock.method(provider, "requestAutomaticCreate", (root: string) => { createRequests.push(root); return true; });
    const readiness = (handlers as unknown as {
        trackedRootReadiness: {
            host: {
                requestAutomaticCreate(root: string): boolean;
                requestAutomaticReindex(root: string, reason: "requires_reindex"): Promise<unknown>;
            };
        };
    }).trackedRootReadiness;
    assert.equal(readiness.host.requestAutomaticCreate(nonGitPublished), false);
    assert.equal(readiness.host.requestAutomaticCreate(externalGit), true);
    assert.deepEqual(createRequests, [externalGit]);
    assert.deepEqual(await readiness.host.requestAutomaticReindex(nonGitPublished, "requires_reindex"), { outcome: "unavailable" });
    await readiness.host.requestAutomaticReindex(externalGit, "requires_reindex");
    await readiness.host.requestAutomaticReindex(workspace, "requires_reindex");
    assert.deepEqual(reindexRequests, [externalGit, workspace]);
});

test("two sessions may have different immutable workspace policies", async (t) => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "satori-session-policies-"));
    const previousStateRoot = process.env.SATORI_STATE_ROOT;
    process.env.SATORI_STATE_ROOT = stateRoot;
    const runtimeConfig = config();
    const host = new SharedRuntimeHost(
        runtimeConfig,
        buildRuntimeIndexFingerprint(runtimeConfig, 1024),
        "cli",
    );
    const policyA = createSessionWorkspacePolicy({
        roots: [path.join(stateRoot, "repo-a")],
        homeDirectory: os.homedir(),
        stateRoot,
    });
    const policyB = createSessionWorkspacePolicy({
        roots: [path.join(stateRoot, "repo-b")],
        homeDirectory: os.homedir(),
        stateRoot,
    });
    const sessionA = host.createSession(policyA);
    const sessionB = host.createSession(policyB);
    t.after(async () => {
        await sessionA.shutdown();
        await sessionB.shutdown();
        await host.shutdown();
        if (previousStateRoot === undefined) delete process.env.SATORI_STATE_ROOT;
        else process.env.SATORI_STATE_ROOT = previousStateRoot;
        fs.rmSync(stateRoot, { recursive: true, force: true });
    });
    const internalsA = sessionA as unknown as {
        resources: { toolContext: ToolContext };
    };
    const internalsB = sessionB as unknown as {
        resources: { toolContext: ToolContext };
    };
    assert.equal(internalsA.resources.toolContext.workspacePolicy, policyA);
    assert.equal(internalsB.resources.toolContext.workspacePolicy, policyB);
    assert.notEqual(
        internalsA.resources.toolContext.workspacePolicy,
        internalsB.resources.toolContext.workspacePolicy,
    );
    assert.ok(Object.isFrozen(policyA.roots));
    assert.ok(Object.isFrozen(policyB.roots));
    assert.throws(
        () => internalsA.resources.toolContext.workspacePolicy.authorizeRoot(
            path.join(stateRoot, "repo-b"),
        ),
        (error: unknown) => error instanceof WorkspaceAuthorizationError
            && error.code === "ROOT_NOT_AUTHORIZED",
    );
});

test("tool arguments cannot expand the session roots", async (t) => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "satori-session-immutable-"));
    const previousStateRoot = process.env.SATORI_STATE_ROOT;
    process.env.SATORI_STATE_ROOT = stateRoot;
    const runtimeConfig = config();
    const host = new SharedRuntimeHost(
        runtimeConfig,
        buildRuntimeIndexFingerprint(runtimeConfig, 1024),
        "cli",
    );
    const policy = createSessionWorkspacePolicy({
        roots: [path.join(stateRoot, "workspace")],
        homeDirectory: os.homedir(),
        stateRoot,
    });
    const session = host.createSession(policy);
    t.after(async () => {
        await session.shutdown();
        await host.shutdown();
        if (previousStateRoot === undefined) delete process.env.SATORI_STATE_ROOT;
        else process.env.SATORI_STATE_ROOT = previousStateRoot;
        fs.rmSync(stateRoot, { recursive: true, force: true });
    });
    const sessionPolicy = (session as unknown as {
        resources: { toolContext: ToolContext };
    }).resources.toolContext.workspacePolicy;
    // A tool-argument-shaped path outside every root stays unauthorized even
    // after the session is live: the policy cannot be mutated or expanded.
    assert.ok(Object.isFrozen(sessionPolicy));
    assert.ok(Object.isFrozen(sessionPolicy.roots));
    assert.throws(
        () => sessionPolicy.authorizePath("/etc/passwd"),
        (error: unknown) => error instanceof WorkspaceAuthorizationError
            && error.code === "ROOT_NOT_AUTHORIZED",
    );
    assert.throws(
        () => (sessionPolicy.roots as string[]).push("/etc"),
        TypeError,
    );
});

test("invalid JSON roots reject startup", () => {
    const invalid: Array<[NodeJS.ProcessEnv, RegExp]> = [
        [{ SATORI_SESSION_ROOTS_JSON: "{not json" }, /SATORI_SESSION_ROOTS_JSON/],
        [{ SATORI_SESSION_ROOTS_JSON: JSON.stringify([17]) }, /absolute/],
        [{ SATORI_SESSION_ROOTS_JSON: JSON.stringify(["relative/path"]) }, /absolute/],
        [{ SATORI_SESSION_ROOTS_JSON: JSON.stringify([]) }, /1-16/],
        [{ SATORI_SESSION_ROOTS_JSON: JSON.stringify(Array.from({ length: 17 }, () => "/tmp")) }, /1-16/],
    ];
    for (const [env, message] of invalid) {
        assert.throws(
            () => createSessionWorkspacePolicyFromEnv(env),
            (error: unknown) => error instanceof WorkspaceAuthorizationError
                && error.code === "INVALID_WORKSPACE_ROOT"
                && message.test(error.message),
        );
    }
});

test("direct stdio binds the environment-derived policy before tool execution", async (t) => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "satori-stdio-policy-"));
    const workspace = path.join(stateRoot, "workspace");
    const previousStateRoot = process.env.SATORI_STATE_ROOT;
    const previousRoots = process.env.SATORI_SESSION_ROOTS_JSON;
    process.env.SATORI_STATE_ROOT = stateRoot;
    process.env.SATORI_SESSION_ROOTS_JSON = JSON.stringify([workspace]);
    const runtimeConfig = config();
    const server = new ContextMcpServer(
        runtimeConfig,
        buildRuntimeIndexFingerprint(runtimeConfig, 1024),
        "cli",
    );
    t.after(async () => {
        await server.shutdown();
        if (previousStateRoot === undefined) delete process.env.SATORI_STATE_ROOT;
        else process.env.SATORI_STATE_ROOT = previousStateRoot;
        if (previousRoots === undefined) delete process.env.SATORI_SESSION_ROOTS_JSON;
        else process.env.SATORI_SESSION_ROOTS_JSON = previousRoots;
        fs.rmSync(stateRoot, { recursive: true, force: true });
    });
    const sessionPolicy = (server as unknown as {
        session: { resources: { toolContext: ToolContext } };
    }).session.resources.toolContext.workspacePolicy;
    assert.equal(sessionPolicy.roots.length, 1);
    assert.equal(
        sessionPolicy.authorizePath(path.join(workspace, "src", "main.ts")).relativePath,
        "src/main.ts",
    );
    assert.throws(
        () => sessionPolicy.authorizePath("/etc/passwd"),
        (error: unknown) => error instanceof WorkspaceAuthorizationError
            && error.code === "ROOT_NOT_AUTHORIZED",
    );
});

test("direct stdio and shared runtime resolve roots identically", () => {
    const roots = [
        path.join(os.tmpdir(), "satori-workspace-one"),
        path.join(os.tmpdir(), "satori-workspace-two"),
    ];
    const env = { SATORI_SESSION_ROOTS_JSON: JSON.stringify(roots) };
    assert.deepEqual(resolveSessionWorkspaceRoots(env), roots);
    const policy = createSessionWorkspacePolicyFromEnv(env);
    assert.deepEqual([...policy.roots].sort(), [...roots].sort());
    // No env variable: every session falls back to the process working
    // directory, identical for direct stdio and the shared runtime launcher.
    assert.deepEqual(resolveSessionWorkspaceRoots({}), [process.cwd()]);
});

test("shared-runtime-client warm-attach import graph stays isolated from server, config, and core barrel", () => {
    const serverDir = path.dirname(fileURLToPath(import.meta.url));
    const visited = new Set<string>();
    const queue = [path.join(serverDir, "shared-runtime-client.ts")];
    const externalSpecifiers = new Set<string>();

    while (queue.length > 0) {
        const current = queue.shift()!;
        if (visited.has(current)) continue;
        visited.add(current);
        const source = fs.readFileSync(current, "utf8");
        for (const match of source.matchAll(/^\s*import\s+(?:type\s+)?[\s\S]*?\s+from\s+["']([^"']+)["'];/gm)) {
            const specifier = match[1]!;
            if (specifier.startsWith(".")) {
                const resolved = path.resolve(path.dirname(current), specifier.replace(/\.js$/, ".ts"));
                queue.push(resolved);
            } else {
                externalSpecifiers.add(specifier);
            }
        }
    }

    const srcRoot = path.resolve(serverDir, "..");
    const relativeVisited = [...visited].map((file) => path.relative(srcRoot, file).replace(/\\/g, "/"));
    assert.equal(relativeVisited.includes("server/shared-runtime.ts"), false);
    assert.equal(relativeVisited.includes("config.ts"), false);
    assert.equal(relativeVisited.includes("core/session-workspace-policy.ts"), false);
    assert.equal(externalSpecifiers.has("@modelcontextprotocol/server"), false);
    assert.equal(externalSpecifiers.has("@satori-code/core"), false);
    assert.equal(externalSpecifiers.has("@satori-code/core/integration"), false);
    assert.equal(externalSpecifiers.has("@satori-code/core/file-lock"), true);
});

test("runtime activity includes local sync lifecycle operations", async (t) => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "satori-shared-sync-activity-"));
    const previousStateRoot = process.env.SATORI_STATE_ROOT;
    process.env.SATORI_STATE_ROOT = stateRoot;
    const runtimeConfig = config();
    const host = new SharedRuntimeHost(
        runtimeConfig,
        buildRuntimeIndexFingerprint(runtimeConfig, 1024),
        "cli",
    );
    t.after(async () => {
        await host.shutdown();
        if (previousStateRoot === undefined) delete process.env.SATORI_STATE_ROOT;
        else process.env.SATORI_STATE_ROOT = previousStateRoot;
        fs.rmSync(stateRoot, { recursive: true, force: true });
    });
    const localSyncManager = (host as unknown as {
        localSyncManager: {
            ensureFreshness(
                root: string,
                thresholdMs: number,
                options: { skipIgnoreControlCheck: boolean },
            ): Promise<unknown>;
            getActiveLifecycleOperationCount(): number;
            stopBackgroundSync(): void;
            syncCodebase(root: string): Promise<unknown>;
        };
    }).localSyncManager;
    localSyncManager.stopBackgroundSync();
    let releaseSync!: () => void;
    const syncGate = new Promise<void>((resolve) => { releaseSync = resolve; });
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    t.mock.method(localSyncManager, "syncCodebase", async () => {
        markStarted();
        await syncGate;
        return { mode: "synced" };
    });

    assert.deepEqual(host.getActivity(), { sessions: 0, operations: 0 });

    const sync = localSyncManager.ensureFreshness("/repo", 0, { skipIgnoreControlCheck: true });
    await started;
    assert.equal(localSyncManager.getActiveLifecycleOperationCount(), 1);
    assert.deepEqual(
        host.getActivity(),
        { sessions: 0, operations: 1 },
        "an in-flight local sync is visible as a runtime operation",
    );

    releaseSync();
    await sync;
    assert.equal(localSyncManager.getActiveLifecycleOperationCount(), 0);
    assert.deepEqual(host.getActivity(), { sessions: 0, operations: 0 });
});

test("session ToolHandlers and localHandlers wire reclaimIdleMemoryForMutation to ProviderRuntime", async (t) => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "satori-shared-reclaim-"));
    const previousStateRoot = process.env.SATORI_STATE_ROOT;
    process.env.SATORI_STATE_ROOT = stateRoot;
    const runtimeConfig = config();
    const host = new SharedRuntimeHost(
        runtimeConfig,
        buildRuntimeIndexFingerprint(runtimeConfig, 1024),
        "cli",
    );
    t.after(async () => {
        await host.shutdown();
        if (previousStateRoot === undefined) delete process.env.SATORI_STATE_ROOT;
        else process.env.SATORI_STATE_ROOT = previousStateRoot;
        fs.rmSync(stateRoot, { recursive: true, force: true });
    });

    let reclaimCalls = 0;
    const providerRuntime = host.getProviderRuntime();
    const resources = host.createSessionResources(
        host.createSearchContinuationCoordinator(),
        createSessionWorkspacePolicy({
            roots: [path.join(stateRoot, "workspace")],
            homeDirectory: os.homedir(),
            stateRoot,
        }),
    );

    t.mock.method(providerRuntime, "requireToolContext", async () => ({
        context: resources.toolContext.context,
        syncManager: resources.toolContext.syncManager,
        runtimeFingerprint: resources.toolContext.runtimeFingerprint,
        capabilities: resources.toolContext.capabilities,
        reranker: null,
        runtimeOwnerGate: resources.toolContext.runtimeOwnerGate,
        readFileMaxBytes: resources.toolContext.readFileMaxBytes,
    }));

    t.mock.method(providerRuntime, "getToolContextRole", () => "embedding_vector");
    const sessionContext = await resources.providerRuntime.requireToolContext("embedding_vector");
    assert.ok("toolHandlers" in sessionContext);

    for (const handlers of [sessionContext.toolHandlers, resources.localHandlers]) {
        const controller = new AbortController();
        t.mock.method(providerRuntime, "reclaimIdleMemoryForMutation", async () => {
            reclaimCalls += 1;
            controller.abort(new Error("aborted_after_reclaim"));
        });
        const runner = (handlers as unknown as {
            manageIndexingHandlers: {
                createSupervisedCandidateRunner: (
                    execution: { id: string; signal: AbortSignal },
                    action: "create" | "reindex",
                ) => (input: Record<string, unknown>) => Promise<unknown>;
            };
        }).manageIndexingHandlers.createSupervisedCandidateRunner(
            { id: "op-session-reclaim", signal: controller.signal },
            "create",
        );

        await assert.rejects(
            runner({
                codebasePath: path.join(stateRoot, "workspace"),
                forceReindex: false,
                indexPolicy: {},
                deferPartialPublication: false,
                onSourceScanCompleted: () => undefined,
                onProgress: () => undefined,
            }),
            /aborted_after_reclaim/,
        );
    }

    assert.equal(reclaimCalls, 2);
});

test("concurrent McpSession.shutdown callers join one active-operation drain", async (t) => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "satori-concurrent-shutdown-"));
    const previousStateRoot = process.env.SATORI_STATE_ROOT;
    process.env.SATORI_STATE_ROOT = stateRoot;
    const runtimeConfig = config();
    const host = new SharedRuntimeHost(
        runtimeConfig,
        buildRuntimeIndexFingerprint(runtimeConfig, 1024),
        "cli",
    );
    const connected = await connectClient(host, "concurrent-shutdown", stateRoot);
    const originalTool = toolRegistry.manage_index!;
    let releaseOperation!: () => void;
    const operationGate = new Promise<void>((resolve) => { releaseOperation = resolve; });
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    toolRegistry.manage_index = {
        ...originalTool,
        execute: async () => {
            markStarted();
            await operationGate;
            return { content: [{ type: "text", text: "{}" }] };
        },
    };
    t.after(async () => {
        releaseOperation();
        toolRegistry.manage_index = originalTool;
        await connected.client.close().catch(() => undefined);
        await connected.session.shutdown();
        await host.shutdown();
        if (previousStateRoot === undefined) delete process.env.SATORI_STATE_ROOT;
        else process.env.SATORI_STATE_ROOT = previousStateRoot;
        fs.rmSync(stateRoot, { recursive: true, force: true });
    });

    const call = connected.client.callTool({
        name: "manage_index",
        arguments: { action: "status", path: stateRoot },
    }).catch(() => undefined);
    await started;

    let firstDone = false;
    let secondDone = false;
    const first = connected.session.shutdown().then(() => { firstDone = true; });
    const second = connected.session.shutdown().then(() => { secondDone = true; });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(firstDone, false);
    assert.equal(secondDone, false);

    releaseOperation();
    await Promise.all([call, first, second]);
    assert.equal(firstDone, true);
    assert.equal(secondDone, true);
    assert.deepEqual(host.getActivity(), { sessions: 0, operations: 0 });
});

test("aborting a session waiting on shared provider bootstrap settles immediately without cancelling peer bootstrap", async (t) => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "satori-abort-bootstrap-wait-"));
    const previousStateRoot = process.env.SATORI_STATE_ROOT;
    process.env.SATORI_STATE_ROOT = stateRoot;
    const runtimeConfig = {
        ...config(),
        vectorDbPath: path.join(stateRoot, "vector", "native"),
    };
    const host = new SharedRuntimeHost(
        runtimeConfig,
        buildRuntimeIndexFingerprint(runtimeConfig, 256),
        "cli",
    );
    const first = await connectClient(host, "waiter-aborted", stateRoot);
    const second = await connectClient(host, "waiter-peer", stateRoot);
    const providerRuntime = host.getProviderRuntime() as unknown as {
        createRuntime(requireEmbedding: boolean): Promise<ToolContext>;
    };
    const originalCreateRuntime = providerRuntime.createRuntime.bind(providerRuntime);
    let releaseBootstrap!: () => void;
    const bootstrapGate = new Promise<void>((resolve) => { releaseBootstrap = resolve; });
    let markBootstrapStarted!: () => void;
    const bootstrapStarted = new Promise<void>((resolve) => { markBootstrapStarted = resolve; });
    let bootstrapCount = 0;
    providerRuntime.createRuntime = async () => {
        bootstrapCount += 1;
        markBootstrapStarted();
        await bootstrapGate;
        const firstResources = (first.session as unknown as { resources: { toolContext: ToolContext } }).resources;
        return firstResources.toolContext;
    };
    t.after(async () => {
        releaseBootstrap();
        providerRuntime.createRuntime = originalCreateRuntime;
        await first.client.close().catch(() => undefined);
        await first.session.shutdown();
        await second.client.close().catch(() => undefined);
        await second.session.shutdown();
        await host.shutdown();
        if (previousStateRoot === undefined) delete process.env.SATORI_STATE_ROOT;
        else process.env.SATORI_STATE_ROOT = previousStateRoot;
        fs.rmSync(stateRoot, { recursive: true, force: true });
    });

    const firstResources = (first.session as unknown as { resources: { toolContext: ToolContext } }).resources;
    const secondResources = (second.session as unknown as { resources: { toolContext: ToolContext } }).resources;
    const controller = new AbortController();
    const firstWait = firstResources.toolContext.providerRuntime!.requireToolContext(
        "embedding_vector",
        { signal: controller.signal },
    );
    const secondWait = secondResources.toolContext.providerRuntime!.requireToolContext("embedding_vector");
    await bootstrapStarted;

    controller.abort(new Error("caller_aborted"));
    await assert.rejects(firstWait, /caller_aborted/);
    assert.equal(bootstrapCount, 1);

    releaseBootstrap();
    const peerContext = await secondWait;
    assert.equal("code" in peerContext, false);
    assert.equal(bootstrapCount, 1);
});

function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => { resolve = done; });
    return { promise, resolve };
}

test("aborting CodeMode stops queued calls and keeps the session operation until nested work drains", { timeout: 10_000 }, async (t) => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "satori-codemode-drain-"));
    const runtimeConfig = { ...config(), stateRoot };
    const host = new SharedRuntimeHost(runtimeConfig, buildRuntimeIndexFingerprint(runtimeConfig, 1024), "host");
    const { client, session } = await connectClient(host, "codemode-drain", stateRoot);
    const abort = new AbortController();
    const gate = deferred();
    const started = deferred();
    const cancelled = deferred();
    const calls: unknown[] = [];
    t.mock.method(toolRegistry.read_file, "execute", async (args: unknown, ctx: ToolContext) => {
        calls.push(args);
        if (calls.length === 4) {
            ctx.requestSignal?.addEventListener("abort", cancelled.resolve, { once: true });
            started.resolve();
        }
        await gate.promise;
        return { content: [{ type: "text", text: "{}" }] };
    });
    t.after(async () => {
        gate.resolve();
        await client.close();
        await session.shutdown();
        await host.shutdown();
        fs.rmSync(stateRoot, { recursive: true, force: true });
    });

    const call = client.callTool({
        name: "run_script",
        arguments: { code: "await Promise.all(Array.from({length: 8}, (_, id) => tools.read_file({id})));" },
    }, { signal: abort.signal });
    const rejected = assert.rejects(call);
    await started.promise;
    abort.abort();
    await cancelled.promise;
    await rejected;
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(host.getActivity(), { sessions: 1, operations: 1 });

    const drained = deferred();
    const unsubscribe = host.subscribeActivity(() => {
        if (host.getActivity().operations === 0) drained.resolve();
    });
    try {
        gate.resolve();
        await drained.promise;
    } finally {
        unsubscribe();
    }
    assert.deepEqual(calls, [{ id: 0 }, { id: 1 }, { id: 2 }, { id: 3 }]);
    const reused = await client.callTool({ name: "run_script", arguments: { code: "return 42;" } });
    assert.deepEqual(reused.content, [{ type: "text", text: "42" }]);
});

test("SharedRuntimeSession scopes CodeMode store and downstream pool to the session and releases both on shutdown", async (t) => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "satori-codemode-session-state-"));
    const configPath = path.join(stateRoot, "servers.json");
    const runtimeConfig: ContextMcpConfig = {
        ...config(),
        stateRoot,
        codeMode: { enabled: true, compact: false, configPath },
    };
    const host = new SharedRuntimeHost(runtimeConfig, buildRuntimeIndexFingerprint(runtimeConfig, 1024), "host");
    const { client, session } = await connectClient(host, "codemode-session-state", stateRoot);
    const contexts: ToolContext[] = [];
    t.mock.method(toolRegistry.run_script, "execute", async (_args: unknown, ctx: ToolContext) => {
        contexts.push(ctx);
        return { content: [{ type: "text", text: "ok" }] };
    });
    t.after(async () => {
        await client.close();
        await session.shutdown();
        await host.shutdown();
        fs.rmSync(stateRoot, { recursive: true, force: true });
    });

    const first = await client.callTool({ name: "run_script", arguments: { code: "store('x', 1)" } });
    const second = await client.callTool({ name: "run_script", arguments: { code: "return load('x')" } });
    assert.equal(first.isError, undefined, JSON.stringify(first));
    assert.equal(second.isError, undefined, JSON.stringify(second));
    assert.equal(contexts.length, 2);
    const firstContext = contexts[0]!;
    const secondContext = contexts[1]!;
    assert.ok(firstContext.codeModeStore, "run_script must receive a session-scoped codeModeStore");
    assert.equal(firstContext.codeModeStore, secondContext.codeModeStore);
    assert.ok(firstContext.codeModeDownstreamPool, "run_script must receive a session-scoped downstream client pool");
    assert.equal(firstContext.codeModeDownstreamPool, secondContext.codeModeDownstreamPool);

    const store = firstContext.codeModeStore;
    store.answer = 42;
    const pool = firstContext.codeModeDownstreamPool;
    const close = t.mock.method(pool, "close");
    await client.close();
    await session.shutdown();
    assert.equal(close.mock.callCount(), 1);
    assert.deepEqual(Object.keys(store), []);
    assert.equal(store.answer, undefined);
});

test("sequential run_script calls on one session share store() and load() state", async (t) => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "satori-codemode-store-"));
    const runtimeConfig = { ...config(), stateRoot };
    const host = new SharedRuntimeHost(runtimeConfig, buildRuntimeIndexFingerprint(runtimeConfig, 1024), "host");
    const { client, session } = await connectClient(host, "codemode-store", stateRoot);
    t.after(async () => {
        await client.close();
        await session.shutdown();
        await host.shutdown();
        fs.rmSync(stateRoot, { recursive: true, force: true });
    });

    const stored = await client.callTool({
        name: "run_script",
        arguments: { code: 'store("x", 7); return "stored";' },
    });
    assert.equal(stored.isError, undefined, JSON.stringify(stored));
    const loaded = await client.callTool({ name: "run_script", arguments: { code: 'return load("x");' } });
    assert.equal(loaded.isError, undefined, JSON.stringify(loaded));
    assert.deepEqual(loaded.content, [{ type: "text", text: "7" }]);
});

test("MCP boundary receipts correlate errors and successful calls to the exact advertised catalog", async (t) => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "satori-invocation-receipt-"));
    const cfg = { ...config(), stateRoot, autoIndexWorkspace: false };
    const host = new SharedRuntimeHost(cfg, buildRuntimeIndexFingerprint(cfg, 1024), "cli");
    const { client, session } = await connectClient(host, "invocation-receipt", stateRoot);
    t.after(async () => {
        await client.close();
        await session.shutdown();
        await host.shutdown();
        fs.rmSync(stateRoot, { recursive: true, force: true });
    });
    const catalog = await client.listTools();
    const expectedHash = crypto.createHash("sha256").update(JSON.stringify(catalog.tools)).digest("hex").slice(0, 12);
    const receipts: Record<string, unknown>[] = [];
    const write = process.stderr.write.bind(process.stderr);
    t.mock.method(process.stderr, "write", (chunk: string | Uint8Array, ...rest: unknown[]) => {
        const text = String(chunk);
        if (text.startsWith("[TELEMETRY] ")) {
            receipts.push(JSON.parse(text.slice("[TELEMETRY] ".length)));
            return true;
        }
        return Reflect.apply(write, process.stderr, [chunk, ...rest]) as boolean;
    });
    const transportId = "12345678-1234-4234-9234-123456789abc";
    const responses = await Promise.all([
        client.callTool({ name: "search_codebase", arguments: { path: path.join(stateRoot, "workspace") }, _meta: { "webharness/call-id": transportId } }),
        client.callTool({ name: "search_codebase", arguments: { path: path.join(stateRoot, "forbidden"), query: "private query" }, _meta: { "webharness/call-id": transportId } }),
        client.callTool({ name: "list_codebases", arguments: {} }),
    ]);
    const ids = new Set<string>();
    for (const response of responses) {
        const id = response._meta?.["satori/request_id"];
        assert.equal(typeof id, "string");
        assert.match(String(id), /^[A-Za-z0-9_-]{22}$/);
        ids.add(String(id));
        const matches = receipts.filter(row => row.request_id === id);
        assert.equal(matches.length, 1);
        const row = matches[0]!;
        assert.equal(row.tools_catalog_sha256, expectedHash);
        assert.equal(row.index_schema_version, buildRuntimeIndexFingerprint(cfg, 1024).schemaVersion);
        assert.ok(Number(row.completed_at_ms) >= Number(row.dispatched_at_ms));
        assert.equal(row.raw_bytes, response.content.reduce((n, c) => n + (c.type === "text" ? Buffer.byteLength(c.text, "utf8") : 0), 0));
        assert.equal(row.visible_at_ms, undefined);
        assert.equal(row.visible_bytes, undefined);
        assert.equal(row.host_truncated, undefined);
        assert.ok(!JSON.stringify(row).includes("private query"));
    }
    assert.equal(ids.size, 3);
    assert.equal(responses[0]!.isError, true);
    assert.equal(responses[1]!.isError, true);
    const deniedText = responses[1]!.content[0]!;
    assert.equal(deniedText.type, "text");
    if (deniedText.type === "text") {
        const denied = JSON.parse(deniedText.text);
        assert.equal(denied.meta.request_id, responses[1]!._meta?.["satori/request_id"]);
        assert.equal(denied.code, "ROOT_NOT_AUTHORIZED");
    }
    assert.equal(receipts.filter(row => row.transport_request_id === transportId).length, 2);
});

test("SharedRuntimeSession normalizes casing aliases and stringified ints while failing closed on conflicting keys", async (t) => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "satori-shared-norm-"));
    const cfg = { ...config(), stateRoot, autoIndexWorkspace: false };
    const host = new SharedRuntimeHost(cfg, buildRuntimeIndexFingerprint(cfg, 1024), "cli");
    const { client, session } = await connectClient(host, "input-normalization", stateRoot);
    t.after(async () => {
        await client.close();
        await session.shutdown();
        await host.shutdown();
        fs.rmSync(stateRoot, { recursive: true, force: true });
    });

    // Aliased camelCase + stringified int keys pass Zod schema validation and reach downstream authorization/file checks.
    const aliased = await client.callTool({
        name: "read_file",
        arguments: {
            path: path.join(stateRoot, "workspace", "missing.ts"),
            startLine: "1",
            endLine: "5",
        },
    });
    assert.equal(aliased.isError, true);
    const aliasedText = aliased.content[0]!;
    assert.equal(aliasedText.type, "text");
    if (aliasedText.type === "text") {
        assert.doesNotMatch(aliasedText.text, /Invalid arguments for 'read_file'/);
        assert.doesNotMatch(aliasedText.text, /startLine|endLine/);
    }

    // Conflicting dual-case keys fail closed immediately before execution.
    const conflict = await client.callTool({
        name: "read_file",
        arguments: {
            path: path.join(stateRoot, "workspace", "missing.ts"),
            start_line: 1,
            startLine: 2,
        },
    });
    assert.equal(conflict.isError, true);
    const conflictText = conflict.content[0]!;
    assert.equal(conflictText.type, "text");
    if (conflictText.type === "text") {
        assert.match(conflictText.text, /Invalid arguments for 'read_file'/);
        assert.match(conflictText.text, /conflicting values/i);
    }
});

test("v1 acceptance: one direct MCP session auto-indexes cold sibling Git repo, then denies fresh search and open cursors after switching to approved_only", async (t) => {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "satori-v1-acceptance-")));
    const home = path.join(base, "home");
    const stateRoot = path.join(home, ".satori");
    const webharness = path.join(home, "repo", "webharness");
    const gemini = path.join(home, "repo", "gemini-autopilot");
    fs.mkdirSync(path.join(webharness, ".git"), { recursive: true });
    fs.mkdirSync(path.join(gemini, ".git"), { recursive: true });
    fs.mkdirSync(path.join(gemini, "src"), { recursive: true });
    fs.writeFileSync(path.join(gemini, "src", "autopilot.ts"), "export function dispatchTurn() { return 1; }\n");
    fs.mkdirSync(stateRoot, { recursive: true });

    const runtimeConfig = { ...config(), stateRoot, executionProfile: "offline" as const, autoIndexWorkspace: true };
    const host = new SharedRuntimeHost(runtimeConfig, buildRuntimeIndexFingerprint(runtimeConfig, 1024), "cli");
    const policy = createSessionWorkspacePolicy({
        roots: [webharness],
        homeDirectory: home,
        stateRoot,
        allowImplicitBroadContainerRoot: true,
    });
    const session = host.createSession(policy, { autoIndexOnStart: false });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "v1-acceptance", version: "1" });
    await session.connect(serverTransport);
    await client.connect(clientTransport);
    t.after(async () => {
        await client.close();
        await session.shutdown();
        await host.shutdown();
        fs.rmSync(base, { recursive: true, force: true });
    });

    assert.match(client.getInstructions() ?? "", /pass its absolute path to search_codebase on the same connection/);
    assert.match(client.getInstructions() ?? "", /ROOT_NOT_AUTHORIZED, report the blocked path/);
    const { tools } = await client.listTools();
    const searchTool = tools.find(({ name }) => name === "search_codebase")!;
    assert.match(searchTool.description ?? "", /Switch repositories by passing the new absolute path/);
    const searchProperties = searchTool.inputSchema.properties as Record<string, { description?: string }>;
    assert.match(searchProperties.path!.description ?? "", /Eligible unindexed Git repositories can auto-index/);

    const emptyList = await client.callTool({ name: "list_codebases", arguments: {} });
    assert.match((emptyList.content as Array<{ text: string }>)[0]!.text, /call search_codebase directly/);

    const resources = (session as unknown as {
        continuationCoordinator: {
            store(owner: unknown, input: unknown): { status: string; handle?: string };
        };
        resources: { toolContext: ToolContext };
    });
    const provider = host.getProviderRuntime();
    const sharedProviderContext = {
        context: resources.resources.toolContext.context,
        syncManager: resources.resources.toolContext.syncManager,
        runtimeFingerprint: resources.resources.toolContext.runtimeFingerprint,
        capabilities: resources.resources.toolContext.capabilities,
        reranker: null,
        runtimeOwnerGate: resources.resources.toolContext.runtimeOwnerGate,
        readFileMaxBytes: resources.resources.toolContext.readFileMaxBytes,
    };
    t.mock.method(provider, "requireToolContext", async () => sharedProviderContext);
    t.mock.method(provider, "getToolContextRole", () => "vector_only");

    // 1. Cold sibling Git repo under $HOME: search_codebase triggers automatic create with zero prompts.
    const autoCreateCalls: string[] = [];
    t.mock.method(provider, "requestAutomaticCreate", (root: string) => {
        autoCreateCalls.push(root);
        return true;
    });
    const coldStatus = await client.callTool({
        name: "manage_index",
        arguments: { action: "status", path: gemini },
    });
    const coldStatusPayload = JSON.parse((coldStatus.content as Array<{ text: string }>)[0]!.text);
    assert.equal(coldStatusPayload.status, "not_indexed");
    assert.match(coldStatusPayload.message, /Try search_codebase with this path/);
    assert.deepEqual(autoCreateCalls, []);
    const coldSearch = await client.callTool({
        name: "search_codebase",
        arguments: { path: gemini, query: "\"dispatchTurn\"" },
    });
    const coldPayload = JSON.parse((coldSearch.content as Array<{ text: string }>)[0]!.text);
    assert.deepEqual(autoCreateCalls, [gemini]);
    assert.equal(coldPayload.status, "not_ready");
    assert.equal(coldPayload.reason, "indexing");
    assert.ok(coldPayload.retryAfterMs > 0);
    assert.match(coldPayload.message, /retry search_codebase/);

    // Destructive clear on ambient sibling repo is denied in automatic mode.
    const deniedClear = await client.callTool({
        name: "manage_index",
        arguments: { action: "clear", path: gemini },
    });
    assert.equal(deniedClear.isError, true);
    assert.equal(JSON.parse((deniedClear.content as Array<{ text: string }>)[0]!.text).code, "ROOT_NOT_AUTHORIZED");

    // 2. Publish gemini and open a live continuation cursor on the same MCP session.
    const resolvedProvider = await resources.resources.toolContext.providerRuntime!.requireToolContext("vector_only");
    assert.ok("toolHandlers" in resolvedProvider);
    const coordinator = (resolvedProvider.toolHandlers as unknown as {
        searchRequestCoordinator: {
            preparedRead: { isPublicationAdmitted: () => Promise<boolean> };
        };
    }).searchRequestCoordinator;
    t.mock.method(coordinator.preparedRead, "isPublicationAdmitted", async () => true);

    const publication = {
        id: "pub-gemini",
        publication: {
            version: 2,
            id: "pub-gemini",
            canonicalRoot: gemini,
            createdAt: "2026-12-11T00:00:00.000Z",
            status: "complete",
            navigation: null,
            packageOwnership: false,
            policy: {
                profile: "default",
                customExtensions: [],
                customIgnorePatterns: [],
                effectiveIgnorePatterns: [],
                fileBasedIgnorePatterns: [],
                supportedExtensions: [".ts"],
                policyHash: "policy-gemini",
                controlSignature: "sig-gemini",
            },
            format: { indexFormatVersion: "test", embeddingIdentity: "test", relationshipVersion: "test" },
            vector: { collectionName: "col-gemini", indexedFiles: 1, totalChunks: 2 },
        },
    } as unknown as FrozenSearchResultSet["publication"];
    const orderedResults = [
        {
            target: { file: "src/autopilot.ts", span: { startLine: 1, endLine: 1 } },
            symbolLabel: "dispatchTurn",
            score: 0.9,
        },
        {
            target: { file: "src/autopilot.ts", span: { startLine: 1, endLine: 1 } },
            symbolLabel: "dispatchTurnSecond",
            score: 0.8,
        },
    ] as unknown as FrozenSearchResultSet["orderedResults"];
    const recommendedActions: FrozenSearchResultSet["recommendedActions"] = [null, null];
    const queryPolicyDigest = `q:${SEARCH_DISCLOSURE_POLICY_VERSION}`;
    const rankedSetBinding = buildSearchRankedSetBinding({
        queryPolicyDigest,
        rankingPolicyIdentity: resolveSearchRankingPolicyIdentity({ orderAuthority: "retrieval_order" }),
        disclosurePolicyVersion: SEARCH_DISCLOSURE_POLICY_VERSION,
        publicationIdentity: {
            publicationId: publication.id,
            collectionName: "col-gemini",
            policyHash: "policy-gemini",
            navigation: { status: "not_bound" },
        },
        rerankerIdentity: { kind: "deterministic_baseline", policy: "B" },
        rerankerProjectionIdentity: "not_applicable",
        rerankerRequestIdentity: null,
        orderedResults,
        recommendedActions,
    });
    const stored = resources.continuationCoordinator.store(coordinator, {
        value: {
            canonicalRoot: gemini,
            publication,
            queryPolicyDigest,
            rankedSetBinding,
            responseByteLimit: 32_000,
            pageSize: 1,
            baseEnvelope: {
                query: "dispatchTurn",
                scope: "runtime",
                rankedSetDigest: rankedSetBinding.rankedSetDigest,
            },
            orderedResults,
            recommendedActions,
        },
        nextOffset: 0,
        reservedReplayBytes: 32_000,
        nowMs: Date.now(),
    });
    assert.equal(stored.status, "stored");
    const handle = stored.handle!;

    // Page 0 succeeds while in automatic mode.
    const page0 = await client.callTool({
        name: "continue_search",
        arguments: { cursor: `${handle}:0` },
    });
    assert.equal(page0.isError, undefined, JSON.stringify(page0));

    // 3. Switch live to literal approved_only (approving only webharness).
    const policyPath = path.join(stateRoot, SATORI_WORKSPACE_POLICY_FILENAME);
    fs.writeFileSync(policyPath, JSON.stringify({
        version: SATORI_WORKSPACE_POLICY_VERSION,
        mode: "approved_only",
        approvedRoots: [webharness],
    }));

    // Fresh search on gemini is immediately denied on the same connection.
    const freshDenied = await client.callTool({
        name: "search_codebase",
        arguments: { path: gemini, query: "\"dispatchTurn\"" },
    });
    assert.equal(freshDenied.isError, true);
    const freshDenial = JSON.parse((freshDenied.content as Array<{ text: string }>)[0]!.text);
    assert.equal(freshDenial.code, "ROOT_NOT_AUTHORIZED");
    assert.equal(freshDenial.path, gemini);
    assert.match(freshDenial.message, /ask the user to approve access/);

    // Existing gemini cursor (same-offset replay and next offset) is immediately denied and evicted.
    const replayDenied = await client.callTool({
        name: "continue_search",
        arguments: { cursor: `${handle}:0` },
    });
    assert.equal(replayDenied.isError, true);
    const replayDenial = JSON.parse((replayDenied.content as Array<{ text: string }>)[0]!.text);
    assert.equal(replayDenial.code, "ROOT_NOT_AUTHORIZED");
    assert.equal(replayDenial.path, gemini);
    assert.match(replayDenial.message, /ask the user to approve access/);

    // Literal approved_only with empty list also denies the launch repo and skips startup auto-index cleanly.
    fs.writeFileSync(policyPath, JSON.stringify({
        version: SATORI_WORKSPACE_POLICY_VERSION,
        mode: "approved_only",
        approvedRoots: [],
    }));
    const launchDenied = await client.callTool({
        name: "search_codebase",
        arguments: { path: webharness, query: "\"dispatchTurn\"" },
    });
    assert.equal(launchDenied.isError, true);
    assert.equal(JSON.parse((launchDenied.content as Array<{ text: string }>)[0]!.text).code, "ROOT_NOT_AUTHORIZED");
    await assert.doesNotReject(() => host.indexWorkspaceRoots(policy));

    // 4. Malformed policy file fails closed on both repos.
    fs.writeFileSync(policyPath, "{corrupt");
    const malformedDenied = await client.callTool({
        name: "search_codebase",
        arguments: { path: webharness, query: "\"dispatchTurn\"" },
    });
    assert.equal(malformedDenied.isError, true);
    assert.equal(JSON.parse((malformedDenied.content as Array<{ text: string }>)[0]!.text).code, "INVALID_WORKSPACE_ROOT");
});
