import assert from "node:assert/strict";
import test from "node:test";
import { renderDiscoveryText } from "./navigation-text-renderer.js";

test("compact discovery preserves source evidence, partial coverage and recovery handles", () => {
    const symbol = { file: "entry.ts", span: { startLine: 4 }, symbolId: "id", symbolLabel: "entry" };
    const input = Object.freeze({
        status: "ok", nextCursor: "cursor-2", coverage: { status: "partial" },
        references: [{ ...symbol, occurrenceKind: "identifier", lineText: "  entry()", evidenceClass: "current_source_text" }],
    });
    const refs = renderDiscoveryText("find_references", input)!;
    for (const term of ["entry.ts:4 entry()", "current_source_text", "partial", "cursor-2"]) assert.ok(refs.includes(term), term);
    const changes = renderDiscoveryText("detect_changes", {
        status: "ok", seeds: [symbol], indirectTestReferences: [{ ...symbol, sourceState: "stale", evidenceClass: "heuristic" }],
    })!;
    assert.match(changes, /stale/);
    assert.match(changes, /heuristic/);
    const trace = renderDiscoveryText("trace_path", {
        status: "ok", shortestPath: { nodes: [symbol, symbol], edges: [{kind: "CALLS", targetProofBacked: false}] },
    })!;
    assert.match(trace, /CALLS .unverified. -> entry.ts:4/);
    const overview = renderDiscoveryText("architecture_overview", {
        status: "ok", hotspots: [{...symbol, callerCount: 3}], entryCandidates: [{...symbol, outgoingCallCount: 5}],
    })!;
    assert.match(overview, /callers=3/);
    assert.match(overview, /outgoing=5/);
});

test("compact discovery preserves failure reasons and candidate locations without missing IDs", () => {
    const text = renderDiscoveryText("find_references", {status:"ambiguous", reason:"multiple matches",
        candidates:[{file:"a.ts", span:{startLine:4}, symbolLabel:"entry"}]});
    assert.match(text!, /ambiguous/);
    assert.match(text!, /multiple matches/);
    assert.match(text!, /a.ts:4 entry/);
    assert.doesNotMatch(text!, /undefined/);
});

test("compact architecture renders nested package evidence and coverage", () => {
    const text = renderDiscoveryText("architecture_overview", {status:"ok",
        cycles:[{areas:["src","test"], boundaryEdgeCount:2}],
        packageArchitecture:{packages:[{packageRoot:"src",name:"app",fileCount:2,symbolCount:4}],
            fanIn:[{packageRoot:"src",calls:5,imports:7}], cyclesTruncated:true},
        resolutionCoverage:{resolved:3}});
    assert.match(text!, /src.*test/);
    assert.match(text!, /app.*files=2/);
    assert.match(text!, /calls=5 imports=7/);
    assert.match(text!, /cyclesTruncated=true/);
    assert.match(text!, /resolved=3/);
    assert.doesNotMatch(text!, /[{}]|undefined/);
});
