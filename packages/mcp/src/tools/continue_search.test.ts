import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { CapabilityResolver } from "../core/capabilities.js";
import { continueSearchTool } from "./continue_search.js";
import type { ToolContext } from "./types.js";

function buildContext(handleContinueSearch: (args: Record<string, unknown>) => Promise<{
    content: Array<{ type: string; text: string }>;
}>): ToolContext {
    return {
        capabilities: new CapabilityResolver({
            name: "test",
            version: "1.0.0",
            stateRoot: path.join(os.tmpdir(), "satori-test-state-root"),
            executionProfile: "connected",
            networkPolicy: { kind: "remote-allowed" },
            vectorStoreProvider: "Milvus",
            encoderProvider: "VoyageAI",
            encoderModel: "voyage-4-large",
        }),
        toolHandlers: { handleContinueSearch },
    } as unknown as ToolContext;
}

test("continue_search validates its opaque handle and required offset before delegating", async () => {
    let calls = 0;
    const response = await continueSearchTool.execute({ handle: "invalid" }, buildContext(async () => {
        calls += 1;
        return { content: [{ type: "text", text: "unexpected" }] };
    }));

    assert.equal(response.isError, true);
    assert.match(response.content[0]?.text ?? "", /48-character lowercase hexadecimal/);
    assert.equal(calls, 0);

    const missingOffset = await continueSearchTool.execute({
        handle: "a".repeat(48),
    }, buildContext(async () => {
        calls += 1;
        return { content: [{ type: "text", text: "unexpected" }] };
    }));
    assert.equal(missingOffset.isError, true);
    assert.match(missingOffset.content[0]?.text ?? "", /expectedOffset/);
    assert.equal(calls, 0);
});

test("continue_search delegates a normalized handle and bounded page limit", async () => {
    const handle = "a".repeat(48);
    let delegated: Record<string, unknown> | undefined;
    const response = await continueSearchTool.execute({
        handle: `  ${handle}  `,
        expectedOffset: 1,
        limit: 3,
    }, buildContext(async (args) => {
        delegated = args;
        return { content: [{ type: "text", text: "ok" }] };
    }));

    assert.equal(response.isError, undefined);
    assert.equal(response.content[0]?.text, "ok");
    assert.deepEqual(delegated, { handle, expectedOffset: 1, limit: 3 });
});

test("continue_search accepts the frozen maximum and rejects offsets above it", async () => {
    let calls = 0;
    const accepted = await continueSearchTool.execute({
        handle: "a".repeat(48),
        expectedOffset: 200,
        limit: 200,
    }, buildContext(async () => {
        calls += 1;
        return { content: [{ type: "text", text: "ok" }] };
    }));
    const response = await continueSearchTool.execute({
        handle: "a".repeat(48),
        expectedOffset: 201,
    }, buildContext(async () => {
        calls += 1;
        return { content: [{ type: "text", text: "unexpected" }] };
    }));

    assert.equal(accepted.isError, undefined);
    assert.equal(response.isError, true);
    assert.match(response.content[0]?.text ?? "", /expectedOffset: Too big: expected number to be <=200/);
    assert.equal(calls, 1);
});

test("cursor and legacy controls normalize to one replay request", async () => {
    const handle = "a".repeat(48);
    const cursor = `${handle}:1`;
    const calls: Record<string, unknown>[] = [];
    const ctx = buildContext(async args => {
        calls.push(args);
        return { content: [{ type: "text", text: "frozen page" }] };
    });
    const original = await continueSearchTool.execute({ cursor, limit: 2 }, ctx);
    const legacy = await continueSearchTool.execute({ handle, expectedOffset: 1, limit: 2 }, ctx);
    const matching = await continueSearchTool.execute({ cursor, handle, expectedOffset: 1, limit: 2 }, ctx);
    assert.deepEqual(original, legacy);
    assert.deepEqual(original, matching);
    assert.deepEqual(calls, Array(3).fill({ handle, expectedOffset: 1, limit: 2 }));

    for (const args of [
        { cursor, expectedOffset: 2 }, { cursor, handle: "b".repeat(48) },
        { cursor: `${handle}:201` }, { cursor: `${handle}:01` }, {},
    ]) {
        const result = await continueSearchTool.execute(args, ctx);
        assert.equal(result.isError, true, JSON.stringify(args));
    }
    assert.equal(calls.length, 3);
});
