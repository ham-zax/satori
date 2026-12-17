import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { inspectSeedSnapshots } from './seed-snapshots.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../..');
const CORE_ENTRY = path.join(REPO_ROOT, 'packages', 'core', 'dist', 'index.js');
const CORE_DIST = path.dirname(CORE_ENTRY);

const require = createRequire(import.meta.url);
const { JsonNavigationStore, buildSymbolRegistry } = require(CORE_ENTRY);
const {
  SYMBOL_REGISTRY_SCHEMA_VERSION,
  writeRelationshipSidecar,
  writeSymbolRegistrySidecar,
} = require(path.join(CORE_DIST, 'symbols', 'index.js'));
const { NAVIGATION_SNAPSHOT_FILE_NAME, readNavigationSnapshot, captureNavigationDirectoryWitness, writeNavigationSnapshot } = require(path.join(CORE_DIST, 'navigation', 'snapshot.js'));

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function makeTempDir(prefix) {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function statIdentity(filePath) {
  const stat = fs.lstatSync(filePath, { bigint: true });
  assert.equal(stat.isFile() && !stat.isSymbolicLink(), true);
  return [
    String(stat.dev),
    String(stat.ino),
    String(stat.size),
    String(stat.mtimeNs),
    String(stat.ctimeNs),
  ].join(':');
}

function makeSymbol(file, name, instanceId, fileHash) {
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

function makeEdge(file, sourceInstanceId, sourceKey, targetInstanceId, targetKey) {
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

async function createSeedRoot(stateRoot, repoRoot, {
  publicationId = 'pub-001',
  label = 'alpha',
  prepareSnapshot = false,
  useActivePublicationId = false,
  omitRelationshipManifestHash = false,
} = {}) {
  fs.mkdirSync(repoRoot, { recursive: true });
  const rootHash = sha256(repoRoot);
  const pubRootDir = path.join(stateRoot, 'publications', rootHash);
  const generationDir = path.join(pubRootDir, 'generations', publicationId);
  const navigationRoot = path.join(generationDir, 'navigation');
  fs.mkdirSync(navigationRoot, { recursive: true });

  const symA = makeSymbol('src/a.ts', `${label}A`, `inst-${label}-a`, `ha-${label}`);
  const symB = makeSymbol('src/b.ts', `${label}B`, `inst-${label}-b`, `hb-${label}`);
  const symbols = [symA, symB];
  const records = [
    makeEdge(symA.file, symA.symbolInstanceId, symA.symbolKey, symB.symbolInstanceId, symB.symbolKey),
  ];

  const files = new Map();
  for (const sym of symbols) {
    const entry = files.get(sym.file);
    if (entry) entry.symbolCount += 1;
    else {
      files.set(sym.file, {
        path: sym.file,
        hash: sym.fileHash,
        language: sym.language,
        symbolCount: 1,
        definitionStatus: 'definitions_present',
      });
    }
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
    records,
  });

  const navigationDescriptor = omitRelationshipManifestHash
    ? { relativeRoot: 'navigation' }
    : { relativeRoot: 'navigation', relationshipManifestHash: relationshipResult.manifestHash };

  const publication = {
    version: 2,
    id: publicationId,
    canonicalRoot: repoRoot,
    createdAt: new Date(0).toISOString(),
    status: 'complete',
    policy: {
      profile: 'default',
      customExtensions: [],
      customIgnorePatterns: [],
      fileBasedIgnorePatterns: [],
      supportedExtensions: ['.ts'],
      effectiveIgnorePatterns: [],
      policyHash: 'b'.repeat(64),
      controlSignature: 'ctrl-v1',
    },
    format: {
      indexFormatVersion: 'v2',
      embeddingIdentity: 'potion-v1',
      relationshipVersion: 'rel-v1',
    },
    vector: {
      collectionName: `col-${label}`,
      indexedFiles: 2,
      totalChunks: 2,
    },
    packageOwnership: false,
    navigation: navigationDescriptor,
  };

  const pointer = useActivePublicationId
    ? { activePublicationId: publicationId }
    : { version: 1, publicationId };

  fs.writeFileSync(path.join(pubRootDir, 'current.json'), JSON.stringify(pointer, null, 2) + '\n');
  fs.writeFileSync(path.join(generationDir, 'publication.json'), JSON.stringify(publication, null, 2) + '\n');

  const snapshotPath = path.join(generationDir, NAVIGATION_SNAPSHOT_FILE_NAME);
  const navInput = { normalizedRootPath: repoRoot, publicationId, navigationRoot };

  if (prepareSnapshot) {
    const initialWitness = await captureNavigationDirectoryWitness(navigationRoot);
    const store = new JsonNavigationStore({ persistentSnapshots: true });
    const reg = await store.getManifest(navInput);
    assert.equal(reg.status, 'ok');
    const ver = await store.verifyRelationships({
      ...navInput,
      expectedSymbolRegistryManifestHash: reg.manifestHash,
      expectedRelationshipManifestHash: relationshipResult.manifestHash,
    });
    assert.equal(ver.status, 'ok');
    const adj = await store.getRelationshipAdjacency({
      ...navInput,
      expectedSymbolRegistryManifestHash: reg.manifestHash,
    });
    assert.equal(adj.status, 'ok');
    assert.ok(await writeNavigationSnapshot({
      ...navInput, initialWitness, registry: reg, verification: ver, adjacency: adj,
    }));
    assert.ok(await readNavigationSnapshot(navInput));
  }

  return {
    repoRoot,
    rootHash,
    publicationId,
    generationDir,
    navigationRoot,
    snapshotPath,
    navInput,
    symbolManifestHash: symbolResult.manifestHash,
    relationshipManifestHash: relationshipResult.manifestHash,
  };
}

test('valid seed snapshots verify without recreation and preserve stat identity incl ctimeNs', async (t) => {
  const tmp = makeTempDir('satori-seed-valid-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const stateRoot = path.join(tmp, 'state');
  const repoRoot = path.join(tmp, 'repo-alpha');
  const fx = await createSeedRoot(stateRoot, repoRoot, { prepareSnapshot: true });
  const expectedWitness = statIdentity(fx.snapshotPath);

  const inspected = await inspectSeedSnapshots({
    coreEntry: CORE_ENTRY,
    stateRoot,
    roots: [repoRoot],
    prepare: false,
  });
  assert.deepEqual(inspected, [
    {
      root: repoRoot,
      publicationId: fx.publicationId,
      validBefore: true,
      valid: true,
      witness: expectedWitness,
    },
  ]);
  assert.match(inspected[0].witness, /^\d+:\d+:\d+:\d+:\d+$/);

  const prepared = await inspectSeedSnapshots({
    coreEntry: CORE_ENTRY,
    stateRoot,
    roots: [repoRoot],
    prepare: true,
  });
  assert.deepEqual(prepared, [
    {
      root: repoRoot,
      publicationId: fx.publicationId,
      validBefore: true,
      valid: true,
      witness: expectedWitness,
    },
  ]);
  assert.equal(statIdentity(fx.snapshotPath), expectedWitness);
});

test('moved seed copies are rejected before preparation and only invalid roots are rebuilt when prepare=true', async (t) => {
  const tmp = makeTempDir('satori-seed-moved-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const sourceState = path.join(tmp, 'source-state');
  const repoA = path.join(tmp, 'repo-a');
  const repoB = path.join(tmp, 'repo-b');
  const fxA = await createSeedRoot(sourceState, repoA, { publicationId: 'pub-a', label: 'alpha', prepareSnapshot: true });
  const fxB = await createSeedRoot(sourceState, repoB, { publicationId: 'pub-b', label: 'beta', prepareSnapshot: true });

  // Copy seeds to an isolated destination just like copyIndexSeeds() does.
  const movedState = path.join(tmp, 'moved-state');
  fs.cpSync(path.join(sourceState, 'publications'), path.join(movedState, 'publications'), { recursive: true });
  const movedSnapA = path.join(movedState, 'publications', fxA.rootHash, 'generations', fxA.publicationId, NAVIGATION_SNAPSHOT_FILE_NAME);
  const movedSnapB = path.join(movedState, 'publications', fxB.rootHash, 'generations', fxB.publicationId, NAVIGATION_SNAPSHOT_FILE_NAME);
  const invalidWitnessA = 'invalid:' + statIdentity(movedSnapA);
  const invalidWitnessB = 'invalid:' + statIdentity(movedSnapB);

  const beforePrep = await inspectSeedSnapshots({
    coreEntry: CORE_ENTRY,
    stateRoot: movedState,
    roots: [repoA, repoB],
    prepare: false,
  });
  assert.deepEqual(beforePrep, [
    { root: repoA, publicationId: 'pub-a', validBefore: false, valid: false, witness: invalidWitnessA },
    { root: repoB, publicationId: 'pub-b', validBefore: false, valid: false, witness: invalidWitnessB },
  ]);

  // Prepare only repoA first, leaving repoB moved/invalid.
  const partialPrepState = path.join(tmp, 'mixed-state');
  fs.cpSync(path.join(sourceState, 'publications'), path.join(partialPrepState, 'publications'), { recursive: true });
  const snapAInMixed = path.join(partialPrepState, 'publications', fxA.rootHash, 'generations', fxA.publicationId, NAVIGATION_SNAPSHOT_FILE_NAME);
  const snapBInMixed = path.join(partialPrepState, 'publications', fxB.rootHash, 'generations', fxB.publicationId, NAVIGATION_SNAPSHOT_FILE_NAME);
  // Rebuild only repoA via a valid single-root state or rebuild mixed after removing B temporarily:
  fs.rmSync(path.join(partialPrepState, 'publications', fxB.rootHash), { recursive: true, force: true });
  const prepA = await inspectSeedSnapshots({
    coreEntry: CORE_ENTRY,
    stateRoot: partialPrepState,
    roots: [repoA],
    prepare: true,
  });
  assert.equal(prepA[0].valid, true);
  const stableWitnessA = statIdentity(snapAInMixed);
  assert.equal(prepA[0].witness, stableWitnessA);

  // Now copy moved repoB back into mixed-state alongside valid repoA.
  fs.cpSync(
    path.join(sourceState, 'publications', fxB.rootHash),
    path.join(partialPrepState, 'publications', fxB.rootHash),
    { recursive: true },
  );
  const invalidMixedB = 'invalid:' + statIdentity(snapBInMixed);

  const mixedPrep = await inspectSeedSnapshots({
    coreEntry: CORE_ENTRY,
    stateRoot: partialPrepState,
    roots: [repoA, repoB],
    prepare: true,
  });
  assert.equal(mixedPrep[0].root, repoA);
  assert.equal(mixedPrep[0].validBefore, true);
  assert.equal(mixedPrep[0].valid, true);
  assert.equal(mixedPrep[0].witness, stableWitnessA, 'already valid snapshot must not be rewritten');

  assert.equal(mixedPrep[1].root, repoB);
  assert.equal(mixedPrep[1].validBefore, false);
  assert.equal(mixedPrep[1].valid, true);
  assert.notEqual(mixedPrep[1].witness, invalidMixedB);
  assert.equal(mixedPrep[1].witness, statIdentity(snapBInMixed));

  const verifyAfter = await inspectSeedSnapshots({
    coreEntry: CORE_ENTRY,
    stateRoot: partialPrepState,
    roots: [repoA, repoB],
    prepare: false,
  });
  assert.deepEqual(verifyAfter, [
    { root: repoA, publicationId: 'pub-a', validBefore: true, valid: true, witness: stableWitnessA },
    { root: repoB, publicationId: 'pub-b', validBefore: true, valid: true, witness: mixedPrep[1].witness },
  ]);
});

test('corrupt snapshot and symlink snapshot are rejected and rebuilt cleanly', async (t) => {
  const tmp = makeTempDir('satori-seed-corrupt-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const stateRoot = path.join(tmp, 'state');
  const repoRoot = path.join(tmp, 'repo-corrupt');
  const fx = await createSeedRoot(stateRoot, repoRoot, { prepareSnapshot: true });

  // Flip a byte near the end of the payload while preserving mtime.
  const origStat = fs.statSync(fx.snapshotPath);
  const bytes = fs.readFileSync(fx.snapshotPath);
  bytes[bytes.length - 2] ^= 0xff;
  fs.writeFileSync(fx.snapshotPath, bytes);
  fs.utimesSync(fx.snapshotPath, origStat.atime, origStat.mtime);
  const corruptWitness = 'invalid:' + statIdentity(fx.snapshotPath);

  const before = await inspectSeedSnapshots({
    coreEntry: CORE_ENTRY,
    stateRoot,
    roots: [repoRoot],
    prepare: false,
  });
  assert.deepEqual(before, [
    { root: repoRoot, publicationId: fx.publicationId, validBefore: false, valid: false, witness: corruptWitness },
  ]);

  const rebuilt = await inspectSeedSnapshots({
    coreEntry: CORE_ENTRY,
    stateRoot,
    roots: [repoRoot],
    prepare: true,
  });
  assert.equal(rebuilt[0].validBefore, false);
  assert.equal(rebuilt[0].valid, true);
  assert.notEqual(rebuilt[0].witness, corruptWitness);
  assert.equal(rebuilt[0].witness, statIdentity(fx.snapshotPath));
  assert.ok(await readNavigationSnapshot(fx.navInput));

  // Replace snapshot with a symlink and verify rejection + safe replacement without touching symlink target.
  const decoyTarget = path.join(tmp, 'decoy.bin');
  fs.writeFileSync(decoyTarget, 'untouched-decoy');
  fs.unlinkSync(fx.snapshotPath);
  fs.symlinkSync(decoyTarget, fx.snapshotPath);

  const symCheck = await inspectSeedSnapshots({
    coreEntry: CORE_ENTRY,
    stateRoot,
    roots: [repoRoot],
    prepare: false,
  });
  assert.equal(symCheck[0].validBefore, false);
  assert.equal(symCheck[0].valid, false);
  assert.match(symCheck[0].witness, /^invalid:/);

  const symPrepared = await inspectSeedSnapshots({
    coreEntry: CORE_ENTRY,
    stateRoot,
    roots: [repoRoot],
    prepare: true,
  });
  assert.equal(symPrepared[0].validBefore, false);
  assert.equal(symPrepared[0].valid, true);
  assert.equal(fs.lstatSync(fx.snapshotPath).isSymbolicLink(), false);
  assert.equal(fs.readFileSync(decoyTarget, 'utf8'), 'untouched-decoy');
  assert.ok(await readNavigationSnapshot(fx.navInput));
});

test('interrupted rebuild leaves no partial snapshot accepted and recovers cleanly on retry', async (t) => {
  const tmp = makeTempDir('satori-seed-interrupt-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const stateRoot = path.join(tmp, 'state');
  const repoRoot = path.join(tmp, 'repo-interrupt');
  const fx = await createSeedRoot(stateRoot, repoRoot, { prepareSnapshot: false });

  // Simulate leftover partial temp file from a prior crashed rebuild,
  // and verify partial/truncated snapshot files are never accepted.
  const staleTempPath = path.join(fx.generationDir, '.' + NAVIGATION_SNAPSHOT_FILE_NAME + '.99999.deadbeef.tmp');
  fs.writeFileSync(staleTempPath, Buffer.from('SATNAV01\x10\x00\x00\x00partial'));

  const before = await inspectSeedSnapshots({
    coreEntry: CORE_ENTRY,
    stateRoot,
    roots: [repoRoot],
    prepare: false,
  });
  assert.deepEqual(before, [
    { root: repoRoot, publicationId: fx.publicationId, validBefore: false, valid: false, witness: 'missing' },
  ]);

  // Create a deterministic interrupting Core wrapper that writes a partial temp file and aborts
  // during rebuild before any atomic rename can publish the navigation receipt.
  const shimDir = path.join(tmp, 'interrupt-core');
  fs.mkdirSync(path.join(shimDir, 'navigation'), { recursive: true });
  fs.mkdirSync(path.join(shimDir, 'generation'), { recursive: true });

  fs.writeFileSync(
    path.join(shimDir, 'navigation', 'snapshot.js'),
    `module.exports = require(${JSON.stringify(path.join(CORE_DIST, 'navigation', 'snapshot.js'))});\n`,
  );
  fs.writeFileSync(
    path.join(shimDir, 'generation', 'publication-store.js'),
    `module.exports = require(${JSON.stringify(path.join(CORE_DIST, 'generation', 'publication-store.js'))});\n`,
  );
  fs.writeFileSync(
    path.join(shimDir, 'navigation', 'store.js'),
    `
const fs = require('node:fs');
const path = require('node:path');
const realStore = require(${JSON.stringify(path.join(CORE_DIST, 'navigation', 'store.js'))});
class InterruptingNavigationStore extends realStore.JsonNavigationStore {
  constructor(opts) {
    super(opts);
    this._persistent = Boolean(opts && opts.persistentSnapshots);
  }
  async getRelationshipAdjacency(input) {
    if (this._persistent && input && input.navigationRoot) {
      const genDir = path.dirname(input.navigationRoot);
      fs.writeFileSync(
        path.join(genDir, '.' + ${JSON.stringify(NAVIGATION_SNAPSHOT_FILE_NAME)} + '.12345.interrupted.tmp'),
        Buffer.from('SATNAV01-truncated'),
      );
      throw new Error('Injected mid-rebuild interruption before atomic rename');
    }
    return super.getRelationshipAdjacency(input);
  }
}
module.exports = { ...realStore, JsonNavigationStore: InterruptingNavigationStore };
`,
  );
  const interruptingCoreEntry = path.join(shimDir, 'index.js');
  fs.writeFileSync(
    interruptingCoreEntry,
    `
const realCore = require(${JSON.stringify(CORE_ENTRY)});
const storeMod = require('./navigation/store.js');
module.exports = { ...realCore, JsonNavigationStore: storeMod.JsonNavigationStore };
`,
  );

  await assert.rejects(
    () => inspectSeedSnapshots({
      coreEntry: interruptingCoreEntry,
      stateRoot,
      roots: [repoRoot],
      prepare: true,
    }),
    /Injected mid-rebuild interruption/,
  );

  // Interrupted rebuild must not produce or accept any partial snapshot.
  const afterInterrupt = await inspectSeedSnapshots({
    coreEntry: CORE_ENTRY,
    stateRoot,
    roots: [repoRoot],
    prepare: false,
  });
  assert.deepEqual(afterInterrupt, [
    { root: repoRoot, publicationId: fx.publicationId, validBefore: false, valid: false, witness: 'missing' },
  ]);
  assert.equal(fs.existsSync(fx.snapshotPath), false);

  // Real Core recovers cleanly and cleans up stale .tmp files.
  const recovered = await inspectSeedSnapshots({
    coreEntry: CORE_ENTRY,
    stateRoot,
    roots: [repoRoot],
    prepare: true,
  });
  assert.equal(recovered[0].validBefore, false);
  assert.equal(recovered[0].valid, true);
  assert.equal(recovered[0].witness, statIdentity(fx.snapshotPath));
  assert.deepEqual(
    fs.readdirSync(fx.generationDir).filter((name) => name.endsWith('.tmp')),
    [],
  );
  assert.ok(await readNavigationSnapshot(fx.navInput));
});

test('throws on unaccounted roots, missing or corrupt authoritative inputs, and invalid arguments', async (t) => {
  const tmp = makeTempDir('satori-seed-errors-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const stateRoot = path.join(tmp, 'state');
  const repoRoot = path.join(tmp, 'repo-ok');
  const extraRoot = path.join(tmp, 'repo-extra');
  const fx = await createSeedRoot(stateRoot, repoRoot, { prepareSnapshot: true });
  await createSeedRoot(stateRoot, extraRoot, { publicationId: 'pub-extra', label: 'extra', prepareSnapshot: true });

  // Unaccounted root in stateRoot/publications
  await assert.rejects(
    () => inspectSeedSnapshots({ coreEntry: CORE_ENTRY, stateRoot, roots: [repoRoot], prepare: false }),
    /Unaccounted root/,
  );

  // Remove extra root so stateRoot now matches [repoRoot]
  fs.rmSync(path.join(stateRoot, 'publications', sha256(extraRoot)), { recursive: true, force: true });

  // Missing expected root in stateRoot
  await assert.rejects(
    () => inspectSeedSnapshots({ coreEntry: CORE_ENTRY, stateRoot, roots: [repoRoot, extraRoot], prepare: false }),
    /Missing authoritative publication root/,
  );

  // Argument validation
  await assert.rejects(
    () => inspectSeedSnapshots({ coreEntry: 'relative/index.js', stateRoot, roots: [repoRoot] }),
    /coreEntry must be an absolute path/,
  );
  await assert.rejects(
    () => inspectSeedSnapshots({ coreEntry: CORE_ENTRY, stateRoot, roots: [repoRoot + '/'] }),
    /absolute canonical path/,
  );
  await assert.rejects(
    () => inspectSeedSnapshots({ coreEntry: CORE_ENTRY, stateRoot, roots: [repoRoot, repoRoot] }),
    /Duplicate workspace root/,
  );

  // Canonical root mismatch in publication.json
  const pubJsonPath = path.join(fx.generationDir, 'publication.json');
  const pubData = JSON.parse(fs.readFileSync(pubJsonPath, 'utf8'));
  fs.writeFileSync(pubJsonPath, JSON.stringify({ ...pubData, canonicalRoot: extraRoot }, null, 2));
  await assert.rejects(
    () => inspectSeedSnapshots({ coreEntry: CORE_ENTRY, stateRoot, roots: [repoRoot], prepare: false }),
    /rejected|mismatch/i,
  );
  fs.writeFileSync(pubJsonPath, JSON.stringify(pubData, null, 2));

  // Missing authoritative navigation manifest throws even when snapshot exists and prepare=false
  const symManifest = path.join(fx.navigationRoot, 'manifest.json');
  fs.unlinkSync(symManifest);
  await assert.rejects(
    () => inspectSeedSnapshots({ coreEntry: CORE_ENTRY, stateRoot, roots: [repoRoot], prepare: false }),
    /Authoritative symbol registry check failed/i,
  );
});

test('supports historical compatible snapshot-capable and pre-snapshot Core variants', async (t) => {
  const tmp = makeTempDir('satori-seed-historical-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // Variant A: historical snapshot-capable Core (b04f4c63-like: index.js omits NAVIGATION_SNAPSHOT_FILE_NAME
  // and probeCurrentPublicationForPath; current.json uses activePublicationId; publication.json omits relationshipManifestHash)
  const stateA = path.join(tmp, 'state-hist-snap');
  const repoA = path.join(tmp, 'repo-hist-snap');
  const fxA = await createSeedRoot(stateA, repoA, {
    publicationId: 'pub-hist-a',
    label: 'hista',
    prepareSnapshot: false,
    useActivePublicationId: true,
    omitRelationshipManifestHash: true,
  });

  const histSnapCoreDir = path.join(tmp, 'hist-snap-core');
  fs.mkdirSync(path.join(histSnapCoreDir, 'navigation'), { recursive: true });
  fs.writeFileSync(
    path.join(histSnapCoreDir, 'navigation', 'store.js'),
    `module.exports = require(${JSON.stringify(path.join(CORE_DIST, 'navigation', 'store.js'))});\n`,
  );
  fs.writeFileSync(
    path.join(histSnapCoreDir, 'navigation', 'snapshot.js'),
    `module.exports = require(${JSON.stringify(path.join(CORE_DIST, 'navigation', 'snapshot.js'))});\n`,
  );
  const histSnapEntry = path.join(histSnapCoreDir, 'index.js');
  fs.writeFileSync(
    histSnapEntry,
    `
const store = require('./navigation/store.js');
const snap = require('./navigation/snapshot.js');
module.exports = {
  JsonNavigationStore: store.JsonNavigationStore,
  resolveNavigationSnapshotPath: snap.resolveNavigationSnapshotPath,
};
`,
  );

  const histBefore = await inspectSeedSnapshots({
    coreEntry: histSnapEntry,
    stateRoot: stateA,
    roots: [repoA],
    prepare: false,
  });
  assert.deepEqual(histBefore, [
    { root: repoA, publicationId: 'pub-hist-a', validBefore: false, valid: false, witness: 'missing' },
  ]);

  const histPrepared = await inspectSeedSnapshots({
    coreEntry: histSnapEntry,
    stateRoot: stateA,
    roots: [repoA],
    prepare: true,
  });
  assert.equal(histPrepared[0].validBefore, false);
  assert.equal(histPrepared[0].valid, true);
  assert.equal(histPrepared[0].witness, statIdentity(fxA.snapshotPath));

  const histAfter = await inspectSeedSnapshots({
    coreEntry: histSnapEntry,
    stateRoot: stateA,
    roots: [repoA],
    prepare: false,
  });
  assert.deepEqual(histAfter, [
    { root: repoA, publicationId: 'pub-hist-a', validBefore: true, valid: true, witness: histPrepared[0].witness },
  ]);

  // Variant B: historical pre-snapshot Core (1747421f-like: no navigation/snapshot.js,
  // JsonNavigationStore has getManifest + verifyRelationships without drainPendingSnapshotWrites)
  const stateB = path.join(tmp, 'state-pre-snap');
  const repoB = path.join(tmp, 'repo-pre-snap');
  await createSeedRoot(stateB, repoB, { publicationId: 'pub-pre-b', label: 'preb', prepareSnapshot: false });

  const preSnapCoreDir = path.join(tmp, 'pre-snap-core');
  fs.mkdirSync(path.join(preSnapCoreDir, 'navigation'), { recursive: true });
  fs.mkdirSync(path.join(preSnapCoreDir, 'generation'), { recursive: true });
  fs.writeFileSync(
    path.join(preSnapCoreDir, 'generation', 'publication-store.js'),
    `module.exports = require(${JSON.stringify(path.join(CORE_DIST, 'generation', 'publication-store.js'))});\n`,
  );
  fs.writeFileSync(
    path.join(preSnapCoreDir, 'navigation', 'store.js'),
    `
const realStore = require(${JSON.stringify(path.join(CORE_DIST, 'navigation', 'store.js'))});
class LegacyNavigationStore {
  constructor() {
    this._inner = new realStore.JsonNavigationStore({ persistentSnapshots: false });
  }
  getManifest(input) { return this._inner.getManifest(input); }
  verifyRelationships(input) { return this._inner.verifyRelationships(input); }
}
module.exports = { JsonNavigationStore: LegacyNavigationStore };
`,
  );
  const preSnapEntry = path.join(preSnapCoreDir, 'index.js');
  fs.writeFileSync(
    preSnapEntry,
    `
const { JsonNavigationStore } = require('./navigation/store.js');
module.exports = { JsonNavigationStore };
`,
  );

  const preSnapRes = await inspectSeedSnapshots({
    coreEntry: preSnapEntry,
    stateRoot: stateB,
    roots: [repoB],
    prepare: true,
  });
  assert.deepEqual(preSnapRes, [
    { root: repoB, publicationId: 'pub-pre-b', validBefore: false, valid: false, witness: 'unsupported' },
  ]);

  // Even with pre-snapshot historical Core, unaccounted roots must still throw.
  await createSeedRoot(stateB, path.join(tmp, 'repo-unaccounted'), { publicationId: 'pub-extra', label: 'ex' });
  await assert.rejects(
    () => inspectSeedSnapshots({ coreEntry: preSnapEntry, stateRoot: stateB, roots: [repoB], prepare: false }),
    /Unaccounted root/,
  );
});

test('registered corruption damages only a valid derived copy and the installed reader rejects it', async (t) => {
  const tmp = makeTempDir('satori-seed-control-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const root = path.join(tmp, 'root');
  const source = path.join(tmp, 'source');
  const seed = await createSeedRoot(source, root, { prepareSnapshot: true });
  const stateRoot = path.join(tmp, 'copy');
  fs.cpSync(source, stateRoot, { recursive: true });
  const original = statIdentity(seed.snapshotPath);
  const options = { coreEntry: CORE_ENTRY, stateRoot, roots: [root] };
  const [damaged] = await inspectSeedSnapshots({ ...options, prepare: true, corrupt: true });
  assert.equal(damaged.validBefore, false);
  assert.equal(damaged.valid, false);
  assert.match(damaged.witness, /^invalid:/);
  assert.deepEqual(await inspectSeedSnapshots(options), [damaged]);
  assert.equal(statIdentity(seed.snapshotPath), original);
  assert.ok(await readNavigationSnapshot(seed.navInput));
  const [restored] = await inspectSeedSnapshots({ ...options, prepare: true });
  assert.equal(restored.valid, true);
  assert.equal(restored.publicationId, seed.publicationId);
});
