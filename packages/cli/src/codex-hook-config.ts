import path from "node:path";
import {
    applyEdits, createScanner, findNodeAtLocation, getNodeValue, modify, parseTree,
    SyntaxKind, type Node, type ParseError,
} from "jsonc-parser";
import { formatSessionHookCommand } from "./client-config-mutations.js";

interface HookShape {
    matcher?: string;
    timeout: number;
    allowUnsuffixed?: boolean;
}

// Keep shipped shapes in order. The final shape for each event is what we install.
const EVENTS: Record<string, readonly [HookShape, ...HookShape[]]> = {
    SessionStart: [
        { matcher: "startup|resume|clear|compact", timeout: 5, allowUnsuffixed: true },
        { matcher: "startup|resume|clear|compact|fork", timeout: 5 },
    ],
    SubagentStart: [{ timeout: 5 }],
    PreToolUse: [{ matcher: "Bash", timeout: 5 }],
};

export type CodexHookConfigError = "invalid-config" | "conflicting-hook";

function registration({ matcher, timeout }: HookShape, command: string) {
    return {
        ...(matcher === undefined ? {} : { matcher }),
        hooks: [{ type: "command", command, timeout }],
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

function legacyCommand(command: string, shimPath: string, quotedSuffix: string): boolean {
    // The manual registration used absolute paths, either both bare or both quoted.
    if (ownedCommand(command, quotedSuffix)) {
        const node = command.slice(0, -quotedSuffix.length);
        return path.isAbsolute(node.slice(1, -1));
    }
    const doubleQuoted = ` "${shimPath}"`;
    if (!/["`$\\\r\n]/.test(shimPath) && command.endsWith(doubleQuoted)) {
        const node = /^"([^"`$\\\r\n]+)"$/.exec(command.slice(0, -doubleQuoted.length))?.[1];
        return node !== undefined && path.isAbsolute(node);
    }
    const bare = ` ${shimPath}`;
    const literalPath = /^[\w./@%+=,:-]+$/;
    if (!literalPath.test(shimPath) || !command.endsWith(bare)) return false;
    const node = command.slice(0, -bare.length);
    return literalPath.test(node) && path.isAbsolute(node);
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
    const quotedSuffix = formatSessionHookCommand("", shimPath).slice(2);
    const suffix = `${quotedSuffix} codex`;
    if (current === undefined) {
        return { content: `${JSON.stringify({
            hooks: Object.fromEntries(Object.entries(EVENTS).map(([event, shapes]) => (
                [event, [registration(shapes.at(-1)!, command)]]
            ))),
        }, null, 2)}\n` };
    }

    let next = current;
    let retainedConflict = false;
    for (const [event, shapes] of Object.entries(EVENTS)) {
        const desired = shapes.at(-1)!;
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
            const pointsToShim = (value: string) => ownedCommand(value, suffix)
                || (shapes.some((shape) => shape.allowUnsuffixed && entry?.matcher === shape.matcher)
                    && legacyCommand(value, shimPath, quotedSuffix));
            const handlerNode = findNodeAtLocation(item, ["hooks", 0]);
            const handler = handlerNode && getNodeValue(handlerNode);
            // Only rewrite a complete shipped registration. Extra fields or handlers
            // may be user edits, even when the command still points at our shim.
            const owned = existingCommand && pointsToShim(existingCommand) && uniqueProperties(item)
                && handlers.length === 1 && handlerNode && uniqueProperties(handlerNode) && handlerNode.children?.length === 3
                && handler.type === "command" && shapes.some(({ matcher, timeout }) => (
                    entry.matcher === matcher && handler.timeout === timeout
                    && item.children?.length === (matcher === undefined ? 1 : 2)
                ));
            if (!owned) {
                conflict ||= handlers.some((handler) => {
                    const userCommand = commandInHandler(handler);
                    return userCommand !== undefined && pointsToShim(userCommand);
                });
                continue;
            }
            if (install && !installed) {
                installed = true;
                const edits = [];
                if (existingCommand !== command) {
                    const { offset, length } = findNodeAtLocation(handlerNode, ["command"])!;
                    edits.push({ offset, length, content: JSON.stringify(command) });
                }
                if (handler.timeout !== desired.timeout) {
                    const { offset, length } = findNodeAtLocation(handlerNode, ["timeout"])!;
                    edits.push({ offset, length, content: JSON.stringify(desired.timeout) });
                }
                next = applyEdits(next, edits);
                if (entry.matcher !== desired.matcher) {
                    next = applyEdits(next, modify(next, [...eventPath, index, "matcher"], desired.matcher, {}));
                }
            } else {
                next = removeArrayItem(next, item, items[index - 1]);
            }
        }
        if (install && conflict) return { reason: "conflicting-hook" };
        retainedConflict ||= conflict;
        if (install && !installed) {
            const location = group ? [...eventPath, -1] : eventPath;
            const entry = registration(desired, command);
            next = applyEdits(next, modify(next, location, group ? entry : [entry], { isArrayInsertion: !!group }));
        }
    }
    return retainedConflict && next === current ? { reason: "conflicting-hook" } : { content: next };
}
