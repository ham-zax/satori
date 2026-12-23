import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { verifiedExecutable } from '../utils/native-executable';
import { nativeExit } from './native-child';
import { POTION_DIMENSION } from '../runtime-contract';
import { compareContractStrings } from '../utils/compare-contract-strings';
import type { CandidatePathsForTermsResult, IndexedVectorDocument, VectorDocument, VectorFilterField } from './types';

const VECTOR_BYTES = POTION_DIMENSION * 4;
const DIGEST_BYTES = 32;
const VERIFIED_ARTIFACT_CACHE_MAX = 64;

/**
 * Bounded process-local cache of verified immutable artifact inodes. Keyed by
 * full stat identity (dev:ino:size:mtimeNs:ctimeNs) and validated against the
 * file's trailing 32-byte digest so any replacement, truncation, or in-place
 * mutation still triggers full checksum verification.
 */
const verifiedArtifactDigests = new Map<string, string>();

function rememberVerifiedArtifactDigest(identity: string, digestHex: string): void {
    verifiedArtifactDigests.delete(identity);
    verifiedArtifactDigests.set(identity, digestHex);
    if (verifiedArtifactDigests.size > VERIFIED_ARTIFACT_CACHE_MAX) {
        const oldest = verifiedArtifactDigests.keys().next().value;
        if (oldest !== undefined) verifiedArtifactDigests.delete(oldest);
    }
}

interface LexicalPostingIndex {
    readonly numTerms: number;
    readonly termBytes: Buffer;
    readonly meta: Buffer;
    readonly indexedPaths: Set<string>;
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

function findLexicalTermIndex(index: LexicalPostingIndex, term: string): number {
    if (index.numTerms === 0) return -1;
    const needle = Buffer.from(term, 'utf8');
    let lo = 0;
    let hi = index.numTerms;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        const start = mid === 0 ? 0 : index.meta.readUInt32LE((mid - 1) * 4);
        const end = index.meta.readUInt32LE(mid * 4);
        const cmp = compareBufferSlice(index.termBytes, start, end, needle);
        if (cmp < 0) lo = mid + 1;
        else if (cmp > 0) hi = mid;
        else return mid;
    }
    return -1;
}

function readVarint(buf: Buffer, state: { pos: number }): number {
    let shift = 0;
    let value = 0;
    while (state.pos < buf.length) {
        const byte = buf[state.pos++]!;
        value |= (byte & 0x7f) << shift;
        if (byte < 0x80) return value >>> 0;
        shift += 7;
        if (shift >= 35) throw new Error('Corrupt native lexical posting varint');
    }
    throw new Error('Truncated native lexical posting varint');
}
type Fields = Record<VectorFilterField, string> & { lexicalSourceHash?: string };
type Position = { offset: number; length: number };
type RecordLocation = Fields & {
    position: Position;
    vectorOffset: number;
    fd: number;
    ordinal?: number;
    termsPosition?: Position;
};

const localRequire = createRequire(__filename);

export function queryExecutable(): string {
    try {
        const packageJsonPath = localRequire.resolve(
            `@satori-code/native-${process.platform}-${process.arch}/package.json`,
        );
        return verifiedExecutable(path.join(path.dirname(packageJsonPath), 'assets', 'local-query', 'query'));
    } catch (cause) {
        throw new Error('Invalid or missing native query executable. Reinstall Satori.', { cause });
    }
}

export function terms(text: string): string {
    // Keep identifier tokens intact, folding common English inflections on both sides.
    return (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
        .map(word => word.replace(/^([a-z]{4,}?)(?:ing|(?<!s)s)$/, '$1')).join(' ');
}

export function fixedVector(values: readonly number[], dimension: number): Float32Array {
    if (values.length !== dimension) throw new Error('Vector dimension does not match collection dimension ' + dimension);
    const vector = new Float32Array(POTION_DIMENSION);
    vector.set(values);
    if (!vector.every(Number.isFinite)) throw new Error('Non-finite vector');
    return vector;
}

function read(fd: number, offset: number, size: number): Buffer {
    const buffer = Buffer.allocUnsafe(size);
    if (fs.readSync(fd, buffer, 0, size, offset) !== size) throw new Error('Truncated native collection');
    return buffer;
}

function digest(fd: number, size: number): Buffer {
    const hash = createHash('sha256');
    const block = Buffer.allocUnsafe(1024 * 1024);
    for (let offset = 0; offset < size; offset += block.length) {
        const length = Math.min(block.length, size - offset);
        if (fs.readSync(fd, block, 0, length, offset) !== length) throw new Error('Truncated native collection');
        hash.update(block.subarray(0, length));
    }
    return hash.digest();
}

export function readRecord(row: RecordLocation): Buffer {
    return read(row.fd, row.position.offset, row.position.length);
}

export function documentAt(row: RecordLocation): VectorDocument {
    return JSON.parse(readRecord(row).toString()).document;
}

export function vectorAt(row: RecordLocation): Buffer {
    return read(row.fd, row.vectorOffset, VECTOR_BYTES);
}

export function fileIdentity(stat: fs.BigIntStats): string {
    return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}

// A single descriptor pins the verified inode for document reads and the Rust worker.
// Only the filter columns and row locations are resident in JS.
export function openArtifact(file: string, name: string) {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
        const stat = fs.fstatSync(fd, { bigint: true });
        const identity = fileIdentity(stat);
        const size = Number(stat.size) - DIGEST_BYTES;
        if (size < 128) {
            throw new Error('Native collection checksum mismatch. Reindex this repository.');
        }
        const trailingDigest = read(fd, size, DIGEST_BYTES);
        const trailingHex = trailingDigest.toString('hex');
        if (verifiedArtifactDigests.get(identity) !== trailingHex) {
            if (!digest(fd, size).equals(trailingDigest)) {
                throw new Error('Native collection checksum mismatch. Reindex this repository.');
            }
            rememberVerifiedArtifactDigest(identity, trailingHex);
        }
        const header = read(fd, 0, 128);
        const count = header.readUInt32LE(8);
        const numTerms = header.readUInt32LE(20);
        const termBytesLen = Number(header.readBigUInt64LE(40));
        const lexTermsOffset = Number(header.readBigUInt64LE(80));
        const lexMetaOffset = Number(header.readBigUInt64LE(88));
        const postingsOffset = Number(header.readBigUInt64LE(96));
        const n = count + 1;
        const start = Number(header.readBigUInt64LE(112));
        if (header.toString('ascii', 0, 8) !== 'SATLQ001' || header.readUInt32LE(12) !== count
            || header.readUInt32LE(16) !== POTION_DIMENSION || header.readUInt32LE(24) !== n
            || start + 16 * n + Number(header.readBigUInt64LE(48)) !== size) {
            throw new Error('Invalid native collection header');
        }
        const index = read(fd, start + n * 4, n * 12);
        function position(i: number) {
            const offset = Number(index.readBigUInt64LE(8 * i));
            const length = index.readUInt32LE(n * 8 + 4 * i);
            if (offset + length > start) throw new Error('Invalid native record offset');
            return { offset, length };
        }
        const meta = position(count);
        const info: { name: string; dimension: number; fields: Fields[] } = JSON.parse(read(fd, meta.offset, meta.length).toString());
        if (info.name !== name || info.fields.length !== count) throw new Error('Native collection identity mismatch');
        const vectors = Number(header.readBigUInt64LE(56));
        const rows = info.fields.map((fields, i) => ({
            ...fields, fd, ordinal: i, position: position(i), vectorOffset: vectors + i * VECTOR_BYTES,
        }));

        let lexicalIndex: LexicalPostingIndex | undefined;
        let closed = false;
        const loadLexicalIndex = (): LexicalPostingIndex => {
            if (closed) throw new Error('Native collection artifact is closed');
            if (lexicalIndex) return lexicalIndex;
            const metaBytes = numTerms * 20;
            if (
                lexTermsOffset + termBytesLen > size
                || lexMetaOffset + metaBytes > size
                || postingsOffset > size
            ) {
                throw new Error('Invalid native lexical index bounds');
            }
            const termBytes = termBytesLen > 0 ? read(fd, lexTermsOffset, termBytesLen) : Buffer.alloc(0);
            const lexMeta = metaBytes > 0 ? read(fd, lexMetaOffset, metaBytes) : Buffer.alloc(0);
            const indexedPaths = new Set<string>();
            for (const row of rows) indexedPaths.add(row.relativePath);
            lexicalIndex = { numTerms, termBytes, meta: lexMeta, indexedPaths };
            return lexicalIndex;
        };

        const resolveCandidatePathsForTerms = (
            termGroups: readonly (readonly string[])[],
            sourceHashes?: ReadonlyMap<string, string>,
        ): CandidatePathsForTermsResult => {
            const lex = loadLexicalIndex();
            // A row proves membership, but only a whole-source projection can prove absence.
            // Older artifacts and split or incomplete chunks fall back to source reads.
            const indexedPaths = sourceHashes ? new Set<string>() : lex.indexedPaths;
            if (sourceHashes) {
                for (const row of rows) {
                    if (row.lexicalSourceHash && row.lexicalSourceHash === sourceHashes.get(row.relativePath)) {
                        indexedPaths.add(row.relativePath);
                    }
                }
            }
            const candidatePaths = new Set<string>();
            if (rows.length === 0 || lex.numTerms === 0) {
                return { indexedPaths, candidatePaths };
            }
            const dfsOffset = lex.numTerms * 4;
            const offsetsOffset = lex.numTerms * 8;
            const lensOffset = lex.numTerms * 16;

            const readFilesForTermIndex = (termIdx: number, restrictTo?: ReadonlySet<string>): Set<string> => {
                const df = lex.meta.readUInt32LE(dfsOffset + termIdx * 4);
                const postingOff = Number(lex.meta.readBigUInt64LE(offsetsOffset + termIdx * 8));
                const postingLen = lex.meta.readUInt32LE(lensOffset + termIdx * 4);
                if (postingOff < postingsOffset || postingOff + postingLen > size) {
                    throw new Error('Invalid native lexical posting bounds');
                }
                const buf = postingLen > 0 ? read(fd, postingOff, postingLen) : Buffer.alloc(0);
                const state = { pos: 0 };
                let docId = 0;
                const matched = new Set<string>();
                for (let i = 0; i < df; i++) {
                    const delta = readVarint(buf, state);
                    readVarint(buf, state); // tf (unused for file-set membership)
                    docId += delta;
                    const row = rows[docId];
                    if (!row) throw new Error('Invalid native lexical posting doc ordinal');
                    if (!restrictTo || restrictTo.has(row.relativePath)) {
                        matched.add(row.relativePath);
                    }
                }
                return matched;
            };

            for (const rawGroup of termGroups) {
                const uniqueTerms = [...new Set(rawGroup.filter(Boolean))];
                if (uniqueTerms.length === 0) continue;
                const resolved: Array<{ termIdx: number; df: number }> = [];
                let missing = false;
                for (const token of uniqueTerms) {
                    const termIdx = findLexicalTermIndex(lex, token);
                    if (termIdx < 0) {
                        missing = true;
                        break;
                    }
                    const df = lex.meta.readUInt32LE(dfsOffset + termIdx * 4);
                    resolved.push({ termIdx, df });
                }
                if (missing || resolved.length === 0) continue;
                // Intersect rarest posting lists first to minimize I/O and set work.
                resolved.sort((a, b) => a.df - b.df);
                let groupFiles = readFilesForTermIndex(resolved[0]!.termIdx);
                for (let i = 1; i < resolved.length && groupFiles.size > 0; i++) {
                    groupFiles = readFilesForTermIndex(resolved[i]!.termIdx, groupFiles);
                }
                for (const filePath of groupFiles) candidatePaths.add(filePath);
            }
            return { indexedPaths, candidatePaths };
        };

        return {
            fd,
            dimension: info.dimension,
            rows,
            identity,
            resolveCandidatePathsForTerms,
            close: () => {
                if (closed) return;
                closed = true;
                lexicalIndex = undefined;
                fs.closeSync(fd);
            },
        };
    } catch (error) {
        fs.closeSync(fd);
        throw error;
    }
}

export type Artifact = ReturnType<typeof openArtifact>;

function write(fd: number, data: Buffer | string): void {
    const buffer = typeof data === 'string' ? Buffer.from(data) : data;
    for (let i = 0; i < buffer.length;) i += fs.writeSync(fd, buffer, i);
}

function sync(file: string) {
    const fd = fs.openSync(file, 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

const WRITE_BUFFER_BYTES = 1024 * 1024;

class BufferedFdWriter {
    private readonly buf = Buffer.allocUnsafe(WRITE_BUFFER_BYTES);
    private pos = 0;

    constructor(private readonly fd: number) {}

    writeBuffer(data: Buffer): void {
        if (data.length === 0) return;
        if (this.pos + data.length > this.buf.length) {
            this.flush();
            if (data.length >= this.buf.length) {
                write(this.fd, data);
                return;
            }
        }
        data.copy(this.buf, this.pos);
        this.pos += data.length;
    }

    writeString(data: string): void {
        if (data.length === 0) return;
        const maxBytes = data.length * 3;
        if (this.pos + maxBytes > this.buf.length) {
            this.flush();
            const encoded = Buffer.from(data, 'utf8');
            if (encoded.length >= this.buf.length) {
                write(this.fd, encoded);
                return;
            }
            encoded.copy(this.buf, 0);
            this.pos = encoded.length;
            return;
        }
        this.pos += this.buf.write(data, this.pos, 'utf8');
    }

    flush(): void {
        if (this.pos > 0) {
            write(this.fd, this.buf.subarray(0, this.pos));
            this.pos = 0;
        }
    }
}

function rewriteRecordCodebasePath(payload: Buffer, codebasePath: string): Buffer {
    const parsed = JSON.parse(payload.toString('utf8')) as {
        document?: { metadata?: Record<string, unknown> };
    };
    if (parsed?.document?.metadata && typeof parsed.document.metadata === 'object') {
        parsed.document.metadata.codebasePath = codebasePath;
    }
    return Buffer.from(JSON.stringify(parsed));
}

// Staged documents are spooled to an anonymous file. A fork keeps the immutable
// source open until the candidate has been sealed, even across source retirement.
export class NativeCandidate {
    private readonly spool: number;
    readonly entries = new Map<string, RecordLocation>();

    constructor(
        readonly directory: string,
        readonly dimension: number,
        private readonly source?: Artifact,
        private readonly rewriteCodebasePath?: string,
    ) {
        const file = path.join(directory, 'pending-' + randomUUID());
        this.spool = fs.openSync(file, 'wx+', 0o600);
        fs.unlinkSync(file);
        for (const row of source?.rows ?? []) this.entries.set(row.id, row);
    }

    close(): void {
        fs.closeSync(this.spool);
        this.source?.close();
    }

    ordered() {
        return [...this.entries.values()].sort((a, b) => compareContractStrings(a.id, b.id));
    }

    async append(documents: IndexedVectorDocument[]) {
        const pending = new Map<string, RecordLocation>();
        const spoolWriter = new BufferedFdWriter(this.spool);
        // A failed batch can leave flushed bytes but discard its buffered tail.
        // Only physical bytes advance the append position across batches.
        let offset = fs.fstatSync(this.spool).size;
        for (const { document, projections } of documents) {
            const { id, relativePath, fileExtension, startLine, endLine } = document;
            if (!id || !Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine)) {
                throw new Error('Invalid native document identity or line bounds');
            }
            const vector = Buffer.from(fixedVector(document.vector, this.dimension).buffer);
            const docPayload = Buffer.from(JSON.stringify({ document: { ...document, vector: [] } }));
            const termsPayload = Buffer.from(terms(projections.lexicalText));
            const previous = pending.get(id);
            if (previous) {
                spoolWriter.flush();
                const prevTerms = previous.termsPosition
                    ? read(previous.fd, previous.termsPosition.offset, previous.termsPosition.length)
                    : Buffer.alloc(0);
                if (!readRecord(previous).equals(docPayload) || !vectorAt(previous).equals(vector) || !prevTerms.equals(termsPayload)) {
                    throw new Error('Conflicting rows for document ' + id);
                }
            }
            const vectorOffset = offset;
            const docOffset = vectorOffset + VECTOR_BYTES;
            const termsOffset = docOffset + docPayload.length;
            spoolWriter.writeBuffer(vector);
            spoolWriter.writeBuffer(docPayload);
            spoolWriter.writeBuffer(termsPayload);
            offset = termsOffset + termsPayload.length;
            // ASCII avoids context-sensitive Unicode folding and differences between
            // lexical number runs and reference identifier boundaries.
            const text = document.content;
            const lexicalSourceHash = startLine === 1 && Buffer.byteLength(text) === text.length
                && (projections.lexicalText === text || projections.lexicalText.startsWith(`content:${text.length}\n${text}\n`))
                ? createHash('sha256').update(text).digest('hex') : undefined;
            pending.set(id, {
                id,
                relativePath,
                fileExtension,
                vectorOffset,
                fd: this.spool,
                lexicalSourceHash,
                position: { offset: docOffset, length: docPayload.length },
                termsPosition: { offset: termsOffset, length: termsPayload.length },
            });
        }
        spoolWriter.flush();
        for (const [id, row] of pending) this.entries.set(id, row);
    }

    async seal(name: string, signal?: AbortSignal): Promise<void> {
        signal?.throwIfAborted();
        const work = fs.mkdtempSync(path.join(this.directory, 'build-'));
        const files: number[] = [];
        try {
            try {
                for (const file of ['vectors.f32', 'terms.txt', 'nav.tsv']) files.push(fs.openSync(path.join(work, file), 'wx'));
                const [vectorsFd, lexicalFd, recordsFd] = files;
                const vectors = new BufferedFdWriter(vectorsFd);
                const lexical = new BufferedFdWriter(lexicalFd);
                const records = new BufferedFdWriter(recordsFd);
                const rows = this.ordered();
                const useRuns = Boolean(this.source && !this.rewriteCodebasePath);
                if (useRuns) lexical.writeString('!runs\n');
                // The parent stays pinned through seal. A run selects the same ordinals
                // for vectors, postings, document payloads and their filter fields.
                const fields: Fields[] = [];
                for (let i = 0; i < rows.length; i++) {
                    const row = rows[i];
                    if (this.source && row.ordinal !== undefined) {
                        if (useRuns) {
                            const start = i;
                            while (i + 1 < rows.length && rows[i + 1].ordinal === row.ordinal + i + 1 - start) i++;
                            lexical.writeString('@' + row.ordinal + ':' + (i - start + 1) + '\n');
                            continue;
                        }
                        // Cross-root fork reuses parent vectors and lexical postings while
                        // updating metadata.codebasePath in each retained document payload.
                        lexical.writeString('@' + row.ordinal + '\n');
                        const key = String(i).padStart(10, '0') + '\t';
                        records.writeString(key);
                        records.writeBuffer(rewriteRecordCodebasePath(readRecord(row), this.rewriteCodebasePath!));
                        records.writeString('\n');
                        fields.push({
                            id: row.id,
                            fileExtension: row.fileExtension,
                            relativePath: row.relativePath,
                            lexicalSourceHash: row.lexicalSourceHash,
                        });
                        continue;
                    }
                    const key = String(i).padStart(10, '0') + '\t';
                    if (
                        row.termsPosition
                        && row.position.offset === row.vectorOffset + VECTOR_BYTES
                        && row.termsPosition.offset === row.position.offset + row.position.length
                    ) {
                        // Single contiguous read from spool for vector + doc JSON + terms.
                        const totalBytes = VECTOR_BYTES + row.position.length + row.termsPosition.length;
                        const combined = read(row.fd, row.vectorOffset, totalBytes);
                        const docEnd = VECTOR_BYTES + row.position.length;
                        vectors.writeBuffer(combined.subarray(0, VECTOR_BYTES));
                        lexical.writeBuffer(combined.subarray(docEnd, totalBytes));
                        lexical.writeString('\n');
                        records.writeString(key);
                        records.writeBuffer(combined.subarray(VECTOR_BYTES, docEnd));
                        records.writeString('\n');
                    } else {
                        const payload = readRecord(row);
                        vectors.writeBuffer(vectorAt(row));
                        if (row.termsPosition) {
                            lexical.writeBuffer(read(row.fd, row.termsPosition.offset, row.termsPosition.length));
                        }
                        lexical.writeString('\n');
                        records.writeString(key);
                        records.writeBuffer(payload);
                        records.writeString('\n');
                    }
                    fields.push({ id: row.id, fileExtension: row.fileExtension, relativePath: row.relativePath,
                        lexicalSourceHash: row.lexicalSourceHash });
                }
                if (useRuns) {
                    records.writeString('meta\t' + JSON.stringify({ name, dimension: this.dimension }).slice(0, -1)
                        + ',"fields":[\n');
                    for (const field of fields) records.writeString(JSON.stringify(field) + '\n');
                } else {
                    records.writeString('meta\t' + JSON.stringify({ name, dimension: this.dimension, fields }) + '\n');
                }
                vectors.flush();
                lexical.flush();
                records.flush();
            } finally {
                for (const fd of files) fs.closeSync(fd);
            }
            const output = path.join(work, 'index');
            const child = spawn(queryExecutable(), [this.source ? 'fork' : 'build', work, output], {
                stdio: ['ignore', 'ignore', 'inherit', this.source?.fd ?? 'ignore'],
            });
            const { code } = await nativeExit(child, signal);
            if (code !== 0) throw new Error('Native collection build failed with code ' + code);
            const fd = fs.openSync(output, 'a+');
            try {
                write(fd, digest(fd, fs.fstatSync(fd).size));
                fs.fsyncSync(fd);
            } finally { fs.closeSync(fd); }
            fs.renameSync(output, path.join(this.directory, 'index'));
            sync(this.directory);
            sync(path.dirname(this.directory));
        } finally {
            fs.rmSync(work, { recursive: true, force: true });
        }
    }
}
