import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { resolveClientTargets } from "./client-targets.js";
import { prepareManagedInstructions } from "./managed-instructions.js";

function fixture(t: TestContext, env: NodeJS.ProcessEnv = {}) {
    const homeDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "satori-managed-instructions-"));
    t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
    const targets = resolveClientTargets(homeDir, env);
    const prepare = (client: "codex" | "pi", body?: string) => prepareManagedInstructions(
        targets.filter((target) => target.client === client), targets,
        body === undefined ? { kind: "uninstall" } : { kind: "install", body },
    )[0]!;
    return { homeDir, prepare };
}

test("managed instructions preserve user bytes and permissions through install, update, and removal", (t) => {
    const { homeDir, prepare } = fixture(t);
    const directory = path.join(homeDir, ".codex");
    const filePath = path.join(directory, "AGENTS.md");
    fs.mkdirSync(directory);
    const prefix = Buffer.from("\ufeff# Personal guidance\r\nPreserve α and spaces  ");
    const suffix = Buffer.from("\r\n# Guidance added later\r\n");
    fs.writeFileSync(filePath, prefix, { mode: 0o640 });

    const install = prepare("codex", "Guidance v1");
    assert.deepEqual(install.outcome, { client: "codex", path: filePath, action: "create" });
    assert.deepEqual(fs.readFileSync(filePath), prefix);
    install.apply();
    assert.deepEqual(fs.readFileSync(filePath).subarray(0, prefix.length), prefix);
    assert.equal(prepare("codex", "Guidance v1\n").outcome.action, "unchanged");

    fs.appendFileSync(filePath, suffix);
    const update = prepare("codex", "Guidance v2");
    assert.equal(update.outcome.action, "update");
    update.apply();
    const updated = fs.readFileSync(filePath);
    assert.deepEqual(updated.subarray(0, prefix.length), prefix);
    assert.deepEqual(updated.subarray(-suffix.length), suffix);
    assert.match(updated.toString(), /Guidance v2/);
    assert.doesNotMatch(updated.toString(), /Guidance v1/);

    assert.equal(prepare("codex").outcome.action, "remove");
    prepare("codex").apply();
    assert.deepEqual(fs.readFileSync(filePath), Buffer.concat([prefix, suffix]));
    assert.equal(fs.statSync(filePath).mode & 0o777, 0o640);
    assert.equal(prepare("codex").outcome.action, "unchanged");
    assert.deepEqual(fs.readdirSync(directory), ["AGENTS.md"]);
});

test("managed instructions remove an installer-created file and retain an existing empty file", (t) => {
    const { homeDir, prepare } = fixture(t);
    const directory = path.join(homeDir, ".pi", "agent");
    const filePath = path.join(directory, "AGENTS.md");
    fs.mkdirSync(directory, { recursive: true });
    prepare("pi", "Guidance").apply();
    assert.equal(fs.statSync(filePath).mode & 0o777, 0o600);
    prepare("pi").apply();
    assert.equal(fs.existsSync(filePath), false);

    fs.writeFileSync(filePath, "");
    prepare("pi", "Guidance").apply();
    prepare("pi").apply();
    assert.equal(fs.readFileSync(filePath, "utf8"), "");
    assert.deepEqual(fs.readdirSync(directory), ["AGENTS.md"]);
});

test("managed instructions preserve edited, duplicate, and incomplete blocks", (t) => {
    const { homeDir, prepare } = fixture(t);
    const directory = path.join(homeDir, ".codex");
    const filePath = path.join(directory, "AGENTS.md");
    fs.mkdirSync(directory);
    prepare("codex", "Guidance").apply();
    const installed = fs.readFileSync(filePath, "utf8");
    for (const unsafe of [
        installed.replace("Guidance", "User-edited guidance"),
        installed + installed,
        installed.replace(/<!-- satori-managed-instructions end -->\n$/, ""),
    ]) {
        fs.writeFileSync(filePath, unsafe);
        for (const body of ["Guidance v2", undefined]) {
            const change = prepare("codex", body);
            assert.deepEqual(change.outcome, {
                client: "codex", path: filePath, action: "skipped", reason: "conflicting-instructions",
            });
            change.apply();
            assert.equal(fs.readFileSync(filePath, "utf8"), unsafe);
        }
    }
});

test("managed instructions avoid symlinked paths and reject stale plans", (t) => {
    const { homeDir, prepare } = fixture(t);
    const directory = path.join(homeDir, ".codex");
    const filePath = path.join(directory, "AGENTS.md");
    const foreignDir = path.join(homeDir, "foreign");
    const foreignFile = path.join(foreignDir, "AGENTS.md");
    fs.mkdirSync(foreignDir);
    fs.writeFileSync(foreignFile, "Do not change");
    fs.symlinkSync(foreignDir, directory, "dir");
    assert.deepEqual(prepare("codex", "Guidance").outcome, {
        client: "codex", path: filePath, action: "skipped", reason: "unsafe-path",
    });
    fs.unlinkSync(directory);
    fs.mkdirSync(directory);
    fs.writeFileSync(filePath, "Original\n");
    const planned = prepare("codex", "Guidance");
    fs.appendFileSync(filePath, "User edit\n");
    assert.throws(() => planned.apply(), { token: "E_INSTALL_PLAN_STALE" });
    assert.equal(fs.readFileSync(filePath, "utf8"), "Original\nUser edit\n");
    const nextPlan = prepare("codex", "Guidance");
    fs.unlinkSync(filePath);
    fs.symlinkSync(foreignFile, filePath, "file");
    assert.throws(() => nextPlan.apply(), { token: "E_INSTALL_PLAN_STALE" });
    assert.equal(prepare("codex", "Guidance").outcome.action, "skipped");
    assert.equal(prepare("codex").outcome.action, "skipped");
    assert.equal(fs.readFileSync(foreignFile, "utf8"), "Do not change");
    assert.deepEqual(fs.readdirSync(directory), ["AGENTS.md"]);
});

test("managed instructions preserve higher-priority and fallback instruction sources", (t) => {
    const { homeDir, prepare } = fixture(t);
    const codexDir = path.join(homeDir, ".codex");
    const piDir = path.join(homeDir, ".pi", "agent");
    fs.mkdirSync(codexDir);
    fs.mkdirSync(piDir, { recursive: true });
    const codexOverride = path.join(codexDir, "AGENTS.override.md");
    const piFallback = path.join(piDir, "CLAUDE.md");
    fs.writeFileSync(codexOverride, "Override guidance\n");
    fs.writeFileSync(piFallback, "Fallback guidance\n");
    for (const client of ["codex", "pi"] as const) {
        const planned = prepare(client, "Guidance");
        assert.equal(planned.changed, false);
        assert.equal(planned.outcome.action, "skipped");
        if (planned.outcome.action === "skipped") assert.equal(planned.outcome.reason, "alternate-instructions");
        assert.equal(fs.existsSync(planned.outcome.path), false);
    }
    fs.writeFileSync(codexOverride, "");
    assert.equal(prepare("codex", "Guidance").outcome.action, "create");
    const piFile = path.join(piDir, "AGENTS.md");
    fs.writeFileSync(piFile, "Existing Pi guidance\n");
    prepare("pi", "Guidance").apply();
    fs.writeFileSync(path.join(piDir, "AGENTS.override.md"), "");
    assert.equal(prepare("pi", "Updated guidance").outcome.action, "skipped");
    prepare("pi").apply();
    assert.equal(fs.readFileSync(piFile, "utf8"), "Existing Pi guidance\n");
    assert.equal(fs.readFileSync(piFallback, "utf8"), "Fallback guidance\n");
});

test("managed instructions refuse repository paths, shared client homes, and invalid encodings", (t) => {
    const { homeDir, prepare } = fixture(t, { CODEX_HOME: "~/checkout/.codex" });
    fs.mkdirSync(path.join(homeDir, "checkout", ".git"), { recursive: true });
    assert.deepEqual(prepare("codex", "Guidance").outcome, {
        client: "codex", path: path.join(homeDir, "checkout", ".codex", "AGENTS.md"),
        action: "skipped", reason: "repository-path",
    });
    const piDir = path.join(homeDir, ".pi", "agent");
    fs.mkdirSync(piDir, { recursive: true });
    const piFile = path.join(piDir, "AGENTS.md");
    const original = Buffer.from([0xc3, 0x28]);
    fs.writeFileSync(piFile, original);
    assert.deepEqual(prepare("pi", "Guidance").outcome, {
        client: "pi", path: piFile, action: "skipped", reason: "unsafe-path",
    });
    assert.deepEqual(fs.readFileSync(piFile), original);
    const shared = fixture(t, { CODEX_HOME: "~/client", PI_CODING_AGENT_DIR: "~/client" });
    assert.deepEqual(shared.prepare("codex", "Guidance").outcome, {
        client: "codex", path: path.join(shared.homeDir, "client", "AGENTS.md"),
        action: "skipped", reason: "shared-client-home",
    });
});
