import test from 'node:test';
import assert from 'node:assert/strict';
import { ACCEPTANCE, NATIVE_ENGINE_SINGLE_SESSION_TREATMENT, assessTrial, compareConcurrency, quantile } from './contracts.mjs';

const registration = {
  workloadDigest: 'fixture', cleanCaseIds: { single: ['a', 'b', 'c'], three: ['a', 'b', 'c'] },
  wakesPerTrial: 1, wakeModes: { single: ['single'], three: ['simultaneous'] }, concurrentWaves: 2,
  workload: { concurrency: [0, 1].map(id => ({ id, cases: ['a', 'b', 'c'] })) },
};
const request = (elapsedMs = 400) => ({ ok: true, ranked: true, elapsedMs });
const process = (pid, role, mib) => ({ pid, startTime: '123', bootId: 'boot', role, pssKiB: mib * 1024, executable: '/native/runtime' });
const sample = (phase, mib, extras = {}) => ({
  phase, at: phase, complete: true, errors: [], pssMiB: mib,
  processes: [process(100, phase === 'parked' ? 'broker' : 'engine', mib)], ...extras,
});
function trial(scenario = 'three') {
  const count = ACCEPTANCE.scenarios[scenario].clients;
  const engine = { epoch: 1, pid: 101, bootId: 'boot', processStartTime: '123' };
  return {
    scenario, clients: count, roots: count, sampleIntervalMs: 200, nativeExecutable: '/native/runtime',
    workloadDigest: 'fixture', completed: true, protocolErrors: [], remainingProcesses: [],
    samplingErrors: [], lostSamples: 0,
    samples: [sample('bootstrap', 500), sample('clean', 600), sample('wake', 600),
      sample('parked', 30, { idleElapsedMs: 120_000 })],
    cleanRequests: ['a', 'b', 'c'].map((caseId) => ({ caseId, ...request() })),
    qualification: ['a', 'b', 'c'].map((caseId) => ({ caseId, failed: false, rerankApplied: true, rerankerFailures: 0, rerankerTimeouts: 0 })),
    wakes: [{ cycle: 1, mode: scenario === 'single' ? 'single' : 'simultaneous',
      requests: Array.from({ length: count }, (_, index) => ({ ...request(1900 + index * 600), answerAfterWakeMs: 1900 + index * 600 })), waveMs: 3100 }],
    parkEvidence: [{
      previousEngine: engine, engineIdentityGone: true, engineGroupGone: true, leasesGone: true,
      frontendIdentitiesUnchanged: true,
      status: {
        phase: 'sleeping', engine: null, broker: { pid: 100, bootId: 'boot', processStartTime: '120' },
        bufferedBytes: 0, checkpointCommitted: true, watches: [],
        sessions: Array.from({ length: count }, (_, index) => ({
          sessionId: String(index), clientPending: 0, reversePending: 0, inputBytes: 0, outputBytes: 0, partialBytes: 0,
        })),
        lastHibernate: { epoch: 1, engine, quiesceId: 'q1', exitedAtMs: 123,
          drain: { sessions: count, operations: 0, activeToolCalls: 0, watchParityReady: true } },
      },
    }],
  };
}

test('registration uses whole-process peaks and earliest simultaneous ranked wake answer', () => {
  const result = assessTrial(trial(), registration);
  assert.equal(result.passed, true, JSON.stringify(result.failures));
  assert.equal(result.wakes[0].firstRankedMs, 1900);
  assert.equal(result.wakes[0].requests.maxMs, 3100);
  assert.equal(result.activePeakPssMiB, 600);
});

test('a bootstrap or wake peak above the budget fails even when postburst and idle are low', () => {
  const input = trial();
  input.samples[0] = sample('bootstrap', 751);
  const result = assessTrial(input, registration);
  assert.equal(result.passed, false);
  assert.ok(result.failures.some((failure) => failure.code === 'active_pss_budget'));
});

test('warm p50 is checked for each trial and cannot be rescued by another fast trial', () => {
  const input = trial('single');
  input.cleanRequests.forEach((row) => { row.elapsedMs = 501; });
  assert.ok(assessTrial(input, registration).failures.some((failure) => failure.code === 'warm_query_latency'));
});

test('no missing query, failed wake, missing PSS or duplicate PID can make a gate pass', () => {
  const input = trial();
  input.cleanRequests.pop();
  input.wakes[0].requests[0].ok = false;
  input.samples[1].complete = false;
  input.samples[2].processes.push(input.samples[2].processes[0]);
  const failures = assessTrial(input, registration).failures.map((row) => row.code);
  assert.ok(failures.includes('clean_workload_changed'));
  assert.ok(failures.includes('wake_query_failure'));
  assert.ok(failures.includes('incomplete_process_sample'));
});

test('connected idle requires 120s, native-only residency and completed drain/identity/lease proof', () => {
  const input = trial();
  input.samples[3].idleElapsedMs = 119999;
  input.parkEvidence[0].leasesGone = false;
  input.parkEvidence[0].status.lastHibernate.epoch = 2;
  const failures = assessTrial(input, registration).failures.map((row) => row.code);
  assert.ok(failures.includes('no_connected_120_second_park_samples'));
  assert.ok(failures.includes('park_ownership_not_proved'));
  assert.ok(failures.includes('park_engine_identity_changed'));
  input.samples[3].idleElapsedMs = 120000;
  input.samples[3].processes[0].role = 'potion';
  assert.ok(assessTrial(input, registration).failures.some((row) => row.code === 'non_native_process_while_parked'));
});

function concurrent(pair, latency) {
  return {
    pair, scenario: 'three', workloadDigest: 'fixture',
    host: { platform: 'linux', architecture: 'x64', kernel: 'kernel', node: 'version', cpu: 'cpu', availableParallelism: 4 },
    inferencePlans: [{ encoderSessions: 4, intraOpThreads: 2, profileId: 'fixture', profileDigest: 'a'.repeat(64), modelRevision: 'fixture' }],
    concurrentWaves: [0, 1].map((id) => ({
      id, elapsedMs: latency, requests: ['a', 'b', 'c'].map(caseId => ({ caseId, ...request(latency) })),
    })),
  };
}

test('concurrency compares the median of three per-trial p95 values without a tolerance', () => {
  const baseline = [1, 2, 3].map((pair) => concurrent(pair, 1000));
  const candidate = [1, 2, 3].map((pair) => concurrent(pair, pair === 1 ? 200 : 1001));
  const result = compareConcurrency({ baseline, candidate, registration });
  assert.equal(result.passed, false);
  assert.equal(result.metrics.requests.candidateMedianTrialP95Ms, 1001);
  assert.deepEqual(result.failures.map((row) => row.code), [
    'concurrent_requests_p95_regression', 'concurrent_waves_p95_regression',
  ]);
});

test('an unmatched adaptive plan stays unqualified when a treatment is only an unstructured string', () => {
  const baseline = [1, 2, 3].map((pair) => concurrent(pair, 1000));
  const candidate = [1, 2, 3].map((pair) => concurrent(pair, 900));
  candidate[2].inferencePlans = [{ encoderSessions: 3, intraOpThreads: 4 }];
  assert.equal(compareConcurrency({ baseline, candidate, registration }).passed, false);
  assert.equal(compareConcurrency({
    baseline, candidate, registration: { ...registration, inferencePlanTreatment: 'explicit frozen treatment' },
  }).passed, false);
});

test('concurrency rejects mismatched host identity, wave identity, and ordered cases', () => {
  const baseline = [1, 2, 3].map(pair => concurrent(pair, 1000));
  const candidate = [1, 2, 3].map(pair => concurrent(pair, 900));
  assert.equal(compareConcurrency({ baseline, candidate, registration }).passed, true);
  candidate[0].host.architecture = 'arm64';
  candidate[1].concurrentWaves[0].id = 'unexpected-wave';
  candidate[2].concurrentWaves[0].requests.reverse();
  const result = compareConcurrency({ baseline, candidate, registration });
  assert.equal(result.passed, false);
  assert.deepEqual(result.failures.map(failure => failure.pair), [1, 2, 3]);
});

test('single-root trial acceptance also enforces the declared actual plan and engine affinity', () => {
  const input = trial('single');
  const plan = { encoderSessions: 1, intraOpThreads: 2, profileId: 'fixture',
    profileDigest: 'a'.repeat(64), modelRevision: 'fixture' };
  input.inferencePlans = [plan];
  input.engineHistory = [100, 101].map((pid, index) => ({
    pid, epoch: index + 1, bootId: 'boot', processStartTime: '123',
  }));
  input.samples[2].processes = [process(101, 'engine', 600)];
  input.planReceipt = { rows: [100, 101].map(enginePid => ({ ...plan, enginePid, workerPid: enginePid + 100, sequence: 1 })) };
  for (const sample of input.samples) for (const row of sample.processes) row.affinityCpuCount = 2;
  const declared = { ...registration, inferencePlanTreatment: NATIVE_ENGINE_SINGLE_SESSION_TREATMENT };
  assert.equal(assessTrial(input, declared).passed, true);
  const wakeReceipt = input.planReceipt.rows.pop();
  assert.ok(assessTrial(input, declared).failures.some(row => row.code === 'missing_candidate_engine_initialization_receipt'));
  input.planReceipt.rows.push(wakeReceipt);
  input.inferencePlans[0].intraOpThreads = 4;
  for (const row of input.planReceipt.rows) row.intraOpThreads = 4;
  assert.ok(assessTrial(input, declared).failures.some(row => row.code === 'candidate_execution_plan_not_declared'));
});

test('latency summaries reject empty or nonfinite samples', () => {
  assert.throws(() => quantile([], 0.95), /nonempty/);
  assert.throws(() => quantile([NaN], 0.95), /finite/);
  assert.equal(quantile([1, 2, 3, 4, 5], 0.95), 5);
});

test('snapshot recovery and missing verification cannot qualify as steady state', () => {
  const steady = { ...registration, seedCondition: 'valid' };
  const measured = { ...trial(), arm: 'candidate', seedCondition: 'valid', seedSnapshots: { verified: true } };
  assert.equal(assessTrial(measured, steady).passed, true);
  assert.equal(assessTrial({ ...measured, seedSnapshots: {} }, steady).passed, false);
  for (const seedCondition of ['moved', 'corrupt']) {
    const recovery = { ...measured, seedCondition };
    assert.equal(assessTrial(recovery, steady).passed, false);
    assert.equal(assessTrial(recovery, { ...registration, seedCondition }).passed, false);
  }
});
