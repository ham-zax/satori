import type { VectorDatabase, VectorFilter } from './types';

// Bound each mutation step so the writer can check its lease between batches.
export const DELETED_PATH_BATCH_SIZE = 200;

export const DELETED_ID_BATCH_SIZE = 500;

export interface DeleteIndexedChunksOptions {
    assertMutationCurrent?: () => void;
    onBatchDeleted?: (deletedChunkCount: number, pathBatchCount: number) => void;
}

/**
 * Delete indexed chunks for a list of repository-relative paths in bounded
 * path batches and bounded ID pages for cancellation and lease checks.
 */
export async function deleteIndexedChunksForRelativePaths(
    vectorDatabase: Pick<VectorDatabase, 'queryDocuments' | 'deleteDocuments'>,
    collectionName: string,
    relativePaths: readonly string[],
    options?: DeleteIndexedChunksOptions,
): Promise<number> {
    let totalDeleted = 0;

    for (let offset = 0; offset < relativePaths.length; offset += DELETED_PATH_BATCH_SIZE) {
        const batch = relativePaths.slice(offset, offset + DELETED_PATH_BATCH_SIZE);
        const filter: VectorFilter = batch.length === 1
            ? { kind: 'comparison', field: 'relativePath', operator: 'eq', value: batch[0]! }
            : { kind: 'in', field: 'relativePath', values: [...batch] };

        let batchDeleted = 0;
        let previousPageIds: Set<string> | null = null;
        while (true) {
            const results = await vectorDatabase.queryDocuments(collectionName, {
                filter,
                fields: ['id'],
                limit: DELETED_ID_BATCH_SIZE,
            });
            const ids = Array.from(new Set(
                results
                    .map(row => row.id)
                    .filter((id): id is string => typeof id === 'string' && id.length > 0),
            ));
            if (ids.length === 0) {
                break;
            }
            if (previousPageIds && ids.some(id => previousPageIds!.has(id))) {
                throw new Error(`VectorDatabase.deleteDocuments made no progress deleting chunks in '${collectionName}'.`);
            }
            options?.assertMutationCurrent?.();
            await vectorDatabase.deleteDocuments(collectionName, ids);
            batchDeleted += ids.length;
            if (results.length < DELETED_ID_BATCH_SIZE) {
                break;
            }
            previousPageIds = new Set(ids);
        }

        if (batchDeleted > 0) {
            totalDeleted += batchDeleted;
            options?.onBatchDeleted?.(batchDeleted, batch.length);
        }
    }

    return totalDeleted;
}
