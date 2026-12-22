import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type {
    CallGraphEdgeResult,
    CallGraphNodeResult,
    CallGraphResponseEnvelope,
    FileOutlineResponseEnvelope,
} from "./search-types.js";
import { DETECT_CHANGES_RESPONSE_MAX_UTF8_BYTES, DETECT_CHANGES_REVISION_RESERVED_BYTES, detectChangeImpact } from "./change-impact.js";

function node(symbolId: string, file: string): CallGraphNodeResult {
    return {
        symbolId,
        symbolLabel: `function ${symbolId}()`,
        file,
        language: "typescript",
        span: { startLine: 1, endLine: 4 },
    };
}

for (const publishedFile of ["a.ts", "b.ts"]) {
    test(`detect_changes identifies mixed span bases when ${publishedFile} uses published symbols`, async (t) => {
        const repo = fs.mkdtempSync(path.join(os.tmpdir(), "satori-impact-mixed-"));
        t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
        const base = "export function seed() {\n  return 1;\n}\n";
        execFileSync("git", ["init", "-q"], { cwd: repo });
        for (const file of ["a.ts", "b.ts"]) fs.writeFileSync(path.join(repo, file), base);
        execFileSync("git", ["add", "."], { cwd: repo });
        execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "base"], { cwd: repo });
        for (const file of ["a.ts", "b.ts"]) fs.writeFileSync(path.join(repo, file), base.replace("return 1", "return 2"));
        const result = await detectChangeImpact({ path: repo, codebaseRoot: repo, baseRef: "HEAD", depth: 1, limit: 20 }, {
            outline: async (file, bytes) => {
                if (file === publishedFile && bytes === undefined) return {
                    status: "requires_reindex", reason: "stale_symbol_ref", path: repo, file, outline: null, hasMore: false,
                };
                if (file === publishedFile) assert.deepEqual(bytes, Buffer.from(base));
                else assert.equal(bytes, undefined);
                return {
                    status: "ok", path: repo, file, outline: { symbols: [{ ...node(file, file), kind: "function" }] }, hasMore: false,
                } as FileOutlineResponseEnvelope;
            },
            callers: async (_root, seed, bytes) => {
                assert.deepEqual(bytes, seed.file === publishedFile ? Buffer.from(base) : undefined);
                return { status: "ok", path: repo, symbolRef: { file: seed.file, symbolId: seed.symbolId },
                    supported: true, nodes: [seed], edges: [], notes: [], exactReferences: [],
                } as unknown as CallGraphResponseEnvelope;
            },
        });
        assert.deepEqual(result.seeds.map(seed => ({ file: seed.file, spanBasis: seed.spanBasis })), [
            { file: "a.ts", spanBasis: publishedFile === "a.ts" ? "published" : "current" },
            { file: "b.ts", spanBasis: publishedFile === "b.ts" ? "published" : "current" },
        ]);
        assert.ok(result.warnings.includes("IMPACT_MIXED_SYMBOL_SPANS"));
        assert.ok(result.warnings.includes("IMPACT_PUBLISHED_SPANS"));
        assert.equal(result.warnings.includes("IMPACT_CURRENT_SYMBOLS_ONLY"), false);
    });
}

test("detect_changes on a subdirectory keys files by the indexed root and limits the diff to it", async (t) => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "satori-impact-subdir-"));
    t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
    const base = "export function seed() {\n  return 1;\n}\n";
    execFileSync("git", ["init", "-q"], { cwd: repo });
    fs.mkdirSync(path.join(repo, "pkg"));
    for (const file of ["pkg/a.ts", "other.ts"]) fs.writeFileSync(path.join(repo, file), base);
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "base"], { cwd: repo });
    for (const file of ["pkg/a.ts", "other.ts"]) fs.writeFileSync(path.join(repo, file), base.replace("return 1", "return 2"));

    const outlined: string[] = [];
    const result = await detectChangeImpact({ path: path.join(repo, "pkg"), codebaseRoot: repo, baseRef: "HEAD", depth: 1, limit: 20 }, {
        // Like file_outline: `file` is relative to the indexed root, and only
        // the published (base) bytes match the registry.
        outline: async (file, bytes) => {
            outlined.push(file);
            if (file !== "pkg/a.ts") return { status: "not_found", path: repo, file, outline: null, hasMore: false } as FileOutlineResponseEnvelope;
            if (bytes === undefined) return {
                status: "requires_reindex", reason: "stale_symbol_ref", path: repo, file, outline: null, hasMore: false,
            };
            assert.deepEqual(bytes, Buffer.from(base));
            return {
                status: "ok", path: repo, file, outline: { symbols: [{ ...node("seed", file), kind: "function" }] }, hasMore: false,
            } as FileOutlineResponseEnvelope;
        },
        callers: async (_root, seed, bytes) => {
            assert.deepEqual(bytes, Buffer.from(base));
            return { status: "ok", path: repo, symbolRef: { file: seed.file, symbolId: seed.symbolId },
                supported: true, nodes: [seed], edges: [], notes: [], exactReferences: [],
            } as unknown as CallGraphResponseEnvelope;
        },
    });
    assert.deepEqual([...new Set(outlined)], ["pkg/a.ts"]);
    assert.deepEqual(result.unavailableFiles, []);
    assert.deepEqual(result.seeds.map(seed => ({ file: seed.file, spanBasis: seed.spanBasis })), [
        { file: "pkg/a.ts", spanBasis: "published" },
    ]);
});

test("detect_changes distinguishes seed/direct/transitive impact and retains causal paths", async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "satori-impact-f2-"));
    try {
        execFileSync("git", ["init", "-q"], { cwd: repo });
        execFileSync("git", ["config", "user.email", "fixture@example.invalid"], { cwd: repo });
        execFileSync("git", ["config", "user.name", "Fixture"], { cwd: repo });
        fs.mkdirSync(path.join(repo, "packages/core/src"), { recursive: true });
        fs.writeFileSync(path.join(repo, "packages/core/src/seed.ts"), "export function seed() {\n  return 1;\n}\n");
        execFileSync("git", ["add", "."], { cwd: repo });
        execFileSync("git", ["commit", "-qm", "base"], { cwd: repo });
        fs.writeFileSync(path.join(repo, "packages/core/src/seed.ts"), "export function seed() {\n  return 2;\n}\n");

        const seed = node("seed", "packages/core/src/seed.ts");
        const direct = node("direct", "packages/core/src/direct.ts");
        const transitive = node("transitive", "packages/app/src/transitive.ts");
        const result = await detectChangeImpact({
            path: repo,
            codebaseRoot: repo,
            baseRef: "HEAD",
            depth: 3,
            limit: 20,
        }, {
            outline: async () => ({
                status: "ok",
                path: repo,
                file: seed.file,
                outline: {
                    symbols: [{
                        symbolId: seed.symbolId,
                        symbolLabel: seed.symbolLabel!,
                        kind: "function",
                        language: seed.language,
                        file: seed.file,
                        span: seed.span,
                    }],
                },
                hasMore: false,
            } as FileOutlineResponseEnvelope),
            callers: async () => ({
                status: "ok",
                path: repo,
                symbolRef: { file: seed.file, symbolId: seed.symbolId },
                supported: true,
                direction: "callers",
                depth: 3,
                limit: 20,
                nodes: [seed, direct, transitive],
                edges: [{
                    srcSymbolId: direct.symbolId,
                    dstSymbolId: seed.symbolId,
                    kind: "call",
                    site: { file: direct.file, startLine: 2 },
                    confidence: 1,
                    resolutionAuthority: "direct_binding",
                }, {
                    srcSymbolId: transitive.symbolId,
                    dstSymbolId: direct.symbolId,
                    kind: "call",
                    site: { file: transitive.file, startLine: 2 },
                    confidence: 1,
                    resolutionAuthority: "direct_binding",
                }],
                notes: [],
                exactReferences: [{
                    relationship: "caller",
                    matchKind: "candidate_target",
                    decision: "ambiguous",
                    resolutionAuthority: "origin_flow",
                    construct: "typed_member_call",
                    providerId: "fixture",
                    providerVersion: "1",
                    sourceSymbolId: "uncertain",
                    sourceSymbolLabel: "function uncertain()",
                    calleeName: "seed",
                    calleeText: "service.seed()",
                    site: { file: "packages/other/src/uncertain.ts", startLine: 7, endLine: 7 },
                    candidates: [],
                }],
            } as unknown as CallGraphResponseEnvelope),
        });

        assert.equal(result.seeds[0]?.impactClass, "seed");
        assert.equal(result.seeds[0]?.distance, 0);
        assert.deepEqual(result.impacted.map((item) => [item.symbolId, item.impactClass, item.evidenceClass, item.distance]), [
            ["direct", "direct", "proof_backed", 1],
            ["transitive", "transitive", "proof_backed", 2],
        ]);
        assert.deepEqual(result.impacted[1]?.causalPath.map((edge) => [
            edge.callerSymbolId,
            edge.calleeSymbolId,
            edge.strategy,
            edge.confidence,
            edge.resolutionAuthority,
        ]), [
            ["direct", "seed", "rule", 1, "direct_binding"],
            ["transitive", "direct", "rule", 1, "direct_binding"],
        ]);
        assert.equal(result.uncertainCallReferences.length, 1);
        assert.equal(result.impacted.some((item) => item.symbolId === "uncertain"), false);
        assert.ok(result.areaImpact.some((row) => (
            row.area === "packages/core"
            && row.seedCount === 1
            && row.directCount === 1
            && row.proofBackedDirectCount === 1
            && row.heuristicDirectCount === 0
        )));
        assert.ok(result.areaImpact.some((row) => (
            row.area === "packages/app"
            && row.transitiveCount === 1
            && row.proofBackedTransitiveCount === 1
            && row.heuristicTransitiveCount === 0
        )));
        assert.ok(result.completeness.reasons.includes("depth_bound"));
        assert.ok(result.completeness.reasons.includes("uncertain_references"));
        assert.equal(result.completeness.exhaustive, false);
        assert.ok(result.warnings.includes("IMPACT_CURRENT_SYMBOLS_ONLY"));
        assert.ok(result.seeds.every(seed => seed.spanBasis === "current"));
        assert.equal(result.warnings.includes("IMPACT_PUBLISHED_SPANS"), false);
    } finally {
        fs.rmSync(repo, { recursive: true, force: true });
    }
});

test("detect_changes separates proof-backed and heuristic impact and deterministically prefers proof at equal distance", async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "satori-impact-r3-"));
    try {
        execFileSync("git", ["init", "-q"], { cwd: repo });
        execFileSync("git", ["config", "user.email", "fixture@example.invalid"], { cwd: repo });
        execFileSync("git", ["config", "user.name", "Fixture"], { cwd: repo });
        fs.mkdirSync(path.join(repo, "packages/core/src"), { recursive: true });
        fs.writeFileSync(path.join(repo, "packages/core/src/seed.ts"), "export function seed() {\n  return 1;\n}\n");
        execFileSync("git", ["add", "."], { cwd: repo });
        execFileSync("git", ["commit", "-qm", "base"], { cwd: repo });
        fs.writeFileSync(path.join(repo, "packages/core/src/seed.ts"), "export function seed() {\n  return 2;\n}\n");

        const seed = node("seed", "packages/core/src/seed.ts");
        const heuristicDirect = node("a-heuristic-direct", "packages/heuristic/src/direct.ts");
        const proofDirect = node("z-proof-direct", "packages/proof/src/direct.ts");
        const heuristicTransitive = node("heuristic-transitive", "packages/heuristic/src/transitive.ts");
        const proofTransitive = node("proof-transitive", "packages/proof/src/transitive.ts");
        const mixed = node("mixed", "packages/mixed/src/mixed.ts");
        const mixedUpstream = node("mixed-upstream", "packages/mixed/src/upstream.ts");
        const edges: CallGraphEdgeResult[] = [{
            srcSymbolId: heuristicDirect.symbolId,
            dstSymbolId: seed.symbolId,
            kind: "call",
            site: { file: heuristicDirect.file, startLine: 2 },
            strategy: "heuristic",
            confidence: 0.95,
        }, {
            srcSymbolId: proofDirect.symbolId,
            dstSymbolId: seed.symbolId,
            kind: "call",
            site: { file: proofDirect.file, startLine: 2 },
            strategy: "rule",
            confidence: 1,
            resolutionAuthority: "direct_binding",
        }, {
            srcSymbolId: heuristicTransitive.symbolId,
            dstSymbolId: heuristicDirect.symbolId,
            kind: "call",
            site: { file: heuristicTransitive.file, startLine: 3 },
            strategy: "heuristic",
            confidence: 0.9,
        }, {
            srcSymbolId: proofTransitive.symbolId,
            dstSymbolId: proofDirect.symbolId,
            kind: "call",
            site: { file: proofTransitive.file, startLine: 3 },
            strategy: "rule",
            confidence: 0.9,
            resolutionAuthority: "origin_flow",
        }, {
            srcSymbolId: mixed.symbolId,
            dstSymbolId: heuristicDirect.symbolId,
            kind: "call",
            site: { file: mixed.file, startLine: 4 },
            strategy: "heuristic",
            confidence: 0.88,
        }, {
            srcSymbolId: mixed.symbolId,
            dstSymbolId: proofDirect.symbolId,
            kind: "call",
            site: { file: mixed.file, startLine: 5 },
            strategy: "rule",
            confidence: 0.99,
            resolutionAuthority: "direct_binding",
        }, {
            srcSymbolId: mixedUpstream.symbolId,
            dstSymbolId: mixed.symbolId,
            kind: "call",
            site: { file: mixedUpstream.file, startLine: 6 },
            strategy: "rule",
            confidence: 1,
            resolutionAuthority: "direct_binding",
        }];
        const runImpact = async (graphEdges: CallGraphEdgeResult[]) => detectChangeImpact({
            path: repo,
            codebaseRoot: repo,
            baseRef: "HEAD",
            depth: 3,
            limit: 20,
        }, {
            outline: async () => ({
                status: "ok",
                path: repo,
                file: seed.file,
                outline: {
                    symbols: [{
                        symbolId: seed.symbolId,
                        symbolLabel: seed.symbolLabel!,
                        kind: "function",
                        language: seed.language,
                        file: seed.file,
                        span: seed.span,
                    }],
                },
                hasMore: false,
            } as FileOutlineResponseEnvelope),
            callers: async () => ({
                status: "ok",
                path: repo,
                symbolRef: { file: seed.file, symbolId: seed.symbolId },
                supported: true,
                direction: "callers",
                depth: 3,
                limit: 20,
                nodes: [seed, heuristicDirect, proofDirect, heuristicTransitive, proofTransitive, mixed, mixedUpstream],
                edges: graphEdges,
                notes: [],
                exactReferences: [{
                    relationship: "caller",
                    matchKind: "candidate_target",
                    decision: "ambiguous",
                    resolutionAuthority: "ambiguous",
                    construct: "typed_member_call",
                    providerId: "fixture",
                    providerVersion: "1",
                    sourceSymbolId: "uncertain",
                    sourceSymbolLabel: "function uncertain()",
                    calleeName: "seed",
                    calleeText: "service.seed()",
                    site: { file: "packages/uncertain/src/caller.ts", startLine: 7, endLine: 7 },
                    candidates: [],
                }],
            } as unknown as CallGraphResponseEnvelope),
        });
        const result = await runImpact(edges);
        const reversedResult = await runImpact([...edges].reverse());

        const byId = new Map(result.impacted.map((item) => [item.symbolId, item]));
        assert.equal(byId.get(proofDirect.symbolId)?.evidenceClass, "proof_backed");
        assert.equal(byId.get(heuristicDirect.symbolId)?.evidenceClass, "heuristic");
        assert.equal(byId.get(proofTransitive.symbolId)?.evidenceClass, "proof_backed");
        assert.equal(byId.get(heuristicTransitive.symbolId)?.evidenceClass, "heuristic");

        const proofPath = byId.get(proofTransitive.symbolId)?.causalPath ?? [];
        assert.deepEqual(proofPath.map((edge) => [edge.strategy, edge.confidence, edge.resolutionAuthority]), [
            ["rule", 1, "direct_binding"],
            ["rule", 0.9, "origin_flow"],
        ]);
        const heuristicPath = byId.get(heuristicTransitive.symbolId)?.causalPath ?? [];
        assert.deepEqual(heuristicPath.map((edge) => [edge.strategy, edge.confidence, edge.resolutionAuthority]), [
            ["heuristic", 0.95, undefined],
            ["heuristic", 0.9, undefined],
        ]);

        const mixedImpact = byId.get(mixed.symbolId);
        assert.equal(mixedImpact?.distance, 2);
        assert.equal(mixedImpact?.evidenceClass, "proof_backed");
        assert.deepEqual(mixedImpact?.causalPath.map((edge) => edge.calleeSymbolId), [
            seed.symbolId,
            proofDirect.symbolId,
        ]);
        const mixedUpstreamImpact = byId.get(mixedUpstream.symbolId);
        assert.equal(mixedUpstreamImpact?.distance, 3);
        assert.equal(mixedUpstreamImpact?.evidenceClass, "proof_backed");
        assert.deepEqual(mixedUpstreamImpact?.causalPath.map((edge) => edge.calleeSymbolId), [
            seed.symbolId,
            proofDirect.symbolId,
            mixed.symbolId,
        ]);
        const reversedMixedUpstream = reversedResult.impacted.find((item) => item.symbolId === mixedUpstream.symbolId);
        assert.equal(reversedMixedUpstream?.evidenceClass, "proof_backed");
        assert.deepEqual(reversedMixedUpstream?.causalPath, mixedUpstreamImpact?.causalPath);

        const proofArea = result.areaImpact.find((row) => row.area === "packages/proof");
        assert.equal(proofArea?.proofBackedDirectCount, 1);
        assert.equal(proofArea?.proofBackedTransitiveCount, 1);
        assert.equal(proofArea?.heuristicDirectCount, 0);
        assert.equal(proofArea?.heuristicTransitiveCount, 0);
        const heuristicArea = result.areaImpact.find((row) => row.area === "packages/heuristic");
        assert.equal(heuristicArea?.heuristicDirectCount, 1);
        assert.equal(heuristicArea?.heuristicTransitiveCount, 1);
        assert.equal(heuristicArea?.proofBackedDirectCount, 0);
        assert.equal(heuristicArea?.proofBackedTransitiveCount, 0);

        assert.ok(result.warnings.includes("IMPACT_HEURISTIC_CALL_PATHS"));
        assert.ok(result.completeness.reasons.includes("heuristic_relationship_paths"));
        assert.equal(result.completeness.heuristicImpactCount, 2);
        assert.equal(result.uncertainCallReferences.length, 1);
        assert.equal(result.impacted.some((item) => item.symbolId === "uncertain"), false);
    } finally {
        fs.rmSync(repo, { recursive: true, force: true });
    }
});

test("detect_changes sums per-seed count warnings into one entry per code", async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "satori-impact-warnings-"));
    try {
        execFileSync("git", ["init", "-q"], { cwd: repo });
        execFileSync("git", ["config", "user.email", "fixture@example.invalid"], { cwd: repo });
        execFileSync("git", ["config", "user.name", "Fixture"], { cwd: repo });
        fs.writeFileSync(path.join(repo, "seed.ts"), "export function a() {\n  return 1;\n}\nexport function b() {\n  return 1;\n}\n");
        execFileSync("git", ["add", "."], { cwd: repo });
        execFileSync("git", ["commit", "-qm", "base"], { cwd: repo });
        fs.writeFileSync(path.join(repo, "seed.ts"), "export function a() {\n  return 2;\n}\nexport function b() {\n  return 2;\n}\n");

        const seeds = [
            { ...node("a", "seed.ts"), span: { startLine: 1, endLine: 3 } },
            { ...node("b", "seed.ts"), span: { startLine: 4, endLine: 6 } },
        ];
        const counts: Record<string, number> = { a: 3, b: 4 };
        const result = await detectChangeImpact({ path: repo, codebaseRoot: repo, baseRef: "HEAD", depth: 1, limit: 20 }, {
            outline: async () => ({
                status: "ok",
                path: repo,
                file: "seed.ts",
                outline: {
                    symbols: seeds.map((seed) => ({
                        symbolId: seed.symbolId,
                        symbolLabel: seed.symbolLabel!,
                        kind: "function",
                        language: seed.language,
                        file: seed.file,
                        span: seed.span,
                    })),
                },
                hasMore: false,
            } as FileOutlineResponseEnvelope),
            callers: async (_root, symbol) => ({
                status: "ok",
                path: repo,
                symbolRef: { file: symbol.file, symbolId: symbol.symbolId },
                supported: true,
                direction: "callers",
                depth: 1,
                limit: 20,
                nodes: [symbol],
                edges: [],
                notes: [],
                warnings: [`CALL_GRAPH_OBSERVATIONAL_SOURCE_REFERENCES:${counts[symbol.symbolId]}`, "SHARED_WARNING"],
            } as unknown as CallGraphResponseEnvelope),
        });

        assert.equal(result.seeds.length, 2);
        assert.deepEqual(
            result.warnings.filter((warning) => warning.startsWith("CALL_GRAPH_OBSERVATIONAL_SOURCE_REFERENCES")),
            ["CALL_GRAPH_OBSERVATIONAL_SOURCE_REFERENCES:7"],
        );
        assert.ok(result.warnings.includes("SHARED_WARNING"));
    } finally {
        fs.rmSync(repo, { recursive: true, force: true });
    }
});

test("detect_changes seeds only the innermost edited member and ignores an import-only hunk when other hunks are precise", async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "satori-impact-innermost-"));
    try {
        execFileSync("git", ["init", "-q"], { cwd: repo });
        execFileSync("git", ["config", "user.email", "fixture@example.invalid"], { cwd: repo });
        execFileSync("git", ["config", "user.name", "Fixture"], { cwd: repo });
        const base = "import x from \"./x\";\nexport class Outer {\n  a() {\n    return 1;\n  }\n  b() {\n    return 2;\n  }\n}\nexport function other() {\n  return 3;\n}\n";
        fs.writeFileSync(path.join(repo, "seed.ts"), base);
        execFileSync("git", ["add", "."], { cwd: repo });
        execFileSync("git", ["commit", "-qm", "base"], { cwd: repo });
        fs.writeFileSync(path.join(repo, "seed.ts"), base.replace("./x", "./y").replace("return 1;", "return 10;"));

        const symbols = [
            { symbolId: "Outer", symbolLabel: "class Outer", kind: "class", language: "typescript", file: "seed.ts", span: { startLine: 2, endLine: 9 } },
            { symbolId: "a", symbolLabel: "method a()", kind: "method", language: "typescript", file: "seed.ts", span: { startLine: 3, endLine: 5 } },
            { symbolId: "b", symbolLabel: "method b()", kind: "method", language: "typescript", file: "seed.ts", span: { startLine: 6, endLine: 8 } },
            { symbolId: "other", symbolLabel: "function other()", kind: "function", language: "typescript", file: "seed.ts", span: { startLine: 10, endLine: 12 } },
        ];
        const result = await detectChangeImpact({ path: repo, codebaseRoot: repo, baseRef: "HEAD", depth: 1, limit: 20 }, {
            outline: async () => ({
                status: "ok", path: repo, file: "seed.ts", outline: { symbols }, hasMore: false,
            } as FileOutlineResponseEnvelope),
            callers: async (_root, symbol) => ({
                status: "ok", path: repo, symbolRef: { file: symbol.file, symbolId: symbol.symbolId }, supported: true,
                direction: "callers", depth: 1, limit: 20,
                nodes: [{ symbolId: symbol.symbolId, symbolLabel: symbol.symbolLabel ?? symbol.symbolId, file: symbol.file,
                    language: symbol.language ?? "typescript", span: symbol.span }],
                edges: [], notes: [], exactReferences: [],
            } as unknown as CallGraphResponseEnvelope),
        });

        assert.deepEqual(result.seeds.map((seed) => seed.symbolId), ["a"]);
        assert.ok(!result.warnings.includes("IMPACT_FILE_LEVEL_SEEDS"));
    } finally {
        fs.rmSync(repo, { recursive: true, force: true });
    }
});

test("detect_changes seeds a pure-deletion hunk with only the containing function", async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "satori-impact-deletion-"));
    try {
        execFileSync("git", ["init", "-q"], { cwd: repo });
        execFileSync("git", ["config", "user.email", "fixture@example.invalid"], { cwd: repo });
        execFileSync("git", ["config", "user.name", "Fixture"], { cwd: repo });
        const base = "export function keep() {\n  return 1;\n}\nexport function target() {\n  const a = 1;\n  const b = 2;\n  return a + b;\n}\n";
        fs.writeFileSync(path.join(repo, "seed.ts"), base);
        execFileSync("git", ["add", "."], { cwd: repo });
        execFileSync("git", ["commit", "-qm", "base"], { cwd: repo });
        fs.writeFileSync(path.join(repo, "seed.ts"), base.replace("  const b = 2;\n", ""));

        const symbols = [
            { symbolId: "keep", symbolLabel: "function keep()", kind: "function", language: "typescript", file: "seed.ts", span: { startLine: 1, endLine: 3 } },
            { symbolId: "target", symbolLabel: "function target()", kind: "function", language: "typescript", file: "seed.ts", span: { startLine: 4, endLine: 8 } },
        ];
        const result = await detectChangeImpact({ path: repo, codebaseRoot: repo, baseRef: "HEAD", depth: 1, limit: 20 }, {
            outline: async () => ({
                status: "ok",
                path: repo,
                file: "seed.ts",
                outline: { symbols },
                hasMore: false,
            } as FileOutlineResponseEnvelope),
            callers: async (_root, symbol) => ({
                status: "ok",
                path: repo,
                symbolRef: { file: symbol.file, symbolId: symbol.symbolId },
                supported: true,
                direction: "callers",
                depth: 1,
                limit: 20,
                nodes: [{
                    symbolId: symbol.symbolId,
                    symbolLabel: symbol.symbolLabel ?? `function ${symbol.symbolId}()`,
                    file: symbol.file,
                    language: symbol.language ?? "typescript",
                    span: symbol.span,
                }],
                edges: [],
                notes: [],
                exactReferences: [],
            } as unknown as CallGraphResponseEnvelope),
        });

        assert.deepEqual(result.seeds.map((seed) => seed.symbolId), ["target"]);
        assert.ok(!result.warnings.includes("IMPACT_FILE_LEVEL_SEEDS"));
    } finally {
        fs.rmSync(repo, { recursive: true, force: true });
    }
});

test("detect_changes allocates seeds fairly across files and reports omitted seeds", async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "satori-impact-fair-"));
    try {
        execFileSync("git", ["init", "-q"], { cwd: repo });
        execFileSync("git", ["config", "user.email", "fixture@example.invalid"], { cwd: repo });
        execFileSync("git", ["config", "user.name", "Fixture"], { cwd: repo });
        const baseLines = Array.from({ length: 180 }, (_, index) => `const x${index} = ${index};`);
        fs.writeFileSync(path.join(repo, "a.ts"), `${baseLines.join("\n")}\n`);
        fs.writeFileSync(path.join(repo, "b.ts"), "export function g() {\n  return 1;\n}\n");
        execFileSync("git", ["add", "."], { cwd: repo });
        execFileSync("git", ["commit", "-qm", "base"], { cwd: repo });
        fs.writeFileSync(path.join(repo, "a.ts"), `${baseLines.map((line) => `${line} // changed`).join("\n")}\n`);
        fs.writeFileSync(path.join(repo, "b.ts"), "export function g() {\n  return 2;\n}\n");

        const symbolsA = Array.from({ length: 60 }, (_, index) => ({
            symbolId: `f${index}`,
            symbolLabel: `function f${index}()`,
            kind: "function",
            language: "typescript",
            file: "a.ts",
            span: { startLine: 3 * index + 1, endLine: 3 * index + 3 },
        }));
        const symbolB = {
            symbolId: "g",
            symbolLabel: "function g()",
            kind: "function",
            language: "typescript",
            file: "b.ts",
            span: { startLine: 1, endLine: 3 },
        };
        const result = await detectChangeImpact({ path: repo, codebaseRoot: repo, baseRef: "HEAD", depth: 1, limit: 20 }, {
            outline: async (file: string) => ({
                status: "ok",
                path: repo,
                file,
                outline: { symbols: file === "a.ts" ? symbolsA : [symbolB] },
                hasMore: false,
            } as FileOutlineResponseEnvelope),
            callers: async (_root, symbol) => ({
                status: "ok",
                path: repo,
                symbolRef: { file: symbol.file, symbolId: symbol.symbolId },
                supported: true,
                direction: "callers",
                depth: 1,
                limit: 20,
                nodes: [{
                    symbolId: symbol.symbolId,
                    symbolLabel: symbol.symbolLabel ?? `function ${symbol.symbolId}()`,
                    file: symbol.file,
                    language: symbol.language ?? "typescript",
                    span: symbol.span,
                }],
                edges: [],
                notes: [],
                exactReferences: [],
            } as unknown as CallGraphResponseEnvelope),
        });

        assert.equal(result.seeds.length, 50);
        assert.ok(result.seeds.some((seed) => seed.symbolId === "g"));
        assert.equal(result.seeds.filter((seed) => seed.file === "b.ts").length, 1);
        assert.deepEqual(result.seedOmittedFiles, [{ file: "a.ts", omittedSeedCount: 11 }]);
        assert.equal(result.truncated, true);
        assert.ok(result.warnings.includes("IMPACT_LIMIT_REACHED"));
        assert.ok(result.completeness.reasons.includes("seed_limit"));
    } finally {
        fs.rmSync(repo, { recursive: true, force: true });
    }
});

test("detect_changes trims impacted output to fit the response byte budget", async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "satori-impact-bytes-"));
    try {
        execFileSync("git", ["init", "-q"], { cwd: repo });
        execFileSync("git", ["config", "user.email", "fixture@example.invalid"], { cwd: repo });
        execFileSync("git", ["config", "user.name", "Fixture"], { cwd: repo });
        fs.writeFileSync(path.join(repo, "seed.ts"), "export function seed() {\n  return 1;\n}\n");
        execFileSync("git", ["add", "."], { cwd: repo });
        execFileSync("git", ["commit", "-qm", "base"], { cwd: repo });
        fs.writeFileSync(path.join(repo, "seed.ts"), "export function seed() {\n  return 2;\n}\n");

        const seed = node("seed", "seed.ts");
        const callerCount = 2500;
        const callers = Array.from({ length: callerCount }, (_, index) => node(
            `caller-${index}-with-a-long-suffix-to-inflate-the-response-payload-0123456789`,
            `packages/big/src/caller-${index}.ts`,
        ));
        const result = await detectChangeImpact({ path: repo, codebaseRoot: repo, baseRef: "HEAD", depth: 1, limit: 5000 }, {
            outline: async () => ({
                status: "ok",
                path: repo,
                file: seed.file,
                outline: {
                    symbols: [{
                        symbolId: seed.symbolId,
                        symbolLabel: seed.symbolLabel!,
                        kind: "function",
                        language: seed.language,
                        file: seed.file,
                        span: seed.span,
                    }],
                },
                hasMore: false,
            } as FileOutlineResponseEnvelope),
            callers: async () => ({
                status: "ok",
                path: repo,
                symbolRef: { file: seed.file, symbolId: seed.symbolId },
                supported: true,
                direction: "callers",
                depth: 1,
                limit: 5000,
                nodes: [seed, ...callers],
                edges: callers.map((caller) => ({
                    srcSymbolId: caller.symbolId,
                    dstSymbolId: seed.symbolId,
                    kind: "call",
                    site: { file: caller.file, startLine: 2 },
                    confidence: 1,
                    resolutionAuthority: "direct_binding",
                })),
                notes: [],
                exactReferences: [],
            } as unknown as CallGraphResponseEnvelope),
        });

        assert.ok(Buffer.byteLength(JSON.stringify(result), "utf8") <= DETECT_CHANGES_RESPONSE_MAX_UTF8_BYTES);
        assert.ok(result.warnings.includes("IMPACT_RESPONSE_BYTE_LIMIT"));
        assert.equal(result.truncated, true);
        assert.ok(result.omitted.impacted > 0);
        assert.equal(result.omitted.impacted + result.impacted.length, callerCount);
        assert.equal(result.omitted.uncertainCallReferences, 0);
        assert.equal(result.areaImpact.reduce((sum, row) => sum + row.directCount, 0), callerCount);
    } finally {
        fs.rmSync(repo, { recursive: true, force: true });
    }
});

type SeedFixtureSymbol = { symbolId: string; kind: string; startLine: number; endLine: number };

async function seedFixture(base: string, edited: string, symbols: SeedFixtureSymbol[], editedFile = "seed.ts") {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "satori-impact-hunks-"));
    try {
        execFileSync("git", ["init", "-q"], { cwd: repo });
        execFileSync("git", ["config", "user.email", "fixture@example.invalid"], { cwd: repo });
        execFileSync("git", ["config", "user.name", "Fixture"], { cwd: repo });
        fs.writeFileSync(path.join(repo, "seed.ts"), base);
        execFileSync("git", ["add", "."], { cwd: repo });
        execFileSync("git", ["commit", "-qm", "base"], { cwd: repo });
        if (editedFile !== "seed.ts") execFileSync("git", ["mv", "seed.ts", editedFile], { cwd: repo });
        fs.writeFileSync(path.join(repo, editedFile), edited);
        const outlineSymbols = symbols.map((symbol) => ({
            symbolId: symbol.symbolId, symbolLabel: symbol.symbolId, kind: symbol.kind, language: "typescript",
            file: editedFile, span: { startLine: symbol.startLine, endLine: symbol.endLine },
        }));
        return await detectChangeImpact({ path: repo, codebaseRoot: repo, baseRef: "HEAD", depth: 1, limit: 20 }, {
            outline: async () => ({
                status: "ok", path: repo, file: editedFile, outline: { symbols: outlineSymbols }, hasMore: false,
            } as FileOutlineResponseEnvelope),
            callers: async (_root, symbol) => ({
                status: "ok", path: repo, symbolRef: { file: symbol.file, symbolId: symbol.symbolId }, supported: true,
                direction: "callers", depth: 1, limit: 20,
                nodes: [{ symbolId: symbol.symbolId, symbolLabel: symbol.symbolLabel ?? symbol.symbolId, file: symbol.file,
                    language: symbol.language ?? "typescript", span: symbol.span }],
                edges: [], notes: [], exactReferences: [],
            } as unknown as CallGraphResponseEnvelope),
        });
    } finally {
        fs.rmSync(repo, { recursive: true, force: true });
    }
}

test("detect_changes seeds an enclosing class whose own lines change in the same hunk as a member", async () => {
    const base = "class C extends A {\n  m() {\n    return 1;\n  }\n}\n";
    const edited = "class C extends B {\n  m(): number {\n    return 2;\n  }\n}\n";
    const result = await seedFixture(base, edited, [
        { symbolId: "C", kind: "class", startLine: 1, endLine: 5 },
        { symbolId: "m", kind: "method", startLine: 2, endLine: 4 },
    ]);
    assert.deepEqual(result.seeds.map((seed) => seed.symbolId), ["C", "m"]);
});

test("detect_changes seeds the member whose leading comment or decorator changed, not the enclosing class", async () => {
    const base = "class C {\n  a = 1;\n\n  m() {\n    return 1;\n  }\n}\n";
    const edited = "class C {\n  a = 1;\n\n  /**\n   * Doc.\n   */\n  @trace\n  m() {\n    return 1;\n  }\n  // trailing note\n}\n";
    const result = await seedFixture(base, edited, [
        { symbolId: "C", kind: "class", startLine: 1, endLine: 12 },
        { symbolId: "a", kind: "property", startLine: 2, endLine: 2 },
        { symbolId: "m", kind: "method", startLine: 8, endLine: 10 },
    ]);
    // The doc comment and decorator belong to m; the comment before the
    // closing brace precedes no member and stays with the class.
    assert.deepEqual(result.seeds.map((seed) => seed.symbolId), ["C", "m"]);

    const onlyDoc = await seedFixture(base, edited.replace("  // trailing note\n", ""), [
        { symbolId: "C", kind: "class", startLine: 1, endLine: 11 },
        { symbolId: "a", kind: "property", startLine: 2, endLine: 2 },
        { symbolId: "m", kind: "method", startLine: 8, endLine: 10 },
    ]);
    assert.deepEqual(onlyDoc.seeds.map((seed) => seed.symbolId), ["m"]);
});

test("detect_changes does not blame a deleted whole symbol on its neighbour and discloses the unmapped hunk", async () => {
    const base = "export function f() {\n  return 1;\n}\nexport function gone() {\n  return 2;\n}\nexport function h() {\n  return 3;\n}\n";
    const edited = "export function f() {\n  return 1;\n}\nexport function h() {\n  return 30;\n}\n";
    const result = await seedFixture(base, edited, [
        { symbolId: "f", kind: "function", startLine: 1, endLine: 3 },
        { symbolId: "h", kind: "function", startLine: 4, endLine: 6 },
    ]);
    assert.deepEqual(result.seeds.map((seed) => seed.symbolId), ["h"]);
    assert.ok(result.warnings.includes("IMPACT_UNMAPPED_HUNKS"));
    assert.ok(result.completeness.reasons.includes("unmapped_hunks"));
});

test("detect_changes diffs a moved file against its source so only edited lines seed", async () => {
    const base = "export function f() {\n  return 1;\n}\nexport function g() {\n  return 2;\n}\nexport function h() {\n  return 3;\n}\n";
    const symbols = [
        { symbolId: "f", kind: "function", startLine: 1, endLine: 3 },
        { symbolId: "g", kind: "function", startLine: 4, endLine: 6 },
        { symbolId: "h", kind: "function", startLine: 7, endLine: 9 },
    ];
    const moved = await seedFixture(base, base, symbols, "helpers.ts");
    assert.deepEqual(moved.changedFiles, ["helpers.ts"]);
    assert.deepEqual(moved.seeds, []);
    assert.ok(!moved.warnings.includes("IMPACT_FILE_LEVEL_SEEDS"));

    const movedAndEdited = await seedFixture(base, base.replace("return 3;", "return 30;"), symbols, "helpers.ts");
    assert.deepEqual(movedAndEdited.changedFiles, ["helpers.ts"]);
    assert.deepEqual(movedAndEdited.seeds.map((seed) => seed.symbolId), ["h"]);
});

test("detect_changes trims changedFiles before seeds so a huge diff still fits the byte budget", async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "satori-impact-many-files-"));
    const fileCount = 1500;
    const fileName = (index: number) => `packages/p/f${String(index).padStart(4, "0")}.ts`;
    try {
        execFileSync("git", ["init", "-q"], { cwd: repo });
        execFileSync("git", ["config", "user.email", "fixture@example.invalid"], { cwd: repo });
        execFileSync("git", ["config", "user.name", "Fixture"], { cwd: repo });
        fs.mkdirSync(path.join(repo, path.dirname(fileName(0))), { recursive: true });
        for (let index = 0; index < fileCount; index += 1) fs.writeFileSync(path.join(repo, fileName(index)), "export const v = 1;\n");
        execFileSync("git", ["add", "."], { cwd: repo });
        execFileSync("git", ["commit", "-qm", "base"], { cwd: repo });
        for (let index = 0; index < fileCount; index += 1) fs.writeFileSync(path.join(repo, fileName(index)), "export const v = 2;\n");
        const result = await detectChangeImpact({ path: repo, codebaseRoot: repo, baseRef: "HEAD", depth: 1, limit: 20 }, {
            outline: async (file) => ({
                status: "ok", path: repo, file,
                outline: { symbols: [{ symbolId: `v-${file}`, symbolLabel: "const v", kind: "variable", language: "typescript",
                    file, span: { startLine: 1, endLine: 1 } }] },
                hasMore: false,
            } as unknown as FileOutlineResponseEnvelope),
            callers: async (_root, symbol) => ({
                status: "ok", path: repo, symbolRef: { file: symbol.file, symbolId: symbol.symbolId }, supported: true,
                direction: "callers", depth: 1, limit: 20,
                nodes: [{ symbolId: symbol.symbolId, symbolLabel: symbol.symbolLabel ?? symbol.symbolId, file: symbol.file,
                    language: "typescript", span: symbol.span }],
                edges: [], notes: [], exactReferences: [],
            } as unknown as CallGraphResponseEnvelope),
        });

        assert.ok(Buffer.byteLength(JSON.stringify(result), "utf8") <= DETECT_CHANGES_RESPONSE_MAX_UTF8_BYTES);
        assert.equal(result.seeds.length, 50);
        assert.equal(result.omitted.seeds, 0);
        assert.ok(result.omitted.changedFiles > 0);
        assert.equal(result.changedFiles.length + result.omitted.changedFiles, fileCount);
        assert.ok(result.warnings.includes("IMPACT_RESPONSE_BYTE_LIMIT"));
    } finally {
        fs.rmSync(repo, { recursive: true, force: true });
    }
});

test("detect_changes does not execute repo-local core.fsmonitor or rewrite .git/index", async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "satori-impact-readonly-"));
    const markerPath = path.join(repo, "fsmonitor-ran.marker");
    try {
        execFileSync("git", ["init", "-q"], { cwd: repo });
        execFileSync("git", ["config", "user.email", "fixture@example.invalid"], { cwd: repo });
        execFileSync("git", ["config", "user.name", "Fixture"], { cwd: repo });
        const trackedPath = path.join(repo, "a.ts");
        const base = "export function seed() {\n  return 1;\n}\n";
        fs.writeFileSync(trackedPath, base);
        execFileSync("git", ["add", "."], { cwd: repo });
        execFileSync("git", ["commit", "-qm", "base"], { cwd: repo });

        const indexPath = path.join(repo, ".git", "index");
        const indexBefore = fs.statSync(indexPath);

        // Shift tracked file mtime and configure repo-local core.fsmonitor.
        fs.writeFileSync(trackedPath, base.replace("return 1", "return 2"));
        execFileSync("git", ["config", "core.fsmonitor", `touch "${markerPath}"`], { cwd: repo });

        const result = await detectChangeImpact(
            { path: repo, codebaseRoot: repo, baseRef: "HEAD", depth: 1, limit: 20 },
            {
                outline: async (file) => ({
                    status: "ok",
                    path: repo,
                    file,
                    outline: { symbols: [{ ...node("seed", file), kind: "function" }] },
                    hasMore: false,
                } as FileOutlineResponseEnvelope),
                callers: async (_root, seed) => ({
                    status: "ok",
                    path: repo,
                    symbolRef: { file: seed.file, symbolId: seed.symbolId },
                    supported: true,
                    nodes: [seed],
                    edges: [],
                    notes: [],
                    exactReferences: [],
                } as unknown as CallGraphResponseEnvelope),
            },
        );
        assert.deepEqual(result.changedFiles, ["a.ts"]);
        assert.equal(
            fs.existsSync(markerPath),
            false,
            "detect_changes must not execute repo-local core.fsmonitor.",
        );
        const indexAfter = fs.statSync(indexPath);
        assert.equal(indexAfter.ino, indexBefore.ino);
        assert.equal(indexAfter.mtimeMs, indexBefore.mtimeMs);
    } finally {
        fs.rmSync(repo, { recursive: true, force: true });
    }
});

test("detect_changes preserves test site provenance, deduplicates deterministically, and discloses non-exhaustive coverage", async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "satori-impact-tests-provenance-"));
    try {
        execFileSync("git", ["init", "-q"], { cwd: repo });
        execFileSync("git", ["config", "user.email", "fixture@example.invalid"], { cwd: repo });
        execFileSync("git", ["config", "user.name", "Fixture"], { cwd: repo });
        fs.writeFileSync(
            path.join(repo, "a.ts"),
            "export function seedA() {\n  return 1;\n}\nexport function seedB() {\n  return 2;\n}\n",
        );
        execFileSync("git", ["add", "."], { cwd: repo });
        execFileSync("git", ["commit", "-qm", "base"], { cwd: repo });
        fs.writeFileSync(
            path.join(repo, "a.ts"),
            "export function seedA() {\n  return 10;\n}\nexport function seedB() {\n  return 20;\n}\n",
        );

        const seedA = { ...node("seedA", "a.ts"), span: { startLine: 1, endLine: 3 } };
        const seedB = { ...node("seedB", "a.ts"), span: { startLine: 4, endLine: 6 } };

        const result = await detectChangeImpact(
            { path: repo, codebaseRoot: repo, baseRef: "HEAD", depth: 1, limit: 20 },
            {
                outline: async () => ({
                    status: "ok",
                    path: repo,
                    file: "a.ts",
                    outline: {
                        symbols: [
                            { ...seedA, kind: "function" },
                            { ...seedB, kind: "function" },
                        ],
                    },
                    hasMore: false,
                } as FileOutlineResponseEnvelope),
                callers: async (_root, symbol) => ({
                    status: "ok",
                    path: repo,
                    symbolRef: { file: symbol.file, symbolId: symbol.symbolId },
                    supported: true,
                    direction: "callers",
                    depth: 1,
                    limit: 20,
                    nodes: [symbol],
                    edges: [],
                    notes: [],
                    exactReferences: [],
                    testReferences: symbol.symbolId === "seedA"
                        ? [
                            {
                                file: "tests/z.test.ts",
                                symbolId: "test-fallback",
                                symbolLabel: "function testFallback()",
                                span: { startLine: 10, endLine: 15 },
                                site: { file: "tests/z.test.ts", startLine: 10 },
                                siteProvenance: "symbol_start_fallback",
                                targetSymbolId: "seedA",
                                kind: "call",
                                confidence: 0.65,
                            },
                            // Duplicate recorded test reference should deduplicate cleanly
                            {
                                file: "tests/a.test.ts",
                                symbolId: "test-recorded",
                                symbolLabel: "function testRecorded()",
                                span: { startLine: 1, endLine: 6 },
                                site: { file: "tests/a.test.ts", startLine: 3, endLine: 3 },
                                siteProvenance: "recorded_call_site",
                                targetSymbolId: "seedA",
                                kind: "call",
                                confidence: 0.95,
                            },
                            {
                                file: "tests/a.test.ts",
                                symbolId: "test-recorded",
                                symbolLabel: "function testRecorded()",
                                span: { startLine: 1, endLine: 6 },
                                site: { file: "tests/a.test.ts", startLine: 3, endLine: 3 },
                                siteProvenance: "recorded_call_site",
                                targetSymbolId: "seedA",
                                kind: "call",
                                confidence: 0.95,
                            },
                        ]
                        : [
                            {
                                file: "tests/a.test.ts",
                                symbolId: "test-recorded",
                                symbolLabel: "function testRecorded()",
                                span: { startLine: 1, endLine: 6 },
                                site: { file: "tests/a.test.ts", startLine: 5, endLine: 5 },
                                siteProvenance: "recorded_call_site",
                                targetSymbolId: "seedB",
                                kind: "call",
                                confidence: 0.95,
                            },
                        ],
                } as unknown as CallGraphResponseEnvelope),
            },
        );

        assert.deepEqual(result.directSeedTestReferences, [
            {
                seedSymbolId: "seedA",
                file: "tests/a.test.ts",
                symbolId: "test-recorded",
                symbolLabel: "function testRecorded()",
                span: { startLine: 1, endLine: 6 },
                siteProvenance: "recorded_call_site",
                callSite: { file: "tests/a.test.ts", startLine: 3, endLine: 3 },
                confidence: 0.95,
            },
            {
                seedSymbolId: "seedB",
                file: "tests/a.test.ts",
                symbolId: "test-recorded",
                symbolLabel: "function testRecorded()",
                span: { startLine: 1, endLine: 6 },
                siteProvenance: "recorded_call_site",
                callSite: { file: "tests/a.test.ts", startLine: 5, endLine: 5 },
                confidence: 0.95,
            },
            {
                seedSymbolId: "seedA",
                file: "tests/z.test.ts",
                symbolId: "test-fallback",
                symbolLabel: "function testFallback()",
                span: { startLine: 10, endLine: 15 },
                siteProvenance: "symbol_start_fallback",
                confidence: 0.65,
            },
        ]);
        assert.equal("callSite" in result.directSeedTestReferences[2]!, false);
        assert.equal(result.completeness.directSeedTestReferenceCount, 3);
        assert.equal(result.omitted.directSeedTestReferences, 0);
        assert.ok(result.testReferenceCoverage);
        assert.equal(result.testReferenceCoverage.scope, "direct_seed_persisted_tests_only");
        assert.equal(result.testReferenceCoverage.exhaustive, false);
        assert.equal(result.testReferenceCoverage.totalCandidateCount, 3);
        assert.equal(result.testReferenceCoverage.returnedCount, 3);
        assert.equal(result.testReferenceCoverage.omittedCount, 0);
        assert.match(result.testReferenceCoverage.disclosure, /Transitive caller tests/i);
        assert.match(result.testReferenceCoverage.disclosure, /empty list does not prove/i);
    } finally {
        fs.rmSync(repo, { recursive: true, force: true });
    }
});

test("detect_changes trims directSeedTestReferences first under the 20 KiB budget without evicting seeds or CALLS edges", async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "satori-impact-test-budget-"));
    try {
        execFileSync("git", ["init", "-q"], { cwd: repo });
        execFileSync("git", ["config", "user.email", "fixture@example.invalid"], { cwd: repo });
        execFileSync("git", ["config", "user.name", "Fixture"], { cwd: repo });
        fs.writeFileSync(path.join(repo, "seed.ts"), "export function seed() {\n  return 1;\n}\n");
        execFileSync("git", ["add", "."], { cwd: repo });
        execFileSync("git", ["commit", "-qm", "base"], { cwd: repo });
        fs.writeFileSync(path.join(repo, "seed.ts"), "export function seed() {\n  return 2;\n}\n");

        const seed = node("seed", "seed.ts");
        const callers = Array.from({ length: 10 }, (_, index) => node(
            `caller-${String(index).padStart(2, "0")}`,
            `packages/app/src/caller-${String(index).padStart(2, "0")}.ts`,
        ));
        const manyTests = Array.from({ length: 600 }, (_, index) => ({
            file: `packages/app/tests/very-long-test-suite-path-name-for-budget-pressure-${String(index).padStart(4, "0")}.test.ts`,
            symbolId: `test-symbol-${String(index).padStart(4, "0")}`,
            symbolLabel: `function testCase_${String(index).padStart(4, "0")}()`,
            span: { startLine: 1, endLine: 10 },
            site: {
                file: `packages/app/tests/very-long-test-suite-path-name-for-budget-pressure-${String(index).padStart(4, "0")}.test.ts`,
                startLine: 4,
                endLine: 4,
            },
            siteProvenance: "recorded_call_site" as const,
            targetSymbolId: seed.symbolId,
            kind: "call" as const,
            confidence: 0.95,
        }));

        const runWithTests = async (withTests: boolean, padding = 0) => detectChangeImpact(
            { path: repo, codebaseRoot: repo, baseRef: "HEAD", depth: 1, limit: 100 },
            {
                outline: async () => ({
                    status: "ok",
                    path: repo,
                    file: seed.file,
                    outline: { symbols: [{ ...seed, kind: "function" }] },
                    hasMore: false,
                } as FileOutlineResponseEnvelope),
                callers: async () => ({
                    status: "ok",
                    path: repo,
                    symbolRef: { file: seed.file, symbolId: seed.symbolId },
                    supported: true,
                    direction: "callers",
                    depth: 1,
                    limit: 100,
                    nodes: [seed, ...callers.map((caller, index) => index === 0 && padding > 0
                        ? { ...caller, symbolLabel: caller.symbolLabel + "x".repeat(padding) }
                        : caller)],
                    edges: callers.map((caller) => ({
                        srcSymbolId: caller.symbolId,
                        dstSymbolId: seed.symbolId,
                        kind: "call",
                        site: { file: caller.file, startLine: 2 },
                        confidence: 1,
                        resolutionAuthority: "direct_binding",
                    })),
                    notes: [],
                    exactReferences: [],
                    ...(withTests ? { testReferences: manyTests } : {}),
                } as unknown as CallGraphResponseEnvelope),
            },
        );

        const control = await runWithTests(false);
        const withTests = await runWithTests(true);

        assert.ok(control.testReferenceCoverage);
        assert.ok(control.directSeedTestReferences);
        assert.equal(control.testReferenceCoverage.totalCandidateCount, 0);
        assert.equal(control.testReferenceCoverage.exhaustive, false);
        assert.equal(control.directSeedTestReferences.length, 0);

        assert.ok(Buffer.byteLength(JSON.stringify(withTests), "utf8") <= DETECT_CHANGES_RESPONSE_MAX_UTF8_BYTES);
        assert.deepEqual(withTests.seeds, control.seeds);
        assert.deepEqual(withTests.impacted, control.impacted);
        assert.equal(withTests.omitted.seeds, 0);
        assert.equal(withTests.omitted.impacted, 0);
        assert.ok(withTests.testReferenceCoverage);
        assert.ok(withTests.directSeedTestReferences);
        assert.ok(withTests.omitted.directSeedTestReferences !== undefined);
        assert.ok(withTests.omitted.directSeedTestReferences > 0);
        assert.equal(
            withTests.directSeedTestReferences.length + withTests.omitted.directSeedTestReferences,
            manyTests.length,
        );
        assert.equal(withTests.testReferenceCoverage.omittedCount, withTests.omitted.directSeedTestReferences);
        assert.equal(withTests.testReferenceCoverage.returnedCount, withTests.directSeedTestReferences.length);
        assert.ok(withTests.warnings.includes("IMPACT_RESPONSE_BYTE_LIMIT"));

        const padding = DETECT_CHANGES_RESPONSE_MAX_UTF8_BYTES - Buffer.byteLength(JSON.stringify(control), "utf8") - 8;
        const saturatedControl = await runWithTests(false, padding);
        const saturatedTreatment = await runWithTests(true, padding);
        assert.equal(saturatedControl.impacted.length, callers.length);
        assert.ok(Buffer.byteLength(JSON.stringify(saturatedTreatment), "utf8") <= DETECT_CHANGES_RESPONSE_MAX_UTF8_BYTES);
        assert.deepEqual(saturatedTreatment.seeds, saturatedControl.seeds);
        assert.deepEqual(saturatedTreatment.impacted, saturatedControl.impacted);
        assert.deepEqual(saturatedTreatment.uncertainCallReferences, saturatedControl.uncertainCallReferences);
        assert.equal(saturatedTreatment.testReferenceCoverage, undefined);
    } finally {
        fs.rmSync(repo, { recursive: true, force: true });
    }
});

test("a large change retains caller paths and the seeds they explain within the response budget", async t => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "satori-impact-many-seeds-"));
    t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
    const file = "seed.ts";
    const seeds = Array.from({ length: 46 }, (_, index) => ({
        ...node("s".repeat(120) + index, file), kind: "function",
        span: { startLine: index + 1, endLine: index + 1 },
    }));
    const write = (value: number) => fs.writeFileSync(path.join(repo, file),
        seeds.map((_, i) => `export function f${i}() { return ${value}; }\n`).join(""));
    execFileSync("git", ["init", "-q"], { cwd: repo });
    write(1);
    execFileSync("git", ["add", file], { cwd: repo });
    execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "base"], { cwd: repo });
    write(2);
    const result = await detectChangeImpact({ path: repo, codebaseRoot: repo, baseRef: "HEAD", depth: 1, limit: 25 }, {
        outline: async () => ({ status: "ok", path: repo, file, outline: { symbols: seeds }, hasMore: false } as FileOutlineResponseEnvelope),
        callers: async (_root, seed) => {
            const caller = node("caller" + (46 - seed.span.startLine), "other.ts");
            return {
                status: "ok", path: repo, symbolRef: seed, supported: true, nodes: [seed, caller],
                edges: [{ srcSymbolId: caller.symbolId, dstSymbolId: seed.symbolId, kind: "call",
                    site: { file: caller.file, startLine: 1 }, confidence: 1, resolutionAuthority: "direct_binding" }],
                notes: [], exactReferences: [],
            } as unknown as CallGraphResponseEnvelope;
        },
    });
    assert.ok(Buffer.byteLength(JSON.stringify(result)) <= DETECT_CHANGES_RESPONSE_MAX_UTF8_BYTES);
    assert.ok(result.impacted.length > 0);
    assert.equal(result.impacted.length + result.omitted.impacted, 25);
    assert.equal(result.seeds.length + result.omitted.seeds, seeds.length);
    for (const caller of result.impacted) {
        assert.ok(result.seeds.some(seed => seed.symbolId === caller.seedSymbolId));
        assert.equal(caller.causalPath[0].calleeSymbolId, caller.seedSymbolId);
    }
});

test("detect_changes opt-in includeIndirectTests explains wrapper tests, heuristic chains, fan-in, cycles, stale/deleted files, budget trimming, cancellation, and corrupt shards", async (t) => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "satori-impact-indirect-tests-"));
    t.after(() => fs.rmSync(repo, { recursive: true, force: true }));

    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "fixture@example.invalid"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "Fixture"], { cwd: repo });
    fs.writeFileSync(path.join(repo, "leaf.ts"), "export function leaf() { return 1; }\nexport function leaf2() { return 2; }\n");
    fs.writeFileSync(path.join(repo, "wrapper.ts"), "export function wrapper() { return leaf() + leaf2(); }\nexport function cycleA() { return cycleB(); }\nexport function cycleB() { return cycleA() + wrapper(); }\nexport function heuristicCaller() { return (leaf as () => number)(); }\n");
    fs.writeFileSync(path.join(repo, "unrelated.ts"), "export function leaf() { return 99; }\n");
    fs.writeFileSync(path.join(repo, "leaf.test.ts"), "test('leaf', () => { leaf(); });\n");
    fs.writeFileSync(path.join(repo, "wrapper.test.ts"), "test('wrapper', () => { wrapper(); });\n");
    fs.writeFileSync(path.join(repo, "unrelated.test.ts"), "test('unrelated', () => { leaf(); });\n");
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-qm", "base"], { cwd: repo });
    fs.writeFileSync(path.join(repo, "leaf.ts"), "export function leaf() { return 10; }\nexport function leaf2() { return 20; }\n");

    const leaf = { ...node("leaf", "leaf.ts"), span: { startLine: 1, endLine: 1 } };
    const leaf2 = { ...node("leaf2", "leaf.ts"), span: { startLine: 2, endLine: 2 } };
    const wrapper = { ...node("wrapper", "wrapper.ts"), span: { startLine: 1, endLine: 1 } };
    const cycleA = { ...node("cycleA", "wrapper.ts"), span: { startLine: 2, endLine: 2 } };
    const cycleB = { ...node("cycleB", "wrapper.ts"), span: { startLine: 3, endLine: 3 } };
    const heuristicCaller = { ...node("heuristicCaller", "wrapper.ts"), span: { startLine: 4, endLine: 4 } };

    const basePorts = {
        outline: async () => ({
            status: "ok",
            path: repo,
            file: "leaf.ts",
            outline: {
                symbols: [
                    { ...leaf, kind: "function" },
                    { ...leaf2, kind: "function" },
                ],
            },
            hasMore: false,
        } as FileOutlineResponseEnvelope),
        callers: async (_root: string, seed: CallGraphNodeResult) => {
            if (seed.symbolId === "leaf") {
                return {
                    status: "ok",
                    path: repo,
                    symbolRef: { file: seed.file, symbolId: seed.symbolId },
                    supported: true,
                    direction: "callers",
                    depth: 3,
                    limit: 50,
                    nodes: [leaf, wrapper, cycleA, cycleB, heuristicCaller],
                    edges: [
                        {
                            srcSymbolId: wrapper.symbolId,
                            dstSymbolId: leaf.symbolId,
                            kind: "call",
                            site: { file: "wrapper.ts", startLine: 1 },
                            confidence: 1,
                            resolutionAuthority: "direct_binding",
                        },
                        {
                            srcSymbolId: cycleB.symbolId,
                            dstSymbolId: wrapper.symbolId,
                            kind: "call",
                            site: { file: "wrapper.ts", startLine: 3 },
                            confidence: 1,
                            resolutionAuthority: "direct_binding",
                        },
                        {
                            srcSymbolId: cycleA.symbolId,
                            dstSymbolId: cycleB.symbolId,
                            kind: "call",
                            site: { file: "wrapper.ts", startLine: 2 },
                            confidence: 1,
                            resolutionAuthority: "direct_binding",
                        },
                        {
                            srcSymbolId: cycleB.symbolId,
                            dstSymbolId: cycleA.symbolId,
                            kind: "call",
                            site: { file: "wrapper.ts", startLine: 3 },
                            confidence: 1,
                            resolutionAuthority: "direct_binding",
                        },
                        {
                            srcSymbolId: heuristicCaller.symbolId,
                            dstSymbolId: leaf.symbolId,
                            kind: "call",
                            site: { file: "wrapper.ts", startLine: 4 },
                            confidence: 0.4,
                            strategy: "heuristic",
                            resolutionAuthority: "heuristic_reference",
                        },
                    ],
                    notes: [],
                    exactReferences: [],
                    testReferences: [
                        {
                            file: "leaf.test.ts",
                            symbolId: "testLeaf",
                            symbolLabel: "test('leaf')",
                            span: { startLine: 1, endLine: 1 },
                            site: { file: "leaf.test.ts", startLine: 1 },
                            siteProvenance: "recorded_call_site",
                            targetSymbolId: "leaf",
                            kind: "call",
                            confidence: 0.95,
                        },
                    ],
                } as unknown as CallGraphResponseEnvelope;
            }
            return {
                status: "ok",
                path: repo,
                symbolRef: { file: seed.file, symbolId: seed.symbolId },
                supported: true,
                direction: "callers",
                depth: 3,
                limit: 50,
                nodes: [leaf2, wrapper],
                edges: [
                    {
                        srcSymbolId: wrapper.symbolId,
                        dstSymbolId: leaf2.symbolId,
                        kind: "call",
                        site: { file: "wrapper.ts", startLine: 1 },
                        confidence: 1,
                        resolutionAuthority: "direct_binding",
                    },
                ],
                notes: [],
                exactReferences: [],
            } as unknown as CallGraphResponseEnvelope;
        },
    };

    // Default call without includeIndirectTests leaves payload completely unchanged.
    const defaultResult = await detectChangeImpact(
        { path: repo, codebaseRoot: repo, baseRef: "HEAD", depth: 3, limit: 50 },
        basePorts,
    );
    assert.equal("indirectTestReferences" in defaultResult, false);
    assert.equal("indirectTestReferenceCoverage" in defaultResult, false);
    assert.equal("indirectTestReferenceCount" in defaultResult.completeness, false);
    assert.equal("indirectTestReferences" in defaultResult.omitted, false);
    assert.deepEqual(defaultResult.directSeedTestReferences?.map((r) => r.symbolId), ["testLeaf"]);

    // Opt-in includeIndirectTests surfaces wrapper tests with shortest chains,
    // retains distinct seed causes (leaf and leaf2 -> wrapper), ranks proof-backed
    // before heuristic, keeps recorded vs fallback provenance distinct, flags stale
    // tests, and omits deleted test files while disclosing them.
    const indirectResult = await detectChangeImpact(
        { path: repo, codebaseRoot: repo, baseRef: "HEAD", depth: 3, limit: 50, includeIndirectTests: true },
        {
            ...basePorts,
            callerTests: async (_root, callerIds) => {
                assert.deepEqual(callerIds, ["wrapper", "heuristicCaller", "cycleB", "cycleA"]);
                return {
                    status: "ok",
                    warnings: ["IMPACT_INDIRECT_TESTS_MISSING_FILES", "IMPACT_INDIRECT_TESTS_STALE"],
                    testReferencesByTarget: new Map([
                        ["wrapper", [
                            {
                                file: "wrapper.test.ts",
                                symbolId: "testWrapper",
                                symbolLabel: "test('wrapper')",
                                span: { startLine: 1, endLine: 1 },
                                site: { file: "wrapper.test.ts", startLine: 1, endLine: 1 },
                                siteProvenance: "recorded_call_site",
                                targetSymbolId: "wrapper",
                                kind: "call",
                                confidence: 0.95,
                                sourceState: "fresh",
                            },
                            // Duplicate entry for wrapper must deduplicate per (seed, caller, test, site)
                            {
                                file: "wrapper.test.ts",
                                symbolId: "testWrapper",
                                symbolLabel: "test('wrapper')",
                                span: { startLine: 1, endLine: 1 },
                                site: { file: "wrapper.test.ts", startLine: 1, endLine: 1 },
                                siteProvenance: "recorded_call_site",
                                targetSymbolId: "wrapper",
                                kind: "call",
                                confidence: 0.95,
                                sourceState: "fresh",
                            },
                            {
                                file: "deleted.test.ts",
                                symbolId: "testDeleted",
                                symbolLabel: "test('deleted')",
                                span: { startLine: 1, endLine: 1 },
                                site: { file: "deleted.test.ts", startLine: 1 },
                                siteProvenance: "recorded_call_site",
                                targetSymbolId: "wrapper",
                                kind: "call",
                                confidence: 0.95,
                                sourceState: "missing",
                            },
                        ]],
                        ["cycleB", [
                            {
                                file: "cycle.test.ts",
                                symbolId: "testCycleB",
                                symbolLabel: "test('cycleB')",
                                span: { startLine: 4, endLine: 8 },
                                site: { file: "cycle.test.ts", startLine: 4 },
                                siteProvenance: "symbol_start_fallback",
                                targetSymbolId: "cycleB",
                                kind: "call",
                                confidence: 0.65,
                                sourceState: "stale",
                            },
                        ]],
                        ["heuristicCaller", [
                            {
                                file: "a-heuristic.test.ts",
                                symbolId: "testHeuristic",
                                symbolLabel: "test('heuristic')",
                                span: { startLine: 1, endLine: 2 },
                                site: { file: "a-heuristic.test.ts", startLine: 2 },
                                siteProvenance: "recorded_call_site",
                                targetSymbolId: "heuristicCaller",
                                kind: "call",
                                confidence: 0.95,
                                sourceState: "fresh",
                            },
                        ]],
                    ]),
                };
            },
        },
    );

    assert.deepEqual(
        indirectResult.indirectTestReferences?.map((r) => ({
            seed: r.seedSymbolId,
            caller: r.callerSymbolId,
            test: r.symbolId,
            distance: r.distance,
            evidence: r.evidenceClass,
            provenance: r.siteProvenance,
            hasCallSite: "callSite" in r,
            sourceState: r.sourceState,
        })),
        [
            {
                seed: "leaf",
                caller: "wrapper",
                test: "testWrapper",
                distance: 1,
                evidence: "proof_backed",
                provenance: "recorded_call_site",
                hasCallSite: true,
                sourceState: undefined,
            },
            {
                seed: "leaf2",
                caller: "wrapper",
                test: "testWrapper",
                distance: 1,
                evidence: "proof_backed",
                provenance: "recorded_call_site",
                hasCallSite: true,
                sourceState: undefined,
            },
            {
                seed: "leaf",
                caller: "cycleB",
                test: "testCycleB",
                distance: 2,
                evidence: "proof_backed",
                provenance: "symbol_start_fallback",
                hasCallSite: false,
                sourceState: "stale",
            },
            {
                seed: "leaf",
                caller: "heuristicCaller",
                test: "testHeuristic",
                distance: 1,
                evidence: "heuristic",
                provenance: "recorded_call_site",
                hasCallSite: true,
                sourceState: undefined,
            },
        ],
    );
    assert.deepEqual(
        indirectResult.indirectTestReferences?.[2]?.callerChain.map((e) => `${e.callerSymbolId}->${e.calleeSymbolId}`),
        ["wrapper->leaf", "cycleB->wrapper"],
    );
    assert.equal(indirectResult.completeness.indirectTestReferenceCount, 4);
    assert.equal(indirectResult.indirectTestReferenceCoverage?.scope, "impacted_caller_persisted_tests_only");
    assert.equal(indirectResult.indirectTestReferenceCoverage?.exhaustive, false);
    assert.equal(indirectResult.indirectTestReferenceCoverage?.inspectedCallerCount, 4);
    assert.equal(indirectResult.indirectTestReferenceCoverage?.staleTestFileCount, 1);
    assert.equal(indirectResult.indirectTestReferenceCoverage?.missingTestFileCount, 1);
    assert.ok(indirectResult.warnings.includes("IMPACT_INDIRECT_TESTS_STALE"));
    assert.ok(indirectResult.warnings.includes("IMPACT_INDIRECT_TESTS_MISSING_FILES"));

    // Corrupt shard disclosure: never fabricates test suggestions and surfaces corrupt_navigation.
    const corruptResult = await detectChangeImpact(
        { path: repo, codebaseRoot: repo, baseRef: "HEAD", depth: 3, limit: 50, includeIndirectTests: true },
        {
            ...basePorts,
            callerTests: async () => ({ status: "unavailable", reason: "corrupt_relationship_navigation" }),
        },
    );
    assert.deepEqual(corruptResult.indirectTestReferences, []);
    assert.ok(corruptResult.warnings.includes("IMPACT_INDIRECT_TESTS_UNAVAILABLE"));
    assert.ok(corruptResult.completeness.reasons.includes("corrupt_navigation"));
    assert.equal(corruptResult.indirectTestReferenceCoverage?.unavailableReason, "corrupt_relationship_navigation");

    // 20 KiB byte budget trims indirectTestReferences without evicting seeds, impacted, or directSeedTestReferences.
    const manyIndirectTests = Array.from({ length: 400 }, (_, i) => ({
        file: `tests/indirect-${String(i).padStart(4, "0")}-long-suite-path-name.test.ts`,
        symbolId: `indirect-test-${i}`,
        symbolLabel: `test('indirect ${i}')`,
        span: { startLine: 1, endLine: 5 },
        site: { file: `tests/indirect-${String(i).padStart(4, "0")}-long-suite-path-name.test.ts`, startLine: 2 },
        siteProvenance: "recorded_call_site" as const,
        targetSymbolId: "wrapper",
        kind: "call" as const,
        confidence: 0.95,
        sourceState: "fresh" as const,
    }));
    const budgetedResult = await detectChangeImpact(
        { path: repo, codebaseRoot: repo, baseRef: "HEAD", depth: 3, limit: 50, includeIndirectTests: true },
        {
            ...basePorts,
            callerTests: async () => ({
                status: "ok",
                testReferencesByTarget: new Map([["wrapper", manyIndirectTests]]),
            }),
        },
    );
    assert.ok(Buffer.byteLength(JSON.stringify(budgetedResult), "utf8") <= DETECT_CHANGES_RESPONSE_MAX_UTF8_BYTES);
    assert.deepEqual(budgetedResult.seeds, defaultResult.seeds);
    assert.deepEqual(budgetedResult.impacted, defaultResult.impacted);
    assert.deepEqual(budgetedResult.directSeedTestReferences, defaultResult.directSeedTestReferences);
    assert.ok((budgetedResult.omitted.indirectTestReferences ?? 0) > 0);
    assert.ok(budgetedResult.warnings.includes("IMPACT_RESPONSE_BYTE_LIMIT"));

    // Cancellation propagates cleanly without publishing partial results.
    const abortController = new AbortController();
    await assert.rejects(
        detectChangeImpact(
            { path: repo, codebaseRoot: repo, baseRef: "HEAD", depth: 3, limit: 50, includeIndirectTests: true },
            {
                ...basePorts,
                callerTests: async () => {
                    abortController.abort(new Error("cancelled during callerTests"));
                    return { status: "ok", testReferencesByTarget: new Map() };
                },
            },
            abortController.signal,
        ),
        /cancelled during callerTests/,
    );

    // Cross-root callers are excluded from indirect test queries.
    let crossRootQueried = false;
    const crossRootResult = await detectChangeImpact(
        { path: repo, codebaseRoot: repo, baseRef: "HEAD", depth: 1, limit: 50, includeIndirectTests: true },
        {
            outline: async () => ({
                status: "ok",
                path: path.join(repo, "..", "other-root"),
                file: "leaf.ts",
                outline: { symbols: [{ ...leaf, kind: "function" }] },
                hasMore: false,
            } as FileOutlineResponseEnvelope),
            callers: basePorts.callers,
            callerTests: async () => {
                crossRootQueried = true;
                return { status: "ok", testReferencesByTarget: new Map() };
            },
        },
    );
    assert.equal(crossRootQueried, false);
    assert.deepEqual(crossRootResult.indirectTestReferences, []);
});

test("detect_changes leading-trivia inspection enforces byte ceiling instead of unbounded readFile", async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "satori-impact-trivia-bounded-"));
    try {
        execFileSync("git", ["init", "-q"], { cwd: repo });
        execFileSync("git", ["config", "user.email", "fixture@example.invalid"], { cwd: repo });
        execFileSync("git", ["config", "user.name", "Fixture"], { cwd: repo });
        const padding = `${"// pad\n".repeat(1_250_000)}`; // ~8.75 MiB (> 8 MiB READ_FILE_MAX_BYTES_DEFAULT)
        const base = `class C {\n  a = 1;\n\n  m() {\n    return 1;\n  }\n}\n${padding}`;
        const edited = `class C {\n  a = 1;\n\n  /**\n   * Doc.\n   */\n  @trace\n  m() {\n    return 1;\n  }\n}\n${padding}`;
        fs.writeFileSync(path.join(repo, "a.ts"), base);
        execFileSync("git", ["add", "."], { cwd: repo });
        execFileSync("git", ["commit", "-qm", "base"], { cwd: repo });
        fs.writeFileSync(path.join(repo, "a.ts"), edited);

        const result = await detectChangeImpact({ path: repo, codebaseRoot: repo, baseRef: "HEAD", depth: 1, limit: 20 }, {
            outline: async (file) => ({
                status: "ok",
                path: repo,
                file,
                outline: {
                    symbols: [
                        { symbolId: "C", symbolLabel: "class C", kind: "class", language: "typescript", file, span: { startLine: 1, endLine: 11 } },
                        { symbolId: "a", symbolLabel: "a", kind: "property", language: "typescript", file, span: { startLine: 2, endLine: 2 } },
                        { symbolId: "m", symbolLabel: "m()", kind: "method", language: "typescript", file, span: { startLine: 8, endLine: 10 } },
                    ],
                },
                hasMore: false,
            } as unknown as FileOutlineResponseEnvelope),
            callers: async (_root, symbol) => ({
                status: "ok",
                path: repo,
                symbolRef: { file: symbol.file, symbolId: symbol.symbolId },
                supported: true,
                direction: "callers",
                depth: 1,
                limit: 20,
                nodes: [{ symbolId: symbol.symbolId, symbolLabel: symbol.symbolLabel ?? symbol.symbolId, file: symbol.file, language: "typescript", span: symbol.span }],
                edges: [],
                notes: [],
                exactReferences: [],
            } as unknown as CallGraphResponseEnvelope),
        });
        // Unbounded readFile reads >8 MiB and promotes lines 4-7 to method m;
        // bounded reader refuses FILE_TOO_LARGE and degrades cleanly to enclosing class C.
        assert.deepEqual(result.seeds.map((s) => s.symbolId), ["C"]);
    } finally {
        fs.rmSync(repo, { recursive: true, force: true });
    }
});

test("callers cannot empty the changed-file list, and files beyond the analysis limit are reported", async t => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "satori-impact-file-list-"));
    t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
    const files = Array.from({ length: 73 }, (_, index) => `packages/p/file-${String(index).padStart(2, "0")}.ts`);
    const write = (value: number) => files.forEach(file => fs.writeFileSync(path.join(repo, file), `export const v = ${value};\n`));
    execFileSync("git", ["init", "-q"], { cwd: repo });
    fs.mkdirSync(path.join(repo, "packages/p"), { recursive: true });
    write(1);
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "base"], { cwd: repo });
    write(2);
    const outlined: string[] = [];
    const result = await detectChangeImpact({ path: repo, codebaseRoot: repo, baseRef: "HEAD", depth: 1, limit: 25 }, {
        outline: async (file) => {
            outlined.push(file);
            return { status: "ok", path: repo, file, outline: { symbols: [{ ...node("s".repeat(300) + file, file), kind: "variable" }] },
                hasMore: false } as unknown as FileOutlineResponseEnvelope;
        },
        callers: async (_root, seed) => {
            const caller = node("c".repeat(300) + seed.file, "other.ts");
            return {
                status: "ok", path: repo, symbolRef: seed, supported: true, nodes: [seed, caller],
                edges: [{ srcSymbolId: caller.symbolId, dstSymbolId: seed.symbolId, kind: "call",
                    site: { file: caller.file, startLine: 1 }, confidence: 1, resolutionAuthority: "direct_binding" }],
                notes: [], exactReferences: [],
            } as unknown as CallGraphResponseEnvelope;
        },
    });
    assert.ok(Buffer.byteLength(JSON.stringify(result))
        <= DETECT_CHANGES_RESPONSE_MAX_UTF8_BYTES - DETECT_CHANGES_REVISION_RESERVED_BYTES);
    assert.ok(result.omitted.impacted > 0 && result.omitted.seeds > 0, "callers and seeds must overflow the response");
    assert.ok(result.impacted.length > 0);
    assert.deepEqual(result.changedFiles, files);
    assert.deepEqual(outlined, files.slice(0, 50));
    assert.equal(result.completeness.analyzedFileCount, 50);
    assert.ok(result.warnings.includes("IMPACT_CHANGED_FILES_NOT_ANALYZED:23"));
    const sha256 = { commit: "f".repeat(64), dirty: false };
    const revision = { publicationId: "0".repeat(36), indexed: sha256, current: sha256 };
    assert.ok(Buffer.byteLength(JSON.stringify({ revision })) <= DETECT_CHANGES_REVISION_RESERVED_BYTES);
});
