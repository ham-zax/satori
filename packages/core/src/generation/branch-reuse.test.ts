import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import test from 'node:test';

import { NO_WORK, branchFixture, feature } from './branch-reuse.test.helpers';
import { writeTree } from './index-equivalence-harness';

test('switching back to an indexed branch repeats no work and the next edit stays small', async (t) => {
    const f = branchFixture(t);
    const main = await f.index();
    f.branch('feature', () => feature(f.root));
    const onFeature = await f.sync('feature');
    assert.notEqual(onFeature.id, main);

    f.git('checkout', '-q', 'main');
    const back = await f.sync('main again');
    assert.equal(back.id, main);
    assert.deepEqual(back.work, NO_WORK);

    f.git('checkout', '-q', 'feature');
    const again = await f.sync('feature again');
    assert.equal(again.id, onFeature.id);
    assert.deepEqual(again.work, NO_WORK);

    // main's incremental analysis state comes back with it.
    f.git('checkout', '-q', 'main');
    await f.sync('main a third time');
    const stateDirectory = path.join(f.stateRoot, 'typescript-resolution');
    const retained = path.join(f.generation(main), 'typescript-resolution');
    const files = fs.readdirSync(retained);
    assert.ok(files.length > 0);
    for (const name of files) {
        assert.equal(fs.statSync(path.join(stateDirectory, name)).ino, fs.statSync(path.join(retained, name)).ino, name);
    }
    fs.appendFileSync(path.join(f.root, 'src/a.ts'), '\nexport const edited = 42;\n');
    const edited = await f.sync('edit after switching back');
    assert.equal(edited.work.parsedFiles, 1);
});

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
