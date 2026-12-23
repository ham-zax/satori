import { execFile } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { isRepositoryRelativePath } from '../paths/repository-path';

/**
 * Global flags enforced on every read-only Git invocation in Satori:
 * - `--no-pager`: never spawn a pager process.
 * - `--no-optional-locks`: never acquire `.git/index.lock` or rewrite `.git/index`
 *   during read-only probes (`SECURITY.md` read-only contract).
 * - `-c core.fsmonitor=false`: never execute repository-local `core.fsmonitor`
 *   commands from an untrusted `.git/config`.
 * - `-c core.untrackedCache=false` & `-c core.preloadIndex=false`: avoid optional
 *   index/cache refreshes.
 */
export const READ_ONLY_GIT_GLOBAL_ARGS: readonly string[] = Object.freeze([
    "--no-pager",
    "--no-optional-locks",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.untrackedCache=false",
    "-c",
    "core.preloadIndex=false",
]);

export function buildReadOnlyGitArgs(
    codebaseRoot: string,
    subcommandArgs: readonly string[],
): string[] {
    return [
        ...READ_ONLY_GIT_GLOBAL_ARGS,
        "-C",
        codebaseRoot,
        ...subcommandArgs,
    ];
}

export type GitCheckout = Readonly<{ commit: string | null; dirty: boolean }>;
export const GIT_COMMIT_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const run = promisify(execFile);

const GIT_INDEX_LOCK_WAIT_MS = 10_000;
const GIT_INDEX_LOCK_POLL_MS = 50;

/** Git's private directory for this checkout; a linked worktree keeps its own. */
function gitDirectory(root: string): string | null {
    const entry = join(root, '.git');
    try {
        if (statSync(entry).isDirectory()) return entry;
        const target = /^gitdir: (.+)$/m.exec(readFileSync(entry, 'utf8'))?.[1];
        return target ? resolve(root, target.trim()) : null;
    } catch {
        return null;
    }
}

function modifiedMs(file: string): number | null {
    try {
        return statSync(file).mtimeMs;
    } catch {
        return null;
    }
}

/**
 * Waits while Git is rewriting the working tree, so a sync does not index half a
 * checkout. A lock older than the limit is a crashed Git process, not a running
 * one. This only avoids wasted work: the final source observation stays the safety
 * check. Rebase and merge state can stay open for hours and is not waited on.
 */
export async function waitForGitIndexLock(
    root: string,
    signal?: AbortSignal,
    limitMs = GIT_INDEX_LOCK_WAIT_MS,
): Promise<void> {
    const directory = gitDirectory(root);
    if (!directory) return;
    const lock = join(directory, 'index.lock');
    const deadline = Date.now() + limitMs;
    for (;;) {
        const lockedMs = modifiedMs(lock);
        const now = Date.now();
        if (lockedMs === null || now >= deadline || now - lockedMs >= limitMs) return;
        await delay(GIT_INDEX_LOCK_POLL_MS, undefined, { signal });
    }
}

function checkoutEnvironment(): NodeJS.ProcessEnv {
    // A parent Git process can otherwise redirect commands to a different checkout.
    const env = { ...process.env };
    for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY']) {
        delete env[key];
    }
    return env;
}

/** Commits that local branches point at; empty when they cannot be read. */
export async function observeBranchTips(root: string): Promise<ReadonlySet<string>> {
    if (!existsSync(join(root, '.git'))) return new Set();
    try {
        const { stdout } = await run('git', buildReadOnlyGitArgs(root, [
            'for-each-ref', '--format=%(objectname)', 'refs/heads',
        ]), { env: checkoutEnvironment(), timeout: 3000, maxBuffer: 2 * 1024 * 1024, encoding: 'utf8' });
        return new Set(stdout.split('\n').filter((oid) => GIT_COMMIT_PATTERN.test(oid)));
    } catch {
        return new Set();
    }
}

/** Observe the checkout at this root only. Never inherit a containing repository. */
export async function observeGitCheckout(
    root: string,
    signal?: AbortSignal,
    changedPaths?: Set<string>,
): Promise<GitCheckout | null> {
    if (!existsSync(join(root, '.git'))) return null;
    const env = checkoutEnvironment();
    try {
        const { stdout } = await run('git', buildReadOnlyGitArgs(root, [
            'status', '--porcelain=v2', '--branch', '--no-ahead-behind', '-z',
            // A move must invalidate the old path as well as admitting the new path.
            ...(changedPaths ? ['--untracked-files=all', '--no-renames'] : ['--untracked-files=normal']),
        ]), { env, timeout: 3000, maxBuffer: 2 * 1024 * 1024, signal, encoding: 'utf8' });
        const records = stdout.split('\0');
        const oid = records.find(record => record.startsWith('# branch.oid '))?.slice('# branch.oid '.length);
        if (!oid || (oid !== '(initial)' && !GIT_COMMIT_PATTERN.test(oid))) return null;
        if (changedPaths) {
            const paths = new Set<string>();
            for (const record of records) {
                if (!record || record.startsWith('# ')) continue;
                // Porcelain v2 ordinary and unmerged records have 8 and 10
                // fixed fields. The remaining bytes are one unquoted path.
                const relative = record.startsWith('? ') ? record.slice(2)
                    : record.startsWith('1 ') ? record.split(' ').slice(8).join(' ')
                    : record.startsWith('u ') ? record.split(' ').slice(10).join(' ')
                    : undefined;
                if (!isRepositoryRelativePath(relative)) return null;
                paths.add(relative);
            }
            for (const relative of paths) changedPaths.add(relative);
        }
        return Object.freeze({
            commit: oid === '(initial)' ? null : oid,
            dirty: records.some(record => record.length > 0 && !record.startsWith('# ')),
        });
    } catch {
        signal?.throwIfAborted();
        return null;
    }
}

/** A checkout that moved during generation has no trustworthy revision label. */
export async function stableGitCheckout(root: string, before: GitCheckout | null): Promise<GitCheckout | null> {
    if (!before) return null;
    const after = await observeGitCheckout(root);
    return after && after.commit === before.commit && after.dirty === before.dirty ? after : null;
}
