import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createSessionWorkspacePolicy } from "./session-workspace-policy.js";
import { parseSearchOperators } from "./search-query-planning.js";
import { resolveLiteralRequest, findSearchLiteralOccurrences, type LiteralRequest } from "./search-literal-occurrences.js";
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
            publicationId: "pinned-publication", limit: 20, groupByFile: false,
            isPublishedSource: () => true, accepts: () => true,
            ...overrides,
        });
    return {temp, root, files, publish, scan};
}

test("explicit quoted and high-signal diagnostic requests preserve the original bytes", () => {
    assert.deepEqual(request(diagnostic), {kind: "diagnostic", phrases: [diagnostic], phrasesTruncated: false, operatorQuery: ""});
    for (const quote of ['"', "'", String.fromCharCode(96)]) {
        assert.deepEqual(request(quote + "  a\t  b\r\nc  " + quote)?.phrases, ["  a\t  b\r\nc  "]);
    }
    const scoped = request('path:"src folder" "' + diagnostic + '"')!;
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
    const unavailable = await f.scan({isPublishedSource: file => file.path!=="z.ts"});
    assert.deepEqual(unavailable.occurrences.map(hit=>hit.file),["a.ts"]);
    assert.equal(unavailable.coverage.inspectedFiles,1);
    assert.equal(unavailable.coverage.status,"partial");
    await assert.rejects(f.scan({signal:AbortSignal.abort()}),{name:"AbortError"});
});

test("a returned file changed during later scan is removed, with honest coverage", async t => {
    const f = fixture(t);
    f.publish("a.ts",diagnostic);
    f.publish("b.ts",diagnostic);
    const result = await f.scan({isPublishedSource: file => {
        if (file.path==="b.ts") fs.writeFileSync(path.join(f.root,"a.ts"),"changed");
        return true;
    }});
    assert.deepEqual(result.occurrences.map(hit=>hit.file),["b.ts"]);
    assert.equal(result.coverage.invalidatedFiles,1);
    assert.equal(result.coverage.status,"partial");
});

test("file grouping and response trimming preserve exact occurrence evidence and honest omissions", async t => {
    const f = fixture(t);
    f.publish("a.ts",diagnostic+"\n"+diagnostic);
    f.publish("b.ts",diagnostic);
    const scan = await f.scan({groupByFile:true});
    assert.equal(scan.occurrences.length,2);
    assert.equal(scan.coverage.matchedOccurrences,3);
    assert.equal(scan.coverage.omittedOccurrences,1);
    const common = {
        scan, codebaseRoot:f.root, absolutePath:f.root, query:diagnostic,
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
