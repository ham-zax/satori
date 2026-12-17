import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import type { SymbolRecord, SymbolRegistry } from '../symbols';
import { snapshotSymbols } from './snapshot-index';

/** Conventional documented BM25 saturation and length-normalization constants. */
const BM25_K1 = 1.2;
const BM25_B = 0.75;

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
};

/** Elapsed-time budget between event-loop yields while chunk-building a corpus. */
const CORPUS_YIELD_BUDGET_MS = 6;
/** Docs appended per slice before the elapsed-time yield check. */
const CORPUS_SLICE_DOCS = 256;

type SymbolMetadataCorpusBuilder = {
    docs: SymbolRecord[];
    docLengths: number[];
    postings: Map<string, MetadataPosting[]>;
    fileTermsCache: Map<string, string[]>;
    scratchTerms: string[];
    counts: Map<string, number>;
    totalLength: number;
};

function createSymbolMetadataCorpusBuilder(registry: SymbolRegistry): SymbolMetadataCorpusBuilder {
    // Corpus is every non-file named published symbol; production paths,
    // test paths and generated paths all enter on equal terms.
    const docs = registry.symbols
        .filter((symbol) => symbol.kind !== "file"
            && typeof symbol.name === "string"
            && symbol.name.length > 0);
    return {
        docs,
        docLengths: new Array<number>(docs.length),
        postings: new Map<string, MetadataPosting[]>(),
        fileTermsCache: new Map<string, string[]>(),
        scratchTerms: [],
        counts: new Map<string, number>(),
        totalLength: 0,
    };
}

function appendSymbolMetadataCorpusRange(builder: SymbolMetadataCorpusBuilder, startDoc: number, endDoc: number): void {
    const { docs, docLengths, postings, fileTermsCache, scratchTerms, counts } = builder;
    for (let doc = startDoc; doc < endDoc; doc += 1) {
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
        builder.totalLength += length;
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
}

export function metadataIdf(count: number, df: number) {
    return Math.log(1 + (count - df + 0.5) / (df + 0.5));
}

function finishSymbolMetadataCorpus(builder: SymbolMetadataCorpusBuilder, manifestHash: string): SymbolMetadataCorpus {
    const { docs, docLengths, postings } = builder;
    const idf = new Map<string, number>();
    for (const [term, posting] of postings) {
        const df = posting.length;
        // Positive Robertson-Sparck Jones IDF with the conventional +1
        // inside the logarithm: every matching term contributes >= 0.
        idf.set(term, metadataIdf(docs.length, df));
    }
    return {
        manifestHash,
        docs,
        docLengths,
        averageLength: docs.length > 0 && builder.totalLength > 0 ? builder.totalLength / docs.length : 1,
        postings,
        idf,
    };
}

export function buildSymbolMetadataCorpus(registry: SymbolRegistry, manifestHash: string): SymbolMetadataCorpus {
    const builder = createSymbolMetadataCorpusBuilder(registry);
    appendSymbolMetadataCorpusRange(builder, 0, builder.docs.length);
    return finishSymbolMetadataCorpus(builder, manifestHash);
}

/** Cached corpus for this registry identity + hash, without building one. */
export function getCachedSymbolMetadataCorpus(
    registry: SymbolRegistry,
    manifestHash: string,
): SymbolMetadataCorpus | undefined {
    const cached = corpusByRegistry.get(registry);
    return cached && cached.manifestHash === manifestHash ? cached : undefined;
}

/**
 * Chunked corpus build for background snapshot packing: reuses the cached
 * corpus when present, otherwise appends docs in slices and yields to the
 * event loop whenever the elapsed-time budget is exceeded, so a large
 * registry never stalls interactive work on the main thread. The result is
 * identical to `buildSymbolMetadataCorpus` and is cached for later ranking.
 */
export async function buildSymbolMetadataCorpusChunked(
    registry: SymbolRegistry,
    manifestHash: string,
): Promise<SymbolMetadataCorpus> {
    const cached = getCachedSymbolMetadataCorpus(registry, manifestHash);
    if (cached) return cached;
    const builder = createSymbolMetadataCorpusBuilder(registry);
    let budgetStart = performance.now();
    for (let start = 0; start < builder.docs.length; start += CORPUS_SLICE_DOCS) {
        appendSymbolMetadataCorpusRange(builder, start, Math.min(builder.docs.length, start + CORPUS_SLICE_DOCS));
        if (performance.now() - budgetStart >= CORPUS_YIELD_BUDGET_MS) {
            await yieldToEventLoop();
            budgetStart = performance.now();
        }
    }
    const corpus = finishSymbolMetadataCorpus(builder, manifestHash);
    corpusByRegistry.set(registry, corpus);
    return corpus;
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
    const native = snapshotSymbols.get(input.registry);
    if (native && native.manifestHash === input.registryManifestHash) {
        const hits: Array<{ symbol: SymbolRecord; score: number }> = [];
        for (const { id, score } of native.directory.rank([...new Set(tokenizeMetadataField(input.query))])) {
            const symbol = native.row(id);
            if (input.accepts(symbol)) hits.push({ symbol, score });
            if (hits.length === limit) break;
        }
        return hits;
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
