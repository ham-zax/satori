import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { PublicationLease } from "@satori-code/core";
import { PreparedPublicationReadSession } from "../core/prepared-publication-read-session.js";
import { createSessionWorkspacePolicy } from "../core/session-workspace-policy.js";
import { toolRegistry } from "./registry.js";
import type { ToolContext } from "./types.js";

async function waitUntil(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
        if (Date.now() >= deadline) return false;
        await new Promise(resolve => setTimeout(resolve, 5));
    }
    return true;
}

/**
 * Put a `git` shim first on PATH whose `status` calls capture the real output
 * and then block until released. The marker files make the relative order of
 * "status captured" vs "test mutates the checkout" explicit instead of racing
 * the subprocess, so admission-time vs post-read observation is deterministic:
 * if a status marker appears during the read, its capture provably predates
 * the mutation; if none appears, the mutation still lands before the read
 * returns, so a post-read observation provably sees it.
 */
function installGitStatusGate() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-git-gate-"));
    const realGit = (process.env.PATH ?? "").split(path.delimiter)
        .map(entry => path.join(entry, "git"))
        .find(candidate => { try { fs.accessSync(candidate, fs.constants.X_OK); return true; } catch { return false; } });
    assert.ok(realGit, "git must be on PATH to run this test");
    const binDir = path.join(dir, "bin");
    fs.mkdirSync(binDir);
    fs.writeFileSync(path.join(binDir, "git"), [
        "#!/bin/sh",
        `REAL=${JSON.stringify(realGit)}`,
        `CTRL=${JSON.stringify(dir)}`,
        'for arg in "$@"; do',
        '  if [ "$arg" = status ]; then',
        '    printf "x\\n" >> "$CTRL/count"',
        '    "$REAL" "$@" > "$CTRL/captured.out" 2> "$CTRL/captured.err"',
        "    code=$?",
        '    touch "$CTRL/started"',
        "    i=0",
        '    while [ ! -e "$CTRL/release" ] && [ "$i" -lt 600 ]; do sleep 0.025; i=$((i + 1)); done',
        '    cat "$CTRL/captured.out"',
        "    exit $code",
        "  fi",
        "done",
        'exec "$REAL" "$@"',
        "",
    ].join("\n"), { mode: 0o755 });
    const previousPath = process.env.PATH;
    process.env.PATH = `${binDir}${path.delimiter}${previousPath ?? ""}`;
    let restored = false;
    const restore = () => {
        if (restored) return;
        restored = true;
        if (previousPath === undefined) delete process.env.PATH;
        else process.env.PATH = previousPath;
    };
    const files = ["count", "started", "captured.out", "captured.err", "release"];
    return {
        reset: () => { for (const name of files) fs.rmSync(path.join(dir, name), { force: true }); },
        release: () => fs.writeFileSync(path.join(dir, "release"), ""),
        started: () => fs.existsSync(path.join(dir, "started")),
        invoked: () => fs.existsSync(path.join(dir, "count")),
        count: () => {
            const file = path.join(dir, "count");
            return fs.existsSync(file)
                ? fs.readFileSync(file, "utf8").split("\n").filter((line) => line.length > 0).length
                : 0;
        },
        restore,
        cleanup: () => { restore(); fs.rmSync(dir, { recursive: true, force: true }); },
    };
}

test("pinned navigation checks the admitted publication and the checkout before and after reading", async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "satori-pin-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
    git("init", "-q");
    const file = path.join(root, "main.ts");
    fs.writeFileSync(file, "export const x = 1;");
    git("add", "main.ts");
    git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", "test");
    const commit = git("rev-parse", "HEAD");
    git("checkout", "--detach", "-q", commit);
    const clean = { commit, dirty: false };
    let indexed: typeof clean | undefined = clean;
    let reads = 0;
    let releases = 0;
    let mutate = false;
    const session = new PreparedPublicationReadSession({
        prepareReadiness: async () => ({}),
        acquirePublicationLease: () => ({
            id: "leased", publication: { id: "leased", canonicalRoot: root, git: indexed },
            release: () => { releases++; },
        } as PublicationLease),
        isLeaseAdmitted: () => true,
    });
    const ctx = {
        workspacePolicy: createSessionWorkspacePolicy({ roots: [root], homeDirectory: os.homedir(), stateRoot: "/state" }),
        toolHandlers: {
            handleFileOutline: async () => {
                const outcome = await session.read(async () => {
                    reads++;
                    if (mutate) fs.appendFileSync(file, " // changed");
                    return { content: [{ type: "text", text: JSON.stringify({ status: "ok", secret: "source" }) }] };
                });
                assert.equal(outcome.status, "completed");
                return outcome.result;
            },
        },
    } as unknown as ToolContext;
    const request = async (revision?: string) => {
        const result = await toolRegistry.file_outline.execute({ path: root, file: "main.ts", revision }, ctx);
        return JSON.parse(result.content[0].text);
    };
    assert.deepEqual((await request()).revision, { publicationId: "leased", indexed: clean, current: clean });
    assert.equal((await request(commit)).secret, "source");
    assert.equal((await request("a".repeat(40))).code, "REVISION_MISMATCH");
    indexed = undefined;
    assert.equal((await request(commit)).code, "REVISION_UNVERIFIED");
    indexed = { commit, dirty: true };
    assert.equal((await request(commit)).code, "REVISION_MISMATCH");
    assert.equal(reads, 2);
    indexed = clean;
    mutate = true;
    const changed = await request(commit);
    assert.equal(changed.code, "REVISION_MISMATCH");
    assert.equal(changed.secret, undefined);
    assert.equal((await request(commit)).code, "REVISION_MISMATCH");
    assert.equal(reads, 3);
    assert.equal(releases, 7);
    mutate = false;
    const live = await request();
    assert.equal(live.revision.current.dirty, true);
    assert.equal(live.revision.indexed.dirty, false);
});

test("unpinned revision observes the checkout after the read completes", async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "satori-revision-overlap-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
    git("init", "-q");
    const file = path.join(root, "main.ts");
    fs.writeFileSync(file, "export const x = 1;");
    git("add", "main.ts");
    git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", "test");
    const commit = git("rev-parse", "HEAD");
    const clean = { commit, dirty: false };
    let gate: ReturnType<typeof installGitStatusGate> | undefined;
    const session = new PreparedPublicationReadSession({
        prepareReadiness: async () => ({}),
        acquirePublicationLease: () => ({
            id: "leased", publication: { id: "leased", canonicalRoot: root, git: clean },
            release: () => undefined,
        } as PublicationLease),
        isLeaseAdmitted: () => true,
    });
    const ctx = {
        workspacePolicy: createSessionWorkspacePolicy({ roots: [root], homeDirectory: os.homedir(), stateRoot: "/state" }),
        toolHandlers: {
            handleFileOutline: async () => {
                const outcome = await session.read(async () => {
                    const activeGate = gate;
                    if (activeGate) {
                        // If an observation started at admission, the gate has
                        // already captured the clean status by the time its
                        // marker appears; if none started, this wait expires.
                        // Either way the mutation lands before the read
                        // returns, so only a post-read observation can see it.
                        await waitUntil(() => activeGate.started(), 2000);
                        fs.appendFileSync(file, " // changed during read");
                        activeGate.release();
                    }
                    return { content: [{ type: "text", text: JSON.stringify({ status: "ok" }) }] };
                });
                assert.equal(outcome.status, "completed");
                return outcome.result;
            },
        },
    } as unknown as ToolContext;
    const request = async (revision?: string) => {
        const result = await toolRegistry.file_outline.execute({ path: root, file: "main.ts", revision }, ctx);
        return JSON.parse(result.content[0].text);
    };

    // Clean checkout: the label matches the indexed identity.
    assert.deepEqual((await request()).revision, { publicationId: "leased", indexed: clean, current: clean });

    // A checkout already dirty at admission is reported dirty, even though the
    // indexed snapshot is clean.
    fs.appendFileSync(file, " // dirty before read");
    const dirty = await request();
    assert.equal(dirty.revision.current.dirty, true);
    assert.equal(dirty.revision.indexed.dirty, false);
    git("checkout", "--", "main.ts");

    // A mutation made during an unpinned read is reflected in that same
    // response: the labelled `current` checkout is observed after the read,
    // not captured at admission. The gate makes this deterministic — an
    // admission-time scan would have captured the clean status (and be
    // blocked on the gate) before the mutation above.
    git("checkout", "--", "main.ts");
    gate = installGitStatusGate();
    t.after(() => gate?.cleanup());
    gate.reset();
    const mutated = await request();
    assert.equal(mutated.revision.current.dirty, true);
    assert.equal(mutated.revision.indexed.dirty, false);
    gate.restore();
});

test("unpinned early error or throw starts no checkout observation", async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "satori-revision-early-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
    git("init", "-q");
    fs.writeFileSync(path.join(root, "main.ts"), "export const x = 1;");
    git("add", "main.ts");
    git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", "test");
    const gate = installGitStatusGate();
    t.after(() => gate.cleanup());
    const { withNavigationRevision, bindNavigationRevision } = await import("../core/navigation-revision.js");
    const ref = { id: "p".repeat(64), publication: { canonicalRoot: root } } as never;

    // An error response returns before any post-read observation; starting a
    // git status at admission would abandon that subprocess unseen.
    gate.reset();
    const errored = await withNavigationRevision("file_outline", undefined, undefined, async () => {
        await bindNavigationRevision(ref);
        gate.release();
        return { isError: true, content: [{ type: "text", text: "boom" }] };
    });
    assert.equal(errored.isError, true);
    assert.equal(await waitUntil(() => gate.invoked(), 1000), false,
        "an error response must not start a git status observation");

    gate.reset();
    await assert.rejects(withNavigationRevision("file_outline", undefined, undefined, async () => {
        await bindNavigationRevision(ref);
        gate.release();
        throw new Error("boom");
    }), /boom/);
    assert.equal(await waitUntil(() => gate.invoked(), 1000), false,
        "a throw must not start a git status observation");
    gate.restore();
});

test("script revision scope skips read_file observation, coalesces unpinned calls, and keeps pinned checks fresh", async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "satori-script-revision-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
    git("init", "-q");
    fs.writeFileSync(path.join(root, "main.ts"), "export const x = 1;");
    git("add", "main.ts");
    git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", "test");
    const commit = git("rev-parse", "HEAD");
    const clean = { commit, dirty: false };
    const { withNavigationRevision, bindNavigationRevision, withScriptRevisionScope } =
        await import("../core/navigation-revision.js");
    const ref = {
        id: "leased",
        publication: { id: "leased", canonicalRoot: root, git: clean },
    } as never;
    const outline = async () => {
        await bindNavigationRevision(ref);
        return { content: [{ type: "text" as const, text: JSON.stringify({ status: "ok" }) }] };
    };
    const gate = installGitStatusGate();
    t.after(() => gate.cleanup());
    gate.reset();
    gate.release();

    await withScriptRevisionScope(async () => {
        for (let index = 0; index < 2; index++) {
            const read = await withNavigationRevision("read_file", undefined, undefined, async () => {
                await bindNavigationRevision(ref);
                return { content: [{ type: "text", text: '{"a":1}' }] };
            });
            assert.equal(read.content[0]?.text, '{"a":1}');
        }
        assert.equal(gate.count(), 0, "unpinned nested read_file calls must not run git status");

        const results = await Promise.all([
            withNavigationRevision("file_outline", undefined, undefined, outline),
            withNavigationRevision("search_codebase", undefined, undefined, outline),
            withNavigationRevision("call_graph", undefined, undefined, outline),
        ]);
        for (const result of results) {
            const payload = JSON.parse(result.content[0]!.text);
            assert.equal(payload.status, "ok");
            assert.deepEqual(payload.revision.current, clean);
        }
        assert.equal(gate.count(), 1, "unpinned nested calls on one root share one git status");

        const beforePinned = gate.count();
        const pinned = await withNavigationRevision("file_outline", commit, undefined, outline);
        assert.equal(pinned.isError, undefined);
        assert.equal(JSON.parse(pinned.content[0]!.text).status, "ok");
        assert.equal(gate.count() - beforePinned, 2, "pinned calls keep admission and post-read git status checks");
    });
    gate.restore();
});
