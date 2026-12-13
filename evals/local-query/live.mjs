// Run against the same packed environment and frozen seed manifests as bench.mjs.
// node evals/local-query/live.mjs "$ENV_MANIFEST" "$SEEDS_MANIFEST" "$scratch/data" lance mixed bm25 identifiers
// Each arm uses a fresh direct MCP engine with private publication copies. No installed files are edited.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { project, terms } from './publication.mjs';
import { loadavg } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { buildIsolatedEnvironment, loadSdk } from '../runtime-memory/session.mjs';
import { LinuxProcessLedger, startBufferedSampling } from '../runtime-memory/process-evidence.mjs';
import { rebuildValidInPlaceSnapshots } from '../runtime-memory/exp-32a-treatments.mjs';
import { createRegistration } from '../runtime-memory/workload.mjs';
import { scoreRankedHits } from '../reranker-benchmark/qualify.mjs';

const [environment, seeds, data, ...arms] = process.argv.slice(2);
assert(arms.length && arms.every(a => ['lance', 'mixed', 'bm25', 'identifiers'].includes(a)));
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
  for (const { name } of cases) await restore(repos[name], stateRoot, arm);
  await rebuildValidInPlaceSnapshots({ envManifest, stateRoot, names: cases.map(c => c.name) });
  const config = join(dir, 'config.json');
  const log = join(dir, 'calls.jsonl');
  const { runtimeEntry, coreEntry } = envManifest;
  fs.writeFileSync(config, JSON.stringify({ arm, binary, runtimeEntry, coreEntry, log }));
  const { env } = buildIsolatedEnvironment({
    stateRoot, roots: cases.map(({ name }) => repos[name].path), managedEnv: {}, runtimeEnv: envManifest.managedEnv,
    baseProcessEnv: { PATH: process.env.PATH, HOME: envManifest.homeDir, LANG: 'C.UTF-8', LOCAL_QUERY_CONFIG: config },
  });
  const transport = new StdioClientTransport({
    command: process.execPath, args: ['--import', join(import.meta.dirname, 'live-adapter.mjs'), runtimeEntry],
    env, stderr: 'pipe',
  });
  let errors = '';
  transport.stderr.on('data', chunk => { errors = (errors + chunk).slice(-2500); });
  const client = new Client({ name: 'local-query-eval', version: '1.0.0' });
  const rows = [];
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
    const requests = fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const calls = {};
    for (const { op } of requests) calls[op] = (calls[op] ?? 0) + 1;
    const first = rows.filter(x => x.pass === 0);
    const count = k => first.filter(x => x.strictRank && x.strictRank <= k).length;
    const summary = { arm, load, peakTreePssMiB, calls, first: count(1), top5: count(5), top10: count(10),
      mrr: first.reduce((s, x) => s + (x.strictRank ? 1 / x.strictRank : 0), 0) / first.length };
    console.log(JSON.stringify(summary));
    fs.writeFileSync(join(data, arm + '.json'), JSON.stringify({ ...summary, rows, requests }));
    assert(!calls.error);
    if (arm !== 'lance') assert(calls.dense && calls.nav, 'native path was not exercised');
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

if (arms.some(a => a !== 'lance')) {
  execFileSync('rustc', ['--edition=2021', '-O', '-Dwarnings', '-C', 'target-cpu=native', join(import.meta.dirname, 'rust.rs'), '-o', binary]);
}
for (const arm of arms) {
  const dir = fs.mkdtempSync(resolve(data, 'trial-'));
  try { await run(arm, dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
