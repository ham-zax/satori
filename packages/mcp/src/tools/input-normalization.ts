import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { CapabilityResolver, type CapabilityMatrix } from "../core/capabilities.js";
import type { McpTool, ToolContext } from "./types.js";

/**
 * Schema-driven argument normalization boundary for MCP tool invocations.
 *
 * Design policy — Permissive vs. Strict:
 *
 * PERMISSIVE (harmless model formatting variance, normalized before Zod):
 * - Property-name casing aliases across declared object properties
 *   (`camelCase` <-> `snake_case` <-> `kebab-case` <-> `PascalCase`),
 *   only when a unique canonical key exists in the target object schema.
 * - Unambiguous base-10 integer strings (e.g. `"434"`, `" 2 "`) when the
 *   target schema expects `integer` (or numeric literal) and does NOT accept `string`.
 * - Unambiguous JSON boolean strings (`"true"`, `"false"`, case-insensitive,
 *   trimmed) when the target schema expects `boolean` and does NOT accept `string`.
 *
 * STRICT (never relaxed — always fail closed):
 * - Advertised `tools/list` JSON schemas stay single-style and unchanged.
 * - Conflicting dual-case keys (e.g. `start_line: 10` and `startLine: 20`)
 *   fail immediately with an explicit conflict error.
 * - Unknown / hallucinated property names are preserved untouched so `.strict()`
 *   Zod schemas reject them explicitly.
 * - Free-form map schemas (`z.record`, e.g. `search_codebase.flags`) are never
 *   key-renamed or coerced.
 * - Ambiguous numeric/boolean strings (`"12.5"`, `"2.0"`, `"1e3"`, `"0x10"`,
 *   `"yes"`, `"no"`, `"1"`, `"0"`, `""`) are never coerced.
 * - Domain, enum, range, path-policy, and mutual-exclusivity invariants remain
 *   strictly enforced by each tool's Zod schema and handler.
 */

export interface JsonSchemaNode {
    type?: string | readonly string[];
    const?: unknown;
    enum?: readonly unknown[];
    properties?: Record<string, JsonSchemaNode>;
    additionalProperties?: boolean | JsonSchemaNode;
    items?: JsonSchemaNode | readonly JsonSchemaNode[];
    anyOf?: readonly JsonSchemaNode[];
    oneOf?: readonly JsonSchemaNode[];
    allOf?: readonly JsonSchemaNode[];
}

export type ToolInputNormalizationResult =
    | { ok: true; value: unknown }
    | { ok: false; error: string };

const IDENTIFIER_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9_-]*$/;
const BASE10_INTEGER_PATTERN = /^[+-]?\d+$/;
const AMBIGUOUS = Symbol("ambiguous-casing-alias");

const schemaCacheByMatrix = new WeakMap<Readonly<CapabilityMatrix>, Map<string, JsonSchemaNode>>();

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
        return false;
    }
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

function canonicalKeyToken(key: string): string | null {
    if (!IDENTIFIER_KEY_PATTERN.test(key)) {
        return null;
    }
    return key.replace(/[_-]+/g, "").toLowerCase();
}

function isEmptySchemaNode(node: JsonSchemaNode | undefined): boolean {
    if (!node) return true;
    return node.type === undefined
        && node.const === undefined
        && node.enum === undefined
        && node.properties === undefined
        && node.additionalProperties === undefined
        && node.items === undefined
        && node.anyOf === undefined
        && node.oneOf === undefined
        && node.allOf === undefined;
}

function mergeSchemaNodes(primary: JsonSchemaNode, secondary?: JsonSchemaNode): JsonSchemaNode {
    if (!secondary || isEmptySchemaNode(secondary)) return primary;
    if (isEmptySchemaNode(primary)) return secondary;

    const merged: JsonSchemaNode = { ...secondary, ...primary };
    if (primary.properties || secondary.properties) {
        const mergedProps: Record<string, JsonSchemaNode> = {
            ...(secondary.properties ?? {}),
        };
        for (const [key, propSchema] of Object.entries(primary.properties ?? {})) {
            mergedProps[key] = mergeSchemaNodes(propSchema, mergedProps[key]);
        }
        merged.properties = mergedProps;
    }
    return merged;
}

function toNormalizationJsonSchema(schema: z.ZodType): JsonSchemaNode {
    return z.toJSONSchema(schema, {
        target: "draft-2020-12",
        io: "input",
        reused: "inline",
        unrepresentable: "any",
    }) as JsonSchemaNode;
}

function resolveCapabilityCacheWitness(ctx: ToolContext): Readonly<CapabilityMatrix> | undefined {
    const capabilities = ctx.capabilities;
    if (!capabilities || Object.getPrototypeOf(capabilities) !== CapabilityResolver.prototype) {
        return undefined;
    }
    const witness = capabilities.getMatrixWitness();
    return Object.isFrozen(witness) ? witness : undefined;
}

export function buildToolNormalizationSchema(tool: McpTool, ctx: ToolContext): JsonSchemaNode {
    const witness = resolveCapabilityCacheWitness(ctx);
    if (witness) {
        const byTool = schemaCacheByMatrix.get(witness);
        const cached = byTool?.get(tool.name);
        if (cached) return cached;
    }

    const primary = toNormalizationJsonSchema(tool.inputSchemaZod(ctx));
    const secondary = tool.advertisedInputSchemaZod
        ? toNormalizationJsonSchema(tool.advertisedInputSchemaZod(ctx))
        : undefined;
    const merged = mergeSchemaNodes(primary, secondary);

    if (witness) {
        let byTool = schemaCacheByMatrix.get(witness);
        if (!byTool) {
            byTool = new Map<string, JsonSchemaNode>();
            schemaCacheByMatrix.set(witness, byTool);
        }
        byTool.set(tool.name, merged);
    }
    return merged;
}

function collectBranches(node: JsonSchemaNode): readonly JsonSchemaNode[] {
    const out: JsonSchemaNode[] = [node];
    if (Array.isArray(node.anyOf)) {
        for (const branch of node.anyOf) out.push(...collectBranches(branch));
    }
    if (Array.isArray(node.oneOf)) {
        for (const branch of node.oneOf) out.push(...collectBranches(branch));
    }
    if (Array.isArray(node.allOf)) {
        for (const branch of node.allOf) out.push(...collectBranches(branch));
    }
    return out;
}

function hasSchemaType(node: JsonSchemaNode, target: string): boolean {
    if (node.type === target) return true;
    if (Array.isArray(node.type) && node.type.includes(target)) return true;
    return false;
}

function schemaAcceptsString(node: JsonSchemaNode): boolean {
    for (const branch of collectBranches(node)) {
        if (hasSchemaType(branch, "string")) return true;
        if (typeof branch.const === "string") return true;
        if (Array.isArray(branch.enum) && branch.enum.some((entry) => typeof entry === "string")) {
            return true;
        }
    }
    return false;
}

function schemaExpectsInteger(node: JsonSchemaNode): boolean {
    for (const branch of collectBranches(node)) {
        if (hasSchemaType(branch, "integer")) return true;
        if (typeof branch.const === "number" && Number.isSafeInteger(branch.const)) return true;
        if (
            Array.isArray(branch.enum)
            && branch.enum.length > 0
            && branch.enum.every((entry) => typeof entry === "number" && Number.isSafeInteger(entry))
        ) {
            return true;
        }
    }
    return false;
}

function schemaExpectsBoolean(node: JsonSchemaNode): boolean {
    for (const branch of collectBranches(node)) {
        if (hasSchemaType(branch, "boolean")) return true;
        if (typeof branch.const === "boolean") return true;
        if (
            Array.isArray(branch.enum)
            && branch.enum.length > 0
            && branch.enum.every((entry) => typeof entry === "boolean")
        ) {
            return true;
        }
    }
    return false;
}

function collectObjectProperties(node: JsonSchemaNode): Record<string, JsonSchemaNode> | null {
    const merged: Record<string, JsonSchemaNode> = {};
    let sawProperties = false;
    for (const branch of collectBranches(node)) {
        if (!branch.properties) continue;
        sawProperties = true;
        for (const [key, propSchema] of Object.entries(branch.properties)) {
            if (!Object.hasOwn(merged, key)) {
                merged[key] = propSchema;
            } else {
                merged[key] = {
                    anyOf: [merged[key], propSchema],
                };
            }
        }
    }
    return sawProperties ? merged : null;
}

function collectArrayItemSchema(node: JsonSchemaNode): JsonSchemaNode | null {
    const itemSchemas: JsonSchemaNode[] = [];
    for (const branch of collectBranches(node)) {
        if (branch.items && !Array.isArray(branch.items)) {
            itemSchemas.push(branch.items as JsonSchemaNode);
        }
    }
    if (itemSchemas.length === 0) return null;
    return itemSchemas.length === 1 ? itemSchemas[0] : { anyOf: itemSchemas };
}

function normalizeScalarString(raw: string, schema: JsonSchemaNode): unknown {
    if (schemaAcceptsString(schema)) {
        return raw;
    }
    if (schemaExpectsInteger(schema)) {
        const trimmed = raw.trim();
        if (BASE10_INTEGER_PATTERN.test(trimmed)) {
            const parsed = Number(trimmed);
            if (Number.isSafeInteger(parsed)) {
                return parsed === 0 ? 0 : parsed;
            }
        }
        return raw;
    }
    if (schemaExpectsBoolean(schema)) {
        const lowered = raw.trim().toLowerCase();
        if (lowered === "true") return true;
        if (lowered === "false") return false;
        return raw;
    }
    return raw;
}

function normalizeNode(
    toolName: string,
    value: unknown,
    schema: JsonSchemaNode,
    fieldPath: readonly string[],
): ToolInputNormalizationResult {
    if (typeof value === "string") {
        return { ok: true, value: normalizeScalarString(value, schema) };
    }
    if (Array.isArray(value)) {
        const itemSchema = collectArrayItemSchema(schema);
        if (!itemSchema) {
            return { ok: true, value };
        }
        const normalizedItems: unknown[] = [];
        for (let i = 0; i < value.length; i += 1) {
            const itemResult = normalizeNode(toolName, value[i], itemSchema, [...fieldPath, String(i)]);
            if (!itemResult.ok) return itemResult;
            normalizedItems.push(itemResult.value);
        }
        return { ok: true, value: normalizedItems };
    }
    if (!isPlainRecord(value)) {
        return { ok: true, value };
    }

    const properties = collectObjectProperties(schema);
    // Preserve free-form maps (e.g. z.record like search_codebase.flags) untouched.
    if (!properties) {
        return { ok: true, value };
    }

    const exactKeys = new Set(Object.keys(properties));
    const aliasByToken = new Map<string, string | typeof AMBIGUOUS>();
    for (const canonicalKey of exactKeys) {
        const token = canonicalKeyToken(canonicalKey);
        if (!token) continue;
        if (!aliasByToken.has(token)) {
            aliasByToken.set(token, canonicalKey);
        } else if (aliasByToken.get(token) !== canonicalKey) {
            aliasByToken.set(token, AMBIGUOUS);
        }
    }

    const output: Record<string, unknown> = {};
    const seenRawKeyByCanonical = new Map<string, string>();

    for (const [rawKey, rawVal] of Object.entries(value)) {
        let targetKey = rawKey;
        if (!exactKeys.has(rawKey)) {
            const token = canonicalKeyToken(rawKey);
            const resolved = token ? aliasByToken.get(token) : undefined;
            if (typeof resolved === "string") {
                targetKey = resolved;
            }
        }

        const propSchema = exactKeys.has(targetKey) ? properties[targetKey] : undefined;
        let normalizedVal: unknown = rawVal;
        if (propSchema) {
            const childResult = normalizeNode(toolName, rawVal, propSchema, [...fieldPath, targetKey]);
            if (!childResult.ok) return childResult;
            normalizedVal = childResult.value;
        }

        if (seenRawKeyByCanonical.has(targetKey)) {
            const existingVal = output[targetKey];
            if (!isDeepStrictEqual(existingVal, normalizedVal)) {
                const previousKey = seenRawKeyByCanonical.get(targetKey);
                const fullPath = [...fieldPath, targetKey].join(".");
                return {
                    ok: false,
                    error: `Error: Invalid arguments for '${toolName}'. ${fullPath}: conflicting values provided via '${previousKey}' and '${rawKey}'.`,
                };
            }
            continue;
        }

        output[targetKey] = normalizedVal;
        seenRawKeyByCanonical.set(targetKey, rawKey);
    }

    return { ok: true, value: output };
}

export function normalizeToolArguments(
    toolName: string,
    rawArgs: unknown,
    schema: JsonSchemaNode,
): ToolInputNormalizationResult {
    if (rawArgs === undefined || rawArgs === null) {
        return { ok: true, value: rawArgs };
    }
    return normalizeNode(toolName, rawArgs, schema, []);
}

export function normalizeToolArgumentsForTool(
    tool: McpTool,
    rawArgs: unknown,
    ctx: ToolContext,
): ToolInputNormalizationResult {
    const schema = buildToolNormalizationSchema(tool, ctx);
    return normalizeToolArguments(tool.name, rawArgs, schema);
}
