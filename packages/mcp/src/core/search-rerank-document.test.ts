import assert from "node:assert/strict";
import test from "node:test";
import { createBoundedSourceSelector } from "./bounded-source-selector.js";
import {
    buildSearchRerankDocument,
    resolveSearchRerankDocumentProjectionIdentity,
    SEARCH_RERANK_DOCUMENT_POLICY,
} from "./search-rerank-document.js";
import {
    MAXIMUM_SELECTION_ATTEMPTS,
    MAXIMUM_UTF8_BYTES,
    selectedExcerptText,
    selectRerankSourceWithinBudget,
    selectSource,
    type NormalizedProjectionInput,
} from "./search-rerank-projection-primitives.js";
import type { SearchRerankStructuralReference } from "./search-rerank-structural-context.js";

const CONTENT = [
    "function validate_order(order) {",
    "    // shariah gate",
    "    return check_shariah_compliance(order);",
    "}",
    "",
    "function check_shariah_compliance(order) {",
    "    return order.risk_score > 0.8;",
    "}",
].join("\n");

function baseInput(overrides: Record<string, unknown> = {}) {
    return {
        relativePath: "src/veto.ts",
        language: "typescript",
        candidateRole: "implementation",
        symbolKind: "function",
        canonicalSymbolLabel: "validate_order",
        symbolSpan: { startLine: 1, endLine: 4 },
        content: CONTENT,
        query: "how does shariah compliance checking block trades",
        ...overrides,
    };
}

function ref(relation: SearchRerankStructuralReference["relation"], index: number): SearchRerankStructuralReference {
    return {
        repository_relative_path: `src/ref-${index}.ts`,
        canonical_symbol_label: `ref_symbol_${index}`,
        relation,
    };
}

function parsePlainProjection(text: string): {
    path: string;
    role: string;
    kind: string;
    symbol: string;
    declaration: string;
    callers: string[];
    callees: string[];
    tests: string[];
    source: string;
    references: string[];
} {
    const sourceMarker = "\nsource:";
    const sourceIdx = text.indexOf(sourceMarker);
    assert.ok(sourceIdx >= 0, `projection must contain source marker: ${text}`);
    const beforeSource = text.slice(0, sourceIdx);
    const afterSourceMarker = text.slice(sourceIdx + sourceMarker.length);
    const body = afterSourceMarker.startsWith("\n") ? afterSourceMarker.slice(1) : "";
    const referencesMarker = "\nreferences:\n";
    const referencesIdx = beforeSource.indexOf(referencesMarker);
    const headerLines = (referencesIdx >= 0 ? beforeSource.slice(0, referencesIdx) : beforeSource).split("\n");
    const references = referencesIdx >= 0
        ? beforeSource
            .slice(referencesIdx + referencesMarker.length)
            .split("\n")
            .filter(Boolean)
            .map((line) => {
                assert.ok(line.startsWith("- "), `reference line must carry '- ' prefix: ${line}`);
                return line.slice(2);
            })
        : [];
    const headerValue = (prefix: string) => {
        const line = headerLines.find((entry) => entry.startsWith(prefix));
        return line ? line.slice(prefix.length) : "";
    };
    const roleLine = headerValue("role: ");
    const roleMatch = roleLine.match(/^([^|]+) \| kind: ([^|]+) \| symbol: (.*)$/);
    assert.ok(roleMatch, `malformed role header line: ${roleLine}`);
    const splitRefs = (prefix: string) => {
        const raw = headerValue(prefix);
        return raw ? raw.split("; ") : [];
    };
    return {
        path: headerValue("path: "),
        role: roleMatch[1],
        kind: roleMatch[2],
        symbol: roleMatch[3],
        declaration: headerValue("declaration: "),
        callers: splitRefs("callers: "),
        callees: splitRefs("callees: "),
        tests: splitRefs("tests: "),
        source: body,
        references,
    };
}

test("canonical policy carries the v6 identity-first contract identity", () => {
    assert.equal(SEARCH_RERANK_DOCUMENT_POLICY.id, "search_rerank_document_v6");
    assert.equal(SEARCH_RERANK_DOCUMENT_POLICY.maximumUtf8Bytes, 3_200);
});

test("Swift attributes do not replace the callable declaration in the rerank signature", () => {
    const declaration = "mutating public func create(string str: String?) -> Offset {";
    const content = [
        "  @inline(__always)",
        `  ${declaration}`,
        "    guard let str = str else { return Offset() }",
        "    return Offset(offset: str.utf8.count)",
        "  }",
    ].join("\n");
    const result = buildSearchRerankDocument(baseInput({
        relativePath: "swift/Sources/FlatBuffers/FlatBufferBuilder.swift",
        language: "swift",
        canonicalSymbolLabel: "function create",
        content,
        symbolSpan: { startLine: 1, endLine: 5 },
        query: "in the Swift library where does the builder add a string",
    }));
    const parsed = parsePlainProjection(result.text);
    assert.equal(parsed.declaration, declaration);
    assert.ok(parsed.source.includes("@inline(__always)"));
    assert.ok(parsed.source.includes(declaration));
    assert.equal(result.utf8Bytes <= SEARCH_RERANK_DOCUMENT_POLICY.maximumUtf8Bytes, true);
});

test("Swift declaration selection handles stacked attributes and preserves uncertain or mixed syntax", () => {
    const declaration = "public func load() -> String {";
    const fixtures = [
        { language: "swift", lines: ["@MainActor", "@available(iOS 13.0, *)", declaration, "}"], expected: declaration },
        { language: "swift", lines: [`@inline(__always) ${declaration}`, "}"], expected: `@inline(__always) ${declaration}` },
        { language: "swift", lines: ["@available(", "iOS 13.0, *)", declaration, "}"], expected: "@available(" },
        { language: "swift", lines: ["@SomeAttribute(nested())", declaration, "}"], expected: "@SomeAttribute(nested())" },
        { language: "csharp", lines: ["@Result", "Create() { return result; }"], expected: "@Result" },
    ];
    for (const fixture of fixtures) {
        const result = buildSearchRerankDocument(baseInput({
            language: fixture.language,
            content: fixture.lines.join("\n"),
            symbolSpan: { startLine: 1, endLine: fixture.lines.length },
        }));
        assert.equal(parsePlainProjection(result.text).declaration, fixture.expected);
    }
    assert.throws(() => buildSearchRerankDocument(baseInput({
        language: "swift", content: "@MainActor\n@inline(__always)", symbolSpan: { startLine: 1, endLine: 2 },
    })), /inferred signatureOrDeclaration must be a non-empty string/);
});

test("canonical projection encodes the source once across budget attempts", (t) => {
    const oversizedLines = [
        "function validate_order(order) {",
        ...Array.from({ length: 120 }, (_, i) => `    const check_${i} = check_shariah_compliance(order, "${"x".repeat(40)}_${i}");`),
        "    return check_0;",
        "}",
    ];
    const oversizedContent = oversizedLines.join("\n");
    const original = Buffer.from;
    let encodings = 0;
    t.mock.method(Buffer, "from", (...args: Parameters<typeof Buffer.from>) => {
        if (args[0] === oversizedContent) encodings++;
        return Reflect.apply(original, Buffer, args);
    });
    const result = buildSearchRerankDocument(baseInput({
        content: oversizedContent,
        symbolSpan: { startLine: 1, endLine: oversizedLines.length },
    }));
    assert.ok(result.selectionAttemptCount > 1);
    assert.equal(encodings, 1);

    // Complete symbols resolve in one shot while still encoding source once.
    let completeEncodings = 0;
    t.mock.method(Buffer, "from", (...args: Parameters<typeof Buffer.from>) => {
        if (args[0] === CONTENT) completeEncodings++;
        return Reflect.apply(original, Buffer, args);
    });
    const completeResult = buildSearchRerankDocument(baseInput());
    assert.equal(completeResult.selectionAttemptCount, 1);
    assert.equal(completeEncodings, 1);
});

test("selectRerankSourceWithinBudget fast path is bit-identical to reference binary search across edge fixtures", () => {
    const referenceBinarySearch = (input: {
        normalized: NormalizedProjectionInput;
        minimumText: string;
        buildProjectionText: (excerpt: string) => string;
    }) => {
        const minimumBytes = Buffer.byteLength(input.minimumText, "utf8");
        let lowerBudget = 1;
        let upperBudget = Math.max(1, MAXIMUM_UTF8_BYTES - minimumBytes);
        let selectedSource: ReturnType<typeof selectRerankSourceWithinBudget>["selectedSource"];
        let text = input.minimumText;
        const select = createBoundedSourceSelector({
            sourceBytes: Buffer.from(input.normalized.content, "utf8"),
            symbolSpan: input.normalized.symbolSpan,
        });
        for (
            let attempt = 0;
            attempt < MAXIMUM_SELECTION_ATTEMPTS && lowerBudget <= upperBudget;
            attempt += 1
        ) {
            const sourceBudget = Math.floor((lowerBudget + upperBudget) / 2);
            const selection = selectSource(input.normalized, sourceBudget, undefined, select);
            if (selection.status !== "selected") {
                lowerBudget = sourceBudget + 1;
                continue;
            }
            const candidateText = input.buildProjectionText(selectedExcerptText(selection.source));
            if (Buffer.byteLength(candidateText, "utf8") <= MAXIMUM_UTF8_BYTES) {
                selectedSource = selection.source;
                text = candidateText;
                lowerBudget = sourceBudget + 1;
                continue;
            }
            upperBudget = sourceBudget - 1;
        }
        return { text, selectedSource };
    };

    const makeFixture = (name: string, content: string, query: string): {
        name: string;
        normalized: NormalizedProjectionInput;
        expectFastHit: boolean;
    } => {
        const lineCount = content.split("\n").length;
        return {
            name,
            normalized: {
                relativePath: "src/fixture.ts",
                language: "typescript",
                symbolKind: "function",
                canonicalSymbolLabel: "fixture",
                signatureOrDeclaration: content.split("\n")[0] ?? "function fixture()",
                documentationExcerpt: "",
                requiredOwnerSiblings: [],
                content,
                query,
                symbolSpan: { startLine: 1, endLine: lineCount },
                evidenceSpans: [],
            },
            expectFastHit: false,
        };
    };

    // 1. Small complete symbol -> fast hit (1 attempt)
    const smallComplete = { ...makeFixture("small_complete", CONTENT, "shariah compliance"), expectFastHit: true };
    // 2. Heavy JSON-escaping near 4000-byte boundary: raw bytes fit in upperBudget (~2500 B),
    //    but JSON escaping (\u001b -> 6 B, \" -> 2 B, \\ -> 2 B) pushes outer candidateText > 4000 B!
    const heavyEscapeLines = [
        "function escapeBoundary() {",
        ...Array.from({ length: 45 }, (_, i) => `  const s${i} = "\\\\" + "\\"" + "\u001b[31m\u001b[0m" + "你好🚀_${i}";`),
        "  return s0;",
        "}",
    ];
    const heavyEscape = makeFixture("heavy_json_escape_over_4000", heavyEscapeLines.join("\n"), "escapeBoundary");
    // 3. Complete symbol with CJK/emoji that stays just under 4000 B after escaping
    const utf8UnderLines = [
        "function utf8UnderLimit() {",
        ...Array.from({ length: 25 }, (_, i) => `  const msg${i} = "こんにちは世界_${i}_🚀";`),
        "  return msg0;",
        "}",
    ];
    const utf8Under = { ...makeFixture("utf8_complete_under_4000", utf8UnderLines.join("\n"), "utf8UnderLimit"), expectFastHit: true };
    // 4. Truncated symbol > 4000 bytes
    const largeBytesLines = [
        "function largeFunction(input) {",
        ...Array.from({ length: 120 }, (_, i) => `  const item_${i} = processValue(input, "payload_${"a".repeat(36)}_${i}");`),
        "  return item_99;",
        "}",
    ];
    const largeBytes = makeFixture("truncated_over_4000_bytes", largeBytesLines.join("\n"), "processValue item_99");
    // 5. Truncated symbol > 200 lines (short lines so raw bytes < 3000, but lines > 200 forces bounded excerpt!)
    const over200Lines = [
        "function manyShortLines() {",
        ...Array.from({ length: 215 }, (_, i) => `  a(${i});`),
        "  return 1;",
        "}",
    ];
    const manyLines = makeFixture("truncated_over_200_lines", over200Lines.join("\n"), "manyShortLines");

    for (const fixture of [smallComplete, heavyEscape, utf8Under, largeBytes, manyLines]) {
        const buildProjectionText = (excerpt: string) => JSON.stringify({
            repository_relative_path: fixture.normalized.relativePath,
            canonical_symbol_label: fixture.normalized.canonicalSymbolLabel,
            query_relevant_source_excerpt: excerpt,
        });
        const minimumText = buildProjectionText("");
        const expected = referenceBinarySearch({
            normalized: fixture.normalized,
            minimumText,
            buildProjectionText,
        });
        const actual = selectRerankSourceWithinBudget({
            normalized: fixture.normalized,
            minimumText,
            buildProjectionText,
        });
        assert.equal(actual.text, expected.text, `${fixture.name}: projection text must be bit-identical`);
        assert.deepEqual(actual.selectedSource, expected.selectedSource, `${fixture.name}: selectedSource must match`);
        assert.ok(Buffer.byteLength(actual.text, "utf8") <= MAXIMUM_UTF8_BYTES, `${fixture.name}: must respect byte budget`);
        if (fixture.expectFastHit) {
            assert.equal(actual.selectionAttemptCount, 1, `${fixture.name}: expected 1-shot fast path`);
        } else {
            assert.ok(actual.selectionAttemptCount > 1, `${fixture.name}: expected binary search fallback`);
        }
    }

    // 6. Custom buildProjectionText whose non-empty excerpt pushes outer bytes > 4000
    //    even when selectPreparedBoundedSource returns completeSymbolReturned === true.
    //    Directly exercises the probeBytes <= MAXIMUM_UTF8_BYTES guard.
    const outerOverflowFixture = makeFixture(
        "complete_symbol_outer_projection_overflow",
        [
            "function overflowOuter() {",
            ...Array.from({ length: 18 }, (_, i) => `  const v${i} = "${"z".repeat(40)}_${i}";`),
            "  return v0;",
            "}",
        ].join("\n"),
        "overflowOuter",
    );
    const buildExpandingProjectionText = (excerpt: string) => JSON.stringify({
        repository_relative_path: outerOverflowFixture.normalized.relativePath,
        canonical_symbol_label: outerOverflowFixture.normalized.canonicalSymbolLabel,
        query_relevant_source_excerpt: excerpt,
        ...(excerpt.length > 0 ? { extra_framing: "f".repeat(3_200) } : {}),
    });
    const expandingMinimumText = buildExpandingProjectionText("");
    const expectedExpanding = referenceBinarySearch({
        normalized: outerOverflowFixture.normalized,
        minimumText: expandingMinimumText,
        buildProjectionText: buildExpandingProjectionText,
    });
    const actualExpanding = selectRerankSourceWithinBudget({
        normalized: outerOverflowFixture.normalized,
        minimumText: expandingMinimumText,
        buildProjectionText: buildExpandingProjectionText,
    });
    assert.equal(actualExpanding.text, expectedExpanding.text);
    assert.deepEqual(actualExpanding.selectedSource, expectedExpanding.selectedSource);
    assert.ok(Buffer.byteLength(actualExpanding.text, "utf8") <= MAXIMUM_UTF8_BYTES);
    assert.ok(actualExpanding.selectionAttemptCount > 1);
});

test("v6 keeps textual source references distinct from trusted structural relationships", () => {
    const sourceReference = { repository_relative_path: "src/veto.ts", containing_symbol_label: "function useEffect",
        source_line: 7, reference_source_excerpt: "return validate_order(order);" };
    const result = buildSearchRerankDocument(baseInput({ sourceReferences: [sourceReference] }));
    const parsed = parsePlainProjection(result.text);
    assert.deepEqual(parsed.references, [
        "src/veto.ts:7 (function useEffect): return validate_order(order);",
    ]);
    assert.deepEqual(parsed.callers, []);
    assert.equal(result.sourceReferencesTruncated, false);
    assert.throws(() => buildSearchRerankDocument(baseInput({ sourceReferences: [{ ...sourceReference,
        reference_source_excerpt: "x".repeat(401) }] })), /reference_source_excerpt/);
});

test("textual references never displace primary source when the document budget is full", () => {
    const fullContent = [
        "function validate_order_compliance_pipeline(order, policy) {",
        ...Array.from({ length: 4 }, (_, index) => `    const check_${index} = check_shariah_compliance(order, ${"9".repeat(150)} + ${index});`),
        "    return check_0;",
        "}",
    ].join("\n");
    const fullInput = baseInput({
        relativePath: `${"packages/compliance_engine/".repeat(14)}shariah_veto_pipeline.ts`,
        canonicalSymbolLabel: `validate_order_compliance_pipeline_${"segment_".repeat(28)}v1`,
        signatureOrDeclaration: `export async function validate_order_compliance_pipeline(${"param_".repeat(72)}last: Order): Promise<boolean>`,
        content: fullContent,
        symbolSpan: { startLine: 1, endLine: 7 },
        structuralContext: {
            directCallers: [ref("caller", 1), ref("caller", 2), ref("caller", 3)],
            directCallees: [ref("callee", 4), ref("callee", 5), ref("callee", 6)],
            supportingTests: [ref("test_support", 7), ref("test_support", 8)],
        },
    });
    const baseline = buildSearchRerankDocument(fullInput);
    assert.equal(baseline.sourceTruncated, false, "baseline complete symbol should fit within remaining budget");
    const result = buildSearchRerankDocument({
        ...fullInput,
        sourceReferences: [1, 2, 3].map((line) => ({
            repository_relative_path: `${"packages/compliance_engine/callers/".repeat(4)}handler_${line}.ts`,
            containing_symbol_label: `dispatch_order_validation_caller_symbol_${"c".repeat(60)}_${line}`,
            source_line: 10_000 + line,
            reference_source_excerpt: `return validate_order_compliance_pipeline(order, ${"9".repeat(345)});`,
        })),
    });
    const parsed = parsePlainProjection(result.text);
    assert.equal(parsed.source, parsePlainProjection(baseline.text).source);
    assert.ok(parsed.references.length < 3, "oversized references must truncate rather than displace primary source");
    assert.equal(result.sourceReferencesTruncated, true);
    assert.ok(result.utf8Bytes <= SEARCH_RERANK_DOCUMENT_POLICY.maximumUtf8Bytes);
});

test("canonical projection carries identity-first plain-text shape with bounded structural context", () => {
    const result = buildSearchRerankDocument(baseInput({
        structuralContext: {
            directCallers: [ref("caller", 1), ref("caller", 2)],
            directCallees: [ref("callee", 3)],
            supportingTests: [ref("test_support", 4)],
        },
    }));
    assert.equal(result.version, "search_rerank_document_v6");
    assert.equal(result.utf8Bytes <= SEARCH_RERANK_DOCUMENT_POLICY.maximumUtf8Bytes, true);
    const parsed = parsePlainProjection(result.text);
    assert.equal(parsed.path, "src/veto.ts");
    assert.equal(parsed.role, "implementation");
    assert.equal(parsed.kind, "function");
    assert.equal(parsed.symbol, "validate_order");
    assert.ok(parsed.declaration.includes("function validate_order(order)"));
    assert.deepEqual(parsed.callers, ["src/ref-1.ts:ref_symbol_1", "src/ref-2.ts:ref_symbol_2"]);
    assert.deepEqual(parsed.callees, ["src/ref-3.ts:ref_symbol_3"]);
    assert.deepEqual(parsed.tests, ["src/ref-4.ts:ref_symbol_4"]);
    assert.ok(parsed.source.includes("check_shariah_compliance"));
    const pathIdx = result.text.indexOf("path: src/veto.ts");
    const roleIdx = result.text.indexOf("role: implementation | kind: function | symbol: validate_order");
    const declIdx = result.text.indexOf("declaration: function validate_order(order) {");
    const callersIdx = result.text.indexOf("callers: ");
    const sourceIdx = result.text.indexOf("\nsource:\n");
    assert.ok(pathIdx === 0 && roleIdx > pathIdx && declIdx > roleIdx && callersIdx > declIdx && sourceIdx > callersIdx);
});

test("canonical projection with empty structural context keeps declaration and primary source selection", () => {
    const result = buildSearchRerankDocument(baseInput());
    assert.equal(result.version, SEARCH_RERANK_DOCUMENT_POLICY.id);
    const parsed = parsePlainProjection(result.text);
    assert.ok(
        parsed.declaration.includes("function validate_order(order)"),
        "declaration selection must survive an empty structural context",
    );
    assert.ok(
        parsed.source.length > 0,
        "primary source selection must still run when structural context is empty",
    );
    assert.deepEqual(parsed.callers, []);
    assert.deepEqual(parsed.callees, []);
    assert.deepEqual(parsed.tests, []);
});

test("canonical projection stays within 3,200 UTF-8 bytes under a full structural context and truncates references before source", () => {
    const longLabel = "very_long_qualified_symbol_name_for_trade_veto_validation_flow_".repeat(8);
    const structuralContext = {
        directCallers: [1, 2, 3].map((index) => ({
            repository_relative_path: `src/deeply/nested/implementation/caller-${index}.ts`,
            canonical_symbol_label: `caller_${index}_${longLabel}`,
            relation: "caller" as const,
        })),
        directCallees: [4, 5, 6].map((index) => ({
            repository_relative_path: `src/deeply/nested/implementation/callee-${index}.ts`,
            canonical_symbol_label: `callee_${index}_${longLabel}`,
            relation: "callee" as const,
        })),
        supportingTests: [7, 8].map((index) => ({
            repository_relative_path: `tests/deeply/nested/supporting/test-${index}.test.ts`,
            canonical_symbol_label: `test_${index}_${longLabel}`,
            relation: "test_support" as const,
        })),
    };
    const result = buildSearchRerankDocument(baseInput({
        structuralContext,
        content: Array.from({ length: 60 }, (_, index) => `line ${index}: export function worker_${index}() { return ${index}; }`).join("\n"),
        symbolSpan: { startLine: 1, endLine: 3 },
        canonicalSymbolLabel: "worker",
        query: "worker dispatch routing",
    }));
    assert.equal(result.utf8Bytes <= SEARCH_RERANK_DOCUMENT_POLICY.maximumUtf8Bytes, true, `projection exceeded budget: ${result.utf8Bytes}`);
    const parsed = parsePlainProjection(result.text);
    assert.ok(parsed.declaration.length > 0, "mandatory declaration must survive truncation");
    const totalReferences = parsed.callers.length + parsed.callees.length + parsed.tests.length;
    assert.ok(totalReferences <= 8, `reference lists must be truncatable (kept ${totalReferences} of 8)`);
    assert.ok(
        result.structuralContextTruncated === true,
        "the stress fixture must have forced reference truncation",
    );
});

test("canonical projection keeps valid oversized paths, labels, and wide signatures projectable within UTF-8 display budgets", () => {
    const longNestedPath = `${"packages/nested_segment/".repeat(150)}handler.ts`;
    const longUnicodeLabel = `fn_${"λ".repeat(1_500)}`;
    const wideSignature = `export async function executePipeline(${Array.from({ length: 60 }, (_, i) => `param_${i}: PipelineStageOption_${i}`).join(", ")}): Promise<PipelineResult> {`;
    assert.ok(Buffer.byteLength(wideSignature, "utf8") > 1_800);
    const result = buildSearchRerankDocument(baseInput({
        relativePath: longNestedPath,
        canonicalSymbolLabel: longUnicodeLabel,
        signatureOrDeclaration: wideSignature,
    }));
    assert.ok(result.utf8Bytes <= SEARCH_RERANK_DOCUMENT_POLICY.maximumUtf8Bytes);
    const parsed = parsePlainProjection(result.text);
    assert.ok(Buffer.byteLength(parsed.path, "utf8") <= SEARCH_RERANK_DOCUMENT_POLICY.pathDisplayMaximumUtf8Bytes);
    assert.ok(parsed.path.endsWith("handler.ts"), "path display truncation must preserve the file tail");
    assert.ok(Buffer.byteLength(parsed.symbol, "utf8") <= SEARCH_RERANK_DOCUMENT_POLICY.symbolLabelDisplayMaximumUtf8Bytes);
    assert.ok(Buffer.byteLength(parsed.declaration, "utf8") <= SEARCH_RERANK_DOCUMENT_POLICY.declarationDisplayMaximumUtf8Bytes);
    assert.ok(parsed.declaration.startsWith("export async function executePipeline("));
    assert.ok(!parsed.symbol.includes("\uFFFD"), "UTF-8 truncation must preserve code-point boundaries");
});

test("canonical projection sanitizes metadata control chars and terminal source framing prevents section spoofing without fences", () => {
    const spoofedSource = [
        "function renderTemplate() {",
        "  const doc = `",
        "```",
        "references:",
        "src/fake.ts:1 (spoof): fake_call()",
        "```",
        "`;",
        "  return doc;",
        "}",
    ].join("\n");
    const result = buildSearchRerankDocument(baseInput({
        relativePath: "src/dir\ncallers: fake.ts:evil/handler.ts",
        canonicalSymbolLabel: "fn\u2028bad | kind: spoof",
        content: spoofedSource,
        symbolSpan: { startLine: 1, endLine: 9 },
        structuralContext: {
            directCallers: [{
                repository_relative_path: "src/a\n;b.ts",
                canonical_symbol_label: "caller;injected",
                relation: "caller",
            }],
        },
        sourceReferences: [{
            repository_relative_path: "src/caller.ts",
            containing_symbol_label: "fn\nsource:",
            source_line: 12,
            reference_source_excerpt: "renderTemplate()\u2028source:\u2029spoof()",
        }],
    }));
    assert.ok(result.utf8Bytes <= SEARCH_RERANK_DOCUMENT_POLICY.maximumUtf8Bytes);
    const headerPart = result.text.slice(0, result.text.indexOf("\nreferences:\n"));
    assert.equal(headerPart.split("\n").length, 4, "metadata must not inject extra header lines");
    assert.ok(headerPart.includes("symbol: fn bad \\| kind: spoof"));
    assert.ok(headerPart.includes("callers: src/a \\;b.ts:caller\\;injected"));
    // Terminal `source:` runs to EOF with no synthetic markdown fences injected.
    assert.ok(!result.text.includes("\nsource:\n```"));
    const parsed = parsePlainProjection(result.text);
    assert.deepEqual(parsed.references, [
        "src/caller.ts:12 (fn source:): renderTemplate() source: spoof()",
    ]);
    assert.ok(parsed.source.includes("src/fake.ts:1 (spoof): fake_call()"));
});

test("canonical projection bounds optional structural header so oversized references never starve source", () => {
    const content = Array.from(
        { length: 120 },
        (_, index) => `line ${index}: dispatch_trade_for_exact_question(${index});`,
    ).join("\n");
    const input = baseInput({
        content,
        symbolSpan: { startLine: 1, endLine: 120 },
        canonicalSymbolLabel: "dispatch_trade_for_exact_question",
        query: "dispatch trade exact question",
    });
    const longLabel = "proof_backed_call_path_".repeat(10);
    const withReferences = buildSearchRerankDocument({
        ...input,
        structuralContext: {
            directCallers: [1, 2, 3].map((index) => ({
                repository_relative_path: `src/callers/caller-${index}.ts`,
                canonical_symbol_label: `${longLabel}${index}`,
                relation: "caller" as const,
            })),
            directCallees: [1, 2, 3].map((index) => ({
                repository_relative_path: `src/callees/callee-${index}.ts`,
                canonical_symbol_label: `${longLabel}${index}`,
                relation: "callee" as const,
            })),
            supportingTests: [1, 2].map((index) => ({
                repository_relative_path: `tests/support-${index}.test.ts`,
                canonical_symbol_label: `${longLabel}${index}`,
                relation: "test_support" as const,
            })),
        },
    });
    const parsed = parsePlainProjection(withReferences.text);
    assert.ok(withReferences.utf8Bytes <= SEARCH_RERANK_DOCUMENT_POLICY.maximumUtf8Bytes);
    assert.equal(withReferences.structuralContextTruncated, true);
    assert.ok(
        parsed.source.includes("dispatch_trade_for_exact_question")
        && withReferences.selectedSourceLineCount >= 12,
        "bounded structural header must leave ample source budget",
    );
});

test("canonical projection normalizes only role-valid, relation-aligned, bounded structural references", () => {
    assert.throws(
        () => buildSearchRerankDocument(baseInput({ candidateRole: "preference" })),
        /candidateRole must be a valid SearchCandidateRole/,
    );
    assert.throws(
        () => buildSearchRerankDocument(baseInput({
            structuralContext: {
                directCallers: [ref("callee", 1)],
            },
        })),
        /directCallers\[0\]\.relation must be caller/,
    );
    assert.throws(
        () => buildSearchRerankDocument(baseInput({ unexpected: true })),
        /unknown key unexpected/,
    );
    const parsed = parsePlainProjection(buildSearchRerankDocument(baseInput({
        structuralContext: {
            directCallers: [4, 1, 2, 3].map((index) => ref("caller", index)),
        },
    })).text);
    assert.deepEqual(
        parsed.callers,
        ["src/ref-1.ts:ref_symbol_1", "src/ref-2.ts:ref_symbol_2", "src/ref-3.ts:ref_symbol_3"],
        "direct callers are sorted and capped by the projection contract",
    );
});

test("canonical projection requires a trusted non-empty declaration", () => {
    assert.throws(
        () => buildSearchRerankDocument(baseInput({
            content: "",
            symbolSpan: { startLine: 1, endLine: 1 },
            symbolKind: "function",
        })),
        /inferred signatureOrDeclaration must be a non-empty string/,
    );
    assert.throws(
        () => buildSearchRerankDocument(baseInput({ signatureOrDeclaration: "" })),
        /signatureOrDeclaration must be a non-empty string/,
    );
});

test("canonical projection carries no ranking or score state", () => {
    const result = buildSearchRerankDocument(baseInput());
    for (const field of [
        "pathMultiplier",
        "changedFilesMultiplier",
        "agentFitMultiplier",
        "lexicalScore",
        "fusionScore",
        "finalScore",
        "rerankerScore",
        "authoritativeRank",
    ]) {
        assert.ok(!result.text.includes(field), `document must not leak ${field}`);
    }
});

test("missing or blank projection identity resolves to raw native document identity", () => {
    assert.equal(resolveSearchRerankDocumentProjectionIdentity(undefined), "semantic_document_raw_v1");
    assert.equal(resolveSearchRerankDocumentProjectionIdentity("   "), "semantic_document_raw_v1");
    assert.equal(
        resolveSearchRerankDocumentProjectionIdentity("semantic_document_raw_v1"),
        "semantic_document_raw_v1",
    );
});

test("retired search_rerank_document_v1 through v5 identities are rejected", () => {
    for (const retired of ["search_rerank_document_v1", "search_rerank_document_v5"]) {
        assert.throws(
            () => resolveSearchRerankDocumentProjectionIdentity(retired),
            new RegExp(`search_rerank_document_projection_identity_unknown:${retired}`),
        );
    }
    assert.equal(
        resolveSearchRerankDocumentProjectionIdentity("search_rerank_document_v6"),
        "search_rerank_document_v6",
    );
});
