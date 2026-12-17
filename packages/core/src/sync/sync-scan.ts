import * as fsp from 'fs/promises';
import * as fsSync from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import type { IndexIgnoreMatcher } from '../core/ignore-matcher';
import { compareContractStrings } from '../utils/compare-contract-strings';
import { canonicalizeRepositoryRelativePath, isRepositoryRelativePath } from '../paths/repository-path';
import {
    isObservableFileObservationByPolicy,
    isSemanticAuxiliaryFilename,
    type IndexPolicyProbeRejections,
    type SupportedExtensionsInput,
} from '../config/index-policy';
import {
    descriptorPathInsideRootSync,
    openDirectoryInsideRootSync,
    openRegularFileAtDirectoryDescriptorSync,
    openRegularFileInsideRoot,
    openRegularFileInsideRootSync,
    RootBoundFileError,
} from './root-bound-fs';
import type { SnapshotFileStatSignature } from './snapshot-codec';
import { buildCapturedSourceStatSignature, isSourceStatWitnessCurrent } from './source-stat-witness';
import type { NativeSourceObservation } from '../vectordb/native-source-observation';
import { perfTrace } from '../utils/perf-trace';

export type FileStatSignature = SnapshotFileStatSignature;
type DescriptorStat = Pick<fsSync.Stats, 'size' | 'mtimeMs' | 'ctimeMs' | 'dev' | 'ino'>;

/**
 * Everything the synchronizer scan needs from its caller. The caller retains
 * checkpoint and freshness state; this context carries only the scan inputs:
 * the canonical root identity, the compiled ignore matcher, the supported
 * extensions, the hash policy, the bounded hash concurrency, and the prior
 * stat/hash evidence the scan may reuse.
 */
export interface SynchronizerScanContext {
    rootDir: string;
    ignoreMatcher: IndexIgnoreMatcher;
    /** Normalized once by the synchronizer; see SupportedExtensionsInput. */
    supportedExtensions: SupportedExtensionsInput;
    additionalObservablePaths?: ReadonlySet<string>;
    probeRejections?: IndexPolicyProbeRejections;
    excludedPaths?: ReadonlySet<string>;
    forceFullHash: boolean;
    hashConcurrency: number;
    previousHashes: ReadonlyMap<string, string>;
    previousStats: ReadonlyMap<string, FileStatSignature>;
    publicationSignal?: AbortSignal;
}

/** Immutable scan results. The caller may copy them into its own state. */
export interface SynchronizerScanOutput {
    fileHashes: ReadonlyMap<string, string>;
    fileStats: ReadonlyMap<string, FileStatSignature>;
    unscannedDirPrefixes: readonly string[];
    partialScan: boolean;
    unreadableFiles: ReadonlySet<string>;
    hashedCount: number;
}

export interface ExactPathObservation {
    kind: 'absent' | 'not_indexable' | 'indexed';
    dev?: number;
    ino?: number;
    size?: number;
    mtimeMs?: number;
    ctimeMs?: number;
    hash?: string;
}

interface ScanCandidate {
    relativePath: string;
    absolutePath: string;
    signature: FileStatSignature;
}

type DirectoryEntryObservation =
    | { kind: 'skip' }
    | { kind: 'unreadable'; relativePath: string; directory: boolean; message: string }
    | { kind: 'directory'; relativePath: string; absolutePath: string }
    | { kind: 'file'; relativePath: string; absolutePath: string; signature: FileStatSignature };

interface ScanResult {
    scannedHashes: Map<string, string>;
    scannedStats: Map<string, FileStatSignature>;
    hashCandidates: ScanCandidate[];
    unreadableFiles: Set<string>;
    unscannedDirPrefixes: Set<string>;
}

export function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

export function errorCode(error: unknown): string | undefined {
    if (typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string') {
        return error.code;
    }
    return undefined;
}

export function normalizeSynchronizerRelPath(rootDir: string, candidatePath: string): string {
    return canonicalizeRepositoryRelativePath(rootDir, candidatePath) ?? '';
}

function isPathWithinPrefix(candidatePath: string, prefix: string): boolean {
    return candidatePath === prefix || candidatePath.startsWith(`${prefix}/`);
}

export function normalizeAndCompressPrefixes(
    rootDir: string,
    prefixes: Set<string>,
): string[] {
    const normalized = Array.from(prefixes)
        .map((prefix) => normalizeSynchronizerRelPath(rootDir, prefix))
        .filter((prefix) => prefix.length > 0)
        .sort();

    const compressed: string[] = [];
    for (const prefix of normalized) {
        const covered = compressed.some((existingPrefix) => isPathWithinPrefix(prefix, existingPrefix));
        if (!covered) {
            compressed.push(prefix);
        }
    }

    return compressed;
}

function shouldIgnore(
    context: SynchronizerScanContext,
    relativePath: string,
    isDirectory: boolean = false,
): boolean {
    const normalizedPath = normalizeSynchronizerRelPath(context.rootDir, relativePath);
    if (!normalizedPath) {
        return false;
    }

    if (!isDirectory && context.excludedPaths?.has(normalizedPath)) {
        return true;
    }

    if (!isDirectory && context.additionalObservablePaths?.has(normalizedPath)) {
        return false;
    }

    if (isDirectory) {
        const prefix = normalizedPath.endsWith('/') ? normalizedPath : `${normalizedPath}/`;
        if ([...(context.additionalObservablePaths ?? [])].some((filePath) => filePath.startsWith(prefix))) {
            return false;
        }
        return context.ignoreMatcher.ignores(normalizedPath) || context.ignoreMatcher.ignores(prefix);
    }

    return context.ignoreMatcher.ignores(normalizedPath);
}

async function isSupportedFile(
    context: SynchronizerScanContext,
    relativePath: string,
    descriptorFilePath: string,
    stat: DescriptorStat,
): Promise<boolean> {
    if (context.additionalObservablePaths?.has(relativePath)) return true;
    // Auxiliary files are observable whatever the indexability scan decided.
    if (
        !isSemanticAuxiliaryFilename(relativePath)
        && context.probeRejections?.isRejected(relativePath, stat)
    ) {
        return false;
    }
    // Synchronous by design: scans probe most unrecognized files, and the
    // promise form of open, read and close costs about 15 times as much.
    let descriptor: number | undefined;
    try {
        return await isObservableFileObservationByPolicy(
            relativePath,
            stat.size,
            context.supportedExtensions,
            async () => {
                descriptor ??= openRegularFileAtDirectoryDescriptorSync(descriptorFilePath, stat);
                const buffer = Buffer.alloc(Math.min(stat.size, 8192));
                const bytesRead = fsSync.readSync(descriptor, buffer, 0, buffer.length, 0);
                return buffer.subarray(0, bytesRead);
            },
        );
    } finally {
        if (descriptor !== undefined) fsSync.closeSync(descriptor);
    }
}

async function hashFileBytes(
    context: SynchronizerScanContext,
    filePath: string,
): Promise<{
    hash: string;
    signature: FileStatSignature;
    indexable: boolean;
    identity: { dev: number; ino: number };
}> {
    const observationStartedAtMs = Date.now();
    const handle = await openRegularFileInsideRoot(filePath, context.rootDir);
    try {
        const before = await handle.stat();
        if (!before.isFile()) {
            throw new Error(`Opened descriptor is not a regular file: ${filePath}`);
        }
        const relativePath = normalizeSynchronizerRelPath(
            context.rootDir,
            path.relative(context.rootDir, filePath),
        );
        if (!relativePath) {
            throw new Error(`Opened descriptor path is outside the synchronizer root: ${filePath}`);
        }
        const indexable = context.additionalObservablePaths?.has(relativePath)
            || await isObservableFileObservationByPolicy(
            relativePath,
            before.size,
            context.supportedExtensions,
            async () => {
                const buffer = Buffer.alloc(Math.min(before.size, 8192));
                const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
                return buffer.subarray(0, bytesRead);
            },
        );
        if (!indexable) {
            return {
                hash: '',
                signature: {
                    size: before.size,
                    mtimeMs: Number(before.mtimeMs),
                    ctimeMs: Number(before.ctimeMs),
                },
                indexable: false,
                identity: {
                    dev: Number(before.dev),
                    ino: Number(before.ino),
                },
            };
        }
        const hasher = crypto.createHash('sha256');
        // Keep one bounded read window per worker, including a byte to detect growth.
        const buffer = Buffer.allocUnsafe(Math.min(before.size + 1, 64 * 1024));
        let offset = 0;
        while (offset <= before.size) {
            const length = Math.min(buffer.length, before.size + 1 - offset);
            const { bytesRead } = await handle.read(buffer, 0, length, offset);
            if (!bytesRead) break;
            hasher.update(buffer.subarray(0, bytesRead));
            offset += bytesRead;
        }
        const after = await handle.stat();
        if (
            offset !== before.size
            || after.dev !== before.dev
            || after.ino !== before.ino
            || after.size !== before.size
            || after.mtimeMs !== before.mtimeMs
            || after.ctimeMs !== before.ctimeMs
        ) {
            throw new Error(`File changed while being hashed: ${filePath}`);
        }
        const currentFd = openRegularFileInsideRootSync(filePath, context.rootDir);
        try {
            const currentPathStat = fsSync.fstatSync(currentFd);
            if (currentPathStat.dev !== after.dev || currentPathStat.ino !== after.ino) {
                throw new Error(`File path was replaced while being hashed: ${filePath}`);
            }
        } finally {
            fsSync.closeSync(currentFd);
        }
        return {
            hash: hasher.digest('hex'),
            signature: buildCapturedSourceStatSignature(
                {
                    size: after.size,
                    mtimeMs: Number(after.mtimeMs),
                    ctimeMs: Number(after.ctimeMs),
                },
                observationStartedAtMs,
            ),
            indexable,
            identity: {
                dev: Number(after.dev),
                ino: Number(after.ino),
            },
        };
    } finally {
        await handle.close().catch(() => undefined);
    }
}

/**
 * Run `worker(index)` for every index in `[0, workCount)` with at most
 * `concurrency` workers in flight. Results are returned in index order.
 * This is the bounded worker primitive the scan uses for directory entry
 * inspection and candidate hashing.
 */
export async function runBoundedWorkers<T>(
    concurrency: number,
    workCount: number,
    worker: (index: number) => Promise<T>,
): Promise<T[]> {
    const results = new Array<T | undefined>(workCount);
    let cursor = 0;
    const workers = Array.from({ length: Math.min(concurrency, workCount) }).map(async () => {
        while (true) {
            const currentIndex = cursor;
            cursor += 1;
            if (currentIndex >= workCount) {
                return;
            }
            results[currentIndex] = await worker(currentIndex);
        }
    });
    try {
        await Promise.all(workers);
    } catch (error) {
        // Stop assigning work and release all in-flight descriptors before returning.
        cursor = workCount;
        await Promise.allSettled(workers);
        throw error;
    }
    return results as T[];
}

function markUnscannedDir(relativeDir: string, result: ScanResult): void {
    if (relativeDir) {
        result.unscannedDirPrefixes.add(relativeDir);
    }
}

async function observeDirectoryFiles(
    context: SynchronizerScanContext,
    entries: readonly fsSync.Dirent[],
    observation: NativeSourceObservation,
    dirFd: number,
    relativeDirectoryPath: string,
): Promise<Map<string, DescriptorStat>> {
    const accepted = new Map<string, DescriptorStat>();
    context.publicationSignal?.throwIfAborted();
    const names = entries.flatMap(entry => {
        if (!entry.isFile() || !isRepositoryRelativePath(entry.name)) return [];
        const relative = relativeDirectoryPath ? `${relativeDirectoryPath}/${entry.name}` : entry.name;
        return normalizeSynchronizerRelPath(context.rootDir,relative) === relative
            && !shouldIgnore(context,relative,false) ? [entry.name] : [];
    });
    // A small direct lstat is cheaper than the round trip for tiny directories.
    if (names.length < 4) return accepted;
    let parent: fsSync.BigIntStats;
    try { parent = fsSync.fstatSync(dirFd,{bigint:true}); }
    catch { return accepted; }
    const toMs = (ns: bigint) => Number(ns / 1_000_000n) + Number(ns % 1_000_000n) / 1_000_000;
    for (let start = 0; start < names.length; start += observation.batchLimit) {
        const began = performance.now();
        const batch = await observation.observe(
            relativeDirectoryPath, parent, names.slice(start, start + observation.batchLimit), context.publicationSignal,
        );
        if (!batch) {
            perfTrace('sync.native_observation',performance.now()-began,{accepted:false,files:0});
            break;
        }
        let usable = 0;
        for (const [name, stat] of batch) {
            const size = Number(stat.size), dev = Number(stat.dev), ino = Number(stat.ino);
            const mtimeMs = toMs(stat.mtimeNs), ctimeMs = toMs(stat.ctimeNs);
            if (![size,dev,ino].every(Number.isSafeInteger) || !Number.isFinite(mtimeMs) || !Number.isFinite(ctimeMs)) continue;
            accepted.set(name,{size,dev,ino,mtimeMs,ctimeMs});
            usable++;
        }
        perfTrace('sync.native_observation',performance.now()-began,{accepted:usable>0,files:usable});
    }
    return accepted;
}

async function inspectDirectoryEntries(
    context: SynchronizerScanContext,
    entries: fsSync.Dirent[],
    descriptorPath: string,
    relativeDirectoryPath: string,
    nativeStats?: ReadonlyMap<string,DescriptorStat>,
): Promise<DirectoryEntryObservation[]> {
    return runBoundedWorkers(
        context.hashConcurrency,
        entries.length,
        async (currentIndex) => {
            const entry = entries[currentIndex];
            // Check raw names before normalization can alias an unsupported name.
            if (!isRepositoryRelativePath(entry.name)) {
                return { kind: 'skip' };
            }
            if (entry.isSymbolicLink()) {
                return { kind: 'skip' };
            }

            const absolutePath = path.join(descriptorPath, entry.name);
            const relativePath = normalizeSynchronizerRelPath(
                context.rootDir,
                relativeDirectoryPath ? `${relativeDirectoryPath}/${entry.name}` : entry.name,
            );
            if (!relativePath || shouldIgnore(context, relativePath, entry.isDirectory())) {
                return { kind: 'skip' };
            }

            let stat = nativeStats?.get(entry.name);
            if (!stat) {
                let fallback: fsSync.Stats;
                try {
                    fallback = fsSync.lstatSync(absolutePath);
                } catch (error: unknown) {
                    return {
                        kind: 'unreadable',
                        relativePath,
                        directory: entry.isDirectory(),
                        message: errorMessage(error),
                    };
                }

                if (fallback.isSymbolicLink()) return { kind: 'skip' };
                if (fallback.isDirectory()) {
                    return shouldIgnore(context, relativePath, true)
                        ? { kind: 'skip' }
                        : { kind: 'directory', relativePath, absolutePath };
                }
                if (!fallback.isFile()) return { kind: 'skip' };
                stat = fallback;
            }
            if (shouldIgnore(context, relativePath, false)) return { kind: 'skip' };

            // The entry is a regular file under the verified directory
            // descriptor, so its real path is the directory's real path plus the
            // raw name. Policy probes read through that descriptor, and
            // scanDirectory re-verifies the directory path once after inspection;
            // a name that normalization changes cannot resolve here.
            const fileReal = path.join(context.rootDir, relativePath);
            if (relativePath !== (relativeDirectoryPath ? `${relativeDirectoryPath}/${entry.name}` : entry.name)) {
                return {
                    kind: 'unreadable',
                    relativePath,
                    directory: false,
                    message: 'path no longer resolves to the indexed root entry',
                };
            }
            let supported: boolean;
            try {
                supported = await isSupportedFile(context, relativePath, absolutePath, stat);
            } catch (error: unknown) {
                // The index-policy probe (shebang or large-asset read) opens the
                // file; an unreadable or swapped file must keep its last-known
                // evidence like any other unreadable path instead of failing the scan.
                const code = errorCode(error);
                if (
                    code !== 'EACCES'
                    && code !== 'ENOENT'
                    && code !== 'ELOOP'
                    && !(error instanceof RootBoundFileError && error.code === 'path_identity_changed_during_inspection')
                ) {
                    throw error;
                }
                return {
                    kind: 'unreadable',
                    relativePath,
                    directory: false,
                    message: errorMessage(error),
                };
            }
            if (!supported) {
                return { kind: 'skip' };
            }

            return {
                kind: 'file',
                relativePath,
                absolutePath: fileReal,
                signature: {
                    size: stat.size,
                    mtimeMs: Number(stat.mtimeMs),
                    ctimeMs: Number(stat.ctimeMs),
                },
            };
        },
    );
}

async function scanDirectory(
    context: SynchronizerScanContext,
    directoryPath: string,
    relativeDirectoryPath: string,
    result: ScanResult,
    parentObservation?: NativeSourceObservation,
): Promise<void> {
    let openedDirectory;
    let ownedObservation: NativeSourceObservation | undefined;
    try {
        openedDirectory = openDirectoryInsideRootSync(directoryPath, context.rootDir);
    } catch (error: unknown) {
        if (!relativeDirectoryPath) {
            throw new Error(`[Synchronizer] Cannot read root directory ${directoryPath}: ${errorMessage(error)}`, { cause: error });
        }
        markUnscannedDir(relativeDirectoryPath, result);
        console.warn(`[Synchronizer] Cannot open directory ${directoryPath}: ${errorMessage(error)}`);
        return;
    }

    try {
        const expectedDirectoryPath = relativeDirectoryPath
            ? path.join(context.rootDir, relativeDirectoryPath)
            : context.rootDir;
        if (openedDirectory.realPath !== expectedDirectoryPath) {
            if (!relativeDirectoryPath) {
                throw new Error(`[Synchronizer] Root directory moved during scan: ${directoryPath}`);
            }
            markUnscannedDir(relativeDirectoryPath, result);
            return;
        }

        let entries: fsSync.Dirent[];
        try {
            entries = fsSync.readdirSync(openedDirectory.descriptorPath, { withFileTypes: true });
        } catch (error: unknown) {
            if (!relativeDirectoryPath) {
                throw new Error(`[Synchronizer] Cannot read root directory ${directoryPath}: ${errorMessage(error)}`, { cause: error });
            }
            markUnscannedDir(relativeDirectoryPath, result);
            console.warn(`[Synchronizer] Cannot read directory ${directoryPath}: ${errorMessage(error)}`);
            return;
        }

        entries.sort((a, b) => compareContractStrings(a.name, b.name));

        // Read-side freshness and discovery can run on every search or no-op sync.
        // Only the final source check owned by a real writer starts a worker.
        if (!relativeDirectoryPath && context.publicationSignal && process.env.SATORI_RUST_SOURCE_OBSERVE === '1') {
            const { openNativeSourceObservation } = await import('../vectordb/native-source-observation.js');
            ownedObservation = openNativeSourceObservation(openedDirectory.fd);
        }
        const observation = ownedObservation ?? parentObservation;
        const nativeStats = observation && await observeDirectoryFiles(
            context,entries,observation,openedDirectory.fd,relativeDirectoryPath,
        );
        // Only metadata came from Rust. The same TS admission, proof-age,
        // content hashes and later publication validation still decide.
        // Filesystem checks within one directory are independent. Resolve them
        // concurrently, then apply observations in canonical entry order so the
        // resulting maps, diagnostics, and recursive traversal remain stable.
        const observations = await inspectDirectoryEntries(
            context,
            entries,
            openedDirectory.descriptorPath,
            relativeDirectoryPath,
            nativeStats,
        );
        // One descriptor check covers every file entry inspected above: if the
        // directory moved, none of them resolves to its indexed root entry.
        let directoryStillInPlace: boolean;
        try {
            directoryStillInPlace = descriptorPathInsideRootSync(openedDirectory.fd, context.rootDir) === expectedDirectoryPath;
        } catch {
            directoryStillInPlace = false;
        }
        for (const observation of observations) {
            if (!directoryStillInPlace && observation.kind === 'file') {
                result.unreadableFiles.add(observation.relativePath);
                console.warn(`[Synchronizer] Cannot inspect ${observation.relativePath}: path no longer resolves to the indexed root entry`);
                continue;
            }
            if (observation.kind === 'skip') {
                continue;
            }
            if (observation.kind === 'unreadable') {
                if (observation.directory) {
                    result.unscannedDirPrefixes.add(observation.relativePath);
                } else {
                    result.unreadableFiles.add(observation.relativePath);
                }
                console.warn(`[Synchronizer] Cannot inspect ${observation.relativePath}: ${observation.message}`);
                continue;
            }
            if (observation.kind === 'directory') {
                await scanDirectory(
                    context,
                    observation.absolutePath,
                    observation.relativePath,
                    result,
                    ownedObservation ?? parentObservation,
                );
                continue;
            }

            const previousSignature = context.previousStats.get(observation.relativePath);
            const previousHash = context.previousHashes.get(observation.relativePath);
            if (
                !context.forceFullHash
                && previousSignature
                && typeof previousHash === 'string'
                && isSourceStatWitnessCurrent({
                    expected: previousSignature,
                    current: observation.signature,
                    nowMs: Date.now(),
                })
            ) {
                result.scannedHashes.set(observation.relativePath, previousHash);
                result.scannedStats.set(observation.relativePath, previousSignature);
                continue;
            }

            result.scannedStats.set(observation.relativePath, observation.signature);
            result.hashCandidates.push({
                relativePath: observation.relativePath,
                absolutePath: observation.absolutePath,
                signature: observation.signature,
            });
        }
    } finally {
        try {
            if (ownedObservation) await ownedObservation.close();
        } finally {
            try {
                fsSync.closeSync(openedDirectory.fd);
            } catch {
                // Closing a read-only directory descriptor cannot lose data.
            }
        }
    }
}

async function hashCandidatesWithConcurrency(
    context: SynchronizerScanContext,
    result: ScanResult,
): Promise<number> {
    if (result.hashCandidates.length === 0) {
        return 0;
    }

    const workerCounts = await runBoundedWorkers<number>(
        context.hashConcurrency,
        result.hashCandidates.length,
        async (currentIndex) => {
            const candidate = result.hashCandidates[currentIndex];
            try {
                const observation = await hashFileBytes(context, candidate.absolutePath);
                if (!observation.indexable) {
                    result.scannedStats.delete(candidate.relativePath);
                    return 0;
                }
                result.scannedHashes.set(candidate.relativePath, observation.hash);
                result.scannedStats.set(candidate.relativePath, observation.signature);
                return 1;
            } catch (error: unknown) {
                result.unreadableFiles.add(candidate.relativePath);
                result.scannedStats.delete(candidate.relativePath);
                console.warn(`[Synchronizer] Cannot hash file ${candidate.absolutePath}: ${errorMessage(error)}`);
                return 0;
            }
        },
    );

    return workerCounts.reduce((total, count) => total + count, 0);
}

function buildEffectiveState(
    context: SynchronizerScanContext,
    result: ScanResult,
): { fileHashes: Map<string, string>; fileStats: Map<string, FileStatSignature>; unscannedDirPrefixes: string[]; partialScan: boolean } {
    const unscannedDirPrefixes = normalizeAndCompressPrefixes(context.rootDir, result.unscannedDirPrefixes);
    const partialScan = unscannedDirPrefixes.length > 0 || result.unreadableFiles.size > 0;

    const effectiveHashes = new Map<string, string>();
    const effectiveStats = new Map<string, FileStatSignature>();

    for (const [relativePath, hash] of result.scannedHashes.entries()) {
        effectiveHashes.set(relativePath, hash);
    }

    for (const [relativePath, signature] of result.scannedStats.entries()) {
        effectiveStats.set(relativePath, signature);
    }

    const shouldPreservePrevious = (relativePath: string): boolean => {
        if (result.unreadableFiles.has(relativePath)) {
            return true;
        }
        return unscannedDirPrefixes.some((prefix) => isPathWithinPrefix(relativePath, prefix));
    };

    for (const [relativePath, previousHash] of context.previousHashes.entries()) {
        if (effectiveHashes.has(relativePath)) {
            continue;
        }

        if (!shouldPreservePrevious(relativePath)) {
            continue;
        }

        if (shouldIgnore(context, relativePath, false)) {
            continue;
        }

        effectiveHashes.set(relativePath, previousHash);
        const previousSignature = context.previousStats.get(relativePath);
        if (previousSignature) {
            effectiveStats.set(relativePath, previousSignature);
        }
    }

    for (const relativePath of Array.from(effectiveHashes.keys())) {
        if (shouldIgnore(context, relativePath, false)) {
            effectiveHashes.delete(relativePath);
            effectiveStats.delete(relativePath);
        }
    }

    return {
        fileHashes: effectiveHashes,
        fileStats: effectiveStats,
        unscannedDirPrefixes,
        partialScan
    };
}

/** Scan the canonical root with the given context and return immutable results. */
export async function scanSynchronizerState(
    context: SynchronizerScanContext,
): Promise<SynchronizerScanOutput> {
    const scanResult: ScanResult = {
        scannedHashes: new Map(),
        scannedStats: new Map(),
        hashCandidates: [],
        unreadableFiles: new Set(),
        unscannedDirPrefixes: new Set()
    };

    await scanDirectory(context, context.rootDir, '', scanResult);
    const hashedCount = await hashCandidatesWithConcurrency(context, scanResult);
    const effective = buildEffectiveState(context, scanResult);

    return {
        fileHashes: effective.fileHashes,
        fileStats: effective.fileStats,
        unscannedDirPrefixes: effective.unscannedDirPrefixes,
        partialScan: effective.partialScan,
        unreadableFiles: scanResult.unreadableFiles,
        hashedCount,
    };
}

/** The scan never descends into symlinked directories, so paths below one are not indexable. */
async function hasSymbolicLinkParent(rootDir: string, relativePath: string): Promise<boolean> {
    const parents = relativePath.split('/').slice(0, -1);
    let current = rootDir;
    for (const segment of parents) {
        current = path.join(current, segment);
        if ((await fsp.lstat(current)).isSymbolicLink()) {
            return true;
        }
    }
    return false;
}

export interface ExactPathObservationWithSensitivity {
    readonly observation: ExactPathObservation;
    /**
     * True when adding this path to `additionalObservablePaths` could change
     * the very observation returned alongside it: the path is a regular file
     * that this context ignores or does not observe by policy, so being
     * listed as an additional observable path would flip it to `indexed`.
     */
    readonly additionalControlCouldAffect: boolean;
}

/**
 * Observe one explicit repository-relative path without advancing any state,
 * deriving additional-control sensitivity from that same single observation
 * pass. The lstat that produces a `not_indexable` observation also decides
 * the symlink/non-regular and excluded branches (neither can be flipped by
 * listing), and a regular file that reaches hashing is classified by the
 * indexability `hashFileBytes` itself decided over its descriptor-verified
 * bytes. Sensitivity therefore never describes a different file state than
 * the observation it accompanies: a same-inode content or size transition
 * either lands before the descriptor read (and is classified as observed)
 * or during it (and `hashFileBytes` throws, so no proof is issued at all).
 */
export async function observeSynchronizerPathWithSensitivity(
    context: SynchronizerScanContext,
    relativePath: string,
): Promise<ExactPathObservationWithSensitivity> {
    const absolutePath = path.join(context.rootDir, relativePath);
    let pathStat: fsSync.Stats;
    try {
        pathStat = await fsp.lstat(absolutePath);
    } catch (error: unknown) {
        // ENOTDIR: a parent component is a regular file, so the path cannot exist.
        const code = errorCode(error);
        if (code === 'ENOENT' || code === 'ENOTDIR') {
            return { observation: { kind: 'absent' }, additionalControlCouldAffect: false };
        }
        throw error;
    }

    const notIndexable: ExactPathObservation = {
        kind: 'not_indexable',
        dev: Number(pathStat.dev),
        ino: Number(pathStat.ino),
        size: Number(pathStat.size),
        mtimeMs: Number(pathStat.mtimeMs),
        ctimeMs: Number(pathStat.ctimeMs),
    };
    if (pathStat.isSymbolicLink() || !pathStat.isFile()) {
        return { observation: notIndexable, additionalControlCouldAffect: false };
    }
    // Excluded paths are rejected before the additional-observable check in
    // `shouldIgnore`, so listing one cannot flip its observation.
    const normalizedPath = normalizeSynchronizerRelPath(context.rootDir, relativePath);
    if (normalizedPath && context.excludedPaths?.has(normalizedPath)) {
        return { observation: notIndexable, additionalControlCouldAffect: false };
    }
    if (await hasSymbolicLinkParent(context.rootDir, relativePath)) {
        return { observation: notIndexable, additionalControlCouldAffect: false };
    }
    // Exclusion and existing additional membership are settled above or
    // inside `shouldIgnore`, so a true here is ignore-matcher rejection of a
    // regular file: listing it would flip both this branch and indexability.
    if (shouldIgnore(context, relativePath, false)) {
        return { observation: notIndexable, additionalControlCouldAffect: true };
    }

    const observation = await hashFileBytes(context, absolutePath);
    return {
        observation: {
            kind: observation.indexable ? 'indexed' : 'not_indexable',
            dev: observation.identity.dev,
            ino: observation.identity.ino,
            size: observation.signature.size,
            mtimeMs: observation.signature.mtimeMs,
            ctimeMs: observation.signature.ctimeMs,
            ...(observation.indexable ? { hash: observation.hash } : {}),
        },
        // Already listed paths are indexable here by definition; unlisted
        // paths are indexable exactly when policy observed the hashed bytes.
        // Either way, listing this path cannot change an indexed observation,
        // and a non-indexable one flips only when listed.
        additionalControlCouldAffect: !observation.indexable,
    };
}

/** Observe one explicit repository-relative path without advancing any state. */
export async function observeSynchronizerPath(
    context: SynchronizerScanContext,
    relativePath: string,
): Promise<ExactPathObservation> {
    return (await observeSynchronizerPathWithSensitivity(context, relativePath)).observation;
}
