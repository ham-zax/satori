import assert from "node:assert/strict";
import test from "node:test";
import { renderSearchResponseText } from "./search-text-renderer.js";

const groupedEnvelope = {
    formatVersion: 3,
    status: "ok",
    structuralAnalysis: { analyzedFiles: 120, supportedFiles: 118, skippedFiles: 2 },
    path: "/repo",
    codebaseRoot: "/repo",
    query: "where is billing charged to a card by the payments team",
    scope: "runtime",
    groupBy: "symbol",
    limit: 50,
    resultMode: "grouped",
    resultCounts: {
        requestedTotal: 50,
        effectiveFrozenTotal: 50,
        availableGroupCount: 5,
        returnedGroupCount: 2,
        remainingGroupCount: 3,
    },
    disclosure: {
        policyVersion: "search_disclosure_v1",
        availableGroupCount: 5,
        returnedGroupCount: 2,
        omittedGroupCount: 3,
        truncated: true,
        reasons: ["initial_budget"],
    },
    continuation: { handle: "handle_1", cursor: "cursor_abc", nextOffset: 2, remainingGroupCount: 3 },
    warnings: [{
        code: "SEARCH_SNAPSHOT_STALE",
        severity: "caution",
        blocksUse: false,
        message: "results may be stale",
    }],
    recommendedNextAction: {
        resultIndex: 0,
        tool: "read_file",
        args: { path: "/repo/src/billing.ts", start_line: 42, end_line: 48 },
        reason: "Open the exact symbol source.",
    },
    hints: {
        version: 1,
        literalCoverage: {
            status: "partial",
            inspectionStatus: "partial",
            returnedOccurrences: 3,
            matchedOccurrences: 9,
        },
    },
    results: [
        {
            target: {
                file: "src/billing.ts",
                span: { startLine: 42, endLine: 48 },
                symbolId: "sym_billing",
            },
            displayLabel: "function chargeCard",
            symbolKind: "function",
            language: "typescript",
            quality: { owner: "high", semantic: "high" },
            preview: "export function chargeCard() { return runBilling(); }",
            sourceExcerpt: {
                file: "src/billing.ts",
                symbolId: "sym_billing",
                span: { startLine: 42, endLine: 48 },
                returnedSpan: { startLine: 42, endLine: 44 },
                completeSymbolReturned: false,
                truncated: true,
                content: "export function chargeCard() {\n  return runBilling();\n}",
                sourceAuthority: "publication_hash_matched",
            },
            navigation: { graph: "ready", inbound: "verify" },
        },
        {
            target: {
                file: "src/refunds.ts",
                span: { startLine: 10, endLine: 20 },
            },
            displayLabel: "function refundOrder",
            symbolKind: "function",
            language: "typescript",
            quality: { owner: "medium", semantic: "medium" },
            preview: "export function refundOrder() {\n  return reverseCharge();\n}",
            navigation: { graph: "unavailable" },
        },
    ],
};

test("grouped text rendering puts results first with line-numbered excerpt and preview", () => {
    const text = renderSearchResponseText(groupedEnvelope);
    const lines = text.split("\n");

    assert.equal(lines[0], "1. src/billing.ts:42-48 [function chargeCard] (sym_billing)");
    assert.ok(text.includes("  42 export function chargeCard() {"));
    assert.ok(text.includes("  43   return runBilling();"));
    assert.ok(text.includes("  44 }"));
    assert.equal(lines[4], "2. src/refunds.ts:10-20 [function refundOrder]");
    assert.ok(text.includes("  export function refundOrder() {"));
    assert.ok(text.includes("    return reverseCharge();"));

    // No metadata preamble: neither the query nor absolute paths leak in.
    assert.doesNotMatch(text, /where is billing charged/);
    assert.doesNotMatch(text, /\/repo/);
    assert.doesNotMatch(text, /formatVersion|resultCounts|codebaseRoot/);
});

test("grouped footer carries count, cursor, literal coverage, warnings, and next action", () => {
    const text = renderSearchResponseText(groupedEnvelope);
    const footer = text.split("\n").at(-1);
    assert.equal(
        footer,
        "-- 2/5 results; cursor=cursor_abc; literal=partial 3/9; warnings=SEARCH_SNAPSHOT_STALE; next=read_file#0",
    );
});

test("grouped text rendering is at least 50% smaller than the JSON envelope", () => {
    const text = renderSearchResponseText(groupedEnvelope);
    const jsonBytes = Buffer.byteLength(JSON.stringify(groupedEnvelope, null, 2), "utf8");
    const textBytes = Buffer.byteLength(text, "utf8");
    assert.ok(
        textBytes < jsonBytes * 0.5,
        `text (${textBytes}B) should be <50% of JSON (${jsonBytes}B)`,
    );
});

test("raw text rendering numbers chunk content and keeps a minimal footer", () => {
    const envelope = {
        formatVersion: 3,
        status: "ok",
        path: "/repo",
        codebaseRoot: "/repo",
        query: "const a",
        scope: "runtime",
        groupBy: "symbol",
        limit: 10,
        resultMode: "raw",
        recommendedNextAction: {
            tool: "read_file",
            args: { path: "/repo/src/raw.ts", start_line: 5, end_line: 7 },
            reason: "Read the chunk range.",
        },
        results: [{
            kind: "chunk",
            file: "src/raw.ts",
            span: { startLine: 5, endLine: 7 },
            language: "typescript",
            content: "const a = 1;\nconst b = 2;",
            score: 0.9,
            symbolLabel: "const a",
            symbolId: "sym_a",
            stalenessBucket: "current",
        }],
    };

    const text = renderSearchResponseText(envelope);
    assert.ok(text.startsWith("1. src/raw.ts:5-7 [const a] (sym_a)\n"));
    assert.ok(text.includes("  5 const a = 1;"));
    assert.ok(text.includes("  6 const b = 2;"));
    assert.equal(text.split("\n").at(-1), "-- 1 results; next=read_file");
});

test("envelope-level hydratedExactSource renders on the top hit", () => {
    const envelope = {
        ...groupedEnvelope,
        results: [{
            target: { file: "src/billing.ts", span: { startLine: 42, endLine: 48 }, symbolId: "sym_billing" },
            displayLabel: "function chargeCard",
            language: "typescript",
            quality: { owner: "high", semantic: "high" },
            preview: "preview only",
            navigation: { graph: "ready", inbound: "verify" },
        }],
        hydratedExactSource: {
            file: "src/billing.ts",
            symbolId: "sym_billing",
            span: { startLine: 42, endLine: 48 },
            returnedSpan: { startLine: 42, endLine: 43 },
            completeSymbolReturned: true,
            truncated: false,
            content: "export function chargeCard() {\n  return runBilling();\n}",
            sourceAuthority: "publication_hash_matched",
        },
    };

    const text = renderSearchResponseText(envelope);
    assert.ok(text.includes("  42 export function chargeCard() {"));
    assert.doesNotMatch(text, /preview only/);
});

test("blocked envelopes lead with status, reason, code, and message", () => {
    const text = renderSearchResponseText({
        formatVersion: 3,
        status: "not_ready",
        reason: "indexing",
        code: "SEARCH_INDEXING",
        path: "/repo",
        query: "billing",
        resultMode: "grouped",
        message: "Indexing in progress; retry shortly.",
        retryAfterMs: 1500,
        warnings: [{ code: "SEARCH_SNAPSHOT_STALE", severity: "caution", blocksUse: false, message: "stale" }],
        recommendedNextAction: { tool: "manage_index", args: { action: "status" }, reason: "Check indexing status." },
        results: [],
    });

    const lines = text.split("\n");
    assert.equal(lines[0], "status=not_ready reason=indexing code=SEARCH_INDEXING");
    assert.equal(lines[1], "Indexing in progress; retry shortly.");
    assert.equal(lines[2], "-- retry-after=1500ms; warnings=SEARCH_SNAPSHOT_STALE; next=manage_index");
});

test("minimal error envelopes render code and message without a results section", () => {
    const text = renderSearchResponseText({
        status: "error",
        reason: "root_not_authorized",
        code: "ROOT_NOT_AUTHORIZED",
        path: "/elsewhere",
        message: "search_codebase: path is outside the authorized workspace",
    });

    assert.ok(text.startsWith("status=error reason=root_not_authorized code=ROOT_NOT_AUTHORIZED\n"));
    assert.ok(text.includes("outside the authorized workspace"));
    assert.doesNotMatch(text, /\n1\. /);
});

test("empty ok envelopes still surface literal coverage in the footer", () => {
    const text = renderSearchResponseText({
        formatVersion: 3,
        status: "ok",
        resultMode: "grouped",
        hints: {
            literalCoverage: { status: "partial", returnedOccurrences: 0, matchedOccurrences: 4 },
        },
        results: [],
    });

    assert.equal(text, "0 results\n-- literal=partial 0/4");
});

test("non-envelope values fall back without throwing", () => {
    assert.equal(renderSearchResponseText("plain failure"), "plain failure");
    assert.equal(renderSearchResponseText(null), "null");
    assert.equal(renderSearchResponseText({ status: "not_indexed", message: "no index" }),
        "status=not_indexed\nno index");
});

test("relationship disclosure links visible owners and reports off-page peers and limits", () => {
    const page = {
        status: "ok", results: ["a","b"].map(symbolId => ({ target: { file: symbolId, symbolId } })),
        nodes: [{symbolId: "c", file: "other.ts", span: {startLine: 12}}],
        edges: ["b","c"].map(dstSymbolId => ({srcSymbolId: "a", dstSymbolId, kind:"call", resolutionAuthority:"direct_binding"})),
        testReferences: [{targetSymbolId:"a", file:"a.test.ts", span:{startLine:3}}],
        hints: {relationshipCoverage:{authority:"publication_graph_1hop",freshness:"partial_dirty_omitted",counts:{truncated:true,dirtyPeersOmitted:2},warnings:["PARTIAL"]}},
    };
    const before = JSON.stringify(page);
    const text = renderSearchResponseText(page);
    for (const fragment of ["calls #2","called by #1","other.ts:12","a.test.ts:3","truncated","dirty=2","PARTIAL"]) assert.ok(text.includes(fragment),text);
    assert.equal(JSON.stringify(page), before);
});
