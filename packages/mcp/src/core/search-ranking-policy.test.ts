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
