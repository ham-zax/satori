import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runScript } from "./runner.js";

const unexpectedTool = () => Promise.reject(new Error("Unexpected nested tool call."));

test("CodeMode exposes Satori's read tools and dispatches only index status", async () => {
    const dispatched: Array<{ name: string; args: unknown }> = [];
    const result = await runScript({
        code: `
            const catalog = ALL_TOOLS.map(({ name }) => name).sort();
            const status = await tools.manage_index({ action: "status", path: "/repo" });
            const otherActions = ["create", "reindex", "sync", "cancel", "clear", undefined];
            const outcomes = await Promise.allSettled(otherActions.map(action =>
                tools.manage_index({ action, path: "/repo" })));
            return { catalog, status, rejected: outcomes.map(outcome => outcome.status) };
        `,
        callSessionTool: async (name, args) => {
            dispatched.push({ name, args });
            return { content: [{ type: "text", text: '{"status":"indexed"}' }] };
        },
    });
    assert.equal(result.isError, undefined, result.content[0]!.text);
    assert.deepEqual(JSON.parse(result.content[0]!.text), {
        catalog: [
            "architecture_overview", "call_graph", "continue_search", "detect_changes",
            "file_outline", "find_references", "list_codebases", "manage_index",
            "read_file", "search_codebase", "trace_path",
        ],
        status: { status: "indexed" },
        rejected: Array(6).fill("rejected"),
    });
    assert.deepEqual(dispatched, [{ name: "manage_index", args: { action: "status", path: "/repo" } }]);
});

test("CodeMode bounds UTF-8 output, diagnostics, and tool calls", async () => {
    const printed = await runScript({ code: 'return "🙂".repeat(16_384);', callSessionTool: unexpectedTool });
    assert.equal(printed.isError, undefined);
    const output = printed.content[0]!.text;
    assert.ok(Buffer.byteLength(output) <= 16 * 1024);
    assert.match(output, /\[truncated\]$/);
    assert.doesNotMatch(output, /\ufffd/);

    const failed = await runScript({ code: 'throw new Error("x".repeat(32_768));', callSessionTool: unexpectedTool });
    assert.equal(failed.isError, true);
    assert.ok(Buffer.byteLength(failed.content[0]!.text) < 1100);
    assert.match(failed.content[0]!.text, /\[truncated\]$/);

    let calls = 0;
    const excess = await runScript({
        code: "for (let i = 0; i < 33; i++) await tools.read_file({});",
        callSessionTool: async () => {
            calls += 1;
            return { content: [{ type: "text", text: "{}" }] };
        },
    });
    assert.equal(calls, 32);
    assert.equal(excess.isError, true);
    assert.match(excess.content[0]!.text, /tool call limit/);
});

test("CodeMode rejects malformed configuration without revealing its contents", async (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "satori-script-config-"));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const configPath = path.join(directory, "servers.json");
    fs.writeFileSync(configPath, '{"mcpServers":{"fixture":{"command":"unused","args":[PRIVATE_ARG]}}}');
    const result = await runScript({ code: "return 42;", callSessionTool: unexpectedTool, configPath });
    assert.equal(result.isError, true);
    assert.equal(result.content[0]!.text, "CodeMode MCP configuration is not valid JSON.");
});

test("CodeMode rejects colliding downstream aliases before any connection", async (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "satori-script-alias-"));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const configPath = path.join(directory, "servers.json");
    fs.writeFileSync(configPath, JSON.stringify({
        mcpServers: { fixture: { command: "unused", allowedTools: ["some-tool", "some_tool"] } },
    }));
    const result = await runScript({ code: "return 42;", callSessionTool: unexpectedTool, configPath });
    assert.equal(result.isError, true);
    assert.match(result.content[0]!.text, /Duplicate CodeMode tool name or alias/);
});

test("CodeMode deadline closes a downstream connection during handshake and permits reuse", { timeout: 10_000 }, async (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "satori-script-timeout-"));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const log = path.join(directory, "requests");
    const configPath = path.join(directory, "servers.json");
    const fixture = `
        const fs = require("node:fs");
        process.stdin.on("data", () => fs.appendFileSync(process.argv[1], "started\\n"));
        process.stdin.on("end", () => fs.appendFileSync(process.argv[1], "closed\\n"));
    `;
    fs.writeFileSync(configPath, JSON.stringify({
        mcpServers: { fixture: { command: process.execPath, args: ["-e", fixture, log], allowedTools: ["blocked"] } },
    }));
    const result = await runScript({
        code: "return await tools.fixture__blocked({});",
        callSessionTool: unexpectedTool,
        configPath,
        timeoutMs: 2500,
    });
    assert.equal(result.isError, true);
    assert.match(result.content[0]!.text, /Script timed out/);
    assert.equal(fs.readFileSync(log, "utf8"), "started\nclosed\n");
    const reused = await runScript({ code: "return 42;", callSessionTool: unexpectedTool });
    assert.deepEqual(reused.content, [{ type: "text", text: "42" }]);
});

test("CodeMode distinguishes raw JSON source from structured read_file results", async () => {
    const source = '  {"status":"not_ready","reason":"indexing","humanText":"source"} ';
    const result = await runScript({
        code: `
            const values = [];
            for (const args of [{}, { open_symbol: { startLine: 1, endLine: 1 } },
                { mode: "annotated" }, { presentation: "compact" },
                { open_symbol: { symbolId: "id" } }, { path: "pending" }]) {
                values.push(await tools.read_file(args));
            }
            return values;
        `,
        callSessionTool: async (_, args) => ({
            content: [{ type: "text", text: source }],
            ...((args as { path?: string }).path === "pending" ? { structuredContent: { status: "not_ready" } } : {}),
        }),
    });
    assert.equal(result.isError, undefined, result.content[0]!.text);
    const parsed = JSON.parse(source);
    assert.deepEqual(JSON.parse(result.content[0]!.text), [source, source, parsed, parsed, parsed, { status: "not_ready" }]);
});

test("CodeMode decodes exact-symbol and continuation read_file payloads while preserving text and plain source", async () => {
    const source = '{"a":1}';
    const result = await runScript({
        code: `
            const values = [];
            for (const args of [
                { symbol: "foo" },
                { open_symbol: { continuation: { kind: "source_range" } } },
                { open_symbol: { contractVersion: 2, symbolId: "id" } },
                { format: "text", symbol: "foo" },
                { format: "text", mode: "annotated" },
                { path: "/repo/package.json" },
                { path: "/repo/package.json", open_symbol: { startLine: 1, endLine: 1 } },
            ]) {
                values.push(await tools.read_file(args));
            }
            return values;
        `,
        callSessionTool: async () => ({ content: [{ type: "text", text: source }] }),
    });
    assert.equal(result.isError, undefined, result.content[0]!.text);
    const parsed = JSON.parse(source);
    assert.deepEqual(JSON.parse(result.content[0]!.text), [parsed, parsed, parsed, source, source, source, source]);
});

test("CodeMode supplies a non-empty guide for every ALL_TOOLS entry", async () => {
    const result = await runScript({
        code: "return ALL_TOOLS.map(({ name, description }) => ({ name, description }));",
        callSessionTool: unexpectedTool,
    });
    assert.equal(result.isError, undefined, result.content[0]!.text);
    const entries = JSON.parse(result.content[0]!.text) as Array<{ name: string; description: string }>;
    assert.deepEqual(entries.map((entry) => entry.name).sort(), [
        "architecture_overview", "call_graph", "continue_search", "detect_changes",
        "file_outline", "find_references", "list_codebases", "manage_index",
        "read_file", "search_codebase", "trace_path",
    ]);
    for (const entry of entries) {
        assert.equal(typeof entry.description, "string", entry.name);
        assert.ok(entry.description.trim().length > 0, `${entry.name} must have a description`);
    }
});

test("CodeMode honors @options output and timeout directives", async () => {
    const capped = await runScript({
        code: '// @options: {"max_output_tokens": 64}\nreturn "x".repeat(1024);',
        callSessionTool: unexpectedTool,
    });
    assert.equal(capped.isError, undefined, capped.content[0]!.text);
    assert.ok(Buffer.byteLength(capped.content[0]!.text) <= 256);
    assert.match(capped.content[0]!.text, /\[truncated\]$/);

    const timed = await runScript({
        code: '// @options: {"timeout_ms": 1000}\nreturn 7;',
        callSessionTool: unexpectedTool,
    });
    assert.equal(timed.isError, undefined, timed.content[0]!.text);
    assert.equal(timed.content[0]!.text, "7");

    const invalid = await runScript({
        code: "// @options: {bad}\nreturn 7;",
        callSessionTool: unexpectedTool,
    });
    assert.equal(invalid.isError, true);
    assert.match(invalid.content[0]!.text, /@options must be valid JSON/);
});

test("CodeMode shares a caller-owned store across successful scripts only", async () => {
    const store: Record<string, unknown> = {};
    const saved = await runScript({
        code: 'store("k", { n: 1 }); return "saved";',
        callSessionTool: unexpectedTool,
        store,
    });
    assert.equal(saved.isError, undefined, saved.content[0]!.text);
    assert.deepEqual(store, { k: { n: 1 } });

    const loaded = await runScript({
        code: 'return load("k");',
        callSessionTool: unexpectedTool,
        store,
    });
    assert.equal(loaded.isError, undefined, loaded.content[0]!.text);
    assert.deepEqual(JSON.parse(loaded.content[0]!.text), { n: 1 });

    const failed = await runScript({
        code: 'store("k", { n: 999 }); store("extra", true); throw new Error("boom");',
        callSessionTool: unexpectedTool,
        store,
    });
    assert.equal(failed.isError, true);
    assert.deepEqual(store, { k: { n: 1 } });

    const removed = await runScript({
        code: 'store("k", undefined); return "removed";',
        callSessionTool: unexpectedTool,
        store,
    });
    assert.equal(removed.isError, undefined, removed.content[0]!.text);
    assert.deepEqual(store, {});
});

test("CodeMode decodes only explicitly structured batches and preserves JSON file contents", async () => {
    const source = '{"targets":[{"path":"notes.md"}]}';
    const result = await runScript({
        code: `
            const targets = [{ path: "notes.md" }];
            return Promise.all([
                tools.read_file({ targets, format: "json" }),
                tools.read_file({ targets }),
                tools.read_file({ targets, format: "text" }),
                tools.read_file({ path: "data.json", format: "json" }),
            ]);
        `,
        callSessionTool: async () => ({ content: [{ type: "text", text: source }] }),
    });
    assert.equal(result.isError, undefined, result.content[0]!.text);
    assert.deepEqual(JSON.parse(result.content[0]!.text), [JSON.parse(source), source, source, source]);
});

test("CodeMode requests JSON search under a text-default launcher and respects explicit text", async t => {
    const previous = process.env.SATORI_SEARCH_DEFAULT_FORMAT;
    process.env.SATORI_SEARCH_DEFAULT_FORMAT = "text";
    t.after(() => {
        if (previous === undefined) delete process.env.SATORI_SEARCH_DEFAULT_FORMAT;
        else process.env.SATORI_SEARCH_DEFAULT_FORMAT = previous;
    });
    const result = await runScript({
        code: `
            const [hit, text] = await Promise.all([
                tools.search_codebase({ query: "owner" }),
                tools.search_codebase({ query: "owner", format: "text" }),
            ]);
            return [hit.results[0], text];
        `,
        callSessionTool: async (_, args) => {
            const { format, query } = args as { format?: string; query: string };
            return { content: [{ type: "text", text: format === "json" ? JSON.stringify({ results: [query] }) : "123" }] };
        },
    });
    assert.equal(result.isError, undefined, result.content[0]!.text);
    assert.deepEqual(JSON.parse(result.content[0]!.text), ["owner", "123"]);
});

test("script navigation explicitly requests JSON while text overrides and plain batches survive", async () => {
    const result = await runScript({
        code: `return await Promise.all([tools.file_outline({}), tools.call_graph({}), tools.continue_search({}),
            tools.detect_changes({}), tools.architecture_overview({}), tools.trace_path({}), tools.find_references({}),
            tools.read_file({symbol:"foo"}), tools.call_graph({format:"text"}), tools.read_file({targets:[{path:"a"}]})])`,
        callSessionTool: async (_, args) => ({content:[{type:"text",text: (args as {format?:string}).format === "json" ? '{"ok":true}' : 'plain'}]}),
    });
    assert.deepEqual(JSON.parse(result.content[0]!.text), [...Array(8).fill({ok:true}), "plain","plain"]);
});
