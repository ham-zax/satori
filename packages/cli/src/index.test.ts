import { writeQueryAssetFixture } from "./test-fixtures/query-asset.js";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { CallToolResult, ListToolsResult } from "./client.js";
import type { DoctorResult, RuntimeVersionState } from "./doctor.js";
import { CliError } from "./errors.js";
import { isExecutedDirectlyForPaths, runCli } from "./index.js";
import { resolveManagedRuntimeDependencyClosure } from "./managed-runtime-closure.js";
import { installManagedRuntimeCandidate } from "./install-application.js";
import { CliUpgradeDelegationStartError } from "./upgrade.js";
import {
    writeLateOnAcquisitionFixture,
    writeLateOnModelDirectory,
} from "./test-fixtures/lateon-fixture.js";
import { loadAcquisitionAuthority } from "./lateon-model-store.js";

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI_PACKAGE_VERSION = (
    JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, "package.json"), "utf8")) as { version: string }
).version;
const MCP_PACKAGE_VERSION = (
    JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, "..", "mcp", "package.json"), "utf8")) as { version: string }
).version;
const CORE_PACKAGE_VERSION = (
    JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, "..", "core", "package.json"), "utf8")) as { version: string }
).version;
const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const [CLI_MAJOR, CLI_MINOR] = CLI_PACKAGE_VERSION.split(".").map((part) => Number.parseInt(part, 10));
const FUTURE_CLI_VERSION = `${CLI_MAJOR}.${CLI_MINOR + 1}.0`;
const SOURCE_SERVER_ENTRY = path.resolve(PACKAGE_ROOT, "..", "mcp", "src", "index.ts");
const RUN_LIVE_SERVER_SMOKE = process.env.SATORI_RUN_LIVE_SERVER_SMOKE === "1";
const BLOCK_NATIVE_VECTOR_FIXTURE = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "test-fixtures",
    "block-native-vector.cjs",
);

function captureIo() {
    let stdout = "";
    let stderr = "";
    return {
        writeStdout: (text: string) => {
            stdout += text;
        },
        writeStderr: (text: string) => {
            stderr += text;
        },
        read: () => ({ stdout, stderr }),
    };
}

interface MockCliSession {
    listTools(): Promise<ListToolsResult>;
    callTool(name: string, args: Record<string, unknown>): Promise<CallToolResult>;
    close(): Promise<void>;
}

function createMockSession(mode: "normal" | "envelope" | "timeout_error" | "manage_wait" | "manage_initial_error" | "manage_initial_blocked" | "manage_terminal_failed" = "normal"): MockCliSession {
    let statusPolls = 0;
    return {
        async listTools(): Promise<ListToolsResult> {
            return {
                tools: [
                    {
                        name: "manage_index",
                        description: "manage",
                        inputSchema: {
                            type: "object" as const,
                            properties: {
                                action: { type: "string", enum: ["create", "reindex", "status"] },
                                path: { type: "string" }
                            },
                            required: ["action", "path"]
                        }
                    },
                    {
                        name: "search_codebase",
                        description: "search",
                        inputSchema: {
                            type: "object" as const,
                            properties: {
                                path: { type: "string" },
                                query: { type: "string" },
                                debug: { type: "boolean" }
                            },
                            required: ["path", "query"]
                        }
                    }
                ]
            };
        },
        async callTool(name: string, args: Record<string, unknown>): Promise<CallToolResult> {
            if (mode === "timeout_error" && name === "search_codebase") {
                throw new CliError("E_CALL_TIMEOUT", "Timed out after 200ms while calling tools/call for 'search_codebase'.", 3);
            }
            if (mode === "envelope") {
                return {
                    isError: false,
                    content: [{ type: "text", text: JSON.stringify({ status: "not_ready", reason: "indexing" }) }]
                };
            }
            if (mode === "manage_wait" && name === "manage_index") {
                if (args.action === "create" || args.action === "reindex") {
                    return { isError: false, content: [{ type: "text", text: "started indexing" }] };
                }
                if (args.action === "status") {
                    statusPolls += 1;
                    if (statusPolls === 1) {
                        return { isError: false, content: [{ type: "text", text: "🔄 Codebase '/repo' is currently being indexed." }] };
                    }
                    if (statusPolls === 2) {
                        return {
                            isError: false,
                            content: [{
                                type: "text",
                                text: JSON.stringify({
                                    status: "not_ready",
                                    reason: "indexing",
                                    operation: { phase: "completed" },
                                }),
                            }],
                        };
                    }
                    return { isError: false, content: [{ type: "text", text: `✅ Codebase '/repo' is fully indexed and ready for search. polls=${statusPolls}` }] };
                }
            }
            if (mode === "manage_initial_error" && name === "manage_index" && (args.action === "create" || args.action === "reindex")) {
                return { isError: true, content: [{ type: "text", text: "create failed immediately" }] };
            }
            if (mode === "manage_initial_blocked" && name === "manage_index") {
                if (args.action === "create" || args.action === "reindex") {
                    return {
                        isError: false,
                        content: [{ type: "text", text: JSON.stringify({ status: "not_ready", reason: "indexing" }) }]
                    };
                }
                if (args.action === "status") {
                    return { isError: false, content: [{ type: "text", text: "POLLED_STATUS_SHOULD_NOT_HAPPEN" }] };
                }
            }
            if (mode === "manage_terminal_failed" && name === "manage_index") {
                if (args.action === "create" || args.action === "reindex") {
                    return {
                        isError: false,
                        content: [{
                            type: "text",
                            text: JSON.stringify({ status: "ok", operation: { phase: "accepted" } }),
                        }],
                    };
                }
                if (args.action === "status") {
                    return {
                        isError: false,
                        content: [{
                            type: "text",
                            text: JSON.stringify({ status: "ok", operation: { phase: "failed" } }),
                        }],
                    };
                }
            }
            return {
                isError: false,
                content: [{ type: "text", text: JSON.stringify({ status: "ok", tool: name, args }) }]
            };
        },
        async close() {
            return;
        }
    };
}

function fakeInstallRuntimeCommand(homeDir: string) {
    const packageRoot = path.join(homeDir, ".satori", "mcp-runtime", "fake", "node_modules", "@satori-code", "mcp");
    fs.mkdirSync(path.join(packageRoot, "dist"), { recursive: true });
    fs.writeFileSync(path.join(packageRoot, "package.json"), JSON.stringify({
        name: "@satori-code/mcp",
        version: "0.0.0-test",
        bin: { satori: "dist/index.js" },
    }), "utf8");
    fs.writeFileSync(path.join(packageRoot, "dist", "index.js"), "", "utf8");
    writeLateOnAcquisitionFixture(packageRoot);
    return {
        command: process.execPath,
        args: [path.join(packageRoot, "dist", "index.js")],
    };
}

const FAKE_MANAGED_RUNTIME_SPECIFIER = "@satori-code/mcp@4.4.1";

function writeFakeManagedRuntimePackage(runtimeRoot: string): void {
    const packageRoot = path.join(runtimeRoot, "node_modules", "@satori-code", "mcp");
    fs.mkdirSync(path.join(packageRoot, "dist"), { recursive: true });
    fs.writeFileSync(path.join(packageRoot, "package.json"), JSON.stringify({
        name: "@satori-code/mcp",
        version: FAKE_MANAGED_RUNTIME_SPECIFIER.slice(FAKE_MANAGED_RUNTIME_SPECIFIER.lastIndexOf("@") + 1),
        bin: { satori: "dist/index.js" },
    }), "utf8");
    fs.writeFileSync(path.join(packageRoot, "dist", "index.js"), "", "utf8");
    writeQueryAssetFixture(runtimeRoot);
    for (const dep of resolveManagedRuntimeDependencyClosure({ vectorStore: "Native" }).expectedDependencies) {
        const depPkgPath = path.join(runtimeRoot, "node_modules", ...dep.name.split("/"), "package.json");
        fs.mkdirSync(path.dirname(depPkgPath), { recursive: true });
        fs.writeFileSync(depPkgPath, JSON.stringify({ name: dep.name, version: dep.version }), "utf8");
        fs.writeFileSync(path.join(path.dirname(depPkgPath), "index.js"), "");
    }
}

function fakeManagedRuntimeInstaller(onNpmInstall?: () => void) {
    return ((command: string, args: string[]) => {
        assert.equal(command, "npm");
        onNpmInstall?.();
        const prefixIndex = args.indexOf("--prefix");
        assert.notEqual(prefixIndex, -1);
        writeFakeManagedRuntimePackage(args[prefixIndex + 1]!);
        return "";
    }) as never;
}

function prepareReusableManagedRuntime(homeDir: string): void {
    installManagedRuntimeCandidate(
        homeDir,
        FAKE_MANAGED_RUNTIME_SPECIFIER,
        fakeManagedRuntimeInstaller(),
        undefined,
        { vectorStore: "Native" },
    );
}

test("runCli defaults to human help and preserves structured help on request", async () => {
    const io = captureIo();
    const exitCode = await runCli([], {
        writeStdout: io.writeStdout,
        writeStderr: io.writeStderr,
        diagnosticsPath: null,
    });

    assert.equal(exitCode, 0);
    assert.match(io.read().stdout, /^Satori\n[\s\S]*Get started \(no global install required\):\n {2}npx -y @satori-code\/cli@latest install/m);
    assert.doesNotMatch(io.read().stdout, /--install-guidance-hook/);
    assert.match(io.read().stdout, /Satori indexes automatically/);
    assert.match(io.read().stdout, /install --index/);
    assert.match(io.read().stdout, /<toolName>\s+Call an MCP tool directly/);
    assert.match(io.read().stdout, /reranker disable/);
    assert.match(io.read().stdout, /npm install -g @satori-code\/cli@latest/);
    assert.match(io.read().stdout, /-v, --version\s+Show installed CLI, MCP, and Core versions/);
    assert.match(io.read().stdout, /terminate\s+Stop all running Satori MCP servers/);
    assert.match(io.read().stdout, /reranker use/);
    assert.match(io.read().stdout, /--no-verify/);
    assert.match(io.read().stdout, /index list\s+Show visible indexes/);
    assert.match(io.read().stdout, /satori help <command>/);
    assert.doesNotMatch(io.read().stdout, /legacy/i);
    assert.equal(io.read().stderr, "");

    const jsonIo = captureIo();
    const jsonExitCode = await runCli(["--format", "json", "--help"], {
        writeStdout: jsonIo.writeStdout,
        writeStderr: jsonIo.writeStderr,
        diagnosticsPath: null,
    });
    assert.equal(jsonExitCode, 0);
    const help = JSON.parse(jsonIo.read().stdout);
    assert.equal(help.usage, "satori <command>");
    assert.ok(help.commands.includes("version (-v, --version)"));
    assert.ok(help.commands.includes("terminate"));
    assert.ok(help.commands.includes("status [--json]"));
    assert.ok(help.commands.includes("storage"));
    assert.ok(help.commands.includes("index rebuild [path]"));
    assert.ok(help.commands.some((command: string) => command.includes("reranker use") && command.includes("--no-verify")));
    const installHelp = help.commands.find((command: string) => command.startsWith("install "));
    assert.ok(installHelp);
    assert.match(installHelp, /\|pi\]/);
    assert.match(installHelp, /--no-instructions.*--no-hooks/);
    assert.match(installHelp, /cursor\|vscode\|windsurf\|agy/);
    assert.match(installHelp, /\[--no-skill\] \[--index\|--no-index\]/);
    assert.match(installHelp, /Codex, Claude Code, OpenCode, Cursor, VS Code, and Windsurf/);
    const uninstallHelp = help.commands.find((command: string) => command.startsWith("uninstall "));
    assert.ok(uninstallHelp);
    assert.match(uninstallHelp, /\|pi\]/);
    assert.match(uninstallHelp, /cursor\|vscode\|windsurf\|agy/);
    assert.ok(help.globalFlags.includes("-v, --version"));
    assert.equal("legacyAlias" in help, false);
});

test("runCli terminate does not start an MCP session and supports text and JSON output", async () => {
    const result = {
        action: "terminate" as const,
        status: "terminated" as const,
        stateRoot: "/tmp/satori-state",
        terminated: [{ pid: 41001, sources: ["runtime-owner" as const] }],
        staleRecordCount: 0,
        unverifiedRecordCount: 0,
    };
    const textIo = captureIo();
    const textExitCode = await runCli(["terminate"], {
        writeStdout: textIo.writeStdout,
        writeStderr: textIo.writeStderr,
        diagnosticsPath: null,
        terminateRunner: async () => result,
        connectSession: async () => {
            assert.fail("terminate must not start an MCP session");
        },
    });
    assert.equal(textExitCode, 0);
    assert.match(textIo.read().stdout, /^Satori servers terminated/);
    assert.equal(textIo.read().stderr, "");

    const jsonIo = captureIo();
    const jsonExitCode = await runCli(["--format", "json", "terminate"], {
        writeStdout: jsonIo.writeStdout,
        writeStderr: jsonIo.writeStderr,
        diagnosticsPath: null,
        terminateRunner: async () => result,
    });
    assert.equal(jsonExitCode, 0);
    assert.deepEqual(JSON.parse(jsonIo.read().stdout), result);
});

test("runCli terminate preserves a structured error receipt", async () => {
    const io = captureIo();
    const exitCode = await runCli(["--format", "json", "terminate"], {
        writeStdout: io.writeStdout,
        writeStderr: io.writeStderr,
        diagnosticsPath: null,
        terminateRunner: async () => {
            throw new CliError(
                "E_TERMINATION_TIMEOUT",
                "Timed out waiting for Satori server process 41001 to stop.",
                1,
            );
        },
    });

    assert.equal(exitCode, 1);
    assert.deepEqual(JSON.parse(io.read().stdout), {
        action: "terminate",
        status: "error",
        error: {
            token: "E_TERMINATION_TIMEOUT",
            message: "Timed out waiting for Satori server process 41001 to stop.",
        },
    });
    assert.match(io.read().stderr, /^E_TERMINATION_TIMEOUT /);
});

test("runCli version shortcuts report the installed CLI, MCP, and Core set", async () => {
    const versions = [
        { name: "@satori-code/cli", version: CLI_PACKAGE_VERSION, source: "test" },
        { name: "@satori-code/mcp", version: MCP_PACKAGE_VERSION, source: "test" },
        { name: "@satori-code/core", version: CORE_PACKAGE_VERSION, source: "test" },
    ];
    const noLauncherState = (): RuntimeVersionState => ({
        cliVersion: CLI_PACKAGE_VERSION,
        releaseMcpVersion: MCP_PACKAGE_VERSION,
        releaseCoreVersion: CORE_PACKAGE_VERSION,
        activeManagedMcpVersion: null,
        activeManagedCoreVersion: null,
        activeLauncherPath: null,
        managedLauncherStatus: "missing",
    });
    const textIo = captureIo();
    const textExitCode = await runCli(["-v"], {
        writeStdout: textIo.writeStdout,
        writeStderr: textIo.writeStderr,
        diagnosticsPath: null,
        versionResolver: () => versions,
        runtimeStateResolver: noLauncherState,
    });

    assert.equal(textExitCode, 0);
    assert.equal(
        textIo.read().stdout,
        `Satori\n\nCLI: ${CLI_PACKAGE_VERSION}\nCLI release target: MCP ${MCP_PACKAGE_VERSION} · Core ${CORE_PACKAGE_VERSION}\nManaged launcher: not installed\n`,
    );
    assert.equal(textIo.read().stderr, "");

    const jsonIo = captureIo();
    const jsonExitCode = await runCli(["--format", "json", "--version"], {
        writeStdout: jsonIo.writeStdout,
        writeStderr: jsonIo.writeStderr,
        diagnosticsPath: null,
        versionResolver: () => versions,
        runtimeStateResolver: noLauncherState,
    });

    assert.equal(jsonExitCode, 0);
    assert.deepEqual(JSON.parse(jsonIo.read().stdout), {
        name: "@satori-code/cli",
        cli: "satori",
        version: CLI_PACKAGE_VERSION,
        cliVersion: CLI_PACKAGE_VERSION,
        mcpVersion: MCP_PACKAGE_VERSION,
        coreVersion: CORE_PACKAGE_VERSION,
        releaseMcpVersion: MCP_PACKAGE_VERSION,
        releaseCoreVersion: CORE_PACKAGE_VERSION,
        activeManagedMcpVersion: null,
        activeManagedCoreVersion: null,
        activeLauncherPath: null,
        managedLauncherStatus: "missing",
    });
});
test("runCli version distinguishes the bundled release from the active managed runtime", async () => {
    const versions = [
        { name: "@satori-code/cli", version: CLI_PACKAGE_VERSION, source: "test" },
        { name: "@satori-code/mcp", version: MCP_PACKAGE_VERSION, source: "test" },
        { name: "@satori-code/core", version: CORE_PACKAGE_VERSION, source: "test" },
    ];
    const io = captureIo();
    const exitCode = await runCli(["-v"], {
        writeStdout: io.writeStdout,
        writeStderr: io.writeStderr,
        diagnosticsPath: null,
        versionResolver: () => versions,
        runtimeStateResolver: () => ({
            cliVersion: CLI_PACKAGE_VERSION,
            releaseMcpVersion: MCP_PACKAGE_VERSION,
            releaseCoreVersion: CORE_PACKAGE_VERSION,
            activeManagedMcpVersion: "6.7.0",
            activeManagedCoreVersion: "3.5.0",
            activeLauncherPath: "/home/test/.satori/bin/satori-mcp.js",
            managedLauncherStatus: "active",
        }),
    });
    assert.equal(exitCode, 0);
    assert.equal(
        io.read().stdout,
        `Satori\n\nCLI: ${CLI_PACKAGE_VERSION}\nCLI release target: MCP ${MCP_PACKAGE_VERSION} · Core ${CORE_PACKAGE_VERSION}\nActive managed runtime: MCP 6.7.0 · Core 3.5.0\nManaged launcher: /home/test/.satori/bin/satori-mcp.js\n\nCLI release target and active managed runtime differ.\n`,
    );
});

test("runCli version omits the bundle line when bundled and active runtimes match", async () => {
    const versions = [
        { name: "@satori-code/cli", version: CLI_PACKAGE_VERSION, source: "test" },
        { name: "@satori-code/mcp", version: MCP_PACKAGE_VERSION, source: "test" },
        { name: "@satori-code/core", version: CORE_PACKAGE_VERSION, source: "test" },
    ];
    const io = captureIo();
    const exitCode = await runCli(["-v"], {
        writeStdout: io.writeStdout,
        writeStderr: io.writeStderr,
        diagnosticsPath: null,
        versionResolver: () => versions,
        runtimeStateResolver: () => ({
            cliVersion: CLI_PACKAGE_VERSION,
            releaseMcpVersion: MCP_PACKAGE_VERSION,
            releaseCoreVersion: CORE_PACKAGE_VERSION,
            activeManagedMcpVersion: MCP_PACKAGE_VERSION,
            activeManagedCoreVersion: CORE_PACKAGE_VERSION,
            activeLauncherPath: "/home/test/.satori/bin/satori-mcp.js",
            managedLauncherStatus: "active",
        }),
    });
    assert.equal(exitCode, 0);
    assert.equal(
        io.read().stdout,
        `Satori\n\nCLI: ${CLI_PACKAGE_VERSION}\nActive managed runtime: MCP ${MCP_PACKAGE_VERSION} · Core ${CORE_PACKAGE_VERSION}\nManaged launcher: /home/test/.satori/bin/satori-mcp.js\n`,
    );
});

test("runCli version shows both runtimes when only Core differs", async () => {
    const versions = [
        { name: "@satori-code/cli", version: CLI_PACKAGE_VERSION, source: "test" },
        { name: "@satori-code/mcp", version: MCP_PACKAGE_VERSION, source: "test" },
        { name: "@satori-code/core", version: CORE_PACKAGE_VERSION, source: "test" },
    ];
    const io = captureIo();
    const exitCode = await runCli(["-v"], {
        writeStdout: io.writeStdout,
        writeStderr: io.writeStderr,
        diagnosticsPath: null,
        versionResolver: () => versions,
        runtimeStateResolver: () => ({
            cliVersion: CLI_PACKAGE_VERSION,
            releaseMcpVersion: MCP_PACKAGE_VERSION,
            releaseCoreVersion: CORE_PACKAGE_VERSION,
            activeManagedMcpVersion: MCP_PACKAGE_VERSION,
            activeManagedCoreVersion: "3.5.0",
            activeLauncherPath: "/home/test/.satori/bin/satori-mcp.js",
            managedLauncherStatus: "active",
        }),
    });
    assert.equal(exitCode, 0);
    const stdout = io.read().stdout;
    assert.match(stdout, new RegExp(`CLI release target: MCP ${escapeRegExp(MCP_PACKAGE_VERSION)} · Core ${escapeRegExp(CORE_PACKAGE_VERSION)}`));
    assert.match(stdout, new RegExp(`Active managed runtime: MCP ${escapeRegExp(MCP_PACKAGE_VERSION)} · Core ${escapeRegExp("3.5.0")}`));
    assert.match(stdout, /CLI release target and active managed runtime differ\./);
});

test("runCli version JSON never combines active MCP with bundled Core", async () => {
    const versions = [
        { name: "@satori-code/cli", version: CLI_PACKAGE_VERSION, source: "test" },
        { name: "@satori-code/mcp", version: MCP_PACKAGE_VERSION, source: "test" },
        { name: "@satori-code/core", version: CORE_PACKAGE_VERSION, source: "test" },
    ];
    const io = captureIo();
    const exitCode = await runCli(["--format", "json", "--version"], {
        writeStdout: io.writeStdout,
        writeStderr: io.writeStderr,
        diagnosticsPath: null,
        versionResolver: () => versions,
        runtimeStateResolver: () => ({
            cliVersion: CLI_PACKAGE_VERSION,
            releaseMcpVersion: MCP_PACKAGE_VERSION,
            releaseCoreVersion: CORE_PACKAGE_VERSION,
            activeManagedMcpVersion: "6.8.1",
            activeManagedCoreVersion: null,
            activeLauncherPath: "/home/test/.satori/bin/satori-mcp.js",
            managedLauncherStatus: "active",
        }),
    });
    assert.equal(exitCode, 0);
    const parsed = JSON.parse(io.read().stdout);
    assert.equal(parsed.mcpVersion, "6.8.1");
    assert.equal(parsed.coreVersion, null);
    assert.equal(parsed.releaseCoreVersion, CORE_PACKAGE_VERSION);
});

test("runCli version reports a malformed launcher without claiming an active runtime", async () => {
    const versions = [
        { name: "@satori-code/cli", version: CLI_PACKAGE_VERSION, source: "test" },
        { name: "@satori-code/mcp", version: MCP_PACKAGE_VERSION, source: "test" },
        { name: "@satori-code/core", version: CORE_PACKAGE_VERSION, source: "test" },
    ];
    const io = captureIo();
    const exitCode = await runCli(["-v"], {
        writeStdout: io.writeStdout,
        writeStderr: io.writeStderr,
        diagnosticsPath: null,
        versionResolver: () => versions,
        runtimeStateResolver: () => ({
            cliVersion: CLI_PACKAGE_VERSION,
            releaseMcpVersion: MCP_PACKAGE_VERSION,
            releaseCoreVersion: CORE_PACKAGE_VERSION,
            activeManagedMcpVersion: null,
            activeManagedCoreVersion: null,
            activeLauncherPath: "/home/test/.satori/bin/satori-mcp.js",
            managedLauncherStatus: "malformed",
        }),
    });
    assert.equal(exitCode, 0);
    const stdout = io.read().stdout;
    assert.equal(stdout.includes("Active managed runtime"), false);
    assert.equal(stdout.includes("A newer candidate"), false);
    assert.match(stdout, /Managed launcher: \/home\/test\/\.satori\/bin\/satori-mcp\.js/);
});

test("runCli tools list succeeds and emits JSON to stdout", async () => {
    const io = captureIo();

    const exitCode = await runCli(["tools", "list"], {
        writeStdout: io.writeStdout,
        writeStderr: io.writeStderr,
        serverCommand: process.execPath,
        connectSession: async () => createMockSession("normal"),
        startupTimeoutMs: 10000,
        callTimeoutMs: 10000,
    });

    const { stdout } = io.read();
    assert.equal(exitCode, 0);
    const parsed = JSON.parse(stdout);
    const toolNames = parsed.tools.map((tool: { name: string }) => tool.name);
    assert.equal(toolNames.includes("manage_index"), true);
    assert.equal(toolNames.includes("search_codebase"), true);
});

test("runCli tool commands use the installed managed launcher by default", async () => {
    const homeDir = fs.mkdtempSync(path.join(PACKAGE_ROOT, ".tmp-managed-cli-home-"));
    const managedLauncherPath = path.join(homeDir, ".satori", "bin", "satori-mcp.js");
    const io = captureIo();
    let observedCommand: string | undefined;
    let observedArgs: string[] | undefined;

    try {
        fs.mkdirSync(path.dirname(managedLauncherPath), { recursive: true });
        fs.writeFileSync(managedLauncherPath, "// fixture managed launcher\n");

        const exitCode = await runCli(["tools", "list"], {
            writeStdout: io.writeStdout,
            writeStderr: io.writeStderr,
            env: { ...process.env, HOME: homeDir },
            connectSession: async (options) => {
                observedCommand = options.command;
                observedArgs = options.args;
                return createMockSession("normal");
            },
            startupTimeoutMs: 10000,
            callTimeoutMs: 10000,
        });

        assert.equal(exitCode, 0);
        assert.equal(observedCommand, process.execPath);
        assert.deepEqual(observedArgs, [managedLauncherPath]);
    } finally {
        fs.rmSync(homeDir, { recursive: true, force: true });
    }
});

test("runCli fails with deterministic protocol error when session connection fails", async () => {
    const io = captureIo();

    const exitCode = await runCli(["tools", "list"], {
        writeStdout: io.writeStdout,
        writeStderr: io.writeStderr,
        serverCommand: process.execPath,
        connectSession: async () => {
            throw new Error("Connection closed");
        },
        startupTimeoutMs: 10000,
        callTimeoutMs: 10000,
    });

    const { stdout, stderr } = io.read();
    assert.equal(exitCode, 3);
    assert.equal(stderr.includes("E_PROTOCOL_FAILURE"), true);
    assert.equal(stdout.trim().length, 0);
});

test("runCli treats structured non-ok envelope as tool error even when isError=false", async () => {
    const io = captureIo();

    const exitCode = await runCli(["search_codebase", "--path", "/repo", "--query", "auth"], {
        writeStdout: io.writeStdout,
        writeStderr: io.writeStderr,
        serverCommand: process.execPath,
        connectSession: async () => createMockSession("envelope"),
        startupTimeoutMs: 10000,
        callTimeoutMs: 10000,
    });

    const { stdout, stderr } = io.read();
    assert.equal(exitCode, 1);
    assert.equal(stderr.includes("E_TOOL_ERROR"), true);
    assert.equal(stderr.includes("status=not_ready"), true);
    assert.equal(stderr.includes("reason=indexing"), true);
    const wrapped = JSON.parse(stdout);
    const compactEnvelope = wrapped.content[0].text;
    assert.equal(compactEnvelope, "{\"status\":\"not_ready\",\"reason\":\"indexing\"}");
    assert.doesNotMatch(compactEnvelope, /\n\s+"/);
});

test("runCli install reports progress and the first repository action", async () => {
    const homeDir = fs.mkdtempSync(path.join(PACKAGE_ROOT, ".tmp-install-home-"));
    const io = captureIo();

    try {
        const lateOnModelPath = path.join(homeDir, "LateOn-Code-edge@fixture");
        writeLateOnModelDirectory(lateOnModelPath);
        const exitCode = await runCli(["install", "--client", "codex"], {
            writeStdout: io.writeStdout,
            writeStderr: io.writeStderr,
            env: { ...process.env, HOME: homeDir, SATORI_LATEON_MODEL_PATH: lateOnModelPath },
            installabilityVerifier: () => "@satori-code/mcp@4.4.1",
            installPreflightRunner: async () => ({
                runtimeEnvironment: Object.freeze({
                    SATORI_RUNTIME_PROFILE: "offline",
                    VECTOR_STORE_PROVIDER: "Native",
                    EMBEDDING_PROVIDER: "Potion",
                    SATORI_RERANKER_PROVIDER: "lateon",
                    SATORI_LATEON_MODEL_PATH: lateOnModelPath,
                }),
            }),
            installRuntimeCommand: fakeInstallRuntimeCommand(homeDir),
            installPotionModelPath: "/tmp/satori-test-potion-model",
            installCbmExtendedPath: "/tmp/satori-test-cbm-extended",
            installLateOnAuthorityLoader: loadAcquisitionAuthority,
            installPostflightRunner: async ({ homeDir: verifiedHome, writeStderr }) => {
                assert.equal(verifiedHome, homeDir);
                writeStderr("[MCP] noisy startup detail\n");
                return {
                    status: "ok",
                    checks: [{ name: "launcher", status: "ok", message: "verified" }],
                };
            },
            serverCommand: process.execPath,
            serverArgs: ["/path/that/does/not/exist.mjs"],
            startupTimeoutMs: 100,
            callTimeoutMs: 100,
        });

        const { stdout, stderr } = io.read();
        assert.equal(exitCode, 0);
        assert.match(stdout, /^Satori installed/m);
        assert.match(stdout, /Runtime: Offline · Potion · Native/);
        assert.match(stdout, /Reranker: LateOn · LateOn-Code-edge/);
        assert.match(stdout, /Client: Codex/);
        assert.match(stdout, /Verification: passed \(1 check\)/);
        assert.match(stdout, /Restart Codex to load Satori/);
        assert.match(stdout, /Git workspaces are indexed automatically in the background when your agent starts\./);
        assert.match(stdout, /Update later with `npx -y @satori-code\/cli@latest upgrade`/);
        assert.equal(stderr, "Configuring your coding agents...\nVerifying Satori launcher and client configuration...\n");
        assert.doesNotMatch(stdout, /noisy startup detail|runtimeEnvironment|configPath/);
        assert.equal(fs.existsSync(path.join(homeDir, ".codex", "config.toml")), true);
    } finally {
        fs.rmSync(homeDir, { recursive: true, force: true });
    }
});

test("managed runtime install reports npm and prune progress before each step", () => {
    const homeDir = fs.mkdtempSync(path.join(PACKAGE_ROOT, ".tmp-runtime-step-home-"));
    const events: string[] = [];

    try {
        const candidate = installManagedRuntimeCandidate(
            homeDir,
            FAKE_MANAGED_RUNTIME_SPECIFIER,
            fakeManagedRuntimeInstaller(() => events.push("ran:npm")),
            undefined,
            { vectorStore: "Native" },
            (step) => events.push(`step:${step}`),
        );

        assert.equal(candidate.newlyInstalled, true);
        assert.deepEqual(events, ["step:npm-install", "ran:npm", "step:prune"]);
    } finally {
        fs.rmSync(homeDir, { recursive: true, force: true });
    }
});

test("runCli install prints the first-install runtime estimate and prune progress", async () => {
    const homeDir = fs.mkdtempSync(path.join(PACKAGE_ROOT, ".tmp-install-estimate-home-"));
    const io = captureIo();

    try {
        prepareReusableManagedRuntime(homeDir);
        const exitCode = await runCli([
            "install",
            "--client", "codex",
            "--runtime", "offline",
            "--reranker", "none",
        ], {
            writeStdout: io.writeStdout,
            writeStderr: io.writeStderr,
            env: { ...process.env, HOME: homeDir },
            installabilityVerifier: () => FAKE_MANAGED_RUNTIME_SPECIFIER,
            installPreflightRunner: async () => ({
                runtimeEnvironment: Object.freeze({
                    SATORI_RUNTIME_PROFILE: "offline",
                    VECTOR_STORE_PROVIDER: "Native",
                    EMBEDDING_PROVIDER: "Potion",
                    SATORI_RERANKER_PROVIDER: "none",
                }),
            }),
            installPreflightDependencies: { probeCandidateRuntime: async () => {} },
            installPotionModelPath: "/tmp/satori-test-potion-model",
            installCbmExtendedPath: "/tmp/satori-test-cbm-extended",
            installPostflightRunner: async () => ({
                status: "ok",
                checks: [{ name: "launcher", status: "ok", message: "verified" }],
            }),
        });

        const { stderr } = io.read();
        assert.equal(exitCode, 0);
        assert.match(stderr, /Installing the Satori runtime \(about 1-3 minutes on first install on slower hosts\)\.\.\./);
        assert.match(stderr, /Pruning unused runtime files\.\.\./);
        assert.doesNotMatch(stderr, /about 30 seconds/);
    } finally {
        fs.rmSync(homeDir, { recursive: true, force: true });
    }
});

test("runCli LateOn retry preserves explicit offline install selections", async () => {
    const homeDir = fs.mkdtempSync(path.join(PACKAGE_ROOT, ".tmp-install-retry-home-"));
    const io = captureIo();

    try {
        const exitCode = await runCli([
            "install",
            "--runtime", "offline",
            "--reranker", "lateon",
            "--client", "codex",
            "--profile", "minimal",
        ], {
            writeStdout: io.writeStdout,
            writeStderr: io.writeStderr,
            env: { HOME: homeDir },
            installabilityVerifier: () => "@satori-code/mcp@4.4.1",
            installRuntimeCommand: fakeInstallRuntimeCommand(homeDir),
            installPotionModelPath: "/tmp/satori-test-potion-model",
            installCbmExtendedPath: "/tmp/satori-test-cbm-extended",
            installLateOnAuthorityLoader: () => {
                throw new Error("acquisition unavailable");
            },
        });

        assert.equal(exitCode, 1);
        assert.match(io.read().stderr, /LateOn D24 model preflight failed: acquisition unavailable/);
        assert.match(
            io.read().stderr,
            /Retry: npx -y @satori-code\/cli@latest install --runtime offline --reranker lateon --client codex --profile minimal$/m,
        );
    } finally {
        fs.rmSync(homeDir, { recursive: true, force: true });
    }
});

test("runCli rejects an empty automatic client selection before package verification", async () => {
    const homeDir = fs.mkdtempSync(path.join(PACKAGE_ROOT, ".tmp-empty-auto-install-home-"));
    const io = captureIo();
    let installabilityCalls = 0;
    let preflightCalls = 0;

    try {
        const exitCode = await runCli(["install"], {
            writeStdout: io.writeStdout,
            writeStderr: io.writeStderr,
            env: { HOME: homeDir, PATH: "" },
            installabilityVerifier: () => {
                installabilityCalls += 1;
                return "@satori-code/mcp@4.4.1";
            },
            installPreflightRunner: async () => {
                preflightCalls += 1;
                throw new Error("preflight must not run");
            },
        });

        assert.equal(exitCode, 2);
        assert.equal(installabilityCalls, 0);
        assert.equal(preflightCalls, 0);
        assert.equal(fs.existsSync(path.join(homeDir, ".satori")), false);
        assert.match(io.read().stderr, /E_NO_CLIENTS_DETECTED/);
        assert.match(io.read().stderr, /npx -y @satori-code\/cli@latest install --client all/);
    } finally {
        fs.rmSync(homeDir, { recursive: true, force: true });
    }
});

test("runCli upgrade updates the global CLI before delegating runtime activation", async () => {
    const io = captureIo();
    let runtimeUpgradeCalls = 0;
    let delegated = false;
    const exitCode = await runCli(["upgrade"], {
        writeStdout: io.writeStdout,
        writeStderr: io.writeStderr,
        diagnosticsPath: null,
        env: { HOME: "/home/test" },
        invokedScriptPath: "/global/bin/satori",
        upgradeTargetResolver: () => ({
            cliPackageSpecifier: "@satori-code/cli@99.0.0",
            cliVersion: "99.0.0",
            mcpPackageSpecifier: "@satori-code/mcp@99.0.0",
            mcpVersion: "99.0.0",
            coreVersion: "99.0.0",
        }),
        globalCliUpgradeRunner: (input) => {
            delegated = true;
            assert.equal(input.currentCliVersion, CLI_PACKAGE_VERSION);
            assert.equal(input.invokedScriptPath, "/global/bin/satori");
            assert.deepEqual(input.delegatedArgs, ["upgrade"]);
            return 0;
        },
        managedRuntimeUpgradeRunner: async () => {
            runtimeUpgradeCalls += 1;
            throw new Error("old CLI must not activate a newer runtime");
        },
    });

    assert.equal(exitCode, 0);
    assert.equal(delegated, true);
    assert.equal(runtimeUpgradeCalls, 0);
    assert.deepEqual(io.read(), {
        stdout: "",
        stderr: [
            "Checking latest Satori release...",
            `Updating CLI ${CLI_PACKAGE_VERSION} → 99.0.0...`,
            "",
        ].join("\n"),
    });
});

test("runCli upgrade reports the complete CLI, MCP, and Core result", async () => {
    const io = captureIo();
    const exitCode = await runCli(["upgrade"], {
        writeStdout: io.writeStdout,
        writeStderr: io.writeStderr,
        diagnosticsPath: null,
        env: {
            HOME: "/home/test",
            SATORI_UPGRADE_DELEGATED_TARGET: CLI_PACKAGE_VERSION,
            SATORI_UPGRADE_FROM_CLI_VERSION: "1.2.0",
        },
        upgradeTargetResolver: () => ({
            cliPackageSpecifier: `@satori-code/cli@${CLI_PACKAGE_VERSION}`,
            cliVersion: CLI_PACKAGE_VERSION,
            mcpPackageSpecifier: "@satori-code/mcp@6.2.0",
            mcpVersion: "6.2.0",
            coreVersion: "3.1.0",
        }),
        managedRuntimeUpgradeRunner: async (_target, options) => {
            options.onUpgradeProgress?.("installing");
            options.onUpgradeProgress?.("verifying");
            options.onUpgradeProgress?.("activating");
            return {
                action: "upgrade",
                status: "upgraded",
                fromMcpVersion: "6.1.0",
                toMcpVersion: "6.2.0",
                fromCoreVersion: "3.0.0",
                toCoreVersion: "3.1.0",
                packageSpecifier: "@satori-code/mcp@6.2.0",
                configuredClients: ["codex"],
                restartRequired: true,
            };
        },
    });

    assert.equal(exitCode, 0);
    const output = io.read();
    assert.match(output.stdout, /^Satori upgraded/m);
    assert.match(output.stdout, new RegExp(`CLI: 1\\.2\\.0 → ${CLI_PACKAGE_VERSION.replace(/\./g, "\\.")}`));
    assert.match(output.stdout, /MCP runtime: 6\.1\.0 → 6\.2\.0/);
    assert.match(output.stdout, /Core: 3\.0\.0 → 3\.1\.0/);
    assert.match(output.stdout, /Restart Codex/);
    assert.equal(output.stderr, [
        "Checking latest Satori release...",
        "Installing MCP 6.2.0 and Core 3.1.0...",
        "Verifying candidate runtime...",
        "Activating verified runtime...",
        "",
    ].join("\n"));
});

test("runCli reports a completed CLI update separately when runtime activation fails", async () => {
    const io = captureIo();
    const exitCode = await runCli(["--format", "json", "upgrade"], {
        writeStdout: io.writeStdout,
        writeStderr: io.writeStderr,
        diagnosticsPath: null,
        env: {
            HOME: "/home/test",
            SATORI_UPGRADE_DELEGATED_TARGET: CLI_PACKAGE_VERSION,
            SATORI_UPGRADE_FROM_CLI_VERSION: "1.2.0",
        },
        upgradeTargetResolver: () => ({
            cliPackageSpecifier: `@satori-code/cli@${CLI_PACKAGE_VERSION}`,
            cliVersion: CLI_PACKAGE_VERSION,
            mcpPackageSpecifier: "@satori-code/mcp@6.2.0",
            mcpVersion: "6.2.0",
            coreVersion: "3.1.0",
        }),
        managedRuntimeUpgradeRunner: async () => {
            throw new CliError("E_INSTALL_PREFLIGHT", "candidate runtime rejected", 1);
        },
    });

    assert.equal(exitCode, 1);
    const output = io.read();
    const receipt = JSON.parse(output.stdout);
    assert.equal(receipt.action, "upgrade");
    assert.equal(receipt.status, "error");
    assert.equal(receipt.cliUpgrade, "completed");
    assert.equal(receipt.runtimeUpgrade, "failed");
    assert.equal(receipt.launcherChanged, false);
    assert.equal(receipt.fromCliVersion, "1.2.0");
    assert.equal(receipt.toCliVersion, CLI_PACKAGE_VERSION);
    assert.equal(receipt.error.token, "E_INSTALL_PREFLIGHT");
    assert.doesNotMatch(output.stderr, /Checking latest|Installing MCP|Verifying candidate|Activating verified/);
    assert.match(output.stderr, /CLI .* is installed.*managed launcher remains unchanged/s);
});

test("runCli reports the installed CLI version when delegated upgrade cannot start", async () => {
    const io = captureIo();
    const exitCode = await runCli(["--format", "json", "upgrade"], {
        writeStdout: io.writeStdout,
        writeStderr: io.writeStderr,
        diagnosticsPath: null,
        env: { HOME: "/home/test" },
        upgradeTargetResolver: () => ({
            cliPackageSpecifier: `@satori-code/cli@${FUTURE_CLI_VERSION}`,
            cliVersion: FUTURE_CLI_VERSION,
            mcpPackageSpecifier: "@satori-code/mcp@6.3.0",
            mcpVersion: "6.3.0",
            coreVersion: "3.2.0",
        }),
        globalCliUpgradeRunner: () => {
            throw new CliUpgradeDelegationStartError(
                CLI_PACKAGE_VERSION,
                FUTURE_CLI_VERSION,
                `Global CLI updated to ${FUTURE_CLI_VERSION}, but the upgraded command could not start: EAGAIN`,
            );
        },
    });

    assert.equal(exitCode, 1);
    const output = io.read();
    const receipt = JSON.parse(output.stdout);
    assert.equal(receipt.action, "upgrade");
    assert.equal(receipt.status, "error");
    assert.equal(receipt.cliUpgrade, "completed");
    assert.equal(receipt.runtimeUpgrade, "failed");
    assert.equal(receipt.launcherChanged, false);
    assert.equal(receipt.fromCliVersion, CLI_PACKAGE_VERSION);
    assert.equal(receipt.toCliVersion, FUTURE_CLI_VERSION);
    assert.equal(receipt.error.token, "E_UPGRADE");
    const futureVersionPattern = FUTURE_CLI_VERSION.replace(/\./g, "\\.");
    assert.match(receipt.error.message, new RegExp(`CLI updated to ${futureVersionPattern}.*could not start.*EAGAIN`, "s"));
    assert.match(output.stderr, new RegExp(`E_UPGRADE Global CLI updated to ${futureVersionPattern}.*could not start.*EAGAIN`, "s"));
});

test("runCli install preserves the structured receipt when JSON is requested", async () => {
    const homeDir = fs.mkdtempSync(path.join(PACKAGE_ROOT, ".tmp-install-json-home-"));
    const io = captureIo();

    try {
        const lateOnModelPath = path.join(homeDir, "lateon-model");
        writeLateOnModelDirectory(lateOnModelPath);
        const exitCode = await runCli(["--format", "json", "install", "--client", "codex"], {
            writeStdout: io.writeStdout,
            writeStderr: io.writeStderr,
            env: { ...process.env, HOME: homeDir, SATORI_LATEON_MODEL_PATH: lateOnModelPath },
            installabilityVerifier: () => "@satori-code/mcp@4.4.1",
            installPreflightRunner: async () => ({
                runtimeEnvironment: Object.freeze({ SATORI_RUNTIME_PROFILE: "offline" }),
            }),
            installRuntimeCommand: fakeInstallRuntimeCommand(homeDir),
            installPotionModelPath: "/tmp/satori-test-potion-model",
            installCbmExtendedPath: "/tmp/satori-test-cbm-extended",
            installLateOnAuthorityLoader: loadAcquisitionAuthority,
            installPostflightRunner: async () => ({
                status: "ok",
                checks: [{ name: "launcher", status: "ok", message: "verified" }],
            }),
        });

        assert.equal(exitCode, 0);
        const parsed = JSON.parse(io.read().stdout);
        assert.equal(parsed.action, "install");
        assert.equal(parsed.client, "codex");
        assert.equal(parsed.postflight.status, "ok");
    } finally {
        fs.rmSync(homeDir, { recursive: true, force: true });
    }
});

test("runCli install dry-run performs no package, vector store, Potion model, or filesystem work", async () => {
    for (const commandArgv of [
        ["install", "--client", "all", "--dry-run"],
        ["install", "--runtime", "offline", "--dry-run"],
    ]) {
        const argv = ["--format", "json", ...commandArgv];
        const homeDir = fs.mkdtempSync(path.join(PACKAGE_ROOT, ".tmp-install-dry-run-home-"));
        const io = captureIo();
        let installabilityCalls = 0;
        let preflightCalls = 0;
        try {
            const before = fs.readdirSync(homeDir);
            const exitCode = await runCli(argv, {
                writeStdout: io.writeStdout,
                writeStderr: io.writeStderr,
                env: { ...process.env, HOME: homeDir },
                diagnosticsPath: null,
                installabilityVerifier: () => {
                    installabilityCalls += 1;
                    return "@satori-code/mcp@4.4.1";
                },
                installPreflightRunner: async () => {
                    preflightCalls += 1;
                    throw new Error("dry-run must not preflight");
                },
            });

            assert.equal(exitCode, 0);
            const result = JSON.parse(io.read().stdout);
            if (!commandArgv.includes("--runtime")) {
                assert.equal(result.runtime, "offline");
            }
            assert.equal(installabilityCalls, 0);
            assert.equal(preflightCalls, 0);
            assert.deepEqual(fs.readdirSync(homeDir), before);
            assert.equal(fs.existsSync(path.join(homeDir, ".satori", "vector")), false);
            assert.equal(fs.existsSync(path.join(homeDir, ".satori", "bin")), false);
            assert.equal(fs.existsSync(path.join(homeDir, ".codex")), false);
        } finally {
            fs.rmSync(homeDir, { recursive: true, force: true });
        }
    }
});

test("Codex-only install previews hooks and instructions with independent opt-outs", async (t) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "satori-guidance-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    for (const flags of [[], ["--no-hooks"], ["--no-instructions"], ["--no-hooks", "--no-instructions"]]) {
        const io = captureIo();
        const code = await runCli(["--format", "text", "install", "--client", "codex", "--dry-run", ...flags], {
            writeStdout: io.writeStdout, writeStderr: io.writeStderr,
            cwd: home, env: { HOME: home }, diagnosticsPath: null,
        });
        const { stdout, stderr } = io.read();
        assert.equal(code, 0, stderr);
        assert.equal(stdout.includes(".codex/hooks.json"), !flags.includes("--no-hooks"));
        assert.equal(stdout.includes("open /hooks"), !flags.includes("--no-hooks"));
        assert.equal(stdout.includes(".codex/AGENTS.md"), !flags.includes("--no-instructions"));
        assert.doesNotMatch(stdout, /Claude Code/);
        assert.deepEqual(fs.readdirSync(home), []);
    }
});

test("runCli offline dry-run rejects an invalid static vector-store selection", async () => {
    const homeDir = fs.mkdtempSync(path.join(PACKAGE_ROOT, ".tmp-install-dry-run-invalid-home-"));
    const io = captureIo();
    let preflightCalls = 0;
    try {
        const exitCode = await runCli(["install", "--dry-run"], {
            writeStdout: io.writeStdout,
            writeStderr: io.writeStderr,
            env: { HOME: homeDir, VECTOR_STORE_PROVIDER: "Typo" },
            diagnosticsPath: null,
            installPreflightRunner: async () => {
                preflightCalls += 1;
                throw new Error("dry-run must not preflight");
            },
        });

        assert.equal(exitCode, 2);
        assert.equal(preflightCalls, 0);
        const output = io.read();
        assert.match(`${output.stdout}\n${output.stderr}`, /VECTOR_STORE_PROVIDER=Typo is no longer supported; Satori uses the native vector store/);
        assert.deepEqual(fs.readdirSync(homeDir), []);
    } finally {
        fs.rmSync(homeDir, { recursive: true, force: true });
    }
});

test("non-vector CLI commands start when the native vector module is unavailable", () => {
    const homeDir = fs.mkdtempSync(path.join(PACKAGE_ROOT, ".tmp-no-native-vector-home-"));
    const indexUrl = pathToFileURL(path.join(PACKAGE_ROOT, "src", "index.ts")).href;
    const script = `
        const { runCli } = await import(${JSON.stringify(indexUrl)});
        const output = { writeStdout() {}, writeStderr() {}, diagnosticsPath: null, env: { HOME: ${JSON.stringify(homeDir)} } };
        if (await runCli(["help"], output) !== 0) process.exit(11);
        if (await runCli(["version"], output) !== 0) process.exit(12);
        if (await runCli(["uninstall", "--client", "codex", "--dry-run"], output) !== 0) process.exit(13);
        if (await runCli(["doctor"], {
            ...output,
            doctorRunner: async () => ({
                status: "warning",
                packageVersions: [],
                packageVersionNote: "test",
                checks: [],
                nextSteps: [],
                localDiagnostics: { eventsRead: 0 },
            }),
        }) !== 0) process.exit(14);
    `;
    try {
        const result = spawnSync(process.execPath, [
            "--require",
            BLOCK_NATIVE_VECTOR_FIXTURE,
            "--import",
            "tsx",
            "--input-type=module",
            "--eval",
            script,
        ], {
            cwd: path.resolve(PACKAGE_ROOT, "..", ".."),
            encoding: "utf8",
            env: { ...process.env, HOME: homeDir },
        });
        assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
        assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, /SATORI_TEST_NATIVE_VECTOR_UNAVAILABLE/);
    } finally {
        fs.rmSync(homeDir, { recursive: true, force: true });
    }
});

test("runCli doctor defaults to a human summary without starting an MCP session", async () => {
    const io = captureIo();

    const exitCode = await runCli(["doctor"], {
        writeStdout: io.writeStdout,
        writeStderr: io.writeStderr,
        env: { ...process.env, VOYAGEAI_API_KEY: "", MILVUS_ADDRESS: "" },
        doctorRunner: ({ env }) => ({
            status: env.MILVUS_ADDRESS ? "ok" : "error",
            packageVersions: [
                { name: "@satori-code/cli", version: "0.0.0", source: "test" },
            ],
            packageVersionNote: "independent package versions",
            checks: [
                { name: "node_version", status: "ok", message: "Node is supported." },
                { name: "milvus_address", status: "error", message: "MILVUS_ADDRESS is required." },
                {
                    name: "npm_package_access",
                    status: "warning",
                    message: "Could not verify npm package access: npm error E404\nnpm error log: /private/npm.log",
                },
            ],
            nextSteps: ["Set MILVUS_ADDRESS."],
            managedRuntime: null,
            localDiagnostics: {
                schemaVersion: "v1", storage: "local_only",
                privacy: "No source, query text, path, symbol name, or repository identifier is stored.",
                eventsRead: 0, malformedEventsSkipped: 0, totalDurationMs: 0,
                toolCalls: [], warningCodes: [], fallbackUses: 0, lifecycleOutcomes: [],
            },
        }),
        serverCommand: process.execPath,
        connectSession: async () => {
            throw new Error("doctor should not connect to MCP");
        },
    });

    const { stdout, stderr } = io.read();
    assert.equal(exitCode, 1);
    assert.match(stdout, /^Satori Doctor/m);
    assert.match(stdout, /1 problem · 1 warning · 1 check passed/);
    assert.match(stdout, /Milvus address/);
    assert.match(stdout, /configured Satori MCP package could not be verified/);
    assert.match(stdout, /Set MILVUS_ADDRESS/);
    assert.doesNotMatch(stdout, /localDiagnostics|Node is supported|npm error|private\/npm/);
    assert.throws(() => JSON.parse(stdout));
    assert.equal(stderr, "");
});

test("runCli doctor renders configured client runtimes instead of one global default", async () => {
    const io = captureIo();
    const exitCode = await runCli(["doctor"], {
        writeStdout: io.writeStdout,
        writeStderr: io.writeStderr,
        doctorRunner: () => ({
            status: "ok",
            packageVersions: [],
            packageVersionNote: "independent package versions",
            checks: [
                { name: "client_runtime_codex", status: "ok", message: "Codex: offline · Potion / potion-code · Native." },
                { name: "client_runtime_opencode", status: "ok", message: "OpenCode: connected · VoyageAI / voyage-code-3 · Milvus." },
                { name: "embedding_provider_env", status: "ok", message: "Configured client credentials are present." },
            ],
            nextSteps: [],
            managedRuntime: null,
            localDiagnostics: {
                schemaVersion: "v1", storage: "local_only",
                privacy: "No source, query text, path, symbol name, or repository identifier is stored.",
                eventsRead: 0, malformedEventsSkipped: 0, totalDurationMs: 0,
                toolCalls: [], warningCodes: [], fallbackUses: 0, lifecycleOutcomes: [],
            },
        }),
    });

    const { stdout, stderr } = io.read();
    assert.equal(exitCode, 0);
    assert.match(stdout, /Configured runtimes:/);
    assert.match(stdout, /Codex: offline · Potion/);
    assert.match(stdout, /OpenCode: connected · VoyageAI/);
    assert.doesNotMatch(stdout, /Selected runtime:/);
    assert.match(stdout, /1 check passed/);
    assert.equal(stderr, "");
});

test("runCli doctor preserves complete JSON output through both explicit forms", async () => {
    for (const argv of [["doctor", "--json"], ["--format", "json", "doctor"]]) {
        const io = captureIo();
        const exitCode = await runCli(argv, {
            writeStdout: io.writeStdout,
            writeStderr: io.writeStderr,
            doctorRunner: () => ({
                status: "error",
                packageVersions: [],
                packageVersionNote: "independent package versions",
                checks: [{ name: "milvus_address", status: "error", message: "MILVUS_ADDRESS is required." }],
                nextSteps: ["Set MILVUS_ADDRESS."],
                managedRuntime: null,
                localDiagnostics: {
                    schemaVersion: "v1", storage: "local_only",
                    privacy: "No source, query text, path, symbol name, or repository identifier is stored.",
                    eventsRead: 3, malformedEventsSkipped: 0, totalDurationMs: 0,
                    toolCalls: [], warningCodes: [], fallbackUses: 0, lifecycleOutcomes: [],
                },
            }),
        });

        const { stdout, stderr } = io.read();
        assert.equal(exitCode, 1);
        const parsed = JSON.parse(stdout);
        assert.equal(parsed.status, "error");
        assert.equal(parsed.checks[0].name, "milvus_address");
        assert.equal(parsed.localDiagnostics.eventsRead, 3);
        assert.equal(stderr, "");
    }
});

test("runCli doctor reports stale MCP clients independently without changing JSON checks", async () => {
    const result: DoctorResult = {
        status: "error" as const,
        packageVersions: [],
        packageVersionNote: "independent package versions",
        checks: [{
            name: "managed_client_configuration",
            status: "error" as const,
            message: "codex config does not point exactly to the managed launcher. opencode config does not point exactly to the managed launcher.",
        }],
        nextSteps: [
            "Rerun npx -y @satori-code/cli@latest install for each stale configured MCP client, then restart it.",
            "Restart your MCP client after changing Satori environment variables.",
        ],
        managedRuntime: null,
        localDiagnostics: {
            schemaVersion: "v1", storage: "local_only",
            privacy: "No source, query text, path, symbol name, or repository identifier is stored.",
            eventsRead: 0, malformedEventsSkipped: 0, totalDurationMs: 0,
            toolCalls: [], warningCodes: [], fallbackUses: 0, lifecycleOutcomes: [],
        },
    };
    const humanIo = captureIo();
    await runCli(["doctor"], {
        writeStdout: humanIo.writeStdout,
        writeStderr: humanIo.writeStderr,
        doctorRunner: () => result,
    });
    const human = humanIo.read().stdout;
    assert.match(human, /2 problems/);
    assert.match(human, /Codex configuration/);
    assert.match(human, /OpenCode configuration/);
    assert.match(human, /install --client codex/);
    assert.match(human, /install --client opencode/);
    assert.doesNotMatch(human, /each stale configured MCP client/);

    const jsonIo = captureIo();
    await runCli(["doctor", "--json"], {
        writeStdout: jsonIo.writeStdout,
        writeStderr: jsonIo.writeStderr,
        doctorRunner: () => result,
    });
    const json = JSON.parse(jsonIo.read().stdout);
    assert.equal(json.checks.length, 1);
    assert.equal(json.checks[0].name, "managed_client_configuration");
});

test("runCli records only privacy-safe local measurements for direct tool calls", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-cli-diagnostics-home-"));
    const io = captureIo();
    try {
        const exitCode = await runCli([
            "tool",
            "call",
            "search_codebase",
            "--args-json",
            JSON.stringify({ path: "/private/repository", query: "SecretOwner" }),
        ], {
            writeStdout: io.writeStdout,
            writeStderr: io.writeStderr,
            env: { HOME: homeDir },
            serverCommand: process.execPath,
            serverArgs: [],
            diagnosticsPath: path.join(homeDir, ".satori", "diagnostics", "events.jsonl"),
            nowMs: (() => {
                const values = [100, 125];
                return () => values.shift() ?? 125;
            })(),
            connectSession: async () => ({
                async listTools() { return { tools: [] }; },
                async callTool() {
                    return {
                        isError: false,
                        content: [{ type: "text", text: JSON.stringify({
                            status: "ok",
                            results: [{ file: "src/private.ts" }],
                            warnings: [{ code: "RERANKER_FAILED" }],
                        }) }],
                    };
                },
                async close() { return; },
            }),
        });

        assert.equal(exitCode, 0);
        const log = fs.readFileSync(path.join(homeDir, ".satori", "diagnostics", "events.jsonl"), "utf8");
        assert.match(log, /"durationMs":25/);
        assert.match(log, /RERANKER_FAILED/);
        assert.doesNotMatch(log, /private|SecretOwner|query|path|symbol/i);
    } finally {
        fs.rmSync(homeDir, { recursive: true, force: true });
    }
});

test("runCli doctor text mode hides sensitive diagnostic details", async () => {
    const io = captureIo();

    const exitCode = await runCli(["--format", "text", "doctor"], {
        writeStdout: io.writeStdout,
        writeStderr: io.writeStderr,
        env: { ...process.env },
        doctorRunner: () => ({
            status: "warning",
            packageVersions: [
                { name: "@satori-code/cli", version: "0.0.0", source: "test" },
            ],
            packageVersionNote: "independent package versions",
            checks: [
                {
                    name: "mutation_leases",
                    status: "warning",
                    message: "Mutation lease states: active=0, abandoned=1; abandoned=[root=/private/repo action=create operation=88bea106-5ead-44fa-a478-9a7783032076 generation=2961 pid=117361].",
                }
            ],
            nextSteps: ["Retry the intended manage_index action after verifying the abandoned operation."],
            managedRuntime: null,
            localDiagnostics: {
                schemaVersion: "v1", storage: "local_only",
                privacy: "No source, query text, path, symbol name, or repository identifier is stored.",
                eventsRead: 0, malformedEventsSkipped: 0, totalDurationMs: 0,
                toolCalls: [], warningCodes: [], fallbackUses: 0, lifecycleOutcomes: [],
            },
        }),
    });

    const { stdout, stderr } = io.read();
    assert.equal(exitCode, 0);
    assert.match(stdout, /An abandoned indexing operation was found/);
    assert.doesNotMatch(stdout, /private\/repo|88bea106|2961|117361|Local diagnostics/);
    assert.equal(stderr, "");
});

test("runCli doctor verbose mode includes complete support details", async () => {
    const io = captureIo();
    const exitCode = await runCli(["doctor", "--verbose"], {
        writeStdout: io.writeStdout,
        writeStderr: io.writeStderr,
        doctorRunner: () => ({
            status: "warning",
            packageVersions: [
                { name: "@satori-code/cli", version: "1.0.0", source: "/private/npm/package.json" },
            ],
            packageVersionNote: "independent package versions",
            checks: [{
                name: "mutation_leases",
                status: "warning",
                message: "abandoned root=/private/repo operation=88bea106-5ead-44fa-a478-9a7783032076",
            }],
            nextSteps: [],
            managedRuntime: null,
            localDiagnostics: {
                schemaVersion: "v1", storage: "local_only",
                privacy: "No source, query text, path, symbol name, or repository identifier is stored.",
                eventsRead: 2, malformedEventsSkipped: 0, totalDurationMs: 3921,
                toolCalls: [], warningCodes: [], fallbackUses: 0, lifecycleOutcomes: [],
            },
        }),
    });

    const { stdout, stderr } = io.read();
    assert.equal(exitCode, 0);
    assert.match(stdout, /private\/repo/);
    assert.match(stdout, /88bea106-5ead-44fa-a478-9a7783032076/);
    assert.match(stdout, /Package sources/);
    assert.match(stdout, /Local diagnostics/);
    assert.match(stdout, /"totalDurationMs": 3921/);
    assert.equal(stderr, "");
});

test("runCli install fails preflight with explicit package guidance before writing config", async () => {
    const homeDir = fs.mkdtempSync(path.join(PACKAGE_ROOT, ".tmp-install-preflight-home-"));
    const io = captureIo();

    try {
        const exitCode = await runCli(["install", "--client", "codex"], {
            writeStdout: io.writeStdout,
            writeStderr: io.writeStderr,
            env: { ...process.env, HOME: homeDir },
            installabilityVerifier: () => {
                throw new Error("Cannot install @satori-code/mcp@4.4.1 because required dependency @satori-code/core@1.1.1 is not published on npm.");
            },
            startupTimeoutMs: 100,
            callTimeoutMs: 100,
        });

        const { stdout, stderr } = io.read();
        assert.equal(exitCode, 3);
        assert.equal(stdout.trim(), "");
        assert.equal(stderr.includes("@satori-code/core@1.1.1 is not published on npm"), true);
        assert.equal(fs.existsSync(path.join(homeDir, ".codex", "config.toml")), false);
    } finally {
        fs.rmSync(homeDir, { recursive: true, force: true });
    }
});

test("runCli uninstall supports dry-run without writing files", async () => {
    const homeDir = fs.mkdtempSync(path.join(PACKAGE_ROOT, ".tmp-uninstall-home-"));
    const io = captureIo();

    try {
        const exitCode = await runCli(["--format", "json", "uninstall", "--client", "claude", "--dry-run"], {
            writeStdout: io.writeStdout,
            writeStderr: io.writeStderr,
            env: { ...process.env, HOME: homeDir },
            serverCommand: process.execPath,
            serverArgs: ["/path/that/does/not/exist.mjs"],
            startupTimeoutMs: 100,
            callTimeoutMs: 100,
        });

        const { stdout } = io.read();
        assert.equal(exitCode, 0);
        const parsed = JSON.parse(stdout);
        assert.equal(parsed.action, "uninstall");
        assert.equal(parsed.client, "claude");
        assert.equal(parsed.dryRun, true);
        assert.equal(fs.existsSync(path.join(homeDir, ".claude.json")), false);
    } finally {
        fs.rmSync(homeDir, { recursive: true, force: true });
    }
});

test("runCli keeps its owned session alive until manage_index create completes", async () => {
    const io = captureIo();

    const exitCode = await runCli([
        "--call-timeout-ms",
        "10000",
        "manage_index",
        "--action",
        "create",
        "--path",
        "/repo"
    ], {
        writeStdout: io.writeStdout,
        writeStderr: io.writeStderr,
        serverCommand: process.execPath,
        connectSession: async () => createMockSession("manage_wait"),
        startupTimeoutMs: 10000,
        callTimeoutMs: 10000,
    });

    const { stdout } = io.read();
    assert.equal(exitCode, 0);
    assert.equal(stdout.includes("started indexing"), false);
    assert.equal(stdout.includes("fully indexed"), true);
    assert.equal(stdout.includes("polls=3"), true);
});

test("runCli does not let a low per-call timeout destroy an active managed index", async () => {
    const io = captureIo();

    const exitCode = await runCli([
        "--call-timeout-ms",
        "200",
        "manage_index",
        "--action",
        "create",
        "--path",
        "/repo"
    ], {
        writeStdout: io.writeStdout,
        writeStderr: io.writeStderr,
        serverCommand: process.execPath,
        connectSession: async () => createMockSession("manage_wait"),
        startupTimeoutMs: 10_000,
        callTimeoutMs: 200,
    });

    const { stdout, stderr } = io.read();
    assert.equal(exitCode, 0);
    assert.equal(stderr.includes("E_CALL_TIMEOUT"), false);
    assert.equal(stdout.includes("started indexing"), false);
    assert.equal(stdout.includes("fully indexed"), true);
    assert.equal(stdout.includes("polls=3"), true);
});

test("runCli emits deterministic JSON error payload for tool-call timeout instead of empty stdout", async () => {
    const io = captureIo();

    const exitCode = await runCli([
        "--call-timeout-ms",
        "200",
        "search_codebase",
        "--path",
        "/repo",
        "--query",
        "auth"
    ], {
        writeStdout: io.writeStdout,
        writeStderr: io.writeStderr,
        serverCommand: process.execPath,
        connectSession: async () => createMockSession("timeout_error"),
        startupTimeoutMs: 10_000,
        callTimeoutMs: 200,
    });

    const { stdout, stderr } = io.read();
    assert.equal(exitCode, 3);
    assert.equal(stderr.includes("E_CALL_TIMEOUT"), true);
    const parsed = JSON.parse(stdout);
    assert.equal(parsed?.isError, true);
    assert.match(parsed?.content?.[0]?.text || "", /E_CALL_TIMEOUT/);
});

test("runCli forwards wrapper --debug to tool arguments instead of consuming it globally", async () => {
    const io = captureIo();

    const exitCode = await runCli(["search_codebase", "--path", "/repo", "--query", "auth", "--debug"], {
        writeStdout: io.writeStdout,
        writeStderr: io.writeStderr,
        serverCommand: process.execPath,
        connectSession: async () => createMockSession("normal"),
        startupTimeoutMs: 10000,
        callTimeoutMs: 10000,
    });

    const { stdout } = io.read();
    assert.equal(exitCode, 0);
    const parsed = JSON.parse(stdout);
    const contentText = parsed?.content?.[0]?.text as string;
    const payload = JSON.parse(contentText);
    assert.equal(payload?.args?.debug, true);
});

function sessionWithToolResult(result: CallToolResult, recorded?: Array<{ name: string; args: Record<string, unknown> }>) {
    const base = createMockSession("normal");
    return {
        ...base,
        async callTool(name: string, args: Record<string, unknown>): Promise<CallToolResult> {
            recorded?.push({ name, args });
            return result;
        },
    };
}

async function runWithSession(argv: string[], session: MockCliSession) {
    const io = captureIo();
    const exitCode = await runCli(argv, {
        writeStdout: io.writeStdout,
        writeStderr: io.writeStderr,
        serverCommand: process.execPath,
        connectSession: async () => session,
        startupTimeoutMs: 10000,
        callTimeoutMs: 10000,
    });
    return { exitCode, ...io.read() };
}

test("runCli tools list keeps JSON by default and prints a compact table under --format text after the command", async () => {
    const session = createMockSession("normal");
    const expected = await session.listTools();

    const json = await runWithSession(["tools", "list"], session);
    assert.equal(json.exitCode, 0);
    assert.equal(json.stdout, `${JSON.stringify(expected, null, 2)}\n`);

    const text = await runWithSession(["tools", "list", "--format", "text"], session);
    assert.equal(text.exitCode, 0);
    assert.throws(() => JSON.parse(text.stdout));
    assert.match(text.stdout, /^manage_index {5}manage\nsearch_codebase {2}search\n/);
    assert.match(text.stdout, /Use --format json for full tool descriptions and input schemas\./);
    assert.equal(text.stderr, "");
});

test("runCli tool call output is byte-identical JSON by default and readable text under --format text", async () => {
    const result: CallToolResult = {
        isError: false,
        content: [{ type: "text", text: JSON.stringify({ status: "ok", humanText: "Found 2 results." }) }],
    };
    const argv = ["tool", "call", "search_codebase", "--args-json", '{"path":"/repo","query":"auth"}'];

    const json = await runWithSession(argv, sessionWithToolResult(result));
    assert.equal(json.exitCode, 0);
    assert.equal(json.stdout, `${JSON.stringify(result, null, 2)}\n`);
    assert.equal(json.stderr, "");

    const text = await runWithSession([...argv, "--format", "text"], sessionWithToolResult(result));
    assert.equal(text.exitCode, 0);
    assert.equal(text.stdout, "Found 2 results.\n");
    assert.equal(text.stderr, "");

    const plain = await runWithSession(
        [...argv, "--format", "text"],
        sessionWithToolResult({ isError: false, content: [{ type: "text", text: "plain summary" }] }),
    );
    assert.equal(plain.stdout, "plain summary\n");

    const parsed = await runWithSession(
        [...argv, "--format", "text"],
        sessionWithToolResult({ isError: false, content: [{ type: "text", text: JSON.stringify({ status: "ok", n: 1 }) }] }),
    );
    assert.equal(parsed.stdout, '{\n  "status": "ok",\n  "n": 1\n}\n');
});

test("runCli preserves source that looks like JSON or a tool envelope", async () => {
    const repo = path.resolve(PACKAGE_ROOT, "../..");
    const server = path.join(repo, "server.json");
    const line = fs.readFileSync(server, "utf8").split("\n")[14]!;
    const checkpoint = path.join(repo, "fixtures/search-quality/v1/fixtures/checkpoint.json");
    const source = fs.readFileSync(checkpoint, "utf8").trimEnd();

    for (const { args, text } of [
        { args: { path: server, start_line: 15, end_line: 15 }, text: line },
        { args: { path: checkpoint, mode: "plain", presentation: "full" }, text: source },
        { args: { path: server, open_symbol: { startLine: 15, endLine: 15 } }, text: line },
    ]) {
        const result: CallToolResult = { content: [{ type: "text", text }] };
        const argv = ["tool", "call", "read_file", "--args-json", JSON.stringify(args)];
        const session = sessionWithToolResult(result);

        assert.deepEqual(await runWithSession([...argv, "--format", "text"], session), {
            exitCode: 0,
            stdout: `${text}\n`,
            stderr: "",
        });
        assert.deepEqual(await runWithSession(argv, session), {
            exitCode: 0,
            stdout: `${JSON.stringify(result, null, 2)}\n`,
            stderr: "",
        });
    }
});

test("runCli preserves structured and marked errors for read_file", async () => {
    const structuredContent = { status: "not_ready", reason: "indexing", humanText: "Indexing is in progress." };
    const content = [{ type: "text" as const, text: JSON.stringify(structuredContent) }];
    const argv = ["tool", "call", "read_file", "--args-json", '{"path":"/repo/file.json"}', "--format", "text"];

    assert.deepEqual(await runWithSession(
        ["--format", "text", "read_file", "--path", "/repo/file.json"], {
            ...sessionWithToolResult({ content }),
            async listTools(): Promise<ListToolsResult> {
                return { tools: [{ name: "read_file", inputSchema: { type: "object", properties: { path: { type: "string" } } } }] };
            },
        },
    ), { exitCode: 0, stdout: content[0]!.text + "\n", stderr: "" });
    assert.deepEqual(await runWithSession(argv, sessionWithToolResult({ content })), {
        exitCode: 0,
        stdout: `${content[0]!.text}\n`,
        stderr: "",
    });
    assert.deepEqual(await runWithSession(argv, sessionWithToolResult({ content, structuredContent })), {
        exitCode: 1,
        stdout: "",
        stderr: "E_TOOL_ERROR status=not_ready reason=indexing\nIndexing is in progress.\n",
    });
    assert.deepEqual(await runWithSession(argv, sessionWithToolResult({ content, isError: true })), {
        exitCode: 1,
        stdout: "",
        stderr: "E_TOOL_ERROR Indexing is in progress.\n",
    });
});

test("runCli --format text sends a tool error to stderr with a non-zero exit and empty stdout", async () => {
    const result: CallToolResult = {
        isError: true,
        content: [{ type: "text", text: JSON.stringify({ status: "error", humanText: "Path is not indexed." }) }],
    };
    const text = await runWithSession(
        ["tool", "call", "search_codebase", "--args-json", '{"path":"/repo","query":"a"}', "--format", "text"],
        sessionWithToolResult(result),
    );
    assert.equal(text.exitCode, 1);
    assert.equal(text.stdout, "");
    assert.equal(text.stderr, "E_TOOL_ERROR Path is not indexed.\n");
});

test("runCli --format text prints nothing to stdout for a structured non-ok envelope and exits 1", async () => {
    const text = await runWithSession(
        ["tool", "call", "search_codebase", "--args-json", "{}", "--format", "text"],
        createMockSession("envelope"),
    );
    assert.equal(text.exitCode, 1);
    assert.equal(text.stdout, "");
    assert.match(text.stderr, /^E_TOOL_ERROR status=not_ready reason=indexing\n/);
    assert.match(text.stderr, /"status": "not_ready"/);

    const json = await runWithSession(
        ["tool", "call", "search_codebase", "--args-json", "{}"],
        createMockSession("envelope"),
    );
    assert.equal(json.exitCode, 1);
    assert.equal(JSON.parse(json.stdout).content[0].text, '{"status":"not_ready","reason":"indexing"}');
});

test("runCli --format text prints nothing to stdout when an awaited manage_index operation fails", async () => {
    const text = await runWithSession(
        ["--format", "text", "manage_index", "--action", "reindex", "--path", "/repo"],
        createMockSession("manage_terminal_failed"),
    );
    assert.equal(text.exitCode, 1);
    assert.equal(text.stdout, "");
    assert.match(text.stderr, /E_TOOL_ERROR manage_index operation phase=failed/);
});

test("runCli create and reindex stop polling when observation of index status fails", async () => {
    for (const { action, status, diagnostic, isError, operation } of [
        { action: "create", status: "error", diagnostic: "Error getting indexing status: permission denied" },
        { action: "reindex", status: "error", diagnostic: "Vector backend timed out" },
        { action: "reindex", status: "error", diagnostic: "Status unavailable", operation: { phase: "failed" } },
        { action: "create", status: "not_ready", diagnostic: "Provider configuration is missing" },
        { action: "reindex", status: "error", diagnostic: "Workspace access denied", isError: true },
    ]) {
        const reason = status === "not_ready" ? "missing_provider_config" : "backend_timeout";
        const calls: unknown[] = [];
        let closed = false;
        const session: MockCliSession = {
            ...createMockSession(),
            async callTool(name, args) {
                calls.push({ name, args });
                // Fail the regression promptly if the CLI tries another poll.
                assert.ok(calls.length <= 2, "a failed observation must end polling");
                return args.action === "status" ? {
                    isError,
                    content: [{
                        type: "text",
                        text: JSON.stringify({ status, reason, humanText: diagnostic, operation }),
                    }],
                } : {
                    content: [{ type: "text", text: '{"status":"ok","operation":{"phase":"accepted"}}' }],
                };
            },
            async close() { closed = true; },
        };
        const result = await runWithSession([
            "--format", "text", "--call-timeout-ms", "200",
            "manage_index", "--action", action, "--path", "/repo",
        ], session);

        assert.deepEqual(calls, [
            { name: "manage_index", args: { action, path: "/repo" } },
            { name: "manage_index", args: { action: "status", path: "/repo" } },
        ]);
        assert.equal(closed, true);
        assert.equal(result.exitCode, 1);
        assert.equal(result.stdout, "");
        assert.equal(result.stderr, isError
            ? `E_TOOL_ERROR ${diagnostic}\n`
            : `E_TOOL_ERROR status=${status} reason=${reason}\n${diagnostic}\n`);
    }
});

test("runCli passes a wrapper tool's own --format and --debug flags to the tool, not the CLI", async () => {
    const recorded: Array<{ name: string; args: Record<string, unknown> }> = [];
    const base = createMockSession("normal");
    const session: MockCliSession = {
        ...base,
        async listTools(): Promise<ListToolsResult> {
            return {
                tools: [{
                    name: "render_report",
                    description: "render",
                    inputSchema: {
                        type: "object" as const,
                        properties: { format: { type: "string" }, debug: { type: "boolean" } },
                    },
                }],
            };
        },
        async callTool(name, args) {
            recorded.push({ name, args });
            return { isError: false, content: [{ type: "text", text: JSON.stringify({ status: "ok" }) }] };
        },
    };

    const run = await runWithSession(["render_report", "--format", "markdown", "--debug"], session);
    assert.equal(run.exitCode, 0);
    assert.deepEqual(recorded, [{ name: "render_report", args: { format: "markdown", debug: true } }]);
    // The CLI's own output format stayed at its JSON default and debug output stayed off.
    assert.equal(JSON.parse(run.stdout).isError, false);
    assert.equal(run.stderr, "");
});

test("runCli accepts global options after built-in commands", async () => {
    let doctorRuns = 0;
    const io = captureIo();
    const exitCode = await runCli(["doctor", "--debug", "--format", "json"], {
        writeStdout: io.writeStdout,
        writeStderr: io.writeStderr,
        doctorRunner: () => {
            doctorRuns += 1;
            return {
                status: "ok",
                packageVersions: [],
                packageVersionNote: "",
                checks: [],
                nextSteps: [],
                managedRuntime: null,
                localDiagnostics: {
                    schemaVersion: "v1", storage: "local_only", privacy: "",
                    eventsRead: 0, malformedEventsSkipped: 0, totalDurationMs: 0,
                    toolCalls: [], warningCodes: [], fallbackUses: 0, lifecycleOutcomes: [],
                },
            };
        },
    });
    assert.equal(exitCode, 0);
    assert.equal(doctorRuns, 1);
    assert.equal(JSON.parse(io.read().stdout).status, "ok");
});

test("runCli prints per-command help with usage, options, and examples", async () => {
    for (const [argv, usage, option] of [
        [["install", "--help"], "satori install [options]", "--dry-run"],
        [["uninstall", "-h"], "satori uninstall [options]", "--purge"],
        [["doctor", "--help"], "satori doctor [options]", "--verbose"],
        [["help", "index", "status"], "satori index status [path]", "--format"],
        [["tool", "call", "--help"], "satori tool call <toolName>", "--args-json"],
    ] as const) {
        const io = captureIo();
        const exitCode = await runCli([...argv], {
            writeStdout: io.writeStdout,
            writeStderr: io.writeStderr,
            connectSession: async () => {
                throw new Error("help must not start an MCP session");
            },
        });
        const { stdout, stderr } = io.read();
        assert.equal(exitCode, 0, argv.join(" "));
        assert.equal(stderr, "");
        assert.match(stdout, /Usage:/);
        assert.equal(stdout.includes(usage), true, `${argv.join(" ")} usage`);
        assert.equal(stdout.includes(option), true, `${argv.join(" ")} option`);
        assert.match(stdout, /Examples:/);
    }
});

test("runCli status reports Doctor problems and actions and preserves its JSON result", async () => {
    const result = {
        status: "error" as const,
        packageVersions: [{ name: "@satori-code/cli", version: "1.0.0", source: "/private/package.json" }],
        packageVersionNote: "",
        checks: [{ name: "managed_launcher", status: "error" as const, message: "Launcher missing." }],
        nextSteps: ["Run satori install."],
        managedRuntime: null,
        localDiagnostics: {
            schemaVersion: "v1" as const, storage: "local_only" as const, privacy: "",
            eventsRead: 0, malformedEventsSkipped: 0, totalDurationMs: 0,
            toolCalls: [], warningCodes: [], fallbackUses: 0, lifecycleOutcomes: [],
        },
    };
    for (const flags of [[], ["--json"], ["--format", "json"]]) {
        const io = captureIo();
        const exitCode = await runCli(["status", ...flags], {
            ...io,
            doctorRunner: () => result,
            connectSession: async () => assert.fail("status must not connect to MCP"),
        });
        const { stdout, stderr } = io.read();
        assert.equal(exitCode, 1);
        assert.equal(stderr, "");
        if (flags.length) {
            assert.deepEqual(JSON.parse(stdout), result);
        } else {
            assert.match(stdout, /^Satori status: Problems found/);
            assert.match(stdout, /managed launcher/);
            assert.match(stdout, /Run satori install/);
            assert.doesNotMatch(stdout, /private\/package|localDiagnostics/);
        }
    }
});

test("runCli storage passes only dry-run maintenance to GC", async (t) => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-cli-storage-"));
    t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
    const io = captureIo();
    const { runGcCommand } = await import("./gc.js");
    const exitCode = await runCli(["storage", "--format", "json"], {
        ...io,
        env: { HOME: homeDir },
        connectSession: async () => assert.fail("storage must not connect to MCP"),
        gcRunner: (options) => {
            assert.equal(options.dryRun, true);
            return runGcCommand(options);
        },
    });
    assert.equal(exitCode, 0);
    assert.equal(io.read().stderr, "");
    assert.equal(JSON.parse(io.read().stdout).dryRun, true);
    assert.deepEqual(fs.readdirSync(homeDir), []);
});

test("runCli index list uses full tools for its session without broadening scope", async () => {
    const io = captureIo();
    const roots = JSON.stringify(["/approved"]);
    const result = { content: [{ type: "text" as const, text: "Total tracked: 0" }] };
    let closed = false;
    const exitCode = await runCli(["index", "list", "--format", "json"], {
        ...io,
        env: { SATORI_TOOL_PROFILE: "compact", SATORI_SESSION_ROOTS_JSON: roots, SATORI_AUTO_INDEX_WORKSPACE: "true" },
        serverCommand: process.execPath,
        connectSession: async ({ env }) => {
            assert.equal(env.SATORI_TOOL_PROFILE, "full");
            assert.equal(env.SATORI_SESSION_ROOTS_JSON, roots);
            assert.equal(env.SATORI_AUTO_INDEX_WORKSPACE, "false");
            return {
                async listTools() { assert.fail("list_codebases can be called directly in full profile"); },
                async callTool(name, args) {
                    assert.equal(name, "list_codebases");
                    assert.deepEqual(args, {});
                    return result;
                },
                async close() { closed = true; },
            };
        },
    });
    assert.equal(exitCode, 0);
    assert.deepEqual(JSON.parse(io.read().stdout), result);
    assert.equal(io.read().stderr, "");
    assert.equal(closed, true);
});

test("runCli index uses absolute paths and polls only create and rebuild", async (t) => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "satori-cli-index-"));
    t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
    const repo = path.join(cwd, "repo");
    fs.mkdirSync(repo);
    for (const [argv, expectedPath, actions] of [
        [[], cwd, ["create", "status"]],
        [["status", "repo"], repo, ["status"]],
        [["rebuild", repo], repo, ["reindex", "status"]],
    ] as const) {
        const io = captureIo();
        const calls: unknown[] = [];
        const exitCode = await runCli(["index", ...argv], {
            ...io,
            cwd,
            env: {},
            serverCommand: process.execPath,
            connectSession: async ({ env }) => {
                assert.equal(env.SATORI_SESSION_ROOTS_JSON, undefined);
                return {
                    async listTools() { assert.fail("index calls manage_index directly"); },
                    async callTool(name, args) {
                        calls.push([name, args]);
                        return { content: [{ type: "text", text: JSON.stringify({
                            status: "ok",
                            operation: { phase: "completed" },
                            humanText: "Status: indexed",
                        }) }] };
                    },
                    async close() {},
                };
            },
        });
        assert.equal(exitCode, 0);
        assert.deepEqual(calls, actions.map((action) => ["manage_index", { action, path: expectedPath }]));
        assert.equal(io.read().stderr, "");
        assert.equal(io.read().stdout, "Status: indexed\n");
    }
});

test("index uses the same sibling repository scope as explicit tool paths and respects pinned roots", async (t) => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), "satori-index-scope-"));
    t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
    const cwd = path.join(parent, "first");
    const target = path.join(parent, "second");
    for (const dir of [cwd, target]) fs.mkdirSync(path.join(dir, ".git"), { recursive: true });
    for (const pinned of [undefined, JSON.stringify([cwd])]) {
        const io = captureIo();
        const code = await runCli(["index", "status", "../second"], {
            ...io, cwd, env: { HOME: parent, SATORI_SESSION_ROOTS_JSON: pinned },
            serverCommand: process.execPath,
            connectSession: async ({ env }) => {
                assert.equal(env.SATORI_SESSION_ROOTS_JSON, pinned ?? JSON.stringify([target, cwd]));
                return {
                    async listTools() { assert.fail(); },
                    async callTool() { return { content: [] }; },
                    async close() {},
                };
            },
        });
        assert.equal(code, 0, io.read().stderr);
    }
});

test("runCli index rejects a typo and non-directory rebuild target before starting MCP", async (t) => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "satori-cli-index-"));
    t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
    fs.writeFileSync(path.join(cwd, "file"), "");
    for (const args of [["rebiuld"], ["rebuild", "file"]]) {
        const io = captureIo();
        const exitCode = await runCli(["index", ...args], {
            ...io,
            cwd,
            connectSession: async () => assert.fail("invalid index target must not start MCP"),
        });
        assert.equal(exitCode, 2);
        assert.match(io.read().stderr, /E_USAGE.*existing directory/);
    }
});

test("runCli returns initial manage_index create error without polling status", async () => {
    const io = captureIo();

    const exitCode = await runCli(["manage_index", "--action", "create", "--path", "/repo"], {
        writeStdout: io.writeStdout,
        writeStderr: io.writeStderr,
        serverCommand: process.execPath,
        connectSession: async () => createMockSession("manage_initial_error"),
        startupTimeoutMs: 10000,
        callTimeoutMs: 10000,
    });

    const { stdout, stderr } = io.read();
    assert.equal(exitCode, 1);
    assert.equal(stderr.includes("E_TOOL_ERROR"), true);
    assert.equal(stdout.includes("create failed immediately"), true);
});

test("runCli exits on initial manage_index blocked envelope without polling status", async () => {
    const io = captureIo();

    const exitCode = await runCli(["manage_index", "--action", "create", "--path", "/repo"], {
        writeStdout: io.writeStdout,
        writeStderr: io.writeStderr,
        serverCommand: process.execPath,
        connectSession: async () => createMockSession("manage_initial_blocked"),
        startupTimeoutMs: 10000,
        callTimeoutMs: 10000,
    });

    const { stdout, stderr } = io.read();
    assert.equal(exitCode, 1);
    assert.equal(stderr.includes("E_TOOL_ERROR"), true);
    assert.equal(stderr.includes("status=not_ready"), true);
    assert.equal(stdout.includes("POLLED_STATUS_SHOULD_NOT_HAPPEN"), false);
});

test("runCli exits when awaited manage_index operation fails while publication status stays ok", async () => {
    const io = captureIo();

    const exitCode = await runCli(["manage_index", "--action", "reindex", "--path", "/repo"], {
        writeStdout: io.writeStdout,
        writeStderr: io.writeStderr,
        serverCommand: process.execPath,
        connectSession: async () => createMockSession("manage_terminal_failed"),
        startupTimeoutMs: 10000,
        callTimeoutMs: 10000,
    });

    const { stdout, stderr } = io.read();
    assert.equal(exitCode, 1);
    assert.equal(stderr.includes("E_TOOL_ERROR manage_index operation phase=failed"), true);
    assert.equal(stdout.includes('\\"phase\\":\\"failed\\"'), true);
});

if (RUN_LIVE_SERVER_SMOKE) {
    test("protocol smoke: real server in cli mode with default guard serves tools/list", { timeout: 60_000 }, async () => {
        const io = captureIo();

        const exitCode = await runCli(["tools", "list"], {
            writeStdout: io.writeStdout,
            writeStderr: io.writeStderr,
            serverCommand: process.execPath,
            serverArgs: ["--import", "tsx", SOURCE_SERVER_ENTRY],
            serverEnv: {
                SATORI_RUNTIME_PROFILE: "offline",
                VECTOR_STORE_PROVIDER: "Native",
                EMBEDDING_PROVIDER: "Potion",
                POTION_HELPER_PATH: "/tmp/satori-potion/satori-potion",
                POTION_MODEL_PATH: "/tmp/satori-potion/model",
                MCP_ENABLE_WATCHER: "false",
                // Force default guard behavior in test regardless of parent env.
                SATORI_CLI_STDOUT_GUARD: "",
            },
            cwd: PACKAGE_ROOT,
            startupTimeoutMs: 30_000,
            callTimeoutMs: 30_000,
        });

        const { stdout, stderr } = io.read();
        assert.equal(exitCode, 0);
        assert.equal(stderr.includes("E_PROTOCOL_FAILURE"), false);

        const parsed = JSON.parse(stdout) as { tools?: Array<{ name?: string }> };
        assert.equal(Array.isArray(parsed.tools), true);
        const toolNames = (parsed.tools || [])
            .map((tool) => tool?.name)
            .filter((name): name is string => typeof name === "string");
        assert.equal(toolNames.includes("manage_index"), true);
        assert.equal(toolNames.includes("search_codebase"), true);
    });

    test("runCli default server launch works when executing source cli entry", { timeout: 60_000 }, async () => {
        const io = captureIo();

        const exitCode = await runCli(["tools", "list"], {
            writeStdout: io.writeStdout,
            writeStderr: io.writeStderr,
            serverEnv: {
                SATORI_RUNTIME_PROFILE: "offline",
                VECTOR_STORE_PROVIDER: "Native",
                EMBEDDING_PROVIDER: "Potion",
                POTION_HELPER_PATH: "/tmp/satori-potion/satori-potion",
                POTION_MODEL_PATH: "/tmp/satori-potion/model",
                MCP_ENABLE_WATCHER: "false",
                SATORI_CLI_STDOUT_GUARD: "",
            },
            cwd: PACKAGE_ROOT,
            startupTimeoutMs: 30_000,
            callTimeoutMs: 30_000,
        });

        const { stdout, stderr } = io.read();
        assert.equal(exitCode, 0);
        assert.equal(stderr.includes("E_PROTOCOL_FAILURE"), false);

        const parsed = JSON.parse(stdout) as { tools?: Array<{ name?: string }> };
        assert.equal(Array.isArray(parsed.tools), true);
    });
}

test("isExecutedDirectlyForPaths treats symlinked bin path as direct execution", () => {
    const tempDir = fs.mkdtempSync(path.join(PACKAGE_ROOT, ".tmp-cli-symlink-"));
    const realFilePath = path.join(tempDir, "real-entry.js");
    const symlinkPath = path.join(tempDir, "symlink-entry.js");
    fs.writeFileSync(realFilePath, "console.log('noop');", "utf8");
    fs.symlinkSync(realFilePath, symlinkPath);

    try {
        const moduleUrl = pathToFileURL(realFilePath).href;
        assert.equal(isExecutedDirectlyForPaths(moduleUrl, symlinkPath), true);
        assert.equal(isExecutedDirectlyForPaths(moduleUrl, path.join(tempDir, "different.js")), false);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test("runCli install --index indexes the target repository after postflight", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-cli-install-index-"));
    const homeDir = path.join(tempDir, "home");
    const repoDir = path.join(tempDir, "repo");
    fs.mkdirSync(path.join(homeDir, ".codex"), { recursive: true });
    fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const stdout: string[] = [];
    const stderr: string[] = [];
    try {
        const code = await runCli(["install", "--client", "codex", "--reranker", "none", "--index"], {
            env: { ...process.env, HOME: homeDir, VOYAGEAI_API_KEY: "pa-test" },
            installRuntimeCommand: fakeInstallRuntimeCommand(homeDir),
            installPotionModelPath: "/tmp/satori-test-potion-model",
            installCbmExtendedPath: "/tmp/satori-test-cbm-extended",
            installLateOnAuthorityLoader: loadAcquisitionAuthority,
            cwd: repoDir,
            writeStdout: (text) => stdout.push(text),
            writeStderr: (text) => stderr.push(text),
            installabilityVerifier: () => "@satori-code/mcp@0.12.0",
            installPreflightRunner: async () => ({
                status: "ok",
                runtime: "offline",
                runtimeEnvironment: { SATORI_RUNTIME_PROFILE: "offline", EMBEDDING_PROVIDER: "Potion", VECTOR_STORE_PROVIDER: "Native", SATORI_RERANKER_PROVIDER: "lateon" },
                warnings: [],
            } as never),
            installPostflightRunner: async () => ({
                status: "ok",
                checks: [{ name: "launcher", status: "ok", message: "ok" }],
            } as never),
            connectSession: async () => ({
                listTools: async () => ({ tools: [] }),
                callTool: async (name: string, args: Record<string, unknown>) => {
                    calls.push({ name, args });
                    return {
                        content: [{ type: "text", text: JSON.stringify({ status: "ok", phase: "completed", state: "indexed", codebasePath: repoDir }) }],
                    };
                },
                close: async () => {},
            }),
        });
        assert.equal(code, 0);
        assert.equal(calls.length, 2);
        assert.equal(calls[0]?.name, "manage_index");
        assert.equal(calls[0]?.args.action, "create");
        assert.equal(calls[0]?.args.path, repoDir);
        assert.equal(calls[1]?.name, "manage_index");
        assert.equal(calls[1]?.args.action, "status");
        assert.doesNotMatch(stdout.join(""), /Then ask your agent: Index/);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test("runCli install --index detects Git root from a subdirectory and errors outside a Git repository", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-cli-install-subdir-"));
    const homeDir = path.join(tempDir, "home");
    const repoDir = path.join(tempDir, "repo");
    const subDir = path.join(repoDir, "packages", "app");
    const outsideDir = path.join(tempDir, "not-a-repo");
    fs.mkdirSync(path.join(homeDir, ".codex"), { recursive: true });
    fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });
    fs.mkdirSync(subDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const stdout: string[] = [];
    const stderr: string[] = [];
    try {
        const code = await runCli(["install", "--client", "codex", "--reranker", "none", "--index"], {
            env: { ...process.env, HOME: homeDir, VOYAGEAI_API_KEY: "pa-test" },
            installRuntimeCommand: fakeInstallRuntimeCommand(homeDir),
            installPotionModelPath: "/tmp/satori-test-potion-model",
            installCbmExtendedPath: "/tmp/satori-test-cbm-extended",
            installLateOnAuthorityLoader: loadAcquisitionAuthority,
            cwd: subDir,
            writeStdout: (text) => stdout.push(text),
            writeStderr: (text) => stderr.push(text),
            installabilityVerifier: () => "@satori-code/mcp@0.12.0",
            installPreflightRunner: async () => ({
                runtimeEnvironment: { SATORI_RUNTIME_PROFILE: "offline", EMBEDDING_PROVIDER: "Potion", VECTOR_STORE_PROVIDER: "Native", SATORI_RERANKER_PROVIDER: "lateon" },
            } as never),
            installPostflightRunner: async () => ({
                status: "ok",
                checks: [{ name: "launcher", status: "ok", message: "ok" }],
            } as never),
            connectSession: async () => ({
                listTools: async () => ({ tools: [] }),
                callTool: async (name: string, args: Record<string, unknown>) => {
                    calls.push({ name, args });
                    return {
                        content: [{ type: "text", text: JSON.stringify({ status: "ok", phase: "completed", state: "indexed", codebasePath: repoDir }) }],
                    };
                },
                close: async () => {},
            }),
        });
        assert.equal(code, 0);
        assert.equal(calls[0]?.args.path, repoDir);
        assert.equal(calls[1]?.args.path, repoDir);
        assert.match(stderr.join(""), new RegExp(`Indexing ${escapeRegExp(repoDir)}\\.\\.\\.`));
        assert.doesNotMatch(stdout.join(""), /Then ask your agent: Index/);

        const freshHome = path.join(tempDir, "fresh-home");
        fs.mkdirSync(path.join(freshHome, ".codex"), { recursive: true });
        const outsideStdout: string[] = [];
        const outsideStderr: string[] = [];
        const outsideCode = await runCli(["install", "--client", "codex", "--reranker", "none", "--index"], {
            env: { ...process.env, HOME: freshHome, VOYAGEAI_API_KEY: "pa-test" },
            installRuntimeCommand: fakeInstallRuntimeCommand(freshHome),
            installPotionModelPath: "/tmp/satori-test-potion-model",
            installCbmExtendedPath: "/tmp/satori-test-cbm-extended",
            installLateOnAuthorityLoader: loadAcquisitionAuthority,
            cwd: outsideDir,
            writeStdout: (text) => outsideStdout.push(text),
            writeStderr: (text) => outsideStderr.push(text),
            installabilityVerifier: () => "@satori-code/mcp@0.12.0",
            installPreflightRunner: async () => ({
                runtimeEnvironment: { SATORI_RUNTIME_PROFILE: "offline", EMBEDDING_PROVIDER: "Potion", VECTOR_STORE_PROVIDER: "Native", SATORI_RERANKER_PROVIDER: "lateon" },
            } as never),
            installPostflightRunner: async () => ({
                status: "ok",
                checks: [{ name: "launcher", status: "ok", message: "ok" }],
            } as never),
        });
        assert.equal(outsideCode, 2);
        assert.equal(outsideStdout.join(""), "");
        assert.match(outsideStderr.join(""), /Cannot run --index: .* is not inside a Git repository\./);
        assert.equal(fs.existsSync(path.join(freshHome, ".codex", "config.toml")), false);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test("runCli --format json install --index executes manage_index silently and emits valid JSON", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-cli-install-json-index-"));
    const homeDir = path.join(tempDir, "home");
    const repoDir = path.join(tempDir, "repo");
    fs.mkdirSync(path.join(homeDir, ".codex"), { recursive: true });
    fs.writeFileSync(path.join(tempDir, "gitdir-target"), "", "utf8");
    fs.mkdirSync(repoDir, { recursive: true });
    fs.writeFileSync(path.join(repoDir, ".git"), "gitdir: ../gitdir-target\n", "utf8");
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const stdout: string[] = [];
    const stderr: string[] = [];
    try {
        const code = await runCli(["--format", "json", "install", "--client", "codex", "--reranker", "none", "--index"], {
            env: { ...process.env, HOME: homeDir, VOYAGEAI_API_KEY: "pa-test" },
            installRuntimeCommand: fakeInstallRuntimeCommand(homeDir),
            installPotionModelPath: "/tmp/satori-test-potion-model",
            installCbmExtendedPath: "/tmp/satori-test-cbm-extended",
            installLateOnAuthorityLoader: loadAcquisitionAuthority,
            cwd: repoDir,
            writeStdout: (text) => stdout.push(text),
            writeStderr: (text) => stderr.push(text),
            installabilityVerifier: () => "@satori-code/mcp@0.12.0",
            installPreflightRunner: async () => ({
                runtimeEnvironment: { SATORI_RUNTIME_PROFILE: "offline", EMBEDDING_PROVIDER: "Potion", VECTOR_STORE_PROVIDER: "Native", SATORI_RERANKER_PROVIDER: "lateon" },
            } as never),
            installPostflightRunner: async () => ({
                status: "ok",
                checks: [{ name: "launcher", status: "ok", message: "ok" }],
            } as never),
            connectSession: async () => ({
                listTools: async () => ({ tools: [] }),
                callTool: async (name: string, args: Record<string, unknown>) => {
                    calls.push({ name, args });
                    return {
                        content: [{ type: "text", text: JSON.stringify({ status: "ok", phase: "completed", state: "indexed", codebasePath: repoDir }) }],
                    };
                },
                close: async () => {},
            }),
        });
        assert.equal(code, 0);
        assert.equal(calls.length, 2);
        assert.equal(calls[0]?.args.path, repoDir);
        const parsed = JSON.parse(stdout.join(""));
        assert.equal(parsed.action, "install");
        assert.equal(parsed.postflight.status, "ok");
        assert.equal(parsed.indexStatus, "ok");
        assert.equal(parsed.indexedRepository, repoDir);
        assert.equal(stderr.join(""), "");

        const failStdout: string[] = [];
        const failStderr: string[] = [];
        const failCode = await runCli(["--format", "json", "install", "--client", "codex", "--reranker", "none", "--index"], {
            env: { ...process.env, HOME: homeDir, VOYAGEAI_API_KEY: "pa-test" },
            installRuntimeCommand: fakeInstallRuntimeCommand(homeDir),
            installPotionModelPath: "/tmp/satori-test-potion-model",
            installCbmExtendedPath: "/tmp/satori-test-cbm-extended",
            installLateOnAuthorityLoader: loadAcquisitionAuthority,
            cwd: repoDir,
            writeStdout: (text) => failStdout.push(text),
            writeStderr: (text) => failStderr.push(text),
            installabilityVerifier: () => "@satori-code/mcp@0.12.0",
            installPreflightRunner: async () => ({
                runtimeEnvironment: { SATORI_RUNTIME_PROFILE: "offline", EMBEDDING_PROVIDER: "Potion", VECTOR_STORE_PROVIDER: "Native", SATORI_RERANKER_PROVIDER: "lateon" },
            } as never),
            installPostflightRunner: async () => ({
                status: "ok",
                checks: [{ name: "launcher", status: "ok", message: "ok" }],
            } as never),
            connectSession: async () => createMockSession("manage_terminal_failed"),
        });
        assert.equal(failCode, 1);
        const failParsed = JSON.parse(failStdout.join(""));
        assert.equal(failParsed.indexStatus, "error");
        assert.equal(failParsed.indexedRepository, null);
        assert.match(failStderr.join(""), /E_TOOL_ERROR manage_index operation phase=failed/);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test("runCli interactive install never prompts for index confirmation and prints background auto-index guidance", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-cli-install-prompt-"));
    const homeDir = path.join(tempDir, "home");
    const repoDir = path.join(tempDir, "repo");
    fs.mkdirSync(path.join(homeDir, ".codex"), { recursive: true });
    fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });
    const stdout: string[] = [];
    const stderr: string[] = [];
    let sessionConnects = 0;
    try {
        const fakeStdin = { isTTY: true } as unknown as NodeJS.ReadStream;
        const code = await runCli(["install", "--client", "codex", "--reranker", "none"], {
            env: { ...process.env, HOME: homeDir, VOYAGEAI_API_KEY: "pa-test" },
            installRuntimeCommand: fakeInstallRuntimeCommand(homeDir),
            installPotionModelPath: "/tmp/satori-test-potion-model",
            installCbmExtendedPath: "/tmp/satori-test-cbm-extended",
            installLateOnAuthorityLoader: loadAcquisitionAuthority,
            cwd: repoDir,
            stdin: fakeStdin,
            stdoutIsTTY: true,
            writeStdout: (text) => stdout.push(text),
            writeStderr: (text) => stderr.push(text),
            installabilityVerifier: () => "@satori-code/mcp@0.12.0",
            installPreflightRunner: async () => ({
                runtimeEnvironment: { SATORI_RUNTIME_PROFILE: "offline", EMBEDDING_PROVIDER: "Potion", VECTOR_STORE_PROVIDER: "Native", SATORI_RERANKER_PROVIDER: "lateon" },
            } as never),
            installPostflightRunner: async () => ({
                status: "ok",
                checks: [{ name: "launcher", status: "ok", message: "ok" }],
            } as never),
            connectSession: async () => {
                sessionConnects += 1;
                return createMockSession("normal");
            },
        });
        assert.equal(code, 0);
        assert.equal(sessionConnects, 0);
        assert.doesNotMatch(stderr.join(""), /\[Y\/n\]/);
        assert.match(stdout.join(""), /Git workspaces are indexed automatically in the background when your agent starts\./);
        assert.doesNotMatch(stdout.join(""), /Then ask your agent: Index/);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test("runCli --format json install --index emits valid JSON error envelope when session startup throws", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-cli-install-json-throw-"));
    const homeDir = path.join(tempDir, "home");
    const repoDir = path.join(tempDir, "repo");
    fs.mkdirSync(path.join(homeDir, ".codex"), { recursive: true });
    fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });
    const stdout: string[] = [];
    const stderr: string[] = [];
    try {
        const code = await runCli(["--format", "json", "install", "--client", "codex", "--reranker", "none", "--index"], {
            env: { ...process.env, HOME: homeDir, VOYAGEAI_API_KEY: "pa-test" },
            installRuntimeCommand: fakeInstallRuntimeCommand(homeDir),
            installPotionModelPath: "/tmp/satori-test-potion-model",
            installCbmExtendedPath: "/tmp/satori-test-cbm-extended",
            installLateOnAuthorityLoader: loadAcquisitionAuthority,
            cwd: repoDir,
            writeStdout: (text) => stdout.push(text),
            writeStderr: (text) => stderr.push(text),
            installabilityVerifier: () => "@satori-code/mcp@0.12.0",
            installPreflightRunner: async () => ({
                runtimeEnvironment: { SATORI_RUNTIME_PROFILE: "offline", EMBEDDING_PROVIDER: "Potion", VECTOR_STORE_PROVIDER: "Native", SATORI_RERANKER_PROVIDER: "lateon" },
            } as never),
            installPostflightRunner: async () => ({
                status: "ok",
                checks: [{ name: "launcher", status: "ok", message: "ok" }],
            } as never),
            connectSession: async () => {
                throw new CliError("E_STARTUP_TIMEOUT", "startup timed out", 3);
            },
        });
        assert.equal(code, 3);
        const parsed = JSON.parse(stdout.join(""));
        assert.equal(parsed.action, "install");
        assert.equal(parsed.postflight.status, "ok");
        assert.equal(parsed.indexStatus, "error");
        assert.equal(parsed.indexedRepository, null);
        assert.equal(parsed.indexError, "startup timed out");
        assert.match(stderr.join(""), /E_STARTUP_TIMEOUT startup timed out/);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test("runCli install --profile writes satori.toml at the enclosing Git root when invoked from a subdirectory", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-cli-install-profile-subdir-"));
    const homeDir = path.join(tempDir, "home");
    const repoDir = path.join(tempDir, "repo");
    const subDir = path.join(repoDir, "packages", "app");
    fs.mkdirSync(path.join(homeDir, ".codex"), { recursive: true });
    fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });
    fs.mkdirSync(subDir, { recursive: true });
    const stdout: string[] = [];
    const stderr: string[] = [];
    try {
        const code = await runCli(["install", "--client", "codex", "--reranker", "none", "--profile", "minimal"], {
            env: { ...process.env, HOME: homeDir, VOYAGEAI_API_KEY: "pa-test" },
            installRuntimeCommand: fakeInstallRuntimeCommand(homeDir),
            installPotionModelPath: "/tmp/satori-test-potion-model",
            installCbmExtendedPath: "/tmp/satori-test-cbm-extended",
            installLateOnAuthorityLoader: loadAcquisitionAuthority,
            cwd: subDir,
            writeStdout: (text) => stdout.push(text),
            writeStderr: (text) => stderr.push(text),
            installabilityVerifier: () => "@satori-code/mcp@0.12.0",
            installPreflightRunner: async () => ({
                runtimeEnvironment: { SATORI_RUNTIME_PROFILE: "offline", EMBEDDING_PROVIDER: "Potion", VECTOR_STORE_PROVIDER: "Native" },
            } as never),
            installPostflightRunner: async () => ({
                status: "ok",
                checks: [{ name: "launcher", status: "ok", message: "ok" }],
            } as never),
        });
        assert.equal(code, 0);
        assert.equal(fs.existsSync(path.join(repoDir, "satori.toml")), true);
        assert.equal(fs.existsSync(path.join(subDir, "satori.toml")), false);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});
