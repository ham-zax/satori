import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { SymbolRecord, SymbolRegistry } from "@satori-code/core";
import {
    attachSearchEvidence, hasFaithfulUtf8, prepareSearchSourceExcerpt,
    selectVerifiedSymbolExcerpt, SEARCH_EXCERPT_MAX_BYTES,
    SEARCH_EXCERPT_MAX_LINES, SEARCH_EXCERPT_MAX_SOURCE_BYTES,
} from "./search-evidence-composer.js";
import type { SearchGroupedResponseEnvelope, SearchGroupedResultV2 } from "./search-types.js";
import { readCurrentSourceEvidence } from "./current-source-symbols.js";
import { callGraphInputSchema } from "../tools/call_graph.js";
import { resolveSearchFlags } from "./search-flags.js";

function record(content: string | Buffer, span = { startLine: 2, endLine: 4 }): SymbolRecord {
    return {
        symbolInstanceId: "symbol-1", symbolKey: "key", language: "typescript",
        kind: "function", name: "calculate", qualifiedName: "calculate",
        label: "function calculate()", file: "owner.ts", parentQualifiedNamePath: [],
        span, fileHash: crypto.createHash("sha256").update(content).digest("hex"),
        extractorVersion: "1",
    };
}
function result(symbol: SymbolRecord): SearchGroupedResultV2 {
    return {
        target: { file: symbol.file, symbolId: symbol.symbolInstanceId, span: symbol.span },
        displayLabel: symbol.label, language: symbol.language, symbolKind: symbol.kind,
        quality: { owner: "high", semantic: "high" }, preview: "signature",
        navigation: { graph: "ready", inbound: "verify" },
    } as SearchGroupedResultV2;
}
function fixture(t: { after(fn: () => void): void }, content: string | Buffer) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "satori-evidence-")));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const file = path.join(root, "owner.ts");
    fs.writeFileSync(file, content);
    const symbol = record(content);
    const top = result(symbol);
    const registry = { symbolsByInstanceId: new Map([[symbol.symbolInstanceId, symbol]]) } as SymbolRegistry;
    return {
        root, file, symbol, top,
        input: { root, result: top, registry, terms: ["calculate"],
            isPublishedSource: () => true, validatePreparedAuthority: async () => true },
    };
}
const source = "// prelude\r\nfunction calculate() {\r\n    return 'café';\r\n}\r\n";

test("verified source preserves indentation, Unicode and exact declaration lines", async t => {
    const f = fixture(t, source);
    const excerpt = await prepareSearchSourceExcerpt(f.input);
    assert.deepEqual(excerpt, {
        file: "owner.ts", symbolId: "symbol-1",
        span: { startLine: 2, endLine: 4 }, returnedSpan: { startLine: 2, endLine: 4 },
        content: "function calculate() {\n    return 'café';\n}",
        completeSymbolReturned: true, truncated: false, sourceAuthority: "publication_hash_matched",
    });
});

test("dirty shifted lines, checkpoint denial and final authority loss omit source", async t => {
    const f = fixture(t, source);
    assert.ok(await readCurrentSourceEvidence(f.root, f.symbol.file));
    assert.equal(await readCurrentSourceEvidence(f.root, f.symbol.file, {
        validatePreparedAuthority: async () => false,
    }), undefined);
    assert.equal(await prepareSearchSourceExcerpt({ ...f.input, isPublishedSource: () => false }), undefined);
    assert.equal(await prepareSearchSourceExcerpt({ ...f.input, validatePreparedAuthority: async () => false }), undefined);
    // Edit between composition and the final descriptor/path observation.
    assert.equal(await prepareSearchSourceExcerpt({
        ...f.input, validatePreparedAuthority: async () => {
            fs.writeFileSync(f.file, "// shift\n" + source);
            return true;
        },
    }), undefined);
    assert.equal(await prepareSearchSourceExcerpt(f.input), undefined);
});

test("final symlinks and paths outside the admitted root never produce excerpts", async t => {
    const f = fixture(t, source);
    fs.renameSync(f.file, path.join(f.root, "other.ts"));
    fs.symlinkSync("other.ts", f.file);
    assert.equal(await prepareSearchSourceExcerpt(f.input), undefined);
    const other = { ...f.symbol, file: "../outside.ts" };
    assert.equal(await prepareSearchSourceExcerpt({
        ...f.input, result: result(other), registry: { symbolsByInstanceId: new Map([[other.symbolInstanceId, other]]) } as SymbolRegistry,
    }), undefined);
});

test("unavailable owners, invalid UTF-8 and oversized files abstain", async t => {
    const f = fixture(t, Buffer.concat([Buffer.from(source), Buffer.from([0xff])]));
    assert.equal(hasFaithfulUtf8(Buffer.from([0xff])), false);
    assert.equal(await prepareSearchSourceExcerpt(f.input), undefined);
    const big = Buffer.alloc(SEARCH_EXCERPT_MAX_SOURCE_BYTES + 1, 32);
    const large = fixture(t, big);
    assert.equal(await prepareSearchSourceExcerpt(large.input), undefined);
    const control = fixture(t, source);
    assert.equal(await prepareSearchSourceExcerpt({ ...control.input, registry: undefined }), undefined);
    const wrongFile = { ...control.top, target: { ...control.top.target, file: "other.ts" } };
    assert.equal(await prepareSearchSourceExcerpt({ ...control.input, result: wrongFile }), undefined);
    assert.equal(await prepareSearchSourceExcerpt({ ...control.input, result: { ...control.top, target: { file: "owner.ts", span: control.symbol.span } } }), undefined);
});

test("cancellation is not converted into optional missing source", async t => {
    const f = fixture(t, source);
    const ctrl = new AbortController();
    ctrl.abort();
    await assert.rejects(prepareSearchSourceExcerpt({ ...f.input, signal: ctrl.signal }), { name: "AbortError" });
});

test("large declarations select query-relevant whole lines within fixed budgets", () => {
    const lines = ["function calculate(", ...Array.from({ length: 12 }, (_, i) => "    arg" + i + ": string,"), ") {"];
    for (let i = 0; i < 100; i++) lines.push("    compute();");
    const anchor = lines.length;
    lines.push("    return exactDiagnostic('café');");
    for (let i = 0; i < 90; i++) lines.push("    cleanup();");
    lines.push("}");
    const body = lines.join("\n");
    const symbol = record(body, { startLine: 11, endLine: 10 + lines.length });
    const excerpt = selectVerifiedSymbolExcerpt({ symbol, sourceContent: body, terms: ["exactDiagnostic"] });
    assert.ok(excerpt);
    assert.equal(excerpt.completeSymbolReturned, false);
    assert.equal(excerpt.truncated, true);
    assert.ok(excerpt.returnedSpan.startLine <= 11 + anchor && excerpt.returnedSpan.endLine >= 11 + anchor);
    assert.ok(excerpt.content.includes("    return exactDiagnostic('café');"));
    assert.equal(excerpt.content, lines.slice(excerpt.returnedSpan.startLine - 11, excerpt.returnedSpan.endLine - 10).join("\n"));
    assert.ok(excerpt.content.split("\n").length <= SEARCH_EXCERPT_MAX_LINES);
    assert.ok(Buffer.byteLength(excerpt.content) <= SEARCH_EXCERPT_MAX_BYTES);
    assert.equal(selectVerifiedSymbolExcerpt({ symbol, sourceContent: "too short", terms: [] }), undefined);
});

test("attachment is display-only, preserves continuation and abstains on insufficient byte budget", () => {
    const symbol = record(source);
    const top = result(symbol);
    const excerpt = selectVerifiedSymbolExcerpt({ symbol, sourceContent: "function calculate() {\n    return 'café';\n}", terms: [] })!;
    const envelope = {
        status: "ok", resultMode: "grouped", path: "/repo/subdir", codebaseRoot: "/repo", results: [top, { ...top, displayLabel: "second" }],
        continuation: { handle: "handle", cursor: "cursor", nextOffset: 2, remainingGroupCount: 5 },
        rankedSetDigest: "digest", recommendedNextAction: { tool: "read_file", resultIndex: 0,
            args: { path: "/repo/owner.ts" }, reason: "Read" },
        warnings: [{ code: "SOURCE_CHANGES_PENDING" }],
    } as unknown as SearchGroupedResponseEnvelope;
    const frozen = JSON.stringify(envelope);
    const attach = (extra: Partial<Parameters<typeof attachSearchEvidence>[0]> = {}) =>
        attachSearchEvidence({ envelope, sourceExcerpt: excerpt, referenceSeeking: false, maxResponseBytes: 48 * 1024, ...extra });
    const delivered = attach();
    assert.equal(delivered.results[0]?.sourceExcerpt, excerpt);
    assert.equal(delivered.recommendedNextAction, undefined);
    assert.deepEqual(delivered.results[1], envelope.results[1]);
    assert.equal(delivered.rankedSetDigest, envelope.rankedSetDigest);
    assert.deepEqual(delivered.continuation, envelope.continuation);
    assert.deepEqual(delivered.warnings, envelope.warnings);
    assert.equal(JSON.stringify(envelope), frozen);
    assert.equal(attach({ maxResponseBytes: Buffer.byteLength(frozen) }), envelope);
    const graphAction = attach({ referenceSeeking: true, referenceDirection: "callers" }).recommendedNextAction;
    assert.equal(graphAction?.tool, "call_graph");
    assert.equal(graphAction?.resultIndex, 0);
    assert.deepEqual(callGraphInputSchema.parse(graphAction?.args), {
        path: "/repo", symbolRef: top.target, direction: "callers",
    });
    const graphUnavailable = { ...envelope, results: [{ ...top, navigation: { graph: "missing_symbol" as const } }] };
    assert.equal(attach({ envelope: graphUnavailable, referenceSeeking: true }).recommendedNextAction, envelope.recommendedNextAction);
    assert.equal(attach({ sourceExcerpt: { ...excerpt, symbolId: "different" } }), envelope);
    const partial = attach({ referenceSeeking: true, sourceExcerpt: { ...excerpt, completeSymbolReturned: false, truncated: true } });
    assert.equal(partial.recommendedNextAction, envelope.recommendedNextAction);
    const secondAction = { ...envelope, recommendedNextAction: { ...envelope.recommendedNextAction!, resultIndex: 1 } };
    assert.equal(attach({ envelope: secondAction }).recommendedNextAction, secondAction.recommendedNextAction);
    const hydrated = attach({ envelope: { ...envelope, hydratedExactSource: excerpt } });
    assert.equal(hydrated.results[0]?.sourceExcerpt, undefined);
    assert.equal(hydrated.hydratedExactSource, excerpt);
    assert.equal(hydrated.recommendedNextAction, undefined);
});

test("source excerpts and literal occurrences default on and support env/flag overrides", () => {
    const prev = process.env.SATORI_SEARCH_FLAGS;
    try {
        delete process.env.SATORI_SEARCH_FLAGS;
        assert.equal(resolveSearchFlags().source_excerpts, true);
        assert.equal(resolveSearchFlags().literal_occurrences, true);
        assert.equal(resolveSearchFlags({ source_excerpts: false }).source_excerpts, false);
        assert.equal(resolveSearchFlags({ literal_occurrences: false }).literal_occurrences, false);
        process.env.SATORI_SEARCH_FLAGS = "no-source_excerpts,no-literal_occurrences";
        assert.equal(resolveSearchFlags().source_excerpts, false);
        assert.equal(resolveSearchFlags().literal_occurrences, false);
        assert.equal(resolveSearchFlags({ source_excerpts: true }).source_excerpts, true);
        assert.equal(resolveSearchFlags({ literal_occurrences: true }).literal_occurrences, true);
    } finally {
        if (prev === undefined) delete process.env.SATORI_SEARCH_FLAGS;
        else process.env.SATORI_SEARCH_FLAGS = prev;
    }
});

test("a bottom-anchored excerpt fills the line budget backwards", () => {
    const lines = ["function calculate() {", ...Array<string>(97).fill("    compute();"), "    return target();", "}"];
    const content = lines.join("\n");
    const symbol = record(content, { startLine: 1, endLine: lines.length });
    const excerpt = selectVerifiedSymbolExcerpt({ symbol, sourceContent: content, terms: ["target"] });
    assert.equal(excerpt?.content.split("\n").length, SEARCH_EXCERPT_MAX_LINES);
    assert.deepEqual(excerpt?.returnedSpan, { startLine: lines.length - SEARCH_EXCERPT_MAX_LINES + 1, endLine: lines.length });
});

test("the body window skips multiline signatures with inline object types", () => {
    const header = ["function calculate(", "    opts: { a: number },", "    needle: boolean): { result: number } {"];
    const lines = [...header, "    compute();", ...Array<string>(70).fill("    cleanup();"), "}"];
    const content = lines.join("\n");
    const symbol = record(content, { startLine: 1, endLine: lines.length });
    const excerpt = selectVerifiedSymbolExcerpt({ symbol, sourceContent: content, terms: ["needle"] });
    assert.equal(excerpt?.returnedSpan.startLine, header.length + 1);
    assert.ok(excerpt?.content.startsWith("    compute();\n"));
});

test("unfocused implementation reads advance past a verified container prefix", () => {
    const symbol = record(source, { startLine: 1, endLine: 500 });
    const top = { ...result(symbol), symbolKind: "class" };
    const envelope = {
        status: "ok", resultMode: "grouped", path: "/repo", results: [top],
        recommendedNextAction: { tool: "read_file", resultIndex: 0,
            args: { path: "/repo/owner.ts", open_symbol: { symbolId: symbol.symbolInstanceId, context: { preset: "implementation" } } }, reason: "Read" },
    } as unknown as SearchGroupedResponseEnvelope;
    const sourceExcerpt = selectVerifiedSymbolExcerpt({ symbol, sourceContent: "line\n".repeat(499) + "end", terms: [] })!;
    const next = attachSearchEvidence({ envelope, sourceExcerpt, referenceSeeking: false, maxResponseBytes: 48000 });
    assert.equal(next.recommendedNextAction?.args.start_line, sourceExcerpt.returnedSpan.endLine + 1);
    assert.equal(next.recommendedNextAction?.args.open_symbol, undefined);
});

test("referenceTarget binds call_graph recommendation to requested target without reordering peers", () => {
    const peerSym = { ...record(source), symbolInstanceId: "peer-1", file: "peer.ts", name: "peerCaller" };
    const reqSym = { ...record(source, { startLine: 20, endLine: 45 }), symbolInstanceId: "req-1", file: "target.ts", name: "requestedTarget" };
    const peerRes = result(peerSym);
    const reqRes = result(reqSym);
    const peerExcerpt = selectVerifiedSymbolExcerpt({
        symbol: peerSym,
        sourceContent: "function calculate() {\n    return 'café';\n}",
        terms: [],
    })!;
    const referenceTarget = { file: reqSym.file, symbolId: reqSym.symbolInstanceId, span: reqSym.span };

    // Case 1: Target present at index 1 (after peer at index 0) -> resultIndex=1, peer excerpt kept on results[0].
    const withTargetOnPage = {
        status: "ok", resultMode: "grouped", path: "/repo", codebaseRoot: "/repo",
        results: [peerRes, reqRes],
        recommendedNextAction: {
            tool: "read_file", resultIndex: 0,
            args: { path: "/repo/peer.ts", open_symbol: { symbolId: peerSym.symbolInstanceId, context: { preset: "call_context" } } },
            reason: "Open peer",
        },
    } as unknown as SearchGroupedResponseEnvelope;
    const boundOnPage = attachSearchEvidence({
        envelope: withTargetOnPage,
        sourceExcerpt: peerExcerpt,
        referenceSeeking: true,
        referenceDirection: "callers",
        referenceTarget,
        maxResponseBytes: 48 * 1024,
    });
    assert.deepEqual(boundOnPage.results.map((r) => r.target.symbolId), ["peer-1", "req-1"]);
    assert.deepEqual(boundOnPage.results[0]?.sourceExcerpt, peerExcerpt);
    assert.equal(boundOnPage.results[1]?.sourceExcerpt, undefined);
    assert.equal(boundOnPage.recommendedNextAction?.tool, "call_graph");
    assert.equal(boundOnPage.recommendedNextAction?.resultIndex, 1);
    assert.deepEqual(callGraphInputSchema.parse(boundOnPage.recommendedNextAction?.args), {
        path: "/repo",
        symbolRef: referenceTarget,
        direction: "callers",
    });

    // Case 2: Target outside the visible page -> resultIndex omitted, symbolRef still bound to requested target.
    const targetOffPage = {
        ...withTargetOnPage,
        results: [peerRes],
    } as unknown as SearchGroupedResponseEnvelope;
    const boundOffPage = attachSearchEvidence({
        envelope: targetOffPage,
        sourceExcerpt: peerExcerpt,
        referenceSeeking: true,
        referenceDirection: "callees",
        referenceTarget,
        maxResponseBytes: 48 * 1024,
    });
    assert.equal(boundOffPage.recommendedNextAction?.tool, "call_graph");
    assert.equal(boundOffPage.recommendedNextAction?.resultIndex, undefined);
    assert.deepEqual(callGraphInputSchema.parse(boundOffPage.recommendedNextAction?.args), {
        path: "/repo",
        symbolRef: referenceTarget,
        direction: "callees",
    });

    // Case 3: No sourceExcerpt (or truncated peer excerpt) still binds call_graph to requested target.
    const noExcerptBound = attachSearchEvidence({
        envelope: targetOffPage,
        referenceSeeking: true,
        referenceDirection: "callers",
        referenceTarget,
        maxResponseBytes: 48 * 1024,
    });
    assert.equal(noExcerptBound.recommendedNextAction?.tool, "call_graph");
    assert.equal(noExcerptBound.recommendedNextAction?.resultIndex, undefined);
    assert.deepEqual(callGraphInputSchema.parse(noExcerptBound.recommendedNextAction?.args), {
        path: "/repo",
        symbolRef: referenceTarget,
        direction: "callers",
    });

    // Case 4: Tight budget drops optional peer excerpt first while keeping corrected target graph action.
    const actionOnlyBytes = Buffer.byteLength(JSON.stringify(noExcerptBound), "utf8");
    const tightBound = attachSearchEvidence({
        envelope: targetOffPage,
        sourceExcerpt: peerExcerpt,
        referenceSeeking: true,
        referenceDirection: "callers",
        referenceTarget,
        maxResponseBytes: actionOnlyBytes,
    });
    assert.equal(tightBound.results[0]?.sourceExcerpt, undefined);
    assert.equal(tightBound.recommendedNextAction?.tool, "call_graph");
    assert.deepEqual(callGraphInputSchema.parse(tightBound.recommendedNextAction?.args), {
        path: "/repo",
        symbolRef: referenceTarget,
        direction: "callers",
    });

    // A clean peer remains useful source evidence when the named target is
    // dirty or ambiguous, but its graph cannot answer the original request.
    const unresolved = attachSearchEvidence({
        envelope: targetOffPage,
        sourceExcerpt: peerExcerpt,
        referenceSeeking: true,
        referenceDirection: "callers",
        referenceTargetRequired: true,
        maxResponseBytes: 48 * 1024,
    });
    assert.equal(unresolved.results[0]?.sourceExcerpt, peerExcerpt);
    assert.equal(unresolved.recommendedNextAction, undefined);
});
