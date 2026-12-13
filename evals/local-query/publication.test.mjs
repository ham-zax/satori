// Build Core first (pnpm --filter @satori-code/core run build:incremental).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

test('full and delta projections switch with the publication, survive pins and fail closed', async t => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'satori-query-stage-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, 'repo');
  fs.mkdirSync(root);
  const edit = token => fs.writeFileSync(join(root, 'a.js'), 'export function ' + token + '() { return 1; }\n');
  edit('oldmarker');
  fs.writeFileSync(join(root, 'b.js'), 'export function stablemarker() { return 2; }\n');
  const state = join(dir, 'state');
  const databasePath = join(state, 'vector', 'native');
  process.env.SATORI_STATE_ROOT = state;
  process.env.SATORI_VECTOR_PATH = databasePath;
  process.env.SATORI_ANALYSIS_WORKERS = '1';
  const require = createRequire(import.meta.url);
  const coreEntry = require.resolve('../../packages/core/dist/index.js');
  const { Context, Embedding, EMBEDDING_NORMALIZATION_POLICY_VERSION } = require(coreEntry);
  const { NativeVectorDatabase } = require('../../packages/core/dist/native.js');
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
  const rootMutationRuntime = new RootMutationRuntime();
  const publicationRuntime = createSharedPublicationRuntime(rootMutationRuntime, { stateRoot: state });
  const db = new NativeVectorDatabase({ databasePath });
  const ctx = new Context({ vectorDatabase: db, embedding: new FixtureEmbedding(), rootMutationRuntime, publicationRuntime });
  const generation = id => resolvePublicationGenerationRoot(root, id, state);
  const lexical = (lease, query) => db.retrieveLexical(lease.publication.vector.collectionName, { query, limit: 10 });
  let first, second;
  try {
    const calls = [];
    const artifact = lease => join(databasePath, lease.publication.vector.collectionName + '.sqi', 'index');
    const stage = async candidate => {
      assert.equal(await db.countDocuments(candidate.collectionName), candidate.totalChunks);
      calls.push(candidate.collectionName);
    };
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
    assert(fs.existsSync(artifact(first)));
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
    const { openArtifact } = require('../../packages/core/dist/vectordb/native-artifact.js');
    assert.throws(() => openArtifact(artifact(first), second.publication.vector.collectionName), /identity mismatch/);
    await ctx.collectPublicationGarbage(root);
    assert(fs.existsSync(old));
    first.release();
    await ctx.collectPublicationGarbage(root);
    assert(!fs.existsSync(old));
    assert(fs.existsSync(current));
    second.release();
    assert.deepEqual(calls, [
      stale.collectionName,
      first.publication.vector.collectionName,
      failed.collectionName,
      second.publication.vector.collectionName,
    ]);
    assert(!fs.existsSync(artifact(first)));
    fs.appendFileSync(artifact(second), 'corrupt');
    await assert.rejects(lexical(second, 'newmarker'), /checksum mismatch/);
    assert.throws(() => openArtifact(artifact(second), second.publication.vector.collectionName), /checksum mismatch/);
  } finally {
    first?.release();
    second?.release();
    await ctx.dispose();
    await db.close();
  }
});
