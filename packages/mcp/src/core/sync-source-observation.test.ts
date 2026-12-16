import assert from "node:assert/strict";
import * as fs from "node:fs";
import test, { type TestContext } from "node:test";
import chokidar from "chokidar";
import { SyncManager } from "./sync.js";
import type {
    SourceObservationDriver,
    SourceObservationEvent,
    SourceObservationSnapshot,
} from "./source-observation-driver.js";

const root = "/repo";
const publication = {
    publicationId: "publication-1",
    publication: { status: "complete", canonicalRoot: root, policy: {} },
};

function deferred<T>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    const promise = new Promise<T>(done => { resolve = done; });
    return { promise, resolve };
}

function createFixture(t: TestContext) {
    let state: SourceObservationSnapshot = { generation: 1, dirtyEpoch: 10, coverageLost: true, ready: true };
    let input: Parameters<SourceObservationDriver["watch"]>[0] | undefined;
    let closeCount = 0;
    const acknowledgements: Array<{ generation: number; dirtyEpoch: number }> = [];
    let acknowledge = async (captured: { generation: number; dirtyEpoch: number }) => {
        acknowledgements.push(captured);
        const accepted = captured.generation === state.generation && captured.dirtyEpoch === state.dirtyEpoch;
        if (accepted) state = { ...state, coverageLost: false };
        return { accepted, observation: state };
    };
    const driver: SourceObservationDriver = {
        watch: async request => {
            input = request;
            return {
                getSnapshot: () => state,
                acknowledge: captured => acknowledge(captured),
                close: async () => { closeCount++; },
            };
        },
    };
    let checkpointToken = "checkpoint-observation";
    const context = {
        listCurrentPublications: () => [publication],
        getCurrentPublication: () => publication,
        getActiveIgnorePatterns: () => ["ignored/**"],
        inspectSourceFreshnessCheckpoint: async () => ({
            status: "valid", observationToken: checkpointToken, publicationId: "publication-1",
        }),
        getCurrentPublicationSourceObservation: () => checkpointToken,
        compareSourceObservationToFreshnessCheckpoint: async () => ({ status: "matches", changedFiles: [] }),
    };
    const mutationRuntime = {
        assertCurrent: () => {}, getCurrentOperation: () => undefined, getActiveMutation: () => undefined,
        updateCurrentOperation: () => { throw new Error("not used"); },
    };
    const manager = new SyncManager(context as never, {
        watchEnabled: true, mutationRuntime: mutationRuntime as never, sourceObservation: driver,
    });
    t.mock.method(fs.promises, "stat", async () => ({ isDirectory: () => true } as never));
    t.mock.method(chokidar, "watch", () => { throw new Error("The native path must not construct Chokidar."); });
    t.after(() => manager.stopAndDrainLifecycle());
    return {
        manager, driver, acknowledgements, context,
        input: () => input,
        closeCount: () => closeCount,
        setAcknowledge: (next: typeof acknowledge) => { acknowledge = next; },
        setCheckpointToken: (token: string) => { checkpointToken = token; },
        emit: (observation: SourceObservationEvent) => { state = observation; input?.onObservation(observation); },
    };
}

test("native observation owns watching and admits freshness only after exact parity ACK", async t => {
    const fixture = createFixture(t);
    await fixture.manager.startWatcherMode();
    assert.ok(fixture.input(), "the injected observation driver must own registration");
    assert.equal(fixture.input()!.shouldIgnorePath("/repo/ignored/child"), true);
    assert.equal(fixture.input()!.shouldIgnorePath("/repo/.gitignore"), false);
    assert.equal(fixture.manager.getPreparedReadObservation(root).available, false);
    await fixture.manager.assessReadFreshness(root, 60_000, { preparedPublication: publication as never });
    assert.deepEqual(fixture.acknowledgements, [{ generation: 1, dirtyEpoch: 10 }]);
    assert.equal(fixture.manager.getPreparedReadObservation(root).available, true);
    for (const [kind, epoch] of [["add", 11], ["change", 12], ["unlink", 13]] as const) {
        fixture.emit({ generation: 1, dirtyEpoch: epoch, coverageLost: false, ready: true, kind, relativePath: "src/a.ts" });
        assert.equal(fixture.manager.getWatcherObservation(root).latestEpochByReason.source_changed, epoch);
    }
    fixture.emit({ generation: 1, dirtyEpoch: 14, coverageLost: false, ready: true, kind: "change", relativePath: ".gitignore" });
    assert.equal(fixture.manager.getWatcherObservation(root).latestEpochByReason.ignore_rules_changed, 14);
    fixture.emit({ generation: 1, dirtyEpoch: 15, coverageLost: true, ready: false, kind: "addDir", relativePath: "new" });
    assert.equal(fixture.manager.getWatcherObservation(root).coverage, "starting");
    fixture.emit({ generation: 2, dirtyEpoch: 16, coverageLost: true, ready: true });
    assert.equal(fixture.manager.getPreparedReadObservation(root).available, false);
    await fixture.manager.assessReadFreshness(root, 60_000, { preparedPublication: publication as never });
    assert.equal(fixture.manager.getPreparedReadObservation(root).available, true);
    assert.deepEqual(fixture.acknowledgements.at(-1), { generation: 2, dirtyEpoch: 16 });
});

test("late native ACK cannot clear a replacement or a later directory coverage gap", async t => {
    const fixture = createFixture(t);
    const started = deferred<void>();
    const result = deferred<{ accepted: boolean; observation: SourceObservationSnapshot }>();
    fixture.setAcknowledge(async captured => {
        fixture.acknowledgements.push(captured);
        started.resolve();
        return result.promise;
    });
    await fixture.manager.startWatcherMode();
    assert.ok(fixture.input());
    const proof = fixture.manager.assessReadFreshness(root, 60_000, { preparedPublication: publication as never });
    await started.promise;
    assert.ok(fixture.manager.getActiveLifecycleOperationCount() > 0, "the native proof remains lifecycle-owned");
    fixture.emit({ generation: 2, dirtyEpoch: 11, coverageLost: true, ready: true, kind: "addDir", relativePath: "new" });
    result.resolve({ accepted: true, observation: { generation: 1, dirtyEpoch: 10, coverageLost: false, ready: true } });
    await proof;
    assert.equal(fixture.manager.getPreparedReadObservation(root).available, false);
    assert.equal(fixture.manager.getWatcherObservation(root).pending, true);
    assert.equal(fixture.manager.getWatcherObservation(root).comparedThroughEventEpoch, 0);
    assert.equal(fixture.manager.getActiveLifecycleOperationCount(), 0);
});

test("native ACK failure stays unverified and drains the observation lease", async t => {
    const fixture = createFixture(t);
    fixture.setAcknowledge(async () => { throw new Error("native channel closed"); });
    await fixture.manager.startWatcherMode();
    assert.ok(fixture.input());
    await fixture.manager.assessReadFreshness(root, 60_000, { preparedPublication: publication as never });
    assert.equal(fixture.manager.getPreparedReadObservation(root).available, false);
    assert.equal(fixture.closeCount(), 1);
    assert.equal(fixture.manager.getActiveLifecycleOperationCount(), 0);
});

test("source observation restore requires both unchanged native custody and the durable checkpoint", async t => {
    const original = createFixture(t);
    await original.manager.startWatcherMode();
    await original.manager.assessReadFreshness(root, 60_000, { preparedPublication: publication as never });
    const checkpoint = original.manager.exportSourceObservations();
    assert.equal(checkpoint.length, 1);

    const restored = createFixture(t);
    await restored.manager.startWatcherMode();
    restored.emit({ generation: 1, dirtyEpoch: 10, coverageLost: false, ready: true });
    assert.equal(restored.manager.getPreparedReadObservation(root).available, false);
    let sourceComparisons = 0;
    restored.context.compareSourceObservationToFreshnessCheckpoint = async () => {
        sourceComparisons++;
        return { status: "matches", changedFiles: [] };
    };
    await restored.manager.restoreSourceObservations(checkpoint);
    assert.equal(restored.manager.getPreparedReadObservation(root).available, true);
    await restored.manager.assessReadFreshness(root, 60_000, { preparedPublication: publication as never });
    assert.equal(sourceComparisons, 0, "only a rechecked continuous witness avoids a fresh whole-tree scan");

    const dirty = createFixture(t);
    await dirty.manager.startWatcherMode();
    dirty.emit({ generation: 1, dirtyEpoch: 11, coverageLost: false, ready: true, kind: "change", relativePath: "changed.ts" });
    await dirty.manager.restoreSourceObservations(checkpoint);
    assert.equal(dirty.manager.getPreparedReadObservation(root).available, false);

    const changedPublication = createFixture(t);
    await changedPublication.manager.startWatcherMode();
    changedPublication.emit({ generation: 1, dirtyEpoch: 10, coverageLost: false, ready: true });
    changedPublication.setCheckpointToken("new-publication-observation");
    await changedPublication.manager.restoreSourceObservations(checkpoint);
    assert.equal(changedPublication.manager.getPreparedReadObservation(root).available, false);
});

test("source checkpoint restore fences a native event during durable inspection and preserves handoff barriers", async t => {
    const original = createFixture(t);
    await original.manager.startWatcherMode();
    await original.manager.assessReadFreshness(root, 60_000, { preparedPublication: publication as never });
    original.manager.beginFullIndexSourceHandoff(root, { publicationId: "publication-1" });
    const checkpoint = original.manager.exportSourceObservations();
    const restored = createFixture(t);
    await restored.manager.startWatcherMode();
    restored.emit({ generation: 1, dirtyEpoch: 10, coverageLost: false, ready: true });
    const inspecting = deferred<void>();
    const inspected = deferred<void>();
    restored.context.inspectSourceFreshnessCheckpoint = async () => {
        inspecting.resolve();
        await inspected.promise;
        return { status: "valid", observationToken: "checkpoint-observation", publicationId: "publication-1" };
    };
    const restoring = restored.manager.restoreSourceObservations(checkpoint);
    await inspecting.promise;
    assert.throws(() => restored.manager.exportSourceObservations(), /drained/);
    restored.emit({ generation: 2, dirtyEpoch: 11, coverageLost: true, ready: true, kind: "addDir", relativePath: "new" });
    inspected.resolve();
    await restoring;
    assert.equal(restored.manager.getPreparedReadObservation(root).available, false);
    assert.equal(restored.manager.exportSourceObservations()[0]?.checkpoint.handoffBarrier?.publicationId, "publication-1");
});

test("shutdown joins an outstanding native ACK and late completion cannot repopulate stopped observation state", async t => {
    const fixture = createFixture(t);
    const started = deferred<void>();
    const released = deferred<{ accepted: boolean; observation: SourceObservationSnapshot }>();
    fixture.setAcknowledge(async () => { started.resolve(); return released.promise; });
    await fixture.manager.startWatcherMode();
    const proof = fixture.manager.assessReadFreshness(root, 60_000, { preparedPublication: publication as never });
    await started.promise;
    let drained = false;
    const stopping = fixture.manager.stopAndDrainLifecycle().then(() => { drained = true; });
    await Promise.resolve();
    assert.equal(drained, false);
    released.resolve({ accepted: true, observation: { generation: 1, dirtyEpoch: 10, coverageLost: false, ready: true } });
    await Promise.all([proof, stopping]);
    assert.equal(fixture.closeCount(), 1);
    assert.deepEqual(fixture.manager.exportSourceObservations(), []);
    assert.equal(fixture.manager.getPreparedReadObservation(root).available, false);
});

test("native registration cancellation waits for and closes the late lease without accepting callbacks", async t => {
    const fixture = createFixture(t);
    const watch = fixture.driver.watch.bind(fixture.driver);
    const started = deferred<void>();
    const released = deferred<void>();
    fixture.driver.watch = async input => {
        const lease = await watch(input);
        started.resolve();
        await released.promise;
        return lease;
    };
    const starting = fixture.manager.startWatcherMode();
    await started.promise;
    let drained = false;
    const stopping = fixture.manager.stopAndDrainLifecycle().then(() => { drained = true; });
    await Promise.resolve();
    assert.equal(drained, false);
    released.resolve();
    await Promise.all([starting, stopping]);
    assert.equal(fixture.closeCount(), 1);
    fixture.emit({ generation: 2, dirtyEpoch: 20, coverageLost: true, ready: true, kind: "change", relativePath: "late.ts" });
    assert.deepEqual(fixture.manager.exportSourceObservations(), []);
    assert.equal(fixture.manager.getActiveLifecycleOperationCount(), 0);
});

test("invalid initial native witness closes its installed lease and cannot leave ready coverage", async t => {
    const fixture = createFixture(t);
    fixture.emit({ generation: 1, dirtyEpoch: -1, coverageLost: false, ready: true });
    await fixture.manager.startWatcherMode();
    assert.equal(fixture.closeCount(), 1);
    assert.equal(fixture.manager.getPreparedReadObservation(root).available, false);
    assert.equal(fixture.manager.getActiveLifecycleOperationCount(), 0);
});

test("validated lazy source observations survive another export and apply once at later registration", async t => {
    const original = createFixture(t);
    await original.manager.startWatcherMode();
    await original.manager.assessReadFreshness(root, 60_000, { preparedPublication: publication as never });
    const checkpoint = original.manager.exportSourceObservations();
    const lazy = createFixture(t);
    lazy.emit({ generation: 1, dirtyEpoch: 10, coverageLost: false, ready: true });
    await lazy.manager.restoreSourceObservations(checkpoint);
    assert.deepEqual(lazy.manager.exportSourceObservations(), checkpoint);
    assert.equal(lazy.manager.getPreparedReadObservation(root).available, false);
    await lazy.manager.startWatcherMode();
    assert.equal(lazy.manager.getPreparedReadObservation(root).available, true);
    lazy.manager.beginFullIndexSourceHandoff(root, { publicationId: "new-owner-barrier" });
    await lazy.manager.restoreSourceObservations(checkpoint);
    assert.equal(lazy.manager.exportSourceObservations()[0]?.checkpoint.handoffBarrier?.publicationId, "new-owner-barrier");

    const closed = createFixture(t);
    await closed.manager.restoreSourceObservations(checkpoint);
    await closed.manager.stopAndDrainLifecycle();
    assert.deepEqual(closed.manager.exportSourceObservations(), []);
    await closed.manager.restoreSourceObservations(checkpoint);
    assert.deepEqual(closed.manager.exportSourceObservations(), []);
});

test("restarting read-only observation admits checkpoints again and does not constrain a later full watcher", async t => {
    const { manager, context } = createFixture(t);
    await manager.startWatcherMode();
    const saved = manager.exportSourceObservations();
    assert.equal(saved.length, 1);
    await manager.stopWatcherMode();
    manager.startReadObservation();
    await manager.restoreSourceObservations(saved);
    assert.deepEqual(manager.exportSourceObservations(), saved);

    await manager.stopWatcherMode();
    context.listCurrentPublications = () => [];
    await manager.startWatcherMode();
    await manager.touchWatchedCodebase(root);
    assert.equal(manager.getWatcherObservation(root).coverage, "ready");
});

test("restore queued immediately before stop cannot recreate a handoff barrier", async t => {
    const original = createFixture(t);
    await original.manager.startWatcherMode();
    await original.manager.assessReadFreshness(root, 60_000, { preparedPublication: publication as never });
    original.manager.beginFullIndexSourceHandoff(root, { publicationId: "publication-1" });
    const checkpoint = original.manager.exportSourceObservations();
    const restored = createFixture(t);
    await restored.manager.startWatcherMode();
    restored.emit({ generation: 1, dirtyEpoch: 10, coverageLost: false, ready: true });
    const restoring = restored.manager.restoreSourceObservations(checkpoint);
    await restored.manager.stopAndDrainLifecycle();
    await restoring;
    await restored.manager.startWatcherMode();
    await restored.manager.touchWatchedCodebase(root);
    assert.equal(restored.manager.exportSourceObservations()[0]?.checkpoint.handoffBarrier, undefined);
});
