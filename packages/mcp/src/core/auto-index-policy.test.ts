import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
    DEFAULT_AUTO_INDEX_MAX_FILES_FUSE,
    DEFAULT_OFFLINE_SESSION_OPEN_MAX_BYTES,
    DEFAULT_OFFLINE_TOOL_DEMAND_MAX_BYTES,
    evaluateAutoIndexPolicy,
    probeRepositoryScale,
    type RepositoryScaleProbe,
} from "./auto-index-policy.js";

function makeProbe(
    eligibleFiles: number,
    eligibleBytes: number,
    capped = false,
    status: RepositoryScaleProbe["status"] = capped ? "budget_exceeded" : "complete",
): RepositoryScaleProbe {
    return {
        rootPath: "/repo/test",
        isGitRepository: true,
        eligibleFiles,
        eligibleBytes,
        estimatedTokens: Math.ceil(eligibleBytes / 4),
        capped,
        status,
    };
}

test("evaluateAutoIndexPolicy gates by eligible bytes + 50k-file fuse so many tiny files (jevshelf-style) auto-index cleanly", () => {
    const manyTinyFilesProbe = makeProbe(2_500, Math.round(2_500 * 2.5 * 1024));
    const heavyFixturesProbe = makeProbe(400, 36 * 1024 * 1024);
    const massiveBytesProbe = makeProbe(12_000, DEFAULT_OFFLINE_TOOL_DEMAND_MAX_BYTES + 1024, true, "budget_exceeded");
    const inodeFuseProbe = makeProbe(DEFAULT_AUTO_INDEX_MAX_FILES_FUSE + 1, 10 * 1024 * 1024, true, "budget_exceeded");

    assert.equal(
        evaluateAutoIndexPolicy({
            rootPath: manyTinyFilesProbe.rootPath,
            executionProfile: "offline",
            autoIndexWorkspace: true,
            trigger: "session_open",
            scaleProbe: manyTinyFilesProbe,
        }).allow,
        true,
    );

    const heavyOpen = evaluateAutoIndexPolicy({
        rootPath: heavyFixturesProbe.rootPath,
        executionProfile: "offline",
        autoIndexWorkspace: true,
        trigger: "session_open",
        scaleProbe: heavyFixturesProbe,
    });
    assert.equal(heavyOpen.allow, false);
    if (!heavyOpen.allow) assert.equal(heavyOpen.reason, "deferred_until_tool_use");

    assert.equal(
        evaluateAutoIndexPolicy({
            rootPath: heavyFixturesProbe.rootPath,
            executionProfile: "offline",
            autoIndexWorkspace: true,
            trigger: "tool_demand",
            scaleProbe: heavyFixturesProbe,
        }).allow,
        true,
    );

    const massiveDecision = evaluateAutoIndexPolicy({
        rootPath: massiveBytesProbe.rootPath,
        executionProfile: "offline",
        autoIndexWorkspace: true,
        trigger: "tool_demand",
        scaleProbe: massiveBytesProbe,
    });
    assert.equal(massiveDecision.allow, false);
    if (!massiveDecision.allow) assert.equal(massiveDecision.reason, "repository_too_large");

    const fuseDecision = evaluateAutoIndexPolicy({
        rootPath: inodeFuseProbe.rootPath,
        executionProfile: "offline",
        autoIndexWorkspace: true,
        trigger: "tool_demand",
        scaleProbe: inodeFuseProbe,
    });
    assert.equal(fuseDecision.allow, false);
    if (!fuseDecision.allow) assert.equal(fuseDecision.reason, "repository_too_large");
    assert.ok(DEFAULT_OFFLINE_SESSION_OPEN_MAX_BYTES < DEFAULT_OFFLINE_TOOL_DEMAND_MAX_BYTES);
});

test("probeRepositoryScale measures untracked and modified working-tree files and honors .gitignore, .satoriignore, and satori.toml", (t) => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "satori-scale-probe-")));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    execFileSync("git", ["init", "-q"], { cwd: dir });
    fs.writeFileSync(path.join(dir, ".satoriignore"), "evals\n");
    fs.writeFileSync(path.join(dir, "a.ts"), "export const a = 1;\n");
    fs.writeFileSync(path.join(dir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n".repeat(200));
    fs.writeFileSync(path.join(dir, "logo.png"), Buffer.alloc(4096));
    fs.mkdirSync(path.join(dir, "evals"), { recursive: true });
    fs.writeFileSync(path.join(dir, "evals", "huge.json"), "{}".repeat(5000));
    fs.mkdirSync(path.join(dir, "nested"), { recursive: true });
    fs.writeFileSync(path.join(dir, "nested", ".gitignore"), "ignored.ts\n");
    fs.writeFileSync(path.join(dir, "nested", "ignored.ts"), "x".repeat(5000));
    execFileSync("git", ["add", "a.ts", ".satoriignore"], { cwd: dir });

    const initial = probeRepositoryScale(dir);
    assert.equal(initial.status, "complete");
    assert.equal(initial.capped, false);
    assert.equal(initial.isGitRepository, true);
    assert.equal(initial.eligibleFiles, 2); // a.ts and the searchable nested .gitignore
    assert.equal(initial.eligibleBytes, Buffer.byteLength("export const a = 1;\nignored.ts\n"));

    // Add 10 untracked 1 MiB .ts files -> explicit 8 MiB demand budget must immediately reject without git add.
    const oneMiBChunk = "export const payload = '" + "a".repeat(1024 * 1024 - 32) + "';\n";
    for (let i = 0; i < 10; i += 1) {
        fs.writeFileSync(path.join(dir, `untracked-${i}.ts`), oneMiBChunk);
    }
    const demandCapEnv = {
        SATORI_AUTO_INDEX_SESSION_MAX_BYTES: String(4 * 1024 * 1024),
        SATORI_AUTO_INDEX_DEMAND_MAX_BYTES: String(8 * 1024 * 1024),
    };
    const withUntracked = evaluateAutoIndexPolicy({
        rootPath: dir,
        executionProfile: "offline",
        autoIndexWorkspace: true,
        trigger: "tool_demand",
        env: demandCapEnv,
    });
    assert.equal(withUntracked.allow, false);
    if (!withUntracked.allow) {
        assert.equal(withUntracked.reason, "repository_too_large");
        assert.equal(withUntracked.scale.status, "budget_exceeded");
        assert.ok(withUntracked.scale.eligibleBytes > 8 * 1024 * 1024);
    }

    // Remove untracked files, then expand the already-tracked file in place to > 8 MiB.
    for (let i = 0; i < 10; i += 1) {
        fs.rmSync(path.join(dir, `untracked-${i}.ts`));
    }
    // Wait: a single >8 MiB file hits MAX_INDEXED_SOURCE_FILE_BYTES (8 MiB), so use 2 tracked/modified files of ~4.5 MiB each.
    const fourPointFiveMiB = "export const big = '" + "b".repeat(Math.floor(4.5 * 1024 * 1024)) + "';\n";
    fs.writeFileSync(path.join(dir, "a.ts"), fourPointFiveMiB);
    fs.writeFileSync(path.join(dir, "b.py"), "# " + "c".repeat(Math.floor(4.5 * 1024 * 1024)) + "\n");
    const withExpandedTracked = evaluateAutoIndexPolicy({
        rootPath: dir,
        executionProfile: "offline",
        autoIndexWorkspace: true,
        trigger: "tool_demand",
        env: demandCapEnv,
    });
    assert.equal(withExpandedTracked.allow, false);
    if (!withExpandedTracked.allow) {
        assert.equal(withExpandedTracked.reason, "repository_too_large");
    }

    // satori.toml minimal profile excludes .json while keeping .ts/.py/.toml.
    fs.writeFileSync(path.join(dir, "a.ts"), "export const a = 1;\n");
    fs.writeFileSync(path.join(dir, "b.py"), "x = 1\n");
    fs.writeFileSync(path.join(dir, "data.json"), "{\"k\":1}\n");
    fs.writeFileSync(path.join(dir, "satori.toml"), "[index]\nprofile = \"default\"\n");
    const defaultProfileProbe = probeRepositoryScale(dir);
    assert.equal(defaultProfileProbe.eligibleFiles, 5);
    fs.writeFileSync(path.join(dir, "satori.toml"), "[index]\nprofile = \"minimal\"\n");
    const minimalProfileProbe = probeRepositoryScale(dir);
    assert.equal(minimalProfileProbe.eligibleFiles, 3);
});

test("probeRepositoryScale honors a linked worktree's shared info/exclude", (t) => {
    // Linked worktrees keep `.git` as a pointer file and share the primary
    // repository's info/exclude through `commondir`. The probe must measure the
    // same population the indexing pipeline sees, or a large ignored file
    // inflates the size gate and blocks auto-indexing.
    const container = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "satori-scale-worktree-")));
    t.after(() => fs.rmSync(container, { recursive: true, force: true }));
    const write = (base: string, relativePath: string, content: string): void => {
        const filePath = path.join(base, relativePath);
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, content);
    };
    const root = path.join(container, "wt");
    const gitDir = path.join(container, "main", ".git", "worktrees", "wt");
    const commonGitDir = path.join(container, "main", ".git");
    const keepContent = "export const keep = 1;\n";
    const excludedContent = "export const huge = '" + "x".repeat(200_000) + "';\n";
    fs.mkdirSync(root, { recursive: true });
    write(root, ".git", `gitdir: ${path.relative(root, gitDir)}\n`);
    write(gitDir, "commondir", "../..\n");
    write(commonGitDir, "info/exclude", "*.gen.ts\n");
    write(root, "keep.ts", keepContent);
    write(root, "generated.gen.ts", excludedContent);

    const probe = probeRepositoryScale(root);
    assert.equal(probe.status, "complete");
    assert.equal(probe.isGitRepository, true);
    assert.equal(probe.eligibleFiles, 1);
    assert.equal(probe.eligibleBytes, Buffer.byteLength(keepContent));

    // The same layout with a primary `.git` directory keeps working.
    const primaryRoot = path.join(container, "primary");
    write(primaryRoot, ".git/info/exclude", "*.gen.ts\n");
    write(primaryRoot, "keep.ts", keepContent);
    write(primaryRoot, "generated.gen.ts", excludedContent);
    const primaryProbe = probeRepositoryScale(primaryRoot);
    assert.equal(primaryProbe.status, "complete");
    assert.equal(primaryProbe.eligibleFiles, 1);
});

test("probeRepositoryScale never follows a symlinked .git, commondir, or info/exclude", (t) => {
    const container = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "satori-scale-symlink-")));
    t.after(() => fs.rmSync(container, { recursive: true, force: true }));
    const write = (base: string, relativePath: string, content: string): void => {
        const filePath = path.join(base, relativePath);
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, content);
    };
    const keepContent = "export const keep = 1;\n";
    const excludedContent = "export const huge = '" + "x".repeat(200_000) + "';\n";
    const probeRoot = (name: string): string => {
        const root = path.join(container, name);
        write(root, "keep.ts", keepContent);
        write(root, "generated.gen.ts", excludedContent);
        return root;
    };
    // Every case must stay a completed measurement that simply did not read the
    // exclude file; the large file is counted, so the size gate still fails closed.
    const assertIgnoredNotFollowed = (root: string) => {
        const probe = probeRepositoryScale(root);
        assert.equal(probe.status, "complete");
        assert.equal(probe.capped, false);
        assert.equal(probe.eligibleFiles, 2);
        assert.equal(probe.eligibleBytes, Buffer.byteLength(keepContent) + Buffer.byteLength(excludedContent));
    };

    // 1. `.git` itself is a symlink to a real git directory.
    const symlinkDotGitRoot = probeRoot("symlink-dot-git");
    const realGitDir = path.join(container, "real-git");
    write(realGitDir, "info/exclude", "*.gen.ts\n");
    fs.symlinkSync(realGitDir, path.join(symlinkDotGitRoot, ".git"));
    assertIgnoredNotFollowed(symlinkDotGitRoot);

    // 2. `commondir` is a symlink to the shared git directory.
    const symlinkCommonDirRoot = probeRoot("symlink-commondir");
    const symlinkCommonGitDir = path.join(container, "common-git");
    write(symlinkCommonGitDir, "info/exclude", "*.gen.ts\n");
    const commondirGitDir = path.join(container, "symlink-commondir-git");
    fs.mkdirSync(commondirGitDir, { recursive: true });
    fs.symlinkSync(symlinkCommonGitDir, path.join(commondirGitDir, "commondir"));
    write(symlinkCommonDirRoot, ".git", `gitdir: ${path.relative(symlinkCommonDirRoot, commondirGitDir)}\n`);
    assertIgnoredNotFollowed(symlinkCommonDirRoot);

    // 3. `info/exclude` itself is a symlink.
    const symlinkExcludeRoot = probeRoot("symlink-exclude");
    const excludeGitDir = path.join(container, "exclude-git", "worktrees", "wt");
    write(excludeGitDir, "commondir", "../..\n");
    write(container, "exclude-git/info/real-exclude", "*.gen.ts\n");
    fs.symlinkSync(
        path.join(container, "exclude-git/info/real-exclude"),
        path.join(container, "exclude-git/info/exclude"),
    );
    write(symlinkExcludeRoot, ".git", `gitdir: ${path.relative(symlinkExcludeRoot, excludeGitDir)}\n`);
    assertIgnoredNotFollowed(symlinkExcludeRoot);

    // 4. A primary repository whose info/exclude is a symlink matches the
    // indexing pipeline's ignore owner: not followed, still a completed probe.
    const symlinkPrimaryRoot = probeRoot("symlink-primary-exclude");
    write(symlinkPrimaryRoot, ".git/info/real-exclude", "*.gen.ts\n");
    fs.symlinkSync(
        path.join(symlinkPrimaryRoot, ".git/info/real-exclude"),
        path.join(symlinkPrimaryRoot, ".git/info/exclude"),
    );
    assertIgnoredNotFollowed(symlinkPrimaryRoot);
});

test("evaluateAutoIndexPolicy never fails open when measurement is incomplete or deadline expires", (t) => {
    const simulatedIncomplete = {
        rootPath: "/repo/test",
        isGitRepository: true,
        eligibleFiles: 1,
        eligibleBytes: 10,
        estimatedTokens: 3,
        capped: true,
        status: "incomplete" as const,
    };
    const simulatedDecision = evaluateAutoIndexPolicy({
        rootPath: "/repo/test",
        executionProfile: "offline",
        autoIndexWorkspace: true,
        trigger: "tool_demand",
        scaleProbe: simulatedIncomplete,
    });
    assert.equal(simulatedDecision.allow, false);
    if (!simulatedDecision.allow) assert.equal(simulatedDecision.reason, "probe_incomplete");

    // Even a mocked legacy capped probe without an explicit status field must fail closed.
    const legacyCappedProbe: RepositoryScaleProbe = {
        rootPath: "/repo/test",
        isGitRepository: true,
        eligibleFiles: 1,
        eligibleBytes: 10,
        estimatedTokens: 3,
        capped: true,
    };
    const legacyDecision = evaluateAutoIndexPolicy({
        rootPath: "/repo/test",
        executionProfile: "offline",
        autoIndexWorkspace: true,
        trigger: "tool_demand",
        scaleProbe: legacyCappedProbe,
    });
    assert.equal(legacyDecision.allow, false);
    if (!legacyDecision.allow) assert.equal(legacyDecision.reason, "probe_incomplete");

    // Real deadline expiry on probeRepositoryScale returns status: "incomplete".
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "satori-scale-deadline-")));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    execFileSync("git", ["init", "-q"], { cwd: dir });
    fs.writeFileSync(path.join(dir, "a.ts"), "export const a = 1;\n");

    let ticks = 0;
    const timedOut = probeRepositoryScale(dir, DEFAULT_OFFLINE_TOOL_DEMAND_MAX_BYTES, DEFAULT_AUTO_INDEX_MAX_FILES_FUSE, {
        deadlineMs: 10,
        nowMs: () => {
            ticks += 1;
            return ticks === 1 ? 100 : 200;
        },
    });
    assert.equal(timedOut.status, "incomplete");
    assert.equal(timedOut.capped, true);

    const timedOutDecision = evaluateAutoIndexPolicy({
        rootPath: dir,
        executionProfile: "offline",
        autoIndexWorkspace: true,
        trigger: "tool_demand",
        scaleProbe: timedOut,
    });
    assert.equal(timedOutDecision.allow, false);
    if (!timedOutDecision.allow) assert.equal(timedOutDecision.reason, "probe_incomplete");

    // Corrupt satori.toml or symlinked .gitignore cannot fail open as empty/complete.
    fs.writeFileSync(path.join(dir, "satori.toml"), "[index]\nprofile = \"invalid-profile\"\n");
    const brokenPolicyProbe = probeRepositoryScale(dir);
    assert.equal(brokenPolicyProbe.status, "incomplete");
    assert.equal(brokenPolicyProbe.capped, true);
});
