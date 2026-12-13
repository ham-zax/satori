import * as path from "node:path";
import { rankSymbolMetadataBm25 } from "@satori-code/core";
export { rankSymbolMetadataBm25, splitIdentifierComponents, tokenizeMetadataField } from "@satori-code/core";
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

/** Bounded declaration-start excerpt: at most this many lines per symbol. */
const MAX_EXCERPT_LINES = 80;

const SHA256_HEX = /^[a-f0-9]{64}$/;

const manifestHashes = new WeakMap<SymbolRegistry, { hash: string; files: Map<string, string> }>();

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
    let hashes = manifestHashes.get(input.registry);
    if (!hashes || hashes.hash !== input.registryManifestHash) {
        hashes = { hash: input.registryManifestHash, files: new Map(input.registry.manifest.files.map(f => [f.path, f.hash])) };
        manifestHashes.set(input.registry, hashes);
    }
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
        const manifestHash = hashes.files.get(file);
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
