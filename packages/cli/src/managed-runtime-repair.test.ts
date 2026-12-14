import { writeQueryAssetFixture } from "./test-fixtures/query-asset.js";
import { writeValidLanguageRuntimeAssets, writeValidSplitCbmAssets } from "./test-fixtures/split-cbm-assets.js";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { executeInstallCommand } from "./install.js";
import { findReusableManagedRuntime } from "./install-application.js";
import { executeManagedRuntimeUpgrade } from "./runtime-upgrade.js";
import { executeManagedRerankerCommand } from "./runtime-reranker.js";
import {
    resolveManagedRuntimeDependencyClosure,
    verifyManagedRuntimeDependencyClosure,
    writeManagedRuntimeClosureManifest,
    type ManagedRuntimeClosure,
} from "./managed-runtime-closure.js";
import { buildLauncherScript, parseManagedLauncherDescriptor } from "./managed-launcher-script.mjs";
import { readManagedRuntimeRelease } from "./managed-package.js";
import { pruneManagedRuntimeStore } from "./managed-runtime-store.js";
import { SATORI_MANAGED_RUNTIME_LEASE_VERSION, POTION_DIMENSION, POTION_MODEL_ID } from "./local-runtime-contract.js";
import { loadAcquisitionAuthority } from "./lateon-model-store.js";
import { writeLateOnAcquisitionFixture } from "./test-fixtures/lateon-fixture.js";

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const POTION_ASSETS_ROOT = path.resolve(PACKAGE_ROOT, "../mcp/assets/potion/linux-x64");
const MCP_VERSION = "6.1.0";
const CORE_VERSION = "3.0.0";
const MCP_SPECIFIER = `@satori-code/mcp@${MCP_VERSION}`;
const HOST_CLOSURE: ManagedRuntimeClosure = {
    vectorStore: "Native",
    platform: "linux",
    architecture: "x64",
    libc: "gnu",
};

function withTempHome(run: (homeDir: string) => Promise<void>): Promise<void> {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-runtime-repair-"));
    return run(homeDir).finally(() => fs.rmSync(homeDir, { recursive: true, force: true }));
}

function writeCompleteClosurePackages(
    runtimeRoot: string,
    closure: ManagedRuntimeClosure = HOST_CLOSURE,
    options: {
        mcpVersion?: string;
        coreVersion?: string;
        entryFile?: string;
        nestUnderMcp?: readonly string[];
    } = {},
): string {
    const mcpVersion = options.mcpVersion ?? MCP_VERSION;
    const coreVersion = options.coreVersion ?? CORE_VERSION;
    const entryFile = options.entryFile ?? "dist/index.js";
    const mcpRoot = path.join(runtimeRoot, "node_modules", "@satori-code", "mcp");
    const coreRoot = path.join(runtimeRoot, "node_modules", "@satori-code", "core");
    const entryPath = path.join(mcpRoot, entryFile);
    fs.mkdirSync(path.dirname(entryPath), { recursive: true });
    fs.mkdirSync(coreRoot, { recursive: true });
    fs.writeFileSync(path.join(mcpRoot, "package.json"), JSON.stringify({
        name: "@satori-code/mcp",
        version: mcpVersion,
        bin: { satori: entryFile },
    }, null, 2), "utf8");
    fs.writeFileSync(entryPath, "#!/usr/bin/env node\n", "utf8");
    const expectedByName = new Map(
        resolveManagedRuntimeDependencyClosure(closure).expectedDependencies.map((dep) => [dep.name, dep.version]),
    );
    fs.writeFileSync(path.join(coreRoot, "package.json"), JSON.stringify({
        name: "@satori-code/core",
        version: coreVersion,
        exports: { "./package.json": "./package.json" },
        dependencies: {
            "@satori-code/cbm-extractors": expectedByName.get("@satori-code/cbm-extractors"),
            "@satori-code/language-runtime": expectedByName.get("@satori-code/language-runtime"),
        },
        optionalDependencies: {
            "@satori-code/native-linux-x64": readManagedRuntimeRelease().nativeLinuxX64,
            "@satori-code/native-linux-arm64": readManagedRuntimeRelease().nativeLinuxArm64,
        },
    }, null, 2), "utf8");
    writeLateOnAcquisitionFixture(mcpRoot);
    const destPotionRoot = path.join(mcpRoot, "assets", "potion", "linux-x64");
    fs.mkdirSync(destPotionRoot, { recursive: true });
    fs.copyFileSync(path.join(POTION_ASSETS_ROOT, "manifest.json"), path.join(destPotionRoot, "manifest.json"));

    writeQueryAssetFixture(runtimeRoot);
    const nestedSet = new Set(options.nestUnderMcp ?? []);
    const resolved = resolveManagedRuntimeDependencyClosure(closure);
    for (const dep of resolved.expectedDependencies) {
        const baseNodeModules = nestedSet.has(dep.name)
            ? path.join(mcpRoot, "node_modules")
            : path.join(runtimeRoot, "node_modules");
        const depPkgPath = path.join(baseNodeModules, ...dep.name.split("/"), "package.json");
        fs.mkdirSync(path.dirname(depPkgPath), { recursive: true });
        // Simulate packages with restricted exports that do not export ./package.json.
        // The split extractor package is the exception: it exports ./package.json
        // and carries validated assets, exactly like the published package.
        const isCbmExtractors = dep.name === "@satori-code/cbm-extractors";
        const isLanguageRuntime = dep.name === "@satori-code/language-runtime";
        const isNativePackage = dep.name.startsWith("@satori-code/native-linux-");
        fs.writeFileSync(depPkgPath, JSON.stringify({
            name: dep.name,
            version: dep.version,
            exports: isCbmExtractors || isLanguageRuntime || isNativePackage
                ? { ".": "./index.js", "./package.json": "./package.json" }
                : { ".": "./index.js" },
        }, null, 2), "utf8");
        fs.writeFileSync(path.join(path.dirname(depPkgPath), "index.js"), "export {};\n", "utf8");
        if (isCbmExtractors) {
            writeValidSplitCbmAssets(path.dirname(depPkgPath));
        }
        if (isLanguageRuntime) {
            writeValidLanguageRuntimeAssets(path.dirname(depPkgPath));
        }
    }
    return entryPath;
}

function makeFakeInstaller(
    counters: { installs: number; prefixes: string[] },
    entryFile = "dist/repaired.js",
) {
    return ((_command: string, args: string[]) => {
        counters.installs += 1;
        const prefix = args[args.indexOf("--prefix") + 1]!;
        counters.prefixes.push(prefix);
        writeCompleteClosurePackages(prefix, HOST_CLOSURE, { entryFile });
        return "";
    }) as never;
}

function offlineManagedEnv(homeDir: string): Readonly<Record<string, string>> {
    return Object.freeze({
        SATORI_RUNTIME_PROFILE: "offline",
        VECTOR_STORE_PROVIDER: "Native",
        SATORI_VECTOR_PATH: path.join(homeDir, ".satori", "vector", "native"),
        EMBEDDING_PROVIDER: "Potion",
        EMBEDDING_MODEL: POTION_MODEL_ID,
        EMBEDDING_OUTPUT_DIMENSION: String(POTION_DIMENSION),
        POTION_HELPER_PATH: path.join(POTION_ASSETS_ROOT, "satori-potion"),
        POTION_MODEL_PATH: path.join(POTION_ASSETS_ROOT, "model"),
        SATORI_RERANKER_PROVIDER: "none",
    });
}

function writeActiveInstallation(homeDir: string, entryFile = "dist/index.js"): {
    runtimeRoot: string;
    entryPath: string;
    launcherPath: string;
} {
    const runtimeRoot = path.join(homeDir, ".satori", "mcp-runtime", `@satori-code-mcp@${MCP_VERSION}`);
    const entryPath = writeCompleteClosurePackages(runtimeRoot, HOST_CLOSURE, { entryFile });
    writeManagedRuntimeClosureManifest(runtimeRoot, HOST_CLOSURE);
    const launcherPath = path.join(homeDir, ".satori", "bin", "satori-mcp.js");
    fs.mkdirSync(path.dirname(launcherPath), { recursive: true });
    fs.writeFileSync(launcherPath, buildLauncherScript({
        command: process.execPath,
        args: [entryPath],
        managedEnv: offlineManagedEnv(homeDir),
        managedLauncherPath: launcherPath,
        managedRuntimeRoot: runtimeRoot,
    }), "utf8");
    return { runtimeRoot, entryPath, launcherPath };
}

test("valid installation is reused without reinstalling (including nested npm layout with restricted exports)", async () => {
    await withTempHome(async (homeDir) => {
        const runtimeRoot = path.join(homeDir, ".satori", "mcp-runtime", `@satori-code-mcp@${MCP_VERSION}`);
        const entryPath = writeCompleteClosurePackages(runtimeRoot, HOST_CLOSURE, {
            nestUnderMcp: ["@huggingface/tokenizers"],
        });
        writeManagedRuntimeClosureManifest(runtimeRoot, HOST_CLOSURE);

        assert.doesNotThrow(() => verifyManagedRuntimeDependencyClosure(runtimeRoot, entryPath, HOST_CLOSURE));
        const reusable = findReusableManagedRuntime(homeDir, MCP_SPECIFIER, CORE_VERSION, HOST_CLOSURE);
        assert.ok(reusable);
        assert.equal(reusable.runtimeRoot, runtimeRoot);
        assert.equal(reusable.newlyInstalled, false);
    });
});

test("findReusableManagedRuntime rejects every single missing required dependency, version mismatch, stale manifest, and retired SDK", async () => {
    const resolved = resolveManagedRuntimeDependencyClosure(HOST_CLOSURE);
    for (const dep of resolved.expectedDependencies) {
        await withTempHome(async (homeDir) => {
            const { runtimeRoot } = writeActiveInstallation(homeDir);
            fs.rmSync(path.join(runtimeRoot, "node_modules", ...dep.name.split("/")), { recursive: true, force: true });

            const reusable = findReusableManagedRuntime(homeDir, MCP_SPECIFIER, CORE_VERSION, HOST_CLOSURE);
            assert.equal(reusable, null, `damaged runtime missing ${dep.name} must not be reused`);
        });
    }

    // Incorrect dependency version
    await withTempHome(async (homeDir) => {
        const { runtimeRoot } = writeActiveInstallation(homeDir);
        const tokPkg = path.join(runtimeRoot, "node_modules", "@huggingface", "tokenizers", "package.json");
        fs.writeFileSync(tokPkg, JSON.stringify({ name: "@huggingface/tokenizers", version: "9.9.9" }), "utf8");
        assert.equal(findReusableManagedRuntime(homeDir, MCP_SPECIFIER, CORE_VERSION, HOST_CLOSURE), null);
    });

    // Stale or malformed closure manifest
    for (const raw of ["{not-json", JSON.stringify({ formatVersion: 4 }), JSON.stringify({ formatVersion: 5 })]) {
        await withTempHome(async (homeDir) => {
            const { runtimeRoot } = writeActiveInstallation(homeDir);
            fs.writeFileSync(path.join(runtimeRoot, ".satori-runtime-closure.json"), raw, "utf8");
            assert.equal(findReusableManagedRuntime(homeDir, MCP_SPECIFIER, CORE_VERSION, HOST_CLOSURE), null);
        });
    }

    // Retired SDK present (both hoisted and nested under core)
    for (const location of [
        ["node_modules", "openai"],
        ["node_modules", "@satori-code", "core", "node_modules", "@google", "genai"],
    ]) {
        await withTempHome(async (homeDir) => {
            const { runtimeRoot } = writeActiveInstallation(homeDir);
            const retiredDir = path.join(runtimeRoot, ...location);
            fs.mkdirSync(retiredDir, { recursive: true });
            fs.writeFileSync(path.join(retiredDir, "package.json"), JSON.stringify({
                name: location.at(-1) === "genai" ? "@google/genai" : "openai",
                version: "1.0.0",
            }), "utf8");
            assert.equal(findReusableManagedRuntime(homeDir, MCP_SPECIFIER, CORE_VERSION, HOST_CLOSURE), null);
        });
    }
});

test("ordinary reinstall repairs a damaged installation instead of reusing it", async () => {
    await withTempHome(async (homeDir) => {
        const { runtimeRoot, launcherPath } = writeActiveInstallation(homeDir, "dist/old.js");
        // Damage installation by removing @huggingface/tokenizers while keeping the matching manifest.
        fs.rmSync(path.join(runtimeRoot, "node_modules", "@huggingface", "tokenizers"), { recursive: true, force: true });

        const counters = { installs: 0, prefixes: [] as string[] };
        await executeInstallCommand({
            kind: "install",
            client: "codex",
            runtime: "offline",
            reranker: "none",
            dryRun: false,
        }, {
            homeDir,
            env: {},
            packageSpecifier: MCP_SPECIFIER,
            platform: "linux",
            architecture: "x64",
            libc: "gnu",
            potionModelPath: path.join(POTION_ASSETS_ROOT, "model"),
            lateOnAuthorityLoader: loadAcquisitionAuthority,
            execFileSyncImpl: makeFakeInstaller(counters, "dist/repaired.js"),
            preflightRunner: async () => ({ runtimeEnvironment: offlineManagedEnv(homeDir) }),
            preflightDependencies: {
                probeCandidateRuntime: async ({ runtimeRoot: candidateRoot, runtimeCommand, closure }) => {
                    assert.ok(candidateRoot && closure);
                    verifyManagedRuntimeDependencyClosure(candidateRoot, runtimeCommand.args[0], closure);
                },
            },
            terminateRunner: async () => ({
                action: "terminate", status: "not_running", stateRoot: path.join(homeDir, ".satori"),
                terminated: [], staleRecordCount: 0, unverifiedRecordCount: 0,
            }),
        });

        assert.equal(counters.installs, 1, "reinstall must install a fresh candidate when existing runtime is damaged");
        assert.notEqual(counters.prefixes[0], runtimeRoot);
        const descriptor = parseManagedLauncherDescriptor(fs.readFileSync(launcherPath, "utf8"));
        assert.match(descriptor.args[0], /dist\/repaired\.js$/);
    });
});

test("existing live runtime leases survive candidate replacement and pruning", async () => {
    await withTempHome(async (homeDir) => {
        const { runtimeRoot } = writeActiveInstallation(homeDir, "dist/old.js");
        const replacementRoot = path.join(homeDir, ".satori", "mcp-runtime", `@satori-code-mcp@${MCP_VERSION}.generation-new`);
        writeCompleteClosurePackages(replacementRoot, HOST_CLOSURE, { entryFile: "dist/repaired.js" });
        writeManagedRuntimeClosureManifest(replacementRoot, HOST_CLOSURE);

        const leaseHolder = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);"], { stdio: "ignore" });
        const leasePid = leaseHolder.pid!;
        const leaseDir = path.join(homeDir, ".satori", "mcp-runtime", ".leases");
        fs.mkdirSync(leaseDir, { recursive: true });
        const bootId = fs.existsSync("/proc/sys/kernel/random/boot_id")
            ? fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()
            : undefined;
        const statText = fs.existsSync(`/proc/${leasePid}/stat`)
            ? fs.readFileSync(`/proc/${leasePid}/stat`, "utf8")
            : "";
        const closeParen = statText.lastIndexOf(")");
        const processStartTime = closeParen !== -1
            ? statText.slice(closeParen + 2).trim().split(/\s+/)[19]
            : undefined;
        const leaseFile = path.join(leaseDir, `lease-${leasePid}.json`);
        fs.writeFileSync(leaseFile, JSON.stringify({
            formatVersion: SATORI_MANAGED_RUNTIME_LEASE_VERSION,
            leaseId: `lease-${leasePid}`,
            pid: leasePid,
            ...(bootId ? { bootId } : {}),
            ...(processStartTime ? { processStartTime } : {}),
            runtimeRoot,
            acquiredAt: new Date().toISOString(),
        }), "utf8");

        try {
            const pruneWhileLeased = pruneManagedRuntimeStore({
                homeDir,
                currentRuntimeRoot: replacementRoot,
            });
            assert.deepEqual(pruneWhileLeased.warnings, []);
            assert.equal(fs.existsSync(runtimeRoot), true, "actively leased generation must survive pruning");
            assert.equal(fs.existsSync(replacementRoot), true);
            assert.equal(fs.existsSync(leaseFile), true);
        } finally {
            leaseHolder.kill("SIGKILL");
        }
    });
});

async function checkTokenizerRepair(damage: (tokenizer: string, runtimeRoot: string, homeDir: string) => void): Promise<void> {
    await withTempHome(async (homeDir) => {
        const { runtimeRoot, launcherPath } = writeActiveInstallation(homeDir, "dist/old.js");
        damage(path.join(runtimeRoot, "node_modules", "@huggingface", "tokenizers"), runtimeRoot, homeDir);
        assert.equal(findReusableManagedRuntime(homeDir, MCP_SPECIFIER, CORE_VERSION, HOST_CLOSURE), null);

        const counters = { installs: 0, prefixes: [] as string[] };
        const result = await executeManagedRuntimeUpgrade({
            cliPackageSpecifier: "@satori-code/cli@1.0.0",
            cliVersion: "1.0.0",
            mcpPackageSpecifier: MCP_SPECIFIER,
            mcpVersion: MCP_VERSION,
            coreVersion: CORE_VERSION,
        }, {
            homeDir,
            env: {},
            platform: "linux",
            architecture: "x64",
            libc: "gnu",
            potionModelPath: path.join(POTION_ASSETS_ROOT, "model"),
            execFileSyncImpl: makeFakeInstaller(counters, "dist/repaired-upgrade.js"),
            preflightRunner: async () => ({ runtimeEnvironment: offlineManagedEnv(homeDir) }),
            preflightDependencies: {
                probeCandidateRuntime: async ({ runtimeRoot: candidateRoot, runtimeCommand, closure }) => {
                    assert.ok(candidateRoot && closure);
                    verifyManagedRuntimeDependencyClosure(candidateRoot, runtimeCommand.args[0], closure);
                },
            },
            terminateRunner: async () => ({
                action: "terminate", status: "not_running", stateRoot: path.join(homeDir, ".satori"),
                terminated: [], staleRecordCount: 0, unverifiedRecordCount: 0,
            }),
        });

        assert.equal(result.status, "upgraded");
        assert.equal(result.restartRequired, true);
        assert.equal(counters.installs, 1);
        const descriptor = parseManagedLauncherDescriptor(fs.readFileSync(launcherPath, "utf8"));
        assert.match(descriptor.args[0], /dist\/repaired-upgrade\.js$/);
    });
}

test("same-version upgrade repairs a damaged installation rather than reporting up_to_date", async () => {
    await checkTokenizerRepair(tokenizer => fs.rmSync(tokenizer, { recursive: true, force: true }));
});

test("reuse and upgrade reject a tokenizer visible only from Core", async () => {
    await checkTokenizerRepair((tokenizer, root) => {
        const scope = path.join(root, "node_modules", "@satori-code", "core", "node_modules", "@huggingface");
        fs.mkdirSync(scope, { recursive: true });
        fs.renameSync(tokenizer, path.join(scope, "tokenizers"));
    });
});

test("reuse and upgrade reject a missing tokenizer import even when its require entry survives", async () => {
    await checkTokenizerRepair((tokenizer, _root, homeDir) => {
        const manifest = path.join(tokenizer, "package.json");
        const pkg = JSON.parse(fs.readFileSync(manifest, "utf8"));
        pkg.exports = { ".": { node: { import: "./index.mjs", require: "./index.js" } } };
        fs.writeFileSync(manifest, JSON.stringify(pkg));
        fs.writeFileSync(path.join(tokenizer, "index.mjs"), "export {};");
        assert.ok(findReusableManagedRuntime(homeDir, MCP_SPECIFIER, CORE_VERSION, HOST_CLOSURE));
        fs.unlinkSync(path.join(tokenizer, "index.mjs"));
    });
});

test("unchanged reranker selection against a damaged runtime triggers repair instead of returning unchanged", async () => {
    await withTempHome(async (homeDir) => {
        const { runtimeRoot, launcherPath } = writeActiveInstallation(homeDir, "dist/old.js");
        fs.rmSync(path.join(runtimeRoot, "node_modules", "onnxruntime-node"), { recursive: true, force: true });

        const counters = { installs: 0, prefixes: [] as string[] };
        const result = await executeManagedRerankerCommand({
            operation: "disable",
            purge: false,
        }, {
            homeDir,
            env: {},
            platform: "linux",
            architecture: "x64",
            libc: "gnu",
            potionModelPath: path.join(POTION_ASSETS_ROOT, "model"),
            execFileSyncImpl: makeFakeInstaller(counters, "dist/repaired-reranker.js"),
            preflightRunner: async () => ({ runtimeEnvironment: offlineManagedEnv(homeDir) }),
            preflightDependencies: {
                probeCandidateRuntime: async ({ runtimeRoot: candidateRoot, runtimeCommand, closure }) => {
                    assert.ok(candidateRoot && closure);
                    verifyManagedRuntimeDependencyClosure(candidateRoot, runtimeCommand.args[0], closure);
                },
            },
            terminateRunner: async () => ({
                action: "terminate", status: "not_running", stateRoot: path.join(homeDir, ".satori"),
                terminated: [], staleRecordCount: 0, unverifiedRecordCount: 0,
            }),
        });

        assert.equal(result.status, "changed");
        assert.equal(result.restartRequired, true);
        assert.equal(counters.installs, 1);
        const descriptor = parseManagedLauncherDescriptor(fs.readFileSync(launcherPath, "utf8"));
        assert.match(descriptor.args[0], /dist\/repaired-reranker\.js$/);
    });
});

test("repair failure preserves the previous launcher and removes the failed candidate", async () => {
    await withTempHome(async (homeDir) => {
        const { runtimeRoot, launcherPath } = writeActiveInstallation(homeDir, "dist/old.js");
        fs.rmSync(path.join(runtimeRoot, "node_modules", "@huggingface", "tokenizers"), { recursive: true, force: true });
        const originalLauncher = fs.readFileSync(launcherPath, "utf8");

        const counters = { installs: 0, prefixes: [] as string[] };
        await assert.rejects(
            executeManagedRuntimeUpgrade({
                cliPackageSpecifier: "@satori-code/cli@1.0.0",
                cliVersion: "1.0.0",
                mcpPackageSpecifier: MCP_SPECIFIER,
                mcpVersion: MCP_VERSION,
                coreVersion: CORE_VERSION,
            }, {
                homeDir,
                env: {},
                platform: "linux",
                architecture: "x64",
                libc: "gnu",
                potionModelPath: path.join(POTION_ASSETS_ROOT, "model"),
                execFileSyncImpl: makeFakeInstaller(counters, "dist/failed-repair.js"),
                preflightRunner: async () => {
                    throw new Error("INJECTED_REPAIR_PREFLIGHT_FAILURE");
                },
            }),
            /INJECTED_REPAIR_PREFLIGHT_FAILURE/,
        );

        assert.equal(counters.installs, 1);
        assert.equal(fs.readFileSync(launcherPath, "utf8"), originalLauncher);
        assert.equal(fs.existsSync(counters.prefixes[0]), false, "failed repair candidate must be cleaned up");
        assert.equal(fs.existsSync(runtimeRoot), true, "previous runtime directory must stay intact on failed repair");
    });
});

test("matching closure cannot reuse a missing or damaged native query engine", async () => {
    await withTempHome(async homeDir => {
        const { runtimeRoot } = writeActiveInstallation(homeDir);
        const asset = path.join(runtimeRoot, "node_modules/@satori-code/native-linux-x64/assets/local-query/query");
        assert.ok(findReusableManagedRuntime(homeDir, MCP_SPECIFIER, CORE_VERSION, HOST_CLOSURE));
        fs.appendFileSync(asset, "corrupt");
        assert.equal(findReusableManagedRuntime(homeDir, MCP_SPECIFIER, CORE_VERSION, HOST_CLOSURE), null);
        fs.unlinkSync(asset);
        assert.equal(findReusableManagedRuntime(homeDir, MCP_SPECIFIER, CORE_VERSION, HOST_CLOSURE), null);
    });
});
