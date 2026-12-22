import * as fsSync from 'fs';
import * as path from 'path';
import { createIndexIgnoreMatcher, type IndexIgnoreMatcher } from '../core/ignore-matcher';
import { computeMerkleRoot } from './merkle';
import {
    buildPublicationSourceCheckpoint,
    publicationSourceCheckpointState,
    type PublicationSourceCheckpoint,
    type SnapshotFileStatSignature,
} from './snapshot-codec';
import { compareContractStrings } from '../utils/compare-contract-strings';
import { DEFAULT_SUPPORTED_EXTENSIONS } from '../config/defaults';
import {
    isSemanticAuxiliaryFilename,
    normalizeSupportedExtensions,
    type IndexPolicyProbeRejections,
} from '../config/index-policy';
import {
    normalizeSynchronizerRelPath,
    observeSynchronizerPath,
    observeSynchronizerPathWithSensitivity,
    runBoundedWorkers,
    scanSynchronizerState,
} from './sync-scan';
import type {
    ExactPathObservation,
    SynchronizerScanContext,
} from './sync-scan';
import type { PublicationId } from '../generation/contracts';

type FileStatSignature = SnapshotFileStatSignature;

interface EffectiveState {
    fileHashes: Map<string, string>;
    fileStats: Map<string, FileStatSignature>;
    unscannedDirPrefixes: string[];
    partialScan: boolean;
}

interface SynchronizerCheckpointState extends EffectiveState {
    merkleRoot: string;
    fullHashCounter: number;
    unprocessedPaths: string[];
}

export interface FileChangeResult {
    added: string[];
    removed: string[];
    modified: string[];
    hashedCount: number;
    partialScan: boolean;
    unscannedDirPrefixes: string[];
    fullHashRun: boolean;
}

export type PreparedFileChangeCommitReceipt = {
    readonly status: 'committed';
    readonly checkpointVersion: number;
};

export interface PreparedFileChangeSet {
    readonly changes: FileChangeResult;
    readonly fileHashes: ReadonlyMap<string, string>;
    readonly sourceCheckpoint: PublicationSourceCheckpoint;
    commit(assertMutationCurrent?: () => void): Promise<PreparedFileChangeCommitReceipt>;
    assertSourceObservationCurrent(): Promise<void>;
}

export interface FileSynchronizerOptions {
    sourceCheckpoint?: PublicationSourceCheckpoint;
    additionalObservablePaths?: readonly string[];
}

export interface PrepareFileChangesOptions {
    /** Hash every selected source file instead of trusting captured metadata. */
    forceFullHash?: boolean;
    /** Reuse exact path/hash/stat observations already captured by the full indexing pipeline. */
    capturedFullIndexSource?: Readonly<{
        fileHashes: ReadonlyMap<string, string>;
        fileStats: ReadonlyMap<string, SnapshotFileStatSignature>;
        unprocessedPaths?: readonly string[];
    }>;
    /** Rejections from the same full-index scan; see IndexPolicyProbeRejections. */
    probeRejections?: IndexPolicyProbeRejections;
    /** Only an active writer can use the opt-in native final source check. */
    publicationSignal?: AbortSignal;
}

export type SourceFreshnessPathComparison =
    | { readonly status: 'matches' }
    // changedPaths: sorted added, modified, and removed paths, when the comparison enumerates them.
    | { readonly status: 'differs'; readonly changedPaths?: readonly string[] }
    | { readonly status: 'unavailable' };

export type ProvenSourceFreshnessCheckpointEvidence =
    | {
        readonly status: 'valid';
        readonly publicationId: PublicationId;
        readonly observationToken: string;
    }
    | {
        readonly status: 'missing' | 'corrupt';
        readonly message: string;
    };

const DEFAULT_HASH_CONCURRENCY = 16;

export const SOURCE_OBSERVATION_CHANGED_ERROR_CODE = 'ESOURCE_OBSERVATION_CHANGED' as const;
const SOURCE_OBSERVATION_CHANGED_PREFIX = '[Synchronizer] Source observation changed while the candidate Publication was being prepared.';

export type SourceObservationChangedStage =
    | 'captured_hash_validation'
    | 'captured_file_set_validation'
    | 'final_observation';

export class SourceObservationChangedError extends Error {
    public readonly code = SOURCE_OBSERVATION_CHANGED_ERROR_CODE;
    public readonly stage: SourceObservationChangedStage;
    public readonly changedPaths: readonly string[];
    public readonly partialScan: boolean;
    public readonly unscannedDirPrefixes: readonly string[];

    constructor(
        stage: SourceObservationChangedStage,
        changedPaths: readonly string[],
        partialScan = false,
        unscannedDirPrefixes: readonly string[] = [],
    ) {
        const limit = 10;
        const paths = [...changedPaths].sort(compareContractStrings);
        const prefixes = [...unscannedDirPrefixes].sort(compareContractStrings);
        super(SOURCE_OBSERVATION_CHANGED_PREFIX + ' Details: ' + JSON.stringify({
            stage,
            changedPaths: paths.slice(0, limit),
            omittedPathCount: Math.max(0, paths.length - limit),
            partialScan,
            unscannedDirPrefixes: prefixes.slice(0, limit),
            omittedPrefixCount: Math.max(0, prefixes.length - limit),
        }));
        this.name = 'SourceObservationChangedError';
        this.stage = stage;
        this.changedPaths = Object.freeze(paths);
        this.partialScan = partialScan;
        this.unscannedDirPrefixes = Object.freeze(prefixes);
    }
}

export function isSourceObservationChangedError(error: unknown, depth = 0): boolean {
    if (!error || depth > 4) return false;
    if (error instanceof SourceObservationChangedError) return true;
    if (typeof error === 'object') {
        const record = error as { code?: unknown; message?: unknown; cause?: unknown };
        if (record.code === SOURCE_OBSERVATION_CHANGED_ERROR_CODE) return true;
        if (typeof record.message === 'string' && record.message.includes(SOURCE_OBSERVATION_CHANGED_PREFIX)) {
            return true;
        }
        if (record.cause !== undefined && isSourceObservationChangedError(record.cause, depth + 1)) {
            return true;
        }
    }
    if (typeof error === 'string' && error.includes(SOURCE_OBSERVATION_CHANGED_PREFIX)) {
        return true;
    }
    return false;
}

export class FileSynchronizer {
    private fileHashes: Map<string, string>;
    private fileStats: Map<string, FileStatSignature>;
    private merkleRoot: string;
    private readonly rootDir: string;
    private ignorePatterns: string[];
    private ignoreMatcher: IndexIgnoreMatcher;
    private partialScan: boolean;
    private unscannedDirPrefixes: string[];
    private unprocessedPaths: string[];
    private fullHashCounter: number;
    private supportedExtensions: Set<string>;
    private additionalObservablePaths: Set<string>;
    private checkpointVersion: number;
    private comparisonStats?: ReadonlyMap<string, FileStatSignature>;
    private commitQueue: Promise<void>;

    constructor(
        rootDir: string,
        ignorePatterns: string[] = [],
        supportedExtensions: string[] = DEFAULT_SUPPORTED_EXTENSIONS,
        options: FileSynchronizerOptions = {},
    ) {
        this.rootDir = FileSynchronizer.canonicalizeRoot(rootDir);
        this.ignorePatterns = [...ignorePatterns];
        this.ignoreMatcher = createIndexIgnoreMatcher(this.ignorePatterns);
        this.supportedExtensions = new Set(normalizeSupportedExtensions(
            supportedExtensions.length > 0 ? supportedExtensions : DEFAULT_SUPPORTED_EXTENSIONS,
        ));
        this.additionalObservablePaths = this.normalizeAdditionalObservablePaths(
            options.additionalObservablePaths ?? [],
        );
        const checkpoint = options.sourceCheckpoint;
        if (checkpoint) {
            if (checkpoint.canonicalRoot !== this.rootDir) {
                throw new Error('[Synchronizer] Publication source checkpoint root does not match the synchronizer root.');
            }
            const state = publicationSourceCheckpointState(checkpoint);
            this.fileHashes = new Map(state.fileHashes);
            this.fileStats = new Map(state.fileStats);
            this.unprocessedPaths = [...state.unprocessedPaths];
            this.fullHashCounter = 0;
            this.checkpointVersion = 1;
        } else {
            this.fileHashes = new Map();
            this.fileStats = new Map();
            this.unprocessedPaths = [];
            this.fullHashCounter = 0;
            this.checkpointVersion = 0;
        }
        this.merkleRoot = computeMerkleRoot(this.fileHashes);
        this.partialScan = false;
        this.unscannedDirPrefixes = [];
        this.commitQueue = Promise.resolve();
    }

    private static canonicalizeRoot(codebasePath: string): string {
        const resolved = path.resolve(codebasePath);
        try {
            const realPath = typeof fsSync.realpathSync.native === 'function'
                ? fsSync.realpathSync.native(resolved)
                : fsSync.realpathSync(resolved);
            return FileSynchronizer.trimTrailingSeparators(path.normalize(realPath));
        } catch {
            return FileSynchronizer.trimTrailingSeparators(path.normalize(resolved));
        }
    }

    private static trimTrailingSeparators(inputPath: string): string {
        const parsedRoot = path.parse(inputPath).root;
        if (inputPath === parsedRoot) return inputPath;
        return inputPath.replace(/[\\/]+$/, '');
    }

    private normalizeRelPath(candidatePath: string): string {
        return normalizeSynchronizerRelPath(this.rootDir, candidatePath);
    }

    private normalizeAdditionalObservablePaths(paths: readonly string[]): Set<string> {
        const normalized = new Set<string>();
        for (const candidatePath of paths) {
            const relativePath = this.normalizeRelPath(candidatePath);
            if (!relativePath || relativePath !== candidatePath.replace(/\\/g, '/')) {
                throw new Error(`[Synchronizer] Invalid additional observable path '${candidatePath}'.`);
            }
            normalized.add(relativePath);
        }
        return normalized;
    }

    public setAdditionalObservablePaths(paths: readonly string[]): void {
        this.additionalObservablePaths = this.normalizeAdditionalObservablePaths(paths);
    }

    private parsePositiveInt(rawValue: string | undefined, fallback: number, min: number, max: number): number {
        if (!rawValue || rawValue.trim().length === 0) return fallback;
        const parsed = Number.parseInt(rawValue, 10);
        if (!Number.isFinite(parsed) || Number.isNaN(parsed)) return fallback;
        if (parsed < min) return min;
        if (parsed > max) return max;
        return parsed;
    }

    private getHashConcurrency(): number {
        return this.parsePositiveInt(process.env.SATORI_SYNC_HASH_CONCURRENCY, DEFAULT_HASH_CONCURRENCY, 1, 64);
    }

    private getFullHashInterval(): number {
        return this.parsePositiveInt(process.env.SATORI_SYNC_FULL_HASH_EVERY_N, 0, 0, 1_000_000);
    }

    private compareStates(
        oldHashes: ReadonlyMap<string, string>,
        newHashes: ReadonlyMap<string, string>,
    ): { added: string[]; removed: string[]; modified: string[] } {
        const added: string[] = [];
        const removed: string[] = [];
        const modified: string[] = [];
        for (const [filePath, hash] of newHashes.entries()) {
            const previousHash = oldHashes.get(filePath);
            if (previousHash === undefined) added.push(filePath);
            else if (previousHash !== hash) modified.push(filePath);
        }
        for (const filePath of oldHashes.keys()) {
            if (!newHashes.has(filePath)) removed.push(filePath);
        }
        added.sort(compareContractStrings);
        removed.sort(compareContractStrings);
        modified.sort(compareContractStrings);
        return { added, removed, modified };
    }

    private arraysEqual(left: readonly string[], right: readonly string[]): boolean {
        return left.length === right.length && left.every((value, index) => value === right[index]);
    }

    private sourceObservationChangedError(
        stage: SourceObservationChangedStage,
        changedPaths: readonly string[],
        partialScan = false,
        unscannedDirPrefixes: readonly string[] = [],
    ): SourceObservationChangedError {
        return new SourceObservationChangedError(stage, changedPaths, partialScan, unscannedDirPrefixes);
    }

    private buildScanContext(
        forceFullHash: boolean,
        previousHashes: ReadonlyMap<string, string>,
        previousStats: ReadonlyMap<string, FileStatSignature>,
        excludedPaths: ReadonlySet<string> = new Set(),
    ): SynchronizerScanContext {
        return {
            rootDir: this.rootDir,
            ignoreMatcher: this.ignoreMatcher,
            supportedExtensions: this.supportedExtensions,
            additionalObservablePaths: this.additionalObservablePaths,
            excludedPaths,
            forceFullHash,
            hashConcurrency: this.getHashConcurrency(),
            previousHashes,
            previousStats,
        };
    }

    private async scanCurrentState(
        previousHashes: ReadonlyMap<string, string>,
        previousStats: ReadonlyMap<string, FileStatSignature>,
        forceFullHash: boolean,
        excludedPaths: ReadonlySet<string> = new Set(),
        probeRejections?: IndexPolicyProbeRejections,
        publicationSignal?: AbortSignal,
    ): Promise<{ effective: EffectiveState; hashedCount: number }> {
        const output = await scanSynchronizerState({
            ...this.buildScanContext(forceFullHash, previousHashes, previousStats, excludedPaths),
            probeRejections: probeRejections?.bind(this.supportedExtensions) ? probeRejections : undefined,
            publicationSignal,
        });
        return {
            effective: {
                fileHashes: new Map(output.fileHashes),
                fileStats: new Map(output.fileStats),
                unscannedDirPrefixes: [...output.unscannedDirPrefixes],
                partialScan: output.partialScan,
            },
            hashedCount: output.hashedCount,
        };
    }

    private applyCheckpointState(state: SynchronizerCheckpointState): void {
        this.fileHashes = new Map(state.fileHashes);
        this.fileStats = new Map(state.fileStats);
        this.partialScan = state.partialScan;
        this.unscannedDirPrefixes = [...state.unscannedDirPrefixes];
        this.merkleRoot = state.merkleRoot;
        this.fullHashCounter = state.fullHashCounter;
        this.unprocessedPaths = [...state.unprocessedPaths];
    }

    public async prepareChanges(options: PrepareFileChangesOptions = {}): Promise<PreparedFileChangeSet> {
        return this.prepareChangesWithStats(options, this.fileStats);
    }

    private async prepareChangesWithStats(
        options: PrepareFileChangesOptions,
        stats: ReadonlyMap<string, FileStatSignature>,
    ): Promise<PreparedFileChangeSet> {
        const baseVersion = this.checkpointVersion;
        const previousHashes = new Map(this.fileHashes);
        const previousStats = new Map(stats);
        const fullHashInterval = this.getFullHashInterval();
        const nextCounter = fullHashInterval > 0 ? this.fullHashCounter + 1 : this.fullHashCounter;
        const capturedFullIndexSource = options.capturedFullIndexSource;
        const nextUnprocessedPaths = Array.from(new Set(
            (capturedFullIndexSource?.unprocessedPaths ?? this.unprocessedPaths).map((candidatePath) => {
                const normalizedPath = this.normalizeRelPath(candidatePath);
                if (!normalizedPath || normalizedPath !== candidatePath) {
                    throw new Error(`[Synchronizer] Invalid unprocessed source path '${candidatePath}'.`);
                }
                return normalizedPath;
            }),
        )).sort(compareContractStrings);
        const excludedPaths = new Set(nextUnprocessedPaths);
        const fullHashRun = capturedFullIndexSource !== undefined
            || options.forceFullHash === true
            || (fullHashInterval > 0 && nextCounter % fullHashInterval === 0);

        let effective: EffectiveState;
        let hashedCount: number;
        if (capturedFullIndexSource) {
            if (capturedFullIndexSource.fileHashes.size !== capturedFullIndexSource.fileStats.size) {
                throw new Error('[Synchronizer] Captured full-index source hashes/stats do not cover the same file set.');
            }
            for (const relativePath of capturedFullIndexSource.fileHashes.keys()) {
                if (!capturedFullIndexSource.fileStats.has(relativePath)) {
                    throw new Error(`[Synchronizer] Captured full-index source is missing stat evidence for '${relativePath}'.`);
                }
            }
            const scanned = await this.scanCurrentState(
                capturedFullIndexSource.fileHashes,
                capturedFullIndexSource.fileStats,
                false,
                excludedPaths,
                options.probeRejections,
            );
            for (const [relativePath, capturedHash] of capturedFullIndexSource.fileHashes) {
                if (scanned.effective.fileHashes.get(relativePath) !== capturedHash) {
                    throw this.sourceObservationChangedError('captured_hash_validation', [relativePath]);
                }
            }
            for (const relativePath of scanned.effective.fileHashes.keys()) {
                if (
                    !capturedFullIndexSource.fileHashes.has(relativePath)
                    && !isSemanticAuxiliaryFilename(relativePath)
                    && !this.additionalObservablePaths.has(relativePath)
                ) {
                    throw this.sourceObservationChangedError('captured_file_set_validation', [relativePath]);
                }
            }
            effective = scanned.effective;
            hashedCount = effective.fileHashes.size;
        } else {
            const scanned = await this.scanCurrentState(
                previousHashes,
                previousStats,
                fullHashRun,
                excludedPaths,
            );
            effective = scanned.effective;
            hashedCount = scanned.hashedCount;
        }
        if (effective.partialScan || effective.unscannedDirPrefixes.length > 0) {
            throw new Error('[Synchronizer] Source observation is incomplete; refusing to build a Publication source checkpoint.');
        }

        const nextMerkleRoot = computeMerkleRoot(effective.fileHashes);
        const fileChanges = this.compareStates(previousHashes, effective.fileHashes);
        const changes: FileChangeResult = {
            ...fileChanges,
            hashedCount,
            partialScan: false,
            unscannedDirPrefixes: [],
            fullHashRun,
        };
        const nextState: SynchronizerCheckpointState = {
            ...effective,
            merkleRoot: nextMerkleRoot,
            fullHashCounter: nextCounter,
            unprocessedPaths: nextUnprocessedPaths,
        };
        const sourceCheckpoint = buildPublicationSourceCheckpoint(this.rootDir, {
            fileHashes: nextState.fileHashes,
            fileStats: nextState.fileStats,
            unprocessedPaths: nextState.unprocessedPaths,
        });
        let commit: Promise<PreparedFileChangeCommitReceipt> | undefined;
        const prepared: PreparedFileChangeSet = Object.freeze({
            changes,
            fileHashes: new Map(nextState.fileHashes),
            sourceCheckpoint,
            assertSourceObservationCurrent: async () => {
                const observed = await this.scanCurrentState(
                    new Map(nextState.fileHashes),
                    new Map(nextState.fileStats),
                    false,
                    new Set(nextState.unprocessedPaths),
                    options.probeRejections,
                    options.publicationSignal,
                );
                if (
                    observed.effective.partialScan
                    || observed.effective.unscannedDirPrefixes.length > 0
                    || computeMerkleRoot(observed.effective.fileHashes) !== nextState.merkleRoot
                ) {
                    const delta = this.compareStates(nextState.fileHashes, observed.effective.fileHashes);
                    throw this.sourceObservationChangedError(
                        'final_observation',
                        [...delta.added, ...delta.removed, ...delta.modified],
                        observed.effective.partialScan,
                        observed.effective.unscannedDirPrefixes,
                    );
                }
            },
            commit: (assertMutationCurrent?: () => void) => {
                commit ??= this.commitQueue.then(() => {
                    if (this.checkpointVersion !== baseVersion) {
                        throw new Error('[Synchronizer] Cannot commit stale prepared changes. Prepare the source delta again.');
                    }
                    assertMutationCurrent?.();
                    this.applyCheckpointState(nextState);
                    this.comparisonStats = undefined;
                    this.checkpointVersion += 1;
                    return {
                        status: 'committed' as const,
                        checkpointVersion: this.checkpointVersion,
                    };
                });
                this.commitQueue = commit.then(() => undefined, () => undefined);
                return commit;
            },
        });
        return prepared;
    }

    /**
     * Shared exact-path preparation. `undefined` means the comparison is
     * unavailable before any observation (no owned checkpoint, no candidates,
     * or a candidate that does not normalize to itself).
     */
    private prepareExactPathComparison(candidatePaths: readonly string[]): {
        readonly checkpointVersionBefore: number;
        readonly observedPaths: readonly string[];
    } | undefined {
        const checkpointVersionBefore = this.checkpointVersion;
        if (checkpointVersionBefore < 1 || candidatePaths.length === 0) {
            return undefined;
        }
        const requestedPaths = candidatePaths.map((value) => value.replace(/\\/g, '/'));
        const normalizedPaths = Array.from(new Set(requestedPaths.map((candidatePath) => {
            const normalized = this.normalizeRelPath(candidatePath);
            return normalized === candidatePath ? normalized : '';
        }))).filter((candidatePath) => candidatePath.length > 0).sort(compareContractStrings);
        if (normalizedPaths.length !== new Set(requestedPaths).size) {
            return undefined;
        }
        const unprocessedPaths = new Set(this.unprocessedPaths);
        const observedPaths = normalizedPaths.filter((relativePath) => !unprocessedPaths.has(relativePath));
        return { checkpointVersionBefore, observedPaths };
    }

    private async compareObservedPaths(
        observedPaths: readonly string[],
        checkpointVersionBefore: number,
        firstObservations?: readonly ExactPathObservation[],
    ): Promise<SourceFreshnessPathComparison> {
        const expectedHashes = new Map(
            observedPaths.map((relativePath) => [relativePath, this.fileHashes.get(relativePath)]),
        );
        const observationContext = this.buildScanContext(false, new Map(), new Map());
        const observe = (index: number) => observeSynchronizerPath(observationContext, observedPaths[index]);
        let first: readonly ExactPathObservation[];
        try {
            // Keep a barrier between passes so every path has an overlapping observation window.
            const concurrency = observationContext.hashConcurrency;
            first = firstObservations ?? await runBoundedWorkers(concurrency, observedPaths.length, observe);
            const second = await runBoundedWorkers(concurrency, observedPaths.length, observe);
            if (first.some((value, index) => JSON.stringify(value) !== JSON.stringify(second[index]))) {
                return { status: 'unavailable' };
            }
        } catch {
            return { status: 'unavailable' };
        }
        if (checkpointVersionBefore !== this.checkpointVersion) {
            return { status: 'unavailable' };
        }
        for (const [index, relativePath] of observedPaths.entries()) {
            const current = first[index];
            const currentHash = current?.kind === 'indexed' ? current.hash : undefined;
            if (expectedHashes.get(relativePath) !== currentHash) {
                return { status: 'differs' };
            }
        }
        return { status: 'matches' };
    }

    public async comparePathsToOwnedCheckpoint(
        candidatePaths: readonly string[],
    ): Promise<SourceFreshnessPathComparison> {
        const prepared = this.prepareExactPathComparison(candidatePaths);
        if (!prepared) {
            return { status: 'unavailable' };
        }
        if (prepared.observedPaths.length === 0) {
            return { status: 'matches' };
        }
        return this.compareObservedPaths(prepared.observedPaths, prepared.checkpointVersionBefore);
    }

    /**
     * Exact-path comparison that reports when this synchronizer's own
     * `additionalObservablePaths` might be too small to prove the result: if
     * any observed candidate is ignored or non-observable by policy as a
     * regular file (so listing it as an additional observable path could flip
     * it to `indexed`), the caller must retry with the full additional set.
     * Otherwise the comparison under the current additional set is identical
     * to the full-set comparison, observation for observation.
     */
    public async comparePathsToOwnedCheckpointFastPath(
        candidatePaths: readonly string[],
    ): Promise<
        | { readonly status: 'compared'; readonly comparison: SourceFreshnessPathComparison }
        | { readonly status: 'additional-controls-required' }
    > {
        const prepared = this.prepareExactPathComparison(candidatePaths);
        if (!prepared) {
            return { status: 'compared', comparison: { status: 'unavailable' } };
        }
        if (prepared.observedPaths.length === 0) {
            return { status: 'compared', comparison: { status: 'matches' } };
        }
        const observationContext = this.buildScanContext(false, new Map(), new Map());
        const firstObservations: ExactPathObservation[] = [];
        let stop = false;
        const observations = await runBoundedWorkers(
            observationContext.hashConcurrency,
            prepared.observedPaths.length,
            async (index) => {
                // Workers claim ascending indices. Once a decisive result is known,
                // only already claimed paths can still affect the ordered decision.
                if (stop) return undefined;
                const result = await observeSynchronizerPathWithSensitivity(observationContext, prepared.observedPaths[index])
                    .catch(() => undefined);
                if (!result || result.additionalControlCouldAffect) stop = true;
                return result;
            },
        );
        // Resolve failures and control sensitivity in canonical path order, even
        // when a later path fails before an earlier one requests full controls.
        for (const result of observations) {
            if (!result) return { status: 'compared', comparison: { status: 'unavailable' } };
            if (result.additionalControlCouldAffect) return { status: 'additional-controls-required' };
            firstObservations.push(result.observation);
        }
        return {
            status: 'compared',
            comparison: await this.compareObservedPaths(
                prepared.observedPaths,
                prepared.checkpointVersionBefore,
                firstObservations,
            ),
        };
    }

    public async compareAllSourceToOwnedCheckpoint(): Promise<SourceFreshnessPathComparison> {
        return this.compareSourceToOwnedCheckpoint(true);
    }

    public async compareSourceObservationToOwnedCheckpoint(): Promise<SourceFreshnessPathComparison> {
        return this.compareSourceToOwnedCheckpoint(false);
    }

    private async compareSourceToOwnedCheckpoint(forceFullHash: boolean): Promise<SourceFreshnessPathComparison> {
        const checkpointVersionBefore = this.checkpointVersion;
        if (checkpointVersionBefore < 1) return { status: 'unavailable' };
        try {
            const prepared = await this.prepareChangesWithStats(
                { forceFullHash }, this.comparisonStats ?? this.fileStats,
            );
            const { added, removed, modified } = prepared.changes;
            if (added.length > 0 || removed.length > 0 || modified.length > 0) {
                return {
                    status: 'differs',
                    changedPaths: [...new Set([...added, ...removed, ...modified])].sort(compareContractStrings),
                };
            }
            await prepared.assertSourceObservationCurrent();
            // A complete match binds these newly captured stats to the original hashes.
            // The scan still rejects racy witnesses and enumerates added/removed files.
            if (!forceFullHash && checkpointVersionBefore === this.checkpointVersion) {
                this.comparisonStats = new Map(prepared.sourceCheckpoint.fileStats);
            }
        } catch {
            return { status: 'unavailable' };
        }
        return checkpointVersionBefore === this.checkpointVersion
            ? { status: 'matches' }
            : { status: 'unavailable' };
    }

    public getSourceCheckpoint(): PublicationSourceCheckpoint {
        return buildPublicationSourceCheckpoint(this.rootDir, {
            fileHashes: this.fileHashes,
            fileStats: this.fileStats,
            unprocessedPaths: this.unprocessedPaths,
        });
    }

    public getTrackedRelativePaths(): string[] {
        return Array.from(this.fileHashes.keys()).sort(compareContractStrings);
    }

    public getFileHash(filePath: string): string | undefined {
        const normalizedPath = this.normalizeRelPath(filePath);
        return normalizedPath ? this.fileHashes.get(normalizedPath) : undefined;
    }
}
