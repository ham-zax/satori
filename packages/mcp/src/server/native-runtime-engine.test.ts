import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { NativeSessionTransport } from "./native-session-transport.js";
import { SATORI_NATIVE_RUNTIME_PROTOCOL_VERSION } from "@satori-code/core/runtime-contract";
import { NativeRuntimeEngine } from "./native-runtime-engine.js";
import type { NativeFrame } from "./native-runtime-protocol.js";

class Channel extends EventEmitter {
    pendingWriteBytes = 0; partialBytes = 0; epoch = 1;
    frames: { type: string; payload: Record<string, unknown>; body?: Buffer }[] = [];
    async send(type: string, payload: Record<string, unknown>, _id: string | null = null, body?: Buffer) { this.frames.push({ type, payload, body }); }
    onFrame(_listener: (frame: NativeFrame) => void) { return () => {}; }
    close() {}
}
const frame = (type: string, payload: Record<string, unknown>): NativeFrame => ({ envelope: {
    protocolVersion: SATORI_NATIVE_RUNTIME_PROTOCOL_VERSION, engineEpoch: 1, requestId: "control", type, payload,
} });
function fixture(drain: () => Promise<void> = async () => {}) {
    let operations = 0, shut = 0, snapshots = 0, exits = 0;
    const channel = new Channel();
    const exitCodes: number[] = [];
    const sweeps: string[] = [];
    const host = {
        flushNativeMaintenance: () => sweeps.push(channel.frames.at(-1)!.type),
        getActivity: () => ({ sessions: 0, operations }),
        subscribeActivity: () => () => {},
        exportNativeCheckpoint: () => { snapshots += 1; return { body: Buffer.from("opaque"), custodyUntilMs: Date.now() }; },
        exportNativeSourceObservations: () => ({ local: [], providers: {} }),
        shutdown: async () => { shut += 1; await drain(); },
    };
    let watchReady = true;
    const watcher = { isQuiescent: () => watchReady, hasUnacknowledgedRoots: () => !watchReady, beginParkCustody: () => {}, exportState: () => ({ roots: [] }), close: () => {} };
    const engine = new NativeRuntimeEngine(host as never, channel as never, watcher as never, code => { exits += 1; exitCodes.push(code); });
    return { engine, channel, exitCodes, sweeps, busy: (count: number) => { operations = count; },
        watch: (ready: boolean) => { watchReady = ready; }, counters: () => ({ shut, snapshots, exits }) };
}

test("engine refuses hibernation while semantic work or watch parity is outstanding", async () => {
    const f = fixture();
    f.busy(1);
    await f.engine.receiveFrame(frame("prepare_hibernate", { quiesceId: "q", reason: "idle" }));
    assert.equal(f.channel.frames.at(-1)?.type, "error");
    assert.equal(f.counters().snapshots, 0);
    f.busy(0); f.watch(false);
    await f.engine.receiveFrame(frame("prepare_hibernate", { quiesceId: "q", reason: "idle" }));
    assert.equal(f.channel.frames.at(-1)?.type, "error");
    assert.equal(f.counters().snapshots, 0);
    f.watch(true);
    await f.engine.receiveFrame(frame("prepare_hibernate", { quiesceId: "q", reason: "idle" }));
    assert.equal(f.channel.frames.at(-1)?.type, "hibernate_prepared");
    assert.equal(f.counters().shut, 0);
    const prepared = f.channel.frames.at(-1)!.payload.checkpoint as { checkpointId: string };
    await f.engine.receiveFrame(frame("commit_hibernate", { quiesceId: "q", checkpointId: prepared.checkpointId }));
    assert.equal(f.channel.frames.at(-1)?.type, "hibernate_committed");
    assert.deepEqual(f.channel.frames.at(-1)?.payload, { quiesceId: "q", checkpointId: prepared.checkpointId });
    assert.deepEqual(f.sweeps, ["hibernate_committed"]);
    assert.deepEqual(f.counters(), { shut: 1, snapshots: 1, exits: 1 });
});

test("terminal shutdown drains the engine with dirty observations and exits without a checkpoint", async () => {
    let release!: () => void;
    let enter!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const f = fixture(() => { enter(); return held; });
    f.watch(false);
    const invalid = frame("engine.shutdown", {});
    await assert.rejects(() => f.engine.receiveFrame(invalid), /Invalid native engine shutdown/);

    const command = { ...invalid, envelope: { ...invalid.envelope, requestId: null } };
    const shutdown = f.engine.receiveFrame(command);
    await entered;
    assert.deepEqual(f.counters(), { shut: 1, snapshots: 0, exits: 0 });
    await f.engine.receiveFrame(command);
    release();
    await shutdown;
    assert.deepEqual(f.counters(), { shut: 1, snapshots: 0, exits: 1 });
    assert.deepEqual(f.exitCodes, [0]);
    assert.deepEqual(f.channel.frames, []);
});

test("terminal shutdown exits unsuccessfully after an owner fails to drain", async t => {
    t.mock.method(console, "error", () => {});
    const f = fixture(async () => { throw new Error("fixture owner failed"); });
    const command = frame("engine.shutdown", {});
    command.envelope.requestId = null;
    await f.engine.receiveFrame(command);
    assert.deepEqual(f.exitCodes, [1]);
    assert.equal(f.counters().snapshots, 0);
});

for (const completesFirst of ["session", "provider"]) {
    test(`dirty restore waits for session and provider when ${completesFirst} completes first`, async () => {
        const channel = new Channel();
        let releaseProvider!: () => void;
        let notifyActivation!: () => void;
        let releaseSession!: () => void;
        const provider = new Promise<void>(resolve => { releaseProvider = resolve; });
        const activation = new Promise<void>(resolve => { notifyActivation = resolve; });
        const session = new Promise<void>(resolve => { releaseSession = resolve; });
        const workspaceRoots = [process.cwd()];
        const scopeId = "a".repeat(48);
        const state = { scopeId, workspaceRoots, owners: { local: { scopeId, ownerId: "b".repeat(48) } } };
        const response = {
            jsonrpc: "2.0" as const, id: 41,
            result: { protocolVersion: "2025-11-25", capabilities: {}, serverInfo: { name: "fixture", version: "1" } },
        };
        let imported = 0;
        const host = {
            config: { stateRoot: "/tmp/native-engine-dirty-restore-state" },
            subscribeActivity: () => () => {},
            restoreNativeSourceObservations: async () => {},
            restoreNativeCheckpoint: () => { imported += 1; },
            getProviderRuntime: () => ({
                requireToolContext: async () => { notifyActivation(); await provider; return {}; },
            }),
            createSession: () => ({
                connect: async (transport: NativeSessionTransport) => {
                    transport.onmessage = () => { void transport.send(response); };
                    await session;
                    await transport.start();
                },
                exportNativeState: () => state,
                shutdown: async () => {},
            }),
            shutdown: async () => {},
        };
        const watcher = { restoreState: () => {}, hasUnacknowledgedRoots: () => true, close: () => {} };
        const engine = new NativeRuntimeEngine(host as never, channel as never, watcher as never,
            code => assert.fail(`unexpected exit ${code}`));
        const checkpoint = engine.receiveFrame({
            ...frame("restore_checkpoint", {
                checkpointId: "dirty-checkpoint", sessionIds: ["dirty-session"], custodyUntilMs: 0,
                watchState: { driver: {}, semantic: {} },
            }),
            body: Buffer.from("checkpoint"),
        });
        await activation;
        const restoredSession = engine.receiveFrame(frame("session.restore", {
            sessionId: "dirty-session",
            policy: { workspaceRoots, allowBroadRoots: false, allowImplicitBroadContainerRoot: false,
                autoIndexOnStart: false, compactToolProfile: false },
            state,
            initialization: {
                request: { jsonrpc: "2.0", id: 41, method: "initialize", params: {
                    protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "fixture", version: "1" },
                } },
                response, initialized: null,
            },
        }));
        try {
            if (completesFirst === "session") {
                releaseSession();
                await restoredSession;
            } else {
                releaseProvider();
                await checkpoint;
            }
            assert.equal(imported, 0);
            assert.equal(channel.frames.some(value => value.type === "restored"), false);
            releaseSession();
            releaseProvider();
            await Promise.all([checkpoint, restoredSession]);
            assert.equal(imported, 1);
            assert.deepEqual(channel.frames.map(value => value.type), ["session.ready", "restored"]);
        } finally {
            releaseSession();
            releaseProvider();
            await Promise.allSettled([checkpoint, restoredSession]);
            await engine.shutdown();
        }
    });
}

test("SDK transport closure releases the session owner before allowing hibernation", async () => {
    const channel = new Channel();
    let connected = 0, released = 0;
    let transport: NativeSessionTransport | undefined;
    let finishShutdown: () => void = () => {};
    const shutdownPending = new Promise<void>(resolve => { finishShutdown = resolve; });
    const session = {
        connect: async (value: NativeSessionTransport) => {
            transport = value; connected += 1; await value.start();
        },
        shutdown: async () => { await shutdownPending; connected -= 1; released += 1; },
        getActiveToolCallCount: () => 0,
        exportNativeState: () => ({ scopeId: "a".repeat(48) }),
    };
    const host = {
        config: { stateRoot: "/tmp/native-engine-closed-session-state" },
        createSession: () => session,
        getActivity: () => ({ sessions: connected, operations: 0 }),
        subscribeActivity: () => () => {},
        exportNativeCheckpoint: () => ({ body: Buffer.from("opaque"), custodyUntilMs: Date.now() }),
        exportNativeSourceObservations: () => ({ local: [], providers: {} }),
        shutdown: async () => {},
    };
    const watcher = { isQuiescent: () => true, beginParkCustody: () => {}, exportState: () => ({ roots: [] }), close: () => {} };
    const engine = new NativeRuntimeEngine(host as never, channel as never, watcher as never, () => {});
    await engine.receiveFrame(frame("session.open", { sessionId: "s", policy: {
        workspaceRoots: [process.cwd()], allowBroadRoots: false, allowImplicitBroadContainerRoot: false,
        autoIndexOnStart: false, compactToolProfile: false,
    } }));
    assert.equal(connected, 1);
    await transport!.close();
    await engine.receiveFrame(frame("prepare_hibernate", { quiesceId: "during-release", reason: "idle" }));
    assert.equal(channel.frames.at(-1)?.type, "error", "session resource release must remain part of the drain");
    finishShutdown();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(released, 1, "SDK close must release its McpSession owner exactly once");
    assert.equal(connected, 0);
    assert.equal(channel.frames.filter(value => value.type === "session.close").length, 1);
    await engine.receiveFrame(frame("prepare_hibernate", { quiesceId: "after-release", reason: "idle" }));
    assert.equal(channel.frames.at(-1)?.type, "hibernate_prepared");
    await engine.shutdown();
});

test("failed SDK-close notification still drains the removed session owner before engine exit", async t => {
    t.mock.method(console, "error", () => {});
    const channel = new Channel();
    const send = channel.send.bind(channel);
    channel.send = async (...args) => {
        if (args[0] === "session.close") {
            const error = new Error("control output closed");
            channel.emit("failure", error);
            throw error;
        }
        return send(...args);
    };
    let transport: NativeSessionTransport | undefined;
    let shutdownCalls = 0, released = 0, hostClosed = 0, exited = 0;
    let release!: () => void;
    const drain = new Promise<void>(resolve => { release = resolve; });
    let shutdown: Promise<void> | undefined;
    const session = {
        connect: async (value: NativeSessionTransport) => { transport = value; await value.start(); },
        shutdown: () => shutdown ??= (async () => { shutdownCalls += 1; await drain; released += 1; })(),
        getActiveToolCallCount: () => 0,
    };
    const host = {
        config: { stateRoot: "/tmp/native-engine-close-error-state" },
        createSession: () => session,
        getActivity: () => ({ sessions: 1, operations: 0 }),
        subscribeActivity: () => () => {},
        shutdown: async () => { hostClosed += 1; },
    };
    const watcher = { close: () => {} };
    const engine = new NativeRuntimeEngine(host as never, channel as never, watcher as never, () => { exited += 1; });
    await engine.receiveFrame(frame("session.open", { sessionId: "s", policy: {
        workspaceRoots: [process.cwd()], allowBroadRoots: false, allowImplicitBroadContainerRoot: false,
        autoIndexOnStart: false, compactToolProfile: false,
    } }));
    await transport!.close();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(shutdownCalls, 1, "failed notification must still enter the removed session's shutdown");
    assert.equal(exited, 0, "engine failure must wait for the removed owner's drain");
    assert.equal(hostClosed, 0);
    release();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(released, 1);
    assert.equal(hostClosed, 1);
    assert.equal(exited, 1);
});

test("engine never commits an aborted or newly busy prepared snapshot", async () => {
    const f = fixture();
    await f.engine.receiveFrame(frame("prepare_hibernate", { quiesceId: "q", reason: "idle" }));
    const checkpoint = f.channel.frames.at(-1)!.payload.checkpoint as { checkpointId: string };
    await f.engine.receiveFrame(frame("abort_hibernate", { quiesceId: "q", reason: "activity" }));
    await f.engine.receiveFrame(frame("commit_hibernate", { quiesceId: "q", checkpointId: checkpoint.checkpointId }));
    assert.equal(f.channel.frames.at(-1)?.type, "error");
    assert.equal(f.counters().shut, 0);
    await f.engine.receiveFrame(frame("prepare_hibernate", { quiesceId: "q2", reason: "idle" }));
    const second = f.channel.frames.at(-1)!.payload.checkpoint as { checkpointId: string };
    f.busy(1);
    await f.engine.receiveFrame(frame("commit_hibernate", { quiesceId: "q2", checkpointId: second.checkpointId }));
    assert.equal(f.channel.frames.at(-1)?.type, "error");
    assert.equal(f.counters().exits, 0);
    assert.deepEqual(f.sweeps, []);
});


function legacyRestoreFixture(options: { mismatch?: boolean; failChannelDuringShutdown?: boolean } = {}) {
    class DispatchingChannel extends Channel {
        override onFrame(listener: (frame: NativeFrame) => void) {
            this.on("frame", listener);
            return () => { this.off("frame", listener); };
        }
    }
    const channel = new DispatchingChannel();
    const state = { peerShutdown: 0, restoringShutdown: 0, peerPings: 0, released: 0, hostClosed: 0, exits: [] as number[] };
    let release!: () => void;
    const drain = new Promise<void>(resolve => { release = resolve; });
    let started!: () => void;
    const restoreStarted = new Promise<void>(resolve => { started = resolve; });
    let created = 0;
    const response = {
        jsonrpc: "2.0" as const, id: 41,
        result: { protocolVersion: "2025-11-25", capabilities: {}, serverInfo: { name: "original", version: "1" } },
    };
    const host = {
        config: { stateRoot: "/tmp/native-engine-restore-close-state" },
        createSession: () => {
            const restoring = created++ === 1;
            let transport!: NativeSessionTransport;
            let shutdown: Promise<void> | undefined;
            return {
                connect: async (value: NativeSessionTransport) => {
                    transport = value;
                    value.onmessage = message => {
                        if ("method" in message && message.method === "initialize") {
                            started();
                            if (options.mismatch) {
                                void value.send({ ...response, result: { ...response.result, serverInfo: { name: "changed", version: "1" } } })
                                    .catch(() => undefined);
                            }
                        } else if ("method" in message && message.method === "ping" && "id" in message) {
                            state.peerPings += 1;
                            void value.send({ jsonrpc: "2.0", id: message.id, result: {} }).catch(() => undefined);
                        }
                    };
                    await value.start();
                },
                shutdown: () => {
                    if (!shutdown) {
                        shutdown = Promise.resolve().then(async () => {
                            if (restoring) {
                                state.restoringShutdown += 1;
                                await transport.close();
                                if (options.failChannelDuringShutdown) channel.emit("failure", new Error("channel failed during removed owner drain"));
                                await drain;
                                state.released += 1;
                            } else {
                                state.peerShutdown += 1;
                                await transport.close();
                            }
                        });
                    }
                    return shutdown;
                },
                getActiveToolCallCount: () => 0,
            };
        },
        getActivity: () => ({ sessions: 2, operations: 0 }),
        subscribeActivity: () => () => {},
        shutdown: async () => { state.hostClosed += 1; },
    };
    const watcher = { close: () => {} };
    const engine = new NativeRuntimeEngine(host as never, channel as never, watcher as never, code => { state.exits.push(code); });
    const policy = {
        workspaceRoots: [process.cwd()], allowBroadRoots: false, allowImplicitBroadContainerRoot: false,
        autoIndexOnStart: false, compactToolProfile: false,
    };
    const restore = frame("session.restore", {
        sessionId: "restoring", policy,
        state: { scopeId: "a".repeat(48), workspaceRoots: [process.cwd()], owners: {
            local: { scopeId: "a".repeat(48), ownerId: "b".repeat(48) },
        } },
        initialization: {
            request: { jsonrpc: "2.0", id: 41, method: "initialize", params: {
                protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "fixture", version: "1" },
            } },
            response, initialized: null,
        },
    });
    return { engine, channel, state, release, restoreStarted, restore, policy };
}

test("disconnect during legacy restoration drains only that session and preserves a ready peer", async (t) => {
    const f = legacyRestoreFixture();
    t.after(async () => { f.release(); await f.engine.shutdown(); });
    await f.engine.receiveFrame(frame("session.open", { sessionId: "peer", policy: f.policy }));
    f.channel.emit("frame", f.restore);
    await f.restoreStarted;
    const closing = f.engine.receiveFrame(frame("session.close", { sessionId: "restoring", reason: "frontend closed while waking" }));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.state.restoringShutdown, 1);
    assert.equal(f.state.peerShutdown, 0);
    assert.deepEqual(f.state.exits, []);
    f.release();
    await closing;
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.state.exits, [], "expected restore cancellation must not fail the whole engine");
    assert.equal(f.state.peerShutdown, 0, "the ready peer must retain its session");
    await f.engine.receiveFrame(frame("session.message", {
        sessionId: "peer", requestToken: "a".repeat(48), message: { jsonrpc: "2.0", id: 9, method: "ping" },
    }));
    assert.equal(f.state.peerPings, 1);
    assert.equal(f.channel.frames.filter(value => value.type === "session.close" && value.payload.sessionId === "restoring").length, 0,
        "the broker's existing close must not be echoed as a negotiation failure");
    assert.equal(f.state.released, 1);
});

test("an owned legacy negotiation mismatch remains fatal after its session drains", async (t) => {
    t.mock.method(console, "error", () => {});
    const f = legacyRestoreFixture({ mismatch: true });
    t.after(async () => { f.release(); await f.engine.shutdown(); });
    await f.engine.receiveFrame(frame("session.open", { sessionId: "peer", policy: f.policy }));
    f.channel.emit("frame", f.restore);
    await f.restoreStarted;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.state.restoringShutdown, 1);
    assert.deepEqual(f.state.exits, []);
    assert.equal(f.state.peerShutdown, 0);
    f.release();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.state.released, 1);
    assert.equal(f.state.peerShutdown, 1);
    assert.equal(f.state.hostClosed, 1);
    assert.deepEqual(f.state.exits, [1]);
    assert.equal(f.channel.frames.filter(value => value.type === "session.close" && value.payload.sessionId === "restoring").length, 1);
});

test("an owned legacy negotiation mismatch still fails closed after its removed owner drains", async (t) => {
    t.mock.method(console, "error", () => {});
    const f = legacyRestoreFixture({ mismatch: true, failChannelDuringShutdown: true });
    t.after(async () => { f.release(); await f.engine.shutdown(); });
    await f.engine.receiveFrame(frame("session.open", { sessionId: "peer", policy: f.policy }));
    f.channel.emit("frame", f.restore);
    await f.restoreStarted;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.state.restoringShutdown, 1);
    assert.deepEqual(f.state.exits, [], "channel failure must still own the removed session until its drain completes");
    assert.equal(f.state.hostClosed, 0);
    f.release();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.state.released, 1);
    assert.equal(f.state.peerShutdown, 1);
    assert.equal(f.state.hostClosed, 1);
    assert.deepEqual(f.state.exits, [1], "an actually owned negotiation failure must remain a cohort failure");
});
