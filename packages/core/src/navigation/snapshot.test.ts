import { encodeShard, packSnapshot } from './snapshot-writer';
import { rankSymbolMetadataBm25 } from './metadata';
import { openSnapshotIndex, type PackedSnapshot, lookupStructuralEdges, registryLookupView, selectSnapshotEdges, snapshotEdges, snapshotSymbols } from './snapshot-index';
import { getGraphNeighbors, getRelationshipsForSymbol } from './query';
import { traceRelationshipPath } from './trace-path';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import v8 from 'node:v8';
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
    generateNavigationSnapshotPayloadInWorker,
    runSnapshotPayloadWorker,
    readNavigationSnapshot,
    type SnapshotPayloadWorkerLike,
    resolveNavigationSnapshotPath,
    writeNavigationSnapshot,
} from './snapshot';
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
    return {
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

    const activityCounts: number[] = [];
    const writerStore = new JsonNavigationStore({
        persistentSnapshots: true,
        onSnapshotActivityChanged: () => activityCounts.push(writerStore.getPendingSnapshotWriteCount()),
    });
    const slowStore = new JsonNavigationStore({ persistentSnapshots: false });

    const coldReg = await writerStore.getManifest(fx.baseInput);
    assert.equal(coldReg.status, 'ok');
    const coldVer = await writerStore.verifyRelationships({
        ...fx.baseInput,
        expectedSymbolRegistryManifestHash: fx.symbolManifestHash,
        expectedRelationshipManifestHash: fx.relationshipManifestHash,
    });
    assert.equal(coldVer.status, 'ok');
    const coldAdj = await writerStore.getRelationshipAdjacency({
        ...fx.baseInput,
        expectedSymbolRegistryManifestHash: fx.symbolManifestHash,
    });
    assert.equal(coldAdj.status, 'ok');

    await writerStore.drainPendingSnapshotWrites();
    assert.equal(writerStore.getPendingSnapshotWriteCount(), 0);
    assert.ok(activityCounts.includes(1), 'activity callback must fire while snapshot write is in flight');
    assert.equal(activityCounts[activityCounts.length - 1], 0);
    assert.equal(fs.existsSync(fx.snapshotPath), true);
    assert.equal(path.basename(fx.snapshotPath), NAVIGATION_SNAPSHOT_FILE_NAME);
    assert.equal(fs.readdirSync(fx.generationDir).filter((name) => name.endsWith('.tmp')).length, 0);

    // Cold wake on a fresh store reads the snapshot without reading any sidecar shard files.
    const wakeStore = new JsonNavigationStore({ persistentSnapshots: true });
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
    const relByFile = path.join(fx.navigationRoot, 'relationships', 'by-file');
    const shardPath = path.join(relByFile, fs.readdirSync(relByFile)[0]!);
    const originalBytes = fs.readFileSync(shardPath);
    const originalStat = fs.statSync(shardPath);
    const flipped = Buffer.from(originalBytes);
    flipped[0] = flipped[0]! ^ 0x01;
    fs.writeFileSync(shardPath, flipped);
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

    // Restore original shard and rebuild fresh snapshot for remaining checks.
    fs.writeFileSync(shardPath, originalBytes);
    const rebuild = new JsonNavigationStore({ persistentSnapshots: true });
    await rebuild.getManifest(fx.baseInput);
    await rebuild.verifyRelationships({
        ...fx.baseInput,
        expectedSymbolRegistryManifestHash: fx.symbolManifestHash,
        expectedRelationshipManifestHash: fx.relationshipManifestHash,
    });
    await rebuild.getRelationshipAdjacency({
        ...fx.baseInput,
        expectedSymbolRegistryManifestHash: fx.symbolManifestHash,
    });
    await rebuild.drainPendingSnapshotWrites();
    assert.ok(await readNavigationSnapshot(fx.baseInput));

    // 3. Extra file inside navigation/ invalidates witness.
    const extraPath = path.join(fx.navigationRoot, 'unexpected.json');
    fs.writeFileSync(extraPath, '{}');
    assert.equal(await readNavigationSnapshot(fx.baseInput), null);
    fs.unlinkSync(extraPath);
    assert.ok(await readNavigationSnapshot(fx.baseInput));

    // 4. Corrupting snapshot bytes falls back cleanly and self-heals on full cold read.
    const validSnapshotBytes = fs.readFileSync(fx.snapshotPath);
    const brokenSnapshot = Buffer.from(validSnapshotBytes);
    brokenSnapshot[brokenSnapshot.length - 1] = brokenSnapshot[brokenSnapshot.length - 1]! ^ 0xff;
    fs.writeFileSync(fx.snapshotPath, brokenSnapshot);
    assert.equal(await readNavigationSnapshot(fx.baseInput), null);

    const healStore = new JsonNavigationStore({ persistentSnapshots: true });
    assert.equal((await healStore.getManifest(fx.baseInput)).status, 'ok');
    assert.equal((await healStore.verifyRelationships({
        ...fx.baseInput,
        expectedSymbolRegistryManifestHash: fx.symbolManifestHash,
        expectedRelationshipManifestHash: fx.relationshipManifestHash,
    })).status, 'ok');
    assert.equal((await healStore.getRelationshipAdjacency({
        ...fx.baseInput,
        expectedSymbolRegistryManifestHash: fx.symbolManifestHash,
    })).status, 'ok');
    await healStore.drainPendingSnapshotWrites();
    assert.ok(await readNavigationSnapshot(fx.baseInput), 'corrupted snapshot must self-heal after valid cold read');

    // 5. V8 version mismatch in header rejects snapshot cleanly.
    const healedBytes = fs.readFileSync(fx.snapshotPath);
    const headerLen = healedBytes.readUInt32LE(8);
    const header = JSON.parse(healedBytes.subarray(12, 12 + headerLen).toString('utf8')) as Record<string, unknown>;
    header.v8Version = '0.0.0-mismatch';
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

test('retiring shared shards during a cold read rebuilds from a fresh witness', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-nav-retire-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const fx = await createPublicationFixture(root, 'pub-retire');
    const folder = path.join(fx.navigationRoot, 'symbols', 'by-file');
    const shared = path.join(root, 'previous-shard');
    fs.linkSync(path.join(folder, fs.readdirSync(folder)[0]!), shared);
    const store = new JsonNavigationStore({ persistentSnapshots: true });
    const input = { ...fx.baseInput, expectedSymbolRegistryManifestHash: fx.symbolManifestHash };
    await store.getManifest(input);
    fs.unlinkSync(shared);
    await store.verifyRelationships({ ...input, expectedRelationshipManifestHash: fx.relationshipManifestHash });
    await store.getRelationshipAdjacency(input);
    await store.drainPendingSnapshotWrites();
    assert(await readNavigationSnapshot(input));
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
    for (const row of records) {
        const actual = view.symbolsByInstanceId.get(row.symbolInstanceId)!;
        assert.deepEqual(actual, row);
        assert.deepEqual(Object.keys(actual), Object.keys(row));
    }
    assert.deepEqual(view.symbols, records);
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

    const shardDir = path.join(fx.navigationRoot, 'relationships', 'by-file');
    const shardNames = fs.readdirSync(shardDir);
    assert.ok(shardNames.length > 0);
    const shardPath = path.join(shardDir, shardNames[0]!);
    const shardBytes = fs.readFileSync(shardPath);

    // Missing shard: snapshot witness rejection makes the indexed gate
    // abstain; the fallback reports the same status as the compatibility reader.
    fs.unlinkSync(shardPath);
    const missingReader = new JsonNavigationStore({ persistentSnapshots: true });
    assert.equal(await missingReader.getIndexedAdjacency(input), undefined);
    const missingGate = await missingReader.getRelationships(input);
    const missingCompat = await new JsonNavigationStore({ persistentSnapshots: false }).getCompatibilityState(input);
    assert.equal(missingGate.status, 'incompatible');
    assert.equal(missingCompat.relationships.status, missingGate.status);

    // Corrupt shard (same size, flipped byte): same witness rejection and status.
    const corrupted = Buffer.from(shardBytes);
    corrupted[0] = corrupted[0]! ^ 0xff;
    fs.writeFileSync(shardPath, corrupted);
    const corruptReader = new JsonNavigationStore({ persistentSnapshots: true });
    assert.equal(await corruptReader.getIndexedAdjacency(input), undefined);
    const corruptGate = await corruptReader.getRelationships(input);
    const corruptCompat = await new JsonNavigationStore({ persistentSnapshots: false }).getCompatibilityState(input);
    assert.equal(corruptGate.status, 'incompatible');
    assert.equal(corruptCompat.relationships.status, corruptGate.status);
    fs.writeFileSync(shardPath, shardBytes);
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
    const shardDir = path.join(fx.navigationRoot, 'relationships', 'by-file');
    const shardNames = fs.readdirSync(shardDir);
    assert.ok(shardNames.length > 0);
    const shardPath = path.join(shardDir, shardNames[0]!);
    const shardBytes = fs.readFileSync(shardPath);
    fs.unlinkSync(shardPath);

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
    fs.writeFileSync(shardPath, shardBytes);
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

    const shardDir = path.join(fx.navigationRoot, 'relationships', 'by-file');
    const shardNames = fs.readdirSync(shardDir);
    assert.ok(shardNames.length > 0);
    const shardPath = path.join(shardDir, shardNames[0]!);
    const shardBytes = fs.readFileSync(shardPath);
    fs.unlinkSync(shardPath);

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
    fs.writeFileSync(shardPath, shardBytes);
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
        const shardDir = path.join(fx.navigationRoot, 'relationships', 'by-file');
        const shardPath = path.join(shardDir, fs.readdirSync(shardDir)[0]!);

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
        fs.unlinkSync(shardPath);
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

        const shardDir = path.join(fx.navigationRoot, 'relationships', 'by-file');
        const shardPath = path.join(shardDir, fs.readdirSync(shardDir)[0]!);
        const shardBytes = fs.readFileSync(shardPath);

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
            fs.unlinkSync(shardPath);
        } else {
            const corrupted = Buffer.from(shardBytes);
            corrupted[0] = corrupted[0]! ^ 0xff;
            fs.writeFileSync(shardPath, corrupted);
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
        const shardDir = path.join(fx.navigationRoot, 'relationships', 'by-file');
        return path.join(shardDir, fs.readdirSync(shardDir)[0]!);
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

    fs.unlinkSync(shardPathOf(fxHealthy));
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
    fs.unlinkSync(shardPathOf(fxDamaged));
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
    const shardDir2 = path.join(fx2.navigationRoot, 'relationships', 'by-file');
    const shardPath2 = path.join(shardDir2, fs.readdirSync(shardDir2)[0]!);
    const shardBytes2 = fs.readFileSync(shardPath2);
    fs.unlinkSync(shardPath2);
    assert.equal(await reader.getIndexedAdjacency(input2), undefined);
    assert.equal((await reader.getRelationships(input2)).status, 'incompatible');
    fs.writeFileSync(shardPath2, shardBytes2);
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
        const shardDir = path.join(fx.navigationRoot, 'relationships', 'by-file');
        return path.join(shardDir, fs.readdirSync(shardDir)[0]!);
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
    fs.unlinkSync(shardPathOf(fxMixedA));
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
    fs.unlinkSync(shardPathOf(fxEvictA));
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
test('full relationship load completes the cold snapshot build for later indexed reads', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-nav-fullload-snapshot-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const fx = await createPublicationFixture(root, 'pub-fullload-snapshot');
    const input = { ...fx.baseInput, expectedSymbolRegistryManifestHash: fx.symbolManifestHash };

    // A fresh persistent reader whose only relationship access is the full
    // load (the navigation fallback when no snapshot exists) must still
    // complete the cold-build trio so a snapshot is persisted for later
    // fresh processes; otherwise every cold traversal re-reads all shards.
    const reader = new JsonNavigationStore({ persistentSnapshots: true });
    assert.equal((await reader.getManifest(fx.baseInput)).status, 'ok');
    const full = await reader.getRelationships(input);
    assert.equal(full.status, 'ok');
    await reader.drainPendingSnapshotWrites();
    assert.equal(fs.existsSync(fx.snapshotPath), true, 'full load must persist a snapshot');
    assert.ok(await readNavigationSnapshot(fx.baseInput));

    const indexedReader = new JsonNavigationStore({ persistentSnapshots: true });
    const indexed = await indexedReader.getIndexedAdjacency(input);
    assert.equal(indexed?.status, 'ok');
    assert.equal(indexed?.manifestHash, fx.relationshipManifestHash);
    if (full.status === 'ok' && indexed?.status === 'ok') {
        const byJson = (records: readonly RelationshipRecord[]) => [...records].sort((a, b) => {
            const x = JSON.stringify(a); const y = JSON.stringify(b);
            return x < y ? -1 : x > y ? 1 : 0;
        });
        assert.deepEqual(
            byJson(selectSnapshotEdges(indexed.adjacency, 'inst-alpha-a') ?? []),
            byJson(full.records.filter((r) => r.sourceInstanceId === 'inst-alpha-a')));
        assert.deepEqual(
            byJson(selectSnapshotEdges(indexed.adjacency, undefined, 'inst-alpha-b') ?? []),
            byJson(full.records.filter((r) => r.targetInstanceId === 'inst-alpha-b')));
    }
    const query = { ...input, symbolInstanceId: 'inst-alpha-a', direction: 'both' as const, depth: 1, allowedTypes: ['CALLS'] as RelationshipType[] };
    assert.deepEqual(
        await getGraphNeighbors({ ...query, navigationStore: indexedReader }),
        await getGraphNeighbors({ ...query, navigationStore: new JsonNavigationStore({ persistentSnapshots: false }) }));

    // Mutation: a timestamp-only shard change breaks the persisted witness,
    // so a fresh gate abstains while the full fallback stays healthy.
    const shardDir = path.join(fx.navigationRoot, 'relationships', 'by-file');
    const shardPath = path.join(shardDir, fs.readdirSync(shardDir)[0]!);
    const touched = new Date(Date.now() + 60_000);
    fs.utimesSync(shardPath, touched, touched);
    const damaged = new JsonNavigationStore({ persistentSnapshots: true });
    assert.equal(await damaged.getIndexedAdjacency(input), undefined);
    assert.equal((await damaged.getRelationships(input)).status, 'ok');
    await damaged.drainPendingSnapshotWrites();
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

    // Touch one shard's timestamps only: content and checksums still pass,
    // but the load-time witness no longer matches the directory.
    const shardDir = path.join(fx.navigationRoot, 'relationships', 'by-file');
    const shardPath = path.join(shardDir, fs.readdirSync(shardDir)[0]!);
    const touched = new Date(Date.now() + 60_000);
    fs.utimesSync(shardPath, touched, touched);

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

test('drain wakes a deferred cold completion immediately instead of sleeping out the deferral', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-nav-drain-wake-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const fx = await createPublicationFixture(root, 'pub-drain-wake');
    const input = { ...fx.baseInput, expectedSymbolRegistryManifestHash: fx.symbolManifestHash };
    const store = new JsonNavigationStore({ persistentSnapshots: true });
    // A relationships-only load schedules the deferred completion; the
    // registry load completes the trio it publishes on wake.
    assert.equal((await store.getRelationships(input)).status, 'ok');
    assert.equal(store.getPendingSnapshotWriteCount(), 1, 'deferred completion must be tracked');
    assert.equal((await store.getManifest(fx.baseInput)).status, 'ok');
    const startedAt = performance.now();
    await store.drainPendingSnapshotWrites();
    const elapsedMs = performance.now() - startedAt;
    assert.ok(elapsedMs < 750, `drain must wake the completion well below the 1s deferral, took ${elapsedMs.toFixed(0)}ms`);
    assert.equal(store.getPendingSnapshotWriteCount(), 0);
    assert.equal(fs.existsSync(fx.snapshotPath), true, 'woken completion must finish the snapshot write during drain');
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
});

test('worker payload generation matches chunked main-thread packing', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-nav-worker-equiv-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const fx = await createPublicationFixture(root, 'pub-worker-equiv');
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
    const mainBytes = v8.serialize(await packSnapshot(reg, verification, adjacency,
        new Map([['src/a.ts', encodeShard(relationships.records)]])));
    const workerBytes = await generateNavigationSnapshotPayloadInWorker({
        ...fx.baseInput,
        symbolRegistryManifestHash: fx.symbolManifestHash,
        relationshipManifestHash: fx.relationshipManifestHash,
        packed: true,
    });
    // Byte equality is not the contract: v8.serialize encodes small
    // integers as SMI or double depending on the producing process's
    // object-shape history. The reader-visible contents must match.
    const workerPacked = v8.deserialize(workerBytes) as Awaited<ReturnType<typeof packSnapshot>>;
    const mainPacked = v8.deserialize(mainBytes) as Awaited<ReturnType<typeof packSnapshot>>;
    assert.deepEqual(workerPacked.registry, mainPacked.registry);
    assert.deepEqual(workerPacked.verification, mainPacked.verification);
    assert.deepEqual(workerPacked.adjacency, mainPacked.adjacency);
    assert.deepEqual(workerPacked.importersByFile, mainPacked.importersByFile);
    assert.equal(workerPacked.symbols.bytes.equals(mainPacked.symbols.bytes), true);
    assert.deepEqual(workerPacked.symbols.offsets, mainPacked.symbols.offsets);
    assert.equal(workerPacked.claims.equals(mainPacked.claims), true);
    assert.equal(workerPacked.directory.equals(mainPacked.directory), true);
    const decodeEdges = (packed: typeof workerPacked) => {
        const edges: unknown[] = [];
        for (let i = 0; i + 1 < packed.edges.offsets.length; i++) {
            edges.push(v8.deserialize(packed.edges.bytes.subarray(packed.edges.offsets[i], packed.edges.offsets[i + 1])));
        }
        return edges;
    };
    assert.deepEqual(decodeEdges(workerPacked), decodeEdges(mainPacked));
});

test('eviction and reload of relationships dedups to one deferred completion and one write', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-nav-dedup-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const fxA = await createPublicationFixture(root, 'pub-dedup-a', 'alpha');
    const fxB = await createPublicationFixture(root, 'pub-dedup-b', 'beta');
    const store = new JsonNavigationStore({ persistentSnapshots: true });
    const inputA = { ...fxA.baseInput, expectedSymbolRegistryManifestHash: fxA.symbolManifestHash };
    const inputB = { ...fxB.baseInput, expectedSymbolRegistryManifestHash: fxB.symbolManifestHash };
    assert.equal((await store.getRelationships(inputA)).status, 'ok');
    assert.equal(store.getPendingSnapshotWriteCount(), 1);
    // Loading the other publication for the same root evicts A; reloading
    // A runs the relationships loader again inside the deferral window.
    assert.equal((await store.getRelationships(inputB)).status, 'ok');
    assert.equal(store.getPendingSnapshotWriteCount(), 2);
    assert.equal((await store.getRelationships(inputA)).status, 'ok');
    assert.equal(store.getPendingSnapshotWriteCount(), 2, 'reload must dedup against the still-sleeping A completion');
    assert.equal((await store.getManifest(fxA.baseInput)).status, 'ok');
    await store.drainPendingSnapshotWrites();
    assert.equal(store.getPendingSnapshotWriteCount(), 0);
    assert.equal(fs.existsSync(fxA.snapshotPath), true, 'the single deduped completion writes A once');
    assert.equal(fs.existsSync(fxB.snapshotPath), false, 'superseded B completion aborts on currency');
});

test('superseding a publication cancels its in-flight completion without writing', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-nav-supersede-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const fxA = await createPublicationFixture(root, 'pub-supersede-a', 'alpha');
    const fxB = await createPublicationFixture(root, 'pub-supersede-b', 'beta');
    const store = new JsonNavigationStore({ persistentSnapshots: true });
    const inputA = { ...fxA.baseInput, expectedSymbolRegistryManifestHash: fxA.symbolManifestHash };
    const inputB = { ...fxB.baseInput, expectedSymbolRegistryManifestHash: fxB.symbolManifestHash };
    assert.equal((await store.getRelationships(inputA)).status, 'ok');
    assert.equal((await store.getManifest(fxA.baseInput)).status, 'ok');
    // Supersede A before its deferred completion wakes.
    assert.equal((await store.getRelationships(inputB)).status, 'ok');
    await store.drainPendingSnapshotWrites();
    assert.equal(store.getPendingSnapshotWriteCount(), 0);
    assert.equal(fs.existsSync(fxA.snapshotPath), false, 'superseded completion must never write a snapshot');
    const { coldSnapshotBuilds } = store as unknown as { coldSnapshotBuilds: Map<string, { adjacency?: unknown }> };
    for (const entry of coldSnapshotBuilds.values()) {
        assert.equal(entry.adjacency, undefined, 'cancelled completion must not publish partial cold state');
    }
});

test('injected pack failure rejects and leaves no snapshot or partial cold state', async (t) => {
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
    // Store level: corrupt a shard after the completion is scheduled but
    // before it wakes; the write must publish nothing and leave no temp
    // files or partial cold trio behind.
    const writer = new JsonNavigationStore({ persistentSnapshots: true });
    assert.equal((await writer.getRelationships(input)).status, 'ok');
    assert.equal((await writer.getManifest(fx.baseInput)).status, 'ok');
    const shardDir = path.join(fx.navigationRoot, 'relationships', 'by-file');
    const shardPath = path.join(shardDir, fs.readdirSync(shardDir)[0]!);
    const bytes = fs.readFileSync(shardPath);
    bytes[10] = bytes[10] === 65 ? 66 : 65;
    fs.writeFileSync(shardPath, bytes);
    await writer.drainPendingSnapshotWrites();
    assert.equal(writer.getPendingSnapshotWriteCount(), 0);
    assert.equal(fs.existsSync(fx.snapshotPath), false);
    assert.equal(fs.readdirSync(fx.generationDir).filter((name) => name.endsWith('.tmp')).length, 0);
    const { coldSnapshotBuilds } = writer as unknown as { coldSnapshotBuilds: Map<string, { adjacency?: unknown; verification?: unknown } > };
    for (const entry of coldSnapshotBuilds.values()) {
        assert.equal(entry.adjacency, undefined);
        assert.equal(entry.verification, undefined);
    }
});

async function loadSnapshotWriteTrio(fx: Awaited<ReturnType<typeof createPublicationFixture>>) {
    const store = new JsonNavigationStore({ persistentSnapshots: false });
    const registry = await store.getManifest(fx.baseInput);
    const verification = await store.verifyRelationships({
        ...fx.baseInput,
        expectedSymbolRegistryManifestHash: fx.symbolManifestHash,
        expectedRelationshipManifestHash: fx.relationshipManifestHash,
    });
    const adjacency = await store.getRelationshipAdjacency({
        ...fx.baseInput,
        expectedSymbolRegistryManifestHash: fx.symbolManifestHash,
    });
    assert.equal(registry.status, 'ok');
    assert.equal(verification.status, 'ok');
    assert.equal(adjacency.status, 'ok');
    if (registry.status !== 'ok' || verification.status !== 'ok' || adjacency.status !== 'ok') {
        throw new Error('fixture trio failed to load');
    }
    return { registry, verification, adjacency };
}

function assertNoSnapshotTempFiles(generationDir: string): void {
    assert.deepEqual(
        fs.readdirSync(generationDir).filter((name) => name.startsWith('.navigation-snapshot.') && name.endsWith('.tmp')),
        [],
        'cancelled write must leave no temp files behind',
    );
}

test('writeNavigationSnapshot aborted during sync publishes nothing and leaves no temp file', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-nav-cancel-sync-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const fx = await createPublicationFixture(root, 'pub-cancel-sync');
    const trio = await loadSnapshotWriteTrio(fx);
    const witness = await captureNavigationDirectoryWitness(fx.navigationRoot);
    assert.ok(witness);
    assert.equal(fs.existsSync(fx.snapshotPath), false);
    const controller = new AbortController();
    const open = fs.promises.open;
    t.mock.method(fs.promises, 'open', async (...args: Parameters<typeof open>) => {
        const handle = await open(...args);
        if (String(args[0]).endsWith('.tmp')) {
            const originalSync = handle.sync.bind(handle);
            handle.sync = async () => {
                controller.abort();
                await originalSync();
            };
        }
        return handle;
    });
    let wrote: boolean;
    try {
        wrote = await writeNavigationSnapshot({
            ...fx.baseInput,
            initialWitness: witness,
            ...trio,
            skipWorker: true,
            signal: controller.signal,
        });
    } finally {
        t.mock.restoreAll();
    }
    assert.equal(wrote, false, 'abort during sync must not publish');
    assert.equal(fs.existsSync(fx.snapshotPath), false, 'snapshot must not exist after abort during sync');
    assertNoSnapshotTempFiles(fx.generationDir);
});

test('writeNavigationSnapshot with isCurrent flipping during close publishes nothing and leaves no temp file', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-nav-not-current-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const fx = await createPublicationFixture(root, 'pub-not-current');
    const trio = await loadSnapshotWriteTrio(fx);
    const witness = await captureNavigationDirectoryWitness(fx.navigationRoot);
    assert.ok(witness);
    assert.equal(fs.existsSync(fx.snapshotPath), false);
    let current = true;
    const open = fs.promises.open;
    t.mock.method(fs.promises, 'open', async (...args: Parameters<typeof open>) => {
        const handle = await open(...args);
        if (String(args[0]).endsWith('.tmp')) {
            const originalClose = handle.close.bind(handle);
            handle.close = async () => {
                current = false;
                await originalClose();
            };
        }
        return handle;
    });
    let wrote: boolean;
    try {
        wrote = await writeNavigationSnapshot({
            ...fx.baseInput,
            initialWitness: witness,
            ...trio,
            skipWorker: true,
            isCurrent: () => current,
        });
    } finally {
        t.mock.restoreAll();
    }
    assert.equal(wrote, false, 'losing currency before rename must not publish');
    assert.equal(fs.existsSync(fx.snapshotPath), false, 'snapshot must not exist after currency loss before rename');
    assertNoSnapshotTempFiles(fx.generationDir);
});

class FakeSnapshotPayloadWorker extends EventEmitter {
    public readonly posted: unknown[] = [];
    public terminateCalls = 0;
    public terminateImpl: () => Promise<number> = () => Promise.resolve(0);
    public postImpl: (() => void) | undefined;

    public postMessage(message: unknown): void {
        this.posted.push(message);
        this.postImpl?.();
    }

    public terminate(): Promise<number> {
        this.terminateCalls += 1;
        return this.terminateImpl();
    }
}

function deferredValue<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((res) => { resolve = res; });
    return { promise, resolve };
}

async function flushTurns(turns = 3): Promise<void> {
    for (let i = 0; i < turns; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

async function expectPending(promise: Promise<unknown>): Promise<void> {
    const settled = promise.then(() => 'settled', () => 'settled');
    const winner = await Promise.race([
        settled,
        new Promise<string>((resolve) => setImmediate(() => resolve('pending'))),
    ]);
    assert.equal(winner, 'pending');
}

const payloadWorkerRequest = {
    normalizedRootPath: '/repo',
    publicationId: 'pub-worker-lifecycle',
    navigationRoot: '/state/generations/pub-worker-lifecycle/navigation',
    symbolRegistryManifestHash: 'a'.repeat(64),
    relationshipManifestHash: 'b'.repeat(64),
    packed: true,
};

function asPayloadWorker(worker: FakeSnapshotPayloadWorker): SnapshotPayloadWorkerLike {
    return worker as unknown as SnapshotPayloadWorkerLike;
}

test('payload worker clean exit without a response settles instead of hanging', async () => {
    const worker = new FakeSnapshotPayloadWorker();
    const promise = runSnapshotPayloadWorker(asPayloadWorker(worker), payloadWorkerRequest);
    const rejection = assert.rejects(promise, /exited with code 0 before responding/);
    assert.deepEqual(worker.posted, [payloadWorkerRequest]);
    await expectPending(promise);
    worker.emit('exit', 0);
    await rejection;
    assert.equal(worker.terminateCalls, 1);
});

test('payload worker success joins delayed termination before resolving', async () => {
    const worker = new FakeSnapshotPayloadWorker();
    const termination = deferredValue<number>();
    worker.terminateImpl = () => termination.promise;
    const payload = Uint8Array.from([104, 105]).buffer;
    const promise = runSnapshotPayloadWorker(asPayloadWorker(worker), payloadWorkerRequest);
    worker.emit('message', { ok: true, payload });
    await flushTurns();
    await expectPending(promise);
    // The exit caused by termination must not settle the outcome early
    // or double-settle it.
    worker.emit('exit', 0);
    await flushTurns();
    await expectPending(promise);
    termination.resolve(0);
    assert.deepEqual(await promise, Buffer.from(payload));
    assert.equal(worker.terminateCalls, 1);
});

test('payload worker error joins termination before rejecting', async () => {
    const worker = new FakeSnapshotPayloadWorker();
    const termination = deferredValue<number>();
    worker.terminateImpl = () => termination.promise;
    const promise = runSnapshotPayloadWorker(asPayloadWorker(worker), payloadWorkerRequest);
    const rejection = assert.rejects(promise, /worker boom/);
    worker.emit('error', new Error('worker boom'));
    await flushTurns();
    await expectPending(promise);
    termination.resolve(1);
    await rejection;
    assert.equal(worker.terminateCalls, 1);
});

test('payload worker postMessage failure joins termination before rejecting', async () => {
    const worker = new FakeSnapshotPayloadWorker();
    const termination = deferredValue<number>();
    worker.terminateImpl = () => termination.promise;
    worker.postImpl = () => { throw new Error('post failed'); };
    const promise = runSnapshotPayloadWorker(asPayloadWorker(worker), payloadWorkerRequest);
    const rejection = assert.rejects(promise, /post failed/);
    await flushTurns();
    await expectPending(promise);
    termination.resolve(0);
    await rejection;
    assert.equal(worker.terminateCalls, 1);
});

test('payload worker invalid response and termination failure preserve the recorded outcome', async () => {
    const invalidWorker = new FakeSnapshotPayloadWorker();
    invalidWorker.terminateImpl = () => Promise.reject(new Error('terminate failed'));
    const invalidPromise = runSnapshotPayloadWorker(asPayloadWorker(invalidWorker), payloadWorkerRequest);
    const invalidRejection = assert.rejects(invalidPromise, /invalid response/);
    invalidWorker.emit('message', { ok: false, error: 'worker said no' });
    await invalidRejection;
    assert.equal(invalidWorker.terminateCalls, 1);

    const successWorker = new FakeSnapshotPayloadWorker();
    successWorker.terminateImpl = () => Promise.reject(new Error('terminate failed'));
    const payload = Uint8Array.from([111, 107]).buffer;
    const successPromise = runSnapshotPayloadWorker(asPayloadWorker(successWorker), payloadWorkerRequest);
    successWorker.emit('message', { ok: true, payload });
    assert.deepEqual(await successPromise, Buffer.from(payload));
    assert.equal(successWorker.terminateCalls, 1);
});

test('payload worker absorbs a second error emitted during termination', async () => {
    const worker = new FakeSnapshotPayloadWorker();
    const termination = deferredValue<number>();
    worker.terminateImpl = () => termination.promise;
    const promise = runSnapshotPayloadWorker(asPayloadWorker(worker), payloadWorkerRequest);
    worker.emit('error', new Error('first worker error'));
    const rejection = assert.rejects(promise, /first worker error/);
    await flushTurns();
    // A second 'error' while terminate() is still pending must be
    // absorbed by the persistent listener, not thrown unhandled.
    worker.emit('error', new Error('second worker error during termination'));
    termination.resolve(1);
    await rejection;
    assert.equal(worker.terminateCalls, 1);
    assert.equal(worker.listenerCount('error'), 0);
});

test('already-aborted payload worker signal rejects without posting', async () => {
    const worker = new FakeSnapshotPayloadWorker();
    const controller = new AbortController();
    controller.abort();
    const promise = runSnapshotPayloadWorker(asPayloadWorker(worker), payloadWorkerRequest, { signal: controller.signal });
    await assert.rejects(promise, (error: unknown) => (error as { cause?: unknown }).cause === 'aborted');
    assert.equal(worker.posted.length, 0);
    assert.equal(worker.terminateCalls, 1);
});

test('payload worker abort terminates the worker and skips the main-thread fallback', async () => {
    const worker = new FakeSnapshotPayloadWorker();
    const termination = deferredValue<number>();
    worker.terminateImpl = () => termination.promise;
    let fallbackRan = false;
    const controller = new AbortController();
    const promise = (async () => {
        try {
            return await runSnapshotPayloadWorker(asPayloadWorker(worker), payloadWorkerRequest, { signal: controller.signal });
        } catch (error) {
            if ((error as { cause?: unknown }).cause === 'aborted') return null;
            fallbackRan = true;
            return null;
        }
    })();
    await flushTurns();
    controller.abort();
    await flushTurns();
    await expectPending(promise);
    termination.resolve(0);
    assert.equal(await promise, null);
    assert.equal(fallbackRan, false);
    assert.equal(worker.terminateCalls, 1);
});

test('payload worker does not post when the signal is already aborted', async () => {
    const worker = new FakeSnapshotPayloadWorker();
    const controller = new AbortController();
    controller.abort();
    const promise = runSnapshotPayloadWorker(asPayloadWorker(worker), payloadWorkerRequest, { signal: controller.signal });
    await assert.rejects(promise, (error: unknown) => (error as { cause?: unknown }).cause === 'aborted');
    assert.equal(worker.posted.length, 0);
    assert.equal(worker.terminateCalls, 1);
});

test('payload worker termination join is bounded when terminate never settles', async () => {
    const worker = new FakeSnapshotPayloadWorker();
    worker.terminateImpl = () => new Promise<number>(() => undefined);
    const payload = Uint8Array.from([116, 111]).buffer;
    const promise = runSnapshotPayloadWorker(asPayloadWorker(worker), payloadWorkerRequest, { terminateTimeoutMs: 25 });
    worker.emit('message', { ok: true, payload });
    assert.deepEqual(await promise, Buffer.from(payload));
    assert.equal(worker.terminateCalls, 1);
});

test('payload worker termination timeout keeps absorbing late errors until exit', async () => {
    const worker = new FakeSnapshotPayloadWorker();
    worker.terminateImpl = () => new Promise<number>(() => undefined);
    const payload = Uint8Array.from([116, 111]).buffer;
    const promise = runSnapshotPayloadWorker(asPayloadWorker(worker), payloadWorkerRequest, { terminateTimeoutMs: 25 });
    worker.emit('message', { ok: true, payload });
    assert.deepEqual(await promise, Buffer.from(payload), 'runner settles on termination timeout');
    assert.equal(worker.terminateCalls, 1);
    // The stuck worker is still running after the timeout: a late 'error'
    // must be absorbed by the retained listener, not crash the process as
    // an unhandled ERR_UNHANDLED_ERROR.
    worker.emit('error', new Error('late worker error after terminate timeout'));
    assert.equal(worker.listenerCount('error'), 1, 'error listener stays attached until the worker exits');
    worker.emit('exit', 1);
    assert.equal(worker.listenerCount('error'), 0, 'error listener detaches on exit');
});

test('payload worker execution timeout rejects and joins termination when the worker never responds', async () => {
    const worker = new FakeSnapshotPayloadWorker();
    const promise = runSnapshotPayloadWorker(asPayloadWorker(worker), payloadWorkerRequest, { executionTimeoutMs: 25 });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const pending = new Promise<string>((resolve) => {
        timer = setTimeout(() => resolve('pending'), 500);
        timer.unref?.();
    });
    let outcome: unknown;
    try {
        outcome = await Promise.race([
            promise.then(() => 'resolved', (error: unknown) => error),
            pending,
        ]);
    } finally {
        if (timer) clearTimeout(timer);
    }
    assert.match(
        outcome instanceof Error ? outcome.message : String(outcome),
        /timed out before responding/,
        'runner must reject with the execution timeout error',
    );
    assert.equal(worker.terminateCalls, 1, 'runner must call and join terminate() after the timeout');
});

test('payload worker terminate rejection preserves the outcome and keeps absorbing late errors until exit', async () => {
    const worker = new FakeSnapshotPayloadWorker();
    worker.terminateImpl = () => Promise.reject(new Error('terminate failed'));
    const payload = Uint8Array.from([111, 107]).buffer;
    const promise = runSnapshotPayloadWorker(asPayloadWorker(worker), payloadWorkerRequest);
    worker.emit('message', { ok: true, payload });
    assert.deepEqual(await promise, Buffer.from(payload), 'terminate rejection must not mask the recorded outcome');
    assert.equal(worker.terminateCalls, 1);
    assert.equal(worker.listenerCount('error'), 1, 'error listener stays attached after a terminate rejection until exit');
    // A late error while termination failed must be absorbed by the
    // retained listener, not thrown as an unhandled ERR_UNHANDLED_ERROR.
    worker.emit('error', new Error('late worker error after terminate rejection'));
    assert.equal(worker.listenerCount('error'), 1, 'error listener remains attached until the worker exits');
    worker.emit('exit', 1);
    assert.equal(worker.listenerCount('error'), 0, 'error listener detaches on exit');
});

async function waitForSnapshotWritesToSettle(store: JsonNavigationStore): Promise<void> {
    // Poll the tracked count: interactive completions and their writes are
    // all in pendingSnapshotWrites, so zero means the timer path finished.
    for (let attempt = 0; attempt < 400 && store.getPendingSnapshotWriteCount() > 0; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(store.getPendingSnapshotWriteCount(), 0, 'snapshot writes must settle');
}

function assertPackedSnapshotFile(snapshotPath: string): void {
    const raw = fs.readFileSync(snapshotPath);
    const headerLength = raw.readUInt32LE(8);
    const payload = v8.deserialize(raw.subarray(12 + headerLength));
    assert.equal(Array.isArray(payload), false, 'payload must be the packed indexed snapshot, not a bare trio array');
    assert.ok(openSnapshotIndex(payload as never), 'packed payload must open as an index');
}

test('interactive timer path writes a packed snapshot without drain (Test A)', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-nav-interactive-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const fx = await createPublicationFixture(root, 'pub-interactive');
    const input = { ...fx.baseInput, expectedSymbolRegistryManifestHash: fx.symbolManifestHash };
    // Short deferral so the real timer path runs fast; drain is deliberately
    // NOT called first, so the completion wakes on its own timer while
    // wokenByDrain is still false.
    const store = new JsonNavigationStore({ persistentSnapshots: true, coldCompletionDelayMs: 10 });
    assert.equal((await store.getManifest(fx.baseInput)).status, 'ok');
    assert.equal((await store.getRelationships(input)).status, 'ok');
    await waitForSnapshotWritesToSettle(store);
    assert.equal(fs.existsSync(fx.snapshotPath), true, 'interactive path must persist a snapshot');
    assertPackedSnapshotFile(fx.snapshotPath);
    const snap = await readNavigationSnapshot(fx.baseInput);
    assert.ok(snap, 'snapshot must verify');
    assert.equal(snap.registry.manifestHash, fx.symbolManifestHash);
    assert.equal(snap.adjacency.manifestHash, fx.relationshipManifestHash);
    await store.drainPendingSnapshotWrites();
});

test('completed relationships-sourced snapshot write cleans up its write controller while the state stays resident', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-nav-controller-cleanup-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const fx = await createPublicationFixture(root, 'pub-controller-cleanup');
    const input = { ...fx.baseInput, expectedSymbolRegistryManifestHash: fx.symbolManifestHash };
    const store = new JsonNavigationStore({ persistentSnapshots: true, coldCompletionDelayMs: 10 });
    assert.equal((await store.getManifest(fx.baseInput)).status, 'ok');
    assert.equal((await store.getRelationships(input)).status, 'ok');
    await waitForSnapshotWritesToSettle(store);
    assert.equal(fs.existsSync(fx.snapshotPath), true, 'relationships-sourced write must persist a snapshot');
    const internals = store as unknown as {
        relationships: {
            getRetained(root: string, identity: string): unknown;
            getRetainedIdentity(root: string): string | undefined;
        };
        relationshipsStateWriteControllers: WeakMap<object, Set<AbortController>>;
    };
    const retainedIdentity = internals.relationships.getRetainedIdentity(fx.baseInput.normalizedRootPath);
    assert.ok(retainedIdentity, 'relationships state must still be resident after the write');
    const retained = internals.relationships.getRetained(fx.baseInput.normalizedRootPath, retainedIdentity);
    assert.ok(retained, 'retained relationships state must be resolvable after the write');
    const controllers = internals.relationshipsStateWriteControllers.get(retained as object);
    assert.equal(controllers?.size ?? 0, 0, 'completed write must remove its controller from the retained state set');
    assert.equal(
        internals.relationships.getRetained(fx.baseInput.normalizedRootPath, retainedIdentity),
        retained,
        'relationships state stays resident after controller cleanup',
    );
});

test('real payload worker failure falls back to lazyTrio and persists a packed snapshot (Test B)', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-nav-lazy-fallback-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const fx = await createPublicationFixture(root, 'pub-lazy-fallback');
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
    // Remove a relationship shard after the trio is resident in memory:
    // the real payload worker re-reads sidecars by path/hash and fails,
    // so writeNavigationSnapshot must catch that failure and run the
    // lazyTrio fallback on the main thread. The witness is captured
    // after removal so it brackets the write unchanged.
    const shardDir = path.join(fx.navigationRoot, 'relationships', 'by-file');
    fs.unlinkSync(path.join(shardDir, fs.readdirSync(shardDir)[0]!));
    const witness = await captureNavigationDirectoryWitness(fx.navigationRoot);
    assert.ok(witness);
    let lazyCalls = 0;
    const wrote = await writeNavigationSnapshot({
        ...fx.baseInput,
        initialWitness: witness,
        registry,
        verification,
        adjacency: undefined,
        packed: true,
        lazyTrio: async () => {
            lazyCalls += 1;
            return {
                registry,
                verification,
                adjacency: adjacencyState,
                edgeShards: new Map([['src/a.ts', encodeShard(relationships.records)]]),
            };
        },
    });
    assert.equal(wrote, true, 'worker-failure fallback must persist a snapshot');
    assert.equal(lazyCalls, 1, 'lazy trio must run exactly once, after the real worker failed');
    assertPackedSnapshotFile(fx.snapshotPath);
    const snap = await readNavigationSnapshot(fx.baseInput);
    assert.ok(snap, 'fallback snapshot must verify');
    assert.equal(snap.registry.manifestHash, fx.symbolManifestHash);
    assert.equal(snap.adjacency.manifestHash, fx.relationshipManifestHash);
});

test('snapshot payload fallback warns once per publication on unexpected lazy trio failure', async (t) => {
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
    const verification = {
        status: 'ok' as const,
        rootPath: relationships.rootPath,
        manifestHash: relationships.manifestHash,
        manifest: relationships.manifest,
    };
    const witness = await captureNavigationDirectoryWitness(fx.navigationRoot);
    assert.ok(witness);
    const warnings: string[] = [];
    t.mock.method(console, 'warn', ((...args: unknown[]) => {
        warnings.push(args.map((arg) => String(arg)).join(' '));
    }) as unknown as typeof console.warn);
    try {
        const writeWithLazy = (lazyTrio: () => Promise<never>) => writeNavigationSnapshot({
            ...fx.baseInput,
            initialWitness: witness,
            registry,
            verification,
            adjacency: undefined,
            packed: true,
            skipWorker: true,
            lazyTrio,
        });
        assert.equal(await writeWithLazy(async () => { throw new Error('lazy trio boom'); }), false);
        assert.equal(await writeWithLazy(async () => { throw new Error('lazy trio boom again'); }), false);
        assert.equal(warnings.length, 1, 'unexpected payload failure warns once per publication');
        assert.match(warnings[0]!, /pub-warn-once/);
        // Intentional aborts and missing files never warn.
        assert.equal(await writeWithLazy(async () => { throw new Error('superseded', { cause: 'aborted' }); }), false);
        const enoent = Object.assign(new Error('missing shard'), { code: 'ENOENT' });
        assert.equal(await writeWithLazy(async () => { throw enoent; }), false);
        assert.equal(warnings.length, 1, 'aborted/ENOENT failures must not warn');
    } finally {
        t.mock.restoreAll();
    }
});

test('writeNavigationSnapshot lazyTrio without adjacency packs and persists (Test B unit)', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-nav-lazy-unit-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const fx = await createPublicationFixture(root, 'pub-lazy-unit');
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
    // Let the store's own completion write settle (and remove its file),
    // then capture a fresh witness for the direct lazy write under test.
    await store.drainPendingSnapshotWrites();
    fs.rmSync(fx.snapshotPath, { force: true });
    const witness = await captureNavigationDirectoryWitness(fx.navigationRoot);
    assert.ok(witness);
    const verification = {
        status: 'ok' as const,
        rootPath: relationships.rootPath,
        manifestHash: relationships.manifestHash,
        manifest: relationships.manifest,
    };
    let lazyCalls = 0;
    const wrote = await writeNavigationSnapshot({
        ...fx.baseInput,
        initialWitness: witness,
        registry,
        verification,
        adjacency: undefined,
        packed: true,
        skipWorker: true,
        lazyTrio: async () => {
            lazyCalls += 1;
            return {
                registry,
                verification,
                adjacency: adjacencyState,
                edgeShards: new Map([['src/a.ts', encodeShard(relationships.records)]]),
            };
        },
    });
    assert.equal(wrote, true, 'lazy write with no adjacency must persist');
    assert.equal(lazyCalls, 1, 'lazy trio must be invoked exactly once');
    assertPackedSnapshotFile(fx.snapshotPath);
    assert.ok(await readNavigationSnapshot(fx.baseInput), 'lazy-unit snapshot must verify');
});

test('eviction of relationships aborts an in-flight snapshot write (Test C)', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-nav-evict-abort-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const fxA = await createPublicationFixture(path.join(root, 'a'), 'pub-evict-a', 'ea');
    const fxB = await createPublicationFixture(path.join(root, 'b'), 'pub-evict-b', 'eb');
    const inputA = { ...fxA.baseInput, expectedSymbolRegistryManifestHash: fxA.symbolManifestHash };
    const inputB = { ...fxB.baseInput, expectedSymbolRegistryManifestHash: fxB.symbolManifestHash };
    // One resident relationships root: priming B evicts A. A's write (if it
    // started) must be aborted; no A snapshot may be published afterwards.
    const store = new JsonNavigationStore({
        persistentSnapshots: true,
        coldCompletionDelayMs: 10,
        maxRelationshipRoots: 1,
    });
    assert.equal((await store.getManifest(fxA.baseInput)).status, 'ok');
    assert.equal((await store.getRelationships(inputA)).status, 'ok');
    // Do not let A's completion finish before priming B: its 10ms deferral
    // plus build races B's load, evicting A mid-flight.
    assert.equal((await store.getManifest(fxB.baseInput)).status, 'ok');
    assert.equal((await store.getRelationships(inputB)).status, 'ok');
    await waitForSnapshotWritesToSettle(store);
    await store.drainPendingSnapshotWrites();
    assert.equal(fs.existsSync(fxA.snapshotPath), false, 'evicted publication must not publish a snapshot');
    assert.equal(fs.existsSync(fxB.snapshotPath), true, 'surviving publication must publish');
});

test('evicting publication A relationships does not abort publication B adjacency-sourced write for the same root (P1-1)', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-nav-p1-same-root-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    // Same rootDir => same normalizedRootPath for all three publications.
    const fxA = await createPublicationFixture(root, 'pub-p1-a', 'pa');
    const fxB = await createPublicationFixture(root, 'pub-p1-b', 'pb');
    const fxC = await createPublicationFixture(root, 'pub-p1-c', 'pc');
    assert.equal(fxA.baseInput.normalizedRootPath, fxB.baseInput.normalizedRootPath);
    assert.equal(fxB.baseInput.normalizedRootPath, fxC.baseInput.normalizedRootPath);
    const inputA = { ...fxA.baseInput, expectedSymbolRegistryManifestHash: fxA.symbolManifestHash };
    const inputB = { ...fxB.baseInput, expectedSymbolRegistryManifestHash: fxB.symbolManifestHash };
    const inputC = { ...fxC.baseInput, expectedSymbolRegistryManifestHash: fxC.symbolManifestHash };
    // Long deferral keeps A/C relationships-triggered completions asleep;
    // B's adjacency-sourced write is scheduled immediately by its loader.
    const store = new JsonNavigationStore({ persistentSnapshots: true, coldCompletionDelayMs: 60_000 });
    // Retain publication A in the relationships cache.
    assert.equal((await store.getRelationships(inputA)).status, 'ok');
    // Prime B's cold registry+verification so its adjacency load schedules a write.
    assert.equal((await store.getManifest(fxB.baseInput)).status, 'ok');
    assert.equal((await store.verifyRelationships({
        ...inputB,
        expectedRelationshipManifestHash: fxB.relationshipManifestHash,
    })).status, 'ok');
    // Hold B's write deterministically in flight: its first witness
    // capture is the first exact-root readdir after scheduling (the
    // loader reads only by-file subdirectories / hashed paths).
    const origReaddir = fs.promises.readdir;
    let markWriteEntered!: () => void;
    const writeEntered = new Promise<void>((resolve) => { markWriteEntered = resolve; });
    let releaseWrite!: () => void;
    const writeGate = new Promise<void>((resolve) => { releaseWrite = resolve; });
    t.mock.method(fs.promises, 'readdir', (async (...args: unknown[]) => {
        if (String(args[0]) === fxB.navigationRoot) {
            markWriteEntered();
            await writeGate;
        }
        return (origReaddir as (...a: unknown[]) => Promise<unknown>)(...args);
    }) as typeof fs.promises.readdir);
    try {
        assert.equal((await store.getRelationshipAdjacency(inputB)).status, 'ok');
        await writeEntered;
        // Loading C relationships for the same root releases A. That
        // release must abort A's own writes only, never B's in-flight
        // adjacency-sourced write.
        assert.equal((await store.getRelationships(inputC)).status, 'ok');
        releaseWrite();
    } finally {
        t.mock.restoreAll();
    }
    for (let attempt = 0; attempt < 400 && !fs.existsSync(fxB.snapshotPath); attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(fs.existsSync(fxB.snapshotPath), true, 'B snapshot must persist cleanly after A eviction');
    assertPackedSnapshotFile(fxB.snapshotPath);
    const snap = await readNavigationSnapshot(fxB.baseInput);
    assert.ok(snap, 'B snapshot must verify');
    assert.equal(snap.registry.manifestHash, fxB.symbolManifestHash);
    assert.equal(snap.adjacency.manifestHash, fxB.relationshipManifestHash);
    await store.drainPendingSnapshotWrites();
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

test('strict background mode throws an unexpected TypeError from snapshot persistence instead of swallowing it', async (t) => {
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
    const verification = {
        status: 'ok' as const,
        rootPath: relationships.rootPath,
        manifestHash: relationships.manifestHash,
        manifest: relationships.manifest,
    };
    const witness = await captureNavigationDirectoryWitness(fx.navigationRoot);
    assert.ok(witness);
    t.mock.method(console, 'warn', (() => undefined) as unknown as typeof console.warn);
    clearBackgroundDiagnostics();
    process.env[SATORI_STRICT_BACKGROUND_ENV] = '1';
    try {
        const writeWithLazy = (lazyTrio: () => Promise<never>) => writeNavigationSnapshot({
            ...fx.baseInput,
            initialWitness: witness,
            registry,
            verification,
            adjacency: undefined,
            packed: true,
            skipWorker: true,
            lazyTrio,
        });
        // An unexpected TypeError in the background payload build must throw
        // under strict mode, not be swallowed as a silent `false`.
        await assert.rejects(
            writeWithLazy(async () => { throw new TypeError('strict lazy trio boom'); }),
            TypeError,
            'strict mode must surface the unexpected TypeError',
        );
        const recorded = getBackgroundDiagnostics();
        assert.equal(recorded.length, 1, 'the strict failure is recorded before throwing');
        assert.equal(recorded[0]!.source, 'navigation.snapshot');
        assert.equal(recorded[0]!.key, 'pub-strict-background:payload');
        assert.ok(recorded[0]!.error instanceof TypeError);
        // Intentional aborts stay fail-closed and silent even under strict mode.
        assert.equal(
            await writeWithLazy(async () => { throw new Error('superseded', { cause: 'aborted' }); }),
            false,
            'expected aborts must not throw under strict mode',
        );
        assert.equal(getBackgroundDiagnostics().length, 1, 'expected aborts never record');
    } finally {
        delete process.env[SATORI_STRICT_BACKGROUND_ENV];
        clearBackgroundDiagnostics();
        t.mock.restoreAll();
    }
    // Without strict mode the same unexpected failure fails closed to `false`.
    assert.equal(await writeNavigationSnapshot({
        ...fx.baseInput,
        initialWitness: witness,
        registry,
        verification,
        adjacency: undefined,
        packed: true,
        skipWorker: true,
        lazyTrio: async () => { throw new TypeError('non-strict lazy trio boom'); },
    }), false, 'non-strict mode preserves the graceful fail-closed behavior');
});

test('strict background errors captured from detached snapshot tasks rethrow deterministically at drain', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-nav-strict-drain-'));
    const previousStrict = process.env[SATORI_STRICT_BACKGROUND_ENV];
    t.after(() => {
        fs.rmSync(root, { recursive: true, force: true });
        clearBackgroundDiagnostics();
        if (previousStrict === undefined) delete process.env[SATORI_STRICT_BACKGROUND_ENV];
        else process.env[SATORI_STRICT_BACKGROUND_ENV] = previousStrict;
    });
    const fx = await createPublicationFixture(root, 'pub-strict-drain');
    const store = new JsonNavigationStore({ persistentSnapshots: true, coldCompletionDelayMs: 10 });
    assert.equal((await store.getManifest(fx.baseInput)).status, 'ok');
    assert.equal((await store.getRelationships({ ...fx.baseInput, expectedSymbolRegistryManifestHash: fx.symbolManifestHash })).status, 'ok');
    await waitForSnapshotWritesToSettle(store);
    // Drive the detached-task capture boundary directly (same internals-cast
    // pattern as the write-controller cleanup test above): in strict mode the
    // recorder throws, the capture helper stores it instead of leaking an
    // unhandled rejection, and drain rethrows it exactly once.
    const internals = store as unknown as {
        recordSnapshotBackgroundError(publicationId: string, phase: string, error: unknown): void;
    };
    const sinkEntries: string[] = [];
    const restoreSink = setBackgroundErrorSink((entry) => { sinkEntries.push(`${entry.source}:${entry.key}`); });
    t.mock.method(console, 'warn', (() => undefined) as unknown as typeof console.warn);
    try {
        process.env[SATORI_STRICT_BACKGROUND_ENV] = '1';
        internals.recordSnapshotBackgroundError('pub-strict-drain', 'cold-completion', new TypeError('detached boom'));
        assert.deepEqual(sinkEntries, ['navigation.snapshot:pub-strict-drain:cold-completion']);
        await assert.rejects(store.drainPendingSnapshotWrites(), TypeError, 'strict drain must rethrow the captured background error');
        // The captured error is consumed by the rethrow: a second drain is clean.
        await store.drainPendingSnapshotWrites();
        // Without strict mode, capture never engages and drain stays graceful.
        delete process.env[SATORI_STRICT_BACKGROUND_ENV];
        internals.recordSnapshotBackgroundError('pub-strict-drain', 'cold-completion', new TypeError('detached boom again'));
        await store.drainPendingSnapshotWrites();
    } finally {
        restoreSink();
        delete process.env[SATORI_STRICT_BACKGROUND_ENV];
        clearBackgroundDiagnostics();
        t.mock.restoreAll();
    }
});

test('no active background timers remain after drain on interactive and drain paths', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-nav-timer-leak-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    // Interactive path: the cold-completion timer fires on its own (short
    // deferral) and the payload worker timers join and clear.
    const interactiveFx = await createPublicationFixture(path.join(root, 'interactive'), 'pub-timer-interactive', 'ti');
    const interactiveInput = { ...interactiveFx.baseInput, expectedSymbolRegistryManifestHash: interactiveFx.symbolManifestHash };
    const interactiveStore = new JsonNavigationStore({ persistentSnapshots: true, coldCompletionDelayMs: 10 });
    assert.equal((await interactiveStore.getManifest(interactiveFx.baseInput)).status, 'ok');
    assert.equal((await interactiveStore.getRelationships(interactiveInput)).status, 'ok');
    await waitForSnapshotWritesToSettle(interactiveStore);
    assert.equal(fs.existsSync(interactiveFx.snapshotPath), true, 'interactive path must persist a snapshot');
    assertNoLeakedTimersForThisTest();
    await interactiveStore.drainPendingSnapshotWrites();
    assertNoLeakedTimersForThisTest();
    // Drain path: the completion sleeps on a long deferral; drain wakes it,
    // clears its timer, and completes the write without the worker.
    const drainFx = await createPublicationFixture(path.join(root, 'drain'), 'pub-timer-drain', 'td');
    const drainInput = { ...drainFx.baseInput, expectedSymbolRegistryManifestHash: drainFx.symbolManifestHash };
    const drainStore = new JsonNavigationStore({ persistentSnapshots: true, coldCompletionDelayMs: 60_000 });
    assert.equal((await drainStore.getManifest(drainFx.baseInput)).status, 'ok');
    assert.equal((await drainStore.getRelationships(drainInput)).status, 'ok');
    await drainStore.drainPendingSnapshotWrites();
    assert.equal(fs.existsSync(drainFx.snapshotPath), true, 'drain path must persist a snapshot');
    assertNoLeakedTimersForThisTest();
});

/**
 * The timer registry is process-wide, and earlier tests in this file
 * intentionally abandon undrained stores whose cold-build TTL timers
 * self-expire at their TTL. The drain guarantee proved here is scoped to
 * this test's own stores: no tracked timer labeled with either fixture
 * publication may remain active. (The guard itself is exercised globally
 * in background-diagnostics.test.ts.)
 */
function assertNoLeakedTimersForThisTest(): void {
    const leaked = getActiveBackgroundTimers().filter(
        (timer) => timer.label.includes('pub-timer-interactive') || timer.label.includes('pub-timer-drain'),
    );
    assert.deepEqual(leaked, [], `no background timer from this test's stores may leak: ${JSON.stringify(leaked)}`);
}
