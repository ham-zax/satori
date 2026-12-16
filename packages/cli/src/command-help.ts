import { wrapLine } from "./format.js";
import {
    COMMAND_OPTION_SPECS,
    GLOBAL_OPTION_SPECS,
    type CommandOptionSpec,
    type HelpTopic,
} from "./args.js";

interface CommandHelp {
    usage: string[];
    summary: string;
    examples: string[];
    notes?: string[];
}

const COMMAND_HELP: Readonly<Record<HelpTopic, CommandHelp>> = {
    install: {
        usage: ["satori install [options]"],
        summary: "Install the Satori runtime and configure your coding agents.",
        notes: [
            "Navigation guidance is on by default for Codex, Claude Code, OpenCode and Pi.",
            "After restarting Codex, review new or changed hooks with /hooks.",
        ],
        examples: [
            "satori install",
            "satori install --client codex --dry-run",
            "satori install --no-hooks --no-instructions",
        ],
    },
    uninstall: {
        usage: ["satori uninstall [options]"],
        summary: "Remove Satori-managed client configuration.",
        examples: [
            "satori uninstall --dry-run",
            "satori uninstall --purge",
        ],
    },
    doctor: {
        usage: ["satori doctor [options]"],
        summary: "Check installation, runtime, and client configuration.",
        examples: [
            "satori doctor",
            "satori doctor --verbose",
        ],
    },
    status: {
        usage: ["satori status [--json]"],
        summary: "Summarize runtime health, configuration problems, and next steps.",
        examples: ["satori status", "satori status --json"],
        notes: ["Use satori doctor --verbose for the full diagnostics."],
    },
    storage: {
        usage: ["satori storage"],
        summary: "Show Satori disk usage and estimate reclaimable space without deleting anything.",
        examples: ["satori storage", "satori storage --format json"],
    },
    index: {
        usage: [
            "satori index [path]",
            "satori index list",
            "satori index status [path]",
            "satori index rebuild [path]",
        ],
        summary: "Create, inspect, or rebuild repository indexes.",
        notes: [
            "With no path, use the current directory. Relative paths resolve from that directory.",
            "Create and rebuild require an existing directory and follow workspace access policy.",
            "Use a path such as ./status for a directory named after an index subcommand.",
        ],
        examples: ["satori index", "satori index list", "satori index status ../repo", "satori index rebuild ./repo"],
    },
    gc: {
        usage: ["satori gc [options]"],
        summary: "Inspect Satori disk usage and reclaim orphaned, retired, or idle index storage.",
        examples: [
            "satori gc --dry-run",
            "satori gc",
            "satori gc --older-than 14 --max-size 2",
        ],
    },
    upgrade: {
        usage: ["satori upgrade"],
        summary: "Update the CLI and its compatible MCP/Core runtime.",
        examples: ["satori upgrade"],
    },
    terminate: {
        usage: ["satori terminate"],
        summary: "Stop all running Satori MCP servers.",
        examples: ["satori terminate"],
    },
    reranker: {
        usage: [
            "satori reranker",
            "satori reranker use <provider> [--model <name>] [--no-verify]",
            "satori reranker enable",
            "satori reranker disable [--purge]",
            "satori reranker status",
        ],
        summary: "Select and inspect the reranker for the installed runtime.",
        notes: [
            "Voyage is a paid API. A missing VOYAGEAI_API_KEY is prompted in a terminal with hidden input",
            "and saved privately to ~/.satori/.env; Enter cancels without switching.",
            "Existing keys in the environment or ~/.satori/.env skip the prompt.",
            "Without a terminal, set VOYAGEAI_API_KEY in either location before switching.",
        ],
        examples: [
            "satori reranker status",
            "satori reranker use voyage --model rerank-3",
            "satori reranker use voyage --no-verify",
            "satori reranker disable",
            "satori reranker disable --purge",
            "satori reranker enable",
        ],
    },
    policy: {
        usage: [
            "satori policy",
            "satori policy status",
            "satori policy mode <automatic|approved_only>",
            "satori policy approve <path...>",
            "satori policy revoke <path...>",
        ],
        summary: "Inspect or restrict which repositories implicit local Satori sessions may access.",
        notes: [
            "Applies live to implicit local sessions (where SATORI_SESSION_ROOTS_JSON is unset).",
            "automatic (default) allows the launch scope plus Git repositories under $HOME; clear stays launch-scoped.",
            "approved_only is literal: only approved roots are allowed, including the launch repository.",
        ],
        examples: [
            "satori policy status",
            "satori policy mode approved_only",
            "satori policy approve /abs/path/to/repo",
            "satori policy revoke /abs/path/to/repo",
            "satori policy mode automatic",
        ],
    },
    version: {
        usage: ["satori version", "satori -v", "satori --version"],
        summary: "Show installed CLI, MCP, and Core versions.",
        examples: ["satori version", "satori --format json version"],
    },
    "tools-list": {
        usage: ["satori tools list"],
        summary: "List the available MCP tools (JSON by default; use --format text for a compact summary).",
        examples: ["satori tools list", "satori tools list --format text"],
    },
    "tool-call": {
        usage: [
            "satori tool call <toolName> --args-json '<json>'",
            "satori tool call <toolName> --args-file <path>",
        ],
        summary: "Call an MCP tool from the terminal. If run_script is listed, use it to chain calls. Text output prints the tool's readable summary.",
        examples: [
            "satori tool call manage_index --args-json '{\"action\":\"status\",\"path\":\"/abs/repo\"}'",
            "satori tool call run_script --args-json '{\"code\":\"return await tools.list_codebases({});\"}'",
        ],
    },
};

function optionLabel(option: CommandOptionSpec): string {
    return option.value ? `${option.flag} <${option.value}>` : option.flag;
}

export function formatCommandHelpText(topic: HelpTopic, columns = Infinity): string {
    const help = COMMAND_HELP[topic];
    const commandOptions = [
        ...COMMAND_OPTION_SPECS[topic],
        { flag: "-h, --help", description: "Show this help" },
    ];
    // Align both option groups to one column so they read as a single table.
    const all = [...commandOptions, ...GLOBAL_OPTION_SPECS];
    const labels = all.map((option) => optionLabel(option).length);
    const width = Math.max(0, ...labels.filter((length) => length <= columns / 3));
    const render = (options: readonly CommandOptionSpec[]) => options.flatMap((option) => {
        const label = optionLabel(option);
        const line = `  ${label.padEnd(width)}  ${option.description}`;
        if (line.length <= columns) return [line];
        return [`  ${label}`, ...wrapLine(`    ${option.description}`, columns)];
    });
    return [
        ...wrapLine(help.summary, columns),
        "",
        "Usage:",
        ...help.usage.map((line) => `  ${line}`),
        ...(help.notes ? ["", ...help.notes.flatMap((line) => wrapLine(line, columns))] : []),
        "",
        "Options:",
        ...render(commandOptions),
        "",
        "Global options (accepted before or after the command):",
        ...render(GLOBAL_OPTION_SPECS),
        "",
        "Examples:",
        ...help.examples.map((line) => `  ${line}`),
        "",
    ].join("\n");
}
