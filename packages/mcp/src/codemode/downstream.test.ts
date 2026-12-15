import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getActiveBackgroundTimers } from "@satori-code/core";
import { configureDownstream, createDownstreamClientPool } from "./downstream.js";

const FIXTURE_SOURCE = `
const fs = require("node:fs");
const log = process.argv[2];
let closedLogged = false;
function logClosed() {
    if (closedLogged) return;
    closedLogged = true;
    fs.appendFileSync(log, "closed\\n");
}
fs.appendFileSync(log, "started\\n");
let buffer = "";
function send(message) {
    process.stdout.write(JSON.stringify(message) + "\\n");
}
function handle(message) {
    if (message.id === undefined) return;
    if (message.method === "initialize") {
        send({
            jsonrpc: "2.0",
            id: message.id,
            result: {
                protocolVersion: message.params?.protocolVersion ?? "2025-06-18",
                capabilities: { tools: {} },
                serverInfo: { name: "fixture", version: "1" },
            },
        });
        return;
    }
    if (message.method === "tools/list") {
        send({ jsonrpc: "2.0", id: message.id, result: { tools: [] } });
        return;
    }
    if (message.method === "tools/call") {
        const toolName = message.params?.name;
        if (toolName === "hang") {
            fs.appendFileSync(log, "hang\\n");
            return;
        }
        if (toolName === "echo") {
            send({
                jsonrpc: "2.0",
                id: message.id,
                result: { content: [{ type: "text", text: JSON.stringify(message.params?.arguments ?? {}) }] },
            });
            return;
        }
        send({
            jsonrpc: "2.0",
            id: message.id,
            result: { isError: true, content: [{ type: "text", text: "unknown tool" }] },
        });
    }
}
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\\n")) !== -1) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (!line) continue;
        handle(JSON.parse(line));
    }
});
process.stdin.on("end", () => {
    logClosed();
    process.exit(0);
});
process.on("SIGTERM", () => {
    logClosed();
    process.exit(0);
});
`;

type DownstreamTools = Awaited<ReturnType<typeof configureDownstream>>["tools"];

function readEvents(logPath: string): string[] {
    try {
        return fs.readFileSync(logPath, "utf8").split("\n").filter(Boolean);
    } catch {
        return [];
    }
}

function countEvents(logPath: string, event: string): number {
    return readEvents(logPath).filter((line) => line === event).length;
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
        if (Date.now() > deadline) throw new Error("Timed out waiting for downstream fixture state.");
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
}

function downstreamTimers() {
    return getActiveBackgroundTimers().filter((entry) => entry.label.includes("codemode-downstream"));
}

function fixtureTool(tools: DownstreamTools, name: string) {
    const invoke = tools.get(name);
    assert.ok(invoke, `Missing downstream tool ${name}`);
    return invoke;
}

async function invokeEcho(tools: DownstreamTools, args: unknown, signal?: AbortSignal): Promise<unknown> {
    const result = await fixtureTool(tools, "fixture__echo")(args, signal ?? new AbortController().signal);
    const block = result.content[0];
    assert.equal(block?.type, "text");
    return JSON.parse(block && block.type === "text" ? block.text : "");
}

function createHarness(t: test.TestContext, options?: { idleMs?: number }) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "satori-downstream-pool-"));
    const log = path.join(directory, "lifecycle.log");
    const fixture = path.join(directory, "fixture.cjs");
    const configPath = path.join(directory, "servers.json");
    fs.writeFileSync(fixture, FIXTURE_SOURCE);
    const writeConfig = (extraTools: string[] = []) => {
        fs.writeFileSync(configPath, JSON.stringify({
            mcpServers: {
                fixture: {
                    command: process.execPath,
                    args: [fixture, log],
                    allowedTools: ["echo", "hang", ...extraTools],
                },
            },
        }));
    };
    writeConfig();
    const pool = createDownstreamClientPool(options);
    t.after(async () => {
        await pool.close();
        fs.rmSync(directory, { recursive: true, force: true });
    });
    const configure = () => configureDownstream(
        configPath,
        [],
        (name) => name,
        new AbortController().signal,
        pool,
    );
    return { directory, log, configPath, pool, writeConfig, configure };
}

test("pooled downstream reuses one child process across consecutive scripts", async (t) => {
    const harness = createHarness(t, { idleMs: 500 });

    for (let cycle = 0; cycle < 2; cycle += 1) {
        const downstream = await harness.configure();
        assert.deepEqual(await invokeEcho(downstream.tools, { cycle }), { cycle });
        await downstream.close();
    }

    assert.equal(countEvents(harness.log, "started"), 1);
    assert.equal(countEvents(harness.log, "closed"), 0);

    await harness.pool.close();
    assert.equal(countEvents(harness.log, "closed"), 1);
    assert.equal(downstreamTimers().length, 0);
});

test("editing servers.json invalidates the witness, closes the old child, and respawns", async (t) => {
    const harness = createHarness(t, { idleMs: 30_000 });
    const first = await harness.configure();
    assert.deepEqual(await invokeEcho(first.tools, { generation: 1 }), { generation: 1 });
    await first.close();
    assert.equal(countEvents(harness.log, "started"), 1);

    // Same command/args key, new file contents: only the witness can detect the edit.
    harness.writeConfig(["extra-tool"]);
    const second = await harness.configure();
    assert.equal(countEvents(harness.log, "closed"), 1);
    assert.deepEqual(await invokeEcho(second.tools, { generation: 2 }), { generation: 2 });
    await second.close();

    assert.equal(countEvents(harness.log, "started"), 2);
    await harness.pool.close();
    assert.equal(countEvents(harness.log, "closed"), 2);
    assert.equal(downstreamTimers().length, 0);
});

test("idle pooled clients close after idleMs once no script is active", async (t) => {
    const harness = createHarness(t, { idleMs: 50 });
    const first = await harness.configure();
    assert.deepEqual(await invokeEcho(first.tools, { step: 1 }), { step: 1 });
    await first.close();
    assert.equal(countEvents(harness.log, "started"), 1);
    assert.equal(countEvents(harness.log, "closed"), 0);

    await waitFor(() => countEvents(harness.log, "closed") === 1);
    assert.equal(downstreamTimers().length, 0);

    const second = await harness.configure();
    assert.deepEqual(await invokeEcho(second.tools, { step: 2 }), { step: 2 });
    await second.close();
    assert.equal(countEvents(harness.log, "started"), 2);

    await harness.pool.close();
    assert.equal(countEvents(harness.log, "closed"), 2);
    assert.equal(downstreamTimers().length, 0);
});

test("aborting an in-flight pooled call poisons, evicts, and closes that client", async (t) => {
    const harness = createHarness(t, { idleMs: 30_000 });
    const first = await harness.configure();
    const abort = new AbortController();
    const rejection = assert.rejects(fixtureTool(first.tools, "fixture__hang")({}, abort.signal));
    await waitFor(() => countEvents(harness.log, "hang") === 1);
    abort.abort(new Error("stop"));
    await rejection;
    await first.close();
    assert.equal(countEvents(harness.log, "closed"), 1);

    const second = await harness.configure();
    assert.deepEqual(await invokeEcho(second.tools, { healthy: true }), { healthy: true });
    await second.close();
    assert.equal(countEvents(harness.log, "started"), 2);

    await harness.pool.close();
    assert.equal(countEvents(harness.log, "closed"), 2);
    assert.equal(downstreamTimers().length, 0);
});

test("concurrent scripts keep a shared pooled client alive until the last script closes", async (t) => {
    const harness = createHarness(t, { idleMs: 200 });
    const first = await harness.configure();
    assert.deepEqual(await invokeEcho(first.tools, { script: 1 }), { script: 1 });
    const second = await harness.configure();
    assert.deepEqual(await invokeEcho(second.tools, { script: 2 }), { script: 2 });
    assert.equal(countEvents(harness.log, "started"), 1);

    await first.close();
    assert.equal(downstreamTimers().length, 0);
    assert.equal(countEvents(harness.log, "closed"), 0);

    await second.close();
    assert.equal(downstreamTimers().length, 1);
    await waitFor(() => countEvents(harness.log, "closed") === 1);
    assert.equal(countEvents(harness.log, "started"), 1);
    await harness.pool.close();
    assert.equal(downstreamTimers().length, 0);
});

test("pool.close closes every pooled client and clears idle timers", async (t) => {
    const harness = createHarness(t, { idleMs: 30_000 });
    const downstream = await harness.configure();
    assert.deepEqual(await invokeEcho(downstream.tools, { pooled: true }), { pooled: true });
    await downstream.close();
    assert.equal(countEvents(harness.log, "started"), 1);
    assert.equal(countEvents(harness.log, "closed"), 0);
    assert.equal(downstreamTimers().length, 1);

    await harness.pool.close();
    assert.equal(countEvents(harness.log, "closed"), 1);
    assert.equal(downstreamTimers().length, 0);

    // Idempotent close leaves nothing running.
    await harness.pool.close();
    assert.equal(countEvents(harness.log, "closed"), 1);
    assert.equal(downstreamTimers().length, 0);
});
