import * as path from "node:path";
import type { SymbolRecord, SymbolRegistry } from "@satori-code/core";
import { readCurrentSourceEvidence } from "./current-source-symbols.js";
import type { SearchResultLike } from "./search-lexical-scoring.js";

/**
 * Dedicated symbol-metadata BM25 retrieval owner (flag-gated experiment).
 *
 * Scores registry metadata only: symbol name, qualifiedName and file path.
 * Source bodies are never indexed and never influence the rank; they are
 * read only to materialize bounded excerpts for already-selected symbols.
 * No label bonuses, path biases or tuned rank boosts are applied here.
 */
export const SYMBOL_METADATA_BM25_LIMIT = 12;

/** Conventional documented BM25 saturation and length-normalization constants. */
const BM25_K1 = 1.2;
const BM25_B = 0.75;

/** Bounded declaration-start excerpt: at most this many lines per symbol. */
const MAX_EXCERPT_LINES = 80;

const SHA256_HEX = /^[a-f0-9]{64}$/;

/**
 * Identifier segmentation mirrors core/src/core/search-projections.ts: the
 * identifier-token pattern keeps punctuation from sticking to terms, and the
 * two camel/acronym-boundary replacements split both lower-to-upper
 * transitions and uppercase runs (HTTPServer -> HTTP Server).
 */
const IDENTIFIER_TOKEN_PATTERN = /[\p{L}\p{N}_$]+/gu;

export function splitIdentifierComponents(token: string): string[] {
    return token
        .replace(/([\p{Ll}\p{N}])([\p{Lu}])/gu, "$1 $2")
        .replace(/([\p{Lu}])([\p{Lu}][\p{Ll}])/gu, "$1 $2")
        .split(/[_$\s]+/u)
        .filter(Boolean);
}

/**
 * Tokenize one metadata field into a term multiset holding both the original
 * spelling of each identifier token and its camel/acronym/snake components,
 * lowercased. Query and document sides share this tokenizer so split-name
 * queries meet split-name metadata without any source-body vocabulary.
 */
/**
 * Fast ASCII-path equivalent of `tokenizeMetadataField` that avoids Unicode
 * regex overhead and per-token intermediate string/array allocations while
 * falling back to the exact Unicode regex for any non-ASCII input.
 */
function tokenizeMetadataFieldInto(value: string, out: string[]): void {
    const len = value.length;
    if (len === 0) return;
    for (let i = 0; i < len; i += 1) {
        if (value.charCodeAt(i) >= 128) {
            for (const token of value.match(IDENTIFIER_TOKEN_PATTERN) ?? []) {
                const original = token.toLowerCase();
                out.push(original);
                for (const part of splitIdentifierComponents(token)) {
                    const term = part.toLowerCase();
                    if (term.length > 0 && term !== original) {
                        out.push(term);
                    }
                }
            }
            return;
        }
    }
    let i = 0;
    while (i < len) {
        // Advance to start of [A-Za-z0-9_$]
        while (i < len) {
            const c = value.charCodeAt(i);
            if (
                (c >= 97 && c <= 122) // a-z
                || (c >= 65 && c <= 90) // A-Z
                || (c >= 48 && c <= 57) // 0-9
                || c === 95 // _
                || c === 36 // $
            ) {
                break;
            }
            i += 1;
        }
        if (i >= len) break;
        const start = i;
        let hasSplitBoundary = false;
        let prevKind = 0; // 1=lower/digit, 2=upper, 3=sep(_/$)
        while (i < len) {
            const c = value.charCodeAt(i);
            let kind: number;
            if ((c >= 97 && c <= 122) || (c >= 48 && c <= 57)) kind = 1;
            else if (c >= 65 && c <= 90) kind = 2;
            else if (c === 95 || c === 36) kind = 3;
            else break;
            if (kind === 3) {
                hasSplitBoundary = true;
            } else if (prevKind === 1 && kind === 2) {
                hasSplitBoundary = true;
            } else if (prevKind === 2 && kind === 2 && i + 1 < len) {
                const next = value.charCodeAt(i + 1);
                if (next >= 97 && next <= 122) hasSplitBoundary = true;
            }
            prevKind = kind;
            i += 1;
        }
        const token = value.slice(start, i);
        const original = token.toLowerCase();
        out.push(original);
        if (!hasSplitBoundary) continue;
        // Split on _/$, lower/digit->upper, and upper->upper+lower
        let partStart = 0;
        const tLen = token.length;
        for (let j = 0; j < tLen; j += 1) {
            const c = token.charCodeAt(j);
            if (c === 95 || c === 36) {
                if (j > partStart) {
                    const part = original.slice(partStart, j);
                    if (part !== original) out.push(part);
                }
                partStart = j + 1;
                continue;
            }
            if (j > partStart) {
                const prev = token.charCodeAt(j - 1);
                const prevLowerOrDigit = (prev >= 97 && prev <= 122) || (prev >= 48 && prev <= 57);
                const curUpper = c >= 65 && c <= 90;
                const prevUpper = prev >= 65 && prev <= 90;
                const nextLower = j + 1 < tLen && token.charCodeAt(j + 1) >= 97 && token.charCodeAt(j + 1) <= 122;
                if ((prevLowerOrDigit && curUpper) || (prevUpper && curUpper && nextLower)) {
                    const part = original.slice(partStart, j);
                    if (part !== original) out.push(part);
                    partStart = j;
                }
            }
        }
        if (tLen > partStart) {
            const part = original.slice(partStart, tLen);
            if (part !== original) out.push(part);
        }
    }
}

export function tokenizeMetadataField(value: string): string[] {
    const terms: string[] = [];
    tokenizeMetadataFieldInto(value, terms);
    return terms;
}

type MetadataPosting = {
    doc: number;
    tf: number;
};

type SymbolMetadataCorpus = {
    manifestHash: string;
    docs: SymbolRecord[];
    docLengths: number[];
    averageLength: number;
    postings: Map<string, MetadataPosting[]>;
    idf: Map<string, number>;
    /** Manifest file hash by path, immutable per supplied manifest hash. */
    manifestHashesByPath: Map<string, string>;
};

function buildSymbolMetadataCorpus(registry: SymbolRegistry, manifestHash: string): SymbolMetadataCorpus {
    // Corpus is every non-file named published symbol; production paths,
    // test paths and generated paths all enter on equal terms.
    const docs = registry.symbols
        .filter((symbol) => symbol.kind !== "file"
            && typeof symbol.name === "string"
            && symbol.name.length > 0);
    const docLengths = new Array<number>(docs.length);
    const postings = new Map<string, MetadataPosting[]>();
    const fileTermsCache = new Map<string, string[]>();
    const scratchTerms: string[] = [];
    const counts = new Map<string, number>();
    let totalLength = 0;
    for (let doc = 0; doc < docs.length; doc += 1) {
        const symbol = docs[doc]!;
        counts.clear();
        scratchTerms.length = 0;
        tokenizeMetadataFieldInto(symbol.name ?? "", scratchTerms);
        const qualifiedName = symbol.qualifiedName ?? "";
        if (qualifiedName === (symbol.name ?? "")) {
            const nameLen = scratchTerms.length;
            for (let k = 0; k < nameLen; k += 1) {
                scratchTerms.push(scratchTerms[k]!);
            }
        } else {
            tokenizeMetadataFieldInto(qualifiedName, scratchTerms);
        }
        const file = symbol.file ?? "";
        let fileTerms = fileTermsCache.get(file);
        if (!fileTerms) {
            fileTerms = [];
            tokenizeMetadataFieldInto(file, fileTerms);
            fileTermsCache.set(file, fileTerms);
        }
        const length = scratchTerms.length + fileTerms.length;
        docLengths[doc] = length;
        totalLength += length;
        for (let k = 0; k < scratchTerms.length; k += 1) {
            const term = scratchTerms[k]!;
            counts.set(term, (counts.get(term) ?? 0) + 1);
        }
        for (let k = 0; k < fileTerms.length; k += 1) {
            const term = fileTerms[k]!;
            counts.set(term, (counts.get(term) ?? 0) + 1);
        }
        for (const [term, tf] of counts) {
            const posting = postings.get(term);
            if (posting) {
                posting.push({ doc, tf });
            } else {
                postings.set(term, [{ doc, tf }]);
            }
        }
    }
    const idf = new Map<string, number>();
    for (const [term, posting] of postings) {
        const df = posting.length;
        // Positive Robertson-Sparck Jones IDF with the conventional +1
        // inside the logarithm: every matching term contributes >= 0.
        idf.set(term, Math.log(1 + (docs.length - df + 0.5) / (df + 0.5)));
    }
    return {
        manifestHash,
        docs,
        docLengths,
        averageLength: docs.length > 0 && totalLength > 0 ? totalLength / docs.length : 1,
        postings,
        idf,
        manifestHashesByPath: new Map(registry.manifest.files.map((file) => [file.path, file.hash])),
    };
}

/**
 * Cached metadata postings keyed by registry object identity and validated
 * against the supplied manifest hash. A new publication (or a new hash on
 * the same object) rebuilds; re-ranking never retokenizes the registry.
 */
const corpusByRegistry = new WeakMap<SymbolRegistry, SymbolMetadataCorpus>();

function getSymbolMetadataCorpus(registry: SymbolRegistry, manifestHash: string): SymbolMetadataCorpus {
    const cached = corpusByRegistry.get(registry);
    if (cached && cached.manifestHash === manifestHash) {
        return cached;
    }
    const corpus = buildSymbolMetadataCorpus(registry, manifestHash);
    corpusByRegistry.set(registry, corpus);
    return corpus;
}

function compareInstanceId(left: string, right: string): number {
    return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Rank registry symbol metadata with standard in-memory BM25 over name,
 * qualifiedName and file-path terms. Only documents sharing at least one
 * query term are scored or filtered; the request accepts filter applies to
 * those candidates before the bounded selection, so rejected leaders never
 * consume the limit budget. Ties break deterministically on
 * symbolInstanceId.
 */
export function rankSymbolMetadataBm25(input: {
    registry: SymbolRegistry;
    registryManifestHash: string;
    query: string;
    limit: number;
    accepts: (symbol: SymbolRecord) => boolean;
}): Array<{ symbol: SymbolRecord; score: number }> {
    const limit = Number.isSafeInteger(input.limit) ? Math.max(0, input.limit) : 0;
    if (limit === 0) {
        return [];
    }
    const corpus = getSymbolMetadataCorpus(input.registry, input.registryManifestHash);
    if (corpus.docs.length === 0) {
        return [];
    }
    const queryTerms = [...new Set(tokenizeMetadataField(input.query))];
    if (queryTerms.length === 0) {
        return [];
    }
    const scores = new Map<number, number>();
    for (const term of queryTerms) {
        const posting = corpus.postings.get(term);
        const termIdf = corpus.idf.get(term);
        if (!posting || termIdf === undefined) {
            continue;
        }
        for (const { doc, tf } of posting) {
            const docLength = corpus.docLengths[doc] ?? 0;
            const denominator = tf + BM25_K1 * (1 - BM25_B + BM25_B * (docLength / corpus.averageLength));
            const increment = denominator > 0 ? termIdf * ((tf * (BM25_K1 + 1)) / denominator) : 0;
            scores.set(doc, (scores.get(doc) ?? 0) + increment);
        }
    }
    return [...scores.entries()]
        .filter(([doc]) => input.accepts(corpus.docs[doc] as SymbolRecord))
        .map(([doc, score]) => ({ symbol: corpus.docs[doc] as SymbolRecord, score }))
        .sort((left, right) => right.score - left.score
            || compareInstanceId(left.symbol.symbolInstanceId, right.symbol.symbolInstanceId))
        .slice(0, limit);
}

function throwIfAborted(signal: AbortSignal | undefined): void {
    if (!signal || !signal.aborted) {
        return;
    }
    // Cancellation propagates as a failure; it must never degrade into an
    // empty but successful candidate list.
    if (typeof signal.throwIfAborted === "function") {
        signal.throwIfAborted();
    }
    throw (signal.reason as unknown) ?? new Error("Symbol metadata BM25 retrieval aborted.");
}

/**
 * Materialize the top-ranked accepted symbols as bounded declaration-start
 * excerpts from actual current source. Each selected file is read at most
 * once per request through the existing source-evidence owner; results are
 * then emitted in the original BM25 rank order (not file-grouped read
 * order) so downstream fusion consumes the true rank. Admission requires
 * the observed full-file hash to equal both the symbol fileHash and the
 * registry manifest file hash, plus agreement on the canonical root and
 * relative file. Hash mismatches, invalid spans and out-of-file spans are
 * rejected, never admitted. The excerpt holds at most 80 lines from the
 * declaration start with a truthfully adjusted endLine; byte bounds are
 * derived from the actual byte slice when the published symbol has byte
 * bounds. Owner identity
 * follows the supplement conventions with the full published symbol as the
 * canonical owner; the actual BM25 score is reported with the lexical_rank
 * backend kind so traces identify this arm's scoring accurately.
 */
export async function retrieveSymbolMetadataBm25Candidates(input: {
    registry: SymbolRegistry;
    registryManifestHash: string;
    query: string;
    codebaseRoot: string;
    accepts: (symbol: SymbolRecord) => boolean;
    signal?: AbortSignal;
    readSourceEvidence?: typeof readCurrentSourceEvidence;
}): Promise<SearchResultLike[]> {
    throwIfAborted(input.signal);
    const corpus = getSymbolMetadataCorpus(input.registry, input.registryManifestHash);
    const ranked = rankSymbolMetadataBm25({
        registry: input.registry,
        registryManifestHash: input.registryManifestHash,
        query: input.query,
        limit: SYMBOL_METADATA_BM25_LIMIT,
        accepts: input.accepts,
    });
    throwIfAborted(input.signal);
    if (ranked.length === 0) {
        return [];
    }
    // Reads group by file, but emission below follows the original rank, so
    // interleaved file scores keep their BM25 order for downstream fusion.
    const selected = ranked.slice(0, SYMBOL_METADATA_BM25_LIMIT);
    const symbolsByFile = new Map<string, Array<{ symbol: SymbolRecord; score: number }>>();
    const filesInRankOrder: string[] = [];
    for (const entry of selected) {
        const existing = symbolsByFile.get(entry.symbol.file);
        if (existing) {
            existing.push(entry);
        } else {
            symbolsByFile.set(entry.symbol.file, [entry]);
            filesInRankOrder.push(entry.symbol.file);
        }
    }
    const read = input.readSourceEvidence ?? readCurrentSourceEvidence;
    // The coordinator passes the canonical effective root; evidence from any
    // other root is rejected even when its file hash matches.
    const expectedCanonicalRoot = path.resolve(input.codebaseRoot);
    // Bounded to at most SYMBOL_METADATA_BM25_LIMIT (12) distinct files; read
    // concurrently and then process in exact rank order for identical output.
    const loadedByFile = await Promise.all(filesInRankOrder.map(async (file) => {
        const manifestHash = corpus.manifestHashesByPath.get(file);
        if (!manifestHash || !SHA256_HEX.test(manifestHash)) {
            return { file, manifestHash: undefined, evidence: undefined };
        }
        try {
            const evidence = await read(input.codebaseRoot, file);
            return { file, manifestHash, evidence };
        } catch {
            return { file, manifestHash, evidence: undefined };
        }
    }));
    throwIfAborted(input.signal);
    const admitted = new Map<string, SearchResultLike>();
    for (const { file, manifestHash, evidence } of loadedByFile) {
        if (!manifestHash || !evidence || evidence.relativeFile !== file || evidence.observedHash !== manifestHash) {
            continue;
        }
        if (path.resolve(evidence.canonicalRoot) !== expectedCanonicalRoot) {
            continue;
        }
        const lines = evidence.source.split(/\r\n?|\n/);
        const sourceBytes = Buffer.from(evidence.sourceBytes);
        for (const { symbol, score } of symbolsByFile.get(file) ?? []) {
            if (admitted.size >= SYMBOL_METADATA_BM25_LIMIT) {
                break;
            }
            if (admitted.has(symbol.symbolInstanceId)
                || symbol.file !== file || symbol.fileHash !== evidence.observedHash
                || !SHA256_HEX.test(symbol.fileHash)) {
                continue;
            }
            const { startLine, endLine } = symbol.span;
            if (!Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine)
                || startLine < 1 || endLine < startLine
                || startLine > lines.length || endLine > lines.length) {
                continue;
            }
            const boundedEndLine = Math.min(endLine, startLine + MAX_EXCERPT_LINES - 1);
            let content: string;
            let byteSpan: { startByte: number; endByte: number } | undefined;
            if (symbol.span.startByte !== undefined || symbol.span.endByte !== undefined) {
                const { startByte, endByte } = symbol.span;
                if (typeof startByte !== "number" || typeof endByte !== "number"
                    || !Number.isSafeInteger(startByte) || !Number.isSafeInteger(endByte)
                    || startByte < 0 || endByte < startByte || endByte > sourceBytes.length) {
                    continue;
                }
                const ownerBytes = sourceBytes.subarray(startByte, endByte);
                content = ownerBytes.toString("utf8");
                // Preserve CRLF and Unicode bytes; a line-normalized excerpt
                // cannot truthfully reuse the full owner's byte bounds.
                if (!Buffer.from(content).equals(ownerBytes)) continue;
                let lineBreakCount = 0;
                for (const match of content.matchAll(/\r\n?|\n/g)) {
                    if (++lineBreakCount === MAX_EXCERPT_LINES) {
                        content = content.slice(0, match.index);
                        break;
                    }
                }
                byteSpan = { startByte, endByte: startByte + Buffer.byteLength(content) };
            } else {
                content = lines.slice(startLine - 1, boundedEndLine).join("\n");
            }
            if (content.length === 0) {
                continue;
            }
            admitted.set(symbol.symbolInstanceId, {
                relativePath: file,
                language: symbol.language,
                symbolKind: symbol.kind,
                symbolLabel: symbol.label,
                symbolId: symbol.symbolKey,
                ownerSymbolKey: symbol.symbolKey,
                ownerSymbolInstanceId: symbol.symbolInstanceId,
                startLine,
                endLine: boundedEndLine,
                ...byteSpan,
                content,
                score,
                backendScoreKind: "lexical_rank",
            });
        }
        if (admitted.size >= SYMBOL_METADATA_BM25_LIMIT) {
            break;
        }
    }
    return selected
        .map(({ symbol }) => admitted.get(symbol.symbolInstanceId))
        .filter((result): result is SearchResultLike => result !== undefined);
}
