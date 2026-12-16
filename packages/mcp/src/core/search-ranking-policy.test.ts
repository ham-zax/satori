import assert from "node:assert/strict";
import test from "node:test";
import { buildSearchQueryPlan, parseSearchOperators } from "./search-query-planning.js";
import { resolveSearchAnswerFocus } from "./search-answer-focus.js";
import {
    buildSearchCandidateProvenance,
    classifyPathCategory,
    preferImplementationCandidates,
    shouldIncludeCategoryInScope,
} from "./search-ranking-policy.js";

test("path classification remains an eligibility control, not a relevance score", () => {
    assert.equal(classifyPathCategory("src/core/search.ts"), "core");
    assert.equal(classifyPathCategory("tests/search.test.ts"), "tests");
    assert.equal(classifyPathCategory("docs/search.md"), "docs");
    assert.equal(shouldIncludeCategoryInScope("runtime", "docs"), false);
    assert.equal(shouldIncludeCategoryInScope("docs", "docs"), true);
});

test("candidate provenance reports retrieval and exact evidence without score policy", () => {
    const provenance = buildSearchCandidateProvenance({
        result: { relativePath: "src/search.ts" },
        exactMatchPinned: true,
        exactLexicalMatch: true,
        rerankAdjusted: true,
        retrievalPasses: ["expanded", "primary"],
        backendScoreKindsSeen: ["dense_similarity"],
    });

    assert.deepEqual(provenance, {
        retrievalPasses: ["expanded", "primary"],
        backendScoreKinds: ["dense_similarity"],
        semanticCandidate: true,
        lexicalCandidate: false,
        rerankAdjusted: true,
        exactMatchPinned: true,
        ownerRepairApplied: false,
    });
});


test("named MCP integrations share adapter classification without absorbing arbitrary servers", () => {
    assert.equal(classifyPathCategory("packages/example-mcp-server/src/index.ts"), "adapter");
    assert.equal(classifyPathCategory("packages/example_mcp_client/src/service.ts"), "adapter");
    assert.equal(classifyPathCategory("packages/http-server/src/index.ts"), "entrypoint");
    assert.equal(classifyPathCategory("packages/example-mcp-server/tests/client.test.ts"), "tests");
});

test("implementation preference preserves explicit intent and provider order within each role", () => {
    const candidates = ["tests/a.test.ts", "tools/a.ts", "src/core/b.ts", "src/core/a.ts", "tests/b.test.ts"];
    const prefer = (query: string, hasPathConstraint = false) => {
        const parsed = parseSearchOperators(query);
        const plan = buildSearchQueryPlan(parsed.semanticQuery, true, parsed);
        return preferImplementationCandidates({
            candidates, relativePath: (path) => path,
            answerFocus: resolveSearchAnswerFocus(plan).focus,
            queryPlan: plan, hasPathConstraint,
        });
    };
    assert.deepEqual(prefer("how does cleanup work"), [
        "src/core/b.ts", "src/core/a.ts", "tools/a.ts", "tests/a.test.ts", "tests/b.test.ts",
    ]);
    assert.deepEqual(prefer("how does tools cleanup work"), [
        "tools/a.ts", "src/core/b.ts", "src/core/a.ts", "tests/a.test.ts", "tests/b.test.ts",
    ]);
    for (const query of ["tests for cleanup", "documentation for cleanup", "configuration for cleanup", "callers of cleanup", "cleanup"]) {
        assert.deepEqual(prefer(query), candidates, query);
    }
    assert.deepEqual(prefer("how does cleanup work", true), candidates);
});

test("neutral owner preference splits neutral queries by role without overriding explicit intent", () => {
    const candidates = ["tests/a.test.ts", "tools/a.ts", "src/core/b.ts", "src/core/a.ts", "tests/b.test.ts"];
    const prefer = (query: string, neutralPrefersImplementation: boolean, hasPathConstraint = false) => {
        const parsed = parseSearchOperators(query);
        const plan = buildSearchQueryPlan(parsed.semanticQuery, true, parsed);
        const answerFocus = resolveSearchAnswerFocus(plan).focus;
        return {
            answerFocus,
            ordered: preferImplementationCandidates({
                candidates, relativePath: (path) => path,
                answerFocus, queryPlan: plan, hasPathConstraint, neutralPrefersImplementation,
            }),
        };
    };
    const enabled = prefer("cleanup", true);
    assert.equal(enabled.answerFocus, "neutral");
    assert.deepEqual(enabled.ordered, [
        "src/core/b.ts", "src/core/a.ts", "tools/a.ts", "tests/a.test.ts", "tests/b.test.ts",
    ]);
    assert.deepEqual(prefer("cleanup", false).ordered, candidates);
    for (const query of ["tests for cleanup", "documentation for cleanup", "configuration for cleanup", "callers of cleanup"]) {
        assert.deepEqual(prefer(query, true).ordered, candidates, query);
    }
    assert.deepEqual(prefer("cleanup", true, true).ordered, candidates);
});

test("schema, IDL, and type-stub sources rank behind executable code in every language", () => {
    // A .proto, .d.ts, or .pyi describes a shape that executable code consumes;
    // it is never the body an implementation query asks for.
    const candidates = [
        { path: "api/contracts/events.proto", name: "events.proto" },
        { path: "internal/wire/events.go", name: "DecodeEvent" },
        { path: "packages/client/src/api.d.ts", name: "ApiClient" },
        { path: "packages/client/src/api.ts", name: "ApiClientImpl" },
        { path: "service/models.pyi", name: "Model" },
        { path: "service/models.py", name: "ModelStore" },
    ];
    const orderNames = (query: string) => {
        const parsed = parseSearchOperators(query);
        const plan = buildSearchQueryPlan(parsed.semanticQuery, true, parsed);
        assert.equal(plan.declarationSeeking, false, query);
        return preferImplementationCandidates({
            candidates,
            relativePath: (candidate) => candidate.path,
            answerFocus: resolveSearchAnswerFocus(plan).focus,
            queryPlan: plan,
            hasPathConstraint: false,
        }).map((candidate) => candidate.name);
    };

    // No schema/IDL/type term: every stub moves behind the executable bodies of
    // the same language while keeping its provider order inside each role.
    assert.deepEqual(orderNames("how does the client handle event decoding"), [
        "DecodeEvent", "ApiClientImpl", "ModelStore",
        "events.proto", "ApiClient", "Model",
    ]);

    // An explicit schema term keeps the contract sources in place.
    assert.deepEqual(orderNames("how does the client handle the protobuf schema for events"), [
        "events.proto", "DecodeEvent", "ApiClient", "ApiClientImpl", "Model", "ModelStore",
    ]);

    // An explicit declaration request keeps every non-executable source in place.
    const declarationQuery = "show me the interface definition for events";
    const declarationParsed = parseSearchOperators(declarationQuery);
    const declarationPlan = buildSearchQueryPlan(declarationParsed.semanticQuery, true, declarationParsed);
    assert.equal(declarationPlan.declarationSeeking, true);
    assert.deepEqual(
        preferImplementationCandidates({
            candidates,
            relativePath: (candidate) => candidate.path,
            answerFocus: resolveSearchAnswerFocus(declarationPlan).focus,
            queryPlan: declarationPlan,
            hasPathConstraint: false,
        }).map((candidate) => candidate.name),
        ["events.proto", "DecodeEvent", "ApiClient", "ApiClientImpl", "Model", "ModelStore"],
    );
});

test("standalone scripts rank behind runtime code unless the query asks for tooling", () => {
    const candidates = [
        { path: "scripts/bench.py", name: "bench.py" },
        { path: "src/core/engine.py", name: "Engine" },
    ];
    const orderNames = (query: string) => {
        const parsed = parseSearchOperators(query);
        const plan = buildSearchQueryPlan(parsed.semanticQuery, true, parsed);
        return preferImplementationCandidates({
            candidates,
            relativePath: (candidate) => candidate.path,
            answerFocus: resolveSearchAnswerFocus(plan).focus,
            queryPlan: plan,
            hasPathConstraint: false,
        }).map((candidate) => candidate.name);
    };

    // Behavioral query: the runtime body wins, the script stays in the result
    // set behind it instead of being dropped or outranking it.
    assert.deepEqual(orderNames("how does the engine handle scoring"), ["Engine", "bench.py"]);
    // Explicit tooling query: the script is the requested answer.
    assert.deepEqual(
        orderNames("where is the benchmark script that scores the engine"),
        ["bench.py", "Engine"],
    );
    assert.deepEqual(
        orderNames("which release automation publishes the engine"),
        ["bench.py", "Engine"],
    );
});

test("behavioral verbs and ambiguous stems do not bypass script or schema demotion", () => {
    const scriptCandidates = [
        { path: "scripts/bench.py", name: "bench.py" },
        { path: "src/core/engine.py", name: "Engine" },
    ];
    const scriptOrder = (query: string) => {
        const parsed = parseSearchOperators(query);
        const plan = buildSearchQueryPlan(parsed.semanticQuery, true, parsed);
        return preferImplementationCandidates({
            candidates: scriptCandidates,
            relativePath: (candidate) => candidate.path,
            answerFocus: resolveSearchAnswerFocus(plan).focus,
            queryPlan: plan,
            hasPathConstraint: false,
            neutralPrefersImplementation: true,
        }).map((candidate) => candidate.name);
    };
    // Generic verbs and prefix lookalikes are behavioral asks, not tooling:
    // "build combinations", "tool calling", "evaluate", "build a nested router".
    for (const query of [
        "how does the engine build combinations of scoring rules",
        "how does the engine handle tool calling results",
        "how does the engine evaluate scoring rules",
        "how does the engine build a nested router for scoring",
    ]) {
        assert.deepEqual(scriptOrder(query), ["Engine", "bench.py"], query);
    }
    // Exact/unambiguous tooling terms still request the script.
    for (const query of [
        "where is the benchmark script that scores the engine",
        "which eval script scores the engine",
        "where is the migration script for the engine schema",
    ]) {
        assert.deepEqual(scriptOrder(query), ["bench.py", "Engine"], query);
    }

    const schemaCandidates = [
        { path: "api/contracts/events.proto", name: "events.proto" },
        { path: "internal/wire/events.go", name: "DecodeEvent" },
    ];
    const schemaOrder = (query: string) => {
        const parsed = parseSearchOperators(query);
        const plan = buildSearchQueryPlan(parsed.semanticQuery, true, parsed);
        return preferImplementationCandidates({
            candidates: schemaCandidates,
            relativePath: (candidate) => candidate.path,
            answerFocus: resolveSearchAnswerFocus(plan).focus,
            queryPlan: plan,
            hasPathConstraint: false,
            neutralPrefersImplementation: true,
        }).map((candidate) => candidate.name);
    };
    // Behavioral pairings demote the stub: "exception type" (type is not a
    // schema stem), "schema changes", and validated collection schema.
    for (const query of [
        "how does the client handle the exception type for events",
        "how does the client handle schema changes for events",
        "where is the collection schema validated for events",
    ]) {
        assert.deepEqual(schemaOrder(query), ["DecodeEvent", "events.proto"], query);
    }
    // Explicit IDL terms and a bare schema ask still request the contract.
    for (const query of [
        "how does the client handle the protobuf schema for events",
        "show me the event schema for decoding",
    ]) {
        assert.deepEqual(schemaOrder(query), ["events.proto", "DecodeEvent"], query);
    }
});

test("implementation preference orders non-executable declarations behind executable code unless query seeks a declaration", () => {
    const candidates = [
        { path: "src/billing/stripe.ts", kind: "interface", name: "StripeWebhookResult" },
        { path: "src/billing/stripe.ts", kind: "struct", name: "DecodableChunk" },
        { path: "src/billing/stripe.ts", kind: "constant", name: "MAX_RETRIES" },
        { path: "src/billing/stripe.ts", kind: "function", name: "handleWebhook" },
        { path: "src/billing/stripe.ts", kind: "method", name: "verifySignature" },
        { path: "tests/stripe.test.ts", kind: "function", name: "testWebhook" },
    ];
    const orderNames = (query: string) => {
        const parsed = parseSearchOperators(query);
        const plan = buildSearchQueryPlan(parsed.semanticQuery, true, parsed);
        return preferImplementationCandidates({
            candidates,
            relativePath: (candidate) => candidate.path,
            symbolKind: (candidate) => candidate.kind,
            answerFocus: resolveSearchAnswerFocus(plan).focus,
            queryPlan: plan,
            hasPathConstraint: false,
            neutralPrefersImplementation: true,
        }).map((candidate) => candidate.name);
    };

    // Behavioral implementation queries demote interface/struct/constant behind executable code.
    assert.deepEqual(
        orderNames("how does billing handle webhook signature verification"),
        ["handleWebhook", "verifySignature", "StripeWebhookResult", "DecodableChunk", "MAX_RETRIES", "testWebhook"],
    );
    assert.deepEqual(
        orderNames("where is the union type validated"),
        ["handleWebhook", "verifySignature", "StripeWebhookResult", "DecodableChunk", "MAX_RETRIES", "testWebhook"],
    );
    // Explicit declaration-seeking queries preserve non-executable declarations in place.
    for (const query of [
        "show me the RetryPolicy interface",
        "where is the StripeWebhookResult interface",
        "how is the RetryPolicy type definition structured",
    ]) {
        assert.deepEqual(
            orderNames(query),
            ["StripeWebhookResult", "DecodableChunk", "MAX_RETRIES", "handleWebhook", "verifySignature", "testWebhook"],
            query,
        );
    }
    // Implicit explanation query routes to documentation focus rather than implementation.
    const explainPlan = buildSearchQueryPlan("where is setup explained", true);
    assert.equal(explainPlan.documentationSeeking, true);
    assert.equal(resolveSearchAnswerFocus(explainPlan).focus, "documentation");
});
