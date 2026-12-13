import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { NativeVectorDatabase } from './native-vectordb';

test('fixed dimensions survive reopening, and stale cached readers reject corrupt or swapped indexes', async t => {
    const databasePath = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-native-schema-'));
    const database = new NativeVectorDatabase({ databasePath });
    t.after(async () => {
        await database.close();
        fs.rmSync(databasePath, { recursive: true });
    });
    await assert.rejects(database.createCollection('bad', 0), /dimension/);
    await database.createCollection('one', 2);
    await database.createCollection('two', 3);
    const request = { vector: [1, 0], limit: 1 };
    await assert.rejects(database.retrieveDense('two', request), /dimension/);
    assert.deepEqual(await database.retrieveDense('one', request), []);
    const file = path.join(databasePath, 'one.sqi/index');
    fs.copyFileSync(path.join(databasePath, 'two.sqi/index'), file);
    await assert.rejects(database.retrieveDense('one', request), /identity/);
    fs.truncateSync(file, 100);
    await assert.rejects(database.retrieveDense('one', request), /checksum/);
});

test('an in-flight abort cannot cancel the next reader of the same publication', async t => {
    const databasePath = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-native-abort-'));
    const database = new NativeVectorDatabase({ databasePath });
    t.after(async () => {
        await database.close();
        fs.rmSync(databasePath, { recursive: true });
    });
    await database.createCollection('shared', 2);
    const request = { vector: [1, 0], limit: 1 };
    const controller = new AbortController();
    const pending = database.retrieveDense('shared', { ...request, signal: controller.signal });
    controller.abort();
    const next = database.retrieveDense('shared', request);
    await Promise.all([
        assert.rejects(pending, { name: 'AbortError' }),
        next.then(rows => assert.deepEqual(rows, [])),
    ]);
});
