// Run against the same packed environment and frozen seed manifests as bench.mjs.
// node evals/local-query/live.mjs "$ENV_MANIFEST" "$SEEDS_MANIFEST" "$scratch/data" lance native
// Each arm uses a fresh direct MCP engine with private publication copies. No installed files are edited.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { ensureIndexed, settleSync } from '../reranker-benchmark/run.mjs';
import { project, terms } from './publication.mjs';
import { loadavg } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { buildIsolatedEnvironment, loadSdk } from '../runtime-memory/session.mjs';
import { LinuxProcessLedger, startBufferedSampling } from '../runtime-memory/process-evidence.mjs';
import { rebuildValidInPlaceSnapshots } from '../runtime-memory/exp-32a-treatments.mjs';
import { createRegistration } from '../runtime-memory/workload.mjs';
import { scoreRankedHits } from '../reranker-benchmark/qualify.mjs';

const [environment, seeds, data, ...arms] = process.argv.slice(2);
assert(arms.length && arms.every(a => ['native', 'lance', 'mixed', 'bm25', 'identifiers'].includes(a)));
const read = file => JSON.parse(fs.readFileSync(file));
const envManifest = read(environment);
const { repos } = read(seeds);
const cases = createRegistration().workload.repos;
const median = xs => xs.toSorted((a, b) => a - b)[Math.floor(xs.length / 2)];
fs.mkdirSync(data, { recursive: true, mode: 0o700 });
const binary = resolve(data, 'live-rust');
const { Client, StdioClientTransport } = loadSdk(join(envManifest.repoRoot, 'packages/mcp/package.json'));

const require = createRequire(envManifest.coreEntry);
const { JsonNavigationStore } = require(envManifest.coreEntry);
const { resolvePublicationGenerationRoot } = require(join(dirname(envManifest.coreEntry), 'generation/publication-store.js'));

// Replay the sealed inputs of each frozen generation in a private copy. The
// publication lifecycle test separately exercises full indexing and delta sync.
async function restore(seed, stateRoot, arm) {
  assert.equal(execFileSync('git', ['-C', seed.path, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), seed.sourceHead);
  const generation = resolvePublicationGenerationRoot(seed.path, seed.publicationId, stateRoot);
  const source = resolvePublicationGenerationRoot(seed.path, seed.publicationId, seed.seedDir);
  const descriptor = join(source, 'publication.json');
  const pub = read(descriptor);
  assert.equal(pub.id, seed.publicationId);
  assert.equal(pub.status, 'complete');
  assert.equal(pub.canonicalRoot, seed.path);
  assert.equal(pub.vector.collectionName, seed.artifacts.collectionName);
  assert.equal(pub.git.commit, seed.sourceHead);
  assert.equal(pub.git.dirty, false);
  for (const part of ['publications', 'vector', 'typescript-resolution']) {
    const src = join(seed.seedDir, part);
    if (fs.existsSync(src)) fs.cpSync(src, join(stateRoot, part), {
      recursive: true, mode: fs.constants.COPYFILE_FICLONE, filter: file => file !== descriptor,
    });
  }
  if (arm !== 'lance') {
    const analyzer = arm === 'identifiers' ? arm : 'bm25';
    const tokenize = arm === 'identifiers'
      ? require(join(dirname(envManifest.runtimeEntry), 'core/search-symbol-metadata-bm25.js')).tokenizeMetadataField
      : terms;
    const database = await require('@lancedb/lancedb').connect(join(stateRoot, 'vector/lancedb'));
    const start = performance.now();
    try {
      await project({ binary, database, store: new JsonNavigationStore({ persistentSnapshots: false }), analyzer, tokenize,
        candidate: {
          ...pub.vector, format: pub.format, policyHash: pub.policy.policyHash,
          navigation: { normalizedRootPath: seed.path, publicationId: pub.id,
            navigationRoot: join(generation, 'navigation'), relationshipManifestHash: pub.navigation.relationshipManifestHash },
        },
      });
    } finally { database.close(); }
    console.log(arm, seed.repo, 'projection ms', Math.round(performance.now() - start),
      'bytes', fs.statSync(join(generation, 'query.db')).size);
  }
  fs.copyFileSync(descriptor, join(generation, 'publication.json'), fs.constants.COPYFILE_EXCL);
}

async function run(arm, dir) {
  const stateRoot = join(dir, 'state');
  if (arm !== 'native') {
    for (const { name } of cases) await restore(repos[name], stateRoot, arm);
    await rebuildValidInPlaceSnapshots({ envManifest, stateRoot, names: cases.map(c => c.name) });
  }
  const config = join(dir, 'config.json');
  const log = join(dir, 'calls.jsonl');
  const { runtimeEntry, coreEntry } = envManifest;
  fs.writeFileSync(config, JSON.stringify({ arm, binary, runtimeEntry, coreEntry, log }));
  const { env } = buildIsolatedEnvironment({
    stateRoot, roots: cases.map(({ name }) => repos[name].path), managedEnv: {}, runtimeEnv: envManifest.managedEnv,
    baseProcessEnv: { PATH: process.env.PATH, HOME: envManifest.homeDir, LANG: 'C.UTF-8', LOCAL_QUERY_CONFIG: config },
  });
  const args = ['--import', join(import.meta.dirname, 'live-adapter.mjs'), runtimeEntry];
  if (arm === 'native') {
    delete env.LANCEDB_PATH;
    delete env.LOCAL_QUERY_CONFIG;
    env.VECTOR_STORE_PROVIDER = 'Native';
    env.SATORI_VECTOR_PATH = join(stateRoot, 'vector/native');
    args.splice(0, args.length, resolve('packages/mcp/dist/index.js'));
    await indexNative(env, args);
  }
  const transport = new StdioClientTransport({
    command: process.execPath, args,
    env, stderr: 'pipe',
  });
  let errors = '';
  transport.stderr.on('data', chunk => { errors = (errors + chunk).slice(-2500); });
  const client = new Client({ name: 'local-query-eval', version: '1.0.0' });
  const rows = [];
  const store = join(stateRoot, 'vector', arm === 'native' ? 'native' : 'lancedb');
  const vectorBytes = Number(execFileSync('du', ['-sb', store], { encoding: 'utf8' }).split('\t')[0]);
  const load = loadavg();
  const ledger = new LinuxProcessLedger();
  let sampler;
  try {
    await client.connect(transport);
    ledger.addRoot(transport.pid, 'engine');
    sampler = startBufferedSampling(ledger, () => 'search');
    const call = async (name, query) => {
      const start = performance.now();
      const res = await client.callTool({ name: 'search_codebase', arguments: { path: repos[name].path, query, limit: 10 } });
      const ms = performance.now() - start;
      const text = res.content[0].text;
      assert(!res.isError, text.slice(0, 480));
      const result = JSON.parse(text);
      assert(result.status === 'ok' && result.results.length > 0, text.slice(0, 480));
      assert.equal(result.codebaseRoot, repos[name].path);
      return { ms, hits: result.results };
    };
    for (const { name } of cases) await call(name, 'Find implementation that validates input and returns a result');
    for (let pass = 0; pass < 3; pass++) {
      const times = [];
      for (const { name, queries } of cases) {
        for (const query of queries) {
          const { ms, hits } = await call(name, query.query);
          const { strictRank } = scoreRankedHits(query, hits);
          rows.push({ id: query.id, pass, ms, strictRank, first: hits[0].target });
          times.push(ms);
        }
      }
      console.log(arm, pass, 'p50', median(times).toFixed(1), 'ms');
    }
    const { samples, errors: samplingErrors, lostSamples } = sampler.stop();
    assert.equal(lostSamples, 0);
    assert.deepEqual(samplingErrors, []);
    assert.deepEqual(samples.flatMap(sample => sample.errors), []);
    const peakTreePssMiB = Math.max(...samples.map(sample => sample.pssMiB));
    const requests = arm === 'native' ? [] : fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const calls = {};
    for (const { op } of requests) calls[op] = (calls[op] ?? 0) + 1;
    const first = rows.filter(x => x.pass === 0);
    const count = k => first.filter(x => x.strictRank && x.strictRank <= k).length;
    const summary = { arm, load, vectorBytes, peakTreePssMiB, calls, first: count(1), top5: count(5), top10: count(10),
      mrr: first.reduce((s, x) => s + (x.strictRank ? 1 / x.strictRank : 0), 0) / first.length };
    console.log(JSON.stringify(summary));
    fs.writeFileSync(join(data, arm + '.json'), JSON.stringify({ ...summary, rows, requests }));
    assert(!calls.error);
    if (arm === 'native') assert(fs.readdirSync(env.SATORI_VECTOR_PATH).filter(f => f.endsWith('.sqi')).length >= cases.length);
    else if (arm !== 'lance') assert(calls.dense && calls.nav, 'native path was not exercised');
    if (arm === 'bm25' || arm === 'identifiers') {
      for (const mode of ['all_terms', 'any_terms']) {
        assert(requests.some(r => r.op === 'lex' && r.match === mode), 'missing native ' + mode);
      }
      for (const { pid } of requests.filter(r => r.op === 'worker')) {
        assert(samples.some(s => s.processes.some(p => p.pid === pid)), 'worker missing from memory samples');
      }
      assert(!calls.retrieveDense && !calls.retrieveLexical, 'unexpected LanceDB retrieval fallback');
    }
  } catch (error) {
    console.error(errors);
    throw error;
  } finally {
    sampler?.stop();
    await client.close();
  }
}

// Build through the normal MCP publication workflow, then measure in a fresh engine.
async function indexNative(env, args) {
  for (const { name } of cases) {
    const repo = repos[name];
    assert.equal(execFileSync('git', ['-C', repo.path, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), repo.sourceHead);
    const client = new Client({ name: 'native-seed', version: '1.0.0' });
    const transport = new StdioClientTransport({ command: process.execPath, args,
      env: { ...env, SATORI_SESSION_ROOTS_JSON: JSON.stringify([repo.path]) }, stderr: 'pipe' });
    let tail = '';
    transport.stderr.on('data', chunk => { tail = (tail + chunk).slice(-1800); });
    try {
      await client.connect(transport);
      const session = { async call(tool, input) {
        const result = await client.callTool({ name: tool, arguments: input }, { timeout: 600_000 });
        const text = result.content[0].text;
        return { text, json: JSON.parse(text), isError: !!result.isError };
      } };
      const start = performance.now();
      await ensureIndexed(session, repo.path, { timeoutMs: 900_000 });
      await settleSync(session, repo.path, { timeoutMs: 300_000 });
      console.log('indexed', name, Math.round(performance.now() - start), 'ms');
    } catch (error) {
      console.error(tail);
      throw error;
    } finally { await client.close(); }
  }
}

if (arms.some(a => a !== 'lance' && a !== 'native')) {
  execFileSync('rustc', ['--edition=2021', '-O', '-Dwarnings', '-C', 'target-cpu=native', join(import.meta.dirname, 'rust.rs'), '-o', binary]);
}
for (const arm of arms) {
  const dir = fs.mkdtempSync(resolve(data, 'trial-'));
  try { await run(arm, dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
