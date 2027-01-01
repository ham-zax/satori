import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import v8 from 'node:v8';

const MIB = 1024 * 1024;
const KIB_PER_MIB = 1024;

export function round2(value) {
  return Number.isFinite(value) ? Math.round(value * 100) / 100 : value;
}

export function parseSmapsRollup(text) {
  const fields = {
    Rss: 'rssMiB',
    Pss: 'pssMiB',
    Pss_Anon: 'pssAnonMiB',
    Pss_File: 'pssFileMiB',
    Pss_Shmem: 'pssShmemMiB',
    Private_Clean: 'privateCleanMiB',
    Private_Dirty: 'privateDirtyMiB',
    Shared_Clean: 'sharedCleanMiB',
    Shared_Dirty: 'sharedDirtyMiB',
    Referenced: 'referencedMiB',
    Anonymous: 'anonymousMiB',
    Swap: 'swapMiB',
    SwapPss: 'swapPssMiB',
  };
  const out = {};
  for (const line of text.split('\n')) {
    const match = /^([A-Za-z_]+):\s+(\d+)\s+kB/.exec(line);
    if (!match) continue;
    const key = fields[match[1]];
    if (key) out[key] = Number(match[2]) / KIB_PER_MIB;
  }
  return out;
}

export function readSmapsRollup(pid, procRoot = '/proc') {
  return parseSmapsRollup(fs.readFileSync(path.join(procRoot, String(pid), 'smaps_rollup'), 'utf8'));
}

export function classifySmapsMapping(mappingName, perms = '') {
  const name = (mappingName || '').trim();
  if (!name || name === '[anon]' || name.startsWith('[anon:')) {
    return perms.includes('x') ? 'anon-exec' : 'anon-rw';
  }
  if (name === '[heap]') return 'heap';
  if (name === '[stack]' || name.startsWith('[stack:')) return 'stack';
  if (name.startsWith('[')) return 'kernel-special';
  if (/lancedb.*\.node$/i.test(name)) return 'lancedb-native';
  if (/oxc-parser.*\.node$/i.test(name) || /parser\.linux.*\.node$/i.test(name)) return 'oxc-native';
  if (/onnxruntime/i.test(name)) return 'onnxruntime-native';
  if (/tokenizers.*\.node$/i.test(name)) return 'tokenizers-native';
  if (/glibc-usage\.node$/i.test(name)) return 'probe-native';
  if (/\.node$/i.test(name)) return 'other-native-addon';
  if (/\.lance(\/|$)/i.test(name) || /\/vector\/lancedb\//i.test(name)) return 'lance-data-files';
  if (/model\.safetensors$/i.test(name) || /model\.onnx$/i.test(name) || /\/models\//i.test(name)) return 'model-files';
  if (/\.wasm$/i.test(name)) return 'wasm-files';
  if (/\/bin\/node$/i.test(name) || /satori-potion$/i.test(name) || /satori-runtime-transport$/i.test(name)) return 'executable';
  if (/\/(lib|usr\/lib|lib64)\//.test(name) || /\.so(\.|$)/.test(name)) return 'system-libs';
  if (name.endsWith('(deleted)')) return 'deleted-file';
  return 'other-files';
}

export function parseSmapsGrouped(text) {
  const categories = new Map();
  const byFile = new Map();
  const headerRe = /^([0-9a-f]+)-([0-9a-f]+)\s+([rwxps-]+)\s+[0-9a-f]+\s+[0-9a-f]+:[0-9a-f]+\s+\d+\s*(.*)$/;
  let current = null;

  function ensureBucket(map, key) {
    let bucket = map.get(key);
    if (!bucket) {
      bucket = {
        regions: 0,
        sizeKiB: 0,
        rssKiB: 0,
        pssKiB: 0,
        privateDirtyKiB: 0,
        privateCleanKiB: 0,
        sharedDirtyKiB: 0,
        sharedCleanKiB: 0,
        swapPssKiB: 0,
      };
      map.set(key, bucket);
    }
    return bucket;
  }

  for (const line of text.split('\n')) {
    const header = headerRe.exec(line);
    if (header) {
      const perms = header[3];
      const name = header[4].trim();
      const category = classifySmapsMapping(name, perms);
      const catBucket = ensureBucket(categories, category);
      catBucket.regions += 1;
      const fileKey = name || (perms.includes('x') ? '[anon:exec]' : '[anon:rw]');
      const fileBucket = ensureBucket(byFile, fileKey);
      fileBucket.regions += 1;
      current = { catBucket, fileBucket };
      continue;
    }
    if (!current) continue;
    const counter = /^(Size|Rss|Pss|Private_Dirty|Private_Clean|Shared_Dirty|Shared_Clean|SwapPss):\s+(\d+)\s+kB/.exec(line);
    if (!counter) continue;
    const val = Number(counter[2]);
    const fieldMap = {
      Size: 'sizeKiB',
      Rss: 'rssKiB',
      Pss: 'pssKiB',
      Private_Dirty: 'privateDirtyKiB',
      Private_Clean: 'privateCleanKiB',
      Shared_Dirty: 'sharedDirtyKiB',
      Shared_Clean: 'sharedCleanKiB',
      SwapPss: 'swapPssKiB',
    };
    const field = fieldMap[counter[1]];
    if (field) {
      current.catBucket[field] += val;
      current.fileBucket[field] += val;
    }
  }

  const toMiB = (bucket) => ({
    regions: bucket.regions,
    sizeMiB: round2(bucket.sizeKiB / KIB_PER_MIB),
    rssMiB: round2(bucket.rssKiB / KIB_PER_MIB),
    pssMiB: round2(bucket.pssKiB / KIB_PER_MIB),
    privateDirtyMiB: round2(bucket.privateDirtyKiB / KIB_PER_MIB),
    privateCleanMiB: round2(bucket.privateCleanKiB / KIB_PER_MIB),
    sharedCleanMiB: round2(bucket.sharedCleanKiB / KIB_PER_MIB),
    sharedDirtyMiB: round2(bucket.sharedDirtyKiB / KIB_PER_MIB),
    swapPssMiB: round2(bucket.swapPssKiB / KIB_PER_MIB),
  });

  const grouped = Object.fromEntries(
    [...categories.entries()]
      .map(([k, v]) => [k, toMiB(v)])
      .sort((a, b) => b[1].pssMiB - a[1].pssMiB),
  );
  const topMappings = [...byFile.entries()]
    .map(([name, v]) => ({ name, category: classifySmapsMapping(name), ...toMiB(v) }))
    .filter((row) => row.pssMiB >= 0.25)
    .sort((a, b) => b.pssMiB - a.pssMiB)
    .slice(0, 25);

  return { grouped, topMappings };
}

export function readSmapsGrouped(pid, procRoot = '/proc') {
  return parseSmapsGrouped(fs.readFileSync(path.join(procRoot, String(pid), 'smaps'), 'utf8'));
}

export function readProcStatMetrics(pid, procRoot = '/proc') {
  const text = fs.readFileSync(path.join(procRoot, String(pid), 'stat'), 'utf8');
  const close = text.lastIndexOf(')');
  const fields = text.slice(close + 2).trim().split(/\s+/);
  return {
    state: fields[0],
    minflt: Number(fields[7]),
    majflt: Number(fields[9]),
    threads: Number(fields[17]),
    vsizeMiB: round2(Number(fields[20]) / MIB),
  };
}

export function readProcStatusMetrics(pid, procRoot = '/proc') {
  const text = fs.readFileSync(path.join(procRoot, String(pid), 'status'), 'utf8');
  const kib = (label) => {
    const match = new RegExp(`^${label}:\\s+(\\d+)\\s+kB$`, 'm').exec(text);
    return match ? round2(Number(match[1]) / KIB_PER_MIB) : null;
  };
  const threadsMatch = /^Threads:\s+(\d+)$/m.exec(text);
  return {
    vmPeakMiB: kib('VmPeak'),
    vmSizeMiB: kib('VmSize'),
    vmHwmMiB: kib('VmHWM'),
    vmRssMiB: kib('VmRSS'),
    vmDataMiB: kib('VmData'),
    vmSwapMiB: kib('VmSwap'),
    threads: threadsMatch ? Number(threadsMatch[1]) : null,
  };
}

export function parseMallocInfoSummary(xml) {
  if (!xml || typeof xml !== 'string') return null;
  const heapMatches = [...xml.matchAll(/<heap nr="(\d+)">([\s\S]*?)<\/heap>/g)];
  const arenas = [];
  for (const [, nr, body] of heapMatches) {
    const fast = /<total type="fast" count="(\d+)" size="(\d+)"\/>/.exec(body);
    const rest = /<total type="rest" count="(\d+)" size="(\d+)"\/>/.exec(body);
    const mmap = /<total type="mmap" count="(\d+)" size="(\d+)"\/>/.exec(body);
    const currentSys = /<system type="current" size="(\d+)"\/>/.exec(body);
    const maxSys = /<system type="max" size="(\d+)"\/>/.exec(body);
    arenas.push({
      nr: Number(nr),
      fastBytes: fast ? Number(fast[2]) : 0,
      restBytes: rest ? Number(rest[2]) : 0,
      mmapBytes: mmap ? Number(mmap[2]) : 0,
      systemCurrentBytes: currentSys ? Number(currentSys[1]) : 0,
      systemMaxBytes: maxSys ? Number(maxSys[1]) : 0,
    });
  }
  // Global totals appear after the last </heap>
  const tail = xml.slice(xml.lastIndexOf('</heap>') + 7);
  const tailVal = (regex) => {
    const match = regex.exec(tail);
    return match ? Number(match[1]) : 0;
  };
  const sum = (key) => arenas.reduce((acc, a) => acc + a[key], 0);
  const totalFastBytes = sum('fastBytes');
  const totalRestBytes = sum('restBytes');
  const totalArenaSystemBytes = sum('systemCurrentBytes');
  const totalMmapBytes = tailVal(/<total type="mmap" count="\d+" size="(\d+)"\/>/) || sum('mmapBytes');
  const totalSystemBytes = tailVal(/<system type="current" size="(\d+)"\/>/) || totalArenaSystemBytes;
  return {
    arenaCount: arenas.length,
    nonEmptyArenas: arenas.filter((a) => a.systemCurrentBytes > 0 || a.fastBytes > 0 || a.restBytes > 0).length,
    totalFastMiB: round2(totalFastBytes / MIB),
    totalRestMiB: round2(totalRestBytes / MIB),
    totalFreeInArenasMiB: round2((totalFastBytes + totalRestBytes) / MIB),
    totalArenaSystemMiB: round2(totalArenaSystemBytes / MIB),
    totalSystemMiB: round2(totalSystemBytes / MIB),
    totalMmapMiB: round2(totalMmapBytes / MIB),
  };
}

export function readV8MemorySnapshot() {
  const mem = process.memoryUsage();
  const hs = v8.getHeapStatistics();
  const spaces = v8.getHeapSpaceStatistics().map((s) => ({
    name: s.space_name,
    usedMiB: round2(s.space_used_size / MIB),
    sizeMiB: round2(s.space_size / MIB),
    physicalMiB: round2(s.physical_space_size / MIB),
  }));
  return {
    rssMiB: round2(mem.rss / MIB),
    heapUsedMiB: round2(mem.heapUsed / MIB),
    heapTotalMiB: round2(mem.heapTotal / MIB),
    externalMiB: round2(mem.external / MIB),
    arrayBuffersMiB: round2(mem.arrayBuffers / MIB),
    mallocedMiB: round2(hs.malloced_memory / MIB),
    peakMallocedMiB: round2(hs.peak_malloced_memory / MIB),
    nativeContexts: hs.number_of_native_contexts,
    detachedContexts: hs.number_of_detached_contexts,
    spaces,
  };
}

export function readHostSnapshot() {
  const meminfo = fs.readFileSync('/proc/meminfo', 'utf8');
  const parseMem = (label) => {
    const match = new RegExp(`^${label}:\\s+(\\d+)\\s+kB$`, 'm').exec(meminfo);
    return match ? round2(Number(match[1]) / KIB_PER_MIB) : null;
  };
  return {
    arch: process.arch,
    platform: process.platform,
    kernel: os.release(),
    nodeVersion: process.version,
    cpuModel: os.cpus()[0]?.model ?? 'unknown',
    cpuCount: os.availableParallelism(),
    totalMemMiB: parseMem('MemTotal'),
    availableMemMiB: parseMem('MemAvailable'),
    swapFreeMiB: parseMem('SwapFree'),
    loadAvg: os.loadavg().map(round2),
  };
}

export function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

export function medianNumber(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function summarizeNumericValues(values) {
  const finite = values.filter((v) => Number.isFinite(v));
  if (!finite.length) return null;
  return {
    median: round2(medianNumber(finite)),
    min: round2(Math.min(...finite)),
    max: round2(Math.max(...finite)),
    values: finite.map(round2),
  };
}

export function summarizeRequiredNumericValues(values, expectedCount, label = 'metric') {
  if (!Array.isArray(values) || values.length !== expectedCount) {
    throw new Error(`${label}: expected ${expectedCount} trial values, received ${Array.isArray(values) ? values.length : typeof values}`);
  }
  if (values.some((v) => typeof v !== 'number' || !Number.isFinite(v))) {
    throw new Error(`${label}: missing or non-finite trial value in ${JSON.stringify(values)}`);
  }
  return {
    median: round2(medianNumber(values)),
    min: round2(Math.min(...values)),
    max: round2(Math.max(...values)),
    values: values.map(round2),
  };
}

export function validateProductionTrialInvariants(trial) {
  const failures = [];
  if (!trial || typeof trial !== 'object') {
    return [{ code: 'invalid_trial_object' }];
  }
  if (Array.isArray(trial.samplingErrors) && trial.samplingErrors.length > 0) {
    failures.push({ code: 'sampling_errors', count: trial.samplingErrors.length });
  }
  if (trial.lostSamples !== undefined && trial.lostSamples !== 0) {
    failures.push({ code: 'lost_samples', lostSamples: trial.lostSamples });
  }
  const samples = Array.isArray(trial.samples) ? trial.samples : [];
  if (!samples.length) {
    failures.push({ code: 'no_samples' });
  }
  for (const sample of samples) {
    if (sample.complete !== true) {
      failures.push({ code: 'incomplete_sample', phase: sample.phase, at: sample.at });
      break;
    }
    if (Array.isArray(sample.processes)) {
      const sumMiB = sample.processes.reduce((acc, p) => acc + (p.pssKiB ?? 0), 0) / 1024;
      if (!Number.isFinite(sample.pssMiB) || Math.abs(sumMiB - sample.pssMiB) > 0.02) {
        failures.push({ code: 'sample_process_sum_mismatch', phase: sample.phase, pssMiB: sample.pssMiB, sumMiB: round2(sumMiB) });
        break;
      }
    }
  }
  if (typeof trial.activePeakPssMiB !== 'number' || !Number.isFinite(trial.activePeakPssMiB)) {
    failures.push({ code: 'missing_active_peak' });
  } else {
    if (trial.activePeakByRole && typeof trial.activePeakByRole === 'object') {
      const roleSum = Object.values(trial.activePeakByRole).reduce((acc, v) => acc + v, 0);
      if (Math.abs(roleSum - trial.activePeakPssMiB) > 0.05) {
        failures.push({ code: 'peak_role_sum_mismatch', activePeakPssMiB: trial.activePeakPssMiB, roleSum: round2(roleSum) });
      }
    }
    const milestones = trial.milestones && typeof trial.milestones === 'object' ? trial.milestones : {};
    for (const [name, ms] of Object.entries(milestones)) {
      if (name === 'parked' || !ms || typeof ms.pssMiB !== 'number') continue;
      if (trial.activePeakPssMiB + 0.02 < ms.pssMiB) {
        failures.push({ code: 'active_peak_below_milestone', milestone: name, milestonePssMiB: ms.pssMiB, activePeakPssMiB: trial.activePeakPssMiB });
      }
    }
  }
  for (const [bucket, list] of [
    ['cleanRequests', trial.cleanRequests],
    ['concurrentRequests', trial.concurrentRequests],
    ['wakeRequests', trial.wakeRequests],
  ]) {
    if (!Array.isArray(list)) continue;
    if (list.some((r) => r?.ok !== true || r?.ranked !== true || !Number.isFinite(r?.elapsedMs))) {
      failures.push({ code: 'unranked_or_failed_request', bucket });
    }
  }
  if (Array.isArray(trial.qualificationRequests)) {
    if (trial.qualificationRequests.some((r) => r?.failed === true || r?.rerankApplied !== true || r?.rerankerFailures || r?.rerankerTimeouts)) {
      failures.push({ code: 'qualification_request_failed' });
    }
  }
  if (trial.parkedVerified !== true) {
    failures.push({ code: 'parked_not_verified', parkedFailures: trial.parkedFailures ?? [] });
  }
  if (Array.isArray(trial.remainingProcesses) && trial.remainingProcesses.length > 0) {
    failures.push({ code: 'remaining_processes', count: trial.remainingProcesses.length });
  }
  return failures;
}

export function validateScenarioSummaryInvariants(summary, expectedTrials) {
  const failures = [];
  if (!summary || !Array.isArray(summary.trials) || summary.trials.length !== expectedTrials) {
    failures.push({ code: 'trial_count_mismatch', expectedTrials, actualTrials: summary?.trials?.length ?? 0 });
  }
  const metricKeys = [
    'activePeakPssMiB',
    'parkedMedianPssMiB',
    'firstRankedSearchMs',
    'warmP50Ms',
    'warmP95Ms',
    'wakeFirstRankedMs',
    'concurrentRequestP95Ms',
    'concurrentWaveP95Ms',
  ];
  for (const key of metricKeys) {
    const stat = summary?.[key];
    if (!stat) continue;
    if (!Array.isArray(stat.values) || stat.values.length !== expectedTrials) {
      failures.push({ code: 'summary_value_count_mismatch', key, expectedTrials, actual: stat.values?.length ?? 0 });
      continue;
    }
    const recomputed = round2(medianNumber(stat.values));
    if (stat.median !== recomputed) {
      failures.push({ code: 'summary_median_mismatch', key, reported: stat.median, recomputed, values: stat.values });
    }
  }
  return failures;
}

export function inspectRuntimeClosure(runtimeRoot) {
  const nm = path.join(runtimeRoot, 'node_modules');
  const roots = [nm, ...['mcp', 'core'].map(pkg => path.join(nm, '@satori-code', pkg, 'node_modules'))];
  const readPkg = (rel) => {
    for (const root of roots) {
      const pkgPath = path.join(root, rel, 'package.json');
      if (!fs.existsSync(pkgPath)) continue;
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      return { name: pkg.name, version: pkg.version, path: pkgPath };
    }
    return null;
  };
  const retiredPackages = [
    '@lancedb/lancedb',
    'apache-arrow',
    '@huggingface/transformers',
    'onnxruntime-web',
    'sharp',
    'openai',
    '@google/genai',
  ];
  const scopes = new Set(roots.flatMap(root => fs.existsSync(root) ? fs.readdirSync(root) : []));
  for (const scope of scopes) {
    if (scope.startsWith('@')) retiredPackages.push(`${scope}/milvus2-sdk-node`);
  }
  const retiredPresent = retiredPackages.filter((pkg) => readPkg(pkg));
  const keyPackages = [
    '@satori-code/core',
    '@satori-code/mcp',
    '@huggingface/tokenizers',
    'onnxruntime-node',
    'oxc-parser',
    'web-tree-sitter',
    '@vscode/tree-sitter-wasm',
    'typescript',
  ].map((pkg) => ({ pkg, info: readPkg(pkg) }));

  const nativeFiles = [
    path.join(nm, '@satori-code/mcp/assets/potion', 'linux-' + process.arch, 'satori-potion'),
    path.join(nm, '@satori-code/mcp/assets/runtime-transport', 'linux-' + process.arch, 'satori-runtime-transport'),
    path.join(nm, '@satori-code/core/assets/local-query', 'linux-' + process.arch, 'query'),
    path.join(nm, '@satori-code/core/assets/native-projections', 'linux-' + process.arch, 'projection.node'),
  ].map((p) => (fs.existsSync(p) ? { path: p, bytes: fs.statSync(p).size, sha256: sha256File(p) } : { path: p, missing: true }));

  return {
    runtimeRoot,
    retiredPresent,
    keyPackages,
    nativeFiles,
  };
}
