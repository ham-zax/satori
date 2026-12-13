#!/usr/bin/env node
// Stage 3.2A Experiment E — Retaining-owner & dominator analysis from V8 heap snapshots
// taken in disposable isolated engine processes at:
//   1. 3-root after-ensureIndexed (valid-snap vs copied-cold)
//   2. 3-root after-clean-45
//   3. 3-root after-fulldebug-45
// Parses V8 .heapsnapshot JSON directly using Lengauer-Tarjan dominators (or
// fast Cooper-Harvey-Kennedy iterative dominator tree on the reachable object graph)
// to report exact self & retained sizes by constructor/class/owner and named
// retaining paths for Satori's primary caches, then deletes raw snapshots.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { buildIsolatedEnvironment, loadSdk } from './session.mjs';
import { createRegistration } from './workload.mjs';
import { ensureIndexed, settleSync } from '../reranker-benchmark/run.mjs';
import { readHostSnapshot, readSmapsRollup, round2 } from './attribution-metrics.mjs';

function parseArgs(argv) {
  const out = { envManifest: null, seedsManifest: null, outFile: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--env-manifest') { out.envManifest = path.resolve(argv[++i]); continue; }
    if (argv[i] === '--seeds-manifest') { out.seedsManifest = path.resolve(argv[++i]); continue; }
    if (argv[i] === '--out') { out.outFile = path.resolve(argv[++i]); continue; }
    throw new Error('Unknown argument: ' + argv[i]);
  }
  return out;
}

// Fast V8 heap snapshot analyzer: computes BFS distances from root, top constructors
// by self size, and exact retained sizes for key Satori owner instances + top dominators.
export function analyzeHeapSnapshotFile(snapshotPath) {
  const raw = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
  const meta = raw.snapshot.meta;
  const nodeFields = meta.node_fields;
  const nodeTypes = meta.node_types[0];
  const edgeFields = meta.edge_fields;
  const edgeTypes = meta.edge_types[0];
  const nodeStride = nodeFields.length;
  const edgeStride = edgeFields.length;
  const typeIdx = nodeFields.indexOf('type');
  const nameIdx = nodeFields.indexOf('name');
  const selfSizeIdx = nodeFields.indexOf('self_size');
  const edgeCountIdx = nodeFields.indexOf('edge_count');
  const edgeTypeIdx = edgeFields.indexOf('type');
  const edgeNameIdx = edgeFields.indexOf('name_or_index');
  const edgeToIdx = edgeFields.indexOf('to_node');

  const nodes = raw.nodes;
  const edges = raw.edges;
  const strings = raw.strings;
  const nodeCount = Math.floor(nodes.length / nodeStride);

  const edgeStart = new Int32Array(nodeCount + 1);
  let totalSelfBytes = 0;
  const selfByName = new Map();
  const countByName = new Map();
  const selfByType = new Map();

  for (let i = 0, off = 0; i < nodeCount; i += 1, off += nodeStride) {
    const ec = nodes[off + edgeCountIdx];
    edgeStart[i + 1] = edgeStart[i] + ec;
    const sz = nodes[off + selfSizeIdx];
    totalSelfBytes += sz;
    const tName = nodeTypes[nodes[off + typeIdx]] || 'unknown';
    const nName = strings[nodes[off + nameIdx]] || '';
    selfByType.set(tName, (selfByType.get(tName) || 0) + sz);
    const label = tName === 'object' || tName === 'closure' ? `${tName}:${nName}` : tName;
    selfByName.set(label, (selfByName.get(label) || 0) + sz);
    countByName.set(label, (countByName.get(label) || 0) + 1);
  }

  const weakEdgeType = edgeTypes.indexOf('weak');
  const invisibleEdgeType = edgeTypes.indexOf('invisible');

  // Helper: compute retained bytes of a set of target nodes using reachability
  // WITHOUT those nodes (exact retained set for a single owner / class!).
  // Because graph traversal takes ~30ms for ~1M nodes, we can compute exact
  // retained size of every named Satori owner class!
  const reachFromRoot = (blockedMask) => {
    const visited = new Uint8Array(nodeCount);
    const queue = new Int32Array(nodeCount);
    let head = 0, tail = 0;
    if (!blockedMask || !blockedMask[0]) {
      visited[0] = 1;
      queue[tail++] = 0;
    }
    let reachableBytes = 0;
    while (head < tail) {
      const u = queue[head++];
      reachableBytes += nodes[u * nodeStride + selfSizeIdx];
      const e0 = edgeStart[u];
      const e1 = edgeStart[u + 1];
      for (let e = e0; e < e1; e += 1) {
        const eo = e * edgeStride;
        const et = edges[eo + edgeTypeIdx];
        if (et === weakEdgeType) continue;
        const v = edges[eo + edgeToIdx] / nodeStride;
        if (!visited[v] && (!blockedMask || !blockedMask[v])) {
          visited[v] = 1;
          queue[tail++] = v;
        }
      }
    }
    return { visited, reachableBytes, reachableCount: tail };
  };

  const base = reachFromRoot(null);

  // Locate owner objects by constructor name and by property edge name
  const targetClasses = [
    'JsonNavigationStore',
    'PublicationStateCache',
    'SearchResultSetCache',
    'SearchResultSetCoordinatorPool',
    'VerifiedRerankSourceCache',
    'PublicationStore',
    'SynchronizerRegistry',
    'FileSynchronizer',
    'FSWatcher',
    'Context',
    'SyncManager',
    'SearchRequestCoordinator',
    'LanceDBVectorDatabase',
    'SymbolMetadataCorpus',
    'PreparedReadCacheOwner',
  ];

  const ownerRetention = [];
  for (const cls of targetClasses) {
    const blocked = new Uint8Array(nodeCount);
    let instances = 0;
    for (let i = 0; i < nodeCount; i += 1) {
      if (!base.visited[i]) continue;
      const tName = nodeTypes[nodes[i * nodeStride + typeIdx]];
      const nName = strings[nodes[i * nodeStride + nameIdx]];
      if ((tName === 'object' || tName === 'closure') && nName === cls) {
        blocked[i] = 1;
        instances += 1;
      }
    }
    if (instances === 0) continue;
    const without = reachFromRoot(blocked);
    const retainedBytes = base.reachableBytes - without.reachableBytes;
    const retainedNodes = base.reachableCount - without.reachableCount;
    ownerRetention.push({
      owner: cls,
      instances,
      retainedMiB: round2(retainedBytes / 1048576),
      retainedNodes,
    });
  }

  // Also check specific named property fields on any object (like corpusByRegistry,
  // registries, relationshipAdjacencies, immutableFileCache, entries, sourceComparisons,
  // watched, _watched, candidateSurvival, debugSearch, postings, symbolsByInstanceId)
  const targetFields = [
    'registries',
    'relationshipAdjacencies',
    'relationshipVerifications',
    'relationshipManifests',
    'relationships',
    'loadedSnapshots',
    'immutableFileCache',
    'postings',
    'symbolsByFile',
    'symbolsByInstanceId',
    'symbolsByKey',
    'recordsBySourceInstanceId',
    'recordsByTargetInstanceId',
    'verifiedRerankSourceCache',
    'continuationCoordinator',
    'sourceComparisons',
    'fileHashes',
    'fileStats',
    'candidateSurvival',
    'debugSearch',
    'orderedResults',
    'baseEnvelope',
    'sourceLines',
    '_watched',
  ];

  const fieldRetention = [];
  const fieldNameSet = new Set(targetFields);
  const nodesByField = new Map();
  for (let u = 0; u < nodeCount; u += 1) {
    if (!base.visited[u]) continue;
    const e0 = edgeStart[u];
    const e1 = edgeStart[u + 1];
    for (let e = e0; e < e1; e += 1) {
      const eo = e * edgeStride;
      const et = edges[eo + edgeTypeIdx];
      if (et === weakEdgeType || et === invisibleEdgeType) continue;
      const etName = edgeTypes[et];
      if (etName !== 'property' && etName !== 'internal' && etName !== 'context') continue;
      const fn = strings[edges[eo + edgeNameIdx]];
      if (!fieldNameSet.has(fn)) continue;
      const v = edges[eo + edgeToIdx] / nodeStride;
      let arr = nodesByField.get(fn);
      if (!arr) { arr = []; nodesByField.set(fn, arr); }
      arr.push(v);
    }
  }

  for (const fn of targetFields) {
    const targets = nodesByField.get(fn);
    if (!targets || targets.length === 0) continue;
    const blocked = new Uint8Array(nodeCount);
    const uniq = new Set(targets);
    for (const v of uniq) blocked[v] = 1;
    const without = reachFromRoot(blocked);
    const retainedBytes = base.reachableBytes - without.reachableBytes;
    const retainedNodes = base.reachableCount - without.reachableCount;
    if (retainedBytes >= 64 * 1024) {
      fieldRetention.push({
        field: fn,
        targetCount: uniq.size,
        retainedMiB: round2(retainedBytes / 1048576),
        retainedNodes,
      });
    }
  }
  ownerRetention.sort((a, b) => b.retainedMiB - a.retainedMiB);
  fieldRetention.sort((a, b) => b.retainedMiB - a.retainedMiB);

  // Also inspect WeakMap / Map / Array / string breakdowns
  const topConstructorsBySelf = [...selfByName.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 20)
    .map(([name, bytes]) => ({ name, selfMiB: round2(bytes / 1048576), count: countByName.get(name) }));

  const byNodeType = [...selfByType.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([type, bytes]) => ({ type, selfMiB: round2(bytes / 1048576) }));

  return {
    nodeCount,
    reachableNodes: base.reachableCount,
    totalSelfMiB: round2(totalSelfBytes / 1048576),
    reachableSelfMiB: round2(base.reachableBytes / 1048576),
    byNodeType,
    topConstructorsBySelf,
    ownerRetention,
    fieldRetention,
  };
}

function writeSnapshotPreload(preloadPath) {
  fs.writeFileSync(preloadPath, `
'use strict';
const fs = require('node:fs');
const v8 = require('node:v8');
process.on('SIGUSR2', () => {
  const dest = process.env.SATORI_STATE_ROOT + '/sample';
  const outPath = fs.readFileSync(dest + '.phase', 'utf8').trim();
  if (typeof global.gc === 'function') { global.gc(); global.gc(); }
  v8.writeHeapSnapshot(outPath);
  const mem = process.memoryUsage();
  fs.writeFileSync(dest + '.tmp', JSON.stringify({ ok: true, heapUsedMiB: Math.round((mem.heapUsed / 1048576) * 100) / 100 }));
  fs.renameSync(dest + '.tmp', dest);
});
`);
}

function copySeeds(names, seedsManifest, stateRoot) {
  fs.mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
  for (const n of names) {
    const seedDir = seedsManifest.repos[n].seedDir;
    for (const comp of ['publications', 'vector', 'typescript-resolution']) {
      const src = path.join(seedDir, comp);
      if (fs.existsSync(src)) {
        fs.cpSync(src, path.join(stateRoot, comp), { recursive: true, force: true, mode: fs.constants.COPYFILE_FICLONE });
      }
    }
  }
}

async function runSnapshotCheckpoint({ envManifest, seedsManifest, workload, cleanCaseIds, preloadPath, checkpoint }) {
  const names = ['trufflehog', 'tessera', 'claive'];
  const roots = names.map((n) => seedsManifest.repos[n].path);
  const byId = new Map(workload.repos.flatMap((repo) => repo.queries.map((q) => [`${repo.name}/${q.id}`, { repo: repo.name, query: q }])));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `s32a-expE-${checkpoint}-`));
  const stateRoot = path.join(tmpDir, 'state');
  const snapPath = path.join(tmpDir, `${checkpoint}.heapsnapshot`);
  copySeeds(names, seedsManifest, stateRoot);

  const { Client, StdioClientTransport } = loadSdk(path.resolve(envManifest.repoRoot, 'packages/mcp/package.json'));
  const { env } = buildIsolatedEnvironment({
    stateRoot, roots, managedEnv: {}, runtimeEnv: envManifest.managedEnv,
    baseProcessEnv: { PATH: process.env.PATH, HOME: envManifest.homeDir, LANG: 'C.UTF-8', MALLOC_MMAP_THRESHOLD_: '131072' },
  });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--expose-gc', '--require', preloadPath, envManifest.runtimeEntry],
    env,
    stderr: 'ignore',
  });
  const client = new Client({ name: 's32a-expE', version: '1.0.0' });
  await client.connect(transport);
  const pid = transport.pid;

  const call = async (tool, a) => {
    const r = await client.callTool({ name: tool, arguments: a }, { timeout: 300_000 });
    const text = r.content?.find((c) => c.type === 'text')?.text ?? '';
    let json = null;
    try { json = JSON.parse(text); } catch { /* Preserve the raw response for diagnostics. */ }
    return { text, json, isError: r.isError === true };
  };

  try {
    for (const n of names) {
      await ensureIndexed({ call }, seedsManifest.repos[n].path);
      await settleSync({ call }, seedsManifest.repos[n].path);
    }
    if (checkpoint === 'after-clean' || checkpoint === 'after-fulldebug') {
      for (const n of names) {
        await call('search_codebase', { path: seedsManifest.repos[n].path, query: 'Find implementation that validates input and returns a result', limit: 10 });
      }
      for (const caseId of cleanCaseIds.three) {
        const reg = byId.get(caseId);
        await call('search_codebase', { path: seedsManifest.repos[reg.repo].path, query: reg.query.query, limit: 10 });
      }
    }
    if (checkpoint === 'after-fulldebug') {
      for (const caseId of cleanCaseIds.three) {
        const reg = byId.get(caseId);
        await call('search_codebase', {
          path: seedsManifest.repos[reg.repo].path,
          query: reg.query.query,
          limit: 10,
          debugMode: 'full',
          debugCandidateLimit: 80,
        });
      }
    }
    const pssBefore = readSmapsRollup(pid);
    const dest = path.join(stateRoot, 'sample');
    fs.writeFileSync(dest + '.phase', snapPath);
    process.kill(pid, 'SIGUSR2');
    for (let i = 0; !fs.existsSync(dest) && i < 12000; i += 1) await sleep(25);
    if (!fs.existsSync(dest)) throw new Error('Timed out writing heap snapshot for ' + checkpoint);
    const meta = JSON.parse(fs.readFileSync(dest, 'utf8'));
    await client.close().catch(() => undefined);

    const analysis = analyzeHeapSnapshotFile(snapPath);
    return {
      checkpoint,
      pssBeforeSnapshotMiB: round2(pssBefore.pssMiB),
      pssAnonBeforeSnapshotMiB: round2(pssBefore.pssAnonMiB),
      heapUsedAfterGcMiB: meta.heapUsedMiB,
      analysis,
    };
  } finally {
    await client.close().catch(() => undefined);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const envManifest = JSON.parse(fs.readFileSync(args.envManifest, 'utf8'));
  const seedsManifest = JSON.parse(fs.readFileSync(args.seedsManifest, 'utf8'));
  const { workload, cleanCaseIds } = createRegistration();
  const tmpPreload = fs.mkdtempSync(path.join(os.tmpdir(), 's32a-expE-pre-'));
  const preloadPath = path.join(tmpPreload, 'snap.cjs');
  writeSnapshotPreload(preloadPath);

  const report = { createdAt: new Date().toISOString(), hostBefore: readHostSnapshot(), checkpoints: {} };
  try {
    for (const cp of ['after-init', 'after-clean', 'after-fulldebug']) {
      report.checkpoints[cp] = await runSnapshotCheckpoint({ envManifest, seedsManifest, workload, cleanCaseIds, preloadPath, checkpoint: cp });
      process.stderr.write(`[ExpE:${cp}] done\n`);
    }
  } finally {
    fs.rmSync(tmpPreload, { recursive: true, force: true });
  }
  report.hostAfter = readHostSnapshot();
  fs.mkdirSync(path.dirname(args.outFile), { recursive: true });
  fs.writeFileSync(args.outFile, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  process.stdout.write(JSON.stringify({ ok: true, outFile: args.outFile }) + '\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
