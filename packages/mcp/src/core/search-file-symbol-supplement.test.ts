import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { RelationshipRecord, SymbolRecord, SymbolRegistry } from "@satori-code/core";
import { supplementSearchFileSymbols } from "./search-file-symbol-supplement.js";
import { buildSearchQueryPlan } from "./search-query-planning.js";
import { prepareSearchRerankStructuralRelationships } from "./search-rerank-structural-context.js";

function fixture(source: string, names: string[], file = "src/owner.ts") {
    const hash = crypto.createHash("sha256").update(source).digest("hex");
    const lines = source.split("\n");
    const symbols: SymbolRecord[] = names.map((name, index) => ({
        symbolKey: `key-${index}`, symbolInstanceId: `instance-${index}`,
        file, fileHash: hash, name, qualifiedName: name, label: `function ${name}`,
        language: "typescript", kind: "function", parentQualifiedNamePath: [],
        extractorVersion: "fixture", span: { startLine: index + 1, endLine: index + 1 },
    }));
    const registry = {
        manifest: { files: [{ path: file, hash }] },
        symbolsByFile: new Map([[file, symbols]]),
    } as unknown as SymbolRegistry;
    const reader = async (_root: string, relativeFile: string) => ({
        canonicalRoot: "/repo", relativeFile, source,
        sourceBytes: Buffer.from(source), observedHash: hash,
    });
    return { file, symbols, registry, reader, lines };
}

test("retrieved file evidence recovers the comparator and preserves exact registry ownership", async () => {
    const f = fixture([
        "function useEffect() { return updateEffect(); }",
        "function areHookInputsEqual() { if(ignorePreviousDependencies) return false; /* comparing lengths */ return true; }",
    ].join("\n"), ["useEffect", "areHookInputsEqual"]);
    const results = await supplementSearchFileSymbols({
        candidates: [{ relativePath: f.file, ownerSymbolInstanceId: f.symbols[0].symbolInstanceId }],
        lexicalTerms: buildSearchQueryPlan("where are useEffect dependencies compared", true).lexicalTerms,
        registry: f.registry, codebaseRoot: "/repo", readSourceEvidence: f.reader,
    });
    assert.equal(results.length, 1);
    assert.equal(results[0].ownerSymbolInstanceId, f.symbols[1].symbolInstanceId);
    assert.equal(results[0].startLine, 2);
    assert.equal(results[0].content, f.lines[1]);
});

test("a whole file candidate supplies PNG implementation symbols rather than becoming a function", async () => {
    const f = fixture([
        "const exportToBlob = () => { const mimeType = MIME_TYPES.png; return canvas.export(); };",
        "const exportToSvg = () => svg.serialize();",
    ].join("\n"), ["exportToBlob", "exportToSvg"], "packages/utils/src/export.ts");
    const original = { relativePath: f.file, startLine: 1, endLine: 2, symbolKind: "file" };
    const results = await supplementSearchFileSymbols({
        candidates: [original], lexicalTerms: buildSearchQueryPlan("where does the drawing export as PNG", true).lexicalTerms,
        registry: f.registry, codebaseRoot: "/repo", readSourceEvidence: f.reader,
    });
    assert.deepEqual(results.map((result) => result.symbolLabel), ["function exportToBlob"]);
    assert.equal(original.symbolKind, "file");
});

test("table emission is recovered independently of a generator declaration", async () => {
    const f = fixture([
        "void RegisterCodeGenerator() { registry.add(generator); }",
        "void GenTable() { code += table; }",
    ].join("\n"), ["RegisterCodeGenerator", "GenTable"], "src/idl_gen_cpp.cpp");
    const results = await supplementSearchFileSymbols({
        candidates: [{ relativePath: f.file }],
        lexicalTerms: buildSearchQueryPlan("where does the C++ generator emit code for a table", true).lexicalTerms,
        registry: f.registry, codebaseRoot: "/repo", readSourceEvidence: f.reader,
    });
    assert.ok(results.some((result) => result.symbolLabel === "function GenTable"));
});

test("source mismatch fails closed and file names alone cannot supply relevance", async () => {
    const f = fixture("function run() { return 1; }", ["run"], "src/table_generator.ts");
    const input = { candidates: [{ relativePath: f.file }], registry: f.registry,
        codebaseRoot: "/repo", lexicalTerms: buildSearchQueryPlan("table generator", true).lexicalTerms };
    assert.deepEqual(await supplementSearchFileSymbols({ ...input, readSourceEvidence: f.reader }), []);
    assert.deepEqual(await supplementSearchFileSymbols({
        ...input, lexicalTerms: buildSearchQueryPlan("run return", true).lexicalTerms,
        readSourceEvidence: async (root, relativeFile) => ({ ...await f.reader(root, relativeFile), observedHash: "changed" }),
    }), []);
});

test("partial chunks recover complete evidence and existing complete symbols retain their candidate identity", async () => {
    const f = fixture("function emitTable() {\n  return table.code; }", ["emitTable"]);
    f.symbols[0].span.endLine = 2;
    const input = { registry: f.registry, codebaseRoot: "/repo", readSourceEvidence: f.reader,
        lexicalTerms: buildSearchQueryPlan("emit code for a table", true).lexicalTerms };
    assert.equal((await supplementSearchFileSymbols({ ...input, candidates: [{ relativePath: f.file,
        ownerSymbolInstanceId: f.symbols[0].symbolInstanceId, startLine: 2, endLine: 2 }] })).length, 1);
    const complete = { relativePath: f.file,
        ownerSymbolInstanceId: f.symbols[0].symbolInstanceId, startLine: 1, endLine: 2 };
    const preferred = await supplementSearchFileSymbols({ ...input, candidates: [complete] });
    assert.equal(preferred.length, 1);
    assert.equal(preferred[0], complete);
});

test("repeated wrapper declarations cannot crowd an earlier equally matching implementation file out of refinement", async () => {
    const implementation = fixture("function exportToBlob() { return image.png; }", ["exportToBlob"], "src/export.ts");
    const wrappers = [1, 2, 3].map((index) => fixture([
        "function exportOne() { return image; }",
        "function exportTwo() { return image; }",
    ].join("\n"), ["exportOne", "exportTwo"], `src/wrappers${index}.ts`));
    const files = [implementation, ...wrappers];
    const registry = {
        manifest: { files: files.flatMap((file) => file.registry.manifest.files) },
        symbolsByFile: new Map(files.map((file) => [file.file, file.symbols])),
    } as unknown as SymbolRegistry;
    const reads: string[] = [];
    const results = await supplementSearchFileSymbols({
        candidates: files.map((file) => ({ relativePath: file.file })),
        lexicalTerms: buildSearchQueryPlan("export image as PNG", true).lexicalTerms,
        registry, codebaseRoot: "/repo",
        readSourceEvidence: async (root, file) => {
            reads.push(file);
            return files.find((entry) => entry.file === file)!.reader(root, file);
        },
    });
    assert.equal(reads.length, 4);
    assert.equal(reads[0], implementation.file);
    assert.ok(results.some((result) => result.relativePath === implementation.file));
});

test("the declaration lane retains a generator implementation below the retrieved file window", async () => {
    const noise = Array.from({ length: 16 }, (_, index) => fixture("function run() { return 1; }", ["run"], `src/noise${index}.ts`));
    const generator = fixture("void GenTable() { code += table; }", ["GenTable"], "src/idl_gen_cpp.cpp");
    const files = [...noise, generator];
    const registry = { manifest: { files: files.flatMap((file) => file.registry.manifest.files) },
        symbolsByFile: new Map(files.map((file) => [file.file, file.symbols])) } as unknown as SymbolRegistry;
    const reads: string[] = [];
    const results = await supplementSearchFileSymbols({
        candidates: files.map((file) => ({ relativePath: file.file })),
        lexicalTerms: buildSearchQueryPlan("where does the C++ generator emit code for a table", true).lexicalTerms,
        registry, codebaseRoot: "/repo", readSourceEvidence: async (root, file) => {
            reads.push(file);
            return files.find((entry) => entry.file === file)!.reader(root, file);
        },
    });
    assert.ok(reads.length <= 6);
    assert.ok(results.some((result) => result.relativePath === generator.file && result.symbolLabel === "function GenTable"));
});

async function supplementFixtures(files: ReturnType<typeof fixture>[], query: string,
    candidates = files.map((file) => ({ relativePath: file.file }))) {
    const registry = { manifest: { files: files.flatMap((file) => file.registry.manifest.files) },
        symbolsByFile: new Map(files.map((file) => [file.file, file.symbols])) } as unknown as SymbolRegistry;
    const reads: string[] = [];
    const results = await supplementSearchFileSymbols({
        candidates, lexicalTerms: buildSearchQueryPlan(query, true).lexicalTerms,
        registry, codebaseRoot: "/repo", readSourceEvidence: async (root, file) => {
            reads.push(file);
            return files.find((entry) => entry.file === file)!.reader(root, file);
        },
    });
    return { results, reads };
}

test("path context admits an exact source-only owner below both old file windows", async () => {
    const noise = Array.from({ length: 7 }, (_, index) => fixture(
        "function encodeRecord() { return record; }", ["encodeRecord"], `src/noise${index}.ts`));
    const owner = fixture("function create() { return payload; }", ["create"], "src/record/encoder.ts");
    const { results, reads } = await supplementFixtures([...noise, owner], "record encoder payload");
    assert.deepEqual(reads.slice(0, 3), noise.slice(0, 3).map((file) => file.file));
    assert.ok(reads.length <= 6);
    assert.equal(results.length, 1);
    assert.equal(results[0].ownerSymbolInstanceId, owner.symbols[0].symbolInstanceId);
    assert.equal(results[0].relativePath, owner.file);
    assert.equal(results[0].startLine, 1);
    assert.equal(results[0].endLine, 1);
    assert.deepEqual(owner.symbols[0].parentQualifiedNamePath, []);
});

test("context does not admit one-term name evidence or path-only source evidence", async () => {
    const owner = fixture("return 1;\nreturn record;", ["payload", "create"], "src/record/encoder.ts");
    const { results } = await supplementFixtures([owner], "record encoder payload");
    assert.deepEqual(results, []);
    const withoutContext = fixture("return payload;", ["create"], "src/record.ts");
    assert.deepEqual((await supplementFixtures([withoutContext], "record encoder payload")).results, []);
});

test("stronger symbols precede source-only matches and preserve full-span identity", async () => {
    const names = [...Array.from({ length: 11 }, (_, index) => `entry${index}`), "create"];
    const owner = fixture(names.map((_, index) => index < 11
        ? "return payload + record;" : "return payload;").join("\n"), names, "src/record/encoder.ts");
    const complete = { relativePath: owner.file, ownerSymbolInstanceId: owner.symbols[11].symbolInstanceId,
        startLine: 12, endLine: 12, content: "original payload", symbolLabel: "original label" };
    const { results, reads } = await supplementFixtures([owner], "record encoder payload", [complete]);
    assert.deepEqual(results.slice(0, 6).map((result) => result.startLine), [1, 2, 3, 4, 5, 6]);
    assert.deepEqual(results.map((result) => result.startLine), Array.from({ length: 12 }, (_, index) => index + 1));
    assert.equal(results[11], complete);
    assert.equal(reads.length, 1);
});

test("recovery returns all eligible symbols without per-file or total count quotas", async () => {
    const names = Array.from({ length: 60 }, (_, index) => `entry${index}`);
    const files = ["src/record/encoder-a.ts", "src/record/encoder-b.ts", "src/plain.ts"]
        .map((file) => fixture(names.map(() => "return payload + record;").join("\n"), names, file));
    const { results, reads } = await supplementFixtures(files, "record encoder payload");
    assert.equal(results.length, 180);
    assert.equal(reads.length, 3);
    assert.deepEqual(results.map((result) => [result.relativePath, result.startLine]),
        files.flatMap((file) => names.map((_, index) => [file.file, index + 1])));
});

test("declaration overlap cannot consume the additional file budget", async () => {
    const retrieved = ["src/emit_code_table.ts", "src/emit_code_table_cache.ts", "src/emit_code_table_writer.ts"]
        .map((file) => fixture("function emitCodeTable() { return code + table; }", ["emitCodeTable"], file));
    const generator = fixture("void GenTable() { code += table; }", ["GenTable"], "src/idl_gen_cpp.cpp");
    const files = [...retrieved, generator];
    for (const file of files) {
        file.symbols.forEach((symbol, index) => {
            symbol.symbolInstanceId = `${file.file}#${index}`;
        });
    }
    const { results, reads } = await supplementFixtures(files, "where does the C++ generator emit code for a table");
    assert.equal(results.length, 1);
    const [table] = results;
    assert.equal(table.relativePath, generator.file);
    assert.equal(table.ownerSymbolInstanceId, generator.symbols[0].symbolInstanceId);
    assert.equal(table.startLine, 1);
    assert.equal(table.endLine, 1);
    assert.equal(table.content, generator.lines[0]);
    assert.deepEqual(reads, files.map((file) => file.file));
    assert.equal(new Set(reads).size, reads.length);
    assert.ok(reads.length <= 6);
});

test("disjoint declaration files keep retrieval-lane selection and output unchanged", async () => {
    const retrieved = [0, 1, 2].map((index) => fixture("function run() { return 1; }", ["run"], `src/retrieved${index}.ts`));
    const declarations = [
        fixture("void GenTable() { code += table; }", ["GenTable"], "src/idl_gen_cpp.cpp"),
        fixture("function emitCode() { return table; }", ["emitCode"], "src/idl_gen_code.ts"),
        fixture("function generateTable() { return code; }", ["generateTable"], "src/table_emitter.ts"),
    ];
    const files = [...retrieved, ...declarations];
    for (const file of files) {
        file.symbols.forEach((symbol, index) => {
            symbol.symbolInstanceId = `${file.file}#${index}`;
        });
    }
    const { results, reads } = await supplementFixtures(files, "where does the C++ generator emit code for a table");
    assert.deepEqual(reads, files.map((file) => file.file));
    assert.equal(new Set(reads).size, reads.length);
    assert.ok(reads.length <= 6);
    assert.deepEqual(results.map((result) => [result.relativePath, result.ownerSymbolInstanceId,
        result.startLine, result.endLine]),
    declarations.map((file) => [file.file, file.symbols[0].symbolInstanceId, 1, 1]));
});

test("long owners between 401 and 1,000 lines are admitted with bounded preview content", async () => {
    const bodyLines = [
        "export function createCloudSyncService() {",
        ...Array.from({ length: 420 }, (_, index) => `  const step_${index} = enforceRateLimit(${index});`),
        "  return { push, pull };",
        "}",
    ];
    const source = bodyLines.join("\n");
    const hash = crypto.createHash("sha256").update(source).digest("hex");
    const symbol: SymbolRecord = {
        symbolKey: "sync:createCloudSyncService",
        symbolInstanceId: "inst-cloud-sync",
        file: "apps/api/src/sync/sync-service.ts",
        fileHash: hash,
        name: "createCloudSyncService",
        qualifiedName: "createCloudSyncService",
        label: "function createCloudSyncService",
        language: "typescript",
        kind: "function",
        parentQualifiedNamePath: [],
        extractorVersion: "fixture",
        span: { startLine: 1, endLine: bodyLines.length },
    };
    const registry = {
        manifest: { files: [{ path: symbol.file, hash }] },
        symbolsByFile: new Map([[symbol.file, [symbol]]]),
        symbolsByInstanceId: new Map([[symbol.symbolInstanceId, symbol]]),
    } as unknown as SymbolRegistry;
    const results = await supplementSearchFileSymbols({
        candidates: [{ relativePath: symbol.file }],
        lexicalTerms: buildSearchQueryPlan("enforce sync rate limits push pull", true).lexicalTerms,
        registry,
        codebaseRoot: "/repo",
        readSourceEvidence: async (_root, relativeFile) => ({
            canonicalRoot: "/repo",
            relativeFile,
            source,
            sourceBytes: Buffer.from(source),
            observedHash: hash,
        }),
    });
    assert.equal(results.length, 1);
    assert.equal(results[0]!.ownerSymbolInstanceId, symbol.symbolInstanceId);
    assert.equal(results[0]!.startLine, 1);
    assert.equal(results[0]!.endLine, bodyLines.length);
    assert.equal(String(results[0]!.content).split("\n").length, 400);
});

test("verified high-confidence CALLS edges admit matching callees from top retrieved owners", async () => {
    const callerSource = "func FromData() { return permutateMatches(groups) }";
    const calleeSource = "func permutateMatches(groups [][]string) [][]string { return buildCombinations(groups) }";
    const callerHash = crypto.createHash("sha256").update(callerSource).digest("hex");
    const calleeHash = crypto.createHash("sha256").update(calleeSource).digest("hex");
    const callerSym: SymbolRecord = {
        symbolKey: "go:FromData",
        symbolInstanceId: "inst-from-data",
        file: "pkg/custom_detectors/entry.go",
        fileHash: callerHash,
        name: "FromData",
        qualifiedName: "FromData",
        label: "function FromData",
        language: "go",
        kind: "function",
        parentQualifiedNamePath: [],
        extractorVersion: "fixture",
        span: { startLine: 1, endLine: 1 },
    };
    const calleeSym: SymbolRecord = {
        symbolKey: "go:permutateMatches",
        symbolInstanceId: "inst-permutate",
        file: "pkg/custom_detectors/combinator.go",
        fileHash: calleeHash,
        name: "permutateMatches",
        qualifiedName: "permutateMatches",
        label: "function permutateMatches",
        language: "go",
        kind: "function",
        parentQualifiedNamePath: [],
        extractorVersion: "fixture",
        span: { startLine: 1, endLine: 1 },
    };
    const registry = {
        manifest: { files: [{ path: callerSym.file, hash: callerHash }, { path: calleeSym.file, hash: calleeHash }] },
        symbolsByFile: new Map([[callerSym.file, [callerSym]], [calleeSym.file, [calleeSym]]]),
        symbolsByInstanceId: new Map([[callerSym.symbolInstanceId, callerSym], [calleeSym.symbolInstanceId, calleeSym]]),
    } as unknown as SymbolRegistry;
    const relationships: RelationshipRecord[] = [{
        type: "CALLS",
        sourceInstanceId: callerSym.symbolInstanceId,
        targetInstanceId: calleeSym.symbolInstanceId,
        sourceKey: callerSym.symbolKey,
        targetKey: calleeSym.symbolKey,
        sourceFile: callerSym.file,
        targetFile: calleeSym.file,
        confidence: "high",
        resolutionAuthority: "direct_binding",
    } as unknown as RelationshipRecord];
    const preparedStructuralRelationships = prepareSearchRerankStructuralRelationships(relationships);
    const readSourceEvidence = async (_root: string, relativeFile: string) => {
        const source = relativeFile === callerSym.file ? callerSource : calleeSource;
        const hash = relativeFile === callerSym.file ? callerHash : calleeHash;
        return { canonicalRoot: "/repo", relativeFile, source, sourceBytes: Buffer.from(source), observedHash: hash };
    };
    const lexicalTerms = buildSearchQueryPlan("build combinations of multiple named capture groups", true).lexicalTerms;

    // Without relationships: callee in a different file is not admitted.
    const withoutGraph = await supplementSearchFileSymbols({
        candidates: [{ relativePath: callerSym.file, ownerSymbolInstanceId: callerSym.symbolInstanceId }],
        lexicalTerms,
        registry,
        codebaseRoot: "/repo",
        readSourceEvidence,
    });
    assert.equal(withoutGraph.some((row) => row.ownerSymbolInstanceId === calleeSym.symbolInstanceId), false);

    // With prepared high-confidence CALLS: callee is admitted cleanly.
    const withGraph = await supplementSearchFileSymbols({
        candidates: [{ relativePath: callerSym.file, ownerSymbolInstanceId: callerSym.symbolInstanceId }],
        lexicalTerms,
        registry,
        codebaseRoot: "/repo",
        preparedStructuralRelationships,
        readSourceEvidence,
    });
    assert.equal(withGraph.some((row) => row.ownerSymbolInstanceId === calleeSym.symbolInstanceId), true);
});

test("graph callee admission bounds disk reads independently of matches and filters ineligible files before reading", async () => {
    const callerSource = "func Seed() { callMany() }";
    const callerHash = crypto.createHash("sha256").update(callerSource).digest("hex");
    const callerSym: SymbolRecord = {
        symbolKey: "go:Seed",
        symbolInstanceId: "inst-seed",
        file: "pkg/seed.go",
        fileHash: callerHash,
        name: "Seed",
        qualifiedName: "Seed",
        label: "function Seed",
        language: "go",
        kind: "function",
        parentQualifiedNamePath: [],
        extractorVersion: "fixture",
        span: { startLine: 1, endLine: 1 },
    };
    const manifestFiles = [{ path: callerSym.file, hash: callerHash, language: "go" }];
    const symbolsByFile = new Map<string, SymbolRecord[]>([[callerSym.file, [callerSym]]]);
    const symbolsByInstanceId = new Map<string, SymbolRecord>([[callerSym.symbolInstanceId, callerSym]]);
    const relationships: RelationshipRecord[] = [];
    const sourceByFile = new Map<string, { source: string; hash: string }>([
        [callerSym.file, { source: callerSource, hash: callerHash }],
    ]);

    for (let i = 0; i < 40; i += 1) {
        const file = i < 10 ? `ignored/skip_${i}.go` : `pkg/callee_${i}.go`;
        const source = `func helper_${i}() { return ${i} }`;
        const hash = crypto.createHash("sha256").update(source).digest("hex");
        const sym: SymbolRecord = {
            symbolKey: `go:helper_${i}`,
            symbolInstanceId: `inst-callee-${i}`,
            file,
            fileHash: hash,
            name: `helper_${i}`,
            qualifiedName: `helper_${i}`,
            label: `function helper_${i}`,
            language: "go",
            kind: "function",
            parentQualifiedNamePath: [],
            extractorVersion: "fixture",
            span: { startLine: 1, endLine: 1 },
        };
        manifestFiles.push({ path: file, hash, language: "go" });
        symbolsByFile.set(file, [sym]);
        symbolsByInstanceId.set(sym.symbolInstanceId, sym);
        sourceByFile.set(file, { source, hash });
        relationships.push({
            type: "CALLS",
            sourceInstanceId: callerSym.symbolInstanceId,
            targetInstanceId: sym.symbolInstanceId,
            sourceKey: callerSym.symbolKey,
            targetKey: sym.symbolKey,
            sourceFile: callerSym.file,
            targetFile: sym.file,
            confidence: "high",
            resolutionAuthority: "direct_binding",
        } as unknown as RelationshipRecord);
    }

    const registry = {
        manifest: { files: manifestFiles },
        symbolsByFile,
        symbolsByInstanceId,
    } as unknown as SymbolRegistry;
    const reads: string[] = [];
    const preparedStructuralRelationships = prepareSearchRerankStructuralRelationships(relationships);
    const lexicalTerms = buildSearchQueryPlan("build combinations of multiple named capture groups", true).lexicalTerms;

    const results = await supplementSearchFileSymbols({
        candidates: [{ relativePath: callerSym.file, ownerSymbolInstanceId: callerSym.symbolInstanceId }],
        lexicalTerms,
        registry,
        codebaseRoot: "/repo",
        preparedStructuralRelationships,
        acceptsFile: (relativePath) => !relativePath.startsWith("ignored/"),
        readSourceEvidence: async (_root, relativeFile) => {
            reads.push(relativeFile);
            const entry = sourceByFile.get(relativeFile)!;
            return {
                canonicalRoot: "/repo",
                relativeFile,
                source: entry.source,
                sourceBytes: Buffer.from(entry.source),
                observedHash: entry.hash,
            };
        },
    });
    assert.equal(results.length, 0);
    assert.equal(reads.some((file) => file.startsWith("ignored/")), false, "ineligible files must never be read");
    assert.ok(reads.length <= 9, `expected <=9 total file reads, got ${reads.length}`);

    const abortController = new AbortController();
    abortController.abort();
    await assert.rejects(
        () => supplementSearchFileSymbols({
            candidates: [{ relativePath: callerSym.file, ownerSymbolInstanceId: callerSym.symbolInstanceId }],
            lexicalTerms,
            registry,
            codebaseRoot: "/repo",
            preparedStructuralRelationships,
            signal: abortController.signal,
            readSourceEvidence: async () => { throw new Error("must not read when aborted"); },
        }),
    );
});

test("graph callee admission enforces the 512 KiB byte cap before disk I/O and still inspects cached files", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "satori-graph-byte-cap-"));
    try {
        const callerFile = "pkg/seed.go";
        const callerSource = "func Seed() { callBig() }\nfunc cached_combinations_helper() { return capture_groups() }";
        const callerHash = crypto.createHash("sha256").update(callerSource).digest("hex");
        fs.mkdirSync(path.join(root, "pkg"), { recursive: true });
        fs.writeFileSync(path.join(root, callerFile), callerSource, "utf8");

        const callerSym: SymbolRecord = {
            symbolKey: "go:Seed",
            symbolInstanceId: "inst-seed",
            file: callerFile,
            fileHash: callerHash,
            name: "Seed",
            qualifiedName: "Seed",
            label: "function Seed",
            language: "go",
            kind: "function",
            parentQualifiedNamePath: [],
            extractorVersion: "fixture",
            span: { startLine: 1, endLine: 1 },
        };
        const cachedCalleeSym: SymbolRecord = {
            symbolKey: "go:cached_combinations_helper",
            symbolInstanceId: "inst-cached-callee",
            file: callerFile,
            fileHash: callerHash,
            name: "cached_combinations_helper",
            qualifiedName: "cached_combinations_helper",
            label: "function cached_combinations_helper",
            language: "go",
            kind: "function",
            parentQualifiedNamePath: [],
            extractorVersion: "fixture",
            span: { startLine: 2, endLine: 2 },
        };
        const manifestFiles = [{ path: callerFile, hash: callerHash, language: "go" }];
        const symbolsByFile = new Map<string, SymbolRecord[]>([[callerFile, [callerSym, cachedCalleeSym]]]);
        const symbolsByInstanceId = new Map<string, SymbolRecord>([
            [callerSym.symbolInstanceId, callerSym],
            [cachedCalleeSym.symbolInstanceId, cachedCalleeSym],
        ]);
        const relationships: RelationshipRecord[] = [];
        const pad = "x".repeat(200 * 1024);
        for (let i = 0; i < 3; i += 1) {
            const file = `pkg/big_${i}.go`;
            const source = `func big_${i}() {\n// ${pad}\n}\n`;
            const hash = crypto.createHash("sha256").update(source).digest("hex");
            fs.writeFileSync(path.join(root, file), source, "utf8");
            const sym: SymbolRecord = {
                symbolKey: `go:big_${i}`,
                symbolInstanceId: `inst-big-${i}`,
                file,
                fileHash: hash,
                name: `big_${i}`,
                qualifiedName: `big_${i}`,
                label: `function big_${i}`,
                language: "go",
                kind: "function",
                parentQualifiedNamePath: [],
                extractorVersion: "fixture",
                span: { startLine: 1, endLine: 3 },
            };
            manifestFiles.push({ path: file, hash, language: "go" });
            symbolsByFile.set(file, [sym]);
            symbolsByInstanceId.set(sym.symbolInstanceId, sym);
            relationships.push({
                type: "CALLS",
                sourceInstanceId: callerSym.symbolInstanceId,
                targetInstanceId: sym.symbolInstanceId,
                sourceKey: callerSym.symbolKey,
                targetKey: sym.symbolKey,
                sourceFile: callerSym.file,
                targetFile: sym.file,
                confidence: "high",
                resolutionAuthority: "direct_binding",
            } as unknown as RelationshipRecord);
        }
        // Fourth edge targets a symbol inside callerFile (already cached during primary file scan).
        relationships.push({
            type: "CALLS",
            sourceInstanceId: callerSym.symbolInstanceId,
            targetInstanceId: cachedCalleeSym.symbolInstanceId,
            sourceKey: callerSym.symbolKey,
            targetKey: cachedCalleeSym.symbolKey,
            sourceFile: callerSym.file,
            targetFile: cachedCalleeSym.file,
            confidence: "high",
            resolutionAuthority: "direct_binding",
        } as unknown as RelationshipRecord);

        const registry = {
            manifest: { files: manifestFiles },
            symbolsByFile,
            symbolsByInstanceId,
        } as unknown as SymbolRegistry;
        const preparedStructuralRelationships = prepareSearchRerankStructuralRelationships(relationships);
        const lexicalTerms = buildSearchQueryPlan("build combinations of capture groups", true).lexicalTerms;
        let totalGraphBytesRead = 0;
        const readCalls: Array<{ file: string; maxBytes?: number; readBytes: number }> = [];
        const { readCurrentSourceEvidence } = await import("./current-source-symbols.js");
        const results = await supplementSearchFileSymbols({
            candidates: [{ relativePath: callerFile, ownerSymbolInstanceId: callerSym.symbolInstanceId }],
            lexicalTerms,
            registry,
            codebaseRoot: root,
            preparedStructuralRelationships,
            readSourceEvidence: async (codebaseRoot, relativeFile, options) => {
                let readBytes = 0;
                const ev = await readCurrentSourceEvidence(codebaseRoot, relativeFile, {
                    ...options,
                    onBytesRead: (bytes) => {
                        readBytes = bytes;
                        if (relativeFile !== callerFile) totalGraphBytesRead += bytes;
                        options?.onBytesRead?.(bytes);
                    },
                });
                readCalls.push({ file: relativeFile, maxBytes: options?.maxBytes, readBytes });
                return ev;
            },
        });
        assert.ok(totalGraphBytesRead <= 512 * 1024, `graph bytes read must never exceed 512 KiB, got ${totalGraphBytesRead}`);
        // Third 200 KiB file sees remaining budget ~112 KiB and is rejected before reading.
        const thirdBig = readCalls.find((entry) => entry.file === "pkg/big_2.go");
        assert.ok(thirdBig && (thirdBig.maxBytes ?? 0) < 200 * 1024 && thirdBig.readBytes === 0);
        // Cached symbol in callerFile is still admitted cleanly.
        assert.equal(results.some((row) => row.ownerSymbolInstanceId === cachedCalleeSym.symbolInstanceId), true);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});
