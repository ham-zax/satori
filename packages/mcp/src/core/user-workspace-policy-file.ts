import fs from "node:fs";
import path from "node:path";
import {
    SATORI_WORKSPACE_POLICY_FILENAME,
    SATORI_WORKSPACE_POLICY_VERSION,
} from "@satori-code/core/runtime-contract";
import { WorkspaceAuthorizationError } from "./session-workspace-roots.js";

export type UserWorkspacePolicyMode = "automatic" | "approved_only";

export type UserWorkspacePolicyFile = Readonly<{
    version: typeof SATORI_WORKSPACE_POLICY_VERSION;
    mode: UserWorkspacePolicyMode;
    approvedRoots: readonly string[];
}>;

export type LoadedUserWorkspacePolicy =
    | Readonly<{ kind: "absent" }>
    | Readonly<{ kind: "loaded"; policy: UserWorkspacePolicyFile }>;

const WORKSPACE_POLICY_MAX_BYTES = 64 * 1024;
export const USER_WORKSPACE_POLICY_APPROVED_ROOTS_MAX = 256;
const ALLOWED_TOP_LEVEL_KEYS = new Set(["version", "mode", "approvedRoots"]);

type PolicyFileWitness =
    | Readonly<{ exists: false }>
    | Readonly<{
        exists: true;
        dev: bigint;
        ino: bigint;
        size: bigint;
        mtimeNs: bigint;
        ctimeNs: bigint;
    }>;

function witnessesEqual(a: PolicyFileWitness, b: PolicyFileWitness): boolean {
    if (!a.exists && !b.exists) return true;
    if (!a.exists || !b.exists) return false;
    return a.dev === b.dev
        && a.ino === b.ino
        && a.size === b.size
        && a.mtimeNs === b.mtimeNs
        && a.ctimeNs === b.ctimeNs;
}

function readWitness(policyPath: string): { witness: PolicyFileWitness; stat?: fs.BigIntStats } {
    let stat: fs.BigIntStats | undefined;
    try {
        stat = fs.lstatSync(policyPath, { bigint: true, throwIfNoEntry: false });
    } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new WorkspaceAuthorizationError(
            "INVALID_WORKSPACE_ROOT",
            `Workspace policy file could not be inspected (${policyPath}): ${detail}`,
        );
    }
    if (!stat) {
        return { witness: { exists: false } };
    }
    return {
        witness: {
            exists: true,
            dev: stat.dev,
            ino: stat.ino,
            size: stat.size,
            mtimeNs: stat.mtimeNs,
            ctimeNs: stat.ctimeNs,
        },
        stat,
    };
}

function parseUserWorkspacePolicyJson(raw: string, policyPath: string): UserWorkspacePolicyFile {
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        throw new WorkspaceAuthorizationError(
            "INVALID_WORKSPACE_ROOT",
            `Workspace policy file contains invalid JSON: ${policyPath}`,
        );
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new WorkspaceAuthorizationError(
            "INVALID_WORKSPACE_ROOT",
            `Workspace policy file must be a JSON object: ${policyPath}`,
        );
    }
    const record = parsed as Record<string, unknown>;
    for (const key of Object.keys(record)) {
        if (!ALLOWED_TOP_LEVEL_KEYS.has(key)) {
            throw new WorkspaceAuthorizationError(
                "INVALID_WORKSPACE_ROOT",
                `Workspace policy file contains unexpected field '${key}': ${policyPath}`,
            );
        }
    }
    if (record.version !== SATORI_WORKSPACE_POLICY_VERSION) {
        throw new WorkspaceAuthorizationError(
            "INVALID_WORKSPACE_ROOT",
            `Workspace policy file must have version ${SATORI_WORKSPACE_POLICY_VERSION}: ${policyPath}`,
        );
    }
    if (record.mode !== "automatic" && record.mode !== "approved_only") {
        throw new WorkspaceAuthorizationError(
            "INVALID_WORKSPACE_ROOT",
            `Workspace policy file mode must be 'automatic' or 'approved_only': ${policyPath}`,
        );
    }
    if (
        !Array.isArray(record.approvedRoots)
        || record.approvedRoots.length > USER_WORKSPACE_POLICY_APPROVED_ROOTS_MAX
    ) {
        throw new WorkspaceAuthorizationError(
            "INVALID_WORKSPACE_ROOT",
            `Workspace policy file approvedRoots must be an array of at most ${USER_WORKSPACE_POLICY_APPROVED_ROOTS_MAX} absolute paths: ${policyPath}`,
        );
    }
    const approvedRoots: string[] = [];
    for (const entry of record.approvedRoots) {
        if (typeof entry !== "string" || entry.length === 0 || !path.isAbsolute(entry)) {
            throw new WorkspaceAuthorizationError(
                "INVALID_WORKSPACE_ROOT",
                `Workspace policy file approvedRoots entries must be absolute path strings: ${policyPath}`,
            );
        }
        approvedRoots.push(entry);
    }
    return Object.freeze({
        version: SATORI_WORKSPACE_POLICY_VERSION,
        mode: record.mode,
        approvedRoots: Object.freeze(approvedRoots),
    });
}

function readRegularPolicyFile(policyPath: string): { policy: UserWorkspacePolicyFile; witness: PolicyFileWitness } {
    let fd: number;
    try {
        fd = fs.openSync(policyPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ENOTDIR") {
            throw error;
        }
        const detail = error instanceof Error ? error.message : String(error);
        throw new WorkspaceAuthorizationError(
            "INVALID_WORKSPACE_ROOT",
            `Workspace policy file must be a readable regular file without symlinks (${policyPath}): ${detail}`,
        );
    }
    try {
        const stat = fs.fstatSync(fd, { bigint: true });
        if (!stat.isFile()) {
            throw new WorkspaceAuthorizationError(
                "INVALID_WORKSPACE_ROOT",
                `Workspace policy file must be a regular file: ${policyPath}`,
            );
        }
        if (stat.size < 0n || stat.size > BigInt(WORKSPACE_POLICY_MAX_BYTES)) {
            throw new WorkspaceAuthorizationError(
                "INVALID_WORKSPACE_ROOT",
                `Workspace policy file exceeds ${WORKSPACE_POLICY_MAX_BYTES} bytes: ${policyPath}`,
            );
        }
        const buffer = Buffer.allocUnsafe(WORKSPACE_POLICY_MAX_BYTES + 1);
        let offset = 0;
        for (;;) {
            const readBytes = fs.readSync(fd, buffer, offset, buffer.length - offset, null);
            if (readBytes <= 0) break;
            offset += readBytes;
            if (offset > WORKSPACE_POLICY_MAX_BYTES) {
                throw new WorkspaceAuthorizationError(
                    "INVALID_WORKSPACE_ROOT",
                    `Workspace policy file exceeds ${WORKSPACE_POLICY_MAX_BYTES} bytes: ${policyPath}`,
                );
            }
        }
        const policy = parseUserWorkspacePolicyJson(buffer.subarray(0, offset).toString("utf8"), policyPath);
        return {
            policy,
            witness: {
                exists: true,
                dev: stat.dev,
                ino: stat.ino,
                size: stat.size,
                mtimeNs: stat.mtimeNs,
                ctimeNs: stat.ctimeNs,
            },
        };
    } finally {
        fs.closeSync(fd);
    }
}

export function resolveUserWorkspacePolicyPath(stateRoot: string): string {
    return path.join(stateRoot, SATORI_WORKSPACE_POLICY_FILENAME);
}

/**
 * Stat-witnessed reader for `<stateRoot>/workspace-policy.json`.
 *
 * Returns `{ kind: "absent" }` when the file does not exist (caller defaults to
 * automatic mode). Any unreadable, symlinked, oversized, or malformed file
 * throws `WorkspaceAuthorizationError("INVALID_WORKSPACE_ROOT", ...)` so policy
 * restrictions fail closed rather than silently reverting to automatic mode.
 */
export function createUserWorkspacePolicyReader<T>(
    stateRoot: string,
    project: (loaded: LoadedUserWorkspacePolicy) => T,
): () => T {
    const policyPath = resolveUserWorkspacePolicyPath(stateRoot);
    let cachedWitness: PolicyFileWitness | undefined;
    let cachedResult:
        | { ok: true; value: T }
        | { ok: false; error: WorkspaceAuthorizationError }
        | undefined;

    return (): T => {
        const { witness, stat } = readWitness(policyPath);
        if (cachedWitness && cachedResult && witnessesEqual(cachedWitness, witness)) {
            if (cachedResult.ok) return cachedResult.value;
            throw cachedResult.error;
        }
        if (!witness.exists) {
            const value = project({ kind: "absent" });
            cachedWitness = witness;
            cachedResult = { ok: true, value };
            return value;
        }
        if (stat && (stat.isSymbolicLink() || !stat.isFile())) {
            const error = new WorkspaceAuthorizationError(
                "INVALID_WORKSPACE_ROOT",
                `Workspace policy file must be a regular file without symlinks: ${policyPath}`,
            );
            cachedWitness = witness;
            cachedResult = { ok: false, error };
            throw error;
        }
        if (stat && (stat.size < 0n || stat.size > BigInt(WORKSPACE_POLICY_MAX_BYTES))) {
            const error = new WorkspaceAuthorizationError(
                "INVALID_WORKSPACE_ROOT",
                `Workspace policy file exceeds ${WORKSPACE_POLICY_MAX_BYTES} bytes: ${policyPath}`,
            );
            cachedWitness = witness;
            cachedResult = { ok: false, error };
            throw error;
        }
        try {
            const read = readRegularPolicyFile(policyPath);
            const value = project({ kind: "loaded", policy: read.policy });
            cachedWitness = read.witness;
            cachedResult = { ok: true, value };
            return value;
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code === "ENOENT" || code === "ENOTDIR") {
                const absent: PolicyFileWitness = { exists: false };
                const value = project({ kind: "absent" });
                cachedWitness = absent;
                cachedResult = { ok: true, value };
                return value;
            }
            const authError = error instanceof WorkspaceAuthorizationError
                ? error
                : new WorkspaceAuthorizationError(
                    "INVALID_WORKSPACE_ROOT",
                    `Workspace policy file could not be read (${policyPath}): ${error instanceof Error ? error.message : String(error)}`,
                );
            cachedWitness = witness;
            cachedResult = { ok: false, error: authError };
            throw authError;
        }
    };
}
