import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { CliError } from "./errors.js";
import type { InstallVectorStore } from "./args.js";
import {
    CBM_EXTRACTORS_PACKAGE_NAME,
    readManagedRuntimeRelease,
    resolveManagedCbmExtractorsSpecifier,
} from "./managed-package.js";
import { validateSplitCbmExtractorAssets } from "./cbm-extractor-store.js";

const OXC_PARSER_NATIVE_PACKAGES = new Map<string, string>([
    ["darwin-arm64-", "@oxc-parser/binding-darwin-arm64"],
    ["darwin-x64-", "@oxc-parser/binding-darwin-x64"],
    ["linux-arm64-gnu", "@oxc-parser/binding-linux-arm64-gnu"],
    ["linux-arm64-musl", "@oxc-parser/binding-linux-arm64-musl"],
    ["linux-x64-gnu", "@oxc-parser/binding-linux-x64-gnu"],
    ["linux-x64-musl", "@oxc-parser/binding-linux-x64-musl"],
    ["win32-arm64-", "@oxc-parser/binding-win32-arm64-msvc"],
    ["win32-ia32-", "@oxc-parser/binding-win32-ia32-msvc"],
    ["win32-x64-", "@oxc-parser/binding-win32-x64-msvc"],
]);
// TypeScript 7 ships its compiler as a host-native optional dependency and
// resolves it upward from the installed `typescript` package. The managed
// runtime installs with --omit=optional, so every host needs its exact
// platform package installed beside the MCP runtime or semantic analysis fails
// with "Unable to resolve @typescript/typescript-<platform>-<arch>".
const TYPESCRIPT_NATIVE_PACKAGES = new Map<string, string>([
    ["darwin-arm64-", "@typescript/typescript-darwin-arm64"],
    ["darwin-x64-", "@typescript/typescript-darwin-x64"],
    ["linux-arm64-", "@typescript/typescript-linux-arm64"],
    ["linux-x64-", "@typescript/typescript-linux-x64"],
    ["win32-arm64-", "@typescript/typescript-win32-arm64"],
    ["win32-x64-", "@typescript/typescript-win32-x64"],
]);
const MANAGED_RUNTIME_CLOSURE_FILE = ".satori-runtime-closure.json";

export const RETIRED_MANAGED_RUNTIME_PACKAGES = Object.freeze([
    "@huggingface/transformers",
    "sharp",
    "onnxruntime-web",
    "openai",
    "@google/genai",
    "voyageai",
    "@removed:provider/milvus2-sdk-node",
    "@lancedb/lancedb",
    "apache-arrow",
] as const);

export interface ManagedRuntimeClosure {
    readonly vectorStore?: InstallVectorStore;
    readonly platform?: NodeJS.Platform;
    readonly architecture?: string;
    readonly libc?: "gnu" | "musl";
}

export type ManagedRuntimeClosureIdentity = Readonly<{
    // Format 6 retires LanceDB native package entries and uses Core's built-in
    // native vector runtime. Format 7 additionally pins the split
    // @satori-code/cbm-extractors package. Older manifests fail closed so
    // legacy runtimes are never reused.
    formatVersion: 7;
    omitOptional: true;
    vectorStore: "Native";
    oxcParserNativePackage: string;
    typeScriptNativePackage: string;
    tokenizersPackage: string;
    onnxruntimeNodePackage: string;
    cbmExtractorsPackage: string;
}>;

export type ManagedRuntimePackageRequirement = Readonly<{
    name: string;
    version: string;
    specifier: string;
}>;

export type ResolvedManagedRuntimeDependencyClosure = Readonly<{
    identity: ManagedRuntimeClosureIdentity;
    nativeInstallTargets: readonly string[];
    expectedDependencies: readonly ManagedRuntimePackageRequirement[];
}>;

function parsePinnedPackageSpecifier(specifier: string): ManagedRuntimePackageRequirement {
    const atIndex = specifier.lastIndexOf("@");
    if (atIndex <= 0 || atIndex === specifier.length - 1) {
        throw new CliError("E_USAGE", `Invalid pinned package specifier: ${specifier}.`, 2);
    }
    return Object.freeze({
        name: specifier.slice(0, atIndex),
        version: specifier.slice(atIndex + 1),
        specifier,
    });
}

function readManagedOxcParserVersion(): string {
    return readManagedRuntimeRelease().oxcParser;
}

function readManagedTypeScriptVersion(): string {
    return readManagedRuntimeRelease().typescript;
}

export function detectLinuxLibc(): "gnu" | "musl" {
    if (process.platform !== "linux") {
        return "gnu";
    }
    try {
        const report = process.report?.getReport() as {
            header?: { glibcVersionRuntime?: unknown };
        } | undefined;
        return typeof report?.header?.glibcVersionRuntime === "string" ? "gnu" : "musl";
    } catch {
        return "gnu";
    }
}

export function resolveOxcParserNativePackage(
    closure: ManagedRuntimeClosure = {},
): string {
    const platform = closure.platform ?? process.platform;
    const architecture = closure.architecture ?? process.arch;
    const libc = closure.libc ?? detectLinuxLibc();
    const platformKey = `${platform}-${architecture}-${platform === "linux" ? libc : ""}`;
    const packageName = OXC_PARSER_NATIVE_PACKAGES.get(platformKey);
    if (!packageName) {
        throw new CliError(
            "E_USAGE",
            `The Satori managed runtime is unsupported on ${platform}/${architecture}${platform === "linux" ? `/${libc}` : ""}.`,
            2,
        );
    }
    return `${packageName}@${readManagedOxcParserVersion()}`;
}

export function resolveTypeScriptNativePackage(
    closure: ManagedRuntimeClosure = {},
): string {
    const platform = closure.platform ?? process.platform;
    const architecture = closure.architecture ?? process.arch;
    const packageName = TYPESCRIPT_NATIVE_PACKAGES.get(`${platform}-${architecture}-`);
    if (!packageName) {
        throw new CliError(
            "E_USAGE",
            `The Satori managed runtime is unsupported on ${platform}/${architecture}: no managed TypeScript compiler target exists for this host.`,
            2,
        );
    }
    return `${packageName}@${readManagedTypeScriptVersion()}`;
}

/**
 * Authoritative managed dependency selection for install, upgrade, reuse, and preflight.
 */
export function resolveManagedRuntimeDependencyClosure(
    closure: ManagedRuntimeClosure = {},
): ResolvedManagedRuntimeDependencyClosure {
    if (closure.vectorStore !== undefined && closure.vectorStore !== "Native") {
        throw new CliError(
            "E_USAGE",
            `Unsupported managed runtime vector store '${String(closure.vectorStore)}'. Expected Native.`,
            2,
        );
    }
    const release = readManagedRuntimeRelease();
    const oxcParserNativePackage = resolveOxcParserNativePackage(closure);
    const typeScriptNativePackage = resolveTypeScriptNativePackage(closure);
    const tokenizersPackage = `@huggingface/tokenizers@${release.lateOn.tokenizers}`;
    const onnxruntimeNodePackage = `onnxruntime-node@${release.lateOn.onnxruntimeNode}`;
    const cbmExtractorsPackage = resolveManagedCbmExtractorsSpecifier();
    const nativeInstallTargets = Object.freeze([
        oxcParserNativePackage,
        typeScriptNativePackage,
    ]);
    const identity: ManagedRuntimeClosureIdentity = Object.freeze({
        formatVersion: 7,
        omitOptional: true,
        vectorStore: "Native",
        oxcParserNativePackage,
        typeScriptNativePackage,
        tokenizersPackage,
        onnxruntimeNodePackage,
        cbmExtractorsPackage,
    });
    const expectedDependencies = Object.freeze([
        parsePinnedPackageSpecifier(oxcParserNativePackage),
        parsePinnedPackageSpecifier(typeScriptNativePackage),
        parsePinnedPackageSpecifier(tokenizersPackage),
        parsePinnedPackageSpecifier(onnxruntimeNodePackage),
        parsePinnedPackageSpecifier(cbmExtractorsPackage),
    ]);
    return Object.freeze({
        identity,
        nativeInstallTargets,
        expectedDependencies,
    });
}

export function resolveManagedRuntimeInstallTargets(
    packageSpecifier: string,
    closure: ManagedRuntimeClosure = {},
): readonly string[] {
    const resolved = resolveManagedRuntimeDependencyClosure(closure);
    return Object.freeze([packageSpecifier, ...resolved.nativeInstallTargets]);
}

export function resolveManagedRuntimeClosureIdentity(
    closure: ManagedRuntimeClosure = {},
): ManagedRuntimeClosureIdentity {
    return resolveManagedRuntimeDependencyClosure(closure).identity;
}

function closureManifestPath(runtimeRoot: string): string {
    return path.join(runtimeRoot, MANAGED_RUNTIME_CLOSURE_FILE);
}

export function managedRuntimeClosureMatches(
    runtimeRoot: string,
    closure: ManagedRuntimeClosure = {},
): boolean {
    try {
        const actual = JSON.parse(
            fs.readFileSync(closureManifestPath(runtimeRoot), "utf8"),
        ) as unknown;
        const expected = resolveManagedRuntimeClosureIdentity(closure);
        return typeof actual === "object"
            && actual !== null
            && !Array.isArray(actual)
            && (actual as Record<string, unknown>).formatVersion === expected.formatVersion
            && (actual as Record<string, unknown>).omitOptional === expected.omitOptional
            && (actual as Record<string, unknown>).vectorStore === expected.vectorStore
            && (actual as Record<string, unknown>).oxcParserNativePackage
                === expected.oxcParserNativePackage
            && (actual as Record<string, unknown>).typeScriptNativePackage
                === expected.typeScriptNativePackage
            && (actual as Record<string, unknown>).tokenizersPackage
                === expected.tokenizersPackage
            && (actual as Record<string, unknown>).onnxruntimeNodePackage
                === expected.onnxruntimeNodePackage
            && (actual as Record<string, unknown>).cbmExtractorsPackage
                === expected.cbmExtractorsPackage;
    } catch {
        return false;
    }
}

export function writeManagedRuntimeClosureManifest(
    runtimeRoot: string,
    closure: ManagedRuntimeClosure = {},
): void {
    const manifestPath = closureManifestPath(runtimeRoot);
    const temporaryPath = `${manifestPath}.${process.pid}.tmp`;
    fs.writeFileSync(
        temporaryPath,
        `${JSON.stringify(resolveManagedRuntimeClosureIdentity(closure), null, 2)}\n`,
        { encoding: "utf8", mode: 0o600 },
    );
    fs.renameSync(temporaryPath, manifestPath);
}

function isPathInsideRoot(rootPath: string, candidatePath: string): boolean {
    try {
        const realRoot = fs.realpathSync(rootPath);
        const realCandidate = fs.realpathSync(candidatePath);
        const relative = path.relative(realRoot, realCandidate);
        return relative.length > 0
            && relative !== ".."
            && !relative.startsWith(`..${path.sep}`)
            && !path.isAbsolute(relative);
    } catch {
        return false;
    }
}

function collectCandidateNodeModulesDirs(
    runtimeRoot: string,
    fromEntry: string,
    packageName: string,
): string[] {
    const seen = new Set<string>();
    const dirs: string[] = [];
    const addDir = (dir: string): void => {
        const resolved = path.resolve(dir);
        if (!seen.has(resolved)) {
            seen.add(resolved);
            dirs.push(resolved);
        }
    };

    try {
        const requireFromEntry = createRequire(fromEntry);
        for (const lookupDir of requireFromEntry.resolve.paths(packageName) ?? []) {
            addDir(lookupDir);
        }
        try {
            const corePkgPath = requireFromEntry.resolve("@satori-code/core/package.json");
            if (isPathInsideRoot(runtimeRoot, corePkgPath)) {
                const requireFromCore = createRequire(corePkgPath);
                for (const lookupDir of requireFromCore.resolve.paths(packageName) ?? []) {
                    addDir(lookupDir);
                }
            }
        } catch {
            // Core may live at the standard runtimeRoot/node_modules location below.
        }
    } catch {
        // Fall through to standard runtimeRoot/node_modules lookups.
    }

    addDir(path.join(runtimeRoot, "node_modules"));
    addDir(path.join(runtimeRoot, "node_modules", "@satori-code", "mcp", "node_modules"));
    addDir(path.join(runtimeRoot, "node_modules", "@satori-code", "core", "node_modules"));
    return dirs;
}

function findInstalledPackageJson(
    runtimeRoot: string,
    fromEntry: string,
    packageName: string,
): { version: string; packageJsonPath: string } | null {
    try {
        const requireFromEntry = createRequire(fromEntry);
        const packageJsonPath = requireFromEntry.resolve(`${packageName}/package.json`);
        if (isPathInsideRoot(runtimeRoot, packageJsonPath)) {
            const parsed = JSON.parse(fs.readFileSync(packageJsonPath, "utf8")) as {
                name?: unknown;
                version?: unknown;
            };
            if (parsed.name === packageName && typeof parsed.version === "string") {
                return { version: parsed.version, packageJsonPath: fs.realpathSync(packageJsonPath) };
            }
        }
    } catch {
        // Fallback for packages whose exports map does not expose ./package.json
        // or that are nested under a workspace package's node_modules.
    }
    const packageSegments = packageName.split("/");
    for (const nodeModulesDir of collectCandidateNodeModulesDirs(runtimeRoot, fromEntry, packageName)) {
        const packageJsonPath = path.join(nodeModulesDir, ...packageSegments, "package.json");
        if (!fs.existsSync(packageJsonPath) || !isPathInsideRoot(runtimeRoot, packageJsonPath)) {
            continue;
        }
        try {
            const parsed = JSON.parse(fs.readFileSync(packageJsonPath, "utf8")) as {
                name?: unknown;
                version?: unknown;
            };
            if (parsed.name === packageName && typeof parsed.version === "string") {
                return { version: parsed.version, packageJsonPath: fs.realpathSync(packageJsonPath) };
            }
        } catch {
            continue;
        }
    }
    return null;
}

// LateOn imports both packages as ESM. A require() target or a copy nested
// under Core cannot establish that MCP can load the import target. Resolve
// both in one fresh Node process without executing candidate code.
function verifyEncoderImports(runtimeEntry: string, packages: Map<string, string>): void {
    const entries: string[] = JSON.parse(execFileSync(process.execPath, [
        "--input-type=module",
        "--eval",
        `import { fileURLToPath } from "node:url";
         console.log(JSON.stringify(process.argv.slice(1).map(name => fileURLToPath(import.meta.resolve(name)))));`,
        ...packages.keys(),
    ], {
        cwd: path.dirname(runtimeEntry),
        encoding: "utf8",
        env: { ...process.env, NODE_OPTIONS: undefined },
        stdio: "pipe",
    }));
    let index = 0;
    for (const [name, root] of packages) {
        // import.meta.resolve can return a URL even for a missing file.
        const entry = entries[index++];
        if (!entry || !isPathInsideRoot(root, entry) || !fs.statSync(entry).isFile()) {
            throw new Error(`Managed runtime cannot resolve the MCP import for '${name}' inside '${root}'.`);
        }
    }
}

/**
 * Preflight dependency verification driven by the single managed runtime closure.
 * Rejects incomplete, mismatched, or retired-SDK candidates before activation.
 */
export function verifyManagedRuntimeDependencyClosure(
    runtimeRoot: string,
    runtimeEntry: string,
    closure: ManagedRuntimeClosure = {},
): void {
    const resolved = resolveManagedRuntimeDependencyClosure(closure);
    if (!managedRuntimeClosureMatches(runtimeRoot, closure)) {
        throw new Error(
            `Managed runtime closure manifest at '${runtimeRoot}' is missing or does not match the host target.`,
        );
    }
    const encoderPackages = new Map<string, string>();
    for (const dependency of resolved.expectedDependencies) {
        // The split extractor package is owned by Core's dependency root, not
        // by the MCP entry: a hoisted copy at the runtime root must never
        // shadow (or reject) the copy Core itself resolves. It is verified
        // from Core below.
        if (dependency.name === CBM_EXTRACTORS_PACKAGE_NAME) continue;
        const installed = findInstalledPackageJson(runtimeRoot, runtimeEntry, dependency.name);
        if (!installed) {
            throw new Error(
                `Managed runtime candidate at '${runtimeRoot}' is missing required dependency '${dependency.specifier}'.`,
            );
        }
        if (installed.version !== dependency.version) {
            throw new Error(
                `Managed runtime candidate dependency '${dependency.name}' resolved version '${installed.version}'; expected '${dependency.version}'.`,
            );
        }
        if (dependency.specifier === resolved.identity.tokenizersPackage
            || dependency.specifier === resolved.identity.onnxruntimeNodePackage) {
            encoderPackages.set(dependency.name, path.dirname(installed.packageJsonPath));
        }
    }
    for (const retiredPackage of RETIRED_MANAGED_RUNTIME_PACKAGES) {
        const installed = findInstalledPackageJson(runtimeRoot, runtimeEntry, retiredPackage);
        if (installed) {
            throw new Error(
                `Managed runtime candidate at '${runtimeRoot}' must not include retired dependency '${retiredPackage}' (${installed.packageJsonPath}).`,
            );
        }
    }
    // The query engine ships inside Core, outside npm's host dependency list.
    const core = findInstalledPackageJson(runtimeRoot, runtimeEntry, "@satori-code/core");
    if (!core) throw new Error("Managed runtime is missing required dependency '@satori-code/core'.");
    const root = path.dirname(core.packageJsonPath);
    // Split Core layouts carry their CBM extractors in a sibling package that
    // Core resolves itself. Verify that exact package from Core's own
    // dependency root and fail closed when it is missing or corrupt. A legacy
    // Core without the dependency keeps its bundled-asset layout.
    const coreManifest = JSON.parse(fs.readFileSync(core.packageJsonPath, "utf8")) as {
        dependencies?: Record<string, string>;
    };
    if (Object.hasOwn(coreManifest.dependencies ?? {}, CBM_EXTRACTORS_PACKAGE_NAME)) {
        const expectedCbmVersion = readManagedRuntimeRelease().cbmExtractors;
        const declaredCbmPin = coreManifest.dependencies?.[CBM_EXTRACTORS_PACKAGE_NAME];
        if (declaredCbmPin !== expectedCbmVersion) {
            throw new Error(
                `Managed runtime candidate Core declares '${CBM_EXTRACTORS_PACKAGE_NAME}@${String(declaredCbmPin)}'; expected '${CBM_EXTRACTORS_PACKAGE_NAME}@${expectedCbmVersion}'.`,
            );
        }
        let cbmPackageJsonPath: string;
        try {
            cbmPackageJsonPath = createRequire(core.packageJsonPath)
                .resolve(`${CBM_EXTRACTORS_PACKAGE_NAME}/package.json`);
        } catch (error) {
            throw new Error(
                `Managed runtime candidate is missing required dependency '${CBM_EXTRACTORS_PACKAGE_NAME}@${expectedCbmVersion}' resolvable from Core.`,
                { cause: error },
            );
        }
        if (!isPathInsideRoot(runtimeRoot, cbmPackageJsonPath)) {
            throw new Error(
                `Managed runtime candidate resolved '${CBM_EXTRACTORS_PACKAGE_NAME}' outside the runtime closure (${cbmPackageJsonPath}).`,
            );
        }
        const cbmManifest = JSON.parse(fs.readFileSync(cbmPackageJsonPath, "utf8")) as {
            name?: unknown;
            version?: unknown;
        };
        if (cbmManifest.name !== CBM_EXTRACTORS_PACKAGE_NAME || cbmManifest.version !== expectedCbmVersion) {
            throw new Error(
                `Managed runtime candidate dependency '${CBM_EXTRACTORS_PACKAGE_NAME}' resolved version '${String(cbmManifest.version)}'; expected '${expectedCbmVersion}'.`,
            );
        }
        const cbmAssets = path.join(path.dirname(cbmPackageJsonPath), "assets");
        validateSplitCbmExtractorAssets(cbmAssets);
    }
    const asset = path.join(root, "assets", "local-query", (closure.platform ?? process.platform)
        + "-" + (closure.architecture ?? process.arch));
    const executable = path.join(asset, "query");
    const manifest = path.join(asset, "manifest.json");
    if (!isPathInsideRoot(root, executable) || !isPathInsideRoot(root, manifest)
        || !fs.lstatSync(executable).isFile() || !fs.lstatSync(manifest).isFile()
        || createHash("sha256").update(fs.readFileSync(executable)).digest("hex")
            !== JSON.parse(fs.readFileSync(manifest, "utf8")).sha256) {
        throw new Error("Managed native query engine is missing or corrupt.");
    }
    verifyEncoderImports(runtimeEntry, encoderPackages);
}

/**
 * Single authoritative boolean predicate for reuse, upgrade up-to-date checks,
 * and unchanged reranker checks. Delegates directly to
 * `verifyManagedRuntimeDependencyClosure` so all lifecycle owners agree.
 */
export function isManagedRuntimeDependencyClosureValid(
    runtimeRoot: string,
    runtimeEntry: string,
    closure: ManagedRuntimeClosure = {},
): boolean {
    try {
        verifyManagedRuntimeDependencyClosure(runtimeRoot, runtimeEntry, closure);
        return true;
    } catch {
        return false;
    }
}
