import { z } from "zod";
import { McpTool, ToolContext, formatZodError } from "./types.js";

const actionEnum = z.enum(["create", "reindex", "sync", "status", "clear"]);

const manageIndexInputSchema = z.object({
    action: actionEnum.describe("Required operation to run."),
    path: z.string().min(1).describe("ABSOLUTE path to the target codebase."),
    force: z.boolean().optional().describe("Only for action='create'. Force rebuild from scratch."),
    allowUnnecessaryReindex: z.boolean().optional().describe("Only for action='reindex'. Override preflight block when reindex is detected as unnecessary ignore-only churn."),
    customExtensions: z.array(z.string()).optional().describe("Only for action='create'. Additional file extensions to include."),
    ignorePatterns: z.array(z.string()).optional().describe("Only for action='create'. Additional ignore patterns to apply."),
    legacycloudDropCollection: z.string().min(1).optional().describe("Only for action='create'. LegacyCloud-only: drop this Satori-managed collection before creating the new index.")
});

export const manageIndexTool: McpTool = {
    name: "manage_index",
    description: () =>
        "Manage index lifecycle operations (create/reindex/sync/status/clear) for a codebase path. Ignore-rule edits in repo-root .satoriignore/.gitignore reconcile automatically in the normal sync path. Use action=\"sync\" for immediate convergence and action=\"reindex\" for full rebuild recovery (preflight may block unnecessary ignore-only reindex churn unless allowUnnecessaryReindex=true).",
    inputSchemaZod: () => manageIndexInputSchema,
    execute: async (args: unknown, ctx: ToolContext) => {
        const parsed = manageIndexInputSchema.safeParse(args || {});
        if (!parsed.success) {
            return {
                content: [{
                    type: "text",
                    text: formatZodError("manage_index", parsed.error)
                }],
                isError: true
            };
        }

        const input = parsed.data;

        switch (input.action) {
            case 'create':
                return ctx.toolHandlers.handleIndexCodebase(input);
            case 'reindex':
                return ctx.toolHandlers.handleReindexCodebase(input);
            case 'sync':
                return ctx.toolHandlers.handleSyncCodebase(input);
            case 'status':
                return ctx.toolHandlers.handleGetIndexingStatus(input);
            case 'clear':
                return ctx.toolHandlers.handleClearIndex(input);
            default:
                return {
                    content: [{
                        type: 'text',
                        text: `Error: Unsupported action '${input.action}'. Use one of: create, reindex, sync, status, clear.`
                    }],
                    isError: true
                };
        }
    }
};
