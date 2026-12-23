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
        const rootKey = createHash('sha256').update(rootPath).digest('hex');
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

/** Puts a Publication's retained state back as the root's current state. */
export function restoreResolutionState(stateDirectory: string, rootPath: string, publicationDirectory: string): void {
    const retained = path.join(publicationDirectory, RETAINED_STATE_DIRECTORY);
    try {
        if (!fs.existsSync(retained)) return;
        fs.mkdirSync(stateDirectory, { recursive: true });
        for (const name of fs.readdirSync(retained)) {
            linkOver(path.join(retained, name), path.join(stateDirectory, name));
        }
    } catch (error) {
        warn('restore', rootPath, error);
    }
}
