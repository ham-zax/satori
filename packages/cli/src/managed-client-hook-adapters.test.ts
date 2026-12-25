import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { buildOpenCodeHookPlugin, buildPiHookExtension } from "./managed-client-hook-adapters.js";

function fixture(t: TestContext, build: typeof buildOpenCodeHookPlugin) {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "satori hook adapter-"));
    t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
    const shim = path.join(cwd, "shim.mjs");
    const log = path.join(cwd, "calls.jsonl");
    const source = path.join(cwd, "adapter.mjs");
    fs.writeFileSync(shim, `
        import fs from "node:fs";
        const payload = JSON.parse(fs.readFileSync(0, "utf8"));
        const mode = process.argv[2];
        fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ mode, ...payload }) + "\\n");
        if (payload.event === "session") {
            console.log(JSON.stringify({ additionalContext: "session guide" }));
        } else if (payload.event === "navigation") {
            const command = payload.input.command ?? "";
            const kind = payload.tool === "grep" ? "search" : command.includes(";") ? "combo" : command.startsWith("rg ") ? "search" : "read";
            console.log(JSON.stringify({ kind, additionalContext: kind + " hint" }));
        }
    `);
    fs.writeFileSync(source, build(shim, process.execPath));
    return {
        cwd,
        load: async () => (await import(pathToFileURL(source).href)).default,
        calls: () => fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [],
    };
}

test("OpenCode keeps the system prompt stable and appends each hint to a successful tool result once", async (t) => {
    const { cwd, load, calls } = fixture(t, buildOpenCodeHookPlugin);
    const plugin = await load();
    const handlers = new Map<string, (event: Record<string, unknown>) => unknown>();
    const register = (name: string, handler: (event: Record<string, unknown>) => unknown) => handlers.set(name, handler);
    await plugin.setup({ location: { directory: cwd }, session: { hook: register }, tool: { hook: register } });
    assert.equal(plugin.id, "satori.navigation");
    const grep = { sessionID: "one", tool: "grep", input: { pattern: "symbol" } };
    const bash = { sessionID: "one", tool: "bash", input: Object.freeze({ command: "sed -n '1,5p' src.ts" }) };
    const text = (value: string) => ({ type: "text", text: value });
    const content = Object.freeze([text("tool output")]);
    const output = Object.freeze({ matches: [] });
    const result = Object.freeze({ content, output });
    const execute = async (tool: Record<string, unknown>, overrides: Record<string, unknown> = {}) => {
        const event = { status: "completed", result, ...tool, ...overrides };
        await handlers.get("execute.after")?.(event);
        return event.result;
    };
    const context = async (sessionID: string) => {
        const event = { sessionID, system: [text("original")] };
        await handlers.get("context")!(event);
        return event.system;
    };
    assert.deepEqual(await context("one"), [text("original"), text("session guide")]);
    assert.equal(await execute({ ...bash, tool: "read" }), result);
    assert.equal(await execute({ ...bash, input: { command: "git status" } }), result);
    assert.equal(await execute({ ...grep, tool: "satori_search_codebase" }), result);
    assert.equal(await execute(grep), result);
    assert.equal(await execute({ ...bash, input: { command: "rg symbol" } }), result);
    assert.equal(await execute(bash, { status: "error" }), result);
    const structuredOnly = Object.freeze({ output });
    assert.equal(await execute(bash, { result: structuredOnly }), structuredOnly);
    assert.equal(calls().length, 3);
    assert.deepEqual(await execute(bash), { content: [...content, text("read hint")], output });
    assert.equal(await execute(bash), result);
    assert.deepEqual(await context("one"), [text("original"), text("session guide")]);
    assert.deepEqual(await execute({ ...grep, sessionID: "two" }), { content: [...content, text("search hint")], output });
    assert.deepEqual(await context("two"), [text("original"), text("session guide")]);

    const compaction = { sessionID: "one", system: [text("compact")] };
    await handlers.get("compaction")!(compaction);
    assert.deepEqual(compaction.system, [text("compact"), text("session guide")]);
    assert.deepEqual(await context("one"), [text("original"), text("session guide")]);
    assert.deepEqual(calls().map(({ mode, event, tool }) => [mode, event, tool]), [
        ["opencode", "session", undefined], ["opencode", "navigation", "grep"],
        ["opencode", "navigation", "bash"], ["opencode", "navigation", "bash"], ["opencode", "navigation", "bash"],
        ["opencode", "navigation", "grep"], ["opencode", "session", undefined],
    ]);

    const classic = await plugin.server({ directory: cwd });
    const input = { sessionID: "classic", tool: "grep", args: Object.freeze({ pattern: "symbol" }) };
    const classicOutput = { title: "original", output: "tool output", metadata: Object.freeze({}) };
    await classic["tool.execute.after"](input, classicOutput);
    assert.deepEqual(classicOutput, { title: "original", output: "tool output\n\nsearch hint", metadata: {} });
    const prompt = { system: ["original"] };
    await classic["experimental.chat.system.transform"](input, prompt);
    assert.deepEqual(prompt.system, ["original", "session guide"]);
    const compactOutput = { context: ["compact"] };
    await classic["experimental.session.compacting"](input, compactOutput);
    assert.deepEqual(compactOutput.context, ["compact", "session guide"]);
});

test("Pi delivers its session guide and preserves tool results while suppressing repeats", async (t) => {
    const { cwd, load, calls } = fixture(t, buildPiHookExtension);
    const extension = await load();
    const handlers = new Map<string, (event: Record<string, unknown>, ctx: { cwd: string }) => unknown>();
    extension({ on: (name: string, handler: (event: Record<string, unknown>, ctx: { cwd: string }) => unknown) => handlers.set(name, handler) });
    const run = (name: string, event: Record<string, unknown> = {}) => handlers.get(name)!(event, { cwd });
    assert.equal(await run("session_start"), undefined);
    assert.deepEqual(await run("before_agent_start", { systemPrompt: "original" }), { systemPrompt: "original\n\nsession guide" });
    assert.equal(await run("before_agent_start", { systemPrompt: "original\n\nsession guide" }), undefined);

    const content = Object.freeze([{ type: "text", text: "result" }]);
    const structuredContent = Object.freeze({ entries: [] });
    const tool = { toolName: "grep", input: Object.freeze({ pattern: "symbol" }), content, structuredContent };
    assert.equal(await run("tool_result", { ...tool, toolName: "read" }), undefined);
    assert.equal(await run("tool_result", { ...tool, toolName: "mcp__satori__read_file" }), undefined);
    assert.equal(await run("tool_result", { ...tool, isError: true }), undefined);
    assert.equal(calls().length, 1);
    assert.equal(await run("tool_result", { ...tool, toolName: "bash", input: { command: "git status" } }), undefined);
    assert.equal(await run("tool_result", { ...tool, toolName: "bash", input: { command: "sed -n '1,5p' src.ts" } }), undefined);
    assert.deepEqual(await run("tool_result", tool), {
        content: [...content, { type: "text", text: "search hint" }],
        structuredContent,
    });
    assert.equal(await run("session_compact"), undefined);
    assert.equal(await run("tool_result", tool), undefined);
    assert.deepEqual(calls().map(({ mode, event, tool: name }) => [mode, event, name]), [
        ["pi", "session", undefined], ["pi", "navigation", "bash"], ["pi", "navigation", "grep"],
        ["pi", "session", undefined], ["pi", "navigation", "grep"],
    ]);
    assert.equal(await run("session_start"), undefined);
    assert.deepEqual(await run("tool_result", tool), {
        content: [...content, { type: "text", text: "search hint" }],
        structuredContent,
    });
    const large = { ...tool, content: [{ type: "text", text: "x".repeat(4096) }] };
    for (let i = 0; i < 5; i++) assert.equal(await run("tool_result", large), undefined);
    assert.ok(await run("tool_result", large));
    await run("tool_result", { ...tool, toolName: "satori_read_file", isError: true });
    assert.equal(await run("tool_result", { ...large, toolName: "bash", input: { command: "cd src && rg x; sed -n '1,2p' a" } }), undefined);
    await run("session_start");
    const before = calls().length;
    for (const [toolName, command] of [
        ["mcp__satori__file_outline", "head -n 2 a b"],
        ["satori_call_graph", "rg entry src"],
        ["mcp__satori__run_script", "rg entry src; sed -n '1,2p' a"],
    ]) {
        await run("tool_result", {...tool, toolName});
        assert.equal(await run("tool_result", {...large, toolName:"bash", input:{command}}), undefined);
    }
    assert.equal(calls().length, before + 3);
    await run("session_start");
    await run("tool_result", {...tool, toolName:"satori_read_file", content:[{type:"text", text:"42| index_failed"}]});
    assert.ok(await run("tool_result", tool));
    await run("session_start");
    await run("tool_result", {...tool, toolName:"satori_read_file", content:[{type:"text", text:'{"status":"not_ready"}'}]});
    assert.equal(await run("tool_result", tool), undefined);
    for (const [name, text] of [["file_outline","not_ready src/a.ts"],["find_references","find_references indexing"]]) {
        await run("session_start");
        await run("tool_result", {...tool, toolName:"satori_"+name, content:[{type:"text", text}]});
        const fallback = name === "file_outline" ? tool : {...tool, toolName:"bash", input:{command:"head -n 4 a"}};
        assert.equal(await run("tool_result", fallback), undefined);
    }
});

test("Pi nudges on scripts and hands a nested lookup's hint to the codemode result", async (t) => {
    const { cwd, load, calls } = fixture(t, buildPiHookExtension);
    const extension = await load();
    const handlers = new Map<string, (event: Record<string, unknown>, ctx: { cwd: string }) => unknown>();
    extension({ on: (name: string, handler: (event: Record<string, unknown>, ctx: { cwd: string }) => unknown) => handlers.set(name, handler) });
    const content = Object.freeze([{ type: "text", text: "result" }]);
    const run = (event: Record<string, unknown>) => handlers.get("tool_result")!({ content, toolCallId: "direct", ...event }, { cwd });
    const hinted = (hint: string) => ({ content: [...content, { type: "text", text: hint }], structuredContent: undefined });

    assert.deepEqual(await run({ toolName: "bash", input: { command: "echo start\nrg a src; sed -n '1,2p' b" } }), hinted("combo hint"));
    assert.equal(await run({ toolName: "bash", input: { command: "git status" } }), undefined);
    assert.equal(calls().length, 1);

    const nested = { toolName: "bash", toolCallId: "cm/1", parentToolCallId: "cm", input: { command: "rg a src" } };
    assert.equal(await run(nested), undefined);
    assert.deepEqual(await run({ toolName: "codemode", toolCallId: "cm", input: {} }), hinted("search hint"));
    assert.equal(await run({ toolName: "codemode", toolCallId: "cm", input: {} }), undefined);
});
