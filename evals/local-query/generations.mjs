import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import { openNavigation, serve } from './native.mjs';
import { readBinding } from './publication.mjs';

function signature(generation) {
  return ['query.json', 'query.db'].map(file => {
    const stat = fs.lstatSync(join(generation, file), { bigint: true });
    assert(stat.isFile(), 'invalid query artifact');
    return [stat.dev, stat.ino, stat.size, stat.ctimeNs].join(':');
  }).join('/');
}

// The publication store pins the generation before we open anything. Keep one
// warm reader per root, plus older readers only while their leases overlap.
export function generationReaders({ binary, analyzer, record }) {
  const byCollection = new Map();
  const warm = new Map();
  const closing = new Set();
  function retire(reader) {
    if (!reader || reader.pins || warm.get(reader.root) === reader) return;
    byCollection.delete(reader.collectionName);
    reader.navigation?.close();
    if (reader.worker) {
      const done = reader.worker.close();
      closing.add(done);
      void done.then(() => closing.delete(done));
    }
  }
  function bind(lease, generation) {
    const pub = lease.publication;
    const collection = pub.vector.collectionName;
    let reader = byCollection.get(collection);
    const witness = signature(generation);
    if (reader) {
      assert.equal(reader.generation, generation);
      assert.equal(reader.witness, witness, 'query artifact changed after verification');
      assert.equal(reader.publication, lease.id);
      assert.equal(reader.root, pub.canonicalRoot);
    } else {
      const binding = readBinding(generation, pub, analyzer);
      assert.equal(signature(generation), witness);
      reader = { ...binding, generation, witness, pins: 0 };
      byCollection.set(collection, reader);
    }
    const previous = warm.get(reader.root);
    warm.set(reader.root, reader);
    retire(previous);
    reader.pins++;
    let released = false;
    return { ...lease, release() {
      if (released) return;
      released = true;
      reader.pins--;
      try { retire(reader); } finally { lease.release(); }
    } };
  }
  return {
    bind,
    forCollection(collection) {
      const reader = byCollection.get(collection);
      return reader?.pins ? reader : undefined;
    },
    forNavigation(input) {
      for (const r of byCollection.values()) {
        if (r.pins && r.root === input.normalizedRootPath && r.publication === input.publicationId
          && input.navigationRoot === join(r.generation, 'navigation')) return r;
      }
    },
    worker(reader) {
      if (!reader.worker) {
        reader.worker = serve(binary, reader.db);
        record({ op: 'worker', pid: reader.worker.pid, root: reader.root });
      }
      return reader.worker;
    },
    get(reader, key) {
      reader.navigation ??= openNavigation(reader.db);
      return reader.navigation.get(key);
    },
    async close() {
      warm.clear();
      for (const reader of byCollection.values()) {
        assert.equal(reader.pins, 0, 'publication reader still pinned');
        retire(reader);
      }
      await Promise.all(closing);
    },
  };
}
