import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { MAX_INDEXED_SOURCE_FILE_BYTES, type SymbolRegistry } from "@satori-code/core";
import { createSessionWorkspacePolicy } from "./session-workspace-policy.js";
import { parseSearchOperators } from "./search-query-planning.js";
import {
    extractInteriorLiteralTerms,
    extractLiteralPrefilterTermGroups,
    resolveLiteralRequest,
    findSearchLiteralOccurrences,
    type LiteralRequest,
} from "./search-literal-occurrences.js";
import { buildLiteralSearchResponse } from "./search-literal-response.js";

const diagnostic = "Managed Satori runtime package identity is incomplete";
const request = (text: string) => resolveLiteralRequest(text, parseSearchOperators(text).prefixBlockChars);
const quoted = (text: string): LiteralRequest => ({kind: "quoted", phrases: [text], phrasesTruncated: false});
const hash = (content: string | Buffer) => createHash("sha256").update(content).digest("hex");

function fixture(t: { after(fn: () => void): void }) {
    const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "satori-literal-scan-")));
    t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
    const root = path.join(temp, "repo");
    fs.mkdirSync(root);
    const workspacePolicy = createSessionWorkspacePolicy({
        roots: [root], homeDirectory: temp, stateRoot: path.join(temp, "state"),
    });
    const files: Array<{path: string; language: string; hash: string}> = [];
    function publish(file: string, content: string | Buffer) {
        fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        fs.writeFileSync(path.join(root, file), content);
        const record = { path: file, language: "typescript", hash: hash(content) };
        files.push(record);
        return record;
    }
    const scan = (overrides: Partial<Parameters<typeof findSearchLiteralOccurrences>[0]> = {}) =>
        findSearchLiteralOccurrences({
            root, workspacePolicy, files, request: quoted(diagnostic),
            publicationId: "pinned-publication", limit: 20,
            publishedSource: new Map(files.map(file => [file.path, file.hash])),
            accepts: () => true,
            ...overrides,
        });
    return {temp, root, files, publish, scan};
}

test("bounded parallel reads preserve ordered results and scan budgets", async t => {
    const f = fixture(t);
    f.publish("z.ts", diagnostic);
    f.publish("b.ts", "unmatched");
    f.publish("a.ts", diagnostic + "\n" + diagnostic);
    f.publish("broken.ts", Buffer.from([255]));
    f.publish("denied.ts", diagnostic);
    f.publish("src.test.ts", diagnostic);
    const hashes = new Map(f.files.filter(file => file.path !== "denied.ts").map(file => [file.path, file.hash]));
    for (const budget of [
        { files: 10, bytes: 48 * 1024 * 1024 },
        { files: 10, bytes: 48 * 1024 * 1024, positions: 2 },
        { files: 3, bytes: 48 * 1024 * 1024 },
        { files: 10, bytes: MAX_INDEXED_SOURCE_FILE_BYTES },
    ]) {
        const serial = await f.scan({ budget, publishedSource: file => hashes.get(file.path) === file.hash });
        const parallel = await f.scan({ budget, publishedSource: hashes });
        assert.deepEqual(parallel, serial);
    }
});

test("explicit quoted and high-signal diagnostic requests preserve the original bytes", () => {
    assert.deepEqual(request(diagnostic), {kind: "diagnostic", phrases: [diagnostic], phrasesTruncated: false, operatorQuery: ""});
    for (const quote of ['"', "'", String.fromCharCode(96)]) {
        assert.equal(request(quote + "  a\t  b\r\nc  " + quote)?.kind, "quoted");
        assert.deepEqual(request(quote + "  a\t  b\r\nc  " + quote)?.phrases, ["  a\t  b\r\nc  "]);
    }
    const scoped = request('path:"src folder" "' + diagnostic + '"')!;
    assert.equal(scoped.kind, "quoted");
    assert.deepEqual(scoped.phrases, [diagnostic]);
    assert.deepEqual(parseSearchOperators(scoped.operatorQuery!).path, ["src folder"]);
    const literalOperator = request("path:src 'some path:elsewhere must:literal text'")!;
    assert.deepEqual(parseSearchOperators(literalOperator.operatorQuery!).path, ["src"]);
    assert.deepEqual(parseSearchOperators(literalOperator.operatorQuery!).must, []);
    assert.deepEqual(request("where is the message \"" + diagnostic + "\" emitted")?.phrases, [diagnostic]);
    assert.deepEqual(request('Error: expected "value" but got  null')?.phrases, ['Error: expected "value" but got  null']);
    assert.equal(request('path:"src folder" find implementations'), undefined);
    assert.equal(request('must:"foo bar" where is the implementation'), undefined);
    assert.equal(request("where does the runtime handle an incomplete package identity"), undefined);
    assert.equal(request("How does the validator react if the input is invalid"), undefined);
    assert.equal(request("where's the package initialization"), undefined);
    assert.equal(request("ordinary conceptual search with more than three words"), undefined);
    assert.equal(request('"' + "x".repeat(4097) + '"')?.phrasesTruncated, true);
});

test("literal requests keep a path exclusion which ends across the operator cutoff", () => {
    const prefix = "path:packages/mcp/src/core";
    const file = "packages/mcp/src/core/search-exact-fast-path.ts";
    const exclusion = "-path:" + file;
    for (const end of [199, 200, 201]) {
        const text = prefix.padEnd(end - exclusion.length, " ") + exclusion + ' "runExactRegistryFastPath"';
        const literal = request(text);
        assert.deepEqual(literal?.phrases, ["runExactRegistryFastPath"], text);
        assert.deepEqual(parseSearchOperators(literal?.operatorQuery ?? "").excludePath, [file]);
    }
});

test("literal filters are eligible only when they start within the first block", () => {
    for (const start of [199, 200, 201]) {
        const literal = request(" ".repeat(start) + 'path:src "exact phrase"');
        if (start === 199) assert.equal(literal?.operatorQuery, "path:src");
        else assert.equal(literal, undefined);
    }
    assert.equal(request('path:src\n\n-path:tests "exact phrase"'), undefined);
});

test("a quoted filter preserves blank lines inside its value", () => {
    const literal = request('must:"required\n\ntext" "exact phrase"');
    assert.deepEqual(literal?.phrases, ["exact phrase"]);
    assert.deepEqual(parseSearchOperators(literal?.operatorQuery ?? "").must, ["required\n\ntext"]);
});

test("an unquoted passive failure message finds the same exact bytes as a quotation", async t => {
    const message = "Tool context has not been bound to an MCP session workspace policy.";
    const f = fixture(t);
    f.publish("unrelated.ts", "Tool context uses the MCP session workspace policy.");
    f.publish("owner.ts", "throw new Error(" + JSON.stringify(message) + ");");
    for (const query of [message, JSON.stringify(message)]) {
        const literal = request(query);
        assert.deepEqual(literal?.phrases, [message]);
        const result = await f.scan({ request: literal });
        assert.deepEqual(result.occurrences.map(hit => [hit.file, hit.literalEvidence.matchedText]), [["owner.ts", message]]);
    }
    for (const prose of [
        "The release has not been scheduled yet.",
        "I have not been bound to an NDA.",
        "We have not been bound to an NDA.",
        "Tool context has not been bound to an MCP session workspace policy?",
        "Why has the tool context not been bound to an MCP session workspace policy?",
        "Tool context is bound to an MCP session workspace policy.",
    ]) {
        assert.equal(request(prose), undefined, prose);
    }
});

test("only verified whole phrase matches survive beyond the former 128-file/2 MiB limits", async t => {
    const f = fixture(t);
    for (let i = 0; i < 129; i++) f.publish("a" + String(i).padStart(3,"0") + ".ts", "// Managed runtime package\n".padEnd(17000, " "));
    f.publish("a-mirror.test.ts", diagnostic);
    f.publish("z-target.ts", '// café\r\nthrow Error("' + diagnostic + '");\r\nthrow Error("' + diagnostic + '");\r\n');
    for (const query of [diagnostic, '"' + diagnostic + '"']) {
        const result = await f.scan({ request: request(query)!, limit: 1 });
        assert.equal(result.occurrences[0]?.file, "z-target.ts");
        assert.equal(result.occurrences[0]?.literalEvidence.matchedText, diagnostic);
        assert.deepEqual(result.occurrences[0]?.span, {startLine: 2, endLine: 2});
        assert.equal(result.occurrences[0]?.literalEvidence.startByte, Buffer.byteLength('// café\r\nthrow Error("'));
        assert.equal(result.occurrences[0]?.literalEvidence.sourceAuthority, "publication_hash_matched");
        assert.equal(result.coverage.inspectedFiles, 131);
        assert.equal(result.coverage.matchedOccurrences, 3);
        assert.equal(result.coverage.omittedOccurrences, 2);
        assert.equal(result.coverage.status, "partial");
        assert.equal(result.coverage.inspectionStatus, "complete");
        assert.equal("resumeFrom" in result.coverage, false);
    }
});

test("dirty shifted matches carry current hash and current line coordinates, not published ownership", async t => {
    const f = fixture(t);
    f.publish("owner.ts", "throw Error(\"" + diagnostic + "\");\n");
    const dirty = Array(35).fill("// shifted").join("\n") + "\nthrow Error(\"" + diagnostic + "\");\n";
    fs.writeFileSync(path.join(f.root,"owner.ts"), dirty);
    const result = await f.scan();
    const hit = result.occurrences[0]!;
    assert.deepEqual(hit.span, {startLine:36,endLine:36});
    assert.equal(hit.literalEvidence.sourceHash, hash(dirty));
    assert.equal(hit.literalEvidence.sourceAuthority,"current_source_text");
    assert.equal(result.coverage.status,"complete");
});

test("distinct phrases sharing a byte offset count as separate raw matches", async t => {
    const f = fixture(t);
    f.publish("error.ts", "invalid input");
    const query = request('"invalid" "invalid input"')!;
    const full = await f.scan({ request: query });
    assert.deepEqual(full.occurrences.map(hit => hit.literalEvidence.matchedText), ["invalid input", "invalid"]);
    assert.equal(full.coverage.status, "complete");
    const limited = await f.scan({ request: query, limit: 1 });
    assert.equal(limited.coverage.matchedOccurrences, 2);
    assert.equal(limited.coverage.omittedOccurrences, 1);
    assert.equal(limited.coverage.status, "partial");
});

test("line mapping and content preserve Unicode, CRLF, lone CR and exact inner whitespace", async t => {
    const f = fixture(t);
    const content = "漢\r\n  a\t  b\r\nc  \rnext\n";
    f.publish("owner.ts", content);
    const result = await f.scan({request: quoted("  a\t  b\r\nc  ")});
    const hit = result.occurrences[0]!;
    assert.deepEqual(hit.span, {startLine:2,endLine:3});
    assert.equal(hit.preview,"  a\t  b\r\nc  ");
    assert.equal(hit.literalEvidence.startByte, Buffer.byteLength("漢\r\n"));
    assert.equal(hit.literalEvidence.endByte, Buffer.byteLength("漢\r\n  a\t  b\r\nc  "));
    assert.equal((await f.scan({request:quoted("a b")})).occurrences.length,0);
    assert.equal((await f.scan({request:quoted("next")})).occurrences[0]?.span.startLine,4);
});

test("file/byte/position caps, denied and missing paths, and invalid UTF-8 report partial", async t => {
    const f = fixture(t);
    f.publish("a.ts",diagnostic);
    f.publish("b.ts",diagnostic);
    const byFiles = await f.scan({budget:{files:1,bytes:1024}});
    assert.equal(byFiles.coverage.cappedByFiles,true);
    assert.equal(byFiles.coverage.inspectedFiles,1);
    const byBytes = await f.scan({budget:{files:10,bytes:Buffer.byteLength(diagnostic)}});
    assert.equal(byBytes.coverage.cappedByBytes,true);
    assert.equal(byBytes.coverage.bytesBudgeted,Buffer.byteLength(diagnostic));
    f.publish("z.ts",diagnostic.repeat(8));
    const byPositions = await f.scan({budget:{files:10,bytes:4096,positions:3}});
    assert.equal(byPositions.coverage.cappedByOccurrences,true);
    assert.equal(byPositions.coverage.inspectionStatus,"partial");
    fs.unlinkSync(path.join(f.root,"b.ts"));
    fs.writeFileSync(path.join(f.temp,"outside.ts"),diagnostic);
    fs.symlinkSync(path.join(f.temp,"outside.ts"),path.join(f.root,"b.ts"));
    f.publish("bad.ts",Buffer.concat([Buffer.from(diagnostic),Buffer.from([255])]));
    f.files.push({path:"missing.ts",language:"typescript",hash:hash(diagnostic)});
    const unavailable = await f.scan({publishedSource: file => file.path!=="z.ts"});
    assert.deepEqual(unavailable.occurrences.map(hit=>hit.file),["a.ts"]);
    assert.equal(unavailable.coverage.inspectedFiles,1);
    assert.equal(unavailable.coverage.status,"partial");
    await assert.rejects(f.scan({signal:AbortSignal.abort()}),{name:"AbortError"});
});

test("a returned file changed during later scan is removed, with honest coverage", async t => {
    const f = fixture(t);
    f.publish("a.ts",diagnostic);
    f.publish("b.ts",diagnostic);
    const result = await f.scan({publishedSource: file => {
        if (file.path==="b.ts") fs.writeFileSync(path.join(f.root,"a.ts"),"changed");
        return true;
    }});
    assert.deepEqual(result.occurrences.map(hit=>hit.file),["b.ts"]);
    assert.equal(result.coverage.matchedOccurrences, 1);
    assert.equal(result.coverage.returnedOccurrences, 1);
    assert.equal(result.coverage.omittedOccurrences, 0);
    assert.equal(result.coverage.resultsTruncated, false);
    assert.equal(result.coverage.inspectionStatus, "partial");
    assert.equal(result.coverage.invalidatedFiles,1);
    assert.equal(result.coverage.status,"partial");
});

test("a match read in a batch is rebound even after a different file is processed", async t => {
    const f = fixture(t);
    f.publish("a.ts", diagnostic);
    f.publish("b.ts", diagnostic);
    const result = await f.scan({
        accepts: file => {
            if (file === "b.ts") fs.writeFileSync(path.join(f.root, "a.ts"), "changed");
            return true;
        },
    });
    assert.deepEqual(result.occurrences.map(hit => hit.file), ["b.ts"]);
    assert.equal(result.coverage.invalidatedFiles, 1);
    assert.equal(result.coverage.inspectionStatus, "partial");
});

const navigationHelpers = {
    now: () => 0,
    isCallGraphLanguageSupported: (language: string) => language === "typescript",
    sanitizeIndexedRelativeFilePath: (file: string) => file,
    getOutlineStatusForLanguage: () => "ok" as const,
};

test("file grouping and response trimming preserve exact occurrence evidence and honest omissions", async t => {
    const f = fixture(t);
    f.publish("a.ts",diagnostic+"\n"+diagnostic);
    f.publish("b.ts",diagnostic);
    const scan = await f.scan({groupBy:"file"});
    assert.equal(scan.occurrences.length,2);
    assert.equal(scan.coverage.matchedOccurrences,3);
    assert.equal(scan.coverage.omittedOccurrences,1);
    const common = {
        scan, codebaseRoot:f.root, absolutePath:f.root, query:diagnostic,
        navigationHelpers, navigationState: { relationshipReady: true },
        scope:"runtime" as const, groupBy:"file" as const, limit:10, debugMode:"none" as const,
        freshnessDecision:{mode:"skipped_recent" as const,checkedAt:"2026-11-30",thresholdMs:100},
        freshnessSummary:{syncMode:"skipped_recent" as const,lastSyncAt:null,changedFileCount:0,
            gitDirtyFilesConsidered:true,changedFilesBoostApplied:false,changedFilesBoostSkippedForLargeChangeSet:false},
        warnings:[], includeResultIndex:false, maxResponseBytes:48*1024,
    };
    for (const resultMode of ["grouped","raw"] as const) {
        const full=buildLiteralSearchResponse({...common,resultMode});
        assert.equal(full.results.length,2);
        assert.equal(full.results[0]?.literalEvidence?.matchedText,diagnostic);
        assert.equal(full.hints?.literalCoverage?.returnedOccurrences,2);
        assert.equal("continuation" in full,false);
        const small=buildLiteralSearchResponse({...common,resultMode,maxResponseBytes:Buffer.byteLength(JSON.stringify(full))-1});
        assert.ok(small.results.length<2);
        assert.equal(small.hints?.literalCoverage?.returnedOccurrences,small.results.length);
        assert.equal(small.hints?.literalCoverage?.omittedOccurrences,3-small.results.length);
    }
});

test("conceptual questions keep their quoted terms in ordinary search", () => {
    for (const query of [
        "How does `runExactRegistryFastPath` handle dirty files?",
        "where does `handleSearchCode` validate `workspacePolicy`",
        'how does "rate limiting" work in the broker?',
        'where does "handleSearchCode" handle retries',
        "where is 'retry' handled",
        'where is "sync"',
    ]) {
        assert.equal(request(query), undefined, query);
    }
    const locator = request('where is the message "Managed Satori runtime package identity is incomplete" emitted');
    assert.equal(locator?.kind, "quoted");
    const scopedLocator = request('where is "Error: path:hidden file" emitted -path:test lang:ts')!;
    const operators = parseSearchOperators(scopedLocator.operatorQuery!);
    assert.deepEqual(operators.path, []);
    assert.deepEqual(operators.excludePath, ["test"]);
    assert.deepEqual(operators.lang, ["typescript"]);
});

test("double quotes decode only escaped quotes and backslashes, while single quotes and backticks are raw", () => {
    assert.deepEqual(request(String.raw`"say \"hi\""`)?.phrases, ['say "hi"']);
    assert.deepEqual(request(String.raw`"a\\b"`)?.phrases, [String.raw`a\b`]);
    assert.deepEqual(request(String.raw`"\n\t\d"`)?.phrases, [String.raw`\n\t\d`]);
    assert.equal(request('"" "foo"'), undefined);
    assert.equal(request("Canonical JSON does not accept non-finite numbers")?.kind, "diagnostic");
    assert.equal(request("Terminal broker unavailable during wait")?.kind, "diagnostic");
    for (const quote of ["'", "`"]) {
        assert.deepEqual(request(quote + "C:\\dir\\" + quote)?.phrases, ["C:\\dir\\"]);
    }
});

test("content filters run once per matching file and inspect lines beyond the preview", async t => {
    const f = fixture(t);
    f.publish("a.ts", "required\n" + diagnostic + "\n" + diagnostic);
    f.publish("b.ts", diagnostic + "\nrequired forbidden");
    f.publish("c.ts", diagnostic + " ".repeat(5000) + "required");
    f.publish("d.ts", "required");
    f.publish("e.ts", diagnostic);
    const literalRequest = request('must:required exclude:forbidden "' + diagnostic + '"')!;
    const operators = parseSearchOperators(literalRequest.operatorQuery!);
    const filtered: string[] = [];
    const result = await f.scan({
        request: literalRequest,
        accepts: (file, content, truncated) => {
            filtered.push(file);
            if (truncated) return undefined;
            return operators.must.every(token => [file, content].some(field => field.includes(token)))
                && !operators.exclude.some(token => [file, content].some(field => field.includes(token)));
        },
    });
    assert.deepEqual(filtered, ["a.ts", "b.ts", "c.ts", "e.ts"]);
    assert.deepEqual(result.occurrences.map(hit => hit.file), ["a.ts", "a.ts", "c.ts"]);
    assert.equal(result.occurrences[2]?.literalEvidence.contextTruncated, true);
    assert.equal(result.coverage.unverifiedFilterOccurrences, 0);
    assert.equal(result.coverage.matchedOccurrences, 3);
    assert.equal(result.coverage.status, "complete");
});

test("grouped literal responses require a verified enclosing published span", async t => {
    const f = fixture(t);
    const cleanBody = "export function emitClean() {\n    throw new Error(\"" + diagnostic + "\");\n}\n";
    const dirtyBody = "export function emitDirty() {\n    throw new Error(\"" + diagnostic + "\");\n}\n";
    const cleanRec = f.publish("clean.ts", cleanBody);
    const dirtyRec = f.publish("dirty.ts", dirtyBody);
    const firstDeclaration = "function first() { return 1; }";
    const secondDeclaration = 'function second() { log("' + diagnostic + '"); throw Error("' + diagnostic + '"); }';
    const declarations = firstDeclaration + " " + secondDeclaration;
    const sameLineRec = f.publish("same-line.ts", declarations + " // " + diagnostic + "\n");
    fs.writeFileSync(path.join(f.root, "dirty.ts"), "// shifted\n" + dirtyBody);
    const registry = {
        symbolsByFile: new Map([
            ["clean.ts", [{
                symbolInstanceId: "sym-clean", symbolKey: "clean", language: "typescript",
                kind: "function", name: "emitClean", qualifiedName: "emitClean",
                label: "function emitClean()", file: "clean.ts", parentQualifiedNamePath: [],
                span: { startLine: 1, endLine: 3 }, fileHash: cleanRec.hash, extractorVersion: "1",
            }]],
            ["dirty.ts", [{
                symbolInstanceId: "sym-dirty", symbolKey: "dirty", language: "typescript",
                kind: "function", name: "emitDirty", qualifiedName: "emitDirty",
                label: "function emitDirty()", file: "dirty.ts", parentQualifiedNamePath: [],
                span: { startLine: 1, endLine: 3 }, fileHash: dirtyRec.hash, extractorVersion: "1",
            }]],
            ["same-line.ts", [
                {
                    symbolInstanceId: "a-first", symbolKey: "first", language: "typescript",
                    kind: "function", name: "first", qualifiedName: "first",
                    label: "function first()", file: "same-line.ts", parentQualifiedNamePath: [],
                    span: { startLine: 1, endLine: 1, startByte: 0, endByte: Buffer.byteLength(firstDeclaration) },
                    fileHash: sameLineRec.hash, extractorVersion: "1",
                },
                {
                    symbolInstanceId: "z-second", symbolKey: "second", language: "typescript",
                    kind: "function", name: "second", qualifiedName: "second",
                    label: "function second()", file: "same-line.ts", parentQualifiedNamePath: [],
                    span: { startLine: 1, endLine: 1, startByte: Buffer.byteLength(firstDeclaration + " "), endByte: Buffer.byteLength(declarations) },
                    fileHash: sameLineRec.hash, extractorVersion: "1",
                },
            ]],
        ]),
    } as unknown as SymbolRegistry;
    const scan = await f.scan({ registry, groupBy: "symbol" });
    const render = (relationshipReady: boolean, warnings: string[] = []) => buildLiteralSearchResponse({
        scan, codebaseRoot: f.root, absolutePath: f.root, query: '"' + diagnostic + '"',
        navigationHelpers, navigationState: { relationshipReady },
        scope: "runtime", groupBy: "symbol", limit: 10, resultMode: "grouped", debugMode: "none",
        freshnessDecision: { mode: "skipped_recent", checkedAt: "2026-11-30", thresholdMs: 100 },
        freshnessSummary: { syncMode: "skipped_recent", lastSyncAt: null, changedFileCount: 0,
            gitDirtyFilesConsidered: true, changedFilesBoostApplied: false, changedFilesBoostSkippedForLargeChangeSet: false },
        warnings, includeResultIndex: false, maxResponseBytes: 48 * 1024,
    });
    for (const [page, graph] of [
        [render(false), "missing_relationship_navigation"],
        [render(true, ["SEARCH_PARTIAL_INDEX_NAVIGATION_UNAVAILABLE"]), "partial_index_navigation_unavailable"],
    ] as const) {
        assert.equal(page.resultMode, "grouped");
        assert.equal(page.results.find(hit => hit.target.file === "clean.ts")?.navigation.graph, graph);
    }
    const response = render(true);
    assert.equal(response.resultMode, "grouped");
    const cleanHit = response.results.find(r => r.target.file === "clean.ts")!;
    const dirtyHit = response.results.find(r => r.target.file === "dirty.ts")!;
    assert.equal(cleanHit.target.symbolId, "sym-clean");
    assert.deepEqual(cleanHit.navigation, { graph: "ready", inbound: "verify", callerSearchTerm: "emitClean" });
    assert.deepEqual(dirtyHit.navigation, { graph: "missing_symbol" });
    assert.deepEqual(cleanHit.target.span, { startLine: 1, endLine: 3 });
    assert.deepEqual(cleanHit.evidenceSpan, { startLine: 2, endLine: 2 });
    assert.equal(cleanHit.displayLabel, "function emitClean()");
    assert.equal(cleanHit.symbolKind, "function");
    assert.equal(dirtyHit.target.symbolId, undefined);
    assert.deepEqual(dirtyHit.target.span, { startLine: 3, endLine: 3 });
    assert.equal(dirtyHit.displayLabel, "dirty.ts:3 (literal occurrence)");
    const sameLineHits = response.results.filter(r => r.target.file === "same-line.ts");
    assert.deepEqual(sameLineHits.map(hit => hit.target.symbolId), ["z-second", undefined]);
    assert.deepEqual(sameLineHits[1]?.target.span, { startLine: 1, endLine: 1 });
    const limited = await f.scan({ files: [sameLineRec], registry, groupBy: "symbol", limit: 2 });
    assert.deepEqual(limited.occurrences.map(hit => hit.literalEvidence.startByte), [
        Buffer.byteLength(firstDeclaration + ' function second() { log("'),
        Buffer.byteLength(declarations + " // "),
    ]);
    assert.equal(limited.coverage.matchedOccurrences, 3);
    assert.equal(limited.coverage.omittedOccurrences, 1);
});

test("extractInteriorLiteralTerms extracts only strictly bounded tokens and falls back on bare substrings", () => {
    assert.deepEqual(extractInteriorLiteralTerms("Native collection checksum mismatch"), ["collection", "checksum"]);
    assert.deepEqual(extractInteriorLiteralTerms("WORKSPACE_POLICY_NOT_BOUND"), ["policy", "not"]);
    assert.deepEqual(extractInteriorLiteralTerms("foo"), []);
    assert.deepEqual(extractInteriorLiteralTerms("ab"), []);
    assert.equal(extractLiteralPrefilterTermGroups(["foo"]), null);
    assert.equal(extractLiteralPrefilterTermGroups(["Native collection checksum mismatch", "foo"]), null);
    assert.deepEqual(
        extractLiteralPrefilterTermGroups(["Native collection checksum mismatch", "WORKSPACE_POLICY_NOT_BOUND"]),
        [["collection", "checksum"], ["policy", "not"]],
    );
});

test("literal candidatePrefilter eliminates aged clean non-candidates for complete coverage beyond file caps", async (t) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "satori-literal-prefilter-")));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const phrase = "Native collection checksum mismatch";
    const files: Array<{ path: string; hash: string; language: string }> = [];
    const sourceStats = new Map<string, { size: number; mtimeMs: number; ctimeMs: number; observedAtMs?: number }>();
    const agedTime = new Date(Date.now() - 60_000);
    // utimesSync updates ctime to wall-clock now; simulate capture 60s later to
    // match the aged query clock (`nowMs`) below.
    const simulatedCapturedAtMs = Date.now() + 60_000;

    for (let i = 0; i < 12; i++) {
        const rel = `src/f${String(i).padStart(2, "0")}.ts`;
        const abs = path.join(root, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        const content = i === 11
            ? `throw new Error("${phrase}");\n`
            : `export const filler_${i} = ${i};\n`;
        fs.writeFileSync(abs, content, "utf8");
        fs.utimesSync(abs, agedTime, agedTime);
        const st = fs.lstatSync(abs);
        files.push({ path: rel, hash: createHash("sha256").update(content).digest("hex"), language: "typescript" });
        sourceStats.set(rel, { size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, observedAtMs: simulatedCapturedAtMs });
    }
    fs.writeFileSync(path.join(root, "src/f03.ts"), `const dirty = "${phrase}";\n`, "utf8");

    const workspacePolicy = createSessionWorkspacePolicy({
        roots: [root],
        homeDirectory: path.dirname(root),
        stateRoot: path.join(root, ".state"),
    });
    const publishedSource = new Map(files.map((f) => [f.path, f.hash]));
    const litReq = request(`"${phrase}"`)!;
    assert.ok(litReq);

    const result = await findSearchLiteralOccurrences({
        root,
        workspacePolicy,
        files,
        request: litReq,
        publicationId: "pub-lit-prefilter",
        limit: 10,
        publishedSource,
        accepts: () => true,
        budget: { files: 4, bytes: 1024 * 1024 },
        candidatePrefilter: {
            indexedPaths: new Set(files.map((f) => f.path)),
            candidatePaths: new Set(["src/f11.ts"]),
            sourceStats,
            nowMs: simulatedCapturedAtMs + 5_000,
        },
    });

    assert.equal(result.coverage.status, "complete");
    assert.equal(result.coverage.cappedByFiles, false);
    assert.equal(result.coverage.eligibleFiles, 12);
    assert.equal(result.coverage.inspectedFiles, 12);
    assert.deepEqual(
        result.occurrences.map((o) => [o.file, o.literalEvidence.sourceAuthority]),
        [
            ["src/f03.ts", "current_source_text"],
            ["src/f11.ts", "publication_hash_matched"],
        ],
    );
});

test("literal candidatePrefilter never trusts a racy-at-capture stat witness after query-time delay elapses", async (t) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "satori-literal-racy-capture-")));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));

    const original = 'throw new Error("Alpha collection checksum mismatch");\n';
    const modified = 'throw new Error("Bravo collection checksum mismatch");\n';
    assert.equal(Buffer.byteLength(original), Buffer.byteLength(modified));

    const rel = "src/racy.ts";
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, original, "utf8");
    const stOriginal = fs.lstatSync(abs);
    const originalHash = createHash("sha256").update(original).digest("hex");

    // Rewrite with same size and simulate identical coarse timestamp
    fs.writeFileSync(abs, modified, "utf8");
    const realLstatSync = fs.lstatSync;
    t.mock.method(fs, "lstatSync", ((targetPath: fs.PathLike, ...rest: unknown[]) => {
        const res = (realLstatSync as (...args: unknown[]) => fs.Stats)(targetPath, ...rest);
        if (String(targetPath) === abs) {
            return Object.assign(Object.create(Object.getPrototypeOf(res)), res, {
                size: stOriginal.size,
                mtimeMs: stOriginal.mtimeMs,
                ctimeMs: stOriginal.ctimeMs,
            });
        }
        return res;
    }) as typeof fs.lstatSync);

    const workspacePolicy = createSessionWorkspacePolicy({
        roots: [root],
        homeDirectory: path.dirname(root),
        stateRoot: path.join(root, ".state"),
    });
    const litReq = request('"Bravo collection checksum mismatch"')!;
    assert.ok(litReq);

    const result = await findSearchLiteralOccurrences({
        root,
        workspacePolicy,
        files: [{ path: rel, hash: originalHash, language: "typescript" }],
        request: litReq,
        publicationId: "pub-lit-racy-capture",
        limit: 10,
        publishedSource: new Map([[rel, originalHash]]),
        accepts: () => true,
        candidatePrefilter: {
            indexedPaths: new Set([rel]),
            candidatePaths: new Set(),
            // Captured without aged observedAtMs proof (or racy observedAtMs)
            sourceStats: new Map([[rel, { size: stOriginal.size, mtimeMs: stOriginal.mtimeMs, ctimeMs: stOriginal.ctimeMs }]]),
            nowMs: Math.max(stOriginal.mtimeMs, stOriginal.ctimeMs) + 2_150,
        },
    });

    assert.equal(result.occurrences.length, 1, "racy-at-capture file must not be skipped after 2.15s delay");
    assert.equal(result.occurrences[0]!.file, rel);
    assert.equal(result.occurrences[0]!.literalEvidence.sourceAuthority, "current_source_text");
});
