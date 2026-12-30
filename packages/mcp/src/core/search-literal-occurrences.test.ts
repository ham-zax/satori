import { searchRebuildFallback } from "./search-rebuild-fallback.js";
import { renderSearchResponseText } from "./search-text-renderer.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
    buildIdentifierPostingsBuffer,
    extractWholeFileIdentifierTokens,
    MAX_INDEXED_SOURCE_FILE_BYTES,
    parseIdentifierPostingsBuffer,
    type SymbolRegistry,
} from "@satori-code/core";
import {
    SATORI_WORKSPACE_POLICY_FILENAME,
    SATORI_WORKSPACE_POLICY_VERSION,
} from "@satori-code/core/runtime-contract";
import { createSessionWorkspacePolicy } from "./session-workspace-policy.js";
import { parseSearchOperators } from "./search-query-planning.js";
import {
    extractIdentifierRunLiteralPhrases,
    extractInteriorLiteralTerms,
    extractLiteralPrefilterTermGroups,
    extractSingleIdentifierLiteralPhrases,
    resolveLiteralRequest,
    findSearchLiteralOccurrences,
    LiteralUtf8WitnessStore,
    restrictIndexedPathsToUtf8Witnesses,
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
    return {temp, root, files, publish, scan, workspacePolicy};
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

test("rebuild fallback scans authorized current source, respecting ignores, subdirectories and cancellation", async t => {
    const { root, workspacePolicy, publish } = fixture(t);
    publish("src/current.ts", "export const needle = 42;");
    publish("src/hidden.ts", "needle");
    publish("other.ts", "needle");
    const outsideScope = path.join(root, "other.cls");
    fs.writeFileSync(outsideScope, "needle");
    const opens = t.mock.method(fs, "openSync");
    fs.writeFileSync(path.join(root, "src/.gitignore"), "hidden.ts\n");
    fs.symlinkSync(path.join(root, "other.ts"), path.join(root, "src/link.ts"));
    const options: Parameters<typeof searchRebuildFallback>[0] = {
        root, workspacePolicy, navigationHelpers,
        input: { path: path.join(root, "src"), query: "needle", limit: 5, resultMode: "grouped",
            scope: "runtime", groupBy: "file", rankingMode: "default" },
        parsedOperators: parseSearchOperators("needle"),
        querySupport: { parseSearchOperators, pathMatchesAnyPattern: () => false, tokenMatchesAnyField: () => false },
    };
    const envelope = await searchRebuildFallback(options);
    assert.equal(envelope?.status, "ok");
    assert.equal(envelope.results.length, 1);
    assert.equal(envelope.hints?.literalCoverage?.scope, "working_tree");
    assert.equal(envelope.hints?.literalCoverage?.publicationId, null);
    const text = renderSearchResponseText(envelope);
    assert.match(text, /limited plain-text search/);
    assert.match(text, /src\/current.ts/);
    assert.doesNotMatch(text, /hidden.ts|other.ts|link.ts/);
    assert.ok(!opens.mock.calls.some(call => call.arguments[0] === outsideScope),
        "content probes must wait until after scope selection and authorization");
    await assert.rejects(searchRebuildFallback({ ...options, signal: AbortSignal.abort() }), /abort/i);
});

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

test("extractSingleIdentifierLiteralPhrases accepts only untrimmed single token runs", () => {
    for (const phrase of ["runExactRegistryFastPath", "WORKSPACE_POLICY_NOT_BOUND", "_foo", "$foo", "foo$bar", "a1", "1", "café", "αβγ"]) {
        assert.deepEqual(extractSingleIdentifierLiteralPhrases([phrase]), [phrase], phrase);
    }
    assert.deepEqual(extractSingleIdentifierLiteralPhrases(["runExact", "RegistryFast"]), ["runExact", "RegistryFast"]);
    for (const phrases of [[""], [" foo"], ["foo "], ["foo bar"], ["foo.bar"], ["foo-bar"], ["a\nb"], ["lone\uD800"], ["ok", "not ok"], []]) {
        assert.equal(extractSingleIdentifierLiteralPhrases(phrases), null, JSON.stringify(phrases));
    }
});

test("extractIdentifierRunLiteralPhrases accepts runs anywhere in the phrase and rejects unusable shapes", () => {
    for (const phrase of [
        "runExactRegistryFastPath(",
        "foo.bar",
        "return true;",
        "async function runExactRegistryFastPath(",
        "café(",
        "(café",
        "RegistryFast",
        "= true;",
    ]) {
        assert.deepEqual(extractIdentifierRunLiteralPhrases([phrase]), [phrase], phrase);
    }
    assert.deepEqual(extractIdentifierRunLiteralPhrases(["foo.bar", "return true;"]), ["foo.bar", "return true;"]);
    for (const phrases of [[""], ["==="], ["a("], ["a\nb"], ["lone\uD800x"], ["foo.bar", "==="], []]) {
        assert.equal(extractIdentifierRunLiteralPhrases(phrases), null, JSON.stringify(phrases));
    }
});

test("persisted validUtf8 witness eliminates cold (empty session store) while invalid-UTF-8 files are disk-scanned", async t => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "satori-literal-cold-utf8-")));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const agedTime = new Date(Date.now() - 60_000);
    const capturedAtMs = Date.now() + 60_000;
    const nowMs = capturedAtMs + 5_000;
    const needle = "runExactRegistryFastPath(";
    const textContents: Record<string, string> = {
        "src/a-hit.ts": "export function runExactRegistryFastPath() { return 1; }\n",
        "src/b-miss.ts": "export const fillerB = 2;\n",
        "src/c-miss.ts": "export const fillerC = 3;\n",
    };
    const badBytes = Buffer.concat([
        Buffer.from("export const badFiller = "), Buffer.from([0xff, 0xfe]), Buffer.from(";\n"),
    ]);
    const files: Array<{ path: string; hash: string; language: string }> = [];
    const sourceStats = new Map<string, ReturnType<typeof agedSignature>>();
    for (const [rel, content] of Object.entries(textContents)) {
        const abs = path.join(root, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, content, "utf8");
        fs.utimesSync(abs, agedTime, agedTime);
        files.push({ path: rel, hash: hash(content), language: "typescript" });
        sourceStats.set(rel, agedSignature(fs.lstatSync(abs), capturedAtMs));
    }
    const badRel = "src/d-bad.ts";
    const badAbs = path.join(root, badRel);
    fs.writeFileSync(badAbs, badBytes);
    fs.utimesSync(badAbs, agedTime, agedTime);
    files.push({ path: badRel, hash: hash(badBytes), language: "typescript" });
    sourceStats.set(badRel, agedSignature(fs.lstatSync(badAbs), capturedAtMs));
    const publishedHashes = new Map(files.map(f => [f.path, f.hash]));
    const workspacePolicy = createSessionWorkspacePolicy({
        roots: [root], homeDirectory: path.dirname(root), stateRoot: path.join(root, ".state"),
    });
    // Persisted witnesses: every text file proven valid UTF-8 at indexing
    // time; the invalid-UTF-8 file carries no witness and must be scanned.
    const buffer = buildIdentifierPostingsBuffer(files.map(f => ({
        path: f.path, hash: f.hash,
        tokens: extractWholeFileIdentifierTokens(
            f.path === badRel ? badBytes.toString("utf8") : textContents[f.path]!,
        ),
        validUtf8: f.path !== badRel,
    })));
    assert.ok(buffer);
    const parsed = parseIdentifierPostingsBuffer(buffer);
    assert.equal(parsed.status, "ok");
    const resolved = parsed.index.resolveLiteralSubstringCandidates([needle], publishedHashes);
    assert.equal(resolved.allSupported, true);
    assert.deepEqual([...resolved.candidatePaths], ["src/a-hit.ts"]);
    assert.equal(resolved.validUtf8Paths.has(badRel), false, "invalid UTF-8 must not carry a persisted witness");
    // Cold: the session witness store is empty; only the persisted witness gates.
    const emptyWitnesses = new LiteralUtf8WitnessStore();
    assert.equal(emptyWitnesses.size, 0);
    const gatedIndexedPaths = restrictIndexedPathsToUtf8Witnesses(
        resolved.indexedPaths, publishedHashes, emptyWitnesses, resolved.validUtf8Paths);
    assert.deepEqual([...gatedIndexedPaths].sort(), ["src/a-hit.ts", "src/b-miss.ts", "src/c-miss.ts"]);

    const base = {
        root, workspacePolicy, files, request: quoted(needle), publicationId: "pub-cold-utf8",
        limit: 20, publishedSource: publishedHashes, accepts: () => true,
    };
    const exhaustive = await findSearchLiteralOccurrences(base);
    const gated = await findSearchLiteralOccurrences({
        ...base,
        candidatePrefilter: {
            indexedPaths: gatedIndexedPaths, candidatePaths: resolved.candidatePaths,
            sourceStats, nowMs, budgetSafeElimination: true,
        },
    });
    assert.deepEqual(gated.occurrences, exhaustive.occurrences);
    assert.equal(gated.occurrences.length, 1);
    for (const field of ["status", "inspectedFiles", "matchedOccurrences", "cappedByFiles", "cappedByBytes", "cappedByOccurrences"] as const) {
        assert.equal(gated.coverage[field], exhaustive.coverage[field], `coverage.${field}`);
    }
    // Both scans end partial: the invalid-UTF-8 file is read but can never
    // be fatal-decoded, so it is never counted inspected in either scan.
    assert.equal(gated.coverage.status, "partial");
    assert.equal(exhaustive.coverage.status, "partial");
    // Only the hit and the unwitnessed invalid-UTF-8 file are actually read.
    assert.equal(gated.coverage.bytesBudgeted,
        Buffer.byteLength(textContents["src/a-hit.ts"]!) + badBytes.length);
    assert.ok(gated.coverage.bytesBudgeted < exhaustive.coverage.bytesBudgeted);
});

test("budget-safe elimination authorizes each eliminated file path at validation time", async t => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "satori-literal-parent-auth-")));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const agedTime = new Date(Date.now() - 60_000);
    const capturedAtMs = Date.now() + 60_000;
    const needle = "RegistryFast";
    const contents: Record<string, string> = {
        "src/one/a.ts": "export const fillerA = 1;\n",
        "src/one/b.ts": "export const fillerB = 2;\n",
        "src/two/c.ts": "export const fillerC = 3;\n",
        "src/two/d.ts": "export const fillerD = 4;\n",
        "src/two/e.ts": "const xRegistryFast = 5;\n",
    };
    const files: Array<{ path: string; hash: string; language: string }> = [];
    const sourceStats = new Map<string, ReturnType<typeof agedSignature>>();
    for (const [rel, content] of Object.entries(contents)) {
        const abs = path.join(root, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, content, "utf8");
        fs.utimesSync(abs, agedTime, agedTime);
        files.push({ path: rel, hash: hash(content), language: "typescript" });
        sourceStats.set(rel, agedSignature(fs.lstatSync(abs), capturedAtMs));
    }
    const publishedHashes = new Map(files.map(f => [f.path, f.hash]));
    const basePolicy = createSessionWorkspacePolicy({
        roots: [root], homeDirectory: path.dirname(root), stateRoot: path.join(root, ".state"),
    });
    const eliminatedPaths = new Set(files.filter(f => f.path !== "src/two/e.ts").map(f => path.resolve(root, f.path)));
    const authorizeCalls: string[] = [];
    const recordingPolicy = {
        ...basePolicy,
        authorizePath: (requestedPath: string) => {
            authorizeCalls.push(requestedPath);
            return basePolicy.authorizePath(requestedPath);
        },
    };
    const buffer = buildIdentifierPostingsBuffer(files.map(f => ({
        path: f.path, hash: f.hash, tokens: extractWholeFileIdentifierTokens(contents[f.path]!), validUtf8: true,
    })));
    assert.ok(buffer);
    const parsed = parseIdentifierPostingsBuffer(buffer);
    assert.equal(parsed.status, "ok");
    const resolved = parsed.index.resolveLiteralSubstringCandidates([needle], publishedHashes);
    const gated = await findSearchLiteralOccurrences({
        root, workspacePolicy: recordingPolicy, files, request: quoted(needle), publicationId: "pub-parent-auth",
        limit: 20, publishedSource: publishedHashes, accepts: () => true,
        candidatePrefilter: {
            indexedPaths: restrictIndexedPathsToUtf8Witnesses(
                resolved.indexedPaths, publishedHashes, new LiteralUtf8WitnessStore(), resolved.validUtf8Paths),
            candidatePaths: resolved.candidatePaths, sourceStats, nowMs: capturedAtMs + 5_000,
            budgetSafeElimination: true,
        },
    });
    assert.equal(gated.coverage.status, "complete");
    assert.deepEqual(gated.occurrences.map(o => o.file), ["src/two/e.ts"]);
    // No scan-long authorization caching: implicit-session approval is
    // consulted per authorizePath call and can be revoked mid-scan, so
    // every eliminated file's own path must be authorized by the policy
    // at validation time (the previous parent-directory cache is gone).
    for (const eliminated of eliminatedPaths) {
        assert.equal(authorizeCalls.includes(eliminated), true,
            `eliminated file ${eliminated} must be authorized by its own path, calls=${JSON.stringify(authorizeCalls)}`);
    }
});

function revocationFixture(
    t: { after(fn: () => void): void },
    prefix: string,
    contents: Record<string, string>,
) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const agedTime = new Date(Date.now() - 60_000);
    const capturedAtMs = Date.now() + 60_000;
    const files: Array<{ path: string; hash: string; language: string }> = [];
    const sourceStats = new Map<string, ReturnType<typeof agedSignature>>();
    for (const [rel, content] of Object.entries(contents)) {
        const abs = path.join(root, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, content, "utf8");
        fs.utimesSync(abs, agedTime, agedTime);
        files.push({ path: rel, hash: hash(content), language: "typescript" });
        sourceStats.set(rel, agedSignature(fs.lstatSync(abs), capturedAtMs));
    }
    const basePolicy = createSessionWorkspacePolicy({
        roots: [root], homeDirectory: path.dirname(root), stateRoot: path.join(root, ".state"),
    });
    // Mid-scan revocation control: once flipped, every authorization fails,
    // mirroring an implicit session whose workspace-policy.json switches to
    // approved_only without this root (authorize() re-reads it per call).
    const control = { revoked: false };
    const policy = {
        ...basePolicy,
        authorizePath: (candidate: string) => {
            if (control.revoked) throw new Error("workspace authorization revoked mid-scan");
            return basePolicy.authorizePath(candidate);
        },
        authorizeRoot: (candidate: string) => {
            if (control.revoked) throw new Error("workspace authorization revoked mid-scan");
            return basePolicy.authorizeRoot(candidate);
        },
    };
    return {
        root, files, sourceStats, policy, control,
        publishedHashes: new Map(files.map(f => [f.path, f.hash])),
        nowMs: capturedAtMs + 5_000,
    };
}

const gatedPrefilter = (
    files: Array<{ path: string }>,
    candidates: readonly string[],
    sourceStats: Map<string, ReturnType<typeof agedSignature>>,
    nowMs: number,
) => ({
    indexedPaths: new Set(files.map(f => f.path)),
    candidatePaths: new Set(candidates),
    sourceStats, nowMs, budgetSafeElimination: true,
});

test("budget-safe elimination honors mid-scan revocation within the revoking batch", async t => {
    const fx = revocationFixture(t, "satori-literal-revoke-batch-", {
        "src/a-hit.ts": "const xRegistryFast = 1;\n",
        "src/b-miss.ts": "export const fillerB = 2;\n",
        "src/c-miss.ts": "export const fillerC = 3;\n",
    });
    const gated = await findSearchLiteralOccurrences({
        root: fx.root, workspacePolicy: fx.policy, files: fx.files,
        request: quoted("RegistryFast"), publicationId: "pub-revoke-batch",
        limit: 20, publishedSource: fx.publishedHashes,
        accepts: (file) => {
            if (file === "src/a-hit.ts") fx.control.revoked = true;
            return true;
        },
        candidatePrefilter: gatedPrefilter(fx.files, ["src/a-hit.ts"], fx.sourceStats, fx.nowMs),
    });
    // The hit itself is invalidated by the post-scan stamp recheck under
    // revocation. Crucially the two proven misses must NOT be eliminated
    // on the strength of their pre-revocation batch-formation validation:
    // consumption-time revalidation re-authorizes and fails, so they are
    // skipped (via the authorized read path), never counted inspected.
    // (With the removed parent-directory cache they were eliminated here:
    // 3 inspected / 0 skipped.)
    assert.deepEqual(gated.occurrences, []);
    assert.equal(gated.coverage.inspectedFiles, 1);
    assert.equal(gated.coverage.skippedFiles, 2);
    assert.equal(gated.coverage.invalidatedFiles, 1);
});

test("budget-safe elimination honors revocation at later-batch formation and consumption", async t => {
    const fx = revocationFixture(t, "satori-literal-revoke-later-", {
        "src/f00.ts": "const xRegistryFast = 0;\n",
        "src/f01.ts": "export const filler1 = 1;\n",
        "src/f02.ts": "export const filler2 = 2;\n",
        "src/f03.ts": "export const filler3 = 3;\n",
        "src/f04.ts": "export const filler4 = 4;\n",
        "src/f05.ts": "export const filler5 = 5;\n",
    });
    const gated = await findSearchLiteralOccurrences({
        root: fx.root, workspacePolicy: fx.policy, files: fx.files,
        request: quoted("RegistryFast"), publicationId: "pub-revoke-later",
        limit: 20, publishedSource: fx.publishedHashes,
        accepts: (file) => {
            if (file === "src/f00.ts") fx.control.revoked = true;
            return true;
        },
        candidatePrefilter: gatedPrefilter(fx.files, ["src/f00.ts"], fx.sourceStats, fx.nowMs),
    });
    // Batch 1 virtuals are revalidated at consumption (post-revocation) and
    // batch 2 formation authorization also fails: nothing is eliminated, so
    // only the revoked candidate counts inspected and all five misses skip.
    assert.deepEqual(gated.occurrences, []);
    assert.equal(gated.coverage.inspectedFiles, 1);
    assert.equal(gated.coverage.skippedFiles, 5);
    assert.equal(gated.coverage.invalidatedFiles, 1);
});

test("budget-safe elimination honors mid-scan parent-directory replacement", async t => {
    const fx = revocationFixture(t, "satori-literal-dir-swap-", {
        "src/a-hit.ts": "const xRegistryFast = 1;\n",
        "src/sub/b-miss.ts": "export const fillerB = 2;\n",
        "src/sub/c-miss.ts": "export const fillerC = 3;\n",
    });
    const gated = await findSearchLiteralOccurrences({
        root: fx.root, workspacePolicy: fx.policy, files: fx.files,
        request: quoted("RegistryFast"), publicationId: "pub-dir-swap",
        limit: 20, publishedSource: fx.publishedHashes,
        accepts: (file) => {
            if (file === "src/a-hit.ts") {
                // Replace the parent directory with a symlink to the moved
                // real directory: same inodes/stats through the link, but
                // the canonical path of every child changes.
                fs.renameSync(path.join(fx.root, "src/sub"), path.join(fx.root, "src/sub-moved"));
                fs.symlinkSync(path.join(fx.root, "src/sub-moved"), path.join(fx.root, "src/sub"), "dir");
            }
            return true;
        },
        candidatePrefilter: gatedPrefilter(fx.files, ["src/a-hit.ts"], fx.sourceStats, fx.nowMs),
    });
    // Children of the replaced directory must not be eliminated on their
    // pre-swap validation: canonical authorization now resolves elsewhere,
    // so both fall through to the read path and skip. The hit (whose own
    // path is untouched) is retained.
    assert.deepEqual(gated.occurrences.map(o => o.file), ["src/a-hit.ts"]);
    assert.equal(gated.coverage.inspectedFiles, 1);
    assert.equal(gated.coverage.skippedFiles, 2);
});

test("all-eliminable scan authorizes each eliminated file exactly once", async t => {
    const fx = revocationFixture(t, "satori-literal-validate-once-", {
        "src/one/a.ts": "export const fillerA = 1;\n",
        "src/one/b.ts": "export const fillerB = 2;\n",
        "src/two/c.ts": "export const fillerC = 3;\n",
        "src/two/d.ts": "export const fillerD = 4;\n",
        "src/two/e.ts": "export const fillerE = 5;\n",
        "src/two/f.ts": "export const fillerF = 6;\n",
    });
    const authorizeCalls: string[] = [];
    const recordingPolicy = {
        ...fx.policy,
        authorizePath: (candidate: string) => {
            authorizeCalls.push(candidate);
            return fx.policy.authorizePath(candidate);
        },
    };
    // Absent needle: every file is a proven miss, so no reads happen at all.
    const gated = await findSearchLiteralOccurrences({
        root: fx.root, workspacePolicy: recordingPolicy, files: fx.files,
        request: quoted("RegistryFast"), publicationId: "pub-validate-once",
        limit: 20, publishedSource: fx.publishedHashes, accepts: () => true,
        candidatePrefilter: gatedPrefilter(fx.files, [], fx.sourceStats, fx.nowMs),
    });
    assert.deepEqual(gated.occurrences, []);
    assert.equal(gated.coverage.status, "complete");
    assert.equal(gated.coverage.inspectedFiles, fx.files.length);
    // Each file is validated synchronously at its exact scan position and
    // consumed immediately: exactly one authorizePath per eliminated file,
    // not a formation+revalidation pair.
    for (const f of fx.files) {
        const abs = path.resolve(fx.root, f.path);
        assert.equal(authorizeCalls.filter(c => c === abs).length, 1,
            `${f.path} must be authorized exactly once, calls=${JSON.stringify(authorizeCalls)}`);
    }
});

test("all-eliminable scan yields to the event loop within the sync elimination budget", async t => {
    const contents: Record<string, string> = {};
    for (let n = 0; n < 96; n++) {
        contents[`src/f${String(n).padStart(3, "0")}.ts`] = `export const filler${n} = ${n};\n`;
    }
    const fx = revocationFixture(t, "satori-literal-sync-yield-", contents);
    let authorized = 0;
    const spinningPolicy = {
        ...fx.policy,
        authorizePath: (candidate: string) => {
            authorized += 1;
            const result = fx.policy.authorizePath(candidate);
            // Tiny busy-spin (~0.4ms per call) stands in for authorize+lstat
            // cost on a large repository: 96 eliminable files then occupy
            // the main thread for tens of ms if the loop never yields.
            const deadline = performance.now() + 0.4;
            while (performance.now() < deadline) { /* busy-spin */ }
            return result;
        },
    };
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error("cancel")), 0);
    // Pre-fix the synchronous fast path consumed all 96 files without ever
    // letting this timer run, so the scan returned normally instead of
    // rejecting. Post-fix the 8ms budget yields at a 32-file boundary,
    // before validating the next file, and the abort lands first.
    await assert.rejects(
        findSearchLiteralOccurrences({
            root: fx.root, workspacePolicy: spinningPolicy, files: fx.files,
            request: quoted("RegistryFast"), publicationId: "pub-sync-yield",
            limit: 20, publishedSource: fx.publishedHashes, accepts: () => true,
            signal: controller.signal,
            candidatePrefilter: gatedPrefilter(fx.files, [], fx.sourceStats, fx.nowMs),
        }),
        (error: unknown) => error instanceof Error && error.message === "cancel",
    );
    assert.ok(authorized > 0 && authorized < fx.files.length,
        `abort must land before every file is authorized, authorized=${authorized}/${fx.files.length}`);
});

test("budget-safe elimination rejects a symlinked leaf instead of eliminating it", async t => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "satori-literal-symlink-leaf-")));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const agedTime = new Date(Date.now() - 60_000);
    const capturedAtMs = Date.now() + 60_000;
    const content = "export const fillerSym = 1;\n";
    const targetRel = "src/target.ts";
    const linkRel = "src/link.ts";
    const targetAbs = path.join(root, targetRel);
    const linkAbs = path.join(root, linkRel);
    fs.mkdirSync(path.dirname(targetAbs), { recursive: true });
    fs.writeFileSync(targetAbs, content, "utf8");
    fs.utimesSync(targetAbs, agedTime, agedTime);
    fs.symlinkSync(targetAbs, linkAbs);
    const fileHash = hash(content);
    const files = [
        { path: linkRel, hash: fileHash, language: "typescript" },
        { path: targetRel, hash: fileHash, language: "typescript" },
    ];
    const sourceStats = new Map([
        [targetRel, agedSignature(fs.lstatSync(targetAbs), capturedAtMs)],
        [linkRel, agedSignature(fs.lstatSync(linkAbs), capturedAtMs)],
    ]);
    const publishedHashes = new Map(files.map(f => [f.path, f.hash]));
    const basePolicy = createSessionWorkspacePolicy({
        roots: [root], homeDirectory: path.dirname(root), stateRoot: path.join(root, ".state"),
    });
    const authorizeCalls: string[] = [];
    const recordingPolicy = {
        ...basePolicy,
        authorizePath: (requestedPath: string) => {
            authorizeCalls.push(requestedPath);
            return basePolicy.authorizePath(requestedPath);
        },
    };
    const buffer = buildIdentifierPostingsBuffer(files.map(f => ({
        path: f.path, hash: f.hash, tokens: extractWholeFileIdentifierTokens(content), validUtf8: true,
    })));
    assert.ok(buffer);
    const parsed = parseIdentifierPostingsBuffer(buffer);
    assert.equal(parsed.status, "ok");
    const resolved = parsed.index.resolveLiteralSubstringCandidates(["RegistryFast"], publishedHashes);
    assert.equal(resolved.candidatePaths.size, 0);
    const gated = await findSearchLiteralOccurrences({
        root, workspacePolicy: recordingPolicy, files, request: quoted("RegistryFast"),
        publicationId: "pub-symlink-leaf", limit: 20, publishedSource: publishedHashes, accepts: () => true,
        candidatePrefilter: {
            indexedPaths: restrictIndexedPathsToUtf8Witnesses(
                resolved.indexedPaths, publishedHashes, new LiteralUtf8WitnessStore(), resolved.validUtf8Paths),
            candidatePaths: resolved.candidatePaths, sourceStats, nowMs: capturedAtMs + 5_000,
            budgetSafeElimination: true,
        },
    });
    assert.equal(gated.occurrences.length, 0);
    // Only the real file is eliminated/inspected; the symlinked leaf falls
    // through to the authorized read path and is never counted inspected.
    assert.equal(gated.coverage.inspectedFiles, 1);
    assert.equal(gated.coverage.status, "partial");
    assert.ok(authorizeCalls.includes(linkAbs),
        "symlinked leaf must reach the per-file authorized read path");
});

test("single-identifier substring prefilter is differentially identical to the full scan (dirty, unindexed, hash-mismatch, caps)", async t => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "satori-literal-id-substring-")));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    // Aged-stat pattern mirrors the lexical candidatePrefilter tests above.
    const agedTime = new Date(Date.now() - 60_000);
    const simulatedCapturedAtMs = Date.now() + 60_000;
    const contents: Record<string, string> = {
        "src/a-exact.ts": "export function runExactRegistryFastPath() { return RegistryFast; }\n",
        "src/b-longer.ts": 'export const xrunExactRegistryFastPathY = "RegistryFast";\n',
        "src/c-lower.ts": "export const registryfast = 1;\n",
        "src/d-none.ts": "export const filler_4 = 4;\n",
        "src/e-dirty.ts": "export const filler_5 = 5;\n",
        "src/f-unindexed.ts": 'const capped = "RegistryFast";\n',
        "src/g-candidate.ts": "const alsoRegistryFastHere = 1; RegistryFast();\n",
    };
    const files: Array<{ path: string; hash: string; language: string }> = [];
    const sourceStats = new Map<string, { size: number; mtimeMs: number; ctimeMs: number; observedAtMs?: number }>();
    for (const [rel, content] of Object.entries(contents)) {
        const abs = path.join(root, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, content, "utf8");
        fs.utimesSync(abs, agedTime, agedTime);
        const st = fs.lstatSync(abs);
        files.push({ path: rel, hash: hash(content), language: "typescript" });
        sourceStats.set(rel, { size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, observedAtMs: simulatedCapturedAtMs });
    }
    const publishedHashes = new Map(files.map((f) => [f.path, f.hash]));
    // Dirty-after-index file: current bytes differ from the published hash.
    fs.writeFileSync(path.join(root, "src/e-dirty.ts"), 'throw new Error("RegistryFast");\n', "utf8");
    // Whole-file identifier postings over the published contents; f is capped.
    const buffer = buildIdentifierPostingsBuffer(files.map((f) => ({
        path: f.path,
        hash: f.hash,
        tokens: f.path === "src/f-unindexed.ts" ? null : extractWholeFileIdentifierTokens(contents[f.path]!),
    })));
    assert.ok(buffer);
    const parsed = parseIdentifierPostingsBuffer(buffer);
    assert.equal(parsed.status, "ok");
    const workspacePolicy = createSessionWorkspacePolicy({
        roots: [root], homeDirectory: path.dirname(root), stateRoot: path.join(root, ".state"),
    });
    const nowMs = simulatedCapturedAtMs + 5_000;
    const scanBoth = async (phrase: string, expectedHashes: ReadonlyMap<string, string>) => {
        const litReq = quoted(phrase);
        const resolved = parsed.index.resolveLiteralSubstringCandidates([phrase], expectedHashes);
        assert.equal(resolved.allSupported, true, phrase);
        const base = {
            root, workspacePolicy, files, request: litReq, publicationId: "pub-lit-id-substring",
            limit: 20, publishedSource: publishedHashes, accepts: () => true,
        };
        const full = await findSearchLiteralOccurrences({ ...base, budget: { files: 100, bytes: 1024 * 1024 } });
        const prefetched = await findSearchLiteralOccurrences({
            ...base,
            budget: { files: 100, bytes: 1024 * 1024 },
            candidatePrefilter: {
                indexedPaths: resolved.indexedPaths,
                candidatePaths: resolved.candidatePaths,
                sourceStats,
                dirtyFiles: new Set(["src/e-dirty.ts"]),
                nowMs,
            },
        });
        return { resolved, full, prefetched };
    };

    const { resolved, full, prefetched } = await scanBoth("RegistryFast", publishedHashes);
    assert.equal(resolved.indexedPaths.has("src/f-unindexed.ts"), false);
    assert.deepEqual([...resolved.candidatePaths].sort(), ["src/a-exact.ts", "src/b-longer.ts", "src/g-candidate.ts"]);
    // Occurrence identity: same files, order, spans, byte ranges, authority.
    assert.deepEqual(prefetched.occurrences, full.occurrences);
    assert.ok(full.occurrences.some((o) => o.file === "src/b-longer.ts" && o.literalEvidence.matchedText === "RegistryFast"));
    assert.ok(full.occurrences.some((o) => o.file === "src/e-dirty.ts" && o.literalEvidence.sourceAuthority === "current_source_text"));
    assert.ok(full.occurrences.some((o) => o.file === "src/f-unindexed.ts"));
    assert.equal(prefetched.coverage.status, "complete");
    assert.equal(full.coverage.status, "complete");
    assert.equal(prefetched.coverage.inspectedFiles, full.coverage.inspectedFiles);
    assert.equal(prefetched.coverage.matchedOccurrences, full.coverage.matchedOccurrences);
    assert.ok(prefetched.coverage.bytesBudgeted < full.coverage.bytesBudgeted, "non-candidates must not be read");

    // Case sensitivity: lowercase only matches the lowercase token file.
    const lower = await scanBoth("registryfast", publishedHashes);
    assert.deepEqual(lower.prefetched.occurrences, lower.full.occurrences);
    assert.deepEqual(lower.full.occurrences.map((o) => o.file), ["src/c-lower.ts"]);

    // Hash-witness mutation: g drops out of the proven set and is disk-scanned;
    // occurrences are unchanged.
    const mutatedHashes = new Map(publishedHashes);
    mutatedHashes.set("src/g-candidate.ts", "0".repeat(64));
    const mutated = await scanBoth("RegistryFast", mutatedHashes);
    assert.equal(mutated.resolved.indexedPaths.has("src/g-candidate.ts"), false);
    assert.equal(mutated.resolved.candidatePaths.has("src/g-candidate.ts"), false);
    assert.deepEqual(mutated.prefetched.occurrences, mutated.full.occurrences);

    // Beyond-cap completeness: retained candidate/dirty/unindexed files fit the
    // budget while total eligible files exceed it.
    const retained = files.length - 2; // c-lower and d-none are proven non-candidates for RegistryFast
    const capped = await findSearchLiteralOccurrences({
        root, workspacePolicy, files, request: quoted("RegistryFast"), publicationId: "pub-lit-id-substring",
        limit: 20, publishedSource: publishedHashes, accepts: () => true,
        budget: { files: retained, bytes: 1024 * 1024 },
        candidatePrefilter: {
            indexedPaths: resolved.indexedPaths,
            candidatePaths: resolved.candidatePaths,
            sourceStats,
            dirtyFiles: new Set(["src/e-dirty.ts"]),
            nowMs,
        },
    });
    assert.equal(capped.coverage.cappedByFiles, false);
    assert.equal(capped.coverage.status, "complete");
    assert.deepEqual(capped.occurrences, full.occurrences);
});

// --- Fail-first differential tests for witness-gated substring elimination ---

function agedSignature(fsStat: fs.Stats, capturedAtMs: number) {
    return { size: fsStat.size, mtimeMs: fsStat.mtimeMs, ctimeMs: fsStat.ctimeMs, observedAtMs: capturedAtMs };
}

test("witness-gated substring elimination preserves exhaustive file/byte/position cap ordering", async t => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "satori-literal-witness-caps-")));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const agedTime = new Date(Date.now() - 60_000);
    const capturedAtMs = Date.now() + 60_000;
    const nowMs = capturedAtMs + 5_000;
    const needle = "RegistryFast";
    const contents: Record<string, string> = {
        "src/f00.ts": "export const filler00 = 0;\n",
        "src/f01.ts": "RegistryFast RegistryFast RegistryFast\n",
        "src/f02.ts": "export const filler02 = 2;\n",
        "src/f03.ts": "export const filler03 = 3;\n",
        "src/f04.ts": "export const filler04 = 4;\n",
        "src/f05.ts": "export const filler05 = 5;\n",
        "src/f06.ts": "export const filler06 = 6;\n",
        "src/f07.ts": "export const filler07 = 7;\n",
        "src/f08.ts": "export const filler08 = 8;\n",
        "src/f09.ts": "export const filler09 = 9;\n",
        "src/f10.ts": "export const filler10 = 10;\n",
        "src/f11.ts": "export const lateRegistryFast = 11;\n",
    };
    const files: Array<{ path: string; hash: string; language: string }> = [];
    const sourceStats = new Map<string, ReturnType<typeof agedSignature>>();
    for (const [rel, content] of Object.entries(contents)) {
        const abs = path.join(root, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, content, "utf8");
        fs.utimesSync(abs, agedTime, agedTime);
        files.push({ path: rel, hash: hash(content), language: "typescript" });
        sourceStats.set(rel, agedSignature(fs.lstatSync(abs), capturedAtMs));
    }
    const publishedHashes = new Map(files.map(f => [f.path, f.hash]));
    const workspacePolicy = createSessionWorkspacePolicy({
        roots: [root], homeDirectory: path.dirname(root), stateRoot: path.join(root, ".state"),
    });
    const buffer = buildIdentifierPostingsBuffer(files.map(f => ({
        path: f.path, hash: f.hash, tokens: extractWholeFileIdentifierTokens(contents[f.path]!),
    })));
    assert.ok(buffer);
    const parsed = parseIdentifierPostingsBuffer(buffer);
    assert.equal(parsed.status, "ok");
    const resolved = parsed.index.resolveLiteralSubstringCandidates([needle], publishedHashes);
    assert.equal(resolved.allSupported, true);
    assert.deepEqual([...resolved.candidatePaths].sort(), ["src/f01.ts", "src/f11.ts"]);

    // Cold exhaustive scan harvests UTF-8 witnesses through the sink.
    const witnesses = new LiteralUtf8WitnessStore();
    const baseScan = {
        root, workspacePolicy, files, request: quoted(needle), publicationId: "pub-witness-caps",
        limit: 20, publishedSource: publishedHashes, accepts: () => true,
    };
    await findSearchLiteralOccurrences({ ...baseScan, budget: { files: 100, bytes: 1024 * 1024 }, utf8WitnessSink: witnesses });
    assert.equal(witnesses.size, files.length, "every valid published file is witnessed by the cold scan");
    const gatedIndexedPaths = restrictIndexedPathsToUtf8Witnesses(resolved.indexedPaths, publishedHashes, witnesses);
    const gatedPrefilter = {
        indexedPaths: gatedIndexedPaths,
        candidatePaths: resolved.candidatePaths,
        sourceStats,
        nowMs,
        budgetSafeElimination: true,
    };
    const compareCoverage = (label: string, a: Awaited<ReturnType<typeof findSearchLiteralOccurrences>>, b: Awaited<ReturnType<typeof findSearchLiteralOccurrences>>) => {
        assert.deepEqual(a.occurrences, b.occurrences, `${label}: occurrences`);
        for (const field of ["status", "inspectionStatus", "eligibleFiles", "inspectedFiles",
            "cappedByFiles", "cappedByBytes", "cappedByOccurrences", "matchedOccurrences", "invalidatedFiles"] as const) {
            assert.equal(a.coverage[field], b.coverage[field], `${label}: coverage.${field} gated=${a.coverage[field]} exhaustive=${b.coverage[field]}`);
        }
    };

    // Uncapped: parity, and non-candidates are not read.
    const fullUncapped = await findSearchLiteralOccurrences({ ...baseScan, budget: { files: 100, bytes: 1024 * 1024 } });
    const gatedUncapped = await findSearchLiteralOccurrences({ ...baseScan, budget: { files: 100, bytes: 1024 * 1024 }, candidatePrefilter: gatedPrefilter });
    compareCoverage("uncapped", gatedUncapped, fullUncapped);
    assert.equal(gatedUncapped.coverage.status, "complete");
    assert.ok(gatedUncapped.coverage.bytesBudgeted < fullUncapped.coverage.bytesBudgeted);

    // File cap: exhaustive reaches only f00..f01; the late candidate must stay missed.
    const fileBudget = { files: 2, bytes: 1024 * 1024 };
    compareCoverage("file-cap",
        await findSearchLiteralOccurrences({ ...baseScan, budget: fileBudget, candidatePrefilter: gatedPrefilter }),
        await findSearchLiteralOccurrences({ ...baseScan, budget: fileBudget }));

    // Byte cap: budget covers exactly f00+f01 charges in exhaustive order.
    const byteBudget = { files: 100, bytes: Buffer.byteLength(contents["src/f00.ts"]!) + Buffer.byteLength(contents["src/f01.ts"]!) };
    const gatedBytes = await findSearchLiteralOccurrences({ ...baseScan, budget: byteBudget, candidatePrefilter: gatedPrefilter });
    const fullBytes = await findSearchLiteralOccurrences({ ...baseScan, budget: byteBudget });
    compareCoverage("byte-cap", gatedBytes, fullBytes);
    assert.equal(fullBytes.coverage.cappedByBytes, true);

    // Byte cap mid-file-charge: budget smaller than the first retained candidate charge,
    // with pre-eliminated files before it in exhaustive order.
    const tightBytes = { files: 100, bytes: Buffer.byteLength(contents["src/f00.ts"]!) + 1 };
    compareCoverage("byte-cap-tight",
        await findSearchLiteralOccurrences({ ...baseScan, budget: tightBytes, candidatePrefilter: gatedPrefilter }),
        await findSearchLiteralOccurrences({ ...baseScan, budget: tightBytes }));

    // Position cap: f01 holds three matches; exhaustive stops inside f01 after two,
    // counting only f00 as inspected. Pre-eliminated files after f01 must not be counted.
    const posBudget = { files: 100, bytes: 1024 * 1024, positions: 2 };
    const gatedPos = await findSearchLiteralOccurrences({ ...baseScan, budget: posBudget, candidatePrefilter: gatedPrefilter });
    const fullPos = await findSearchLiteralOccurrences({ ...baseScan, budget: posBudget });
    compareCoverage("position-cap", gatedPos, fullPos);
    assert.equal(fullPos.coverage.cappedByOccurrences, true);
    assert.equal(fullPos.coverage.inspectedFiles, 1);

    // Legacy (non-budget-safe) prefilter keeps its established beyond-cap semantics:
    // this proves the budget-safe behavior above is scoped to the substring path flag.
    const legacy = await findSearchLiteralOccurrences({
        ...baseScan, budget: fileBudget,
        candidatePrefilter: { indexedPaths: gatedIndexedPaths, candidatePaths: resolved.candidatePaths, sourceStats, nowMs },
    });
    assert.equal(legacy.coverage.status, "complete", "legacy lexical-style elimination remains beyond-cap");
    assert.ok(legacy.occurrences.some(o => o.file === "src/f11.ts"));
});

test("witness-gated substring elimination matches exhaustive across invalid UTF-8, BOM, Unicode, dirty, stale publication, revocation", async t => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "satori-literal-witness-diff-")));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const agedTime = new Date(Date.now() - 60_000);
    const capturedAtMs = Date.now() + 60_000;
    const nowMs = capturedAtMs + 5_000;
    const needle = "RegistryFast";
    const bom = Buffer.from([0xef, 0xbb, 0xbf]);
    const published: Record<string, Buffer> = {
        "src/valid-hit.ts": Buffer.from(`export const runExactRegistryFastPath = 1;\n`),
        "src/valid-miss.ts": Buffer.from(`export const fillerMiss = 22;\n`),
        "src/bom-miss.ts": Buffer.concat([bom, Buffer.from(`export const bomThing = 7;\n`)]),
        "src/unicode-miss.ts": Buffer.from(`export const caféThing = 8;\n`),
        "src/unicode-hit.ts": Buffer.from(`export const mycaféToken = 6;\n`),
        "src/dirty.ts": Buffer.from(`export const fillerDirty = 5;\n`),
        "src/invalid-miss.ts": Buffer.concat([Buffer.from(`export const otherThing = 3;\n`), Buffer.from([0xff, 0xfe])]),
        "src/invalid-hit.ts": Buffer.concat([Buffer.from(`export const RegistryFast = 4;\n`), Buffer.from([0x80])]),
    };
    const files: Array<{ path: string; hash: string; language: string }> = [];
    const sourceStats = new Map<string, ReturnType<typeof agedSignature>>();
    const checkpoint = new Map<string, string>();
    const publish = (rel: string, bytes: Buffer) => {
        const abs = path.join(root, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, bytes);
        fs.utimesSync(abs, agedTime, agedTime);
        const rec = { path: rel, hash: hash(bytes), language: "typescript" };
        const existing = files.findIndex(f => f.path === rel);
        if (existing >= 0) files[existing] = rec; else files.push(rec);
        checkpoint.set(rel, rec.hash);
        sourceStats.set(rel, agedSignature(fs.lstatSync(abs), capturedAtMs));
        return rec;
    };
    for (const [rel, bytes] of Object.entries(published)) publish(rel, bytes);
    const workspacePolicy = createSessionWorkspacePolicy({
        roots: [root], homeDirectory: path.dirname(root), stateRoot: path.join(root, ".state"),
    });
    // Indexing builds tokens from the lossy decode (indexing-pipeline), records raw hash.
    const buildPostings = () => {
        const buf = buildIdentifierPostingsBuffer(files.map(f => ({
            path: f.path,
            hash: f.hash,
            tokens: extractWholeFileIdentifierTokens(fs.readFileSync(path.join(root, f.path)).toString("utf8")),
        })));
        assert.ok(buf);
        const parsed = parseIdentifierPostingsBuffer(buf);
        assert.equal(parsed.status, "ok");
        return parsed.index;
    };
    const witnesses = new LiteralUtf8WitnessStore();
    const compare = async (label: string, phrase: string, extra: { dirtyFiles?: Set<string>; prefilter?: object; signal?: AbortSignal } = {}) => {
        const index = buildPostings();
        const resolved = index.resolveLiteralSubstringCandidates([phrase], checkpoint);
        assert.equal(resolved.allSupported, true, `${label}: supported`);
        const gatedIndexedPaths = restrictIndexedPathsToUtf8Witnesses(resolved.indexedPaths, checkpoint, witnesses);
        const base = {
            root, workspacePolicy, files, request: quoted(phrase), publicationId: "pub-witness-diff",
            limit: 20, publishedSource: checkpoint, accepts: () => true,
            budget: { files: 100, bytes: 1024 * 1024 },
            ...(extra.signal ? { signal: extra.signal } : {}),
        };
        const exhaustive = await findSearchLiteralOccurrences(base);
        const gated = await findSearchLiteralOccurrences({
            ...base,
            candidatePrefilter: {
                indexedPaths: gatedIndexedPaths, candidatePaths: resolved.candidatePaths,
                sourceStats, nowMs, budgetSafeElimination: true,
                ...(extra.dirtyFiles ? { dirtyFiles: extra.dirtyFiles } : {}),
            },
            ...(extra.prefilter ?? {}),
        });
        assert.deepEqual(gated.occurrences, exhaustive.occurrences, `${label}: occurrences`);
        for (const field of ["status", "inspectionStatus", "eligibleFiles", "inspectedFiles",
            "cappedByFiles", "cappedByBytes", "cappedByOccurrences", "matchedOccurrences", "invalidatedFiles"] as const) {
            assert.equal(gated.coverage[field], exhaustive.coverage[field], `${label}: coverage.${field}`);
        }
        assert.ok(gated.coverage.bytesBudgeted <= exhaustive.coverage.bytesBudgeted, `${label}: bytesBudgeted`);
        return { exhaustive, gated, resolved };
    };

    // Cold harvest: exhaustive scan records only valid-UTF-8 files whose raw hash verifies.
    await findSearchLiteralOccurrences({
        root, workspacePolicy, files, request: quoted(needle), publicationId: "pub-witness-diff",
        limit: 20, publishedSource: checkpoint, accepts: () => true,
        budget: { files: 100, bytes: 1024 * 1024 }, utf8WitnessSink: witnesses,
    });
    for (const rel of ["src/valid-hit.ts", "src/valid-miss.ts", "src/bom-miss.ts", "src/unicode-miss.ts", "src/dirty.ts"]) {
        assert.equal(witnesses.get(rel), checkpoint.get(rel), `witnessed ${rel}`);
    }
    assert.equal(witnesses.get("src/invalid-miss.ts"), undefined, "invalid UTF-8 never witnessed");
    assert.equal(witnesses.get("src/invalid-hit.ts"), undefined, "invalid UTF-8 hit never witnessed");

    const phase1 = await compare("phase1-validity", needle);
    assert.equal(phase1.exhaustive.coverage.status, "partial", "invalid files keep exhaustive partial");
    // The ungated v1 indexed set would eliminate the invalid non-candidate and count it inspected.
    const ungated = await findSearchLiteralOccurrences({
        root, workspacePolicy, files, request: quoted(needle), publicationId: "pub-witness-diff",
        limit: 20, publishedSource: checkpoint, accepts: () => true,
        budget: { files: 100, bytes: 1024 * 1024 },
        candidatePrefilter: { indexedPaths: phase1.resolved.indexedPaths, candidatePaths: phase1.resolved.candidatePaths, sourceStats, nowMs },
    });
    assert.equal(ungated.coverage.inspectedFiles, phase1.exhaustive.coverage.inspectedFiles + 1,
        "repro: ungated v1 counts the invalid non-candidate as inspected");
    assert.equal(phase1.gated.coverage.inspectedFiles, phase1.exhaustive.coverage.inspectedFiles);

    // Unicode needle through the same witness set.
    const unicode = await compare("phase1-unicode", "caféToken");
    assert.ok(unicode.exhaustive.occurrences.some(o => o.file === "src/unicode-hit.ts"));

    // Dirty same-size mutation gaining the needle: stat mismatch retains despite the witness.
    const dirtyRel = "src/dirty.ts";
    const dirtyAbs = path.join(root, dirtyRel);
    const cleanDirty = `export const fillerDirty = 5;\n`;
    const gainedDirty = `export const RegistryFastX = 5;\n`.replace("RegistryFastX", "RegistryFast ").replace("Fast ", "FastX");
    const gained = Buffer.from(gainedDirty).length === Buffer.from(cleanDirty).length
        ? Buffer.from(gainedDirty) : Buffer.from(`export const RegistryFast = 5; //\n`.slice(0, Buffer.from(cleanDirty).length));
    assert.equal(gained.length, Buffer.from(cleanDirty).length, "same-size dirty mutation");
    assert.ok(gained.toString("utf8").includes(needle));
    fs.writeFileSync(dirtyAbs, gained);
    fs.utimesSync(dirtyAbs, agedTime, agedTime); // mtime restored; ctime still betrays the write
    const phase2 = await compare("phase2-dirty-samesize", needle);
    assert.ok(phase2.exhaustive.occurrences.some(o => o.file === dirtyRel && o.literalEvidence.sourceAuthority === "current_source_text"));

    // dirtyFiles flag precedence: retained even if bytes/stat were restored to the published ones.
    fs.writeFileSync(dirtyAbs, published[dirtyRel]!);
    fs.utimesSync(dirtyAbs, agedTime, agedTime);
    await compare("phase2-dirtyflag", needle, { dirtyFiles: new Set([dirtyRel]) });

    // Witness mutation proof: corrupting the stored hash loses the gate (file is disk-scanned).
    const missRel = "src/valid-miss.ts";
    const goodWitness = witnesses.get(missRel)!;
    witnesses.record(missRel, "0".repeat(64));
    await compare("phase3-witness-tampered", needle);
    witnesses.record(missRel, goodWitness);
    await compare("phase3-witness-restored", needle);

    // Stale publication: new checkpoint hash/bytes for unicode-miss; the old witness must not gate it.
    publish("src/unicode-miss.ts", Buffer.from(`export const caféOther = 88;\n`));
    await compare("phase4-stale-witness", needle);

    // Revocation: a witnessed non-candidate replaced by a symlink to outside the root is retained
    // and still denied by the authorized reader, exactly as exhaustive treats it.
    const bomAbs = path.join(root, "src/bom-miss.ts");
    const outside = path.join(root, "..", "outside-needle.ts");
    fs.writeFileSync(outside, `export const RegistryFast = 99;\n`);
    fs.rmSync(bomAbs);
    fs.symlinkSync(outside, bomAbs);
    const phase5 = await compare("phase5-revocation", needle);
    assert.ok(!phase5.exhaustive.occurrences.some(o => o.file === "src/bom-miss.ts"));

    // Cancellation propagates instead of silently falling back.
    const index = buildPostings();
    const resolved = index.resolveLiteralSubstringCandidates([needle], checkpoint);
    await assert.rejects(findSearchLiteralOccurrences({
        root, workspacePolicy, files, request: quoted(needle), publicationId: "pub-witness-diff",
        limit: 20, publishedSource: checkpoint, accepts: () => true,
        candidatePrefilter: {
            indexedPaths: restrictIndexedPathsToUtf8Witnesses(resolved.indexedPaths, checkpoint, witnesses),
            candidatePaths: resolved.candidatePaths, sourceStats, nowMs, budgetSafeElimination: true,
        },
        signal: AbortSignal.abort(),
    }), { name: "AbortError" });
});

test("LiteralUtf8WitnessStore bounds, validates, evicts oldest, clears, and the gate helper rejects stale hashes", () => {
    const h = (c: string) => c.repeat(64);
    const store = new LiteralUtf8WitnessStore(2);
    store.record("a.ts", "not-a-hash");
    store.record("a.ts", "A".repeat(64));
    assert.equal(store.size, 0, "malformed hashes are never recorded");
    store.record("a.ts", h("a"));
    store.record("b.ts", h("b"));
    assert.ok(store.isWitnessed("a.ts", h("a")));
    store.record("b.ts", h("c"));
    assert.equal(store.size, 2, "updating an existing file does not evict");
    assert.ok(store.isWitnessed("b.ts", h("c")));
    store.record("c.ts", h("d"));
    assert.equal(store.size, 2);
    assert.equal(store.get("a.ts"), undefined, "oldest entry evicted at the bound");
    store.clear();
    assert.equal(store.size, 0);
    assert.equal(store.isWitnessed("b.ts", h("c")), false);

    // Gate helper: only an exact current-publication hash match survives.
    const hashes = new Map([["a.ts", h("a")], ["b.ts", h("b")], ["c.ts", h("c")]]);
    const witness = new LiteralUtf8WitnessStore();
    witness.record("a.ts", h("a")); // matches checkpoint
    witness.record("b.ts", h("0")); // stale publication hash
    // c.ts unwitnessed
    assert.deepEqual(
        [...restrictIndexedPathsToUtf8Witnesses(new Set(["a.ts", "b.ts", "c.ts"]), hashes, witness)],
        ["a.ts"],
    );
});

test("witness sink hashes each already-witnessed file once per publication hash", async t => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "satori-literal-witness-once-")));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const agedTime = new Date(Date.now() - 60_000);
    const capturedAtMs = Date.now() + 60_000;
    const files: Array<{ path: string; hash: string; language: string }> = [];
    const sourceStats = new Map<string, ReturnType<typeof agedSignature>>();
    for (const rel of ["src/a.ts", "src/b.ts", "src/c.ts"]) {
        const abs = path.join(root, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        const content = `export const filler_${rel} = 1;\n`;
        fs.writeFileSync(abs, content, "utf8");
        fs.utimesSync(abs, agedTime, agedTime);
        files.push({ path: rel, hash: hash(content), language: "typescript" });
        sourceStats.set(rel, agedSignature(fs.lstatSync(abs), capturedAtMs));
    }
    const publishedHashes = new Map(files.map(f => [f.path, f.hash]));
    void sourceStats;
    const workspacePolicy = createSessionWorkspacePolicy({
        roots: [root], homeDirectory: path.dirname(root), stateRoot: path.join(root, ".state"),
    });
    const store = new LiteralUtf8WitnessStore();
    let recordCalls = 0;
    const countingSink = {
        record: (file: string, fileHash: string) => { recordCalls++; store.record(file, fileHash); },
        isWitnessed: (file: string, fileHash: string) => store.isWitnessed(file, fileHash),
    };
    const scan = () => findSearchLiteralOccurrences({
        root, workspacePolicy, files, request: quoted("RegistryFast"), publicationId: "pub-witness-once",
        limit: 20, publishedSource: publishedHashes, accepts: () => true,
        budget: { files: 100, bytes: 1024 * 1024 }, utf8WitnessSink: countingSink,
    });
    await scan();
    assert.equal(recordCalls, 3, "cold scan witnesses each decoded file once");
    await scan();
    assert.equal(recordCalls, 3, "warm scan does not re-hash already-witnessed files");
    assert.equal(store.size, 3);
});

test("budget-safe witness elimination preserves concurrent batch reads on the Map path", async t => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "satori-literal-witness-conc-")));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const agedTime = new Date(Date.now() - 60_000);
    const capturedAtMs = Date.now() + 60_000;
    const nowMs = capturedAtMs + 5_000;
    const needle = "RegistryFast";
    const contents: Record<string, string> = {};
    for (let n = 0; n <= 8; n++) {
        const rel = `src/f0${n}.ts`;
        contents[rel] = (n <= 3 || n === 8)
            ? `export const lateRegistryFast${n} = ${n};\n`
            : `export const filler0${n} = ${n};\n`;
    }
    const files: Array<{ path: string; hash: string; language: string }> = [];
    const sourceStats = new Map<string, ReturnType<typeof agedSignature>>();
    for (const [rel, content] of Object.entries(contents)) {
        const abs = path.join(root, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, content, "utf8");
        fs.utimesSync(abs, agedTime, agedTime);
        files.push({ path: rel, hash: hash(content), language: "typescript" });
        sourceStats.set(rel, agedSignature(fs.lstatSync(abs), capturedAtMs));
    }
    const publishedHashes = new Map(files.map(f => [f.path, f.hash]));
    const workspacePolicy = createSessionWorkspacePolicy({
        roots: [root], homeDirectory: path.dirname(root), stateRoot: path.join(root, ".state"),
    });
    const buffer = buildIdentifierPostingsBuffer(files.map(f => ({
        path: f.path, hash: f.hash, tokens: extractWholeFileIdentifierTokens(contents[f.path]!),
    })));
    assert.ok(buffer);
    const parsed = parseIdentifierPostingsBuffer(buffer);
    assert.equal(parsed.status, "ok");
    const resolved = parsed.index.resolveLiteralSubstringCandidates([needle], publishedHashes);
    assert.equal(resolved.allSupported, true);
    // Cold scan harvests witnesses; the gated scan must still batch its reads.
    const witnesses = new LiteralUtf8WitnessStore();
    await findSearchLiteralOccurrences({
        root, workspacePolicy, files, request: quoted(needle), publicationId: "pub-witness-conc",
        limit: 20, publishedSource: publishedHashes, accepts: () => true, utf8WitnessSink: witnesses,
    });
    const gatedIndexedPaths = restrictIndexedPathsToUtf8Witnesses(resolved.indexedPaths, publishedHashes, witnesses);
    const candidateRels = ["src/f00.ts", "src/f01.ts", "src/f02.ts", "src/f03.ts", "src/f08.ts"];
    assert.deepEqual([...resolved.candidatePaths].sort(), candidateRels);
    // Event order proves read-ahead concurrency deterministically: entering a
    // batch read first calls authorizePath(file) synchronously for every file
    // in the batch, while accepts() runs later, during ordered processing.
    const events: string[] = [];
    const relByAbsolute = new Map(files.map(f => [path.resolve(root, f.path), f.path]));
    const recordingPolicy = {
        ...workspacePolicy,
        authorizePath: (requestedPath: string) => {
            const rel = relByAbsolute.get(requestedPath);
            if (rel) events.push(`auth:${rel}`);
            return workspacePolicy.authorizePath(requestedPath);
        },
    };
    const gated = await findSearchLiteralOccurrences({
        root, workspacePolicy: recordingPolicy, files, request: quoted(needle), publicationId: "pub-witness-conc",
        limit: 20, publishedSource: publishedHashes,
        accepts: (file) => { events.push(`accept:${file}`); return true; },
        candidatePrefilter: {
            indexedPaths: gatedIndexedPaths, candidatePaths: resolved.candidatePaths,
            sourceStats, nowMs, budgetSafeElimination: true,
        },
    });
    assert.deepEqual(gated.occurrences.map(o => o.file), candidateRels);
    assert.equal(gated.coverage.status, "complete");
    const firstAccept = events.indexOf("accept:src/f00.ts");
    assert.notEqual(firstAccept, -1);
    for (const rel of candidateRels.slice(0, 4)) {
        const authAt = events.indexOf(`auth:${rel}`);
        assert.notEqual(authAt, -1, `${rel} was read`);
        assert.ok(authAt < firstAccept,
            `${rel} read must be launched before f00 is processed (4-way batch); events=${events.join(",")}`);
    }
});

test("budget-safe witness elimination revalidates at scan position: same-size mutation during an earlier batch is read, not skipped", async t => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "satori-literal-witness-mutate-")));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const agedTime = new Date(Date.now() - 60_000);
    const capturedAtMs = Date.now() + 60_000;
    const nowMs = capturedAtMs + 5_000;
    const needle = "RegistryFast";
    const contents: Record<string, string> = {};
    for (let n = 0; n <= 7; n++) {
        const rel = `src/f0${n}.ts`;
        contents[rel] = n <= 3
            ? `export const lateRegistryFast${n} = ${n};\n`
            : "export const filler04 = 4;\n".padEnd(48, " ");
    }
    const files: Array<{ path: string; hash: string; language: string }> = [];
    const sourceStats = new Map<string, ReturnType<typeof agedSignature>>();
    for (const [rel, content] of Object.entries(contents)) {
        const abs = path.join(root, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, content, "utf8");
        fs.utimesSync(abs, agedTime, agedTime);
        files.push({ path: rel, hash: hash(content), language: "typescript" });
        sourceStats.set(rel, agedSignature(fs.lstatSync(abs), capturedAtMs));
    }
    const publishedHashes = new Map(files.map(f => [f.path, f.hash]));
    const workspacePolicy = createSessionWorkspacePolicy({
        roots: [root], homeDirectory: path.dirname(root), stateRoot: path.join(root, ".state"),
    });
    const buffer = buildIdentifierPostingsBuffer(files.map(f => ({
        path: f.path, hash: f.hash, tokens: extractWholeFileIdentifierTokens(contents[f.path]!),
    })));
    assert.ok(buffer);
    const parsed = parseIdentifierPostingsBuffer(buffer);
    assert.equal(parsed.status, "ok");
    const resolved = parsed.index.resolveLiteralSubstringCandidates([needle], publishedHashes);
    assert.equal(resolved.allSupported, true);
    assert.equal(resolved.candidatePaths.has("src/f04.ts"), false, "f04 is a proven non-candidate before mutation");
    const witnesses = new LiteralUtf8WitnessStore();
    await findSearchLiteralOccurrences({
        root, workspacePolicy, files, request: quoted(needle), publicationId: "pub-witness-mutate",
        limit: 20, publishedSource: publishedHashes, accepts: () => true, utf8WitnessSink: witnesses,
    });
    assert.equal(witnesses.get("src/f04.ts"), publishedHashes.get("src/f04.ts"));
    // Mutate the late non-candidate (outside the first read-ahead batch of
    // f00..f03) same-size while f00 is being processed, restoring mtime so
    // only ctime betrays the rewrite. Per-position validation must refuse
    // elimination and fall through to a normal authorized read.
    const lateAbs = path.join(root, "src/f04.ts");
    const mutatedContent = "export const lateRegistryFast = 4;\n".padEnd(Buffer.byteLength(contents["src/f04.ts"]!), " ");
    assert.equal(Buffer.byteLength(mutatedContent), Buffer.byteLength(contents["src/f04.ts"]!));
    let mutated = false;
    const gated = await findSearchLiteralOccurrences({
        root, workspacePolicy, files, request: quoted(needle), publicationId: "pub-witness-mutate",
        limit: 20, publishedSource: publishedHashes,
        accepts: (file) => {
            if (file === "src/f00.ts" && !mutated) {
                mutated = true;
                fs.writeFileSync(lateAbs, mutatedContent, "utf8");
                fs.utimesSync(lateAbs, agedTime, agedTime);
            }
            return true;
        },
        candidatePrefilter: {
            indexedPaths: restrictIndexedPathsToUtf8Witnesses(resolved.indexedPaths, publishedHashes, witnesses),
            candidatePaths: resolved.candidatePaths, sourceStats, nowMs, budgetSafeElimination: true,
        },
    });
    assert.equal(mutated, true);
    assert.ok(gated.occurrences.some(o => o.file === "src/f04.ts" && o.literalEvidence.matchedText === needle),
        `mutated late file must be found, got ${gated.occurrences.map(o => o.file).join(",")}`);
    const exhaustiveAfter = await findSearchLiteralOccurrences({
        root, workspacePolicy, files, request: quoted(needle), publicationId: "pub-witness-mutate",
        limit: 20, publishedSource: publishedHashes, accepts: () => true,
    });
    assert.deepEqual(gated.occurrences, exhaustiveAfter.occurrences);
    for (const field of ["status", "inspectionStatus", "inspectedFiles", "matchedOccurrences",
        "cappedByFiles", "cappedByBytes", "cappedByOccurrences", "invalidatedFiles"] as const) {
        assert.equal(gated.coverage[field], exhaustiveAfter.coverage[field], `coverage.${field}`);
    }
    assert.ok(gated.coverage.bytesBudgeted < exhaustiveAfter.coverage.bytesBudgeted,
        "still-witnessed misses stay virtual");
});

test("budget-safe virtual byte accounting: 60+60 over a 100-byte budget still reaches a later 30-byte hit", async t => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "satori-literal-witness-cap60-")));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const agedTime = new Date(Date.now() - 60_000);
    const capturedAtMs = Date.now() + 60_000;
    const nowMs = capturedAtMs + 5_000;
    const contents: Record<string, string> = {
        "src/a.ts": "export const fillerA = 0;\n".padEnd(60, " "),
        "src/b.ts": "export const fillerB = 0;\n".padEnd(60, " "),
        "src/c.ts": "const lateRegistryFast=1;\n".padEnd(30, " "),
    };
    assert.equal(Buffer.byteLength(contents["src/a.ts"]!), 60);
    assert.equal(Buffer.byteLength(contents["src/b.ts"]!), 60);
    assert.equal(Buffer.byteLength(contents["src/c.ts"]!), 30);
    const files: Array<{ path: string; hash: string; language: string }> = [];
    const sourceStats = new Map<string, ReturnType<typeof agedSignature>>();
    for (const [rel, content] of Object.entries(contents)) {
        const abs = path.join(root, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, content, "utf8");
        fs.utimesSync(abs, agedTime, agedTime);
        files.push({ path: rel, hash: hash(content), language: "typescript" });
        sourceStats.set(rel, agedSignature(fs.lstatSync(abs), capturedAtMs));
    }
    const publishedHashes = new Map(files.map(f => [f.path, f.hash]));
    const workspacePolicy = createSessionWorkspacePolicy({
        roots: [root], homeDirectory: path.dirname(root), stateRoot: path.join(root, ".state"),
    });
    const buffer = buildIdentifierPostingsBuffer(files.map(f => ({
        path: f.path, hash: f.hash, tokens: extractWholeFileIdentifierTokens(contents[f.path]!),
    })));
    assert.ok(buffer);
    const parsed = parseIdentifierPostingsBuffer(buffer);
    assert.equal(parsed.status, "ok");
    const resolved = parsed.index.resolveLiteralSubstringCandidates(["RegistryFast"], publishedHashes);
    assert.equal(resolved.allSupported, true);
    assert.deepEqual([...resolved.candidatePaths], ["src/c.ts"]);
    const witnesses = new LiteralUtf8WitnessStore();
    const base = {
        root, workspacePolicy, files, request: quoted("RegistryFast"), publicationId: "pub-witness-cap60",
        limit: 20, publishedSource: publishedHashes, accepts: () => true,
        budget: { files: 100, bytes: 100 },
    };
    await findSearchLiteralOccurrences({ ...base, budget: { files: 100, bytes: 1024 * 1024 }, utf8WitnessSink: witnesses });
    const exhaustive = await findSearchLiteralOccurrences(base);
    const gated = await findSearchLiteralOccurrences({
        ...base,
        candidatePrefilter: {
            indexedPaths: restrictIndexedPathsToUtf8Witnesses(resolved.indexedPaths, publishedHashes, witnesses),
            candidatePaths: resolved.candidatePaths, sourceStats, nowMs, budgetSafeElimination: true,
        },
    });
    assert.deepEqual(gated.occurrences, exhaustive.occurrences);
    assert.deepEqual(gated.occurrences.map(o => o.file), ["src/c.ts"]);
    for (const field of ["status", "inspectionStatus", "inspectedFiles", "matchedOccurrences",
        "cappedByFiles", "cappedByBytes", "cappedByOccurrences", "invalidatedFiles"] as const) {
        assert.equal(gated.coverage[field], exhaustive.coverage[field], `coverage.${field}`);
    }
    assert.equal(exhaustive.coverage.cappedByBytes, true);
    assert.equal(exhaustive.coverage.inspectedFiles, 2, "a inspected, b too-large, c inspected");
    assert.equal(exhaustive.coverage.bytesBudgeted, 90);
    assert.equal(gated.coverage.bytesBudgeted, 30, "only the retained hit is actually read");
});

// --- Real implicit-policy epoch fast-path parity tests ---
// These use a DIRECT real implicit SessionWorkspacePolicy (no spread mock),
// so the epoch fast path in isAuthorizedAtCanonicalPath is exercised. The
// expected coverage numbers mirror the mock-policy revocation/dir-swap tests
// above exactly: the fast path must be observationally identical to the
// per-file authorizePath fallback.

function implicitEpochFixture(
    t: { after(fn: () => void): void },
    prefix: string,
    contents: Record<string, string>,
) {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const home = path.join(base, "home");
    const stateRoot = path.join(home, ".satori");
    const root = path.join(home, "repo", "app");
    fs.mkdirSync(path.join(root, ".git"), { recursive: true });
    fs.mkdirSync(stateRoot, { recursive: true });
    const policyPath = path.join(stateRoot, SATORI_WORKSPACE_POLICY_FILENAME);
    const writePolicy = (mode: "automatic" | "approved_only", approvedRoots: string[]) => {
        fs.writeFileSync(policyPath, JSON.stringify({ version: SATORI_WORKSPACE_POLICY_VERSION, mode, approvedRoots }));
    };
    writePolicy("automatic", []);
    const agedTime = new Date(Date.now() - 60_000);
    const capturedAtMs = Date.now() + 60_000;
    const files: Array<{ path: string; hash: string; language: string }> = [];
    const sourceStats = new Map<string, ReturnType<typeof agedSignature>>();
    for (const [rel, content] of Object.entries(contents)) {
        const abs = path.join(root, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, content, "utf8");
        fs.utimesSync(abs, agedTime, agedTime);
        files.push({ path: rel, hash: hash(content), language: "typescript" });
        sourceStats.set(rel, agedSignature(fs.lstatSync(abs), capturedAtMs));
    }
    const workspacePolicy = createSessionWorkspacePolicy({
        roots: [root], homeDirectory: home, stateRoot, allowImplicitBroadContainerRoot: true,
    });
    return {
        root, files, sourceStats, workspacePolicy, writePolicy,
        publishedHashes: new Map(files.map(f => [f.path, f.hash])),
        nowMs: capturedAtMs + 5_000,
    };
}

test("epoch fast path honors real mid-scan workspace-policy revocation: later misses skip, never count inspected", async t => {
    const fx = implicitEpochFixture(t, "satori-literal-epoch-revoke-", {
        "src/f00.ts": "const xRegistryFast = 0;\n",
        "src/f01.ts": "export const filler1 = 1;\n",
        "src/f02.ts": "export const filler2 = 2;\n",
        "src/f03.ts": "export const filler3 = 3;\n",
        "src/f04.ts": "export const filler4 = 4;\n",
        "src/f05.ts": "export const filler5 = 5;\n",
    });
    const gated = await findSearchLiteralOccurrences({
        root: fx.root, workspacePolicy: fx.workspacePolicy, files: fx.files,
        request: quoted("RegistryFast"), publicationId: "pub-epoch-revoke",
        limit: 20, publishedSource: fx.publishedHashes,
        accepts: (file) => {
            if (file === "src/f00.ts") fx.writePolicy("approved_only", []);
            return true;
        },
        candidatePrefilter: gatedPrefilter(fx.files, ["src/f00.ts"], fx.sourceStats, fx.nowMs),
    });
    // Identical to the mock-policy revocation oracle above: the hit is
    // invalidated by the post-scan stamp recheck, and every proven miss
    // after the flip is skipped via the authorized read path rather than
    // eliminated on a stale epoch.
    assert.deepEqual(gated.occurrences, []);
    assert.equal(gated.coverage.inspectedFiles, 1);
    assert.equal(gated.coverage.skippedFiles, 5);
    assert.equal(gated.coverage.invalidatedFiles, 1);
});

test("epoch fast path honors mid-scan parent-directory symlink swap: swapped children are not eliminated", async t => {
    const fx = implicitEpochFixture(t, "satori-literal-epoch-dirswap-", {
        "src/a-hit.ts": "const xRegistryFast = 1;\n",
        "src/sub/b-miss.ts": "export const fillerB = 2;\n",
        "src/sub/c-miss.ts": "export const fillerC = 3;\n",
    });
    const gated = await findSearchLiteralOccurrences({
        root: fx.root, workspacePolicy: fx.workspacePolicy, files: fx.files,
        request: quoted("RegistryFast"), publicationId: "pub-epoch-dirswap",
        limit: 20, publishedSource: fx.publishedHashes,
        accepts: (file) => {
            if (file === "src/a-hit.ts") {
                fs.renameSync(path.join(fx.root, "src/sub"), path.join(fx.root, "src/sub-moved"));
                fs.symlinkSync(path.join(fx.root, "src/sub-moved"), path.join(fx.root, "src/sub"), "dir");
            }
            return true;
        },
        candidatePrefilter: gatedPrefilter(fx.files, ["src/a-hit.ts"], fx.sourceStats, fx.nowMs),
    });
    assert.deepEqual(gated.occurrences.map(o => o.file), ["src/a-hit.ts"]);
    assert.equal(gated.coverage.inspectedFiles, 1);
    assert.equal(gated.coverage.skippedFiles, 2);
});

test("epoch fast path honors mid-scan grandparent-directory symlink swap: swapped descendants are not eliminated", async t => {
    const fx = implicitEpochFixture(t, "satori-literal-epoch-grandswap-", {
        "src/a-hit.ts": "const xRegistryFast = 1;\n",
        "src/grp/sub/b-miss.ts": "export const fillerB = 2;\n",
        "src/grp/sub/c-miss.ts": "export const fillerC = 3;\n",
    });
    const gated = await findSearchLiteralOccurrences({
        root: fx.root, workspacePolicy: fx.workspacePolicy, files: fx.files,
        request: quoted("RegistryFast"), publicationId: "pub-epoch-grandswap",
        limit: 20, publishedSource: fx.publishedHashes,
        accepts: (file) => {
            if (file === "src/a-hit.ts") {
                fs.renameSync(path.join(fx.root, "src/grp"), path.join(fx.root, "src/grp-moved"));
                fs.symlinkSync(path.join(fx.root, "src/grp-moved"), path.join(fx.root, "src/grp"), "dir");
            }
            return true;
        },
        candidatePrefilter: gatedPrefilter(fx.files, ["src/a-hit.ts"], fx.sourceStats, fx.nowMs),
    });
    assert.deepEqual(gated.occurrences.map(o => o.file), ["src/a-hit.ts"]);
    assert.equal(gated.coverage.inspectedFiles, 1);
    assert.equal(gated.coverage.skippedFiles, 2);
});

test("literal summaries count occurrences before grouping and preserve partial disclosure", async t => {
    const f = fixture(t);
    f.publish("a.ts", diagnostic + "\n" + diagnostic);
    f.publish("b.ts", diagnostic);
    for (const literalOutput of ["count", "files"] as const) {
        const scan = await f.scan({ groupBy: "file", literalOutput, limit: 1 });
        const page = buildLiteralSearchResponse({ literalOutput,
        scan, codebaseRoot: f.root, absolutePath: f.root, query: '"' + diagnostic + '"',
        navigationHelpers, navigationState: { relationshipReady: false },
        scope: "runtime", groupBy: "file", limit: 10, resultMode: "grouped", debugMode: "none",
        freshnessDecision: { mode: "skipped_recent", checkedAt: "2026-11-30", thresholdMs: 100 },
        freshnessSummary: { syncMode: "skipped_recent", lastSyncAt: null, changedFileCount: 0,
            gitDirtyFilesConsidered: true, changedFilesBoostApplied: false, changedFilesBoostSkippedForLargeChangeSet: false },
        warnings: [], includeResultIndex: false, maxResponseBytes: 48 * 1024,
    });
        assert.equal(page.hints?.literalCoverage?.returnedOccurrences, 2);
        assert.equal(page.hints?.literalCoverage?.status, "partial");
        const text = renderSearchResponseText(page);
        assert.equal(text.split("\n")[0], literalOutput === "count" ? "a.ts:2" : "a.ts");
    }
});

test("unindexed policy rejections do not consume literal coverage or scan budgets", async t => {
    const f = fixture(t);
    f.publish("z.ts", diagnostic);
    fs.writeFileSync(path.join(f.root, "a.log"), "ignored".repeat(100));
    fs.writeFileSync(path.join(f.root, "b.png"), "");
    fs.truncateSync(path.join(f.root, "b.png"), 16 * 1024 * 1024);
    fs.writeFileSync(path.join(f.root, "c.py"), diagnostic);
    const budget = { files: 1, bytes: 128 };
    const baseline = await f.scan({ budget });
    const result = await f.scan({ budget, additions: { extensions: [".ts"],
        files: ["a.log", "b.png", "c.py"].map(file => ({ path: file, language: "unknown" })) } });
    assert.deepEqual(result, baseline);
});

test("unindexed policy probe does not open paths rejected by workspace policy", async t => {
    const f = fixture(t);
    f.publish("z.ts", diagnostic);
    const embeddedState = path.join(f.root, ".satori-state");
    fs.mkdirSync(embeddedState, { recursive: true });
    fs.writeFileSync(path.join(embeddedState, "secret.ts"), diagnostic);
    const workspacePolicy = createSessionWorkspacePolicy({
        roots: [f.root], homeDirectory: f.temp, stateRoot: embeddedState,
    });
    const readSpy = t.mock.method(fs, "readSync");
    const result = await f.scan({
        workspacePolicy,
        additions: {
            extensions: [".ts"],
            files: [{ path: ".satori-state/secret.ts", language: "typescript" }],
        },
    });
    assert.equal(readSpy.mock.callCount(), 0);
    assert.deepEqual(result.occurrences.map(o => o.file), ["z.ts"]);
    assert.equal(result.coverage.status, "partial");
});
