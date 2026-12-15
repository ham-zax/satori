// Pure phase attribution for the batch-4 cancellation harness.
//
// The pre-instrumentation harness recorded only distinct-file counts at two
// fixed delays after the request settled (settle+500ms, settle+800ms) and
// asserted they were equal. That cannot distinguish three different latencies:
//   1. threshold -> abort sent        (harness/monitor reaction time)
//   2. abort sent -> request settled  (client acknowledgement latency)
//   3. settled -> reads actually stop (server cleanup / follow-up latency)
// Reads that stop before the first delayed snapshot are invisible to the old
// rule even when they happen hundreds of milliseconds after acknowledgement.
//
// This summarizer takes caller-stamped epoch-ms timestamps and monitor counts
// and attributes every count delta to exactly one phase. It makes no pass/fail
// decision: expectations in graph.mjs are unchanged. `null` means "not
// applicable or not observed", never zero.
//
// Phase qualification (verified in the integrated benchmark): the transport
// intentionally suppresses wire responses for cancelled requests, so the MCP
// client settles locally on its abort signal. abortToSettleMs is therefore
// client-local settlement only — it never proves the server stopped work,
// drained, or released its publication lease. Server work drain is observed
// separately as distinct files first seen after that local settlement
// (readsAfterSettle, bounded by snapshot cadence); FD counts in graph.mjs are
// fleeting-open samples and are not drain or lease evidence either. Actual
// publication lease release has no receipt in this harness: it is reported
// as unobserved until a qualification observes the server-side drain and a
// post-abort turnover reclaiming the old generation (see README.md).

function requireFiniteMs(value, field) {
    if (value !== null && value !== undefined && !Number.isFinite(value)) {
        throw new TypeError(`cancellation_timing_invalid_${field}`);
    }
}

export function summarizeCancellationTiming(input) {
    const {
        cancel,
        dispatchedAtMs = null,
        thresholdAtMs = null,
        thresholdDistinctFiles = null,
        abortSentAtMs = null,
        settledAtMs = null,
        snapshots = [],
    } = input;

    requireFiniteMs(dispatchedAtMs, "dispatched_at_ms");
    requireFiniteMs(thresholdAtMs, "threshold_at_ms");
    requireFiniteMs(abortSentAtMs, "abort_sent_at_ms");
    requireFiniteMs(settledAtMs, "settled_at_ms");
    for (const snapshot of snapshots) {
        requireFiniteMs(snapshot.atMs, "snapshot_at_ms");
        if (!Number.isSafeInteger(snapshot.distinctFiles) || snapshot.distinctFiles < 0) {
            throw new TypeError("cancellation_timing_invalid_snapshot_distinct_files");
        }
    }

    const delta = (fromMs, toMs) => (
        fromMs === null || fromMs === undefined || toMs === null || toMs === undefined
            ? null
            : toMs - fromMs
    );
    const countAtLabel = (label) => snapshots.find((s) => s.label === label)?.distinctFiles ?? null;
    const settleCount = countAtLabel("settle");
    const finalCount = snapshots.length ? snapshots[snapshots.length - 1].distinctFiles : null;

    const anomalies = [];
    if (cancel && abortSentAtMs !== null && settledAtMs !== null && settledAtMs < abortSentAtMs) {
        anomalies.push("settled_before_abort_sent");
    }
    if (thresholdAtMs !== null && abortSentAtMs !== null && abortSentAtMs < thresholdAtMs) {
        anomalies.push("abort_sent_before_threshold_observed");
    }
    for (let i = 1; i < snapshots.length; i += 1) {
        if (snapshots[i].distinctFiles < snapshots[i - 1].distinctFiles) {
            anomalies.push(`distinct_files_decreased:${snapshots[i - 1].label}->${snapshots[i].label}`);
        }
    }

    const readsAfterSettle = (
        settleCount !== null && finalCount !== null ? finalCount - settleCount : null
    );
    return {
        // Harness reaction: monitor threshold line -> AbortController.abort().
        thresholdToAbortMs: delta(thresholdAtMs, abortSentAtMs),
        // Client-local settlement: abort() -> the client promise settles on
        // its own signal. The cancelled wire response is suppressed by
        // design, so this is not a server acknowledgement.
        abortToSettleMs: cancel ? delta(abortSentAtMs, settledAtMs) : null,
        settlementScope: cancel ? "client_local" : null,
        dispatchToSettleMs: delta(dispatchedAtMs, settledAtMs),
        // Distinct files first observed after the threshold line. Includes any
        // reads between the threshold batch and abort() landing server-side;
        // the abort-time count is not separately observable from the monitor,
        // so this is an upper bound on post-abort reads, labelled as such.
        readsAfterThreshold: (
            thresholdDistinctFiles !== null && finalCount !== null
                ? finalCount - thresholdDistinctFiles
                : null
        ),
        // Distinct files first observed after the client locally settled.
        // >0 means the server kept reading during cleanup; how long that took
        // is bounded by the snapshot cadence in graph.mjs.
        readsAfterSettle,
        serverDrain: {
            status: readsAfterSettle === null ? "unobserved" : "observed",
            readsAfterSettle,
        },
        // No facility reachable from this harness receipts publication lease
        // release (the lease refcount is server-memory only). Client
        // settlement and FD polling must never be reported as this event.
        leaseRelease: { status: "unobserved", observedAtMs: null },
        readsAfterSettleToFirstDelayedSnapshot: (
            settleCount !== null && countAtLabel("after") !== null
                ? countAtLabel("after") - settleCount
                : null
        ),
        snapshotCounts: Object.fromEntries(snapshots.map((s) => [s.label, s.distinctFiles])),
        anomalies,
    };
}
