import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import test from 'node:test';

import { NativeVectorDatabase } from '../vectordb/native-vectordb';
import { RootMutationCancelledError } from './root-mutation-runtime';
import { siblingFixture } from './sibling-seed.test.helpers';

const SMALL_FILES: Readonly<Record<string, string>> = {
    'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, module: 'ESNext', types: [] }, include: ['src'] }),
    'src/a.ts': 'export function alpha(): number {\n    return 1;\n}\n',
    'src/b.ts': 'import { alpha } from "./a";\n\nexport function beta(): number {\n    return alpha() + 1;\n}\n',
    'py/util.py': 'def helper():\n    return 1\n',
};

test('cancellation during sibling copy leaves nothing published and no staged files, and the next index works', async (t) => {
    const f = siblingFixture(t, SMALL_FILES);
    const mainIndexed = await f.indexMeasured(f.main, 'main', { compareFresh: false });
    const wt = f.addWorktree('wt-cancel', 'cancel-branch');

    const vectorRoot = path.join(f.stateRoot, 'vector', 'native');
    const collectionsBefore = fs.readdirSync(vectorRoot).sort();

    // Cancel deterministically right after forkCollection stages the candidate collection.
    const originalFork = NativeVectorDatabase.prototype.forkCollection;
    let cancelTriggered = false;
    try {
        await assert.rejects(
            f.open(async (context, _embedding, _database, runtime) => {
                NativeVectorDatabase.prototype.forkCollection = async function (source, target, options) {
                    const receipt = await originalFork.call(this, source, target, options);
                    if (!cancelTriggered && source === mainIndexed.collection) {
                        cancelTriggered = true;
                        const active = runtime.getActiveMutation(wt);
                        assert.ok(active, 'expected active mutation for worktree');
                        assert.equal(runtime.requestCancellation(active.id, 'cancelled during sibling copy'), true);
                    }
                    return receipt;
                };
                await context.indexCodebase(wt);
            }),
            (error: unknown) => error instanceof RootMutationCancelledError || /cancel/i.test(String(error)),
        );
    } finally {
        NativeVectorDatabase.prototype.forkCollection = originalFork;
    }
    assert.equal(cancelTriggered, true, 'cancellation must have triggered during sibling fork');

    // Nothing published, no staged collections, no candidate receipts, no leftover TS state for wt.
    await f.open(async (context) => {
        assert.equal(context.getCurrentPublication(wt), null, 'cancelled seed must publish nothing');
        assert.deepEqual(context.listIndexCandidateReceipts(), [], 'cancelled seed must leave no candidate receipts');
    });
    assert.deepEqual(fs.readdirSync(vectorRoot).sort(), collectionsBefore, 'cancelled seed must leave no staged vector collections');

    const wtRootKey = crypto.createHash('sha256').update(wt).digest('hex');
    const wtGenerationsDir = path.join(f.stateRoot, 'publications', wtRootKey, 'generations');
    if (fs.existsSync(wtGenerationsDir)) {
        assert.deepEqual(fs.readdirSync(wtGenerationsDir), [], 'cancelled seed must leave no staged generations');
    }
    const tsStateDir = path.join(f.stateRoot, 'typescript-resolution');
    if (fs.existsSync(tsStateDir)) {
        const leftoverTs = fs.readdirSync(tsStateDir).filter((name) => name.startsWith(`${wtRootKey}.`));
        assert.deepEqual(leftoverTs, [], 'cancelled seed must leave no restored TS state for wt');
    }

    // The next index succeeds cleanly via sibling seeding and matches a fresh build.
    const recovered = await f.indexMeasured(wt, 'wt-cancel retry');
    assert.equal(recovered.work.parsedFiles, 0);
    assert.equal(recovered.work.embeddedTexts, 0);
});
