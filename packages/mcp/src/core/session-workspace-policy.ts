import fs from "node:fs";
import path from "node:path";
import {
    WorkspaceAuthorizationError,
    type WorkspaceAuthorizationCode,
} from "./session-workspace-roots.js";
import {
    createUserWorkspacePolicyStateReader,
    type LoadedUserWorkspacePolicy,
    type UserWorkspacePolicyMode,
    type WorkspacePolicyEpoch,
} from "./user-workspace-policy-file.js";

export {
    WorkspaceAuthorizationError,
    type WorkspaceAuthorizationCode,
    type UserWorkspacePolicyMode,
    type WorkspacePolicyEpoch,
};

/**
 * Canonical workspace authorization for one MCP session.
 *
 * Explicit sessions (`SATORI_SESSION_ROOTS_JSON`) are immutable: roots are
 * fixed at construction from launcher configuration.
 *
 * Implicit local sessions (`allowImplicitBroadContainerRoot: true`) consult
 * `<stateRoot>/workspace-policy.json` behind a stat witness:
 * - Missing file or `mode: "automatic"`: authorizes non-broad launch roots plus
 *   descendant Git repositories under `$HOME` (and `/` only when launched from
 *   `/`), while destructive operations (`clear`) stay bounded to launch scope.
 * - `mode: "approved_only"`: literal allow list — only `approvedRoots` are
 *   authorized (for both normal and destructive operations).
 * - Malformed, symlinked, or unreadable policy file: fails closed.
 */

export type AuthorizedWorkspacePath = Readonly<{
    workspaceRoot: string;
    canonicalPath: string;
    relativePath: string;
}>;

/** Serializable configuration for reproducing an exact SessionWorkspacePolicy in a child worker. */
export type SessionWorkspacePolicyDescriptor = Readonly<{
    roots: readonly string[];
    homeDirectory: string;
    stateRoot: string;
    allowBroadRoots: boolean;
    allowImplicitBroadContainerRoot: boolean;
}>;

export function parseSessionWorkspacePolicyDescriptor(value: unknown): SessionWorkspacePolicyDescriptor {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new Error("Workspace policy descriptor must be an object.");
    }
    const record = value as Record<string, unknown>;
    if (
        !Array.isArray(record.roots)
        || record.roots.length === 0
        || record.roots.length > 16
        || !record.roots.every((entry) => typeof entry === "string" && path.isAbsolute(entry))
    ) {
        throw new Error("Workspace policy descriptor roots must be 1-16 absolute path strings.");
    }
    if (typeof record.homeDirectory !== "string" || !path.isAbsolute(record.homeDirectory)) {
        throw new Error("Workspace policy descriptor homeDirectory must be an absolute path string.");
    }
    if (typeof record.stateRoot !== "string" || !path.isAbsolute(record.stateRoot)) {
        throw new Error("Workspace policy descriptor stateRoot must be an absolute path string.");
    }
    if (
        typeof record.allowBroadRoots !== "boolean"
        || typeof record.allowImplicitBroadContainerRoot !== "boolean"
    ) {
        throw new Error("Workspace policy descriptor flags must be booleans.");
    }
    return Object.freeze({
        roots: Object.freeze([...record.roots]),
        homeDirectory: record.homeDirectory,
        stateRoot: record.stateRoot,
        allowBroadRoots: record.allowBroadRoots,
        allowImplicitBroadContainerRoot: record.allowImplicitBroadContainerRoot,
    });
}

/**
 * Narrow Core port adapter: returns whether `policy` authorizes reading a
 * sibling checkout root, silently returning false on denial. Without a policy,
 * returns undefined so library callers never read sibling checkouts.
 */
export function createSiblingRootAuthorizer(
    policy: SessionWorkspacePolicy | undefined,
): ((siblingRoot: string) => boolean) | undefined {
    if (!policy) return undefined;
    return (siblingRoot: string): boolean => {
        try {
            policy.authorizeRoot(siblingRoot);
            return true;
        } catch {
            return false;
        }
    };
}

export interface SessionWorkspacePolicy {
    readonly roots: readonly string[];
    authorizeRoot(candidateRoot: string): AuthorizedWorkspacePath;
    authorizePath(candidatePath: string): AuthorizedWorkspacePath;
    authorizeDestructiveRoot(candidateRoot: string): AuthorizedWorkspacePath;
    /** Returns the immutable descriptor needed to enforce this exact policy in a child worker. */
    describePolicy?(): SessionWorkspacePolicyDescriptor;
    /**
     * Epoch of the user workspace policy right now. Explicit sessions return
     * one frozen constant (currency by identity, zero syscalls). Implicit
     * sessions validate the current policy file and return its interned
     * stat-witness epoch; throws `WorkspaceAuthorizationError` when the
     * policy file is malformed, symlinked, or unreadable (fail closed).
     */
    policyEpoch?(): WorkspacePolicyEpoch;
    /**
     * Fast currency check for a previously captured epoch: one `lstatSync`
     * of `workspace-policy.json` for implicit sessions (zero syscalls for
     * explicit sessions). Returns `false` on any policy-file change or
     * inspection error — never throws.
     */
    policyEpochIsCurrent?(epoch: WorkspacePolicyEpoch): boolean;
    /**
     * Zero-staleness child authorization for callers that batch many files
     * under one root authorized moments earlier. Returns `true` only when
     * the epoch is still current, `canonicalPath` is inside
     * `authorizedRoot`, and the exact broad-root/`stateRoot` exclusions of
     * `authorize()` pass. Caller contract: `authorizedRoot` must be the
     * `canonicalPath` returned by `authorizeRoot` under the same policy
     * generation as `epoch` (pair them atomically, then re-verify currency
     * per use); this method never re-derives root membership and never
     * throws — any doubt is `false`, i.e. re-authorize via `authorizePath`.
     */
    authorizeCanonicalChild?(authorizedRoot: string, canonicalPath: string, epoch: WorkspacePolicyEpoch): boolean;
}

/**
 * Resolve to an absolute path and, when the target exists, its real path
 * (follows symlinks). For non-existent paths, resolve the deepest existing
 * ancestor and re-append the missing suffix, so a symlinked prefix cannot
 * smuggle a not-yet-existing path outside the root. Non-existent paths with
 * no resolvable ancestor keep path.resolve output so `..` segments are still
 * collapsed.
 *
 * A path that passes through a dangling symlink (a symlink whose target
 * cannot be resolved) never falls back to its lexical form: the real target
 * cannot be established, so the path is denied with
 * `INVALID_WORKSPACE_ROOT` rather than authorized lexically.
 */
function canonicalizePath(inputPath: string): string {
    const resolved = path.resolve(inputPath);
    try {
        return fs.realpathSync.native(resolved);
    } catch {
        if (containsDanglingSymlink(resolved)) {
            throw new WorkspaceAuthorizationError(
                "INVALID_WORKSPACE_ROOT",
                `Path resolves through a dangling symlink and cannot be authorized: ${resolved}`,
            );
        }
        const missingParts: string[] = [];
        let current = resolved;
        for (;;) {
            try {
                const real = fs.realpathSync.native(current);
                if (missingParts.length === 0) {
                    return real;
                }
                return path.join(real, ...missingParts.reverse());
            } catch {
                const parent = path.dirname(current);
                if (parent === current) {
                    return resolved;
                }
                missingParts.push(path.basename(current));
                current = parent;
            }
        }
    }
}

/**
 * True when any component of the resolved absolute path is a symlink whose
 * target cannot be resolved (a dangling symlink). Walks components with
 * `lstat` so intermediate symlinks are inspected without following them;
 * a component that does not exist ends the walk (nothing beyond it can be
 * a symlink).
 */
function containsDanglingSymlink(resolvedPath: string): boolean {
    const root = path.parse(resolvedPath).root;
    let current = root;
    const components = resolvedPath.slice(root.length).split(path.sep);
    for (const component of components) {
        if (component.length === 0) {
            continue;
        }
        current = path.join(current, component);
        let stats: fs.Stats;
        try {
            stats = fs.lstatSync(current);
        } catch {
            // Component does not exist; nothing beyond it can be a symlink.
            return false;
        }
        if (stats.isSymbolicLink()) {
            try {
                fs.realpathSync.native(current);
            } catch {
                // Symlink whose target cannot be resolved: dangling.
                return true;
            }
        }
    }
    return false;
}

/**
 * Separator-boundary containment of a canonical path inside a canonical root.
 * Never a string-prefix match: `/repo` does not contain `/repo-other`.
 */
function isPathInsideRoot(canonicalPath: string, canonicalRoot: string): boolean {
    if (canonicalRoot === path.sep) {
        return canonicalPath.startsWith(path.sep);
    }
    return canonicalPath === canonicalRoot || canonicalPath.startsWith(`${canonicalRoot}${path.sep}`);
}

function normalizeRelativePath(value: string): string {
    return value.replace(/\\/g, "/");
}

function isGitProjectDirectory(candidateDir: string): boolean {
    const dirStat = fs.lstatSync(candidateDir, { throwIfNoEntry: false });
    if (!dirStat || !dirStat.isDirectory()) return false;
    const dotGitStat = fs.lstatSync(path.join(candidateDir, ".git"), { throwIfNoEntry: false });
    return dotGitStat !== undefined && (dotGitStat.isDirectory() || dotGitStat.isFile());
}

function reduceCanonicalRoots(canonicalRoots: readonly string[]): readonly string[] {
    const reducedRoots: string[] = [];
    const sorted = [...canonicalRoots].sort((a, b) => a.length - b.length);
    for (const root of sorted) {
        if (reducedRoots.some((kept) => isPathInsideRoot(root, kept))) {
            continue;
        }
        reducedRoots.push(root);
    }
    return Object.freeze(reducedRoots);
}

type ProjectedUserPolicy =
    | Readonly<{ mode: "automatic" }>
    | Readonly<{
        mode: "approved_only";
        approvedRoots: readonly string[];
        hasExplicitChildUnderStateRoot: boolean;
    }>;

export function createSessionWorkspacePolicy(input: {
    roots: readonly string[];
    homeDirectory: string;
    stateRoot: string;
    allowBroadRoots?: boolean;
    /**
     * Set only when `roots` fell back to `[process.cwd()]` because no explicit
     * `SATORI_SESSION_ROOTS_JSON` was supplied. Enables user-controlled
     * workspace admission (`automatic` default: launch roots plus descendant
     * Git repositories under `$HOME`, or `/` when launched from `/`; literal
     * `approved_only` via `<stateRoot>/workspace-policy.json`).
     */
    allowImplicitBroadContainerRoot?: boolean;
}): SessionWorkspacePolicy {
    const allowBroadRoots = input.allowBroadRoots === true;
    const allowImplicitBroadContainerRoot = input.allowImplicitBroadContainerRoot === true;

    const canonicalRoots: string[] = [];
    for (const root of input.roots) {
        if (typeof root !== "string" || !path.isAbsolute(root)) {
            throw new WorkspaceAuthorizationError(
                "INVALID_WORKSPACE_ROOT",
                `Workspace roots must be absolute paths; rejected root: ${String(root)}`,
            );
        }
        canonicalRoots.push(canonicalizePath(root));
    }

    const canonicalHome = canonicalizePath(input.homeDirectory);
    const canonicalStateRoot = canonicalizePath(input.stateRoot);

    const isBroadPath = (canonicalPath: string): boolean =>
        canonicalPath === path.sep
        || canonicalPath === canonicalHome
        || canonicalPath === canonicalStateRoot;

    const isAllowedImplicitContainer = (canonicalPath: string): boolean =>
        allowImplicitBroadContainerRoot
        && !isPathInsideRoot(canonicalPath, canonicalStateRoot)
        && (canonicalPath === canonicalHome || canonicalPath === path.sep);

    if (!allowBroadRoots) {
        for (const root of canonicalRoots) {
            if (isBroadPath(root) && !isAllowedImplicitContainer(root)) {
                throw new WorkspaceAuthorizationError(
                    "BROAD_ROOT_NOT_ALLOWED",
                    `Broad workspace root is not allowed without allowBroadRoots: ${root}`,
                );
            }
        }
    }

    // Reduce duplicate and nested roots to the narrowest set that expresses
    // the same authority: a root contained in another root adds nothing.
    const roots = reduceCanonicalRoots(canonicalRoots);
    const hasExplicitChildUnderStateRoot = roots.some(
        (root) => root !== canonicalStateRoot && isPathInsideRoot(root, canonicalStateRoot),
    );
    const implicitContainerRoots = new Set(
        !allowBroadRoots
            ? roots.filter((root) => isAllowedImplicitContainer(root))
            : [],
    );

    // Automatic Git-project discovery containers for implicit local sessions:
    // always includes `$HOME` (unless `$HOME` lies inside `stateRoot`), plus
    // `/` only when `/` itself was an implicit container launch root. This
    // stays independent of `allowBroadRoots` so relaxing broad-root launch
    // validation never narrows sibling Git discovery from an ordinary repo.
    const automaticContainerRoots = new Set<string>(implicitContainerRoots);
    if (
        allowImplicitBroadContainerRoot
        && !isPathInsideRoot(canonicalHome, canonicalStateRoot)
    ) {
        automaticContainerRoots.add(canonicalHome);
    }

    const projectUserPolicy = (loaded: LoadedUserWorkspacePolicy): ProjectedUserPolicy => {
        if (loaded.kind === "absent") {
            return Object.freeze({ mode: "automatic" });
        }
        const canonicalApproved: string[] = [];
        for (const entry of loaded.policy.approvedRoots) {
            const canonical = canonicalizePath(entry);
            if (!allowBroadRoots && isBroadPath(canonical)) {
                throw new WorkspaceAuthorizationError(
                    "BROAD_ROOT_NOT_ALLOWED",
                    `Broad approved workspace root is not allowed without allowBroadRoots: ${canonical}`,
                );
            }
            canonicalApproved.push(canonical);
        }
        if (loaded.policy.mode === "automatic") {
            return Object.freeze({ mode: "automatic" });
        }
        const reducedApproved = reduceCanonicalRoots(canonicalApproved);
        return Object.freeze({
            mode: "approved_only",
            approvedRoots: reducedApproved,
            hasExplicitChildUnderStateRoot: reducedApproved.some(
                (root) => root !== canonicalStateRoot && isPathInsideRoot(root, canonicalStateRoot),
            ),
        });
    };

    const userPolicyStateReader = allowImplicitBroadContainerRoot
        ? createUserWorkspacePolicyStateReader(canonicalStateRoot, projectUserPolicy)
        : undefined;
    const readUserPolicy = userPolicyStateReader?.read;

    const resolveImplicitGitProjectRoot = (canonicalPath: string, containerRoot: string): string | null => {
        let cursor = canonicalPath;
        for (;;) {
            if (
                cursor === containerRoot
                || cursor === path.sep
                || cursor === canonicalHome
                || isPathInsideRoot(cursor, canonicalStateRoot)
                || !isPathInsideRoot(cursor, containerRoot)
            ) {
                return null;
            }
            if (isGitProjectDirectory(cursor)) {
                return cursor;
            }
            const parent = path.dirname(cursor);
            if (parent === cursor) return null;
            cursor = parent;
        }
    };

    const authorizedPath = (workspaceRoot: string, canonicalPath: string): AuthorizedWorkspacePath => Object.freeze({
        workspaceRoot,
        canonicalPath,
        relativePath: normalizeRelativePath(path.relative(workspaceRoot, canonicalPath)),
    });

    const authorize = (
        candidate: string,
        options: { allowAutomaticDiscovery: boolean },
    ): AuthorizedWorkspacePath => {
        if (typeof candidate !== "string" || !path.isAbsolute(candidate)) {
            throw new WorkspaceAuthorizationError(
                "INVALID_WORKSPACE_ROOT",
                `Authorization candidates must be absolute paths; rejected candidate: ${String(candidate)}`,
            );
        }
        const userPolicy = readUserPolicy?.();
        const canonicalPath = canonicalizePath(candidate);

        if (userPolicy?.mode === "approved_only") {
            const isBlockedStateSubpath = !userPolicy.hasExplicitChildUnderStateRoot
                && isPathInsideRoot(canonicalPath, canonicalStateRoot);
            if (!allowBroadRoots && (isBroadPath(canonicalPath) || isBlockedStateSubpath)) {
                throw new WorkspaceAuthorizationError(
                    "BROAD_ROOT_NOT_ALLOWED",
                    "Broad path is not authorized.",
                );
            }
            for (const root of userPolicy.approvedRoots) {
                if (isPathInsideRoot(canonicalPath, root)) {
                    return authorizedPath(root, canonicalPath);
                }
            }
            throw new WorkspaceAuthorizationError(
                "ROOT_NOT_AUTHORIZED",
                "Path is not in the approved_only workspace allow list. Report the blocked path and ask the user to approve access if needed.",
            );
        }

        const isBlockedStateSubpath = !hasExplicitChildUnderStateRoot
            && isPathInsideRoot(canonicalPath, canonicalStateRoot);
        if (!allowBroadRoots && (isBroadPath(canonicalPath) || isBlockedStateSubpath)) {
            throw new WorkspaceAuthorizationError(
                "BROAD_ROOT_NOT_ALLOWED",
                "Broad path is not authorized.",
            );
        }
        for (const root of roots) {
            if (implicitContainerRoots.has(root)) continue;
            if (isPathInsideRoot(canonicalPath, root)) {
                return authorizedPath(root, canonicalPath);
            }
        }
        const containers = options.allowAutomaticDiscovery
            ? automaticContainerRoots
            : implicitContainerRoots;
        for (const containerRoot of containers) {
            if (!isPathInsideRoot(canonicalPath, containerRoot)) continue;
            const projectRoot = resolveImplicitGitProjectRoot(canonicalPath, containerRoot);
            if (projectRoot) {
                return authorizedPath(projectRoot, canonicalPath);
            }
        }
        throw new WorkspaceAuthorizationError(
            "ROOT_NOT_AUTHORIZED",
            "Path is outside this session's workspace scope. Report the blocked path and ask the user about access if needed.",
        );
    };

    // Policy epoch: explicit sessions are immutable, so one frozen constant
    // token is current forever (identity check, zero syscalls). Implicit
    // sessions delegate to the policy-file state reader: currency is a
    // single stat-witness comparison, so a mid-scan edit, creation,
    // deletion, symlink replacement, or atomic rename of
    // workspace-policy.json stale-checks every captured epoch immediately
    // while authorization itself stays in this module.
    const constantPolicyEpoch: WorkspacePolicyEpoch = Object.freeze({ _brand: "WorkspacePolicyEpoch" as const });
    const policyEpoch = (): WorkspacePolicyEpoch => {
        if (!userPolicyStateReader) return constantPolicyEpoch;
        // Validate before minting: read() fails closed on a malformed,
        // symlinked, or unreadable policy file.
        userPolicyStateReader.read();
        return userPolicyStateReader.epoch();
    };
    const policyEpochIsCurrent = (epoch: WorkspacePolicyEpoch): boolean =>
        userPolicyStateReader ? userPolicyStateReader.isEpochCurrent(epoch) : epoch === constantPolicyEpoch;
    const authorizeCanonicalChild = (
        authorizedRoot: string,
        canonicalPath: string,
        epoch: WorkspacePolicyEpoch,
    ): boolean => {
        // One stat witness for implicit sessions (zero syscalls, identity
        // check, for explicit): the current epoch's cached projected policy
        // is reused directly, replacing the former epoch-currency lstat
        // plus a second read() lstat. Any doubt is false (re-authorize).
        let userPolicy: ProjectedUserPolicy | undefined;
        if (userPolicyStateReader) {
            const checked = userPolicyStateReader.readIfEpochCurrent(epoch);
            if (!checked.current) return false;
            userPolicy = checked.value;
        } else if (epoch !== constantPolicyEpoch) {
            return false;
        }
        if (!path.isAbsolute(authorizedRoot) || !path.isAbsolute(canonicalPath)) return false;
        if (!isPathInsideRoot(canonicalPath, authorizedRoot)) return false;
        // The exact broad-root and stateRoot exclusions of authorize(), for
        // both the approved_only and automatic branches (no policy logic is
        // duplicated outside this module).
        if (userPolicy?.mode === "approved_only") {
            const isBlockedStateSubpath = !userPolicy.hasExplicitChildUnderStateRoot
                && isPathInsideRoot(canonicalPath, canonicalStateRoot);
            if (!allowBroadRoots && (isBroadPath(canonicalPath) || isBlockedStateSubpath)) return false;
            return true;
        }
        const isBlockedStateSubpath = !hasExplicitChildUnderStateRoot
            && isPathInsideRoot(canonicalPath, canonicalStateRoot);
        if (!allowBroadRoots && (isBroadPath(canonicalPath) || isBlockedStateSubpath)) return false;
        return true;
    };

    const policyDescriptor: SessionWorkspacePolicyDescriptor = Object.freeze({
        roots,
        homeDirectory: canonicalHome,
        stateRoot: canonicalStateRoot,
        allowBroadRoots,
        allowImplicitBroadContainerRoot,
    });
    const sessionPolicy: SessionWorkspacePolicy = {
        roots,
        authorizeRoot: (candidateRoot: string): AuthorizedWorkspacePath =>
            authorize(candidateRoot, { allowAutomaticDiscovery: true }),
        authorizePath: (candidatePath: string): AuthorizedWorkspacePath =>
            authorize(candidatePath, { allowAutomaticDiscovery: true }),
        authorizeDestructiveRoot: (candidateRoot: string): AuthorizedWorkspacePath =>
            authorize(candidateRoot, { allowAutomaticDiscovery: false }),
        describePolicy: () => policyDescriptor,
        policyEpoch,
        policyEpochIsCurrent,
        authorizeCanonicalChild,
    };
    // Epoch and descriptor methods are deliberately non-enumerable: an
    // object-spread test double that overrides authorizePath/authorizeRoot must
    // not silently inherit an epoch or descriptor inconsistent with its override.
    for (const method of ["describePolicy", "policyEpoch", "policyEpochIsCurrent", "authorizeCanonicalChild"] as const) {
        Object.defineProperty(sessionPolicy, method, { enumerable: false });
    }
    return Object.freeze(sessionPolicy);
}
