#!/usr/bin/env node

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { INSTALL_CLIENT_VALUES, parseCliArgs, parseWrapperArgumentsFromSchema, resolveRawArguments } from "./args.js";
import type { ParsedCommand } from "./args.js";
import { connectCliMcpSession, type CallToolResult, type ListToolsResult } from "./client.js";
import { asCliError, CliError } from "./errors.js";
import {
    DEFAULT_TEXT_WIDTH,
    emitError,
    emitJson,
    formatToolResultText,
    formatToolsListText,
    inferManageStatusState,
    parseStructuredEnvelope,
    type CliWriters,
} from "./format.js";
import { formatCommandHelpText } from "./command-help.js";
import {
    assertAutoClientTargets,
    executeInstallCommand,
    executeManagedRuntimeUpgrade,
    type ManagedRuntimeCommand,
    type ManagedRuntimeStep,
    type ManagedRuntimeUpgradePhase,
    type ManagedRuntimeUpgradeResult,
} from "./install.js";
import type { LateOnAuthorityLoader } from "./lateon-model-store.js";
import type { ModelProgressEvent, ModelProgressReporter } from "./model-store.js";
import type {
    InstallPreflightDependencies,
    InstallPreflightInput,
    InstallPreflightResult,
} from "./install-preflight.js";
import {
    runInstallPostflight,
    type InstallPostflightOptions,
    type InstallPostflightResult,
} from "./install-postflight.js";
import { verifyManagedPackageInstallability } from "./package-installability.js";
import { resolveInstalledPackageVersions, resolveRuntimeVersionState, runDoctor } from "./doctor.js";
import type { DoctorPackageVersion, DoctorResult, RuntimeVersionState } from "./doctor.js";
import { emitDoctorText, formatStatusText } from "./doctor-format.js";
import { emitInstallText } from "./install-format.js";
import { executeManagedRerankerCommand, formatRerankerText } from "./runtime-reranker.js";
import { promptHiddenApiKey } from "./voyage-api-key.js";
import { SATORI_CLI_NPX_COMMAND, satoriCliCommand } from "./cli-command.js";
import { buildLocalDiagnosticEvent, recordLocalDiagnosticEvent } from "./local-diagnostics.js";
import {
    CliUpgradeDelegationStartError,
    combineUpgradeResult,
    formatUpgradeText,
    installGlobalCliAndDelegate,
    type GlobalCliUpgradeInput,
} from "./upgrade.js";
import {
    compareStableVersions,
    parseStableVersion,
    resolveSatoriUpgradeTarget,
    type SatoriUpgradeTarget,
} from "./upgrade-target.js";
import {
    formatTerminateText,
    terminateSatoriServers,
    type TerminateOptions,
    type TerminateResult,
} from "./terminate.js";
import {
    formatGcText,
    runGcCommand,
    type GcCommandOptions,
    type GcResult,
} from "./gc.js";
import {
    executeWorkspacePolicyCommand,
    formatWorkspacePolicyText,
} from "./workspace-policy.js";
import { sanitizeTerminalText } from "./terminal-sanitize.js";

interface RunCliOptions {
    writeStdout?: (text: string) => void;
    writeStderr?: (text: string) => void;
    stdin?: NodeJS.ReadStream;
    stdoutIsTTY?: boolean;
    promptVoyageApiKey?: () => Promise<string>;
    env?: NodeJS.ProcessEnv;
    serverCommand?: string;
    serverArgs?: string[];
    serverEnv?: Record<string, string>;
    startupTimeoutMs?: number;
    callTimeoutMs?: number;
    cwd?: string;
    installabilityVerifier?: () => string | Promise<string>;
    installRuntimeCommand?: ManagedRuntimeCommand;
    installPreflightDependencies?: InstallPreflightDependencies;
    installPreflightRunner?: (
        input: InstallPreflightInput,
        dependencies?: InstallPreflightDependencies,
    ) => Promise<InstallPreflightResult>;
    /** Structural test seam for LateOn acquisition; the production default binds the frozen digest. */
    installLateOnAuthorityLoader?: LateOnAuthorityLoader;
    /** Test seam: a pre-verified Potion model directory, skipping acquisition. */
    installPotionModelPath?: string;
    /** Test seam: a pre-verified extended CBM extractor pack directory, skipping acquisition. */
    installCbmExtendedPath?: string;
    doctorRunner?: (options: { env: NodeJS.ProcessEnv }) => DoctorResult | Promise<DoctorResult>;
    versionResolver?: () => DoctorPackageVersion[];
    runtimeStateResolver?: (
        homeDir: string,
        packageVersions: readonly DoctorPackageVersion[],
    ) => RuntimeVersionState;
    nowMs?: () => number;
    /** Test/embed override; null disables best-effort local recording. */
    diagnosticsPath?: string | null;
    installPostflightRunner?: (options: InstallPostflightOptions) => Promise<InstallPostflightResult>;
    upgradeTargetResolver?: () => SatoriUpgradeTarget | Promise<SatoriUpgradeTarget>;
    managedRuntimeUpgradeRunner?: (
        target: SatoriUpgradeTarget,
        options: {
            homeDir: string;
            env: NodeJS.ProcessEnv;
            preflightDependencies?: InstallPreflightDependencies;
            preflightRunner?: RunCliOptions["installPreflightRunner"];
            onUpgradeProgress?: (phase: ManagedRuntimeUpgradePhase) => void;
            modelProgress?: ModelProgressReporter;
            installRetryCommand?: string;
        },
    ) => Promise<ManagedRuntimeUpgradeResult>;
    globalCliUpgradeRunner?: (input: GlobalCliUpgradeInput) => number | Promise<number>;
    invokedScriptPath?: string;
    terminateRunner?: (options: TerminateOptions) => Promise<TerminateResult>;
    gcRunner?: (options: GcCommandOptions) => Promise<GcResult>;
    connectSession?: (options: {
        command: string;
        args: string[];
        env: Record<string, string | undefined>;
        cwd?: string;
        startupTimeoutMs: number;
        callTimeoutMs: number;
        writeStderr: (text: string) => void;
    }) => Promise<CliSession>;
}

interface ToolDescriptor {
    name: string;
    inputSchema?: unknown;
    input_schema?: unknown;
}

interface CliSession {
    listTools(): Promise<ListToolsResult>;
    callTool(name: string, args: Record<string, unknown>): Promise<CallToolResult>;
    close(): Promise<void>;
    readonly launcherPid?: number | null;
    readonly serverVersion?: { name?: string; version?: string };
}

interface TextContentEntry {
    type: "text";
    text: string;
}

const AGENT_INSTRUCTIONS = [
    "For indexed repositories, use Satori search_codebase with format=\"text\" for unfamiliar behavior or quoted literals.",
    "Check the excerpt first. For missing source, batch files and line ranges in read_file targets.",
    "Use call_graph for callers. Keep shell tools for edits, Git, commands and authorized fallback when Satori is unavailable.",
].join("\n");

const DEFAULT_MANAGE_INDEX_POLL_INTERVAL_MS = 250;

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null;
}

function firstText(result: unknown): string | null {
    const content = isRecord(result) ? result.content : undefined;
    if (!Array.isArray(content)) {
        return null;
    }
    const entry = content.find((item): item is TextContentEntry => (
        isRecord(item) && item.type === "text" && typeof item.text === "string"
    ));
    return entry?.text ?? null;
}

function parseToolPayload(result: unknown): Record<string, unknown> | null {
    const text = firstText(result);
    if (!text) {
        return null;
    }
    try {
        const payload: unknown = JSON.parse(text);
        return isRecord(payload) ? payload : null;
    } catch {
        return null;
    }
}

function operationPhase(result: unknown): string | null {
    const operation = parseToolPayload(result)?.operation;
    return isRecord(operation) && typeof operation.phase === "string"
        ? operation.phase
        : null;
}

function shouldAwaitManagedIndex(toolName: string, args: Record<string, unknown>): boolean {
    return toolName === "manage_index"
        && (args.action === "create" || args.action === "reindex")
        && typeof args.path === "string";
}

function isManageIndexTerminal(result: unknown): boolean {
    if (isRecord(result) && result.isError === true) return true;
    const envelope = parseStructuredEnvelope(result);
    if (envelope && envelope.status !== "ok"
        && !(envelope.status === "not_ready" && envelope.reason === "indexing")) return true;
    const phase = operationPhase(result);
    const state = inferManageStatusState(result);
    if (phase === "failed" || phase === "blocked" || phase === "cancelled") {
        return true;
    }
    if (phase === "completed") {
        return state === "indexed";
    }
    return state === "indexed"
        || state === "indexfailed"
        || state === "requires_reindex"
        || state === "not_indexed";
}

async function waitForManageIndex(
    session: CliSession,
    pathValue: string,
    pollIntervalMs: number,
): Promise<CallToolResult> {
    while (true) {
        const status = await session.callTool("manage_index", { action: "status", path: pathValue });
        if (isManageIndexTerminal(status)) {
            return status;
        }
        await new Promise<void>((resolve) => setTimeout(resolve, pollIntervalMs));
    }
}

function readPackageVersion(): string {
    try {
        const currentFile = fileURLToPath(import.meta.url);
        const packagePath = path.resolve(path.dirname(currentFile), "..", "package.json");
        const content = fs.readFileSync(packagePath, "utf8");
        const parsed = JSON.parse(content);
        if (parsed && typeof parsed.version === "string") {
            return parsed.version;
        }
    } catch {
        // Best-effort only.
    }
    return "unknown";
}

function installedPackageVersion(
    packages: DoctorPackageVersion[],
    packageName: string,
): string | null {
    return packages.find((entry) => entry.name === packageName)?.version ?? null;
}

function buildVersionPayload(packages: DoctorPackageVersion[], state: RuntimeVersionState) {
    const cliVersion = state.cliVersion || readPackageVersion();
    const releaseMcpVersion = installedPackageVersion(packages, "@satori-code/mcp")
        ?? state.releaseMcpVersion;
    const releaseCoreVersion = installedPackageVersion(packages, "@satori-code/core")
        ?? state.releaseCoreVersion;
    const hasActiveMcp = state.activeManagedMcpVersion !== null;
    return {
        name: "@satori-code/cli",
        cli: "satori",
        version: cliVersion,
        cliVersion,
        mcpVersion: hasActiveMcp ? state.activeManagedMcpVersion : releaseMcpVersion,
        coreVersion: hasActiveMcp ? state.activeManagedCoreVersion : releaseCoreVersion,
        releaseMcpVersion,
        releaseCoreVersion,
        activeManagedMcpVersion: state.activeManagedMcpVersion,
        activeManagedCoreVersion: state.activeManagedCoreVersion,
        activeLauncherPath: state.activeLauncherPath,
        managedLauncherStatus: state.managedLauncherStatus,
    };
}

function formatVersionText(result: ReturnType<typeof buildVersionPayload>): string {
    const lines = [
        "Satori",
        "",
        `CLI: ${result.cliVersion}`,
    ];
    const hasActiveRuntime = result.activeManagedMcpVersion !== null;
    const activeMatchesReleaseTarget = hasActiveRuntime
        && result.activeManagedMcpVersion === result.releaseMcpVersion
        && result.activeManagedCoreVersion !== null
        && result.activeManagedCoreVersion === result.releaseCoreVersion;
    if (activeMatchesReleaseTarget) {
        lines.push(
            `Active managed runtime: MCP ${result.activeManagedMcpVersion}${result.activeManagedCoreVersion ? ` · Core ${result.activeManagedCoreVersion}` : ""}`,
            `Managed launcher: ${result.activeLauncherPath ?? "unknown"}`,
        );
    } else {
        if (result.releaseMcpVersion !== null) {
            lines.push(`CLI release target: MCP ${result.releaseMcpVersion}${result.releaseCoreVersion ? ` · Core ${result.releaseCoreVersion}` : ""}`);
        }
        if (hasActiveRuntime) {
            lines.push(
                `Active managed runtime: MCP ${result.activeManagedMcpVersion}${result.activeManagedCoreVersion ? ` · Core ${result.activeManagedCoreVersion}` : ""}`,
                `Managed launcher: ${result.activeLauncherPath ?? "unknown"}`,
            );
        } else if (result.activeLauncherPath && result.managedLauncherStatus !== "missing") {
            lines.push(`Managed launcher: ${result.activeLauncherPath}`);
        } else {
            lines.push("Managed launcher: not installed");
        }
        if (hasActiveRuntime) {
            lines.push("", "CLI release target and active managed runtime differ.");
        }
    }
    lines.push("");
    return lines.join("\n");
}

function findGitRepositoryRoot(startDir: string): string | null {
    let current = path.resolve(startDir);
    while (true) {
        if (fs.existsSync(path.join(current, ".git"))) {
            return current;
        }
        const parent = path.dirname(current);
        if (parent === current) {
            return null;
        }
        current = parent;
    }
}

function resolveCliSessionRootsEnv(
    command: ParsedCommand,
    env: NodeJS.ProcessEnv,
    homeDir: string,
    cwd: string | undefined,
    indexPath?: string,
): Record<string, string> {
    if (env.SATORI_SESSION_ROOTS_JSON !== undefined && env.SATORI_SESSION_ROOTS_JSON !== "") {
        return {};
    }
    const candidates: string[] = [];
    const effectiveCwd = path.resolve(cwd ?? process.cwd());
    if (indexPath && fs.statSync(indexPath, { throwIfNoEntry: false })?.isDirectory()) {
        const relative = path.relative(effectiveCwd, indexPath);
        if (relative === ".." || relative.startsWith(`..${path.sep}`)) candidates.push(indexPath);
    }
    if (command.kind === "wrapper") {
        for (let i = 0; i < command.wrapperArgs.length - 1; i += 1) {
            const flag = command.wrapperArgs[i];
            if (flag === "--path" || flag === "--codebase-root" || flag === "--codebaseRoot") {
                candidates.push(command.wrapperArgs[i + 1]!);
            }
        }
    }
    if ((command.kind === "wrapper" || command.kind === "tool-call") && command.rawArgsMode.kind === "json") {
        try {
            const rawObj = JSON.parse(command.rawArgsMode.value) as Record<string, unknown>;
            if (typeof rawObj?.path === "string") candidates.push(rawObj.path);
            if (typeof rawObj?.codebaseRoot === "string") candidates.push(rawObj.codebaseRoot);
        } catch {
            // Leave raw JSON validation to resolveRawArguments.
        }
    }
    if (candidates.length === 0) return {};

    const resolvedHome = path.resolve(homeDir);
    const resolvedStateRoot = path.resolve(env.SATORI_STATE_ROOT ?? path.join(homeDir, ".satori"));
    const isBroad = (dir: string): boolean => {
        const r = path.resolve(dir);
        return r === path.sep || r === resolvedHome || r === resolvedStateRoot || r.startsWith(`${resolvedStateRoot}${path.sep}`);
    };

    const roots = new Set<string>();
    for (const candidate of candidates) {
        if (!path.isAbsolute(candidate)) continue;
        try {
            const stat = fs.statSync(candidate);
            const dir = stat.isDirectory() ? candidate : path.dirname(candidate);
            const targetRoot = findGitRepositoryRoot(dir) ?? dir;
            if (!isBroad(targetRoot)) {
                roots.add(targetRoot);
            }
        } catch {
            // Non-existent path: leave error handling to the MCP tool.
        }
    }
    if (roots.size === 0) return {};

    try {
        if (fs.statSync(effectiveCwd).isDirectory() && !isBroad(effectiveCwd)) {
            roots.add(effectiveCwd);
        }
    } catch {
        // Ignore missing cwd.
    }
    return { SATORI_SESSION_ROOTS_JSON: JSON.stringify([...roots].slice(0, 16)) };
}

function terminalWidth(): number {
    const columns = process.stdout.columns;
    return typeof columns === "number" && columns >= 40 ? columns : DEFAULT_TEXT_WIDTH;
}

function resolveDefaultServerInvocation(homeDir: string): { command: string; args: string[] } {
    const managedLauncherPath = path.join(homeDir, ".satori", "bin", "satori-mcp.js");
    if (fs.existsSync(managedLauncherPath)) {
        return { command: process.execPath, args: [managedLauncherPath] };
    }
    throw new CliError(
        "E_USAGE",
        `Satori managed runtime is not installed. Run ${satoriCliCommand("install")} first.`,
        2,
    );
}

function buildHelpPayload() {
    return {
        usage: "satori <command>",
        commands: [
            `install [--client ${INSTALL_CLIENT_VALUES}] [--reranker lateon|voyage|none] [--reranker-model <model>] [--no-verify] [--profile default|minimal|all-text] [--no-instructions] [--no-hooks] [--no-skill] [--index|--no-index] [--dry-run] (default: auto-detect Codex, Claude Code, OpenCode, Cursor, VS Code, and Windsurf, as well as Pi; agy is opt-in; local Potion embeddings with the native vector store and LateOn D24 reranking on Linux x64 and Linux ARM64 with glibc)`,
            "version (-v, --version)",
            "upgrade",
            "terminate",
            "reranker use <provider> [--model <name>] [--no-verify]|enable|disable|status [--purge] (select and inspect the reranker for the installed runtime)",
            "policy [status|mode <automatic|approved_only>|approve <path...>|revoke <path...>] (inspect or restrict implicit local workspace access)",
            `uninstall [--client ${INSTALL_CLIENT_VALUES}] [--dry-run] [--purge] (default: all supported clients; --purge also stops servers and deletes the runtime, models, and indexes)`,
            "doctor [--verbose] [--json]",
            "status [--json]",
            "storage",
            "index [path]",
            "index list",
            "index status [path]",
            "index rebuild [path]",
            "gc [--dry-run] [--older-than <days>] [--worktree-days <days>] [--max-size <gib>]",
            "tools list",
            "tool call <toolName> --args-json '<json>'",
            "tool call <toolName> --args-file <path>",
            "<toolName> [schema-driven flags]"
        ],
        globalFlags: [
            "--startup-timeout-ms <n>",
            "--call-timeout-ms <n>",
            "--format json|text",
            "--debug",
            "-v, --version"
        ]
    };
}

function formatHelpText(): string {
    return [
        "Satori",
        "",
        "Give your coding agent a searchable map of your repository.",
        "",
        "Usage:",
        "  satori <command>",
        "",
        "Get started (no global install required):",
        `  ${satoriCliCommand("install")}`,
        `  ${satoriCliCommand("status")}`,
        "  Restart your agent. Satori indexes automatically in eligible repositories.",
        `  or run \`${satoriCliCommand("install --index")}\` inside a repository.`,
        "",
        "Optional persistent command:",
        "  npm install -g @satori-code/cli@latest",
        "",
        "Everyday commands:",
        "  install       Set up Satori for detected clients",
        "  status        Check runtime health and see what needs attention",
        "  index [path]  Index a repository (defaults to the current directory)",
        "  index list    Show visible indexes and active builds",
        "  index status  Check a repository's index",
        "  index rebuild Rebuild a repository's index",
        "  storage       Check disk usage and estimate reclaimable space",
        "",
        "Runtime and maintenance:",
        "  version       Show installed CLI, MCP, and Core versions",
        "  upgrade       Update the CLI and its compatible MCP/Core runtime",
        "  terminate     Stop all running Satori MCP servers",
        "  reranker      Select or show reranking for the installed runtime",
        "  policy        Inspect or restrict local workspace access",
        "  doctor        Check installation, runtime, and client configuration",
        "  gc            Reclaim index storage (preview with --dry-run)",
        "  uninstall     Remove client configuration. Add --purge to delete all data.",
        "",
        "MCP tools:",
        "  tools list    List MCP tools (use --format text for a summary)",
        "  tool call     Call an MCP tool from the terminal",
        "  <toolName>    Call an MCP tool directly with schema-driven --<flag> options",
        "",
        "Reranking:",
        "  satori reranker enable       Use local LateOn",
        "  satori reranker disable      Turn off reranking",
        "  satori reranker use voyage   Use a paid API that receives code excerpts",
        "  Run `satori help reranker` for keys, models and --no-verify.",
        "",
        "Options:",
        "  -v, --version     Show installed CLI, MCP, and Core versions",
        "  --format json     Print structured output",
        "  --debug           Show MCP startup details",
        "",
        "Run `satori help <command>` or `satori <command> --help` for options and examples.",
        `Run \`${SATORI_CLI_NPX_COMMAND} --format json --help\` for complete command syntax.`,
        "",
    ].join("\n");
}

function resolveToolSchema(toolsResult: unknown, toolName: string): unknown {
    const tools = isRecord(toolsResult) && Array.isArray(toolsResult.tools)
        ? toolsResult.tools
        : [];
    const tool = tools.find((entry): entry is ToolDescriptor => (
        isRecord(entry) && typeof entry.name === "string" && entry.name === toolName
    ));
    if (!tool) {
        throw new CliError("E_USAGE", `Unknown tool '${toolName}'.`, 2);
    }
    const schema = tool.inputSchema ?? tool.input_schema;
    if (!schema || typeof schema !== "object") {
        throw new CliError("E_SCHEMA_UNSUPPORTED", `${toolName} schema is missing or invalid. Use --args-json/--args-file.`, 2);
    }
    return schema;
}

function summarizeEnvelopeError(writers: { writeStderr: (text: string) => void }, envelope: ReturnType<typeof parseStructuredEnvelope>): void {
    if (!envelope) {
        return;
    }
    const status = envelope.status;
    const reasonPart = envelope.reason ? ` reason=${envelope.reason}` : "";
    const statusHintPart = envelope.hintStatus ? ` status_hint=${JSON.stringify(envelope.hintStatus)}` : "";
    writers.writeStderr(`E_TOOL_ERROR status=${status}${reasonPart}${statusHintPart}\n`);
}

function evaluateToolResultForError(
    result: unknown,
    writers: { writeStderr: (text: string) => void; },
    format: "json" | "text",
): number | null {
    if (isRecord(result) && result.isError === true) {
        const text = firstText(result);
        const message = text && format === "text"
            ? formatToolResultText(result).trimEnd()
            : text || "tool call failed";
        writers.writeStderr(`E_TOOL_ERROR ${message}\n`);
        return 1;
    }

    const envelope = parseStructuredEnvelope(result);
    if (envelope && envelope.status !== "ok") {
        summarizeEnvelopeError(writers, envelope);
        return 1;
    }

    return null;
}

function manageIndexOperationFailureExit(
    result: unknown,
    writers: { writeStderr: (text: string) => void; },
): number | null {
    const phase = operationPhase(result);
    if (phase === "failed" || phase === "blocked" || phase === "cancelled") {
        writers.writeStderr(`E_TOOL_ERROR manage_index operation phase=${phase}\n`);
        return 1;
    }
    return null;
}

async function invokeTool(
    toolName: string,
    args: Record<string, unknown>,
    session: CliSession,
    manageIndexPollIntervalMs: number,
    writers: { writeStdout: (text: string) => void; writeStderr: (text: string) => void; },
    format: "json" | "text" | "silent",
    diagnostics: { path: string; nowMs: () => number } | null,
): Promise<number> {
    const errorFormat = format === "silent" ? "json" : format;
    const startedAt = diagnostics?.nowMs() ?? 0;
    let result: CallToolResult;
    let initialErrorExit: number | null;
    let rawSource: boolean;
    let displayResult: CallToolResult;
    try {
        result = await session.callTool(toolName, args);
        const symbol = args.open_symbol;
        rawSource = toolName === "read_file" && !result.isError && result.structuredContent === undefined
            && args.mode !== "annotated" && args.presentation !== "compact"
            && !(isRecord(symbol) && ("symbolId" in symbol || "symbolLabel" in symbol));
        displayResult = toolName === "read_file" && !result.isError && result.structuredContent !== undefined
            ? { ...result, content: [{ type: "text", text: JSON.stringify(result.structuredContent) }] }
            : result;
        initialErrorExit = rawSource ? null : evaluateToolResultForError(displayResult, writers, errorFormat);
        if (initialErrorExit === null && shouldAwaitManagedIndex(toolName, args)) {
            result = await waitForManageIndex(session, args.path as string, manageIndexPollIntervalMs);
            displayResult = result;
        }
    } catch (error) {
        if (diagnostics) {
            recordLocalDiagnosticEvent(diagnostics.path, buildLocalDiagnosticEvent({
                toolName,
                args,
                result: { isError: true },
                durationMs: diagnostics.nowMs() - startedAt,
            }));
        }
        throw error;
    }
    if (diagnostics) {
        recordLocalDiagnosticEvent(diagnostics.path, buildLocalDiagnosticEvent({
            toolName,
            args,
            result,
            durationMs: diagnostics.nowMs() - startedAt,
        }));
    }

    const awaitedManageIndex = initialErrorExit === null && shouldAwaitManagedIndex(toolName, args);
    const finalErrorExit = initialErrorExit
        ?? (awaitedManageIndex
            ? evaluateToolResultForError(result, writers, errorFormat) ?? manageIndexOperationFailureExit(result, writers)
            : null);

    if (format === "text") {
        // The error state is decided first: stdout carries only successful output.
        if (finalErrorExit === null) {
            writers.writeStdout(formatToolResultText(displayResult, rawSource));
        } else if (!(isRecord(result) && result.isError === true)) {
            // Summarizers print only status lines; keep the readable result on stderr.
            writers.writeStderr(formatToolResultText(displayResult));
        }
    } else if (format === "json") {
        emitJson(writers, result);
    }

    return finalErrorExit ?? 0;
}

const MEBIBYTE = 1024 * 1024;

function formatModelBytes(bytes: number): string {
    return `${(bytes / MEBIBYTE).toFixed(1)} MiB`;
}

function createModelProgressReporter(writers: CliWriters): ModelProgressReporter {
    let nextProgressPercent = 10;
    return (event: ModelProgressEvent) => {
        const title = event.label.charAt(0).toUpperCase() + event.label.slice(1);
        switch (event.phase) {
            case "checking":
                return;
            case "repairing":
                writers.writeStderr(`${title}: cached copy failed verification; downloading it again.\n`);
                return;
            case "downloading": {
                nextProgressPercent = 10;
                const resumed = event.resumedBytes > 0
                    ? `, resuming at ${formatModelBytes(event.resumedBytes)}`
                    : "";
                writers.writeStderr(
                    `${title}: downloading ${event.repository} (${formatModelBytes(event.totalBytes)}${resumed})...\n`,
                );
                return;
            }
            case "progress": {
                const percent = Math.min(100, Math.floor((event.totalBytesDownloaded / event.totalBytes) * 100));
                if (percent < nextProgressPercent && event.totalBytesDownloaded < event.totalBytes) return;
                const displayPercent = event.totalBytesDownloaded >= event.totalBytes ? 100 : Math.floor(percent / 10) * 10;
                while (nextProgressPercent <= displayPercent) nextProgressPercent += 10;
                writers.writeStderr(
                    `  ${String(displayPercent).padStart(3)}% · ${formatModelBytes(event.totalBytesDownloaded)} / ${formatModelBytes(event.totalBytes)}\n`,
                );
                return;
            }
            case "retrying":
                writers.writeStderr(`${title}: ${event.reason}; retrying (attempt ${event.attempt + 1})...\n`);
                return;
            case "verifying":
                return;
            case "ready":
                writers.writeStderr(
                    `${title}: ${event.source === "cached" ? "ready" : "downloaded and verified"} (${formatModelBytes(event.totalBytes)}).\n`,
                );
        }
    };
}

export async function runCli(argv: string[], options: RunCliOptions = {}): Promise<number> {
    const writers = {
        writeStdout: options.writeStdout || ((text: string) => process.stdout.write(text)),
        writeStderr: options.writeStderr || ((text: string) => process.stderr.write(text)),
    };
    const effectiveEnv = options.env || process.env;
    const homeDir = effectiveEnv.HOME || os.homedir();
    const diagnosticsPath = options.diagnosticsPath === null || (options.connectSession && options.diagnosticsPath === undefined)
        ? null
        : options.diagnosticsPath || path.join(homeDir, ".satori", "diagnostics", "events.jsonl");
    const diagnostics = diagnosticsPath
        ? { path: diagnosticsPath, nowMs: options.nowMs || (() => performance.now()) }
        : null;
    let parsedFormat: "json" | "text" = "json";
    let parsedFormatExplicit = false;
    let parsedCommandKind: ParsedCommand["kind"] | null = null;

    try {
        const parsed = parseCliArgs(argv);
        parsedFormat = parsed.globals.format;
        parsedFormatExplicit = parsed.globals.formatExplicit;
        parsedCommandKind = parsed.command.kind;
        const startupTimeoutMs = options.startupTimeoutMs ?? parsed.globals.startupTimeoutMs;
        const callTimeoutMs = options.callTimeoutMs ?? parsed.globals.callTimeoutMs;

        if (parsed.command.kind === "help") {
            if (parsed.globals.formatExplicit && parsed.globals.format === "json") {
                emitJson(writers, buildHelpPayload());
            } else {
                writers.writeStdout(parsed.command.topic
                    ? formatCommandHelpText(parsed.command.topic, terminalWidth())
                    : formatHelpText());
            }
            return 0;
        }

        if (parsed.command.kind === "version") {
            const packageVersions = options.versionResolver?.() ?? resolveInstalledPackageVersions();
            const state = (options.runtimeStateResolver ?? resolveRuntimeVersionState)(homeDir, packageVersions);
            const result = buildVersionPayload(
                packageVersions,
                state,
            );
            if (parsed.globals.formatExplicit && parsed.globals.format === "json") {
                emitJson(writers, result);
            } else {
                writers.writeStdout(formatVersionText(result));
            }
            return 0;
        }

        if (parsed.command.kind === "doctor" || parsed.command.kind === "status") {
            const result = await (options.doctorRunner || ((doctorOptions: { env: NodeJS.ProcessEnv }) => runDoctor({ env: doctorOptions.env })))({
                env: effectiveEnv,
            });
            const wantsJson = parsed.command.json
                || (parsed.globals.formatExplicit && parsed.globals.format === "json");
            if (wantsJson) {
                emitJson(writers, result);
            } else if (parsed.command.kind === "status") {
                writers.writeStdout(formatStatusText(result, terminalWidth()));
            } else {
                emitDoctorText(writers, result, { verbose: parsed.command.verbose });
            }
            return result.status === "error" ? 1 : 0;
        }

        if (parsed.command.kind === "gc" || parsed.command.kind === "storage") {
            const result = await (options.gcRunner ?? runGcCommand)({
                homeDir,
                env: effectiveEnv,
                ...(parsed.command.kind === "storage" ? { dryRun: true } : {
                    dryRun: parsed.command.dryRun,
                    olderThanDays: parsed.command.olderThanDays,
                    worktreeDays: parsed.command.worktreeDays,
                    maxSizeGib: parsed.command.maxSizeGib,
                }),
                nowMs: options.nowMs?.(),
            });
            if (parsed.globals.formatExplicit && parsed.globals.format === "json") {
                emitJson(writers, result);
            } else {
                writers.writeStdout(formatGcText(result));
            }
            return 0;
        }

        if (parsed.command.kind === "upgrade") {
            const showProgress = !(parsed.globals.formatExplicit && parsed.globals.format === "json");
            if (showProgress) {
                writers.writeStderr("Checking latest Satori release...\n");
            }
            const target = await (options.upgradeTargetResolver || resolveSatoriUpgradeTarget)();
            const currentCliVersion = readPackageVersion();
            const cliComparison = compareStableVersions(currentCliVersion, target.cliVersion);
            if (cliComparison > 0) {
                throw new CliError(
                    "E_USAGE",
                    `Installed CLI ${currentCliVersion} is newer than npm latest ${target.cliVersion}; refusing to downgrade it.`,
                    2,
                );
            }
            if (cliComparison < 0) {
                if (effectiveEnv.SATORI_UPGRADE_DELEGATED_TARGET === target.cliVersion) {
                    throw new CliError(
                        "E_USAGE",
                        `Global CLI update reported success, but the delegated command still runs CLI ${currentCliVersion}; expected ${target.cliVersion}.`,
                        2,
                    );
                }
                const delegatedArgs = [
                    ...(parsed.globals.formatExplicit ? ["--format", parsed.globals.format] : []),
                    ...(parsed.globals.debug ? ["--debug"] : []),
                    "upgrade",
                ];
                if (showProgress) {
                    writers.writeStderr(`Updating CLI ${currentCliVersion} → ${target.cliVersion}...\n`);
                }
                return await (options.globalCliUpgradeRunner || installGlobalCliAndDelegate)({
                    target,
                    currentCliVersion,
                    invokedScriptPath: options.invokedScriptPath ?? process.argv[1],
                    delegatedArgs,
                    env: effectiveEnv,
                });
            }

            const runtimeResult = await (
                options.managedRuntimeUpgradeRunner
                || ((upgradeTarget, upgradeOptions) => executeManagedRuntimeUpgrade(upgradeTarget, upgradeOptions))
            )(target, {
                homeDir,
                env: effectiveEnv,
                preflightDependencies: options.installPreflightDependencies,
                preflightRunner: options.installPreflightRunner,
                onUpgradeProgress: showProgress
                    ? (phase: ManagedRuntimeUpgradePhase) => {
                        const messages: Record<ManagedRuntimeUpgradePhase, string> = {
                            installing: `Installing MCP ${target.mcpVersion} and Core ${target.coreVersion}...`,
                            verifying: "Verifying candidate runtime...",
                            activating: "Activating verified runtime...",
                        };
                        writers.writeStderr(`${messages[phase]}\n`);
                    }
                    : undefined,
                modelProgress: showProgress ? createModelProgressReporter(writers) : undefined,
                installRetryCommand: satoriCliCommand("upgrade"),
            });
            const delegatedFromCli = effectiveEnv.SATORI_UPGRADE_DELEGATED_TARGET === currentCliVersion
                ? effectiveEnv.SATORI_UPGRADE_FROM_CLI_VERSION
                : undefined;
            if (delegatedFromCli !== undefined) {
                parseStableVersion(delegatedFromCli, "Previous CLI version");
            }
            const result = combineUpgradeResult(
                runtimeResult,
                delegatedFromCli ?? currentCliVersion,
                currentCliVersion,
            );
            if (parsed.globals.formatExplicit && parsed.globals.format === "json") {
                emitJson(writers, result);
            } else {
                writers.writeStdout(formatUpgradeText(result));
            }
            return 0;
        }

        if (parsed.command.kind === "reranker") {
            const wantsJson = parsed.globals.formatExplicit && parsed.globals.format === "json";
            const stdoutIsTTY = options.stdoutIsTTY ?? Boolean(process.stdout.isTTY);
            const result = await executeManagedRerankerCommand(parsed.command, {
                homeDir,
                env: effectiveEnv,
                isInteractive: Boolean((options.stdin ?? process.stdin).isTTY && stdoutIsTTY),
                promptApiKey: options.promptVoyageApiKey ?? (() => promptHiddenApiKey(options.stdin ?? process.stdin)),
                writeMessage: writers.writeStderr,
                preflightDependencies: options.installPreflightDependencies,
                preflightRunner: options.installPreflightRunner,
                lateOnAuthorityLoader: options.installLateOnAuthorityLoader,
                potionModelPath: options.installPotionModelPath,
                cbmExtendedPath: options.installCbmExtendedPath,
                onUpgradeProgress: wantsJson
                    ? undefined
                    : (phase: ManagedRuntimeUpgradePhase) => {
                        const messages: Record<ManagedRuntimeUpgradePhase, string> = {
                            installing: "Preparing runtime for the new reranker setting...",
                            verifying: "Verifying candidate runtime...",
                            activating: "Activating verified runtime...",
                        };
                        writers.writeStderr(`${messages[phase]}\n`);
                    },
                modelProgress: wantsJson ? undefined : createModelProgressReporter(writers),
                installRetryCommand: satoriCliCommand(parsed.command.operation === "use"
                    ? `reranker use ${parsed.command.provider ?? "voyage"}`
                    : `reranker ${parsed.command.operation}`),
            });
            if (wantsJson) {
                emitJson(writers, result);
            } else {
                writers.writeStdout(formatRerankerText(result, stdoutIsTTY));
            }
            return 0;
        }

        if (parsed.command.kind === "policy") {
            const result = executeWorkspacePolicyCommand(parsed.command, {
                homeDir,
                env: effectiveEnv,
                cwd: options.cwd ?? process.cwd(),
            });
            if (parsed.globals.formatExplicit && parsed.globals.format === "json") {
                emitJson(writers, result);
            } else {
                writers.writeStdout(formatWorkspacePolicyText(result));
            }
            return 0;
        }

        if (parsed.command.kind === "terminate") {
            const result = await (options.terminateRunner ?? terminateSatoriServers)({
                homeDir,
                env: effectiveEnv,
            });
            if (parsed.globals.formatExplicit && parsed.globals.format === "json") {
                emitJson(writers, result);
            } else {
                writers.writeStdout(formatTerminateText(result));
            }
            return result.status === "partial" ? 1 : 0;
        }

        if (parsed.command.kind === "install" || parsed.command.kind === "uninstall") {
            const wantsJson = parsed.globals.formatExplicit && parsed.globals.format === "json";
            const targetWorkingDir = options.cwd ?? process.cwd();
            const gitRepoRoot = parsed.command.kind === "install"
                ? findGitRepositoryRoot(targetWorkingDir)
                : null;
            let packageSpecifier: string | undefined;
            if (parsed.command.kind === "install" && !parsed.command.dryRun) {
                if (parsed.command.index === true && !gitRepoRoot) {
                    throw new CliError(
                        "E_USAGE",
                        `Cannot run --index: '${sanitizeTerminalText(targetWorkingDir)}' is not inside a Git repository.`,
                        2,
                    );
                }
                assertAutoClientTargets(parsed.command.client, homeDir, effectiveEnv);
                packageSpecifier = await (options.installabilityVerifier || verifyManagedPackageInstallability)();
            }
            const result = await executeInstallCommand(parsed.command, {
                ...(parsed.command.kind === "install"
                    ? { managedInstructions: parsed.command.instructions ? AGENT_INSTRUCTIONS : false } : {}),
                homeDir,
                repoDir: gitRepoRoot ?? targetWorkingDir,
                packageSpecifier,
                runtimeCommand: options.installRuntimeCommand,
                env: effectiveEnv,
                preflightDependencies: options.installPreflightDependencies,
                preflightRunner: options.installPreflightRunner,
                lateOnAuthorityLoader: options.installLateOnAuthorityLoader,
                potionModelPath: options.installPotionModelPath,
                cbmExtendedPath: options.installCbmExtendedPath,
                onInstallWarning: (message) => writers.writeStderr(`Warning: ${message}\n`),
                onInstallProgress: wantsJson ? undefined : (phase) => {
                    writers.writeStderr(phase === "runtime"
                        ? "Installing the Satori runtime (about 1-3 minutes on first install on slower hosts)...\n"
                        : "Configuring your coding agents...\n");
                },
                onRuntimeStep: wantsJson ? undefined : (step: ManagedRuntimeStep) => {
                    const messages: Record<ManagedRuntimeStep, string> = {
                        "npm-install": "Installing runtime packages with npm...\n",
                        prune: "Pruning unused runtime files...\n",
                    };
                    writers.writeStderr(messages[step]);
                },
                modelProgress: wantsJson ? undefined : createModelProgressReporter(writers),
                installRetryCommand: parsed.command.kind === "install" && parsed.command.runtime === "offline"
                    ? satoriCliCommand([
                        "install --runtime offline --reranker lateon",
                        `--client ${parsed.command.client}`,
                        ...(!parsed.command.navigationHints ? ["--no-hooks"] : []),
                        ...(!parsed.command.instructions ? ["--no-instructions"] : []),
                        ...(parsed.command.profile ? [`--profile ${parsed.command.profile}`] : []),
                    ].join(" "))
                    : undefined,
            });
            if (parsed.command.kind === "install" && !parsed.command.dryRun) {
                if (!wantsJson) writers.writeStderr("Verifying Satori launcher and client configuration...\n");
                const postflight = await (options.installPostflightRunner || runInstallPostflight)({
                    installResult: result,
                    homeDir,
                    env: effectiveEnv,
                    startupTimeoutMs,
                    callTimeoutMs,
                    writeStderr: parsed.globals.debug ? writers.writeStderr : () => {},
                    connectSession: options.connectSession,
                });
                if (postflight.status === "error") {
                    if (wantsJson) emitJson(writers, { ...result, postflight });
                    else emitInstallText(writers, result, postflight);
                    return 1;
                }
                const runInstallIndex = async (
                    repoRoot: string,
                    indexFormat: "text" | "silent",
                ): Promise<number> => {
                    const indexServer = options.serverCommand
                        ? { command: options.serverCommand, args: options.serverArgs ?? [] }
                        : resolveDefaultServerInvocation(homeDir);
                    const indexSession = await (options.connectSession || connectCliMcpSession)({
                        command: indexServer.command,
                        args: options.serverArgs ?? indexServer.args,
                        env: {
                            ...effectiveEnv,
                            ...options.serverEnv,
                            SATORI_RUN_MODE: "cli",
                        },
                        cwd: repoRoot,
                        startupTimeoutMs,
                        callTimeoutMs,
                        writeStderr: parsed.globals.debug ? writers.writeStderr : () => {},
                    });
                    try {
                        const indexArgs: Record<string, unknown> = {
                            action: "create",
                            path: repoRoot,
                            ...(parsed.command.kind === "install" && parsed.command.profile
                                ? { profile: parsed.command.profile }
                                : {}),
                        };
                        return await invokeTool(
                            "manage_index",
                            indexArgs,
                            indexSession,
                            DEFAULT_MANAGE_INDEX_POLL_INTERVAL_MS,
                            writers,
                            indexFormat,
                            diagnostics,
                        );
                    } finally {
                        await indexSession.close();
                    }
                };
                if (wantsJson) {
                    if (parsed.command.index === true && gitRepoRoot) {
                        try {
                            const indexExitCode = await runInstallIndex(gitRepoRoot, "silent");
                            emitJson(writers, {
                                ...result,
                                postflight,
                                indexStatus: indexExitCode === 0 ? "ok" : "error",
                                indexedRepository: indexExitCode === 0 ? gitRepoRoot : null,
                            });
                            return indexExitCode;
                        } catch (indexError) {
                            const cliIndexError = asCliError(indexError);
                            emitJson(writers, {
                                ...result,
                                postflight,
                                indexStatus: "error",
                                indexedRepository: null,
                                indexError: cliIndexError.message,
                            });
                            emitError(writers, cliIndexError.token, cliIndexError.message);
                            return cliIndexError.exitCode;
                        }
                    }
                    emitJson(writers, { ...result, postflight });
                    return 0;
                }
                const safeGitRepoRoot = gitRepoRoot ? sanitizeTerminalText(gitRepoRoot) : null;
                if (parsed.command.index === true && gitRepoRoot) {
                    emitInstallText(writers, result, postflight, { omitManualIndexHint: true });
                    writers.writeStderr(`Indexing ${safeGitRepoRoot}...\n`);
                    return await runInstallIndex(gitRepoRoot, "text");
                }
                emitInstallText(writers, result, postflight);
                return 0;
            }
            if (wantsJson) emitJson(writers, result);
            else emitInstallText(writers, result);
            return 0;
        }

        const indexPath = parsed.command.kind === "index" && parsed.command.action !== "list"
            ? path.resolve(options.cwd ?? process.cwd(), parsed.command.path ?? ".")
            : undefined;
        if (indexPath && parsed.command.kind === "index" && parsed.command.action !== "status"
            && !fs.statSync(indexPath, { throwIfNoEntry: false })?.isDirectory()) {
            throw new CliError("E_USAGE", `Index target must be an existing directory: ${sanitizeTerminalText(indexPath)}`, 2);
        }
        const defaultServer = options.serverCommand
            ? { command: options.serverCommand, args: options.serverArgs ?? [] }
            : resolveDefaultServerInvocation(homeDir);
        const sessionRootsEnv = resolveCliSessionRootsEnv(
            parsed.command,
            { ...effectiveEnv, ...options.serverEnv },
            homeDir,
            options.cwd,
            indexPath,
        );
        const session = await (options.connectSession || connectCliMcpSession)({
            command: defaultServer.command,
            args: options.serverArgs ?? defaultServer.args,
            env: {
                ...effectiveEnv,
                ...sessionRootsEnv,
                ...options.serverEnv,
                SATORI_RUN_MODE: "cli",
                // The explicit index command owns any mutation in this session.
                ...(parsed.command.kind === "index" ? { SATORI_AUTO_INDEX_WORKSPACE: "false" } : {}),
                ...(parsed.command.kind === "index" && parsed.command.action === "list"
                    ? { SATORI_TOOL_PROFILE: "full" }
                    : {}),
            },
            cwd: options.cwd,
            startupTimeoutMs,
            callTimeoutMs,
            writeStderr: writers.writeStderr,
        });

        try {
            if (parsed.command.kind === "index") {
                const format = parsed.globals.formatExplicit ? parsed.globals.format : "text";
                const action = parsed.command.action;
                const toolName = action === "list" ? "list_codebases" : "manage_index";
                const args = action === "list" ? {} : { action, path: indexPath };
                return await invokeTool(toolName, args, session, DEFAULT_MANAGE_INDEX_POLL_INTERVAL_MS, writers, format, diagnostics);
            }

            if (parsed.command.kind === "tools-list") {
                const result = await session.listTools();
                if (parsed.globals.format === "text") {
                    writers.writeStdout(formatToolsListText(result, terminalWidth()));
                } else {
                    emitJson(writers, result);
                }
                return 0;
            }

            if (parsed.command.kind === "tool-call") {
                const args = await resolveRawArguments(parsed.command.rawArgsMode, {
                    stdin: options.stdin,
                    stdinTimeoutMs: callTimeoutMs,
                });
                return await invokeTool(parsed.command.toolName, args, session, DEFAULT_MANAGE_INDEX_POLL_INTERVAL_MS, writers, parsed.globals.format, diagnostics);
            }

            const listToolsResult = await session.listTools();
            const schema = resolveToolSchema(listToolsResult, parsed.command.toolName);
            const args = parsed.command.rawArgsMode.kind !== "none"
                ? await resolveRawArguments(parsed.command.rawArgsMode, {
                    stdin: options.stdin,
                    stdinTimeoutMs: callTimeoutMs,
                })
                : parseWrapperArgumentsFromSchema(parsed.command.toolName, schema, parsed.command.wrapperArgs);
            return await invokeTool(parsed.command.toolName, args, session, DEFAULT_MANAGE_INDEX_POLL_INTERVAL_MS, writers, parsed.globals.format, diagnostics);
        } finally {
            await session.close();
        }
    } catch (error) {
        const cliError = asCliError(error);
        const currentCliVersion = readPackageVersion();
        const delegationStartError = error instanceof CliUpgradeDelegationStartError
            ? error
            : null;
        const delegatedRuntimeUpgrade = parsedCommandKind === "upgrade"
            && effectiveEnv.SATORI_UPGRADE_DELEGATED_TARGET === currentCliVersion
            && typeof effectiveEnv.SATORI_UPGRADE_FROM_CLI_VERSION === "string";
        const cliUpgradeCompleted = delegationStartError !== null || delegatedRuntimeUpgrade;
        const reportedMessage = delegatedRuntimeUpgrade
            ? `CLI ${currentCliVersion} is installed, but the managed MCP/Core runtime was not changed. `
                + `The managed launcher remains unchanged. ${cliError.message}`
            : cliError.message;
        if (
            parsedFormat === "json"
            && (parsedCommandKind === "tool-call" || parsedCommandKind === "wrapper"
                || (parsedCommandKind === "index" && parsedFormatExplicit))
        ) {
            emitJson(writers, {
                isError: true,
                content: [{
                    type: "text",
                    text: `${cliError.token} ${cliError.message}`
                }],
                _meta: {
                    cliErrorToken: cliError.token,
                    exitCode: cliError.exitCode
                }
            });
        }
        if (
            parsedCommandKind === "upgrade"
            && parsedFormatExplicit
            && parsedFormat === "json"
        ) {
            emitJson(writers, {
                action: "upgrade",
                status: "error",
                cliUpgrade: cliUpgradeCompleted ? "completed" : "unchanged",
                runtimeUpgrade: "failed",
                launcherChanged: false,
                fromCliVersion: delegationStartError?.fromCliVersion
                    ?? (delegatedRuntimeUpgrade
                        ? effectiveEnv.SATORI_UPGRADE_FROM_CLI_VERSION
                        : currentCliVersion),
                toCliVersion: delegationStartError?.toCliVersion ?? currentCliVersion,
                error: {
                    token: cliError.token,
                    message: cliError.message,
                },
            });
        }
        if (
            parsedCommandKind === "terminate"
            && parsedFormatExplicit
            && parsedFormat === "json"
        ) {
            emitJson(writers, {
                action: "terminate",
                status: "error",
                error: {
                    token: cliError.token,
                    message: cliError.message,
                },
            });
        }
        emitError(writers, cliError.token, reportedMessage);
        return cliError.exitCode;
    }
}

async function main(): Promise<void> {
    const exitCode = await runCli(process.argv.slice(2));
    process.exit(exitCode);
}

function isExecutedDirectly(): boolean {
    return isExecutedDirectlyForPaths(import.meta.url, process.argv[1]);
}

export function isExecutedDirectlyForPaths(moduleUrl: string, entryPath: string | undefined): boolean {
    if (!entryPath) {
        return false;
    }
    try {
        const modulePath = fs.realpathSync(fileURLToPath(moduleUrl));
        const invokedPath = fs.realpathSync(path.resolve(entryPath));
        return modulePath === invokedPath;
    } catch {
        try {
            const modulePath = path.resolve(fileURLToPath(moduleUrl));
            const invokedPath = path.resolve(entryPath);
            return modulePath === invokedPath;
        } catch {
            return false;
        }
    }
}

if (isExecutedDirectly()) {
    void main();
}
