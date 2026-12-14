import { encodeShard, packSnapshot } from './snapshot-writer';
import { rankSymbolMetadataBm25 } from './metadata';
import { openSnapshotIndex, type PackedSnapshot, lookupStructuralEdges, registryLookupView, selectSnapshotEdges, snapshotEdges, snapshotSymbols } from './snapshot-index';
import { getGraphNeighbors, getRelationshipsForSymbol } from './query';
import { traceRelationshipPath } from './trace-path';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SYMBOL_REGISTRY_SCHEMA_VERSION } from '../symbols/contracts';
import type { RelationshipRecord, SymbolRecord, SymbolRegistryManifest } from '../symbols/contracts';
import { buildSymbolRegistry, indexSortedSymbols } from '../symbols/registry';
import { writeRelationshipSidecar, writeSymbolRegistrySidecar } from '../symbols/sidecar-writes';
import {
    NAVIGATION_SNAPSHOT_FILE_NAME,
    captureNavigationDirectoryWitness,
    readNavigationSnapshot,
    resolveNavigationSnapshotPath,
    writeNavigationSnapshot,
} from './snapshot';
import { JsonNavigationStore } from './store';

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
    const packed = packSnapshot({ ...reg, registry }, verification, adjacency,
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
