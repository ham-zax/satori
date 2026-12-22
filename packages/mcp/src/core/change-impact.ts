import path from "node:path";
import { compareContractStrings } from "@satori-code/core";
import { readBoundedRootSourceText } from "./published-source-reader.js";
import type {
    CallGraphEdgeResult,
    CallGraphResponseEnvelope,
    CallGraphTestReferenceResult,
    CallGraphTestSiteProvenance,
    FileOutlineResponseEnvelope,
    CallGraphNodeResult,
    SearchSpan,
} from "./search-types.js";
import { areaForFile } from "./architecture-overview.js";
import { execReadOnlyGitBuffer, execReadOnlyGitText } from "./read-only-git.js";

/** Maximum serialized detect_changes response size (UTF-8 bytes of the MCP JSON payload). */
export const DETECT_CHANGES_RESPONSE_MAX_UTF8_BYTES = 20 * 1024;
/** Space kept for the `revision` field that withNavigationRevision adds after trimming (two SHA-256 commits fit). */
export const DETECT_CHANGES_REVISION_RESERVED_BYTES = 320;
/** Share of a trimmed response that callers and seeds cannot take from the changed-file list. */
const CHANGED_FILES_RESERVED_BYTES = 3 * 1024;
const CHANGED_FILE_ANALYSIS_LIMIT = 50;

export type ChangeImpactInput = {
    /** Scope of the diff: the root or a directory inside it. */
    path: string;
    /** The indexed root that contains `path`. Every file key is relative to it. */
    codebaseRoot: string;
    baseRef: string;
    depth: number;
    limit: number;
    /** Opt in to persisted TESTS edges targeting impacted callers (indirectTestReferences). */
    includeIndirectTests?: boolean;
};

export type CallerTestReferenceInput = CallGraphTestReferenceResult & {
    sourceState?: "fresh" | "stale" | "missing" | "unknown";
};

export type ChangeImpactPorts = {
    /**
     * `publishedSource` is the base revision's bytes of `file`. The navigation
     * reads use them in place of the edited working-tree bytes and still apply
     * the registry hash check, so they succeed only when those bytes are the
     * published source.
     */
    outline(file: string, publishedSource?: Buffer): Promise<FileOutlineResponseEnvelope>;
    callers(root: string, symbol: CallGraphNodeResult, publishedSource: Buffer | undefined,
        seedIds: readonly string[]): Promise<CallGraphResponseEnvelope>;
    /**
     * Authorized, bounded reader for current-tree leading-trivia classification
     * when `publishedSource` is absent. Returns `undefined` on denial, symlink,
     * size overflow, or concurrent file replacement so classification degrades
     * cleanly without leaking unauthorized bytes.
     */
    readCurrentSource?(file: string, signal?: AbortSignal): Promise<string | undefined>;
    callerTests?(root: string, callerIds: readonly string[]): Promise<{
        status: "ok";
        testReferencesByTarget: ReadonlyMap<string, readonly CallerTestReferenceInput[]>;
        warnings?: readonly string[];
    } | {
        status: "unavailable";
        reason: string;
    }>;
};

type ImpactPathEdge = Readonly<{
    callerSymbolId: string;
    calleeSymbolId: string;
    site: CallGraphEdgeResult["site"];
    strategy: "rule" | "heuristic";
    confidence: number;
    resolutionAuthority?: CallGraphEdgeResult["resolutionAuthority"];
}>;

type ImpactEvidenceClass = "proof_backed" | "heuristic";

type ImpactNode = CallGraphNodeResult & {
    codebaseRoot: string;
    impactClass: "direct" | "transitive";
    evidenceClass: ImpactEvidenceClass;
    distance: number;
    seedSymbolId: string;
    causalPath: ImpactPathEdge[];
};

export type DirectSeedTestReference = {
    seedSymbolId: string;
    file: string;
    symbolId: string;
    symbolLabel?: string;
    span: SearchSpan;
    siteProvenance: CallGraphTestSiteProvenance;
    callSite?: CallGraphTestReferenceResult["site"];
    confidence: number;
};

export type IndirectTestReference = {
    seedSymbolId: string;
    callerSymbolId: string;
    callerFile: string;
    callerSymbolLabel?: string;
    distance: number;
    evidenceClass: ImpactEvidenceClass;
    callerChain: ImpactPathEdge[];
    file: string;
    symbolId: string;
    symbolLabel?: string;
    span: SearchSpan;
    siteProvenance: CallGraphTestSiteProvenance;
    callSite?: CallGraphTestReferenceResult["site"];
    confidence: number;
    sourceState?: "stale" | "unknown";
};

function isProofBackedImpactEdge(edge: ImpactPathEdge): boolean {
    return edge.resolutionAuthority === "direct_binding"
        || edge.resolutionAuthority === "origin_flow";
}

/** Read-only diff -> current-file symbol seeds -> bounded transitive callers. */
export async function detectChangeImpact(input: ChangeImpactInput, ports: ChangeImpactPorts, signal?: AbortSignal) {
    // Navigation reads resolve `file` against the indexed root, so git runs
    // there too and `path` only narrows the diff. One coordinate system keeps
    // diff paths, outline files and publishedSourceByFile keys equal.
    const scope = path.relative(input.codebaseRoot, input.path);
    const scopePathspec = scope === "" ? "." : `:(literal)${scope.split(path.sep).join("/")}`;
    const git = async (args: string[]) => execReadOnlyGitText(input.codebaseRoot, args, { signal });
    // Resolve the revision separately: revision strings never become options
    // or a pathspec. All subsequent operations use the immutable commit ID.
    const baseCommit = (await git(["rev-parse", "--verify", "--end-of-options", `${input.baseRef}^{commit}`])).trim();
    // Rename detection reports a moved file once, under its current path, and
    // its per-file diff below runs against the source path, so a pure move
    // produces no hunks and seeds nothing.
    const nameStatus = (await git(["diff", "--no-ext-diff", "--no-textconv", "--name-status", "-z",
        "--find-renames", "--relative", baseCommit, "--", scopePathspec])).split("\0").filter(Boolean);
    const renamedFrom = new Map<string, string>();
    const changedFiles: string[] = [];
    for (let index = 0; index < nameStatus.length;) {
        const status = nameStatus[index++]!;
        const file = nameStatus[index++]!;
        if (status.startsWith("R")) {
            const renamedTo = nameStatus[index++]!;
            renamedFrom.set(renamedTo, file);
            changedFiles.push(renamedTo);
        } else {
            changedFiles.push(file);
        }
    }
    changedFiles.sort();
    const seeds: Array<CallGraphNodeResult & { codebaseRoot: string }> = [];
    const seedOmittedFiles: Array<{ file: string; omittedSeedCount: number }> = [];
    const unavailableFiles: Array<{ file: string; reason: string }> = [];
    const warnings = new Set<string>(["IMPACT_GRAPH_ADVISORY", "IMPACT_SNAPSHOT_NOT_ATOMIC"]);
    // changedFiles is sorted, so files beyond the limit are its tail and stay named there.
    const analyzedFileCount = Math.min(changedFiles.length, CHANGED_FILE_ANALYSIS_LIMIT);
    let truncated = changedFiles.length > analyzedFileCount;
    if (truncated) warnings.add(`IMPACT_CHANGED_FILES_NOT_ANALYZED:${changedFiles.length - analyzedFileCount}`);
    let seedsDroppedByBudget = false;
    const candidatesByFile: Array<{ file: string; candidates: Array<CallGraphNodeResult & { codebaseRoot: string }> }> = [];
    const publishedSourceByFile = new Map<string, Buffer>();
    for (const file of changedFiles.slice(0, analyzedFileCount)) {
        signal?.throwIfAborted();
        const source = renamedFrom.get(file);
        let outline = await ports.outline(file);
        signal?.throwIfAborted();
        // An edited file's outline is stale until a sync publishes it. When the
        // base revision's bytes are the published bytes (the outline's registry
        // hash check decides), the old side of the diff is in published
        // coordinates and maps to published symbol spans.
        let publishedSource: Buffer | undefined;
        if (outline.status !== "ok" && outline.reason === "stale_symbol_ref" && !source) {
            const baseBytes = await execReadOnlyGitBuffer(input.codebaseRoot, ["show", `${baseCommit}:./${file}`], { signal })
                .then(result => result, () => undefined);
            signal?.throwIfAborted();
            const published = baseBytes && await ports.outline(file, baseBytes);
            signal?.throwIfAborted();
            if (published && published.status === "ok" && published.outline) {
                outline = published;
                publishedSource = baseBytes;
                publishedSourceByFile.set(file, baseBytes);
            }
        }
        if (outline.status !== "ok" || !outline.outline) {
            unavailableFiles.push({ file, reason: outline.reason ?? outline.status });
            continue;
        }
        const diff = await git(["diff", "--no-ext-diff", "--no-textconv", source ? "--find-renames" : "--no-renames",
            "--relative", "--unified=0", baseCommit, "--", ...(source ? [`:(literal)${source}`] : []), `:(literal)${file}`]);
        const ranges = [...diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)].map(match => publishedSource
            ? { start: Number(match[1]), count: match[2] === undefined ? 1 : Number(match[2]) }
            : { start: Number(match[3]), count: match[4] === undefined ? 1 : Number(match[4]) });
        // Hunk-precise seeds: every added or changed line seeds the innermost
        // current symbol containing it, so an edit to a class's own lines seeds
        // the class while an edit inside a member seeds only the member. A pure
        // deletion (+count 0) seeds the innermost symbol enclosing both lines
        // around the deletion point; a deletion at a symbol boundary (e.g. a
        // whole removed function) belongs to no current symbol. Hunks that map
        // to no symbol are disclosed; a file whose hunks seed nothing precise
        // falls back to every symbol in the file.
        const symbols = outline.outline.symbols.filter(symbol => symbol.kind !== "file");
        type OutlineSymbol = (typeof symbols)[number];
        const precise: OutlineSymbol[] = [];
        const preciseIds = new Set<string>();
        const addPrecise = (symbol: OutlineSymbol) => {
            if (preciseIds.has(symbol.symbolId)) return;
            preciseIds.add(symbol.symbolId);
            precise.push(symbol);
        };
        const innermostContaining = (first: number, last: number): OutlineSymbol | undefined => {
            const containing = symbols.filter(symbol => symbol.span.startLine <= first && symbol.span.endLine >= last);
            containing.sort((left, right) =>
                ((left.span.endLine - left.span.startLine) - (right.span.endLine - right.span.startLine))
                || (right.span.startLine - left.span.startLine)
                || compareContractStrings(left.symbolId, right.symbolId));
            return containing[0];
        };
        // Outline spans start at the declaration, so a changed doc comment,
        // decorator, attribute or blank line before a member would otherwise
        // seed the whole enclosing class. Such leading trivia belongs to the
        // declaration it precedes when that declaration starts right after it.
        const sourceText = ranges.some(range => range.count > 0)
            ? (publishedSource?.toString("utf8")
                ?? await (ports.readCurrentSource
                    ? ports.readCurrentSource(file, signal).catch((error) => {
                        if (signal?.aborted) throw error;
                        return undefined;
                    })
                    : readBoundedRootSourceText({ codebaseRoot: input.codebaseRoot, relativeFile: file, signal }))
                ?? "")
            : "";
        const sourceLines = sourceText ? sourceText.split(/\r?\n/) : [];
        const isLeadingTrivia = (line: number) => {
            const text = sourceLines[line - 1]?.trim();
            return text !== undefined && (text === "" || /^(\/\/|\/\*|\*|#(?![\w$])|@)/.test(text));
        };
        const ownerOfLine = (line: number): OutlineSymbol | undefined => {
            const owner = innermostContaining(line, line);
            if (!isLeadingTrivia(line)) return owner;
            let next = line + 1;
            while (next <= sourceLines.length && isLeadingTrivia(next)) next += 1;
            const declared = innermostContaining(next, next);
            return declared && declared.span.startLine === next && declared !== owner
                && (!owner || owner.span.endLine >= declared.span.endLine)
                ? declared
                : owner;
        };
        let unmappedHunk = false;
        for (const range of ranges) {
            if (range.count === 0) {
                const owner = innermostContaining(range.start, range.start + 1);
                if (owner) addPrecise(owner);
                else unmappedHunk = true;
                continue;
            }
            let mapped = false;
            for (let line = range.start; line < range.start + range.count; line += 1) {
                const owner = ownerOfLine(line);
                if (owner) {
                    addPrecise(owner);
                    mapped = true;
                }
            }
            if (!mapped) unmappedHunk = true;
        }
        // A diff without hunks (pure move, mode change) changed no lines to seed.
        const touchesNoSymbol = ranges.length > 0 && precise.length === 0;
        if (unmappedHunk && !touchesNoSymbol) warnings.add("IMPACT_UNMAPPED_HUNKS");
        const bySpanThenId = (left: OutlineSymbol, right: OutlineSymbol) =>
            left.span.startLine - right.span.startLine
            || left.span.endLine - right.span.endLine
            || compareContractStrings(left.symbolId, right.symbolId);
        if (touchesNoSymbol) warnings.add("IMPACT_FILE_LEVEL_SEEDS");
        const fallback = touchesNoSymbol ? symbols.filter(symbol => !preciseIds.has(symbol.symbolId)) : [];
        if (outline.hasMore) truncated = true;
        candidatesByFile.push({ file, candidates: [...[...precise].sort(bySpanThenId), ...fallback.sort(bySpanThenId)]
            .map(symbol => ({ codebaseRoot: outline.path, symbolId: symbol.symbolId,
                file: symbol.file, language: symbol.language, symbolLabel: symbol.symbolLabel, span: symbol.span })) });
    }
    // Fair allocation: deal the 50-seed budget round-robin across files in
    // changedFiles order so one large file cannot starve the other files.
    const allocatedPerFile = candidatesByFile.map(() => 0);
    for (let round = 0; seeds.length < 50; round++) {
        let progressed = false;
        for (const [index, entry] of candidatesByFile.entries()) {
            if (seeds.length >= 50) break;
            const candidate = entry.candidates[round];
            if (!candidate) continue;
            seeds.push(candidate);
            allocatedPerFile[index] = (allocatedPerFile[index] ?? 0) + 1;
            progressed = true;
        }
        if (!progressed) break;
    }
    for (const [index, entry] of candidatesByFile.entries()) {
        const omittedSeedCount = entry.candidates.length - (allocatedPerFile[index] ?? 0);
        if (omittedSeedCount > 0) {
            seedOmittedFiles.push({ file: entry.file, omittedSeedCount });
            seedsDroppedByBudget = true;
        }
    }
    seedOmittedFiles.sort((left, right) => compareContractStrings(left.file, right.file));
    if (seedsDroppedByBudget) truncated = true;
    const seedKeys = new Set(seeds.map(symbol => `${symbol.codebaseRoot}\0${symbol.symbolId}`));
    const impacted = new Map<string, ImpactNode>();
    const bestPathBySeedAndCaller = new Map<string, ImpactNode>();
    const allEligibleCallerIds = new Set<string>();
    const uncertainCallReferences = new Map<string, {
        seedSymbolId: string;
        sourceSymbolId?: string;
        sourceSymbolLabel?: string;
        file: string;
        startLine: number;
        endLine?: number;
        decision: "ambiguous" | "unresolved";
        resolutionAuthority: import("@satori-code/core").ResolutionClaim["resolutionAuthority"];
        construct: import("@satori-code/core").ResolutionCallConstruct;
        providerId: string;
        providerVersion: string;
        calleeText: string;
    }>();
    const directSeedTestReferences = new Map<string, DirectSeedTestReference>();
    const unavailableSeeds: Array<{ symbolId: string; reason: string }> = [];
    const warningCounts = new Map<string, number>();
    const seedIds = seeds.map(seed => seed.symbolId);
    for (const seed of seeds) {
        signal?.throwIfAborted();
        const graph = await ports.callers(seed.codebaseRoot, seed, publishedSourceByFile.get(seed.file), seedIds);
        signal?.throwIfAborted();
        if (graph.status !== "ok") {
            unavailableSeeds.push({ symbolId: seed.symbolId, reason: graph.reason ?? graph.status });
            continue;
        }
        for (const warning of graph.warnings ?? []) {
            // Per-seed count warnings (CODE:N) are summed per code so the
            // response carries one entry per code, not one per seed.
            const counted = /^([A-Z_]+):(\d+)$/.exec(warning);
            if (counted) {
                warningCounts.set(counted[1]!, (warningCounts.get(counted[1]!) ?? 0) + Number(counted[2]));
                continue;
            }
            warnings.add(warning);
            if (warning === "RELATIONSHIP_TRAVERSAL_LIMIT_REACHED" || warning === "RELATIONSHIP_TRAVERSAL_TRUNCATED") truncated = true;
        }
        for (const reference of graph.exactReferences ?? []) {
            if (
                reference.relationship !== "caller"
                || reference.decision === "resolved"
            ) continue;
            const key = [
                seed.symbolId,
                reference.sourceSymbolId ?? "",
                reference.site.file,
                reference.site.startLine,
                reference.decision,
            ].join("\0");
            uncertainCallReferences.set(key, {
                seedSymbolId: seed.symbolId,
                ...(reference.sourceSymbolId ? { sourceSymbolId: reference.sourceSymbolId } : {}),
                ...(reference.sourceSymbolLabel ? { sourceSymbolLabel: reference.sourceSymbolLabel } : {}),
                file: reference.site.file,
                startLine: reference.site.startLine,
                ...(reference.site.endLine !== undefined ? { endLine: reference.site.endLine } : {}),
                decision: reference.decision,
                resolutionAuthority: reference.resolutionAuthority,
                construct: reference.construct,
                providerId: reference.providerId,
                providerVersion: reference.providerVersion,
                calleeText: reference.calleeText,
            });
        }
        for (const reference of graph.testReferences ?? []) {
            const siteProvenance: CallGraphTestSiteProvenance = reference.siteProvenance ?? "symbol_start_fallback";
            const callSite = siteProvenance === "recorded_call_site" && reference.site
                ? {
                    file: reference.site.file,
                    startLine: reference.site.startLine,
                    ...(reference.site.endLine !== undefined ? { endLine: reference.site.endLine } : {}),
                }
                : undefined;
            const key = [
                seed.symbolId,
                reference.symbolId,
                reference.file,
                siteProvenance,
                callSite?.file ?? "",
                callSite ? String(callSite.startLine) : "",
            ].join("\0");
            directSeedTestReferences.set(key, {
                seedSymbolId: seed.symbolId,
                file: reference.file,
                symbolId: reference.symbolId,
                ...(reference.symbolLabel ? { symbolLabel: reference.symbolLabel } : {}),
                span: {
                    startLine: reference.span.startLine,
                    endLine: reference.span.endLine,
                },
                siteProvenance,
                ...(callSite ? { callSite } : {}),
                confidence: reference.confidence,
            });
        }
        const nodesById = new Map(graph.nodes.map((node) => [node.symbolId, node]));
        const incomingByCallee = new Map<string, CallGraphEdgeResult[]>();
        for (const edge of graph.edges) {
            const incoming = incomingByCallee.get(edge.dstSymbolId) ?? [];
            incoming.push(edge);
            incomingByCallee.set(edge.dstSymbolId, incoming);
        }
        for (const incoming of incomingByCallee.values()) {
            incoming.sort((left, right) => (
                compareContractStrings(left.srcSymbolId, right.srcSymbolId)
                || compareContractStrings(left.site.file, right.site.file)
                || left.site.startLine - right.site.startLine
            ));
        }

        const traversalState = new Map<string, {
            distance: number;
            evidenceClass: ImpactEvidenceClass;
        }>([[seed.symbolId, { distance: 0, evidenceClass: "proof_backed" }]]);
        const queue: Array<{
            symbolId: string;
            distance: number;
            path: ImpactPathEdge[];
            evidenceClass: ImpactEvidenceClass;
        }> = [{
            symbolId: seed.symbolId,
            distance: 0,
            path: [],
            evidenceClass: "proof_backed",
        }];
        while (queue.length > 0) {
            const current = queue.shift()!;
            const bestTraversal = traversalState.get(current.symbolId);
            if (
                !bestTraversal
                || current.distance !== bestTraversal.distance
                || current.evidenceClass !== bestTraversal.evidenceClass
            ) continue;
            if (current.distance >= input.depth) continue;
            for (const edge of incomingByCallee.get(current.symbolId) ?? []) {
                const callerId = edge.srcSymbolId;
                const distance = current.distance + 1;
                const pathEdge: ImpactPathEdge = {
                    callerSymbolId: callerId,
                    calleeSymbolId: current.symbolId,
                    site: edge.site,
                    strategy: edge.strategy ?? (
                        edge.resolutionAuthority === "direct_binding"
                        || edge.resolutionAuthority === "origin_flow"
                            ? "rule"
                            : "heuristic"
                    ),
                    confidence: edge.confidence,
                    ...(edge.resolutionAuthority
                        ? { resolutionAuthority: edge.resolutionAuthority }
                        : {}),
                };
                const causalPath = [...current.path, pathEdge];
                const evidenceClass: ImpactEvidenceClass = (
                    current.evidenceClass === "proof_backed"
                    && isProofBackedImpactEdge(pathEdge)
                ) ? "proof_backed" : "heuristic";
                const existingTraversal = traversalState.get(callerId);
                const shouldAdvanceTraversal = !existingTraversal
                    || distance < existingTraversal.distance
                    || (
                        distance === existingTraversal.distance
                        && evidenceClass === "proof_backed"
                        && existingTraversal.evidenceClass === "heuristic"
                    );
                if (shouldAdvanceTraversal) {
                    traversalState.set(callerId, { distance, evidenceClass });
                    queue.push({ symbolId: callerId, distance, path: causalPath, evidenceClass });
                }

                const caller = nodesById.get(callerId);
                if (!caller) continue;
                const key = `${seed.codebaseRoot}\0${caller.symbolId}`;
                if (seedKeys.has(key)) continue;
                const candidate: ImpactNode = {
                    ...caller,
                    codebaseRoot: seed.codebaseRoot,
                    impactClass: distance === 1 ? "direct" : "transitive",
                    evidenceClass,
                    distance,
                    seedSymbolId: seed.symbolId,
                    causalPath,
                };
                if (input.includeIndirectTests) {
                    allEligibleCallerIds.add(caller.symbolId);
                    const pairKey = `${seed.symbolId}\0${caller.symbolId}`;
                    const prevPair = bestPathBySeedAndCaller.get(pairKey);
                    if (
                        !prevPair
                        || candidate.distance < prevPair.distance
                        || (
                            candidate.distance === prevPair.distance
                            && candidate.evidenceClass === "proof_backed"
                            && prevPair.evidenceClass !== "proof_backed"
                        )
                    ) {
                        bestPathBySeedAndCaller.set(pairKey, candidate);
                    }
                }
                const existing = impacted.get(key);
                if (existing) {
                    const candidateHasShorterPath = candidate.distance < existing.distance;
                    const sameDistance = candidate.distance === existing.distance;
                    const candidateHasStrongerEvidence = sameDistance
                        && candidate.evidenceClass === "proof_backed"
                        && existing.evidenceClass !== "proof_backed";
                    const sameDistanceAndEvidence = sameDistance
                        && candidate.evidenceClass === existing.evidenceClass;
                    if (
                        candidateHasShorterPath
                        || candidateHasStrongerEvidence
                        || (
                            sameDistanceAndEvidence
                            && compareContractStrings(candidate.seedSymbolId, existing.seedSymbolId) < 0
                        )
                    ) {
                        impacted.set(key, candidate);
                    }
                    continue;
                }
                if (impacted.size >= input.limit) {
                    truncated = true;
                    continue;
                }
                impacted.set(key, candidate);
            }
        }
    }
    for (const [code, count] of warningCounts) warnings.add(`${code}:${count}`);
    if (uncertainCallReferences.size > 0) warnings.add("IMPACT_NON_AUTHORITATIVE_CALL_REFERENCES");
    if ([...impacted.values()].some((node) => node.evidenceClass === "heuristic")) {
        warnings.add("IMPACT_HEURISTIC_CALL_PATHS");
    }

    const impactedValues = [...impacted.values()].sort((a, b) =>
        a.distance - b.distance
        || compareContractStrings(a.file, b.file)
        || a.span.startLine - b.span.startLine
        || compareContractStrings(a.symbolId, b.symbolId));

    const includeIndirectTestsRequested = input.includeIndirectTests === true;
    const uniqueEligibleCallerIds = includeIndirectTestsRequested
        ? [...new Set(impactedValues
            .filter((node) => node.codebaseRoot === input.codebaseRoot)
            .map((node) => node.symbolId))]
        : [];
    const omittedCallerCount = includeIndirectTestsRequested
        ? Math.max(0, allEligibleCallerIds.size - uniqueEligibleCallerIds.length)
        : 0;
    if (omittedCallerCount > 0) {
        truncated = true;
    }
    const indirectTestReferences = new Map<string, IndirectTestReference>();
    const missingIndirectTestFiles = new Set<string>();
    const staleIndirectTestFiles = new Set<string>();
    let indirectTestsUnavailableReason: string | undefined;
    if (includeIndirectTestsRequested && uniqueEligibleCallerIds.length > 0) {
        if (!ports.callerTests) {
            indirectTestsUnavailableReason = "unsupported";
            warnings.add("IMPACT_INDIRECT_TESTS_UNAVAILABLE");
        } else {
            signal?.throwIfAborted();
            const callerTestsResult = await ports.callerTests(input.codebaseRoot, uniqueEligibleCallerIds);
            signal?.throwIfAborted();
            if (callerTestsResult.status !== "ok") {
                indirectTestsUnavailableReason = callerTestsResult.reason;
                warnings.add("IMPACT_INDIRECT_TESTS_UNAVAILABLE");
            } else {
                for (const warning of callerTestsResult.warnings ?? []) {
                    warnings.add(warning);
                }
                const eligibleCallerSet = new Set(uniqueEligibleCallerIds);
                for (const chainNode of bestPathBySeedAndCaller.values()) {
                    if (!eligibleCallerSet.has(chainNode.symbolId)) continue;
                    for (const reference of callerTestsResult.testReferencesByTarget.get(chainNode.symbolId) ?? []) {
                        if (reference.sourceState === "missing") {
                            missingIndirectTestFiles.add(reference.file);
                            continue;
                        }
                        if (reference.sourceState === "stale") {
                            staleIndirectTestFiles.add(reference.file);
                        }
                        const siteProvenance: CallGraphTestSiteProvenance = reference.siteProvenance ?? "symbol_start_fallback";
                        const callSite = siteProvenance === "recorded_call_site" && reference.site
                            ? {
                                file: reference.site.file,
                                startLine: reference.site.startLine,
                                ...(reference.site.endLine !== undefined ? { endLine: reference.site.endLine } : {}),
                            }
                            : undefined;
                        const key = [
                            chainNode.seedSymbolId,
                            chainNode.symbolId,
                            reference.symbolId,
                            reference.file,
                            siteProvenance,
                            callSite?.file ?? "",
                            callSite ? String(callSite.startLine) : "",
                        ].join("\0");
                        indirectTestReferences.set(key, {
                            seedSymbolId: chainNode.seedSymbolId,
                            callerSymbolId: chainNode.symbolId,
                            callerFile: chainNode.file,
                            ...(chainNode.symbolLabel ? { callerSymbolLabel: chainNode.symbolLabel } : {}),
                            distance: chainNode.distance,
                            evidenceClass: chainNode.evidenceClass,
                            callerChain: chainNode.causalPath,
                            file: reference.file,
                            symbolId: reference.symbolId,
                            ...(reference.symbolLabel ? { symbolLabel: reference.symbolLabel } : {}),
                            span: {
                                startLine: reference.span.startLine,
                                endLine: reference.span.endLine,
                            },
                            siteProvenance,
                            ...(callSite ? { callSite } : {}),
                            confidence: reference.confidence,
                            ...(reference.sourceState && reference.sourceState !== "fresh"
                                ? { sourceState: reference.sourceState }
                                : {}),
                        });
                    }
                }
            }
        }
    }
    const indirectTestValues = [...indirectTestReferences.values()].sort((a, b) =>
        ((a.evidenceClass === "proof_backed" ? 0 : 1) - (b.evidenceClass === "proof_backed" ? 0 : 1))
        || (a.distance - b.distance)
        || compareContractStrings(a.file, b.file)
        || (a.span.startLine - b.span.startLine)
        || compareContractStrings(a.symbolId, b.symbolId)
        || compareContractStrings(a.callerSymbolId, b.callerSymbolId)
        || compareContractStrings(a.seedSymbolId, b.seedSymbolId)
        || compareContractStrings(a.callSite?.file ?? "", b.callSite?.file ?? "")
        || ((a.callSite?.startLine ?? Number.POSITIVE_INFINITY) - (b.callSite?.startLine ?? Number.POSITIVE_INFINITY)));
    const uncertainValues = [...uncertainCallReferences.values()].sort((a, b) =>
        compareContractStrings(a.file, b.file)
        || a.startLine - b.startLine
        || compareContractStrings(a.seedSymbolId, b.seedSymbolId)
        || compareContractStrings(a.sourceSymbolId ?? "", b.sourceSymbolId ?? ""));
    const directSeedTestValues = [...directSeedTestReferences.values()].sort((a, b) =>
        compareContractStrings(a.file, b.file)
        || a.span.startLine - b.span.startLine
        || compareContractStrings(a.symbolId, b.symbolId)
        || compareContractStrings(a.seedSymbolId, b.seedSymbolId)
        || compareContractStrings(a.callSite?.file ?? "", b.callSite?.file ?? "")
        || (a.callSite?.startLine ?? Number.POSITIVE_INFINITY) - (b.callSite?.startLine ?? Number.POSITIVE_INFINITY));
    const seedValues = seeds.map((seed) => ({
        ...seed,
        spanBasis: publishedSourceByFile.has(seed.file) ? "published" as const : "current" as const,
        impactClass: "seed" as const,
        distance: 0,
    }));

    const areaRows = new Map<string, {
        area: string;
        seedCount: number;
        directCount: number;
        transitiveCount: number;
        proofBackedDirectCount: number;
        proofBackedTransitiveCount: number;
        heuristicDirectCount: number;
        heuristicTransitiveCount: number;
        uncertainReferenceCount: number;
    }>();
    const areaRow = (file: string) => {
        const area = areaForFile(file);
        const existing = areaRows.get(area) ?? {
            area,
            seedCount: 0,
            directCount: 0,
            transitiveCount: 0,
            proofBackedDirectCount: 0,
            proofBackedTransitiveCount: 0,
            heuristicDirectCount: 0,
            heuristicTransitiveCount: 0,
            uncertainReferenceCount: 0,
        };
        areaRows.set(area, existing);
        return existing;
    };
    for (const seed of seedValues) areaRow(seed.file).seedCount += 1;
    for (const node of impactedValues) {
        const row = areaRow(node.file);
        if (node.impactClass === "direct") {
            row.directCount += 1;
            if (node.evidenceClass === "proof_backed") row.proofBackedDirectCount += 1;
            else row.heuristicDirectCount += 1;
        } else {
            row.transitiveCount += 1;
            if (node.evidenceClass === "proof_backed") row.proofBackedTransitiveCount += 1;
            else row.heuristicTransitiveCount += 1;
        }
    }
    for (const reference of uncertainValues) areaRow(reference.file).uncertainReferenceCount += 1;

    // Area counts are computed from the untrimmed data so trimming below
    // never rewrites the disclosed evidence distribution.
    const areaImpact = [...areaRows.values()].sort((a, b) => (
        (b.seedCount + b.directCount + b.transitiveCount) - (a.seedCount + a.directCount + a.transitiveCount)
        || compareContractStrings(a.area, b.area)
    ));
    const heuristicImpactCount = impactedValues.filter((node) => node.evidenceClass === "heuristic").length;

    // Visible prefix lengths for the byte-budgeted lists; the full arrays
    // stay available for areaImpact and completeness counts above.
    let visibleDirectSeedTestCount = 0;
    let visibleIndirectTestCount = 0;
    let visibleUncertainCount = uncertainValues.length;
    let visibleImpactedCount = impactedValues.length;
    let visibleSeeds = seedValues;
    let visibleChangedFileCount = changedFiles.length;
    // Seeds dropped by the 50-seed budget never reach seedValues, so the
    // byte-budget count below would miss them. Fold them into omitted.seeds
    // so omitted.seeds + seeds.length always equals the total seed
    // candidates and matches the seedOmittedFiles list.
    const seedBudgetOmittedCount = seedOmittedFiles.reduce((sum, entry) => sum + entry.omittedSeedCount, 0);
    const renderPayload = (includeTests = false, includeIndirectTests = false) => {
        const omittedTests = directSeedTestValues.length - visibleDirectSeedTestCount;
        const omittedIndirectTests = indirectTestValues.length - visibleIndirectTestCount;
        const omitted = {
            changedFiles: changedFiles.length - visibleChangedFileCount,
            impacted: impactedValues.length - visibleImpactedCount,
            uncertainCallReferences: uncertainValues.length - visibleUncertainCount,
            ...(includeTests ? { directSeedTestReferences: omittedTests } : {}),
            ...(includeIndirectTests ? { indirectTestReferences: omittedIndirectTests } : {}),
            seeds: seedBudgetOmittedCount + (seedValues.length - visibleSeeds.length),
        };
        const finalWarnings = new Set(warnings);
        const hasPublishedSpans = visibleSeeds.some(seed => seed.spanBasis === "published");
        const hasCurrentSpans = visibleSeeds.some(seed => seed.spanBasis === "current");
        // Global caveats describe retained seeds. Each seed identifies its own coordinates.
        if (hasPublishedSpans) finalWarnings.add("IMPACT_PUBLISHED_SPANS");
        if (hasCurrentSpans && !hasPublishedSpans) finalWarnings.add("IMPACT_CURRENT_SYMBOLS_ONLY");
        if (hasCurrentSpans && hasPublishedSpans) finalWarnings.add("IMPACT_MIXED_SYMBOL_SPANS");
        if (includeIndirectTestsRequested && !includeIndirectTests) {
            finalWarnings.add("IMPACT_INDIRECT_TESTS_BYTE_LIMIT");
        }
        let finalTruncated = truncated;
        const byteBudgetTrimmed = changedFiles.length - visibleChangedFileCount > 0
            || impactedValues.length - visibleImpactedCount > 0
            || uncertainValues.length - visibleUncertainCount > 0
            || (includeTests && omittedTests > 0)
            || (includeIndirectTests && omittedIndirectTests > 0)
            || seedValues.length - visibleSeeds.length > 0;
        if (byteBudgetTrimmed) {
            finalTruncated = true;
            finalWarnings.add("IMPACT_RESPONSE_BYTE_LIMIT");
        }
        if (finalTruncated) finalWarnings.add("IMPACT_LIMIT_REACHED");
        const completenessReasons = new Set<string>(["depth_bound"]);
        if (finalTruncated) completenessReasons.add("limit");
        if (seedsDroppedByBudget) completenessReasons.add("seed_limit");
        if (unavailableFiles.length > 0 || unavailableSeeds.length > 0 || indirectTestsUnavailableReason !== undefined) {
            completenessReasons.add(
                indirectTestsUnavailableReason?.includes("corrupt")
                    ? "corrupt_navigation"
                    : "unavailable_navigation",
            );
        }
        if (uncertainValues.length > 0) completenessReasons.add("uncertain_references");
        if (warnings.has("IMPACT_UNMAPPED_HUNKS")) completenessReasons.add("unmapped_hunks");
        if (heuristicImpactCount > 0) completenessReasons.add("heuristic_relationship_paths");
        if ([...finalWarnings].some((warning) => warning.includes("SOURCE_REFERENCE_COVERAGE_PARTIAL"))) {
            completenessReasons.add("source_reference_coverage_partial");
        }
        return {
            status: "ok" as const, path: input.path, baseRef: input.baseRef, baseCommit,
            comparison: "base_to_tracked_worktree" as const,
            depth: input.depth, limit: input.limit, coverage: "partial" as const, truncated: finalTruncated,
            completeness: {
                exhaustive: false,
                reasons: [...completenessReasons].sort(),
                changedFileLimit: CHANGED_FILE_ANALYSIS_LIMIT,
                analyzedFileCount,
                seedLimit: 50,
                traversalDepth: input.depth,
                impactedLimit: input.limit,
                unavailableFileCount: unavailableFiles.length,
                unavailableSeedCount: unavailableSeeds.length,
                uncertainReferenceCount: uncertainValues.length,
                ...(includeTests ? { directSeedTestReferenceCount: directSeedTestValues.length } : {}),
                ...(includeIndirectTests ? { indirectTestReferenceCount: indirectTestValues.length } : {}),
                heuristicImpactCount,
            },
            ...(includeTests ? { testReferenceCoverage: {
                scope: "direct_seed_persisted_tests_only" as const,
                exhaustive: false as const,
                supportedLanguages: ["javascript", "typescript", "python", "go"] as const,
                totalCandidateCount: directSeedTestValues.length,
                returnedCount: visibleDirectSeedTestCount,
                omittedCount: directSeedTestValues.length - visibleDirectSeedTestCount,
                disclosure: "Direct seed candidate test/fixture references from persisted TESTS edges only (JS/TS/Python/Go). Transitive caller tests and dynamic test discovery are excluded; edited or deleted test files may invalidate published locations; an empty list does not prove no tests cover the change.",
            } } : {}),
            ...(includeIndirectTests ? { indirectTestReferenceCoverage: {
                scope: "impacted_caller_persisted_tests_only" as const,
                exhaustive: false as const,
                supportedLanguages: ["javascript", "typescript", "python", "go"] as const,
                inspectedCallerCount: uniqueEligibleCallerIds.length,
                omittedCallerCount,
                totalCandidateCount: indirectTestValues.length,
                returnedCount: visibleIndirectTestCount,
                omittedCount: indirectTestValues.length - visibleIndirectTestCount,
                ...(staleIndirectTestFiles.size > 0 ? { staleTestFileCount: staleIndirectTestFiles.size } : {}),
                ...(missingIndirectTestFiles.size > 0 ? { missingTestFileCount: missingIndirectTestFiles.size } : {}),
                ...(indirectTestsUnavailableReason ? { unavailableReason: indirectTestsUnavailableReason } : {}),
                disclosure: "Candidate test/fixture references from persisted TESTS edges targeting bounded impacted callers (JS/TS/Python/Go). Unindexed languages, dynamic test discovery, omitted callers, and edited or deleted test files are not covered; an empty list does not prove no tests cover the change.",
            } } : {}),
            changedFiles: changedFiles.slice(0, visibleChangedFileCount),
            seeds: visibleSeeds,
            impacted: impactedValues.slice(0, visibleImpactedCount),
            areaImpact,
            uncertainCallReferences: uncertainValues.slice(0, visibleUncertainCount),
            ...(includeTests ? { directSeedTestReferences: directSeedTestValues.slice(0, visibleDirectSeedTestCount) } : {}),
            ...(includeIndirectTests ? { indirectTestReferences: indirectTestValues.slice(0, visibleIndirectTestCount) } : {}),
            unavailableFiles, unavailableSeeds, warnings: [...finalWarnings].sort(),
            seedOmittedFiles, omitted,
        };
    };
    const responseFits = (candidate: unknown) =>
        Buffer.byteLength(JSON.stringify(candidate), "utf8")
            <= DETECT_CHANGES_RESPONSE_MAX_UTF8_BYTES - DETECT_CHANGES_REVISION_RESERVED_BYTES;
    const longestFittingCount = (total: number, fitsCount: (count: number) => boolean): number => {
        let low = 0;
        let high = total;
        while (low < high) {
            const mid = Math.ceil((low + high) / 2);
            if (fitsCount(mid)) low = mid;
            else high = mid - 1;
        }
        return low;
    };
    if (!responseFits(renderPayload())) {
        const fits = () => responseFits(renderPayload());
        // Trim uncertain references before the primary CALLS projection.
        visibleUncertainCount = 0;
        if (fits()) {
            visibleUncertainCount = longestFittingCount(uncertainValues.length, count => {
                visibleUncertainCount = count;
                return fits();
            });
        } else {
            // Each causal path needs its seed. Keep the longest prefix of
            // complete paths, then fill spare space in seed allocation order.
            // The changed-file list keeps a reserved share so callers cannot
            // empty it, unless the fixed metadata alone needs that space.
            let reservedBytes = 0;
            visibleChangedFileCount = 0;
            for (const file of changedFiles) {
                reservedBytes += Buffer.byteLength(JSON.stringify(file), "utf8") + 1;
                if (reservedBytes > CHANGED_FILES_RESERVED_BYTES) break;
                visibleChangedFileCount += 1;
            }
            const selectPaths = (count: number) => {
                visibleImpactedCount = count;
                const required = new Set(impactedValues.slice(0, count).map(node => node.seedSymbolId));
                visibleSeeds = seedValues.filter(seed => required.has(seed.symbolId));
                return fits();
            };
            if (!selectPaths(0)) visibleChangedFileCount = 0;
            selectPaths(longestFittingCount(impactedValues.length, selectPaths));
            const linked = new Set(visibleSeeds);
            const fillSeeds = (count: number) => {
                visibleSeeds = seedValues.filter((seed, index) => index < count || linked.has(seed));
                return fits();
            };
            fillSeeds(longestFittingCount(seedValues.length, fillSeeds));
            visibleChangedFileCount = longestFittingCount(changedFiles.length, count => {
                visibleChangedFileCount = count;
                return fits();
            });
        }
    }
    // Optional TESTS metadata and rows share the space left by the frozen projection.
    const baseline = renderPayload();
    visibleDirectSeedTestCount = directSeedTestValues.length;
    let withDirectTests = renderPayload(true, false);
    let hasDirectTests = true;
    if (!responseFits(withDirectTests)) {
        visibleDirectSeedTestCount = 0;
        if (!responseFits(renderPayload(true, false))) {
            withDirectTests = baseline;
            hasDirectTests = false;
        } else {
            visibleDirectSeedTestCount = longestFittingCount(directSeedTestValues.length, (count) => {
                visibleDirectSeedTestCount = count;
                return responseFits(renderPayload(true, false));
            });
            withDirectTests = renderPayload(true, false);
        }
    }
    if (!includeIndirectTestsRequested) {
        return withDirectTests;
    }
    visibleIndirectTestCount = indirectTestValues.length;
    const withIndirectComplete = renderPayload(hasDirectTests, true);
    if (responseFits(withIndirectComplete)) {
        return withIndirectComplete;
    }
    visibleIndirectTestCount = 0;
    if (!responseFits(renderPayload(hasDirectTests, true))) {
        return renderPayload(hasDirectTests, false);
    }
    visibleIndirectTestCount = longestFittingCount(indirectTestValues.length, (count) => {
        visibleIndirectTestCount = count;
        return responseFits(renderPayload(hasDirectTests, true));
    });
    return renderPayload(hasDirectTests, true);
}
