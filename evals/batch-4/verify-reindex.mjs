import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { isReadyIndexEnvelope, isTerminalFailureEnvelope } from '../reranker-benchmark/run.mjs';

// A staged navigation directory can exist before the atomic publication switch.
export async function verifyReindex(session, repo, pointerFile, previousId) {
  const currentId = async () => JSON.parse(await readFile(pointerFile, 'utf8')).publicationId;
  assert.equal(await currentId(), previousId, 'Unexpected publication before reindex');
  const request = await session.call('manage_index', { action: 'reindex', path: repo });
  assert.ok(!request.isError && !isTerminalFailureEnvelope(request.json), request.text);
  const id = request.json?.operation?.id;
  assert.ok(id, 'Missing reindex operation ID');

  const deadline = performance.now() + 300_000;
  let phase;
  while (performance.now() < deadline) {
    const timeoutMs = Math.max(1, Math.ceil(deadline - performance.now()));
    const result = await session.call('manage_index', { action: 'status', path: repo }, { timeoutMs });
    const status = result.json;
    assert.ok(!result.isError && !isTerminalFailureEnvelope(status), result.text);
    assert.equal(status?.operation?.id, id, 'Reindex operation changed');
    phase = status.operation.phase;
    if (isReadyIndexEnvelope(status, id)) {
      const active = await currentId();
      assert.ok(active, 'Missing current publication');
      assert.notEqual(active, previousId, 'Reindex after cancellation failed to advance publication');
      assert.equal(active, status.publication?.publicationId, 'Status and current publication disagree');
      return active;
    }
    await delay(Math.min(500, Math.max(0, deadline - performance.now())));
  }
  throw new Error(`Reindex ${id} did not complete within 300s (last phase: ${phase})`);
}
