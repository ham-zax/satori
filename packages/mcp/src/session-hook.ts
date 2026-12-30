import fs from "node:fs";
import path from "node:path";
import { probeCurrentPublicationForPath, type PublicationPathProbe } from "@satori-code/core/integration";
import { recordAgyToolUse, takeAgyHint } from "./agy-hook.js";
import { CODEMODE_AGENT_GUIDANCE } from "./codemode/tool-guide.js";
import { SESSION_WORKSPACE_AGENT_GUIDANCE } from "./core/session-workspace-roots.js";
import { buildPreToolUseHookOutput, buildToolContext } from "./navigation-hook.js";

/**
 * Claude Code SessionStart hook body, loaded by the installer-managed
 * ~/.satori/bin/satori-hook.js shim. It tells the agent whether the session
 * directory already has a ready Satori Publication or is being indexed in the
 * background. Fail-open: any error prints nothing, so a session never waits on
 * or fails because of Satori.
 */

const STDIN_LIMIT_BYTES = 256 * 1024;

export interface SessionStartHookOutput {
    hookSpecificOutput: { hookEventName: "SessionStart"; additionalContext: string };
    systemMessage?: string;
}

/**
 * Strips ANSI escape sequences, ASCII/C1 control characters, Unicode bidi
 * override/isolate controls, zero-width format chars, and Unicode Tag block
 * characters (U+E0000-U+E007F) before embedding a repository path into agent
 * context.
 */
function sanitizeHookPath(value: string): string {
    // Strip ANSI CSI/OSC sequences without control-character regexes, plus
    // ASCII/C1 controls, bidi overrides/isolates, zero-width chars, and
    // Unicode Tags (U+E0000-U+E007F).
    let strippedAnsi = "";
    for (let index = 0; index < value.length; index += 1) {
        const code = value.charCodeAt(index);
        if (code === 0x1b) {
            const sequenceType = value.charCodeAt(index + 1);
            if (sequenceType === 0x5b) {
                index += 2;
                while (index < value.length) {
                    const sequenceCode = value.charCodeAt(index);
                    if (sequenceCode >= 0x40 && sequenceCode <= 0x7e) break;
                    index += 1;
                }
            } else if (sequenceType === 0x5d) {
                index += 2;
                while (index < value.length) {
                    const sequenceCode = value.charCodeAt(index);
                    if (sequenceCode === 0x07) break;
                    if (sequenceCode === 0x1b && value.charCodeAt(index + 1) === 0x5c) {
                        index += 1;
                        break;
                    }
                    index += 1;
                }
            }
            continue;
        }
        strippedAnsi += value[index];
    }

    let result = "";
    for (const char of strippedAnsi) {
        const cp = char.codePointAt(0)!;
        if (
            (cp >= 0xe0000 && cp <= 0xe007f)
            || (cp >= 0x200b && cp <= 0x200f)
            || (cp >= 0x202a && cp <= 0x202e)
            || (cp >= 0x2066 && cp <= 0x2069)
            || cp === 0x061c
            || cp === 0xfeff
        ) {
            continue;
        }
        if (cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f)) {
            result += " ";
            continue;
        }
        result += char;
    }
    return result.replace(/\s+/g, " ").trim();
}

function findGitRoot(start: string): string | null {
    let candidate = start;
    for (;;) {
        if (fs.existsSync(path.join(candidate, ".git"))) return candidate;
        const parent = path.dirname(candidate);
        if (parent === candidate) return null;
        candidate = parent;
    }
}

function contextFor(probe: PublicationPathProbe, cwd: string): SessionStartHookOutput | null {
    if (probe.kind === "current") {
        const safeRoot = sanitizeHookPath(probe.canonicalRoot);
        return {
            hookSpecificOutput: {
                hookEventName: "SessionStart",
                additionalContext: `[satori] ${safeRoot} has a saved Satori index. Search checks whether it is usable and current. During a rebuild, check freshness warnings and use native search if not_ready. For unfamiliar behavior, ownership, or quoted exact literals/diagnostics, use search_codebase({query, format:"text"}) for verified top-owner excerpts. With this workspace as the sole root, omit the repository path for search, file_outline and call_graph. Use batched read_file (targets[]) with relative files, e.g. {targets:[{path:"src/a.ts",ranges:[[1,8],[20,30]]}],max_tokens:1500}. For multiple roots use search_codebase with path=${JSON.stringify(safeRoot)} and format="text", and set codebaseRoot for relative reads. Please reserve native shell/file tools for edits and commands.`,
            },
        };
    }
    if (probe.kind === "incompatible") {
        const safeRoot = sanitizeHookPath(probe.canonicalRoot);
        return {
            hookSpecificOutput: {
                hookEventName: "SessionStart",
                additionalContext: `[satori] ${safeRoot} has an older Satori index format; Satori rebuilds repositories within its automatic byte budgets in the background (check manage_index status for indexing.mode="auto_indexing"). Use native read/grep tools while not_ready; only ask the user before action="reindex" if status stays requires_reindex on >150 MiB / >50k-file monorepos.`,
            },
        };
    }
    const repoRoot = findGitRoot(cwd);
    if (!repoRoot) return null;
    const safeRepoRoot = sanitizeHookPath(repoRoot);
    return {
        hookSpecificOutput: {
            hookEventName: "SessionStart",
            additionalContext: `[satori] ${safeRepoRoot} is not indexed yet. Satori auto-indexes <=20 MiB offline Git workspaces on startup and <=150 MiB offline workspaces on first search_codebase call (indexing.mode="auto_indexing")—do not ask the user whether to index or migrate. Use native read/grep tools while not_ready; only ask the user before manage_index action="create" on >150 MiB / >50k-file monorepos.`,
        },
    };
}

/** Build the hook output for one hook payload; null means print nothing. */
export function buildSessionStartHookOutput(
    payload: unknown,
    options: { stateRoot?: string; fallbackCwd?: string } = {},
): SessionStartHookOutput | null {
    const record = payload && typeof payload === "object" && !Array.isArray(payload)
        ? payload as Record<string, unknown>
        : {};
    const rawCwd = typeof record.cwd === "string" && record.cwd.length > 0 ? record.cwd : options.fallbackCwd;
    if (!rawCwd || !path.isAbsolute(rawCwd)) return null;
    let cwd: string;
    try {
        cwd = fs.realpathSync.native(rawCwd);
    } catch {
        return null;
    }
    const output = contextFor(probeCurrentPublicationForPath(cwd, { stateRoot: options.stateRoot }), cwd);
    // The hook process and the MCP server can have different environments.
    if (output) output.hookSpecificOutput.additionalContext += ` ${SESSION_WORKSPACE_AGENT_GUIDANCE} ${CODEMODE_AGENT_GUIDANCE}`;
    return output;
}

async function readBoundedStdin(stdin: NodeJS.ReadableStream & { isTTY?: boolean }): Promise<string> {
    if (stdin.isTTY) return "";
    let text = "";
    for await (const chunk of stdin) {
        text += typeof chunk === "string" ? chunk : (chunk as Buffer).toString("utf8");
        if (text.length > STDIN_LIMIT_BYTES) throw new Error("Hook payload exceeds the stdin limit.");
    }
    return text;
}

type HookIO = {
    stdin: NodeJS.ReadableStream & { isTTY?: boolean };
    stdout: { write(text: string): unknown };
    cwd: string;
};

async function runHook(
    io: HookIO,
    buildOutput: (payload: unknown) => object | null,
): Promise<void> {
    try {
        const text = await readBoundedStdin(io.stdin);
        const output = await buildOutput(text.trim() ? JSON.parse(text) : {});
        if (output) io.stdout.write(`${JSON.stringify(output)}\n`);
    } catch {
        // Advisory hooks fail open without output.
    }
}

export function runSessionStartHook(io: HookIO): Promise<void> {
    return runHook(io, (payload) => buildSessionStartHookOutput(payload, { fallbackCwd: io.cwd }));
}

export function runPreToolUseHook(io: HookIO): Promise<void> {
    return runHook(io, buildPreToolUseHookOutput);
}

export function buildCodexHookOutput(payload: unknown, options: { stateRoot?: string } = {}) {
    if (!payload || typeof payload !== "object" || !("hook_event_name" in payload)) return null;
    const event = payload.hook_event_name;
    if (event === "PreToolUse") return buildPreToolUseHookOutput(payload, { ...options, codex: true });
    if (event !== "SessionStart" && event !== "SubagentStart") return null;
    const session = buildSessionStartHookOutput(payload, options);
    if (!session) return null;
    return {
        hookSpecificOutput: { hookEventName: event, additionalContext: session.hookSpecificOutput.additionalContext },
    };
}

export function runCodexHook(io: HookIO): Promise<void> {
    return runHook(io, buildCodexHookOutput);
}

/** Antigravity logs an empty reply as a hook error, so every handled event answers with JSON. */
export function buildAgyHookOutput(payload: unknown, options: { stateRoot?: string } = {}) {
    if (!payload || typeof payload !== "object" || !("hookEventName" in payload)) return {};
    let message: string | undefined;
    if (payload.hookEventName === "PostToolUse") {
        recordAgyToolUse(payload, options.stateRoot);
    } else if (payload.hookEventName === "PreInvocation") {
        const hint = takeAgyHint(payload);
        message = hint && `[satori] ${hint}`;
    } else if (payload.hookEventName === "SessionStart") {
        const { cwd, workspacePaths } = payload as { cwd?: unknown; workspacePaths?: unknown };
        const root = [cwd, ...(Array.isArray(workspacePaths) ? workspacePaths : [])]
            .find((candidate) => typeof candidate === "string" && path.isAbsolute(candidate));
        message = root
            ? buildSessionStartHookOutput({ cwd: root }, options)?.hookSpecificOutput.additionalContext
            : undefined;
    }
    return message ? { injectSteps: [{ systemMessage: { systemMessage: message } }] } : {};
}

export function runAgyHook(io: HookIO): Promise<void> {
    return runHook(io, buildAgyHookOutput);
}

export function runClientHook(io: HookIO): Promise<void> {
    return runHook(io, (payload) => {
        if (!payload || typeof payload !== "object" || !("event" in payload) || !("cwd" in payload)) return null;
        if (payload.event === "session") return buildSessionStartHookOutput(payload)?.hookSpecificOutput ?? null;
        if (payload.event !== "navigation" || !("tool" in payload) || !("input" in payload)) return null;
        const tool = payload.tool === "bash" ? "Bash" : payload.tool === "grep" ? "Grep" : undefined;
        return buildToolContext(payload.cwd, tool, payload.input);
    });
}
