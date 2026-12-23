/**
 * Seeds a new Git worktree's first Publication from the closest intact,
 * authorized sibling checkout Publication so only differing files are parsed,
 * embedded, and re-analyzed.
 *
 * Invariants:
 * - Only runs when the target root has no current Publication and is not an
 *   explicit force reindex.
 * - Sibling eligibility requires exact `publicationIdentity` match (policy
 *   hash, control signature, format, embedding, relationship version),
 *   `complete` status with navigation and package ownership, and intactness.
 * - Target root files are always hashed with `forceFullHash: true`; sibling
 *   file stats are never trusted.
 * - Sibling state is read-only (no writes, no `last-used.json` update, and the
 *   sibling read lease is always released).
 * - Any non-cancellation failure cleans up staged state, logs one line, and
 *   falls back to a fresh full index; cancellation always stops and cleans up.
 */
import type { FileSynchronizer } from '../sync/synchronizer';
import type {
    IndexCodebaseResult,
    ObservedResolvedIndexPolicy,
    Publication,
    PublicationId,
    PublicationLease,
    PublicationRef,
} from './contracts';
import type { GitCheckout } from './git-checkout';
import { listSiblingCheckouts } from './git-siblings';
import { PublicationActivationError } from './publication-store';
import { selectCloserPublication, type PublicationSource } from './publication-reuse';
import { RootMutationCancelledError } from './root-mutation-runtime';
import { publicationIdentity } from './storage-maintenance';

export interface SiblingPreparedSourceChanges {
    readonly synchronizer: FileSynchronizer;
    readonly preparedChanges: Awaited<ReturnType<FileSynchronizer['prepareChanges']>>;
    readonly resolutionSourceControls: ReadonlySet<string>;
    readonly packageOwnershipSourceControls: ReadonlySet<string>;
}

export interface SiblingSeedPorts {
    readonly listSiblingCheckouts?: (canonicalRoot: string) => Promise<readonly string[]>;
    readonly canReadSiblingRoot?: (siblingRoot: string) => boolean;
    readonly hasCurrentPublication: (canonicalRoot: string) => boolean;
    readonly supportsCollectionFork: () => boolean;
    readonly buildPublicationFormat: () => Publication['format'];
    readonly listSiblingSources: (
        canonicalRoot: string,
        siblingRoots: readonly string[],
        identity: string,
    ) => readonly PublicationSource[];
    readonly acquireSiblingRead: (siblingRoot: string, publicationId: PublicationId) => PublicationLease | null;
    readonly isPublicationIntact: (publication: PublicationRef) => Promise<boolean>;
    readonly createSynchronizer: (
        canonicalRoot: string,
        indexPolicy: ObservedResolvedIndexPolicy,
        sourceCheckpoint?: PublicationSource['checkpoint'],
    ) => FileSynchronizer;
    readonly prepareSourceChanges: (
        canonicalRoot: string,
        synchronizer: FileSynchronizer,
        publicationSignal: AbortSignal | undefined,
        options?: { forceFullHash?: boolean },
    ) => Promise<SiblingPreparedSourceChanges>;
    readonly restoreResolutionStateFromSibling: (
        targetRoot: string,
        siblingRoot: string,
        siblingPublicationId: PublicationId,
    ) => void;
    readonly clearResolutionState: (targetRoot: string) => void;
    readonly performSiblingDeltaPublication: (input: {
        readonly sourcePublication: PublicationRef;
        readonly preparedSource: SiblingPreparedSourceChanges;
    }) => Promise<IndexCodebaseResult>;
}

export interface SiblingSeedInput {
    readonly canonicalRoot: string;
    readonly initialGit: GitCheckout | null;
    readonly indexPolicy: ObservedResolvedIndexPolicy;
    readonly forceReindex: boolean;
    readonly publicationSignal?: AbortSignal;
    readonly assertMutationCurrent?: () => void;
    readonly onSourceScanCompleted?: () => void;
}

function isCancellationError(
    error: unknown,
    signal: AbortSignal | undefined,
): boolean {
    if (signal?.aborted) return true;
    if (error instanceof RootMutationCancelledError) return true;
    return error instanceof Error && error.name === 'AbortError';
}

function isEligibleSiblingPublication(ref: PublicationRef, expectedIdentity: string): boolean {
    const { publication } = ref;
    return publication.status === 'complete'
        && publication.packageOwnership === true
        && publication.navigation !== null
        && publicationIdentity(publication) === expectedIdentity;
}

function formatError(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/**
 * Attempts to build and activate `input.canonicalRoot`'s first Publication by
 * seeding from its closest eligible sibling checkout. Returns `null` when no
 * eligible sibling applies or when a non-cancellation error requires falling
 * back to a fresh full index.
 */
export async function seedIndexFromSibling(
    input: SiblingSeedInput,
    ports: SiblingSeedPorts,
): Promise<IndexCodebaseResult | null> {
    if (input.forceReindex) return null;
    if (ports.hasCurrentPublication(input.canonicalRoot)) return null;
    if (!ports.supportsCollectionFork()) return null;
    const canReadSiblingRoot = ports.canReadSiblingRoot;
    if (!canReadSiblingRoot) return null;

    input.publicationSignal?.throwIfAborted();
    input.assertMutationCurrent?.();

    let restoredResolutionState = false;
    try {
        const discover = ports.listSiblingCheckouts ?? listSiblingCheckouts;
        const siblingRoots = await discover(input.canonicalRoot);
        if (siblingRoots.length === 0) return null;

        const authorizedSiblings = siblingRoots.filter((siblingRoot) => {
            try {
                return canReadSiblingRoot(siblingRoot) === true;
            } catch {
                return false;
            }
        });
        if (authorizedSiblings.length === 0) return null;

        const expectedIdentity = publicationIdentity({
            policy: input.indexPolicy,
            format: ports.buildPublicationFormat(),
        });
        if (!expectedIdentity) return null;

        const candidates = ports
            .listSiblingSources(input.canonicalRoot, authorizedSiblings, expectedIdentity)
            .filter(({ ref }) => isEligibleSiblingPublication(ref, expectedIdentity));
        if (candidates.length === 0) return null;

        let remainingCandidates: PublicationSource[] = [...candidates];
        let observedForRanking: ReadonlyMap<string, string> | undefined;
        if (remainingCandidates.length > 1) {
            const initialScan = await ports.prepareSourceChanges(
                input.canonicalRoot,
                ports.createSynchronizer(input.canonicalRoot, input.indexPolicy),
                input.publicationSignal,
                { forceFullHash: true },
            );
            observedForRanking = initialScan.preparedChanges.fileHashes;
            if (observedForRanking.size === 0) return null;
        }

        while (remainingCandidates.length > 0) {
            input.publicationSignal?.throwIfAborted();
            input.assertMutationCurrent?.();

            let candidate: PublicationSource | null;
            if (observedForRanking) {
                const maxAllowedDifferences = Math.floor(observedForRanking.size / 2) + 1;
                candidate = selectCloserPublication(remainingCandidates, observedForRanking, maxAllowedDifferences);
            } else {
                candidate = remainingCandidates[0] ?? null;
            }
            if (!candidate) return null;
            remainingCandidates = remainingCandidates.filter((entry) => entry !== candidate);

            const siblingRoot = candidate.ref.publication.canonicalRoot;
            const lease = ports.acquireSiblingRead(siblingRoot, candidate.ref.id);
            if (!lease) continue;

            try {
                const intact = await ports.isPublicationIntact(candidate.ref);
                if (!intact) continue;

                input.publicationSignal?.throwIfAborted();
                input.assertMutationCurrent?.();

                const preparedSource = await ports.prepareSourceChanges(
                    input.canonicalRoot,
                    ports.createSynchronizer(input.canonicalRoot, input.indexPolicy, candidate.checkpoint),
                    input.publicationSignal,
                    { forceFullHash: true },
                );
                const observedCount = preparedSource.preparedChanges.fileHashes.size;
                if (observedCount === 0) return null;

                const { added, removed, modified } = preparedSource.preparedChanges.changes;
                const differences = added.length + removed.length + modified.length;
                if (differences * 2 > observedCount) {
                    return null;
                }

                input.publicationSignal?.throwIfAborted();
                input.assertMutationCurrent?.();

                input.onSourceScanCompleted?.();
                ports.restoreResolutionStateFromSibling(input.canonicalRoot, siblingRoot, candidate.ref.id);
                restoredResolutionState = true;

                return await ports.performSiblingDeltaPublication({
                    sourcePublication: candidate.ref,
                    preparedSource,
                });
            } finally {
                lease.release();
            }
        }
        return null;
    } catch (error) {
        if (restoredResolutionState && !ports.hasCurrentPublication(input.canonicalRoot)) {
            ports.clearResolutionState(input.canonicalRoot);
        }
        if (error instanceof PublicationActivationError) {
            throw error;
        }
        if (isCancellationError(error, input.publicationSignal)) {
            throw error;
        }
        input.assertMutationCurrent?.();
        console.warn(
            `[Context] Could not seed index for '${input.canonicalRoot}' from sibling Publication; building full index: ${formatError(error)}`,
        );
        return null;
    }
}
