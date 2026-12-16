import type { ListToolsResult } from "@modelcontextprotocol/server";
import { z } from "zod";
import { SCRIPT_TOOL_GUIDE } from "../codemode/tool-guide.js";
import { CapabilityResolver, type CapabilityMatrix } from "../core/capabilities.js";
import { architectureOverviewTool } from "./architecture_overview.js";
import { manageIndexTool } from "./manage_index.js";
import { searchCodebaseTool } from "./search_codebase.js";
import { continueSearchTool } from "./continue_search.js";
import { callGraphTool } from "./call_graph.js";
import { tracePathTool } from "./trace_path.js";
import { detectChangesTool } from "./detect_changes.js";
import { fileOutlineTool } from "./file_outline.js";
import { findReferencesTool } from "./find_references.js";
import { readFileTool } from "./read_file.js";
import { listCodebasesTool } from "./list_codebases.js";
import { runScriptTool } from "./run_script.js";
import { McpTool, ToolContext } from "./types.js";
import { revisionAware } from "./revision.js";

type ToolDescriptor = ListToolsResult["tools"][number];
type ToolInputSchema = ToolDescriptor["inputSchema"];
export type McpToolAdvertisement = Readonly<{
    name: string;
    description: string;
    inputSchema: ToolInputSchema;
    annotations?: ToolDescriptor["annotations"];
}>;

const fullToolListByMatrix = new WeakMap<Readonly<CapabilityMatrix>, readonly McpToolAdvertisement[]>();
const compactToolListByMatrix = new WeakMap<Readonly<CapabilityMatrix>, readonly McpToolAdvertisement[]>();

function deepFreeze<T>(value: T): T {
    if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
        Object.freeze(value);
        for (const child of Object.values(value as Record<string, unknown>)) {
            deepFreeze(child);
        }
    }
    return value;
}

function resolveCapabilityCacheWitness(ctx: ToolContext): Readonly<CapabilityMatrix> | undefined {
    const capabilities = ctx.capabilities;
    if (!capabilities || Object.getPrototypeOf(capabilities) !== CapabilityResolver.prototype) {
        return undefined;
    }
    const witness = capabilities.getMatrixWitness();
    return Object.isFrozen(witness) ? witness : undefined;
}

// Only repository navigation tools take this default. read_file.path names a
// file and index mutations always need an explicit target. The catalog is
// shared across sessions, so resolve the root at dispatch, never at schema build.
function workspaceNavigation(tool: McpTool): McpTool {
    const optionalRoot = (build: McpTool["inputSchemaZod"]) => (ctx: ToolContext) => {
        const schema = build(ctx);
        if (!(schema instanceof z.ZodObject)) throw new Error("Expected a navigation input object");
        const field = schema.shape.path;
        return schema.safeExtend({
            path: field.optional().describe(`${field.description} Omit for the sole workspace root.`),
        });
    };
    return revisionAware({
        ...tool,
        inputSchemaZod: optionalRoot(tool.inputSchemaZod),
        advertisedInputSchemaZod: optionalRoot(tool.advertisedInputSchemaZod ?? tool.inputSchemaZod),
        async execute(args, ctx) {
            if (args && typeof args === "object" && !Array.isArray(args) && !("path" in args)) {
                const roots = ctx.workspacePolicy?.roots;
                if (roots?.length !== 1) {
                    return { isError: true, content: [{ type: "text", text:
                        "Supply an absolute repository path when there is no single workspace root." }] };
                }
                args = { ...args, path: roots[0] };
            }
            return tool.execute(args, ctx);
        },
    });
}

export const toolList: McpTool[] = [
    manageIndexTool,
    revisionAware(searchCodebaseTool),
    workspaceNavigation(architectureOverviewTool),
    revisionAware(continueSearchTool),
    workspaceNavigation(callGraphTool),
    workspaceNavigation(tracePathTool),
    workspaceNavigation(findReferencesTool),
    workspaceNavigation(detectChangesTool),
    workspaceNavigation(fileOutlineTool),
    revisionAware(readFileTool),
    listCodebasesTool,
    runScriptTool,
];

export const toolRegistry: Record<string, McpTool> = Object.fromEntries(
    toolList.map((tool) => [tool.name, tool])
);

function isMcpToolEnabled(name: string, ctx: ToolContext): boolean {
    return name !== runScriptTool.name || ctx.codeMode?.enabled !== false;
}

export function isDirectMcpToolEnabled(name: string, ctx: ToolContext): boolean {
    return isMcpToolEnabled(name, ctx) && !(ctx.codeMode?.compact && SCRIPT_TOOL_GUIDE.has(name));
}

export function resolveMcpTool(name: string, ctx: ToolContext): McpTool | undefined {
    return Object.hasOwn(toolRegistry, name) && isMcpToolEnabled(name, ctx)
        ? toolRegistry[name]
        : undefined;
}

/** Project the server schema into the dialect validated by MCP clients. */
function normalizeAdvertisedSchema(value: unknown, compact: boolean): void {
    if (value === null || typeof value !== "object") return;
    if (Array.isArray(value)) {
        for (const child of value) normalizeAdvertisedSchema(child, compact);
        return;
    }
    const schema = value as Record<string, unknown>;
    // Compact keeps the tool-level guide and all validation keywords.
    if (compact && typeof schema.description === "string") delete schema.description;
    // Let spelling aliases reach server-side normalization before strict validation.
    if (schema.additionalProperties === false) delete schema.additionalProperties;
    if (schema.type === "integer" && schema.exclusiveMinimum === 0) {
        schema.minimum = Math.max(1, typeof schema.minimum === "number" ? schema.minimum : 1);
        delete schema.exclusiveMinimum;
    }
    if (Object.hasOwn(schema, "const") && !Object.hasOwn(schema, "enum")) {
        schema.enum = [schema.const];
        delete schema.const;
    }
    for (const child of Object.values(schema)) normalizeAdvertisedSchema(child, compact);
}

function toJsonSchema(schema: z.ZodType, compact: boolean): ToolInputSchema {
    const jsonSchema = z.toJSONSchema(schema, {
        target: 'draft-2020-12',
        io: 'input',
        reused: 'inline',
    }) as Record<string, unknown>;

    // MCP 2025-11-25 defaults to JSON Schema 2020-12, so omit redundant $schema metadata.
    delete jsonSchema.$schema;
    normalizeAdvertisedSchema(jsonSchema, compact);
    if (jsonSchema.type !== 'object') {
        throw new Error(`MCP tool inputSchema root must have type "object", got ${String(jsonSchema.type)}`);
    }
    return jsonSchema as ToolInputSchema;
}

// Published outline and inventory reads do not schedule indexing or touch watchers.
const readOnlyTools = new Set([fileOutlineTool.name, listCodebasesTool.name]);
const readOnlyAnnotations = Object.freeze({ readOnlyHint: true });

function buildAllMcpTools(ctx: ToolContext): McpToolAdvertisement[] {
    return toolList.map((tool) => ({
        name: tool.name,
        description: tool.description(ctx),
        inputSchema: toJsonSchema((tool.advertisedInputSchemaZod ?? tool.inputSchemaZod)(ctx), ctx.codeMode?.compact === true),
        ...(readOnlyTools.has(tool.name) ? { annotations: readOnlyAnnotations } : {}),
    }));
}

export function buildMcpToolList(ctx: ToolContext): McpToolAdvertisement[] {
    return buildAllMcpTools(ctx).filter((tool) => isDirectMcpToolEnabled(tool.name, ctx));
}

export function getMcpToolList(ctx: ToolContext): McpToolAdvertisement[] {
    const witness = resolveCapabilityCacheWitness(ctx);
    if (!witness) {
        return buildMcpToolList(ctx);
    }
    const cache = ctx.codeMode?.compact ? compactToolListByMatrix : fullToolListByMatrix;
    let cached = cache.get(witness);
    if (!cached) {
        // Profile-specific schemas are cached separately. Apply availability per session.
        cached = deepFreeze(buildAllMcpTools(ctx));
        cache.set(witness, cached);
    }
    return cached.filter((tool) => isDirectMcpToolEnabled(tool.name, ctx));
}
