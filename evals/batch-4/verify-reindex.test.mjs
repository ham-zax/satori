import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { verifyReindex } from './verify-reindex.mjs';

async function replay(t, polls) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'reindex-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const pointer = path.join(dir, 'current.json');
  const publish = publicationId => fs.writeFile(pointer, JSON.stringify({ publicationId }));
  await publish('old');
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const session = {
    async call(tool, { action }) {
      assert.equal(tool, 'manage_index');
      if (action === 'reindex') return { json: { status: 'ok', operation: { id: 'job', phase: 'scanning' } } };
      assert.equal(action, 'status');
      const { ms, active, status = 'ok', phase = 'completed', id = 'job' } = polls.shift();
      now = ms;
      if (active) await publish(active);
      return { json: { status, operation: { id, phase }, publication: { publicationId: 'new' } } };
    },
  };
  return verifyReindex(session, dir, pointer, 'old');
}

test('a writing operation at the old cutoff can publish later', async t => {
  assert.equal(await replay(t, [
    { ms: 39_158, status: 'not_ready', phase: 'writing' },
    { ms: 104_175, active: 'new' },
  ]), 'new');
});

test('completion cannot substitute for publication', async t => {
  await assert.rejects(replay(t, [{ ms: 100 }]), /failed to advance/);
});

test('an unrelated completed operation cannot satisfy the reindex', async t => {
  await assert.rejects(replay(t, [{ ms: 100, id: 'other', active: 'new' }]), /operation changed/);
});

test('a stalled writer times out with the last phase', async t => {
  await assert.rejects(replay(t, [{ ms: 300_000, phase: 'writing' }]), /within 300s.*writing/);
});

test('a different active publication cannot satisfy the completed operation', async t => {
  await assert.rejects(replay(t, [{ ms: 100, active: 'other' }]), /disagree/);
});

test('a failed reindex stops without consuming another poll', async t => {
  await assert.rejects(replay(t, [{ ms: 100, status: 'error', phase: 'failed' }]), { code: 'ERR_ASSERTION' });
});
