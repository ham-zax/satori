import { indexForks } from './query-index';
import { contribution } from '../symbols/navigation-pack-fixture';
import { SnapshotSpool, sectionChunks } from './snapshot-spool';
import { buildSnapshot, encodeShard, packSnapshot, stripUndefinedValuedKeys } from './snapshot-writer';
import { rankSymbolMetadataBm25 } from './metadata';
import { openSnapshotIndex, type PackedSnapshot, lookupStructuralEdges, prepareWorkerSymbolIndex, registryLookupView, selectSnapshotEdges, snapshotEdges, snapshotSymbols } from './snapshot-index';
import { getGraphNeighbors, getRelationshipsForSymbol } from './query';
import { traceRelationshipPath } from './trace-path';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { decodeSnapshot, encodeSnapshot, encodeSnapshotSections } from './snapshot-codec';
import { NavigationPack, NAVIGATION_PACK, QUERY_INDEX } from '../symbols/navigation-pack';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SYMBOL_REGISTRY_SCHEMA_VERSION } from '../symbols/contracts';
import type { RelationshipRecord, RelationshipType, SymbolRecord, SymbolRegistryManifest } from '../symbols/contracts';
import { buildSymbolRegistry, indexSortedSymbols } from '../symbols/registry';
import { writeRelationshipSidecar, writeSymbolRegistrySidecar } from '../symbols/sidecar-writes';
import {
    NAVIGATION_SNAPSHOT_FILE_NAME,
    captureNavigationDirectoryWitness,
    readNavigationSnapshot,
    resolveNavigationSnapshotPath,
    writeNavigationReceipt,
    writeNavigationSnapshot,
} from './snapshot';
import {
    discardPublicationNavigation,
    recordSnapshotPersistenceFailure,
    stagePublicationNavigation,
    writePublicationNavigationSnapshot,
} from '../symbols/sidecar-lifecycle';
import { JsonNavigationStore } from './store';
import {
    clearBackgroundDiagnostics,
    getActiveBackgroundTimers,
    getBackgroundDiagnostics,
    setBackgroundErrorSink,
} from '../runtime/background-diagnostics';
import { SATORI_STRICT_BACKGROUND_ENV } from '../runtime-contract';

function makeSymbol(file: string, name: string, instanceId: string, fileHash: string): SymbolRecord {
    return {
        symbolInstanceId: instanceId,
        symbolKey: `${file}::${name}`,
        name,
        qualifiedName: name,
        label: `function ${name}`,
        kind: 'function',
        language: 'typescript',
        file,
        span: { startLine: 1, endLine: 3, startColumn: 1, endColumn: 2, startByte: 0, endByte: 40 },
        parentQualifiedNamePath: [],
        exported: true,
        fileHash,
        extractorVersion: 'extractor-v1',
    };
}

function makeEdge(
    file: string,
    sourceInstanceId: string,
    sourceKey: string,
    targetInstanceId: string,
    targetKey: string,
): RelationshipRecord {
    return {
        sourceKey,
        sourceInstanceId,
        targetKey,
        targetInstanceId,
        type: 'CALLS',
        file,
        span: { startLine: 2, endLine: 2, startColumn: 5, endColumn: 15, startByte: 15, endByte: 25 },
        confidence: 'high',
        resolutionAuthority: 'direct_binding',
    };
}

async function createPublicationFixture(rootDir: string, publicationId: string, label = 'alpha') {
    const symA = makeSymbol('src/a.ts', `${label}A`, `inst-${label}-a`, `ha-${label}`);
    const symB = makeSymbol('src/b.ts', `${label}B`, `inst-${label}-b`, `hb-${label}`);
    return writePublicationFixture(rootDir, publicationId, label, [symA, symB], [
        makeEdge(symA.file, symA.symbolInstanceId, symA.symbolKey, symB.symbolInstanceId, symB.symbolKey),
    ]);
}

async function writePublicationFixture(
    rootDir: string,
    publicationId: string,
    label: string,
    symbols: SymbolRecord[],
    records: RelationshipRecord[],
    analysisByFile?: Parameters<typeof writeRelationshipSidecar>[0]['analysisByFile'],
) {
    const repoRoot = path.join(rootDir, 'repo');
    fs.mkdirSync(repoRoot, { recursive: true });
    const generationDir = path.join(rootDir, 'state', 'generations', publicationId);
    const navigationRoot = path.join(generationDir, 'navigation');
    const files = new Map<string, SymbolRegistryManifest['files'][number]>();
    for (const { file, fileHash, language } of symbols) {
        const entry = files.get(file);
        if (entry) entry.symbolCount += 1;
        else files.set(file, { path: file, hash: fileHash, language, symbolCount: 1, definitionStatus: 'definitions_present' });
    }
    const registry = buildSymbolRegistry({
        manifest: {
            schemaVersion: SYMBOL_REGISTRY_SCHEMA_VERSION,
            normalizedRootPath: repoRoot,
            rootFingerprint: `fp-${label}`,
            indexPolicyHash: 'a'.repeat(64),
            languageRouterVersion: 'router-v1',
            extractorVersion: 'extractor-v1',
            relationshipVersion: 'rel-v1',
            builtAt: new Date(0).toISOString(),
            files: [...files.values()],
        },
        symbols,
    });
    const symbolResult = await writeSymbolRegistrySidecar({ navigationRoot, registry });
    const relationshipResult = await writeRelationshipSidecar({
        normalizedRootPath: repoRoot,
        navigationRoot,
        symbolRegistryManifestHash: symbolResult.manifestHash,
        relationshipVersion: 'rel-v1',
        builtAt: new Date(0).toISOString(),
        files: registry.manifest.files,
        records, analysisByFile,
    });
    // Publications pack their snapshot when they are created (see
    // stagePublicationNavigation); the fixture mirrors that so read tests
    // reopen a packed snapshot instead of relying on a read-side build.
    const packSnapshotNow = () => writePublicationNavigationSnapshot({
        publicationId,
        navigationRoot,
        normalizedRootPath: repoRoot,
        symbolRegistryManifestHash: symbolResult.manifestHash,
        symbolManifest: symbolResult.manifest,
        registry,
        records,
        analysisByFile: analysisByFile ?? {},
        relationshipManifestHash: relationshipResult.manifestHash,
        relationshipManifest: relationshipResult.manifest,
    });
    await packSnapshotNow();
    return {
        repackSnapshot: packSnapshotNow,
        repoRoot,
        generationDir,
        navigationRoot,
        publicationId,
        symbolManifestHash: symbolResult.manifestHash,
        relationshipManifestHash: relationshipResult.manifestHash,
        snapshotPath: resolveNavigationSnapshotPath(navigationRoot, publicationId)!,
        baseInput: {
            normalizedRootPath: repoRoot,
            publicationId,
            navigationRoot,
        },
    };
}

test('persistent navigation snapshot matches slow sidecar path identically and avoids shard reads on wake', async (t) => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-nav-snap-equiv-'));
    t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
    const fx = await createPublicationFixture(tempRoot, 'pub-001');

    const slowStore = new JsonNavigationStore({ persistentSnapshots: false });

    // The snapshot is packed when the publication is created, before any
    // reader opens it; reads never start a background write.
    assert.equal(fs.existsSync(fx.snapshotPath), true);
    const writerStore = new JsonNavigationStore({ persistentSnapshots: true });
    assert.equal((await writerStore.getManifest(fx.baseInput)).status, 'ok');
    await writerStore.drainPendingSnapshotWrites();
    assert.equal(writerStore.getPendingSnapshotWriteCount(), 0);
    assert.equal(path.basename(fx.snapshotPath), NAVIGATION_SNAPSHOT_FILE_NAME);
    assert.equal(fs.readdirSync(fx.generationDir).filter((name) => name.endsWith('.tmp')).length, 0);

    // Cold wake on a fresh store reads the snapshot without reading any sidecar shard files.
    const wakeStore = new JsonNavigationStore({ persistentSnapshots: true });
    const packReads = t.mock.method(NavigationPack.prototype, 'read');
    const origReadFile = fs.promises.readFile;
    const sidecarReads: string[] = [];
    t.mock.method(fs.promises, 'readFile', (...args: Parameters<typeof fs.promises.readFile>) => {
        const target = String(args[0]);
        if (target.startsWith(fx.navigationRoot)) sidecarReads.push(target);
        return origReadFile(...args);
    });

    const wakeReg = await wakeStore.getManifest(fx.baseInput);
    let validationRuns = 0;
    const wakeVer = await wakeStore.verifyRelationships({
        ...fx.baseInput,
        expectedSymbolRegistryManifestHash: fx.symbolManifestHash,
        expectedRelationshipManifestHash: fx.relationshipManifestHash,
    }, () => { validationRuns += 1; });
    const wakeAdj = await wakeStore.getRelationshipAdjacency({
        ...fx.baseInput,
        expectedSymbolRegistryManifestHash: fx.symbolManifestHash,
    });
    t.mock.restoreAll();

    assert.deepEqual(packReads.mock.calls.map(call => call.arguments[0]), [QUERY_INDEX]);
    assert.equal(sidecarReads.length, 0, 'verified snapshot hit must not read sidecar JSON files');
    assert.equal(validationRuns, 1);
    assert.equal(wakeStore.getPendingSnapshotWriteCount(), 0, 'snapshot hit must not rewrite snapshot');

    // Differential equivalence against authoritative slow path.
    const slowReg = await slowStore.getManifest(fx.baseInput);
    const slowVer = await slowStore.verifyRelationships({
        ...fx.baseInput,
        expectedSymbolRegistryManifestHash: fx.symbolManifestHash,
        expectedRelationshipManifestHash: fx.relationshipManifestHash,
    });
    const slowAdj = await slowStore.getRelationshipAdjacency({
        ...fx.baseInput,
        expectedSymbolRegistryManifestHash: fx.symbolManifestHash,
    });
    assert.deepEqual(wakeReg, slowReg);
    assert.deepEqual(wakeVer, slowVer);
    assert.deepEqual(wakeAdj, slowAdj);
    await wakeStore.drainPendingSnapshotWrites();
});

test('snapshot invalidates on shard tamper, mtime restoration, extra files, deletions, and manifest hash mismatch', async (t) => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-nav-snap-tamper-'));
    t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
    const fx = await createPublicationFixture(tempRoot, 'pub-tamper');

    const writer = new JsonNavigationStore({ persistentSnapshots: true });
    await writer.getManifest(fx.baseInput);
    await writer.verifyRelationships({
        ...fx.baseInput,
        expectedSymbolRegistryManifestHash: fx.symbolManifestHash,
        expectedRelationshipManifestHash: fx.relationshipManifestHash,
    });
    await writer.getRelationshipAdjacency({
        ...fx.baseInput,
        expectedSymbolRegistryManifestHash: fx.symbolManifestHash,
    });
    await writer.drainPendingSnapshotWrites();
    assert.ok(await readNavigationSnapshot(fx.baseInput));

    // 1. Wrong expectedRelationshipManifestHash never uses snapshot; falls back to detect corruption.
    const wrongHashStore = new JsonNavigationStore({ persistentSnapshots: true });
    const wrongHash = await wrongHashStore.verifyRelationships({
        ...fx.baseInput,
        expectedSymbolRegistryManifestHash: fx.symbolManifestHash,
        expectedRelationshipManifestHash: '0'.repeat(64),
    });
    assert.equal(wrongHash.status, 'incompatible');
    assert.equal(wrongHash.sourceStatus, 'corrupt');

    // 2. Same-size byte flip in relationship shard with restored mtime still changes ctimeNs -> rejected.
    const shardPath = path.join(fx.navigationRoot, NAVIGATION_PACK);
    const target = await contribution(fx.navigationRoot);
    const originalBytes = target.bytes;
    const originalStat = fs.statSync(shardPath);
    const flipped = Buffer.from(originalBytes);
    flipped[0] = flipped[0]! ^ 0x01;
    target.overwrite(flipped);
    fs.utimesSync(shardPath, originalStat.atime, originalStat.mtime);

    assert.equal(await readNavigationSnapshot(fx.baseInput), null, 'ctimeNs change must invalidate snapshot even with restored mtime');
    const tamperStore = new JsonNavigationStore({ persistentSnapshots: true });
    const tamperVer = await tamperStore.verifyRelationships({
        ...fx.baseInput,
        expectedSymbolRegistryManifestHash: fx.symbolManifestHash,
        expectedRelationshipManifestHash: fx.relationshipManifestHash,
    });
    assert.equal(tamperVer.status, 'incompatible');
    assert.equal(tamperVer.sourceStatus, 'corrupt');

    // Restore original shard bytes. Restoring changes ctime again, so the
    // packed witness no longer matches: only a fresh publication-time pack
    // (never a read) can rebind the snapshot for the remaining checks.
    target.overwrite(originalBytes);
    assert.equal(await fx.repackSnapshot(), true);
    assert.ok(await readNavigationSnapshot(fx.baseInput));

    // 3. Extra file inside navigation/ invalidates witness.
    const extraPath = path.join(fx.navigationRoot, 'unexpected.json');
    fs.writeFileSync(extraPath, '{}');
    assert.equal(await readNavigationSnapshot(fx.baseInput), null);
    fs.unlinkSync(extraPath);
    assert.ok(await readNavigationSnapshot(fx.baseInput));

    // 4. Corrupting snapshot bytes falls back cleanly on reads; a fresh
    // publication-time pack replaces the corrupt bytes.
    const validSnapshotBytes = fs.readFileSync(fx.snapshotPath);
    const brokenSnapshot = Buffer.from(validSnapshotBytes);
    brokenSnapshot[brokenSnapshot.length - 1] = brokenSnapshot[brokenSnapshot.length - 1]! ^ 0xff;
    fs.writeFileSync(fx.snapshotPath, brokenSnapshot);
    assert.equal(await readNavigationSnapshot(fx.baseInput), null);

    // Reads fall back to the sidecars and never rewrite the snapshot.
    const healStore = new JsonNavigationStore({ persistentSnapshots: true });
    assert.equal((await healStore.getManifest(fx.baseInput)).status, 'ok');
    assert.equal(await readNavigationSnapshot(fx.baseInput), null, 'corrupt snapshot must not verify after a read');
    assert.equal(await fx.repackSnapshot(), true);
    assert.ok(await readNavigationSnapshot(fx.baseInput), 'repacked snapshot must verify');

    // 5. Index version mismatch in header rejects snapshot cleanly.
    const healedBytes = fs.readFileSync(fx.snapshotPath);
    const headerLen = healedBytes.readUInt32LE(8);
    const header = JSON.parse(healedBytes.subarray(12, 12 + headerLen).toString('utf8')) as Record<string, unknown>;
    header.version = -1;
    const nextHeader = Buffer.from(JSON.stringify(header), 'utf8');
    const nextPrefix = Buffer.alloc(12);
    healedBytes.copy(nextPrefix, 0, 0, 8);
    nextPrefix.writeUInt32LE(nextHeader.byteLength, 8);
    fs.writeFileSync(fx.snapshotPath, Buffer.concat([nextPrefix, nextHeader, healedBytes.subarray(12 + headerLen)]));
    assert.equal(await readNavigationSnapshot(fx.baseInput), null);

    // 6. Symlink snapshot target is rejected on read and write.
    const decoy = path.join(tempRoot, 'decoy.bin');
    fs.writeFileSync(decoy, healedBytes);
    fs.unlinkSync(fx.snapshotPath);
    fs.symlinkSync(decoy, fx.snapshotPath);
    assert.equal(await readNavigationSnapshot(fx.baseInput), null);
    const witness = await captureNavigationDirectoryWitness(fx.navigationRoot);
    assert.ok(witness);
    const slow = new JsonNavigationStore();
    const reg = await slow.getManifest(fx.baseInput);
    const ver = await slow.verifyRelationships({
        ...fx.baseInput,
        expectedSymbolRegistryManifestHash: fx.symbolManifestHash,
        expectedRelationshipManifestHash: fx.relationshipManifestHash,
    });
    const adj = await slow.getRelationshipAdjacency({
        ...fx.baseInput,
        expectedSymbolRegistryManifestHash: fx.symbolManifestHash,
    });
    assert.equal(reg.status, 'ok');
    assert.equal(ver.status, 'ok');
    assert.equal(adj.status, 'ok');
    assert.equal(await writeNavigationSnapshot({
        ...fx.baseInput,
        initialWitness: witness,
        registry: reg,
        verification: ver,
        adjacency: adj,
    }), false);
});

test('snapshot refuses to persist when navigation changes mid-read and isolates across republished generations', async (t) => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-nav-snap-gen-'));
    t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
    const pub1 = await createPublicationFixture(tempRoot, 'pub-gen-1', 'first');
    const pub2 = await createPublicationFixture(tempRoot, 'pub-gen-2', 'second');

    // Bracketed write refuses to write if navigation mutates after initialWitness.
    const initialWitness = await captureNavigationDirectoryWitness(pub1.navigationRoot);
    assert.ok(initialWitness);
    const slow = new JsonNavigationStore();
    const reg = await slow.getManifest(pub1.baseInput);
    const ver = await slow.verifyRelationships({
        ...pub1.baseInput,
        expectedSymbolRegistryManifestHash: pub1.symbolManifestHash,
        expectedRelationshipManifestHash: pub1.relationshipManifestHash,
    });
    const adj = await slow.getRelationshipAdjacency({
        ...pub1.baseInput,
        expectedSymbolRegistryManifestHash: pub1.symbolManifestHash,
    });
    assert.equal(reg.status, 'ok');
    assert.equal(ver.status, 'ok');
    assert.equal(adj.status, 'ok');

    fs.unlinkSync(pub1.snapshotPath);
    const stray = path.join(pub1.navigationRoot, 'mid-read-change.txt');
    fs.writeFileSync(stray, 'drift');
    const wrote = await writeNavigationSnapshot({
        ...pub1.baseInput,
        initialWitness,
        registry: reg,
        verification: ver,
        adjacency: adj,
    });
    assert.equal(wrote, false);
    assert.equal(fs.existsSync(pub1.snapshotPath), false);
    fs.unlinkSync(stray);
    // Repack at publication time so the generation checks below reopen it.
    assert.equal(await pub1.repackSnapshot(), true);

    // Separate generations get independent snapshots and never cross-serve.
    const store1 = new JsonNavigationStore({ persistentSnapshots: true });
    for (const pub of [pub1, pub2]) {
        assert.equal((await store1.getManifest(pub.baseInput)).status, 'ok');
        assert.equal((await store1.verifyRelationships({
            ...pub.baseInput,
            expectedSymbolRegistryManifestHash: pub.symbolManifestHash,
            expectedRelationshipManifestHash: pub.relationshipManifestHash,
        })).status, 'ok');
        assert.equal((await store1.getRelationshipAdjacency({
            ...pub.baseInput,
            expectedSymbolRegistryManifestHash: pub.symbolManifestHash,
        })).status, 'ok');
    }
    await store1.drainPendingSnapshotWrites();
    assert.equal(fs.existsSync(pub1.snapshotPath), true);
    assert.equal(fs.existsSync(pub2.snapshotPath), true);

    const store2 = new JsonNavigationStore({ persistentSnapshots: true });
    const reg2 = await store2.getManifest(pub2.baseInput);
    assert.equal(reg2.status, 'ok');
    if (reg2.status === 'ok') {
        assert.equal(reg2.manifestHash, pub2.symbolManifestHash);
        assert.notEqual(reg2.manifestHash, pub1.symbolManifestHash);
        assert.equal(reg2.registry.symbolsByInstanceId.has('inst-second-a'), true);
        assert.equal(reg2.registry.symbolsByInstanceId.has('inst-first-a'), false);
    }
    await store2.drainPendingSnapshotWrites();
});

test('default adjacency residency holds 3 roots without thrashing and snapshot handoff drops consumed or resident parts', async (t) => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-nav-snap-3root-'));
    t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
    const pubs = [
        await createPublicationFixture(path.join(tempRoot, 'r1'), 'pub-r1', 'r1'),
        await createPublicationFixture(path.join(tempRoot, 'r2'), 'pub-r2', 'r2'),
        await createPublicationFixture(path.join(tempRoot, 'r3'), 'pub-r3', 'r3'),
    ];

    // Exercise the normal residency cap independently of host memory pressure.
    const availableMemoryBytes = () => 4 * 1024 ** 3;
    const writer = new JsonNavigationStore({ persistentSnapshots: true, availableMemoryBytes });
    for (const pub of pubs) {
        assert.equal((await writer.getManifest(pub.baseInput)).status, 'ok');
        assert.equal((await writer.verifyRelationships({
            ...pub.baseInput,
            expectedSymbolRegistryManifestHash: pub.symbolManifestHash,
            expectedRelationshipManifestHash: pub.relationshipManifestHash,
        })).status, 'ok');
        assert.equal((await writer.getRelationshipAdjacency({
            ...pub.baseInput,
            expectedSymbolRegistryManifestHash: pub.symbolManifestHash,
        })).status, 'ok');
    }
    await writer.drainPendingSnapshotWrites();

    // Default 3-root store keeps all 3 compact adjacencies resident and drains handoff completely.
    const defaultStore = new JsonNavigationStore({ persistentSnapshots: true, availableMemoryBytes });
    for (const pub of pubs) {
        assert.equal((await defaultStore.getManifest(pub.baseInput)).status, 'ok');
        assert.equal((await defaultStore.verifyRelationships({
            ...pub.baseInput,
            expectedSymbolRegistryManifestHash: pub.symbolManifestHash,
            expectedRelationshipManifestHash: pub.relationshipManifestHash,
        })).status, 'ok');
        assert.equal((await defaultStore.getRelationshipAdjacency({
            ...pub.baseInput,
            expectedSymbolRegistryManifestHash: pub.symbolManifestHash,
        })).status, 'ok');
    }
    for (const pub of pubs) {
        assert.equal(
            defaultStore.hasResidentRelationshipAdjacency({
                ...pub.baseInput,
                expectedSymbolRegistryManifestHash: pub.symbolManifestHash,
            }),
            true,
        );
    }
    assert.equal((defaultStore as unknown as { loadedSnapshots: Map<string, unknown> }).loadedSnapshots.size, 0);

    // Even when adjacency is evicted while registry/verification stay resident, reloading
    // adjacency via snapshot never retains a duplicate registry in loadedSnapshots.
    const tightAdjStore = new JsonNavigationStore({
        persistentSnapshots: true,
        availableMemoryBytes,
        maxRegistryRoots: 4,
        maxRelationshipAdjacencyRoots: 1,
    });
    for (const pub of pubs.slice(0, 2)) {
        assert.equal((await tightAdjStore.getManifest(pub.baseInput)).status, 'ok');
        assert.equal((await tightAdjStore.verifyRelationships({
            ...pub.baseInput,
            expectedSymbolRegistryManifestHash: pub.symbolManifestHash,
            expectedRelationshipManifestHash: pub.relationshipManifestHash,
        })).status, 'ok');
        assert.equal((await tightAdjStore.getRelationshipAdjacency({
            ...pub.baseInput,
            expectedSymbolRegistryManifestHash: pub.symbolManifestHash,
        })).status, 'ok');
    }
    assert.equal(
        tightAdjStore.hasResidentRelationshipAdjacency({
            ...pubs[0]!.baseInput,
            expectedSymbolRegistryManifestHash: pubs[0]!.symbolManifestHash,
        }),
        false,
    );
    assert.equal((await tightAdjStore.getRelationshipAdjacency({
        ...pubs[0]!.baseInput,
        expectedSymbolRegistryManifestHash: pubs[0]!.symbolManifestHash,
    })).status, 'ok');
    assert.equal(
        (tightAdjStore as unknown as { loadedSnapshots: Map<string, unknown> }).loadedSnapshots.size,
        0,
        'reloading evicted adjacency must not pin duplicate registry/verification in loadedSnapshots',
    );

    // Concurrent cold reads share one snapshot decode without dropping any in-flight consumer's field.
    const concurrentStore = new JsonNavigationStore({ persistentSnapshots: true });
    const origReadFile = fs.promises.readFile;
    const concurrentSidecarReads: string[] = [];
    t.mock.method(fs.promises, 'readFile', (...args: Parameters<typeof fs.promises.readFile>) => {
        const target = String(args[0]);
        if (target.startsWith(pubs[0]!.navigationRoot)) concurrentSidecarReads.push(target);
        return origReadFile(...args);
    });
    const [cReg, cVer, cAdj] = await Promise.all([
        concurrentStore.getManifest(pubs[0]!.baseInput),
        concurrentStore.verifyRelationships({
            ...pubs[0]!.baseInput,
            expectedSymbolRegistryManifestHash: pubs[0]!.symbolManifestHash,
            expectedRelationshipManifestHash: pubs[0]!.relationshipManifestHash,
        }),
        concurrentStore.getRelationshipAdjacency({
            ...pubs[0]!.baseInput,
            expectedSymbolRegistryManifestHash: pubs[0]!.symbolManifestHash,
        }),
    ]);
    t.mock.restoreAll();
    assert.equal(cReg.status, 'ok');
    assert.equal(cVer.status, 'ok');
    assert.equal(cAdj.status, 'ok');
    assert.equal(concurrentSidecarReads.length, 0, 'concurrent cold wake must serve all 3 parts from one snapshot');
    assert.equal((concurrentStore as unknown as { loadedSnapshots: Map<string, unknown> }).loadedSnapshots.size, 0);

    // Non-blocking prefetch shares one decode with subsequent cold reads and drains cleanly.
    const prefetchStore = new JsonNavigationStore({ persistentSnapshots: true });
    const prefetchSidecarReads: string[] = [];
    t.mock.method(fs.promises, 'readFile', (...args: Parameters<typeof fs.promises.readFile>) => {
        const target = String(args[0]);
        if (target.startsWith(pubs[0]!.navigationRoot)) prefetchSidecarReads.push(target);
        return origReadFile(...args);
    });
    prefetchStore.prefetchSnapshot(pubs[0]!.baseInput);
    const pReg = await prefetchStore.getManifest(pubs[0]!.baseInput);
    const pVer = await prefetchStore.verifyRelationships({
        ...pubs[0]!.baseInput,
        expectedSymbolRegistryManifestHash: pubs[0]!.symbolManifestHash,
        expectedRelationshipManifestHash: pubs[0]!.relationshipManifestHash,
    });
    const pAdj = await prefetchStore.getRelationshipAdjacency({
        ...pubs[0]!.baseInput,
        expectedSymbolRegistryManifestHash: pubs[0]!.symbolManifestHash,
    });
    t.mock.restoreAll();
    assert.equal(pReg.status, 'ok');
    assert.equal(pVer.status, 'ok');
    assert.equal(pAdj.status, 'ok');
    assert.equal(prefetchSidecarReads.length, 0, 'prefetched snapshot must avoid sidecar reads');
    assert.equal((prefetchStore as unknown as { loadedSnapshots: Map<string, unknown> }).loadedSnapshots.size, 0);

    await defaultStore.drainPendingSnapshotWrites();
    await tightAdjStore.drainPendingSnapshotWrites();
    await concurrentStore.drainPendingSnapshotWrites();
    await prefetchStore.drainPendingSnapshotWrites();
});

test('prefetch bounds speculative reads across publications and drains completed handoffs', async (t) => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-nav-prefetch-bound-'));
    t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
    const writer = new JsonNavigationStore({ persistentSnapshots: true });
    const publications = [];
    for (let index = 0; index < 5; index++) {
        const pub = await createPublicationFixture(path.join(tempRoot, String(index)), 'pub-' + index);
        await writer.getManifest(pub.baseInput);
        await writer.verifyRelationships({
            ...pub.baseInput,
            expectedSymbolRegistryManifestHash: pub.symbolManifestHash,
            expectedRelationshipManifestHash: pub.relationshipManifestHash,
        });
        await writer.getRelationshipAdjacency({
            ...pub.baseInput,
            expectedSymbolRegistryManifestHash: pub.symbolManifestHash,
        });
        publications.push(pub);
    }
    await writer.drainPendingSnapshotWrites();

    let releaseReadGate!: () => void;
    const readGate = new Promise<void>(resolve => { releaseReadGate = resolve; });
    const open = fs.promises.open;
    let snapshotReads = 0;
    t.mock.method(fs.promises, 'open', async (...args: Parameters<typeof open>) => {
        if (path.basename(String(args[0])) === NAVIGATION_SNAPSHOT_FILE_NAME) {
            snapshotReads++;
            await readGate;
        }
        return open(...args);
    });
    const store = new JsonNavigationStore({ persistentSnapshots: true });
    for (const pub of publications) store.prefetchSnapshot(pub.baseInput);
    const draining = store.drainPendingSnapshotWrites();
    releaseReadGate();
    await draining;
    const { loadedSnapshots } = store as unknown as { loadedSnapshots: Map<string, unknown> };
    assert.deepEqual({ snapshotReads, retained: loadedSnapshots.size }, { snapshotReads: 4, retained: 0 });
    assert.equal((await store.getManifest(publications[4]!.baseInput)).status, 'ok');
    await store.drainPendingSnapshotWrites();
});

test('reopened snapshot selects relationship endpoints without loading the full graph', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-nav-select-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const fx = await createPublicationFixture(root, 'pub-select');
    const input = { ...fx.baseInput, expectedSymbolRegistryManifestHash: fx.symbolManifestHash };
    const writer = new JsonNavigationStore({ persistentSnapshots: true });
    await writer.getManifest(input);
    await writer.verifyRelationships({ ...input, expectedRelationshipManifestHash: fx.relationshipManifestHash });
    await writer.getRelationshipAdjacency(input);
    await writer.drainPendingSnapshotWrites();
    const reader = new JsonNavigationStore({ persistentSnapshots: true });
    await reader.getManifest(input);
    for (const direction of ['both', 'callers', 'callees'] as const) {
        for (const types of [undefined, ['TESTS' as const]]) {
            const query = { ...input, direction, types, sourceInstanceId: 'inst-alpha-a', targetInstanceId: 'inst-alpha-b' };
            assert.deepEqual(await getRelationshipsForSymbol({ ...query, navigationStore: reader }),
                await getRelationshipsForSymbol({ ...query, navigationStore: writer }));
        }
    }
    for (const direction of ['both', 'callers', 'callees'] as const) {
        const query = { ...input, direction, symbolInstanceId: 'inst-alpha-a', depth: 3 };
        assert.deepEqual(await getGraphNeighbors({ ...query, navigationStore: reader }),
            await getGraphNeighbors({ ...query, navigationStore: writer }));
    }
    assert.equal(reader.hasResidentRelationships(input), false);
});

test('reopened snapshot serves both-direction point traversal without deserializing unrelated edges', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-nav-both-support-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const caller = makeSymbol('src/caller.ts', 'invoke', 'caller', 'caller-hash');
    const target = makeSymbol('src/target.ts', 'run', 'target', 'target-hash');
    const callee = makeSymbol('src/callee.ts', 'work', 'callee', 'callee-hash');
    const unrelated = makeSymbol('src/unrelated.ts', 'other', 'unrelated', 'unrelated-hash');
    const unrelatedTarget = makeSymbol('src/unrelated.ts', 'otherTarget', 'unrelated-target', 'unrelated-hash');
    const edge = (source: SymbolRecord, dst: SymbolRecord) =>
        makeEdge(source.file, source.symbolInstanceId, source.symbolKey, dst.symbolInstanceId, dst.symbolKey);
    const fx = await writePublicationFixture(root, 'pub-both-support', 'both-support',
        [caller, target, callee, unrelated, unrelatedTarget], [
            edge(caller, target),
            edge(target, callee),
            edge(unrelated, unrelatedTarget),
            edge(unrelated, unrelated),
        ]);
    const input = { ...fx.baseInput, expectedSymbolRegistryManifestHash: fx.symbolManifestHash };
    const writer = new JsonNavigationStore({ persistentSnapshots: true });
    assert.equal((await writer.getManifest(input)).status, 'ok');
    assert.equal((await writer.verifyRelationships({ ...input, expectedRelationshipManifestHash: fx.relationshipManifestHash })).status, 'ok');
    assert.equal((await writer.getRelationshipAdjacency(input)).status, 'ok');
    await writer.drainPendingSnapshotWrites();

    const reader = new JsonNavigationStore({ persistentSnapshots: true });
    const graphState = await reader.getIndexedAdjacency(input);
    assert.equal(graphState?.status, 'ok');
    const edgeIndex = snapshotEdges.get(graphState.adjacency);
    assert(edgeIndex);
    const edgeRows = t.mock.method(edgeIndex, 'row');

    const query = { ...input, symbolInstanceId: target.symbolInstanceId, direction: 'both' as const, depth: 1, allowedTypes: ['CALLS'] as RelationshipType[] };
    const shardStore = new JsonNavigationStore({ persistentSnapshots: false });
    const expected = await getGraphNeighbors({ ...query, navigationStore: shardStore });
    assert.equal(expected.status, 'ok');
    assert.deepEqual(expected.records.map(record => [record.sourceInstanceId, record.targetInstanceId]).sort(),
        [[caller.symbolInstanceId, target.symbolInstanceId], [target.symbolInstanceId, callee.symbolInstanceId]]);
    const actual = await getGraphNeighbors({ ...query, navigationStore: reader });
    assert.deepEqual(actual, expected);
    assert.deepEqual({
        unrelatedEdges: edgeRows.mock.calls.filter(call => call.result?.file === unrelated.file).length,
        fullGraphResident: reader.hasResidentRelationships(input),
    }, { unrelatedEdges: 0, fullGraphResident: false });
});

test('reopened snapshot qualifies low-confidence calls like shards using selective evidence', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-nav-call-support-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const caller = makeSymbol('src/caller.ts', 'invoke', 'caller', 'caller-hash');
    const callerOwner = { ...makeSymbol(caller.file, 'caller.ts', 'caller-owner', caller.fileHash), kind: 'file' as const };
    const imported = { ...makeSymbol('src/imported.ts', 'imported.ts', 'imported-owner', 'imported-hash'), kind: 'file' as const };
    const unique = makeSymbol(imported.file, 'checkMutation', 'unique', imported.fileHash);
    const ambiguous = makeSymbol(imported.file, 'reconcileItem', 'ambiguous', imported.fileHash);
    const collision = makeSymbol(imported.file, 'ReconcileItem', 'collision', imported.fileHash);
    const unrelated = makeSymbol('src/unrelated.ts', 'unrelated', 'unrelated', 'unrelated-hash');
    const unrelatedTargets = Array.from({ length: 8 }, (_, i) =>
        makeSymbol(unrelated.file, `other${i}`, `other-${i}`, unrelated.fileHash));
    const edge = (source: SymbolRecord, target: SymbolRecord) =>
        makeEdge(source.file, source.symbolInstanceId, source.symbolKey, target.symbolInstanceId, target.symbolKey);
    const lowCall = (target: SymbolRecord): RelationshipRecord => ({
        ...edge(caller, target), confidence: 'low', resolutionAuthority: undefined,
    });
    const fx = await writePublicationFixture(root, 'pub-call-support', 'call-support',
        [caller, callerOwner, imported, unique, ambiguous, collision, unrelated, ...unrelatedTargets], [
            lowCall(unique),
            lowCall(ambiguous),
            { ...edge(callerOwner, imported), type: 'IMPORTS', targetPath: imported.file, resolutionAuthority: undefined },
            ...unrelatedTargets.map(target => edge(unrelated, target)),
        ]);
    const input = { ...fx.baseInput, expectedSymbolRegistryManifestHash: fx.symbolManifestHash };
    const writer = new JsonNavigationStore({ persistentSnapshots: true });
    assert.equal((await writer.getManifest(input)).status, 'ok');
    assert.equal((await writer.verifyRelationships({ ...input, expectedRelationshipManifestHash: fx.relationshipManifestHash })).status, 'ok');
    assert.equal((await writer.getRelationshipAdjacency(input)).status, 'ok');
    await writer.drainPendingSnapshotWrites();

    const reader = new JsonNavigationStore({ persistentSnapshots: true });
    const registryState = await reader.getManifest(input);
    const graphState = await reader.getIndexedAdjacency(input);
    assert.equal(registryState.status, 'ok');
    assert.equal(graphState?.status, 'ok');
    const symbolIndex = snapshotSymbols.get(registryState.registry);
    const edgeIndex = snapshotEdges.get(graphState.adjacency);
    assert(symbolIndex && edgeIndex);
    const symbolRows = t.mock.method(symbolIndex, 'row');
    const edgeRows = t.mock.method(edgeIndex, 'row');

    // The packed views have nonconfigurable bulk getters. Observe access through
    // proxies that share the reopened publication's native indexes.
    const bulkReads: string[] = [];
    function trackBulkReads<T extends object>(target: T): T {
        return new Proxy(target, {
            get(target, key, receiver) {
                if (Object.getOwnPropertyDescriptor(target, key)?.get) bulkReads.push(String(key));
                return Reflect.get(target, key, receiver);
            },
        });
    }
    const registry = trackBulkReads(registryState.registry);
    const graph = trackBulkReads(graphState.adjacency);
    snapshotSymbols.set(registry, symbolIndex);
    snapshotEdges.set(graph, edgeIndex);
    t.mock.method(reader, 'getManifest', async () => ({ ...registryState, registry }));
    t.mock.method(reader, 'getIndexedAdjacency', async () => ({ ...graphState, adjacency: graph }));

    const query = { ...input, symbolInstanceId: caller.symbolInstanceId, direction: 'callees' as const, depth: 1 };
    const shardStore = new JsonNavigationStore({ persistentSnapshots: false });
    const expected = await getGraphNeighbors({ ...query, navigationStore: shardStore, allowedTypes: ['CALLS'] });
    assert.equal(expected.status, 'ok');
    assert.deepEqual(expected.records.map(record => [record.targetInstanceId, record.confidence, record.strategy]),
        [[unique.symbolInstanceId, 'medium', 'rule']]);
    assert.deepEqual(expected.suppressedLowConfidenceRecords.map(record => [record.targetInstanceId, record.confidence]),
        [[ambiguous.symbolInstanceId, 'low']]);
    const actual = await getGraphNeighbors({ ...query, navigationStore: reader, allowedTypes: ['CALLS'] });
    assert.deepEqual(actual, expected);
    assert.deepEqual({
        bulkReads,
        unrelatedEdges: edgeRows.mock.calls.filter(call => call.result?.file === unrelated.file).length,
        unrelatedSymbols: symbolRows.mock.calls.filter(call => call.result?.file === unrelated.file).length,
        fullGraphResident: reader.hasResidentRelationships(input),
    }, { bulkReads: [], unrelatedEdges: 0, unrelatedSymbols: 0, fullGraphResident: false });
});

test('indexed proof follows cyclic re-exports and honors the last incoming file witness', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-nav-reexport-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const symbol = (file: string, id: string) => makeSymbol(file, id, id, file + '-hash');
    const caller = symbol('a.ts', 'caller');
    const barrel = symbol('b.ts', 'barrel');
    const owner = symbol('c.ts', 'owner');
    const exported = symbol(owner.file, 'run'); // Generic names require export proof.
    const method = symbol('d.ts', 'specificMethod');
    const witness = symbol('z.ts', 'witness');
    function edge(from: SymbolRecord, to: SymbolRecord, type: RelationshipRecord['type'], targetPath?: string): RelationshipRecord {
        return {
            ...makeEdge(from.file, from.symbolInstanceId, from.symbolKey, to.symbolInstanceId, to.symbolKey),
            type, confidence: type === 'CALLS' ? 'low' : 'high', resolutionAuthority: undefined, targetPath,
        };
    }
    const fx = await writePublicationFixture(root, 'pub-barrel', 'barrel',
        [caller, barrel, owner, exported, method, witness], [
            edge(caller, exported, 'CALLS'), edge(caller, method, 'CALLS'),
            edge(caller, barrel, 'IMPORTS', barrel.file),
            edge(barrel, owner, 'EXPORTS', owner.file), edge(owner, barrel, 'EXPORTS', barrel.file),
            edge(owner, exported, 'EXPORTS'),
            // The last incoming import overrides the owner's earlier file evidence.
            edge(witness, owner, 'IMPORTS', method.file),
        ]);
    const input = { ...fx.baseInput, expectedSymbolRegistryManifestHash: fx.symbolManifestHash };
    const writer = new JsonNavigationStore({ persistentSnapshots: true });
    await writer.getManifest(input);
    await writer.verifyRelationships({ ...input, expectedRelationshipManifestHash: fx.relationshipManifestHash });
    await writer.getRelationshipAdjacency(input);
    await writer.drainPendingSnapshotWrites();
    const reader = new JsonNavigationStore({ persistentSnapshots: true });
    assert(await reader.getIndexedAdjacency(input));
    const query = { ...input, symbolInstanceId: caller.symbolInstanceId, direction: 'callees' as const, depth: 1,
        allowedTypes: ['CALLS' as const], recordFilter: (record: RelationshipRecord) => record.file === caller.file };
    const expected = await getGraphNeighbors({ ...query, navigationStore: writer });
    assert.equal(expected.status, 'ok');
    assert.deepEqual(expected.records.map(r => r.targetInstanceId).sort(), ['run', 'specificMethod']);
    assert.deepEqual(await getGraphNeighbors({ ...query, navigationStore: reader }), expected);
});

test('indexed resolution evidence finds target and source claims without loading relationships', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-nav-claims-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const a = makeSymbol('a.ts', 'caller', 'caller', 'a-hash');
    const b = makeSymbol('b.ts', 'target', 'target', 'b-hash');
    const claim = {
        providerId: 'fixture', providerVersion: 'fixture', environmentConfigId: 'fixture',
        sourceFile: a.file, sourceInstanceId: a.symbolInstanceId,
        callSpan: { startLine: 1, endLine: 1, startColumn: 1, endColumn: 5, startByte: 0, endByte: 4 },
        observation: { kind: 'call', calleeName: 'target', calleeText: 'target', construct: 'direct_call', candidates: [] },
        targetInstanceId: b.symbolInstanceId, targetSymbol: b.name, decision: 'resolved', relationshipType: 'CALLS',
        resolutionAuthority: 'direct_binding', proofSteps: [
            { kind: 'call_site', subject: 'target()' }, { kind: 'exact_target_definition', subject: 'target' },
        ], dependencyKeys: [], flowHops: 0,
    } satisfies import('../relationships/resolution').ResolutionClaim;
    const fx = await writePublicationFixture(root, 'pub-claims', 'claims', [a, b], [],
        new Map([[a.file, { moduleBindings: [], callSites: [], receiverTypeBindings: [], resolutionClaims: [claim] }]]));
    const input = { ...fx.baseInput, expectedSymbolRegistryManifestHash: fx.symbolManifestHash };
    const writer = new JsonNavigationStore({ persistentSnapshots: true });
    await writer.getManifest(input);
    await writer.verifyRelationships({ ...input, expectedRelationshipManifestHash: fx.relationshipManifestHash });
    await writer.getRelationshipAdjacency(input);
    await writer.drainPendingSnapshotWrites();
    const reader = new JsonNavigationStore({ persistentSnapshots: true });
    assert(await reader.getIndexedAdjacency(input));
    for (const selector of [{ sourceInstanceId: 'caller' }, { symbolInstanceId: 'target' }, { symbolQualifiedName: 'target' }]) {
        const expected = await writer.getResolutionEvidence({ ...input, ...selector });
        assert.equal(expected.status, 'ok');
        assert.equal(expected.matches.length, 1);
        assert.deepEqual(await reader.getResolutionEvidence({ ...input, ...selector }), expected);
    }
    assert.equal(reader.hasResidentRelationships(input), false);
});

test('indexed lookups and metadata ranking match shards without requesting bulk indexes', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-nav-index-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const fx = await createPublicationFixture(root, 'pub-ranking');
    const input = { ...fx.baseInput, expectedSymbolRegistryManifestHash: fx.symbolManifestHash };
    const writer = new JsonNavigationStore({ persistentSnapshots: true });
    const slow = await writer.getManifest(input);
    assert.equal(slow.status, 'ok');
    await writer.verifyRelationships({ ...input, expectedRelationshipManifestHash: fx.relationshipManifestHash });
    const adjacency = await writer.getRelationshipAdjacency(input);
    assert.equal(adjacency.status, 'ok');
    await writer.drainPendingSnapshotWrites();
    const snapshot = await readNavigationSnapshot(input);
    assert(snapshot);
    const registry = registryLookupView(snapshot.registry.registry);
    assert(snapshotSymbols.has(registry));
    const native = snapshotSymbols.get(registry)!;
    const select = t.mock.method(native.directory, 'select');
    const first = registry.symbolsByFile.get('src/a.ts');
    assert.deepEqual(first, slow.registry.symbolsByFile.get('src/a.ts'));
    assert.equal(registry.symbolsByFile.get('src/a.ts'), first);
    assert.equal(select.mock.callCount(), 1);
    assert.deepEqual(registry.symbolsByFile.get('src/b.ts'), slow.registry.symbolsByFile.get('src/b.ts'));
    assert.equal(select.mock.callCount(), 2);
    const rank = t.mock.method(native.directory, 'rank');
    for (const symbol of slow.registry.symbols) {
        assert.deepEqual(registry.symbolsByInstanceId.get(symbol.symbolInstanceId), symbol);
        assert.deepEqual(registry.symbolsByName?.get(symbol.name), slow.registry.symbolsByName?.get(symbol.name));
        assert.deepEqual(lookupStructuralEdges(snapshot.adjacency.adjacency, symbol.symbolInstanceId),
            lookupStructuralEdges(adjacency.adjacency, symbol.symbolInstanceId));
    }
    for (const query of ['ts', 'alphaA alphaA', 'missing', 'src alphaB']) {
        for (const accepts of [() => true, (symbol: SymbolRecord) => symbol.file === 'src/b.ts']) {
            const options = { registryManifestHash: fx.symbolManifestHash, query, accepts, limit: 1 };
            assert.deepEqual(rankSymbolMetadataBm25({ ...options, registry }),
                rankSymbolMetadataBm25({ ...options, registry: slow.registry }));
        }
    }
    assert.equal(rank.mock.callCount(), 8);
    // An inconsistent registry/hash pair cannot use native postings.
    const mismatched = { registryManifestHash: 'changed', query: 'ts', accepts: () => true, limit: 2 };
    assert.deepEqual(rankSymbolMetadataBm25({ ...mismatched, registry }),
        rankSymbolMetadataBm25({ ...mismatched, registry: slow.registry }));
    assert.equal(rank.mock.callCount(), 8);
});

test('overlapping snapshot buckets decode each ordinal once per table and publication', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-nav-overlap-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const fx = await createPublicationFixture(root, 'pub-overlap');
    const input = { ...fx.baseInput, expectedSymbolRegistryManifestHash: fx.symbolManifestHash };
    const writer = new JsonNavigationStore({ persistentSnapshots: true });
    const slow = await writer.getManifest(input);
    assert.equal(slow.status, 'ok');
    await writer.verifyRelationships({ ...input, expectedRelationshipManifestHash: fx.relationshipManifestHash });
    await writer.getRelationshipAdjacency(input);
    await writer.drainPendingSnapshotWrites();
    const snapshot = await readNavigationSnapshot(input);
    assert(snapshot);
    const reg = registryLookupView(snapshot.registry.registry);
    const graph = snapshot.adjacency.adjacency;
    const symbols = t.mock.method(snapshotSymbols.get(reg)!, 'row');
    const edges = t.mock.method(snapshotEdges.get(graph)!, 'row');
    const [a, b] = slow.registry.symbols;
    assert.deepEqual(reg.symbolsByFile.get(a.file), [a]);
    const expected = [makeEdge(a.file, a.symbolInstanceId, a.symbolKey, b.symbolInstanceId, b.symbolKey)];
    assert.deepEqual(selectSnapshotEdges(graph, a.symbolInstanceId), expected);
    assert.deepEqual(selectSnapshotEdges(graph, undefined, b.symbolInstanceId), expected);
    assert.deepEqual(selectSnapshotEdges(graph, a.symbolInstanceId, b.symbolInstanceId), expected);
    assert.deepEqual(selectSnapshotEdges(graph, b.symbolInstanceId, a.symbolInstanceId), []);
    assert.deepEqual(reg.symbolsByName?.get(a.name), [a]);
    assert.deepEqual(reg.symbolsByInstanceId.get(a.symbolInstanceId), a);
    assert.equal(edges.mock.callCount(), 1);
    assert.equal(symbols.mock.callCount(), 1);
    // An oversized miss bypasses retention. Two smaller misses force eviction.
    const padding = 'x'.repeat(2 * 1024 * 1024);
    assert.equal(reg.symbolsByKey.get(padding + padding), undefined);
    assert.deepEqual(selectSnapshotEdges(graph, a.symbolInstanceId), expected);
    assert.equal(edges.mock.callCount(), 1);
    for (const suffix of ['a', 'b']) assert.equal(reg.symbolsByKey.get(padding + suffix), undefined);
    assert.deepEqual(selectSnapshotEdges(graph, a.symbolInstanceId), expected);
    assert.equal(edges.mock.callCount(), 2);
});

test('packed symbols preserve shard fields, key order and exceptional values across selective and bulk reads', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-nav-codec-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const fx = await createPublicationFixture(root, 'pub-codec');
    const store = new JsonNavigationStore({ persistentSnapshots: false });
    const input = { ...fx.baseInput, expectedSymbolRegistryManifestHash: fx.symbolManifestHash };
    const reg = await store.getManifest(input);
    const verification = await store.verifyRelationships({ ...input, expectedRelationshipManifestHash: fx.relationshipManifestHash });
    const adjacency = await store.getRelationshipAdjacency(input);
    const relationships = await store.getRelationships(input);
    assert.equal(reg.status, 'ok');
    assert.equal(verification.status, 'ok');
    assert.equal(adjacency.status, 'ok');
    assert.equal(relationships.status, 'ok');
    const base = reg.registry.symbols[0];
    const records: SymbolRecord[] = [
        base,
        { ...base, symbolInstanceId: 'second', extractorVersion: 'Ω', parentKey: '親', exported: false },
        { ...base, symbolInstanceId: 'third', name: 'λ🔎', parentQualifiedNamePath: ['a', 'β'] },
        { ...base, symbolInstanceId: 'fourth', span: { ...base.span, startByte: -0 } },
        { ...base, symbolInstanceId: 'fifth', parentKey: undefined },
        { ...base, symbolInstanceId: 'seventh', extractorVersion: 'alternate' },
        { ...base, symbolInstanceId: 'sixth', ...JSON.parse('{"__proto__":"own"}') },
    ];
    const registry = indexSortedSymbols(reg.registry.manifest, records);
    const packed = await packSnapshot({ ...reg, registry }, verification, adjacency,
        new Map([['src/a.ts', encodeShard(relationships.records)]]));
    const [opened] = openSnapshotIndex(packed as PackedSnapshot);
    const view = registryLookupView(opened.registry);
    // Packed symbols must match JSON-roundtripped shards: explicit
    // undefined-valued keys (the fifth record's parentKey) are stripped,
    // while other exceptional values (-0, own __proto__, unicode) survive.
    const expectedRecords = records.map((row) => stripUndefinedValuedKeys(row));
    for (const row of expectedRecords) {
        const actual = view.symbolsByInstanceId.get(row.symbolInstanceId)!;
        assert.deepEqual(actual, row);
        assert.deepEqual(Object.keys(actual), Object.keys(row));
    }
    assert.deepEqual(view.symbols, expectedRecords);
    assert.equal(view.symbols[1], view.symbolsByInstanceId.get('second'));
});

test('traceRelationshipPath uses indexed snapshot adjacency lazily without hydrating full relationships', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-nav-trace-snap-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const fx = await createPublicationFixture(root, 'pub-trace-snap');
    const input = { ...fx.baseInput, expectedSymbolRegistryManifestHash: fx.symbolManifestHash };

    // Warm once to persist the indexed binary snapshot.
    const writer = new JsonNavigationStore({ persistentSnapshots: true });
    assert.equal((await writer.getManifest(input)).status, 'ok');
    assert.equal((await writer.verifyRelationships({ ...input, expectedRelationshipManifestHash: fx.relationshipManifestHash })).status, 'ok');
    assert.equal((await writer.getRelationshipAdjacency(input)).status, 'ok');
    await writer.drainPendingSnapshotWrites();

    const slowStore = new JsonNavigationStore({ persistentSnapshots: false });
    const manifest = await slowStore.getManifest(input);
    assert.equal(manifest.status, 'ok');
    const [a, b] = manifest.registry.symbols;
    assert(a && b);

    const indexedStore = new JsonNavigationStore({ persistentSnapshots: true });
    const reopened = await indexedStore.getManifest(input);
    assert.equal(reopened.status, 'ok');
    const index = snapshotSymbols.get(reopened.registry);
    assert(index, 'reader must reopen a packed symbol index');
    const registry = new Proxy(reopened.registry, {
        get(target, key, receiver) {
            assert.equal(Object.getOwnPropertyDescriptor(target, key)?.get, undefined, `bulk registry read: ${String(key)}`);
            return Reflect.get(target, key, receiver);
        },
    });
    snapshotSymbols.set(registry, index);
    t.mock.method(indexedStore, 'getManifest', async () => ({ ...reopened, registry }));
    const fullLoadSpy = t.mock.method(indexedStore, 'getRelationships');

    const traceReq = {
        ...fx.baseInput,
        sourceSymbolId: a.symbolInstanceId,
        targetSymbolId: b.symbolInstanceId,
        allowedTypes: ['CALLS'] as const,
        maxDepth: 3,
        maxVisitedNodes: 100,
        maxTraversedEdges: 500,
    };

    const indexedResult = await traceRelationshipPath({ ...traceReq, navigationStore: indexedStore });
    const slowResult = await traceRelationshipPath({ ...traceReq, navigationStore: slowStore });

    for (const variant of [
        { maxVisitedNodes: 1 },
        { sourceSymbolId: b.symbolInstanceId, targetSymbolId: a.symbolInstanceId },
        { scopeSubtree: 'other' },
        { allowedTypes: ['IMPORTS'] as const },
    ]) {
        const request = { ...traceReq, ...variant };
        assert.deepEqual(
            await traceRelationshipPath({ ...request, navigationStore: indexedStore }),
            await traceRelationshipPath({ ...request, navigationStore: slowStore }),
        );
    }
    assert.equal(fullLoadSpy.mock.callCount(), 0, 'indexed snapshot trace_path must not call full getRelationships');
    assert.deepEqual(indexedResult, slowResult);
    assert.equal(indexedResult.status, 'ok');
    if (indexedResult.status === 'ok') {
        assert.deepEqual(indexedResult.path?.nodes.map((node) => node.symbolInstanceId), [a.symbolInstanceId, b.symbolInstanceId]);
    }
});

test('reopened snapshot both-direction traversal matches shards for mixed callers and low-confidence callees', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-nav-both-mixed-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const target = makeSymbol('src/target.ts', 'runTarget', 'target', 'target-hash');
    const targetOwner = { ...makeSymbol(target.file, 'target.ts', 'target-owner', target.fileHash), kind: 'file' as const };
    const imported = { ...makeSymbol('src/imported.ts', 'imported.ts', 'imported-owner', 'imported-hash'), kind: 'file' as const };
    const promoted = makeSymbol(imported.file, 'checkMutation', 'promoted', imported.fileHash);
    const ambiguous = makeSymbol(imported.file, 'reconcileItem', 'ambiguous', imported.fileHash);
    const collision = makeSymbol(imported.file, 'ReconcileItem', 'collision', imported.fileHash);
    const prodCaller = makeSymbol('src/prod.ts', 'invokeProd', 'prod-caller', 'prod-hash');
    const testCaller = makeSymbol('src/target.test.ts', 'invokeTest', 'test-caller', 'test-hash');
    const lowCaller = makeSymbol('src/low.ts', 'invokeLow', 'low-caller', 'low-hash');
    const calleeHigh = makeSymbol('src/callee.ts', 'workHigh', 'callee-high', 'callee-hash');
    const edge = (source: SymbolRecord, dst: SymbolRecord) =>
        makeEdge(source.file, source.symbolInstanceId, source.symbolKey, dst.symbolInstanceId, dst.symbolKey);
    const lowCall = (source: SymbolRecord, dst: SymbolRecord): RelationshipRecord => ({
        ...edge(source, dst), confidence: 'low', resolutionAuthority: undefined,
    });
    const fx = await writePublicationFixture(root, 'pub-both-mixed', 'both-mixed',
        [target, targetOwner, imported, promoted, ambiguous, collision, prodCaller, testCaller, lowCaller, calleeHigh], [
            edge(prodCaller, target),
            edge(testCaller, target),
            lowCall(lowCaller, target),
            edge(target, calleeHigh),
            lowCall(target, promoted),
            lowCall(target, ambiguous),
            { ...edge(targetOwner, imported), type: 'IMPORTS', targetPath: imported.file, resolutionAuthority: undefined },
        ]);
    const input = { ...fx.baseInput, expectedSymbolRegistryManifestHash: fx.symbolManifestHash };
    const writer = new JsonNavigationStore({ persistentSnapshots: true });
    assert.equal((await writer.getManifest(input)).status, 'ok');
    assert.equal((await writer.verifyRelationships({ ...input, expectedRelationshipManifestHash: fx.relationshipManifestHash })).status, 'ok');
    assert.equal((await writer.getRelationshipAdjacency(input)).status, 'ok');
    await writer.drainPendingSnapshotWrites();

    const query = { ...input, symbolInstanceId: target.symbolInstanceId, direction: 'both' as const, depth: 1, allowedTypes: ['CALLS'] as RelationshipType[] };
    const shardStore = new JsonNavigationStore({ persistentSnapshots: false });
    const expected = await getGraphNeighbors({ ...query, navigationStore: shardStore });
    assert.equal(expected.status, 'ok');
    if (expected.status !== 'ok') return;
    // Production callers precede test callers; the promoted low callee is
    // medium/rule and unsupported lows stay suppressed on both sides.
    assert.deepEqual(
        expected.records.filter(record => record.targetInstanceId === target.symbolInstanceId).map(record => record.sourceInstanceId),
        [prodCaller.symbolInstanceId, testCaller.symbolInstanceId],
    );
    assert.deepEqual(
        expected.records.filter(record => record.sourceInstanceId === target.symbolInstanceId)
            .map(record => [record.targetInstanceId, record.confidence]).sort(),
        [[calleeHigh.symbolInstanceId, 'high'], [promoted.symbolInstanceId, 'medium']].sort(),
    );
    assert.deepEqual(expected.suppressedLowConfidenceRecords.map(record => record.targetInstanceId).sort(),
        [target.symbolInstanceId, ambiguous.symbolInstanceId].sort());

    const reader = new JsonNavigationStore({ persistentSnapshots: true });
    const graphState = await reader.getIndexedAdjacency(input);
    assert.equal(graphState?.status, 'ok');
    const actual = await getGraphNeighbors({ ...query, navigationStore: reader });
    assert.deepEqual(actual, expected);
    assert.equal(reader.hasResidentRelationships(input), false);

    // The indexed gate and the full reader bind the same relationship manifest.
    const fullStore = new JsonNavigationStore({ persistentSnapshots: false });
    const fullState = await fullStore.getRelationships(input);
    assert.equal(fullState.status, 'ok');
    if (fullState.status !== 'ok' || graphState?.status !== 'ok') return;
    assert.equal(graphState.manifestHash, fullState.manifestHash);
    assert.equal(graphState.manifestHash, fx.relationshipManifestHash);
});

test('fresh reader traversal gate rejects missing/corrupt shards and registry mismatch like the compatibility reader', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-nav-fresh-damage-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const fx = await createPublicationFixture(root, 'pub-fresh-damage');
    const input = { ...fx.baseInput, expectedSymbolRegistryManifestHash: fx.symbolManifestHash };
    const writer = new JsonNavigationStore({ persistentSnapshots: true });
    assert.equal((await writer.getManifest(input)).status, 'ok');
    assert.equal((await writer.verifyRelationships({ ...input, expectedRelationshipManifestHash: fx.relationshipManifestHash })).status, 'ok');
    assert.equal((await writer.getRelationshipAdjacency(input)).status, 'ok');
    await writer.drainPendingSnapshotWrites();

    // Healthy fresh readers agree on the manifest identity.
    const healthyReader = new JsonNavigationStore({ persistentSnapshots: true });
    const indexed = await healthyReader.getIndexedAdjacency(input);
    const full = await new JsonNavigationStore({ persistentSnapshots: false }).getRelationships(input);
    assert.equal(indexed?.status, 'ok');
    assert.equal(full.status, 'ok');
    if (indexed?.status === 'ok' && full.status === 'ok') {
        assert.equal(indexed.manifestHash, full.manifestHash);
        assert.equal(indexed.manifestHash, fx.relationshipManifestHash);
    }

    // Registry mismatch: the indexed gate abstains and the full fallback (and
    // the old compatibility reader) both report incompatible.
    const mismatched = { ...input, expectedSymbolRegistryManifestHash: 'wrong-registry-hash' };
    const mismatchReader = new JsonNavigationStore({ persistentSnapshots: true });
    assert.equal(await mismatchReader.getIndexedAdjacency(mismatched), undefined);
    const mismatchGate = await mismatchReader.getRelationships(mismatched);
    const mismatchCompat = await new JsonNavigationStore({ persistentSnapshots: false }).getCompatibilityState(mismatched);
    assert.equal(mismatchGate.status, 'incompatible');
    assert.equal(mismatchCompat.relationships.status, mismatchGate.status);

    const shard = await contribution(fx.navigationRoot);
    const shardBytes = shard.bytes;

    // Missing shard: snapshot witness rejection makes the indexed gate
    // abstain; the fallback reports the same status as the compatibility reader.
    await shard.replace();
    const missingReader = new JsonNavigationStore({ persistentSnapshots: true });
    assert.equal(await missingReader.getIndexedAdjacency(input), undefined);
    const missingGate = await missingReader.getRelationships(input);
    const missingCompat = await new JsonNavigationStore({ persistentSnapshots: false }).getCompatibilityState(input);
    assert.equal(missingGate.status, 'incompatible');
    assert.equal(missingCompat.relationships.status, missingGate.status);

    // Corrupt shard (same size, flipped byte): same witness rejection and status.
    const corrupted = Buffer.from(shardBytes);
    corrupted[0] = corrupted[0]! ^ 0xff;
    await shard.replace(corrupted);
    const corruptReader = new JsonNavigationStore({ persistentSnapshots: true });
    assert.equal(await corruptReader.getIndexedAdjacency(input), undefined);
    const corruptGate = await corruptReader.getRelationships(input);
    const corruptCompat = await new JsonNavigationStore({ persistentSnapshots: false }).getCompatibilityState(input);
    assert.equal(corruptGate.status, 'incompatible');
    assert.equal(corruptCompat.relationships.status, corruptGate.status);
    await shard.replace(shardBytes);
});

test('damage after snapshot residency matches compatibility reader residency', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-nav-resident-damage-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const fx = await createPublicationFixture(root, 'pub-resident-damage');
    const input = { ...fx.baseInput, expectedSymbolRegistryManifestHash: fx.symbolManifestHash };
    const writer = new JsonNavigationStore({ persistentSnapshots: true });
    assert.equal((await writer.getManifest(input)).status, 'ok');
    assert.equal((await writer.verifyRelationships({ ...input, expectedRelationshipManifestHash: fx.relationshipManifestHash })).status, 'ok');
    assert.equal((await writer.getRelationshipAdjacency(input)).status, 'ok');
    await writer.drainPendingSnapshotWrites();

    const query = { ...input, symbolInstanceId: 'inst-alpha-a', direction: 'both' as const, depth: 1, allowedTypes: ['CALLS'] as RelationshipType[] };
    // New point path: only the indexed snapshot adjacency is resident.
    const indexedReader = new JsonNavigationStore({ persistentSnapshots: true });
    const graphState = await indexedReader.getIndexedAdjacency(input);
    assert.equal(graphState?.status, 'ok');
    assert.equal(indexedReader.hasResidentRelationships(input), false);
    const indexedBefore = await getGraphNeighbors({ ...query, navigationStore: indexedReader });
    assert.equal(indexedBefore.status, 'ok');
    // Old path: the compatibility reader holds the full relationship records.
    const compatStore = new JsonNavigationStore({ persistentSnapshots: false });
    const compatBefore = await compatStore.getCompatibilityState(input);
    assert.equal(compatBefore.relationships.status, 'ok');
    assert.equal(compatStore.hasResidentRelationships(input), true);
    const compatBeforeNeighbors = await getGraphNeighbors({ ...query, navigationStore: compatStore });
    assert.deepEqual(indexedBefore, compatBeforeNeighbors);
    if (graphState?.status === 'ok' && compatBefore.relationships.status === 'ok') {
        assert.equal(graphState.manifestHash, compatBefore.relationships.manifestHash);
    }

    // Damage the shard after both readers are resident. Neither resident
    // cache re-reads the shard: both keep serving the verified state.
    const shard = await contribution(fx.navigationRoot);
    const shardBytes = shard.bytes;
    await shard.replace();

    const indexedAfterState = await indexedReader.getIndexedAdjacency(input);
    assert.equal(indexedAfterState?.status, 'ok');
    assert.deepEqual(await getGraphNeighbors({ ...query, navigationStore: indexedReader }), indexedBefore);
    const compatAfter = await compatStore.getCompatibilityState(input);
    assert.equal(compatAfter.relationships.status, 'ok');
    assert.deepEqual(await getGraphNeighbors({ ...query, navigationStore: compatStore }), compatBeforeNeighbors);

    // A fresh reader sees the damage through the same witness rejection and
    // fallback status the compatibility reader reports.
    const freshReader = new JsonNavigationStore({ persistentSnapshots: true });
    assert.equal(await freshReader.getIndexedAdjacency(input), undefined);
    assert.equal((await freshReader.getRelationships(input)).status, 'incompatible');
    await shard.replace(shardBytes);
});

test('indexed-only priming then shard loss: traversal gate matches compatibility reader on first access', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-nav-indexed-damage-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const fx = await createPublicationFixture(root, 'pub-indexed-damage');
    const input = { ...fx.baseInput, expectedSymbolRegistryManifestHash: fx.symbolManifestHash };
    const writer = new JsonNavigationStore({ persistentSnapshots: true });
    assert.equal((await writer.getManifest(input)).status, 'ok');
    assert.equal((await writer.verifyRelationships({ ...input, expectedRelationshipManifestHash: fx.relationshipManifestHash })).status, 'ok');
    assert.equal((await writer.getRelationshipAdjacency(input)).status, 'ok');
    await writer.drainPendingSnapshotWrites();

    const query = { ...input, symbolInstanceId: 'inst-alpha-b', direction: 'both' as const, depth: 1, allowedTypes: ['CALLS'] as RelationshipType[] };
    // Prime BOTH readers with the same ordinary call_graph access. Neither
    // loads full relationship records: residency is the indexed snapshot
    // adjacency only. (The residency test above primes the compatibility
    // reader with full records, which masks first-access divergence.)
    const compatReader = new JsonNavigationStore({ persistentSnapshots: true });
    const gateReader = new JsonNavigationStore({ persistentSnapshots: true });
    const compatPrimed = await getGraphNeighbors({ ...query, navigationStore: compatReader });
    const gatePrimed = await getGraphNeighbors({ ...query, navigationStore: gateReader });
    assert.equal(compatPrimed.status, 'ok');
    assert.deepEqual(gatePrimed, compatPrimed);
    for (const reader of [compatReader, gateReader]) {
        assert.equal(reader.hasResidentRelationships(input), false);
        assert.equal(reader.hasResidentRelationshipAdjacency(input), true);
    }

    const shard = await contribution(fx.navigationRoot);
    const shardBytes = shard.bytes;
    await shard.replace();

    // First open_symbol-equivalent accesses after the loss. The old
    // compatibility path re-reads the shards and reports incompatible; the
    // traversal gate (indexed adjacency, else full relationships: the
    // PreparedReadCacheOwner.loadTraversalRelationships expression) must
    // agree instead of serving the adjacency resident from priming time.
    const compatAfter = await compatReader.getCompatibilityState(input);
    const gateAfter = await gateReader.getIndexedAdjacency(input)
        ?? await gateReader.getRelationships(input);
    assert.equal(compatAfter.relationships.status, 'incompatible');
    assert.equal(gateAfter.status, compatAfter.relationships.status);
    assert.equal((await getGraphNeighbors({ ...query, navigationStore: gateReader })).status, 'incompatible');
    await shard.replace(shardBytes);
});

async function primeSnapshotHandoff(
    reader: JsonNavigationStore,
    fx: Awaited<ReturnType<typeof createPublicationFixture>>,
    mode: 'registry' | 'verification' | 'registry+verification',
): Promise<void> {
    const input = { ...fx.baseInput, expectedSymbolRegistryManifestHash: fx.symbolManifestHash };
    if (mode.includes('registry')) {
        assert.equal((await reader.getManifest(input)).status, 'ok');
    }
    if (mode.includes('verification')) {
        assert.equal((await reader.verifyRelationships({
            ...input,
            expectedRelationshipManifestHash: fx.relationshipManifestHash,
        })).status, 'ok');
    }
}

function retainedHandoffAdjacency(reader: JsonNavigationStore): boolean {
    const { loadedSnapshots } = reader as unknown as {
        loadedSnapshots: Map<string, { adjacency?: unknown }>;
    };
    return [...loadedSnapshots.values()].some((entry) => entry.adjacency !== undefined);
}

test('registry/verification-only priming then shard loss: gate re-verifies retained handoff like compatibility reader', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-nav-handoff-damage-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));

    for (const mode of ['registry', 'verification', 'registry+verification'] as const) {
        const fx = await createPublicationFixture(path.join(root, mode.replace('+', '-')), 'pub-handoff-' + mode);
        const input = { ...fx.baseInput, expectedSymbolRegistryManifestHash: fx.symbolManifestHash };
        const writer = new JsonNavigationStore({ persistentSnapshots: true });
        assert.equal((await writer.getManifest(input)).status, 'ok');
        assert.equal((await writer.verifyRelationships({ ...input, expectedRelationshipManifestHash: fx.relationshipManifestHash })).status, 'ok');
        assert.equal((await writer.getRelationshipAdjacency(input)).status, 'ok');
        await writer.drainPendingSnapshotWrites();

        const query = { ...input, symbolInstanceId: 'inst-alpha-a', direction: 'both' as const, depth: 1, allowedTypes: ['CALLS'] as RelationshipType[] };
        const shard = await contribution(fx.navigationRoot);

        // Healthy: priming that leaves snapshot adjacency in the handoff must
        // still let the first gate validate and serve it.
        const healthyReader = new JsonNavigationStore({ persistentSnapshots: true });
        await primeSnapshotHandoff(healthyReader, fx, mode);
        assert.equal(healthyReader.hasResidentRelationshipAdjacency(input), false, mode);
        assert.equal(retainedHandoffAdjacency(healthyReader), true, mode);
        const healthyGate = await healthyReader.getIndexedAdjacency(input);
        assert.equal(healthyGate?.status, 'ok', mode);
        assert.equal(healthyGate?.manifestHash, fx.relationshipManifestHash, mode);
        assert.deepEqual(await getGraphNeighbors({ ...query, navigationStore: healthyReader }),
            await getGraphNeighbors({ ...query, navigationStore: new JsonNavigationStore({ persistentSnapshots: false }) }));

        // Damaged: the retained handoff was verified at prime time, before
        // the loss. The first gate must re-verify its witness instead of
        // marking the cached handoff validated blindly.
        const damagedReader = new JsonNavigationStore({ persistentSnapshots: true });
        await primeSnapshotHandoff(damagedReader, fx, mode);
        assert.equal(damagedReader.hasResidentRelationshipAdjacency(input), false, mode);
        assert.equal(retainedHandoffAdjacency(damagedReader), true, mode);
        await shard.replace();
        assert.equal(await damagedReader.getIndexedAdjacency(input), undefined, mode);
        const fallback = await damagedReader.getRelationships(input);
        const compat = await new JsonNavigationStore({ persistentSnapshots: false }).getCompatibilityState(input);
        assert.equal(fallback.status, 'incompatible', mode);
        assert.equal(compat.relationships.status, fallback.status, mode);
        assert.equal((await getGraphNeighbors({ ...query, navigationStore: damagedReader })).status, 'incompatible', mode);
    }
});
test('prefetch then shard loss or corruption: gate rejects prefetched handoff like compatibility reader', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-nav-prefetch-damage-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));

    for (const damage of ['delete', 'corrupt'] as const) {
        const fx = await createPublicationFixture(path.join(root, damage), 'pub-prefetch-' + damage);
        const input = { ...fx.baseInput, expectedSymbolRegistryManifestHash: fx.symbolManifestHash };
        const writer = new JsonNavigationStore({ persistentSnapshots: true });
        assert.equal((await writer.getManifest(input)).status, 'ok');
        assert.equal((await writer.verifyRelationships({ ...input, expectedRelationshipManifestHash: fx.relationshipManifestHash })).status, 'ok');
        assert.equal((await writer.getRelationshipAdjacency(input)).status, 'ok');
        await writer.drainPendingSnapshotWrites();

        const shard = await contribution(fx.navigationRoot);
        const shardBytes = shard.bytes;

        const reader = new JsonNavigationStore({ persistentSnapshots: true });
        reader.prefetchSnapshot(fx.baseInput);
        // Prefetch registers its read flight synchronously; await that flight
        // rather than polling event-loop turns, whose budget bears no relation
        // to file-read completion under load. drainPendingSnapshotWrites is
        // not usable here: it clears the retained handoff this test needs.
        const { snapshotReadFlights } = reader as unknown as {
            snapshotReadFlights: Map<string, Promise<unknown>>;
        };
        await Promise.allSettled([...snapshotReadFlights.values()]);
        assert.equal(retainedHandoffAdjacency(reader), true, damage);
        assert.equal(reader.hasResidentRelationshipAdjacency(input), false, damage);
        if (damage === 'delete') {
            await shard.replace();
        } else {
            const corrupted = Buffer.from(shardBytes);
            corrupted[0] = corrupted[0]! ^ 0xff;
            await shard.replace(corrupted);
        }
        assert.equal(await reader.getIndexedAdjacency(input), undefined, damage);
        assert.equal((await reader.getRelationships(input)).status, 'incompatible', damage);
        const compat = await new JsonNavigationStore({ persistentSnapshots: false }).getCompatibilityState(input);
        assert.equal(compat.relationships.status, 'incompatible', damage);
    }
});
test('concurrent gate and traversal share one validation; validated residency is not re-swept per request', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-nav-concurrent-gate-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const writer = new JsonNavigationStore({ persistentSnapshots: true });
    const writeSnapshot = async (fx: Awaited<ReturnType<typeof createPublicationFixture>>) => {
        const input = { ...fx.baseInput, expectedSymbolRegistryManifestHash: fx.symbolManifestHash };
        assert.equal((await writer.getManifest(input)).status, 'ok');
        assert.equal((await writer.verifyRelationships({ ...input, expectedRelationshipManifestHash: fx.relationshipManifestHash })).status, 'ok');
        assert.equal((await writer.getRelationshipAdjacency(input)).status, 'ok');
        return input;
    };
    const shardPathOf = (fx: Awaited<ReturnType<typeof createPublicationFixture>>) => {
        return contribution(fx.navigationRoot);
    };
    const origReaddir = fs.promises.readdir;
    let witnessSweeps = 0;
    const countSweeps = (navigationRoot: string) => {
        witnessSweeps = 0;
        t.mock.method(fs.promises, 'readdir', (async (...args: unknown[]) => {
            if (String(args[0]) === navigationRoot) witnessSweeps++;
            return (origReaddir as (...a: unknown[]) => Promise<unknown>)(...args);
        }) as typeof fs.promises.readdir);
    };

    // Healthy: two concurrent gates join one validation flight, and later
    // warmed reads serve residency without sweeping again.
    const fxHealthy = await createPublicationFixture(path.join(root, 'healthy'), 'pub-concurrent-healthy');
    const healthyInput = await writeSnapshot(fxHealthy);
    await writer.drainPendingSnapshotWrites();
    const healthyQuery = { ...healthyInput, symbolInstanceId: 'inst-alpha-a', direction: 'both' as const, depth: 1, allowedTypes: ['CALLS'] as RelationshipType[] };
    const healthyReader = new JsonNavigationStore({ persistentSnapshots: true });
    assert.equal((await getGraphNeighbors({ ...healthyQuery, navigationStore: healthyReader })).status, 'ok');
    countSweeps(fxHealthy.navigationRoot);
    const [gate1, gate2] = await Promise.all([
        healthyReader.getIndexedAdjacency(healthyInput),
        healthyReader.getIndexedAdjacency(healthyInput),
    ]);
    t.mock.restoreAll();
    assert.equal(gate1?.status, 'ok');
    assert.equal(gate2?.status, 'ok');
    assert.equal(witnessSweeps, 1, 'concurrent gates must share a single witness sweep');

    await (await shardPathOf(fxHealthy)).replace();
    countSweeps(fxHealthy.navigationRoot);
    assert.equal((await healthyReader.getIndexedAdjacency(healthyInput))?.status, 'ok');
    assert.equal((await getGraphNeighbors({ ...healthyQuery, navigationStore: healthyReader })).status, 'ok');
    t.mock.restoreAll();
    assert.equal(witnessSweeps, 0, 'validated residency must not sweep per request');

    // Damaged: a traversal started while the gate validation is in flight
    // joins that flight and abstains with it instead of serving residency.
    const fxDamaged = await createPublicationFixture(path.join(root, 'damaged'), 'pub-concurrent-damaged');
    const damagedInput = await writeSnapshot(fxDamaged);
    await writer.drainPendingSnapshotWrites();
    const damagedQuery = { ...damagedInput, symbolInstanceId: 'inst-alpha-a', direction: 'both' as const, depth: 1, allowedTypes: ['CALLS'] as RelationshipType[] };
    const damagedReader = new JsonNavigationStore({ persistentSnapshots: true });
    assert.equal((await getGraphNeighbors({ ...damagedQuery, navigationStore: damagedReader })).status, 'ok');
    await (await shardPathOf(fxDamaged)).replace();
    countSweeps(fxDamaged.navigationRoot);
    const gatePromise = damagedReader.getIndexedAdjacency(damagedInput);
    const traversalPromise = getGraphNeighbors({ ...damagedQuery, navigationStore: damagedReader });
    const [damagedGate, damagedTraversal] = await Promise.all([gatePromise, traversalPromise]);
    t.mock.restoreAll();
    assert.equal(damagedGate, undefined);
    assert.equal(damagedTraversal.status, 'incompatible');
    assert.equal(witnessSweeps, 1, 'concurrent traversal must join the gate sweep, not start another');
});
test('replacement during gate validation does not validate the superseding publication', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-nav-replacement-gate-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const fx1 = await createPublicationFixture(root, 'pub-replace-1', 'r1');
    const fx2 = await createPublicationFixture(root, 'pub-replace-2', 'r2');
    assert.equal(fx1.baseInput.normalizedRootPath, fx2.baseInput.normalizedRootPath);
    const input1 = { ...fx1.baseInput, expectedSymbolRegistryManifestHash: fx1.symbolManifestHash };
    const input2 = { ...fx2.baseInput, expectedSymbolRegistryManifestHash: fx2.symbolManifestHash };
    const writer = new JsonNavigationStore({ persistentSnapshots: true });
    for (const [fx, input] of [[fx1, input1], [fx2, input2]] as const) {
        assert.equal((await writer.getManifest(input)).status, 'ok');
        assert.equal((await writer.verifyRelationships({ ...input, expectedRelationshipManifestHash: fx.relationshipManifestHash })).status, 'ok');
        assert.equal((await writer.getRelationshipAdjacency(input)).status, 'ok');
    }
    await writer.drainPendingSnapshotWrites();

    const reader = new JsonNavigationStore({ persistentSnapshots: true });
    const query1 = { ...input1, symbolInstanceId: 'inst-r1-a', direction: 'both' as const, depth: 1, allowedTypes: ['CALLS'] as RelationshipType[] };
    const query2 = { ...input2, symbolInstanceId: 'inst-r2-a', direction: 'both' as const, depth: 1, allowedTypes: ['CALLS'] as RelationshipType[] };
    assert.equal((await getGraphNeighbors({ ...query1, navigationStore: reader })).status, 'ok');
    assert.equal(reader.hasResidentRelationshipAdjacency(input1), true);

    // Hold the pub1 validation sweep inside its directory listing, replace
    // the resident publication with pub2, then release the sweep.
    const origReaddir = fs.promises.readdir;
    let markSweepEntered!: () => void;
    const sweepEntered = new Promise<void>((resolve) => { markSweepEntered = resolve; });
    let releaseSweep!: () => void;
    const sweepGate = new Promise<void>((resolve) => { releaseSweep = resolve; });
    t.mock.method(fs.promises, 'readdir', (async (...args: unknown[]) => {
        if (String(args[0]) === fx1.navigationRoot) {
            markSweepEntered();
            await sweepGate;
        }
        return (origReaddir as (...a: unknown[]) => Promise<unknown>)(...args);
    }) as typeof fs.promises.readdir);
    try {
        const staleGate = reader.getIndexedAdjacency(input1);
        await sweepEntered;
        assert.equal((await getGraphNeighbors({ ...query2, navigationStore: reader })).status, 'ok');
        assert.equal(reader.hasResidentRelationshipAdjacency(input2), true);
        assert.equal(reader.hasResidentRelationshipAdjacency(input1), false);
        releaseSweep();
        assert.equal(await staleGate, undefined, 'a gate superseded during validation must abstain');
    } finally {
        t.mock.restoreAll();
    }

    // Damage pub2 only: pub1's completed sweep must not have validated it.
    const shard2 = await contribution(fx2.navigationRoot);
    const shardBytes2 = shard2.bytes;
    await shard2.replace();
    assert.equal(await reader.getIndexedAdjacency(input2), undefined);
    assert.equal((await reader.getRelationships(input2)).status, 'incompatible');
    await shard2.replace(shardBytes2);
});

test('multi-root eviction and mixed handoffs: validation stays with its own publication instance', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-nav-multi-root-gate-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const writer = new JsonNavigationStore({ persistentSnapshots: true });
    const writeSnapshot = async (fx: Awaited<ReturnType<typeof createPublicationFixture>>) => {
        const input = { ...fx.baseInput, expectedSymbolRegistryManifestHash: fx.symbolManifestHash };
        assert.equal((await writer.getManifest(input)).status, 'ok');
        assert.equal((await writer.verifyRelationships({ ...input, expectedRelationshipManifestHash: fx.relationshipManifestHash })).status, 'ok');
        assert.equal((await writer.getRelationshipAdjacency(input)).status, 'ok');
        return input;
    };
    const shardPathOf = (fx: Awaited<ReturnType<typeof createPublicationFixture>>) => {
        return contribution(fx.navigationRoot);
    };
    const queryFor = (input: { normalizedRootPath: string; publicationId: string; navigationRoot: string; expectedSymbolRegistryManifestHash: string }, label: string) => ({
        ...input,
        symbolInstanceId: `inst-${label}-a`,
        direction: 'both' as const,
        depth: 1,
        allowedTypes: ['CALLS'] as RelationshipType[],
    });

    // Mixed priming in one store: registry-only handoff for A, traversal
    // residency for B. Damaging A must fail A's gate without touching B.
    const fxMixedA = await createPublicationFixture(path.join(root, 'mixed-a'), 'pub-mixed-a', 'ea');
    const fxMixedB = await createPublicationFixture(path.join(root, 'mixed-b'), 'pub-mixed-b', 'eb');
    const mixedInputA = await writeSnapshot(fxMixedA);
    const mixedInputB = await writeSnapshot(fxMixedB);
    await writer.drainPendingSnapshotWrites();
    const mixed = new JsonNavigationStore({ persistentSnapshots: true });
    assert.equal((await mixed.getManifest(mixedInputA)).status, 'ok');
    assert.equal((await getGraphNeighbors({ ...queryFor(mixedInputB, 'eb'), navigationStore: mixed })).status, 'ok');
    await (await shardPathOf(fxMixedA)).replace();
    assert.equal(await mixed.getIndexedAdjacency(mixedInputA), undefined);
    assert.equal((await mixed.getIndexedAdjacency(mixedInputB))?.status, 'ok');
    assert.equal((await getGraphNeighbors({ ...queryFor(mixedInputB, 'eb'), navigationStore: mixed })).status, 'ok');
    assert.equal((await mixed.getRelationships(mixedInputA)).status, 'incompatible');

    // Eviction: with room for one adjacency, priming B releases A's resident
    // instance. Reopening A must go through the snapshot witness again; a
    // stale validated label for A must not resurrect it after damage.
    const fxEvictA = await createPublicationFixture(path.join(root, 'evict-a'), 'pub-evict-a', 'ea');
    const fxEvictB = await createPublicationFixture(path.join(root, 'evict-b'), 'pub-evict-b', 'eb');
    const evictInputA = await writeSnapshot(fxEvictA);
    const evictInputB = await writeSnapshot(fxEvictB);
    await writer.drainPendingSnapshotWrites();
    const evicting = new JsonNavigationStore({ persistentSnapshots: true, maxRelationshipAdjacencyRoots: 1 });
    assert.equal((await evicting.getIndexedAdjacency(evictInputA))?.status, 'ok');
    assert.equal((await getGraphNeighbors({ ...queryFor(evictInputB, 'eb'), navigationStore: evicting })).status, 'ok');
    assert.equal(evicting.hasResidentRelationshipAdjacency(evictInputA), false);
    assert.equal(evicting.hasResidentRelationshipAdjacency(evictInputB), true);
    await (await shardPathOf(fxEvictA)).replace();
    assert.equal(await evicting.getIndexedAdjacency(evictInputA), undefined);
    assert.equal((await evicting.getIndexedAdjacency(evictInputB))?.status, 'ok');
    assert.equal((await evicting.getRelationships(evictInputA)).status, 'incompatible');

    // A fresh store reopens the healthy root through its snapshot and
    // rejects the damaged root through the same witness.
    const reopened = new JsonNavigationStore({ persistentSnapshots: true });
    assert.equal((await reopened.getIndexedAdjacency(evictInputB))?.status, 'ok');
    assert.equal((await getGraphNeighbors({ ...queryFor(evictInputB, 'eb'), navigationStore: reopened })).status, 'ok');
    assert.equal(await reopened.getIndexedAdjacency(evictInputA), undefined);
});
test('witness mutation without content change: gate abstains and full fallback stays healthy', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-nav-witness-mutation-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const fx = await createPublicationFixture(root, 'pub-witness-mutation');
    const input = { ...fx.baseInput, expectedSymbolRegistryManifestHash: fx.symbolManifestHash };
    const writer = new JsonNavigationStore({ persistentSnapshots: true });
    assert.equal((await writer.getManifest(input)).status, 'ok');
    assert.equal((await writer.verifyRelationships({ ...input, expectedRelationshipManifestHash: fx.relationshipManifestHash })).status, 'ok');
    assert.equal((await writer.getRelationshipAdjacency(input)).status, 'ok');
    await writer.drainPendingSnapshotWrites();

    const query = { ...input, symbolInstanceId: 'inst-alpha-a', direction: 'both' as const, depth: 1, allowedTypes: ['CALLS'] as RelationshipType[] };
    const reader = new JsonNavigationStore({ persistentSnapshots: true });
    const healthyNeighbors = await getGraphNeighbors({ ...query, navigationStore: reader });
    assert.equal(healthyNeighbors.status, 'ok');
    assert.equal(reader.hasResidentRelationshipAdjacency(input), true);

    // Touch the pack's timestamps only: content and checksums still pass,
    // but the load-time witness no longer matches the directory.
    const touched = new Date(Date.now() + 60_000);
    fs.utimesSync(path.join(fx.navigationRoot, NAVIGATION_PACK), touched, touched);

    assert.equal(await reader.getIndexedAdjacency(input), undefined);
    const fallback = await reader.getRelationships(input);
    assert.equal(fallback.status, 'ok');
    if (fallback.status === 'ok') {
        const healthyFull = await new JsonNavigationStore({ persistentSnapshots: false }).getRelationships(input);
        assert.equal(healthyFull.status, 'ok');
        if (healthyFull.status === 'ok') assert.deepEqual(fallback.records, healthyFull.records);
    }
    // The successful fallback loaded the full records, so traversal now
    // serves that resident full state identically to the healthy reader.
    assert.deepEqual(await getGraphNeighbors({ ...query, navigationStore: reader }), healthyNeighbors);
});

test('chunked packSnapshot keeps the event loop responsive on a large synthetic registry', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-nav-pack-gap-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const fx = await createPublicationFixture(root, 'pub-pack-gap');
    const store = new JsonNavigationStore({ persistentSnapshots: false });
    const input = { ...fx.baseInput, expectedSymbolRegistryManifestHash: fx.symbolManifestHash };
    const reg = await store.getManifest(input);
    const verification = await store.verifyRelationships({ ...input, expectedRelationshipManifestHash: fx.relationshipManifestHash });
    const adjacency = await store.getRelationshipAdjacency(input);
    assert.equal(reg.status, 'ok');
    assert.equal(verification.status, 'ok');
    assert.equal(adjacency.status, 'ok');
    if (reg.status !== 'ok' || verification.status !== 'ok' || adjacency.status !== 'ok') return;
    const base = reg.registry.symbols[0]!;
    const edge = makeEdge(base.file, base.symbolInstanceId, base.symbolKey, base.symbolInstanceId, base.symbolKey);
    const symbolCount = 12_000;
    const symbols: SymbolRecord[] = Array.from({ length: symbolCount }, (_, i) => ({
        ...base,
        symbolInstanceId: `gap-inst-${i}`,
        symbolKey: `${base.file}::gap${i}`,
        name: `gapSymbol${i}`,
        qualifiedName: `gapSymbol${i}`,
    }));
    const registry = indexSortedSymbols(reg.registry.manifest, symbols);
    const edges: RelationshipRecord[] = Array.from({ length: symbolCount }, () => edge);
    const tamperedAdjacency = {
        ...adjacency,
        adjacency: { ...adjacency.adjacency, validatedRecordCount: symbolCount },
    };
    const shards = new Map([['src/a.ts', encodeShard(edges)]]);
    let maxGapMs = 0;
    let lastTick = performance.now();
    let stopped = false;
    const tick = () => {
        const now = performance.now();
        maxGapMs = Math.max(maxGapMs, now - lastTick);
        lastTick = now;
        if (!stopped) setImmediate(tick);
    };
    setImmediate(tick);
    const packed = await packSnapshot({ ...reg, registry }, verification, tamperedAdjacency, shards);
    stopped = true;
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(packed.symbols.offsets.length - 1, symbolCount);
    assert.ok(maxGapMs < 250, `event-loop gap during pack must stay bounded, saw ${maxGapMs.toFixed(1)}ms`);

    const controller = new AbortController();
    const spool = new SnapshotSpool(controller.signal);
    try {
        const streamed = await buildSnapshot({ ...reg, registry }, verification, tamperedAdjacency, shards, controller.signal, spool);
        const sections = encodeSnapshotSections(streamed);
        for (const section of [streamed.symbols.bytes, streamed.edges.bytes, streamed.claims, streamed.directory]) {
            assert.ok(!Buffer.isBuffer(section), 'payload sections must stay file-backed');
        }
        const chunks = sections.chunks.flatMap(section => [...sectionChunks(section)]);
        assert.ok(chunks.every(chunk => chunk.length <= 256 * 1024));
        assert.deepEqual(Buffer.concat(chunks), encodeSnapshot(packed));
        controller.abort();
        assert.throws(() => [...sectionChunks(streamed.symbols.bytes)], { name: 'AbortError' });
    } finally { spool.close(); }
});

test('packSnapshot rejects incomplete adjacency without publishing a snapshot', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-nav-pack-fail-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const fx = await createPublicationFixture(root, 'pub-pack-fail');
    const store = new JsonNavigationStore({ persistentSnapshots: false });
    const input = { ...fx.baseInput, expectedSymbolRegistryManifestHash: fx.symbolManifestHash };
    const reg = await store.getManifest(input);
    const verification = await store.verifyRelationships({ ...input, expectedRelationshipManifestHash: fx.relationshipManifestHash });
    const adjacency = await store.getRelationshipAdjacency(input);
    const relationships = await store.getRelationships(input);
    assert.equal(reg.status, 'ok');
    assert.equal(verification.status, 'ok');
    assert.equal(adjacency.status, 'ok');
    assert.equal(relationships.status, 'ok');
    if (reg.status !== 'ok' || verification.status !== 'ok' || adjacency.status !== 'ok' || relationships.status !== 'ok') return;
    const brokenAdjacency = {
        ...adjacency,
        adjacency: { ...adjacency.adjacency, validatedRecordCount: adjacency.adjacency.validatedRecordCount + 1 },
    };
    await assert.rejects(
        packSnapshot(reg, verification, brokenAdjacency, new Map([['src/a.ts', encodeShard(relationships.records)]])),
        /Incomplete navigation snapshot/,
    );
    // Through the publication writer the same mismatch fails closed instead
    // of publishing, and (outside strict background mode) returns false
    // rather than throwing into publication activation.
    const witness = await captureNavigationDirectoryWitness(fx.navigationRoot);
    assert.ok(witness);
    assert.equal(await writeNavigationSnapshot({
        ...fx.baseInput,
        initialWitness: witness,
        registry: reg,
        verification,
        adjacency: brokenAdjacency,
        edgeShards: new Map([['src/a.ts', encodeShard(relationships.records)]]),
    }), false);
});

function assertNoSnapshotTempFiles(generationDir: string): void {
    assert.deepEqual(
        fs.readdirSync(generationDir).filter((name) => name.startsWith('.navigation-snapshot.') && name.endsWith('.tmp')),
        [],
        'cancelled write must leave no temp files behind',
    );
}

async function assertPackedSnapshotFile(snapshotPath: string): Promise<void> {
    const pack = await NavigationPack.open(path.join(path.dirname(snapshotPath), 'navigation'));
    const payload = await pack.read(QUERY_INDEX).then(decodeSnapshot).finally(() => pack.file.close());
    assert.equal(Array.isArray(payload), false, 'payload must be the packed indexed snapshot, not a bare trio array');
    assert.ok(openSnapshotIndex(payload as never), 'packed payload must open as an index');
}

test('snapshot pack failure warns once per publication and fails closed', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-nav-warn-once-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const fx = await createPublicationFixture(root, 'pub-warn-once');
    const store = new JsonNavigationStore();
    const registry = await store.getManifest(fx.baseInput);
    assert.equal(registry.status, 'ok');
    if (registry.status !== 'ok') return;
    const relationships = await store.getRelationships({ ...fx.baseInput, expectedSymbolRegistryManifestHash: fx.symbolManifestHash });
    assert.equal(relationships.status, 'ok');
    if (relationships.status !== 'ok') return;
    const adjacencyState = await store.getRelationshipAdjacency({ ...fx.baseInput, expectedSymbolRegistryManifestHash: fx.symbolManifestHash });
    assert.equal(adjacencyState.status, 'ok');
    if (adjacencyState.status !== 'ok') return;
    const verification = {
        status: 'ok' as const,
        rootPath: relationships.rootPath,
        manifestHash: relationships.manifestHash,
        manifest: relationships.manifest,
    };
    const witness = await captureNavigationDirectoryWitness(fx.navigationRoot);
    assert.ok(witness);
    // An adjacency whose validated count disagrees with its shards makes
    // packSnapshot throw; the writer records it once per publication.
    const brokenAdjacency = {
        ...adjacencyState,
        adjacency: { ...adjacencyState.adjacency, validatedRecordCount: adjacencyState.adjacency.validatedRecordCount + 1 },
    };
    const warnings: string[] = [];
    t.mock.method(console, 'warn', ((...args: unknown[]) => {
        warnings.push(args.map((arg) => String(arg)).join(' '));
    }) as unknown as typeof console.warn);
    try {
        const writeBroken = () => writeNavigationSnapshot({
            ...fx.baseInput,
            initialWitness: witness,
            registry,
            verification,
            adjacency: brokenAdjacency,
            edgeShards: new Map([['src/a.ts', encodeShard(relationships.records)]]),
        });
        assert.equal(await writeBroken(), false);
        assert.equal(await writeBroken(), false);
        assert.equal(warnings.length, 1, 'unexpected pack failure warns once per publication');
        assert.match(warnings[0]!, /pub-warn-once/);
    } finally {
        t.mock.restoreAll();
    }
});

test('writeNavigationSnapshot with adjacency and edge shards packs and persists', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-nav-direct-write-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const fx = await createPublicationFixture(root, 'pub-direct-write');
    const store = new JsonNavigationStore({ persistentSnapshots: true });
    const registry = await store.getManifest(fx.baseInput);
    assert.equal(registry.status, 'ok');
    if (registry.status !== 'ok') return;
    const relationships = await store.getRelationships({ ...fx.baseInput, expectedSymbolRegistryManifestHash: fx.symbolManifestHash });
    assert.equal(relationships.status, 'ok');
    if (relationships.status !== 'ok') return;
    const adjacencyState = await store.getRelationshipAdjacency({ ...fx.baseInput, expectedSymbolRegistryManifestHash: fx.symbolManifestHash });
    assert.equal(adjacencyState.status, 'ok');
    if (adjacencyState.status !== 'ok') return;
    // Replace the publication-packed file so this direct write is the one
    // that publishes, then witness the unchanged directory.
    fs.rmSync(fx.snapshotPath, { force: true });
    const witness = await captureNavigationDirectoryWitness(fx.navigationRoot);
    assert.ok(witness);
    const verification = {
        status: 'ok' as const,
        rootPath: relationships.rootPath,
        manifestHash: relationships.manifestHash,
        manifest: relationships.manifest,
    };
    const wrote = await writeNavigationSnapshot({
        ...fx.baseInput,
        initialWitness: witness,
        registry,
        verification,
        adjacency: adjacencyState,
        edgeShards: new Map([['src/a.ts', encodeShard(relationships.records)]]),
    });
    assert.equal(wrote, true, 'direct write with adjacency and shards must persist');
    await assertPackedSnapshotFile(fx.snapshotPath);
    assert.ok(await readNavigationSnapshot(fx.baseInput), 'direct-write snapshot must verify');
});

test('transient witness capture failure fails closed once without poisoning indexed adjacency (P2-4)', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-nav-p2-witness-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const fx = await createPublicationFixture(root, 'pub-p2-witness');
    const input = { ...fx.baseInput, expectedSymbolRegistryManifestHash: fx.symbolManifestHash };
    const writer = new JsonNavigationStore({ persistentSnapshots: true });
    assert.equal((await writer.getManifest(fx.baseInput)).status, 'ok');
    assert.equal((await writer.verifyRelationships({
        ...input,
        expectedRelationshipManifestHash: fx.relationshipManifestHash,
    })).status, 'ok');
    assert.equal((await writer.getRelationshipAdjacency(input)).status, 'ok');
    await writer.drainPendingSnapshotWrites();
    assert.ok(await readNavigationSnapshot(fx.baseInput));

    const reader = new JsonNavigationStore({ persistentSnapshots: true });
    // Loads the snapshot handoff with its load-time witness still unvalidated.
    assert.equal((await reader.getManifest(fx.baseInput)).status, 'ok');
    // One transient witness-capture failure (readdir EMFILE -> capture
    // returns null): the gate must fail closed for this call...
    const origReaddir = fs.promises.readdir;
    t.mock.method(fs.promises, 'readdir', (async (...args: unknown[]) => {
        if (String(args[0]) === fx.navigationRoot) {
            throw Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' });
        }
        return (origReaddir as (...a: unknown[]) => Promise<unknown>)(...args);
    }) as typeof fs.promises.readdir);
    try {
        assert.equal(await reader.getIndexedAdjacency(input), undefined, 'transient capture failure must fail closed');
    } finally {
        t.mock.restoreAll();
    }
    // ...but must not permanently memoize the failure on this instance:
    // a retry re-captures the witness and validates successfully.
    assert.equal((await reader.getIndexedAdjacency(input))?.status, 'ok', 'retry must revalidate after transient failure');
    assert.equal((await reader.getIndexedAdjacency(input))?.status, 'ok');
});

test('strict background mode surfaces an unexpected pack failure instead of swallowing it', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-nav-strict-background-'));
    const previousStrict = process.env[SATORI_STRICT_BACKGROUND_ENV];
    t.after(() => {
        fs.rmSync(root, { recursive: true, force: true });
        clearBackgroundDiagnostics();
        if (previousStrict === undefined) delete process.env[SATORI_STRICT_BACKGROUND_ENV];
        else process.env[SATORI_STRICT_BACKGROUND_ENV] = previousStrict;
    });
    const fx = await createPublicationFixture(root, 'pub-strict-background');
    const store = new JsonNavigationStore();
    const registry = await store.getManifest(fx.baseInput);
    assert.equal(registry.status, 'ok');
    if (registry.status !== 'ok') return;
    const relationships = await store.getRelationships({ ...fx.baseInput, expectedSymbolRegistryManifestHash: fx.symbolManifestHash });
    assert.equal(relationships.status, 'ok');
    if (relationships.status !== 'ok') return;
    const adjacencyState = await store.getRelationshipAdjacency({ ...fx.baseInput, expectedSymbolRegistryManifestHash: fx.symbolManifestHash });
    assert.equal(adjacencyState.status, 'ok');
    if (adjacencyState.status !== 'ok') return;
    const verification = {
        status: 'ok' as const,
        rootPath: relationships.rootPath,
        manifestHash: relationships.manifestHash,
        manifest: relationships.manifest,
    };
    const witness = await captureNavigationDirectoryWitness(fx.navigationRoot);
    assert.ok(witness);
    const brokenAdjacency = {
        ...adjacencyState,
        adjacency: { ...adjacencyState.adjacency, validatedRecordCount: adjacencyState.adjacency.validatedRecordCount + 1 },
    };
    const writeBroken = () => writeNavigationSnapshot({
        ...fx.baseInput,
        initialWitness: witness,
        registry,
        verification,
        adjacency: brokenAdjacency,
        edgeShards: new Map([['src/a.ts', encodeShard(relationships.records)]]),
    });
    t.mock.method(console, 'warn', (() => undefined) as unknown as typeof console.warn);
    clearBackgroundDiagnostics();
    process.env[SATORI_STRICT_BACKGROUND_ENV] = '1';
    try {
        // The unexpected pack failure is recorded and then thrown in strict
        // mode, instead of being swallowed as a silent `false`.
        await assert.rejects(writeBroken(), /Incomplete navigation snapshot/, 'strict mode must surface the pack failure');
        const recorded = getBackgroundDiagnostics();
        assert.equal(recorded.length, 1, 'the strict failure is recorded before throwing');
        assert.equal(recorded[0]!.source, 'navigation.snapshot');
        assert.equal(recorded[0]!.key, 'pub-strict-background:payload');
        assert.match(recorded[0]!.error instanceof Error ? recorded[0]!.error.message : String(recorded[0]!.error), /Incomplete navigation snapshot/);
    } finally {
        delete process.env[SATORI_STRICT_BACKGROUND_ENV];
        clearBackgroundDiagnostics();
        t.mock.restoreAll();
    }
    // Without strict mode the same failure fails closed to `false`.
    assert.equal(await writeBroken(), false, 'non-strict mode preserves the graceful fail-closed behavior');
});

test('publication snapshot persistence failure throws in strict mode and is swallowed in non-strict mode', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-nav-strict-record-'));
    const previousStrict = process.env[SATORI_STRICT_BACKGROUND_ENV];
    t.after(() => {
        fs.rmSync(root, { recursive: true, force: true });
        clearBackgroundDiagnostics();
        if (previousStrict === undefined) delete process.env[SATORI_STRICT_BACKGROUND_ENV];
        else process.env[SATORI_STRICT_BACKGROUND_ENV] = previousStrict;
    });
    // Publication paths call this after a snapshot write throws: the failure
    // must reach the background sink and throw there in strict mode (never
    // swallowed, or strict mode is a no-op), while non-strict production
    // recording stays best-effort and never throws to the publication path.
    const sinkEntries: string[] = [];
    const restoreSink = setBackgroundErrorSink((entry) => { sinkEntries.push(`${entry.source}:${entry.key}`); });
    t.mock.method(console, 'warn', (() => undefined) as unknown as typeof console.warn);
    clearBackgroundDiagnostics();
    try {
        process.env[SATORI_STRICT_BACKGROUND_ENV] = '1';
        assert.throws(() => recordSnapshotPersistenceFailure(
            'pub-strict-record', 'stage-snapshot', new TypeError('pack boom'),
        ), /pack boom/, 'strict mode must surface the recorded snapshot failure');
        assert.deepEqual(sinkEntries, ['navigation.snapshot:pub-strict-record:stage-snapshot']);
        const recorded = getBackgroundDiagnostics();
        assert.equal(recorded.length, 1);
        assert.ok(recorded[0]!.error instanceof TypeError);
        delete process.env[SATORI_STRICT_BACKGROUND_ENV];
        assert.doesNotThrow(() => recordSnapshotPersistenceFailure(
            'pub-strict-record-2', 'sync-snapshot', new TypeError('pack boom again'),
        ));
    } finally {
        restoreSink();
        delete process.env[SATORI_STRICT_BACKGROUND_ENV];
        clearBackgroundDiagnostics();
        t.mock.restoreAll();
    }
});

test('no active background timers remain after drain', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-nav-timer-leak-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    // Reads never start tracked timers anymore; drain must leave nothing.
    const fxA = await createPublicationFixture(path.join(root, 'a'), 'pub-timer-a', 'ta');
    const fxB = await createPublicationFixture(path.join(root, 'b'), 'pub-timer-b', 'tb');
    for (const fx of [fxA, fxB]) {
        const input = { ...fx.baseInput, expectedSymbolRegistryManifestHash: fx.symbolManifestHash };
        const store = new JsonNavigationStore({ persistentSnapshots: true });
        assert.equal((await store.getManifest(fx.baseInput)).status, 'ok');
        assert.equal((await store.getRelationships(input)).status, 'ok');
        assert.equal(store.getPendingSnapshotWriteCount(), 0, 'reads must not start snapshot writes');
        await store.drainPendingSnapshotWrites();
        assertNoLeakedTimersForThisTest();
    }
});

/**
 * The timer registry is process-wide, and earlier tests in this file
 * intentionally abandon undrained stores. The drain guarantee proved here is scoped to
 * this test's own stores: no tracked timer labeled with either fixture
 * publication may remain active. (The guard itself is exercised globally
 * in background-diagnostics.test.ts.)
 */
function assertNoLeakedTimersForThisTest(): void {
    const leaked = getActiveBackgroundTimers().filter(
        (timer) => timer.label.includes('pub-timer-a') || timer.label.includes('pub-timer-b'),
    );
    assert.deepEqual(leaked, [], `no background timer from this test's stores may leak: ${JSON.stringify(leaked)}`);
}

/**
 * Stages a real publication through `stagePublicationNavigation` (the same
 * entry point full creation and delta sync use), so the snapshot on disk is
 * the one publication creation packed — not one a reader built.
 */
async function stagePublicationFixture(
    rootDir: string,
    publicationId: string,
    label = 'alpha',
    deltaReuse?: Parameters<typeof stagePublicationNavigation>[0]['deltaReuse'],
) {
    const repoRoot = path.join(rootDir, 'repo');
    fs.mkdirSync(repoRoot, { recursive: true });
    const generationDir = path.join(rootDir, 'state', 'generations', publicationId);
    const navigationRoot = path.join(generationDir, 'navigation');
    const symA = makeSymbol('src/a.ts', `${label}A`, `inst-${label}-a`, `ha-${label}`);
    const symB = makeSymbol('src/b.ts', `${label}B`, `inst-${label}-b`, `hb-${label}`);
    const symbols = [symA, symB];
    const records = [
        makeEdge(symA.file, symA.symbolInstanceId, symA.symbolKey, symB.symbolInstanceId, symB.symbolKey),
    ];
    const files = new Map<string, SymbolRegistryManifest['files'][number]>();
    for (const { file, fileHash, language } of symbols) {
        const entry = files.get(file);
        if (entry) entry.symbolCount += 1;
        else files.set(file, { path: file, hash: fileHash, language, symbolCount: 1, definitionStatus: 'definitions_present' });
    }
    const registry = buildSymbolRegistry({
        manifest: {
            schemaVersion: SYMBOL_REGISTRY_SCHEMA_VERSION,
            normalizedRootPath: repoRoot,
            rootFingerprint: `fp-${label}`,
            indexPolicyHash: 'a'.repeat(64),
            languageRouterVersion: 'router-v1',
            extractorVersion: 'extractor-v1',
            relationshipVersion: 'rel-v1',
            builtAt: new Date(0).toISOString(),
            files: [...files.values()],
        },
        symbols,
    });
    const analysisByFile = new Map(
        registry.manifest.files.map((file) => [file.path, { moduleBindings: [], callSites: [] }]),
    );
    const candidate = await stagePublicationNavigation({
        publicationId,
        navigationRoot,
        registry,
        records,
        analysisByFile,
        deltaReuse,
    });
    return {
        repoRoot,
        generationDir,
        navigationRoot,
        publicationId,
        candidate,
        registry,
        records,
        analysisByFile,
        symbolManifestHash: candidate.manifestHash,
        relationshipManifestHash: candidate.relationshipManifestHash,
        snapshotPath: resolveNavigationSnapshotPath(navigationRoot, publicationId)!,
        baseInput: {
            normalizedRootPath: repoRoot,
            publicationId,
            navigationRoot,
        },
    };
}

test('publication staging persists a packed snapshot that hits on first cold read with zero shard reads', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-nav-stage-hit-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const fx = await stagePublicationFixture(root, 'pub-stage-hit');
    assert.equal(fs.existsSync(fx.snapshotPath), true, 'full staging must pack the snapshot immediately');
    await assertPackedSnapshotFile(fx.snapshotPath);

    const reader = new JsonNavigationStore({ persistentSnapshots: true });
    const origReadFile = fs.promises.readFile;
    const sidecarReads: string[] = [];
    t.mock.method(fs.promises, 'readFile', (...args: Parameters<typeof fs.promises.readFile>) => {
        const target = String(args[0]);
        if (target.startsWith(fx.navigationRoot)) sidecarReads.push(target);
        return origReadFile(...args);
    });
    try {
        assert.equal((await reader.getManifest(fx.baseInput)).status, 'ok');
        assert.equal((await reader.verifyRelationships({
            ...fx.baseInput,
            expectedSymbolRegistryManifestHash: fx.symbolManifestHash,
            expectedRelationshipManifestHash: fx.relationshipManifestHash,
        })).status, 'ok');
        assert.equal((await reader.getRelationshipAdjacency({
            ...fx.baseInput,
            expectedSymbolRegistryManifestHash: fx.symbolManifestHash,
        })).status, 'ok');
        assert.equal((await reader.getIndexedAdjacency({
            ...fx.baseInput,
            expectedSymbolRegistryManifestHash: fx.symbolManifestHash,
        }))?.status, 'ok');
    } finally {
        t.mock.restoreAll();
    }
    assert.deepEqual(sidecarReads, [], 'first cold read must be served by the publication snapshot, not the shards');
    assert.equal(reader.getPendingSnapshotWriteCount(), 0);
    assert.ok(await readNavigationSnapshot(fx.baseInput));
});

test('delta index survives parent collection and validates on a fresh store', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-nav-delta-gc-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const base = await stagePublicationFixture(root, 'pub-delta-base');
    const next = await stagePublicationFixture(root, 'pub-delta-next', 'alpha', {
        basePublicationId: base.publicationId,
        baseNavigationRoot: base.navigationRoot,
        symbolFilesToRewrite: [],
        relationshipFilesToRewrite: [],
    });
    assert.equal(fs.existsSync(next.snapshotPath), false, 'delta receipt is deferred');

    // Bind the existing index without recoding a single row. The parent
    // can be collected after this point without changing the child witness.
    const packPath = path.join(next.navigationRoot, NAVIGATION_PACK);
    assert.notEqual(fs.statSync(packPath).ino, fs.statSync(path.join(base.navigationRoot, NAVIGATION_PACK)).ino);
    assert.equal(await writeNavigationReceipt({
        ...next.baseInput,
        symbolRegistryManifestHash: next.symbolManifestHash,
        relationshipManifestHash: next.relationshipManifestHash,
    }), true);
    const beforeGc = await readNavigationSnapshot(next.baseInput);
    assert.ok(beforeGc);
    const preGcWitness = await captureNavigationDirectoryWitness(next.navigationRoot);
    assert.ok(preGcWitness);
    fs.rmSync(base.generationDir, { recursive: true, force: true });
    assert.deepEqual((await readNavigationSnapshot(next.baseInput))?.header, beforeGc.header);

    const slow = new JsonNavigationStore({ persistentSnapshots: false });
    const registry = await slow.getManifest(next.baseInput);
    const verification = await slow.verifyRelationships({
        ...next.baseInput,
        expectedSymbolRegistryManifestHash: next.symbolManifestHash,
        expectedRelationshipManifestHash: next.relationshipManifestHash,
    });
    const adjacency = await slow.getRelationshipAdjacency({
        ...next.baseInput,
        expectedSymbolRegistryManifestHash: next.symbolManifestHash,
    });
    assert.equal(registry.status, 'ok');
    assert.equal(verification.status, 'ok');
    assert.equal(adjacency.status, 'ok');
    if (registry.status !== 'ok' || verification.status !== 'ok' || adjacency.status !== 'ok') return;
    assert.equal(await writeNavigationSnapshot({
        ...next.baseInput,
        initialWitness: preGcWitness,
        registry,
        verification,
        adjacency,
        edgeShards: new Map([['src/a.ts', encodeShard(next.records)]]),
    }), true, 'pre-GC witness remains valid after collection');
    assert.ok(await readNavigationSnapshot(next.baseInput));

    // An explicit private rebuild from resident data also yields a readable index.
    assert.equal(await writePublicationNavigationSnapshot({
        publicationId: next.publicationId,
        navigationRoot: next.navigationRoot,
        normalizedRootPath: next.candidate.normalizedRootPath,
        symbolRegistryManifestHash: next.candidate.manifestHash,
        symbolManifest: next.candidate.manifest,
        registry: next.registry,
        records: next.records,
        analysisByFile: next.analysisByFile,
        relationshipManifestHash: next.candidate.relationshipManifestHash,
        relationshipManifest: next.candidate.relationshipManifest,
    }), true);
    assert.ok(await readNavigationSnapshot(next.baseInput));

    const reader = new JsonNavigationStore({ persistentSnapshots: true });
    const indexed = await reader.getIndexedAdjacency({
        ...next.baseInput,
        expectedSymbolRegistryManifestHash: next.symbolManifestHash,
    });
    assert.equal(indexed?.status, 'ok');
    assert.equal(indexed?.manifestHash, next.relationshipManifestHash);
});

test('snapshot persistence failure during staging never fails the publication', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-nav-stage-best-effort-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const origOpen = fs.promises.open;
    t.mock.method(fs.promises, 'open', (async (...args: unknown[]) => {
        if (String(args[0]).includes(NAVIGATION_SNAPSHOT_FILE_NAME)) {
            throw Object.assign(new Error('injected snapshot temp open failure'), { code: 'EACCES' });
        }
        return (origOpen as (...a: unknown[]) => Promise<unknown>)(...args);
    }) as typeof fs.promises.open);
    let fx: Awaited<ReturnType<typeof stagePublicationFixture>>;
    try {
        fx = await stagePublicationFixture(root, 'pub-stage-best-effort');
    } finally {
        t.mock.restoreAll();
    }
    assert.equal(fx.candidate.publicationId, 'pub-stage-best-effort');
    assert.equal(fs.existsSync(fx.snapshotPath), false, 'failed pack must leave no snapshot');
    assertNoSnapshotTempFiles(fx.generationDir);
    // The sidecars are authoritative and intact: a cold reader without
    // snapshots serves the publication normally.
    const slow = new JsonNavigationStore({ persistentSnapshots: false });
    assert.equal((await slow.getManifest(fx.baseInput)).status, 'ok');
    assert.equal((await slow.verifyRelationships({
        ...fx.baseInput,
        expectedSymbolRegistryManifestHash: fx.symbolManifestHash,
        expectedRelationshipManifestHash: fx.relationshipManifestHash,
    })).status, 'ok');
    assert.equal((await slow.getRelationshipAdjacency({
        ...fx.baseInput,
        expectedSymbolRegistryManifestHash: fx.symbolManifestHash,
    })).status, 'ok');
});

test('discarding a staged publication removes its navigation directory and snapshot', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-nav-discard-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const fx = await stagePublicationFixture(root, 'pub-discard');
    assert.equal(fs.existsSync(fx.navigationRoot), true);
    assert.equal(fs.existsSync(fx.snapshotPath), true, 'staged publication must carry its packed snapshot');
    await discardPublicationNavigation(fx.candidate);
    assert.equal(fs.existsSync(fx.navigationRoot), false);
    assert.equal(fs.existsSync(fx.snapshotPath), false, 'discard must retire the sibling snapshot too');
});

test('truncated index lengths and non-finite navigation values are rejected', () => {
    assert.throws(() => decodeSnapshot(Buffer.alloc(27)), SyntaxError);
    assert.throws(() => encodeShard([{ weight: Infinity } as unknown as RelationshipRecord]), /Non-finite/);
    const { edges } = encodeShard([{ weight: -0 } as unknown as RelationshipRecord]);
    assert.ok(Object.is(JSON.parse(edges[0].bytes.toString()).weight, -0));
});

test('query index fork preserves packed bytes while shifting retained rows and merging postings', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-fork-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const symbols = [
        { ...makeSymbol('src/a.ts', 'alphaA', 'inst-a', 'ha'), parentKey: 'old-parent', extractorVersion: 'extractor-v0' },
        makeSymbol('src/b.ts', 'alphaB', 'inst-b', 'hb'),
        { ...makeSymbol('src/c.ts', 'alphaC', 'inst-c', 'hc'), extractorVersion: 'extractor-v2' },
    ];
    const fx = await writePublicationFixture(root, 'fork-index', 'alpha', symbols, []);
    const store = new JsonNavigationStore({ persistentSnapshots: false });
    const input = { ...fx.baseInput, expectedSymbolRegistryManifestHash: fx.symbolManifestHash };
    const reg = await store.getManifest(input);
    const verification = await store.verifyRelationships({ ...input, expectedRelationshipManifestHash: fx.relationshipManifestHash });
    const adjacency = await store.getRelationshipAdjacency(input);
    assert.equal(reg.status, 'ok');
    assert.equal(verification.status, 'ok');
    assert.equal(adjacency.status, 'ok');
    const [a, b, c] = reg.registry.symbols;
    const importEdge = (source: SymbolRecord, target: SymbolRecord): RelationshipRecord => ({
        ...makeEdge(source.file, source.symbolInstanceId, source.symbolKey, target.symbolInstanceId, target.symbolKey),
        type: 'IMPORTS',
    });
    const shardA = encodeShard([importEdge(a, c)], ['shared', 'd\0cbm:a']);
    const shardC = encodeShard([importEdge(c, a)], ['shared', 'd\0cbm:c']);
    const graph = { ...adjacency, manifest: { ...adjacency.manifest, files: adjacency.manifest.files.map(f =>
        ({ ...f, relationshipCount: 1 })) }, adjacency: { ...adjacency.adjacency, recordCount: 3, validatedRecordCount: 3 } };
    const parent = await packSnapshot(reg, verification, graph, new Map([
        [a.file, shardA], [b.file, encodeShard([importEdge(b, a)], ['old', 'd\0cbm:old-b'])], [c.file, shardC],
    ]));
    // The worker gets independent copies, even when the parent holds slices
    // of one serialization. Posting them must not detach the retained rows.
    const storedParent = decodeSnapshot(encodeSnapshot(parent));
    const { index, transfer } = prepareWorkerSymbolIndex(storedParent);
    const delivered = structuredClone(index, { transfer });
    assert.equal(index.symbols.bytes.byteLength, 0);
    assert.equal(index.directory.byteLength, 0);
    assert.equal(delivered.symbols.bytes.buffer.byteLength, parent.symbols.bytes.length);
    assert.equal(delivered.directory.buffer.byteLength, parent.directory.length);
    assert.deepEqual(Buffer.from(delivered.symbols.bytes), storedParent.symbols.bytes);
    assert.deepEqual(Buffer.from(delivered.directory), storedParent.directory);

    const added = makeSymbol(b.file, 'alpha雪', '🧪', 'new');
    const manifest = { ...reg.registry.manifest, files: reg.registry.manifest.files.map(f =>
        f.path === b.file ? { ...f, symbolCount: 2 } : f) };
    const replacement = buildSymbolRegistry({ manifest, symbols: [b, added] });
    const full = buildSymbolRegistry({ manifest, symbols: [a, b, added, c] });
    const shardB = encodeShard([importEdge(added, c)], ['shared', 'd\0cbm:new-b']);
    const expected = await packSnapshot({ ...reg, registry: full }, verification, graph, new Map([
        [a.file, shardA], [b.file, shardB], [c.file, shardC],
    ]));
    indexForks.set(replacement, { parent: storedParent, changed: new Set([b.file]), retained: new Map([[a.file, []], [c.file, []]]),
        replacement, removedExact: 1 });
    const actual = await packSnapshot({ ...reg, registry: replacement }, verification, graph, new Map([[b.file, shardB]]));
    assert.deepEqual(actual.semanticKeys, expected.semanticKeys);
    assert.deepEqual([...actual.importersByFile], [...expected.importersByFile]);
    assert.deepEqual(encodeSnapshot(actual), encodeSnapshot(expected));

    const oldShardB = encodeShard([importEdge(b, a)], ['old', 'd\0cbm:old-b']);
    const sameShape = makeSymbol(a.file, a.name, a.symbolInstanceId, a.fileHash);
    const newShape = { ...sameShape, exported: undefined, extractorVersion: 'extractor-v2' };
    const oldVersionSameShape = { ...sameShape, extractorVersion: a.extractorVersion };
    for (const first of [sameShape, newShape, oldVersionSameShape]) {
        // Remove the sole use of a shape, or introduce a new shape before all
        // retained ones. The bytes must match a full repack even if the common
        // extractor version changes with the first row.
        const local = buildSymbolRegistry({ manifest: reg.registry.manifest, symbols: [first] });
        const rebuilt = buildSymbolRegistry({ manifest: reg.registry.manifest, symbols: [first, b, c] });
        const complete = await packSnapshot({ ...reg, registry: rebuilt }, verification, graph, new Map([
            [a.file, shardA], [b.file, oldShardB], [c.file, shardC],
        ]));
        indexForks.set(local, { parent: storedParent, changed: new Set([a.file]),
            retained: new Map([[b.file, []], [c.file, []]]), replacement: local, removedExact: 1 });
        const delta = await packSnapshot({ ...reg, registry: local }, verification, graph, new Map([[a.file, shardA]]));
        assert.equal(delta.symbols.extractorVersion, first.extractorVersion);
        assert.deepEqual(delta.symbols.shapes, complete.symbols.shapes);
        assert.deepEqual(encodeSnapshot(delta), encodeSnapshot(complete));
    }
});
