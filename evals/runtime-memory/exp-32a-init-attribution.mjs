#!/usr/bin/env node
// Stage 3.2A Experiment A — Already-indexed repository initialization attribution.
// Traces exact sub-step execution, V8 heap spaces (including new_space expansion),
// GC events, Node inspector HeapProfiler allocation sampling (including collected
// young-generation objects), OS smaps PSS / 256 KiB VMA partition, and glibc counters
// across:
//   1. 1-root manage_index status (1st, 2nd), settleSync, 1st search
//   2. 3-root manage_index status (root0, root1, root2), settleSync, 1st search
//   3. 1-root direct first search (no prior manage_index status)
//   4. 3-root direct first search on root 0 only (no prior manage_index status)
// Does NOT call global.gc() during active measurement phases so natural V8
// young-generation sizing is preserved; optional post-GC snapshot is taken only
// at the final step.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { buildIsolatedEnvironment, loadSdk } from './session.mjs';
import { createRegistration } from './workload.mjs';
import {
  parseMallocInfoSummary,
  readHostSnapshot,
  readProcStatusMetrics,
  readSmapsRollup,
  round2,
  summarizeRequiredNumericValues,
} from './attribution-metrics.mjs';

function parseArgs(argv) {
  const out = {
    envManifest: null,
    seedsManifest: null,
    outFile: null,
    trials: 1,
    scenarios: ['1root-ensure', '3root-ensure', '1root-direct', '3root-direct-root0'],
    samplingInterval: 16384,
  };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--env-manifest') { out.envManifest = path.resolve(argv[++i]); continue; }
    if (argv[i] === '--seeds-manifest') { out.seedsManifest = path.resolve(argv[++i]); continue; }
    if (argv[i] === '--out') { out.outFile = path.resolve(argv[++i]); continue; }
    if (argv[i] === '--trials') { out.trials = Number(argv[++i]); continue; }
    if (argv[i] === '--scenarios') { out.scenarios = argv[++i].split(',').filter(Boolean); continue; }
    if (argv[i] === '--sampling-interval') { out.samplingInterval = Number(argv[++i]); continue; }
    throw new Error('Unknown argument: ' + argv[i]);
  }
  if (!out.envManifest || !out.seedsManifest || !out.outFile) {
    throw new Error('--env-manifest, --seeds-manifest, and --out are required');
  }
  return out;
}

export function readAnonVmaPartition(pid) {
  const text = fs.readFileSync(`/proc/${pid}/smaps`, 'utf8');
  const headerRe = /^([0-9a-f]+)-([0-9a-f]+)\s+([rwxps-]+)\s+[0-9a-f]+\s+[0-9a-f]+:[0-9a-f]+\s+\d+\s*(.*)$/;
  const partition = {
    vma256kRw: { count: 0, residentCount: 0, pssKiB: 0 },
    heapBrk: { count: 0, residentCount: 0, pssKiB: 0 },
    anonOtherRw: { count: 0, residentCount: 0, pssKiB: 0 },
    anonExec: { count: 0, residentCount: 0, pssKiB: 0 },
    stack: { count: 0, residentCount: 0, pssKiB: 0 },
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
      bucket.pssKiB += cur.pssKiB;
    }
    cur = null;
  };
  for (const line of text.split('\n')) {
    const m = headerRe.exec(line);
    if (m) {
      flush();
      cur = { perms: m[3], name: m[4].trim(), sizeKiB: 0, pssKiB: 0 };
      continue;
    }
    if (!cur) continue;
    const kv = /^(Size|Pss):\s+(\d+)\s+kB/.exec(line);
    if (!kv) continue;
    if (kv[1] === 'Size') cur.sizeKiB = Number(kv[2]);
    else if (kv[1] === 'Pss') cur.pssKiB = Number(kv[2]);
  }
  flush();
  return {
    vma256kCount: partition.vma256kRw.residentCount,
    vma256kPssMiB: round2(partition.vma256kRw.pssKiB / 1024),
    heapBrkPssMiB: round2(partition.heapBrk.pssKiB / 1024),
    anonOtherRwPssMiB: round2(partition.anonOtherRw.pssKiB / 1024),
    anonExecPssMiB: round2(partition.anonExec.pssKiB / 1024),
    stackPssMiB: round2(partition.stack.pssKiB / 1024),
  };
}

function writeInitPreload(preloadPath, coreDistDir, mcpDistDir) {
  const code = `
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const v8 = require('node:v8');
const inspector = require('node:inspector');
const { performance, PerformanceObserver } = require('node:perf_hooks');

const CORE_DIST = ${JSON.stringify(coreDistDir)};
const MCP_DIST = ${JSON.stringify(mcpDistDir)};
const allocator = process.env.G01_ALLOCATOR_PROBE ? require(process.env.G01_ALLOCATOR_PROBE) : null;
const SAMPLING_INTERVAL = Number(process.env.S32A_SAMPLING_INTERVAL || '16384');

function r2(n) { return Math.round(n * 100) / 100; }
function mib(b) { return r2(b / 1048576); }

function readPssSelf() {
  try {
    const text = fs.readFileSync('/proc/self/smaps_rollup', 'utf8');
    let pss = 0, anon = 0, file = 0;
    for (const line of text.split('\\n')) {
      const m = /^(Pss|Pss_Anon|Pss_File):\\s+(\\d+)\\s+kB/.exec(line);
      if (!m) continue;
      if (m[1] === 'Pss') pss = Number(m[2]) / 1024;
      else if (m[1] === 'Pss_Anon') anon = Number(m[2]) / 1024;
      else if (m[1] === 'Pss_File') file = Number(m[2]) / 1024;
    }
    return { pssMiB: r2(pss), pssAnonMiB: r2(anon), pssFileMiB: r2(file) };
  } catch {
    return { pssMiB: 0, pssAnonMiB: 0, pssFileMiB: 0 };
  }
}

function readV8Quick() {
  const mem = process.memoryUsage();
  const spaces = v8.getHeapSpaceStatistics();
  let newUsed = 0, newSize = 0, newPhys = 0;
  let oldUsed = 0, oldSize = 0, oldPhys = 0;
  let loUsed = 0, loPhys = 0;
  let totalPhys = 0;
  for (const s of spaces) {
    totalPhys += s.physical_space_size;
    if (s.space_name === 'new_space' || s.space_name === 'new_large_object_space') {
      newUsed += s.space_used_size;
      newSize += s.space_size;
      newPhys += s.physical_space_size;
    } else if (s.space_name === 'old_space') {
      oldUsed += s.space_used_size;
      oldSize += s.space_size;
      oldPhys += s.physical_space_size;
    } else if (s.space_name === 'large_object_space') {
      loUsed += s.space_used_size;
      loPhys += s.physical_space_size;
    }
  }
  return {
    heapUsedMiB: mib(mem.heapUsed),
    heapTotalMiB: mib(mem.heapTotal),
    externalMiB: mib(mem.external),
    arrayBuffersMiB: mib(mem.arrayBuffers),
    rssMiB: mib(mem.rss),
    newSpaceUsedMiB: mib(newUsed),
    newSpaceSizeMiB: mib(newSize),
    newSpacePhysMiB: mib(newPhys),
    oldSpaceUsedMiB: mib(oldUsed),
    oldSpacePhysMiB: mib(oldPhys),
    largeObjPhysMiB: mib(loPhys),
    v8PhysMiB: mib(totalPhys),
  };
}

const GC_KINDS = { 1: 'scavenge', 2: 'mark_sweep_compact', 4: 'incremental_marking', 8: 'weak_cb', 15: 'all' };
const gcEvents = [];
const gcObserver = new PerformanceObserver((list) => {
  for (const entry of list.getEntries()) {
    const kind = GC_KINDS[entry.detail?.kind] || String(entry.detail?.kind ?? 'unknown');
    const spaces = v8.getHeapSpaceStatistics();
    let newPhys = 0, newSize = 0, newUsed = 0, oldUsed = 0;
    for (const s of spaces) {
      if (s.space_name === 'new_space' || s.space_name === 'new_large_object_space') {
        newPhys += s.physical_space_size;
        newSize += s.space_size;
        newUsed += s.space_used_size;
      } else if (s.space_name === 'old_space') {
        oldUsed += s.space_used_size;
      }
    }
    gcEvents.push({
      tMs: r2(entry.startTime),
      durationMs: r2(entry.duration),
      kind,
      newSpaceUsedMiB: mib(newUsed),
      newSpaceSizeMiB: mib(newSize),
      newSpacePhysMiB: mib(newPhys),
      oldSpaceUsedMiB: mib(oldUsed),
    });
  }
});
gcObserver.observe({ entryTypes: ['gc'] });

const trace = [];
let seq = 0;
function wrapMethod(proto, methodName, label, argSummarizer) {
  if (!proto || typeof proto[methodName] !== 'function') return false;
  const orig = proto[methodName];
  proto[methodName] = function (...args) {
    const id = ++seq;
    const t0 = performance.now();
    const gcBefore = gcEvents.length;
    const v8Before = readV8Quick();
    const pssBefore = readPssSelf();
    const note = argSummarizer ? argSummarizer(args) : undefined;
    const finish = (err) => {
      const v8After = readV8Quick();
      const pssAfter = readPssSelf();
      trace.push({
        id,
        label,
        note,
        tStartMs: r2(t0),
        durationMs: r2(performance.now() - t0),
        gcCount: gcEvents.length - gcBefore,
        err: err ? String(err.message || err).slice(0, 120) : undefined,
        before: { ...v8Before, ...pssBefore },
        after: { ...v8After, ...pssAfter },
        delta: {
          pssMiB: r2(pssAfter.pssMiB - pssBefore.pssMiB),
          pssAnonMiB: r2(pssAfter.pssAnonMiB - pssBefore.pssAnonMiB),
          pssFileMiB: r2(pssAfter.pssFileMiB - pssBefore.pssFileMiB),
          heapUsedMiB: r2(v8After.heapUsedMiB - v8Before.heapUsedMiB),
          newSpacePhysMiB: r2(v8After.newSpacePhysMiB - v8Before.newSpacePhysMiB),
          oldSpacePhysMiB: r2(v8After.oldSpacePhysMiB - v8Before.oldSpacePhysMiB),
          externalMiB: r2(v8After.externalMiB - v8Before.externalMiB),
        },
      });
    };
    try {
      const res = orig.apply(this, args);
      if (res && typeof res.then === 'function') {
        return res.then(
          (val) => { finish(null); return val; },
          (err) => { finish(err); throw err; },
        );
      }
      finish(null);
      return res;
    } catch (err) {
      finish(err);
      throw err;
    }
  };
  return true;
}

// Wrap v8.deserialize directly
{
  const origDeserialize = v8.deserialize;
  v8.deserialize = function (buf) {
    const id = ++seq;
    const t0 = performance.now();
    const gcBefore = gcEvents.length;
    const v8Before = readV8Quick();
    const pssBefore = readPssSelf();
    const byteLen = buf && typeof buf.byteLength === 'number' ? buf.byteLength : 0;
    try {
      return origDeserialize.apply(this, arguments);
    } finally {
      const v8After = readV8Quick();
      const pssAfter = readPssSelf();
      trace.push({
        id,
        label: 'v8.deserialize',
        note: { inputMiB: mib(byteLen), inputBytes: byteLen },
        tStartMs: r2(t0),
        durationMs: r2(performance.now() - t0),
        gcCount: gcEvents.length - gcBefore,
        before: { ...v8Before, ...pssBefore },
        after: { ...v8After, ...pssAfter },
        delta: {
          pssMiB: r2(pssAfter.pssMiB - pssBefore.pssMiB),
          pssAnonMiB: r2(pssAfter.pssAnonMiB - pssBefore.pssAnonMiB),
          pssFileMiB: r2(pssAfter.pssFileMiB - pssBefore.pssFileMiB),
          heapUsedMiB: r2(v8After.heapUsedMiB - v8Before.heapUsedMiB),
          newSpacePhysMiB: r2(v8After.newSpacePhysMiB - v8Before.newSpacePhysMiB),
          oldSpacePhysMiB: r2(v8After.oldSpacePhysMiB - v8Before.oldSpacePhysMiB),
          externalMiB: r2(v8After.externalMiB - v8Before.externalMiB),
        },
      });
    }
  };
}

// Wrap core and mcp owners eagerly so prototypes are hooked before instances run
const wrapped = {};
function tryWrap(relPath, base, exportName, methods) {
  try {
    const mod = require(path.join(base, relPath));
    const cls = exportName ? mod[exportName] : mod;
    const target = cls && cls.prototype ? cls.prototype : cls;
    for (const [m, label, sum] of methods) {
      wrapped[label] = wrapMethod(target, m, label, sum);
    }
  } catch (e) {
    wrapped[relPath + ':ERR'] = String(e.message || e);
  }
}

tryWrap('core/context.js', CORE_DIST, 'Context', [
  ['getCurrentPublicationForValidation', 'Context.getCurrentPublicationForValidation', (a) => path.basename(String(a[0] || ''))],
  ['getPublicationNavigationStatus', 'Context.getPublicationNavigationStatus', (a) => path.basename(String(a[0]?.publication?.canonicalRoot || ''))],
  ['hasIndexedCollection', 'Context.hasIndexedCollection', (a) => path.basename(String(a[0] || ''))],
  ['inspectSourceFreshnessCheckpoint', 'Context.inspectSourceFreshnessCheckpoint', (a) => path.basename(String(a[0] || ''))],
  ['compareSourceObservationToFreshnessCheckpoint', 'Context.compareSourceObservationToFreshnessCheckpoint', (a) => path.basename(String(a[0] || ''))],
  ['compareAllSourceToFreshnessCheckpoint', 'Context.compareAllSourceToFreshnessCheckpoint', (a) => path.basename(String(a[0] || ''))],
]);

tryWrap('navigation/store.js', CORE_DIST, 'JsonNavigationStore', [
  ['getManifest', 'JsonNavigationStore.getManifest', (a) => path.basename(String(a[0]?.normalizedRootPath || ''))],
  ['verifyRelationships', 'JsonNavigationStore.verifyRelationships', (a) => path.basename(String(a[0]?.normalizedRootPath || ''))],
  ['getRelationshipAdjacency', 'JsonNavigationStore.getRelationshipAdjacency', (a) => path.basename(String(a[0]?.normalizedRootPath || ''))],
  ['loadSnapshotForPublication', 'JsonNavigationStore.loadSnapshotForPublication', (a) => path.basename(String(a[0]?.normalizedRootPath || ''))],
  ['prefetchSnapshot', 'JsonNavigationStore.prefetchSnapshot', (a) => path.basename(String(a[0]?.normalizedRootPath || ''))],
]);

tryWrap('generation/publication-store.js', CORE_DIST, 'PublicationStore', [
  ['getSourceCheckpoint', 'PublicationStore.getSourceCheckpoint', (a) => path.basename(String(a[0] || ''))],
  ['getPackageOwnership', 'PublicationStore.getPackageOwnership', (a) => path.basename(String(a[0] || ''))],
]);

tryWrap('sync/synchronizer-registry.js', CORE_DIST, 'SynchronizerRegistry', [
  ['getPublicationSourceComparison', 'SynchronizerRegistry.getPublicationSourceComparison', (a) => path.basename(String(a[0] || ''))],
]);

tryWrap('sync/synchronizer.js', CORE_DIST, 'FileSynchronizer', [
  ['compareSourceObservationToOwnedCheckpoint', 'FileSynchronizer.compareSourceObservationToOwnedCheckpoint', null],
  ['compareAllSourceToOwnedCheckpoint', 'FileSynchronizer.compareAllSourceToOwnedCheckpoint', null],
]);

tryWrap('vectordb/lancedb-vectordb.js', CORE_DIST, 'LanceDBVectorDatabase', [
  ['hasCollection', 'LanceDB.hasCollection', (a) => String(a[0] || '').slice(0, 48)],
  ['retrieveDense', 'LanceDB.retrieveDense', (a) => ({ col: String(a[0] || '').slice(0, 32), limit: a[1]?.limit })],
  ['retrieveLexical', 'LanceDB.retrieveLexical', (a) => ({ col: String(a[0] || '').slice(0, 32), limit: a[1]?.limit })],
]);

tryWrap('core/tracked-root-readiness.js', MCP_DIST, 'TrackedRootReadiness', [
  ['evaluateRootReadiness', 'TrackedRootReadiness.evaluateRootReadiness', (a) => path.basename(String(a[0]?.path || ''))],
]);

tryWrap('core/manage-maintenance-handlers.js', MCP_DIST, 'ManageMaintenanceHandlers', [
  ['handleGetIndexingStatus', 'ManageMaintenanceHandlers.handleGetIndexingStatus', (a) => path.basename(String(a[0]?.path || ''))],
]);

tryWrap('core/sync.js', MCP_DIST, 'SyncManager', [
  ['assessReadFreshness', 'SyncManager.assessReadFreshness', (a) => path.basename(String(a[0] || ''))],
  ['startWatcherForRoot', 'SyncManager.startWatcherForRoot', (a) => path.basename(String(a[0] || ''))],
]);

// Inspector HeapProfiler allocation sampling controller
const session = new inspector.Session();
session.connect();
let samplingActive = false;

function postSync(method, params = {}) {
  let errOut = null;
  let resOut = null;
  session.post(method, params, (err, res) => { errOut = err; resOut = res; });
  if (errOut) throw errOut;
  return resOut;
}

postSync('HeapProfiler.enable');

function summarizeAllocationProfile(profile) {
  if (!profile || !profile.head) return null;
  const selfByNode = new Map();
  let totalSampledBytes = 0;
  for (const s of profile.samples || []) {
    const prev = selfByNode.get(s.nodeId) || { bytes: 0, count: 0 };
    prev.bytes += s.size;
    prev.count += 1;
    selfByNode.set(s.nodeId, prev);
    totalSampledBytes += s.size;
  }
  const bySiteSelf = new Map();
  const bySiteCum = new Map();
  function walk(node, stackFrames) {
    const cf = node.callFrame || {};
    const url = (cf.url || '(native)').replace(/^.*node_modules\\//, 'nm/').replace(/^.*packages\\//, 'pkg/');
    const key = (cf.functionName || '(anon)') + ' @ ' + url + ':' + ((cf.lineNumber ?? -1) + 1);
    const own = selfByNode.get(node.id) || { bytes: 0, count: 0 };
    let cumBytes = own.bytes;
    let cumCount = own.count;
    for (const child of node.children || []) {
      const c = walk(child, [...stackFrames, key]);
      cumBytes += c.bytes;
      cumCount += c.count;
    }
    if (own.bytes > 0) {
      const prev = bySiteSelf.get(key) || { bytes: 0, count: 0, exampleStack: stackFrames.slice(-5).concat(key) };
      prev.bytes += own.bytes;
      prev.count += own.count;
      bySiteSelf.set(key, prev);
    }
    if (cumBytes > 0) {
      const prev = bySiteCum.get(key) || { bytes: 0, count: 0 };
      prev.bytes += cumBytes;
      prev.count += cumCount;
      bySiteCum.set(key, prev);
    }
    return { bytes: cumBytes, count: cumCount };
  }
  walk(profile.head, []);
  const topSelf = [...bySiteSelf.entries()]
    .sort((a, b) => b[1].bytes - a[1].bytes)
    .slice(0, 20)
    .map(([site, v]) => ({ site, sampledMiB: mib(v.bytes), samples: v.count, stack: v.exampleStack }));
  const topCumulative = [...bySiteCum.entries()]
    .filter(([k]) => !k.startsWith('(root)') && !k.startsWith('(program)') && !k.startsWith('(idle)'))
    .sort((a, b) => b[1].bytes - a[1].bytes)
    .slice(0, 25)
    .map(([site, v]) => ({ site, sampledMiB: mib(v.bytes), samples: v.count }));
  return {
    totalSampledMiB: mib(totalSampledBytes),
    sampleCount: (profile.samples || []).length,
    topSelf,
    topCumulative,
  };
}

process.on('SIGUSR2', () => {
  const dest = process.env.SATORI_STATE_ROOT + '/sample';
  const cmd = fs.readFileSync(dest + '.phase', 'utf8').trim();
  let allocProfile = null;
  if (cmd === 'START_PROFILE') {
    if (!samplingActive) {
      postSync('HeapProfiler.startSampling', {
        samplingInterval: SAMPLING_INTERVAL,
        includeObjectsCollectedByMajorGC: true,
        includeObjectsCollectedByMinorGC: true,
      });
      samplingActive = true;
    }
    fs.writeFileSync(dest + '.tmp', JSON.stringify({ ok: true, wrapped }));
    fs.renameSync(dest + '.tmp', dest);
    return;
  }
  if (cmd === 'STOP_PROFILE') {
    if (samplingActive) {
      const stopped = postSync('HeapProfiler.stopSampling');
      samplingActive = false;
      allocProfile = summarizeAllocationProfile(stopped?.profile);
    }
    fs.writeFileSync(dest + '.tmp', JSON.stringify({ ok: true, allocProfile, trace, gcEvents, wrapped }));
    fs.renameSync(dest + '.tmp', dest);
    return;
  }
  const doGc = cmd.endsWith(':gc') || cmd === 'post-gc';
  const doTrim = cmd.endsWith(':trim');
  if (doGc && typeof global.gc === 'function') {
    global.gc();
    global.gc();
  }
  const alloc = allocator ? allocator.details(doTrim) : null;
  const mem = process.memoryUsage();
  const hs = v8.getHeapStatistics();
  const spaces = v8.getHeapSpaceStatistics().map((s) => ({
    name: s.space_name,
    usedMiB: mib(s.space_used_size),
    sizeMiB: mib(s.space_size),
    physicalMiB: mib(s.physical_space_size),
  }));
  fs.writeFileSync(dest + '.tmp', JSON.stringify({
    cmd,
    mem,
    hs,
    spaces,
    alloc,
    gcCount: gcEvents.length,
    traceLen: trace.length,
  }));
  fs.renameSync(dest + '.tmp', dest);
});
`;
  fs.writeFileSync(preloadPath, code);
}

function copySeeds(names, seedsManifest, stateRoot) {
  fs.mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
  for (const n of names) {
    const seedDir = seedsManifest.repos[n].seedDir;
    for (const comp of ['publications', 'vector', 'typescript-resolution']) {
      const src = path.join(seedDir, comp);
      if (fs.existsSync(src)) {
        fs.cpSync(src, path.join(stateRoot, comp), {
          recursive: true,
          force: true,
          mode: fs.constants.COPYFILE_FICLONE,
        });
      }
    }
  }
}

async function runScenarioTrial({ envManifest, seedsManifest, workload, preloadPath, scenario, samplingInterval }) {
  const names = scenario.startsWith('1root')
    ? ['trufflehog']
    : ['trufflehog', 'tessera', 'claive'];
  const roots = names.map((n) => seedsManifest.repos[n].path);
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), `s32a-expA-${scenario}-`));
  copySeeds(names, seedsManifest, stateRoot);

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
      MALLOC_MMAP_THRESHOLD_: '131072',
      S32A_SAMPLING_INTERVAL: String(samplingInterval),
    },
  });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--expose-gc', '--require', preloadPath, envManifest.runtimeEntry],
    env,
    stderr: 'pipe',
  });
  const client = new Client({ name: 'stage32a-expA', version: '1.0.0' });
  let stderrTail = '';
  transport.stderr?.on('data', (c) => { stderrTail = (stderrTail + c).slice(-4000); });
  await client.connect(transport);
  const pid = transport.pid;

  const sig = async (cmd) => {
    const dest = path.join(stateRoot, 'sample');
    fs.writeFileSync(dest + '.phase', cmd);
    process.kill(pid, 'SIGUSR2');
    for (let i = 0; !fs.existsSync(dest) && i < 3000; i += 1) await sleep(10);
    if (!fs.existsSync(dest)) throw new Error('Timed out on SIGUSR2: ' + cmd + '\n' + stderrTail);
    const raw = JSON.parse(fs.readFileSync(dest, 'utf8'));
    fs.unlinkSync(dest);
    return raw;
  };

  const snap = async (label, cmd = label) => {
    const raw = await sig(cmd);
    const rollup = readSmapsRollup(pid);
    const status = readProcStatusMetrics(pid);
    const vma = readAnonVmaPartition(pid);
    let alloc = null;
    let mallocInfo = null;
    if (raw.alloc) {
      const { mallocInfoXml, ...rest } = raw.alloc;
      alloc = Object.fromEntries(
        Object.entries(rest).map(([k, v]) => [k, typeof v === 'number' && !['ordblks', 'hblks'].includes(k) ? round2(v / 1048576) : v]),
      );
      if (mallocInfoXml) mallocInfo = parseMallocInfoSummary(mallocInfoXml);
    }
    const newSp = raw.spaces.filter((s) => s.name.includes('new_space') || s.name === 'new_large_object_space');
    const oldSp = raw.spaces.find((s) => s.name === 'old_space');
    const loSp = raw.spaces.find((s) => s.name === 'large_object_space');
    return {
      label,
      pssMiB: round2(rollup.pssMiB),
      pssAnonMiB: round2(rollup.pssAnonMiB),
      pssFileMiB: round2(rollup.pssFileMiB),
      vmHwmMiB: status.vmHwmMiB,
      ...vma,
      heapUsedMiB: round2(raw.mem.heapUsed / 1048576),
      heapTotalMiB: round2(raw.mem.heapTotal / 1048576),
      v8PhysMiB: round2(raw.spaces.reduce((a, s) => a + s.physicalMiB, 0)),
      newSpaceUsedMiB: round2(newSp.reduce((a, s) => a + s.usedMiB, 0)),
      newSpaceSizeMiB: round2(newSp.reduce((a, s) => a + s.sizeMiB, 0)),
      newSpacePhysMiB: round2(newSp.reduce((a, s) => a + s.physicalMiB, 0)),
      oldSpaceUsedMiB: oldSp?.usedMiB ?? 0,
      oldSpacePhysMiB: oldSp?.physicalMiB ?? 0,
      largeObjPhysMiB: loSp?.physicalMiB ?? 0,
      externalMiB: round2(raw.mem.external / 1048576),
      arrayBuffersMiB: round2(raw.mem.arrayBuffers / 1048576),
      v8MallocMiB: round2(raw.hs.malloced_memory / 1048576),
      allocInUseMiB: alloc?.allocator ?? null,
      glibcFreeMiB: alloc?.glibcFree ?? null,
      arenaSystemMiB: mallocInfo?.totalArenaSystemMiB ?? null,
      totalMmapMiB: mallocInfo?.totalMmapMiB ?? null,
      gcCount: raw.gcCount,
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

  const stages = [];
  const callTimings = [];
  let profileData = null;

  try {
    stages.push(await snap('connected'));
    await sig('START_PROFILE');

    if (scenario === '1root-ensure') {
      const r0 = roots[0];
      const st1 = await call('manage_index', { action: 'status', path: r0 });
      callTimings.push({ op: 'status-1', elapsedMs: st1.elapsedMs, respBytes: st1.respBytes, status: st1.json?.status });
      stages.push(await snap('after-status-1'));

      const st2 = await call('manage_index', { action: 'status', path: r0 });
      callTimings.push({ op: 'status-2', elapsedMs: st2.elapsedMs, respBytes: st2.respBytes, status: st2.json?.status });
      stages.push(await snap('after-status-2'));

      const sy = await call('manage_index', { action: 'sync', path: r0 });
      callTimings.push({ op: 'sync-1', elapsedMs: sy.elapsedMs, respBytes: sy.respBytes, status: sy.json?.status });
      stages.push(await snap('after-sync'));

      await sleep(1000);
      stages.push(await snap('after-settle-1s'));
      profileData = await sig('STOP_PROFILE');

      const q0 = workload.repos.find((r) => r.name === 'trufflehog').queries[0].query;
      const sr = await call('search_codebase', { path: r0, query: q0, limit: 10 });
      callTimings.push({ op: 'first-search', elapsedMs: sr.elapsedMs, respBytes: sr.respBytes, status: sr.json?.status });
      stages.push(await snap('after-first-search'));
      stages.push(await snap('post-gc', 'post-gc'));
    } else if (scenario === '3root-ensure') {
      for (let i = 0; i < roots.length; i += 1) {
        const st = await call('manage_index', { action: 'status', path: roots[i] });
        callTimings.push({ op: `status-root${i}`, elapsedMs: st.elapsedMs, respBytes: st.respBytes, status: st.json?.status });
        stages.push(await snap(`after-status-root${i}`));
      }
      for (let i = 0; i < roots.length; i += 1) {
        const sy = await call('manage_index', { action: 'sync', path: roots[i] });
        callTimings.push({ op: `sync-root${i}`, elapsedMs: sy.elapsedMs, respBytes: sy.respBytes, status: sy.json?.status });
      }
      stages.push(await snap('after-sync-all3'));
      await sleep(1000);
      stages.push(await snap('after-settle-1s'));
      profileData = await sig('STOP_PROFILE');

      const q0 = workload.repos.find((r) => r.name === 'trufflehog').queries[0].query;
      const sr = await call('search_codebase', { path: roots[0], query: q0, limit: 10 });
      callTimings.push({ op: 'first-search-root0', elapsedMs: sr.elapsedMs, respBytes: sr.respBytes, status: sr.json?.status });
      stages.push(await snap('after-first-search-root0'));
      stages.push(await snap('post-gc', 'post-gc'));
    } else if (scenario === '1root-direct' || scenario === '3root-direct-root0') {
      const q0 = workload.repos.find((r) => r.name === 'trufflehog').queries[0].query;
      const sr1 = await call('search_codebase', { path: roots[0], query: q0, limit: 10 });
      callTimings.push({ op: 'direct-search-1', elapsedMs: sr1.elapsedMs, respBytes: sr1.respBytes, status: sr1.json?.status });
      stages.push(await snap('after-direct-search-1'));
      await sleep(1000);
      stages.push(await snap('after-settle-1s'));
      profileData = await sig('STOP_PROFILE');

      const q1 = workload.repos.find((r) => r.name === 'trufflehog').queries[1].query;
      const sr2 = await call('search_codebase', { path: roots[0], query: q1, limit: 10 });
      callTimings.push({ op: 'direct-search-2', elapsedMs: sr2.elapsedMs, respBytes: sr2.respBytes, status: sr2.json?.status });
      stages.push(await snap('after-direct-search-2'));
      stages.push(await snap('post-gc', 'post-gc'));
    }

    return {
      scenario,
      stages,
      callTimings,
      wrapped: profileData?.wrapped ?? null,
      allocProfile: profileData?.allocProfile ?? null,
      trace: profileData?.trace ?? [],
      gcEvents: profileData?.gcEvents ?? [],
    };
  } finally {
    await client.close().catch(() => undefined);
    fs.rmSync(stateRoot, { recursive: true, force: true });
  }
}

function summarizeScenario(runs, trials) {
  const labels = runs[0].stages.map((s) => s.label);
  const fields = [
    'pssMiB', 'pssAnonMiB', 'pssFileMiB', 'vmHwmMiB',
    'vma256kCount', 'vma256kPssMiB', 'heapBrkPssMiB', 'anonOtherRwPssMiB',
    'heapUsedMiB', 'heapTotalMiB', 'v8PhysMiB',
    'newSpaceUsedMiB', 'newSpaceSizeMiB', 'newSpacePhysMiB',
    'oldSpaceUsedMiB', 'oldSpacePhysMiB', 'largeObjPhysMiB',
    'externalMiB', 'arrayBuffersMiB', 'allocInUseMiB', 'glibcFreeMiB', 'arenaSystemMiB', 'totalMmapMiB',
  ];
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
  return {
    trials,
    stages,
    trial0CallTimings: runs[0].callTimings,
    trial0AllocProfile: runs[0].allocProfile,
    trial0Trace: runs[0].trace,
    trial0GcEvents: runs[0].gcEvents,
    wrapped: runs[0].wrapped,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const envManifest = JSON.parse(fs.readFileSync(args.envManifest, 'utf8'));
  const seedsManifest = JSON.parse(fs.readFileSync(args.seedsManifest, 'utf8'));
  const { workload } = createRegistration();

  const tmpPreloadDir = fs.mkdtempSync(path.join(os.tmpdir(), 's32a-expA-preload-'));
  const preloadPath = path.join(tmpPreloadDir, 'init-preload.cjs');
  writeInitPreload(
    preloadPath,
    path.dirname(envManifest.coreEntry),
    path.dirname(envManifest.runtimeEntry),
  );

  const report = {
    createdAt: new Date().toISOString(),
    trials: args.trials,
    samplingInterval: args.samplingInterval,
    hostBefore: readHostSnapshot(),
    scenarios: {},
  };

  try {
    for (const scenario of args.scenarios) {
      const runs = [];
      for (let t = 0; t < args.trials; t += 1) {
        runs.push(await runScenarioTrial({
          envManifest,
          seedsManifest,
          workload,
          preloadPath,
          scenario,
          samplingInterval: args.samplingInterval,
        }));
      }
      report.scenarios[scenario] = summarizeScenario(runs, args.trials);
      process.stderr.write(`[ExpA:${scenario}] done (${args.trials} trials)\n`);
    }
  } finally {
    fs.rmSync(tmpPreloadDir, { recursive: true, force: true });
  }

  report.hostAfter = readHostSnapshot();
  fs.mkdirSync(path.dirname(args.outFile), { recursive: true });
  fs.writeFileSync(args.outFile, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  process.stdout.write(JSON.stringify({ ok: true, outFile: args.outFile }) + '\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
