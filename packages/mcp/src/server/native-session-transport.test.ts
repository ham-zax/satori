import assert from "node:assert/strict";
import test from "node:test";
import { Server, type JSONRPCMessage } from "@modelcontextprotocol/server";
import { NativeSessionServer, NativeSessionTransport } from "./native-session-transport.js";

function connected() {
    let resolve!: (value: JSONRPCMessage) => void;
    const response = new Promise<JSONRPCMessage>(done => { resolve = done; });
    const messages: JSONRPCMessage[] = [];
    const transport = new NativeSessionTransport("session", {
        send: async (_type, payload) => { const value = payload.message as JSONRPCMessage; messages.push(value); resolve(value); },
    }, () => {});
    const server = new Server({ name: "native-replay-test", version: "1" }, { capabilities: { tools: {} } });
    return { server, transport, response, messages };
}
const request = { jsonrpc: "2.0", id: "original", method: "initialize", params: {
    protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "client", version: "1" },
} };
const initialized = { jsonrpc: "2.0", method: "notifications/initialized" };

test("real SDK initialization restores privately and preserves later JSON-RPC delivery", { timeout: 15_000 }, async t => {
    const first = connected(); await first.server.connect(first.transport);
    first.transport.receive(request, "a".repeat(48));
    const response = await first.response;
    assert.ok("result" in response);
    first.transport.receive(initialized);
    await first.server.close();
    const second = connected(); await second.server.connect(second.transport);
    t.after(() => second.server.close());
    await second.transport.restoreInitialization({ request, response, initialized });
    assert.deepEqual(second.messages, []);
    second.transport.receive({ jsonrpc: "2.0", id: 8, method: "ping" }, "b".repeat(48));
    assert.deepEqual(await second.response, { jsonrpc: "2.0", id: 8, result: {} });
});

test("restoration rejects a changed SDK negotiation and accepts nullable modern state", { timeout: 15_000 }, async t => {
    const first = connected(); await first.server.connect(first.transport);
    first.transport.receive(request, "a".repeat(48)); const response = await first.response;
    await first.server.close();
    const second = connected(); await second.server.connect(second.transport);
    t.after(() => second.server.close());
    await second.transport.restoreInitialization(null);
    await assert.rejects(second.transport.restoreInitialization({
        request, response: { ...response, result: { incompatible: true } }, initialized,
    }), /differs/);
    assert.deepEqual(second.messages, []);
});

function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(done => { resolve = done; });
    return { promise, resolve };
}
const flush = () => new Promise<void>(resolve => setImmediate(resolve));
type Control = { type: string; payload: Record<string, unknown> };

test("real SDK cancellation settles privately only after the actual wrapped handler drains", { timeout: 5_000 }, async t => {
    const controls: Control[] = [];
    const transport = new NativeSessionTransport("owner", {
        send: async (type, payload) => { controls.push({ type, payload }); },
    }, () => {});
    const server = new NativeSessionServer({ name: "cancel-settlement", version: "1" }, { capabilities: { tools: {} } });
    const started = deferred<AbortSignal>(), release = deferred<void>();
    server.setRequestHandler("tools/call", async (_request, context) => {
        started.resolve(context.mcpReq.signal);
        await release.promise;
        return { content: [{ type: "text", text: "drained" }] };
    });
    await server.connect(transport);
    t.after(() => server.close());
    transport.receive(request, "a".repeat(48));
    await flush();
    transport.receive(initialized);
    transport.receive({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "hold" } }, "b".repeat(48));
    const signal = await started.promise;
    const aborted = deferred<void>();
    signal.addEventListener("abort", () => aborted.resolve(), { once: true });
    transport.receive({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 7 } });
    await aborted.promise;
    assert.equal(signal.aborted, true);
    await flush();
    assert.equal(controls.filter(value => value.type === "session.settled").length, 0, "abort alone cannot release an active handler");
    release.resolve();
    await flush();
    assert.deepEqual(controls.filter(value => value.type === "session.settled"), [{
        type: "session.settled", payload: { sessionId: "owner", requestId: 7, requestToken: "b".repeat(48), reason: "cancelled" },
    }]);
    assert.equal(controls.filter(value => value.type === "session.message"
        && (value.payload.message as { id?: unknown } | undefined)?.id === 7).length, 0, "the SDK still suppresses the cancelled wire response");
});

test("settled then aborted requests retain typed ID and token ownership across reuse and response races", { timeout: 5_000 }, async () => {
    const controls: Control[] = [];
    const responseWrite = deferred<void>();
    const transport = new NativeSessionTransport("owner", {
        send: async (type, payload) => {
            controls.push({ type, payload });
            if (type === "session.message") await responseWrite.promise;
        },
    }, () => {});
    await transport.start();
    const first = new AbortController();
    transport.receive({ jsonrpc: "2.0", id: "7", method: "ping" }, "a".repeat(48));
    await transport.runRequest("7", first.signal, async () => ({}));
    first.abort();
    await flush();
    assert.deepEqual(controls, [{
        type: "session.settled", payload: { sessionId: "owner", requestId: "7", requestToken: "a".repeat(48), reason: "cancelled" },
    }]);
    const second = new AbortController();
    transport.receive({ jsonrpc: "2.0", id: "7", method: "ping" }, "b".repeat(48));
    await transport.runRequest("7", second.signal, async () => ({}));
    const write = transport.send({ jsonrpc: "2.0", id: "7", result: {} });
    second.abort();
    await flush();
    assert.equal(controls.filter(value => value.type === "session.settled").length, 1, "a queued normal response owns its completion");
    responseWrite.resolve(); await write;
    await transport.close();
});

test("private request tokens are bounded and accepted only on request-shaped messages", async () => {
    const transport = new NativeSessionTransport("owner", { send: async () => {} }, () => {});
    await transport.start();
    const ping = { jsonrpc: "2.0", id: 7, method: "ping" };
    for (const token of [undefined, null, "", "a".repeat(47), "x".repeat(48), "a".repeat(49)]) {
        assert.throws(() => transport.receive(ping, token), /request token/);
    }
    for (const message of [{ jsonrpc: "2.0", method: "notifications/initialized" }, { jsonrpc: "2.0", id: 7, result: {} }]) {
        assert.throws(() => transport.receive(message, "a".repeat(48)), /request token/);
    }
    transport.receive(ping, "a".repeat(48));
    assert.throws(() => transport.receive(ping, "b".repeat(48)), /already pending/);
    await transport.close();
});

test("closing a cancelled active request prevents late settlement while preserving its handler drain", { timeout: 5_000 }, async () => {
    const controls: Control[] = []; let closed = 0;
    const transport = new NativeSessionTransport("owner", {
        send: async (type, payload) => { controls.push({ type, payload }); },
    }, () => { closed += 1; });
    await transport.start();
    transport.receive({ jsonrpc: "2.0", id: 1, method: "ping" }, "a".repeat(48));
    const controller = new AbortController(), release = deferred<void>();
    let entered = false, settled = false;
    const handler = transport.runRequest(1, controller.signal, async () => { entered = true; await release.promise; settled = true; return {}; });
    await flush(); assert.equal(entered, true); assert.equal(settled, false);
    controller.abort(); await transport.close();
    release.resolve(); await handler; await flush();
    assert.equal(settled, true); assert.equal(closed, 1);
    assert.deepEqual(controls, []);
});

test("cancelled settlement write failure is owned and closes its session once", { timeout: 5_000 }, async () => {
    const errors: Error[] = []; let closed = 0;
    const transport = new NativeSessionTransport("owner", {
        send: async () => { throw new Error("controlled settlement write failure"); },
    }, () => { closed += 1; });
    transport.onerror = error => { errors.push(error); };
    await transport.start();
    transport.receive({ jsonrpc: "2.0", id: 1, method: "ping" }, "a".repeat(48));
    const controller = new AbortController(); controller.abort();
    await transport.runRequest(1, controller.signal, async () => ({}));
    await flush();
    assert.equal(closed, 1);
    assert.deepEqual(errors.map(error => error.message), ["controlled settlement write failure"]);
    await transport.close(); assert.equal(closed, 1);
});
