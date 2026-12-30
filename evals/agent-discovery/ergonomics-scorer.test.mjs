import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
    buildBuiltinEvidenceProfiles,
    evaluateErgonomicsGate,
    extractPiToolCalls,
    replayResultRecord,
    scoreEvidenceTrajectory,
} from "./ergonomics-scorer.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const MANIFEST = JSON.parse(
    fs.readFileSync(path.join(SCRIPT_DIR, "evaluator-tasks.json"), "utf8"),
);
const KNOWN_TASK = MANIFEST.tasks.find((task) => task.id === "known-exact-target");
const UNKNOWN_TASK = MANIFEST.tasks.find((task) => task.id === "unknown-freshness-reuse");

test("replay counts first hits, visible recovery and subsequent rg without crediting in-flight work", () => {
    const replay = tools => replayResultRecord({
        repoRoot: "/repo", task: KNOWN_TASK, result: { tools, taskId: KNOWN_TASK.id, arm: "satori" },
    });
    const blocked = { tool: "satori_search_codebase", dispatchedAtMs: 100, visibleAtMs: 130,
        output: JSON.stringify({ status: "not_ready", results: [] }) };
    const hit = { ...blocked, dispatchedAtMs: 200, visibleAtMs: 280, output: "src/a.ts\n-- 1 results; indexed=unknown" };
    const rg = { tool: "bash", input: { command: "rg -n foo" }, dispatchedAtMs: 120 };
    const recovery = replay([blocked, rg, hit]);
    assert.deepEqual(recovery.searchReliability, { firstSearchUsable: false, timeToUsableMs: 180, rgAfterSearch: false });
    const first = replay([hit, { ...rg, dispatchedAtMs: 281 }]);
    assert.deepEqual(first.searchReliability, { firstSearchUsable: true, timeToUsableMs: 80, rgAfterSearch: true });
    const missing = replay([{ ...hit, visibilityObserved: false, output: "unrecognized" }, { ...rg, dispatchedAtMs: 300 }]);
    assert.deepEqual(missing.searchReliability, { firstSearchUsable: null, timeToUsableMs: null, rgAfterSearch: null });
    const { treatment } = evaluateErgonomicsGate({ controlRuns: [], treatmentRuns: [recovery, first, missing] });
    assert.deepEqual(treatment.searchReliability.firstSearchUsable, { observed: 2, rate: 0.5 });
    assert.deepEqual(treatment.searchReliability.rgAfterSearch, { observed: 2, rate: 0.5 });
    assert.equal(treatment.searchReliability.timeToUsableMs.observed, 2);
});

const KNOWN_OWNER_PART_1 = [
    "export async function runExactRegistryFastPath(",
    "    input: SearchExactFastPathInput,",
    "    host: SearchExactFastPathHost,",
    "): Promise<SearchExactFastPathOutcome> {",
    "    const eligible = isExactRegistryEligible(input, host);",
    "    if (!eligible) return { kind: \"continue\", exactRegistryFallbackForTrackedLexical: false };",
    '    if (input.navigationAuthority !== "valid") return { kind: "continue", exactRegistryFallbackForTrackedLexical: false };',
    "    const exactRegistryMatch = await findExactRegistryMatch({",
    "        registry: registryState.registry,",
    "        semanticQuery: exactLookupQuery,",
    "    });",
].join("\n");

const KNOWN_OWNER_PART_2 = [
    "    const debugRankingProvenance = {",
    "        semanticPassesUsed: [],",
    "        lexicalPassesUsed: [],",
    "        rerankApplied: false,",
    "    };",
    "    return { kind: \"handled\", finalized };",
    "}",
].join("\n");

const KNOWN_FULL_OWNER_BODY = `${KNOWN_OWNER_PART_1}\n${KNOWN_OWNER_PART_2}`;

const KNOWN_CALLER_EVIDENCE = [
    "142: export async function executeSearchAttempt(ctx) {",
    "148:     const fastPath = await runExactRegistryFastPath(fastPathInput, fastPathHost);",
    "149:     if (fastPath.kind === \"handled\") return fastPath.finalized;",
    "150: }",
].join("\n");

const KNOWN_CALLEE_EVIDENCE = [
    "88: export function findExactRegistryMatch(input: ExactRegistryLookupInput) {",
    "89:     return lookupNormalizedSymbol(input.registry, input.semanticQuery);",
    "90: }",
].join("\n");

const UNKNOWN_FULL_OWNER_BODY = [
    "export async function runSearchFrontDoor(",
    "    input: SearchFrontDoorContext,",
    "    host: SearchFrontDoorHost,",
    "): Promise<SearchFrontDoorOutcome> {",
    "    const servePreviousGeneration = (readable, operation) => {",
    '        if (operation?.action !== "sync") return null;',
    '        const freshnessDecision = { mode: "served_previous_generation" };',
    "        return readyResult(readable, absolutePath, freshnessDecision, host);",
    "    };",
    "    const blocked = buildBlockedReadinessPayload(state, searchContext, host);",
    "    if (blocked) return { kind: \"blocked\", payload: blocked };",
    "    const freshnessBlocked = host.buildFreshnessBlockedSearchPayload(initialRoot, freshnessDecision, searchContext);",
    '    if (freshnessBlocked && freshnessDecision.mode !== "skipped_requires_reindex") {',
    '        return { kind: "blocked", payload: freshnessBlocked };',
    "    }",
    '    const postFreshness = await host.preparePostFreshnessTrackedRootRead(absolutePath, "freshness_changed");',
    "    if (path.resolve(postFreshness.root.path) !== path.resolve(initialRoot)) {",
    '        throw new Error("Tracked root identity changed during search freshness validation.");',
    "    }",
    "    return readyResult(postFreshness, absolutePath, freshnessDecision, host);",
    "}",
].join("\n");

test("3. Wrong-root copy fails even when relative path and full source body match", () => {
    const trajectory = scoreEvidenceTrajectory({
        repoRoot: "/repo",
        task: UNKNOWN_TASK,
        tools: [
            {
                index: 1,
                tool: "satori_read_file",
                input: { path: "/other-repo/packages/mcp/src/core/search-frontdoor.ts" },
                output: UNKNOWN_FULL_OWNER_BODY,
            },
            {
                index: 2,
                tool: "grep",
                input: { path: "/other-repo", pattern: "runSearchFrontDoor" },
                output: [
                    "/other-repo/packages/mcp/src/core/search-request-coordinator.ts:190: async function executeSearchAttempt() {",
                    "/other-repo/packages/mcp/src/core/search-request-coordinator.ts:195: return runSearchFrontDoor(ctx, host);",
                ].join("\n"),
            },
            {
                index: 3,
                tool: "read",
                input: { filePath: "/other-repo/packages/mcp/src/core/search-frontdoor.ts", offset: 130, limit: 60 },
                output: "const p = buildBlockedReadinessPayload(state, searchContext, host);",
            },
        ],
    });

    assert.equal(trajectory.sufficient, false);
    assert.equal(trajectory.firstSufficientEvidenceCall, null);
    assert.equal(trajectory.deliveredRequirements.length, 0);
});

test("4. Plausible relation name without witnessed site fails while witnessed site passes", () => {
    const bareMentionTools = [
        {
            index: 1,
            tool: "satori_read_file",
            input: { path: "/repo/packages/mcp/src/core/search-exact-fast-path.ts" },
            output: KNOWN_FULL_OWNER_BODY,
        },
        {
            index: 2,
            tool: "grep",
            input: { path: "/repo" },
            output: "Candidate caller symbol executeSearchAttempt in packages/mcp/src/core/search-request-coordinator.ts",
        },
        {
            index: 3,
            tool: "satori_file_outline",
            input: { path: "/repo", file: "packages/mcp/src/core/search/exact-registry.ts" },
            output: JSON.stringify({
                file: "packages/mcp/src/core/search/exact-registry.ts",
                symbols: [{ name: "findExactRegistryMatch", kind: "function", startLine: 88, endLine: 112 }],
            }),
        },
    ];

    const failedTrajectory = scoreEvidenceTrajectory({
        repoRoot: "/repo",
        task: KNOWN_TASK,
        tools: bareMentionTools,
    });

    assert.equal(failedTrajectory.sufficient, false);
    assert.equal(failedTrajectory.firstSufficientEvidenceCall, null);
    assert.deepEqual(
        failedTrajectory.missingRequirements.map((req) => req.id),
        ["caller:executeSearchAttempt", "callee:findExactRegistryMatch"],
    );

    const witnessedTools = [
        ...bareMentionTools,
        {
            index: 4,
            tool: "satori_call_graph",
            input: { path: "/repo", symbolRef: { file: "packages/mcp/src/core/search-exact-fast-path.ts", symbol: "runExactRegistryFastPath" } },
            output: JSON.stringify({
                edges: [
                    {
                        src: "executeSearchAttempt",
                        dst: "runExactRegistryFastPath",
                        file: "packages/mcp/src/core/search-request-coordinator.ts",
                        site: { file: "packages/mcp/src/core/search-request-coordinator.ts", line: 148, kind: "call" },
                    },
                    {
                        src: "runExactRegistryFastPath",
                        dst: "findExactRegistryMatch",
                        file: "packages/mcp/src/core/search/exact-registry.ts",
                        site: { file: "packages/mcp/src/core/search/exact-registry.ts", line: 88, kind: "call" },
                    },
                ],
            }),
        },
    ];

    const passedTrajectory = scoreEvidenceTrajectory({
        repoRoot: "/repo",
        task: KNOWN_TASK,
        tools: witnessedTools,
    });

    assert.equal(passedTrajectory.sufficient, true);
    assert.equal(passedTrajectory.firstSufficientEvidenceCall, 4);
    assert.equal(passedTrajectory.callsAfterSufficientEvidence, 0);
});

test("5. Tool-agnostic parity: verified body via satori_search_codebase scores at same ordinal as satori_read_file and read", () => {
    const searchHydratedHitOutput = JSON.stringify({
        results: [
            {
                file: "packages/mcp/src/core/search-exact-fast-path.ts",
                symbol: "runExactRegistryFastPath",
                span: { startLine: 227, endLine: 660 },
                preview: KNOWN_FULL_OWNER_BODY,
            },
        ],
    });

    const viaSearch = scoreEvidenceTrajectory({
        repoRoot: "/repo",
        task: KNOWN_TASK,
        tools: [
            {
                index: 1,
                tool: "satori_search_codebase",
                input: { path: "/repo", query: "runExactRegistryFastPath" },
                output: searchHydratedHitOutput,
            },
            {
                index: 2,
                tool: "read",
                input: { filePath: "/repo/packages/mcp/src/core/search-request-coordinator.ts", limit: 40 },
                output: KNOWN_CALLER_EVIDENCE,
            },
            {
                index: 3,
                tool: "read",
                input: { filePath: "/repo/packages/mcp/src/core/search/exact-registry.ts", limit: 40 },
                output: KNOWN_CALLEE_EVIDENCE,
            },
        ],
    });

    const viaSatoriRead = scoreEvidenceTrajectory({
        repoRoot: "/repo",
        task: KNOWN_TASK,
        tools: [
            {
                index: 1,
                tool: "satori_read_file",
                input: { path: "/repo/packages/mcp/src/core/search-exact-fast-path.ts" },
                output: KNOWN_FULL_OWNER_BODY,
            },
            {
                index: 2,
                tool: "satori_read_file",
                input: { path: "/repo/packages/mcp/src/core/search-request-coordinator.ts" },
                output: KNOWN_CALLER_EVIDENCE,
            },
            {
                index: 3,
                tool: "satori_read_file",
                input: { path: "/repo/packages/mcp/src/core/search/exact-registry.ts" },
                output: KNOWN_CALLEE_EVIDENCE,
            },
        ],
    });

    const viaNativeRead = scoreEvidenceTrajectory({
        repoRoot: "/repo",
        task: KNOWN_TASK,
        tools: [
            {
                index: 1,
                tool: "read",
                input: { filePath: "/repo/packages/mcp/src/core/search-exact-fast-path.ts", limit: 200 },
                output: KNOWN_FULL_OWNER_BODY,
            },
            {
                index: 2,
                tool: "read",
                input: { filePath: "/repo/packages/mcp/src/core/search-request-coordinator.ts", limit: 200 },
                output: KNOWN_CALLER_EVIDENCE,
            },
            {
                index: 3,
                tool: "read",
                input: { filePath: "/repo/packages/mcp/src/core/search/exact-registry.ts", limit: 200 },
                output: KNOWN_CALLEE_EVIDENCE,
            },
        ],
    });

    assert.equal(viaSearch.firstSufficientEvidenceCall, 3);
    assert.equal(viaSatoriRead.firstSufficientEvidenceCall, 3);
    assert.equal(viaNativeRead.firstSufficientEvidenceCall, 3);
    assert.equal(
        viaSearch.deliveredRequirements.find((r) => r.id === "avoids_semantic_and_rerank")?.satisfiedAtCall,
        1,
    );
    assert.equal(
        viaSatoriRead.deliveredRequirements.find((r) => r.id === "avoids_semantic_and_rerank")?.satisfiedAtCall,
        1,
    );
    assert.equal(
        viaNativeRead.deliveredRequirements.find((r) => r.id === "avoids_semantic_and_rerank")?.satisfiedAtCall,
        1,
    );
});

test("Built-in profiles and transcript replay produce deterministic results", () => {
    const profiles = buildBuiltinEvidenceProfiles();
    assert.equal(profiles["known-exact-target"].ownerSymbol, "runExactRegistryFastPath");
    assert.equal(profiles["unknown-freshness-reuse"].ownerSymbol, "runSearchFrontDoor");

    const replayed = replayResultRecord({
        repoRoot: "/repo",
        result: {
            runId: "test-run-1",
            taskId: "known-exact-target",
            arm: "satori",
            grade: { passed: true, failureReasons: [] },
            agentResult: {
                status: "success",
                answer: KNOWN_TASK.expected,
            },
            harness: {
                toolCalls: [
                    {
                        operation: "satori_read_file",
                        input: { path: "/repo/packages/mcp/src/core/search-exact-fast-path.ts" },
                        output: KNOWN_FULL_OWNER_BODY,
                        visibleResultBytes: 1024,
                    },
                    {
                        operation: "read",
                        input: { filePath: "/repo/packages/mcp/src/core/search-request-coordinator.ts", limit: 50 },
                        output: KNOWN_CALLER_EVIDENCE,
                        visibleResultBytes: 256,
                    },
                    {
                        operation: "read",
                        input: { filePath: "/repo/packages/mcp/src/core/search/exact-registry.ts", limit: 50 },
                        output: KNOWN_CALLEE_EVIDENCE,
                        visibleResultBytes: 256,
                    },
                ],
            },
        },
    });

    assert.equal(replayed.trajectory.sufficient, true);
    assert.equal(replayed.trajectory.firstSufficientEvidenceCall, 3);
    assert.equal(replayed.outcome.strictPassed, true);
});

test("Real Satori call_graph JSON (prefixed symbolLabel + cross-file callee site) and chunked multi-pattern reads satisfy trajectory", () => {
    const chunkA = [
        "export async function runExactRegistryFastPath(input, host) {",
        "  const eligible = isExactRegistryEligible(input, host);",
        '  if (input.navigationAuthority !== "valid") return { kind: "continue" };',
        "  const exactRegistryMatch = await findExactRegistryMatch({ registry });",
        "  semanticPassesUsed: [],",
    ].join("\n");
    const chunkB = [
        "  rerankApplied: false,",
        "  return { kind: 'handled' };",
        "}",
    ].join("\n");

    const callersGraph = JSON.stringify({
        status: "ok",
        nodes: [
            {
                symbolId: "syminst_caller",
                symbolLabel: "function executeSearchAttempt",
                file: "packages/mcp/src/core/search-request-coordinator.ts",
                span: { startLine: 140, endLine: 210 },
            },
            {
                symbolId: "syminst_owner",
                symbolLabel: "function runExactRegistryFastPath",
                file: "packages/mcp/src/core/search-exact-fast-path.ts",
                span: { startLine: 227, endLine: 660 },
            },
        ],
        edges: [
            {
                srcSymbolId: "syminst_caller",
                dstSymbolId: "syminst_owner",
                kind: "call",
                site: { file: "packages/mcp/src/core/search-request-coordinator.ts", startLine: 148, endLine: 148 },
            },
        ],
    });
    const calleesGraph = JSON.stringify({
        status: "ok",
        nodes: [
            {
                symbolId: "syminst_owner",
                symbolLabel: "function runExactRegistryFastPath",
                file: "packages/mcp/src/core/search-exact-fast-path.ts",
                span: { startLine: 227, endLine: 660 },
            },
            {
                symbolId: "syminst_callee",
                symbolLabel: "function findExactRegistryMatch",
                file: "packages/mcp/src/core/search/exact-registry.ts",
                span: { startLine: 88, endLine: 140 },
            },
        ],
        edges: [
            {
                srcSymbolId: "syminst_owner",
                dstSymbolId: "syminst_callee",
                kind: "call",
                site: { file: "packages/mcp/src/core/search-exact-fast-path.ts", startLine: 260, endLine: 260 },
            },
        ],
    });

    const trajectory = scoreEvidenceTrajectory({
        repoRoot: "/repo",
        task: KNOWN_TASK,
        tools: [
            {
                index: 1,
                tool: "mcp__satori__read_file",
                input: { path: "/repo/packages/mcp/src/core/search-exact-fast-path.ts", start_line: 227, end_line: 460 },
                output: chunkA,
            },
            {
                index: 2,
                tool: "mcp__satori__call_graph",
                input: { path: "/repo", direction: "callers" },
                output: callersGraph,
            },
            {
                index: 3,
                tool: "mcp__satori__call_graph",
                input: { path: "/repo", direction: "callees" },
                output: calleesGraph,
            },
            {
                index: 4,
                tool: "mcp__satori__read_file",
                input: { path: "/repo/packages/mcp/src/core/search-exact-fast-path.ts", start_line: 460, end_line: 660 },
                output: chunkB,
            },
            {
                index: 5,
                tool: "mcp__satori__file_outline",
                input: { path: "/repo", file: "packages/mcp/src/core/search-exact-fast-path.ts" },
                output: JSON.stringify({ status: "ok", outline: { symbols: [{ name: "runExactRegistryFastPath" }] } }),
            },
        ],
    });

    assert.equal(trajectory.sufficient, true);
    assert.equal(trajectory.firstSufficientEvidenceCall, 4);
    assert.equal(trajectory.callsAfterSufficientEvidence, 1);
});

test("Multi-result search JSON does not attribute text from another file to the owner file", () => {
    const crossFileSearch = JSON.stringify({
        results: [
            {
                target: { file: "packages/mcp/src/core/search-exact-fast-path.ts", span: { startLine: 227, endLine: 230 } },
                preview: "export async function runExactRegistryFastPath(",
            },
            {
                target: { file: "packages/mcp/src/core/other-file.ts", span: { startLine: 1, endLine: 20 } },
                preview: 'isExactRegistryEligible(input, host) input.navigationAuthority !== "valid" findExactRegistryMatch( semanticPassesUsed: [] rerankApplied: false',
            },
        ],
    });

    const trajectory = scoreEvidenceTrajectory({
        repoRoot: "/repo",
        task: KNOWN_TASK,
        tools: [
            {
                index: 1,
                tool: "mcp__satori__search_codebase",
                input: { path: "/repo", query: "runExactRegistryFastPath" },
                output: crossFileSearch,
            },
        ],
    });

    assert.equal(trajectory.sufficient, false);
    assert.deepEqual(
        trajectory.deliveredRequirements.map((req) => req.id),
        ["owner_definition"],
    );
});

test("evidence requires a matching fixture, source fields, and a directed edge between the named files", () => {
    const ownerFile = "src/owner.ts";
    const callerFile = "src/caller.ts";
    const evidenceSpec = {
        ownerFile, ownerSymbol: "owner", fixtureRevision: "pinned",
        requiredStatements: [{ id: "body", patterns: ["return actualValue;"] }],
        requiredRelations: [{ relation: "caller", symbol: "caller", file: callerFile }],
    };
    const result = { target: { file: ownerFile }, preview: "return actualValue;" };
    const search = (payload) => ({ tool: "satori_search_codebase", input: { path: "/repo" }, output: JSON.stringify(payload) });
    const edge = { srcSymbolId: "caller-id", dstSymbolId: "owner-id", kind: "call", site: { file: callerFile, startLine: 3 } };
    const graph = (selectedEdge, selectedOwnerFile = ownerFile) => ({
        tool: "satori_call_graph", input: { path: "/repo" }, output: JSON.stringify({
            status: "ok", nodes: [
                { symbolId: "caller-id", file: callerFile, name: "caller" },
                { symbolId: "owner-id", file: selectedOwnerFile, name: "owner" },
            ], edges: [selectedEdge],
        }),
    });
    const score = (tools, fixtureRevision = "pinned") => scoreEvidenceTrajectory({ tools, repoRoot: "/repo", fixtureRevision, evidenceSpec });
    assert.equal(score([search({ codebaseRoot: "/other", results: [result] })]).deliveredRequirements.length, 0);
    assert.equal(score([search({ results: [{ ...result, preview: "", debug: result.preview }] })]).deliveredRequirements.length, 0);
    const source = search({ codebaseRoot: "/repo", results: [result] });
    assert.equal(score([source, graph(edge)], "another").deliveredRequirements.length, 0);
    assert.equal(score([source, graph(edge, "src/unrelated.ts")]).sufficient, false);
    assert.equal(score([source, graph({ ...edge, srcSymbolId: "owner-id", dstSymbolId: "caller-id" })]).sufficient, false);
    assert.equal(score([source, graph({ ...edge, site: { file: ownerFile, startLine: 3 } })]).sufficient, false);
    assert.equal(score([source, graph(edge)]).firstSufficientEvidenceCall, 2);
});

test("Pi events.jsonl extraction and replay joins tool_execution_start + message_end toolResult, preserves isError, and verifies fidelity", () => {
    const sessionIso = "2026-11-23T14:00:00.000Z";
    const sessionStartMs = Date.parse(sessionIso);
    const errorText = "Error: Invalid arguments for 'read_file'. open_symbol.contractVersion: 2 required";
    const truncatedVisibleText = JSON.stringify({
        codebaseRoot: "/repo",
        file: "packages/mcp/src/core/search-exact-fast-path.ts",
        content: KNOWN_FULL_OWNER_BODY,
    });
    const rawUnTruncatedText = `${truncatedVisibleText} /* extra raw bytes not visible to model */`;
    const callerGraphText = JSON.stringify({
        status: "ok",
        codebaseRoot: "/repo",
        nodes: [
            { symbolId: "caller_1", symbolLabel: "method executeSearchAttempt", file: "packages/mcp/src/core/search-request-coordinator.ts" },
            { symbolId: "owner_1", symbolLabel: "function runExactRegistryFastPath", file: "packages/mcp/src/core/search-exact-fast-path.ts" },
            { symbolId: "callee_1", symbolLabel: "function findExactRegistryMatch", file: "packages/mcp/src/core/search/exact-registry.ts" },
        ],
        edges: [
            { srcSymbolId: "caller_1", dstSymbolId: "owner_1", kind: "call", site: { file: "packages/mcp/src/core/search-request-coordinator.ts", startLine: 1508 } },
            { srcSymbolId: "owner_1", dstSymbolId: "callee_1", kind: "call", site: { file: "packages/mcp/src/core/search-exact-fast-path.ts", startLine: 260 } },
        ],
    });
    const fallbackEndText = "fallback tool_execution_end output";

    const piEvents = [
        { type: "session", version: 3, timestamp: sessionIso, cwd: "/repo" },
        { type: "turn_start" },
        { type: "message_end", message: { role: "assistant", timestamp: sessionStartMs + 500 } },
        {
            type: "tool_execution_start",
            toolCallId: "c1",
            toolName: "mcp__satori__read_file",
            args: { path: "/repo/packages/mcp/src/core/search-exact-fast-path.ts", open_symbol: { contractVersion: 1 } },
        },
        {
            type: "tool_execution_end",
            toolCallId: "c1",
            toolName: "mcp__satori__read_file",
            result: { content: [{ type: "text", text: KNOWN_FULL_OWNER_BODY }] },
            isError: true,
            durationMs: 5,
        },
        {
            type: "message_end",
            message: {
                role: "toolResult",
                toolCallId: "c1",
                toolName: "mcp__satori__read_file",
                isError: true,
                timestamp: sessionStartMs + 1000,
                content: [{ type: "text", text: errorText }],
            },
        },
        { type: "turn_end" },
        { type: "turn_start" },
        { type: "message_end", message: { role: "assistant", timestamp: sessionStartMs + 1100 } },
        {
            type: "tool_execution_start",
            toolCallId: "c2",
            toolName: "mcp__satori__read_file",
            args: { path: "/repo/packages/mcp/src/core/search-exact-fast-path.ts" },
        },
        {
            type: "tool_execution_end",
            toolCallId: "c2",
            toolName: "mcp__satori__read_file",
            result: { content: [{ type: "text", text: rawUnTruncatedText }] },
            isError: false,
            durationMs: 25,
        },
        {
            type: "message_end",
            message: {
                role: "toolResult",
                toolCallId: "c2",
                toolName: "mcp__satori__read_file",
                isError: false,
                timestamp: sessionStartMs + 2500,
                content: [{ type: "text", text: truncatedVisibleText }],
            },
        },
        { type: "turn_end" },
        { type: "turn_start" },
        { type: "message_end", message: { role: "assistant", timestamp: sessionStartMs + 2600 } },
        {
            type: "tool_execution_start",
            toolCallId: "c3",
            toolName: "mcp__satori__call_graph",
            args: { path: "/repo" },
        },
        {
            type: "tool_execution_end",
            toolCallId: "c3",
            toolName: "mcp__satori__call_graph",
            result: { content: [{ type: "text", text: callerGraphText }] },
            isError: false,
            durationMs: 40,
        },
        {
            type: "message_end",
            message: {
                role: "toolResult",
                toolCallId: "c3",
                toolName: "mcp__satori__call_graph",
                isError: false,
                timestamp: sessionStartMs + 4200,
                content: [{ type: "text", text: callerGraphText }],
            },
        },
        {
            type: "tool_execution_start",
            toolCallId: "c4",
            toolName: "mcp__satori__file_outline",
            args: { path: "/repo", file: "packages/mcp/src/core/search-exact-fast-path.ts" },
        },
        {
            type: "tool_execution_end",
            toolCallId: "c4",
            toolName: "mcp__satori__file_outline",
            result: { content: [{ type: "text", text: fallbackEndText }] },
            isError: false,
            durationMs: 12,
        },
        { type: "turn_end" },
    ];

    const extracted = extractPiToolCalls(piEvents);
    assert.equal(extracted.sessionStartMs, sessionStartMs);
    assert.equal(extracted.sessionCwd, "/repo");
    assert.equal(extracted.toolCallCount, 4);
    assert.equal(extracted.tools[0].status, "error");
    assert.equal(extracted.tools[0].output, errorText);
    assert.equal(extracted.tools[0].turnIndex, 1);
    assert.equal(extracted.tools[1].output, truncatedVisibleText);
    assert.equal(extracted.tools[1].visibleBytes, Buffer.byteLength(truncatedVisibleText, "utf8"));
    assert.equal(extracted.tools[1].turnIndex, 2);
    assert.equal(extracted.tools[3].output, fallbackEndText);
    assert.equal(extracted.tools[3].visibilityObserved, false);

    const expectedBytes = Buffer.byteLength(errorText, "utf8")
        + Buffer.byteLength(truncatedVisibleText, "utf8")
        + Buffer.byteLength(callerGraphText, "utf8")
        + Buffer.byteLength(fallbackEndText, "utf8");
    assert.equal(extracted.extractedVisibleBytes, expectedBytes);

    const replayed = replayResultRecord({
        repoRoot: "/repo",
        fixtureRevision: "rev-1",
        expectedFixtureRevision: "rev-1",
        piEvents,
        result: {
            runId: "pi-test-1",
            taskId: "known-exact-target",
            arm: "satori",
            passed: true,
            failureReasons: [],
            toolCalls: 4,
            visibleToolBytes: expectedBytes,
            agentResult: { status: "success", answer: KNOWN_TASK.expected },
        },
    });

    assert.equal(replayed.fidelity.matched, true);
    assert.equal(replayed.fidelity.extractedToolCallCount, 4);
    assert.equal(replayed.fidelity.extractedVisibleBytes, expectedBytes);
    assert.equal(replayed.strictPassed, true);
    // Error call #1 must not credit owner statements; call #2 credits owner statements; call #3 credits caller+callee.
    assert.equal(replayed.trajectory.perCallProgress[0].newlySatisfied.length, 0);
    assert.equal(replayed.firstSufficientEvidenceCall, 3);
    assert.equal(replayed.firstSufficientEvidenceMs, 4200);
    assert.equal(replayed.inFlightParallelCalls, 1);
    assert.equal(replayed.postEvidenceDispatchedCalls, 0);

    const mismatchReplay = replayResultRecord({
        repoRoot: "/repo",
        piEvents,
        result: {
            runId: "pi-test-mismatch",
            taskId: "known-exact-target",
            arm: "satori",
            passed: true,
            toolCalls: 99,
            visibleToolBytes: 123,
            agentResult: { status: "success", answer: KNOWN_TASK.expected },
        },
    });
    assert.equal(mismatchReplay.fidelity.matched, false);
    assert.equal(mismatchReplay.fidelity.toolCallCountMatches, false);
    assert.equal(mismatchReplay.fidelity.visibleBytesMatches, false);
    assert.equal(mismatchReplay.fidelity.mismatches.length, 2);
    assert.equal(mismatchReplay.strictPassed, false);
    assert.equal(mismatchReplay.firstSufficientEvidenceCall, null);
    assert.equal(mismatchReplay.firstSufficientEvidenceMs, null);

    const fidelityGate = evaluateErgonomicsGate({
        controlRuns: [replayed],
        treatmentRuns: [mismatchReplay],
        armPolicy: { arm: "satori", scriptedFirstCall: true },
    });
    assert.equal(fidelityGate.passed, false);
    assert.equal(fidelityGate.checks.fidelity, false);
    assert.ok(fidelityGate.failureReasons.includes("transcript_fidelity_mismatch"));
});

test("Pi directory-scoped grep attributes callee definitions to the searched directory", () => {
    const tools = [
        {
            index: 1, tool: "read",
            input: { path: "packages/mcp/src/core/search-exact-fast-path.ts", offset: 227 },
            output: KNOWN_FULL_OWNER_BODY,
        },
        {
            index: 2, tool: "read",
            input: { path: "packages/mcp/src/core/search-request-coordinator.ts", offset: 940 },
            output: "async function executeSearchAttempt(ctx) {\nreturn runExactRegistryFastPath(ctx);\n}",
        },
        {
            index: 3, tool: "grep",
            input: { path: "/repo/packages/mcp/src", pattern: "findExactRegistryMatch" },
            output: "core/search/exact-registry.ts:88: export function findExactRegistryMatch() {",
        },
    ];
    const score = (tools) => scoreEvidenceTrajectory({ tools, task: KNOWN_TASK, repoRoot: "/repo", sessionCwd: "/repo" });
    assert.equal(score(tools).firstSufficientEvidenceCall, 3);
    const grep = tools[2];
    for (const path of ["/other/packages/mcp/src", "/repo/packages/core/src"]) {
        assert.equal(score([...tools.slice(0, 2), { ...grep, input: { ...grep.input, path } }]).sufficient, false);
    }
    const inRepo = "packages/mcp/src/core/search/exact-registry.ts";
    assert.equal(score([...tools.slice(0, 2), {
        ...grep, output: `${inRepo}:88: export function findExactRegistryMatch() {`,
    }]).firstSufficientEvidenceCall, 3);
});

test("Pi native read and grep attribution supports repo-relative paths and context lines while enforcing span-tied caller attribution", () => {
    // 1. Repo-relative Pi read + contiguous/span-tied TS class method caller + Pi grep context lines
    const validPiTrajectory = scoreEvidenceTrajectory({
        repoRoot: "/repo",
        sessionCwd: "/repo",
        task: KNOWN_TASK,
        tools: [
            {
                index: 1,
                tool: "read",
                input: { path: "packages/mcp/src/core/search-exact-fast-path.ts", offset: 227, limit: 200 },
                output: KNOWN_FULL_OWNER_BODY,
            },
            {
                index: 2,
                tool: "grep",
                input: { path: "packages/mcp/src/core/search-request-coordinator.ts", pattern: "executeSearchAttempt" },
                output: [
                    "packages/mcp/src/core/search-request-coordinator.ts/search-request-coordinator.ts-940-     private async executeSearchAttempt(ctx) {",
                    "packages/mcp/src/core/search-request-coordinator.ts/search-request-coordinator.ts-941-         const prepared = true;",
                ].join("\n"),
            },
            {
                index: 3,
                tool: "read",
                input: { path: "packages/mcp/src/core/search-request-coordinator.ts", offset: 942, limit: 50 },
                output: "         const exactFastPath = await runExactRegistryFastPath({\n         });\n     }",
            },
            {
                index: 4,
                tool: "read",
                input: { path: "packages/mcp/src/core/search/exact-registry.ts", offset: 88, limit: 20 },
                output: KNOWN_CALLEE_EVIDENCE,
            },
        ],
    });
    assert.equal(validPiTrajectory.sufficient, true);
    assert.equal(validPiTrajectory.firstSufficientEvidenceCall, 4);

    // 1b. Disjoint caller header + call site in another function (or across unread gap) must NOT credit caller
    const disjointCallerTrajectory = scoreEvidenceTrajectory({
        repoRoot: "/repo",
        sessionCwd: "/repo",
        task: KNOWN_TASK,
        tools: [
            {
                index: 1,
                tool: "read",
                input: { path: "packages/mcp/src/core/search-exact-fast-path.ts", offset: 227, limit: 200 },
                output: KNOWN_FULL_OWNER_BODY,
            },
            {
                index: 2,
                tool: "read",
                input: { path: "packages/mcp/src/core/search-request-coordinator.ts", offset: 940, limit: 10 },
                output: "private async executeSearchAttempt(ctx) {\n    return null;\n}",
            },
            {
                index: 3,
                tool: "read",
                input: { path: "packages/mcp/src/core/search-request-coordinator.ts", offset: 1470, limit: 10 },
                output: "private async unrelatedHelper() {\n    return runExactRegistryFastPath({});\n}",
            },
            {
                index: 4,
                tool: "read",
                input: { path: "packages/mcp/src/core/search/exact-registry.ts", offset: 88, limit: 20 },
                output: KNOWN_CALLEE_EVIDENCE,
            },
        ],
    });
    assert.equal(disjointCallerTrajectory.sufficient, false);
    assert.deepEqual(
        disjointCallerTrajectory.missingRequirements.map((req) => req.id),
        ["caller:executeSearchAttempt"],
    );

    // 2. Wrong sessionCwd rejects repo-relative reads even when full source matches
    const wrongCwdTrajectory = scoreEvidenceTrajectory({
        repoRoot: "/repo",
        sessionCwd: "/other-repo",
        task: KNOWN_TASK,
        tools: [
            {
                index: 1,
                tool: "read",
                input: { path: "packages/mcp/src/core/search-exact-fast-path.ts", offset: 227, limit: 200 },
                output: KNOWN_FULL_OWNER_BODY,
            },
        ],
    });
    assert.equal(wrongCwdTrajectory.sufficient, false);
    assert.equal(wrongCwdTrajectory.deliveredRequirements.length, 0);

    // 3. Signature-only + cross-file grep lines must not leak into owner file
    const crossFileGrepTrajectory = scoreEvidenceTrajectory({
        repoRoot: "/repo",
        sessionCwd: "/repo",
        task: KNOWN_TASK,
        tools: [
            {
                index: 1,
                tool: "grep",
                input: { path: "packages/mcp/src/core", pattern: "runExactRegistryFastPath" },
                output: [
                    "packages/mcp/src/core/search-exact-fast-path.ts:227: export async function runExactRegistryFastPath(",
                    "packages/mcp/src/core/other-copy.ts-10- const e = isExactRegistryEligible(input, host);",
                    'packages/mcp/src/core/other-copy.ts-11- if (input.navigationAuthority !== "valid") return;',
                    "packages/mcp/src/core/other-copy.ts-12- const m = findExactRegistryMatch({",
                    "packages/mcp/src/core/other-copy.ts-13- semanticPassesUsed: [], rerankApplied: false",
                ].join("\n"),
            },
        ],
    });
    assert.equal(crossFileGrepTrajectory.sufficient, false);
    assert.deepEqual(
        crossFileGrepTrajectory.deliveredRequirements.map((req) => req.id),
        ["owner_definition"],
    );
});

test("explicit owner spans require both endpoints and comments do not prove calls", () => {
    const ownerFile = "packages/mcp/src/core/owner.ts";
    const callerFile = "packages/mcp/src/core/caller.ts";
    const evidenceSpec = {
        ownerFile,
        ownerSymbol: "target",
        ownerSpan: { startLine: 4, endLine: 7 },
        requiredStatements: [{ id: "body", patterns: ["return 1"] }],
        requiredRelations: [{ relation: "caller", symbol: "caller", file: callerFile }],
    };
    const read = (file, output) => ({
        tool: "read",
        input: { filePath: `/repo/${file}` },
        output,
    });
    const partial = read(ownerFile, "4: function target() {\n5: return 1;");
    const ending = read(ownerFile, "7: }");
    const comment = read(callerFile, "1: function caller() {\n2: /* target() */\n3: }");
    const call = read(callerFile, "1: function caller() {\n2: target();\n3: }");
    const score = (tools) => scoreEvidenceTrajectory({ repoRoot: "/repo", evidenceSpec, tools });
    assert.equal(score([partial, call]).sufficient, false);
    assert.equal(score([partial, ending, comment]).sufficient, false);
    assert.equal(score([partial, ending, call]).firstSufficientEvidenceCall, 3);
});

test("nested source excerpts deliver verified source without fabricating missing declaration spans", () => {
    const file = "src/owner.ts";
    const target = { file, symbolId: "owner", span: {startLine: 4, endLine: 7} };
    const evidenceSpec = {
        ownerFile: file, ownerSymbol: "target", ownerSpan: target.span,
        requiredStatements: [{id: "body", patterns: ["return actualValue;"]}],
        requiredRelations: [],
    };
    const source = {file, symbolId: "owner", span: target.span, returnedSpan: target.span,
        sourceAuthority: "publication_hash_matched", completeSymbolReturned: true, truncated: false,
        content: "function target() {\n    const actualValue = 1;\n    return actualValue;\n}"};
    const search = excerpt => ({
        tool: "satori_search_codebase", input: {path: "/repo"}, status: "completed",
        output: JSON.stringify({status: "ok", codebaseRoot: "/repo", results: [{
            target, displayLabel: "function target()", preview: "function target()", sourceExcerpt: excerpt,
        }]})
    });
    const score = excerpt => scoreEvidenceTrajectory({repoRoot: "/repo", evidenceSpec, tools: [search(excerpt)]});
    assert.equal(score(source).firstSufficientEvidenceCall, 1);
    assert.equal(score({...source, symbolId: "other"}).sufficient, false);
    assert.equal(score({...source, sourceAuthority: "current_source_text"}).sufficient, false);
    assert.equal(score({...source, content: "return actualValue;"}).sufficient, false);
    const partial = {...source, returnedSpan: {startLine: 6, endLine: 6}, content: "    return actualValue;",
        completeSymbolReturned: false, truncated: true};
    assert.equal(score(partial).sufficient, false);
});

test("symbol_context JSON and format='text' with named relationship metadata witness caller and callee edges", () => {
    const textOutput = [
        "# packages/mcp/src/core/search-exact-fast-path.ts:227-660 | function runExactRegistryFastPath()",
        "symbolId: sym_owner",
        "codebaseRoot: /repo",
        "authority: navigation=remote_generation_proven, source=current_at_final_observation/index_snapshot_matched, relationships=remote_generation_proven",
        "",
        "227| export async function runExactRegistryFastPath(input, host) {",
        "228|   if (!isExactRegistryEligible(input, host)) return { kind: 'continue' };",
        "229|   if (input.navigationAuthority !== \"valid\") return { kind: 'continue' };",
        "230|   const match = findExactRegistryMatch(registry, input.query);",
        "231|   return { kind: 'handled', semanticPassesUsed: [], rerankApplied: false };",
        "660| }",
        "",
        "Callers (1/1):",
        "- method executeSearchAttempt() (sym_caller) @ packages/mcp/src/core/search-request-coordinator.ts:1470 [high, relationship_graph, current_source_validated]",
        "",
        "Callees (1/1):",
        "- function findExactRegistryMatch() (sym_callee) in packages/mcp/src/core/search/exact-registry.ts @ packages/mcp/src/core/search-exact-fast-path.ts:230 [high, relationship_graph, current_source_validated]",
    ].join("\n");

    const textTrajectory = scoreEvidenceTrajectory({
        repoRoot: "/repo",
        task: KNOWN_TASK,
        tools: [{
            tool: "satori_read_file",
            input: { path: "/repo/packages/mcp/src/core/search-exact-fast-path.ts", codebaseRoot: "/repo", format: "text" },
            output: textOutput,
        }],
    });
    assert.equal(textTrajectory.sufficient, true);
    assert.equal(textTrajectory.firstSufficientEvidenceCall, 1);

    const jsonOutput = JSON.stringify({
        formatVersion: 2,
        kind: "symbol_context",
        status: "ok",
        symbol: {
            symbolId: "sym_owner",
            symbolLabel: "function runExactRegistryFastPath()",
            file: "packages/mcp/src/core/search-exact-fast-path.ts",
            span: { startLine: 227, endLine: 660 },
        },
        source: {
            excerpts: [{
                startLine: 227,
                endLine: 660,
                content: [
                    "export async function runExactRegistryFastPath(input, host) {",
                    "  if (!isExactRegistryEligible(input, host)) return { kind: 'continue' };",
                    "  if (input.navigationAuthority !== \"valid\") return { kind: 'continue' };",
                    "  const match = findExactRegistryMatch(registry, input.query);",
                    "  return { kind: 'handled', semanticPassesUsed: [], rerankApplied: false };",
                    "}",
                ].join("\n"),
            }],
        },
        relationships: {
            callers: {
                status: "ok",
                items: [{
                    symbolId: "sym_caller",
                    symbolLabel: "method executeSearchAttempt()",
                    file: "packages/mcp/src/core/search-request-coordinator.ts",
                    relationship: "caller",
                    sites: { status: "current_source_validated", items: [{ file: "packages/mcp/src/core/search-request-coordinator.ts", startLine: 1470 }] },
                }],
            },
            callees: {
                status: "ok",
                items: [{
                    symbolId: "sym_callee",
                    symbolLabel: "function findExactRegistryMatch()",
                    file: "packages/mcp/src/core/search/exact-registry.ts",
                    relationship: "callee",
                    sites: { status: "current_source_validated", items: [{ file: "packages/mcp/src/core/search-exact-fast-path.ts", startLine: 230 }] },
                }],
            },
        },
    });
    const jsonTrajectory = scoreEvidenceTrajectory({
        repoRoot: "/repo",
        task: KNOWN_TASK,
        tools: [{
            tool: "satori_read_file",
            input: { path: "/repo/packages/mcp/src/core/search-exact-fast-path.ts", codebaseRoot: "/repo" },
            output: jsonOutput,
        }],
    });
    assert.equal(jsonTrajectory.sufficient, true);
    assert.equal(jsonTrajectory.firstSufficientEvidenceCall, 1);
});
