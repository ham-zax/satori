import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { CliError } from "./errors.js";
import type { ClientTarget } from "./install-contracts.js";
import {
    inspectManagedDirectory,
    readManagedText,
    sameManagedFile,
    writeManagedText,
    type ManagedFileSnapshot,
} from "./managed-user-file.js";

type InstructionClient = "codex" | "pi" | "opencode";
type SkipReason = "unsafe-path" | "repository-path" | "conflicting-instructions"
    | "alternate-instructions" | "shared-client-home";

export type ManagedInstructionOutcome = { client: InstructionClient; path: string } & (
    | { action: "create" | "update" | "remove" | "unchanged" }
    | { action: "skipped"; reason: SkipReason }
);

export interface ManagedInstructionMutation {
    outcome: ManagedInstructionOutcome;
    changed: boolean;
    apply: () => void;
}

const MARKER = "satori-managed-instructions";
const END = `<!-- ${MARKER} end -->\n`;
const PI_FALLBACKS = ["AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"];

function mentionsMarker(content: string): boolean {
    return content.toLowerCase().includes(MARKER);
}

function digest(body: string, separator: string, origin: string): string {
    return createHash("sha256").update(`${separator}\n${origin}\n${body}`).digest("hex");
}

function renderBlock(body: string, separator: "lf" | "none", origin: "created" | "existing"): string {
    const proof = digest(body, separator, origin);
    return `${separator === "lf" ? "\n" : ""}<!-- ${MARKER} begin ${proof} ${separator} ${origin} -->\n${body}${END}`;
}

function findBlock(content: string): { start: number; end: number; created: boolean; separator: "lf" | "none" }
    | "conflict" | undefined {
    if (!mentionsMarker(content)) return undefined;
    const markerCount = [...content.matchAll(/satori-managed-instructions/gi)].length;
    if (markerCount !== 2) return "conflict";
    const opening = /^<!-- satori-managed-instructions begin ([a-f0-9]{64}) (lf|none) (created|existing) -->\n/m.exec(content);
    if (!opening) return "conflict";
    const separator = opening[2] === "lf" ? "lf" : "none";
    const origin = opening[3] === "created" ? "created" : "existing";
    const bodyStart = opening.index + opening[0].length;
    const endStart = content.indexOf(END, bodyStart);
    if (endStart < 0 || content[endStart - 1] !== "\n") return "conflict";
    const start = opening.index - (separator === "lf" ? 1 : 0);
    if (start < 0 || (opening.index > 0 && content[opening.index - 1] !== "\n")) return "conflict";
    if (digest(content.slice(bodyStart, endStart), separator, origin) !== opening[1]) return "conflict";
    return { start, end: endStart + END.length, created: origin === "created", separator };
}

function hasAlternateInstructions(
    client: InstructionClient,
    directory: string,
    current: ManagedFileSnapshot | undefined,
    fallbackPath: string | undefined,
    gitRoots: readonly string[],
): boolean {
    if (client === "opencode") {
        return !current && fallbackPath !== undefined && (
            inspectManagedDirectory(path.dirname(fallbackPath), [...gitRoots, path.dirname(fallbackPath)]) !== undefined
            || readManagedText(fallbackPath) !== undefined
        );
    }
    const override = readManagedText(path.join(directory, "AGENTS.override.md"));
    if (override === "unsafe" || (override && (client === "pi" || override.content.trim() !== ""))) return true;
    return client === "pi" && !current && PI_FALLBACKS.some((name) => (
        fs.lstatSync(path.join(directory, name), { throwIfNoEntry: false }) !== undefined
    ));
}

function prepareInstructionMutation(
    client: InstructionClient,
    filePath: string,
    body: string | undefined,
    sharedHome: boolean,
    fallbackPath: string | undefined,
    gitRoots: readonly string[],
): ManagedInstructionMutation {
    const directory = path.dirname(filePath);
    const noChange = (outcome: ManagedInstructionOutcome): ManagedInstructionMutation => ({
        outcome, changed: false, apply: () => {},
    });
    const target = { client, path: filePath };
    const skip = (reason: SkipReason) => noChange({ ...target, action: "skipped", reason });
    if (sharedHome) return skip("shared-client-home");
    const unsafe = inspectManagedDirectory(directory, gitRoots);
    if (unsafe) return skip(unsafe);
    const current = readManagedText(filePath);
    if (current === "unsafe") return skip("unsafe-path");
    const content = current?.content ?? "";
    const block = findBlock(content);
    if (block === "conflict") return skip("conflicting-instructions");
    if (body !== undefined && hasAlternateInstructions(client, directory, current, fallbackPath, gitRoots)) {
        return skip("alternate-instructions");
    }
    if (body === undefined && !block) return noChange({ ...target, action: "unchanged" });

    const prefix = block ? content.slice(0, block.start) : content;
    const suffix = block ? content.slice(block.end) : "";
    const separator = block?.separator ?? (prefix && !prefix.endsWith("\n") ? "lf" : "none");
    const created = block?.created ?? current === undefined;
    const next = body === undefined ? prefix + suffix
        : prefix + renderBlock(body, separator, created ? "created" : "existing") + suffix;
    if (next === content) return noChange({ ...target, action: "unchanged" });

    const assertUnchanged = () => {
        const actual = inspectManagedDirectory(directory, gitRoots) ? "unsafe" : readManagedText(filePath);
        if (actual !== "unsafe" && sameManagedFile(current, actual)
            && (body === undefined || !hasAlternateInstructions(client, directory, current, fallbackPath, gitRoots))) return;
        throw new CliError("E_INSTALL_PLAN_STALE", `Managed instructions changed after planning: ${filePath}`, 1);
    };
    const action = body === undefined ? "remove" : block ? "update" : "create";
    return {
        outcome: { ...target, action },
        changed: true,
        apply: () => {
            assertUnchanged();
            if (body === undefined && created && next === "") fs.unlinkSync(filePath);
            else writeManagedText(filePath, next, current, assertUnchanged);
        },
    };
}

export function prepareManagedInstructions(
    selectedTargets: readonly ClientTarget[],
    allTargets: readonly ClientTarget[],
    operation: { kind: "install"; body: string } | { kind: "uninstall" },
): ManagedInstructionMutation[] {
    const body = operation.kind === "install" ? operation.body : undefined;
    if (body !== undefined && (body.trim() === "" || mentionsMarker(body) || body.includes("\0")
        || Buffer.from(body, "utf8").toString("utf8") !== body)) {
        throw new CliError("E_USAGE", "Invalid managed instructions body.", 2);
    }
    const normalizedBody = body === undefined || body.endsWith("\n") ? body : `${body}\n`;
    return selectedTargets.flatMap(({ client, userInstructionsPath, userInstructionsFallback, userInstructionsGitRoots = [] }) => {
        if (!userInstructionsPath || (client !== "codex" && client !== "pi" && client !== "opencode")) return [];
        const sharedHome = allTargets.some((target) => target.client !== client
            && target.userInstructionsPath === userInstructionsPath);
        return [prepareInstructionMutation(
            client, userInstructionsPath, normalizedBody, sharedHome, userInstructionsFallback, userInstructionsGitRoots,
        )];
    });
}
