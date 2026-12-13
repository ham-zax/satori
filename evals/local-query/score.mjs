// Check the storage contract independently. Only the final owner scorer sees labels.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { availableParallelism } from 'node:os';
import { dirname, join } from 'node:path';
import { scoreRankedHits } from '../reranker-benchmark/qualify.mjs';
import { createRegistration } from '../runtime-memory/workload.mjs';

const [data, results, manifest] = process.argv.slice(2);
assert(manifest, 'node score.mjs DATA RESULTS ENV_MANIFEST');
const read = file => JSON.parse(fs.readFileSync(file));
const lines = file => fs.readFileSync(file, 'utf8').trimEnd().split('\n');
const byScore = (a, b) => b[1] - a[1] || a[0] - b[0];
const median = values => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)];
const round = n => Number(n.toFixed(5));

function oracle(dir, count) {
  const vectors = file => {
    const buf = fs.readFileSync(join(dir, file));
    return new Float32Array(buf.buffer, buf.byteOffset, buf.length / 4);
  };
  const rows = vectors('vectors.f32');
  const queries = vectors('queries.f32');
  assert.equal(rows.length, count * 256);
  const norms = Array.from({ length: count }, (_, i) => Math.hypot(...rows.subarray(i * 256, i * 256 + 256)));
  return Array.from({ length: queries.length / 256 }, (_, q) => {
    const query = queries.subarray(q * 256, q * 256 + 256);
    const norm = Math.hypot(...query);
    const scores = norms.map((n, i) => {
      let dot = 0;
      for (let d = 0; d < 256; d++) dot += rows[i * 256 + d] * query[d];
      return n && norm ? dot / (n * norm) : 0;
    });
    return { scores, top: [...scores.entries()].sort(byScore).slice(0, 50) };
  });
}

function navSamples(dir) {
  const map = new Map(lines(join(dir, 'nav.tsv')).map(row => row.split('\t')));
  return lines(join(dir, 'keys.txt')).map(key => {
    if (!map.has(key)) {
      assert.equal(key, 's:missing');
      return [0, 0];
    }
    const buf = Buffer.from(map.get(key));
    let hash = 2166136261;
    for (const byte of buf) hash = Math.imul(hash ^ byte, 16777619);
    return [buf.length, hash >>> 0];
  });
}

function check({ events, name, engine, bytes, buildMs }, exact, nav) {
  const [open, ...rows] = events;
  const mem = rows.pop();
  assert(open.op === 'open' && mem.op === 'memory' && mem.pssKiB > 0 && mem.peakKiB > 0);
  const timing = {};
  const ranked = { dense: [], lex: [] };
  let cursor = 0;
  let maxError = 0;
  const epsilon = 2e-5; // f32 dot products and norms vs the scalar f64 scan
  for (let pass = 0; pass < 4; pass++) {
    for (const op of ['dense', 'lex', 'nav']) {
      const n = op === 'nav' ? nav.length : exact.length;
      const times = [];
      for (let i = 0; i < n; i++) {
        const row = rows[cursor++];
        assert.deepEqual([row.op, row.pass, row.i], [op, pass, i]);
        assert(Number.isFinite(row.ms) && row.ms >= 0);
        times.push(row.ms);
        if (op === 'nav') {
          assert.deepEqual([row.bytes, row.hash], nav[i]);
          continue;
        }
        const { hits } = row;
        assert(hits.length > 0 && hits.length <= 50);
        const ids = new Set(hits.map(([id]) => id));
        assert.equal(ids.size, hits.length);
        assert.deepEqual(hits, hits.toSorted(byScore));
        for (const [id, score] of hits) {
          assert(Number.isInteger(id) && id >= 0 && id < exact[i].scores.length && Number.isFinite(score));
          if (op === 'dense') maxError = Math.max(maxError, Math.abs(score - exact[i].scores[id]));
          else assert(score > 0, 'FTS returned an unscored hit');
        }
        if (op === 'dense') {
          const { top, scores } = exact[i];
          assert.equal(hits.length, top.length);
          const worst = Math.min(...hits.map(([id]) => scores[id]));
          for (const [id, score] of top) assert(ids.has(id) || score <= worst + epsilon, 'missed dense hit');
        }
        if (pass === 0) ranked[op].push(hits);
        else assert.deepEqual(hits, ranked[op][i]);
      }
      (timing[op] ??= []).push(round(median(times)));
    }
  }
  assert.equal(cursor, rows.length);
  assert(maxError <= epsilon, 'cosine error ' + maxError);
  const warmMs = Object.fromEntries(Object.entries(timing).map(([op, v]) => [op, median(v.slice(1))]));
  console.log(JSON.stringify({ name, engine, maxError, nav: nav.length, buildMs, bytes, openMs: open.ms, ...mem, timing, warmMs }));
  return ranked;
}

// Fuse ranks by owner so a long symbol cannot occupy multiple reranking slots.
function fuse(docs, dense, lex) {
  const owners = new Map();
  for (const list of [dense, lex]) {
    const seen = new Set();
    for (const [id] of list) {
      const key = docs[id].ownerSymbolInstanceId ?? docs[id].file;
      if (seen.has(key)) continue;
      seen.add(key);
      if (!owners.has(key)) owners.set(key, [id, 0]);
      owners.get(key)[1] += 1 / (60 + seen.size);
    }
  }
  return [...owners.values()].sort(byScore).map(([id]) => id);
}

const env = read(manifest);
const server = join(dirname(env.runtimeEntry), 'server');
const { LateOnReranker } = await import(join(server, 'lateon-reranker.js'));
const { planNativeLateOnExecution } = await import(join(server, 'lateon-execution-plan.js'));
const model = new LateOnReranker({
  executionPlan: planNativeLateOnExecution(availableParallelism()), idleShutdownMs: 0,
  modelDirectory: env.lateonModelPath, profileId: env.managedEnv.SATORI_LATEON_PROFILE,
});
const ranks = {};
try {
  for (const { name, queries } of createRegistration().workload.repos) {
    const dir = join(data, name);
    const { docs, dense, lex, timing } = read(join(dir, 'control.json'));
    const exact = oracle(dir, docs.length);
    assert.equal(exact.length, queries.length);
    const nav = navSamples(dir);
    const candidates = { lance: { dense, lex } };
    console.log(JSON.stringify({ name, engine: 'lance', timing }));
    for (const engine of ['rust', 'turso']) {
      candidates[engine] = check(read(join(results, name + '-' + engine + '.json')), exact, nav);
    }
    candidates.mixed = { dense: candidates.rust.dense, lex };
    for (const [i, query] of queries.entries()) {
      const score = (label, ids) => {
        const { strictRank } = scoreRankedHits(query, ids.map(id => docs[id]), { rankBasis: 'owner_collapsed' });
        (ranks[label] ??= {})[query.id] = strictRank;
      };
      const scores = new Map();
      for (const [engine, { dense, lex }] of Object.entries(candidates)) {
        const ids = fuse(docs, dense[i], lex[i]).slice(0, model.getMaxDocuments());
        score(engine + '.lex', lex[i].map(([id]) => id));
        score(engine + '.hybrid', ids);
        // Score each distinct query/chunk pair once. Reuse only its pointwise score.
        const missing = ids.filter(id => !scores.has(id));
        if (missing.length) {
          const output = await model.rerank(query.query, missing.map(id => {
            const { file, displayLabel, content } = docs[id];
            return [file, displayLabel, content].join('\n');
          }));
          assert.equal(output.length, missing.length);
          for (const row of output) scores.set(missing[row.index], row.relevanceScore);
        }
        score(engine + '.lateon', ids.toSorted((a, b) => scores.get(b) - scores.get(a)));
      }
    }
  }
} finally {
  await model.close();
}
for (const [label, byId] of Object.entries(ranks)) {
  const values = Object.values(byId);
  const count = k => values.filter(r => r !== null && r <= k).length;
  console.log(JSON.stringify({ label, queries: values.length, first: count(1), top5: count(5), top10: count(10),
    mrr10: round(values.reduce((sum, r) => sum + (r ? 1 / r : 0), 0) / values.length) }));
}
for (const [id, before] of Object.entries(ranks['lance.lateon'])) {
  const rust = ranks['rust.lateon'][id];
  const turso = ranks['turso.lateon'][id];
  const mixed = ranks['mixed.lateon'][id];
  if (before !== rust || before !== turso || before !== mixed) console.log(JSON.stringify({ id, before, rust, turso, mixed }));
}
