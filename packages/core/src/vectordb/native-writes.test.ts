import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openArtifact, readRecord, vectorAt, NativeCandidate } from './native-artifact.js';
import { buildSearchProjections } from '../core/search-projections.js';
import { NativeVectorDatabase } from './native-vectordb.js';
import type { IndexedVectorDocument } from './types.js';

function indexedDocument(id: string, content: string, vector: [number, number] = [1, 0]): IndexedVectorDocument {
    const relativePath = `src/${id}.ts`;
    const chunk = { content, metadata: { startLine: 1, endLine: 1, language: 'typescript' } };
    return {
        document: { id, vector, content, relativePath, startLine: 1, endLine: 1, fileExtension: '.ts', metadata: {} },
        projections: buildSearchProjections({ chunk: chunk as never, relativePath }),
    };
}

/** Every physical row, all columns, ordered by id: the published row content. */
async function physicalRows(databasePath: string, collectionName: string): Promise<unknown[]> {
    const artifact = openArtifact(path.join(databasePath, collectionName + '.sqi', 'index'), collectionName);
    try {
        return artifact.rows.map(row => {
            const { document } = JSON.parse(readRecord(row).toString());
            return { ...document, vector: vectorAt(row) };
        });
    } finally { artifact.close(); }
}

async function withDatabase(prefix: string, body: (database: NativeVectorDatabase, databasePath: string) => Promise<void>): Promise<void> {
    const databasePath = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    const database = new NativeVectorDatabase({ databasePath, maxWriteBatchSize: 2 });
    try {
        await body(database, databasePath);
    } finally {
        await database.close();
        fs.rmSync(databasePath, { recursive: true, force: true });
    }
}

function interceptAdds(database: NativeVectorDatabase, onAdd: (add: () => Promise<void>) => Promise<void>): void {
    const candidate: NativeCandidate = database["candidates"].get("candidate")!;
    const append = candidate.append.bind(candidate);
    candidate.append = documents => onAdd(() => append(documents));
}

// Writes in this order: new ids, an unchanged rewrite, a changed rewrite of an
// id written two calls earlier, and a mixed batch. Each rewrite reaches the
// query-and-merge path on a candidate table.
const WRITES: IndexedVectorDocument[][] = [
    [indexedDocument('a', 'const a = 1;'), indexedDocument('b', 'const b = 2;'), indexedDocument('c', 'const c = 3;')],
    [indexedDocument('a', 'const a = 1;')],
    [indexedDocument('b', 'const b = 20;', [0, 1]), indexedDocument('d', 'const d = 4;')],
    [indexedDocument('e', 'const e = 5;'), indexedDocument('a', 'const a = 10;'), indexedDocument('f', 'const f = 6;')],
];

test('Native candidate appends publish the same rows as the query-and-merge path', async () => {
    await withDatabase('satori-native-append-', async (database, databasePath) => {
        await database.createHybridCollection('merged', 2);
        await database.createHybridCollection('candidate', 2, undefined, { deferIndexBuild: true });
        for (const documents of WRITES) {
            await database.writeDocuments('merged', documents);
            await database.writeDocuments('candidate', documents);
        }
        await database.finalizeCollectionForSearch('candidate');

        const candidate = await physicalRows(databasePath, 'candidate');
        assert.deepEqual(candidate, await physicalRows(databasePath, 'merged'));
        assert.deepEqual(candidate.map((row) => (row as { id: string }).id), ['a', 'b', 'c', 'd', 'e', 'f']);
        assert.equal((candidate[0] as { content: string }).content, 'const a = 10;');
        assert.equal((candidate[1] as { content: string }).content, 'const b = 20;');
    });
});

test('Native candidate append that fails after commit ends tracking, so a retry does not duplicate rows', async () => {
    await withDatabase('satori-native-append-fault-', async (database, databasePath) => {
        await database.createHybridCollection('candidate', 2, undefined, { deferIndexBuild: true });
        let failNext = true;
        interceptAdds(database, async (add) => {
            const result = await add();
            if (failNext) {
                failNext = false;
                throw new Error('injected failure after append commit');
            }
            return result;
        });
        const documents = [indexedDocument('a', 'const a = 1;'), indexedDocument('b', 'const b = 2;')];
        await assert.rejects(database.writeDocuments('candidate', documents), /injected failure after append commit/);
        await database.writeDocuments('candidate', documents);

        await database.finalizeCollectionForSearch('candidate');
        assert.deepEqual((await physicalRows(databasePath, 'candidate')).map((row) => (row as { id: string }).id), ['a', 'b']);
    });
});

test('Native candidate writes stop appending after finalization, when other writers may add rows', async () => {
    await withDatabase('satori-native-append-final-', async (database, databasePath) => {
        await database.createHybridCollection('candidate', 2, undefined, { deferIndexBuild: true });
        await database.writeDocuments('candidate', [indexedDocument('a', 'const a = 1;')]);
        await database.finalizeCollectionForSearch('candidate');
        const otherWriter = new NativeVectorDatabase({ databasePath });
        try {
            await otherWriter.writeDocuments('candidate', [indexedDocument('b', 'const b = 2;')]);
        } finally {
            await otherWriter.close();
        }
        await database.writeDocuments('candidate', [indexedDocument('b', 'const b = 20;')]);

        const rows = await physicalRows(databasePath, 'candidate') as Array<{ id: string; content: string }>;
        assert.deepEqual(rows.map((row) => [row.id, row.content]), [['a', 'const a = 1;'], ['b', 'const b = 20;']]);
    });
});

test('Native candidate collection refuses an overlapping write instead of racing an in-flight append', async () => {
    await withDatabase('satori-native-append-overlap-', async (database, databasePath) => {
        await database.createHybridCollection('candidate', 2, undefined, { deferIndexBuild: true });
        let releaseAppend!: () => void;
        const appendHeld = new Promise<void>((resolve) => { releaseAppend = resolve; });
        let appendStarted!: () => void;
        const started = new Promise<void>((resolve) => { appendStarted = resolve; });
        interceptAdds(database, async (add) => {
            appendStarted();
            await appendHeld;
            return add();
        });
        const first = database.writeDocuments('candidate', [indexedDocument('a', 'const a = 1;')]);
        await started;
        await assert.rejects(
            database.writeDocuments('candidate', [indexedDocument('a', 'const a = 1;')]),
            /received overlapping writes/,
        );
        releaseAppend();
        await first;

        await database.finalizeCollectionForSearch('candidate');
        assert.deepEqual((await physicalRows(databasePath, 'candidate')).map((row) => (row as { id: string }).id), ['a']);
    });
});

test('a fork remaps unchanged postings exactly when documents move, change and disappear', async () => {
    await withDatabase('satori-fork-postings-', async (database, root) => {
        const before = [
            indexedDocument('b', 'rare rare shared'),
            indexedDocument('c', 'obsolete'),
            indexedDocument('d', 'removed'),
            indexedDocument('z', 'shared shared'),
        ];
        const added = [indexedDocument('a', 'rare'), indexedDocument('c', 'rare shared')];
        for (const [name, documents] of [
            ['source', before], ['fresh', [...added, before[0], before[3]]],
        ] as const) {
            await database.createHybridCollection(name, 2, undefined, { deferIndexBuild: true });
            await database.writeDocuments(name, [...documents]);
            await database.finalizeCollectionForSearch(name);
        }
        await database.forkCollection('source', 'delta');
        await database.deleteDocuments('delta', ['d']);
        await database.writeDocuments('delta', added);
        await database.finalizeCollectionForSearch('delta');
        assert.deepEqual(await physicalRows(root, 'delta'), await physicalRows(root, 'fresh'));
        const searchableBytes = (name: string) => {
            const file = fs.readFileSync(path.join(root, name + '.sqi', 'index'));
            return file.subarray(128, Number(file.readBigUInt64LE(104)));
        };
        assert.deepEqual(searchableBytes('delta'), searchableBytes('fresh'));
        for (const query of ['rare', 'shared', 'rare shared', 'obsolete', 'removed']) {
            for (const matchMode of ['all_terms', 'any_terms'] as const) {
                const request = { query, limit: 10, matchMode };
                assert.deepEqual(await database.retrieveLexical('delta', request), await database.retrieveLexical('fresh', request));
            }
        }
        assert.equal((await database.retrieveLexical('source', { query: 'removed', limit: 10 })).length, 1);
    });
});

test('staged append retries after validation fails with buffered and flushed rows', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-append-retry-'));
    const candidate = new NativeCandidate(root, 2);
    t.after(() => {
        candidate.close();
        fs.rmSync(root, { recursive: true, force: true });
    });
    await candidate.append([indexedDocument('first', 'committed')]);
    const duplicate = indexedDocument('pending', 'force a flush');
    await assert.rejects(candidate.append([
        duplicate, duplicate, indexedDocument('discarded', 'buffered'), indexedDocument('', 'invalid'),
    ]), /Invalid native document/);
    await candidate.append([indexedDocument('retry', 'new content', [0, 1])]);
    const rows = candidate.ordered();
    assert.deepEqual(rows.map(row => JSON.parse(readRecord(row).toString()).document.content),
        ['committed', 'new content']);
    assert.equal(vectorAt(rows[1]!).readFloatLE(4), 1);
});

test('compact forks preserve complete artifact bytes across retained runs and escaped fields', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-fork-runs-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const ids = ['a', 'b},{"id":"z', 'c', 'd', 'é', '猫'];
    const docs = ids.map(id => indexedDocument(id, id));
    const added = indexedDocument('cc', 'new');
    const seal = async (dir: string, fresh: IndexedVectorDocument[], parent?: string) => {
        const directory = path.join(root, dir);
        fs.mkdirSync(directory);
        const candidate = new NativeCandidate(directory, 2, parent ? openArtifact(parent, 'same') : undefined);
        try {
            if (parent) candidate.entries.delete('c');
            await candidate.append(fresh);
            await candidate.seal('same');
            return path.join(directory, 'index');
        } finally { candidate.close(); }
    };
    const parent = await seal('base', docs);
    const delta = await seal('delta', [added], parent);
    const full = await seal('full', [...docs.filter(doc => doc.document.id !== 'c'), added]);
    assert.deepEqual(fs.readFileSync(delta), fs.readFileSync(full));
    assert.deepEqual(fs.readFileSync(await seal('again', [], delta)), fs.readFileSync(full));
});

test('native staging matches staged reads after replacement and a partial metadata write', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-staged-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const build = async (readEarly: boolean) => {
        const dir = fs.mkdtempSync(path.join(root, 'case-'));
        const candidate = new NativeCandidate(dir, 2);
        try {
            await candidate.append([indexedDocument('😀', 'first'), indexedDocument('\ue000', 'other')]);
            if (readEarly) {
                assert.deepEqual(candidate.ordered().map(row => row.id), ['😀', '\ue000']);
            } else {
                const original = fs.writeSync;
                let failed = false;
                const mock = t.mock.method(fs, 'writeSync', (...args: Parameters<typeof original>) => {
                    const [fd, bytes, offset, length, position] = args as unknown as [number, Buffer, number, number, number];
                    if (typeof position === 'number') {
                        if (failed) throw new Error('metadata write failed');
                        failed = true;
                        return original(fd, bytes, offset, Math.min(7, length), position);
                    }
                    return Reflect.apply(original, fs, args);
                });
                try {
                    await assert.rejects(candidate.append([indexedDocument('lost', 'never publish')]), /metadata write failed/);
                } finally { mock.mock.restore(); }
            }
            await candidate.append([indexedDocument('😀', 'new'), indexedDocument('a"b', 'abc '.repeat(40000))]);
            await candidate.seal('same');
            return fs.readFileSync(path.join(dir, 'index'));
        } finally { candidate.close(); }
    };
    assert.deepEqual(await build(false), await build(true));
});
