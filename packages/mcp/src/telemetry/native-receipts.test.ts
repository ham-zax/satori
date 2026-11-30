import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
    createNativeInvocationReceiptSink, NATIVE_RECEIPT_FILE,
    NATIVE_RECEIPT_PREVIOUS_FILE, NATIVE_RECEIPT_MAX_ROW_BYTES,
} from "./native-receipts.js";
import { withInvocationTelemetry } from "./invocation.js";
import { buildSharedRuntimeIdentity } from "../server/shared-runtime-identity.js";
import { fileURLToPath } from "node:url";

const hash = "a".repeat(64);
const linux = { skip: process.platform !== "linux" };
function fixture(t: { after(fn: () => void): void }) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "satori-native-receipts-"));
    const directory = path.join(root, hash);
    fs.mkdirSync(directory, { mode: 0o700 });
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    return { root, directory, active: path.join(directory, NATIVE_RECEIPT_FILE),
        previous: path.join(directory, NATIVE_RECEIPT_PREVIOUS_FILE),
        sink: (epoch: number, limit?: number) => createNativeInvocationReceiptSink({
            metadataDirectory: directory, runtimeIdentityHash: hash, engineEpoch: epoch,
        }, limit),
    };
}
function rows(file: string): Record<string, unknown>[] {
    const body = fs.readFileSync(file, "utf8");
    assert.ok(body.endsWith("\n"));
    return body.trim().split("\n").map(line => JSON.parse(line));
}

test("private receipts retain epoch and session identity across engine replacement", linux, t => {
    const f = fixture(t);
    f.sink(1)({ request_id: "first", session_id: "session-a" });
    f.sink(2)({ request_id: "second", session_id: "session-b" });
    assert.deepEqual(rows(f.active).map(r => [r.request_id, r.session_id, r.engine_epoch, r.runtime_identity_sha256]), [
        ["first", "session-a", 1, hash], ["second", "session-b", 2, hash],
    ]);
    assert.equal(fs.statSync(f.active).mode & 0o777, 0o600);
});

test("rotation retains only two bounded segments; oversize row is not truncated", linux, t => {
    const f = fixture(t);
    const sink = f.sink(1, 512);
    for (let i = 0; i < 12; i++) sink({ request_id: String(i), pad: "x".repeat(120) });
    assert.ok(fs.statSync(f.active).size <= 512);
    assert.ok(fs.statSync(f.previous).size <= 512);
    const observed = [...rows(f.previous), ...rows(f.active)];
    assert.equal(observed.at(-1)?.request_id, "11");
    assert.ok(observed.length < 12);
    const before = fs.readFileSync(f.active);
    sink({ request_id: "oversize", pad: "x".repeat(NATIVE_RECEIPT_MAX_ROW_BYTES) });
    assert.deepEqual(fs.readFileSync(f.active), before);
    assert.deepEqual(fs.readdirSync(f.directory).sort(), [NATIVE_RECEIPT_FILE, NATIVE_RECEIPT_PREVIOUS_FILE].sort());
});

test("interrupted final row is recovered without discarding complete receipts", linux, t => {
    const f = fixture(t);
    f.sink(1)({ request_id: "first" });
    fs.appendFileSync(f.active, '{"request_id":"torn');
    f.sink(2)({ request_id: "second" });
    assert.deepEqual(rows(f.active).map(r => r.request_id), ["first", "second"]);
});

test("unsafe directory, symlink, hardlink, public file and unexpected previous segment fail closed", linux, t => {
    const f = fixture(t);
    const victim = path.join(f.root, "victim");
    fs.writeFileSync(victim, "unchanged", { mode: 0o600 });
    fs.chmodSync(f.directory, 0o755);
    f.sink(1)({ request_id: "denied" });
    assert.ok(!fs.existsSync(f.active));
    fs.chmodSync(f.directory, 0o700);
    fs.symlinkSync(victim, f.active);
    f.sink(1)({ request_id: "denied" });
    assert.equal(fs.readFileSync(victim, "utf8"), "unchanged");
    fs.unlinkSync(f.active);
    fs.linkSync(victim, f.active);
    f.sink(1)({ request_id: "denied" });
    assert.equal(fs.readFileSync(victim, "utf8"), "unchanged");
    fs.unlinkSync(f.active);
    fs.writeFileSync(f.active, "unchanged", { mode: 0o600 });
    // Test under a restrictive umask as well as ordinary shell defaults.
    fs.chmodSync(f.active, 0o644);
    f.sink(1)({ request_id: "denied" });
    assert.equal(fs.readFileSync(f.active, "utf8"), "unchanged");
    fs.unlinkSync(f.active);
    fs.symlinkSync(victim, f.previous);
    f.sink(1)({ request_id: "denied" });
    assert.ok(!fs.existsSync(f.active));
    assert.equal(fs.readFileSync(victim, "utf8"), "unchanged");
});

test("invocation receipt reaches native sink; sink failure cannot fail response", linux, async t => {
    const f = fixture(t);
    const response = await withInvocationTelemetry({
        tool: "search_codebase", toolsCatalogSha256: "0123456789ab", sessionId: "session-a",
        receiptSink: f.sink(1),
    }, async () => ({ content: [{ type: "text", text: '{"status":"ok","results":[]}' }] }));
    const receipt = rows(f.active)[0]!;
    assert.equal(receipt.request_id, (response._meta as Record<string, unknown>)["satori/request_id"]);
    assert.equal(receipt.raw_bytes, Buffer.byteLength(response.content[0]!.text));
    assert.equal(receipt.visible_at_ms, undefined);
    const failed = await withInvocationTelemetry({
        tool: "list_codebases", toolsCatalogSha256: "0123456789ab",
        receiptSink: () => { throw new Error("disk failure"); },
    }, async () => ({ content: [{ type: "text", text: "ok" }] }));
    assert.equal(failed.content[0]!.text, "ok");
});

test("a symlinked state root resolves to a canonical private receipt directory", linux, t => {
    const f = fixture(t);
    const stateAlias = path.join(f.root, "state-link");
    fs.symlinkSync(f.directory, stateAlias);
    const identity = buildSharedRuntimeIdentity(fileURLToPath(import.meta.url), { SATORI_STATE_ROOT: stateAlias });
    const metadataDirectory = path.join(identity.stateRoot, "runtime-host", identity.hash);
    fs.mkdirSync(metadataDirectory, { recursive: true, mode: 0o700 });
    assert.equal(metadataDirectory, fs.realpathSync(path.join(stateAlias, "runtime-host", identity.hash)));
    const sink = createNativeInvocationReceiptSink({ metadataDirectory, runtimeIdentityHash: identity.hash, engineEpoch: 1 });
    sink({ request_id: "admitted" });
    const movedDirectory = metadataDirectory + "-moved";
    fs.renameSync(metadataDirectory, movedDirectory);
    fs.symlinkSync(movedDirectory, metadataDirectory);
    sink({ request_id: "denied" });
    assert.deepEqual(rows(path.join(movedDirectory, NATIVE_RECEIPT_FILE)).map(row => row.request_id), ["admitted"]);
});
