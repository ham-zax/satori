import { spawn } from 'node:child_process';
import { queryExecutable } from '../vectordb/native-artifact';
import type { SymbolRegistry } from '../symbols/registry';
import type { PackedRows, PackedSnapshot } from './snapshot-index';
import { metadataIdf } from './metadata';

export interface IndexFork {
    parent: PackedSnapshot;
    changed: ReadonlySet<string>;
    retained: ReadonlyMap<string, string[]>;
    replacement: SymbolRegistry;
    removedExact: number;
}
export const indexForks = new WeakMap<SymbolRegistry, IndexFork>();

// File order is unchanged on a selective fork. Copy retained JSON by byte
// range, and translate both sets of posting ordinals to the resulting rows.
export function spliceRows(parent: PackedRows, local: PackedRows, files: readonly {
    before: number; after: number; replace: boolean;
}[]) {
    const oldIds = new Uint32Array(parent.offsets.length - 1).fill(0xffffffff);
    const newIds = new Uint32Array(local.offsets.length - 1);
    const offsets = new Uint32Array(files.reduce((n, file) => n + file.after, 1));
    const chunks: Buffer[] = [];
    let old = 0, next = 0, row = 0;
    for (const { before, after, replace } of files) {
        const source = replace ? local : parent;
        const start = replace ? next : old;
        const ids = replace ? newIds : oldIds;
        if (!replace && before !== after || start + after > ids.length) throw Error('Invalid retained row count');
        chunks.push(source.bytes.subarray(source.offsets[start], source.offsets[start + after]));
        for (let i = start; i < start + after; i++) {
            ids[i] = row;
            offsets[row + 1] = offsets[row] + source.offsets[i + 1] - source.offsets[i];
            row++;
        }
        old += before;
        if (replace) next += after;
    }
    if (old !== oldIds.length || next !== newIds.length) throw Error('Incomplete snapshot row mapping');
    return { rows: { offsets, bytes: Buffer.concat(chunks) }, oldIds, newIds };
}

type Mapping = ReturnType<typeof spliceRows>;
export async function queryDirectories(
    claims: Buffer, directory: Buffer, lengths: number[],
    fork?: { parent: PackedSnapshot; symbols: Mapping; edges: Mapping; files: Uint32Array },
) {
    const docs = Buffer.alloc(lengths.length);
    let count = 0, total = 0;
    for (const [id, length] of lengths.entries()) {
        if (length < 0) continue;
        docs[id] = 1;
        total += length;
        count++;
    }
    const idfs = Buffer.alloc(8 * (count + 1));
    for (let df = 1; df <= count; df++) idfs.writeDoubleLE(metadataIdf(count, df), df * 8);
    const frames: Buffer[] = [];
    function field(data?: Uint32Array | Buffer) {
        const bytes = data ? Buffer.from(data.buffer, data.byteOffset, data.byteLength) : Buffer.alloc(0);
        const size = Buffer.alloc(4);
        size.writeUInt32LE(bytes.length);
        frames.push(size, bytes);
    }
    field(idfs);
    const average = Buffer.alloc(8);
    average.writeDoubleLE(total && count ? total / count : 1);
    frames.push(average);
    field(fork?.files); field(); field(fork?.parent.claims);
    field(); field(); field(claims);
    field(fork?.symbols.oldIds); field(fork?.edges.oldIds); field(fork?.parent.directory);
    field(fork?.symbols.newIds); field(fork?.edges.newIds); field(directory);
    field(docs);
    const output = await new Promise<Buffer>((resolve, reject) => {
        const child = spawn(queryExecutable(), ['query-index']);
        const chunks: Buffer[] = [];
        let processFailure: Error | undefined;
        let writeFailure: NodeJS.ErrnoException | undefined;
        let diagnostic = '';
        child.stderr.setEncoding('utf8').on('data', text => { diagnostic += text; });
        child.stdout.on('data', bytes => chunks.push(bytes));
        child.on('error', cause => { processFailure = cause; });
        child.stdin.on('error', cause => { writeFailure ??= cause; });
        child.once('close', (code, signal) => {
            // A native rejection can break the pipe before its explanation arrives.
            // Only demote EPIPE when the failed process supplied a diagnostic.
            if (processFailure) return reject(processFailure);
            const message = diagnostic.trim();
            if (writeFailure && (writeFailure.code !== 'EPIPE' || code === 0 || !message)) return reject(writeFailure);
            if (code !== 0) return reject(new Error(message || `Index builder failed (${signal ?? code})`, { cause: writeFailure }));
            resolve(Buffer.concat(chunks));
        });
        for (const frame of frames) if (frame.length) child.stdin.write(frame);
        child.stdin.end();
    });
    const end = 4 + output.readUInt32LE(0);
    if (end + 4 + output.readUInt32LE(end) !== output.length) throw Error('Invalid query directory response');
    return { claims: output.subarray(4, end), directory: output.subarray(end + 4) };
}
