import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { sha256 } from '../runtime-memory/runner-support.mjs';

// A small, fixed Go + TypeScript repository. No API calls, model downloads,
// or access to a user's existing index. These specific outcomes are the oracle,
// even if both builds agree on a wrong result.
export const fixture = {
  files: {
    'go.mod': 'module example.org/slice\n\ngo 1.22\n',
    'helper.go': 'package slice\n\nfunc Run() int { return 42 }\n',
    'main.go': 'package slice\n\nfunc Start() int { return Run() }\n',
    'tsconfig.json': '{"compilerOptions":{"types":[]},"include":["*.ts"]}\n',
    'helper.ts': 'export function Run(): string { return "satorislicebefore"; }\n',
    'entry.ts': 'import { Run } from "./helper";\nexport function Start(): string { return Run(); }\n',
    // Keep the document lengths alike. Only the first has two keyword matches.
    'labels.ts': 'export const firstLabel = "slicecommon slicecommon";\n',
    'notes.ts': 'export const otherLabel = "slicecommon slicefiller";\n',
  },
  editPath: 'helper.ts',
  initial: 'satorislicebefore',
  edited: 'satorisliceafter',
  rankQuery: 'slicecommon',
  warmRepetitions: 12,
};
export const edit = fixture.files[fixture.editPath].replace(fixture.initial, fixture.edited);

// Product expectations are authored from fixture source and the CLI contract,
// never from the baseline. Full ordered outputs still have a parity check.
export const cliCase = 'cli.failed-index-operation';
export const outcomeContracts = [
  { id: 'search.initial', expected: { file: 'helper.ts', containsMarker: true } },
  { id: 'search.after-edit', expected: { file: 'helper.ts', containsMarker: true } },
  { id: 'search.removed-marker', expected: [] },
  { id: 'search.ordered-files', expected: ['labels.ts', 'notes.ts'] },
  { id: 'sync.applied-edit', expected: { added: 0, removed: 0, modified: 1 } },
  { id: 'sync.unrelated-go-call', expected: { before: true, after: true } },
  {
    id: cliCase,
    expected: { exitCode: 1, failureDiagnostic: true, phase: 'failed', calls: ['reindex', 'status'] },
  },
];

export const checkNames = ['packedIndex', 'fullVsSync', 'orderedSearch', 'editVisible', 'reopen',
  'nativeWireError', 'failedSyncKeepsIndex', 'cancelledSyncKeepsIndex'];
export const metrics = ['startupMs', 'createMs', 'editToAnswerMs', 'warmMs', 'queriesPerSecond'];
const send = value => process.send?.(value);

export function searchOutcomes({ before, after, ordering }) {
  function firstHit(hits, marker) {
    return hits.length ? { file: hits[0].relativePath, containsMarker: hits[0].content.includes(marker) } : null;
  }
  return {
    'search.initial': firstHit(before, fixture.initial),
    'search.after-edit': firstHit(after, fixture.edited),
    'search.ordered-files': ordering.map(hit => hit.relativePath),
  };
}

// Mirror packages/cli/src/index.test.ts's failed-operation case through the
// built CLI. Fake only the server reply; observe the real CLI exit and output.
async function observeCli(build, workspace) {
  const { runCli } = await import(pathToFileURL(path.join(build, 'packages/cli/dist/index.js')));
  let stdout = '', stderr = '';
  const calls = [];
  const exitCode = await runCli(['manage_index', '--action', 'reindex', '--path', workspace], {
    serverCommand: process.execPath, manageIndexPollIntervalMs: 1, diagnosticsPath: null,
    writeStdout: chunk => { stdout += chunk; },
    writeStderr: chunk => { stderr += chunk; },
    connectSession: async () => ({
      async listTools() {
        return { tools: [{ name: 'manage_index', inputSchema: {
          type: 'object', properties: { path: { type: 'string' }, action: { type: 'string' } },
          required: ['path', 'action'],
        } }] };
      },
      async callTool(tool, { action }) {
        assert(tool === 'manage_index' && calls.length < 4);
        calls.push(action);
        const phase = action === 'reindex' ? 'accepted' : 'failed';
        return { isError: false, content: [{ type: 'text', text: JSON.stringify({ status: 'ok', operation: { phase } }) }] };
      },
      async close() {},
    }),
  });
  let phase = null;
  try {
    const payload = JSON.parse(stdout);
    phase = JSON.parse(payload.content[0].text).operation?.phase ?? null;
  } catch { /* Missing or invalid output is recorded as a contract violation. */ }
  return {
    exitCode, failureDiagnostic: stderr.includes('E_TOOL_ERROR manage_index operation phase=failed'),
    phase, calls,
  };
}

function canonical(value) {
  if (value instanceof Map) return canonical([...value].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  }
  return value;
}

async function run(build, workspace, state, verify) {
  assert(!fs.existsSync(state), 'trial state must start empty');
  fs.mkdirSync(state, { mode: 0o700 });
  fs.mkdirSync(workspace, { recursive: true, mode: 0o700 });
  for (const [name, content] of Object.entries(fixture.files)) {
    fs.writeFileSync(path.join(workspace, name), content);
  }
  const require = createRequire(path.join(build, 'packages/core/package.json'));
  const { Context, EMBEDDING_NORMALIZATION_POLICY_VERSION } = require('./dist/index.js');
  const { NativeVectorDatabase } = require('./dist/native.js');
  const { RootMutationRuntime } = require('./dist/generation/root-mutation-runtime.js');
  const { readRelationshipSidecar } = require('./dist/symbols/sidecar-reads.js');
  const { readNavigationSnapshot } = require('./dist/navigation/snapshot.js');
  const { lookupRegistrySymbol } = require('./dist/navigation/snapshot-index.js');
  const { NavigationPack, QUERY_INDEX } = require('./dist/symbols/navigation-pack.js');
  const { decodeSnapshot } = require('./dist/navigation/snapshot-codec.js');
  const { queryExecutable } = require('./dist/vectordb/native-artifact.js');
  const resolveNative = fs.realpathSync(queryExecutable());
  assert.equal(resolveNative, path.join(build, `packages/native-linux-${process.arch}/assets/local-query/query`),
    'the build resolved a native worker from outside its own checkout');

  let inject = null;
  let injected = false;
  function open(dir) {
    process.env.SATORI_STATE_ROOT = dir;
    const runtime = new RootMutationRuntime({ stateDir: path.join(dir, 'mutations') });
    const database = new NativeVectorDatabase({ databasePath: path.join(dir, 'vectors') });
    const embedding = {
      getDimension: () => 4,
      detectDimension: async () => 4,
      getProvider: () => 'slice-fixture',
      getIdentity: () => ({
        provider: 'slice-fixture', model: 'slice-fixture', dimension: 4,
        artifactDigest: null, normalizationPolicy: EMBEDDING_NORMALIZATION_POLICY_VERSION,
      }),
      embedQuery: async text => ({
        vector: [...Buffer.from(sha256(text).slice(0, 8), 'hex')].map(x => x / 255 + 0.01), dimension: 4,
      }),
      async embedDocuments(texts) {
        if (inject && texts.some(text => text.includes('satorisliceinjected'))) {
          injected = true;
          if (inject === 'failure') throw Error('slice fixture: injected embedding error');
          const active = runtime.getActiveMutation(workspace);
          assert(active && runtime.requestCancellation(active.id, 'slice fixture: cancel sync'));
        }
        return Promise.all(texts.map(text => this.embedQuery(text)));
      },
    };
    const ctx = new Context({
      embedding, vectorDatabase: database, vectorStoreProvider: 'Native',
      symbolRegistryStateRoot: path.join(dir, 'navigation'), indexPolicyStateRoot: path.join(dir, 'policy'),
      rootMutationRuntime: runtime,
    });
    return { ctx, runtime, async close() { try { await ctx.dispose(); } finally { await database.close(); } } };
  }

  async function search(ctx, query) {
    const hits = await ctx.semanticSearch({
      codebasePath: workspace, query, topK: 8, retrievalMode: 'lexical', lexicalMatchMode: 'all_terms',
      scorePolicy: { kind: 'topk_only' },
    });
    return hits.map(({ relativePath, startLine, endLine, content, score, symbolLabel }) => {
      assert(Number.isFinite(score) && relativePath && content);
      return { relativePath, startLine, endLine, content, score, symbolLabel: symbolLabel ?? null };
    });
  }

  async function publication(ctx) {
    const current = ctx.getCurrentPublication(workspace);
    assert(current, 'no published index');
    const address = ctx.getPublicationNavigationAddress(current);
    assert(address);
    const input = { normalizedRootPath: workspace, ...address };
    const snapshot = await readNavigationSnapshot(input);
    assert(snapshot, 'must open verified packed index, not fall back');
    const graph = await readRelationshipSidecar(input);
    assert.equal(graph.status, 'ok');
    const registry = snapshot.registry.registry;
    const goCall = graph.records.some(edge => {
      if (edge.file !== 'main.go' || edge.type !== 'CALLS' || !edge.sourceInstanceId || !edge.targetInstanceId) return false;
      const source = lookupRegistrySymbol(registry, edge.sourceInstanceId);
      const target = lookupRegistrySymbol(registry, edge.targetInstanceId);
      return source?.name === 'Start' && target?.name === 'Run' && target.file === 'helper.go';
    });
    const pack = await NavigationPack.open(address.navigationRoot);
    try {
      const data = decodeSnapshot(await pack.read(QUERY_INDEX));
      // Compare the packed rows, their order and lookup directories bit for bit.
      // The snapshot header contains machine/file-specific witnesses, not answers.
      return {
        id: current.id, goCall,
        evidence: {
          chunks: current.publication.vector.totalChunks,
          symbols: sha256(data.symbols.bytes), edges: sha256(data.edges.bytes),
          symbolOffsets: sha256(Buffer.from(data.symbols.offsets.buffer)),
          edgeOffsets: sha256(Buffer.from(data.edges.offsets.buffer)),
          claims: sha256(data.claims), directory: sha256(data.directory),
          graph: sha256(JSON.stringify(canonical([graph.records, graph.analysisByFile]))),
        },
      };
    } finally { await pack.file.close(); }
  }

  const metrics = {};
  let live = open(state);
  try {
    send({ phase: 'ready' });
    let start = performance.now();
    await live.ctx.indexCodebase(workspace);
    metrics.createMs = performance.now() - start;
    const before = await search(live.ctx, fixture.initial);
    const initial = await publication(live.ctx);
    send({ phase: 'edit' });
    start = performance.now();
    fs.writeFileSync(path.join(workspace, fixture.editPath), edit);
    const sync = await live.ctx.reindexByChange(workspace);
    const { added, removed, modified } = sync;
    const after = await search(live.ctx, fixture.edited);
    metrics.editToAnswerMs = performance.now() - start;
    const stale = await search(live.ctx, fixture.initial);
    const syncedId = live.ctx.getCurrentPublication(workspace)?.id;
    assert(syncedId && syncedId !== initial.id);
    const ordering = await search(live.ctx, fixture.rankQuery);

    send({ phase: 'warm' });
    const warmMs = [];
    start = performance.now();
    for (let i = 0; i < fixture.warmRepetitions; i++) {
      const at = performance.now();
      const hits = await search(live.ctx, fixture.rankQuery);
      warmMs.push(performance.now() - at);
      assert.deepEqual(hits, ordering);
    }
    metrics.queriesPerSecond = fixture.warmRepetitions * 1000 / (performance.now() - start);
    metrics.warmMs = warmMs;
    // Memory sampling ends with the measured workload, while this process
    // is still live. The evidence reads/drain below are not timed.
    if (!verify) send({ phase: 'timing-complete' });
    // Sync publishes before the optional snapshot receipt settles. Close the
    // Context (its documented drain) before requiring a verified cold read.
    await live.close();
    live = open(state);
    const synced = await publication(live.ctx);
    assert.equal(synced.id, syncedId);
    const evidence = { before, after, ordering, initial: initial.evidence, synced: synced.evidence };
    const outcomes = {
      ...searchOutcomes(evidence),
      'search.removed-marker': stale.map(hit => hit.relativePath),
      'sync.applied-edit': { added, removed, modified },
      'sync.unrelated-go-call': { before: initial.goCall, after: synced.goCall },
    };
    if (!verify) return { evidence, outcomes, metrics };

    for (const mode of ['failure', 'cancellation']) {
      inject = mode;
      injected = false;
      fs.writeFileSync(path.join(workspace, fixture.editPath), edit.replace(fixture.edited, 'satorisliceinjected'));
      await assert.rejects(live.ctx.reindexByChange(workspace),
        mode === 'failure' ? /injected embedding error/ : /cancel/i);
      assert(injected, 'injection did not reach in-flight work');
      assert.equal(live.ctx.getCurrentPublication(workspace)?.id, synced.id);
      assert.equal(live.runtime.getActiveMutation(workspace), undefined, 'failed write retained its mutation lease');
    }
    inject = null;
    fs.writeFileSync(path.join(workspace, fixture.editPath), edit);
    await live.close();
    live = open(state);
    assert.equal(live.ctx.getCurrentPublication(workspace)?.id, synced.id);
    assert.deepEqual((await publication(live.ctx)).evidence, synced.evidence);
    assert.deepEqual(await search(live.ctx, fixture.edited), after);

    const fullDir = path.join(state, 'rebuild');
    const full = open(fullDir);
    try {
      await full.ctx.indexCodebase(workspace);
      assert.deepEqual((await publication(full.ctx)).evidence, synced.evidence, 'sync differs from a clean rebuild');
      assert.deepEqual(await search(full.ctx, fixture.edited), after);
      assert.deepEqual(await search(full.ctx, fixture.rankQuery), ordering);
    } finally { await full.close(); }

    const bad = path.join(state, 'rejected.pack');
    assert.throws(() => execFileSync(resolveNative, ['pack-navigation', bad], {
      input: Buffer.alloc(0), timeout: 3000, stdio: ['pipe', 'pipe', 'pipe'],
    }), error => error.status === 1 && error.stdout.length === 0 && /^error:/m.test(String(error.stderr)));
    assert(!fs.existsSync(bad), 'malformed native frame left an output');
    outcomes[cliCase] = await observeCli(build, workspace);
    return { evidence, outcomes, checks: checkNames };
  } finally { await live.close(); }
}

if (process.send && path.resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  // Wait for cleanup even when the last native handle has been unref'ed.
  process.channel.ref();
  const [build, workspace, state, mode] = process.argv.slice(2);
  assert(mode === 'verify' || mode === 'measure');
  run(build, workspace, state, mode === 'verify').then(
    result => send({ result }),
    error => { send({ error: error.stack ?? String(error) }); process.exitCode = 1; },
  ).finally(() => process.disconnect());
}
