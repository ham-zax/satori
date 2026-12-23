import assert from 'node:assert/strict';
import test from 'node:test';

import { writeTree } from './index-equivalence-harness';
import { siblingFixture } from './sibling-seed.test.helpers';

test('node_modules present in only one worktree matches a fresh index in both directions', async (t) => {
    const files: Readonly<Record<string, string>> = {
        'package.json': JSON.stringify({ name: 'nm-seed', version: '1.0.0', dependencies: { 'ext-lib': '1.0.0' } }),
        'tsconfig.json': JSON.stringify({
            compilerOptions: { module: 'commonjs', target: 'ES2022', strict: true, types: [] },
            include: ['src'],
        }),
        'src/targets.ts': [
            'export class Alpha {',
            '    private alphaTag = 1;',
            '    run(): number { return this.alphaTag; }',
            '}',
            'export class Beta {',
            '    private betaTag = 2;',
            '    run(): number { return this.betaTag; }',
            '}',
            '',
        ].join('\n'),
        'src/consumer.ts': [
            'import { select } from "ext-lib";',
            'import { Alpha, Beta } from "./targets";',
            'export function callExternal(a: Alpha, b: Beta): number {',
            '    const target = select(a, b);',
            '    return target.run();',
            '}',
            '',
        ].join('\n'),
        'src/other.ts': 'export function other(): number { return 42; }\n',
    };
    const installTypes = (root: string) => {
        writeTree(root, {
            'node_modules/ext-lib/package.json': JSON.stringify({ name: 'ext-lib', version: '1.0.0', types: 'index.d.ts' }),
            'node_modules/ext-lib/index.d.ts': 'export declare function select<A, B>(a: A, b: B): A;\n',
        });
    };

    // Case 1: main has node_modules with types, linked worktree does not.
    const f1 = siblingFixture(t, files);
    installTypes(f1.main);
    await f1.indexMeasured(f1.main, 'main with node_modules', { compareFresh: false });
    const wtWithout = f1.addWorktree('wt-no-nm', 'no-nm');
    const seededWithout = await f1.indexMeasured(wtWithout, 'wt without node_modules');
    assert.equal(seededWithout.work.parsedFiles, 0, 'source files were unchanged so parsing/embedding is still skipped');

    // Case 2: main has no node_modules, linked worktree has node_modules with types.
    const f2 = siblingFixture(t, files);
    await f2.indexMeasured(f2.main, 'main without node_modules', { compareFresh: false });
    const wtWith = f2.addWorktree('wt-with-nm', 'with-nm');
    installTypes(wtWith);
    const seededWith = await f2.indexMeasured(wtWith, 'wt with node_modules');
    assert.equal(seededWith.work.parsedFiles, 0, 'source files were unchanged so parsing/embedding is still skipped');
});
