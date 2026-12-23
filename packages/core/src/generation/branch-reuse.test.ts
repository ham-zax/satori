import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import test from 'node:test';

import { NO_WORK, TSCONFIG, branchFixture, feature } from './branch-reuse.test.helpers';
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
