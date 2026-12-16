import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { findReferencesInputSchema } from "../tools/find_references.js";
import { readFileTool } from "../tools/read_file.js";
import type { ToolContext } from "../tools/types.js";
import { graphRecovery, outlineRecovery } from "./navigation-recovery.js";
import { createSessionWorkspacePolicy } from "./session-workspace-policy.js";
import { ToolResponseBuilders } from "./tool-response-builders.js";
import { renderSearchResponseText } from "./search-text-renderer.js";
import type { CallGraphResponseEnvelope, FileOutlineResponseEnvelope } from "./search-types.js";

test("outline recovery can be executed verbatim without Git or a finished index and respects ignore rules", async t => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "outline-recovery-")));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const ctx = {
        workspacePolicy: createSessionWorkspacePolicy({ roots: [root], homeDirectory: os.homedir(), stateRoot: path.join(root, ".state") }),
        context: { listCurrentPublications: () => [] },
        mutationRuntime: { listActiveMutations: () => [{ action: "create", canonicalRoot: root }] },
    } as unknown as ToolContext;
    const payload: FileOutlineResponseEnvelope = {
        status: "not_ready", reason: "indexing", path: root, file: "data.csv", outline: null, hasMore: false,
    };
    fs.writeFileSync(path.join(root, payload.file), "name,value\nitem,42\n");
    assert.equal(outlineRecovery(payload, path.join(root, "child")).recommendedNextAction, undefined);
    const action = outlineRecovery(payload).recommendedNextAction!;
    assert.equal(action.tool, "read_file");
    const read = await readFileTool.execute(action.args, ctx);
    assert.match(read.content[0].text, /item,42/);
    fs.writeFileSync(path.join(root, ".satoriignore"), "data.csv\n");
    const denied = await readFileTool.execute(action.args, ctx);
    assert.equal(denied.isError, true);
    assert.doesNotMatch(denied.content[0].text, /item,42|rg -n/);
    assert.equal(outlineRecovery({ ...payload, file: "../outside" }).recommendedNextAction, undefined);
});

test("unsupported graph evidence offers reference recovery without fabricating callers", () => {
    const payload: CallGraphResponseEnvelope = {
        status: "unsupported", supported: false, reason: "unsupported_language",
        path: "/repo", symbolRef: { file: "entry.txt", symbolId: "run-id" }, nodes: [], edges: [], notes: [],
    };
    assert.equal(graphRecovery(payload, "/repo/child").hints?.findReferences, undefined);
    const result = graphRecovery(payload);
    assert.match(result.message!, /find_references.*search_codebase.*read_file/);
    assert.equal(result.edges, payload.edges);
    const hint = result.hints!.findReferences as { tool: string; args: unknown };
    assert.equal(hint.tool, "find_references");
    assert.equal(findReferencesInputSchema.parse(hint.args).symbolRef.symbolId, "run-id");
    const success = { ...payload, status: "ok" as const, supported: true, reason: undefined };
    assert.equal(graphRecovery(success), success);
});

test("backend failure preserves diagnostic codes and recovery in JSON and text", () => {
    const builders = new ToolResponseBuilders({} as ConstructorParameters<typeof ToolResponseBuilders>[0]);
    const context = { path: "/repo", query: "owner", groupBy: "symbol", resultMode: "grouped", scope: "runtime", limit: 5 } as const;
    const diagnostic = { code: "UNAVAILABLE", message: "Offline." };
    for (const payload of [builders.buildEmbeddingProviderSearchPayload(diagnostic, context),
        builders.buildVectorBackendSearchPayload(diagnostic, context)]) {
        assert.equal(payload.code, diagnostic.code);
        assert.match(payload.message!, /Offline.*read_file/);
        assert.match(renderSearchResponseText(payload), /read_file.*rg -n/);
    }
});

test("compact graph keeps edge direction, stale warnings and evidence cursors", async () => {
    const { renderGraphText } = await import("./navigation-text-renderer.js");
    const text = renderGraphText({
        status: "ok", supported: true, path: "/repo", symbolRef: { file: "a.ts", symbolId: "target" },
        nodes: ["target", "caller"].map(symbolId => ({
            symbolId, symbolLabel: symbolId, language: "typescript", file: "a.ts",
            span: { startLine: 1, endLine: 2 }, freshness: { sourceState: "stale" },
        })),
        edges: [{ srcSymbolId: "caller", dstSymbolId: "target", kind: "call", confidence: 0.95,
            site: { file: "a.ts", startLine: 8 } }],
        constructCoverage: [{
            construct: "direct_call", status: "partial", observedCount: 3, resolvedCount: 1,
            ambiguousCount: 0, unresolvedCount: 2, unsupportedCount: 0, gapCount: 2,
            providers: [], gapSpans: [], gapsTruncated: true, conflictingCandidateCount: 0,
            conflictingCandidates: [], conflictingCandidatesTruncated: false,
        }],
        notes: [], warnings: ["stale source"], hints: { nextPage: { args: { cursor: "opaque-token" } } },
    } as CallGraphResponseEnvelope);
    assert.match(text, /#2 -> #1 call a.ts:L8 confidence=0.95/);
    assert.match(text, /source=stale/);
    assert.match(text, /direct_call partial resolved=1\/3 .*unresolved=2.*gaps=2/);
    assert.match(text, /stale source/);
    assert.match(text, /opaque-token/);
});
