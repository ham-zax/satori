import {
    Context,
    deleteCollectionWithVerification,
    type VectorDatabase,
} from "@satori-code/core";
import {
    RootMutationRuntime,
} from "@satori-code/core/integration";

type VectorBackendMaintenanceHost = {
    context: Context;
    canonicalizeCodebasePath(codebasePath: string): string;
    resolveCollectionName(codebasePath: string): string;
    unwatchCodebase(codebasePath: string): Promise<void>;
    mutationRuntime: RootMutationRuntime;
};

export class VectorBackendMaintenance {
    constructor(private readonly host: VectorBackendMaintenanceHost) {}

    private getVectorStore(): VectorDatabase {
        return this.host.context.getVectorStore();
    }

    public async recoverStaleIndexCandidates(codebasePath: string): Promise<Readonly<{
        recoveredCollections: readonly string[];
        clearedReceipts: readonly string[];
    }>> {
        const canonicalRoot = this.host.canonicalizeCodebasePath(codebasePath);
        this.host.mutationRuntime.assertCurrent(canonicalRoot);
        const activeMutation = this.host.mutationRuntime.getActiveMutation(canonicalRoot);
        if (!activeMutation) {
            throw new Error(`No live mutation owns stale candidate recovery for '${canonicalRoot}'.`);
        }

        // Destructive authority needs the exact stored root. Re-resolving a stored
        // root would hand a moved root's receipt (A, now a symlink to B) to B's
        // lease, and B's Publications do not protect A's collection.
        const receipts = this.host.context.listIndexCandidateReceipts()
            .filter((receipt) => receipt.canonicalRoot === canonicalRoot)
            .filter((receipt) => receipt.operationId !== activeMutation.id);
        const recoveredCollections: string[] = [];
        const clearedReceipts: string[] = [];
        const vectorDb = this.getVectorStore();

        for (const receipt of receipts) {
            this.host.mutationRuntime.assertCurrent(canonicalRoot);
            if (receipt.generation >= activeMutation.generation) {
                throw new Error(
                    `Index candidate '${receipt.operationId}' generation ${receipt.generation} is not older than active generation ${activeMutation.generation} for '${canonicalRoot}'.`,
                );
            }

            if (this.host.context.isPublicationCollectionReferenced(canonicalRoot, receipt.collectionName)) {
                this.host.context.clearIndexCandidateReceiptForCollection(
                    canonicalRoot,
                    receipt.collectionName,
                );
                clearedReceipts.push(receipt.collectionName);
                continue;
            }

            if (await vectorDb.hasCollection(receipt.collectionName)) {
                await deleteCollectionWithVerification(vectorDb, receipt.collectionName, {
                    beforeDropAttempt: () => this.host.mutationRuntime.assertCurrent(canonicalRoot),
                });
                recoveredCollections.push(receipt.collectionName);
            }
            this.host.mutationRuntime.assertCurrent(canonicalRoot);
            this.host.context.clearIndexCandidateReceiptForCollection(
                canonicalRoot,
                receipt.collectionName,
            );
            clearedReceipts.push(receipt.collectionName);
        }

        return { recoveredCollections, clearedReceipts };
    }
}
