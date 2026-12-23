/**
 * Keeps a root's TypeScript resolution state with a Publication that may become
 * current again. The state directory holds one base per root, so another branch's
 * syncs replace it, and the first edit after switching back would then re-analyze
 * every project. The files are immutable once named, so hard links are enough.
 *
 * Both functions are best effort: the analyzer checks each file's registry digest
 * before use, so a missing or stale file only costs a full analysis.
 */
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const RETAINED_STATE_DIRECTORY = 'typescript-resolution';
const ROOT_KEYED_STATE_FILE_RE = /^([0-9a-f]{64})((?:\..+)?\.json)$/;
const REFERENCE_DECLARATIONS_SUFFIX = '.reference-declarations.json';

function rootStateKey(rootPath: string): string {
    return createHash('sha256').update(path.resolve(rootPath).replace(/\\/g, '/')).digest('hex');
}

function linkOver(source: string, target: string): void {
    const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
    try {
        fs.linkSync(source, temporary);
        fs.renameSync(temporary, target);
    } finally {
        fs.rmSync(temporary, { force: true });
    }
}

function warn(action: string, rootPath: string, error: unknown): void {
    console.warn(`[TypeScriptResolution] Could not ${action} resolution state for '${rootPath}': ${error instanceof Error ? error.message : String(error)}`);
}

/** Links the root's current state files into a Publication's own directory, once. */
export function retainResolutionState(stateDirectory: string, rootPath: string, publicationDirectory: string): void {
    const retained = path.join(publicationDirectory, RETAINED_STATE_DIRECTORY);
    try {
        if (fs.existsSync(retained) || !fs.existsSync(stateDirectory)) return;
        const rootKey = rootStateKey(rootPath);
        const files = fs.readdirSync(stateDirectory)
            .filter((name) => name.startsWith(`${rootKey}.`) && name.endsWith('.json'));
        if (files.length === 0) return;
        const staging = `${retained}.${process.pid}.${randomUUID()}.tmp`;
        try {
            fs.mkdirSync(staging);
            for (const name of files) fs.linkSync(path.join(stateDirectory, name), path.join(staging, name));
            fs.renameSync(staging, retained);
        } finally {
            fs.rmSync(staging, { recursive: true, force: true });
        }
    } catch (error) {
        warn('retain', rootPath, error);
    }
}

/**
 * Puts a Publication's retained state back as `rootPath`'s current state.
 * Accepts retained state produced for another root by re-keying its filename
 * prefix to `rootPath`'s key; validity is decided by content when read.
 * When `sourceRootPath` is given and the Publication has no retained copy yet
 * (e.g. a sibling's current Publication), reads directly from `stateDirectory`
 * under `sourceRootPath`'s key without writing into the sibling.
 */
export function restoreResolutionState(
    stateDirectory: string,
    rootPath: string,
    publicationDirectory: string,
    sourceRootPath?: string,
): void {
    const retained = path.join(publicationDirectory, RETAINED_STATE_DIRECTORY);
    try {
        const targetRootKey = rootStateKey(rootPath);
        if (fs.existsSync(retained)) {
            const entries = fs.readdirSync(retained);
            if (entries.length > 0) {
                fs.mkdirSync(stateDirectory, { recursive: true });
                for (const name of entries) {
                    const match = ROOT_KEYED_STATE_FILE_RE.exec(name);
                    if (match) {
                        const [, sourceRootKey, suffix] = match;
                        // Reference declaration caches hold root-bound absolute realpath witnesses.
                        if (sourceRootKey !== targetRootKey && suffix === REFERENCE_DECLARATIONS_SUFFIX) continue;
                        linkOver(path.join(retained, name), path.join(stateDirectory, `${targetRootKey}${suffix}`));
                    } else if (name.endsWith('.json')) {
                        linkOver(path.join(retained, name), path.join(stateDirectory, `${targetRootKey}.${name}`));
                    }
                }
                return;
            }
        }
        if (!sourceRootPath || !fs.existsSync(stateDirectory)) return;
        const sourceRootKey = rootStateKey(sourceRootPath);
        if (sourceRootKey === targetRootKey) return;
        for (const name of fs.readdirSync(stateDirectory)) {
            const match = ROOT_KEYED_STATE_FILE_RE.exec(name);
            if (!match) continue;
            const [, fileRootKey, suffix] = match;
            if (fileRootKey !== sourceRootKey || suffix === REFERENCE_DECLARATIONS_SUFFIX) continue;
            linkOver(path.join(stateDirectory, name), path.join(stateDirectory, `${targetRootKey}${suffix}`));
        }
    } catch (error) {
        warn('restore', rootPath, error);
    }
}

/** Removes any persisted resolution state files owned by `rootPath` (cleanup after aborted seeding). */
export function clearResolutionState(stateDirectory: string, rootPath: string): void {
    try {
        if (!fs.existsSync(stateDirectory)) return;
        const targetRootKey = rootStateKey(rootPath);
        for (const name of fs.readdirSync(stateDirectory)) {
            const match = ROOT_KEYED_STATE_FILE_RE.exec(name);
            if (!match || match[1] !== targetRootKey) continue;
            fs.rmSync(path.join(stateDirectory, name), { force: true });
        }
    } catch (error) {
        warn('clear', rootPath, error);
    }
}
