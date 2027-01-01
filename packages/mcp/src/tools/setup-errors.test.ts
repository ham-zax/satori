import test from "node:test";
import assert from "node:assert/strict";
import { classifyVectorBackendError, formatManageVectorBackendError, formatSearchVectorBackendError } from "./setup-errors.js";

test("classifyVectorBackendError treats a stopped backend as unreachable before generic auth failures", () => {
    const diagnostic = classifyVectorBackendError(
        new Error("16 UNAUTHENTICATED: The action is unavailable under current cluster status STOPPED.")
    );

    assert.equal(diagnostic?.code, "VECTOR_BACKEND_UNREACHABLE");
    assert.match(diagnostic?.message || "", /Vector backend is unreachable/);
    assert.equal(diagnostic?.hints.backend.provider, "unknown");
    assert.equal(diagnostic?.hints.backend.retryable, true);
    assert.match(diagnostic?.hints.backend.nextSteps.join(" "), /backend is running/);
});

test("classifyVectorBackendError maps common transport failures to stable backend codes", () => {
    assert.equal(classifyVectorBackendError(new Error("Connection closed"))?.code, "VECTOR_BACKEND_CONNECTION_CLOSED");
    assert.equal(classifyVectorBackendError(new Error("4 DEADLINE_EXCEEDED: Deadline exceeded after 15s"))?.code, "VECTOR_BACKEND_TIMEOUT");
    assert.equal(classifyVectorBackendError(new Error("ECONNREFUSED 127.0.0.1:19530"))?.code, "VECTOR_BACKEND_UNREACHABLE");
    assert.equal(classifyVectorBackendError(new Error("invalid token: unauthenticated"))?.code, "VECTOR_BACKEND_AUTH_FAILED");
});

test("classifyVectorBackendError ignores unrelated non-vector errors", () => {
    assert.equal(classifyVectorBackendError(new Error("Feature unavailable for this account")), null);
    assert.equal(classifyVectorBackendError(new Error("Permission denied while reading local config")), null);
    assert.equal(classifyVectorBackendError({ reason: "unauthorized user role" }), null);
});

test("formatSearchVectorBackendError returns a deterministic not_ready search envelope", () => {
    const diagnostic = classifyVectorBackendError(new Error("Connection closed"));
    assert.ok(diagnostic);

    const response = formatSearchVectorBackendError({
        path: "/repo",
        query: "auth",
        scope: "runtime",
        groupBy: "symbol",
        resultMode: "grouped",
        limit: 10,
    }, diagnostic);
    const payload = JSON.parse(response.content[0].text);

    assert.doesNotMatch(response.content[0].text, /\n\s+"/);
    assert.equal(payload.status, "not_ready");
    assert.equal(payload.reason, "vector_backend_unavailable");
    assert.equal(payload.code, "VECTOR_BACKEND_CONNECTION_CLOSED");
    assert.equal(payload.freshnessDecision, undefined);
    assert.deepEqual(payload.results, []);
    assert.equal(payload.hints.backend.code, "VECTOR_BACKEND_CONNECTION_CLOSED");
    assert.doesNotMatch(payload.message, /Connection closed/);
    assert.doesNotMatch(JSON.stringify(payload), /cloud\.|MILVUS_ADDRESS/);
    assert.match(payload.message, /backend health, provider environment, network connectivity/);
    assert.match(payload.hints.backend.nextSteps.join(" "), /MISSING_PROVIDER_CONFIG/);
    assert.match(payload.hints.backend.nextSteps.join(" "), /confirming the backend is healthy/);
});

test("formatManageVectorBackendError returns a deterministic manage_index envelope", () => {
    const diagnostic = classifyVectorBackendError(
        new Error("16 UNAUTHENTICATED: The action is unavailable under current cluster status STOPPED.")
    );
    assert.ok(diagnostic);

    const response = formatManageVectorBackendError("sync", "/repo", diagnostic);
    const payload = JSON.parse(response.content[0].text);

    assert.doesNotMatch(response.content[0].text, /\n\s+"/);
    assert.equal(payload.tool, "manage_index");
    assert.equal(payload.version, 1);
    assert.equal(payload.status, "error");
    assert.equal(payload.reason, "vector_backend_unavailable");
    assert.equal(payload.action, "sync");
    assert.equal(payload.path, "/repo");
    assert.equal(payload.code, "VECTOR_BACKEND_UNREACHABLE");
    assert.match(payload.humanText, /Vector backend is unreachable/);
    assert.equal(payload.hints.backend.code, "VECTOR_BACKEND_UNREACHABLE");
    assert.doesNotMatch(payload.message, /UNAUTHENTICATED/);
});
