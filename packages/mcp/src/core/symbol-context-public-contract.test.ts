import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import {
    SYMBOL_CONTEXT_LIMITS,
    composePublicSymbolContextEnvelope,
    exactSymbolOpenRequestSchema,
    openSymbolRequestSchema,
    resolveSymbolContextOperation,
} from "./symbol-context-public-contract.js";
import type { ComposedSymbolContext } from "./symbol-context-composer.js";

const phase0Contract = JSON.parse(fs.readFileSync(new URL(
    "../../../../evals/agent-discovery/bounded-symbol-context-phase-0.json",
    import.meta.url,
), "utf8"));

test("public symbol-context limits remain identical to the frozen Phase 0 vectors", () => {
    assert.deepEqual(SYMBOL_CONTEXT_LIMITS, {
        defaultSourceBytes: phase0Contract.limits.defaultSourceBytes,
        maxSourceBytes: phase0Contract.limits.maxSourceBytes,
        defaultSourceLines: phase0Contract.limits.defaultSourceLines,
        maxSourceLines: phase0Contract.limits.maxSourceLines,
        defaultExcerpts: phase0Contract.limits.defaultExcerpts,
        maxExcerpts: phase0Contract.limits.maxExcerpts,
        maxExcerptBytes: phase0Contract.limits.maxExcerptBytes,
        defaultSiblings: phase0Contract.limits.defaultSiblings,
        maxSiblings: phase0Contract.limits.maxSiblings,
        defaultEdgesPerDirection: phase0Contract.limits.defaultEdgesPerDirection,
        maxEdgesPerDirection: phase0Contract.limits.maxEdgesPerDirection,
        defaultTotalResponseBytes: phase0Contract.limits.defaultTotalResponseBytes,
        hardResponseLimitBytes: phase0Contract.limits.hardResponseLimitBytes,
        maxInspectableSourceBytes: phase0Contract.limits.maxInspectableSourceBytes,
        emergencyErrorLimitBytes: phase0Contract.limits.emergencyErrorLimitBytes,
        acceptedErrorLimitBytes: phase0Contract.limits.v2ErrorLimitBytes,
    });
});

test("exact-symbol open requests are validated as one unit with every actionable error at stable paths", () => {
    const parsed = openSymbolRequestSchema.safeParse({
        contractVersion: 1,
        symbolId: "syminst_a",
        symbolLabel: "processPayment",
        context: { preset: "definition" },
        continuation: { kind: "caller_page", fingerprint: "fixture", cursor: "fixture" },
    });
    assert.equal(parsed.success, false);
    if (parsed.success) return;
    const paths = parsed.error.issues.map((issue) => issue.path.join(".")).sort();
    // Unsupported contractVersion, conflicting identities, and conflicting
    // context/continuation operations all appear in one response.
    assert.deepEqual(paths, ["context", "contractVersion", "symbolId"]);
    const messages = parsed.error.issues.map((issue) => issue.message);
    assert.ok(messages.some((message) => message.includes("contractVersion")), messages.join(" | "));
    assert.ok(messages.some((message) => message.includes("exactly one of symbolId or symbolLabel")), messages.join(" | "));
    assert.ok(messages.some((message) => message.includes("exactly one of context or continuation")), messages.join(" | "));
});

test("exact-symbol unit validation surfaces inner shape violations at nested paths", () => {
    const parsed = openSymbolRequestSchema.safeParse({
        contractVersion: 2,
        symbolId: "syminst_a",
        context: {},
    });
    assert.equal(parsed.success, false);
    if (parsed.success) return;
    const paths = parsed.error.issues.map((issue) => issue.path.join(".")).sort();
    assert.deepEqual(paths, ["context.preset"]);
});

test("exact-symbol unit validation flattens continuation union sub-issues", () => {
    const parsed = openSymbolRequestSchema.safeParse({
        contractVersion: 2,
        symbolId: "syminst_a",
        continuation: { kind: "source_range", fingerprint: "sha256_x", startLine: 5, endLine: 1 },
    });
    assert.equal(parsed.success, false);
    if (parsed.success) return;
    const issues = parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
    assert.ok(issues.some((issue) => issue.startsWith("continuation.endLine:")), issues.join(" | "));
});

test("exact and direct-span schemas implement every frozen discrimination vector", () => {
    for (const fixture of phase0Contract.wireContract.schemaCases) {
        const parsed = openSymbolRequestSchema.safeParse(fixture.openSymbol);
        assert.equal(parsed.success, fixture.acceptedVariant !== null, fixture.id);
        if (fixture.acceptedVariant === "exact_symbol_v2") {
            assert.equal(exactSymbolOpenRequestSchema.safeParse(fixture.openSymbol).success, true, fixture.id);
        }
    }
});

test("exact-symbol schemas coerce string contractVersion '2' to integer 2 while rejecting missing or unsupported versions", () => {
    for (const rawVersion of ["2", " 2 "]) {
        const parsedOpen = openSymbolRequestSchema.parse({
            contractVersion: rawVersion,
            symbolId: "syminst_a",
        });
        assert.equal(parsedOpen.contractVersion, 2);

        const parsedExact = exactSymbolOpenRequestSchema.parse({
            contractVersion: rawVersion,
            symbolId: "syminst_a",
            context: { preset: "definition" },
        });
        assert.equal(parsedExact.contractVersion, 2);
    }

    for (const badVersion of [undefined, null, 1, "1", "2.0", "v2", true]) {
        const parsedOpen = openSymbolRequestSchema.safeParse({
            ...(badVersion !== undefined ? { contractVersion: badVersion } : {}),
            symbolId: "syminst_a",
            context: { preset: "definition" },
        });
        assert.equal(parsedOpen.success, false, `expected rejection for ${String(badVersion)}`);
        assert.equal(
            exactSymbolOpenRequestSchema.safeParse({
                ...(badVersion !== undefined ? { contractVersion: badVersion } : {}),
                symbolId: "syminst_a",
                context: { preset: "definition" },
            }).success,
            false,
            `expected exact schema rejection for ${String(badVersion)}`,
        );
    }
});

test("exact request strings are trimmed and blank identity or continuation values are rejected", () => {
    const trimmed = exactSymbolOpenRequestSchema.parse({
        contractVersion: 2,
        symbolId: "  sym_target  ",
        continuation: {
            kind: "caller_page",
            fingerprint: "  sha256_callers_fixture  ",
            cursor: "  canonical-cursor  ",
        },
    });
    assert.equal(trimmed.symbolId, "sym_target");
    assert.equal(trimmed.continuation?.kind, "caller_page");
    if (trimmed.continuation?.kind !== "caller_page") return;
    const continuation = trimmed.continuation as {
        kind: "caller_page";
        fingerprint: string;
        cursor: string;
    };
    assert.equal(continuation.fingerprint, "sha256_callers_fixture");
    assert.equal(continuation.cursor, "canonical-cursor");

    const invalidRequests = [
        {
            contractVersion: 2,
            symbolId: " ",
            context: { preset: "definition" },
        },
        {
            contractVersion: 2,
            symbolId: "sym_target",
            continuation: {
                kind: "source_range",
                fingerprint: " ",
                startLine: 1,
                endLine: 1,
            },
        },
        {
            contractVersion: 2,
            symbolId: "sym_target",
            continuation: {
                kind: "caller_page",
                fingerprint: "sha256_callers_fixture",
                cursor: " ",
            },
        },
        {
            contractVersion: 2,
            symbolId: "sym_target",
            context: {
                preset: "definition",
                budgets: { totalResponseBytes: 1 },
            },
        },
    ];
    for (const request of invalidRequests) {
        assert.equal(exactSymbolOpenRequestSchema.safeParse(request).success, false);
    }
});

test("preset resolution applies explicit overrides and clamps every public budget", () => {
    const request = exactSymbolOpenRequestSchema.parse({
        contractVersion: 2,
        symbolId: "sym_target",
        context: {
            preset: "call_context",
            query: "where is the transaction committed",
            include: {
                source: false,
                lexicalContext: true,
                callers: false,
            },
            budgets: {
                sourceBytes: 99_999,
                sourceLines: 99_999,
                excerpts: 99,
                siblings: 99,
                edgesPerDirection: 99,
                totalResponseBytes: 99_999,
            },
        },
    });
    const resolved = resolveSymbolContextOperation({ mode: "annotated", request });
    assert.equal(resolved.kind, "context");
    if (resolved.kind !== "context") return;
    assert.deepEqual(resolved.effectiveRequest.include, {
        source: false,
        siblings: true,
        callers: false,
        callees: true,
        lexicalContext: true,
    });
    assert.deepEqual(resolved.effectiveRequest.budgets, {
        sourceBytes: 16_384,
        sourceLines: 250,
        excerpts: 6,
        siblings: 20,
        edgesPerDirection: 20,
        totalResponseBytes: 32_768,
    });
    assert.equal(resolved.query, "where is the transaction committed");
    assert.ok(resolved.budgets.maxSerializedResponseBytes < 32_768);
});

test("continuation resolution scopes evidence and does not echo its fingerprint or cursor", () => {
    const request = exactSymbolOpenRequestSchema.parse({
        contractVersion: 2,
        symbolId: "sym_target",
        continuation: {
            kind: "caller_page",
            fingerprint: "sha256_callers_fixture",
            cursor: "canonical-cursor",
            pageSize: 999,
        },
    });
    const resolved = resolveSymbolContextOperation({ mode: "plain", request });
    assert.equal(resolved.kind, "continuation");
    if (resolved.kind !== "continuation") return;
    assert.deepEqual(resolved.include, {
        source: false,
        siblings: false,
        callers: true,
        callees: false,
    });
    assert.equal(resolved.continuation.kind, "caller_page");
    if (resolved.continuation.kind !== "caller_page") return;
    assert.equal(resolved.continuation.pageSize, 20);
    assert.deepEqual(resolved.effectiveRequest.continuation, { kind: "caller_page" });
    assert.equal(JSON.stringify(resolved.effectiveRequest).includes("sha256_callers_fixture"), false);
    assert.equal(JSON.stringify(resolved.effectiveRequest).includes("canonical-cursor"), false);
});

test("source continuation resolution preserves its validated range", () => {
    const request = exactSymbolOpenRequestSchema.parse({
        contractVersion: 2,
        symbolId: "sym_target",
        continuation: {
            kind: "source_range",
            fingerprint: "sha256_source_fixture",
            startLine: 12,
            endLine: 24,
        },
    });
    const resolved = resolveSymbolContextOperation({ mode: "plain", request });
    assert.equal(resolved.kind, "continuation");
    if (resolved.kind !== "continuation") return;
    assert.deepEqual(resolved.include, {
        source: true,
        siblings: false,
        callers: false,
        callees: false,
    });
    assert.deepEqual(resolved.continuation, {
        kind: "source_range",
        fingerprint: "sha256_source_fixture",
        startLine: 12,
        endLine: 24,
    });
    assert.deepEqual(resolved.effectiveRequest.continuation, { kind: "source_range" });
});

test("replay metadata is validated for each continuation kind and excluded from the composer request", () => {
    const source = { kind: "source_range", fingerprint: "source", startLine: 1, endLine: 2 };
    const callers = { kind: "caller_page", fingerprint: "callers", cursor: "cursor", pageSize: 2 };
    const callees = { ...callers, kind: "callee_page" };
    const open = { contractVersion: 2, symbolId: "sym_target" };
    for (const [requestFields, metadata] of [
        [source, { domains: ["symbol", "source"] }],
        [callers, { domains: ["symbol", "relationships"], terminal: false }],
        [callees, { domains: ["symbol", "relationships"], terminal: false }],
    ] as const) {
        const continuation = { ...requestFields, ...metadata };
        const request = exactSymbolOpenRequestSchema.parse({ ...open, continuation });
        const resolved = resolveSymbolContextOperation({ mode: "plain", request });
        assert.equal(resolved.kind, "continuation");
        if (resolved.kind === "continuation") assert.deepEqual(resolved.continuation, requestFields);
        assert.equal(openSymbolRequestSchema.safeParse({
            ...open, continuation: { ...continuation, unrelated: true },
        }).success, false);
    }

    for (const invalid of [
        { ...source, domains: ["symbol", "relationships"] },
        { ...source, terminal: false },
        { ...callers, domains: ["symbol", "source"] },
        { ...callers, terminal: true },
    ]) {
        assert.equal(openSymbolRequestSchema.safeParse({ ...open, continuation: invalid }).success, false);
    }
});

test("public envelope reserves its prefix inside the caller-clamped total response budget", () => {
    const request = exactSymbolOpenRequestSchema.parse({
        contractVersion: 2,
        symbolId: "sym_target",
        context: { preset: "definition" },
    });
    const resolved = resolveSymbolContextOperation({ mode: "plain", request });
    assert.equal(resolved.kind, "context");
    if (resolved.kind !== "context") return;
    const context = {
        status: "ok",
        symbol: { symbolId: "sym_target" },
        source: { status: "not_requested" },
    };
    const envelope = composePublicSymbolContextEnvelope({
        effectiveRequest: resolved.effectiveRequest,
        context: context as unknown as ComposedSymbolContext,
    });
    const prefixBytes = Buffer.byteLength(JSON.stringify(envelope), "utf8")
        - Buffer.byteLength(JSON.stringify(context), "utf8");
    assert.equal(
        resolved.budgets.maxSerializedResponseBytes + prefixBytes,
        resolved.effectiveRequest.budgets.totalResponseBytes,
    );
});

test("public envelope projects only frozen fields and cannot be overwritten by internal keys", () => {
    const request = exactSymbolOpenRequestSchema.parse({
        contractVersion: 2,
        symbolId: "sym_target",
        context: { preset: "definition" },
    });
    const resolved = resolveSymbolContextOperation({ mode: "plain", request });
    assert.equal(resolved.kind, "context");
    if (resolved.kind !== "context") return;

    const envelope = composePublicSymbolContextEnvelope({
        effectiveRequest: resolved.effectiveRequest,
        context: {
            status: "ok",
            symbol: { symbolId: "sym_target" },
            outline: { siblings: { items: [], returnedCount: 0, availableCount: 0, truncated: false } },
            source: { status: "not_requested" },
            relationships: {
                callers: { status: "not_requested", relationship: "caller" },
                callees: { status: "not_requested", relationship: "callee" },
            },
            authority: {
                vector: "not_required",
                navigation: "remote_generation_proven",
                source: { freshness: "not_requested", spanResolution: "not_requested" },
                relationships: "not_requested",
            },
            continuations: [],
            limitations: [],
            formatVersion: 999,
            kind: "internal_kind",
            effectiveRequest: { callerControlled: true },
            internalOnly: "must_not_escape",
        } as unknown as ComposedSymbolContext,
    });

    assert.equal(envelope.formatVersion, 2);
    assert.equal(envelope.kind, "symbol_context");
    assert.equal(envelope.effectiveRequest, resolved.effectiveRequest);
    assert.equal(Object.prototype.hasOwnProperty.call(envelope, "internalOnly"), false);
});

test("implementation preset includes bounded callers and callees by default while honoring explicit overrides", () => {
    const defaultRequest = exactSymbolOpenRequestSchema.parse({
        contractVersion: 2,
        symbolId: "sym_target",
        context: { preset: "implementation", query: "how target validates readiness" },
    });
    const defaultResolved = resolveSymbolContextOperation({ mode: "plain", request: defaultRequest });
    assert.equal(defaultResolved.kind, "context");
    if (defaultResolved.kind !== "context") return;
    assert.deepEqual(defaultResolved.effectiveRequest.include, {
        source: true,
        siblings: true,
        callers: true,
        callees: true,
        lexicalContext: true,
    });

    const overrideRequest = exactSymbolOpenRequestSchema.parse({
        contractVersion: 2,
        symbolId: "sym_target",
        context: {
            preset: "implementation",
            include: { callers: false, callees: false },
        },
    });
    const overrideResolved = resolveSymbolContextOperation({ mode: "plain", request: overrideRequest });
    assert.equal(overrideResolved.kind, "context");
    if (overrideResolved.kind !== "context") return;
    assert.deepEqual(overrideResolved.effectiveRequest.include, {
        source: true,
        siblings: true,
        callers: false,
        callees: false,
        lexicalContext: true,
    });
});

test("text format uses full totalResponseBytes budget without subtracting JSON envelope prefix", () => {
    const request = exactSymbolOpenRequestSchema.parse({
        contractVersion: 2,
        symbolId: "sym_target",
        context: { preset: "definition", budgets: { totalResponseBytes: 4_096 } },
    });
    const textResolved = resolveSymbolContextOperation({ mode: "plain", format: "text", request });
    assert.equal(textResolved.kind, "context");
    if (textResolved.kind !== "context") return;
    assert.equal(textResolved.budgets.maxSerializedResponseBytes, 4_096);
});
