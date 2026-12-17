import type { PackedSnapshot } from './snapshot-index';
import type { packSnapshot } from './snapshot-writer';

// Seven length-prefixed sections. Row data and posting directories stay
// binary so opening the index never materializes individual symbols or edges.
export function encodeSnapshot(index: Awaited<ReturnType<typeof packSnapshot>>): Buffer {
    const { symbols, edges, importersByFile, claims, directory, ...state } = index;
    const metadata = JSON.stringify({
        ...state, shapes: symbols.shapes, extractorVersion: symbols.extractorVersion,
        importers: Array.from(importersByFile, ([key, files]) => [key, [...files]]),
    });
    const offsets = (values: Uint32Array) => Buffer.from(values.buffer, values.byteOffset, values.byteLength);
    const sections = [Buffer.from(metadata), offsets(symbols.offsets), symbols.bytes,
        offsets(edges.offsets), edges.bytes, claims, directory];
    const lengths = Buffer.alloc(sections.length * 4);
    sections.forEach((section, i) => lengths.writeUInt32LE(section.length, i * 4));
    return Buffer.concat([lengths, ...sections]);
}

export function decodeSnapshot(bytes: Buffer): PackedSnapshot {
    if (bytes.length < 28) throw new SyntaxError('Truncated navigation index');
    let cursor = 28;
    let field = 0;
    function section() {
        const start = cursor;
        cursor += bytes.readUInt32LE(field);
        field += 4;
        if (cursor > bytes.length) throw new SyntaxError('Truncated navigation index');
        return bytes.subarray(start, cursor);
    }
    function rows() {
        const data = section();
        if (data.length % 4) throw new SyntaxError('Invalid navigation offsets');
        const offsets = new Uint32Array(data.length / 4);
        Buffer.from(offsets.buffer).set(data);
        return { offsets, bytes: section() };
    }
    const { lengths, semanticKeys, shapes, extractorVersion, importers, registry, verification, adjacency } = JSON.parse(section().toString());
    const symbols = { ...rows(), shapes, extractorVersion };
    const edges = rows();
    const claims = section();
    const directory = section();
    if (cursor !== bytes.length) throw new SyntaxError('Trailing navigation index data');
    const importersByFile = new Map<string, Set<string>>();
    for (const [key, files] of importers) importersByFile.set(key, new Set(files));
    return { lengths, semanticKeys, registry, verification, adjacency, symbols, edges, claims, directory, importersByFile };
}
