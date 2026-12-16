import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { parse } from "jsonc-parser";
import { formatSessionHookCommand } from "./client-config-mutations.js";
import { updateCodexHookConfig } from "./codex-hook-config.js";
import { executeInstallCommand, type InstallCommandOptions } from "./install.js";

function fixture(t: TestContext) {
    const homeDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "satori-native-hooks-"));
    t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
    const env = {
        PATH: "",
        CODEX_HOME: "~/custom-codex",
        CLAUDE_CONFIG_DIR: "~/custom-claude",
        PI_CODING_AGENT_DIR: "~/custom-pi",
        XDG_CONFIG_HOME: "~/custom-xdg",
        OPENCODE_CONFIG: path.join(homeDir, "custom-opencode.json"),
        OPENCODE_CONFIG_DIR: "~/custom-opencode",
    };
    const options = {
        homeDir,
        repoDir: homeDir,
        env,
        runtimeCommand: { command: process.execPath, args: [path.join(homeDir, "fixture-runtime.js")] },
        potionModelPath: path.join(homeDir, "potion-model"),
        preflightRunner: async () => ({ runtimeEnvironment: {} }),
        terminateRunner: async () => ({
            action: "terminate", status: "not_running", stateRoot: homeDir, terminated: [],
            staleRecordCount: 0, unverifiedRecordCount: 0,
        }),
    } satisfies InstallCommandOptions;
    const files = {
        codex: path.join(homeDir, "custom-codex", "hooks.json"),
        claude: path.join(homeDir, "custom-claude", "settings.json"),
        opencode: path.join(homeDir, "custom-opencode", "plugins", "satori-navigation.js"),
        pi: path.join(homeDir, "custom-pi", "extensions", "satori-navigation.ts"),
        shim: path.join(homeDir, ".satori", "bin", "satori-hook.js"),
    };
    const install = { kind: "install", client: "all", runtime: "offline", reranker: "none", dryRun: false, navigationHints: true } as const;
    return { files, homeDir, install, options };
}

const registration = (command: string) => ({ type: "command", command });

test("Codex hooks preserve JSONC and manual hook registrations across install, refresh, and removal", (t) => {
    const { files } = fixture(t);
    const manualCommand = formatSessionHookCommand(process.execPath, files.shim);
    const userHook = `{ "hooks": [${JSON.stringify(registration(manualCommand))}] }`;
    const source = `{
  // user description
  "description": "Custom hooks",
  "hooks": {
    "SessionStart": [
      // keep this manual registration
      ${userHook},
    ],
    "Stop": [{"hooks":[{"type":"command","command":"my-stop-hook"}]}],
  },
}\n`;
    const read = (content: string) => parse(content, [], { allowTrailingComma: true });
    const run = (content: string | undefined, install: boolean, node = process.execPath) => {
        const result = updateCodexHookConfig(content, files.shim, node, install);
        assert.ok("content" in result, JSON.stringify(result));
        return result.content!;
    };
    const installed = run(source, true);
    assert.ok(installed.includes(userHook));
    assert.match(installed, /keep this manual registration/);
    const hooks = read(installed).hooks;
    assert.equal(hooks.SessionStart[1].matcher, "startup|resume|clear|compact|fork");
    assert.equal(hooks.SubagentStart[0].matcher, undefined);
    assert.equal(hooks.PreToolUse[0].matcher, "Bash");
    for (const event of ["SessionStart", "SubagentStart", "PreToolUse"]) {
        assert.equal(hooks[event].at(-1).hooks[0].command, `${manualCommand} codex`);
    }
    assert.equal(run(installed, true), installed);
    const newNode = path.join(path.dirname(process.execPath), "another-node");
    const refreshed = run(installed, true, newNode);
    assert.equal(read(refreshed).hooks.SessionStart.length, 2);
    assert.equal(read(refreshed).hooks.SessionStart[1].hooks[0].command, `${formatSessionHookCommand(newNode, files.shim)} codex`);
    const removed = run(refreshed, false);
    assert.ok(removed.includes(userHook));
    assert.match(removed, /keep this manual registration/);
    assert.deepEqual(read(removed).hooks.SessionStart, [{ hooks: [registration(manualCommand)] }]);
    assert.deepEqual(read(removed).hooks.SubagentStart, []);
    assert.deepEqual(read(removed).hooks.PreToolUse, []);
    assert.deepEqual(read(removed).hooks.Stop, read(source).hooks.Stop);
    assert.equal(run(removed, false), removed);
});

test("Codex skips malformed configuration and preserves edited managed definitions", (t) => {
    const { files } = fixture(t);
    const install = (source?: string) => updateCodexHookConfig(source, files.shim, process.execPath, true);
    for (const malformed of ['{"hooks":[]}', '{"hooks":{"PreToolUse":0}}', '{"hooks":{},"hooks":{}}', "{"]) {
        assert.deepEqual(install(malformed), { reason: "invalid-config" });
    }
    const original = install();
    assert.ok("content" in original);
    const edited = original.content!.replace('"timeout": 5', '"timeout": 30');
    assert.deepEqual(install(edited), { reason: "conflicting-hook" });
    const removal = updateCodexHookConfig(edited, files.shim, process.execPath, false);
    assert.ok("content" in removal);
    assert.deepEqual(parse(removal.content!).hooks, {
        SessionStart: [{
            matcher: "startup|resume|clear|compact|fork",
            hooks: [{ type: "command", command: `${formatSessionHookCommand(process.execPath, files.shim)} codex`, timeout: 30 }],
        }],
        SubagentStart: [],
        PreToolUse: [],
    });
});

test("native hook install, preview and selected opt-outs share one shim in custom client homes", async (t) => {
    const { files, homeDir, install, options } = fixture(t);
    const candidates = Object.values(files);
    const preview = await executeInstallCommand({ ...install, dryRun: true }, options);
    assert.deepEqual(preview.navigationHooks?.map(({ path: filePath }) => filePath),
        [files.shim, files.codex, files.claude, files.opencode, files.pi]);
    assert.equal(candidates.some((filePath) => fs.existsSync(filePath)), false);
    const installed = await executeInstallCommand(install, options);
    assert.deepEqual(installed.navigationHooks, preview.navigationHooks);
    for (const filePath of candidates) assert.ok(fs.existsSync(filePath), filePath);
    assert.match(fs.readFileSync(files.opencode, "utf8"), /satori-managed-navigation-hook sha256=/);
    assert.match(fs.readFileSync(files.pi, "utf8"), /satori-managed-navigation-hook sha256=/);
    assert.equal(fs.statSync(files.shim).mode & 0o111, 0o111);
    assert.equal((await executeInstallCommand(install, options)).navigationHooks?.every(({ action }) => action === "unchanged"), true);

    await executeInstallCommand({ ...install, client: "claude", navigationHints: false }, options);
    assert.deepEqual(parse(fs.readFileSync(files.claude, "utf8")), {});
    assert.ok(fs.existsSync(files.shim));
    const optOut = { ...install, navigationHints: false };
    const removal = await executeInstallCommand({ ...optOut, dryRun: true }, options);
    assert.deepEqual(removal.plannedChanges?.filter(({ kind }) => kind === "navigation-hook" || kind === "navigation-shim")
        .map(({ path: filePath }) => filePath), [files.codex, files.opencode, files.pi, files.shim]);
    assert.ok(fs.existsSync(files.shim));
    await executeInstallCommand(optOut, options);
    assert.deepEqual(parse(fs.readFileSync(files.codex, "utf8")).hooks, { SessionStart: [], SubagentStart: [], PreToolUse: [] });
    for (const filePath of [files.opencode, files.pi, files.shim]) assert.equal(fs.existsSync(filePath), false);
    assert.ok(fs.existsSync(path.join(homeDir, "custom-codex", "config.toml")));
});

test("native hook uninstall preserves amended plugins and symlink paths", async (t) => {
    const { files, homeDir, install, options } = fixture(t);
    await executeInstallCommand(install, options);
    fs.appendFileSync(files.opencode, "\n// custom addition\n");
    const amended = fs.readFileSync(files.opencode, "utf8");
    const linked = path.join(homeDir, "custom-hook.ts");
    fs.renameSync(files.pi, linked);
    fs.symlinkSync(linked, files.pi, "file");
    const result = await executeInstallCommand({ kind: "uninstall", client: "all", dryRun: false }, options);
    assert.deepEqual(result.navigationHooks?.filter(({ action }) => action === "skipped"), [
        { client: "opencode", path: files.opencode, action: "skipped", reason: "conflicting-hook" },
        { client: "pi", path: files.pi, action: "skipped", reason: "unsafe-path" },
    ]);
    assert.equal(fs.readFileSync(files.opencode, "utf8"), amended);
    assert.ok(fs.lstatSync(files.pi).isSymbolicLink());
    assert.ok(fs.existsSync(files.shim));
});

test("real native hook install and preview both skip a symlinked Claude settings file", async (t) => {
    const { files, homeDir, install, options } = fixture(t);
    const foreign = path.join(homeDir, "foreign-settings.json");
    fs.writeFileSync(foreign, "unrelated file\n");
    fs.mkdirSync(path.dirname(files.claude));
    fs.symlinkSync(foreign, files.claude, "file");
    const command = { ...install, client: "claude" } as const;
    const preview = await executeInstallCommand({ ...command, dryRun: true }, options);
    const installed = await executeInstallCommand(command, options);
    assert.deepEqual(installed.navigationHooks, preview.navigationHooks);
    assert.deepEqual(installed.navigationHooks, [{ client: "claude", path: files.claude, action: "skipped", reason: "unsafe-path" }]);
    assert.equal(fs.readFileSync(foreign, "utf8"), "unrelated file\n");
    assert.equal(fs.existsSync(files.shim), false);
});
