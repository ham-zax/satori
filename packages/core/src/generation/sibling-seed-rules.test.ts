import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import test from 'node:test';

import { writeTree } from './index-equivalence-harness';
import { siblingFixture } from './sibling-seed.test.helpers';

test('force reindex, library use without policy, >50% diff, and sync-on-unindexed follow seeding rules', async (t) => {
    const f = siblingFixture(t);
    const mainIndexed = await f.indexMeasured(f.main, 'main', { compareFresh: false });

    // 1. Explicit force reindex always builds fresh.
    const wtForce = f.addWorktree('wt-force', 'force-branch');
    const forced = await f.indexMeasured(wtForce, 'wt-force', { forceReindex: true, compareFresh: false });
    assert.equal(forced.work.parsedFiles, mainIndexed.work.parsedFiles);

    // 2. Without a policy (library use), siblings are not used.
    const wtNoPolicy = f.addWorktree('wt-nopolicy', 'nopolicy-branch');
    const noPolicy = await f.indexMeasured(wtNoPolicy, 'wt-nopolicy', { disableSiblingPolicy: true, compareFresh: false });
    assert.equal(noPolicy.work.parsedFiles, mainIndexed.work.parsedFiles);

    // 3. Differing in more than half of the files builds fresh.
    const wtDiverged = f.addWorktree('wt-diverged', 'diverged-branch', (root) => {
        writeTree(root, {
            'src/a.ts': 'export function alpha(): number { return 101; }\n',
            'src/b.ts': 'export function beta(): number { return 102; }\n',
            'src/c.ts': 'export function gamma(): number { return 103; }\n',
            'src/d.ts': 'export function delta(): number { return 104; }\n',
            'src/e.ts': 'export function epsilon(): number { return 105; }\n',
            'src/f.ts': 'export function zeta(): number { return 106; }\n',
            'py/util.py': 'def helper():\n    return 107\n',
            'py/keep_one.py': 'def keep_one():\n    return 108\n',
            'app.go': 'package app\n\nfunc Leaf() int { return 109 }\n',
        });
    });
    const diverged = await f.indexMeasured(wtDiverged, 'wt-diverged', { compareFresh: false });
    assert.equal(diverged.work.parsedFiles, mainIndexed.work.parsedFiles, '>50% diff must build fresh');

    // 4. First sync (reindexByChange with no current publication) also seeds from sibling.
    const wtSync = f.addWorktree('wt-sync', 'sync-branch');
    const synced = await f.indexMeasured(wtSync, 'wt-sync', { viaSync: true });
    assert.equal(synced.work.parsedFiles, 0);
    assert.equal(synced.work.embeddedTexts, 0);
});

test('never trusts copied sibling file stats when content differs with identical stat witness', async (t) => {
    const f = siblingFixture(t);
    const mainIndexed = await f.indexMeasured(f.main, 'main', { compareFresh: false });

    const wt = f.addWorktree('wt-stat-trap', 'stat-trap', (root) => {
        // Same byte length as main's src/a.ts ("return 1;" -> "return 9;").
        writeTree(root, { 'src/a.ts': 'export function alpha(): number {\n    return 9;\n}\n' });
    });

    // Make main's source.json stat for src/a.ts match wt's actual stat and look aged past the racy margin.
    const wtStat = fs.statSync(path.join(wt, 'src/a.ts'));
    const sourcePath = path.join(f.generation(f.main, mainIndexed.id), 'source.json');
    const source = JSON.parse(fs.readFileSync(sourcePath, 'utf8'));
    const statEntry = source.fileStats.find(([name]: [string]) => name === 'src/a.ts');
    assert.ok(statEntry);
    statEntry[1] = {
        size: wtStat.size,
        mtimeMs: wtStat.mtimeMs,
        ctimeMs: wtStat.ctimeMs,
        observedAtMs: Math.max(wtStat.mtimeMs, wtStat.ctimeMs) + 3_000,
    };
    fs.writeFileSync(sourcePath, JSON.stringify(source));

    const realNow = Date.now;
    const baseNow = Math.max(realNow(), wtStat.mtimeMs, wtStat.ctimeMs) + 10_000;
    t.mock.method(Date, 'now', () => baseNow);

    const seeded = await f.indexMeasured(wt, 'wt-stat-trap');
    assert.equal(seeded.work.parsedFiles, 1, 'forceFullHash must detect content change despite matching stat witness');
});
