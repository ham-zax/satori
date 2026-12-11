import { GIT_COMMIT_PATTERN } from "@satori-code/core/integration";
import { z } from "zod";
import { withNavigationRevision } from "../core/navigation-revision.js";
import { formatZodError, type McpTool, type ToolContext } from "./types.js";

const revision = z.string().regex(GIT_COMMIT_PATTERN).optional()
    .describe("Require a clean index and checkout at this full Git commit ID.");

function addRevision(build: McpTool["inputSchemaZod"]) {
    return (ctx: ToolContext) => {
        const schema = build(ctx);
        if (!(schema instanceof z.ZodObject)) throw new Error("Expected a navigation input object");
        return schema.safeExtend({ revision });
    };
}

export function revisionAware(tool: McpTool): McpTool {
    // A cursor inherits the original request's pin and cannot override it.
    const continuation = tool.name === "continue_search";
    return {
        ...tool,
        ...(!continuation ? {
            inputSchemaZod: addRevision(tool.inputSchemaZod),
            advertisedInputSchemaZod: addRevision(tool.advertisedInputSchemaZod ?? tool.inputSchemaZod),
        } : {}),
        async execute(args, ctx) {
            let pin: string | undefined;
            if (!continuation && args && typeof args === "object" && "revision" in args) {
                const { revision: value, ...rest } = args;
                const parsed = revision.safeParse(value);
                if (!parsed.success) {
                    return { isError: true, content: [{ type: "text", text: formatZodError(tool.name, parsed.error) }] };
                }
                pin = parsed.data;
                args = rest;
            }
            return withNavigationRevision(tool.name, pin, ctx.requestSignal, () => tool.execute(args, ctx));
        },
    };
}
