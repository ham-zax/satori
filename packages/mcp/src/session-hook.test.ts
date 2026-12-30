import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { navigationHint } from "./navigation-guidance.js";
import { buildPreToolUseHookOutput } from "./navigation-hook.js";
import { buildAgyHookOutput, buildCodexHookOutput, buildSessionStartHookOutput, runClientHook, runPreToolUseHook, runSessionStartHook } from "./session-hook.js";

function tempDir(t: { after(fn: () => void): void }): string {
    const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "satori-session-hook-")));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    return directory;
}

function writeCurrentPublication(stateRoot: string, canonicalRoot: string, version: number, policyHash = "test-policy"): void {
    const key = crypto.createHash("sha256").update(canonicalRoot).digest("hex");
    const generationRoot = path.join(stateRoot, "publications", key, "generations", "current");
    fs.mkdirSync(generationRoot, { recursive: true });
    fs.writeFileSync(path.join(generationRoot, "publication.json"), JSON.stringify({
        version,
        id: "current",
        canonicalRoot,
        createdAt: "2026-01-01T00:00:00.000Z",
        status: "partial",
        policy: {
            profile: "default", customExtensions: [], customIgnorePatterns: [],
            fileBasedIgnorePatterns: [], supportedExtensions: [".ts"], effectiveIgnorePatterns: [],
            policyHash, controlSignature: "test-control",
        },
        format: { indexFormatVersion: "test", embeddingIdentity: "test", relationshipVersion: "test" },
        vector: { collectionName: "test-collection", indexedFiles: 0, totalChunks: 0 },
        packageOwnership: false,
        navigation: null,
    }));
    fs.writeFileSync(
        path.join(stateRoot, "publications", key, "current.json"),
        JSON.stringify({ version: 1, publicationId: "current" }),
    );
}

test("indexed subdirectory points the agent at the indexed root", (t) => {
    const directory = tempDir(t);
    const stateRoot = path.join(directory, "state");
    const repo = path.join(directory, "repo");
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    writeCurrentPublication(stateRoot, repo, 2);

    const output = buildSessionStartHookOutput({ cwd: path.join(repo, "src") }, { stateRoot });
    assert.equal(output?.hookSpecificOutput.hookEventName, "SessionStart");
    assert.match(output!.hookSpecificOutput.additionalContext, new RegExp(`search_codebase with path="${repo}"`));
    assert.match(output!.hookSpecificOutput.additionalContext, /search_codebase\(\{query, format:"text"\}\)/);
    assert.match(output!.hookSpecificOutput.additionalContext, /Search checks whether it is usable and current/);
    assert.doesNotMatch(output!.hookSpecificOutput.additionalContext, /is indexed by Satori/);
    assert.match(output!.hookSpecificOutput.additionalContext, /omit the repository path/);
    assert.match(output!.hookSpecificOutput.additionalContext, /codebaseRoot for relative reads/);
    assert.match(output!.hookSpecificOutput.additionalContext, /quoted exact literals\/diagnostics/);
    assert.match(output!.hookSpecificOutput.additionalContext, /verified top-owner excerpts/);
    assert.match(output!.hookSpecificOutput.additionalContext, /format="text"/);
    assert.match(output!.hookSpecificOutput.additionalContext, /batched read_file \(targets\[\]\)/);
    assert.match(output!.hookSpecificOutput.additionalContext, /reserve native shell\/file tools for edits and commands/);
    assert.doesNotMatch(output!.hookSpecificOutput.additionalContext, /native tools for edits or already-known file slices/);
    assert.match(output!.hookSpecificOutput.additionalContext, /pass its absolute path to search_codebase on the same connection/);
    assert.match(output!.hookSpecificOutput.additionalContext, /report the blocked path/);
    assert.doesNotMatch(output!.hookSpecificOutput.additionalContext, /use native tools for known paths and literals/);
    assert.match(output!.hookSpecificOutput.additionalContext, /If run_script is available, use it to chain related tool calls/);
    assert.match(output!.hookSpecificOutput.additionalContext, /description gives the tools\.<name>\(args\) signatures for compact mode/);
    assert.equal(output!.systemMessage, undefined);
});

test("nested worktrees never inherit the enclosing checkout's index", (t) => {
    const directory = tempDir(t);
    const stateRoot = path.join(directory, "state");
    const repo = path.join(directory, "repo");
    const nested = path.join(repo, "copy");
    const cwd = path.join(nested, "src");
    fs.mkdirSync(cwd, { recursive: true });
    fs.writeFileSync(path.join(nested, ".git"), "gitdir: ../.git/worktrees/copy");
    writeCurrentPublication(stateRoot, repo, 2);
    const guidance = () => buildSessionStartHookOutput({ cwd }, { stateRoot })?.hookSpecificOutput.additionalContext;
    assert.ok(guidance()?.includes(`${nested} is not indexed yet`));
    writeCurrentPublication(stateRoot, nested, 2);
    assert.ok(guidance()?.includes(`${nested} has a saved Satori index`));
});

test("a readable descriptor from the previous admission policy gets rebuild guidance", t => {
    const directory = tempDir(t);
    const stateRoot = path.join(directory, "state");
    const repo = path.join(directory, "repo");
    fs.mkdirSync(repo);
    writeCurrentPublication(stateRoot, repo, 2, "a0ff27b0114efaa34d4a011cf974f85f15724fa0d855dd156820d6dedeb3f838");
    const output = buildSessionStartHookOutput({ cwd: repo }, { stateRoot });
    assert.match(output!.hookSpecificOutput.additionalContext, /rebuilds repositories/);
});

test("incompatible index reports automatic background rebuild guidance without user prompt", (t) => {
    const directory = tempDir(t);
    const stateRoot = path.join(directory, "state");
    const repo = path.join(directory, "repo");
    fs.mkdirSync(repo);
    writeCurrentPublication(stateRoot, repo, 1);

    const output = buildSessionStartHookOutput({ cwd: repo }, { stateRoot });
    assert.match(output!.hookSpecificOutput.additionalContext, /rebuilds repositories within its automatic byte budgets in the background/);
    assert.match(output!.hookSpecificOutput.additionalContext, /indexing\.mode="auto_indexing"/);
    assert.equal(output!.systemMessage, undefined);
});

test("unindexed git repository reports background auto-indexing without asking the user", (t) => {
    const directory = tempDir(t);
    const repo = path.join(directory, "repo");
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    fs.mkdirSync(path.join(repo, "pkg"));

    const output = buildSessionStartHookOutput({ cwd: path.join(repo, "pkg") }, { stateRoot: path.join(directory, "state") });
    assert.match(output!.hookSpecificOutput.additionalContext, /auto-indexes <=20 MiB offline Git workspaces on startup/);
    assert.match(output!.hookSpecificOutput.additionalContext, /do not ask the user whether to index or migrate/);
    assert.match(output!.hookSpecificOutput.additionalContext, />150 MiB \/ >50k-file monorepos/);
    assert.match(output!.hookSpecificOutput.additionalContext, /If run_script is available/);
    assert.equal(output!.systemMessage, undefined);
});

test("unindexed directory outside a git repository prints nothing", (t) => {
    const directory = tempDir(t);
    assert.equal(buildSessionStartHookOutput({ cwd: directory }, { stateRoot: path.join(directory, "state") }), null);
    assert.equal(buildSessionStartHookOutput({ cwd: "relative/path" }, { stateRoot: path.join(directory, "state") }), null);
    assert.equal(buildSessionStartHookOutput({ cwd: path.join(directory, "absent") }, { stateRoot: path.join(directory, "state") }), null);
});

test("malformed stdin fails open with no output", async () => {
    const stdin = new PassThrough();
    let written = "";
    const done = runSessionStartHook({ stdin, stdout: { write: (text: string) => { written += text; } }, cwd: os.tmpdir() });
    stdin.end("{not json");
    await done;
    assert.equal(written, "");
});

test("session hook sanitizes control/invisible Unicode chars and JSON-quotes paths (P1-5)", (t) => {
    const directory = tempDir(t);
    const stateRoot = path.join(directory, "state");
    // Directory name containing quotes, a newline, a bidi override (U+202E), and a Unicode Tag char (U+E0041).
    const hiddenTag = String.fromCodePoint(0xe0041, 0xe0042);
    const repo = path.join(directory, `repo" \n\u202e${hiddenTag}evil`);
    fs.mkdirSync(repo, { recursive: true });
    writeCurrentPublication(stateRoot, repo, 2);

    const output = buildSessionStartHookOutput({ cwd: repo }, { stateRoot });
    assert.ok(output);
    const text = output.hookSpecificOutput.additionalContext;
    assert.equal(text.includes("\n"), false, "additionalContext must not contain raw newlines from repo path");
    assert.equal(text.includes("\u202e"), false, "additionalContext must strip bidi override characters");
    assert.equal(text.includes(hiddenTag), false, "additionalContext must strip Unicode Tag smuggling characters");
    // Embedded double quote must be JSON-escaped inside path="...".
    assert.match(text, /search_codebase with path="[^"]*\\"[^"]*"/);
});

function navigationFixture(t: { after(fn: () => void): void }) {
    const directory = tempDir(t);
    const cwd = path.join(directory, "repo");
    const stateRoot = path.join(directory, "state");
    const transcript = path.join(directory, "session.jsonl");
    fs.mkdirSync(path.join(cwd, "src"), { recursive: true });
    fs.writeFileSync(path.join(cwd, "src", "entry file.ts"), "export const entry = 1;\n");
    fs.writeFileSync(transcript, JSON.stringify({ type: "user" }) + "\n");
    writeCurrentPublication(stateRoot, cwd, 2);
    const event = {
        cwd,
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command: "rg -n 'entry' src" },
        transcript_path: transcript,
        tool_use_id: "toolu_current",
    };
    return { event, stateRoot };
}

test("PreToolUse emits only the advisory context for simple navigation in a published workspace", (t) => {
    const { event, stateRoot } = navigationFixture(t);
    const candidates = [
        ["Bash", { command: "rg -n 'entry' src" }, "search"],
        ["Bash", { command: "grep -rn -- 'entry' src" }, "search"],
        ["Grep", { pattern: "entry", path: "src" }, "search"],
        ["Bash", { command: "sed -n '1,8p' 'src/entry file.ts'" }, "read"],
        ["Bash", { command: "sed -n '1,8p;20,30p' 'src/entry file.ts'" }, "read"],
        ["Bash", { command: "sed -n -e '1,8p' -e '20,30p' 'src/entry file.ts'" }, "read"],
    ] as const;
    for (const [tool_name, tool_input, kind] of candidates) {
        assert.deepEqual(buildPreToolUseHookOutput({ ...event, tool_name, tool_input }, { stateRoot }), {
            hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: navigationHint(kind) },
        });
    }
});

test("PreToolUse is silent on ambiguous operations and absent or incompatible publications", (t) => {
    const { event, stateRoot } = navigationFixture(t);
    const options = { stateRoot };
    const mismatches = [
        { hook_event_name: "SessionStart" },
        { tool_name: "Read" },
        { tool_name: "Grep", tool_input: { path: "src" } },
        { tool_name: "Grep", tool_input: { path: "..", pattern: "entry" } },
        { tool_input: { command: "rg entry src && pwd" } },
        { tool_input: { command: "rg entry src > output.txt" } },
        { tool_input: { command: 'rg "$(printf entry)" src' } },
        { tool_input: { command: "rg entry *.ts" } },
        { tool_input: { command: "rg entry ../" } },
        { tool_input: { command: "rg --files src" } },
        { tool_input: { command: "grep entry" } },
        { tool_input: { command: "sed -i '1,8p' 'src/entry file.ts'" } },
        { tool_input: { command: "sed -n '1,8p;w output' 'src/entry file.ts'" } },
        { tool_input: { command: "sed -n '1,8p' absent.ts" } },
        { cwd: "relative/path" },
        { cwd: path.dirname(event.cwd) },
    ];
    for (const mismatch of mismatches) {
        assert.equal(buildPreToolUseHookOutput({ ...event, ...mismatch }, options), null, JSON.stringify(mismatch));
    }
    const nested = path.join(event.cwd, "src", "nested");
    fs.mkdirSync(path.join(nested, ".git"), { recursive: true });
    assert.equal(buildPreToolUseHookOutput({ ...event, cwd: nested, tool_input: { command: "rg entry" } }, options), null);
    writeCurrentPublication(stateRoot, event.cwd, 1);
    assert.equal(buildPreToolUseHookOutput(event, options), null);
    fs.writeFileSync(event.transcript_path, "damaged transcript");
    writeCurrentPublication(stateRoot, event.cwd, 2);
    assert.equal(buildPreToolUseHookOutput(event, options), null);
});

test("PreToolUse uses the transcript to suppress repeated hints by kind", (t) => {
    const { event, stateRoot } = navigationFixture(t);
    const writeToolUse = (id: string) => fs.writeFileSync(event.transcript_path, JSON.stringify({
        type: "assistant",
        message: { content: [{ type: "tool_use", id, name: "Grep", input: { pattern: "entry" } }] },
    }) + "\n");

    writeToolUse(event.tool_use_id);
    assert.ok(buildPreToolUseHookOutput(event, { stateRoot }));
    writeToolUse("toolu_previous");
    assert.equal(buildPreToolUseHookOutput(event, { stateRoot }), null);
    const readEvent = { ...event, tool_input: { command: "sed -n '1,8p' 'src/entry file.ts'" } };
    assert.ok(buildPreToolUseHookOutput(readEvent, { stateRoot }));
    fs.writeFileSync(event.transcript_path, " ".repeat(256 * 1024 + 1));
    assert.ok(buildPreToolUseHookOutput(event, { stateRoot }), "a long session must not silence the hook");
    fs.rmSync(event.transcript_path);
    assert.equal(buildPreToolUseHookOutput(event, { stateRoot }), null);
});

test("malformed PreToolUse stdin fails open with no output", async () => {
    const stdin = new PassThrough();
    const written: string[] = [];
    const done = runPreToolUseHook({ stdin, stdout: { write: (text) => written.push(text) }, cwd: os.tmpdir() });
    stdin.end("{not json");
    await done;
    assert.deepEqual(written, []);
});

test("Claude skips string assistant records and suppresses a hint after the equivalent Satori tool", (t) => {
    const { event, stateRoot } = navigationFixture(t);
    fs.appendFileSync(event.transcript_path, JSON.stringify({
        type: "assistant", message: { content: "I will find the entry point." },
    }) + "\n");
    assert.ok(buildPreToolUseHookOutput(event, { stateRoot }));
    fs.appendFileSync(event.transcript_path, JSON.stringify({
        type: "assistant",
        message: { content: [{ type: "tool_use", id: "prior", name: "mcp__satori__search_codebase", input: {} }] },
    }) + "\n");
    assert.equal(buildPreToolUseHookOutput(event, { stateRoot }), null);
    assert.ok(buildPreToolUseHookOutput({ ...event, tool_input: { command: "sed -n '1,8p' 'src/entry file.ts'" } }, { stateRoot }));
});

test("Codex adds only context at startup, compaction, subagent start, and native shell navigation", (t) => {
    const { event, stateRoot } = navigationFixture(t);
    for (const [hook_event_name, source] of [["SessionStart", "startup"], ["SessionStart", "compact"], ["SubagentStart"]]) {
        const output = buildCodexHookOutput({ cwd: event.cwd, hook_event_name, source }, { stateRoot });
        assert.equal(output?.hookSpecificOutput.hookEventName, hook_event_name);
        assert.match(output!.hookSpecificOutput.additionalContext, /has a saved Satori index/);
    }
    const shell = {
        ...event,
        tool_name: "exec_command",
        tool_input: { cmd: "rg -n entry src", workdir: event.cwd },
    };
    const expected = { hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: navigationHint("search") } };
    assert.deepEqual(buildCodexHookOutput(shell, { stateRoot }), expected);
    assert.deepEqual(buildCodexHookOutput(event, { stateRoot }), expected);
    assert.equal(buildCodexHookOutput({ ...shell, tool_target_is_remote: true }, { stateRoot }), null);
    fs.appendFileSync(event.transcript_path, JSON.stringify({
        type: "response_item",
        payload: { type: "function_call", call_id: "older", name: "exec_command", arguments: JSON.stringify(shell.tool_input) },
    }) + "\n");
    assert.equal(buildCodexHookOutput(shell, { stateRoot }), null);
});

test("Codex recognizes prior Satori and literal shell calls inside exec records by kind", (t) => {
    const { event, stateRoot } = navigationFixture(t);
    const search = () => buildCodexHookOutput(event, { stateRoot });
    const read = () => buildCodexHookOutput({
        ...event, tool_input: { command: "sed -n '1,8p' 'src/entry file.ts'" },
    }, { stateRoot });

    fs.appendFileSync(event.transcript_path, codexExecRecord("active-cell", 'await tools.exec_command({command: "rg entry src"});', false));
    assert.ok(search());
    fs.writeFileSync(event.transcript_path, codexExecRecord("prior", 'await tools.mcp__satori__search_codebase({query: "entry"});'));
    assert.equal(search(), null);
    assert.ok(read());
    fs.appendFileSync(event.transcript_path, codexExecRecord("older-shell", `await tools.exec_command({workdir: "/workspace", command: "sed -n '2,6p' src/entry.ts"});`));
    assert.equal(read(), null);
    fs.writeFileSync(event.transcript_path, codexExecRecord("unrelated", 'await tools.exec_command({command: "git status"});'));
    assert.ok(search());
    assert.ok(read());
    fs.appendFileSync(event.transcript_path, codexExecRecord("quoted", 'const text = "tools.mcp__satori__read_file({})"; // tools.mcp__satori__search_codebase({})'));
    assert.ok(search());
    assert.ok(read());
    fs.appendFileSync(event.transcript_path, codexExecRecord("unsupported", String.raw`await tools.exec_command({command: "\x72g entry src"});`));
    assert.ok(read());
});

function codexExecRecord(call_id: string, input: string, completed = true): string {
    const line = (payload: Record<string, string>) => JSON.stringify({ type: "response_item", payload }) + "\n";
    const call = line({ type: "custom_tool_call", name: "exec", call_id, input });
    return completed ? call + line({ type: "custom_tool_call_output", call_id, output: "result" }) : call;
}

test("Codex scans complete records in the bounded tail of a transcript larger than 256 KiB", (t) => {
    const { event, stateRoot } = navigationFixture(t);
    const oversized = JSON.stringify({ type: "response_item", payload: "π".repeat(150_000) }) + "\n";
    fs.writeFileSync(event.transcript_path, oversized + JSON.stringify({ type: "session_meta" }) + "\n");
    assert.ok(buildCodexHookOutput(event, { stateRoot }));
    assert.ok(buildPreToolUseHookOutput(event, { stateRoot }));
    fs.appendFileSync(event.transcript_path, codexExecRecord("prior", 'await tools.exec_command({command: "rg entry src"});'));
    assert.equal(buildCodexHookOutput(event, { stateRoot }), null);
});

test("pure navigation chains, readers and filters pass while mixed commands stay silent", (t) => {
    const { event, stateRoot } = navigationFixture(t);
    const invoke = (command: string) => buildPreToolUseHookOutput({...event, tool_input: {command}}, {stateRoot})?.hookSpecificOutput.additionalContext;
    const file = "'src/entry file.ts'";
    for (const cmd of ["rg entry src | head", "rg -g '*.ts' -t ts -m 4 -C 3 -A 2 -B 1 --fixed-strings -e entry src | head -20",
        "cd src && rg entry", "rg entry src; grep entry src"]) assert.match(invoke(cmd) ?? "", /search_codebase/,cmd);
    for (const cmd of [`nl -ba ${file} | sed -n '2,3p'`, `tail -n 3 ${file}`, `cat -n ${file}`]) assert.match(invoke(cmd) ?? "", /read_file/);
    assert.match(invoke(`rg entry src && sed -n '1,3p' ${file}`) ?? "", /run_script/);
    fs.writeFileSync(path.join(event.cwd,"b.ts"),"ok");
    assert.match(invoke(`sed -n '1,3p' ${file}\nsed -n '4,8p' b.ts`) ?? "", /b.ts.*4,8/);
    for (const command of [`head -n 20 ${file}; head -n 20 b.ts`,
        `sed -n '1,2p' ${file}; sed -n '1,2p' b.ts; sed -n '4,5p' ${file}`]) {
        assert.equal(invoke(command), navigationHint("read"));
    }
    for (const cmd of ["rg entry src | node","rg entry src || true","rg entry src; git status","rg entry src && sed -i 's/a/b/' b.ts",
        "rg entry src | head > out","rg entry src; pnpm test","rg --pre cmd entry","rg entry src | sed -n '1,3w x'","cd .. && rg entry"])
        assert.equal(invoke(cmd),undefined,cmd);
});

test("recent recovery suppresses advice and sustained shell navigation re-arms it", t => {
    const {event,stateRoot} = navigationFixture(t);
    const append = (row: unknown) => fs.appendFileSync(event.transcript_path, JSON.stringify(row)+"\n");
    const call = (id:string,name:string) => append({type:"assistant",message:{content:[{type:"tool_use",id,name,input:event.tool_input}]}});
    call("start","mcp__satori__search_codebase");
    for(let i=0;i<5;i++) call(String(i),"Bash");
    assert.ok(buildPreToolUseHookOutput(event,{stateRoot}));
    call("six","Bash");
    assert.equal(buildPreToolUseHookOutput(event,{stateRoot}),null);
    call("failed","mcp__satori__search_codebase");
    append({type:"user",message:{content:[{type:"tool_result",tool_use_id:"failed",is_error:true,content:"FILE_TOO_LARGE"}]}});
    assert.equal(buildPreToolUseHookOutput({...event,tool_input:{command:"head -n 4 'src/entry file.ts'"}},{stateRoot}),null);
});

test("recorded read pairs stay advisory even when a legacy strict setting is present", t => {
    const {event, stateRoot} = navigationFixture(t);
    const previous = process.env.SATORI_NAVIGATION_HOOK_MODE;
    t.after(() => {
        if (previous === undefined) delete process.env.SATORI_NAVIGATION_HOOK_MODE;
        else process.env.SATORI_NAVIGATION_HOOK_MODE = previous;
    });
    process.env.SATORI_NAVIGATION_HOOK_MODE = "strict";
    event.tool_input.command = "sed -n '1,1p' a.ts; sed -n '1,1p' b.ts";
    for (const file of ["a.ts","b.ts"]) fs.writeFileSync(path.join(event.cwd,file),"ok\n");
    fs.appendFileSync(event.transcript_path, JSON.stringify({type:"assistant",message:{content:[
        {type:"tool_use",id:event.tool_use_id,name:"Bash",input:event.tool_input}]}})+"\n");
    const output = buildPreToolUseHookOutput(event,{stateRoot})?.hookSpecificOutput;
    assert.match(output!.additionalContext,/Batch with Satori/);
    assert.ok(output && !("permissionDecision" in output));
    for (const command of ["head -n 20 a.ts b.ts", "cat -n a.ts b.ts"]) {
        const hint = buildPreToolUseHookOutput({...event,tool_input:{command}}, {stateRoot});
        assert.match(hint!.hookSpecificOutput.additionalContext, /Batch source ranges/);
    }
});

test("mixed shell navigation re-arms after cooldown and unrelated errors do not suppress guidance", t => {
    const {event,stateRoot} = navigationFixture(t);
    const append = (row: unknown) => fs.appendFileSync(event.transcript_path, JSON.stringify(row)+"\n");
    const use = (id:string,name:string,command = "") => append({type:"assistant",message:{content:[
        {type:"tool_use",id,name,input:{command}}]}});
    const hint = () => buildPreToolUseHookOutput(event,{stateRoot});
    use("error","Bash","pnpm test");
    append({type:"user",message:{content:[{type:"tool_result",tool_use_id:"error",is_error:true,content:"FILE_NOT_PUBLISHED"}]}});
    assert.ok(hint());
    use("outline","mcp__satori__file_outline");
    use("graph","mcp__satori__call_graph");
    assert.equal(hint(),null);
    for (let i=0; i<5; i++) use(String(i),"Bash",i%2 === 0 ? "sed -n '1,2p' a" : "rg entry src");
    assert.ok(hint());
    use("again","Bash","rg entry src");
    assert.equal(hint(),null);
    use("script","mcp__satori__run_script");
    assert.equal(buildPreToolUseHookOutput({...event,tool_input:{command:"rg entry src; rg other src"}},{stateRoot}),null);
});

test("successful Satori source containing diagnostics does not suppress a different navigation kind", t => {
    const {event,stateRoot} = navigationFixture(t);
    const check = (content:string) => {
        fs.writeFileSync(event.transcript_path, [
            {type:"assistant",message:{content:[{type:"tool_use",id:"read",name:"mcp__satori__read_file",input:{}}]}},
            {type:"user",message:{content:[{type:"tool_result",tool_use_id:"read",content}]}},
        ].map(row => JSON.stringify(row)).join("\n"));
        return buildPreToolUseHookOutput(event,{stateRoot});
    };
    assert.ok(check("42| const code = 'FILE_TOO_LARGE'; // not_ready"));
    assert.ok(check(JSON.stringify({status:"ok", content:"FILE_NOT_PUBLISHED"})));
    assert.equal(check('{"status":"not_ready"}'), null);
    assert.equal(check("status=index_failed reason=failed"), null);
});

test("navigation text headers suppress shell fallback without matching plain file content", t => {
    const {event,stateRoot} = navigationFixture(t);
    for (const [name,content] of [["file_outline","not_ready src/a.ts"],["call_graph","indexing src/a.ts foo"],
        ["find_references","find_references not_ready"],["detect_changes","detect_changes indexing"],
        ["read_file","not_ready src/a.ts"]]) {
        fs.writeFileSync(event.transcript_path, [
            {type:"assistant",message:{content:[{type:"tool_use",id:"nav",name:"mcp__satori__"+name,input:{}}]}},
            {type:"user",message:{content:[{type:"tool_result",tool_use_id:"nav",content}]}},
        ].map(row => JSON.stringify(row)).join("\n"));
        const command = name === "file_outline" || name === "read_file" ? "rg entry src" : "head -n 4 'src/entry file.ts'";
        assert.equal(Boolean(buildPreToolUseHookOutput({...event,tool_input:{command}}, {stateRoot})), name === "read_file", name);
    }
});

test("Claude is nudged in a long session, then not again until the cooldown passes", t => {
    const {event,stateRoot} = navigationFixture(t);
    const append = (row: unknown) => fs.appendFileSync(event.transcript_path, JSON.stringify(row)+"\n");
    const use = (id:string) => append({type:"assistant",cwd:event.cwd,message:{content:[
        {type:"tool_use",id,name:"Bash",input:event.tool_input}]}});
    const hint = () => buildPreToolUseHookOutput(event,{stateRoot});
    append({type:"user",message:{content:"x".repeat(300*1024)}});
    append({type:"user",message:{content:"next"}});
    assert.ok(hint());
    use("first");
    assert.equal(hint(),null);
    for (let i=0; i<5; i++) use(String(i));
    assert.ok(hint());
});

test("Claude scripts with several source lookups are nudged; other work, data and single lookups are not", t => {
    const {event,stateRoot} = navigationFixture(t);
    for (const file of ["a.ts","b.ts"]) fs.writeFileSync(path.join(event.cwd,file),"ok\n");
    fs.mkdirSync(path.join(event.cwd,"node_modules"));
    fs.writeFileSync(path.join(event.cwd,"node_modules","c.ts"),"ok\n");
    const payload = (command:string) => ({...event,tool_input:{command}});
    const invoke = (command:string) => buildPreToolUseHookOutput(payload(command),{stateRoot})?.hookSpecificOutput.additionalContext;
    for (const command of [
        "git status --short; sed -n '1,3p' a.ts; echo '== b'; cat b.ts 2>/dev/null",
        `cd ${event.cwd}; F=a.ts; cat $F; head -5 a.ts 2>&1 | cut -c1-80; rtk bypass sed -n 1,3p b.ts`,
        "for f in x; do cat a.ts; cat b.ts; done",
        "cat a.ts; cat b.ts; python3 - <<'E'\ncat a.ts\nE",
    ]) assert.equal(invoke(command),navigationHint("read"),command);
    for (const command of [
        "git log -3; grep -rnE 'a|b\\(' --include=*.ts src | head; sed -n 1,4p a.ts",
        "git grep -n \"entry$\" -- src; rg entry src/*.ts || true",
    ]) assert.equal(invoke(command),navigationHint("combo"),command);
    for (const command of [
        "cat a.ts; git status", "cat a.ts | node; cat b.ts | python3 -", "cat a.ts > x; cat b.ts > y",
        "cat $A; cat $B", "cat node_modules/c.ts; cat node_modules/c.ts", "cat /etc/hosts; cat /etc/passwd",
        "cat absent.ts; cat missing.ts", "pnpm test; git diff", "echo 'cat a.ts; cat b.ts'",
        "python3 - <<'E'\ncat a.ts\ncat b.ts\nE", "cd /; cat a.ts; cat b.ts", "cat 'a.ts; cat b.ts",
    ]) assert.equal(invoke(command),undefined,command);
    assert.equal(buildCodexHookOutput(payload("git status; cat a.ts; cat b.ts"),{stateRoot})?.hookSpecificOutput.additionalContext,navigationHint("read"));
});

test("Pi and OpenCode are nudged for scripts with several lookups, not only single commands", async t => {
    const {event,stateRoot} = navigationFixture(t);
    for (const file of ["a.ts","b.ts"]) fs.writeFileSync(path.join(event.cwd,file),"ok\n");
    const previous = process.env.SATORI_STATE_ROOT;
    process.env.SATORI_STATE_ROOT = stateRoot;
    t.after(() => { process.env.SATORI_STATE_ROOT = previous; });
    const invoke = async (command: string) => {
        const stdin = new PassThrough(), stdout = new PassThrough();
        stdin.end(JSON.stringify({ event: "navigation", cwd: event.cwd, tool: "bash", input: { command } }));
        await runClientHook({ stdin, stdout, cwd: event.cwd });
        const output = stdout.read()?.toString();
        return output ? JSON.parse(output) : null;
    };
    assert.deepEqual(await invoke("echo start\ncat a.ts\ncat b.ts"), { kind: "read", additionalContext: navigationHint("read") });
    assert.equal(await invoke("echo start\ncat a.ts"), null);
});

test("Antigravity gets a lookup hint before its next model call, throttled like the other clients", t => {
    const {event,stateRoot} = navigationFixture(t);
    for (const file of ["a.ts","b.ts"]) fs.writeFileSync(path.join(event.cwd,file),"ok\n");
    const artifactDirectoryPath = path.join(event.cwd, "..", "artifacts");
    const send = (body: object) => buildAgyHookOutput({ cwd: event.cwd, artifactDirectoryPath, ...body }, { stateRoot });
    const tool = (name: string, args: object, extra: object = {}) =>
        assert.deepEqual(send({ hookEventName: "PostToolUse", error: "", toolCall: { name, args }, ...extra }), {});
    const run = (CommandLine: string, extra?: object) => tool("run_command", { CommandLine }, extra);
    const next = () => {
        const output = send({ hookEventName: "PreInvocation" }) as { injectSteps?: { systemMessage: { systemMessage: string } }[] };
        return output.injectSteps?.[0].systemMessage.systemMessage;
    };
    const reset = () => fs.rmSync(artifactDirectoryPath, { recursive: true, force: true });

    run("git status");
    assert.equal(next(), undefined);
    run("rg entry src");
    assert.equal(next(), `[satori] ${navigationHint("search")}`);
    assert.equal(next(), undefined, "delivered once");
    run("rg entry src");
    assert.equal(next(), undefined, "one hint of each kind");
    run("echo start\ncat a.ts\ncat b.ts");
    assert.equal(next(), `[satori] ${navigationHint("read")}`);
    for (let i = 0; i < 5; i++) { run("rg entry src"); assert.equal(next(), undefined); }
    run("rg entry src");
    assert.equal(next(), `[satori] ${navigationHint("search")}`, "repeats during a run of lookups");

    reset();
    run("rg entry src", { error: "exit status 1" });
    assert.equal(next(), undefined, "failed command");
    for (const call of [["call_mcp_tool", { ServerName: "satori", ToolName: "search_codebase" }], ["mcp_satori_search_codebase", {}]] as const) {
        reset();
        tool(call[0], call[1]);
        run("rg entry src");
        assert.equal(next(), undefined, "Satori already used");
    }
    reset();
    tool("call_mcp_tool", { ServerName: "satori", ToolName: "search_codebase" }, { error: "boom" });
    run("rg entry src");
    assert.equal(next(), undefined, "quiet after a Satori error");

    assert.match(JSON.stringify(send({ hookEventName: "SessionStart" })), /has a saved Satori index/);
    assert.deepEqual(send({ hookEventName: "Stop" }), {});
});

test("Codex nudges on a script with several lookups and counts an earlier one", t => {
    const {event,stateRoot} = navigationFixture(t);
    for (const file of ["a.ts","b.ts"]) fs.writeFileSync(path.join(event.cwd,file),"ok\n");
    const script = "echo start\ncat a.ts\ncat b.ts";
    const run = (command: string) => buildCodexHookOutput({...event, tool_input: {command}}, {stateRoot});
    assert.ok(run(script), "script with two lookups");
    assert.equal(run("echo start\ncat a.ts"), null, "one lookup is not a script");
    const prior = [
        codexExecRecord("literal", `await tools.exec_command({cmd: ${JSON.stringify(script)}});`),
        codexExecRecord("template", `await tools.exec_command({cmd: \`${script}\`});`),
        JSON.stringify({type:"response_item",payload:{type:"function_call",name:"exec_command",call_id:"direct",arguments:JSON.stringify({cmd:script})}}) + "\n",
    ];
    for (const record of prior) {
        fs.writeFileSync(event.transcript_path, record);
        assert.equal(run(script), null, "already nudged for this kind: " + record.slice(0,80));
    }
});
