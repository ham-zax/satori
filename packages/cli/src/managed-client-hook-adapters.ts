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

// Cheap candidate check. The shim owns shell syntax and workspace validation.
function candidateKind(tool, input) {
    if (tool === "grep") return typeof input?.pattern === "string" && input.pattern ? "search" : undefined;
    if (tool !== "bash" || typeof input?.command !== "string" || input.command.length > 4096) return;
    const match = input.command.match(/^[ \t]*(?:(["'])(rg|grep|sed)\\1|(rg|grep|sed))(?=[ \t]|$)/);
    const command = match?.[2] ?? match?.[3];
    if (command) return command === "sed" ? "read" : "search";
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

    async function hintFor(sessionID, tool, input, hasTextResult) {
        const satoriKind = satoriToolKind(tool);
        const kind = satoriKind ?? (hasTextResult ? candidateKind(tool, input) : undefined);
        if (typeof sessionID !== "string" || !kind) return;
        let seen = sessions.get(sessionID);
        if (!seen) {
            if (sessions.size === 128) return;
            seen = new Set();
            sessions.set(sessionID, seen);
        }
        if (satoriKind) {
            seen.add(kind);
            return;
        }
        if (seen.has(kind)) return;
        const hint = await navigationGuide(directory, tool, input);
        if (hint?.kind !== kind || sessions.get(sessionID) !== seen || seen.has(kind)) return;
        seen.add(kind);
        return hint.additionalContext;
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
                typeof content === "string" || Array.isArray(content));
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
                const text = await navigation.hintFor(input.sessionID, input.tool, input.args, typeof output.output === "string");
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
        const kind = candidateKind(event.toolName, event.input);
        if (!kind || seen.has(kind) || event.isError || !Array.isArray(event.content)) return;
        const hint = await navigationGuide(ctx.cwd, event.toolName, event.input);
        if (hint?.kind !== kind || seen !== sessionSeen || seen.has(kind)) return;
        seen.add(kind);
        return {
            content: [...event.content, { type: "text", text: hint.additionalContext }],
            structuredContent: event.structuredContent,
        };
    });
}
`;
}
