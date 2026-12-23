import { readdirSync } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import * as path from 'node:path';
import {
    openRegularFileInsideRootNoFollow,
    readFileHandleExactly,
    verifyStableFileObservation,
} from '../sync/root-bound-fs';
import { compareContractStrings } from '../utils/compare-contract-strings';
import { createIndexIgnoreMatcher } from './ignore-matcher';

/**
 * Owner of the file-based ignore pattern list for one codebase root.
 *
 * Precedence, lowest to highest (the matcher is last-match-wins):
 *   .git/info/exclude -> root .gitignore -> nested .gitignore files
 *   (parent before child) -> .satoriignore
 * Nested files are translated to root-relative patterns so one flat list can
 * represent them.
 */

const MAXIMUM_CONTROL_FILE_BYTES = 1_048_576;
/** A git pointer file (`gitdir:`, `commondir`) is one short line. */
const MAXIMUM_GIT_POINTER_BYTES = 4096;

export function parseIgnorePatterns(content: string): string[] {
    return content
        .split('\n')
        .map((line) => line.endsWith('\r') ? line.slice(0, -1) : line)
        .filter((line) => line.length > 0 && !line.startsWith('#'));
}

/** Read a policy control file: root-bound, never through a symlink, size-capped, stable. */
export async function readPolicyControlFile(
    filePath: string,
    canonicalRoot: string,
    label: string,
    maximumBytes: number = MAXIMUM_CONTROL_FILE_BYTES,
): Promise<Buffer> {
    const handle = await openRegularFileInsideRootNoFollow(filePath, canonicalRoot);
    try {
        const stat = await handle.stat();
        if (stat.size > maximumBytes) {
            throw new Error(`${label} exceeds the ${maximumBytes}-byte policy limit.`);
        }
        const content = await readFileHandleExactly(handle, stat.size);
        await verifyStableFileObservation(handle, filePath, canonicalRoot, stat, {
            rejectFinalSymlink: true,
        });
        return content;
    } finally {
        await handle.close().catch(() => undefined);
    }
}

// Directory names are literal path text; keep glob syntax in them inert.
function escapeGlobLiteral(value: string): string {
    return value.replace(/[\\*?[\]!#]/g, '\\$&');
}

/**
 * Translate the patterns of `<directory>/.gitignore` into root-relative
 * patterns. `directory` is root-relative with POSIX separators.
 */
export function translateNestedGitignorePatterns(
    directory: string,
    patterns: readonly string[],
): string[] {
    const prefix = escapeGlobLiteral(directory);
    return patterns.map((pattern) => {
        const negated = pattern.startsWith('!');
        let body = negated ? pattern.slice(1) : pattern;
        const hadLeadingSlash = body.startsWith('/');
        if (hadLeadingSlash) body = body.slice(1);
        const anchored = hadLeadingSlash || body.replace(/\/$/, '').includes('/');
        return `${negated ? '!' : ''}${prefix}/${anchored ? '' : '**/'}${body}`;
    });
}

export type ObservedIgnoreFile = Readonly<{
    /** Root-relative POSIX path of the file. */
    relativePath: string;
    content: Buffer;
}>;

export type ObservedIgnoreFileInputs = Readonly<{
    /** Ordered file-based patterns, lowest precedence first. */
    patterns: string[];
    /** Observed files beyond the root `.gitignore` / `.satoriignore`, in signature order. */
    additionalFiles: readonly ObservedIgnoreFile[];
    /**
     * Absolute paths that a caller's cache witness must observe in addition to
     * root-relative ones. A linked worktree keeps its shared git state under the
     * primary repository, so no path under `canonicalRoot` can represent it.
     */
    additionalWitnessPaths: readonly string[];
}>;

type PathKind = 'absent' | 'symlink' | 'directory' | 'file' | 'other';

async function observePathKind(target: string): Promise<PathKind> {
    let stat;
    try {
        stat = await lstat(target);
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'ENOTDIR') return 'absent';
        throw error;
    }
    if (stat.isSymbolicLink()) return 'symlink';
    if (stat.isDirectory()) return 'directory';
    if (stat.isFile()) return 'file';
    return 'other';
}

/**
 * A directory that is real all the way down: `lstat` says directory (so the
 * final component is not a symlink) and `realpath` agrees (so no ancestor is
 * one either). Returns null instead of following symlink indirection.
 */
async function resolveRealDirectory(candidate: string): Promise<string | null> {
    if (await observePathKind(candidate) !== 'directory') return null;
    try {
        return (await realpath(candidate)) === candidate ? candidate : null;
    } catch {
        return null;
    }
}

/** The first line of a git pointer file, or null when it is not text. */
function parsePointerLine(content: Buffer): string | null {
    if (content.includes(0)) return null;
    const newline = content.indexOf(0x0a);
    const line = (newline === -1 ? content : content.subarray(0, newline)).toString('utf8');
    return line.endsWith('\r') ? line.slice(0, -1) : line;
}

type GitDirectoryLocation = Readonly<{
    /** This checkout's own Git directory. */
    gitDir: string;
    /** Directory holding the shared repository state, including `info/exclude`. */
    commonDir: string;
    /** True when `.git` itself is the common directory rather than a pointer file. */
    primary: boolean;
}>;

type GitExcludeLocation = Readonly<{
    /** Directory that owns `info/exclude` and anchors the root-bound read. */
    commonDir: string;
    excludePath: string;
    /** Absolute paths a cache witness must observe, present or absent. */
    witnessPaths: readonly string[];
}>;

/**
 * Resolve a checkout's Git directories from its `.git` entry.
 *
 * A primary repository keeps git state in the `.git` directory. A linked
 * worktree or submodule has a `.git` file holding `gitdir: <path>`; the shared
 * state lives in that git directory, or in the directory its `commondir` file
 * names. Every component must be a real directory or regular file: a symlinked
 * `.git` or `commondir` is rejected rather than followed.
 */
async function resolveGitDirectoryLocation(canonicalRoot: string): Promise<GitDirectoryLocation | null> {
    const dotGitPath = path.join(canonicalRoot, '.git');
    const dotGitKind = await observePathKind(dotGitPath);
    if (dotGitKind === 'directory') {
        return { gitDir: dotGitPath, commonDir: dotGitPath, primary: true };
    }
    if (dotGitKind !== 'file') return null;

    const pointer = await readGitPointerLine(dotGitPath, canonicalRoot, '.git');
    const gitDirTarget = pointer === null ? null : /^gitdir:\s*(.+)$/.exec(pointer)?.[1]?.trim();
    if (!gitDirTarget) return null;
    const gitDir = await resolveRealDirectory(path.resolve(canonicalRoot, gitDirTarget));
    if (gitDir === null) return null;

    const commondirPath = path.join(gitDir, 'commondir');
    const commondirKind = await observePathKind(commondirPath);
    let commonDir = gitDir;
    if (commondirKind === 'file') {
        const commondirPointer = await readGitPointerLine(commondirPath, gitDir, '.git/commondir');
        const commondirTarget = commondirPointer?.trim();
        if (!commondirTarget) return null;
        const resolved = await resolveRealDirectory(path.resolve(gitDir, commondirTarget));
        if (resolved === null) return null;
        commonDir = resolved;
    } else if (commondirKind !== 'absent') {
        return null;
    }
    return { gitDir, commonDir, primary: false };
}

/** Read the first line of a Git pointer file: root-bound, no symlinks, size-capped. */
export async function readGitPointerLine(filePath: string, rootDir: string, label: string): Promise<string | null> {
    return parsePointerLine(await readPolicyControlFile(filePath, rootDir, label, MAXIMUM_GIT_POINTER_BYTES));
}

/** The Git common directory shared by every worktree of the checkout at `canonicalRoot`. */
export async function resolveGitCommonDirectory(canonicalRoot: string): Promise<string | null> {
    return (await resolveGitDirectoryLocation(canonicalRoot))?.commonDir ?? null;
}

/** Locate the repository's `info/exclude` for a root. */
async function resolveGitExcludeLocation(canonicalRoot: string): Promise<GitExcludeLocation | null> {
    const location = await resolveGitDirectoryLocation(canonicalRoot);
    if (location === null) return null;
    const { gitDir, commonDir, primary } = location;
    const infoPath = path.join(commonDir, 'info');
    if (primary && await observePathKind(infoPath) !== 'directory') return null;
    return {
        commonDir,
        excludePath: path.join(infoPath, 'exclude'),
        // The primary layout is already covered by root-relative witnesses.
        // Witnessed even while `info/exclude` is absent, so creating it later
        // invalidates the cached observation.
        witnessPaths: primary
            ? []
            : [gitDir, path.join(gitDir, 'commondir'), infoPath, path.join(infoPath, 'exclude')],
    };
}

async function observeInfoExclude(canonicalRoot: string): Promise<{
    file: ObservedIgnoreFile | null;
    additionalWitnessPaths: readonly string[];
}> {
    const location = await resolveGitExcludeLocation(canonicalRoot);
    if (location === null) return { file: null, additionalWitnessPaths: [] };
    const { commonDir, excludePath, witnessPaths } = location;
    if (await observePathKind(excludePath) !== 'file') {
        return { file: null, additionalWitnessPaths: witnessPaths };
    }
    // The signature label stays `.git/info/exclude` for every layout: it names
    // the git precedence slot, not the resolved location.
    const content = await readPolicyControlFile(excludePath, commonDir, '.git/info/exclude');
    return { file: { relativePath: '.git/info/exclude', content }, additionalWitnessPaths: witnessPaths };
}

type NestedGitignore = Readonly<{ directory: string; content: Buffer }>;

/**
 * Discover nested `.gitignore` files below the root. Directories are walked
 * without following symlinks, in deterministic order, and a directory that the
 * patterns known at that point already ignore is never entered.
 */
async function observeNestedGitignores(
    canonicalRoot: string,
    lowPatterns: readonly string[],
    satoriignorePatterns: readonly string[],
    visitDirectory?: (directory: string) => void,
): Promise<NestedGitignore[]> {
    const found: NestedGitignore[] = [];

    const walk = async (
        directory: string,
        ancestorNested: readonly string[],
        parentMatcher: ReturnType<typeof createIndexIgnoreMatcher>,
    ): Promise<void> => {
        visitDirectory?.(directory);
        let entries;
        try {
            // Sync by design: the walk reads every admitted directory one at a
            // time, and each promise readdir waits behind other thread-pool
            // work. On LibreOffice with 16 reads in flight: 10 s promise, 3 s sync.
            entries = readdirSync(path.join(canonicalRoot, directory), { withFileTypes: true });
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EACCES' || code === 'EPERM') return;
            throw error;
        }
        entries.sort((left, right) => compareContractStrings(left.name, right.name));

        let nested = ancestorNested;
        let matcher = parentMatcher;
        const ownFile = directory === '' ? undefined : entries.find((entry) => entry.name === '.gitignore');
        if (ownFile) {
            const relativePath = `${directory}/.gitignore`;
            if (ownFile.isSymbolicLink()) {
                throw new Error(`Ignore file '${relativePath}' must not be a symbolic link.`);
            }
            if (!ownFile.isFile()) {
                throw new Error(`Ignore file '${relativePath}' is not a regular file.`);
            }
            const content = await readPolicyControlFile(
                path.join(canonicalRoot, relativePath),
                canonicalRoot,
                relativePath,
            );
            found.push({ directory, content });
            nested = [
                ...ancestorNested,
                ...translateNestedGitignorePatterns(directory, parseIgnorePatterns(content.toString('utf8'))),
            ];
            matcher = createIndexIgnoreMatcher([...lowPatterns, ...nested, ...satoriignorePatterns]);
        }

        for (const entry of entries) {
            if (!entry.isDirectory()) continue;
            const child = directory === '' ? entry.name : `${directory}/${entry.name}`;
            if (matcher.ignores(child) || matcher.ignores(`${child}/`)) continue;
            await walk(child, nested, matcher);
        }
    };

    await walk('', [], createIndexIgnoreMatcher([...lowPatterns, ...satoriignorePatterns]));
    const depth = (directory: string): number => directory.split('/').length;
    return found.sort((left, right) => (
        depth(left.directory) - depth(right.directory)
        || compareContractStrings(left.directory, right.directory)
    ));
}

/**
 * Resolve the ordered file-based ignore patterns for a root, given the already
 * observed root `.gitignore` and `.satoriignore` contents.
 */
export async function observeIgnoreFileInputs(
    canonicalRoot: string,
    rootFiles: Readonly<{ gitignore: Buffer | null; satoriignore: Buffer | null }>,
    /** Receives every root-relative directory whose entries the walk reads. */
    visitDirectory?: (directory: string) => void,
): Promise<ObservedIgnoreFileInputs> {
    const parse = (content: Buffer | null): string[] => (
        content === null ? [] : parseIgnorePatterns(content.toString('utf8'))
    );
    const infoExclude = await observeInfoExclude(canonicalRoot);
    const lowPatterns = [...parse(infoExclude.file?.content ?? null), ...parse(rootFiles.gitignore)];
    const satoriignorePatterns = parse(rootFiles.satoriignore);
    const nested = await observeNestedGitignores(canonicalRoot, lowPatterns, satoriignorePatterns, visitDirectory);

    const nestedPatterns = nested.flatMap(({ directory, content }) => (
        translateNestedGitignorePatterns(directory, parseIgnorePatterns(content.toString('utf8')))
    ));
    const additionalFiles: ObservedIgnoreFile[] = [
        ...(infoExclude.file ? [infoExclude.file] : []),
        ...nested.map(({ directory, content }) => ({
            relativePath: `${directory}/.gitignore`,
            content,
        })),
    ];
    return {
        patterns: [...lowPatterns, ...nestedPatterns, ...satoriignorePatterns],
        additionalFiles,
        additionalWitnessPaths: infoExclude.additionalWitnessPaths,
    };
}
