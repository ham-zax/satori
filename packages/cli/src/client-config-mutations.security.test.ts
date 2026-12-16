import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
    formatSessionHookCommand,
    prepareCompanionMutation,
    prepareProjectProfileInstall,
    prepareSessionHookInstall,
    prepareSessionHookRemoval,
    prepareSkillInstall,
} from "./client-config-mutations.js";
import { buildLauncherScript } from "./managed-launcher-script.mjs";

test("prepareProjectProfileInstall refuses live and dangling symlinks at satori.toml (P4-2)", (t) => {
    const outer = fs.mkdtempSync(path.join(os.tmpdir(), "satori-profile-symlink-"));
    t.after(() => fs.rmSync(outer, { recursive: true, force: true }));
    const repoDir = path.join(outer, "repo");
    fs.mkdirSync(repoDir, { recursive: true });

    // Case 1: live symlink pointing outside repoDir.
    const victimFile = path.join(outer, "victim.txt");
    fs.writeFileSync(victimFile, "precious user content\n", "utf8");
    const satoriToml = path.join(repoDir, "satori.toml");
    fs.symlinkSync(victimFile, satoriToml);

    assert.throws(
        () => {
            const mutation = prepareProjectProfileInstall(repoDir, "minimal");
            mutation.apply();
        },
        /symbolic link|symlink/i,
    );
    assert.equal(fs.readFileSync(victimFile, "utf8"), "precious user content\n");

    // Case 2: dangling symlink pointing to a missing external path.
    fs.unlinkSync(satoriToml);
    const missingExternal = path.join(outer, "nested-missing", "created-outside.toml");
    fs.symlinkSync(missingExternal, satoriToml);
    assert.throws(
        () => {
            const mutation = prepareProjectProfileInstall(repoDir, "minimal");
            mutation.apply();
        },
        /symbolic link|symlink/i,
    );
    assert.equal(fs.existsSync(missingExternal), false);
});

test("Claude refreshes stale hooks in place and opt-out preserves the shared shim", (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "satori-hook-refresh-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const settingsPath = path.join(root, "settings.json");
    const shimPath = path.join(root, "satori-hook.js");
    const runtimeCommand = { command: process.execPath, args: [path.join(root, "satori-mcp.js")] };
    const oldCommand = formatSessionHookCommand(path.join(root, "old-node"), shimPath);
    const before = { matcher: "Write", hooks: [{ type: "command", command: "user-before" }] };
    const after = { matcher: "Read", hooks: [{ type: "command", command: "user-after" }] };
    const stale = { matcher: "Bash", hooks: [{ type: "command", command: oldCommand + " pre-tool-use", timeout: 8 }] };
    const input = JSON.stringify({ hooks: {
        PreToolUse: [before, stale, after],
        SessionStart: [{ hooks: [{ type: "command", command: oldCommand, timeout: 8 }] }],
    } }, null, 2).replace('"matcher": "Read"', '/* neighboring comment */ "matcher": "Read"');
    fs.writeFileSync(settingsPath, input);
    fs.writeFileSync(shimPath, "shared lifecycle shim\n");
    const install = { kind: "install", client: "claude", dryRun: false, runtime: "offline" } as const;
    const companion = { kind: "session-hook", path: settingsPath } as const;

    const refresh = prepareCompanionMutation(companion, { ...install, navigationHints: true }, false, runtimeCommand, false);
    assert.equal(refresh.retainsNavigationShim, true);
    refresh.apply();
    const read = () => {
        const output = fs.readFileSync(settingsPath, "utf8");
        assert.match(output, /neighboring comment/);
        return JSON.parse(output.replace("/* neighboring comment */", ""));
    };
    const command = formatSessionHookCommand(runtimeCommand.command, shimPath);
    assert.deepEqual(read().hooks.PreToolUse, [
        before,
        { matcher: "Bash|Grep", hooks: [{ type: "command", command: command + " pre-tool-use", timeout: 2 }] },
        after,
    ]);
    assert.deepEqual(read().hooks.SessionStart, [{ hooks: [{ type: "command", command, timeout: 5 }] }]);

    const disable = prepareCompanionMutation(companion, { ...install, navigationHints: false }, false, runtimeCommand, false);
    assert.equal(disable.retainsNavigationShim, false);
    disable.apply();
    assert.deepEqual(read().hooks, { PreToolUse: [before, after] });
    assert.equal(fs.readFileSync(shimPath, "utf8"), "shared lifecycle shim\n");
});

test("prepareSkillInstall refuses a symlink at SKILL.md (P4-2)", (t) => {
    const outer = fs.mkdtempSync(path.join(os.tmpdir(), "satori-skill-symlink-"));
    t.after(() => fs.rmSync(outer, { recursive: true, force: true }));
    const skillDir = path.join(outer, "skills", "satori");
    fs.mkdirSync(skillDir, { recursive: true });
    const victimFile = path.join(outer, "victim-skill.md");
    fs.writeFileSync(victimFile, "<!-- satori-managed-skill -->\nprecious external file\n", "utf8");
    fs.symlinkSync(victimFile, path.join(skillDir, "SKILL.md"));

    assert.throws(
        () => {
            const mutation = prepareSkillInstall(skillDir, "<!-- satori-managed-skill -->\nnew content\n");
            mutation.apply();
        },
        /symbolic link|symlink/i,
    );
    assert.equal(fs.readFileSync(victimFile, "utf8"), "<!-- satori-managed-skill -->\nprecious external file\n");
});

test("prepareSessionHookInstall quotes POSIX shell metacharacters safely and uninstall removes it (P4-3)", {
    skip: process.platform === "win32",
}, (t) => {
    const outer = fs.mkdtempSync(path.join(os.tmpdir(), "satori-hook-quote-"));
    t.after(() => fs.rmSync(outer, { recursive: true, force: true }));
    const markerPath = path.join(outer, "shell-injection-ran.marker");
    // Path containing $(...), backticks, spaces, and a single quote.
    const trickyHome = path.join(outer, `user's $(touch ${markerPath}) home`);
    const binDir = path.join(trickyHome, ".satori", "bin");
    const settingsPath = path.join(trickyHome, ".claude", "settings.json");
    fs.mkdirSync(binDir, { recursive: true });
    const launcherPath = path.join(binDir, "satori-mcp.js");
    const runtimeCommand = { command: process.execPath, args: [launcherPath] };

    const installMutation = prepareSessionHookInstall(settingsPath, runtimeCommand);
    installMutation.apply();

    const settings = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as {
        hooks?: { SessionStart?: Array<{ hooks?: Array<{ command?: string }> }> };
    };
    const hookCommand = settings.hooks?.SessionStart?.[0]?.hooks?.[0]?.command;
    assert.equal(typeof hookCommand, "string");

    // Actually execute the generated hook command via /bin/sh -c to prove
    // $(touch ...) is NOT expanded by the shell.
    execFileSync("/bin/sh", ["-c", hookCommand!], {
        input: "{}",
        encoding: "utf8",
        stdio: ["pipe", "pipe", "pipe"],
    });
    assert.equal(
        fs.existsSync(markerPath),
        false,
        `Generated SessionStart hook command must not allow POSIX shell expansion: ${hookCommand}`,
    );

    // Uninstall must cleanly recognize and remove the single-quoted hook entry.
    const removalMutation = prepareSessionHookRemoval(settingsPath, runtimeCommand);
    assert.equal(removalMutation.changed, true);
    removalMutation.apply();
    const afterRemove = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as { hooks?: unknown };
    assert.equal(afterRemove.hooks, undefined);
});

test("prepareSessionHookInstall rejects newlines or NUL bytes in command/shim paths (P4-3)", (t) => {
    const outer = fs.mkdtempSync(path.join(os.tmpdir(), "satori-hook-ctrl-"));
    t.after(() => fs.rmSync(outer, { recursive: true, force: true }));
    const settingsPath = path.join(outer, "settings.json");

    assert.throws(
        () => prepareSessionHookInstall(settingsPath, {
            command: `${process.execPath}\nid`,
            args: [path.join(outer, "satori-mcp.js")],
        }),
        /newline|null|control/i,
    );
});

test("Claude navigation hints are opt-in, reuse the shim, and preserve other settings on removal", (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "satori-navigation-hook-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const settingsPath = path.join(root, "settings.json");
    const launcherPath = path.join(root, "satori-mcp.js");
    const runtimeDir = path.join(root, "runtime");
    const runtimeCommand = { command: process.execPath, args: [launcherPath] };
    fs.mkdirSync(runtimeDir);
    fs.writeFileSync(launcherPath, buildLauncherScript({
        command: process.execPath,
        args: [path.join(runtimeDir, "index.js")],
    }));
    fs.writeFileSync(path.join(runtimeDir, "session-hook.js"), [
        'exports.runSessionStartHook = ({ stdout }) => stdout.write("SessionStart");',
        'exports.runPreToolUseHook = ({ stdout }) => stdout.write("PreToolUse");',
    ].join("\n"));
    const userHook = {
        matcher: "Bash",
        hooks: [
            { type: "command", command: "my-other-hook" },
            { type: "command", command: `printf %s ${JSON.stringify(path.join(root, "satori-hook.js"))} pre-tool-use` },
        ],
    };
    const initial = {
        settingsExample: true,
        hooks: { PreToolUse: [userHook], PostToolUse: [userHook] },
    };
    fs.writeFileSync(settingsPath, JSON.stringify(initial, null, 2).replace(
        '"PreToolUse": [\n', '"PreToolUse": [\n      // Keep this comment\n',
    ));
    const readSettings = () => {
        const source = fs.readFileSync(settingsPath, "utf8");
        assert.match(source, /\/\/ Keep this comment/);
        return JSON.parse(source.replace("// Keep this comment", ""));
    };
    const companion = { kind: "session-hook", path: settingsPath } as const;
    const install = { kind: "install", client: "claude", dryRun: false, runtime: "offline" } as const;

    prepareCompanionMutation(companion, install, false, runtimeCommand).apply();
    assert.deepEqual(readSettings().hooks.PreToolUse, [userHook]);
    prepareCompanionMutation(companion, { ...install, navigationHints: true }, false, runtimeCommand).apply();
    const settings = readSettings();
    const managed = settings.hooks.PreToolUse[1];
    assert.equal(managed.matcher, "Bash|Grep");
    assert.equal(settings.hooks.PreToolUse.length, 2);
    assert.equal(managed.hooks[0].type, "command");
    const sessionCommand = settings.hooks.SessionStart[0].hooks[0].command;
    assert.equal(managed.hooks[0].command, `${sessionCommand} pre-tool-use`);
    if (process.platform !== "win32") {
        for (const [command, expected] of [[sessionCommand, "SessionStart"], [managed.hooks[0].command, "PreToolUse"]]) {
            assert.equal(execFileSync("/bin/sh", ["-c", command], { input: "{}", encoding: "utf8" }), expected);
        }
    }
    assert.equal(prepareCompanionMutation(companion, install, false, runtimeCommand).changed, false);
    assert.equal(
        prepareCompanionMutation(companion, { ...install, navigationHints: true }, false, runtimeCommand).changed,
        false,
    );
    prepareSessionHookRemoval(settingsPath, runtimeCommand).apply();
    assert.deepEqual(readSettings(), initial);
    assert.equal(fs.existsSync(path.join(root, "satori-hook.js")), false);
});
