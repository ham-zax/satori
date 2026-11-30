import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { SATORI_NATIVE_RUNTIME_PROTOCOL_VERSION, SATORI_MANAGED_RUNTIME_LEASE_VERSION } from "@satori-code/core/runtime-contract";
import { readLinuxProcessIdentity } from "@satori-code/core/file-lock";
import { readCodeModeSettings } from "../codemode/settings.js";
import { assertRemovedRuntimeEnvUnset } from "../removed-runtime-env.js";
import {
    hasExplicitSessionWorkspaceRoots, resolveAllowBroadRoots, resolveSessionWorkspaceRoots,
} from "../core/session-workspace-roots.js";
import {
    buildSharedRuntimeIdentity, resolveSharedRuntimePaths, isSharedOfflineRuntimeEligible,
    SHARED_RUNTIME_IDLE_MS,
} from "./shared-runtime-identity.js";
import { NATIVE_RUNTIME_ASSET_SHA256 } from "./native-runtime-assets.js";
import { resolveNativeEngineMmapThresholdBytes } from "./native-engine-memory.js";

function readRegularBounded(
    file: string, maxBytes: number, verify?: (bytes: Buffer, fd: number, mode: number) => void,
): Buffer {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.size > maxBytes || stat.size < 0) throw new Error("Native asset must be a bounded regular file.");
        const bytes = fs.readFileSync(fd);
        verify?.(bytes, fd, stat.mode);
        return bytes;
    } finally { fs.closeSync(fd); }
}

export function resolveNativeRuntimeAsset(
    packageRoot: string,
    architecture: "x64" | "arm64",
    pins: Readonly<Partial<Record<"x64" | "arm64", string>>> = NATIVE_RUNTIME_ASSET_SHA256,
): string {
    const pinned = pins[architecture];
    if (!pinned || !/^[a-f0-9]{64}$/.test(pinned)) {
        throw new Error("This package has no qualified native runtime asset for the current architecture. Reinstall Satori.");
    }
    const directory = path.join(packageRoot, "assets", "runtime-transport", "linux-" + architecture);
    const executable = path.join(directory, "satori-runtime-transport");
    if (fs.realpathSync(directory) !== directory || !fs.lstatSync(executable).isFile()) {
        throw new Error("Native runtime asset must be a regular file without symlink indirection.");
    }
    const manifest = JSON.parse(readRegularBounded(path.join(directory, "manifest.json"), 16 * 1024).toString("utf8"));
    if (manifest.protocolVersion !== SATORI_NATIVE_RUNTIME_PROTOCOL_VERSION
        || manifest.platform !== "linux" || manifest.architecture !== architecture
        || manifest.executable !== "satori-runtime-transport" || manifest.sha256 !== pinned) {
        throw new Error("Native runtime asset manifest does not match the qualified package.");
    }
    readRegularBounded(executable, 32 * 1024 * 1024, (bytes, fd, mode) => {
        if (crypto.createHash("sha256").update(bytes).digest("hex") !== pinned) {
            throw new Error("Native runtime asset integrity check failed.");
        }
        if (bytes.length < 64 || bytes.subarray(0, 4).toString("hex") !== "7f454c46"
            || bytes[4] !== 2 || bytes[5] !== 1 || bytes.readUInt16LE(18) !== (architecture === "x64" ? 62 : 183)) {
            throw new Error("Native runtime executable has the wrong ELF architecture.");
        }
        // Package managers can strip executable bits from files outside the bin map.
        if ((mode & 0o100) === 0) fs.fchmodSync(fd, mode | 0o100);
    });
    fs.accessSync(executable, fs.constants.X_OK);
    return executable;
}

function managedLease(leasePath?: string | null): Record<string, unknown> | undefined {
    if (!leasePath) return undefined;
    if (!path.isAbsolute(leasePath)) throw new Error("Managed runtime lease path must be absolute.");
    const lease = JSON.parse(readRegularBounded(leasePath, 8 * 1024).toString("utf8"));
    const identity = readLinuxProcessIdentity(process.pid);
    if (!identity || lease.formatVersion !== SATORI_MANAGED_RUNTIME_LEASE_VERSION || typeof lease.leaseId !== "string"
        || lease.pid !== process.pid || lease.bootId !== identity.bootId
        || lease.processStartTime !== identity.startTime || typeof lease.runtimeRoot !== "string"
        || !path.isAbsolute(lease.runtimeRoot)) {
        throw new Error("Managed runtime lease does not belong to this launcher process.");
    }
    return {
        path: leasePath, leaseId: lease.leaseId, pid: lease.pid,
        bootId: lease.bootId, processStartTime: lease.processStartTime, runtimeRoot: lease.runtimeRoot,
    };
}

/** Ephemeral launcher bootstrap. Successful exec replaces Node; no JavaScript relay remains. */
export function execNativeRuntimeRelay(options: {
    runtimeEntry: string;
    env: NodeJS.ProcessEnv;
    managedLeasePath?: string | null;
    processTitle?: string;
}): never {
    assertRemovedRuntimeEnvUnset(name => options.env[name]);
    if (!isSharedOfflineRuntimeEligible(options.env)
        || (process.arch !== "x64" && process.arch !== "arm64")) {
        throw new Error("Native runtime requires managed offline Linux Potion + LanceDB configuration.");
    }
    if (typeof process.execve !== "function") {
        throw new Error("Native Satori requires Node.js with process.execve support (the supported Node minimum is 22.22.0).");
    }
    const identity = buildSharedRuntimeIdentity(options.runtimeEntry, options.env);
    const executable = resolveNativeRuntimeAsset(identity.installedRuntimeRoot, process.arch);
    const autoIndex = options.env.SATORI_AUTO_INDEX_WORKSPACE?.trim().toLowerCase();
    const mode = options.env.SATORI_RUN_MODE?.trim().toLowerCase();
    const bootstrap = {
        protocolVersion: SATORI_NATIVE_RUNTIME_PROTOCOL_VERSION,
        runtime: { hash: identity.hash, installedRuntimeRoot: identity.installedRuntimeRoot, mcpVersion: identity.mcpVersion },
        paths: resolveSharedRuntimePaths(identity, options.env),
        engine: {
            execPath: process.execPath, entry: path.resolve(options.runtimeEntry), cwd: process.cwd(),
            mmapThresholdBytes: resolveNativeEngineMmapThresholdBytes(options.env),
        },
        session: {
            workspaceRoots: resolveSessionWorkspaceRoots(options.env),
            allowBroadRoots: resolveAllowBroadRoots(options.env),
            allowImplicitBroadContainerRoot: !hasExplicitSessionWorkspaceRoots(options.env),
            autoIndexOnStart: autoIndex === "true" || (autoIndex !== "false" && mode !== "cli" && mode !== "postflight"),
            compactToolProfile: readCodeModeSettings(name => options.env[name]).compact,
        },
        idleMs: SHARED_RUNTIME_IDLE_MS,
        managedLease: managedLease(options.managedLeasePath),
    };
    const serialized = JSON.stringify(bootstrap);
    if (Buffer.byteLength(serialized) > 64 * 1024) throw new Error("Native launcher bootstrap exceeds its byte limit.");
    const env = Object.fromEntries(Object.entries(options.env).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
    if (env.NODE_COMPILE_CACHE === undefined && env.NODE_DISABLE_COMPILE_CACHE === undefined) {
        env.NODE_COMPILE_CACHE = path.join(bootstrap.paths.metadataDirectory, "compile-cache");
    }
    env.SATORI_NATIVE_BOOTSTRAP = serialized;
    env.SATORI_SHARED_RUNTIME_ENTRY = path.resolve(options.runtimeEntry);
    env.SATORI_SHARED_RUNTIME_EXPECTED_HASH = identity.hash;
    const title = options.processTitle ?? process.title;
    process.execve(executable, [title, "relay"], env);
    throw new Error("Native runtime exec unexpectedly returned.");
}
