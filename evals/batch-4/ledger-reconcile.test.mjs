import assert from "node:assert/strict";
import test from "node:test";
import { summarizeSourceLedger } from "../agent-discovery/source-ledger.mjs";
import { correlateLedgerExecutions, reconcileSourceLedger } from "./ledger-reconcile.mjs";

function recordsFor(file, bytes, operation = "call_graph", operationId = "operation:1") {
    const observationId = `observation:${file}`;
    return [
        {
            schemaVersion: 1, kind: "source_observation", operation,
            operationId, observationId, owner: "validation",
            relativeFile: file, scanKind: "complete", logicalBytesRequested: bytes,
        },
        {
            schemaVersion: 1, kind: "source_io", operation,
            operationId, observationId, readId: "read:1",
            owner: "validation", relativeFile: file,
            startByte: 0, endByte: bytes, bytesObtained: bytes,
            scanKind: "complete", basis: "descriptor_read",
        },
        {
            schemaVersion: 1, kind: "source_observation_outcome", operation,
            operationId, observationId, owner: "validation",
            relativeFile: file, scanKind: "complete", status: "completed",
        },
    ];
}

test("ledger reconciliation agrees when ledger and monitor see the same whole-file reads", () => {
    const summary = summarizeSourceLedger([
        ...recordsFor("a.ts", 100),
        ...recordsFor("b.ts", 200),
    ]);
    const result = reconcileSourceLedger({
        observedDistinctFiles: 2,
        observedDistinctBytes: 300,
        ledgerSummary: summary,
    });

    assert.equal(result.ledgerDistinctFiles, 2);
    assert.equal(result.fileDeltaLedgerMinusObserved, 0);
    assert.equal(result.byteDeltaLedgerMinusObserved, 0);
    assert.deepEqual(result.flags, []);
});

test("ledger reconciliation flags unrecorded bulk reads and phantom bytes directionally", () => {
    // Actual monitor observation: bulk.ts (4096B) and inspect.ts (1024B) read.
    // Ledger records: inspect.ts really read (1024B) plus fresh.ts (2048B)
    // recorded over an in-memory buffer with no read. Net ledger bytes (3072)
    // are below actual distinct bytes (5120) while one ledger file was never
    // observed read — both directions must be visible, not netted away.
    const summary = summarizeSourceLedger([
        ...recordsFor("inspect.ts", 1024),
        ...recordsFor("fresh.ts", 2048),
    ]);
    const result = reconcileSourceLedger({
        observedDistinctFiles: 2,
        observedDistinctBytes: 5120,
        ledgerSummary: summary,
    });

    assert.equal(result.ledgerPortableBytes, 3072);
    assert.equal(result.byteDeltaLedgerMinusObserved, -2048);
    assert.ok(result.flags.includes("ledger_bytes_below_observed_distinct_bytes"));
    // Distinct-file counts coincide (2 vs 2) even though the sets differ;
    // file-count equality must not be reported as agreement on its own.
    assert.equal(result.fileDeltaLedgerMinusObserved, 0);
});

test("ledger reconciliation reports nulls for unobserved monitor fields", () => {
    const summary = summarizeSourceLedger(recordsFor("a.ts", 100));
    const result = reconcileSourceLedger({ ledgerSummary: summary });

    assert.equal(result.observedDistinctFiles, null);
    assert.equal(result.fileDeltaLedgerMinusObserved, null);
    assert.equal(result.byteDeltaLedgerMinusObserved, null);
    assert.deepEqual(result.flags, []);
    assert.throws(
        () => reconcileSourceLedger({ ledgerSummary: { status: "unavailable" } }),
        /ledger_reconcile_requires_measured_summary/,
    );
});

test("correlation keeps cancelled, full and warm-up executions separate", () => {
    const warmRecords = recordsFor("warm.ts", 50, "call_graph", "operation:warm");
    const cancelledRecords = recordsFor("stopped.ts", 100, "call_graph", "operation:cancelled");
    const fullRecords = [
        ...recordsFor("a.ts", 100, "call_graph", "operation:full"),
        ...recordsFor("b.ts", 200, "call_graph", "operation:full"),
    ];
    const result = correlateLedgerExecutions({
        executions: [
            {
                executionId: "call_graph:cancelled", operation: "call_graph", kind: "cancelled",
                observedDistinctFiles: 1, observedDistinctBytes: 100,
                ledgerRecords: cancelledRecords,
            },
            {
                executionId: "call_graph:full", operation: "call_graph", kind: "full",
                observedDistinctFiles: 2, observedDistinctBytes: 300,
                ledgerRecords: fullRecords,
            },
        ],
        allRecords: [...warmRecords, ...cancelledRecords, ...fullRecords],
    });

    const cancelled = result.executions["call_graph:cancelled"];
    assert.equal(cancelled.correlation, "matched");
    assert.equal(cancelled.operationId, "operation:cancelled");
    assert.equal(cancelled.reconciliation.observedDistinctFiles, 1);
    assert.equal(cancelled.reconciliation.fileDeltaLedgerMinusObserved, 0);
    assert.deepEqual(cancelled.reconciliation.flags, []);

    const full = result.executions["call_graph:full"];
    assert.equal(full.correlation, "matched");
    assert.equal(full.operationId, "operation:full");
    assert.equal(full.reconciliation.observedDistinctFiles, 2);
    assert.equal(full.reconciliation.byteDeltaLedgerMinusObserved, 0);

    // The unobserved warm-up scope is reported as unmatched ledger evidence,
    // never compared against either observed execution.
    assert.deepEqual(
        result.unmatchedLedgerOperations.map((entry) => entry.operationId),
        ["operation:warm"],
    );
    assert.equal(result.unmatchedLedgerOperations[0].operation, "call_graph");
    assert.equal(result.unmatchedLedgerOperations[0].recordCount, warmRecords.length);
});

test("correlation refuses guessed attribution for ambiguous or mismatched windows", () => {
    const stray = recordsFor("stray.ts", 10, "call_graph", "operation:stray");
    const own = recordsFor("own.ts", 20, "call_graph", "operation:own");
    const otherTool = recordsFor("other.ts", 30, "detect_changes", "operation:other");
    const result = correlateLedgerExecutions({
        executions: [
            {
                executionId: "call_graph:full", operation: "call_graph", kind: "full",
                observedDistinctFiles: 1, observedDistinctBytes: 20,
                ledgerRecords: [...stray, ...own],
            },
            {
                executionId: "detect_changes:cancelled", operation: "detect_changes", kind: "cancelled",
                observedDistinctFiles: 1, observedDistinctBytes: 30,
                ledgerRecords: otherTool,
            },
            {
                executionId: "detect_changes:full", operation: "call_graph", kind: "full",
                observedDistinctFiles: 1, observedDistinctBytes: 30,
                ledgerRecords: otherTool,
            },
        ],
        allRecords: [...stray, ...own, ...otherTool],
    });

    const ambiguous = result.executions["call_graph:full"];
    assert.equal(ambiguous.correlation, "ambiguous");
    assert.ok(ambiguous.diagnostics.includes("ledger_multiple_operations_in_execution_window"));
    assert.equal(ambiguous.reconciliation, null);
    assert.equal(ambiguous.ledgerPortableBytes, null);

    const mismatched = result.executions["detect_changes:full"];
    assert.equal(mismatched.correlation, "unmatched");
    assert.ok(mismatched.diagnostics.includes("ledger_operation_mismatch"));
    assert.equal(mismatched.reconciliation, null);

    // The same operationId claimed by two windows is ambiguous for both.
    const shared = result.executions["detect_changes:cancelled"];
    assert.equal(shared.correlation, "ambiguous");
    assert.ok(shared.diagnostics.includes("ledger_operation_in_multiple_execution_windows"));
    assert.deepEqual(result.unmatchedLedgerOperations, []);
});

test("correlation reports missing, empty, split and corrupt ledger evidence without inventing zeros", () => {
    const complete = recordsFor("a.ts", 100, "call_graph", "operation:split");
    const splitExtra = recordsFor("b.ts", 100, "call_graph", "operation:split");
    const corrupt = recordsFor("c.ts", 100, "call_graph", "operation:corrupt")
        .filter((record) => record.kind !== "source_observation_outcome");
    const result = correlateLedgerExecutions({
        executions: [
            {
                executionId: "call_graph:unobserved", operation: "call_graph", kind: "full",
                observedDistinctFiles: 4, observedDistinctBytes: 400, ledgerRecords: null,
            },
            {
                executionId: "call_graph:empty", operation: "call_graph", kind: "cancelled",
                observedDistinctFiles: 160, observedDistinctBytes: null, ledgerRecords: [],
            },
            {
                executionId: "call_graph:split", operation: "call_graph", kind: "full",
                observedDistinctFiles: 1, observedDistinctBytes: 100, ledgerRecords: complete,
            },
            {
                executionId: "call_graph:corrupt", operation: "call_graph", kind: "cancelled",
                observedDistinctFiles: 160, observedDistinctBytes: 100, ledgerRecords: corrupt,
            },
        ],
        allRecords: [...complete, ...splitExtra, ...corrupt],
    });

    const unobserved = result.executions["call_graph:unobserved"];
    assert.equal(unobserved.correlation, "unobserved");
    assert.equal(unobserved.ledgerPortableBytes, null);
    assert.equal(unobserved.reconciliation, null);
    assert.equal(unobserved.observedDistinctFiles, 4);

    const empty = result.executions["call_graph:empty"];
    assert.equal(empty.correlation, "unmatched");
    assert.ok(empty.diagnostics.includes("ledger_no_records_in_execution_window"));
    assert.equal(empty.ledgerPortableBytes, null);

    const split = result.executions["call_graph:split"];
    assert.equal(split.correlation, "ambiguous");
    assert.ok(split.diagnostics.includes("ledger_operation_split_across_windows"));
    assert.equal(split.reconciliation, null);

    const corruptResult = result.executions["call_graph:corrupt"];
    assert.equal(corruptResult.correlation, "corrupt");
    assert.match(corruptResult.error, /missing_observation_outcome/);
    assert.equal(corruptResult.reconciliation, null);
    assert.equal(corruptResult.ledgerPortableBytes, null);
    assert.equal(corruptResult.recordCount, corrupt.length);
});

test("correlation preserves a real observed zero and distinguishes it from unobserved", () => {
    const ledgerRecords = recordsFor("a.ts", 100, "call_graph", "operation:zero");
    const result = correlateLedgerExecutions({
        executions: [
            {
                executionId: "call_graph:full", operation: "call_graph", kind: "full",
                observedDistinctFiles: 0, observedDistinctBytes: 0, ledgerRecords,
            },
            {
                executionId: "call_graph:warmup", operation: "call_graph", kind: "warm-up",
                observedDistinctFiles: null, observedDistinctBytes: null,
                ledgerRecords: recordsFor("a.ts", 100, "call_graph", "operation:warmup"),
            },
        ],
        allRecords: [...ledgerRecords, ...recordsFor("a.ts", 100, "call_graph", "operation:warmup")],
    });

    const zero = result.executions["call_graph:full"];
    assert.equal(zero.correlation, "matched");
    assert.equal(zero.reconciliation.observedDistinctFiles, 0);
    assert.equal(zero.reconciliation.observedDistinctBytes, 0);
    assert.equal(zero.reconciliation.fileDeltaLedgerMinusObserved, 1);
    assert.equal(zero.reconciliation.byteDeltaLedgerMinusObserved, 100);
    assert.ok(zero.reconciliation.flags.includes("ledger_files_exceed_observed_files"));

    const warmup = result.executions["call_graph:warmup"];
    assert.equal(warmup.correlation, "matched");
    assert.equal(warmup.reconciliation.observedDistinctFiles, null);
    assert.equal(warmup.reconciliation.fileDeltaLedgerMinusObserved, null);
    assert.equal(warmup.reconciliation.byteDeltaLedgerMinusObserved, null);
    assert.deepEqual(warmup.reconciliation.flags, []);
});
