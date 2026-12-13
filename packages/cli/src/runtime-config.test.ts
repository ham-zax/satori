import test from "node:test";
import assert from "node:assert/strict";
import { LATEON_ACTIVATION_POLICY, LATEON_PROFILE_ID } from "./local-runtime-contract.js";
import { evaluateStaticRuntimeConfig } from "./runtime-config.js";

test("retired reranker application mode fails clearly during CLI configuration checks", () => {
    const checks = evaluateStaticRuntimeConfig({ SATORI_RERANK_APPLICATION_MODE: "legacy_rrf" });
    assert.deepEqual(checks, [{
        name: "rerank_application_mode",
        status: "error",
        message: "SATORI_RERANK_APPLICATION_MODE has been removed; the native reranker order is now mandatory.",
        nextStep: "Unset SATORI_RERANK_APPLICATION_MODE.",
    }]);
});

test("static runtime config rejects retired Milvus and connected providers", () => {
    const milvusImplicit = evaluateStaticRuntimeConfig({ VOYAGEAI_API_KEY: "pa-test", MILVUS_ADDRESS: "localhost:19530" });
    assert.equal(milvusImplicit[0]?.name, "vector_store_provider");
    assert.equal(milvusImplicit[0]?.status, "error");
    assert.match(milvusImplicit[0]?.message || "", /MILVUS_ADDRESS is no longer supported/);

    const connectedProfile = evaluateStaticRuntimeConfig({ SATORI_RUNTIME_PROFILE: "connected" });
    assert.equal(connectedProfile[0]?.name, "runtime_profile");
    assert.equal(connectedProfile[0]?.status, "error");
    assert.match(connectedProfile[0]?.message || "", /SATORI_RUNTIME_PROFILE=connected is no longer supported/);

    for (const provider of ["OpenAI", "VoyageAI", "Gemini"]) {
        const checks = evaluateStaticRuntimeConfig({ EMBEDDING_PROVIDER: provider });
        assert.equal(checks[0]?.name, "embedding_provider");
        assert.equal(checks[0]?.status, "error");
        assert.match(checks[0]?.message || "", /is no longer supported; Satori uses local Potion embeddings/);
    }
});

test("static runtime config rejects unknown providers through the unsupported-provider path", () => {
    const checks = evaluateStaticRuntimeConfig({ EMBEDDING_PROVIDER: "Ollama" });

    assert.deepEqual(checks.map((check) => check.name), ["embedding_provider"]);
    assert.equal(checks[0]?.status, "error");
    assert.equal(checks[0]?.message, "Unsupported embedding provider: Ollama. Use Potion.");
    assert.doesNotMatch(checks[0]?.message || "", /VOYAGEAI_API_KEY/);
});

test("static runtime config rejects invalid Potion output dimensions", () => {
    const checks = evaluateStaticRuntimeConfig({
        EMBEDDING_PROVIDER: "Potion",
        EMBEDDING_OUTPUT_DIMENSION: "1024",
        POTION_HELPER_PATH: "/opt/satori/potion/satori-potion",
        POTION_MODEL_PATH: "/opt/satori/potion/model",
    });

    const dimension = checks.find((check) => check.name === "embedding_dimension");
    assert.equal(dimension?.status, "error");
    assert.match(dimension?.message || "", /Invalid embedding output dimension for Potion: 1024\. Use 256/);
});

test("static runtime config accepts the installer-owned Potion offline identity", () => {
    const checks = evaluateStaticRuntimeConfig({
        SATORI_RUNTIME_PROFILE: "offline",
        VECTOR_STORE_PROVIDER: "Native",
        SATORI_VECTOR_PATH: "/tmp/satori-native",
        EMBEDDING_PROVIDER: "Potion",
        EMBEDDING_MODEL: "minishlab/potion-code-16M-v2@e9d2a44ca6a05ac6685f3b23709ea57eb7352d5b",
        EMBEDDING_OUTPUT_DIMENSION: "256",
        POTION_HELPER_PATH: "/opt/satori/potion/satori-potion",
        POTION_MODEL_PATH: "/opt/satori/potion/model",
    });

    assert.equal(checks.some((check) => check.status === "error"), false);
    assert.equal(checks.find((check) => check.name === "potion_artifacts")?.status, "ok");
});

test("static runtime config accepts an absolute shared LateOn model path", () => {
    const checks = evaluateStaticRuntimeConfig({
        SATORI_RUNTIME_PROFILE: "offline",
        VECTOR_STORE_PROVIDER: "Native",
        EMBEDDING_PROVIDER: "Potion",
        EMBEDDING_MODEL: "minishlab/potion-code-16M-v2@e9d2a44ca6a05ac6685f3b23709ea57eb7352d5b",
        EMBEDDING_OUTPUT_DIMENSION: "256",
        POTION_HELPER_PATH: "/opt/satori/potion/satori-potion",
        POTION_MODEL_PATH: "/opt/satori/potion/model",
        SATORI_RERANKER_PROVIDER: "lateon",
        SATORI_LATEON_MODEL_PATH: "/opt/satori/models/lateon-code-edge",
    });

    assert.equal(checks.some((check) => check.status === "error"), false);
    assert.equal(checks.find((check) => check.name === "reranker_provider")?.status, "ok");
});

test("static runtime config rejects an unbound LateOn selection", () => {
    const checks = evaluateStaticRuntimeConfig({
        SATORI_RERANKER_PROVIDER: "lateon",
        SATORI_LATEON_MODEL_PATH: "relative/model",
        POTION_HELPER_PATH: "/opt/satori/potion/satori-potion",
        POTION_MODEL_PATH: "/opt/satori/potion/model",
    });

    const reranker = checks.find((check) => check.name === "reranker_provider");
    assert.equal(reranker?.status, "error");
    assert.match(reranker?.message || "", /absolute SATORI_LATEON_MODEL_PATH/);
});

test("static runtime config exposes the bound LateOn activation policy", () => {
    const bound = evaluateStaticRuntimeConfig({
        SATORI_RUNTIME_PROFILE: "offline",
        VECTOR_STORE_PROVIDER: "Native",
        EMBEDDING_PROVIDER: "Potion",
        EMBEDDING_MODEL: "minishlab/potion-code-16M-v2@e9d2a44ca6a05ac6685f3b23709ea57eb7352d5b",
        EMBEDDING_OUTPUT_DIMENSION: "256",
        POTION_HELPER_PATH: "/opt/satori/potion/satori-potion",
        POTION_MODEL_PATH: "/opt/satori/potion/model",
        SATORI_RERANKER_PROVIDER: "lateon",
        SATORI_LATEON_MODEL_PATH: "/opt/satori/models/lateon-code-edge",
        SATORI_LATEON_ACTIVATION_POLICY: LATEON_ACTIVATION_POLICY,
    });
    const boundCheck = bound.find((check) => check.name === "lateon_activation_policy");
    assert.equal(boundCheck?.status, "ok");
    assert.match(boundCheck?.message || "", new RegExp(`LateOn activation policy: ${LATEON_ACTIVATION_POLICY}\\.`));

    const unbound = evaluateStaticRuntimeConfig({
        SATORI_RUNTIME_PROFILE: "offline",
        VECTOR_STORE_PROVIDER: "Native",
        EMBEDDING_PROVIDER: "Potion",
        EMBEDDING_MODEL: "minishlab/potion-code-16M-v2@e9d2a44ca6a05ac6685f3b23709ea57eb7352d5b",
        EMBEDDING_OUTPUT_DIMENSION: "256",
        POTION_HELPER_PATH: "/opt/satori/potion/satori-potion",
        POTION_MODEL_PATH: "/opt/satori/potion/model",
        SATORI_RERANKER_PROVIDER: "lateon",
        SATORI_LATEON_MODEL_PATH: "/opt/satori/models/lateon-code-edge",
    });
    const unboundCheck = unbound.find((check) => check.name === "lateon_activation_policy");
    assert.equal(unboundCheck?.status, "ok");
    assert.match(unboundCheck?.message || "", /No LateOn activation policy is bound\./);
});

test("static runtime config rejects an invalid LateOn activation policy", () => {
    const checks = evaluateStaticRuntimeConfig({
        SATORI_RUNTIME_PROFILE: "offline",
        VECTOR_STORE_PROVIDER: "Native",
        EMBEDDING_PROVIDER: "Potion",
        EMBEDDING_MODEL: "minishlab/potion-code-16M-v2@e9d2a44ca6a05ac6685f3b23709ea57eb7352d5b",
        EMBEDDING_OUTPUT_DIMENSION: "256",
        POTION_HELPER_PATH: "/opt/satori/potion/satori-potion",
        POTION_MODEL_PATH: "/opt/satori/potion/model",
        SATORI_RERANKER_PROVIDER: "lateon",
        SATORI_LATEON_MODEL_PATH: "/opt/satori/models/lateon-code-edge",
        SATORI_LATEON_ACTIVATION_POLICY: "untrusted_policy_v1",
    });
    const policy = checks.find((check) => check.name === "lateon_activation_policy");
    assert.equal(policy?.status, "error");
    assert.match(policy?.message || "", /Invalid LateOn activation policy: untrusted_policy_v1\./);
});

test("static runtime config ignores a LateOn activation policy without the lateon provider", () => {
    for (const provider of ["none", "voyage"] as const) {
        for (const activationPolicy of [
            LATEON_ACTIVATION_POLICY,
            "untrusted_policy_v1",
        ]) {
            const checks = evaluateStaticRuntimeConfig({
                SATORI_RUNTIME_PROFILE: "offline",
                VECTOR_STORE_PROVIDER: "Native",
                EMBEDDING_PROVIDER: "Potion",
                EMBEDDING_MODEL: "minishlab/potion-code-16M-v2@e9d2a44ca6a05ac6685f3b23709ea57eb7352d5b",
                EMBEDDING_OUTPUT_DIMENSION: "256",
                POTION_HELPER_PATH: "/opt/satori/potion/satori-potion",
                POTION_MODEL_PATH: "/opt/satori/potion/model",
                SATORI_RERANKER_PROVIDER: provider,
                ...(provider === "voyage" ? { VOYAGEAI_API_KEY: "test-voyage-key" } : {}),
                SATORI_LATEON_ACTIVATION_POLICY: activationPolicy,
            });
            assert.equal(
                checks.find((check) => check.name === "lateon_activation_policy"),
                undefined,
            );
        }
    }
});

test("static runtime config rejects the context-v3 policy without the activated profile", () => {
    const checks = evaluateStaticRuntimeConfig({
        SATORI_RUNTIME_PROFILE: "offline",
        VECTOR_STORE_PROVIDER: "Native",
        EMBEDDING_PROVIDER: "Potion",
        EMBEDDING_MODEL: "minishlab/potion-code-16M-v2@e9d2a44ca6a05ac6685f3b23709ea57eb7352d5b",
        EMBEDDING_OUTPUT_DIMENSION: "256",
        POTION_HELPER_PATH: "/opt/satori/potion/satori-potion",
        POTION_MODEL_PATH: "/opt/satori/potion/model",
        SATORI_RERANKER_PROVIDER: "lateon",
        SATORI_LATEON_MODEL_PATH: "/opt/satori/models/lateon-code-edge",
        SATORI_LATEON_PROFILE: "lateon_projection_v2_d16_v1",
        SATORI_LATEON_ACTIVATION_POLICY: LATEON_ACTIVATION_POLICY,
    });
    const policy = checks.find((check) => check.name === "lateon_activation_policy");
    assert.equal(policy?.status, "error");
    assert.match(
        policy?.message || "",
        new RegExp(`SATORI_LATEON_ACTIVATION_POLICY=${LATEON_ACTIVATION_POLICY} requires SATORI_LATEON_PROFILE=${LATEON_PROFILE_ID}; received lateon_projection_v2_d16_v1\\.`),
    );
});

test("static runtime config rejects a non-current activation policy with reinstall guidance", () => {
    const checks = evaluateStaticRuntimeConfig({
        SATORI_RUNTIME_PROFILE: "offline",
        VECTOR_STORE_PROVIDER: "Native",
        EMBEDDING_PROVIDER: "Potion",
        EMBEDDING_MODEL: "minishlab/potion-code-16M-v2@e9d2a44ca6a05ac6685f3b23709ea57eb7352d5b",
        EMBEDDING_OUTPUT_DIMENSION: "256",
        POTION_HELPER_PATH: "/opt/satori/potion/satori-potion",
        POTION_MODEL_PATH: "/opt/satori/potion/model",
        SATORI_RERANKER_PROVIDER: "lateon",
        SATORI_LATEON_MODEL_PATH: "/opt/satori/models/lateon-code-edge",
        SATORI_LATEON_PROFILE: "lateon_offline_quality_projection_v3_d32_v1",
        SATORI_LATEON_ACTIVATION_POLICY: "lateon_d32_owner_default_v1",
    });
    const policy = checks.find((check) => check.name === "lateon_activation_policy");
    assert.equal(policy?.status, "error");
    assert.match(
        policy?.message || "",
        /Invalid LateOn activation policy: lateon_d32_owner_default_v1\./,
    );
    assert.match(policy?.nextStep || "", /Reinstall with `.*install --reranker lateon`/);
});

test("static runtime config rejects a changed Potion model identity", () => {
    const checks = evaluateStaticRuntimeConfig({
        SATORI_RUNTIME_PROFILE: "offline",
        VECTOR_STORE_PROVIDER: "Native",
        EMBEDDING_PROVIDER: "Potion",
        EMBEDDING_MODEL: "minishlab/potion-code-16M-v2@mutable",
        EMBEDDING_OUTPUT_DIMENSION: "256",
        POTION_HELPER_PATH: "/opt/satori/potion/satori-potion",
        POTION_MODEL_PATH: "/opt/satori/potion/model",
    });

    const model = checks.find((check) => check.name === "embedding_model");
    assert.equal(model?.status, "error");
    assert.match(model?.message || "", /requires the pinned model identity/);
});

test("static runtime config enforces the local Potion + Native policy", () => {
    const complete = evaluateStaticRuntimeConfig({
        SATORI_RUNTIME_PROFILE: "offline",
        VECTOR_STORE_PROVIDER: "Native",
        EMBEDDING_PROVIDER: "Potion",
        EMBEDDING_MODEL: "minishlab/potion-code-16M-v2@e9d2a44ca6a05ac6685f3b23709ea57eb7352d5b",
        EMBEDDING_OUTPUT_DIMENSION: "256",
        POTION_HELPER_PATH: "/opt/satori/potion/satori-potion",
        POTION_MODEL_PATH: "/opt/satori/potion/model",
        VOYAGEAI_API_KEY: "retained-but-unreachable",
    });
    assert.equal(complete.some((check) => check.status === "error"), false);

    const invalidEmbedding = evaluateStaticRuntimeConfig({
        SATORI_RUNTIME_PROFILE: "offline",
        VECTOR_STORE_PROVIDER: "Native",
        EMBEDDING_PROVIDER: "VoyageAI",
        VOYAGEAI_API_KEY: "pa-test",
    });
    assert.equal(invalidEmbedding[0]?.name, "embedding_provider");
    assert.equal(invalidEmbedding[0]?.status, "error");

    for (const retiredStore of ["Milvus", "LanceDB"]) {
        const invalidVector = evaluateStaticRuntimeConfig({
            SATORI_RUNTIME_PROFILE: "offline",
            VECTOR_STORE_PROVIDER: retiredStore,
            EMBEDDING_PROVIDER: "Potion",
            ...(retiredStore === "Milvus" ? { MILVUS_ADDRESS: "localhost:19530" } : {}),
        });
        assert.equal(invalidVector[0]?.name, "vector_store_provider");
        assert.equal(invalidVector[0]?.status, "error");
    }
});

test("static runtime config accepts offline Voyage reranking and reports a missing key", () => {
    const base = {
        SATORI_RUNTIME_PROFILE: "offline",
        VECTOR_STORE_PROVIDER: "Native",
        EMBEDDING_PROVIDER: "Potion",
        EMBEDDING_MODEL: "minishlab/potion-code-16M-v2@e9d2a44ca6a05ac6685f3b23709ea57eb7352d5b",
        EMBEDDING_OUTPUT_DIMENSION: "256",
        POTION_HELPER_PATH: "/opt/satori/potion/satori-potion",
        POTION_MODEL_PATH: "/opt/satori/potion/model",
        SATORI_RERANKER_PROVIDER: "voyage",
    };
    const configured = evaluateStaticRuntimeConfig({
        ...base,
        VOYAGEAI_API_KEY: "test-voyage-key",
    });
    const reranker = configured.find((check) => check.name === "reranker_provider");
    assert.equal(reranker?.status, "ok");
    assert.match(reranker?.message || "", /Voyage reranking is online/);
    assert.equal(configured.some((check) => check.status === "error"), false);

    const missingKey = evaluateStaticRuntimeConfig({
        ...base,
        VOYAGEAI_API_KEY: "",
    });
    const missingKeyCheck = missingKey.find((check) => check.name === "reranker_api_key");
    assert.equal(missingKeyCheck?.status, "error");
    assert.match(missingKeyCheck?.message || "", /VOYAGEAI_API_KEY/);
});
