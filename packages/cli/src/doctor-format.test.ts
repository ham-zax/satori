import assert from "node:assert/strict";
import test from "node:test";
import { formatDoctorText, formatStatusText } from "./doctor-format.js";
import type { DoctorResult } from "./doctor.js";
import { LATEON_PROFILE_ID } from "./local-runtime-contract.js";

function resultWithActiveRuntime(): DoctorResult {
    return {
        status: "ok",
        packageVersions: [
            { name: "@satori-code/cli", version: "1.9.2", source: "/cli/package.json" },
            { name: "@satori-code/mcp", version: "6.8.1", source: "/cli/node_modules/mcp/package.json" },
            { name: "@satori-code/core", version: "3.6.0", source: "/cli/node_modules/core/package.json" },
        ],
        packageVersionNote: "independent package versions",
        checks: [],
        nextSteps: [],
        managedRuntime: {
            status: "active" as const,
            launcherPath: "/home/test/.satori/bin/satori-mcp.js",
            mcpVersion: "6.7.0",
            coreVersion: "3.5.0",
        },
        localDiagnostics: {
            schemaVersion: "v1",
            storage: "local_only",
            privacy: "No source, query text, path, symbol name, or repository identifier is stored.",
            eventsRead: 0,
            malformedEventsSkipped: 0,
            totalDurationMs: 0,
            toolCalls: [],
            warningCodes: [],
            fallbackUses: 0,
            lifecycleOutcomes: [],
        },
    };
}

test("Doctor renders effective configuration for every supported client as a table", () => {
    const result: DoctorResult = {
        ...resultWithActiveRuntime(),
        runtimeConfigurations: [
            {
                client: "codex" as const,
                status: "configured" as const,
                source: "managed_launcher" as const,
                profile: "offline",
                embeddingProvider: "Potion",
                embeddingModel: "potion-code",
                embeddingDimension: "256",
                rerankerProvider: "lateon",
                rerankerProfile: LATEON_PROFILE_ID,
                vectorStore: "Native",
            },
            {
                client: "claude" as const,
                status: "not_configured" as const,
                source: null,
                profile: null,
                embeddingProvider: null,
                embeddingModel: null,
                embeddingDimension: null,
                rerankerProvider: null,
                rerankerProfile: null,
                vectorStore: null,
            },
            {
                client: "opencode" as const,
                status: "needs_repair" as const,
                source: "client_configuration" as const,
                profile: "offline",
                embeddingProvider: "Potion",
                embeddingModel: "minishlab/potion-code-16M-v2@e9d2a44ca6a05ac6685f3b23709ea57eb7352d5b",
                embeddingDimension: "256",
                rerankerProvider: "none",
                rerankerProfile: null,
                vectorStore: "Native",
            },
            {
                client: "agy" as const,
                status: "not_configured" as const,
                source: null,
                profile: null,
                embeddingProvider: null,
                embeddingModel: null,
                embeddingDimension: null,
                rerankerProvider: null,
                rerankerProfile: null,
                vectorStore: null,
            },
        ],
    };

    const summary = formatStatusText(result, 80);
    assert.match(summary, /^Codex {12}potion-code · LateOn · Native/m);
    assert.match(summary, /OpenCode +Needs repair/);
    assert.doesNotMatch(summary, /Antigravity|Claude Code/);

    const text = formatDoctorText(result, { verbose: false });
    assert.match(text, /Applied runtime configuration:/);
    assert.match(text, /Antigravity\s+\| Not configured\s+\| —/);
    assert.match(text, /Client\s+\| Status\s+\| Profile\s+\| Embedding\s+\| Dim\s+\| Reranker\s+\| Storage\s+\| Source/);
    assert.match(text, /Codex\s+\| Configured\s+\| offline\s+\| Potion \/ potion-code\s+\| 256\s+\| LateOn · Code-edge D24\s+\| Native\s+\| Managed launcher/);
    assert.match(text, /Claude Code\s+\| Not configured\s+\| —/);
    assert.match(text, /OpenCode\s+\| Needs repair\s+\| offline\s+\| Potion \/ potion-code-16M-v2\s+\| 256\s+\| none\s+\| Native\s+\| Client config/);
    assert.doesNotMatch(text, /Online: search queries and code excerpts are sent to Voyage\./);
    assert.doesNotMatch(text, /Selected runtime:|Configured runtimes:/);
});

test("Doctor table reports the Voyage reranker model and online disclosure", () => {
    const result: DoctorResult = {
        ...resultWithActiveRuntime(),
        runtimeConfigurations: [{
            client: "codex",
            status: "configured",
            source: "managed_launcher",
            profile: "offline",
            embeddingProvider: "Potion",
            embeddingModel: "minishlab/potion-code-16M-v2@e9d2a44ca6a05ac6685f3b23709ea57eb7352d5b",
            embeddingDimension: "256",
            rerankerProvider: "voyage",
            rerankerModel: "rerank-3-lite",
            rerankerProfile: null,
            vectorStore: "Native",
        }],
    };

    const text = formatDoctorText(result, { verbose: false });
    assert.match(text, /Codex\s+\| Configured\s+\| offline\s+\| Potion \/ potion-code-16M-v2\s+\| 256\s+\| Voyage \/ rerank-3-lite\s+\| Native\s+\| Managed launcher/);
    assert.match(text, /Online: search queries and code excerpts are sent to Voyage\./);
});
