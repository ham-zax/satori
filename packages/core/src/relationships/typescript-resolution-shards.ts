import {
    decodeWorkerClaimsMap,
    decodeWorkerClaimsTables,
    type CompactResolutionClaimsTable,
} from './claim-codec';
import type { ResolutionClaim, ResolutionProjectEvidence } from './resolution';

// Shared by the TypeScript analyzer (in its workers) and the main thread, which
// merges shard results; this module must not load the TypeScript compiler.

/** Orders resource-limit failures the way one unsharded analysis meets them. */
export type TypeScriptResourceFailureRank = readonly [phase: number, projectIndex: number];

export interface TypeScriptShardEvidence {
    readonly evidence: ResolutionProjectEvidence;
    /** Compact UTF-8 packed `claimsByFile` transferred zero-copy from a worker thread. */
    readonly packedClaims?: Uint8Array;
    readonly resourceFailure?: TypeScriptResourceFailureRank;
}

/** Unpacks a single shard's transferred `packedClaims` when present. */
export function unpackTypeScriptShardEvidence(
    shard: TypeScriptShardEvidence,
    options?: { readonly keepPacked?: boolean },
): ResolutionProjectEvidence {
    if (!shard.packedClaims) return shard.evidence;
    if (options?.keepPacked) {
        const claimsByFile = new Map<string, readonly ResolutionClaim[]>();
        const packedClaimsByFile = new Map<string, CompactResolutionClaimsTable>();
        for (const [file, payload] of decodeWorkerClaimsTables(shard.packedClaims)) {
            if (Array.isArray(payload)) claimsByFile.set(file, payload);
            else packedClaimsByFile.set(file, payload as CompactResolutionClaimsTable);
        }
        return {
            ...shard.evidence,
            claimsByFile,
            ...(packedClaimsByFile.size > 0 ? { packedClaimsByFile } : {}),
        };
    }
    return {
        ...shard.evidence,
        claimsByFile: decodeWorkerClaimsMap(shard.packedClaims),
    };
}

/** Combines shard evidence into what one unsharded analysis returns. */
export function mergeTypeScriptShardEvidence(
    shards: readonly TypeScriptShardEvidence[],
    options?: { readonly keepPacked?: boolean },
): ResolutionProjectEvidence {
    const failures = shards
        .filter((shard) => shard.resourceFailure)
        .sort((left, right) => (
            left.resourceFailure![0] - right.resourceFailure![0]
            || left.resourceFailure![1] - right.resourceFailure![1]
        ));
    if (failures.length > 0) return unpackTypeScriptShardEvidence(failures[0], options);
    const [first] = shards;
    const claimsByFile = new Map<string, readonly ResolutionClaim[]>();
    const packedClaimsByFile = options?.keepPacked
        ? new Map<string, CompactResolutionClaimsTable>()
        : undefined;
    const moduleTargetsByFile = new Map<string, ReadonlyMap<string, string | undefined>>();
    const affectedSourceFiles = new Set<string>();
    const ownedSourceFiles = new Set<string>();
    let hasOwnedSourceFiles = false;
    let sourceFileCount = 0;
    let analyzedSourceFileCount = 0;
    for (const shard of shards) {
        const { evidence } = shard;
        for (const [file, targets] of evidence.moduleTargetsByFile ?? []) moduleTargetsByFile.set(file, targets);
        if (shard.packedClaims) {
            if (packedClaimsByFile) {
                for (const [file, payload] of decodeWorkerClaimsTables(shard.packedClaims)) {
                    if (Array.isArray(payload)) claimsByFile.set(file, payload);
                    else packedClaimsByFile.set(file, payload as CompactResolutionClaimsTable);
                }
            } else {
                for (const [file, claims] of decodeWorkerClaimsMap(shard.packedClaims)) {
                    claimsByFile.set(file, claims);
                }
            }
        } else {
            for (const [file, claims] of evidence.claimsByFile) claimsByFile.set(file, claims);
        }
        for (const file of evidence.affectedSourceFiles ?? []) affectedSourceFiles.add(file);
        if (evidence.ownedSourceFiles !== undefined) {
            hasOwnedSourceFiles = true;
            for (const file of evidence.ownedSourceFiles) ownedSourceFiles.add(file);
        }
        sourceFileCount += evidence.coverage?.sourceFileCount ?? 0;
        analyzedSourceFileCount += evidence.coverage?.analyzedSourceFileCount ?? 0;
    }
    return {
        ...first.evidence,
        claimsByFile,
        ...(packedClaimsByFile && packedClaimsByFile.size > 0 ? { packedClaimsByFile } : {}),
        moduleTargetsByFile,
        affectedSourceFiles,
        ...(hasOwnedSourceFiles ? { ownedSourceFiles } : {}),
        ...(first.evidence.coverage ? {
            coverage: {
                ...first.evidence.coverage,
                status: analyzedSourceFileCount === sourceFileCount
                    ? 'complete'
                    : analyzedSourceFileCount === 0 ? 'unavailable' : 'degraded',
                sourceFileCount,
                analyzedSourceFileCount,
            },
        } : {}),
    };
}
