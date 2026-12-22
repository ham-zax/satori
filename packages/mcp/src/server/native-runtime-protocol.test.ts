import assert from "node:assert/strict";
import { test } from "node:test";
import { SATORI_NATIVE_RUNTIME_PROTOCOL_VERSION } from "@satori-code/core/runtime-contract";
import { NativeFrameDecoder, encodeNativeHeader } from "./native-runtime-protocol.js";

const envelope = (type = "session.message", payload: unknown = { sessionId: "s", message: { jsonrpc: "2.0", id: 1, result: {} } }) => ({
    protocolVersion: SATORI_NATIVE_RUNTIME_PROTOCOL_VERSION,
    engineEpoch: 7,
    requestId: null,
    type,
    payload,
});

test("native control decoder preserves every split, raw checkpoint bytes and adjacent header", () => {
    const body = Buffer.from([0, 10, 255, 13, 34, 123, 0]);
    const checkpoint = envelope("restore_checkpoint", {
        checkpointId: "c", byteLength: body.length, custodyUntilMs: 9999, sessionIds: ["s"],
    });
    const wire = Buffer.concat([encodeNativeHeader(checkpoint), body, encodeNativeHeader(envelope())]);
    for (let split = 0; split <= wire.length; split++) {
        const decoder = new NativeFrameDecoder(7);
        const frames = [...decoder.push(wire.subarray(0, split)), ...decoder.push(wire.subarray(split))];
        decoder.finish();
        assert.equal(frames.length, 2);
        assert.deepEqual(frames[0], { envelope: checkpoint, body });
        assert.deepEqual(frames[1], { envelope: envelope() });
        assert.equal(decoder.bufferedBytes, 0);
    }
});

test("native control decoder rejects stale epochs, unknown types and malformed envelopes", () => {
    for (const value of [
        { ...envelope(), engineEpoch: 6 },
        { ...envelope(), protocolVersion: SATORI_NATIVE_RUNTIME_PROTOCOL_VERSION + 1 },
        { ...envelope(), type: "eval" },
        { ...envelope(), requestId: 1 },
        { ...envelope(), engineEpoch: Number.MAX_SAFE_INTEGER + 1 },
        [],
    ]) {
        assert.throws(() => new NativeFrameDecoder(7).push(Buffer.from(JSON.stringify(value) + "\n")));
    }
});

test("native control decoder fails closed on truncated header/body and excessive body declaration", () => {
    const partial = new NativeFrameDecoder(7);
    partial.push(Buffer.from('{"type":'));
    assert.throws(() => partial.finish(), /truncated/i);
    const body = new NativeFrameDecoder(7);
    body.push(encodeNativeHeader(envelope("restore_checkpoint", { byteLength: 4 })));
    body.push(Buffer.from([1, 2]));
    assert.throws(() => body.finish(), /truncated/i);
    for (const byteLength of [-1, 0.5, 17 * 1024 * 1024, "4"]) {
        assert.throws(() => new NativeFrameDecoder(7).push(
            Buffer.from(JSON.stringify(envelope("restore_checkpoint", { byteLength })) + "\n"),
        ), /body|checkpoint/i);
    }
});

test("native control decoder enforces the header bound before JSON parsing and rejects invalid UTF-8", () => {
    const decoder = new NativeFrameDecoder(7, { maxHeaderBytes: 64 });
    assert.throws(() => decoder.push(Buffer.alloc(65, 32)), /header.*limit/i);
    assert.throws(() => new NativeFrameDecoder(7).push(Buffer.from([0xff, 10])), /UTF|encoded|JSON/i);
});

test("private cancelled-settlement frames preserve exact typed IDs and engine epoch", () => {
    const receipts = [7, "7"].map(requestId => envelope("session.settled", {
        sessionId: "a".repeat(48), requestId, requestToken: "b".repeat(48), reason: "cancelled",
    }));
    const bytes = Buffer.concat(receipts.map(encodeNativeHeader));
    const decoder = new NativeFrameDecoder(7);
    assert.deepEqual(decoder.push(bytes).map(value => value.envelope), receipts);
    decoder.finish();
    assert.throws(() => new NativeFrameDecoder(8).push(bytes), /epoch/);
});

test("native header encoder enforces framing and preserves numeric/string JSON-RPC IDs", () => {
    const messages = [1, "1"].map(id => envelope("session.message", {
        sessionId: "s", message: { jsonrpc: "2.0", id, result: { text: "a\nb" } },
    }));
    const decoder = new NativeFrameDecoder(7);
    assert.deepEqual(decoder.push(Buffer.concat(messages.map(encodeNativeHeader))).map(v => v.envelope), messages);
    decoder.finish();
});

test("watch.upsert and watch.remove permit watch payloads above 64 KiB while ordinary metadata stays bounded", () => {
    const largeDirectories = Array.from({ length: 1600 }, (_, i) => `nested/package-segment-for-large-manifest-${i.toString().padStart(4, "0")}`);
    const upsert = envelope("watch.upsert", { root: { rootId: "a".repeat(64), canonicalRoot: "/repo", directories: [".", ...largeDirectories] } });
    const remove = envelope("watch.remove", { rootId: "a".repeat(64) });
    const encodedUpsert = encodeNativeHeader(upsert);
    assert.ok(encodedUpsert.length > 64 * 1024);
    const decoder = new NativeFrameDecoder(7);
    const frames = decoder.push(Buffer.concat([encodedUpsert, encodeNativeHeader(remove)]));
    decoder.finish();
    assert.deepEqual(frames.map(f => f.envelope.type), ["watch.upsert", "watch.remove"]);

    const oversizedMetadata = envelope("engine.plan", { plans: ["x".repeat(70 * 1024)] });
    assert.throws(() => encodeNativeHeader(oversizedMetadata), /byte limit/i);
});
