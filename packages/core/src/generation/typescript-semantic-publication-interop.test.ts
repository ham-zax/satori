import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { LazyTypeScriptSemanticProjectAnalyzer } from '../relationships/lazy-typescript-semantic-analyzer';
import { indexForks } from '../navigation/query-index';
import type { ResolutionProjectInput } from '../relationships/resolution';
import {
    callTargets,
    CapturingTypeScriptSemanticProjectAnalyzer,
    createFixture,
    emitConfiguredProject,
    readNavigation,
    tsconfig,
} from './typescript-semantic-publication.test.helpers';

test('production indexing admits typed calls from a module object property and neighboring named function', async () => {
    const fixture = await createFixture({
        'tsconfig.json': tsconfig(),
        'src/tool.ts': `
class Service { work(): number { return 1; } }
export const tool = {
    execute: async (value: string) => {
        const svc = new Service();
        return svc.work() + value.length;
    },
};
export function run() {
    const neighbor = new Service();
    return neighbor.work();
}
`,
    });
    try {
        await fixture.context.indexCodebase(fixture.root);
        const state = await readNavigation(fixture.context, fixture.root);
        const claims = state.relationships.analysisByFile.get('src/tool.ts')?.resolutionClaims ?? [];
        for (const [callee, owner] of [['svc.work', 'tool.execute'], ['neighbor.work', 'run']]) {
            const claim = claims.find(claim => claim.observation.calleeText === callee);
            assert.ok(claim, callee);
            assert.equal(claim.decision, 'resolved');
            assert.equal(claim.resolutionAuthority, 'direct_binding');
            assert.equal(claim.relationshipType, 'CALLS');
            assert.equal(claim.targetSymbol, 'Service.work');
            const caller = state.registry.symbolsByInstanceId.get(claim.sourceInstanceId!);
            assert.equal(caller?.qualifiedName, owner);
            if (owner === 'tool.execute') {
                assert.deepEqual(caller?.parentQualifiedNamePath, ['tool']);
                assert.equal(state.registry.symbolsByKey.get(caller!.parentKey!)?.[0]?.qualifiedName, 'tool');
            }
            assert.ok(callTargets(state.relationships.records, state.registry.symbolsByInstanceId).some(({ target, record }) => (
                target.qualifiedName === 'Service.work'
                && record.sourceInstanceId === claim.sourceInstanceId
                && record.targetInstanceId === claim.targetInstanceId
                && record.file === 'src/tool.ts'
            )), owner);
        }
    } finally {
        await fixture.close();
    }
});

test('linked workspace exports publish imports and calls through a referenced declaration barrel', async () => {
    const options = { composite: true, declaration: true, declarationMap: true, rootDir: 'src', outDir: 'dist' };
    const fixture = await createFixture({
        '.gitignore': 'core/dist/\nnode_modules/\n',
        'core/package.json': JSON.stringify({ name: '@fixture/core', exports: {
            '.': { types: './dist/index.d.ts', default: './dist/index.js' },
            './direct': './src/direct.ts',
        } }),
        'core/tsconfig.json': tsconfig(options),
        'core/src/index.ts': 'export { answer } from "./answer";\n',
        'core/src/answer.ts': 'export function answer() { return 42; }\n',
        'core/src/direct.ts': 'export function direct() { return 1; }\n',
        'other/tsconfig.json': tsconfig(),
        'other/src/unrelated.ts': 'export function run() { return 3; }\n',
        'app/tsconfig.json': JSON.stringify({ ...JSON.parse(tsconfig(options)), references: [{ path: '../core' }] }),
        'app/src/main.ts': [
            'import { answer as run } from "@fixture/core";',
            'import { direct } from "@fixture/core/direct";',
            'import { unknown } from "@fixture/core/private";',
            'export function caller() { return run() + direct() + unknown(); }',
        ].join('\n'),
    }, new CapturingTypeScriptSemanticProjectAnalyzer());
    try {
        fs.mkdirSync(path.join(fixture.root, 'node_modules/@fixture'), { recursive: true });
        fs.symlinkSync('../../core', path.join(fixture.root, 'node_modules/@fixture/core'), 'dir');
        emitConfiguredProject(path.join(fixture.root, 'core/tsconfig.json'));
        await fixture.context.indexCodebase(fixture.root);
        const { relationships, registry } = await readNavigation(fixture.context, fixture.root);
        const records = relationships.records.filter(record => record.file === 'app/src/main.ts');
        assert.deepEqual(records.filter(record => record.type === 'IMPORTS').map(record => record.targetPath).sort(),
            ['core/src/direct.ts', 'core/src/index.ts']);
        assert.deepEqual(callTargets(records, registry.symbolsByInstanceId).map(({ target }) => target.file).sort(),
            ['core/src/answer.ts', 'core/src/direct.ts']);
        fs.writeFileSync(path.join(fixture.root, 'other/src/unrelated.ts'), 'export function run() { return 4; }\n');
        await fixture.context.reindexByChange(fixture.root);
        const unrelated = await readNavigation(fixture.context, fixture.root);
        assert.deepEqual(unrelated.relationships.records.filter(record => record.file === 'app/src/main.ts'), records);
        fs.writeFileSync(path.join(fixture.root, 'core/src/answer.ts'), 'export function answer(value: number) { return value; }\n');
        await fixture.context.reindexByChange(fixture.root);
        const stale = await readNavigation(fixture.context, fixture.root);
        assert.deepEqual(stale.relationships.records.filter(record => record.file === 'app/src/main.ts' && record.type === 'IMPORTS')
            .map(record => record.targetPath).sort(), ['core/src/direct.ts', 'core/src/index.ts']);
        assert.deepEqual(callTargets(stale.relationships.records, stale.registry.symbolsByInstanceId)
            .filter(({ source }) => source.file === 'app/src/main.ts').map(({ target }) => target.file), ['core/src/direct.ts']);
    } finally {
        await fixture.close();
    }
});

test('linked workspace source imports resolve only the compiler-selected implementation', async () => {
    const fixture = await createFixture({
        '.gitignore': 'node_modules/\n',
        'lib/package.json': JSON.stringify({ name: '@fixture/lib', exports: './src/index.ts' }),
        'lib/tsconfig.json': tsconfig(),
        'lib/src/index.ts': 'export { chosen } from "./impl";\n',
        'lib/src/impl.ts': 'export function chosen() { return 1; }\n',
        'lib/src/other.ts': 'export function chosen() { return 2; }\n',
        'app/tsconfig.json': tsconfig(),
        'app/src/main.ts': 'import { chosen } from "@fixture/lib"; export function caller() { return chosen(); }\n',
    }, new CapturingTypeScriptSemanticProjectAnalyzer());
    try {
        fs.mkdirSync(path.join(fixture.root, 'node_modules/@fixture'), { recursive: true });
        fs.symlinkSync('../../lib', path.join(fixture.root, 'node_modules/@fixture/lib'), 'dir');
        await fixture.context.indexCodebase(fixture.root);
        const { relationships, registry } = await readNavigation(fixture.context, fixture.root);
        const records = relationships.records.filter(record => record.file === 'app/src/main.ts');
        assert.deepEqual(records.filter(record => record.type === 'IMPORTS').map(record => record.targetPath), ['lib/src/index.ts']);
        assert.deepEqual(callTargets(records, registry.symbolsByInstanceId).map(({ target }) => target.file), ['lib/src/impl.ts']);
    } finally {
        await fixture.close();
    }
});

test('configured jsconfig JavaScript projects publish compiler CALLS, TESTS, and JSX REFERENCES while keeping excluded JS on syntactic', async () => {
    const fixture = await createFixture({
        'jsconfig.json': JSON.stringify({
            compilerOptions: {
                module: 'NodeNext',
                moduleResolution: 'NodeNext',
                jsx: 'preserve',
            },
            include: ['src/**/*', 'tests/**/*'],
            exclude: ['src/excluded.js'],
        }),
        'src/inner.js': 'export function sharedName(x) { return x + 1; }\nexport function uniqueExcluded() { return 9; }\n',
        'src/decoy.js': 'export function sharedName(x) { return x - 1; }\n',
        'src/reexport.mjs': 'export { sharedName } from "./inner.js";\n',
        'src/cjs-lib.cjs': 'function cjsHelper(v) { return v * 2; }\nmodule.exports = { cjsHelper };\n',
        'src/workers.js': [
            'export class NominalA { tagA = true; run() { return 1; } }',
            'export class NominalB { tagB = true; run() { return 2; } }',
            'export function makeNominalA() { return new NominalA(); }',
        ].join('\n') + '\n',
        'src/card.jsx': 'export function Card() { return null; }\n',
        'src/app.js': [
            'import { sharedName } from "./reexport.mjs";',
            'import { NominalA, makeNominalA } from "./workers.js";',
            'const { cjsHelper } = require("./cjs-lib.cjs");',
            '/** @param {NominalA} w */',
            'export function useJsDoc(w) { return w.run(); }',
            'export function useFactory() { const svc = makeNominalA(); return svc?.run(); }',
            'export function useReexport(x) { return sharedName(x); }',
            'export function useCjs(x) { return cjsHelper(x); }',
            'export function useDynamic(obj, key) { return obj[key](); }',
        ].join('\n') + '\n',
        'src/view.jsx': [
            'import { Card } from "./card.jsx";',
            'export function View() { return <Card />; }',
        ].join('\n') + '\n',
        'src/excluded.js': [
            'import { uniqueExcluded } from "./inner.js";',
            'export function runExcluded() { return uniqueExcluded(); }',
        ].join('\n') + '\n',
        'tests/app.test.js': [
            'import { sharedName } from "../src/reexport.mjs";',
            'export function testShared() { return sharedName(41); }',
        ].join('\n') + '\n',
    }, new CapturingTypeScriptSemanticProjectAnalyzer());
    try {
        await fixture.context.indexCodebase(fixture.root);
        const state = await readNavigation(fixture.context, fixture.root);
        const jsCoverage = state.relationships.manifest.providerCoverage.find(
            (entry) => entry.language === 'javascript',
        );
        assert.equal(jsCoverage?.providerId, 'satori-javascript-compiler');
        assert.equal(jsCoverage?.status, 'complete');
        // 9 configured JS files (excluding src/excluded.js).
        assert.equal(jsCoverage?.sourceFileCount, 9);

        const calls = callTargets(state.relationships.records, state.registry.symbolsByInstanceId);
        const callEdgeSet = new Set(calls.map(({ source, target, record }) => (
            `${source.file}:${source.qualifiedName}->${target.file}:${target.qualifiedName}:${record.resolutionAuthority ?? 'heuristic'}`
        )));
        assert.ok(callEdgeSet.has('src/app.js:useJsDoc->src/workers.js:NominalA.run:direct_binding'));
        assert.ok(callEdgeSet.has('src/app.js:useFactory->src/workers.js:makeNominalA:direct_binding'));
        assert.ok(callEdgeSet.has('src/app.js:useFactory->src/workers.js:NominalA.run:direct_binding'));
        assert.ok(callEdgeSet.has('src/app.js:useReexport->src/inner.js:sharedName:direct_binding'));
        assert.ok(callEdgeSet.has('src/app.js:useCjs->src/cjs-lib.cjs:cjsHelper:direct_binding'));
        assert.ok(callEdgeSet.has('tests/app.test.js:testShared->src/inner.js:sharedName:direct_binding'));
        // Excluded JS file remains on syntactic fallback without compiler claims.
        assert.ok(callEdgeSet.has('src/excluded.js:runExcluded->src/inner.js:uniqueExcluded:heuristic'));
        assert.equal(state.relationships.analysisByFile.get('src/excluded.js')?.resolutionClaims, undefined);
        // JSX <Card /> stays REFERENCES, never a CALLS edge.
        assert.equal(calls.some(({ source }) => source.file === 'src/view.jsx'), false);
        const jsxClaims = state.relationships.analysisByFile.get('src/view.jsx')?.resolutionClaims ?? [];
        assert.equal(jsxClaims.length, 1);
        assert.equal(jsxClaims[0]?.providerId, 'satori-javascript-compiler');
        assert.equal(jsxClaims[0]?.observation.construct, 'jsx_component');
        assert.equal(jsxClaims[0]?.decision, 'resolved');
        assert.equal(jsxClaims[0]?.relationshipType, 'REFERENCES');
        assert.equal(jsxClaims[0]?.targetSymbol, 'Card');

        // Derived TESTS edge preserved for compiler-backed JS test calls.
        const testsEdges = state.relationships.records.filter((record) => record.type === 'TESTS');
        assert.equal(testsEdges.length, 1);
        assert.equal(state.registry.symbolsByInstanceId.get(testsEdges[0]!.targetInstanceId!)?.file, 'src/inner.js');

        // Incremental edit: retarget src/reexport.mjs to decoy.js and confirm sync matches clean rebuild.
        fs.writeFileSync(
            path.join(fixture.root, 'src/reexport.mjs'),
            'export { sharedName } from "./decoy.js";\n',
        );
        await fixture.context.reindexByChange(fixture.root);
        const updated = await readNavigation(fixture.context, fixture.root);
        const updatedReexportTarget = callTargets(updated.relationships.records, updated.registry.symbolsByInstanceId)
            .find(({ source }) => source.file === 'src/app.js' && source.qualifiedName === 'useReexport');
        assert.equal(updatedReexportTarget?.target.file, 'src/decoy.js');
        const updatedTestTarget = updated.relationships.records.find((record) => record.type === 'TESTS');
        assert.equal(updated.registry.symbolsByInstanceId.get(updatedTestTarget!.targetInstanceId!)?.file, 'src/decoy.js');
    } finally {
        await fixture.close();
    }
});

test('mixed allowJs tsconfig resolves cross-language JS/TS calls without widening TS-only tsconfig authority', async () => {
    const fixture = await createFixture({
        'mixed/tsconfig.json': JSON.stringify({
            compilerOptions: {
                allowJs: true,
                module: 'NodeNext',
                moduleResolution: 'NodeNext',
                strict: true,
            },
            include: ['src/**/*'],
        }),
        'mixed/src/shared.ts': 'export function sharedTs(n: number): number { return n + 1; }\n',
        'mixed/src/decoy.ts': 'export function sharedTs(n: number): number { return n - 1; }\n',
        'mixed/src/caller.js': 'import { sharedTs } from "./shared.js";\nexport function callFromJs(n) { return sharedTs(n); }\n',
        'ts-only/tsconfig.json': tsconfig(),
        'ts-only/src/a.ts': 'export function onlyTs(): number { return 1; }\n',
        'ts-only/src/unconfigured.js': 'export function unconfiguredJs() { return 2; }\n',
    }, new CapturingTypeScriptSemanticProjectAnalyzer());
    try {
        await fixture.context.indexCodebase(fixture.root);
        const state = await readNavigation(fixture.context, fixture.root);
        const calls = callTargets(state.relationships.records, state.registry.symbolsByInstanceId);
        assert.ok(calls.some(({ source, target, record }) => (
            source.file === 'mixed/src/caller.js'
            && target.file === 'mixed/src/shared.ts'
            && record.resolutionAuthority === 'direct_binding'
        )));
        // TS-only project's sibling JS file must NOT be pulled into compiler ownership.
        assert.equal(state.relationships.analysisByFile.get('ts-only/src/unconfigured.js')?.resolutionClaims, undefined);
        const jsCoverage = state.relationships.manifest.providerCoverage.find(
            (entry) => entry.language === 'javascript',
        );
        assert.equal(jsCoverage?.sourceFileCount, 1);
    } finally {
        await fixture.close();
    }
});

test('TypeScript compiler-backed calls derive TESTS edges while JSX component references remain REFERENCES', async () => {
    const fixture = await createFixture({
        'tsconfig.json': tsconfig({ jsx: 'preserve' }),
        'src/leaf.ts': 'export function leaf(x: number): number { return x + 1; }\n',
        'src/wrapper.ts': 'import { leaf } from "./leaf";\nexport function wrapper(x: number): number { return leaf(x); }\n',
        'src/card.tsx': 'export function Card() { return null; }\n',
        'tests/leaf.test.tsx': [
            'import { leaf } from "../src/leaf";',
            'import { Card } from "../src/card";',
            'export function testLeaf() { return leaf(1); }',
            'export function testCardView() { return <Card />; }',
        ].join('\n') + '\n',
        'tests/wrapper.test.ts': [
            'import { wrapper } from "../src/wrapper";',
            'export function testWrapper() { return wrapper(2); }',
        ].join('\n') + '\n',
    }, new CapturingTypeScriptSemanticProjectAnalyzer());
    try {
        await fixture.context.indexCodebase(fixture.root);
        const state = await readNavigation(fixture.context, fixture.root);
        const testsEdges = state.relationships.records
            .filter((record) => record.type === 'TESTS')
            .map((record) => [
                state.registry.symbolsByInstanceId.get(record.sourceInstanceId!)?.qualifiedName,
                state.registry.symbolsByInstanceId.get(record.targetInstanceId!)?.qualifiedName,
            ])
            .sort((a, b) => `${a[0]}:${a[1]}`.localeCompare(`${b[0]}:${b[1]}`));
        assert.deepEqual(testsEdges, [
            ['testLeaf', 'leaf'],
            ['testWrapper', 'wrapper'],
        ]);
        const jsxClaims = (state.relationships.analysisByFile.get('tests/leaf.test.tsx')?.resolutionClaims ?? [])
            .filter((claim) => claim.observation.construct === 'jsx_component');
        assert.equal(jsxClaims.length, 1);
        assert.equal(jsxClaims[0]?.decision, 'resolved');
        assert.equal(jsxClaims[0]?.relationshipType, 'REFERENCES');
        assert.equal(jsxClaims[0]?.targetSymbol, 'Card');
    } finally {
        await fixture.close();
    }
});

for (const phase of ['full', 'warm incremental', 'cold incremental'] as const) {
    test(`JavaScript compiler failure during ${phase} indexing withholds configured calls and preserves unrelated syntactic calls`, async () => {
        let usedSelectiveSnapshot = false;
        class FailingJsCompilerAnalyzer extends LazyTypeScriptSemanticProjectAnalyzer {
            override async analyze(input: ResolutionProjectInput) {
                if (input.language === 'javascript' && (phase === 'full' || input.changedFiles)) {
                    usedSelectiveSnapshot = indexForks.has(input.registry);
                    throw new Error('simulated javascript compiler crash');
                }
                return super.analyze(input);
            }
        }
        const fixture = await createFixture({
            'configured/jsconfig.json': JSON.stringify({
                compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
                include: ['src/**/*'],
            }),
            'configured/src/target.js': 'export function configuredTarget() { return 1; }\n',
            'configured/src/caller.js': 'import { configuredTarget } from "./target.js";\nexport function configuredCaller() { return configuredTarget(); }\n',
            'standalone/helper.js': 'export function standaloneHelper() { return 2; }\n',
            'standalone/entry.js': 'import { standaloneHelper } from "./helper.js";\nexport function standaloneEntry() { return standaloneHelper(); }\n',
        }, new FailingJsCompilerAnalyzer(4, undefined, 1));
        try {
            await fixture.context.indexCodebase(fixture.root);
            if (phase !== 'full') {
                const before = await readNavigation(fixture.context, fixture.root);
                const priorCalls = callTargets(before.relationships.records, before.registry.symbolsByInstanceId);
                assert.ok(priorCalls.some(({ source, target }) =>
                    source.file === 'configured/src/caller.js' && target.file === 'configured/src/target.js'));
                assert.ok(priorCalls.some(({ source, target }) =>
                    source.file === 'standalone/entry.js' && target.file === 'standalone/helper.js'));
                assert.ok(before.relationships.analysisByFile.get('configured/src/caller.js')?.resolutionClaims
                    ?.some(claim => claim.providerId === 'satori-javascript-compiler' && claim.decision === 'resolved'));

                if (phase === 'cold incremental') {
                    // Start the delta from the persisted snapshot rather than the warm registry.
                    fixture.context['indexGenerationWorkflow']['retainNavigationDeltaState'](undefined);
                }
                // Keep the caller unchanged so a stale claim could survive a failed delta.
                fs.writeFileSync(path.join(fixture.root, 'configured/src/target.js'),
                    'export function configuredTarget() { return 42; }\n');
                const delta = await fixture.context.reindexByChange(fixture.root);
                assert.deepEqual(delta.changedFiles, ['configured/src/target.js']);
                assert.equal(usedSelectiveSnapshot, phase === 'cold incremental');
            }
            const state = await readNavigation(fixture.context, fixture.root);
            const jsCoverage = state.relationships.manifest.providerCoverage.find(
                (entry) => entry.language === 'javascript',
            );
            assert.equal(jsCoverage?.status, 'unavailable');
            assert.equal(jsCoverage?.providerId, 'satori-javascript-compiler');
            assert.equal(jsCoverage?.sourceFileCount, 2);

            const calls = callTargets(state.relationships.records, state.registry.symbolsByInstanceId);
            // Configured JS files must NEVER silently fall back to syntactic calls on compiler failure.
            assert.equal(calls.some(({ source }) => source.file === 'configured/src/caller.js'), false);
            assert.equal(state.relationships.analysisByFile.get('configured/src/caller.js')?.resolutionClaims?.length ?? 0, 0);
            // Unrelated standalone JS files outside the configured project retain syntactic CALLS.
            assert.equal(
                calls.some(({ source, target }) => (
                    source.file === 'standalone/entry.js'
                    && target.file === 'standalone/helper.js'
                    && target.qualifiedName === 'standaloneHelper'
                )),
                true,
            );
        } finally {
            await fixture.close();
        }
    });
}
