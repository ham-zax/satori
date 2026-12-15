import {
    compareContractStrings,
    getGraphNeighbors,
    type GetRelationshipManifestInput,
    type RelationshipRecord,
    type SymbolRecord,
    type SymbolRegistry,
} from "@satori-code/core";
import type {
    CallGraphEdgeResult as CallGraphEdge,
    CallGraphNoteResult as CallGraphNote,
} from "./search-types.js";
import type { TraversalRelationshipsState } from "./prepared-read-cache-owner.js";

type PreparedNavigationReader = NonNullable<GetRelationshipManifestInput["navigationStore"]>;

export interface PreparedRelationshipDirectionTraversal {
    edges: CallGraphEdge[];
    availableCount: number;
    suppressedCount: number;
    suppressionNotes: CallGraphNote[];
}

export interface PreparedRelationshipTraversals {
    callers: PreparedRelationshipDirectionTraversal;
    callees: PreparedRelationshipDirectionTraversal;
}

/**
 * Directions requested by the caller. Omitted `include` keeps the
 * historical both-direction preparation for direct callers; an explicit
 * pair prepares only the flagged direction(s), so the opposite edges are
 * neither traversed nor prepared.
 */
export interface PreparedRelationshipTraversalInclude {
    callers: boolean;
    callees: boolean;
}

function confidenceScore(confidence: RelationshipRecord["confidence"]): number {
    switch (confidence) {
        case "high": return 0.95;
        case "medium": return 0.65;
        case "low": return 0.35;
    }
}

function compareNotes(left: CallGraphNote, right: CallGraphNote): number {
    return compareContractStrings(left.file || "", right.file || "")
        || (left.startLine || 0) - (right.startLine || 0)
        || compareContractStrings(left.symbolId || "", right.symbolId || "")
        || compareContractStrings(left.detail || "", right.detail || "");
}

/**
 * Reader over an already-gated traversal state. When the gate resolved to the
 * indexed adjacency, `getGraphNeighbors` selects only the target's incident
 * edges through the snapshot directory; the records branch is never read.
 * When the gate fell back to the full relationship state (legacy or
 * unavailable snapshot), the same records are served verbatim, preserving
 * the full-parse integrity semantics of that fallback.
 */
function createTraversalGateNavigationStore(input: {
    rootPath: string;
    registryManifestIdentity: string;
    registry: SymbolRegistry;
    gate: Extract<TraversalRelationshipsState, { status: "ok" }>;
}): PreparedNavigationReader {
    const registryState = () => ({
        status: "ok" as const,
        rootPath: input.rootPath,
        manifestHash: input.registryManifestIdentity,
        registryManifestHash: input.registryManifestIdentity,
        registry: input.registry,
        warnings: [] as string[],
    });
    const gate = input.gate;
    const indexedState = "adjacency" in gate ? gate : undefined;
    const relationshipsState = () => ({
        status: "ok" as const,
        rootPath: input.rootPath,
        manifestHash: gate.manifestHash,
        manifest: gate.manifest,
        records: "records" in gate ? gate.records : [],
        warnings: [...gate.warnings],
    });
    return {
        getManifest: async () => registryState(),
        getRelationships: async ({ expectedSymbolRegistryManifestHash }) => {
            if (
                expectedSymbolRegistryManifestHash
                && expectedSymbolRegistryManifestHash !== input.registryManifestIdentity
            ) {
                return {
                    status: "incompatible",
                    rootPath: input.rootPath,
                    reason: "symbol_registry_manifest_mismatch",
                };
            }
            if (!("records" in gate)) {
                // An indexed gate has no records to serve. Fail closed rather
                // than fabricate an empty graph if a caller bypasses the
                // indexed branch.
                return {
                    status: "incompatible",
                    rootPath: input.rootPath,
                    reason: "indexed_adjacency_gate_has_no_records",
                };
            }
            return relationshipsState();
        },
        ...(indexedState ? { getIndexedAdjacency: async () => indexedState } : {}),
    };
}

function relationshipEdge(
    record: RelationshipRecord,
    registry: SymbolRegistry,
): CallGraphEdge | undefined {
    if (
        record.type !== "CALLS"
        || !record.sourceInstanceId
        || !record.targetInstanceId
        || !record.span
        || !registry.symbolsByInstanceId.has(record.sourceInstanceId)
        || !registry.symbolsByInstanceId.has(record.targetInstanceId)
    ) {
        return undefined;
    }
    return {
        srcSymbolId: record.sourceInstanceId,
        dstSymbolId: record.targetInstanceId,
        kind: "call",
        site: {
            file: record.file,
            startLine: record.span.startLine,
            ...(record.span.endLine !== undefined ? { endLine: record.span.endLine } : {}),
        },
        confidence: confidenceScore(record.confidence),
        strategy: record.strategy ?? (record.resolutionAuthority === "direct_binding" || record.resolutionAuthority === "origin_flow" ? "rule" : "heuristic"),
        ...(record.resolutionAuthority ? { resolutionAuthority: record.resolutionAuthority } : {}),
        ...(record.args !== undefined ? { args: record.args } : {}),
    };
}

function suppressionNote(
    record: RelationshipRecord,
    target: SymbolRecord,
    registry: SymbolRegistry,
): CallGraphNote | undefined {
    if (!record.sourceInstanceId || !record.targetInstanceId) return undefined;
    const isCaller = record.targetInstanceId === target.symbolInstanceId;
    const peerId = isCaller ? record.sourceInstanceId : record.targetInstanceId;
    const peer = registry.symbolsByInstanceId.get(peerId);
    const siteStartLine = record.span?.startLine || target.span.startLine;
    const relationship = isCaller ? "caller" : "callee";
    const label = peer?.label || peer?.qualifiedName || peer?.name || peerId;
    return {
        type: "suppressed_edge",
        file: record.file,
        startLine: siteStartLine,
        symbolId: peerId,
        ...(peer?.label ? { symbolLabel: peer.label } : {}),
        confidence: confidenceScore(record.confidence),
        detail: `Suppressed low-confidence ${relationship} candidate ${label} at ${record.file}:${siteStartLine}.`,
    };
}

function emptyDirectionTraversal(): PreparedRelationshipDirectionTraversal {
    return {
        edges: [],
        availableCount: 0,
        suppressedCount: 0,
        suppressionNotes: [],
    };
}

async function prepareDirection(input: {
    direction: "callers" | "callees";
    registry: SymbolRegistry;
    target: SymbolRecord;
    records: readonly RelationshipRecord[];
    suppressedRecords: readonly RelationshipRecord[];
}): Promise<PreparedRelationshipDirectionTraversal> {
    const records = input.records.filter((record) => (
        input.direction === "callers"
            ? record.targetInstanceId === input.target.symbolInstanceId
            : record.sourceInstanceId === input.target.symbolInstanceId
    ));
    const edges = records.flatMap((record) => {
        const edge = relationshipEdge(record, input.registry);
        return edge ? [edge] : [];
    });
    const suppressedRecords = input.suppressedRecords.filter((record) => (
        input.direction === "callers"
            ? record.targetInstanceId === input.target.symbolInstanceId
            : record.sourceInstanceId === input.target.symbolInstanceId
    ));
    const suppressionNotes = suppressedRecords
        .flatMap((record) => {
            const note = suppressionNote(record, input.target, input.registry);
            return note ? [note] : [];
        })
        .sort(compareNotes);
    return {
        edges,
        availableCount: edges.length,
        suppressedCount: suppressedRecords.length,
        suppressionNotes,
    };
}

export async function prepareRelationshipTraversals(input: {
    rootPath: string;
    publicationId: string;
    navigationRoot: string;
    registryManifestIdentity: string;
    registry: SymbolRegistry;
    target: SymbolRecord;
    // The traversal gate owns adaptation: indexed adjacency selects incident
    // edges through the snapshot directory, full records are served verbatim.
    gate: Extract<TraversalRelationshipsState, { status: "ok" }>;
    include?: PreparedRelationshipTraversalInclude;
}): Promise<PreparedRelationshipTraversals | undefined> {
    if (input.gate.manifest.symbolRegistryManifestHash !== input.registryManifestIdentity) {
        return undefined;
    }
    const includeCallers = input.include?.callers ?? true;
    const includeCallees = input.include?.callees ?? true;
    if (!includeCallers && !includeCallees) {
        return { callers: emptyDirectionTraversal(), callees: emptyDirectionTraversal() };
    }
    const navigationStore = createTraversalGateNavigationStore({
        rootPath: input.rootPath,
        registryManifestIdentity: input.registryManifestIdentity,
        registry: input.registry,
        gate: input.gate,
    });
    const neighbors = await getGraphNeighbors({
        normalizedRootPath: input.rootPath,
        publicationId: input.publicationId,
        navigationRoot: input.navigationRoot,
        expectedSymbolRegistryManifestHash: input.registryManifestIdentity,
        navigationStore,
        symbolInstanceId: input.target.symbolInstanceId,
        depth: 1,
        // Only the requested direction(s) are traversed: on the indexed gate
        // a single-direction traversal never decodes the opposite incident
        // edges. The limit stays unbounded, so no raw rows are capped before
        // per-direction filtering. Per-direction record order is the core
        // traversal order in both modes (the both-mode merge only interleaves
        // the directions), so a requested direction's edges, totals, and
        // suppression match the both-direction result exactly.
        direction: includeCallers && includeCallees ? "both" : includeCallers ? "callers" : "callees",
        allowedTypes: ["CALLS"],
        limit: Number.MAX_SAFE_INTEGER,
    });
    if (neighbors.status !== "ok") return undefined;
    const [callers, callees] = await Promise.all([
        includeCallers ? prepareDirection({
            direction: "callers",
            registry: input.registry,
            target: input.target,
            records: neighbors.records,
            suppressedRecords: neighbors.suppressedLowConfidenceRecords,
        }) : Promise.resolve(emptyDirectionTraversal()),
        includeCallees ? prepareDirection({
            direction: "callees",
            registry: input.registry,
            target: input.target,
            records: neighbors.records,
            suppressedRecords: neighbors.suppressedLowConfidenceRecords,
        }) : Promise.resolve(emptyDirectionTraversal()),
    ]);
    return { callers, callees };
}
