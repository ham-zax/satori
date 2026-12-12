import crypto from "node:crypto";
import { serializeCanonicalJson } from "./canonical-json.js";
import type {
    CallGraphEvidenceKind,
    CallGraphEvidencePageResult,
    CallGraphEvidenceSummaryResult,
    CallGraphResponseEnvelope,
} from "./search-types.js";

const CALL_GRAPH_EVIDENCE_CURSOR_FORMAT_VERSION = 4 as const;
const MAX_CALL_GRAPH_EVIDENCE_CURSOR_BYTES = 1_024;

export interface CallGraphEvidenceRequest {
    kind: CallGraphEvidenceKind;
    limit: number;
    cursor?: string;
}

type CallGraphEvidenceCursor = {
    formatVersion: typeof CALL_GRAPH_EVIDENCE_CURSOR_FORMAT_VERSION;
    publicationId: string;
    symbolId: string;
    kind: CallGraphEvidenceKind;
    direction: "callers" | "callees" | "both";
    depth: number;
    graphLimit: number;
    scopeIdentity: string;
    offset: number;
};

export class InvalidCallGraphEvidenceContinuationError extends Error {
    constructor() {
        super("The call_graph evidence continuation is invalid for the current Publication and requested path scope.");
        this.name = "InvalidCallGraphEvidenceContinuationError";
    }
}

function isEvidenceKind(value: unknown): value is CallGraphEvidenceKind {
    return value === "exact_references"
        || value === "source_references"
        || value === "test_references"
        || value === "construct_gaps"
        || value === "candidate_conflicts"
        || value === "edge_arguments";
}

function serializeCursor(cursor: CallGraphEvidenceCursor): string {
    const serialized = serializeCanonicalJson(cursor);
    if (Buffer.byteLength(serialized, "utf8") > MAX_CALL_GRAPH_EVIDENCE_CURSOR_BYTES) {
        throw new InvalidCallGraphEvidenceContinuationError();
    }
    return serialized;
}

function parseCursor(
    serialized: string,
    expected: {
        publicationId: string;
        symbolId: string;
        kind: CallGraphEvidenceKind;
        direction: "callers" | "callees" | "both";
        depth: number;
        graphLimit: number;
        scopeIdentity: string;
    },
): CallGraphEvidenceCursor {
    if (
        !serialized
        || Buffer.byteLength(serialized, "utf8") > MAX_CALL_GRAPH_EVIDENCE_CURSOR_BYTES
    ) {
        throw new InvalidCallGraphEvidenceContinuationError();
    }

    try {
        const parsed = JSON.parse(serialized) as Partial<CallGraphEvidenceCursor>;
        if (
            parsed === null
            || typeof parsed !== "object"
            || Array.isArray(parsed)
            || Object.keys(parsed).length !== 9
            || parsed.formatVersion !== CALL_GRAPH_EVIDENCE_CURSOR_FORMAT_VERSION
            || parsed.publicationId !== expected.publicationId
            || parsed.symbolId !== expected.symbolId
            || parsed.kind !== expected.kind
            || parsed.direction !== expected.direction
            || parsed.depth !== expected.depth
            || parsed.graphLimit !== expected.graphLimit
            || parsed.scopeIdentity !== expected.scopeIdentity
            || !isEvidenceKind(parsed.kind)
            || (parsed.direction !== "callers" && parsed.direction !== "callees" && parsed.direction !== "both")
            || !Number.isSafeInteger(parsed.depth)
            || Number(parsed.depth) < 1
            || !Number.isSafeInteger(parsed.graphLimit)
            || Number(parsed.graphLimit) < 1
            || !Number.isSafeInteger(parsed.offset)
            || Number(parsed.offset) < 1
        ) {
            throw new InvalidCallGraphEvidenceContinuationError();
        }
        const cursor: CallGraphEvidenceCursor = {
            formatVersion: CALL_GRAPH_EVIDENCE_CURSOR_FORMAT_VERSION,
            publicationId: parsed.publicationId,
            symbolId: parsed.symbolId,
            kind: parsed.kind,
            direction: parsed.direction,
            depth: Number(parsed.depth),
            graphLimit: Number(parsed.graphLimit),
            scopeIdentity: parsed.scopeIdentity,
            offset: Number(parsed.offset),
        };
        if (serializeCursor(cursor) !== serialized) {
            throw new InvalidCallGraphEvidenceContinuationError();
        }
        return cursor;
    } catch (error) {
        if (error instanceof InvalidCallGraphEvidenceContinuationError) throw error;
        throw new InvalidCallGraphEvidenceContinuationError();
    }
}

function evidenceSummary(payload: CallGraphResponseEnvelope): CallGraphEvidenceSummaryResult {
    const exactReferences = payload.exactReferences ?? [];
    const exactReferenceCount = exactReferences.length;
    const sourceReferenceCount = payload.sourceReferences?.length ?? 0;
    const testReferenceCount = payload.testReferences?.length ?? 0;
    const targetSymbolId = payload.symbolRef.symbolId;
    const callEdges = payload.edges.filter((edge) => edge.kind === "call");
    const inboundCallerOwnerIds = new Set(
        callEdges
            .filter((edge) => edge.dstSymbolId === targetSymbolId)
            .map((edge) => edge.srcSymbolId),
    );
    const resolvedExactTargetReferences = exactReferences.filter((reference) => (
        reference.relationship === "caller"
        && reference.matchKind === "resolved_target"
        && reference.decision === "resolved"
    ));
    const resolvedExactTargetReferencesWithOwner = resolvedExactTargetReferences.filter(
        (reference) => Boolean(reference.sourceSymbolId),
    );
    const resolvedExactTargetReferenceOwnerIds = new Set(
        resolvedExactTargetReferencesWithOwner.flatMap((reference) => (
            reference.sourceSymbolId ? [reference.sourceSymbolId] : []
        )),
    );
    const referenceOnlyOwnerCount = [...resolvedExactTargetReferenceOwnerIds]
        .filter((sourceSymbolId) => !inboundCallerOwnerIds.has(sourceSymbolId))
        .length;
    const ownerlessResolvedExactTargetReferenceCount = resolvedExactTargetReferences
        .filter((reference) => !reference.sourceSymbolId)
        .length;
    const ambiguousTargetReferenceCount = exactReferences.filter((reference) => (
        reference.relationship === "caller" && reference.decision === "ambiguous"
    )).length;
    const unresolvedTargetReferenceCount = exactReferences.filter((reference) => (
        reference.relationship === "caller" && reference.decision === "unresolved"
    )).length;
    const constructGapCount = (payload.constructCoverage ?? [])
        .reduce((total, coverage) => total + coverage.gapCount, 0);
    const candidateConflictCount = (payload.constructCoverage ?? [])
        .reduce((total, coverage) => total + coverage.conflictingCandidateCount, 0);
    const edgeArgumentEdgeCount = payload.edges.filter((edge) => (edge.args?.length ?? 0) > 0).length;
    const availableKinds: CallGraphEvidenceKind[] = [];
    if (exactReferenceCount > 0) availableKinds.push("exact_references");
    if (sourceReferenceCount > 0) availableKinds.push("source_references");
    if (testReferenceCount > 0) availableKinds.push("test_references");
    if ((payload.constructCoverage ?? []).some((coverage) => coverage.gapSpans.length > 0)) {
        availableKinds.push("construct_gaps");
    }
    if (candidateConflictCount > 0) availableKinds.push("candidate_conflicts");
    if (edgeArgumentEdgeCount > 0) availableKinds.push("edge_arguments");

    return {
        callEdgeCount: callEdges.length,
        inboundCallerOwnerCount: inboundCallerOwnerIds.size,
        exactReferenceCount,
        resolvedExactTargetReferenceCount: resolvedExactTargetReferences.length,
        resolvedExactTargetReferenceWithOwnerCount: resolvedExactTargetReferencesWithOwner.length,
        resolvedExactTargetReferenceOwnerCount: resolvedExactTargetReferenceOwnerIds.size,
        referenceOnlyOwnerCount,
        ownerlessResolvedExactTargetReferenceCount,
        ambiguousTargetReferenceCount,
        unresolvedTargetReferenceCount,
        sourceReferenceCount,
        testReferenceCount,
        constructGapCount,
        candidateConflictCount,
        edgeArgumentEdgeCount,
        availableKinds,
    };
}

function materializedItems(
    payload: CallGraphResponseEnvelope,
    kind: CallGraphEvidenceKind,
): CallGraphEvidencePageResult["items"] {
    switch (kind) {
        case "exact_references":
            return payload.exactReferences ?? [];
        case "source_references":
            return payload.sourceReferences ?? [];
        case "test_references":
            return payload.testReferences ?? [];
        case "construct_gaps":
            return (payload.constructCoverage ?? []).flatMap((coverage) => (
                coverage.gapSpans.map((gap) => ({
                    construct: coverage.construct,
                    gap,
                }))
            ));
        case "candidate_conflicts":
            return (payload.constructCoverage ?? []).flatMap((coverage) => (
                coverage.conflictingCandidates.map((conflict) => ({
                    construct: coverage.construct,
                    conflict,
                }))
            ));
        case "edge_arguments":
            return payload.edges.flatMap((edge) => (
                edge.args && edge.args.length > 0
                    ? [{
                        srcSymbolId: edge.srcSymbolId,
                        dstSymbolId: edge.dstSymbolId,
                        site: { ...edge.site },
                        args: [...edge.args],
                    }]
                    : []
            ));
    }
}

function summarizePayload(
    payload: CallGraphResponseEnvelope,
    summary: CallGraphEvidenceSummaryResult,
): CallGraphResponseEnvelope {
    const rest = { ...payload };
    delete rest.exactReferences;
    delete rest.sourceReferences;
    delete rest.testReferences;
    delete rest.evidencePage;
    return {
        ...rest,
        edges: payload.edges.map(({ args: _args, ...edge }) => edge),
        ...(payload.constructCoverage
            ? {
                constructCoverage: payload.constructCoverage.map((coverage) => ({
                    ...coverage,
                    gapSpans: [],
                    gapsTruncated: coverage.gapsTruncated || coverage.gapCount > 0,
                    conflictingCandidates: [],
                    conflictingCandidatesTruncated: coverage.conflictingCandidatesTruncated
                        || coverage.conflictingCandidateCount > 0,
                })),
            }
            : {}),
        evidenceSummary: summary,
    };
}

// Summary-only responses keep the conflict as a count; this tells the caller that a
// proved edge disagrees with provider candidates and how to disclose the details.
function withCandidateConflictHint(
    payload: CallGraphResponseEnvelope,
    summary: CallGraphEvidenceSummaryResult,
): CallGraphResponseEnvelope {
    if (summary.candidateConflictCount === 0) return payload;
    const existingSteps = Array.isArray(payload.hints?.nextSteps) ? payload.hints.nextSteps : [];
    return {
        ...payload,
        hints: {
            ...payload.hints,
            nextSteps: [{
                tool: "call_graph",
                args: {
                    path: payload.path,
                    symbolRef: payload.symbolRef,
                    ...(payload.direction ? { direction: payload.direction } : {}),
                    ...(payload.depth !== undefined ? { depth: payload.depth } : {}),
                    ...(payload.limit !== undefined ? { limit: payload.limit } : {}),
                    evidence: { kind: "candidate_conflicts" },
                },
                reason: `${summary.candidateConflictCount} call site(s) have provider candidates that conflict with the proved CALLS edge. The edge is kept; request evidence "candidate_conflicts" to inspect the disagreement.`,
            }, ...existingSteps],
        },
    };
}

// Join verified call sites to their endpoint names so a reader need not
// re-discover a caller just to translate opaque graph IDs into a citation.
function withDirectCallEvidence(payload: CallGraphResponseEnvelope): CallGraphResponseEnvelope {
    const target = payload.symbolRef.symbolId;
    if (!target || !payload.navigationAuthority) return payload;
    const nodes = new Map(payload.nodes.map(node => [node.symbolId, node]));
    const sites: string[] = [];
    for (const edge of payload.edges) {
        if (edge.kind !== "call" || edge.resolutionAuthority !== "direct_binding"
            || (edge.srcSymbolId !== target && edge.dstSymbolId !== target)) continue;
        const caller = nodes.get(edge.srcSymbolId);
        const callee = nodes.get(edge.dstSymbolId);
        if (!caller?.symbolLabel || !callee?.symbolLabel || caller.file !== edge.site.file
            || caller.freshness?.sourceState !== "fresh" || callee.freshness?.sourceState !== "fresh") continue;
        const site = `${caller.symbolLabel} → ${callee.symbolLabel} (${edge.site.file}:${edge.site.startLine})`;
        if (Buffer.byteLength(site, "utf8") <= 256) sites.push(site);
        if (sites.length === 4) break;
    }
    if (!sites.length) return payload;
    return {
        ...payload,
        hints: {
            ...payload.hints,
            directCalls: `These verified call sites can be cited directly. Other callers may be missing. ${sites.join(". ")}`,
        },
    };
}

export function projectCallGraphEvidence(
    payload: CallGraphResponseEnvelope,
    request?: CallGraphEvidenceRequest,
): CallGraphResponseEnvelope {
    if (payload.status !== "ok") return payload;

    const summary = evidenceSummary(payload);
    const projected = summarizePayload(payload, summary);
    if (!request) return summary.candidateConflictCount > 0
        ? withCandidateConflictHint(projected, summary) : withDirectCallEvidence(projected);

    const pageSize = Math.max(1, Math.min(50, Math.floor(request.limit)));
    const publicationId = payload.navigationAuthority?.publicationId;
    if ((request.cursor && !publicationId) || !payload.symbolRef.symbolId) {
        throw new InvalidCallGraphEvidenceContinuationError();
    }
    const scopeIdentity = crypto.createHash("sha256")
        .update(serializeCanonicalJson({
            path: payload.path,
            codebaseRoot: payload.codebaseRoot ?? payload.path,
        }), "utf8")
        .digest("hex");
    const traversalIdentity = {
        publicationId: publicationId!,
        symbolId: payload.symbolRef.symbolId,
        kind: request.kind,
        direction: payload.direction ?? "both",
        depth: payload.depth ?? 1,
        graphLimit: payload.limit ?? 20,
        scopeIdentity,
    } as const;
    const offset = request.cursor
        ? parseCursor(request.cursor, traversalIdentity).offset
        : 0;
    const items = materializedItems(payload, request.kind);
    const pageItems = items.slice(offset, offset + pageSize) as CallGraphEvidencePageResult["items"];
    const nextOffset = offset + pageItems.length;
    const nextCursor = nextOffset < items.length && publicationId
        ? serializeCursor({
            formatVersion: CALL_GRAPH_EVIDENCE_CURSOR_FORMAT_VERSION,
            ...traversalIdentity,
            offset: nextOffset,
        })
        : undefined;

    return {
        ...projected,
        evidencePage: {
            kind: request.kind,
            availableCount: items.length,
            returnedCount: pageItems.length,
            ...(nextCursor ? { nextCursor } : {}),
            items: pageItems,
        } as CallGraphEvidencePageResult,
    };
}
