import { sectionChunks, type Section } from '../navigation/snapshot-spool';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { queryExecutable } from '../vectordb/native-artifact';
import { NativeIndexTimeoutError, nativeExit } from '../vectordb/native-child';
import { NAVIGATION_SHARD_ENCODING } from '../runtime-contract';

export const NAVIGATION_PACK = 'contributions.bin';
export const QUERY_INDEX = 'index';
const tag = Buffer.from(NAVIGATION_SHARD_ENCODING, 'ascii');
const rowBytes = 53;
const footerBytes = 36;
const kinds = ['symbols', 'relationships'] as const;
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest();
type Extent = { offset: number; length: number; hash: string };

async function readAt(file: fs.promises.FileHandle, offset: number, size: number): Promise<Buffer> {
    const bytes = Buffer.allocUnsafe(size);
    let done = 0;
    while (done < size) {
        const { bytesRead } = await file.read(bytes, done, size - done, offset + done);
        if (!bytesRead) throw new SyntaxError('Truncated navigation pack');
        done += bytesRead;
    }
    return bytes;
}

// One descriptor pins both the directory and every extent until the operation finishes.
export class NavigationPack {
    private readonly entries = new Map<string, Extent>();
    private constructor(readonly file: fs.promises.FileHandle, readonly stat: fs.BigIntStats) {}

    static async open(root: string): Promise<NavigationPack> {
        const file = await fs.promises.open(path.join(root, NAVIGATION_PACK), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
        try {
            const stat = await file.stat({ bigint: true });
            const size = Number(stat.size);
            if (!stat.isFile() || !Number.isSafeInteger(size) || size < tag.length + footerBytes
                || !(await readAt(file, 0, tag.length)).equals(tag)) throw new SyntaxError('Invalid navigation pack');
            const footer = await readAt(file, size - footerBytes, footerBytes);
            const length = footer.readUInt32LE(32) * rowBytes;
            const end = size - footerBytes - length;
            if (end < tag.length) throw new SyntaxError('Invalid navigation directory length');
            const directory = await readAt(file, end, length);
            if (!digest(directory).equals(footer.subarray(0, 32))) throw new SyntaxError('Navigation directory checksum mismatch');
            const pack = new NavigationPack(file, stat);
            let offset = tag.length;
            for (let i = 0; i < length; i += rowBytes) {
                const kind = kinds[directory[i]];
                const index = directory[i] === 2 && directory.subarray(i + 1, i + 17).every(byte => byte === 0);
                const key = index ? QUERY_INDEX : kind + '/by-file/' + directory.toString('hex', i + 1, i + 17) + '.json';
                const bytes = directory.readUInt32LE(i + 17);
                if ((!kind && !index) || !bytes || bytes > end - offset || pack.entries.has(key)) throw new SyntaxError('Invalid navigation extent');
                pack.entries.set(key, { offset, length: bytes, hash: directory.toString('hex', i + 21, i + 53) });
                offset += bytes;
            }
            if (offset !== end) throw new SyntaxError('Incomplete navigation directory');
            return pack;
        } catch (error) {
            await file.close();
            throw error;
        }
    }

    keys(kind: typeof kinds[number]): string[] {
        return Array.from(this.entries.keys()).filter(key => key.startsWith(kind + '/'));
    }

    index(): Extent | undefined { return this.entries.get(QUERY_INDEX); }

    extent(key: string): Extent {
        const entry = this.entries.get(key);
        if (!entry) throw new SyntaxError('Missing navigation contribution: ' + key);
        return entry;
    }

    // A matching directory digest identifies cached decoded data. Verify the
    // bytes independently so a damaged parent cannot silently inherit that proof.
    async verify(key: string): Promise<void> {
        const { offset, length, hash } = this.extent(key);
        const check = createHash('sha256');
        for (let start = 0; start < length; start += 1024 * 1024) {
            check.update(await readAt(this.file, offset + start, Math.min(1024 * 1024, length - start)));
        }
        if (check.digest('hex') !== hash) throw new SyntaxError('Navigation contribution checksum mismatch: ' + key);
    }

    async read(key: string): Promise<Buffer> {
        const { offset, length, hash } = this.extent(key);
        const bytes = await readAt(this.file, offset, length);
        if (digest(bytes).toString('hex') !== hash) throw new SyntaxError('Navigation contribution checksum mismatch: ' + key);
        return bytes;
    }
}

type Contribution =
    | { bytes: Buffer; hash: string }
    | { chunks: readonly Section[]; length: number; hash: string }
    | { bytes?: undefined; chunks?: undefined; hash?: string; length?: number };

export class NavigationPackWriter {
    private readonly entries = new Map<string, Contribution>();

    async add(key: string, bytes: Buffer): Promise<string> {
        const hash = digest(bytes).toString('hex');
        this.entries.set(key, { bytes, hash });
        return hash;
    }

    /** Queues a multi-buffer contribution without concatenating it into one contiguous Buffer. */
    async addChunks(key: string, chunks: readonly Section[]): Promise<string> {
        const hasher = createHash('sha256');
        let length = 0;
        for (const chunk of chunks) {
            if (chunk.length === 0) continue;
            for (const part of sectionChunks(chunk)) hasher.update(part);
            length += chunk.length;
        }
        const hash = hasher.digest('hex');
        this.entries.set(key, { chunks, length, hash });
        return hash;
    }

    retain(key: string, length?: number, hash?: string): void {
        this.entries.set(key, { length, hash });
    }

    private async *frames(source?: NavigationPack, local?: NavigationPack, localKeys = new Set<string>()): AsyncGenerator<Buffer> {
        const prefix = Buffer.alloc(12);
        tag.copy(prefix);
        prefix.writeUInt32LE(this.entries.size, 8);
        yield prefix;
        // Compression completes concurrently. Stable order makes identical inputs
        // byte-identical across full builds and forks.
        for (const key of [...this.entries.keys()].sort()) {
            const item = this.entries.get(key)!;
            this.entries.delete(key);
            const row = Buffer.alloc(rowBytes + 8);
            if (key === QUERY_INDEX) {
                row[0] = 2;
            } else {
                const match = /^(symbols|relationships)\/by-file\/([0-9a-f]{32})\.json$/.exec(key);
                if (!match) throw new Error('Invalid navigation key: ' + key);
                row[0] = match[1] === 'symbols' ? 0 : 1;
                row.write(match[2], 1, 'hex');
            }
            if ('chunks' in item && item.chunks) {
                row.writeUInt32LE(item.length, 17);
                row.write(item.hash, 21, 'hex');
                yield row;
                for (const chunk of item.chunks) {
                    yield* sectionChunks(chunk);
                }
            } else if (local && local !== source && !('bytes' in item && item.bytes) && localKeys.has(key)) {
                const bytes = await local.read(key);
                row.writeUInt32LE(bytes.length, 17);
                row.write(local.extent(key).hash, 21, 'hex');
                yield row;
                yield bytes;
            } else if ('bytes' in item && item.bytes) {
                row.writeUInt32LE(item.bytes.length, 17);
                row.write(item.hash, 21, 'hex');
                yield row;
                yield item.bytes;
            } else {
                if (!source) throw new Error('Missing base navigation pack');
                const prior = source.extent(key);
                if ((item.length !== undefined && item.length !== prior.length)
                    || (item.hash !== undefined && item.hash !== prior.hash)) throw new Error('Reusable contribution checksum mismatch: ' + key);
                row.writeUInt32LE(prior.length, 17);
                row.write(prior.hash, 21, 'hex');
                row.writeBigUInt64LE(BigInt(prior.offset), rowBytes);
                yield row;
            }
        }
    }

    /** Consumes the queued buffers as the native writer accepts each frame. */
    async publish(root: string, base?: string, preserve?: typeof kinds[number], signal?: AbortSignal): Promise<void> {
        signal?.throwIfAborted();
        const target = path.join(root, NAVIGATION_PACK);
        const temp = target + '.' + randomUUID();
        let source: NavigationPack | undefined;
        let local: NavigationPack | undefined;
        const localKeys = new Set<string>();
        try {
            if (base) source = await NavigationPack.open(base);
            if (preserve && fs.existsSync(target)) {
                local = base && path.resolve(base) === path.resolve(root) ? source : await NavigationPack.open(root);
                source ??= local;
                for (const key of local!.keys(preserve)) {
                    localKeys.add(key);
                    this.retain(key);
                }
            }
            const child = spawn(queryExecutable(), ['pack-navigation', temp], {
                stdio: ['pipe', 'ignore', 'pipe', source?.file.fd ?? 'ignore'],
            });
            let message = '';
            child.stderr!.setEncoding('utf8').on('data', text => { message += text; });
            const [exit, write] = await Promise.allSettled([
                nativeExit(child, signal),
                pipeline(this.frames(source, local, localKeys), child.stdin!),
            ]);
            signal?.throwIfAborted();
            if (exit.status === 'rejected' && exit.reason instanceof NativeIndexTimeoutError) throw exit.reason;
            if (write.status === 'rejected' && write.reason?.code !== 'EPIPE') throw write.reason;
            if (exit.status === 'rejected') throw exit.reason;
            if (exit.value.code !== 0) throw new Error(message.trim() || 'Navigation pack failed');
            if (write.status === 'rejected') throw write.reason;
            await fs.promises.rename(temp, target);
        } finally {
            if (local !== source) await local?.file.close();
            await source?.file.close();
            await fs.promises.rm(temp, { force: true });
        }
    }
}
