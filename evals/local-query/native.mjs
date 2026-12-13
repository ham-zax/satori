// Linux eval adapter. A process is scoped to exactly one frozen generation.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createInterface } from 'node:readline';

export function serve(binary, db) {
  const child = spawn(binary, ['serve', db], { stdio: ['pipe', 'pipe', 'inherit'] });
  const pending = [];
  let failure;
  function fail(error) {
    failure ??= error;
    for (const request of pending.splice(0)) request.reject(failure);
    child.kill();
  }
  child.on('error', fail);
  child.stdin.on('error', fail);
  const closed = new Promise(resolve => child.once('close', code => {
    fail(new Error('Rust worker closed with code ' + code));
    resolve(code);
  }));
  createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', line => {
    try {
      const value = JSON.parse(line);
      assert(pending.length);
      pending.shift().resolve(value);
    } catch (error) { fail(error); }
  });
  return {
    pid: child.pid,
    call(...fields) {
      if (failure) return Promise.reject(failure);
      assert(fields.every(x => !/[\t\r\n]/.test(String(x))));
      return new Promise((resolve, reject) => {
        pending.push({ resolve, reject });
        child.stdin.write(fields.join('\t') + '\n');
      });
    },
    close() {
      child.stdin.end();
      return closed;
    },
  };
}

// Synchronous Map.get consumers cannot await a pipe. Use the same SATLQ001
// directory and pread only the selected JSON record, without a second graph.
export function openNavigation(db) {
  const fd = fs.openSync(db, 'r');
  const read = (offset, size) => {
    const buf = Buffer.allocUnsafe(size);
    assert.equal(fs.readSync(fd, buf, 0, size, offset), size);
    return buf;
  };
  try {
    const header = read(0, 128);
    assert.equal(header.toString('ascii', 0, 8), 'SATLQ001');
    const n = header.readUInt32LE(24);
    const start = Number(header.readBigUInt64LE(112));
    const length = 16 * n + Number(header.readBigUInt64LE(48));
    assert.equal(start + length, fs.fstatSync(fd).size);
    const index = read(start, length);
    const keyEnd = i => 16 * n + (i < 0 ? 0 : index.readUInt32LE(i * 4));
    return {
      count: header.readUInt32LE(8),
      get(key) {
        const bytes = Buffer.from(key);
        let lo = 0, hi = n;
        while (lo < hi) {
          const i = (lo + hi) >>> 1;
          const cmp = index.compare(bytes, 0, bytes.length, keyEnd(i - 1), keyEnd(i));
          if (cmp < 0) lo = i + 1;
          else if (cmp > 0) hi = i;
          else {
            const offset = Number(index.readBigUInt64LE(n * 4 + i * 8));
            const size = index.readUInt32LE(n * 12 + i * 4);
            assert(offset + size <= start);
            return JSON.parse(read(offset, size));
          }
        }
        return undefined;
      },
      close: () => fs.closeSync(fd),
    };
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

// Resume after the final scanned hit so restrictive filters cannot truncate matches.
export async function retrieve(worker, request, op, query, admit) {
  const { signal, limit, minimumScore } = request;
  signal?.throwIfAborted();
  if (limit === 0) return [];
  if (!Number.isSafeInteger(limit) || limit < 0 || limit > 4096) return undefined;
  const results = [];
  let cursor = [];
  for (let k = limit; ; k = Math.min(4096, k * 2)) {
    const next = await worker.call(op, k, query, ...cursor);
    signal?.throwIfAborted();
    if (!next.length) return results;
    const docs = await worker.call('get', ...next.map(([i]) => 'd:' + i));
    signal?.throwIfAborted();
    assert.equal(docs.length, next.length);
    for (const [i, document] of docs.entries()) {
      const score = next[i][1];
      assert(document && Number.isFinite(score));
      if (minimumScore !== undefined && score < minimumScore) return results;
      if (!admit || admit(document)) results.push({ document, score });
      if (results.length === limit) return results;
    }
    if (next.length < k) return results;
    cursor = next.at(-1);
  }
}
