// Immutable query projection. Its containing generation is the only publication
// authority. No separate current pointer, retention list, or mutable index.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { openNavigation } from './native.mjs';

const build = promisify(execFile);
export const terms = text => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

function digest(path, binding) {
  const hash = createHash('sha256').update(JSON.stringify(binding)).update('\0');
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const bytes = Buffer.allocUnsafe(256 * 1024);
    for (let n; (n = fs.readSync(fd, bytes)) > 0;) hash.update(bytes.subarray(0, n));
    return hash.digest('hex');
  } finally { fs.closeSync(fd); }
}

function identity(pub) {
  assert.equal(pub.status, 'complete');
  return {
    root: pub.canonicalRoot, publication: pub.id, collectionName: pub.vector.collectionName,
    totalChunks: pub.vector.totalChunks, format: pub.format, policyHash: pub.policy.policyHash,
    relationshipHash: pub.navigation.relationshipManifestHash,
  };
}

async function seal(binary, input, generation, binding, samples) {
  const db = join(generation, 'query.db');
  assert(!fs.existsSync(join(generation, 'publication.json')), 'cannot write a published generation');
  const staged = join(input, 'query.db');
  await build(binary, ['build', input, staged]);
  const index = openNavigation(staged);
  try {
    assert.equal(index.count, binding.totalChunks);
    for (const [key, expected] of samples) {
      assert.equal(JSON.stringify(index.get(key)), expected, 'query projection mismatch for ' + key);
    }
  } finally { index.close(); }
  const sha256 = digest(staged, binding);
  // Exclusive creation also prevents accidentally overwriting a previous attempt.
  fs.linkSync(staged, db);
  fs.writeFileSync(join(generation, 'query.json'), JSON.stringify({ ...binding, sha256 }), { flag: 'wx' });
}

export function readBinding(generation, pub, analyzer) {
  const { sha256, ...binding } = JSON.parse(fs.readFileSync(join(generation, 'query.json'), 'utf8'));
  for (const [key, value] of Object.entries({ ...identity(pub), analyzer })) {
    assert.deepEqual(binding[key], value, 'mismatched query artifact ' + key);
  }
  const db = join(generation, 'query.db');
  assert.equal(digest(db, binding), sha256, 'query artifact checksum mismatch');
  return { ...binding, db };
}

export function navigationRecords(symbols, graph) {
  const nav = [];
  const samples = new Map([['s:missing', undefined]]);
  const registry = symbols.registry.symbolsByInstanceId;
  for (const [prefix, map] of [['s', registry], ['out', graph.adjacency.recordsBySourceInstanceId],
    ['in', graph.adjacency.recordsByTargetInstanceId]]) {
    const keys = [...map.keys()].sort();
    for (const key of keys) nav.push(prefix + ':' + key + '\t' + JSON.stringify(map.get(key)));
    const count = Math.min(100, keys.length);
    for (let i = 0; i < count; i++) {
      const id = keys[Math.floor(i * keys.length / count)];
      samples.set(prefix + ':' + id, JSON.stringify(map.get(id)));
    }
  }
  return { registry, nav, samples };
}

export async function project({ database, store, candidate, binary, tokenize = terms, analyzer = 'bm25' }) {
  const { navigation, collectionName, totalChunks, format, policyHash } = candidate;
  const { normalizedRootPath: root, publicationId: publication, navigationRoot } = navigation;
  const generation = dirname(navigationRoot);
  assert.equal(join(dirname(generation), publication), generation);
  const input = { normalizedRootPath: root, publicationId: publication, navigationRoot };
  const symbols = await store.getManifest(input);
  assert.equal(symbols.status, 'ok');
  if (navigation.manifestHash) assert.equal(symbols.manifestHash, navigation.manifestHash);
  const graph = await store.getRelationshipAdjacency({ ...input, expectedSymbolRegistryManifestHash: symbols.manifestHash });
  assert.equal(graph.status, 'ok');
  assert.equal(graph.manifestHash, navigation.relationshipManifestHash);
  const { registry, nav, samples } = navigationRecords(symbols, graph);
  const dir = fs.mkdtempSync(join(generation, '.query-'));
  try {
    const table = await database.openTable(collectionName);
    try {
      const data = await table.query().select(['id', 'vector', 'lexicalText', 'relativePath', 'metadataJson', 'content',
        'startLine', 'endLine', 'fileExtension']).limit(totalChunks + 1).toArrow();
      assert.equal(data.numRows, totalChunks);
      const rows = Array.from(data).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
      const vectors = new Float32Array(256 * totalChunks);
      const text = [];
      for (const [i, r] of rows.entries()) {
        if (i) assert.notEqual(r.id, rows[i - 1].id);
        assert.equal(r.vector.length, 256);
        vectors.set(r.vector.toArray(), i * 256);
        text.push(tokenize(r.lexicalText).join(' '));
        const metadata = JSON.parse(r.metadataJson);
        if (metadata.ownerSymbolInstanceId) assert.equal(registry.get(metadata.ownerSymbolInstanceId)?.file, r.relativePath);
        const document = { id: r.id, vector: [], content: r.content, relativePath: r.relativePath,
          startLine: r.startLine, endLine: r.endLine, fileExtension: r.fileExtension, metadata };
        nav.push('d:' + i + '\t' + JSON.stringify(document));
      }
      assert(vectors.every(Number.isFinite));
      fs.writeFileSync(join(dir, 'vectors.f32'), Buffer.from(vectors.buffer));
      fs.writeFileSync(join(dir, 'terms.txt'), text.length ? text.join('\n') + '\n' : '');
      fs.writeFileSync(join(dir, 'nav.tsv'), nav.length ? nav.sort().join('\n') + '\n' : '');
    } finally { table.close(); }
    await seal(binary, dir, generation, {
      root, publication, collectionName, totalChunks, format, policyHash, analyzer,
      registryHash: symbols.manifestHash, relationshipHash: graph.manifestHash,
      recordCount: graph.adjacency.recordCount, validatedRecordCount: graph.adjacency.validatedRecordCount,
    }, samples);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
