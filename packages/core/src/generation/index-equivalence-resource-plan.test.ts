import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { IndexingResourcePlanner } from '../indexing/resources';
import { LazyTypeScriptSemanticProjectAnalyzer } from '../relationships/lazy-typescript-semantic-analyzer';
import { readSymbolRegistrySidecar } from '../symbols';
import { assertResourcePlanEquivalence, tsMonorepo, withIsolatedContext } from './index-equivalence-harness';

test('small and large plans pass the same full and sync plan to configured TS and JS providers', { timeout: 120_000 }, async () => {
    const plans = [2, 64].map((gib) => Object.freeze({ ...new IndexingResourcePlanner({
        platform: () => 'darwin', readFile: () => { throw new Error('stages must not read proc'); },
        totalMemory: () => 64 * 1024 ** 3, freeMemory: () => gib * 1024 ** 3, cpuCount: () => 16,
    }, () => ({ diagnostics: [] })).createPlan(), analysisProcessMaxFiles: 1 }));
    await assertResourcePlanEquivalence({
        ...tsMonorepo(['core']),
        // A configured JS project is required to exercise the JS provider on a TS-only edit.
        'scripts/jsconfig.json': JSON.stringify({
            compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
            include: ['*.js'],
        }),
        'loose.ts': 'export const loose = 7;\n',
        'app.py': 'def helper():\n    return 7\n\ndef run():\n    return helper()\n',
        'main.go': 'package main\nfunc helper() int { return 7 }\nfunc main() { helper() }\n',
        'tool.rb': 'class Tool\n  def call\n    7\n  end\nend\n',
        'broken/tsconfig.json': JSON.stringify({ compilerOptions: { target: 'invalid-target', types: [] }, include: ['*.ts'] }),
        'broken/run.ts': 'export const broken = 9;\n',
    }, plans);
});

test('a TS-only edit with no configured JS project skips JS analysis without dropping its symbols', async () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-ts-only-resource-plan-'));
    const root = path.join(temporary, 'repo');
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'loose.ts'), 'export function previousName(): number { return 3; }\n');
    fs.writeFileSync(path.join(root, 'script.js'), 'export function stableJS() { return 1; }\n');
    const recorded: string[] = [];
    const analyze = LazyTypeScriptSemanticProjectAnalyzer.prototype.analyze;
    LazyTypeScriptSemanticProjectAnalyzer.prototype.analyze = function (input) {
        recorded.push(input.language);
        return analyze.call(this, input);
    };
    try {
        await withIsolatedContext(temporary, async context => {
            await context.indexCodebase(root);
            recorded.length = 0;
            fs.writeFileSync(path.join(root, 'loose.ts'), 'export function newName(): number { return 3; }\n');
            await context.reindexByChange(root);
            assert.deepEqual(recorded, ['typescript']);
            const publication = context.getCurrentPublication(root);
            assert.ok(publication);
            const navigation = context.getPublicationNavigationAddress(publication);
            assert.ok(navigation);
            const symbols = await readSymbolRegistrySidecar({ normalizedRootPath: root, ...navigation });
            assert.equal(symbols.status, 'ok');
            if (symbols.status !== 'ok') throw Error('missing current symbol index');
            const names = new Set(symbols.registry.symbols.map(row => row.name));
            assert(names.has('newName') && !names.has('previousName'), 'renamed source is stale');
            assert(names.has('stableJS'), 'unchanged JavaScript symbol vanished');
        });
    } finally {
        LazyTypeScriptSemanticProjectAnalyzer.prototype.analyze = analyze;
        fs.rmSync(temporary, { recursive: true, force: true });
    }
});
