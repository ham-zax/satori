import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
    DoctorOptions,
    DoctorPackageVersion,
    type DoctorResult,
    resolveRuntimeVersionState,
    runDoctor,
} from "./doctor.js";
import { formatDoctorText } from "./doctor-format.js";
import { runCli } from "./index.js";
import type { ManagedClientConfigProof } from "./install.js";
import { buildLauncherScript } from "./managed-launcher-script.mjs";
import { LATEON_ACTIVATION_POLICY, LATEON_PROFILE_ID } from "./local-runtime-contract.js";

const successfulExecFileSync: NonNullable<DoctorOptions["execFileSyncImpl"]> = () => "0.0.0";

const fixedPackageVersions = (): DoctorPackageVersion[] => [
    { name: "@satori-code/cli", version: "0.4.15", source: "test" },
    { name: "@satori-code/mcp", version: "4.11.17", source: "test" },
    { name: "@satori-code/core", version: "1.6.12", source: "test" },
];

/** Isolate doctor from the operator machine's managed runtime-owner registries. */
const noRuntimeOwnersPath = path.join(os.tmpdir(), "satori-doctor-no-owners-registry.json");
const noDiagnosticsPath = path.join(os.tmpdir(), "satori-doctor-no-diagnostics.jsonl");
const noEnvHome = path.join(os.tmpdir(), "satori-doctor-no-env-home");

function baseDoctorOptions(overrides: DoctorOptions = {}): DoctorOptions {
    const { env: overrideEnv, ...rest } = overrides;
    return {
        execFileSyncImpl: successfulExecFileSync,
        resolvePackageVersions: fixedPackageVersions,
        runtimeOwnersPath: noRuntimeOwnersPath,
        diagnosticsPath: noDiagnosticsPath,
        mutationLeasesPath: null,
        managedLauncherPath: null,
        inspectManagedClients: () => [{
            client: "codex",
            configPath: "/tmp/config.toml",
            status: "ok",
            message: "codex config is current",
            usesManagedLauncher: false,
            runtimeEnvironment: Object.freeze({}),
        }],
        ...rest,
        env: { HOME: noEnvHome, ...overrideEnv },
    };
}

function managedLauncherClientProof(
    client: ManagedClientConfigProof["client"] = "opencode",
): ManagedClientConfigProof {
    return {
        client,
        configPath: `/tmp/${client}.config`,
        status: "ok",
        message: `${client} config points to the managed launcher`,
        usesManagedLauncher: true,
        runtimeEnvironment: Object.freeze({}),
    };
}

function assertManagedRuntimeSelectionUnavailable(
    result: DoctorResult,
    client: ManagedClientConfigProof["client"] = "opencode",
): void {
    const configuration = result.runtimeConfigurations?.find((candidate) => candidate.client === client);
    assert.deepEqual(configuration, {
        client,
        status: "needs_repair",
        source: "managed_launcher",
        profile: null,
        embeddingProvider: null,
        embeddingModel: null,
        embeddingDimension: null,
        rerankerProvider: null,
        rerankerProfile: null,
        vectorStore: null,
    });
}

function healthyEnv(): NodeJS.ProcessEnv {
    return {
        SATORI_RUNTIME_PROFILE: "offline",
        EMBEDDING_PROVIDER: "Potion",
        VECTOR_STORE_PROVIDER: "Native",
        POTION_HELPER_PATH: "/tmp/satori-potion",
        POTION_MODEL_PATH: "/tmp/satori-model",
    };
}

function runtimeOwner(overrides: Record<string, unknown>): Record<string, unknown> {
    return {
        ownerId: "owner",
        pid: 111,
        satoriVersion: "4.11.17",
        runtimeFingerprint: { schemaVersion: "hybrid_v3" },
        runtimeOwnerIdentityHash: "same-hash",
        configSource: "env",
        startedAt: "2026-07-10T00:00:00.000Z",
        lastSeenAt: "2026-07-10T00:00:00.000Z",
        processStartTime: "start-111",
        ...overrides,
    };
}

test("runDoctor reports local Potion + Native defaults and missing Potion artifact paths", async () => {
    const result = await runDoctor(baseDoctorOptions({
        nodeVersion: "v22.22.0",
        env: {},
    }));

    assert.equal(result.status, "error");
    assert.equal(result.checks.find((check) => check.name === "embedding_provider")?.message, "Codex: Embedding provider: Potion.");
    assert.equal(result.checks.find((check) => check.name === "embedding_dimension")?.message, "Codex: Embedding output dimension: 256.");
    assert.equal(result.checks.find((check) => check.name === "embedding_provider_env")?.status, "ok");
    assert.equal(result.checks.find((check) => check.name === "vector_store_provider")?.message, "Codex: Vector store provider: Native.");
    assert.equal(result.checks.find((check) => check.name === "vector_path")?.status, "ok");
    assert.equal(result.checks.find((check) => check.name === "potion_artifacts")?.status, "error");
});

test("runDoctor reports a missing Voyage key when Voyage reranking is selected and the private env file cannot be read", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-doctor-unreadable-env-"));
    try {
        fs.mkdirSync(path.join(tempDir, ".satori", ".env"), { recursive: true });
        const result = await runDoctor(baseDoctorOptions({
            env: {
                HOME: tempDir,
                SATORI_RERANKER_PROVIDER: "voyage",
                POTION_HELPER_PATH: "/tmp/satori-potion",
                POTION_MODEL_PATH: "/tmp/satori-model",
            },
        }));
        assert.equal(result.checks.find((check) => check.name === "reranker_api_key")?.status, "error");
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test("runDoctor reads a Voyage key from the private env file", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-doctor-voyage-env-file-"));
    try {
        const envPath = path.join(tempDir, ".satori", ".env");
        fs.mkdirSync(path.dirname(envPath), { recursive: true, mode: 0o700 });
        fs.writeFileSync(envPath, "VOYAGEAI_API_KEY=file-only-voyage-key\n", { mode: 0o600 });

        const result = await runDoctor(baseDoctorOptions({
            nodeVersion: "v22.22.0",
            env: { HOME: tempDir, VOYAGEAI_API_KEY: "" },
        }));

        assert.equal(result.checks.find((check) => check.name === "embedding_provider_env")?.status, "ok");
        assert.equal(result.nextSteps.some((step) => step.includes("VOYAGEAI_API_KEY")), false);
        assert.doesNotMatch(JSON.stringify(result), /file-only-voyage-key/);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test("runDoctor validates each configured client runtime instead of a shell-default runtime", async () => {
    const result = await runDoctor(baseDoctorOptions({
        env: {},
        inspectManagedClients: (): ManagedClientConfigProof[] => [
            {
                client: "codex",
                configPath: "/tmp/codex.toml",
                status: "error",
                message: "codex config uses a direct runtime",
                usesManagedLauncher: false,
                runtimeEnvironment: {
                    SATORI_RUNTIME_PROFILE: "offline",
                    VECTOR_STORE_PROVIDER: "Native",
                    EMBEDDING_PROVIDER: "Potion",
                    EMBEDDING_MODEL: "minishlab/potion-code-16M-v2@e9d2a44ca6a05ac6685f3b23709ea57eb7352d5b",
                    EMBEDDING_OUTPUT_DIMENSION: "256",
                    POTION_HELPER_PATH: "/tmp/potion-helper",
                    POTION_MODEL_PATH: "/tmp/potion-model",
                },
            },
            {
                client: "opencode",
                configPath: "/tmp/opencode.json",
                status: "error",
                message: "opencode config uses a direct runtime",
                usesManagedLauncher: false,
                runtimeEnvironment: {
                    SATORI_RUNTIME_PROFILE: "offline",
                    VECTOR_STORE_PROVIDER: "Native",
                    EMBEDDING_PROVIDER: "Potion",
                    EMBEDDING_MODEL: "minishlab/potion-code-16M-v2@e9d2a44ca6a05ac6685f3b23709ea57eb7352d5b",
                    EMBEDDING_OUTPUT_DIMENSION: "256",
                    POTION_HELPER_PATH: "/tmp/potion-helper",
                    POTION_MODEL_PATH: "/tmp/potion-model",
                    SATORI_RERANKER_PROVIDER: "voyage",
                    VOYAGEAI_API_KEY: "pa-client-owned",
                },
            },
        ],
    }));

    assert.match(
        result.checks.find((check) => check.name === "client_runtime_codex")?.message || "",
        /Codex: offline · Potion/,
    );
    assert.match(
        result.checks.find((check) => check.name === "client_runtime_opencode")?.message || "",
        /OpenCode: offline · Potion/,
    );
    assert.deepEqual(
        result.runtimeConfigurations?.map((configuration) => ({
            client: configuration.client,
            status: configuration.status,
            source: configuration.source,
            profile: configuration.profile,
            provider: configuration.embeddingProvider,
            model: configuration.embeddingModel,
            dimension: configuration.embeddingDimension,
            reranker: configuration.rerankerProvider,
            store: configuration.vectorStore,
        })),
        [
            {
                client: "codex",
                status: "needs_repair",
                source: "client_configuration",
                profile: "offline",
                provider: "Potion",
                model: "minishlab/potion-code-16M-v2@e9d2a44ca6a05ac6685f3b23709ea57eb7352d5b",
                dimension: "256",
                reranker: "none",
                store: "Native",
            },
            {
                client: "claude",
                status: "not_configured",
                source: null,
                profile: null,
                provider: null,
                model: null,
                dimension: null,
                reranker: null,
                store: null,
            },
            {
                client: "opencode",
                status: "needs_repair",
                source: "client_configuration",
                profile: "offline",
                provider: "Potion",
                model: "minishlab/potion-code-16M-v2@e9d2a44ca6a05ac6685f3b23709ea57eb7352d5b",
                dimension: "256",
                reranker: "voyage",
                store: "Native",
            },
            {
                client: "agy",
                status: "not_configured",
                source: null,
                profile: null,
                provider: null,
                model: null,
                dimension: null,
                reranker: null,
                store: null,
            },
            {
                client: "cursor",
                status: "not_configured",
                source: null,
                profile: null,
                provider: null,
                model: null,
                dimension: null,
                reranker: null,
                store: null,
            },
            {
                client: "vscode",
                status: "not_configured",
                source: null,
                profile: null,
                provider: null,
                model: null,
                dimension: null,
                reranker: null,
                store: null,
            },
            {
                client: "windsurf",
                status: "not_configured",
                source: null,
                profile: null,
                provider: null,
                model: null,
                dimension: null,
                reranker: null,
                store: null,
            },
            {
                client: "pi",
                status: "not_configured",
                source: null,
                profile: null,
                provider: null,
                model: null,
                dimension: null,
                reranker: null,
                store: null,
            },
        ],
    );
    assert.equal(result.checks.find((check) => check.name === "embedding_provider_env")?.status, "ok");
    assert.equal(result.nextSteps.some((step) => step.includes("VOYAGEAI_API_KEY")), false);
    assert.equal(result.nextSteps.some((step) => step.includes("install --client codex")), true);
    assert.equal(result.nextSteps.some((step) => step.includes("install --client opencode")), true);
    assert.equal(result.checks.some((check) => (
        check.name === "offline_execution_invariant_codex" && check.status === "ok"
    )), true);
});

test("runDoctor does not synthesize runtime values for an unreadable client configuration", async () => {
    const result = await runDoctor(baseDoctorOptions({
        env: {
            EMBEDDING_PROVIDER: "VoyageAI",
            EMBEDDING_MODEL: "shell-model-must-not-be-reported",
            VOYAGEAI_API_KEY: "shell-key-must-not-create-authority",
        },
        inspectManagedClients: () => [{
            client: "opencode",
            configPath: "/tmp/malformed-opencode.json",
            status: "error",
            message: "opencode config could not be parsed",
            usesManagedLauncher: undefined,
            runtimeEnvironment: undefined,
        }],
    }));

    const configuration = result.runtimeConfigurations?.find((candidate) => candidate.client === "opencode");
    assert.deepEqual(configuration, {
        client: "opencode",
        status: "needs_repair",
        source: "unknown",
        profile: null,
        embeddingProvider: null,
        embeddingModel: null,
        embeddingDimension: null,
        rerankerProvider: null,
        rerankerProfile: null,
        vectorStore: null,
    });
    assert.equal(result.checks.some((check) => check.name === "client_runtime_opencode"), false);
    assert.equal(result.checks.some((check) => check.name === "embedding_model"), false);
});

test("runDoctor excludes path-shaped model values and controls from structured runtime rows", async () => {
    const result = await runDoctor(baseDoctorOptions({
        env: {},
        inspectManagedClients: () => [{
            client: "opencode",
            configPath: "/tmp/opencode.json",
            status: "error",
            message: "opencode config uses a direct runtime",
            usesManagedLauncher: false,
            runtimeEnvironment: {
                SATORI_RUNTIME_PROFILE: "offline\n",
                VECTOR_STORE_PROVIDER: "Native\u001b[31m",
                EMBEDDING_PROVIDER: "Potion",
                EMBEDDING_MODEL: "/home/test/models/private-model.onnx",
                EMBEDDING_OUTPUT_DIMENSION: "256",
                POTION_HELPER_PATH: "/tmp/potion-helper",
                POTION_MODEL_PATH: "/tmp/potion-model",
            },
        }],
    }));

    const configuration = result.runtimeConfigurations?.find((candidate) => candidate.client === "opencode");
    assert.equal(configuration?.status, "needs_repair");
    assert.equal(configuration?.source, "client_configuration");
    assert.equal(configuration?.profile, "offline");
    assert.equal(configuration?.embeddingProvider, "Potion");
    assert.equal(configuration?.embeddingModel, null);
    assert.equal(configuration?.embeddingDimension, "256");
    assert.equal(configuration?.vectorStore, "Native");
    const serializedConfiguration = JSON.stringify(configuration);
    assert.doesNotMatch(serializedConfiguration, /private-model/);
    assert.equal(serializedConfiguration.includes("\u001b"), false);
    assert.equal(serializedConfiguration.includes("\n"), false);
    const text = formatDoctorText(result, { verbose: false });
    const table = text.slice(
        text.indexOf("Applied runtime configuration:"),
        text.indexOf("\nProblems"),
    );
    assert.match(table, /Potion \/ —/);
    assert.doesNotMatch(table, /private-model/);
    assert.equal(table.includes("\u001b[31m"), false);
});

test("runDoctor does not echo invalid categorical values or home-relative model paths", async () => {
    const result = await runDoctor(baseDoctorOptions({
        env: {},
        inspectManagedClients: () => [{
            client: "opencode",
            configPath: "/tmp/opencode.json",
            status: "error",
            message: "opencode config contains invalid runtime values",
            usesManagedLauncher: false,
            runtimeEnvironment: {
                SATORI_RUNTIME_PROFILE: "/home/test/private/profile",
                EMBEDDING_PROVIDER: "/home/test/private/provider",
                EMBEDDING_MODEL: "~/private/models/model.onnx",
                EMBEDDING_OUTPUT_DIMENSION: "/home/test/private/dimension",
                SATORI_RERANKER_PROVIDER: "/home/test/private/reranker",
                VECTOR_STORE_PROVIDER: "/home/test/private/store",
            },
        }],
    }));

    const configuration = result.runtimeConfigurations?.find((candidate) => candidate.client === "opencode");
    assert.deepEqual(configuration, {
        client: "opencode",
        status: "needs_repair",
        source: "client_configuration",
        profile: null,
        embeddingProvider: null,
        embeddingModel: null,
        embeddingDimension: null,
        rerankerProvider: null,
        rerankerProfile: null,
        vectorStore: null,
    });
    assert.doesNotMatch(JSON.stringify(configuration), /\/home\/test|~\/private/);
});

test("runDoctor includes a privacy-safe summary of local CLI diagnostics", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-doctor-diagnostics-"));
    const diagnosticsPath = path.join(tempDir, "events.jsonl");
    try {
        fs.writeFileSync(diagnosticsPath, `${JSON.stringify({
            schemaVersion: "v1",
            kind: "tool_call",
            tool: "search_codebase",
            durationMs: 12,
            outcome: "ok",
            resultCount: 2,
            warningCodes: ["RERANKER_FAILED"],
            fallbackUsed: true,
        })}\n`);
        const result = await runDoctor(baseDoctorOptions({
            env: healthyEnv(),
            diagnosticsPath,
        }));

        assert.equal(result.localDiagnostics.eventsRead, 1);
        assert.equal(result.localDiagnostics.totalDurationMs, 12);
        assert.deepEqual(result.localDiagnostics.warningCodes, [{ code: "RERANKER_FAILED", count: 1 }]);
        assert.doesNotMatch(JSON.stringify(result.localDiagnostics), /events\.jsonl|satori-doctor-diagnostics/);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test("runDoctor treats whitespace-only Voyage reranker key as incomplete", async () => {
    const result = await runDoctor(baseDoctorOptions({
        nodeVersion: "v22.22.0",
        env: {
            SATORI_RUNTIME_PROFILE: "offline",
            EMBEDDING_PROVIDER: "Potion",
            VECTOR_STORE_PROVIDER: "Native",
            POTION_HELPER_PATH: "/tmp/satori-potion",
            POTION_MODEL_PATH: "/tmp/satori-model",
            SATORI_RERANKER_PROVIDER: "voyage",
            VOYAGEAI_API_KEY: "   ",
        },
    }));

    assert.equal(result.status, "error");
    assert.match(
        result.checks.find((check) => check.name === "reranker_api_key")?.message || "",
        /VOYAGEAI_API_KEY/i,
    );
});

test("runDoctor proves the selected offline backend and execution invariant", async () => {
    const result = await runDoctor(baseDoctorOptions({
        nodeVersion: "v22.22.0",
        env: {
            HOME: "/tmp/satori-offline-doctor",
            SATORI_RUNTIME_PROFILE: "offline",
            VECTOR_STORE_PROVIDER: "Native",
            EMBEDDING_PROVIDER: "Potion",
            EMBEDDING_OUTPUT_DIMENSION: "256",
            POTION_HELPER_PATH: "/tmp/satori-offline-doctor/potion/satori-potion",
            POTION_MODEL_PATH: "/tmp/satori-offline-doctor/potion/model",
            VOYAGEAI_API_KEY: "retained-but-disabled",
        },
    }));

    assert.equal(result.status, "ok");
    assert.equal(result.checks.find((check) => check.name === "offline_execution_invariant")?.status, "ok");
});

test("ordinary doctor leaves an empty home directory unchanged", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-doctor-read-only-"));
    try {
        const before = fs.readdirSync(homeDir);
        await runDoctor(baseDoctorOptions({
            env: {
                HOME: homeDir,
                SATORI_RUNTIME_PROFILE: "connected",
                VECTOR_STORE_PROVIDER: "Native",
                EMBEDDING_PROVIDER: "VoyageAI",
                VOYAGEAI_API_KEY: "test-only",
            },
        }));
        assert.deepEqual(fs.readdirSync(homeDir), before);
    } finally {
        fs.rmSync(homeDir, { recursive: true, force: true });
    }
});

test("runDoctor uses installer-owned launcher settings over stale ambient providers", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-doctor-managed-profile-"));
    const packageRoot = path.join(tempDir, ".satori", "mcp-runtime", "node_modules", "@satori-code", "mcp");
    const target = path.join(packageRoot, "dist", "index.js");
    const launcherPath = path.join(tempDir, "satori-mcp.js");
    try {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, "// runtime");
        fs.writeFileSync(path.join(packageRoot, "package.json"), JSON.stringify({
            name: "@satori-code/mcp",
            version: "4.11.17",
        }));
        fs.mkdirSync(path.join(tempDir, ".satori", "mcp-runtime", "node_modules", "@satori-code", "core"), { recursive: true });
        fs.writeFileSync(path.join(tempDir, ".satori", "mcp-runtime", "node_modules", "@satori-code", "core", "package.json"), JSON.stringify({
            name: "@satori-code/core",
            version: "1.6.12",
        }));
        fs.writeFileSync(launcherPath, buildLauncherScript({
            command: process.execPath,
            args: [target],
            managedEnv: {
                SATORI_RUNTIME_PROFILE: "offline",
                VECTOR_STORE_PROVIDER: "Native",
                SATORI_VECTOR_PATH: path.join(tempDir, "native"),
                EMBEDDING_PROVIDER: "Potion",
                EMBEDDING_OUTPUT_DIMENSION: "256",
                POTION_HELPER_PATH: path.join(tempDir, "potion", "satori-potion"),
                POTION_MODEL_PATH: path.join(tempDir, "potion", "model"),
            },
        }));

        const result = await runDoctor(baseDoctorOptions({
            env: {
                HOME: tempDir,
                VOYAGEAI_API_KEY: "retained-but-disabled",
                VECTOR_STORE_PROVIDER: "Milvus",
                MILVUS_ADDRESS: "stale-cloud-endpoint",
            },
            managedLauncherPath: launcherPath,
            inspectManagedClients: () => [managedLauncherClientProof()],
            loadManagedNativeVectorDb: async () => undefined,
            execFileSyncImpl: () => { throw new Error("npm should not be queried for an installed runtime"); },
        }));

        assert.equal(result.status, "ok");
        assert.equal(result.checks.find((check) => check.name === "runtime_profile")?.message, "OpenCode: Runtime profile: offline.");
        assert.equal(result.checks.find((check) => check.name === "vector_store_provider")?.message, "OpenCode: Vector store provider: Native.");
        assert.equal(result.checks.find((check) => check.name === "embedding_provider")?.message, "OpenCode: Embedding provider: Potion.");
        assert.equal(result.checks.find((check) => check.name === "offline_execution_invariant")?.status, "ok");
        assert.equal(result.checks.find((check) => check.name === "npm_package_access"), undefined);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test("runDoctor surfaces the installer-bound LateOn activation policy", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-doctor-lateon-policy-"));
    const packageRoot = path.join(tempDir, ".satori", "mcp-runtime", "node_modules", "@satori-code", "mcp");
    const target = path.join(packageRoot, "dist", "index.js");
    const launcherPath = path.join(tempDir, "satori-mcp.js");
    try {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, "// runtime");
        fs.writeFileSync(path.join(packageRoot, "package.json"), JSON.stringify({
            name: "@satori-code/mcp",
            version: "4.11.17",
        }));
        fs.mkdirSync(path.join(tempDir, ".satori", "mcp-runtime", "node_modules", "@satori-code", "core"), { recursive: true });
        fs.writeFileSync(path.join(tempDir, ".satori", "mcp-runtime", "node_modules", "@satori-code", "core", "package.json"), JSON.stringify({
            name: "@satori-code/core",
            version: "1.6.12",
        }));
        fs.writeFileSync(launcherPath, buildLauncherScript({
            command: process.execPath,
            args: [target],
            managedEnv: {
                SATORI_RUNTIME_PROFILE: "offline",
                VECTOR_STORE_PROVIDER: "Native",
                SATORI_VECTOR_PATH: path.join(tempDir, "native"),
                EMBEDDING_PROVIDER: "Potion",
                POTION_HELPER_PATH: path.join(tempDir, "potion", "satori-potion"),
                POTION_MODEL_PATH: path.join(tempDir, "potion", "model"),
                SATORI_RERANKER_PROVIDER: "lateon",
                SATORI_LATEON_MODEL_PATH: path.join(tempDir, "lateon-model"),
                SATORI_LATEON_PROFILE: LATEON_PROFILE_ID,
                SATORI_LATEON_ACTIVATION_POLICY: LATEON_ACTIVATION_POLICY,
            },
        }));

        const result = await runDoctor(baseDoctorOptions({
            env: {
                HOME: tempDir,
                VOYAGEAI_API_KEY: "retained-but-disabled",
            },
            managedLauncherPath: launcherPath,
            inspectManagedClients: () => [managedLauncherClientProof()],
            loadManagedNativeVectorDb: async () => undefined,
        }));

        assert.equal(result.status, "ok");
        const policy = result.checks.find((check) => check.name === "lateon_activation_policy");
        assert.equal(policy?.status, "ok");
        assert.equal(policy?.message, `OpenCode: LateOn activation policy: ${LATEON_ACTIVATION_POLICY}.`);
        assert.equal(
            result.checks.find((check) => check.name === "reranker_provider")?.status,
            "ok",
        );
        assert.equal(
            result.runtimeConfigurations?.find((configuration) => configuration.client === "opencode")?.rerankerProfile,
            LATEON_PROFILE_ID,
        );
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test("runDoctor flags a managed launcher whose LateOn activation policy contradicts its profile", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-doctor-lateon-policy-mismatch-"));
    const packageRoot = path.join(tempDir, ".satori", "mcp-runtime", "node_modules", "@satori-code", "mcp");
    const target = path.join(packageRoot, "dist", "index.js");
    const launcherPath = path.join(tempDir, "satori-mcp.js");
    try {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, "// runtime");
        fs.writeFileSync(path.join(packageRoot, "package.json"), JSON.stringify({
            name: "@satori-code/mcp",
            version: "4.11.17",
        }));
        fs.writeFileSync(launcherPath, buildLauncherScript({
            command: process.execPath,
            args: [target],
            managedEnv: {
                SATORI_RUNTIME_PROFILE: "offline",
                VECTOR_STORE_PROVIDER: "Native",
                SATORI_VECTOR_PATH: path.join(tempDir, "native"),
                EMBEDDING_PROVIDER: "Potion",
                POTION_HELPER_PATH: path.join(tempDir, "potion", "satori-potion"),
                POTION_MODEL_PATH: path.join(tempDir, "potion", "model"),
                SATORI_RERANKER_PROVIDER: "lateon",
                SATORI_LATEON_MODEL_PATH: path.join(tempDir, "lateon-model"),
                SATORI_LATEON_PROFILE: "lateon_projection_v2_d16_v1",
                SATORI_LATEON_ACTIVATION_POLICY: LATEON_ACTIVATION_POLICY,
            },
        }));

        const result = await runDoctor(baseDoctorOptions({
            env: {
                HOME: tempDir,
                VOYAGEAI_API_KEY: "retained-but-disabled",
            },
            managedLauncherPath: launcherPath,
            inspectManagedClients: () => [managedLauncherClientProof()],
            loadManagedNativeVectorDb: async () => undefined,
        }));

        const policy = result.checks.find((check) => check.name === "lateon_activation_policy");
        assert.equal(policy?.status, "error");
        assert.match(
            policy?.message || "",
            new RegExp(`requires SATORI_LATEON_PROFILE=${LATEON_PROFILE_ID}; received lateon_projection_v2_d16_v1`),
        );
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test("runDoctor accepts an active v6 D128 managed runtime when its installed MCP package ships v6 D128 assets", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-doctor-v6-d128-installed-"));
    const packageRoot = path.join(tempDir, ".satori", "mcp-runtime", "node_modules", "@satori-code", "mcp");
    const target = path.join(packageRoot, "dist", "index.js");
    const launcherPath = path.join(tempDir, "satori-mcp.js");
    try {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.mkdirSync(path.join(packageRoot, "assets", "lateon"), { recursive: true });
        fs.writeFileSync(target, "// runtime");
        fs.writeFileSync(path.join(packageRoot, "package.json"), JSON.stringify({
            name: "@satori-code/mcp",
            version: "0.16.0",
        }));
        fs.writeFileSync(
            path.join(packageRoot, "assets", "lateon", "runtime-profile-v6-d128.json"),
            JSON.stringify({ schemaVersion: "satori_lateon_runtime_profile_v6" }),
        );
        fs.mkdirSync(path.join(tempDir, ".satori", "mcp-runtime", "node_modules", "@satori-code", "core"), { recursive: true });
        fs.writeFileSync(path.join(tempDir, ".satori", "mcp-runtime", "node_modules", "@satori-code", "core", "package.json"), JSON.stringify({
            name: "@satori-code/core",
            version: "0.15.0",
        }));
        fs.writeFileSync(launcherPath, buildLauncherScript({
            command: process.execPath,
            args: [target],
            managedEnv: {
                SATORI_RUNTIME_PROFILE: "offline",
                VECTOR_STORE_PROVIDER: "Native",
                SATORI_VECTOR_PATH: path.join(tempDir, "native"),
                EMBEDDING_PROVIDER: "Potion",
                POTION_HELPER_PATH: path.join(tempDir, "potion", "satori-potion"),
                POTION_MODEL_PATH: path.join(tempDir, "potion", "model"),
                SATORI_RERANKER_PROVIDER: "lateon",
                SATORI_LATEON_MODEL_PATH: path.join(tempDir, "lateon-model"),
                SATORI_LATEON_PROFILE: "lateon_offline_quality_projection_v6_d128_v1",
                SATORI_LATEON_ACTIVATION_POLICY: "lateon_context_v6_d128_owner_default_v1",
            },
        }));

        const directD24Proof = {
            client: "codex" as const,
            configPath: path.join(tempDir, "codex.toml"),
            status: "ok" as const,
            message: "Direct D24 client configuration.",
            usesManagedLauncher: false,
            runtimeEnvironment: {
                SATORI_RUNTIME_PROFILE: "offline",
                VECTOR_STORE_PROVIDER: "Native",
                SATORI_VECTOR_PATH: path.join(tempDir, "native-direct"),
                EMBEDDING_PROVIDER: "Potion",
                POTION_HELPER_PATH: path.join(tempDir, "potion", "satori-potion"),
                POTION_MODEL_PATH: path.join(tempDir, "potion", "model"),
                SATORI_RERANKER_PROVIDER: "lateon",
                SATORI_LATEON_MODEL_PATH: path.join(tempDir, "lateon-model"),
                SATORI_LATEON_PROFILE: "lateon_offline_quality_projection_v7_d24",
                SATORI_LATEON_ACTIVATION_POLICY: "lateon_context_v7_d24_owner_default",
            },
        };
        const result = await runDoctor(baseDoctorOptions({
            env: { HOME: tempDir },
            managedLauncherPath: launcherPath,
            inspectManagedClients: () => [managedLauncherClientProof(), directD24Proof],
            loadManagedNativeVectorDb: async () => undefined,
        }));

        const policy = result.checks.find((check) => check.name === "lateon_activation_policy");
        assert.equal(policy?.status, "ok");
        assert.equal(
            result.runtimeConfigurations?.find((configuration) => configuration.client === "opencode")?.rerankerProfile,
            "lateon_offline_quality_projection_v6_d128_v1",
        );
        assert.equal(
            result.runtimeConfigurations?.find((configuration) => configuration.client === "codex")?.rerankerProfile,
            "lateon_offline_quality_projection_v7_d24",
        );
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test("runDoctor includes the model for a Voyage reranker", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-doctor-voyage-reranker-"));
    try {
        const result = await runDoctor(baseDoctorOptions({
            env: { HOME: tempDir, VOYAGEAI_API_KEY: "" },
            inspectManagedClients: () => [{
                client: "codex",
                configPath: path.join(tempDir, "codex.toml"),
                status: "ok",
                message: "codex config uses a direct runtime",
                usesManagedLauncher: false,
                runtimeEnvironment: Object.freeze({
                    SATORI_RUNTIME_PROFILE: "connected",
                    VECTOR_STORE_PROVIDER: "Milvus",
                    MILVUS_ADDRESS: "localhost:19530",
                    EMBEDDING_PROVIDER: "VoyageAI",
                    EMBEDDING_MODEL: "voyage-code-3",
                    EMBEDDING_OUTPUT_DIMENSION: "1024",
                    SATORI_RERANKER_PROVIDER: "voyage",
                }),
            }],
        }));

        const configuration = result.runtimeConfigurations?.find((entry) => entry.client === "codex");
        assert.equal(configuration?.rerankerProvider, "voyage");
        assert.equal(configuration?.rerankerModel, "rerank-3-lite");
        assert.equal(Object.prototype.hasOwnProperty.call(configuration ?? {}, "rerankerModel"), true);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test("runDoctor rejects unsupported embedding providers", async () => {
    const result = await runDoctor(baseDoctorOptions({
        nodeVersion: "v22.22.0",
        env: {
            EMBEDDING_PROVIDER: "Typo",
            VOYAGEAI_API_KEY: "pa-test",
            VECTOR_STORE_PROVIDER: "Native",
        },
    }));

    assert.equal(result.status, "error");
    const providerCheck = result.checks.find((check) => check.name === "embedding_provider");
    assert.equal(providerCheck?.status, "error");
    assert.match(providerCheck?.message || "", /Use Potion/);
    assert.equal(result.checks.find((check) => check.name === "embedding_model"), undefined);
    assert.equal(result.checks.find((check) => check.name === "embedding_dimension"), undefined);
    assert.equal(result.checks.find((check) => check.name === "embedding_provider_env"), undefined);
    assert.equal(result.nextSteps.some((step) => step.includes("VOYAGEAI_API_KEY")), false);
});

test("runDoctor enforces the CLI package's minimum Node version", async () => {
    for (const [nodeVersion, expectedStatus] of [
        ["v20.19.0", "error"],
        ["v22.12.0", "error"],
        ["v22.13.0", "error"],
        ["v22.21.0", "error"],
        ["v22.22.0", "ok"],
        ["v24.0.0", "ok"],
    ] as const) {
        const result = await runDoctor(baseDoctorOptions({ nodeVersion, env: healthyEnv() }));
        const check = result.checks.find((entry) => entry.name === "node_version");
        assert.equal(check?.status, expectedStatus, nodeVersion);
        assert.match(check?.message || "", /22\.22\.0/);
    }
});

test("runDoctor reports Satori package version set and independent-version policy", async () => {
    const result = await runDoctor(baseDoctorOptions({
        nodeVersion: "v22.22.0",
        env: {
            VOYAGEAI_API_KEY: "pa-test",
            VECTOR_STORE_PROVIDER: "Milvus",
            MILVUS_ADDRESS: "localhost:19530",
        },
    }));

    assert.equal(result.packageVersions.length, 3);
    assert.deepEqual(
        result.packageVersions.map((entry) => `${entry.name}@${entry.version}`),
        [
            "@satori-code/cli@0.4.15",
            "@satori-code/mcp@4.11.17",
            "@satori-code/core@1.6.12",
        ],
    );
    assert.match(result.packageVersionNote, /independent package versions/i);
    assert.equal(result.checks.find((check) => check.name === "package_version_cli")?.message, "CLI package: @satori-code/cli@0.4.15");
    assert.equal(result.checks.find((check) => check.name === "package_version_mcp")?.message, "CLI release MCP target: @satori-code/mcp@4.11.17");
    assert.equal(result.checks.find((check) => check.name === "package_version_core")?.message, "CLI release Core target: @satori-code/core@1.6.12");
    assert.equal(result.checks.find((check) => check.name === "package_version_policy")?.status, "ok");
});

test("runDoctor warns when a package version cannot be resolved", async () => {
    const result = await runDoctor(baseDoctorOptions({
        nodeVersion: "v22.22.0",
        env: healthyEnv(),
        resolvePackageVersions: () => [
            { name: "@satori-code/cli", version: "0.4.15", source: "test" },
            { name: "@satori-code/mcp", version: null, source: "unresolved" },
            { name: "@satori-code/core", version: "1.6.12", source: "test" },
        ],
    }));

    assert.equal(result.status, "warning");
    assert.equal(result.checks.find((check) => check.name === "package_version_mcp")?.status, "warning");
});

test("runDoctor errors when multiple live Satori MCP package versions are registered", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-doctor-owners-"));
    const ownersPath = path.join(tempDir, "owners.json");
    try {
        fs.writeFileSync(ownersPath, JSON.stringify({
            formatVersion: "v1",
            updatedAt: new Date().toISOString(),
            owners: [
                {
                    ownerId: "a",
                    pid: 111,
                    satoriVersion: "4.11.13",
                    runtimeFingerprint: {},
                    runtimeOwnerIdentityHash: "hash-a",
                    configSource: "env",
                    startedAt: new Date().toISOString(),
                    lastSeenAt: new Date().toISOString(),
                },
                {
                    ownerId: "b",
                    pid: 222,
                    satoriVersion: "4.11.14",
                    runtimeFingerprint: {},
                    runtimeOwnerIdentityHash: "hash-b",
                    configSource: "env",
                    startedAt: new Date().toISOString(),
                    lastSeenAt: new Date().toISOString(),
                },
            ],
        }), "utf8");

        const result = await runDoctor(baseDoctorOptions({
            nodeVersion: "v22.22.0",
            env: {
                VOYAGEAI_API_KEY: "pa-test",
                VECTOR_STORE_PROVIDER: "Milvus",
                MILVUS_ADDRESS: "localhost:19530",
            },
            runtimeOwnersPath: ownersPath,
            isProcessLive: (pid) => pid === 111 || pid === 222,
        }));

        assert.equal(result.status, "error");
        const ownersCheck = result.checks.find((check) => check.name === "runtime_owners");
        assert.equal(ownersCheck?.status, "error");
        assert.match(ownersCheck?.message || "", /4\.11\.13/);
        assert.match(ownersCheck?.message || "", /4\.11\.14/);
        assert.match(ownersCheck?.message || "", /runtime_owner_conflict/);
        assert.equal(
            result.nextSteps.some((step) => /Stop extra Satori MCP|single version|4\.11/.test(step)),
            true,
        );
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test("runDoctor errors when a live runtime version differs from the expected MCP version", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-doctor-stale-owner-"));
    const ownersPath = path.join(tempDir, "owners.json");
    try {
        fs.writeFileSync(ownersPath, JSON.stringify({
            formatVersion: "v1",
            owners: [runtimeOwner({ satoriVersion: "4.11.15" })],
        }));

        const result = await runDoctor(baseDoctorOptions({
            env: healthyEnv(),
            runtimeOwnersPath: ownersPath,
            inspectProcess: (pid) => ({ pid, processStartTime: "start-111" }),
        }));

        const check = result.checks.find((entry) => entry.name === "runtime_owners");
        assert.equal(check?.status, "error");
        assert.match(check?.message || "", /expected MCP version 4\.11\.17/);
        assert.match(check?.message || "", /pid=111.*4\.11\.15/);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test("runDoctor errors on same-version runtime identity conflicts", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-doctor-identity-owner-"));
    const ownersPath = path.join(tempDir, "owners.json");
    try {
        fs.writeFileSync(ownersPath, JSON.stringify({
            formatVersion: "v1",
            owners: [
                runtimeOwner({ ownerId: "a", pid: 111, processStartTime: "start-111" }),
                runtimeOwner({
                    ownerId: "b",
                    pid: 222,
                    processStartTime: "start-222",
                    runtimeOwnerIdentityHash: "different-hash",
                    runtimeFingerprint: { schemaVersion: "dense_v2" },
                }),
            ],
        }));

        const result = await runDoctor(baseDoctorOptions({
            env: healthyEnv(),
            runtimeOwnersPath: ownersPath,
            inspectProcess: (pid) => ({ pid, processStartTime: `start-${pid}` }),
        }));

        const check = result.checks.find((entry) => entry.name === "runtime_owners");
        assert.equal(check?.status, "error");
        assert.match(check?.message || "", /runtime fingerprint/);
        assert.match(check?.message || "", /config identity hash/);
        assert.match(check?.message || "", /runtime_owner_conflict/);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test("runDoctor inspects the Native runtime-owner registry cleanly", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-doctor-owner-domains-"));
    const ownerRegistryPath = path.join(tempDir, ".satori", "runtime-owner", "owners.json");
    try {
        fs.mkdirSync(path.dirname(ownerRegistryPath), { recursive: true });
        fs.writeFileSync(ownerRegistryPath, JSON.stringify({
            formatVersion: "v1",
            owners: [runtimeOwner({
                ownerId: "native",
                pid: 111,
                processStartTime: "start-111",
                runtimeFingerprint: { schemaVersion: "hybrid_v3", vectorStoreProvider: "Native" },
                runtimeOwnerIdentityHash: "native-hash",
            })],
        }));

        const result = await runDoctor(baseDoctorOptions({
            env: { ...healthyEnv(), HOME: tempDir },
            runtimeOwnersPath: undefined,
            inspectProcess: (pid) => ({ pid, processStartTime: `start-${pid}` }),
        }));

        const ownerChecks = result.checks.filter((entry) => entry.name === "runtime_owners");
        assert.equal(ownerChecks.length, 1);
        assert.equal(ownerChecks[0]?.status, "ok");
        assert.equal(ownerChecks[0]?.message.includes(ownerRegistryPath), true);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test("runDoctor reports a corrupt runtime-owner registry", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-doctor-owner-corrupt-domain-"));
    const ownerRegistryPath = path.join(tempDir, ".satori", "runtime-owner", "owners.json");
    try {
        fs.mkdirSync(path.dirname(ownerRegistryPath), { recursive: true });
        fs.writeFileSync(ownerRegistryPath, "{not-json", "utf8");

        const result = await runDoctor(baseDoctorOptions({
            env: { ...healthyEnv(), HOME: tempDir },
            runtimeOwnersPath: undefined,
            inspectProcess: (pid) => ({ pid, processStartTime: `start-${pid}` }),
        }));

        const ownerChecks = result.checks.filter((entry) => entry.name === "runtime_owners");
        assert.equal(ownerChecks.length, 1);
        assert.equal(ownerChecks[0]?.status, "warning");
        assert.match(ownerChecks[0]?.message || "", /Could not parse.*runtime owner registry/);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test("runDoctor rejects reused owner pids when process-start evidence differs", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-doctor-owner-start-"));
    const ownersPath = path.join(tempDir, "owners.json");
    try {
        fs.writeFileSync(ownersPath, JSON.stringify({
            formatVersion: "v1",
            owners: [runtimeOwner({ processStartTime: "old-start" })],
        }));

        const result = await runDoctor(baseDoctorOptions({
            env: healthyEnv(),
            runtimeOwnersPath: ownersPath,
            inspectProcess: (pid) => ({ pid, processStartTime: "new-start" }),
        }));

        const check = result.checks.find((entry) => entry.name === "runtime_owners");
        assert.equal(check?.status, "warning");
        assert.match(check?.message || "", /stale \(dead or replaced\)/);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test("runDoctor reports active and abandoned mutation leases without age expiry", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-doctor-leases-"));
    try {
        const lease = (root: string, pid: number, processStartTime: string) => ({
            formatVersion: "v1",
            canonicalRoot: root,
            generation: 4,
            lease: {
                canonicalRoot: root,
                generation: 4,
                operationId: `operation-${pid}`,
                action: "sync",
                ownerId: `owner-${pid}`,
                pid,
                processStartTime,
                acquiredAt: "2000-01-01T00:00:00.000Z",
            },
        });
        fs.writeFileSync(path.join(tempDir, "a.json"), JSON.stringify(lease("/repo/active", 111, "start-111")));
        fs.writeFileSync(path.join(tempDir, "b.json"), JSON.stringify(lease("/repo/abandoned", 222, "start-222")));

        const result = await runDoctor(baseDoctorOptions({
            env: healthyEnv(),
            mutationLeasesPath: tempDir,
            inspectProcess: (pid) => pid === 111 ? { pid, processStartTime: "start-111" } : null,
        }));

        const check = result.checks.find((entry) => entry.name === "mutation_leases");
        assert.equal(check?.status, "warning");
        assert.match(check?.message || "", /active=1/);
        assert.match(check?.message || "", /abandoned=1/);
        assert.match(check?.message || "", /operation-111/);
        assert.match(check?.message || "", /operation-222/);
        assert.equal(result.nextSteps.some((step) => /expiry|expired/i.test(step)), false);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test("runDoctor fails closed on malformed mutation lease state", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-doctor-corrupt-lease-"));
    try {
        fs.writeFileSync(path.join(tempDir, "broken.json"), "{not-json");
        const result = await runDoctor(baseDoctorOptions({
            env: healthyEnv(),
            mutationLeasesPath: tempDir,
        }));

        const check = result.checks.find((entry) => entry.name === "mutation_leases");
        assert.equal(check?.status, "error");
        assert.match(check?.message || "", /broken\.json/);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test("runDoctor diagnoses a managed launcher whose runtime target is missing", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-doctor-launcher-missing-"));
    const launcherPath = path.join(tempDir, "satori-mcp.js");
    try {
        fs.writeFileSync(launcherPath, [
            "#!/usr/bin/env node",
            `const command = ${JSON.stringify(process.execPath)};`,
            `const baseArgs = ${JSON.stringify([path.join(tempDir, "missing", "dist", "index.js")])};`,
        ].join("\n"));
        const result = await runDoctor(baseDoctorOptions({
            env: healthyEnv(),
            managedLauncherPath: launcherPath,
            inspectManagedClients: () => [managedLauncherClientProof()],
        }));

        const check = result.checks.find((entry) => entry.name === "managed_launcher");
        assert.equal(check?.status, "error");
        assert.match(check?.message || "", /target does not exist/);
        assertManagedRuntimeSelectionUnavailable(result);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test("runDoctor validates the resident launcher independently of the transient doctor bundle", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-doctor-launcher-version-"));
    const packageRoot = path.join(tempDir, ".satori", "mcp-runtime", "node_modules", "@satori-code", "mcp");
    const target = path.join(packageRoot, "dist", "index.js");
    const launcherPath = path.join(tempDir, "satori-mcp.js");
    try {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, "// runtime");
        fs.writeFileSync(path.join(packageRoot, "package.json"), JSON.stringify({
            name: "@satori-code/mcp",
            version: "4.11.15",
        }));
        fs.writeFileSync(launcherPath, [
            "#!/usr/bin/env node",
            `const command = ${JSON.stringify(process.execPath)};`,
            `const baseArgs = ${JSON.stringify([target])};`,
        ].join("\n"));

        const result = await runDoctor(baseDoctorOptions({
            env: { ...healthyEnv(), HOME: tempDir },
            managedLauncherPath: launcherPath,
        }));

        const check = result.checks.find((entry) => entry.name === "managed_launcher");
        assert.equal(check?.status, "ok");
        assert.match(check?.message || "", /@satori-code\/mcp@4\.11\.15/);
        assert.doesNotMatch(check?.message || "", /installed MCP version/);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test("runDoctor accepts a managed launcher targeting the installed MCP package", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-doctor-launcher-current-"));
    const packageRoot = path.join(tempDir, ".satori", "mcp-runtime", "node_modules", "@satori-code", "mcp");
    const target = path.join(packageRoot, "dist", "index.js");
    const launcherPath = path.join(tempDir, "satori-mcp.js");
    try {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, "// runtime");
        fs.writeFileSync(path.join(packageRoot, "package.json"), JSON.stringify({
            name: "@satori-code/mcp",
            version: "4.11.17",
        }));
        fs.writeFileSync(launcherPath, [
            "#!/usr/bin/env node",
            `const command = ${JSON.stringify(process.execPath)};`,
            `const baseArgs = ${JSON.stringify([target])};`,
        ].join("\n"));

        const result = await runDoctor(baseDoctorOptions({
            env: { ...healthyEnv(), HOME: tempDir },
            managedLauncherPath: launcherPath,
        }));

        const check = result.checks.find((entry) => entry.name === "managed_launcher");
        assert.equal(check?.status, "ok");
        assert.match(check?.message || "", /@satori-code\/mcp@4\.11\.17/);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test("runDoctor reports an exact-runtime native vector load failure independently of provider credentials", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-doctor-native-vector-"));
    const packageRoot = path.join(tempDir, ".satori", "mcp-runtime", "node_modules", "@satori-code", "mcp");
    const coreRoot = path.join(tempDir, ".satori", "mcp-runtime", "node_modules", "@satori-code", "core");
    const target = path.join(packageRoot, "dist", "index.js");
    const launcherPath = path.join(tempDir, "satori-mcp.js");
    try {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.mkdirSync(coreRoot, { recursive: true });
        fs.writeFileSync(target, "// runtime", "utf8");
        fs.writeFileSync(path.join(packageRoot, "package.json"), JSON.stringify({
            name: "@satori-code/mcp",
            version: "4.11.17",
        }), "utf8");
        fs.writeFileSync(path.join(coreRoot, "package.json"), JSON.stringify({
            name: "@satori-code/core",
            version: "1.6.12",
            exports: { "./native": "./native.cjs" },
        }), "utf8");
        fs.writeFileSync(
            path.join(coreRoot, "native.cjs"),
            'throw new Error("blocked exact-runtime native vector binding");\n',
            "utf8",
        );
        fs.writeFileSync(launcherPath, buildLauncherScript({
            command: process.execPath,
            args: [target],
            managedEnv: {
                SATORI_RUNTIME_PROFILE: "offline",
                VECTOR_STORE_PROVIDER: "Native",
                SATORI_VECTOR_PATH: path.join(tempDir, "vector"),
                EMBEDDING_PROVIDER: "Potion",
                EMBEDDING_OUTPUT_DIMENSION: "256",
            },
        }), "utf8");

        const result = await runDoctor(baseDoctorOptions({
            env: { HOME: tempDir },
            managedLauncherPath: launcherPath,
            inspectManagedClients: () => [managedLauncherClientProof()],
        }));

        const check = result.checks.find((entry) => entry.name === "native_vector_load");
        assert.equal(check?.status, "error");
        assert.match(check?.message || "", /blocked exact-runtime native vector binding/);
        assert.equal(result.checks.find((entry) => entry.name === "potion_artifacts")?.status, "error");
        assert.equal(fs.existsSync(path.join(tempDir, "vector")), false);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test("runDoctor errors when a configured MCP client does not point to the managed launcher", async () => {
    const result = await runDoctor(baseDoctorOptions({
        env: healthyEnv(),
        inspectManagedClients: () => [{
            client: "claude",
            configPath: "/tmp/.claude.json",
            status: "error",
            message: "claude config does not point exactly to the managed launcher.",
        }],
    }));

    const check = result.checks.find((entry) => entry.name === "managed_client_configuration");
    assert.equal(check?.status, "error");
    assert.match(check?.message || "", /claude config/);
});

test("runtime version state consumes the already-resolved bundled package set", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-doctor-version-state-"));
    try {
        const packageVersions: DoctorPackageVersion[] = [
            { name: "@satori-code/cli", version: "9.0.0", source: "test" },
            { name: "@satori-code/mcp", version: "9.0.1", source: "test" },
            { name: "@satori-code/core", version: "9.0.2", source: "test" },
        ];
        const state = resolveRuntimeVersionState(tempDir, packageVersions);
        assert.equal(state.cliVersion, "9.0.0");
        assert.equal(state.releaseMcpVersion, "9.0.1");
        assert.equal(state.releaseCoreVersion, "9.0.2");
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test("runtime version state preserves managed launcher status and path", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-doctor-launcher-status-"));
    const launcherPath = path.join(tempDir, ".satori", "bin", "satori-mcp.js");
    const packageVersions = [
        { name: "@satori-code/cli", version: "9.0.0", source: "test" },
        { name: "@satori-code/mcp", version: "9.0.1", source: "test" },
        { name: "@satori-code/core", version: "9.0.2", source: "test" },
    ];
    try {
        assert.equal(resolveRuntimeVersionState(tempDir, packageVersions).managedLauncherStatus, "missing");
        fs.mkdirSync(path.dirname(launcherPath), { recursive: true });
        fs.writeFileSync(launcherPath, "not a managed launcher\n");
        const state = resolveRuntimeVersionState(tempDir, packageVersions);
        assert.equal(state.managedLauncherStatus, "malformed");
        assert.equal(state.activeLauncherPath, launcherPath);
        assert.equal(state.activeManagedMcpVersion, null);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

function launcherFixtureWithRuntime(tempDir: string, versions: { mcp: string; core: string }): string {
    const runtimeRoot = path.join(tempDir, ".satori", "mcp-runtime", `@satori-code-mcp@${versions.mcp}`);
    const mcpPackageRoot = path.join(runtimeRoot, "node_modules", "@satori-code", "mcp");
    const corePackageRoot = path.join(runtimeRoot, "node_modules", "@satori-code", "core");
    const target = path.join(mcpPackageRoot, "dist", "index.js");
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.mkdirSync(corePackageRoot, { recursive: true });
    fs.writeFileSync(target, "// runtime");
    fs.writeFileSync(path.join(mcpPackageRoot, "package.json"), JSON.stringify({
        name: "@satori-code/mcp",
        version: versions.mcp,
    }));
    fs.writeFileSync(path.join(corePackageRoot, "package.json"), JSON.stringify({
        name: "@satori-code/core",
        version: versions.core,
    }));
    const launcherPath = path.join(tempDir, ".satori", "bin", "satori-mcp.js");
    fs.mkdirSync(path.dirname(launcherPath), { recursive: true });
    return launcherPath;
}

test("doctor resolves active Core when it is nested under the active MCP package", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-doctor-nested-active-core-"));
    const runtimeRoot = path.join(tempDir, ".satori", "mcp-runtime", "@satori-code-mcp@4.11.17");
    const mcpPackageRoot = path.join(runtimeRoot, "node_modules", "@satori-code", "mcp");
    const corePackageRoot = path.join(mcpPackageRoot, "node_modules", "@satori-code", "core");
    const target = path.join(mcpPackageRoot, "dist", "index.js");
    const launcherPath = path.join(tempDir, ".satori", "bin", "satori-mcp.js");
    try {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.mkdirSync(corePackageRoot, { recursive: true });
        fs.mkdirSync(path.dirname(launcherPath), { recursive: true });
        fs.writeFileSync(target, "// runtime");
        fs.writeFileSync(path.join(mcpPackageRoot, "package.json"), JSON.stringify({
            name: "@satori-code/mcp",
            version: "4.11.17",
        }));
        fs.writeFileSync(path.join(corePackageRoot, "package.json"), JSON.stringify({
            name: "@satori-code/core",
            version: "1.6.12",
        }));
        fs.writeFileSync(launcherPath, buildLauncherScript({
            command: process.execPath,
            args: [target],
            managedEnv: { SATORI_RUNTIME_PROFILE: "offline" },
        }));
        const state = resolveRuntimeVersionState(tempDir, [
            { name: "@satori-code/cli", version: "0.4.15", source: "test" },
            { name: "@satori-code/mcp", version: "4.11.17", source: "test" },
            { name: "@satori-code/core", version: "1.6.12", source: "test" },
        ]);
        assert.equal(state.activeManagedMcpVersion, "4.11.17");
        assert.equal(state.activeManagedCoreVersion, "1.6.12");
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test("doctor does not claim a launcher target outside the managed runtime store", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-doctor-custom-launcher-"));
    const outsideRoot = path.join(tempDir, "custom-runtime", "node_modules", "@satori-code", "mcp");
    const target = path.join(outsideRoot, "dist", "index.js");
    const launcherPath = path.join(tempDir, ".satori", "bin", "satori-mcp.js");
    try {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.mkdirSync(path.dirname(launcherPath), { recursive: true });
        fs.writeFileSync(target, "// custom runtime");
        fs.writeFileSync(path.join(outsideRoot, "package.json"), JSON.stringify({
            name: "@satori-code/mcp",
            version: "4.11.17",
        }));
        fs.writeFileSync(launcherPath, buildLauncherScript({
            command: process.execPath,
            args: [target],
            managedEnv: { SATORI_RUNTIME_PROFILE: "offline" },
        }));
        const result = await runDoctor(baseDoctorOptions({
            env: { HOME: tempDir },
            managedLauncherPath: launcherPath,
            inspectManagedClients: () => [managedLauncherClientProof()],
        }));
        assert.equal(result.managedRuntime?.status, "outside_store");
        assert.equal(result.managedRuntime?.mcpVersion, null);
        const check = result.checks.find((entry) => entry.name === "managed_launcher");
        assert.notEqual(check?.status, "ok");
        assert.match(check?.message || "", /outside the managed runtime store|target does not exist/);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test("doctor rejects a managed-store symlink that escapes the runtime root", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-doctor-symlink-launcher-"));
    const outsideRoot = path.join(tempDir, "outside", "node_modules", "@satori-code", "mcp");
    const managedRoot = path.join(tempDir, ".satori", "mcp-runtime");
    const outsideTarget = path.join(outsideRoot, "dist", "index.js");
    const target = path.join(managedRoot, "escaped", "dist", "index.js");
    const launcherPath = path.join(tempDir, ".satori", "bin", "satori-mcp.js");
    try {
        fs.mkdirSync(path.dirname(outsideTarget), { recursive: true });
        fs.mkdirSync(path.dirname(launcherPath), { recursive: true });
        fs.writeFileSync(outsideRoot + "/package.json", JSON.stringify({
            name: "@satori-code/mcp",
            version: "4.11.17",
        }));
        fs.writeFileSync(outsideTarget, "// outside runtime");
        fs.mkdirSync(managedRoot, { recursive: true });
        fs.symlinkSync(path.join(tempDir, "outside"), path.join(managedRoot, "escaped"));
        fs.writeFileSync(launcherPath, buildLauncherScript({
            command: process.execPath,
            args: [target],
            managedEnv: { SATORI_RUNTIME_PROFILE: "offline" },
        }));
        const result = await runDoctor(baseDoctorOptions({
            env: { HOME: tempDir },
            managedLauncherPath: launcherPath,
        }));
        assert.equal(result.managedRuntime?.status === "outside_store" || result.managedRuntime?.status === "missing_target", true);
        assert.equal(result.managedRuntime?.mcpVersion, null);
        const check = result.checks.find((entry) => entry.name === "managed_launcher");
        assert.notEqual(check?.status, "ok");
        assert.match(check?.message || "", /outside the managed runtime store|target does not exist/);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test("doctor reports the effective environment from a repository-backed managed launcher", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-doctor-env-trust-"));
    const outsideRoot = path.join(tempDir, "custom", "node_modules", "@satori-code", "mcp");
    const target = path.join(outsideRoot, "dist", "index.js");
    const launcherPath = path.join(tempDir, ".satori", "bin", "satori-mcp.js");
    try {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.mkdirSync(path.dirname(launcherPath), { recursive: true });
        fs.writeFileSync(target, "// custom runtime");
        fs.writeFileSync(path.join(outsideRoot, "package.json"), JSON.stringify({
            name: "@satori-code/mcp",
            version: "4.11.17",
        }));
        fs.writeFileSync(launcherPath, buildLauncherScript({
            command: process.execPath,
            args: [target],
            managedEnv: {
                SATORI_RUNTIME_PROFILE: "offline",
                VECTOR_STORE_PROVIDER: "Native",
                SATORI_VECTOR_PATH: path.join(tempDir, "custom-native"),
                EMBEDDING_PROVIDER: "Potion",
                POTION_HELPER_PATH: "/tmp/satori-potion",
                POTION_MODEL_PATH: "/tmp/satori-model",
            },
        }));
        const result = await runDoctor(baseDoctorOptions({
            env: { HOME: tempDir },
            managedLauncherPath: launcherPath,
            inspectManagedClients: () => [{
                client: "opencode",
                configPath: "/tmp/opencode.json",
                status: "ok",
                message: "opencode config points to the managed launcher",
                usesManagedLauncher: true,
                runtimeEnvironment: {},
            }],
        }));
        assert.equal(result.managedRuntime?.status, "outside_store");
        const storeCheck = result.checks.find((entry) => entry.name === "vector_path");
        assert.match(storeCheck?.message || "", /custom-native/);
        assert.equal(
            result.runtimeConfigurations?.find((configuration) => configuration.client === "opencode")?.vectorStore,
            "Native",
        );
        assert.equal(
            result.runtimeConfigurations?.find((configuration) => configuration.client === "opencode")?.source,
            "managed_launcher",
        );
        const launcherCheck = result.checks.find((entry) => entry.name === "managed_launcher");
        assert.equal(launcherCheck?.status, "warning");
        assert.match(launcherCheck?.message || "", /outside the managed runtime store/);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test("doctor distinguishes terminal and client tool settings without exposing downstream paths", async () => {
    const result = await runDoctor(baseDoctorOptions({
        env: { SATORI_TOOL_PROFILE: "compact", SATORI_CODEMODE_MCP_CONFIG: "/private/downstream.json" },
        inspectManagedClients: (): ManagedClientConfigProof[] => [{
            client: "claude", configPath: "/tmp/claude.json", status: "ok", message: "ok",
            usesManagedLauncher: false,
            runtimeEnvironment: { SATORI_CODEMODE: "0" },
        }, {
            client: "vscode", configPath: "/tmp/vscode.json", status: "ok", message: "ok",
            usesManagedLauncher: false,
            runtimeEnvironment: { SATORI_TOOL_PROFILE: "{env:MISSING}" },
        }],
    }));
    assert.deepEqual(result.ambientToolSettings, { codeMode: "enabled", profile: "compact", downstream: "configured (not validated)" });
    assert.deepEqual(result.runtimeConfigurations?.find((row) => row.client === "claude")?.toolSettings,
        { codeMode: "disabled", profile: "full", downstream: "disabled" });
    assert.equal(result.runtimeConfigurations?.find((row) => row.client === "vscode")?.toolSettings?.profile, "unknown");
    const output = formatDoctorText(result, { verbose: false });
    assert.match(output, /Terminal: CodeMode enabled; tools compact/);
    assert.match(output, /Claude Code: CodeMode disabled; tools full/);
    assert.doesNotMatch(JSON.stringify(result) + output, /private\/downstream/);
    const defaults = await runDoctor(baseDoctorOptions({ env: {} }));
    assert.equal(defaults.ambientToolSettings?.profile, "compact");
    const full = await runDoctor(baseDoctorOptions({ env: { SATORI_TOOL_PROFILE: "full" } }));
    assert.equal(full.ambientToolSettings?.profile, "full");
    const invalid = await runDoctor(baseDoctorOptions({ env: { SATORI_TOOL_PROFILE: "invalid" } }));
    assert.equal(invalid.ambientToolSettings?.profile, "full (unrecognized setting)");
});

test("doctor rejects a launcher that is not the expected Node form", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-doctor-launcher-form-"));
    const runtimeRoot = path.join(tempDir, ".satori", "mcp-runtime", "@satori-code-mcp@4.11.17");
    const mcpPackageRoot = path.join(runtimeRoot, "node_modules", "@satori-code", "mcp");
    const target = path.join(mcpPackageRoot, "dist", "index.js");
    const launcherPath = path.join(tempDir, ".satori", "bin", "satori-mcp.js");
    try {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.mkdirSync(path.dirname(launcherPath), { recursive: true });
        fs.writeFileSync(target, "// runtime");
        fs.writeFileSync(path.join(mcpPackageRoot, "package.json"), JSON.stringify({
            name: "@satori-code/mcp",
            version: "4.11.17",
        }));
        fs.writeFileSync(launcherPath, buildLauncherScript({
            command: "/usr/bin/some-other-node",
            args: [target, "--extra"],
            managedEnv: { SATORI_RUNTIME_PROFILE: "offline" },
        }));
        const result = await runDoctor(baseDoctorOptions({
            env: { HOME: tempDir },
            managedLauncherPath: launcherPath,
        }));
        assert.equal(result.managedRuntime?.status, "custom");
        assert.equal(result.managedRuntime?.mcpVersion, null);
        const launcherCheck = result.checks.find((entry) => entry.name === "managed_launcher");
        assert.equal(launcherCheck?.status, "warning");
        assert.match(launcherCheck?.message || "", /does not use the expected Node launcher form/);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test("doctor rejects Core resolved from the store level outside the active generation", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-doctor-store-core-"));
    const generationA = path.join(tempDir, ".satori", "mcp-runtime", "@satori-code-mcp@4.11.17");
    const mcpPackageRoot = path.join(generationA, "node_modules", "@satori-code", "mcp");
    const storeLevelCore = path.join(tempDir, ".satori", "mcp-runtime", "node_modules", "@satori-code", "core");
    const target = path.join(mcpPackageRoot, "dist", "index.js");
    const launcherPath = path.join(tempDir, ".satori", "bin", "satori-mcp.js");
    try {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.mkdirSync(storeLevelCore, { recursive: true });
        fs.mkdirSync(path.dirname(launcherPath), { recursive: true });
        fs.writeFileSync(target, "// runtime");
        fs.writeFileSync(path.join(mcpPackageRoot, "package.json"), JSON.stringify({
            name: "@satori-code/mcp",
            version: "4.11.17",
            dependencies: { "@satori-code/core": "1.6.12" },
        }));
        fs.writeFileSync(path.join(storeLevelCore, "package.json"), JSON.stringify({
            name: "@satori-code/core",
            version: "1.6.12",
        }));
        fs.writeFileSync(launcherPath, buildLauncherScript({
            command: process.execPath,
            args: [target],
            managedEnv: { SATORI_RUNTIME_PROFILE: "offline" },
        }));
        const state = resolveRuntimeVersionState(tempDir, [
            { name: "@satori-code/cli", version: "0.4.15", source: "test" },
            { name: "@satori-code/mcp", version: "4.11.17", source: "test" },
            { name: "@satori-code/core", version: "1.6.12", source: "test" },
        ]);
        assert.equal(state.managedLauncherStatus, "active");
        assert.equal(state.activeManagedCoreVersion, null);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test("doctor summary uses the active managed launcher version as runtime authority", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-doctor-active-authority-"));
    try {
        const launcherPath = launcherFixtureWithRuntime(tempDir, { mcp: "4.11.17", core: "1.6.12" });
        fs.writeFileSync(launcherPath, buildLauncherScript({
            command: process.execPath,
            args: [path.join(tempDir, ".satori", "mcp-runtime", "@satori-code-mcp@4.11.17", "node_modules", "@satori-code", "mcp", "dist", "index.js")],
            managedEnv: { SATORI_RUNTIME_PROFILE: "offline" },
        }));
        const result = await runDoctor(baseDoctorOptions({
            env: { HOME: tempDir },
            managedLauncherPath: launcherPath,
            resolvePackageVersions: () => [
                { name: "@satori-code/cli", version: "0.4.15", source: "test" },
                { name: "@satori-code/mcp", version: "5.0.0", source: "test" },
                { name: "@satori-code/core", version: "2.0.0", source: "test" },
            ],
        }));
        assert.equal(result.managedRuntime?.mcpVersion, "4.11.17");
        assert.equal(result.managedRuntime?.coreVersion, "1.6.12");
        assert.match(formatDoctorText(result, { verbose: false }), /Doctor runtime: CLI 0\.4\.15 · MCP 4\.11\.17 · Core 1\.6\.12/);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test("doctor guidance neutrally identifies a bundle and active runtime mismatch", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-doctor-stale-launcher-"));
    try {
        const launcherPath = launcherFixtureWithRuntime(tempDir, { mcp: "4.11.17", core: "1.6.12" });
        fs.writeFileSync(launcherPath, buildLauncherScript({
            command: process.execPath,
            args: [path.join(tempDir, ".satori", "mcp-runtime", "@satori-code-mcp@4.11.17", "node_modules", "@satori-code", "mcp", "dist", "index.js")],
            managedEnv: { SATORI_RUNTIME_PROFILE: "offline" },
        }));
        const result = await runDoctor(baseDoctorOptions({
            env: { HOME: tempDir },
            managedLauncherPath: launcherPath,
            resolvePackageVersions: () => [
                { name: "@satori-code/cli", version: "0.4.15", source: "test" },
                { name: "@satori-code/mcp", version: "5.0.0", source: "test" },
                { name: "@satori-code/core", version: "2.0.0", source: "test" },
            ],
        }));
        assert.equal(
            result.nextSteps.includes(
                "The CLI release target differs from the active managed runtime.\nThe active launcher has not been changed.",
            ),
            true,
        );
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test("doctor names a CLI older than the active runtime and how to update or remove it", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-doctor-stale-cli-"));
    try {
        const launcherPath = launcherFixtureWithRuntime(tempDir, { mcp: "4.11.17", core: "1.6.12" });
        fs.writeFileSync(launcherPath, buildLauncherScript({
            command: process.execPath,
            args: [path.join(tempDir, ".satori", "mcp-runtime", "@satori-code-mcp@4.11.17", "node_modules", "@satori-code", "mcp", "dist", "index.js")],
            managedEnv: { SATORI_RUNTIME_PROFILE: "offline" },
        }));
        const cliPackageJson = path.join(tempDir, "global", "lib", "node_modules", "@satori-code", "cli", "package.json");
        const result = await runDoctor(baseDoctorOptions({
            env: { HOME: tempDir },
            managedLauncherPath: launcherPath,
            resolvePackageVersions: () => [
                { name: "@satori-code/cli", version: "0.4.0", source: cliPackageJson },
                { name: "@satori-code/mcp", version: "4.9.0", source: `${cliPackageJson}#satoriManagedRuntime` },
                { name: "@satori-code/core", version: "1.5.0", source: `${cliPackageJson}#satoriManagedRuntime` },
            ],
        }));
        assert.equal(
            result.nextSteps.includes(
                `This CLI (@satori-code/cli@0.4.0 at ${path.dirname(cliPackageJson)}) is older than the active managed runtime (MCP 4.11.17).\n`
                + "If `satori` is a global npm install, update it with `npm i -g @satori-code/cli@latest` or remove it with `npm rm -g @satori-code/cli`.\n"
                + "Otherwise run `npx -y @satori-code/cli@latest doctor`.",
            ),
            true,
        );
        assert.equal(
            result.nextSteps.some((step) => step.startsWith("The CLI release target differs")),
            false,
        );
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test("doctor resolves active Core from the managed runtime closure", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-doctor-active-core-"));
    try {
        const launcherPath = launcherFixtureWithRuntime(tempDir, { mcp: "4.11.17", core: "1.6.12" });
        fs.writeFileSync(launcherPath, buildLauncherScript({
            command: process.execPath,
            args: [path.join(tempDir, ".satori", "mcp-runtime", "@satori-code-mcp@4.11.17", "node_modules", "@satori-code", "mcp", "dist", "index.js")],
            managedEnv: { SATORI_RUNTIME_PROFILE: "offline" },
        }));
        const state = resolveRuntimeVersionState(tempDir, [
            { name: "@satori-code/cli", version: "0.4.15", source: "test" },
            { name: "@satori-code/mcp", version: "4.11.17", source: "test" },
            { name: "@satori-code/core", version: "1.6.12", source: "test" },
        ]);
        assert.equal(state.activeLauncherPath, launcherPath);
        assert.equal(state.activeManagedMcpVersion, "4.11.17");
        assert.equal(state.activeManagedCoreVersion, "1.6.12");
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test("doctor keeps the independent-version policy note with an active runtime present", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-doctor-policy-"));
    try {
        const launcherPath = launcherFixtureWithRuntime(tempDir, { mcp: "4.11.17", core: "1.6.12" });
        fs.writeFileSync(launcherPath, buildLauncherScript({
            command: process.execPath,
            args: [path.join(tempDir, ".satori", "mcp-runtime", "@satori-code-mcp@4.11.17", "node_modules", "@satori-code", "mcp", "dist", "index.js")],
            managedEnv: { SATORI_RUNTIME_PROFILE: "offline" },
        }));
        const result = await runDoctor(baseDoctorOptions({
            env: { HOME: tempDir },
            managedLauncherPath: launcherPath,
        }));
        const policy = result.checks.find((check) => check.name === "package_version_policy");
        assert.equal(policy?.status, "ok");
        assert.match(policy?.message || "", /independent package versions/i);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test("runDoctor compares live runtime owners against the active launcher version", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-doctor-owner-active-authority-"));
    const ownersPath = path.join(tempDir, "owners.json");
    try {
        const launcherPath = launcherFixtureWithRuntime(tempDir, { mcp: "6.7.0", core: "3.6.0" });
        fs.writeFileSync(launcherPath, buildLauncherScript({
            command: process.execPath,
            args: [path.join(tempDir, ".satori", "mcp-runtime", "@satori-code-mcp@6.7.0", "node_modules", "@satori-code", "mcp", "dist", "index.js")],
            managedEnv: { SATORI_RUNTIME_PROFILE: "offline" },
        }));
        fs.writeFileSync(ownersPath, JSON.stringify({
            formatVersion: "v1",
            owners: [runtimeOwner({ satoriVersion: "6.7.0" })],
        }));
        const result = await runDoctor(baseDoctorOptions({
            env: { HOME: tempDir },
            managedLauncherPath: launcherPath,
            runtimeOwnersPath: ownersPath,
            inspectProcess: (pid) => ({ pid, processStartTime: "start-111" }),
            resolvePackageVersions: () => [
                { name: "@satori-code/cli", version: "1.9.2", source: "test" },
                { name: "@satori-code/mcp", version: "6.8.1", source: "test" },
                { name: "@satori-code/core", version: "3.6.0", source: "test" },
            ],
        }));
        const check = result.checks.find((entry) => entry.name === "runtime_owners");
        assert.equal(check?.status, "ok");
        assert.match(check?.message || "", /6\.7\.0/);
        assert.doesNotMatch(check?.message || "", /stale resident runtime/);
        assert.equal(
            result.checks.find((entry) => entry.name === "active_runtime_mcp")?.message,
            "Active managed MCP runtime: @satori-code/mcp@6.7.0",
        );
        assert.equal(
            result.checks.find((entry) => entry.name === "active_runtime_core")?.message,
            "Active managed Core runtime: @satori-code/core@3.6.0",
        );
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test("runDoctor fails on explicit proof of a missing managed launcher", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-doctor-launcher-absent-"));
    try {
        const launcherPath = path.join(tempDir, ".satori", "bin", "satori-mcp.js");
        const result = await runDoctor(baseDoctorOptions({
            env: { HOME: tempDir },
            managedLauncherPath: launcherPath,
            inspectManagedClients: () => [managedLauncherClientProof()],
        }));
        assert.equal(result.managedRuntime?.status, "missing");
        assert.equal(result.managedRuntime?.launcherPath, null);
        const check = result.checks.find((entry) => entry.name === "managed_launcher");
        assert.equal(check?.status, "error");
        assert.match(check?.message || "", /missing/);
        assertManagedRuntimeSelectionUnavailable(result);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test("runDoctor fails when a configured managed client points to a missing launcher", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-doctor-launcher-absent-"));
    try {
        const launcherPath = path.join(tempDir, ".satori", "bin", "satori-mcp.js");
        const configPath = path.join(tempDir, ".claude.json");
        const config = JSON.stringify({ mcpServers: { satori: { command: process.execPath, args: [launcherPath] } } });
        fs.writeFileSync(configPath, config);
        const options = baseDoctorOptions({
            env: { HOME: tempDir },
            managedLauncherPath: launcherPath,
            inspectManagedClients: undefined,
        });
        let stdout = "";
        const exitCode = await runCli(["doctor", "--json"], {
            env: options.env,
            doctorRunner: () => runDoctor(options),
            writeStdout: (chunk) => { stdout += chunk; },
            writeStderr: (chunk) => assert.fail(chunk),
        });
        assert.equal(exitCode, 1);
        const result: DoctorResult = JSON.parse(stdout);
        assert.equal(result.status, "error");
        assert.equal(result.managedRuntime?.status, "missing");
        assert.equal(result.managedRuntime?.launcherPath, null);
        const check = result.checks.find((entry) => entry.name === "managed_launcher");
        assert.equal(check?.status, "error");
        assert.match(check?.message || "", /missing/);
        assertManagedRuntimeSelectionUnavailable(result, "claude");
        assert.ok(result.nextSteps.some((step) => step.includes("install --client claude")));
        assert.equal(fs.readFileSync(configPath, "utf8"), config);
        assert.equal(fs.existsSync(launcherPath), false);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test("runDoctor gives safe migration guidance for a custom client launcher", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-doctor-custom-client-"));
    try {
        const configPath = path.join(tempDir, ".claude.json");
        const openCodeConfigPath = path.join(tempDir, "opencode.json");
        const launcherPath = path.join(tempDir, ".satori", "bin", "satori-mcp.js");
        const config = JSON.stringify({ mcpServers: { satori: {
            command: process.execPath,
            args: [path.join(path.dirname(launcherPath), "missing-satori-mcp.js")],
        } } });
        fs.writeFileSync(configPath, config);

        const options = baseDoctorOptions({
            env: { HOME: tempDir, OPENCODE_CONFIG: openCodeConfigPath },
            managedLauncherPath: launcherPath,
            inspectManagedClients: undefined,
        });
        const result = await runDoctor(options);
        assert.equal(result.checks.some((check) => check.name === "managed_launcher"), false);
        assert.match(result.checks.find((check) => check.name === "managed_client_configuration")?.message ?? "", /custom Satori entry/);
        const migration = result.nextSteps.find((step) => step.includes("install --client claude"));
        assert.ok(migration);
        assert.match(migration, /back up.*remove only.*before running.*install --client claude/i);
        for (const verbose of [false, true]) {
            const output = formatDoctorText(result, { verbose });
            assert.match(output, /custom Satori entry/);
            assert.equal(output.match(/install --client claude/g)?.length, 1);
        }

        fs.writeFileSync(openCodeConfigPath, JSON.stringify({ mcp: { satori: {
            type: "local",
            command: [process.execPath, launcherPath],
        } } }));
        const mixed = await runDoctor(options);
        assert.equal(mixed.checks.find((check) => check.name === "managed_launcher")?.status, "error");
        assert.ok(mixed.nextSteps.some((step) => /install --client opencode to restore the managed launcher/.test(step)));
        assert.ok(mixed.nextSteps.includes(migration));
        assert.doesNotMatch(mixed.nextSteps.join("\n"), /@latest install(?! --client)/);
        assert.equal(fs.readFileSync(configPath, "utf8"), config);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test("runDoctor reports a malformed managed launcher as an error", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-doctor-launcher-malformed-"));
    try {
        const launcherPath = path.join(tempDir, ".satori", "bin", "satori-mcp.js");
        fs.mkdirSync(path.dirname(launcherPath), { recursive: true });
        fs.writeFileSync(launcherPath, "not a managed launcher\n");
        const result = await runDoctor(baseDoctorOptions({
            env: { HOME: tempDir },
            managedLauncherPath: launcherPath,
            inspectManagedClients: () => [managedLauncherClientProof()],
        }));
        assert.equal(result.managedRuntime?.status, "malformed");
        assert.equal(result.managedRuntime?.mcpVersion, null);
        const check = result.checks.find((entry) => entry.name === "managed_launcher");
        assert.equal(check?.status, "error");
        assert.match(check?.message || "", /malformed/);
        assertManagedRuntimeSelectionUnavailable(result);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test("runDoctor errors when the active managed MCP cannot resolve Core", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-doctor-unresolved-core-"));
    try {
        const launcherPath = launcherFixtureWithRuntime(tempDir, { mcp: "4.11.17", core: "3.6.0" });
        fs.rmSync(
            path.join(tempDir, ".satori", "mcp-runtime", "@satori-code-mcp@4.11.17", "node_modules", "@satori-code", "core"),
            { recursive: true, force: true },
        );
        fs.writeFileSync(launcherPath, buildLauncherScript({
            command: process.execPath,
            args: [path.join(tempDir, ".satori", "mcp-runtime", "@satori-code-mcp@4.11.17", "node_modules", "@satori-code", "mcp", "dist", "index.js")],
            managedEnv: { SATORI_RUNTIME_PROFILE: "offline" },
        }));
        const result = await runDoctor(baseDoctorOptions({
            env: { HOME: tempDir },
            managedLauncherPath: launcherPath,
            loadManagedNativeVectorDb: async () => undefined,
        }));
        assert.equal(result.managedRuntime?.status, "active");
        assert.equal(result.managedRuntime?.coreVersion, null);
        const check = result.checks.find((entry) => entry.name === "active_managed_core_version");
        assert.equal(check?.status, "error");
        assert.match(
            check?.message || "",
            /Active managed MCP 4\.11\.17 could not resolve @satori-code\/core inside its managed generation\./,
        );
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test("runDoctor reports one not-installed problem and one install step when nothing is installed", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-doctor-not-installed-"));
    try {
        const result = await runDoctor(baseDoctorOptions({
            env: { HOME: tempDir },
            managedLauncherPath: path.join(tempDir, ".satori", "bin", "satori-mcp.js"),
            inspectManagedClients: () => [],
        }));
        const problems = result.checks.filter((check) => check.status === "error");
        assert.equal(result.status, "error");
        assert.equal(problems.length, 1);
        assert.match(problems[0]?.message ?? "", /^Satori is not installed for any supported client/);
        assert.deepEqual(result.nextSteps, ["Run npx -y @satori-code/cli@latest install."]);
        // The CLI's own environment is not a Satori runtime, so no runtime-environment verdicts.
        assert.equal(result.checks.some((check) => check.name === "embedding_provider_env"), false);
        assert.equal(result.checks.some((check) => /Voyage/i.test(check.message)), false);
        assert.equal(result.checks.some((check) => check.name === "managed_launcher"), false);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test("runDoctor keeps a broken launcher's repair step without a duplicate install step", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-doctor-not-installed-broken-"));
    try {
        const launcherPath = path.join(tempDir, ".satori", "bin", "satori-mcp.js");
        fs.mkdirSync(path.dirname(launcherPath), { recursive: true });
        fs.writeFileSync(launcherPath, "not a managed launcher\n");
        const result = await runDoctor(baseDoctorOptions({
            env: { HOME: tempDir },
            managedLauncherPath: launcherPath,
            inspectManagedClients: () => [],
        }));
        assert.equal(result.status, "error");
        assert.equal(result.checks.find((check) => check.name === "managed_launcher")?.status, "error");
        assert.equal(result.checks.some((check) => check.name === "embedding_provider_env"), false);
        assert.equal(result.nextSteps.length, 1);
        assert.match(result.nextSteps[0] ?? "", /replace the managed launcher/);
        assert.equal(result.nextSteps.some((step) => step === "Run npx -y @satori-code/cli@latest install."), false);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test("runDoctor lists all 8 supported clients when not installed and validates cursor, vscode, windsurf, and pi", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-doctor-7clients-"));
    try {
        const notInstalled = await runDoctor(baseDoctorOptions({
            env: { HOME: tempDir },
            managedLauncherPath: path.join(tempDir, ".satori", "bin", "satori-mcp.js"),
            inspectManagedClients: () => [],
        }));
        const notInstalledCheck = notInstalled.checks.find((check) => check.name === "managed_client_configuration");
        assert.match(
            notInstalledCheck?.message ?? "",
            /Codex, Claude Code, OpenCode, Cursor, VS Code, Windsurf, Pi, Antigravity/,
        );
        assert.deepEqual(
            notInstalled.runtimeConfigurations?.map((entry) => entry.client),
            ["codex", "claude", "opencode", "agy", "cursor", "vscode", "windsurf", "pi"],
        );

        const configured = await runDoctor(baseDoctorOptions({
            env: { HOME: tempDir },
            inspectManagedClients: () => [
                {
                    client: "cursor",
                    configPath: "/tmp/cursor.json",
                    status: "error",
                    message: "cursor config does not point exactly to launcher.",
                    usesManagedLauncher: false,
                    runtimeEnvironment: {
                        SATORI_RUNTIME_PROFILE: "offline",
                        VECTOR_STORE_PROVIDER: "Native",
                        EMBEDDING_PROVIDER: "Potion",
                        POTION_HELPER_PATH: "/tmp/potion-helper",
                        POTION_MODEL_PATH: "/tmp/potion-model",
                    },
                },
                {
                    client: "vscode",
                    configPath: "/tmp/vscode.json",
                    status: "error",
                    message: "vscode config does not point exactly to launcher.",
                    usesManagedLauncher: false,
                    runtimeEnvironment: {
                        SATORI_RUNTIME_PROFILE: "offline",
                        VECTOR_STORE_PROVIDER: "Native",
                        EMBEDDING_PROVIDER: "Potion",
                        POTION_HELPER_PATH: "/tmp/potion-helper",
                        POTION_MODEL_PATH: "/tmp/potion-model",
                    },
                },
                {
                    client: "windsurf",
                    configPath: "/tmp/windsurf.json",
                    status: "error",
                    message: "windsurf config does not point exactly to launcher.",
                    usesManagedLauncher: false,
                    runtimeEnvironment: {
                        SATORI_RUNTIME_PROFILE: "offline",
                        VECTOR_STORE_PROVIDER: "Native",
                        EMBEDDING_PROVIDER: "Potion",
                        POTION_HELPER_PATH: "/tmp/potion-helper",
                        POTION_MODEL_PATH: "/tmp/potion-model",
                    },
                },
                {
                    client: "pi",
                    configPath: "/tmp/pi.json",
                    status: "error",
                    message: "pi config does not point exactly to launcher.",
                    usesManagedLauncher: false,
                    runtimeEnvironment: {
                        SATORI_RUNTIME_PROFILE: "offline",
                        VECTOR_STORE_PROVIDER: "Native",
                        EMBEDDING_PROVIDER: "Potion",
                        POTION_HELPER_PATH: "/tmp/potion-helper",
                        POTION_MODEL_PATH: "/tmp/potion-model",
                    },
                },
            ],
        }));

        assert.match(configured.checks.find((c) => c.name === "client_runtime_cursor")?.message ?? "", /^Cursor:/);
        assert.match(configured.checks.find((c) => c.name === "client_runtime_vscode")?.message ?? "", /^VS Code:/);
        assert.match(configured.checks.find((c) => c.name === "client_runtime_windsurf")?.message ?? "", /^Windsurf:/);
        assert.match(configured.checks.find((c) => c.name === "client_runtime_pi")?.message ?? "", /^Pi:/);
        assert.equal(configured.nextSteps.some((s) => s.includes("--client cursor") && s.includes("restart Cursor")), true);
        assert.equal(configured.nextSteps.some((s) => s.includes("--client vscode") && s.includes("restart VS Code")), true);
        assert.equal(configured.nextSteps.some((s) => s.includes("--client windsurf") && s.includes("restart Windsurf")), true);
        assert.equal(configured.nextSteps.some((s) => s.includes("--client pi") && s.includes("restart Pi")), true);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test("runDoctor checks Pi client config at PI_CODING_AGENT_DIR when set", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-doctor-pi-override-"));
    try {
        const piAgentDir = path.join(homeDir, "custom-pi");
        const piConfigPath = path.join(piAgentDir, "mcp.json");
        fs.mkdirSync(piAgentDir, { recursive: true });
        fs.writeFileSync(piConfigPath, JSON.stringify({
            mcpServers: {
                satori: {
                    command: process.execPath,
                    args: [path.join(homeDir, ".satori", "bin", "satori-mcp.js")],
                },
            },
        }));

        const result = await runDoctor({
            env: {
                HOME: homeDir,
                PI_CODING_AGENT_DIR: "~/custom-pi",
                VOYAGEAI_API_KEY: "test-key",
            },
            execFileSyncImpl: () => JSON.stringify("0.13.1"),
            mutationLeasesPath: null,
            runtimeOwnersPath: path.join(homeDir, ".satori", "runtime-owner", "owners.json"),
            diagnosticsPath: path.join(homeDir, ".satori", "diagnostics", "events.jsonl"),
        });

        const managedCheck = result.checks.find((c) => c.name === "managed_client_configuration");
        assert.equal(managedCheck?.status, "ok");
        assert.match(managedCheck?.message ?? "", /1 configured MCP client/);
        assert.equal(result.runtimeConfigurations?.some((row) => row.client === "pi"), true);
        assert.equal(fs.existsSync(path.join(homeDir, ".pi", "agent", "mcp.json")), false);
    } finally {
        fs.rmSync(homeDir, { recursive: true, force: true });
    }
});
