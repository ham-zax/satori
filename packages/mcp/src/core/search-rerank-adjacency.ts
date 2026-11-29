import type { RelationshipAdjacency, RelationshipRecord } from "@satori-code/core";
import { prepareSearchRerankStructuralRelationships } from "./search-rerank-structural-context.js";

/** Read just the edges used by the existing projection for one canonical owner. */
export function lookupOwnerStructuralRelationships(
    adjacency: RelationshipAdjacency,
    ownerId: string | undefined,
): readonly RelationshipRecord[] {
    if (ownerId === undefined) return [];
    const incoming = adjacency.recordsByTargetInstanceId.get(ownerId) ?? [];
    const outgoing = adjacency.recordsBySourceInstanceId.get(ownerId) ?? [];
    // A self edge belongs to both indexes. Each copy would reach both directions.
    return [...incoming.filter(edge => edge.sourceInstanceId !== ownerId), ...outgoing];
}

export function lookupOutgoingStructuralCalls(
    adjacency: RelationshipAdjacency,
    ownerId: string,
): readonly RelationshipRecord[] | undefined {
    const edges = adjacency.recordsBySourceInstanceId.get(ownerId);
    if (!edges) return undefined;
    return prepareSearchRerankStructuralRelationships(edges).outgoingCallsBySourceInstanceId.get(ownerId);
}
