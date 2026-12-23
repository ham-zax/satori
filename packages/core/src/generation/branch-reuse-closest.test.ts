import assert from 'node:assert/strict';
import test from 'node:test';

import { branchFixture, feature } from './branch-reuse.test.helpers';
import { writeTree } from './index-equivalence-harness';

test('a new branch starts from the closest retained index', async (t) => {
    const f = branchFixture(t);
    await f.index();
    f.branch('feature', () => feature(f.root));
    await f.sync('feature');
    f.git('checkout', '-q', 'main');
    f.branch('small', () => writeTree(f.root, { 'py/util.py': 'def helper():\n    return 3\n' }));
    const small = await f.sync('small');
    assert.equal(small.work.parsedFiles, 1, 'only the file that differs from main is parsed');
});
