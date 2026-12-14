import type { SymbolRecord, SymbolRegistry } from "@satori-code/core";
import {
    matchesPublishedPathScope,
    type PublishedPathScope,
} from "./navigation-path-scope.js";

export const EXACT_REFERENCE_EVIDENCE_CLASS = "published_source_text" as const;
// Occurrences scanned from edited bytes whose hash differs from the Publication.
export const EXACT_REFERENCE_CURRENT_EVIDENCE_CLASS = "current_source_text" as const;
const EXACT_REFERENCE_READ_CONCURRENCY = 16;
const EXACT_REFERENCE_SYNC_BATCH_SIZE = 32;
const EXACT_REFERENCE_LINE_TEXT_MAX_CHARS = 200;

/**
 * Compact single-line snippet around the exact occurrence so agents can inspect
 * call arguments, imports, and assignments without follow-up read_file calls.
 */
function formatReferenceLineText(lineText: string, startIndex: number, matchLength: number): string {
    const trimmedStart = lineText.length - lineText.trimStart().length;
    const trimmed = lineText.trim();
    if (trimmed.length <= EXACT_REFERENCE_LINE_TEXT_MAX_CHARS) return trimmed;
    const matchPos = Math.max(0, startIndex - trimmedStart);
    const budget = EXACT_REFERENCE_LINE_TEXT_MAX_CHARS - 2;
    const halfBefore = Math.floor((budget - Math.min(matchLength, budget)) / 2);
    let sliceStart = Math.max(0, matchPos - halfBefore);
    let sliceEnd = Math.min(trimmed.length, sliceStart + budget);
    if (sliceEnd - sliceStart < budget) {
        sliceStart = Math.max(0, sliceEnd - budget);
    }
    const prefix = sliceStart > 0 ? "…" : "";
    const suffix = sliceEnd < trimmed.length ? "…" : "";
    return prefix + trimmed.slice(sliceStart, sliceEnd).trim() + suffix;
}

export type ExactReferenceOccurrenceKind = "declaration" | "member" | "identifier";

export type ExactReferenceCoverageReason = Readonly<{
    code: "source_unreadable" | "source_too_large" | "source_replaced" | "source_changed" | "source_unverified" | "result_limit";
    file?: string;
    detail?: string;
}>;

export type ExactSourceReference = Readonly<{
    file: string;
    span: Readonly<{
        startLine: number;
        endLine: number;
        startColumn: number;
        endColumn: number;
    }>;
    owningSymbol?: Readonly<{
        symbolId: string;
        symbolLabel: string;
        file: string;
        span: Readonly<{ startLine: number; endLine: number }>;
    }>;
    occurrenceKind: ExactReferenceOccurrenceKind;
    matchedText: string;
    lineText?: string;
    member?: string;
    evidenceClass: typeof EXACT_REFERENCE_EVIDENCE_CLASS | typeof EXACT_REFERENCE_CURRENT_EVIDENCE_CLASS;
}>;

export type ExactReferenceSearchCoverage = Readonly<{
    status: "complete" | "partial";
    publishedFileCount: number;
    eligibleFileCount: number;
    inspectedFileCount: number;
    skippedFileCount: number;
    matchedOccurrenceCount: number;
    returnedOccurrenceCount: number;
    reasons: ExactReferenceCoverageReason[];
}>;

export type ExactReferenceSearchResult = Readonly<{
    target: Readonly<{
        symbolId: string;
        symbolLabel: string;
        name: string;
        qualifiedName: string;
        file: string;
        span: Readonly<{ startLine: number; endLine: number }>;
    }>;
    references: ExactSourceReference[];
    coverage: ExactReferenceSearchCoverage;
    /** Offset of the first occurrence after this page, when more occurrences matched. */
    nextOffset?: number;
}>;

export type ExactReferenceSourceRead =
    | Readonly<{ status: "ok"; text: string; sourceSha256?: string }>
    | Readonly<{
        status: "skipped";
        code: Exclude<ExactReferenceCoverageReason["code"], "result_limit">;
        detail?: string;
    }>;

export type ExactReferenceBatchPrefilter = Readonly<{
    /**
     * Return a synthetic empty ok read (carrying the verified Publication hash)
     * when `relativeFilePath` is proven absent for every target in the batch
     * AND confirmed unchanged on disk via its aged Publication stat witness.
     */
    trySkipAll(relativeFilePath: string): ExactReferenceSourceRead | null;
    /**
     * True when `relativeFilePath` is proven absent for `targetIdentifier`
     * at the verified Publication hash (`observedPublishedHash`). Never true
     * for dirty (`source_changed`), unindexed, or unsupported-query targets.
     */
    isProvablyAbsentForPublishedFile(
        targetIdentifier: string,
        relativeFilePath: string,
        observedPublishedHash: string,
    ): boolean;
}>;

function compareStrings(left: string, right: string): number {
    return left < right ? -1 : left > right ? 1 : 0;
}

function compareReferences(left: ExactSourceReference, right: ExactSourceReference): number {
    return compareStrings(left.file, right.file)
        || left.span.startLine - right.span.startLine
        || left.span.startColumn - right.span.startColumn
        || compareStrings(left.occurrenceKind, right.occurrenceKind);
}

function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^$()|[\]\\{}]/g, "\\$&");
}

function findOwningSymbol(
    registry: SymbolRegistry,
    file: string,
    line: number,
): SymbolRecord | undefined {
    return [...(registry.symbolsByFile.get(file) ?? [])]
        .filter((symbol) => (
            symbol.kind !== "file"
            && symbol.span.startLine <= line
            && line <= symbol.span.endLine
        ))
        .sort((left, right) => (
            (left.span.endLine - left.span.startLine) - (right.span.endLine - right.span.startLine)
            || right.parentQualifiedNamePath.length - left.parentQualifiedNamePath.length
            || compareStrings(left.symbolInstanceId, right.symbolInstanceId)
        ))[0];
}

function classifyOccurrence(input: {
    file: string;
    line: number;
    lineText: string;
    startIndex: number;
    target: SymbolRecord;
    declarationSeen: boolean;
    currentSource: boolean;
}): ExactReferenceOccurrenceKind {
    // The published declaration line does not apply to edited bytes.
    if (
        !input.currentSource
        && !input.declarationSeen
        && input.file === input.target.file
        && input.line === input.target.span.startLine
    ) {
        return "declaration";
    }
    const prefix = input.lineText.slice(0, input.startIndex).trimEnd();
    return prefix.endsWith(".") ? "member" : "identifier";
}

type PublishedEligibleEntry = Readonly<{ path: string; hash?: string }>;

class ExactReferenceScanner {
    readonly target: SymbolRecord;
    readonly identifier: string;
    readonly limit: number;
    readonly offset: number;
    readonly windowEnd: number;
    private readonly registry: SymbolRegistry;
    private readonly matcher: RegExp | null;
    private readonly references: ExactSourceReference[] = [];
    private readonly reasons: ExactReferenceCoverageReason[] = [];
    private matchedOccurrenceCount = 0;
    private inspectedFileCount = 0;
    private declarationSeen = false;

    constructor(input: {
        registry: SymbolRegistry;
        target: SymbolRecord;
        limit?: number;
        offset?: number;
    }) {
        this.registry = input.registry;
        this.target = input.target;
        this.identifier = input.target.name.trim();
        this.limit = Math.max(1, Math.floor(input.limit ?? 100));
        this.offset = Math.max(0, Math.floor(input.offset ?? 0));
        this.windowEnd = this.offset + this.limit;
        if (this.identifier) {
            const escaped = escapeRegExp(this.identifier);
            const identifierPart = "\\p{ID_Continue}$\\u200C\\u200D";
            this.matcher = new RegExp("(^|[^" + identifierPart + "])(" + escaped + ")(?=$|[^" + identifierPart + "])", "gu");
        } else {
            this.matcher = null;
        }
    }

    get hasSearchableIdentifier(): boolean {
        return this.matcher !== null;
    }

    processEntry(
        entry: PublishedEligibleEntry,
        source: ExactReferenceSourceRead,
        prefilter?: ExactReferenceBatchPrefilter | null,
    ): void {
        if (!this.matcher) return;
        const file = entry.path;
        if (source.status === "skipped") {
            this.reasons.push({
                code: source.code,
                file,
                ...(source.detail ? { detail: source.detail } : {}),
            });
            return;
        }
        const expectedSourceHash = entry.hash?.trim().toLowerCase();
        let currentSource = false;
        let verifiedPublishedHash: string | undefined;
        if (expectedSourceHash) {
            if (!/^[a-f0-9]{64}$/.test(expectedSourceHash)) {
                this.reasons.push({
                    code: "source_unverified",
                    file,
                    detail: "Publication source identity is not a valid SHA-256 content hash.",
                });
                return;
            }
            const observedSha256 = source.sourceSha256?.trim().toLowerCase();
            if (!observedSha256) {
                this.reasons.push({
                    code: "source_unverified",
                    file,
                    detail: "Current source bytes could not be bound to the Publication content hash.",
                });
                return;
            }
            if (observedSha256 !== expectedSourceHash) {
                // Edited files are scanned, not skipped. Their occurrences are
                // labeled current_source_text and carry no published owner,
                // because published owner spans do not apply to edited lines.
                this.reasons.push({
                    code: "source_changed",
                    file,
                    detail: "Current source bytes differ from the Publication content hash; occurrences come from current bytes (evidenceClass=current_source_text).",
                });
                currentSource = true;
            } else {
                verifiedPublishedHash = observedSha256;
            }
        }
        this.inspectedFileCount += 1;
        if (
            !currentSource
            && verifiedPublishedHash
            && prefilter?.isProvablyAbsentForPublishedFile(this.identifier, file, verifiedPublishedHash)
        ) {
            return;
        }
        // The matcher only ever matches the literal identifier, so a file
        // whose text does not contain it cannot contribute an occurrence.
        // Skipping here avoids the line split and the Unicode regex scan
        // while leaving inspectedFileCount and reasons unchanged.
        if (!source.text.includes(this.identifier)) return;
        const lines = source.text.split(/\r?\n/);
        for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
            const lineText = lines[lineIndex] ?? "";
            this.matcher.lastIndex = 0;
            let match: RegExpExecArray | null;
            while ((match = this.matcher.exec(lineText)) !== null) {
                const occurrenceIndex = this.matchedOccurrenceCount;
                this.matchedOccurrenceCount += 1;
                // Files, lines, and matches are consumed in source order, so
                // only this prefix can appear in the limited response. Matches
                // before the page are still classified: declarationSeen depends on them.
                if (occurrenceIndex >= this.windowEnd) continue;
                const leading = match[1] ?? "";
                const startIndex = match.index + leading.length;
                const line = lineIndex + 1;
                const occurrenceKind = classifyOccurrence({
                    file,
                    line,
                    lineText,
                    startIndex,
                    target: this.target,
                    declarationSeen: this.declarationSeen,
                    currentSource,
                });
                if (occurrenceKind === "declaration") {
                    this.declarationSeen = true;
                }
                if (occurrenceIndex < this.offset) continue;
                const owner = currentSource ? undefined : findOwningSymbol(this.registry, file, line);
                this.references.push({
                    file,
                    span: {
                        startLine: line,
                        endLine: line,
                        startColumn: startIndex + 1,
                        endColumn: startIndex + this.identifier.length + 1,
                    },
                    ...(owner ? {
                        owningSymbol: {
                            symbolId: owner.symbolInstanceId,
                            symbolLabel: owner.label,
                            file: owner.file,
                            span: {
                                startLine: owner.span.startLine,
                                endLine: owner.span.endLine,
                            },
                        },
                    } : {}),
                    occurrenceKind,
                    matchedText: this.identifier,
                    lineText: formatReferenceLineText(lineText, startIndex, this.identifier.length),
                    ...(occurrenceKind === "member" ? { member: this.identifier } : {}),
                    evidenceClass: currentSource ? EXACT_REFERENCE_CURRENT_EVIDENCE_CLASS : EXACT_REFERENCE_EVIDENCE_CLASS,
                });
                if (match[0].length === 0) {
                    this.matcher.lastIndex += 1;
                }
            }
        }
    }

    finalize(publishedFileCount: number, eligibleFileCount: number): ExactReferenceSearchResult {
        if (!this.matcher) {
            return {
                target: {
                    symbolId: this.target.symbolInstanceId,
                    symbolLabel: this.target.label,
                    name: this.target.name,
                    qualifiedName: this.target.qualifiedName,
                    file: this.target.file,
                    span: {
                        startLine: this.target.span.startLine,
                        endLine: this.target.span.endLine,
                    },
                },
                references: [],
                coverage: {
                    status: "partial",
                    publishedFileCount,
                    eligibleFileCount,
                    inspectedFileCount: 0,
                    skippedFileCount: eligibleFileCount,
                    matchedOccurrenceCount: 0,
                    returnedOccurrenceCount: 0,
                    reasons: [{
                        code: "source_unreadable",
                        detail: "Target symbol has no searchable identifier name.",
                    }],
                },
            };
        }
        const sorted = this.references.sort(compareReferences);
        const hasMore = this.matchedOccurrenceCount > this.windowEnd;
        const reasons = [...this.reasons];
        if (hasMore) {
            reasons.push({
                code: "result_limit",
                detail: this.offset === 0
                    ? "Matched " + this.matchedOccurrenceCount + " occurrences; returned first " + this.limit + " in deterministic source order."
                    : "Matched " + this.matchedOccurrenceCount + " occurrences; returned " + (this.offset + 1) + "-" + this.windowEnd + " in deterministic source order.",
            });
        }
        const returned = sorted.slice(0, this.limit);
        return {
            target: {
                symbolId: this.target.symbolInstanceId,
                symbolLabel: this.target.label,
                name: this.target.name,
                qualifiedName: this.target.qualifiedName,
                file: this.target.file,
                span: {
                    startLine: this.target.span.startLine,
                    endLine: this.target.span.endLine,
                },
            },
            references: returned,
            coverage: {
                status: reasons.length === 0 ? "complete" : "partial",
                publishedFileCount,
                eligibleFileCount,
                inspectedFileCount: this.inspectedFileCount,
                skippedFileCount: eligibleFileCount - this.inspectedFileCount,
                matchedOccurrenceCount: this.matchedOccurrenceCount,
                returnedOccurrenceCount: returned.length,
                reasons,
            },
            ...(hasMore ? { nextOffset: this.windowEnd } : {}),
        };
    }
}

async function runPipelinedAsyncScan(input: {
    eligibleEntries: readonly PublishedEligibleEntry[];
    signal?: AbortSignal;
    readPublishedSource(file: string): Promise<ExactReferenceSourceRead>;
    prefilter?: ExactReferenceBatchPrefilter | null;
    onEntry(entry: PublishedEligibleEntry, source: ExactReferenceSourceRead): void;
}): Promise<void> {
    type QueuedEntry =
        | { entry: PublishedEligibleEntry; kind: "sync"; source: ExactReferenceSourceRead }
        | { entry: PublishedEligibleEntry; kind: "async"; promise: Promise<ExactReferenceSourceRead> };

    const queued: QueuedEntry[] = [];
    const pendingAsync = new Set<Promise<ExactReferenceSourceRead>>();
    let nextReadIndex = 0;

    const fillWindow = (batchLimit: number) => {
        while (
            nextReadIndex < batchLimit
            && pendingAsync.size < EXACT_REFERENCE_READ_CONCURRENCY
            && queued.length < EXACT_REFERENCE_SYNC_BATCH_SIZE
        ) {
            if (input.signal?.aborted) break;
            const entry = input.eligibleEntries[nextReadIndex++]!;
            const skipped = input.prefilter?.trySkipAll(entry.path) ?? null;
            if (skipped) {
                queued.push({ entry, kind: "sync", source: skipped });
                continue;
            }
            const read = input.readPublishedSource(entry.path);
            pendingAsync.add(read);
            // Observed when awaited in order; the two-branch `.then` both
            // cleans up `pendingAsync` and prevents an unhandled rejection
            // without creating a derived rejecting promise (unlike `.finally`).
            void read.then(
                () => {
                    pendingAsync.delete(read);
                },
                () => {
                    pendingAsync.delete(read);
                },
            );
            queued.push({ entry, kind: "async", promise: read });
        }
    };

    try {
        for (let entryIndex = 0; entryIndex < input.eligibleEntries.length; entryIndex += 1) {
            input.signal?.throwIfAborted();
            // Yield to the macrotask queue every EXACT_REFERENCE_SYNC_BATCH_SIZE
            // files so queued transport/request cancellations are observed even
            // when reads resolve immediately or every file is prefilter-skipped.
            if (entryIndex > 0 && entryIndex % EXACT_REFERENCE_SYNC_BATCH_SIZE === 0) {
                await new Promise<void>((resolve) => setImmediate(resolve));
                input.signal?.throwIfAborted();
            }
            const batchLimit = Math.min(
                input.eligibleEntries.length,
                (Math.floor(entryIndex / EXACT_REFERENCE_SYNC_BATCH_SIZE) + 1) * EXACT_REFERENCE_SYNC_BATCH_SIZE,
            );
            fillWindow(batchLimit);
            const item = queued.shift()!;
            const source = item.kind === "sync" ? item.source : await item.promise;
            input.signal?.throwIfAborted();
            input.onEntry(item.entry, source);
        }
    } finally {
        // The caller owns a Publication lease until every started read settles.
        await Promise.allSettled([...pendingAsync]);
    }
}

/**
 * Deterministic textual occurrence search over the validated Publication source universe.
 *
 * This deliberately has no dependency on semantic retrieval, lexical candidate ranking,
 * reranking, or search result budgets. Every eligible published file is presented to the
 * supplied publication-authorized reader before output limiting is applied.
 */
export async function findExactPublishedSourceReferences(input: {
    registry: SymbolRegistry;
    target: SymbolRecord;
    scope?: PublishedPathScope;
    limit?: number;
    /** Occurrences to skip in deterministic source order before the returned page. */
    offset?: number;
    signal?: AbortSignal;
    readPublishedSource(file: string): Promise<ExactReferenceSourceRead>;
    /**
     * Optional synchronous publication-authorized reader used in bounded
     * event-loop-yielding batches (EXACT_REFERENCE_SYNC_BATCH_SIZE files per
     * yield) to avoid libuv threadpool overhead while preserving cancellation,
     * deterministic ordering, and per-batch policy revalidation.
     */
    readPublishedSourceSync?(file: string): ExactReferenceSourceRead;
    beforeSyncBatch?(): void;
    /**
     * Optional whole-file exact identifier prefilter builder for single-target
     * or multi-seed impact scans.
     */
    resolveBatchPrefilter?(targets: readonly SymbolRecord[]): Promise<ExactReferenceBatchPrefilter | null>;
}): Promise<ExactReferenceSearchResult> {
    input.signal?.throwIfAborted();
    const publishedEntries = input.registry.manifest.files
        .map((entry) => ({
            path: entry.path.replace(/\\/g, "/"),
            hash: entry.hash,
        }))
        .sort((left, right) => compareStrings(left.path, right.path));
    const eligibleEntries = publishedEntries.filter((entry) => (
        matchesPublishedPathScope(entry.path, input.scope ?? {})
    ));
    const scanner = new ExactReferenceScanner({
        registry: input.registry,
        target: input.target,
        limit: input.limit,
        offset: input.offset,
    });
    if (!scanner.hasSearchableIdentifier) {
        return scanner.finalize(publishedEntries.length, eligibleEntries.length);
    }

    if (input.readPublishedSourceSync) {
        const readSync = input.readPublishedSourceSync;
        for (let batchStart = 0; batchStart < eligibleEntries.length; batchStart += EXACT_REFERENCE_SYNC_BATCH_SIZE) {
            input.signal?.throwIfAborted();
            if (batchStart > 0) {
                await new Promise<void>((resolve) => setImmediate(resolve));
                input.signal?.throwIfAborted();
            }
            input.beforeSyncBatch?.();
            const batchEnd = Math.min(eligibleEntries.length, batchStart + EXACT_REFERENCE_SYNC_BATCH_SIZE);
            for (let i = batchStart; i < batchEnd; i += 1) {
                input.signal?.throwIfAborted();
                const entry = eligibleEntries[i]!;
                const source = readSync(entry.path);
                input.signal?.throwIfAborted();
                scanner.processEntry(entry, source);
            }
        }
    } else {
        const prefilter = input.resolveBatchPrefilter
            ? await input.resolveBatchPrefilter([input.target])
            : null;
        input.signal?.throwIfAborted();
        await runPipelinedAsyncScan({
            eligibleEntries,
            signal: input.signal,
            readPublishedSource: input.readPublishedSource,
            prefilter,
            onEntry: (entry, source) => scanner.processEntry(entry, source, prefilter),
        });
    }

    return scanner.finalize(publishedEntries.length, eligibleEntries.length);
}

// detect_changes owns one batch per authorized request (at most 50 seeds).
// When inbound coverage first needs source evidence, run the same exact
// matchers over one shared observation pass. Each eligible file is checked
// against the batch prefilter or read at most once, never cached across scans,
// and each seed scanner still owns its own declaration, order, and coverage.
export function createImpactReferenceBatch(seedIds: readonly string[]): typeof findExactPublishedSourceReferences {
    let observed: SymbolRegistry | undefined;
    const results = new Map<SymbolRecord, ExactReferenceSearchResult>();
    return async input => {
        input.signal?.throwIfAborted();
        const { registry, target } = input;
        if (input.scope || input.offset || input.limit !== Number.MAX_SAFE_INTEGER
            || registry.symbolsByInstanceId.get(target.symbolInstanceId) !== target) {
            return findExactPublishedSourceReferences(input);
        }
        if (observed) {
            return (observed === registry && results.get(target)) || findExactPublishedSourceReferences(input);
        }
        observed = registry;
        const targets = new Set([target]);
        for (const id of seedIds) {
            const symbol = registry.symbolsByInstanceId.get(id);
            if (symbol) targets.add(symbol);
        }

        const publishedEntries = registry.manifest.files
            .map((entry) => ({
                path: entry.path.replace(/\\/g, "/"),
                hash: entry.hash,
            }))
            .sort((left, right) => compareStrings(left.path, right.path));

        const scanners = [...targets].map((symbol) => new ExactReferenceScanner({
            registry,
            target: symbol,
            // Bound speculative materialization. A larger result is recomputed in
            // full only if its graph actually requires the source fallback.
            limit: symbol === target ? input.limit : 4096,
        }));
        const activeScanners = scanners.filter((scanner) => scanner.hasSearchableIdentifier);

        if (activeScanners.length > 0) {
            const prefilter = input.resolveBatchPrefilter
                ? await input.resolveBatchPrefilter(activeScanners.map((scanner) => scanner.target))
                : null;
            input.signal?.throwIfAborted();
            await runPipelinedAsyncScan({
                eligibleEntries: publishedEntries,
                signal: input.signal,
                readPublishedSource: input.readPublishedSource,
                prefilter,
                onEntry: (entry, source) => {
                    for (const scanner of activeScanners) {
                        scanner.processEntry(entry, source, prefilter);
                    }
                },
            });
        }

        for (const scanner of scanners) {
            const result = scanner.finalize(publishedEntries.length, publishedEntries.length);
            if (result.nextOffset === undefined) results.set(scanner.target, result);
        }
        return results.get(target)!;
    };
}
