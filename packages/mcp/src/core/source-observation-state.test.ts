import assert from "node:assert/strict";
import test from "node:test";
import { SourceObservationState } from "./source-observation-state.js";
import type { WatcherBootstrapCapture } from "./sync.js";

test("full-index handoff rechecks mutation ownership after asynchronous source parity ACK", async () => {
    let validMutation = true;
    let startAck!: () => void;
    const ackStarted = new Promise<void>(resolve => { startAck = resolve; });
    let finishAck!: () => void;
    const ack = new Promise<void>(resolve => { finishAck = resolve; });
    const state = new SourceObservationState({
        assertMutationCurrent: () => { if (!validMutation) throw new Error("superseded mutation"); },
        hasCurrentWatcherCapture: () => true,
        coverWatcherObservation: async () => { startAck(); await ack; },
        inspectSourceFreshnessCheckpoint: async () => ({
            status: "valid", publicationId: "publication-1", observationToken: "observation",
        }) as never,
        getCurrentPublicationSourceObservation: () => "observation",
        isPreparedReadAvailable: () => true,
    });
    state.beginHandoff("/repo", { publicationId: "publication-1" });
    const completing = state.completeHandoff("/repo", {
        publicationId: "publication-1", checkpointObservation: "observation",
        capture: { canonicalRoot: "/repo", watcherGeneration: 1, observedEventEpoch: 1, candidatePolicyHash: "policy" } as WatcherBootstrapCapture,
    });
    await ackStarted;
    state.beginHandoff("/repo", { publicationId: "publication-2" });
    validMutation = false;
    finishAck();
    await assert.rejects(completing, /superseded mutation/);
    assert.equal(state.exportCheckpoint("/repo").handoffBarrier?.publicationId, "publication-2");
});
