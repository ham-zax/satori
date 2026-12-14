import path from "node:path";
import type { SymbolRecord, SymbolRegistry } from "@satori-code/core";
import { prepareInspectableSource } from "./inspectable-source.js";
import { CURRENT_SOURCE_MAX_BYTES } from "./current-source-symbols.js";
import type {
    SearchGroupedResponseEnvelope,
    SearchGroupedResultV2,
    SearchRecommendedNextAction,
    SearchSourceExcerpt,
    SearchSpan,
} from "./search-types.js";

export interface SearchValidatedReferenceTarget {
    file: string;
    symbolId: string;
    span?: SearchSpan;
}

export const SEARCH_EXCERPT_MAX_SOURCE_BYTES = CURRENT_SOURCE_MAX_BYTES;
export const SEARCH_EXCERPT_MAX_LINES = 60;
export const SEARCH_EXCERPT_MAX_BYTES = 4096;

const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function validSpan(span: SearchSpan): boolean {
    return Number.isSafeInteger(span.startLine) && Number.isSafeInteger(span.endLine)
        && span.startLine >= 1 && span.endLine >= span.startLine;
}

export function hasFaithfulUtf8(bytes: Uint8Array): boolean {
    try {
        strictUtf8.decode(bytes);
        return true;
    } catch {
        return false;
    }
}

/** Compose display-only source lines, with original indentation and LF line
 * separators. The caller must already have proven the full-file hash against
 * the pinned Publication and the symbol's persisted declaration span. Never
 * feed this selector an unverified preview or a dirty-coordinate span. */
export function selectVerifiedSymbolExcerpt(input: {
    symbol: SymbolRecord;
    sourceContent: string;
    terms: readonly string[];
    evidenceSpan?: SearchSpan;
}): SearchSourceExcerpt | undefined {
    const span = { startLine: input.symbol.span.startLine, endLine: input.symbol.span.endLine };
    if (input.symbol.kind === "file" || !validSpan(span)) return undefined;
    const lines = input.sourceContent.split(/\r\n|\r|\n/);
    if (lines.length !== span.endLine - span.startLine + 1 || !input.sourceContent.trim()) return undefined;

    const excerpt = (first: number, last: number, content: string): SearchSourceExcerpt => {
        const complete = first === 0 && last === lines.length - 1;
        return {
            file: input.symbol.file,
            symbolId: input.symbol.symbolInstanceId,
            span,
            returnedSpan: { startLine: span.startLine + first, endLine: span.startLine + last },
            completeSymbolReturned: complete,
            truncated: !complete,
            content,
            sourceAuthority: "publication_hash_matched",
        };
    };
    const normalized = lines.join("\n");
    if (lines.length <= SEARCH_EXCERPT_MAX_LINES && Buffer.byteLength(normalized) <= SEARCH_EXCERPT_MAX_BYTES) {
        return excerpt(0, lines.length - 1, normalized);
    }

    // For a large declaration choose a bounded body window. Prefer concrete
    // query-matching lines in the indexed evidence span, not signature-only
    // previews. These scores select display lines, never retrieval/rank.
    const terms = [...new Set(input.terms.map(term => term.trim().toLowerCase())
        .filter(term => term.length >= 2))].slice(0, 32);
    let bodyStart = 0;
    // A recognizable multiline function header may end in a brace/colon.
    // If no such boundary is found, keep the whole declaration eligible.
    if (/\b(?:function|func|def|fn)\b|\w+\s*\(/.test(lines[0] ?? "")) {
        let parenDepth = 0;
        let seenOpenParen = false;
        for (let i = 0; i < Math.min(lines.length - 1, 30); i++) {
            const line = lines[i]!;
            for (const char of line) {
                if (char === "(") {
                    seenOpenParen = true;
                    parenDepth++;
                } else if (char === ")" && parenDepth > 0) {
                    parenDepth--;
                }
            }
            if (seenOpenParen && parenDepth === 0 && /[{:]\s*$/.test(line)) {
                bodyStart = i + 1;
                break;
            }
        }
    }
    let anchor = -1;
    let best = -1;
    for (let i = bodyStart; i < lines.length; i++) {
        const text = lines[i]!;
        if (!/[^\s{}()[\];]/.test(text) || Buffer.byteLength(text) > SEARCH_EXCERPT_MAX_BYTES) continue;
        const lower = text.toLowerCase();
        const termScore = terms.reduce((score, term) => score + Number(lower.includes(term)), 0);
        const lineNumber = span.startLine + i;
        const inEvidence = input.evidenceSpan && lineNumber >= input.evidenceSpan.startLine
            && lineNumber <= input.evidenceSpan.endLine;
        const score = termScore * 2 + Number(Boolean(inEvidence));
        if (score > best) { anchor = i; best = score; }
    }
    if (anchor < 0) return undefined;
    let first = anchor;
    let last = anchor;
    let bytes = Buffer.byteLength(lines[anchor]!);
    while (first > bodyStart && first > anchor - 3) {
        const extra = 1 + Buffer.byteLength(lines[first - 1]!);
        if (bytes + extra > SEARCH_EXCERPT_MAX_BYTES) break;
        bytes += extra;
        first--;
    }
    while (last + 1 < lines.length && last - first + 1 < SEARCH_EXCERPT_MAX_LINES) {
        const extra = 1 + Buffer.byteLength(lines[last + 1]!);
        if (bytes + extra > SEARCH_EXCERPT_MAX_BYTES) break;
        bytes += extra;
        last++;
    }
    while (first > bodyStart && last - first + 1 < SEARCH_EXCERPT_MAX_LINES) {
        const extra = 1 + Buffer.byteLength(lines[first - 1]!);
        if (bytes + extra > SEARCH_EXCERPT_MAX_BYTES) break;
        bytes += extra;
        first--;
    }
    return excerpt(first, last, lines.slice(first, last + 1).join("\n"));
}

/** Ordinary grouped search: one extra root-bound file observation at most.
 * The search already admitted the workspace/root and holds the Publication
 * lease. Match the registry owner AND the Publication checkpoint before
 * reading. The finalizer rebinds the descriptor/path after composing the
 * excerpt, while the lease remains held. */
export async function prepareSearchSourceExcerpt(input: {
    root: string;
    result: SearchGroupedResultV2 | undefined;
    registry: SymbolRegistry | undefined;
    terms: readonly string[];
    isPublishedSource: (symbol: SymbolRecord) => boolean;
    validatePreparedAuthority: () => Promise<boolean>;
    signal?: AbortSignal;
}): Promise<SearchSourceExcerpt | undefined> {
    input.signal?.throwIfAborted();
    const target = input.result?.target;
    const symbol = target?.symbolId && input.registry?.symbolsByInstanceId.get(target.symbolId);
    if (!symbol || symbol.kind === "file" || symbol.file !== target?.file
        || !/^[a-f0-9]{64}$/.test(symbol.fileHash) || !validSpan(symbol.span)
        || !input.isPublishedSource(symbol)) return undefined;
    const prepared = await prepareInspectableSource({
        codebaseRoot: input.root,
        relativeFile: symbol.file,
        maxInspectableBytes: SEARCH_EXCERPT_MAX_SOURCE_BYTES,
        signal: input.signal,
    });
    if (prepared.status !== "available") return undefined;
    try {
        const evidence = prepared.evidence;
        if (evidence.canonicalRoot !== input.root || evidence.relativeFile !== symbol.file
            || evidence.observedHash !== symbol.fileHash || !hasFaithfulUtf8(evidence.sourceBytes)) return undefined;
        const lines = evidence.source.split(/\r\n|\r|\n/);
        if (symbol.span.endLine > lines.length) return undefined;
        const sourceExcerpt = selectVerifiedSymbolExcerpt({
            symbol,
            sourceContent: lines.slice(symbol.span.startLine - 1, symbol.span.endLine).join("\n"),
            terms: input.terms,
            evidenceSpan: input.result?.evidenceSpan,
        });
        if (!sourceExcerpt) return undefined;
        let admitted = false;
        const finalized = await prepared.finalizer.finalize({
            validatePreparedAuthority: async () => { admitted = await input.validatePreparedAuthority(); },
        });
        return admitted && finalized.status === "available" ? sourceExcerpt : undefined;
    } finally {
        await prepared.finalizer.release();
    }
}

/**
 * Apply after the ranked set/index and continuation are frozen. An excerpt
 * never displaces a locator or becomes part of the continuation checkpoint.
 * A5 hydration retains its established envelope and budget. A full top
 * symbol can replace its follow-up read with graph navigation when ready.
 */
export function attachSearchEvidence(input: {
    envelope: SearchGroupedResponseEnvelope;
    sourceExcerpt?: SearchSourceExcerpt;
    referenceSeeking: boolean;
    referenceTargetRequired?: boolean;
    referenceDirection?: "callers" | "callees" | "both";
    referenceTarget?: SearchValidatedReferenceTarget;
    maxResponseBytes: number;
}): SearchGroupedResponseEnvelope {
    const envelope = input.envelope;
    if (envelope.status !== "ok" || !envelope.results[0]) return envelope;
    const top = envelope.results[0];
    const hydrated = envelope.hydratedExactSource;
    const rawExcerpt = hydrated ? undefined : input.sourceExcerpt;
    const hasMatchingTopSource = (candidate: SearchSourceExcerpt | undefined): candidate is SearchSourceExcerpt => Boolean(
        candidate
        && top.target.symbolId
        && candidate.file === top.target.file
        && candidate.symbolId === top.target.symbolId,
    );
    const validHydrated = hasMatchingTopSource(hydrated) ? hydrated : undefined;
    const validExcerpt = hasMatchingTopSource(rawExcerpt) ? rawExcerpt : undefined;
    const source = validHydrated ?? validExcerpt;

    const referenceTargetAction: SearchRecommendedNextAction | undefined = (() => {
        if (!input.referenceSeeking || !input.referenceTarget) return undefined;
        const symbolId = input.referenceTarget.symbolId?.trim();
        const file = input.referenceTarget.file?.trim();
        if (!symbolId || !file) return undefined;
        if (input.referenceTarget.span && !validSpan(input.referenceTarget.span)) return undefined;
        const targetIndex = envelope.results.findIndex(
            (result) => result.target.symbolId === symbolId && result.target.file === file,
        );
        return {
            ...(targetIndex >= 0 ? { resultIndex: targetIndex } : {}),
            tool: "call_graph",
            args: {
                path: path.resolve(envelope.codebaseRoot ?? envelope.path),
                symbolRef: {
                    file,
                    symbolId,
                    ...(input.referenceTarget.span ? { span: input.referenceTarget.span } : {}),
                },
                direction: input.referenceDirection ?? "both",
            },
            reason: "Inspect the call graph for the requested symbol to verify relationship evidence.",
        };
    })();

    if (!source && !referenceTargetAction) return envelope;
    const candidate: SearchGroupedResponseEnvelope = validExcerpt
        ? { ...envelope, results: [{ ...top, sourceExcerpt: validExcerpt }, ...envelope.results.slice(1)] }
        : { ...envelope };
    if (referenceTargetAction) {
        candidate.recommendedNextAction = referenceTargetAction;
    } else if (source) {
        const action = candidate.recommendedNextAction;
        const context = (action?.args.open_symbol as { context?: { preset?: string; query?: string } } | undefined)?.context;
        if (source.truncated && !source.completeSymbolReturned && !input.referenceSeeking
            && action?.tool === "read_file" && action.resultIndex === 0
            && (context?.preset === "definition" || (context?.preset === "implementation" && !context.query))
            && source.returnedSpan.startLine === source.span.startLine && source.returnedSpan.endLine < source.span.endLine) {
            const start = source.returnedSpan.endLine + 1;
            const args = { ...action.args };
            delete args.open_symbol;
            candidate.recommendedNextAction = {
                ...action,
                args: { ...args, start_line: start, end_line: Math.min(source.span.endLine, start + source.returnedSpan.endLine - source.returnedSpan.startLine) },
                reason: "Continue reading the symbol after the source already shown.",
            };
        } else if (source.completeSymbolReturned && !source.truncated && action?.tool === "read_file" && action.resultIndex === 0) {
            if (!input.referenceSeeking || input.referenceTargetRequired) {
                delete candidate.recommendedNextAction;
            } else if (top.navigation?.graph === "ready") {
                candidate.recommendedNextAction = {
                    resultIndex: 0,
                    tool: "call_graph",
                    args: {
                        path: path.resolve(envelope.codebaseRoot ?? envelope.path),
                        symbolRef: {
                            file: top.target.file,
                            symbolId: top.target.symbolId,
                            ...(top.target.span ? { span: top.target.span } : {}),
                        },
                        direction: input.referenceDirection ?? "both",
                    },
                    reason: "Top symbol source is already inline. Inspect its call graph for relationship evidence.",
                };
            }
        }
    }
    if (Buffer.byteLength(JSON.stringify(candidate), "utf8") <= input.maxResponseBytes) {
        return candidate;
    }
    // If adding an optional peer excerpt overflowed the budget, still preserve the validated target graph action.
    if (validExcerpt && referenceTargetAction) {
        const actionOnlyCandidate: SearchGroupedResponseEnvelope = {
            ...envelope,
            recommendedNextAction: referenceTargetAction,
        };
        if (Buffer.byteLength(JSON.stringify(actionOnlyCandidate), "utf8") <= input.maxResponseBytes) {
            return actionOnlyCandidate;
        }
    }
    return envelope;
}
