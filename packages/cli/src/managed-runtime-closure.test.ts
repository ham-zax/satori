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
    resolveLanceDbNativePackage,
    resolveManagedRuntimeDependencyClosure,
    resolveManagedRuntimeInstallTargets,
    resolveOxcParserNativePackage,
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

test("resolves the exact WSL Linux GNU LanceDB native package", () => {
    assert.equal(
        resolveLanceDbNativePackage({
            vectorStore: "LanceDB",
            platform: "linux",
            architecture: "x64",
            libc: "gnu",
        }),
        "@lancedb/lancedb-linux-x64-gnu@0.40.0",
    );
});

test("resolves supported Linux musl and Windows architectures deterministically", () => {
    assert.equal(
        resolveLanceDbNativePackage({
            vectorStore: "LanceDB",
            platform: "linux",
            architecture: "arm64",
            libc: "musl",
        }),
        "@lancedb/lancedb-linux-arm64-musl@0.40.0",
    );
    assert.equal(
        resolveLanceDbNativePackage({
            vectorStore: "LanceDB",
            platform: "win32",
            architecture: "x64",
        }),
        "@lancedb/lancedb-win32-x64-msvc@0.40.0",
    );
});

test("rejects a platform without a published LanceDB native closure", () => {
    assert.throws(
        () => resolveLanceDbNativePackage({
            vectorStore: "LanceDB",
            platform: "darwin",
            architecture: "x64",
        }),
        (error: unknown) => (
            error instanceof CliError
            && error.token === "E_USAGE"
            && /unsupported on darwin\/x64/.test(error.message)
        ),
    );
});

test("resolves the exact pinned oxc-parser native binding for the host platform", () => {
    assert.equal(
        resolveOxcParserNativePackage({
            vectorStore: "LanceDB",
            platform: "linux",
            architecture: "x64",
            libc: "gnu",
        }),
        `@oxc-parser/binding-linux-x64-gnu@${oxcParserVersion}`,
    );
    assert.equal(
        resolveOxcParserNativePackage({
            vectorStore: "LanceDB",
            platform: "darwin",
            architecture: "arm64",
        }),
        `@oxc-parser/binding-darwin-arm64@${oxcParserVersion}`,
    );
    assert.equal(
        resolveOxcParserNativePackage({
            vectorStore: "LanceDB",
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
            vectorStore: "LanceDB",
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
            vectorStore: "LanceDB",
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
            vectorStore: "LanceDB",
            platform: "linux",
            architecture: "x64",
            libc: "gnu",
        }),
        `@typescript/typescript-linux-x64@${typeScriptVersion}`,
    );
    assert.equal(
        resolveTypeScriptNativePackage({
            vectorStore: "LanceDB",
            platform: "darwin",
            architecture: "arm64",
        }),
        `@typescript/typescript-darwin-arm64@${typeScriptVersion}`,
    );
    assert.equal(
        resolveTypeScriptNativePackage({
            vectorStore: "LanceDB",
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
            vectorStore: "LanceDB",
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
            vectorStore: "LanceDB",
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

test("runtime closure manifest pins formatVersion 5, rejects Milvus and stale manifests, and drives install targets", () => {
    const runtimeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "satori-runtime-closure-"));
    try {
        const lanceDbClosure = {
            vectorStore: "LanceDB" as const,
            platform: "linux" as const,
            architecture: "x64",
            libc: "gnu" as const,
        };
        assert.equal(managedRuntimeClosureMatches(runtimeRoot, lanceDbClosure), false);
        assert.throws(
            () => resolveManagedRuntimeDependencyClosure({
                ...lanceDbClosure,
                vectorStore: "Milvus" as unknown as "LanceDB",
            }),
            /Unsupported managed runtime vector store/,
        );

        const resolved = resolveManagedRuntimeDependencyClosure(lanceDbClosure);
        assert.deepEqual(
            resolveManagedRuntimeInstallTargets("@satori-code/mcp@0.18.0", lanceDbClosure),
            ["@satori-code/mcp@0.18.0", ...resolved.nativeInstallTargets],
        );

        writeManagedRuntimeClosureManifest(runtimeRoot, lanceDbClosure);
        assert.equal(managedRuntimeClosureMatches(runtimeRoot, lanceDbClosure), true);
    } finally {
        fs.rmSync(runtimeRoot, { recursive: true, force: true });
    }
});

test("closure identity pins the oxc-parser native binding and verifies candidate dependencies", () => {
    const runtimeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "satori-runtime-closure-oxc-"));
    try {
        const closure = {
            vectorStore: "LanceDB" as const,
            platform: "linux" as const,
            architecture: "x64",
            libc: "gnu" as const,
        };
        writeManagedRuntimeClosureManifest(runtimeRoot, closure);
        const manifest = JSON.parse(fs.readFileSync(path.join(runtimeRoot, ".satori-runtime-closure.json"), "utf8"));
        assert.equal(manifest.formatVersion, 5);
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
        for (const dep of resolved.expectedDependencies) {
            const pkgPath = path.join(runtimeRoot, "node_modules", ...dep.name.split("/"), "package.json");
            fs.mkdirSync(path.dirname(pkgPath), { recursive: true });
            fs.writeFileSync(pkgPath, JSON.stringify({ name: dep.name, version: dep.version }));
            fs.writeFileSync(path.join(path.dirname(pkgPath), "index.js"), "");
        }
        assert.doesNotThrow(() => verifyManagedRuntimeDependencyClosure(runtimeRoot, mcpEntry, closure));

        // Retired SDK presence fails preflight.
        const retiredPkg = path.join(runtimeRoot, "node_modules", "openai", "package.json");
        fs.mkdirSync(path.dirname(retiredPkg), { recursive: true });
        fs.writeFileSync(retiredPkg, JSON.stringify({ name: "openai", version: "7.0.0" }));
        assert.throws(
            () => verifyManagedRuntimeDependencyClosure(runtimeRoot, mcpEntry, closure),
            /must not include retired dependency 'openai'/,
        );
        fs.rmSync(path.join(runtimeRoot, "node_modules", "openai"), { recursive: true, force: true });

        fs.writeFileSync(
            path.join(runtimeRoot, ".satori-runtime-closure.json"),
            JSON.stringify({ ...manifest, formatVersion: 4 }),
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
            vectorStore: "LanceDB" as const,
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
