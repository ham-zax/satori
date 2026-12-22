"use strict";
// Private-channel fault fixture only. Real SDK/semantic acceptance uses the packaged engine.
const fs = require("node:fs");
const net = require("node:net");
const cp = require("node:child_process");
const epoch = Number(process.env.SATORI_NATIVE_ENGINE_EPOCH);
const version = Number(process.env.SATORI_TEST_PROTOCOL);
const root = process.env.SATORI_TEST_ROOT;
const mode = process.env.SATORI_TEST_MODE || "normal";
const socket = new net.Socket({ fd: 3, readable: true, writable: true });
const sessions = new Map();
const pending = new Map();
const settlementRequests = new Map();
let input = Buffer.alloc(0), raw = null, prepared = null;
let restoreAcknowledgement;
let watchWorker;
const abortedErrors = new Set();
function identity(pid) {
    const stat = fs.readFileSync("/proc/" + pid + "/stat", "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/);
    return { pid, bootId: fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(), processStartTime: fields[19] };
}
function record(value) { fs.appendFileSync(root + "/events.jsonl", JSON.stringify(value) + "\n"); }
function send(type, payload, requestId = null, body) {
    socket.write(JSON.stringify({ protocolVersion: version, engineEpoch: epoch, requestId, type, payload }) + "\n");
    if (body) socket.write(body);
}
function rpc(sessionId, message) { send("session.message", { sessionId, message }); }
function response(sessionId, id, result) { rpc(sessionId, { jsonrpc: "2.0", id, result }); }
function child() {
    const child = cp.spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { detached: true, stdio: "ignore" });
    child.unref();
    record({ kind: "owned", role: "grandchild", identity: identity(child.pid) });
    return child;
}
function receive(envelope, body) {
    const payload = envelope.payload;
    record({ kind: "control", epoch, type: envelope.type, requestId: envelope.requestId, sessionId: payload.sessionId });
    switch (envelope.type) {
        case "session.open":
        case "session.restore":
            sessions.set(payload.sessionId, payload.state || { scopeId: payload.sessionId });
            if (mode === "hold-new-session-on-wake" && epoch > 1 && envelope.type === "session.open") return;
            send("session.ready", { sessionId: payload.sessionId, restored: envelope.type === "session.restore" }, envelope.requestId);
            return;
        case "session.close":
            sessions.delete(payload.sessionId);
            for (const [id, request] of pending) if (request.sessionId === payload.sessionId) pending.delete(id);
            for (const [key, request] of settlementRequests) if (request.sessionId === payload.sessionId) {
                clearInterval(request.timer); settlementRequests.delete(key);
            }
            return;
        case "restore_checkpoint":
            if (!body || body.length !== payload.byteLength) throw Error("fixture checkpoint framing mismatch");
            if (mode === "restore-ack-on-shutdown") {
                restoreAcknowledgement = { checkpointId: payload.checkpointId, requestId: envelope.requestId };
                return;
            }
            send("restored", { checkpointId: payload.checkpointId }, envelope.requestId);
            return;
        case "session.message": {
            const message = payload.message, sessionId = payload.sessionId;
            if (message.method === "notifications/cancelled") {
                const settlementKey = sessionId + ":" + JSON.stringify(message.params.requestId);
                const settlement = settlementRequests.get(settlementKey);
                if (settlement) {
                    if (!settlement.timer) settlement.timer = setInterval(() => {
                        if (!fs.existsSync(root + "/release-settlement")) return;
                        clearInterval(settlement.timer);
                        const target = mode === "settlement-wrong-owner"
                            ? [...settlementRequests.values()].find(request => request.sessionId !== sessionId) : settlement;
                        const receipt = { sessionId: target.sessionId, requestId: settlement.id,
                            requestToken: settlement.token, reason: "cancelled" };
                        if (mode === "settlement-wrong-token") receipt.requestToken = "0".repeat(48);
                        if (mode === "settlement-unsolicited") receipt.requestId = "not-pending";
                        if (mode === "settlement-malformed") receipt.reason = "completed";
                        send("session.settled", receipt);
                        if (mode === "settlement-duplicate") send("session.settled", receipt);
                        settlementRequests.delete(settlementKey);
                    }, 5);
                    return;
                }
                const key = JSON.stringify(message.params.requestId);
                const request = pending.get(key);
                if (request) {
                    pending.delete(key);
                    rpc(sessionId, { jsonrpc: "2.0", id: request.id, error: { code: -32800, message: "fixture cancellation" } });
                }
                return;
            }
            if (message.method === undefined) {
                const request = pending.get(JSON.stringify(message.id));
                if (request) { pending.delete(JSON.stringify(message.id)); response(request.sessionId, request.id, { reversed: true }); }
                return;
            }
            if (message.id === undefined) return;
            record({ kind: "request", epoch, sessionId, id: message.id, method: message.method });
            if (message.method === "initialize") {
                response(sessionId, message.id, { protocolVersion: "2025-11-25", capabilities: {}, serverInfo: { name: "fixture", version: "1" },
                    ...(message.params?.large ? { padding: "x".repeat(52 * 1024) } : {}) });
            } else if (message.method === "test/install-watch") {
                watchWorker = child();
                send("watch.replace", { roots: [{ rootId: "fixture", canonicalRoot: root + "/workspace", directories: ["."] }] },
                    "fixture-watch-replace");
                response(sessionId, message.id, {});
            } else if (message.method === "test/upsert-watch") {
                const { rootId, canonicalRoot, directories } = message.params;
                send("watch.upsert", { root: { rootId, canonicalRoot, directories } }, "fixture-watch-upsert-" + rootId);
                response(sessionId, message.id, {});
            } else if (message.method === "test/remove-watch") {
                send("watch.remove", { rootId: message.params.rootId }, "fixture-watch-remove-" + message.params.rootId);
                response(sessionId, message.id, {});
            } else if (message.method === "test/startup-environment") {
                const entries = fs.readFileSync("/proc/self/environ", "utf8").split("\u0000");
                response(sessionId, message.id, Object.fromEntries(
                    ["MALLOC_MMAP_THRESHOLD_", "SATORI_NATIVE_ENGINE_MMAP_DEFAULT", "GLIBC_TUNABLES"]
                        .map(key => [key, entries.find(entry => entry.startsWith(key + "="))?.slice(key.length + 1) ?? null])));
            } else if (message.method === "test/hold") {
                if (mode.startsWith("settlement")) {
                    settlementRequests.set(sessionId + ":" + JSON.stringify(message.id),
                        { sessionId, id: message.id, token: payload.requestToken, timer: null });
                } else pending.set(JSON.stringify(message.id), { sessionId, id: message.id });
            } else if (message.method === "test/reverse") {
                const reverseId = "reverse:" + message.id;
                pending.set(JSON.stringify(reverseId), { sessionId, id: message.id });
                rpc(sessionId, { jsonrpc: "2.0", id: reverseId, method: "roots/list" });
            } else if (message.method === "test/drain-adopted-worker") {
                const worker = cp.spawn(process.execPath, [__dirname + "/fixture-adopted-child.cjs", "worker"],
                    { detached: true, stdio: "ignore" });
                record({ kind: "owned", role: "worker", identity: identity(worker.pid) });
                worker.once("exit", code => {
                    record({ kind: "worker-exit", pid: worker.pid, code });
                    const drain = setInterval(() => {
                        try { process.kill(-worker.pid, 0); }
                        catch (error) {
                            if (error.code !== "ESRCH") throw error;
                            clearInterval(drain);
                            record({ kind: "worker-group-drained", pid: worker.pid });
                            response(sessionId, message.id, { workerPid: worker.pid, exitCode: code, groupGone: true });
                        }
                    }, 5);
                });
            } else if (message.method === "test/crash-with-child") {
                child(); process.exit(7);
            } else if (message.method === "test/stale-prepared-error") {
                const id = "stale-quiescence";
                send("error", { code: "EQUIESCENCE_ABORTED", relatedType: "prepare_hibernate", quiesceId: id, message: "stale fixture" }, id);
                response(sessionId, message.id, {});
            } else response(sessionId, message.id, message.method === "tools/list" ? { tools: [] } : message.method === "test/session-count" ? { sessions: sessions.size } : {});
            return;
        }
        case "engine.shutdown":
            if (sessions.size !== 0) throw Error("fixture still owns sessions at terminal shutdown");
            if (restoreAcknowledgement) {
                const { checkpointId, requestId } = restoreAcknowledgement;
                send("restored", { checkpointId }, requestId);
                socket.end(() => process.exit(0));
                return;
            }
            if (watchWorker && watchWorker.exitCode === null && watchWorker.signalCode === null) {
                watchWorker.once("exit", () => process.exit(0));
                watchWorker.kill("SIGTERM");
                return;
            }
            process.exit(0);
            return;
        case "prepare_hibernate": {
            prepared = payload.quiesceId;
            const checkpointId = "fixture-checkpoint-" + epoch;
            const body = mode === "partial-checkpoint" ? Buffer.alloc(1024, 120) : Buffer.from("opaque\ncheckpoint\u0000bytes");
            const quiesceId = prepared;
            const publish = () => send("hibernate_prepared", {
                quiesceId, checkpoint: { checkpointId, byteLength: body.length, custodyUntilMs: Date.now() + 60_000 },
                sessions: [...sessions].map(([sessionId, state]) => ({ sessionId, state })),
                watchState: { fixture: true }, drain: { sessions: sessions.size, operations: 0, activeToolCalls: 0, watchParityReady: true },
            }, envelope.requestId, mode === "partial-checkpoint" ? body.subarray(0, 3) : body);
            if (mode === "late-abort-error") setTimeout(publish, 80); else publish();
            if (mode === "partial-checkpoint") {
                const release = setInterval(() => {
                    if (!fs.existsSync(root + "/release-checkpoint")) return;
                    clearInterval(release); socket.write(body.subarray(3));
                }, 10);
            }
            if (mode === "prepared-exit") { socket.pause(); setTimeout(() => process.exit(0), 100); }
            return;
        }
        case "abort_hibernate":
            if (prepared === payload.quiesceId) prepared = null;
            if (mode === "late-abort-error" && !abortedErrors.has(payload.quiesceId)) {
                abortedErrors.add(payload.quiesceId);
                send("error", { code: "EQUIESCENCE_ABORTED", relatedType: "prepare_hibernate", quiesceId: payload.quiesceId, message: "activity already aborted preparation" }, envelope.requestId);
            }
            return;
        case "commit_hibernate":
            if (prepared !== payload.quiesceId) throw Error("fixture commit has wrong quiescence ID");
            if (mode === "reject-commit") {
                setTimeout(() => {
                    prepared = null;
                    send("error", { code: "EQUIESCENCE_CHANGED", relatedType: "commit_hibernate", quiesceId: payload.quiesceId, message: "fixture semantic activity" }, envelope.requestId);
                }, 250);
                return;
            }
            send("hibernate_committed", { quiesceId: payload.quiesceId, checkpointId: payload.checkpointId }, envelope.requestId);
            if (mode === "tail-reverse") {
                rpc([...sessions.keys()][0], { jsonrpc: "2.0", id: "late", method: "roots/list" });
                setTimeout(() => process.exit(0), 100); return;
            }
            if (mode === "tail-partial") {
                socket.write('{"protocolVersion":');
                setTimeout(() => process.exit(0), 100); return;
            }
            if (mode === "leak-on-commit") child();
            process.exit(0);
        case "watch.event":
            return;
        case "watch.ack":
            if (payload.stage === "installed") {
                send("watch.ack", { stage: "parity", roots: payload.roots }, "fixture-watch-parity");
            }
            return;
        case "error":
            if (envelope.requestId && envelope.requestId.startsWith("fixture-watch-")) {
                record({ kind: "watch-error", requestId: envelope.requestId, code: payload.code, message: payload.message });
                return;
            }
            throw Error("unexpected fixture error " + JSON.stringify(payload));
        default: throw Error("unexpected fixture control " + envelope.type);
    }
}
socket.on("data", chunk => {
    input = Buffer.concat([input, chunk]);
    while (input.length) {
        if (raw) {
            if (input.length < raw.length) return;
            const body = input.subarray(0, raw.length); input = input.subarray(raw.length);
            const envelope = raw.envelope; raw = null; receive(envelope, body); continue;
        }
        const end = input.indexOf(10);
        if (end < 0) return;
        const envelope = JSON.parse(input.subarray(0, end).toString("utf8")); input = input.subarray(end + 1);
        if (envelope.type === "restore_checkpoint") raw = { envelope, length: envelope.payload.byteLength };
        else receive(envelope);
        if (raw && raw.length === 0) { const envelope = raw.envelope; raw = null; receive(envelope, Buffer.alloc(0)); }
    }
});
socket.on("close", () => process.exit(0));
socket.on("error", error => { console.error(error); process.exit(1); });
record({ kind: "owned", role: "engine", identity: identity(process.pid), epoch });
const readyDelayMs = Number(process.env.SATORI_TEST_READY_DELAY_MS || "0");
const emitReady = () => send("engine.ready", { ...identity(process.pid), nonce: process.env.SATORI_NATIVE_ENGINE_NONCE,
    runtimeIdentityHash: process.env.SATORI_SHARED_RUNTIME_EXPECTED_HASH });
if (readyDelayMs > 0) setTimeout(emitReady, readyDelayMs);
else emitReady();
