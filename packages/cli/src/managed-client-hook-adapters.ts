function hookBridge(shimPath: string, nodeCommand: string, mode: "opencode" | "pi"): string {
    return `import { execFile } from "node:child_process";

async function runHook(payload) {
    try {
        const input = JSON.stringify(payload);
        if (Buffer.byteLength(input, "utf8") > 65536) return;
        return await new Promise((resolve) => {
            const child = execFile(${JSON.stringify(nodeCommand)}, [
                ${JSON.stringify(shimPath)}, ${JSON.stringify(mode)},
            ], { timeout: 1500, maxBuffer: 16384, windowsHide: true }, (error, stdout) => {
                if (error) return resolve(undefined);
                try {
                    const result = JSON.parse(stdout);
                    resolve(typeof result?.additionalContext === "string" ? result : undefined);
                } catch {
                    resolve(undefined);
                }
            });
            child.stdin.on("error", () => {});
            child.stdin.end(input);
        });
    } catch {
        return undefined;
    }
}

function sessionGuide(cwd) {
    return runHook({ event: "session", cwd });
}

// Cheap check so unrelated commands do not start the hook. The hook owns shell syntax
// and decides what kind of lookup it is.
function isCandidate(tool, input) {
    if (tool === "grep") return typeof input?.pattern === "string" && input.pattern !== "";
    return tool === "bash" && typeof input?.command === "string"
        && /\\b(?:rg|grep|sed|nl|head|tail|cat)\\b/.test(input.command);
}

function navigationState() {
    return { seen: new Set(), streak: 0, cooldown: 0, recovery: false };
}

function recoveryResult(text, tool) {
    const header = text.trimStart();
    if (/(?:file_outline|call_graph)$/.test(tool) && /^(?:not_ready|indexing|not_indexed)\\b/.test(header)) return true;
    if (/^(?:find_references|detect_changes|architecture_overview|trace_path) (?:not_ready|indexing|not_indexed)\\b/.test(header)
        && tool.endsWith(header.split(" ", 1)[0])) return true;
    if (/^(?:status=(?:not_ready|indexing|index_failed|error)|code=(?:FILE_TOO_LARGE|FILE_NOT_PUBLISHED))\\b/.test(header)) return true;
    if (!header.startsWith("{")) return false;
    try {
        const row = JSON.parse(header);
        return row.is_error === true || row.isError === true || row.failed === true ||
            (row.status !== "ok" && (["error","not_ready","index_failed"].includes(row.status)
                || ["FILE_TOO_LARGE","FILE_NOT_PUBLISHED"].includes(row.code)));
    } catch { return false; }
}

async function reminder(state, directory, tool, input, content, failed) {
    const satori = satoriToolKind(tool);
    const text = typeof content === "string" ? content : Array.isArray(content)
        ? content.filter(item => typeof item?.text === "string").map(item => item.text).join("") : "";
    const skip = state.recovery;
    state.recovery = Boolean(satori && (failed || recoveryResult(text, tool)));
    state.cooldown = Math.max(0, state.cooldown - 1);
    if (satori) {
        state.seen.add(satori);
        state.cooldown = 6;
        state.streak = 0;
        return;
    }
    if (!isCandidate(tool, input) || failed || !text || skip) {
        state.streak = 0;
        return;
    }
    if (state.pending) return;
    state.pending = true;
    try {
        const hint = await navigationGuide(directory, tool, input);
        if (!hint) {
            state.streak = 0;
            return;
        }
        if (state.recovery) return;
        state.streak++;
        // One hint of each kind, then again only during a run of large lookups.
        if (state.seen.has(hint.kind)
            && !(state.streak >= 3 && !state.cooldown && Buffer.byteLength(text) >= 4096)) return;
        state.seen.add(hint.kind);
        state.cooldown = 6;
        state.streak = 0;
        return hint.additionalContext;
    } finally {
        state.pending = false;
    }
}

function satoriToolKind(tool) {
    const name = /^(?:satori_|mcp__satori__)(.+)$/.exec(tool)?.[1];
    if (name === "run_script") return "combo";
    if (name === "read_file" || name === "file_outline") return "read";
    if (["search_codebase", "continue_search", "call_graph", "find_references", "detect_changes", "trace_path", "architecture_overview"].includes(name)) return "search";
}

function navigationGuide(cwd, tool, input) {
    const directory = tool === "bash" && typeof input?.workdir === "string" ? input.workdir : cwd;
    return runHook({ event: "navigation", cwd: directory, tool, input });
}
`;
}

export function buildOpenCodeHookPlugin(shimPath: string, nodeCommand: string): string {
    return hookBridge(shimPath, nodeCommand, "opencode") + `
function guidanceFor(directory) {
    const sessions = new Map();
    let guide;

    async function hintFor(sessionID, tool, input, content, failed) {
        if (typeof sessionID !== "string") return;
        let state = sessions.get(sessionID);
        if (!state) {
            if (sessions.size === 128) sessions.delete(sessions.keys().next().value);
            state = navigationState();
            sessions.set(sessionID, state);
        }
        const text = await reminder(state, directory, tool, input, content, failed);
        if (sessions.get(sessionID) === state) return text;
    }

    async function context() {
        const result = await (guide ??= sessionGuide(directory));
        return result?.additionalContext;
    }

    async function compact() {
        const result = await sessionGuide(directory);
        return result?.additionalContext;
    }
    return { hintFor, context, compact, forget: (sessionID) => sessions.delete(sessionID) };
}

export default {
    id: "satori.navigation",
    async setup(ctx) {
        const navigation = guidanceFor(ctx.location.directory);
        await ctx.session.hook("context", async (event) => {
            if (!Array.isArray(event.system)) return;
            const text = await navigation.context();
            if (text) event.system.push({ type: "text", text });
        });
        await ctx.session.hook("compaction", async (event) => {
            const text = await navigation.compact();
            if (text && Array.isArray(event.system)) event.system.push({ type: "text", text });
        });
        await ctx.tool.hook("execute.after", async (event) => {
            const content = event.status === "completed" ? event.result?.content : undefined;
            const text = await navigation.hintFor(event.sessionID, event.tool, event.input,
                content, event.status !== "completed");
            if (!text) return;
            event.result = {
                ...event.result,
                content: typeof content === "string" ? content + "\\n\\n" + text : [...content, { type: "text", text }],
            };
        });
    },
    async server({ directory }) {
        const navigation = guidanceFor(directory);
        return {
            async event({ event }) {
                if (event.type === "session.deleted") navigation.forget(event.properties.info.id);
            },
            async "experimental.chat.system.transform"(_input, output) {
                if (!Array.isArray(output.system)) return;
                const text = await navigation.context();
                if (text) output.system.push(text);
            },
            async "experimental.session.compacting"(_input, output) {
                const text = await navigation.compact();
                if (text && Array.isArray(output.context)) output.context.push(text);
            },
            async "tool.execute.after"(input, output) {
                const text = await navigation.hintFor(input.sessionID, input.tool, input.args, output.output, false);
                if (text) output.output += "\\n\\n" + text;
            },
        };
    },
};
`;
}

export function buildPiHookExtension(shimPath: string, nodeCommand: string): string {
    return hookBridge(shimPath, nodeCommand, "pi") + `
export default function (pi) {
    let guide;
    let sessionSeen = navigationState();
    // Hints raised by calls inside another call, keyed by that outer call's id.
    const held = new Map();
    pi.on("session_start", async (_event, ctx) => {
        sessionSeen = navigationState();
        held.clear();
        await (guide = sessionGuide(ctx.cwd));
    });
    pi.on("session_compact", async (_event, ctx) => {
        await (guide = sessionGuide(ctx.cwd));
    });
    pi.on("before_agent_start", async (event, ctx) => {
        if (typeof event.systemPrompt !== "string") return;
        const result = await (guide ??= sessionGuide(ctx.cwd));
        if (result && !event.systemPrompt.includes(result.additionalContext)) {
            return { systemPrompt: event.systemPrompt + "\\n\\n" + result.additionalContext };
        }
    });
    pi.on("tool_result", async (event, ctx) => {
        const seen = sessionSeen;
        let text = held.get(event.toolCallId);
        held.delete(event.toolCallId);
        if (!text && event.toolName !== "codemode") {
            text = await reminder(seen, ctx.cwd, event.toolName, event.input, event.content, event.isError);
        }
        if (!text || seen !== sessionSeen) return;
        // The model never sees nested results, so hand the hint to the outer call.
        if (event.parentToolCallId) {
            held.set(event.parentToolCallId, [held.get(event.parentToolCallId), text].filter(Boolean).join("\\n"));
            return;
        }
        if (!Array.isArray(event.content)) return;
        return {
            content: [...event.content, { type: "text", text }],
            structuredContent: event.structuredContent,
        };
    });
}
`;
}
