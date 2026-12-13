import v8 from 'node:v8';
import type { RelationshipRecord, SymbolRecord } from '../symbols';
import { compareRelationshipRecords } from '../symbols/sidecar-reads';
import { compareNavigationRelationshipRecords } from './relationship-adjacency';
import { buildSymbolMetadataCorpus } from './metadata';
import type { PackedRows, SymbolColumn } from './snapshot-index';
import type { SnapshotAdjacencyOk, SnapshotRegistryOk, SnapshotVerificationOk } from './snapshot';

type EncodedEdge = { file: string; imports: boolean; source?: string; target?: string; bytes: Buffer };
export type EdgeShards = Map<string, { edges: EncodedEdge[]; claimKeys: string[] }>;

/** Preserve both stable sort passes of the full reader without retaining its graph. */
export function encodeShard(records: readonly RelationshipRecord[], claimKeys: string[] = []) {
    const edges = [...records].sort(compareRelationshipRecords).sort(compareNavigationRelationshipRecords)
        .map(r => ({ file: r.file, imports: r.type === 'IMPORTS', source: r.sourceInstanceId, target: r.targetInstanceId, bytes: v8.serialize(r) }));
    return { edges, claimKeys };
}

function pack(rows: Buffer[]): PackedRows {
    const offsets = new Uint32Array(rows.length + 1);
    for (let i = 0; i < rows.length; i++) offsets[i + 1] = offsets[i] + rows[i].length;
    return { offsets, bytes: Buffer.concat(rows) };
}

// Shard records are parsed JSON. Share ordered property names and the
// publication's common extractor version, retaining any per-row override.
function packSymbols(symbols: readonly SymbolRecord[]) {
    const extractorVersion = symbols[0]?.extractorVersion;
    const shapes: string[][] = [];
    const ids = new Map<string, number>();
    const rows = symbols.map(symbol => {
        const keys = Object.keys(symbol);
        if (keys.includes('__proto__')) return v8.serialize(symbol);
        const signature = JSON.stringify(keys);
        let id = ids.get(signature);
        if (id === undefined) {
            id = shapes.push(keys) - 1;
            ids.set(signature, id);
        }
        const values = Object.values(symbol);
        if (symbol.extractorVersion === extractorVersion) values[keys.indexOf('extractorVersion')] = null;
        let lossless = true;
        const json = JSON.stringify([id, ...values], (_, value) => {
            if (value === undefined || (typeof value === 'number' && (!Number.isFinite(value) || Object.is(value, -0)))) {
                lossless = false;
            }
            return value;
        });
        return lossless ? Buffer.from(json) : v8.serialize(symbol);
    });
    return { ...pack(rows), shapes, extractorVersion };
}

function posting(ids: number[]): Buffer {
    const bytes = Buffer.allocUnsafe(ids.length * 4);
    ids.forEach((id, i) => bytes.writeUInt32LE(id, i * 4));
    return bytes;
}

function directory(entries: Map<string, Buffer>): Buffer {
    const sorted = Array.from(entries, ([key, data]) => ({ key: Buffer.from(key), data }))
        .sort((a, b) => a.key.compare(b.key));
    const size = sorted.reduce((n, e) => n + 4 + e.key.length + e.data.length, 8 + 4 * sorted.length);
    const result = Buffer.allocUnsafe(size);
    result.writeUInt32LE(sorted.length);
    let offset = 8 + 4 * sorted.length;
    for (const [i, { key, data }] of sorted.entries()) {
        result.writeUInt32LE(offset, 4 + 4 * i);
        offset = result.writeUInt32LE(key.length, offset);
        offset += key.copy(result, offset);
        offset += data.copy(result, offset);
    }
    result.writeUInt32LE(offset, 4 + 4 * sorted.length);
    return result;
}

export function packSnapshot(registry: SnapshotRegistryOk, verification: SnapshotVerificationOk,
    adjacency: SnapshotAdjacencyOk, shards: EdgeShards) {
    const reg = registry.registry;
    const ordinals = new Map(reg.symbols.map((s, i) => [s, i]));
    const entries = new Map<string, Buffer>();
    const add = (key: string, ids: number[]) => entries.set(key, posting(ids));
    for (const [s, id] of ordinals) add('id:' + s.symbolInstanceId, [id]);
    const fields: SymbolColumn[] = ['symbolsByKey', 'symbolsByFile', 'symbolsByName', 'symbolsByQualifiedName', 'symbolsByLabel'];
    for (const field of fields) {
        for (const [key, rows] of reg[field]!) add(field + ':' + key, rows.map(s => ordinals.get(s)!));
    }
    const edges: Buffer[] = [];
    // A file contributes every source seen in its records, even on partial
    // edges. Only sources with a resolved import can extend its frontier.
    const importers = new Set<string>();
    for (const shard of shards.values()) {
        for (const { source, target, imports } of shard.edges) {
            if (imports && source && target) importers.add(source);
        }
    }
    const importersByFile = new Map<string, Set<string>>();
    const endpoints = new Map<string, number[]>();
    for (const file of [...shards.keys()].sort()) {
        for (const { source, target, bytes, file: path } of shards.get(file)!.edges) {
            if (source && importers.has(source)) {
                let owners = importersByFile.get(path);
                if (!owners) importersByFile.set(path, owners = new Set());
                owners.add(source);
            }
            const id = edges.push(bytes) - 1;
            for (const key of [source && 'out:' + source, target && 'in:' + target]) {
                if (!key) continue;
                const list = endpoints.get(key);
                if (list) list.push(id);
                else endpoints.set(key, [id]);
            }
        }
    }
    if (edges.length !== adjacency.adjacency.validatedRecordCount) throw Error('Incomplete navigation snapshot');
    for (const [key, ids] of endpoints) add(key, ids);

    // Preserve JavaScript Unicode segmentation, Math.log and UTF-16 tie ordering.
    const corpus = buildSymbolMetadataCorpus(reg, registry.manifestHash);
    const ties = new Map(corpus.docs.map(s => s.symbolInstanceId).sort().map((id, i) => [id, i]));
    for (const [term, postings] of corpus.postings) {
        const bytes = Buffer.allocUnsafe(16 + 16 * postings.length);
        bytes.writeDoubleLE(corpus.idf.get(term)!);
        bytes.writeDoubleLE(corpus.averageLength, 8);
        for (const [i, { doc, tf }] of postings.entries()) {
            const s = corpus.docs[doc];
            const p = 16 + 16 * i;
            bytes.writeUInt32LE(ordinals.get(s)!, p);
            bytes.writeUInt32LE(ties.get(s.symbolInstanceId)!, p + 4);
            bytes.writeUInt32LE(tf, p + 8);
            bytes.writeUInt32LE(corpus.docLengths[doc], p + 12);
        }
        entries.set('term:' + term, bytes);
    }
    // Keep only file ordinals. Evidence is read from the verified shards on demand.
    const claims = new Map<string, number[]>();
    for (const [ordinal, file] of adjacency.manifest.files.entries()) {
        for (const key of shards.get(file.path)?.claimKeys ?? []) {
            const ids = claims.get(key);
            if (ids) ids.push(ordinal);
            else claims.set(key, [ordinal]);
        }
    }
    const claimDirectory = new Map<string, Buffer>();
    for (const [key, ids] of claims) claimDirectory.set(key, posting(ids));
    const { recordCount, validatedRecordCount } = adjacency.adjacency;
    return {
        registry: { ...registry, registry: { manifest: reg.manifest, warnings: reg.warnings } },
        verification,
        adjacency: { ...adjacency, adjacency: { recordCount, validatedRecordCount } },
        symbols: packSymbols(reg.symbols),
        edges: pack(edges),
        importersByFile,
        claims: directory(claimDirectory),
        directory: directory(entries),
    };
}
