import fs from "node:fs";
import { CliError } from "./errors.js";
import { RERANKER_PROVIDERS, type InstallReranker } from "./reranker-providers.js";
import type { WorkspacePolicyMode, WorkspacePolicyOperation } from "./workspace-policy.js";

export interface GlobalOptions {
    startupTimeoutMs: number;
    callTimeoutMs: number;
    format: "json" | "text";
    formatExplicit: boolean;
    debug: boolean;
}

export type RawArgsMode =
    | { kind: "none" }
    | { kind: "json"; value: string }
    | { kind: "file"; path: string }
    | { kind: "stdin-json" };

export type HelpTopic =
    | "install"
    | "uninstall"
    | "doctor"
    | "status"
    | "storage"
    | "index"
    | "gc"
    | "upgrade"
    | "terminate"
    | "reranker"
    | "policy"
    | "version"
    | "tools-list"
    | "tool-call";

export type ParsedCommand =
    | { kind: "help"; topic?: HelpTopic }
    | { kind: "version" }
    | { kind: "doctor"; json: boolean; verbose: boolean }
    | { kind: "status"; json: boolean }
    | { kind: "storage" }
    | { kind: "index"; action: "list" }
    | { kind: "index"; action: "status" | "create" | "reindex"; path?: string }
    | { kind: "gc"; dryRun: boolean; olderThanDays?: number; worktreeDays?: number; maxSizeGib?: number }
    | { kind: "upgrade" }
    | { kind: "terminate" }
    | { kind: "reranker"; operation: RerankerOperation; provider?: InstallReranker; model?: string; noVerify?: boolean; purge: boolean }
    | { kind: "policy"; operation: WorkspacePolicyOperation; mode?: WorkspacePolicyMode; paths?: string[] }
    | {
        kind: "install";
        client: InstallClient;
        dryRun: boolean;
        profile?: InstallProfile;
        runtime: "offline";
        vectorStore?: "Native";
        reranker?: InstallReranker;
        rerankerModel?: string;
        noVerify?: boolean;
        skill?: boolean;
        instructions: boolean;
        navigationHints: boolean;
        index?: boolean;
    }
    | { kind: "uninstall"; client: InstallClient; dryRun: boolean; purge: boolean }
    | { kind: "tools-list" }
    | { kind: "tool-call"; toolName: string; rawArgsMode: RawArgsMode }
    | { kind: "wrapper"; toolName: string; rawArgsMode: RawArgsMode; wrapperArgs: string[] };

export interface ParsedCliInput {
    globals: GlobalOptions;
    command: ParsedCommand;
}

export interface ResolveRawArgsOptions {
    stdin?: NodeJS.ReadStream;
    stdinTimeoutMs: number;
}

export type InstallClient = "auto" | "all" | "claude" | "codex" | "opencode" | "agy" | "cursor" | "vscode" | "windsurf" | "pi";
export type InstallProfile = "default" | "minimal" | "all-text";
export type InstallRuntime = "offline";
export type InstallVectorStore = "Native";
export type RerankerOperation = "enable" | "disable" | "status" | "use";

export interface CommandOptionSpec {
    flag: string;
    /** Value placeholder; absent for boolean flags. */
    value?: string;
    description: string;
}

/** Accepted at any position on the command line, except inside a wrapper tool's own flags. */
export const GLOBAL_OPTION_SPECS: readonly CommandOptionSpec[] = [
    { flag: "--format", value: "json|text", description: "Output format (default: text for commands, json for tool output)" },
    { flag: "--debug", description: "Show MCP startup details" },
    { flag: "--startup-timeout-ms", value: "n", description: "MCP startup timeout in milliseconds (default: 30000)" },
    { flag: "--call-timeout-ms", value: "n", description: "MCP call timeout in milliseconds (default: 600000)" },
];

export const INSTALL_CLIENT_VALUES = "auto|all|codex|claude|opencode|cursor|vscode|windsurf|agy|pi";

/** The flags each command's parser below accepts; per-command help renders exactly this table. */
export const COMMAND_OPTION_SPECS: Readonly<Record<HelpTopic, readonly CommandOptionSpec[]>> = {
    install: [
        { flag: "--client", value: INSTALL_CLIENT_VALUES, description: "Clients to configure (default: auto-detect Codex, Claude Code, OpenCode, Cursor, VS Code, Windsurf, Pi; agy is opt-in)" },
        { flag: "--runtime", value: "offline", description: "Local Potion embeddings + native vector store (default)" },
        { flag: "--vector-store", value: "native", description: "Local native vector store (default)" },
        { flag: "--reranker", value: Object.keys(RERANKER_PROVIDERS).join("|"), description: "Select the reranker provider (lateon default, optional voyage HTTP, or none)" },
        { flag: "--reranker-model", value: "model", description: "Select a Voyage reranker model (requires --reranker voyage)" },
        { flag: "--no-verify", description: "Skip the Voyage reranker test call (requires --reranker voyage)" },
        { flag: "--profile", value: "default|minimal|all-text", description: "Repository index profile" },
        { flag: "--no-skill", description: "Skip installing the satori agent skill (installed by default)" },
        { flag: "--no-instructions", description: "Skip or remove Satori guidance in user AGENTS.md" },
        { flag: "--no-hooks", description: "Skip or remove Satori hooks, plugins and extensions" },
        { flag: "--index", description: "Index the current repository immediately after install" },
        { flag: "--no-index", description: "Skip indexing the current repository after install" },
        { flag: "--dry-run", description: "Show what would change without changing anything" },
    ],
    uninstall: [
        { flag: "--client", value: INSTALL_CLIENT_VALUES, description: "Clients to unconfigure (default: all)" },
        { flag: "--dry-run", description: "Show what would be removed without removing anything" },
        { flag: "--purge", description: "Also stop servers and delete the runtime, models, and indexes" },
    ],
    doctor: [
        { flag: "--verbose", description: "Include paths, every check, and local diagnostics" },
        { flag: "--json", description: "Print the machine-readable result (same as --format json)" },
    ],
    status: [
        { flag: "--json", description: "Print the machine-readable Doctor result (same as --format json)" },
    ],
    storage: [],
    index: [],
    gc: [
        { flag: "--dry-run", description: "Report storage breakdown and reclaimable items without deleting" },
        { flag: "--older-than", value: "days", description: "Evict idle repository publications unused for at least this many days" },
        { flag: "--worktree-days", value: "days", description: "Evict idle Git worktree publications older than this many days (default: 3; 0 disables)" },
        { flag: "--max-size", value: "gib", description: "Enforce an LRU storage budget in GiB for indexed data (default: 4; 0 disables)" },
    ],
    upgrade: [],
    terminate: [],
    reranker: [
        { flag: "--model", value: "name", description: "Voyage reranker model (only with use voyage)" },
        { flag: "--no-verify", description: "Skip the Voyage reranker test call" },
        { flag: "--purge", description: "With disable: also delete the downloaded LateOn model files" },
    ],
    policy: [],
    version: [],
    "tools-list": [],
    "tool-call": [
        { flag: "--args-json", value: "json|@-", description: "Tool arguments as a JSON object; @- reads stdin" },
        { flag: "--args-file", value: "path", description: "Read tool arguments from a JSON file" },
    ],
};

const HELP_TOPIC_BY_COMMAND: Readonly<Record<string, HelpTopic>> = {
    install: "install",
    uninstall: "uninstall",
    doctor: "doctor",
    status: "status",
    storage: "storage",
    index: "index",
    gc: "gc",
    upgrade: "upgrade",
    terminate: "terminate",
    reranker: "reranker",
    policy: "policy",
    version: "version",
    tools: "tools-list",
    tool: "tool-call",
};

const RESERVED_SUBCOMMANDS = new Set([
    "tools",
    "tool",
    "help",
    "version",
    "doctor",
    "status",
    "storage",
    "index",
    "gc",
    "install",
    "uninstall",
    "upgrade",
    "terminate",
    "reranker",
    "policy",
]);
const PRIMITIVE_TYPES = new Set(["string", "number", "integer", "boolean"]);

interface WrapperJsonSchema {
    type?: string;
    enum?: unknown[];
    items?: unknown;
    properties?: Record<string, unknown>;
    required?: unknown;
    oneOf?: unknown;
    anyOf?: unknown;
    allOf?: unknown;
    $ref?: unknown;
    patternProperties?: unknown;
}

function isWrapperJsonSchema(value: unknown): value is WrapperJsonSchema {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsePositiveInteger(value: string, flagName: string): number {
    const parsed = Number.parseInt(value, 10);
    if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new CliError("E_USAGE", `${flagName} must be a positive integer.`, 2);
    }
    return parsed;
}

function normalizeFlagToken(token: string): string {
    return token
        .replace(/^--/, "")
        .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
        .replace(/-/g, "_")
        .toLowerCase();
}

function stripFlagPrefix(token: string): string {
    if (!token.startsWith("--")) {
        throw new CliError("E_USAGE", `Expected a flag but found '${token}'.`, 2);
    }
    return token.slice(2);
}

function requireGlobalValue(argv: string[], index: number, flag: string): string {
    const next = argv[index + 1];
    if (next === undefined || next === "") {
        throw new CliError("E_USAGE", `Missing value for ${flag}.`, 2);
    }
    return next;
}

/** Applies the global option at argv[index]; returns the tokens consumed, or 0 if it is not one. */
function consumeGlobalOption(globals: GlobalOptions, argv: string[], index: number): number {
    const token = argv[index];
    switch (token) {
        case "--startup-timeout-ms":
            globals.startupTimeoutMs = parsePositiveInteger(requireGlobalValue(argv, index, token), token);
            return 2;
        case "--call-timeout-ms":
            globals.callTimeoutMs = parsePositiveInteger(requireGlobalValue(argv, index, token), token);
            return 2;
        case "--format": {
            const next = argv[index + 1];
            if (next !== "json" && next !== "text") {
                throw new CliError("E_USAGE", "--format must be one of: json, text.", 2);
            }
            globals.format = next;
            globals.formatExplicit = true;
            return 2;
        }
        case "--debug":
            globals.debug = true;
            return 1;
        default:
            return 0;
    }
}

function isValuedCommandFlag(command: string, token: string): boolean {
    const topic = HELP_TOPIC_BY_COMMAND[command];
    return topic !== undefined
        && COMMAND_OPTION_SPECS[topic].some((option) => option.flag === token && option.value !== undefined);
}

/**
 * Global options are accepted anywhere except after a wrapper tool name, where the remaining
 * tokens are that tool's own schema-driven flags and a name like --format may be a tool argument.
 */
function parseGlobalOptions(argv: string[]): { globals: GlobalOptions; rest: string[] } {
    const globals: GlobalOptions = {
        startupTimeoutMs: 30000,
        callTimeoutMs: 600000,
        format: "json",
        formatExplicit: false,
        debug: false,
    };

    const rest: string[] = [];
    let i = 0;
    while (i < argv.length) {
        const consumed = consumeGlobalOption(globals, argv, i);
        if (consumed > 0) {
            i += consumed;
            continue;
        }
        const token = argv[i];
        rest.push(token);
        i += 1;
        if (rest.length === 1 && !token.startsWith("-") && !RESERVED_SUBCOMMANDS.has(token)) {
            rest.push(...argv.slice(i));
            break;
        }
        // A command flag's value is never a global option.
        if (rest.length > 1 && i < argv.length && isValuedCommandFlag(rest[0], token)) {
            rest.push(argv[i]);
            i += 1;
        }
    }

    return { globals, rest };
}

function parseRawArgsMode(args: string[]): { rawArgsMode: RawArgsMode; remaining: string[] } {
    let rawArgsMode: RawArgsMode = { kind: "none" };
    const remaining: string[] = [];

    for (let i = 0; i < args.length; i += 1) {
        const token = args[i];
        if (token === "--args-json") {
            if (rawArgsMode.kind !== "none") {
                throw new CliError("E_USAGE", "Use only one of --args-json or --args-file.", 2);
            }
            const next = args[i + 1];
            if (!next) {
                throw new CliError("E_USAGE", "Missing value for --args-json.", 2);
            }
            rawArgsMode = next === "@-"
                ? { kind: "stdin-json" }
                : { kind: "json", value: next };
            i += 1;
            continue;
        }
        if (token === "--args-file") {
            if (rawArgsMode.kind !== "none") {
                throw new CliError("E_USAGE", "Use only one of --args-json or --args-file.", 2);
            }
            const next = args[i + 1];
            if (!next) {
                throw new CliError("E_USAGE", "Missing value for --args-file.", 2);
            }
            rawArgsMode = { kind: "file", path: next };
            i += 1;
            continue;
        }
        remaining.push(token);
    }

    if (rawArgsMode.kind !== "none" && remaining.length > 0) {
        throw new CliError("E_USAGE", "Tool argument flags cannot be combined with --args-json/--args-file.", 2);
    }

    return { rawArgsMode, remaining };
}

const RERANKER_PROVIDER_NAMES = Object.keys(RERANKER_PROVIDERS);

function isRerankerProvider(value: string): value is InstallReranker {
    return Object.prototype.hasOwnProperty.call(RERANKER_PROVIDERS, value);
}

function parseRerankerProvider(value: string, option: string, allowOfflineAlias = false): InstallReranker {
    const normalized = value.trim().toLowerCase();
    const provider = allowOfflineAlias && normalized === "offline" ? "lateon" : normalized;
    if (!isRerankerProvider(provider)) {
        throw new CliError("E_USAGE", `${option} must be one of: ${RERANKER_PROVIDER_NAMES.join(", ")}.`, 2);
    }
    return provider;
}

function parseInstallCommand(kind: "install" | "uninstall", args: string[]): ParsedCommand {
    let client: InstallClient = kind === "install" ? "auto" : "all";
    let dryRun = false;
    let purge = false;
    let profile: InstallProfile | undefined;
    let runtime: InstallRuntime = "offline";
    let vectorStore: InstallVectorStore | undefined;
    let reranker: InstallReranker | undefined;
    let rerankerModel: string | undefined;
    let noVerify = false;
    let skill = true;
    let instructions = true;
    let navigationHints = true;
    let indexRepo: boolean | undefined;

    for (let i = 0; i < args.length; i += 1) {
        const token = args[i];
        if (token === "--client") {
            const next = args[i + 1];
            if (next !== "auto" && next !== "all" && next !== "claude" && next !== "codex" && next !== "opencode" && next !== "agy" && next !== "cursor" && next !== "vscode" && next !== "windsurf" && next !== "pi") {
                throw new CliError("E_USAGE", "--client must be one of: auto, all, claude, codex, opencode, agy, cursor, vscode, windsurf, pi.", 2);
            }
            client = next;
            i += 1;
            continue;
        }
        if (token === "--dry-run") {
            dryRun = true;
            continue;
        }
        if (kind === "uninstall" && token === "--purge") {
            purge = true;
            continue;
        }
        if (kind === "install" && token === "--profile") {
            const next = args[i + 1];
            if (next !== "default" && next !== "minimal" && next !== "all-text") {
                throw new CliError("E_USAGE", "--profile must be one of: default, minimal, all-text.", 2);
            }
            profile = next;
            i += 1;
            continue;
        }
        if (kind === "install" && token === "--runtime") {
            const next = args[i + 1];
            if (next === "voyage") {
                throw new CliError(
                    "E_USAGE",
                    "--runtime voyage is no longer supported; Satori uses local Potion embeddings with the native vector store. Use --reranker voyage for optional Voyage reranking.",
                    2,
                );
            }
            if (next !== "offline") {
                throw new CliError("E_USAGE", "--runtime must be offline.", 2);
            }
            runtime = next;
            i += 1;
            continue;
        }
        if (kind === "install" && token === "--vector-store") {
            const next = args[i + 1]?.trim().toLowerCase();
            if (next === "milvus" || next === "lancedb") {
                throw new CliError(
                    "E_USAGE",
                    `--vector-store ${next} is no longer supported; Satori uses the native vector store.`,
                    2,
                );
            }
            if (next !== "native") {
                throw new CliError("E_USAGE", "--vector-store must be native.", 2);
            }
            vectorStore = "Native";
            i += 1;
            continue;
        }
        if (kind === "install" && token === "--reranker") {
            const next = args[i + 1];
            if (next === undefined || next.trim() === "") {
                throw new CliError("E_USAGE", `--reranker must be one of: ${RERANKER_PROVIDER_NAMES.join(", ")}.`, 2);
            }
            reranker = parseRerankerProvider(next, "--reranker");
            i += 1;
            continue;
        }
        if (kind === "install" && token === "--reranker-model") {
            const next = args[i + 1]?.trim();
            if (!next) {
                throw new CliError("E_USAGE", "--reranker-model requires a non-empty model name.", 2);
            }
            rerankerModel = next;
            i += 1;
            continue;
        }
        if (kind === "install" && token === "--no-verify") {
            noVerify = true;
            continue;
        }
        if (kind === "install" && (token === "--instructions" || token === "--no-instructions")) {
            instructions = token === "--instructions";
            continue;
        }
        if (kind === "install" && (token === "--navigation-hints" || token === "--no-hooks")) {
            navigationHints = token === "--navigation-hints";
            continue;
        }
        if (kind === "install" && token === "--skill") {
            skill = true;
            continue;
        }
        if (kind === "install" && token === "--no-skill") {
            skill = false;
            continue;
        }
        if (kind === "install" && token === "--index") {
            indexRepo = true;
            continue;
        }
        if (kind === "install" && token === "--no-index") {
            indexRepo = false;
            continue;
        }
        throw new CliError("E_USAGE", `Unknown arguments for ${kind}: ${args.slice(i).join(" ")}`, 2);
    }

    if (kind === "install") {
        if (rerankerModel !== undefined && reranker !== "voyage") {
            throw new CliError("E_USAGE", "--reranker-model is only valid with --reranker voyage.", 2);
        }
        if (noVerify && reranker !== "voyage") {
            throw new CliError("E_USAGE", "--no-verify is only valid with --reranker voyage.", 2);
        }
    }

    if (kind !== "install") {
        if (purge && client !== "all") {
            throw new CliError("E_USAGE", "--purge removes Satori for every client; omit --client or use --client all.", 2);
        }
        return { kind, client, dryRun, purge };
    }
    return {
        kind,
        client,
        dryRun,
        profile,
        runtime,
        vectorStore: vectorStore === "Native" ? "Native" : undefined,
        ...(reranker ? { reranker } : {}),
        ...(rerankerModel ? { rerankerModel } : {}),
        ...(noVerify ? { noVerify: true } : {}),
        ...(skill ? { skill: true } : {}),
        instructions,
        navigationHints,
        ...(indexRepo !== undefined ? { index: indexRepo } : {}),
    };
}

export function parseCliArgs(argv: string[]): ParsedCliInput {
    const { globals, rest } = parseGlobalOptions(argv);
    if (rest.length === 0 || rest[0] === "help" || rest.includes("--help") || rest.includes("-h")) {
        const name = rest[0] === "help" ? rest[1] : rest[0];
        const topic = Object.hasOwn(HELP_TOPIC_BY_COMMAND, name) ? HELP_TOPIC_BY_COMMAND[name] : undefined;
        return {
            globals,
            command: topic ? { kind: "help", topic } : { kind: "help" }
        };
    }

    if (rest[0] === "version" || rest.includes("--version") || rest.includes("-v")) {
        return {
            globals,
            command: { kind: "version" }
        };
    }

    if (rest[0].startsWith("-")) {
        throw new CliError("E_USAGE", `Unknown option '${rest[0]}'. Run satori --help for usage.`, 2);
    }

    if (rest[0] === "doctor") {
        let json = false;
        let verbose = false;
        for (const token of rest.slice(1)) {
            if (token === "--json") {
                json = true;
                continue;
            }
            if (token === "--verbose") {
                verbose = true;
                continue;
            }
            throw new CliError("E_USAGE", `Unknown argument for doctor: ${token}`, 2);
        }
        return {
            globals,
            command: { kind: "doctor", json, verbose }
        };
    }

    if (rest[0] === "status") {
        if (rest.slice(1).some((token) => token !== "--json")) {
            throw new CliError("E_USAGE", "Usage: satori status [--json]", 2);
        }
        return { globals, command: { kind: "status", json: rest.includes("--json") } };
    }

    if (rest[0] === "storage") {
        if (rest.length !== 1) {
            throw new CliError("E_USAGE", "Usage: satori storage", 2);
        }
        return { globals, command: { kind: "storage" } };
    }

    if (rest[0] === "index") {
        const [, first, second] = rest;
        if (first === "list" && rest.length === 2) {
            return { globals, command: { kind: "index", action: "list" } };
        }
        const action = first === "rebuild" ? "reindex" : first === "status" ? "status" : "create";
        const target = action === "create" ? first : second;
        const maxLength = action === "create" ? 2 : 3;
        if (rest.length > maxLength || (target !== undefined && (
            !target.trim() || target.startsWith("-") || target.includes("\0")
        ))) {
            throw new CliError("E_USAGE", "Invalid index arguments. Run satori index --help for usage.", 2);
        }
        return { globals, command: { kind: "index", action, ...(target !== undefined ? { path: target } : {}) } };
    }

    if (rest[0] === "install") {
        return {
            globals,
            command: parseInstallCommand("install", rest.slice(1))
        };
    }

    if (rest[0] === "uninstall") {
        return {
            globals,
            command: parseInstallCommand("uninstall", rest.slice(1))
        };
    }

    if (rest[0] === "reranker") {
        const requestedOperation = rest[1];
        if (requestedOperation === undefined || requestedOperation === "status") {
            if (rest.length > 2) {
                throw new CliError("E_USAGE", `Unknown argument for reranker status: ${rest[2]}`, 2);
            }
            return { globals, command: { kind: "reranker", operation: "status", purge: false } };
        }

        let provider: InstallReranker;
        let optionArgs: string[];
        if (requestedOperation === "enable" || requestedOperation === "disable") {
            provider = requestedOperation === "enable" ? "lateon" : "none";
            optionArgs = rest.slice(2);
        } else if (requestedOperation === "use") {
            provider = parseRerankerProvider(rest[2] ?? "", "reranker use", true);
            optionArgs = rest.slice(3);
        } else {
            throw new CliError("E_USAGE", "reranker requires use <provider>, enable, disable, or status.", 2);
        }

        let model: string | undefined;
        let noVerify = false;
        let purge = false;
        for (let i = 0; i < optionArgs.length; i += 1) {
            const token = optionArgs[i];
            if (token === "--model") {
                const value = optionArgs[i + 1]?.trim();
                if (!("modelEnv" in RERANKER_PROVIDERS[provider])) {
                    throw new CliError("E_USAGE", "--model is only valid with the voyage reranker provider.", 2);
                }
                if (!value) {
                    throw new CliError("E_USAGE", "--model requires a non-empty model name.", 2);
                }
                model = value;
                i += 1;
                continue;
            }
            if (token === "--no-verify") {
                if (requestedOperation !== "use" || !("modelEnv" in RERANKER_PROVIDERS[provider])) {
                    throw new CliError("E_USAGE", "--no-verify is only valid with reranker use voyage.", 2);
                }
                noVerify = true;
                continue;
            }
            if (provider === "none" && token === "--purge") {
                purge = true;
                continue;
            }
            throw new CliError("E_USAGE", `Unknown argument for reranker ${requestedOperation}: ${token}`, 2);
        }

        if (provider === "lateon") {
            return { globals, command: { kind: "reranker", operation: "enable", purge: false } };
        }
        if (provider === "none") {
            return { globals, command: { kind: "reranker", operation: "disable", purge } };
        }
        return {
            globals,
            command: { kind: "reranker", operation: "use", provider, ...(model ? { model } : {}), ...(noVerify ? { noVerify: true } : {}), purge: false },
        };
    }

    if (rest[0] === "policy") {
        const subcommand = rest[1];
        if (subcommand === undefined || subcommand === "status") {
            if (rest.length > 2) {
                throw new CliError("E_USAGE", `Unknown argument for policy status: ${rest[2]}`, 2);
            }
            return { globals, command: { kind: "policy", operation: "status" } };
        }
        if (subcommand === "mode") {
            const mode = rest[2];
            if (mode !== "automatic" && mode !== "approved_only") {
                throw new CliError("E_USAGE", "policy mode requires 'automatic' or 'approved_only'.", 2);
            }
            if (rest.length > 3) {
                throw new CliError("E_USAGE", `Unknown argument for policy mode: ${rest[3]}`, 2);
            }
            return { globals, command: { kind: "policy", operation: "mode", mode } };
        }
        if (subcommand === "approve" || subcommand === "revoke") {
            const paths: string[] = [];
            let afterSeparator = false;
            for (const token of rest.slice(2)) {
                if (!afterSeparator && token === "--") {
                    afterSeparator = true;
                    continue;
                }
                if (!afterSeparator && token.startsWith("-")) {
                    throw new CliError("E_USAGE", `Unknown option for policy ${subcommand}: ${token}`, 2);
                }
                paths.push(token);
            }
            if (paths.length === 0) {
                throw new CliError("E_USAGE", `policy ${subcommand} requires at least one directory path.`, 2);
            }
            return { globals, command: { kind: "policy", operation: subcommand, paths } };
        }
        throw new CliError("E_USAGE", "policy requires status, mode <automatic|approved_only>, approve <path...>, or revoke <path...>.", 2);
    }

    if (rest[0] === "gc") {
        let dryRun = false;
        let olderThanDays: number | undefined;
        let worktreeDays: number | undefined;
        let maxSizeGib: number | undefined;
        for (let i = 1; i < rest.length; i += 1) {
            const token = rest[i];
            if (token === "--dry-run") {
                dryRun = true;
                continue;
            }
            if (token === "--older-than") {
                const raw = rest[i + 1];
                if (!raw) throw new CliError("E_USAGE", "Missing value for --older-than.", 2);
                olderThanDays = parsePositiveInteger(raw, "--older-than");
                i += 1;
                continue;
            }
            if (token === "--worktree-days") {
                const raw = rest[i + 1];
                if (raw === undefined || raw === "") throw new CliError("E_USAGE", "Missing value for --worktree-days.", 2);
                const parsed = Number.parseInt(raw, 10);
                if (!Number.isFinite(parsed) || parsed < 0 || String(parsed) !== raw.trim()) {
                    throw new CliError("E_USAGE", "--worktree-days must be a non-negative integer.", 2);
                }
                worktreeDays = parsed;
                i += 1;
                continue;
            }
            if (token === "--max-size") {
                const raw = rest[i + 1];
                if (raw === undefined || raw === "") throw new CliError("E_USAGE", "Missing value for --max-size.", 2);
                const parsed = Number(raw);
                if (!Number.isFinite(parsed) || parsed < 0) {
                    throw new CliError("E_USAGE", "--max-size must be a non-negative number (GiB).", 2);
                }
                maxSizeGib = parsed;
                i += 1;
                continue;
            }
            throw new CliError("E_USAGE", `Unknown argument for gc: ${token}`, 2);
        }
        return {
            globals,
            command: {
                kind: "gc",
                dryRun,
                ...(olderThanDays !== undefined ? { olderThanDays } : {}),
                ...(worktreeDays !== undefined ? { worktreeDays } : {}),
                ...(maxSizeGib !== undefined ? { maxSizeGib } : {}),
            },
        };
    }

    if (rest[0] === "upgrade") {
        if (rest.length !== 1) {
            throw new CliError("E_USAGE", `Unknown arguments for upgrade: ${rest.slice(1).join(" ")}`, 2);
        }
        return {
            globals,
            command: { kind: "upgrade" },
        };
    }

    if (rest[0] === "terminate") {
        if (rest.length !== 1) {
            throw new CliError("E_USAGE", `Unknown arguments for terminate: ${rest.slice(1).join(" ")}`, 2);
        }
        return {
            globals,
            command: { kind: "terminate" },
        };
    }

    if (rest[0] === "tools") {
        if (rest[1] !== "list") {
            throw new CliError("E_USAGE", "Unsupported tools subcommand. Use: tools list", 2);
        }
        if (rest.length > 2) {
            throw new CliError("E_USAGE", `Unknown arguments for tools list: ${rest.slice(2).join(" ")}`, 2);
        }
        return {
            globals,
            command: { kind: "tools-list" }
        };
    }

    if (rest[0] === "tool") {
        if (rest[1] !== "call") {
            throw new CliError("E_USAGE", "Unsupported tool subcommand. Use: tool call <toolName>", 2);
        }
        const toolName = rest[2];
        if (!toolName) {
            throw new CliError("E_USAGE", "Missing tool name. Use: tool call <toolName>", 2);
        }
        if (toolName.startsWith("-")) {
            throw new CliError("E_USAGE", `Unknown option '${toolName}'. Use: tool call <toolName>`, 2);
        }
        const { rawArgsMode, remaining } = parseRawArgsMode(rest.slice(3));
        if (remaining.length > 0) {
            throw new CliError("E_USAGE", `Unknown arguments for tool call: ${remaining.join(" ")}`, 2);
        }
        return {
            globals,
            command: {
                kind: "tool-call",
                toolName,
                rawArgsMode
            }
        };
    }

    if (RESERVED_SUBCOMMANDS.has(rest[0])) {
        throw new CliError("E_USAGE", `Unsupported command '${rest[0]}'.`, 2);
    }

    const toolName = rest[0];
    const { rawArgsMode, remaining } = parseRawArgsMode(rest.slice(1));
    return {
        globals,
        command: {
            kind: "wrapper",
            toolName,
            rawArgsMode,
            wrapperArgs: remaining
        }
    };
}

function readStdin(stdin: NodeJS.ReadStream, timeoutMs: number): Promise<string> {
    return new Promise((resolve, reject) => {
        const chunks: string[] = [];
        let settled = false;

        const timeout = setTimeout(() => {
            if (settled) {
                return;
            }
            settled = true;
            reject(new CliError("E_USAGE", "Timed out while reading stdin JSON for --args-json @-.", 2));
        }, timeoutMs);
        timeout.unref();

        stdin.setEncoding("utf8");
        stdin.on("data", (chunk) => {
            chunks.push(String(chunk));
        });
        stdin.on("error", (error) => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timeout);
            reject(new CliError("E_USAGE", `Failed to read stdin: ${(error as Error).message}`, 2));
        });
        stdin.on("end", () => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timeout);
            resolve(chunks.join(""));
        });
        stdin.resume();
    });
}

function parseJsonObject(value: string, source: string): Record<string, unknown> {
    let parsed: unknown;
    try {
        parsed = JSON.parse(value);
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new CliError("E_USAGE", `Invalid JSON from ${source}: ${message}`, 2);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new CliError("E_USAGE", `JSON from ${source} must be an object.`, 2);
    }
    return parsed as Record<string, unknown>;
}

export async function resolveRawArguments(rawArgsMode: RawArgsMode, options: ResolveRawArgsOptions): Promise<Record<string, unknown>> {
    switch (rawArgsMode.kind) {
        case "none":
            return {};
        case "json":
            return parseJsonObject(rawArgsMode.value, "--args-json");
        case "file": {
            if (!fs.existsSync(rawArgsMode.path)) {
                throw new CliError("E_USAGE", `Arguments file not found: ${rawArgsMode.path}`, 2);
            }
            const content = fs.readFileSync(rawArgsMode.path, "utf8");
            return parseJsonObject(content, "--args-file");
        }
        case "stdin-json": {
            const text = await readStdin(options.stdin || process.stdin, options.stdinTimeoutMs);
            if (text.trim().length === 0) {
                throw new CliError("E_USAGE", "stdin was empty for --args-json @-.", 2);
            }
            return parseJsonObject(text, "--args-json @-");
        }
        default:
            return {};
    }
}

function isPrimitiveEnum(enumValues: unknown[]): boolean {
    return enumValues.every((value) => {
        const valueType = typeof value;
        return valueType === "string" || valueType === "number" || valueType === "boolean";
    });
}

function resolveWrapperPropertySchema(schema: WrapperJsonSchema): WrapperJsonSchema {
    if (Array.isArray(schema.anyOf)) {
        const arrayVariant = schema.anyOf.find(
            (v): v is WrapperJsonSchema => isWrapperJsonSchema(v) && v.type === "array" && unsupportedSchemaReason(v) === null,
        );
        if (arrayVariant) return arrayVariant;
        const anySupported = schema.anyOf.find(
            (v): v is WrapperJsonSchema => isWrapperJsonSchema(v) && unsupportedSchemaReason(v) === null,
        );
        if (anySupported) return anySupported;
    }
    return schema;
}

function unsupportedSchemaReason(schema: unknown): string | null {
    if (!isWrapperJsonSchema(schema)) {
        return "schema is not an object";
    }
    if ("oneOf" in schema) {
        return "oneOf is not supported in wrapper mode";
    }
    if ("anyOf" in schema) {
        if (
            Array.isArray(schema.anyOf)
            && schema.anyOf.some((v) => isWrapperJsonSchema(v) && unsupportedSchemaReason(v) === null)
        ) {
            return null;
        }
        return "anyOf is not supported in wrapper mode";
    }
    if ("allOf" in schema) {
        return "allOf is not supported in wrapper mode";
    }
    if ("$ref" in schema) {
        return "$ref is not supported in wrapper mode";
    }
    if ("patternProperties" in schema) {
        return "patternProperties is not supported in wrapper mode";
    }

    if (Array.isArray(schema.enum) && !isPrimitiveEnum(schema.enum)) {
        return "enum values must be primitive";
    }

    if (schema.type === "array") {
        const itemSchema = schema.items;
        if (!isWrapperJsonSchema(itemSchema)) {
            return "array items schema is missing";
        }
        const itemReason = unsupportedSchemaReason(itemSchema);
        if (itemReason) {
            return `array item schema unsupported: ${itemReason}`;
        }
        if (typeof itemSchema.type === "string" && !PRIMITIVE_TYPES.has(itemSchema.type) && !Array.isArray(itemSchema.enum)) {
            return "array item type must be primitive";
        }
        return null;
    }

    if (typeof schema.type === "string" && schema.type !== "object" && !PRIMITIVE_TYPES.has(schema.type) && !Array.isArray(schema.enum)) {
        return `schema type '${schema.type}' is not supported`;
    }

    return null;
}

function parseBooleanValue(value: string): boolean {
    if (value === "true") {
        return true;
    }
    if (value === "false") {
        return false;
    }
    throw new CliError("E_USAGE", `Invalid boolean value '${value}'. Use true or false.`, 2);
}

function parseEnumValue(raw: string, enumValues: unknown[]): unknown {
    for (const entry of enumValues) {
        if (typeof entry === "string" && entry === raw) {
            return entry;
        }
        if (typeof entry === "number" && Number(raw) === entry) {
            return entry;
        }
        if (typeof entry === "boolean") {
            if (raw === "true" && entry === true) {
                return true;
            }
            if (raw === "false" && entry === false) {
                return false;
            }
        }
    }
    throw new CliError("E_USAGE", `Value '${raw}' is not in enum [${enumValues.map(String).join(", ")}].`, 2);
}

function parsePrimitive(schema: WrapperJsonSchema, raw: string): unknown {
    if (Array.isArray(schema.enum)) {
        return parseEnumValue(raw, schema.enum);
    }

    switch (schema.type) {
        case "string":
            return raw;
        case "number": {
            const parsed = Number(raw);
            if (!Number.isFinite(parsed)) {
                throw new CliError("E_USAGE", `Value '${raw}' must be a finite number.`, 2);
            }
            return parsed;
        }
        case "integer": {
            const parsed = Number(raw);
            if (!Number.isInteger(parsed)) {
                throw new CliError("E_USAGE", `Value '${raw}' must be an integer.`, 2);
            }
            return parsed;
        }
        case "boolean":
            return parseBooleanValue(raw);
        default:
            throw new CliError("E_SCHEMA_UNSUPPORTED", `Primitive parsing unsupported for schema type '${String(schema.type)}'. Use --args-json/--args-file.`, 2);
    }
}

export function parseWrapperArgumentsFromSchema(
    toolName: string,
    inputSchema: unknown,
    wrapperArgs: string[]
): Record<string, unknown> {
    if (!isWrapperJsonSchema(inputSchema)) {
        throw new CliError("E_SCHEMA_UNSUPPORTED", `${toolName} schema is missing or invalid. Use --args-json/--args-file.`, 2);
    }

    const schema = inputSchema;
    const rootReason = unsupportedSchemaReason(schema);
    if (rootReason) {
        throw new CliError("E_SCHEMA_UNSUPPORTED", `${toolName} schema unsupported (${rootReason}). Use --args-json/--args-file.`, 2);
    }

    const properties = schema.properties;
    if (!properties || typeof properties !== "object") {
        throw new CliError("E_SCHEMA_UNSUPPORTED", `${toolName} schema has no object properties. Use --args-json/--args-file.`, 2);
    }

    const requiredProps = Array.isArray(schema.required)
        ? schema.required.filter((entry: unknown): entry is string => typeof entry === "string")
        : [];

    const normalizedToCanonical = new Map<string, string>();
    const propertySchemas = new Map<string, WrapperJsonSchema>();

    for (const [propertyName, propertySchema] of Object.entries(properties)) {
        if (!isWrapperJsonSchema(propertySchema)) {
            throw new CliError(
                "E_SCHEMA_UNSUPPORTED",
                `${toolName}.${propertyName} uses unsupported schema (schema is not an object). Use --args-json/--args-file.`,
                2
            );
        }
        const normalized = normalizeFlagToken(`--${propertyName}`);
        normalizedToCanonical.set(normalized, propertyName);
        propertySchemas.set(propertyName, propertySchema);
    }

    const parsed: Record<string, unknown> = {};

    for (let i = 0; i < wrapperArgs.length; i += 1) {
        const token = wrapperArgs[i];
        if (!token.startsWith("--")) {
            throw new CliError("E_USAGE", `Unexpected positional argument '${token}'.`, 2);
        }

        const normalizedFlag = normalizeFlagToken(token);
        const isJsonFlag = normalizedFlag.endsWith("_json");
        const baseNormalized = isJsonFlag ? normalizedFlag.slice(0, -5) : normalizedFlag;
        const canonicalName = normalizedToCanonical.get(baseNormalized);
        if (!canonicalName) {
            throw new CliError("E_USAGE", `Unknown flag '${token}' for tool '${toolName}'.`, 2);
        }

        const rawPropertySchema = propertySchemas.get(canonicalName);
        if (!rawPropertySchema) {
            throw new CliError("E_SCHEMA_UNSUPPORTED", `${toolName}.${canonicalName} schema is missing. Use --args-json/--args-file.`, 2);
        }
        if (isJsonFlag) {
            const next = wrapperArgs[i + 1];
            if (!next) {
                throw new CliError("E_USAGE", `Missing JSON value for ${token}.`, 2);
            }
            parsed[canonicalName] = parseJsonObject(next, token);
            i += 1;
            continue;
        }

        const unsupportedReason = unsupportedSchemaReason(rawPropertySchema);
        if (unsupportedReason) {
            throw new CliError(
                "E_SCHEMA_UNSUPPORTED",
                `${toolName}.${canonicalName} uses unsupported schema (${unsupportedReason}). Use --args-json/--args-file.`,
                2
            );
        }
        const propertySchema = resolveWrapperPropertySchema(rawPropertySchema);

        if (propertySchema?.type === "object") {
            throw new CliError("E_USAGE", `Flag '${token}' requires JSON input. Use --${stripFlagPrefix(token)}-json '<json>'.`, 2);
        }

        if (propertySchema?.type === "array") {
            const next = wrapperArgs[i + 1];
            if (!next || next.startsWith("--")) {
                throw new CliError("E_USAGE", `Missing value for ${token}.`, 2);
            }
            const itemSchema = propertySchema.items;
            if (!isWrapperJsonSchema(itemSchema)) {
                throw new CliError("E_SCHEMA_UNSUPPORTED", `${toolName}.${canonicalName} array items schema is missing. Use --args-json/--args-file.`, 2);
            }
            const parsedValue = parsePrimitive(itemSchema, next);
            const existing = parsed[canonicalName];
            if (!Array.isArray(existing)) {
                parsed[canonicalName] = [parsedValue];
            } else {
                existing.push(parsedValue);
            }
            i += 1;
            continue;
        }

        if (propertySchema?.type === "boolean") {
            const next = wrapperArgs[i + 1];
            if (!next || next.startsWith("--")) {
                parsed[canonicalName] = true;
            } else {
                parsed[canonicalName] = parseBooleanValue(next);
                i += 1;
            }
            continue;
        }

        const next = wrapperArgs[i + 1];
        if (!next || next.startsWith("--")) {
            throw new CliError("E_USAGE", `Missing value for ${token}.`, 2);
        }
        parsed[canonicalName] = parsePrimitive(propertySchema, next);
        i += 1;
    }

    for (const requiredProp of requiredProps) {
        if (!(requiredProp in parsed)) {
            throw new CliError("E_USAGE", `Missing required flag for '${toolName}': --${requiredProp}.`, 2);
        }
    }

    return parsed;
}
