import {
    readRelationshipAnalysisEvidence,
    readRelationshipManifestSidecar,
    readRelationshipSidecar,
    readRelationshipSidecarProjection,
    readSymbolRegistrySidecar,
    resolveOwnerSymbolForChunk,
    verifyRelationshipSidecarChecksums,
} from '../symbols';
import {
    readPublicationManifestsLight,
    readSymbolRegistryManifestSidecar,
    type ReadPublicationManifestsLightResult,
    type ReadSymbolRegistryManifestSidecarResult,
} from '../symbols/sidecar-reads';
import { lookupRegistryBucket, lookupRegistrySymbol, NavigationDirectory, selectSnapshotEdges, snapshotEdges } from './snapshot-index';
import {
    shardClaimKeys,
    sourceClaimKey,
    symbolIdClaimKey,
    symbolNameClaimKey,
} from './snapshot-writer';
import { PublicationStateCache } from './publication-state-cache';
import {
    buildRelationshipAdjacency,
    compareNavigationRelationshipRecords,
    projectRelationshipAdjacencyShard,
} from './relationship-adjacency';
import type { RelationshipAdjacency, RelationshipAdjacencyRecord } from './relationship-adjacency';
import {
    captureNavigationDirectoryWitness,
    readNavigationSnapshot,
    sameNavigationDirectoryWitness,
    type NavigationDirectoryWitness,
    type VerifiedNavigationSnapshot,
} from './snapshot';
import {
    readIdentifierPostingsFile,
    type IdentifierPostingsReadResult,
} from './identifier-postings';
import type { RelationshipAnalysisEvidence } from '../relationships';
import type { ResolutionClaim } from '../relationships/resolution';
import type {
    ReadSymbolRegistrySidecarResult,
    RelationshipManifest,
    RelationshipRecord,
    RelationshipType,
    SymbolRecord,
    SymbolRegistry,
    SymbolRegistryManifest,
    SymbolSpan,
} from '../symbols';

type NavigationStoreFailure = {
    status: 'missing' | 'incompatible';
    rootPath: string;
    reason: string;
    /** Preserve the sidecar reader's corruption status for publication validation. */
    sourceStatus?: 'corrupt';
};

type NavigationStoreRegistryOk = {
    status: 'ok';
    rootPath: string;
    manifestHash: string;
    registryManifestHash: string;
    registry: SymbolRegistry;
    warnings: string[];
};

type NavigationStoreRelationshipsOk = {
    status: 'ok';
    rootPath: string;
    manifestHash: string;
    manifest: RelationshipManifest;
    records: RelationshipRecord[];
    warnings: string[];
};

type NavigationStoreRelationshipsNotChecked = {
    status: 'not_checked';
    rootPath: string;
    reason: string;
};

export type NavigationRegistryState = NavigationStoreRegistryOk | NavigationStoreFailure;

export type NavigationAnalysisEvidenceState =
    | {
        status: 'ok';
        rootPath: string;
        manifestHash: string;
        analysisByFile: Map<string, RelationshipAnalysisEvidence>;
    }
    | NavigationStoreFailure;

export type NavigationResolutionClaimsState =
    | {
        status: 'ok';
        rootPath: string;
        manifestHash: string;
        claims: ResolutionClaim[];
    }
    | NavigationStoreFailure;
export type NavigationRelationshipsState = NavigationStoreRelationshipsOk | NavigationStoreFailure;

export type NavigationRelationshipAdjacencyState =
    | {
        status: 'ok';
        rootPath: string;
        manifestHash: string;
        manifest: RelationshipManifest;
        adjacency: RelationshipAdjacency;
        warnings: string[];
    }
    | NavigationStoreFailure;

export type NavigationRelationshipManifestState =
    | {
        status: 'ok';
        rootPath: string;
        manifestHash: string;
        manifest: RelationshipManifest;
    }
    | NavigationStoreFailure;

export type NavigationRelationshipVerificationState = NavigationRelationshipManifestState;

export interface NavigationStoreInput {
    normalizedRootPath: string;
    publicationId: string;
    navigationRoot: string;
}

export interface NavigationSymbolsByFileInput extends NavigationStoreInput {
    file: string;
}

export type NavigationSymbolsByFileResult =
    | (NavigationStoreRegistryOk & { symbols: SymbolRecord[] })
    | NavigationStoreFailure;

export interface NavigationSymbolByInstanceIdInput extends NavigationStoreInput {
    symbolInstanceId: string;
}

export type NavigationSymbolByInstanceIdResult =
    | (NavigationStoreRegistryOk & { symbol: SymbolRecord | null })
    | NavigationStoreFailure;

export interface NavigationSymbolCandidatesByKeyInput extends NavigationStoreInput {
    symbolKey: string;
}

export type NavigationSymbolCandidatesByKeyResult =
    | (NavigationStoreRegistryOk & { symbols: SymbolRecord[] })
    | NavigationStoreFailure;

export interface NavigationOwnerForSpanInput extends NavigationStoreInput {
    file: string;
    span: SymbolSpan;
}

export type NavigationOwnerForSpanResult =
    | (NavigationStoreRegistryOk & { owner: SymbolRecord | null })
    | NavigationStoreFailure;

export interface NavigationRelationshipsQueryInput extends NavigationStoreInput {
    expectedSymbolRegistryManifestHash?: string;
    sourceInstanceId?: string;
    sourceKey?: string;
    targetInstanceId?: string;
    targetKey?: string;
    direction?: 'callers' | 'callees' | 'both';
    types?: RelationshipType[];
}

export interface NavigationCompatibilityState {
    rootPath: string;
    registry: NavigationRegistryState;
    relationships: NavigationRelationshipsState | NavigationStoreRelationshipsNotChecked;
}

export interface NavigationCompatibilityInput extends NavigationStoreInput {
    expectedSymbolRegistryManifestHash?: string;
}

export type NavigationResolutionEvidenceMatchKind =
    | 'source_call'
    | 'resolved_target'
    | 'candidate_target';

export interface NavigationResolutionEvidenceQueryInput extends NavigationStoreInput {
    expectedSymbolRegistryManifestHash?: string;
    sourceFile?: string;
    sourceInstanceId?: string;
    symbolInstanceId?: string;
    symbolQualifiedName?: string;
}

export interface NavigationResolutionEvidenceMatch {
    claim: ResolutionClaim;
    matchKind: NavigationResolutionEvidenceMatchKind;
}

export type NavigationResolutionEvidenceState =
    | {
        status: 'ok';
        rootPath: string;
        manifestHash: string;
        manifest: RelationshipManifest;
        matches: NavigationResolutionEvidenceMatch[];
        warnings: string[];
    }
    | NavigationStoreFailure;

function normalizeRelativeFilePath(filePath: string): string {
    return filePath.trim().replace(/\\/g, '/').replace(/^\/+/, '');
}

function compareStrings(a: string, b: string): number {
    return a < b ? -1 : a > b ? 1 : 0;
}

function matchesType(record: RelationshipRecord, types?: RelationshipType[]): boolean {
    return !types || types.length === 0 || types.includes(record.type);
}

function matchesSourceSelector(record: RelationshipRecord, input: NavigationRelationshipsQueryInput): boolean {
    if (input.sourceInstanceId && record.sourceInstanceId !== input.sourceInstanceId) {
        return false;
    }
    if (input.sourceKey && record.sourceKey !== input.sourceKey) {
        return false;
    }
    return Boolean(input.sourceInstanceId || input.sourceKey);
}

function matchesTargetSelector(record: RelationshipRecord, input: NavigationRelationshipsQueryInput): boolean {
    if (input.targetInstanceId && record.targetInstanceId !== input.targetInstanceId) {
        return false;
    }
    if (input.targetKey && record.targetKey !== input.targetKey) {
        return false;
    }
    return Boolean(input.targetInstanceId || input.targetKey);
}

function buildFailure(
    rootPath: string,
    reason: string,
    status: 'missing' | 'incompatible',
    sourceStatus?: 'corrupt',
): NavigationStoreFailure {
    return {
        status,
        rootPath,
        reason,
        ...(sourceStatus ? { sourceStatus } : {}),
    };
}

type RelationshipSelector = Pick<
    NavigationRelationshipsQueryInput,
    'sourceInstanceId' | 'sourceKey' | 'targetInstanceId' | 'targetKey' | 'direction' | 'types'
>;

function hasRelationshipFilter(input: RelationshipSelector): boolean {
    return Boolean(
        (input.direction && input.direction !== 'both')
        || input.sourceInstanceId
        || input.sourceKey
        || input.targetInstanceId
        || input.targetKey
        || (input.types && input.types.length > 0),
    );
}

function selectRelationshipRecords(
    records: readonly RelationshipRecord[],
    input: NavigationRelationshipsQueryInput,
): RelationshipRecord[] {
    const direction = input.direction || 'both';
    const hasSelector = Boolean(
        input.sourceInstanceId
        || input.sourceKey
        || input.targetInstanceId
        || input.targetKey
    );
    return records.filter((record) => {
        if (!matchesType(record, input.types)) {
            return false;
        }
        if (direction === 'callees') {
            return matchesSourceSelector(record, input);
        }
        if (direction === 'callers') {
            return matchesTargetSelector(record, input);
        }
        if (!hasSelector) {
            return true;
        }
        return matchesSourceSelector(record, input) || matchesTargetSelector(record, input);
    });
}

function matchResolutionClaim(
    claim: ResolutionClaim,
    input: NavigationResolutionEvidenceQueryInput,
): NavigationResolutionEvidenceMatchKind | undefined {
    if (input.sourceInstanceId && claim.sourceInstanceId === input.sourceInstanceId) {
        return 'source_call';
    }
    if (
        (input.symbolInstanceId && claim.targetInstanceId === input.symbolInstanceId)
        || (input.symbolQualifiedName && claim.targetSymbol === input.symbolQualifiedName)
    ) {
        return 'resolved_target';
    }
    if (
        claim.decision !== 'resolved'
        && claim.observation.candidates.some((candidate) => (
            (input.symbolInstanceId && candidate.symbolInstanceId === input.symbolInstanceId)
            || (input.symbolQualifiedName && candidate.qualifiedName === input.symbolQualifiedName)
        ))
    ) {
        return 'candidate_target';
    }
    return undefined;
}

/**
 * The resident relationship state for one Publication: query edges plus a
 * compact locator of which files hold resolution claims for a symbol. Bulky
 * analysis evidence (call sites, claims, flow facts) stays on disk and is read
 * per file on demand.
 */
type RelationshipRecordBuckets = {
    bySource: Map<string, RelationshipRecord[]>;
    byTarget: Map<string, RelationshipRecord[]>;
};

function buildRelationshipRecordBuckets(records: readonly RelationshipRecord[]): RelationshipRecordBuckets {
    const bySource = new Map<string, RelationshipRecord[]>();
    const byTarget = new Map<string, RelationshipRecord[]>();
    for (const record of records) {
        if (record.sourceInstanceId) {
            let list = bySource.get(record.sourceInstanceId);
            if (!list) {
                list = [];
                bySource.set(record.sourceInstanceId, list);
            }
            list.push(record);
        }
        if (record.targetInstanceId) {
            let list = byTarget.get(record.targetInstanceId);
            if (!list) {
                list = [];
                byTarget.set(record.targetInstanceId, list);
            }
            list.push(record);
        }
    }
    return { bySource, byTarget };
}

type LoadedRelationshipState =
    | NavigationStoreFailure
    | (NavigationStoreRelationshipsOk & {
        claimFilesByKey: Map<string, string[]>;
        /** Per-shard projection by reuse key; detached on retention expiry so in-flight reads stay intact. */
        shardsByReuseKey?: Map<string, RelationshipShardProjection>;
        /** Lazy immutable instance-ID buckets over already-sorted `records`, evicted with this state. */
        recordBuckets?: RelationshipRecordBuckets;
    });

type RelationshipShardProjection = {
    records: readonly RelationshipRecord[];
    claimKeys: readonly string[];
};

async function readRelationshipState(
    input: NavigationStoreInput & { expectedSymbolRegistryManifestHash: string },
    previousShards?: ReadonlyMap<string, RelationshipShardProjection>,
): Promise<LoadedRelationshipState> {
    const claimFilesByKey = new Map<string, string[]>();
    const shardsByReuseKey = new Map<string, RelationshipShardProjection>();
    const parsedClaimKeysByFile = new Map<string, string[]>();
    const result = await readRelationshipSidecar({
        normalizedRootPath: input.normalizedRootPath,
        expectedSymbolRegistryManifestHash: input.expectedSymbolRegistryManifestHash,
        publicationId: input.publicationId,
        navigationRoot: input.navigationRoot,
        visitAnalysisEvidence: (filePath, evidence) => {
            parsedClaimKeysByFile.set(filePath, shardClaimKeys(evidence.resolutionClaims));
        },
        shardReuse: {
            lookup: (key) => previousShards?.get(key)?.records,
            // Runs in manifest order, so each key lists its files in manifest order.
            visitShard: (filePath, key, records, reused) => {
                const claimKeys = reused
                    ? previousShards!.get(key)!.claimKeys
                    : parsedClaimKeysByFile.get(filePath) ?? [];
                parsedClaimKeysByFile.delete(filePath);
                shardsByReuseKey.set(key, { records, claimKeys });
                for (const claimKey of claimKeys) {
                    const files = claimFilesByKey.get(claimKey);
                    if (!files) {
                        claimFilesByKey.set(claimKey, [filePath]);
                    } else {
                        files.push(filePath);
                    }
                }
            },
        },
    });
    if (result.status !== 'ok') {
        return buildFailure(
            result.rootPath,
            result.reason,
            result.status === 'corrupt' ? 'incompatible' : result.status,
            result.status === 'corrupt' ? 'corrupt' : undefined,
        );
    }
    return {
        status: 'ok',
        rootPath: result.rootPath,
        manifestHash: result.manifestHash,
        manifest: result.manifest,
        records: result.records.sort(compareNavigationRelationshipRecords),
        warnings: result.warnings,
        claimFilesByKey,
        shardsByReuseKey,
    };
}

async function readRelationshipAdjacencyState(
    input: NavigationStoreInput & { expectedSymbolRegistryManifestHash: string },
): Promise<NavigationRelationshipAdjacencyState> {
    const projectedByFile = new Map<string, readonly RelationshipAdjacencyRecord[]>();
    let validatedRecordCount = 0;
    const result = await readRelationshipSidecarProjection({
        ...input,
        projectShard: (filePath, records) => {
            validatedRecordCount += records.length;
            projectedByFile.set(filePath, projectRelationshipAdjacencyShard(records));
        },
    });
    if (result.status !== 'ok') {
        return buildFailure(
            result.rootPath,
            result.reason,
            result.status === 'corrupt' ? 'incompatible' : result.status,
            result.status === 'corrupt' ? 'corrupt' : undefined,
        );
    }
    return {
        status: 'ok',
        rootPath: result.rootPath,
        manifestHash: result.manifestHash,
        manifest: result.manifest,
        adjacency: buildRelationshipAdjacency(projectedByFile, validatedRecordCount),
        warnings: result.warnings,
    };
}

function publicRelationshipState(state: LoadedRelationshipState): NavigationRelationshipsState {
    if (state.status !== 'ok') return state;
    return {
        status: 'ok',
        rootPath: state.rootPath,
        manifestHash: state.manifestHash,
        manifest: state.manifest,
        records: state.records,
        warnings: state.warnings,
    };
}

async function readRelationshipManifestState(
    input: NavigationStoreInput & { expectedSymbolRegistryManifestHash: string },
): Promise<NavigationRelationshipManifestState> {
    const result = await readRelationshipManifestSidecar({
        normalizedRootPath: input.normalizedRootPath,
        expectedSymbolRegistryManifestHash: input.expectedSymbolRegistryManifestHash,
        publicationId: input.publicationId,
        navigationRoot: input.navigationRoot,
    });
    if (result.status !== 'ok') {
        return buildFailure(
            result.rootPath,
            result.reason,
            result.status === 'corrupt' ? 'incompatible' : result.status,
            result.status === 'corrupt' ? 'corrupt' : undefined,
        );
    }
    return {
        status: 'ok',
        rootPath: result.rootPath,
        manifestHash: result.manifestHash,
        manifest: result.manifest,
    };
}

async function readRegistryState(input: NavigationStoreInput): Promise<NavigationRegistryState> {
    const result = await readSymbolRegistrySidecar(input);
    if (result.status !== 'ok') {
        return buildFailure(
            result.rootPath,
            result.reason,
            result.status === 'corrupt' ? 'incompatible' : result.status,
            result.status === 'corrupt' ? 'corrupt' : undefined,
        );
    }
    return {
        status: 'ok',
        rootPath: result.rootPath,
        manifestHash: result.manifestHash,
        registryManifestHash: result.manifestHash,
        registry: result.registry,
        warnings: result.warnings,
    };
}

export interface JsonNavigationStoreOptions {
    /** Codebase roots whose symbol registry stays resident. */
    maxRegistryRoots?: number;
    /** Codebase roots whose full relationship graph stays resident. */
    maxRelationshipRoots?: number;
    /** Codebase roots whose compact relationship adjacency stays resident. */
    maxRelationshipAdjacencyRoots?: number;
    /** Resident state is released after this long without use. 0 disables idle release. */
    idleMs?: number;
    /** Release per-shard reuse maps after this window to free V8 heap on query-only hosts. 0 disables. */
    shardReuseRetentionMs?: number;
    /** Available memory threshold below which each cache trims to 1 resident root. 0 disables. */
    lowMemoryThresholdBytes?: number;
    /** Injectable available-memory probe for deterministic tests. */
    availableMemoryBytes?: () => number;
    /**
     * Enable publication-bound binary snapshots verified by directory stat
     * witnesses and payload SHA-256. Snapshots are written when a publication
     * is created or synced; readers only verify and consume them.
     */
    persistentSnapshots?: boolean;
    /** @deprecated Snapshots are persisted at publication time, so reads never start background writes. */
    onSnapshotActivityChanged?: () => void;
    /** @deprecated Snapshots are persisted at publication time; no cold completion is deferred. */
    coldCompletionDelayMs?: number;
}

const DEFAULT_MAX_REGISTRY_ROOTS = 4;
const DEFAULT_MAX_RELATIONSHIP_ROOTS = 2;
const DEFAULT_NAVIGATION_IDLE_MS = 5 * 60_000;
const DEFAULT_SHARD_REUSE_RETENTION_MS = 60_000;
const DEFAULT_NAVIGATION_LOW_MEMORY_BYTES = 2 * 1024 * 1024 * 1024;
const DEFAULT_SNAPSHOT_HANDOFF_TTL_MS = 30_000;
const MAX_SNAPSHOT_HANDOFF_ENTRIES = 4;
// Bounds the transient evidence held while streaming every claim.
const RESOLUTION_CLAIM_SCAN_FILES_PER_READ = 64;

type SnapshotHandoffEntry = {
    symbolRegistryManifestHash: string;
    relationshipManifestHash: string;
    registry?: NavigationStoreRegistryOk;
    verification?: Extract<NavigationRelationshipVerificationState, { status: 'ok' }>;
    adjacency?: Extract<NavigationRelationshipAdjacencyState, { status: 'ok' }>;
    indexedAdjacencyValidation?: IndexedAdjacencyValidation;
    timer?: ReturnType<typeof setTimeout>;
};

/**
 * One-time witness binding for one indexed adjacency instance. The state
 * object lives on the snapshot handoff entry and, via a WeakMap keyed by
 * the adjacency state object itself, on the resident cache instance, so
 * eviction or replacement retires validation with the data it describes.
 * `validated` means a compatibility-equivalent load verified the directory
 * witness for this instance; `failed` means validation abstained, so both
 * gate and traversal readers must fall back to the full relationship load.
 * Adjacency loaded cold from the sidecar shards has no witness: uncertain.
 */
type IndexedAdjacencyValidation = {
    witness?: NavigationDirectoryWitness;
    state: 'unvalidated' | 'validated' | 'failed';
    flight?: Promise<boolean>;
};

/**
 * Sole owner of parsed navigation state in a process. Publication navigation
 * directories are immutable, so each root keeps one shared registry and one
 * shared relationship graph for its current Publication; superseded, idle and
 * least-recently-used roots are released.
 */
export class JsonNavigationStore {
    private readonly registries: PublicationStateCache<NavigationRegistryState>;
    private readonly symbolRegistryManifests: PublicationStateCache<ReadSymbolRegistryManifestSidecarResult>;
    private readonly lightPublicationManifests: PublicationStateCache<ReadPublicationManifestsLightResult>;
    private readonly relationshipManifests: PublicationStateCache<NavigationRelationshipManifestState>;
    private readonly relationshipVerifications: PublicationStateCache<NavigationRelationshipVerificationState>;
    private readonly relationships: PublicationStateCache<LoadedRelationshipState>;
    private readonly relationshipAdjacencies: PublicationStateCache<NavigationRelationshipAdjacencyState>;
    private readonly identifierPostings: PublicationStateCache<IdentifierPostingsReadResult>;
    private readonly shardReuseRetentionMs: number;
    private readonly persistentSnapshots: boolean;
    private readonly snapshotReadFlights = new Map<string, Promise<SnapshotHandoffEntry | null>>();
    private readonly loadedSnapshots = new Map<string, SnapshotHandoffEntry>();
    private readonly indexedAdjacencyValidations = new WeakMap<object, IndexedAdjacencyValidation>();

    public constructor(options: JsonNavigationStoreOptions = {}) {
        const idleMs = options.idleMs ?? DEFAULT_NAVIGATION_IDLE_MS;
        const lowMemoryThresholdBytes = options.lowMemoryThresholdBytes ?? DEFAULT_NAVIGATION_LOW_MEMORY_BYTES;
        this.shardReuseRetentionMs = Math.max(0, options.shardReuseRetentionMs ?? DEFAULT_SHARD_REUSE_RETENTION_MS);
        this.persistentSnapshots = options.persistentSnapshots === true;
        this.registries = new PublicationStateCache({
            maxRoots: options.maxRegistryRoots ?? DEFAULT_MAX_REGISTRY_ROOTS,
            idleMs,
            maxRootsUnderPressure: 1,
            lowMemoryThresholdBytes,
            availableMemoryBytes: options.availableMemoryBytes,
        });
        this.symbolRegistryManifests = new PublicationStateCache({
            maxRoots: options.maxRegistryRoots ?? DEFAULT_MAX_REGISTRY_ROOTS,
            idleMs,
            maxRootsUnderPressure: 1,
            lowMemoryThresholdBytes,
            availableMemoryBytes: options.availableMemoryBytes,
        });
        this.lightPublicationManifests = new PublicationStateCache({
            maxRoots: options.maxRegistryRoots ?? DEFAULT_MAX_REGISTRY_ROOTS,
            idleMs,
            maxRootsUnderPressure: 1,
            lowMemoryThresholdBytes,
            availableMemoryBytes: options.availableMemoryBytes,
        });
        this.relationshipManifests = new PublicationStateCache({
            maxRoots: options.maxRegistryRoots ?? DEFAULT_MAX_REGISTRY_ROOTS,
            idleMs,
            maxRootsUnderPressure: 1,
            lowMemoryThresholdBytes,
            availableMemoryBytes: options.availableMemoryBytes,
        });
        this.relationshipVerifications = new PublicationStateCache({
            maxRoots: options.maxRegistryRoots ?? DEFAULT_MAX_REGISTRY_ROOTS,
            idleMs,
            maxRootsUnderPressure: 1,
            lowMemoryThresholdBytes,
            availableMemoryBytes: options.availableMemoryBytes,
        });
        this.relationships = new PublicationStateCache({
            maxRoots: options.maxRelationshipRoots ?? DEFAULT_MAX_RELATIONSHIP_ROOTS,
            idleMs,
            maxRootsUnderPressure: 1,
            lowMemoryThresholdBytes,
            availableMemoryBytes: options.availableMemoryBytes,
        });
        this.relationshipAdjacencies = new PublicationStateCache({
            maxRoots: options.maxRelationshipAdjacencyRoots
                ?? options.maxRelationshipRoots
                ?? options.maxRegistryRoots
                ?? DEFAULT_MAX_REGISTRY_ROOTS,
            idleMs,
            maxRootsUnderPressure: 1,
            lowMemoryThresholdBytes,
            availableMemoryBytes: options.availableMemoryBytes,
        });
        this.identifierPostings = new PublicationStateCache({
            maxRoots: options.maxRegistryRoots ?? DEFAULT_MAX_REGISTRY_ROOTS,
            idleMs,
            maxRootsUnderPressure: 1,
            lowMemoryThresholdBytes,
            availableMemoryBytes: options.availableMemoryBytes,
        });
    }

    public hasResidentRegistry(input: NavigationStoreInput): boolean {
        return this.registries.has(input.normalizedRootPath, registryIdentity(input));
    }

    public hasResidentRelationships(
        input: NavigationStoreInput & { expectedSymbolRegistryManifestHash: string },
    ): boolean {
        return this.relationships.has(input.normalizedRootPath, relationshipIdentity(input));
    }

    public hasResidentRelationshipAdjacency(
        input: NavigationStoreInput & { expectedSymbolRegistryManifestHash: string },
    ): boolean {
        return this.relationshipAdjacencies.has(input.normalizedRootPath, relationshipIdentity(input));
    }

    /**
     * Snapshots are persisted when a publication is created or synced, so the
     * store never has a snapshot write in flight.
     */
    public getPendingSnapshotWriteCount(): number {
        return 0;
    }

    /**
     * Waits for in-flight snapshot reads and retires retained handoffs, so
     * shutdown never leaves a read or a handoff entry behind.
     */
    public async drainPendingSnapshotWrites(): Promise<void> {
        while (this.snapshotReadFlights.size > 0) {
            await Promise.allSettled([...this.snapshotReadFlights.values()]);
        }
        for (const key of [...this.loadedSnapshots.keys()]) {
            this.clearLoadedSnapshot(key);
        }
    }

    /**
     * Non-blocking wakeup optimization: begins reading and verifying a
     * publication-bound snapshot before the first search arrives so wake
     * overlaps disk/witness work with session restore and provider boot.
     */
    public prefetchSnapshot(input: NavigationStoreInput): void {
        if (!this.persistentSnapshots) return;
        // Prefetch is optional and shares the store-wide handoff budget.
        if (this.snapshotReadFlights.size + this.loadedSnapshots.size >= MAX_SNAPSHOT_HANDOFF_ENTRIES) return;
        const key = registryIdentity(input);
        if (this.registries.hasRetained(input.normalizedRootPath, key)) return;
        void this.loadSnapshotForPublication(input);
    }

    /**
     * Shared exact-endpoint query indexes for one immutable Publication.
     * Loading these indexes never hydrates the independently lazy full graph
     * or its shard-reuse cache.
     */
    public async getRelationshipAdjacency(
        input: NavigationStoreInput & { expectedSymbolRegistryManifestHash?: string },
    ): Promise<NavigationRelationshipAdjacencyState> {
        let expectedSymbolRegistryManifestHash = input.expectedSymbolRegistryManifestHash;
        if (!expectedSymbolRegistryManifestHash) {
            const registryState = await this.readRegistry(input);
            if (registryState.status !== 'ok') return registryState;
            expectedSymbolRegistryManifestHash = registryState.manifestHash;
        }
        const relationshipInput = {
            normalizedRootPath: input.normalizedRootPath,
            publicationId: input.publicationId,
            navigationRoot: input.navigationRoot,
            expectedSymbolRegistryManifestHash,
        };
        return this.relationshipAdjacencies.get(
            input.normalizedRootPath,
            relationshipIdentity(relationshipInput),
            async () => {
                if (this.persistentSnapshots) {
                    const fromSnapshot = await this.consumeLoadedSnapshotAdjacency(relationshipInput);
                    if (fromSnapshot) return fromSnapshot;
                }
                return readRelationshipAdjacencyState(relationshipInput);
            },
            (state) => state.status === 'ok',
        );
    }

    public async getManifest(input: NavigationStoreInput): Promise<NavigationRegistryState> {
        return this.readRegistry(input);
    }

    /** Ownership validation needs only the immutable manifest's file list. */
    public async getSymbolRegistryManifest(input: NavigationStoreInput): Promise<SymbolRegistryManifest | null> {
        const key = registryIdentity(input);
        const resident = this.registries.getRetained(input.normalizedRootPath, key);
        if (resident?.status === 'ok') return resident.registry.manifest;
        const read = await this.symbolRegistryManifests.get(
            input.normalizedRootPath,
            key,
            () => readSymbolRegistryManifestSidecar(input),
            (state) => state.status === 'ok',
        );
        return read.status === 'ok' ? read.manifest : null;
    }

    /**
     * Manifest-only navigation evidence for status reads: symbol and
     * relationship manifests plus their hash linkage, with no snapshot
     * hydration, shard reads, or shard-set sweeps. Full validation remains
     * the path for semantic/navigation reads.
     */
    public async getPublicationManifestsLight(
        input: NavigationStoreInput & { expectedRelationshipManifestHash?: string },
    ): Promise<ReadPublicationManifestsLightResult> {
        const key = input.expectedRelationshipManifestHash === undefined
            ? `${registryIdentity(input)}\0none`
            : `${registryIdentity(input)}\0hash\0${input.expectedRelationshipManifestHash}`;
        return this.lightPublicationManifests.get(
            input.normalizedRootPath,
            key,
            () => readPublicationManifestsLight(input),
            (state) => state.status === 'ok',
        );
    }

    public async getIdentifierPostings(
        input: NavigationStoreInput,
    ): Promise<IdentifierPostingsReadResult> {
        return this.identifierPostings.get(
            input.normalizedRootPath,
            registryIdentity(input),
            () => readIdentifierPostingsFile(input.navigationRoot),
            (state) => state.status === 'ok',
        );
    }

    public async getSymbolRegistrySidecarRead(input: NavigationStoreInput): Promise<ReadSymbolRegistrySidecarResult> {
        // Publication navigation directories are immutable, so the cache entry
        // for a publication identity is the sidecar read.
        const state = await this.readRegistry(input);
        if (state.status !== 'ok') {
            return {
                status: state.sourceStatus === 'corrupt' ? 'corrupt' : state.status,
                rootPath: state.rootPath,
                reason: state.reason,
            };
        }
        return {
            status: 'ok',
            publicationId: input.publicationId,
            rootPath: state.rootPath,
            manifestHash: state.manifestHash,
            registry: state.registry,
            warnings: state.warnings,
        };
    }

    public async getSymbolsByFile(input: NavigationSymbolsByFileInput): Promise<NavigationSymbolsByFileResult> {
        const registryState = await this.readRegistry(input);
        if (registryState.status !== 'ok') {
            return registryState;
        }
        return {
            ...registryState,
            symbols: lookupRegistryBucket(registryState.registry, 'symbolsByFile', normalizeRelativeFilePath(input.file)) || [],
        };
    }

    public async getSymbolByInstanceId(input: NavigationSymbolByInstanceIdInput): Promise<NavigationSymbolByInstanceIdResult> {
        const registryState = await this.readRegistry(input);
        if (registryState.status !== 'ok') {
            return registryState;
        }
        return {
            ...registryState,
            symbol: lookupRegistrySymbol(registryState.registry, input.symbolInstanceId) || null,
        };
    }

    public async getSymbolCandidatesByKey(input: NavigationSymbolCandidatesByKeyInput): Promise<NavigationSymbolCandidatesByKeyResult> {
        const registryState = await this.readRegistry(input);
        if (registryState.status !== 'ok') {
            return registryState;
        }
        return {
            ...registryState,
            symbols: lookupRegistryBucket(registryState.registry, 'symbolsByKey', input.symbolKey) || [],
        };
    }

    public async findOwnerForSpan(input: NavigationOwnerForSpanInput): Promise<NavigationOwnerForSpanResult> {
        const registryState = await this.readRegistry(input);
        if (registryState.status !== 'ok') {
            return registryState;
        }

        const symbols = registryState.registry.symbolsByFile.get(normalizeRelativeFilePath(input.file)) || [];
        if (symbols.length === 0) {
            return {
                ...registryState,
                owner: null,
            };
        }

        try {
            const owner = resolveOwnerSymbolForChunk({
                chunk: {
                    content: '',
                    metadata: {
                        startLine: input.span.startLine,
                        endLine: input.span.endLine,
                        ...(input.span.startByte !== undefined ? { startByte: input.span.startByte } : {}),
                        ...(input.span.endByte !== undefined ? { endByte: input.span.endByte } : {}),
                        ...(input.span.startColumn !== undefined ? { startColumn: input.span.startColumn } : {}),
                        ...(input.span.endColumn !== undefined ? { endColumn: input.span.endColumn } : {}),
                        filePath: normalizeRelativeFilePath(input.file),
                    },
                },
                symbols,
            });
            return {
                ...registryState,
                owner,
            };
        } catch {
            return {
                ...registryState,
                owner: null,
            };
        }
    }

    /**
     * Validate and return the relationship manifest + shard layout without
     * decompressing every per-file relationship shard. Callers that need
     * relationship edges or resolution claims still go through `getRelationships`.
     */
    public async getRelationshipManifest(
        input: NavigationStoreInput & { expectedSymbolRegistryManifestHash?: string },
    ): Promise<NavigationRelationshipManifestState> {
        let expectedSymbolRegistryManifestHash = input.expectedSymbolRegistryManifestHash;
        if (!expectedSymbolRegistryManifestHash) {
            const registryState = await this.readRegistry(input);
            if (registryState.status !== 'ok') return registryState;
            expectedSymbolRegistryManifestHash = registryState.manifestHash;
        }
        const relationshipInput = {
            normalizedRootPath: input.normalizedRootPath,
            publicationId: input.publicationId,
            navigationRoot: input.navigationRoot,
            expectedSymbolRegistryManifestHash,
        };
        const identity = relationshipIdentity(relationshipInput);
        if (this.relationships.has(input.normalizedRootPath, identity)) {
            const loaded = await this.readRelationships(relationshipInput);
            if (loaded.status !== 'ok') return loaded;
            return {
                status: 'ok',
                rootPath: loaded.rootPath,
                manifestHash: loaded.manifestHash,
                manifest: loaded.manifest,
            };
        }
        return this.relationshipManifests.get(
            input.normalizedRootPath,
            identity,
            () => readRelationshipManifestState(relationshipInput),
            (state) => state.status === 'ok',
        );
    }

    /**
     * Verifies relationship sidecar integrity without hydrating the in-memory
     * relationship graph when publication-bound shard checksums are present.
     * Legacy Publications without checksums fall back to full parsing.
     */
    public async verifyRelationships(
        input: NavigationStoreInput & {
            expectedSymbolRegistryManifestHash: string;
            expectedRelationshipManifestHash?: string;
        },
        onValidation?: () => void,
    ): Promise<NavigationRelationshipVerificationState> {
        const identity = relationshipIdentity(input);
        if (this.relationships.has(input.normalizedRootPath, identity)) {
            const loaded = await this.readRelationships(input);
            if (loaded.status !== 'ok') return loaded;
            if (
                input.expectedRelationshipManifestHash !== undefined
                && loaded.manifestHash !== input.expectedRelationshipManifestHash
            ) {
                return buildFailure(
                    loaded.rootPath,
                    'relationship manifest hash does not match Publication navigation descriptor',
                    'incompatible',
                    'corrupt',
                );
            }
            return {
                status: 'ok',
                rootPath: loaded.rootPath,
                manifestHash: loaded.manifestHash,
                manifest: loaded.manifest,
            };
        }

        const expectedRelationshipManifestHash = input.expectedRelationshipManifestHash;
        if (expectedRelationshipManifestHash === undefined) {
            return this.relationshipVerifications.get(
                input.normalizedRootPath,
                relationshipVerificationIdentity({ ...input, expectedRelationshipManifestHash: '' }),
                async () => {
                    onValidation?.();
                    const full = await this.getRelationships(input);
                    if (full.status !== 'ok') return full;
                    return {
                        status: 'ok',
                        rootPath: full.rootPath,
                        manifestHash: full.manifestHash,
                        manifest: full.manifest,
                    };
                },
                (state) => state.status === 'ok',
            );
        }

        return this.relationshipVerifications.get(
            input.normalizedRootPath,
            relationshipVerificationIdentity({ ...input, expectedRelationshipManifestHash }),
            async () => {
                onValidation?.();
                if (this.persistentSnapshots) {
                    const fromSnapshot = await this.consumeLoadedSnapshotVerification(
                        input,
                        expectedRelationshipManifestHash,
                    );
                    if (fromSnapshot) return fromSnapshot;
                }
                const verified = await verifyRelationshipSidecarChecksums({
                    normalizedRootPath: input.normalizedRootPath,
                    expectedSymbolRegistryManifestHash: input.expectedSymbolRegistryManifestHash,
                    expectedRelationshipManifestHash,
                    publicationId: input.publicationId,
                    navigationRoot: input.navigationRoot,
                });
                if (verified.status === 'ok') {
                    return {
                        status: 'ok',
                        rootPath: verified.rootPath,
                        manifestHash: verified.manifestHash,
                        manifest: verified.manifest,
                    };
                }
                if (verified.status === 'fallback_required') {
                    const full = await this.getRelationships(input);
                    if (full.status !== 'ok') return full;
                    return {
                        status: 'ok',
                        rootPath: full.rootPath,
                        manifestHash: full.manifestHash,
                        manifest: full.manifest,
                    };
                }
                return buildFailure(
                    verified.rootPath,
                    verified.reason,
                    verified.status === 'corrupt' ? 'incompatible' : verified.status,
                    verified.status === 'corrupt' ? 'corrupt' : undefined,
                );
            },
            (state) => state.status === 'ok',
        );
    }

    /** Never parse the compact sidecar just to discover that there is no indexed reader. */
    /**
     * Compatibility-equivalent indexed gate. Legacy semantics: the first
     * compatibility-equivalent read per Publication re-verifies the shards
     * on disk (the full load would), and later reads serve the resident
     * state even if shards are damaged afterwards. Validation state is
     * bound to the adjacency instance itself (handoff entry, then the
     * resident cache value), never to a separate per-root record: a
     * snapshot load performed by this gate was just witnessed, while
     * adjacency retained earlier (registry/verification consumption,
     * prefetch, or traversal priming with `validateSnapshotWitness: false`)
     * is re-verified against its load-time witness on first gate use.
     * Failure or uncertainty abstains (undefined) so callers fall back to
     * the full relationship load, and the failure is remembered on that
     * instance so traversal readers abstain too. A traversal that arrives
     * while a gate validation is in flight joins that single flight. No
     * directory sweep happens on warm reads.
     */
    public async getIndexedAdjacency(
        input: NavigationStoreInput & { expectedSymbolRegistryManifestHash: string },
        options?: { validateSnapshotWitness?: boolean },
    ) {
        if (!this.persistentSnapshots || !NavigationDirectory || this.hasResidentRelationships(input)) return undefined;
        const validateWitness = options?.validateSnapshotWitness !== false;
        const root = input.normalizedRootPath;
        const identity = relationshipIdentity(input);
        const resident = this.relationshipAdjacencies.getRetained(root, identity);
        if (resident?.status === 'ok') {
            const validation = this.indexedValidationForAdjacency(resident);
            if (validateWitness) {
                if (!await this.validateIndexedAdjacency(input, validation, false)) return undefined;
                // Replacement during validation retires this instance: never
                // serve (or reinsert) it over the superseding publication.
                if (this.relationshipAdjacencies.getRetained(root, identity) !== resident) return undefined;
            } else {
                if (validation.state === 'failed') return undefined;
                if (validation.flight && !await validation.flight) return undefined;
            }
        } else {
            const handoff = this.retainedHandoffAdjacency(input);
            const validation = handoff ? this.indexedValidationForHandoff(handoff) : undefined;
            if (validateWitness && validation && handoff) {
                // Retained handoff witnessed at an earlier load: re-verify
                // now, synchronously starting the single flight before any
                // await, so a concurrent traversal joins it below.
                if (!await this.validateIndexedAdjacency(input, validation, false)) return undefined;
                if (!this.handoffAdjacencyIsCurrent(input, handoff)) return undefined;
            } else if (validateWitness) {
                const pending = await this.loadSnapshotForPublication(input);
                if (!pending?.adjacency || pending.symbolRegistryManifestHash !== input.expectedSymbolRegistryManifestHash) return undefined;
                // This gate caused or joined the load, whose read verified
                // the directory witness before returning the snapshot.
                if (!await this.validateIndexedAdjacency(input, this.indexedValidationForHandoff(pending), true)) return undefined;
                if (!this.handoffAdjacencyIsCurrent(input, pending)) return undefined;
            } else {
                if (validation?.state === 'failed') return undefined;
                if (validation?.flight) {
                    if (!await validation.flight) return undefined;
                } else {
                    const pending = await this.loadSnapshotForPublication(input);
                    if (!pending?.adjacency || pending.symbolRegistryManifestHash !== input.expectedSymbolRegistryManifestHash) return undefined;
                }
            }
        }
        const state = await this.getRelationshipAdjacency(input);
        return state.status === 'ok' && snapshotEdges.has(state.adjacency) ? state : undefined;
    }

    private indexedValidationForAdjacency(
        adjacency: Extract<NavigationRelationshipAdjacencyState, { status: 'ok' }>,
    ): IndexedAdjacencyValidation {
        let validation = this.indexedAdjacencyValidations.get(adjacency);
        if (!validation) {
            validation = { state: 'unvalidated' };
            this.indexedAdjacencyValidations.set(adjacency, validation);
        }
        return validation;
    }

    private indexedValidationForHandoff(entry: SnapshotHandoffEntry): IndexedAdjacencyValidation {
        entry.indexedAdjacencyValidation ??= { state: 'unvalidated' };
        if (entry.adjacency) {
            this.indexedAdjacencyValidations.set(entry.adjacency, entry.indexedAdjacencyValidation);
        }
        return entry.indexedAdjacencyValidation;
    }

    private retainedHandoffAdjacency(
        input: NavigationStoreInput & { expectedSymbolRegistryManifestHash: string },
    ): SnapshotHandoffEntry | undefined {
        const entry = this.loadedSnapshots.get(registryIdentity(input));
        return entry?.adjacency && entry.symbolRegistryManifestHash === input.expectedSymbolRegistryManifestHash
            ? entry
            : undefined;
    }

    private handoffAdjacencyIsCurrent(
        input: NavigationStoreInput & { expectedSymbolRegistryManifestHash: string },
        entry: SnapshotHandoffEntry,
    ): boolean {
        const root = input.normalizedRootPath;
        const identity = relationshipIdentity(input);
        const retainedIdentity = this.relationshipAdjacencies.getRetainedIdentity(root);
        if (retainedIdentity !== undefined && retainedIdentity !== identity) return false;
        return this.loadedSnapshots.get(registryIdentity(input)) === entry
            || this.relationshipAdjacencies.getRetained(root, identity) === entry.adjacency;
    }

    private validateIndexedAdjacency(
        input: NavigationStoreInput,
        validation: IndexedAdjacencyValidation,
        freshSnapshotLoad: boolean,
    ): Promise<boolean> {
        if (validation.state === 'validated') return Promise.resolve(true);
        if (validation.state === 'failed') return Promise.resolve(false);
        if (freshSnapshotLoad && validation.witness) {
            validation.state = 'validated';
            validation.flight = undefined;
            return Promise.resolve(true);
        }
        if (validation.flight) return validation.flight;
        const witness = validation.witness;
        if (!witness) {
            // No load-time witness for this instance (cold sidecar load or
            // uncertainty): fail closed and remember it on the instance.
            validation.state = 'failed';
            return Promise.resolve(false);
        }
        validation.flight = (async (): Promise<boolean> => {
            let actual: NavigationDirectoryWitness | null;
            try {
                actual = await captureNavigationDirectoryWitness(input.navigationRoot);
            } catch {
                // Transient capture failure (e.g. EMFILE): fail closed for
                // this call, but leave the instance 'unvalidated' so a
                // future call can retry instead of being poisoned forever.
                return false;
            }
            if (actual === null) {
                // Unavailable right now: same transient treatment. Only a
                // captured, definitively mismatching witness memoizes
                // 'failed' below.
                return false;
            }
            const ok = sameNavigationDirectoryWitness(witness, actual);
            if (validation.state === 'unvalidated') {
                validation.state = ok ? 'validated' : 'failed';
            }
            return ok;
        })().finally(() => {
            validation.flight = undefined;
        });
        return validation.flight;
    }

    public async getRelationships(input: NavigationRelationshipsQueryInput): Promise<NavigationRelationshipsState> {
        // Key-only selectors can match edges without resolved endpoints.
        // Narrow only when every active selector has an indexed instance ID.
        const source = input.direction === 'callers' ? undefined : input.sourceInstanceId;
        const target = input.direction === 'callees' ? undefined : input.targetInstanceId;
        if (this.persistentSnapshots && (source || target) && input.expectedSymbolRegistryManifestHash
            && !(input.direction !== 'callers' && input.sourceKey && !source)
            && !(input.direction !== 'callees' && input.targetKey && !target)) {
            const adjacency = await this.getIndexedAdjacency({ ...input, expectedSymbolRegistryManifestHash: input.expectedSymbolRegistryManifestHash });
            if (adjacency) {
                const selected = selectSnapshotEdges(adjacency.adjacency, source, target);
                if (selected) {
                    const { rootPath, manifestHash, manifest, warnings } = adjacency;
                    return { status: 'ok', rootPath, manifestHash, manifest, warnings,
                        records: selectRelationshipRecords(selected, input) };
                }
            }
        }
        const state = await this.readRelationships(input);
        if (state.status !== 'ok') return state;
        const publicState = publicRelationshipState(state);
        if (publicState.status !== 'ok' || !hasRelationshipFilter(input)) return publicState;
        // Narrow directional instance-ID lookups via lazy immutable buckets over
        // `state.records` (already validated and sorted), avoiding an O(N) scan
        // over all relationships on every call_graph request.
        let candidateRecords: readonly RelationshipRecord[] = publicState.records;
        if (input.direction === 'callees' && input.sourceInstanceId) {
            state.recordBuckets ??= buildRelationshipRecordBuckets(state.records);
            candidateRecords = state.recordBuckets.bySource.get(input.sourceInstanceId) ?? [];
        } else if (input.direction === 'callers' && input.targetInstanceId) {
            state.recordBuckets ??= buildRelationshipRecordBuckets(state.records);
            candidateRecords = state.recordBuckets.byTarget.get(input.targetInstanceId) ?? [];
        }
        return {
            ...publicState,
            records: selectRelationshipRecords(candidateRecords, input),
        };
    }

    /**
     * Reads the analysis evidence of the given files from the Publication's
     * relationship shards. Not retained: callers hold it only as long as needed.
     */
    public async getAnalysisEvidenceForFiles(
        input: NavigationStoreInput & { expectedSymbolRegistryManifestHash?: string; files: readonly string[] },
    ): Promise<NavigationAnalysisEvidenceState> {
        let expectedSymbolRegistryManifestHash = input.expectedSymbolRegistryManifestHash;
        if (!expectedSymbolRegistryManifestHash) {
            const registryState = await this.readRegistry(input);
            if (registryState.status !== 'ok') return registryState;
            expectedSymbolRegistryManifestHash = registryState.manifestHash;
        }
        const relationshipInput = { ...input, expectedSymbolRegistryManifestHash };
        // Reuse a positive full-read proof when a genuine bulk consumer already
        // loaded it. Otherwise validate every shard through the compact reader,
        // including unselected analysis, before reading the requested evidence.
        const state = this.hasResidentRelationships(relationshipInput)
            ? await this.readRelationships(relationshipInput)
            : await this.getRelationshipAdjacency(relationshipInput);
        if (state.status !== 'ok') return state;
        return this.readAnalysisEvidence(input, state, input.files.map(normalizeRelativeFilePath));
    }

    /**
     * Streams every resolution claim of the Publication. The result is not
     * retained; per-file evidence other than claims is dropped while reading.
     */
    public async getAllResolutionClaims(
        input: NavigationStoreInput & { expectedSymbolRegistryManifestHash?: string },
    ): Promise<NavigationResolutionClaimsState> {
        const state = await this.readRelationships(input);
        if (state.status !== 'ok') return state;
        const files = state.manifest.files
            .filter((file) => file.analysisEvidencePresent)
            .map((file) => file.path);
        const claims: ResolutionClaim[] = [];
        for (let offset = 0; offset < files.length; offset += RESOLUTION_CLAIM_SCAN_FILES_PER_READ) {
            const evidence = await this.readAnalysisEvidence(
                input,
                state,
                files.slice(offset, offset + RESOLUTION_CLAIM_SCAN_FILES_PER_READ),
            );
            if (evidence.status !== 'ok') return evidence;
            for (const fileEvidence of evidence.analysisByFile.values()) {
                for (const claim of fileEvidence.resolutionClaims ?? []) claims.push(claim);
            }
        }
        return {
            status: 'ok',
            rootPath: state.rootPath,
            manifestHash: state.manifestHash,
            claims,
        };
    }

    public async getResolutionEvidence(
        input: NavigationResolutionEvidenceQueryInput,
    ): Promise<NavigationResolutionEvidenceState> {
        const indexed = input.expectedSymbolRegistryManifestHash
            ? await this.getIndexedAdjacency({ ...input, expectedSymbolRegistryManifestHash: input.expectedSymbolRegistryManifestHash })
            : undefined;
        const relationshipState = indexed ?? await this.readRelationships(input);
        if (relationshipState.status !== 'ok') return relationshipState;

        const sourceFile = input.sourceFile ? normalizeRelativeFilePath(input.sourceFile) : undefined;
        let files: string[];
        if (sourceFile) {
            files = [sourceFile];
        } else {
            const selected = new Set<string>();
            const keys = [
                ...(input.sourceInstanceId ? [sourceClaimKey(input.sourceInstanceId)] : []),
                ...(input.symbolInstanceId ? [symbolIdClaimKey(input.symbolInstanceId)] : []),
                ...(input.symbolQualifiedName ? [symbolNameClaimKey(input.symbolQualifiedName)] : []),
            ];
            for (const key of keys) {
                if ('adjacency' in relationshipState) {
                    const { claims } = snapshotEdges.get(relationshipState.adjacency)!;
                    for (const id of claims.select([key])) selected.add(relationshipState.manifest.files[id].path);
                } else {
                    for (const file of relationshipState.claimFilesByKey.get(key) ?? []) selected.add(file);
                }
            }
            files = [...selected];
        }
        const evidence = await this.readAnalysisEvidence(input, relationshipState, files);
        if (evidence.status !== 'ok') return evidence;

        const matches: NavigationResolutionEvidenceMatch[] = [];
        for (const fileEvidence of evidence.analysisByFile.values()) {
            for (const claim of fileEvidence.resolutionClaims ?? []) {
                const matchKind = matchResolutionClaim(claim, input);
                if (matchKind) matches.push({ claim, matchKind });
            }
        }
        matches.sort((left, right) => (
            compareStrings(left.claim.sourceFile, right.claim.sourceFile)
            || left.claim.callSpan.startByte - right.claim.callSpan.startByte
            || left.claim.callSpan.endByte - right.claim.callSpan.endByte
            || compareStrings(left.matchKind, right.matchKind)
        ));
        return {
            status: 'ok',
            rootPath: relationshipState.rootPath,
            manifestHash: relationshipState.manifestHash,
            manifest: relationshipState.manifest,
            matches,
            warnings: relationshipState.warnings,
        };
    }

    public async getCompatibilityState(input: NavigationCompatibilityInput): Promise<NavigationCompatibilityState> {
        const rootPath = input.navigationRoot;
        const registry = await this.readRegistry(input);
        const expectedManifestHash = input.expectedSymbolRegistryManifestHash
            || (registry.status === 'ok' ? registry.manifestHash : undefined);

        if (!expectedManifestHash) {
            return {
                rootPath,
                registry,
                relationships: {
                    status: 'not_checked',
                    rootPath,
                    reason: 'symbol registry is unavailable; relationship compatibility was not checked',
                },
            };
        }

        const relationships = await this.getRelationships({
            normalizedRootPath: input.normalizedRootPath,
            publicationId: input.publicationId,
            navigationRoot: input.navigationRoot,
            expectedSymbolRegistryManifestHash: expectedManifestHash,
        });

        return {
            rootPath,
            registry,
            relationships,
        };
    }

    private readRegistry(input: NavigationStoreInput): Promise<NavigationRegistryState> {
        const storeInput: NavigationStoreInput = {
            normalizedRootPath: input.normalizedRootPath,
            publicationId: input.publicationId,
            navigationRoot: input.navigationRoot,
        };
        return this.registries.get(
            input.normalizedRootPath,
            registryIdentity(input),
            async () => {
                if (this.persistentSnapshots) {
                    const fromSnapshot = await this.consumeLoadedSnapshotRegistry(storeInput);
                    if (fromSnapshot) return fromSnapshot;
                }
                return readRegistryState(storeInput);
            },
            (state) => state.status === 'ok',
        );
    }

    private clearLoadedSnapshot(key: string): void {
        const entry = this.loadedSnapshots.get(key);
        if (!entry) return;
        if (entry.timer) clearTimeout(entry.timer);
        this.loadedSnapshots.delete(key);
    }

    private pruneLoadedSnapshot(key: string): void {
        const entry = this.loadedSnapshots.get(key);
        if (!entry) return;
        if (!entry.registry && !entry.verification && !entry.adjacency) {
            this.clearLoadedSnapshot(key);
        }
    }

    private storeLoadedSnapshot(
        input: NavigationStoreInput,
        key: string,
        snapshot: VerifiedNavigationSnapshot,
    ): SnapshotHandoffEntry {
        this.clearLoadedSnapshot(key);
        const symHash = snapshot.header.symbolRegistryManifestHash;
        const relHash = snapshot.header.relationshipManifestHash;
        // Bind the load-time witness to this handoff's adjacency instance
        // (unvalidated): a later gate read may serve it only after a fresh
        // load by that gate or a one-time re-verification against the
        // witness. Reloads create a new instance with its own binding.
        const indexedAdjacencyValidation: IndexedAdjacencyValidation = {
            witness: { files: snapshot.header.files, witnesses: snapshot.header.witnesses },
            state: 'unvalidated',
        };
        const registryResident = this.registries.hasRetained(input.normalizedRootPath, key);
        const verificationResident = this.relationshipVerifications.hasRetained(
            input.normalizedRootPath,
            relationshipVerificationIdentity({
                ...input,
                expectedSymbolRegistryManifestHash: symHash,
                expectedRelationshipManifestHash: relHash,
            }),
        );
        const adjacencyResident = this.relationshipAdjacencies.hasRetained(
            input.normalizedRootPath,
            relationshipIdentity({
                ...input,
                expectedSymbolRegistryManifestHash: symHash,
            }),
        );
        const entry: SnapshotHandoffEntry = {
            symbolRegistryManifestHash: symHash,
            relationshipManifestHash: relHash,
            ...(registryResident ? {} : { registry: snapshot.registry }),
            ...(verificationResident ? {} : { verification: snapshot.verification }),
            ...(adjacencyResident ? {} : {
                adjacency: snapshot.adjacency,
                indexedAdjacencyValidation,
            }),
        };
        if (!adjacencyResident) {
            this.indexedAdjacencyValidations.set(snapshot.adjacency, indexedAdjacencyValidation);
        }
        if (!entry.registry && !entry.verification && !entry.adjacency) {
            return entry;
        }
        entry.timer = setTimeout(() => {
            if (this.loadedSnapshots.get(key) === entry) {
                this.loadedSnapshots.delete(key);
            }
        }, DEFAULT_SNAPSHOT_HANDOFF_TTL_MS);
        entry.timer.unref?.();
        this.loadedSnapshots.set(key, entry);
        while (this.loadedSnapshots.size > MAX_SNAPSHOT_HANDOFF_ENTRIES) {
            const oldestKey = this.loadedSnapshots.keys().next().value as string | undefined;
            if (!oldestKey) break;
            this.clearLoadedSnapshot(oldestKey);
        }
        return entry;
    }

    private loadSnapshotForPublication(
        input: NavigationStoreInput,
    ): Promise<SnapshotHandoffEntry | null> {
        const key = registryIdentity(input);
        const cached = this.loadedSnapshots.get(key);
        if (cached) return Promise.resolve(cached);
        const existingFlight = this.snapshotReadFlights.get(key);
        if (existingFlight) return existingFlight;

        const flight = readNavigationSnapshot(input)
            .then((snapshot) => (snapshot ? this.storeLoadedSnapshot(input, key, snapshot) : null))
            .catch(() => null)
            .finally(() => {
                if (this.snapshotReadFlights.get(key) === flight) {
                    this.snapshotReadFlights.delete(key);
                }
            });
        this.snapshotReadFlights.set(key, flight);
        return flight;
    }

    private async consumeLoadedSnapshotRegistry(
        input: NavigationStoreInput,
    ): Promise<NavigationStoreRegistryOk | null> {
        const key = registryIdentity(input);
        const entry = await this.loadSnapshotForPublication(input);
        if (!entry?.registry) return null;
        const result = entry.registry;
        entry.registry = undefined;
        this.pruneLoadedSnapshot(key);
        return result;
    }

    private async consumeLoadedSnapshotVerification(
        input: NavigationStoreInput & { expectedSymbolRegistryManifestHash: string },
        expectedRelationshipManifestHash: string,
    ): Promise<Extract<NavigationRelationshipVerificationState, { status: 'ok' }> | null> {
        const key = registryIdentity(input);
        const entry = await this.loadSnapshotForPublication(input);
        if (
            !entry?.verification
            || entry.symbolRegistryManifestHash !== input.expectedSymbolRegistryManifestHash
            || entry.relationshipManifestHash !== expectedRelationshipManifestHash
        ) {
            return null;
        }
        const result = entry.verification;
        entry.verification = undefined;
        this.pruneLoadedSnapshot(key);
        return result;
    }

    private async consumeLoadedSnapshotAdjacency(
        input: NavigationStoreInput & { expectedSymbolRegistryManifestHash: string },
    ): Promise<Extract<NavigationRelationshipAdjacencyState, { status: 'ok' }> | null> {
        const key = registryIdentity(input);
        const entry = await this.loadSnapshotForPublication(input);
        if (
            !entry?.adjacency
            || entry.symbolRegistryManifestHash !== input.expectedSymbolRegistryManifestHash
        ) {
            return null;
        }
        // Validation state travels with the adjacency instance into the
        // resident cache; the handoff entry itself may be pruned next.
        this.indexedValidationForHandoff(entry);
        const result = entry.adjacency;
        entry.adjacency = undefined;
        entry.indexedAdjacencyValidation = undefined;
        this.pruneLoadedSnapshot(key);
        return result;
    }

    private async readRelationships(
        input: NavigationStoreInput & { expectedSymbolRegistryManifestHash?: string },
    ): Promise<LoadedRelationshipState> {
        let expectedSymbolRegistryManifestHash = input.expectedSymbolRegistryManifestHash;
        if (!expectedSymbolRegistryManifestHash) {
            const registryState = await this.readRegistry(input);
            if (registryState.status !== 'ok') return registryState;
            expectedSymbolRegistryManifestHash = registryState.manifestHash;
        }
        const relationshipInput = {
            normalizedRootPath: input.normalizedRootPath,
            publicationId: input.publicationId,
            navigationRoot: input.navigationRoot,
            expectedSymbolRegistryManifestHash,
        };
        return this.relationships.get(
            input.normalizedRootPath,
            relationshipIdentity(relationshipInput),
            async (previous) => readRelationshipState(
                relationshipInput,
                previous?.status === 'ok' ? previous.shardsByReuseKey : undefined,
            ),
            (state) => state.status === 'ok',
            (state) => {
                let releaseShards: (() => void) | undefined;
                let timer: ReturnType<typeof setTimeout> | undefined;
                if (state.status === 'ok' && this.shardReuseRetentionMs !== 0 && state.shardsByReuseKey?.size) {
                    releaseShards = () => { state.shardsByReuseKey = undefined; };
                    timer = setTimeout(releaseShards, this.shardReuseRetentionMs);
                    timer.unref?.();
                }
                return () => {
                    if (timer) clearTimeout(timer);
                    releaseShards?.();
                };
            },
        );
    }

    private async readAnalysisEvidence(
        input: NavigationStoreInput,
        state: Pick<NavigationStoreRelationshipsOk, 'rootPath' | 'manifestHash' | 'manifest'>,
        files: readonly string[],
    ): Promise<NavigationAnalysisEvidenceState> {
        if (files.length === 0) {
            return { status: 'ok', rootPath: state.rootPath, manifestHash: state.manifestHash, analysisByFile: new Map() };
        }
        const result = await readRelationshipAnalysisEvidence({
            normalizedRootPath: input.normalizedRootPath,
            publicationId: input.publicationId,
            navigationRoot: input.navigationRoot,
            manifest: state.manifest,
            files,
        });
        if (result.status !== 'ok') {
            return buildFailure(
                result.rootPath,
                result.reason,
                result.status === 'corrupt' ? 'incompatible' : result.status,
            );
        }
        return {
            status: 'ok',
            rootPath: state.rootPath,
            manifestHash: state.manifestHash,
            analysisByFile: result.analysisByFile,
        };
    }
}

function registryIdentity(input: NavigationStoreInput): string {
    return `${input.publicationId}\0${input.navigationRoot}`;
}

function relationshipIdentity(
    input: NavigationStoreInput & { expectedSymbolRegistryManifestHash: string },
): string {
    return `${input.publicationId}\0${input.navigationRoot}\0${input.expectedSymbolRegistryManifestHash}`;
}

function relationshipVerificationIdentity(
    input: NavigationStoreInput & {
        expectedSymbolRegistryManifestHash: string;
        expectedRelationshipManifestHash: string;
    },
): string {
    return `${input.publicationId}\0${input.navigationRoot}\0${input.expectedSymbolRegistryManifestHash}\0${input.expectedRelationshipManifestHash}`;
}
