import { isDeepStrictEqual } from "node:util";
import { applyEdits, modify, parse, type ParseError } from "jsonc-parser";
import { formatSessionHookCommand } from "./client-config-mutations.js";
import type { CodexHookConfigError } from "./codex-hook-config.js";

// Antigravity merges hooks.json by hook name; Satori owns only this one.
const NAME = "satori-navigation";

function entry(command: string) {
    const handler = { type: "command", command, timeout: 5 };
    return {
        SessionStart: [handler],
        PostToolUse: [{ matcher: "run_command|call_mcp_tool|mcp_satori_.*", hooks: [handler] }],
        PreInvocation: [handler],
    };
}

/** Whether `value` is exactly the registration Satori ships, ignoring the Node path and `enabled`. */
function isOwned(value: unknown, shimPath: string): boolean {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const suffix = `${formatSessionHookCommand("", shimPath).slice(2)} agy`;
    const normalized = JSON.parse(JSON.stringify(value), (key, field: unknown) => (
        key === "command" && typeof field === "string" && field.endsWith(suffix) ? "owned" : field
    )) as Record<string, unknown>;
    delete normalized.enabled;
    return isDeepStrictEqual(normalized, entry("owned"));
}

export function updateAgyHookConfig(
    current: string | undefined,
    shimPath: string,
    nodeCommand: string,
    install: boolean,
): { content: string | undefined } | { reason: CodexHookConfigError } {
    if (current === undefined && !install) return { content: undefined };
    const desired = entry(`${formatSessionHookCommand(nodeCommand, shimPath)} agy`);
    if (current === undefined) return { content: `${JSON.stringify({ [NAME]: desired }, null, 2)}\n` };

    const errors: ParseError[] = [];
    const config = parse(current, errors, { allowTrailingComma: true }) as Record<string, unknown> | undefined;
    if (errors.length || !config || typeof config !== "object" || Array.isArray(config)) return { reason: "invalid-config" };
    const existing = config[NAME];
    if (existing !== undefined && !isOwned(existing, shimPath)) return { reason: "conflicting-hook" };
    if (!install && existing === undefined) return { content: current };
    const enabled = (existing as { enabled?: unknown } | undefined)?.enabled;
    const next = install ? { ...(enabled === undefined ? {} : { enabled }), ...desired } : undefined;
    if (isDeepStrictEqual(existing, next)) return { content: current };
    return {
        content: applyEdits(current, modify(current, [NAME], next, {
            formattingOptions: { insertSpaces: true, tabSize: 2 },
        })),
    };
}
