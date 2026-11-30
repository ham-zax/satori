import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import type { ToolResponse } from "../tools/types.js";
import type { SearchTelemetryEvent } from "./search.js";

/** Reserved in search response construction for the text-only compatibility carrier. */
export const INVOCATION_JSON_HEADROOM_BYTES = 96;
const TRANSPORT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type InvocationReceiptSink = (receipt: Readonly<Record<string, unknown>>) => void;

type InvocationState = {
    tool: string;
    requestId: string;
    search?: SearchTelemetryEvent;
};
const invocation = new AsyncLocalStorage<InvocationState>();

export function captureInvocationSearchTelemetry(event: SearchTelemetryEvent): boolean {
    const state = invocation.getStore();
    if (!state || state.tool !== "search_codebase") return false;
    state.search = event;
    return true;
}

export function invocationJsonHeadroom(): number {
    const tool = invocation.getStore()?.tool;
    return tool === "search_codebase" || tool === "continue_search" ? INVOCATION_JSON_HEADROOM_BYTES : 0;
}

function isObject(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Do not parse or rewrite raw source returned by read_file, or arbitrary script
 * output. Search and continuation envelopes are tool-owned JSON; their budgets
 * reserve headroom before serialization. The compatibility carrier is placed
 * first, independent of result length. Plain-text errors remain unchanged.
 */
export function attachInvocationIdentity(response: ToolResponse, tool: string, requestId: string): ToolResponse {
    const metadata = isObject(response._meta) ? response._meta : {};
    let content = response.content;
    if (tool === "search_codebase" || tool === "continue_search") {
        const first = content[0];
        if (first?.type === "text") {
            let envelope: unknown;
            try { envelope = JSON.parse(first.text); } catch { /* plain-text diagnostic */ }
            if (isObject(envelope)) {
                const { meta, ...rest } = envelope;
                content = [{
                    ...first,
                    text: JSON.stringify({
                        meta: { ...(isObject(meta) ? meta : {}), request_id: requestId },
                        ...rest,
                    }),
                }, ...content.slice(1)];
            }
        }
    }
    return {
        ...response,
        content,
        _meta: { ...metadata, "satori/request_id": requestId },
    };
}

export async function withInvocationTelemetry(input: {
    tool: string;
    toolsCatalogSha256: string;
    indexSchemaVersion?: string;
    transportRequestId?: unknown;
    sessionId?: string;
    receiptSink?: InvocationReceiptSink;
}, execute: () => Promise<ToolResponse>): Promise<ToolResponse> {
    const dispatchedAt = Date.now();
    const requestId = randomBytes(16).toString("base64url");
    const state: InvocationState = { tool: input.tool, requestId };
    return invocation.run(state, async () => {
        let rawBytes = 0;
        let outcome: "completed" | "tool_error" | "threw" = "threw";
        try {
            const response = attachInvocationIdentity(await execute(), input.tool, requestId);
            rawBytes = response.content.reduce((bytes, block) => bytes + Buffer.byteLength(block.text, "utf8"), 0);
            outcome = response.isError ? "tool_error" : "completed";
            return response;
        } finally {
            // Keep the existing search event shape when search produced diagnostics.
            // For validation/authorization failures no raw query, path or error text
            // is added; a terminal invocation receipt still exists.
            const completedAt = Date.now();
            const transportId = input.transportRequestId;
            const detail = state.search;
            // Put the join fields before variable diagnostic detail: the broker
            // may bound its stderr log line. Never add raw error text at this
            // boundary, and a logging failure must not fail the tool call.
            const { event, tool_name, error, ...diagnostics } = detail
                ?? { event: "tool_completed", tool_name: input.tool };
            try {
                const receipt = {
                    event, tool_name,
                    request_id: state.requestId,
                    ...(typeof transportId === "string" && TRANSPORT_ID.test(transportId)
                        ? { transport_request_id: transportId } : {}),
                    ...(input.sessionId ? { session_id: input.sessionId } : {}),
                    tools_catalog_sha256: input.toolsCatalogSha256,
                    ...(input.indexSchemaVersion ? { index_schema_version: input.indexSchemaVersion } : {}),
                    dispatched_at_ms: dispatchedAt,
                    completed_at_ms: completedAt,
                    raw_bytes: rawBytes,
                    outcome,
                    ...diagnostics,
                    ...(detail ? { response_bytes: rawBytes } : {}),
                    ...(error ? { error: /^[A-Z0-9_]{1,80}$/.test(error) ? error : "TOOL_ERROR" } : {}),
                };
                if (input.receiptSink) input.receiptSink(receipt);
                else process.stderr.write(`[TELEMETRY] ${JSON.stringify(receipt)}\n`);
            } catch { /* Telemetry is observational. */ }
        }
    });
}
