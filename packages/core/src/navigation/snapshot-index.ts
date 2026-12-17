import type { DeltaSource } from './delta-dependencies';
import { loadAddon, resolveNativeProjectionAddonPath } from '../core/native-search-projections';
import type { RelationshipRecord, SymbolRecord, SymbolRegistry } from '../symbols';
import { buildSymbolRegistry, indexSortedSymbols } from '../symbols/registry';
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
    private readonly entries = new Map<string, unknown[]>();
    private readonly rows = new Map<number, unknown>();

    select<T>(index: Index<T>, keys: string[]): T[] {
        const key = keys.length === 1 ? keys[0] : JSON.stringify(keys);
        const cached = this.entries.get(key);
        if (cached) return cached as T[];
        const ids = index.directory.select(keys);
        // Symbols and edges have independent, zero-based ordinal spaces.
        const ordinal = (id: number) => index.edge ? ~id : id;
        const values: T[] = [];
        const limit = 4 * 1024 * 1024;
        let charge = Buffer.byteLength(key) + 64 + ids.length * 8;
        let standalone = charge;
        for (const id of ids) {
            const value = this.rows.get(ordinal(id)) as T | undefined;
            const size = index.offsets[id + 1] - index.offsets[id] + 32;
            standalone += size;
            if (value === undefined) charge += size;
            values.push(value ?? index.row(id));
        }
        if (this.bytes + charge > limit) {
            if (standalone > limit) return values;
            // Clearing the buckets also retires every shared row. Re-charge
            // the whole selection, including rows borrowed from the old set.
            this.entries.clear();
            this.rows.clear();
            this.bytes = 0;
            charge = standalone;
        }
        for (let i = 0; i < ids.length; i++) this.rows.set(ordinal(ids[i]), values[i]);
        this.entries.set(key, values);
        this.bytes += charge;
        return values;
    }
}

interface Index<T> {
    edge: boolean;
    working: WorkingSet;
    offsets: Uint32Array;
    directory: Directory;
    manifestHash: string;
    row(id: number): T;
}
export const deltaSources = new WeakMap<SymbolRegistry, DeltaSource>();
export const snapshotSymbols = new WeakMap<SymbolRegistry, Index<SymbolRecord>>();
export const snapshotEdges = new WeakMap<RelationshipAdjacency, Index<RelationshipRecord> & { claims: Directory; importersByFile: Map<string, Set<string>> }>();

export type SymbolColumn = 'symbolsByKey' | 'symbolsByFile' | 'symbolsByName' | 'symbolsByQualifiedName' | 'symbolsByLabel';

export function lookupRegistrySymbol(registry: SymbolRegistry, id: string): SymbolRecord | undefined {
    const index = snapshotSymbols.get(registry);
    if (!index) return registry.symbolsByInstanceId.get(id);
    const key = 'id:' + id;
    return index.working.select(index, [key])[0];
}

export function lookupRegistryBucket(registry: SymbolRegistry, field: SymbolColumn, value: string): SymbolRecord[] | undefined {
    const index = snapshotSymbols.get(registry);
    if (!index) return registry[field]?.get(value);
    const key = field + ':' + value;
    const values = index.working.select(index, [key]);
    return values.length ? values : undefined;
}

export function selectSnapshotEdges(adjacency: RelationshipAdjacency, source?: string, target?: string): RelationshipRecord[] | undefined {
    const index = snapshotEdges.get(adjacency);
    if (!index) return undefined;
    const keys: string[] = [];
    if (source) keys.push('out:' + source);
    if (target) keys.push('in:' + target);
    if (!keys.length) return undefined;
    return index.working.select(index, keys);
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

function validateRows(rows: PackedRows) {
    const { offsets, bytes } = rows;
    if (!(offsets instanceof Uint32Array) || !Buffer.isBuffer(bytes)
        || offsets[0] !== 0 || offsets[offsets.length - 1] !== bytes.length) throw Error('Invalid navigation rows');
    for (let i = 1; i < offsets.length; i++) {
        if (offsets[i] <= offsets[i - 1]) throw Error('Invalid navigation offset');
    }
}

function symbolReader({ offsets, bytes, shapes, extractorVersion }: PackedSnapshot['symbols']) {
    if (!Array.isArray(shapes) || shapes.some(keys => !Array.isArray(keys)
        || keys.some(key => typeof key !== 'string' || key === '__proto__'))) throw Error('Invalid symbol shape');
    return (id: number): SymbolRecord => {
        const start = offsets[id];
        const end = offsets[id + 1];
        const values = JSON.parse(bytes.toString('utf8', start, end));
        if (!Array.isArray(values)) return values;
        const keys = shapes[values[0]];
        if (!keys || keys.length + 1 !== values.length) throw Error('Invalid symbol tuple');
        const row: Record<string, unknown> = {};
        for (let i = 0; i < keys.length; i++) row[keys[i]] = values[i + 1];
        if (row.extractorVersion === null) row.extractorVersion = extractorVersion;
        return row as unknown as SymbolRecord;
    };
}

export interface PackedSnapshot {
    lengths?: number[];
    semanticKeys?: [string, string][];
    registry: SnapshotRegistryOk;
    verification: SnapshotVerificationOk;
    adjacency: SnapshotAdjacencyOk;
    symbols: PackedRows & { shapes: string[][]; extractorVersion?: string };
    edges: PackedRows;
    importersByFile: Map<string, Set<string>>;
    claims: Buffer;
    directory: Buffer;
}

// Ordinary Maps remain available for bulk consumers. Point queries use the
// directory directly, so opening a publication does not rebuild all indexes.
export function openSnapshotIndex(packed: PackedSnapshot) {
    if (!NavigationDirectory) throw Error('Native navigation unavailable');
    const { registry, verification, adjacency, symbols, edges } = packed;
    const directory = new NavigationDirectory(packed.directory, symbols.offsets.length - 1, edges.offsets.length - 1);
    validateRows(symbols);
    validateRows(edges);
    const claims = new NavigationDirectory(packed.claims, adjacency.manifest.files.length, 0);
    const { importersByFile } = packed;
    if (!(importersByFile instanceof Map)) throw Error('Invalid import directory');
    for (const [file, owners] of importersByFile) {
        if (typeof file !== 'string' || !(owners instanceof Set)) throw Error('Invalid import bucket');
        for (const owner of owners) if (typeof owner !== 'string') throw Error('Invalid import owner');
    }
    const readEdge = (id: number): RelationshipRecord =>
        JSON.parse(edges.bytes.toString('utf8', edges.offsets[id], edges.offsets[id + 1]));
    const reg = registry.registry;
    const graph = adjacency.adjacency;
    if (graph.validatedRecordCount !== edges.offsets.length - 1) throw Error('Invalid relationship count');
    const working = new WorkingSet();
    attachSymbols(reg, symbols, directory, working, registry.manifestHash);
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
    deltaSources.set(reg, {
        manifest: adjacency.manifest, directory: packed.claims, packed, readEdge,
        files: keys => keys.flatMap(key => Array.from(claims.select([key]))),
        incoming: ids => ids.flatMap(id => Array.from(directory.select(['in:' + id]), readEdge)),
    });
    snapshotEdges.set(graph, { claims, importersByFile, edge: true, directory, working, offsets: edges.offsets, manifestHash: adjacency.manifestHash, row: readEdge });
    return [registry, verification, adjacency] as const;
}

const lookupViews = new WeakMap<SymbolRegistry, SymbolRegistry>();

/** Read-only consumers such as the document projector use Map.get. Keep
 * iteration, size and other bulk operations backed by the complete registry. */
export function registryLookupView(registry: SymbolRegistry): SymbolRegistry {
    const index = snapshotSymbols.get(registry);
    if (!index) return registry;
    const existing = lookupViews.get(registry);
    if (existing) return existing;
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
export function overlayRegistry(parent: SymbolRegistry, replacement: SymbolRegistry, changed: ReadonlySet<string>): SymbolRegistry {
    const base = registryLookupView(parent);
    let full: SymbolRegistry | undefined;
    function bulk() {
        return full ??= buildSymbolRegistry({ manifest: replacement.manifest,
            symbols: [...parent.symbols.filter(s => !changed.has(s.file)), ...replacement.symbols] });
    }
    function bucket(field: SymbolColumn) {
        return points(key => {
            const kept = base[field]?.get(key)?.filter(s => !changed.has(s.file)) ?? [];
            const added = replacement[field]?.get(key) ?? [];
            if (!added.length) return kept.length ? kept : undefined;
            return kept.concat(added).sort((a, b) => a.file < b.file ? -1 : a.file > b.file ? 1 : 0);
        }, () => bulk()[field]!);
    }
    return {
        manifest: replacement.manifest, warnings: replacement.warnings,
        get symbols() { return bulk().symbols; },
        symbolsByInstanceId: points(id => {
            const old = base.symbolsByInstanceId.get(id);
            return replacement.symbolsByInstanceId.get(id) ?? (old && !changed.has(old.file) ? old : undefined);
        }, () => bulk().symbolsByInstanceId),
        symbolsByFile: bucket('symbolsByFile'), symbolsByKey: bucket('symbolsByKey'),
        symbolsByName: bucket('symbolsByName'), symbolsByQualifiedName: bucket('symbolsByQualifiedName'),
        symbolsByLabel: bucket('symbolsByLabel'),
    };
}

function attachSymbols(reg: SymbolRegistry, symbols: PackedSnapshot['symbols'], directory: Directory,
    working: WorkingSet, manifestHash: string) {
    const readSymbol = symbolReader(symbols);
    let all: SymbolRegistry | undefined;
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
    snapshotSymbols.set(reg, { edge: false, directory, working, offsets: symbols.offsets, manifestHash, row });
}

export type WorkerSymbolIndex = {
    symbols: Omit<PackedSnapshot['symbols'], 'bytes'> & { bytes: Uint8Array };
    directory: Uint8Array;
    edgeCount: number;
    manifest: SymbolRegistry['manifest'];
    manifestHash: string;
};

/** Transfer only exact-size copies. The parent may still need the whole snapshot. */
export function prepareWorkerSymbolIndex(parent: PackedSnapshot) {
    // The row and directory views can reference a single shared snapshot buffer.
    // Do not clone that backing buffer or transfer/detach any parent-owned bytes.
    const bytes = new Uint8Array(parent.symbols.bytes);
    const offsets = new Uint32Array(parent.symbols.offsets);
    const directory = new Uint8Array(parent.directory);
    const index: WorkerSymbolIndex = {
        symbols: { ...parent.symbols, bytes, offsets },
        directory,
        edgeCount: parent.edges.offsets.length - 1,
        manifest: parent.registry.registry.manifest,
        manifestHash: parent.registry.manifestHash,
    };
    return { index, transfer: [bytes.buffer, offsets.buffer, directory.buffer] };
}

export function reopenWorkerSymbols(index: WorkerSymbolIndex) {
    if (!NavigationDirectory) throw Error('Native navigation unavailable');
    const symbols = { ...index.symbols, bytes: Buffer.from(index.symbols.bytes.buffer,
        index.symbols.bytes.byteOffset, index.symbols.bytes.byteLength) };
    const directoryBytes = Buffer.from(index.directory.buffer, index.directory.byteOffset, index.directory.byteLength);
    const directory = new NavigationDirectory(directoryBytes, symbols.offsets.length - 1, index.edgeCount);
    const reg = indexSortedSymbols(index.manifest, []);
    attachSymbols(reg, symbols, directory, new WorkingSet(), index.manifestHash);
    return reg;
}
