import test from 'node:test';
import assert from 'node:assert/strict';
import { compareConcurrency } from './contracts.mjs';
import { createRegistration, validateRegistration } from './workload.mjs';

const treatment = {
  kind: 'native-engine-single-session-v1',
  baseline: 'adaptive',
  candidate: { encoderSessions: 1, intraOpThreads: { maximum: 4, basis: 'observed-engine-affinity-cpus' } },
  invariantFields: ['profileId', 'profileDigest', 'modelRevision'],
};
const model = { profileId: 'unchanged-profile', profileDigest: 'a'.repeat(64), modelRevision: 'unchanged-model' };
const request = { ok: true, ranked: true, elapsedMs: 100 };
function trial(pair, { candidate = false, cpus = 8 } = {}) {
  const plan = { encoderSessions: candidate ? 1 : 4, intraOpThreads: candidate ? Math.min(4, cpus) : 2, ...model };
  return {
    pair, scenario: 'three', workloadDigest: 'fixture',
    host: { platform: 'linux', architecture: 'x64', kernel: 'kernel', node: 'version', cpu: 'cpu', availableParallelism: cpus },
    engineHistory: [{ pid: 100, epoch: 1, bootId: 'boot', processStartTime: '123' }],
    inferencePlans: [plan], planReceipt: { rows: [{ ...plan, enginePid: 100, workerPid: 200, sequence: 1 }] },
    samples: [{ processes: [{ pid: 100, startTime: '123', bootId: 'boot', role: 'engine', affinityCpuCount: cpus }] }],
    concurrentWaves: [{ id: 'wave-1', elapsedMs: 100, requests: ['a', 'b', 'c'].map(caseId => ({ caseId, ...request })) }],
  };
}
function pairSet(cpus = 8) {
  return {
    baseline: [1, 2, 3].map(pair => trial(pair, { cpus })),
    candidate: [1, 2, 3].map(pair => trial(pair, { candidate: true, cpus })),
    registration: {
      workloadDigest: 'fixture', concurrentWaves: 1,
      workload: { concurrency: [{ id: 'wave-1', cases: ['a', 'b', 'c'] }] },
      inferencePlanTreatment: structuredClone(treatment),
    },
  };
}

test('the exact declared plan admits observed 1, 2, 3 and at least 4 CPU affinity without changing latency gates', () => {
  for (const cpus of [1, 2, 3, 4, 8, 16]) {
    const input = pairSet(cpus);
    assert.equal(compareConcurrency(input).passed, true);
    input.candidate[1].concurrentWaves[0].elapsedMs = 101;
    input.candidate[2].concurrentWaves[0].elapsedMs = 101;
    assert.equal(compareConcurrency(input).passed, false, 'the exact same no-regression threshold remains in force');
  }
});

test('a declaration never permits a different profile, profile digest or model revision', () => {
  for (const field of treatment.invariantFields) {
    const input = pairSet();
    input.candidate[1].inferencePlans[0][field] = field === 'profileDigest' ? 'b'.repeat(64) : 'changed';
    input.candidate[1].planReceipt.rows[0][field] = input.candidate[1].inferencePlans[0][field];
    assert.equal(compareConcurrency(input).passed, false, field);
  }
});

test('unknown strings and broadened treatment declarations are rejected before results', () => {
  for (const declaration of ['explicit frozen treatment', true, { ...treatment, candidate: { encoderSessions: 2 } }]) {
    const input = pairSet();
    input.registration.inferencePlanTreatment = declaration;
    assert.equal(compareConcurrency(input).passed, false);
    assert.throws(() => createRegistration({ inferencePlanTreatment: declaration }), /treatment/i);
  }
  const registered = createRegistration({ inferencePlanTreatment: treatment });
  assert.strictEqual(validateRegistration(registered), registered);
  registered.inferencePlanTreatment = 'arbitrary waiver';
  assert.throws(() => validateRegistration(registered), /treatment/i);
});

test('candidate sessions and threads must match every attested initialization, including later wake epochs', () => {
  for (const plan of [{ encoderSessions: 2, intraOpThreads: 4 }, { encoderSessions: 1, intraOpThreads: 8 }]) {
    const input = pairSet();
    const bad = { ...input.candidate[2].inferencePlans[0], ...plan };
    input.candidate[2].inferencePlans = [bad];
    input.candidate[2].planReceipt.rows[0] = { ...input.candidate[2].planReceipt.rows[0], ...bad };
    assert.equal(compareConcurrency(input).passed, false);
  }
  const wake = pairSet(2);
  const badWake = { ...wake.candidate[0].planReceipt.rows[0], enginePid: 101, workerPid: 201, intraOpThreads: 4 };
  wake.candidate[0].engineHistory.push({ pid: 101, epoch: 2, bootId: 'boot', processStartTime: '124' });
  wake.candidate[0].planReceipt.rows.push(badWake);
  wake.candidate[0].samples.push({ processes: [{ pid: 101, startTime: '124', bootId: 'boot', role: 'engine', affinityCpuCount: 2 }] });
  assert.equal(compareConcurrency(wake).passed, false);
});

test('the candidate engine affinity must be observed with one stable process birth and CPU count', () => {
  const missing = pairSet();
  missing.candidate[0].samples = [];
  assert.equal(compareConcurrency(missing).passed, false);
  const wrongRole = pairSet();
  wrongRole.candidate[0].samples[0].processes[0].role = 'broker';
  assert.equal(compareConcurrency(wrongRole).passed, false);
  for (const change of [{ startTime: 'reused' }, { affinityCpuCount: 2 }, { affinityCpuCount: 0 }]) {
    const input = pairSet();
    input.candidate[0].samples.push({ processes: [{ ...input.candidate[0].samples[0].processes[0], ...change }] });
    assert.equal(compareConcurrency(input).passed, false);
  }
});

test('wake samples captured before engine discovery need the same attested process birth', () => {
  const input = pairSet();
  const candidate = input.candidate[0];
  const process = candidate.samples[0].processes[0];
  process.role = 'other';
  candidate.engineHistory = [];
  assert.equal(compareConcurrency(input).passed, false);
  candidate.engineHistory = [{ pid: process.pid, epoch: 1, bootId: process.bootId, processStartTime: process.startTime }];
  assert.equal(compareConcurrency(input).passed, true);
  candidate.engineHistory[0].processStartTime = '124';
  assert.equal(compareConcurrency(input).passed, false);
});

test('normalized plans cannot hide a contradictory or missing actual initialization receipt', () => {
  const hidden = pairSet();
  hidden.candidate[0].planReceipt.rows[0].encoderSessions = 2;
  assert.equal(compareConcurrency(hidden).passed, false);
  const absent = pairSet();
  absent.candidate[0].planReceipt.rows = [];
  assert.equal(compareConcurrency(absent).passed, false);
});

test('without a declaration the original exact plan matching rule still applies', () => {
  const input = pairSet();
  input.registration.inferencePlanTreatment = null;
  assert.equal(compareConcurrency(input).passed, false);
  input.candidate = structuredClone(input.baseline);
  assert.equal(compareConcurrency(input).passed, true);
  delete input.candidate[0].inferencePlans[0].modelRevision;
  assert.equal(compareConcurrency(input).passed, false);
});
