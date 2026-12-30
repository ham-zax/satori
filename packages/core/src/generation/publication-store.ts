import { needsAdmissionUpgrade } from '../policy/index-policy-runtime-service';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { resolveSatoriStateRoot } from '../config/runtime-state-root';
import { GIT_COMMIT_PATTERN, observeBranchTips, type GitCheckout } from './git-checkout';
import {
    MAX_RETAINED_PUBLICATIONS,
    describeReusablePublication,
    measureDirectoryBytes,
    publicationIdentity,
    selectRetainedPublications,
    type RetentionCandidate,
} from './storage-maintenance';
import type { PublicationSource } from './publication-reuse';
import type {
    Publication,
    PublicationId,
    PublicationLease,
    PublicationRef,
} from './contracts';
import type {
    MutationLeaseCoordinator,
    RootMutationLease,
} from './root-mutation-coordinator';
import {
    RootMutationRuntime,
    getRootMutationCoordinator,
} from './root-mutation-runtime';
import {
    parsePublicationSourceCheckpoint,
    type PublicationSourceCheckpoint,
} from '../sync/snapshot-codec';
import {
    parsePublicationPackageOwnership,
    type PublicationPackageOwnership,
} from '../packages/ownership';
import { IndexFormatIncompatibleError } from './errors';
import {
    INDEX_CANDIDATE_RECEIPT_VERSION,
    parseIndexCandidateReceipt,
    type IndexCandidateReceipt,
} from './index-candidate-receipt';

interface CurrentPublicationPointer {
    version: 1;
    publicationId: PublicationId;
}

const startupCleanupStateRoots = new Set<string>();
const LAST_USED_TOUCH_INTERVAL_MS = 10 * 60 * 1000;

export interface PublicationStoreOptions {
    stateRoot?: string;
    mutationCoordinator: MutationLeaseCoordinator;
    /** Enable only when one runtime owns all publication read leases for this state root. */
    singleRuntimeReaderCoordination?: boolean;
}

declare const sharedPublicationRuntimeBrand: unique symbol;

export type SharedPublicationRuntime = Readonly<{
    [sharedPublicationRuntimeBrand]: true;
}>;

const sharedPublicationStores = new WeakMap<object, PublicationStore>();

/**
 * Explicit supported-owner boundary for destructive Publication GC.
 * Every supported Context reading one state root must share this handle.
 * Direct Context construction remains conservative and never infers safety
 * from its own zero lease count.
 */
export function createSharedPublicationRuntime(
    rootMutationRuntime: RootMutationRuntime,
    options: { stateRoot?: string } = {},
): SharedPublicationRuntime {
    const runtime = Object.freeze({}) as SharedPublicationRuntime;
    sharedPublicationStores.set(runtime, new PublicationStore({
        ...options,
        mutationCoordinator: getRootMutationCoordinator(rootMutationRuntime),
        singleRuntimeReaderCoordination: true,
    }));
    return runtime;
}

export function getSharedPublicationStore(
    runtime: SharedPublicationRuntime,
    rootMutationRuntime: RootMutationRuntime,
): PublicationStore {
    const store = sharedPublicationStores.get(runtime);
    if (!store) {
        throw new Error('Shared Publication runtime was not created by Core.');
    }
    if (!store.usesRootMutationRuntime(rootMutationRuntime)) {
        throw new Error('Shared Publication runtime must share the Context RootMutationRuntime.');
    }
    return store;
}

export interface StorageMaintenanceReaderGuard {
    withGenerationLeaseGuard(canonicalRoot: string, publicationId: string, fn: () => boolean): boolean;
    withRootLeaseGuard(canonicalRoot: string | null, fn: () => boolean): boolean;
}

export function createStorageMaintenanceReaderGuard(
    runtime: SharedPublicationRuntime,
    rootMutationRuntime: RootMutationRuntime,
): StorageMaintenanceReaderGuard {
    const store = getSharedPublicationStore(runtime, rootMutationRuntime);
    return {
        withGenerationLeaseGuard(canonicalRoot: string, publicationId: string, fn: () => boolean): boolean {
            return store.withGenerationMaintenanceReservation(canonicalRoot, publicationId, fn);
        },
        withRootLeaseGuard(canonicalRoot: string | null, fn: () => boolean): boolean {
            return store.withRootMaintenanceReservation(canonicalRoot, fn);
        },
    };
}

function resolveStateRoot(stateRoot?: string): string {
    return resolveSatoriStateRoot({
        configured: stateRoot ?? process.env.SATORI_STATE_ROOT,
        homeDir: os.homedir(),
    });
}

function publicationRootKey(canonicalRoot: string): string {
    return crypto.createHash('sha256').update(canonicalRoot).digest('hex');
}

export function resolvePublicationGenerationRoot(
    canonicalRoot: string,
    id: PublicationId,
    stateRoot?: string,
): string {
    assertPublicationId(id);
    return path.join(
        resolveStateRoot(stateRoot),
        'publications',
        publicationRootKey(canonicalRoot),
        'generations',
        id,
    );
}

export function resolvePublicationNavigationRoot(
    canonicalRoot: string,
    id: PublicationId,
    stateRoot?: string,
): string {
    return path.join(resolvePublicationGenerationRoot(canonicalRoot, id, stateRoot), 'navigation');
}

export type PublicationPathProbe =
    | { kind: 'current'; canonicalRoot: string; publicationId: PublicationId }
    | { kind: 'incompatible'; canonicalRoot: string; publicationId: PublicationId }
    | { kind: 'missing' };

/**
 * Read-only lookup of the nearest root at or above `requestedPath` with a current
 * Publication pointer within the same checkout. Unlike PublicationStore it never prunes, leases, or writes,
 * so short-lived processes such as session hooks can call it. Advisory only: the
 * serving runtime still decides readiness through getCurrentState.
 */
export function probeCurrentPublicationForPath(
    requestedPath: string,
    options: { stateRoot?: string } = {},
): PublicationPathProbe {
    const publicationsRoot = path.join(resolveStateRoot(options.stateRoot), 'publications');
    let candidate = canonicalizeRoot(requestedPath);
    for (;;) {
        const publicationRoot = path.join(publicationsRoot, publicationRootKey(candidate));
        const pointerPath = path.join(publicationRoot, 'current.json');
        let pointer: CurrentPublicationPointer | null = null;
        try {
            pointer = parseCurrentPointer(JSON.parse(fs.readFileSync(pointerPath, 'utf8')), pointerPath);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
        if (pointer) {
            const descriptorPath = path.join(publicationRoot, 'generations', pointer.publicationId, 'publication.json');
            try {
                const publication = parsePublication(JSON.parse(fs.readFileSync(descriptorPath, 'utf8')), descriptorPath);
                if (publication.canonicalRoot === candidate) {
                    return {
                        kind: needsAdmissionUpgrade(publication.policy) ? 'incompatible' : 'current',
                        canonicalRoot: candidate, publicationId: pointer.publicationId,
                    };
                }
            } catch (error) {
                if (error instanceof IndexFormatIncompatibleError) {
                    return { kind: 'incompatible', canonicalRoot: candidate, publicationId: pointer.publicationId };
                }
                throw error;
            }
        }
        if (fs.existsSync(path.join(candidate, '.git'))) return { kind: 'missing' };
        const parent = path.dirname(candidate);
        if (parent === candidate) return { kind: 'missing' };
        candidate = parent;
    }
}

type PublicationActivationDurability = 'visible_unconfirmed' | 'durable';

export class PublicationActivationError extends Error {
    constructor(
        readonly ref: PublicationRef,
        readonly activationCause: unknown,
        readonly durability: PublicationActivationDurability,
    ) {
        const causeMessage = activationCause instanceof Error
            ? activationCause.message
            : String(activationCause);
        super(
            durability === 'durable'
                ? `Publication '${ref.id}' became crash-durable before activation acknowledgement failed: ${causeMessage}`
                : `Publication '${ref.id}' current pointer was renamed but parent-directory fsync did not complete; activation durability is unconfirmed: ${causeMessage}`,
        );
        this.name = 'PublicationActivationError';
    }
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function canonicalizeRoot(root: string): string {
    const absolute = path.resolve(root);
    try {
        return fs.realpathSync.native(absolute);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return absolute;
        throw error;
    }
}

function assertPublicationId(id: string): asserts id is PublicationId {
    if (
        id.length === 0
        || id === '.'
        || id === '..'
        || id.includes('/')
        || id.includes('\\')
        || id.includes('\0')
    ) {
        throw new Error(`Invalid publication id '${id}'.`);
    }
}

function parseStringArray(value: unknown, field: string): readonly string[] {
    if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
        throw new Error(`Invalid Publication ${field}.`);
    }
    return Object.freeze([...value]);
}

function parsePublication(value: unknown, sourcePath: string): Publication {
    if (!isRecord(value)) {
        throw new Error(`Unsupported Publication format at '${sourcePath}'.`);
    }
    if (value.version !== 2) {
        throw new IndexFormatIncompatibleError(`Unsupported Publication version at '${sourcePath}'`);
    }
    if (
        typeof value.id !== 'string'
        || typeof value.canonicalRoot !== 'string'
        || typeof value.createdAt !== 'string'
        || (value.status !== 'complete' && value.status !== 'partial')
        || !isRecord(value.policy)
        || !['default', 'minimal', 'all-text'].includes(String(value.policy.profile))
        || typeof value.policy.controlSignature !== 'string'
        || !isRecord(value.format)
        || typeof value.format.indexFormatVersion !== 'string'
        || typeof value.format.embeddingIdentity !== 'string'
        || typeof value.format.relationshipVersion !== 'string'
        || !isRecord(value.vector)
        || typeof value.vector.collectionName !== 'string'
        || typeof value.vector.indexedFiles !== 'number'
        || !Number.isSafeInteger(value.vector.indexedFiles)
        || value.vector.indexedFiles < 0
        || typeof value.vector.totalChunks !== 'number'
        || !Number.isSafeInteger(value.vector.totalChunks)
        || value.vector.totalChunks < 0
        || typeof value.packageOwnership !== 'boolean'
        || (value.status === 'complete' && (
            !isRecord(value.navigation)
            || value.navigation.relativeRoot !== 'navigation'
            || (value.navigation.relationshipManifestHash !== undefined
                && (typeof value.navigation.relationshipManifestHash !== 'string'
                    || !/^[0-9a-f]{64}$/.test(value.navigation.relationshipManifestHash)))
        ))
        || (value.status === 'partial' && value.navigation !== null)
    ) {
        throw new Error(`Invalid Publication descriptor at '${sourcePath}'.`);
    }
    assertPublicationId(value.id);
    const git = value.git;
    if (git != null && (!isRecord(git) || typeof git.dirty !== 'boolean'
        || (git.commit !== null && (typeof git.commit !== 'string' || !GIT_COMMIT_PATTERN.test(git.commit))))) {
        throw new Error(`Invalid Publication Git checkout at '${sourcePath}'.`);
    }
    const publication: Publication = {
        version: 2,
        id: value.id,
        canonicalRoot: value.canonicalRoot,
        createdAt: value.createdAt,
        ...(git !== undefined ? { git: git === null ? null : Object.freeze({
            commit: git.commit as string | null, dirty: git.dirty as boolean,
        }) } : {}),
        status: value.status,
        policy: Object.freeze({
            profile: value.policy.profile as Publication['policy']['profile'],
            customExtensions: parseStringArray(value.policy.customExtensions, 'policy.customExtensions'),
            customIgnorePatterns: parseStringArray(value.policy.customIgnorePatterns, 'policy.customIgnorePatterns'),
            fileBasedIgnorePatterns: parseStringArray(value.policy.fileBasedIgnorePatterns, 'policy.fileBasedIgnorePatterns'),
            supportedExtensions: parseStringArray(value.policy.supportedExtensions, 'policy.supportedExtensions'),
            effectiveIgnorePatterns: parseStringArray(value.policy.effectiveIgnorePatterns, 'policy.effectiveIgnorePatterns'),
            policyHash: typeof value.policy.policyHash === 'string'
                ? value.policy.policyHash
                : (() => { throw new Error(`Invalid Publication policy.policyHash at '${sourcePath}'.`); })(),
            controlSignature: value.policy.controlSignature,
        }),
        format: Object.freeze({
            indexFormatVersion: value.format.indexFormatVersion,
            embeddingIdentity: value.format.embeddingIdentity,
            relationshipVersion: value.format.relationshipVersion,
        }),
        vector: Object.freeze({
            collectionName: value.vector.collectionName,
            indexedFiles: Number(value.vector.indexedFiles),
            totalChunks: Number(value.vector.totalChunks),
        }),
        packageOwnership: value.packageOwnership,
        navigation: value.navigation === null
            ? null
            : Object.freeze({
                relativeRoot: 'navigation' as const,
                ...(isRecord(value.navigation) && typeof value.navigation.relationshipManifestHash === 'string'
                    ? { relationshipManifestHash: value.navigation.relationshipManifestHash }
                    : {}),
            }),
    };
    return Object.freeze(publication);
}

interface PendingCollectionDelete {
    version: 1;
    canonicalRoot: string;
    publicationId: PublicationId;
    collectionName: string;
}

function parsePendingCollectionDelete(value: unknown, sourcePath: string): PendingCollectionDelete {
    if (
        !isRecord(value)
        || value.version !== 1
        || typeof value.canonicalRoot !== 'string'
        || typeof value.publicationId !== 'string'
        || typeof value.collectionName !== 'string'
        || value.collectionName.length === 0
    ) {
        throw new Error(`Pending collection delete at '${sourcePath}' is invalid.`);
    }
    assertPublicationId(value.publicationId);
    return {
        version: 1,
        canonicalRoot: value.canonicalRoot,
        publicationId: value.publicationId,
        collectionName: value.collectionName,
    };
}

function parseCurrentPointer(value: unknown, sourcePath: string): CurrentPublicationPointer {
    if (
        !isRecord(value)
        || value.version !== 1
        || typeof value.publicationId !== 'string'
    ) {
        throw new Error(`Invalid current Publication pointer at '${sourcePath}'.`);
    }
    assertPublicationId(value.publicationId);
    return { version: 1, publicationId: value.publicationId };
}

/**
 * Selection state of a root's current Publication. An incompatible descriptor is a known
 * "requires reindex" state: only its version is inspected, never migrated or trusted.
 */
export type CurrentPublicationState =
    | { kind: 'current'; ref: PublicationRef }
    | { kind: 'incompatible'; publicationId: PublicationId }
    | { kind: 'missing' };

// Enough for the source and ownership files of a few resident roots.
const IMMUTABLE_FILE_CACHE_ENTRIES = 8;

function deepFreeze<T>(value: T): T {
    if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
        Object.freeze(value);
        for (const child of Object.values(value)) deepFreeze(child);
    }
    return value;
}

export class PublicationStore {
    private readonly stateRoot: string;
    private readonly publicationsRoot: string;
    private readonly mutationCoordinator: MutationLeaseCoordinator;
    private readonly singleRuntimeReaderCoordination: boolean;
    private readonly readLeasesByRoot = new Map<string, Map<PublicationId, number>>();
    private readonly retiringPublicationIdsByRoot = new Map<string, Set<PublicationId>>();
    private readonly retiringRoots = new Set<string>();
    private readonly immutableFileCache = new Map<string, { signature: string; value: unknown }>();
    private readonly lastUsedTouchMs = new Map<string, number>();

    constructor(options: PublicationStoreOptions) {
        this.stateRoot = resolveStateRoot(options.stateRoot);
        this.publicationsRoot = path.join(this.stateRoot, 'publications');
        this.mutationCoordinator = options.mutationCoordinator;
        this.singleRuntimeReaderCoordination = options.singleRuntimeReaderCoordination === true;
        // Cold-start cleanup runs once per state root before this process can issue Publication leases.
        // Runtime GC remains separately gated by singleRuntimeReaderCoordination in isGcEligible().
        if (!startupCleanupStateRoots.has(this.stateRoot)) {
            this.pruneStartupOrphans();
            startupCleanupStateRoots.add(this.stateRoot);
        }
    }

    usesRootMutationRuntime(runtime: RootMutationRuntime): boolean {
        return this.mutationCoordinator === getRootMutationCoordinator(runtime);
    }

    withGenerationMaintenanceReservation(
        root: string,
        id: PublicationId,
        fn: () => boolean,
    ): boolean {
        if (!this.singleRuntimeReaderCoordination) return false;
        const canonicalRoot = canonicalizeRoot(root);
        try {
            assertPublicationId(id);
            if (this.readCurrentPointer(canonicalRoot)?.publicationId === id) {
                return false;
            }
        } catch {
            return false;
        }
        if (!this.reserveForGc(canonicalRoot, id)) return false;
        try {
            if ((this.readLeasesByRoot.get(canonicalRoot)?.get(id) ?? 0) > 0) {
                return false;
            }
            return fn();
        } finally {
            this.releaseGcReservation(canonicalRoot, id);
        }
    }

    withRootMaintenanceReservation(
        root: string | null,
        fn: () => boolean,
    ): boolean {
        if (!this.singleRuntimeReaderCoordination) return false;
        if (root === null) {
            return fn();
        }
        const canonicalRoot = canonicalizeRoot(root);
        if ((this.readLeasesByRoot.get(canonicalRoot)?.size ?? 0) > 0) {
            return false;
        }
        if (this.retiringRoots.has(canonicalRoot)) {
            return false;
        }
        this.retiringRoots.add(canonicalRoot);
        try {
            if ((this.readLeasesByRoot.get(canonicalRoot)?.size ?? 0) > 0) {
                return false;
            }
            return fn();
        } finally {
            this.retiringRoots.delete(canonicalRoot);
        }
    }

    reserveIndexCandidate(
        root: string,
        collectionName: string,
        lease: RootMutationLease,
    ): IndexCandidateReceipt {
        const canonicalRoot = canonicalizeRoot(root);
        if (!this.mutationCoordinator.isLeaseForRoot(lease, canonicalRoot)) {
            throw new Error(`Mutation lease does not own index candidate root '${canonicalRoot}'.`);
        }
        this.mutationCoordinator.assertCurrent(lease);
        if (lease.action !== 'create' && lease.action !== 'reindex' && lease.action !== 'sync') {
            throw new Error(`Index candidate receipts require a create/reindex/sync lease, saw '${lease.action}'.`);
        }
        if (!collectionName) {
            throw new Error('Index candidate collection name must be non-empty.');
        }
        assertPublicationId(lease.operationId);

        const receiptPath = this.candidateReceiptPath(canonicalRoot, lease.operationId);
        const now = new Date().toISOString();
        const receipt: IndexCandidateReceipt = Object.freeze({
            version: INDEX_CANDIDATE_RECEIPT_VERSION,
            canonicalRoot,
            operationId: lease.operationId,
            action: lease.action,
            generation: lease.generation,
            collectionName,
            ownerId: lease.ownerId,
            pid: lease.pid,
            ...(lease.processStartTime ? { processStartTime: lease.processStartTime } : {}),
            createdAt: lease.acquiredAt,
            updatedAt: now,
            phase: 'reserved',
        });

        if (fs.existsSync(receiptPath)) {
            const existing = this.readCandidateReceipt(receiptPath);
            if (
                existing.canonicalRoot !== receipt.canonicalRoot
                || existing.operationId !== receipt.operationId
                || existing.action !== receipt.action
                || existing.generation !== receipt.generation
                || existing.collectionName !== receipt.collectionName
                || existing.ownerId !== receipt.ownerId
                || existing.pid !== receipt.pid
                || existing.processStartTime !== receipt.processStartTime
            ) {
                throw new Error(`Index candidate receipt '${receiptPath}' already belongs to different authority.`);
            }
            return existing;
        }

        fs.mkdirSync(path.dirname(receiptPath), { recursive: true });
        // Stage outside candidates: a crash before linking must not leave an
        // entry that candidate enumeration could mistake for a receipt.
        const temporaryPath = path.join(
            this.publicationRoot(canonicalRoot),
            `${lease.operationId}.${process.pid}.${crypto.randomUUID()}.tmp`,
        );
        try {
            this.writeDurableFile(temporaryPath, `${JSON.stringify(receipt, null, 2)}\n`);
            // Linking publishes the complete durable inode without replacing an
            // existing receipt, preserving the exclusive-create contract.
            fs.linkSync(temporaryPath, receiptPath);
        } finally {
            fs.rmSync(temporaryPath, { force: true });
        }
        this.fsyncDirectory(path.dirname(receiptPath));
        this.fsyncDirectory(this.publicationRoot(canonicalRoot));
        this.fsyncDirectory(this.publicationsRoot);
        this.fsyncDirectory(this.stateRoot);
        return receipt;
    }

    markIndexCandidateCollectionCreated(
        root: string,
        operationId: string,
        lease: RootMutationLease,
    ): IndexCandidateReceipt {
        const canonicalRoot = canonicalizeRoot(root);
        const current = this.requireCandidateReceiptForLease(canonicalRoot, operationId, lease);
        if (current.phase === 'collection_created') return current;
        const updated = Object.freeze({
            ...current,
            phase: 'collection_created' as const,
            updatedAt: new Date().toISOString(),
        });
        // Stage outside candidates, as reserveIndexCandidate does: a crash
        // before the rename must not leave an entry enumeration rejects.
        this.replaceDurableFile(
            this.candidateReceiptPath(canonicalRoot, operationId),
            `${JSON.stringify(updated, null, 2)}\n`,
            this.publicationRoot(canonicalRoot),
        );
        return updated;
    }

    clearIndexCandidate(
        root: string,
        operationId: string,
        lease: RootMutationLease,
    ): void {
        const canonicalRoot = canonicalizeRoot(root);
        this.requireCandidateReceiptForLease(canonicalRoot, operationId, lease);
        this.removeCandidateReceipt(canonicalRoot, operationId);
    }

    clearIndexCandidateForCollection(
        root: string,
        collectionName: string,
        lease: RootMutationLease,
    ): boolean {
        const canonicalRoot = canonicalizeRoot(root);
        if (!this.mutationCoordinator.isLeaseForRoot(lease, canonicalRoot)) {
            throw new Error(`Mutation lease does not own index candidate root '${canonicalRoot}'.`);
        }
        this.mutationCoordinator.assertCurrent(lease);
        const receipts = this.listCandidateReceiptsForRoot(canonicalRoot);
        const matches = receipts.filter((receipt) => receipt.collectionName === collectionName);
        if (matches.length === 0) return false;
        if (matches.length !== 1) {
            throw new Error(`Collection '${collectionName}' has ambiguous index candidate ownership for '${canonicalRoot}'.`);
        }
        this.removeCandidateReceipt(canonicalRoot, matches[0].operationId);
        return true;
    }

    isCollectionReferencedByAnyPublication(root: string, collectionName: string): boolean {
        const canonicalRoot = canonicalizeRoot(root);
        return this.listGenerationPublications(canonicalRoot)
            .some((ref) => ref.publication.vector.collectionName === collectionName);
    }

    listIndexCandidateReceipts(): IndexCandidateReceipt[] {
        let rootEntries: fs.Dirent[];
        try {
            rootEntries = fs.readdirSync(this.publicationsRoot, { withFileTypes: true });
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
            throw error;
        }

        const receipts: IndexCandidateReceipt[] = [];
        for (const rootEntry of rootEntries) {
            const publicationRoot = path.join(this.publicationsRoot, rootEntry.name);
            if (!rootEntry.isDirectory() || rootEntry.isSymbolicLink()) {
                throw new Error(`Publication state contains unsupported root entry '${publicationRoot}'.`);
            }
            for (const receipt of this.listCandidateReceiptsInPublicationRoot(publicationRoot)) {
                if (publicationRootKey(receipt.canonicalRoot) !== rootEntry.name) {
                    throw new Error(`Index candidate receipt for '${receipt.canonicalRoot}' is stored under the wrong Publication root.`);
                }
                receipts.push(receipt);
            }
        }
        return receipts.sort((left, right) => (
            left.canonicalRoot.localeCompare(right.canonicalRoot)
            || left.operationId.localeCompare(right.operationId)
        ));
    }

    /** The single reader that decides whether a root's current Publication is usable. */
    getCurrentState(root: string): CurrentPublicationState {
        const canonicalRoot = canonicalizeRoot(root);
        const pointer = this.readCurrentPointer(canonicalRoot);
        if (!pointer) return { kind: 'missing' };
        let current: PublicationRef | null;
        try {
            current = this.getByIdCanonical(canonicalRoot, pointer.publicationId);
        } catch (error) {
            if (error instanceof IndexFormatIncompatibleError) {
                return { kind: 'incompatible', publicationId: pointer.publicationId };
            }
            throw error;
        }
        if (!current) {
            throw new Error(
                `Current Publication '${pointer.publicationId}' for '${canonicalRoot}' is missing its descriptor.`,
            );
        }
        return { kind: 'current', ref: current };
    }

    /** The usable current Publication; null when missing or incompatible (see getCurrentState). */
    getCurrent(root: string): PublicationRef | null {
        const state = this.getCurrentState(root);
        return state.kind === 'current' ? state.ref : null;
    }

    listCurrent(): PublicationRef[] {
        let rootEntries: fs.Dirent[];
        try {
            rootEntries = fs.readdirSync(this.publicationsRoot, { withFileTypes: true });
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
            throw error;
        }

        const current: PublicationRef[] = [];
        for (const rootEntry of rootEntries) {
            const publicationRoot = path.join(this.publicationsRoot, rootEntry.name);
            if (!rootEntry.isDirectory() || rootEntry.isSymbolicLink()) {
                throw new Error(`Publication state contains unsupported root entry '${publicationRoot}'.`);
            }
            const pointerPath = path.join(publicationRoot, 'current.json');
            let rawPointer: string;
            try {
                rawPointer = fs.readFileSync(pointerPath, 'utf8');
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
                throw error;
            }
            let pointer: CurrentPublicationPointer;
            try {
                pointer = parseCurrentPointer(JSON.parse(rawPointer), pointerPath);
            } catch (error) {
                // A corrupt pointer fails only its own root: getCurrentState still
                // throws for that root, and the other roots stay listable.
                console.warn(`Skipping Publication state with a corrupt current pointer at '${pointerPath}': ${String(error)}`);
                continue;
            }
            const descriptorPath = path.join(
                publicationRoot,
                'generations',
                pointer.publicationId,
                'publication.json',
            );
            let publication: Publication;
            try {
                publication = this.readPublication(descriptorPath);
            } catch (error) {
                // Incompatible roots are reported by getCurrentState, not enumerated as usable.
                if (error instanceof IndexFormatIncompatibleError) continue;
                throw error;
            }
            const canonicalRoot = canonicalizeRoot(publication.canonicalRoot);
            if (
                publicationRootKey(publication.canonicalRoot) !== rootEntry.name
                || publication.id !== pointer.publicationId
            ) {
                throw new Error(`Current Publication state at '${publicationRoot}' has inconsistent root/id ownership.`);
            }
            if (canonicalRoot !== publication.canonicalRoot) {
                console.warn(`Skipping stale Publication state at '${publicationRoot}': stored root '${publication.canonicalRoot}' now resolves to '${canonicalRoot}'.`);
                continue;
            }
            current.push({ id: publication.id, publication });
        }
        return current.sort((left, right) => (
            left.publication.canonicalRoot.localeCompare(right.publication.canonicalRoot)
        ));
    }

    getById(root: string, id: PublicationId): PublicationRef | null {
        return this.getByIdCanonical(canonicalizeRoot(root), id);
    }

    acquireCurrentRead(root: string): PublicationLease | null {
        const canonicalRoot = canonicalizeRoot(root);
        // Pointer resolution and the ID-keyed pin are deliberately one synchronous
        // operation. Retirement reservation is synchronous in this owner too, so a
        // candidate cannot become reclaimable between selection and pinning.
        const state = this.getCurrentState(canonicalRoot);
        return state.kind === 'current' ? this.acquireRef(canonicalRoot, state.ref) : null;
    }

    acquireRead(
        root: string,
        id: PublicationId,
        options?: { readonly touchLastUsed?: boolean },
    ): PublicationLease | null {
        const canonicalRoot = canonicalizeRoot(root);
        const publication = this.getByIdCanonical(canonicalRoot, id);
        return publication ? this.acquireRef(canonicalRoot, publication, options?.touchLastUsed ?? true) : null;
    }

    getSourceCheckpoint(root: string, id: PublicationId): PublicationSourceCheckpoint | null {
        const canonicalRoot = canonicalizeRoot(root);
        assertPublicationId(id);
        return this.readImmutableFile(
            this.sourceCheckpointPath(canonicalRoot, id),
            (content) => parsePublicationSourceCheckpoint(content, canonicalRoot),
        );
    }

    getPackageOwnership(root: string, id: PublicationId): PublicationPackageOwnership | null {
        const canonicalRoot = canonicalizeRoot(root);
        assertPublicationId(id);
        return this.readImmutableFile(
            this.packageOwnershipPath(canonicalRoot, id),
            (content) => parsePublicationPackageOwnership(content, canonicalRoot),
        );
    }

    /**
     * Reads a write-once Publication file (staged with 'wx', removed only by GC).
     * Search admission reads these several times per request, so the parsed value
     * is reused while the file's identity and timestamps are unchanged. The value
     * is frozen because every caller shares it.
     */
    private readImmutableFile<T>(filePath: string, parse: (content: string) => T): T | null {
        let content: string;
        let signature: string;
        try {
            const stat = fs.statSync(filePath, { bigint: true });
            signature = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
            const cached = this.immutableFileCache.get(filePath);
            if (cached?.signature === signature) {
                this.immutableFileCache.delete(filePath);
                this.immutableFileCache.set(filePath, cached);
                return cached.value as T;
            }
            content = fs.readFileSync(filePath, 'utf8');
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
            throw error;
        }
        const value = deepFreeze(parse(content));
        this.immutableFileCache.delete(filePath);
        this.immutableFileCache.set(filePath, { signature, value });
        for (const key of this.immutableFileCache.keys()) {
            if (this.immutableFileCache.size <= IMMUTABLE_FILE_CACHE_ENTRIES) break;
            this.immutableFileCache.delete(key);
        }
        return value;
    }

    getCurrentSourceCheckpoint(root: string): {
        ref: PublicationRef;
        checkpoint: PublicationSourceCheckpoint;
        observationToken: PublicationId;
    } | null {
        const ref = this.getCurrent(root);
        if (!ref) return null;
        const checkpoint = this.getSourceCheckpoint(ref.publication.canonicalRoot, ref.id);
        if (!checkpoint) {
            throw new Error(`Current Publication '${ref.id}' is missing source.json.`);
        }
        return { ref, checkpoint, observationToken: ref.id };
    }

    getNavigation(root: string, id: PublicationId): {
        ref: PublicationRef;
        rootPath: string;
    } | null {
        const canonicalRoot = canonicalizeRoot(root);
        const ref = this.getByIdCanonical(canonicalRoot, id);
        if (!ref || ref.publication.navigation === null) return null;
        return {
            ref,
            rootPath: resolvePublicationNavigationRoot(canonicalRoot, id, this.stateRoot),
        };
    }

    getCurrentNavigation(root: string): {
        ref: PublicationRef;
        rootPath: string;
    } | null {
        const ref = this.getCurrent(root);
        return ref ? this.getNavigation(ref.publication.canonicalRoot, ref.id) : null;
    }

    prepareNavigationRoot(
        root: string,
        id: PublicationId,
        lease: RootMutationLease,
    ): string {
        const canonicalRoot = canonicalizeRoot(root);
        if (!this.mutationCoordinator.isLeaseForRoot(lease, canonicalRoot)) {
            throw new Error(`Mutation lease does not own Publication navigation root '${canonicalRoot}'.`);
        }
        this.mutationCoordinator.assertCurrent(lease);
        assertPublicationId(id);
        const generationRoot = this.generationRoot(canonicalRoot, id);
        fs.mkdirSync(generationRoot, { recursive: true });
        const navigationRoot = resolvePublicationNavigationRoot(canonicalRoot, id, this.stateRoot);
        if (fs.existsSync(navigationRoot)) {
            throw new Error(`Publication '${id}' navigation is immutable and already exists.`);
        }
        return navigationRoot;
    }

    stageSourceCheckpoint(
        root: string,
        id: PublicationId,
        checkpoint: PublicationSourceCheckpoint,
        lease: RootMutationLease,
    ): void {
        const canonicalRoot = canonicalizeRoot(root);
        if (!this.mutationCoordinator.isLeaseForRoot(lease, canonicalRoot)) {
            throw new Error(`Mutation lease does not own Publication source root '${canonicalRoot}'.`);
        }
        this.mutationCoordinator.assertCurrent(lease);
        assertPublicationId(id);
        const validated = parsePublicationSourceCheckpoint(JSON.stringify(checkpoint), canonicalRoot);
        const sourcePath = this.sourceCheckpointPath(canonicalRoot, id);
        if (fs.existsSync(sourcePath)) {
            const existing = parsePublicationSourceCheckpoint(fs.readFileSync(sourcePath, 'utf8'), canonicalRoot);
            if (JSON.stringify(existing) !== JSON.stringify(validated)) {
                throw new Error(`Publication '${id}' source checkpoint is immutable and already has different content.`);
            }
            return;
        }
        this.publishExclusiveMetadataFile(sourcePath, `${JSON.stringify(validated, null, 2)}\n`);
    }

    stagePackageOwnership(
        root: string,
        id: PublicationId,
        ownership: PublicationPackageOwnership,
        lease: RootMutationLease,
    ): void {
        const canonicalRoot = canonicalizeRoot(root);
        if (!this.mutationCoordinator.isLeaseForRoot(lease, canonicalRoot)) {
            throw new Error(`Mutation lease does not own Publication package root '${canonicalRoot}'.`);
        }
        this.mutationCoordinator.assertCurrent(lease);
        assertPublicationId(id);
        const validated = parsePublicationPackageOwnership(JSON.stringify(ownership), canonicalRoot);
        const ownershipPath = this.packageOwnershipPath(canonicalRoot, id);
        if (fs.existsSync(ownershipPath)) {
            const existing = parsePublicationPackageOwnership(
                fs.readFileSync(ownershipPath, 'utf8'),
                canonicalRoot,
            );
            if (JSON.stringify(existing) !== JSON.stringify(validated)) {
                throw new Error(`Publication '${id}' package ownership is immutable and already has different content.`);
            }
            return;
        }
        this.publishExclusiveMetadataFile(ownershipPath, `${JSON.stringify(validated, null, 2)}\n`);
    }

    activate(publication: Publication, lease: RootMutationLease, signal?: AbortSignal): PublicationRef {
        const canonicalRoot = canonicalizeRoot(publication.canonicalRoot);
        if (canonicalRoot !== publication.canonicalRoot) {
            throw new Error(`Publication root '${publication.canonicalRoot}' is not canonical.`);
        }
        if (!this.mutationCoordinator.isLeaseForRoot(lease, canonicalRoot)) {
            throw new Error(`Mutation lease does not own Publication root '${canonicalRoot}'.`);
        }
        assertPublicationId(publication.id);
        const validated = parsePublication(publication, '<activation>');
        if (validated.canonicalRoot !== canonicalRoot) {
            throw new Error('Publication descriptor root changed during validation.');
        }

        const ref: PublicationRef = { id: validated.id, publication: validated };
        let pointerReplaced = false;
        let pointerDurabilityConfirmed = false;
        try {
            this.mutationCoordinator.publishWhileCurrent(lease, () => {
                // Cancellation leaves the lease current so the writer can discard its candidate.
                signal?.throwIfAborted();
                const publicationRoot = this.publicationRoot(canonicalRoot);
                const generationsRoot = path.join(publicationRoot, 'generations');
                const generationRoot = this.generationRoot(canonicalRoot, validated.id);
                fs.mkdirSync(generationRoot, { recursive: true });

                const descriptorPath = path.join(generationRoot, 'publication.json');
                if (fs.existsSync(descriptorPath)) {
                    const existing = this.readPublication(descriptorPath);
                    if (JSON.stringify(existing) !== JSON.stringify(validated)) {
                        throw new Error(`Publication '${validated.id}' is immutable and already has different metadata.`);
                    }
                } else {
                    this.publishExclusiveMetadataFile(descriptorPath, `${JSON.stringify(validated, null, 2)}\n`);
                }

                const navigationRoot = validated.navigation === null
                    ? undefined
                    : path.join(generationRoot, validated.navigation.relativeRoot);
                if (navigationRoot !== undefined && !fs.statSync(navigationRoot).isDirectory()) {
                    throw new Error(`Publication '${validated.id}' navigation resource is not a directory.`);
                }

                const sourceCheckpoint = this.getSourceCheckpoint(canonicalRoot, validated.id);
                if (!sourceCheckpoint) {
                    throw new Error(`Publication '${validated.id}' is missing source.json.`);
                }
                if (!validated.packageOwnership || !this.getPackageOwnership(canonicalRoot, validated.id)) {
                    throw new Error(`Publication '${validated.id}' is missing ownership.json.`);
                }

                // Make every staged local candidate resource durable before its ID can
                // become reachable from current.json.
                this.fsyncTree(generationRoot, navigationRoot);
                this.fsyncDirectory(generationsRoot);
                this.fsyncDirectory(publicationRoot);
                this.fsyncDirectory(this.publicationsRoot);
                this.fsyncDirectory(this.stateRoot);

                const pointerPath = this.currentPointerPath(canonicalRoot);
                const temporaryPointer = `${pointerPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
                try {
                    this.writeDurableFile(
                        temporaryPointer,
                        `${JSON.stringify({ version: 1, publicationId: validated.id } satisfies CurrentPublicationPointer, null, 2)}\n`,
                    );
                    fs.renameSync(temporaryPointer, pointerPath);
                    pointerReplaced = true;
                    this.fsyncDirectory(publicationRoot);
                    pointerDurabilityConfirmed = true;
                } finally {
                    fs.rmSync(temporaryPointer, { force: true });
                }
            });
        } catch (error) {
            if (pointerReplaced) {
                throw new PublicationActivationError(
                    ref,
                    error,
                    pointerDurabilityConfirmed ? 'durable' : 'visible_unconfirmed',
                );
            }
            throw error;
        }

        this.recordLastUsedBestEffort(canonicalRoot, true);
        return ref;
    }

    /**
     * Records the clean checkout whose content the current Publication already matches.
     * The caller must have verified that match under this same lease. Descriptors are
     * read uncached, so readers see either the old or the new label, never a mixture.
     */
    relabelCurrentGit(root: string, id: PublicationId, git: GitCheckout, lease: RootMutationLease): void {
        const canonicalRoot = canonicalizeRoot(root);
        if (!this.mutationCoordinator.isLeaseForRoot(lease, canonicalRoot)) {
            throw new Error(`Mutation lease does not own Publication root '${canonicalRoot}'.`);
        }
        this.mutationCoordinator.publishWhileCurrent(lease, () => {
            const current = this.getCurrent(canonicalRoot);
            if (current?.id !== id) {
                throw new Error(`Publication '${id}' is no longer current for '${canonicalRoot}'.`);
            }
            const descriptorPath = path.join(this.generationRoot(canonicalRoot, id), 'publication.json');
            const relabeled = parsePublication({ ...current.publication, git }, descriptorPath);
            this.replaceDurableFile(descriptorPath, `${JSON.stringify(relabeled, null, 2)}\n`);
        });
    }

    /** Earlier Publications a sync may start from instead of the current one. */
    listReusableSources(root: string): PublicationSource[] {
        const canonicalRoot = canonicalizeRoot(root);
        const current = this.getCurrent(canonicalRoot);
        const identity = current && publicationIdentity(current.publication);
        if (!current || !identity) return [];
        return this.listReadableSources(canonicalRoot, (ref) => (
            ref.id !== current.id
            && describeReusablePublication(ref.publication)?.identity === identity
        ), (ref, error) => {
            console.warn(`[Publication] Ignoring retained Publication '${ref.id}' with an unreadable source checkpoint: ${String(error)}`);
        });
    }

    /**
     * Current and retained Publications of sibling checkouts whose identity
     * matches `identity`. Read-only for siblings: creates no state and does
     * not touch last-used times.
     */
    listSiblingSources(
        root: string,
        siblingRoots: readonly string[],
        identity: string,
    ): PublicationSource[] {
        const canonicalRoot = canonicalizeRoot(root);
        const sources: PublicationSource[] = [];
        const seen = new Set<string>();
        for (const siblingRoot of siblingRoots) {
            let canonicalSibling: string;
            try {
                canonicalSibling = canonicalizeRoot(siblingRoot);
            } catch (error) {
                console.warn(`[Publication] Ignoring unreadable sibling root '${siblingRoot}': ${String(error)}`);
                continue;
            }
            if (canonicalSibling === canonicalRoot || seen.has(canonicalSibling)) continue;
            seen.add(canonicalSibling);
            try {
                if (!this.getCurrent(canonicalSibling)) continue;
                sources.push(...this.listReadableSources(canonicalSibling, (ref) => (
                    publicationIdentity(ref.publication) === identity
                ), (ref, error) => {
                    console.warn(`[Publication] Ignoring sibling Publication '${ref.id}' with an unreadable source checkpoint: ${String(error)}`);
                }));
            } catch (error) {
                console.warn(`[Publication] Ignoring sibling root '${canonicalSibling}' with unreadable Publication state: ${String(error)}`);
            }
        }
        return sources;
    }

    private listReadableSources(
        canonicalRoot: string,
        accept: (ref: PublicationRef) => boolean,
        warnUnreadable: (ref: PublicationRef, error: unknown) => void,
    ): PublicationSource[] {
        const sources: PublicationSource[] = [];
        for (const ref of this.listGenerationPublications(canonicalRoot)) {
            if (this.isRetiring(canonicalRoot, ref.id) || !accept(ref)) continue;
            try {
                const checkpoint = this.getSourceCheckpoint(canonicalRoot, ref.id);
                if (checkpoint) sources.push({ ref, checkpoint });
            } catch (error) {
                warnUnreadable(ref, error);
            }
        }
        return sources;
    }

    /**
     * Makes a retained Publication current again. The caller must have verified
     * under this same lease that its content matches the checkout `git` describes.
     * Its old ID stays valid because everything but the label is immutable.
     */
    reactivate(
        root: string,
        id: PublicationId,
        git: GitCheckout | null,
        lease: RootMutationLease,
        signal?: AbortSignal,
    ): PublicationRef {
        const canonicalRoot = canonicalizeRoot(root);
        if (!this.mutationCoordinator.isLeaseForRoot(lease, canonicalRoot)) {
            throw new Error(`Mutation lease does not own Publication root '${canonicalRoot}'.`);
        }
        let relabeled: Publication | undefined;
        this.mutationCoordinator.publishWhileCurrent(lease, () => {
            signal?.throwIfAborted();
            const retained = this.getByIdCanonical(canonicalRoot, id);
            if (!retained || this.isRetiring(canonicalRoot, id)) {
                throw new Error(`Publication '${id}' is not retained for '${canonicalRoot}'.`);
            }
            const descriptorPath = path.join(this.generationRoot(canonicalRoot, id), 'publication.json');
            relabeled = parsePublication({ ...retained.publication, git }, descriptorPath);
            // Replacing the descriptor also stamps the generation directory, which
            // is what retention orders by.
            this.replaceDurableFile(descriptorPath, `${JSON.stringify(relabeled, null, 2)}\n`);
        });
        return this.activate(relabeled!, lease, signal);
    }

    private async selectRetained(
        canonicalRoot: string,
        currentId: PublicationId | undefined,
        publications: readonly PublicationRef[],
        measureCollection: (collectionName: string) => number | null,
    ): Promise<ReadonlySet<PublicationId>> {
        const current = publications.find((ref) => ref.id === currentId)?.publication;
        const candidates: RetentionCandidate[] = [];
        for (const ref of publications) {
            const descriptor = ref.id === currentId ? null : describeReusablePublication(ref.publication);
            if (!descriptor) continue;
            const generationRoot = this.generationRoot(canonicalRoot, ref.id);
            candidates.push({
                ...descriptor,
                id: ref.id,
                lastCurrentMs: fs.statSync(generationRoot).mtimeMs,
                measureBytes: () => {
                    const generation = measureDirectoryBytes(generationRoot);
                    const collection = measureCollection(ref.publication.vector.collectionName);
                    return generation === null || collection === null ? null : generation + collection;
                },
            });
        }
        return selectRetainedPublications({
            current,
            candidates,
            branchTips: candidates.length > MAX_RETAINED_PUBLICATIONS ? await observeBranchTips(canonicalRoot) : undefined,
        });
    }

    clearCurrent(root: string, lease: RootMutationLease): void {
        const canonicalRoot = canonicalizeRoot(root);
        if (!this.mutationCoordinator.isLeaseForRoot(lease, canonicalRoot)) {
            throw new Error(`Mutation lease does not own Publication root '${canonicalRoot}'.`);
        }
        this.mutationCoordinator.publishWhileCurrent(lease, () => {
            const pointerPath = this.currentPointerPath(canonicalRoot);
            try {
                fs.unlinkSync(pointerPath);
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
                throw error;
            }
            this.fsyncDirectory(path.dirname(pointerPath));
        });
    }

    discardUnpublished(root: string, id: PublicationId, lease: RootMutationLease): void {
        const canonicalRoot = canonicalizeRoot(root);
        if (!this.mutationCoordinator.isLeaseForRoot(lease, canonicalRoot)) {
            throw new Error(`Mutation lease does not own Publication root '${canonicalRoot}'.`);
        }
        assertPublicationId(id);
        this.mutationCoordinator.publishWhileCurrent(lease, () => {
            if (this.readCurrentPointer(canonicalRoot)?.publicationId === id) {
                throw new Error(`Cannot discard current Publication '${id}'.`);
            }
            const generationRoot = this.generationRoot(canonicalRoot, id);
            let generationStat: fs.Stats;
            try {
                generationStat = fs.lstatSync(generationRoot);
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
                throw error;
            }
            if (!generationStat.isDirectory() || generationStat.isSymbolicLink()) {
                throw new Error(`Publication generation '${generationRoot}' is not a removable directory.`);
            }
            fs.rmSync(generationRoot, { recursive: true, force: false });
            this.fsyncDirectory(path.dirname(generationRoot));
        });
    }

    isGcEligible(root: string, id: PublicationId): boolean {
        const canonicalRoot = canonicalizeRoot(root);
        assertPublicationId(id);
        if (!this.singleRuntimeReaderCoordination) return false;
        if (this.isRetiring(canonicalRoot, id)) return false;
        const current = this.readCurrentPointer(canonicalRoot);
        if (current?.publicationId === id) return false;
        return (this.readLeasesByRoot.get(canonicalRoot)?.get(id) ?? 0) === 0;
    }

    async collectGarbage(
        root: string,
        lease: RootMutationLease,
        deleteVectorCollection: (
            collectionName: string,
            assertMutationCurrent: () => void,
        ) => Promise<void>,
        /** Omit to keep only the current and leased Publications. */
        measureCollection?: (collectionName: string) => number | null,
    ): Promise<string[]> {
        const canonicalRoot = canonicalizeRoot(root);
        if (!this.mutationCoordinator.isLeaseForRoot(lease, canonicalRoot)) {
            throw new Error(`Mutation lease does not own Publication GC root '${canonicalRoot}'.`);
        }
        this.mutationCoordinator.assertCurrent(lease);
        if (!this.singleRuntimeReaderCoordination) return [];

        const publications = this.listGenerationPublications(canonicalRoot);
        const currentId = this.readCurrentPointer(canonicalRoot)?.publicationId;
        const retainedIds = measureCollection
            ? await this.selectRetained(canonicalRoot, currentId, publications, measureCollection)
            : new Set<PublicationId>();
        const protectedCollections = new Set(
            publications
                .filter((ref) => (
                    ref.id === currentId
                    || retainedIds.has(ref.id)
                    || (this.readLeasesByRoot.get(canonicalRoot)?.get(ref.id) ?? 0) > 0
                ))
                .map((ref) => ref.publication.vector.collectionName),
        );
        const removedCollections: string[] = [];
        const assertMutationCurrent = (): void => this.mutationCoordinator.assertCurrent(lease);

        // Retry deletes that an earlier GC recorded but did not finish. A
        // record whose collection is referenced again is dropped, not deleted.
        const candidateCollections = new Set(
            this.listCandidateReceiptsForRoot(canonicalRoot).map((receipt) => receipt.collectionName),
        );
        for (const pending of this.listPendingCollectionDeletes(canonicalRoot)) {
            const referenced = candidateCollections.has(pending.collectionName)
                || publications.some((ref) => ref.publication.vector.collectionName === pending.collectionName);
            if (!referenced) {
                assertMutationCurrent();
                await deleteVectorCollection(pending.collectionName, assertMutationCurrent);
                removedCollections.push(pending.collectionName);
            }
            this.removePendingCollectionDelete(canonicalRoot, pending.publicationId);
        }

        for (const ref of publications) {
            const collectionName = ref.publication.vector.collectionName;
            if (protectedCollections.has(collectionName)) continue;
            if (publications.some((other) => (
                other.id !== ref.id
                && other.publication.vector.collectionName === collectionName
            ))) continue;
            if (!this.reserveForGc(canonicalRoot, ref.id)) continue;
            try {
                // Remove the descriptor before the collection: a failure between
                // the two steps then leaves an unowned collection, never a
                // readable descriptor whose collection is gone. The durable
                // pending-delete record, written first, lets the next GC finish
                // the collection delete.
                this.mutationCoordinator.publishWhileCurrent(lease, () => {
                    if (this.readCurrentPointer(canonicalRoot)?.publicationId === ref.id) {
                        throw new Error(`Publication '${ref.id}' became current during GC.`);
                    }
                    if ((this.readLeasesByRoot.get(canonicalRoot)?.get(ref.id) ?? 0) !== 0) {
                        throw new Error(`Publication '${ref.id}' acquired a read lease during GC.`);
                    }
                    this.writePendingCollectionDelete(canonicalRoot, ref.id, collectionName);
                    this.removeGeneration(canonicalRoot, ref.id);
                });
                assertMutationCurrent();
                await deleteVectorCollection(collectionName, assertMutationCurrent);
                removedCollections.push(collectionName);
                this.removePendingCollectionDelete(canonicalRoot, ref.id);
            } finally {
                this.releaseGcReservation(canonicalRoot, ref.id);
            }
        }

        // Reclaim retired incompatible generations once current.json no longer
        // points to them (an active incompatible current stays intact for reindex).
        for (const retired of this.listIncompatibleRetiredGenerations(canonicalRoot, currentId)) {
            if (!this.reserveForGc(canonicalRoot, retired.id)) continue;
            try {
                const collectionName = retired.collectionName;
                const collectionStillReferenced = collectionName === null
                    || protectedCollections.has(collectionName)
                    || candidateCollections.has(collectionName)
                    || publications.some((other) => other.publication.vector.collectionName === collectionName);
                this.mutationCoordinator.publishWhileCurrent(lease, () => {
                    if (this.readCurrentPointer(canonicalRoot)?.publicationId === retired.id) {
                        throw new Error(`Publication '${retired.id}' became current during GC.`);
                    }
                    if ((this.readLeasesByRoot.get(canonicalRoot)?.get(retired.id) ?? 0) !== 0) {
                        throw new Error(`Publication '${retired.id}' acquired a read lease during GC.`);
                    }
                    if (collectionName !== null && !collectionStillReferenced) {
                        this.writePendingCollectionDelete(canonicalRoot, retired.id, collectionName);
                    }
                    this.removeGeneration(canonicalRoot, retired.id);
                });
                if (collectionName !== null && !collectionStillReferenced) {
                    assertMutationCurrent();
                    await deleteVectorCollection(collectionName, assertMutationCurrent);
                    removedCollections.push(collectionName);
                    this.removePendingCollectionDelete(canonicalRoot, retired.id);
                }
            } finally {
                this.releaseGcReservation(canonicalRoot, retired.id);
            }
        }
        return removedCollections;
    }

    private pruneStartupOrphans(): void {
        let publicationRoots: fs.Dirent[];
        try {
            publicationRoots = fs.readdirSync(this.publicationsRoot, { withFileTypes: true });
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
            throw error;
        }

        for (const rootEntry of publicationRoots) {
            const publicationRoot = path.join(this.publicationsRoot, rootEntry.name);
            if (!rootEntry.isDirectory() || rootEntry.isSymbolicLink()) {
                throw new Error(`Publication state contains unsupported root entry '${publicationRoot}'.`);
            }
            const generationsRoot = path.join(publicationRoot, 'generations');
            let generationEntries: fs.Dirent[];
            try {
                generationEntries = fs.readdirSync(generationsRoot, { withFileTypes: true });
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code === 'ENOENT') generationEntries = [];
                else throw error;
            }
            const candidateReceipts = this.listCandidateReceiptsInPublicationRoot(publicationRoot);

            const pointerPath = path.join(publicationRoot, 'current.json');
            let rawPointer: string | null = null;
            try {
                rawPointer = fs.readFileSync(pointerPath, 'utf8');
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
            }
            let current: CurrentPublicationPointer | null = null;
            if (rawPointer !== null) {
                try {
                    current = parseCurrentPointer(JSON.parse(rawPointer), pointerPath);
                } catch (error) {
                    // Without a trusted pointer no generation is provably orphaned:
                    // keep this root untouched and continue with the other roots.
                    console.warn(`Skipping startup cleanup for a corrupt current pointer at '${pointerPath}': ${String(error)}`);
                    continue;
                }
            }

            const canonicalRoot = this.resolveStartupCanonicalRoot(
                publicationRoot,
                generationEntries,
                current,
                candidateReceipts,
            );
            if (!canonicalRoot || this.mutationCoordinator.getActiveLease(canonicalRoot)) continue;

            for (const entry of generationEntries) {
                const generationRoot = path.join(generationsRoot, entry.name);
                if (!entry.isDirectory() || entry.isSymbolicLink()) {
                    throw new Error(`Publication state contains unsupported generation entry '${generationRoot}'.`);
                }
                assertPublicationId(entry.name);
            }

            let removed = false;
            for (const entry of generationEntries) {
                if (current?.publicationId === entry.name) continue;
                const generationRoot = path.join(generationsRoot, entry.name);
                if (fs.existsSync(path.join(generationRoot, 'publication.json'))) {
                    // A descriptor-bearing generation may have been selected previously and
                    // can still be protected by reader/retention semantics outside this
                    // process. Without a durable read-lease migration, it is not provably
                    // private, so cold-start cleanup must preserve it.
                    continue;
                }
                fs.rmSync(generationRoot, { recursive: true, force: false });
                removed = true;
            }
            if (removed) this.fsyncDirectory(generationsRoot);
        }
    }

    private resolveStartupCanonicalRoot(
        publicationRoot: string,
        generationEntries: readonly fs.Dirent[],
        current: CurrentPublicationPointer | null,
        candidateReceipts: readonly IndexCandidateReceipt[],
    ): string | null {
        const acceptRoot = (candidate: string, expected?: string): string | null => {
            const canonicalRoot = canonicalizeRoot(candidate);
            if (
                publicationRootKey(candidate) !== path.basename(publicationRoot)
                || (expected !== undefined && expected !== candidate)
            ) {
                throw new Error(`Publication startup state at '${publicationRoot}' has inconsistent root ownership.`);
            }
            if (canonicalRoot !== candidate) {
                console.warn(`Skipping stale Publication startup state at '${publicationRoot}': stored root '${candidate}' now resolves to '${canonicalRoot}'.`);
                return null;
            }
            return canonicalRoot;
        };

        if (current) {
            const descriptorPath = path.join(
                publicationRoot,
                'generations',
                current.publicationId,
                'publication.json',
            );
            let publication: Publication;
            try {
                publication = this.readPublication(descriptorPath);
            } catch (error) {
                // An incompatible descriptor does not expose a root identity we may trust, so cold-start
                // cleanup skips this root entirely and leaves its state for reindex.
                if (error instanceof IndexFormatIncompatibleError) return null;
                throw error;
            }
            if (publication.id !== current.publicationId) {
                throw new Error(`Current Publication '${current.publicationId}' does not match its descriptor.`);
            }
            const currentRoot = acceptRoot(publication.canonicalRoot);
            if (currentRoot === null) return null;
            for (const receipt of candidateReceipts) {
                if (acceptRoot(receipt.canonicalRoot, currentRoot) === null) return null;
            }
            return currentRoot;
        }

        let canonicalRoot: string | undefined;
        for (const receipt of candidateReceipts) {
            const acceptedRoot = acceptRoot(receipt.canonicalRoot, canonicalRoot);
            if (acceptedRoot === null) return null;
            canonicalRoot = acceptedRoot;
        }
        for (const entry of generationEntries) {
            if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
            const generationRoot = path.join(publicationRoot, 'generations', entry.name);
            for (const [evidencePath, rootField] of [
                [path.join(generationRoot, 'publication.json'), 'canonicalRoot'],
                [path.join(generationRoot, 'source.json'), 'canonicalRoot'],
                [path.join(generationRoot, 'navigation', 'manifest.json'), 'normalizedRootPath'],
            ] as const) {
                let parsed: unknown;
                try {
                    parsed = JSON.parse(fs.readFileSync(evidencePath, 'utf8'));
                } catch (error) {
                    if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
                    throw error;
                }
                if (!isRecord(parsed) || typeof parsed[rootField] !== 'string') {
                    throw new Error(`Publication startup evidence at '${evidencePath}' has no root identity.`);
                }
                const acceptedRoot = acceptRoot(parsed[rootField] as string, canonicalRoot);
                if (acceptedRoot === null) return null;
                canonicalRoot = acceptedRoot;
                break;
            }
        }
        return canonicalRoot ?? null;
    }

    private acquireRef(canonicalRoot: string, ref: PublicationRef, touchLastUsed = true): PublicationLease | null {
        if (this.retiringRoots.has(canonicalRoot) || this.isRetiring(canonicalRoot, ref.id)) return null;
        let leasesById = this.readLeasesByRoot.get(canonicalRoot);
        if (!leasesById) {
            leasesById = new Map();
            this.readLeasesByRoot.set(canonicalRoot, leasesById);
        }
        leasesById.set(ref.id, (leasesById.get(ref.id) ?? 0) + 1);
        if (touchLastUsed) this.recordLastUsedBestEffort(canonicalRoot, false);
        let released = false;
        return {
            ...ref,
            release: () => {
                if (released) return;
                released = true;
                const current = leasesById!.get(ref.id) ?? 0;
                if (current <= 1) leasesById!.delete(ref.id);
                else leasesById!.set(ref.id, current - 1);
                if (leasesById!.size === 0) this.readLeasesByRoot.delete(canonicalRoot);
            },
        };
    }

    private listGenerationPublications(canonicalRoot: string): PublicationRef[] {
        const generationsRoot = path.join(this.publicationRoot(canonicalRoot), 'generations');
        let entries: fs.Dirent[];
        try {
            entries = fs.readdirSync(generationsRoot, { withFileTypes: true });
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
            throw error;
        }

        const publications: PublicationRef[] = [];
        for (const entry of entries) {
            if (!entry.isDirectory() || entry.isSymbolicLink()) {
                throw new Error(`Publication state contains unsupported generation entry '${path.join(generationsRoot, entry.name)}'.`);
            }
            assertPublicationId(entry.name);
            let ref: PublicationRef | null;
            try {
                ref = this.getByIdCanonical(canonicalRoot, entry.name);
            } catch (error) {
                // Incompatible generations are left on disk and excluded from retention decisions.
                if (error instanceof IndexFormatIncompatibleError) continue;
                throw error;
            }
            if (ref) publications.push(ref);
        }
        return publications.sort((left, right) => left.id.localeCompare(right.id));
    }

    private listIncompatibleRetiredGenerations(
        canonicalRoot: string,
        currentId: PublicationId | undefined,
    ): Array<{ id: PublicationId; collectionName: string | null }> {
        const generationsRoot = path.join(this.publicationRoot(canonicalRoot), 'generations');
        let entries: fs.Dirent[];
        try {
            entries = fs.readdirSync(generationsRoot, { withFileTypes: true });
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
            throw error;
        }
        const retired: Array<{ id: PublicationId; collectionName: string | null }> = [];
        for (const entry of entries) {
            if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name === currentId) continue;
            assertPublicationId(entry.name);
            try {
                this.getByIdCanonical(canonicalRoot, entry.name);
            } catch (error) {
                if (!(error instanceof IndexFormatIncompatibleError)) continue;
                let collectionName: string | null = null;
                try {
                    const descriptorPath = path.join(generationsRoot, entry.name, 'publication.json');
                    const parsed = JSON.parse(fs.readFileSync(descriptorPath, 'utf8')) as unknown;
                    if (
                        isRecord(parsed)
                        && isRecord(parsed.vector)
                        && typeof parsed.vector.collectionName === 'string'
                        && parsed.vector.collectionName.length > 0
                    ) {
                        collectionName = parsed.vector.collectionName;
                    }
                } catch {
                    // Best-effort collection extraction for incompatible descriptors.
                }
                retired.push({ id: entry.name, collectionName });
            }
        }
        return retired.sort((left, right) => left.id.localeCompare(right.id));
    }

    private recordLastUsedBestEffort(canonicalRoot: string, force: boolean): void {
        const now = Date.now();
        const previous = this.lastUsedTouchMs.get(canonicalRoot) ?? 0;
        if (!force && now - previous < LAST_USED_TOUCH_INTERVAL_MS) return;
        this.lastUsedTouchMs.set(canonicalRoot, now);
        const target = path.join(this.publicationRoot(canonicalRoot), 'last-used.json');
        const tmp = `${target}.${process.pid}.${crypto.randomUUID()}.tmp`;
        try {
            if (!fs.existsSync(this.publicationRoot(canonicalRoot))) return;
            fs.writeFileSync(
                tmp,
                `${JSON.stringify({ version: 1, canonicalRoot, lastUsedAt: new Date(now).toISOString() })}\n`,
                'utf8',
            );
            fs.renameSync(tmp, target);
        } catch {
            try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
        }
    }

    private reserveForGc(canonicalRoot: string, id: PublicationId): boolean {
        if (!this.isGcEligible(canonicalRoot, id)) return false;
        let retiring = this.retiringPublicationIdsByRoot.get(canonicalRoot);
        if (!retiring) {
            retiring = new Set();
            this.retiringPublicationIdsByRoot.set(canonicalRoot, retiring);
        }
        retiring.add(id);
        return true;
    }

    private releaseGcReservation(canonicalRoot: string, id: PublicationId): void {
        const retiring = this.retiringPublicationIdsByRoot.get(canonicalRoot);
        if (!retiring) return;
        retiring.delete(id);
        if (retiring.size === 0) this.retiringPublicationIdsByRoot.delete(canonicalRoot);
    }

    private isRetiring(canonicalRoot: string, id: PublicationId): boolean {
        return this.retiringPublicationIdsByRoot.get(canonicalRoot)?.has(id) === true;
    }

    private removeGeneration(canonicalRoot: string, id: PublicationId): void {
        const generationRoot = this.generationRoot(canonicalRoot, id);
        let generationStat: fs.Stats;
        try {
            generationStat = fs.lstatSync(generationRoot);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
            throw error;
        }
        if (!generationStat.isDirectory() || generationStat.isSymbolicLink()) {
            throw new Error(`Publication generation '${generationRoot}' is not a removable directory.`);
        }
        fs.rmSync(generationRoot, { recursive: true, force: false });
        this.fsyncDirectory(path.dirname(generationRoot));
    }

    private getByIdCanonical(canonicalRoot: string, id: PublicationId): PublicationRef | null {
        assertPublicationId(id);
        const descriptorPath = path.join(this.generationRoot(canonicalRoot, id), 'publication.json');
        let publication: Publication;
        try {
            publication = this.readPublication(descriptorPath);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
            throw error;
        }
        if (publication.id !== id || publication.canonicalRoot !== canonicalRoot) {
            throw new Error(`Publication descriptor at '${descriptorPath}' does not match its addressed root/id.`);
        }
        return { id, publication };
    }

    private candidateReceiptsRoot(canonicalRoot: string): string {
        return path.join(this.publicationRoot(canonicalRoot), 'candidates');
    }

    private candidateReceiptPath(canonicalRoot: string, operationId: string): string {
        assertPublicationId(operationId);
        return path.join(this.candidateReceiptsRoot(canonicalRoot), `${operationId}.json`);
    }

    private readCandidateReceipt(receiptPath: string): IndexCandidateReceipt {
        return parseIndexCandidateReceipt(
            JSON.parse(fs.readFileSync(receiptPath, 'utf8')),
            receiptPath,
        );
    }

    private listCandidateReceiptsForRoot(canonicalRoot: string): IndexCandidateReceipt[] {
        const publicationRoot = this.publicationRoot(canonicalRoot);
        return this.listCandidateReceiptsInPublicationRoot(publicationRoot)
            .map((receipt) => {
                if (receipt.canonicalRoot !== canonicalRoot) {
                    throw new Error(`Index candidate receipt for '${receipt.canonicalRoot}' is stored under '${canonicalRoot}'.`);
                }
                return receipt;
            });
    }

    private listCandidateReceiptsInPublicationRoot(publicationRoot: string): IndexCandidateReceipt[] {
        const candidatesRoot = path.join(publicationRoot, 'candidates');
        let entries: fs.Dirent[];
        try {
            entries = fs.readdirSync(candidatesRoot, { withFileTypes: true });
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
            throw error;
        }

        const receipts: IndexCandidateReceipt[] = [];
        for (const entry of entries) {
            const receiptPath = path.join(candidatesRoot, entry.name);
            if (!entry.isFile() || entry.isSymbolicLink() || !entry.name.endsWith('.json')) {
                throw new Error(`Publication state contains unsupported index candidate entry '${receiptPath}'.`);
            }
            const operationId = entry.name.slice(0, -'.json'.length);
            assertPublicationId(operationId);
            const receipt = this.readCandidateReceipt(receiptPath);
            if (receipt.operationId !== operationId) {
                throw new Error(`Index candidate receipt '${receiptPath}' does not match its addressed operation id.`);
            }
            receipts.push(receipt);
        }
        return receipts.sort((left, right) => left.operationId.localeCompare(right.operationId));
    }

    private requireCandidateReceiptForLease(
        canonicalRoot: string,
        operationId: string,
        lease: RootMutationLease,
    ): IndexCandidateReceipt {
        if (!this.mutationCoordinator.isLeaseForRoot(lease, canonicalRoot)) {
            throw new Error(`Mutation lease does not own index candidate root '${canonicalRoot}'.`);
        }
        this.mutationCoordinator.assertCurrent(lease);
        if (lease.operationId !== operationId) {
            throw new Error(`Mutation lease '${lease.operationId}' does not own candidate '${operationId}'.`);
        }
        const receiptPath = this.candidateReceiptPath(canonicalRoot, operationId);
        const receipt = this.readCandidateReceipt(receiptPath);
        if (
            receipt.canonicalRoot !== canonicalRoot
            || receipt.operationId !== lease.operationId
            || receipt.generation !== lease.generation
            || receipt.ownerId !== lease.ownerId
            || receipt.pid !== lease.pid
            || receipt.processStartTime !== lease.processStartTime
        ) {
            throw new Error(`Index candidate receipt '${receiptPath}' no longer matches the active mutation lease.`);
        }
        return receipt;
    }

    private removeCandidateReceipt(canonicalRoot: string, operationId: string): void {
        const receiptPath = this.candidateReceiptPath(canonicalRoot, operationId);
        try {
            fs.unlinkSync(receiptPath);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
            throw error;
        }
        const candidatesRoot = path.dirname(receiptPath);
        this.fsyncDirectory(candidatesRoot);
        try {
            fs.rmdirSync(candidatesRoot);
            this.fsyncDirectory(this.publicationRoot(canonicalRoot));
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOTEMPTY') throw error;
        }
    }

    private pendingCollectionDeletesRoot(canonicalRoot: string): string {
        return path.join(this.publicationRoot(canonicalRoot), 'pending-collection-deletes');
    }

    private pendingCollectionDeletePath(canonicalRoot: string, publicationId: string): string {
        assertPublicationId(publicationId);
        return path.join(this.pendingCollectionDeletesRoot(canonicalRoot), `${publicationId}.json`);
    }

    private writePendingCollectionDelete(
        canonicalRoot: string,
        publicationId: PublicationId,
        collectionName: string,
    ): void {
        const record: PendingCollectionDelete = { version: 1, canonicalRoot, publicationId, collectionName };
        // Stage outside the record directory so enumeration never sees a temp file.
        this.replaceDurableFile(
            this.pendingCollectionDeletePath(canonicalRoot, publicationId),
            `${JSON.stringify(record, null, 2)}\n`,
            this.publicationRoot(canonicalRoot),
        );
        this.fsyncDirectory(this.publicationRoot(canonicalRoot));
    }

    private listPendingCollectionDeletes(canonicalRoot: string): PendingCollectionDelete[] {
        const recordsRoot = this.pendingCollectionDeletesRoot(canonicalRoot);
        let entries: fs.Dirent[];
        try {
            entries = fs.readdirSync(recordsRoot, { withFileTypes: true });
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
            throw error;
        }

        const records: PendingCollectionDelete[] = [];
        for (const entry of entries) {
            const recordPath = path.join(recordsRoot, entry.name);
            if (!entry.isFile() || entry.isSymbolicLink() || !entry.name.endsWith('.json')) {
                throw new Error(`Publication state contains unsupported pending collection delete entry '${recordPath}'.`);
            }
            const publicationId = entry.name.slice(0, -'.json'.length);
            assertPublicationId(publicationId);
            const record = parsePendingCollectionDelete(JSON.parse(fs.readFileSync(recordPath, 'utf8')), recordPath);
            if (record.canonicalRoot !== canonicalRoot || record.publicationId !== publicationId) {
                throw new Error(`Pending collection delete '${recordPath}' does not match its addressed root/id.`);
            }
            records.push(record);
        }
        return records.sort((left, right) => left.publicationId.localeCompare(right.publicationId));
    }

    private removePendingCollectionDelete(canonicalRoot: string, publicationId: string): void {
        const recordPath = this.pendingCollectionDeletePath(canonicalRoot, publicationId);
        try {
            fs.unlinkSync(recordPath);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
            throw error;
        }
        const recordsRoot = path.dirname(recordPath);
        this.fsyncDirectory(recordsRoot);
        try {
            fs.rmdirSync(recordsRoot);
            this.fsyncDirectory(this.publicationRoot(canonicalRoot));
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOTEMPTY') throw error;
        }
    }

    private readPublication(descriptorPath: string): Publication {
        return parsePublication(JSON.parse(fs.readFileSync(descriptorPath, 'utf8')), descriptorPath);
    }

    private readCurrentPointer(canonicalRoot: string): CurrentPublicationPointer | null {
        const pointerPath = this.currentPointerPath(canonicalRoot);
        try {
            return parseCurrentPointer(JSON.parse(fs.readFileSync(pointerPath, 'utf8')), pointerPath);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
            throw error;
        }
    }

    private publicationRoot(canonicalRoot: string): string {
        return path.join(this.publicationsRoot, publicationRootKey(canonicalRoot));
    }

    private generationRoot(canonicalRoot: string, id: PublicationId): string {
        return resolvePublicationGenerationRoot(canonicalRoot, id, this.stateRoot);
    }

    private currentPointerPath(canonicalRoot: string): string {
        return path.join(this.publicationRoot(canonicalRoot), 'current.json');
    }

    private sourceCheckpointPath(canonicalRoot: string, id: PublicationId): string {
        return path.join(this.generationRoot(canonicalRoot, id), 'source.json');
    }

    private packageOwnershipPath(canonicalRoot: string, id: PublicationId): string {
        return path.join(this.generationRoot(canonicalRoot, id), 'ownership.json');
    }

    private writeDurableFile(targetPath: string, contents: string): void {
        fs.mkdirSync(path.dirname(targetPath), { recursive: true });
        const descriptor = fs.openSync(targetPath, 'wx');
        try {
            fs.writeFileSync(descriptor, contents, 'utf8');
            fs.fsyncSync(descriptor);
        } finally {
            fs.closeSync(descriptor);
        }
    }

    private publishExclusiveMetadataFile(targetPath: string, contents: string): void {
        const temporaryPath = `${targetPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
        try {
            this.writeDurableFile(temporaryPath, contents);
            // Publish only the complete durable inode. Linking preserves exclusive
            // creation if another writer creates the target while we stage it.
            fs.linkSync(temporaryPath, targetPath);
            this.fsyncDirectory(path.dirname(targetPath));
        } finally {
            fs.rmSync(temporaryPath, { force: true });
        }
    }

    private replaceDurableFile(targetPath: string, contents: string, stagingDirectory?: string): void {
        fs.mkdirSync(path.dirname(targetPath), { recursive: true });
        const temporaryPath = stagingDirectory === undefined
            ? `${targetPath}.${process.pid}.${crypto.randomUUID()}.tmp`
            : path.join(stagingDirectory, `${path.basename(targetPath)}.${process.pid}.${crypto.randomUUID()}.tmp`);
        try {
            this.writeDurableFile(temporaryPath, contents);
            fs.renameSync(temporaryPath, targetPath);
            this.fsyncDirectory(path.dirname(targetPath));
        } finally {
            fs.rmSync(temporaryPath, { force: true });
        }
    }

    /**
     * Validates the candidate tree and fsyncs its directories and files. Files
     * under `stagedDurableRoot` are skipped: navigation staging already made
     * them durable (written shards are fsynced, shared shards are hard links to
     * durable files), and fsyncing a freshly linked inode commits the journal
     * once per file. Directories are always synced, which makes each link durable.
     */
    private fsyncTree(rootPath: string, stagedDurableRoot?: string, syncFiles = true): void {
        for (const entry of fs.readdirSync(rootPath, { withFileTypes: true })) {
            const childPath = path.join(rootPath, entry.name);
            if (entry.isSymbolicLink()) {
                throw new Error(`Publication candidate contains unsupported symbolic link '${childPath}'.`);
            }
            if (entry.isDirectory()) {
                this.fsyncTree(childPath, stagedDurableRoot, syncFiles && childPath !== stagedDurableRoot);
                continue;
            }
            if (entry.isFile()) {
                if (!syncFiles) continue;
                const descriptor = fs.openSync(childPath, 'r');
                try {
                    fs.fsyncSync(descriptor);
                } finally {
                    fs.closeSync(descriptor);
                }
                continue;
            }
            throw new Error(`Publication candidate contains unsupported filesystem entry '${childPath}'.`);
        }
        this.fsyncDirectory(rootPath);
    }

    private fsyncDirectory(directoryPath: string): void {
        const descriptor = fs.openSync(directoryPath, 'r');
        try {
            fs.fsyncSync(descriptor);
        } finally {
            fs.closeSync(descriptor);
        }
    }
}
