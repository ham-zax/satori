import { createHash } from "node:crypto";
import path from "node:path";
import {
    compareContractStrings,
    MAX_INDEXED_SOURCE_FILE_BYTES,
    sameRootBoundFileIdentity,
    sourceIoOwnerForCurrentOperation,
    type RootBoundFileIdentity,
} from "@satori-code/core";
import { AuthorizedSourceReadError, readAuthorizedPublishedSource } from "./published-source-reader.js";
import { openAuthorizedPublishedFile } from "./published-file-authorization.js";
import { isNonProductionDistractor } from "./search-non-production-path.js";
import type { SessionWorkspacePolicy } from "./session-workspace-policy.js";
import type { SearchLiteralCoverage, SearchLiteralEvidence, SearchSpan } from "./search-types.js";

export const LITERAL_SCAN_MAX_FILES = 4096;
export const LITERAL_SCAN_MAX_BYTES = 48 * 1024 * 1024;
export const LITERAL_SCAN_MAX_POSITIONS = 100_000;
const MAX_PHRASES = 4;
const MAX_PHRASE_BYTES = 4096;
const MAX_CONTEXT_BYTES = 4096;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export type LiteralRequest = {
    phrases: string[];
    phrasesTruncated: boolean;
    kind: "quoted" | "diagnostic";
    /** Original operator prefix with literal text masked, never reparse literal bytes as operators. */
    operatorQuery?: string;
};

/**
 * Detection uses the original query, not the normalized semantic planner.
 * Only explicit quotation or a conservative diagnostic shape opens the lane.
 * Quoted operator values are scope, not literal requests. Escapes inside a
 * quoted phrase remain literal bytes; this is not a regexp or JS parser.
 */
export function resolveLiteralRequest(query: string, prefixBlockChars: number): LiteralRequest | undefined {
    // Keep ordinary language out of this route. Never infer literal intent
    // from word count or an isolated word such as "error" in a question.
    if (query.length > 16_384) return undefined;
    const quoted: string[] = [];
    const literalRanges: Array<{start: number; end: number}> = [];
    let withoutLeadingOperators = query;
    const leading = /^\s*(?:(?:lang|path|-path|must|exclude):(?:"(?:\\[\s\S]|[^"\\])*"|[^\s]+)\s+)*/.exec(query)?.[0] ?? "";
    if (leading.length <= prefixBlockChars) withoutLeadingOperators = query.slice(leading.length);
    const diagnostic = withoutLeadingOperators.trim();
    const question = /^(?:where|how|why|what|which|who|when|find|show|explain|search|locate|does|do|is|can|could|should)\b/i;
    // A pasted diagnostic may itself contain quotes; its entire text wins.
    const diagnosticShape = !question.test(diagnostic) && !diagnostic.endsWith("?") && (
        /^(?:[A-Za-z]*Error|[A-Za-z]*Exception|error|fatal|panic):\s*\S/.test(diagnostic)
        || /^\[?E_[A-Z0-9_]+\]?(?:\s|:)\s*\S/.test(diagnostic)
        || /^[A-Z][^\r\n?]{2,240}\b(?:is|are|was|were|has|have)\s+(?:incomplete|invalid|missing|unavailable|not found|not supported|not configured|drifted|failed|corrupt)(?:[.!])?$/.test(diagnostic)
    );
    // When an outer quote is present, its inner bytes, not the delimiters,
    // define the literal. Do not classify a quoted operator value as text.
    if (diagnosticShape) {
        return Buffer.byteLength(diagnostic) <= MAX_PHRASE_BYTES && Buffer.from(diagnostic, "utf8").toString("utf8") === diagnostic
            ? { kind: "diagnostic", phrases: [diagnostic], phrasesTruncated: false, operatorQuery: leading.length <= prefixBlockChars ? leading : "" }
            : { kind: "diagnostic", phrases: [], phrasesTruncated: true, operatorQuery: leading.length <= prefixBlockChars ? leading : "" };
    }
    for (let i = 0; i < query.length; i++) {
        const quote = query[i];
        if (quote !== '"' && quote !== "'" && quote !== String.fromCharCode(96)) continue;
        const previous = i === 0 ? "" : query[i - 1]!;
        // Apostrophes in words and escaped delimiters are not quotations.
        if (previous && /[\w\\]/.test(previous)) continue;
        let end = i + 1;
        for (; end < query.length; end++) {
            if (query[end] === "\\") { end++; continue; }
            if (query[end] === quote) break;
        }
        if (end >= query.length) continue;
        const isOperatorValue = i < prefixBlockChars
            && /(?:^|\s)(?:lang|path|-path|must|exclude):$/.test(query.slice(0, i));
        const content = query.slice(i + 1, end);
        if (!isOperatorValue && content.length > 0) {
            quoted.push(content);
            literalRanges.push({start: i, end: end + 1});
        }
        i = end;
    }
    if (quoted.length === 0) return undefined;
    const unique = [...new Set(quoted)];
    const phrases = unique.filter(value => Buffer.byteLength(value) <= MAX_PHRASE_BYTES
        && Buffer.from(value, "utf8").toString("utf8") === value).slice(0, MAX_PHRASES);
    let operatorQuery = query.slice(0, prefixBlockChars);
    for (const {start, end} of literalRanges) {
        if (start >= operatorQuery.length) continue;
        const boundedEnd = Math.min(end, operatorQuery.length);
        operatorQuery = operatorQuery.slice(0, start) + " ".repeat(boundedEnd - start) + operatorQuery.slice(boundedEnd);
    }
    return { kind: "quoted", phrases, phrasesTruncated: phrases.length !== unique.length, operatorQuery };
}

export type LiteralOccurrence = {
    file: string;
    language: string;
    span: SearchSpan;
    preview: string;
    literalEvidence: SearchLiteralEvidence;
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
    groupByFile: boolean;
    isPublishedSource: (file: PublishedFile) => boolean;
    accepts: (file: string, content: string, contextTruncated: boolean) => boolean | undefined;
    budget?: { files: number; bytes: number; positions?: number };
    signal?: AbortSignal;
}): Promise<LiteralScan> {
    input.signal?.throwIfAborted();
    if (input.request.phrases.length === 0) return {
        occurrences: [], coverage: unavailableLiteralCoverage(input.request, input.publicationId, "literal_exceeds_phrase_budget"),
    };
    const files = [...input.files].sort((a, b) =>
        Number(isNonProductionDistractor(a.path)) - Number(isNonProductionDistractor(b.path))
        || compareContractStrings(a.path, b.path));
    const publishedRelativePaths = new Set(files.map(file => file.path));
    const phrases = input.request.phrases.map(text => ({ text, bytes: Buffer.from(text, "utf8") }));
    const maxFiles = Math.min(LITERAL_SCAN_MAX_FILES, input.budget?.files ?? LITERAL_SCAN_MAX_FILES);
    const maxBytes = Math.min(LITERAL_SCAN_MAX_BYTES, input.budget?.bytes ?? LITERAL_SCAN_MAX_BYTES);
    const maxPositions = Math.min(LITERAL_SCAN_MAX_POSITIONS, input.budget?.positions ?? LITERAL_SCAN_MAX_POSITIONS);
    const occurrences: LiteralOccurrence[] = [];
    const stamps = new Map<string, FileStamp>();
    let inspectedFiles = 0, bytesBudgeted = 0, matchedOccurrences = 0, positions = 0, unverifiedFilterOccurrences = 0;
    let cappedByFiles = false, cappedByBytes = false, cappedByOccurrences = false;
    for (let i = 0; i < files.length; i++) {
        input.signal?.throwIfAborted();
        if (i >= maxFiles) { cappedByFiles = true; break; }
        if (bytesBudgeted >= maxBytes) { cappedByBytes = true; break; }
        if (positions >= maxPositions) { cappedByOccurrences = true; break; }
        const file = files[i]!;
        if (!input.isPublishedSource(file)) continue;
        let source: Awaited<ReturnType<typeof readAuthorizedPublishedSource>>;
        try {
            const requestedPath = path.resolve(input.root, file.path);
            if (input.workspacePolicy.authorizePath(requestedPath).canonicalPath !== requestedPath) continue;
            source = await readAuthorizedPublishedSource({
                workspacePolicy: input.workspacePolicy, codebaseRoot: input.root, requestedPath,
                publishedRelativePaths, signal: input.signal,
                maxBytes: Math.min(MAX_INDEXED_SOURCE_FILE_BYTES, maxBytes - bytesBudgeted),
                onAuthorized: stat => { bytesBudgeted += stat.size; },
                sourceMeasurement: {
                    owner: sourceIoOwnerForCurrentOperation("search_evidence"),
                    filePath: requestedPath, scanKind: "complete",
                },
            });
            if (source.relativePath !== file.path) continue;
            decoder.decode(source.bytes);
        } catch (error) {
            input.signal?.throwIfAborted();
            if (error instanceof AuthorizedSourceReadError && error.code === "FILE_TOO_LARGE") cappedByBytes = true;
            continue;
        }
        const bytes = source.bytes;
        const cursors = phrases.map(phrase => ({ ...phrase, start: bytes.indexOf(phrase.bytes) }));
        let line = 1, lineStart = 0, traversed = 0;
        let fileHash: string | undefined;
        let returnedForFile = false;
        let fileComplete = true;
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
            for (const cursor of cursors) {
                if (cursor.start === startByte) cursor.start = bytes.indexOf(cursor.bytes, startByte + 1);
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
            const accepted = input.accepts(file.path, preview, contextTruncated);
            if (accepted === undefined) unverifiedFilterOccurrences++;
            if (!accepted) continue;
            matchedOccurrences++;
            if (occurrences.length >= input.limit || (input.groupByFile && returnedForFile)) continue;
            fileHash ??= createHash("sha256").update(bytes).digest("hex");
            occurrences.push({
                file: file.path, language: file.language,
                span: { startLine: line, endLine }, preview,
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
    const invalidatedFiles = invalidated.size;
    const retained = occurrences.filter(hit => !invalidated.has(hit.file));
    const inspectionStatus = inspectedFiles === files.length && invalidatedFiles === 0
        && unverifiedFilterOccurrences === 0 && !cappedByFiles && !cappedByBytes && !cappedByOccurrences ? "complete" : "partial";
    const coverage: SearchLiteralCoverage = {
        status: inspectionStatus, inspectionStatus,
        scope: "published_paths", semantics: "case_sensitive_utf8_substring",
        publicationId: input.publicationId, requestKind: input.request.kind,
        phrasesTruncated: input.request.phrasesTruncated,
        eligibleFiles: files.length, inspectedFiles, skippedFiles: files.length - inspectedFiles,
        bytesBudgeted, cappedByFiles, cappedByBytes, cappedByOccurrences, invalidatedFiles, unverifiedFilterOccurrences,
        matchedOccurrences, returnedOccurrences: retained.length, omittedOccurrences: 0, resultsTruncated: false,
    };
    return { occurrences: retained, coverage: literalCoverageForDelivery(coverage, retained.length) };
}
