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
    SharedRuntimeHost,
    createSessionWorkspacePolicyFromEnv,
    resolveSessionWorkspaceRoots,
} from "./shared-runtime.js";
import { ContextMcpServer } from "./start-server.js";

function config(): ContextMcpConfig {
    return {
        name: "satori-shared-runtime-test",
        version: "1.0.0",
        stateRoot: path.join(os.tmpdir(), "satori-test-state-root"),
        executionProfile: "connected",
        networkPolicy: { kind: "remote-allowed" },
        vectorStoreProvider: "Milvus",
        milvusEndpoint: "localhost:19530",
        encoderProvider: "VoyageAI",
        encoderModel: "voyage-code-3",
        encoderOutputDimension: 1024,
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
        voyageKey: "test-key",
        milvusEndpoint: "http://127.0.0.1:19530",
    };
    const host = new SharedRuntimeHost(
        runtimeConfig,
        buildRuntimeIndexFingerprint(runtimeConfig, 1024),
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

test("published reads retain request policy through session and provider resolution", async (t) => {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "satori-session-published-")));
    const stateRoot = path.join(base, "state");
    const workspace = path.join(base, "workspace");
    const external = path.join(base, "external");
    const sibling = path.join(base, "unindexed");
    for (const dir of [workspace, external, sibling]) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(external, "main.ts"), "export function run() {}\n");
    const publicationRoot = path.join(stateRoot, "publications", crypto.createHash("sha256").update(external).digest("hex"));
    const generation = path.join(publicationRoot, "generations", "pub");
    fs.mkdirSync(generation, { recursive: true });
    fs.writeFileSync(path.join(publicationRoot, "current.json"), JSON.stringify({ version: 1, publicationId: "pub" }));
    fs.writeFileSync(path.join(generation, "publication.json"), JSON.stringify({
        version: 2, id: "pub", canonicalRoot: external, createdAt: "2026-01-01T00:00:00.000Z",
        status: "partial", navigation: null, packageOwnership: false,
        policy: { profile: "default", customExtensions: [], customIgnorePatterns: [], effectiveIgnorePatterns: [], fileBasedIgnorePatterns: [], supportedExtensions: [".ts"], policyHash: "fixture", controlSignature: "fixture" },
        format: { indexFormatVersion: "test", embeddingIdentity: "test", relationshipVersion: "test" },
        vector: { collectionName: "fixture", indexedFiles: 0, totalChunks: 0 },
    }));
    const runtimeConfig = { ...config(), stateRoot };
    const host = new SharedRuntimeHost(runtimeConfig, buildRuntimeIndexFingerprint(runtimeConfig, 1024), "cli");
    const policy = createSessionWorkspacePolicy({ roots: [workspace], homeDirectory: base, stateRoot, allowImplicitBroadContainerRoot: true });
    const session = host.createSession(policy, { autoIndexOnStart: false });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "published-policy", version: "1" });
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
        ["call_graph", { path: external, symbolRef: { file: "main.ts", symbolLabel: "run" } }],
        ["file_outline", { path: external, file: "main.ts" }],
    ] as const) {
        const response = await client.callTool({ name, arguments: args });
        const payload = JSON.parse((response.content as Array<{ text: string }>)[0]!.text);
        assert.equal(payload.status, "requires_reindex");
        assert.equal(payload.path, external);
        const received = receivedPolicies.shift();
        assert.ok(received, `${name} reached its provider-backed handler: ${JSON.stringify(response)}`);
        assert.equal(received.authorizePath(path.join(external, "main.ts")).workspaceRoot, external);
        const denied = await client.callTool({ name, arguments: { ...args, path: sibling } });
        assert.equal(JSON.parse((denied.content as Array<{ text: string }>)[0]!.text).code, "ROOT_NOT_AUTHORIZED");
    }
    const source = await client.callTool({ name: "read_file", arguments: { path: path.join(external, "main.ts") } });
    assert.equal(source.isError, undefined, JSON.stringify(source));
    assert.match((source.content as Array<{ text: string }>)[0]!.text, /export function run/);
    const status = await client.callTool({ name: "manage_index", arguments: { action: "status", path: external } });
    const statusPayload = JSON.parse((status.content as Array<{ text: string }>)[0]!.text);
    assert.equal(statusPayload.status, "requires_reindex");
    assert.equal(statusPayload.path, external);
    for (const action of ["create", "sync", "reindex", "clear"]) {
        const denied = await client.callTool({ name: "manage_index", arguments: { action, path: external } });
        assert.equal(JSON.parse((denied.content as Array<{ text: string }>)[0]!.text).code, "ROOT_NOT_AUTHORIZED");
    }
    const requests: string[] = [];
    t.mock.method(provider, "requestAutomaticReindex", async (root: string) => { requests.push(root); return { outcome: "unavailable" }; });
    const readiness = (handlers as unknown as { trackedRootReadiness: { host: { requestAutomaticReindex(root: string, reason: "requires_reindex"): Promise<unknown> } } }).trackedRootReadiness;
    assert.deepEqual(await readiness.host.requestAutomaticReindex(external, "requires_reindex"), { outcome: "unavailable" });
    assert.deepEqual(requests, []);
    await readiness.host.requestAutomaticReindex(workspace, "requires_reindex");
    assert.deepEqual(requests, [workspace]);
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
        voyageKey: "test-key",
        milvusEndpoint: "http://127.0.0.1:19530",
    };
    const host = new SharedRuntimeHost(
        runtimeConfig,
        buildRuntimeIndexFingerprint(runtimeConfig, 1024),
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
