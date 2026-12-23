import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import test from 'node:test';

import { TSCONFIG, branchFixture, feature } from './branch-reuse.test.helpers';
import { writeTree } from './index-equivalence-harness';

test('uncommitted edits, project settings and ignore rules changed by a switch match a fresh index', async (t) => {
    const f = branchFixture(t);
    const main = await f.index();
    f.branch('feature', () => {
        feature(f.root);
        writeTree(f.root, { 'tsconfig.json': TSCONFIG.replace('"src"', '"src/a.ts","src/b.ts"') });
    });
    await f.sync('feature with another tsconfig');

    f.git('checkout', '-q', 'main');
    writeTree(f.root, { 'src/a.ts': 'export function alpha(): number {\n    return 7;\n}\n', 'src/untracked.ts': 'export const loose = 1;\n' });
    const dirty = await f.sync('main with uncommitted edits');
    assert.notEqual(dirty.id, main);
    assert.equal(dirty.work.parsedFiles, 2, 'the delta starts from main');

    f.git('checkout', '-q', '--', '.');
    fs.rmSync(path.join(f.root, 'src/untracked.ts'));
    const clean = await f.sync('main after discarding the edits');
    assert.equal(clean.id, main);
    assert.equal(fs.existsSync(f.generation(dirty.id)), false, 'a dirty index is never retained');

    // Ignore rules select the files, so an index made under other rules is not reused.
    f.branch('ignoring', () => writeTree(f.root, { '.satoriignore': 'py/\n' }));
    await assert.rejects(f.open((context) => context.reindexByChange(f.root)), /reindex is required|index_policy_changed/);
    const ignoring = await f.index();
    f.git('checkout', '-q', 'main');
    await assert.rejects(f.open((context) => context.reindexByChange(f.root)), /reindex is required|index_policy_changed/);
    assert.equal(await f.currentId(), ignoring);
});
