import { isDeepStrictEqual } from "node:util";
import {
    applyEdits, createScanner, findNodeAtLocation, getNodeValue, modify, parseTree,
    SyntaxKind, type Node, type ParseError,
} from "jsonc-parser";
import { formatSessionHookCommand } from "./client-config-mutations.js";

const EVENTS = [
    ["SessionStart", "startup|resume|clear|compact|fork"],
    ["SubagentStart", undefined],
    ["PreToolUse", "Bash"],
] as const;

export type CodexHookConfigError = "invalid-config" | "conflicting-hook";

function registration(matcher: string | undefined, command: string) {
    return {
        ...(matcher === undefined ? {} : { matcher }),
        hooks: [{ type: "command", command, timeout: 5 }],
    };
}

function commandInHandler(value: unknown): string | undefined {
    if (value && typeof value === "object" && "command" in value && typeof value.command === "string") return value.command;
    return undefined;
}

function ownedCommand(command: string, suffix: string): boolean {
    if (!command.endsWith(suffix)) return false;
    const node = command.slice(0, -suffix.length);
    return process.platform === "win32"
        ? /^"(?:[^"\\]|\\.)+"$/.test(node)
        : /^'(?:[^']|'\\'')+'$/.test(node);
}

function uniqueProperties(object: Node): boolean {
    const keys = object.children?.map((property) => property.children?.[0]?.value) ?? [];
    return keys.length === new Set(keys).size;
}

function removeArrayItem(source: string, item: Node, previous: Node | undefined): string {
    // Delete the element and its separator, leaving surrounding JSONC comments in place.
    const scanner = createScanner(source, true);
    const end = item.offset + item.length;
    scanner.setPosition(end);
    if (scanner.scan() === SyntaxKind.CommaToken) {
        const comma = scanner.getTokenOffset();
        return source.slice(0, item.offset) + source.slice(end, comma) + source.slice(comma + 1);
    }
    if (previous) {
        scanner.setPosition(previous.offset + previous.length);
        if (scanner.scan() === SyntaxKind.CommaToken) {
            const comma = scanner.getTokenOffset();
            return source.slice(0, comma) + source.slice(comma + 1, item.offset) + source.slice(end);
        }
    }
    return source.slice(0, item.offset) + source.slice(end);
}

export function updateCodexHookConfig(
    current: string | undefined,
    shimPath: string,
    nodeCommand: string,
    install: boolean,
): { content: string | undefined } | { reason: CodexHookConfigError } {
    if (current === undefined && !install) return { content: undefined };
    const command = `${formatSessionHookCommand(nodeCommand, shimPath)} codex`;
    const suffix = `${formatSessionHookCommand("", shimPath).slice(2)} codex`;
    if (current === undefined) {
        return { content: `${JSON.stringify({
            hooks: Object.fromEntries(EVENTS.map(([event, matcher]) => [event, [registration(matcher, command)]])),
        }, null, 2)}\n` };
    }

    let next = current;
    let retainedConflict = false;
    for (const [event, matcher] of EVENTS) {
        const errors: ParseError[] = [];
        const root = parseTree(next, errors, { allowTrailingComma: true });
        const hooks = root && findNodeAtLocation(root, ["hooks"]);
        if (errors.length || root?.type !== "object" || !uniqueProperties(root)
            || (hooks && (hooks.type !== "object" || !uniqueProperties(hooks)))) return { reason: "invalid-config" };
        const eventPath = ["hooks", event];
        const group = findNodeAtLocation(root, eventPath);
        if (group && group.type !== "array") return { reason: "invalid-config" };
        let installed = false;
        let conflict = false;
        const items = group?.children ?? [];
        for (let index = items.length - 1; index >= 0; index -= 1) {
            const item = items[index];
            const entry = getNodeValue(item);
            const handlers = Array.isArray(entry?.hooks) ? entry.hooks as unknown[] : [];
            const existingCommand = commandInHandler(handlers[0]);
            const handlerNode = findNodeAtLocation(item, ["hooks", 0]);
            const owned = existingCommand && ownedCommand(existingCommand, suffix) && uniqueProperties(item)
                && handlerNode && uniqueProperties(handlerNode)
                && isDeepStrictEqual(JSON.parse(JSON.stringify(entry)), registration(matcher, existingCommand));
            if (!owned) {
                conflict ||= handlers.some((handler) => {
                    const userCommand = commandInHandler(handler);
                    return userCommand !== undefined && ownedCommand(userCommand, suffix);
                });
                continue;
            }
            if (install) {
                installed = true;
                if (existingCommand !== command && handlerNode) {
                    const value = findNodeAtLocation(handlerNode, ["command"])!;
                    next = next.slice(0, value.offset) + JSON.stringify(command) + next.slice(value.offset + value.length);
                }
            } else {
                next = removeArrayItem(next, item, items[index - 1]);
            }
        }
        if (install && conflict) return { reason: "conflicting-hook" };
        retainedConflict ||= conflict;
        if (install && !installed) {
            const location = group ? [...eventPath, -1] : eventPath;
            const entry = registration(matcher, command);
            next = applyEdits(next, modify(next, location, group ? entry : [entry], { isArrayInsertion: !!group }));
        }
    }
    return retainedConflict && next === current ? { reason: "conflicting-hook" } : { content: next };
}
