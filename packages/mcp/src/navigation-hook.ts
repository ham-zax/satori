import fs from "node:fs";
import path from "node:path";
import { probeCurrentPublicationForPath } from "@satori-code/core/integration";
import { navigationHint } from "./navigation-guidance.js";

const TRANSCRIPT_LIMIT_BYTES = 256 * 1024;

type NavigationOperation = {
    kind: "search" | "read";
    targets: string[];
};

export type NavigationContext = { kind: NavigationOperation["kind"]; additionalContext: string };

export interface PreToolUseHookOutput {
    hookSpecificOutput: { hookEventName: "PreToolUse"; additionalContext: string };
}

function record(value: unknown): Record<string, unknown> | undefined {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    return value as Record<string, unknown>;
}

// Recognize only literal words with optional whole-word quotes. Shell expansions,
// escapes, assignments, redirections and compound commands are outside this grammar.
function literalShellWords(command: string): string[] | null {
    if (command.length > 4096 || /[^\S \t]/u.test(command) || command.includes("\0")) return null;
    const input = command.trim();
    const word = /[ \t]*(?:'([^']*)'|"([^"$`\\]*)"|([\w./:@%+=,-]+))(?=[ \t]|$)/gy;
    const words: string[] = [];
    let end = 0;
    for (const match of input.matchAll(word)) {
        words.push(match[1] ?? match[2] ?? match[3]);
        end += match[0].length;
    }
    return end === input.length ? words : null;
}

function isSedRange(script: string): boolean {
    return script.split(";").every((part) => {
        const range = part.trim().match(/^([1-9]\d{0,8}),([1-9]\d{0,8})p$/);
        return range && Number(range[1]) <= Number(range[2]);
    });
}

function navigationOperation(tool: unknown, input: unknown): NavigationOperation | null {
    const args = record(input);
    if (tool === "Grep") {
        if (typeof args?.pattern !== "string" || !args.pattern) return null;
        const target = args.path === undefined ? "." : args.path;
        return typeof target === "string" && target ? { kind: "search", targets: [target] } : null;
    }
    if (tool !== "Bash" || typeof args?.command !== "string") return null;
    const words = literalShellWords(args.command);
    if (!words) return null;
    const [command, ...operands] = words;
    if (command === "sed") {
        const target = operands.at(-1);
        if (operands[0] !== "-n" || !target || target.startsWith("-")) return null;
        const scripts = operands.slice(1, -1);
        if (scripts.length === 1 && isSedRange(scripts[0])) return { kind: "read", targets: [target] };
        if (scripts.length > 0 && scripts.length % 2 === 0
            && scripts.every((part, index) => index % 2 === 0 ? part === "-e" : isSedRange(part))) {
            return { kind: "read", targets: [target] };
        }
        return null;
    }
    if (command !== "rg" && command !== "grep") return null;
    const shortFlags = command === "rg" ? /^-[nFiSwlH]+$/ : /^-[nFirRwlH]+$/;
    let patternIndex = 0;
    while (shortFlags.test(operands[patternIndex] ?? "")) patternIndex += 1;
    const explicitPattern = operands[patternIndex] === "--";
    if (explicitPattern) patternIndex += 1;
    const pattern = operands[patternIndex];
    if (!pattern || (!explicitPattern && pattern.startsWith("-"))) return null;
    const targets = operands.slice(patternIndex + 1);
    if (targets.length > 8 || targets.some((target) => !target || target.startsWith("-"))) return null;
    if (targets.length === 0 && command === "grep") return null;
    return { kind: "search", targets: targets.length === 0 ? ["."] : targets };
}

function targetInWorkspace(target: string, cwd: string, root: string, kind: NavigationOperation["kind"]): boolean {
    const resolved = fs.realpathSync.native(path.resolve(cwd, target));
    const relative = path.relative(root, resolved);
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return false;
    const stat = fs.statSync(resolved);
    return stat.isFile() || (kind === "search" && stat.isDirectory());
}

function satoriNavigationKind(tool: unknown): NavigationOperation["kind"] | undefined {
    if (tool === "mcp__satori__search_codebase") return "search";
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

function codexExecUsesKind(source: unknown, kind: NavigationOperation["kind"]): boolean {
    if (typeof source !== "string") return false;
    // Skip strings and comments, and recognize direct tool references without running the cell.
    const tokens = /\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`|\btools\.(\w+)\s*\(/g;
    // Match a literal shell command in a flat argument object. Dynamic expressions are unknown.
    const shell = /\s*\{\s*(?:(?:\w+|"\w+"|'\w+')\s*:\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|-?\d+(?:\.\d+)?|true|false|null)\s*,\s*)*?(?:command|cmd|"command"|"cmd"|'command'|'cmd')\s*:\s*("(?:\\.|[^"\\])*"|'[^'\\\r\n]*'|`[^`\\$\r\n]*`)\s*(?=[,}])/y;
    for (const match of source.matchAll(tokens)) {
        const tool = match[1];
        if (satoriNavigationKind(tool) === kind) return true;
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
        if (navigationOperation("Bash", { command })?.kind === kind) return true;
    }
    return false;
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

function isFirstNavigation(
    transcriptPath: unknown,
    toolUseId: unknown,
    kind: NavigationOperation["kind"],
    codex: boolean,
): boolean {
    if (typeof toolUseId !== "string" || !toolUseId || typeof transcriptPath !== "string"
        || !path.isAbsolute(transcriptPath) || path.extname(transcriptPath) !== ".jsonl") return false;
    const fd = fs.openSync(transcriptPath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
    try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.size === 0) return false;
        const truncated = stat.size > TRANSCRIPT_LIMIT_BYTES;
        if (truncated && !codex) return false;
        // Include the byte just before the window to find its first JSONL boundary.
        const start = truncated ? stat.size - TRANSCRIPT_LIMIT_BYTES - 1 : 0;
        const buffer = Buffer.alloc(stat.size - start);
        if (fs.readSync(fd, buffer, 0, buffer.length, start) !== buffer.length) return false;
        const firstLineEnd = truncated ? buffer.indexOf(0x0a) : -1;
        if (truncated && (firstLineEnd === -1 || firstLineEnd === buffer.length - 1)) return false;
        const pendingExecs = codex ? new Set<string>() : undefined;
        // The client may already have saved the current tool call.
        for (const line of buffer.toString("utf8", firstLineEnd + 1).split("\n")) {
            if (!line.trim()) continue;
            const item = record(JSON.parse(line));
            if (!item || typeof item.type !== "string") return false;
            if (pendingExecs && item.type === "response_item") {
                const payload = record(item.payload);
                const id = payload?.call_id;
                if (typeof id === "string" && payload?.type === "custom_tool_call" && payload.name === "exec") {
                    if (id === toolUseId) return true;
                    // Nested shell hooks use their own IDs. The outer cell is prior only after it produces output.
                    if (codexExecUsesKind(payload.input, kind)) pendingExecs.add(id);
                }
                if (typeof id === "string" && payload?.type === "custom_tool_call_output" && pendingExecs.has(id)) {
                    return false;
                }
            }
            for (const use of transcriptToolUses(item, codex)) {
                if (use.id === toolUseId) return true;
                if (satoriNavigationKind(use.tool) === kind) return false;
                const name = codex ? codexToolName(use.tool) : use.tool;
                if (name !== "Bash" && name !== "Grep") continue;
                const input = codex && typeof use.input === "string" ? JSON.parse(use.input) : use.input;
                if (navigationOperation(name, codex ? codexToolInput(input) : input)?.kind === kind) return false;
            }
        }
        return true;
    } finally {
        fs.closeSync(fd);
    }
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
        if (!operation.targets.every((target) => targetInWorkspace(target, cwd, probe.canonicalRoot, operation.kind))) {
            return null;
        }
        return { kind: operation.kind, additionalContext: navigationHint(operation.kind) };
    } catch {
        return null;
    }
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
    const context = buildNavigationContext(workingDir, name, input, options.stateRoot);
    if (!context) return null;
    try {
        const first = isFirstNavigation(event.transcript_path, event.tool_use_id, context.kind, options.codex === true);
        return first ? { hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: context.additionalContext } } : null;
    } catch {
        return null;
    }
}
