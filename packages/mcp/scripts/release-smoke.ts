import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { assertReleaseWorkspaceLinks } from "../../../scripts/release-workspace.mjs";

const PNPM_ONLY_NPM_ENV_KEYS = new Set([
    "NPM_CONFIG__JSR_REGISTRY",
    "NPM_CONFIG_ALLOW_SCRIPTS",
    "NPM_CONFIG_AUTO_INSTALL_PEERS",
    "NPM_CONFIG_CACHE_DIR",
    "NPM_CONFIG_CHILD_CONCURRENCY",
    "NPM_CONFIG_DEDUPE_PEER_DEPENDENTS",
    "NPM_CONFIG_DIR",
    "NPM_CONFIG_IGNORE_WORKSPACE_ROOT_CHECK",
    "NPM_CONFIG_NPM_GLOBALCONFIG",
    "NPM_CONFIG_PREFER_FROZEN_LOCKFILE",
    "NPM_CONFIG_SHELL_EMULATOR",
    "NPM_CONFIG_STORE_DIR",
    "NPM_CONFIG_VERIFY_DEPS_BEFORE_RUN",
]);

function npmOutput(error: unknown): string {
    if (!(error instanceof Error)) {
        return String(error);
    }
    const stdout = "stdout" in error && typeof (error as { stdout?: unknown }).stdout === "string"
        ? (error as { stdout: string }).stdout
        : "";
    const stderr = "stderr" in error && typeof (error as { stderr?: unknown }).stderr === "string"
        ? (error as { stderr: string }).stderr
        : "";
    return `${stdout}\n${stderr}\n${error.message}`.trim();
}

export function packPackage(packageRoot: string, smokePackDir: string): string {
    const beforeFiles = new Set(fs.readdirSync(smokePackDir));
    execFileSync("pnpm", ["pack", "--pack-destination", smokePackDir], {
        cwd: packageRoot,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
    });
    const tarballName = fs.readdirSync(smokePackDir).find((entry) => entry.endsWith(".tgz") && !beforeFiles.has(entry));
    if (!tarballName) {
        throw new Error(`pnpm pack did not produce a tarball for ${packageRoot}.`);
    }
    return path.join(smokePackDir, tarballName);
}

async function runPackedMcpSmoke(
    command: string,
    args: string[],
    smokeExecDir: string,
    timeoutMs: number,
): Promise<void> {
    // The default session would use cwd. Set an explicit non-home workspace so
    // the authorization checks accept the smoke's isolated environment.
    const workspaceDir = path.join(smokeExecDir, "workspace");
    fs.mkdirSync(workspaceDir, { recursive: true });
    const transport = new StdioClientTransport({
        command,
        args,
        cwd: smokeExecDir,
        stderr: "pipe",
        env: {
            PATH: process.env.PATH || "",
            HOME: smokeExecDir,
            SATORI_SESSION_ROOTS_JSON: JSON.stringify([workspaceDir]),
            EMBEDDING_PROVIDER: "",
            OPENAI_API_KEY: "",
            VOYAGEAI_API_KEY: "",
            GEMINI_API_KEY: "",
            MILVUS_ADDRESS: "",
            MILVUS_TOKEN: "",
            MCP_ENABLE_WATCHER: "false",
            npm_config_package_lock: "false",
        },
    });
    const client = new Client(
        { name: "satori-release-smoke", version: "1.0.0" },
        { supportedProtocolVersions: ["2024-11-05"] },
    );
    let stderr = "";
    transport.stderr?.on("data", (chunk) => {
        stderr = (stderr + String(chunk)).slice(-16_384);
    });

    try {
        await client.connect(transport, { timeout: timeoutMs });
        if (!client.getServerVersion()?.name) {
            throw new Error("Packed MCP server did not identify itself.");
        }
        const result = await client.callTool({
            name: "run_script",
            arguments: { code: "return [2, 3].map((n) => n * n);" },
        }, { timeout: timeoutMs });
        if (result.isError || result.content.length !== 1
            || result.content[0]?.type !== "text" || result.content[0].text !== "[4,9]") {
            throw new Error(`Packed CodeMode did not return the expected result: ${JSON.stringify(result)}`);
        }
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const diagnostics = stderr ? `\nstderr=${stderr}` : "";
        throw new Error(`Packed MCP smoke failed: ${message}${diagnostics}`, { cause: error });
    } finally {
        await transport.close();
    }
}

export function installPackedRuntimeClosure(
    coreTarballPath: string,
    tarballPath: string,
    smokeExecDir: string,
): {
    runtimeRoot: string;
    serverEntry: string;
    sharedRuntimeClientEntry: string;
    satoriBin: string;
} {
    const runtimeRoot = path.join(smokeExecDir, ".satori", "mcp-runtime", "release-smoke");
    execFileSync("npm", [
        "install",
        "--prefix",
        runtimeRoot,
        "--omit=dev",
        "--no-package-lock",
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        "--prefer-offline",
        coreTarballPath,
        tarballPath,
    ], {
        cwd: smokeExecDir,
        encoding: "utf8",
        env: {
            ...Object.fromEntries(
                Object.entries(process.env).filter(
                    ([key]) => !PNPM_ONLY_NPM_ENV_KEYS.has(key.toUpperCase()),
                ),
            ),
            npm_config_package_lock: "false",
        },
        stdio: ["ignore", "pipe", "pipe"],
    });
    const serverEntry = path.join(runtimeRoot, "node_modules", "@satori-code", "mcp", "dist", "index.js");
    const sharedRuntimeClientEntry = path.join(
        runtimeRoot,
        "node_modules",
        "@satori-code",
        "mcp",
        "dist",
        "server",
        "shared-runtime-client.js",
    );
    const satoriBin = path.join(runtimeRoot, "node_modules", ".bin", process.platform === "win32" ? "satori.cmd" : "satori");
    if (
        !fs.existsSync(serverEntry)
        || !fs.existsSync(sharedRuntimeClientEntry)
        || !fs.existsSync(satoriBin)
    ) {
        throw new Error(
            `Packed runtime smoke could not find the server entry, shared-runtime client, `
            + `or executable bin under ${runtimeRoot}.`,
        );
    }
    return {
        runtimeRoot,
        serverEntry,
        sharedRuntimeClientEntry,
        satoriBin,
    };
}

// The package ships only the Potion helper; installs acquire the model from
// Hugging Face. The smoke uses the workspace copy of the same pinned files.
const WORKSPACE_POTION_MODEL_PATH = fileURLToPath(
    new URL("../assets/potion/linux-x64/model/", import.meta.url),
);

/**
 * The packed Potion gates run on the qualified Linux targets only: Linux x64
 * and Linux ARM64 with glibc. Other hosts skip them rather than claim a pass.
 */
function isSupportedPackedLinuxHost(): boolean {
    return process.platform === "linux" && (process.arch === "x64" || process.arch === "arm64");
}

export function resolveInstalledPotionPaths(
    runtimeRoot: string,
    architecture: string = process.arch,
): {
    helperPath: string;
    modelPath: string;
} {
    const potionAssetsRoot = path.join(
        runtimeRoot,
        "node_modules",
        "@satori-code",
        "mcp",
        "assets",
        "potion",
        architecture === "arm64" ? "linux-arm64" : "linux-x64",
    );
    return {
        helperPath: path.join(potionAssetsRoot, "satori-potion"),
        modelPath: WORKSPACE_POTION_MODEL_PATH,
    };
}

export async function runPackedPotionSmoke(runtimeRoot: string): Promise<void> {
    const { helperPath, modelPath } = resolveInstalledPotionPaths(runtimeRoot);
    if (!fs.existsSync(helperPath) || !fs.existsSync(modelPath)) {
        throw new Error(`Packed Potion assets are missing under ${runtimeRoot}.`);
    }
    const coreEntry = path.join(runtimeRoot, "node_modules", "@satori-code", "core", "dist", "index.js");
    if (!fs.existsSync(coreEntry)) {
        throw new Error(`Packed Core entry is missing under ${runtimeRoot}.`);
    }
    const core = await import(pathToFileURL(coreEntry).href) as {
        PotionEmbedding: {
            create(config: Readonly<{ helperPath: string; modelPath: string }>): Promise<{
                embedQuery(text: string): Promise<{ vector: number[]; dimension: number }>;
                close(): Promise<void>;
            }>;
        };
        restoreVerifiedOwnerExecutableBit(input: {
            filePath: string;
            expectedSha256: string;
            label: string;
        }): Promise<void>;
    };
    // Packaging strips the owner execute bit; the install-side repair is the
    // single integrity owner, performed here against the packed closure before
    // runtime validation executes the helper.
    const packedManifest = JSON.parse(fs.readFileSync(path.join(path.dirname(helperPath), "manifest.json"), "utf8")) as {
        files?: Array<{ path?: string; sha256?: string }>;
    };
    const helper = packedManifest.files?.find((artifact) => artifact.path === "satori-potion");
    if (!helper?.sha256) {
        throw new Error("Packed Potion manifest does not declare the helper artifact.");
    }
    await core.restoreVerifiedOwnerExecutableBit({
        filePath: helperPath,
        expectedSha256: helper.sha256,
        label: "helper",
    });
    const embedding = await core.PotionEmbedding.create({ helperPath, modelPath });
    try {
        const result = await embedding.embedQuery("release smoke");
        if (
            result.dimension !== 256
            || !Array.isArray(result.vector)
            || result.vector.length !== 256
            || !result.vector.every((value) => Number.isFinite(value))
        ) {
            throw new Error("Packed Potion smoke did not return a finite 256-dimensional embedding.");
        }
    } finally {
        await embedding.close();
    }
}

function runPackedCoreParserSmoke(runtimeRoot: string): void {
    const script = [
        "const { createLanguageAnalysisService } = require('@satori-code/core');",
        "const analyzer = createLanguageAnalysisService();",
        "const tsSource = 'const label = é;\\nexport function run() { return \"你好😀\"; }';",
        "const pySource = '# café 😀\\ndef run():\\n    return \"你好\"';",
        "const scalaSource = '// café 😀\\nclass Service { def run(): String = \"你好\" }';",
        "const exactSlice = (source, symbol) => Buffer.from(source).subarray(symbol.span.startByte, symbol.span.endByte).toString('utf8');",
        "Promise.all([",
        "  analyzer.analyze({ content: tsSource, language: 'typescript', relativePath: 'src/run.ts' }),",
        "  analyzer.analyze({ content: pySource, language: 'python', relativePath: 'src/service.py' }),",
        "  analyzer.analyze({ content: scalaSource, language: 'scala', relativePath: 'src/Service.scala' }),",
        "]).then(([typescript, python, scala]) => {",
        "  if (typescript.backend !== 'oxc' || typescript.structuralStatus !== 'complete') process.exit(2);",
        "  if (exactSlice(tsSource, typescript.symbols.find((symbol) => symbol.name === 'run')) !== 'function run() { return \"你好😀\"; }') process.exit(3);",
        "  if (python.backend !== 'tree_sitter_wasm' || python.structuralStatus !== 'complete') process.exit(3);",
        "  if (exactSlice(pySource, python.symbols.find((symbol) => symbol.name === 'run')) !== 'def run():\\n    return \"你好\"') process.exit(4);",
        "  if (scala.backend !== 'tree_sitter_wasm' || scala.structuralStatus !== 'complete') process.exit(7);",
        "  if (exactSlice(scalaSource, scala.symbols.find((symbol) => symbol.name === 'Service')) !== 'class Service { def run(): String = \"你好\" }') process.exit(8);",
        "}).catch((error) => { console.error(error); process.exit(9); });",
    ].join("\n");
    execFileSync(process.execPath, ["-e", script], {
        cwd: runtimeRoot,
        encoding: "utf8",
        env: process.env,
        stdio: ["ignore", "pipe", "pipe"],
    });
}

async function main(): Promise<void> {
    const currentFile = fileURLToPath(import.meta.url);
    const packageRoot = path.resolve(path.dirname(currentFile), "..");
    const repoRoot = path.resolve(packageRoot, "../..");
    assertReleaseWorkspaceLinks(repoRoot);
    const corePackageRoot = path.resolve(packageRoot, "..", "core");
    const smokePackDir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-mcp-release-smoke-"));
    const smokeExecDir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-mcp-release-exec-"));

    try {
        const coreTarballPath = packPackage(corePackageRoot, smokePackDir);
        const tarballPath = packPackage(packageRoot, smokePackDir);
        const packedRuntime = installPackedRuntimeClosure(coreTarballPath, tarballPath, smokeExecDir);
        if (isSupportedPackedLinuxHost()) {
            const lateOnEntry = path.join(path.dirname(packedRuntime.sharedRuntimeClientEntry), "lateon-native-assets.js");
            const { resolveNativeLateOnAssets } = await import(pathToFileURL(lateOnEntry).href);
            resolveNativeLateOnAssets();
            await runPackedPotionSmoke(packedRuntime.runtimeRoot);
        }
        runPackedCoreParserSmoke(packedRuntime.runtimeRoot);
        execFileSync(process.execPath, [
            "-e",
            `import(${JSON.stringify(pathToFileURL(packedRuntime.sharedRuntimeClientEntry).href)})`
            + ".then((module) => { if (typeof module.runSharedRuntimeClient !== 'function') process.exit(2); })"
            + ".catch((error) => { console.error(error); process.exit(3); });",
        ], {
            cwd: packedRuntime.runtimeRoot,
            encoding: "utf8",
            env: process.env,
            stdio: ["ignore", "pipe", "pipe"],
        });
        execFileSync(packedRuntime.satoriBin, ["--help"], {
            cwd: packedRuntime.runtimeRoot,
            encoding: "utf8",
            env: process.env,
            stdio: ["ignore", "pipe", "pipe"],
        });
        await runPackedMcpSmoke(process.execPath, [packedRuntime.serverEntry], smokeExecDir, 30_000);
        console.log(
            "[release:smoke] One installed packed closure passed Core parser, "
            + "MCP executable-bin, shared-runtime client import, and direct CodeMode execution checks.",
        );
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const detail = error instanceof Error ? npmOutput(error) : "";
        console.error(`[release:smoke] ${message}${detail ? ` ${detail}` : ""}`);
        process.exitCode = 1;
    } finally {
        fs.rmSync(smokePackDir, { recursive: true, force: true });
        fs.rmSync(smokeExecDir, { recursive: true, force: true });
    }
}

if (path.resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
    void main().catch((error) => {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`[release:smoke] ${message}`);
        process.exit(1);
    });
}
