import * as fs from "node:fs";
import * as path from "node:path";
import {
    descriptorPathInsideRootSync,
    openDirectoryInsideRootSync,
} from "@satori-code/core";

export type SourceObservationSnapshot = Readonly<{
    generation: number;
    dirtyEpoch: number;
    coverageLost: boolean;
    /** Every directory in the current authorized manifest is installed. */
    ready: boolean;
}>;

export type SourceObservationEvent = SourceObservationSnapshot & Readonly<{
    relativePath?: string;
    kind?: "add" | "change" | "unlink" | "addDir" | "unlinkDir" | "unknown";
}>;

export interface SourceObservationLease {
    getSnapshot(): SourceObservationSnapshot;
    acknowledge(observation: Pick<SourceObservationSnapshot, "generation" | "dirtyEpoch">): Promise<{
        accepted: boolean;
        observation: SourceObservationSnapshot;
    }>;
    /** Releases this engine subscriber; committed park custody belongs to the driver. */
    close(): Promise<void>;
}

/** Identity remains stable for one immutable effective directory-selection policy. */
export type WatchPolicyWitness = Readonly<{ fingerprint: string }>;

export interface SourceObservationDriver {
    watch(input: {
        canonicalRoot: string;
        shouldIgnorePath(absolutePath: string): boolean;
        getPolicyWitness?(): WatchPolicyWitness;
        onObservation(observation: SourceObservationEvent): void;
        onError(error: unknown): void;
    }): Promise<SourceObservationLease>;
}

function codedWatchError(code: string, message: string): Error & { code: string } {
    return Object.assign(new Error(message), { code });
}

/**
 * Enumerates only directories admitted by SyncManager's existing watch policy.
 * The caller supplies the transport's remaining count/JSON-byte limits; failure
 * never returns a partial manifest that could be mistaken for complete coverage.
 */
export async function collectSourceObservationDirectories(input: {
    canonicalRoot: string;
    shouldIgnorePath(absolutePath: string): boolean;
    maxDirectories: number;
    maxBytes: number;
    signal?: AbortSignal;
}): Promise<string[]> {
    for (const limit of [input.maxDirectories, input.maxBytes]) {
        if (!Number.isSafeInteger(limit) || limit <= 0) {
            throw codedWatchError("EWATCH_INVALID_LIMIT", "Source observation manifest limits must be positive safe integers.");
        }
    }
    const root = path.resolve(input.canonicalRoot);
    const directories = ["."];
    const pending = [root];
    let jsonBytes = Buffer.byteLength(JSON.stringify(directories), "utf8");
    if (jsonBytes > input.maxBytes) throw codedWatchError("EWATCH_MANIFEST_CAPACITY", "Source observation manifest exceeds byte capacity.");
    while (pending.length > 0) {
        input.signal?.throwIfAborted();
        const directoryPath = pending.pop()!;
        const opened = openDirectoryInsideRootSync(directoryPath, root);
        try {
            if (opened.realPath !== directoryPath) {
                throw codedWatchError("EWATCH_DIRECTORY_MOVED", "Source observation directory no longer resolves to its authorized path.");
            }
            const directory = await fs.promises.opendir(opened.descriptorPath, { bufferSize: 32 });
            for await (const entry of directory) {
                input.signal?.throwIfAborted();
                if (!entry.isDirectory()) continue;
                const absolutePath = path.join(directoryPath, entry.name);
                if (input.shouldIgnorePath(absolutePath)) continue;
                const relativePath = path.relative(root, absolutePath).split(path.sep).join("/");
                const additionalBytes = Buffer.byteLength(JSON.stringify(relativePath), "utf8") + 1;
                if (
                    directories.length >= input.maxDirectories
                    || jsonBytes + additionalBytes > input.maxBytes
                ) {
                    throw codedWatchError(
                        "EWATCH_MANIFEST_CAPACITY",
                        `Source observation manifest exceeds capacity (maxDirectories=${input.maxDirectories}, maxBytes=${input.maxBytes}).`,
                    );
                }
                directories.push(relativePath);
                pending.push(absolutePath);
                jsonBytes += additionalBytes;
            }
            if (descriptorPathInsideRootSync(opened.fd, root) !== directoryPath) {
                throw codedWatchError("EWATCH_DIRECTORY_MOVED", "Source observation directory moved during enumeration.");
            }
        } finally {
            fs.closeSync(opened.fd);
        }
    }
    return directories.sort();
}
