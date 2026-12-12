import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildRuntimeIndexFingerprint, type ContextMcpConfig } from "../config.js";
import { createSessionWorkspacePolicy } from "../core/session-workspace-policy.js";
import { SearchContinuationCoordinator, type FrozenSearchResultSet } from "../core/handlers.js";
import type { SearchRequestCoordinator } from "../core/search-request-coordinator.js";
import { SharedRuntimeHost } from "./shared-runtime.js";
import { parseNativeSessionState } from "./native-session-state.js";

function host(stateRoot: string) {
    const config: ContextMcpConfig = {
        name: "native-state-test", version: "1", stateRoot, executionProfile: "offline",
        networkPolicy: { kind: "local-only" }, vectorStoreProvider: "LanceDB",
        lanceDbPath: path.join(stateRoot, "vector", "lancedb"), encoderProvider: "Potion",
        encoderModel: "minishlab/potion-code-16M-v2@e9d2a44ca6a05ac6685f3b23709ea57eb7352d5b", encoderOutputDimension: 256, watchSyncEnabled: false,
    };
    return new SharedRuntimeHost(config, buildRuntimeIndexFingerprint(config, 256), "cli");
}
type SessionInternals = {
    continuationCoordinator: SearchContinuationCoordinator;
    resources: { localHandlers: { searchRequestCoordinator: SearchRequestCoordinator } };
};

test("native engine handoff restores original local owner and filters closed session scopes", async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "satori-native-state-"));
    const before = host(root);
    const policy = createSessionWorkspacePolicy({ roots: [path.join(root, "workspace")], stateRoot: root, homeDirectory: os.homedir() });
    const live = before.createSession(policy);
    const closed = before.createSession(policy);
    t.after(async () => { await live.shutdown(); await closed.shutdown(); await before.shutdown(); fs.rmSync(root, { recursive: true, force: true }); });
    const store = (session: typeof live) => {
        const inner = session as unknown as SessionInternals;
        const stored = inner.continuationCoordinator.store(inner.resources.localHandlers.searchRequestCoordinator, {
            value: { witness: session === live ? "live" : "closed" } as unknown as FrozenSearchResultSet,
            nextOffset: 3, reservedReplayBytes: 0, nowMs: Date.now(),
        });
        assert.equal(stored.status, "stored");
        if (stored.status !== "stored") throw new Error("store failed");
        return stored;
    };
    const liveHandle = store(live);
    const closedHandle = store(closed);
    const state = live.exportNativeState();
    const checkpoint = before.exportNativeCheckpoint();
    await live.shutdown(); await closed.shutdown(); await before.shutdown();

    const after = host(root);
    const restored = after.createSession(policy, { nativeState: state });
    const other = after.createSession(policy);
    t.after(async () => { await restored.shutdown(); await other.shutdown(); await after.shutdown(); });
    after.restoreNativeCheckpoint(checkpoint.body, [state]);
    const restoredInner = restored as unknown as SessionInternals;
    const actual = restoredInner.continuationCoordinator.lookup(liveHandle.handle, Date.now());
    assert.equal(actual.status, "hit");
    if (actual.status !== "hit") throw new Error("restore failed");
    assert.equal(actual.owner, restoredInner.resources.localHandlers.searchRequestCoordinator);
    assert.equal(actual.nextOffset, 3);
    assert.equal(actual.expiresAtMs, liveHandle.expiresAtMs);
    assert.equal(restoredInner.continuationCoordinator.lookup(closedHandle.handle, Date.now()).status, "not_found");
    assert.equal((other as unknown as SessionInternals).continuationCoordinator.lookup(liveHandle.handle, Date.now()).status, "not_found");
    assert.deepEqual(restored.exportNativeState(), state);
});

test("native session state rejects aliased owner roles, foreign scopes and malformed identity", () => {
    const scopeId = "a".repeat(48), ownerId = "b".repeat(48);
    const state = { scopeId, workspaceRoots: ["/workspace"], owners: { local: { scopeId, ownerId } } };
    assert.deepEqual(parseNativeSessionState(state), state);
    for (const invalid of [
        { ...state, scopeId: "bad" },
        { scopeId, owners: {} },
        { scopeId, owners: { local: { scopeId: "c".repeat(48), ownerId } } },
        { scopeId, owners: { local: { scopeId, ownerId }, vector_only: { scopeId, ownerId } } },
        { scopeId, owners: { local: { scopeId, ownerId }, arbitrary: { scopeId, ownerId: "d".repeat(48) } } },
    ]) assert.throws(() => parseNativeSessionState(invalid));
});

test("native session restore cannot retarget its canonical workspace through a changed symlink", async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "satori-native-scope-"));
    const firstRoot = path.join(root, "first"), secondRoot = path.join(root, "second"), alias = path.join(root, "alias");
    fs.mkdirSync(firstRoot); fs.mkdirSync(secondRoot); fs.symlinkSync(firstRoot, alias);
    const before = host(root);
    const policy = (roots: readonly string[]) => createSessionWorkspacePolicy({ roots, stateRoot: path.join(root, "state"), homeDirectory: os.homedir() });
    const first = before.createSession(policy([alias]));
    const state = first.exportNativeState();
    assert.deepEqual(state.workspaceRoots, [firstRoot]);
    await first.shutdown(); await before.shutdown();
    fs.unlinkSync(alias); fs.symlinkSync(secondRoot, alias);
    const after = host(root);
    assert.throws(() => after.createSession(policy([alias]), { nativeState: state }), /immutable scope/);
    const restored = after.createSession(policy(state.workspaceRoots), { nativeState: state });
    t.after(async () => { await restored.shutdown(); await after.shutdown(); fs.rmSync(root, { recursive: true, force: true }); });
    assert.deepEqual(restored.exportNativeState().workspaceRoots, [firstRoot]);
});
