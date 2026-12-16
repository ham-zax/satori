import v8 from 'node:v8';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import type { RelationshipRecord, SymbolRecord } from '../symbols';
import { compareRelationshipRecords } from '../symbols/sidecar-reads';
import type { ResolutionClaim } from '../relationships/resolution';
import { compareNavigationRelationshipRecords } from './relationship-adjacency';
import { buildSymbolMetadataCorpusChunked } from './metadata';
import type { PackedRows, SymbolColumn } from './snapshot-index';
import type { SnapshotAdjacencyOk, SnapshotRegistryOk, SnapshotVerificationOk } from './snapshot';

type EncodedEdge = { file: string; imports: boolean; source?: string; target?: string; bytes: Buffer };
export type EdgeShards = Map<string, { edges: EncodedEdge[]; claimKeys: string[] }>;

/** Elapsed-time budget between event-loop yields while packing a snapshot. */
const PACK_YIELD_BUDGET_MS = 6;

/**
 * Shared elapsed-time yield budget for one packing phase: loops call
 * `checkpoint()` per item and actually yield only once the budget is spent,
 * so packing a large publication never stalls the main-thread event loop.
 * Exported so publication-time packing outside this module (the per-file
 * shard encoding loop) reuses the same ~6ms cadence instead of a second one.
 */
export class YieldBudget {
    private start = performance.now();

    public async checkpoint(): Promise<void> {
        if (performance.now() - this.start >= PACK_YIELD_BUDGET_MS) {
            await yieldToEventLoop();
            this.start = performance.now();
        }
    }
}

// Resolution-claim locator keys. A claim is indexed under every value that
// claim-evidence reads can match it by, so a locator selects a superset of
// the shards that contain matches and the exact match logic still decides.
export function sourceClaimKey(sourceInstanceId: string): string {
    return `s\0${sourceInstanceId}`;
}

export function symbolIdClaimKey(symbolInstanceId: string): string {
    return `i\0${symbolInstanceId}`;
}

export function symbolNameClaimKey(qualifiedName: string): string {
    return `n\0${qualifiedName}`;
}

function resolutionClaimKeys(claim: ResolutionClaim): string[] {
    const keys: string[] = [];
    if (claim.sourceInstanceId) keys.push(sourceClaimKey(claim.sourceInstanceId));
    if (claim.targetInstanceId) keys.push(symbolIdClaimKey(claim.targetInstanceId));
    if (claim.targetSymbol) keys.push(symbolNameClaimKey(claim.targetSymbol));
    for (const candidate of claim.observation.candidates) {
        if (candidate.symbolInstanceId) keys.push(symbolIdClaimKey(candidate.symbolInstanceId));
        if (candidate.qualifiedName) keys.push(symbolNameClaimKey(candidate.qualifiedName));
    }
    return keys;
}

export function shardClaimKeys(claims: readonly ResolutionClaim[] = []): string[] {
    return [...new Set(claims.flatMap(resolutionClaimKeys))];
}

/**
 * Returns a copy of a shard-bound record with explicit undefined-valued
 * object keys removed, recursively. Sidecar shards persist as JSON, which
 * drops those keys, so packed shards must drop them too or decoded packed
 * records would carry undefined-valued keys the sidecar readers never
 * return. Arrays keep their length (undefined elements become null, as
 * JSON.stringify encodes them); non-plain objects (class instances, Dates,
 * Buffers) pass through untouched because JSON shard records never hold
 * them. This is the single normalizer for packed symbols and relationship
 * records; callers must not hand-roll parallel copies.
 */
export function stripUndefinedValuedKeys<T>(value: T): T {
    if (Array.isArray(value)) {
        return value.map((entry) => (entry === undefined ? null : stripUndefinedValuedKeys(entry))) as T;
    }
    if (value !== null && typeof value === 'object') {
        const prototype: unknown = Object.getPrototypeOf(value);
        if (prototype !== Object.prototype && prototype !== null) return value;
        const entries: Array<[string, unknown]> = [];
        for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
            if (entry !== undefined) entries.push([key, stripUndefinedValuedKeys(entry)]);
        }
        // fromEntries defines '__proto__' as an own property instead of
        // mutating the copy's prototype, matching JSON.parse semantics.
        return Object.fromEntries(entries) as T;
    }
    return value;
}

/** Preserve both stable sort passes of the full reader without retaining its graph. */
export function encodeShard(records: readonly RelationshipRecord[], claimKeys: string[] = []) {
    const edges = [...records].sort(compareRelationshipRecords).sort(compareNavigationRelationshipRecords)
        .map(r => ({ file: r.file, imports: r.type === 'IMPORTS', source: r.sourceInstanceId, target: r.targetInstanceId, bytes: v8.serialize(r) }));
    return { edges, claimKeys };
}

async function pack(rows: Buffer[]): Promise<PackedRows> {
    const budget = new YieldBudget();
    const offsets = new Uint32Array(rows.length + 1);
    for (let i = 0; i < rows.length; i++) {
        offsets[i + 1] = offsets[i] + rows[i].length;
        if (i % 1024 === 1023) await budget.checkpoint();
    }
    const bytes = Buffer.allocUnsafe(offsets[rows.length]!);
    for (let i = 0; i < rows.length; i++) {
        rows[i]!.copy(bytes, offsets[i]!);
        await budget.checkpoint();
    }
    return { offsets, bytes };
}

// Shard records are parsed JSON. Share ordered property names and the
// publication's common extractor version, retaining any per-row override.
async function packSymbols(symbols: readonly SymbolRecord[]) {
    const budget = new YieldBudget();
    const extractorVersion = symbols[0]?.extractorVersion;
    const shapes: string[][] = [];
    const ids = new Map<string, number>();
    const rows: Buffer[] = new Array(symbols.length);
    for (let index = 0; index < symbols.length; index++) {
        // Symbols persist in JSON shards, so explicit undefined-valued keys
        // must not survive packing via the v8 fallback below: normalize to
        // exactly what a sidecar reader decodes for the same publication.
        const symbol = stripUndefinedValuedKeys(symbols[index]!);
        const keys = Object.keys(symbol);
        if (keys.includes('__proto__')) {
            rows[index] = v8.serialize(symbol);
        } else {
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
            rows[index] = lossless ? Buffer.from(json) : v8.serialize(symbol);
        }
        await budget.checkpoint();
    }
    return { ...(await pack(rows)), shapes, extractorVersion };
}

function posting(ids: number[]): Buffer {
    const bytes = Buffer.allocUnsafe(ids.length * 4);
    ids.forEach((id, i) => bytes.writeUInt32LE(id, i * 4));
    return bytes;
}

async function directory(entries: Map<string, Buffer>): Promise<Buffer> {
    const budget = new YieldBudget();
    const sorted: Array<{ key: Buffer; data: Buffer }> = [];
    for (const [key, data] of entries) {
        sorted.push({ key: Buffer.from(key), data });
        await budget.checkpoint();
    }
    sorted.sort((a, b) => a.key.compare(b.key));
    let size = 8 + 4 * sorted.length;
    for (const entry of sorted) {
        size += 4 + entry.key.length + entry.data.length;
        await budget.checkpoint();
    }
    const result = Buffer.allocUnsafe(size);
    result.writeUInt32LE(sorted.length);
    let offset = 8 + 4 * sorted.length;
    for (const [i, { key, data }] of sorted.entries()) {
        result.writeUInt32LE(offset, 4 + 4 * i);
        offset = result.writeUInt32LE(key.length, offset);
        offset += key.copy(result, offset);
        offset += data.copy(result, offset);
        await budget.checkpoint();
    }
    result.writeUInt32LE(offset, 4 + 4 * sorted.length);
    return result;
}

export async function packSnapshot(registry: SnapshotRegistryOk, verification: SnapshotVerificationOk,
    adjacency: SnapshotAdjacencyOk, shards: EdgeShards) {
    const budget = new YieldBudget();
    const reg = registry.registry;
    const ordinals = new Map<SymbolRecord, number>();
    for (let i = 0; i < reg.symbols.length; i++) {
        ordinals.set(reg.symbols[i]!, i);
        await budget.checkpoint();
    }
    const entries = new Map<string, Buffer>();
    const add = (key: string, ids: number[]) => entries.set(key, posting(ids));
    for (const [s, id] of ordinals) {
        add('id:' + s.symbolInstanceId, [id]);
        await budget.checkpoint();
    }
    const fields: SymbolColumn[] = ['symbolsByKey', 'symbolsByFile', 'symbolsByName', 'symbolsByQualifiedName', 'symbolsByLabel'];
    for (const field of fields) {
        for (const [key, rows] of reg[field]!) {
            add(field + ':' + key, rows.map(s => ordinals.get(s)!));
            await budget.checkpoint();
        }
    }
    const edges: Buffer[] = [];
    // A file contributes every source seen in its records, even on partial
    // edges. Only sources with a resolved import can extend its frontier.
    const importers = new Set<string>();
    for (const shard of shards.values()) {
        for (const { source, target, imports } of shard.edges) {
            if (imports && source && target) importers.add(source);
        }
        await budget.checkpoint();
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
            await budget.checkpoint();
        }
    }
    if (edges.length !== adjacency.adjacency.validatedRecordCount) throw Error('Incomplete navigation snapshot');
    for (const [key, ids] of endpoints) {
        add(key, ids);
        await budget.checkpoint();
    }

    // Preserve JavaScript Unicode segmentation, Math.log and UTF-16 tie ordering.
    const corpus = await buildSymbolMetadataCorpusChunked(reg, registry.manifestHash);
    const ties = new Map<string, number>();
    const sortedIds = corpus.docs.map(s => s.symbolInstanceId).sort();
    for (let i = 0; i < sortedIds.length; i++) {
        ties.set(sortedIds[i]!, i);
        await budget.checkpoint();
    }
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
        await budget.checkpoint();
    }
    // Keep only file ordinals. Evidence is read from the verified shards on demand.
    const claims = new Map<string, number[]>();
    for (const [ordinal, file] of adjacency.manifest.files.entries()) {
        for (const key of shards.get(file.path)?.claimKeys ?? []) {
            const ids = claims.get(key);
            if (ids) ids.push(ordinal);
            else claims.set(key, [ordinal]);
        }
        await budget.checkpoint();
    }
    const claimDirectory = new Map<string, Buffer>();
    for (const [key, ids] of claims) {
        claimDirectory.set(key, posting(ids));
        await budget.checkpoint();
    }
    const { recordCount, validatedRecordCount } = adjacency.adjacency;
    return {
        registry: { ...registry, registry: { manifest: reg.manifest, warnings: reg.warnings } },
        verification,
        adjacency: { ...adjacency, adjacency: { recordCount, validatedRecordCount } },
        symbols: await packSymbols(reg.symbols),
        edges: await pack(edges),
        importersByFile,
        claims: await directory(claimDirectory),
        directory: await directory(entries),
    };
}
