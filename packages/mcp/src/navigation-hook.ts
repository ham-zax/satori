import fs from "node:fs";
import path from "node:path";
import { probeCurrentPublicationForPath } from "@satori-code/core/integration";
import { parseNavigationCommand, type NavigationOperation } from "./navigation-command.js";
import { navigationHint } from "./navigation-guidance.js";
import { navigationBatchKind, navigationSteps, type NavigationStep } from "./navigation-script.js";

const TRANSCRIPT_LIMIT_BYTES = 256 * 1024;

export type NavigationContext = { kind: NavigationOperation["kind"]; additionalContext: string };

export interface PreToolUseHookOutput {
    hookSpecificOutput: { hookEventName: "PreToolUse"; additionalContext: string };
}

function record(value: unknown): Record<string, unknown> | undefined {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    return value as Record<string, unknown>;
}

function navigationOperation(tool: unknown, input: unknown): NavigationOperation | null {
    const args = record(input);
    if (tool === "Grep") {
        if (typeof args?.pattern !== "string" || !args.pattern) return null;
        const target = args.path === undefined ? "." : args.path;
        return typeof target === "string" && target ? { kind: "search", targets: [{path:target, search:true}] } : null;
    }
    if (tool !== "Bash" || typeof args?.command !== "string") return null;
    return parseNavigationCommand(args.command);
}

function targetInWorkspace(target: string, cwd: string, root: string, kind: NavigationOperation["kind"]): boolean {
    const resolved = fs.realpathSync.native(path.resolve(cwd, target));
    const relative = path.relative(root, resolved);
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return false;
    const stat = fs.statSync(resolved);
    return stat.isFile() || (kind === "search" && stat.isDirectory());
}

function satoriNavigationKind(tool: unknown): NavigationOperation["kind"] | undefined {
    if (typeof tool !== "string") return;
    if (/^mcp__satori__(search_codebase|continue_search|call_graph|find_references|architecture_overview|trace_path|detect_changes)$/.test(tool)) return "search";
    if (tool === "mcp__satori__run_script") return "combo";
    if (tool === "mcp__satori__file_outline") return "read";
    if (tool === "mcp__satori__read_file") return "read";
    return undefined;
}

function codexToolName(name: unknown): unknown {
    return name === "exec_command" || name === "shell_command" || name === "shell" ? "Bash" : name;
}

function codexToolInput(input: unknown): unknown {
    const args = record(input);
    return typeof args?.cmd === "string" && args.command === undefined ? { command: args.cmd } : input;
}

type Action = { via: "satori" | "shell"; tool?: string; kind: NavigationOperation["kind"] } | "other";

function codexExecAction(source: unknown, cwd: unknown): Action {
    if (typeof source !== "string") return "other";
    let action: Action = "other";
    // Skip strings and comments, and recognize direct tool references without running the cell.
    const tokens = /\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`|\btools\.(\w+)\s*\(/g;
    // Match a literal shell command in a flat argument object. Dynamic expressions are unknown.
    const shell = /\s*\{\s*(?:(?:\w+|"\w+"|'\w+')\s*:\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|-?\d+(?:\.\d+)?|true|false|null)\s*,\s*)*?(?:command|cmd|"command"|"cmd"|'command'|'cmd')\s*:\s*("(?:\\.|[^"\\])*"|'[^'\\\r\n]*'|`[^`\\$]*`)\s*(?=[,}])/y;
    for (const match of source.matchAll(tokens)) {
        const tool = match[1];
        const kind = satoriNavigationKind(tool);
        if (kind) return {via:"satori", kind, tool};
        if (tool !== "exec_command") continue;
        shell.lastIndex = match.index + match[0].length;
        const literal = shell.exec(source)?.[1];
        if (!literal) continue;
        let command: unknown;
        try {
            command = literal.startsWith('"') ? JSON.parse(literal) : literal.slice(1, -1);
        } catch {
            // A JavaScript escape outside JSON's grammar leaves the command unknown.
            continue;
        }
        const shellKind = navigationOperation("Bash", {command})?.kind ?? scriptKind("Bash", {command}, cwd);
        if (shellKind) action = {via:"shell", kind:shellKind};
    }
    return action;
}

function transcriptToolUses(item: Record<string, unknown>, codex: boolean) {
    if (codex && item.type === "response_item") {
        const payload = record(item.payload);
        if (payload?.type !== "function_call") return [];
        return [{ id: payload.call_id, tool: payload.name, input: payload.arguments }];
    }
    if (!codex && item.type === "assistant") {
        const content = record(item.message)?.content;
        if (!Array.isArray(content)) return [];
        return content.flatMap((block) => {
            const use = record(block);
            return use?.type === "tool_use" ? [{ id: use.id, tool: use.name, input: use.input }] : [];
        });
    }
    return [];
}

function isRecoveryResult(value: unknown, tool: string, depth = 0): boolean {
    if (depth > 5) return false;
    if (Array.isArray(value)) return value.some(item => isRecoveryResult(item, tool, depth + 1));
    if (typeof value === "string") {
        const text = value.trimStart();
        if (/(?:file_outline|call_graph)$/.test(tool) && /^(?:not_ready|indexing|not_indexed)\b/.test(text)) return true;
        if (/^(?:find_references|detect_changes|architecture_overview|trace_path) (?:not_ready|indexing|not_indexed)\b/.test(text)
            && tool.endsWith(text.split(" ", 1)[0])) return true;
        if (/^(?:status=(?:not_ready|indexing|index_failed|error)|code=(?:FILE_TOO_LARGE|FILE_NOT_PUBLISHED))\b/.test(text)) return true;
        if (!text.startsWith("{") && !text.startsWith("[")) return false;
        try { return isRecoveryResult(JSON.parse(text), tool, depth + 1); } catch { return false; }
    }
    const row = record(value);
    if (!row) return false;
    if (row.is_error === true || row.isError === true || row.failed === true) return true;
    if (row.status === "ok") return false;
    if (row.status === "not_ready" || row.status === "index_failed" || row.status === "error"
        || row.code === "FILE_TOO_LARGE" || row.code === "FILE_NOT_PUBLISHED") return true;
    return isRecoveryResult(row.content ?? row.text, tool, depth + 1);
}

function navigationDecision(
    transcriptPath: unknown,
    toolUseId: unknown,
    kind: NavigationOperation["kind"],
    codex: boolean,
    cwd: unknown,
): boolean {
    if (typeof toolUseId !== "string" || !toolUseId || typeof transcriptPath !== "string"
        || !path.isAbsolute(transcriptPath) || path.extname(transcriptPath) !== ".jsonl") return false;
    const fd = fs.openSync(transcriptPath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
    try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.size === 0) return false;
        const truncated = stat.size > TRANSCRIPT_LIMIT_BYTES;
        // Include the byte just before the window to find its first JSONL boundary.
        const start = truncated ? stat.size - TRANSCRIPT_LIMIT_BYTES - 1 : 0;
        const buffer = Buffer.alloc(stat.size - start);
        if (fs.readSync(fd, buffer, 0, buffer.length, start) !== buffer.length) return false;
        const firstLineEnd = truncated ? buffer.indexOf(0x0a) : -1;
        // One oversized Claude record hides recent history; a repeat beats staying silent.
        if (truncated && (firstLineEnd === -1 || firstLineEnd === buffer.length - 1)) return !codex;
        const pendingExecs = new Map<string, Action>();
        const satoriCalls = new Map<string, string>();
        const seen = new Set<NavigationOperation["kind"]>();
        let streak = 0;
        let cooldown = 0;
        let recovery = false;
        const observe = (action: Action, id: unknown) => {
            const skip = recovery;
            recovery = false;
            cooldown = Math.max(0, cooldown - 1);
            if (action === "other" || action.via === "satori") {
                streak = 0;
                if (action !== "other") {
                    if (typeof id === "string") satoriCalls.set(id, action.tool ?? "");
                    seen.add(action.kind);
                    cooldown = 6;
                }
                return;
            }
            if (skip) { streak = 0; return; }
            streak++;
            if (!seen.has(action.kind) || (streak >= 3 && !cooldown)) {
                seen.add(action.kind);
                cooldown = 6;
                streak = 0;
            }
        };
        const decide = () => !recovery && (!seen.has(kind) || (streak >= 2 && cooldown <= 1));
        const resultFor = (id: unknown, output: unknown) => {
            if (typeof id !== "string") return;
            const tool = satoriCalls.get(id);
            if (!tool) return;
            satoriCalls.delete(id);
            if (isRecoveryResult(output, tool)) recovery = true;
        };
        // The client may already have saved the current tool call.
        for (const line of buffer.toString("utf8", firstLineEnd + 1).split("\n")) {
            if (!line.trim()) continue;
            const item = record(JSON.parse(line));
            if (!item || typeof item.type !== "string") return false;
            if (codex && item.type === "response_item") {
                const payload = record(item.payload);
                const id = payload?.call_id;
                if (typeof id === "string" && payload?.type === "custom_tool_call" && payload.name === "exec") {
                    if (id === toolUseId) return decide();
                    pendingExecs.set(id, codexExecAction(payload.input, cwd));
                }
                if (typeof id === "string" && payload?.type === "custom_tool_call_output" && pendingExecs.has(id)) {
                    observe(pendingExecs.get(id)!, id);
                    pendingExecs.delete(id);
                }
                if (payload?.type === "function_call_output" || payload?.type === "custom_tool_call_output") {
                    resultFor(id, payload.output);
                }
            } else if (!codex) {
                const content = record(item.message)?.content;
                if (Array.isArray(content)) for (const block of content) {
                    if (record(block)?.type === "tool_result") resultFor(record(block)?.tool_use_id, block);
                }
            }
            for (const use of transcriptToolUses(item, codex)) {
                if (use.id === toolUseId) return decide();
                const satori = satoriNavigationKind(use.tool);
                if (satori) { observe({via:"satori", kind:satori, tool:String(use.tool)}, use.id); continue; }
                const name = codex ? codexToolName(use.tool) : use.tool;
                if (name !== "Bash" && name !== "Grep") { observe("other", use.id); continue; }
                const input = codex && typeof use.input === "string" ? JSON.parse(use.input) : use.input;
                const args = codex ? codexToolInput(input) : input;
                // Codex transcript records carry no directory; the call or the session does.
                const directory = codex ? record(input)?.workdir ?? cwd : item.cwd;
                const shellKind = navigationOperation(name, args)?.kind ?? scriptKind(name, args, directory);
                observe(shellKind ? {via:"shell", kind:shellKind} : "other", use.id);
            }
        }
        return decide();
    } finally {
        fs.closeSync(fd);
    }
}

// A lookup counts only when it names existing source inside the published root.
function publishedStep(step: NavigationStep, root: string): boolean {
    return step.paths.some(target => {
        if (path.relative(root, target).split(path.sep).some(part => /^(?:\.[^.].*|node_modules|dist)$/.test(part))) return false;
        try { return targetInWorkspace(target, root, root, step.kind); } catch { return false; }
    });
}

function scriptKind(tool: unknown, input: unknown, cwd: unknown): NavigationOperation["kind"] | undefined {
    const command = record(input)?.command;
    if (tool !== "Bash" || typeof command !== "string" || typeof cwd !== "string" || !path.isAbsolute(cwd)) return;
    return navigationBatchKind(navigationSteps(command, cwd));
}

function buildScriptContext(rawCwd: unknown, tool: unknown, input: unknown, stateRoot?: string): NavigationContext | null {
    if (!scriptKind(tool, input, rawCwd)) return null;
    try {
        const cwd = fs.realpathSync.native(rawCwd as string);
        const probe = probeCurrentPublicationForPath(cwd, { stateRoot });
        if (probe.kind !== "current") return null;
        const steps = navigationSteps((input as { command: string }).command, cwd)
            .filter(step => publishedStep(step, probe.canonicalRoot));
        const kind = navigationBatchKind(steps);
        return kind ? { kind, additionalContext: navigationHint(kind) } : null;
    } catch {
        return null;
    }
}

function batchSuggestion(targets: NavigationOperation["targets"]): string | undefined {
    if (targets.length !== 2 || targets.some(t => !t.ranges || !/^[a-zA-Z0-9_./ -]{1,100}$/.test(t.path)
        || t.path.split("/").some(part => part.startsWith(".")))) return;
    const example = JSON.stringify(targets.map(({path, ranges}) => ({path, ranges})));
    if (example.length <= 145) return "Batch with Satori read_file({targets:" + example + ",max_tokens:1500}).";
}

export function buildNavigationContext(
    rawCwd: unknown,
    tool: unknown,
    input: unknown,
    stateRoot?: string,
): NavigationContext | null {
    if (typeof rawCwd !== "string" || !path.isAbsolute(rawCwd)) return null;
    const operation = navigationOperation(tool, input);
    if (!operation) return null;
    try {
        const cwd = fs.realpathSync.native(rawCwd);
        const probe = probeCurrentPublicationForPath(cwd, { stateRoot });
        if (probe.kind !== "current") return null;
        const base = operation.directory ? fs.realpathSync.native(path.resolve(cwd, operation.directory)) : cwd;
        if (!targetInWorkspace(base, cwd, probe.canonicalRoot, "search") || !fs.statSync(base).isDirectory()) return null;
        const targets = [];
        for (const target of operation.targets) {
            if (!targetInWorkspace(target.path, base, probe.canonicalRoot, target.search ? "search" : "read")) return null;
            const relative = path.relative(probe.canonicalRoot, path.resolve(base, target.path));
            targets.push({ ...target, path: relative });
        }
        const additionalContext = (operation.kind === "read" && !operation.piped ? batchSuggestion(targets) : undefined)
            ?? navigationHint(operation.kind);
        return { kind: operation.kind, additionalContext };
    } catch {
        return null;
    }
}

/** What every client nudges on: one literal lookup, or a script with several. */
export function buildToolContext(cwd: unknown, tool: unknown, input: unknown, stateRoot?: string): NavigationContext | null {
    return buildNavigationContext(cwd, tool, input, stateRoot) ?? buildScriptContext(cwd, tool, input, stateRoot);
}

export function buildPreToolUseHookOutput(
    payload: unknown,
    options: { stateRoot?: string; codex?: boolean } = {},
): PreToolUseHookOutput | null {
    const event = record(payload);
    if (event?.hook_event_name !== "PreToolUse" || event.tool_target_is_remote === true) return null;
    const name = options.codex ? codexToolName(event.tool_name) : event.tool_name;
    const input = options.codex ? codexToolInput(event.tool_input) : event.tool_input;
    const workingDir = options.codex ? record(event.tool_input)?.workdir ?? event.cwd : event.cwd;
    const context = buildToolContext(workingDir, name, input, options.stateRoot);
    if (!context) return null;
    try {
        if (!navigationDecision(event.transcript_path, event.tool_use_id, context.kind, options.codex === true, workingDir)) return null;
        return { hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: context.additionalContext } };
    } catch {
        return null;
    }
}
