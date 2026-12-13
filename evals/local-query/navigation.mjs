// After building Core and MCP, run node evals/local-query/navigation.mjs SEEDS_MANIFEST [PASSES]
// SATORI_EVAL_PRODUCTION=1 compares the shipped reader with V8 snapshots in fresh processes.
// SATORI_EVAL_BINARY=1 compares snapshots, mapped JSON, mapped JSON + Rust ranking and binary + Rust ranking.
// SATORI_EVAL_REPEAT_DECODE=1 disables per-batch row sharing for the control.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { loadavg, tmpdir } from 'node:os';
import { join } from 'node:path';
import { findExactRegistryMatch } from '../../packages/mcp/dist/core/search/exact-registry.js';
import { lookupOwnerStructuralRelationships } from '../../packages/mcp/dist/core/search-rerank-adjacency.js';
import { rankSymbolMetadataBm25 } from '../../packages/mcp/dist/core/search-symbol-metadata-bm25.js';
import { buildIndex, openIndex } from './navigation-index.mjs';
import { buildMappedAddon } from './navigation-mapped.mjs';

const require = createRequire(new URL('../../packages/core/dist/index.js', import.meta.url));
const { JsonNavigationStore } = require('./navigation/store.js');
const snapshots = require('./navigation/snapshot.js');
const { getGraphNeighbors, getRelationshipsForSymbol } = require('./navigation/query.js');
const { projectRelationshipAdjacencyShard } = require('./navigation/relationship-adjacency.js');
const binary = require.resolve('../assets/local-query/linux-' + process.arch + '/query');
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const production = process.env.SATORI_EVAL_PRODUCTION === '1';
const { registryLookupView, snapshotSymbols, selectSnapshotEdges } = require('./navigation/snapshot-index.js');
const arms = production ? ['snapshot', 'native'] : process.env.SATORI_EVAL_BINARY ? ['snapshot', 'mapped', 'binary', 'ranked'] : ['snapshot', 'rust', 'sqlite', 'mapped'];
const now = () => performance.now();

async function read(store, input) {
  const reg = await store.getManifest(input);
  assert.equal(reg.status, 'ok');
  const request = { ...input, expectedSymbolRegistryManifestHash: reg.manifestHash };
  const verification = await store.verifyRelationships(request);
  assert.equal(verification.status, 'ok');
  const graph = await store.getRelationshipAdjacency(request);
  assert.equal(graph.status, 'ok');
  return { reg, graph, verification, request };
}

function sample({ reg: { registry }, graph: { adjacency } }, ids) {
  function edges(id, incoming) {
    const records = production ? selectSnapshotEdges(adjacency, incoming ? undefined : id, incoming ? id : undefined) : undefined;
    if (!records) return (incoming ? adjacency.recordsByTargetInstanceId : adjacency.recordsBySourceInstanceId).get(id);
    const compact = projectRelationshipAdjacencyShard(records);
    return compact.length ? compact : undefined;
  }
  return ids.map(id => {
    const symbol = registry.symbolsByInstanceId.get(id);
    assert(symbol);
    return [symbol, registry.symbolsByFile.get(symbol.file), registry.symbolsByName.get(symbol.name),
      registry.symbolsByKey.get(symbol.symbolKey), registry.symbolsByQualifiedName.get(symbol.qualifiedName),
      registry.symbolsByLabel.get(symbol.label), edges(id, false),
      edges(id, true), lookupOwnerStructuralRelationships(adjacency, id)];
  });
}

async function exact(store, { request, reg }, id, query) {
  const result = await store.getSymbolByInstanceId({ ...request, symbolInstanceId: id });
  assert.equal(result.status, 'ok');
  const match = semanticQuery => findExactRegistryMatch({ registry: reg.registry, semanticQuery, quotedLiteralPhrases: [],
    intent: 'identifier', operators: { path: [] }, lexicalTerms: [semanticQuery], filterSymbol: () => true });
  const hit = match(id);
  assert.equal(hit.status, 'hit');
  assert.equal(hit.symbol.symbolInstanceId, id);
  const named = match(query);
  assert.equal(named.reason, 'symbol_name');
  return [result.symbol, hit, named];
}

async function references(store, { request }, ids, index) {
  const output = [];
  for (const id of ids) {
    // Narrow the input to Core's existing final filter and sort for this one selector.
    const navigationStore = index ? { getRelationships: () => index.forSymbol(id) } : store;
    const result = await getRelationshipsForSymbol({ ...request, navigationStore,
      sourceInstanceId: id, targetInstanceId: id, direction: 'both' });
    assert.equal(result.status, 'ok');
    assert(result.records.length);
    output.push(result.records);
  }
  return output;
}

function scan({ reg }, query) {
  const hits = rankSymbolMetadataBm25({ registry: reg.registry, registryManifestHash: reg.manifestHash,
    query, limit: 12, accepts: () => true });
  assert(hits.length);
  return hits;
}

async function traverse(store, view, ids) {
  const output = [];
  for (const id of ids.slice(0, 8)) {
    for (const direction of ['both', 'callers', 'callees']) {
      const result = await getGraphNeighbors({ ...view.request, navigationStore: store,
        symbolInstanceId: id, depth: 3, direction, limit: 24, maxTestCallers: 3 });
      assert.equal(result.status, 'ok');
      output.push(result);
    }
  }
  return output;
}

async function seed(dir, repo, addon) {
  const generation = join(dir, repo.publicationId);
  const [hash] = fs.readdirSync(join(repo.seedDir, 'publications')).filter(n => /^[a-f0-9]{64}$/.test(n));
  const source = join(repo.seedDir, 'publications', hash, 'generations', repo.publicationId);
  const navigationRoot = join(generation, 'navigation');
  fs.cpSync(join(source, 'navigation'), navigationRoot, { recursive: true });
  const pub = JSON.parse(fs.readFileSync(join(source, 'publication.json')));
  const input = { normalizedRootPath: repo.path, navigationRoot, publicationId: repo.publicationId,
    expectedRelationshipManifestHash: pub.navigation.relationshipManifestHash };
  const store = new JsonNavigationStore({ persistentSnapshots: true });
  const data = await read(store, input);
  await store.drainPendingSnapshotWrites();
  const snapshot = join(generation, snapshots.NAVIGATION_SNAPSHOT_FILE_NAME);
  assert(await snapshots.readNavigationSnapshot(input));
  const relationships = await store.getRelationships(data.request);
  assert.equal(relationships.status, 'ok');
  const witness = await snapshots.captureNavigationDirectoryWitness(navigationRoot);
  assert(witness);
  const artifacts = { snapshot: { bytes: fs.statSync(snapshot).size } };
  if (production) {
    const native = snapshot + '.native';
    fs.renameSync(snapshot, native);
    assert(await snapshots.writeNavigationSnapshot({ ...input, initialWitness: witness, registry: data.reg,
      adjacency: data.graph, verification: data.verification }));
    artifacts.native = { file: native, bytes: fs.statSync(native).size };
    artifacts.snapshot = { file: snapshot + '.baseline', bytes: fs.statSync(snapshot).size };
    fs.renameSync(snapshot, artifacts.snapshot.file);
  }
  const layouts = production ? [] : arms.slice(1);
  const times = new Map(layouts.map(a => [a, []]));
  const builds = production ? 0 : layouts.includes('binary') ? 3 : 1;
  for (let i = 0; i < builds; i++) {
    for (const arm of layouts) {
      const start = now();
      const artifact = buildIndex(arm, generation, binary, data.reg, data.graph, data.verification, relationships, witness, input);
      times.get(arm).push(now() - start);
      if (artifacts[arm]) assert.equal(artifact.sha256, artifacts[arm].sha256);
      artifacts[arm] = artifact;
      if (i + 1 < builds) fs.unlinkSync(artifact.file);
    }
    layouts.push(layouts.shift());
  }
  for (const [arm, samples] of times) artifacts[arm].buildMs = samples.sort((a,b) => a-b)[Math.floor(builds/2)];
  if (!production) artifacts.mapped.addon = addon;
  if (artifacts.binary) artifacts.binary.addon = artifacts.ranked.addon = addon;
  const keys = [...data.graph.adjacency.recordsBySourceInstanceId.keys()];
  assert(keys.length >= 128);
  const ids = Array.from({ length: 64 }, (_, i) => keys[Math.floor(i * keys.length / 64)]);
  const other = Array.from({ length: 64 }, (_, i) => keys[Math.floor((i + 0.5) * keys.length / 64)]);
  assert.equal(new Set([...ids, ...other]).size, 128);
  const query = data.reg.registry.symbols.find(s => s.kind !== 'file' && /^[A-Z][A-Za-z0-9]+$/.test(s.name)
    && data.reg.registry.symbolsByName.get(s.name)?.length === 1).name;
  const expected = {
    ...(production ? { graph: digest(await traverse(store, data, ids)) } : {}),
    exact: digest(await exact(store, data, ids[0], query)), sample: digest(sample(data, ids)),
    other: digest(sample(data, other)), references: digest(await references(store, data, ids)), scan: digest(scan(data, query)),
  };
  return { input, ids, other, query, artifacts, expected };
}

function usage() {
  global.gc();
  return { heap: process.memoryUsage().heapUsed / 1048576,
    pss: Number(fs.readFileSync('/proc/self/smaps_rollup', 'utf8').match(/^Pss:\s+(\d+)/m)[1]) / 1024 };
}

async function measure(inputs, variant) {
  const arm = variant.startsWith('mapped') ? 'mapped' : variant;
  const load = loadavg();
  const indexes = new Map();
  // Isolate representation costs from process.availableMemory() fluctuations.
  const store = new JsonNavigationStore({ persistentSnapshots: true, lowMemoryThresholdBytes: 0 });
  const original = snapshots.readNavigationSnapshot;
  let opens = 0;
  if (!production) snapshots.readNavigationSnapshot = async input => {
    opens++;
    if (arm === 'snapshot') {
      const snapshot = await original(input);
      assert(snapshot);
      return snapshot;
    }
    const item = inputs.find(x => x.input.navigationRoot === input.navigationRoot);
    assert.equal(input.publicationId, item.input.publicationId);
    assert.equal(input.normalizedRootPath, item.input.normalizedRootPath);
    const index = await openIndex(arm, item.artifacts[arm], item.input,
      snapshots.verifyNavigationDirectoryWitness, projectRelationshipAdjacencyShard, variant === 'mapped-scalar');
    indexes.set(input.navigationRoot, index);
    return index.snapshot;
  };
  try {
    if (production) {
      for (const { input, artifacts } of inputs) {
        const dest = join(input.navigationRoot, '..', snapshots.NAVIGATION_SNAPSHOT_FILE_NAME);
        fs.rmSync(dest, { force: true });
        fs.linkSync(artifacts[arm].file, dest);
      }
    }
    const before = usage();
    const start = now();
    const views = [];
    for (const { input } of inputs) views.push(await read(store, input));
    const wakeMs = now() - start;
    if (production) for (const view of views) {
      assert.equal(snapshotSymbols.has(view.reg.registry), arm === 'native');
      view.reg = { ...view.reg, registry: registryLookupView(view.reg.registry) };
    }
    assert.equal(opens, production ? 0 : inputs.length);
    assert.equal(store.getPendingSnapshotWriteCount(), 0);
    if (!production && arm !== 'snapshot') assert.equal(indexes.size, inputs.length);
    async function checked(name, run) {
      const t = now();
      const results = [];
      for (const [i, item] of inputs.entries()) results.push(await run(views[i], item));
      const ms = now() - t;
      assert.deepEqual(results.map(digest), inputs.map(x => x.expected[name]), name);
      return ms;
    }
    const exactMs = await checked('exact', (v, x) => exact(store, v, x.ids[0], x.query));
    const point = usage();
    const lookup = (v, x, ids = x.ids) => {
      const run = (view = v) => sample(view, ids);
      const index = indexes.get(x.input.navigationRoot);
      return index && !process.env.SATORI_EVAL_REPEAT_DECODE
        ? index.sampleBatch(run, ids, ['mapped-reuse', 'binary', 'ranked'].includes(variant) ? 4 * 1024 * 1024 : 0) : run();
    };
    const sampleMs = await checked('sample', lookup);
    const decoded = [...indexes.values()].map(index => index.stats.symbols);
    const warm = now();
    for (let i = 0; i < 10; i++) views.forEach((v, j) => lookup(v, inputs[j]));
    const warmMs = (now() - warm) / 10;
    const otherMs = await checked('other', (v, x) => lookup(v, x, x.other));
    const revisitMs = await checked('sample', lookup);
    const after = usage();
    const peakMiB = process.resourceUsage().maxRSS / 1024;
    const referencesMs = await checked('references', async (v, x) => {
      const result = await references(store, v, x.ids, indexes.get(x.input.navigationRoot));
      if (production) assert.equal(store.hasResidentRelationships(v.request), arm === 'snapshot');
      return result;
    });
    for (const index of indexes.values()) assert.equal(index.stats.scans, 0);
    const refs = usage();
    const rank = (v,x) => indexes.get(x.input.navigationRoot)?.rank?.(x.query) ?? scan(v, x.query);
    const scanMs = await checked('scan', rank);
    const warmRankMs = await checked('scan', rank);
    for (const index of indexes.values()) assert.equal(index.stats.scans, index.rank ? 0 : 1);
    const end = usage();
    const endPeakMiB = process.resourceUsage().maxRSS / 1024;
    // Graph traversal follows the original measurement window.
    if (production && arm === 'native') await checked('graph', async (v, x) => {
      const result = await traverse(store, v, x.ids);
      assert.equal(store.hasResidentRelationships(v.request), false);
      return result;
    });
    assert.equal(opens, production ? 0 : inputs.length);
    console.log(JSON.stringify({ arm: variant, roots: inputs.length, load, wakeMs, exactMs, sampleMs, warmMs, referencesMs, scanMs,
      warmRankMs, buildMs: inputs.reduce((s,r) => s + (r.artifacts[arm].buildMs ?? 0), 0), decoded, otherMs, revisitMs, pointPssMiB: point.pss - before.pss, pointHeapMiB: point.heap - before.heap,
      heapMiB: after.heap - before.heap, pssMiB: after.pss - before.pss, peakMiB,
      refsPssMiB: refs.pss - before.pss, endPssMiB: end.pss - before.pss,
      endPeakMiB,
      bytes: inputs.reduce((s, r) => s + r.artifacts[arm].bytes, 0) }));
  } finally {
    snapshots.readNavigationSnapshot = original;
    for (const index of indexes.values()) index.close();
  }
}

const [, script, seeds, passes = '3', variant, roots] = process.argv;
if (variant) {
  await measure(JSON.parse(fs.readFileSync(seeds)).slice(0, Number(roots)), variant);
} else {
  const dir = fs.mkdtempSync(join(tmpdir(), 'satori-nav-probe-'));
  try {
    assert(Number.isSafeInteger(Number(passes)) && Number(passes) > 0);
    const inputs = [];
    const addon = production ? undefined : process.env.SATORI_EVAL_MAPPED_ADDON || buildMappedAddon(dir);
    for (const repo of Object.values(JSON.parse(fs.readFileSync(seeds)).repos)) inputs.push(await seed(dir, repo, addon));
    assert(inputs.length > 0);
    const file = join(dir, 'inputs.json');
    fs.writeFileSync(file, JSON.stringify(inputs));
    if (production) assert.equal(arms.length, 2);
    else if (arms.includes('binary')) arms.splice(arms.indexOf('mapped'), 1, 'mapped-reuse');
    else arms.push('mapped-scalar', 'mapped-reuse');
    for (let i = 0; i < Number(passes); i++) {
      for (const count of new Set([1, inputs.length])) {
        for (const arm of arms) execFileSync(process.execPath,
          ['--expose-gc', script, file, passes, arm, String(count)], { stdio: 'inherit' });
      }
      arms.push(arms.shift());
    }
    // Negative controls on private copies, after the last timed reader closes.
    const { input, artifacts } = inputs[0];
    fs.writeFileSync(join(input.navigationRoot, 'drift'), '', { flag: 'wx' });
    if (production) {
      const dest = join(input.navigationRoot, '..', snapshots.NAVIGATION_SNAPSHOT_FILE_NAME);
      fs.rmSync(dest);
      fs.linkSync(artifacts.native.file, dest);
      assert.equal(await snapshots.readNavigationSnapshot(input), null);
      fs.unlinkSync(join(input.navigationRoot, 'drift'));
      assert(await snapshots.readNavigationSnapshot(input));
      fs.appendFileSync(dest, 'corrupt');
      assert.equal(await snapshots.readNavigationSnapshot(input), null);
    }
    for (const arm of production ? [] : Object.keys(artifacts).filter(a => a !== 'snapshot')) {
      const artifact = artifacts[arm];
      const open = () => openIndex(arm, artifact, input,
        snapshots.verifyNavigationDirectoryWitness, projectRelationshipAdjacencyShard);
      await assert.rejects(open, /witness mismatch/);
      fs.appendFileSync(artifact.file, 'corrupt');
      await assert.rejects(open, /checksum mismatch/);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
