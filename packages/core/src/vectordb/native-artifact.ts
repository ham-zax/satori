import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { POTION_DIMENSION } from '../runtime-contract';
import { compareContractStrings } from '../utils/compare-contract-strings';
import type { IndexedVectorDocument, VectorDocument, VectorFilterField } from './types';

const VECTOR_BYTES = POTION_DIMENSION * 4;
const DIGEST_BYTES = 32;
type Fields = Record<VectorFilterField, string>;
type Position = { offset: number; length: number };
type RecordLocation = Fields & { position: Position; vectorOffset: number; fd: number; ordinal?: number };

export function queryExecutable(): string {
    const directory = path.join(__dirname, '../../assets/local-query', process.platform + '-' + process.arch);
    const file = path.join(directory, 'query');
    const { sha256 } = JSON.parse(fs.readFileSync(path.join(directory, 'manifest.json'), 'utf8'));
    if (createHash('sha256').update(fs.readFileSync(file)).digest('hex') !== sha256) {
        throw new Error('Invalid native query executable. Reinstall Satori.');
    }
    if (!(fs.statSync(file).mode & 0o111)) fs.chmodSync(file, 0o755);
    return file;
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
        const size = Number(stat.size) - DIGEST_BYTES;
        if (size < 128 || !digest(fd, size).equals(read(fd, size, DIGEST_BYTES))) {
            throw new Error('Native collection checksum mismatch. Reindex this repository.');
        }
        const header = read(fd, 0, 128);
        const count = header.readUInt32LE(8);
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
        return { fd, dimension: info.dimension, rows, identity: fileIdentity(stat), close: () => fs.closeSync(fd) };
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

// Staged documents are spooled to an anonymous file. A fork keeps the immutable
// source open until the candidate has been sealed, even across source retirement.
export class NativeCandidate {
    private readonly spool: number;
    private offset = 0;
    readonly entries = new Map<string, RecordLocation>();

    constructor(readonly directory: string, readonly dimension: number, private readonly source?: Artifact) {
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
        for (const { document, projections } of documents) {
            const { id, relativePath, fileExtension, startLine, endLine } = document;
            if (!id || !Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine)) {
                throw new Error('Invalid native document identity or line bounds');
            }
            const vector = Buffer.from(fixedVector(document.vector, this.dimension).buffer);
            const payload = Buffer.from(JSON.stringify({ document: { ...document, vector: [] }, terms: terms(projections.lexicalText) }));
            const previous = pending.get(id);
            if (previous && (!readRecord(previous).equals(payload) || !vectorAt(previous).equals(vector))) {
                throw new Error('Conflicting rows for document ' + id);
            }
            const vectorOffset = this.offset;
            write(this.spool, Buffer.concat([vector, payload]));
            this.offset += VECTOR_BYTES + payload.length;
            pending.set(id, { id, relativePath, fileExtension, vectorOffset, fd: this.spool,
                position: { offset: vectorOffset + VECTOR_BYTES, length: payload.length } });
        }
        for (const [id, row] of pending) this.entries.set(id, row);
    }

    async seal(name: string): Promise<void> {
        const work = fs.mkdtempSync(path.join(this.directory, 'build-'));
        const files: number[] = [];
        try {
            try {
                for (const file of ['vectors.f32', 'terms.txt', 'nav.tsv']) files.push(fs.openSync(path.join(work, file), 'wx'));
                const [vectors, lexical, records] = files;
                const fields: Fields[] = [];
                for (const row of this.ordered()) {
                    let payload = readRecord(row);
                    write(vectors, vectorAt(row));
                    if (row.ordinal !== undefined) {
                        write(lexical, '@' + row.ordinal + '\n');
                    } else {
                        const staged = JSON.parse(payload.toString());
                        write(lexical, staged.terms + '\n');
                        payload = Buffer.from(JSON.stringify({ document: staged.document }));
                    }
                    write(records, String(fields.length).padStart(10, '0') + '\t');
                    write(records, payload);
                    write(records, '\n');
                    fields.push({ id: row.id, fileExtension: row.fileExtension, relativePath: row.relativePath });
                }
                write(records, 'meta\t' + JSON.stringify({ name, dimension: this.dimension, fields }) + '\n');
            } finally {
                for (const fd of files) fs.closeSync(fd);
            }
            const output = path.join(work, 'index');
            const child = spawn(queryExecutable(), [this.source ? 'fork' : 'build', work, output], {
                stdio: ['ignore', 'ignore', 'inherit', this.source?.fd ?? 'ignore'],
            });
            const [code] = await once(child, 'close');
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
