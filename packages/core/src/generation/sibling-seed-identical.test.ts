import assert from 'node:assert/strict';
import test from 'node:test';

import { writeTree } from './index-equivalence-harness';
import { siblingFixture } from './sibling-seed.test.helpers';

test('identical worktree and dirty sibling seed with zero parsing/embedding, then both sync independently', async (t) => {
    const f = siblingFixture(t);
    // Make main dirty before indexing to verify content hashes decide even on a dirty sibling.
    writeTree(f.main, { 'src/d.ts': 'export function delta(): number {\n    return 44;\n}\n' });
    await f.indexMeasured(f.main, 'dirty main', { compareFresh: false });

    const wt = f.addWorktree('wt-same', 'same');
    writeTree(wt, { 'src/d.ts': 'export function delta(): number {\n    return 44;\n}\n' });

    const seeded = await f.indexMeasured(wt, 'wt-same identical to dirty sibling');
    assert.equal(seeded.work.parsedFiles, 0, 'identical worktree should parse zero files');
    assert.equal(seeded.work.embeddedTexts, 0, 'identical worktree should embed zero texts');

    // Edit in the new worktree syncs cleanly with minimal work.
    writeTree(wt, { 'src/e.ts': 'export function epsilon(): number {\n    return 55;\n}\n' });
    const wtSynced = await f.indexMeasured(wt, 'wt-same after edit', { viaSync: true });
    assert.equal(wtSynced.work.parsedFiles, 1);

    // Sibling still opens and syncs cleanly after an edit.
    writeTree(f.main, { 'src/f.ts': 'export function zeta(): number {\n    return 66;\n}\n' });
    const mainSynced = await f.indexMeasured(f.main, 'main after edit', { viaSync: true });
    assert.equal(mainSynced.work.parsedFiles, 1);
});
