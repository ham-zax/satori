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
            const kind = payload.tool === "grep" ? "search" : "read";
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

test("OpenCode delivers startup, compaction and one contextual reminder per kind", async (t) => {
    const { cwd, load, calls } = fixture(t, buildOpenCodeHookPlugin);
    const plugin = await load();
    const handlers = new Map<string, (event: Record<string, unknown>) => unknown>();
    const register = (name: string, handler: (event: Record<string, unknown>) => unknown) => handlers.set(name, handler);
    await plugin.setup({ location: { directory: cwd }, session: { hook: register }, tool: { hook: register } });
    assert.equal(plugin.id, "satori.navigation");
    assert.deepEqual([...handlers.keys()], ["context", "compaction", "execute.before"]);

    const execute = handlers.get("execute.before")!;
    const grep = { sessionID: "one", tool: "grep", input: { pattern: "symbol" } };
    const bash = { sessionID: "one", tool: "bash", input: Object.freeze({ command: "sed -n '1,5p' src.ts" }) };
    const text = (value: string) => ({ type: "text", text: value });
    const context = async (sessionID: string) => {
        const event = { sessionID, system: [text("original")] };
        await handlers.get("context")!(event);
        return event.system;
    };
    assert.deepEqual(await context("one"), [text("original"), text("session guide")]);
    assert.equal(await execute({ ...bash, tool: "read" }), undefined);
    assert.equal(await execute({ ...grep, tool: "satori_search_codebase" }), undefined);
    assert.equal(await execute(grep), undefined);
    assert.equal(calls().length, 1);
    assert.equal(await execute(bash), undefined);
    assert.deepEqual(await context("one"), [text("original"), text("session guide"), text("read hint")]);
    await execute(bash);
    assert.deepEqual(await context("one"), [text("original"), text("session guide")]);

    await execute({ ...grep, sessionID: "two" });
    await execute({ ...grep, sessionID: "two", tool: "mcp__satori__search_codebase" });
    assert.deepEqual(await context("two"), [text("original"), text("session guide")]);
    await execute({ ...grep, sessionID: "three" });
    assert.deepEqual(await context("three"), [text("original"), text("session guide"), text("search hint")]);
    assert.deepEqual(await context("three"), [text("original"), text("session guide")]);

    const compaction = { sessionID: "one", system: [text("compact")] };
    await handlers.get("compaction")!(compaction);
    assert.deepEqual(compaction.system, [text("compact"), text("session guide")]);
    assert.deepEqual(calls().map(({ mode, event, tool }) => [mode, event, tool]), [
        ["opencode", "session", undefined], ["opencode", "navigation", "bash"],
        ["opencode", "navigation", "grep"], ["opencode", "navigation", "grep"], ["opencode", "session", undefined],
    ]);

    const classic = await plugin.server({ directory: cwd });
    const input = { sessionID: "classic", tool: "grep" };
    const args = Object.freeze({ pattern: "symbol" });
    await classic["tool.execute.before"](input, { args });
    const output = { system: ["original"] };
    await classic["experimental.chat.system.transform"](input, output);
    assert.deepEqual(output.system, ["original", "session guide", "search hint"]);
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
    assert.equal(await run("tool_result", { ...tool, toolName: "bash", input: { command: "sed -n '1,5p' src.ts" } }), undefined);
    assert.deepEqual(await run("tool_result", tool), {
        content: [...content, { type: "text", text: "search hint" }],
        structuredContent,
    });
    assert.equal(await run("session_compact"), undefined);
    assert.equal(await run("tool_result", tool), undefined);
    assert.deepEqual(calls().map(({ mode, event, tool: name }) => [mode, event, name]), [
        ["pi", "session", undefined], ["pi", "navigation", "bash"], ["pi", "navigation", "grep"], ["pi", "session", undefined],
    ]);
    assert.equal(await run("session_start"), undefined);
    assert.deepEqual(await run("tool_result", tool), {
        content: [...content, { type: "text", text: "search hint" }],
        structuredContent,
    });
});
