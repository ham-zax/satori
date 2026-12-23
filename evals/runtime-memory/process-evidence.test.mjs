import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  LinuxProcessLedger, classifyProcessCommand, parseKiB, parseProcessStat, startBufferedSampling,
} from './process-evidence.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-memory-proc-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'sys/kernel/random'), { recursive: true });
  fs.writeFileSync(path.join(root, 'sys/kernel/random/boot_id'), 'test-boot\n');
  fs.writeFileSync(path.join(root, 'meminfo'), 'MemAvailable: 8192 kB\nSwapFree: 4096 kB\n');
  function process(pid, {
    start = '1234', parent = 1, children = [], threadChildren = [], pss = 1024, state = 'S',
    flags = 0, threads = 3, vsize = 8192,
  } = {}) {
    const dir = path.join(root, String(pid));
    fs.mkdirSync(path.join(dir, 'task', String(pid)), { recursive: true });
    const fields = [state, String(parent), ...Array(17).fill('0'), start, String(vsize)];
    fields[6] = String(flags);
    fields[17] = String(threads);
    fs.writeFileSync(path.join(dir, 'stat'), pid + ' (node ) worker) ' + fields.join(' ') + '\n');
    fs.writeFileSync(path.join(dir, 'status'), 'VmRSS: 2048 kB\nVmSwap: 0 kB\nThreads: ' + threads + '\nCpus_allowed_list: 0-3,8-9\n');
    fs.writeFileSync(path.join(dir, 'smaps_rollup'), 'Pss: ' + pss + ' kB\nSwapPss: 0 kB\n');
    if (!fs.readdirSync(dir).includes('exe')) fs.symlinkSync('/fixture/node', path.join(dir, 'exe'));
    fs.writeFileSync(path.join(dir, 'cmdline'), 'node\0/private/lateon-reranker-worker.js\0token=DO_NOT_RECORD\0');
    fs.writeFileSync(path.join(dir, 'task', String(pid), 'children'), children.join(' '));
    if (threadChildren.length) {
      fs.mkdirSync(path.join(dir, 'task', String(pid + 10)), { recursive: true });
      fs.writeFileSync(path.join(dir, 'task', String(pid + 10), 'children'), threadChildren.join(' '));
    }
    return dir;
  }
  return { root, process, ledger: new LinuxProcessLedger({ procRoot: root, load: () => [0, 0, 0] }) };
}

test('Linux stat parsing handles parentheses in the command name without changing PID identity', () => {
  const fields = ['S', '42', ...Array(17).fill('0'), '987654'];
  assert.deepEqual(parseProcessStat('73 (name ) with ( parentheses) ' + fields.join(' ')), {
    pid: 73, state: 'S', parentPid: 42, startTime: '987654',
  });
  assert.throws(() => parseProcessStat('73 broken'), /Malformed/);
});

test('missing memory counters fail instead of becoming zero', () => {
  assert.equal(parseKiB('Pss: 128 kB\n', 'Pss'), 128);
  assert.throws(() => parseKiB('Rss: 128 kB\n', 'Pss'), /Missing/);
  assert.throws(() => parseKiB('Pss: NaN kB\n', 'Pss'), /Malformed/);
});

test('PSS ledger follows children of every thread once and retains reparented owned children', (t) => {
  const f = fixture(t);
  f.process(100, { children: [200], threadChildren: [200, 300], pss: 2048 });
  f.process(200, { parent: 100, pss: 1024 });
  f.process(300, { parent: 100, pss: 512 });
  f.ledger.addRoot(100, 'engine');
  const first = f.ledger.capture('active');
  assert.equal(first.complete, true);
  assert.deepEqual(first.processes.map((row) => row.pid), [100, 200, 300]);
  assert.equal(first.pssMiB, 3.5);
  assert.equal(first.memAvailableMiB, 8);
  assert.equal(first.processes[1].role, 'lateon');
  fs.rmSync(path.join(f.root, '100'), { recursive: true });
  f.process(200, { parent: 1, pss: 1024 });
  const second = f.ledger.capture('cleanup');
  assert.deepEqual(second.processes.map((row) => row.pid), [200, 300]);
  assert.equal(f.ledger.remaining().length, 2);
  assert.equal(JSON.stringify(second).includes('DO_NOT_RECORD'), false);
});

test('the existing status read records exact engine CPU affinity and rejects missing or malformed counters', (t) => {
  const f = fixture(t);
  const directory = f.process(100);
  f.ledger.addRoot(100, 'engine');
  const captured = f.ledger.capture('active');
  assert.equal(captured.processes[0].affinityCpuCount, 6);
  assert.equal(captured.processes[0].allowedCpuList, '0-3,8-9');
  for (const value of ['', 'broken', '3-1', '0-3,2-4', '0,0', '1-9007199254740991']) {
    fs.writeFileSync(path.join(directory, 'status'), 'VmRSS: 2048 kB\nVmSwap: 0 kB\nThreads: 3\n'
      + (value ? 'Cpus_allowed_list: ' + value + '\n' : ''));
    const rejected = f.ledger.capture('active');
    assert.equal(rejected.complete, false, value || 'missing');
    assert.equal(rejected.processes.length, 0);
  }
});

test('PID reuse never makes a foreign process or its children owned', (t) => {
  const f = fixture(t);
  f.process(100, { start: '1' });
  f.ledger.addRoot(100, 'broker');
  f.process(100, { start: '2', children: [200] });
  f.process(200, { parent: 100 });
  assert.deepEqual(f.ledger.remaining(), []);
  const sample = f.ledger.capture('cleanup');
  assert.equal(sample.processes.length, 0);
  assert.equal(f.ledger.inventory().length, 1);
});

test('parent PID reuse during child enumeration cannot admit a replacement tree', (t) => {
  const f = fixture(t);
  f.process(100, { start: '1' });
  f.ledger.addRoot(100, 'engine');
  const children = f.ledger.children.bind(f.ledger);
  f.ledger.children = (pid, errors) => {
    if (pid === 100) {
      f.process(100, { start: '2', children: [200] });
      f.process(200, { parent: 100 });
    }
    return children(pid, errors);
  };
  const sample = f.ledger.capture('active');
  assert.deepEqual(sample.processes.map(row => row.pid), [100]);
  assert.equal(sample.complete, false);
  assert.deepEqual(f.ledger.inventory().map(row => row.pid), [100]);
});

test('a missing live process PSS record is visible as an incomplete sample', (t) => {
  const f = fixture(t);
  const dir = f.process(100);
  f.ledger.addRoot(100, 'broker');
  fs.unlinkSync(path.join(dir, 'smaps_rollup'));
  const sample = f.ledger.capture('active');
  assert.equal(sample.complete, false);
  assert.deepEqual(sample.errors, [{ pid: 100, counter: 'memory', code: 'ENOENT' }]);
});

test('a process that exits mid-sample is omitted cleanly without failing the sample', (t) => {
  const f = fixture(t);
  const dir = f.process(100);
  f.ledger.addRoot(100, 'lateon');
  const origIdentity = f.ledger.identity.bind(f.ledger);
  let calls = 0;
  f.ledger.identity = (pid) => {
    const res = origIdentity(pid);
    if (pid === 100 && calls === 0) {
      calls += 1;
      fs.rmSync(dir, { recursive: true, force: true });
    }
    return res;
  };
  const sample = f.ledger.capture('connected-idle');
  assert.equal(sample.complete, true);
  assert.deepEqual(sample.errors, []);
  assert.deepEqual(sample.processes, []);
});

test('ESRCH during memory read can precede the zombie state; bounded backoff confirms retirement with evidence', (t) => {
  const f = fixture(t);
  const delays = [];
  const ledger = new LinuxProcessLedger({
    procRoot: f.root,
    load: () => [0, 0, 0],
    sleepMs: (ms) => delays.push(ms),
  });
  const dir = f.process(100);
  ledger.addRoot(100, 'lateon');
  const read = fs.readFileSync;
  let attempts = 0;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === path.join(dir, 'smaps_rollup')) {
      attempts += 1;
      if (attempts === 3) f.process(100, { state: 'Z' });
      throw Object.assign(new Error('process mm detached'), { code: 'ESRCH' });
    }
    return read(file, ...args);
  });
  const sample = ledger.capture('qualification');
  assert.equal(attempts, 3);
  assert.deepEqual(delays, [2, 5]);
  assert.equal(sample.complete, true);
  assert.deepEqual(sample.errors, []);
  assert.deepEqual(sample.processes, []);
  assert.deepEqual(sample.retiredDuringSample, [{
    pid: 100, startTime: '1234', bootId: 'test-boot',
    role: 'lateon', reason: 'zombie', attempts: 3, code: 'ESRCH',
  }]);
});

test('ESRCH bounded retries never hide a still-live process with unreadable memory', (t) => {
  const f = fixture(t);
  const delays = [];
  const ledger = new LinuxProcessLedger({
    procRoot: f.root,
    load: () => [0, 0, 0],
    sleepMs: (ms) => delays.push(ms),
  });
  const dir = f.process(100);
  ledger.addRoot(100, 'engine');
  const read = fs.readFileSync;
  let attempts = 0;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === path.join(dir, 'smaps_rollup')) {
      attempts += 1;
      throw Object.assign(new Error('unreadable process memory'), { code: 'ESRCH' });
    }
    return read(file, ...args);
  });
  const sample = ledger.capture('qualification');
  assert.equal(attempts, 5);
  assert.deepEqual(delays, [2, 5, 10, 20]);
  assert.equal(sample.complete, false);
  assert.deepEqual(sample.errors, [{ pid: 100, counter: 'memory', code: 'ESRCH' }]);
  assert.equal(sample.retiredDuringSample, undefined);
});

function delayedChildTeardown(t, {
  sampled = true, childStat = {}, code = 'ESRCH',
} = {}) {
  const f = fixture(t);
  f.process(100, { children: sampled ? [200] : [] });
  const dir = f.process(200, { parent: 100, pss: 8192 });
  let elapsed = 0;
  const ledger = new LinuxProcessLedger({
    procRoot: f.root, load: () => [0, 0, 0], now: () => elapsed,
    sleepMs: ms => { elapsed += ms; },
  });
  ledger.addRoot(100, 'installed-mcp');
  const sampler = startBufferedSampling(ledger, () => 'create', { intervalMs: 60_000 });
  t.after(() => sampler.stop());
  f.process(100, { children: [200] });
  f.process(200, { parent: 100, state: 'D', flags: 4, threads: 1, vsize: 0, ...childStat });
  const read = fs.readFileSync;
  let attempts = 0;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === path.join(dir, 'smaps_rollup')) {
      attempts += 1;
      throw Object.assign(new Error('fixture PSS unavailable'), { code });
    }
    return read(file, ...args);
  });
  const duringExit = sampler.sample();
  assert.equal(duringExit.complete, false, 'the sample has no retirement proof yet');
  assert.equal(attempts, code === 'ESRCH' ? 5 : 1);
  assert.equal(elapsed, code === 'ESRCH' ? 37 : 0);
  // Fake time: the child is not yet a zombie even after the old retry window.
  elapsed = 90;
  return { f, ledger, sampler };
}

for (const reason of ['zombie', 'gone']) {
  test('buffered sampling confirms owned child retirement after 37 ms: ' + reason, (t) => {
    const { f, sampler } = delayedChildTeardown(t);
    if (reason === 'zombie') {
      f.process(200, { parent: 100, state: 'Z', flags: 4, threads: 1, vsize: 0 });
    } else {
      fs.rmSync(path.join(f.root, '200'), { recursive: true });
    }
    const { samples, errors, lostSamples } = sampler.stop();
    assert.deepEqual(errors, []);
    assert.equal(lostSamples, 0);
    assert.equal(samples[0].pssMiB, 9, 'the last good child PSS remains in the peak evidence');
    const row = samples[1];
    assert.equal(row.complete, true);
    assert.deepEqual(row.errors, []);
    assert.deepEqual(row.processes.map(p => p.pid), [100], 'no synthetic zero measurement');
    assert.deepEqual(row.retiredDuringSample, [{
      pid: 200, startTime: '1234', bootId: 'test-boot', role: 'lateon',
      reason, attempts: 5, code: 'ESRCH', confirmedAfterSample: true,
    }]);
  });
}

for (const { label, options, finalState } of [
  { label: 'teardown not confirmed', options: {}, finalState: 'D' },
  { label: 'child was live at the missing sample', options: { childStat: { flags: 0, vsize: 8192 } }, finalState: 'Z' },
  { label: 'thread group still had another thread', options: { childStat: { threads: 2 } }, finalState: 'Z' },
  { label: 'child address space still attached', options: { childStat: { vsize: 8192 } }, finalState: 'Z' },
  { label: 'no prior child PSS', options: { sampled: false }, finalState: 'Z' },
  { label: 'PSS denied even though child later exited', options: { code: 'EACCES' }, finalState: 'Z' },
  { label: 'PID reused', options: {}, finalState: 'reused' },
]) {
  test('buffered sampling keeps incomplete evidence: ' + label, (t) => {
    const { f, ledger, sampler } = delayedChildTeardown(t, options);
    if (finalState === 'Z') f.process(200, { parent: 100, state: 'Z', flags: 4, threads: 1, vsize: 0 });
    if (finalState === 'reused') f.process(200, { start: '9999', parent: 100, pss: 65536 });
    const { samples } = sampler.stop();
    const row = samples[1];
    assert.equal(row.complete, false);
    assert.deepEqual(row.errors, [{ pid: 200, counter: 'memory', code: options.code ?? 'ESRCH' }]);
    assert.equal(row.retiredDuringSample, undefined);
    assert(!ledger.inventory().some(p => p.startTime === '9999'));
  });
}

test('PID reuse during the ESRCH retry never proves retirement of missing child PSS', (t) => {
  const f = fixture(t);
  f.process(100, { children: [200] });
  const dir = f.process(200, { parent: 100, state: 'D', flags: 4, threads: 1, vsize: 0 });
  const ledger = new LinuxProcessLedger({
    procRoot: f.root, load: () => [0, 0, 0],
    sleepMs: () => f.process(200, { parent: 100, start: '9999' }),
  });
  ledger.addRoot(100, 'installed-mcp');
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === path.join(dir, 'smaps_rollup')) {
      throw Object.assign(new Error('fixture PSS unavailable'), { code: 'ESRCH' });
    }
    return read(file, ...args);
  });
  const sample = ledger.capture('create');
  assert.equal(sample.complete, false);
  assert.deepEqual(sample.errors, [{ pid: 200, counter: 'memory', code: 'ESRCH' }]);
  assert.equal(sample.retiredDuringSample, undefined);
  assert(!ledger.inventory().some(p => p.startTime === '9999'));
});

test('ENOENT on exe during Linux exit_mm precedes zombie state; bounded backoff confirms retirement', (t) => {
  const f = fixture(t);
  const delays = [];
  const ledger = new LinuxProcessLedger({
    procRoot: f.root,
    load: () => [0, 0, 0],
    sleepMs: (ms) => delays.push(ms),
  });
  const dir = f.process(100);
  ledger.addRoot(100, 'other');
  const readlink = fs.readlinkSync;
  let attempts = 0;
  t.mock.method(fs, 'readlinkSync', (file, ...args) => {
    if (file === path.join(dir, 'exe')) {
      attempts += 1;
      if (attempts === 2) f.process(100, { state: 'Z' });
      throw Object.assign(new Error('exe detached during exit_mm'), { code: 'ENOENT' });
    }
    return readlink(file, ...args);
  });
  const sample = ledger.capture('bootstrap');
  assert.equal(attempts, 2);
  assert.deepEqual(delays, [2]);
  assert.equal(sample.complete, true);
  assert.deepEqual(sample.errors, []);
  assert.deepEqual(sample.processes, []);
  assert.deepEqual(sample.retiredDuringSample, [{
    pid: 100, startTime: '1234', bootId: 'test-boot',
    role: 'other', reason: 'zombie', attempts: 2, code: 'ENOENT',
  }]);
});

test('a declared root must match the expected boot and start identities', (t) => {
  const f = fixture(t);
  f.process(100);
  assert.throws(() => f.ledger.addRoot(100, 'engine', { startTime: 'different' }), /mismatch/);
  assert.throws(() => f.ledger.addRoot(100, 'engine', { bootId: 'different' }), /mismatch/);
  assert.equal(f.ledger.inventory().length, 0);
});

test('retirement observation admits a new root only while its exact birth identity is live', (t) => {
  const f = fixture(t);
  const expected = { bootId: 'test-boot', startTime: '1234' };
  assert.throws(() => f.ledger.observeRoot(100, 'engine', expected, { allowKnownRetirement: true }), /not live/);
  assert.equal(f.ledger.inventory().length, 0);
  f.process(100);
  const live = f.ledger.observeRoot(100, 'engine', expected, { allowKnownRetirement: true });
  assert.equal(live.observation, 'live');
  assert.equal(live.identity.pid, 100);
});

test('a previously attested root may retire after a preparing status was sent without weakening strict admission', (t) => {
  const f = fixture(t);
  const expected = { bootId: 'test-boot', startTime: '1234' };
  const directory = f.process(100);
  f.ledger.addRoot(100, 'engine', expected);
  fs.rmSync(directory, { recursive: true });
  assert.throws(() => f.ledger.addRoot(100, 'engine', expected), /not live/);
  assert.throws(() => f.ledger.observeRoot(100, 'engine', expected), /not live/);
  const observed = f.ledger.observeRoot(100, 'engine', expected, { allowKnownRetirement: true });
  assert.equal(observed.observation, 'retired-known');
  assert.equal(observed.reason, 'gone');
  assert.equal(observed.identity.startTime, expected.startTime);
  assert.equal(f.ledger.inventory().length, 1);
  assert.deepEqual(f.ledger.remaining(), []);
});

test('known zombie retirement is explicit and cannot admit a never-seen zombie', (t) => {
  const f = fixture(t);
  const expected = { bootId: 'test-boot', startTime: '1234' };
  f.process(100);
  f.ledger.addRoot(100, 'engine', expected);
  f.process(100, { state: 'Z' });
  assert.equal(f.ledger.observeRoot(100, 'engine', expected, { allowKnownRetirement: true }).reason, 'zombie');
  f.process(200, { state: 'Z' });
  assert.throws(() => f.ledger.observeRoot(200, 'engine', expected, { allowKnownRetirement: true }), /not live/);
  assert.equal(f.ledger.inventory().length, 1);
});

test('retired known identity never acquires a recycled PID or follows its foreign children', (t) => {
  const f = fixture(t);
  const expected = { bootId: 'test-boot', startTime: '1' };
  f.process(100, { start: '1' });
  f.ledger.addRoot(100, 'engine', expected);
  f.process(100, { start: '2', children: [200] });
  f.process(200, { parent: 100 });
  const observed = f.ledger.observeRoot(100, 'engine', expected, { allowKnownRetirement: true });
  assert.equal(observed.observation, 'retired-known');
  assert.equal(observed.reason, 'pid-reused');
  assert.equal(observed.identity.startTime, '1');
  assert.deepEqual(f.ledger.remaining(), []);
  assert.equal(f.ledger.capture('parked').processes.length, 0);
  assert.equal(f.ledger.inventory().length, 1);
});

test('retirement cannot relax expected boot/start identity, root role, or first root attestation', (t) => {
  const f = fixture(t);
  f.process(100, { children: [200] });
  f.process(200, { parent: 100 });
  const expected = { bootId: 'test-boot', startTime: '1234' };
  f.ledger.addRoot(100, 'broker', expected);
  f.ledger.capture('active');
  fs.rmSync(path.join(f.root, '100'), { recursive: true });
  fs.rmSync(path.join(f.root, '200'), { recursive: true });
  assert.throws(() => f.ledger.observeRoot(100, 'engine', expected, { allowKnownRetirement: true }), /role/);
  assert.throws(() => f.ledger.observeRoot(100, 'broker', { ...expected, bootId: 'wrong' }, { allowKnownRetirement: true }), /not live/);
  assert.throws(() => f.ledger.observeRoot(100, 'broker', { ...expected, startTime: 'wrong' }, { allowKnownRetirement: true }), /identity/);
  assert.throws(() => f.ledger.observeRoot(200, 'engine', expected, { allowKnownRetirement: true }), /not live/);
  assert.throws(() => f.ledger.observeRoot(999, 'broker', { ...expected, pid: 100 }, { allowKnownRetirement: true }), /not live/);
});

test('fixed process-role matching emits no raw argument content', () => {
  assert.equal(classifyProcessCommand('node\0/a/lateon-reranker-worker.js\0API_KEY=secret'), 'lateon');
  assert.equal(classifyProcessCommand('/a/satori-lateon\0secret'), 'lateon');
  assert.equal(classifyProcessCommand('/a/satori-potion\0secret'), 'potion');
  assert.equal(classifyProcessCommand('node\0/a/not-a-worker.js\0--secret=token'), 'other');
});

test('classifyProcessCommand classifies workers even when diagnostic execArgv flags shift entry past argv[3]', () => {
  assert.equal(
    classifyProcessCommand('node\0--expose-gc\0--require\0/tmp/measure.cjs\0/a/lateon-reranker-worker.js'),
    'lateon',
  );
  assert.equal(
    classifyProcessCommand('node\0--expose-gc\0--require\0/tmp/measure.cjs\0/a/mutation-sync-worker.js'),
    'sync',
  );
  assert.equal(
    classifyProcessCommand('node\0/a/not-a-worker.js\0/a/lateon-reranker-worker.js'),
    'other',
  );
});
