import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
    assertNoChangeSyncPayload,
    buildCurrentVsLast,
    buildCurrentVsNative,
    readPreviousArtifact,
    writeArtifact,
} from "./satori-live-latency-benchmark.mjs";

test("live latency benchmark requires a proven no-change sync", () => {
    assert.doesNotThrow(() => assertNoChangeSyncPayload({
        status: "ok",
        syncStats: { added: 0, removed: 0, modified: 0 },
    }));
    assert.throws(
        () => assertNoChangeSyncPayload({
            status: "ok",
            syncStats: { added: 0, removed: 0, modified: 1 },
        }),
        /changed the index before measurement/,
    );
    assert.throws(
        () => assertNoChangeSyncPayload({ status: "ok" }),
        /did not return complete non-negative syncStats/,
    );
});

test("live latency benchmark stores artifacts and selects only the newest compatible prior run", () => {
    const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-latency-artifacts-"));
    const result = {
        satori: { semantic: { wallMs: 100, responseBytes: 50 } },
        native: { semantic: { wallMs: 10, responseBytes: 100 } },
        totals: {
            satori: { wallMs: 100, responseBytes: 50 },
            native: { wallMs: 10, responseBytes: 100 },
        },
    };
    try {
        const compatiblePath = writeArtifact(outputDir, {
            formatVersion: 1,
            benchmarkId: "satori-public-read-latency",
            recordedAt: "2026-07-14T00:00:00.000Z",
            mode: "comparison",
            workloadIdentity: "same-suite",
            result,
        }, "compatible");
        writeArtifact(outputDir, {
            formatVersion: 1,
            benchmarkId: "satori-public-read-latency",
            recordedAt: "2026-07-15T00:00:00.000Z",
            mode: "comparison",
            workloadIdentity: "different-suite",
            result,
        }, "incompatible");

        const previous = readPreviousArtifact(outputDir, "same-suite");
        assert.equal(previous?.artifactPath, compatiblePath);
        assert.equal(
            buildCurrentVsNative(result)?.workloads.semantic.wallMs.ratio,
            10,
        );
        assert.equal(
            buildCurrentVsLast("comparison", {
                ...result,
                satori: { semantic: { wallMs: 120, responseBytes: 50 } },
            }, result)?.satori.semantic.wallMs.changePercent,
            20,
        );
    } finally {
        fs.rmSync(outputDir, { recursive: true, force: true });
    }
});
