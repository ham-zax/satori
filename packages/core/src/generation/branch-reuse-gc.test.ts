import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import test from 'node:test';

import { branchFixture } from './branch-reuse.test.helpers';
import { writeTree } from './index-equivalence-harness';

test('garbage collection keeps two clean indexes, prefers branch tips and spares readers', async (t) => {
    const f = branchFixture(t);
    const main = await f.index();
    f.git('checkout', '-q', '-b', 'work');
    const ids: string[] = [];
    for (let value = 1; value <= 4; value += 1) {
        writeTree(f.root, { 'py/util.py': `def helper():\n    return ${value * 10}\n` });
        f.commit();
        ids.push((await f.sync(`commit ${value}`)).id);
    }
    const alive = (id: string) => fs.existsSync(f.generation(id));
    assert.ok(alive(main), 'main is a branch tip, so later commits on another branch do not evict it');
    assert.deepEqual(ids.map(alive), [false, false, true, true]);
    assert.equal(fs.readdirSync(path.join(f.stateRoot, 'vector', 'native')).length, 3, 'evicted search indexes are deleted too');

    await f.open(async (context) => {
        const lease = context.acquireCurrentPublicationRead(f.root)!;
        assert.equal(lease.id, ids[3]);
        writeTree(f.root, { 'py/util.py': 'def helper():\n    return 50\n' });
        f.commit();
        await context.reindexByChange(f.root);
        writeTree(f.root, { 'py/util.py': 'def helper():\n    return 60\n' });
        f.commit();
        await context.reindexByChange(f.root);
        assert.ok(alive(ids[3]), 'a leased index outlives its place in the limit');
        lease.release();
        await context.collectPublicationGarbage(f.root);
        assert.equal(alive(ids[3]), false);
        assert.ok(alive(main));
    });
});
