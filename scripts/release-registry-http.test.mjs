import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ReleaseRegistryHttpError,
  classifyReleaseRegistryHttpError,
  createReleaseRegistryHttpClient,
  directRegistryHttpUnsupportedReason,
  pinMismatchFromSnapshot,
} from './release-registry-http.mjs';

const LOCAL_VERSIONS = Object.freeze({ cbmExtractors: '0.1.0', languageRuntime: '0.2.0', nativeLinuxX64: '0.3.0', nativeLinuxArm64: '0.4.0', core: '3.6.1', mcp: '6.8.2', cli: '1.9.3' });

function fakeResponse({ status = 200, body = '', headers = {}, textImpl } = {}) {
  const values = new Map(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]));
  return {
    status,
    headers: { get: (name) => values.get(String(name).toLowerCase()) ?? null },
    body: null,
    text: textImpl ?? (async () => body),
  };
}

function manifestBody(overrides = {}) {
  return JSON.stringify({
    name: '@satori-code/mcp',
    version: '6.8.2',
    dependencies: { '@satori-code/core': '3.6.1' },
    dist: { integrity: 'sha512-test-integrity' },
    ...overrides,
  });
}

function sequenceFetch(steps) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    const step = steps.shift();
    if (!step) throw new Error('unexpected fetch call');
    if (step instanceof Error) throw step;
    return typeof step === 'function' ? step(url, init) : step;
  };
  return { calls, fetchImpl };
}

function fakeSleep() {
  const delays = [];
  return { delays, sleepImpl: async (ms) => { delays.push(ms); } };
}

function nowSequence(values) {
  const remaining = [...values];
  return () => (remaining.length ? remaining.shift() : values[values.length - 1]);
}

function clientWith(fetchImpl, extra = {}) {
  const { delays, sleepImpl } = fakeSleep();
  const client = createReleaseRegistryHttpClient({
    fetchImpl,
    sleepImpl,
    env: {},
    nowImpl: nowSequence([1000, 1042]),
    baseRetryDelayMs: 100,
    maxRetryDelayMs: 7000,
    ...extra,
  });
  return { client, delays };
}

test('lookupVersion returns exact manifest pins and integrity over one direct request', async () => {
  const { calls, fetchImpl } = sequenceFetch([fakeResponse({ body: manifestBody() })]);
  const { client } = clientWith(fetchImpl);
  const result = await client.lookupVersion({ packageName: '@satori-code/mcp', version: '6.8.2' });
  assert.equal(result.integrity, 'sha512-test-integrity');
  assert.deepEqual(result.sections.dependencies, { '@satori-code/core': '3.6.1' });
  assert.equal(result.sections.optionalDependencies, null);
  assert.equal(result.sections.satoriManagedRuntime, null);
  assert.equal(result.diagnostics.status, 200);
  assert.equal(result.diagnostics.durationMs, 42);
  assert.equal(result.diagnostics.attempts, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://registry.npmjs.org/%40satori-code%2Fmcp/6.8.2');
  assert.equal(calls[0].init.method, 'GET');
  assert.equal(calls[0].init.redirect, 'error');
  assert.equal(calls[0].init.credentials, 'omit');
  assert.deepEqual(Object.keys(calls[0].init.headers), ['accept', 'cache-control']);
  assert.equal(calls[0].init.headers['cache-control'], 'no-cache');
});

test('diagnostics keep only allow-listed cache fields', async () => {
  const { fetchImpl } = sequenceFetch([fakeResponse({
    body: manifestBody(),
    headers: {
      age: '7',
      'cache-control': 'public, max-age=300',
      'cf-cache-status': 'HIT',
      etag: '"validator"',
      'set-cookie': 'session=secret',
      authorization: 'Bearer secret-token',
    },
  })]);
  const { client } = clientWith(fetchImpl);
  const result = await client.lookupVersion({ packageName: '@satori-code/mcp', version: '6.8.2' });
  assert.deepEqual(result.diagnostics.cache, {
    age: '7',
    cacheControl: 'public, max-age=300',
    cfCacheStatus: 'HIT',
    etagPresent: true,
  });
  const serialized = JSON.stringify(result);
  assert.ok(!serialized.includes('secret'));
  assert.ok(!serialized.includes('Bearer'));
});

test('404 is classified not-found and is not retried inside the lookup', async () => {
  const { calls, fetchImpl } = sequenceFetch([fakeResponse({ status: 404, body: '{"error":"not found"}' })]);
  const { client, delays } = clientWith(fetchImpl);
  await assert.rejects(
    client.lookupVersion({ packageName: '@satori-code/mcp', version: '6.8.2' }),
    (error) => {
      assert.ok(error instanceof ReleaseRegistryHttpError);
      assert.equal(error.classification, 'not-found');
      assert.equal(error.retryable, false);
      assert.equal(error.status, 404);
      assert.equal(error.diagnostics.attempts, 1);
      return true;
    },
  );
  assert.equal(calls.length, 1);
  assert.deepEqual(delays, []);
});

test('429 honors Retry-After capped by maxRetryDelayMs and then succeeds', async () => {
  const { calls, fetchImpl } = sequenceFetch([
    fakeResponse({ status: 429, headers: { 'retry-after': '30' } }),
    fakeResponse({ body: manifestBody() }),
  ]);
  const { client, delays } = clientWith(fetchImpl);
  const result = await client.lookupVersion({ packageName: '@satori-code/mcp', version: '6.8.2' });
  assert.equal(result.diagnostics.attempts, 2);
  assert.deepEqual(delays, [7000]);
  assert.equal(calls.length, 2);
});

test('5xx responses retry with exponential backoff and exhaust as transient', async () => {
  const ok = sequenceFetch([
    fakeResponse({ status: 500 }),
    fakeResponse({ status: 502 }),
    fakeResponse({ body: manifestBody() }),
  ]);
  const first = clientWith(ok.fetchImpl);
  const result = await first.client.lookupVersion({ packageName: '@satori-code/mcp', version: '6.8.2' });
  assert.equal(result.diagnostics.attempts, 3);
  assert.deepEqual(first.delays, [100, 200]);

  const failing = sequenceFetch([
    fakeResponse({ status: 500 }),
    fakeResponse({ status: 500 }),
    fakeResponse({ status: 500 }),
  ]);
  const second = clientWith(failing.fetchImpl);
  await assert.rejects(
    second.client.lookupVersion({ packageName: '@satori-code/mcp', version: '6.8.2' }),
    (error) => error.classification === 'transient' && error.status === 500 && error.diagnostics.attempts === 3,
  );
  assert.deepEqual(second.delays, [100, 200]);
});

test('401 and 403 are auth failures without retry', async () => {
  for (const status of [401, 403]) {
    const { calls, fetchImpl } = sequenceFetch([fakeResponse({ status })]);
    const { client } = clientWith(fetchImpl);
    await assert.rejects(
      client.lookupVersion({ packageName: '@satori-code/mcp', version: '6.8.2' }),
      (error) => error.classification === 'auth' && error.status === status,
    );
    assert.equal(calls.length, 1);
  }
});

test('other 4xx and any redirect status are permanent without retry', async () => {
  for (const status of [400, 302]) {
    const { calls, fetchImpl } = sequenceFetch([fakeResponse({ status })]);
    const { client } = clientWith(fetchImpl);
    await assert.rejects(
      client.lookupVersion({ packageName: '@satori-code/mcp', version: '6.8.2' }),
      (error) => error.classification === 'permanent' && error.status === status,
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0].init.redirect, 'error');
  }
});

test('malformed JSON, identity mismatch, and missing integrity are permanent', async () => {
  const bodies = [
    'not json',
    manifestBody({ name: '@satori-code/core' }),
    manifestBody({ version: '0.0.1' }),
    manifestBody({ dist: {} }),
    manifestBody({ dependencies: 'oops' }),
  ];
  for (const body of bodies) {
    const { calls, fetchImpl } = sequenceFetch([fakeResponse({ body })]);
    const { client } = clientWith(fetchImpl);
    await assert.rejects(
      client.lookupVersion({ packageName: '@satori-code/mcp', version: '6.8.2' }),
      (error) => error.classification === 'permanent' && error.status === 200,
    );
    assert.equal(calls.length, 1);
  }
});

test('oversized bodies are permanent and consume no retry', async () => {
  const { calls, fetchImpl } = sequenceFetch([fakeResponse({ body: 'x'.repeat(64) })]);
  const { client } = clientWith(fetchImpl, { maxBodyBytes: 8 });
  await assert.rejects(
    client.lookupVersion({ packageName: '@satori-code/mcp', version: '6.8.2' }),
    (error) => error.classification === 'permanent',
  );
  assert.equal(calls.length, 1);
});

test('network failures classify through the existing registry classifier and retry', async () => {
  const reset = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
  assert.equal(classifyReleaseRegistryHttpError(reset), 'transient');
  assert.equal(classifyReleaseRegistryHttpError(new Error('HTTP 429')), 'transient');
  const { fetchImpl } = sequenceFetch([
    Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }),
    fakeResponse({ body: manifestBody() }),
  ]);
  const { client, delays } = clientWith(fetchImpl);
  const result = await client.lookupVersion({ packageName: '@satori-code/mcp', version: '6.8.2' });
  assert.equal(result.diagnostics.attempts, 2);
  assert.deepEqual(delays, [100]);
});

test('unexpected transport failures are permanent', async () => {
  const { calls, fetchImpl } = sequenceFetch([new Error('totally unexpected')]);
  const { client } = clientWith(fetchImpl);
  await assert.rejects(
    client.lookupVersion({ packageName: '@satori-code/mcp', version: '6.8.2' }),
    (error) => error.classification === 'permanent',
  );
  assert.equal(calls.length, 1);
});

test('deadline bounds body consumption even when the transport ignores abort', async () => {
  const hanging = fakeResponse({ textImpl: () => new Promise(() => {}) });
  const { fetchImpl } = sequenceFetch([hanging, hanging, hanging]);
  const { client } = clientWith(fetchImpl, { deadlineMs: 15, maxAttempts: 2 });
  await assert.rejects(
    client.lookupVersion({ packageName: '@satori-code/mcp', version: '6.8.2' }),
    (error) => error.classification === 'transient' && /timed out/.test(error.message),
  );
});

test('pre-aborted caller signal performs no fetch', async () => {
  const controller = new AbortController();
  controller.abort();
  const { calls, fetchImpl } = sequenceFetch([]);
  const { client } = clientWith(fetchImpl);
  await assert.rejects(
    client.lookupVersion({ packageName: '@satori-code/mcp', version: '6.8.2', signal: controller.signal }),
    (error) => error.classification === 'aborted' && error.diagnostics.attempts === 0,
  );
  assert.equal(calls.length, 0);
});

test('caller abort during retry sleep stops as aborted', async () => {
  const controller = new AbortController();
  const { calls, fetchImpl } = sequenceFetch([
    () => { queueMicrotask(() => controller.abort()); return fakeResponse({ status: 500 }); },
  ]);
  const client = createReleaseRegistryHttpClient({
    fetchImpl,
    env: {},
    sleepImpl: () => new Promise(() => {}),
  });
  await assert.rejects(
    client.lookupVersion({ packageName: '@satori-code/mcp', version: '6.8.2', signal: controller.signal }),
    (error) => error.classification === 'aborted',
  );
  assert.equal(calls.length, 1);
});

test('lookupDistTag reports mutable tag state distinctly from exact existence', async () => {
  const packument = JSON.stringify({ 'dist-tags': { latest: '1.9.2' } });
  const { calls, fetchImpl } = sequenceFetch([fakeResponse({ body: packument })]);
  const { client } = clientWith(fetchImpl);
  const result = await client.lookupDistTag({ packageName: '@satori-code/cli', tag: 'latest' });
  assert.equal(result.version, '1.9.2');
  assert.equal(result.tag, 'latest');
  assert.equal(calls[0].url, 'https://registry.npmjs.org/%40satori-code%2Fcli');
  assert.equal(calls[0].init.headers.accept, 'application/vnd.npm.install-v1+json');

  const missing = sequenceFetch([fakeResponse({ body: JSON.stringify({ 'dist-tags': {} }) })]);
  const second = clientWith(missing.fetchImpl);
  const absent = await second.client.lookupDistTag({ packageName: '@satori-code/cli' });
  assert.equal(absent.version, null);
});

test('non-exact versions and invalid names never reach fetch', async () => {
  const { calls, fetchImpl } = sequenceFetch([]);
  const { client } = clientWith(fetchImpl);
  await assert.rejects(
    client.lookupVersion({ packageName: '@satori-code/mcp', version: 'latest' }),
    (error) => error.classification === 'permanent',
  );
  await assert.rejects(
    client.lookupVersion({ packageName: '../escape', version: '1.0.0' }),
    (error) => error.classification === 'permanent',
  );
  assert.equal(calls.length, 0);
});

test('unsupported direct-HTTP environments require the npm fallback', async () => {
  assert.equal(directRegistryHttpUnsupportedReason({}), null);
  assert.equal(directRegistryHttpUnsupportedReason({ NODE_EXTRA_CA_CERTS: '/ca.pem' }), null);
  assert.match(directRegistryHttpUnsupportedReason({ npm_config_https_proxy: 'http://proxy:8080' }), /proxy/);
  assert.match(directRegistryHttpUnsupportedReason({ HTTPS_PROXY: 'http://proxy:8080' }), /proxy/);
  assert.match(directRegistryHttpUnsupportedReason({ npm_config_cafile: '/ca.pem' }), /TLS/);
  assert.match(directRegistryHttpUnsupportedReason({ npm_config_strict_ssl: 'false' }), /strict-ssl/);
  assert.match(directRegistryHttpUnsupportedReason({ npm_config_registry: 'https://mirror.example/' }), /registry/);

  const { calls, fetchImpl } = sequenceFetch([]);
  const { client } = clientWith(fetchImpl, { env: { npm_config_https_proxy: 'http://proxy:8080' } });
  await assert.rejects(
    client.lookupVersion({ packageName: '@satori-code/mcp', version: '6.8.2' }),
    (error) => error.classification === 'permanent' && /npm client fallback/.test(error.message),
  );
  assert.equal(calls.length, 0);

  const sentinel = Object.freeze({ packageName: '@satori-code/mcp', version: '6.8.2', via: 'fallback' });
  const delegated = createReleaseRegistryHttpClient({
    fetchImpl,
    env: { npm_config_https_proxy: 'http://proxy:8080' },
    fallback: { lookupVersion: async () => sentinel },
  });
  assert.strictEqual(await delegated.lookupVersion({ packageName: '@satori-code/mcp', version: '6.8.2' }), sentinel);
  assert.equal(calls.length, 0);
});

test('overall monotonic deadline includes backoff and prevents further attempts', async () => {
  const { calls, fetchImpl } = sequenceFetch([
    fakeResponse({ status: 503 }),
    fakeResponse({ body: manifestBody() }),
  ]);
  const { delays, sleepImpl } = fakeSleep();
  const client = createReleaseRegistryHttpClient({
    fetchImpl,
    sleepImpl,
    env: {},
    deadlineMs: 100,
    baseRetryDelayMs: 250,
    nowImpl: nowSequence([0, 0, 5000]),
  });
  await assert.rejects(
    client.lookupVersion({ packageName: '@satori-code/mcp', version: '6.8.2' }),
    (error) => error.classification === 'transient' && /timed out after 100ms/.test(error.message),
  );
  assert.equal(calls.length, 1);
  assert.deepEqual(delays, []);
});

test('unsupportedReasonImpl is evaluated once and delegates to fallback', async () => {
  let probes = 0;
  const sentinel = Object.freeze({ packageName: '@satori-code/mcp', version: '6.8.2', via: 'probe-fallback' });
  const { calls, fetchImpl } = sequenceFetch([]);
  const client = createReleaseRegistryHttpClient({
    fetchImpl,
    env: {},
    unsupportedReasonImpl: async () => { probes += 1; return 'effective npm proxy configuration requires the npm client'; },
    fallback: { lookupVersion: async () => sentinel, lookupDistTag: async () => sentinel },
  });
  assert.strictEqual(await client.lookupVersion({ packageName: '@satori-code/mcp', version: '6.8.2' }), sentinel);
  assert.strictEqual(await client.lookupDistTag({ packageName: '@satori-code/mcp' }), sentinel);
  assert.equal(probes, 1);
  assert.equal(calls.length, 0);
});

test('per-call deadlineMs overrides the client deadline for one lookup', async () => {
  const hanging = fakeResponse({ textImpl: () => new Promise(() => {}) });
  const { calls, fetchImpl } = sequenceFetch([hanging, hanging, hanging]);
  const client = createReleaseRegistryHttpClient({
    fetchImpl, env: {}, deadlineMs: 60_000, maxAttempts: 1, nowImpl: () => 0,
  });
  await assert.rejects(
    client.lookupVersion({ packageName: '@satori-code/mcp', version: '6.8.2', deadlineMs: 15 }),
    (error) => error.classification === 'transient' && /timed out after 15ms/.test(error.message),
  );
  assert.equal(calls.length, 1);
});

test('pinMismatchFromSnapshot mirrors publishedPinMismatch messages', () => {
  const matchingMcp = {
    version: '6.8.2',
    sections: { dependencies: { '@satori-code/core': '3.6.1' } },
  };
  assert.equal(pinMismatchFromSnapshot('mcp', LOCAL_VERSIONS, matchingMcp), null);

  const staleMcp = {
    version: '6.8.2',
    sections: { dependencies: { '@satori-code/core': '1.0.0' } },
  };
  assert.deepEqual(pinMismatchFromSnapshot('mcp', LOCAL_VERSIONS, staleMcp), {
    to: 'core',
    message: 'Published @satori-code/mcp@6.8.2 dependency @satori-code/core is "1.0.0", expected 3.6.1',
  });

  const staleCli = {
    version: '1.9.3',
    sections: {
      satoriManagedRuntime: {
        mcp: '6.8.2', core: '3.6.1', languageRuntime: '0.2.0',
        nativeLinuxX64: '0.3.0', nativeLinuxArm64: '0.4.0', cbmExtractors: '9.9.9',
      },
    },
  };
  assert.deepEqual(pinMismatchFromSnapshot('cli', LOCAL_VERSIONS, staleCli), {
    to: 'cbmExtractors',
    message: 'Published @satori-code/cli@1.9.3 satoriManagedRuntime cbmExtractors is "9.9.9", expected 0.1.0',
  });
});
