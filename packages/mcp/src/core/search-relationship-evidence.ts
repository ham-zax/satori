import path from "node:path";
import {
    compareContractStrings,
    getGraphNeighbors,
    getRelationshipsForSymbol,
    isTestOrFixturePath,
    type JsonNavigationStore,
    type RelationshipRecord,
    type SymbolRecord,
    type SymbolRegistry,
} from "@satori-code/core";
import { readCurrentSourceEvidence, type CurrentSourceEvidence } from "./current-source-symbols.js";
import type {
    CallGraphDirection,
    CallGraphEdgeResult,
    CallGraphNodeResult,
    CallGraphTestReferenceResult,
    CallGraphTestSiteProvenance,
    SearchGroupedResponseEnvelope,
    SearchRelationshipCoverage,
} from "./search-types.js";

const MAX_TEST_CALLER_EDGES_FOR_PRODUCTION_TARGET = 3;
const MAX_ATTACHED_CALLERS_SINGLE_DIR = 16;
const MAX_ATTACHED_CALLERS_BOTH_DIR = 12;
const MAX_ATTACHED_CALLEES = 24;
const MAX_ATTACHED_TEST_REFERENCES = 6;

const CALLABLE_SYMBOL_KINDS = new Set([
    "function",
    "method",
    "class",
    "constructor",
    "arrow_function",
    "function_declaration",
    "method_definition",
]);

export function isRelationshipEligibleSymbolKind(kind: string | undefined): boolean {
    return typeof kind === "string" && CALLABLE_SYMBOL_KINDS.has(kind.toLowerCase());
}

export interface SearchRelationshipEvidenceAttachment {
    target: {
        file: string;
        symbolId: string;
        span: { startLine: number; endLine: number };
    };
    direction: CallGraphDirection;
    nodes: CallGraphNodeResult[];
    edges: CallGraphEdgeResult[];
    testReferences?: CallGraphTestReferenceResult[];
    coverage: SearchRelationshipCoverage;
}

export interface FastReferencePeersResult {
    peerSymbols: SymbolRecord[];
    neighbors: Extract<Awaited<ReturnType<typeof getGraphNeighbors>>, { status: "ok" }>;
    testRecords: RelationshipRecord[];
}

function normalizeRel(file: string): string {
    return file.replace(/\\/g, "/").replace(/^\/+/, "");
}

function mapConfidenceScore(confidence: RelationshipRecord["confidence"]): number {
    switch (confidence) {
        case "high":
            return 0.95;
        case "medium":
            return 0.65;
        case "low":
        default:
            return 0.35;
    }
}

function toNode(symbol: SymbolRecord, fresh = false): CallGraphNodeResult {
    return {
        symbolId: symbol.symbolInstanceId,
        symbolLabel: symbol.label || symbol.qualifiedName || symbol.name,
        file: symbol.file,
        language: symbol.language,
        span: { startLine: symbol.span.startLine, endLine: symbol.span.endLine },
        ...(fresh ? { freshness: { sourceState: "fresh" as const } } : {}),
    };
}

function compareNodes(a: CallGraphNodeResult, b: CallGraphNodeResult): number {
    return compareContractStrings(a.file, b.file)
        || (a.span.startLine - b.span.startLine)
        || compareContractStrings(a.symbolLabel ?? "", b.symbolLabel ?? "")
        || compareContractStrings(a.symbolId, b.symbolId);
}

function compareEdges(a: CallGraphEdgeResult, b: CallGraphEdgeResult): number {
    return compareContractStrings(a.srcSymbolId, b.srcSymbolId)
        || compareContractStrings(a.dstSymbolId, b.dstSymbolId)
        || compareContractStrings(a.kind, b.kind)
        || compareContractStrings(a.site.file, b.site.file)
        || (a.site.startLine - b.site.startLine);
}

function compareTestReferences(a: CallGraphTestReferenceResult, b: CallGraphTestReferenceResult): number {
    return compareContractStrings(a.file, b.file)
        || (a.span.startLine - b.span.startLine)
        || compareContractStrings(a.symbolLabel ?? "", b.symbolLabel ?? "")
        || compareContractStrings(a.symbolId, b.symbolId)
        || compareContractStrings(a.targetSymbolId, b.targetSymbolId)
        || compareContractStrings(a.site.file, b.site.file)
        || (a.site.startLine - b.site.startLine);
}

/**
 * Single authorized 1-hop lookup for `route.kind === "references"`.
 * Preserves the exact ordered `peerSymbols` of `RelationshipBackedCallGraph.build`
 * while avoiding resolution-shard reads when equivalence holds. Falls back (`null`)
 * when navigation is not ok or when Python suppressed low-confidence edges require
 * source-backed dynamic fallback.
 */
export async function queryFastReferencePeers(input: {
    codebaseRoot: string;
    publicationId: string;
    navigationRoot: string;
    registry: SymbolRegistry;
    registryManifestHash: string;
    navigationStore: JsonNavigationStore;
    targetSymbol: SymbolRecord;
    direction: CallGraphDirection;
    limit: number;
    filterSymbol: (symbol: SymbolRecord) => boolean;
    testSeeking?: boolean;
}): Promise<FastReferencePeersResult | null> {
    const effectiveMaxTestCallers = !isTestOrFixturePath(input.targetSymbol.file)
        ? MAX_TEST_CALLER_EDGES_FOR_PRODUCTION_TARGET
        : undefined;
    const neighbors = await getGraphNeighbors({
        normalizedRootPath: input.codebaseRoot,
        publicationId: input.publicationId,
        navigationRoot: input.navigationRoot,
        expectedSymbolRegistryManifestHash: input.registryManifestHash,
        navigationStore: input.navigationStore,
        symbolInstanceId: input.targetSymbol.symbolInstanceId,
        depth: 1,
        direction: input.direction,
        allowedTypes: ["CALLS"],
        ...(effectiveMaxTestCallers !== undefined ? { maxTestCallers: effectiveMaxTestCallers } : {}),
        limit: input.limit,
    });
    if (neighbors.status !== "ok") {
        return null;
    }

    // Preserve Python source-backed dynamic fallback parity when suppressed edges exist.
    if (input.targetSymbol.language === "python" && neighbors.suppressedLowConfidenceRecords.length > 0) {
        return null;
    }

    const targetId = input.targetSymbol.symbolInstanceId;
    const peerIds = new Set<string>();
    for (const record of neighbors.records) {
        if ((input.direction === "callers" || input.direction === "both")
            && record.targetInstanceId === targetId && record.sourceInstanceId) {
            peerIds.add(record.sourceInstanceId);
        }
        if ((input.direction === "callees" || input.direction === "both")
            && record.sourceInstanceId === targetId && record.targetInstanceId) {
            peerIds.add(record.targetInstanceId);
        }
    }

    const sortedNodes = neighbors.visitedSymbolInstanceIds
        .map((id) => (id === targetId ? input.targetSymbol : input.registry.symbolsByInstanceId.get(id)))
        .filter((symbol): symbol is SymbolRecord => Boolean(symbol))
        .map((symbol) => toNode(symbol))
        .sort(compareNodes);
    const peerSymbols = sortedNodes.flatMap((node) => {
        if (!peerIds.has(node.symbolId)) return [];
        const symbol = input.registry.symbolsByInstanceId.get(node.symbolId);
        return symbol && input.filterSymbol(symbol) ? [symbol] : [];
    });

    let testRecords: RelationshipRecord[] = [];
    if (input.testSeeking && input.direction !== "callees") {
        const testRel = await getRelationshipsForSymbol({
            normalizedRootPath: input.codebaseRoot,
            publicationId: input.publicationId,
            navigationRoot: input.navigationRoot,
            expectedSymbolRegistryManifestHash: input.registryManifestHash,
            navigationStore: input.navigationStore,
            targetInstanceId: targetId,
            direction: "callers",
            types: ["TESTS"],
        });
        if (testRel.status !== "ok") {
            return null;
        }
        testRecords = testRel.records;
    }

    return { peerSymbols, neighbors, testRecords };
}

/**
 * Direct 1-hop relationship lookup for explicit relationship/test queries
 * that did not already obtain `neighbors` from `queryFastReferencePeers`.
 * Never called for bare identifier or non-relationship queries.
 */
export async function queryExplicitSearchRelationships(input: {
    codebaseRoot: string;
    publicationId: string;
    navigationRoot: string;
    registry: SymbolRegistry;
    registryManifestHash: string;
    navigationStore: JsonNavigationStore;
    targetSymbol: SymbolRecord;
    direction: CallGraphDirection;
    testSeeking: boolean;
    dirtyFiles?: ReadonlySet<string>;
    filterSymbol?: (symbol: SymbolRecord) => boolean;
    isPublishedSource: (symbol: SymbolRecord) => boolean;
    validatePreparedAuthority?: () => Promise<boolean>;
    readSourceEvidence?: (relativeFile: string) => Promise<CurrentSourceEvidence | undefined>;
}): Promise<SearchRelationshipEvidenceAttachment | undefined> {
    const targetFile = normalizeRel(input.targetSymbol.file);
    if (input.dirtyFiles?.has(targetFile) || !input.isPublishedSource(input.targetSymbol)) {
        return undefined;
    }
    const maxTestCallers = !isTestOrFixturePath(input.targetSymbol.file)
        ? (input.testSeeking ? MAX_ATTACHED_TEST_REFERENCES : MAX_TEST_CALLER_EDGES_FOR_PRODUCTION_TARGET)
        : undefined;
    const neighbors = await getGraphNeighbors({
        normalizedRootPath: input.codebaseRoot,
        publicationId: input.publicationId,
        navigationRoot: input.navigationRoot,
        expectedSymbolRegistryManifestHash: input.registryManifestHash,
        navigationStore: input.navigationStore,
        symbolInstanceId: input.targetSymbol.symbolInstanceId,
        depth: 1,
        direction: input.direction,
        allowedTypes: ["CALLS"],
        ...(maxTestCallers !== undefined ? { maxTestCallers } : {}),
        limit: 64,
    });
    if (neighbors.status !== "ok") {
        return undefined;
    }
    if (input.targetSymbol.language === "python" && neighbors.suppressedLowConfidenceRecords.length > 0) {
        return undefined;
    }

    let testRecords: RelationshipRecord[] = [];
    if (input.testSeeking && input.direction !== "callees") {
        const testRel = await getRelationshipsForSymbol({
            normalizedRootPath: input.codebaseRoot,
            publicationId: input.publicationId,
            navigationRoot: input.navigationRoot,
            expectedSymbolRegistryManifestHash: input.registryManifestHash,
            navigationStore: input.navigationStore,
            targetInstanceId: input.targetSymbol.symbolInstanceId,
            direction: "callers",
            types: ["TESTS"],
        });
        if (testRel.status !== "ok") {
            return undefined;
        }
        testRecords = testRel.records;
    }

    return buildVerifiedRelationshipAttachment({
        codebaseRoot: input.codebaseRoot,
        targetSymbol: input.targetSymbol,
        registry: input.registry,
        neighbors,
        direction: input.direction,
        dirtyFiles: input.dirtyFiles,
        testRecords,
        filterSymbol: input.filterSymbol,
        isPublishedSource: input.isPublishedSource,
        validatePreparedAuthority: input.validatePreparedAuthority,
        readSourceEvidence: input.readSourceEvidence,
    });
}

export async function buildVerifiedRelationshipAttachment(input: {
    codebaseRoot: string;
    targetSymbol: SymbolRecord;
    registry: SymbolRegistry;
    neighbors: Extract<Awaited<ReturnType<typeof getGraphNeighbors>>, { status: "ok" }>;
    direction: CallGraphDirection;
    dirtyFiles?: ReadonlySet<string>;
    testRecords: readonly RelationshipRecord[];
    filterSymbol?: (symbol: SymbolRecord) => boolean;
    isPublishedSource: (symbol: SymbolRecord) => boolean;
    validatePreparedAuthority?: () => Promise<boolean>;
    readSourceEvidence?: (relativeFile: string) => Promise<CurrentSourceEvidence | undefined>;
}): Promise<SearchRelationshipEvidenceAttachment | undefined> {
    const target = input.targetSymbol;
    const targetId = target.symbolInstanceId;
    const targetFile = normalizeRel(target.file);
    if (
        input.dirtyFiles?.has(targetFile)
        || !input.isPublishedSource(target)
        || !/^[a-f0-9]{64}$/.test(target.fileHash)
    ) {
        return undefined;
    }

    const readEvidence = input.readSourceEvidence ?? ((relativeFile: string) => (
        readCurrentSourceEvidence(input.codebaseRoot, relativeFile, {
            validatePreparedAuthority: input.validatePreparedAuthority,
        })
    ));

    // Verify target on-disk freshness first; a mutated or unreadable target abstains completely.
    const targetEvidence = await readEvidence(target.file);
    if (!targetEvidence || targetEvidence.observedHash !== target.fileHash) {
        return undefined;
    }

    type EdgeEntry = {
        record: RelationshipRecord;
        peer: SymbolRecord;
        siteFile: string;
        siteLine: number;
        siteEndLine?: number;
        siteProvenance: CallGraphTestSiteProvenance;
        isTest: boolean;
        isCrossFile: boolean;
    };

    const callerEntries: EdgeEntry[] = [];
    const calleeEntries: EdgeEntry[] = [];
    const seenCallerKeys = new Set<string>();
    const seenCalleeKeys = new Set<string>();
    let dirtyPeersOmitted = 0;
    let scopeFilteredOmitted = 0;

    for (const record of input.neighbors.records) {
        if (!record.sourceInstanceId || !record.targetInstanceId) continue;
        const isCaller = (input.direction === "callers" || input.direction === "both")
            && record.targetInstanceId === targetId;
        const isCallee = (input.direction === "callees" || input.direction === "both")
            && record.sourceInstanceId === targetId;
        if (!isCaller && !isCallee) continue;

        const src = record.sourceInstanceId === targetId
            ? target
            : input.registry.symbolsByInstanceId.get(record.sourceInstanceId);
        const dst = record.targetInstanceId === targetId
            ? target
            : input.registry.symbolsByInstanceId.get(record.targetInstanceId);
        if (!src || !dst) continue;

        const siteFile = normalizeRel(record.file);
        const hasRecordedSite = typeof record.span?.startLine === "number" && record.span.startLine > 0;
        const siteLine = hasRecordedSite ? record.span!.startLine : src.span.startLine;
        const siteEndLine = hasRecordedSite && record.span?.endLine ? record.span.endLine : undefined;
        const siteProvenance: CallGraphTestSiteProvenance = hasRecordedSite
            ? "recorded_call_site"
            : "symbol_start_fallback";

        if (isCaller) {
            const peerFile = normalizeRel(src.file);
            if (input.filterSymbol && !input.filterSymbol(src)) {
                scopeFilteredOmitted += 1;
                continue;
            }
            if (
                input.dirtyFiles?.has(siteFile)
                || input.dirtyFiles?.has(peerFile)
                || !input.isPublishedSource(src)
            ) {
                dirtyPeersOmitted += 1;
                continue;
            }
            const dedupeKey = `${src.symbolInstanceId}\0${siteFile}\0${siteLine}`;
            if (!seenCallerKeys.has(dedupeKey)) {
                seenCallerKeys.add(dedupeKey);
                callerEntries.push({
                    record,
                    peer: src,
                    siteFile,
                    siteLine,
                    ...(siteEndLine !== undefined ? { siteEndLine } : {}),
                    siteProvenance,
                    isTest: isTestOrFixturePath(src.file),
                    isCrossFile: peerFile !== targetFile,
                });
            }
        }
        if (isCallee) {
            const peerFile = normalizeRel(dst.file);
            if (input.filterSymbol && !input.filterSymbol(dst)) {
                scopeFilteredOmitted += 1;
                continue;
            }
            if (
                input.dirtyFiles?.has(siteFile)
                || input.dirtyFiles?.has(peerFile)
                || !input.isPublishedSource(dst)
            ) {
                dirtyPeersOmitted += 1;
                continue;
            }
            const dedupeKey = `${dst.symbolInstanceId}\0${siteFile}\0${siteLine}`;
            if (!seenCalleeKeys.has(dedupeKey)) {
                seenCalleeKeys.add(dedupeKey);
                calleeEntries.push({
                    record,
                    peer: dst,
                    siteFile,
                    siteLine,
                    ...(siteEndLine !== undefined ? { siteEndLine } : {}),
                    siteProvenance,
                    isTest: isTestOrFixturePath(dst.file),
                    isCrossFile: peerFile !== targetFile,
                });
            }
        }
    }

    // Prioritize production before tests and cross-file before same-file before applying caps.
    const rankEntriesForSelection = (list: EdgeEntry[]) => list.sort((a, b) => (
        Number(a.isTest) - Number(b.isTest)
        || Number(!a.isCrossFile) - Number(!b.isCrossFile)
        || compareContractStrings(a.peer.file, b.peer.file)
        || (a.siteLine - b.siteLine)
        || compareContractStrings(a.peer.symbolInstanceId, b.peer.symbolInstanceId)
    ));
    rankEntriesForSelection(callerEntries);
    rankEntriesForSelection(calleeEntries);

    const maxCallers = input.direction === "callers"
        ? MAX_ATTACHED_CALLERS_SINGLE_DIR
        : MAX_ATTACHED_CALLERS_BOTH_DIR;
    let selectedCallers = callerEntries.slice(0, maxCallers);
    let selectedCallees = calleeEntries.slice(0, MAX_ATTACHED_CALLEES);

    type TestEntry = {
        peer: SymbolRecord;
        siteFile: string;
        siteLine: number;
        siteEndLine?: number;
        siteProvenance: CallGraphTestSiteProvenance;
        record: RelationshipRecord;
    };
    const testEntries: TestEntry[] = [];
    const seenTests = new Set<string>();
    for (const record of input.testRecords) {
        if (record.type !== "TESTS" || !record.sourceInstanceId || record.targetInstanceId !== targetId) {
            continue;
        }
        const peer = input.registry.symbolsByInstanceId.get(record.sourceInstanceId);
        if (!peer) continue;
        if (input.filterSymbol && !input.filterSymbol(peer)) {
            scopeFilteredOmitted += 1;
            continue;
        }
        const siteFile = normalizeRel(record.file);
        const peerFile = normalizeRel(peer.file);
        if (
            input.dirtyFiles?.has(siteFile)
            || input.dirtyFiles?.has(peerFile)
            || !input.isPublishedSource(peer)
        ) {
            dirtyPeersOmitted += 1;
            continue;
        }
        const hasRecordedSite = typeof record.span?.startLine === "number" && record.span.startLine > 0;
        const siteLine = hasRecordedSite ? record.span!.startLine : peer.span.startLine;
        const siteEndLine = hasRecordedSite && record.span?.endLine ? record.span.endLine : undefined;
        const key = `${peer.symbolInstanceId}\0${siteFile}\0${siteLine}`;
        if (seenTests.has(key)) continue;
        seenTests.add(key);
        testEntries.push({
            peer,
            siteFile,
            siteLine,
            ...(siteEndLine !== undefined ? { siteEndLine } : {}),
            siteProvenance: hasRecordedSite ? "recorded_call_site" : "symbol_start_fallback",
            record,
        });
    }
    testEntries.sort((a, b) => (
        compareContractStrings(a.peer.file, b.peer.file)
        || (a.peer.span.startLine - b.peer.span.startLine)
        || (a.siteLine - b.siteLine)
        || compareContractStrings(a.peer.symbolInstanceId, b.peer.symbolInstanceId)
    ));
    let selectedTests = testEntries.slice(0, MAX_ATTACHED_TEST_REFERENCES);

    // Verify on-disk freshness for every selected non-target peer/site file so stale
    // endpoints are omitted even when freshness checks were skipped recently.
    const manifestHashByFile = new Map<string, string>(
        (input.registry.manifest.files ?? []).map((entry) => [normalizeRel(entry.path), entry.hash]),
    );
    const fileExpectedHash = new Map<string, string>();
    const registerFile = (relFile: string, hash?: string) => {
        if (relFile === targetFile || fileExpectedHash.has(relFile)) return;
        const expected = hash ?? manifestHashByFile.get(relFile) ?? "";
        fileExpectedHash.set(relFile, expected);
    };
    for (const entry of selectedCallers) {
        registerFile(normalizeRel(entry.peer.file), entry.peer.fileHash);
        registerFile(entry.siteFile);
    }
    for (const entry of selectedCallees) {
        registerFile(normalizeRel(entry.peer.file), entry.peer.fileHash);
        registerFile(entry.siteFile);
    }
    for (const entry of selectedTests) {
        registerFile(normalizeRel(entry.peer.file), entry.peer.fileHash);
        registerFile(entry.siteFile);
    }

    const onDiskDirtyFiles = new Set<string>();
    if (fileExpectedHash.size > 0) {
        await Promise.all([...fileExpectedHash.entries()].map(async ([relFile, expectedHash]) => {
            if (!/^[a-f0-9]{64}$/.test(expectedHash)) {
                onDiskDirtyFiles.add(relFile);
                return;
            }
            const evidence = await readEvidence(relFile);
            if (!evidence || evidence.observedHash !== expectedHash) {
                onDiskDirtyFiles.add(relFile);
            }
        }));
    }

    if (onDiskDirtyFiles.size > 0) {
        const keepEntry = (entry: { peer: SymbolRecord; siteFile: string }) => {
            const clean = !onDiskDirtyFiles.has(normalizeRel(entry.peer.file))
                && !onDiskDirtyFiles.has(entry.siteFile);
            if (!clean) dirtyPeersOmitted += 1;
            return clean;
        };
        selectedCallers = selectedCallers.filter(keepEntry);
        selectedCallees = selectedCallees.filter(keepEntry);
        selectedTests = selectedTests.filter(keepEntry);
    }

    if (
        selectedCallers.length === 0
        && selectedCallees.length === 0
        && selectedTests.length === 0
    ) {
        return undefined;
    }

    const nodeMap = new Map<string, CallGraphNodeResult>([[targetId, toNode(target, true)]]);
    const edges: CallGraphEdgeResult[] = [];
    const buildEdge = (
        srcSymbolId: string,
        dstSymbolId: string,
        entry: EdgeEntry,
    ): CallGraphEdgeResult => ({
        srcSymbolId,
        dstSymbolId,
        kind: "call",
        site: {
            file: entry.record.file,
            startLine: entry.siteLine,
            ...(entry.siteEndLine !== undefined ? { endLine: entry.siteEndLine } : {}),
        },
        siteProvenance: entry.siteProvenance,
        confidence: mapConfidenceScore(entry.record.confidence),
        strategy: entry.record.strategy ?? (
            entry.record.resolutionAuthority === "direct_binding"
            || entry.record.resolutionAuthority === "origin_flow"
                ? "rule"
                : "heuristic"
        ),
        ...(entry.record.resolutionAuthority ? { resolutionAuthority: entry.record.resolutionAuthority } : {}),
    });

    for (const entry of selectedCallers) {
        nodeMap.set(entry.peer.symbolInstanceId, toNode(entry.peer, true));
        edges.push(buildEdge(entry.peer.symbolInstanceId, targetId, entry));
    }
    for (const entry of selectedCallees) {
        nodeMap.set(entry.peer.symbolInstanceId, toNode(entry.peer, true));
        edges.push(buildEdge(targetId, entry.peer.symbolInstanceId, entry));
    }

    const testReferences: CallGraphTestReferenceResult[] = selectedTests.map((entry) => ({
        file: entry.peer.file,
        symbolId: entry.peer.symbolInstanceId,
        symbolLabel: entry.peer.label,
        span: {
            startLine: entry.peer.span.startLine,
            endLine: entry.peer.span.endLine,
        },
        site: {
            file: entry.record.file,
            startLine: entry.siteLine,
            ...(entry.siteEndLine !== undefined ? { endLine: entry.siteEndLine } : {}),
        },
        siteProvenance: entry.siteProvenance,
        targetSymbolId: targetId,
        kind: "call" as const,
        confidence: mapConfidenceScore(entry.record.confidence),
    })).sort(compareTestReferences);

    const suppressedLowConfidence = input.neighbors.suppressedLowConfidenceRecords.length;
    const warnings = [...input.neighbors.warnings];
    let testCallersOmitted = 0;
    for (const warning of input.neighbors.warnings) {
        const match = /^RELATIONSHIP_TEST_CALLERS_CAPPED:(\d+)$/.exec(warning);
        if (match) testCallersOmitted += Number.parseInt(match[1], 10);
    }
    if (dirtyPeersOmitted > 0) {
        warnings.push("RELATIONSHIP_DIRTY_PEERS_OMITTED");
    }
    const providerCoverage = input.neighbors.manifest.providerCoverage ?? [];
    const skippedSourceFiles = providerCoverage
        .filter((coverage) => coverage.language === target.language)
        .flatMap((coverage) => coverage.skippedFiles ?? []);
    if ((input.direction === "callees" || input.direction === "both")
        && skippedSourceFiles.some((file) => file.path === target.file)) {
        warnings.push("CALL_GRAPH_SOURCE_FILE_UNANALYZED");
    }
    if ((input.direction === "callers" || input.direction === "both") && skippedSourceFiles.length > 0) {
        warnings.push("CALL_GRAPH_INBOUND_UNANALYZED_FILES");
    }
    const partialSourceFiles = providerCoverage
        .filter((coverage) => coverage.language === target.language)
        .flatMap((coverage) => coverage.partialFiles ?? []);
    if ((input.direction === "callees" || input.direction === "both")
        && partialSourceFiles.some((file) => file.path === target.file)) {
        warnings.push("CALL_GRAPH_SOURCE_FILE_PARTIAL");
    }
    if ((input.direction === "callers" || input.direction === "both") && partialSourceFiles.length > 0) {
        warnings.push("CALL_GRAPH_INBOUND_PARTIAL_FILES");
    }
    const uniqueWarnings = [...new Set(warnings)].sort(compareContractStrings);

    const truncated = testCallersOmitted > 0
        || callerEntries.length > selectedCallers.length
        || calleeEntries.length > selectedCallees.length
        || testEntries.length > selectedTests.length
        || uniqueWarnings.includes("RELATIONSHIP_TRAVERSAL_LIMIT_REACHED")
        || uniqueWarnings.includes("RELATIONSHIP_TRAVERSAL_TRUNCATED");

    const coverage: SearchRelationshipCoverage = {
        authority: "publication_graph_1hop",
        targetSymbolId: targetId,
        direction: input.direction,
        freshness: dirtyPeersOmitted > 0 ? "partial_dirty_omitted" : "verified",
        exhaustive: false,
        counts: {
            totalCallers: callerEntries.length + testCallersOmitted,
            totalCallees: calleeEntries.length,
            returnedCallers: selectedCallers.length,
            returnedCallees: selectedCallees.length,
            ...(testReferences.length > 0 ? { returnedTestReferences: testReferences.length } : {}),
            ...(testCallersOmitted > 0 ? { testCallersOmitted } : {}),
            ...(dirtyPeersOmitted > 0 ? { dirtyPeersOmitted } : {}),
            ...(scopeFilteredOmitted > 0 ? { scopeFilteredOmitted } : {}),
            ...(suppressedLowConfidence > 0 ? { suppressedLowConfidence } : {}),
            truncated,
        },
        ...(uniqueWarnings.length > 0 ? { warnings: uniqueWarnings } : {}),
    };

    return {
        target: {
            file: target.file,
            symbolId: targetId,
            span: { startLine: target.span.startLine, endLine: target.span.endLine },
        },
        direction: input.direction,
        nodes: [...nodeMap.values()].sort(compareNodes),
        edges: edges.sort(compareEdges),
        ...(testReferences.length > 0 ? { testReferences } : {}),
        coverage,
    };
}

export function attachSearchRelationshipEvidence(input: {
    envelope: SearchGroupedResponseEnvelope;
    attachment: SearchRelationshipEvidenceAttachment | undefined;
    maxResponseBytes: number;
}): SearchGroupedResponseEnvelope {
    const { envelope, attachment, maxResponseBytes } = input;
    if (!attachment || envelope.status !== "ok" || envelope.results.length === 0) {
        return envelope;
    }

    // Never attach optional relationship bytes onto a truncated inline target body.
    const topTarget = envelope.results[0];
    if (
        topTarget?.target.symbolId === attachment.target.symbolId
        && (envelope.hydratedExactSource?.truncated === true || topTarget.sourceExcerpt?.truncated === true)
    ) {
        return envelope;
    }

    let candidate: SearchGroupedResponseEnvelope = {
        ...envelope,
        nodes: attachment.nodes,
        edges: attachment.edges,
        ...(attachment.testReferences && attachment.testReferences.length > 0
            ? { testReferences: attachment.testReferences }
            : {}),
        hints: {
            ...envelope.hints,
            version: 1 as const,
            relationshipCoverage: attachment.coverage,
        },
    };

    const counts = attachment.coverage.counts;
    const hasCoverageWarning = (attachment.coverage.warnings ?? []).some((warning) => (
        warning.includes("UNANALYZED")
        || warning.includes("PARTIAL")
        || warning.includes("TRUNCATED")
        || warning.includes("LIMIT_REACHED")
        || warning.includes("DIRTY_PEERS_OMITTED")
    ));
    const completeOneHop = !counts.truncated
        && !counts.dirtyPeersOmitted
        && !counts.scopeFilteredOmitted
        && !counts.suppressedLowConfidence
        && !hasCoverageWarning;

    const action = candidate.recommendedNextAction;
    const isCallContextOnlyRead = action?.tool === "read_file"
        && typeof action.args?.open_symbol === "object"
        && action.args.open_symbol !== null
        && typeof (action.args.open_symbol as Record<string, unknown>).context === "object"
        && (action.args.open_symbol as Record<string, unknown>).context !== null
        && ((action.args.open_symbol as Record<string, unknown>).context as Record<string, unknown>).preset === "call_context"
        && (((action.args.open_symbol as Record<string, unknown>).context as Record<string, unknown>).include as Record<string, unknown> | undefined)?.source === false;

    if (action?.tool === "call_graph" && completeOneHop) {
        const requestedDirection = typeof action.args?.direction === "string"
            ? action.args.direction
            : "both";
        if (attachment.direction === "both" || attachment.direction === requestedDirection) {
            const next = { ...candidate };
            delete next.recommendedNextAction;
            candidate = next;
        }
    } else if (isCallContextOnlyRead && completeOneHop && attachment.direction === "both") {
        const next = { ...candidate };
        delete next.recommendedNextAction;
        candidate = next;
    } else if (!completeOneHop) {
        const targetIndex = candidate.results.findIndex(
            (result) => result.target.symbolId === attachment.target.symbolId
                && result.target.file === attachment.target.file,
        );
        if (action?.tool === "call_graph") {
            candidate = {
                ...candidate,
                recommendedNextAction: {
                    ...action,
                    reason: "Attached 1-hop relationship evidence is partial, capped, or omitted stale peers; inspect call_graph for full coverage.",
                },
            };
        } else if (!action || isCallContextOnlyRead) {
            candidate = {
                ...candidate,
                recommendedNextAction: {
                    ...(targetIndex >= 0 ? { resultIndex: targetIndex } : {}),
                    tool: "call_graph",
                    args: {
                        path: path.resolve(envelope.codebaseRoot ?? envelope.path),
                        symbolRef: {
                            file: attachment.target.file,
                            symbolId: attachment.target.symbolId,
                            span: attachment.target.span,
                        },
                        direction: attachment.direction,
                    },
                    reason: "Attached 1-hop relationship evidence is partial, capped, or omitted stale peers; inspect call_graph for full coverage.",
                },
            };
        }
    }

    // Optional relationship evidence must yield to source, locators, continuation, and required metadata.
    return Buffer.byteLength(JSON.stringify(candidate), "utf8") <= maxResponseBytes ? candidate : envelope;
}
