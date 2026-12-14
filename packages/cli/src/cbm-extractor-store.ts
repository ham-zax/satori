import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { CBM_EXTRACTORS_PACKAGE_NAME } from "./managed-package.js";

export { CBM_EXTRACTORS_PACKAGE_NAME };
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
    schemaVersion?: unknown;
    bundledExtended?: boolean;
    glue?: { file?: unknown; sha256?: unknown };
    modules?: Array<{
        file?: unknown;
        sizeBytes?: unknown;
        sha256?: unknown;
        pack?: unknown;
        satoriLanguageId?: unknown;
    }>;
};

const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const MODULE_FILE_PATTERN = /^[a-z0-9_]+\.wasm\.br$/;

/**
 * Fail-closed validation of a split `@satori-code/cbm-extractors` asset root.
 * This is the shared CLI owner for split-layout integrity: the manifest must
 * describe both packs with well-formed pinned entries, the notices and glue
 * must be present (glue must match its pinned digest), and every listed
 * module file must exist. Extended module contents are hash-verified by
 * `verifyModelDirectory` on the install path; Core re-verifies each module
 * it loads. A malformed manifest such as `{}` is rejected here instead of
 * passing an empty artifact loop and failing later inside Core.
 */
export function validateSplitCbmExtractorAssets(assetRoot: string): void {
    const manifestPath = path.join(assetRoot, "manifest.json");
    if (!fs.lstatSync(manifestPath, { throwIfNoEntry: false })?.isFile()) {
        throw new Error(
            `Split CBM extractor manifest is missing at '${manifestPath}'; reinstall Satori.`,
        );
    }
    const extendedPath = path.join(assetRoot, "extended");
    if (!fs.lstatSync(extendedPath, { throwIfNoEntry: false })?.isDirectory()) {
        throw new Error(
            `Split CBM extractor extended pack is missing at '${extendedPath}'; reinstall Satori.`,
        );
    }
    let manifest: ExtractorManifest;
    try {
        manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as ExtractorManifest;
    } catch (error) {
        throw new Error(
            `Split CBM extractor manifest is corrupt at '${manifestPath}'; reinstall Satori.`,
            { cause: error },
        );
    }
    const corrupt = (detail: string): Error => new Error(
        `Split CBM extractor manifest is corrupt (${detail}) at '${manifestPath}'; reinstall Satori.`,
    );
    if (manifest.schemaVersion !== 1) {
        throw corrupt(`unsupported schemaVersion ${JSON.stringify(manifest.schemaVersion)}`);
    }
    if (manifest.bundledExtended !== true) {
        throw corrupt("bundledExtended must be true for the split layout");
    }
    const glue = manifest.glue;
    if (glue?.file !== "cbm-extractor.js" || typeof glue.sha256 !== "string" || !SHA256_PATTERN.test(glue.sha256)) {
        throw corrupt("glue entry is missing its pinned file or SHA-256");
    }
    const gluePath = path.join(assetRoot, glue.file);
    if (!fs.lstatSync(gluePath, { throwIfNoEntry: false })?.isFile()) {
        throw new Error(
            `Split CBM extractor glue is missing at '${gluePath}'; reinstall Satori.`,
        );
    }
    const glueDigest = createHash("sha256").update(fs.readFileSync(gluePath)).digest("hex");
    if (glueDigest !== glue.sha256) {
        throw new Error(
            `Split CBM extractor glue failed SHA-256 verification at '${gluePath}'; reinstall Satori.`,
        );
    }
    if (!fs.lstatSync(path.join(assetRoot, "THIRD_PARTY_NOTICES.txt"), { throwIfNoEntry: false })?.isFile()) {
        throw new Error(
            `Split CBM extractor notices are missing at '${assetRoot}'; reinstall Satori.`,
        );
    }
    const modules = manifest.modules;
    if (!Array.isArray(modules) || modules.length === 0) {
        throw corrupt("modules must be a non-empty array");
    }
    const languageIds = new Set<string>();
    let coreCount = 0;
    let extendedCount = 0;
    for (const entry of modules) {
        if (entry.pack !== "core" && entry.pack !== "extended") {
            throw corrupt(`module ${JSON.stringify(entry.file)} has an unknown pack`);
        }
        if (typeof entry.satoriLanguageId !== "string" || entry.satoriLanguageId.length === 0) {
            throw corrupt(`module ${JSON.stringify(entry.file)} is missing its language id`);
        }
        if (languageIds.has(entry.satoriLanguageId)) {
            throw corrupt(`language ${entry.satoriLanguageId} is listed twice`);
        }
        languageIds.add(entry.satoriLanguageId);
        if (typeof entry.file !== "string" || !MODULE_FILE_PATTERN.test(entry.file)) {
            throw corrupt(`module ${JSON.stringify(entry.file)} has an unsafe or unexpected filename`);
        }
        if (typeof entry.sha256 !== "string" || !SHA256_PATTERN.test(entry.sha256)
            || !Number.isSafeInteger(entry.sizeBytes) || (entry.sizeBytes as number) <= 0) {
            throw corrupt(`module ${entry.file} is missing pinned integrity metadata`);
        }
        const modulePath = entry.pack === "core"
            ? path.join(assetRoot, entry.file)
            : path.join(extendedPath, entry.file);
        if (!fs.lstatSync(modulePath, { throwIfNoEntry: false })?.isFile()) {
            throw new Error(
                `Split CBM extractor ${entry.pack} module is missing at '${modulePath}'; reinstall Satori.`,
            );
        }
        if (entry.pack === "core") coreCount += 1;
        else extendedCount += 1;
    }
    if (coreCount === 0 || extendedCount === 0) {
        throw corrupt("both core and extended packs must be present in the split layout");
    }
}

type InstalledCbmLayout = Readonly<{ manifestPath: string; split: boolean }>;

/**
 * Resolves the installed CBM manifest for the runtime at `runtimePackageRoot`.
 *
 * Split layout (Core declares `@satori-code/cbm-extractors`): the extractor
 * package is resolved from Core's own package.json — never from the runtime
 * root — and a missing or corrupt split package fails closed. There is no
 * network fallback for split layouts.
 *
 * Legacy layout (`0.18.x` Core without that dependency): the manifest stays
 * bundled inside Core so older runtimes can still be inspected and upgraded.
 */
function resolveInstalledCbmLayout(runtimePackageRoot: string): InstalledCbmLayout {
    const runtimeRequire = createRequire(path.join(runtimePackageRoot, "package.json"));
    let corePackageJsonPath: string;
    try {
        corePackageJsonPath = runtimeRequire.resolve("@satori-code/core/package.json");
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ERR_PACKAGE_PATH_NOT_EXPORTED") throw error;
        // A Core manifest without a ./package.json export still locates its
        // root through the dist/index.js entry convention.
        const coreEntry = runtimeRequire.resolve("@satori-code/core");
        const candidate = path.join(path.dirname(path.dirname(coreEntry)), "package.json");
        if (!fs.existsSync(candidate)) throw error;
        corePackageJsonPath = candidate;
    }
    const coreRoot = path.dirname(corePackageJsonPath);
    const coreManifest = JSON.parse(fs.readFileSync(corePackageJsonPath, "utf8")) as {
        dependencies?: Record<string, unknown>;
    };
    if (!Object.hasOwn(coreManifest.dependencies ?? {}, CBM_EXTRACTORS_PACKAGE_NAME)) {
        return Object.freeze({
            manifestPath: path.join(coreRoot, "assets", "cbm-extractor", "manifest.json"),
            split: false,
        });
    }
    let cbmPackageJsonPath: string;
    try {
        cbmPackageJsonPath = createRequire(corePackageJsonPath)
            .resolve(`${CBM_EXTRACTORS_PACKAGE_NAME}/package.json`);
    } catch (error) {
        throw new Error(
            `Split CBM extractor package '${CBM_EXTRACTORS_PACKAGE_NAME}' is missing from the installed Core runtime; reinstall Satori.`,
            { cause: error },
        );
    }
    const assetRoot = path.join(path.dirname(cbmPackageJsonPath), "assets");
    validateSplitCbmExtractorAssets(assetRoot);
    return Object.freeze({ manifestPath: path.join(assetRoot, "manifest.json"), split: true });
}

function coreManifestPath(runtimePackageRoot: string): string {
    return resolveInstalledCbmLayout(runtimePackageRoot).manifestPath;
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

/**
 * An explicit extended path must not bypass split-layout validation: when an
 * installed Core declares the split package, a missing or corrupt split
 * package fails closed even if the caller supplied an override directory.
 * A runtime whose Core cannot be resolved at all keeps the explicit path.
 */
function assertInstalledCbmLayoutValid(runtimePackageRoot: string): void {
    try {
        resolveInstalledCbmLayout(runtimePackageRoot);
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "MODULE_NOT_FOUND" || code === "ERR_PACKAGE_PATH_NOT_EXPORTED") return;
        throw error;
    }
}

/** Install/upgrade entry point: an explicit path wins; otherwise acquire, warning on failure. */
export async function resolveCbmExtendedPath(input: {
    homeDir: string;
    runtimePackageRoot: string | undefined;
    env?: NodeJS.ProcessEnv;
    options: Pick<InstallCommandOptions, "cbmExtendedPath" | "fetchImpl" | "modelProgress" | "modelRetryDelaysMs" | "onInstallWarning">;
}): Promise<string | undefined> {
    if (input.options.cbmExtendedPath) {
        if (input.runtimePackageRoot) assertInstalledCbmLayoutValid(input.runtimePackageRoot);
        return input.options.cbmExtendedPath;
    }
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
