import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { SATORI_NATIVE_RUNTIME_PROTOCOL_VERSION } from "@satori-code/core/runtime-contract";
import { NativeSourceObservationDriver } from "./native-source-observation.js";
import type { NativeFrame } from "./native-runtime-protocol.js";

class Control {
    listener: ((frame: NativeFrame) => void) | undefined;
    requests: { type: string; payload: Record<string, unknown>; requestId: string | null }[] = [];
    epoch = 1;
    roots = new Map<string, { rootId: string; canonicalRoot: string; directories: string[] }>();
    onFrame(listener: (frame: NativeFrame) => void) { this.listener = listener; return () => { this.listener = undefined; }; }
    async send(type: string, payload: Record<string, unknown>, requestId: string | null = null) {
        this.requests.push({ type, payload, requestId });
        if (type === "watch.upsert") {
            const root = payload.root as { rootId: string; canonicalRoot: string; directories: string[] };
            this.roots.set(root.rootId, root);
            queueMicrotask(() => this.listener?.({ envelope: {
                protocolVersion: SATORI_NATIVE_RUNTIME_PROTOCOL_VERSION, engineEpoch: 1, requestId, type: "watch.ack",
                payload: { stage: "installed", accepted: true,
                    roots: [{
                        rootId: root.rootId, generation: 1, dirtyEpoch: this.epoch, coverageLost: false,
                        acknowledgedEpoch: 0,
                    }],
                },
            } }));
            return;
        }
        if (type === "watch.remove") {
            const rootId = payload.rootId as string;
            this.roots.delete(rootId);
            queueMicrotask(() => this.listener?.({ envelope: {
                protocolVersion: SATORI_NATIVE_RUNTIME_PROTOCOL_VERSION, engineEpoch: 1, requestId, type: "watch.ack",
                payload: { stage: "removed", rootId, removed: true,
                    roots: [...this.roots.keys()].map(id => ({
                        rootId: id, generation: 1, dirtyEpoch: this.epoch, coverageLost: false, acknowledgedEpoch: this.epoch,
                    })),
                },
            } }));
            return;
        }
        queueMicrotask(() => this.listener?.({ envelope: {
            protocolVersion: SATORI_NATIVE_RUNTIME_PROTOCOL_VERSION, engineEpoch: 1, requestId, type: "watch.ack",
            payload: { stage: type === "watch.replace" ? "installed" : "parity", accepted: true,
                roots: (payload.roots as { rootId: string }[]).map(root => ({
                    rootId: root.rootId, generation: 1, dirtyEpoch: this.epoch, coverageLost: false,
                    acknowledgedEpoch: type === "watch.replace" ? 0 : this.epoch,
                })),
            },
        } }));
    }
    event(rootId: string, epoch: number) {
        this.epoch = epoch;
        this.listener?.({ envelope: {
            protocolVersion: SATORI_NATIVE_RUNTIME_PROTOCOL_VERSION, engineEpoch: 1, requestId: null,
            type: "watch.event", payload: { rootId, generation: 1, dirtyEpoch: epoch, coverageLost: false,
                relativePath: "main.ts", kind: "change", reason: "source" },
        } });
    }
}

function pendingParity(t: test.TestContext) {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "satori-watch-parity-"));
    const control = new Control();
    const driver = new NativeSourceObservationDriver(control);
    t.after(() => { driver.close(); fs.rmSync(base, { recursive: true, force: true }); });
    // The broker marks a newly installed manifest coverageLost until its first parity ACK.
    const receive = control.listener!;
    let rootId: string;
    control.listener = frame => {
        const { payload } = frame.envelope;
        if (payload.stage === "installed") {
            for (const root of payload.roots as { rootId: string; coverageLost: boolean }[]) {
                root.coverageLost = true;
                rootId = root.rootId;
            }
        }
        receive(frame);
    };
    const watch = (name: string) => {
        const canonicalRoot = path.join(base, name);
        fs.mkdirSync(canonicalRoot);
        return driver.watch({ canonicalRoot, shouldIgnorePath: file => file.endsWith(".log"),
            onObservation: () => {}, onError: error => assert.fail(String(error)) });
    };
    const event = (kind: string, relativePath: string | null) => receive({ envelope: {
        protocolVersion: SATORI_NATIVE_RUNTIME_PROTOCOL_VERSION, engineEpoch: 1, requestId: null,
        type: "watch.event", payload: { rootId, generation: 1, dirtyEpoch: ++control.epoch,
            coverageLost: true, kind, relativePath, reason: "inotify" },
    } });
    return { control, driver, watch, event };
}

test("file events before first parity keep the installed watches and advance only the writing root", async t => {
    const { control, driver, watch, event } = pendingParity(t);
    const quiet = await watch("quiet");
    const busy = await watch("busy");
    assert.ok((await quiet.acknowledge(quiet.getSnapshot())).accepted);
    const baseline = quiet.getSnapshot();
    const installed = busy.getSnapshot();
    event("change", "ignored.log");
    event("add", "source.ts");
    event("remove", "source.ts");
    assert.deepEqual(busy.getSnapshot(), { ...installed, dirtyEpoch: control.epoch });
    assert.equal((await busy.acknowledge(installed)).accepted, false);
    assert.ok(driver.hasUnacknowledgedRoots());
    assert.ok((await busy.acknowledge(busy.getSnapshot())).accepted);
    assert.deepEqual(quiet.getSnapshot(), baseline);
    assert.equal(control.requests.filter(request => request.type === "watch.upsert").length, 2);
    assert.ok(driver.isQuiescent());
});

test("a file event in the same channel read as the install ACK supersedes that ACK", async t => {
    const { control, watch, event } = pendingParity(t);
    const receive = control.listener!;
    control.listener = frame => {
        receive(frame);
        if (frame.envelope.payload.stage === "installed") event("change", "ignored.log");
    };
    const lease = await watch("busy");
    assert.deepEqual(lease.getSnapshot(), { generation: 1, dirtyEpoch: 2, ready: true, coverageLost: true });
    assert.ok((await lease.acknowledge(lease.getSnapshot())).accepted);
});

test("directory and unknown events still replace a watch pending its first parity check", async t => {
    for (const [kind, file] of [["directory", "new"], ["unknown", null]] as const) {
        const { control, watch, event } = pendingParity(t);
        const lease = await watch("busy");
        const before = lease.getSnapshot();
        event(kind, file);
        assert.equal(lease.getSnapshot().ready, false);
        assert.equal((await lease.acknowledge(before)).accepted, false);
        await lease.close(); // Serialized behind the replacement.
        assert.deepEqual(control.requests.map(request => request.type), ["watch.upsert", "watch.upsert", "watch.remove"]);
    }
});

test("a failed manifest change can recover the previous watches on broker coverage loss", async t => {
    const { control, driver, watch, event } = pendingParity(t);
    const lease = await watch("existing");
    const send = control.send.bind(control);
    control.send = async () => {
        control.send = send;
        throw new Error("manifest install failed");
    };
    await assert.rejects(watch("new"), /manifest install failed/);
    assert.equal((driver.exportState() as { roots: unknown[] }).roots.length, 1, "failed initial watch does not leak an unowned root");
    event("unknown", null);
    event("unknown", null);
    assert.equal(lease.getSnapshot().ready, false);
    const barrier = await watch("next");
    assert.deepEqual(control.requests.map(request => request.type), ["watch.upsert", "watch.upsert", "watch.upsert"]);
    await barrier.close();
});

test("native source driver shares one selected manifest and rejects a stale parity receipt", async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "satori-native-watch-"));
    fs.mkdirSync(path.join(root, "included"));
    fs.mkdirSync(path.join(root, "ignored"));
    const control = new Control();
    const driver = new NativeSourceObservationDriver(control);
    t.after(async () => { driver.close(); fs.rmSync(root, { recursive: true, force: true }); });
    const events: unknown[] = [];
    const input = { canonicalRoot: root, shouldIgnorePath: (file: string) => file.endsWith("/ignored"),
        onObservation: (event: unknown) => events.push(event), onError: (error: unknown) => { throw error; } };
    const first = await driver.watch(input);
    const second = await driver.watch(input);
    assert.equal(control.requests.filter(request => request.type === "watch.upsert").length, 1);
    const manifest = control.requests[0]!.payload.root as { rootId: string; directories: string[] };
    assert.deepEqual(manifest.directories, [".", "included"]);
    const before = first.getSnapshot();
    control.event(manifest.rootId, before.dirtyEpoch + 1);
    const result = await first.acknowledge(before);
    assert.equal(result.accepted, false);
    assert.equal(result.observation.dirtyEpoch, before.dirtyEpoch + 1);
    assert.equal(second.getSnapshot().dirtyEpoch, before.dirtyEpoch + 1);
    assert.ok(events.length >= 2);
    await first.close(); await second.close();
});

test("native source driver restores current broker epochs rather than an old clean snapshot", async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "satori-native-watch-restore-"));
    const control = new Control();
    const before = new NativeSourceObservationDriver(control);
    const input = { canonicalRoot: root, shouldIgnorePath: () => false, onObservation: () => {}, onError: () => {} };
    await before.watch(input);
    const state = before.exportState();
    const rootId = (control.requests[0]!.payload.root as { rootId: string }).rootId;
    before.close();
    const after = new NativeSourceObservationDriver(control);
    after.restoreState(state, [{ rootId, generation: 1, dirtyEpoch: 9, coverageLost: false }]);
    const lease = await after.watch(input);
    assert.equal(lease.getSnapshot().dirtyEpoch, 9);
    assert.equal(control.requests.filter(request => request.type === "watch.upsert").length, 1);
    t.after(() => { after.close(); fs.rmSync(root, { recursive: true, force: true }); });
});

test("restored watch coverage skips the directory walk only with unchanged policy and broker parity", async t => {
    for (const changed of ["none", "policy", "previous-event", "drain-event"] as const) {
        await t.test(changed, async t => {
            const root = fs.mkdtempSync(path.join(os.tmpdir(), "satori-native-watch-handoff-"));
            fs.mkdirSync(path.join(root, "ordinary"));
            fs.mkdirSync(path.join(root, "excluded"));
            const control = new Control();
            const active = new NativeSourceObservationDriver(control);
            const oldPolicy = { fingerprint: "a".repeat(64) };
            const newPolicy = changed === "policy" ? { fingerprint: "b".repeat(64) } : oldPolicy;
            const input = { canonicalRoot: root, shouldIgnorePath: (file: string) => file.endsWith("/excluded"),
                getPolicyWitness: () => oldPolicy, onObservation: () => {}, onError: () => {} };
            const lease = await active.watch(input);
            const observation = lease.getSnapshot();
            assert.equal((await lease.acknowledge(observation)).accepted, true);
            const saved = active.exportState();
            const manifest = control.requests[0]!.payload.root as { rootId: string };
            active.close();

            const waking = new NativeSourceObservationDriver(control);
            t.after(() => { waking.close(); fs.rmSync(root, { recursive: true, force: true }); });
            if (changed === "previous-event") control.epoch += 1;
            waking.restoreState(saved, [{ rootId: manifest.rootId, generation: observation.generation,
                dirtyEpoch: control.epoch, acknowledgedEpoch: observation.dirtyEpoch, coverageLost: false }]);
            if (changed === "drain-event") {
                const send = control.send.bind(control);
                t.mock.method(control, "send", async (...args: Parameters<typeof control.send>) => {
                    if (args[0] === "watch.ack") control.event(manifest.rootId, control.epoch + 1);
                    return send(...args);
                });
            }

            let calls = 0;
            const resumed = await waking.watch({
                ...input,
                getPolicyWitness: () => newPolicy,
                shouldIgnorePath: file => {
                    calls += 1;
                    return changed !== "policy" && input.shouldIgnorePath(file);
                },
            });
            const requests = control.requests.slice(2);
            if (changed === "none") {
                assert.equal(calls, 0);
                assert.deepEqual(requests.map(request => request.type), ["watch.ack"]);
                assert.deepEqual(resumed.getSnapshot(), observation);
            } else {
                assert.ok(calls > 0, "uncertain restored coverage must use the ordinary directory walk");
            }
            if (changed === "policy") {
                assert.deepEqual(requests.at(-1)?.payload.root, {
                    rootId: manifest.rootId, canonicalRoot: root, directories: [".", "excluded", "ordinary"],
                });
            }
        });
    }
});

test("native source driver withholds ready coverage throughout collection and replacement", async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "satori-native-watch-ready-"));
    const control = new Control();
    const driver = new NativeSourceObservationDriver(control);
    t.after(() => { driver.close(); fs.rmSync(root, { recursive: true, force: true }); });
    const events: { ready: boolean }[] = [];
    const input = { canonicalRoot: root, shouldIgnorePath: () => false,
        onObservation: (observation: { ready: boolean }) => events.push(observation), onError: () => {} };
    const lease = await driver.watch(input);
    const captured = lease.getSnapshot();
    const rootId = (control.requests[0]!.payload.root as { rootId: string }).rootId;
    fs.mkdirSync(path.join(root, "new-directory"));
    let collecting!: () => void;
    const collected = new Promise<void>(resolve => { collecting = resolve; });
    let releaseCollection!: () => void;
    const collection = new Promise<void>(resolve => { releaseCollection = resolve; });
    const opendir = fs.promises.opendir.bind(fs.promises);
    t.mock.method(fs.promises, "opendir", async (...args: Parameters<typeof fs.promises.opendir>) => {
        collecting();
        await collection;
        return opendir(...args);
    });
    let replacing!: () => void;
    const replaced = new Promise<void>(resolve => { replacing = resolve; });
    let releaseReplacement!: () => void;
    const replacement = new Promise<void>(resolve => { releaseReplacement = resolve; });
    const send = control.send.bind(control);
    t.mock.method(control, "send", async (...args: Parameters<typeof control.send>) => {
        if (args[0] === "watch.upsert") { replacing(); await replacement; }
        return send(...args);
    });
    const adding = driver.watch({ ...input });
    try {
        await collected;
        assert.equal(lease.getSnapshot().ready, false, "old coverage cannot admit a changed manifest while Node is collecting it");
        assert.equal((await lease.acknowledge(captured)).accepted, false);
        control.event(rootId, captured.dirtyEpoch + 1);
        assert.equal(lease.getSnapshot().ready, false, "an event cannot restore ready during collection");
        assert.equal(events.at(-1)?.ready, false);
        releaseCollection();
        await replaced;
        assert.equal(lease.getSnapshot().ready, false, "selected directories must be installed before coverage is ready");
        releaseReplacement();
        const addedLease = await adding;
        assert.equal(addedLease.getSnapshot().ready, true);
        await addedLease.close();
    } finally {
        releaseCollection(); releaseReplacement();
        await adding.catch(() => undefined);
        await lease.close();
    }
});

test("ordinary lease release updates the union and removes only the last lease's native root", async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "satori-native-watch-release-"));
    fs.mkdirSync(path.join(root, "extra"));
    const control = new Control();
    const driver = new NativeSourceObservationDriver(control);
    t.after(() => { driver.close(); fs.rmSync(root, { recursive: true, force: true }); });
    const narrow = { canonicalRoot: root, shouldIgnorePath: (file: string) => file.endsWith("/extra"),
        onObservation: () => {}, onError: () => {} };
    const broad = { ...narrow, shouldIgnorePath: () => false };
    const narrowLease = await driver.watch(narrow);
    const broadLease = await driver.watch(broad);
    assert.deepEqual((control.requests.at(-1)!.payload.root as { directories: string[] }).directories, [".", "extra"]);
    await broadLease.close();
    assert.deepEqual((control.requests.at(-1)!.payload.root as { directories: string[] }).directories, ["."]);
    const duplicate = await driver.watch(narrow);
    await narrowLease.close();
    assert.equal(driver.hasUnacknowledgedRoots(), true, "closing one duplicate subscriber does not discard the live root");
    assert.equal((driver.exportState() as { roots: unknown[] }).roots.length, 1);
    await duplicate.close();
    assert.equal(control.requests.at(-1)!.type, "watch.remove");
    assert.equal(driver.hasUnacknowledgedRoots(), false);
    assert.deepEqual(driver.exportState(), { roots: [] });
});

test("native parity ACK uses the complete broker WatchState contract", async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "satori-native-watch-shape-"));
    const control = new Control();
    const driver = new NativeSourceObservationDriver(control);
    t.after(() => { driver.close(); fs.rmSync(root, { recursive: true, force: true }); });
    const lease = await driver.watch({ canonicalRoot: root, shouldIgnorePath: () => false, onObservation: () => {}, onError: () => {} });
    const observed = lease.getSnapshot();
    assert.equal((await lease.acknowledge(observed)).accepted, true);
    const acknowledgement = control.requests.find(request => request.type === "watch.ack")!;
    assert.deepEqual(acknowledgement.payload.roots, [{
        rootId: (control.requests[0]!.payload.root as { rootId: string }).rootId,
        generation: observed.generation, dirtyEpoch: observed.dirtyEpoch,
        coverageLost: false, acknowledgedEpoch: 0,
    }]);
});

test("directory creation during initial installation requires a new manifest and source proof", async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "satori-native-watch-install-race-"));
    const control = new Control();
    const driver = new NativeSourceObservationDriver(control);
    t.after(() => { driver.close(); fs.rmSync(root, { recursive: true, force: true }); });
    const send = control.send.bind(control);
    let replacements = 0;
    t.mock.method(control, "send", async (...args: Parameters<typeof control.send>) => {
        if (args[0] === "watch.upsert") {
            replacements += 1;
            if (replacements === 1) fs.mkdirSync(path.join(root, "arrived", "nested"), { recursive: true });
            else control.epoch += 1;
        }
        return send(...args);
    });
    const lease = await driver.watch({ canonicalRoot: root, shouldIgnorePath: () => false, onObservation: () => {}, onError: () => {} });
    const before = lease.getSnapshot();
    assert.equal((await lease.acknowledge(before)).accepted, false,
        "a source comparison cannot certify directories that escaped watch installation");
    assert.equal(replacements, 2);
    const latest = control.requests.filter(request => request.type === "watch.upsert").at(-1)!;
    assert.deepEqual((latest.payload.root as { directories: string[] }).directories, [".", "arrived", "arrived/nested"]);
    assert.equal(driver.hasUnacknowledgedRoots(), true);
    assert.equal((await lease.acknowledge(lease.getSnapshot())).accepted, true);
    assert.equal(driver.hasUnacknowledgedRoots(), false);
    await lease.close();
});

test("broker watch error preserves structured code and leaves healthy peers quiescent", async t => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "satori-native-watch-isolated-"));
    const healthy = path.join(base, "healthy");
    const broken = path.join(base, "broken");
    fs.mkdirSync(healthy);
    fs.mkdirSync(broken);
    const control = new Control();
    const driver = new NativeSourceObservationDriver(control);
    t.after(() => { driver.close(); fs.rmSync(base, { recursive: true, force: true }); });
    const lease = await driver.watch({ canonicalRoot: healthy, shouldIgnorePath: () => false, onObservation: () => {}, onError: () => {} });
    assert.equal((await lease.acknowledge(lease.getSnapshot())).accepted, true);
    assert.equal(driver.isQuiescent(), true);

    const originalSend = control.send.bind(control);
    control.send = async (type, payload, requestId) => {
        if (type === "watch.upsert" && (payload.root as { canonicalRoot: string }).canonicalRoot === broken) {
            queueMicrotask(() => control.listener?.({
                envelope: {
                    protocolVersion: SATORI_NATIVE_RUNTIME_PROTOCOL_VERSION,
                    engineEpoch: 1,
                    requestId: requestId ?? null,
                    type: "error",
                    payload: { code: "EWATCH_MANIFEST_CAPACITY", message: "per-root capacity exceeded" },
                },
            }));
            return;
        }
        return originalSend(type, payload, requestId);
    };
    await assert.rejects(
        driver.watch({ canonicalRoot: broken, shouldIgnorePath: () => false, onObservation: () => {}, onError: () => {} }),
        (error: unknown) => error instanceof Error && (error as { code?: string }).code === "EWATCH_MANIFEST_CAPACITY",
    );
    assert.equal(driver.isQuiescent(), true, "failed peer registration must not wedge driver quiescence");
    assert.equal(lease.getSnapshot().ready, true, "healthy peer must stay ready when another root fails");
    await lease.close();
});

test("multi-root aggregate manifests exceeding legacy 48 KiB succeed via per-root watch.upsert", async t => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "satori-native-watch-multi-"));
    const control = new Control();
    const driver = new NativeSourceObservationDriver(control);
    t.after(() => { driver.close(); fs.rmSync(base, { recursive: true, force: true }); });
    const leases = [];
    for (let r = 0; r < 6; r += 1) {
        const root = path.join(base, `repo-${r}`);
        fs.mkdirSync(root);
        for (let d = 0; d < 220; d += 1) {
            fs.mkdirSync(path.join(root, `feature-package-directory-exceeding-legacy-cap-${r}-${d.toString().padStart(3, "0")}`));
        }
        const lease = await driver.watch({ canonicalRoot: root, shouldIgnorePath: () => false, onObservation: () => {}, onError: () => {} });
        assert.equal((await lease.acknowledge(lease.getSnapshot())).accepted, true);
        leases.push(lease);
    }
    const exported = driver.exportState();
    assert.ok(Buffer.byteLength(JSON.stringify(exported)) > 48 * 1024, "combined active watch state exceeds legacy 48 KiB cap");
    assert.equal(driver.isQuiescent(), true);
    for (const lease of leases) await lease.close();
});

test("committed park retains native root custody but ordinary or failed-channel close sends no orphan work", async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "satori-native-watch-park-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const control = new Control();
    const driver = new NativeSourceObservationDriver(control);
    const input = { canonicalRoot: root, shouldIgnorePath: () => false, onObservation: () => {}, onError: () => {} };
    const lease = await driver.watch(input);
    assert.throws(() => driver.beginParkCustody(), /drained/);
    await lease.acknowledge(lease.getSnapshot());
    assert.equal(driver.hasUnacknowledgedRoots(), false);
    driver.beginParkCustody();
    const beforeClose = control.requests.length;
    await lease.close();
    assert.equal(control.requests.length, beforeClose, "committed park does not remove kernel watch custody");
    assert.equal((driver.exportState() as { roots: unknown[] }).roots.length, 1);
    await assert.rejects(() => driver.watch(input), /closed/);
    driver.close();

    const failureControl = new Control();
    const failed = new NativeSourceObservationDriver(failureControl);
    const failedLease = await failed.watch(input);
    const beforeFailure = failureControl.requests.length;
    failed.close();
    await failedLease.close();
    assert.equal(failureControl.requests.length, beforeFailure);
});
