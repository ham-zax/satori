import assert from "node:assert/strict";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { collectSourceObservationDirectories } from "./source-observation-driver.js";

test("native directory manifests use the supplied policy, stay root bound, and return stable bounded JSON paths", async t => {
    const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "satori-source-observation-"));
    t.after(() => fs.promises.rm(directory, { recursive: true, force: true }));
    const root = path.join(directory, "root");
    await fs.promises.mkdir(path.join(root, "kept", "nested"), { recursive: true });
    await fs.promises.mkdir(path.join(root, "ignored", "nested"), { recursive: true });
    await fs.promises.mkdir(path.join(directory, "outside"));
    await fs.promises.symlink(path.join(directory, "outside"), path.join(root, "alias"));
    await fs.promises.writeFile(path.join(root, "file.ts"), "export const x = 1;");
    const input = {
        canonicalRoot: root,
        shouldIgnorePath: (candidate: string) => path.relative(root, candidate).startsWith("ignored"),
        maxDirectories: 10, maxBytes: 1_000,
    };
    const directories = await collectSourceObservationDirectories(input);
    assert.deepEqual(directories, [".", "kept", "kept/nested"]);
    await assert.rejects(() => collectSourceObservationDirectories({ ...input, maxDirectories: 1 }), /capacity/);
    await assert.rejects(() => collectSourceObservationDirectories({
        ...input, maxBytes: Buffer.byteLength(JSON.stringify(directories), "utf8") - 1,
    }), /capacity/);
    const abort = new AbortController();
    abort.abort(new Error("manifest cancelled"));
    await assert.rejects(() => collectSourceObservationDirectories({ ...input, signal: abort.signal }), /cancelled/);
});

test("native directory manifests reject a directory moved or replaced during enumeration", async t => {
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "satori-source-observation-race-"));
    t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
    await fs.promises.mkdir(path.join(root, "candidate", "nested"), { recursive: true });
    let moved = false;
    await assert.rejects(() => collectSourceObservationDirectories({
        canonicalRoot: root, maxDirectories: 10, maxBytes: 1_000,
        shouldIgnorePath: candidate => {
            if (!moved && candidate === path.join(root, "candidate")) {
                moved = true;
                fs.renameSync(candidate, path.join(root, "moved"));
            }
            return false;
        },
    }), /unreadable|moved|resolves/i);
    assert.equal(moved, true);
});
