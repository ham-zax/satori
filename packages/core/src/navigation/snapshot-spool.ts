import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const BLOCK = 256 * 1024;
export type Section = Buffer | { readonly length: number; chunks(): Iterable<Buffer> };

// Hashing and publication need two passes over the same immutable bytes.
// Bound each write into the native pipe, including contiguous fork sections.
export function* sectionChunks(section: Section): Generator<Buffer> {
    if (!Buffer.isBuffer(section)) {
        yield* section.chunks();
        return;
    }
    for (let i = 0; i < section.length; i += BLOCK) yield section.subarray(i, i + BLOCK);
}

/** Private to one snapshot. Nothing is named on disk during publication. */
export class SnapshotSpool {
    readonly fd: number;
    private readonly buffer = Buffer.allocUnsafe(BLOCK);
    private pending = 0;
    private written = 0;

    constructor(private readonly signal?: AbortSignal) {
        const file = path.join(os.tmpdir(), 'satori-snapshot-' + randomUUID());
        this.fd = fs.openSync(file, 'wx+', 0o600);
        try { fs.unlinkSync(file); } catch (error) { this.close(); throw error; }
    }

    close(): void {
        fs.closeSync(this.fd);
    }

    get offset(): number { return this.written + this.pending; }

    write(data: Buffer): void {
        for (let i = 0; i < data.length;) {
            const count = data.copy(this.buffer, this.pending, i, i + BLOCK - this.pending);
            this.pending += count;
            i += count;
            if (this.pending === BLOCK) this.flush();
        }
    }

    flush(): void {
        this.signal?.throwIfAborted();
        for (let pos = 0; pos < this.pending;) {
            const count = fs.writeSync(this.fd, this.buffer, pos, this.pending - pos);
            if (!count) throw Error('Incomplete snapshot write');
            pos += count;
        }
        this.written += this.pending;
        this.pending = 0;
    }

    range(start: number, length = this.offset - start): Section {
        const { fd, signal } = this;
        return {
            length,
            *chunks() {
                for (let pos = 0; pos < length;) {
                    signal?.throwIfAborted();
                    const block = Buffer.allocUnsafe(Math.min(length - pos, BLOCK));
                    const count = fs.readSync(fd, block, 0, block.length, start + pos);
                    if (!count) throw Error('Incomplete snapshot read');
                    yield block.subarray(0, count);
                    pos += count;
                }
            },
        };
    }

    // The native query builder appends two length-prefixed sections directly
    // to this file. Read only their lengths back into the parent process.
    directories(start: number) {
        this.written = fs.fstatSync(this.fd).size;
        const size = Buffer.allocUnsafe(4);
        const field = (offset: number) => {
            if (fs.readSync(this.fd, size, 0, 4, offset) !== 4) throw Error('Invalid query directory response');
            return this.range(offset + 4, size.readUInt32LE());
        };
        const claims = field(start);
        const directory = field(start + 4 + claims.length);
        if (start + 8 + claims.length + directory.length !== this.written) throw Error('Invalid query directory response');
        return { claims, directory };
    }
}
