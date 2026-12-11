import { z } from "zod";
import {
    decodeSearchContinuationCursor,
    SEARCH_CONTINUATION_CURSOR_PATTERN,
    SEARCH_CONTINUATION_HANDLE_PATTERN,
} from "../core/search-continuation-cursor.js";
import {
    McpTool,
    ToolContext,
    formatZodError,
} from "./types.js";

const buildContinueSearchSchema = (ctx: ToolContext) => z.object({
    cursor: z.string().trim().regex(SEARCH_CONTINUATION_CURSOR_PATTERN)
        .optional().describe("Opaque cursor from the latest search page."),
    handle: z.string().trim()
        .regex(SEARCH_CONTINUATION_HANDLE_PATTERN, "must be a 48-character lowercase hexadecimal continuation handle")
        .optional().describe("Legacy continuation handle, used with expectedOffset."),
    expectedOffset: z.number().int().nonnegative()
        .max(ctx.capabilities.getMaxFrozenSearchResults())
        .optional().describe("Exact nextOffset when using a legacy handle."),
    limit: z.number().int().positive().max(ctx.capabilities.getMaxSearchPageSize())
        .optional().describe("Page size. Defaults to the initial disclosure size."),
}).strict().transform((value, context) => {
    const decoded = value.cursor === undefined ? undefined : decodeSearchContinuationCursor(value.cursor);
    const reject = (path: "cursor" | "handle" | "expectedOffset", message: string) => {
        context.addIssue({ code: "custom", path: [path], message });
        return z.NEVER;
    };
    if (value.cursor !== undefined) {
        if (!decoded || decoded.expectedOffset > ctx.capabilities.getMaxFrozenSearchResults()) {
            return reject("cursor", "Invalid continuation cursor offset.");
        }
        if ((value.handle !== undefined && value.handle !== decoded.handle)
            || (value.expectedOffset !== undefined && value.expectedOffset !== decoded.expectedOffset)) {
            return reject("cursor", "Cursor conflicts with handle or expectedOffset.");
        }
        return { ...decoded, ...(value.limit !== undefined ? { limit: value.limit } : {}) };
    }
    if (!value.handle) return reject("handle", "Provide cursor or both handle and expectedOffset.");
    if (value.expectedOffset === undefined) return reject("expectedOffset", "Required with handle.");
    return { handle: value.handle, expectedOffset: value.expectedOffset, ...(value.limit !== undefined ? { limit: value.limit } : {}) };
});

export function parseContinueSearchRequest(args: unknown, ctx: ToolContext) {
    return buildContinueSearchSchema(ctx).safeParse(args ?? {});
}

export const continueSearchTool: McpTool = {
    name: "continue_search",
    description: () =>
        "Page a frozen search with cursor, or handle and expectedOffset. Same position and limit replay the page. Cursors are session-bound, expire, and require current workspace access.",
    inputSchemaZod: (ctx: ToolContext) => buildContinueSearchSchema(ctx),
    execute: async (args: unknown, ctx: ToolContext) => {
        const parsed = parseContinueSearchRequest(args, ctx);
        if (!parsed.success) {
            return {
                content: [{
                    type: "text",
                    text: formatZodError("continue_search", parsed.error),
                }],
                isError: true,
            };
        }
        if (!ctx.workspacePolicy) {
            return {
                content: [{
                    type: "text",
                    text: JSON.stringify({
                        status: "error",
                        reason: "workspace_policy_not_bound",
                        code: "WORKSPACE_POLICY_NOT_BOUND",
                        message: "Tool context has not been bound to an MCP session workspace policy.",
                    }),
                }],
                isError: true,
            };
        }
        return ctx.toolHandlers.handleContinueSearch(parsed.data, ctx.requestSignal, ctx.workspacePolicy);
    },
};
