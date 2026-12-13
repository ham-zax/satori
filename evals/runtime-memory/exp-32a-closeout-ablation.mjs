#!/usr/bin/env node
// Stage 3.2A Closeout — Level 2 Direct-Engine Ablation (Objective E + G) &
// Symmetric Controlled Debug/Concurrency Verification (Objective H).
//
// Part 1 (ablation): Interleaved 3-trial direct-engine runs on frozen 3-root with
// rebuilt valid in-place snapshots (asserting deserCount === 3 per trial!):
//   - T0:     Unmodified runtime (valid snapshots)
//   - T2-C:   Redundant deep cloning removal only
//   - T2-S:   Production-credible structured serialization lifecycle only
//   - T2-CS:  T2-C + T2-S
//   - T12:    T1 auxiliary pre-indexing + T2-CS
//   - T3-sel: Source-selector-only optimization (32 MiB VerifiedRerankSourceCache unchanged)
// Plus 1 separate HeapProfiler allocation-sampling trial per arm (excluded from PSS/latency medians).
//
// Part 2 (objH): Symmetric, zero-profiler, 3-trial valid-snapshot verification of:
//   - Clean->Clean vs Clean->FullDebug vs FullDebug->Clean (3-root)
//   - after-clean-serial vs after-clean-conc3 vs after-debug-conc3 (3-root)
import assert from 'node:assert/strict';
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
  readSmapsRollup,
  round2,
  summarizeRequiredNumericValues,
} from './attribution-metrics.mjs';
import { readAnonVmaPartition } from './exp-32a-init-attribution.mjs';
import { rebuildValidInPlaceSnapshots } from './exp-32a-treatments.mjs';
import { applyCloseoutPatches } from './exp-32a-closeout-patches.mjs';
import { normalizeToolResponseForEquivalence } from './exp-32a-equivalence.mjs';
import { latencySummary } from './contracts.mjs';
import { sha256 } from './runner-support.mjs';

function parseArgs(argv) {
  const out = {
    envManifest: null,
    seedsManifest: null,
    outFile: null,
    trials: 3,
    parts: ['ablation', 'objH'],
    ablationArms: ['T0', 'T2-C', 'T2-S', 'T2-CS', 'T12', 'T3-sel'],
  };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--env-manifest') { out.envManifest = path.resolve(argv[++i]); continue; }
    if (argv[i] === '--seeds-manifest') { out.seedsManifest = path.resolve(argv[++i]); continue; }
    if (argv[i] === '--out') { out.outFile = path.resolve(argv[++i]); continue; }
    if (argv[i] === '--trials') { out.trials = Number(argv[++i]); continue; }
    if (argv[i] === '--parts') { out.parts = argv[++i].split(',').filter(Boolean); continue; }
    if (argv[i] === '--ablation-arms') { out.ablationArms = argv[++i].split(',').filter(Boolean); continue; }
    throw new Error('Unknown argument: ' + argv[i]);
  }
  return out;
}

function writeDirectPreload(preloadPath) {
  fs.writeFileSync(preloadPath, `
'use strict';
const fs = require('node:fs');
const v8 = require('node:v8');
const inspector = require('node:inspector');
const allocator = process.env.G01_ALLOCATOR_PROBE ? require(process.env.G01_ALLOCATOR_PROBE) : null;
const ENABLE_PROF = process.env.S32AC_PROF === '1';

let deserCount = 0;
let deserBytes = 0;
const origDeser = v8.deserialize;
v8.deserialize = function (buf) {
  deserCount += 1;
  deserBytes += buf?.byteLength ?? 0;
  return origDeser.apply(this, arguments);
};
function mib(b) { return Math.round((b / 1048576) * 100) / 100; }

let session = null;
let sampling = false;
function postSync(m, p = {}) {
  let errOut = null, resOut = null;
  session.post(m, p, (e, r) => { errOut = e; resOut = r; });
  if (errOut) throw errOut;
  return resOut;
}
if (ENABLE_PROF) {
  session = new inspector.Session();
  session.connect();
  postSync('HeapProfiler.enable');
}

function summarizeProf(profile) {
  if (!profile?.head) return null;
  let total = 0;
  const selfByNode = new Map();
  for (const s of profile.samples || []) {
    total += s.size;
    selfByNode.set(s.nodeId, (selfByNode.get(s.nodeId) || 0) + s.size);
  }
  const bySite = new Map();
  function walk(node) {
    const cf = node.callFrame || {};
    const own = selfByNode.get(node.id) || 0;
    if (own > 0) {
      const url = (cf.url || '(native)').replace(/^.*node_modules\\//, 'nm/');
      const key = (cf.functionName || '(anon)') + ' @ ' + url + ':' + ((cf.lineNumber ?? -1) + 1);
      bySite.set(key, (bySite.get(key) || 0) + own);
    }
    for (const ch of node.children || []) walk(ch);
  }
  walk(profile.head);
  return {
    totalSampledMiB: mib(total),
    samples: (profile.samples || []).length,
    topSelf: [...bySite.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([site, b]) => ({ site, miB: mib(b) })),
  };
}

process.on('SIGUSR2', () => {
  const dest = process.env.SATORI_STATE_ROOT + '/sample';
  const cmd = fs.readFileSync(dest + '.phase', 'utf8').trim();
  if (cmd === 'START_PROF') {
    if (ENABLE_PROF && !sampling) {
      postSync('HeapProfiler.startSampling', { samplingInterval: 16384, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
      sampling = true;
    }
    fs.writeFileSync(dest + '.tmp', JSON.stringify({ ok: true }));
    fs.renameSync(dest + '.tmp', dest);
    return;
  }
  if (cmd === 'STOP_PROF') {
    let prof = null;
    if (ENABLE_PROF && sampling) {
      prof = summarizeProf(postSync('HeapProfiler.stopSampling')?.profile);
      sampling = false;
    }
    fs.writeFileSync(dest + '.tmp', JSON.stringify({ prof }));
    fs.renameSync(dest + '.tmp', dest);
    return;
  }
  if (cmd.endsWith(':gc') && typeof global.gc === 'function') { global.gc(); global.gc(); }
  const alloc = allocator ? allocator.details(false) : null;
  const mem = process.memoryUsage();
  const spaces = v8.getHeapSpaceStatistics().map((s) => ({
    name: s.space_name, usedMiB: mib(s.space_used_size), physicalMiB: mib(s.physical_space_size),
  }));
  fs.writeFileSync(dest + '.tmp', JSON.stringify({ mem, spaces, alloc, deserCount, deserMiB: mib(deserBytes) }));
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
      if (fs.existsSync(src)) fs.cpSync(src, path.join(stateRoot, comp), { recursive: true, force: true, mode: fs.constants.COPYFILE_FICLONE });
    }
  }
}

async function openDirect({ envManifest, seedsManifest, runtimeEntry, preloadPath, names, profile = false }) {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 's32ac-dir-'));
  copySeeds(names, seedsManifest, stateRoot);
  await rebuildValidInPlaceSnapshots({ envManifest, stateRoot, names });
  const roots = names.map((n) => seedsManifest.repos[n].path);
  const { Client, StdioClientTransport } = loadSdk(path.resolve(envManifest.repoRoot, 'packages/mcp/package.json'));
  const { env } = buildIsolatedEnvironment({
    stateRoot, roots, managedEnv: {}, runtimeEnv: envManifest.managedEnv,
    baseProcessEnv: {
      PATH: process.env.PATH, HOME: envManifest.homeDir, LANG: 'C.UTF-8',
      G01_ALLOCATOR_PROBE: envManifest.allocatorProbePath,
      MALLOC_MMAP_THRESHOLD_: '131072',
      S32AC_PROF: profile ? '1' : '0',
    },
  });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--expose-gc', '--require', preloadPath, runtimeEntry],
    env,
    stderr: 'ignore',
  });
  const client = new Client({ name: 's32ac-direct', version: '1.0.0' });
  await client.connect(transport);
  const pid = transport.pid;

  const sig = async (cmd) => {
    const dest = path.join(stateRoot, 'sample');
    fs.writeFileSync(dest + '.phase', cmd);
    process.kill(pid, 'SIGUSR2');
    for (let i = 0; !fs.existsSync(dest) && i < 3000; i += 1) await sleep(10);
    if (!fs.existsSync(dest)) throw new Error('SIGUSR2 timeout: ' + cmd);
    const raw = JSON.parse(fs.readFileSync(dest, 'utf8'));
    fs.unlinkSync(dest);
    return raw;
  };
  const snap = async (label, cmd = label) => {
    const raw = await sig(cmd);
    const rollup = readSmapsRollup(pid);
    const vma = readAnonVmaPartition(pid);
    const { mallocInfoXml, ...rest } = raw.alloc;
    const alloc = Object.fromEntries(Object.entries(rest).map(([k, v]) => [k, typeof v === 'number' && !['ordblks', 'hblks'].includes(k) ? round2(v / 1048576) : v]));
    const mi = parseMallocInfoSummary(mallocInfoXml);
    const newSp = raw.spaces.filter((s) => s.name.includes('new_space') || s.name === 'new_large_object_space');
    const oldSp = raw.spaces.find((s) => s.name === 'old_space');
    return {
      label,
      pssMiB: round2(rollup.pssMiB), pssAnonMiB: round2(rollup.pssAnonMiB),
      vma256kPssMiB: vma.vma256kPssMiB, heapBrkPssMiB: vma.heapBrkPssMiB, anonOtherRwPssMiB: vma.anonOtherRwPssMiB,
      heapUsedMiB: round2(raw.mem.heapUsed / 1048576),
      newSpacePhysMiB: round2(newSp.reduce((a, s) => a + s.physicalMiB, 0)),
      oldSpacePhysMiB: oldSp?.physicalMiB ?? 0,
      externalMiB: round2(raw.mem.external / 1048576),
      glibcFreeMiB: alloc.glibcFree, arenaSystemMiB: mi?.totalArenaSystemMiB ?? null,
      deserCount: raw.deserCount, deserMiB: raw.deserMiB,
    };
  };
  const call = async (tool, a) => {
    const t0 = performance.now();
    const r = await client.callTool({ name: tool, arguments: a }, { timeout: 300_000 });
    const text = r.content?.find((c) => c.type === 'text')?.text ?? '';
    let json = null; try { json = JSON.parse(text); } catch { /* Preserve the raw response for diagnostics. */ }
    return { text, json, isError: r.isError === true, elapsedMs: round2(performance.now() - t0) };
  };
  const peakDuring = async (fn) => {
    let peak = 0;
    let running = true;
    const poll = (async () => {
      while (running) {
        try { const r = readSmapsRollup(pid); if (r.pssMiB > peak) peak = r.pssMiB; } catch { /* The sampled process may already have exited. */ }
        await sleep(100);
      }
    })();
    try {
      const out = await fn();
      return { out, peakPssMiB: round2(peak) };
    } finally { running = false; await poll; }
  };
  const close = async () => {
    await client.close().catch(() => undefined);
    fs.rmSync(stateRoot, { recursive: true, force: true });
  };
  return { pid, sig, snap, call, peakDuring, close };
}

const ABLATION_FLAGS = {
  T0: {},
  'T2-C': { debugClonesOnly: true },
  'T2-S': { structuredSerialize: true },
  'T2-CS': { debugClonesOnly: true, structuredSerialize: true },
  T12: { fastMatchAux: true, debugClonesOnly: true, structuredSerialize: true },
  'T3-sel': { selectorOnly: true },
};

async function runFullActiveDirect({ envManifest, seedsManifest, registration, runtimeEntry, preloadPath, profile = false }) {
  const names = ['trufflehog', 'tessera', 'claive'];
  const byId = new Map(registration.workload.repos.flatMap((repo) => repo.queries.map((q) => [`${repo.name}/${q.id}`, { repo: repo.name, query: q }])));
  const eng = await openDirect({ envManifest, seedsManifest, runtimeEntry, preloadPath, names, profile });
  try {
    const tInit0 = performance.now();
    for (const n of names) {
      const p = seedsManifest.repos[n].path;
      const idx = await ensureIndexed({ call: eng.call }, p);
      const sy = await settleSync({ call: eng.call }, p);
      if (!idx.reused) throw new Error('Expected reused index: ' + n);
      if (sy.publicationId && idx.publicationId && sy.publicationId !== idx.publicationId) {
        throw new Error('Publication changed: ' + n);
      }
    }
    const initWallMs = round2(performance.now() - tInit0);
    const afterInit = await eng.snap('afterInit');
    // Independently confirm actual snapshot consumption on all 3 roots!
    assert.equal(afterInit.deserCount, 3, `Expected 3 v8.deserialize snapshot loads, got ${afterInit.deserCount}`);

    for (const n of names) {
      await eng.call('search_codebase', { path: seedsManifest.repos[n].path, query: 'Find implementation that validates input and returns a result', limit: 10 });
    }
    const afterWarmup = await eng.snap('afterWarmup');

    const cleanLats = [];
    const cleanDigests = [];
    const cleanRes = await eng.peakDuring(async () => {
      for (const cid of registration.cleanCaseIds.three) {
        const reg = byId.get(cid);
        const r = await eng.call('search_codebase', { path: seedsManifest.repos[reg.repo].path, query: reg.query.query, limit: 10 });
        if (r.isError || r.json?.status !== 'ok') throw new Error('clean failed: ' + cid);
        cleanLats.push(r.elapsedMs);
        const norm = normalizeToolResponseForEquivalence({ isError: r.isError, content: [{ type: 'text', text: r.text }] });
        cleanDigests.push([cid, sha256(norm.content[0].text)]);
      }
    });
    const afterClean = await eng.snap('afterClean');

    if (profile) await eng.sig('START_PROF');
    const qualLats = [];
    const qualDigests = [];
    const qualRes = await eng.peakDuring(async () => {
      for (const cid of registration.cleanCaseIds.three) {
        const reg = byId.get(cid);
        const r = await eng.call('search_codebase', {
          path: seedsManifest.repos[reg.repo].path, query: reg.query.query, limit: 10,
          debugMode: 'full', debugCandidateLimit: 80,
        });
        if (r.isError || r.json?.status !== 'ok') throw new Error('qual failed: ' + cid);
        qualLats.push(r.elapsedMs);
        const norm = normalizeToolResponseForEquivalence({ isError: r.isError, content: [{ type: 'text', text: r.text }] });
        qualDigests.push([cid, sha256(norm.content[0].text)]);
      }
    });
    const qualProf = profile ? (await eng.sig('STOP_PROF')).prof : null;
    const afterQual = await eng.snap('afterQual');

    const waveLats = [];
    const reqLats = [];
    const concRes = await eng.peakDuring(async () => {
      for (const wave of registration.workload.concurrency) {
        const t0 = performance.now();
        const res = await Promise.all(wave.cases.map((cid) => {
          const reg = byId.get(cid);
          return eng.call('search_codebase', { path: seedsManifest.repos[reg.repo].path, query: reg.query.query, limit: 10 });
        }));
        waveLats.push(round2(performance.now() - t0));
        for (const r of res) {
          if (r.isError || r.json?.status !== 'ok') throw new Error('conc failed');
          reqLats.push(r.elapsedMs);
        }
      }
    });
    const afterConc = await eng.snap('afterConc');
    const postGc = await eng.snap('postGc', 'postGc:gc');

    const activePeakPssMiB = round2(Math.max(
      cleanRes.peakPssMiB, qualRes.peakPssMiB, concRes.peakPssMiB,
      afterInit.pssMiB, afterWarmup.pssMiB, afterClean.pssMiB, afterQual.pssMiB, afterConc.pssMiB,
    ));
    return {
      activePeakPssMiB,
      cleanPeakPssMiB: cleanRes.peakPssMiB,
      qualPeakPssMiB: qualRes.peakPssMiB,
      concPeakPssMiB: concRes.peakPssMiB,
      initWallMs,
      cleanP50Ms: round2(latencySummary(cleanLats).p50Ms),
      qualP50Ms: round2(latencySummary(qualLats).p50Ms),
      concWaveP95Ms: round2(latencySummary(waveLats).p95Ms),
      concReqP95Ms: round2(latencySummary(reqLats).p95Ms),
      stages: { afterInit, afterWarmup, afterClean, afterQual, afterConc, postGc },
      cleanDigest: sha256(JSON.stringify(cleanDigests)),
      qualDigest: sha256(JSON.stringify(qualDigests)),
      qualProf,
    };
  } finally {
    await eng.close();
  }
}

async function runObjHMatrix({ envManifest, seedsManifest, registration, preloadPath, trials }) {
  const names = ['trufflehog', 'tessera', 'claive'];
  const byId = new Map(registration.workload.repos.flatMap((repo) => repo.queries.map((q) => [`${repo.name}/${q.id}`, { repo: repo.name, query: q }])));
  const runCases = async (eng, debugMode) => {
    const lats = [];
    for (const cid of registration.cleanCaseIds.three) {
      const reg = byId.get(cid);
      const r = await eng.call('search_codebase', {
        path: seedsManifest.repos[reg.repo].path, query: reg.query.query, limit: 10,
        ...(debugMode === 'full' ? { debugMode: 'full', debugCandidateLimit: 80 } : {}),
      });
      if (r.isError || r.json?.status !== 'ok') throw new Error('objH query failed: ' + cid);
      lats.push(r.elapsedMs);
    }
    return round2(latencySummary(lats).p50Ms);
  };
  const runWaves = async (eng, serial) => {
    const wLats = [];
    for (const wave of registration.workload.concurrency) {
      const t0 = performance.now();
      if (serial) {
        for (const cid of wave.cases) {
          const reg = byId.get(cid);
          await eng.call('search_codebase', { path: seedsManifest.repos[reg.repo].path, query: reg.query.query, limit: 10 });
        }
      } else {
        await Promise.all(wave.cases.map((cid) => {
          const reg = byId.get(cid);
          return eng.call('search_codebase', { path: seedsManifest.repos[reg.repo].path, query: reg.query.query, limit: 10 });
        }));
      }
      wLats.push(round2(performance.now() - t0));
    }
    return round2(latencySummary(wLats).p95Ms);
  };

  // Debug ordering (symmetric zero-profiler, valid snapshots, 3 interleaved trials)
  const debugArms = [
    { id: 'clean-to-clean', p1: 'none', p2: 'none' },
    { id: 'clean-to-fulldebug', p1: 'none', p2: 'full' },
    { id: 'fulldebug-to-clean', p1: 'full', p2: 'none' },
  ];
  const debugRuns = Object.fromEntries(debugArms.map((a) => [a.id, []]));
  for (let b = 0; b < trials; b += 1) {
    const order = debugArms.map((_, i) => debugArms[(i + b) % debugArms.length]);
    for (const arm of order) {
      const eng = await openDirect({ envManifest, seedsManifest, runtimeEntry: envManifest.runtimeEntry, preloadPath, names, profile: false });
      try {
        for (const n of names) {
          await ensureIndexed({ call: eng.call }, seedsManifest.repos[n].path);
          await settleSync({ call: eng.call }, seedsManifest.repos[n].path);
          await eng.call('search_codebase', { path: seedsManifest.repos[n].path, query: 'Find implementation that validates input and returns a result', limit: 10 });
        }
        const afterWarmup = await eng.snap('afterWarmup');
        assert.equal(afterWarmup.deserCount, 3, 'objH debug expected 3 snapshots');
        const p1 = await eng.peakDuring(() => runCases(eng, arm.p1));
        const afterP1 = await eng.snap('afterP1');
        const p2 = await eng.peakDuring(() => runCases(eng, arm.p2));
        const afterP2 = await eng.snap('afterP2');
        const postGc = await eng.snap('postGc', 'postGc:gc');
        debugRuns[arm.id].push({
          p1PeakMiB: p1.peakPssMiB, p1P50Ms: p1.out, afterP1PssMiB: afterP1.pssMiB,
          p2PeakMiB: p2.peakPssMiB, p2P50Ms: p2.out, afterP2PssMiB: afterP2.pssMiB,
          postGcPssMiB: postGc.pssMiB, postGcV256MiB: postGc.vma256kPssMiB,
        });
        process.stderr.write(`[ObjH:debug:b${b + 1}:${arm.id}] p1Peak=${p1.peakPssMiB} p2Peak=${p2.peakPssMiB} postGc=${postGc.pssMiB}\n`);
      } finally { await eng.close(); }
    }
  }

  // Concurrency isolation (symmetric zero-profiler, valid snapshots, 3 interleaved trials)
  const concArms = [
    { id: 'after-clean-serial', withDebug: false, serial: true },
    { id: 'after-clean-conc3', withDebug: false, serial: false },
    { id: 'after-debug-conc3', withDebug: true, serial: false },
  ];
  const concRuns = Object.fromEntries(concArms.map((a) => [a.id, []]));
  for (let b = 0; b < trials; b += 1) {
    const order = concArms.map((_, i) => concArms[(i + b) % concArms.length]);
    for (const arm of order) {
      const eng = await openDirect({ envManifest, seedsManifest, runtimeEntry: envManifest.runtimeEntry, preloadPath, names, profile: false });
      try {
        for (const n of names) {
          await ensureIndexed({ call: eng.call }, seedsManifest.repos[n].path);
          await settleSync({ call: eng.call }, seedsManifest.repos[n].path);
          await eng.call('search_codebase', { path: seedsManifest.repos[n].path, query: 'Find implementation that validates input and returns a result', limit: 10 });
        }
        await runCases(eng, 'none');
        if (arm.withDebug) await runCases(eng, 'full');
        const beforeWaves = await eng.snap('beforeWaves');
        assert.equal(beforeWaves.deserCount, 3, 'objH conc expected 3 snapshots');
        const w = await eng.peakDuring(() => runWaves(eng, arm.serial));
        const afterWaves = await eng.snap('afterWaves');
        const postGc = await eng.snap('postGc', 'postGc:gc');
        concRuns[arm.id].push({
          beforeWavesPssMiB: beforeWaves.pssMiB,
          wavePeakPssMiB: w.peakPssMiB,
          waveDeltaMiB: round2(w.peakPssMiB - beforeWaves.pssMiB),
          waveP95Ms: w.out,
          afterWavesPssMiB: afterWaves.pssMiB,
          postGcPssMiB: postGc.pssMiB,
        });
        process.stderr.write(`[ObjH:conc:b${b + 1}:${arm.id}] before=${beforeWaves.pssMiB} peak=${w.peakPssMiB} postGc=${postGc.pssMiB}\n`);
      } finally { await eng.close(); }
    }
  }

  const summarizeObj = (map) => Object.fromEntries(Object.entries(map).map(([k, rows]) => {
    const out = {};
    for (const field of Object.keys(rows[0])) {
      out[field] = summarizeRequiredNumericValues(rows.map((r) => r[field]), trials, `${k}.${field}`);
    }
    return [k, out];
  }));
  return { debugOrdering: summarizeObj(debugRuns), concurrency: summarizeObj(concRuns) };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const envManifest = JSON.parse(fs.readFileSync(args.envManifest, 'utf8'));
  const seedsManifest = JSON.parse(fs.readFileSync(args.seedsManifest, 'utf8'));
  const registration = createRegistration();

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 's32ac-abl-'));
  const preloadPath = path.join(tmpDir, 'direct-preload.cjs');
  writeDirectPreload(preloadPath);

  const report = { createdAt: new Date().toISOString(), trials: args.trials, hostBefore: readHostSnapshot() };

  try {
    if (args.parts.includes('ablation')) {
      const armEntries = {};
      const patchReceipts = {};
      for (const arm of args.ablationArms) {
        const flags = ABLATION_FLAGS[arm];
        if (!flags) throw new Error('Unknown ablation arm: ' + arm);
        if (Object.keys(flags).length === 0) {
          armEntries[arm] = envManifest.runtimeEntry;
          patchReceipts[arm] = { flags: {}, modifiedFiles: [] };
        } else {
          const dir = path.join(tmpDir, `rt-${arm}`);
          fs.cpSync(envManifest.runtimeRoot, dir, { recursive: true, mode: fs.constants.COPYFILE_FICLONE });
          patchReceipts[arm] = applyCloseoutPatches(dir, flags);
          armEntries[arm] = path.join(dir, 'node_modules/@satori-code/mcp/dist/index.js');
        }
      }

      const runsByArm = Object.fromEntries(args.ablationArms.map((a) => [a, []]));
      // Interleaved Latin-square blocks across all ablation arms
      for (let b = 0; b < args.trials; b += 1) {
        const order = args.ablationArms.map((_, i) => args.ablationArms[(i + b) % args.ablationArms.length]);
        for (const arm of order) {
          const r = await runFullActiveDirect({
            envManifest, seedsManifest, registration, runtimeEntry: armEntries[arm], preloadPath, profile: false,
          });
          runsByArm[arm].push(r);
          process.stderr.write(`[Abl:b${b + 1}:${arm}] peak=${r.activePeakPssMiB} qualPeak=${r.qualPeakPssMiB} postGc=${r.stages.postGc.pssMiB} qualP50=${r.qualP50Ms}ms\n`);
        }
      }

      // Separate 1-trial HeapProfiler allocation sampling pass for T0, T2-C, T2-S, T2-CS, T3-sel
      const allocProfiles = {};
      for (const arm of args.ablationArms) {
        const pr = await runFullActiveDirect({
          envManifest, seedsManifest, registration, runtimeEntry: armEntries[arm], preloadPath, profile: true,
        });
        allocProfiles[arm] = pr.qualProf;
        process.stderr.write(`[Abl:prof:${arm}] qualSampledMiB=${pr.qualProf?.totalSampledMiB}\n`);
      }

      const armsSummary = {};
      for (const arm of args.ablationArms) {
        const rows = runsByArm[arm];
        const sum = (fn, l) => summarizeRequiredNumericValues(rows.map(fn), args.trials, `${arm}.${l}`);
        armsSummary[arm] = {
          patchReceipt: patchReceipts[arm],
          activePeakPssMiB: sum((r) => r.activePeakPssMiB, 'activePeak'),
          cleanPeakPssMiB: sum((r) => r.cleanPeakPssMiB, 'cleanPeak'),
          qualPeakPssMiB: sum((r) => r.qualPeakPssMiB, 'qualPeak'),
          concPeakPssMiB: sum((r) => r.concPeakPssMiB, 'concPeak'),
          postGcPssMiB: sum((r) => r.stages.postGc.pssMiB, 'postGcPss'),
          postGcHeapUsedMiB: sum((r) => r.stages.postGc.heapUsedMiB, 'postGcHeap'),
          postGcV256MiB: sum((r) => r.stages.postGc.vma256kPssMiB, 'postGcV256'),
          afterInitPssMiB: sum((r) => r.stages.afterInit.pssMiB, 'afterInitPss'),
          initWallMs: sum((r) => r.initWallMs, 'initWallMs'),
          cleanP50Ms: sum((r) => r.cleanP50Ms, 'cleanP50Ms'),
          qualP50Ms: sum((r) => r.qualP50Ms, 'qualP50Ms'),
          concWaveP95Ms: sum((r) => r.concWaveP95Ms, 'concWaveP95Ms'),
          concReqP95Ms: sum((r) => r.concReqP95Ms, 'concReqP95Ms'),
          cleanDigests: rows.map((r) => r.cleanDigest),
          qualDigests: rows.map((r) => r.qualDigest),
          qualAllocProfile: allocProfiles[arm],
        };
      }
      report.ablation = armsSummary;
    }

    if (args.parts.includes('objH')) {
      report.objH = await runObjHMatrix({ envManifest, seedsManifest, registration, preloadPath, trials: args.trials });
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
