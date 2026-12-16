import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SYMBOL_REGISTRY_SCHEMA_VERSION, type RelationshipRecord, type SymbolRecord } from '../symbols/contracts';
import { buildSymbolRegistry } from '../symbols/registry';
import { stagePublicationNavigation, writePublicationNavigationSnapshot } from '../symbols/sidecar-lifecycle';
import type { SymbolRegistry } from '../symbols/registry';
import type { RelationshipAnalysisEvidence } from '../relationships';
import type { ResolutionClaim } from '../relationships/resolution';
import { JsonNavigationStore } from './store';
import { getGraphNeighbors, getRelationshipsForSymbol } from './query';
import { traceRelationshipPath } from './trace-path';
import { NAVIGATION_SNAPSHOT_FILE_NAME, readNavigationSnapshot, resolveNavigationSnapshotPath } from './snapshot';

function makeSymbol(
    file: string,
    name: string,
    instanceId: string,
    kind: SymbolRecord['kind'],
    line: number,
    parentQualifiedNamePath: string[] = [],
): SymbolRecord {
    const qualifiedName = parentQualifiedNamePath.length > 0
        ? `${parentQualifiedNamePath.join('.')}.${name}`
        : name;
    return {
        symbolInstanceId: instanceId,
        symbolKey: `${file}::${qualifiedName}`,
        name,
        qualifiedName,
        label: `${kind} ${qualifiedName}`,
        kind,
        language: 'typescript',
        file,
        span: {
            startLine: line,
            endLine: line + 2,
            startColumn: 1,
            endColumn: 10,
            startByte: (line - 1) * 40,
            endByte: (line - 1) * 40 + 30,
        },
        parentQualifiedNamePath,
        exported: true,
        fileHash: `hash-${file}`,
        extractorVersion: 'extractor-v1',
    };
}

function makeEdge(
    source: SymbolRecord,
    target: SymbolRecord,
    type: RelationshipRecord['type'] = 'CALLS',
    confidence: RelationshipRecord['confidence'] = 'high',
    resolutionAuthority: RelationshipRecord['resolutionAuthority'] = 'direct_binding',
    targetPath?: string,
): RelationshipRecord {
    return {
        sourceKey: source.symbolKey,
        sourceInstanceId: source.symbolInstanceId,
        targetKey: target.symbolKey,
        targetInstanceId: target.symbolInstanceId,
        type,
        file: source.file,
        span: { startLine: 3, endLine: 3, startColumn: 5, endColumn: 15, startByte: 90, endByte: 100 },
        confidence,
        ...(resolutionAuthority ? { resolutionAuthority } : {}),
        ...(targetPath ? { targetPath } : {}),
    };
}

function makeClaim(
    sourceFile: string,
    sourceInstanceId: string,
    targetInstanceId: string,
    targetSymbol: string,
    startByte: number,
): ResolutionClaim {
    const callSpan = { startLine: 3, endLine: 3, startColumn: 5, endColumn: 15, startByte, endByte: startByte + 4 };
    return {
        providerId: 'fixture-provider',
        providerVersion: 'fixture-v1',
        environmentConfigId: 'fixture-env',
        sourceFile,
        sourceInstanceId,
        callSpan,
        observation: {
            kind: 'call',
            calleeName: targetSymbol,
            calleeText: targetSymbol,
            construct: 'direct_call',
            candidates: [],
        },
        targetInstanceId,
        targetSymbol,
        decision: 'resolved',
        relationshipType: 'CALLS',
        resolutionAuthority: 'direct_binding',
        proofSteps: [
            { kind: 'call_site', subject: `${targetSymbol}()`, span: callSpan },
            { kind: 'exact_target_definition', subject: targetSymbol },
        ],
        dependencyKeys: [],
        flowHops: 0,
    };
}

type Fixture = {
    tempRoot: string;
    repoRoot: string;
    publicationId: string;
    navigationRoot: string;
    baseInput: { normalizedRootPath: string; publicationId: string; navigationRoot: string };
    input: { normalizedRootPath: string; publicationId: string; navigationRoot: string; expectedSymbolRegistryManifestHash: string };
    relationshipManifestHash: string;
    snapshotPath: string;
    files: string[];
    symbols: SymbolRecord[];
    byId: Map<string, SymbolRecord>;
    registry: SymbolRegistry;
    records: RelationshipRecord[];
    analysisByFile: Map<string, RelationshipAnalysisEvidence>;
};

async function buildPublication(t: { after(fn: () => void): void }): Promise<Fixture> {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-nav-snap-diff-'));
    t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
    const repoRoot = path.join(tempRoot, 'repo');
    fs.mkdirSync(repoRoot, { recursive: true });
    const publicationId = 'pub-snap-diff';
    const navigationRoot = path.join(tempRoot, 'state', 'generations', publicationId, 'navigation');

    const files: string[] = [];
    const symbols: SymbolRecord[] = [];
    const byId = new Map<string, SymbolRecord>();
    const add = (symbol: SymbolRecord) => {
        symbols.push(symbol);
        byId.set(symbol.symbolInstanceId, symbol);
    };
    for (let i = 0; i < 12; i++) {
        const file = `src/${String.fromCharCode(97 + i)}.ts`;
        files.push(file);
        add(makeSymbol(file, `Class${i}`, `cls-${i}`, 'class', 1));
        add(makeSymbol(file, `run${i}`, `m-${i}`, 'method', 5, [`Class${i}`]));
        add(makeSymbol(file, `helper${i}`, `h-${i}`, 'function', 9));
    }
    add(makeSymbol('src/a.ts', 'startApp', 'app-start', 'function', 13));
    add(makeSymbol('src/k.ts', 'testRun0', 'test-0', 'function', 13));
    add(makeSymbol('src/g.ts', 'sharedName', 'dup-g', 'function', 13));
    add(makeSymbol('src/h.ts', 'sharedName', 'dup-h', 'function', 13));

    const records: RelationshipRecord[] = [];
    for (let i = 0; i < 11; i++) {
        records.push(makeEdge(byId.get(`h-${i}`)!, byId.get(`h-${i + 1}`)!));
    }
    for (let i = 0; i < 4; i++) {
        records.push(makeEdge(byId.get(`m-${i}`)!, byId.get(`h-${i}`)!));
    }
    records.push(makeEdge(byId.get('app-start')!, byId.get('h-0')!));
    records.push(makeEdge(byId.get('app-start')!, byId.get('m-0')!));
    records.push(makeEdge(byId.get('cls-1')!, byId.get('cls-0')!, 'EXTENDS'));
    records.push(makeEdge(byId.get('app-start')!, byId.get('cls-2')!, 'IMPORTS', 'high', undefined, 'src/c.ts'));
    records.push(makeEdge(byId.get('cls-2')!, byId.get('h-2')!, 'EXPORTS'));
    records.push(makeEdge(byId.get('test-0')!, byId.get('m-0')!, 'TESTS'));
    records.push(makeEdge(byId.get('app-start')!, byId.get('h-5')!, 'CALLS', 'low', undefined));
    records.push(makeEdge(byId.get('app-start')!, byId.get('dup-g')!, 'CALLS', 'low', undefined));
    records.push(makeEdge(byId.get('cls-3')!, byId.get('cls-3')!, 'CALLS'));
    const unresolved: RelationshipRecord = {
        sourceKey: byId.get('app-start')!.symbolKey,
        sourceInstanceId: 'app-start',
        targetKey: 'src/b.ts::missingFn',
        type: 'CALLS',
        file: 'src/a.ts',
        span: { startLine: 14, endLine: 14, startColumn: 3, endColumn: 12, startByte: 500, endByte: 509 },
        confidence: 'low',
    };
    records.push(unresolved);

    const claimsByFile = new Map<string, ResolutionClaim[]>(files.map((file) => [file, []]));
    claimsByFile.get('src/a.ts')!.push(makeClaim('src/a.ts', 'h-0', 'h-1', 'helper1', 90));
    claimsByFile.get('src/b.ts')!.push(makeClaim('src/b.ts', 'h-1', 'h-2', 'helper2', 90));
    claimsByFile.get('src/k.ts')!.push(makeClaim('src/k.ts', 'test-0', 'm-0', 'run0', 90));
    const analysisByFile = new Map(files.map((file) => [file, {
        moduleBindings: [],
        callSites: [],
        receiverTypeBindings: [],
        resolutionClaims: claimsByFile.get(file)!,
    }]));

    const counts = new Map<string, number>();
    for (const symbol of symbols) counts.set(symbol.file, (counts.get(symbol.file) ?? 0) + 1);
    const registry = buildSymbolRegistry({
        manifest: {
            schemaVersion: SYMBOL_REGISTRY_SCHEMA_VERSION,
            normalizedRootPath: repoRoot,
            rootFingerprint: 'fp-snap-diff',
            indexPolicyHash: 'a'.repeat(64),
            languageRouterVersion: 'router-v1',
            extractorVersion: 'extractor-v1',
            relationshipVersion: 'rel-v1',
            builtAt: new Date(0).toISOString(),
            files: files.map((file) => ({
                path: file,
                hash: `hash-${file}`,
                language: 'typescript',
                symbolCount: counts.get(file)!,
                definitionStatus: 'definitions_present' as const,
            })),
        },
        symbols,
    });
    const staged = await stagePublicationNavigation({
        publicationId,
        navigationRoot,
        registry,
        records,
        analysisByFile,
    });
    const snapshotPath = resolveNavigationSnapshotPath(navigationRoot, publicationId);
    assert.ok(snapshotPath);
    return {
        tempRoot,
        repoRoot,
        publicationId,
        navigationRoot,
        baseInput: { normalizedRootPath: repoRoot, publicationId, navigationRoot },
        input: {
            normalizedRootPath: repoRoot,
            publicationId,
            navigationRoot,
            expectedSymbolRegistryManifestHash: staged.manifestHash,
        },
        relationshipManifestHash: staged.relationshipManifestHash,
        snapshotPath,
        files,
        symbols,
        byId,
        registry,
        records,
        analysisByFile,
    };
}

/**
 * Publication staging already packed the snapshot (stores are read-only and
 * never write snapshots), so this only verifies the packed file on disk.
 */
async function assertPackedSnapshot(fx: Fixture): Promise<void> {
    assert.equal(fs.existsSync(fx.snapshotPath), true, 'packed snapshot must exist on disk');
    assert.equal(path.basename(fx.snapshotPath), NAVIGATION_SNAPSHOT_FILE_NAME);
    assert.ok(await readNavigationSnapshot(fx.baseInput), 'packed snapshot must verify on disk');
}

/** Every query surface of JsonNavigationStore plus the query/trace helpers. */
async function collectAll(fx: Fixture, store: JsonNavigationStore): Promise<unknown[]> {
    const results: unknown[] = [];
    const push = async (label: string, promise: Promise<unknown>) => {
        results.push({ label, result: await promise });
    };
    await push('getManifest', store.getManifest(fx.baseInput));
    for (const file of [...fx.files, 'src/nope.ts']) {
        await push(`getSymbolsByFile:${file}`, store.getSymbolsByFile({ ...fx.baseInput, file }));
    }
    for (const symbol of fx.symbols) {
        await push(`getSymbolByInstanceId:${symbol.symbolInstanceId}`,
            store.getSymbolByInstanceId({ ...fx.baseInput, symbolInstanceId: symbol.symbolInstanceId }));
    }
    await push('getSymbolByInstanceId:missing',
        store.getSymbolByInstanceId({ ...fx.baseInput, symbolInstanceId: 'no-such-id' }));
    for (const symbol of fx.symbols) {
        await push(`getSymbolCandidatesByKey:${symbol.symbolKey}`,
            store.getSymbolCandidatesByKey({ ...fx.baseInput, symbolKey: symbol.symbolKey }));
    }
    await push('getSymbolCandidatesByKey:missing',
        store.getSymbolCandidatesByKey({ ...fx.baseInput, symbolKey: 'src/nope.ts::nope' }));
    const ownerSpans: Array<{ file: string; span: SymbolRecord['span'] }> = [
        { file: 'src/a.ts', span: bySpan(fx, 'app-start') },
        { file: 'src/a.ts', span: { startLine: 1, endLine: 1 } },
        { file: 'src/b.ts', span: bySpan(fx, 'm-1') },
        { file: 'src/k.ts', span: { startLine: 999, endLine: 1000 } },
        { file: 'src/nope.ts', span: { startLine: 1, endLine: 2 } },
    ];
    for (const [index, query] of ownerSpans.entries()) {
        await push(`findOwnerForSpan:${index}`, store.findOwnerForSpan({ ...fx.baseInput, ...query }));
    }
    const mid = 'h-5';
    const relationshipQueries = [
        { direction: 'callers' as const, targetInstanceId: mid },
        { direction: 'callees' as const, sourceInstanceId: mid },
        { direction: 'both' as const, sourceInstanceId: mid },
        { direction: 'both' as const, targetInstanceId: mid },
        { direction: 'both' as const, sourceInstanceId: 'h-4', targetInstanceId: 'h-5' },
        { direction: 'callees' as const, sourceInstanceId: 'app-start' },
        { direction: 'callers' as const, targetInstanceId: 'app-start' },
        { direction: 'callees' as const, sourceKey: fx.byId.get('app-start')!.symbolKey },
        { direction: 'callers' as const, targetKey: fx.byId.get('h-5')!.symbolKey },
        { direction: 'both' as const },
    ];
    for (const [index, query] of relationshipQueries.entries()) {
        await push(`getRelationships:${index}`, store.getRelationships({ ...fx.input, ...query }));
        await push(`getRelationshipsForSymbol:${index}`, getRelationshipsForSymbol({
            ...fx.input, navigationStore: store, ...query,
        }));
    }
    await push('getRelationships:types',
        store.getRelationships({ ...fx.input, direction: 'callees', sourceInstanceId: 'app-start', types: ['CALLS'] }));
    for (const direction of ['callers', 'callees', 'both'] as const) {
        for (const depth of [1, 2]) {
            await push(`getGraphNeighbors:${direction}:${depth}`, getGraphNeighbors({
                ...fx.input, navigationStore: store, symbolInstanceId: mid, direction, depth,
            }));
        }
    }
    await push('getGraphNeighbors:app-start:both:2', getGraphNeighbors({
        ...fx.input, navigationStore: store, symbolInstanceId: 'app-start', direction: 'both', depth: 2,
    }));
    await push('getGraphNeighbors:app-start:callees:1:calls', getGraphNeighbors({
        ...fx.input, navigationStore: store, symbolInstanceId: 'app-start', direction: 'callees', depth: 1,
        allowedTypes: ['CALLS'],
    }));
    await push('traceRelationshipPath:chain', traceRelationshipPath({
        ...fx.baseInput, navigationStore: store,
        sourceSymbolId: 'h-0', targetSymbolId: 'h-8',
        allowedTypes: ['CALLS'], maxDepth: 6, maxVisitedNodes: 500, maxTraversedEdges: 2000,
    }));
    await push('traceRelationshipPath:unreachable', traceRelationshipPath({
        ...fx.baseInput, navigationStore: store,
        sourceSymbolId: 'h-8', targetSymbolId: 'h-0',
        allowedTypes: ['CALLS'], maxDepth: 6, maxVisitedNodes: 500, maxTraversedEdges: 2000,
    }));
    await push('traceRelationshipPath:app', traceRelationshipPath({
        ...fx.baseInput, navigationStore: store,
        sourceSymbolId: 'app-start', targetSymbolId: 'h-3',
        allowedTypes: ['CALLS', 'IMPORTS', 'EXPORTS', 'TESTS'], maxDepth: 6, maxVisitedNodes: 500, maxTraversedEdges: 2000,
    }));
    await push('getAllResolutionClaims', store.getAllResolutionClaims(fx.input));
    await push('getAnalysisEvidenceForFiles:subset',
        store.getAnalysisEvidenceForFiles({ ...fx.input, files: ['src/a.ts', 'src/k.ts'] }));
    await push('getAnalysisEvidenceForFiles:all',
        store.getAnalysisEvidenceForFiles({ ...fx.input, files: fx.files }));
    await push('getResolutionEvidence:target',
        store.getResolutionEvidence({ ...fx.input, symbolInstanceId: 'h-1' }));
    await push('getResolutionEvidence:source',
        store.getResolutionEvidence({ ...fx.input, sourceInstanceId: 'h-0' }));
    return results;
}

function bySpan(fx: Fixture, instanceId: string): SymbolRecord['span'] {
    return fx.byId.get(instanceId)!.span;
}

function assertSameResults(label: string, actual: unknown[], expected: unknown[]): void {
    assert.equal(actual.length, expected.length, `${label}: result count`);
    for (let i = 0; i < actual.length; i++) {
        assert.deepEqual(actual[i], expected[i], `${label}: ${(actual[i] as { label: string }).label}`);
    }
}

test('differential snapshot: reopened packed snapshot deep-equals the raw sidecar oracle on every surface', async (t) => {
    const fx = await buildPublication(t);
    await assertPackedSnapshot(fx);

    const oracle = new JsonNavigationStore({ persistentSnapshots: false });
    const expected = await collectAll(fx, oracle);

    const packed = new JsonNavigationStore({ persistentSnapshots: true });
    const actual = await collectAll(fx, packed);
    assertSameResults('packed vs oracle', actual, expected);
    await packed.drainPendingSnapshotWrites();
});

test('differential snapshot: delta-staged publication packs via the post-GC path and deep-equals the sidecar oracle', async (t) => {
    const fx = await buildPublication(t);
    const deltaPublicationId = 'pub-snap-diff-delta';
    const deltaNavigationRoot = path.join(fx.tempRoot, 'state', 'generations', deltaPublicationId, 'navigation');
    const stagedDelta = await stagePublicationNavigation({
        publicationId: deltaPublicationId,
        navigationRoot: deltaNavigationRoot,
        registry: fx.registry,
        records: fx.records,
        analysisByFile: fx.analysisByFile,
        deltaReuse: {
            basePublicationId: fx.publicationId,
            baseNavigationRoot: fx.navigationRoot,
            symbolFilesToRewrite: [],
            relationshipFilesToRewrite: [],
        },
    });
    const deltaSnapshotPath = resolveNavigationSnapshotPath(deltaNavigationRoot, deltaPublicationId);
    assert.ok(deltaSnapshotPath);
    assert.equal(fs.existsSync(deltaSnapshotPath), false, 'delta staging must not pack; the caller packs after GC');
    // The workflow's deferred post-GC pack path (now a tracked promise there).
    await writePublicationNavigationSnapshot({
        publicationId: deltaPublicationId,
        navigationRoot: deltaNavigationRoot,
        normalizedRootPath: fx.repoRoot,
        symbolRegistryManifestHash: stagedDelta.manifestHash,
        symbolManifest: stagedDelta.manifest,
        registry: fx.registry,
        records: fx.records,
        analysisByFile: fx.analysisByFile,
        relationshipManifestHash: stagedDelta.relationshipManifestHash,
        relationshipManifest: stagedDelta.relationshipManifest,
    });
    assert.equal(fs.existsSync(deltaSnapshotPath), true, 'packed delta snapshot must exist on disk');
    const deltaFx: Fixture = {
        ...fx,
        publicationId: deltaPublicationId,
        navigationRoot: deltaNavigationRoot,
        baseInput: { normalizedRootPath: fx.repoRoot, publicationId: deltaPublicationId, navigationRoot: deltaNavigationRoot },
        input: {
            normalizedRootPath: fx.repoRoot,
            publicationId: deltaPublicationId,
            navigationRoot: deltaNavigationRoot,
            expectedSymbolRegistryManifestHash: stagedDelta.manifestHash,
        },
        relationshipManifestHash: stagedDelta.relationshipManifestHash,
        snapshotPath: deltaSnapshotPath,
    };
    const oracle = new JsonNavigationStore({ persistentSnapshots: false });
    const expected = await collectAll(deltaFx, oracle);
    const packed = new JsonNavigationStore({ persistentSnapshots: true });
    assertSameResults('delta packed vs oracle', await collectAll(deltaFx, packed), expected);
    await packed.drainPendingSnapshotWrites();
});

test('chaos: flipped snapshot payload byte and truncated snapshot fall back to identical raw results', async (t) => {
    const fx = await buildPublication(t);
    await assertPackedSnapshot(fx);
    const oracle = new JsonNavigationStore({ persistentSnapshots: false });
    const expected = await collectAll(fx, oracle);
    const validBytes = fs.readFileSync(fx.snapshotPath);

    // Flip one payload byte (last byte): checksum must reject the snapshot.
    const flipped = Buffer.from(validBytes);
    flipped[flipped.length - 1] = flipped[flipped.length - 1]! ^ 0xff;
    fs.writeFileSync(fx.snapshotPath, flipped);
    assert.equal(await readNavigationSnapshot(fx.baseInput), null, 'flipped snapshot must be rejected');
    const flippedStore = new JsonNavigationStore({ persistentSnapshots: true });
    assertSameResults('flipped snapshot fallback', await collectAll(fx, flippedStore), expected);
    await flippedStore.drainPendingSnapshotWrites();

    // Truncate the (possibly self-healed) snapshot: same clean fallback.
    const current = fs.readFileSync(fx.snapshotPath);
    fs.writeFileSync(fx.snapshotPath, current.subarray(0, Math.floor(current.length / 2)));
    assert.equal(await readNavigationSnapshot(fx.baseInput), null, 'truncated snapshot must be rejected');
    const truncatedStore = new JsonNavigationStore({ persistentSnapshots: true });
    assertSameResults('truncated snapshot fallback', await collectAll(fx, truncatedStore), expected);
    await truncatedStore.drainPendingSnapshotWrites();
});

test('chaos: corrupting a relationship shard after the snapshot exists fails closed, never stale-packed', async (t) => {
    const fx = await buildPublication(t);
    await assertPackedSnapshot(fx);
    const relByFile = path.join(fx.navigationRoot, 'relationships', 'by-file');
    const shardName = fs.readdirSync(relByFile).sort()[0]!;
    const shardPath = path.join(relByFile, shardName);
    const original = fs.readFileSync(shardPath);
    const corrupted = Buffer.from(original);
    corrupted[0] = corrupted[0]! ^ 0x01;
    fs.writeFileSync(shardPath, corrupted);
    fs.utimesSync(shardPath, new Date(), new Date());

    assert.equal(await readNavigationSnapshot(fx.baseInput), null,
        'witness mismatch must reject the packed snapshot');
    const packed = new JsonNavigationStore({ persistentSnapshots: true });
    const verification = await packed.verifyRelationships({
        ...fx.input,
        expectedRelationshipManifestHash: fx.relationshipManifestHash,
    });
    assert.equal(verification.status, 'incompatible',
        'compatibility gate must fail closed on a corrupted shard');
    const relationships = await packed.getRelationships(fx.input);
    assert.equal(relationships.status, 'incompatible',
        'packed store must never serve stale snapshot edges as valid');
    const neighbors = await getGraphNeighbors({
        ...fx.input, navigationStore: packed, symbolInstanceId: 'h-5', direction: 'both', depth: 1,
    });
    assert.equal(neighbors.status, 'incompatible');
    // The symbol shards are intact, so the registry surface still answers.
    assert.equal((await packed.getManifest(fx.baseInput)).status, 'ok');
    await packed.drainPendingSnapshotWrites();
});
