import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT_PATH = path.join(SCRIPT_DIR, "satori-useful-context.mjs");
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..");
const COMMITTED_TASKS = path.join(REPO_ROOT, "evals/useful-context/tasks.json");

const {
    canonicalJson,
    validateTaskSuite,
    validateObservationSet,
    serializedPayloadBytes,
    gradeObservation,
} = await import("./satori-useful-context.mjs");

test("canonical JSON ignores object insertion order while preserving values", () => {
    assert.equal(
        canonicalJson({ root: "/repo", fingerprint: { model: "voyage", provider: "VoyageAI" } }),
        canonicalJson({ fingerprint: { provider: "VoyageAI", model: "voyage" }, root: "/repo" }),
    );
});

function baseTask(overrides = {}) {
    return {
        id: "t-owner",
        queryClass: "owner_discovery",
        language: "typescript",
        expected: {
            ownerFile: "packages/mcp/src/core/handlers.ts",
            ownerSymbol: "handleSearchCode",
        },
        workload: {
            setup: [{
                tool: "manage_index",
                args: { action: "status", path: "$REPO_ROOT" },
            }],
            invocations: [{
                tool: "search_codebase",
                args: { path: "$REPO_ROOT", query: "find the search handler" },
            }],
            phaseProtocol: {
                cold: "restart the MCP runtime, then run the invocation once",
                warm: "repeat the same invocation in the same runtime",
            },
        },
        ...overrides,
    };
}

function baseObservation(overrides = {}) {
    return {
        taskId: "t-owner",
        phase: "cold",
        status: "ok",
        latencyMs: 10,
        contextBytes: 100,
        response: { status: "ok", results: [] },
        results: [
            { file: "packages/mcp/src/core/handlers.ts", symbol: "handleSearchCode" },
        ],
        sourceReached: false,
        callsToSource: null,
        sourceMode: null,
        ...overrides,
    };
}

function minimalSuite(tasks) {
    return { version: 1, tasks };
}

function minimalObservations(observations) {
    return { version: 1, observations };
}

function pairedObservations(observations) {
    return minimalObservations(observations.flatMap((observation) => [
        { ...structuredClone(observation), phase: "cold" },
        { ...structuredClone(observation), phase: "warm" },
    ]));
}

// ---------------------------------------------------------------------------
// validateTaskSuite
// ---------------------------------------------------------------------------

test("validateTaskSuite version 2 requires explicit tuning or held-out authority", () => {
    const normalized = validateTaskSuite({
        version: 2,
        tasks: [
            baseTask({ id: "arbitrary-a", split: "tuning" }),
            baseTask({ id: "arbitrary-b", split: "held_out" }),
        ],
    });

    assert.equal(normalized.version, 2);
    assert.deepEqual(
        normalized.tasks.map(({ id, split }) => ({ id, split })),
        [
            { id: "arbitrary-a", split: "tuning" },
            { id: "arbitrary-b", split: "held_out" },
        ],
    );
    assert.throws(
        () => validateTaskSuite({ version: 2, tasks: [baseTask()] }),
        /split/,
    );
    assert.throws(
        () => validateTaskSuite({
            version: 2,
            tasks: [baseTask({ split: "validation" })],
        }),
        /split/,
    );
    assert.throws(
        () => validateTaskSuite(minimalSuite([baseTask({ split: "tuning" })])),
        /version 2/,
    );
});

test("validateTaskSuite preserves explicit version-2 safety controls", () => {
    const normalized = validateTaskSuite({
        version: 2,
        tasks: [baseTask({
            id: "exact-control",
            split: "tuning",
            safetyControls: ["must", "exact_identifier"],
        })],
    });

    assert.deepEqual(normalized.tasks[0].safetyControls, ["must", "exact_identifier"]);
    assert.throws(() => validateTaskSuite({
        version: 2,
        tasks: [baseTask({
            id: "duplicate-control",
            split: "tuning",
            safetyControls: ["must", "must"],
        })],
    }), /duplicate.*safety control/i);
    assert.throws(() => validateTaskSuite(minimalSuite([baseTask({
        safetyControls: ["must"],
    })])), /safetyControls.*version 2/i);
});

// ---------------------------------------------------------------------------
// validateObservationSet
// ---------------------------------------------------------------------------

test("validateObservationSet v3 preserves tagged file and symbol identities", () => {
    const observations = {
        version: 3,
        warmSampleCount: 1,
        observations: [
            baseObservation({
                taskId: "a",
                phase: "cold",
                sample: 0,
                results: [
                    { kind: "file", file: "src/config.ts" },
                    { kind: "symbol", file: "src/owner.ts", symbol: "handleOwner" },
                ],
            }),
            baseObservation({
                taskId: "a",
                phase: "warm",
                sample: 1,
                results: [{ kind: "symbol", file: "src/owner.ts", symbol: "handleOwner" }],
            }),
        ],
    };

    const normalized = validateObservationSet(observations, ["a"]);
    assert.equal(normalized.version, 3);
    assert.deepEqual(normalized.observations[0].results, observations.observations[0].results);
    assert.throws(() => validateObservationSet({
        ...observations,
        observations: observations.observations.map((entry, index) => index === 0
            ? { ...entry, results: [{ kind: "file", file: "src/config.ts", symbol: "ts" }] }
            : entry),
    }, ["a"]), /file identity must not contain symbol/);
});

test("validateObservationSet rejects bad spans, non-finite numbers, and non-JSON response", () => {
    const taskIds = ["t-owner"];
    assert.throws(
        () => validateObservationSet(minimalObservations([baseObservation({
            openedSymbol: {
                file: "a.ts",
                symbol: "f",
                startLine: 3,
                endLine: 1,
            },
        })]), taskIds),
        /span|endLine|openedSymbol/i
    );
    assert.throws(
        () => validateObservationSet(minimalObservations([baseObservation({
            latencyMs: Number.NaN,
        })]), taskIds),
        /latencyMs|finite/i
    );
    assert.throws(
        () => validateObservationSet(minimalObservations([baseObservation({
            contextBytes: -1,
        })]), taskIds),
        /contextBytes/i
    );
    assert.throws(
        () => validateObservationSet(minimalObservations([baseObservation({
            responseBytes: 1.5,
        })]), taskIds),
        /responseBytes.*safe integer/i
    );
    assert.throws(
        () => validateObservationSet(minimalObservations([baseObservation({
            responseBytes: 1,
        })]), taskIds),
        /responseBytes.*smaller/i
    );
    assert.throws(
        () => validateObservationSet(minimalObservations([baseObservation({
            readiness: [null],
        })]), taskIds),
        /readiness\[0\].*object/i
    );
    assert.throws(
        () => validateObservationSet(minimalObservations([baseObservation({
            readiness: [{
                proofMode: "cold",
                invalidationReason: "cache_miss",
                operations: {
                    preparedCacheLookups: 1,
                    preparedCacheHits: 0,
                    coldReadinessChecks: 1,
                    warmReceiptRevalidations: 0,
                    exactPayloadRecounts: 0,
                },
            }],
        })]), taskIds),
        /cold authority check/i
    );
    assert.throws(
        () => validateObservationSet(minimalObservations([baseObservation({
            response: { fn: () => 1 },
        })]), taskIds),
        /JSON|serializ/i
    );
    assert.throws(
        () => validateObservationSet(minimalObservations([baseObservation({
            phase: "hot",
        })]), taskIds),
        /phase/i
    );
    assert.throws(
        () => validateObservationSet(minimalObservations([baseObservation({
            status: "timeout",
        })]), taskIds),
        /status/i
    );
});

// ---------------------------------------------------------------------------
// serializedPayloadBytes / nearestRankPercentile
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// gradeObservation
// ---------------------------------------------------------------------------

test("gradeObservation exact_open requires ok status, identity, and exact expected span", () => {
    const task = baseTask({
        id: "open",
        queryClass: "exact_open",
        expected: {
            ownerFile: "packages/mcp/src/core/handlers.ts",
            ownerSymbol: "handleSearchCode",
            span: { startLine: 10, endLine: 20 },
        },
    });
    const ok = gradeObservation(task, baseObservation({
        taskId: "open",
        openedSymbol: {
            file: "packages/mcp/src/core/handlers.ts",
            symbol: "handleSearchCode",
            startLine: 10,
            endLine: 20,
        },
    }));
    assert.equal(ok.exactSymbolOpenSuccess, true);

    const spanMismatch = gradeObservation(task, baseObservation({
        taskId: "open",
        openedSymbol: {
            file: "packages/mcp/src/core/handlers.ts",
            symbol: "handleSearchCode",
            startLine: 10,
            endLine: 99,
        },
    }));
    assert.equal(spanMismatch.exactSymbolOpenSuccess, false);

    const noOpen = gradeObservation(task, baseObservation({ taskId: "open" }));
    assert.equal(noOpen.exactSymbolOpenSuccess, false);

    const errorWithClaimedSpan = gradeObservation(task, baseObservation({
        taskId: "open",
        status: "error",
        openedSymbol: {
            file: "packages/mcp/src/core/handlers.ts",
            symbol: "handleSearchCode",
            startLine: 10,
            endLine: 20,
        },
    }));
    assert.equal(errorWithClaimedSpan.exactSymbolOpenSuccess, false);
});

test("gradeObservation handles stale/dirty fields, zero/fallback status, and baseline failures", () => {
    const dirtyTask = baseTask({ id: "dirty", queryClass: "dirty_owner" });
    const dirtyGrade = gradeObservation(dirtyTask, baseObservation({
        taskId: "dirty",
        results: [
            { file: "packages/mcp/src/core/handlers.ts", symbol: "handleSearchCode" },
        ],
    }));
    assert.equal(dirtyGrade.dirtyOwnerFound, true);
    assert.equal(dirtyGrade.staleIndexDetected, null);
    assert.equal(dirtyGrade.recoverySucceeded, null);

    const staleTask = baseTask({ id: "stale", queryClass: "stale_recovery" });
    const staleGrade = gradeObservation(staleTask, baseObservation({
        taskId: "stale",
        staleIndexDetected: true,
        recoverySucceeded: false,
    }));
    assert.equal(staleGrade.staleIndexDetected, true);
    assert.equal(staleGrade.recoverySucceeded, false);
    assert.equal(staleGrade.dirtyOwnerFound, null);

    const zero = gradeObservation(baseTask(), baseObservation({ status: "zero_result", results: [] }));
    assert.equal(zero.zeroResult, true);
    const fallback = gradeObservation(baseTask(), baseObservation({ status: "fallback" }));
    assert.equal(fallback.fallbackUsed, true);

    const limited = baseTask({
        baselineLimits: {
            maxLatencyMs: 5,
            maxPayloadBytes: 10,
            maxContextBytes: 50,
        },
    });
    const response = { big: "payload-value-that-exceeds-ten-bytes" };
    const graded = gradeObservation(limited, baseObservation({
        latencyMs: 40,
        contextBytes: 200,
        response,
    }));
    assert.ok(graded.payloadBytes > 10);
    assert.deepEqual(graded.baselineFailures, [
        "maxLatencyMs",
        "maxPayloadBytes",
        "maxContextBytes",
    ]);
    // Legacy observations without recorder bytes retain the deterministic JSON fallback.
    assert.equal(graded.payloadBytes, serializedPayloadBytes(response));
});

test("validateObservationSet accepts fully compared prepared and checkpoint-revalidated proofs", () => {
    const baseOperations = {
        preparedCacheLookups: 1,
        preparedCacheHits: 1,
        coldReadinessChecks: 0,
        postFreshnessColdChecks: 0,
        warmReceiptRevalidations: 0,
        exactPayloadRecounts: 0,
    };
    const preparedCold = {
        proofMode: "warm",
        invalidationReason: "none",
        operations: baseOperations,
        requestProof: {
            preRetrievalFullComparisons: 1,
            finalFullComparisons: 1,
        },
        watcher: { checkpointStatus: "valid" },
    };
    const checkpointWarm = {
        proofMode: "cold",
        invalidationReason: "observation_changed",
        operations: {
            ...baseOperations,
            coldReadinessChecks: 1,
            postFreshnessColdChecks: 1,
            warmReceiptRevalidations: 1,
        },
        requestProof: {
            preRetrievalFullComparisons: 1,
            finalFullComparisons: 1,
        },
        watcher: { checkpointStatus: "valid" },
    };

    assert.doesNotThrow(() => validateObservationSet(minimalObservations([
        baseObservation({ readiness: [preparedCold] }),
        baseObservation({ phase: "warm", readiness: [checkpointWarm] }),
    ]), ["t-owner"]));
    assert.throws(() => validateObservationSet(minimalObservations([
        baseObservation({
            readiness: [{
                ...preparedCold,
                requestProof: {
                    ...preparedCold.requestProof,
                    finalFullComparisons: 0,
                },
            }],
        }),
    ]), ["t-owner"]), /match observation phase/);
});

// ---------------------------------------------------------------------------
// summarizeUsefulContext
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

test("CLI writes the report and exits non-zero when a configured baseline gate fails", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-useful-context-gate-"));
    const tasksPath = path.join(tmpDir, "tasks.json");
    const obsPath = path.join(tmpDir, "obs.json");
    const outPath = path.join(tmpDir, "report.json");
    const suite = minimalSuite([baseTask({
        id: "gated-task",
        baselineLimits: { maxLatencyMs: 1 },
    })]);
    const observations = pairedObservations([baseObservation({
        taskId: "gated-task",
        latencyMs: 999,
    })]);
    fs.writeFileSync(tasksPath, `${JSON.stringify(suite, null, 2)}\n`);
    fs.writeFileSync(obsPath, `${JSON.stringify(observations, null, 2)}\n`);

    const result = spawnSync(process.execPath, [
        SCRIPT_PATH,
        "--tasks",
        tasksPath,
        "--observations",
        obsPath,
        "--out",
        outPath,
    ], { encoding: "utf8" });

    assert.equal(result.status, 2, result.stderr);
    const report = JSON.parse(fs.readFileSync(outPath, "utf8"));
    assert.deepEqual(report.baselineFailures, [
        { taskId: "gated-task", phase: "cold", failures: ["maxLatencyMs"] },
        { taskId: "gated-task", phase: "warm", failures: ["maxLatencyMs"] },
    ]);
    fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("committed tasks.json validates as a repeatable multi-class corpus without baseline limits", () => {
    assert.ok(fs.existsSync(COMMITTED_TASKS), "evals/useful-context/tasks.json must exist");
    const suite = JSON.parse(fs.readFileSync(COMMITTED_TASKS, "utf8"));
    const normalized = validateTaskSuite(suite);
    assert.ok(normalized.tasks.length >= 3);
    const classes = new Set(normalized.tasks.map((t) => t.queryClass));
    assert.ok(classes.size >= 3, "corpus should cover multiple query classes");
    for (const task of normalized.tasks) {
        assert.equal(task.baselineLimits, undefined);
        assert.ok(task.workload.setup.length > 0);
        assert.ok(task.workload.invocations.length > 0);
        if (task.queryClass === "exact_open") {
            const invocation = task.workload.invocations.at(-1);
            assert.equal(invocation.tool, "read_file");
            assert.equal(invocation.args.mode, "annotated");
            assert.ok(invocation.args.open_symbol);
            assert.equal(invocation.args.open_symbol.contractVersion, 2);
            assert.equal(invocation.args.open_symbol.context?.preset, "implementation");
            const target = path.join(REPO_ROOT, task.expected.ownerFile);
            assert.ok(fs.statSync(target).size <= 256 * 1024, `${task.id} exact-open target exceeds the current-source proof limit`);
        }
    }
});

// Ensure main export exists for programmatic use in tests that import the module.
