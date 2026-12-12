#!/usr/bin/env node
// Stage 3.2 closeout targeted residual drilldown (R1, R2, R3):
// - R1: Controlled 3-root snapshot prefetch A/B under MALLOC_MMAP_THRESHOLD_=131072
//   (identical 3 configured roots, identical publications, identical root-0 narrow query,
//   prefetch OFF vs ON, plus post-handoff expiry and all-3-roots queried steady state).
// - R2: LanceDB narrow vs full projection & Arrow/JSON materialization under MALLOC_MMAP_THRESHOLD_=131072.
// - R3: Direct-engine mapping-level anonymous PSS dissection (non-overlapping /proc/<pid>/smaps
//   VMA buckets including exact 256 KiB anonymous VMAs, separated from non-additive V8 & glibc counters,
//   plus post-release reuse test).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import {
  parseMallocInfoSummary,
  readHostSnapshot,
  readProcStatusMetrics,
  readSmapsGrouped,
  readSmapsRollup,
  readV8MemorySnapshot,
  round2,
  summarizeRequiredNumericValues,
} from './attribution-metrics.mjs';
import { buildIsolatedEnvironment, loadSdk } from './session.mjs';
import { createRegistration } from './workload.mjs';
import { ensureIndexed } from '../reranker-benchmark/run.mjs';

const SELF = fileURLToPath(import.meta.url);

function parseArgs(argv) {
  const out = {
    envManifest: null,
    seedsManifest: null,
    outFile: null,
    trials: 3,
    parts: ['R1', 'R2', 'R3'],
    worker: null,
    workerArgs: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--env-manifest') { out.envManifest = path.resolve(argv[++i]); continue; }
    if (argv[i] === '--seeds-manifest') { out.seedsManifest = path.resolve(argv[++i]); continue; }
    if (argv[i] === '--out') { out.outFile = path.resolve(argv[++i]); continue; }
    if (argv[i] === '--trials') { out.trials = Number(argv[++i]); continue; }
    if (argv[i] === '--parts') { out.parts = argv[++i].split(',').filter(Boolean); continue; }
    if (argv[i] === '--worker') { out.worker = argv[++i]; continue; }
    if (argv[i] === '--worker-args') { out.workerArgs = JSON.parse(argv[++i]); continue; }
    throw new Error('Unknown argument: ' + argv[i]);
  }
  return out;
}

// Non-overlapping partition of anonymous resident PSS from /proc/<pid>/smaps.
// Distinguishes exact 256 KiB anonymous rw-p VMAs (the VMA granularity V8 uses
// for heap pages) from [heap] (brk), other anonymous rw-p VMAs, anon rwxp, and [stack].
function readAnonVmaPartition(pid) {
  const text = fs.readFileSync(`/proc/${pid}/smaps`, 'utf8');
  const headerRe = /^([0-9a-f]+)-([0-9a-f]+)\s+([rwxps-]+)\s+[0-9a-f]+\s+[0-9a-f]+:[0-9a-f]+\s+\d+\s*(.*)$/;
  const partition = {
    vma256kRw: { count: 0, residentCount: 0, sizeKiB: 0, pssKiB: 0 },
    heapBrk: { count: 0, residentCount: 0, sizeKiB: 0, pssKiB: 0 },
    anonOtherRw: { count: 0, residentCount: 0, sizeKiB: 0, pssKiB: 0 },
    anonExec: { count: 0, residentCount: 0, sizeKiB: 0, pssKiB: 0 },
    stack: { count: 0, residentCount: 0, sizeKiB: 0, pssKiB: 0 },
    lazyFreeKiB: 0,
  };
  let cur = null;
  const flush = () => {
    if (!cur) return;
    let bucket = null;
    if (cur.name === '[heap]') bucket = partition.heapBrk;
    else if (cur.name === '[stack]' || cur.name.startsWith('[stack:')) bucket = partition.stack;
    else if (!cur.name || cur.name === '[anon]' || cur.name.startsWith('[anon:')) {
      if (cur.perms.includes('x')) bucket = partition.anonExec;
      else if (cur.sizeKiB === 256) bucket = partition.vma256kRw;
      else bucket = partition.anonOtherRw;
    }
    if (bucket) {
      bucket.count += 1;
      if (cur.pssKiB > 0) bucket.residentCount += 1;
      bucket.sizeKiB += cur.sizeKiB;
      bucket.pssKiB += cur.pssKiB;
    }
    partition.lazyFreeKiB += cur.lazyFreeKiB;
    cur = null;
  };
  for (const line of text.split('\n')) {
    const m = headerRe.exec(line);
    if (m) {
      flush();
      cur = { perms: m[3], name: m[4].trim(), sizeKiB: 0, pssKiB: 0, lazyFreeKiB: 0 };
      continue;
    }
    if (!cur) continue;
    const kv = /^(Size|Pss|LazyFree):\s+(\d+)\s+kB/.exec(line);
    if (!kv) continue;
    if (kv[1] === 'Size') cur.sizeKiB = Number(kv[2]);
    else if (kv[1] === 'Pss') cur.pssKiB = Number(kv[2]);
    else if (kv[1] === 'LazyFree') cur.lazyFreeKiB = Number(kv[2]);
  }
  flush();
  return {
    vma256kCount: partition.vma256kRw.residentCount,
    vma256kPssMiB: round2(partition.vma256kRw.pssKiB / 1024),
    heapBrkPssMiB: round2(partition.heapBrk.pssKiB / 1024),
    anonOtherRwPssMiB: round2(partition.anonOtherRw.pssKiB / 1024),
    anonExecPssMiB: round2(partition.anonExec.pssKiB / 1024),
    stackPssMiB: round2(partition.stack.pssKiB / 1024),
    lazyFreeMiB: round2(partition.lazyFreeKiB / 1024),
  };
}

function captureRich(label, allocator, { doGc = true, trim = false, includeSmaps = false } = {}) {
  if (doGc && typeof global.gc === 'function') {
    global.gc();
    global.gc();
  }
  let alloc = null;
  let mallocInfo = null;
  if (allocator) {
    const raw = allocator.details(trim);
    const { mallocInfoXml, ...rest } = raw;
    alloc = Object.fromEntries(
      Object.entries(rest).map(([k, v]) => [k, typeof v === 'number' && !['ordblks', 'hblks'].includes(k) ? round2(v / 1048576) : v]),
    );
    if (mallocInfoXml) mallocInfo = parseMallocInfoSummary(mallocInfoXml);
  }
  const rollup = readSmapsRollup(process.pid);
  const v8Mem = readV8MemorySnapshot();
  const status = readProcStatusMetrics(process.pid);
  const vmaPart = readAnonVmaPartition(process.pid);
  const spacePhysicalMiB = round2(v8Mem.spaces.reduce((acc, s) => acc + s.physicalMiB, 0));
  const newSpacePhysMiB = round2(v8Mem.spaces.filter((s) => s.name.includes('new_space')).reduce((acc, s) => acc + s.physicalMiB, 0));
  const oldSpacePhysMiB = round2(v8Mem.spaces.filter((s) => s.name === 'old_space').reduce((acc, s) => acc + s.physicalMiB, 0));
  const codeSpacePhysMiB = round2(v8Mem.spaces.filter((s) => s.name.includes('code_space')).reduce((acc, s) => acc + s.physicalMiB, 0));
  const smaps = includeSmaps ? readSmapsGrouped(process.pid).grouped : null;
  return {
    label,
    // OS smaps partition (non-overlapping)
    pssMiB: round2(rollup.pssMiB),
    rssMiB: round2(rollup.rssMiB),
    pssAnonMiB: round2(rollup.pssAnonMiB),
    pssFileMiB: round2(rollup.pssFileMiB),
    vmHwmMiB: status.vmHwmMiB,
    ...vmaPart,
    // V8 counters (non-additive with OS smaps / glibc)
    heapUsedMiB: v8Mem.heapUsedMiB,
    heapTotalMiB: v8Mem.heapTotalMiB,
    v8PhysicalMiB: spacePhysicalMiB,
    v8NewSpacePhysMiB: newSpacePhysMiB,
    v8OldSpacePhysMiB: oldSpacePhysMiB,
    v8CodeSpacePhysMiB: codeSpacePhysMiB,
    externalMiB: v8Mem.externalMiB,
    arrayBuffersMiB: v8Mem.arrayBuffersMiB,
    v8MallocMiB: v8Mem.mallocedMiB,
    // glibc counters (non-additive with OS smaps / V8)
    allocInUseMiB: alloc?.allocator ?? null,
    glibcFreeMiB: alloc?.glibcFree ?? null,
    arenaSystemMiB: mallocInfo?.totalArenaSystemMiB ?? null,
    totalSystemMiB: mallocInfo?.totalSystemMiB ?? null,
    totalMmapMiB: mallocInfo?.totalMmapMiB ?? null,
    nonEmptyArenas: mallocInfo?.nonEmptyArenas ?? null,
    ...(smaps ? { smaps } : {}),
  };
}

function summarizeRich(runs, expectedTrials) {
  const labels = runs[0].stages.map((s) => s.label);
  const fields = [
    'pssMiB', 'pssAnonMiB', 'pssFileMiB', 'vmHwmMiB',
    'vma256kCount', 'vma256kPssMiB', 'heapBrkPssMiB', 'anonOtherRwPssMiB', 'anonExecPssMiB', 'stackPssMiB', 'lazyFreeMiB',
    'heapUsedMiB', 'heapTotalMiB', 'v8PhysicalMiB', 'v8NewSpacePhysMiB', 'v8OldSpacePhysMiB', 'v8CodeSpacePhysMiB',
    'externalMiB', 'arrayBuffersMiB', 'v8MallocMiB',
    'allocInUseMiB', 'glibcFreeMiB', 'arenaSystemMiB', 'totalSystemMiB', 'totalMmapMiB', 'nonEmptyArenas',
  ];
  const out = {};
  for (const label of labels) {
    const rows = runs.map((r) => r.stages.find((s) => s.label === label)).filter(Boolean);
    out[label] = {};
    for (const f of fields) {
      if (rows[0][f] !== null && rows[0][f] !== undefined) {
        out[label][f] = summarizeRequiredNumericValues(rows.map((r) => r[f]), expectedTrials, `${label}.${f}`);
      }
    }
    if (rows[0].smaps) out[label].sampleSmaps = rows[0].smaps;
  }
  return out;
}

// Controlled 3-root prefetch A/B: identical 3 configured roots & publications,
// identical narrow root-0 query, toggling ONLY prefetchSnapshot().
async function runWorkerR1(args) {
  const req = createRequire(import.meta.url);
  const allocator = req(args.probePath);
  const stages = [];
  const core = await import(pathToFileURL(args.coreEntry).href);
  stages.push(captureRich('core-loaded', allocator));

  const store = new core.JsonNavigationStore({ persistentSnapshots: true });
  const inputs = args.roots.map((r) => ({
    normalizedRootPath: r.repoPath,
    publicationId: r.publicationId,
    navigationRoot: r.navigationRoot,
    relationshipManifestHash: r.relationshipManifestHash,
  }));

  if (args.withPrefetch) {
    for (const inp of inputs) store.prefetchSnapshot(inp);
    await Promise.allSettled([...store.snapshotReadFlights.values()]);
  }
  stages.push(captureRich('after-prefetch-phase', allocator, { includeSmaps: true }));

  // Identical narrow root-0 navigation query in both arms
  const reg0 = await store.getManifest(inputs[0]);
  if (reg0.status !== 'ok') throw new Error('R1 reg0 failed: ' + reg0.reason);
  const ver0 = await store.verifyRelationships({
    ...inputs[0],
    expectedSymbolRegistryManifestHash: reg0.manifestHash,
    expectedRelationshipManifestHash: inputs[0].relationshipManifestHash,
  });
  if (ver0.status !== 'ok') throw new Error('R1 ver0 failed: ' + ver0.reason);
  const adj0 = await store.getRelationshipAdjacency({
    ...inputs[0],
    expectedSymbolRegistryManifestHash: reg0.manifestHash,
    expectedRelationshipManifestHash: inputs[0].relationshipManifestHash,
  });
  if (adj0.status !== 'ok') throw new Error('R1 adj0 failed: ' + adj0.reason);
  stages.push(captureRich('after-root0-narrow', allocator, { includeSmaps: true }));

  // Expire unconsumed handoff snapshots (simulating 30s TTL expiry) to separate
  // transient wake residency from retained steady state after handoff expires.
  if (store.loadedSnapshots) {
    for (const entry of store.loadedSnapshots.values()) {
      if (entry.timer) clearTimeout(entry.timer);
    }
    store.loadedSnapshots.clear();
  }
  stages.push(captureRich('after-handoff-expired', allocator));

  // Query roots 1 and 2 to measure steady state once all 3 roots are active.
  for (let i = 1; i < inputs.length; i += 1) {
    const reg = await store.getManifest(inputs[i]);
    if (reg.status !== 'ok') throw new Error('R1 reg failed for root ' + i);
    await store.verifyRelationships({
      ...inputs[i],
      expectedSymbolRegistryManifestHash: reg.manifestHash,
      expectedRelationshipManifestHash: inputs[i].relationshipManifestHash,
    });
    await store.getRelationshipAdjacency({
      ...inputs[i],
      expectedSymbolRegistryManifestHash: reg.manifestHash,
      expectedRelationshipManifestHash: inputs[i].relationshipManifestHash,
    });
  }
  stages.push(captureRich('after-all-3roots-queried', allocator, { includeSmaps: true }));

  await store.drainPendingSnapshotWrites();
  for (const field of ['registries', 'relationshipManifests', 'relationships', 'relationshipAdjacencies', 'relationshipVerifications']) {
    const cache = store[field];
    if (cache && cache.entries) {
      for (const [root, entry] of [...cache.entries]) cache.release(root, entry);
    }
  }
  if (store.loadedSnapshots) {
    for (const entry of store.loadedSnapshots.values()) {
      if (entry.timer) clearTimeout(entry.timer);
    }
    store.loadedSnapshots.clear();
  }
  stages.push(captureRich('released-gc', allocator));
  stages.push(captureRich('trimmed', allocator, { trim: true }));
  return { stages };
}

async function runWorkerR2(args) {
  const req = createRequire(import.meta.url);
  const allocator = req(args.probePath);
  const stages = [];
  const tmpDb = fs.mkdtempSync(path.join(os.tmpdir(), 's32-r2-'));
  try {
    fs.cpSync(args.vectorDir, tmpDb, { recursive: true, mode: fs.constants.COPYFILE_FICLONE });
    const lancedb = await import(pathToFileURL(path.join(args.runtimeRoot, 'node_modules/@lancedb/lancedb/dist/index.js')).href);
    const conn = await lancedb.connect(tmpDb);
    const table = await conn.openTable(args.collectionName);
    const sample = await table.query().select(['vector']).limit(1).toArray();
    const qVec = Array.from(sample[0].vector);
    stages.push(captureRich('opened', allocator));

    const DATA_FIELDS = ['id', 'content', 'relativePath', 'startLine', 'endLine', 'fileExtension', 'metadataJson'];
    const cols = args.mode === 'narrow' ? ['id', '_distance'] : [...DATA_FIELDS, '_distance'];
    async function runOne() {
      const rows = await table.query()
        .nearestTo(qVec)
        .distanceType('cosine')
        .bypassVectorIndex()
        .select(cols)
        .limit(32)
        .toArray();
      if (args.mode === 'full-json') {
        return rows.map((r) => ({ id: r.id, score: 1 - r._distance, meta: JSON.parse(r.metadataJson), len: r.content.length }));
      }
      if (args.mode === 'full-no-json') {
        return rows.map((r) => ({ id: r.id, score: 1 - r._distance, len: r.content.length }));
      }
      return rows.map((r) => ({ id: r.id, score: 1 - r._distance }));
    }

    await runOne();
    stages.push(captureRich('after-1-dense', allocator));
    for (let i = 0; i < 10; i += 1) await runOne();
    stages.push(captureRich('after-10-dense-nogc', allocator, { doGc: false }));
    stages.push(captureRich('after-10-dense-gc', allocator, { includeSmaps: true }));
    table.close();
    conn.close();
    stages.push(captureRich('closed-trimmed', allocator, { trim: true }));
    return { stages };
  } finally {
    fs.rmSync(tmpDb, { recursive: true, force: true });
  }
}

function writeRichPreload(preloadPath, coreDistDir) {
  const pubCachePath = path.join(coreDistDir, 'navigation', 'publication-state-cache.js');
  fs.writeFileSync(preloadPath, `
    const fs = require('node:fs');
    const v8 = require('node:v8');
    const { PublicationStateCache } = require(${JSON.stringify(pubCachePath)});
    const caches = new Set();
    const origGet = PublicationStateCache.prototype.get;
    PublicationStateCache.prototype.get = function (...args) {
      caches.add(this);
      return origGet.apply(this, args);
    };
    const allocator = require(process.env.G01_ALLOCATOR_PROBE);
    function releaseNavigation() {
      for (const cache of caches) {
        for (const [root, entry] of [...cache.entries]) cache.release(root, entry);
      }
    }
    process.on('SIGUSR2', () => {
      const dest = process.env.SATORI_STATE_ROOT + '/sample';
      const phase = fs.readFileSync(dest + '.phase', 'utf8').trim();
      if (phase === 'releasedNavigation') releaseNavigation();
      if (typeof global.gc === 'function') { global.gc(); global.gc(); }
      const doTrim = phase === 'trimmed';
      const alloc = allocator.details(doTrim);
      const mem = process.memoryUsage();
      const hs = v8.getHeapStatistics();
      const spaces = v8.getHeapSpaceStatistics().map((s) => ({
        name: s.space_name,
        usedMiB: Math.round((s.space_used_size / 1048576) * 100) / 100,
        sizeMiB: Math.round((s.space_size / 1048576) * 100) / 100,
        physicalMiB: Math.round((s.physical_space_size / 1048576) * 100) / 100,
      }));
      fs.writeFileSync(dest + '.tmp', JSON.stringify({ mem, hs, spaces, alloc, cacheInstances: caches.size }));
      fs.renameSync(dest + '.tmp', dest);
    });
  `);
}

async function runPartR3({ envManifest, seedsManifest, workload, trials }) {
  const tmpPreload = fs.mkdtempSync(path.join(os.tmpdir(), 's32-r3-preload-'));
  const preloadPath = path.join(tmpPreload, 'rich.cjs');
  writeRichPreload(preloadPath, path.dirname(envManifest.coreEntry));
  const repoOrder = ['trufflehog', 'tessera', 'claive'];
  const results = {};
  try {
    for (const cfg of [{ id: '1root-mmap128k', count: 1 }, { id: '3root-mmap128k', count: 3 }]) {
      const names = repoOrder.slice(0, cfg.count);
      const roots = names.map((n) => seedsManifest.repos[n].path);
      const runs = [];
      for (let t = 0; t < trials; t += 1) {
        const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), `s32-r3-${cfg.id}-`));
        try {
          for (const n of names) {
            const seedDir = seedsManifest.repos[n].seedDir;
            for (const comp of ['publications', 'vector', 'typescript-resolution']) {
              const src = path.join(seedDir, comp);
              if (fs.existsSync(src)) fs.cpSync(src, path.join(stateRoot, comp), { recursive: true, force: true, mode: fs.constants.COPYFILE_FICLONE });
            }
          }
          const { Client, StdioClientTransport } = loadSdk(path.resolve(envManifest.repoRoot, 'packages/mcp/package.json'));
          const { env } = buildIsolatedEnvironment({
            stateRoot, roots, managedEnv: {}, runtimeEnv: envManifest.managedEnv,
            baseProcessEnv: {
              PATH: process.env.PATH, HOME: envManifest.homeDir, LANG: 'C.UTF-8',
              G01_ALLOCATOR_PROBE: envManifest.allocatorProbePath,
              MALLOC_MMAP_THRESHOLD_: '131072',
            },
          });
          const transport = new StdioClientTransport({
            command: process.execPath,
            args: ['--expose-gc', '--require', preloadPath, envManifest.runtimeEntry],
            env,
            stderr: 'ignore',
          });
          const client = new Client({ name: 'stage32-r3', version: '1.0.0' });
          await client.connect(transport);
          const pid = transport.pid;
          const call = async (tool, a) => {
            const r = await client.callTool({ name: tool, arguments: a }, { timeout: 300_000 });
            const text = r.content?.find((c) => c.type === 'text')?.text ?? '';
            let json = null;
            try { json = JSON.parse(text); } catch { /* ignore */ }
            return { text, json, isError: r.isError === true };
          };
          const snap = async (label, includeSmaps = false) => {
            const dest = path.join(stateRoot, 'sample');
            fs.writeFileSync(dest + '.phase', label);
            process.kill(pid, 'SIGUSR2');
            for (let i = 0; !fs.existsSync(dest) && i < 2000; i += 1) await sleep(10);
            const raw = JSON.parse(fs.readFileSync(dest, 'utf8'));
            fs.unlinkSync(dest);
            const rollup = readSmapsRollup(pid);
            const status = readProcStatusMetrics(pid);
            const vmaPart = readAnonVmaPartition(pid);
            const { mallocInfoXml, ...rest } = raw.alloc;
            const alloc = Object.fromEntries(Object.entries(rest).map(([k, v]) => [k, typeof v === 'number' && !['ordblks', 'hblks'].includes(k) ? round2(v / 1048576) : v]));
            const mallocInfo = parseMallocInfoSummary(mallocInfoXml);
            const spacePhysicalMiB = round2(raw.spaces.reduce((acc, s) => acc + s.physicalMiB, 0));
            const heapUsedMiB = round2(raw.mem.heapUsed / 1048576);
            const smaps = includeSmaps ? readSmapsGrouped(pid).grouped : null;
            return {
              label,
              pssMiB: round2(rollup.pssMiB),
              pssAnonMiB: round2(rollup.pssAnonMiB),
              pssFileMiB: round2(rollup.pssFileMiB),
              vmHwmMiB: status.vmHwmMiB,
              ...vmaPart,
              heapUsedMiB,
              heapTotalMiB: round2(raw.mem.heapTotal / 1048576),
              v8PhysicalMiB: spacePhysicalMiB,
              v8NewSpacePhysMiB: round2(raw.spaces.filter((s) => s.name.includes('new_space')).reduce((acc, s) => acc + s.physicalMiB, 0)),
              v8OldSpacePhysMiB: round2(raw.spaces.filter((s) => s.name === 'old_space').reduce((acc, s) => acc + s.physicalMiB, 0)),
              v8CodeSpacePhysMiB: round2(raw.spaces.filter((s) => s.name.includes('code_space')).reduce((acc, s) => acc + s.physicalMiB, 0)),
              externalMiB: round2(raw.mem.external / 1048576),
              arrayBuffersMiB: round2(raw.mem.arrayBuffers / 1048576),
              v8MallocMiB: round2(raw.hs.malloced_memory / 1048576),
              allocInUseMiB: alloc.allocator,
              glibcFreeMiB: alloc.glibcFree,
              arenaSystemMiB: mallocInfo?.totalArenaSystemMiB ?? null,
              totalSystemMiB: mallocInfo?.totalSystemMiB ?? null,
              totalMmapMiB: mallocInfo?.totalMmapMiB ?? null,
              nonEmptyArenas: mallocInfo?.nonEmptyArenas ?? null,
              ...(smaps ? { smaps } : {}),
            };
          };
          const stages = [];
          try {
            stages.push(await snap('connected', t === 0));
            for (const r of roots) await ensureIndexed({ call }, r);
            stages.push(await snap('ready', t === 0));
            for (let round = 1; round <= 2; round += 1) {
              for (const n of names) {
                const repo = workload.repos.find((r) => r.name === n);
                await call('search_codebase', { path: seedsManifest.repos[n].path, query: repo.queries[round - 1].query, limit: 10 });
              }
              stages.push(await snap(`search-${round}`, t === 0 && round === 2));
            }
            stages.push(await snap('releasedNavigation', t === 0));
            // Re-run search on all roots after navigation release to test whether
            // retained V8 256 KiB VMAs and glibc arenas are reused without growing Pss_Anon.
            for (const n of names) {
              const repo = workload.repos.find((r) => r.name === n);
              await call('search_codebase', { path: seedsManifest.repos[n].path, query: repo.queries[2].query, limit: 10 });
            }
            stages.push(await snap('after-reuse-search', t === 0));
            stages.push(await snap('trimmed', t === 0));
            runs.push({ stages });
          } finally {
            await client.close().catch(() => undefined);
          }
        } finally {
          fs.rmSync(stateRoot, { recursive: true, force: true });
        }
      }
      results[cfg.id] = summarizeRich(runs, trials);
      process.stderr.write(`[R3:${cfg.id}] done\n`);
    }
  } finally {
    fs.rmSync(tmpPreload, { recursive: true, force: true });
  }
  return results;
}

function findNavMeta(seedDir) {
  const pubBase = path.join(seedDir, 'publications');
  const hashDir = fs.readdirSync(pubBase)[0];
  const gensDir = path.join(pubBase, hashDir, 'generations');
  const pubId = fs.readdirSync(gensDir)[0];
  const pubJson = JSON.parse(fs.readFileSync(path.join(gensDir, pubId, 'publication.json'), 'utf8'));
  return {
    publicationId: pubId,
    navigationRoot: path.join(gensDir, pubId, 'navigation'),
    relationshipManifestHash: pubJson.navigation.relationshipManifestHash,
  };
}

function spawnWorker(worker, workerArgs, extraEnv = {}) {
  const stdout = execFileSync(process.execPath, [
    '--expose-gc', SELF, '--worker', worker, '--worker-args', JSON.stringify(workerArgs),
  ], {
    env: { ...process.env, ...extraEnv },
    maxBuffer: 32 * 1024 * 1024,
    encoding: 'utf8',
  });
  const marker = '__STAGE32_RESULT__';
  const idx = stdout.lastIndexOf(marker);
  if (idx < 0) throw new Error('Worker did not emit result: ' + stdout.slice(-500));
  return JSON.parse(stdout.slice(idx + marker.length).trim());
}

async function runCoordinator(args) {
  const envManifest = JSON.parse(fs.readFileSync(args.envManifest, 'utf8'));
  const seedsManifest = JSON.parse(fs.readFileSync(args.seedsManifest, 'utf8'));
  const { workload } = createRegistration();
  const report = {
    createdAt: new Date().toISOString(),
    trials: args.trials,
    hostBefore: readHostSnapshot(),
    R1: {},
    R2: {},
    R3: {},
  };

  if (args.parts.includes('R1')) {
    const navRoots = ['trufflehog', 'tessera', 'claive'].map((name) => ({
      name,
      repoPath: seedsManifest.repos[name].path,
      ...findNavMeta(seedsManifest.repos[name].seedDir),
    }));
    for (const variant of [
      { id: '3root-prefetch-off-mmap128k', withPrefetch: false },
      { id: '3root-prefetch-on-mmap128k', withPrefetch: true },
    ]) {
      const runs = [];
      for (let t = 0; t < args.trials; t += 1) {
        runs.push(spawnWorker('R1', {
          probePath: envManifest.allocatorProbePath,
          coreEntry: envManifest.coreEntry,
          roots: navRoots,
          withPrefetch: variant.withPrefetch,
        }, { MALLOC_MMAP_THRESHOLD_: '131072' }));
      }
      report.R1[variant.id] = summarizeRich(runs, args.trials);
      process.stderr.write(`[R1:${variant.id}] done\n`);
    }
  }

  if (args.parts.includes('R2')) {
    const th = seedsManifest.repos.trufflehog;
    const vectorDir = path.join(th.seedDir, 'vector', 'lancedb');
    for (const mode of ['narrow', 'full-no-json', 'full-json']) {
      const runs = [];
      for (let t = 0; t < args.trials; t += 1) {
        runs.push(spawnWorker('R2', {
          probePath: envManifest.allocatorProbePath,
          runtimeRoot: envManifest.runtimeRoot,
          vectorDir,
          collectionName: th.artifacts.collectionName,
          mode,
        }, { MALLOC_MMAP_THRESHOLD_: '131072' }));
      }
      report.R2[mode] = summarizeRich(runs, args.trials);
      process.stderr.write(`[R2:${mode}] done\n`);
    }
  }

  if (args.parts.includes('R3')) {
    report.R3 = await runPartR3({ envManifest, seedsManifest, workload, trials: args.trials });
  }
  report.hostAfter = readHostSnapshot();
  fs.mkdirSync(path.dirname(args.outFile), { recursive: true });
  fs.writeFileSync(args.outFile, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  process.stdout.write(JSON.stringify({ ok: true, outFile: args.outFile }) + '\n');
}

const args = parseArgs(process.argv.slice(2));
if (args.worker) {
  const result = args.worker === 'R1' ? await runWorkerR1(args.workerArgs) : await runWorkerR2(args.workerArgs);
  process.stdout.write('__STAGE32_RESULT__' + JSON.stringify(result) + '\n');
} else {
  await runCoordinator(args);
}
