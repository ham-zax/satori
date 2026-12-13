#!/usr/bin/env node
// Stage 3.2A Experiments B, C, D — Ordinary clean search, full-debug controlled A/B,
// and concurrent vs serial waves attribution inside the direct engine (MALLOC_MMAP_THRESHOLD_=131072).
// Includes live cache introspection (continuation pool, verifiedRerankSourceCache,
// JsonNavigationStore, PublicationStore, SynchronizerRegistry), high-frequency
// 100ms PSS sampling during active phases, and optional HeapProfiler allocation
// sampling isolated to a single target phase.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { buildIsolatedEnvironment, loadSdk } from './session.mjs';
import { createRegistration } from './workload.mjs';
import { ensureIndexed, settleSync } from '../reranker-benchmark/run.mjs';
import {
  parseMallocInfoSummary,
  readHostSnapshot,
  readProcStatusMetrics,
  readSmapsRollup,
  round2,
} from './attribution-metrics.mjs';
import { readAnonVmaPartition } from './exp-32a-init-attribution.mjs';

function parseArgs(argv) {
  const out = {
    envManifest: null,
    seedsManifest: null,
    outFile: null,
    parts: ['B', 'C', 'D'],
    trials: 1,
    validSnap: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--env-manifest') { out.envManifest = path.resolve(argv[++i]); continue; }
    if (argv[i] === '--seeds-manifest') { out.seedsManifest = path.resolve(argv[++i]); continue; }
    if (argv[i] === '--out') { out.outFile = path.resolve(argv[++i]); continue; }
    if (argv[i] === '--parts') { out.parts = argv[++i].split(',').filter(Boolean); continue; }
    if (argv[i] === '--trials') { out.trials = Number(argv[++i]); continue; }
    if (argv[i] === '--valid-snap') { out.validSnap = true; continue; }
    throw new Error('Unknown argument: ' + argv[i]);
  }
  return out;
}

function writeSearchPreload(preloadPath, coreDistDir, mcpDistDir) {
  fs.writeFileSync(preloadPath, `
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const v8 = require('node:v8');
const inspector = require('node:inspector');
const { PerformanceObserver } = require('node:perf_hooks');

const allocator = process.env.G01_ALLOCATOR_PROBE ? require(process.env.G01_ALLOCATOR_PROBE) : null;
const ENABLE_PROFILE = process.env.S32A_PROFILE === '1';
const HOOK_CACHES = process.env.S32A_HOOK_CACHES === '1';

function mib(b) { return Math.round((b / 1048576) * 100) / 100; }

const tracked = {
  contCaches: new Set(),
  rerankCaches: new Set(),
  pubCaches: new Set(),
  navStores: new Set(),
};

if (HOOK_CACHES) {
  try {
    const { SearchResultSetCache } = require(path.join(${JSON.stringify(mcpDistDir)}, 'core/search-result-set-cache.js'));
    if (SearchResultSetCache?.prototype?.store) {
      const orig = SearchResultSetCache.prototype.store;
      SearchResultSetCache.prototype.store = function (...args) {
        tracked.contCaches.add(this);
        return orig.apply(this, args);
      };
    }
  } catch {}
  try {
    const { VerifiedRerankSourceCache } = require(path.join(${JSON.stringify(mcpDistDir)}, 'core/search-rerank-projection.js'));
    if (VerifiedRerankSourceCache?.prototype?.readVerifiedSource) {
      const orig = VerifiedRerankSourceCache.prototype.readVerifiedSource;
      VerifiedRerankSourceCache.prototype.readVerifiedSource = function (...args) {
        tracked.rerankCaches.add(this);
        return orig.apply(this, args);
      };
    }
  } catch {}
  try {
    const { PublicationStateCache } = require(path.join(${JSON.stringify(coreDistDir)}, 'navigation/publication-state-cache.js'));
    if (PublicationStateCache?.prototype?.get) {
      const orig = PublicationStateCache.prototype.get;
      PublicationStateCache.prototype.get = function (...args) {
        tracked.pubCaches.add(this);
        return orig.apply(this, args);
      };
    }
  } catch {}
}

let gcCount = 0;
let scavengeCount = 0;
let markSweepCount = 0;
new PerformanceObserver((list) => {
  for (const e of list.getEntries()) {
    gcCount += 1;
    if (e.detail?.kind === 1) scavengeCount += 1;
    if (e.detail?.kind === 2) markSweepCount += 1;
  }
}).observe({ entryTypes: ['gc'] });

let session = null;
let sampling = false;
function postSync(m, p = {}) {
  let errOut = null, resOut = null;
  session.post(m, p, (e, r) => { errOut = e; resOut = r; });
  if (errOut) throw errOut;
  return resOut;
}
if (ENABLE_PROFILE) {
  session = new inspector.Session();
  session.connect();
  postSync('HeapProfiler.enable');
}

function summarizeProfile(profile) {
  if (!profile?.head) return null;
  const selfByNode = new Map();
  let total = 0;
  for (const s of profile.samples || []) {
    const p = selfByNode.get(s.nodeId) || { b: 0, c: 0 };
    p.b += s.size; p.c += 1; selfByNode.set(s.nodeId, p); total += s.size;
  }
  const selfMap = new Map();
  const cumMap = new Map();
  function walk(node) {
    const cf = node.callFrame || {};
    const url = (cf.url || '(native)').replace(/^.*node_modules\\//, 'nm/').replace(/^.*packages\\//, 'pkg/');
    const key = (cf.functionName || '(anon)') + ' @ ' + url + ':' + ((cf.lineNumber ?? -1) + 1);
    const own = selfByNode.get(node.id) || { b: 0, c: 0 };
    let cb = own.b, cc = own.c;
    for (const ch of node.children || []) { const r = walk(ch); cb += r.b; cc += r.c; }
    if (own.b > 0) {
      const p = selfMap.get(key) || { b: 0, c: 0 }; p.b += own.b; p.c += own.c; selfMap.set(key, p);
    }
    if (cb > 0) {
      const p = cumMap.get(key) || { b: 0, c: 0 }; p.b += cb; p.c += cc; cumMap.set(key, p);
    }
    return { b: cb, c: cc };
  }
  walk(profile.head);
  return {
    totalSampledMiB: mib(total),
    sampleCount: (profile.samples || []).length,
    topSelf: [...selfMap.entries()].sort((a, b) => b[1].b - a[1].b).slice(0, 18).map(([site, v]) => ({ site, miB: mib(v.b), n: v.c })),
    topCum: [...cumMap.entries()].filter(([k]) => !k.startsWith('(root)') && !k.startsWith('(program)') && !k.startsWith('(idle)')).sort((a, b) => b[1].b - a[1].b).slice(0, 20).map(([site, v]) => ({ site, miB: mib(v.b), n: v.c })),
  };
}

function readCacheStats() {
  let contEntries = 0, contResBytes = 0, contDebugEntries = 0, contDebugJsonBytes = 0;
  for (const c of tracked.contCaches) {
    if (c.entries instanceof Map) {
      contEntries += c.entries.size;
      contResBytes += c.totalReservationBytes || 0;
      for (const [, entry] of c.entries) {
        const dbg = entry?.value?.baseEnvelope?.hints?.debugSearch;
        if (dbg) {
          contDebugEntries += 1;
          try { contDebugJsonBytes += Buffer.byteLength(JSON.stringify(dbg), 'utf8'); } catch {}
        }
      }
    }
  }
  let rerankFiles = 0, rerankBytes = 0;
  for (const rc of tracked.rerankCaches) {
    rerankFiles += rc.size || 0;
    rerankBytes += rc.bytes || 0;
  }
  let pubCacheEntries = 0;
  for (const pc of tracked.pubCaches) {
    if (pc.entries instanceof Map) {
      for (const [, e] of pc.entries) if (e?.retained) pubCacheEntries += 1;
    }
  }
  return {
    contEntries,
    contResMiB: mib(contResBytes),
    contDebugEntries,
    contDebugJsonMiB: mib(contDebugJsonBytes),
    rerankFiles,
    rerankMiB: mib(rerankBytes),
    pubCacheEntries,
  };
}

process.on('SIGUSR2', () => {
  const dest = process.env.SATORI_STATE_ROOT + '/sample';
  const cmd = fs.readFileSync(dest + '.phase', 'utf8').trim();
  if (cmd === 'START_PROF') {
    if (ENABLE_PROFILE && !sampling) {
      postSync('HeapProfiler.startSampling', { samplingInterval: 16384, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
      sampling = true;
    }
    fs.writeFileSync(dest + '.tmp', JSON.stringify({ ok: true }));
    fs.renameSync(dest + '.tmp', dest);
    return;
  }
  if (cmd === 'STOP_PROF') {
    let prof = null;
    if (ENABLE_PROFILE && sampling) {
      prof = summarizeProfile(postSync('HeapProfiler.stopSampling')?.profile);
      sampling = false;
    }
    fs.writeFileSync(dest + '.tmp', JSON.stringify({ prof }));
    fs.renameSync(dest + '.tmp', dest);
    return;
  }
  if (cmd.startsWith('HEAPSNA:')) {
    const outPath = cmd.slice('HEAPSNA:'.length);
    if (typeof global.gc === 'function') { global.gc(); global.gc(); }
    v8.writeHeapSnapshot(outPath);
    fs.writeFileSync(dest + '.tmp', JSON.stringify({ ok: true, outPath }));
    fs.renameSync(dest + '.tmp', dest);
    return;
  }
  if (cmd.endsWith(':gc') && typeof global.gc === 'function') { global.gc(); global.gc(); }
  const doTrim = cmd.endsWith(':trim');
  const alloc = allocator ? allocator.details(doTrim) : null;
  const mem = process.memoryUsage();
  const hs = v8.getHeapStatistics();
  const spaces = v8.getHeapSpaceStatistics().map((s) => ({
    name: s.space_name, usedMiB: mib(s.space_used_size), sizeMiB: mib(s.space_size), physicalMiB: mib(s.physical_space_size),
  }));
  fs.writeFileSync(dest + '.tmp', JSON.stringify({
    mem, hs, spaces, alloc, gcCount, scavengeCount, markSweepCount,
    caches: HOOK_CACHES ? readCacheStats() : null,
  }));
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

async function openEngine({ envManifest, seedsManifest, stateRoot, names, preloadPath, profile = false, hookCaches = true }) {
  const roots = names.map((n) => seedsManifest.repos[n].path);
  const { Client, StdioClientTransport } = loadSdk(path.resolve(envManifest.repoRoot, 'packages/mcp/package.json'));
  const { env } = buildIsolatedEnvironment({
    stateRoot, roots, managedEnv: {}, runtimeEnv: envManifest.managedEnv,
    baseProcessEnv: {
      PATH: process.env.PATH, HOME: envManifest.homeDir, LANG: 'C.UTF-8',
      G01_ALLOCATOR_PROBE: envManifest.allocatorProbePath,
      MALLOC_MMAP_THRESHOLD_: '131072',
      S32A_PROFILE: profile ? '1' : '0',
      S32A_HOOK_CACHES: hookCaches ? '1' : '0',
    },
  });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--expose-gc', '--require', preloadPath, envManifest.runtimeEntry],
    env,
    stderr: 'ignore',
  });
  const client = new Client({ name: 's32a-bdc', version: '1.0.0' });
  await client.connect(transport);
  const pid = transport.pid;

  const sig = async (cmd) => {
    const dest = path.join(stateRoot, 'sample');
    fs.writeFileSync(dest + '.phase', cmd);
    process.kill(pid, 'SIGUSR2');
    for (let i = 0; !fs.existsSync(dest) && i < 6000; i += 1) await sleep(10);
    if (!fs.existsSync(dest)) throw new Error('SIGUSR2 timeout: ' + cmd);
    const raw = JSON.parse(fs.readFileSync(dest, 'utf8'));
    fs.unlinkSync(dest);
    return raw;
  };
  const snap = async (label, cmd = label) => {
    const raw = await sig(cmd);
    const rollup = readSmapsRollup(pid);
    const status = readProcStatusMetrics(pid);
    const vma = readAnonVmaPartition(pid);
    const { mallocInfoXml, ...rest } = raw.alloc;
    const alloc = Object.fromEntries(Object.entries(rest).map(([k, v]) => [k, typeof v === 'number' && !['ordblks', 'hblks'].includes(k) ? round2(v / 1048576) : v]));
    const mi = parseMallocInfoSummary(mallocInfoXml);
    const newSp = raw.spaces.filter((s) => s.name.includes('new_space') || s.name === 'new_large_object_space');
    const oldSp = raw.spaces.find((s) => s.name === 'old_space');
    const loSp = raw.spaces.find((s) => s.name === 'large_object_space');
    return {
      label,
      pssMiB: round2(rollup.pssMiB), pssAnonMiB: round2(rollup.pssAnonMiB), pssFileMiB: round2(rollup.pssFileMiB),
      vmHwmMiB: status.vmHwmMiB, ...vma,
      heapUsedMiB: round2(raw.mem.heapUsed / 1048576), heapTotalMiB: round2(raw.mem.heapTotal / 1048576),
      v8PhysMiB: round2(raw.spaces.reduce((a, s) => a + s.physicalMiB, 0)),
      newSpacePhysMiB: round2(newSp.reduce((a, s) => a + s.physicalMiB, 0)),
      newSpaceSizeMiB: round2(newSp.reduce((a, s) => a + s.sizeMiB, 0)),
      oldSpaceUsedMiB: oldSp?.usedMiB ?? 0, oldSpacePhysMiB: oldSp?.physicalMiB ?? 0,
      largeObjPhysMiB: loSp?.physicalMiB ?? 0,
      externalMiB: round2(raw.mem.external / 1048576), arrayBuffersMiB: round2(raw.mem.arrayBuffers / 1048576),
      allocInUseMiB: alloc.allocator, glibcFreeMiB: alloc.glibcFree, arenaSystemMiB: mi?.totalArenaSystemMiB ?? null,
      gcCount: raw.gcCount, scavengeCount: raw.scavengeCount, markSweepCount: raw.markSweepCount,
      caches: raw.caches,
    };
  };
  const call = async (tool, a) => {
    const t0 = performance.now();
    const r = await client.callTool({ name: tool, arguments: a }, { timeout: 300_000 });
    const text = r.content?.find((c) => c.type === 'text')?.text ?? '';
    let json = null;
    try { json = JSON.parse(text); } catch { /* ignore */ }
    return { text, json, isError: r.isError === true, elapsedMs: round2(performance.now() - t0), respBytes: Buffer.byteLength(text, 'utf8') };
  };
  const samplePeakDuring = async (fn) => {
    let peakPssMiB = 0;
    let peakAnonMiB = 0;
    let running = true;
    const poller = (async () => {
      while (running) {
        try {
          const r = readSmapsRollup(pid);
          if (r.pssMiB > peakPssMiB) peakPssMiB = r.pssMiB;
          if (r.pssAnonMiB > peakAnonMiB) peakAnonMiB = r.pssAnonMiB;
        } catch { /* The sampled process may already have exited. */ }
        await sleep(100);
      }
    })();
    try {
      const out = await fn();
      return { out, peakPssMiB: round2(peakPssMiB), peakAnonMiB: round2(peakAnonMiB) };
    } finally {
      running = false;
      await poller;
    }
  };
  const setupWarmup = async () => {
    for (const n of names) {
      const p = seedsManifest.repos[n].path;
      await ensureIndexed({ call }, p);
      await settleSync({ call }, p);
      await call('search_codebase', { path: p, query: 'Find implementation that validates input and returns a result', limit: 10 });
    }
  };
  return { pid, sig, snap, call, samplePeakDuring, setupWarmup, close: () => client.close().catch(() => undefined) };
}

async function runPhaseQueries(eng, caseIds, byId, seedsManifest, { debugMode = 'none', recordEvery = false } = {}) {
  const latencies = [];
  const respBytesList = [];
  const perQuery = [];
  for (let i = 0; i < caseIds.length; i += 1) {
    const caseId = caseIds[i];
    const reg = byId.get(caseId);
    const args = {
      path: seedsManifest.repos[reg.repo].path,
      query: reg.query.query,
      limit: 10,
      ...(debugMode === 'full' ? { debugMode: 'full', debugCandidateLimit: 80 } : {}),
    };
    const r = await eng.call('search_codebase', args);
    if (r.isError || r.json?.status !== 'ok') throw new Error(`Query failed (${debugMode}): ${caseId}`);
    latencies.push(r.elapsedMs);
    respBytesList.push(r.respBytes);
    if (recordEvery) {
      const s = readSmapsRollup(eng.pid);
      perQuery.push({ idx: i + 1, caseId, ms: r.elapsedMs, respKiB: round2(r.respBytes / 1024), pssMiB: round2(s.pssMiB) });
    }
  }
  const sorted = [...latencies].sort((a, b) => a - b);
  return {
    count: caseIds.length,
    p50Ms: sorted[Math.floor(sorted.length / 2)],
    p95Ms: sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)],
    meanRespKiB: round2(respBytesList.reduce((a, b) => a + b, 0) / respBytesList.length / 1024),
    maxRespKiB: round2(Math.max(...respBytesList) / 1024),
    totalRespMiB: round2(respBytesList.reduce((a, b) => a + b, 0) / 1048576),
    ...(recordEvery ? { perQuery } : {}),
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const envManifest = JSON.parse(fs.readFileSync(args.envManifest, 'utf8'));
  const seedsManifest = JSON.parse(fs.readFileSync(args.seedsManifest, 'utf8'));
  const { workload, cleanCaseIds } = createRegistration();
  const byId = new Map(workload.repos.flatMap((repo) => repo.queries.map((q) => [`${repo.name}/${q.id}`, { repo: repo.name, query: q }])));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 's32a-bdc-'));
  const preloadPath = path.join(tmpDir, 'search-preload.cjs');
  writeSearchPreload(preloadPath, path.dirname(envManifest.coreEntry), path.dirname(envManifest.runtimeEntry));

  const report = { createdAt: new Date().toISOString(), trials: args.trials, hostBefore: readHostSnapshot(), B: {}, C: {}, D: {} };

  const withEngine = async (names, fn, { profile = false } = {}) => {
    const stateRoot = fs.mkdtempSync(path.join(tmpDir, 'st-'));
    copySeeds(names, seedsManifest, stateRoot);
    const eng = await openEngine({ envManifest, seedsManifest, stateRoot, names, preloadPath, profile, hookCaches: true });
    try { return await fn(eng, stateRoot); }
    finally {
      await eng.close();
      fs.rmSync(stateRoot, { recursive: true, force: true });
    }
  };

  try {
    if (args.parts.includes('B')) {
      // B1: 1-root 15 distinct clean queries vs 15 repeated identical queries
      const same15 = Array.from({ length: 15 }, () => cleanCaseIds.single[0]);
      report.B['1root-distinct-15'] = await withEngine(['trufflehog'], async (eng) => {
        await eng.setupWarmup();
        const afterWarmup = await eng.snap('after-warmup');
        await eng.sig('START_PROF');
        const { out: stats, peakPssMiB, peakAnonMiB } = await eng.samplePeakDuring(() =>
          runPhaseQueries(eng, cleanCaseIds.single, byId, seedsManifest, { debugMode: 'none', recordEvery: true }));
        const prof = (await eng.sig('STOP_PROF')).prof;
        const afterClean = await eng.snap('after-clean');
        const afterGc = await eng.snap('after-clean:gc');
        return { afterWarmup, afterClean, afterGc, peakPssMiB, peakAnonMiB, stats, prof };
      }, { profile: true });
      process.stderr.write('[B:1root-distinct-15] done\n');

      report.B['1root-repeat-same-15'] = await withEngine(['trufflehog'], async (eng) => {
        await eng.setupWarmup();
        const afterWarmup = await eng.snap('after-warmup');
        const { out: stats, peakPssMiB, peakAnonMiB } = await eng.samplePeakDuring(() =>
          runPhaseQueries(eng, same15, byId, seedsManifest, { debugMode: 'none', recordEvery: true }));
        const afterClean = await eng.snap('after-clean');
        const afterGc = await eng.snap('after-clean:gc');
        return { afterWarmup, afterClean, afterGc, peakPssMiB, peakAnonMiB, stats };
      }, { profile: false });
      process.stderr.write('[B:1root-repeat-same-15] done\n');

      // B2: 3-root 45 distinct clean queries (profiled)
      report.B['3root-distinct-45'] = await withEngine(['trufflehog', 'tessera', 'claive'], async (eng) => {
        await eng.setupWarmup();
        const afterWarmup = await eng.snap('after-warmup');
        await eng.sig('START_PROF');
        const { out: stats, peakPssMiB, peakAnonMiB } = await eng.samplePeakDuring(() =>
          runPhaseQueries(eng, cleanCaseIds.three, byId, seedsManifest, { debugMode: 'none', recordEvery: true }));
        const prof = (await eng.sig('STOP_PROF')).prof;
        const afterClean = await eng.snap('after-clean');
        const afterGc = await eng.snap('after-clean:gc');
        return { afterWarmup, afterClean, afterGc, peakPssMiB, peakAnonMiB, stats, prof };
      }, { profile: true });
      process.stderr.write('[B:3root-distinct-45] done\n');
    }

    if (args.parts.includes('C')) {
      // Controlled full-debug ordering A/B on 3-root (45 cases) AND 1-root (15 cases):
      //   Clean -> Clean vs Clean -> FullDebug vs FullDebug -> Clean
      for (const sc of [
        { id: '1root', names: ['trufflehog'], cases: cleanCaseIds.single },
        { id: '3root', names: ['trufflehog', 'tessera', 'claive'], cases: cleanCaseIds.three },
      ]) {
        for (const seq of [
          { id: 'clean-to-clean', p1: 'none', p2: 'none' },
          { id: 'clean-to-fulldebug', p1: 'none', p2: 'full' },
          { id: 'fulldebug-to-clean', p1: 'full', p2: 'none' },
        ]) {
          const key = `${sc.id}-${seq.id}`;
          const profileP2 = seq.id === 'clean-to-fulldebug';
          report.C[key] = await withEngine(sc.names, async (eng) => {
            await eng.setupWarmup();
            const afterWarmup = await eng.snap('after-warmup');
            const p1Res = await eng.samplePeakDuring(() => runPhaseQueries(eng, sc.cases, byId, seedsManifest, { debugMode: seq.p1 }));
            const afterP1 = await eng.snap('after-phase1');
            const afterP1Gc = await eng.snap('after-phase1:gc');
            if (profileP2) await eng.sig('START_PROF');
            const p2Res = await eng.samplePeakDuring(() => runPhaseQueries(eng, sc.cases, byId, seedsManifest, { debugMode: seq.p2 }));
            const profP2 = profileP2 ? (await eng.sig('STOP_PROF')).prof : null;
            const afterP2 = await eng.snap('after-phase2');
            const afterP2Gc = await eng.snap('after-phase2:gc');
            return {
              afterWarmup,
              phase1: { mode: seq.p1, peakPssMiB: p1Res.peakPssMiB, peakAnonMiB: p1Res.peakAnonMiB, stats: p1Res.out, after: afterP1, afterGc: afterP1Gc },
              phase2: { mode: seq.p2, peakPssMiB: p2Res.peakPssMiB, peakAnonMiB: p2Res.peakAnonMiB, stats: p2Res.out, after: afterP2, afterGc: afterP2Gc },
              profP2,
            };
          }, { profile: profileP2 });
          process.stderr.write(`[C:${key}] done\n`);
        }
      }
    }

    if (args.parts.includes('D')) {
      // Controlled concurrency on 3-root warmed state:
      //   1. clean-only -> serial 27 queries (9 waves x 3)
      //   2. clean-only -> concurrent-3 (9 waves x 3)
      //   3. clean+fulldebug -> concurrent-3 (9 waves x 3) [matches registered sequence]
      //   4. clean-only -> same-root concurrent-3 (9 waves x 3 trufflehog queries)
      const names3 = ['trufflehog', 'tessera', 'claive'];
      const waves = workload.concurrency;
      const runWaves = async (eng, mode) => {
        const waveTimes = [];
        const reqTimes = [];
        for (let w = 0; w < waves.length; w += 1) {
          const cases = mode === 'same-root-conc3'
            ? [cleanCaseIds.single[(w * 3) % 15], cleanCaseIds.single[(w * 3 + 1) % 15], cleanCaseIds.single[(w * 3 + 2) % 15]]
            : waves[w].cases;
          const t0 = performance.now();
          if (mode === 'serial') {
            for (const c of cases) {
              const reg = byId.get(c);
              const r = await eng.call('search_codebase', { path: seedsManifest.repos[reg.repo].path, query: reg.query.query, limit: 10 });
              reqTimes.push(r.elapsedMs);
            }
          } else {
            const res = await Promise.all(cases.map((c) => {
              const reg = byId.get(c);
              return eng.call('search_codebase', { path: seedsManifest.repos[reg.repo].path, query: reg.query.query, limit: 10 });
            }));
            for (const r of res) reqTimes.push(r.elapsedMs);
          }
          waveTimes.push(round2(performance.now() - t0));
        }
        const sw = [...waveTimes].sort((a, b) => a - b);
        const sr = [...reqTimes].sort((a, b) => a - b);
        return {
          totalWallMs: round2(waveTimes.reduce((a, b) => a + b, 0)),
          waveP50Ms: sw[Math.floor(sw.length / 2)],
          waveP95Ms: sw[sw.length - 1],
          reqP50Ms: sr[Math.floor(sr.length / 2)],
          reqP95Ms: sr[Math.min(sr.length - 1, Math.ceil(sr.length * 0.95) - 1)],
        };
      };

      for (const arm of [
        { id: 'after-clean-serial', withDebug: false, waveMode: 'serial' },
        { id: 'after-clean-conc3', withDebug: false, waveMode: 'conc3' },
        { id: 'after-debug-conc3', withDebug: true, waveMode: 'conc3' },
        { id: 'after-clean-sameroot-conc3', withDebug: false, waveMode: 'same-root-conc3' },
      ]) {
        report.D[arm.id] = await withEngine(names3, async (eng) => {
          await eng.setupWarmup();
          await runPhaseQueries(eng, cleanCaseIds.three, byId, seedsManifest, { debugMode: 'none' });
          if (arm.withDebug) {
            await runPhaseQueries(eng, cleanCaseIds.three, byId, seedsManifest, { debugMode: 'full' });
          }
          const beforeWaves = await eng.snap('before-waves');
          const { out: waveStats, peakPssMiB, peakAnonMiB } = await eng.samplePeakDuring(() => runWaves(eng, arm.waveMode));
          const afterWaves = await eng.snap('after-waves');
          const afterGc = await eng.snap('after-waves:gc');
          return { beforeWaves, afterWaves, afterGc, peakPssMiB, peakAnonMiB, waveStats };
        }, { profile: false });
        process.stderr.write(`[D:${arm.id}] done\n`);
      }
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  report.hostAfter = readHostSnapshot();
  fs.mkdirSync(path.dirname(args.outFile), { recursive: true });
  fs.writeFileSync(args.outFile, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  process.stdout.write(JSON.stringify({ ok: true, outFile: args.outFile }) + '\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
