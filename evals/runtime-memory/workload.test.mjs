import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRegistration, registerToFile, validateRegistration } from './workload.mjs';
import { validateRunConfig } from './runner-support.mjs';

test('registration fixes the unchanged 15/45 clean cases and nine three-client waves before measurement', () => {
  const registration = createRegistration();
  assert.equal(registration.cleanCaseIds.single.length, 15);
  assert.equal(registration.cleanCaseIds.three.length, 45);
  assert.equal(registration.workload.concurrency.length, 9);
  assert.ok(registration.workload.concurrency.every((wave) => wave.cases.length === 3));
  assert.equal(registration.idleObservationMs, 130000);
  assert.strictEqual(validateRegistration(registration), registration);
});

test('registration refuses a changed workload or a post hoc timing relaxation', () => {
  const changed = createRegistration();
  changed.workload.repos[0].queries[0].query += ' changed';
  assert.throws(() => validateRegistration(changed), /changed/);
  const relaxed = createRegistration();
  relaxed.idleObservationMs = 200000;
  assert.throws(() => validateRegistration(relaxed), /changed/);
});

test('registration files are create-only', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-memory-registration-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'registration.json');
  registerToFile(file);
  const before = fs.readFileSync(file);
  assert.throws(() => registerToFile(file), { code: 'EEXIST' });
  assert.deepEqual(fs.readFileSync(file), before);
});

test('registration CLI freezes the exact native worker declaration without changing the workload', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-memory-native-worker-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const script = fileURLToPath(new URL('./workload.mjs', import.meta.url));
  const file = path.join(root, 'registration.json');
  const declaration = {
    kind: 'native-worker-single-session-v1', baseline: 'adaptive',
    candidate: {
      encoderSessions: 1, intraOpThreads: 1,
      concurrentCallers: { maximum: 4, basis: 'observed-engine-affinity-cpus' },
      cpuMemArena: true, affinityCpuCount: 'observed-engine-affinity-cpus',
    },
    invariantFields: ['profileId', 'profileDigest', 'modelRevision'],
  };
  const run = (kind) => spawnSync(process.execPath, [
    script, '--out', file, '--inference-plan-treatment', kind, '--seed-condition', 'valid',
  ], { encoding: 'utf8' });
  assert.equal(run('unregistered').status, 1);
  assert.equal(fs.existsSync(file), false);
  const generated = run(declaration.kind);
  assert.equal(generated.status, 0, generated.stderr);
  const registration = validateRegistration(JSON.parse(fs.readFileSync(file, 'utf8')));
  const historical = createRegistration();
  assert.deepEqual(registration.inferencePlanTreatment, declaration);
  assert.equal(registration.workloadDigest, historical.workloadDigest);
  assert.equal(registration.acceptanceSha256, historical.acceptanceSha256);
  registration.inferencePlanTreatment.candidate.concurrentCallers.maximum = 8;
  assert.throws(() => validateRegistration(registration), /treatment/i);
});

test('run admission requires frozen workspace/artifact identities and refuses reused output', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-memory-config-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const registration = createRegistration();
  const output = path.join(root, 'new-run');
  const config = {
    arm: 'baseline', scenario: 'single', pair: 1, launcherPath: '/installed/satori-mcp.js',
    sdkPackageJson: '/repo/packages/mcp/package.json',
    artifacts: [{ path: '/installed/dist/index.js', sha256: 'a'.repeat(64) }],
    workspaces: { trufflehog: { path: '/repo/trufflehog', sourceHead: 'b'.repeat(40), seedStateRoot: '/task/index-seed' } },
  };
  assert.deepEqual(validateRunConfig(config, registration, output), ['trufflehog']);
  assert.throws(() => validateRunConfig({ ...config, arm: 'candidate' }, registration, output), /native executable/);
  assert.throws(() => validateRunConfig({ ...config, artifacts: [] }, registration, output), /inventory/);
  fs.mkdirSync(output);
  assert.throws(() => validateRunConfig(config, registration, output), /reuse/);
});

test('steady state and recovery are registered separately without changing the query workload', () => {
  const steady = createRegistration();
  assert.equal(steady.seedCondition, 'valid');
  for (const seedCondition of ['moved', 'corrupt']) {
    const recovery = createRegistration({ seedCondition });
    assert.equal(validateRegistration(recovery).seedCondition, seedCondition);
    assert.equal(recovery.workloadDigest, steady.workloadDigest);
    assert.equal(recovery.acceptanceSha256, steady.acceptanceSha256);
  }
  assert.throws(() => validateRegistration({ ...steady, seedCondition: 'unknown' }), /seed condition/i);
});

test('a valid seed cannot be silently rebuilt and a recovery must replace the invalid snapshot', async () => {
  const { verifySeedContinuity } = await import('./runner-support.mjs');
  const start = { root: '/workspace', publicationId: 'A', valid: true, witness: 'original' };
  const rebuilt = { ...start, witness: 'replacement' };
  assert.doesNotThrow(() => verifySeedContinuity('valid', [start], [start]));
  assert.throws(() => verifySeedContinuity('valid', [start], [rebuilt]), /witness/);
  for (const condition of ['moved', 'corrupt']) {
    const invalid = { ...start, valid: false };
    assert.doesNotThrow(() => verifySeedContinuity(condition, [invalid], [rebuilt]));
    assert.throws(() => verifySeedContinuity(condition, [invalid], [start]), /witness/);
    assert.throws(() => verifySeedContinuity(condition, [invalid], [{ ...rebuilt, valid: false }]), /invalid/);
    assert.throws(() => verifySeedContinuity(condition, [invalid], [{ ...rebuilt, publicationId: 'B' }]), /publication/);
  }
});
