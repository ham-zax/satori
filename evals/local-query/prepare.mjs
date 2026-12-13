// Export once per frozen publication. The engines see no relevance labels.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { navigationRecords, terms } from './publication.mjs';
import { createRegistration } from '../runtime-memory/workload.mjs';

const require = createRequire(import.meta.url);
const lines = (file, rows) => fs.writeFileSync(file, rows.join('\n') + '\n');

async function exportRoot(env, seed, repo, dir, potion) {
  const { JsonNavigationStore } = require(env.coreEntry);
  const { connect, MatchQuery, Operator } = require(join(env.runtimeRoot, 'node_modules/@lancedb/lancedb'));
  const { collectionName, totalChunks } = seed.artifacts;
  const [generation] = fs.globSync(join(seed.seedDir, 'publications/*/generations', seed.publicationId));
  const pub = JSON.parse(fs.readFileSync(join(generation, 'publication.json')));
  assert.equal(pub.id, seed.publicationId);
  assert.equal(pub.status, 'complete');
  assert.equal(pub.vector.collectionName, collectionName);
  assert.equal(pub.git.commit, seed.sourceHead);
  assert.equal(pub.git.dirty, false);
  const input = { normalizedRootPath: pub.canonicalRoot, publicationId: pub.id, navigationRoot: join(generation, 'navigation') };
  const store = new JsonNavigationStore({ persistentSnapshots: false });
  const symbols = await store.getManifest(input);
  assert.equal(symbols.status, 'ok');
  const graph = await store.getRelationshipAdjacency({ ...input, expectedSymbolRegistryManifestHash: symbols.manifestHash });
  assert.equal(graph.status, 'ok');
  const { registry, nav, samples } = navigationRecords(symbols, graph);
  const sample = [...samples.keys()];
  const queryVectors = [];
  for (const { query } of repo.queries) {
    const { vector } = await potion.embedQuery(query);
    assert.equal(vector.length, 256);
    queryVectors.push(...vector);
  }
  lines(join(dir, 'nav.tsv'), nav.sort());
  lines(join(dir, 'keys.txt'), sample);
  fs.writeFileSync(join(dir, 'queries.f32'), Buffer.from(new Float32Array(queryVectors).buffer));
  lines(join(dir, 'queries.txt'), repo.queries.map(q => terms(q.query).join(' ')));

  // Use a private table, including for the existing lexical ranking control.
  const copy = join(dir, 'lance');
  fs.cpSync(join(seed.seedDir, 'vector/lancedb', collectionName + '.lance'), join(copy, collectionName + '.lance'),
    { recursive: true, mode: fs.constants.COPYFILE_FICLONE });
  const db = await connect(copy);
  let table;
  try {
    table = await db.openTable(collectionName);
    const data = await table.query().select(['id', 'vector', 'lexicalText', 'relativePath', 'metadataJson', 'content',
      'startLine', 'endLine', 'fileExtension'])
      .limit(totalChunks + 1).toArrow();
    assert.equal(data.numRows, totalChunks);
    const rows = Array.from(data, r => ({ id: r.id, vector: r.vector, text: r.lexicalText, content: r.content,
      file: r.relativePath, owner: JSON.parse(r.metadataJson).ownerSymbolInstanceId }));
    rows.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    const ids = new Map(rows.map((r, i) => [r.id, i]));
    assert.equal(ids.size, rows.length);
    const packed = new Float32Array(256 * rows.length);
    const docs = rows.map(({ vector, owner, file, content }, i) => {
      const symbol = registry.get(owner);
      assert.equal(vector.length, 256);
      packed.set(vector.toArray(), i * 256);
      if (owner) assert.equal(symbol?.file, file);
      return { file, ownerSymbolInstanceId: owner, displayLabel: symbol?.label ?? 'file ' + file,
        symbolKind: symbol?.kind ?? 'file', content };
    });
    assert(packed.every(Number.isFinite));
    fs.writeFileSync(join(dir, 'vectors.f32'), Buffer.from(packed.buffer));
    lines(join(dir, 'terms.txt'), rows.map(row => terms(row.text).join(' ')));
    // Match the prototypes' result width and exclude document hydration.
    const control = { head: seed.sourceHead, publication: pub.id, docs, dense: [], lex: [] };
    const timing = { dense: [], lex: [] };
    for (let pass = 0; pass < 4; pass++) {
      for (const op of ['dense', 'lex']) {
        const times = [];
        for (const [i, { query }] of repo.queries.entries()) {
          const start = performance.now();
          const stmt = op === 'dense'
            ? table.query().nearestTo(queryVectors.slice(i * 256, (i + 1) * 256)).distanceType('cosine').bypassVectorIndex()
            : table.query().fullTextSearch(new MatchQuery(query, 'lexicalText', { operator: Operator.Or }));
          const rows = await stmt.select(['id', op === 'dense' ? '_distance' : '_score']).limit(50).toArray();
          const hits = rows.map(r => [ids.get(r.id), op === 'dense' ? 1 - r._distance : r._score])
            .sort((a, b) => b[1] - a[1] || a[0] - b[0]);
          times.push(performance.now() - start);
          assert(hits.length && hits.every(([id, score]) => Number.isInteger(id) && Number.isFinite(score)));
          if (pass === 0) control[op].push(hits);
        }
        timing[op].push(times.sort((a, b) => a - b)[Math.floor(times.length / 2)]);
      }
    }
    fs.writeFileSync(join(dir, 'control.json'), JSON.stringify({ ...control, timing }));
    console.log(JSON.stringify({ repo: repo.name, head: seed.sourceHead, publication: pub.id,
      chunks: rows.length, symbols: registry.size, edges: graph.adjacency.recordCount, keys: sample.length, lanceMs: timing }));
  } finally {
    table?.close();
    db.close();
    fs.rmSync(copy, { recursive: true, force: true });
  }
}

const [manifest, seeds, out, mode] = process.argv.slice(2);
assert(mode === undefined, 'live.mjs now restores its own publications');
assert(out, 'node prepare.mjs ENV_MANIFEST SEEDS_MANIFEST NEW_DIR');
const env = JSON.parse(fs.readFileSync(manifest));
const { repos } = JSON.parse(fs.readFileSync(seeds));
const { createEmbeddingInstance } = await import(pathToFileURL(join(dirname(env.runtimeEntry), 'embedding.js')));
fs.mkdirSync(out, { mode: 0o700 });
const potion = await createEmbeddingInstance({
  encoderProvider: 'Potion', encoderModel: env.managedEnv.EMBEDDING_MODEL, encoderOutputDimension: 256,
  potionHelperPath: env.potionHelperPath, potionModelPath: env.potionModelPath, potionRequestTimeoutMs: 5000,
});
try {
  for (const repo of createRegistration().workload.repos) {
    const dir = join(out, repo.name);
    fs.mkdirSync(dir);
    await exportRoot(env, repos[repo.name], repo, dir, potion);
  }
} finally {
  await potion?.close();
}
