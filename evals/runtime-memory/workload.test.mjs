import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
