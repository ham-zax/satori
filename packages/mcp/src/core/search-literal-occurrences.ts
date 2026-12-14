import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
    compareContractStrings,
    isSourceStatWitnessCurrent,
    isSourceStatWitnessSafeAtCapture,
    MAX_INDEXED_SOURCE_FILE_BYTES,
    sameRootBoundFileIdentity,
    sourceIoOwnerForCurrentOperation,
    tokenizeNativeLexicalTerms,
    type RootBoundFileIdentity,
    type SnapshotFileStatSignature,
    type SymbolRecord,
    type SymbolRegistry,
} from "@satori-code/core";
import { AuthorizedSourceReadError, readAuthorizedPublishedSource } from "./published-source-reader.js";
import { openAuthorizedPublishedFile } from "./published-file-authorization.js";
import { isNonProductionDistractor } from "./search-non-production-path.js";
import { readSearchQueryQuoteEnd, scanSearchQueryPrefix } from "./search-query-planning.js";
import type { SessionWorkspacePolicy } from "./session-workspace-policy.js";
import type { SearchLiteralCoverage, SearchLiteralEvidence, SearchSpan } from "./search-types.js";

export const LITERAL_SCAN_MAX_FILES = 4096;
export const LITERAL_SCAN_MAX_BYTES = 48 * 1024 * 1024;
export const LITERAL_SCAN_MAX_POSITIONS = 100_000;
const MAX_PHRASES = 4;
const MAX_PHRASE_BYTES = 4096;
const MAX_CONTEXT_BYTES = 4096;
const LITERAL_READ_BATCH_SIZE = 4;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const INTERIOR_WORD_RUN = /[\p{L}\p{N}]+/gu;

/**
 * Extract normalized lexical terms that are PROVABLY whole word runs inside a
 * literal substring match: every run of letters/digits strictly bounded on BOTH
 * sides inside the phrase by non-alphanumeric characters (spaces, punctuation,
 * underscores, colons, quotes, etc.). Because both boundaries lie inside the
 * literal phrase itself, any text containing the phrase as an exact substring
 * MUST contain these exact lexical tokens (zero false negatives).
 */
export function extractInteriorLiteralTerms(phrase: string): string[] {
    if (phrase.length < 3) return [];
    const tokens = new Set<string>();
    INTERIOR_WORD_RUN.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = INTERIOR_WORD_RUN.exec(phrase)) !== null) {
        const start = match.index;
        const end = start + match[0].length;
        if (start > 0 && end < phrase.length) {
            const normalized = tokenizeNativeLexicalTerms(match[0]).trim();
            if (normalized) {
                for (const part of normalized.split(" ")) {
                    if (part) tokens.add(part);
                }
            }
        }
    }
    return [...tokens];
}

/**
 * Build conjunctive term groups (one per phrase) for inverted-index prefiltering.
 * Returns null if any phrase lacks a provably interior token (e.g. single-word
 * bare substrings like "foo" that can match inside "foobar"), ensuring full-scan
 * fallback with zero false negatives.
 */
export function extractLiteralPrefilterTermGroups(phrases: readonly string[]): string[][] | null {
    if (phrases.length === 0) return null;
    const groups: string[][] = [];
    for (const phrase of phrases) {
        const terms = extractInteriorLiteralTerms(phrase);
        if (terms.length === 0) return null;
        groups.push(terms);
    }
    return groups;
}

export type LiteralCandidatePrefilter = Readonly<{
    indexedPaths: ReadonlySet<string>;
    candidatePaths: ReadonlySet<string>;
    sourceStats: ReadonlyMap<string, SnapshotFileStatSignature>;
    dirtyFiles?: ReadonlySet<string>;
    nowMs?: number;
}>;

export type LiteralRequest = {
    phrases: string[];
    phrasesTruncated: boolean;
    kind: "quoted" | "diagnostic";
    /** Original operator tokens only. Literal bytes are never reparsed as operators. */
    operatorQuery?: string;
};

const LOCATOR_WORDS = new Set((
    "where is are the a an this that message error warning diagnostic string text literal phrase "
    + "emitted logged thrown raised printed defined found located returned from in find locate show "
    + "search for me code file source"
).split(" "));

/**
 * Inspect the original query for standalone quotations, explicit locator
 * phrases, or pasted diagnostics. Single quotes and backticks preserve their
 * contents verbatim. Double quotes decode only escaped quotes and backslashes.
 */
export function resolveLiteralRequest(query: string, prefixBlockChars: number): LiteralRequest | undefined {
    if (query.length > 16_384) return undefined;
    const { operatorTokens } = scanSearchQueryPrefix(query);
    let nextOperator = 0;
    const readOperator = (start: number): string | undefined => {
        const token = operatorTokens[nextOperator];
        if (start >= prefixBlockChars || token?.start !== start) return undefined;
        nextOperator++;
        return query.slice(start, token.end);
    };
    const operators: string[] = [];
    let start = 0;
    for (; start < query.length;) {
        if (/\s/.test(query[start]!)) { start++; continue; }
        const operator = readOperator(start);
        if (!operator) break;
        operators.push(operator);
        start += operator.length;
    }
    const diagnostic = query.slice(start).trim();
    const question = /^(?:where|how|why|what|which|who|when|find|show|explain|search|locate|does|do|is|can|could|should)\b/i;
    // A pasted diagnostic may itself contain quotes; its entire text wins.
    const diagnosticShape = !question.test(diagnostic) && !diagnostic.endsWith("?") && (
        /^(?:[A-Za-z]*Error|[A-Za-z]*Exception|error|fatal|panic):\s*\S/.test(diagnostic)
        || /^\[?E_[A-Z0-9_]+\]?(?:\s|:)\s*\S/.test(diagnostic)
        || /^[A-Z][^\r\n?]{2,240}\b(?:(?:is|are|was|were|has|have)\s+(?:incomplete|invalid|missing|unavailable|not found|not supported|not configured|not been bound to (?:an? )?[A-Z][A-Z0-9_]+(?: [\w-]+){1,8}|drifted|failed|corrupt)|(?:does not|do not|cannot|must not|failed to|unable to)\s+[a-z]{2,24}\b[^\r\n?]{0,120}|unavailable\s+(?:during|for|while|in)\b[^\r\n?]{0,120})(?:[.!])?$/.test(diagnostic)
    );
    if (diagnosticShape) {
        const fits = Buffer.byteLength(diagnostic) <= MAX_PHRASE_BYTES
            && Buffer.from(diagnostic, "utf8").toString("utf8") === diagnostic;
        return {
            kind: "diagnostic", phrases: fits ? [diagnostic] : [],
            phrasesTruncated: !fits, operatorQuery: operators.join(" "),
        };
    }

    const quoted: Array<{ start: number; end: number; quote: string; content: string }> = [];
    const maskedRanges: Array<{ start: number; end: number }> = [];
    for (let i = start; i < query.length; i++) {
        const operator = readOperator(i);
        if (operator) {
            operators.push(operator);
            maskedRanges.push({ start: i, end: i + operator.length });
            i += operator.length - 1;
            continue;
        }
        const quoteEnd = readSearchQueryQuoteEnd(query, i);
        if (quoteEnd === undefined) continue;
        const quote = query[i];
        const end = quoteEnd - 1;
        if (end === i + 1) { i = end; continue; }
        const raw = query.slice(i + 1, end);
        const span = { start: i, end: end + 1, quote, content: quote === '"' ? raw.replace(/\\(["\\])/g, "$1") : raw };
        quoted.push(span);
        maskedRanges.push(span);
        i = end;
    }
    if (quoted.length === 0) return undefined;
    const proseParts: string[] = [];
    for (const range of maskedRanges) {
        proseParts.push(query.slice(start, range.start));
        start = range.end;
    }
    proseParts.push(query.slice(start));
    const prose = proseParts.join(" ").trim();
    if (prose && (
        !quoted.every(span => span.quote === '"')
        || !quoted.some(({ content }) => content.length >= 8 && /[\s:/=\[\]]/.test(content))
        || !prose.toLowerCase().split(/\s+/).every(word => LOCATOR_WORDS.has(word.replace(/[?.,:]+$/, "")))
    )) return undefined;

    const unique = [...new Set(quoted.map(span => span.content))];
    const phrases = unique.filter(value => Buffer.byteLength(value) <= MAX_PHRASE_BYTES
        && Buffer.from(value, "utf8").toString("utf8") === value).slice(0, MAX_PHRASES);
    return { kind: "quoted", phrases, phrasesTruncated: phrases.length !== unique.length, operatorQuery: operators.join(" ") };
}

export type LiteralOccurrence = {
    file: string;
    language: string;
    span: SearchSpan;
    preview: string;
    literalEvidence: SearchLiteralEvidence;
    owner?: SymbolRecord;
};

export type LiteralScan = {
    occurrences: LiteralOccurrence[];
    coverage: SearchLiteralCoverage;
};

type FileStamp = { identity: RootBoundFileIdentity; size: number; mtimeMs: number; ctimeMs: number };
type PublishedFile = { path: string; language: string; hash: string };

export function unavailableLiteralCoverage(request: LiteralRequest, publicationId: string, reason: string): SearchLiteralCoverage {
    return {
        status: "partial", inspectionStatus: "partial",
        scope: "published_paths", semantics: "case_sensitive_utf8_substring",
        publicationId, requestKind: request.kind,
        phrasesTruncated: request.phrasesTruncated,
        eligibleFiles: null, inspectedFiles: 0, skippedFiles: null,
        bytesBudgeted: 0, cappedByFiles: false, cappedByBytes: false,
        cappedByOccurrences: false, invalidatedFiles: 0, unverifiedFilterOccurrences: 0,
        matchedOccurrences: 0, returnedOccurrences: 0, omittedOccurrences: 0,
        resultsTruncated: false, unavailableReason: reason,
    };
}

export function literalCoverageForDelivery(coverage: SearchLiteralCoverage, delivered: number): SearchLiteralCoverage {
    const omittedOccurrences = Math.max(0, coverage.matchedOccurrences - delivered);
    return {
        ...coverage,
        status: coverage.inspectionStatus === "partial" || coverage.phrasesTruncated || omittedOccurrences > 0
            ? "partial" : "complete",
        returnedOccurrences: delivered,
        omittedOccurrences,
        resultsTruncated: omittedOccurrences > 0,
    };
}

function isLineBreak(bytes: Buffer, index: number): boolean {
    return bytes[index] === 10 || (bytes[index] === 13 && bytes[index + 1] !== 10);
}

function createLiteralOwnerLookup(symbols: readonly SymbolRecord[], file: PublishedFile, bytes: Buffer) {
    const declarations = symbols.filter(symbol => symbol.kind !== "file" && symbol.fileHash === file.hash);
    const lineStarts = [0];
    if (declarations.some(({ span }) => span.startByte === undefined || span.endByte === undefined)) {
        for (let index = 0; index < bytes.length; index++) {
            if (isLineBreak(bytes, index)) lineStarts.push(index + 1);
        }
    }
    const ranges = declarations.flatMap(symbol => {
        const { span } = symbol;
        // A legacy line-only boundary can prove only full interior lines.
        const start = span.startByte ?? lineStarts[span.startLine];
        const end = span.endByte ?? lineStarts[span.endLine - 1];
        return start !== undefined && end !== undefined && start < end ? [{ start, end, symbol }] : [];
    }).sort((left, right) => left.start - right.start);
    const active: typeof ranges = [];
    let next = 0;
    const prefer = (left: SymbolRecord, right: SymbolRecord) =>
        (left.span.endLine - left.span.startLine) - (right.span.endLine - right.span.startLine)
        || right.parentQualifiedNamePath.length - left.parentQualifiedNamePath.length
        || compareContractStrings(left.symbolInstanceId, right.symbolInstanceId);
    return (start: number, end: number): SymbolRecord | undefined => {
        // The scanner visits byte starts in order, including ties for overlapping phrases.
        while (next < ranges.length && ranges[next]!.start <= start) active.push(ranges[next++]!);
        let owner: SymbolRecord | undefined;
        for (let index = active.length - 1; index >= 0; index--) {
            const range = active[index]!;
            if (range.end <= start) {
                active[index] = active[active.length - 1]!;
                active.pop();
            } else if (range.end >= end && (!owner || prefer(range.symbol, owner) < 0)) {
                owner = range.symbol;
            }
        }
        return owner;
    };
}

/**
 * Scan only the admitted Publication's scoped paths. Budget reserved bytes
 * before allocation; no retained buffers across files. Full-phrase byte
 * matches only. Counts refer to per-file observations, not an atomic
 * working-tree snapshot, and no cursor is advertised for unscanned source.
 */
export async function findSearchLiteralOccurrences(input: {
    root: string;
    workspacePolicy: SessionWorkspacePolicy;
    files: readonly PublishedFile[];
    request: LiteralRequest;
    publicationId: string;
    limit: number;
    groupBy?: "file" | "symbol";
    registry?: SymbolRegistry;
    publishedSource: ReadonlyMap<string, string> | ((file: PublishedFile) => boolean);
    accepts: (file: string, content: string, contextTruncated: boolean) => boolean | undefined;
    budget?: { files: number; bytes: number; positions?: number };
    candidatePrefilter?: LiteralCandidatePrefilter;
    signal?: AbortSignal;
}): Promise<LiteralScan> {
    input.signal?.throwIfAborted();
    if (input.request.phrases.length === 0) return {
        occurrences: [], coverage: unavailableLiteralCoverage(input.request, input.publicationId, "literal_exceeds_phrase_budget"),
    };
    const allEligibleFiles = [...input.files].sort((a, b) =>
        Number(isNonProductionDistractor(a.path)) - Number(isNonProductionDistractor(b.path))
        || compareContractStrings(a.path, b.path));
    const publishedRelativePaths = new Set(allEligibleFiles.map(file => file.path));

    let preEliminatedFiles = 0;
    let files = allEligibleFiles;
    if (input.candidatePrefilter && input.candidatePrefilter.indexedPaths.size > 0) {
        const { indexedPaths, candidatePaths, sourceStats, dirtyFiles } = input.candidatePrefilter;
        const nowMs = input.candidatePrefilter.nowMs ?? Date.now();
        const retainedForDiskScan: PublishedFile[] = [];
        for (const file of allEligibleFiles) {
            input.signal?.throwIfAborted();
            const normalized = file.path.replace(/\\/g, "/");
            if (
                !indexedPaths.has(normalized)
                || candidatePaths.has(normalized)
                || dirtyFiles?.has(normalized)
            ) {
                retainedForDiskScan.push(file);
                continue;
            }
            const publishedOk = typeof input.publishedSource === "function"
                ? input.publishedSource(file)
                : input.publishedSource.get(file.path) === file.hash;
            const expectedStat = sourceStats.get(normalized);
            if (!publishedOk || !expectedStat || !isSourceStatWitnessSafeAtCapture(expectedStat)) {
                retainedForDiskScan.push(file);
                continue;
            }
            const requestedPath = path.resolve(input.root, normalized);
            let authorizedPath: string;
            try {
                authorizedPath = input.workspacePolicy.authorizePath(requestedPath).canonicalPath;
            } catch {
                retainedForDiskScan.push(file);
                continue;
            }
            if (authorizedPath !== requestedPath) {
                retainedForDiskScan.push(file);
                continue;
            }
            let stat: fs.Stats;
            try {
                stat = fs.lstatSync(authorizedPath);
            } catch {
                retainedForDiskScan.push(file);
                continue;
            }
            if (
                !stat.isFile()
                || !isSourceStatWitnessCurrent({
                    expected: expectedStat,
                    current: { size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs },
                    nowMs,
                })
            ) {
                retainedForDiskScan.push(file);
                continue;
            }
            preEliminatedFiles += 1;
        }
        files = retainedForDiskScan;
    }
    const phrases = input.request.phrases.map(text => ({ text, bytes: Buffer.from(text, "utf8") }));
    const maxFiles = Math.min(LITERAL_SCAN_MAX_FILES, input.budget?.files ?? LITERAL_SCAN_MAX_FILES);
    const maxBytes = Math.min(LITERAL_SCAN_MAX_BYTES, input.budget?.bytes ?? LITERAL_SCAN_MAX_BYTES);
    const maxPositions = Math.min(LITERAL_SCAN_MAX_POSITIONS, input.budget?.positions ?? LITERAL_SCAN_MAX_POSITIONS);
    const occurrences: LiteralOccurrence[] = [];
    const stamps = new Map<string, FileStamp>();
    const matchedByFile = new Map<string, number>();
    let inspectedFiles = 0, bytesBudgeted = 0, matchedOccurrences = 0, positions = 0, unverifiedFilterOccurrences = 0;
    let cappedByFiles = false, cappedByBytes = false, cappedByOccurrences = false;
    const readFile = async (file: PublishedFile, maxBytes: number) => {
        let chargedBytes = 0;
        try {
            const requestedPath = path.resolve(input.root, file.path);
            if (input.workspacePolicy.authorizePath(requestedPath).canonicalPath !== requestedPath) return null;
            const source = await readAuthorizedPublishedSource({
                workspacePolicy: input.workspacePolicy, codebaseRoot: input.root, requestedPath,
                publishedRelativePaths, signal: input.signal, maxBytes,
                onAuthorized: stat => { chargedBytes = stat.size; },
                sourceMeasurement: {
                    owner: sourceIoOwnerForCurrentOperation("search_evidence"),
                    filePath: requestedPath, scanKind: "complete",
                },
            });
            return { source, chargedBytes, tooLarge: false };
        } catch (error) {
            return { source: null, chargedBytes, tooLarge:
                error instanceof AuthorizedSourceReadError && error.code === "FILE_TOO_LARGE" };
        }
    };
    let batch: Awaited<ReturnType<typeof readFile>>[] = [];
    let batchStart = 0;
    const { publishedSource } = input;
    for (let i = 0; i < files.length; i++) {
        input.signal?.throwIfAborted();
        if (i >= maxFiles) { cappedByFiles = true; break; }
        if (bytesBudgeted >= maxBytes) { cappedByBytes = true; break; }
        if (positions >= maxPositions) { cappedByOccurrences = true; break; }
        if (i >= batchStart + batch.length) {
            const remainingBytes = maxBytes - bytesBudgeted;
            // Reserve one full file allowance per concurrent read. Near the
            // byte limit only the next file may use the exact remaining budget.
            // Only a Publication's fixed hash map can authorize ahead of the
            // scan. A per-file authority must be consulted in inspection order.
            const width = typeof publishedSource === "function" ? 1
                : Math.max(1, Math.min(LITERAL_READ_BATCH_SIZE,
                    Math.floor(remainingBytes / MAX_INDEXED_SOURCE_FILE_BYTES)));
            const entries = files.slice(i, Math.min(i + width, maxFiles));
            const eligible = entries.map(file => typeof publishedSource === "function"
                ? publishedSource(file)
                : publishedSource.get(file.path) === file.hash);
            batchStart = i;
            batch = await Promise.all(entries.map((file, index) => eligible[index]
                ? readFile(file, Math.min(MAX_INDEXED_SOURCE_FILE_BYTES, remainingBytes))
                : null));
            input.signal?.throwIfAborted();
        }
        const file = files[i]!;
        const read = batch[i - batchStart];
        if (!read) continue;
        bytesBudgeted += read.chargedBytes;
        cappedByBytes ||= read.tooLarge;
        const source = read.source;
        if (!source || source.relativePath !== file.path) continue;
        let fileText: string;
        try { fileText = decoder.decode(source.bytes); }
        catch { continue; }
        const bytes = source.bytes;
        const cursors = phrases.map(phrase => ({ ...phrase, start: bytes.indexOf(phrase.bytes) }));
        let line = 1, lineStart = 0, traversed = 0;
        let fileHash: string | undefined;
        let returnedForFile = false;
        let ownerAt: ReturnType<typeof createLiteralOwnerLookup> | undefined;
        const returnedSymbols = input.groupBy === "symbol" ? new Set<string>() : undefined;
        let fileComplete = true;
        let filterDecision: { accepted: boolean | undefined } | undefined;
        for (;;) {
            let first: typeof cursors[number] | undefined;
            for (const cursor of cursors) {
                if (cursor.start !== -1 && (!first || cursor.start < first.start
                    || (cursor.start === first.start && cursor.bytes.length > first.bytes.length))) first = cursor;
            }
            if (!first) break;
            if (positions >= maxPositions) { cappedByOccurrences = true; fileComplete = false; break; }
            positions++;
            if ((positions & 255) === 0) input.signal?.throwIfAborted();
            const startByte = first.start;
            const endByte = startByte + first.bytes.length;
            const matchedText = first.text;
            first.start = bytes.indexOf(first.bytes, startByte + 1);
            filterDecision ??= { accepted: input.accepts(file.path, fileText, false) };
            if (filterDecision.accepted === false) break;
            if (filterDecision.accepted === undefined) {
                unverifiedFilterOccurrences++;
                continue;
            }
            matchedOccurrences++;
            matchedByFile.set(file.path, (matchedByFile.get(file.path) ?? 0) + 1);
            if (occurrences.length >= input.limit || (input.groupBy === "file" && returnedForFile)) continue;
            fileHash ??= createHash("sha256").update(bytes).digest("hex");
            if (input.groupBy && input.registry && fileHash === file.hash) {
                ownerAt ??= createLiteralOwnerLookup(input.registry.symbolsByFile.get(file.path) ?? [], file, bytes);
            }
            const owner = ownerAt?.(startByte, endByte);
            if (owner && returnedSymbols) {
                if (returnedSymbols.has(owner.symbolInstanceId)) continue;
                returnedSymbols.add(owner.symbolInstanceId);
            }
            while (traversed < startByte) {
                if (isLineBreak(bytes, traversed)) { line++; lineStart = traversed + 1; }
                traversed++;
            }
            let endLine = line;
            for (let at = startByte; at < endByte - 1; at++) if (isLineBreak(bytes, at)) endLine++;
            let contextEnd = endByte;
            // Avoid an unbounded scan for the end of a minified/giant line.
            while (bytes[endByte - 1] !== 10 && bytes[endByte - 1] !== 13
                && contextEnd < bytes.length && contextEnd - lineStart <= MAX_CONTEXT_BYTES
                && bytes[contextEnd] !== 10 && bytes[contextEnd] !== 13) contextEnd++;
            const contextTruncated = contextEnd - lineStart > MAX_CONTEXT_BYTES;
            const preview = contextTruncated ? matchedText : bytes.toString("utf8", lineStart, contextEnd);
            occurrences.push({
                file: file.path, language: file.language,
                span: { startLine: line, endLine }, preview,
                ...(owner ? { owner } : {}),
                literalEvidence: {
                    matchClass: "full_phrase", matchedText, startByte, endByte,
                    sourceHash: fileHash,
                    sourceAuthority: fileHash === file.hash ? "publication_hash_matched" : "current_source_text",
                    contextTruncated,
                },
            });
            returnedForFile = true;
            stamps.set(file.path, {
                identity: source.identity, size: source.observedStat.size,
                mtimeMs: source.observedStat.mtimeMs, ctimeMs: source.observedStat.ctimeMs,
            });
        }
        if (fileComplete) inspectedFiles++;
        if (cappedByOccurrences) break;
    }
    // Rebind every returned file after the repository scan. A replaced or
    // edited path loses its occurrence rather than borrowing old line data.
    const invalidated = new Set<string>();
    for (const [file, stamp] of stamps) {
        input.signal?.throwIfAborted();
        try {
            const current = await openAuthorizedPublishedFile({
                workspacePolicy: input.workspacePolicy, codebaseRoot: input.root,
                requestedPath: path.resolve(input.root, file), publishedRelativePaths,
            });
            try {
                const stat = current.observedStat;
                if (current.relativePath !== file || !sameRootBoundFileIdentity(stamp.identity, current.identity)
                    || stat.size !== stamp.size || stat.mtimeMs !== stamp.mtimeMs || stat.ctimeMs !== stamp.ctimeMs) {
                    invalidated.add(file);
                }
            } finally { await current.handle.close(); }
        } catch { input.signal?.throwIfAborted(); invalidated.add(file); }
    }
    for (const file of invalidated) {
        matchedOccurrences -= matchedByFile.get(file) ?? 0;
    }
    const invalidatedFiles = invalidated.size;
    const retained = occurrences.filter(hit => !invalidated.has(hit.file));
    const totalEligibleFiles = allEligibleFiles.length;
    const totalInspectedFiles = inspectedFiles + preEliminatedFiles;
    const inspectionStatus = totalInspectedFiles === totalEligibleFiles && invalidatedFiles === 0
        && unverifiedFilterOccurrences === 0 && !cappedByFiles && !cappedByBytes && !cappedByOccurrences ? "complete" : "partial";
    const coverage: SearchLiteralCoverage = {
        status: inspectionStatus, inspectionStatus,
        scope: "published_paths", semantics: "case_sensitive_utf8_substring",
        publicationId: input.publicationId, requestKind: input.request.kind,
        phrasesTruncated: input.request.phrasesTruncated,
        eligibleFiles: totalEligibleFiles, inspectedFiles: totalInspectedFiles, skippedFiles: totalEligibleFiles - totalInspectedFiles,
        bytesBudgeted, cappedByFiles, cappedByBytes, cappedByOccurrences, invalidatedFiles, unverifiedFilterOccurrences,
        matchedOccurrences, returnedOccurrences: retained.length, omittedOccurrences: 0, resultsTruncated: false,
    };
    return { occurrences: retained, coverage: literalCoverageForDelivery(coverage, retained.length) };
}
