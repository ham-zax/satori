import test from "node:test";
import assert from "node:assert/strict";
import { PreparedReadCache } from "./prepared-read-cache.js";

test("prepared read cache reuses only an identical authority observation", () => {
    const cache = new PreparedReadCache<{ root: string }>();
    cache.seed("/repo", { root: "/repo" }, "proof-1", 0);

    assert.deepEqual(cache.get("/repo/src", 1, (path, root) => path.startsWith(root), () => "proof-1"), {
        root: "/repo",
    });
    assert.equal(cache.get("/repo/src", 2, (path, root) => path.startsWith(root), () => "proof-2"), null);
    assert.equal(cache.size, 0);
});

test("prepared read cache is idle-bounded, root-bounded, and LRU-bounded", () => {
    const cache = new PreparedReadCache<number>(2, 10);
    cache.seed("/a", 1, "a", 0);
    cache.seed("/b", 2, "b", 1);
    cache.get("/a/x", 2, (path, root) => path.startsWith(root), () => "a");
    cache.seed("/c", 3, "c", 3);

    assert.equal(cache.get("/b", 3, (path, root) => path.startsWith(root), () => "b"), null);
    assert.equal(cache.get("/a", 11, (path, root) => path.startsWith(root), () => "a"), 1);
    assert.equal(cache.get("/c", 14, (path, root) => path.startsWith(root), () => "c"), null);
    cache.evict("/a");
    assert.equal(cache.size, 0);
});

test("prepared read cache selects the deepest matching tracked root", () => {
    const cache = new PreparedReadCache<{ root: string }>();
    cache.seed("/repo", { root: "/repo" }, "parent", 0);
    cache.seed("/repo/packages/child", { root: "/repo/packages/child" }, "child", 0);

    assert.deepEqual(cache.get(
        "/repo/packages/child/src/index.ts",
        1,
        (targetPath, root) => targetPath === root || targetPath.startsWith(`${root}/`),
        (root) => root === "/repo" ? "parent" : "child",
    ), { root: "/repo/packages/child" });
});

test("prepared read cache exposes a deeply frozen vector candidate without evicting on navigation observation drift", () => {
    const cache = new PreparedReadCache<{ receipt: { collectionName: string } }>();
    const input = { receipt: { collectionName: "generation-a" } };
    cache.seed("/repo", input, "navigation-1", 0);
    // Caller mutations after seeding cannot affect the cached snapshot.
    input.receipt.collectionName = "mutated-input";

    const candidate = cache.getCandidate(
        "/repo/src/index.ts",
        1,
        (targetPath, root) => targetPath === root || targetPath.startsWith(`${root}/`),
    );
    assert.deepEqual(candidate, {
        root: "/repo",
        state: { receipt: { collectionName: "generation-a" } },
        observation: "navigation-1",
    });
    assert.ok(candidate);
    assert.throws(() => {
        candidate.state.receipt.collectionName = "forged";
    }, TypeError);

    assert.deepEqual(cache.getCandidate(
        "/repo/src/index.ts",
        2,
        (targetPath, root) => targetPath === root || targetPath.startsWith(`${root}/`),
    )?.state, { receipt: { collectionName: "generation-a" } });
    assert.equal(cache.size, 1);
});

test("prepared read cache expires a frequently used proof at its absolute age", () => {
    const cache = new PreparedReadCache<{ receipt: string }>(32, 10, 20);
    cache.seed("/repo", { receipt: "proof-1" }, "authority-1", 0);

    assert.equal(cache.lookupCandidate("/repo/src", 9, (path, root) => path.startsWith(root)).status, "hit");
    cache.seed("/repo", { receipt: "proof-2" }, "authority-1", 9, true);
    assert.equal(cache.lookupCandidate("/repo/src", 18, (path, root) => path.startsWith(root)).status, "hit");
    assert.deepEqual(
        cache.lookupCandidate("/repo/src", 20, (path, root) => path.startsWith(root)),
        { status: "miss", reason: "proof_expired" },
    );
    assert.equal(cache.size, 0);
});

test("prepared read cache preserves proof age across a warm navigation observation change", () => {
    const cache = new PreparedReadCache<{ receipt: string }>(32, 100, 20);
    cache.seed("/repo", { receipt: "proof-1" }, "navigation-1", 0);
    cache.seed("/repo", { receipt: "proof-1" }, "navigation-2", 19, true);

    assert.deepEqual(
        cache.lookupCandidate("/repo/src", 20, (path, root) => path.startsWith(root)),
        { status: "miss", reason: "proof_expired" },
    );
});

test("prepared read cache resets proof age after a cold proof", () => {
    const cache = new PreparedReadCache<{ receipt: string }>(32, 100, 20);
    cache.seed("/repo", { receipt: "proof-1" }, "navigation-1", 0);
    cache.seed("/repo", { receipt: "proof-2" }, "navigation-1", 19);

    assert.equal(
        cache.lookupCandidate("/repo/src", 20, (path, root) => path.startsWith(root)).status,
        "hit",
    );
});

test("prepared read cache does not fall back to a parent when the deepest proof expires", () => {
    const cache = new PreparedReadCache<{ root: string }>(32, 100, 20);
    cache.seed("/repo", { root: "/repo" }, "parent", 10);
    cache.seed("/repo/packages/child", { root: "/repo/packages/child" }, "child", 0);

    assert.deepEqual(
        cache.lookupCandidate(
            "/repo/packages/child/src/index.ts",
            20,
            (targetPath, root) => targetPath === root || targetPath.startsWith(`${root}/`),
        ),
        { status: "miss", reason: "proof_expired" },
    );
    assert.equal(cache.size, 1);
});

test("prepared read cache reuses one frozen snapshot per root without re-cloning on hits or warm reseeds", () => {
    const cache = new PreparedReadCache<{ sequence: number }>();
    cache.seed("/repo", { sequence: 0 }, "authority", 0);
    const first = cache.getCandidate("/repo/src/index.ts", 1, (targetPath, root) => targetPath.startsWith(root));
    assert.ok(first);

    for (let sequence = 2; sequence <= 100; sequence += 1) {
        const candidate = cache.getCandidate(
            "/repo/src/index.ts",
            sequence,
            (targetPath, root) => targetPath.startsWith(root),
        );
        assert.ok(candidate);
        assert.equal(candidate.state, first.state);
        assert.throws(() => {
            candidate.state.sequence = sequence;
        }, TypeError);
    }

    // Re-seeding with the cached frozen snapshot preserves the exact object without re-cloning.
    cache.seed("/repo", first.state, "authority", 100, true);
    const afterReseed = cache.getCandidate("/repo", 101, (targetPath, root) => targetPath.startsWith(root));
    assert.equal(afterReseed?.state, first.state);
    assert.equal(cache.size, 1);
    assert.deepEqual(afterReseed?.state, { sequence: 0 });
});

test("prepared read cache isolates collections and binary data between readers", () => {
    const cache = new PreparedReadCache<{
        lookup: Map<string, number>;
        tags: Set<string>;
        bytes?: Uint8Array;
    }>();
    const within = (target: string, root: string) => target === root;
    const original = { lookup: new Map([["item", 1]]), tags: new Set(["original"]) };
    cache.seed("/repo", original, "authority", 0);
    original.lookup.set("item", 9);
    const first = cache.getCandidate("/repo", 1, within);
    assert.ok(first);
    assert.equal(first.state.lookup.get("item"), 1);
    first.state.lookup.set("item", 2);
    first.state.tags.add("other");
    const next = cache.getCandidate("/repo", 2, within);
    assert.equal(next?.state.lookup.get("item"), 1);
    assert.deepEqual(next?.state.tags, new Set(["original"]));

    cache.seed("/repo", { ...original, bytes: new Uint8Array([3]) }, "authority", 3);
    const binary = cache.getCandidate("/repo", 4, within);
    assert.ok(binary?.state.bytes);
    binary.state.bytes[0] = 8;
    assert.equal(cache.getCandidate("/repo", 5, within)?.state.bytes?.[0], 3);
});

test("prepared read cache remains root-bounded across repeated multi-root access", () => {
    const cache = new PreparedReadCache<{ root: number }>();
    for (let root = 0; root < 20; root += 1) {
        const rootPath = `/repo-${root}`;
        cache.seed(rootPath, { root }, `authority-${root}`, 0);
        for (let access = 1; access <= 5; access += 1) {
            assert.ok(cache.getCandidate(
                `${rootPath}/src/index.ts`,
                access,
                (targetPath, candidateRoot) => targetPath.startsWith(candidateRoot),
            ));
        }
    }

    assert.equal(cache.size, 20);
});
