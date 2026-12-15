// External reconciliation of the product source-I/O ledger against the
// inotify monitor's observed reads. Diagnostic only: it never feeds scoring.
//
// The monitor (observe-reads.py) knows distinct files touched and, when the
// navigation manifest carries sizes, their summed bytes (assuming whole-file
// reads, which the bulk scan paths do). The product ledger
// (evals/agent-discovery/source-ledger.mjs summarizeSourceLedger) knows
// observations, read operations and portable bytes. Neither is ground truth
// alone:
//   - ledger < observed  => reads the ledger never recorded (uninstrumented
//     reader paths) or partial reads;
//   - ledger > observed  => genuine rereads (new readIds), reused-evidence
//     accounting, or phantom observations recorded over in-memory buffers
//     with no corresponding read.
// Flags name the direction only; cause attribution needs the emitter-side
// handoff noted in README.md. `null` inputs/fields mean "not observed".

import { summarizeSourceLedger } from "../agent-discovery/source-ledger.mjs";

export function reconcileSourceLedger({ observedDistinctFiles = null, observedDistinctBytes = null, ledgerSummary }) {
    if (!ledgerSummary || ledgerSummary.status !== "measured") {
        throw new TypeError("ledger_reconcile_requires_measured_summary");
    }
    const ledgerDistinctFiles = new Set(
        ledgerSummary.io.coverageByObservation.map((entry) => entry.relativeFile),
    ).size;
    const ledgerBytes = ledgerSummary.io.portableBytesObtained;
    const flags = [];

    if (observedDistinctFiles !== null && ledgerDistinctFiles < observedDistinctFiles) {
        flags.push("ledger_missing_observed_files");
    }
    if (observedDistinctFiles !== null && ledgerDistinctFiles > observedDistinctFiles) {
        flags.push("ledger_files_exceed_observed_files");
    }
    if (observedDistinctBytes !== null && ledgerBytes < observedDistinctBytes) {
        flags.push("ledger_bytes_below_observed_distinct_bytes");
    }
    if (observedDistinctBytes !== null && ledgerBytes > observedDistinctBytes) {
        flags.push("ledger_bytes_exceed_observed_distinct_bytes");
    }

    return {
        observedDistinctFiles,
        observedDistinctBytes,
        ledgerDistinctFiles,
        ledgerFilesOpened: ledgerSummary.workload.filesOpened,
        ledgerReadOperations: ledgerSummary.io.readOperations,
        ledgerPortableBytes: ledgerBytes,
        ledgerUniqueBytesCovered: ledgerSummary.io.uniqueBytesCovered,
        ledgerProcessingBytes: ledgerSummary.processing.inputBytesProcessed,
        fileDeltaLedgerMinusObserved: (
            observedDistinctFiles === null ? null : ledgerDistinctFiles - observedDistinctFiles
        ),
        byteDeltaLedgerMinusObserved: (
            observedDistinctBytes === null ? null : ledgerBytes - observedDistinctBytes
        ),
        flags,
    };
}

// Per-execution correlation. A ledger scope belongs to exactly one MCP tool
// call: the product wraps each invocation in one source-measurement
// operation and flushes its buffered records once, when that call exits
// server-side. The harness therefore slices the append-only ledger file by
// byte window around each observed execution and may attribute a slice to
// that execution only when the window contains exactly one operationId,
// that operationId appears in no other window, the operation name matches,
// and no record for it landed outside the window. Anything else is reported
// as unmatched/ambiguous/corrupt with diagnostics — never guessed. Ledger
// scopes outside every window (warm-up, lookup, reindex) are enumerated as
// unmatched operations with no observed comparison. `null` ledger evidence
// means unobserved, never zero; an observed 0 stays 0.
export function correlateLedgerExecutions({ executions, allRecords = null }) {
    const seenIds = new Set();
    for (const execution of executions) {
        if (!execution.executionId || !execution.operation) {
            throw new TypeError("ledger_correlation_requires_execution_id_and_operation");
        }
        if (seenIds.has(execution.executionId)) {
            throw new TypeError(`ledger_correlation_duplicate_execution:${execution.executionId}`);
        }
        seenIds.add(execution.executionId);
    }

    const windowOwners = new Map(); // operationId -> Set<executionId>
    for (const execution of executions) {
        for (const record of execution.ledgerRecords ?? []) {
            const owners = windowOwners.get(record.operationId) ?? new Set();
            owners.add(execution.executionId);
            windowOwners.set(record.operationId, owners);
        }
    }
    const totalByOperation = new Map();
    for (const record of allRecords ?? []) {
        totalByOperation.set(record.operationId, (totalByOperation.get(record.operationId) ?? 0) + 1);
    }

    const claimedOperationIds = new Set(windowOwners.keys());
    const results = {};
    for (const execution of executions) {
        const base = {
            executionId: execution.executionId,
            operation: execution.operation,
            kind: execution.kind ?? null,
            observedDistinctFiles: execution.observedDistinctFiles ?? null,
            observedDistinctBytes: execution.observedDistinctBytes ?? null,
            operationId: null,
            operationIds: [],
            correlation: "unobserved",
            diagnostics: [],
            reconciliation: null,
            ledgerPortableBytes: null,
            recordCount: 0,
        };
        if (execution.ledgerRecords === null || execution.ledgerRecords === undefined) {
            base.diagnostics.push("ledger_not_captured_for_execution");
            results[execution.executionId] = base;
            continue;
        }
        const records = execution.ledgerRecords;
        base.recordCount = records.length;
        if (execution.ledgerSliceIncomplete) {
            base.correlation = "ambiguous";
            base.diagnostics.push("ledger_slice_incomplete");
            results[execution.executionId] = base;
            continue;
        }
        if (records.length === 0) {
            base.correlation = "unmatched";
            base.diagnostics.push("ledger_no_records_in_execution_window");
            results[execution.executionId] = base;
            continue;
        }
        const byOperationId = new Map();
        for (const record of records) {
            const group = byOperationId.get(record.operationId) ?? { operation: record.operation, records: [] };
            group.records.push(record);
            byOperationId.set(record.operationId, group);
        }
        base.operationIds = [...byOperationId.keys()];
        if (byOperationId.size > 1) {
            base.correlation = "ambiguous";
            base.diagnostics.push("ledger_multiple_operations_in_execution_window");
            results[execution.executionId] = base;
            continue;
        }
        const [operationId, group] = [...byOperationId.entries()][0];
        base.operationId = operationId;
        if (group.operation !== execution.operation) {
            base.correlation = "unmatched";
            base.diagnostics.push("ledger_operation_mismatch");
            results[execution.executionId] = base;
            continue;
        }
        if (windowOwners.get(operationId).size > 1) {
            base.correlation = "ambiguous";
            base.diagnostics.push("ledger_operation_in_multiple_execution_windows");
            results[execution.executionId] = base;
            continue;
        }
        if (allRecords !== null && (totalByOperation.get(operationId) ?? 0) !== group.records.length) {
            base.correlation = "ambiguous";
            base.diagnostics.push("ledger_operation_split_across_windows");
            results[execution.executionId] = base;
            continue;
        }
        try {
            const summary = summarizeSourceLedger(group.records);
            base.correlation = "matched";
            base.ledgerPortableBytes = summary.io.portableBytesObtained;
            base.reconciliation = reconcileSourceLedger({
                observedDistinctFiles: base.observedDistinctFiles,
                observedDistinctBytes: base.observedDistinctBytes,
                ledgerSummary: summary,
            });
        } catch (error) {
            base.correlation = "corrupt";
            base.error = String(error);
            base.diagnostics.push("ledger_summary_corrupt");
        }
        results[execution.executionId] = base;
    }

    const unmatchedByOperation = new Map();
    for (const record of allRecords ?? []) {
        if (claimedOperationIds.has(record.operationId)) continue;
        const group = unmatchedByOperation.get(record.operationId)
            ?? { operationId: record.operationId, operation: record.operation, recordCount: 0 };
        group.recordCount += 1;
        unmatchedByOperation.set(record.operationId, group);
    }
    const unmatchedLedgerOperations = [...unmatchedByOperation.values()]
        .sort((left, right) => (left.operationId < right.operationId ? -1 : 1));
    for (const entry of unmatchedLedgerOperations) {
        const group = (allRecords ?? []).filter((record) => record.operationId === entry.operationId);
        try {
            summarizeSourceLedger(group);
            entry.status = "measured";
        } catch (error) {
            entry.status = "corrupt";
            entry.error = String(error);
        }
    }

    return { executions: results, unmatchedLedgerOperations };
}
