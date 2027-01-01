import { writeQueryAssetFixture } from "./test-fixtures/query-asset.js";
import { writeValidLanguageRuntimeAssets, writeValidSplitCbmAssets } from "./test-fixtures/split-cbm-assets.js";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { CliError } from "./errors.js";
import {
    managedRuntimeClosureMatches,
    resolveManagedRuntimeDependencyClosure,
    resolveManagedRuntimeInstallTargets,
    resolveOxcParserNativePackage,
    resolveSatoriNativePackage,
    resolveTypeScriptNativePackage,
    verifyManagedRuntimeDependencyClosure,
    writeManagedRuntimeClosureManifest,
} from "./managed-runtime-closure.js";

const corePackageJsonPath = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
    "..",
    "core",
    "package.json",
);
const corePackageJson = JSON.parse(fs.readFileSync(corePackageJsonPath, "utf8")) as {
    dependencies?: Record<string, string>;
};
const oxcParserVersion = corePackageJson.dependencies?.["oxc-parser"];
const oxcParserPackageJsonPath = createRequire(corePackageJsonPath).resolve("oxc-parser/package.json");
const oxcParserPackageJson = JSON.parse(fs.readFileSync(oxcParserPackageJsonPath, "utf8")) as {
    optionalDependencies?: Record<string, string>;
};
const typeScriptVersion = corePackageJson.dependencies?.["typescript"];
const typeScriptPackageJsonPath = createRequire(corePackageJsonPath).resolve("typescript/package.json");
const typeScriptPackageJson = JSON.parse(fs.readFileSync(typeScriptPackageJsonPath, "utf8")) as {
    optionalDependencies?: Record<string, string>;
};
// Derived from the independent asset package manifest so an asset patch bump
// does not silently stale this expectation.
const cbmExtractorsVersion = (JSON.parse(fs.readFileSync(path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
    "..",
    "cbm-extractors",
    "package.json",
), "utf8")) as { version: string }).version;
const languageRuntimeVersion = (JSON.parse(fs.readFileSync(path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
    "..",
    "language-runtime",
    "package.json",
), "utf8")) as { version: string }).version;
const nativeLinuxX64Version = (JSON.parse(fs.readFileSync(path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
    "..",
    "native-linux-x64",
    "package.json",
), "utf8")) as { version: string }).version;
const nativeLinuxArm64Version = (JSON.parse(fs.readFileSync(path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
    "..",
    "native-linux-arm64",
    "package.json",
), "utf8")) as { version: string }).version;

test("resolves the exact pinned oxc-parser native binding for the host platform", () => {
    assert.equal(
        resolveOxcParserNativePackage({
            vectorStore: "Native",
            platform: "linux",
            architecture: "x64",
            libc: "gnu",
        }),
        `@oxc-parser/binding-linux-x64-gnu@${oxcParserVersion}`,
    );
    assert.equal(
        resolveOxcParserNativePackage({
            vectorStore: "Native",
            platform: "darwin",
            architecture: "arm64",
        }),
        `@oxc-parser/binding-darwin-arm64@${oxcParserVersion}`,
    );
    assert.equal(
        resolveOxcParserNativePackage({
            vectorStore: "Native",
            platform: "win32",
            architecture: "x64",
        }),
        `@oxc-parser/binding-win32-x64-msvc@${oxcParserVersion}`,
    );
});

test("mapped Oxc native packages match the upstream optional dependency metadata", () => {
    const cases = [
        ["linux", "x64", "gnu", "@oxc-parser/binding-linux-x64-gnu"],
        ["linux", "arm64", "musl", "@oxc-parser/binding-linux-arm64-musl"],
        ["darwin", "arm64", undefined, "@oxc-parser/binding-darwin-arm64"],
        ["darwin", "x64", undefined, "@oxc-parser/binding-darwin-x64"],
        ["win32", "x64", undefined, "@oxc-parser/binding-win32-x64-msvc"],
    ] as const;
    for (const [platform, architecture, libc, packageName] of cases) {
        const specifier = resolveOxcParserNativePackage({
            vectorStore: "Native",
            platform,
            architecture,
            ...(libc ? { libc } : {}),
        });
        assert.equal(specifier, `${packageName}@${oxcParserVersion}`);
        assert.equal(oxcParserPackageJson.optionalDependencies?.[packageName], oxcParserVersion);
    }
});

test("rejects a platform without a published oxc-parser native binding", () => {
    assert.throws(
        () => resolveOxcParserNativePackage({
            vectorStore: "Native",
            platform: "linux",
            architecture: "s390x",
            libc: "gnu",
        }),
        (error: unknown) => (
            error instanceof CliError
            && error.token === "E_USAGE"
            && /unsupported on linux\/s390x\/gnu/.test(error.message)
        ),
    );
});

test("resolves the exact host-native TypeScript compiler for the host platform", () => {
    assert.equal(
        resolveTypeScriptNativePackage({
            vectorStore: "Native",
            platform: "linux",
            architecture: "x64",
            libc: "gnu",
        }),
        `@typescript/typescript-linux-x64@${typeScriptVersion}`,
    );
    assert.equal(
        resolveTypeScriptNativePackage({
            vectorStore: "Native",
            platform: "darwin",
            architecture: "arm64",
        }),
        `@typescript/typescript-darwin-arm64@${typeScriptVersion}`,
    );
    assert.equal(
        resolveTypeScriptNativePackage({
            vectorStore: "Native",
            platform: "win32",
            architecture: "x64",
        }),
        `@typescript/typescript-win32-x64@${typeScriptVersion}`,
    );
});

test("mapped TypeScript compiler packages match the upstream optional dependency metadata", () => {
    const cases = [
        ["linux", "x64", "gnu", "@typescript/typescript-linux-x64"],
        ["linux", "x64", "musl", "@typescript/typescript-linux-x64"],
        ["linux", "arm64", "gnu", "@typescript/typescript-linux-arm64"],
        ["darwin", "arm64", undefined, "@typescript/typescript-darwin-arm64"],
        ["darwin", "x64", undefined, "@typescript/typescript-darwin-x64"],
        ["win32", "x64", undefined, "@typescript/typescript-win32-x64"],
    ] as const;
    for (const [platform, architecture, libc, packageName] of cases) {
        const specifier = resolveTypeScriptNativePackage({
            vectorStore: "Native",
            platform,
            architecture,
            ...(libc ? { libc } : {}),
        });
        assert.equal(specifier, `${packageName}@${typeScriptVersion}`);
        assert.equal(typeScriptPackageJson.optionalDependencies?.[packageName], typeScriptVersion);
    }
});

test("rejects a host without a managed TypeScript compiler target", () => {
    assert.throws(
        () => resolveTypeScriptNativePackage({
            vectorStore: "Native",
            platform: "linux",
            architecture: "s390x",
        }),
        (error: unknown) => (
            error instanceof CliError
            && error.token === "E_USAGE"
            && /unsupported on linux\/s390x/.test(error.message)
        ),
    );
});

test("runtime closure manifest pins formatVersion 9, rejects Milvus, LanceDB, and stale manifests, and drives install targets", () => {
    const runtimeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "satori-runtime-closure-"));
    try {
        const nativeClosure = {
            vectorStore: "Native" as const,
            platform: "linux" as const,
            architecture: "x64",
            libc: "gnu" as const,
        };
        assert.equal(managedRuntimeClosureMatches(runtimeRoot, nativeClosure), false);
        assert.throws(
            () => resolveManagedRuntimeDependencyClosure({
                ...nativeClosure,
                vectorStore: "Milvus" as unknown as "Native",
            }),
            /Unsupported managed runtime vector store/,
        );
        assert.throws(
            () => resolveManagedRuntimeDependencyClosure({
                ...nativeClosure,
                vectorStore: "LanceDB" as unknown as "Native",
            }),
            /Unsupported managed runtime vector store/,
        );

        const resolved = resolveManagedRuntimeDependencyClosure(nativeClosure);
        assert.deepEqual(
            resolveManagedRuntimeInstallTargets("@satori-code/mcp@0.18.0", nativeClosure),
            ["@satori-code/mcp@0.18.0", ...resolved.nativeInstallTargets],
        );

        writeManagedRuntimeClosureManifest(runtimeRoot, nativeClosure);
        assert.equal(managedRuntimeClosureMatches(runtimeRoot, nativeClosure), true);
    } finally {
        fs.rmSync(runtimeRoot, { recursive: true, force: true });
    }
});

test("closure identity pins the oxc-parser native binding and verifies candidate dependencies", () => {
    const runtimeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "satori-runtime-closure-oxc-"));
    try {
        const closure = {
            vectorStore: "Native" as const,
            platform: "linux" as const,
            architecture: "x64",
            libc: "gnu" as const,
        };
        writeManagedRuntimeClosureManifest(runtimeRoot, closure);
        const manifest = JSON.parse(fs.readFileSync(path.join(runtimeRoot, ".satori-runtime-closure.json"), "utf8"));
        assert.equal(manifest.formatVersion, 9);
        assert.equal(manifest.cbmExtractorsPackage, `@satori-code/cbm-extractors@${cbmExtractorsVersion}`);
        assert.equal(manifest.languageRuntimePackage, `@satori-code/language-runtime@${languageRuntimeVersion}`);
        assert.equal(manifest.satoriNativePackage, `@satori-code/native-linux-x64@${nativeLinuxX64Version}`);
        assert.equal(manifest.vectorStore, "Native");
        assert.equal("lanceDbNativePackage" in manifest, false);
        assert.equal(manifest.oxcParserNativePackage, `@oxc-parser/binding-linux-x64-gnu@${oxcParserVersion}`);
        assert.equal(manifest.typeScriptNativePackage, `@typescript/typescript-linux-x64@${typeScriptVersion}`);
        assert.equal(manifest.tokenizersPackage, "@huggingface/tokenizers@0.2.0");
        assert.equal(manifest.onnxruntimeNodePackage, "onnxruntime-node@1.30.0");
        assert.equal("lateOnNativePackages" in manifest, false);
        assert.equal(managedRuntimeClosureMatches(runtimeRoot, closure), true);

        // Preflight dependency verification rejects incomplete, version-mismatched, and retired-SDK candidates.
        const mcpEntry = path.join(runtimeRoot, "node_modules", "@satori-code", "mcp", "dist", "index.js");
        fs.mkdirSync(path.dirname(mcpEntry), { recursive: true });
        fs.writeFileSync(mcpEntry, "");
        assert.throws(
            () => verifyManagedRuntimeDependencyClosure(runtimeRoot, mcpEntry, closure),
            /missing required dependency/,
        );

        const resolved = resolveManagedRuntimeDependencyClosure(closure);
        writeQueryAssetFixture(runtimeRoot);
        for (const dep of resolved.expectedDependencies) {
            const pkgPath = path.join(runtimeRoot, "node_modules", ...dep.name.split("/"), "package.json");
            fs.mkdirSync(path.dirname(pkgPath), { recursive: true });
            fs.writeFileSync(pkgPath, JSON.stringify({ name: dep.name, version: dep.version }));
            fs.writeFileSync(path.join(path.dirname(pkgPath), "index.js"), "");
        }
        assert.doesNotThrow(() => verifyManagedRuntimeDependencyClosure(runtimeRoot, mcpEntry, closure));

        // Retired SDK presence (including @lancedb/lancedb) fails preflight.
        for (const retired of [
            { name: "openai", version: "7.0.0" },
            { name: "@lancedb/lancedb", version: "0.40.0" },
            { name: "@legacy/milvus2-sdk-node", version: "3.0.6" },
        ]) {
            const retiredPkg = path.join(runtimeRoot, "node_modules", ...retired.name.split("/"), "package.json");
            fs.mkdirSync(path.dirname(retiredPkg), { recursive: true });
            fs.writeFileSync(retiredPkg, JSON.stringify(retired));
            assert.throws(
                () => verifyManagedRuntimeDependencyClosure(runtimeRoot, mcpEntry, closure),
                new RegExp(`must not include retired dependency '${retired.name.replace("/", "\\/")}'`),
            );
            fs.rmSync(path.join(runtimeRoot, "node_modules", retired.name.split("/")[0]!), { recursive: true, force: true });
        }

        fs.writeFileSync(
            path.join(runtimeRoot, ".satori-runtime-closure.json"),
            JSON.stringify({ ...manifest, formatVersion: 5 }),
        );
        assert.equal(managedRuntimeClosureMatches(runtimeRoot, closure), false);

        fs.writeFileSync(
            path.join(runtimeRoot, ".satori-runtime-closure.json"),
            JSON.stringify({ ...manifest, typeScriptNativePackage: undefined }),
        );
        assert.equal(managedRuntimeClosureMatches(runtimeRoot, closure), false);
    } finally {
        fs.rmSync(runtimeRoot, { recursive: true, force: true });
    }
});

test("closure identity pins Linux arm64 GNU native packages without Sharp", () => {
    const runtimeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "satori-runtime-closure-arm64-"));
    try {
        const closure = {
            vectorStore: "Native" as const,
            platform: "linux" as const,
            architecture: "arm64",
            libc: "gnu" as const,
        };
        writeManagedRuntimeClosureManifest(runtimeRoot, closure);
        const manifest = JSON.parse(fs.readFileSync(path.join(runtimeRoot, ".satori-runtime-closure.json"), "utf8"));
        assert.equal(manifest.oxcParserNativePackage, `@oxc-parser/binding-linux-arm64-gnu@${oxcParserVersion}`);
        assert.equal(manifest.typeScriptNativePackage, `@typescript/typescript-linux-arm64@${typeScriptVersion}`);
        assert.equal(manifest.tokenizersPackage, "@huggingface/tokenizers@0.2.0");
        assert.equal(manifest.onnxruntimeNodePackage, "onnxruntime-node@1.30.0");
        assert.equal(manifest.satoriNativePackage, `@satori-code/native-linux-arm64@${nativeLinuxArm64Version}`);
        assert.equal("lateOnNativePackages" in manifest, false);
        assert.equal(managedRuntimeClosureMatches(runtimeRoot, closure), true);
        assert.equal(managedRuntimeClosureMatches(runtimeRoot, {
            ...closure,
            libc: "musl",
        }), false);
    } finally {
        fs.rmSync(runtimeRoot, { recursive: true, force: true });
    }
});

test("resolveSatoriNativePackage selects only the host Linux architecture", () => {
    assert.equal(
        resolveSatoriNativePackage({ platform: "linux", architecture: "x64" }),
        `@satori-code/native-linux-x64@${nativeLinuxX64Version}`,
    );
    assert.equal(
        resolveSatoriNativePackage({ platform: "linux", architecture: "arm64" }),
        `@satori-code/native-linux-arm64@${nativeLinuxArm64Version}`,
    );
    assert.throws(
        () => resolveSatoriNativePackage({ platform: "darwin", architecture: "arm64" }),
        (error: unknown) => error instanceof CliError && /unsupported on darwin\/arm64/.test(error.message),
    );
    // Glibc packages must never be selected on musl hosts.
    for (const architecture of ["x64", "arm64"]) {
        assert.throws(
            () => resolveSatoriNativePackage({ platform: "linux", architecture, libc: "musl" }),
            (error: unknown) => error instanceof CliError
                && new RegExp(`unsupported on linux/${architecture}/musl`).test(error.message),
        );
    }
    assert.equal(
        resolveSatoriNativePackage({ platform: "linux", architecture: "arm64", libc: "gnu" }),
        `@satori-code/native-linux-arm64@${nativeLinuxArm64Version}`,
    );
});

test("split Core closure verification fails closed when cbm-extractors assets are missing", () => {
    const runtimeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "satori-runtime-closure-split-"));
    try {
        const closure = {
            vectorStore: "Native" as const,
            platform: "linux" as const,
            architecture: "x64",
            libc: "gnu" as const,
        };
        writeManagedRuntimeClosureManifest(runtimeRoot, closure);
        const mcpEntry = path.join(runtimeRoot, "node_modules", "@satori-code", "mcp", "dist", "index.js");
        fs.mkdirSync(path.dirname(mcpEntry), { recursive: true });
        fs.writeFileSync(mcpEntry, "");
        writeQueryAssetFixture(runtimeRoot);
        const corePackageJsonPath = path.join(
            runtimeRoot, "node_modules", "@satori-code", "core", "package.json",
        );
        fs.writeFileSync(corePackageJsonPath, JSON.stringify({
            name: "@satori-code/core",
            version: "0.0.0-test",
            dependencies: {
                "@satori-code/cbm-extractors": cbmExtractorsVersion,
                "@satori-code/language-runtime": languageRuntimeVersion,
            },
            optionalDependencies: {
                "@satori-code/native-linux-x64": nativeLinuxX64Version,
                "@satori-code/native-linux-arm64": nativeLinuxArm64Version,
            },
        }));
        const resolved = resolveManagedRuntimeDependencyClosure(closure);
        for (const dep of resolved.expectedDependencies) {
            const pkgPath = path.join(runtimeRoot, "node_modules", ...dep.name.split("/"), "package.json");
            fs.mkdirSync(path.dirname(pkgPath), { recursive: true });
            fs.writeFileSync(pkgPath, JSON.stringify({ name: dep.name, version: dep.version }));
            fs.writeFileSync(path.join(path.dirname(pkgPath), "index.js"), "");
        }
        writeValidLanguageRuntimeAssets(path.join(
            runtimeRoot, "node_modules", "@satori-code", "language-runtime",
        ));
        const cbmRoot = path.join(runtimeRoot, "node_modules", "@satori-code", "cbm-extractors");
        const cbmAssets = path.join(cbmRoot, "assets");
        // The split package is present but its assets are absent: fail closed.
        assert.throws(
            () => verifyManagedRuntimeDependencyClosure(runtimeRoot, mcpEntry, closure),
            /Split CBM extractor manifest is missing/,
        );
        // An empty manifest must not pass as an empty artifact loop.
        fs.mkdirSync(path.join(cbmAssets, "extended"), { recursive: true });
        fs.writeFileSync(path.join(cbmAssets, "manifest.json"), "{}");
        assert.throws(
            () => verifyManagedRuntimeDependencyClosure(runtimeRoot, mcpEntry, closure),
            /Split CBM extractor manifest is corrupt/,
        );
        writeValidSplitCbmAssets(cbmRoot);
        assert.doesNotThrow(() => verifyManagedRuntimeDependencyClosure(runtimeRoot, mcpEntry, closure));
    } finally {
        fs.rmSync(runtimeRoot, { recursive: true, force: true });
    }
});

test("split cbm-extractors resolves only from Core: nested valid beats wrong hoisted, and wrong nested or pin fails", () => {
    const runtimeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "satori-runtime-closure-split-nested-"));
    try {
        const closure = {
            vectorStore: "Native" as const,
            platform: "linux" as const,
            architecture: "x64",
            libc: "gnu" as const,
        };
        writeManagedRuntimeClosureManifest(runtimeRoot, closure);
        const mcpEntry = path.join(runtimeRoot, "node_modules", "@satori-code", "mcp", "dist", "index.js");
        fs.mkdirSync(path.dirname(mcpEntry), { recursive: true });
        fs.writeFileSync(mcpEntry, "");
        writeQueryAssetFixture(runtimeRoot);
        const coreRoot = path.join(runtimeRoot, "node_modules", "@satori-code", "core");
        const corePackageJsonPath = path.join(coreRoot, "package.json");
        const writeCoreManifest = (pin: string) => fs.writeFileSync(corePackageJsonPath, JSON.stringify({
            name: "@satori-code/core",
            version: "0.0.0-test",
            dependencies: { "@satori-code/cbm-extractors": pin },
        }));
        writeCoreManifest(cbmExtractorsVersion);
        const resolved = resolveManagedRuntimeDependencyClosure(closure);
        for (const dep of resolved.expectedDependencies) {
            if (dep.name === "@satori-code/cbm-extractors") continue;
            const pkgPath = path.join(runtimeRoot, "node_modules", ...dep.name.split("/"), "package.json");
            fs.mkdirSync(path.dirname(pkgPath), { recursive: true });
            fs.writeFileSync(pkgPath, JSON.stringify({ name: dep.name, version: dep.version }));
            fs.writeFileSync(path.join(path.dirname(pkgPath), "index.js"), "");
        }
        const writeCbmPackage = (packageRoot: string, version: string) => {
            fs.mkdirSync(packageRoot, { recursive: true });
            fs.writeFileSync(path.join(packageRoot, "package.json"), JSON.stringify({
                name: "@satori-code/cbm-extractors",
                version,
            }));
            fs.writeFileSync(path.join(packageRoot, "index.js"), "");
        };
        // Wrong hoisted copy at the runtime root, valid copy nested under Core.
        const hoistedRoot = path.join(runtimeRoot, "node_modules", "@satori-code", "cbm-extractors");
        writeCbmPackage(hoistedRoot, "9.9.9");
        const nestedRoot = path.join(coreRoot, "node_modules", "@satori-code", "cbm-extractors");
        writeCbmPackage(nestedRoot, cbmExtractorsVersion);
        writeValidSplitCbmAssets(nestedRoot);
        assert.doesNotThrow(() => verifyManagedRuntimeDependencyClosure(runtimeRoot, mcpEntry, closure));

        // Inverse: valid hoisted copy, wrong nested copy Core actually resolves.
        writeCbmPackage(hoistedRoot, cbmExtractorsVersion);
        writeValidSplitCbmAssets(hoistedRoot);
        writeCbmPackage(nestedRoot, "9.9.9");
        assert.throws(
            () => verifyManagedRuntimeDependencyClosure(runtimeRoot, mcpEntry, closure),
            /resolved version '9\.9\.9'/,
        );

        // Core's declared pin must match the managed pin even when the
        // installed nested copy is correct.
        writeCbmPackage(nestedRoot, cbmExtractorsVersion);
        writeCoreManifest("9.9.9");
        assert.throws(
            () => verifyManagedRuntimeDependencyClosure(runtimeRoot, mcpEntry, closure),
            /Core declares '@satori-code\/cbm-extractors@9\.9\.9'/,
        );
    } finally {
        fs.rmSync(runtimeRoot, { recursive: true, force: true });
    }
});
