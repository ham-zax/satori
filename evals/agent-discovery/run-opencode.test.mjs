import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { EventEmitter } from "node:events";
import vm from "node:vm";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
    aggregateSessionData,
    assessMeasurementValidity,
    buildAgentPrompt,
    buildIsolatedOpenCodeConfig,
    buildOpenCodeRunArguments,
    buildRunSchedule,
    extractAgentResult,
    formatArmCompletion,
    formatMarkdownReport,
    getRepositoryIdentity,
    getSatoriRuntimeIdentity,
    gradeRun,
    inspectNamedSymbol,
    loadTaskManifest,
    observationalStats,
    parseArgs,
    prepareTasksForRepo,
    PROTOCOL_VERSION,
    recordMcpToolDefinitions,
    rejectReusedSessions,
    summarizeRuns,
    TASK_MANIFEST_VERSION,
    validateTaskKey,
} from "./run-opencode.mjs";
import {
    createAgentDiscoveryGuard,
    HYBRID_TOOLS,
    NATIVE_TOOLS,
    normalizeToolOutput,
    SATORI_TOOLS,
    SCOPE_PROFILES,
    validateToolCall,
} from "./opencode-guard.mjs";

const knownTask = {
    id: "known-exact-target",
    prompt: "Locate the production definition of targetOwner.",
    satoriQuery: "targetOwner",
    taskFactsTemplate: { exactMatchResolver: "exact bare symbol identifier" },
    expected: {
        ownerFile: "packages/mcp/src/owner.ts",
        ownerSymbol: "targetOwner",
        ownerSpan: { startLine: 1, endLine: 3 },
        requiredRelations: [{
            relation: "caller",
            symbol: "caller",
            file: "packages/mcp/src/caller.ts",
        }, {
            relation: "callee",
            symbol: "resolver",
            file: "packages/mcp/src/resolver.ts",
        }],
        taskFacts: { exactMatchResolver: "resolver" },
    },
};

test("OpenCode runner defaults to automatic all-task paired execution", () => {
    const options = parseArgs([]);

    assert.equal(options.model, "opencode/deepseek-v4-flash-free");
    assert.deepEqual(options.taskIds, []);
    assert.equal(options.repetitions, 3);
    assert.equal(options.mode, "natural");
    assert.equal(options.prepare, "sync");
    assert.equal(options.runClass, "exploratory");
});

test("Phase 0 acceptance baseline enforces the frozen run profile", () => {
    const options = parseArgs(
        ["--acceptance-baseline", "--repo", "/repo"],
        { SATORI_AGENT_DISCOVERY_MODEL: "other/model" },
    );

    assert.equal(options.repoRoot, "/repo");
    assert.equal(options.model, "opencode/deepseek-v4-flash-free");
    assert.deepEqual(options.taskIds, []);
    assert.equal(options.repetitions, 10);
    assert.equal(options.mode, "natural");
    assert.equal(options.prepare, "sync");
    assert.equal(options.runClass, "phase0_acceptance");
});

test("Phase 0 acceptance baseline rejects incomplete or overridden profiles", () => {
    const incompatibleArguments = [
        ["--acceptance-baseline"],
        ["--acceptance-baseline", "--repo", "/repo", "--task", "known-exact-target"],
        ["--acceptance-baseline", "--repo", "/repo", "--repetitions", "9"],
        ["--acceptance-baseline", "--repo", "/repo", "--mode", "coverage"],
        ["--acceptance-baseline", "--repo", "/repo", "--prepare", "status"],
        ["--acceptance-baseline", "--repo", "/repo", "--model", "other/model"],
        ["--acceptance-baseline", "--repo", "/repo", "--tasks-file", "/tmp/tasks.json"],
        ["--acceptance-baseline", "--repo", "/repo", "--variant", "high"],
        ["--acceptance-baseline", "--repo", "/repo", "--timeout-ms", "1"],
        ["--acceptance-baseline", "--repo", "/repo", "--opencode", "/tmp/opencode"],
    ];

    for (const arguments_ of incompatibleArguments) {
        assert.throws(() => parseArgs(arguments_), /--acceptance-baseline requires/);
    }
});

test("Phase 0 acceptance command exposes help without requiring a repository", () => {
    const options = parseArgs(["--acceptance-baseline", "--help"]);

    assert.equal(options.help, true);
    assert.equal(options.runClass, "phase0_acceptance");
});

test("argument parsing accepts pnpm's option separator", () => {
    const options = parseArgs(["--", "--mode", "coverage", "--repetitions", "1"]);

    assert.equal(options.mode, "coverage");
    assert.equal(options.repetitions, 1);
});

test("acceptance measurement validity separates harness integrity from agent correctness", () => {
    const run = (arm, overrides = {}) => ({
        taskId: "task",
        repetition: 1,
        arm,
        grade: { passed: false, failureReasons: ["incorrect_ownerSymbol"] },
        harness: {
            sessionId: `${arm}-session`,
            sourceMeasurement: { status: arm === "satori" ? "measured" : "unavailable" },
        },
        ...overrides,
    });
    const valid = assessMeasurementValidity([run("native"), run("satori")], 2);

    assert.equal(valid.valid, true);
    assert.equal(valid.status, "valid");
    assert.deepEqual(valid.failureReasons, []);

    const invalid = assessMeasurementValidity([
        run("native"),
        run("satori", {
            grade: { passed: false, failureReasons: ["model_mismatch:other/model"] },
            harness: { sessionId: null, sourceMeasurement: { status: "unavailable" } },
        }),
    ], 2);
    assert.equal(invalid.valid, false);
    assert.match(invalid.failureReasons.join("\n"), /missing_session/);
    assert.match(invalid.failureReasons.join("\n"), /source_measurement/);
    assert.match(invalid.failureReasons.join("\n"), /model_mismatch/);
});

test("run schedule alternates arm order in fresh paired repetitions", () => {
    const schedule = buildRunSchedule([{ id: "task" }], 3);

    assert.deepEqual(schedule.map(({ repetition, arm }) => ({ repetition, arm })), [
        { repetition: 1, arm: "native" },
        { repetition: 1, arm: "satori" },
        { repetition: 2, arm: "satori" },
        { repetition: 2, arm: "native" },
        { repetition: 3, arm: "native" },
        { repetition: 3, arm: "satori" },
    ]);
});

test("arm completion output reports outcome and bounded wall time", () => {
    assert.equal(formatArmCompletion({
        taskId: "task",
        repetition: 2,
        arm: "satori",
        passed: false,
        wallTimeMs: 12_345,
    }), "Completed task repetition 2: satori FAIL in 12.3s");
});

test("generated prompts embed all run values and never request harness setup", () => {
    const prompt = buildAgentPrompt({
        repoRoot: "/repo",
        task: knownTask,
        arm: "satori",
        mode: "natural",
    });

    assert.match(prompt, /REPO_ROOT=\/repo/);
    assert.match(prompt, /TASK_ID=known-exact-target/);
    assert.match(prompt, /ARM=satori/);
    assert.match(prompt, /Do not ask the user or harness any questions/);
    assert.match(prompt, /targetOwner/);
    assert.match(prompt, /exact bare symbol identifier/);
    assert.match(prompt, /exact bare identifiers/);
    assert.match(prompt, /exact bare identifier or null; no dots, spaces, or prefixes/);
    assert.doesNotMatch(prompt, /NATIVE_TOOL_PROFILE=/);
});

test("Satori prompts require the canonical index root and path filters", () => {
    const satori = buildAgentPrompt({
        repoRoot: "/repo",
        task: knownTask,
        arm: "satori",
        mode: "natural",
    });

    assert.match(satori, /canonical index root REPO_ROOT \(\/repo\)/i);
    assert.match(satori, /Never pass a subdirectory path/);
    assert.match(satori, /satori_read_file takes a production file path/);
    assert.match(satori, /path:packages\/mcp\/src\/core/);
    assert.match(satori, /"path":"\/repo"/);

    const coverage = buildAgentPrompt({
        repoRoot: "/repo",
        task: knownTask,
        arm: "satori",
        mode: "coverage",
    });
    assert.match(coverage, /canonical index root REPO_ROOT \(\/repo\)/i);
    assert.match(coverage, /Tool-coverage mode requires/);

    const native = buildAgentPrompt({
        repoRoot: "/repo",
        task: knownTask,
        arm: "native",
        mode: "natural",
    });
    assert.doesNotMatch(native, /canonical index root/i);
    assert.match(native, /Use only grep, glob, and read/);
    assert.match(native, /positive limit no greater than 200 lines/);
    assert.match(
        native,
        /Every grep\/glob path and read file must be inside an allowed production source root/,
    );
});

test("OpenCode command creates a new session instead of continuing another arm", () => {
    const args = buildOpenCodeRunArguments({
        model: "opencode/model",
        agent: "satori-eval-native",
        title: "unique-title",
        repoRoot: "/repo",
        serverUrl: "http://127.0.0.1:1234",
        prompt: "task",
    });

    assert.deepEqual(args.slice(0, 3), ["run", "--attach", "http://127.0.0.1:1234"]);
    assert.ok(args.includes("--format"));
    assert.ok(args.includes("--agent"));
    assert.ok(args.includes("--title"));
    assert.ok(!args.includes("--session"));
    assert.ok(!args.includes("--continue"));
    assert.ok(!args.includes("--fork"));
});

test("isolated OpenCode config binds Satori to the measured worktree runtime", () => {
    const config = buildIsolatedOpenCodeConfig({
        mcp: {
            satori: {
                type: "local",
                command: ["node", "/other/checkout/packages/mcp/dist/index.js"],
                environment: { SATORI_STATE_ROOT: "/state" },
            },
        },
    }, "opencode/model", "/measured/repo");

    assert.deepEqual(config.mcp.satori.command, [
        process.execPath,
        "/measured/repo/packages/mcp/dist/index.js",
    ]);
    assert.deepEqual(config.mcp.satori.environment, { SATORI_STATE_ROOT: "/state" });
    assert.equal(config.agent["satori-eval-native"].steps, 26);
    assert.equal(config.agent["satori-eval-satori"].steps, 26);
});

test("Satori runtime identity covers deterministic Core and MCP build outputs", () => {
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "satori-agent-runtime-"));
    const coreDist = path.join(repoRoot, "packages/core/dist");
    const mcpDist = path.join(repoRoot, "packages/mcp/dist");
    fs.mkdirSync(path.join(coreDist, "nested"), { recursive: true });
    fs.mkdirSync(mcpDist, { recursive: true });
    fs.writeFileSync(path.join(coreDist, "index.js"), "export * from './nested/helper.js';\n");
    fs.writeFileSync(path.join(coreDist, "nested/helper.js"), "export const value = 1;\n");
    fs.writeFileSync(path.join(mcpDist, "index.js"), "import '@satori-code/core';\n");

    try {
        const initial = getSatoriRuntimeIdentity(repoRoot);
        const repeated = getSatoriRuntimeIdentity(repoRoot);
        assert.deepEqual(repeated, initial);
        assert.equal(initial.nodeVersion, process.version);
        assert.deepEqual(initial.roots.map(({ relativeRoot, fileCount }) => ({
            relativeRoot,
            fileCount,
        })), [
            { relativeRoot: "packages/core/dist", fileCount: 2 },
            { relativeRoot: "packages/mcp/dist", fileCount: 1 },
        ]);

        fs.writeFileSync(path.join(coreDist, "nested/helper.js"), "export const value = 2;\n");
        assert.notEqual(getSatoriRuntimeIdentity(repoRoot).sha256, initial.sha256);
    } finally {
        fs.rmSync(repoRoot, { recursive: true, force: true });
    }
});

test("task-key validation aborts when a versioned source span is stale", () => {
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "satori-agent-task-"));
    fs.mkdirSync(path.join(repoRoot, "packages/mcp/src"), { recursive: true });
    fs.writeFileSync(
        path.join(repoRoot, "packages/mcp/src/owner.ts"),
        "export function targetOwner() {\n  return resolver();\n}\n",
    );
    fs.writeFileSync(
        path.join(repoRoot, "packages/mcp/src/caller.ts"),
        "export function caller() { return targetOwner(); }\n",
    );
    fs.writeFileSync(
        path.join(repoRoot, "packages/mcp/src/resolver.ts"),
        "export function resolver() { return true; }\n",
    );

    const inspected = inspectNamedSymbol(
        repoRoot,
        "packages/mcp/src/owner.ts",
        "targetOwner",
    );
    assert.deepEqual(inspected.span, { startLine: 1, endLine: 3 });
    assert.doesNotThrow(() => validateTaskKey(repoRoot, knownTask));
    assert.throws(
        () => validateTaskKey(repoRoot, {
            ...knownTask,
            expected: {
                ...knownTask.expected,
                ownerSpan: { startLine: 1, endLine: 2 },
            },
        }),
        /Stale task key/,
    );
    assert.throws(
        () => validateTaskKey(repoRoot, {
            ...knownTask,
            expected: {
                ...knownTask.expected,
                requiredRelations: knownTask.expected.requiredRelations.map((relation) => (
                    relation.symbol === "resolver"
                        ? { ...relation, file: "packages/mcp/src/caller.ts" }
                        : relation
                )),
            },
        }),
        /Expected symbol resolver was not found in packages\/mcp\/src\/caller\.ts/,
    );
});

test("versioned task keys match the current production source", () => {
    const repoRoot = path.resolve(import.meta.dirname, "../..");
    const manifests = [
        loadTaskManifest(),
        loadTaskManifest(path.join(import.meta.dirname, "evaluator-tasks-exploratory.json")),
    ];

    for (const manifest of manifests) {
        for (const task of manifest.tasks) {
            assert.doesNotThrow(() => validateTaskKey(repoRoot, task, { deriveOwnerSpan: true }));
        }
    }
});

test("non-frozen task preparation derives AST owner spans without mutating frozen keys", () => {
    const repoRoot = path.resolve(import.meta.dirname, "../..");
    const manifest = loadTaskManifest();
    const knownExact = manifest.tasks.find((task) => task.id === "known-exact-target");
    const frozenSpan = { ...knownExact.expected.ownerSpan };
    const expectedAstSpan = inspectNamedSymbol(
        repoRoot,
        knownExact.expected.ownerFile,
        knownExact.expected.ownerSymbol,
    ).span;

    const derived = validateTaskKey(repoRoot, knownExact, { deriveOwnerSpan: true });
    assert.deepEqual(derived.ownerSpan, expectedAstSpan);
    assert.deepEqual(knownExact.expected.ownerSpan, frozenSpan);

    const [prepared] = prepareTasksForRepo(repoRoot, [knownExact], { deriveOwnerSpan: true });
    assert.deepEqual(prepared.ownerSpan, expectedAstSpan);
    assert.deepEqual(knownExact.expected.ownerSpan, expectedAstSpan);

    const staleCopy = structuredClone(knownExact);
    staleCopy.expected.ownerSpan = { startLine: 1, endLine: 2 };
    assert.throws(
        () => prepareTasksForRepo(repoRoot, [staleCopy], { deriveOwnerSpan: false }),
        /Stale task key/,
    );
});

test("unknown-target prompt explicitly requests every graded relationship", () => {
    const manifest = loadTaskManifest();
    const task = manifest.tasks.find((candidate) => candidate.id === "unknown-freshness-reuse");

    assert.match(task.prompt, /production caller/i);
    assert.match(task.prompt, /blocked-readiness helper/i);
    assert.match(task.prompt, /second-readiness-proof/i);
});

test("v4 task manifest makes the callback reference site explicit", () => {
    const manifest = loadTaskManifest();
    const task = manifest.tasks.find((candidate) => candidate.id === "unknown-freshness-reuse");

    assert.equal(manifest.version, TASK_MANIFEST_VERSION);
    assert.equal(manifest.protocolVersion, PROTOCOL_VERSION);
    assert.equal(PROTOCOL_VERSION, "satori-agent-discovery-v4");
    assert.match(task.prompt, /reference site in the owner file/i);
    assert.match(task.prompt, /not the callback's implementation definition/i);
    assert.match(task.prompt, /assess freshness modes other than skipped_requires_reindex/i);
    assert.match(task.prompt, /Describe that exception separately in behavioralConclusion/);
    assert.doesNotMatch(task.prompt, /callback referenced by the owner code/i);
});

test("both arms receive the same v4 task text", () => {
    const task = loadTaskManifest().tasks.find(
        (candidate) => candidate.id === "unknown-freshness-reuse",
    );
    const native = buildAgentPrompt({
        repoRoot: "/repo",
        task,
        arm: "native",
        mode: "natural",
    });
    const satori = buildAgentPrompt({
        repoRoot: "/repo",
        task,
        arm: "satori",
        mode: "natural",
    });

    assert.ok(native.includes(task.prompt));
    assert.ok(satori.includes(task.prompt));
    assert.match(native, /reference site in the owner file/i);
    assert.match(satori, /reference site in the owner file/i);
});

test("task manifest rejects the archived v3 protocol and version", () => {
    const manifest = JSON.parse(
        fs.readFileSync(new URL("./evaluator-tasks.json", import.meta.url), "utf8"),
    );
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "satori-agent-manifest-"));
    const file = path.join(directory, "tasks.json");
    try {
        fs.writeFileSync(file, JSON.stringify({
            ...manifest,
            protocolVersion: "satori-agent-discovery-v3",
        }));
        assert.throws(
            () => loadTaskManifest(file),
            /version 4 and satori-agent-discovery-v4/,
        );
        fs.writeFileSync(file, JSON.stringify({ ...manifest, version: 2 }));
        assert.throws(
            () => loadTaskManifest(file),
            /version 4 and satori-agent-discovery-v4/,
        );
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
});

test("repository identity binds revision, tree, staged diff, and unstaged diff", async () => {
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "satori-agent-identity-"));
    const git = (...args) => execFileSync("git", args, {
        cwd: repoRoot,
        encoding: "utf8",
        env: {
            ...process.env,
            GIT_AUTHOR_NAME: "Satori Test",
            GIT_AUTHOR_EMAIL: "satori@example.invalid",
            GIT_COMMITTER_NAME: "Satori Test",
            GIT_COMMITTER_EMAIL: "satori@example.invalid",
        },
    });
    git("init", "--quiet");
    fs.writeFileSync(path.join(repoRoot, "source.ts"), "export const value = 1;\n");
    git("add", "source.ts");
    git("commit", "--quiet", "-m", "fixture");

    const clean = await getRepositoryIdentity(repoRoot);
    assert.match(clean.gitRevision, /^[a-f0-9]{40}$/);
    assert.match(clean.gitTree, /^[a-f0-9]{40}$/);
    assert.equal(clean.gitDiffSha256, clean.gitCachedDiffSha256);

    fs.writeFileSync(path.join(repoRoot, "source.ts"), "export const value = 2;\n");
    const unstaged = await getRepositoryIdentity(repoRoot);
    assert.notEqual(unstaged.gitDiffSha256, clean.gitDiffSha256);
    assert.equal(unstaged.gitCachedDiffSha256, clean.gitCachedDiffSha256);

    git("add", "source.ts");
    const staged = await getRepositoryIdentity(repoRoot);
    assert.equal(staged.gitDiffSha256, clean.gitDiffSha256);
    assert.notEqual(staged.gitCachedDiffSha256, clean.gitCachedDiffSha256);
});

test("duplicate OpenCode sessions invalidate both measured arms", () => {
    const run = (runId) => ({
        runId,
        harness: { sessionId: "reused-session" },
        grade: { passed: true, failureReasons: [] },
    });
    const runs = [run("native"), run("satori")];

    rejectReusedSessions(runs);

    for (const measuredRun of runs) {
        assert.equal(measuredRun.grade.passed, false);
        assert.deepEqual(measuredRun.grade.failureReasons, [
            "session_reused:reused-session",
        ]);
    }
});

test("guard rejects forbidden tools and native reads without an explicit bound", () => {
    const repoRoot = "/repo";
    assert.throws(
        () => validateToolCall("bash", { command: "rg target" }, repoRoot),
        /forbidden_tool/,
    );
    assert.throws(
        () => validateToolCall("read", {
            filePath: "/repo/packages/mcp/src/owner.ts",
        }, repoRoot),
        /read_limit_required/,
    );
    assert.doesNotThrow(() => validateToolCall("read", {
        filePath: "/repo/packages/mcp/src/owner.ts",
        offset: 1,
        limit: 200,
    }, repoRoot));
});

test("guard uses a 24-call runaway ceiling while OpenCode has 26 model steps", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "satori-agent-budget-"));
    const hooks = createAgentDiscoveryGuard({
        SATORI_AGENT_DISCOVERY_RUN_ID: "suite",
        SATORI_AGENT_DISCOVERY_REPO_ROOT: "/repo",
        SATORI_AGENT_DISCOVERY_ARM: "native",
        SATORI_AGENT_DISCOVERY_TOOL_LEDGER: path.join(directory, "ledger.jsonl"),
        SATORI_AGENT_DISCOVERY_TOOL_DEFINITIONS: path.join(directory, "definitions.jsonl"),
    });
    const output = {
        args: {
            path: "/repo/packages/mcp/src",
            pattern: "target",
        },
    };

    for (let index = 1; index <= 24; index += 1) {
        await assert.doesNotReject(() => hooks["tool.execute.before"]({
            tool: "grep",
            sessionID: "session",
            callID: `call-${index}`,
        }, output));
    }
    await assert.rejects(() => hooks["tool.execute.before"]({
        tool: "grep",
        sessionID: "session",
        callID: "call-25",
    }, output), /agent_discovery_tool_budget_exhausted/);
});

test("guard strips test evidence and caps model-visible tool output at 32768 bytes", () => {
    const normalized = normalizeToolOutput(
        `packages/mcp/src/owner.test.ts:1 ignored\n${"x".repeat(40_000)}`,
        "grep",
    );

    assert.equal(normalized.truncated, true);
    assert.ok(Buffer.byteLength(normalized.output, "utf8") <= 32_768);
    assert.doesNotMatch(normalized.output, /owner\.test\.ts/);
    assert.match(normalized.output, /TRUNCATED AT 32768 UTF-8 BYTES/);
});

test("guard records actual tool definitions and raw versus visible bytes", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "satori-agent-guard-"));
    const ledger = path.join(directory, "ledger.jsonl");
    const definitions = path.join(directory, "definitions.jsonl");
    const hooks = createAgentDiscoveryGuard({
        SATORI_AGENT_DISCOVERY_RUN_ID: "suite",
        SATORI_AGENT_DISCOVERY_REPO_ROOT: "/repo",
        SATORI_AGENT_DISCOVERY_ARM: "native",
        SATORI_AGENT_DISCOVERY_TOOL_LEDGER: ledger,
        SATORI_AGENT_DISCOVERY_TOOL_DEFINITIONS: definitions,
    });
    await hooks["tool.definition"](
        { toolID: "read" },
        { description: "Read a file", parameters: { type: "object" } },
    );
    const input = {
        filePath: "/repo/packages/mcp/src/owner.ts",
        offset: 1,
        limit: 20,
    };
    await hooks["tool.execute.before"](
        { tool: "read", sessionID: "session", callID: "call" },
        { args: input },
    );
    const output = { output: "owner source", metadata: {} };
    await hooks["tool.execute.after"](
        { tool: "read", sessionID: "session", callID: "call", args: input },
        output,
    );

    const definitionRecord = JSON.parse(fs.readFileSync(definitions, "utf8").trim());
    const ledgerRecords = fs.readFileSync(ledger, "utf8").trim().split("\n").map(JSON.parse);
    assert.equal(definitionRecord.tool, "read");
    assert.equal(ledgerRecords.at(-1).rawBytes, 12);
    assert.equal(ledgerRecords.at(-1).visibleBytes, 12);
});

test("runner records authoritative Satori schemas from MCP tools/list", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "satori-agent-mcp-schema-"));
    const definitions = path.join(directory, "definitions.jsonl");
    recordMcpToolDefinitions(definitions, "suite", [{
        name: "search_codebase",
        description: "Search source",
        inputSchema: {
            type: "object",
            properties: { query: { type: "string" } },
            required: ["query"],
        },
    }]);

    const record = JSON.parse(fs.readFileSync(definitions, "utf8").trim());
    assert.equal(record.tool, "satori_search_codebase");
    assert.equal(record.parameters.format, "mcp-input-schema");
    assert.deepEqual(record.parameters.value.required, ["query"]);
});

test("guard leaves MCP output untouched when OpenCode does not expose its body", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "satori-agent-mcp-guard-"));
    const ledger = path.join(directory, "ledger.jsonl");
    const hooks = createAgentDiscoveryGuard({
        SATORI_AGENT_DISCOVERY_RUN_ID: "suite",
        SATORI_AGENT_DISCOVERY_REPO_ROOT: "/repo",
        SATORI_AGENT_DISCOVERY_ARM: "satori",
        SATORI_AGENT_DISCOVERY_TOOL_LEDGER: ledger,
        SATORI_AGENT_DISCOVERY_TOOL_DEFINITIONS: path.join(directory, "definitions.jsonl"),
    });
    const input = {
        path: "/repo",
        query: "target",
        scope: "runtime",
        resultMode: "grouped",
        groupBy: "symbol",
        rankingMode: "default",
        limit: 5,
    };
    await hooks["tool.execute.before"](
        { tool: "satori_search_codebase", sessionID: "session", callID: "call" },
        { args: input },
    );
    const output = { output: undefined, metadata: {} };
    await hooks["tool.execute.after"](
        { tool: "satori_search_codebase", sessionID: "session", callID: "call", args: input },
        output,
    );

    const record = fs.readFileSync(ledger, "utf8").trim().split("\n").map(JSON.parse).at(-1);
    assert.equal(output.output, undefined);
    assert.equal(record.outputUnavailableInHook, true);
    assert.equal(record.rawBytes, null);
});

function syntheticPersistedSession() {
    return {
        session: { id: "session" },
        messages: [{
            id: "assistant-1",
            time_created: 1_000,
            time_updated: 1_100,
            data: {
                role: "assistant",
                providerID: "opencode",
                modelID: "model",
                variant: "max",
                finish: "tool-calls",
                time: { created: 1_000, completed: 1_100 },
                tokens: { input: 100, output: 10, reasoning: 5, cache: { read: 20 } },
            },
        }, {
            id: "assistant-2",
            time_created: 1_200,
            time_updated: 1_300,
            data: {
                role: "assistant",
                providerID: "opencode",
                modelID: "model",
                variant: "max",
                finish: "stop",
                time: { created: 1_200, completed: 1_300 },
                tokens: { input: 150, output: 20, reasoning: 6, cache: { read: 30 } },
            },
        }],
        parts: [{
            id: "tool-1",
            message_id: "assistant-1",
            time_created: 1_090,
            time_updated: 1_150,
            data: {
                type: "tool",
                tool: "read",
                callID: "call-1",
                state: {
                    status: "completed",
                    input: { filePath: "/repo/packages/mcp/src/owner.ts", offset: 1, limit: 20 },
                    output: "packages/mcp/src/owner.ts targetOwner resolver",
                    time: { start: 1_090, end: 1_150 },
                },
            },
        }, {
            id: "final-text",
            message_id: "assistant-2",
            time_created: 1_250,
            time_updated: 1_290,
            data: { type: "text", text: "{\"status\":\"success\"}" },
        }],
    };
}

test("session aggregation uses provider and tool events for authoritative measurements", () => {
    const aggregated = aggregateSessionData({
        persisted: syntheticPersistedSession(),
        expected: {
            ownerFile: "packages/mcp/src/owner.ts",
            ownerSymbol: "targetOwner",
            requiredRelations: [{
                relation: "callee",
                symbol: "resolver",
                file: "packages/mcp/src/owner.ts",
            }],
        },
        toolLedger: [],
        dispatchStartedAtMs: 900,
        responseReceivedAtMs: 1_400,
    });

    assert.equal(aggregated.measurements.taskWallTimeMs, 500);
    assert.equal(aggregated.measurements.modelApiLatencyMs, 200);
    assert.equal(aggregated.measurements.toolLatencyMs, 60);
    assert.equal(aggregated.measurements.apiInputTokens, 250);
    assert.equal(aggregated.measurements.apiOutputTokens, 30);
    assert.equal(aggregated.measurements.reasoningTokens, 11);
    assert.equal(aggregated.measurements.cachedInputTokens, 50);
    assert.equal(aggregated.measurements.toolCalls, 1);
    assert.equal(aggregated.measurements.stepsToVerifiedAnswer, 1);
    assert.equal(aggregated.measurements.investigationTailToolCalls, 0);
    assert.equal(aggregated.events.length, 3);
});

test("session aggregation separates retrieval, evidence completion, and investigation tail", () => {
    const persisted = syntheticPersistedSession();
    persisted.parts = [
        {
            id: "tool-target",
            message_id: "assistant-1",
            time_created: 1_010,
            time_updated: 1_020,
            data: {
                type: "tool",
                tool: "grep",
                callID: "call-target",
                state: {
                    status: "completed",
                    input: { path: "/repo/packages/mcp/src", pattern: "targetOwner" },
                    output: "packages/mcp/src/owner.ts targetOwner",
                    time: { start: 1_010, end: 1_020 },
                },
            },
        },
        {
            id: "tool-source",
            message_id: "assistant-1",
            time_created: 1_030,
            time_updated: 1_040,
            data: {
                type: "tool",
                tool: "read",
                callID: "call-source",
                state: {
                    status: "completed",
                    input: { filePath: "/repo/packages/mcp/src/owner.ts" },
                    output: "targetOwner implementation",
                    time: { start: 1_030, end: 1_040 },
                },
            },
        },
        {
            id: "tool-relation",
            message_id: "assistant-1",
            time_created: 1_050,
            time_updated: 1_060,
            data: {
                type: "tool",
                tool: "grep",
                callID: "call-relation",
                state: {
                    status: "completed",
                    input: { path: "/repo/packages/mcp/src", pattern: "resolver" },
                    output: "packages/mcp/src/resolver.ts resolver",
                    time: { start: 1_050, end: 1_060 },
                },
            },
        },
        {
            id: "tool-tail",
            message_id: "assistant-1",
            time_created: 1_070,
            time_updated: 1_080,
            data: {
                type: "tool",
                tool: "grep",
                callID: "call-tail",
                state: {
                    status: "completed",
                    input: { path: "/repo/packages/mcp/src", pattern: "unneeded" },
                    output: "unneeded follow-up",
                    time: { start: 1_070, end: 1_080 },
                },
            },
        },
        persisted.parts.at(-1),
    ];

    const expected = {
        ownerFile: "packages/mcp/src/owner.ts",
        ownerSymbol: "targetOwner",
        requiredRelations: [{
            relation: "callee",
            symbol: "resolver",
            file: "packages/mcp/src/resolver.ts",
        }],
    };
    const aggregated = aggregateSessionData({
        persisted,
        expected,
        toolLedger: [],
        dispatchStartedAtMs: 1_000,
        responseReceivedAtMs: 1_300,
    });

    assert.equal(aggregated.measurements.stepsToFirstCorrectTarget, 1);
    assert.equal(aggregated.measurements.stepsToFirstOwnerSource, 2);
    assert.equal(aggregated.measurements.stepsToVerifiedAnswer, 3);
    assert.equal(aggregated.measurements.investigationTailToolCalls, 1);

    const incomplete = aggregateSessionData({
        persisted,
        expected: {
            ...expected,
            requiredRelations: [{
                relation: "caller",
                symbol: "missingCaller",
                file: "packages/mcp/src/missing.ts",
            }],
        },
        toolLedger: [],
        dispatchStartedAtMs: 1_000,
        responseReceivedAtMs: 1_300,
    });
    assert.equal(incomplete.measurements.stepsToVerifiedAnswer, null);
    assert.equal(incomplete.measurements.investigationTailToolCalls, null);
});

test("grading checks hidden facts and relationships while allowing parallel tool calls", () => {
    const agentResult = {
        status: "success",
        answer: {
            ownerFile: knownTask.expected.ownerFile,
            ownerSymbol: knownTask.expected.ownerSymbol,
            ownerSpan: knownTask.expected.ownerSpan,
            relatedSymbols: knownTask.expected.requiredRelations,
            taskFacts: knownTask.expected.taskFacts,
            behavioralConclusion: "Owner behavior.",
        },
    };
    const tools = [{
        tool: "grep",
        messageId: "m1",
        input: { path: "/repo/packages/mcp/src", pattern: "targetOwner" },
        output: "packages/mcp/src/owner.ts:1 targetOwner\npackages/mcp/src/caller.ts:1 caller",
    }, {
        tool: "read",
        messageId: "m1",
        input: { filePath: "/repo/packages/mcp/src/owner.ts", offset: 1, limit: 20 },
        output: "targetOwner resolver",
    }];

    const grade = gradeRun({
        agentResult,
        task: knownTask,
        arm: "native",
        mode: "natural",
        repoRoot: "/repo",
        tools,
    });
    assert.equal(grade.passed, true);
    assert.deepEqual(grade.failureReasons, []);
});

test("grading accepts qualified identifiers but rejects prose symbol labels", () => {
    const resultWithCaller = (symbol) => ({
        status: "success",
        answer: {
            ownerFile: knownTask.expected.ownerFile,
            ownerSymbol: "SearchOwner.targetOwner",
            ownerSpan: knownTask.expected.ownerSpan,
            relatedSymbols: knownTask.expected.requiredRelations.map((relation) => (
                relation.relation === "caller" ? { ...relation, symbol } : relation
            )),
            taskFacts: knownTask.expected.taskFacts,
            behavioralConclusion: "Owner behavior.",
        },
    });
    const tools = [{
        tool: "grep",
        messageId: "m1",
        input: { path: "/repo/packages/mcp/src", pattern: "targetOwner" },
        output: "packages/mcp/src/owner.ts targetOwner packages/mcp/src/caller.ts caller",
    }];

    assert.equal(gradeRun({
        agentResult: resultWithCaller("ToolHandlers.caller"),
        task: knownTask,
        arm: "native",
        mode: "natural",
        repoRoot: "/repo",
        tools,
    }).passed, true);
    assert.match(gradeRun({
        agentResult: resultWithCaller("method caller"),
        task: knownTask,
        arm: "native",
        mode: "natural",
        repoRoot: "/repo",
        tools,
    }).failureReasons.join(","), /missing_relation:caller:caller/);
});

test("reporting separates retrieval, evidence route, and final agent cost", () => {
    const run = (arm, passed, wall, milestones = {}) => ({
        taskId: "task",
        arm,
        grade: { passed },
        measurements: {
            taskWallTimeMs: wall,
            timeToFirstCorrectTargetMs: milestones.targetMs === undefined
                ? wall / 2
                : milestones.targetMs,
            timeToFirstOwnerSourceMs: milestones.sourceMs === undefined
                ? wall / 2 + 10
                : milestones.sourceMs,
            toolLatencyMs: wall / 2,
            apiInputTokens: wall,
            apiOutputTokens: 10,
            reasoningTokens: 1,
            cachedInputTokens: 2,
            visibleToolResultBytes: 100,
            toolCalls: arm === "native" ? 4 : 3,
            modelTurns: arm === "native" ? 5 : 4,
            stepsToFirstCorrectTarget: milestones.targetStep === undefined
                ? 1
                : milestones.targetStep,
            stepsToFirstOwnerSource: milestones.sourceStep === undefined
                ? 2
                : milestones.sourceStep,
            stepsToVerifiedAnswer: milestones.verifiedStep === undefined
                ? (arm === "native" ? 4 : 3)
                : milestones.verifiedStep,
            investigationTailToolCalls: milestones.tail === undefined
                ? 0
                : milestones.tail,
        },
    });
    const runs = [
        run("native", true, 100),
        run("native", false, 1, {
            targetMs: 1,
            sourceMs: 2,
            targetStep: 1,
            sourceStep: 2,
            verifiedStep: null,
            tail: null,
        }),
        run("native", true, 300),
        run("satori", true, 80),
        run("satori", true, 120),
    ];
    const summary = summarizeRuns(runs);
    const metadata = {
        suiteId: "suite",
        gitRevision: "abc",
        protocolVersion: "satori-agent-discovery-v4",
        openCodeVersion: "1.17.20",
        model: "opencode/model",
        runClass: "exploratory",
        mode: "natural",
        repetitions: 2,
        measurementValidity: {
            status: "valid",
            valid: true,
            expectedRunCount: 5,
            observedRunCount: 5,
            failureReasons: [],
        },
    };
    const report = formatMarkdownReport(summary, metadata);

    assert.deepEqual(observationalStats(runs.filter((run) => run.grade.passed), "taskWallTimeMs"), {
        samples: 4,
        median: 120,
        min: 80,
        max: 300,
    });
    assert.equal(summary.task.native.metrics.taskWallTimeMs.median, 300);
    assert.equal(summary.task.native.allMetrics.taskWallTimeMs.median, 100);
    assert.equal(summary.task.native.allMetrics.stepsToFirstCorrectTarget.samples, 3);
    assert.equal(summary.task.native.allMetrics.stepsToVerifiedAnswer.samples, 2);
    assert.match(report, /## 1\. Retrieval quality - all attempts/);
    assert.match(report, /## 2\. Evidence route - all attempts/);
    assert.match(report, /## 3\. Full autonomous-agent cost - correct runs only/);
    assert.match(report, /Final session totals include any investigation tail/);
    assert.match(report, /3\/3/);
    assert.match(report, /2\/3/);
    assert.match(report, /300 \[100-300\]/);
    assert.match(report, /Raw cost of all attempts/);
    assert.match(report, /100 \[1-300\]/);
    assert.match(report, /Raw Satori minus native median/);
    assert.match(report, /- Suite: `suite`/);
    assert.match(report, /- Revision: `abc`/);
    assert.match(report, /- Protocol: `satori-agent-discovery-v4`/);
    assert.match(report, /- Measurement validity: `valid` \(5\/5 runs\)/);
    assert.match(report, /First target ms/);
    assert.match(report, /First source ms/);
    assert.match(report, /Total wall ms/);

    const retrieval = report.slice(0, report.indexOf("## 2."));
    const cost = report.slice(report.indexOf("## 3."), report.indexOf("## Raw cost"));
    assert.doesNotMatch(retrieval, /Total wall ms/);
    assert.match(cost, /Total wall ms/);
});

test("reporting prints measurement validity failures without hiding them", () => {
    const run = (arm, passed) => ({
        taskId: "task",
        arm,
        grade: { passed },
        measurements: {
            taskWallTimeMs: 1,
            timeToFirstCorrectTargetMs: 1,
            timeToFirstOwnerSourceMs: 1,
            toolLatencyMs: 1,
            apiInputTokens: 1,
            apiOutputTokens: 1,
            reasoningTokens: 1,
            cachedInputTokens: 1,
            visibleToolResultBytes: 1,
            toolCalls: 1,
            modelTurns: 1,
            stepsToFirstCorrectTarget: 1,
            stepsToFirstOwnerSource: 1,
            stepsToVerifiedAnswer: 1,
            investigationTailToolCalls: 0,
        },
    });
    const report = formatMarkdownReport(summarizeRuns([run("native", true)]), {
        suiteId: "suite",
        gitRevision: "abc",
        protocolVersion: "satori-agent-discovery-v4",
        openCodeVersion: "1.17.20",
        model: "opencode/model",
        runClass: "exploratory",
        mode: "natural",
        repetitions: 1,
        measurementValidity: {
            status: "invalid",
            valid: false,
            expectedRunCount: 2,
            observedRunCount: 1,
            failureReasons: ["run_count:1/2", "missing_session:task:1:satori"],
        },
    });

    assert.match(report, /- Measurement validity: `invalid` \(1\/2 runs\)/);
    assert.match(report, /run_count:1\/2/);
    assert.match(report, /missing_session:task:1:satori/);
});

test("agent result parser accepts compact JSON without a model-authored ledger", () => {
    assert.deepEqual(extractAgentResult("```json\n{\"status\":\"success\",\"answer\":{}}\n```"), {
        status: "success",
        answer: {},
    });
});

test("agent result parser prefers fenced result JSON over earlier brace fragments", () => {
    const response = [
        'Observed ownerSpan: {"startLine":176,"endLine":542}',
        "```json",
        '{"status":"success","answer":{"ownerSymbol":"targetOwner"}}',
        "```",
    ].join("\n");

    assert.deepEqual(extractAgentResult(response), {
        status: "success",
        answer: { ownerSymbol: "targetOwner" },
    });
});

test("agent result parser finds a result object after an unmatched prose brace", () => {
    const response = [
        "Unfinished note: { owner span follows",
        '{"status":"success","answer":{}}',
    ].join("\n");

    assert.deepEqual(extractAgentResult(response), {
        status: "success",
        answer: {},
    });
});

// Isolate only the production lifecycle functions. No sockets or processes run.
function serverLifecycleFixture({ startupError, setupFailure, synchronousClose = true } = {}) {
    const source = fs.readFileSync(new URL("./run-opencode.mjs", import.meta.url), "utf8");
    const start = source.indexOf("async function startOpenCodeServer(");
    const end = source.indexOf("\nfunction mcpCommand(", start);
    assert.ok(start >= 0 && end > start);
    const child = new EventEmitter();
    child.exitCode = null;
    child.signalCode = null;
    const signals = [];
    const closeChild = () => {
        child.signalCode = signals.at(-1);
        child.emit("close");
    };
    child.kill = signal => {
        signals.push(signal);
        if (synchronousClose) closeChild();
        return true;
    };
    child.stdout = { pipe() { if (setupFailure === "pipe") throw startupError; } };
    child.stderr = { pipe() {} };
    const logStream = new EventEmitter();
    logStream.closed = false;
    logStream.writableEnded = false;
    logStream.end = () => {
        logStream.writableEnded = true;
        queueMicrotask(() => {
            logStream.closed = true;
            logStream.emit("close");
        });
    };
    const timers = new Map();
    let nextTimer = 0;
    const context = vm.createContext({
        reservePort: async () => 1234,
        spawn: () => child,
        fs: { createWriteStream() {
            if (setupFailure === "stream") throw startupError;
            return logStream;
        } },
        waitForServer: async () => { if (startupError) throw startupError; },
        setTimeout(callback, delay) {
            assert.equal(delay, 5_000);
            timers.set(++nextTimer, callback);
            return nextTimer;
        },
        clearTimeout: timer => timers.delete(timer),
    });
    vm.runInContext(source.slice(start, end), context);
    return {
        child, logStream, signals, timers, closeChild,
        start: () => context.startOpenCodeServer("opencode", "/repo", {}, "/log"),
        stop: server => context.stopOpenCodeServer(server),
    };
}

test("server readiness rejection closes its child and log before rethrowing the original error", async () => {
    const startupError = new Error("readiness failed");
    const f = serverLifecycleFixture({ startupError });
    await assert.rejects(f.start(), error => error === startupError);
    assert.deepEqual(f.signals, ["SIGTERM"]);
    assert.equal(f.child.signalCode, "SIGTERM");
    assert.equal(f.logStream.writableEnded, true);
    assert.equal(f.logStream.closed, true);
    assert.equal(f.timers.size, 0);
});

for (const setupFailure of ["stream", "pipe"]) {
    test(`server ${setupFailure} setup rejection closes every created resource`, async () => {
        const startupError = new Error("setup failed");
        const f = serverLifecycleFixture({ startupError, setupFailure });
        await assert.rejects(f.start(), error => error === startupError);
        assert.equal(f.child.signalCode, "SIGTERM");
        assert.equal(f.logStream.closed, setupFailure !== "stream");
        assert.equal(f.logStream.writableEnded, setupFailure !== "stream");
        assert.equal(f.timers.size, 0);
    });
}

test("successful readiness transfers live resources to the caller for shutdown", async () => {
    const f = serverLifecycleFixture();
    const server = await f.start();
    assert.equal(server.child, f.child);
    assert.equal(server.logStream, f.logStream);
    assert.equal(server.url, "http://127.0.0.1:1234");
    assert.deepEqual(f.signals, []);
    assert.equal(f.logStream.writableEnded, false);
    await f.stop(server);
    assert.equal(f.child.signalCode, "SIGTERM");
    assert.equal(f.logStream.closed, true);
    assert.equal(f.timers.size, 0);
});

test("startup rejection waits for close after SIGKILL escalation", async () => {
    const startupError = new Error("readiness failed");
    const f = serverLifecycleFixture({ startupError, synchronousClose: false });
    let settled = false;
    const result = f.start().then(
        () => { settled = true; assert.fail("startup must reject"); },
        error => { settled = true; assert.equal(error, startupError); },
    );
    // Flush the reserve-port and readiness continuations without wall-clock sleeps.
    for (let i = 0; i < 8; i++) await Promise.resolve();
    assert.deepEqual(f.signals, ["SIGTERM"]);
    assert.equal(f.timers.size, 1);
    [...f.timers.values()][0]();
    for (let i = 0; i < 8; i++) await Promise.resolve();
    assert.deepEqual(f.signals, ["SIGTERM", "SIGKILL"]);
    assert.equal(settled, false);
    assert.equal(f.logStream.writableEnded, false);
    f.closeChild();
    await result;
    assert.equal(f.logStream.closed, true);
    assert.equal(f.timers.size, 0);
});

test("shutdown observes a child that closes before the caller starts cleanup", async () => {
    const f = serverLifecycleFixture();
    const server = await f.start();
    f.child.exitCode = 0;
    f.closeChild();
    await f.stop(server);
    assert.deepEqual(f.signals, []);
    assert.equal(f.logStream.closed, true);
    assert.equal(f.timers.size, 0);
});

test("CLI arg parsing supports --first-call, --arms, and --scope-profile and protects --acceptance-baseline", () => {
    const defaults = parseArgs([]);
    assert.equal(defaults.firstCall, "scripted");
    assert.deepEqual(defaults.arms, ["native", "satori"]);
    assert.equal(defaults.scopeProfile, "production");

    const custom = parseArgs([
        "--first-call", "unscripted",
        "--arms", "native,satori,hybrid",
        "--scope-profile", "production_and_tests",
    ]);
    assert.equal(custom.firstCall, "unscripted");
    assert.deepEqual(custom.arms, ["native", "satori", "hybrid"]);
    assert.equal(custom.scopeProfile, "production_and_tests");

    assert.throws(() => parseArgs(["--first-call", "other"]), /Unsupported first-call mode/);
    assert.throws(() => parseArgs(["--scope-profile", "all"]), /Unsupported scope profile/);
    assert.throws(() => parseArgs(["--arms", ""]), /--arms must/);
    assert.throws(() => parseArgs(["--arms", "native,unknown"]), /Unsupported arm/);
    assert.throws(() => parseArgs(["--arms", "native,native"]), /duplicate arms/);

    for (const incompatible of [
        ["--acceptance-baseline", "--repo", "/repo", "--first-call", "unscripted"],
        ["--acceptance-baseline", "--repo", "/repo", "--arms", "native,satori,hybrid"],
        ["--acceptance-baseline", "--repo", "/repo", "--arms", "satori,native"],
        ["--acceptance-baseline", "--repo", "/repo", "--arms", "hybrid"],
        ["--acceptance-baseline", "--repo", "/repo", "--scope-profile", "production_and_tests"],
    ]) {
        assert.throws(() => parseArgs(incompatible), /--acceptance-baseline requires/);
    }
});

test("run schedule rotates deterministically for 3 arms while preserving 2-arm alternation", () => {
    const twoArm = buildRunSchedule([{ id: "task" }], 3, ["native", "satori"]);
    assert.deepEqual(twoArm.map(({ repetition, arm, order }) => ({ repetition, arm, order })), [
        { repetition: 1, arm: "native", order: 1 },
        { repetition: 1, arm: "satori", order: 2 },
        { repetition: 2, arm: "satori", order: 1 },
        { repetition: 2, arm: "native", order: 2 },
        { repetition: 3, arm: "native", order: 1 },
        { repetition: 3, arm: "satori", order: 2 },
    ]);

    const threeArm = buildRunSchedule([{ id: "task" }], 4, ["native", "satori", "hybrid"]);
    assert.deepEqual(threeArm.map(({ repetition, arm, order }) => ({ repetition, arm, order })), [
        { repetition: 1, arm: "native", order: 1 },
        { repetition: 1, arm: "satori", order: 2 },
        { repetition: 1, arm: "hybrid", order: 3 },
        { repetition: 2, arm: "satori", order: 1 },
        { repetition: 2, arm: "hybrid", order: 2 },
        { repetition: 2, arm: "native", order: 3 },
        { repetition: 3, arm: "hybrid", order: 1 },
        { repetition: 3, arm: "native", order: 2 },
        { repetition: 3, arm: "satori", order: 3 },
        { repetition: 4, arm: "native", order: 1 },
        { repetition: 4, arm: "satori", order: 2 },
        { repetition: 4, arm: "hybrid", order: 3 },
    ]);
});

test("buildAgentPrompt and gradeRun support unscripted firstCall and hybrid arm", () => {
    const validAnswer = {
        status: "success",
        answer: {
            ownerFile: knownTask.expected.ownerFile,
            ownerSymbol: knownTask.expected.ownerSymbol,
            ownerSpan: knownTask.expected.ownerSpan,
            relatedSymbols: knownTask.expected.requiredRelations,
            taskFacts: knownTask.expected.taskFacts,
            behavioralConclusion: "Owner behavior.",
        },
    };

    const satoriUnscripted = buildAgentPrompt({
        repoRoot: "/repo",
        task: knownTask,
        arm: "satori",
        mode: "natural",
        firstCall: "unscripted",
    });
    assert.doesNotMatch(satoriUnscripted, /The first call must be satori_search_codebase/);
    assert.doesNotMatch(satoriUnscripted, /"rankingMode":"default"/);

    const hybridUnscripted = buildAgentPrompt({
        repoRoot: "/repo",
        task: knownTask,
        arm: "hybrid",
        mode: "natural",
        firstCall: "unscripted",
    });
    assert.match(hybridUnscripted, /ARM=hybrid/);
    assert.match(hybridUnscripted, /grep, glob, read, satori_search_codebase/);
    assert.doesNotMatch(hybridUnscripted, /The first call must be satori_search_codebase/);

    // Satori unscripted skips invalid_satori_first_search even with custom first query.
    const satoriGrade = gradeRun({
        agentResult: validAnswer,
        task: knownTask,
        arm: "satori",
        mode: "natural",
        firstCall: "unscripted",
        repoRoot: "/repo",
        tools: [{
            tool: "satori_search_codebase",
            input: { path: "/repo", query: "custom query", limit: 10 },
            output: "packages/mcp/src/owner.ts targetOwner",
            visibleBytes: 100,
        }],
    });
    assert.equal(satoriGrade.passed, true);
    assert.deepEqual(satoriGrade.failureReasons, []);

    // Scripted Satori still enforces invalid_satori_first_search.
    const scriptedFail = gradeRun({
        agentResult: validAnswer,
        task: knownTask,
        arm: "satori",
        mode: "natural",
        firstCall: "scripted",
        repoRoot: "/repo",
        tools: [{
            tool: "satori_search_codebase",
            input: { path: "/repo", query: "custom query", limit: 10 },
            output: "packages/mcp/src/owner.ts targetOwner",
            visibleBytes: 100,
        }],
    });
    assert.equal(scriptedFail.passed, false);
    assert.ok(scriptedFail.failureReasons.includes("invalid_satori_first_search"));

    // Hybrid arm allows both native and Satori tools and skips invalid_satori_first_search when unscripted.
    const hybridGrade = gradeRun({
        agentResult: validAnswer,
        task: knownTask,
        arm: "hybrid",
        mode: "natural",
        firstCall: "unscripted",
        repoRoot: "/repo",
        tools: [
            {
                tool: "satori_search_codebase",
                input: { path: "/repo", query: "custom query", limit: 5 },
                output: "packages/mcp/src/owner.ts targetOwner",
                visibleBytes: 100,
            },
            {
                tool: "read",
                input: { filePath: "/repo/packages/mcp/src/owner.ts", offset: 1, limit: 20 },
                output: "targetOwner resolver",
                visibleBytes: 100,
            },
        ],
    });
    assert.equal(hybridGrade.passed, true);

    // Hybrid arm still rejects forbidden tools (e.g., bash).
    const hybridForbidden = gradeRun({
        agentResult: validAnswer,
        task: knownTask,
        arm: "hybrid",
        mode: "natural",
        firstCall: "unscripted",
        repoRoot: "/repo",
        tools: [{
            tool: "bash",
            input: { command: "rg targetOwner" },
            output: "targetOwner",
            visibleBytes: 20,
        }],
    });
    assert.equal(hybridForbidden.passed, false);
    assert.ok(hybridForbidden.failureReasons.includes("forbidden_hybrid_tool:bash"));

    // Isolated OpenCode config includes satori-eval-hybrid with HYBRID_TOOLS.
    const config = buildIsolatedOpenCodeConfig({
        mcp: { satori: { type: "local", command: ["node", "index.js"] } },
    }, "opencode/model", "/repo");
    assert.equal(config.agent["satori-eval-hybrid"].steps, 26);
    for (const tool of HYBRID_TOOLS) {
        assert.equal(config.agent["satori-eval-hybrid"].tools[tool], true);
        assert.equal(config.agent["satori-eval-hybrid"].permission[tool], "allow");
    }
});

test("production_and_tests scope profile grants symmetric test access while keeping bounds", async () => {
    assert.deepEqual(SCOPE_PROFILES, ["production", "production_and_tests"]);
    assert.deepEqual(HYBRID_TOOLS, [...NATIVE_TOOLS, ...SATORI_TOOLS]);

    const repoRoot = "/repo";
    const coreTest = "/repo/packages/core/src/index.test.ts";
    const mcpTest = "/repo/packages/mcp/src/owner.test.ts";
    const outsideTest = "/repo/evals/agent-discovery/run-opencode.test.ts";
    const externalTest = "/other/packages/mcp/src/owner.test.ts";

    // Default "production" rejects *.test.ts for both native and Satori.
    assert.throws(() => validateToolCall("read", { filePath: mcpTest, limit: 10 }, repoRoot), /out_of_scope/);
    assert.throws(() => validateToolCall("grep", { path: coreTest, pattern: "x" }, repoRoot), /out_of_scope/);
    assert.throws(() => validateToolCall("satori_read_file", { path: mcpTest }, repoRoot), /out_of_scope/);
    assert.throws(() => validateToolCall("satori_file_outline", { path: repoRoot, file: "packages/mcp/src/owner.test.ts" }, repoRoot), /out_of_scope/);
    assert.throws(() => validateToolCall("satori_call_graph", { path: repoRoot, symbolRef: { file: "packages/mcp/src/owner.test.ts", name: "fn" } }, repoRoot), /out_of_scope/);

    // "production_and_tests" grants symmetric access inside packages/{core,mcp}/src.
    const opts = { scopeProfile: "production_and_tests" };
    assert.doesNotThrow(() => validateToolCall("read", { filePath: mcpTest, offset: 1, limit: 50 }, repoRoot, opts));
    assert.doesNotThrow(() => validateToolCall("grep", { path: coreTest, pattern: "x" }, repoRoot, opts));
    assert.doesNotThrow(() => validateToolCall("glob", { path: "/repo/packages/core/src", pattern: "*.test.ts" }, repoRoot, opts));
    assert.doesNotThrow(() => validateToolCall("satori_read_file", { path: mcpTest }, repoRoot, opts));
    assert.doesNotThrow(() => validateToolCall("satori_file_outline", { path: repoRoot, file: "packages/mcp/src/owner.test.ts" }, repoRoot, opts));
    assert.doesNotThrow(() => validateToolCall("satori_call_graph", { path: repoRoot, symbolRef: { file: "packages/core/src/index.test.ts", name: "fn" } }, repoRoot, opts));

    // Out-of-scope and out-of-repo paths are still blocked under production_and_tests.
    assert.throws(() => validateToolCall("read", { filePath: outsideTest, limit: 10 }, repoRoot, opts), /out_of_scope/);
    assert.throws(() => validateToolCall("satori_read_file", { path: externalTest }, repoRoot, opts), /out_of_scope/);
    assert.throws(() => validateToolCall("satori_file_outline", { path: repoRoot, file: "evals/agent-discovery/run-opencode.test.ts" }, repoRoot, opts), /out_of_scope/);

    // Arm toolset enforcement in validateToolCall and plugin guard.
    assert.throws(() => validateToolCall("satori_search_codebase", { path: repoRoot }, repoRoot, { arm: "native" }), /forbidden_tool/);
    assert.throws(() => validateToolCall("read", { filePath: "/repo/packages/mcp/src/owner.ts", limit: 10 }, repoRoot, { arm: "satori" }), /forbidden_tool/);
    assert.doesNotThrow(() => validateToolCall("read", { filePath: mcpTest, limit: 10 }, repoRoot, { arm: "hybrid", ...opts }));
    assert.doesNotThrow(() => validateToolCall("satori_read_file", { path: mcpTest }, repoRoot, { arm: "hybrid", ...opts }));

    // normalizeToolOutput keeps .test.ts lines under production_and_tests and enforces 32768 B cap.
    const normalized = normalizeToolOutput(
        `packages/mcp/src/owner.test.ts:1 kept\n${"x".repeat(40_000)}`,
        "grep",
        opts,
    );
    assert.equal(normalized.truncated, true);
    assert.ok(Buffer.byteLength(normalized.output, "utf8") <= 32_768);
    assert.match(normalized.output, /owner\.test\.ts:1 kept/);
    assert.match(normalized.output, /TRUNCATED AT 32768 UTF-8 BYTES/);

    // Plugin guard honors SATORI_AGENT_DISCOVERY_SCOPE_PROFILE and 24-call budget.
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "satori-agent-scope-"));
    try {
        const hooks = createAgentDiscoveryGuard({
            SATORI_AGENT_DISCOVERY_RUN_ID: "suite",
            SATORI_AGENT_DISCOVERY_REPO_ROOT: repoRoot,
            SATORI_AGENT_DISCOVERY_SCOPE_PROFILE: "production_and_tests",
            SATORI_AGENT_DISCOVERY_ARM: "hybrid",
            SATORI_AGENT_DISCOVERY_TOOL_LEDGER: path.join(directory, "ledger.jsonl"),
            SATORI_AGENT_DISCOVERY_TOOL_DEFINITIONS: path.join(directory, "definitions.jsonl"),
        });
        const afterOutput = { output: "packages/mcp/src/owner.test.ts:1 match", metadata: {} };
        await hooks["tool.execute.before"](
            { tool: "read", sessionID: "s1", callID: "c1" },
            { args: { filePath: mcpTest, offset: 1, limit: 10 } },
        );
        await hooks["tool.execute.after"](
            { tool: "read", sessionID: "s1", callID: "c1" },
            afterOutput,
        );
        assert.match(afterOutput.output, /owner\.test\.ts:1 match/);
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }

    // buildAgentPrompt and gradeRun under production_and_tests do not ban or penalize allowed tests.
    const prompt = buildAgentPrompt({
        repoRoot,
        task: knownTask,
        arm: "native",
        mode: "natural",
        scopeProfile: "production_and_tests",
    });
    assert.match(prompt, /including \*\.test\.ts/);
    assert.doesNotMatch(prompt, /Never inspect \*\.test\.ts/);

    const grade = gradeRun({
        agentResult: {
            status: "success",
            answer: {
                ownerFile: knownTask.expected.ownerFile,
                ownerSymbol: knownTask.expected.ownerSymbol,
                ownerSpan: knownTask.expected.ownerSpan,
                relatedSymbols: knownTask.expected.requiredRelations,
                taskFacts: knownTask.expected.taskFacts,
                behavioralConclusion: "Owner behavior.",
            },
        },
        task: knownTask,
        arm: "native",
        mode: "natural",
        scopeProfile: "production_and_tests",
        repoRoot,
        tools: [
            {
                tool: "grep",
                input: { path: "/repo/packages/mcp/src", pattern: "targetOwner" },
                output: "packages/mcp/src/owner.test.ts:1 targetOwner",
                visibleBytes: 50,
            },
            {
                tool: "read",
                input: { filePath: mcpTest, offset: 1, limit: 20 },
                output: "test body",
                visibleBytes: 20,
            },
        ],
    });
    assert.equal(grade.passed, true);
    assert.deepEqual(grade.failureReasons, []);
});

test("native and hybrid evidence checks resolve subdirectory-relative grep paths", () => {
    const validAnswer = {
        status: "success",
        answer: {
            ownerFile: knownTask.expected.ownerFile,
            ownerSymbol: knownTask.expected.ownerSymbol,
            ownerSpan: knownTask.expected.ownerSpan,
            relatedSymbols: knownTask.expected.requiredRelations,
            taskFacts: knownTask.expected.taskFacts,
            behavioralConclusion: "Owner behavior.",
        },
    };
    const base = {
        agentResult: validAnswer,
        task: knownTask,
        mode: "natural",
        firstCall: "unscripted",
        scopeProfile: "production_and_tests",
        repoRoot: "/repo",
    };
    for (const arm of ["native", "hybrid"]) {
        const relative = gradeRun({
            ...base,
            arm,
            tools: [
                {
                    tool: "grep",
                    input: { path: "/repo/packages/mcp/src", pattern: "targetOwner" },
                    output: "tools/read_file.test.ts:1: targetOwner",
                    visibleBytes: 40,
                },
                {
                    tool: "read",
                    input: {
                        filePath: "/repo/packages/mcp/src/tools/read_file.test.ts",
                        offset: 1,
                        limit: 20,
                    },
                    output: "test body",
                    visibleBytes: 9,
                },
            ],
        });
        assert.equal(relative.passed, true, `${arm}: ${relative.failureReasons}`);
        assert.deepEqual(relative.failureReasons, []);

        for (const output of [
            "../cli/src/install.test.ts:1: targetOwner",
            "packages/cli/src/install.test.ts:1: targetOwner",
            "/other/packages/mcp/src/owner.test.ts:1: targetOwner",
        ]) {
            const outside = gradeRun({
                ...base,
                arm,
                tools: [{
                    tool: "grep",
                    input: { path: "/repo/packages/mcp/src", pattern: "targetOwner" },
                    output,
                    visibleBytes: 40,
                }],
            });
            assert.equal(outside.passed, false, `${arm}: ${output}`);
            assert.ok(
                outside.failureReasons.includes("native_test_evidence_visible"),
                `${arm}: ${output}`,
            );
        }
    }
});

test("guard enforces each arm's toolset from the OpenCode agent identity", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "satori-agent-arms-"));
    try {
        const hooks = createAgentDiscoveryGuard({
            SATORI_AGENT_DISCOVERY_RUN_ID: "suite",
            SATORI_AGENT_DISCOVERY_REPO_ROOT: "/repo",
            SATORI_AGENT_DISCOVERY_TOOL_LEDGER: path.join(directory, "ledger.jsonl"),
            SATORI_AGENT_DISCOVERY_TOOL_DEFINITIONS: path.join(directory, "definitions.jsonl"),
        });
        const satoriCall = { args: { path: "/repo" } };
        const nativeCall = {
            args: { path: "/repo/packages/mcp/src", pattern: "targetOwner" },
        };

        await assert.rejects(() => hooks["tool.execute.before"](
            {
                tool: "satori_search_codebase",
                sessionID: "native-session",
                callID: "native-1",
                agent: "satori-eval-native",
            },
            satoriCall,
        ), /agent_discovery_forbidden_tool:satori_search_codebase/);
        await assert.doesNotReject(() => hooks["tool.execute.before"](
            {
                tool: "grep",
                sessionID: "native-session",
                callID: "native-2",
                agent: "satori-eval-native",
            },
            nativeCall,
        ));

        await assert.rejects(() => hooks["tool.execute.before"](
            {
                tool: "grep",
                sessionID: "satori-session",
                callID: "satori-1",
                agent: "satori-eval-satori",
            },
            nativeCall,
        ), /agent_discovery_forbidden_tool:grep/);
        await assert.doesNotReject(() => hooks["tool.execute.before"](
            {
                tool: "satori_search_codebase",
                sessionID: "satori-session",
                callID: "satori-2",
                agent: "satori-eval-satori",
            },
            satoriCall,
        ));

        await assert.doesNotReject(() => hooks["tool.execute.before"](
            {
                tool: "grep",
                sessionID: "hybrid-session",
                callID: "hybrid-1",
                agent: "satori-eval-hybrid",
            },
            nativeCall,
        ));
        await assert.doesNotReject(() => hooks["tool.execute.before"](
            {
                tool: "satori_search_codebase",
                sessionID: "hybrid-session",
                callID: "hybrid-2",
                agent: "satori-eval-hybrid",
            },
            satoriCall,
        ));

        // chat.params carries the session arm when later tool calls omit it.
        await hooks["chat.params"](
            { sessionID: "remembered-session", agent: "satori-eval-satori" },
            {},
        );
        await assert.rejects(() => hooks["tool.execute.before"](
            {
                tool: "grep",
                sessionID: "remembered-session",
                callID: "remembered-1",
            },
            nativeCall,
        ), /agent_discovery_forbidden_tool:grep/);

        // Unknown session with no input.agent and no SATORI_AGENT_DISCOVERY_ARM must fail closed.
        await assert.rejects(() => hooks["tool.execute.before"](
            {
                tool: "grep",
                sessionID: "unknown-session",
                callID: "unknown-1",
            },
            nativeCall,
        ), /agent_discovery_unknown_arm/);
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
});

test("discovery grading is symmetric: failed Satori outline does not credit guessed path; native subdir glob credits bare filename", () => {
    const validAnswer = {
        status: "success",
        answer: {
            ownerFile: knownTask.expected.ownerFile,
            ownerSymbol: knownTask.expected.ownerSymbol,
            ownerSpan: knownTask.expected.ownerSpan,
            relatedSymbols: knownTask.expected.requiredRelations,
            taskFacts: knownTask.expected.taskFacts,
            behavioralConclusion: "Owner behavior.",
        },
    };
    const hybridFailedOutline = gradeRun({
        agentResult: validAnswer,
        task: knownTask,
        arm: "hybrid",
        mode: "natural",
        firstCall: "unscripted",
        repoRoot: "/repo",
        tools: [
            {
                tool: "satori_file_outline",
                status: "error",
                input: { path: "/repo", file: "packages/mcp/src/core/guessed.ts" },
                output: JSON.stringify({ status: "not_found", file: "packages/mcp/src/core/guessed.ts" }),
                visibleBytes: 60,
            },
            {
                tool: "read",
                input: { filePath: "/repo/packages/mcp/src/core/guessed.ts", offset: 1, limit: 20 },
                output: "body",
                visibleBytes: 4,
            },
        ],
    });
    assert.equal(hybridFailedOutline.passed, false);
    assert.ok(hybridFailedOutline.failureReasons.includes("native_read_before_discovery:packages/mcp/src/core/guessed.ts"));

    const nativeBareGlob = gradeRun({
        agentResult: validAnswer,
        task: knownTask,
        arm: "native",
        mode: "natural",
        firstCall: "unscripted",
        repoRoot: "/repo",
        tools: [
            {
                tool: "glob",
                input: { path: "/repo/packages/mcp/src/tools", pattern: "*.ts" },
                output: "read_file.ts\n",
                visibleBytes: 13,
            },
            {
                tool: "read",
                input: { filePath: "/repo/packages/mcp/src/tools/read_file.ts", offset: 1, limit: 20 },
                output: "body",
                visibleBytes: 4,
            },
        ],
    });
    assert.equal(nativeBareGlob.passed, true, nativeBareGlob.failureReasons.join(", "));
});

test("reporting omits absent arms and their delta sections", () => {
    const run = (arm, passed = true) => ({
        taskId: "task",
        arm,
        grade: { passed },
        measurements: {
            taskWallTimeMs: arm === "native" ? 300 : 200,
            timeToFirstCorrectTargetMs: 100,
            timeToFirstOwnerSourceMs: 150,
            toolLatencyMs: 50,
            apiInputTokens: 1_000,
            apiOutputTokens: 100,
            reasoningTokens: 10,
            cachedInputTokens: 20,
            visibleToolResultBytes: 500,
            toolCalls: arm === "native" ? 4 : 3,
            modelTurns: arm === "native" ? 5 : 4,
            stepsToFirstCorrectTarget: 1,
            stepsToFirstOwnerSource: 2,
            stepsToVerifiedAnswer: 3,
            investigationTailToolCalls: 0,
        },
    });
    const metadata = {
        suiteId: "suite",
        gitRevision: "abc",
        protocolVersion: "satori-agent-discovery-v4",
        openCodeVersion: "1.17.20",
        model: "opencode/model",
        runClass: "exploratory",
        mode: "natural",
        repetitions: 1,
        measurementValidity: {
            status: "valid",
            valid: true,
            expectedRunCount: 1,
            observedRunCount: 1,
            failureReasons: [],
        },
    };

    const hybridOnly = summarizeRuns([run("hybrid"), run("hybrid")]);
    assert.deepEqual(Object.keys(hybridOnly.task), ["hybrid"]);
    const hybridReport = formatMarkdownReport(hybridOnly, metadata);
    assert.match(hybridReport, /\| task \| hybrid \|/);
    assert.doesNotMatch(hybridReport, /\| task \| native \|/);
    assert.doesNotMatch(hybridReport, /\| task \| satori \|/);
    assert.doesNotMatch(hybridReport, /Satori minus native/);
    assert.doesNotMatch(hybridReport, /Hybrid minus native/);

    const threeArm = summarizeRuns([run("native"), run("satori"), run("hybrid")]);
    assert.deepEqual(Object.keys(threeArm.task), ["native", "satori", "hybrid"]);
    const threeArmReport = formatMarkdownReport(threeArm, metadata);
    assert.match(threeArmReport, /\| task \| native \|/);
    assert.match(threeArmReport, /\| task \| satori \|/);
    assert.match(threeArmReport, /\| task \| hybrid \|/);
    assert.match(threeArmReport, /Correct-run Satori minus native median/);
    assert.match(threeArmReport, /Correct-run Hybrid minus native median/);
    assert.match(threeArmReport, /Raw Satori minus native median/);
    assert.match(threeArmReport, /Raw Hybrid minus native median/);
});
