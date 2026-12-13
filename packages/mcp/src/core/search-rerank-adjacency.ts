import { lookupStructuralEdges } from "@satori-code/core";
import type { RelationshipAdjacency, RelationshipRecord } from "@satori-code/core";
import { prepareSearchRerankStructuralRelationships } from "./search-rerank-structural-context.js";

/** Read just the edges used by the existing projection for one canonical owner. */
export function lookupOwnerStructuralRelationships(
    adjacency: RelationshipAdjacency,
    ownerId: string | undefined,
): readonly RelationshipRecord[] {
    if (ownerId === undefined) return [];
    return lookupStructuralEdges(adjacency, ownerId);
}

export function lookupOutgoingStructuralCalls(
    adjacency: RelationshipAdjacency,
    ownerId: string,
): readonly RelationshipRecord[] | undefined {
    const edges = lookupStructuralEdges(adjacency, ownerId, true);
    if (!edges.length) return undefined;
    return prepareSearchRerankStructuralRelationships(edges).outgoingCallsBySourceInstanceId.get(ownerId);
}
