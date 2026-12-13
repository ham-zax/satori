import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  auditCleanupReferences, inspectParkedAuthorityFiles, readExecutionPlanReceipt, resolvePathReference,
} from './state-evidence.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-memory-state-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('a released mutation terminal receipt is expected, while any lease or lock fails parked proof', (t) => {
  const root = fixture(t);
  const dir = path.join(root, 'runtime', 'mutation-leases');
  fs.mkdirSync(dir, { recursive: true });
  const canonicalRoot = '/workspace/fixture';
  const key = crypto.createHash('sha256').update(canonicalRoot).digest('hex');
  const file = path.join(dir, key + '.json');
  const state = { formatVersion: 'v1', canonicalRoot, generation: 2,
    terminalOperation: { phase: 'completed' } };
  fs.writeFileSync(file, JSON.stringify(state));
  const before = fs.readFileSync(file);
  const good = inspectParkedAuthorityFiles(root);
  assert.equal(good.passed, true);
  assert.equal(good.mutations[0].terminalPhase, 'completed');
  assert.deepEqual(fs.readFileSync(file), before);
  fs.writeFileSync(file, JSON.stringify({ ...state, lease: { pid: 9999 } }));
  assert.ok(inspectParkedAuthorityFiles(root).failures.some((row) => row.code === 'mutation_lease_present'));
  fs.writeFileSync(path.join(dir, key + '.lock'), 'stale or live');
  assert.ok(inspectParkedAuthorityFiles(root).failures.some((row) => row.code === 'mutation_lock_present'));
});

test('remaining runtime owners and unreadable receipts cannot certify lease absence', (t) => {
  const root = fixture(t);
  fs.mkdirSync(path.join(root, 'runtime-owner'));
  const file = path.join(root, 'runtime-owner', 'owners.json');
  fs.writeFileSync(file, JSON.stringify({ formatVersion: 'v1', owners: [{
    ownerId: 'retired-engine', pid: 99, processStartTime: '123', cmd: '--secret=do-not-record',
  }] }));
  const result = inspectParkedAuthorityFiles(root);
  assert.equal(result.passed, false);
  assert.equal(JSON.stringify(result).includes('do-not-record'), false);
  fs.writeFileSync(file, 'broken');
  assert.equal(inspectParkedAuthorityFiles(root).passed, false);
  assert.equal(fs.readFileSync(file, 'utf8'), 'broken');
});

test('actual plan receipt preserves every initialization and extracts comparable plan identities', (t) => {
  const root = fixture(t);
  const file = path.join(root, 'plans.jsonl');
  const plan = { enginePid: 100, workerPid: 101, sequence: 1, encoderSessions: 4, intraOpThreads: 2,
    recordedAtMs: 123, profileId: 'frozen', profileDigest: 'a'.repeat(64), modelRevision: 'rev' };
  fs.writeFileSync(file, JSON.stringify(plan) + '\n'
    + JSON.stringify({ ...plan, workerPid: 102, sequence: 2 }) + '\n', { mode: 0o600 });
  const result = readExecutionPlanReceipt(file);
  assert.equal(result.rows.length, 2);
  assert.equal(result.plans.length, 1);
  assert.equal(result.plans[0].encoderSessions, 4);
  fs.appendFileSync(file, JSON.stringify(plan) + '\n');
  assert.throws(() => readExecutionPlanReceipt(file), /Duplicate/);
});

test('plan receipts reject incomplete frames and unsafe file modes', (t) => {
  const root = fixture(t);
  const file = path.join(root, 'plans.jsonl');
  fs.writeFileSync(file, '{}', { mode: 0o600 });
  assert.throws(() => readExecutionPlanReceipt(file), /incomplete/);
  fs.chmodSync(file, 0o644);
  assert.throws(() => readExecutionPlanReceipt(file), /private/);
});

test('native worker receipts preserve plan evidence and reject partial or malformed fields', (t) => {
  const file = path.join(fixture(t), 'plans.jsonl');
  const plan = {
    encoderSessions: 1, intraOpThreads: 1, profileId: 'frozen', profileDigest: 'a'.repeat(64), modelRevision: 'rev',
    concurrentCallers: 2, cpuMemArena: true, affinityCpuCount: 2,
  };
  const row = { enginePid: 100, workerPid: 101, sequence: 1, recordedAtMs: 123, ...plan };
  const write = (...rows) => fs.writeFileSync(file, rows.map(value => JSON.stringify(value) + '\n').join(''), { mode: 0o600 });
  write(row, { ...row, enginePid: 200, affinityCpuCount: 4 });
  const result = readExecutionPlanReceipt(file);
  assert.deepEqual(result.plans, [plan, { ...plan, affinityCpuCount: 4 }]);
  assert.deepEqual(result.rows[0], row);
  for (const change of [
    { affinityCpuCount: undefined }, { affinityCpuCount: 0 }, { cpuMemArena: 'true' }, { concurrentCallers: 1.5 },
  ]) {
    write({ ...row, ...change });
    assert.throws(() => readExecutionPlanReceipt(file), /Invalid actual execution-plan receipt/);
  }
});

test('cleanup audit follows a dangling model link into a soon-deleted directory', (t) => {
  const root = fixture(t);
  const deleted = path.join(root, 'old-cache');
  const link = path.join(root, 'installed-model');
  fs.symlinkSync(path.join(deleted, 'model'), link);
  const result = auditCleanupReferences([{ label: 'lateonModelPath', path: link }], [deleted]);
  assert.equal(result.passed, false);
  assert.equal(result.references[0].resolvedPath, path.join(deleted, 'model'));
});

test('cleanup root matching respects path boundaries and all ancestor links', (t) => {
  const root = fixture(t);
  const old = path.join(root, 'old');
  const safe = path.join(root, 'old-other', 'model');
  assert.equal(auditCleanupReferences([{ label: 'model', path: safe }], [old]).passed, true);
  const alias = path.join(root, 'alias');
  fs.symlinkSync(old, alias);
  assert.equal(auditCleanupReferences([{ label: 'cache', path: path.join(alias, 'nested', 'file') }], [old]).passed, false);
});

test('cleanup audit fails on symlink cycles instead of treating a missing target as safe', (t) => {
  const root = fixture(t);
  const a = path.join(root, 'a');
  const b = path.join(root, 'b');
  fs.symlinkSync(b, a);
  fs.symlinkSync(a, b);
  assert.throws(() => resolvePathReference(a), /loop/);
  assert.equal(auditCleanupReferences([{ label: 'model', path: a }], [path.join(root, 'old')]).passed, false);
});
