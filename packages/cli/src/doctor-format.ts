import { SATORI_CLI_NPX_COMMAND, type DoctorCheck, type DoctorResult } from "./doctor.js";
import { wrapLine, type CliWriters } from "./format.js";
import { sanitizeTerminalText } from "./terminal-sanitize.js";
import { LATEON_PROFILE_ID } from "./local-runtime-contract.js";
import { PREVIOUS_MANAGED_LATEON_PROFILE_ID } from "./runtime-selection.js";

export interface DoctorTextOptions {
    verbose: boolean;
    width?: number;
}

function countLabel(count: number, singular: string, plural = `${singular}s`): string {
    return `${count} ${count === 1 ? singular : plural}`;
}

function packageLabel(packageName: string): string {
    if (packageName.endsWith("/cli")) return "CLI";
    if (packageName.endsWith("/mcp")) return "MCP";
    if (packageName.endsWith("/core")) return "Core";
    return packageName;
}

function packageSourceLabel(packageName: string): string {
    return packageName.endsWith("/cli") ? "CLI package source" : "CLI release metadata";
}

function checkValue(result: DoctorResult, name: string): string | null {
    const message = result.checks.find((check) => check.name === name)?.message;
    if (!message) return null;
    const separator = message.indexOf(":");
    return (separator === -1 ? message : message.slice(separator + 1)).trim().replace(/\.$/, "");
}

function runtimeClientName(client: NonNullable<DoctorResult["runtimeConfigurations"]>[number]["client"]): string {
    switch (client) {
        case "codex": return "Codex";
        case "claude": return "Claude Code";
        case "opencode": return "OpenCode";
        case "agy": return "Antigravity";
        case "cursor": return "Cursor";
        case "vscode": return "VS Code";
        case "windsurf": return "Windsurf";
        case "pi": return "Pi";
    }
}

function terminalSafeCell(value: string): string {
    return sanitizeTerminalText(value) || "—";
}

/** Table form of a model identity: drop the registry owner and pinned revision (`org/name@rev` -> `name`). */
function shortModelName(model: string | null): string | null {
    if (model === null) return null;
    const withoutRevision = model.split("@")[0];
    return withoutRevision.slice(withoutRevision.lastIndexOf("/") + 1) || model;
}

function runtimeConfigurationLines(result: DoctorResult, verbose: boolean, terminalWidth: number): string[] | null {
    const modelLabel = (model: string | null) => (verbose ? model : shortModelName(model));
    if (!result.runtimeConfigurations || result.runtimeConfigurations.length === 0) {
        return null;
    }
    const headers = ["Client", "Status", "Profile", "Embedding", "Dim", "Reranker", "Storage", "Source"];
    const rows = result.runtimeConfigurations.map((configuration) => [
        runtimeClientName(configuration.client),
        configuration.status === "configured"
            ? "Configured"
            : configuration.status === "needs_repair"
                ? "Needs repair"
                : "Not configured",
        configuration.profile ?? "—",
        configuration.embeddingProvider
            ? `${configuration.embeddingProvider} / ${modelLabel(configuration.embeddingModel) ?? "—"}`
            : modelLabel(configuration.embeddingModel) ?? "—",
        configuration.embeddingDimension ?? "—",
        configuration.rerankerProvider === "lateon"
            ? configuration.rerankerProfile === LATEON_PROFILE_ID
                ? "LateOn · Code-edge D24"
                : configuration.rerankerProfile === PREVIOUS_MANAGED_LATEON_PROFILE_ID
                    ? "LateOn · Code-edge D128"
                    : "LateOn · profile unknown"
            : configuration.rerankerProvider === "voyage"
                ? `Voyage / ${modelLabel(configuration.rerankerModel ?? null) ?? "—"}`
                : configuration.rerankerProvider ?? "—",
        configuration.vectorStore ?? "—",
        configuration.source === "managed_launcher"
            ? "Managed launcher"
            : configuration.source === "client_configuration"
                ? "Client config"
                : configuration.source === "unknown"
                    ? "Unknown"
                    : "—",
    ].map(terminalSafeCell));
    const widths = headers.map((header, index) => Math.max(
        header.length,
        ...rows.map((row) => row[index].length),
    ));
    const renderRow = (row: readonly string[]): string => row
        .map((value, index) => value.padEnd(widths[index]))
        .join(" | ")
        .trimEnd();
    const lines = ["", "Applied runtime configuration:"];
    if (renderRow(headers).length <= terminalWidth) {
        lines.push(renderRow(headers), widths.map((width) => "-".repeat(width)).join("-+-"), ...rows.map(renderRow));
    } else {
        for (const [index, row] of rows.entries()) {
            if (!verbose && result.runtimeConfigurations[index].status === "not_configured") continue;
            lines.push(`  ${row[0]}: ${row[1]}`);
            for (let column = 2; column < headers.length; column++) {
                if (row[column] !== "—") lines.push(`    ${headers[column]}: ${row[column]}`);
            }
        }
        if (lines.length === 2) lines.push("  No supported clients configured.");
    }
    const toolRows = result.runtimeConfigurations.filter((configuration) => configuration.toolSettings);
    if (result.ambientToolSettings || toolRows.length) {
        const describe = (settings: NonNullable<DoctorResult["ambientToolSettings"]>) =>
            `CodeMode ${settings.codeMode}; tools ${settings.profile}; downstream ${settings.downstream}`;
        lines.push("", "Tool settings (client estimates use this doctor's inherited environment):");
        if (result.ambientToolSettings) lines.push(`  Terminal: ${describe(result.ambientToolSettings)}`);
        for (const row of toolRows) lines.push(`  ${runtimeClientName(row.client)}: ${describe(row.toolSettings!)}`);
    }
    if (result.runtimeConfigurations.some((configuration) => configuration.rerankerProvider === "voyage")) {
        lines.push("", "Online: search queries and code excerpts are sent to Voyage.");
    }
    return lines;
}

function selectedRuntimeLines(result: DoctorResult, verbose: boolean, terminalWidth: number): string[] {
    const configuration = runtimeConfigurationLines(result, verbose, terminalWidth);
    if (configuration) {
        return configuration;
    }
    const clientRuntimes = result.checks
        .filter((check) => check.name.startsWith("client_runtime_"))
        .map((check) => check.message);
    if (clientRuntimes.length > 0) {
        return ["Configured runtimes:", ...clientRuntimes.map((message) => `  ${message}`)];
    }
    const profile = checkValue(result, "runtime_profile");
    const provider = checkValue(result, "embedding_provider");
    const model = checkValue(result, "embedding_model");
    const vectorStore = checkValue(result, "vector_store_provider");
    const values = [
        profile,
        provider && model ? `${provider} / ${model}` : provider || model,
        vectorStore,
    ].filter((value): value is string => Boolean(value));
    return values.length > 0 ? [`Selected runtime: ${values.join(" · ")}`] : [];
}

function clientName(checkName: string): string | null {
    const prefix = "managed_client_configuration_";
    if (!checkName.startsWith(prefix)) return null;
    const client = checkName.slice(prefix.length);
    if (client === "codex") return "Codex";
    if (client === "opencode") return "OpenCode";
    if (client === "claude") return "Claude Code";
    if (client === "agy") return "Antigravity";
    if (client === "cursor") return "Cursor";
    if (client === "vscode") return "VS Code";
    if (client === "windsurf") return "Windsurf";
    if (client === "pi") return "Pi";
    return client;
}

function expandedHumanChecks(checks: DoctorCheck[]): DoctorCheck[] {
    return checks.flatMap((check) => {
        if (check.name !== "managed_client_configuration" || check.status !== "error") {
            return [check];
        }
        const matches = [...check.message.matchAll(/(?:^|(?<=\. ))(codex|opencode|claude|agy|cursor|vscode|windsurf|pi|vs code) config\b/gi)];
        if (matches.length === 0) return [check];
        return matches.map((match, index) => ({
            name: `managed_client_configuration_${match[1].toLowerCase().replace("vs code", "vscode")}`,
            status: check.status,
            message: check.message.slice(match.index, matches[index + 1]?.index).trimEnd(),
        }));
    });
}

function checkTitle(check: DoctorCheck): string {
    const client = clientName(check.name);
    if (client) return `${client} configuration`;
    const titles: Record<string, string> = {
        embedding_provider_env: "Embedding credentials",
        native_vector_load: "Native vector runtime",
        vector_path: "Vector storage",
        managed_client_configuration: "MCP client configuration",
        managed_launcher: "Managed runtime",
        mutation_leases: "Indexing operation",
        node_version: "Node.js version",
        npm_package_access: "npm package access",
        runtime_owners: "Runtime ownership",
        runtime_profile: "Runtime profile",
        vector_store_provider: "Vector storage",
    };
    if (titles[check.name]) return titles[check.name];
    if (check.name.startsWith("package_version_")) return "Package identity";
    return check.name.replace(/_/g, " ").replace(/^./, (character) => character.toUpperCase());
}

function redactSensitiveDetails(message: string): string {
    return message
        .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<hidden>")
        .replace(/\b(pid|generation|operation)=\S+/gi, "$1=<hidden>")
        .replace(/'\/[^']*'/g, "'<hidden>'")
        .replace(/(^|[\s("'=])\/[^\s,;)]*/g, "$1<hidden>")
        .replace(/\b[A-Za-z]:\\[^\s,;)]*/g, "<hidden>");
}

function issueMessage(check: DoctorCheck, verbose: boolean): string {
    if (verbose) return check.message;
    const client = clientName(check.name);
    if (client && / config does not point exactly to /i.test(check.message)) {
        return `${client} is not using the managed Satori launcher.`;
    }
    if (client && / config uses a custom Satori entry in /i.test(check.message)) {
        return `${client} uses a custom Satori entry.`;
    }
    if (check.name === "mutation_leases" && /abandoned/i.test(check.message)) {
        return "An abandoned indexing operation was found.";
    }
    if (check.name === "native_vector_load") {
        return "The managed runtime could not load the native vector store.";
    }
    if (check.name === "npm_package_access") {
        return "The configured Satori MCP package could not be verified on npm.";
    }
    if (check.name === "runtime_owners") {
        return "The active Satori runtime ownership state needs attention.";
    }
    if (check.name.startsWith("package_version_")) {
        return "A Satori package version could not be resolved.";
    }
    return redactSensitiveDetails(check.message);
}

function renderIssues(lines: string[], heading: string, checks: DoctorCheck[], verbose: boolean): void {
    if (checks.length === 0) return;
    lines.push("", heading, "");
    checks.forEach((check, index) => {
        lines.push(`${index + 1}. ${checkTitle(check)}`);
        lines.push(`   ${issueMessage(check, verbose)}`);
        if (verbose) lines.push(`   Check: ${check.name}`);
        lines.push("");
    });
    if (lines[lines.length - 1] === "") lines.pop();
}

function visibleNextSteps(result: DoctorResult, checks: DoctorCheck[], verbose: boolean): string[] {
    const legacyRepairStep = `Rerun ${SATORI_CLI_NPX_COMMAND} install for each stale configured MCP client, then restart it.`;
    const staleClients = checks
        .filter((check) => check.status === "error")
        .map((check) => ({ id: check.name.replace("managed_client_configuration_", ""), name: clientName(check.name) }))
        .filter((client): client is { id: string; name: string } => Boolean(client.name));
    const specificRestartExists = staleClients.length > 0
        || result.nextSteps.some((step) => /restart (Codex|OpenCode|Claude Code|Antigravity|Cursor|VS Code|Windsurf|Pi|affected MCP clients)/i.test(step));
    const steps = result.nextSteps.filter((step) => !(
        (specificRestartExists && step === "Restart your MCP client after changing Satori environment variables.")
        || (staleClients.length > 0 && step === legacyRepairStep)
    ));
    const rendered = steps.map((step) => {
        if (verbose) return step;
        if (step.startsWith("Retry the intended manage_index action;")) {
            return `Inspect the abandoned operation with \`${SATORI_CLI_NPX_COMMAND} doctor --verbose\` before retrying indexing.`;
        }
        return redactSensitiveDetails(step);
    });
    if (result.nextSteps.includes(legacyRepairStep)) {
        for (const client of staleClients) {
            if (!rendered.some((step) => step.includes(`--client ${client.id}`))) {
                rendered.push(`${client.name}: If the entry points to this home's managed launcher, run ${SATORI_CLI_NPX_COMMAND} install --client ${client.id}, then restart ${client.name}. For a custom entry, check its command or URL in the client config.`);
            }
        }
    }
    return [...new Set(rendered)];
}

export function formatStatusText(result: DoctorResult, width: number): string {
    const state = { ok: "Healthy", warning: "Needs attention", error: "Problems found" }[result.status];
    const lines = [`Satori status: ${state}`, ""];
    const cli = result.packageVersions.find((pkg) => pkg.name === "@satori-code/cli")?.version;
    const runtime = result.managedRuntime;
    const addRow = (label: string, value: string) => {
        lines.push(label.padEnd(17) + sanitizeTerminalText(value));
    };
    if (cli) addRow("CLI", cli);
    if (runtime) {
        const versions = [runtime.mcpVersion && `MCP ${runtime.mcpVersion}`, runtime.coreVersion && `Core ${runtime.coreVersion}`];
        addRow("Managed runtime", [runtime.status, ...versions].filter(Boolean).join(" · "));
    }
    for (const row of result.runtimeConfigurations ?? []) {
        if (row.status === "not_configured") continue;
        const reranker = row.rerankerProvider === "lateon" ? "LateOn"
            : row.rerankerProvider === "voyage" ? "Voyage (online)" : row.rerankerProvider === "none" ? "Reranking off" : null;
        const selection = [shortModelName(row.embeddingModel) ?? row.embeddingProvider, reranker, row.vectorStore];
        addRow(runtimeClientName(row.client), row.status === "needs_repair" ? "Needs repair" : selection.filter(Boolean).join(" · ") || "Configured");
    }
    const checks = expandedHumanChecks(result.checks);
    for (const check of checks) {
        if (check.status === "ok") continue;
        const label = check.status === "warning" ? "Warning" : "Problem";
        lines.push(sanitizeTerminalText(`${label}: ${check.name.replaceAll("_", " ")}`));
    }
    const steps = visibleNextSteps(result, checks, false);
    if (steps.length) lines.push("", ...steps.map((step) => sanitizeTerminalText(step)));
    if (result.status !== "ok") lines.push("Run `satori doctor` for details.");
    return lines.flatMap((line) => wrapLine(line, width)).join("\n") + "\n";
}

export function formatDoctorText(result: DoctorResult, options: DoctorTextOptions): string {
    const terminalWidth = options.width ?? process.stdout.columns;
    const humanChecks = expandedHumanChecks(result.checks);
    const errors = humanChecks.filter((check) => check.status === "error");
    const warnings = humanChecks.filter((check) => check.status === "warning");
    const passed = result.checks.filter((check) => (
        check.status === "ok" && !check.name.startsWith("client_runtime_")
    ));
    const lines = [
        "Satori Doctor",
        "",
        `${countLabel(errors.length, "problem")} · ${countLabel(warnings.length, "warning")} · ${countLabel(passed.length, "check")} passed`,
    ];

    const findings: string[] = [];
    renderIssues(findings, "Problems", errors, options.verbose);
    renderIssues(findings, "Warnings", warnings, options.verbose);

    const nextSteps = visibleNextSteps(result, humanChecks, options.verbose);
    if (nextSteps.length > 0) {
        findings.push("", "Next steps", "");
        nextSteps.forEach((step, index) => findings.push(`${index + 1}. ${step}`));
    }
    if (terminalWidth !== undefined) lines.push(...findings);

    if (result.managedRuntime?.status === "active" && result.managedRuntime.mcpVersion) {
        const cliVersion = result.packageVersions
            .find((pkg) => pkg.name.endsWith("/cli"))?.version;
        lines.push(
            "",
            `Doctor runtime: CLI ${cliVersion ?? "unknown"} · MCP ${result.managedRuntime.mcpVersion}${result.managedRuntime.coreVersion ? ` · Core ${result.managedRuntime.coreVersion}` : ""}`,
        );
    } else if (result.packageVersions.length > 0) {
        lines.push(
            "",
            `Doctor bundle: ${result.packageVersions.map((pkg) => `${packageLabel(pkg.name)} ${pkg.version ?? "unknown"}`).join(" · ")}`,
        );
    }
    lines.push(...selectedRuntimeLines(result, options.verbose, terminalWidth ?? Infinity));
    if (terminalWidth === undefined) lines.push(...findings);

    if (options.verbose) {
        lines.push("", "Checks", "");
        for (const check of result.checks) {
            const marker = check.status === "ok" ? "✓" : check.status === "warning" ? "!" : "✗";
            lines.push(`${marker} ${check.name}: ${check.message}`);
        }
        lines.push("", "Package sources", "");
        for (const pkg of result.packageVersions) {
            lines.push(`- ${pkg.name}@${pkg.version ?? "unknown"} (${packageSourceLabel(pkg.name)}): ${pkg.source}`);
        }
        lines.push(
            "",
            "Local diagnostics (retained history)",
            "",
            "These counters summarize retained local tool events. warningCodes and fallbackUses are historical counters and do not contribute to the current Doctor problem/warning totals.",
            "",
            JSON.stringify(result.localDiagnostics, null, 2),
        );
    } else {
        lines.push("", `Run \`${SATORI_CLI_NPX_COMMAND} doctor --verbose\` for paths and complete diagnostics.`);
    }
    lines.push("No automatic repair was performed.");

    const rendered = options.verbose || terminalWidth === undefined
        ? lines
        : lines.flatMap((line) => line.split("\n").flatMap((part) => wrapLine(part, terminalWidth)));
    return `${rendered.join("\n")}\n`;
}

export function emitDoctorText(writers: CliWriters, result: DoctorResult, options: DoctorTextOptions): void {
    writers.writeStdout(formatDoctorText(result, options));
}
