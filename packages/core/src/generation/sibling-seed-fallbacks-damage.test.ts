import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import test from 'node:test';

import { NativeVectorDatabase } from '../vectordb/native-vectordb';
import { siblingFixture } from './sibling-seed.test.helpers';

const SMALL_FILES: Readonly<Record<string, string>> = {
    'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, module: 'ESNext', types: [] }, include: ['src'] }),
    'src/a.ts': 'export function alpha(): number {\n    return 1;\n}\n',
    'src/b.ts': 'import { alpha } from "./a";\n\nexport function beta(): number {\n    return alpha() + 1;\n}\n',
    'py/util.py': 'def helper():\n    return 1\n',
};

test('falls back cleanly when sibling collection or manifest is damaged', async (t) => {
    // 1. Damaged sibling collection (flipped byte).
    const f1 = siblingFixture(t, SMALL_FILES);
    const main1 = await f1.indexMeasured(f1.main, 'main1', { compareFresh: false });
    const wt1 = f1.addWorktree('wt-bad-col', 'bad-col');
    const colFile = f1.collectionFile(main1.collection);
    const bytes = fs.readFileSync(colFile);
    bytes[200] ^= 0xff;
    fs.writeFileSync(colFile, bytes);

    const fallback1 = await f1.indexMeasured(wt1, 'wt-bad-col');
    assert.equal(fallback1.work.parsedFiles, main1.work.parsedFiles);

    // 2. Damaged sibling manifest (corrupted relationships/manifest.json).
    const f2 = siblingFixture(t, SMALL_FILES);
    const main2 = await f2.indexMeasured(f2.main, 'main2', { compareFresh: false });
    const wt2 = f2.addWorktree('wt-bad-manifest', 'bad-manifest');
    fs.writeFileSync(path.join(f2.generation(f2.main, main2.id), 'navigation/relationships/manifest.json'), '{ damaged');

    const fallback2 = await f2.indexMeasured(wt2, 'wt-bad-manifest');
    assert.equal(fallback2.work.parsedFiles, main2.work.parsedFiles);
});

test('falls back cleanly when sibling publication is deleted during the copy', async (t) => {
    const f = siblingFixture(t, SMALL_FILES);
    const mainIndexed = await f.indexMeasured(f.main, 'main', { compareFresh: false });
    const wt = f.addWorktree('wt-race-delete', 'race-delete');

    // Deterministically delete the sibling generation and collection right as
    // forkCollection begins (simulating another process's GC/clear mid-copy).
    const originalFork = NativeVectorDatabase.prototype.forkCollection;
    let injected = false;
    NativeVectorDatabase.prototype.forkCollection = async function (source, target, options) {
        if (!injected && source === mainIndexed.collection) {
            injected = true;
            fs.rmSync(f.generation(f.main, mainIndexed.id), { recursive: true, force: true });
            fs.rmSync(path.dirname(f.collectionFile(mainIndexed.collection)), { recursive: true, force: true });
        }
        return originalFork.call(this, source, target, options);
    };
    try {
        const result = await f.indexMeasured(wt, 'wt-race-delete');
        assert.equal(injected, true, 'expected deterministic sibling deletion to fire during fork');
        assert.equal(result.work.parsedFiles, mainIndexed.work.parsedFiles, 'must fall back to fresh full index');
    } finally {
        NativeVectorDatabase.prototype.forkCollection = originalFork;
    }
});
