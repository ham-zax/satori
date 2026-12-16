import type { CodemodeSandbox, CodemodeTool } from "@earendil-works/pi-codemode";
import { parseCodemodeSource, type ParsedCodemodeSource } from "@earendil-works/pi-codemode/source";
import { usesManagedFormat } from "../tools/managed-format.js";
import { withScriptRevisionScope } from "../core/navigation-revision.js";
import { hasExactSymbolMarker } from "../core/symbol-context-public-contract.js";
import type { ToolContext, ToolResponse } from "../tools/types.js";
import { configureDownstream, type DownstreamClientPool } from "./downstream.js";
import { SCRIPT_ALL_TOOL_GUIDES } from "./tool-guide.js";

const LOCAL_TOOLS = [
    "architecture_overview",
    "call_graph",
    "continue_search",
    "detect_changes",
    "file_outline",
    "find_references",
    "list_codebases",
    "manage_index",
    "read_file",
    "search_codebase",
    "trace_path",
] as const;
const MAX_SCRIPTS = 4;
const MAX_CALLS = 32;
const MAX_PARALLEL_CALLS = 4;
const TIMEOUT_MS = 30_000;
const HEAP_BYTES = 256 * 1024 * 1024;
const OUTPUT_BYTES = 16 * 1024;
const ERROR_BYTES = 1024;
const TOOL_RESULT_BYTES = 1024 * 1024;

let activeScripts = 0;
let activeWorkers = 0;

function bound(text: string, maxBytes: number): string {
    if (Buffer.byteLength(text) <= maxBytes) return text;
    const suffix = "\n[truncated]";
    const bytes = Buffer.from(text);
    let end = maxBytes - suffix.length;
    while ((bytes[end] & 0xc0) === 0x80) end -= 1;
    return bytes.subarray(0, end).toString("utf8") + suffix;
}

function errorMessage(error: unknown): string {
    return bound(error instanceof Error ? error.message : String(error), ERROR_BYTES);
}

function clamp(value: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, value));
}

type ScriptToolResult = {
    content?: ReadonlyArray<{ type: string; text?: unknown }>;
    isError?: boolean;
    structuredContent?: unknown;
};

function nestedValue(name: string, result: ScriptToolResult, decodeJson: boolean): unknown {
    const text = (result.content ?? [])
        .filter((block) => block.type === "text" && typeof block.text === "string")
        .map((block) => block.text).join("\n");
    if (result.isError) throw new Error(bound(text || `Tool '${name}' failed.`, ERROR_BYTES));
    if (result.structuredContent !== undefined) {
        if (Buffer.byteLength(JSON.stringify(result.structuredContent)) > TOOL_RESULT_BYTES) {
            throw new Error("Nested tool result exceeds 1 MiB.");
        }
        return result.structuredContent;
    }
    if (Buffer.byteLength(text) > TOOL_RESULT_BYTES) throw new Error("Nested tool result exceeds 1 MiB.");
    if (decodeJson) {
        try {
            return JSON.parse(text) as unknown;
        } catch {
            // Some Satori requests explicitly choose text presentation.
        }
    }
    return text;
}

function scriptResult(text: string, isError = false, outputBytes = OUTPUT_BYTES): ToolResponse {
    return {
        content: [{ type: "text", text: bound(text, outputBytes) }],
        ...(isError ? { isError: true } : {}),
    };
}

export async function runScript(options: {
    code: string;
    callSessionTool: NonNullable<ToolContext["callSessionTool"]>;
    configPath?: string;
    signal?: AbortSignal;
    timeoutMs?: number;
    store?: Record<string, unknown>;
    downstreamPool?: DownstreamClientPool;
}): Promise<ToolResponse> {
    if (activeScripts >= MAX_SCRIPTS) return scriptResult("All CodeMode script slots are busy.", true);
    let parsed: ParsedCodemodeSource;
    try {
        parsed = parseCodemodeSource(options.code);
    } catch (error) {
        return scriptResult(errorMessage(error), true);
    }
    const timeoutMs = options.timeoutMs ?? clamp(parsed.options.timeoutMs ?? TIMEOUT_MS, 1_000, 60_000);
    const outputBytes = parsed.options.maxOutputTokens !== undefined
        ? Math.min(OUTPUT_BYTES, Math.max(256, Math.floor(parsed.options.maxOutputTokens * 4)))
        : OUTPUT_BYTES;
    activeScripts += 1;
    const scope = new AbortController();
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(new Error("Script timed out.")), timeoutMs);
    timer.unref();
    const signal = AbortSignal.any([scope.signal, timeout.signal, ...(options.signal ? [options.signal] : [])]);
    const pending: Promise<void>[] = [];
    const active = new Set<Promise<void>>();
    let sandbox: CodemodeSandbox | undefined;
    let downstream: Awaited<ReturnType<typeof configureDownstream>> | undefined;

    function tool(name: string, invoke: (args: unknown, signal: AbortSignal) => Promise<unknown>): CodemodeTool {
        return {
            name,
            description: SCRIPT_ALL_TOOL_GUIDES.get(name),
            inputSchema: { type: "object", additionalProperties: true },
            execute(args, context) {
                const callSignal = AbortSignal.any([signal, context.signal]);
                callSignal.throwIfAborted();
                if (pending.length >= MAX_CALLS) throw new Error(`Script tool call limit reached (${MAX_CALLS}).`);
                const work = (async () => {
                    while (active.size >= MAX_PARALLEL_CALLS) {
                        await Promise.race(active);
                        callSignal.throwIfAborted();
                    }
                    callSignal.throwIfAborted();
                    // Start on the next microtask so the active set owns the call before dispatch.
                    const invocation = Promise.resolve().then(() => {
                        callSignal.throwIfAborted();
                        return invoke(args, callSignal);
                    });
                    const settled = invocation.then(() => undefined, () => undefined);
                    active.add(settled);
                    try {
                        return await invocation;
                    } catch (error) {
                        throw new Error(errorMessage(error), { cause: error });
                    } finally {
                        active.delete(settled);
                    }
                })();
                // The sandbox may discard its own promise on abort or unawaited script completion.
                // Keep the actual dispatcher work owned until it settles.
                pending.push(work.then(() => undefined, () => undefined));
                return work;
            },
        };
    }

    try {
        signal.throwIfAborted();
        const { CodemodeSandbox, toCodemodeIdentifier } = await import("@earendil-works/pi-codemode");
        if (options.configPath) {
            downstream = await configureDownstream(
                options.configPath, LOCAL_TOOLS, toCodemodeIdentifier, signal, options.downstreamPool);
        }
        const tools = LOCAL_TOOLS.map((name) => tool(name, async (args, callSignal) => {
            if (name === "manage_index"
                && (args === null || typeof args !== "object" || !("action" in args) || args.action !== "status")) {
                throw new Error("CodeMode supports only manage_index action='status'. Call manage_index directly for index mutations.");
            }
            const read = args as {
                mode?: string;
                format?: string;
                targets?: unknown;
                presentation?: string;
                symbol?: unknown;
                open_symbol?: unknown;
            } | null;
            const symbol = read?.symbol;
            const decodeJson = read?.format !== "text" && (
                name !== "read_file"
                || (Array.isArray(read?.targets) && read.format === "json")
                || read?.mode === "annotated"
                || read?.presentation === "compact"
                || (typeof symbol === "string" && symbol.trim().length > 0)
                || hasExactSymbolMarker(read?.open_symbol)
            );
            // Scripts consume structured hits even when the launcher defaults to compact text.
            const request = usesManagedFormat(name, args) && args && typeof args === "object"
                && !Array.isArray(args) && read?.format === undefined ? { ...args, format: "json" } : args;
            return nestedValue(name, await options.callSessionTool(name, request, callSignal), decodeJson);
        }));
        for (const [name, invoke] of downstream?.tools ?? []) {
            tools.push(tool(name, async (args, callSignal) =>
                nestedValue(name, await invoke(args ?? {}, callSignal), false)));
        }
        const activeSandbox = new CodemodeSandbox({
            tools,
            timeoutMs: Infinity,
            memoryLimitBytes: HEAP_BYTES,
            acquireWorker() {
                signal.throwIfAborted();
                if (activeWorkers >= MAX_SCRIPTS) throw new Error("All CodeMode worker slots are busy.");
                activeWorkers += 1;
                return () => { activeWorkers -= 1; };
            },
        });
        sandbox = activeSandbox;
        const result = await withScriptRevisionScope(() => activeSandbox.execute(parsed.code, {
            signal,
            ...(options.store ? { store: options.store } : {}),
        }));
        if (timeout.signal.aborted) return scriptResult("Script timed out.", true, outputBytes);
        if (!result.ok) return scriptResult(`Script ${result.error.kind}: ${errorMessage(result.error.message)}`, true, outputBytes);
        if (options.store && result.storeWrites) {
            for (const key of result.storeWrites.delete) delete options.store[key];
            Object.assign(options.store, result.storeWrites.set);
        }
        const parts = result.output.map((item) => item.type === "text" ? item.text : "[image omitted]");
        if (result.value !== undefined) {
            parts.push(typeof result.value === "string" ? result.value : JSON.stringify(result.value));
        }
        return scriptResult(parts.join("\n"), false, outputBytes);
    } catch (error) {
        return scriptResult(errorMessage(error), true, outputBytes);
    } finally {
        clearTimeout(timer);
        scope.abort();
        // Close downstream pipes before waiting for callbacks. The local dispatcher work
        // can outlive the sandbox, and the outer MCP operation owns its session resources.
        try {
            await Promise.allSettled([sandbox?.close(), downstream?.close(), ...pending]);
        } finally {
            activeScripts -= 1;
        }
    }
}
