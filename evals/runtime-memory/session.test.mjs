import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { buildLauncherScript } from '../../packages/cli/src/managed-launcher-script.mjs';
import { buildIsolatedEnvironment, openInstalledSession } from './session.mjs';

const envInput = {
  stateRoot: '/tmp/owned-state', roots: ['/tmp/owned-repo'], managedEnv: {}, baseProcessEnv: {},
};

test('candidate and historical baseline isolate their incompatible vector stores', () => {
  const { effective } = buildIsolatedEnvironment({ ...envInput, baseProcessEnv: { LANCEDB_PATH: '/external' } });
  assert.equal(effective.VECTOR_STORE_PROVIDER, 'Native');
  assert.equal(effective.SATORI_VECTOR_PATH, '/tmp/owned-state/vector/native');
  assert.equal(effective.LANCEDB_PATH, undefined);
  assert.throws(() => buildIsolatedEnvironment({
    ...envInput, managedEnv: { SATORI_VECTOR_PATH: '/external' },
  }), /defeats.*SATORI_VECTOR_PATH/);
  const legacy = buildIsolatedEnvironment({ ...envInput, arm: 'baseline', baseProcessEnv: { SATORI_VECTOR_PATH: '/external' } });
  assert.equal(legacy.effective.VECTOR_STORE_PROVIDER, 'LanceDB');
  assert.equal(legacy.effective.LANCEDB_PATH, '/tmp/owned-state/vector/lancedb');
  assert.equal(legacy.effective.SATORI_VECTOR_PATH, undefined);
});

test('actual launcher merge cannot silently redirect an acceptance run to another provider or state root', () => {
  assert.throws(() => buildIsolatedEnvironment({
    ...envInput, managedEnv: { SATORI_RERANKER_PROVIDER: 'voyage' },
  }), /defeats.*SATORI_RERANKER_PROVIDER/);
  assert.throws(() => buildIsolatedEnvironment({
    ...envInput, managedEnv: { SATORI_STATE_ROOT: '/home/user/.satori' },
  }), /defeats.*SATORI_STATE_ROOT/);
  assert.throws(() => buildIsolatedEnvironment({
    ...envInput, managedEnv: { SATORI_ALLOW_BROAD_ROOTS: 'true' },
  }), /defeats.*SATORI_ALLOW_BROAD_ROOTS/);
});

test('ambient tuning and stale experimental profile settings do not contaminate qualification', () => {
  const result = buildIsolatedEnvironment({
    ...envInput,
    baseProcessEnv: { NODE_OPTIONS: '--expose-gc', MALLOC_ARENA_MAX: '2',
      SATORI_LATEON_PROFILE: 'old-experiment', SATORI_NATIVE_ENGINE_NONCE: 'old',
      API_KEY: 'do-not-record' },
  });
  assert.equal(result.env.NODE_OPTIONS, undefined);
  assert.equal(result.env.MALLOC_ARENA_MAX, undefined);
  assert.equal(result.env.SATORI_LATEON_PROFILE, undefined);
  assert.equal(result.env.SATORI_NATIVE_ENGINE_NONCE, undefined);
  assert.equal(result.env.SATORI_RERANKER_PROVIDER, 'lateon');
  assert.equal(JSON.stringify(result.recordedSettings).includes('do-not-record'), false);
  assert.throws(() => buildIsolatedEnvironment({
    ...envInput, runtimeEnv: { MALLOC_ARENA_MAX: '2' },
  }), /disallowed override/);
});

test('explicit model/profile artifact settings must survive the real managed-env precedence', () => {
  assert.throws(() => buildIsolatedEnvironment({
    ...envInput, runtimeEnv: { POTION_MODEL_PATH: '/frozen/model' },
    managedEnv: { POTION_MODEL_PATH: '/different/model' },
  }), /defeats.*POTION_MODEL_PATH/);
  const result = buildIsolatedEnvironment({
    ...envInput, runtimeEnv: { SATORI_LATEON_PROFILE: '/frozen/profile.json' },
    managedEnv: { SATORI_LATEON_PROFILE: '/frozen/profile.json' },
  });
  assert.equal(result.recordedSettings.SATORI_LATEON_PROFILE, '/frozen/profile.json');
});

test('SDK adapter launches the normal generated launcher, observes its PID before connect and forwards cancellation', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-memory-session-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const launcherPath = path.join(directory, 'satori-mcp.cjs');
  const runtimeEntry = path.join(directory, 'runtime', 'index.js');
  fs.writeFileSync(launcherPath, buildLauncherScript({
    command: process.execPath, args: [runtimeEntry],
    managedEnv: { SATORI_RUNTIME_PROFILE: 'offline' },
  }));
  const events = [];
  let transportOptions;
  let callOptions;
  let negotiationOptions;
  class FakeTransport {
    constructor(options) { transportOptions = options; this.stderr = new PassThrough(); }
    async start() { this.pid = 123; events.push('spawn'); }
  }
  class FakeClient {
    constructor(_identity, options) { negotiationOptions = options; }
    async connect(transport) { await transport.start(); events.push('connect'); }
    async callTool(_request, options) {
      callOptions = options;
      return { content: [{ type: 'text', text: '{"status":"ok","results":[]}' }] };
    }
    async close() { this.onclose?.(); }
  }
  const session = await openInstalledSession({
    ...envInput, launcherPath, name: 'fixture',
    sdk: { Client: FakeClient, StdioClientTransport: FakeTransport, clientModule: '/sdk/fixture' },
    onSpawn: (pid) => events.push('observed:' + pid),
  });
  assert.deepEqual(transportOptions.args, [launcherPath]);
  assert.notDeepEqual(transportOptions.args, [runtimeEntry]);
  assert.deepEqual(events, ['spawn', 'observed:123', 'connect']);
  assert.equal(negotiationOptions, undefined);
  const controller = new AbortController();
  assert.equal((await session.call('search_codebase', {}, { signal: controller.signal })).json.status, 'ok');
  assert.equal(callOptions.signal, controller.signal);
  await session.close();
  assert.equal(session.evidence().closeEvents, 1);
  assert.equal(session.evidence().prematureCloseEvents, 0);
});
