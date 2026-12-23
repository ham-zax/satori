import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import test from 'node:test';

import { LazyTypeScriptSemanticProjectAnalyzer } from '../relationships/lazy-typescript-semantic-analyzer';
import { NO_WORK, branchFixture, feature } from './branch-reuse.test.helpers';
import { PublicationStore } from './publication-store';

test('a failed or cancelled reuse leaves both indexes usable', async (t) => {
    const f = branchFixture(t);
    const main = await f.index();
    f.branch('feature', () => feature(f.root));
    const onFeature = await f.sync('feature');
    f.git('checkout', '-q', 'main');

    const store = PublicationStore.prototype;
    const { activate, reactivate } = store;
    try {
        // Cancelled after the retained index was chosen and its state swapped in.
        await assert.rejects(f.open((context, _embedding, _database, runtime) => {
            store.reactivate = (_root, _id, _git, lease) => {
                assert.equal(runtime.requestCancellation(lease.operationId, 'by the test'), true);
                throw new Error('stopped');
            };
            return context.reindexByChange(f.root);
        }), /cancelled/);
        assert.equal(await f.currentId(), onFeature.id);
        assert.ok(fs.existsSync(f.generation(main)));

        // A crash after the label was written but before the pointer moved.
        store.reactivate = reactivate;
        store.activate = () => { throw new Error('process died'); };
        await assert.rejects(f.open((context) => context.reindexByChange(f.root)), /process died/);
        assert.equal(await f.currentId(), onFeature.id);
    } finally {
        Object.assign(store, { activate, reactivate });
    }
    const recovered = await f.sync('main after the failures');
    assert.equal(recovered.id, main);
    assert.deepEqual(recovered.work, NO_WORK);
});

test('files changed while a retained index is verified are never served stale', async (t) => {
    const f = branchFixture(t);
    const main = await f.index();
    f.branch('feature', () => feature(f.root));
    await f.sync('feature');
    f.git('checkout', '-q', 'main');
    const prototype = LazyTypeScriptSemanticProjectAnalyzer.prototype;
    const { restoreState } = prototype;
    prototype.restoreState = function (...args) {
        prototype.restoreState = restoreState;
        restoreState.apply(this, args);
        fs.appendFileSync(path.join(f.root, 'src/a.ts'), '\nexport const late = 1;\n');
    };
    try {
        await assert.rejects(f.open((context) => context.reindexByChange(f.root)), /[Ss]ource observation changed/);
    } finally {
        prototype.restoreState = restoreState;
    }
    assert.notEqual(await f.currentId(), main);
    await f.sync('main with the late edit');
});
