#!/usr/bin/env node
// Stage 3.2A Experiment A2 — Controlled comparison of:
//   - copied-seed (invalidated navigation-snapshot.v1.bin -> cold sidecar fallback, as in Stage 3.2 copySeeds)
//   - valid-snapshot (in-place stateRoot with matching path + inodes, as in real production restart/wake)
//   - plus sub-step instrumentation WITHOUT eagerly requiring core/mcp in preload?
//     Note: we measure BOTH (a) uninstrumented control (minimal SIGUSR2-only preload, no core/mcp pre-require,
//     no HeapProfiler) so connected baseline matches production ~80 MiB, AND (b) profiled run for call/alloc breakdown.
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
  summarizeRequiredNumericValues,
} from './attribution-metrics.mjs';
import { readAnonVmaPartition } from './exp-32a-init-attribution.mjs';

function parseArgs(argv) {
  const out = { envManifest: null, seedsManifest: null, outFile: null, trials: 3 };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--env-manifest') { out.envManifest = path.resolve(argv[++i]); continue; }
    if (argv[i] === '--seeds-manifest') { out.seedsManifest = path.resolve(argv[++i]); continue; }
    if (argv[i] === '--out') { out.outFile = path.resolve(argv[++i]); continue; }
    if (argv[i] === '--trials') { out.trials = Number(argv[++i]); continue; }
    throw new Error('Unknown argument: ' + argv[i]);
  }
  return out;
}

function writeMinimalPreload(preloadPath) {
  fs.writeFileSync(preloadPath, `
'use strict';
const fs = require('node:fs');
const v8 = require('node:v8');
const inspector = require('node:inspector');
const { PerformanceObserver } = require('node:perf_hooks');
const allocator = process.env.G01_ALLOCATOR_PROBE ? require(process.env.G01_ALLOCATOR_PROBE) : null;
const ENABLE_PROFILE = process.env.S32A_PROFILE === '1';

function mib(b) { return Math.round((b / 1048576) * 100) / 100; }
const GC_KINDS = { 1: 'scavenge', 2: 'mark_sweep_compact', 4: 'incremental_marking', 8: 'weak_cb', 15: 'all' };
const gcEvents = [];
new PerformanceObserver((list) => {
  for (const e of list.getEntries()) {
    const sp = v8.getHeapSpaceStatistics();
    let newP = 0, newS = 0, newU = 0, oldU = 0;
    for (const s of sp) {
      if (s.space_name === 'new_space' || s.space_name === 'new_large_object_space') {
        newP += s.physical_space_size; newS += s.space_size; newU += s.space_used_size;
      } else if (s.space_name === 'old_space') oldU += s.space_used_size;
    }
    gcEvents.push({
      tMs: Math.round(e.startTime * 100) / 100,
      durMs: Math.round(e.duration * 100) / 100,
      kind: GC_KINDS[e.detail?.kind] || String(e.detail?.kind),
      newU: mib(newU), newS: mib(newS), newP: mib(newP), oldU: mib(oldU),
    });
  }
}).observe({ entryTypes: ['gc'] });

// Hook v8.deserialize lightly (no core/mcp eager require!)
let deserializeCalls = [];
const origDeser = v8.deserialize;
v8.deserialize = function (buf) {
  const t0 = performance.now();
  const len = buf?.byteLength ?? 0;
  try { return origDeser.apply(this, arguments); }
  finally {
    deserializeCalls.push({ bytes: len, ms: Math.round((performance.now() - t0) * 100) / 100 });
  }
};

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
    topSelf: [...selfMap.entries()].sort((a, b) => b[1].b - a[1].b).slice(0, 15).map(([site, v]) => ({ site, miB: mib(v.b), n: v.c })),
    topCum: [...cumMap.entries()].filter(([k]) => !k.startsWith('(root)') && !k.startsWith('(program)') && !k.startsWith('(idle)')).sort((a, b) => b[1].b - a[1].b).slice(0, 15).map(([site, v]) => ({ site, miB: mib(v.b), n: v.c })),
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
    fs.writeFileSync(dest + '.tmp', JSON.stringify({ prof, gcEvents, deserializeCalls }));
    fs.renameSync(dest + '.tmp', dest);
    return;
  }
  if (cmd === 'post-gc' && typeof global.gc === 'function') { global.gc(); global.gc(); }
  const alloc = allocator ? allocator.details(false) : null;
  const mem = process.memoryUsage();
  const hs = v8.getHeapStatistics();
  const spaces = v8.getHeapSpaceStatistics().map((s) => ({
    name: s.space_name, usedMiB: mib(s.space_used_size), sizeMiB: mib(s.space_size), physicalMiB: mib(s.physical_space_size),
  }));
  fs.writeFileSync(dest + '.tmp', JSON.stringify({ mem, hs, spaces, alloc, gcCount: gcEvents.length, deserializeCalls: deserializeCalls.length }));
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

async function runOne({ envManifest, seedsManifest, workload, preloadPath, stateRoot, names, mode, profile }) {
  const roots = names.map((n) => seedsManifest.repos[n].path);
  const { Client, StdioClientTransport } = loadSdk(path.resolve(envManifest.repoRoot, 'packages/mcp/package.json'));
  const { env } = buildIsolatedEnvironment({
    stateRoot, roots, managedEnv: {}, runtimeEnv: envManifest.managedEnv,
    baseProcessEnv: {
      PATH: process.env.PATH, HOME: envManifest.homeDir, LANG: 'C.UTF-8',
      G01_ALLOCATOR_PROBE: envManifest.allocatorProbePath,
      MALLOC_MMAP_THRESHOLD_: '131072',
      S32A_PROFILE: profile ? '1' : '0',
    },
  });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--expose-gc', '--require', preloadPath, envManifest.runtimeEntry],
    env,
    stderr: 'ignore',
  });
  const client = new Client({ name: 's32a-expA2', version: '1.0.0' });
  await client.connect(transport);
  const pid = transport.pid;

  const sig = async (cmd) => {
    const dest = path.join(stateRoot, 'sample');
    fs.writeFileSync(dest + '.phase', cmd);
    process.kill(pid, 'SIGUSR2');
    for (let i = 0; !fs.existsSync(dest) && i < 3000; i += 1) await sleep(10);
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
    return {
      label,
      pssMiB: round2(rollup.pssMiB), pssAnonMiB: round2(rollup.pssAnonMiB), pssFileMiB: round2(rollup.pssFileMiB),
      vmHwmMiB: status.vmHwmMiB, ...vma,
      heapUsedMiB: round2(raw.mem.heapUsed / 1048576), heapTotalMiB: round2(raw.mem.heapTotal / 1048576),
      v8PhysMiB: round2(raw.spaces.reduce((a, s) => a + s.physicalMiB, 0)),
      newSpacePhysMiB: round2(newSp.reduce((a, s) => a + s.physicalMiB, 0)),
      newSpaceSizeMiB: round2(newSp.reduce((a, s) => a + s.sizeMiB, 0)),
      oldSpaceUsedMiB: oldSp?.usedMiB ?? 0, oldSpacePhysMiB: oldSp?.physicalMiB ?? 0,
      externalMiB: round2(raw.mem.external / 1048576),
      allocInUseMiB: alloc.allocator, glibcFreeMiB: alloc.glibcFree, arenaSystemMiB: mi?.totalArenaSystemMiB ?? null,
      gcCount: raw.gcCount, deserializeCalls: raw.deserializeCalls,
    };
  };
  const call = async (tool, a) => {
    const t0 = performance.now();
    const r = await client.callTool({ name: tool, arguments: a }, { timeout: 300_000 });
    const text = r.content?.find((c) => c.type === 'text')?.text ?? '';
    let json = null;
    try { json = JSON.parse(text); } catch { /* ignore */ }
    return { text, json, isError: r.isError === true, elapsedMs: round2(performance.now() - t0) };
  };

  const stages = [];
  const timings = {};
  let profOut = null;
  try {
    stages.push(await snap('connected'));
    if (profile) await sig('START_PROF');

    if (mode === 'ensure') {
      const t0 = performance.now();
      for (const r of roots) {
        await ensureIndexed({ call }, r);
      }
      timings.ensureIndexedMs = round2(performance.now() - t0);
      stages.push(await snap('after-ensureIndexed'));

      const t1 = performance.now();
      for (const r of roots) {
        await settleSync({ call }, r);
      }
      timings.settleSyncMs = round2(performance.now() - t1);
      stages.push(await snap('after-settleSync'));
      if (profile) profOut = await sig('STOP_PROF');

      const t2 = performance.now();
      for (const n of names) {
        const q = workload.repos.find((r) => r.name === n).queries[0].query;
        await call('search_codebase', { path: seedsManifest.repos[n].path, query: q, limit: 10 });
      }
      timings.firstSearchAllMs = round2(performance.now() - t2);
      stages.push(await snap('after-first-search'));
      stages.push(await snap('post-gc', 'post-gc'));
    } else if (mode === 'direct-search') {
      const t0 = performance.now();
      for (const n of names) {
        const q = workload.repos.find((r) => r.name === n).queries[0].query;
        await call('search_codebase', { path: seedsManifest.repos[n].path, query: q, limit: 10 });
      }
      timings.firstSearchAllMs = round2(performance.now() - t0);
      stages.push(await snap('after-first-search'));
      if (profile) profOut = await sig('STOP_PROF');
      stages.push(await snap('post-gc', 'post-gc'));
    }
    return { stages, timings, profOut };
  } finally {
    await client.close().catch(() => undefined);
  }
}

async function warmInPlaceSnapshots({ envManifest, seedsManifest, workload, stateRoot, names }) {
  // Run one session that queries all roots (triggering navigation snapshot rebuild on this stateRoot)
  // and cleanly closes so navigation-snapshot.v1.bin matches this exact stateRoot's path and inodes!
  const roots = names.map((n) => seedsManifest.repos[n].path);
  const { Client, StdioClientTransport } = loadSdk(path.resolve(envManifest.repoRoot, 'packages/mcp/package.json'));
  const { env } = buildIsolatedEnvironment({
    stateRoot, roots, managedEnv: {}, runtimeEnv: envManifest.managedEnv,
    baseProcessEnv: { PATH: process.env.PATH, HOME: envManifest.homeDir, LANG: 'C.UTF-8', MALLOC_MMAP_THRESHOLD_: '131072' },
  });
  const transport = new StdioClientTransport({ command: process.execPath, args: [envManifest.runtimeEntry], env, stderr: 'ignore' });
  const client = new Client({ name: 's32a-warmer', version: '1.0.0' });
  await client.connect(transport);
  try {
    for (const n of names) {
      const q = workload.repos.find((r) => r.name === n).queries[0].query;
      await client.callTool({ name: 'search_codebase', arguments: { path: seedsManifest.repos[n].path, query: q, limit: 10 } }, { timeout: 300_000 });
    }
    await sleep(1500); // allow background snapshot write to complete
  } finally {
    await client.close().catch(() => undefined);
  }
}

function summarize(runs, trials) {
  const labels = runs[0].stages.map((s) => s.label);
  const fields = ['pssMiB', 'pssAnonMiB', 'pssFileMiB', 'vmHwmMiB', 'vma256kPssMiB', 'heapBrkPssMiB', 'anonOtherRwPssMiB', 'heapUsedMiB', 'v8PhysMiB', 'newSpacePhysMiB', 'newSpaceSizeMiB', 'oldSpaceUsedMiB', 'oldSpacePhysMiB', 'externalMiB', 'glibcFreeMiB', 'arenaSystemMiB', 'deserializeCalls'];
  const stages = {};
  for (const label of labels) {
    const rows = runs.map((r) => r.stages.find((s) => s.label === label));
    stages[label] = {};
    for (const f of fields) {
      if (rows[0]?.[f] !== null && rows[0]?.[f] !== undefined) {
        stages[label][f] = summarizeRequiredNumericValues(rows.map((r) => r[f]), trials, `${label}.${f}`);
      }
    }
  }
  const timings = {};
  for (const k of Object.keys(runs[0].timings)) {
    timings[k] = summarizeRequiredNumericValues(runs.map((r) => r.timings[k]), trials, `timing.${k}`);
  }
  return { trials, stages, timings };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const envManifest = JSON.parse(fs.readFileSync(args.envManifest, 'utf8'));
  const seedsManifest = JSON.parse(fs.readFileSync(args.seedsManifest, 'utf8'));
  const { workload } = createRegistration();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 's32a-expA2-'));
  const preloadPath = path.join(tmpDir, 'min-preload.cjs');
  writeMinimalPreload(preloadPath);

  const report = { createdAt: new Date().toISOString(), trials: args.trials, hostBefore: readHostSnapshot(), arms: {} };
  const configs = [
    { id: '1root-copied-cold-ensure', names: ['trufflehog'], validSnap: false, mode: 'ensure' },
    { id: '1root-valid-snap-ensure', names: ['trufflehog'], validSnap: true, mode: 'ensure' },
    { id: '1root-valid-snap-direct', names: ['trufflehog'], validSnap: true, mode: 'direct-search' },
    { id: '3root-copied-cold-ensure', names: ['trufflehog', 'tessera', 'claive'], validSnap: false, mode: 'ensure' },
    { id: '3root-valid-snap-ensure', names: ['trufflehog', 'tessera', 'claive'], validSnap: true, mode: 'ensure' },
  ];

  try {
    for (const cfg of configs) {
      const runs = [];
      let sampleProf = null;
      for (let t = 0; t < args.trials; t += 1) {
        const stateRoot = fs.mkdtempSync(path.join(tmpDir, `st-${cfg.id}-t${t}-`));
        copySeeds(cfg.names, seedsManifest, stateRoot);
        if (cfg.validSnap) {
          await warmInPlaceSnapshots({ envManifest, seedsManifest, workload, stateRoot, names: cfg.names });
        }
        runs.push(await runOne({ envManifest, seedsManifest, workload, preloadPath, stateRoot, names: cfg.names, mode: cfg.mode, profile: false }));
        if (t === 0) {
          // Run 1 separate profiled trial (excluded from unprofiled medians)
          const pState = fs.mkdtempSync(path.join(tmpDir, `stp-${cfg.id}-`));
          copySeeds(cfg.names, seedsManifest, pState);
          if (cfg.validSnap) await warmInPlaceSnapshots({ envManifest, seedsManifest, workload, stateRoot: pState, names: cfg.names });
          const pr = await runOne({ envManifest, seedsManifest, workload, preloadPath, stateRoot: pState, names: cfg.names, mode: cfg.mode, profile: true });
          sampleProf = pr.profOut;
          fs.rmSync(pState, { recursive: true, force: true });
        }
        fs.rmSync(stateRoot, { recursive: true, force: true });
      }
      report.arms[cfg.id] = { ...summarize(runs, args.trials), profile: sampleProf };
      process.stderr.write(`[ExpA2:${cfg.id}] done\n`);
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
