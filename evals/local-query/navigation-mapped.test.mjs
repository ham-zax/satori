import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildIndex, openIndex } from './navigation-index.mjs';
import { buildMappedAddon, openMapped, writeMapped } from './navigation-mapped.mjs';

test('mapped navigation preserves ordinal order, publication isolation, release and structural bounds', async t => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'satori-nav-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const addon = process.env.SATORI_EVAL_MAPPED_ADDON || buildMappedAddon(dir);
  const file = join(dir, 'rows');
  const write = name => writeMapped(file, [['meta', { symbolCount: 2 }], ['s0', name], ['s1', 'β'],
    ['symbolsByName:"λ"', [1, 0, 1]]]);
  const open = () => {
    const fd = fs.openSync(file, 'r');
    try { return openMapped(addon, fd); } finally { fs.closeSync(fd); }
  };
  write('first');
  const old = open();
  fs.renameSync(file, join(dir, 'old'));
  write('second');
  const newer = open();
  try {
    const [absent, hits] = old.postings(['missing', 'symbolsByName:"λ"']);
    assert.equal(absent.length, 0);
    assert.deepEqual(old.rows(hits), ['β', 'first', 'β']);
    assert.deepEqual(newer.rows(hits), ['β', 'second', 'β']);
    assert.throws(() => newer.rows(Uint32Array.of(3)), /invalid navigation row/);
  } finally { old.close(); newer.close(); }
  assert.throws(() => old.postings(['missing']), /closed reader/);
  const bytes = fs.readFileSync(file);
  bytes.writeUInt32LE(bytes.length + 1, 12);
  fs.writeFileSync(file, bytes);
  assert.throws(open, /invalid navigation offsets/);

  const input = { publicationId: 'one', navigationRoot: dir, expectedRelationshipManifestHash: 'edges' };
  const symbols = ['a', 'b'].map(id => ({ symbolInstanceId: id, symbolKey: id, name: 'λ',
    qualifiedName: id, file: 'shared.ts', label: id }));
  const registry = { symbols, symbolsByInstanceId: new Map(symbols.map(s => [s.symbolInstanceId, s])),
    symbolsByFile: Map.groupBy(symbols, s => s.file), symbolsByKey: Map.groupBy(symbols, s => s.symbolKey),
    symbolsByName: Map.groupBy(symbols, s => s.name), symbolsByQualifiedName: Map.groupBy(symbols, s => s.qualifiedName),
    symbolsByLabel: Map.groupBy(symbols, s => s.label) };
  const records = [{ file: 'shared.ts', sourceInstanceId: 'a', targetInstanceId: 'a' },
    { file: 'shared.ts', sourceInstanceId: 'b', targetInstanceId: 'a' }];
  const artifact = buildIndex('mapped', dir, null, { registry, manifestHash: 's' },
    { adjacency: { recordCount: 2, validatedRecordCount: 2 } },
    { manifestHash: 'edges', manifest: { symbolRegistryManifestHash: 's' } },
    { records }, { files: [], witnesses: [] }, input);
  artifact.addon = addon;
  const read = publication => openIndex('mapped', artifact, publication, async () => true, rows => rows);
  await assert.rejects(read({ ...input, publicationId: 'two' }), assert.AssertionError);
  const index = await read(input);
  try {
    assert.deepEqual(index.forSymbol('a').records, records);
    const lookup = ({ reg, graph }) => {
      assert.deepEqual(reg.registry.symbolsByName.get('λ'), symbols);
      assert.deepEqual(reg.registry.symbolsByInstanceId.get('b'), symbols[1]);
      assert.deepEqual(graph.adjacency.recordsBySourceInstanceId.get('b'), [records[1]]);
      assert.equal(graph.adjacency.recordsByTargetInstanceId.get('b'), undefined);
    };
    index.sampleBatch(lookup, ['b', 'b'], 4096);
    const first = index.stats.symbols;
    index.sampleBatch(lookup, ['b'], 4096);
    assert.equal(index.stats.symbols, first);
    index.sampleBatch(view => {
      lookup(view);
      assert.deepEqual(view.reg.registry.symbolsByInstanceId.get('a'), symbols[0]);
      assert.deepEqual(view.graph.adjacency.recordsByTargetInstanceId.get('a'), records);
    }, ['a', 'b'], 1);
    const evicted = index.stats.symbols;
    index.sampleBatch(lookup, ['b'], 1);
    assert(index.stats.symbols > evicted);
  } finally { index.close(); }
});

test('binary navigation preserves records, scores, ties and filtered limits', async t => {
  const { rankSymbolMetadataBm25 } = await import('../../packages/mcp/dist/core/search-symbol-metadata-bm25.js');
  const dir = fs.mkdtempSync(join(tmpdir(), 'satori-binary-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const addon = process.env.SATORI_EVAL_MAPPED_ADDON || buildMappedAddon(dir);
  const file = join(dir, 'binary');
  const symbols = Array.from({ length: 90 }, (_, i) => ({
    symbolInstanceId: String(100 - i), kind: i === 0 ? 'file' : 'function',
    name: i === 1 ? '' : i === 2 ? 'Συνάρτηση' : 'HTTPServer',
    qualifiedName: 'Server.run', file: 'src/main.ts', span: { startLine: i + 1 }, flags: [false, true, null],
  }));
  const registry = { symbols, manifest: { files: [] } };
  writeMapped(file, [['meta', { symbolCount: symbols.length }], ...symbols.map((s,i) => ['s'+i,s])], true);
  const fd = fs.openSync(file,'r');
  t.after(() => fs.closeSync(fd));
  const reader = openMapped(addon, fd, false, true);
  t.after(() => reader.close());
  assert.deepEqual(reader.rows(Uint32Array.from(symbols, (_,i) => i+1)), symbols);
  for (const query of ['HTTPServer HTTPServer', 'Συνάρτηση', 'main.ts server', '', 'absent']) {
    for (const accepts of [() => true, s => Number(s.symbolInstanceId) > 80]) {
      for (const limit of [0, 1, 12, 100]) {
        const expected = rankSymbolMetadataBm25({ registry, registryManifestHash: 'fixture', query, limit, accepts });
        assert.deepEqual(reader.rank(query, limit, accepts), expected);
      }
    }
  }
});
