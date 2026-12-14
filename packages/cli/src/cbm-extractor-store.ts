import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import {
    assertSafeModelArtifactPath,
    ensureModel,
    resolveModelDirectory,
    verifyModelDirectory,
    type ModelProgressReporter,
    type ModelSpec,
} from "./model-store.js";
import type { InstallCommandOptions } from "./install-contracts.js";

// Older runtimes kept their extended pack outside @satori-code/core.
export const CBM_EXTENDED_REPOSITORY = "zokizuan/satori-cbm-extractors";
export const CBM_EXTENDED_REVISION = "48027a01390d791af6f97f8f3daad46963af95fd";
const CBM_EXTENDED_ID = "cbm-extractors";
const CBM_EXTENDED_LABEL = "CBM extended language pack";

type ExtractorManifest = {
    bundledExtended?: boolean;
    modules?: Array<{ file?: unknown; sizeBytes?: unknown; sha256?: unknown; pack?: unknown }>;
};

function coreManifestPath(runtimePackageRoot: string): string {
    const coreEntry = createRequire(path.join(runtimePackageRoot, "package.json")).resolve("@satori-code/core");
    // dist/index.js -> package root
    return path.join(path.dirname(path.dirname(coreEntry)), "assets", "cbm-extractor", "manifest.json");
}

function bundledPack(runtimePackageRoot: string): string | undefined {
    let manifestPath: string;
    try {
        manifestPath = coreManifestPath(runtimePackageRoot);
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "MODULE_NOT_FOUND" || code === "ERR_PACKAGE_PATH_NOT_EXPORTED") return undefined;
        throw error;
    }
    const directory = path.join(path.dirname(manifestPath), "extended");
    if (fs.lstatSync(directory, { throwIfNoEntry: false })) return directory;
    // A damaged package cannot be repaired from the legacy upload, which has different hashes.
    if (!fs.existsSync(manifestPath)) return undefined;
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as ExtractorManifest;
    return manifest.bundledExtended ? directory : undefined;
}

export function planCbmExtendedPath(homeDir: string, runtimePackageRoot?: string): string | undefined {
    return runtimePackageRoot && !bundledPack(runtimePackageRoot) ? plannedCbmExtendedDirectory(homeDir) : undefined;
}

export function readCbmExtendedPackSpec(runtimePackageRoot: string): ModelSpec {
    const manifest = JSON.parse(fs.readFileSync(coreManifestPath(runtimePackageRoot), "utf8")) as ExtractorManifest;
    const artifacts = (manifest.modules ?? [])
        .filter((entry) => entry.pack === "extended")
        .map((entry) => {
            if (typeof entry.file !== "string" || typeof entry.sha256 !== "string" || !Number.isSafeInteger(entry.sizeBytes)) {
                throw new Error("CBM extractor manifest has a malformed extended module entry.");
            }
            assertSafeModelArtifactPath(entry.file, "CBM extractor manifest");
            return Object.freeze({ path: entry.file, sizeBytes: entry.sizeBytes as number, sha256: entry.sha256 });
        });
    return Object.freeze({
        id: CBM_EXTENDED_ID,
        label: CBM_EXTENDED_LABEL,
        repository: CBM_EXTENDED_REPOSITORY,
        revision: CBM_EXTENDED_REVISION,
        artifacts: Object.freeze(artifacts),
    });
}

/** Where the extended pack lives once acquired; used before the runtime is installed. */
export function plannedCbmExtendedDirectory(homeDir: string): string {
    return resolveModelDirectory(homeDir, {
        id: CBM_EXTENDED_ID,
        label: CBM_EXTENDED_LABEL,
        repository: CBM_EXTENDED_REPOSITORY,
        revision: CBM_EXTENDED_REVISION,
        artifacts: [],
    });
}

/**
 * Acquires the extended pack. Failure is not fatal: installation continues and
 * the extended languages stay search-only until a later install succeeds.
 */
export async function acquireCbmExtendedPack(input: {
    homeDir: string;
    runtimePackageRoot: string;
    env?: NodeJS.ProcessEnv;
    fetchImpl?: typeof fetch;
    onProgress?: ModelProgressReporter;
    retryDelaysMs?: readonly number[];
}): Promise<{ directory: string } | { directory?: undefined; warning: string }> {
    try {
        const { modelDirectory } = await ensureModel({
            homeDir: input.homeDir,
            spec: readCbmExtendedPackSpec(input.runtimePackageRoot),
            env: input.env,
            fetchImpl: input.fetchImpl,
            onProgress: input.onProgress,
            retryDelaysMs: input.retryDelaysMs,
            // ~100 small modules: parallel requests hide per-request latency.
            concurrency: 8,
        });
        return { directory: modelDirectory };
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
            warning: `${CBM_EXTENDED_LABEL} unavailable (${message}); its languages stay search-only. Rerun install to retry.`,
        };
    }
}

/** Install/upgrade entry point: an explicit path wins; otherwise acquire, warning on failure. */
export async function resolveCbmExtendedPath(input: {
    homeDir: string;
    runtimePackageRoot: string | undefined;
    env?: NodeJS.ProcessEnv;
    options: Pick<InstallCommandOptions, "cbmExtendedPath" | "fetchImpl" | "modelProgress" | "modelRetryDelaysMs" | "onInstallWarning">;
}): Promise<string | undefined> {
    if (input.options.cbmExtendedPath) return input.options.cbmExtendedPath;
    if (!input.runtimePackageRoot) return undefined;
    const bundled = bundledPack(input.runtimePackageRoot);
    if (bundled) {
        verifyModelDirectory(bundled, readCbmExtendedPackSpec(input.runtimePackageRoot));
        // The candidate directory moves during promotion. Core resolves its own relative assets.
        return undefined;
    }
    const pack = await acquireCbmExtendedPack({
        homeDir: input.homeDir,
        runtimePackageRoot: input.runtimePackageRoot,
        env: input.env,
        fetchImpl: input.options.fetchImpl,
        onProgress: input.options.modelProgress,
        retryDelaysMs: input.options.modelRetryDelaysMs,
    });
    if ("warning" in pack) {
        input.options.onInstallWarning?.(pack.warning);
        return undefined;
    }
    return pack.directory;
}
