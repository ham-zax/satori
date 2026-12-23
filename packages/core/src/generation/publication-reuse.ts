/**
 * Chooses the Publication a sync starts from. The current one is the default; a
 * retained one replaces it only when its content is closer to the checkout.
 */
import type { PublicationRef } from './contracts';
import type { PublicationSourceCheckpoint } from '../sync/snapshot-codec';

export interface PublicationSource {
    readonly ref: PublicationRef;
    readonly checkpoint: PublicationSourceCheckpoint;
}

/** Added, removed and modified paths between a checkpoint and the observed files, up to `limit`. */
function countDifferences(
    checkpoint: PublicationSourceCheckpoint,
    observed: ReadonlyMap<string, string>,
    limit: number,
): number {
    let same = 0;
    let differences = 0;
    for (const [filePath, hash] of checkpoint.fileHashes) {
        const current = observed.get(filePath);
        if (current === hash) same += 1;
        else if (current === undefined) differences += 1;
        if (differences >= limit) return limit;
    }
    // Every observed path that did not match is either modified or added.
    return Math.min(limit, differences + observed.size - same);
}

/**
 * The candidate with the fewest differences, if fewer than the current one has.
 * This only ranks: the caller prepares the chosen source again, and that result
 * decides what is reused.
 */
export function selectCloserPublication(
    candidates: readonly PublicationSource[],
    observed: ReadonlyMap<string, string>,
    currentDifferences: number,
): PublicationSource | null {
    let closest: PublicationSource | null = null;
    let fewest = currentDifferences;
    for (const candidate of candidates) {
        const differences = countDifferences(candidate.checkpoint, observed, fewest);
        if (differences < fewest) {
            closest = candidate;
            fewest = differences;
        }
    }
    return closest;
}
