import v8 from 'node:v8';
import { loadAddon, resolveNativeProjectionAddonPath } from '../core/native-search-projections';
import type { RelationshipRecord, SymbolRecord, SymbolRegistry } from '../symbols';
import { indexSortedSymbols } from '../symbols/registry';
import { buildRelationshipAdjacency, projectRelationshipAdjacencyShard, type RelationshipAdjacency } from './relationship-adjacency';
import type { SnapshotAdjacencyOk, SnapshotRegistryOk, SnapshotVerificationOk } from './snapshot';

interface Directory {
    select(keys: string[]): Uint32Array;
    rank(terms: string[]): { id: number; score: number }[];
}
type Binding = { NavigationDirectory?: new (bytes: Buffer, symbols: number, edges: number) => Directory };
export const NavigationDirectory = (loadAddon(resolveNativeProjectionAddonPath({})) as Binding | undefined)?.NavigationDirectory;

// One working set per immutable publication, charged by serialized input
// bytes and ordinal references. Large queries bypass retention.
class WorkingSet {
    private bytes = 0;
    private readonly entries = new Map<string, unknown>();
    read<T>(key: string, load: () => { value: T; bytes: number }): T {
        if (this.entries.has(key)) return this.entries.get(key) as T;
        const { value, bytes } = load();
        const charge = bytes + Buffer.byteLength(key) + 64;
        const limit = 4 * 1024 * 1024;
        if (charge <= limit) {
            if (this.bytes + charge > limit) {
                this.entries.clear();
                this.bytes = 0;
            }
            this.entries.set(key, value);
            this.bytes += charge;
        }
        return value;
    }
}

interface Index<T> {
    working: WorkingSet;
    offsets: Uint32Array;
    directory: Directory;
    manifestHash: string;
    row(id: number): T;
}
export const snapshotSymbols = new WeakMap<SymbolRegistry, Index<SymbolRecord>>();
export const snapshotEdges = new WeakMap<RelationshipAdjacency, Index<RelationshipRecord>>();

export type SymbolColumn = 'symbolsByKey' | 'symbolsByFile' | 'symbolsByName' | 'symbolsByQualifiedName' | 'symbolsByLabel';

export function lookupRegistrySymbol(registry: SymbolRegistry, id: string): SymbolRecord | undefined {
    const index = snapshotSymbols.get(registry);
    if (!index) return registry.symbolsByInstanceId.get(id);
    const [ordinal] = index.directory.select(['id:' + id]);
    return ordinal === undefined ? undefined : index.row(ordinal);
}

export function lookupRegistryBucket(registry: SymbolRegistry, field: SymbolColumn, value: string): SymbolRecord[] | undefined {
    const index = snapshotSymbols.get(registry);
    if (!index) return registry[field]?.get(value);
    const key = field + ':' + value;
    return index.working.read(key, () => {
        const ids = index.directory.select([key]);
        return { value: ids.length ? Array.from(ids, index.row) : undefined, bytes: charge(index, ids) };
    });
}

function charge<T>(index: Index<T>, ids: Uint32Array) {
    return ids.reduce((sum, id) => sum + 8 + index.offsets[id + 1] - index.offsets[id], 0);
}

export function selectSnapshotEdges(adjacency: RelationshipAdjacency, source?: string, target?: string): RelationshipRecord[] | undefined {
    const index = snapshotEdges.get(adjacency);
    if (!index) return undefined;
    const keys: string[] = [];
    if (source) keys.push('out:' + source);
    if (target) keys.push('in:' + target);
    if (!keys.length) return undefined;
    return index.working.read(JSON.stringify(keys), () => {
        const ids = index.directory.select(keys);
        return { value: Array.from(ids, index.row), bytes: charge(index, ids) };
    });
}

/** Both snapshot and shard readers expose the same compact, exact-endpoint edges. */
export function lookupStructuralEdges(adjacency: RelationshipAdjacency, owner: string, outgoingOnly = false) {
    const selected = selectSnapshotEdges(adjacency, owner, outgoingOnly ? undefined : owner);
    if (selected) {
        const exact = projectRelationshipAdjacencyShard(selected);
        return outgoingOnly ? exact : [
            ...exact.filter(r => r.sourceInstanceId !== owner),
            ...exact.filter(r => r.sourceInstanceId === owner),
        ];
    }
    const outgoing = adjacency.recordsBySourceInstanceId.get(owner) ?? [];
    if (outgoingOnly) return outgoing;
    const incoming = adjacency.recordsByTargetInstanceId.get(owner) ?? [];
    return [...incoming.filter(edge => edge.sourceInstanceId !== owner), ...outgoing];
}

export interface PackedRows { offsets: Uint32Array; bytes: Buffer }

function reader<T>(rows: PackedRows): (id: number) => T {
    const { offsets, bytes } = rows;
    if (!(offsets instanceof Uint32Array) || !Buffer.isBuffer(bytes)
        || offsets[0] !== 0 || offsets[offsets.length - 1] !== bytes.length) throw Error('Invalid navigation rows');
    for (let i = 1; i < offsets.length; i++) {
        if (offsets[i] <= offsets[i - 1]) throw Error('Invalid navigation offset');
    }
    return id => v8.deserialize(bytes.subarray(offsets[id], offsets[id + 1])) as T;
}

export interface PackedSnapshot {
    registry: SnapshotRegistryOk;
    verification: SnapshotVerificationOk;
    adjacency: SnapshotAdjacencyOk;
    symbols: PackedRows;
    edges: PackedRows;
    directory: Buffer;
}

// Ordinary Maps remain available for bulk consumers. Point queries use the
// directory directly, so opening a publication does not rebuild all indexes.
export function openSnapshotIndex(packed: PackedSnapshot) {
    if (!NavigationDirectory) throw Error('Native navigation unavailable');
    const { registry, verification, adjacency, symbols, edges } = packed;
    const directory = new NavigationDirectory(packed.directory, symbols.offsets.length - 1, edges.offsets.length - 1);
    const readSymbol = reader<SymbolRecord>(symbols);
    const readEdge = reader<RelationshipRecord>(edges);
    const reg = registry.registry;
    const graph = adjacency.adjacency;
    if (graph.validatedRecordCount !== edges.offsets.length - 1) throw Error('Invalid relationship count');
    let all: SymbolRegistry | undefined;
    const working = new WorkingSet();
    const cache = new Map<number, WeakRef<SymbolRecord>>();
    function row(id: number) {
        if (all) return all.symbols[id];
        const existing = cache.get(id)?.deref();
        if (existing) return existing;
        const value = readSymbol(id);
        cache.set(id, new WeakRef(value));
        return value;
    }
    function bulk() {
        if (!all) {
            all = indexSortedSymbols(reg.manifest, Array.from({ length: symbols.offsets.length - 1 }, (_, i) => row(i)));
            cache.clear();
        }
        return all;
    }
    for (const field of ['symbols', 'symbolsByInstanceId', 'symbolsByKey', 'symbolsByFile', 'symbolsByName',
        'symbolsByLabel', 'symbolsByQualifiedName'] as const) {
        Object.defineProperty(reg, field, { enumerable: true, get: () => bulk()[field] });
    }
    let full: RelationshipAdjacency | undefined;
    function bulkEdges() {
        if (!full) {
            const files = new Map<string, RelationshipRecord[]>();
            for (let i = 0; i < graph.validatedRecordCount; i++) {
                const edge = readEdge(i);
                const bucket = files.get(edge.file);
                if (bucket) bucket.push(edge);
                else files.set(edge.file, [edge]);
            }
            full = buildRelationshipAdjacency(new Map([...files].map(([file, records]) =>
                [file, projectRelationshipAdjacencyShard(records)])), graph.validatedRecordCount);
        }
        return full;
    }
    for (const field of ['recordsBySourceInstanceId', 'recordsByTargetInstanceId'] as const) {
        Object.defineProperty(graph, field, { enumerable: true, get: () => bulkEdges()[field] });
    }
    snapshotSymbols.set(reg, { directory, working, offsets: symbols.offsets, manifestHash: registry.manifestHash, row });
    snapshotEdges.set(graph, { directory, working, offsets: edges.offsets, manifestHash: adjacency.manifestHash, row: readEdge });
    return [registry, verification, adjacency];
}

const lookupViews = new WeakMap<SymbolRegistry, SymbolRegistry>();

/** Read-only consumers such as the document projector use Map.get. Keep
 * iteration, size and other bulk operations backed by the complete registry. */
export function registryLookupView(registry: SymbolRegistry): SymbolRegistry {
    const index = snapshotSymbols.get(registry);
    if (!index) return registry;
    const existing = lookupViews.get(registry);
    if (existing) return existing;
    function points<T>(get: (key: string) => T | undefined, full: () => Map<string, T>) {
        return new Proxy(new Map<string, T>(), {
            get(_target, field) {
                if (field === 'get') return get;
                if (field === 'has') return (key: string) => get(key) !== undefined;
                const map = full();
                const value = Reflect.get(map, field);
                return typeof value === 'function' ? value.bind(map) : value;
            },
        });
    }
    function bucket(field: SymbolColumn) {
        return points(key => lookupRegistryBucket(registry, field, key), () => registry[field]!);
    }
    const view: SymbolRegistry = {
        manifest: registry.manifest, warnings: registry.warnings,
        get symbols() { return registry.symbols; },
        symbolsByInstanceId: points(id => lookupRegistrySymbol(registry, id), () => registry.symbolsByInstanceId),
        symbolsByFile: bucket('symbolsByFile'), symbolsByKey: bucket('symbolsByKey'),
        symbolsByName: bucket('symbolsByName'), symbolsByQualifiedName: bucket('symbolsByQualifiedName'),
        symbolsByLabel: bucket('symbolsByLabel'),
    };
    lookupViews.set(registry, view);
    snapshotSymbols.set(view, index);
    return view;
}
