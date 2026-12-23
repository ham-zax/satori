import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assess, checkRecordedBuilds, nativeObservationCounter } from './slice-gate.mjs';
import { getSatoriRuntimeIdentity } from '../../scripts/satori-runtime-identity.mjs';
import { checkNames, fixture } from './slice-journey.mjs';

const sha = 'a'.repeat(64);
const build = { runtime: 'base', query: sha, artifacts: {} };
const marker = (file, content) => ({ relativePath: file, content, score: 1 });
const pack = Object.fromEntries(['symbols', 'edges', 'symbolOffsets', 'edgeOffsets', 'claims', 'directory', 'graph']
  .map(name => [name, sha]));
const evidence = {
  before: [marker(fixture.editPath, fixture.initial)],
  after: [marker(fixture.editPath, fixture.edited)],
  ordering: [marker('labels.ts', 'first'), marker('notes.ts', 'second')],
  initial: { chunks: 6, ...pack }, synced: { chunks: 6, ...pack },
};

function matched() {
  const registration = { pairs: 3, maxLoad: 10, observation: 'legacy',
    contracts: [{ id: 'fresh', expected: true }],
    builds: { baseline: build, candidate: { ...build, runtime: 'candidate' } } };
  const verification = ['baseline', 'candidate'].map(arm => ({
    arm, checks: checkNames, evidence, outcomes: { fresh: true }, nativeBatches: 0,
  }));
  const trials = ['baseline', 'candidate', 'candidate', 'baseline', 'baseline', 'candidate'].map((arm, i) => ({
    arm, pair: Math.floor(i / 2) + 1, evidence, outcomes: { fresh: true }, nativeBatches: 0,
    measures: { startupMs: 4, createMs: 20, editToAnswerMs: arm === 'baseline' ? 20 : 10,
      warmMs: Array(fixture.warmRepetitions).fill(2), queriesPerSecond: 500 },
    memory: { intervalMs: 100, lostSamples: 0, errors: [], samples: [
      { complete: true, processes: 2, pssMiB: 40 }, { complete: true, processes: 2, pssMiB: 50 },
    ] }, load: [2, 2],
  }));
  return structuredClone({ registration, verification, trials });
}

test('identical output and stable matched gains can advance only to broader qualification', () => {
  const r = matched();
  const result = assess(r.registration, r.verification, r.trials);
  assert.equal(result.correctness, 'pass');
  assert.equal(result.performance, 'candidate-for-broader-qualification');
  assert.equal(result.metrics.candidate.editToAnswerMs, 10);
  r.registration.builds.candidate = r.registration.builds.baseline;
  assert.equal(assess(r.registration, r.verification, r.trials).performance, 'same-build-control');
});

test('an opt-in trial needs treatment evidence in preflight and each timed run, even on the same build', () => {
  const r = matched();
  r.registration.observation = 'native';
  r.registration.builds.candidate = r.registration.builds.baseline;
  const evaluate = () => assess(r.registration, r.verification, r.trials);
  assert.throws(evaluate, /candidate preflight: expected at least 2 successful native observation batches/);
  r.verification[1].nativeBatches = 2;
  for (const row of r.trials.filter(row => row.arm === 'candidate')) row.nativeBatches = 2;
  delete r.trials[2].nativeBatches;
  assert.throws(evaluate, /candidate pair 2: expected at least 2 successful native observation batches/);
  r.trials[2].nativeBatches = 2;
  r.trials[0].nativeBatches = 1;
  assert.throws(evaluate, /baseline pair 1: expected zero native observation batches/);
  r.trials[0].nativeBatches = 0;
  assert.equal(evaluate().performance, 'candidate-for-broader-qualification');
});

test('counts complete successful native observation spans across arbitrary stderr chunks and bounds partial lines', () => {
  const counter = nativeObservationCounter();
  const trace = '[perf] {"span":"sync.native_observation","accepted":true,"ms":0}\n';
  counter.write('x'.repeat(4097));
  counter.write(trace + trace.slice(0, 4));
  assert.equal(counter.count(), 0);
  counter.write(trace.slice(4) + trace.replace('"accepted":true', '"accepted":false'));
  counter.write('[perf] broken JSON\n' + trace.replace('"ms":0', '"ms":null'));
  assert.equal(counter.count(), 1);
  counter.write(trace + trace.slice(0, -1));
  assert.equal(counter.count(), 2);
  counter.write('\n');
  assert.equal(counter.count(), 3);
});

test('negative control: a candidate with unchanged hit set but reversed ranking is rejected before timing', () => {
  const r = matched();
  r.verification[1].evidence = { ...evidence, ordering: [...evidence.ordering].reverse() };
  assert.throws(() => assess(r.registration, r.verification, []), /correctness differs: candidate preflight \/ ordering/);
  r.verification[1].evidence = evidence;
  r.trials[1].evidence = { ...evidence, synced: { ...evidence.synced, directory: 'b'.repeat(64) } };
  assert.throws(() => assess(r.registration, r.verification, r.trials), /correctness differs: candidate 1 \/ synced/);
});

test('synthetic: matching incorrect outcomes stop the real gate before any timed pair', () => {
  const r = matched();
  for (const row of r.verification) row.outcomes.fresh = false;
  assert.throws(() => assess(r.registration, r.verification, []), /baseline violates expected outcome for fresh/);
});

test('synthetic: a registered correction passes correctness only and does not authorize unrelated drift', () => {
  const r = matched();
  const legacy = [marker('other.ts', 'wrong result')];
  r.verification[0].evidence = { ...evidence, after: legacy };
  const assessProof = () => assess(r.registration, r.verification, []);
  assert.throws(assessProof, /correctness differs: candidate preflight \/ after/);
  r.registration.contracts.push({ id: 'evidence/after', expected: evidence.after, correction: {
    evidence: 'Synthetic fixture: the edited source is in helper.ts, not other.ts.',
    legacy,
  } });
  const result = assessProof();
  assert.equal(result.correctness, 'pass');
  assert.equal(result.performance, 'correction-only-no-timing-comparison');
  assert.equal(result.metrics, null);
  assert.equal(result.outcomes[1].classification, 'approved-correction');
  for (const row of r.trials.filter(row => row.arm === 'baseline')) row.evidence = { ...evidence, after: legacy };
  assert.throws(() => assess(r.registration, r.verification, r.trials), /do not compare timings/);
  r.verification[1].evidence = { ...evidence, ordering: [...evidence.ordering].reverse() };
  assert.throws(assessProof, /correctness differs: candidate preflight \/ ordering/);
});

test('missing checks, an incomplete pair or a lost memory sample cannot become a pass', () => {
  const r = matched();
  assert.throws(() => assess(r.registration, r.verification, r.trials.slice(0, -1)), /missing, duplicate or out-of-order/);
  r.trials[0].memory.samples[0].complete = false;
  assert.throws(() => assess(r.registration, r.verification, r.trials), /incomplete or unreadable/);
  r.verification[1].checks = checkNames.slice(0, -1);
  assert.throws(() => assess(r.registration, r.verification, r.trials), /incomplete independent correctness checks/);
});

test('an apparent speedup is not promoted when timings overlap or memory regresses', () => {
  const r = matched();
  r.trials[1].measures.editToAnswerMs = 21;
  assert.equal(assess(r.registration, r.verification, r.trials).performance, 'no-clear-gain-without-regression');
  r.trials[1].measures.editToAnswerMs = 10;
  for (const row of r.trials.filter(row => row.arm === 'candidate')) row.memory.samples[1].pssMiB++;
  assert.equal(assess(r.registration, r.verification, r.trials).performance, 'no-clear-gain-without-regression');
  r.trials[0].load[0] = r.registration.maxLoad + 1;
  assert.throws(() => assess(r.registration, r.verification, r.trials), /host load exceeded/);
});

test('recorded review rejects one changed CLI byte and accepts an exact restoration', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-cli-review-witness-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const runtimeRoots = ['packages/core/dist', 'packages/mcp/dist', 'packages/cli/dist'];
  const readBuild = root => {
    const runtime = getSatoriRuntimeIdentity(root, runtimeRoots);
    return { root, runtime: runtime.sha256,
      runtimeRoots: Object.fromEntries(runtime.roots.map(row => [row.relativeRoot, row.sha256])) };
  };
  for (const arm of ['baseline', 'candidate']) {
    for (const relativeRoot of runtimeRoots) {
      const dist = path.join(dir, arm, relativeRoot);
      fs.mkdirSync(dist, { recursive: true });
      fs.writeFileSync(path.join(dist, 'index.js'), 'export const fingerprint = 1;\n');
    }
  }
  const baseline = path.join(dir, 'baseline');
  const candidate = path.join(dir, 'candidate');
  const builds = { baseline: readBuild(baseline), candidate: readBuild(candidate) };
  const previousDefault = getSatoriRuntimeIdentity(candidate);
  assert.deepEqual(previousDefault.roots.map(row => row.relativeRoot), runtimeRoots.slice(0, 2));
  const review = () => checkRecordedBuilds(builds, readBuild);
  assert.doesNotThrow(review);

  const cli = path.join(candidate, 'packages/cli/dist/index.js');
  const original = fs.readFileSync(cli);
  const changed = Buffer.from(original);
  const at = original.indexOf('1');
  assert(at >= 0);
  changed[at] = '2'.charCodeAt(0);
  try {
    fs.writeFileSync(cli, changed);
    assert.equal(changed.length, original.length);
    assert.equal(changed.reduce((count, byte, i) => count + Number(byte !== original[i]), 0), 1);
    assert.deepEqual(getSatoriRuntimeIdentity(candidate), previousDefault);
    assert.throws(review, /candidate CLI dist changed since registration/);
  } finally {
    fs.writeFileSync(cli, original);
  }
  assert.doesNotThrow(review);
});
