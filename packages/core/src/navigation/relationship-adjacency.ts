import { compareRelationshipRecords as compareSidecarRelationshipRecords } from '../symbols/sidecar-reads';
import type { RelationshipRecord } from '../symbols/contracts';

/** Query adjacency retains exact endpoints and the fields needed by the existing projection. */
export type RelationshipAdjacencyRecord = Pick<
    RelationshipRecord,
    'sourceKey' | 'file' | 'type' | 'confidence' | 'resolutionAuthority'
> & {
    sourceInstanceId: string;
    targetInstanceId: string;
};

export interface RelationshipAdjacency {
    recordsBySourceInstanceId: ReadonlyMap<string, readonly RelationshipAdjacencyRecord[]>;
    recordsByTargetInstanceId: ReadonlyMap<string, readonly RelationshipAdjacencyRecord[]>;
    /** Exact-endpoint records retained in the two indexes; each record object is shared by both. */
    recordCount: number;
    /** Every validated relationship, including valid records without two exact endpoints. */
    validatedRecordCount: number;
}

function compareStrings(a: string, b: string): number {
    return a < b ? -1 : a > b ? 1 : 0;
}

/** The navigation store's existing second stable ordering pass. */
export function compareNavigationRelationshipRecords(a: RelationshipRecord, b: RelationshipRecord): number {
    if (a.file !== b.file) return compareStrings(a.file, b.file);
    const aStart = a.span?.startLine ?? 0;
    const bStart = b.span?.startLine ?? 0;
    if (aStart !== bStart) return aStart - bStart;
    const aEnd = a.span?.endLine ?? 0;
    const bEnd = b.span?.endLine ?? 0;
    if (aEnd !== bEnd) return aEnd - bEnd;
    if (a.type !== b.type) return compareStrings(a.type, b.type);
    const aSource = a.sourceInstanceId || a.sourceKey;
    const bSource = b.sourceInstanceId || b.sourceKey;
    if (aSource !== bSource) return compareStrings(aSource, bSource);
    const aTarget = a.targetInstanceId || a.targetKey || a.targetPath || '';
    const bTarget = b.targetInstanceId || b.targetKey || b.targetPath || '';
    return compareStrings(aTarget, bTarget);
}

/**
 * The sidecar parser proves all records in a shard have its manifest file path.
 * Both historical global comparators begin with that path, so these two stable
 * passes are equivalent per shard. Keep witnesses until both passes finish:
 * source/target keys can decide the first pass even when the second pass ties.
 */
export function projectRelationshipAdjacencyShard(
    records: readonly RelationshipRecord[],
): RelationshipAdjacencyRecord[] {
    const sorted = [...records]
        .sort(compareSidecarRelationshipRecords)
        .sort(compareNavigationRelationshipRecords);
    const projected: RelationshipAdjacencyRecord[] = [];
    const shardFile = sorted[0]?.file;
    const sourceKeys = new Map<string, string>();
    for (const record of sorted) {
        if (!record.sourceInstanceId || !record.targetInstanceId) continue;
        const sourceKey = sourceKeys.get(record.sourceKey) ?? record.sourceKey;
        sourceKeys.set(sourceKey, sourceKey);
        projected.push({
            sourceKey,
            file: record.file === shardFile ? shardFile : record.file,
            sourceInstanceId: record.sourceInstanceId,
            targetInstanceId: record.targetInstanceId,
            type: record.type,
            confidence: record.confidence,
            ...(record.resolutionAuthority !== undefined ? { resolutionAuthority: record.resolutionAuthority } : {}),
        });
    }
    return projected;
}

export function buildRelationshipAdjacency(
    projectedByFile: ReadonlyMap<string, readonly RelationshipAdjacencyRecord[]>,
    validatedRecordCount: number,
): RelationshipAdjacency {
    const recordsBySourceInstanceId = new Map<string, RelationshipAdjacencyRecord[]>();
    const recordsByTargetInstanceId = new Map<string, RelationshipAdjacencyRecord[]>();
    let recordCount = 0;
    // Validation uses original manifest order. Only completed compact buckets
    // are reordered here, preserving first-error precedence during the read.
    for (const file of [...projectedByFile.keys()].sort(compareStrings)) {
        for (const record of projectedByFile.get(file)!) {
            const source = recordsBySourceInstanceId.get(record.sourceInstanceId);
            if (source) source.push(record);
            else recordsBySourceInstanceId.set(record.sourceInstanceId, [record]);
            const target = recordsByTargetInstanceId.get(record.targetInstanceId);
            if (target) target.push(record);
            else recordsByTargetInstanceId.set(record.targetInstanceId, [record]);
            recordCount += 1;
        }
    }
    return { recordsBySourceInstanceId, recordsByTargetInstanceId, recordCount, validatedRecordCount };
}
