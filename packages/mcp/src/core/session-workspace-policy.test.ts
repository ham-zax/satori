import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
    SATORI_WORKSPACE_POLICY_FILENAME,
    SATORI_WORKSPACE_POLICY_VERSION,
} from "@satori-code/core/runtime-contract";
import {
    createSessionWorkspacePolicy,
    WorkspaceAuthorizationError,
    type WorkspaceAuthorizationCode,
} from "./session-workspace-policy.js";
import { createUserWorkspacePolicyStateReader } from "./user-workspace-policy-file.js";

function createDirectorySymlinkOrSkip(t: TestContext, target: string, linkPath: string): boolean {
    try {
        fs.symlinkSync(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
        return true;
    } catch (error: unknown) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'EPERM' || code === 'EACCES' || code === 'ENOTSUP') {
            t.skip(`Directory symlinks are unavailable on this platform: ${code}`);
            return false;
        }
        throw error;
    }
}

function createFileSymlinkOrSkip(t: TestContext, target: string, linkPath: string): boolean {
    try {
        fs.symlinkSync(target, linkPath);
        return true;
    } catch (error: unknown) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'EPERM' || code === 'EACCES' || code === 'ENOTSUP') {
            t.skip(`File symlinks are unavailable on this platform: ${code}`);
            return false;
        }
        throw error;
    }
}

function expectCode(fn: () => unknown, code: WorkspaceAuthorizationCode): void {
    assert.throws(fn, (error: unknown) => {
        assert.ok(error instanceof WorkspaceAuthorizationError, `expected WorkspaceAuthorizationError, got ${String(error)}`);
        assert.equal((error as WorkspaceAuthorizationError).code, code);
        return true;
    });
}

function makeTempDir(prefix: string): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("implicit local automatic mode admits $HOME Git repos + launch scope, rejects non-Git warm publications, and keeps destructive clear launch-scoped", (t) => {
    const base = fs.realpathSync(makeTempDir("satori-automatic-policy-"));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const home = path.join(base, "home");
    const stateRoot = path.join(home, ".satori");
    const workspace = path.join(home, "repo", "webharness");
    const siblingGit = path.join(home, "repo", "gemini-autopilot");
    const worktreeGit = path.join(home, "repo", "worktree-repo");
    const nonGitPublished = path.join(home, "published-non-git");
    const outsideGit = path.join(base, "outside-git");
    for (const dir of [
        path.join(workspace, ".git"),
        path.join(workspace, "src"),
        path.join(siblingGit, ".git"),
        path.join(siblingGit, "src"),
        path.join(worktreeGit, "src"),
        path.join(nonGitPublished, "src"),
        path.join(outsideGit, ".git"),
    ]) {
        fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(path.join(worktreeGit, ".git"), "gitdir: ../sibling/.git/worktrees/wt\n");

    // Create a warm publication for a non-Git directory to verify published-read bypass is retired.
    const publicationRoot = path.join(stateRoot, "publications", crypto.createHash("sha256").update(nonGitPublished).digest("hex"));
    const generation = path.join(publicationRoot, "generations", "pub");
    fs.mkdirSync(generation, { recursive: true });
    fs.writeFileSync(path.join(publicationRoot, "current.json"), JSON.stringify({ version: 1, publicationId: "pub" }));
    fs.writeFileSync(path.join(generation, "publication.json"), JSON.stringify({
        version: 2, id: "pub", canonicalRoot: nonGitPublished, createdAt: "2026-01-01T00:00:00.000Z",
        status: "partial", navigation: null, packageOwnership: false,
        policy: {
            profile: "default", customExtensions: [], customIgnorePatterns: [],
            effectiveIgnorePatterns: [], fileBasedIgnorePatterns: [], supportedExtensions: [".ts"],
            policyHash: "fixture", controlSignature: "fixture",
        },
        format: { indexFormatVersion: "test", embeddingIdentity: "test", relationshipVersion: "test" },
        vector: { collectionName: "fixture", indexedFiles: 0, totalChunks: 0 },
    }));

    const config = { roots: [workspace], homeDirectory: home, stateRoot };
    const local = createSessionWorkspacePolicy({ ...config, allowImplicitBroadContainerRoot: true });
    const strict = createSessionWorkspacePolicy(config);

    assert.deepEqual(local.roots, [workspace]);
    assert.equal(local.authorizeRoot(workspace).workspaceRoot, workspace);
    assert.equal(local.authorizeRoot(siblingGit).workspaceRoot, siblingGit);
    assert.equal(local.authorizePath(path.join(siblingGit, "src", "main.ts")).relativePath, "src/main.ts");
    assert.equal(local.authorizeRoot(worktreeGit).workspaceRoot, worktreeGit);

    // Warm non-Git publications and Git repos outside $HOME are denied.
    expectCode(() => local.authorizeRoot(nonGitPublished), "ROOT_NOT_AUTHORIZED");
    expectCode(() => local.authorizePath(path.join(nonGitPublished, "src", "main.ts")), "ROOT_NOT_AUTHORIZED");
    expectCode(() => local.authorizeRoot(outsideGit), "ROOT_NOT_AUTHORIZED");
    expectCode(() => local.authorizeRoot(home), "BROAD_ROOT_NOT_ALLOWED");

    // Destructive actions stay scoped to launch roots (not ambient $HOME siblings).
    assert.equal(local.authorizeDestructiveRoot(workspace).workspaceRoot, workspace);
    expectCode(() => local.authorizeDestructiveRoot(siblingGit), "ROOT_NOT_AUTHORIZED");
    expectCode(() => local.authorizeDestructiveRoot(worktreeGit), "ROOT_NOT_AUTHORIZED");

    // Explicit sessions stay pinned to configured roots and ignore sibling repos and user policy files.
    expectCode(() => strict.authorizeRoot(siblingGit), "ROOT_NOT_AUTHORIZED");
    expectCode(() => strict.authorizeDestructiveRoot(siblingGit), "ROOT_NOT_AUTHORIZED");
});

test("implicit local policy supports live literal approved_only, empty allow list, and stat-witness reload", (t) => {
    const base = fs.realpathSync(makeTempDir("satori-approved-only-"));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const home = path.join(base, "home");
    const stateRoot = path.join(home, ".satori");
    const workspace = path.join(home, "repo", "webharness");
    const sibling = path.join(home, "repo", "gemini-autopilot");
    fs.mkdirSync(path.join(workspace, ".git"), { recursive: true });
    fs.mkdirSync(path.join(sibling, ".git"), { recursive: true });
    fs.mkdirSync(stateRoot, { recursive: true });

    const policyPath = path.join(stateRoot, SATORI_WORKSPACE_POLICY_FILENAME);
    const local = createSessionWorkspacePolicy({
        roots: [workspace],
        homeDirectory: home,
        stateRoot,
        allowImplicitBroadContainerRoot: true,
    });
    const explicit = createSessionWorkspacePolicy({
        roots: [workspace],
        homeDirectory: home,
        stateRoot,
    });

    // Absent policy file defaults to automatic.
    assert.equal(local.authorizeRoot(workspace).workspaceRoot, workspace);
    assert.equal(local.authorizeRoot(sibling).workspaceRoot, sibling);
    expectCode(() => local.authorizeDestructiveRoot(sibling), "ROOT_NOT_AUTHORIZED");

    // Switch live to literal approved_only listing only sibling: launch repo is NOT grandfathered.
    fs.writeFileSync(policyPath, JSON.stringify({
        version: SATORI_WORKSPACE_POLICY_VERSION,
        mode: "approved_only",
        approvedRoots: [sibling],
    }));
    assert.equal(local.authorizeRoot(sibling).workspaceRoot, sibling);
    assert.equal(local.authorizeDestructiveRoot(sibling).workspaceRoot, sibling);
    expectCode(() => local.authorizeRoot(workspace), "ROOT_NOT_AUTHORIZED");
    expectCode(() => local.authorizeDestructiveRoot(workspace), "ROOT_NOT_AUTHORIZED");

    // Explicit session ignores the user policy file completely.
    assert.equal(explicit.authorizeRoot(workspace).workspaceRoot, workspace);
    expectCode(() => explicit.authorizeRoot(sibling), "ROOT_NOT_AUTHORIZED");

    // Empty approvedRoots in approved_only denies everything.
    fs.writeFileSync(policyPath, JSON.stringify({
        version: SATORI_WORKSPACE_POLICY_VERSION,
        mode: "approved_only",
        approvedRoots: [],
    }));
    expectCode(() => local.authorizeRoot(workspace), "ROOT_NOT_AUTHORIZED");
    expectCode(() => local.authorizeRoot(sibling), "ROOT_NOT_AUTHORIZED");

    // Removing the policy file restores automatic mode on the next check.
    fs.unlinkSync(policyPath);
    assert.equal(local.authorizeRoot(workspace).workspaceRoot, workspace);
    assert.equal(local.authorizeRoot(sibling).workspaceRoot, sibling);
    expectCode(() => local.authorizeDestructiveRoot(sibling), "ROOT_NOT_AUTHORIZED");
});

test("malformed, symlinked, broad-root, or oversized workspace-policy.json fails closed", (t) => {
    const base = fs.realpathSync(makeTempDir("satori-policy-fail-closed-"));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const home = path.join(base, "home");
    const stateRoot = path.join(home, ".satori");
    const workspace = path.join(home, "repo", "webharness");
    fs.mkdirSync(path.join(workspace, ".git"), { recursive: true });
    fs.mkdirSync(stateRoot, { recursive: true });

    const policyPath = path.join(stateRoot, SATORI_WORKSPACE_POLICY_FILENAME);
    const local = createSessionWorkspacePolicy({
        roots: [workspace],
        homeDirectory: home,
        stateRoot,
        allowImplicitBroadContainerRoot: true,
    });

    const badPayloads: Array<{ label: string; content: string; code: WorkspaceAuthorizationCode }> = [
        { label: "invalid JSON", content: "{not json", code: "INVALID_WORKSPACE_ROOT" },
        { label: "wrong version", content: JSON.stringify({ version: 99, mode: "automatic", approvedRoots: [] }), code: "INVALID_WORKSPACE_ROOT" },
        { label: "unknown field", content: JSON.stringify({ version: SATORI_WORKSPACE_POLICY_VERSION, mode: "automatic", approvedRoots: [], extra: true }), code: "INVALID_WORKSPACE_ROOT" },
        { label: "invalid mode", content: JSON.stringify({ version: SATORI_WORKSPACE_POLICY_VERSION, mode: "ask_first", approvedRoots: [] }), code: "INVALID_WORKSPACE_ROOT" },
        { label: "relative approved root", content: JSON.stringify({ version: SATORI_WORKSPACE_POLICY_VERSION, mode: "approved_only", approvedRoots: ["relative/repo"] }), code: "INVALID_WORKSPACE_ROOT" },
        { label: "broad approved root", content: JSON.stringify({ version: SATORI_WORKSPACE_POLICY_VERSION, mode: "approved_only", approvedRoots: [home] }), code: "BROAD_ROOT_NOT_ALLOWED" },
        { label: "oversized file", content: " ".repeat(65 * 1024), code: "INVALID_WORKSPACE_ROOT" },
    ];

    for (const bad of badPayloads) {
        fs.writeFileSync(policyPath, bad.content);
        expectCode(() => local.authorizeRoot(workspace), bad.code);
        expectCode(() => local.authorizeDestructiveRoot(workspace), bad.code);
    }

    // Symlinked policy file must fail closed.
    const realTarget = path.join(base, "external-policy.json");
    fs.writeFileSync(realTarget, JSON.stringify({
        version: SATORI_WORKSPACE_POLICY_VERSION,
        mode: "automatic",
        approvedRoots: [],
    }));
    fs.unlinkSync(policyPath);
    if (createFileSymlinkOrSkip(t, realTarget, policyPath)) {
        expectCode(() => local.authorizeRoot(workspace), "INVALID_WORKSPACE_ROOT");
        fs.unlinkSync(policyPath);
    }

    // Restoring a valid policy file recovers cleanly.
    fs.writeFileSync(policyPath, JSON.stringify({
        version: SATORI_WORKSPACE_POLICY_VERSION,
        mode: "approved_only",
        approvedRoots: [workspace],
    }));
    assert.equal(local.authorizeRoot(workspace).workspaceRoot, workspace);
});

test("rejects filesystem root by default", () => {
    const home = makeTempDir("satori-workspace-policy-home-");
    const stateRoot = makeTempDir("satori-workspace-policy-state-");
    try {
        expectCode(
            () => createSessionWorkspacePolicy({ roots: ["/"], homeDirectory: home, stateRoot }),
            "BROAD_ROOT_NOT_ALLOWED",
        );
    } finally {
        fs.rmSync(home, { recursive: true, force: true });
        fs.rmSync(stateRoot, { recursive: true, force: true });
    }
});

test("rejects the user home as a broad root by default", () => {
    const home = makeTempDir("satori-workspace-policy-home-");
    const stateRoot = makeTempDir("satori-workspace-policy-state-");
    try {
        expectCode(
            () => createSessionWorkspacePolicy({ roots: [home], homeDirectory: home, stateRoot }),
            "BROAD_ROOT_NOT_ALLOWED",
        );
    } finally {
        fs.rmSync(home, { recursive: true, force: true });
        fs.rmSync(stateRoot, { recursive: true, force: true });
    }
});

test("rejects the satori state root by default", () => {
    const home = makeTempDir("satori-workspace-policy-home-");
    const stateRoot = makeTempDir("satori-workspace-policy-state-");
    try {
        expectCode(
            () => createSessionWorkspacePolicy({ roots: [stateRoot], homeDirectory: home, stateRoot }),
            "BROAD_ROOT_NOT_ALLOWED",
        );
    } finally {
        fs.rmSync(home, { recursive: true, force: true });
        fs.rmSync(stateRoot, { recursive: true, force: true });
    }
});

test("rejects authorizing the exact home directory even when a root contains it", () => {
    const base = makeTempDir("satori-workspace-policy-base-");
    const home = path.join(base, "home");
    fs.mkdirSync(home, { recursive: true });
    const stateRoot = makeTempDir("satori-workspace-policy-state-");
    try {
        const policy = createSessionWorkspacePolicy({ roots: [base], homeDirectory: home, stateRoot });
        expectCode(() => policy.authorizeRoot(home), "BROAD_ROOT_NOT_ALLOWED");
        expectCode(() => policy.authorizePath(home), "BROAD_ROOT_NOT_ALLOWED");
        // Descendants of the home directory are still inside the launcher-authorized root.
        const authorized = policy.authorizePath(path.join(home, "file.ts"));
        assert.equal(authorized.relativePath, "home/file.ts");
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
        fs.rmSync(stateRoot, { recursive: true, force: true });
    }
});

test("rejects a relative root", () => {
    const home = makeTempDir("satori-workspace-policy-home-");
    const stateRoot = makeTempDir("satori-workspace-policy-state-");
    try {
        expectCode(
            () => createSessionWorkspacePolicy({ roots: ["relative/workspace"], homeDirectory: home, stateRoot }),
            "INVALID_WORKSPACE_ROOT",
        );
    } finally {
        fs.rmSync(home, { recursive: true, force: true });
        fs.rmSync(stateRoot, { recursive: true, force: true });
    }
});

test("allowBroadRoots permits the filesystem root", () => {
    const home = makeTempDir("satori-workspace-policy-home-");
    const stateRoot = makeTempDir("satori-workspace-policy-state-");
    try {
        const policy = createSessionWorkspacePolicy({
            roots: ["/"],
            homeDirectory: home,
            stateRoot,
            allowBroadRoots: true,
        });
        assert.deepEqual(policy.roots, [path.sep]);
        const candidate = path.join(home, "any", "file.ts");
        const authorized = policy.authorizePath(candidate);
        assert.equal(authorized.workspaceRoot, path.sep);
        assert.equal(
            authorized.relativePath,
            path.relative(path.sep, candidate).replace(/\\/g, "/"),
        );
    } finally {
        fs.rmSync(home, { recursive: true, force: true });
        fs.rmSync(stateRoot, { recursive: true, force: true });
    }
});

test("reduces duplicate and nested roots to the narrowest authority set", () => {
    const base = makeTempDir("satori-workspace-policy-base-");
    const nested = path.join(base, "a", "b");
    const sibling = makeTempDir("satori-workspace-policy-sibling-");
    fs.mkdirSync(nested, { recursive: true });
    const home = makeTempDir("satori-workspace-policy-home-");
    const stateRoot = makeTempDir("satori-workspace-policy-state-");
    try {
        const policy = createSessionWorkspacePolicy({
            roots: [base, base, nested, sibling],
            homeDirectory: home,
            stateRoot,
        });
        // base covers nested; duplicates collapse; sibling stays.
        assert.deepEqual(policy.roots, [fs.realpathSync.native(base), fs.realpathSync.native(sibling)]);
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
        fs.rmSync(sibling, { recursive: true, force: true });
        fs.rmSync(home, { recursive: true, force: true });
        fs.rmSync(stateRoot, { recursive: true, force: true });
    }
});

test("canonicalizes symlink aliases", (t) => {
    const base = makeTempDir("satori-workspace-policy-base-");
    const real = path.join(base, "real");
    fs.mkdirSync(real, { recursive: true });
    const alias = path.join(base, "alias");
    if (!createDirectorySymlinkOrSkip(t, real, alias)) return;
    const home = makeTempDir("satori-workspace-policy-home-");
    const stateRoot = makeTempDir("satori-workspace-policy-state-");
    try {
        const policy = createSessionWorkspacePolicy({ roots: [alias], homeDirectory: home, stateRoot });
        const canonicalAlias = fs.realpathSync.native(alias);
        assert.equal(policy.roots.length, 1);
        assert.equal(policy.roots[0], canonicalAlias);
        const authorized = policy.authorizePath(path.join(alias, "src", "a.ts"));
        assert.equal(authorized.workspaceRoot, canonicalAlias);
        assert.equal(authorized.canonicalPath, path.join(canonicalAlias, "src", "a.ts"));
        assert.equal(authorized.relativePath, "src/a.ts");
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
        fs.rmSync(home, { recursive: true, force: true });
        fs.rmSync(stateRoot, { recursive: true, force: true });
    }
});

test("does not confuse /repo with /repo-other", () => {
    const base = makeTempDir("satori-workspace-policy-base-");
    const repo = path.join(base, "repo");
    const repoOther = path.join(base, "repo-other");
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(repoOther, { recursive: true });
    const home = makeTempDir("satori-workspace-policy-home-");
    const stateRoot = makeTempDir("satori-workspace-policy-state-");
    try {
        const policy = createSessionWorkspacePolicy({ roots: [repo], homeDirectory: home, stateRoot });
        expectCode(
            () => policy.authorizePath(path.join(repoOther, "file.ts")),
            "ROOT_NOT_AUTHORIZED",
        );
        expectCode(
            () => policy.authorizeRoot(repoOther),
            "ROOT_NOT_AUTHORIZED",
        );
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
        fs.rmSync(home, { recursive: true, force: true });
        fs.rmSync(stateRoot, { recursive: true, force: true });
    }
});

test("rejects a path whose real target escapes through a symlink", (t) => {
    const base = makeTempDir("satori-workspace-policy-base-");
    const root = path.join(base, "root");
    fs.mkdirSync(root, { recursive: true });
    const outside = makeTempDir("satori-workspace-policy-outside-");
    const secret = path.join(outside, "secret.txt");
    fs.writeFileSync(secret, "secret", "utf8");
    const link = path.join(root, "escape.txt");
    if (!createFileSymlinkOrSkip(t, secret, link)) return;
    const home = makeTempDir("satori-workspace-policy-home-");
    const stateRoot = makeTempDir("satori-workspace-policy-state-");
    try {
        const policy = createSessionWorkspacePolicy({ roots: [root], homeDirectory: home, stateRoot });
        expectCode(() => policy.authorizePath(link), "ROOT_NOT_AUTHORIZED");
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
        fs.rmSync(outside, { recursive: true, force: true });
        fs.rmSync(home, { recursive: true, force: true });
        fs.rmSync(stateRoot, { recursive: true, force: true });
    }
});

test("returns a normalized relative path for an allowed descendant", () => {
    const base = makeTempDir("satori-workspace-policy-base-");
    const workspace = path.join(base, "workspace");
    fs.mkdirSync(workspace, { recursive: true });
    const home = makeTempDir("satori-workspace-policy-home-");
    const stateRoot = makeTempDir("satori-workspace-policy-state-");
    try {
        const policy = createSessionWorkspacePolicy({ roots: [workspace], homeDirectory: home, stateRoot });
        const authorized = policy.authorizePath(path.join(workspace, "src", "deep", "a.ts"));
        assert.equal(authorized.workspaceRoot, fs.realpathSync.native(workspace));
        assert.equal(authorized.relativePath, "src/deep/a.ts");
        assert.equal(authorized.canonicalPath, path.join(fs.realpathSync.native(workspace), "src", "deep", "a.ts"));
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
        fs.rmSync(home, { recursive: true, force: true });
        fs.rmSync(stateRoot, { recursive: true, force: true });
    }
});

test("authorizes the workspace root itself and a repository below it", () => {
    const base = makeTempDir("satori-workspace-policy-base-");
    const workspace = path.join(base, "workspace");
    const repo = path.join(workspace, "repo");
    fs.mkdirSync(repo, { recursive: true });
    const home = makeTempDir("satori-workspace-policy-home-");
    const stateRoot = makeTempDir("satori-workspace-policy-state-");
    try {
        const policy = createSessionWorkspacePolicy({ roots: [workspace], homeDirectory: home, stateRoot });
        const rootAuth = policy.authorizeRoot(workspace);
        assert.equal(rootAuth.workspaceRoot, fs.realpathSync.native(workspace));
        assert.equal(rootAuth.relativePath, "");
        const repoAuth = policy.authorizeRoot(repo);
        assert.equal(repoAuth.workspaceRoot, fs.realpathSync.native(workspace));
        assert.equal(repoAuth.relativePath, "repo");
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
        fs.rmSync(home, { recursive: true, force: true });
        fs.rmSync(stateRoot, { recursive: true, force: true });
    }
});

test("denies an outside directory symlink as an authorized root", (t) => {
    const base = makeTempDir("satori-workspace-policy-base-");
    const root = path.join(base, "root");
    fs.mkdirSync(root, { recursive: true });
    const outside = makeTempDir("satori-workspace-policy-outside-");
    const link = path.join(root, "outside-link");
    if (!createDirectorySymlinkOrSkip(t, outside, link)) return;
    const home = makeTempDir("satori-workspace-policy-home-");
    const stateRoot = makeTempDir("satori-workspace-policy-state-");
    try {
        const policy = createSessionWorkspacePolicy({ roots: [root], homeDirectory: home, stateRoot });
        expectCode(() => policy.authorizeRoot(link), "ROOT_NOT_AUTHORIZED");
        expectCode(() => policy.authorizePath(path.join(link, "file.ts")), "ROOT_NOT_AUTHORIZED");
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
        fs.rmSync(outside, { recursive: true, force: true });
        fs.rmSync(home, { recursive: true, force: true });
        fs.rmSync(stateRoot, { recursive: true, force: true });
    }
});

test("cannot add authority after construction", () => {
    const base = makeTempDir("satori-workspace-policy-base-");
    const workspace = path.join(base, "workspace");
    const other = path.join(base, "other");
    fs.mkdirSync(workspace, { recursive: true });
    fs.mkdirSync(other, { recursive: true });
    const home = makeTempDir("satori-workspace-policy-home-");
    const stateRoot = makeTempDir("satori-workspace-policy-state-");
    try {
        const policy = createSessionWorkspacePolicy({ roots: [workspace], homeDirectory: home, stateRoot });
        // The exposed roots array is frozen; mutation attempts must fail.
        assert.throws(() => (policy.roots as string[]).push(other), TypeError);
        assert.throws(() => ((policy.roots as string[])[0] = other), TypeError);
        expectCode(() => policy.authorizePath(path.join(other, "file.ts")), "ROOT_NOT_AUTHORIZED");
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
        fs.rmSync(home, { recursive: true, force: true });
        fs.rmSync(stateRoot, { recursive: true, force: true });
    }
});

test("rejects a root that is a dangling symlink deterministically", (t) => {
    const base = makeTempDir("satori-workspace-policy-base-");
    const missingTarget = path.join(base, "missing-target");
    const dangling = path.join(base, "dangling");
    if (!createDirectorySymlinkOrSkip(t, missingTarget, dangling)) return;
    const home = makeTempDir("satori-workspace-policy-home-");
    const stateRoot = makeTempDir("satori-workspace-policy-state-");
    try {
        // A root whose real target does not exist must fail closed with a
        // deterministic authorization error, not an uncaught fs exception
        // and not a lexical authorization of the symlink path.
        expectCode(
            () => createSessionWorkspacePolicy({ roots: [dangling], homeDirectory: home, stateRoot }),
            "INVALID_WORKSPACE_ROOT",
        );
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
        fs.rmSync(home, { recursive: true, force: true });
        fs.rmSync(stateRoot, { recursive: true, force: true });
    }
});

test("denies paths through a dangling symlink inside an authorized root", (t) => {
    const base = makeTempDir("satori-workspace-policy-base-");
    const root = path.join(base, "root");
    fs.mkdirSync(root, { recursive: true });
    const missingTarget = path.join(base, "missing-target");
    const dangling = path.join(root, "dangling");
    if (!createDirectorySymlinkOrSkip(t, missingTarget, dangling)) return;
    const home = makeTempDir("satori-workspace-policy-home-");
    const stateRoot = makeTempDir("satori-workspace-policy-state-");
    try {
        const policy = createSessionWorkspacePolicy({ roots: [root], homeDirectory: home, stateRoot });
        // The dangling symlink itself is denied.
        expectCode(() => policy.authorizePath(dangling), "INVALID_WORKSPACE_ROOT");
        // A path that passes through the dangling symlink is denied even
        // though its lexical form is under the authorized root.
        expectCode(() => policy.authorizePath(path.join(dangling, "src", "a.ts")), "INVALID_WORKSPACE_ROOT");
        expectCode(() => policy.authorizeRoot(path.join(dangling, "src")), "INVALID_WORKSPACE_ROOT");
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
        fs.rmSync(home, { recursive: true, force: true });
        fs.rmSync(stateRoot, { recursive: true, force: true });
    }
});

test("allowImplicitBroadContainerRoot permits descendant Git repos under HOME or / while blocking non-Git paths, HOME, /, and stateRoot", () => {
    const base = makeTempDir("satori-workspace-policy-container-");
    const home = path.join(base, "home");
    const stateRoot = path.join(home, ".satori");
    const repo = path.join(home, "repo", "satori");
    const nonRepoUnderHome = path.join(home, "Documents");
    const nonRepoSibling = path.join(base, "plain-outside");
    fs.mkdirSync(path.join(stateRoot, "models"), { recursive: true });
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    fs.writeFileSync(path.join(repo, "src", "app.ts"), "export const x = 1;\n");
    fs.mkdirSync(nonRepoUnderHome, { recursive: true });
    fs.writeFileSync(path.join(nonRepoUnderHome, "notes.txt"), "private\n");
    fs.mkdirSync(nonRepoSibling, { recursive: true });
    fs.writeFileSync(path.join(nonRepoSibling, "secret.txt"), "secret\n");
    try {
        const homePolicy = createSessionWorkspacePolicy({
            roots: [home],
            homeDirectory: home,
            stateRoot,
            allowImplicitBroadContainerRoot: true,
        });
        const canonicalRepo = fs.realpathSync.native(repo);
        const repoAuth = homePolicy.authorizeRoot(repo);
        assert.equal(repoAuth.workspaceRoot, canonicalRepo);
        assert.equal(repoAuth.canonicalPath, canonicalRepo);
        assert.equal(repoAuth.relativePath, "");
        const fileAuth = homePolicy.authorizePath(path.join(repo, "src", "app.ts"));
        assert.equal(fileAuth.workspaceRoot, canonicalRepo);
        assert.equal(fileAuth.relativePath, "src/app.ts");

        // Non-Git directories under HOME are rejected.
        expectCode(() => homePolicy.authorizeRoot(nonRepoUnderHome), "ROOT_NOT_AUTHORIZED");
        expectCode(() => homePolicy.authorizePath(path.join(nonRepoUnderHome, "notes.txt")), "ROOT_NOT_AUTHORIZED");
        expectCode(() => homePolicy.authorizeRoot(home), "BROAD_ROOT_NOT_ALLOWED");
        expectCode(() => homePolicy.authorizePath(home), "BROAD_ROOT_NOT_ALLOWED");
        expectCode(() => homePolicy.authorizeRoot(stateRoot), "BROAD_ROOT_NOT_ALLOWED");
        expectCode(() => homePolicy.authorizePath(path.join(stateRoot, "models")), "BROAD_ROOT_NOT_ALLOWED");

        // Even if HOME itself has a dotfiles `.git`, it cannot turn arbitrary HOME files into an authorized project.
        fs.mkdirSync(path.join(home, ".git"), { recursive: true });
        expectCode(() => homePolicy.authorizePath(path.join(nonRepoUnderHome, "notes.txt")), "ROOT_NOT_AUTHORIZED");

        // Implicit "/" container must reject /etc, /etc/hosts, and unrelated non-Git paths.
        const slashPolicy = createSessionWorkspacePolicy({
            roots: ["/"],
            homeDirectory: home,
            stateRoot,
            allowImplicitBroadContainerRoot: true,
        });
        expectCode(() => slashPolicy.authorizeRoot("/etc"), "ROOT_NOT_AUTHORIZED");
        expectCode(() => slashPolicy.authorizePath("/etc/hosts"), "ROOT_NOT_AUTHORIZED");
        expectCode(() => slashPolicy.authorizeRoot(nonRepoSibling), "ROOT_NOT_AUTHORIZED");
        expectCode(() => slashPolicy.authorizePath(path.join(nonRepoSibling, "secret.txt")), "ROOT_NOT_AUTHORIZED");
        assert.equal(slashPolicy.authorizeRoot(repo).workspaceRoot, canonicalRepo);
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
    }
});

test("allowBroadRoots=true on an ordinary launch repo preserves $HOME Git-repo discovery and launch-scoped clear", (t) => {
    const base = fs.realpathSync(makeTempDir("satori-broad-roots-sibling-"));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const home = path.join(base, "home");
    const stateRoot = path.join(home, ".satori");
    const launchRepo = path.join(home, "repo", "webharness");
    const siblingRepo = path.join(home, "repo", "gemini-autopilot");
    const nonGitUnderHome = path.join(home, "Documents");
    for (const dir of [
        path.join(launchRepo, ".git"),
        path.join(siblingRepo, ".git"),
        nonGitUnderHome,
        stateRoot,
    ]) {
        fs.mkdirSync(dir, { recursive: true });
    }

    const policy = createSessionWorkspacePolicy({
        roots: [launchRepo],
        homeDirectory: home,
        stateRoot,
        allowBroadRoots: true,
        allowImplicitBroadContainerRoot: true,
    });
    assert.equal(policy.authorizeRoot(launchRepo).workspaceRoot, launchRepo);
    assert.equal(policy.authorizeRoot(siblingRepo).workspaceRoot, siblingRepo);
    assert.equal(policy.authorizeDestructiveRoot(launchRepo).workspaceRoot, launchRepo);
    expectCode(() => policy.authorizeDestructiveRoot(siblingRepo), "ROOT_NOT_AUTHORIZED");
    expectCode(() => policy.authorizeRoot(nonGitUnderHome), "ROOT_NOT_AUTHORIZED");

    // Explicit session with allowBroadRoots=true still stays pinned to configured roots.
    const explicit = createSessionWorkspacePolicy({
        roots: [launchRepo],
        homeDirectory: home,
        stateRoot,
        allowBroadRoots: true,
    });
    expectCode(() => explicit.authorizeRoot(siblingRepo), "ROOT_NOT_AUTHORIZED");
});

test("policyEpoch is interned by the workspace-policy.json stat witness (implicit) and a frozen constant (explicit)", (t) => {
    const base = fs.realpathSync(makeTempDir("satori-policy-epoch-"));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const home = path.join(base, "home");
    const stateRoot = path.join(home, ".satori");
    const workspace = path.join(home, "repo", "webharness");
    fs.mkdirSync(path.join(workspace, ".git"), { recursive: true });
    fs.mkdirSync(stateRoot, { recursive: true });
    const policyPath = path.join(stateRoot, SATORI_WORKSPACE_POLICY_FILENAME);

    const local = createSessionWorkspacePolicy({
        roots: [workspace], homeDirectory: home, stateRoot, allowImplicitBroadContainerRoot: true,
    });
    const explicit = createSessionWorkspacePolicy({ roots: [workspace], homeDirectory: home, stateRoot });

    // Explicit sessions: one frozen constant epoch, currency by identity.
    const explicitEpoch = explicit.policyEpoch!();
    assert.equal(explicit.policyEpoch!(), explicitEpoch);
    assert.equal(Object.isFrozen(explicitEpoch), true);
    assert.equal(explicit.policyEpochIsCurrent!(explicitEpoch), true);
    assert.equal(explicit.policyEpochIsCurrent!({ _brand: "WorkspacePolicyEpoch" }), false);

    // Implicit, absent file: interned and current until the witness changes.
    const absentEpoch = local.policyEpoch!();
    assert.equal(local.policyEpoch!(), absentEpoch);
    assert.equal(local.policyEpochIsCurrent!(absentEpoch), true);
    assert.equal(explicit.policyEpochIsCurrent!(absentEpoch), false, "foreign session epoch never validates");

    const automatic = JSON.stringify({ version: SATORI_WORKSPACE_POLICY_VERSION, mode: "automatic", approvedRoots: [] });
    fs.writeFileSync(policyPath, automatic);
    const createdEpoch = local.policyEpoch!();
    assert.notEqual(createdEpoch, absentEpoch);
    assert.equal(local.policyEpochIsCurrent!(absentEpoch), false);
    assert.equal(local.policyEpochIsCurrent!(createdEpoch), true);

    fs.writeFileSync(policyPath, JSON.stringify({
        version: SATORI_WORKSPACE_POLICY_VERSION, mode: "approved_only", approvedRoots: [workspace],
    }));
    const editedEpoch = local.policyEpoch!();
    assert.notEqual(editedEpoch, createdEpoch);
    assert.equal(local.policyEpochIsCurrent!(createdEpoch), false);
    assert.equal(local.policyEpochIsCurrent!(editedEpoch), true);

    // Atomic rename replacement changes inode identity even with identical bytes.
    const stagingPath = path.join(stateRoot, "workspace-policy.json.tmp");
    fs.writeFileSync(stagingPath, JSON.stringify({
        version: SATORI_WORKSPACE_POLICY_VERSION, mode: "approved_only", approvedRoots: [workspace],
    }));
    fs.renameSync(stagingPath, policyPath);
    const renamedEpoch = local.policyEpoch!();
    assert.notEqual(renamedEpoch, editedEpoch);
    assert.equal(local.policyEpochIsCurrent!(editedEpoch), false);
    assert.equal(local.policyEpochIsCurrent!(renamedEpoch), true);

    fs.unlinkSync(policyPath);
    const deletedEpoch = local.policyEpoch!();
    assert.notEqual(deletedEpoch, renamedEpoch);
    assert.equal(local.policyEpochIsCurrent!(renamedEpoch), false);
    assert.equal(local.policyEpochIsCurrent!(deletedEpoch), true);

    // Symlink replacement: stale immediately, and policyEpoch fails closed.
    const targetPath = path.join(base, "elsewhere-policy.json");
    fs.writeFileSync(targetPath, automatic);
    if (createFileSymlinkOrSkip(t, targetPath, policyPath)) {
        assert.equal(local.policyEpochIsCurrent!(deletedEpoch), false);
        expectCode(() => local.policyEpoch!(), "INVALID_WORKSPACE_ROOT");
        assert.equal(
            local.authorizeCanonicalChild!(workspace, path.join(workspace, "src", "main.ts"), deletedEpoch),
            false,
        );
    }
});

test("readIfEpochCurrent returns the cached value only while the witness is unchanged", (t) => {
    const base = fs.realpathSync(makeTempDir("satori-policy-read-if-current-"));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const stateRoot = path.join(base, ".satori");
    fs.mkdirSync(stateRoot, { recursive: true });
    const policyPath = path.join(stateRoot, SATORI_WORKSPACE_POLICY_FILENAME);
    const reader = createUserWorkspacePolicyStateReader(stateRoot, (loaded) =>
        loaded.kind === "absent" ? "absent" : loaded.policy.mode);

    // Absent file: cached value served under its epoch; foreign epochs fail closed.
    assert.equal(reader.read(), "absent");
    const absentEpoch = reader.epoch();
    assert.deepEqual(reader.readIfEpochCurrent(absentEpoch), { current: true, value: "absent" });
    assert.deepEqual(reader.readIfEpochCurrent({ _brand: "WorkspacePolicyEpoch" }), { current: false });

    // Creation stale-checks the absent epoch immediately.
    fs.writeFileSync(policyPath, JSON.stringify({
        version: SATORI_WORKSPACE_POLICY_VERSION, mode: "automatic", approvedRoots: [],
    }));
    assert.deepEqual(reader.readIfEpochCurrent(absentEpoch), { current: false });
    assert.equal(reader.read(), "automatic");
    const automaticEpoch = reader.epoch();
    assert.deepEqual(reader.readIfEpochCurrent(automaticEpoch), { current: true, value: "automatic" });

    // In-place edit stale-checks immediately.
    fs.writeFileSync(policyPath, JSON.stringify({
        version: SATORI_WORKSPACE_POLICY_VERSION, mode: "approved_only", approvedRoots: [],
    }));
    assert.deepEqual(reader.readIfEpochCurrent(automaticEpoch), { current: false });
    assert.equal(reader.read(), "approved_only");
    const approvedEpoch = reader.epoch();
    assert.deepEqual(reader.readIfEpochCurrent(approvedEpoch), { current: true, value: "approved_only" });

    // Atomic rename replacement (identical bytes, new inode) stale-checks immediately.
    const stagingPath = path.join(stateRoot, "workspace-policy.json.tmp");
    fs.writeFileSync(stagingPath, JSON.stringify({
        version: SATORI_WORKSPACE_POLICY_VERSION, mode: "approved_only", approvedRoots: [],
    }));
    fs.renameSync(stagingPath, policyPath);
    assert.deepEqual(reader.readIfEpochCurrent(approvedEpoch), { current: false });
    assert.equal(reader.read(), "approved_only");
    const renamedEpoch = reader.epoch();
    assert.deepEqual(reader.readIfEpochCurrent(renamedEpoch), { current: true, value: "approved_only" });

    // Deletion stale-checks immediately.
    fs.unlinkSync(policyPath);
    assert.deepEqual(reader.readIfEpochCurrent(renamedEpoch), { current: false });

    // A cached failure for the current witness fails closed (never current).
    fs.writeFileSync(policyPath, "{not json");
    expectCode(() => reader.read(), "INVALID_WORKSPACE_ROOT");
    assert.deepEqual(reader.readIfEpochCurrent(reader.epoch()), { current: false });
});

test("authorizeCanonicalChild enforces epoch currency, containment, and the stateRoot exclusion", (t) => {
    const base = fs.realpathSync(makeTempDir("satori-policy-epoch-child-"));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const home = path.join(base, "home");
    const stateRoot = path.join(home, ".satori");
    const workspace = path.join(home, "repo", "webharness");
    fs.mkdirSync(path.join(workspace, ".git", "src"), { recursive: true });
    fs.mkdirSync(stateRoot, { recursive: true });
    const policyPath = path.join(stateRoot, SATORI_WORKSPACE_POLICY_FILENAME);

    const local = createSessionWorkspacePolicy({
        roots: [workspace], homeDirectory: home, stateRoot, allowImplicitBroadContainerRoot: true,
    });
    const authorizedRoot = local.authorizeRoot(workspace).canonicalPath;
    const epoch = local.policyEpoch!();
    const child = path.join(workspace, "src", "main.ts");
    assert.equal(local.authorizeCanonicalChild!(authorizedRoot, child, epoch), true);
    assert.equal(local.authorizeCanonicalChild!(authorizedRoot, path.join(home, "repo", "other", "main.ts"), epoch), false);
    assert.equal(local.authorizeCanonicalChild!(authorizedRoot, "src/main.ts", epoch), false);
    assert.equal(local.authorizeCanonicalChild!(authorizedRoot, child, { _brand: "WorkspacePolicyEpoch" }), false);

    // Revoking the policy file stale-checks the captured epoch immediately.
    fs.writeFileSync(policyPath, JSON.stringify({
        version: SATORI_WORKSPACE_POLICY_VERSION, mode: "approved_only", approvedRoots: [],
    }));
    assert.equal(local.policyEpochIsCurrent!(epoch), false);
    assert.equal(local.authorizeCanonicalChild!(authorizedRoot, child, epoch), false);

    // The stateRoot exclusion applies exactly as in authorize(): a child
    // under <root>/.state is inside the authorized root yet never eligible.
    const explicitStateRoot = path.join(workspace, ".state");
    const explicit = createSessionWorkspacePolicy({
        roots: [workspace], homeDirectory: home, stateRoot: explicitStateRoot,
    });
    const explicitEpoch = explicit.policyEpoch!();
    assert.equal(explicit.authorizeCanonicalChild!(workspace, child, explicitEpoch), true);
    assert.equal(
        explicit.authorizeCanonicalChild!(workspace, path.join(explicitStateRoot, "publications", "pub", "x.ts"), explicitEpoch),
        false,
    );
});
