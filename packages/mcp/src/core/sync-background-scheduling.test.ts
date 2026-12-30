import assert from "node:assert/strict";
import { AsyncResource } from "node:async_hooks";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test, { type TestContext } from "node:test";

import chokidar from "chokidar";
import { SourceObservationChangedError } from "@satori-code/core";
import { RootMutationRuntime } from "@satori-code/core/integration";

import { SyncManager } from "./sync.js";

function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => { resolve = done; });
    return { promise, resolve };
}

async function settle(): Promise<void> {
    for (let turn = 0; turn < 60; turn += 1) await Promise.resolve();
}

class FakeWatcher extends EventEmitter {
    public async close(): Promise<void> {}
}

async function createFixture(t: TestContext, options: {
    roots?: string[];
    watchEnabled?: boolean;
    prepare?: () => Promise<void>;
    execute?: (root: string, call: number) => Promise<{ mode: string; errorMessage?: string }>;
    mutationRuntime?: RootMutationRuntime;
    onLifecycleActivityChanged?: () => void;
} = {}) {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
    const roots = options.roots ?? ["/repo"];
    const publications = roots.map((root) => ({
        publicationId: `publication-${root}`,
        publication: { status: "complete", canonicalRoot: root, policy: {} },
    }));
    const watchers = new Map<string, FakeWatcher>();
    const ignored = new Map<string, (watchPath: string) => boolean>();
    const calls: string[] = [];
    const context = {
        listCurrentPublications: () => publications,
        getCurrentPublication: (root: string) => publications.find(({ publication }) => publication.canonicalRoot === root),
        getActiveIgnorePatterns: () => ["ignored/**"],
        inspectSourceFreshnessCheckpoint: async (root: string) => {
            await options.prepare?.();
            return { status: "valid", observationToken: "source-1", publicationId: `publication-${root}` };
        },
    };
    const manager = new SyncManager(context as never, {
        watchEnabled: options.watchEnabled !== false,
        onLifecycleActivityChanged: options.onLifecycleActivityChanged,
        mutationRuntime: options.mutationRuntime ?? {
            assertCurrent: () => {},
            runOutsideMutationScope: <T>(work: () => T) => work(),
            getCurrentOperation: () => undefined,
            getActiveMutation: () => undefined,
        } as never,
    });
    const internal = manager as unknown as {
        backgroundSyncFlight: Promise<void> | null;
        computeIgnoreControlSignature(root: string): Promise<string>;
        reconcileIgnoreRulesChange(...args: unknown[]): Promise<unknown>;
        runIgnoreReconcile(...args: unknown[]): Promise<unknown>;
        syncCodebase(root: string): Promise<unknown>;
    };
    t.mock.method(fs.promises, "stat", async () => ({ isDirectory: () => true } as never));
    t.mock.method(chokidar, "watch", (root: string, watchOptions: { ignored: (watchPath: string) => boolean }) => {
        const watcher = new FakeWatcher();
        watchers.set(root, watcher);
        ignored.set(root, watchOptions.ignored);
        return watcher as never;
    });
    t.mock.method(internal, "computeIgnoreControlSignature", async () => "control-1");
    t.mock.method(internal, "syncCodebase", async (root: string) => {
        calls.push(root);
        return await options.execute?.(root, calls.length) ?? { mode: "synced" };
    });
    await manager.startWatcherMode();
    for (const watcher of watchers.values()) watcher.emit("ready");
    manager.startBackgroundSync();
    t.after(async () => { await manager.stopAndDrainLifecycle(); });
    const advance = async (milliseconds: number) => {
        t.mock.timers.tick(milliseconds);
        await settle();
    };
    const change = (root = roots[0], relativePath = "src/file.ts") => {
        const watchPath = `${root}/${relativePath}`;
        if (!ignored.get(root)?.(watchPath)) watchers.get(root)?.emit("change", watchPath);
    };
    return { manager, internal, calls, publications, watchers, change, advance };
}

test("background sync sweeps retired publications in the parent before releasing the worker's lease", async (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "satori-background-gc-"));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const root = fs.realpathSync(directory);
    const runtime = new RootMutationRuntime({ stateDir: path.join(root, "leases") });
    const publication = { publication: { status: "complete", canonicalRoot: root, policy: {} } };
    const events: string[] = [];
    let operationId: string | undefined;
    const manager = new SyncManager({
        listCurrentPublications: () => [publication],
        getCurrentPublication: () => publication,
        inspectSourceFreshnessCheckpoint: () => ({ status: "valid", observationToken: "source", publicationId: "current" }),
        collectPublicationGarbage: async (path: string) => {
            assert.equal(path, root);
            runtime.assertCurrent(root);
            assert.equal(runtime.getCurrentOperation(root)?.id, operationId);
            events.push("sweep");
            return [];
        },
    } as never, {
        mutationRuntime: runtime,
        runSyncInWorker: async (_, execution) => {
            operationId = execution.id;
            runtime.updateCurrentOperation(root, "preflight");
            runtime.updateCurrentOperation(root, "publishing");
            events.push("published");
            return { terminalPhase: "completed", mode: "synced", stats: { added: 0, removed: 0, modified: 1 } };
        },
        onSyncCompleted: () => { events.push("verified"); },
    });
    await manager.handleSyncIndex();
    assert.deepEqual(events, ["published", "verified", "sweep"]);
    assert.equal(runtime.getActiveMutation(root), undefined);
});

test("watcher events debounce one global pass after two quiet seconds", async (t) => {
    const { calls, change, advance, manager } = await createFixture(t);
    change();
    await advance(1_000);
    change();
    await advance(1_999);
    assert.deepEqual(calls, []);
    await advance(1);
    assert.deepEqual(calls, ["/repo"]);
    assert.equal(manager.getWatcherObservation("/repo").pending, false);
    await advance(10_000);
    assert.equal(calls.length, 1);
});

test("watcher catch-up starts a new mutation after its scheduling mutation ends", async (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "satori-background-scope-"));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const root = path.join(directory, "repo");
    fs.mkdirSync(root);
    const runtime = new RootMutationRuntime({ stateDir: path.join(directory, "leases") });
    const completed: string[] = [];
    const { manager, change, advance, internal } = await createFixture(t, {
        roots: [root],
        mutationRuntime: runtime,
        execute: async () => runtime.run(root, "sync", (execution) => {
            runtime.updateCurrentOperation(root, "completed");
            completed.push(execution.id);
            return { mode: "synced" };
        }),
    });
    manager.stopBackgroundSync();
    // Mock timers omit Node's async-scope inheritance. Bind callbacks so this
    // deterministic timer reproduces the scope a real scheduled timer carries.
    const scheduleTimer = globalThis.setTimeout;
    t.mock.method(globalThis, "setTimeout", (...[callback, ...args]: Parameters<typeof setTimeout>) => (
        scheduleTimer(AsyncResource.bind(callback), ...args)
    ));
    let originalId = "";
    await runtime.run(root, "create", (execution) => {
        originalId = execution.id;
        manager.startBackgroundSync();
        change();
        runtime.updateCurrentOperation(root, "completed");
    });
    await advance(2_000);
    await internal.backgroundSyncFlight;
    assert.equal(completed.length, 1, "catch-up must acquire a fresh lease instead of reusing the expired create scope");
    assert.notEqual(completed[0], originalId);
    assert.equal(runtime.getOperation(root)?.action, "sync");
});

test("continuous watcher events force a pass at ten seconds", async (t) => {
    const { calls, change, advance } = await createFixture(t);
    change();
    for (let second = 1; second < 10; second += 1) {
        await advance(1_000);
        change();
    }
    await advance(999);
    assert.equal(calls.length, 0);
    await advance(1);
    assert.equal(calls.length, 1);
});

test("an event during a held pass stays pending and schedules one follow-up", async (t) => {
    const completion = deferred();
    const { calls, change, advance, manager } = await createFixture(t, {
        execute: async (_root, call) => {
            if (call === 1) await completion.promise;
            return { mode: "synced" };
        },
    });
    change();
    await advance(2_000);
    assert.equal(calls.length, 1);
    change();
    await advance(30_000);
    assert.equal(calls.length, 1, "a held automatic pass never overlaps another pass");
    completion.resolve();
    await settle();
    assert.equal(manager.getWatcherObservation("/repo").pending, true);
    await advance(1_999);
    assert.equal(calls.length, 1);
    await advance(1);
    assert.equal(calls.length, 2);
    assert.equal(manager.getWatcherObservation("/repo").pending, false);
    await advance(10_000);
    assert.equal(calls.length, 2);
});

test("multiple dirty roots execute sequentially in the existing global pass", async (t) => {
    const completion = deferred();
    let active = 0;
    let peak = 0;
    const { calls, change, advance } = await createFixture(t, {
        roots: ["/repo-a", "/repo-b"],
        execute: async (_root, call) => {
            active += 1;
            peak = Math.max(peak, active);
            if (call === 1) await completion.promise;
            active -= 1;
            return { mode: "synced" };
        },
    });
    change("/repo-a");
    change("/repo-b");
    await advance(2_000);
    assert.deepEqual(calls, ["/repo-a"]);
    completion.resolve();
    await settle();
    assert.deepEqual(calls, ["/repo-a", "/repo-b"]);
    assert.equal(peak, 1);
});

test("an automatic pass coalesces with an active writer and retains its later event", async (t) => {
    const completion = deferred();
    const { calls, change, advance, manager } = await createFixture(t, {
        execute: async (_root, call) => {
            if (call === 1) await completion.promise;
            return { mode: "synced" };
        },
    });
    const explicit = manager.ensureFreshness("/repo", 0, { skipIgnoreControlCheck: true });
    await settle();
    assert.equal(calls.length, 1);
    change();
    await advance(2_000);
    assert.equal(calls.length, 1);
    assert.equal(
        manager.getActiveLifecycleOperationCount(),
        2,
        "the held automatic pass and the explicit writer are both lifecycle operations",
    );
    completion.resolve();
    await explicit;
    await settle();
    assert.equal(manager.getWatcherObservation("/repo").pending, true);
    await advance(2_000);
    assert.equal(calls.length, 2);
    assert.equal(manager.getWatcherObservation("/repo").pending, false);
});

test("read freshness returns the completed publication while an automatic writer stays held", async (t) => {
    const completion = deferred();
    const { calls, change, advance, manager, publications } = await createFixture(t, {
        execute: async () => { await completion.promise; return { mode: "synced" }; },
    });
    change();
    await advance(2_000);
    let readFinished = false;
    const read = manager.assessReadFreshness("/repo", 60_000, {
        preparedPublication: publications[0] as never,
    }).then((decision) => { readFinished = true; return decision; });
    await settle();
    assert.equal(readFinished, true, "read assessment never joins the automatic writer");
    assert.equal((await read).mode, "read_only");
    assert.equal(
        manager.getActiveLifecycleOperationCount(),
        2,
        "the held automatic pass and its in-flight sync are both lifecycle operations",
    );
    assert.equal(calls.length, 1);
    completion.resolve();
    await settle();
});

test("stop joins the admitted root and prevents later roots in that automatic pass", async (t) => {
    const completion = deferred();
    const { calls, change, advance, manager } = await createFixture(t, {
        roots: ["/repo-a", "/repo-b"],
        execute: async () => { await completion.promise; return { mode: "synced" }; },
    });
    change("/repo-a");
    change("/repo-b");
    await advance(2_000);
    const stopping = manager.stopAndDrainLifecycle();
    completion.resolve();
    await stopping;
    assert.deepEqual(calls, ["/repo-a"]);
    await advance(200_000);
    assert.deepEqual(calls, ["/repo-a"]);
});

for (const failure of ["throw", "reported"] as const) {
    test(`${failure} sync failures retain pending edits without a two-second retry loop`, async (t) => {
        let failing = true;
        const { calls, change, advance, manager } = await createFixture(t, {
            execute: async () => {
                if (!failing) return { mode: "synced" };
                if (failure === "throw") throw new Error("injected persistent failure");
                return { mode: "synced", errorMessage: "injected persistent failure" };
            },
        });
        change();
        await advance(2_000);
        assert.equal(calls.length, 1);
        assert.equal(manager.getBackgroundSyncRetryDiagnostics("/repo")?.lastErrorMessage, "injected persistent failure");
        for (let step = 0; step < 30; step += 1) {
            change();
            await advance(2_000);
        }
        assert.equal(calls.length, 1, "later edits do not bypass a failed root's retry delay");
        assert.equal(manager.getWatcherObservation("/repo").pending, true);
        await advance(119_999);
        assert.equal(calls.length, 1);
        failing = false;
        await advance(1);
        assert.equal(calls.length, 2, "the periodic retry recovers the failed root");
        assert.equal(manager.getWatcherObservation("/repo").pending, false);
        change();
        await advance(2_000);
        assert.equal(calls.length, 3, "successful recovery restores prompt catch-up");
    });
}

test("a retired admission policy pauses only that publication and resumes after repair", async t => {
    const { manager, publications, calls } = await createFixture(t, { roots: ["/old", "/healthy"] });
    const old = publications[0]!.publication;
    // Digest emitted by the previous admission policy for these exact inputs.
    old.policy = {
        profile: "default", supportedExtensions: [".ts"], effectiveIgnorePatterns: [],
        policyHash: "a0ff27b0114efaa34d4a011cf974f85f15724fa0d855dd156820d6dedeb3f838",
    };
    await manager.handleSyncIndex();
    await manager.handleSyncIndex();
    assert.deepEqual(calls, ["/healthy"]);
    assert.equal(manager.getBackgroundSyncRetryDiagnostics("/old")?.reason, "requires_reindex");
    old.policy = {};
    await manager.handleSyncIndex();
    assert.ok(calls.includes("/old"));
    assert.equal(manager.getBackgroundSyncRetryDiagnostics("/old"), undefined);
});

test("a failing root does not slow healthy roots or retry when their watcher events arrive", async (t) => {
    const { calls, change, advance, manager } = await createFixture(t, {
        roots: ["/repo-a", "/repo-b"],
        execute: async (root) => {
            if (root === "/repo-a") throw new Error("injected root failure");
            return { mode: "synced" };
        },
    });
    change("/repo-a");
    change("/repo-b");
    await advance(2_000);
    assert.deepEqual(calls, ["/repo-a", "/repo-b"]);
    for (let edit = 0; edit < 3; edit += 1) {
        change("/repo-b");
        await advance(2_000);
    }
    assert.equal(calls.filter(root => root === "/repo-a").length, 1);
    assert.equal(calls.filter(root => root === "/repo-b").length, 4);
    assert.equal(manager.getWatcherObservation("/repo-a").pending, true);
    assert.equal(manager.getWatcherObservation("/repo-b").pending, false);
});

test("a successful explicit sync clears automatic failure cooldown", async (t) => {
    let failing = true;
    const { calls, change, advance, manager } = await createFixture(t, {
        execute: async () => {
            if (failing) throw new Error("injected root failure");
            return { mode: "synced" };
        },
    });
    change();
    await advance(2_000);
    failing = false;
    assert.equal((await manager.ensureFreshness("/repo", 0, { skipIgnoreControlCheck: true })).mode, "synced");
    change();
    await advance(2_000);
    assert.equal(calls.length, 3);
    assert.equal(manager.getWatcherObservation("/repo").pending, false);
});

test("a busy root keeps its event pending and retries no sooner than two seconds", async (t) => {
    const { calls, change, advance, manager } = await createFixture(t, {
        execute: async (_root, call) => ({ mode: call === 1 ? "skipped_mutation_in_progress" : "synced" }),
    });
    change();
    await advance(2_000);
    assert.equal(calls.length, 1);
    assert.equal(manager.getWatcherObservation("/repo").pending, true);
    await advance(1_999);
    assert.equal(calls.length, 1);
    await advance(1);
    assert.equal(calls.length, 2);
    assert.equal(manager.getWatcherObservation("/repo").pending, false);
});

for (const failure of ["throw", "reported"] as const) {
    test(`${failure} failure after stop does not restore cooldown on restart`, async (t) => {
        const completion = deferred();
        const { manager, calls, change, advance, watchers } = await createFixture(t, {
            execute: async (_root, call) => {
                if (call !== 1) return { mode: "synced" };
                await completion.promise;
                if (failure === "throw") throw new Error("injected shutdown failure");
                return { mode: "synced", errorMessage: "injected shutdown failure" };
            },
        });
        change();
        await advance(2_000);
        assert.equal(calls.length, 1);
        const stopping = manager.stopAndDrainLifecycle();
        await settle();
        completion.resolve();
        await stopping;
        await manager.startWatcherMode();
        for (const watcher of watchers.values()) watcher.emit("ready");
        manager.startBackgroundSync();
        change();
        await advance(2_000);
        assert.equal(calls.length, 2, "an admitted failure cannot recreate stopped scheduler state");
        assert.equal(manager.getWatcherObservation("/repo").pending, false);
    });
}

test("stopping background sync clears queued watcher timers", async (t) => {
    const { calls, change, advance, manager } = await createFixture(t);
    change();
    manager.stopBackgroundSync();
    change();
    await advance(200_000);
    assert.deepEqual(calls, []);
});

test("unwatch discards its queued watcher catch-up", async (t) => {
    const { calls, change, advance, manager } = await createFixture(t);
    change();
    await manager.unwatchCodebase("/repo");
    await advance(10_000);
    assert.deepEqual(calls, []);
});

test("watcher stop discards queued events and leaves periodic fallback", async (t) => {
    const { calls, change, advance, manager } = await createFixture(t);
    change();
    await manager.stopWatcherMode();
    await advance(10_000);
    assert.deepEqual(calls, []);
    await advance(170_000);
    assert.deepEqual(calls, ["/repo"]);
});

test("disabled watchers retain the five-second first and periodic fallback", async (t) => {
    const { calls, advance } = await createFixture(t, { watchEnabled: false });
    await advance(4_999);
    assert.deepEqual(calls, []);
    await advance(1);
    assert.equal(calls.length, 1);
    await advance(179_999);
    assert.equal(calls.length, 1);
    await advance(1);
    assert.equal(calls.length, 2);
});

test("watcher failure discards queued events and preserves periodic fallback", async (t) => {
    const { calls, watchers, change, advance } = await createFixture(t);
    change();
    watchers.get("/repo")?.emit("error", Object.assign(new Error("watch limit"), { code: "ENOSPC" }));
    await settle();
    await advance(10_000);
    assert.deepEqual(calls, []);
    await advance(170_000);
    assert.deepEqual(calls, ["/repo"]);
});

test("shutdown joins automatic preparation and completion before releasing ownership", async (t) => {
    const preparation = deferred();
    const completion = deferred();
    let preparing = false;
    const { calls, change, advance, manager } = await createFixture(t, {
        prepare: async () => { preparing = true; await preparation.promise; },
        execute: async () => { await completion.promise; return { mode: "synced" }; },
    });
    change();
    await advance(2_000);
    assert.equal(preparing, true);
    assert.equal(manager.getActiveLifecycleOperationCount(), 1);
    let drained = false;
    const stopping = manager.stopAndDrainLifecycle().then(() => { drained = true; });
    await settle();
    assert.equal(drained, false);
    preparation.resolve();
    await settle();
    assert.equal(calls.length, 1);
    assert.equal(drained, false);
    completion.resolve();
    await stopping;
    assert.equal(manager.getActiveLifecycleOperationCount(), 0);
    await advance(200_000);
    assert.equal(calls.length, 1);
});

test("ignored paths schedule nothing and ignore controls retain reconciliation", async (t) => {
    const { calls, change, advance, manager, internal, publications } = await createFixture(t);
    change("/repo", "ignored/file.ts");
    await advance(3_000);
    assert.equal(manager.getWatcherObservation("/repo").observedEventEpoch, 0);
    assert.deepEqual(calls, []);
    Object.assign(publications[0].publication.policy, { controlSignature: "old-control" });
    let reconciles = 0;
    t.mock.method(internal, "runIgnoreReconcile", async () => {
        reconciles += 1;
        return { mode: "reconciled_ignore_change" };
    });
    change("/repo", "ignored/.gitignore");
    assert.equal(manager.getWatcherObservation("/repo").latestEpochByReason.ignore_rules_changed, 1);
    await advance(2_000);
    assert.equal(reconciles, 1);
    assert.deepEqual(calls, []);
    assert.equal(manager.getWatcherObservation("/repo").pending, false);
});

test("stop drains an ignore reconcile that is still in flight after its root is unwatched", async (t) => {
    const completion = deferred();
    const { manager } = await createFixture(t, {
        mutationRuntime: {
            assertCurrent: () => {},
            isCurrent: () => true,
            run: async <T>(_root: string, _action: string, work: () => Promise<T>) => await work(),
            runOutsideMutationScope: <T>(work: () => T) => work(),
            getCurrentOperation: () => undefined,
            getActiveMutation: () => undefined,
            updateCurrentOperation: () => ({}),
        } as never,
    });
    const internal = manager as unknown as {
        reconcileIgnoreRulesChange(...args: unknown[]): Promise<unknown>;
        runIgnoreReconcile(root: string): Promise<unknown>;
    };
    t.mock.method(internal, "reconcileIgnoreRulesChange", async () => {
        await completion.promise;
        return { mode: "reconciled" };
    });
    const reconcile = internal.runIgnoreReconcile("/repo");
    await settle();
    await manager.unwatchCodebase("/repo");
    let stopped = false;
    const stopping = manager.stopAndDrainLifecycle().then(() => { stopped = true; });
    await settle();
    assert.equal(stopped, false, "stop must wait for the in-flight reconcile");
    completion.resolve();
    await reconcile;
    await stopping;
    assert.equal(stopped, true);
});

async function createIgnoreReconcileFixture() {
    const publication = {
        publicationId: "publication-/repo",
        publication: { status: "complete", canonicalRoot: "/repo", policy: {} },
    };
    const deleted: string[][] = [];
    const recreated: string[] = [];
    let activePatterns: string[] = [];
    const context = {
        listCurrentPublications: () => [publication],
        getCurrentPublication: () => publication,
        getPublicationSourceCheckpoint: () => ({
            fileHashes: [["src/keep.ts", "hash-keep"], ["ignored/file.ts", "hash-ignored"]],
        }),
        getActiveIgnorePatterns: () => activePatterns,
        observeIndexPolicyForIncrementalReconciliation: async () => ({ candidate: "policy" }),
        activateObservedIndexPolicyForIncrementalReconciliation: async () => true,
        recreateSynchronizerForCodebase: async (root: string) => { recreated.push(root); },
        deleteIndexedPathsByRelativePaths: async (_root: string, paths: string[]) => {
            deleted.push([...paths]);
        },
    };
    const manager = new SyncManager(context as never, {
        watchEnabled: false,
        mutationRuntime: {
            assertCurrent: () => {},
            runOutsideMutationScope: <T>(work: () => T) => work(),
            getCurrentOperation: () => undefined,
            getActiveMutation: () => undefined,
        } as never,
    });
    const internal = manager as unknown as {
        getIgnoreMatcherForCodebase(root: string): unknown;
        ensureFreshness(root: string, thresholdMs: number, options?: unknown): Promise<unknown>;
        reconcileIgnoreRulesChange(root: string): Promise<{
            mode: string;
            deletedFiles?: number;
            newlyIgnoredFiles?: number;
            addedFiles?: number;
            stats?: { added: number; removed: number; modified: number };
        }>;
    };
    // Seed the previous matcher before the ignore rules change so the
    // newly-ignored count comes from a real before/after comparison.
    internal.getIgnoreMatcherForCodebase("/repo");
    activePatterns = ["ignored/**"];
    return { internal, publication, deleted, recreated };
}

test("ignore reconcile never deletes from the live publication when the delta sync fails", async (t) => {
    const { internal, publication, deleted, recreated } = await createIgnoreReconcileFixture();
    const liveBefore = structuredClone(publication);
    t.mock.method(internal, "ensureFreshness", async () => {
        throw new Error("injected delta sync failure");
    });

    const decision = await internal.reconcileIgnoreRulesChange("/repo");

    assert.equal(decision.mode, "ignore_reload_failed");
    assert.deepEqual(
        deleted,
        [],
        "newly ignored paths are never deleted from the live published collection",
    );
    assert.deepEqual(
        recreated,
        ["/repo"],
        "the candidate synchronizer is still recreated for the atomic delta",
    );
    assert.deepEqual(
        publication,
        liveBefore,
        "the live published state stays untouched when the delta sync fails",
    );
});

test("ignore reconcile reports newly ignored paths without mutating the live publication", async (t) => {
    const { internal, publication, deleted, recreated } = await createIgnoreReconcileFixture();
    const liveBefore = structuredClone(publication);
    t.mock.method(internal, "ensureFreshness", async () => ({
        mode: "synced",
        lastSyncAt: new Date(1_000_000).toISOString(),
        stats: { added: 1, removed: 1, modified: 0 },
    }));

    const decision = await internal.reconcileIgnoreRulesChange("/repo");

    assert.equal(decision.mode, "reconciled_ignore_change");
    assert.equal(decision.deletedFiles, 1, "the newly ignored indexed path is reported as deleted");
    assert.equal(decision.newlyIgnoredFiles, 1);
    assert.equal(decision.addedFiles, 1);
    assert.equal(decision.stats?.removed, 1);
    assert.deepEqual(
        deleted,
        [],
        "the delta sync removes the path inside the candidate collection instead",
    );
    assert.deepEqual(recreated, ["/repo"]);
    assert.deepEqual(publication, liveBefore, "the live published state stays untouched");
});

test("ignore reconcile reports no deletions when the delta sync does not complete", async (t) => {
    const { internal, publication, deleted, recreated } = await createIgnoreReconcileFixture();
    const liveBefore = structuredClone(publication);
    t.mock.method(internal, "ensureFreshness", async () => ({
        mode: "skipped_requires_reindex",
        lastSyncAt: new Date(1_000_000).toISOString(),
        stats: { added: 0, removed: 0, modified: 0 },
    }));

    const decision = await internal.reconcileIgnoreRulesChange("/repo");

    assert.equal(decision.mode, "reconciled_ignore_change");
    assert.equal(
        decision.deletedFiles,
        0,
        "a skipped delta sync must not claim the newly ignored paths were deleted",
    );
    assert.equal(decision.newlyIgnoredFiles, 1);
    assert.deepEqual(deleted, []);
    assert.deepEqual(recreated, ["/repo"]);
    assert.deepEqual(publication, liveBefore, "the live published state stays untouched");
});

test("lifecycle activity counts in-flight syncs and ignore reconciles and notifies on each change", async (t) => {
    const syncGate = deferred();
    const reconcileGate = deferred();
    let notifications = 0;
    const { manager, internal } = await createFixture(t, {
        execute: async () => { await syncGate.promise; return { mode: "synced" }; },
        mutationRuntime: {
            assertCurrent: () => {},
            isCurrent: () => true,
            run: async <T>(_root: string, _action: string, work: () => Promise<T>) => await work(),
            runOutsideMutationScope: <T>(work: () => T) => work(),
            getCurrentOperation: () => undefined,
            getActiveMutation: () => undefined,
            updateCurrentOperation: () => ({}),
        } as never,
        onLifecycleActivityChanged: () => { notifications += 1; },
    });
    manager.stopBackgroundSync();
    await settle();
    assert.equal(manager.getActiveLifecycleOperationCount(), 0);

    const beforeSync = notifications;
    const sync = manager.ensureFreshness("/repo", 0, { skipIgnoreControlCheck: true });
    await settle();
    assert.equal(
        manager.getActiveLifecycleOperationCount(),
        1,
        "an in-flight sync counts as one lifecycle operation",
    );
    assert.ok(notifications > beforeSync, "starting a sync notifies activity listeners");
    const duringSync = notifications;
    syncGate.resolve();
    await sync;
    await settle();
    assert.equal(
        manager.getActiveLifecycleOperationCount(),
        0,
        "a finished sync releases its lifecycle operation",
    );
    assert.ok(notifications > duringSync, "finishing a sync notifies activity listeners");

    t.mock.method(internal, "reconcileIgnoreRulesChange", async () => {
        await reconcileGate.promise;
        return { mode: "reconciled_ignore_change" };
    });
    const beforeReconcile = notifications;
    const reconcile = internal.runIgnoreReconcile("/repo");
    await settle();
    assert.equal(
        manager.getActiveLifecycleOperationCount(),
        1,
        "an in-flight ignore reconcile counts as one lifecycle operation",
    );
    assert.ok(notifications > beforeReconcile, "starting an ignore reconcile notifies activity listeners");
    const duringReconcile = notifications;
    reconcileGate.resolve();
    await reconcile;
    await settle();
    assert.equal(
        manager.getActiveLifecycleOperationCount(),
        0,
        "a finished ignore reconcile releases its lifecycle operation",
    );
    assert.ok(notifications > duringReconcile, "finishing an ignore reconcile notifies activity listeners");
});

test("watcher_failed root does not bypass periodic threshold when another watched root edits", async (t) => {
    const { calls, watchers, change, advance, manager } = await createFixture(t, {
        roots: ["/repo-healthy", "/repo-failed"],
    });
    // Initial background sync at 5s establishes lastSyncTimes for both roots.
    await advance(5_000);
    assert.deepEqual(calls, ["/repo-healthy", "/repo-failed"]);

    // Simulate non-ENOSPC watcher failure on /repo-failed.
    watchers.get("/repo-failed")?.emit("error", Object.assign(new Error("manifest capacity exceeded"), { code: "EWATCH_MANIFEST_CAPACITY" }));
    await settle();
    const diag = manager.getPreparedReadDiagnostics("/repo-failed");
    assert.equal(diag.lastErrorCode, "EWATCH_MANIFEST_CAPACITY");
    assert.equal(diag.lastErrorMessage, "manifest capacity exceeded");
    assert.equal(diag.retryAttempts, 1);
    assert.ok(diag.failedAt && diag.nextRetryAt);

    // Three edits on /repo-healthy trigger 2s watcher sweeps — /repo-failed must NOT thrash.
    for (let i = 0; i < 3; i += 1) {
        change("/repo-healthy");
        await advance(2_000);
    }
    assert.equal(calls.filter(r => r === "/repo-healthy").length, 4);
    assert.equal(calls.filter(r => r === "/repo-failed").length, 1, "failed watcher must respect periodic threshold");
});

test("concurrent-edit SourceObservationChangedError retries promptly even with watcher_failed", async (t) => {
    let attempts = 0;
    const { calls, watchers, advance, manager } = await createFixture(t, {
        roots: ["/repo"],
        execute: async () => {
            attempts += 1;
            if (attempts === 1) {
                throw new SourceObservationChangedError("final_observation", ["tests/a.test.mjs"]);
            }
            return { mode: "synced" };
        },
    });
    watchers.get("/repo")?.emit("error", Object.assign(new Error("watch failed"), { code: "EWATCH_INSTALL" }));
    await settle();

    // First periodic tick at 5s hits SourceObservationChangedError.
    await advance(5_000);
    assert.equal(calls.length, 1);
    const retryDiag = manager.getBackgroundSyncRetryDiagnostics("/repo");
    assert.equal(retryDiag?.reason, "source_observation_changed");
    assert.equal(retryDiag?.attempts, 1);

    // Must wake at 5s retry delay (not 3 minutes!) and converge.
    await advance(4_999);
    assert.equal(calls.length, 1);
    await advance(1);
    assert.equal(calls.length, 2);
    assert.equal(manager.getBackgroundSyncRetryDiagnostics("/repo"), undefined);
});

test("failed watcher respects registration backoff on repeated touches and self-heals after backoff expires", async (t) => {
    let watchCalls = 0;
    const { watchers, advance, manager } = await createFixture(t, { roots: ["/repo"] });
    const origWatch = chokidar.watch;
    t.mock.method(chokidar, "watch", (...args: Parameters<typeof origWatch>) => {
        watchCalls += 1;
        return origWatch(...args);
    });
    watchers.get("/repo")?.emit("error", Object.assign(new Error("transient error"), { code: "EIO" }));
    await settle();

    // Immediate repeated touches must not re-walk or re-register while in backoff.
    await manager.touchWatchedCodebase("/repo", { search: true });
    await manager.touchWatchedCodebase("/repo", { search: true });
    assert.equal(watchCalls, 0, "touches during backoff must not re-attempt registration");

    // Advance past 30s backoff and trigger periodic sweep — watcher self-heals.
    await advance(180_000);
    assert.equal(watchCalls, 1, "periodic pass retries failed watcher once backoff expires");
    assert.equal(manager.getPreparedReadDiagnostics("/repo").lastErrorCode, undefined);
});

test("active watched roots enforce LRU capacity and demote cold idle roots cleanly to index_snapshot", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
    const roots = ["/repo-1", "/repo-2", "/repo-3"];
    const publications = roots.map((root, idx) => ({
        publicationId: `pub-${idx}`,
        publication: { status: "complete", canonicalRoot: root, createdAt: new Date(1_000 + idx * 100).toISOString(), policy: {} },
    }));
    const closed: string[] = [];
    const watchers = new Map<string, FakeWatcher>();
    const manager = new SyncManager({
        listCurrentPublications: () => publications,
        getCurrentPublication: (root: string) => publications.find(p => p.publication.canonicalRoot === root),
        getActiveIgnorePatterns: () => [],
        inspectSourceFreshnessCheckpoint: async (root: string) => ({ status: "valid", observationToken: "tok", publicationId: root }),
        getCurrentPublicationSourceObservation: () => "tok",
    } as never, {
        watchEnabled: true,
        maxWatchedCodebases: 2,
        mutationRuntime: {
            assertCurrent: () => {},
            runOutsideMutationScope: <T>(work: () => T) => work(),
            getCurrentOperation: () => undefined,
            getActiveMutation: () => undefined,
        } as never,
    });
    t.mock.method(fs.promises, "stat", async () => ({ isDirectory: () => true } as never));
    t.mock.method(chokidar, "watch", (root: string) => {
        const w = new FakeWatcher();
        const origClose = w.close.bind(w);
        w.close = async () => { closed.push(root); await origClose(); };
        watchers.set(root, w);
        return w as never;
    });
    t.after(() => manager.stopAndDrainLifecycle());

    await manager.startWatcherMode();
    for (const w of watchers.values()) w.emit("ready");
    // Most recently created 2 roots (/repo-3, /repo-2) are watched; /repo-1 stays unregistered.
    assert.equal(manager.getPreparedReadDiagnostics("/repo-3").watcherActive, true);
    assert.equal(manager.getPreparedReadDiagnostics("/repo-2").watcherActive, true);
    assert.equal(manager.getPreparedReadDiagnostics("/repo-1").rootRegistered, false);

    // Touch /repo-2 so /repo-3 becomes oldest, then touch /repo-1 -> evicts /repo-3 cleanly.
    t.mock.timers.tick(1_000);
    await manager.touchWatchedCodebase("/repo-2", { search: true });
    t.mock.timers.tick(1_000);
    await manager.touchWatchedCodebase("/repo-1", { search: true });
    watchers.get("/repo-1")?.emit("ready");

    assert.deepEqual(closed, ["/repo-3"]);
    assert.equal(manager.getPreparedReadDiagnostics("/repo-1").watcherActive, true);
    assert.equal(manager.getPreparedReadDiagnostics("/repo-2").watcherActive, true);
    assert.equal(manager.getPreparedReadDiagnostics("/repo-3").rootRegistered, false);
    assert.equal(manager.getPreparedReadDiagnostics("/repo-3").lastErrorCode, undefined);
});

test("watcher backoff grows across reinstalls and resets after a stable period", async (t) => {
    const { watchers, advance, manager } = await createFixture(t);
    const fail = async () => {
        const watcher = watchers.get("/repo")!;
        // A burst from one watcher counts as one failure.
        watcher.emit("error", Object.assign(new Error("flapping"), { code: "EIO" }));
        watcher.emit("error", Object.assign(new Error("flapping"), { code: "EIO" }));
        await settle();
        const diagnostics = manager.getPreparedReadDiagnostics("/repo");
        return [diagnostics.retryAttempts, Date.parse(diagnostics.nextRetryAt!) - Date.now()];
    };
    const reinstall = async () => {
        await manager.registerCodebaseWatcher("/repo", { forceRetry: true });
        assert.equal(manager.getPreparedReadDiagnostics("/repo").lastErrorCode, undefined);
    };
    assert.deepEqual(await fail(), [1, 30_000]);
    await reinstall();
    assert.deepEqual(await fail(), [2, 60_000]);
    await reinstall();
    assert.deepEqual(await fail(), [3, 120_000]);
    await reinstall();
    await advance(5 * 60_000);
    assert.deepEqual(await fail(), [1, 30_000]);
});

test("a retry record for an index removed elsewhere stops waking background sync", async (t) => {
    const { manager, publications, advance } = await createFixture(t, {
        roots: ["/gone", "/other"],
        execute: async (root) => {
            if (root === "/gone") throw new SourceObservationChangedError("final_observation", ["a.ts"]);
            return { mode: "synced" };
        },
    });
    await advance(5_000);
    assert.equal(manager.getBackgroundSyncRetryDiagnostics("/gone")?.attempts, 1);
    publications.splice(0, 1);
    const pass = t.mock.method(manager, "handleSyncIndex");
    for (let second = 0; second < 120; second += 1) await advance(1_000);
    assert.equal(manager.getBackgroundSyncRetryDiagnostics("/gone"), undefined);
    assert.equal(pass.mock.callCount(), 1, "only the already scheduled retry runs before the periodic interval");
});
