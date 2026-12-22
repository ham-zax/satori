import os from "node:os";
import path from "node:path";
import type { NavigationOperation } from "./navigation-command.js";

// Finds source lookups inside a larger shell script, where navigation-command
// accepts only pure navigation. Advisory: input is never evaluated, a word with
// an expansion is unknown, and anything unrecognized is not a lookup.

const SCRIPT_LIMIT = 64 * 1024;
const STEP_LIMIT = 24;
const KEYWORDS = new Set(["do", "then", "else", "if", "while", "until", "!", "{", "time"]);
const VIEW_FILTERS = new Set(["head", "tail", "cut", "sort", "uniq", "grep", "rg", "sed", "nl", "cat"]);

type Word = string | undefined;
type Segment = { words: Word[]; piped: boolean; captured: boolean };
export type NavigationStep = { kind: "search" | "read"; paths: string[] };

function segments(source: string): Segment[] {
    const result: Segment[] = [];
    let current: Segment = { words: [], piped: false, captured: false };
    let word = "";
    let open = false;
    let dynamic = false;
    let redirect: "output" | "other" | undefined;
    const endWord = () => {
        if (open && redirect) {
            if (redirect === "output" && (dynamic || word !== "/dev/null")) current.captured = true;
            redirect = undefined;
        } else if (open) current.words.push(dynamic ? undefined : word);
        word = "";
        open = dynamic = false;
    };
    const endSegment = (piped: boolean) => {
        endWord();
        redirect = undefined;
        if (current.words.length) result.push(current);
        current = { words: [], piped, captured: false };
    };
    for (let i = 0; i < source.length; i++) {
        const char = source[i];
        if (char === "'") {
            const end = source.indexOf("'", i + 1);
            if (end < 0) return result;
            word += source.slice(i + 1, end);
            open = true;
            i = end;
        } else if (char === '"') {
            open = true;
            for (i++; i < source.length && source[i] !== '"'; i++) {
                if (source[i] === "\\") i++;
                else if (source[i] === "$" || source[i] === "`") dynamic = true;
                word += source[i] ?? "";
            }
            if (i >= source.length) return result;
        } else if (char === "\\") {
            i++;
            if (source[i] !== "\n") { word += source[i] ?? ""; open = true; }
        } else if (char === "$" || char === "`") {
            open = dynamic = true;
            if (char === "`") {
                i = source.indexOf("`", i + 1);
                if (i < 0) return result;
            } else if (source[i + 1] === "(") {
                let depth = 0;
                for (i++; i < source.length; i++) {
                    if (source[i] === "(") depth++;
                    else if (source[i] === ")" && --depth === 0) break;
                }
            }
        } else if (char === "<" || char === ">") {
            // A here-document body is data; stop before reading it as commands.
            if (source.startsWith("<<", i)) return result;
            const descriptor = open && /^\d$/.test(word) ? word : undefined;
            if (descriptor) { word = ""; open = false; }
            endWord();
            if (source[i + 1] === ">") i++;
            const duplicate = /^&(?:\d|-)/.exec(source.slice(i + 1, i + 3));
            if (duplicate) i += duplicate[0].length;
            else redirect = char === ">" && descriptor !== "2" ? "output" : "other";
        } else if (char === "#" && !open) {
            const end = source.indexOf("\n", i);
            if (end < 0) break;
            i = end - 1;
        } else if (char === " " || char === "\t") {
            endWord();
        } else if (/[;&|\n()]/.test(char)) {
            const pipe = char === "|" && source[i + 1] !== "|";
            if (source[i + 1] === char) i++;
            endSegment(pipe);
        } else {
            word += char;
            open = true;
        }
    }
    endSegment(false);
    return result;
}

function commandWords(words: Word[]): Word[] {
    let start = 0;
    while (words[start] !== undefined && KEYWORDS.has(words[start]!)) start++;
    if (words[start] === "rtk") start += words[start + 1] === "bypass" ? 2 : 1;
    if (words[start] === "git" && words[start + 1] === "grep") start++;
    return words.slice(start);
}

function lookup([name, ...args]: Word[], gitGrep: boolean): NavigationStep | undefined {
    if (name === "rg" || name === "grep") {
        if (args.some(arg => arg !== undefined && /^--(?:files|pre|version|help)\b/.test(arg))) return;
        const operands = args.filter(arg => arg === undefined || !arg.startsWith("-"));
        if (!operands.length) return;
        const paths = operands.slice(1).flatMap(arg => arg ? [arg.replace(/[^/]*[*?[{].*$/, "") || "."] : []);
        if (operands.length === 1 && (name === "rg" || gitGrep)) paths.push(".");
        return { kind: "search", paths };
    }
    if (name === "sed" ? args[0] !== "-n" : !/^(?:cat|head|tail|nl)$/.test(name ?? "")) return;
    const operands = args.filter((arg): arg is string => arg !== undefined && !arg.startsWith("-"));
    return { kind: "read", paths: operands };
}

function resolveFrom(directory: string, target: string): string {
    if (target === "~" || target.startsWith("~/")) return path.join(os.homedir(), target.slice(1));
    return path.resolve(directory, target);
}

/** Candidate lookups with absolute paths. Callers check that a path is published source. */
export function navigationSteps(command: string, cwd: string): NavigationStep[] {
    if (command.length > SCRIPT_LIMIT) return [];
    const steps: NavigationStep[] = [];
    let directory: string | undefined = cwd;
    let pending: NavigationStep | undefined;
    const finish = () => {
        if (pending?.paths.length) steps.push(pending);
        pending = undefined;
    };
    for (const segment of segments(command)) {
        const words = commandWords(segment.words);
        if (segment.piped) {
            // Output consumed by a program or a file is data, not source being read.
            if (segment.captured || !VIEW_FILTERS.has(words[0] ?? "")) pending = undefined;
            continue;
        }
        finish();
        if (steps.length >= STEP_LIMIT) return steps;
        if (words[0] === "cd") {
            directory = directory !== undefined && words[1] && words[1] !== "-" ? resolveFrom(directory, words[1]) : undefined;
            continue;
        }
        if (segment.captured || directory === undefined) continue;
        const from = directory;
        const step = lookup(words, segment.words.includes("git"));
        if (step) pending = { kind: step.kind, paths: step.paths.map(target => resolveFrom(from, target)) };
    }
    finish();
    return steps;
}

/** One lookup inside other work is normal shell use; a batch is worth advice. */
export function navigationBatchKind(steps: readonly NavigationStep[]): NavigationOperation["kind"] | undefined {
    if (steps.length < 2) return undefined;
    return steps.every(step => step.kind === "read") ? "read" : "combo";
}
