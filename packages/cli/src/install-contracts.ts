import type { execFileSync } from "node:child_process";
import type {
    InstallClient,
    InstallProfile,
    InstallRuntime,
    RerankerOperation,
} from "./args.js";
import type { InstallReranker } from "./reranker-providers.js";
import type {
    InstallPreflightDependencies,
    InstallPreflightInput,
    InstallPreflightResult,
} from "./install-preflight.js";
import type { TerminateOptions, TerminateResult } from "./terminate.js";
import type {
    LateOnAuthorityLoader,
} from "./lateon-model-store.js";
import type { ModelProgressReporter } from "./model-store.js";
import type { ManagedInstructionOutcome } from "./managed-instructions.js";
import type { NavigationHookOutcome } from "./managed-navigation-hooks.js";

export const SATORI_SKILL_NAME = "satori";
export const MANAGED_RUNTIME_DIR = "mcp-runtime";
export const MANAGED_BIN_DIR = "bin";
export const MANAGED_LAUNCHER_FILE = "satori-mcp.js";

export const SATORI_RUNTIME_ENV_VARS = [
    "SATORI_RUNTIME_PROFILE",
    "VECTOR_STORE_PROVIDER",
    "SATORI_VECTOR_PATH",
    "EMBEDDING_PROVIDER",
    "EMBEDDING_MODEL",
    "EMBEDDING_OUTPUT_DIMENSION",
    "VOYAGEAI_API_KEY",
    "VOYAGEAI_RERANKER_MODEL",
    "SATORI_RERANKER_PROVIDER",
    "SATORI_LATEON_MODEL_PATH",
    "SATORI_LATEON_PROFILE",
    "SATORI_LATEON_ACTIVATION_POLICY",
    "POTION_HELPER_PATH",
    "POTION_MODEL_PATH",
    "POTION_REQUEST_TIMEOUT_MS",
    "SATORI_CBM_EXTENDED_DIR",
    "READ_FILE_MAX_LINES",
    "MCP_ENABLE_WATCHER",
] as const;

// Client-owned settings are preserved and inspected, but never installed as defaults.
export const SATORI_CLIENT_TOOL_ENV_VARS = [
    "SATORI_CODEMODE",
    "SATORI_TOOL_PROFILE",
    "SATORI_CODEMODE_MCP_CONFIG",
] as const;

export const LAUNCHER_OWNED_RUNTIME_ENV_VARS = [
    "SATORI_RUNTIME_PROFILE",
    "VECTOR_STORE_PROVIDER",
    "SATORI_VECTOR_PATH",
    "EMBEDDING_PROVIDER",
    "EMBEDDING_MODEL",
    "EMBEDDING_OUTPUT_DIMENSION",
    "SATORI_RERANKER_PROVIDER",
    "VOYAGEAI_RERANKER_MODEL",
    "SATORI_LATEON_MODEL_PATH",
    "SATORI_LATEON_PROFILE",
    "SATORI_LATEON_ACTIVATION_POLICY",
    "POTION_HELPER_PATH",
    "POTION_MODEL_PATH",
    "POTION_REQUEST_TIMEOUT_MS",
    "SATORI_CBM_EXTENDED_DIR",
] as const;

export type ExecFileSyncLike = typeof execFileSync;

export type ClientName = Exclude<InstallClient, "auto" | "all">;

export interface ManagedRuntimeCommand {
    command: string;
    args: string[];
}

export type ManagedRuntimeUpgradePhase = "installing" | "verifying" | "activating";

export type ManagedRuntimeStep = "npm-install" | "prune";

type InstallCommandBase = {
    kind: "install";
    client: InstallClient;
    dryRun: boolean;
    profile?: InstallProfile;
    /** Skip the small Voyage reranker request during preflight. */
    noVerify?: boolean;
    /**
     * Install the satori skill (CLI `install` sets this to `true` by default; pass `--no-skill` to omit).
     * Programmatic callers that omit `skill: true` only refresh an existing Satori-managed skill.
     */
    skill?: boolean;
    navigationHints?: boolean;
    /** Index the current repository immediately after install. */
    index?: boolean;
};

export type InstallCommandInput =
    | (InstallCommandBase & {
        runtime: "offline";
        vectorStore?: "Native";
        reranker?: InstallReranker;
        rerankerModel?: string;
    })
    | {
        kind: "uninstall";
        client: InstallClient;
        dryRun: boolean;
        /** Also stop Satori servers and delete all Satori-owned local data. */
        purge?: boolean;
    };

export interface InstallCommandOptions {
    homeDir?: string;
    repoDir?: string;
    /** Install or update the user-level block with a body, or remove the owned block with false. */
    managedInstructions?: string | false;
    packageSpecifier?: string;
    runtimeCommand?: ManagedRuntimeCommand;
    execFileSyncImpl?: ExecFileSyncLike;
    env?: NodeJS.ProcessEnv;
    preflightDependencies?: InstallPreflightDependencies;
    potionAssetsRoot?: string;
    lateOnModelPath?: string;
    /** Pre-verified Potion model directory; skips acquisition (tests and explicit paths). */
    potionModelPath?: string;
    /** Pre-verified extended CBM extractor pack; skips acquisition (tests and explicit paths). */
    cbmExtendedPath?: string;
    /** Non-fatal install problems, e.g. an unavailable extended language pack. */
    onInstallWarning?: (message: string) => void;
    fetchImpl?: typeof fetch;
    /** Structural test seam for LateOn acquisition; the production default binds the frozen digest. */
    lateOnAuthorityLoader?: LateOnAuthorityLoader;
    modelProgress?: ModelProgressReporter;
    /** Announces the slow install phases that have no byte-level progress. */
    onInstallProgress?: (phase: "runtime" | "configure") => void;
    /** Announces the slow runtime steps that have no byte-level progress. */
    onRuntimeStep?: (step: ManagedRuntimeStep) => void;
    /** Test seam: backoff before each model download retry. */
    modelRetryDelaysMs?: readonly number[];
    installRetryCommand?: string;
    platform?: NodeJS.Platform;
    architecture?: string;
    libc?: "gnu" | "musl";
    onUpgradeProgress?: (phase: ManagedRuntimeUpgradePhase) => void;
    preflightRunner?: (
        input: InstallPreflightInput,
        dependencies?: InstallPreflightDependencies,
    ) => Promise<InstallPreflightResult>;
    terminateRunner?: (options?: TerminateOptions) => Promise<TerminateResult>;
}

export interface ClientInstallResult {
    client: ClientName;
    configPath: string;
    skillPath?: string;
    configChanged: boolean;
    skillChanged: boolean;
    status: "updated" | "unchanged";
    dryRun: boolean;
}

export type PlannedChangeKind =
    | "runtime"
    | "launcher"
    | "profile"
    | "client-config"
    | "managed-instructions"
    | "navigation-hook"
    | "navigation-shim"
    | CompanionTarget["kind"];

/** A file or directory an install or uninstall would create, modify, or remove. */
export interface PlannedChange {
    kind: PlannedChangeKind;
    client?: ClientName;
    path: string;
}

export interface InstallCommandResult {
    action: "install" | "uninstall";
    client: InstallClient;
    dryRun: boolean;
    /** Managed MCP package specifier used for runtime install (install only). */
    packageSpecifier?: string;
    profile?: InstallProfile;
    profileConfigPath?: string;
    profileConfigChanged?: boolean;
    runtime?: InstallRuntime;
    /** Non-secret runtime values persisted in the managed launcher. */
    runtimeEnvironment?: Readonly<Record<string, string>>;
    results: ClientInstallResult[];
    /** Dry runs only: every path the same command would change, in application order. */
    plannedChanges?: PlannedChange[];
    /** User-level instruction changes and preserved conflicts for supported selected clients. */
    managedInstructions?: readonly ManagedInstructionOutcome[];
    /** Native hook and shared shim changes, including skipped conflicts. */
    navigationHooks?: readonly NavigationHookOutcome[];
    /** Directories removed (or, for a dry run, that would be removed) by uninstall --purge. */
    purgedPaths?: string[];
}

export interface ManagedRuntimeUpgradeResult {
    action: "upgrade";
    status: "upgraded" | "up_to_date";
    fromMcpVersion: string;
    toMcpVersion: string;
    fromCoreVersion: string;
    toCoreVersion: string;
    packageSpecifier: string;
    configuredClients: ClientName[];
    restartRequired: boolean;
}

export interface ManagedRerankerResult {
    action: "reranker";
    operation: RerankerOperation;
    /** `current` for status; `unchanged` for a repeat; `cancelled` for an empty key prompt. */
    status: "current" | "changed" | "unchanged" | "cancelled";
    runtime: InstallRuntime;
    /** Null only when the launcher leaves provider selection to the runtime environment. */
    reranker: InstallReranker | null;
    profile?: string | null;
    model: string | null;
    network: "local" | "remote";
    modelPath: string | null;
    managedModelsPresent: boolean;
    purgedModelPath: string | null;
    restartRequired: boolean;
}

export interface ClientTarget {
    client: ClientName;
    configPath: string;
    companions: CompanionTarget[];
    navigationHookPath?: string;
    navigationHookGitRoots?: readonly string[];
    userInstructionsPath?: string;
    userInstructionsGitRoots?: readonly string[];
    userInstructionsFallback?: string;
}

/**
 * Satori guidance reaches agents through the MCP server's session-start
 * `instructions` and one canonical skill. `skill` is the shared copy that
 * agents load natively; `skill-link` adapts an agent that only reads its own
 * skills directory. `session-hook` is a Claude Code SessionStart entry in the
 * settings file at `path` that reports the session directory's index state.
 */
export type CompanionTarget =
    | { kind: "skill"; path: string }
    | { kind: "skill-link"; path: string; target: string }
    | { kind: "session-hook"; path: string };

export interface ManagedClientConfigProof {
    client: ClientName;
    configPath: string;
    status: "ok" | "error";
    message: string;
    /** Client-owned runtime values resolved without exposing them in doctor output. */
    runtimeEnvironment?: Readonly<Record<string, string>>;
    /** Whether this client actually launches through ~/.satori/bin/satori-mcp.js. */
    usesManagedLauncher?: boolean;
}
