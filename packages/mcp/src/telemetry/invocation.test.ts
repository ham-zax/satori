import assert from "node:assert/strict";
import test from "node:test";
import { attachInvocationIdentity, invocationJsonHeadroom, withInvocationTelemetry, INVOCATION_JSON_HEADROOM_BYTES } from "./invocation.js";
import { emitSearchTelemetry } from "./search.js";

test("text compatibility carrier preserves search data and raw file contents", () => {
    const id = "ABCDEFGHIJKLMNOPQRSTUV";
    const body = JSON.stringify({ status: "ok", meta: { prior: true }, results: [{ source: "a\n  b" }] });
    const decorated = attachInvocationIdentity({
        content: [{ type: "text", text: body }],
        _meta: { existing: true },
    }, "search_codebase", id);
    assert.deepEqual(decorated._meta, { existing: true, "satori/request_id": id });
    assert.ok(decorated.content[0]!.text.startsWith('{"meta":'));
    const parsed = JSON.parse(decorated.content[0]!.text);
    assert.deepEqual(parsed, { ...JSON.parse(body), meta: { prior: true, request_id: id } });
    assert.ok(Buffer.byteLength(decorated.content[0]!.text) - Buffer.byteLength(body) <= INVOCATION_JSON_HEADROOM_BYTES);
    for (const tool of ["read_file", "run_script"]) {
        assert.equal(attachInvocationIdentity({ content: [{ type: "text", text: body }] }, tool, id).content[0]!.text, body);
    }
    const plain = "Error: invalid request";
    assert.equal(attachInvocationIdentity({ content: [{ type: "text", text: plain }], isError: true }, "search_codebase", id).content[0]!.text, plain);
});

test("search diagnostics and final delivery share one correlation receipt across concurrent calls", async t => {
    const rows: Record<string, unknown>[] = [];
    const write = process.stderr.write.bind(process.stderr);
    t.mock.method(process.stderr, "write", (chunk: string | Uint8Array, ...args: unknown[]) => {
        const text = String(chunk);
        if (text.startsWith("[TELEMETRY] ")) {
            rows.push(JSON.parse(text.slice("[TELEMETRY] ".length)));
            return true;
        }
        return Reflect.apply(write, process.stderr, [chunk, ...args]) as boolean;
    });
    const context = { tool: "search_codebase", toolsCatalogSha256: "0123456789ab", indexSchemaVersion: "test-schema" };
    const responses = await Promise.all([2, 3].map(async queryLength => withInvocationTelemetry(context, async () => {
        assert.equal(invocationJsonHeadroom(), INVOCATION_JSON_HEADROOM_BYTES);
        await Promise.resolve();
        emitSearchTelemetry({
            event: "search_executed", tool_name: "search_codebase", profile: "offline",
            query_length: queryLength, limit_requested: 1, results_before_filter: 1,
            results_after_filter: 1, results_returned: 1, excluded_by_ignore: 0,
            reranker_used: true, latency_ms: 3,
        });
        return { content: [{ type: "text", text: JSON.stringify({ status: "ok", results: [queryLength] }) }] };
    })));
    assert.equal(rows.length, 2);
    assert.notEqual(responses[0]!._meta, responses[1]!._meta);
    for (const response of responses) {
        const payload = JSON.parse(response.content[0]!.text);
        const meta = response._meta as Record<string, unknown>;
        const id = meta["satori/request_id"];
        assert.equal(payload.meta.request_id, id);
        const row = rows.find(x => x.request_id === id)!;
        assert.equal(row.event, "search_executed");
        assert.equal(row.query_length, payload.results[0]);
        assert.equal(row.raw_bytes, Buffer.byteLength(response.content[0]!.text));
        assert.equal(row.response_bytes, row.raw_bytes);
        assert.equal(row.visible_at_ms, undefined);
    }
    assert.equal(invocationJsonHeadroom(), 0);
});

test("nested CodeMode search receipts use the active sink and correlate to the script receipt", async t => {
    const rows: Readonly<Record<string, unknown>>[] = [];
    const stderr = t.mock.method(process.stderr, "write", () => true);
    const response = await withInvocationTelemetry({
        tool: "run_script", toolsCatalogSha256: "0123456789ab", indexSchemaVersion: "test-schema",
        transportRequestId: "12345678-abcd-abcd-abcd-123456789abc", sessionId: "nested-session",
        receiptSink: receipt => rows.push(receipt),
    }, async () => {
        emitSearchTelemetry({
            event: "search_executed", tool_name: "search_codebase", profile: "offline",
            query_length: 42, limit_requested: 1, results_before_filter: 1,
            results_after_filter: 1, results_returned: 1, excluded_by_ignore: 0,
            reranker_used: false, latency_ms: 3, error: "private error text",
        });
        return { content: [{ type: "text", text: "script output" }] };
    });
    assert.equal(stderr.mock.callCount(), 0);
    assert.equal(rows.length, 2);
    const [search, script] = rows;
    assert.equal(script?.event, "tool_completed");
    assert.equal(script?.tool_name, "run_script");
    assert.equal(script?.request_id, (response._meta as Record<string, unknown>)["satori/request_id"]);
    assert.equal(search?.event, "search_executed");
    assert.equal(search?.tool_name, "search_codebase");
    assert.match(String(search?.request_id), /^[\w-]{22}$/);
    assert.notEqual(search?.request_id, script?.request_id);
    assert.equal(search?.parent_request_id, script?.request_id);
    assert.equal(search?.nested_in_tool, "run_script");
    for (const key of ["tools_catalog_sha256", "index_schema_version", "transport_request_id", "session_id"]) {
        assert.equal(search?.[key], script?.[key], key);
    }
    assert.equal(search?.query_length, 42);
    assert.equal(search?.error, "TOOL_ERROR");
});
