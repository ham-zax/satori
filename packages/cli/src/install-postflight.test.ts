import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { executeInstallCommand } from "./install.js";
import { runInstallPostflight, type InstallPostflightSession } from "./install-postflight.js";
import { CliError } from "./errors.js";
import { POTION_DIMENSION, POTION_MODEL_ID } from "./local-runtime-contract.js";

const TOOL_NAMES = [
    "manage_index",
    "search_codebase",
    "architecture_overview",
    "continue_search",
    "call_graph",
    "trace_path",
    "find_references",
    "detect_changes",
    "file_outline",
    "read_file",
    "list_codebases",
];

function writeOwnerRegistry(homeDir: string, owners: unknown[]): void {
    const filePath = path.join(homeDir, ".satori", "runtime-owner", "owners.json");
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify({ formatVersion: "v1", updatedAt: new Date(0).toISOString(), owners }), "utf8");
}

async function installFixture(homeDir: string) {
    return executeInstallCommand({
        kind: "install",
        client: "all",
        dryRun: false,
        runtime: "offline",
        reranker: "none",
    }, {
        homeDir,
        packageSpecifier: "@satori-code/mcp@4.11.17",
        runtimeCommand: { command: process.execPath, args: [path.join(homeDir, "runtime.js")] },
        potionAssetsRoot: path.join(homeDir, ".satori", "potion"),
        potionModelPath: path.join(homeDir, ".satori", "potion", "model"),
        preflightRunner: async () => ({
            runtimeEnvironment: Object.freeze({
                SATORI_RUNTIME_PROFILE: "offline",
                VECTOR_STORE_PROVIDER: "Native",
                SATORI_VECTOR_PATH: path.join(homeDir, ".satori", "vector", "native"),
                EMBEDDING_PROVIDER: "Potion",
                EMBEDDING_MODEL: POTION_MODEL_ID,
                EMBEDDING_OUTPUT_DIMENSION: String(POTION_DIMENSION),
                POTION_HELPER_PATH: path.join(homeDir, ".satori", "potion", "satori-potion"),
                POTION_MODEL_PATH: path.join(homeDir, ".satori", "potion", "model"),
            }),
        }),
    });
}

function createSession(homeDir: string, names = TOOL_NAMES): InstallPostflightSession {
    writeOwnerRegistry(homeDir, [{
        ownerId: "postflight-owner",
        pid: 202,
        ppid: 101,
        satoriVersion: "4.11.17",
    }]);
    return {
        launcherPid: 101,
        serverVersion: { name: "satori", version: "4.11.17" },
        listTools: async () => ({ tools: names.map((name) => ({ name })) }) as never,
        close: async () => writeOwnerRegistry(homeDir, []),
    };
}

test("install postflight verifies launcher, clients, tools, owner, config, and termination", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-postflight-ok-"));
    try {
        const installResult = await installFixture(homeDir);
        const result = await runInstallPostflight({
            installResult,
            homeDir,
            env: {
                SATORI_SESSION_ROOTS_JSON: JSON.stringify([homeDir]),
                SATORI_CODEMODE: "1",
                SATORI_TOOL_PROFILE: "compact",
            },
            startupTimeoutMs: 1_000,
            callTimeoutMs: 1_000,
            writeStderr: () => {},
            connectSession: async ({ command, args, env, cwd }) => {
                assert.equal(command, process.execPath);
                assert.equal(args[0], path.join(homeDir, ".satori", "bin", "satori-mcp.js"));
                assert.equal(cwd, path.dirname(args[0]));
                assert.equal(env.SATORI_SESSION_ROOTS_JSON, JSON.stringify([cwd]));
                assert.equal(env.SATORI_RUN_MODE, "postflight");
                assert.equal(env.SATORI_CODEMODE, "0");
                assert.equal(env.SATORI_SHARED_RUNTIME_DISABLE, "1");
                return createSession(homeDir);
            },
            isProcessLive: () => false,
            wait: async () => {},
        });

        assert.equal(result.status, "ok");
        assert.deepEqual(result.checks.map((check) => check.name), [
            "launcher",
            "client_configuration",
            "provider_configuration",
            "mcp_initialize",
            "tool_list",
            "runtime_owner",
            "termination",
        ]);
        assert.equal(result.checks.every((check) => check.status === "ok"), true);
    } finally {
        fs.rmSync(homeDir, { recursive: true, force: true });
    }
});

test("install postflight validates the installed profile over stale ambient providers", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-postflight-managed-profile-"));
    try {
        const baseInstallResult = await installFixture(homeDir);
        const installResult = {
            ...baseInstallResult,
            runtime: "offline" as const,
            runtimeEnvironment: Object.freeze({
                SATORI_RUNTIME_PROFILE: "offline",
                VECTOR_STORE_PROVIDER: "Native",
                SATORI_VECTOR_PATH: path.join(homeDir, ".satori", "vector", "native"),
                EMBEDDING_PROVIDER: "Potion",
                EMBEDDING_MODEL: POTION_MODEL_ID,
                EMBEDDING_OUTPUT_DIMENSION: String(POTION_DIMENSION),
                POTION_HELPER_PATH: path.join(homeDir, ".satori", "potion", "satori-potion"),
                POTION_MODEL_PATH: path.join(homeDir, ".satori", "potion", "model"),
            }),
        };
        const result = await runInstallPostflight({
            installResult,
            homeDir,
            env: {
                VOYAGEAI_API_KEY: "retained-but-disabled",
                MILVUS_ADDRESS: "stale-cloud-endpoint",
            },
            startupTimeoutMs: 1_000,
            callTimeoutMs: 1_000,
            writeStderr: () => {},
            connectSession: async () => createSession(homeDir),
            isProcessLive: () => false,
            wait: async () => {},
        });

        assert.equal(result.checks.find((check) => check.name === "provider_configuration")?.status, "ok");
    } finally {
        fs.rmSync(homeDir, { recursive: true, force: true });
    }
});

test("install postflight reports exact tool-list drift and still closes the session", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-postflight-tools-"));
    let closed = false;
    try {
        const installResult = await installFixture(homeDir);
        const session = createSession(homeDir, TOOL_NAMES.slice(0, -1));
        const result = await runInstallPostflight({
            installResult,
            homeDir,
            env: {},
            startupTimeoutMs: 1_000,
            callTimeoutMs: 1_000,
            writeStderr: () => {},
            connectSession: async () => ({
                ...session,
                close: async () => {
                    closed = true;
                    await session.close();
                },
            }),
            isProcessLive: () => false,
            wait: async () => {},
        });

        assert.equal(result.status, "error");
        assert.equal(result.checks.find((check) => check.name === "tool_list")?.status, "error");
        assert.equal(closed, true);
    } finally {
        fs.rmSync(homeDir, { recursive: true, force: true });
    }
});

test("install postflight preserves tool timeout code and proves owner cleanup", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-postflight-tool-timeout-"));
    try {
        const result = await runInstallPostflight({
            installResult: await installFixture(homeDir),
            homeDir,
            env: {},
            startupTimeoutMs: 1_000,
            callTimeoutMs: 1_000,
            writeStderr: () => {},
            connectSession: async () => {
                const session = createSession(homeDir);
                return {
                    ...session,
                    listTools: async () => {
                        throw new CliError("E_CALL_TIMEOUT", "timed out", 3);
                    },
                };
            },
            isProcessLive: () => false,
            wait: async () => {},
        });

        const toolCheck = result.checks.find((check) => check.name === "tool_list");
        assert.equal(toolCheck?.status, "error");
        assert.equal(toolCheck?.code, "E_CALL_TIMEOUT");
        assert.equal(result.checks.find((check) => check.name === "termination")?.status, "ok");
    } finally {
        fs.rmSync(homeDir, { recursive: true, force: true });
    }
});

test("install postflight preserves startup timeout code and verifies launcher exit", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-postflight-startup-timeout-"));
    try {
        const result = await runInstallPostflight({
            installResult: await installFixture(homeDir),
            homeDir,
            env: {},
            startupTimeoutMs: 1_000,
            callTimeoutMs: 1_000,
            writeStderr: () => {},
            connectSession: async (options) => {
                options.onLauncherStarted?.(303);
                throw new CliError("E_STARTUP_TIMEOUT", "timed out", 3);
            },
            isProcessLive: () => false,
            wait: async () => {},
        });

        const initializeCheck = result.checks.find((check) => check.name === "mcp_initialize");
        assert.equal(initializeCheck?.status, "error");
        assert.equal(initializeCheck?.code, "E_STARTUP_TIMEOUT");
        assert.equal(result.checks.find((check) => check.name === "termination")?.status, "ok");
    } finally {
        fs.rmSync(homeDir, { recursive: true, force: true });
    }
});

test("install postflight reports incomplete static config as a warning without provider calls", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-postflight-config-"));
    try {
        const baseInstallResult = await installFixture(homeDir);
        const result = await runInstallPostflight({
            installResult: {
                ...baseInstallResult,
                runtimeEnvironment: Object.freeze({
                    SATORI_RUNTIME_PROFILE: "offline",
                    VECTOR_STORE_PROVIDER: "Native",
                    EMBEDDING_PROVIDER: "Potion",
                }),
            },
            homeDir,
            env: {},
            startupTimeoutMs: 1_000,
            callTimeoutMs: 1_000,
            writeStderr: () => {},
            connectSession: async () => createSession(homeDir),
            isProcessLive: () => false,
            wait: async () => {},
        });

        assert.equal(result.status, "warning");
        assert.equal(result.checks.find((check) => check.name === "provider_configuration")?.status, "warning");
    } finally {
        fs.rmSync(homeDir, { recursive: true, force: true });
    }
});

test("install postflight identifies owner when launcher is direct node process (pid equals launcherPid)", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-postflight-direct-pid-"));
    try {
        const installResult = await installFixture(homeDir);
        const result = await runInstallPostflight({
            installResult,
            homeDir,
            env: {},
            startupTimeoutMs: 1_000,
            callTimeoutMs: 1_000,
            writeStderr: () => {},
            connectSession: async () => {
                writeOwnerRegistry(homeDir, [{
                    ownerId: "direct-node-owner",
                    pid: 101,
                    ppid: 50,
                    satoriVersion: "4.11.17",
                }]);
                return {
                    launcherPid: 101,
                    serverVersion: { name: "satori", version: "4.11.17" },
                    listTools: async () => ({ tools: TOOL_NAMES.map((name) => ({ name })) }) as never,
                    close: async () => writeOwnerRegistry(homeDir, []),
                };
            },
            isProcessLive: () => false,
            wait: async () => {},
        });

        assert.equal(result.status, "ok");
        const runtimeOwnerCheck = result.checks.find((check) => check.name === "runtime_owner");
        assert.equal(runtimeOwnerCheck?.status, "ok");
        const terminationCheck = result.checks.find((check) => check.name === "termination");
        assert.equal(terminationCheck?.status, "ok");
    } finally {
        fs.rmSync(homeDir, { recursive: true, force: true });
    }
});
