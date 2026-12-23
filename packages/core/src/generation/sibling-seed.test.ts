import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import test from 'node:test';

import { writeTree } from './index-equivalence-harness';
import { siblingFixture } from './sibling-seed.test.helpers';

test('linked worktree with edited, added, deleted and renamed TS/Py/Go files seeds from main and matches fresh', async (t) => {
    const f = siblingFixture(t);
    const mainIndexed = await f.indexMeasured(f.main, 'main initial', { compareFresh: false });
    const mainPubRoot = path.dirname(path.dirname(f.generation(f.main, mainIndexed.id)));
    const lastUsedPath = path.join(mainPubRoot, 'last-used.json');
    const lastUsedBefore = fs.existsSync(lastUsedPath) ? fs.readFileSync(lastUsedPath, 'utf8') : null;
    const oldTime = new Date('2020-01-01T00:00:00.000Z');
    if (fs.existsSync(lastUsedPath)) fs.utimesSync(lastUsedPath, oldTime, oldTime);

    const wt = f.addWorktree('wt-feature', 'feature', (root) => {
        writeTree(root, {
            'src/b.ts': 'import { alpha } from "./a";\n\nexport function beta(): number {\n    return alpha() * 2;\n}\n',
            'src/added.ts': 'import { beta } from "./b";\n\nexport const added = (): number => beta();\n',
            'py/util.py': 'def helper():\n    return 2\n',
            'app.go': 'package app\n\nfunc Leaf() int { return 2 }\n\nfunc Root() int { return Leaf() }\n',
        });
        fs.rmSync(path.join(root, 'src/c.ts'));
        fs.renameSync(path.join(root, 'py/main.py'), path.join(root, 'py/entry.py'));
    });

    const seeded = await f.indexMeasured(wt, 'wt-feature seeded');
    // Only added + modified searchable files are parsed and embedded (src/b.ts, src/added.ts, py/util.py, py/entry.py, app.go = 5 of 12).
    assert.equal(seeded.work.parsedFiles, 5, 'only differing searchable files should be parsed');
    assert.ok(seeded.work.embeddedTexts > 0 && seeded.work.embeddedTexts < mainIndexed.work.embeddedTexts,
        'should embed strictly fewer chunks than a full index');

    // Sibling must not be modified or have its last-used touched.
    if (lastUsedBefore !== null) {
        assert.equal(fs.readFileSync(lastUsedPath, 'utf8'), lastUsedBefore);
        assert.equal(fs.statSync(lastUsedPath).mtimeMs, oldTime.getTime());
    }
});
