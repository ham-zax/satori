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
