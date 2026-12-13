import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';

import { addMetadata, decoder, encoder, ranker } from './navigation-binary.mjs';

const require = createRequire(import.meta.url);

export function buildMappedAddon(dir) {
  const manifest = resolve(import.meta.dirname, '../../experiments/napi-search-projections/Cargo.toml');
  execFileSync('cargo', ['build', '--locked', '--offline', '--release', '--example', 'navigation_mapped',
    '--manifest-path', manifest, '--target-dir', dir, '-j', '2'], { stdio: 'inherit' });
  const addon = join(dir, 'mapped.node');
  fs.copyFileSync(join(dir, 'release/examples/libnavigation_mapped.so'), addon);
  return addon;
}

// Private fixture format. Little-endian u32 counts, absolute row byte offsets,
// (key byte offset, posting word offset) pairs, ordinal lists, keys, JSON rows.
// Row zero holds metadata. Each record occupies one row across every index.
export function writeMapped(file, entries, binary = false, ranked = binary) {
  const codec = encoder();
  const docs = [];
  let meta;
  const rows = [];
  const keys = [];
  let symbols;
  for (const [k, v] of entries) {
    if (k === 'meta') symbols = v.symbolCount;
    if (k === 'meta' || /^[sr]\d+$/.test(k)) {
      const id = k === 'meta' ? 0 : 1 + (k[0] === 'r' ? symbols : 0) + Number(k.slice(1));
      assert.equal(id, rows.length);
      if (k === 'meta') meta = v;
      if (ranked && k[0] === 's') docs.push(v);
      rows.push(binary && id > 0 ? codec.encode(v) : Buffer.from(JSON.stringify(v)));
    } else {
      const refs = Array.isArray(v) ? v : [v];
      assert(refs.length);
      keys.push({ key: Buffer.from(k), refs, base: /^(out|in):/.test(k) ? 1 + symbols : 1 });
    }
  }
  if (binary) {
    rows[0] = Buffer.from(JSON.stringify({ ...meta, schemas: codec.schemas() }));
  }
  if (ranked) {
    addMetadata(docs, rows, keys);
  }
  keys.sort((a, b) => a.key.compare(b.key));
  const directory = 2 + rows.length + 1;
  const posts = directory + 2 * (keys.length + 1);
  const words = posts + keys.reduce((sum, k) => sum + k.refs.length, 0);
  const head = Buffer.alloc(words * 4);
  const set = (word, value) => head.writeUInt32LE(value, word * 4);
  set(0, rows.length);
  set(1, keys.length);
  let pos = head.length;
  let cursor = posts;
  for (const [i, { key, refs, base }] of keys.entries()) {
    if (i) assert(keys[i - 1].key.compare(key) < 0);
    set(directory + 2 * i, pos);
    set(directory + 2 * i + 1, cursor);
    for (const id of refs) {
      assert(Number.isInteger(id) && id >= 0 && id < (base === 1 ? symbols : rows.length - base));
      set(cursor++, id + base);
    }
    pos += key.length;
  }
  set(posts - 2, pos);
  set(posts - 1, cursor);
  for (const [i, row] of rows.entries()) {
    set(2 + i, pos);
    pos += row.length;
  }
  set(directory - 1, pos);
  fs.writeFileSync(file, Buffer.concat([head, ...keys.map(k => k.key), ...rows]), { flag: 'wx' });
}

export function openMapped(addon, fd, scalar = false, binary = false, ranked = binary) {
  let decode;
  const { MappedNavigation } = require(addon);
  const db = new MappedNavigation(fd);
  let decodedBytes = 0;
  function rows(ids) {
    const result = [];
    const limit = scalar ? 1 : 4096;
    for (let i = 0; i < ids.length; i += limit) {
      const chunk = ids.subarray(i, i + limit);
      const bytes = db.readRows(chunk, Boolean(decode));
      decodedBytes += bytes.length;
      const data = decode ? decode(bytes, chunk.length) : JSON.parse(bytes);
      assert.equal(data.length, chunk.length);
      result.push(...data);
    }
    return result;
  }
  function postings(keys) {
    if (scalar) return keys.map(k => db.postings([k]).subarray(1));
    const data = db.postings(keys);
    return keys.map((_, i) => data.subarray(i ? data[i - 1] : keys.length, data[i]));
  }
  let meta;
  if (binary) {
    try {
      [meta] = rows(Uint32Array.of(0));
      decode = decoder(meta.schemas);
      delete meta.schemas;
    } catch (error) { db.close(); throw error; }
  }
  return { meta, rank: ranked ? ranker(db, rows) : undefined, rows, postings, decodedBytes: () => decodedBytes, close: () => db.close() };
}
