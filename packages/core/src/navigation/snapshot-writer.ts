import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import type { RelationshipManifest, RelationshipRecord, SymbolRecord } from '../symbols';
import { compareRelationshipRecords } from '../symbols/sidecar-reads';
import type { ResolutionClaim } from '../relationships/resolution';
import { compareNavigationRelationshipRecords } from './relationship-adjacency';
import { buildSymbolMetadataCorpusChunked } from './metadata';
import type { PackedRows, SymbolColumn } from './snapshot-index';
import type { SnapshotAdjacencyInput, SnapshotRegistryOk, SnapshotVerificationOk } from './snapshot';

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
    private ops = 0;

    public shouldYield(): boolean {
        if ((++this.ops & 255) !== 0) return false;
        return performance.now() - this.start >= PACK_YIELD_BUDGET_MS;
    }

    public async yield(): Promise<void> {
        await yieldToEventLoop();
        this.start = performance.now();
    }

    public async checkpoint(): Promise<void> {
        if (this.shouldYield()) {
            await this.yield();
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
function hasUndefinedValuedKey(value: unknown): boolean {
    if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i += 1) {
            const entry = value[i];
            if (entry === undefined) return true;
            if (entry !== null && typeof entry === 'object' && hasUndefinedValuedKey(entry)) return true;
        }
        return false;
    }
    if (value !== null && typeof value === 'object') {
        const prototype: unknown = Object.getPrototypeOf(value);
        if (prototype !== Object.prototype && prototype !== null) return false;
        for (const key in value as Record<string, unknown>) {
            if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
            const entry = (value as Record<string, unknown>)[key];
            if (entry === undefined) return true;
            if (entry !== null && typeof entry === 'object' && hasUndefinedValuedKey(entry)) return true;
        }
    }
    return false;
}

/** Returns the original reference when already normalized. Treat the result as read-only. */
export function stripUndefinedValuedKeys<T>(value: T): T {
    if (value === null || typeof value !== 'object' || !hasUndefinedValuedKey(value)) {
        return value;
    }
    if (Array.isArray(value)) {
        return value.map((entry) => (entry === undefined ? null : stripUndefinedValuedKeys(entry))) as T;
    }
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

function isJsonLossless(value: unknown): boolean {
    if (typeof value === 'number') {
        return Number.isFinite(value) && !Object.is(value, -0);
    }
    if (value === undefined) return false;
    if (value !== null && typeof value === 'object') {
        if (Array.isArray(value)) {
            for (let i = 0; i < value.length; i += 1) {
                if (!isJsonLossless(value[i])) return false;
            }
            return true;
        }
        for (const key in value as Record<string, unknown>) {
            if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
            if (!isJsonLossless((value as Record<string, unknown>)[key])) return false;
        }
    }
    return true;
}

/** Preserve both stable sort passes of the full reader without retaining its graph. */
export function encodeShard(records: readonly RelationshipRecord[], claimKeys: string[] = []) {
    const edges = [...records].sort(compareRelationshipRecords).sort(compareNavigationRelationshipRecords)
        .map(r => ({ file: r.file, imports: r.type === 'IMPORTS', source: r.sourceInstanceId, target: r.targetInstanceId, bytes: isJsonLossless(r) ? Buffer.from(JSON.stringify(r)) : encodeExceptionalRow(r) }));
    return { edges, claimKeys };
}

export async function encodePublicationEdges(
    records: readonly RelationshipRecord[],
    manifest: RelationshipManifest,
    claimsFor: (file: string) => readonly ResolutionClaim[] | undefined,
) {
    const recordsByFile = new Map<string, RelationshipRecord[]>();
    for (const record of records) {
        const fileRecords = recordsByFile.get(record.file);
        if (fileRecords) fileRecords.push(record);
        else recordsByFile.set(record.file, [record]);
    }
    const edgeShards: EdgeShards = new Map();
    let recordCount = 0;
    const packBudget = new YieldBudget();
    let validatedRecordCount = 0;
    for (const file of manifest.files) {
        // The edge codec serializes JSON directly. Only cardinalities are
        // persisted here, so avoid sorting and constructing a second graph.
        const fileRecords = recordsByFile.get(file.path) ?? [];
        for (const record of fileRecords) if (record.sourceInstanceId && record.targetInstanceId) recordCount++;
        validatedRecordCount += fileRecords.length;
        edgeShards.set(
            file.path,
            encodeShard(
                fileRecords,
                shardClaimKeys(claimsFor(file.path)),
            ),
        );
        await packBudget.checkpoint();
    }

    return { edgeShards, recordCount, validatedRecordCount };
}

async function pack(rows: Buffer[]): Promise<PackedRows> {
    const budget = new YieldBudget();
    const offsets = new Uint32Array(rows.length + 1);
    for (let i = 0; i < rows.length; i++) {
        offsets[i + 1] = offsets[i] + rows[i].length;
        if (budget.shouldYield()) await budget.yield();
    }
    const bytes = Buffer.allocUnsafe(offsets[rows.length]!);
    for (let i = 0; i < rows.length; i++) {
        rows[i]!.copy(bytes, offsets[i]!);
        if (budget.shouldYield()) await budget.yield();
    }
    return { offsets, bytes };
}

// JSON.stringify normally erases the sign of zero. Keep it for direct
// registry input and use object rows for reserved property names.
function encodeExceptionalRow(symbol: SymbolRecord | RelationshipRecord): Buffer {
    const json = JSON as JSON & { rawJSON(text: string): unknown };
    return Buffer.from(JSON.stringify(symbol, (_, value) => {
        if (typeof value === 'number' && !Number.isFinite(value)) throw new TypeError('Non-finite navigation value');
        return Object.is(value, -0) ? json.rawJSON('-0') : value;
    }));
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
        // must not survive packing via the object fallback below: normalize to
        // exactly what a sidecar reader decodes for the same publication.
        const symbol = stripUndefinedValuedKeys(symbols[index]!);
        const keys = Object.keys(symbol);
        const values = Object.values(symbol);
        const version = keys.indexOf('extractorVersion');
        if (version >= 0 && symbol.extractorVersion === extractorVersion) values[version] = null;
        if (keys.includes('__proto__') || !isJsonLossless(values)) {
            rows[index] = encodeExceptionalRow(symbol);
        } else {
            const signature = keys.some(key => key.includes('\0')) ? `j:${JSON.stringify(keys)}` : `k:${keys.join('\0')}`;
            let id = ids.get(signature);
            if (id === undefined) {
                id = shapes.push(keys) - 1;
                ids.set(signature, id);
            }
            rows[index] = Buffer.from(JSON.stringify([id, ...values]));
        }
        if (budget.shouldYield()) await budget.yield();
    }
    return { ...(await pack(rows)), shapes, extractorVersion };
}

function posting(ids: number[]): Buffer {
    const bytes = Buffer.allocUnsafe(ids.length * 4);
    ids.forEach((id, i) => bytes.writeUInt32LE(id, i * 4));
    return bytes;
}

function isAsciiString(value: string): boolean {
    for (let i = 0; i < value.length; i += 1) {
        if (value.charCodeAt(i) >= 0x80) return false;
    }
    return true;
}

async function directory(entries: Map<string, Buffer>): Promise<Buffer> {
    const budget = new YieldBudget();
    let allAscii = true;
    for (const key of entries.keys()) {
        if (!isAsciiString(key)) {
            allAscii = false;
            break;
        }
        if (budget.shouldYield()) await budget.yield();
    }
    if (allAscii) {
        // For pure ASCII keys, UTF-16 string order equals UTF-8 byte order and
        // string length equals UTF-8 byte length, avoiding per-key Buffers.
        const sorted: Array<[string, Buffer]> = [];
        let size = 8 + 4 * entries.size;
        for (const pair of entries) {
            sorted.push(pair);
            size += 4 + pair[0].length + pair[1].length;
            if (budget.shouldYield()) await budget.yield();
        }
        sorted.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
        const result = Buffer.allocUnsafe(size);
        result.writeUInt32LE(sorted.length);
        let offset = 8 + 4 * sorted.length;
        for (let i = 0; i < sorted.length; i += 1) {
            const [key, data] = sorted[i]!;
            result.writeUInt32LE(offset, 4 + 4 * i);
            offset = result.writeUInt32LE(key.length, offset);
            offset += result.write(key, offset, 'latin1');
            offset += data.copy(result, offset);
            if (budget.shouldYield()) await budget.yield();
        }
        result.writeUInt32LE(offset, 4 + 4 * sorted.length);
        return result;
    }
    const sorted: Array<{ key: Buffer; data: Buffer }> = [];
    for (const [key, data] of entries) {
        sorted.push({ key: Buffer.from(key), data });
        if (budget.shouldYield()) await budget.yield();
    }
    sorted.sort((a, b) => a.key.compare(b.key));
    let size = 8 + 4 * sorted.length;
    for (const entry of sorted) {
        size += 4 + entry.key.length + entry.data.length;
        if (budget.shouldYield()) await budget.yield();
    }
    const result = Buffer.allocUnsafe(size);
    result.writeUInt32LE(sorted.length);
    let offset = 8 + 4 * sorted.length;
    for (const [i, { key, data }] of sorted.entries()) {
        result.writeUInt32LE(offset, 4 + 4 * i);
        offset = result.writeUInt32LE(key.length, offset);
        offset += key.copy(result, offset);
        offset += data.copy(result, offset);
        if (budget.shouldYield()) await budget.yield();
    }
    result.writeUInt32LE(offset, 4 + 4 * sorted.length);
    return result;
}

export async function packSnapshot(registry: SnapshotRegistryOk, verification: SnapshotVerificationOk,
    adjacency: SnapshotAdjacencyInput, shards: EdgeShards) {
    const budget = new YieldBudget();
    const reg = registry.registry;
    const ordinals = new Map<SymbolRecord, number>();
    for (let i = 0; i < reg.symbols.length; i++) {
        ordinals.set(reg.symbols[i]!, i);
        if (budget.shouldYield()) await budget.yield();
    }
    const entries = new Map<string, Buffer>();
    const add = (key: string, ids: number[]) => entries.set(key, posting(ids));
    for (const [s, id] of ordinals) {
        add('id:' + s.symbolInstanceId, [id]);
        if (budget.shouldYield()) await budget.yield();
    }
    const fields: SymbolColumn[] = ['symbolsByKey', 'symbolsByFile', 'symbolsByName', 'symbolsByQualifiedName', 'symbolsByLabel'];
    for (const field of fields) {
        for (const [key, rows] of reg[field]!) {
            add(field + ':' + key, rows.map(s => ordinals.get(s)!));
            if (budget.shouldYield()) await budget.yield();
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
        if (budget.shouldYield()) await budget.yield();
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
            if (budget.shouldYield()) await budget.yield();
        }
    }
    if (edges.length !== adjacency.adjacency.validatedRecordCount) throw Error('Incomplete navigation snapshot');
    for (const [key, ids] of endpoints) {
        add(key, ids);
        if (budget.shouldYield()) await budget.yield();
    }

    // Preserve JavaScript Unicode segmentation, Math.log and UTF-16 tie ordering.
    const corpus = await buildSymbolMetadataCorpusChunked(reg, registry.manifestHash);
    const ties = new Map<string, number>();
    const sortedIds = corpus.docs.map(s => s.symbolInstanceId).sort();
    for (let i = 0; i < sortedIds.length; i++) {
        ties.set(sortedIds[i]!, i);
        if (budget.shouldYield()) await budget.yield();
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
        if (budget.shouldYield()) await budget.yield();
    }
    // Keep only file ordinals. Evidence is read from the verified shards on demand.
    const claims = new Map<string, number[]>();
    for (const [ordinal, file] of adjacency.manifest.files.entries()) {
        for (const key of shards.get(file.path)?.claimKeys ?? []) {
            const ids = claims.get(key);
            if (ids) ids.push(ordinal);
            else claims.set(key, [ordinal]);
        }
        if (budget.shouldYield()) await budget.yield();
    }
    const claimDirectory = new Map<string, Buffer>();
    for (const [key, ids] of claims) {
        claimDirectory.set(key, posting(ids));
        if (budget.shouldYield()) await budget.yield();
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
