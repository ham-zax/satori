// Build Core first (pnpm --filter @satori-code/core run build:incremental).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { install } from './live-adapter.mjs';
import { readBinding } from './publication.mjs';

test('full and delta projections switch with the publication, survive pins and fail closed', async t => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'satori-query-stage-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, 'repo');
  const binary = join(dir, 'rust');
  const log = join(dir, 'requests');
  fs.mkdirSync(root);
  const edit = token => fs.writeFileSync(join(root, 'a.js'), 'export function ' + token + '() { return 1; }\n');
  edit('oldmarker');
  fs.writeFileSync(join(root, 'b.js'), 'export function stablemarker() { return 2; }\n');
  const state = join(dir, 'state');
  const databasePath = join(state, 'vector', 'lancedb');
  process.env.SATORI_STATE_ROOT = state;
  process.env.LANCEDB_PATH = databasePath;
  process.env.SATORI_ANALYSIS_WORKERS = '1';
  const require = createRequire(import.meta.url);
  const coreEntry = require.resolve('../../packages/core/dist/index.js');
  const { Context, Embedding, EMBEDDING_NORMALIZATION_POLICY_VERSION } = require(coreEntry);
  const { LanceDbVectorDatabase } = require('../../packages/core/dist/lancedb.js');
  const { RootMutationRuntime } = require('../../packages/core/dist/generation/root-mutation-runtime.js');
  const { createSharedPublicationRuntime, resolvePublicationGenerationRoot } =
    require('../../packages/core/dist/generation/publication-store.js');
  class FixtureEmbedding extends Embedding {
    maxTokens = 8192;
    getDimension() { return 256; }
    getProvider() { return 'fixture'; }
    getIdentity() { return { provider: 'fixture', model: 'fixture', dimension: 256, artifactDigest: null,
      normalizationPolicy: EMBEDDING_NORMALIZATION_POLICY_VERSION }; }
    async detectDimension() { return 256; }
    async embedQuery() { return { vector: Array(256).fill(0.125), dimension: 256 }; }
    async embedDocuments(texts) { return Promise.all(texts.map(text => this.embedQuery(text))); }
  }
  execFileSync('rustc', ['--edition=2021', '-Dwarnings', join(import.meta.dirname, 'rust.rs'), '-o', binary]);
  const readers = install({ binary, coreEntry, log, arm: 'bm25' });
  const rootMutationRuntime = new RootMutationRuntime();
  const publicationRuntime = createSharedPublicationRuntime(rootMutationRuntime, { stateRoot: state });
  const db = new LanceDbVectorDatabase({ databasePath });
  const ctx = new Context({ vectorDatabase: db, embedding: new FixtureEmbedding(), rootMutationRuntime, publicationRuntime });
  const generation = id => resolvePublicationGenerationRoot(root, id, state);
  const lexical = (lease, query) => db.retrieveLexical(lease.publication.vector.collectionName, { query, limit: 10 });
  let first, second;
  try {
    const stage = db.stageQueryArtifact;
    let stale;
    db.stageQueryArtifact = async function (candidate) {
      await stage.call(this, candidate);
      stale = candidate;
      edit('driftWhileBuilding');
    };
    await assert.rejects(ctx.indexCodebase(root), /Source observation changed/);
    assert(stale);
    assert(!ctx.getCurrentPublication(root));
    assert(!fs.existsSync(generation(stale.navigation.publicationId)));
    assert.equal(rootMutationRuntime.getActiveMutation(root), undefined);
    db.stageQueryArtifact = stage;
    edit('oldmarker');
    await ctx.indexCodebase(root);
    first = ctx.acquireCurrentPublicationRead(root);
    assert(first);
    assert.equal((await lexical(first, 'oldmarker')).length, 1);
    assert.equal((await lexical(first, 'oldmarker unknown')).length, 0);
    const old = generation(first.id);
    assert(fs.existsSync(join(old, 'query.db')));
    edit('newmarker');
    let failed;
    db.stageQueryArtifact = async function (candidate) {
      await stage.call(this, candidate);
      failed = candidate;
      throw Error('injected staging failure');
    };
    await assert.rejects(ctx.reindexByChange(root), /injected staging failure/);
    assert(failed);
    assert.equal(ctx.getCurrentPublication(root).id, first.id);
    assert(!fs.existsSync(generation(failed.navigation.publicationId)));
    assert.equal(rootMutationRuntime.getActiveMutation(root), undefined);
    db.stageQueryArtifact = stage;
    await ctx.reindexByChange(root);
    second = ctx.acquireCurrentPublicationRead(root);
    assert.notEqual(first.id, second.id);
    assert.equal((await lexical(second, 'newmarker')).length, 1);
    assert.equal((await lexical(second, 'oldmarker')).length, 0);
    assert.equal((await lexical(second, 'stablemarker')).length, 1);
    assert.equal((await lexical(first, 'oldmarker')).length, 1);
    assert.equal((await lexical(first, 'newmarker')).length, 0);
    const current = generation(second.id);
    const dense = await db.retrieveDense(second.publication.vector.collectionName, {
      vector: Array(256).fill(1), limit: 1,
      filter: { kind: 'comparison', field: 'relativePath', operator: 'eq', value: 'a.js' },
    });
    assert.match(dense[0].document.content, /newmarker/);
    assert.throws(() => readBinding(old, second.publication, 'bm25'), /mismatched query artifact/);
    await ctx.collectPublicationGarbage(root);
    assert(fs.existsSync(old));
    first.release();
    await ctx.collectPublicationGarbage(root);
    assert(!fs.existsSync(old));
    assert(fs.existsSync(current));
    second.release();
    const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(calls.filter(c => c.op === 'stage').map(c => c.collection), [
      stale.collectionName,
      first.publication.vector.collectionName,
      failed.collectionName,
      second.publication.vector.collectionName,
    ]);
    assert(!calls.some(c => c.op.startsWith('retrieve')));
    fs.appendFileSync(join(current, 'query.db'), 'corrupt');
    assert.throws(() => ctx.acquireCurrentPublicationRead(root), /artifact changed/);
    assert.throws(() => readBinding(current, second.publication, 'bm25'), /checksum mismatch/);
  } finally {
    first?.release();
    second?.release();
    await readers.close();
    await ctx.dispose();
    await db.close();
  }
});
