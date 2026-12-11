import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parseCliArgs } from "./args.js";
import { formatCommandHelpText } from "./command-help.js";
import { runCli } from "./index.js";
import {
    SATORI_WORKSPACE_POLICY_FILENAME,
    SATORI_WORKSPACE_POLICY_VERSION,
} from "./local-runtime-contract.js";
import {
    acquireWorkspacePolicyLock,
    executeWorkspacePolicyCommand,
} from "./workspace-policy.js";

function makeFixture() {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "satori-cli-policy-")));
    const homeDir = path.join(base, "home");
    const stateRoot = path.join(homeDir, ".satori");
    const repoA = path.join(homeDir, "repo", "webharness");
    const repoB = path.join(homeDir, "repo", "gemini-autopilot");
    fs.mkdirSync(repoA, { recursive: true });
    fs.mkdirSync(repoB, { recursive: true });
    fs.mkdirSync(stateRoot, { recursive: true });
    return {
        base,
        homeDir,
        stateRoot,
        policyPath: path.join(stateRoot, SATORI_WORKSPACE_POLICY_FILENAME),
        repoA,
        repoB,
        env: { SATORI_STATE_ROOT: stateRoot } as NodeJS.ProcessEnv,
    };
}

test("parseCliArgs parses policy subcommands and rejects invalid usage", () => {
    assert.deepEqual(parseCliArgs(["policy"]).command, { kind: "policy", operation: "status" });
    assert.deepEqual(parseCliArgs(["policy", "status"]).command, { kind: "policy", operation: "status" });
    assert.deepEqual(parseCliArgs(["policy", "mode", "approved_only"]).command, {
        kind: "policy",
        operation: "mode",
        mode: "approved_only",
    });
    assert.deepEqual(parseCliArgs(["policy", "approve", "/tmp/a", "/tmp/b"]).command, {
        kind: "policy",
        operation: "approve",
        paths: ["/tmp/a", "/tmp/b"],
    });
    assert.deepEqual(parseCliArgs(["policy", "revoke", "/tmp/a"]).command, {
        kind: "policy",
        operation: "revoke",
        paths: ["/tmp/a"],
    });
    assert.throws(() => parseCliArgs(["policy", "mode", "ask_first"]), /automatic.*approved_only/);
    assert.throws(() => parseCliArgs(["policy", "approve"]), /at least one directory path/);
    assert.throws(() => parseCliArgs(["policy", "revoke"]), /at least one directory path/);
    assert.throws(() => parseCliArgs(["policy", "unknown"]), /status, mode/);
    assert.match(formatCommandHelpText("policy"), /satori policy mode <automatic\|approved_only>/);
});

test("satori policy status, approve, mode, and revoke persist atomically with 0600 permissions", (t) => {
    const fx = makeFixture();
    t.after(() => fs.rmSync(fx.base, { recursive: true, force: true }));

    const initial = executeWorkspacePolicyCommand({ operation: "status" }, { homeDir: fx.homeDir, env: fx.env });
    assert.equal(initial.exists, false);
    assert.equal(initial.mode, "automatic");
    assert.deepEqual(initial.approvedRoots, []);

    const approved = executeWorkspacePolicyCommand(
        { operation: "approve", paths: [".", fx.repoB] },
        { homeDir: fx.homeDir, env: fx.env, cwd: fx.repoA },
    );
    assert.equal(approved.exists, true);
    assert.equal(approved.mode, "automatic");
    assert.deepEqual(approved.approvedRoots, [fx.repoB, fx.repoA].sort());
    assert.equal(approved.changed, true);

    if (process.platform !== "win32") {
        const mode = fs.lstatSync(fx.policyPath).mode & 0o777;
        assert.equal(mode, 0o600);
    }

    const restricted = executeWorkspacePolicyCommand(
        { operation: "mode", mode: "approved_only" },
        { homeDir: fx.homeDir, env: fx.env },
    );
    assert.equal(restricted.mode, "approved_only");
    assert.deepEqual(restricted.approvedRoots, [fx.repoB, fx.repoA].sort());
    assert.equal(restricted.changed, true);

    // Revoking a directory works even after it has been deleted on disk.
    fs.rmSync(fx.repoB, { recursive: true, force: true });
    const revoked = executeWorkspacePolicyCommand(
        { operation: "revoke", paths: [fx.repoB] },
        { homeDir: fx.homeDir, env: fx.env },
    );
    assert.deepEqual(revoked.removedRoots, [fx.repoB]);
    assert.deepEqual(revoked.approvedRoots, [fx.repoA]);

    const stored = JSON.parse(fs.readFileSync(fx.policyPath, "utf8"));
    assert.deepEqual(stored, {
        version: SATORI_WORKSPACE_POLICY_VERSION,
        mode: "approved_only",
        approvedRoots: [fx.repoA],
    });
});

test("satori policy rejects broad roots, missing paths, and malformed or symlinked policy files", (t) => {
    const fx = makeFixture();
    t.after(() => fs.rmSync(fx.base, { recursive: true, force: true }));

    assert.throws(
        () => executeWorkspacePolicyCommand({ operation: "approve", paths: [fx.homeDir] }, { homeDir: fx.homeDir, env: fx.env }),
        /broad or internal Satori directory/,
    );
    assert.throws(
        () => executeWorkspacePolicyCommand({ operation: "approve", paths: [fx.stateRoot] }, { homeDir: fx.homeDir, env: fx.env }),
        /broad or internal Satori directory/,
    );
    assert.throws(
        () => executeWorkspacePolicyCommand({ operation: "approve", paths: [path.join(fx.base, "does-not-exist")] }, { homeDir: fx.homeDir, env: fx.env }),
        /does not exist/,
    );

    // Malformed policy file fails closed instead of silently resetting.
    fs.writeFileSync(fx.policyPath, "{not valid json");
    assert.throws(
        () => executeWorkspacePolicyCommand({ operation: "status" }, { homeDir: fx.homeDir, env: fx.env }),
        /invalid JSON/,
    );
    assert.throws(
        () => executeWorkspacePolicyCommand({ operation: "mode", mode: "automatic" }, { homeDir: fx.homeDir, env: fx.env }),
        /invalid JSON/,
    );

    // Symlinked policy file is rejected.
    fs.unlinkSync(fx.policyPath);
    const target = path.join(fx.base, "outside-policy.json");
    fs.writeFileSync(target, JSON.stringify({
        version: SATORI_WORKSPACE_POLICY_VERSION,
        mode: "automatic",
        approvedRoots: [],
    }));
    fs.symlinkSync(target, fx.policyPath);
    assert.throws(
        () => executeWorkspacePolicyCommand({ operation: "status" }, { homeDir: fx.homeDir, env: fx.env }),
        /symbolic link/,
    );
});

test("runCli executes policy commands in text and JSON output modes", async (t) => {
    const fx = makeFixture();
    t.after(() => fs.rmSync(fx.base, { recursive: true, force: true }));

    let stdout = "";
    let stderr = "";
    const code1 = await runCli(["--format", "json", "policy", "mode", "approved_only"], {
        env: { ...fx.env, HOME: fx.homeDir },
        cwd: fx.repoA,
        writeStdout: (chunk) => { stdout += chunk; },
        writeStderr: (chunk) => { stderr += chunk; },
        diagnosticsPath: null,
    });
    assert.equal(code1, 0, stderr);
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.action, "policy");
    assert.equal(parsed.mode, "approved_only");
    assert.deepEqual(parsed.approvedRoots, []);

    stdout = "";
    stderr = "";
    const code2 = await runCli(["policy", "status"], {
        env: { ...fx.env, HOME: fx.homeDir },
        cwd: fx.repoA,
        writeStdout: (chunk) => { stdout += chunk; },
        writeStderr: (chunk) => { stderr += chunk; },
        diagnosticsPath: null,
    });
    assert.equal(code2, 0, stderr);
    assert.match(stdout, /Workspace policy: approved_only/);
    assert.match(stdout, /denies all implicit local sessions/);
});

test("concurrent policy updates serialize read-modify-write and preserve both mode approved_only and approved roots", async (t) => {
    const fx = makeFixture();
    t.after(() => fs.rmSync(fx.base, { recursive: true, force: true }));

    const cliDistEntry = fileURLToPath(new URL("../dist/index.js", import.meta.url));
    assert.equal(fs.existsSync(cliDistEntry), true, `Build the CLI before running concurrency tests: ${cliDistEntry}`);

    const spawnPolicyCli = (args: string[]) => new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
        const child = spawn(process.execPath, [cliDistEntry, "--format", "json", "policy", ...args], {
            cwd: fx.repoA,
            env: { ...process.env, HOME: fx.homeDir, SATORI_STATE_ROOT: fx.stateRoot },
            stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (chunk) => { stdout += String(chunk); });
        child.stderr.on("data", (chunk) => { stderr += String(chunk); });
        child.on("error", reject);
        child.on("close", (code) => resolve({ code, stdout, stderr }));
    });

    // Deterministic overlap: hold the lock while overlapping `approve` and `mode approved_only`
    // start and queue on the lock, then release so both serialize cleanly without losing either update.
    const release = acquireWorkspacePolicyLock(fx.stateRoot);
    let released = false;
    t.after(() => { if (!released) release(); });

    const overlappingApprove = spawnPolicyCli(["approve", fx.repoA]);
    const overlappingMode = spawnPolicyCli(["mode", "approved_only"]);
    const overlappingApproveB = spawnPolicyCli(["approve", fx.repoB]);

    // Give children time to reach the lock wait loop before releasing.
    await new Promise((resolve) => setTimeout(resolve, 120));
    release();
    released = true;

    const results = await Promise.all([overlappingApprove, overlappingMode, overlappingApproveB]);
    for (const res of results) {
        assert.equal(res.code, 0, `expected exit 0, got ${res.code}: ${res.stderr}`);
    }

    const stored = JSON.parse(fs.readFileSync(fx.policyPath, "utf8"));
    assert.deepEqual(stored, {
        version: SATORI_WORKSPACE_POLICY_VERSION,
        mode: "approved_only",
        approvedRoots: [fx.repoB, fx.repoA].sort(),
    });
    assert.equal(fs.existsSync(path.join(fx.stateRoot, ".workspace-policy.lock")), false);
});

test("workspace policy lock recovers stale dead-PID locks and rejects symlinked locks", (t) => {
    const fx = makeFixture();
    t.after(() => fs.rmSync(fx.base, { recursive: true, force: true }));

    const lockPath = path.join(fx.stateRoot, ".workspace-policy.lock");
    fs.writeFileSync(lockPath, JSON.stringify({ formatVersion: 1, pid: 999_999, processStartTime: "1" }));
    const res = executeWorkspacePolicyCommand(
        { operation: "mode", mode: "approved_only" },
        {
            homeDir: fx.homeDir,
            env: fx.env,
            inspectProcess: (pid) => (pid === process.pid ? { pid } : null),
        },
    );
    assert.equal(res.mode, "approved_only");
    assert.equal(fs.existsSync(lockPath), false);

    // Symlinked lock file is refused.
    const decoy = path.join(fx.base, "decoy");
    fs.writeFileSync(decoy, "");
    fs.symlinkSync(decoy, lockPath);
    assert.throws(
        () => executeWorkspacePolicyCommand({ operation: "mode", mode: "automatic" }, { homeDir: fx.homeDir, env: fx.env }),
        /lock must be a regular file/,
    );
});

test("a second stale-lock recoverer cannot replace the first recoverer's lock", (t) => {
    const fx = makeFixture();
    t.after(() => fs.rmSync(fx.base, { recursive: true, force: true }));
    const lockPath = path.join(fx.stateRoot, ".workspace-policy.lock");
    const stalePid = 999_999;
    fs.writeFileSync(lockPath, JSON.stringify({ pid: stalePid }));
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lockPath, old, old);

    const inspectProcess = (pid: number) => pid === stalePid ? null : { pid };
    const unlink = fs.unlinkSync;
    let interruptedRecovery = false;
    let secondRelease: (() => void) | undefined;
    let secondError: unknown;
    t.mock.method(Atomics, "wait", () => "timed-out");
    t.mock.method(fs, "unlinkSync", (target: fs.PathLike) => {
        if (target === lockPath && !interruptedRecovery) {
            interruptedRecovery = true;
            let tick = 0;
            try {
                secondRelease = acquireWorkspacePolicyLock(fx.stateRoot, {
                    inspectProcess,
                    now: () => tick++ * 1000,
                    lockWaitMs: 3000,
                });
            } catch (error) {
                secondError = error;
            }
        }
        unlink(target);
    });

    const firstRelease = acquireWorkspacePolicyLock(fx.stateRoot, { inspectProcess });
    try {
        assert.equal(interruptedRecovery, true);
        assert.equal(secondRelease, undefined, "the competing recovery must not acquire the lock");
        assert.match(String(secondError), /Timed out waiting/);
        assert.equal(fs.existsSync(lockPath), true);
    } finally {
        secondRelease?.();
        firstRelease();
    }
    const nextRelease = acquireWorkspacePolicyLock(fx.stateRoot, { inspectProcess });
    nextRelease();
    assert.deepEqual(fs.readdirSync(fx.stateRoot), []);
});
