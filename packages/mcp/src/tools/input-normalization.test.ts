import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ContextMcpConfig } from "../config.js";
import { CapabilityResolver } from "../core/capabilities.js";
import { createSessionWorkspacePolicy } from "../core/session-workspace-policy.js";
import { callGraphTool } from "./call_graph.js";
import { continueSearchTool } from "./continue_search.js";
import { fileOutlineTool } from "./file_outline.js";
import { normalizeToolArgumentsForTool } from "./input-normalization.js";
import { readFileTool } from "./read_file.js";
import { getMcpToolList } from "./registry.js";
import { searchCodebaseTool } from "./search_codebase.js";
import type { ToolContext } from "./types.js";

function buildContext(): ToolContext {
    const config: ContextMcpConfig = {
        name: "test",
        version: "1.0.0",
        stateRoot: path.join(os.tmpdir(), "satori-norm-test-state"),
        executionProfile: "offline",
        networkPolicy: { kind: "local-only" },
        vectorStoreProvider: "LanceDB",
        encoderProvider: "Potion",
        encoderModel: "minishlab/potion-code-16M-v2",
        encoderOutputDimension: 256,
    };
    return {
        capabilities: new CapabilityResolver(config),
        workspacePolicy: createSessionWorkspacePolicy({
            roots: [path.join(os.tmpdir(), "satori-norm-test")],
            homeDirectory: os.homedir(),
            stateRoot: path.join(os.homedir(), ".satori"),
        }),
    } as ToolContext;
}

test("read_file normalizes camelCase/kebab-case aliases and base-10 string integers (including nested open_symbol)", () => {
    const ctx = buildContext();
    const rangeResult = normalizeToolArgumentsForTool(
        readFileTool,
        {
            path: "/repo/a.ts",
            codebase_root: "/repo",
            startLine: "434",
            "end-line": " 706 ",
        },
        ctx,
    );
    assert.equal(rangeResult.ok, true);
    if (!rangeResult.ok) return;
    assert.deepEqual(rangeResult.value, {
        path: "/repo/a.ts",
        codebaseRoot: "/repo",
        start_line: 434,
        end_line: 706,
    });
    assert.equal(readFileTool.inputSchemaZod(ctx).safeParse(rangeResult.value).success, true);

    const openSymbolResult = normalizeToolArgumentsForTool(
        readFileTool,
        {
            path: "/repo/a.ts",
            openSymbol: {
                contract_version: "2",
                symbol_id: "syminst_123",
                context: {
                    preset: "implementation",
                    include: { lexical_context: "TRUE", callers: "false" },
                    budgets: { source_lines: "120", edges_per_direction: "10" },
                },
            },
        },
        ctx,
    );
    assert.equal(openSymbolResult.ok, true);
    if (!openSymbolResult.ok) return;
    assert.deepEqual(openSymbolResult.value, {
        path: "/repo/a.ts",
        open_symbol: {
            contractVersion: 2,
            symbolId: "syminst_123",
            context: {
                preset: "implementation",
                include: { lexicalContext: true, callers: false },
                budgets: { sourceLines: 120, edgesPerDirection: 10 },
            },
        },
    });
    assert.equal(readFileTool.inputSchemaZod(ctx).safeParse(openSymbolResult.value).success, true);
});

test("search_codebase normalizes snake_case/camelCase keys and booleans/ints while preserving free-form flags and string alt_terms", () => {
    const ctx = buildContext();
    const res = normalizeToolArgumentsForTool(
        searchCodebaseTool,
        {
            path: "/repo",
            query: "readiness check",
            result_mode: "grouped",
            group_by: "symbol",
            ranking_mode: "default",
            disclosure_limit: "12",
            include_result_index: "true",
            hydrate_exact: "false",
            altTerms: "readiness, freshness",
            flags: { rerank_blend: true, path_demotion: false },
        },
        ctx,
    );
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.deepEqual(res.value, {
        path: "/repo",
        query: "readiness check",
        resultMode: "grouped",
        groupBy: "symbol",
        rankingMode: "default",
        disclosureLimit: 12,
        includeResultIndex: true,
        hydrateExact: false,
        alt_terms: "readiness, freshness",
        flags: { rerank_blend: true, path_demotion: false },
    });
    assert.equal(searchCodebaseTool.inputSchemaZod(ctx).safeParse(res.value).success, true);
});

test("call_graph, file_outline, and continue_search normalize casing aliases and integer strings", () => {
    const ctx = buildContext();

    const cg = normalizeToolArgumentsForTool(
        callGraphTool,
        {
            path: "/repo",
            symbol_ref: {
                file: "src/a.ts",
                symbol_label: "run",
                span: { start_line: "10", end_line: "40" },
            },
            depth: "2",
            limit: "15",
            evidence: { kind: "exact_references", limit: "5" },
        },
        ctx,
    );
    assert.equal(cg.ok, true);
    if (!cg.ok) return;
    assert.equal(callGraphTool.inputSchemaZod(ctx).safeParse(cg.value).success, true);

    const fo = normalizeToolArgumentsForTool(
        fileOutlineTool,
        {
            path: "/repo",
            file: "src/a.ts",
            startLine: "1",
            endLine: "50",
            limit_symbols: "20",
            resolve_mode: "exact",
            symbol_label_exact: "run",
        },
        ctx,
    );
    assert.equal(fo.ok, true);
    if (!fo.ok) return;
    assert.equal(fileOutlineTool.inputSchemaZod(ctx).safeParse(fo.value).success, true);

    const cs = normalizeToolArgumentsForTool(
        continueSearchTool,
        {
            handle: "a".repeat(48),
            expected_offset: "8",
            limit: "10",
        },
        ctx,
    );
    assert.equal(cs.ok, true);
    if (!cs.ok) return;
    assert.equal(continueSearchTool.inputSchemaZod(ctx).safeParse(cs.value).success, true);
});

test("strict conflict rejection: dual-case keys with differing values fail closed while identical values collapse cleanly", () => {
    const ctx = buildContext();

    const conflict = normalizeToolArgumentsForTool(
        readFileTool,
        { path: "/repo/a.ts", start_line: 10, startLine: 20 },
        ctx,
    );
    assert.equal(conflict.ok, false);
    if (!conflict.ok) {
        assert.match(conflict.error, /start_line/);
        assert.match(conflict.error, /conflicting values/i);
    }

    const identical = normalizeToolArgumentsForTool(
        readFileTool,
        { path: "/repo/a.ts", start_line: 10, startLine: "10" },
        ctx,
    );
    assert.equal(identical.ok, true);
    if (identical.ok) {
        assert.deepEqual(identical.value, { path: "/repo/a.ts", start_line: 10 });
    }
});

test("strict rejection preserved: unknown keys, floats/non-integers, ambiguous booleans, and invalid ranges still fail Zod", () => {
    const ctx = buildContext();

    // Unknown key passes through untouched and is rejected by .strict()
    const unknown = normalizeToolArgumentsForTool(
        readFileTool,
        { path: "/repo/a.ts", hallucinatedField: 123 },
        ctx,
    );
    assert.equal(unknown.ok, true);
    if (unknown.ok) {
        assert.equal(readFileTool.inputSchemaZod(ctx).safeParse(unknown.value).success, false);
    }

    // Float / scientific / hex / empty strings are NOT coerced to integer
    for (const badInt of ["12.5", "2.0", "1e3", "0x10", "", "abc"]) {
        const res = normalizeToolArgumentsForTool(
            readFileTool,
            { path: "/repo/a.ts", startLine: badInt },
            ctx,
        );
        assert.equal(res.ok, true);
        if (res.ok) {
            assert.equal(
                readFileTool.inputSchemaZod(ctx).safeParse(res.value).success,
                false,
                `expected integer rejection for ${JSON.stringify(badInt)}`,
            );
        }
    }

    // Ambiguous boolean strings ("yes", "1", "0", "") are NOT coerced
    for (const badBool of ["yes", "no", "1", "0", ""]) {
        const res = normalizeToolArgumentsForTool(
            searchCodebaseTool,
            { path: "/repo", query: "auth", hydrate_exact: badBool },
            ctx,
        );
        assert.equal(res.ok, true);
        if (res.ok) {
            assert.equal(
                searchCodebaseTool.inputSchemaZod(ctx).safeParse(res.value).success,
                false,
                `expected boolean rejection for ${JSON.stringify(badBool)}`,
            );
        }
    }

    // Reversed line range still rejected after alias + int normalization
    const reversed = normalizeToolArgumentsForTool(
        readFileTool,
        { path: "/repo/a.ts", startLine: "50", endLine: "10" },
        ctx,
    );
    assert.equal(reversed.ok, true);
    if (reversed.ok) {
        assert.equal(readFileTool.inputSchemaZod(ctx).safeParse(reversed.value).success, false);
    }
});

test("advertised tools/list schemas remain strictly single-style (no alias bloat)", () => {
    const ctx = buildContext();
    const tools = getMcpToolList(ctx);
    const readFile = tools.find((t) => t.name === "read_file");
    assert.ok(readFile);
    const props = Object.keys((readFile!.inputSchema as { properties?: Record<string, unknown> }).properties ?? {});
    assert.ok(props.includes("start_line"));
    assert.ok(!props.includes("startLine"));
    assert.ok(props.includes("codebaseRoot"));
    assert.ok(!props.includes("codebase_root"));
});
