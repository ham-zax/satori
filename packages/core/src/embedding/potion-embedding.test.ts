import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    POTION_DIMENSION,
    POTION_MODEL_ID,
    POTION_RETAINED_TOKEN_LIMIT,
    POTION_SEMANTIC_VERSION,
    PotionEmbedding,
    restoreVerifiedOwnerExecutableBit,
} from './potion-embedding.js';
import { EmbeddingProviderError } from './base-embedding.js';
import { EventEmitter } from 'node:events';

type TestPotionEmbeddingConstructor = new (config: {
    helperPath: string;
    modelPath: string;
    requestTimeoutMs: number;
    startupTimeoutMs: number;
    maxBatchItems: number;
    maxPendingItems?: number;
    idleShutdownMs?: number;
}) => PotionEmbedding;

const TestPotionEmbedding = PotionEmbedding as unknown as TestPotionEmbeddingConstructor;
const NODE_SHEBANG = !/\s/.test(process.execPath) && process.execPath.length < 120
    ? `#!${process.execPath}`
    : '#!/usr/bin/env node';

test('Potion startup accepts readiness already in the pipe after an event-loop stall', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-potion-startup-'));
    const helperPath = path.join(root, 'ready-worker.cjs');
    const marker = path.join(root, 'ready-written');
    const frame = JSON.stringify({
        ready: true, modelLoadedOnce: true, retainedTokenLimit: 4096, networkBlocked: true,
    }) + '\n';
    fs.writeFileSync(helperPath, `${NODE_SHEBANG}
const fs = require('node:fs');
process.stdout.write(${JSON.stringify(frame)}, () => fs.writeFileSync(${JSON.stringify(marker)}, String(Date.now())));
process.stdin.resume();
`, { mode: 0o755 });
    const embedding = new TestPotionEmbedding({
        helperPath, modelPath: root, requestTimeoutMs: 500, startupTimeoutMs: 1000, maxBatchItems: 1,
    });
    t.after(async () => {
        await embedding.close();
        fs.rmSync(root, { recursive: true, force: true });
    });
    const started = Date.now();
    const readiness = (embedding as unknown as { start(): Promise<void> }).start();
    // The marker proves the helper flushed its complete ready frame before
    // the deadline. Keep the parent from polling the pipe until after it.
    while (!fs.existsSync(marker) && Date.now() - started < 1000) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
    }
    assert.ok(fs.existsSync(marker), 'helper must write readiness before the deadline');
    assert.ok(Number(fs.readFileSync(marker, 'utf8')) - started < 1000);
    while (Date.now() - started < 1100) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
    }
    await readiness;
});

test('Potion startup still rejects a worker that never reports readiness', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-potion-silent-'));
    const helperPath = path.join(root, 'silent-worker.cjs');
    fs.writeFileSync(helperPath, '#!/usr/bin/env node\nprocess.stdin.resume();\n', { mode: 0o755 });
    const embedding = new TestPotionEmbedding({
        helperPath, modelPath: root, requestTimeoutMs: 500, startupTimeoutMs: 100, maxBatchItems: 1,
    });
    t.after(async () => {
        await embedding.close();
        fs.rmSync(root, { recursive: true, force: true });
    });
    await assert.rejects(
        (embedding as unknown as { start(): Promise<void> }).start(),
        (error: unknown) => error instanceof EmbeddingProviderError
            && error.code === 'EMBEDDING_PROVIDER_TIMEOUT'
            && error.message === 'Potion worker readiness timed out.',
    );
});

test('Potion close rejects an in-flight startup immediately and stops the worker', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-potion-close-starting-'));
    const helperPath = path.join(root, 'silent-worker.cjs');
    fs.writeFileSync(helperPath, `${NODE_SHEBANG}\nprocess.stdin.resume();\n`, { mode: 0o755 });
    const embedding = new TestPotionEmbedding({
        helperPath, modelPath: root, requestTimeoutMs: 5_000, startupTimeoutMs: 30_000, maxBatchItems: 1,
    });
    t.after(async () => {
        await embedding.close();
        fs.rmSync(root, { recursive: true, force: true });
    });

    const starting = (embedding as unknown as { start(): Promise<void> }).start();
    const internals = embedding as unknown as { child: import('node:child_process').ChildProcess | null; state: string };
    const child = internals.child;
    assert.ok(child, 'worker process should be spawned');

    const settled = Promise.all([
        assert.rejects(
            starting,
            (error: unknown) => error instanceof EmbeddingProviderError
                && error.code === 'EMBEDDING_PROVIDER_UNAVAILABLE'
                && error.message === 'Potion worker is shutting down.',
        ),
        embedding.close(),
    ]);
    const outcome = await Promise.race([
        settled.then(() => 'settled'),
        new Promise<string>((resolve) => setTimeout(() => resolve('timed_out'), 2_000)),
    ]);
    assert.equal(outcome, 'settled', 'close() during starting must reject startupPromise promptly');
    assert.equal(internals.state, 'closed');
    assert.ok(child.exitCode !== null || child.signalCode !== null, 'worker process must exit on close');
});

test('Potion close lets a ready worker exit cleanly on shutdown ack without SIGKILL', async (t) => {
    const embedding = await createFakeEmbedding(t);
    const internals = embedding as unknown as { child: import('node:child_process').ChildProcess | null; state: string };
    const child = internals.child;
    assert.ok(child, 'worker process should be running');

    await embedding.close();
    assert.equal(internals.state, 'closed');
    assert.equal(child.exitCode, 0);
    assert.equal(child.signalCode, null);
});

test('Potion close reaps a worker that ignores shutdown before resolving', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-potion-close-ignore-'));
    const helperPath = path.join(root, 'ignore-shutdown-worker.cjs');
    // Ignore both the shutdown frame and SIGTERM so close() must escalate to
    // SIGKILL and then prove the child exited before resolving.
    fs.writeFileSync(helperPath, `${NODE_SHEBANG}\nprocess.stdout.write(JSON.stringify({
  ready: true,
  modelLoadedOnce: true,
  retainedTokenLimit: 4096,
  networkBlocked: true,
}) + '\\n');
process.on('SIGTERM', () => {});
setInterval(() => {}, 1000);
`, { mode: 0o755 });
    const embedding = new TestPotionEmbedding({
        helperPath,
        modelPath: root,
        requestTimeoutMs: 100,
        startupTimeoutMs: 1_000,
        maxBatchItems: 1,
    });
    t.after(async () => {
        await embedding.close();
        fs.rmSync(root, { recursive: true, force: true });
    });

    const internals = embedding as unknown as {
        start(): Promise<void>;
        child: import('node:child_process').ChildProcess | null;
    };
    await internals.start();
    const child = internals.child;
    assert.ok(child?.pid, 'worker process should be running');
    const pid = child.pid;

    await embedding.close();
    assert.ok(
        child.exitCode !== null || child.signalCode !== null,
        'close() resolved before the worker process exited',
    );
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, 'worker process survived close()');
});

test('Potion close rejects instead of reporting closed when the worker never exits', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-potion-close-unexit-'));
    try {
        const embedding = new TestPotionEmbedding({
            helperPath: path.join(root, 'unused.cjs'),
            modelPath: root,
            requestTimeoutMs: 50,
            startupTimeoutMs: 1_000,
            maxBatchItems: 1,
        });
        // A child that accepts signals but never emits 'exit' (e.g. stuck in
        // uninterruptible sleep): bounded waits must fail teardown loudly
        // rather than letting close() report success over a live helper.
        const fakeChild = new EventEmitter() as EventEmitter & {
            pid: number;
            exitCode: number | null;
            signalCode: NodeJS.Signals | null;
            killedWith: NodeJS.Signals[];
            kill(signal?: NodeJS.Signals): boolean;
            stdin: { end(frame: string): void };
        };
        fakeChild.pid = 424242;
        fakeChild.exitCode = null;
        fakeChild.signalCode = null;
        fakeChild.killedWith = [];
        fakeChild.kill = (signal?: NodeJS.Signals) => {
            fakeChild.killedWith.push(signal ?? 'SIGTERM');
            return true;
        };
        fakeChild.stdin = { end: () => undefined };
        const internals = embedding as unknown as {
            state: string;
            child: unknown;
            stopChild(child: unknown, requestShutdown: boolean): Promise<void>;
        };
        internals.state = 'ready';
        internals.child = fakeChild;

        await assert.rejects(embedding.close(), /did not exit/);
        assert.ok(fakeChild.killedWith.includes('SIGKILL'), 'close must escalate to SIGKILL');
        assert.equal(internals.state, 'closing', 'close must not report closed while the worker is unaccounted for');
        await embedding.close().catch(() => undefined);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('Potion failed idle release blocks restart and close until the worker exit is confirmed', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-potion-idle-unexit-'));
    try {
        // If a restart erroneously spawns a helper, this marker records it.
        const spawnMarker = path.join(root, 'spawned');
        const helperPath = path.join(root, 'counter-worker.cjs');
        fs.writeFileSync(helperPath, `${NODE_SHEBANG}
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(spawnMarker)}, 'x');
process.stdout.write(JSON.stringify({
  ready: true,
  modelLoadedOnce: true,
  retainedTokenLimit: 4096,
  networkBlocked: true,
}) + '\\n');
process.stdin.resume();
`, { mode: 0o755 });
        const embedding = new TestPotionEmbedding({
            helperPath,
            modelPath: root,
            requestTimeoutMs: 50,
            startupTimeoutMs: 1_000,
            maxBatchItems: 1,
        });
        // Same fake non-exiting child as the close test above: signals are
        // accepted but 'exit' is never emitted, so stopChild cannot confirm
        // the helper is gone and the idle-release failure must be retained.
        const fakeChild = new EventEmitter() as EventEmitter & {
            pid: number;
            exitCode: number | null;
            signalCode: NodeJS.Signals | null;
            killedWith: NodeJS.Signals[];
            kill(signal?: NodeJS.Signals): boolean;
            stdin: { end(frame: string): void };
        };
        fakeChild.pid = 424243;
        fakeChild.exitCode = null;
        fakeChild.signalCode = null;
        fakeChild.killedWith = [];
        fakeChild.kill = (signal?: NodeJS.Signals) => {
            fakeChild.killedWith.push(signal ?? 'SIGTERM');
            return true;
        };
        fakeChild.stdin = { end: () => undefined };
        const internals = embedding as unknown as {
            state: string;
            child: unknown;
        };
        internals.state = 'ready';
        internals.child = fakeChild;

        await assert.rejects(embedding.releaseIdleWorker(), /did not exit/);
        assert.ok(fakeChild.killedWith.includes('SIGKILL'), 'idle release must escalate to SIGKILL');
        assert.notEqual(internals.state, 'closed');

        // Restart must not spawn a second helper over the unconfirmed first.
        await assert.rejects(embedding.embedQuery('after failed idle release'), /did not exit/);
        assert.equal(fs.existsSync(spawnMarker), false, 'restart spawned a second helper without confirmed exit');

        // A later close must not resolve closed over the unconfirmed worker.
        await assert.rejects(embedding.close(), /did not exit/);
        assert.equal(internals.state, 'closing', 'close must not report closed while the worker is unaccounted for');
        await embedding.close().catch(() => undefined);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

const FAKE_WORKER = `${NODE_SHEBANG}\n` + String.raw`const readline = require('node:readline');

process.stdout.write(JSON.stringify({
  ready: true,
  modelLoadedOnce: true,
  retainedTokenLimit: 4096,
  networkBlocked: true,
}) + '\n');

function encodeSingle(text) {
  if (text === '__timeout__') return { timeout: true };
  if (text === '__crash__') process.exit(17);
  if (text.trim() === '') {
    return { ok: false, errorCode: 'EMPTY_INPUT' };
  }
  if (text === '__all_unknown__' || text === '__oversized__') {
    const errorCode = text === '__all_unknown__' ? 'ALL_UNKNOWN_INPUT' : 'OVERSIZED_INPUT';
    return { ok: false, errorCode };
  }
  let vector;
  if (text === '__wrong_dimensions__') {
    vector = [1];
  } else if (text === '__zero__') {
    vector = Array(256).fill(0);
  } else if (text === '__non_finite__') {
    vector = [null, ...Array(255).fill(0)];
  } else if (text === '__unnormalized__') {
    vector = [2, ...Array(255).fill(0)];
  } else {
    const angle = (Buffer.byteLength(text, 'utf8') % 100) / 100;
    vector = [Math.cos(angle), Math.sin(angle), ...Array(254).fill(0)];
  }
  return {
    ok: true,
    retainedTokenCount: 1,
    vector,
  };
}

const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on('line', (line) => {
  const request = JSON.parse(line);
  if (request.op === 'shutdown') {
    process.stdout.write(JSON.stringify({ id: request.id, ok: true }) + '\n', () => process.exit(0));
    return;
  }
  if (request.op === 'encode_batch') {
    const delayMatch = request.texts.find((t) => typeof t === 'string' && t.startsWith('__delay_'));
    const delayMs = delayMatch ? parseInt(delayMatch.match(/__delay_(\d+)ms__/)[1], 10) : 0;
    const sendBatch = () => {
      const items = [];
      for (const text of request.texts) {
        const res = encodeSingle(text);
        if (res.timeout) return;
        if (!res.ok) {
          process.stdout.write(JSON.stringify({ id: request.id, ok: false, errorCode: res.errorCode }) + '\n');
          return;
        }
        items.push({ retainedTokenCount: res.retainedTokenCount, vector: res.vector });
      }
      if (request.texts.includes('__dribble__')) {
        // Seven-byte writes split the frame inside strings, escapes, and nesting.
        const frame = JSON.stringify({ id: request.id, note: 'a"}]{[\\"', ok: true, items }) + '\n';
        const writePiece = (offset) => {
          if (offset >= frame.length) return;
          process.stdout.write(frame.slice(offset, offset + 7), () => setTimeout(() => writePiece(offset + 7), 1));
        };
        writePiece(0);
        return;
      }
      process.stdout.write(JSON.stringify({
        id: request.id,
        ok: true,
        items,
      }) + '\n');
    };
    if (delayMs > 0) {
      setTimeout(sendBatch, delayMs);
    } else {
      sendBatch();
    }
    return;
  }
  const delayMatch = typeof request.text === 'string' && request.text.startsWith('__delay_') ? request.text : null;
  const delayMs = delayMatch ? parseInt(delayMatch.match(/__delay_(\d+)ms__/)[1], 10) : 0;
  const sendSingle = () => {
    const res = encodeSingle(request.text);
    if (res.timeout) return;
    if (!res.ok) {
      process.stdout.write(JSON.stringify({ id: request.id, ok: false, errorCode: res.errorCode }) + '\n');
      return;
    }
    process.stdout.write(JSON.stringify({
      id: request.id,
      ok: true,
      retainedTokenCount: res.retainedTokenCount,
      vector: res.vector,
    }) + '\n');
  };
  if (delayMs > 0) {
    setTimeout(sendSingle, delayMs);
  } else {
    sendSingle();
  }
});
`;

async function createFakeEmbedding(
    t: TestContext,
    overrides: {
        requestTimeoutMs?: number;
        maxBatchItems?: number;
        maxPendingItems?: number;
        idleShutdownMs?: number;
    } = {},
): Promise<PotionEmbedding> {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-potion-worker-'));
    const helperPath = path.join(root, 'fake-worker.cjs');
    const modelPath = path.join(root, 'model');
    fs.mkdirSync(modelPath);
    fs.writeFileSync(helperPath, FAKE_WORKER, { mode: 0o755 });
    const embedding = new TestPotionEmbedding({
        helperPath,
        modelPath,
        requestTimeoutMs: overrides.requestTimeoutMs ?? 5_000,
        startupTimeoutMs: 5_000,
        maxBatchItems: overrides.maxBatchItems ?? 4,
        maxPendingItems: overrides.maxPendingItems,
        idleShutdownMs: overrides.idleShutdownMs,
    });
    t.after(async () => {
        await embedding.close();
        fs.rmSync(root, { recursive: true, force: true });
    });
    await (embedding as unknown as { start(): Promise<void> }).start();
    return embedding;
}

test('Potion worker limits remain bounded', () => {
    assert.throws(() => new TestPotionEmbedding({
        helperPath: '/tmp/helper',
        modelPath: '/tmp/model',
        requestTimeoutMs: 300_001,
        startupTimeoutMs: 1_000,
        maxBatchItems: 32,
    }), /no greater than 300000/);
    assert.throws(() => new TestPotionEmbedding({
        helperPath: '/tmp/helper',
        modelPath: '/tmp/model',
        requestTimeoutMs: 1_000,
        startupTimeoutMs: 1_000,
        maxBatchItems: 65,
    }), /no greater than 64/);
    assert.throws(() => new TestPotionEmbedding({
        helperPath: '/tmp/helper',
        modelPath: '/tmp/model',
        requestTimeoutMs: 1_000,
        startupTimeoutMs: 1_000,
        maxBatchItems: 1,
        maxPendingItems: 0,
    }), /pending capacity/);
    assert.throws(() => new TestPotionEmbedding({
        helperPath: '/tmp/helper',
        modelPath: '/tmp/model',
        requestTimeoutMs: 1_000,
        startupTimeoutMs: 1_000,
        maxBatchItems: 1,
        maxPendingItems: 257,
    }), /no greater than 256/);
    assert.throws(() => new TestPotionEmbedding({
        helperPath: '/tmp/helper',
        modelPath: '/tmp/model',
        requestTimeoutMs: 1_000,
        startupTimeoutMs: 1_000,
        maxBatchItems: 32,
        maxPendingItems: 8,
    }), /no smaller than the maximum batch size/);
});

test('Potion provider preserves the frozen semantic identity and exact symmetric input', async (t) => {
    const embedding = await createFakeEmbedding(t);
    const query = await embedding.embedQuery('symmetric witness');
    const [document] = await embedding.embedDocuments(['symmetric witness']);

    assert.equal(query.dimension, POTION_DIMENSION);
    assert.equal(query.vector.length, POTION_DIMENSION);
    assert.deepEqual(document, query);
    assert.ok(query.vector.every(Number.isFinite));
    assert.ok(Math.abs(Math.hypot(...query.vector) - 1) <= 1e-5);
    assert.deepEqual(embedding.getIdentity(), {
        provider: 'Potion',
        model: `${POTION_MODEL_ID}+${POTION_SEMANTIC_VERSION}`,
        dimension: POTION_DIMENSION,
        artifactDigest: null,
        normalizationPolicy: 'provider_output_v1',
    });
});

test('Potion releases an idle worker and restarts it on the next request', async (t) => {
    const embedding = await createFakeEmbedding(t, { idleShutdownMs: 50 });
    const internals = embedding as unknown as { child: { pid?: number } | null; state: string };
    const workerPid = () => internals.child?.pid;
    const first = await embedding.embedQuery('before idle');
    const firstPid = workerPid();
    assert.ok(firstPid);

    const idleDeadline = Date.now() + 2_000;
    while ((internals.state !== 'idle' || workerPid() !== undefined) && Date.now() < idleDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(internals.state, 'idle');
    assert.equal(workerPid(), undefined);

    const [second, third] = await Promise.all([
        embedding.embedQuery('before idle'),
        embedding.embedDocuments(['after idle']),
    ]);
    assert.deepEqual(second, first);
    assert.equal(third.length, 1);
    assert.equal(internals.state, 'ready');
    assert.notEqual(workerPid(), firstPid);

    const secondPid = workerPid();
    await embedding.releaseIdleWorker();
    assert.equal(internals.state, 'idle');
    assert.equal(workerPid(), undefined);

    const fourth = await embedding.embedQuery('before idle');
    assert.deepEqual(fourth, first);
    assert.equal(internals.state, 'ready');
    assert.notEqual(workerPid(), secondPid);
});

test('Potion provider batches on one bounded worker and preserves input order', async (t) => {
    const embedding = await createFakeEmbedding(t, { maxBatchItems: 2 });
    const vectors = await embedding.embedDocuments(['a', 'longer input']);

    assert.equal(vectors.length, 2);
    assert.notDeepEqual(vectors[0], vectors[1]);
    assert.deepEqual(await embedding.embedDocuments([]), []);
    await assert.rejects(
        embedding.embedDocuments(['a', 'b', 'c']),
        (error: unknown) => error instanceof EmbeddingProviderError
            && error.code === 'EMBEDDING_PROVIDER_INVALID_REQUEST',
    );
});

test('Potion worker pending capacity bounds total outstanding work and recovers on completion', async (t) => {
    const embedding = await createFakeEmbedding(t, { maxBatchItems: 4, maxPendingItems: 8 });

    // Keep two 4-item batches in flight to occupy the full pending capacity
    const firstBatch = embedding.embedDocuments(['__delay_100ms__doc1', 'doc2', 'doc3', 'doc4']);
    const secondBatch = embedding.embedDocuments(['doc5', 'doc6', 'doc7', 'doc8']);

    // A 9th item while 8 are pending must immediately reject with queue full
    await assert.rejects(
        embedding.embedDocuments(['doc9']),
        (error: unknown) => error instanceof EmbeddingProviderError
            && error.code === 'EMBEDDING_PROVIDER_INVALID_REQUEST'
            && error.message.includes('queue is full'),
    );

    // Wait for the in-flight batches to finish
    assert.equal((await firstBatch).length, 4);
    assert.equal((await secondBatch).length, 4);

    // Pending capacity is now available again
    const subsequentDocs = await embedding.embedDocuments(['doc9']);
    assert.equal(subsequentDocs.length, 1);
});

test('concurrent foreground query is accepted while a full 32-item background batch is pending', async (t) => {
    const embedding = await createFakeEmbedding(t, { maxBatchItems: 32 });

    // Hold a full 32-item document batch in flight (delayed first item keeps the
    // worker busy while the client has all 32 items pending).
    const batchTexts = ['__delay_150ms__item0', ...Array.from({ length: 31 }, (_, i) => `item${i + 1}`)];
    const batchPromise = embedding.embedDocuments(batchTexts);

    // The batch dispatch is synchronous, so all 32 items are pending here.
    // A foreground query must not be rejected as "queue is full".
    const queryPromise = embedding.embedQuery('foreground query');

    const [batchDocs, queryDoc] = await Promise.all([batchPromise, queryPromise]);
    assert.equal(batchDocs.length, 32);
    assert.equal(queryDoc.vector.length, POTION_DIMENSION);
    assert.ok(queryDoc.vector.every(Number.isFinite));
    for (const doc of batchDocs) {
        assert.equal(doc.vector.length, POTION_DIMENSION);
        assert.ok(doc.vector.every(Number.isFinite));
    }
});

test('concurrent foreground query is accepted while two full 32-item background batches are pending', async (t) => {
    const embedding = await createFakeEmbedding(t, { maxBatchItems: 32 });

    // Hold two full 32-item document batches in flight (64 items total, consuming full background pending capacity)
    const batch1Texts = ['__delay_150ms__item0', ...Array.from({ length: 31 }, (_, i) => `b1_item${i + 1}`)];
    const batch2Texts = Array.from({ length: 32 }, (_, i) => `b2_item${i}`);
    const batch1Promise = embedding.embedDocuments(batch1Texts);
    const batch2Promise = embedding.embedDocuments(batch2Texts);

    // Both batches are dispatched synchronously, so 64 items are pending.
    // A 3rd document request must be rejected as queue full:
    await assert.rejects(
        embedding.embedDocuments(['b3_item0']),
        (error: unknown) => error instanceof EmbeddingProviderError
            && error.code === 'EMBEDDING_PROVIDER_INVALID_REQUEST'
            && error.message.includes('queue is full'),
    );

    // But a foreground query must be accepted using the reserved foreground capacity:
    const queryPromise = embedding.embedQuery('foreground query');

    const [batch1Docs, batch2Docs, queryDoc] = await Promise.all([
        batch1Promise,
        batch2Promise,
        queryPromise,
    ]);
    assert.equal(batch1Docs.length, 32);
    assert.equal(batch2Docs.length, 32);
    assert.equal(queryDoc.vector.length, POTION_DIMENSION);
    assert.ok(queryDoc.vector.every(Number.isFinite));
    for (const doc of [...batch1Docs, ...batch2Docs]) {
        assert.equal(doc.vector.length, POTION_DIMENSION);
        assert.ok(doc.vector.every(Number.isFinite));
    }
});

test('Potion provider classifies native invalid input without exposing source text', async (t) => {
    const embedding = await createFakeEmbedding(t);
    for (const input of ['', '__all_unknown__', '__oversized__']) {
        await assert.rejects(
            embedding.embedQuery(input),
            (error: unknown) => error instanceof EmbeddingProviderError
                && error.code === 'EMBEDDING_PROVIDER_INVALID_REQUEST'
                && (input.length === 0 || !error.message.includes(input)),
        );
    }
});

test('Potion provider classifies worker timeout with retryable flag', async (t) => {
    const embedding = await createFakeEmbedding(t, { requestTimeoutMs: 50 });
    await assert.rejects(
        embedding.embedQuery('__timeout__'),
        (error: unknown) => error instanceof EmbeddingProviderError
            && error.code === 'EMBEDDING_PROVIDER_TIMEOUT'
            && error.retryable === true,
    );
});

test('Potion provider accepts a reply that arrived while the event loop was blocked past the timeout', async (t) => {
    const embedding = await createFakeEmbedding(t, { requestTimeoutMs: 100, maxBatchItems: 64, maxPendingItems: 256 });
    // The replies together exceed one pipe read, so they arrive over several poll phases.
    const batches = Array.from({ length: 4 }, (_, b) =>
        embedding.embedDocuments(Array.from({ length: 64 }, (_, i) => `doc${b}-${i}`)));
    // Let the request frames reach the helper and their timers start.
    await new Promise((resolve) => setImmediate(resolve));
    // Synchronous work on the same thread (a full-index scan) holds the event
    // loop past the timeout while the helper's replies wait in the pipe.
    const blockedUntil = Date.now() + 1_000;
    while (Date.now() < blockedUntil) { /* block the event loop */ }

    const vectors = await Promise.all(batches);
    assert.deepEqual(vectors.map((batch) => batch.length), [64, 64, 64, 64]);
    assert.deepEqual(await embedding.embedQuery('after stall'), await embedding.embedQuery('after stall'));
});

test('Potion provider parses a reply frame that arrives in many small chunks', async (t) => {
    const embedding = await createFakeEmbedding(t, { requestTimeoutMs: 5_000 });
    const dribbled = await embedding.embedDocuments(['__dribble__', 'doc2']);
    // The fake vector depends only on byte length, so an 11-byte text without
    // the dribble marker gives the same vectors in one write.
    assert.deepEqual(dribbled, await embedding.embedDocuments(['xxxxxxxxxxx', 'doc2']));
});

test('Potion provider fails all pending requests when the worker crashes', async (t) => {
    const embedding = await createFakeEmbedding(t, { requestTimeoutMs: 1_000 });
    const pendingWork = embedding.embedQuery('__delay_200ms__');
    const crashTrigger = embedding.embedQuery('__crash__');

    await assert.rejects(
        crashTrigger,
        (error: unknown) => error instanceof EmbeddingProviderError
            && error.code === 'EMBEDDING_PROVIDER_UNAVAILABLE',
    );
    await assert.rejects(
        pendingWork,
        (error: unknown) => error instanceof EmbeddingProviderError
            && error.code === 'EMBEDDING_PROVIDER_UNAVAILABLE',
    );
    await assert.rejects(
        embedding.embedQuery('later work'),
        (error: unknown) => error instanceof EmbeddingProviderError
            && error.code === 'EMBEDDING_PROVIDER_UNAVAILABLE',
    );
});

test('repairs only the owner execute bit after exact helper verification', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'potion-mode-'));
    try {
        const helper = path.join(root, 'satori-potion');
        fs.writeFileSync(helper, Buffer.from('trusted-helper'));
        fs.chmodSync(helper, 0o644);
        const expected = crypto.createHash('sha256').update('trusted-helper').digest('hex');

        await restoreVerifiedOwnerExecutableBit({
            filePath: helper,
            expectedSha256: expected,
            label: 'helper',
        });

        assert.equal(fs.statSync(helper).mode & 0o777, 0o744);
        fs.accessSync(helper, fs.constants.X_OK);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('checksum mismatch does not chmod the helper', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'potion-mode-'));
    try {
        const helper = path.join(root, 'satori-potion');
        fs.writeFileSync(helper, Buffer.from('trusted-helper'));
        fs.chmodSync(helper, 0o644);

        await assert.rejects(
            restoreVerifiedOwnerExecutableBit({
                filePath: helper,
                expectedSha256: '0'.repeat(64),
                label: 'helper',
            }),
            (error: unknown) => error instanceof EmbeddingProviderError
                && error.code === 'EMBEDDING_PROVIDER_UNAVAILABLE',
        );
        assert.equal(fs.statSync(helper).mode & 0o777, 0o644);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('symlink helper is rejected before any mode repair', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'potion-mode-'));
    try {
        const target = path.join(root, 'target');
        fs.writeFileSync(target, Buffer.from('trusted-helper'));
        fs.chmodSync(target, 0o644);
        const helper = path.join(root, 'satori-potion');
        fs.symlinkSync(target, helper);
        const expected = crypto.createHash('sha256').update('trusted-helper').digest('hex');

        await assert.rejects(
            restoreVerifiedOwnerExecutableBit({
                filePath: helper,
                expectedSha256: expected,
                label: 'helper',
            }),
            (error: unknown) => error instanceof EmbeddingProviderError
                && error.code === 'EMBEDDING_PROVIDER_UNAVAILABLE',
        );
        assert.equal(fs.statSync(target).mode & 0o777, 0o644);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('directory helper is rejected', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'potion-mode-'));
    try {
        const helper = path.join(root, 'satori-potion');
        fs.mkdirSync(helper);
        await assert.rejects(
            restoreVerifiedOwnerExecutableBit({
                filePath: helper,
                expectedSha256: '0'.repeat(64),
                label: 'helper',
            }),
            (error: unknown) => error instanceof EmbeddingProviderError
                && error.code === 'EMBEDDING_PROVIDER_UNAVAILABLE',
        );
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('an already executable helper keeps its exact mode', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'potion-mode-'));
    try {
        const helper = path.join(root, 'satori-potion');
        fs.writeFileSync(helper, Buffer.from('trusted-helper'));
        fs.chmodSync(helper, 0o744);
        const expected = crypto.createHash('sha256').update('trusted-helper').digest('hex');

        await restoreVerifiedOwnerExecutableBit({
            filePath: helper,
            expectedSha256: expected,
            label: 'helper',
        });

        assert.equal(fs.statSync(helper).mode & 0o777, 0o744);
        fs.accessSync(helper, fs.constants.X_OK);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('Potion provider rejects malformed, zero, non-finite, and unnormalized output', async (t) => {
    const embedding = await createFakeEmbedding(t);
    for (const input of ['__wrong_dimensions__', '__zero__', '__non_finite__', '__unnormalized__']) {
        await assert.rejects(
            embedding.embedQuery(input),
            (error: unknown) => error instanceof EmbeddingProviderError
                && error.code === 'EMBEDDING_PROVIDER_ERROR',
        );
    }
});

test('Potion timeout terminates the worker and rejects later work', async (t) => {
    const embedding = await createFakeEmbedding(t, { requestTimeoutMs: 30 });
    await assert.rejects(
        embedding.embedQuery('__timeout__'),
        (error: unknown) => error instanceof EmbeddingProviderError
            && error.code === 'EMBEDDING_PROVIDER_TIMEOUT',
    );
    await assert.rejects(
        embedding.embedQuery('later work'),
        (error: unknown) => error instanceof EmbeddingProviderError
            && error.code === 'EMBEDDING_PROVIDER_UNAVAILABLE',
    );
});

test('Potion worker isolation contains a native process failure', async (t) => {
    const embedding = await createFakeEmbedding(t);
    await assert.rejects(
        embedding.embedQuery('__crash__'),
        (error: unknown) => error instanceof EmbeddingProviderError
            && error.code === 'EMBEDDING_PROVIDER_UNAVAILABLE',
    );
    await assert.rejects(
        embedding.embedQuery('later work'),
        (error: unknown) => error instanceof EmbeddingProviderError
            && error.code === 'EMBEDDING_PROVIDER_UNAVAILABLE',
    );
});

test('Potion runtime file validation fails closed when assets are missing', {
    skip: process.platform !== 'linux' || (process.arch !== 'x64' && process.arch !== 'arm64'),
}, async () => {
    await assert.rejects(
        PotionEmbedding.create({
            helperPath: path.join(os.tmpdir(), 'missing-potion-helper'),
            modelPath: path.join(os.tmpdir(), 'missing-potion-model'),
        }),
        (error: unknown) => error instanceof EmbeddingProviderError
            && error.code === 'EMBEDDING_PROVIDER_UNAVAILABLE'
            && !error.message.includes(os.tmpdir()),
    );
});

test('Potion runtime file validation rejects symlink assets', {
    skip: process.platform !== 'linux' || (process.arch !== 'x64' && process.arch !== 'arm64'),
}, async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'potion-validation-'));
    try {
        const realHelper = path.join(root, 'real-helper');
        const helperSymlink = path.join(root, 'satori-potion');
        const modelDir = path.join(root, 'model');
        fs.mkdirSync(modelDir);
        fs.writeFileSync(realHelper, 'helper', { mode: 0o755 });
        fs.symlinkSync(realHelper, helperSymlink);
        fs.writeFileSync(path.join(modelDir, 'model.safetensors'), 'model');
        fs.writeFileSync(path.join(modelDir, 'tokenizer.json'), 'tokenizer');
        fs.writeFileSync(path.join(modelDir, 'config.json'), 'config');

        await assert.rejects(
            PotionEmbedding.create({
                helperPath: helperSymlink,
                modelPath: modelDir,
            }),
            (error: unknown) => error instanceof EmbeddingProviderError
                && error.code === 'EMBEDDING_PROVIDER_UNAVAILABLE'
                && error.message.includes('must be a regular file'),
        );
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('Potion runtime file validation accepts the qualified Linux ARM64 target', {
    skip: process.platform !== 'linux' || process.arch !== 'arm64',
}, async () => {
    // The ARM64 gate must pass here, so the failure is the missing helper.
    await assert.rejects(
        PotionEmbedding.create({
            helperPath: path.join(os.tmpdir(), 'missing-potion-helper'),
            modelPath: path.join(os.tmpdir(), 'missing-potion-model'),
        }),
        (error: unknown) => error instanceof EmbeddingProviderError
            && error.code === 'EMBEDDING_PROVIDER_UNAVAILABLE'
            && error.message.includes('Pinned Potion helper is unavailable.'),
    );
});

test('Potion batch packing correctly handles pathological escaping and near-limit inputs', async (t) => {
    const embedding = await createFakeEmbedding(t, { maxBatchItems: 32 });
    const pathological = [
        'normal text',
        'text with "quotes" and \\backslashes\\ and \n newlines \r\n and \t tabs',
        'unicode \u0000 \u001f \ufffd symbols',
        JSON.stringify({ complex: 'json', nested: { array: [1, 2, 3] } }),
    ];
    const docs = await embedding.embedDocuments(pathological);
    assert.equal(docs.length, pathological.length);

    // Single item exceeding 1 MiB is rejected
    const hugeItem = 'a'.repeat(1_048_576);
    await assert.rejects(
        embedding.embedDocuments([hugeItem]),
        (error: unknown) => error instanceof EmbeddingProviderError
            && error.code === 'EMBEDDING_PROVIDER_INVALID_REQUEST',
    );
});

test('Potion batch subbatches and concurrent queries reserve unique request IDs without collision', async (t) => {
    const embedding = await createFakeEmbedding(t, { maxBatchItems: 64 });
    // Three ~400 KB items exceed one 1 MiB native frame, so they split into 2 subbatches.
    // batch 1 has a delayed first item so it stays in-flight while we issue a concurrent query.
    const batchTexts = ['__delay_50ms__' + 'a'.repeat(400_000), 'b'.repeat(400_000), 'c'.repeat(400_000)];

    const batchPromise = embedding.embedDocuments(batchTexts);
    // Allow batchPromise to execute synchronous subbatch ID planning and dispatch batch 1:
    await new Promise((resolve) => setTimeout(resolve, 5));

    // Concurrent embedQuery executes while batch 1 is in-flight:
    const queryPromise = embedding.embedQuery('concurrent query');

    const [batchDocs, queryDoc] = await Promise.all([batchPromise, queryPromise]);
    assert.equal(batchDocs.length, 3);
    assert.equal(queryDoc.vector.length, POTION_DIMENSION);
    assert.ok(queryDoc.vector.every(Number.isFinite));
    for (const doc of batchDocs) {
        assert.equal(doc.vector.length, POTION_DIMENSION);
        assert.ok(doc.vector.every(Number.isFinite));
    }
});

// @ts-expect-error TS1470: import.meta is available at test runtime under tsx.
const testModuleDirectory = typeof __dirname !== 'undefined' ? __dirname : path.dirname(fileURLToPath(import.meta.url));

const defaultRealHelperPath = path.resolve(
    testModuleDirectory,
    `../../../mcp/assets/potion/linux-${process.arch}/satori-potion`,
);
// The model bytes are architecture-neutral, so every Linux host shares the x64 model directory.
const defaultRealModelPath = path.resolve(
    testModuleDirectory,
    '../../../mcp/assets/potion/linux-x64/model',
);
const realHelperPath = process.env.SATORI_POTION_TEST_HELPER || (
    process.platform === 'linux'
        && (process.arch === 'x64' || process.arch === 'arm64')
        && fs.existsSync(defaultRealHelperPath)
        ? defaultRealHelperPath
        : undefined
);
const realModelPath = process.env.SATORI_POTION_TEST_MODEL || (
    process.platform === 'linux'
        && (process.arch === 'x64' || process.arch === 'arm64')
        && fs.existsSync(defaultRealModelPath)
        ? defaultRealModelPath
        : undefined
);
const REAL_HELPER_TEST_TIMEOUT_MS = 30_000;

test('pinned L1 helper satisfies the Core provider contract', {
    skip: !realHelperPath || !realModelPath,
}, async (t) => {
    const embedding = await PotionEmbedding.create({
        helperPath: realHelperPath as string,
        modelPath: realModelPath as string,
        startupTimeoutMs: REAL_HELPER_TEST_TIMEOUT_MS,
        requestTimeoutMs: REAL_HELPER_TEST_TIMEOUT_MS,
    });
    t.after(() => embedding.close());

    const query = await embedding.embedQuery('where is runtime configuration resolved?');
    const [document] = await embedding.embedDocuments([
        'export function resolveRuntimeConfiguration() { return config; }',
    ]);
    assert.equal(query.vector.length, POTION_DIMENSION);
    assert.equal(document.vector.length, POTION_DIMENSION);
    assert.ok(query.vector.every(Number.isFinite));
    assert.ok(document.vector.every(Number.isFinite));
});

interface RawWorkerClient {
    send(payload: Record<string, unknown>): Promise<{
        id: string;
        ok: boolean;
        items?: Array<{ retainedTokenCount: number; vector: number[] }>;
        retainedTokenCount?: number;
        vector?: number[];
        errorCode?: string;
    }>;
    close(): Promise<void>;
}

async function createRawWorkerClient(helperPath: string, modelPath: string): Promise<RawWorkerClient> {
    const child = spawn(helperPath, ['worker', modelPath, '--block-network'], {
        stdio: ['pipe', 'pipe', 'pipe'],
    });
    child.stderr.on('data', () => undefined);
    child.stdin.on('error', () => undefined);

    let readyResolve: () => void;
    const readyPromise = new Promise<void>((resolve) => {
        readyResolve = resolve;
    });

    const pending = new Map<string, {
        resolve: (res: {
            id: string;
            ok: boolean;
            items?: Array<{ retainedTokenCount: number; vector: number[] }>;
            retainedTokenCount?: number;
            vector?: number[];
            errorCode?: string;
        }) => void;
        reject: (err: Error) => void;
    }>();
    let stdoutBuffer = Buffer.alloc(0);

    child.stdout.on('data', (chunk: Buffer) => {
        stdoutBuffer = Buffer.concat([stdoutBuffer, chunk]);
        while (true) {
            let leading = 0;
            while (leading < stdoutBuffer.length && stdoutBuffer[leading] <= 0x20) {
                leading += 1;
            }
            if (leading > 0) {
                stdoutBuffer = stdoutBuffer.subarray(leading);
            }
            if (stdoutBuffer.length === 0) break;
            if (stdoutBuffer[0] !== 0x7b) break;

            let depth = 0;
            let inString = false;
            let escaped = false;
            let frameEnd = -1;
            for (let i = 0; i < stdoutBuffer.length; i += 1) {
                const byte = stdoutBuffer[i];
                if (inString) {
                    if (escaped) {
                        escaped = false;
                    } else if (byte === 0x5c) {
                        escaped = true;
                    } else if (byte === 0x22) {
                        inString = false;
                    }
                    continue;
                }
                if (byte === 0x22) {
                    inString = true;
                } else if (byte === 0x7b || byte === 0x5b) {
                    depth += 1;
                } else if (byte === 0x7d || byte === 0x5d) {
                    depth -= 1;
                    if (depth === 0) {
                        frameEnd = i + 1;
                        break;
                    }
                    if (depth < 0) break;
                }
            }
            if (frameEnd < 0) break;
            const frame = stdoutBuffer.subarray(0, frameEnd);
            stdoutBuffer = stdoutBuffer.subarray(frameEnd);
            try {
                const parsed = JSON.parse(frame.toString('utf8'));
                if (parsed.ready === true) {
                    readyResolve();
                    continue;
                }
                if (typeof parsed.id === 'string' && pending.has(parsed.id)) {
                    const handler = pending.get(parsed.id)!;
                    pending.delete(parsed.id);
                    handler.resolve(parsed);
                }
            } catch {
                // Ignore parse errors
            }
        }
    });

    await readyPromise;

    let seq = 0;
    return {
        send(payload: Record<string, unknown>) {
            return new Promise((resolve, reject) => {
                const id = (payload.id as string) || `raw-${++seq}`;
                pending.set(id, { resolve, reject });
                child.stdin.write(JSON.stringify({ ...payload, id }) + '\n');
            });
        },
        async close() {
            child.kill('SIGKILL');
        },
    };
}

test('pinned L1 helper satisfies single-encode vs batch-encode parity and failure classification via raw worker protocol', {
    skip: !realHelperPath || !realModelPath,
}, async (t) => {
    const rawWorker = await createRawWorkerClient(realHelperPath as string, realModelPath as string);
    t.after(() => rawWorker.close());

    const testTexts = [
        'function parseChunk(content: string): Chunk[] { return []; }',
        'export const MAX_WRITE_BATCH_SIZE = 256;',
        'class LanceDbVectorDatabase implements VectorDatabase { }',
        'import * as path from "node:path";',
        'const escaped = "quotes: \\"hello\\" \\n newlines";',
        'let sum = 0; for (let i = 0; i < 100; i++) { sum += i; }',
        'SELECT symbol_key, file_path FROM symbols WHERE start_line >= 10;',
    ];

    // 1. Single op: "encode" vs single-item batch op: "encode_batch"
    for (let i = 0; i < testTexts.length; i++) {
        const text = testTexts[i];
        const singleRes = await rawWorker.send({ op: 'encode', role: 'document', text });
        const batchRes = await rawWorker.send({ op: 'encode_batch', texts: [text] });

        assert.equal(singleRes.ok, true, `singleRes must be ok for text ${i}`);
        assert.equal(batchRes.ok, true, `batchRes must be ok for text ${i}`);
        assert.equal(Array.isArray(batchRes.items), true);
        assert.equal(batchRes.items?.length, 1);

        const singleVec = singleRes.vector!;
        const batchVec = batchRes.items![0].vector;
        assert.equal(singleRes.retainedTokenCount, batchRes.items![0].retainedTokenCount);
        assert.equal(singleVec.length, POTION_DIMENSION);
        assert.equal(batchVec.length, POTION_DIMENSION);

        let maxDiff = 0;
        let dotProduct = 0;
        let normSingleSq = 0;
        let normBatchSq = 0;
        for (let j = 0; j < POTION_DIMENSION; j++) {
            const diff = Math.abs(singleVec[j] - batchVec[j]);
            if (diff > maxDiff) maxDiff = diff;
            dotProduct += singleVec[j] * batchVec[j];
            normSingleSq += singleVec[j] * singleVec[j];
            normBatchSq += batchVec[j] * batchVec[j];
        }
        const cosineSim = dotProduct / (Math.sqrt(normSingleSq) * Math.sqrt(normBatchSq));

        assert.ok(maxDiff <= 1e-6, `Max diff ${maxDiff} must be <= 1e-6 for item ${i}`);
        assert.ok(cosineSim >= 0.999999, `Cosine similarity ${cosineSim} must be >= 0.999999 for item ${i}`);
    }

    // 2. Multi-item batch against sequential singles
    const multiBatchRes = await rawWorker.send({ op: 'encode_batch', texts: testTexts });
    assert.equal(multiBatchRes.ok, true);
    assert.equal(multiBatchRes.items?.length, testTexts.length);

    for (let i = 0; i < testTexts.length; i++) {
        const singleRes = await rawWorker.send({ op: 'encode', role: 'document', text: testTexts[i] });
        const batchItem: { retainedTokenCount: number; vector: number[] } = multiBatchRes.items![i];
        assert.equal(singleRes.retainedTokenCount, batchItem.retainedTokenCount);
        assert.equal(singleRes.vector!.length, POTION_DIMENSION);
        assert.equal(batchItem.vector.length, POTION_DIMENSION);
        for (let j = 0; j < POTION_DIMENSION; j++) {
            assert.ok(
                Math.abs(singleRes.vector![j] - batchItem.vector[j]) <= 1e-6,
                `Multi-batch item ${i} dim ${j} difference exceeds 1e-6`,
            );
        }
    }

    // 3. Exact native error code parity on invalid input
    const singleEmpty = await rawWorker.send({ op: 'encode', role: 'document', text: '' });
    assert.equal(singleEmpty.ok, false);
    assert.equal(singleEmpty.errorCode, 'EMPTY_INPUT');

    const batchEmpty = await rawWorker.send({ op: 'encode_batch', texts: ['valid text', ''] });
    assert.equal(batchEmpty.ok, false);
    assert.equal(batchEmpty.errorCode, 'EMPTY_INPUT');

    // 4. Public TS adapter error classification on real helper
    const embedding = await PotionEmbedding.create({
        helperPath: realHelperPath as string,
        modelPath: realModelPath as string,
        startupTimeoutMs: REAL_HELPER_TEST_TIMEOUT_MS,
        requestTimeoutMs: REAL_HELPER_TEST_TIMEOUT_MS,
    });
    t.after(() => embedding.close());
    await assert.rejects(
        embedding.embedDocuments(['valid text', '']),
        (error: unknown) => error instanceof EmbeddingProviderError
            && error.code === 'EMBEDDING_PROVIDER_INVALID_REQUEST'
            && error.message.includes('EMPTY_INPUT'),
    );
});

test('pinned L1 helper satisfies frozen reference fixtures contract for potion_semantics_v1', {
    skip: !realHelperPath || !realModelPath,
}, async (t) => {
    const fixturesPath = path.resolve(
        testModuleDirectory,
        '../../../../experiments/potion-l0-l1/fixtures/reference-fixtures.json',
    );
    assert.ok(fs.existsSync(fixturesPath), 'Reference fixtures file must exist.');
    const fixturesContent = JSON.parse(fs.readFileSync(fixturesPath, 'utf8'));

    // Assert fixture metadata matches frozen authority
    assert.equal(fixturesContent.schemaVersion, 1);
    assert.equal(fixturesContent.retainedTokenLimit, POTION_RETAINED_TOKEN_LIMIT);
    assert.equal(fixturesContent.normalization, true);
    assert.equal(fixturesContent.modelRevision, 'e9d2a44ca6a05ac6685f3b23709ea57eb7352d5b');

    const embedding = await PotionEmbedding.create({
        helperPath: realHelperPath as string,
        modelPath: realModelPath as string,
        startupTimeoutMs: REAL_HELPER_TEST_TIMEOUT_MS,
        requestTimeoutMs: REAL_HELPER_TEST_TIMEOUT_MS,
    });
    t.after(() => embedding.close());

    for (const testCase of fixturesContent.cases) {
        let actualVector: number[];
        if (testCase.role === 'query') {
            const res = await embedding.embedQuery(testCase.text);
            actualVector = res.vector;
        } else {
            const [res] = await embedding.embedDocuments([testCase.text]);
            actualVector = res.vector;
        }

        assert.equal(actualVector.length, POTION_DIMENSION);
        assert.equal(testCase.vector.length, POTION_DIMENSION);

        let maxDiff = 0;
        let dotProduct = 0;
        let normActualSq = 0;
        let normExpectedSq = 0;

        for (let j = 0; j < POTION_DIMENSION; j++) {
            const diff = Math.abs(actualVector[j] - testCase.vector[j]);
            if (diff > maxDiff) maxDiff = diff;
            dotProduct += actualVector[j] * testCase.vector[j];
            normActualSq += actualVector[j] * actualVector[j];
            normExpectedSq += testCase.vector[j] * testCase.vector[j];
        }
        const cosineSim = dotProduct / (Math.sqrt(normActualSq) * Math.sqrt(normExpectedSq));

        assert.ok(
            maxDiff <= fixturesContent.tolerance.maxAbsoluteDifference,
            `Case ${testCase.id}: max absolute difference ${maxDiff} exceeds tolerance ${fixturesContent.tolerance.maxAbsoluteDifference}`,
        );
        assert.ok(
            cosineSim >= fixturesContent.tolerance.minimumCosineSimilarity,
            `Case ${testCase.id}: cosine similarity ${cosineSim} below minimum ${fixturesContent.tolerance.minimumCosineSimilarity}`,
        );
    }
});

test('Potion binary PTF1 framing handles fragmented chunks, unaligned offsets, and mixed JSON/binary frames', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-potion-bin-'));
    const helperPath = path.join(root, 'binary-worker.cjs');
    const modelPath = path.join(root, 'model');
    fs.mkdirSync(modelPath);
    fs.writeFileSync(helperPath, `${NODE_SHEBANG}
const readline = require('node:readline');
process.stdout.write(JSON.stringify({
  ready: true,
  modelLoadedOnce: true,
  retainedTokenLimit: 4096,
  networkBlocked: true,
  binaryF32Frames: true,
}) + '\\n');

function makeUnitVec(seed) {
  const f32 = new Float32Array(256);
  let sumSq = 0;
  for (let i = 0; i < 256; i++) {
    const v = Math.sin(seed * 13.37 + i * 0.71) * (i % 2 === 0 ? 1 : -1);
    f32[i] = v;
    sumSq += v * v;
  }
  const inv = 1 / Math.sqrt(sumSq);
  for (let i = 0; i < 256; i++) f32[i] = f32[i] * inv;
  return f32;
}

function encodeBinary(kind, id, items) {
  const idBuf = Buffer.from(id, 'utf8');
  const count = items.length;
  const dim = 256;
  const total = 16 + count * 4 + count * dim * 4 + idBuf.length;
  const buf = Buffer.allocUnsafe(total);
  buf.write('PTF1', 0, 'ascii');
  buf[4] = kind;
  buf[5] = 0;
  buf.writeUInt16LE(idBuf.length, 6);
  buf.writeUInt32LE(count, 8);
  buf.writeUInt32LE(dim, 12);
  let off = 16;
  for (const item of items) {
    buf.writeUInt32LE(item.tokens, off);
    off += 4;
  }
  for (const item of items) {
    Buffer.from(item.vec.buffer, item.vec.byteOffset, item.vec.byteLength).copy(buf, off);
    off += dim * 4;
  }
  idBuf.copy(buf, off);
  return buf;
}

let pendingQueue = [];
const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on('line', (line) => {
  const req = JSON.parse(line);
  if (req.op === 'shutdown') {
    process.stdout.write(JSON.stringify({ id: req.id, ok: true }) + '\\n', () => process.exit(0));
    return;
  }
  if (req.format !== 'f32_le') {
    process.stdout.write(JSON.stringify({ id: req.id, ok: false, errorCode: 'EXPECTED_F32_LE' }) + '\\n');
    return;
  }
  if (req.op === 'encode') {
    if (req.text === '__dribble__') {
      const frame = encodeBinary(1, req.id, [{ tokens: 7, vec: makeUnitVec(11) }]);
      // Split across odd byte boundaries: 1B, 2B, 5B, 11B, 17B, ...
      const pieces = [1, 2, 5, 11, 17, 63];
      let pos = 0, step = 0;
      const sendNext = () => {
        if (pos >= frame.length) return;
        const len = pieces[step++ % pieces.length];
        process.stdout.write(frame.subarray(pos, Math.min(frame.length, pos + len)), () => setTimeout(sendNext, 1));
        pos += len;
      };
      sendNext();
      return;
    }
    if (req.text === '__combine_err__') {
      // Combine a JSON error + a queued binary frame in one write to force unaligned offset!
      const errBuf = Buffer.from(JSON.stringify({ id: req.id, ok: false, errorCode: 'EMPTY_INPUT' }) + '\\n', 'utf8');
      const queued = pendingQueue.splice(0);
      process.stdout.write(Buffer.concat([errBuf, ...queued]));
      return;
    }
    if (req.text === '__queue_bin__') {
      pendingQueue.push(encodeBinary(1, req.id, [{ tokens: 5, vec: makeUnitVec(29) }]));
      return;
    }
    process.stdout.write(encodeBinary(1, req.id, [{ tokens: 3, vec: makeUnitVec(req.text.length) }]));
    return;
  }
  if (req.op === 'encode_batch') {
    const items = req.texts.map((text, idx) => ({ tokens: idx + 1, vec: makeUnitVec(text.length + idx) }));
    process.stdout.write(encodeBinary(2, req.id, items));
  }
});
`, { mode: 0o755 });

    const embedding = new TestPotionEmbedding({
        helperPath,
        modelPath,
        requestTimeoutMs: 5_000,
        startupTimeoutMs: 5_000,
        maxBatchItems: 16,
    });
    t.after(async () => {
        await embedding.close();
        fs.rmSync(root, { recursive: true, force: true });
    });
    await (embedding as unknown as { start(): Promise<void> }).start();

    const dribbled = await embedding.embedQuery('__dribble__');
    assert.equal(dribbled.dimension, POTION_DIMENSION);
    assert.equal(dribbled.vector.length, POTION_DIMENSION);
    assert.ok(dribbled.vector.every((v) => Number.isFinite(v) && Math.fround(v) === v));

    // Coalesce JSON error + binary reply in one stdout write (forces non-4-byte-aligned offset).
    const queuedPromise = embedding.embedQuery('__queue_bin__');
    const errPromise = embedding.embedQuery('__combine_err__');
    await assert.rejects(
        errPromise,
        (error: unknown) => error instanceof EmbeddingProviderError
            && error.code === 'EMBEDDING_PROVIDER_INVALID_REQUEST'
            && error.message.includes('EMPTY_INPUT'),
    );
    const unaligned = await queuedPromise;
    assert.equal(unaligned.vector.length, POTION_DIMENSION);
    assert.ok(unaligned.vector.every((v) => Number.isFinite(v) && Math.fround(v) === v));

    const batch = await embedding.embedDocuments(['alpha', 'beta', 'gamma', 'delta']);
    assert.equal(batch.length, 4);
    for (const item of batch) {
        assert.equal(item.vector.length, POTION_DIMENSION);
        assert.ok(item.vector.every((v) => Number.isFinite(v) && Math.fround(v) === v));
    }
});

test('Potion binary PTF1 framing fails closed on malformed headers, oversized frames, and invalid floats', async (t) => {
    const cases: Array<{ name: string; buildFrame: (id: string) => Buffer }> = [
        {
            name: 'bad magic',
            buildFrame: () => Buffer.from('PTF20000000000000000', 'ascii'),
        },
        {
            name: 'non-zero reserved byte',
            buildFrame: (id) => {
                const buf = Buffer.alloc(16 + 4 + 256 * 4 + id.length);
                buf.write('PTF1', 0, 'ascii');
                buf[4] = 1;
                buf[5] = 1;
                buf.writeUInt16LE(id.length, 6);
                buf.writeUInt32LE(1, 8);
                buf.writeUInt32LE(256, 12);
                buf.write(id, 16 + 4 + 256 * 4, 'utf8');
                return buf;
            },
        },
        {
            name: 'single kind with count=2',
            buildFrame: (id) => {
                const buf = Buffer.alloc(16 + 8 + 2 * 256 * 4 + id.length);
                buf.write('PTF1', 0, 'ascii');
                buf[4] = 1;
                buf[5] = 0;
                buf.writeUInt16LE(id.length, 6);
                buf.writeUInt32LE(2, 8);
                buf.writeUInt32LE(256, 12);
                buf.write(id, 16 + 8 + 2 * 256 * 4, 'utf8');
                return buf;
            },
        },
        {
            name: 'oversized frame count',
            buildFrame: (id) => {
                const buf = Buffer.alloc(16);
                buf.write('PTF1', 0, 'ascii');
                buf[4] = 2;
                buf[5] = 0;
                buf.writeUInt16LE(id.length, 6);
                buf.writeUInt32LE(64, 8);
                buf.writeUInt32LE(4096, 12);
                return buf;
            },
        },
        {
            name: 'NaN float inside binary vector',
            buildFrame: (id) => {
                const buf = Buffer.alloc(16 + 4 + 256 * 4 + id.length);
                buf.write('PTF1', 0, 'ascii');
                buf[4] = 1;
                buf[5] = 0;
                buf.writeUInt16LE(id.length, 6);
                buf.writeUInt32LE(1, 8);
                buf.writeUInt32LE(256, 12);
                buf.writeUInt32LE(5, 16);
                buf.writeFloatLE(Number.NaN, 20);
                buf.write(id, 20 + 256 * 4, 'utf8');
                return buf;
            },
        },
        {
            name: 'wrong dimension inside binary frame',
            buildFrame: (id) => {
                const buf = Buffer.alloc(16 + 4 + 128 * 4 + id.length);
                buf.write('PTF1', 0, 'ascii');
                buf[4] = 1;
                buf[5] = 0;
                buf.writeUInt16LE(id.length, 6);
                buf.writeUInt32LE(1, 8);
                buf.writeUInt32LE(128, 12);
                buf.writeUInt32LE(5, 16);
                buf.writeFloatLE(1.0, 20);
                buf.write(id, 20 + 128 * 4, 'utf8');
                return buf;
            },
        },
    ];

    for (const testCase of cases) {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-potion-badbin-'));
        const helperPath = path.join(root, 'bad-binary-worker.cjs');
        const modelPath = path.join(root, 'model');
        fs.mkdirSync(modelPath);
        const frameFactory = testCase.buildFrame.toString();
        fs.writeFileSync(helperPath, `${NODE_SHEBANG}
const readline = require('node:readline');
const buildFrame = ${frameFactory};
process.stdout.write(JSON.stringify({
  ready: true, modelLoadedOnce: true, retainedTokenLimit: 4096, networkBlocked: true, binaryF32Frames: true,
}) + '\\n');
const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on('line', (line) => {
  const req = JSON.parse(line);
  if (req.op === 'shutdown') {
    process.stdout.write(JSON.stringify({ id: req.id, ok: true }) + '\\n', () => process.exit(0));
    return;
  }
  process.stdout.write(buildFrame(req.id));
});
`, { mode: 0o755 });
        const embedding = new TestPotionEmbedding({
            helperPath,
            modelPath,
            requestTimeoutMs: 2_000,
            startupTimeoutMs: 2_000,
            maxBatchItems: 4,
        });
        t.after(async () => {
            await embedding.close();
            fs.rmSync(root, { recursive: true, force: true });
        });
        await (embedding as unknown as { start(): Promise<void> }).start();
        await assert.rejects(
            embedding.embedQuery('trigger'),
            (error: unknown) => error instanceof EmbeddingProviderError
                && error.code === 'EMBEDDING_PROVIDER_ERROR',
            `Expected EMBEDDING_PROVIDER_ERROR for malformed binary case: ${testCase.name}`,
        );
    }
});

test('pinned L1 helper binary PTF1 frames match JSON frames bit-for-bit in float32', {
    skip: !realHelperPath || !realModelPath,
}, async (t) => {
    const rawWorker = await createRawWorkerClient(realHelperPath as string, realModelPath as string);
    const embedding = await PotionEmbedding.create({
        helperPath: realHelperPath as string,
        modelPath: realModelPath as string,
        startupTimeoutMs: REAL_HELPER_TEST_TIMEOUT_MS,
        requestTimeoutMs: REAL_HELPER_TEST_TIMEOUT_MS,
    });
    t.after(async () => {
        await rawWorker.close();
        await embedding.close();
    });

    const binaryActive = (embedding as unknown as { binaryF32Frames: boolean }).binaryF32Frames;
    assert.equal(binaryActive, true, 'real helper should negotiate binaryF32Frames: true');

    const toF32Bits = (vec: readonly number[]): Uint32Array => new Uint32Array(Float32Array.from(vec).buffer);

    const texts = [
        'export function buildIdentifierPostingsBuffer(files: readonly string[]): Buffer { return Buffer.alloc(0); }',
        'where is runtime configuration resolved for offline potion embeddings?',
        'const café = "naïve résumé 東京";',
        'SELECT source_key, target_key FROM relationships WHERE confidence = 1;',
        'class NativeCandidate { private readonly spool: number; }',
    ];

    // 1. Single query parity (binary PTF1 vs raw JSON)
    for (const text of texts) {
        const jsonRes = await rawWorker.send({ op: 'encode', role: 'query', text });
        assert.equal(jsonRes.ok, true);
        const binRes = await embedding.embedQuery(text);
        assert.deepEqual(
            Array.from(toF32Bits(binRes.vector)),
            Array.from(toF32Bits(jsonRes.vector!)),
            `Single query float32 bits diverged for: ${text.slice(0, 40)}`,
        );
    }

    // 2. Multi-item batch parity (binary PTF1 vs raw JSON)
    const jsonBatch = await rawWorker.send({ op: 'encode_batch', texts });
    assert.equal(jsonBatch.ok, true);
    const binBatch = await embedding.embedDocuments(texts);
    assert.equal(binBatch.length, texts.length);
    for (let i = 0; i < texts.length; i += 1) {
        assert.deepEqual(
            Array.from(toF32Bits(binBatch[i]!.vector)),
            Array.from(toF32Bits(jsonBatch.items![i]!.vector)),
            `Batch item ${i} float32 bits diverged`,
        );
    }
});
