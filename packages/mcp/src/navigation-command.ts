// Literal, bounded recognition only. Never evaluate shell input or forward search terms.
type Range = [number, number];
export type NavigationOperation = {
    kind: "search" | "read" | "combo";
    targets: { path: string; search: boolean; ranges?: Range[] }[];
    directory?: string;
    piped?: boolean;
};

function segments(command: string) {
    if (command.length > 4096 || /[\0\r$<>`\\]/.test(command)) return;
    const source = command.trim();
    const token = /[ \t]*(?:'([^'\n]*)'|"([^"\n]*)"|([\w./:@%+=,-]+)|(&&|[;|\n]))/gy;
    const parts: {words: string[]; separator: string}[] = [];
    let words: string[] = [];
    let separator = "";
    let end = 0;
    for (const match of source.matchAll(token)) {
        end += match[0].length;
        if (match[4]) {
            if (!words.length || parts.length >= 11) return;
            parts.push({words, separator});
            words = [];
            separator = match[4];
        } else {
            if (words.length && !/^[ \t]/.test(match[0])) return;
            words.push(match[1] ?? match[2] ?? match[3]);
        }
    }
    if (end !== source.length || !words.length) return;
    return [...parts, {words, separator}];
}

function searchPaths(command: string, args: string[]): string[] | undefined {
    const paths = [];
    let pattern = false;
    let options = true;
    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (!arg) return;
        if (options && arg === "--") { options = false; continue; }
        if (options && arg.startsWith("-")) {
            if ((command === "rg" ? /^-[nFiSwlH]+$/ : /^-[nFirRwlH]+$/).test(arg)
                || /^(--fixed-strings|--line-number|--ignore-case|--word-regexp|-[ABCm]\d+)$/.test(arg)) continue;
            if (/^(-[ABCme]|--max-count|--regexp|--context|--after-context|--before-context)$/.test(arg)
                || (command === "rg" && /^(-[gt]|--glob|--type)$/.test(arg))) {
                const value = args[++i];
                if (!value || value.startsWith("-")) return;
                if (arg === "-e" || arg === "--regexp") pattern = true;
                continue;
            }
            return;
        }
        if (!pattern) pattern = true;
        else paths.push(arg);
    }
    if (!pattern || (!paths.length && command === "grep")) return;
    return paths.length ? paths : ["."];
}

function rangesFor(args: string[]): Range[] | undefined {
    if (args.shift() !== "-n") return;
    const ranges: Range[] = [];
    const repeated = args[0] === "-e";
    do {
        if (repeated) args.shift();
        for (const part of (args.shift() ?? "").split(";")) {
            const m = part.trim().match(/^([1-9]\d{0,8}),([1-9]\d{0,8})p$/);
            if (!m || +m[1] > +m[2] || ranges.length >= 10) return;
            ranges.push([+m[1], +m[2]]);
        }
    } while (repeated && args[0] === "-e");
    return ranges;
}

export function parseNavigationCommand(command: string): NavigationOperation | null {
    const parts = segments(command);
    if (!parts) return null;
    const op: NavigationOperation = {kind: "read", targets: []};
    for (const [index, part] of parts.entries()) {
        const [name, ...args] = part.words;
        const filter = part.separator === "|";
        if (filter) op.piped = true;
        let ranges: Range[] | undefined;
        let paths = args;
        const search = name === "rg" || name === "grep";
        if (name === "cd" && index === 0 && args.length === 1 && parts[1]?.separator === "&&") {
            if (!args[0] || args[0].startsWith("-") || args[0].split("/").includes("..")) return null;
            op.directory = args[0];
            continue;
        }
        if (search) {
            const targets = searchPaths(name, args);
            if (filter || !targets) return null;
            paths = targets;
            op.kind = "search";
        } else if (name === "sed") {
            ranges = rangesFor(args);
            // sed numbers multiple operands as one stream, unlike per-file ranges.
            if (!ranges || paths.length > 1) return null;
        } else if (name === "nl" || name === "cat") {
            if (name === "cat" && args[0] !== "-n") return null;
            if (args[0] === (name === "nl" ? "-ba" : "-n")) args.shift();
        } else if (name === "head" || name === "tail") {
            if (args[0] === "-n") {
                args.shift();
                if (!/^[+]?\d+$/.test(args.shift() ?? "")) return null;
            } else if (/^-\d+$/.test(args[0])) args.shift();
        } else if (filter && name === "cut" && /^-[cf] ?[0-9,-]+$/.test(args.join(" "))) {
            continue;
        } else return null;
        if (filter) {
            if (paths.length) return null;
            continue;
        }
        if (!paths.length || op.targets.length + paths.length > 8) return null;
        for (const path of paths) {
            if (!path || path.startsWith("-") || path.split("/").includes("..")) return null;
            op.targets.push({path, search, ranges});
        }
    }
    if (!op.targets.length) return null;
    if (op.targets.some(target => target.search) && parts.filter(p => p.separator !== "|").length > (op.directory ? 2 : 1)) op.kind = "combo";
    return op;
}
