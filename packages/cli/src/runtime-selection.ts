import fs from "node:fs";
import path from "node:path";
import {
    LATEON_ACTIVATION_POLICY,
    LATEON_PROFILE_ID,
    POTION_DIMENSION,
    POTION_MODEL_ID,
} from "./local-runtime-contract.js";
import { CliError } from "./errors.js";
import { satoriCliCommand } from "./cli-command.js";
import type {
    InstallVectorStore,
} from "./args.js";
import { RERANKER_PROVIDERS, type InstallReranker } from "./reranker-providers.js";
import { resolveClientTargets } from "./client-targets.js";
import {
    readPotionModelSpec,
    selectedConnectedVectorStore,
    type InstallPreflightInput,
} from "./install-preflight.js";
import {
    hasSatoriClientEntry,
    readClientVectorStore,
    readManagedLauncherVectorStore,
} from "./client-config-inspection.js";
import type { InstallCommandInput } from "./install-contracts.js";
import {
    ensureDefaultLateOnModel,
    resolveDefaultLateOnModelDirectory,
    verifyLateOnModelDirectory,
    type LateOnAuthorityLoader,
    type VerifiedLateOnModel,
} from "./lateon-model-store.js";
import { ensureModel, type ModelProgressReporter } from "./model-store.js";

/** Exact previous shipped managed LateOn D128 profile/policy pair eligible for in-place upgrade to D24. */
export const PREVIOUS_MANAGED_LATEON_PROFILE_ID = "lateon_offline_quality_projection_v6_d128_v1" as const;
export const PREVIOUS_MANAGED_LATEON_ACTIVATION_POLICY = "lateon_context_v6_d128_owner_default_v1" as const;

export type ExpectedLateOnContract = Readonly<{
    profileId: string;
    activationPolicy: string;
}>;

export function isMigratableManagedLateOnProfile(
    managedEnvironment: Readonly<Record<string, string>>,
): boolean {
    if (managedEnvironment.SATORI_RERANKER_PROVIDER !== "lateon") return false;
    const profile = managedEnvironment.SATORI_LATEON_PROFILE?.trim();
    if (profile !== PREVIOUS_MANAGED_LATEON_PROFILE_ID) return false;
    const policy = managedEnvironment.SATORI_LATEON_ACTIVATION_POLICY?.trim();
    return !policy || policy === PREVIOUS_MANAGED_LATEON_ACTIVATION_POLICY;
}

/**
 * Inspect an installed `@satori-code/mcp` package root to determine the LateOn
 * profile contract that package actually ships. Returns null when no known
 * profile asset exists so callers fall back to the CLI's current contract.
 */
export function resolveInstalledPackageLateOnContract(
    mcpPackageRoot: string | undefined,
): ExpectedLateOnContract | null {
    if (!mcpPackageRoot) return null;
    const assetsRoot = path.join(mcpPackageRoot, "assets", "lateon");
    if (fs.existsSync(path.join(assetsRoot, "runtime-profile-v7-d24.json"))) {
        return {
            profileId: LATEON_PROFILE_ID,
            activationPolicy: LATEON_ACTIVATION_POLICY,
        };
    }
    if (fs.existsSync(path.join(assetsRoot, "runtime-profile-v6-d128.json"))) {
        return {
            profileId: PREVIOUS_MANAGED_LATEON_PROFILE_ID,
            activationPolicy: PREVIOUS_MANAGED_LATEON_ACTIVATION_POLICY,
        };
    }
    return null;
}

/** The managed LateOn profile bound in the launcher when it is not current or migratable. */
function staleManagedLateOnProfile(
    managedEnvironment: Readonly<Record<string, string>>,
): string | null {
    if (isMigratableManagedLateOnProfile(managedEnvironment)) return null;
    const managed = managedEnvironment.SATORI_RERANKER_PROVIDER;
    const profile = managedEnvironment.SATORI_LATEON_PROFILE?.trim();
    if (managed === "lateon" && profile !== LATEON_PROFILE_ID) {
        return profile || "(missing)";
    }
    if (!managed && profile && profile !== LATEON_PROFILE_ID) {
        return profile;
    }
    return null;
}

function staleLateOnProfileError(profile: string): CliError {
    return new CliError(
        "E_USAGE",
        `Existing managed LateOn installation uses unsupported profile ${profile}. Reinstall with \`${satoriCliCommand("install --runtime offline --reranker lateon")}\`, or \`${satoriCliCommand("install --runtime offline --reranker none")}\` to disable LateOn.`,
        2,
    );
}

export function resolveOfflineReranker(
    command: Extract<InstallCommandInput, { kind: "install"; runtime: "offline" }>,
    managedEnvironment: Readonly<Record<string, string>>,
    env: NodeJS.ProcessEnv,
    platform: NodeJS.Platform | undefined,
    architecture: string | undefined,
): InstallReranker {
    const targetPlatform = platform ?? process.platform;
    const targetArchitecture = architecture ?? process.arch;
    const isQualifiedPlatform = targetPlatform === "linux"
        && (targetArchitecture === "x64" || targetArchitecture === "arm64");
    const rejectUnsupportedLateOn = (): never => {
        throw new CliError(
            "E_USAGE",
            `LateOn D24 is supported only on Linux x64/WSL2 and Linux arm64 glibc; received ${targetPlatform} ${targetArchitecture}. Use --reranker none or a supported platform.`,
            2,
        );
    };
    if (command.reranker === "none") return "none";
    if (command.reranker === "voyage") {
        requireVoyageApiKey(env);
        return "voyage";
    }
    if (command.reranker === "lateon") {
        if (!isQualifiedPlatform) rejectUnsupportedLateOn();
        return "lateon";
    }

    const managedOffline = managedEnvironment.SATORI_RUNTIME_PROFILE === "offline";
    const configured = env.SATORI_RERANKER_PROVIDER?.trim();
    if (configured) {
        if (configured !== "lateon" && configured !== "voyage" && configured !== "none") {
            throw new CliError(
                "E_USAGE",
                `Offline installation supports SATORI_RERANKER_PROVIDER=lateon, voyage or none; received ${configured}.`,
                2,
            );
        }
        const staleProfile = managedOffline
            ? staleManagedLateOnProfile(managedEnvironment)
            : null;
        if (staleProfile) {
            throw staleLateOnProfileError(staleProfile);
        }
        if (configured === "lateon" && !isQualifiedPlatform) rejectUnsupportedLateOn();
        if (configured === "voyage") requireVoyageApiKey(env);
        return configured;
    }

    if (managedOffline) {
        const managed = managedEnvironment.SATORI_RERANKER_PROVIDER;
        if (managed === "none") return "none";
        if (managed === "voyage") {
            requireVoyageApiKey(env);
            return "voyage";
        }
        if (managed === "lateon") {
            const profile = managedEnvironment.SATORI_LATEON_PROFILE?.trim();
            if (profile !== LATEON_PROFILE_ID && !isMigratableManagedLateOnProfile(managedEnvironment)) {
                throw staleLateOnProfileError(profile || "(missing)");
            }
            if (!isQualifiedPlatform) rejectUnsupportedLateOn();
            return "lateon";
        }
        if (managed) {
            throw new CliError(
                "E_USAGE",
                `Existing offline installation uses unsupported SATORI_RERANKER_PROVIDER=${managed}.`,
                2,
            );
        }
        const staleProfile = staleManagedLateOnProfile(managedEnvironment);
        if (staleProfile) {
            throw staleLateOnProfileError(staleProfile);
        }
        return isQualifiedPlatform ? "lateon" : "none";
    }

    return isQualifiedPlatform ? "lateon" : "none";
}

function requireVoyageApiKey(env: NodeJS.ProcessEnv): void {
    if (!env.VOYAGEAI_API_KEY?.trim()) {
        throw new CliError("E_USAGE", "Voyage reranking requires VOYAGEAI_API_KEY in the environment.", 2);
    }
}

export function resolveConnectedReranker(
    command: Extract<InstallCommandInput, { kind: "install"; runtime: "voyage" }>,
    managedEnvironment: Readonly<Record<string, string>>,
    env: NodeJS.ProcessEnv,
): Exclude<InstallReranker, "lateon"> | undefined {
    const configured = env.SATORI_RERANKER_PROVIDER?.trim() || undefined;
    const managedProfile = managedEnvironment.SATORI_RUNTIME_PROFILE;
    const managed = (managedProfile === undefined || managedProfile === "connected")
        ? managedEnvironment.SATORI_RERANKER_PROVIDER?.trim() || undefined
        : undefined;
    const selected = command.reranker ?? configured ?? managed;
    if (selected === undefined) return undefined;
    if (selected === "lateon") {
        throw new CliError("E_USAGE", "LateOn reranking is only supported by the offline runtime.", 2);
    }
    if (selected !== "voyage" && selected !== "none") {
        throw new CliError(
            "E_USAGE",
            `Unsupported SATORI_RERANKER_PROVIDER=${selected}. Use voyage or none for the connected runtime.`,
            2,
        );
    }
    if (selected === "voyage") requireVoyageApiKey(env);
    return selected;
}

export function resolveRerankerModel(
    reranker: InstallReranker | undefined,
    commandModel: string | undefined,
    managedEnvironment: Readonly<Record<string, string>>,
    env: NodeJS.ProcessEnv,
): string | undefined {
    if (reranker !== "voyage") return undefined;
    return commandModel?.trim()
        || env.VOYAGEAI_RERANKER_MODEL?.trim()
        || managedEnvironment.VOYAGEAI_RERANKER_MODEL?.trim()
        || RERANKER_PROVIDERS.voyage.defaultModel;
}

export function configuredLateOnModelPath(
    reranker: Exclude<InstallReranker, "voyage">,
    managedEnvironment: Readonly<Record<string, string>>,
    env: NodeJS.ProcessEnv,
): string | undefined {
    if (reranker === "none") return undefined;
    const configured = env.SATORI_LATEON_MODEL_PATH?.trim()
        || managedEnvironment.SATORI_LATEON_MODEL_PATH?.trim();
    if (!configured) return undefined;
    if (!path.isAbsolute(configured)) {
        throw new CliError("E_USAGE", "SATORI_LATEON_MODEL_PATH must be absolute.", 2);
    }
    return path.resolve(configured);
}

export function assertDefaultLateOnProfile(
    reranker: InstallReranker,
    env: NodeJS.ProcessEnv,
    explicitSelection = false,
): void {
    if (reranker !== "lateon" || explicitSelection) return;
    const configured = env.SATORI_LATEON_PROFILE?.trim();
    if (configured && configured !== LATEON_PROFILE_ID) {
        throw new CliError(
            "E_USAGE",
            `Offline installation defaults to SATORI_LATEON_PROFILE=${LATEON_PROFILE_ID}; received ${configured}.`,
            2,
        );
    }
}

export async function resolveVerifiedLateOnModel(
    homeDir: string,
    runtimePackageRoot: string | undefined,
    requestedModelDirectory: string | undefined,
    fetchImpl: typeof fetch | undefined,
    authorityLoader: LateOnAuthorityLoader | undefined,
    onProgress?: ModelProgressReporter,
    retryCommand?: string,
    retryDelaysMs?: readonly number[],
): Promise<VerifiedLateOnModel> {
    if (!runtimePackageRoot) {
        throw new CliError(
            "E_INSTALL_PREFLIGHT",
            "Managed LateOn D24 activation requires a resolvable @satori-code/mcp package root containing the frozen profile and acquisition manifest; refusing to use a predicted model path.",
            1,
        );
    }
    try {
        const defaultModelDirectory = resolveDefaultLateOnModelDirectory(homeDir);
        if (requestedModelDirectory && path.resolve(requestedModelDirectory) !== defaultModelDirectory) {
            return verifyLateOnModelDirectory({
                modelDirectory: requestedModelDirectory,
                runtimePackageRoot,
                authorityLoader,
            });
        }
        return await ensureDefaultLateOnModel({
            homeDir,
            runtimePackageRoot,
            fetchImpl,
            authorityLoader,
            onProgress,
            retryDelaysMs,
        });
    } catch (error) {
        if (error instanceof CliError) throw error;
        const message = error instanceof Error ? error.message : String(error);
        const retry = retryCommand ? `\nRetry: ${retryCommand}` : "";
        throw new CliError("E_INSTALL_PREFLIGHT", `LateOn D24 model preflight failed: ${message}${retry}`, 1);
    }
}

export async function resolveVerifiedPotionModel(
    homeDir: string,
    potionAssetsRoot: string,
    fetchImpl: typeof fetch | undefined,
    onProgress?: ModelProgressReporter,
    retryCommand?: string,
    env?: NodeJS.ProcessEnv,
    retryDelaysMs?: readonly number[],
    target: Pick<InstallPreflightInput, "platform" | "architecture" | "libc"> = {},
): Promise<string> {
    try {
        const { modelDirectory } = await ensureModel({
            homeDir,
            spec: readPotionModelSpec(potionAssetsRoot, target),
            env,
            fetchImpl,
            onProgress,
            retryDelaysMs,
        });
        return modelDirectory;
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const retry = retryCommand ? `\nRetry: ${retryCommand}` : "";
        throw new CliError("E_INSTALL_PREFLIGHT", `Potion embedding model preflight failed: ${message}${retry}`, 1);
    }
}

export function assertOfflinePotionSelection(
    managedEnvironment: Readonly<Record<string, string>>,
    env: NodeJS.ProcessEnv,
): void {
    const managedOffline = managedEnvironment.SATORI_RUNTIME_PROFILE === "offline";
    const managedProvider = managedOffline ? managedEnvironment.EMBEDDING_PROVIDER : undefined;
    if (managedProvider && managedProvider !== "Potion") {
        throw new CliError(
            "E_USAGE",
            `Existing offline installation uses EMBEDDING_PROVIDER=${managedProvider}; expected Potion. Reconcile the managed configuration before reinstalling.`,
            2,
        );
    }
    const configuredProvider = env.EMBEDDING_PROVIDER?.trim();
    if (configuredProvider && configuredProvider !== "Potion") {
        throw new CliError(
            "E_USAGE",
            `EMBEDDING_PROVIDER=${configuredProvider} conflicts with the Potion offline installation selection. Remove the conflicting environment value.`,
            2,
        );
    }
    const configuredModel = env.EMBEDDING_MODEL?.trim();
    if (configuredModel && configuredModel !== POTION_MODEL_ID) {
        throw new CliError(
            "E_USAGE",
            `EMBEDDING_MODEL=${configuredModel} conflicts with the pinned Potion model ${POTION_MODEL_ID}. Remove the conflicting environment value.`,
            2,
        );
    }
    const configuredDimension = env.EMBEDDING_OUTPUT_DIMENSION?.trim();
    if (configuredDimension && configuredDimension !== String(POTION_DIMENSION)) {
        throw new CliError(
            "E_USAGE",
            `EMBEDDING_OUTPUT_DIMENSION=${configuredDimension} conflicts with Potion dimension ${POTION_DIMENSION}. Remove the conflicting environment value.`,
            2,
        );
    }
}

export function readConfiguredClientVectorStore(
    homeDir: string,
    env: NodeJS.ProcessEnv = process.env,
): InstallVectorStore | undefined {
    const selections = resolveClientTargets(homeDir, env)
        .filter(hasSatoriClientEntry)
        .map(readClientVectorStore)
        .filter((value): value is InstallVectorStore => value !== undefined);
    const distinct = [...new Set(selections)];
    if (distinct.length > 1) {
        throw new CliError(
            "E_USAGE",
            "Configured Satori clients disagree about VECTOR_STORE_PROVIDER. Re-run install with an explicit --vector-store after reconciling literal client settings.",
            2,
        );
    }
    return distinct[0];
}

export function resolveConnectedVectorStoreForInstall(
    command: Extract<InstallCommandInput, { kind: "install" }>,
    homeDir: string,
    env: NodeJS.ProcessEnv,
    managedEnvironment?: Readonly<Record<string, string>>,
): InstallVectorStore {
    if (command.vectorStore) {
        return command.vectorStore;
    }
    const environmentSelection = env.VECTOR_STORE_PROVIDER === undefined
        ? undefined
        : selectedConnectedVectorStore({ runtime: "voyage", homeDir, env });
    const managedSelection = readManagedLauncherVectorStore(homeDir, managedEnvironment);
    const clientSelection = readConfiguredClientVectorStore(homeDir, env);
    const discovered = [environmentSelection, managedSelection, clientSelection]
        .filter((value): value is InstallVectorStore => value !== undefined);
    if (new Set(discovered).size > 1) {
        throw new CliError(
            "E_USAGE",
            "The installer environment, managed launcher, and configured Satori clients disagree about VECTOR_STORE_PROVIDER. Re-run install with an explicit --vector-store after reconciling literal client settings.",
            2,
        );
    }
    return environmentSelection
        ?? managedSelection
        ?? clientSelection
        ?? selectedConnectedVectorStore({ runtime: "voyage", homeDir, env });
}

export function resolveConnectedVectorStoreForInstallOrThrow(
    command: Extract<InstallCommandInput, { kind: "install" }>,
    homeDir: string,
    env: NodeJS.ProcessEnv,
    managedEnvironment?: Readonly<Record<string, string>>,
): InstallVectorStore {
    try {
        return resolveConnectedVectorStoreForInstall(command, homeDir, env, managedEnvironment);
    } catch (error) {
        if (error instanceof CliError) {
            throw error;
        }
        const message = error instanceof Error ? error.message : String(error);
        throw new CliError("E_USAGE", message, 2);
    }
}
