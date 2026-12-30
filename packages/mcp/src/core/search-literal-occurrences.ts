import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
    classifyFilePathByPolicy,
    compareContractStrings,
    extractSingleIdentifierLiteralPhrase,
    canPublishRootBoundFileIdentity,
    extractLiteralPhraseIdentifierRuns,
    isIndexableFileObservationByPolicySync,
    isSourceStatWitnessCurrent,
    isSourceStatWitnessSafeAtCapture,
    MAX_INDEXED_SOURCE_FILE_BYTES,
    sameRootBoundFileIdentity,
    sourceIoOwnerForCurrentOperation,
    tokenizeNativeLexicalTerms,
    type NativeFileStat,
    type NativeLiteralClient,
    type NativeScanResult,
    type RootBoundFileIdentity,
    type SnapshotFileStatSignature,
    type SymbolRecord,
    type SymbolRegistry,
} from "@satori-code/core";
import { AuthorizedSourceReadError, openAuthorizedUnindexedFile, readAuthorizedPublishedSource, readAuthorizedUnindexedSource } from "./published-source-reader.js";
import { openAuthorizedPublishedFile } from "./published-file-authorization.js";
import { isNonProductionDistractor } from "./search-non-production-path.js";
import { readSearchQueryQuoteEnd, scanSearchQueryPrefix } from "./search-query-planning.js";
import type { SessionWorkspacePolicy, WorkspacePolicyEpoch } from "./session-workspace-policy.js";
import type { SearchLiteralCoverage, SearchLiteralEvidence, SearchSpan } from "./search-types.js";

export const LITERAL_SCAN_MAX_FILES = 4096;
export const LITERAL_SCAN_MAX_BYTES = 48 * 1024 * 1024;
export const LITERAL_SCAN_MAX_POSITIONS = 100_000;
const MAX_PHRASES = 4;
const MAX_PHRASE_BYTES = 4096;
const MAX_CONTEXT_BYTES = 4096;
const LITERAL_READ_BATCH_SIZE = 4;
// Batched native elimination/scan chunk widths. Bounded so one epoch flip
// (or one discarded chunk) costs a bounded re-run, and even 15 max-size
// (8 MiB) hits stay well under the 128 MiB native protocol frame cap.
const NATIVE_VERIFY_CHUNK_SIZE = 128;
const NATIVE_SCAN_CHUNK_SIZE = 15;
const SYNC_ELIMINATION_YIELD_BUDGET_MS = 8;
const SYNC_ELIMINATION_YIELD_CHECK_STRIDE = 32;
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

/**
 * Return the phrases unchanged only when every phrase is a single maximal
 * identifier token run (core-owned token class, case-sensitive, untrimmed).
 * Whole-file identifier postings can then prove absence by dictionary
 * substring: any occurrence lies inside a maximal token containing the
 * phrase. Otherwise null, preserving the full-scan fallback.
 */
export function extractSingleIdentifierLiteralPhrases(phrases: readonly string[]): string[] | null {
    if (phrases.length === 0) return null;
    const needles: string[] = [];
    for (const phrase of phrases) {
        const needle = extractSingleIdentifierLiteralPhrase(phrase);
        if (!needle) return null;
        needles.push(needle);
    }
    return needles;
}

/**
 * Return the phrases unchanged only when every phrase has at least one
 * usable identifier run for the generalized whole-file postings prefilter
 * (core-owned classification; see `extractLiteralPhraseIdentifierRuns`).
 * The resolver re-derives the runs itself, so eligibility here is only a
 * cheap pre-check that avoids a wasted dictionary resolution. Phrases with
 * no usable run (punctuation-only, lone 1-byte scan runs, line breaks)
 * return null, preserving the full-scan fallback with zero false negatives.
 */
export function extractIdentifierRunLiteralPhrases(phrases: readonly string[]): string[] | null {
    if (phrases.length === 0) return null;
    for (const phrase of phrases) {
        if (!extractLiteralPhraseIdentifierRuns(phrase)) return null;
    }
    return [...phrases];
}

export type LiteralCandidatePrefilter = Readonly<{
    indexedPaths: ReadonlySet<string>;
    candidatePaths: ReadonlySet<string>;
    sourceStats: ReadonlyMap<string, SnapshotFileStatSignature>;
    dirtyFiles?: ReadonlySet<string>;
    nowMs?: number;
    /**
     * When true, pre-eliminated files consume the file/byte budgets at
     * their exhaustive-scan positions (and contribute no positions), so
     * occurrences and file/byte/position cap outcomes are identical to
     * the exhaustive scan. Eligibility is validated at each file's batch
     * slot and revalidated at its position; any uncertainty falls through
     * to a normal authorized read. The established lexical prefilter
     * leaves this unset and keeps its beyond-cap complete-coverage semantics.
     */
    budgetSafeElimination?: boolean;
}>;

export type LiteralUtf8WitnessSink = {
    record(file: string, hash: string): void;
    /** True when this exact (file, publication hash) is already witnessed. */
    isWitnessed?: (file: string, hash: string) => boolean;
};

/**
 * Bounded, session-only witness set for substring pre-elimination.
 * An entry exists only when a literal scan's fatal UTF-8 decode succeeded
 * over bytes whose SHA-256 verified against the publication hash, so the
 * lossy-decoded identifier postings for those exact bytes are faithful and
 * absence is provable. Invalid-UTF-8 files are never recorded and keep
 * exhaustive disk-scan semantics (not counted as inspected). Gate reuse on
 * the current publication hash at lookup time; never persist this set.
 */
export class LiteralUtf8WitnessStore implements LiteralUtf8WitnessSink {
    private readonly entries = new Map<string, string>();

    constructor(private readonly maxEntries = 65_536) {}

    record(file: string, hash: string): void {
        if (!/^[a-f0-9]{64}$/.test(hash)) return;
        if (!this.entries.has(file) && this.entries.size >= this.maxEntries) {
            const oldest = this.entries.keys().next().value;
            if (oldest !== undefined) this.entries.delete(oldest);
        }
        this.entries.set(file, hash);
    }

    get(file: string): string | undefined {
        return this.entries.get(file);
    }

    isWitnessed(file: string, hash: string): boolean {
        return this.entries.get(file) === hash;
    }

    clear(): void {
        this.entries.clear();
    }

    get size(): number {
        return this.entries.size;
    }
}

/**
 * Narrow a substring resolution's proven-indexed paths to the files proven
 * valid UTF-8 over hash-verified bytes, by either witness:
 * - this session proved it (fatal decode over hash-verified bytes during an
 *   earlier scan; the witness hash must still equal the current publication
 *   hash), or
 * - the persisted postings artifact proved it at indexing time
 *   (`persistedValidUtf8Paths`, already hash-matched against the same
 *   publication by the resolver), which eliminates cold in a fresh process.
 * Every other file keeps exhaustive disk-scan semantics. Cross-root entries
 * can only lose the gate (hash mismatch), never unsoundly eliminate a file.
 */
export function restrictIndexedPathsToUtf8Witnesses(
    indexedPaths: ReadonlySet<string>,
    publishedHashes: ReadonlyMap<string, string>,
    witness: { get(file: string): string | undefined },
    persistedValidUtf8Paths?: ReadonlySet<string>,
): Set<string> {
    const witnessed = new Set<string>();
    for (const file of indexedPaths) {
        const publishedHash = publishedHashes.get(file);
        if (!publishedHash) continue;
        if (witness.get(file) === publishedHash || persistedValidUtf8Paths?.has(file)) {
            witnessed.add(file);
        }
    }
    return witnessed;
}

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
    matchCount?: number;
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

type FileStamp =
    | { identity: RootBoundFileIdentity; size: number; mtimeMs: number; ctimeMs: number }
    | { nativeStat: NativeFileStat };
type PublishedFile = { path: string; language: string; hash: string };
type ScanFile = PublishedFile | { path: string; language: string; hash: null };

export function unavailableLiteralCoverage(request: LiteralRequest, publicationId: string | null, reason: string): SearchLiteralCoverage {
    return {
        status: "partial", inspectionStatus: "partial",
        scope: publicationId === null ? "working_tree" : "published_paths", semantics: "case_sensitive_utf8_substring",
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
    additions?: { files: readonly { path: string; language: string }[]; extensions: readonly string[] };
    request: LiteralRequest;
    publicationId: string | null;
    limit: number;
    literalOutput?: "count" | "files";
    groupBy?: "file" | "symbol";
    registry?: SymbolRegistry;
    publishedSource: ReadonlyMap<string, string> | ((file: PublishedFile) => boolean);
    accepts: (file: string, content: string, contextTruncated: boolean) => boolean | undefined;
    budget?: { files: number; bytes: number; positions?: number };
    candidatePrefilter?: LiteralCandidatePrefilter;
    /**
     * When present, every successfully fatal-decoded eligible file whose
     * raw SHA-256 equals the publication hash is recorded as a UTF-8
     * witness for later substring pre-elimination. Hashing reuses the
     * bytes/scan already performed; no extra reads are introduced.
     */
    utf8WitnessSink?: LiteralUtf8WitnessSink;
    /**
     * Native `serve-literal` worker (Lever 3). When present and the policy
     * exposes epochs, `validateBudgetSafeElimination`'s per-file
     * realpathSync+lstatSync pair is replaced by kernel-confined openat2
     * observations in bounded chunks: the JS policy/stat-witness/budget
     * checks stay authoritative and run in the same positions, and any
     * doubt (mid-IPC epoch flip, non-ok observation, latch) falls back to
     * the exact JS read path. Batch (Attack B) scans still parse/run the
     * ordinary hit path on JS side; native misses/oversize/invalid-UTF-8
     * observations map to the exact outcomes the JS read would produce.
     */
    nativeLiteral?: NativeLiteralClient;
    signal?: AbortSignal;
}): Promise<LiteralScan> {
    input.signal?.throwIfAborted();
    if (input.request.phrases.length === 0) return {
        occurrences: [], coverage: unavailableLiteralCoverage(input.request, input.publicationId, "literal_exceeds_phrase_budget"),
    };
    const publishedRelativePaths = new Set(input.files.map(file => file.path));
    const allEligibleFiles: ScanFile[] = [...input.files];
    if (input.additions) {
        const { files, extensions } = input.additions;
        for (let offset = 0; offset < files.length; offset += LITERAL_READ_BATCH_SIZE) {
            input.signal?.throwIfAborted();
            const admitted = await Promise.all(files.slice(offset, offset + LITERAL_READ_BATCH_SIZE).map(async file => {
                if (publishedRelativePaths.has(file.path) || classifyFilePathByPolicy(file.path, extensions) === "reject") {
                    return false;
                }
                const requestedPath = path.resolve(input.root, file.path);
                try {
                    if (input.workspacePolicy.authorizePath(requestedPath).canonicalPath !== requestedPath) {
                        return true;
                    }
                    const opened = await openAuthorizedUnindexedFile({
                        workspacePolicy: input.workspacePolicy, codebaseRoot: input.root,
                        requestedPath, expectedCanonicalPath: requestedPath,
                    });
                    try {
                        const size = opened.observedStat.size;
                        return isIndexableFileObservationByPolicySync(file.path, size, extensions, () => {
                            const buffer = Buffer.allocUnsafe(Math.min(size, 8192));
                            return buffer.subarray(0, fs.readSync(opened.handle.fd, buffer, 0, buffer.length, 0));
                        });
                    } finally {
                        await opened.handle.close();
                    }
                } catch {
                    // An unreadable addition still makes coverage uncertain.
                    return true;
                }
            }));
            admitted.forEach((include, index) => {
                if (include) allEligibleFiles.push({ ...files[offset + index], hash: null });
            });
        }
    }
    allEligibleFiles.sort((a, b) =>
        Number(isNonProductionDistractor(a.path)) - Number(isNonProductionDistractor(b.path))
        || compareContractStrings(a.path, b.path));


    const maxFiles = Math.min(LITERAL_SCAN_MAX_FILES, input.budget?.files ?? LITERAL_SCAN_MAX_FILES);
    const maxBytes = Math.min(LITERAL_SCAN_MAX_BYTES, input.budget?.bytes ?? LITERAL_SCAN_MAX_BYTES);
    const maxPositions = Math.min(LITERAL_SCAN_MAX_POSITIONS, input.budget?.positions ?? LITERAL_SCAN_MAX_POSITIONS);
    let budgetSafeElimination = input.candidatePrefilter?.budgetSafeElimination === true;
    let preEliminatedFiles = 0;
    const prefilterNowMs = input.candidatePrefilter?.nowMs ?? Date.now();
    // Legacy mode validates eliminations once up front and scans only the
    // retained files (beyond-cap semantics). Budget-safe mode performs no
    // up-front sweep: each provisionally eliminable file is validated at
    // its batch slot and revalidated at its scan position (see
    // validateBudgetSafeElimination), accounting virtual charges exactly
    // at exhaustive positions without serializing concurrent reads.
    // Per-elimination authorization, consulted at every elimination
    // validation (batch formation AND scan-position consumption). Two
    // observationally identical implementations:
    //
    // Fast path (policy exposes epochs): the scan root is authorized ONCE
    // via authorizeRoot, capturing {canonicalRoot, epoch}; each validation
    // then costs exactly one policy-witness lstat — inside
    // authorizeCanonicalChild's readIfEpochCurrent, which also reuses the
    // cached projected policy (no second read) — plus one
    // realpathSync.native, which proves the leaf AND every ancestor are
    // canonical right now, so a parent/grandparent symlink swap is caught,
    // plus authorizeCanonicalChild's containment and broad/stateRoot
    // exclusions. authorizeCanonicalChild returning false on a stale epoch
    // re-runs authorizeRoot once (revocation throws, the file is retained,
    // and the authorized read path skips it); it returning false on a
    // current epoch (containment/broad/stateRoot) never re-captures.
    //
    // Fallback (mock/test-double policies without epochs): the exact
    // per-file authorizePath strict-equality check, unchanged.
    //
    // Neither path may eliminate on an observation stale w.r.t. a policy or
    // filesystem change: doing so would misreport revoked files as
    // inspected instead of skipped. Callers combine this with their
    // lstatSync leaf check (regular file, not a symlink).
    const epochPolicy = input.workspacePolicy;
    const supportsPolicyEpoch = typeof epochPolicy.policyEpoch === "function"
        && typeof epochPolicy.policyEpochIsCurrent === "function"
        && typeof epochPolicy.authorizeCanonicalChild === "function";
    let capturedRootAuthorization:
        | Readonly<{ canonicalRoot: string; epoch: WorkspacePolicyEpoch }>
        | undefined;
    const captureRootAuthorization = (): typeof capturedRootAuthorization => {
        const epoch = epochPolicy.policyEpoch!();
        const canonicalRoot = epochPolicy.authorizeRoot(input.root).canonicalPath;
        if (!epochPolicy.policyEpochIsCurrent!(epoch)) return undefined;
        return { canonicalRoot, epoch };
    };
    const isAuthorizedAtCanonicalPath = (requestedPath: string): boolean => {
        try {
            if (supportsPolicyEpoch) {
                if (capturedRootAuthorization === undefined) {
                    capturedRootAuthorization = captureRootAuthorization();
                    if (capturedRootAuthorization === undefined) return false;
                }
                let realPath: string;
                try {
                    realPath = fs.realpathSync.native(requestedPath);
                } catch {
                    return false;
                }
                if (realPath !== requestedPath) return false;
                if (epochPolicy.authorizeCanonicalChild!(
                    capturedRootAuthorization.canonicalRoot, realPath, capturedRootAuthorization.epoch,
                )) {
                    return true;
                }
                // authorizeCanonicalChild already re-checked epoch currency
                // (its single lstat). Only a stale epoch earns one
                // re-capture attempt; a current-epoch false (containment,
                // broad-root, or stateRoot exclusion) is final.
                if (!epochPolicy.policyEpochIsCurrent!(capturedRootAuthorization.epoch)) {
                    capturedRootAuthorization = captureRootAuthorization();
                    if (capturedRootAuthorization === undefined) return false;
                    return epochPolicy.authorizeCanonicalChild!(
                        capturedRootAuthorization.canonicalRoot, realPath, capturedRootAuthorization.epoch,
                    );
                }
                return false;
            }
            return input.workspacePolicy.authorizePath(requestedPath).canonicalPath === requestedPath;
        } catch {
            return false;
        }
    };
    let files = allEligibleFiles;
    if (input.candidatePrefilter && !budgetSafeElimination && input.candidatePrefilter.indexedPaths.size > 0) {
        const { indexedPaths, candidatePaths, sourceStats, dirtyFiles } = input.candidatePrefilter;
        const nowMs = prefilterNowMs;
        const retainedForDiskScan: ScanFile[] = [];
        for (const file of allEligibleFiles) {
            input.signal?.throwIfAborted();
            const normalized = file.path.replace(/\\/g, "/");
            if (
                file.hash === null
                || !indexedPaths.has(normalized)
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
            if (!isAuthorizedAtCanonicalPath(requestedPath)) {
                retainedForDiskScan.push(file);
                continue;
            }
            let stat: fs.Stats;
            try {
                stat = fs.lstatSync(requestedPath);
            } catch {
                retainedForDiskScan.push(file);
                continue;
            }
            if (
                !stat.isFile()
                || stat.isSymbolicLink()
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
    const occurrences: LiteralOccurrence[] = [];
    const stamps = new Map<string, FileStamp>();
    const matchedByFile = new Map<string, number>();
    let inspectedFiles = 0, bytesBudgeted = 0, matchedOccurrences = 0, positions = 0, unverifiedFilterOccurrences = 0;
    // Exhaustive-order budget accounting for budget-safe elimination:
    // retained charges plus each eliminated file's verified size as the
    // scan reaches its position. Reported bytesBudgeted stays actual
    // read charges.
    let virtualBytesBudgeted = 0;
    let cappedByFiles = false, cappedByBytes = false, cappedByOccurrences = false;
    const readFile = async (file: ScanFile, maxBytes: number) => {
        let chargedBytes = 0;
        try {
            const requestedPath = path.resolve(input.root, file.path);
            if (input.workspacePolicy.authorizePath(requestedPath).canonicalPath !== requestedPath) return null;
            const options = {
                workspacePolicy: input.workspacePolicy, codebaseRoot: input.root, requestedPath,
                publishedRelativePaths, signal: input.signal, maxBytes,
                onAuthorized: (stat: fs.Stats) => { chargedBytes = stat.size; },
                sourceMeasurement: {
                    owner: sourceIoOwnerForCurrentOperation("search_evidence"),
                    filePath: requestedPath, scanKind: "complete",
                },
            } as const;
            const source = file.hash === null
                ? await readAuthorizedUnindexedSource({ ...options, expectedCanonicalPath: requestedPath })
                : await readAuthorizedPublishedSource(options);
            if (file.hash === null && !isIndexableFileObservationByPolicySync(
                file.path, source.bytes.length, input.additions!.extensions, () => source.bytes.subarray(0, 8192),
            )) return { source: null, chargedBytes, tooLarge: false };
            return { source, chargedBytes, tooLarge: false };
        } catch (error) {
            return { source: null, chargedBytes, tooLarge:
                error instanceof AuthorizedSourceReadError && error.code === "FILE_TOO_LARGE" };
        }
    };
    let batch: Awaited<ReturnType<typeof readFile>>[] = [];
    // Batch-aligned verified sizes for virtual no-read slots (budget-safe
    // mode); undefined entries are ordinary reads held in `batch`.
    let batchVirtualSizes: Array<number | undefined> = [];
    // Batch-aligned consumed-entry markers for native scans (Attack B):
    // contiguous prefix from index 0 resolved by one Rust `scanBatch` IPC
    // (misses, invalid_utf8, too_large, and hit bytes).
    let batchNativeConsumed: Array<NativeScanResult | undefined> = [];
    let batchNativeAuth: { canonicalRoot: string; epoch: WorkspacePolicyEpoch } | undefined;
    let batchAcceptsMutated = false;
    let batchStart = 0;
    const { publishedSource } = input;
    const eligibleForRead = (file: ScanFile) => file.hash === null || (typeof publishedSource === "function"
        ? publishedSource(file)
        : publishedSource.get(file.path) === file.hash);
    // Budget-safe elimination check for one scan position. Returns the
    // verified size when the file's indexed absence may be trusted right
    // now (witnessed indexed non-candidate, published, clean aged stat,
    // authorized in place); undefined means fall through to a normal
    // authorized read. Batch formation uses it to pick read vs virtual
    // slots; the scan position revalidates, so a same-size rewrite during
    // an earlier batch fails the stat witness and is read fresh instead
    // of being skipped as proven absent.
    // Convert a native kernel observation to the millisecond stat sample
    // Node would report for the same file: integer sec + fractional nsec
    // is bit-identical to Stats.mtimeMs/ctimeMs (Node derives Ms from the
    // kernel nsec pair the same way). Sizes arrive as bigint;
    // >2^53-byte files exceed MAX_INDEXED_SOURCE_FILE_BYTES anyway.
    const nativeStatToObservedSample = (stat: NativeFileStat) => ({
        size: Number(stat.size),
        mtimeMs: Number(stat.mtimeNs / 1_000_000n) + Number(stat.mtimeNs % 1_000_000n) / 1e6,
        ctimeMs: Number(stat.ctimeNs / 1_000_000n) + Number(stat.ctimeNs % 1_000_000n) / 1e6,
    });
    // Native-path gate: capture the root authorization once (same capture
    // as `isAuthorizedAtCanonicalPath`), then pre-check containment with a
    // pure-string `authorizeCanonicalChild` (no syscall) and re-check
    // epoch currency after the IPC. Any flip discards the whole chunk and
    // re-runs it on the JS path — the native observation is never trusted
    // across a policy change.
    const captureNativeRootAuthorization = (): { canonicalRoot: string; epoch: WorkspacePolicyEpoch } | undefined => {
        if (!supportsPolicyEpoch || !input.nativeLiteral) return undefined;
        if (capturedRootAuthorization !== undefined) {
            return epochPolicy.policyEpochIsCurrent!(capturedRootAuthorization.epoch)
                ? capturedRootAuthorization : undefined;
        }
        capturedRootAuthorization = captureRootAuthorization();
        return capturedRootAuthorization;
    };
    const isWithinCapturedRoot = (
        authorization: { canonicalRoot: string; epoch: WorkspacePolicyEpoch },
        normalizedRelPath: string,
    ): boolean =>
        epochPolicy.authorizeCanonicalChild!(
            authorization.canonicalRoot, path.join(authorization.canonicalRoot, normalizedRelPath),
            authorization.epoch,
        );
    // Pure-string part of budget-safe elimination (no filesystem access):
    // witnessed, non-candidate, published, clean aged stat. The native
    // path uses it to pick chunk members; the kernel observation and the
    // JS stat-witness check at consumption supply the filesystem part.
    const isProvisionallyEliminable = (file: ScanFile): boolean => {
        if (file.hash === null || !budgetSafeElimination || !input.candidatePrefilter) return false;
        const { indexedPaths, candidatePaths, sourceStats, dirtyFiles } = input.candidatePrefilter;
        const normalized = file.path.replace(/\\/g, "/");
        const publishedOk = typeof publishedSource === "function"
            ? publishedSource(file)
            : publishedSource.get(file.path) === file.hash;
        return indexedPaths.has(normalized)
            && !candidatePaths.has(normalized)
            && !dirtyFiles?.has(normalized)
            && publishedOk
            && isSourceStatWitnessSafeAtCapture(sourceStats.get(normalized));
    };
    const validateBudgetSafeElimination = (file: ScanFile): number | undefined => {
        if (file.hash === null || !budgetSafeElimination || !input.candidatePrefilter) return undefined;
        const { indexedPaths, candidatePaths, sourceStats, dirtyFiles } = input.candidatePrefilter;
        const normalized = file.path.replace(/\\/g, "/");
        if (
            !indexedPaths.has(normalized)
            || candidatePaths.has(normalized)
            || dirtyFiles?.has(normalized)
        ) return undefined;
        const publishedOk = typeof publishedSource === "function"
            ? publishedSource(file)
            : publishedSource.get(file.path) === file.hash;
        if (!publishedOk) return undefined;
        const expectedStat = sourceStats.get(normalized);
        if (!expectedStat || !isSourceStatWitnessSafeAtCapture(expectedStat)) return undefined;
        const requestedPath = path.resolve(input.root, normalized);
        if (!isAuthorizedAtCanonicalPath(requestedPath)) return undefined;
        let stat: fs.Stats;
        try {
            stat = fs.lstatSync(requestedPath);
        } catch {
            return undefined;
        }
        if (
            !stat.isFile()
            || stat.isSymbolicLink()
            || !isSourceStatWitnessCurrent({
                expected: expectedStat,
                current: { size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs },
                nowMs: prefilterNowMs,
            })
        ) return undefined;
        return stat.size;
    };
    // Responsiveness budget for the synchronous fast path below: thousands
    // of consecutive eliminable files would otherwise occupy the main
    // thread for >150ms without yielding, delaying notifications/cancelled
    // and other concurrent requests. The streak resets whenever control
    // passes through an async batch or an explicit yield.
    let syncEliminationStreak = 0;
    let syncEliminationBudgetStart = performance.now();
    for (let i = 0; i < files.length; i++) {
        input.signal?.throwIfAborted();
        if (i >= maxFiles) { cappedByFiles = true; break; }
        if ((budgetSafeElimination ? virtualBytesBudgeted : bytesBudgeted) >= maxBytes) { cappedByBytes = true; break; }
        if (positions >= maxPositions) { cappedByOccurrences = true; break; }
        // Native batched elimination (Attack A): with no batch in flight,
        // collect a chunk of consecutive provisionally eliminable files,
        // verify them with one kernel-confined IPC, then consume them at
        // their exact positions with the same JS stat-witness + virtual
        // accounting as the synchronous path. The kernel observation
        // replaces the realpathSync+lstatSync pair; `ok` + a current
        // witness proves a regular non-symlink file inside the root under
        // the captured policy epoch (re-checked after the IPC), which is
        // exactly what the pair proved. Any doubt leaves position i
        // unconsumed and the code below goes through the JS path.
        if (budgetSafeElimination && i >= batchStart + batch.length && input.nativeLiteral && supportsPolicyEpoch) {
            const authorization = captureNativeRootAuthorization();
            if (authorization !== undefined) {
                const chunk: ScanFile[] = [];
                const chunkRelPaths: string[] = [];
                for (let j = i; j < files.length && chunk.length < NATIVE_VERIFY_CHUNK_SIZE && j < maxFiles; j++) {
                    const candidate = files[j]!;
                    const normalized = candidate.path.replace(/\\/g, "/");
                    if (!isProvisionallyEliminable(candidate) || !isWithinCapturedRoot(authorization, normalized)) break;
                    chunk.push(candidate);
                    chunkRelPaths.push(normalized);
                }
                let nativeResults: Awaited<ReturnType<NativeLiteralClient["verifyBatch"]>> | undefined;
                if (chunk.length > 0) {
                    try {
                        nativeResults = await input.nativeLiteral.verifyBatch(
                            authorization.canonicalRoot, chunkRelPaths, input.signal);
                    } catch {
                        input.signal?.throwIfAborted();
                        // A frame-build/client error on this call only;
                        // later calls re-decide from scratch.
                        nativeResults = undefined;
                    }
                }
                input.signal?.throwIfAborted();
                if (nativeResults && epochPolicy.policyEpochIsCurrent!(authorization.epoch)) {
                    let consumed = 0;
                    for (let k = 0; k < chunk.length; k++) {
                        const result = nativeResults[k]!;
                        const normalized = chunkRelPaths[k]!;
                        const expectedStat = input.candidatePrefilter!.sourceStats.get(normalized);
                        const observed = result.status === "ok" && result.stat
                            ? nativeStatToObservedSample(result.stat) : undefined;
                        if (
                            observed === undefined
                            || !expectedStat
                            || !isSourceStatWitnessCurrent({ expected: expectedStat, current: observed, nowMs: prefilterNowMs })
                        ) break;
                        if (observed.size > maxBytes - virtualBytesBudgeted
                            || observed.size > MAX_INDEXED_SOURCE_FILE_BYTES) {
                            // Mirror the JS fast path: this position is consumed
                            // (capped, uncharged) so it is not re-checked in JS.
                            cappedByBytes = true;
                            consumed += 1;
                            continue;
                        }
                        virtualBytesBudgeted += observed.size;
                        preEliminatedFiles += 1;
                        consumed += 1;
                    }
                    if (consumed > 0) {
                        i += consumed - 1;
                        syncEliminationStreak = 0;
                        syncEliminationBudgetStart = performance.now();
                        continue;
                    }
                }
            }
        }
        if (budgetSafeElimination && i >= batchStart + batch.length) {
            // Synchronous scan-position fast path: with no batch in flight,
            // validate this file right now, at its exact position, after
            // every prior batch and accepts() callback has settled and
            // with no await between check and consumption. That single
            // authoritative validation (epoch-currency + realpath +
            // authorizeCanonicalChild, or the per-file authorizePath fallback,
            // plus lstatSync; zero stale caching) therefore suffices — no formation+revalidation
            // pair, no empty Promise.all microtask. A non-eliminable result
            // falls through to batch formation below in the same
            // synchronous turn, so entries[0] there is already known
            // non-eliminable; eliminable entries[1..] of a mixed batch
            // still revalidate unconditionally at their scan positions
            // after the concurrent reads settle, catching within-batch
            // revocation, directory replacement, and rewrites identically.
            // Virtual accounting mirrors the revalidation branch below
            // exactly, so byte-cap outcomes are unchanged.
            // Yield BEFORE validating files[i]: with no batch in flight and
            // files[0..i-1] already consumed, the validation that follows
            // the yield is still 100% current (the validation above re-checks
            // policy epoch, canonical path, and lstatSync after the yield),
            // so there is zero staleness window.
            if (syncEliminationStreak > 0
                && (syncEliminationStreak & (SYNC_ELIMINATION_YIELD_CHECK_STRIDE - 1)) === 0
                && performance.now() - syncEliminationBudgetStart >= SYNC_ELIMINATION_YIELD_BUDGET_MS) {
                await new Promise<void>((resolve) => setImmediate(resolve));
                input.signal?.throwIfAborted();
                syncEliminationBudgetStart = performance.now();
                syncEliminationStreak = 0;
            }
            const directEliminatedSize = validateBudgetSafeElimination(files[i]!);
            if (directEliminatedSize !== undefined) {
                syncEliminationStreak += 1;
                if (directEliminatedSize > maxBytes - virtualBytesBudgeted
                    || directEliminatedSize > MAX_INDEXED_SOURCE_FILE_BYTES) {
                    cappedByBytes = true;
                } else {
                    virtualBytesBudgeted += directEliminatedSize;
                    preEliminatedFiles += 1;
                }
                continue;
            }
        }
        if (i >= batchStart + batch.length) {
            const remainingBytes = maxBytes - (budgetSafeElimination ? virtualBytesBudgeted : bytesBudgeted);
            // Reserve one full file allowance per concurrent read. Near the
            // byte limit only the next file may use the exact remaining budget.
            // Only a Publication's fixed hash map can authorize ahead of the
            // scan. A per-file authority must be consulted in inspection order.
            // Budget-safe mode keeps these batch boundaries and allowances:
            // provisionally eliminable files take virtual no-read slots in
            // the batch and are charged virtually at their positions below,
            // so retained reads stay concurrent exactly as in exhaustive.
            const useNativeScanWidth = input.nativeLiteral && supportsPolicyEpoch
                && typeof publishedSource !== "function";
            const width = typeof publishedSource === "function" ? 1
                : Math.max(1, Math.min(useNativeScanWidth ? NATIVE_SCAN_CHUNK_SIZE : LITERAL_READ_BATCH_SIZE,
                    Math.floor(remainingBytes / MAX_INDEXED_SOURCE_FILE_BYTES)));
            let entries = files.slice(i, Math.min(i + width, maxFiles));
            batchStart = i;
            batchVirtualSizes = entries.map(() => undefined);
            batchNativeConsumed = entries.map(() => undefined);
            batchNativeAuth = undefined;
            batchAcceptsMutated = false;
            syncEliminationStreak = 0;
            syncEliminationBudgetStart = performance.now();
            // Native batched scan (Attack B): for a Map-published batch,
            // one IPC scans a strict contiguous prefix from index 0
            // (never skipping ahead of an earlier JS-read or virtual slot).
            // Consumes misses (with optional SHA-256 witness digest),
            // invalid_utf8, too_large, and hit bytes directly so hit-heavy
            // common phrases avoid double disk reads. Any fallback/flip
            // caps JS concurrency back to LITERAL_READ_BATCH_SIZE (4).
            if (input.nativeLiteral && supportsPolicyEpoch && typeof publishedSource !== "function") {
                const authorization = captureNativeRootAuthorization();
                let nativeHandled = false;
                if (authorization !== undefined) {
                    const eligibleIndexes: number[] = [];
                    for (let index = 0; index < entries.length; index++) {
                        const candidate = entries[index]!;
                        // Strict contiguous prefix from index 0: break on any
                        // virtual-eliminated, unpublished, or out-of-root entry
                        // so later files are never scanned ahead of an earlier
                        // JS read whose accepts() could mutate them.
                        if (!(index === 0 && budgetSafeElimination)
                            && validateBudgetSafeElimination(candidate) !== undefined) break;
                        if (candidate.hash === null || publishedSource.get(candidate.path) !== candidate.hash) break;
                        const normalized = candidate.path.replace(/\\/g, "/");
                        if (!isWithinCapturedRoot(authorization, normalized)) break;
                        eligibleIndexes.push(index);
                    }
                    let nativeResults: Awaited<ReturnType<NativeLiteralClient["scanBatch"]>> | undefined;
                    if (eligibleIndexes.length > 0) {
                        const computeMissHash = input.utf8WitnessSink !== undefined
                            && eligibleIndexes.some(index => {
                                const candidate = entries[index]!;
                                return !input.utf8WitnessSink!.isWitnessed?.(candidate.path, candidate.hash!);
                            });
                        try {
                            nativeResults = await input.nativeLiteral.scanBatch(
                                authorization.canonicalRoot,
                                eligibleIndexes.map(index => entries[index]!.path.replace(/\\/g, "/")),
                                phrases.map(phrase => phrase.text),
                                Math.min(MAX_INDEXED_SOURCE_FILE_BYTES, remainingBytes),
                                input.signal,
                                computeMissHash ? { computeMissHash: true } : undefined,
                            );
                        } catch {
                            input.signal?.throwIfAborted();
                            nativeResults = undefined;
                        }
                    }
                    input.signal?.throwIfAborted();
                    if (nativeResults && epochPolicy.policyEpochIsCurrent!(authorization.epoch)) {
                        batchNativeAuth = authorization;
                        let firstFallthroughIndex: number | undefined;
                        for (const [position, index] of eligibleIndexes.entries()) {
                            const result = nativeResults[position]!;
                            const consumable = result.status === "too_large"
                                || ((result.status === "miss" || result.status === "invalid_utf8")
                                    && result.stat !== undefined)
                                || (result.status === "hit"
                                    && result.stat !== undefined
                                    && result.bytes !== undefined);
                            if (!consumable) {
                                firstFallthroughIndex = index;
                                break;
                            }
                            batchNativeConsumed[index] = result;
                        }
                        if (firstFallthroughIndex !== undefined) {
                            const keep = firstFallthroughIndex === 0
                                ? Math.min(entries.length, LITERAL_READ_BATCH_SIZE)
                                : firstFallthroughIndex + 1;
                            if (keep < entries.length) {
                                entries = entries.slice(0, keep);
                                batchVirtualSizes = batchVirtualSizes.slice(0, keep);
                                batchNativeConsumed = batchNativeConsumed.slice(0, keep);
                            }
                            nativeHandled = true;
                        } else if (eligibleIndexes.length > 0) {
                            // Keep only the contiguous native prefix so the next
                            // iteration cleanly re-enters Attack A / JS read for
                            // entries after the prefix without mixed-batch skew.
                            const keep = eligibleIndexes.length;
                            if (keep < entries.length) {
                                entries = entries.slice(0, keep);
                                batchVirtualSizes = batchVirtualSizes.slice(0, keep);
                                batchNativeConsumed = batchNativeConsumed.slice(0, keep);
                            }
                            nativeHandled = true;
                        }
                    }
                }
                if (!nativeHandled && entries.length > LITERAL_READ_BATCH_SIZE) {
                    entries = entries.slice(0, LITERAL_READ_BATCH_SIZE);
                    batchVirtualSizes = batchVirtualSizes.slice(0, LITERAL_READ_BATCH_SIZE);
                    batchNativeConsumed = batchNativeConsumed.slice(0, LITERAL_READ_BATCH_SIZE);
                }
            }
            batch = await Promise.all(entries.map((file, index) => {
                if (batchNativeConsumed[index] !== undefined) return null;
                // entries[0] was just validated synchronously on the fast
                // path above (non-eliminable, same synchronous turn, no
                // intervening await), so re-validating it here would only
                // repeat the syscall pair. In non-budget-safe mode the
                // validator is a no-op and this branch never triggers.
                const eliminatedSize = budgetSafeElimination && index === 0
                    ? undefined
                    : validateBudgetSafeElimination(file);
                if (eliminatedSize !== undefined) {
                    batchVirtualSizes[index] = eliminatedSize;
                    return null;
                }
                const eligible = eligibleForRead(file);
                return eligible
                    ? readFile(file, Math.min(MAX_INDEXED_SOURCE_FILE_BYTES, remainingBytes))
                    : null;
            }));
            input.signal?.throwIfAborted();
        }
        const file = files[i]!;
        let read = batch[i - batchStart];
        if (budgetSafeElimination) {
            const eliminatedSize = batchVirtualSizes[i - batchStart];
            if (eliminatedSize !== undefined) {
                // Revalidate unconditionally at this file's scan position:
                // formation-time validation is only a slot hint. A rewrite
                // since formation fails the stat witness, a mid-scan policy
                // revocation or canonical-path replacement fails the
                // per-file authorization, and either falls through to a
                // normal authorized read below with the exact remaining
                // allowance, never overspending the byte budget.
                const revalidatedSize = validateBudgetSafeElimination(file);
                if (revalidatedSize !== undefined) {
                    // Mirror the exhaustive read's byte ceiling: a file larger
                    // than the remaining budget is too large (no charge, not
                    // inspected, capped-by-bytes) and the scan continues.
                    if (revalidatedSize > maxBytes - virtualBytesBudgeted
                        || revalidatedSize > MAX_INDEXED_SOURCE_FILE_BYTES) {
                        cappedByBytes = true;
                    } else {
                        virtualBytesBudgeted += revalidatedSize;
                        preEliminatedFiles += 1;
                    }
                    continue;
                }
                const remainingBytes = maxBytes - virtualBytesBudgeted;
                const eligible = eligibleForRead(file);
                read = eligible
                    ? await readFile(file, Math.min(MAX_INDEXED_SOURCE_FILE_BYTES, remainingBytes))
                    : null;
                input.signal?.throwIfAborted();
            }
        }
        // Native consumed slot (Attack B): charge and count identically to the
        // JS read path. If a prior hit in this same chunk invoked accepts(),
        // revalidate policy epoch, canonical path, and aged 5-field stat
        // before trusting any pre-scanned result (falling back to JS read on
        // any doubt so mid-scan rewrites/deletions/symlinks/revocations stay
        // 100% equivalent to exhaustive scanning).
        let nativeConsumed = batchNativeConsumed[i - batchStart];
        if (nativeConsumed !== undefined && read === null && batchVirtualSizes[i - batchStart] === undefined) {
            let nativeStillValid = true;
            if (batchAcceptsMutated) {
                const stat = nativeConsumed.stat;
                const safeCutoffNs = BigInt(Date.now() - 2000) * 1_000_000n;
                if (
                    batchNativeAuth === undefined
                    || !epochPolicy.policyEpochIsCurrent!(batchNativeAuth.epoch)
                    || stat === undefined
                    || stat.mtimeNs > safeCutoffNs
                    || stat.ctimeNs > safeCutoffNs
                ) {
                    nativeStillValid = false;
                } else {
                    const requestedPath = path.resolve(input.root, file.path);
                    try {
                        if (fs.realpathSync.native(requestedPath) !== requestedPath) {
                            nativeStillValid = false;
                        } else {
                            const live = fs.lstatSync(requestedPath, { bigint: true });
                            if (
                                !live.isFile()
                                || live.isSymbolicLink()
                                || live.dev !== stat.dev
                                || live.ino !== stat.ino
                                || live.size !== stat.size
                                || live.mtimeNs !== stat.mtimeNs
                                || live.ctimeNs !== stat.ctimeNs
                            ) {
                                nativeStillValid = false;
                            }
                        }
                    } catch {
                        nativeStillValid = false;
                    }
                }
            }
            if (!nativeStillValid) {
                nativeConsumed = undefined;
                const remainingBytes = maxBytes - (budgetSafeElimination ? virtualBytesBudgeted : bytesBudgeted);
                const eligible = eligibleForRead(file);
                read = eligible
                    ? await readFile(file, Math.min(MAX_INDEXED_SOURCE_FILE_BYTES, remainingBytes))
                    : null;
                input.signal?.throwIfAborted();
            }
        }
        let bytes: Buffer;
        let stampEntry: FileStamp;
        if (nativeConsumed !== undefined && read === null && batchVirtualSizes[i - batchStart] === undefined) {
            if (nativeConsumed.status === "too_large") {
                cappedByBytes = true;
                continue;
            }
            const chargedBytes = Number(nativeConsumed.stat!.size);
            const remainingBudget = maxBytes - (budgetSafeElimination ? virtualBytesBudgeted : bytesBudgeted);
            if (chargedBytes > remainingBudget || chargedBytes > MAX_INDEXED_SOURCE_FILE_BYTES) {
                cappedByBytes = true;
                continue;
            }
            bytesBudgeted += chargedBytes;
            if (budgetSafeElimination) virtualBytesBudgeted += chargedBytes;
            if (nativeConsumed.status === "invalid_utf8") {
                continue;
            }
            if (nativeConsumed.status === "miss") {
                if (
                    input.utf8WitnessSink
                    && nativeConsumed.missSha256 === file.hash
                    && !input.utf8WitnessSink.isWitnessed?.(file.path, file.hash)
                ) {
                    input.utf8WitnessSink.record(file.path, file.hash);
                }
                inspectedFiles++;
                continue;
            }
            // Native hit: reuse validated bytes + stat directly (zero second disk read).
            bytes = nativeConsumed.bytes!;
            stampEntry = { nativeStat: nativeConsumed.stat! };
        } else {
            if (!read) continue;
            bytesBudgeted += read.chargedBytes;
            if (budgetSafeElimination) virtualBytesBudgeted += read.chargedBytes;
            cappedByBytes ||= read.tooLarge;
            const source = read.source;
            if (!source || source.relativePath !== file.path) continue;
            bytes = source.bytes;
            stampEntry = {
                identity: source.identity, size: source.observedStat.size,
                mtimeMs: source.observedStat.mtimeMs, ctimeMs: source.observedStat.ctimeMs,
            };
        }
        let fileText: string;
        try { fileText = decoder.decode(bytes); }
        catch { continue; }
        let fileHash: string | undefined;
        if (file.hash !== null && input.utf8WitnessSink && !input.utf8WitnessSink.isWitnessed?.(file.path, file.hash)) {
            // Only eligible files reach decode (ineligible reads are null
            // above). Compute the hash now, synchronously, while the
            // borrowed bytes are valid; the lazy hit path reuses it below.
            // Already-witnessed (file, hash) pairs skip the duplicate hash;
            // a hit still computes its evidence hash lazily below.
            fileHash = createHash("sha256").update(bytes).digest("hex");
            if (fileHash === file.hash) input.utf8WitnessSink.record(file.path, fileHash);
        }
        const cursors = phrases.map(phrase => ({ ...phrase, start: bytes.indexOf(phrase.bytes) }));
        let line = 1, lineStart = 0, traversed = 0;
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
            if (filterDecision === undefined) {
                batchAcceptsMutated = true;
                filterDecision = { accepted: input.accepts(file.path, fileText, false) };
            }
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
            stamps.set(file.path, stampEntry);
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
            const options = {
                workspacePolicy: input.workspacePolicy, codebaseRoot: input.root,
                requestedPath: path.resolve(input.root, file),
            };
            const current = publishedRelativePaths.has(file)
                ? await openAuthorizedPublishedFile({ ...options, publishedRelativePaths })
                : await openAuthorizedUnindexedFile({ ...options, expectedCanonicalPath: options.requestedPath });
            try {
                if ("nativeStat" in stamp) {
                    const curBig = await current.handle.stat({ bigint: true });
                    const ns = stamp.nativeStat;
                    if (current.relativePath !== file || !canPublishRootBoundFileIdentity(current.identity)
                        || curBig.dev !== ns.dev || curBig.ino !== ns.ino || curBig.size !== ns.size
                        || curBig.mtimeNs !== ns.mtimeNs || curBig.ctimeNs !== ns.ctimeNs) {
                        invalidated.add(file);
                    }
                } else {
                    const stat = current.observedStat;
                    if (current.relativePath !== file || !sameRootBoundFileIdentity(stamp.identity, current.identity)
                        || stat.size !== stamp.size || stat.mtimeMs !== stamp.mtimeMs || stat.ctimeMs !== stamp.ctimeMs) {
                        invalidated.add(file);
                    }
                }
            } finally { await current.handle.close(); }
        } catch { input.signal?.throwIfAborted(); invalidated.add(file); }
    }
    for (const file of invalidated) {
        matchedOccurrences -= matchedByFile.get(file) ?? 0;
    }
    const invalidatedFiles = invalidated.size;
    const retained = occurrences.filter(hit => !invalidated.has(hit.file));
    if (input.literalOutput) {
        for (const hit of retained) hit.matchCount = matchedByFile.get(hit.file);
    }
    const totalEligibleFiles = allEligibleFiles.length;
    const totalInspectedFiles = inspectedFiles + preEliminatedFiles;
    const inspectionStatus = totalInspectedFiles === totalEligibleFiles && invalidatedFiles === 0
        && unverifiedFilterOccurrences === 0 && !cappedByFiles && !cappedByBytes && !cappedByOccurrences ? "complete" : "partial";
    const coverage: SearchLiteralCoverage = {
        status: inspectionStatus, inspectionStatus,
        scope: input.publicationId === null ? "working_tree" : "published_paths", semantics: "case_sensitive_utf8_substring",
        publicationId: input.publicationId, requestKind: input.request.kind,
        phrasesTruncated: input.request.phrasesTruncated,
        eligibleFiles: totalEligibleFiles, inspectedFiles: totalInspectedFiles, skippedFiles: totalEligibleFiles - totalInspectedFiles,
        bytesBudgeted, cappedByFiles, cappedByBytes, cappedByOccurrences, invalidatedFiles, unverifiedFilterOccurrences,
        matchedOccurrences, returnedOccurrences: retained.length, omittedOccurrences: 0, resultsTruncated: false,
    };
    return { occurrences: retained, coverage: literalCoverageForDelivery(coverage, retained.length) };
}
