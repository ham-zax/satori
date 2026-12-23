import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

const GONE = new Set(['ENOENT', 'ESRCH']);
const GONE_RETRY_DELAYS_MS = Object.freeze([2, 5, 10, 20]);
const PF_EXITING = 0x00000004;
const retirementWitnesses = new WeakMap();
const SLEEP_CELL = new Int32Array(new SharedArrayBuffer(4));
const defaultSleepMs = (ms) => {
  if (ms > 0) Atomics.wait(SLEEP_CELL, 0, 0, ms);
};
const numericPid = (pid) => Number.isSafeInteger(pid) && pid > 0;
const keyOf = ({ pid, startTime, bootId }) => `${bootId}:${pid}:${startTime}`;

export function parseProcessStat(text) {
  const close = text.lastIndexOf(')');
  const pid = Number(text.slice(0, text.indexOf(' ')));
  const fields = text.slice(close + 2).trim().split(/\s+/);
  if (close < 0 || !numericPid(pid) || fields.length < 20
      || !/^\d+$/.test(fields[19]) || !/^\d+$/.test(fields[1])) {
    throw new Error('Malformed Linux process stat');
  }
  const flags = /^\d+$/.test(fields[6]) ? Number(fields[6]) : NaN;
  // Linux stat fields 9/20/23: PF_EXITING, one remaining thread, no address space.
  const detachedExit = Number.isSafeInteger(flags) && flags <= 0xffffffff
    && (flags & PF_EXITING) !== 0 && fields[17] === '1' && fields[20] === '0';
  return {
    pid, state: fields[0], parentPid: Number(fields[1]), startTime: fields[19],
    ...(detachedExit ? { detachedExit } : {}),
  };
}

export function parseKiB(text, label, { required = true } = {}) {
  const match = text.split('\n').find((line) => line.startsWith(label + ':'));
  if (!match) {
    if (!required) return null;
    throw new Error('Missing Linux memory counter: ' + label);
  }
  const value = /^\S+:\s+(\d+)\s+kB\s*$/.exec(match);
  if (!value) throw new Error('Malformed Linux memory counter: ' + label);
  return Number(value[1]);
}

export function parseCpuAffinity(status) {
  const match = /^Cpus_allowed_list:\s*([^\r\n]*)$/m.exec(status);
  const allowedCpuList = match?.[1].trim();
  if (!allowedCpuList) throw new Error('Missing Linux CPU affinity counter');
  let previousEnd = -1;
  let affinityCpuCount = 0;
  for (const part of allowedCpuList.split(',')) {
    const range = /^(\d+)(?:-(\d+))?$/.exec(part);
    if (!range) throw new Error('Malformed Linux CPU affinity counter');
    const first = Number(range[1]);
    const last = Number(range[2] ?? range[1]);
    if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last)
        || first <= previousEnd || last < first || last > 1048575) {
      throw new Error('Malformed Linux CPU affinity counter');
    }
    affinityCpuCount += last - first + 1;
    previousEnd = last;
  }
  return { allowedCpuList, affinityCpuCount };
}

const NODE_VALUE_FLAGS = new Set([
  '-r', '--require', '--import', '--loader', '--experimental-loader',
  '-C', '--conditions', '--env-file', '--env-file-if-exists',
  '--diagnostic-dir', '--heapsnapshot-signal', '--title', '--redirect-warnings',
]);

// Arguments are inspected only for a fixed role classification. They are never
// returned, persisted or included in errors; arbitrary process arguments may
// contain credentials.
export function classifyProcessCommand(bytes) {
  const args = String(bytes).split('\0').filter((arg) => arg.length > 0);
  if (!args.length) return 'other';
  const candidates = [path.basename(args[0])];
  for (let i = 1; i < args.length && i < 32; i += 1) {
    const arg = args[i];
    if (arg === '--') {
      if (i + 1 < args.length) candidates.push(path.basename(args[i + 1]));
      break;
    }
    if (arg.startsWith('-')) {
      if (NODE_VALUE_FLAGS.has(arg)) i += 1;
      continue;
    }
    candidates.push(path.basename(arg));
    break;
  }
  if (candidates.includes('lateon-reranker-worker.js') || candidates.includes('satori-lateon')) return 'lateon';
  if (candidates.includes('satori-potion')) return 'potion';
  if (candidates.includes('mutation-sync-worker.js')) return 'sync';
  if (candidates.includes('mutation-worker-containment.js')) return 'containment';
  if (candidates.includes('shared-relay.mjs')) return 'legacy-relay';
  return 'other';
}

export class LinuxProcessLedger {
  constructor({
    procRoot = '/proc',
    now = () => performance.now(),
    load = () => os.loadavg(),
    sleepMs = defaultSleepMs,
    esrchRetryDelaysMs = GONE_RETRY_DELAYS_MS,
  } = {}) {
    this.procRoot = procRoot;
    this.now = now;
    this.load = load;
    this.sleepMs = sleepMs;
    this.esrchRetryDelaysMs = esrchRetryDelaysMs;
    this.bootId = fs.readFileSync(path.join(procRoot, 'sys/kernel/random/boot_id'), 'utf8').trim();
    if (!this.bootId) throw new Error('Linux boot identity is unavailable');
    this.known = new Map();
    this.roots = new Set();
  }

  identity(pid) {
    if (!numericPid(pid)) throw new Error('Invalid owned process PID');
    try {
      const stat = parseProcessStat(fs.readFileSync(path.join(this.procRoot, String(pid), 'stat'), 'utf8'));
      return { ...stat, bootId: this.bootId };
    } catch (error) {
      if (GONE.has(error.code)) return null;
      throw error;
    }
  }

  addRoot(pid, role, expected = {}) {
    const identity = this.identity(pid);
    if (!identity || identity.state === 'Z') throw new Error('Owned process is not live: ' + pid);
    if ((expected.startTime !== undefined && String(expected.startTime) !== identity.startTime)
        || (expected.bootId !== undefined && expected.bootId !== identity.bootId)) {
      throw new Error('Owned process identity mismatch: ' + pid);
    }
    const entry = { ...identity, role, ownership: 'root' };
    this.known.set(keyOf(entry), entry);
    this.roots.add(keyOf(entry));
    return entry;
  }

  // Diagnostic status can be delivered after an attested engine retires.
  // Only an explicitly expected retirement may reuse that prior live identity.
  // First admission and every unexpected disappearance remain strict.
  observeRoot(pid, role, expected, { allowKnownRetirement = false } = {}) {
    if (!expected || typeof expected.bootId !== 'string' || !expected.bootId
        || typeof expected.startTime !== 'string' || !/^\d+$/.test(expected.startTime)) {
      throw new Error('A complete expected root identity is required');
    }
    const key = keyOf({ pid, bootId: expected.bootId, startTime: expected.startTime });
    const known = this.roots.has(key) ? this.known.get(key) : null;
    if (known && known.role !== role) throw new Error('Attested root role changed');
    const identity = this.identity(pid);
    if (!identity || identity.state === 'Z' || keyOf(identity) !== key) {
      if (allowKnownRetirement === true && known) {
        return { observation: 'retired-known', identity: known,
          reason: !identity ? 'gone' : keyOf(identity) !== key ? 'pid-reused' : 'zombie' };
      }
      if (!identity || identity.state === 'Z') throw new Error('Owned process is not live: ' + pid);
      throw new Error('Owned process identity mismatch: ' + pid);
    }
    const entry = { ...identity, role, ownership: 'root' };
    this.known.set(key, entry);
    this.roots.add(key);
    return { observation: 'live', identity: entry };
  }

  children(pid, errors) {
    const result = new Set();
    try {
      // A child may be forked by any thread. Following only task/<pid>/children
      // misses children created by a worker thread.
      const tids = fs.readdirSync(path.join(this.procRoot, String(pid), 'task'))
        .filter((name) => /^\d+$/.test(name));
      for (const tid of tids) {
        try {
          const text = fs.readFileSync(path.join(this.procRoot, String(pid), 'task', tid, 'children'), 'utf8').trim();
          for (const value of text ? text.split(/\s+/) : []) {
            const child = Number(value);
            if (!numericPid(child)) throw new Error('Malformed child PID');
            result.add(child);
          }
        } catch (error) {
          if (!GONE.has(error.code)) errors.push({ pid, counter: 'children', code: error.code ?? 'INVALID' });
        }
      }
    } catch (error) {
      if (!GONE.has(error.code)) errors.push({ pid, counter: 'tasks', code: error.code ?? 'INVALID' });
    }
    return [...result];
  }

  readOwned(entry, errors, retired = null, retryIndex = 0, lastGoneCode = 'ESRCH') {
    const current = this.identity(entry.pid);
    // A recycled PID is not ours. Never use it to clear an in-flight read failure.
    const reused = current && keyOf(current) !== keyOf(entry);
    if (retryIndex > 0 && reused) {
      errors.push({ pid: entry.pid, counter: 'memory', code: lastGoneCode });
      return null;
    }
    if (!current || current.state === 'Z' || reused) {
      if (retryIndex > 0 && retired) {
        const reason = current ? 'zombie' : 'gone';
        retired.push({
          pid: entry.pid, startTime: entry.startTime, bootId: entry.bootId,
          role: entry.role, reason, attempts: retryIndex + 1, code: lastGoneCode,
        });
      }
      return null;
    }
    const directory = path.join(this.procRoot, String(entry.pid));
    let readingPss = false;
    try {
      const status = fs.readFileSync(path.join(directory, 'status'), 'utf8');
      readingPss = true;
      const smaps = fs.readFileSync(path.join(directory, 'smaps_rollup'), 'utf8');
      readingPss = false;
      const threads = /^Threads:\s+(\d+)$/m.exec(status);
      if (!threads) throw new Error('Missing thread count');
      const row = {
        pid: entry.pid, startTime: entry.startTime, bootId: entry.bootId,
        parentPid: current.parentPid, role: entry.role, ownership: entry.ownership,
        executable: fs.readlinkSync(path.join(directory, 'exe')),
        pssKiB: parseKiB(smaps, 'Pss'), rssKiB: parseKiB(status, 'VmRSS'),
        swapKiB: parseKiB(status, 'VmSwap'), swapPssKiB: parseKiB(smaps, 'SwapPss'),
        threads: Number(threads[1]),
        ...parseCpuAffinity(status),
      };
      const after = this.identity(entry.pid);
      if (!after || after.state === 'Z' || keyOf(after) !== keyOf(entry)) {
        // The owned process exited (or its PID was recycled) during the read;
        // omit the torn snapshot rather than treating normal worker exit as an error.
        if (retired) {
          const reason = !after ? 'gone' : keyOf(after) !== keyOf(entry) ? 'pid-reused' : 'zombie';
          retired.push({
            pid: entry.pid, startTime: entry.startTime, bootId: entry.bootId,
            role: entry.role, reason, attempts: retryIndex + 1, code: 'EXITED_DURING_SAMPLE',
          });
        }
        return null;
      }
      return row;
    } catch (error) {
      const failure = { pid: entry.pid, counter: 'memory', code: error.code ?? 'INVALID' };
      if (GONE.has(error.code)) {
        const after = this.identity(entry.pid);
        if (after && keyOf(after) !== keyOf(entry)) {
          errors.push(failure);
          return null;
        }
        if (!after || after.state === 'Z') {
          if (retired) {
            retired.push({
              pid: entry.pid, startTime: entry.startTime, bootId: entry.bootId,
              role: entry.role, reason: after ? 'zombie' : 'gone',
              attempts: retryIndex + 1, code: error.code,
            });
          }
          return null;
        }
        // exit_mm can make smaps_rollup return ESRCH before the kernel reports exit.
        if (retryIndex < this.esrchRetryDelaysMs.length) {
          this.sleepMs(this.esrchRetryDelaysMs[retryIndex]);
          return this.readOwned(entry, errors, retired, retryIndex + 1, error.code);
        }
        if (readingPss && error.code === 'ESRCH' && after.detachedExit
            && entry.ownership === 'descendant' && this.children(entry.pid, errors).length === 0) {
          retirementWitnesses.set(failure, { ledger: this, entry, attempts: retryIndex + 1 });
        }
      }
      // The capture stays incomplete unless buffered sampling later proves this exact retirement.
      errors.push(failure);
      return null;
    }
  }

  capture(phase) {
    const startedMs = this.now();
    const errors = [];
    const retiredDuringSample = [];
    const pending = [...this.known.values()];
    const seen = new Set();
    const processes = [];
    while (pending.length) {
      const entry = pending.shift();
      const key = keyOf(entry);
      if (seen.has(key)) continue;
      seen.add(key);
      const row = this.readOwned(entry, errors, retiredDuringSample);
      if (!row) continue;
      processes.push(row);
      const discovered = [];
      for (const pid of this.children(entry.pid, errors)) {
        const child = this.identity(pid);
        if (!child || child.state === 'Z') continue;
        const childKey = keyOf(child);
        const owned = this.known.get(childKey);
        if (owned) {
          pending.push(owned);
        } else if (child.parentPid === entry.pid) {
          discovered.push(child);
        } else {
          errors.push({ pid, counter: 'ownership', code: 'PARENT_CHANGED' });
        }
      }
      if (!discovered.length) continue;
      // A numeric PPID can refer to a replacement process by the time child identities are read.
      const parent = this.identity(entry.pid);
      if (!parent || parent.state === 'Z' || keyOf(parent) !== key) {
        errors.push({ pid: entry.pid, counter: 'ownership', code: 'PARENT_CHANGED' });
        continue;
      }
      for (const child of discovered) {
        let role = 'other';
        try {
          role = classifyProcessCommand(fs.readFileSync(path.join(this.procRoot, String(child.pid), 'cmdline')));
        } catch (error) {
          if (!GONE.has(error.code)) errors.push({ pid: child.pid, counter: 'role', code: error.code ?? 'INVALID' });
        }
        const owned = { ...child, role, ownership: 'descendant' };
        this.known.set(keyOf(child), owned);
        pending.push(owned);
      }
    }
    processes.sort((a, b) => a.pid - b.pid);
    let memAvailableMiB = null;
    let systemSwapFreeMiB = null;
    try {
      const mem = fs.readFileSync(path.join(this.procRoot, 'meminfo'), 'utf8');
      memAvailableMiB = parseKiB(mem, 'MemAvailable') / 1024;
      systemSwapFreeMiB = parseKiB(mem, 'SwapFree') / 1024;
    } catch (error) {
      errors.push({ counter: 'system-memory', code: error.code ?? 'INVALID' });
    }
    return {
      phase, at: new Date().toISOString(), elapsedMs: startedMs,
      sampleDurationMs: this.now() - startedMs, processes, complete: errors.length === 0, errors,
      ...(retiredDuringSample.length ? { retiredDuringSample } : {}),
      pssMiB: processes.reduce((sum, row) => sum + row.pssKiB, 0) / 1024,
      rssMiB: processes.reduce((sum, row) => sum + row.rssKiB, 0) / 1024,
      swapMiB: processes.reduce((sum, row) => sum + row.swapKiB, 0) / 1024,
      swapPssMiB: processes.reduce((sum, row) => sum + row.swapPssKiB, 0) / 1024,
      memAvailableMiB, systemSwapFreeMiB, load: this.load(),
    };
  }

  remaining() {
    return [...this.known.values()].flatMap((entry) => {
      const current = this.identity(entry.pid);
      return current && current.state !== 'Z' && keyOf(current) === keyOf(entry)
        ? [{ pid: entry.pid, startTime: entry.startTime, bootId: entry.bootId, role: entry.role }]
        : [];
    });
  }

  inventory() {
    return [...this.known.values()].map(({ pid, startTime, bootId, role, ownership }) =>
      ({ pid, startTime, bootId, role, ownership }));
  }
}

function confirmBufferedRetirements(samples) {
  const measured = new Set();
  for (const sample of samples) {
    const confirmed = [];
    const errors = sample.errors.filter((error) => {
      const witness = retirementWitnesses.get(error);
      if (!witness || !measured.has(keyOf(witness.entry))) return true;
      const { ledger, entry, attempts } = witness;
      let current;
      try { current = ledger.identity(entry.pid); }
      catch { return true; }
      if (current && (keyOf(current) !== keyOf(entry)
          || (current.state !== 'Z' && current.state !== 'X'))) return true;
      // Keep the earlier real PSS; do not fabricate a zero row at exit.
      confirmed.push({
        pid: entry.pid, startTime: entry.startTime, bootId: entry.bootId, role: entry.role,
        reason: !current ? 'gone' : current.state === 'Z' ? 'zombie' : 'dead',
        attempts, code: error.code, confirmedAfterSample: true,
      });
      return false;
    });
    if (confirmed.length) {
      sample.errors = errors;
      sample.complete = errors.length === 0;
      sample.retiredDuringSample = [...(sample.retiredDuringSample ?? []), ...confirmed];
    }
    if (sample.complete) for (const row of sample.processes) measured.add(keyOf(row));
  }
}

export function startBufferedSampling(ledger, phase, { intervalMs = 200, maxSamples = 30_000 } = {}) {
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 1
      || !Number.isSafeInteger(maxSamples) || maxSamples < 1) {
    throw new Error('Invalid process sampling bounds');
  }
  const samples = [];
  const errors = [];
  let lostSamples = 0;
  const sample = () => {
    if (samples.length >= maxSamples) { lostSamples++; return; }
    try {
      const row = ledger.capture(phase());
      samples.push(row);
      return row;
    } catch (error) { errors.push({ code: error.code ?? 'SAMPLE_FAILED' }); }
  };
  const timer = setInterval(sample, intervalMs);
  timer.unref();
  sample();
  let stopped = false;
  return {
    sample,
    stop() {
      if (!stopped) {
        clearInterval(timer);
        stopped = true;
        confirmBufferedRetirements(samples);
      }
      return { intervalMs, maxSamples, samples, errors, lostSamples };
    },
  };
}
