import { readdirSync, type Dirent } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import * as path from 'node:path';

import { readGitPointerLine, resolveGitCommonDirectory } from '../core/ignore-file-inputs';
import { compareContractStrings } from '../utils/compare-contract-strings';

const MAXIMUM_WORKTREE_ENTRIES = 256;

async function canonicalCheckoutRoot(candidate: string): Promise<string | null> {
    try {
        const resolved = await realpath(candidate);
        return (await lstat(resolved)).isDirectory() ? resolved : null;
    } catch {
        return null;
    }
}

async function verifiedSibling(
    candidate: string,
    canonicalRoot: string,
    commonDir: string,
): Promise<string | null> {
    const resolved = await canonicalCheckoutRoot(candidate);
    if (resolved === null || resolved === canonicalRoot) return null;
    try {
        return (await resolveGitCommonDirectory(resolved)) === commonDir ? resolved : null;
    } catch {
        return null;
    }
}

/**
 * Canonical roots of the other checkouts sharing `canonicalRoot`'s Git common
 * directory. Reads Git metadata files only; malformed or unreadable entries
 * reduce the result instead of throwing.
 */
export async function listSiblingCheckouts(canonicalRoot: string): Promise<string[]> {
    let commonDir: string | null;
    try {
        commonDir = await resolveGitCommonDirectory(canonicalRoot);
    } catch {
        return [];
    }
    if (commonDir === null) return [];

    const candidates: string[] = [];
    // The main checkout keeps its common directory at `<checkout>/.git`;
    // bare repositories have no main checkout.
    if (path.basename(commonDir) === '.git') candidates.push(path.dirname(commonDir));

    const worktreesRoot = path.join(commonDir, 'worktrees');
    let entries: Dirent[] = [];
    try {
        if ((await lstat(worktreesRoot)).isDirectory()) {
            entries = readdirSync(worktreesRoot, { withFileTypes: true });
        }
    } catch {
        // No readable linked-worktree entries; the main checkout can still qualify.
    }
    entries.sort((left, right) => compareContractStrings(left.name, right.name));
    for (const entry of entries.slice(0, MAXIMUM_WORKTREE_ENTRIES)) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
        try {
            const gitFile = (await readGitPointerLine(
                path.join(worktreesRoot, entry.name, 'gitdir'),
                commonDir,
                `worktrees/${entry.name}/gitdir`,
            ))?.trim();
            if (!gitFile || !path.isAbsolute(gitFile)) continue;
            candidates.push(path.dirname(gitFile));
        } catch {
            // Malformed or unreadable worktree administration is skipped.
        }
    }

    const siblings = new Set<string>();
    for (const candidate of candidates) {
        const sibling = await verifiedSibling(candidate, canonicalRoot, commonDir);
        if (sibling !== null) siblings.add(sibling);
    }
    return [...siblings].sort(compareContractStrings);
}
