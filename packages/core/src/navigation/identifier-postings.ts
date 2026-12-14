import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { SATORI_IDENTIFIER_POSTINGS_VERSION } from '../runtime-contract';
import { compareContractStrings } from '../utils/compare-contract-strings';

export const IDENTIFIER_POSTINGS_FILE_NAME = `identifier-postings.v${SATORI_IDENTIFIER_POSTINGS_VERSION}.bin`;

/**
 * Provisional per-file unique-token cap. Generated assets such as tokenizer
 * tables (e.g. 120k+ unique tokens in one file) are recorded with `indexed=0`
 * and always fall back to authorized disk verification, keeping the artifact
 * compact with zero false negatives.
 */
export const IDENTIFIER_POSTINGS_MAX_TOKENS_PER_FILE = 16_384;

const IDENTIFIER_POSTINGS_MAGIC = Buffer.from('SATID001', 'ascii');
const HEADER_BYTES = 40;
const DIGEST_BYTES = 32;
const TERM_META_STRIDE = 12;
export const MAX_IDENTIFIER_POSTINGS_BYTES = 128 * 1024 * 1024;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const ASCII_IDENTIFIER_TOKEN_RE = /[0-9A-Za-z_$]+/g;
const UNICODE_IDENTIFIER_TOKEN_RE = /[\p{ID_Continue}$\u200C\u200D]+/gu;
const LINE_BREAK_RE = /[\r\n]/;
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

export interface IdentifierPostingsFileInput {
    readonly path: string;
    readonly hash?: string;
    /** `null` or `undefined` marks the file unindexed (always falls back to disk verification). */
    readonly tokens: readonly string[] | ReadonlySet<string> | null | undefined;
}

export interface IdentifierPostingsFileRecord {
    readonly path: string;
    readonly hash: string;
    readonly indexed: boolean;
}

export interface IdentifierPostingsDeltaInput {
    /** Added or modified files with their freshly extracted tokens (or `null` if capped/unindexed). */
    readonly replaced: readonly IdentifierPostingsFileInput[];
    /** Relative paths removed from the Publication. */
    readonly deletedPaths: readonly string[];
}

export interface IdentifierCandidatesResult {
    /** Published files whose whole-file exact identifier index is proven valid for the expected hash. */
    readonly indexedPaths: ReadonlySet<string>;
    /** Union of candidate files across all queried identifiers (excluding unindexed files; callers treat !indexedPaths as candidates). */
    readonly candidatePaths: ReadonlySet<string>;
    /**
     * Per-identifier candidate sets (trimmed identifier -> candidate paths, or `null` when
     * the identifier cannot be safely prefiltered and requires scanning every eligible file).
     */
    readonly perIdentifierCandidates: ReadonlyMap<string, ReadonlySet<string> | null>;
    /** Document frequency per queried identifier token-intersection minimum (diagnostic / adaptive grouping). */
    readonly minPostingFrequencyByIdentifier: ReadonlyMap<string, number>;
    /** True when every queried identifier was safely prefilterable; false if any identifier fell back. */
    readonly allSupported: boolean;
}

export type IdentifierPostingsReadResult =
    | { status: 'ok'; index: IdentifierPostingsIndex }
    | { status: 'missing' | 'corrupt' | 'incompatible'; reason: string };

function normalizeRelativePath(value: string): string {
    return value.replace(/\\/g, '/').replace(/^\/+/, '');
}

function normalizeSha256(hash?: string): string | null {
    if (typeof hash !== 'string') return null;
    const normalized = hash.trim().toLowerCase();
    return SHA256_HEX_RE.test(normalized) ? normalized : null;
}

/**
 * Extract the unique maximal `[\p{ID_Continue}$\u200C\u200D]+` tokens from
 * complete UTF-8 source text, matching the exact boundary character class in
 * `exact-reference-search.ts`.
 *
 * Returns `null` when the file exceeds `maxTokensPerFile` so callers mark it
 * unindexed and always verify it from disk (zero false negatives).
 */
export function extractWholeFileIdentifierTokens(
    source: string,
    maxTokensPerFile: number = IDENTIFIER_POSTINGS_MAX_TOKENS_PER_FILE,
): string[] | null {
    const cap = Number.isFinite(maxTokensPerFile) ? Math.max(0, Math.floor(maxTokensPerFile)) : Number.POSITIVE_INFINITY;
    const seen = new Set<string>();
    const regex = Buffer.byteLength(source, 'utf8') !== source.length
        ? UNICODE_IDENTIFIER_TOKEN_RE
        : ASCII_IDENTIFIER_TOKEN_RE;
    regex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(source)) !== null) {
        const token = match[0];
        if (!seen.has(token)) {
            if (seen.size >= cap) return null;
            seen.add(token);
        }
    }
    return [...seen];
}

/**
 * Extract provably required maximal `ID_PART` tokens for an exact-reference query.
 * Returns `null` when the query cannot be safely prefiltered (empty, line break,
 * lone UTF-16 surrogate, or zero `ID_PART` runs), ensuring full-scan fallback.
 */
export function extractExactIdentifierQueryTokens(rawIdentifier: string): string[] | null {
    const identifier = rawIdentifier.trim();
    if (!identifier) return null;
    if (LINE_BREAK_RE.test(identifier)) return null;
    if (LONE_SURROGATE_RE.test(identifier)) return null;
    const regex = Buffer.byteLength(identifier, 'utf8') !== identifier.length
        ? UNICODE_IDENTIFIER_TOKEN_RE
        : ASCII_IDENTIFIER_TOKEN_RE;
    regex.lastIndex = 0;
    const tokens: string[] = [];
    const seen = new Set<string>();
    let match: RegExpExecArray | null;
    while ((match = regex.exec(identifier)) !== null) {
        const token = match[0];
        if (!seen.has(token)) {
            seen.add(token);
            tokens.push(token);
        }
    }
    return tokens.length > 0 ? tokens : null;
}

class GrowableBuffer {
    buf: Buffer;
    pos = 0;

    constructor(initialCapacity: number) {
        this.buf = Buffer.allocUnsafe(Math.max(64, initialCapacity));
    }

    ensure(extraBytes: number): void {
        const needed = this.pos + extraBytes;
        if (needed <= this.buf.length) return;
        let nextCap = this.buf.length;
        while (nextCap < needed) nextCap *= 2;
        const next = Buffer.allocUnsafe(nextCap);
        this.buf.copy(next, 0, 0, this.pos);
        this.buf = next;
    }

    writeBufferSlice(source: Buffer, start: number, end: number): void {
        const len = end - start;
        if (len <= 0) return;
        this.ensure(len);
        source.copy(this.buf, this.pos, start, end);
        this.pos += len;
    }

    writeVarintsFromArray(docIds: readonly number[]): void {
        const count = docIds.length;
        this.ensure(count * 5);
        const buf = this.buf;
        let pos = this.pos;
        let prev = 0;
        for (let i = 0; i < count; i++) {
            let v = (docIds[i]! - prev) >>> 0;
            prev = docIds[i]!;
            while (v >= 0x80) {
                buf[pos++] = (v & 0x7f) | 0x80;
                v >>>= 7;
            }
            buf[pos++] = v & 0x7f;
        }
        this.pos = pos;
    }

    writeVarintsFromInt32(scratch: Int32Array, count: number): void {
        this.ensure(count * 5);
        const buf = this.buf;
        let pos = this.pos;
        let prev = 0;
        for (let i = 0; i < count; i++) {
            let v = (scratch[i]! - prev) >>> 0;
            prev = scratch[i]!;
            while (v >= 0x80) {
                buf[pos++] = (v & 0x7f) | 0x80;
                v >>>= 7;
            }
            buf[pos++] = v & 0x7f;
        }
        this.pos = pos;
    }

    writeMergedVarints(scratch: Int32Array, oldLen: number, newDocIds: readonly number[]): number {
        const newLen = newDocIds.length;
        this.ensure((oldLen + newLen) * 5);
        const buf = this.buf;
        let pos = this.pos;
        let i = 0;
        let j = 0;
        let prev = 0;
        let df = 0;
        while (i < oldLen && j < newLen) {
            const a = scratch[i]!;
            const b = newDocIds[j]!;
            let next: number;
            if (a < b) {
                next = a;
                i++;
            } else if (a > b) {
                next = b;
                j++;
            } else {
                next = a;
                i++;
                j++;
            }
            let v = (next - prev) >>> 0;
            prev = next;
            while (v >= 0x80) {
                buf[pos++] = (v & 0x7f) | 0x80;
                v >>>= 7;
            }
            buf[pos++] = v & 0x7f;
            df++;
        }
        while (i < oldLen) {
            const next = scratch[i++]!;
            let v = (next - prev) >>> 0;
            prev = next;
            while (v >= 0x80) {
                buf[pos++] = (v & 0x7f) | 0x80;
                v >>>= 7;
            }
            buf[pos++] = v & 0x7f;
            df++;
        }
        while (j < newLen) {
            const next = newDocIds[j++]!;
            let v = (next - prev) >>> 0;
            prev = next;
            while (v >= 0x80) {
                buf[pos++] = (v & 0x7f) | 0x80;
                v >>>= 7;
            }
            buf[pos++] = v & 0x7f;
            df++;
        }
        this.pos = pos;
        return df;
    }

    subarray(): Buffer {
        return this.buf.subarray(0, this.pos);
    }
}

class GrowableUint32Triple {
    buf: Buffer;
    view: Uint32Array;
    count = 0;

    constructor(initialTriples: number) {
        const cap = Math.max(16, initialTriples);
        this.buf = Buffer.allocUnsafe(cap * 12);
        this.view = new Uint32Array(this.buf.buffer, this.buf.byteOffset, cap * 3);
    }

    push(a: number, b: number, c: number): void {
        const idx = this.count * 3;
        if (idx + 3 > this.view.length) {
            const nextTriples = (this.view.length / 3) * 2;
            const nextBuf = Buffer.allocUnsafe(nextTriples * 12);
            this.buf.copy(nextBuf, 0, 0, this.count * 12);
            this.buf = nextBuf;
            this.view = new Uint32Array(nextBuf.buffer, nextBuf.byteOffset, nextTriples * 3);
        }
        this.view[idx] = a >>> 0;
        this.view[idx + 1] = b >>> 0;
        this.view[idx + 2] = c >>> 0;
        this.count += 1;
    }

    subarray(): Buffer {
        return this.buf.subarray(0, this.count * 12);
    }
}

function encodeFileTable(files: readonly IdentifierPostingsFileRecord[]): Buffer {
    let total = 4;
    const pathBufs = new Array<Buffer>(files.length);
    const hashBufs = new Array<Buffer>(files.length);
    for (let i = 0; i < files.length; i++) {
        const pb = Buffer.from(files[i]!.path, 'utf8');
        if (pb.length > 0xffff) {
            throw new Error(`Identifier postings file path exceeds 65535 UTF-8 bytes: ${files[i]!.path}`);
        }
        pathBufs[i] = pb;
        hashBufs[i] = files[i]!.hash ? Buffer.from(files[i]!.hash, 'hex') : Buffer.alloc(32);
        total += 1 + 2 + pb.length + 32;
    }
    const out = Buffer.allocUnsafe(total);
    let pos = 0;
    out.writeUInt32LE(files.length, pos);
    pos += 4;
    for (let i = 0; i < files.length; i++) {
        out[pos++] = files[i]!.indexed ? 1 : 0;
        const pb = pathBufs[i]!;
        out.writeUInt16LE(pb.length, pos);
        pos += 2;
        pb.copy(out, pos);
        pos += pb.length;
        hashBufs[i]!.copy(out, pos);
        pos += 32;
    }
    return out;
}

function decodeFileTable(
    body: Buffer,
    offset: number,
    endOffset: number,
    expectedFileCount: number,
): { files: IdentifierPostingsFileRecord[]; pathToId: Map<string, number> } | null {
    if (offset + 4 > endOffset) return null;
    let pos = offset;
    const count = body.readUInt32LE(pos);
    pos += 4;
    if (count !== expectedFileCount) return null;
    const files = new Array<IdentifierPostingsFileRecord>(count);
    const pathToId = new Map<string, number>();
    let prevPath: string | undefined;
    for (let i = 0; i < count; i++) {
        if (pos + 3 > endOffset) return null;
        const flags = body[pos++]!;
        if ((flags & ~1) !== 0) return null;
        const pathLen = body.readUInt16LE(pos);
        pos += 2;
        if (pos + pathLen + 32 > endOffset) return null;
        const filePath = body.toString('utf8', pos, pos + pathLen);
        pos += pathLen;
        const hashBytes = body.subarray(pos, pos + 32);
        pos += 32;
        if (prevPath !== undefined && compareContractStrings(prevPath, filePath) >= 0) {
            return null;
        }
        prevPath = filePath;
        const indexed = (flags & 1) === 1;
        const hash = hashBytes.toString('hex');
        files[i] = { path: filePath, hash, indexed };
        pathToId.set(filePath, i);
    }
    if (pos !== endOffset) return null;
    return { files, pathToId };
}

function compareBufferSlice(buf: Buffer, start: number, end: number, needle: Buffer): number {
    const sliceLen = end - start;
    const minLen = Math.min(sliceLen, needle.length);
    for (let i = 0; i < minLen; i++) {
        const diff = buf[start + i]! - needle[i]!;
        if (diff !== 0) return diff;
    }
    return sliceLen - needle.length;
}

function finalizeArtifactBuffer(
    fileCount: number,
    termCount: number,
    maxTokensPerFile: number,
    fileTableBuf: Buffer,
    termBytesBuf: Buffer,
    termMetaBuf: Buffer,
    postingsBuf: Buffer,
    maxArtifactBytes: number,
): Buffer | null {
    const fileTableOffset = HEADER_BYTES;
    const termBytesOffset = fileTableOffset + fileTableBuf.length;
    const termMetaOffset = termBytesOffset + termBytesBuf.length;
    const postingsOffset = termMetaOffset + termMetaBuf.length;
    const bodyLength = postingsOffset + postingsBuf.length;
    const totalLength = bodyLength + DIGEST_BYTES;
    if (totalLength > maxArtifactBytes) {
        return null;
    }

    const full = Buffer.allocUnsafe(totalLength);
    IDENTIFIER_POSTINGS_MAGIC.copy(full, 0);
    full.writeUInt32LE(SATORI_IDENTIFIER_POSTINGS_VERSION, 8);
    full.writeUInt32LE(fileCount, 12);
    full.writeUInt32LE(termCount, 16);
    full.writeUInt32LE(maxTokensPerFile >>> 0, 20);
    full.writeUInt32LE(fileTableOffset, 24);
    full.writeUInt32LE(termBytesOffset, 28);
    full.writeUInt32LE(termMetaOffset, 32);
    full.writeUInt32LE(postingsOffset, 36);

    fileTableBuf.copy(full, fileTableOffset);
    termBytesBuf.copy(full, termBytesOffset);
    termMetaBuf.copy(full, termMetaOffset);
    postingsBuf.copy(full, postingsOffset);

    const digest = crypto.createHash('sha256').update(full.subarray(0, bodyLength)).digest();
    digest.copy(full, bodyLength);
    return full;
}

/**
 * Build a deterministic, immutable `SATID001` whole-file identifier postings
 * binary buffer from complete per-file token sets.
 *
 * Returns `null` when the artifact would exceed `maxArtifactBytes` (default
 * `MAX_IDENTIFIER_POSTINGS_BYTES`) so callers omit it and readers fall back
 * safely to authorized source verification without wasting work writing an
 * unreadable artifact.
 */
export function buildIdentifierPostingsBuffer(
    files: readonly IdentifierPostingsFileInput[],
    options?: { maxTokensPerFile?: number; maxArtifactBytes?: number },
): Buffer | null {
    const maxTokensPerFile = options?.maxTokensPerFile ?? IDENTIFIER_POSTINGS_MAX_TOKENS_PER_FILE;
    const maxArtifactBytes = Math.min(
        MAX_IDENTIFIER_POSTINGS_BYTES,
        Math.max(HEADER_BYTES + DIGEST_BYTES, Math.floor(options?.maxArtifactBytes ?? MAX_IDENTIFIER_POSTINGS_BYTES)),
    );
    const normalized = files
        .map((file) => {
            const relPath = normalizeRelativePath(file.path);
            const hash = normalizeSha256(file.hash);
            let tokens: readonly string[] | ReadonlySet<string> | null = null;
            if (hash && file.tokens != null) {
                const count = Array.isArray(file.tokens) ? file.tokens.length : (file.tokens as ReadonlySet<string>).size;
                if (count <= maxTokensPerFile) {
                    tokens = file.tokens;
                }
            }
            return {
                path: relPath,
                hash: hash ?? '',
                indexed: tokens !== null,
                tokens,
            };
        })
        .sort((left, right) => compareContractStrings(left.path, right.path));

    const fileRecords: IdentifierPostingsFileRecord[] = new Array(normalized.length);
    for (let docId = 0; docId < normalized.length; docId++) {
        const entry = normalized[docId]!;
        if (docId > 0 && normalized[docId - 1]!.path === entry.path) {
            throw new Error(`Duplicate file path in identifier postings build: ${entry.path}`);
        }
        fileRecords[docId] = { path: entry.path, hash: entry.hash, indexed: entry.indexed };
    }
    const fileTableBuf = encodeFileTable(fileRecords);
    const fixedOverhead = HEADER_BYTES + fileTableBuf.length + DIGEST_BYTES;
    if (fixedOverhead > maxArtifactBytes) {
        return null;
    }

    const postingsMap = new Map<string, number[]>();
    // Conservative lower bound: every unique term costs >= term.length + 12 bytes
    // and every posting costs >= 1 varint byte. Bail out before sorting/allocating
    // if the repository vocabulary alone exceeds the artifact byte budget.
    let minBytes = fixedOverhead;
    for (let docId = 0; docId < normalized.length; docId++) {
        const entry = normalized[docId]!;
        if (!entry.tokens) continue;
        for (const token of entry.tokens) {
            let list = postingsMap.get(token);
            if (!list) {
                list = [docId];
                postingsMap.set(token, list);
                minBytes += token.length + TERM_META_STRIDE + 1;
            } else if (list[list.length - 1] !== docId) {
                list.push(docId);
                minBytes += 1;
            }
            if (minBytes > maxArtifactBytes) {
                return null;
            }
        }
    }

    const sortedTerms = Array.from(postingsMap.entries(), ([term, docIds]) => ({
        termBuf: Buffer.from(term, 'utf8'),
        docIds,
    })).sort((left, right) => left.termBuf.compare(right.termBuf));

    const termCount = sortedTerms.length;
    let totalTermBytes = 0;
    for (let i = 0; i < termCount; i++) totalTermBytes += sortedTerms[i]!.termBuf.length;
    const minSerializedBytes = fixedOverhead + totalTermBytes + termCount * TERM_META_STRIDE;
    if (minSerializedBytes > maxArtifactBytes) {
        return null;
    }

    const termBytesBuf = Buffer.allocUnsafe(totalTermBytes);
    const termMetaBuf = Buffer.allocUnsafe(termCount * TERM_META_STRIDE);
    const termMetaView = new Uint32Array(termMetaBuf.buffer, termMetaBuf.byteOffset, termCount * 3);
    const postingsOut = new GrowableBuffer(Math.max(1024, termCount * 4));
    const maxPostingsBytes = maxArtifactBytes - minSerializedBytes;

    let termPos = 0;
    for (let i = 0; i < termCount; i++) {
        const { termBuf, docIds } = sortedTerms[i]!;
        termBuf.copy(termBytesBuf, termPos);
        termPos += termBuf.length;
        postingsOut.writeVarintsFromArray(docIds);
        if (postingsOut.pos > maxPostingsBytes) {
            return null;
        }
        const mIdx = i * 3;
        termMetaView[mIdx] = termPos;
        termMetaView[mIdx + 1] = postingsOut.pos;
        termMetaView[mIdx + 2] = docIds.length;
    }

    return finalizeArtifactBuffer(
        fileRecords.length,
        termCount,
        maxTokensPerFile,
        fileTableBuf,
        termBytesBuf,
        termMetaBuf,
        postingsOut.subarray(),
        maxArtifactBytes,
    );
}

/**
 * Incrementally produce a new immutable `SATID001` buffer from a verified base
 * index plus replaced/added files and deleted paths without re-reading
 * unchanged source files.
 *
 * The output is byte-for-byte identical to a full `buildIdentifierPostingsBuffer`
 * over the resulting file set, or `null` when the resulting artifact would
 * exceed `maxArtifactBytes`.
 */
export function updateIdentifierPostingsBuffer(
    base: IdentifierPostingsIndex,
    delta: IdentifierPostingsDeltaInput,
    options?: { maxTokensPerFile?: number; maxArtifactBytes?: number },
): Buffer | null {
    const maxTokensPerFile = options?.maxTokensPerFile ?? base.maxTokensPerFile;
    const maxArtifactBytes = Math.min(
        MAX_IDENTIFIER_POSTINGS_BYTES,
        Math.max(HEADER_BYTES + DIGEST_BYTES, Math.floor(options?.maxArtifactBytes ?? MAX_IDENTIFIER_POSTINGS_BYTES)),
    );
    const deletedSet = new Set(delta.deletedPaths.map(normalizeRelativePath));
    const replacedMap = new Map<string, IdentifierPostingsFileInput>();
    for (const item of delta.replaced) {
        replacedMap.set(normalizeRelativePath(item.path), item);
    }

    interface NextEntry {
        readonly path: string;
        readonly hash: string;
        readonly indexed: boolean;
        readonly oldId: number;
        readonly tokens: readonly string[] | ReadonlySet<string> | null;
    }

    const nextEntries: NextEntry[] = [];
    const removedOrReplacedOld = new Uint8Array(base.files.length);

    for (let oldId = 0; oldId < base.files.length; oldId++) {
        const existing = base.files[oldId]!;
        if (deletedSet.has(existing.path) || replacedMap.has(existing.path)) {
            removedOrReplacedOld[oldId] = 1;
            continue;
        }
        nextEntries.push({
            path: existing.path,
            hash: existing.hash,
            indexed: existing.indexed,
            oldId,
            tokens: null,
        });
    }

    for (const [relPath, item] of replacedMap) {
        const hash = normalizeSha256(item.hash);
        let tokens: readonly string[] | ReadonlySet<string> | null = null;
        if (hash && item.tokens != null) {
            const count = Array.isArray(item.tokens) ? item.tokens.length : (item.tokens as ReadonlySet<string>).size;
            if (count <= maxTokensPerFile) {
                tokens = item.tokens;
            }
        }
        nextEntries.push({
            path: relPath,
            hash: hash ?? '',
            indexed: tokens !== null,
            oldId: -1,
            tokens,
        });
    }

    nextEntries.sort((left, right) => compareContractStrings(left.path, right.path));

    const oldToNew = new Int32Array(base.files.length).fill(-1);
    let isIdentityRemap = nextEntries.length === base.files.length;
    const newPostings = new Map<string, number[]>();

    const fileRecords: IdentifierPostingsFileRecord[] = new Array(nextEntries.length);
    for (let newId = 0; newId < nextEntries.length; newId++) {
        const entry = nextEntries[newId]!;
        fileRecords[newId] = { path: entry.path, hash: entry.hash, indexed: entry.indexed };
        if (entry.oldId >= 0) {
            oldToNew[entry.oldId] = newId;
            if (entry.oldId !== newId) isIdentityRemap = false;
        } else if (entry.tokens) {
            for (const token of entry.tokens) {
                let arr = newPostings.get(token);
                if (!arr) {
                    arr = [newId];
                    newPostings.set(token, arr);
                } else if (arr[arr.length - 1] !== newId) {
                    arr.push(newId);
                }
            }
        }
    }

    const sortedNew = Array.from(newPostings.entries(), ([term, docIds]) => ({
        termBuf: Buffer.from(term, 'utf8'),
        docIds,
    })).sort((left, right) => left.termBuf.compare(right.termBuf));

    const termBytesOut = new GrowableBuffer(base.termBytesLength + sortedNew.length * 16);
    const termMetaOut = new GrowableUint32Triple(base.termCount + sortedNew.length);
    const postingsOut = new GrowableBuffer(base.postingsLength + sortedNew.length * 4);
    const scratch = new Int32Array(Math.max(1, nextEntries.length));

    const oldTermBytes = base.rawTermBytes;
    const oldTermMeta = base.rawTermMeta;
    const oldTermMeta32 = (oldTermMeta.byteOffset % 4 === 0)
        ? new Uint32Array(oldTermMeta.buffer, oldTermMeta.byteOffset, base.termCount * 3)
        : new Uint32Array(Uint8Array.from(oldTermMeta).buffer);
    const oldPostings = base.rawPostings;
    const oldTermCount = base.termCount;

    const decodeOldRemappedIntoScratch = (termIdx: number): number => {
        const pStart = termIdx === 0 ? 0 : oldTermMeta32[(termIdx - 1) * 3 + 1]!;
        const pEnd = oldTermMeta32[termIdx * 3 + 1]!;
        let pos = pStart;
        let docId = 0;
        let len = 0;
        while (pos < pEnd) {
            let byte = oldPostings[pos++]!;
            let val = byte & 0x7f;
            if (byte >= 0x80) {
                let shift = 7;
                while (pos < pEnd) {
                    byte = oldPostings[pos++]!;
                    val |= (byte & 0x7f) << shift;
                    if (byte < 0x80) break;
                    shift += 7;
                    if (shift >= 35) throw new Error('Corrupt identifier posting varint');
                }
            }
            docId += val >>> 0;
            const mapped = oldToNew[docId]!;
            if (mapped >= 0) scratch[len++] = mapped;
        }
        return len;
    };

    // Batch-copy contiguous untouched old-term runs under identity remap so a
    // small edit copies bulk spans instead of issuing per-term Buffer.copy calls.
    let runStartTerm = -1;
    let runEndTerm = -1;
    const flushUntouchedRun = () => {
        if (runStartTerm < 0) return;
        const tStart = runStartTerm === 0 ? 0 : oldTermMeta32[(runStartTerm - 1) * 3]!;
        const tEnd = oldTermMeta32[(runEndTerm - 1) * 3]!;
        const pStart = runStartTerm === 0 ? 0 : oldTermMeta32[(runStartTerm - 1) * 3 + 1]!;
        const pEnd = oldTermMeta32[(runEndTerm - 1) * 3 + 1]!;
        const termShift = termBytesOut.pos - tStart;
        const postShift = postingsOut.pos - pStart;
        termBytesOut.writeBufferSlice(oldTermBytes, tStart, tEnd);
        postingsOut.writeBufferSlice(oldPostings, pStart, pEnd);
        for (let idx = runStartTerm; idx < runEndTerm; idx++) {
            const m = idx * 3;
            termMetaOut.push(
                oldTermMeta32[m]! + termShift,
                oldTermMeta32[m + 1]! + postShift,
                oldTermMeta32[m + 2]!,
            );
        }
        runStartTerm = -1;
        runEndTerm = -1;
    };

    const emitOldOnlyTerm = (termIdx: number, tStart: number, tEnd: number) => {
        if (isIdentityRemap) {
            const pStart = termIdx === 0 ? 0 : oldTermMeta32[(termIdx - 1) * 3 + 1]!;
            const pEnd = oldTermMeta32[termIdx * 3 + 1]!;
            let pos = pStart;
            let docId = 0;
            let touched = false;
            while (pos < pEnd) {
                let byte = oldPostings[pos++]!;
                let val = byte & 0x7f;
                if (byte >= 0x80) {
                    let shift = 7;
                    while (pos < pEnd) {
                        byte = oldPostings[pos++]!;
                        val |= (byte & 0x7f) << shift;
                        if (byte < 0x80) break;
                        shift += 7;
                        if (shift >= 35) throw new Error('Corrupt identifier posting varint');
                    }
                }
                docId += val >>> 0;
                if (removedOrReplacedOld[docId] === 1) {
                    touched = true;
                    break;
                }
            }
            if (!touched) {
                if (runStartTerm < 0) {
                    runStartTerm = termIdx;
                    runEndTerm = termIdx + 1;
                } else if (runEndTerm === termIdx) {
                    runEndTerm = termIdx + 1;
                } else {
                    flushUntouchedRun();
                    runStartTerm = termIdx;
                    runEndTerm = termIdx + 1;
                }
                return;
            }
        }
        flushUntouchedRun();
        const len = decodeOldRemappedIntoScratch(termIdx);
        if (len > 0) {
            termBytesOut.writeBufferSlice(oldTermBytes, tStart, tEnd);
            postingsOut.writeVarintsFromInt32(scratch, len);
            termMetaOut.push(termBytesOut.pos, postingsOut.pos, len);
        }
    };

    const fileTableBuf = encodeFileTable(fileRecords);
    const fixedOverhead = HEADER_BYTES + fileTableBuf.length + DIGEST_BYTES;
    if (fixedOverhead > maxArtifactBytes) {
        return null;
    }
    const maxPayloadBytes = maxArtifactBytes - fixedOverhead;
    const withinBudget = () => (
        termBytesOut.pos + termMetaOut.count * TERM_META_STRIDE + postingsOut.pos <= maxPayloadBytes
    );

    let oi = 0;
    let ni = 0;
    while (oi < oldTermCount && ni < sortedNew.length) {
        const oStart = oi === 0 ? 0 : oldTermMeta32[(oi - 1) * 3]!;
        const oEnd = oldTermMeta32[oi * 3]!;
        const newEntry = sortedNew[ni]!;
        const cmp = compareBufferSlice(oldTermBytes, oStart, oEnd, newEntry.termBuf);
        if (cmp < 0) {
            emitOldOnlyTerm(oi, oStart, oEnd);
            oi++;
        } else if (cmp > 0) {
            flushUntouchedRun();
            termBytesOut.writeBufferSlice(newEntry.termBuf, 0, newEntry.termBuf.length);
            postingsOut.writeVarintsFromArray(newEntry.docIds);
            termMetaOut.push(termBytesOut.pos, postingsOut.pos, newEntry.docIds.length);
            ni++;
        } else {
            flushUntouchedRun();
            const oldLen = decodeOldRemappedIntoScratch(oi);
            termBytesOut.writeBufferSlice(newEntry.termBuf, 0, newEntry.termBuf.length);
            const df = postingsOut.writeMergedVarints(scratch, oldLen, newEntry.docIds);
            termMetaOut.push(termBytesOut.pos, postingsOut.pos, df);
            oi++;
            ni++;
        }
        if (runStartTerm < 0 && !withinBudget()) {
            return null;
        }
    }
    while (oi < oldTermCount) {
        const oStart = oi === 0 ? 0 : oldTermMeta32[(oi - 1) * 3]!;
        const oEnd = oldTermMeta32[oi * 3]!;
        emitOldOnlyTerm(oi, oStart, oEnd);
        oi++;
        if (runStartTerm < 0 && !withinBudget()) {
            return null;
        }
    }
    flushUntouchedRun();
    if (!withinBudget()) {
        return null;
    }
    while (ni < sortedNew.length) {
        const newEntry = sortedNew[ni++]!;
        termBytesOut.writeBufferSlice(newEntry.termBuf, 0, newEntry.termBuf.length);
        postingsOut.writeVarintsFromArray(newEntry.docIds);
        termMetaOut.push(termBytesOut.pos, postingsOut.pos, newEntry.docIds.length);
        if (!withinBudget()) {
            return null;
        }
    }

    return finalizeArtifactBuffer(
        fileRecords.length,
        termMetaOut.count,
        maxTokensPerFile,
        fileTableBuf,
        termBytesOut.subarray(),
        termMetaOut.subarray(),
        postingsOut.subarray(),
        maxArtifactBytes,
    );
}

export class IdentifierPostingsIndex {
    readonly version: number;
    readonly maxTokensPerFile: number;
    readonly files: readonly IdentifierPostingsFileRecord[];
    readonly pathToId: ReadonlyMap<string, number>;
    readonly termCount: number;
    /** @internal */ readonly rawTermBytes: Buffer;
    /** @internal */ readonly rawTermMeta: Buffer;
    /** @internal */ readonly rawPostings: Buffer;
    readonly indexedPathCount: number;

    constructor(input: {
        version: number;
        maxTokensPerFile: number;
        files: readonly IdentifierPostingsFileRecord[];
        pathToId: ReadonlyMap<string, number>;
        termCount: number;
        termBytes: Buffer;
        termMeta: Buffer;
        postings: Buffer;
    }) {
        this.version = input.version;
        this.maxTokensPerFile = input.maxTokensPerFile;
        this.files = input.files;
        this.pathToId = input.pathToId;
        this.termCount = input.termCount;
        this.rawTermBytes = input.termBytes;
        this.rawTermMeta = input.termMeta;
        this.rawPostings = input.postings;
        let count = 0;
        for (const file of input.files) {
            if (file.indexed) count += 1;
        }
        this.indexedPathCount = count;
    }

    get termBytesLength(): number {
        return this.rawTermBytes.length;
    }

    get postingsLength(): number {
        return this.rawPostings.length;
    }

    private findTermIndex(term: string): number {
        if (this.termCount === 0) return -1;
        const needle = Buffer.from(term, 'utf8');
        let lo = 0;
        let hi = this.termCount;
        while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            const start = mid === 0 ? 0 : this.rawTermMeta.readUInt32LE((mid - 1) * TERM_META_STRIDE);
            const end = this.rawTermMeta.readUInt32LE(mid * TERM_META_STRIDE);
            const cmp = compareBufferSlice(this.rawTermBytes, start, end, needle);
            if (cmp < 0) lo = mid + 1;
            else if (cmp > 0) hi = mid;
            else return mid;
        }
        return -1;
    }

    private termDf(termIdx: number): number {
        return this.rawTermMeta.readUInt32LE(termIdx * TERM_META_STRIDE + 8);
    }

    private readPostingDocIds(termIdx: number, restrictTo?: ReadonlySet<number>): Set<number> {
        const start = termIdx === 0 ? 0 : this.rawTermMeta.readUInt32LE((termIdx - 1) * TERM_META_STRIDE + 4);
        const end = this.rawTermMeta.readUInt32LE(termIdx * TERM_META_STRIDE + 4);
        const expectedDf = this.termDf(termIdx);
        let pos = start;
        let docId = 0;
        let seen = 0;
        const matched = new Set<number>();
        while (pos < end) {
            let shift = 0;
            let val = 0;
            let terminated = false;
            while (pos < end) {
                const byte = this.rawPostings[pos++]!;
                val |= (byte & 0x7f) << shift;
                if (byte < 0x80) {
                    terminated = true;
                    break;
                }
                shift += 7;
                if (shift >= 35) throw new Error('Corrupt identifier postings varint');
            }
            if (!terminated) throw new Error('Truncated identifier postings varint');
            docId += val >>> 0;
            if (docId >= this.files.length) {
                throw new Error('Identifier posting document ordinal out of range');
            }
            seen += 1;
            if (!restrictTo || restrictTo.has(docId)) {
                matched.add(docId);
            }
        }
        if (seen !== expectedDf) {
            throw new Error('Identifier posting document frequency mismatch');
        }
        return matched;
    }

    /**
     * Resolve exact candidate paths for one or more symbol identifiers.
     *
     * When `expectedFileHashes` is provided, only files marked `indexed=true`
     * whose stored SHA-256 exactly matches `expectedFileHashes.get(path)` are
     * included in `indexedPaths`. Any other file is excluded from `indexedPaths`
     * so callers fall back to authorized disk verification.
     */
    resolveCandidates(
        identifiers: readonly string[],
        expectedFileHashes?: ReadonlyMap<string, string>,
    ): IdentifierCandidatesResult {
        const indexedPaths = new Set<string>();
        const indexedDocIds = new Set<number>();
        for (let docId = 0; docId < this.files.length; docId++) {
            const file = this.files[docId]!;
            if (!file.indexed || !file.hash) continue;
            if (expectedFileHashes) {
                const expected = expectedFileHashes.get(file.path)?.trim().toLowerCase();
                if (!expected || expected !== file.hash) continue;
            }
            indexedPaths.add(file.path);
            indexedDocIds.add(docId);
        }

        const candidatePaths = new Set<string>();
        const perIdentifierCandidates = new Map<string, ReadonlySet<string> | null>();
        const minPostingFrequencyByIdentifier = new Map<string, number>();
        let allSupported = true;

        for (const raw of identifiers) {
            const key = raw.trim();
            if (perIdentifierCandidates.has(key)) continue;
            const tokens = extractExactIdentifierQueryTokens(key);
            if (!tokens) {
                perIdentifierCandidates.set(key, null);
                allSupported = false;
                continue;
            }
            const resolved: Array<{ termIdx: number; df: number }> = [];
            let missing = false;
            for (const token of tokens) {
                const termIdx = this.findTermIndex(token);
                if (termIdx < 0) {
                    missing = true;
                    break;
                }
                resolved.push({ termIdx, df: this.termDf(termIdx) });
            }
            if (missing) {
                perIdentifierCandidates.set(key, new Set<string>());
                minPostingFrequencyByIdentifier.set(key, 0);
                continue;
            }
            resolved.sort((left, right) => left.df - right.df);
            minPostingFrequencyByIdentifier.set(key, resolved[0]!.df);

            let matchedDocIds = this.readPostingDocIds(resolved[0]!.termIdx);
            for (let i = 1; i < resolved.length && matchedDocIds.size > 0; i++) {
                matchedDocIds = this.readPostingDocIds(resolved[i]!.termIdx, matchedDocIds);
            }
            const matchedPaths = new Set<string>();
            for (const docId of matchedDocIds) {
                if (!indexedDocIds.has(docId)) continue;
                const filePath = this.files[docId]!.path;
                matchedPaths.add(filePath);
                candidatePaths.add(filePath);
            }
            perIdentifierCandidates.set(key, matchedPaths);
        }

        return {
            indexedPaths,
            candidatePaths,
            perIdentifierCandidates,
            minPostingFrequencyByIdentifier,
            allSupported,
        };
    }

    /**
     * Confirm every retained (non-rewritten) file in the new Publication
     * manifest still matches the base artifact's recorded SHA-256 hash.
     */
    matchesRetainedManifestHashes(
        manifestFiles: readonly { path: string; hash?: string }[],
        rewrittenPaths: ReadonlySet<string>,
    ): boolean {
        for (const file of manifestFiles) {
            const normalized = normalizeRelativePath(file.path);
            if (rewrittenPaths.has(normalized)) continue;
            const docId = this.pathToId.get(normalized);
            if (docId === undefined) return false;
            const expectedHash = normalizeSha256(file.hash);
            if (!expectedHash) return false;
            if (this.files[docId]!.hash !== expectedHash) return false;
        }
        return true;
    }
}

export function parseIdentifierPostingsBuffer(
    fullBuf: Buffer,
): IdentifierPostingsReadResult {
    if (fullBuf.length < HEADER_BYTES + DIGEST_BYTES) {
        return { status: 'corrupt', reason: 'Identifier postings artifact is truncated.' };
    }
    if (fullBuf.length > MAX_IDENTIFIER_POSTINGS_BYTES) {
        return { status: 'corrupt', reason: 'Identifier postings artifact exceeds maximum byte budget.' };
    }
    const bodyLength = fullBuf.length - DIGEST_BYTES;
    const body = fullBuf.subarray(0, bodyLength);
    const expectedDigest = fullBuf.subarray(bodyLength);
    const actualDigest = crypto.createHash('sha256').update(body).digest();
    if (!actualDigest.equals(expectedDigest)) {
        return { status: 'corrupt', reason: 'Identifier postings artifact checksum mismatch.' };
    }
    if (!body.subarray(0, 8).equals(IDENTIFIER_POSTINGS_MAGIC)) {
        return { status: 'corrupt', reason: 'Invalid identifier postings magic header.' };
    }
    const version = body.readUInt32LE(8);
    if (version !== SATORI_IDENTIFIER_POSTINGS_VERSION) {
        return {
            status: 'incompatible',
            reason: `Unsupported identifier postings version ${version}; expected ${SATORI_IDENTIFIER_POSTINGS_VERSION}.`,
        };
    }
    const fileCount = body.readUInt32LE(12);
    const termCount = body.readUInt32LE(16);
    const maxTokensPerFile = body.readUInt32LE(20);
    const fileTableOffset = body.readUInt32LE(24);
    const termBytesOffset = body.readUInt32LE(28);
    const termMetaOffset = body.readUInt32LE(32);
    const postingsOffset = body.readUInt32LE(36);

    if (
        fileTableOffset !== HEADER_BYTES
        || termBytesOffset < fileTableOffset
        || termMetaOffset < termBytesOffset
        || postingsOffset < termMetaOffset
        || postingsOffset > bodyLength
        || postingsOffset - termMetaOffset !== termCount * TERM_META_STRIDE
    ) {
        return { status: 'corrupt', reason: 'Invalid identifier postings section bounds.' };
    }

    const decodedTable = decodeFileTable(body, fileTableOffset, termBytesOffset, fileCount);
    if (!decodedTable) {
        return { status: 'corrupt', reason: 'Corrupt identifier postings file table.' };
    }

    const termBytes = body.subarray(termBytesOffset, termMetaOffset);
    const termMeta = body.subarray(termMetaOffset, postingsOffset);
    const postings = body.subarray(postingsOffset, bodyLength);

    if (termCount > 0) {
        const lastTermEnd = termMeta.readUInt32LE((termCount - 1) * TERM_META_STRIDE);
        const lastPostingEnd = termMeta.readUInt32LE((termCount - 1) * TERM_META_STRIDE + 4);
        if (lastTermEnd !== termBytes.length || lastPostingEnd !== postings.length) {
            return { status: 'corrupt', reason: 'Identifier postings metadata endpoints do not match section lengths.' };
        }
    }

    return {
        status: 'ok',
        index: new IdentifierPostingsIndex({
            version,
            maxTokensPerFile,
            files: decodedTable.files,
            pathToId: decodedTable.pathToId,
            termCount,
            termBytes,
            termMeta,
            postings,
        }),
    };
}

export async function readIdentifierPostingsFile(
    navigationRoot: string,
): Promise<IdentifierPostingsReadResult> {
    const filePath = path.join(path.resolve(navigationRoot), IDENTIFIER_POSTINGS_FILE_NAME);
    let handle: fs.promises.FileHandle;
    try {
        handle = await fs.promises.open(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') {
            return { status: 'missing', reason: 'Identifier postings artifact does not exist.' };
        }
        return {
            status: 'corrupt',
            reason: `Unable to open identifier postings artifact: ${error instanceof Error ? error.message : String(error)}`,
        };
    }
    try {
        const stat = await handle.stat({ bigint: true });
        if (!stat.isFile()) {
            return { status: 'corrupt', reason: 'Identifier postings artifact is not a regular file.' };
        }
        const size = Number(stat.size);
        if (!Number.isSafeInteger(size) || size < HEADER_BYTES + DIGEST_BYTES) {
            return { status: 'corrupt', reason: 'Identifier postings artifact is truncated.' };
        }
        if (size > MAX_IDENTIFIER_POSTINGS_BYTES) {
            return { status: 'corrupt', reason: 'Identifier postings artifact exceeds maximum byte budget.' };
        }
        // Allocate size + 1 so concurrent growth during read is detected and
        // rejected instead of silently truncating. Always verify the full
        // trailing SHA-256 over the exact bytes read (never skip via stat cache).
        const buffer = Buffer.allocUnsafe(size + 1);
        let offset = 0;
        while (offset < buffer.length) {
            const read = await handle.read(buffer, offset, buffer.length - offset, offset);
            if (read.bytesRead === 0) break;
            offset += read.bytesRead;
        }
        if (offset !== size) {
            return { status: 'corrupt', reason: 'Identifier postings artifact size changed while reading.' };
        }
        return parseIdentifierPostingsBuffer(buffer.subarray(0, size));
    } catch (error) {
        return {
            status: 'corrupt',
            reason: `Unable to read identifier postings artifact: ${error instanceof Error ? error.message : String(error)}`,
        };
    } finally {
        await handle.close().catch(() => undefined);
    }
}
