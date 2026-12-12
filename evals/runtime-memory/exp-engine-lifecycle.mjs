#!/usr/bin/env node
// Stage 3.2 direct-engine lifecycle attribution:
// - Experiment C2: Navigation operations (file_outline, read_file/open_symbol, call_graph, search),
//   reversed order (nav->search vs search->nav), 1-root vs 3-root (1 queried vs 3 queried),
//   and prefetch diagnostic isolation.
// - Experiment G: Direct-engine 1-root and 3-root baseline with smaps, V8, mallinfo2/malloc_info,
//   navigation cache release, and malloc_trim(0), comparing default glibc vs MALLOC_MMAP_THRESHOLD_=131072.
// - Experiment E: Initial full indexing, settled post-index, first search, no-op sync,
//   small 1-file incremental edit + publication, and allocator trim on disposable repo copies.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { buildIsolatedEnvironment, loadSdk } from './session.mjs';
import { createRegistration } from './workload.mjs';
import { ensureIndexed, settleSync } from '../reranker-benchmark/run.mjs';
import { LinuxProcessLedger, startBufferedSampling } from './process-evidence.mjs';
import {
  parseMallocInfoSummary,
  readHostSnapshot,
  readSmapsGrouped,
  readSmapsRollup,
  round2,
  summarizeNumericValues,
} from './attribution-metrics.mjs';

const REPO_FILES = {
  trufflehog: 'pkg/verificationcache/verification_cache.go',
  tessera: 'packages/ssot/src/hlc.ts',
  claive: 'bin/claivelib/memcap.py',
};

function parseArgs(argv) {
  const out = {
    envManifest: null,
    seedsManifest: null,
    outFile: null,
    parts: ['G', 'C2', 'E'],
    trials: 3,
  };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--env-manifest') { out.envManifest = path.resolve(argv[++i]); continue; }
    if (argv[i] === '--seeds-manifest') { out.seedsManifest = path.resolve(argv[++i]); continue; }
    if (argv[i] === '--out') { out.outFile = path.resolve(argv[++i]); continue; }
    if (argv[i] === '--parts') { out.parts = argv[++i].split(',').filter(Boolean); continue; }
    if (argv[i] === '--trials') { out.trials = Number(argv[++i]); continue; }
    throw new Error('Unknown argument: ' + argv[i]);
  }
  if (!out.envManifest || !out.seedsManifest || !out.outFile) {
    throw new Error('--env-manifest, --seeds-manifest, and --out are required');
  }
  return out;
}

function copySeedToState(seedDir, stateRoot) {
  for (const component of ['publications', 'vector', 'typescript-resolution']) {
    const source = path.join(seedDir, component);
    if (!fs.existsSync(source)) continue;
    fs.cpSync(source, path.join(stateRoot, component), {
      recursive: true,
      force: true,
      mode: fs.constants.COPYFILE_FICLONE,
    });
  }
}

function writeEnginePreload(preloadPath, coreDistDir) {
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
    const allocator = process.env.G01_ALLOCATOR_PROBE ? require(process.env.G01_ALLOCATOR_PROBE) : null;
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
      const doTrim = phase === 'trimmed' || phase.endsWith(':trimmed');
      let alloc = null;
      if (allocator) {
        alloc = typeof allocator.details === 'function' ? allocator.details(doTrim) : allocator(doTrim);
      }
      const roots = new Set();
      let entries = 0;
      for (const cache of caches) {
        for (const [root, entry] of cache.entries) {
          if (entry.retained) { roots.add(root); entries += 1; }
        }
      }
      const mem = process.memoryUsage();
      const hs = v8.getHeapStatistics();
      fs.writeFileSync(dest + '.tmp', JSON.stringify({
        mem,
        v8Malloc: hs.malloced_memory,
        v8PeakMalloc: hs.peak_malloced_memory,
        resident: { navigationRoots: roots.size, navigationEntries: entries },
        alloc,
      }));
      fs.renameSync(dest + '.tmp', dest);
    });
  `);
}

async function openDirectEngine({ envManifest, stateRoot, roots, preloadPath, extraEnv = {} }) {
  const { Client, StdioClientTransport } = loadSdk(path.resolve(envManifest.repoRoot, 'packages/mcp/package.json'));
  const { env } = buildIsolatedEnvironment({
    stateRoot,
    roots,
    managedEnv: {},
    runtimeEnv: envManifest.managedEnv,
    baseProcessEnv: {
      PATH: process.env.PATH,
      HOME: envManifest.homeDir,
      LANG: 'C.UTF-8',
      G01_ALLOCATOR_PROBE: envManifest.allocatorProbePath,
      ...extraEnv,
    },
  });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--expose-gc', '--require', preloadPath, envManifest.runtimeEntry],
    env,
    stderr: 'pipe',
  });
  const client = new Client({ name: 'stage32-direct', version: '1.0.0' });
  let stderrTail = '';
  transport.stderr?.on('data', (chunk) => { stderrTail = (stderrTail + chunk).slice(-4000); });
  await client.connect(transport);
  const pid = transport.pid;
  const ledger = new LinuxProcessLedger();
  ledger.addRoot(pid, 'engine');

  async function call(tool, args, { timeoutMs = 300_000 } = {}) {
    const t0 = performance.now();
    const res = await client.callTool({ name: tool, arguments: args }, { timeout: timeoutMs });
    const text = res.content?.find((c) => c.type === 'text')?.text ?? '';
    let json = null;
    try { json = JSON.parse(text); } catch { /* ignore */ }
    return { text, json, isError: res.isError === true, elapsedMs: round2(performance.now() - t0) };
  }

  async function snapshot(label, { includeSmaps = false } = {}) {
    const dest = path.join(stateRoot, 'sample');
    fs.writeFileSync(dest + '.phase', label);
    process.kill(pid, 'SIGUSR2');
    for (let i = 0; !fs.existsSync(dest) && i < 2000; i += 1) await sleep(10);
    if (!fs.existsSync(dest)) throw new Error('Timed out waiting for SIGUSR2 sample: ' + label);
    const raw = JSON.parse(fs.readFileSync(dest, 'utf8'));
    fs.unlinkSync(dest);

    const rollup = readSmapsRollup(pid);
    const tree = ledger.capture(label);
    const byRole = {};
    for (const p of tree.processes) {
      byRole[p.role] = round2((byRole[p.role] ?? 0) + p.pssKiB / 1024);
    }
    let allocSummary = null;
    let mallocInfo = null;
    if (raw.alloc) {
      const { mallocInfoXml, ...rest } = raw.alloc;
      allocSummary = Object.fromEntries(
        Object.entries(rest).map(([k, v]) => [k, typeof v === 'number' && !['ordblks', 'hblks'].includes(k) ? round2(v / 1048576) : v]),
      );
      if (mallocInfoXml) mallocInfo = parseMallocInfoSummary(mallocInfoXml);
    }
    const heapUsedMiB = round2(raw.mem.heapUsed / 1048576);
    const externalMiB = round2(raw.mem.external / 1048576);
    const smaps = includeSmaps ? readSmapsGrouped(pid) : null;
    return {
      label,
      engine: {
        pssMiB: round2(rollup.pssMiB),
        rssMiB: round2(rollup.rssMiB),
        pssAnonMiB: round2(rollup.pssAnonMiB),
        pssFileMiB: round2(rollup.pssFileMiB),
        privateDirtyMiB: round2(rollup.privateDirtyMiB),
        heapUsedMiB,
        heapTotalMiB: round2(raw.mem.heapTotal / 1048576),
        externalMiB,
        arrayBuffersMiB: round2(raw.mem.arrayBuffers / 1048576),
        v8MallocMiB: round2(raw.v8Malloc / 1048576),
        residualAnonMiB: round2(rollup.pssAnonMiB - heapUsedMiB - externalMiB),
        ...raw.resident,
      },
      processTree: {
        totalPssMiB: round2(tree.pssMiB),
        totalRssMiB: round2(tree.rssMiB),
        byRole,
      },
      allocator: allocSummary,
      mallocInfo,
      ...(smaps ? { smapsGrouped: smaps.grouped, smapsTop: smaps.topMappings.slice(0, 12) } : {}),
    };
  }

  return {
    pid,
    ledger,
    call,
    snapshot,
    stderr: () => stderrTail,
    close: () => client.close(),
  };
}

function summarizeSnapshots(trials) {
  const labels = trials[0].snapshots.map((s) => s.label);
  const out = {};
  for (const label of labels) {
    const rows = trials.map((t) => t.snapshots.find((s) => s.label === label)).filter(Boolean);
    out[label] = {
      enginePssMiB: summarizeNumericValues(rows.map((r) => r.engine.pssMiB)),
      engineAnonMiB: summarizeNumericValues(rows.map((r) => r.engine.pssAnonMiB)),
      engineFileMiB: summarizeNumericValues(rows.map((r) => r.engine.pssFileMiB)),
      heapUsedMiB: summarizeNumericValues(rows.map((r) => r.engine.heapUsedMiB)),
      externalMiB: summarizeNumericValues(rows.map((r) => r.engine.externalMiB)),
      residualAnonMiB: summarizeNumericValues(rows.map((r) => r.engine.residualAnonMiB)),
      allocInUseMiB: rows[0].allocator ? summarizeNumericValues(rows.map((r) => r.allocator.allocator)) : null,
      glibcFreeMiB: rows[0].allocator ? summarizeNumericValues(rows.map((r) => r.allocator.glibcFree)) : null,
      arenaFreeMiB: rows[0].mallocInfo ? summarizeNumericValues(rows.map((r) => r.mallocInfo.totalFreeInArenasMiB)) : null,
      nonEmptyArenas: rows[0].mallocInfo ? summarizeNumericValues(rows.map((r) => r.mallocInfo.nonEmptyArenas)) : null,
      treeTotalPssMiB: summarizeNumericValues(rows.map((r) => r.processTree.totalPssMiB)),
      sampleByRole: rows[0].processTree.byRole,
      navigationRoots: rows[0].engine.navigationRoots,
      navigationEntries: rows[0].engine.navigationEntries,
      ...(rows[0].smapsGrouped ? { sampleSmapsGrouped: rows[0].smapsGrouped } : {}),
    };
  }
  return out;
}

async function runPartG({ envManifest, seedsManifest, workload, preloadPath, trials }) {
  const results = {};
  const repoOrder = ['trufflehog', 'tessera', 'claive'];

  for (const variant of [
    { id: '1root-default-glibc', count: 1, extraEnv: {} },
    { id: '1root-mmap128k', count: 1, extraEnv: { MALLOC_MMAP_THRESHOLD_: '131072' } },
    { id: '3root-default-glibc', count: 3, extraEnv: {} },
    { id: '3root-mmap128k', count: 3, extraEnv: { MALLOC_MMAP_THRESHOLD_: '131072' } },
  ]) {
    const selectedNames = repoOrder.slice(0, variant.count);
    const selectedRoots = selectedNames.map((n) => seedsManifest.repos[n].path);
    const trialRuns = [];
    for (let t = 0; t < trials; t += 1) {
      const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), `s32-expG-${variant.id}-`));
      try {
        for (const name of selectedNames) copySeedToState(seedsManifest.repos[name].seedDir, stateRoot);
        const engine = await openDirectEngine({ envManifest, stateRoot, roots: selectedRoots, preloadPath, extraEnv: variant.extraEnv });
        const sampler = startBufferedSampling(engine.ledger, () => 'active', { intervalMs: 200 });
        const snapshots = [];
        try {
          snapshots.push(await engine.snapshot('connected', { includeSmaps: t === 0 }));
          for (const root of selectedRoots) {
            const idx = await ensureIndexed(engine, root);
            if (!idx.reused) throw new Error('Exp G expected reused index for ' + root);
          }
          snapshots.push(await engine.snapshot('ready'));
          for (const name of selectedNames) {
            const res = await engine.call('file_outline', { path: seedsManifest.repos[name].path, file: REPO_FILES[name] });
            if (res.isError || res.json?.status !== 'ok') throw new Error('file_outline failed: ' + res.text.slice(0, 300));
          }
          snapshots.push(await engine.snapshot('after-outline'));
          for (let round = 1; round <= 3; round += 1) {
            for (const name of selectedNames) {
              const repo = workload.repos.find((r) => r.name === name);
              const q = repo.queries[(round - 1) % repo.queries.length].query;
              const res = await engine.call('search_codebase', { path: seedsManifest.repos[name].path, query: q, limit: 10 });
              if (res.isError || res.json?.status !== 'ok') throw new Error('search_codebase failed: ' + res.text.slice(0, 300));
            }
            snapshots.push(await engine.snapshot('search-' + round, { includeSmaps: t === 0 && round === 3 }));
          }
          const sampled = sampler.stop();
          const peakTreePssMiB = round2(Math.max(...sampled.samples.map((s) => s.pssMiB)));
          const peakEnginePssMiB = round2(Math.max(...sampled.samples.map((s) => {
            const e = s.processes.find((p) => p.role === 'engine');
            return e ? e.pssKiB / 1024 : 0;
          })));
          snapshots.push(await engine.snapshot('releasedNavigation', { includeSmaps: t === 0 }));
          snapshots.push(await engine.snapshot('trimmed', { includeSmaps: t === 0 }));
          trialRuns.push({ peakTreePssMiB, peakEnginePssMiB, snapshots });
        } finally {
          sampler.stop();
          await engine.close().catch(() => undefined);
        }
      } finally {
        fs.rmSync(stateRoot, { recursive: true, force: true });
      }
    }
    results[variant.id] = {
      peakTreePssMiB: summarizeNumericValues(trialRuns.map((r) => r.peakTreePssMiB)),
      peakEnginePssMiB: summarizeNumericValues(trialRuns.map((r) => r.peakEnginePssMiB)),
      phases: summarizeSnapshots(trialRuns),
    };
    process.stderr.write(`[Exp G:${variant.id}] done\n`);
  }
  return results;
}

async function runPartC2({ envManifest, seedsManifest, workload, preloadPath, trials }) {
  const results = {};
  const allNames = ['trufflehog', 'tessera', 'claive'];
  const allRoots = allNames.map((n) => seedsManifest.repos[n].path);
  const thRoot = seedsManifest.repos.trufflehog.path;
  const thQuery = workload.repos.find((r) => r.name === 'trufflehog').queries[0].query;

  const modes = [
    { id: '3root-1queried-nav-then-search', order: 'nav-first' },
    { id: '3root-1queried-search-then-nav', order: 'search-first' },
  ];

  for (const mode of modes) {
    const trialRuns = [];
    for (let t = 0; t < trials; t += 1) {
      const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), `s32-expC2-${mode.id}-`));
      try {
        for (const name of allNames) copySeedToState(seedsManifest.repos[name].seedDir, stateRoot);
        const engine = await openDirectEngine({
          envManifest, stateRoot, roots: allRoots, preloadPath,
          extraEnv: { MALLOC_MMAP_THRESHOLD_: '131072' },
        });
        const snapshots = [];
        try {
          snapshots.push(await engine.snapshot('connected'));
          if (mode.order === 'nav-first') {
            const ol = await engine.call('file_outline', { path: thRoot, file: REPO_FILES.trufflehog });
            if (ol.isError) throw new Error('outline failed: ' + ol.text.slice(0, 300));
            snapshots.push(await engine.snapshot('after-outline-1root'));
            const firstSym = ol.json?.symbols?.[0]?.symbolId ?? ol.json?.symbols?.[0]?.name ?? null;
            if (firstSym) {
              await engine.call('call_graph', { path: thRoot, symbol: firstSym, direction: 'both', depth: 1 }).catch(() => undefined);
            }
            snapshots.push(await engine.snapshot('after-call-graph-1root'));
            const sr = await engine.call('search_codebase', { path: thRoot, query: thQuery, limit: 10 });
            if (sr.isError) throw new Error('search failed: ' + sr.text.slice(0, 300));
            snapshots.push(await engine.snapshot('after-search-1root'));
          } else {
            const sr = await engine.call('search_codebase', { path: thRoot, query: thQuery, limit: 10 });
            if (sr.isError) throw new Error('search failed: ' + sr.text.slice(0, 300));
            snapshots.push(await engine.snapshot('after-search-1root'));
            const ol = await engine.call('file_outline', { path: thRoot, file: REPO_FILES.trufflehog });
            if (ol.isError) throw new Error('outline failed: ' + ol.text.slice(0, 300));
            snapshots.push(await engine.snapshot('after-outline-1root'));
            const firstSym = ol.json?.symbols?.[0]?.symbolId ?? ol.json?.symbols?.[0]?.name ?? null;
            if (firstSym) {
              await engine.call('call_graph', { path: thRoot, symbol: firstSym, direction: 'both', depth: 1 }).catch(() => undefined);
            }
            snapshots.push(await engine.snapshot('after-call-graph-1root'));
          }
          // Now query the other 2 roots to compare 1-queried vs 3-queried
          for (const name of ['tessera', 'claive']) {
            const repo = workload.repos.find((r) => r.name === name);
            await engine.call('search_codebase', { path: seedsManifest.repos[name].path, query: repo.queries[0].query, limit: 10 });
          }
          snapshots.push(await engine.snapshot('after-all-3-roots-queried'));
          snapshots.push(await engine.snapshot('releasedNavigation'));
          snapshots.push(await engine.snapshot('trimmed'));
          trialRuns.push({ snapshots });
        } finally {
          await engine.close().catch(() => undefined);
        }
      } finally {
        fs.rmSync(stateRoot, { recursive: true, force: true });
      }
    }
    results[mode.id] = summarizeSnapshots(trialRuns);
    process.stderr.write(`[Exp C2:${mode.id}] done\n`);
  }
  return results;
}

async function runPartE({ envManifest, seedsManifest, workload, preloadPath, trials }) {
  const results = {};
  for (const spec of [
    { name: 'claive', runs: trials, editRel: 'bin/claivelib/memcap.py', appendText: '\n# stage32 diagnostic incremental sync comment\n' },
    { name: 'tessera', runs: 1, editRel: 'packages/ssot/src/hlc.ts', appendText: '\n// stage32 diagnostic incremental sync comment\n' },
  ]) {
    const repo = workload.repos.find((r) => r.name === spec.name);
    const trialRuns = [];
    for (let t = 0; t < spec.runs; t += 1) {
      const work = fs.mkdtempSync(path.join(os.tmpdir(), `s32-expE-${spec.name}-`));
      const repoCopy = path.join(work, spec.name);
      const stateRoot = path.join(work, 'state');
      fs.mkdirSync(stateRoot, { mode: 0o700 });
      try {
        fs.cpSync(seedsManifest.repos[spec.name].path, repoCopy, { recursive: true });
        const engine = await openDirectEngine({
          envManifest, stateRoot, roots: [repoCopy], preloadPath,
          extraEnv: { MALLOC_MMAP_THRESHOLD_: '131072' },
        });
        let phase = 'connected';
        const sampler = startBufferedSampling(engine.ledger, () => phase, { intervalMs: 200 });
        const snapshots = [];
        try {
          snapshots.push(await engine.snapshot('connected'));

          phase = 'initial-index';
          const idx0 = await ensureIndexed(engine, repoCopy, { timeoutMs: 600_000 });
          const sync0 = await settleSync(engine, repoCopy, { timeoutMs: 300_000 });
          phase = 'post-index';
          snapshots.push(await engine.snapshot('after-initial-index', { includeSmaps: t === 0 }));

          phase = 'first-search';
          const s1 = await engine.call('search_codebase', { path: repoCopy, query: repo.queries[0].query, limit: 10 });
          if (s1.isError || s1.json?.status !== 'ok') throw new Error('Exp E first search failed');
          snapshots.push(await engine.snapshot('after-first-search'));

          phase = 'noop-sync';
          await settleSync(engine, repoCopy, { timeoutMs: 120_000 });
          snapshots.push(await engine.snapshot('after-noop-sync'));

          // Mutate 1 source file in disposable copy
          const editTarget = path.join(repoCopy, spec.editRel);
          fs.appendFileSync(editTarget, spec.appendText);
          await sleep(300);

          phase = 'incremental-sync';
          const syncInc = await settleSync(engine, repoCopy, { timeoutMs: 300_000 });
          const s2 = await engine.call('search_codebase', { path: repoCopy, query: repo.queries[0].query, limit: 10 });
          if (s2.isError || s2.json?.status !== 'ok') throw new Error('Exp E post-edit search failed');
          phase = 'post-incremental';
          snapshots.push(await engine.snapshot('after-incremental-pub', { includeSmaps: t === 0 }));

          const sampled = sampler.stop();
          const phasePeak = (p) => {
            const rows = sampled.samples.filter((r) => r.phase === p);
            if (!rows.length) return null;
            let best = rows[0];
            for (const r of rows) if (r.pssMiB > best.pssMiB) best = r;
            const byRole = {};
            for (const proc of best.processes) byRole[proc.role] = round2((byRole[proc.role] ?? 0) + proc.pssKiB / 1024);
            return { totalPssMiB: round2(best.pssMiB), byRole };
          };

          snapshots.push(await engine.snapshot('releasedNavigation'));
          snapshots.push(await engine.snapshot('trimmed'));
          trialRuns.push({
            initialPubId: sync0.publicationId ?? idx0.publicationId,
            incrementalPubId: syncInc.publicationId,
            initialIndexPeak: phasePeak('initial-index'),
            incrementalSyncPeak: phasePeak('incremental-sync'),
            snapshots,
          });
        } finally {
          sampler.stop();
          await engine.close().catch(() => undefined);
        }
      } finally {
        fs.rmSync(work, { recursive: true, force: true });
      }
    }
    results[spec.name] = {
      runs: trialRuns.length,
      initialIndexPeakTotalPssMiB: summarizeNumericValues(trialRuns.map((r) => r.initialIndexPeak?.totalPssMiB).filter(Number.isFinite)),
      incrementalSyncPeakTotalPssMiB: summarizeNumericValues(trialRuns.map((r) => r.incrementalSyncPeak?.totalPssMiB).filter(Number.isFinite)),
      sampleInitialIndexPeakByRole: trialRuns[0].initialIndexPeak?.byRole ?? null,
      sampleIncrementalPeakByRole: trialRuns[0].incrementalSyncPeak?.byRole ?? null,
      phases: summarizeSnapshots(trialRuns),
    };
    process.stderr.write(`[Exp E:${spec.name}] done\n`);
  }
  return results;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const envManifest = JSON.parse(fs.readFileSync(args.envManifest, 'utf8'));
  const seedsManifest = JSON.parse(fs.readFileSync(args.seedsManifest, 'utf8'));
  const { workload } = createRegistration();
  const tmpPreloadDir = fs.mkdtempSync(path.join(os.tmpdir(), 's32-preload-'));
  const preloadPath = path.join(tmpPreloadDir, 'measure.cjs');
  writeEnginePreload(preloadPath, path.dirname(envManifest.coreEntry));

  const report = {
    createdAt: new Date().toISOString(),
    trials: args.trials,
    hostBefore: readHostSnapshot(),
    parts: {},
  };
  try {
    if (args.parts.includes('G')) report.parts.G = await runPartG({ envManifest, seedsManifest, workload, preloadPath, trials: args.trials });
    if (args.parts.includes('C2')) report.parts.C2 = await runPartC2({ envManifest, seedsManifest, workload, preloadPath, trials: args.trials });
    if (args.parts.includes('E')) report.parts.E = await runPartE({ envManifest, seedsManifest, workload, preloadPath, trials: args.trials });
  } finally {
    fs.rmSync(tmpPreloadDir, { recursive: true, force: true });
  }
  report.hostAfter = readHostSnapshot();
  fs.mkdirSync(path.dirname(args.outFile), { recursive: true });
  fs.writeFileSync(args.outFile, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  process.stdout.write(JSON.stringify({ ok: true, outFile: args.outFile, parts: Object.keys(report.parts) }) + '\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
