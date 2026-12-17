import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { NavigationPackWriter } from '../symbols/navigation-pack';
import * as ts from '../semantic/typescript-api';
import { TypeScriptSemanticProjectAnalyzer } from '../relationships/typescript-semantic-analyzer';
import {
    callTargets,
    CapturingTypeScriptSemanticProjectAnalyzer,
    createFixture,
    emitConfiguredProject,
    readNavigation,
    tsconfig,
} from './typescript-semantic-publication.test.helpers';

test('one TypeScript source edit rewrites an unchanged dependent caller but shares unrelated relationship owners', async (t) => {
    const fixture = await createFixture({
        'tsconfig.json': tsconfig(),
        'src/service.ts': `
export class Service {
    work(): number { return 1; }
}
`,
        'src/caller.ts': `
import { Service } from './service';
export function run(): number {
    const service = new Service();
    return service.work();
}
`,
        'src/unrelated.ts': `
export function untouched(): number { return 7; }
`,
    });
    try {
        await fixture.context.indexCodebase(fixture.root);
        const before = await readNavigation(fixture.context, fixture.root);
        const beforeCalls = callTargets(before.relationships.records, before.registry.symbolsByInstanceId);
        const beforeWork = beforeCalls.find(({ source, target }) => (
            source.qualifiedName === 'run' && target.qualifiedName === 'Service.work'
        ));
        assert.ok(beforeWork);

        const beforeManifest = JSON.parse(fs.readFileSync(
            path.join(before.navigation.navigationRoot, 'relationships/manifest.json'),
            'utf8',
        )) as { files: Array<{ path: string; shardPath: string }> };
        const beforeCallerShard = beforeManifest.files.find((file) => file.path === 'src/caller.ts')!;
        const beforeUnrelatedShard = beforeManifest.files.find((file) => file.path === 'src/unrelated.ts')!;

        const retained = t.mock.method(NavigationPackWriter.prototype, 'retain');
        const written = t.mock.method(NavigationPackWriter.prototype, 'add');
        fs.writeFileSync(path.join(fixture.root, 'src/service.ts'), `
export class Service {
    work(): number { return 2; }
}
`);
        const delta = await fixture.context.reindexByChange(fixture.root);
        assert.deepEqual(delta.changedFiles, ['src/service.ts']);

        const after = await readNavigation(fixture.context, fixture.root);
        const afterCalls = callTargets(after.relationships.records, after.registry.symbolsByInstanceId);
        const afterWork = afterCalls.find(({ source, target }) => (
            source.qualifiedName === 'run' && target.qualifiedName === 'Service.work'
        ));
        assert.ok(afterWork);
        assert.notEqual(afterWork.record.targetInstanceId, beforeWork.record.targetInstanceId);

        const afterManifest = JSON.parse(fs.readFileSync(
            path.join(after.navigation.navigationRoot, 'relationships/manifest.json'),
            'utf8',
        )) as { files: Array<{ path: string; shardPath: string }> };
        const afterCallerShard = afterManifest.files.find((file) => file.path === 'src/caller.ts')!;
        const afterUnrelatedShard = afterManifest.files.find((file) => file.path === 'src/unrelated.ts')!;

        assert.equal(afterCallerShard.shardPath, beforeCallerShard.shardPath);
        assert.ok(written.mock.calls.some(call => call.arguments[0] === afterCallerShard.shardPath));
        assert.ok(!retained.mock.calls.some(call => call.arguments[0] === afterCallerShard.shardPath));
        assert.equal(afterUnrelatedShard.shardPath, beforeUnrelatedShard.shardPath);
        assert.ok(retained.mock.calls.some(call => call.arguments[0] === afterUnrelatedShard.shardPath));
    } finally {
        await fixture.close();
    }
});

test('project-global TypeScript origin changes invalidate unchanged callers and match a fresh index', async () => {
    const initialFiles = {
        'tsconfig.json': tsconfig({ moduleDetection: 'legacy' }),
        'src/a.ts': `
class A {
    run(): string { return 'a'; }
}
`,
        'src/b.ts': `
class B {
    run(): string { return 'b'; }
}
`,
        'src/globals.ts': 'const service = new A();\n',
        'src/caller.ts': 'function caller(): string { return service.run(); }\n',
    };
    const fixture = await createFixture(initialFiles);
    try {
        await fixture.context.indexCodebase(fixture.root);
        const before = await readNavigation(fixture.context, fixture.root);
        const beforeCalls = callTargets(before.relationships.records, before.registry.symbolsByInstanceId);
        assert.equal(beforeCalls.some(({ source, target }) => (
            source.qualifiedName === 'caller' && target.qualifiedName === 'A.run'
        )), true);

        fs.writeFileSync(path.join(fixture.root, 'src/globals.ts'), 'const service = new B();\n');
        const delta = await fixture.context.reindexByChange(fixture.root);
        assert.deepEqual(delta.changedFiles, ['src/globals.ts']);

        const incremental = await readNavigation(fixture.context, fixture.root);
        const incrementalCalls = callTargets(
            incremental.relationships.records,
            incremental.registry.symbolsByInstanceId,
        ).filter(({ source }) => source.qualifiedName === 'caller');
        assert.deepEqual(
            incrementalCalls.map(({ target }) => target.qualifiedName),
            ['B.run'],
        );
        assert.equal(incrementalCalls.some(({ target }) => target.qualifiedName === 'A.run'), false);

        const freshFixture = await createFixture({
            ...initialFiles,
            'src/globals.ts': 'const service = new B();\n',
        });
        try {
            await freshFixture.context.indexCodebase(freshFixture.root);
            const fresh = await readNavigation(freshFixture.context, freshFixture.root);
            const freshCalls = callTargets(
                fresh.relationships.records,
                fresh.registry.symbolsByInstanceId,
            ).filter(({ source }) => source.qualifiedName === 'caller');
            assert.deepEqual(
                incrementalCalls.map(({ source, target }) => [
                    source.file,
                    source.qualifiedName,
                    target.file,
                    target.qualifiedName,
                    target.symbolInstanceId,
                ]),
                freshCalls.map(({ source, target }) => [
                    source.file,
                    source.qualifiedName,
                    target.file,
                    target.qualifiedName,
                    target.symbolInstanceId,
                ]),
            );
        } finally {
            await freshFixture.close();
        }
    } finally {
        await fixture.close();
    }
});

test('declare global augmentation changes invalidate module callers without import edges', async (t) => {
    const globalDeclaration = (target: 'A' | 'B') => `
import { ${target} } from './${target.toLowerCase()}';
export {};
declare global {
    const service: ${target};
}
`;
    const fixture = await createFixture({
        'tsconfig.json': tsconfig(),
        'src/a.ts': `export class A { run(): string { return 'a'; } }\n`,
        'src/b.ts': `export class B { run(): string { return 'b'; } }\n`,
        'src/globals.ts': globalDeclaration('A'),
        'src/caller.ts': `export function caller(): string { return service.run(); }\n`,
    });
    try {
        await fixture.context.indexCodebase(fixture.root);
        const before = await readNavigation(fixture.context, fixture.root);
        const beforeManifest = JSON.parse(fs.readFileSync(
            path.join(before.navigation.navigationRoot, 'relationships/manifest.json'),
            'utf8',
        )) as { files: Array<{ path: string; shardPath: string }> };
        const beforeCallerShard = beforeManifest.files.find((file) => file.path === 'src/caller.ts')!;

        const retained = t.mock.method(NavigationPackWriter.prototype, 'retain');
        const written = t.mock.method(NavigationPackWriter.prototype, 'add');
        fs.writeFileSync(path.join(fixture.root, 'src/globals.ts'), globalDeclaration('B'));
        const delta = await fixture.context.reindexByChange(fixture.root);
        assert.deepEqual(delta.changedFiles, ['src/globals.ts']);

        const after = await readNavigation(fixture.context, fixture.root);
        const afterManifest = JSON.parse(fs.readFileSync(
            path.join(after.navigation.navigationRoot, 'relationships/manifest.json'),
            'utf8',
        )) as { files: Array<{ path: string; shardPath: string }> };
        const afterCallerShard = afterManifest.files.find((file) => file.path === 'src/caller.ts')!;

        assert.equal(afterCallerShard.shardPath, beforeCallerShard.shardPath);
        assert.ok(written.mock.calls.some(call => call.arguments[0] === afterCallerShard.shardPath));
        assert.ok(!retained.mock.calls.some(call => call.arguments[0] === afterCallerShard.shardPath));
    } finally {
        await fixture.close();
    }
});

test('tsconfig path mapping is checkpoint authority and config-only changes retarget TypeScript CALLS', async () => {
    const config = (target: 'a' | 'b') => tsconfig({
        baseUrl: '.',
        paths: { '@svc': [`src/${target}.ts`] },
    });
    const fixture = await createFixture({
        'tsconfig.json': config('a'),
        'src/a.ts': `export class Service { work(): string { return 'a'; } }\n`,
        'src/b.ts': `export class Service { work(): string { return 'b'; } }\n`,
        'src/caller.ts': `
import { Service } from '@svc';
export function run(): string {
    const service = new Service();
    return service.work();
}
`,
    });
    try {
        await fixture.context.indexCodebase(fixture.root);
        const before = await readNavigation(fixture.context, fixture.root);
        const beforeCall = callTargets(before.relationships.records, before.registry.symbolsByInstanceId)
            .find(({ source, target }) => source.qualifiedName === 'run' && target.qualifiedName === 'Service.work');
        assert.ok(beforeCall);
        assert.equal(beforeCall.target.file, 'src/a.ts');

        fs.writeFileSync(path.join(fixture.root, 'tsconfig.json'), config('b'));
        const delta = await fixture.context.reindexByChange(fixture.root);
        assert.deepEqual(delta.changedFiles, ['tsconfig.json']);

        const after = await readNavigation(fixture.context, fixture.root);
        const afterCall = callTargets(after.relationships.records, after.registry.symbolsByInstanceId)
            .find(({ source, target }) => source.qualifiedName === 'run' && target.qualifiedName === 'Service.work');
        assert.ok(afterCall);
        assert.equal(afterCall.target.file, 'src/b.ts');
        assert.notEqual(afterCall.record.targetInstanceId, beforeCall.record.targetInstanceId);
    } finally {
        await fixture.close();
    }
});

test('project-reference source changes re-resolve dependents against the built outputs, as a full index does', async () => {
    const analyzer = new CapturingTypeScriptSemanticProjectAnalyzer();
    const sharedCompilerOptions = {
        target: 'ES2022',
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        strict: true,
        composite: true,
        declaration: true,
        rootDir: 'src',
        outDir: 'dist',
    };
    const libConfig = (extraCompilerOptions: Record<string, unknown> = {}) => JSON.stringify({
        compilerOptions: {
            ...sharedCompilerOptions,
            ...extraCompilerOptions,
        },
        include: ['src/**/*.ts'],
    }, null, 2);
    const fixture = await createFixture({
        '.gitignore': 'lib/dist/\n',
        'lib/tsconfig.json': libConfig(),
        'lib/src/index.ts': `export class Shared { run(): string { return 'v1'; } }\n`,
        'app/tsconfig.json': JSON.stringify({
            compilerOptions: sharedCompilerOptions,
            references: [{ path: '../lib' }],
            include: ['src/**/*.ts'],
        }, null, 2),
        'app/src/main.ts': `
import { Shared } from '../../lib/src/index';
export function useShared(): string {
    return new Shared().run();
}
`,
    }, analyzer);
    try {
        const libConfigPath = path.join(fixture.root, 'lib/tsconfig.json');
        emitConfiguredProject(libConfigPath);
        await fixture.context.indexCodebase(fixture.root);

        fs.writeFileSync(
            path.join(fixture.root, 'lib/src/index.ts'),
            `export class Shared { run(): number { return 2; } }\n`,
        );
        const sourceDelta = await fixture.context.reindexByChange(fixture.root);
        assert.equal(sourceDelta.changedFiles.includes('lib/src/index.ts'), true);
        assert.ok(analyzer.lastEvidence);
        assert.equal(analyzer.lastEvidence.affectedSourceFiles?.has('app/src/main.ts'), true);
        // The dependent resolves through lib's declaration output, which a full
        // index of this tree would also read; the equivalence harness checks it.
        assert.equal((analyzer.lastEvidence.claimsByFile.get('app/src/main.ts')?.length ?? 0) > 0, true);

        emitConfiguredProject(libConfigPath);
        const outputDelta = await fixture.context.reindexByChange(fixture.root);
        assert.equal(outputDelta.changedFiles.includes('lib/dist/index.d.ts'), true);
        assert.ok(analyzer.lastEvidence);
        assert.equal(analyzer.lastEvidence.affectedSourceFiles?.has('app/src/main.ts'), true);
        assert.equal((analyzer.lastEvidence.claimsByFile.get('app/src/main.ts')?.length ?? 0) > 0, true);

        fs.writeFileSync(libConfigPath, libConfig({ declarationMap: true }));
        const controlDelta = await fixture.context.reindexByChange(fixture.root);
        assert.equal(controlDelta.changedFiles.includes('lib/tsconfig.json'), true);
        assert.ok(analyzer.lastEvidence);
        assert.equal(analyzer.lastEvidence.affectedSourceFiles?.has('app/src/main.ts'), true);
    } finally {
        await fixture.close();
    }
});

test('TypeScript files outside configured projects use a deterministic inferred-project identity', async () => {
    const fixture = await createFixture({
        'src/app.ts': `
export function helper(): number { return 1; }
export function run(): number { return helper(); }
`,
    });
    try {
        await fixture.context.indexCodebase(fixture.root);
        const state = await readNavigation(fixture.context, fixture.root);
        const calls = callTargets(state.relationships.records, state.registry.symbolsByInstanceId);
        assert.equal(calls.some(({ source, target }) => (
            source.qualifiedName === 'run' && target.qualifiedName === 'helper'
        )), true);
        const claims = state.relationships.analysisByFile.get('src/app.ts')?.resolutionClaims ?? [];
        assert.equal(
            claims.some((claim) => claim.environmentConfigId.startsWith(`typescript:${ts.version}:inferred:`)),
            true,
        );
    } finally {
        await fixture.close();
    }
});

test('TypeScript LanguageService sessions obey the configured LRU bound and dispose with Context', async () => {
    const analyzer = new TypeScriptSemanticProjectAnalyzer(2);
    const fixture = await createFixture({
        'a/tsconfig.json': tsconfig(),
        'a/src/a.ts': 'export function a(): number { return 1; }\n',
        'b/tsconfig.json': tsconfig(),
        'b/src/b.ts': 'export function b(): number { return 2; }\n',
        'c/tsconfig.json': tsconfig(),
        'c/src/c.ts': 'export function c(): number { return 3; }\n',
    }, analyzer);
    try {
        await fixture.context.indexCodebase(fixture.root);
        const stats = analyzer.getSessionStats();
        assert.equal(stats.max, 2);
        assert.equal(stats.active <= 2, true);
    } finally {
        await fixture.close();
    }
    assert.equal(analyzer.getSessionStats().active, 0);
});

test('TypeScript LanguageService sessions are released once analysis goes idle', async () => {
    const analyzer = new TypeScriptSemanticProjectAnalyzer(2, undefined, 20);
    const fixture = await createFixture({
        'tsconfig.json': tsconfig(),
        'src/a.ts': 'export function a(): number { return 1; }\n',
    }, analyzer);
    const analyze = analyzer.analyze.bind(analyzer);
    let activeAfterAnalysis = 0;
    analyzer.analyze = async (input) => {
        const evidence = await analyze(input);
        activeAfterAnalysis = analyzer.getSessionStats().active;
        return evidence;
    };
    try {
        await fixture.context.indexCodebase(fixture.root);
        assert.equal(activeAfterAnalysis, 1);
        await new Promise((resolve) => setTimeout(resolve, 60));
        assert.equal(analyzer.getSessionStats().active, 0);
    } finally {
        await fixture.close();
    }
});
