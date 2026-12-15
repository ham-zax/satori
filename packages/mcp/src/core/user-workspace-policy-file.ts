import fs from "node:fs";
import path from "node:path";
import {
    SATORI_WORKSPACE_POLICY_FILENAME,
    SATORI_WORKSPACE_POLICY_VERSION,
} from "@satori-code/core/runtime-contract";
import {
    captureFileWitness,
    fileWitnessEqual,
    readFileWitnessSync,
    type FileWitness,
} from "@satori-code/core";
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

/**
 * Opaque interned token identifying one observed stat witness of
 * `<stateRoot>/workspace-policy.json` (exists, dev, ino, size, mtimeNs,
 * ctimeNs). Reference identity is stable while the witness is unchanged and
 * changes on any edit, creation, deletion, symlink replacement, or atomic
 * rename. Callers must compare tokens only through the issuing reader's
 * `isEpochCurrent` — the witness behind a token is never exposed.
 */
export type WorkspacePolicyEpoch = Readonly<{ readonly _brand: "WorkspacePolicyEpoch" }>;

export interface UserWorkspacePolicyStateReader<T> {
    read(): T;
    epoch(): WorkspacePolicyEpoch;
    isEpochCurrent(epoch: WorkspacePolicyEpoch): boolean;
    /**
     * One-`lstat` fast path pairing an epoch with its cached value: returns
     * `{ current: true, value }` only when the epoch is still current AND
     * the cached result for that exact witness is a success (zero file
     * re-reads). Any witness change, foreign epoch, inspection error, or
     * cached failure is `{ current: false }` (fail closed; callers fall
     * back to a full `read()` or re-authorization). Never throws.
     */
    readIfEpochCurrent(epoch: WorkspacePolicyEpoch): { current: true; value: T } | { current: false };
}

const WORKSPACE_POLICY_MAX_BYTES = 64 * 1024;
export const USER_WORKSPACE_POLICY_APPROVED_ROOTS_MAX = 256;
const ALLOWED_TOP_LEVEL_KEYS = new Set(["version", "mode", "approvedRoots"]);

function readWitness(policyPath: string): { witness: FileWitness; stat?: fs.BigIntStats } {
    try {
        return readFileWitnessSync(policyPath);
    } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new WorkspaceAuthorizationError(
            "INVALID_WORKSPACE_ROOT",
            `Workspace policy file could not be inspected (${policyPath}): ${detail}`,
        );
    }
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

function readRegularPolicyFile(policyPath: string): { policy: UserWorkspacePolicyFile; witness: FileWitness } {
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
            witness: captureFileWitness(stat),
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
export function createUserWorkspacePolicyStateReader<T>(
    stateRoot: string,
    project: (loaded: LoadedUserWorkspacePolicy) => T,
): UserWorkspacePolicyStateReader<T> {
    const policyPath = resolveUserWorkspacePolicyPath(stateRoot);
    let cachedWitness: FileWitness | undefined;
    let cachedResult:
        | { ok: true; value: T }
        | { ok: false; error: WorkspaceAuthorizationError }
        | undefined;

    const read = (): T => {
        const { witness, stat } = readWitness(policyPath);
        if (cachedWitness && cachedResult && fileWitnessEqual(cachedWitness, witness)) {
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
                const absent: FileWitness = { exists: false };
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

    // Epoch interning: a single-entry cache keyed by the full stat witness.
    // While the witness is unchanged the same frozen token reference is
    // returned; any witness change (edit, create, delete, symlink swap,
    // atomic rename) mints a new token. The token-to-witness mapping lives
    // in a closure WeakMap so `isEpochCurrent` can fail closed for foreign
    // tokens and stay correct even if the file later reverts to an earlier
    // witness. `epoch()` itself only interns the current witness; callers
    // that need validation (regular file, parseable policy) call `read()`
    // first — see `SessionWorkspacePolicy.policyEpoch()`.
    const epochWitnessKeys = new WeakMap<WorkspacePolicyEpoch, string>();
    let internedEpoch: WorkspacePolicyEpoch | undefined;
    let internedEpochKey: string | undefined;
    const witnessKeyOf = (witness: FileWitness): string => witness.exists
        ? `1:${witness.dev}:${witness.ino}:${witness.size}:${witness.mtimeNs}:${witness.ctimeNs}`
        : "0";
    const currentEpochKey = (): string => witnessKeyOf(readWitness(policyPath).witness);
    return {
        read,
        epoch: (): WorkspacePolicyEpoch => {
            const key = currentEpochKey();
            if (internedEpoch !== undefined && internedEpochKey === key) return internedEpoch;
            const token: WorkspacePolicyEpoch = Object.freeze({ _brand: "WorkspacePolicyEpoch" as const });
            epochWitnessKeys.set(token, key);
            internedEpoch = token;
            internedEpochKey = key;
            return token;
        },
        isEpochCurrent: (epoch: WorkspacePolicyEpoch): boolean => {
            const key = epochWitnessKeys.get(epoch);
            if (key === undefined) return false;
            try {
                return currentEpochKey() === key;
            } catch {
                return false;
            }
        },
        readIfEpochCurrent: (epoch: WorkspacePolicyEpoch): { current: true; value: T } | { current: false } => {
            const expectedKey = epochWitnessKeys.get(epoch);
            if (expectedKey === undefined) return { current: false };
            let witness: FileWitness;
            try {
                witness = readWitness(policyPath).witness;
            } catch {
                return { current: false };
            }
            if (witnessKeyOf(witness) !== expectedKey) return { current: false };
            if (cachedWitness && cachedResult && fileWitnessEqual(cachedWitness, witness)) {
                // Cached failure for the current witness fails closed; the
                // caller falls back to a full read()/re-authorization.
                return cachedResult.ok ? { current: true, value: cachedResult.value } : { current: false };
            }
            return { current: false };
        },
    };
}

/**
 * Back-compatible read-only view of {@link createUserWorkspacePolicyStateReader}:
 * identical stat-witness caching and fail-closed parsing, without epochs.
 */
export function createUserWorkspacePolicyReader<T>(
    stateRoot: string,
    project: (loaded: LoadedUserWorkspacePolicy) => T,
): () => T {
    return createUserWorkspacePolicyStateReader(stateRoot, project).read;
}
