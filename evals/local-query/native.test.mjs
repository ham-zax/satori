import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openNavigation, retrieve, serve } from './native.mjs';

test('live search uses the same artifact as batch, including ties, filtered prefixes and missing keys', async t => {
  const dir = fs.mkdtempSync(join(os.tmpdir(), 'satori-live-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'rust');
  const db = join(dir, 'test.db');
  execFileSync('rustc', ['--edition=2021', '-Dwarnings', join(import.meta.dirname, 'rust.rs'), '-o', bin]);
  const write = (name, data) => fs.writeFileSync(join(dir, name), data);
  const query = new Float32Array(256);
  query[0] = 1;
  const docs = Array.from({ length: 54 }, (_, i) => ({ id: i, relativePath: i < 44 ? 'skip' : 'keep' }));
  const records = docs.map(doc => 'd:' + doc.id + '\t' + JSON.stringify(doc));
  records.push('s:1\t{"label":"λ"}', 'out:1\t[{"target":"2"}]', 'in:2\t[{"source":"1"}]');
  write('vectors.f32', Buffer.concat(docs.map(() => Buffer.from(query.buffer))));
  write('queries.f32', Buffer.from(query.buffer));
  write('terms.txt', 'parse http server\n'.repeat(docs.length));
  write('queries.txt', 'parse http\n');
  write('keys.txt', 's:1\n');
  write('nav.tsv', records.sort().join('\n') + '\n');
  execFileSync(bin, ['build', dir, db]);
  const batch = execFileSync(bin, ['run', dir, db], { encoding: 'utf8' }).trim().split('\n').map(s => JSON.parse(s));
  const lookup = openNavigation(db);
  const worker = serve(bin, db);
  try {
    const keys = ['s:1', 'out:1', 'in:2', 's:missing', 'd:0'];
    const vector = query.join(' ');
    const [dense, lex, selected] = await Promise.all([
      worker.call('dense', 50, vector), worker.call('lex', 50, 'parse http'), worker.call('get', ...keys),
    ]);
    assert.deepEqual(dense, batch.find(r => r.op === 'dense').hits);
    assert.deepEqual(lex, batch.find(r => r.op === 'lex').hits);
    assert.deepEqual(selected, keys.map(k => lookup.get(k) ?? null));
    assert.deepEqual(selected, [{ label: 'λ' }, [{ target: '2' }], [{ source: '1' }], null, docs[0]]);
    const filtered = await retrieve(worker, { limit: 8 }, 'dense', vector, doc => doc.relativePath === 'keep');
    assert.deepEqual(filtered.map(h => h.document), docs.slice(44, 52));
    assert.deepEqual(await retrieve(worker, { limit: 2, minimumScore: 1.1 }, 'dense', vector), []);
    assert.equal(await retrieve(worker, { limit: 4097 }, 'dense', vector), undefined);
  } finally {
    lookup.close();
    assert.equal(await worker.close(), 0);
  }
});

test('abort in flight drains the response before returning and never starts hydration', async () => {
  const abort = new AbortController();
  let calls = 0;
  const worker = { async call() {
    calls++;
    abort.abort();
    return [[0, 1]];
  } };
  await assert.rejects(retrieve(worker, { limit: 1, signal: abort.signal }, 'lex', 'x'), { name: 'AbortError' });
  assert.equal(calls, 1);
});

test('all terms intersect before ranking, and filtered results can cross the worker page bound', async t => {
  const dir = fs.mkdtempSync(join(os.tmpdir(), 'satori-all-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'rust');
  const db = join(dir, 'test.db');
  execFileSync('rustc', ['--edition=2021', '-Dwarnings', join(import.meta.dirname, 'rust.rs'), '-o', bin]);
  const n = 4101;
  const rows = Array.from({ length: n }, (_, i) => 'd:' + i + '\t' + JSON.stringify({ id: i }));
  fs.writeFileSync(join(dir, 'nav.tsv'), rows.sort().join('\n') + '\n');
  fs.writeFileSync(join(dir, 'vectors.f32'), Buffer.alloc(n * 256 * 4));
  fs.writeFileSync(join(dir, 'terms.txt'), 'alpha alpha\n'.repeat(n - 2) + 'alpha beta\nbeta\n');
  execFileSync(bin, ['build', dir, db]);
  const worker = serve(bin, db);
  try {
    const and = async q => (await worker.call('all', 1, q)).map(([i]) => i);
    assert.deepEqual(await and('alpha beta'), [n - 2]);
    assert.deepEqual(await and('alpha alpha beta'), [n - 2]);
    assert.deepEqual(await and('alpha unknown'), []);
    assert.deepEqual(await and(''), []);
    assert.deepEqual(await and('beta'), [n - 1]);
    const tail = await retrieve(worker, { limit: 2 }, 'lex', 'alpha', doc => doc.id >= n - 3);
    assert.deepEqual(tail.map(hit => hit.document.id), [n - 3, n - 2]);
    const tied = await retrieve(worker, { limit: 2 }, 'dense', new Float32Array(256).join(' '), doc => doc.id >= n - 2);
    assert.deepEqual(tied.map(hit => hit.document.id), [n - 2, n - 1]);
  } finally {
    await worker.close();
  }
});
