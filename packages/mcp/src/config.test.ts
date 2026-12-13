import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { POTION_DIMENSION, POTION_MODEL_ID } from "@satori-code/core";
import { createMcpConfig, logConfigurationSummary } from "./config.js";

function withEnv(vars: Record<string, string | undefined>, fn: () => void): void {
    const keys = [
        "SATORI_STATE_ROOT",
        "SATORI_RUNTIME_PROFILE",
        "EMBEDDING_PROVIDER",
        "EMBEDDING_MODEL",
        "EMBEDDING_OUTPUT_DIMENSION",
        "VECTOR_STORE_PROVIDER",
        "SATORI_VECTOR_PATH",
        "LANCEDB_PATH",
        "MILVUS_ADDRESS",
        "SATORI_RERANKER_PROVIDER",
        "SATORI_LATEON_MODEL_PATH",
        "VOYAGEAI_API_KEY",
        "VOYAGEAI_RERANKER_MODEL",
        ...Object.keys(vars),
    ];
    const previous = new Map<string, string | undefined>();
    for (const key of keys) {
        previous.set(key, process.env[key]);
        delete process.env[key];
    }
    for (const [key, value] of Object.entries(vars)) {
        if (value !== undefined) process.env[key] = value;
    }
    try {
        fn();
    } finally {
        for (const [key, value] of previous.entries()) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    }
}

test("configuration exports the state root from the home env file for readers and children", (t) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "satori-config-env-"));
    const previous = process.env.SATORI_STATE_ROOT;
    t.after(() => {
        if (previous === undefined) delete process.env.SATORI_STATE_ROOT;
        else process.env.SATORI_STATE_ROOT = previous;
        fs.rmSync(home, { recursive: true, force: true });
    });
    t.mock.method(os, "homedir", () => home);
    const configuredRoot = path.join(home, "custom-state");
    fs.mkdirSync(path.join(home, ".satori"));
    fs.writeFileSync(path.join(home, ".satori", ".env"), `SATORI_STATE_ROOT=${configuredRoot}\n`);
    delete process.env.SATORI_STATE_ROOT;

    const config = createMcpConfig();

    assert.equal(config.stateRoot, configuredRoot);
    assert.equal(process.env.SATORI_STATE_ROOT, config.stateRoot);
    assert.equal(config.executionProfile, "offline");
    assert.equal(config.encoderProvider, "Potion");
    assert.equal(config.encoderModel, POTION_MODEL_ID);
    assert.equal(config.encoderOutputDimension, POTION_DIMENSION);
    assert.equal(config.vectorStoreProvider, "Native");
    assert.equal(config.vectorDbPath, path.join(configuredRoot, "vector", "native"));
});

test("VOYAGEAI_API_KEY alone never implicitly enables remote reranking", (t) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "satori-config-voyage-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    t.mock.method(os, "homedir", () => home);

    withEnv({ VOYAGEAI_API_KEY: "pa-ambient-only" }, () => {
        const config = createMcpConfig();
        assert.equal(config.encoderProvider, "Potion");
        assert.equal(config.rerankerProvider, "none");
    });

    withEnv({ VOYAGEAI_API_KEY: "pa-explicit", SATORI_RERANKER_PROVIDER: "voyage" }, () => {
        const config = createMcpConfig();
        assert.equal(config.encoderProvider, "Potion");
        assert.equal(config.rerankerProvider, "voyage");
    });
});

test("retired connected providers and vector stores fail with actionable guidance", (t) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "satori-config-retired-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    t.mock.method(os, "homedir", () => home);

    for (const provider of ["OpenAI", "VoyageAI", "Gemini"]) {
        withEnv({ EMBEDDING_PROVIDER: provider }, () => {
            assert.throws(createMcpConfig, /is no longer supported; Satori uses local Potion embeddings/);
        });
    }
    withEnv({ VECTOR_STORE_PROVIDER: "Milvus" }, () => {
        assert.throws(createMcpConfig, /VECTOR_STORE_PROVIDER='Milvus' is no longer supported/);
    });
    withEnv({ VECTOR_STORE_PROVIDER: "LanceDB" }, () => {
        assert.throws(createMcpConfig, /VECTOR_STORE_PROVIDER='LanceDB' is no longer supported/);
    });
    withEnv({ LANCEDB_PATH: "/tmp/old-lancedb" }, () => {
        assert.throws(createMcpConfig, /LANCEDB_PATH is no longer supported/);
    });
    withEnv({ MILVUS_ADDRESS: "localhost:19530" }, () => {
        assert.throws(createMcpConfig, /MILVUS_ADDRESS is no longer supported/);
    });
    withEnv({ SATORI_RUNTIME_PROFILE: "connected" }, () => {
        assert.throws(createMcpConfig, /SATORI_RUNTIME_PROFILE='connected' is no longer supported/);
    });
});

test("configuration summary logs local Potion and Native fields without leaking secrets", (t) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "satori-config-summary-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    t.mock.method(os, "homedir", () => home);
    const messages: string[] = [];
    t.mock.method(console, "log", (message: string) => messages.push(message));

    withEnv({ VOYAGEAI_API_KEY: "pa-super-secret", SATORI_RERANKER_PROVIDER: "voyage" }, () => {
        const config = createMcpConfig();
        logConfigurationSummary(config);
        assert.equal(messages.includes("[MCP]   Embedding Provider: Potion"), true);
        assert.equal(messages.includes("[MCP]   Vector Store: Native"), true);
        assert.equal(messages.includes(`[MCP]   Vector DB Path: ${config.vectorDbPath}`), true);
        assert.equal(messages.includes("[MCP]   Reranker Provider: voyage"), true);
        assert.equal(messages.some((line) => line.includes("pa-super-secret")), false);
    });
});
