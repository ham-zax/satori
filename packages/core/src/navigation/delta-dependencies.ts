import {
    dependencyTargetFilesFromCompactTable,
    getPackedResolutionClaims,
} from '../relationships/claim-codec';
import { inheritedSemanticKeys } from './semantic-delta';
import type { RelationshipAnalysisEvidence } from '../relationships/builder';
import { resolveRelativeModulePath } from '../relationships/python-resolution';
import { compareRelationshipRecords } from '../relationships/shard-format';
import type { SymbolRegistry, SymbolRecord, RelationshipManifest, RelationshipRecord } from '../symbols';
import { readRelationshipAnalysisEvidence } from '../symbols/sidecar-reads';
import { deltaSources, registryLookupView, type PackedSnapshot } from './snapshot-index';

// Keep dependency postings in the existing authenticated file-ordinal directory.
// Old snapshots and projections that lack evidence have no completeness posting.
const complete = 'd\0complete';
const target = (file: string) => 'd\0file:' + file;
const call = (name: string) => 'd\0call:' + name;

export function dependencyKeys(
    file: string, language: string, evidence: RelationshipAnalysisEvidence,
    registry: SymbolRegistry, files: ReadonlySet<string>,
): string[] {
    const keys = new Set([complete]);
    for (const site of evidence.callSites) keys.add(call(site.calleeName));
    for (const binding of evidence.moduleBindings) {
        if (!binding.moduleSpecifier || (binding.kind !== 'import' && binding.kind !== 'reexport')) continue;
        const resolved = resolveRelativeModulePath(file, binding.moduleSpecifier, registry, language, files);
        if (resolved) keys.add(target(resolved));
    }
    const packed = getPackedResolutionClaims(evidence);
    if (packed) {
        for (const targetFile of dependencyTargetFilesFromCompactTable(packed.table)) {
            keys.add(target(targetFile));
        }
    } else {
        for (const claim of evidence.resolutionClaims ?? []) {
            for (const key of claim.dependencyKeys) {
                const path = key.startsWith('typescript-target:') ? key.slice('typescript-target:'.length) : key;
                const colon = path.indexOf(':');
                if (colon > 0) keys.add(target(path.slice(0, colon)));
            }
        }
    }
    return [...keys];
}

export interface DeltaSource {
    manifest: RelationshipManifest;
    directory: Buffer;
    packed: PackedSnapshot;
    readEdge(id: number): RelationshipRecord;
    incoming(ids: string[]): RelationshipRecord[];
    files(keys: string[]): number[];
}


// The native directory constructor has already checked the offset and ordinal bounds.
function owners(source: DeltaSource) {
    const bytes = source.directory;
    const files = source.manifest.files;
    const result = new Map<string, string[]>();
    for (let i = 0; i < bytes.readUInt32LE(0); i++) {
        const offset = bytes.readUInt32LE(4 + 4 * i);
        const end = bytes.readUInt32LE(8 + 4 * i);
        const start = offset + 4 + bytes.readUInt32LE(offset);
        const key = bytes.toString('utf8', offset + 4, start);
        if (key === complete && end - start !== 4 * files.length) return;
        for (let pos = start; pos < end; pos += 4) {
            const file = files[bytes.readUInt32LE(pos)].path;
            const keys = result.get(file);
            if (keys) keys.push(key);
            else result.set(file, [key]);
        }
    }
    if (result.size === files.length && [...result.values()].every(keys => keys.includes(complete))) return result;
}

export function snapshotSemanticKeys(registry: SymbolRegistry) {
    const source = deltaSources.get(registry);
    return source?.packed.semanticKeys ? new Map(source.packed.semanticKeys) : inheritedSemanticKeys(source && owners(source));
}

export function selectDeltaSource(
    registry: SymbolRegistry, changed: ReadonlySet<string>, replacements: readonly SymbolRecord[],
    rebuilt: readonly { path: string; language: string }[],
) {
    const source = deltaSources.get(registry);
    if (!source || changed.size !== 1 || rebuilt.length !== 1) return;
    const [file] = changed;
    const before = registry.manifest.files.find(f => f.path === file);
    // Membership and language changes can redirect imports in untouched files.
    if (!before || file.includes(':') || rebuilt[0].path !== file || rebuilt[0].language !== before.language) return;
    const parent = source.packed;
    if (parent.lengths?.length !== parent.symbols.offsets.length - 1 || !parent.semanticKeys
        || source.files([complete]).length !== source.manifest.files.length
        || source.manifest.files.length !== registry.manifest.files.length) return;
    const semanticKeys = new Map(parent.semanticKeys);
    const retained = new Map<string, string[]>();
    const ranges = new Map<string, { start: number; count: number }>();
    let start = 0;
    for (const [i, entry] of source.manifest.files.entries()) {
        if (entry.path !== registry.manifest.files[i].path || registry.manifest.files[i].nonFileSymbolCount === undefined) return;
        ranges.set(entry.path, { start, count: entry.relationshipCount });
        start += entry.relationshipCount;
        const key = semanticKeys.get(entry.path);
        retained.set(entry.path, key ? [key] : []);
    }
    if (start !== parent.edges.offsets.length - 1) return;
    const callKeys = new Set<string>();
    const ids = new Set<string>();
    for (const symbol of registryLookupView(registry).symbolsByFile.get(file) ?? []) {
        ids.add(symbol.symbolInstanceId);
        callKeys.add(call(symbol.name));
    }
    for (const symbol of replacements) callKeys.add(call(symbol.name));
    const records: RelationshipRecord[] = [];
    const selected = new Set([file]);
    for (const record of source.incoming([...ids])) selected.add(record.file);
    for (const ordinal of source.files([target(file)])) selected.add(source.manifest.files[ordinal].path);
    // A complete CBM owner cannot bind to a namesake in another language.
    // Explicit dependencies above and provider invalidations still take precedence.
    for (const ordinal of source.files([...callKeys])) {
        const owner = registry.manifest.files[ordinal];
        if (owner.language === before.language || !semanticKeys.has(owner.path)) selected.add(owner.path);
    }
    for (const entry of registry.manifest.files) if (entry.language === 'python') selected.add(entry.path);
    let removedExact = 0;
    const analysisByFile = new Map<string, RelationshipAnalysisEvidence>();
    const load = async (files: ReadonlySet<string>, publicationId: string, navigationRoot: string) => {
        const pending = [...files].filter(path => retained.has(path));
        if (!pending.length) return;
        const result = await readRelationshipAnalysisEvidence({
            normalizedRootPath: registry.manifest.normalizedRootPath, publicationId, navigationRoot,
            manifest: source.manifest, files: pending,
        });
        if (result.status !== 'ok' || result.analysisByFile.size !== pending.length) {
            throw new Error('Cannot read selected parent relationship contributions.');
        }
        for (const [path, evidence] of result.analysisByFile) {
            analysisByFile.set(path, evidence);
            retained.delete(path);
            const { start, count } = ranges.get(path)!;
            for (let i = start; i < start + count; i++) {
                const record = source.readEdge(i);
                if (record.file !== path) throw Error('Invalid relationship row ownership');
                records.push(record);
                if (record.sourceInstanceId && record.targetInstanceId) removedExact++;
            }
        }
        records.sort(compareRelationshipRecords);
    };
    return { parent, get removedExact() { return removedExact; }, semanticKeys, manifest: source.manifest, records, analysisByFile, selected, retained, load };
}
