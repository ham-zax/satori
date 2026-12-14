import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CliError } from "./errors.js";

const MANAGED_PACKAGE_NAME = "@satori-code/mcp";
const CORE_PACKAGE_NAME = "@satori-code/core";
export const CBM_EXTRACTORS_PACKAGE_NAME = "@satori-code/cbm-extractors";
export const LANGUAGE_RUNTIME_PACKAGE_NAME = "@satori-code/language-runtime";
export const NATIVE_LINUX_X64_PACKAGE_NAME = "@satori-code/native-linux-x64";
export const NATIVE_LINUX_ARM64_PACKAGE_NAME = "@satori-code/native-linux-arm64";
const EXACT_VERSION = /^\d+\.\d+\.\d+$/;
const EXACT_PRERELEASE_VERSION = /^\d+\.\d+\.\d+-[0-9A-Za-z.-]+$/;

export interface ManagedRuntimeRelease {
    mcp: string;
    core: string;
    cbmExtractors: string;
    languageRuntime: string;
    nativeLinuxX64: string;
    nativeLinuxArm64: string;
    oxcParser: string;
    typescript: string;
    lateOn: {
        tokenizers: string;
        onnxruntimeNode: string;
    };
}

interface CliPackageJsonShape {
    name?: unknown;
    version?: unknown;
    satoriManagedRuntime?: unknown;
}

export function resolveCliPackageJsonPath(): string {
    const currentFile = fileURLToPath(import.meta.url);
    return path.resolve(path.dirname(currentFile), "..", "package.json");
}

function exactVersion(value: unknown, field: string): string {
    if (typeof value !== "string" || !EXACT_VERSION.test(value)) {
        throw new CliError(
            "E_USAGE",
            `CLI managed-runtime metadata field ${field} must be an exact major.minor.patch version; received ${JSON.stringify(value)}.`,
            2,
        );
    }
    return value;
}

function exactVersionWithPrerelease(value: unknown, field: string): string {
    if (
        typeof value !== "string"
        || (!EXACT_VERSION.test(value) && !EXACT_PRERELEASE_VERSION.test(value))
    ) {
        throw new CliError(
            "E_USAGE",
            `CLI managed-runtime metadata field ${field} must be an exact version, optionally with a prerelease suffix; received ${JSON.stringify(value)}.`,
            2,
        );
    }
    return value;
}

export function readManagedRuntimeRelease(): ManagedRuntimeRelease {
    const packageJsonPath = resolveCliPackageJsonPath();
    const parsed = JSON.parse(fs.readFileSync(packageJsonPath, "utf8")) as CliPackageJsonShape;
    const raw = parsed.satoriManagedRuntime;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw new CliError("E_USAGE", `CLI package metadata at ${packageJsonPath} has no satoriManagedRuntime contract.`, 2);
    }
    const release = raw as Record<string, unknown>;
    const lateOnRaw = release.lateOn;
    if (!lateOnRaw || typeof lateOnRaw !== "object" || Array.isArray(lateOnRaw)) {
        throw new CliError("E_USAGE", "CLI managed-runtime metadata has no LateOn runtime contract.", 2);
    }
    const lateOn = lateOnRaw as Record<string, unknown>;
    return Object.freeze({
        mcp: exactVersion(release.mcp, "mcp"),
        core: exactVersion(release.core, "core"),
        cbmExtractors: exactVersion(release.cbmExtractors, "cbmExtractors"),
        languageRuntime: exactVersion(release.languageRuntime, "languageRuntime"),
        nativeLinuxX64: exactVersion(release.nativeLinuxX64, "nativeLinuxX64"),
        nativeLinuxArm64: exactVersion(release.nativeLinuxArm64, "nativeLinuxArm64"),
        oxcParser: exactVersion(release.oxcParser, "oxcParser"),
        typescript: exactVersionWithPrerelease(release.typescript, "typescript"),
        lateOn: Object.freeze({
            tokenizers: exactVersion(lateOn.tokenizers, "lateOn.tokenizers"),
            onnxruntimeNode: exactVersion(lateOn.onnxruntimeNode, "lateOn.onnxruntimeNode"),
        }),
    });
}

export function resolveManagedPackageSpecifier(): string {
    return `${MANAGED_PACKAGE_NAME}@${readManagedRuntimeRelease().mcp}`;
}

export function resolveManagedCoreSpecifier(): string {
    return `${CORE_PACKAGE_NAME}@${readManagedRuntimeRelease().core}`;
}

export function resolveManagedCbmExtractorsSpecifier(): string {
    return `${CBM_EXTRACTORS_PACKAGE_NAME}@${readManagedRuntimeRelease().cbmExtractors}`;
}

export function resolveManagedLanguageRuntimeSpecifier(): string {
    return `${LANGUAGE_RUNTIME_PACKAGE_NAME}@${readManagedRuntimeRelease().languageRuntime}`;
}

export function resolveManagedNativeLinuxX64Specifier(): string {
    return `${NATIVE_LINUX_X64_PACKAGE_NAME}@${readManagedRuntimeRelease().nativeLinuxX64}`;
}

export function resolveManagedNativeLinuxArm64Specifier(): string {
    return `${NATIVE_LINUX_ARM64_PACKAGE_NAME}@${readManagedRuntimeRelease().nativeLinuxArm64}`;
}
