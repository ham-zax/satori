import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { computePackageWitnesses } from '../../scripts/run-tests.mjs';
import { getSatoriRuntimeIdentity } from '../../scripts/satori-runtime-identity.mjs';
import { quantile, median } from '../runtime-memory/contracts.mjs';
import { LinuxProcessLedger, startBufferedSampling } from '../runtime-memory/process-evidence.mjs';
import { processGroupGone, sha256, sleep } from '../runtime-memory/runner-support.mjs';
import { fixture, edit, checkNames, metrics, cliCase, outcomeContracts, searchOutcomes } from './slice-journey.mjs';
import { checkOutcomes } from './slice-oracle.mjs';

const entry = fileURLToPath(import.meta.url);
const worker = path.join(import.meta.dirname, 'slice-journey.mjs');
const oracle = path.join(import.meta.dirname, 'slice-oracle.mjs');
const schema = 5;
const cliDist = 'packages/cli/dist';
const runtimeRoots = ['packages/core/dist', 'packages/mcp/dist', cliDist];
const runtimeWitnessHelper = path.resolve(import.meta.dirname, '../../scripts/satori-runtime-identity.mjs');
const arms = ['baseline', 'candidate'];
const sampleIntervalMs = 100;
const timeoutMs = 20_000;
const controlledEnv = { PATH: '/usr/bin:/bin', LC_ALL: 'C.UTF-8', TZ: 'UTC', HYBRID_MODE: 'true',
  SATORI_ANALYSIS_WORKERS: '0', SATORI_STRICT_BACKGROUND: '1' };
const statePolicy = 'fresh process, fresh application state, same workspace path, no OS cache reset';
const hashFile = file => sha256(fs.readFileSync(file));
const hashJson = value => sha256(JSON.stringify(value));
const positive = value => Number.isFinite(value) && value > 0;
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const writeJson = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));

function observationEnvironment(observation) {
  assert(observation === 'legacy' || observation === 'native', '--observation must be legacy or native');
  return observation === 'native'
    ? { baseline: { SATORI_PERF_TRACE: '1' }, candidate: { SATORI_PERF_TRACE: '1', SATORI_RUST_SOURCE_OBSERVE: '1' } }
    : { baseline: {}, candidate: {} };
}

// Child stderr is an arbitrary stream, not one event per line. Bound retained
// state and discard oversized lines until the next real line boundary.
export function nativeObservationCounter() {
  const prefix = '[perf] ';
  let line = '', overflow = false, count = 0;
  return {
    write(chunk) {
      for (let start = 0; start < chunk.length;) {
        const newline = chunk.indexOf('\n', start);
        const end = newline === -1 ? chunk.length : newline;
        if (!overflow && line.length + end - start <= 4096) line += chunk.slice(start, end);
        else { line = ''; overflow = true; }
        if (newline === -1) return;
        if (!overflow && line.startsWith(prefix)) {
          let trace;
          try { trace = JSON.parse(line.slice(prefix.length)); } catch { /* other stderr is not a witness */ }
          if (trace?.span === 'sync.native_observation' && trace.accepted === true
            && Number.isFinite(trace.ms) && trace.ms >= 0) count++;
        }
        line = '';
        overflow = false;
        start = end + 1;
      }
    },
    count: () => count,
  };
}

function checkObservationPath(observation, rows) {
  for (const { arm, pair, nativeBatches } of rows) {
    assert(arms.includes(arm), 'unknown snapshot writer arm');
    const label = pair === undefined ? arm + ' preflight' : arm + ' pair ' + pair;
    if (observation === 'native' && arm === 'candidate') {
      assert(Number.isSafeInteger(nativeBatches) && nativeBatches >= 2,
        label + ': expected at least 2 successful native observation batches');
    } else {
      assert.equal(nativeBatches, 0, label + ': expected zero native observation batches');
    }
  }
}

function harness() {
  return { fixtureSha256: hashJson({ fixture, edit }), evaluatorSha256: hashFile(entry), workerSha256: hashFile(worker),
    oracleSha256: hashFile(oracle), runtimeWitnessSha256: hashFile(runtimeWitnessHelper) };
}

function host() {
  const system = fs.readFileSync('/proc/self/status', 'utf8');
  const cgroup = fs.readFileSync('/proc/self/cgroup', 'utf8').trim();
  const mount = '/sys/fs/cgroup';
  let parent = mount;
  const limits = [mount, ...(cgroup.match(/^0::\/(.*)$/m)?.[1] ?? '').split('/').filter(Boolean).map(part => {
    parent = path.join(parent, part);
    return parent;
  })].map(dir => Object.fromEntries(['cpu.max', 'cpuset.cpus.effective', 'memory.max', 'memory.swap.max']
    .map(name => [name, fs.existsSync(path.join(dir, name)) ? fs.readFileSync(path.join(dir, name), 'utf8').trim() : null])));
  return {
    platform: process.platform, arch: process.arch, kernel: os.release(), node: process.version,
    nodeSha256: hashFile(process.execPath), bootId: fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(),
    cgroup, cpus: /^Cpus_allowed_list:\s*(.*)$/m.exec(system)?.[1],
    cpuModel: os.cpus()[0]?.model, logicalCpuCount: os.availableParallelism(), totalMemoryBytes: os.totalmem(),
    limits,
  };
}

function identity(root) {
  const git = (...args) => execFileSync('git', ['--no-optional-locks', ...args], { cwd: root, encoding: 'utf8' }).trim();
  assert.equal(git('rev-parse', '--show-toplevel'), root, 'choose a Satori checkout root');
  const source = computePackageWitnesses({ cwd: root, env: controlledEnv });
  assert(digest(source?.cli), 'could not bind source inputs');
  const require = createRequire(path.join(root, 'packages/core/package.json'));
  const nativeRoot = path.join(root, 'packages/native-linux-' + process.arch, 'assets');
  const queryRoot = path.join(nativeRoot, 'local-query');
  const resolved = fs.realpathSync(require.resolve('@satori-code/native-linux-' + process.arch + '/package.json'));
  assert.equal(resolved, path.join(path.dirname(nativeRoot), 'package.json'), 'native package is linked to another checkout');
  for (const name of ['language-runtime', 'cbm-extractors']) {
    assert.equal(fs.realpathSync(require.resolve('@satori-code/' + name + '/package.json')),
      path.join(root, 'packages', name, 'package.json'), 'workspace package linked to another checkout: ' + name);
  }
  const query = hashFile(path.join(queryRoot, 'query'));
  const queryManifest = readJson(path.join(queryRoot, 'manifest.json'));
  assert.equal(queryManifest.sha256, query, 'native query binary and manifest disagree');
  assert.equal(queryManifest.source, hashFile(path.join(root, 'packages/core/native/local-query.rs')),
    'build the native query worker for this source before registering');
  const modules = queryManifest.modules ?? {};
  for (const [module, expected] of Object.entries(modules)) {
    assert(/^native\/[a-z0-9-]+\.rs$/.test(module) && digest(expected), 'invalid native module pin');
    assert.equal(hashFile(path.join(root, 'packages/core', module)), expected, 'stale native module: ' + module);
  }
  execFileSync(process.execPath, ['scripts/build-local-query.mjs', '--verify', process.arch], {
    cwd: root, env: controlledEnv, stdio: ['ignore', 'ignore', 'pipe'],
  });
  const files = [path.join(queryRoot, 'manifest.json')];
  for (const dir of [path.join(root, 'packages/language-runtime/assets/semantic-engine'), path.join(nativeRoot, 'semantic-engine')]) {
    if (fs.existsSync(dir)) for (const name of fs.readdirSync(dir).sort()) files.push(path.join(dir, name));
  }
  // The smoke uses the workspace's installed dependencies and pins their
  // lockfile plus the runtime files it directly invokes. This is not npm
  // packaging qualification or an attestation of a reproducible build.
  const runtime = getSatoriRuntimeIdentity(root, runtimeRoots);
  return {
    root, head: git('rev-parse', 'HEAD'), workingSource: source.cli,
    runtime: runtime.sha256,
    runtimeRoots: Object.fromEntries(runtime.roots.map(row => [row.relativeRoot, row.sha256])),
    lockfile: hashFile(path.join(root, 'pnpm-lock.yaml')), query,
    artifacts: Object.fromEntries(files.map(file => [path.relative(root, file), hashFile(file)])),
  };
}

export function checkRecordedBuilds(builds, readBuild = identity) {
  for (const arm of arms) {
    const recorded = builds[arm];
    assert(digest(recorded?.runtimeRoots?.[cliDist]), arm + ' is missing its recorded CLI build witness');
    const actual = readBuild(recorded.root);
    assert.equal(actual.runtimeRoots[cliDist], recorded.runtimeRoots[cliDist],
      arm + ' CLI dist changed since registration');
    assert.deepEqual(actual, recorded, arm + ' build or source changed since registration');
  }
}

export function checkEvidence(contracts, verifications, trials = []) {
  assert.deepEqual(verifications.map(v => v.arm), arms, 'both verification arms are required');
  const keys = ['before', 'after', 'ordering', 'initial', 'synced'];
  for (const { evidence, checks, outcomes } of verifications) {
    assert(outcomes && typeof outcomes === 'object' && !Array.isArray(outcomes), 'missing independent observations');
    assert.deepEqual(checks, checkNames, 'incomplete independent correctness checks');
    assert.deepEqual(Object.keys(evidence), keys, 'incomplete output evidence');
    for (const key of keys.slice(0, 3)) assert(Array.isArray(evidence[key]), 'missing ordered hits: ' + key);
    for (const key of keys.slice(3)) {
      assert(positive(evidence[key]?.chunks), 'missing publication: ' + key);
      for (const id of ['symbols', 'edges', 'symbolOffsets', 'edgeOffsets', 'claims', 'directory', 'graph']) {
        assert(digest(evidence[key][id]), 'missing pack evidence: ' + key + '.' + id);
      }
    }
  }
  const [baseline, candidate] = verifications;
  const evidenceId = key => 'evidence/' + key;
  const observe = ({ outcomes, evidence }) => {
    const entries = Object.entries(outcomes);
    assert(entries.every(([id]) => !id.startsWith('evidence/')), 'outcome cannot shadow the recorded evidence');
    for (const [id, observed] of Object.entries(searchOutcomes(evidence))) {
      if (!Object.hasOwn(outcomes, id)) continue;
      assert(isDeepStrictEqual(outcomes[id], observed), `search outcome differs from recorded ordered results: ${id}`);
    }
    for (const key of keys) if (contracts.some(spec => spec.id === evidenceId(key))) {
      entries.push([evidenceId(key), evidence[key]]);
    }
    return Object.fromEntries(entries);
  };
  const classifications = checkOutcomes(contracts, observe(baseline), observe(candidate));
  for (const key of keys) {
    // Only a contract binding this exact evidence value can authorize drift
    // in it. Passing a small behavioral projection alone does not waive parity.
    const correction = classifications.some(row => row.id === evidenceId(key) && row.classification === 'approved-correction');
    assert(correction || isDeepStrictEqual(candidate.evidence[key], baseline.evidence[key]),
      `correctness differs: candidate preflight / ${key}`);
  }
  for (const row of trials) {
    const control = verifications.find(v => v.arm === row.arm);
    assert(control, 'unknown measurement arm');
    const { [cliCase]: _, ...measuredOutcomes } = control.outcomes;
    assert(isDeepStrictEqual(row.outcomes, measuredOutcomes), `${row.arm} ${row.pair} outcome changed during measurement`);
    for (const key of keys) {
      assert(isDeepStrictEqual(row.evidence?.[key], control.evidence[key]), `correctness differs: ${row.arm} ${row.pair} / ${key}`);
    }
  }
  return classifications;
}

function pairedOrder(pairs) {
  return Array.from({ length: pairs }, (_, i) => (i % 2 ? [...arms].reverse() : arms)
    .map(arm => ({ arm, pair: i + 1 }))).flat();
}

export function assess(registration, verification, trials) {
  const outcomes = checkEvidence(registration.contracts, verification, trials);
  observationEnvironment(registration.observation);
  checkObservationPath(registration.observation, [...verification, ...trials]);
  assert(Number.isSafeInteger(registration.pairs) && registration.pairs >= 1 && registration.pairs <= 5);
  if (outcomes.some(row => row.classification === 'approved-correction')) {
    assert.equal(trials.length, 0, 'do not compare timings on unequal intended outcomes');
    return { correctness: 'pass', outcomes, performance: 'correction-only-no-timing-comparison', metrics: null };
  }
  assert.deepEqual(trials.map(({ arm, pair }) => ({ arm, pair })), pairedOrder(registration.pairs),
    'missing, duplicate or out-of-order matched runs');
  for (const { measures, memory, load } of trials) {
    assert(measures && measures.warmMs?.length === fixture.warmRepetitions && measures.warmMs.every(positive),
      'missing warm queries');
    assert(metrics.filter(name => name !== 'warmMs').every(name => positive(measures[name])), 'missing timing evidence');
    assert(memory?.intervalMs === sampleIntervalMs && memory.lostSamples === 0 && memory.errors?.length === 0
      && memory.samples?.length >= 2
      && memory.samples.every(sample => sample.complete && sample.processes > 0 && positive(sample.pssMiB)),
    'incomplete or unreadable process memory samples');
    assert(Array.isArray(load) && load.length === 2
      && load.every(value => Number.isFinite(value) && value >= 0 && value <= registration.maxLoad),
    'host load exceeded the registered cap; repeat on a quieter machine');
  }
  const perArm = Object.fromEntries(arms.map(arm => {
    const rows = trials.filter(row => row.arm === arm);
    const values = key => rows.map(row => row.measures[key]);
    return [arm, {
      startupMs: median(values('startupMs')), createMs: median(values('createMs')),
      editToAnswerMs: median(values('editToAnswerMs')), warmP95Ms: median(values('warmMs').map(v => quantile(v, 0.95))),
      queriesPerSecond: median(values('queriesPerSecond')),
      observedPeakPssMiB: median(rows.map(row => Math.max(...row.memory.samples.map(sample => sample.pssMiB)))),
    }];
  }));
  const { baseline, candidate } = perArm;
  const control = registration.observation === 'legacy'
    && ['runtime', 'query'].every(key => registration.builds.baseline[key] === registration.builds.candidate[key])
    && isDeepStrictEqual(registration.builds.baseline.artifacts, registration.builds.candidate.artifacts);
  const editTimes = arm => trials.filter(row => row.arm === arm).map(row => row.measures.editToAnswerMs);
  const gain = registration.pairs >= 3 && Math.max(...editTimes('candidate')) < Math.min(...editTimes('baseline'));
  const guardrails = ['startupMs', 'createMs', 'warmP95Ms', 'observedPeakPssMiB'].every(key => candidate[key] <= baseline[key])
    && candidate.queriesPerSecond >= baseline.queriesPerSecond;
  return {
    correctness: 'pass', outcomes,
    performance: control ? 'same-build-control' : registration.pairs < 3 ? 'insufficient-pairs'
      : gain && guardrails ? 'candidate-for-broader-qualification' : 'no-clear-gain-without-regression',
    metrics: perArm,
  };
}

async function runTrial({ root, workspace, state, mode, env }) {
  const loadStart = os.loadavg()[0];
  const started = performance.now();
  let result, error, startupMs, stderr = '', phase = 'launch';
  const ledger = mode === 'measure' ? new LinuxProcessLedger() : null;
  const fused = nativeObservationCounter();
  const child = fork(worker, [root, workspace, state, mode], {
    cwd: root, execArgv: [], detached: true, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    env: { ...controlledEnv, ...env, HOME: state, TMPDIR: path.dirname(state), SATORI_STATE_ROOT: state },
  });
  const stop = () => {
    if (!child.pid) return;
    try { process.kill(-child.pid, 'SIGKILL'); } catch (err) { if (err.code !== 'ESRCH') throw err; }
  };
  const timeout = setTimeout(() => { error = 'trial exceeded the registered time limit'; stop(); }, timeoutMs);
  const closed = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
  child.once('error', err => { error = err.message; });
  child.stderr.setEncoding('utf8').on('data', chunk => {
    stderr = (stderr + chunk).slice(-4096);
    fused.write(chunk);
  });
  let sampler;
  let measuredMemory;
  try {
    if (ledger && child.pid) {
      ledger.addRoot(child.pid, 'slice-driver');
      sampler = startBufferedSampling(ledger, () => phase, { intervalMs: sampleIntervalMs, maxSamples: 256 });
    }
    child.on('message', msg => {
      if (msg.phase === 'ready') startupMs = performance.now() - started;
      if (msg.phase === 'timing-complete' && sampler) measuredMemory = sampler.stop();
      if (msg.phase) phase = msg.phase;
      if (msg.error) error = msg.error;
      if (msg.result) result = msg.result;
    });
    const exit = await closed;
    if (error || exit.code !== 0 || !result) throw Error(error ?? `worker stopped in ${phase} before a complete receipt: ${JSON.stringify(exit)} ${stderr}`);
    const nativeBatches = fused.count();
    if (!sampler) return { ...result, nativeBatches };
    assert(measuredMemory, 'worker did not mark an end to measured work');
    const sample = measuredMemory;
    return {
      evidence: result.evidence, outcomes: result.outcomes, nativeBatches,
      measures: { startupMs, ...result.metrics },
      memory: {
        intervalMs: sample.intervalMs, lostSamples: sample.lostSamples,
        samples: sample.samples.map(({ phase, elapsedMs, pssMiB, complete, processes }) =>
          ({ phase, elapsedMs, pssMiB, complete, processes: processes.length })),
        errors: [...sample.errors, ...sample.samples.flatMap(row => row.errors)],
      },
      load: [loadStart, os.loadavg()[0]],
    };
  } finally {
    clearTimeout(timeout);
    sampler?.stop();
    if (child.pid && !processGroupGone(child.pid)) {
      stop();
      for (let i = 0; i < 20 && !processGroupGone(child.pid); i++) await sleep(20);
      if (!processGroupGone(child.pid) && ledger?.remaining().length) throw Error('trial processes did not exit');
    }
  }
}

async function run({ baseline, candidate, pairs, out, observation = 'legacy' }) {
  const armEnvironment = observationEnvironment(observation);
  assert(process.platform === 'linux' && ['x64', 'arm64'].includes(process.arch), 'requires Linux x64/ARM64 (WSL is fine)');
  const baselineBuild = identity(baseline);
  const builds = { baseline: baselineBuild, candidate: baseline === candidate ? baselineBuild : identity(candidate) };
  assert.equal(builds.baseline.lockfile, builds.candidate.lockfile, 'dependency lockfiles differ');
  for (const root of [baseline, candidate]) assert(out !== root && !out.startsWith(root + '/'), 'write receipts outside both checkouts');
  const registration = { schema, pairs, host: host(), harness: harness(), cache: statePolicy,
    maxLoad: os.availableParallelism(), builds, environment: controlledEnv, sampleIntervalMs, timeoutMs,
    contracts: outcomeContracts, observation, armEnvironment };
  fs.mkdirSync(out, { mode: 0o700 });
  writeJson(path.join(out, 'registration.json'), registration);
  const receipt = { schema, registrationSha256: hashJson(registration), verification: [], trials: [] };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-slice-gate-'));
  const trial = ({ arm, pair }, mode) => runTrial({
    root: builds[arm].root, workspace: path.join(dir, 'repo'),
    state: path.join(dir, [mode, arm, pair].join('-')), mode, env: armEnvironment[arm],
  });
  const checkFrozen = () => {
    assert.deepEqual(harness(), registration.harness, 'fixture or evaluator changed');
    assert.deepEqual(host(), registration.host, 'host changed');
    checkRecordedBuilds(builds);
  };
  try {
    for (const arm of arms) receipt.verification.push({ arm, ...await trial({ arm }, 'verify') });
    const outcomes = checkEvidence(registration.contracts, receipt.verification);
    checkObservationPath(observation, receipt.verification);
    checkFrozen();
    if (!outcomes.some(row => row.classification === 'approved-correction')) {
      for (const pair of pairedOrder(pairs)) {
        const observed = { ...pair, ...await trial(pair, 'measure') };
        receipt.trials.push(observed);
        checkEvidence(registration.contracts, receipt.verification, [observed]); // stop on any drift
        checkObservationPath(observation, [observed]);
      }
    }
    checkFrozen();
    receipt.verdict = assess(registration, receipt.verification, receipt.trials);
    receipt.status = 'complete';
  } catch (error) {
    receipt.status = 'blocked';
    receipt.error = error.message;
    if (error.cause) receipt.cause = String(error.cause);
    process.exitCode = 1;
  } finally {
    writeJson(path.join(out, 'receipt.json'), receipt);
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log(JSON.stringify({ out, status: receipt.status, ...receipt.verdict, error: receipt.error }));
}

function review(out) {
  const registration = readJson(path.join(out, 'registration.json'));
  const receipt = readJson(path.join(out, 'receipt.json'));
  assert.equal(registration.schema, schema, 'unknown registration schema');
  assert.equal(receipt.schema, schema, 'unknown receipt schema');
  assert.equal(receipt.registrationSha256, hashJson(registration), 'registration and receipt do not match');
  assert.deepEqual(registration.harness, harness(), 'fixture or evaluator changed since the run; keep the matching checkout to review');
  assert.deepEqual(registration.contracts, outcomeContracts, 'registered outcome contract changed');
  assert.deepEqual(registration.environment, controlledEnv, 'registered environment changed');
  assert.deepEqual(registration.armEnvironment, observationEnvironment(registration.observation), 'registered treatment changed');
  assert.equal(receipt.status, 'complete', receipt.error ?? 'incomplete run');
  checkRecordedBuilds(registration.builds);
  const verdict = assess(registration, receipt.verification, receipt.trials);
  assert.deepEqual(verdict, receipt.verdict, 'saved verdict does not match saved evidence');
  console.log(JSON.stringify({ out, ...verdict }));
}

function parse(argv) {
  const allowed = ['--baseline', '--candidate', '--pairs', '--out', '--observation'];
  assert(argv.length % 2 === 0, 'flags require values');
  const options = {};
  for (let i = 0; i < argv.length; i += 2) {
    const [key, value] = argv.slice(i, i + 2);
    assert(allowed.includes(key) && !(key in options) && value && !value.startsWith('--'), 'invalid or repeated flag: ' + key);
    options[key] = value;
  }
  assert(options['--out'], '--out is required');
  return options;
}

if (process.argv[1] && path.resolve(process.argv[1]) === entry) {
  try {
    const [mode, ...args] = process.argv.slice(2);
    if (mode === 'help' || mode === '--help') {
      console.log('slice-gate.mjs smoke --out NEW_DIR [--baseline CHECKOUT] | run --baseline CHECKOUT --candidate CHECKOUT --out NEW_DIR [--pairs 3] [--observation legacy|native] | review --out DIR');
    } else {
      const options = parse(args);
      const rawOut = path.resolve(options['--out']);
      const out = path.join(fs.realpathSync(path.dirname(rawOut)), path.basename(rawOut));
      if (mode === 'review') {
        assert.equal(Object.keys(options).length, 1, 'review accepts only --out');
        review(out);
      } else if (mode === 'smoke') {
        assert(Object.keys(options).every(key => key === '--out' || key === '--baseline'), 'smoke accepts --out and --baseline');
        const root = fs.realpathSync(options['--baseline'] ?? path.resolve(import.meta.dirname, '../..'));
        await run({ baseline: root, candidate: root, pairs: 1, out });
      } else {
        assert(mode === 'run' && options['--baseline'] && options['--candidate'], 'run requires --baseline and --candidate');
        const pairs = Number(options['--pairs'] ?? '3');
        assert(Number.isSafeInteger(pairs) && pairs >= 3 && pairs <= 5, '--pairs must be 3 to 5');
        await run({ baseline: fs.realpathSync(options['--baseline']), candidate: fs.realpathSync(options['--candidate']),
          pairs, out, observation: options['--observation'] });
      }
    }
  } catch (err) {
    console.error('Satori slice gate blocked: ' + err.message);
    process.exitCode = 1;
  }
}
