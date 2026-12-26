import fs from "node:fs";
import path from "node:path";
import { buildToolContext } from "./navigation-hook.js";

/**
 * Antigravity tool hooks cannot add model text, so PostToolUse records a hint and the next
 * PreInvocation delivers it. Each event is its own process; the throttle state lives in the
 * conversation's artifact directory.
 */

// Cheap check so unrelated commands skip the workspace probe.
const LOOKUP = /\b(?:rg|grep|sed|nl|head|tail|cat)\b/;

type State = { seen: string[]; streak: number; cooldown: number; recovery: boolean; pending: string | null };

function record(value: unknown): Record<string, unknown> | undefined {
    return value && typeof value === "object" ? value as Record<string, unknown> : undefined;
}

function stateFile(payload: unknown): string | undefined {
    const directory = record(payload)?.artifactDirectoryPath;
    return typeof directory === "string" && path.isAbsolute(directory)
        ? path.join(directory, "scratch", ".satori_nudge.json") : undefined;
}

function load(file: string): State {
    try {
        const state = JSON.parse(fs.readFileSync(file, "utf8")) as State;
        if (Array.isArray(state.seen)) return state;
    } catch {
        // A missing or damaged state file starts the conversation over.
    }
    return { seen: [], streak: 0, cooldown: 0, recovery: false, pending: null };
}

function save(file: string, state: State): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(state), { mode: 0o600 });
}

/** The kind of lookup a Satori tool replaces; null for Satori tools that replace none. */
function satoriTool(call: Record<string, unknown>): string | null | undefined {
    const name = call.name === "call_mcp_tool"
        ? (record(call.args)?.ServerName === "satori" ? record(call.args)?.ToolName : undefined)
        : /^mcp_satori_(.+)$/.exec(String(call.name))?.[1];
    if (typeof name !== "string") return;
    if (name === "run_script") return "combo";
    if (name === "read_file" || name === "file_outline") return "read";
    return ["search_codebase", "continue_search", "call_graph", "find_references", "detect_changes",
        "trace_path", "architecture_overview"].includes(name) ? "search" : null;
}

export function recordAgyToolUse(payload: unknown, stateRoot?: string): void {
    const event = record(payload);
    const call = record(event?.toolCall);
    const file = stateFile(payload);
    if (!event || !call || !file) return;
    const state = load(file);
    const failed = Boolean(event.error);
    const skip = state.recovery;
    const satori = satoriTool(call);
    state.recovery = satori !== undefined && failed;
    state.cooldown = Math.max(0, state.cooldown - 1);
    const remember = (kind: string) => {
        if (!state.seen.includes(kind)) state.seen.push(kind);
        state.cooldown = 6;
        state.streak = 0;
    };
    if (satori !== undefined) {
        if (satori) remember(satori);
        state.pending = null;
        return save(file, state);
    }
    const args = record(call.args);
    const command = args?.CommandLine;
    const hint = call.name === "run_command" && !failed && !skip && typeof command === "string" && LOOKUP.test(command)
        ? buildToolContext(args?.Cwd || event.cwd, "Bash", { command }, stateRoot) : null;
    if (!hint) {
        state.streak = 0;
        return save(file, state);
    }
    state.streak++;
    // One hint of each kind, then again only during a run of lookups. Antigravity hooks
    // never see the tool result, so unlike other clients its size cannot gate a repeat.
    if (!state.seen.includes(hint.kind) || (state.streak >= 3 && !state.cooldown)) {
        remember(hint.kind);
        state.pending = hint.additionalContext;
    }
    save(file, state);
}

export function takeAgyHint(payload: unknown): string | undefined {
    const file = stateFile(payload);
    if (!file) return;
    const state = load(file);
    if (!state.pending) return;
    const hint = state.pending;
    state.pending = null;
    save(file, state);
    return hint;
}
