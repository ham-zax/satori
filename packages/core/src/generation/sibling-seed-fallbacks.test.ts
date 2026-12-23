import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import test from 'node:test';

import { writeTree } from './index-equivalence-harness';
import { siblingFixture } from './sibling-seed.test.helpers';

const SMALL_FILES: Readonly<Record<string, string>> = {
    'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, module: 'ESNext', types: [] }, include: ['src'] }),
    'src/a.ts': 'export function alpha(): number {\n    return 1;\n}\n',
    'src/b.ts': 'import { alpha } from "./a";\n\nexport function beta(): number {\n    return alpha() + 1;\n}\n',
    'py/util.py': 'def helper():\n    return 1\n',
};

test('falls back cleanly when ignore policy differs or sibling is not authorized', async (t) => {
    const f = siblingFixture(t, SMALL_FILES);
    const mainIndexed = await f.indexMeasured(f.main, 'main', { compareFresh: false });

    // 1. Different ignore policy in the new worktree -> identity mismatch -> builds fresh.
    const wtIgnore = f.addWorktree('wt-ignore', 'ignore-diff', (root) => {
        writeTree(root, { '.satoriignore': 'py/**\n' });
    });
    const ignored = await f.indexMeasured(wtIgnore, 'wt-ignore');
    assert.equal(ignored.work.parsedFiles, 2, 'only non-ignored files are parsed in fresh fallback');

    // 2. Sibling not authorized by policy -> silently skipped -> builds fresh.
    const wtDenied = f.addWorktree('wt-denied', 'denied-branch');
    const denied = await f.indexMeasured(wtDenied, 'wt-denied', {
        canReadSiblingRoot: (candidate) => candidate !== f.main,
    });
    assert.equal(denied.work.parsedFiles, mainIndexed.work.parsedFiles);
});

test('falls back cleanly when sibling ownership metadata is damaged (intactness check)', async (t) => {
    const f = siblingFixture(t, SMALL_FILES);
    const mainIndexed = await f.indexMeasured(f.main, 'main', { compareFresh: false });
    const wt = f.addWorktree('wt-bad-ownership', 'bad-ownership');

    // Corrupt ownership.json: only isPublicationIntact inspects sibling ownership.json
    // before seeding (the delta writer regenerates ownership.json for the target root).
    fs.writeFileSync(path.join(f.generation(f.main, mainIndexed.id), 'ownership.json'), '{ damaged');

    const fallback = await f.indexMeasured(wt, 'wt-bad-ownership');
    assert.equal(fallback.work.parsedFiles, mainIndexed.work.parsedFiles, 'damaged sibling must be refused before seeding');
});
