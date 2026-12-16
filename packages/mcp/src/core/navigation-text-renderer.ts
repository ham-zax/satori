import type { CallGraphResponseEnvelope, FileOutlineResponseEnvelope } from "./search-types.js";

function lines(span: { startLine: number; endLine?: number }): string {
    return "L" + span.startLine + (span.endLine && span.endLine !== span.startLine ? "-" + span.endLine : "");
}

// Keep source labels and filenames on a single line, separate from evidence and actions.
function label(value: string): string {
    return value.replace(/[\r\n]+/g, " ");
}

function details(fields: Record<string, unknown>): string[] {
    return Object.entries(fields).flatMap(([key, value]) =>
        value === undefined || (Array.isArray(value) && !value.length) ? [] : [key + "=" + JSON.stringify(value)]);
}

export function renderOutlineText(payload: FileOutlineResponseEnvelope): string {
    const { status, file, outline, freshness, hasMore, message, path, ...rest } = payload;
    const output = [status + " " + label(file) + (freshness ? " source=" + freshness.sourceState : "")];
    for (const symbol of outline?.symbols ?? []) {
        const current = symbol.currentSpan ? " current=" + lines(symbol.currentSpan) : "";
        const graph = symbol.callGraphHint;
        const indent = "  ".repeat(Math.min(8, symbol.parentQualifiedNamePath.length));
        output.push(indent + lines(symbol.span) + " " + label(symbol.symbolLabel) + " [" + symbol.symbolId + "]"
            + current + " graph=" + (graph.supported ? "ready" : graph.reason));
        output.push(...details({ analysis: symbol.analysis, relationships: symbol.relationships }));
    }
    if (message) output.push(message);
    if (hasMore) output.push("More symbols available.");
    output.push(...details({ path, ...rest }));
    return output.join("\n");
}

export function renderGraphText(payload: CallGraphResponseEnvelope): string {
    const {
        status, symbolRef, nodes, edges, notes, message, graph, constructCoverage, evidenceSummary,
        navigationAuthority, notesTruncated, totalNoteCount, returnedNoteCount, ...rest
    } = payload;
    const ids = new Map(nodes.map((node, i) => [node.symbolId, "#" + (i + 1)]));
    const ref = (id: string) => ids.get(id) ?? "[" + id + "]";
    const output = [status + " " + label(symbolRef.file) + " " + (symbolRef.symbolId
        ? ref(symbolRef.symbolId) : label(symbolRef.symbolLabel ?? "")) + " · " + edges.length + " edges returned"];
    for (const node of nodes) {
        output.push(ref(node.symbolId) + " " + label(node.symbolLabel ?? "") + " [" + node.symbolId + "] "
            + label(node.file) + ":" + lines(node.span) + (node.freshness ? " source=" + node.freshness.sourceState : ""));
    }
    for (const edge of edges) {
        output.push(ref(edge.srcSymbolId) + " -> " + ref(edge.dstSymbolId) + " " + edge.kind + " "
            + label(edge.site.file) + ":" + lines(edge.site) + " confidence=" + edge.confidence
            + (edge.strategy ? " " + edge.strategy : "") + (edge.resolutionAuthority ? " " + edge.resolutionAuthority : ""));
        output.push(...details({ args: edge.args, siteProvenance: edge.siteProvenance }));
    }
    if (message) output.push(message);
    if (notesTruncated) output.push("Notes truncated " + (returnedNoteCount ?? notes.length) + "/" + totalNoteCount);
    for (const c of constructCoverage ?? []) {
        output.push(c.construct + " " + c.status + " resolved=" + c.resolvedCount + "/" + c.observedCount
            + " ambiguous=" + c.ambiguousCount + " unresolved=" + c.unresolvedCount
            + " unsupported=" + c.unsupportedCount + " withheld=" + (c.withheldResolvedCount ?? 0)
            + " gaps=" + c.gapCount + " conflicts=" + c.conflictingCandidateCount);
    }
    if (evidenceSummary) {
        const e = evidenceSummary;
        output.push("Calls=" + e.callEdgeCount + " inboundOwners=" + e.inboundCallerOwnerCount
            + " exactRefs=" + e.exactReferenceCount + " resolvedTargetRefs=" + e.resolvedExactTargetReferenceCount
            + " refOnlyOwners=" + e.referenceOnlyOwnerCount + " ownerless=" + e.ownerlessResolvedExactTargetReferenceCount
            + " ambiguous=" + e.ambiguousTargetReferenceCount + " unresolved=" + e.unresolvedTargetReferenceCount
            + " observed=" + e.sourceReferenceCount + " tests=" + e.testReferenceCount);
        if (e.availableKinds.length) output.push("evidence.kind=" + e.availableKinds.join("|"));
    }
    output.push(...details({ notes, publication: navigationAuthority?.publicationId,
        builtAt: graph?.builtAt, registryBuiltAt: graph?.registryBuiltAt, ...rest }));
    return output.join("\n");
}

interface DiscoveryRow {
    file: string;
    span?: {startLine: number; endLine?: number};
    symbolLabel?: string;
    symbolId?: string;
    label?: string;
    owningSymbol?: DiscoveryRow;
    occurrenceKind?: string;
    lineText?: string;
    evidenceClass?: string;
    sourceState?: string;
    callerCount?: number;
    outgoingCallCount?: number;
    matchedText?: string;
    impactClass?: string;
    distance?: number;
    seedSymbolId?: string;
    kind?: string;
    targetProofBacked?: boolean;
    area?: string;
    fileCount?: number;
    symbolCount?: number;
    from?: string;
    to?: string;
    calls?: number;
    imports?: number;
}

function location(row: DiscoveryRow): string {
    return label(row.file ?? "") + (row.span?.startLine ? ":" + row.span.startLine : "");
}

function owner(row: DiscoveryRow): string {
    return location(row) + " " + label(row.symbolLabel ?? row.label ?? "") + (row.symbolId ? " [" + row.symbolId + "]" : "");
}

function appendArchitecture(out: string[], meta: Record<string, unknown>) {
    const counts = (r: {calls: number; imports: number}) => " calls=" + r.calls + " imports=" + r.imports;
    const graph = meta as unknown as Partial<import("./architecture-overview.js").ArchitectureOverviewResult>;
    for (const key of ["fanIn", "fanOut"] as const) {
        for (const row of graph[key] ?? []) out.push(key + " " + label(row.area) + counts(row));
        delete meta[key];
    }
    for (const cycle of graph.cycles ?? []) out.push("Cycle " + cycle.areas.map(label).join(", ") + " edges=" + cycle.boundaryEdgeCount);
    delete meta.cycles;
    if (graph.packageArchitecture) {
        const {packages, boundaries, fanIn, fanOut, cycles, ...summary} = graph.packageArchitecture;
        const root = (value: string | null) => label(value ?? "(unowned)");
        for (const pkg of packages ?? []) out.push("Package " + root(pkg.packageRoot) + " " + label(pkg.name ?? "")
            + " files=" + pkg.fileCount + " symbols=" + pkg.symbolCount);
        for (const row of boundaries ?? []) out.push(root(row.fromPackageRoot) + " -> " + root(row.toPackageRoot) + counts(row));
        for (const row of fanIn ?? []) out.push("Package fanIn " + root(row.packageRoot) + counts(row));
        for (const row of fanOut ?? []) out.push("Package fanOut " + root(row.packageRoot) + counts(row));
        for (const cycle of cycles ?? []) out.push("Package cycle " + cycle.packageRoots.map(root).join(", ") + " edges=" + cycle.boundaryEdgeCount);
        meta.packageArchitecture = summary;
    }
    function compact(value: unknown): string {
        if (Array.isArray(value)) return value.map(compact).join(" | ");
        if (!value || typeof value !== "object") return label(String(value));
        return Object.entries(value).map(([key, item]) => key + "=" + compact(item)).join(" ");
    }
    for (const key of ["coverage", "resolutionCoverage", "relationshipEvidence", "packageArchitecture", "pathScope"]) {
        if (meta[key]) out.push(key + " " + compact(meta[key]));
        delete meta[key];
    }
}

// Keep warnings, cursors, revision and coverage even when the compact view omits detailed evidence.
export function renderDiscoveryText(name: string, payload: Record<string, unknown>): string | undefined {
    if (typeof payload?.status !== "string") return;
    const {status, ...meta} = payload;
    const out = [name + " " + status];
    function section(key: string, title: string, render: (row: DiscoveryRow) => string) {
        const rows = meta[key];
        if (!Array.isArray(rows)) return;
        delete meta[key];
        out.push(title + " (" + rows.length + ")", ...rows.map(render));
    }
    if (status !== "ok") {
        section("candidates", "Candidates", owner);
        return [...out, ...details(meta)].join("\n");
    }
    function testCandidate(row: DiscoveryRow) {
        return owner(row) + (row.sourceState ? " " + row.sourceState : "")
            + (row.evidenceClass ? " " + row.evidenceClass : "")
            + (row.seedSymbolId ? " seed=" + row.seedSymbolId : "");
    }
    switch (name) {
        case "find_references":
            section("references", "References", r => location(r) + " " + label(r.lineText?.trim() ?? r.matchedText ?? "")
                + " [" + r.occurrenceKind + (r.evidenceClass ? " " + r.evidenceClass : "")
                + (r.owningSymbol ? " in " + label(r.owningSymbol.symbolLabel ?? "") : "") + "]");
            break;
        case "detect_changes":
            section("seeds", "Edited", owner);
            section("impacted", "Callers", r => owner(r) + " " + r.impactClass + " depth=" + r.distance
                + " " + r.evidenceClass + " seed=" + r.seedSymbolId);
            section("directSeedTestReferences", "Candidate tests", testCandidate);
            section("indirectTestReferences", "Indirect test candidates", testCandidate);
            break;
        case "architecture_overview":
            if (Array.isArray(meta.files)) {
                out.push(...meta.files.map(file => label(String(file))));
                delete meta.files;
                break;
            }
            section("areas", "Areas", r => label(r.area ?? "") + " files=" + r.fileCount + " symbols=" + r.symbolCount);
            section("boundaries", "Boundaries", r => label(r.from ?? "") + " -> " + label(r.to ?? "")
                + " calls=" + r.calls + " imports=" + r.imports);
            section("hotspots", "Hotspots", r => owner(r) + " callers=" + r.callerCount);
            section("entryCandidates", "Entry candidates", r => owner(r) + " outgoing=" + r.outgoingCallCount);
            appendArchitecture(out, meta);
            break;
        case "trace_path": {
            const trace = meta.shortestPath as {nodes: DiscoveryRow[]; edges: DiscoveryRow[]} | null;
            if (trace) {
                delete meta.shortestPath;
                trace.nodes.forEach((node, i) => {
                    const edge = trace.edges[i - 1];
                    out.push((edge ? edge.kind + (edge.targetProofBacked === false ? " (unverified)" : "") + " -> " : "") + owner(node));
                });
            }
            break;
        }
        default: return;
    }
    return [...out, ...details(meta)].join("\n");
}
