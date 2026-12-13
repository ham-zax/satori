// Evaluation only. Both layouts store a symbol or a full relationship once.
// Ordered posting lists point into those rows, including one-ended references.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openNavigation } from './native.mjs';
import { openMapped, writeMapped } from './navigation-mapped.mjs';

const fields = ['symbolsByFile', 'symbolsByKey', 'symbolsByName', 'symbolsByQualifiedName', 'symbolsByLabel'];
const key = (field, value) => field + ':' + JSON.stringify(value);

function* rows(reg, graph, verification, relationships, witness, input) {
  const { registry } = reg;
  const { adjacency } = graph;
  const { records, ...relationshipState } = relationships;
  yield ['meta', {
    input, witness, verification, relationshipState,
    registry: { ...reg, registry: { manifest: registry.manifest, warnings: registry.warnings } },
    adjacency: { ...graph, adjacency: { recordCount: adjacency.recordCount, validatedRecordCount: adjacency.validatedRecordCount } },
    symbolCount: registry.symbols.length,
  }];
  const ordinal = new Map();
  for (const [i, symbol] of registry.symbols.entries()) {
    ordinal.set(symbol, i);
    yield ['s' + i, symbol];
  }
  for (const [id, symbol] of registry.symbolsByInstanceId) {
    assert(ordinal.has(symbol));
    yield [key('id', id), ordinal.get(symbol)];
  }
  for (const field of fields) {
    for (const [name, symbols] of registry[field]) {
      yield [key(field, name), symbols.map(symbol => {
        assert(ordinal.has(symbol));
        return ordinal.get(symbol);
      })];
    }
  }

  const endpoints = new Map();
  for (const [i, record] of records.entries()) {
    yield ['r' + i, record];
    for (const [field, id] of [['out', record.sourceInstanceId], ['in', record.targetInstanceId]]) {
      if (!id) continue;
      const k = key(field, id);
      if (!endpoints.has(k)) endpoints.set(k, []);
      endpoints.get(k).push(i);
    }
  }
  yield* endpoints;
}

function checksum(file, open) {
  const hash = createHash('sha256');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const buf = Buffer.allocUnsafe(256 * 1024);
    for (let n; (n = fs.readSync(fd, buf)) > 0;) hash.update(buf.subarray(0, n));
    const digest = hash.digest('hex');
    return open ? open(fd, digest) : digest;
  } finally { fs.closeSync(fd); }
}

export function buildIndex(arm, dir, binary, ...args) {
  const file = join(dir, arm);
  const entries = rows(...args);
  if (['mapped', 'binary', 'ranked'].includes(arm)) {
    writeMapped(file, entries, arm === 'binary', arm !== 'mapped');
  } else if (arm === 'rust') {
    // SATLQ001 requires byte ordering even for non-ASCII identifiers.
    const lines = Array.from(entries, ([k, v]) => Buffer.from(k + '\t' + JSON.stringify(v) + '\n'));
    lines.sort(Buffer.compare);
    const staging = fs.mkdtempSync(join(dir, 'stage-'));
    try {
      fs.writeFileSync(join(staging, 'vectors.f32'), '');
      fs.writeFileSync(join(staging, 'terms.txt'), '');
      fs.writeFileSync(join(staging, 'nav.tsv'), Buffer.concat(lines));
      execFileSync(binary, ['build', staging, file]);
    } finally { fs.rmSync(staging, { force: true, recursive: true }); }
  } else {
    assert.equal(arm, 'sqlite');
    const db = new DatabaseSync(file);
    try {
      db.exec('CREATE TABLE nav(k TEXT PRIMARY KEY, v TEXT NOT NULL) WITHOUT ROWID; BEGIN');
      const insert = db.prepare('INSERT INTO nav VALUES(?, ?)');
      for (const [k, v] of entries) insert.run(k, JSON.stringify(v));
      db.exec('COMMIT');
    } finally { db.close(); }
  }
  return { file, sha256: checksum(file), bytes: fs.statSync(file).size };
}

function openSqlite(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    assert(db.prepare('PRAGMA mmap_size=268435456').get().mmap_size >= fs.statSync(file).size);
    const read = db.prepare('SELECT v FROM nav WHERE k=?');
    return {
      get(k) {
        const row = read.get(k);
        return row && JSON.parse(row.v);
      },
      close: () => db.close(),
    };
  } catch (error) { db.close(); throw error; }
}

function project(rows, projectShard) {
  // Projection sorts per file. Keep file order from the full reader.
  const projected = [...Map.groupBy(rows, r => r.file).values()].flatMap(projectShard);
  return projected.length ? projected : undefined;
}

function mappedView(reader, meta, projectShard, stats) {
  const { rows, postings, close } = reader;
  const { registry } = meta.registry;
  const { adjacency } = meta.adjacency;
  const symbols = ids => { stats.symbols += ids.length; return rows(ids); };
  const lookup = (field, id) => postings([key(field, id)])[0];
  registry.symbolsByInstanceId = { get: id => symbols(lookup('id', id))[0] };
  for (const field of fields) registry[field] = { get(id) {
    const ids = lookup(field, id);
    return ids.length ? symbols(ids) : undefined;
  } };
  let all;
  Object.defineProperty(registry, 'symbols', { get() {
    if (!all) {
      stats.scans++;
      all = symbols(Uint32Array.from({ length: meta.symbolCount }, (_, i) => i + 1));
    }
    return all;
  } });
  const compact = field => ({ get: id => project(rows(lookup(field, id)), projectShard) });
  adjacency.recordsBySourceInstanceId = compact('out');
  adjacency.recordsByTargetInstanceId = compact('in');

  // An optional working set per open publication. Charge serialized bytes,
  // keys and references. This limit is on inputs, not V8 heap consumption.
  let retained;
  function workingSet() {
    const maps = Object.fromEntries(['id', ...fields, 'out', 'in'].map(f => [f, new Map()]));
    const view = {
      reg: { registry: { symbolsByInstanceId: maps.id, ...Object.fromEntries(fields.map(f => [f, maps[f]])) } },
      graph: { adjacency: { recordsBySourceInstanceId: maps.out, recordsByTargetInstanceId: maps.in } },
    };
    return { maps, view, bytes: 0 };
  }

  return {
    snapshot: meta, stats, rank: reader.rank,
    close() { retained = undefined; close(); },
    forSymbol(id) {
      const [incoming, outgoing] = postings([key('in', id), key('out', id)]);
      const refs = Uint32Array.from(new Set([...incoming, ...outgoing])).sort();
      return { ...meta.relationshipState, records: rows(refs) };
    },
    sampleBatch(run, ids, budget = 0) {
      const set = retained ?? workingSet();
      const { maps } = set;
      const decoded = new Map();
      const before = reader.decodedBytes();
      function fill(columns) {
        const pending = [];
        for (const [field, values] of columns) {
          for (const value of values) {
            if (!maps[field].has(value)) pending.push([field, value]);
          }
        }
        if (!pending.length) return;
        const keys = pending.map(([field, value]) => key(field, value));
        const buckets = postings(keys);
        const missing = new Set();
        for (const bucket of buckets) for (const ref of bucket) if (!decoded.has(ref)) missing.add(ref);
        const distinct = Uint32Array.from(missing);
        const records = rows(distinct);
        distinct.forEach((ref, i) => {
          if (ref <= meta.symbolCount) stats.symbols++;
          decoded.set(ref, records[i]);
        });
        for (const [i, [field, value]] of pending.entries()) {
          const bucket = Array.from(buckets[i], ref => decoded.get(ref));
          set.bytes += Buffer.byteLength(keys[i]) + 8 * (bucket.length + 1);
          const edges = field === 'out' || field === 'in';
          const result = edges ? project(bucket, projectShard) : field === 'id' ? bucket[0] : bucket;
          maps[field].set(value, bucket.length ? result : undefined);
        }
      }
      // Resolve owner IDs first. Their fields select the second wave of keys.
      const unique = new Set(ids);
      fill([['id', unique]]);
      const columns = fields.map(field => [field, new Set()]);
      for (const id of unique) {
        const s = maps.id.get(id);
        if (!s) continue;
        const values = [s.file, s.symbolKey, s.name, s.qualifiedName, s.label];
        values.forEach((v, i) => columns[i][1].add(v));
      }
      fill([...columns, ['out', unique], ['in', unique]]);
      set.bytes += reader.decodedBytes() - before;
      retained = set.bytes <= budget ? set : undefined;
      return run(set.view);
    },
  };
}

// Frozen private fixtures only. Production would need lease-bound ownership.
export async function openIndex(arm, artifact, input, verifyWitness, projectShard, scalar = false) {
  const reader = checksum(artifact.file, (fd, sha256) => {
    assert.equal(sha256, artifact.sha256, 'checksum mismatch');
    if (['mapped', 'binary', 'ranked'].includes(arm)) return openMapped(artifact.addon, fd, scalar, arm === 'binary', arm !== 'mapped');
    return arm === 'rust' ? openNavigation(artifact.file) : openSqlite(artifact.file);
  });
  const { get, close } = reader;
  try {
    const meta = reader.meta ?? (['mapped', 'ranked'].includes(arm) ? reader.rows(Uint32Array.of(0))[0] : get('meta'));
    assert.deepEqual(meta.input, input);
    assert.equal(meta.verification.manifestHash, input.expectedRelationshipManifestHash);
    assert.equal(meta.registry.manifestHash, meta.verification.manifest.symbolRegistryManifestHash);
    assert(await verifyWitness(input.navigationRoot, meta.witness.files, meta.witness.witnesses), 'witness mismatch');
    const { registry } = meta.registry;
    const { adjacency } = meta.adjacency;
    const stats = { symbols: 0, scans: 0 };
    meta.header = { symbolRegistryManifestHash: meta.registry.manifestHash,
      relationshipManifestHash: meta.verification.manifestHash };
    if (['mapped', 'binary', 'ranked'].includes(arm)) return mappedView(reader, meta, projectShard, stats);
    let batch;
    const symbol = i => {
      if (batch?.has(i)) return batch.get(i);
      stats.symbols++;
      const row = get('s' + i);
      batch?.set(i, row);
      return row;
    };
    const edge = i => get('r' + i);
    // Only the read surface actually exercised by the experiment is exposed.
    registry.symbolsByInstanceId = { get(id) {
      const i = get(key('id', id));
      return i === undefined ? undefined : symbol(i);
    } };
    for (const field of fields) registry[field] = { get: id => get(key(field, id))?.map(symbol) };
    let all;
    Object.defineProperty(registry, 'symbols', { get() {
      if (!all) {
        stats.scans++;
        all = Array.from({ length: meta.symbolCount }, (_, i) => symbol(i));
      }
      return all;
    } });

    const postings = (field, id) => get(key(field, id)) ?? [];
    const compact = field => ({ get(id) {
      return project(postings(field, id).map(edge), projectShard);
    } });
    adjacency.recordsBySourceInstanceId = compact('out');
    adjacency.recordsByTargetInstanceId = compact('in');
    return {
      snapshot: meta,
      // Ordinals belong to exactly one frozen artifact and one sync request.
      sampleBatch(run) {
        batch = new Map();
        try { return run(); } finally { batch = undefined; }
      },
      forSymbol(id) {
        // A self-edge has the same ordinal in both posting lists.
        const indices = new Set([...postings('in', id), ...postings('out', id)]);
        return { ...meta.relationshipState, records: [...indices].sort((a, b) => a - b).map(edge) };
      },
      stats, close,
    };
  } catch (error) { close(); throw error; }
}
