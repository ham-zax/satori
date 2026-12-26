import path from "node:path";
import { sanitizeTerminalText } from "./terminal-sanitize.js";
import type { CliWriters } from "./format.js";
import type { InstallCommandResult, PlannedChange } from "./install.js";
import type { InstallPostflightCheck, InstallPostflightResult } from "./install-postflight.js";
import { satoriCliCommand } from "./cli-command.js";

const CLIENT_LABELS = {
    codex: "Codex",
    claude: "Claude Code",
    opencode: "OpenCode",
    agy: "Antigravity",
    cursor: "Cursor",
    vscode: "VS Code",
    windsurf: "Windsurf",
    pi: "Pi",
} as const;

const INSTRUCTION_SKIP_REASONS = {
    "unsafe-path": "Satori could not safely edit the path",
    "repository-path": "the path is inside a repository",
    "conflicting-instructions": "the Satori section could not be verified",
    "alternate-instructions": "another instruction file takes precedence",
    "shared-client-home": "multiple clients share this directory",
} as const;

const HOOK_SKIP_REASONS = {
    "unsafe-path": "Satori could not safely edit the path",
    "repository-path": "the path is inside a repository",
    "conflicting-hook": "the existing hook could not be verified",
    "invalid-config": "the configuration could not be parsed",
} as const;

const HOOK_LABELS = {
    agy: "Antigravity hooks",
    codex: "Codex hooks",
    claude: "Claude Code hooks",
    opencode: "OpenCode plugin",
    pi: "Pi extension",
} as const;

const CHECK_LABELS: Record<InstallPostflightCheck["name"], string> = {
    launcher: "Managed launcher",
    client_configuration: "Client configuration",
    provider_configuration: "Runtime configuration",
    mcp_initialize: "MCP startup",
    tool_list: "Tool registration",
    runtime_owner: "Runtime ownership",
    termination: "Clean shutdown",
};

function titleCase(value: string): string {
    return value.length === 0 ? value : `${value[0].toUpperCase()}${value.slice(1)}`;
}

function packageVersion(specifier: string | undefined): string | null {
    if (!specifier) return null;
    const separator = specifier.lastIndexOf("@");
    return separator > 0 ? specifier.slice(separator + 1) || null : null;
}

function runtimeSummary(result: InstallCommandResult): string | null {
    if (result.action !== "install") return null;
    const environment = result.runtimeEnvironment ?? {};
    const profile = environment.SATORI_RUNTIME_PROFILE ?? result.runtime;
    const provider = environment.EMBEDDING_PROVIDER;
    const vectorStore = environment.VECTOR_STORE_PROVIDER;
    const values = [profile ? titleCase(profile) : null, provider, vectorStore]
        .filter((value): value is string => Boolean(value));
    return values.length > 0 ? values.join(" · ") : null;
}

function rerankerSummary(result: InstallCommandResult): string | null {
    if (result.action !== "install") return null;
    const environment = result.runtimeEnvironment ?? {};
    const provider = environment.SATORI_RERANKER_PROVIDER?.trim();
    if (!provider) return null;
    if (provider === "none") return "None";
    if (provider !== "lateon") return titleCase(provider);
    const modelPath = environment.SATORI_LATEON_MODEL_PATH?.trim();
    const modelName = modelPath ? path.basename(modelPath).split("@")[0] : null;
    return modelName ? `LateOn · ${modelName}` : "LateOn";
}

function clientLabels(result: InstallCommandResult): string[] {
    return result.results
        .filter((entry) => result.action === "install" || entry.configChanged)
        .map((entry) => CLIENT_LABELS[entry.client]);
}

function plannedChangeLabel(change: PlannedChange): string {
    const client = change.client ? CLIENT_LABELS[change.client] : "Client";
    switch (change.kind) {
        case "runtime": return "Managed runtime package";
        case "launcher": return "Managed launcher";
        case "profile": return "Repository profile";
        case "client-config": return `${client} configuration`;
        case "skill": return "Shared skill";
        case "skill-link": return `${client} skill link`;
        case "managed-instructions": return `${client} instructions`;
        case "session-hook": return HOOK_LABELS.claude;
        case "navigation-shim": return "Shared hook launcher";
        case "navigation-hook": return change.client && change.client in HOOK_LABELS
            ? HOOK_LABELS[change.client as keyof typeof HOOK_LABELS] : "Navigation hooks";
    }
}

function plannedChangeLines(result: InstallCommandResult, changes: readonly PlannedChange[]): string[] {
    if (changes.length === 0) return ["No files would change."];
    const removals = new Set([...(result.navigationHooks ?? []), ...(result.managedInstructions ?? [])]
        .filter(({ action }) => action === "remove")
        .map(({ path }) => path));
    const labels = changes.map((change) => {
        const label = plannedChangeLabel(change);
        return result.action === "install" && removals.has(change.path) ? `Remove ${label}` : label;
    });
    const width = Math.max(...labels.map((label) => label.length));
    return [
        result.action === "uninstall" ? "Would remove or modify:"
            : removals.size ? "Planned changes:" : "Would create or modify:",
        ...changes.map((change, index) => `  ${labels[index].padEnd(width)}  ${sanitizeTerminalText(change.path)}`),
    ];
}

function restartInstruction(result: InstallCommandResult): string | null {
    if (result.action !== "install" || result.dryRun) return null;
    const clients = clientLabels(result);
    if (clients.length === 0) return null;
    if (clients.length === 1) return `Restart ${clients[0]} to load Satori.`;
    return `Restart ${clients.slice(0, -1).join(", ")}, and ${clients.at(-1)} to load Satori.`;
}

function verificationLines(postflight: InstallPostflightResult): string[] {
    const problems = postflight.checks.filter((check) => check.status !== "ok");
    if (postflight.status === "ok") {
        const checkCount = postflight.checks.length;
        return [`Verification: passed (${checkCount} ${checkCount === 1 ? "check" : "checks"})`];
    }
    const status = postflight.status === "warning" ? "passed with warnings" : "failed";
    return [
        `Verification: ${status}`,
        ...problems.map((check) => `  ${check.status === "warning" ? "!" : "✗"} ${CHECK_LABELS[check.name]}`),
    ];
}

export interface InstallTextOptions {
    omitManualIndexHint?: boolean;
}

export function formatInstallText(
    result: InstallCommandResult,
    postflight?: InstallPostflightResult,
    options?: InstallTextOptions,
): string {
    const heading = result.dryRun
        ? `Satori ${result.action} preview`
        : result.action === "install"
            ? "Satori installed"
            : "Satori uninstalled";
    const lines = [heading];
    const runtime = runtimeSummary(result);
    if (runtime) lines.push("", `Runtime: ${runtime}`);
    const reranker = rerankerSummary(result);
    if (reranker) lines.push(`Reranker: ${reranker}`);
    const version = packageVersion(result.packageSpecifier);
    if (version) lines.push(`MCP package: ${version}`);
    const clients = clientLabels(result);
    if (clients.length > 0) lines.push(`${clients.length === 1 ? "Client" : "Clients"}: ${clients.join(", ")}`);

    for (const hook of result.navigationHooks ?? []) {
        const label = hook.client ? HOOK_LABELS[hook.client] : "Shared hook launcher";
        if (hook.action === "skipped") {
            lines.push(`${label} left untouched because ${HOOK_SKIP_REASONS[hook.reason]}.`,
                `  ${sanitizeTerminalText(hook.path)}`);
        } else if (!result.dryRun && hook.client && hook.action !== "unchanged") {
            const verb = { create: "installed", update: "updated", remove: "removed" }[hook.action];
            lines.push(`${label} ${verb}.`);
        }
    }

    for (const outcome of result.managedInstructions ?? []) {
        const label = `${CLIENT_LABELS[outcome.client]} instructions`;
        if (outcome.action === "skipped") {
            lines.push(`${label} left untouched because ${INSTRUCTION_SKIP_REASONS[outcome.reason]}.`,
                `  ${sanitizeTerminalText(outcome.path)}`);
        } else if (!result.dryRun && outcome.action !== "unchanged") {
            const verb = { create: "added", update: "updated", remove: "removed" }[outcome.action];
            lines.push(`${label} ${verb} in ${sanitizeTerminalText(outcome.path)}`);
        }
    }

    if (result.dryRun && result.plannedChanges) {
        lines.push("", ...plannedChangeLines(result, result.plannedChanges));
    }

    if (postflight) {
        lines.push("", ...verificationLines(postflight));
    }

    if (result.action === "uninstall" && result.purgedPaths) {
        const verb = result.dryRun ? "Would remove" : "Removed";
        lines.push("", result.purgedPaths.length > 0
            ? `${verb} all Satori data (runtime, models, and indexes): ${result.purgedPaths.join(", ")}`
            : "No Satori data directories were found.");
    } else if (result.action === "uninstall" && !result.dryRun) {
        lines.push(
            "",
            "Indexes, downloaded models, and the managed runtime were kept.",
            `Remove everything with \`${satoriCliCommand("uninstall --purge")}\`.`,
        );
    }
    const restart = restartInstruction(result);
    if (restart) lines.push("", restart);
    if (result.action === "install" && result.navigationHooks?.some((hook) =>
        hook.client === "codex" && (hook.action === "create" || hook.action === "update"))) {
        lines.push("After restarting Codex, open /hooks to review and trust the Satori hooks.");
    }
    if (restart && (!postflight || postflight.status === "ok") && !options?.omitManualIndexHint) {
        const profile = result.runtimeEnvironment?.SATORI_RUNTIME_PROFILE ?? result.runtime;
        if (profile === "offline") {
            lines.push("Git workspaces are indexed automatically in the background when your agent starts.");
        } else {
            lines.push("Your agent can index repositories in the background as needed.");
        }
    }
    if (postflight?.status !== undefined && postflight.status !== "ok") {
        lines.push(`Run \`${satoriCliCommand("doctor --verbose")}\` for diagnostic details.`);
    } else if (result.action === "install" && !result.dryRun) {
        lines.push(`Update later with \`${satoriCliCommand("upgrade")}\`.`);
    }
    return `${lines.join("\n")}\n`;
}

export function emitInstallText(
    writers: CliWriters,
    result: InstallCommandResult,
    postflight?: InstallPostflightResult,
    options?: InstallTextOptions,
): void {
    writers.writeStdout(formatInstallText(result, postflight, options));
}
