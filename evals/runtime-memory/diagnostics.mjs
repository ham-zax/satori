import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';

export const DIAGNOSTIC_MAX_BYTES = 16 * 1024;
export const NATIVE_OWNED_BUFFER_MAX_BYTES = 16 * 1024 * 1024;
export const NATIVE_CHECKPOINT_MAX_BYTES = 16 * 1024 * 1024 + 64 * 1024;
const PHASES = new Set(['starting', 'restoring', 'active', 'preparing', 'sleeping', 'stopping', 'failed']);
const COMMANDS = new Set(['status', 'request-park', 'shutdown']);
const uint = (value) => Number.isSafeInteger(value) && value >= 0;
const positive = (value) => uint(value) && value > 0;
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function assertIdentity(value, label) {
  if (!object(value) || !positive(value.pid) || typeof value.bootId !== 'string' || !value.bootId
      || typeof value.processStartTime !== 'string' || !/^\d+$/.test(value.processStartTime)) {
    throw new Error('Invalid ' + label + ' process identity');
  }
}

export function assertInstalledNativeProtocolVersion(metadata, protocolVersion) {
  if (!positive(protocolVersion) || !object(metadata)
      || metadata.nativeProtocolVersion !== protocolVersion) {
    throw new Error('Native metadata protocol version differs from the installed contract');
  }
}

export function validateDiagnosticResponse(value, request, expectedBroker) {
  if (!object(value) || value.protocolVersion !== request.protocolVersion
      || value.runtimeIdentityHash !== request.runtimeIdentityHash
      || value.challengeNonce !== request.challengeNonce || typeof value.accepted !== 'boolean') {
    throw new Error('Diagnostic challenge or runtime identity mismatch');
  }
  const status = value.status;
  if (!object(status) || !PHASES.has(status.phase)) throw new Error('Invalid diagnostic lifecycle phase');
  assertIdentity(status.broker, 'broker');
  if (expectedBroker && (status.broker.pid !== expectedBroker.pid
      || status.broker.bootId !== expectedBroker.bootId
      || status.broker.processStartTime !== expectedBroker.processStartTime)) {
    throw new Error('Diagnostic broker process identity mismatch');
  }
  if (status.engine !== null) {
    assertIdentity(status.engine, 'engine');
    if (!positive(status.engine.epoch)) throw new Error('Invalid engine epoch');
  }
  if (!Array.isArray(status.sessions) || !Array.isArray(status.watches)
      || !uint(status.bufferedBytes) || !uint(status.ownedBufferBytes)
      || status.ownedBufferBytes > NATIVE_OWNED_BUFFER_MAX_BYTES
      || status.bufferedBytes > status.ownedBufferBytes
      || !uint(status.checkpointBytes) || status.checkpointBytes > NATIVE_CHECKPOINT_MAX_BYTES
      || typeof status.checkpointCommitted !== 'boolean') {
    throw new Error('Invalid diagnostic accounting');
  }
  const sessions = new Set();
  for (const session of status.sessions) {
    if (!object(session) || typeof session.sessionId !== 'string' || !session.sessionId
        || session.sessionId.length > 256 || sessions.has(session.sessionId)
        || !['clientPending', 'reversePending', 'inputBytes', 'outputBytes', 'partialBytes']
          .every((name) => uint(session[name]))
        || typeof session.ready !== 'boolean') {
      throw new Error('Invalid diagnostic session accounting');
    }
    sessions.add(session.sessionId);
  }
  const roots = new Set();
  for (const watch of status.watches) {
    if (!object(watch) || typeof watch.rootId !== 'string' || !watch.rootId || roots.has(watch.rootId)
        || !uint(watch.generation) || !uint(watch.dirtyEpoch) || !uint(watch.acknowledgedEpoch)
        || typeof watch.coverageLost !== 'boolean') {
      throw new Error('Invalid diagnostic watch accounting');
    }
    roots.add(watch.rootId);
  }
  if (status.lastHibernate !== undefined) {
    const last = status.lastHibernate;
    if (!object(last) || !positive(last.epoch) || typeof last.quiesceId !== 'string' || !last.quiesceId
        || !uint(last.exitedAtMs)) throw new Error('Invalid hibernation receipt');
    assertIdentity(last.engine, 'hibernated engine');
    if (last.drain !== undefined && (!object(last.drain) || !uint(last.drain.sessions)
        || last.drain.operations !== 0 || last.drain.activeToolCalls !== 0 || last.drain.watchParityReady !== true)) {
      throw new Error('Invalid prepared drain receipt');
    }
  }
  return value;
}

export function assertPrivateDiagnosticSocket(socketPath) {
  const stat = fs.lstatSync(socketPath);
  if (!stat.isSocket() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0
      || (typeof process.getuid === 'function' && stat.uid !== process.getuid())) {
    throw new Error('Diagnostic endpoint is not a same-owner private Unix socket');
  }
}

export async function requestDiagnostic({
  socketPath, protocolVersion, runtimeIdentityHash, command = 'status',
  expectedBroker, timeoutMs = 10_000, challengeNonce = crypto.randomBytes(24).toString('hex'),
}) {
  if (!positive(protocolVersion) || !/^[a-f0-9]{64}$/.test(runtimeIdentityHash)
      || !/^[a-f0-9]{48}$/.test(challengeNonce) || !COMMANDS.has(command)
      || !positive(timeoutMs)) throw new Error('Invalid diagnostic request');
  assertPrivateDiagnosticSocket(socketPath);
  const request = { protocolVersion, runtimeIdentityHash, challengeNonce, command };
  const encoded = Buffer.from(JSON.stringify(request) + '\n');
  if (encoded.length > DIAGNOSTIC_MAX_BYTES) throw new Error('Diagnostic request exceeds its byte bound');
  return await new Promise((resolve, reject) => {
    const socket = net.createConnection({ path: socketPath });
    let settled = false;
    let bytes = 0;
    const chunks = [];
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error); else resolve(result);
    };
    const timer = setTimeout(() => finish(new Error('Diagnostic response timed out')), timeoutMs);
    socket.on('connect', () => socket.end(encoded));
    socket.on('error', (error) => finish(new Error('Diagnostic socket failed: ' + (error.code ?? 'UNKNOWN'))));
    socket.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > DIAGNOSTIC_MAX_BYTES) { finish(new Error('Diagnostic response exceeds its byte bound')); return; }
      chunks.push(chunk);
    });
    socket.on('end', () => {
      if (settled) return;
      try {
        const response = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
        const newline = response.indexOf('\n');
        if (newline < 0 || response.slice(newline + 1).length !== 0) {
          throw new Error('Diagnostic response must contain exactly one complete frame');
        }
        const value = JSON.parse(response.slice(0, newline));
        finish(null, validateDiagnosticResponse(value, request, expectedBroker));
      } catch (error) { finish(error); }
    });
    socket.on('close', () => {
      if (!settled) finish(new Error('Diagnostic socket closed before a complete response'));
    });
  });
}

export function parkedTransportFailures(status, { expectedSessions, expectedBroker } = {}) {
  const failures = [];
  if (status.phase !== 'sleeping') failures.push('not_sleeping');
  if (status.engine !== null) failures.push('engine_still_present');
  if (expectedSessions !== undefined && status.sessions.length !== expectedSessions) failures.push('frontend_count_changed');
  if (expectedBroker && (status.broker.pid !== expectedBroker.pid
      || status.broker.bootId !== expectedBroker.bootId
      || status.broker.processStartTime !== expectedBroker.processStartTime)) failures.push('broker_replaced');
  if (status.bufferedBytes !== 0) failures.push('buffered_transport');
  if (!status.checkpointCommitted) failures.push('checkpoint_not_committed');
  for (const session of status.sessions) {
    if (session.clientPending || session.reversePending || session.inputBytes
        || session.outputBytes || session.partialBytes) failures.push('session_not_drained:' + session.sessionId);
  }
  return failures;
}
