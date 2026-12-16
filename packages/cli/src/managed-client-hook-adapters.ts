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

function isNavigationTool(tool) {
    return tool === "bash" || tool === "grep";
}

function satoriToolKind(tool) {
    if (tool === "satori_search_codebase" || tool === "mcp__satori__search_codebase") return "search";
    if (tool === "satori_read_file" || tool === "mcp__satori__read_file") return "read";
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

    async function noteTool(sessionID, tool, input) {
        const satoriKind = satoriToolKind(tool);
        if (typeof sessionID !== "string" || (!satoriKind && !isNavigationTool(tool))) return;
        let session = sessions.get(sessionID);
        if (!session) {
            if (sessions.size === 128) return;
            session = { seen: new Set(), pending: new Map() };
            sessions.set(sessionID, session);
        }
        if (satoriKind) {
            session.seen.add(satoriKind);
            session.pending.delete(satoriKind);
            return;
        }
        if (session.seen.size === 2 || (tool === "grep" && session.seen.has("search"))) return;
        const hint = await navigationGuide(directory, tool, input);
        if (!hint || (hint.kind !== "read" && hint.kind !== "search") || session.seen.has(hint.kind)) return;
        session.seen.add(hint.kind);
        session.pending.set(hint.kind, hint.additionalContext);
    }

    async function context(sessionID) {
        const result = await (guide ??= sessionGuide(directory));
        const session = sessions.get(sessionID);
        const pending = session ? [...session.pending.values()] : [];
        session?.pending.clear();
        return result ? [result.additionalContext, ...pending] : pending;
    }

    async function compact() {
        const result = await (guide = sessionGuide(directory));
        return result?.additionalContext;
    }
    return { noteTool, context, compact, forget: (sessionID) => sessions.delete(sessionID) };
}

export default {
    id: "satori.navigation",
    async setup(ctx) {
        const navigation = guidanceFor(ctx.location.directory);
        await ctx.session.hook("context", async (event) => {
            if (!Array.isArray(event.system)) return;
            for (const text of await navigation.context(event.sessionID)) {
                event.system.push({ type: "text", text });
            }
        });
        await ctx.session.hook("compaction", async (event) => {
            const text = await navigation.compact();
            if (text && Array.isArray(event.system)) event.system.push({ type: "text", text });
        });
        await ctx.tool.hook("execute.before", (event) => navigation.noteTool(event.sessionID, event.tool, event.input));
    },
    async server({ directory }) {
        const navigation = guidanceFor(directory);
        return {
            async event({ event }) {
                if (event.type === "session.deleted") navigation.forget(event.properties.info.id);
            },
            async "experimental.chat.system.transform"(input, output) {
                if (Array.isArray(output.system)) output.system.push(...await navigation.context(input.sessionID));
            },
            async "experimental.session.compacting"(_input, output) {
                const text = await navigation.compact();
                if (text && Array.isArray(output.context)) output.context.push(text);
            },
            "tool.execute.before": (input, output) => navigation.noteTool(input.sessionID, input.tool, output.args),
        };
    },
};
`;
}

export function buildPiHookExtension(shimPath: string, nodeCommand: string): string {
    return hookBridge(shimPath, nodeCommand, "pi") + `
export default function (pi) {
    let guide;
    let sessionSeen = new Set();
    pi.on("session_start", async (_event, ctx) => {
        sessionSeen = new Set();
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
        const satoriKind = satoriToolKind(event.toolName);
        if (satoriKind) {
            seen.add(satoriKind);
            return;
        }
        if (!isNavigationTool(event.toolName) || event.isError || !Array.isArray(event.content)
            || seen.size === 2 || (event.toolName === "grep" && seen.has("search"))) return;
        const hint = await navigationGuide(ctx.cwd, event.toolName, event.input);
        if (!hint || seen !== sessionSeen || (hint.kind !== "read" && hint.kind !== "search") || seen.has(hint.kind)) return;
        seen.add(hint.kind);
        return {
            content: [...event.content, { type: "text", text: hint.additionalContext }],
            structuredContent: event.structuredContent,
        };
    });
}
`;
}
