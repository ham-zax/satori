import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import {
  buildSessionEnvironment,
  captureQualificationQuery,
  captureForcedQueries,
  ensureIndexed,
  parseBenchmarkArgs,
  runQualificationQuery,
  runWithManagedSession,
  settleSync,
  summarizeArmRepo,
} from './run.mjs';

function makeMockSession(responses) {
  const calls = [];
  let index = 0;
  return {
    calls,
    async call(name, args) {
      calls.push({ name, args });
      const next = responses[Math.min(index, responses.length - 1)];
      index += 1;
      if (typeof next === 'function') return next(name, args);
      return next;
    },
  };
}

test('parseBenchmarkArgs defaults to production_watcher and local mode, and validates flags', () => {
  const defaults = parseBenchmarkArgs([], {});
  assert.equal(defaults.freshnessMode, 'production_watcher');
  assert.equal(defaults.runtimeMode, 'local');

  const scanMode = parseBenchmarkArgs(['--freshness-mode', 'conservative_scan', '--installed'], {});
  assert.equal(scanMode.freshnessMode, 'conservative_scan');
  assert.equal(scanMode.runtimeMode, 'installed');

  assert.throws(() => parseBenchmarkArgs(['--freshness-mode', 'invalid'], {}), /freshness-mode/i);
  assert.throws(
    () => parseBenchmarkArgs(['--runtime-mode', 'local', '--installed'], {}),
    /cannot combine/i,
  );
});

test('settleSync rejects old completed operations, waits for exact sync op ID, and rejects pendingSync', async () => {
  const session = makeMockSession([
    // Initial sync response launches op-new-2
    { isError: false, json: { status: 'ok', operation: { id: 'op-new-2', phase: 'running' } }, text: '' },
    // Stale status still showing earlier completed op-old-1 -> must NOT pass
    { isError: false, json: { status: 'ok', operation: { id: 'op-old-1', phase: 'completed' }, publication: { publicationId: 'pub-old' } }, text: '' },
    // Correct op ID but pendingSync still present -> must NOT pass
    { isError: false, json: { status: 'ok', operation: { id: 'op-new-2', phase: 'completed' }, pendingSync: { operationId: 'op-new-3', phase: 'queued' } }, text: '' },
    // Finally exact op-new-2 completed with no pendingSync -> passes
    { isError: false, json: { status: 'ok', operation: { id: 'op-new-2', phase: 'completed' }, publication: { publicationId: 'pub-new' } }, text: '' },
  ]);

  const result = await settleSync(session, '/tmp/fake-repo', {
    pollIntervalMs: 1,
    timeoutMs: 1000,
    sleep: async () => {},
  });
  assert.equal(result.outcome, 'completed');
  assert.equal(result.operationId, 'op-new-2');
  assert.equal(result.publicationId, 'pub-new');
  assert.equal(session.calls.length, 4);
});

test('settleSync recognizes explicit synchronous no-op without inventing a synthetic operation ID', async () => {
  const session = makeMockSession([
    { isError: false, json: { status: 'ok', publication: { publicationId: 'pub-unchanged' } }, text: '' },
  ]);

  const result = await settleSync(session, '/tmp/fake-repo', {
    sleep: async () => {},
  });
  assert.equal(result.outcome, 'noop');
  assert.equal(result.operationId, null);
  assert.equal(result.publicationId, 'pub-unchanged');
  assert.equal(session.calls.length, 1);
});

test('settleSync fails immediately on failed, blocked, or cancelled operations', async () => {
  for (const phase of ['failed', 'blocked', 'cancelled']) {
    const session = makeMockSession([
      { isError: false, json: { status: 'ok', operation: { id: 'op-9', phase: 'running' } }, text: '' },
      { isError: false, json: { status: 'ok', operation: { id: 'op-9', phase } }, text: '' },
    ]);
    await assert.rejects(
      () => settleSync(session, '/tmp/fake-repo', { sleep: async () => {} }),
      new RegExp(phase),
    );
  }
});

test('settleSync and ensureIndexed enforce bounded overall deadline with last-status reporting', async () => {
  let clock = 0;
  const session = makeMockSession([
    { isError: false, json: { status: 'ok', operation: { id: 'op-stuck', phase: 'running' } }, text: '' },
    { isError: false, json: { status: 'ok', operation: { id: 'op-stuck', phase: 'running' } }, text: '' },
  ]);
  await assert.rejects(
    () => settleSync(session, '/tmp/fake-repo', {
      timeoutMs: 50,
      pollIntervalMs: 25,
      now: () => clock,
      sleep: async (ms) => { clock += ms; },
    }),
    /Timed out waiting for sync.*op-stuck/,
  );

  let idxClock = 0;
  const idxSession = makeMockSession([
    { isError: false, json: { status: 'not_ready', operation: { id: 'op-idx', phase: 'indexing' } }, text: '' },
  ]);
  await assert.rejects(
    () => ensureIndexed(idxSession, '/tmp/fake-repo', {
      timeoutMs: 40,
      pollIntervalMs: 20,
      now: () => idxClock,
      sleep: async (ms) => { idxClock += ms; },
    }),
    /Timed out settling index.*op-idx/,
  );
});

function refusedSync(json = {}, isError = false) {
  return {
    isError,
    json: {
      status: 'blocked',
      reason: 'mutation_in_progress',
      operation: null,
      pendingSync: null,
      hints: { activeMutation: { id: 'op-competing', action: 'sync' } },
      ...json,
    },
    text: '',
  };
}

test('settleSync waits after an admission refusal, then completes only its own accepted operation', async () => {
  let clock = 0;
  const session = makeMockSession([
    refusedSync(),
    { isError: false, json: { status: 'ok', operation: { id: 'op-old', phase: 'completed' }, pendingSync: { operationId: 'op-competing', phase: 'writing' } } },
    { isError: false, json: { status: 'ok', operation: { id: 'op-competing', phase: 'running' } } },
    { isError: false, json: { status: 'ok', operation: { id: 'op-competing', phase: 'completed' }, publication: { publicationId: 'pub-competing' } } },
    { isError: false, json: { status: 'ok', operation: { id: 'op-own', phase: 'running' } } },
    { isError: false, json: { status: 'ok', operation: { id: 'op-competing', phase: 'completed' }, publication: { publicationId: 'pub-competing' } } },
    { isError: false, json: { status: 'ok', operation: { id: 'op-own', phase: 'completed' }, pendingSync: { operationId: 'op-next', phase: 'queued' } } },
    { isError: false, json: { status: 'ok', operation: { id: 'op-own', phase: 'completed' }, publication: { publicationId: 'pub-own' } } },
  ]);
  const result = await settleSync(session, '/tmp/fake-repo', {
    timeoutMs: 100,
    pollIntervalMs: 10,
    now: () => clock,
    sleep: async ms => { clock += ms; },
  });
  assert.equal(result.outcome, 'completed');
  assert.equal(result.operationId, 'op-own');
  assert.equal(result.publicationId, 'pub-own');
  assert.deepEqual(session.calls.map(call => call.args.action), [
    'sync', 'status', 'status', 'status', 'sync', 'status', 'status', 'status',
  ]);
});

test('settleSync retries an omitted-receipt refusal and accepts only the retried explicit no-op', async () => {
  const session = makeMockSession([
    refusedSync({ operation: undefined, pendingSync: undefined }),
    { isError: false, json: { status: 'ok', publication: { publicationId: 'pub-before-request' } } },
    { isError: false, json: { status: 'ok', publication: { publicationId: 'pub-noop' } } },
  ]);
  const result = await settleSync(session, '/tmp/fake-repo', { sleep: async () => {} });
  assert.equal(result.outcome, 'noop');
  assert.equal(result.operationId, null);
  assert.equal(result.publicationId, 'pub-noop');
  assert.deepEqual(session.calls.map(call => call.args.action), ['sync', 'status', 'sync']);
});

test('settleSync repeated admission refusals share the original deadline', async () => {
  let clock = 0;
  const session = makeMockSession([(_name, args) => args.action === 'sync'
    ? refusedSync()
    : { isError: false, json: { status: 'ok', operation: { id: 'op-competing', phase: 'completed' } } }]);
  await assert.rejects(() => settleSync(session, '/tmp/fake-repo', {
    timeoutMs: 50,
    pollIntervalMs: 10,
    now: () => clock,
    sleep: async ms => { clock += ms; },
  }), /Timed out waiting for sync admission.*50 ms.*last status=/);
  assert.equal(clock, 50);
  assert.equal(session.calls.filter(call => call.args.action === 'sync').length, 5);
  assert.equal(session.calls.filter(call => call.args.action === 'status').length, 5);
});

test('settleSync does not retry admission while a competing operation remains pending', async () => {
  let clock = 0;
  const session = makeMockSession([
    refusedSync(),
    { isError: false, json: { status: 'ok', operation: { id: 'op-old', phase: 'completed' }, pendingSync: { operationId: 'op-competing', phase: 'writing' } } },
  ]);
  await assert.rejects(() => settleSync(session, '/tmp/fake-repo', {
    timeoutMs: 30,
    pollIntervalMs: 10,
    now: () => clock,
    sleep: async ms => { clock += ms; },
  }), /Timed out waiting for sync admission.*op-competing/);
  assert.equal(clock, 30);
  assert.equal(session.calls.filter(call => call.args.action === 'sync').length, 1);
  assert.equal(session.calls.filter(call => call.args.action === 'status').length, 3);
});

test('settleSync carries the admission deadline into exact-operation completion', async () => {
  let clock = 0;
  const session = makeMockSession([
    refusedSync(),
    { isError: false, json: { status: 'ok', operation: { id: 'op-competing', phase: 'completed' } } },
    { isError: false, json: { status: 'ok', operation: { id: 'op-own', phase: 'running' } } },
  ]);
  await assert.rejects(() => settleSync(session, '/tmp/fake-repo', {
    timeoutMs: 50,
    pollIntervalMs: 25,
    now: () => clock,
    sleep: async ms => { clock += ms; },
  }), /Timed out waiting for sync \(op-own\).*50 ms/);
  assert.equal(clock, 50);
  assert.deepEqual(session.calls.map(call => call.args.action), ['sync', 'status', 'sync', 'status']);
});

test('settleSync cancellation stops admission waits and ready-status retries', async t => {
  for (const stage of ['before request', 'waiting', 'ready status']) {
    await t.test(stage, async () => {
      const controller = new AbortController();
      const cancelled = new Error('cancelled during ' + stage);
      if (stage === 'before request') controller.abort(cancelled);
      const session = makeMockSession([
        refusedSync(),
        () => {
          controller.abort(cancelled);
          return { isError: false, json: { status: 'ok', operation: { id: 'op-competing', phase: 'completed' } } };
        },
      ]);
      await assert.rejects(() => settleSync(session, '/tmp/fake-repo', {
        signal: controller.signal,
        sleep: async (_ms, signal) => {
          assert.equal(signal, controller.signal);
          if (stage === 'waiting') controller.abort(cancelled);
        },
      }), error => error === cancelled);
      assert.deepEqual(session.calls.map(call => call.args.action), stage === 'before request'
        ? []
        : stage === 'waiting' ? ['sync'] : ['sync', 'status']);
    });
  }
});

test('settleSync never retries error, terminal, or ambiguous admission responses', async t => {
  const responses = [
    ['tool error', refusedSync({}, true)],
    ['missing non-error flag', { ...refusedSync(), isError: undefined }],
    ['unrelated blocked reason', refusedSync({ reason: 'runtime_owner_conflict' })],
    ['missing reason', refusedSync({ reason: undefined })],
    ['error status', refusedSync({ status: 'error' })],
    ['completed operation receipt', refusedSync({ operation: { id: 'op-existing', phase: 'completed' } })],
    ['failed operation receipt', refusedSync({ operation: { id: 'op-existing', phase: 'failed' } })],
    ['empty operation receipt', refusedSync({ operation: {} })],
    ['false operation receipt', refusedSync({ operation: false })],
    ['pending operation receipt', refusedSync({ pendingSync: { operationId: 'op-existing', phase: 'queued' } })],
    ['empty pending receipt', refusedSync({ pendingSync: {} })],
    ['false pending receipt', refusedSync({ pendingSync: false })],
  ];
  for (const [name, response] of responses) {
    await t.test(name, async () => {
      const session = makeMockSession([response]);
      await assert.rejects(() => settleSync(session, '/tmp/fake-repo', {
        sleep: async () => assert.fail('a noncanonical refusal must not wait or retry'),
      }), /Sync request failed/);
      assert.deepEqual(session.calls.map(call => call.args.action), ['sync']);
    });
  }
});

test('settleSync keeps terminal failure handling while waiting for a refused admission', async t => {
  const statuses = [
    ['tool error', { isError: true, json: { status: 'ok' } }],
    ['blocked status', refusedSync()],
    ...['failed', 'blocked', 'cancelled'].map(phase => [
      phase,
      { isError: false, json: { status: 'ok', operation: { id: 'op-competing', phase } } },
    ]),
    ['failed pending sync', { isError: false, json: { status: 'ok', pendingSync: { operationId: 'op-competing', phase: 'failed' } } }],
  ];
  for (const [name, status] of statuses) {
    await t.test(name, async () => {
      const session = makeMockSession([refusedSync(), status]);
      await assert.rejects(() => settleSync(session, '/tmp/fake-repo', {
        sleep: async () => {},
      }), /Sync operation failed/);
      assert.deepEqual(session.calls.map(call => call.args.action), ['sync', 'status']);
    });
  }
});

test('settleSync never re-admits after an accepted operation encounters a blocked status', async () => {
  const session = makeMockSession([
    { isError: false, json: { status: 'ok', pendingSync: { operationId: 'op-own', phase: 'queued' } } },
    refusedSync(),
  ]);
  await assert.rejects(() => settleSync(session, '/tmp/fake-repo', {
    sleep: async () => {},
  }), /Sync operation failed/);
  assert.deepEqual(session.calls.map(call => call.args.action), ['sync', 'status']);
});

test('settleSync propagates transport errors without retrying admission', async t => {
  for (const stage of ['request', 'status']) {
    await t.test(stage, async () => {
      const failure = new Error('transport failed during ' + stage);
      const fail = () => { throw failure; };
      const session = makeMockSession(stage === 'request' ? [fail] : [refusedSync(), fail]);
      await assert.rejects(() => settleSync(session, '/tmp/fake-repo', {
        sleep: async () => {},
      }), error => error === failure);
      assert.deepEqual(session.calls.map(call => call.args.action), stage === 'request'
        ? ['sync']
        : ['sync', 'status']);
    });
  }
});

test('local runtime mode requires explicit model paths and prevents env layering from defeating freshnessMode', () => {
  assert.throws(
    () => buildSessionEnvironment({
      stateRoot: '/tmp/state',
      roots: ['/tmp/repo'],
      armEnv: { SATORI_RERANKER_PROVIDER: 'lateon' },
      freshnessMode: 'production_watcher',
      runtimeMode: 'local',
      localArtifacts: { potionHelperPath: '/tmp/helper', potionModelPath: null, lateonModelPath: null },
    }),
    /explicit --model-root/i,
  );

  // Even if baseProcessEnv or armEnv tries to force MCP_ENABLE_WATCHER=false,
  // production_watcher wins; and conservative_scan always enforces false.
  const localArtifacts = {
    potionHelperPath: '/tmp/models/satori-potion',
    potionModelPath: '/tmp/models/potion/potion-code-16M-v2',
    lateonModelPath: '/tmp/models/lateon/LateOn-Code-edge',
  };
  const prodEnv = buildSessionEnvironment({
    stateRoot: '/tmp/state',
    roots: ['/tmp/repo'],
    armEnv: { SATORI_RERANKER_PROVIDER: 'lateon', MCP_ENABLE_WATCHER: 'false' },
    freshnessMode: 'production_watcher',
    runtimeMode: 'local',
    localArtifacts,
    baseProcessEnv: { MCP_ENABLE_WATCHER: 'false' },
  });
  assert.equal(prodEnv.MCP_ENABLE_WATCHER, 'true');
  assert.equal(prodEnv.POTION_MODEL_PATH, localArtifacts.potionModelPath);

  const scanEnv = buildSessionEnvironment({
    stateRoot: '/tmp/state',
    roots: ['/tmp/repo'],
    armEnv: { SATORI_RERANKER_PROVIDER: 'none', MCP_ENABLE_WATCHER: 'true' },
    freshnessMode: 'conservative_scan',
    runtimeMode: 'local',
    localArtifacts,
    baseProcessEnv: { MCP_ENABLE_WATCHER: 'true' },
  });
  assert.equal(scanEnv.MCP_ENABLE_WATCHER, 'false');
});

test('runQualificationQuery captures same-request freshness/publication and keeps stale, unknown, or drifted cases as failures without shrinking denominator', async () => {
  const queryCase = {
    id: 'q1',
    tags: ['ts'],
    query: 'where does X happen',
    acceptable: [{ pathRegex: '^src/x\\.ts$', symbolRegex: '^runX$' }],
  };
  const classify = () => 'srcRuntime';

  const makeHitResp = (overrides = {}) => ({
    isError: false,
    text: '',
    json: {
      status: 'ok',
      publication: { publicationId: 'pub-1' },
      freshnessDecision: { mode: 'verified' },
      results: [{ target: { file: 'src/x.ts' }, symbolKind: 'function', displayLabel: 'function runX' }],
      hints: { debugSearch: { rerank: { applied: true, orderAuthority: 'reranker_order' }, phaseTimingsMs: { rerank: 120 } } },
      ...overrides,
    },
  });

  // 1. Healthy same-request capture
  const okRow = await runQualificationQuery({
    session: makeMockSession([makeHitResp()]),
    repoPath: '/tmp/repo',
    queryCase,
    expectedPublicationId: 'pub-1',
    classifyPathCategory: classify,
  });
  assert.equal(okRow.failed, false);
  assert.equal(okRow.score.strictRank, 1);
  assert.equal(okRow.freshnessMode, 'verified');

  // 2. Missing same-request freshness -> unknown & failed
  const missingFreshRow = await runQualificationQuery({
    session: makeMockSession([makeHitResp({ freshnessDecision: undefined })]),
    repoPath: '/tmp/repo',
    queryCase,
    expectedPublicationId: 'pub-1',
    classifyPathCategory: classify,
  });
  assert.equal(missingFreshRow.freshnessMode, 'unknown');
  assert.equal(missingFreshRow.failed, true);

  // 3. Stale served_previous_generation -> failed
  const staleRow = await runQualificationQuery({
    session: makeMockSession([makeHitResp({ freshnessDecision: { mode: 'served_previous_generation' } })]),
    repoPath: '/tmp/repo',
    queryCase,
    expectedPublicationId: 'pub-1',
    classifyPathCategory: classify,
  });
  assert.equal(staleRow.failed, true);
  assert.equal(staleRow.failureReason, 'stale_previous_generation');

  // 4. Publication drift -> invalidated & failed
  const driftRow = await runQualificationQuery({
    session: makeMockSession([makeHitResp({ publication: { publicationId: 'pub-drifted' } })]),
    repoPath: '/tmp/repo',
    queryCase,
    expectedPublicationId: 'pub-1',
    classifyPathCategory: classify,
  });
  assert.equal(driftRow.failed, true);
  assert.match(driftRow.failureReason, /publication_drift/);

  // Denominator stays 4; only okRow counts as a hit
  const summary = summarizeArmRepo([okRow, missingFreshRow, staleRow, driftRow]);
  assert.equal(summary.queries, 4);
  assert.equal(summary.failedCount, 3);
  assert.equal(summary.hitAt1, 1);
  assert.equal(summary.staleReads, 1);
  assert.equal(summary.unknownFreshnessReads, 1);
});

test('runWithManagedSession closes owned session deterministically on body failure and cancellation', async () => {
  let closed = false;
  await assert.rejects(
    () => runWithManagedSession(
      async () => ({
        pid: 99999999,
        async close() { closed = true; },
      }),
      async () => {
        throw new Error('injected_worker_fault');
      },
    ),
    /injected_worker_fault/,
  );
  assert.equal(closed, true);

  let normalClosed = false;
  const { result, processLifecycle } = await runWithManagedSession(
    async () => ({
      pid: 99999999,
      async close() { normalClosed = true; },
    }),
    async () => 'ok',
  );
  assert.equal(result, 'ok');
  assert.equal(normalClosed, true);
  assert.deepEqual(processLifecycle.remainingPids, []);
});

test('eval-capture-dir flag isolation: clean timings strip SATORI_EVAL_CAPTURE_DIR and debugCandidateLimit stays 80 by default', async () => {
  const defaultArgs = parseBenchmarkArgs([]);
  assert.equal(defaultArgs.evalCaptureDir, null);

  const captureArgs = parseBenchmarkArgs(['--eval-capture-dir', '/tmp/satori-eval-captures']);
  assert.equal(captureArgs.evalCaptureDir, path.resolve('/tmp/satori-eval-captures'));

  // Even when inherited baseProcessEnv sets SATORI_EVAL_CAPTURE_DIR, clean timing sessions strip it!
  const cleanEnv = buildSessionEnvironment({
    stateRoot: '/tmp/state',
    roots: ['/tmp/repo'],
    armEnv: { SATORI_RERANKER_PROVIDER: 'lateon' },
    freshnessMode: 'production_watcher',
    runtimeMode: 'local',
    localArtifacts: {
      potionModelPath: '/tmp/potion',
      potionHelperPath: '/tmp/potion-helper',
      lateonModelPath: '/tmp/lateon',
    },
    evalCaptureDir: null,
    baseProcessEnv: { SATORI_EVAL_CAPTURE_DIR: '/tmp/stale-inherited', SATORI_EVAL_FORCE_RERANK: 'full24' },
  });
  assert.equal('SATORI_EVAL_CAPTURE_DIR' in cleanEnv, false);
  assert.equal('SATORI_EVAL_FORCE_RERANK' in cleanEnv, false);

  const captureEnv = buildSessionEnvironment({
    stateRoot: '/tmp/state',
    roots: ['/tmp/repo'],
    armEnv: { SATORI_RERANKER_PROVIDER: 'lateon' },
    freshnessMode: 'production_watcher',
    runtimeMode: 'local',
    localArtifacts: {
      potionModelPath: '/tmp/potion',
      potionHelperPath: '/tmp/potion-helper',
      lateonModelPath: '/tmp/lateon',
    },
    evalCaptureDir: '/tmp/satori-eval-captures/live',
    baseProcessEnv: { SATORI_EVAL_FORCE_RERANK: 'adaptive' },
  });
  assert.equal(captureEnv.SATORI_EVAL_CAPTURE_DIR, '/tmp/satori-eval-captures/live');
  assert.equal('SATORI_EVAL_FORCE_RERANK' in captureEnv, false);

  const seenPayloads = [];
  const fakeSession = {
    async call(_tool, args) {
      seenPayloads.push(args);
      return {
        isError: false,
        text: '',
        json: {
          status: 'ok',
          publication: { publicationId: 'pub-1' },
          freshnessDecision: { mode: 'verified' },
          results: [{ target: { file: 'src/x.ts' }, symbolKind: 'function', displayLabel: 'function runX' }],
          hints: { debugSearch: { rerank: { applied: true, orderAuthority: 'reranker_order' }, phaseTimingsMs: { rerank: 50 } } },
        },
      };
    },
  };
  await runQualificationQuery({
    session: fakeSession,
    repoPath: '/tmp/repo',
    queryCase: { id: 'q1', tags: [], query: 'find runX', acceptable: [{ pathRegex: 'x\\.ts' }] },
    expectedPublicationId: 'pub-1',
    classifyPathCategory: () => 'srcRuntime',
  });
  await runQualificationQuery({
    session: fakeSession,
    repoPath: '/tmp/repo',
    queryCase: { id: 'q2', tags: [], query: 'find runX', acceptable: [{ pathRegex: 'x\\.ts' }] },
    expectedPublicationId: 'pub-1',
    classifyPathCategory: () => 'srcRuntime',
    debugCandidateLimit: 160,
  });
  assert.equal(seenPayloads[0].debugCandidateLimit, 80);
  assert.equal('disclosureLimit' in seenPayloads[0], false);
  assert.equal(seenPayloads[1].debugCandidateLimit, 160);
  assert.equal('disclosureLimit' in seenPayloads[1], false);
});

test('capture binding uses directory deltas and isolated forced sessions receive only skipped cases', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-run-captures-'));
  try {
    const live = path.join(root, 'live');
    fs.mkdirSync(live);
    fs.writeFileSync(path.join(live, 'old.json'), '{}');
    const liveCapture = await captureQualificationQuery(live, async () => {
      fs.writeFileSync(path.join(live, 'new.json'), '{}');
      return { rerankApplied: false };
    });
    assert.equal(liveCapture.captureFile, path.join(live, 'new.json'));
    assert.equal((await captureQualificationQuery(live, async () => liveCapture.row)).captureFile, null);

    const queryCases = ['skip', 'applied', 'skip-again'].map((id) => ({
      id, query: 'same literal query', tags: [], acceptable: [],
    }));
    const rows = queryCases.map(({ id }) => ({ id, rerankApplied: id === 'applied' }));
    const manifestCases = queryCases.map(({ id, query }) => ({ id, query }));
    const events = [];
    const lifecycle = await captureForcedQueries({
      repo: { path: '/tmp/repo', queries: queryCases },
      pinnedPublicationId: 'p1',
      qualityRows: rows,
      manifestCases,
      classifyPathCategory: () => 'srcRuntime',
      openSession: (mode) => {
        let calls = 0;
        const dir = path.join(root, `forced-${mode}`);
        return {
          dir,
          open: async () => {
            events.push(`open:${mode}`);
            return {
              async call(name, args) {
                assert.equal(name, 'search_codebase');
                assert.equal(args.debugCandidateLimit, 160);
                fs.writeFileSync(path.join(dir, `capture-${++calls}.json`), '{}');
                events.push(`search:${mode}`);
                return { json: { status: 'ok', freshnessDecision: { mode: 'verified' }, results: [] } };
              },
              async close() { events.push(`close:${mode}`); },
            };
          },
        };
      },
    });
    assert.equal(lifecycle.length, 2);
    assert.deepEqual(events, [
      'open:adaptive', 'search:adaptive', 'search:adaptive', 'close:adaptive',
      'open:full24', 'search:full24', 'search:full24', 'close:full24',
    ]);
    assert.equal(manifestCases[0].forcedAdaptiveFile, 'forced-adaptive/capture-1.json');
    assert.equal(manifestCases[2].forcedAdaptiveFile, 'forced-adaptive/capture-2.json');
    assert.equal(manifestCases[0].forcedFull24File, 'forced-full24/capture-1.json');
    assert.equal(manifestCases[2].forcedFull24File, 'forced-full24/capture-2.json');
    assert.equal(manifestCases[1].forcedAdaptiveFile, undefined);
    assert.equal(manifestCases[1].forcedFull24File, undefined);
    assert.deepEqual(rows.map(({ rerankApplied }) => rerankApplied), [false, true, false]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
