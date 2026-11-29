import test from 'node:test';
import assert from 'node:assert/strict';
import { createRegistration } from './workload.mjs';
import { assessWorkerProbe, exactProviderOutput, validateProbeCorpus, workerProbeWorkload } from './lateon-probe-contracts.mjs';

const registration = createRegistration();
function corpus() {
  return {
    schemaVersion: 1, workloadDigest: registration.workloadDigest,
    cases: registration.workload.repos.flatMap((repo) => repo.queries.map((query) => ({
      key: repo.name + '/' + query.id, repo: repo.name, id: query.id, query: query.query,
      documents: ['current v6 document'], identities: ['candidate'],
      capturedResult: [{ index: 0, relevanceScore: 1 }],
    }))),
  };
}
function trial(arm, pair) {
  const source = corpus();
  const workload = workerProbeWorkload(source, registration);
  const requests = [];
  const waves = [];
  const add = (phase, input) => requests.push({
    phase, key: input.key, ok: true, outputEqual: true, elapsedMs: 10,
  });
  for (const [phase, inputs] of [['cold-wave', workload.coldWaves], ['warm-wave', workload.warmWaves]]) {
    for (const input of inputs) {
      input.cases.forEach((row) => add(phase, row));
      waves.push({ phase, id: input.id, elapsedMs: 20 });
    }
  }
  workload.remainingCold.forEach((row) => add('remaining-cold', row));
  workload.warmCases.forEach((row) => add('warm', row));
  const selectedPlan = { encoderSessions: arm === 'adaptive' ? 4 : 1, intraOpThreads: arm === 'adaptive' ? 2 : 4 };
  const sample = { complete: true, phase: 'retained-active', pssMiB: 200, swapPssMiB: 0 };
  return { arm, pair, selectedPlan, actualPlans: [{ ...selectedPlan }], requests, waves,
    completed: true, samples: [sample], retained: sample, readyMs: 1000,
    remainingProcesses: [], samplingErrors: [], lostSamples: 0 };
}
function trials() {
  return [1, 2, 3].flatMap((pair) => ['adaptive', 'single-session'].map((arm) => trial(arm, pair)));
}

test('worker probe freezes all45 current inputs and uses27 cold-wave plus18 remaining cases', () => {
  const value = corpus();
  assert.equal(validateProbeCorpus(value, registration), value);
  const workload = workerProbeWorkload(value, registration);
  assert.equal(workload.coldWaves.length, 9);
  assert.equal(workload.remainingCold.length, 18);
  assert.equal(new Set([...workload.coldWaves.flatMap((wave) => wave.cases), ...workload.remainingCold].map((row) => row.key)).size, 45);
  const reordered = structuredClone(value);
  reordered.cases.reverse();
  assert.throws(() => validateProbeCorpus(reordered, registration), /order or membership/);
  value.cases[0].documents = Array.from({ length: 25 }, () => 'document');
  assert.throws(() => validateProbeCorpus(value, registration), /Malformed/);
});

test('score parity rejects tiny numeric changes, changed order, incomplete or duplicate output', () => {
  const result = [{ index: 0, relevanceScore: 0.5 }, { index: 1, relevanceScore: 0.2 }];
  assert.equal(exactProviderOutput(result, structuredClone(result), 2), true);
  assert.equal(exactProviderOutput([{ index: 0, relevanceScore: 0.5 + Number.EPSILON }, result[1]], result, 2), false);
  assert.equal(exactProviderOutput([...result].reverse(), result, 2), false);
  assert.equal(exactProviderOutput([result[0]], result, 2), false);
  assert.equal(exactProviderOutput([result[0], result[0]], result, 2), false);
});

test('worker gate requires three exact pairs and a complete bounded workload in every arm', () => {
  assert.equal(assessWorkerProbe(trials(), registration).passed, true);
  const incomplete = trials();
  incomplete[0].requests.pop();
  assert.equal(assessWorkerProbe(incomplete, registration).passed, false);
  const duplicate = trials();
  const warm = duplicate[0].requests.filter((row) => row.phase === 'warm');
  warm[0].key = warm[1].key;
  assert.ok(assessWorkerProbe(duplicate, registration).failures.some((row) => row.code === 'case_identity_changed'));
  assert.equal(assessWorkerProbe(trials().slice(1), registration).passed, false);
});

test('retained235MiB is per trial and cannot be rescued by a low median or missing memory evidence', () => {
  const value = trials();
  value.find((row) => row.arm === 'single-session' && row.pair === 2).retained = {
    complete: true, pssMiB: 235.001, swapPssMiB: 0,
  };
  assert.ok(assessWorkerProbe(value, registration).failures.some((row) => row.code === 'retained_worker_over235MiB'));
  const missing = trials();
  missing[1].samples[0].complete = false;
  assert.equal(assessWorkerProbe(missing, registration).passed, false);
});

test('both cold and warm median per-trial p95 concurrency metrics use zero tolerance', () => {
  const value = trials();
  for (const row of value.filter((entry) => entry.arm === 'single-session')) {
    row.waves.filter((wave) => wave.phase === 'cold-wave').forEach((wave) => { wave.elapsedMs = 20.001; });
  }
  const result = assessWorkerProbe(value, registration);
  assert.equal(result.passed, false);
  assert.ok(result.failures.some((row) => row.code === 'concurrency_regression' && row.details === 'coldWaves'));
});

test('a wrong actual plan, live child, or mismatched scores cannot certify a treatment', () => {
  for (const alter of [
    (row) => { row.actualPlans[0].encoderSessions = 8; },
    (row) => { row.remainingProcesses.push({ pid: 123 }); },
    (row) => { row.requests[0].outputEqual = false; },
  ]) {
    const value = trials();
    alter(value[1]);
    assert.equal(assessWorkerProbe(value, registration).passed, false);
  }
});
