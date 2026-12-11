import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { CliError } from "./errors.js";
import {
    SATORI_WORKSPACE_POLICY_FILENAME,
    SATORI_WORKSPACE_POLICY_VERSION,
    resolveSatoriStateRoot,
} from "./local-runtime-contract.js";
import { acquireStateFileLock } from "./managed-runtime-store.js";
import { sanitizeTerminalText } from "./terminal-sanitize.js";

export type WorkspacePolicyMode = "automatic" | "approved_only";
export type WorkspacePolicyOperation = "status" | "mode" | "approve" | "revoke";

export interface WorkspacePolicyCommand {
    operation: WorkspacePolicyOperation;
    mode?: WorkspacePolicyMode;
    paths?: readonly string[];
}

export interface PolicyProcessIdentity {
    readonly pid: number;
    readonly bootId?: string;
    readonly processStartTime?: string;
}

export interface WorkspacePolicyCommandOptions {
    homeDir?: string;
    env?: NodeJS.ProcessEnv;
    cwd?: string;
    inspectProcess?: (pid: number) => PolicyProcessIdentity | null;
    now?: () => number;
    lockWaitMs?: number;
}

export interface WorkspacePolicyCommandResult {
    action: "policy";
    operation: WorkspacePolicyOperation;
    policyPath: string;
    exists: boolean;
    mode: WorkspacePolicyMode;
    approvedRoots: string[];
    changed: boolean;
    addedRoots?: string[];
    removedRoots?: string[];
}

interface StoredWorkspacePolicy {
    version: typeof SATORI_WORKSPACE_POLICY_VERSION;
    mode: WorkspacePolicyMode;
    approvedRoots: string[];
}

const WORKSPACE_POLICY_MAX_BYTES = 64 * 1024;
const WORKSPACE_POLICY_APPROVED_ROOTS_MAX = 256;
const ALLOWED_TOP_LEVEL_KEYS = new Set(["version", "mode", "approvedRoots"]);
const WORKSPACE_POLICY_LOCK_FILENAME = ".workspace-policy.lock";
const POLICY_LOCK_WAIT_MS = 5_000;

export function acquireWorkspacePolicyLock(
    stateRoot: string,
    options: Pick<WorkspacePolicyCommandOptions, "inspectProcess" | "now" | "lockWaitMs"> = {},
): () => void {
    fs.mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
    try {
        return acquireStateFileLock(stateRoot, WORKSPACE_POLICY_LOCK_FILENAME, {
            inspectProcess: options.inspectProcess,
            now: options.now,
            waitMs: options.lockWaitMs ?? POLICY_LOCK_WAIT_MS,
        });
    } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new CliError("E_USAGE", sanitizeTerminalText(detail), 2);
    }
}

function compareAsc(a: string, b: string): number {
    return a < b ? -1 : a > b ? 1 : 0;
}

function canonicalizeExistingDirectory(inputPath: string): string {
    const resolved = path.resolve(inputPath);
    let real: string;
    try {
        real = fs.realpathSync.native(resolved);
    } catch {
        throw new CliError(
            "E_USAGE",
            `Cannot approve '${sanitizeTerminalText(inputPath)}': directory does not exist or cannot be resolved.`,
            2,
        );
    }
    let stat: fs.Stats;
    try {
        stat = fs.statSync(real);
    } catch {
        throw new CliError(
            "E_USAGE",
            `Cannot approve '${sanitizeTerminalText(inputPath)}': directory cannot be inspected.`,
            2,
        );
    }
    if (!stat.isDirectory()) {
        throw new CliError(
            "E_USAGE",
            `Cannot approve '${sanitizeTerminalText(inputPath)}': path must be a directory.`,
            2,
        );
    }
    return real;
}

function canonicalizeIfPresent(inputPath: string): string {
    const resolved = path.resolve(inputPath);
    try {
        return fs.realpathSync.native(resolved);
    } catch {
        return resolved;
    }
}

function isPathInsideRoot(candidate: string, root: string): boolean {
    if (root === path.sep) return candidate.startsWith(path.sep);
    return candidate === root || candidate.startsWith(`${root}${path.sep}`);
}

function assertNotSymlinkRegularPolicyFile(policyPath: string): fs.Stats | null {
    let stat: fs.Stats;
    try {
        stat = fs.lstatSync(policyPath);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw new CliError(
            "E_USAGE",
            `Cannot inspect workspace policy file ${sanitizeTerminalText(policyPath)}.`,
            2,
        );
    }
    if (stat.isSymbolicLink()) {
        throw new CliError(
            "E_USAGE",
            `Refusing to use ${sanitizeTerminalText(policyPath)}: workspace policy file must not be a symbolic link.`,
            2,
        );
    }
    if (!stat.isFile()) {
        throw new CliError(
            "E_USAGE",
            `Refusing to use ${sanitizeTerminalText(policyPath)}: workspace policy file must be a regular file.`,
            2,
        );
    }
    return stat;
}

function parsePolicyJson(raw: string, policyPath: string): StoredWorkspacePolicy {
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        throw new CliError(
            "E_USAGE",
            `Workspace policy file contains invalid JSON: ${sanitizeTerminalText(policyPath)}`,
            2,
        );
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new CliError(
            "E_USAGE",
            `Workspace policy file must be a JSON object: ${sanitizeTerminalText(policyPath)}`,
            2,
        );
    }
    const record = parsed as Record<string, unknown>;
    for (const key of Object.keys(record)) {
        if (!ALLOWED_TOP_LEVEL_KEYS.has(key)) {
            throw new CliError(
                "E_USAGE",
                `Workspace policy file contains unexpected field '${sanitizeTerminalText(key)}': ${sanitizeTerminalText(policyPath)}`,
                2,
            );
        }
    }
    if (record.version !== SATORI_WORKSPACE_POLICY_VERSION) {
        throw new CliError(
            "E_USAGE",
            `Workspace policy file must have version ${SATORI_WORKSPACE_POLICY_VERSION}: ${sanitizeTerminalText(policyPath)}`,
            2,
        );
    }
    if (record.mode !== "automatic" && record.mode !== "approved_only") {
        throw new CliError(
            "E_USAGE",
            `Workspace policy file mode must be 'automatic' or 'approved_only': ${sanitizeTerminalText(policyPath)}`,
            2,
        );
    }
    if (
        !Array.isArray(record.approvedRoots)
        || record.approvedRoots.length > WORKSPACE_POLICY_APPROVED_ROOTS_MAX
    ) {
        throw new CliError(
            "E_USAGE",
            `Workspace policy file approvedRoots must be an array of at most ${WORKSPACE_POLICY_APPROVED_ROOTS_MAX} absolute paths: ${sanitizeTerminalText(policyPath)}`,
            2,
        );
    }
    const approvedRoots: string[] = [];
    for (const entry of record.approvedRoots) {
        if (typeof entry !== "string" || entry.length === 0 || !path.isAbsolute(entry)) {
            throw new CliError(
                "E_USAGE",
                `Workspace policy file approvedRoots entries must be absolute path strings: ${sanitizeTerminalText(policyPath)}`,
                2,
            );
        }
        approvedRoots.push(entry);
    }
    return {
        version: SATORI_WORKSPACE_POLICY_VERSION,
        mode: record.mode,
        approvedRoots,
    };
}

function readExistingPolicy(policyPath: string): StoredWorkspacePolicy | null {
    const stat = assertNotSymlinkRegularPolicyFile(policyPath);
    if (!stat) return null;
    if (stat.size < 0 || stat.size > WORKSPACE_POLICY_MAX_BYTES) {
        throw new CliError(
            "E_USAGE",
            `Workspace policy file exceeds ${WORKSPACE_POLICY_MAX_BYTES} bytes: ${sanitizeTerminalText(policyPath)}`,
            2,
        );
    }
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
    let fd: number;
    try {
        fd = fs.openSync(policyPath, flags);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw new CliError(
            "E_USAGE",
            `Cannot read workspace policy file ${sanitizeTerminalText(policyPath)}.`,
            2,
        );
    }
    try {
        const buffer = Buffer.allocUnsafe(WORKSPACE_POLICY_MAX_BYTES + 1);
        let offset = 0;
        for (;;) {
            const readBytes = fs.readSync(fd, buffer, offset, buffer.length - offset, null);
            if (readBytes <= 0) break;
            offset += readBytes;
            if (offset > WORKSPACE_POLICY_MAX_BYTES) {
                throw new CliError(
                    "E_USAGE",
                    `Workspace policy file exceeds ${WORKSPACE_POLICY_MAX_BYTES} bytes: ${sanitizeTerminalText(policyPath)}`,
                    2,
                );
            }
        }
        return parsePolicyJson(buffer.subarray(0, offset).toString("utf8"), policyPath);
    } finally {
        fs.closeSync(fd);
    }
}

function writePolicyAtomic(policyPath: string, policy: StoredWorkspacePolicy): void {
    const content = `${JSON.stringify(policy, null, 2)}\n`;
    if (Buffer.byteLength(content, "utf8") > WORKSPACE_POLICY_MAX_BYTES) {
        throw new CliError(
            "E_USAGE",
            `Workspace policy exceeds ${WORKSPACE_POLICY_MAX_BYTES} bytes.`,
            2,
        );
    }
    fs.mkdirSync(path.dirname(policyPath), { recursive: true, mode: 0o700 });
    const temporaryPath = `${policyPath}.${randomUUID()}.tmp`;
    try {
        fs.writeFileSync(temporaryPath, content, { encoding: "utf8", mode: 0o600, flag: "wx" });
        if (process.platform !== "win32") {
            fs.chmodSync(temporaryPath, 0o600);
        }
        assertNotSymlinkRegularPolicyFile(policyPath);
        fs.renameSync(temporaryPath, policyPath);
    } finally {
        fs.rmSync(temporaryPath, { force: true });
    }
}

export function resolveWorkspacePolicyPath(options: WorkspacePolicyCommandOptions = {}): {
    homeDir: string;
    stateRoot: string;
    policyPath: string;
} {
    const homeDir = options.homeDir ?? os.homedir();
    const env = options.env ?? process.env;
    const stateRoot = resolveSatoriStateRoot({
        configured: env.SATORI_STATE_ROOT,
        homeDir,
    });
    return {
        homeDir,
        stateRoot,
        policyPath: path.join(stateRoot, SATORI_WORKSPACE_POLICY_FILENAME),
    };
}

export function executeWorkspacePolicyCommand(
    command: WorkspacePolicyCommand,
    options: WorkspacePolicyCommandOptions = {},
): WorkspacePolicyCommandResult {
    const cwd = options.cwd ?? process.cwd();
    const { homeDir, stateRoot, policyPath } = resolveWorkspacePolicyPath(options);

    if (command.operation === "status") {
        const existing = readExistingPolicy(policyPath);
        return {
            action: "policy",
            operation: "status",
            policyPath,
            exists: existing !== null,
            mode: existing?.mode ?? "automatic",
            approvedRoots: existing ? [...existing.approvedRoots] : [],
            changed: false,
        };
    }

    if (command.operation === "mode") {
        const nextMode = command.mode;
        if (nextMode !== "automatic" && nextMode !== "approved_only") {
            throw new CliError("E_USAGE", "policy mode requires 'automatic' or 'approved_only'.", 2);
        }
        const releaseLock = acquireWorkspacePolicyLock(stateRoot, options);
        try {
            const existing = readExistingPolicy(policyPath);
            const currentRoots = existing ? [...existing.approvedRoots] : [];
            const changed = existing === null || existing.mode !== nextMode;
            const nextPolicy: StoredWorkspacePolicy = {
                version: SATORI_WORKSPACE_POLICY_VERSION,
                mode: nextMode,
                approvedRoots: currentRoots,
            };
            if (changed) {
                writePolicyAtomic(policyPath, nextPolicy);
            }
            return {
                action: "policy",
                operation: "mode",
                policyPath,
                exists: true,
                mode: nextPolicy.mode,
                approvedRoots: nextPolicy.approvedRoots,
                changed,
            };
        } finally {
            releaseLock();
        }
    }

    if (command.operation === "approve") {
        const requested = command.paths ?? [];
        if (requested.length === 0) {
            throw new CliError("E_USAGE", "policy approve requires at least one directory path.", 2);
        }
        const canonicalHome = canonicalizeIfPresent(homeDir);
        const canonicalStateRoot = canonicalizeIfPresent(stateRoot);
        const validatedCandidates: string[] = [];

        for (const raw of requested) {
            const candidate = path.isAbsolute(raw) ? raw : path.resolve(cwd, raw);
            const canonical = canonicalizeExistingDirectory(candidate);
            if (
                canonical === path.sep
                || canonical === canonicalHome
                || isPathInsideRoot(canonical, canonicalStateRoot)
            ) {
                throw new CliError(
                    "E_USAGE",
                    `Cannot approve broad or internal Satori directory: ${sanitizeTerminalText(canonical)}`,
                    2,
                );
            }
            validatedCandidates.push(canonical);
        }

        const releaseLock = acquireWorkspacePolicyLock(stateRoot, options);
        try {
            const existing = readExistingPolicy(policyPath);
            const rootsSet = new Set(existing?.approvedRoots ?? []);
            const addedRoots: string[] = [];

            for (const canonical of validatedCandidates) {
                if (!rootsSet.has(canonical)) {
                    rootsSet.add(canonical);
                    addedRoots.push(canonical);
                }
            }

            const nextRoots = [...rootsSet].sort(compareAsc);
            if (nextRoots.length > WORKSPACE_POLICY_APPROVED_ROOTS_MAX) {
                throw new CliError(
                    "E_USAGE",
                    `Approved workspace roots exceed the maximum of ${WORKSPACE_POLICY_APPROVED_ROOTS_MAX}.`,
                    2,
                );
            }
            const nextPolicy: StoredWorkspacePolicy = {
                version: SATORI_WORKSPACE_POLICY_VERSION,
                mode: existing?.mode ?? "automatic",
                approvedRoots: nextRoots,
            };
            const changed = existing === null || addedRoots.length > 0;
            if (changed) {
                writePolicyAtomic(policyPath, nextPolicy);
            }
            return {
                action: "policy",
                operation: "approve",
                policyPath,
                exists: true,
                mode: nextPolicy.mode,
                approvedRoots: nextPolicy.approvedRoots,
                changed,
                addedRoots: addedRoots.sort(compareAsc),
            };
        } finally {
            releaseLock();
        }
    }

    // revoke
    const requested = command.paths ?? [];
    if (requested.length === 0) {
        throw new CliError("E_USAGE", "policy revoke requires at least one directory path.", 2);
    }
    const targets = new Set<string>();
    for (const raw of requested) {
        const resolved = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(cwd, raw);
        targets.add(resolved);
        targets.add(canonicalizeIfPresent(resolved));
    }

    const releaseLock = acquireWorkspacePolicyLock(stateRoot, options);
    try {
        const existing = readExistingPolicy(policyPath);
        if (!existing) {
            return {
                action: "policy",
                operation: "revoke",
                policyPath,
                exists: false,
                mode: "automatic",
                approvedRoots: [],
                changed: false,
                removedRoots: [],
            };
        }

        const kept: string[] = [];
        const removedRoots: string[] = [];
        for (const entry of existing.approvedRoots) {
            if (targets.has(entry) || targets.has(canonicalizeIfPresent(entry))) {
                removedRoots.push(entry);
            } else {
                kept.push(entry);
            }
        }
        const changed = removedRoots.length > 0;
        const nextPolicy: StoredWorkspacePolicy = {
            version: SATORI_WORKSPACE_POLICY_VERSION,
            mode: existing.mode,
            approvedRoots: kept,
        };
        if (changed) {
            writePolicyAtomic(policyPath, nextPolicy);
        }
        return {
            action: "policy",
            operation: "revoke",
            policyPath,
            exists: true,
            mode: nextPolicy.mode,
            approvedRoots: nextPolicy.approvedRoots,
            changed,
            removedRoots,
        };
    } finally {
        releaseLock();
    }
}

export function formatWorkspacePolicyText(result: WorkspacePolicyCommandResult): string {
    const lines: string[] = [
        `Workspace policy: ${result.mode}${result.exists ? "" : " (default; no policy file)"}`,
        `Policy file: ${sanitizeTerminalText(result.policyPath)}`,
    ];
    if (result.addedRoots && result.addedRoots.length > 0) {
        lines.push(`Approved: ${result.addedRoots.map(sanitizeTerminalText).join(", ")}`);
    }
    if (result.removedRoots && result.removedRoots.length > 0) {
        lines.push(`Revoked: ${result.removedRoots.map(sanitizeTerminalText).join(", ")}`);
    }
    if (result.approvedRoots.length === 0) {
        lines.push("Approved roots: (none)");
    } else {
        lines.push("Approved roots:");
        for (const root of result.approvedRoots) {
            lines.push(`  - ${sanitizeTerminalText(root)}`);
        }
    }
    if (result.mode === "approved_only" && result.approvedRoots.length === 0) {
        lines.push("Note: approved_only with no approved roots denies all implicit local sessions until a repository is approved.");
    }
    return `${lines.join("\n")}\n`;
}
