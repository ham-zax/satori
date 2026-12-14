import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { NativeVectorDatabase } from './native-vectordb';
import { openArtifact, terms as tokenizeNativeLexicalTerms } from './native-artifact';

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

test('resolveCandidatePathsForTerms narrows files across chunk boundaries directly from SATLQ001 postings', async t => {
    const databasePath = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-native-postings-'));
    const database = new NativeVectorDatabase({ databasePath });
    t.after(async () => {
        await database.close();
        fs.rmSync(databasePath, { recursive: true });
    });

    const doc = (id: string, relativePath: string, text: string) => ({
        document: {
            id,
            vector: [1, 0],
            content: text,
            relativePath,
            startLine: 1,
            endLine: 5,
            fileExtension: '.ts',
            metadata: {},
        },
        projections: {
            embeddingText: text,
            lexicalText: text,
            embeddingVersion: 'v1',
            lexicalVersion: 'v1',
        },
    });

    await database.createHybridCollection('postings', 2, undefined, { deferIndexBuild: true });
    await database.writeDocuments('postings', [
        doc('a1', 'src/alpha.ts', 'export function alphaNeedle() { return 1; }'),
        doc('a2', 'src/alpha.ts', 'const secondChunkToken = "checksum";'),
        doc('b1', 'src/beta.ts', 'export function betaOnly() { return alphaNeedle(); }'),
        doc('c1', 'src/gamma.ts', 'export const unrelated = 42;'),
    ]);
    await database.finalizeCollectionForSearch('postings');

    const tok = (value: string) => tokenizeNativeLexicalTerms(value).split(' ').filter(Boolean);

    // Single term matches both alpha.ts and beta.ts, never gamma.ts
    const single = await database.resolveCandidatePathsForTerms('postings', [tok('alphaNeedle')]);
    assert.ok(single);
    assert.deepEqual([...single.indexedPaths].sort(), ['src/alpha.ts', 'src/beta.ts', 'src/gamma.ts']);
    assert.deepEqual([...single.candidatePaths].sort(), ['src/alpha.ts', 'src/beta.ts']);

    // Cross-chunk AND inside the same file matches alpha.ts only
    const crossChunk = await database.resolveCandidatePathsForTerms('postings', [[...tok('alphaNeedle'), ...tok('checksum')]]);
    assert.ok(crossChunk);
    assert.deepEqual([...crossChunk.candidatePaths], ['src/alpha.ts']);

    // Multi-group OR unions matches
    const multiGroup = await database.resolveCandidatePathsForTerms('postings', [tok('checksum'), tok('unrelated')]);
    assert.ok(multiGroup);
    assert.deepEqual([...multiGroup.candidatePaths].sort(), ['src/alpha.ts', 'src/gamma.ts']);

    // Missing term yields empty candidatePaths while preserving indexedPaths
    const missing = await database.resolveCandidatePathsForTerms('postings', [tok('neverAppearsAnywhere')]);
    assert.ok(missing);
    assert.equal(missing.candidatePaths.size, 0);
    assert.equal(missing.indexedPaths.size, 3);

    // A posting miss cannot rule out a token cut across chunks or omitted from a projection.
    const sha = (text: string) => createHash('sha256').update(text).digest('hex');
    const verified = await database.resolveCandidatePathsForTerms('postings', [tok('neverAppearsAnywhere')], undefined, new Map([
        ['src/alpha.ts', sha('export function alphaNeedle() { return 1; }\nneverAppearsAnywhere')],
        ['src/gamma.ts', sha('export const unrelated = 42;')],
    ]));
    assert.deepEqual([...verified!.indexedPaths], ['src/gamma.ts']);

    // Reopening from a fresh NativeVectorDatabase reuses verified immutable inode fast path
    const reopened = new NativeVectorDatabase({ databasePath });
    t.after(() => reopened.close());
    const afterReopen = await reopened.resolveCandidatePathsForTerms('postings', [tok('betaOnly')]);
    assert.ok(afterReopen);
    assert.deepEqual([...afterReopen.candidatePaths], ['src/beta.ts']);
});

test('a same-size edit with an unchanged trailing digest invalidates verified artifact reuse', async t => {
    const databasePath = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-native-digest-'));
    const database = new NativeVectorDatabase({ databasePath });
    t.after(async () => {
        await database.close();
        fs.rmSync(databasePath, { recursive: true, force: true });
    });
    await database.createCollection('verified', 2);
    const file = path.join(databasePath, 'verified.sqi/index');
    openArtifact(file, 'verified').close();
    const bytes = fs.readFileSync(file);
    bytes[127] = bytes[127]! ^ 1;
    fs.writeFileSync(file, bytes);
    fs.utimesSync(file, new Date(0), new Date(0));
    assert.throws(() => openArtifact(file, 'verified'), /checksum/);
});
