import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  DIAGNOSTIC_MAX_BYTES, NATIVE_CHECKPOINT_MAX_BYTES, NATIVE_OWNED_BUFFER_MAX_BYTES,
  assertInstalledNativeProtocolVersion, parkedTransportFailures, requestDiagnostic, validateDiagnosticResponse,
} from './diagnostics.mjs';

const request = {
  protocolVersion: 1, runtimeIdentityHash: 'a'.repeat(64), challengeNonce: 'b'.repeat(48), command: 'status',
};
const broker = { pid: 100, bootId: 'test-boot', processStartTime: '123' };
function response() {
  return {
    ...request, accepted: true,
    status: {
      phase: 'sleeping', broker, engine: null,
      sessions: [{ sessionId: 'one', clientPending: 0, reversePending: 0, inputBytes: 0,
        outputBytes: 0, partialBytes: 0, ready: false }],
      bufferedBytes: 0, ownedBufferBytes: 4096, checkpointBytes: 10, checkpointCommitted: true, watches: [],
    },
  };
}
async function server(t, output, mode = 0o600) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-memory-diag-test-'));
  const socketPath = path.join(root, 'control.sock');
  const sockets = new Set();
  const listener = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    socket.once('data', (bytes) => {
      const input = JSON.parse(bytes.toString('utf8').trim());
      socket.end(output(input));
    });
  });
  await new Promise((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(socketPath, resolve);
  });
  fs.chmodSync(socketPath, mode);
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => listener.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { socketPath, ...request, expectedBroker: broker, timeoutMs: 500 };
}

test('a diagnostic reply must match its challenge, runtime and broker process identity', () => {
  assert.equal(validateDiagnosticResponse(response(), request, broker).status.phase, 'sleeping');
  assert.throws(() => validateDiagnosticResponse({ ...response(), challengeNonce: 'c'.repeat(48) }, request, broker), /mismatch/);
  assert.throws(() => validateDiagnosticResponse(response(), request, { ...broker, processStartTime: '999' }), /mismatch/);
});

test('installed protocol discovery rejects stale metadata and stale diagnostic replies', () => {
  assert.doesNotThrow(() => assertInstalledNativeProtocolVersion({ nativeProtocolVersion: 2 }, 2));
  for (const metadata of [{ nativeProtocolVersion: 1 }, {}, null]) {
    assert.throws(() => assertInstalledNativeProtocolVersion(metadata, 2), /installed contract/);
  }
  assert.throws(() => assertInstalledNativeProtocolVersion({ nativeProtocolVersion: 0 }, 0), /installed contract/);
  const currentRequest = { ...request, protocolVersion: 2 };
  assert.throws(() => validateDiagnosticResponse(response(), currentRequest, broker), /mismatch/);
  assert.equal(validateDiagnosticResponse({ ...response(), protocolVersion: 2 }, currentRequest, broker).protocolVersion, 2);
});

test('invalid or duplicate session accounting cannot certify quiescence', () => {
  const invalid = response();
  invalid.status.sessions[0].reversePending = -1;
  assert.throws(() => validateDiagnosticResponse(invalid, request, broker), /accounting/);
  const duplicate = response();
  duplicate.status.sessions.push({ ...duplicate.status.sessions[0] });
  assert.throws(() => validateDiagnosticResponse(duplicate, request, broker), /accounting/);
});

test('owned retained custody has a hard bound and never hides queued transport during park', () => {
  const value = response();
  assert.equal(validateDiagnosticResponse(value, request, broker).status.ownedBufferBytes, 4096);
  assert.deepEqual(parkedTransportFailures(value.status), []);
  value.status.bufferedBytes = 1;
  assert.ok(parkedTransportFailures(value.status).includes('buffered_transport'));
  for (const [field, limit] of [['ownedBufferBytes', NATIVE_OWNED_BUFFER_MAX_BYTES], ['checkpointBytes', NATIVE_CHECKPOINT_MAX_BYTES]]) {
    const excessive = response();
    excessive.status[field] = limit + 1;
    assert.throws(() => validateDiagnosticResponse(excessive, request, broker), /accounting/);
  }
  const missing = response();
  delete missing.status.ownedBufferBytes;
  assert.throws(() => validateDiagnosticResponse(missing, request, broker), /accounting/);
});

test('accepted request-park is not sleeping or drained proof', () => {
  const status = response().status;
  status.phase = 'preparing';
  status.engine = { ...broker, pid: 101, epoch: 1 };
  status.sessions[0].reversePending = 1;
  status.sessions[0].partialBytes = 3;
  status.checkpointCommitted = false;
  assert.deepEqual(parkedTransportFailures(status, { expectedSessions: 1 }), [
    'not_sleeping', 'engine_still_present', 'checkpoint_not_committed', 'session_not_drained:one',
  ]);
});

test('private diagnostic roundtrip uses a real bounded Unix frame', async (t) => {
  const options = await server(t, (input) => JSON.stringify({ ...response(), challengeNonce: input.challengeNonce }) + '\n');
  const result = await requestDiagnostic(options);
  assert.equal(result.status.broker.pid, 100);
  assert.deepEqual(parkedTransportFailures(result.status, { expectedSessions: 1, expectedBroker: broker }), []);
});

test('diagnostic client rejects overbound and incomplete frames', async (t) => {
  const oversize = await server(t, () => 'x'.repeat(DIAGNOSTIC_MAX_BYTES + 1));
  await assert.rejects(requestDiagnostic(oversize), /byte bound/);
  const partial = await server(t, () => JSON.stringify(response()));
  await assert.rejects(requestDiagnostic(partial), /complete frame/);
});

test('diagnostic endpoint must be private before any request is sent', async (t) => {
  const options = await server(t, () => { throw new Error('must not connect'); }, 0o666);
  await assert.rejects(requestDiagnostic(options), /private Unix socket/);
});

test('multiple response frames are rejected rather than accepting the first', async (t) => {
  const options = await server(t, () => JSON.stringify(response()) + '\n' + JSON.stringify(response()) + '\n');
  await assert.rejects(requestDiagnostic(options), /exactly one/);
});
