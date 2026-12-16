import childProcess from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { isPerfTraceEnabled, perfTrace } from '../utils/perf-trace';
import {
    RELATIONSHIP_FILE_CONTRIBUTION_SCHEMA_VERSION,
    isRelationshipManifest,
} from './contracts';
import type { RelationshipRecord } from './contracts';
import { stageRepositoryVocabularyIndex } from '../vocabulary/storage';
import {
    IDENTIFIER_POSTINGS_FILE_NAME,
    buildIdentifierPostingsBuffer,
    readIdentifierPostingsFile,
    updateIdentifierPostingsBuffer,
} from '../navigation/identifier-postings';
import { isRepositoryRelativePath } from '../paths/repository-path';
import { captureNavigationDirectoryWitness, resolveNavigationSnapshotPath, warnSnapshotPersistenceOnce, writeNavigationSnapshot } from '../navigation/snapshot';
import { isStrictBackgroundModeEnabled } from '../runtime/background-diagnostics';
import type { SnapshotAdjacencyOk, SnapshotRegistryOk, SnapshotVerificationOk } from '../navigation/snapshot';
import { NavigationDirectory } from '../navigation/snapshot-index';
import { YieldBudget, encodeShard, shardClaimKeys, stripUndefinedValuedKeys } from '../navigation/snapshot-writer';
import type { EdgeShards } from '../navigation/snapshot-writer';
import {
    buildRelationshipAdjacency,
    projectRelationshipAdjacencyShard,
} from '../navigation/relationship-adjacency';
import type { RelationshipAdjacencyRecord } from '../navigation/relationship-adjacency';
import type { SymbolRegistry } from './registry';
import type { RelationshipManifest, SymbolRegistryManifest } from './contracts';
import type { RelationshipAnalysisEvidence } from '../relationships';
import type { SemanticProviderCoverage } from '../semantic/contracts';
import { isSymbolIndexFile } from './sidecar-validators';
import {
    RELATIONSHIPS_DIR_NAME,
    SYMBOLS_DIR_NAME,
    compareStrings,
    readJson,
} from './sidecar-reads';
import type { WriteSymbolRegistrySidecarResult } from './sidecar-writes';
import {
    SHARD_IO_CONCURRENCY,
    TEMP_ENTRY_PREFIX,
    fsyncPath,
    getRelationshipAnalysisEvidence,
    samePathIdentity,
    settleShardBatch,
    uniqueSidecarEntryName,
    writeRelationshipSidecarInternal,
    writeSymbolRegistrySidecarInternal,
} from './sidecar-writes';
import type {
    RelationshipShardReuse,
    SymbolShardReuse,
} from './sidecar-writes';

const CLEANUP_ENTRY_PREFIX = '.satori-cleanup-';

export class PublicationNavigationStagingCleanupError extends Error {
    readonly cleanupStatus = 'unresolved' as const;

    constructor(
        readonly cleanupPath: string,
        readonly stagingCause: unknown,
        readonly cleanupCause: unknown,
    ) {
        super(
            `Publication navigation staging failed and cleanup is unresolved for '${cleanupPath}': ${
                cleanupCause instanceof Error ? cleanupCause.message : String(cleanupCause)
            }`,
        );
        this.name = 'PublicationNavigationStagingCleanupError';
    }
}

export interface StagePublicationNavigationInput {
    repositoryVocabularyEnabled?: boolean;
    publicationId: string;
    navigationRoot: string;
    registry: SymbolRegistry;
    records: RelationshipRecord[];
    analysisByFile: Map<string, RelationshipAnalysisEvidence> | Record<string, RelationshipAnalysisEvidence>;
    identifierTokensByFile?: ReadonlyMap<string, readonly string[] | null>;
    /** Per-file strict UTF-8 witness over the hashed source bytes (persisted postings flag). */
    identifierValidUtf8ByFile?: ReadonlyMap<string, boolean>;
    providerCoverage?: readonly SemanticProviderCoverage[];
    deltaReuse?: {
        basePublicationId: string;
        baseNavigationRoot: string;
        symbolFilesToRewrite: readonly string[];
        relationshipFilesToRewrite: readonly string[];
    };
}

export interface StagedPublicationNavigation extends WriteSymbolRegistrySidecarResult {
    publicationId: string;
    navigationRoot: string;
    normalizedRootPath: string;
    relationshipManifestHash: string;
    /** The persisted relationship manifest; its hash is `relationshipManifestHash`. */
    relationshipManifest: RelationshipManifest;
    relationshipCount: number;
    relationshipFileShardCount: number;
    sourceFileCount: number;
    physical: {
        logicalBytes: number;
        physicallyWrittenBytes: number;
        sharedFiles: number;
        writtenFiles: number;
    };
}

export interface PublicationNavigationSnapshotInput {
    publicationId: string;
    navigationRoot: string;
    normalizedRootPath: string;
    /** `manifestHash` returned by the symbol sidecar write for this publication. */
    symbolRegistryManifestHash: string;
    /** The persisted symbol manifest returned by the same write. */
    symbolManifest: SymbolRegistryManifest;
    registry: SymbolRegistry;
    records: readonly RelationshipRecord[];
    analysisByFile: Map<string, RelationshipAnalysisEvidence> | Record<string, RelationshipAnalysisEvidence>;
    relationshipManifestHash: string;
    relationshipManifest: RelationshipManifest;
}

/**
 * Packs and atomically persists the publication-bound navigation snapshot from
 * the data publication creation and sync already hold in memory, replacing the
 * former read-side build that re-read every shard on a cold process.
 *
 * The packed form must stay byte-compatible with what the sidecar readers
 * produce for the same publication: shards are grouped per persisted manifest
 * file (records for a file, plus its resolution-claim locators) and the
 * adjacency is the same per-shard projection the read path builds. The
 * snapshot is only written when its directory witness still matches, so a
 * publication whose shards changed underneath (a delta sync whose base
 * generation was just collected) keeps falling back to the sidecars.
 *
 * Returns false when the publication has no snapshot path or the witness is
 * unavailable; throws only on an unexpected packing or IO failure.
 */
export async function writePublicationNavigationSnapshot(
    input: PublicationNavigationSnapshotInput,
): Promise<boolean> {
    const navigationRoot = path.resolve(input.navigationRoot);
    if (!resolveNavigationSnapshotPath(navigationRoot, input.publicationId)) return false;
    const initialWitness = await captureNavigationDirectoryWitness(navigationRoot);
    if (!initialWitness) return false;

    const recordsByFile = new Map<string, RelationshipRecord[]>();
    for (const record of input.records) {
        const fileRecords = recordsByFile.get(record.file);
        if (fileRecords) fileRecords.push(record);
        else recordsByFile.set(record.file, [record]);
    }
    const edgeShards: EdgeShards | undefined = NavigationDirectory ? new Map() : undefined;
    const projectedByFile = new Map<string, readonly RelationshipAdjacencyRecord[]>();
    const packBudget = new YieldBudget();
    let validatedRecordCount = 0;
    for (const file of input.relationshipManifest.files) {
        // Shards persist as JSON, so sidecar readers see JSON-normalized
        // records (undefined-valued keys dropped). Strip those keys with the
        // snapshot serializer's normalizer instead of a JSON round-trip (no
        // stringify/parse of every record), or packed edges would decode
        // with extra undefined-valued keys the slow path never returns.
        // Symbols get the same treatment inside packSymbols. Yield on the
        // packing budget so a large publication never stalls the event loop
        // for the whole encoding loop.
        const fileRecords = (recordsByFile.get(file.path) ?? []).map((record) => stripUndefinedValuedKeys(record));
        validatedRecordCount += fileRecords.length;
        edgeShards?.set(
            file.path,
            encodeShard(
                fileRecords,
                shardClaimKeys(getRelationshipAnalysisEvidence(input.analysisByFile, file.path)?.resolutionClaims),
            ),
        );
        projectedByFile.set(file.path, projectRelationshipAdjacencyShard(fileRecords));
        await packBudget.checkpoint();
    }

    const registry: SnapshotRegistryOk = {
        status: 'ok',
        rootPath: navigationRoot,
        manifestHash: input.symbolRegistryManifestHash,
        registryManifestHash: input.symbolRegistryManifestHash,
        registry: { ...input.registry, manifest: input.symbolManifest },
        warnings: input.registry.warnings,
    };
    const verification: SnapshotVerificationOk = {
        status: 'ok',
        rootPath: navigationRoot,
        manifestHash: input.relationshipManifestHash,
        manifest: input.relationshipManifest,
    };
    const adjacency: SnapshotAdjacencyOk = {
        status: 'ok',
        rootPath: navigationRoot,
        manifestHash: input.relationshipManifestHash,
        manifest: input.relationshipManifest,
        // The sidecar projection reports no warnings; the validated count is
        // the records actually packed above (per manifest file), not the
        // caller's input count, which may hold records no shard encodes.
        adjacency: buildRelationshipAdjacency(projectedByFile, validatedRecordCount),
        warnings: [],
    };
    return writeNavigationSnapshot({
        normalizedRootPath: input.normalizedRootPath,
        publicationId: input.publicationId,
        navigationRoot,
        initialWitness,
        registry,
        verification,
        adjacency,
        edgeShards,
    });
}

/**
 * Records a snapshot-persistence failure through the shared background sink.
 * In production (non-strict) this stays best-effort: the sink never throws
 * there, and any unexpected recorder/sink error is swallowed so snapshot
 * persistence can never fail a publication. In strict background mode the
 * sink throws to surface the bug, and that throw must propagate instead of
 * being swallowed here — swallowing it would make strict mode a no-op on
 * publication paths. Expected ENOENT/abort skips never reach the throw:
 * `warnSnapshotPersistenceOnce` marks them expected and recording is a no-op.
 * Re-recording an already-recorded error object is deduped by identity in
 * `recordBackgroundError` (no duplicate entry or sink delivery, only the
 * strict rethrow repeats), so a failure that `writeNavigationSnapshot`
 * already recorded and threw in strict mode is never double-sunk here.
 */
export function recordSnapshotPersistenceFailure(
    publicationId: string,
    phase: string,
    error: unknown,
): void {
    try {
        warnSnapshotPersistenceOnce(publicationId, phase, error);
    } catch (recorderError) {
        if (isStrictBackgroundModeEnabled()) throw recorderError;
        // Non-strict unexpected recorder/sink error: already recorded and
        // warned by the sink where applicable; the caller is a publication
        // activation path that must not fail on snapshot persistence.
    }
}

const stagedNavigationIdentities = new WeakMap<StagedPublicationNavigation, fs.Stats>();

async function confirmPathAbsent(targetPath: string): Promise<void> {
    try {
        await fs.promises.lstat(targetPath);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
        throw error;
    }
    throw new Error(`Publication navigation still exists after cleanup: ${targetPath}`);
}

async function cleanupOwnedNavigationRoot(
    navigationRoot: string,
    expectedStat: fs.Stats,
): Promise<void> {
    const cleanupPath = path.join(
        path.dirname(navigationRoot),
        uniqueSidecarEntryName(CLEANUP_ENTRY_PREFIX),
    );
    try {
        await fs.promises.rename(navigationRoot, cleanupPath);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
        throw error;
    }
    const detachedStat = await fs.promises.lstat(cleanupPath);
    if (
        !detachedStat.isDirectory()
        || detachedStat.isSymbolicLink()
        || !samePathIdentity(expectedStat, detachedStat)
    ) {
        await fs.promises.rename(cleanupPath, navigationRoot).catch(() => undefined);
        throw new Error(`Publication navigation identity changed at '${navigationRoot}'.`);
    }
    await fs.promises.rm(cleanupPath, { recursive: true, force: false });
    await confirmPathAbsent(cleanupPath);
    await fsyncPath(path.dirname(navigationRoot));
}

async function collectDirectoryTreePaths(
    rootPath: string,
    files: string[],
    directories: string[],
): Promise<void> {
    const entries = await fs.promises.readdir(rootPath, { withFileTypes: true });
    for (const entry of entries.sort((left, right) => compareStrings(left.name, right.name))) {
        const entryPath = path.join(rootPath, entry.name);
        if (entry.isDirectory()) {
            await collectDirectoryTreePaths(entryPath, files, directories);
        } else if (entry.isFile()) {
            files.push(entryPath);
        } else {
            throw new Error(`Publication navigation contains unsupported filesystem entry '${entryPath}'.`);
        }
    }
    directories.push(rootPath);
}

// Filesystems whose syncfs(2) commits file data, inodes and directory entries
// to stable storage (their sync_fs commits the journal and flushes the device).
// Network, FUSE and 9p filesystems may not, so they keep per-file fsync.
const SYNCFS_DURABLE_FILESYSTEM_TYPES = new Set([
    0xef53, // ext2, ext3, ext4
    0x58465342, // xfs
    0x9123683e, // btrfs
]);
const SYNCFS_COMMANDS = ['/usr/bin/sync', '/bin/sync'];

/**
 * Makes the staged tree durable with one syncfs(2) (coreutils `sync -f`)
 * instead of one fsync per file. Each fsync costs a journal commit and a
 * device flush: 71,523 LibreOffice shards took 66 s that way and 8 s with one
 * syncfs on WSL2 ext4. Returns false when the fast path cannot prove
 * durability, and the caller then fsyncs every path. A failed syncfs marks
 * only the filesystem error as seen; each file's writeback error stays
 * unseen, so the per-file fallback still reports it.
 */
async function syncStagedFileSystem(rootPath: string, devices: ReadonlySet<number>): Promise<boolean> {
    if (process.platform !== 'linux' || devices.size !== 1) return false;
    if ((await fs.promises.stat(rootPath)).dev !== [...devices][0]) return false;
    if (!SYNCFS_DURABLE_FILESYSTEM_TYPES.has((await fs.promises.statfs(rootPath)).type)) return false;
    for (const command of SYNCFS_COMMANDS) {
        const error = await new Promise<childProcess.ExecFileException | null>((resolve) => {
            childProcess.execFile(command, ['-f', rootPath], { timeout: 600_000 }, (failure) => resolve(failure));
        });
        if (!error) return true;
        if (error.code !== 'ENOENT') return false;
    }
    return false;
}

async function fsyncDirectoryTree(
    rootPath: string,
    sharedFileSizes: ReadonlyMap<string, number> = new Map(),
): Promise<StagedPublicationNavigation['physical']> {
    const files: string[] = [];
    const directories: string[] = [];
    await collectDirectoryTreePaths(rootPath, files, directories);
    let logicalBytes = 0;
    let physicallyWrittenBytes = 0;
    let sharedFiles = 0;
    const writtenFiles: string[] = [];
    const devices = new Set<number>();
    for (let offset = 0; offset < files.length; offset += SHARD_IO_CONCURRENCY) {
        const batch = files.slice(offset, offset + SHARD_IO_CONCURRENCY);
        const stats = await settleShardBatch(batch.map(async (filePath) => {
            const relativePath = path.relative(rootPath, filePath).replace(/\\/g, '/');
            const sharedSize = sharedFileSizes.get(relativePath);
            if (sharedSize !== undefined) return { filePath, size: sharedSize, shared: true };
            const stat = await fs.promises.stat(filePath);
            devices.add(stat.dev);
            return { filePath, size: stat.size, shared: false };
        }));
        for (const { filePath, size, shared } of stats) {
            logicalBytes += size;
            if (shared) sharedFiles += 1;
            else {
                physicallyWrittenBytes += size;
                writtenFiles.push(filePath);
            }
        }
    }
    // Shared shards are hard links, so they live on the written shards'
    // filesystem; directories must be checked because one could be a mount.
    for (const directory of directories) devices.add((await fs.promises.stat(directory)).dev);
    if (!await syncStagedFileSystem(rootPath, devices)) {
        for (let offset = 0; offset < writtenFiles.length; offset += SHARD_IO_CONCURRENCY) {
            await settleShardBatch(writtenFiles.slice(offset, offset + SHARD_IO_CONCURRENCY).map(fsyncPath));
        }
        for (const directory of directories) await fsyncPath(directory);
    }
    return {
        logicalBytes,
        physicallyWrittenBytes,
        sharedFiles,
        writtenFiles: writtenFiles.length,
    };
}

function validateRewritePaths(paths: readonly string[], kind: string): Set<string> {
    const normalized = new Set<string>();
    for (const filePath of paths) {
        const candidate = filePath.replace(/\\/g, '/').replace(/^\/+/, '');
        if (!isRepositoryRelativePath(candidate)) {
            throw new Error(`Atomic navigation delta ${kind} rewrite path '${filePath}' is invalid.`);
        }
        normalized.add(candidate);
    }
    return normalized;
}

async function loadPublicationNavigationReuse(
    normalizedRootPath: string,
    input: NonNullable<StagePublicationNavigationInput['deltaReuse']>,
): Promise<{ symbols: SymbolShardReuse; relationships: RelationshipShardReuse }> {
    const sourceRoot = path.resolve(input.baseNavigationRoot);
    if (path.basename(path.dirname(sourceRoot)) !== input.basePublicationId) {
        throw new Error('Atomic navigation delta source path does not belong to the declared base Publication.');
    }
    const rawSymbolIndex = await readJson(path.join(sourceRoot, SYMBOLS_DIR_NAME, 'index.json'));
    if (!isSymbolIndexFile(rawSymbolIndex)) {
        throw new Error('Atomic navigation delta source lacks reusable symbol contributions; reindex is required.');
    }
    const rawManifest = await readJson(path.join(sourceRoot, 'manifest.json')) as { normalizedRootPath?: unknown };
    if (rawManifest?.normalizedRootPath !== normalizedRootPath) {
        throw new Error('Atomic navigation delta source belongs to a different codebase root; reindex is required.');
    }

    const rawRelationshipManifest = await readJson(path.join(sourceRoot, RELATIONSHIPS_DIR_NAME, 'manifest.json'));
    if (
        !isRelationshipManifest(rawRelationshipManifest)
        || rawRelationshipManifest.fileContributionSchemaVersion !== RELATIONSHIP_FILE_CONTRIBUTION_SCHEMA_VERSION
    ) {
        throw new Error('Atomic navigation delta source relationship metadata is incompatible; reindex is required.');
    }

    const sharedFileSizes = new Map<string, number>();
    return {
        symbols: {
            sourceRoot,
            filesByPath: new Map(rawSymbolIndex.files.map((file) => [file.path, file])),
            filesToRewrite: validateRewritePaths(input.symbolFilesToRewrite, 'symbol'),
            sharedFileSizes,
        },
        relationships: {
            sourceRoot,
            filesByPath: new Map(rawRelationshipManifest.files.map((file) => [file.path, file])),
            filesToRewrite: validateRewritePaths(input.relationshipFilesToRewrite, 'relationship'),
            sharedFileSizes,
        },
    };
}

export async function stagePublicationNavigation(
    input: StagePublicationNavigationInput,
): Promise<StagedPublicationNavigation> {
    const navigationRoot = path.resolve(input.navigationRoot);
    if (path.basename(path.dirname(navigationRoot)) !== input.publicationId) {
        throw new Error(`Publication '${input.publicationId}' navigation path does not belong to that Publication.`);
    }
    for (const file of input.registry.manifest.files) {
        if (!getRelationshipAnalysisEvidence(input.analysisByFile, file.path)) {
            throw new Error(`Relationship analysis evidence is missing for manifest file '${file.path}'.`);
        }
    }
    try {
        await fs.promises.lstat(navigationRoot);
        throw new Error(`Publication '${input.publicationId}' navigation is immutable and already exists.`);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }

    const reuse = input.deltaReuse
        ? await loadPublicationNavigationReuse(input.registry.manifest.normalizedRootPath, input.deltaReuse)
        : undefined;
    const buildRoot = path.join(path.dirname(navigationRoot), uniqueSidecarEntryName(TEMP_ENTRY_PREFIX));
    let navigationStat: fs.Stats | undefined;
    let renamed = false;
    try {
        const symbolsStartedAt = isPerfTraceEnabled() ? performance.now() : undefined;
        const symbolResult = await writeSymbolRegistrySidecarInternal({
            navigationRoot: buildRoot,
            registry: input.registry,
        }, reuse?.symbols);
        if (symbolsStartedAt !== undefined) perfTrace('navigation.stage.symbols', performance.now() - symbolsStartedAt);
        const relationshipsStartedAt = isPerfTraceEnabled() ? performance.now() : undefined;
        const relationshipResult = await writeRelationshipSidecarInternal({
            navigationRoot: buildRoot,
            normalizedRootPath: input.registry.manifest.normalizedRootPath,
            symbolRegistryManifestHash: symbolResult.manifestHash,
            relationshipVersion: input.registry.manifest.relationshipVersion,
            builtAt: input.registry.manifest.builtAt,
            files: input.registry.manifest.files,
            records: input.records,
            analysisByFile: input.analysisByFile,
            providerCoverage: input.providerCoverage,
        }, reuse?.relationships);
        if (relationshipsStartedAt !== undefined) perfTrace('navigation.stage.relationships', performance.now() - relationshipsStartedAt);

        if (input.repositoryVocabularyEnabled === true) {
            const vocabularyStartedAt = isPerfTraceEnabled() ? performance.now() : undefined;
            await stageRepositoryVocabularyIndex({
                navigationRoot: buildRoot, registry: input.registry, records: input.records,
                publicationId: input.publicationId, symbolManifestHash: symbolResult.manifestHash,
                relationshipManifestHash: relationshipResult.manifestHash,
            });
            if (vocabularyStartedAt !== undefined) perfTrace('navigation.stage.vocabulary', performance.now() - vocabularyStartedAt);
        }
        const identifierPostingsStartedAt = isPerfTraceEnabled() ? performance.now() : undefined;
        let identifierPostingsBuffer: Buffer | null | undefined;
        let identifierPostingsBudgetExceeded = false;
        if (reuse) {
            const baseRead = await readIdentifierPostingsFile(reuse.symbols.sourceRoot);
            if (
                baseRead.status === 'ok'
                && baseRead.index.matchesRetainedManifestHashes(
                    input.registry.manifest.files,
                    reuse.symbols.filesToRewrite,
                )
            ) {
                const nextPathSet = new Set(input.registry.manifest.files.map((file) => file.path));
                const deletedPaths = baseRead.index.files
                    .filter((file) => !nextPathSet.has(file.path))
                    .map((file) => file.path);
                const replaced = input.registry.manifest.files
                    .filter((file) => reuse.symbols.filesToRewrite.has(file.path))
                    .map((file) => ({
                        path: file.path,
                        hash: file.hash,
                        tokens: input.identifierTokensByFile?.get(file.path) ?? null,
                        validUtf8: input.identifierValidUtf8ByFile?.get(file.path) === true,
                    }));
                identifierPostingsBuffer = updateIdentifierPostingsBuffer(baseRead.index, {
                    replaced,
                    deletedPaths,
                });
                identifierPostingsBudgetExceeded = identifierPostingsBuffer === null;
            }
        } else if (input.identifierTokensByFile) {
            identifierPostingsBuffer = buildIdentifierPostingsBuffer(
                input.registry.manifest.files.map((file) => ({
                    path: file.path,
                    hash: file.hash,
                    tokens: input.identifierTokensByFile!.get(file.path) ?? null,
                    validUtf8: input.identifierValidUtf8ByFile?.get(file.path) === true,
                })),
            );
            identifierPostingsBudgetExceeded = identifierPostingsBuffer === null;
        }
        if (identifierPostingsBuffer) {
            await fs.promises.writeFile(
                path.join(buildRoot, IDENTIFIER_POSTINGS_FILE_NAME),
                identifierPostingsBuffer,
                { flag: 'wx' },
            );
            if (identifierPostingsStartedAt !== undefined) {
                perfTrace('navigation.stage.identifier_postings', performance.now() - identifierPostingsStartedAt, {
                    bytes: identifierPostingsBuffer.length,
                    delta: Boolean(reuse),
                });
            }
        } else if (identifierPostingsBudgetExceeded && identifierPostingsStartedAt !== undefined) {
            perfTrace('navigation.stage.identifier_postings', performance.now() - identifierPostingsStartedAt, {
                bytes: 0,
                delta: Boolean(reuse),
                budgetExceeded: true,
            });
        }
        const fsyncStartedAt = isPerfTraceEnabled() ? performance.now() : undefined;
        const physical = await fsyncDirectoryTree(buildRoot, reuse?.symbols.sharedFileSizes);
        if (fsyncStartedAt !== undefined) {
            perfTrace('navigation.stage.fsync_tree', performance.now() - fsyncStartedAt, {
                count: 1, files: physical.writtenFiles, sharedFiles: physical.sharedFiles,
                writtenBytes: physical.physicallyWrittenBytes,
            });
        }
        const mkdirStartedAt = isPerfTraceEnabled() ? performance.now() : undefined;
        await fs.promises.mkdir(path.dirname(navigationRoot), { recursive: true });
        if (mkdirStartedAt !== undefined) perfTrace('navigation.stage.mkdir', performance.now() - mkdirStartedAt, { stage: 'publish', count: 1 });
        const publishStartedAt = isPerfTraceEnabled() ? performance.now() : undefined;
        await fs.promises.rename(buildRoot, navigationRoot);
        renamed = true;
        navigationStat = await fs.promises.lstat(navigationRoot);
        await fsyncPath(path.dirname(navigationRoot));
        if (publishStartedAt !== undefined) perfTrace('navigation.stage.publish', performance.now() - publishStartedAt);

        // A full create owns its shards, so the packed snapshot can be written
        // here and every later process reads it instead of rebuilding it from
        // the sidecars. A delta reuse cannot: unchanged shards are hard links
        // into the base generation, whose collection changes their ctime, so
        // the caller packs that snapshot after garbage collection instead.
        if (!reuse) {
            const snapshotStartedAt = isPerfTraceEnabled() ? performance.now() : undefined;
            try {
                await writePublicationNavigationSnapshot({
                    publicationId: input.publicationId,
                    navigationRoot,
                    normalizedRootPath: input.registry.manifest.normalizedRootPath,
                    symbolRegistryManifestHash: symbolResult.manifestHash,
                    symbolManifest: symbolResult.manifest,
                    registry: input.registry,
                    records: input.records,
                    analysisByFile: input.analysisByFile,
                    relationshipManifestHash: relationshipResult.manifestHash,
                    relationshipManifest: relationshipResult.manifest,
                });
            } catch (snapshotError) {
                // If the snapshot write already recorded and threw this error
                // in strict mode (payload phase), recording again here is
                // deduped by error identity in the background sink: no
                // double entry/sink delivery, only the strict rethrow.
                recordSnapshotPersistenceFailure(input.publicationId, 'stage-snapshot', snapshotError);
            }
            if (snapshotStartedAt !== undefined) perfTrace('navigation.stage.snapshot', performance.now() - snapshotStartedAt);
        }

        const candidate: StagedPublicationNavigation = {
            rootPath: navigationRoot,
            navigationRoot,
            normalizedRootPath: input.registry.manifest.normalizedRootPath,
            publicationId: input.publicationId,
            manifestHash: symbolResult.manifestHash,
            manifest: symbolResult.manifest,
            fileShardCount: symbolResult.fileShardCount,
            symbolCount: symbolResult.symbolCount,
            relationshipManifestHash: relationshipResult.manifestHash,
            relationshipManifest: relationshipResult.manifest,
            relationshipCount: relationshipResult.relationshipCount,
            relationshipFileShardCount: relationshipResult.fileShardCount,
            sourceFileCount: input.registry.manifest.files.length,
            physical,
        };
        stagedNavigationIdentities.set(candidate, navigationStat);
        return candidate;
    } catch (error) {
        if (renamed && navigationStat) {
            try {
                await cleanupOwnedNavigationRoot(navigationRoot, navigationStat);
            } catch (cleanupError) {
                throw new PublicationNavigationStagingCleanupError(
                    navigationRoot,
                    error,
                    cleanupError,
                );
            }
            // The snapshot is a sibling of the navigation directory, so
            // removing the directory alone would leave it behind.
            await removePublicationSnapshot(navigationRoot, input.publicationId);
        }
        throw error;
    } finally {
        await fs.promises.rm(buildRoot, { recursive: true, force: true }).catch(() => undefined);
    }
}

export async function discardPublicationNavigation(
    candidate: StagedPublicationNavigation,
    beforeDelete?: () => void,
): Promise<void> {
    const expectedStat = stagedNavigationIdentities.get(candidate);
    if (!expectedStat) {
        throw new Error(`Publication navigation '${candidate.publicationId}' is not an owned staged candidate.`);
    }
    beforeDelete?.();
    await cleanupOwnedNavigationRoot(candidate.navigationRoot, expectedStat);
    await removePublicationSnapshot(candidate.navigationRoot, candidate.publicationId);
    stagedNavigationIdentities.delete(candidate);
}

/** The snapshot lives beside the navigation directory, so directory cleanup retires it too. */
async function removePublicationSnapshot(navigationRoot: string, publicationId: string): Promise<void> {
    const snapshotPath = resolveNavigationSnapshotPath(navigationRoot, publicationId);
    if (!snapshotPath) return;
    await fs.promises.rm(snapshotPath, { force: true }).catch(() => undefined);
}
