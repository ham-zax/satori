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
        agy: path.join(homeDir, ".gemini", "config", "hooks.json"),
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

test("Codex upgrades the documented and older managed SessionStart hooks in place", (t) => {
    const { files, homeDir } = fixture(t);
    const oldNode = path.join(homeDir, "old-node");
    const shim = files.shim;
    const oldMatcher = "startup|resume|clear|compact";
    const userEntry = '{"matcher":"resume","hooks":[{"type":"command","command":"echo custom","timeout":5}]}';
    for (const command of [
        `${oldNode} ${shim}`, `"${oldNode}" "${shim}"`, formatSessionHookCommand(oldNode, shim),
        `${formatSessionHookCommand(oldNode, shim)} codex`,
    ]) {
        const legacy = { matcher: oldMatcher, hooks: [{ type: "command", command, timeout: 5 }] };
        const source = `{"hooks":{"SessionStart":[${userEntry},\n// keep this comment\n${JSON.stringify(legacy)}]}}`;
        const updated = updateCodexHookConfig(source, shim, process.execPath, true);
        assert.ok("content" in updated);
        assert.ok(updated.content!.includes(userEntry));
        assert.match(updated.content!, /keep this comment/);
        assert.deepEqual(parse(updated.content!).hooks.SessionStart, [
            JSON.parse(userEntry),
            {
                matcher: "startup|resume|clear|compact|fork",
                hooks: [{ type: "command", command: `${formatSessionHookCommand(process.execPath, shim)} codex`, timeout: 5 }],
            },
        ]);
        assert.deepEqual(updateCodexHookConfig(updated.content, shim, process.execPath, true), updated);
        const withDuplicate = parse(updated.content!);
        withDuplicate.hooks.SessionStart.push(legacy);
        const deduplicated = updateCodexHookConfig(JSON.stringify(withDuplicate), shim, process.execPath, true);
        assert.ok("content" in deduplicated);
        assert.deepEqual(parse(deduplicated.content!), parse(updated.content!));

        const edited = source.replace(JSON.stringify(legacy), JSON.stringify({
            ...legacy, hooks: [{ ...legacy.hooks[0], timeout: 20 }],
        }));
        assert.deepEqual(updateCodexHookConfig(edited, shim, process.execPath, true), { reason: "conflicting-hook" });
        assert.deepEqual(updateCodexHookConfig(edited, shim, process.execPath, false), { reason: "conflicting-hook" });
    }
});

test("native hooks and instructions allow Git at HOME and canonical client homes only", async (t) => {
    const { files, homeDir, install, options } = fixture(t);
    const codex = path.join(homeDir, ".codex");
    const opencode = path.join(homeDir, ".config", "opencode");
    for (const directory of [homeDir, codex, opencode]) {
        fs.mkdirSync(path.join(directory, ".git"), { recursive: true });
    }
    const defaults = { ...options, env: { PATH: "" }, managedInstructions: "Use Satori." };
    for (const [client, directory, hook] of [
        ["codex", codex, "hooks.json"],
        ["opencode", opencode, "plugins/satori-navigation.js"],
    ] as const) {
        const command = { ...install, client };
        const preview = await executeInstallCommand({ ...command, dryRun: true }, defaults);
        assert.ok(preview.navigationHooks?.some((entry) => entry.client === client && entry.action === "create"));
        assert.equal(preview.managedInstructions?.[0]?.action, "create");
        assert.equal(fs.existsSync(path.join(directory, hook)), false);
        const installed = await executeInstallCommand(command, defaults);
        assert.deepEqual(installed.navigationHooks, preview.navigationHooks);
        assert.deepEqual(installed.managedInstructions, preview.managedInstructions);
        assert.ok(fs.existsSync(path.join(directory, hook)));
        assert.ok(fs.existsSync(path.join(directory, "AGENTS.md")));
    }
    const checkout = path.join(homeDir, "checkout");
    fs.mkdirSync(path.join(checkout, ".git"), { recursive: true });
    const custom = { ...defaults, env: { PATH: "", CODEX_HOME: path.join(checkout, ".codex") } };
    const preview = await executeInstallCommand({ ...install, client: "codex", dryRun: true }, custom);
    for (const [outcomes, filename] of [[preview.navigationHooks, "hooks.json"], [preview.managedInstructions, "AGENTS.md"]] as const) {
        assert.deepEqual(outcomes, [{
            client: "codex", path: path.join(checkout, ".codex", filename), action: "skipped", reason: "repository-path",
        }]);
    }
    const disabled = { ...defaults, managedInstructions: false } as const;
    await executeInstallCommand({ ...install, client: "codex", navigationHints: false }, disabled);
    assert.ok(fs.existsSync(files.shim));
    await executeInstallCommand({ ...install, client: "opencode", navigationHints: false }, disabled);
    assert.equal(fs.existsSync(files.shim), false);
    assert.equal(fs.existsSync(path.join(codex, "AGENTS.md")), false);
    assert.equal(fs.existsSync(path.join(opencode, "AGENTS.md")), false);
});

test("native hook install, preview and selected opt-outs share one shim in custom client homes", async (t) => {
    const { files, homeDir, install, options } = fixture(t);
    const candidates = Object.values(files);
    const preview = await executeInstallCommand({ ...install, dryRun: true }, options);
    assert.deepEqual(preview.navigationHooks?.map(({ path: filePath }) => filePath),
        [files.shim, files.codex, files.claude, files.opencode, files.agy, files.pi]);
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
        .map(({ path: filePath }) => filePath), [files.codex, files.opencode, files.agy, files.pi, files.shim]);
    assert.ok(fs.existsSync(files.shim));
    await executeInstallCommand(optOut, options);
    assert.deepEqual(parse(fs.readFileSync(files.codex, "utf8")).hooks, { SessionStart: [], SubagentStart: [], PreToolUse: [] });
    assert.deepEqual(parse(fs.readFileSync(files.agy, "utf8")), {});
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
