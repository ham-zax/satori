import assert from "node:assert/strict";
import test from "node:test";
import { summarizeCancellationTiming } from "./cancellation-timing.mjs";

test("cancellation timing attributes reads to post-settle cleanup the old rule cannot see", () => {
    // Pre-repair harness sampled only at settle+500ms and settle+800ms and
    // asserted equality. Here reads continue 385ms past acknowledgement and
    // stop before the first delayed snapshot, so the old assertion passes
    // while 15 post-settle reads happened. The summarizer must surface them.
    const timing = summarizeCancellationTiming({
        cancel: true,
        dispatchedAtMs: 900,
        thresholdAtMs: 1000,
        thresholdDistinctFiles: 160,
        abortSentAtMs: 1005,
        settledAtMs: 1015,
        snapshots: [
            { label: "settle", atMs: 1016, distinctFiles: 160 },
            { label: "after", atMs: 1515, distinctFiles: 175 },
            { label: "final", atMs: 1815, distinctFiles: 175 },
        ],
    });

    assert.equal(timing.thresholdToAbortMs, 5);
    assert.equal(timing.abortToSettleMs, 10);
    assert.equal(timing.dispatchToSettleMs, 115);
    assert.equal(timing.readsAfterSettle, 15);
    assert.equal(timing.readsAfterSettleToFirstDelayedSnapshot, 15);
    assert.equal(timing.readsAfterThreshold, 15);
    assert.deepEqual(timing.snapshotCounts, { settle: 160, after: 175, final: 175 });
    assert.deepEqual(timing.anomalies, []);
});

test("cancellation timing reports zero post-settle reads when reads stop at acknowledgement", () => {
    const timing = summarizeCancellationTiming({
        cancel: true,
        thresholdAtMs: 1000,
        thresholdDistinctFiles: 160,
        abortSentAtMs: 1002,
        settledAtMs: 1009,
        snapshots: [
            { label: "settle", atMs: 1010, distinctFiles: 171 },
            { label: "after", atMs: 1509, distinctFiles: 171 },
            { label: "final", atMs: 1809, distinctFiles: 171 },
        ],
    });

    assert.equal(timing.abortToSettleMs, 7);
    assert.equal(timing.readsAfterSettle, 0);
    // 11 files landed between the threshold batch and acknowledgement; they
    // are post-threshold, not post-settle, and must not be conflated.
    assert.equal(timing.readsAfterThreshold, 11);
});

test("non-cancelled runs report null acknowledgement latency, not zero", () => {
    const timing = summarizeCancellationTiming({
        cancel: false,
        dispatchedAtMs: 0,
        settledAtMs: 5000,
        snapshots: [
            { label: "settle", atMs: 5001, distinctFiles: 900 },
            { label: "after", atMs: 5501, distinctFiles: 900 },
            { label: "final", atMs: 5801, distinctFiles: 900 },
        ],
    });

    assert.equal(timing.abortToSettleMs, null);
    assert.equal(timing.thresholdToAbortMs, null);
    assert.equal(timing.readsAfterSettle, 0);
    assert.equal(timing.dispatchToSettleMs, 5000);
});

test("cancellation timing flags impossible orderings instead of hiding them", () => {
    const timing = summarizeCancellationTiming({
        cancel: true,
        thresholdAtMs: 1000,
        abortSentAtMs: 900,
        settledAtMs: 950,
        snapshots: [
            { label: "settle", atMs: 951, distinctFiles: 170 },
            { label: "after", atMs: 1451, distinctFiles: 165 },
        ],
    });

    assert.ok(timing.anomalies.includes("abort_sent_before_threshold_observed"));
    assert.ok(timing.anomalies.includes("distinct_files_decreased:settle->after"));
    assert.throws(
        () => summarizeCancellationTiming({ cancel: true, settledAtMs: Number.NaN, snapshots: [] }),
        /cancellation_timing_invalid_settled_at_ms/,
    );
});

test("cancellation timing qualifies settlement, drain and lease release as distinct phases", () => {
    // Client settlement is local: the SDK client settles on the abort signal
    // and the transport intentionally suppresses the cancelled wire response,
    // so abortToSettleMs never proves the server stopped work or released its
    // publication lease. The summarizer must label that scope explicitly.
    const timing = summarizeCancellationTiming({
        cancel: true,
        thresholdAtMs: 1000,
        thresholdDistinctFiles: 160,
        abortSentAtMs: 1002,
        settledAtMs: 1009,
        snapshots: [
            { label: "settle", atMs: 1010, distinctFiles: 160 },
            { label: "after", atMs: 1509, distinctFiles: 160 },
            { label: "final", atMs: 1809, distinctFiles: 160 },
        ],
    });

    assert.equal(timing.settlementScope, "client_local");
    assert.equal(timing.serverDrain.status, "observed");
    assert.equal(timing.serverDrain.readsAfterSettle, 0);
    assert.equal(timing.leaseRelease.status, "unobserved");
    assert.equal(timing.leaseRelease.observedAtMs, null);
});

test("cancellation timing reports unobserved drain when no settle snapshot exists", () => {
    const timing = summarizeCancellationTiming({
        cancel: true,
        thresholdAtMs: 1000,
        abortSentAtMs: 1002,
        settledAtMs: 1009,
        snapshots: [{ label: "final", atMs: 1809, distinctFiles: 170 }],
    });

    assert.equal(timing.readsAfterSettle, null);
    assert.equal(timing.serverDrain.status, "unobserved");
    assert.equal(timing.serverDrain.readsAfterSettle, null);
    assert.equal(timing.leaseRelease.status, "unobserved");
});

test("non-cancelled timing never claims client-local settlement or lease evidence", () => {
    const timing = summarizeCancellationTiming({
        cancel: false,
        dispatchedAtMs: 0,
        settledAtMs: 5000,
        snapshots: [{ label: "settle", atMs: 5001, distinctFiles: 900 }],
    });

    assert.equal(timing.settlementScope, null);
    assert.equal(timing.serverDrain.status, "observed");
    assert.equal(timing.leaseRelease.status, "unobserved");
});
