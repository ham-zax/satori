import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { TypeScriptSemanticProjectAnalyzer } from '../relationships/typescript-semantic-analyzer';
import type { Context } from '../core/context';
import type { ResolutionProjectAnalyzer } from '../relationships/resolution';
import {
    createFixture,
    emitConfiguredProject,
} from './typescript-semantic-publication.test.helpers';

for (const initialConfig of [false, true]) {
    test(`freshness comparisons observe current controls with initial tsconfig=${initialConfig}`, async () => {
        const fixture = await createFixture({
            'satori.toml': '[index]\nprofile = "minimal"\n',
            'package.json': '{"name":"fixture"}\n',
            'main.ts': 'export const value = 1;\n',
            ...(initialConfig ? { 'tsconfig.json': '{"include":["*.ts"]}\n' } : {}),
        });
        try {
            await fixture.context.indexCodebase(fixture.root);
            const publication = fixture.context.getCurrentPublication(fixture.root);
            assert.ok(publication);
            assert.equal(publication.publication.policy.supportedExtensions.includes('.json'), false);
            const comparisons = async () => [
                await fixture.context.compareSourcePathsToFreshnessCheckpoint(fixture.root, ['package.json']),
                await fixture.context.compareAllSourceToFreshnessCheckpoint(fixture.root),
                await fixture.context.compareSourceObservationToFreshnessCheckpoint(fixture.root),
            ];
            assert.deepEqual(await comparisons(), Array(3).fill({ status: 'matches' }));

            fs.writeFileSync(path.join(fixture.root, 'tsconfig.json'), '{"include":["*.ts"],"compilerOptions":{"strict":true}}\n');
            assert.deepEqual(
                await fixture.context.compareSourcePathsToFreshnessCheckpoint(fixture.root, ['tsconfig.json']),
                { status: 'differs' },
            );
            assert.deepEqual(await fixture.context.compareAllSourceToFreshnessCheckpoint(fixture.root), { status: 'differs', changedPaths: ['tsconfig.json'] });
            assert.deepEqual(await fixture.context.compareSourceObservationToFreshnessCheckpoint(fixture.root), { status: 'differs', changedPaths: ['tsconfig.json'] });
            fs.writeFileSync(path.join(fixture.root, 'package.json'), '{"name":"changed-fixture"}\n');
            assert.deepEqual(await comparisons(), [
                { status: 'differs' },
                { status: 'differs', changedPaths: ['package.json', 'tsconfig.json'] },
                { status: 'differs', changedPaths: ['package.json', 'tsconfig.json'] },
            ]);
        } finally {
            await fixture.close();
        }
    });
}

test('freshness comparisons report unavailable when source control discovery throws', async () => {
    const fixture = await createFixture({
        'satori.toml': '[index]\nprofile = "minimal"\n',
        'package.json': '{"name":"fixture"}\n',
        'main.ts': 'export const value = 1;\n',
    });
    try {
        await fixture.context.indexCodebase(fixture.root);
        fs.writeFileSync(path.join(fixture.root, 'pnpm-workspace.yaml'), 'packages: 42\n');
        assert.deepEqual(
            await fixture.context.compareSourcePathsToFreshnessCheckpoint(fixture.root, ['main.ts']),
            { status: 'unavailable' },
        );
        assert.deepEqual(await fixture.context.compareAllSourceToFreshnessCheckpoint(fixture.root), { status: 'unavailable' });
        assert.deepEqual(await fixture.context.compareSourceObservationToFreshnessCheckpoint(fixture.root), { status: 'unavailable' });
    } finally {
        await fixture.close();
    }
});

test('exact-path freshness returns unavailable when publication switches between checkpoint inspection and source resolution', async () => {
    const fixture = await createFixture({
        'satori.toml': '[index]\nprofile = "minimal"\n',
        'package.json': '{"name":"fixture"}\n',
        'main.ts': 'export const value = 1;\n',
    });
    try {
        await fixture.context.indexCodebase(fixture.root);
        const firstPublication = fixture.context.getCurrentPublication(fixture.root);
        assert.ok(firstPublication);
        fs.writeFileSync(path.join(fixture.root, 'main.ts'), 'export const value = 2;\n');
        await fixture.context.reindexByChange(fixture.root);
        const secondPublication = fixture.context.getCurrentPublication(fixture.root);
        assert.ok(secondPublication);
        assert.notEqual(secondPublication.id, firstPublication.id);
        const secondCheckpoint = fixture.context.getPublicationSourceCheckpoint(secondPublication);
        assert.ok(secondCheckpoint);

        // Deterministically switch the current publication between
        // inspectSourceFreshnessCheckpoint (which pins the first publication)
        // and the argument-free getPublicationSource re-resolution inside
        // compareSourcePathsToFreshnessCheckpoint. The getCurrent queue feeds
        // the inspection (and, for ABA, the final re-check) while the patched
        // resolver always returns the second publication's source.
        type PublicationRefOf = NonNullable<ReturnType<Context['getCurrentPublication']>>;
        const privateContext = fixture.context as unknown as {
            getPublicationSource?: (root: string) => { ref: PublicationRefOf; checkpoint: NonNullable<ReturnType<Context['getPublicationSourceCheckpoint']>> } | null;
            publicationStore: { getCurrent: (root: string) => PublicationRefOf | null };
        };
        const originalGetCurrent = privateContext.publicationStore.getCurrent.bind(privateContext.publicationStore);
        let currentQueue: PublicationRefOf[] = [];
        privateContext.publicationStore.getCurrent = (root: string) => currentQueue.shift() ?? originalGetCurrent(root);
        privateContext.getPublicationSource = () => ({ ref: secondPublication, checkpoint: secondCheckpoint });
        try {
            // P1 -> P2: the file differs from both checkpoints. The slow path
            // returns unavailable on the publication mismatch; the fast path
            // must not return differs proven against P2.
            fs.writeFileSync(path.join(fixture.root, 'main.ts'), 'export const value = 3;\n');
            currentQueue = [firstPublication];
            assert.deepEqual(
                await fixture.context.compareSourcePathsToFreshnessCheckpoint(fixture.root, ['main.ts']),
                { status: 'unavailable' },
            );
            // ABA P1 -> P2 -> P1: the file matches P2 but differs from the
            // pinned P1 checkpoint. The fast path must not return matches
            // proven against P2.
            fs.writeFileSync(path.join(fixture.root, 'main.ts'), 'export const value = 2;\n');
            currentQueue = [firstPublication, firstPublication];
            assert.deepEqual(
                await fixture.context.compareSourcePathsToFreshnessCheckpoint(fixture.root, ['main.ts']),
                { status: 'unavailable' },
            );
        } finally {
            delete privateContext.getPublicationSource;
            privateContext.publicationStore.getCurrent = originalGetCurrent;
        }
    } finally {
        await fixture.close();
    }
});

class CountingControlAnalyzer extends TypeScriptSemanticProjectAnalyzer {
    controlCalls = 0;

    override async getSourceControlFiles(input: Parameters<TypeScriptSemanticProjectAnalyzer['getSourceControlFiles']>[0]) {
        this.controlCalls += 1;
        return super.getSourceControlFiles(input);
    }

    override async getSourceControlFilesForLanguages(input: Parameters<TypeScriptSemanticProjectAnalyzer['getSourceControlFilesForLanguages']>[0]) {
        this.controlCalls += 1;
        return super.getSourceControlFilesForLanguages(input);
    }
}

test('exact-path freshness prequel skips resolution control discovery for observable sources and falls back for controls', async () => {
    const analyzer = new CountingControlAnalyzer();
    const fixture = await createFixture({
        'satori.toml': '[index]\nprofile = "minimal"\n',
        'package.json': '{"name":"fixture"}\n',
        'tsconfig.json': '{"include":["*.ts"]}\n',
        'main.ts': 'export const value = 1;\n',
        '.gitignore': 'ignored.ts\ndist/\n',
    }, analyzer);
    try {
        await fixture.context.indexCodebase(fixture.root);
        const compare = (paths: readonly string[]) => fixture.context.compareSourcePathsToFreshnessCheckpoint(fixture.root, paths);

        analyzer.controlCalls = 0;
        assert.deepEqual(await compare(['main.ts']), { status: 'matches' });
        assert.equal(analyzer.controlCalls, 0, 'an unchanged observable source needs no resolution control discovery');

        fs.writeFileSync(path.join(fixture.root, 'main.ts'), 'export const value = 2;\n');
        assert.deepEqual(await compare(['main.ts']), { status: 'differs' });
        assert.equal(analyzer.controlCalls, 0, 'a changed observable source differs without resolution control discovery');

        analyzer.controlCalls = 0;
        fs.writeFileSync(path.join(fixture.root, 'tsconfig.json'), '{"include":["*.ts"],"compilerOptions":{"strict":true}}\n');
        assert.deepEqual(await compare(['tsconfig.json']), { status: 'differs' });
        assert.ok(analyzer.controlCalls >= 1, 'a modified tsconfig falls back to full control discovery');

        analyzer.controlCalls = 0;
        fs.writeFileSync(path.join(fixture.root, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n');
        assert.deepEqual(await compare(['pnpm-lock.yaml']), { status: 'differs' });
        assert.ok(analyzer.controlCalls >= 1, 'a newly created lockfile falls back to full control discovery');

        // An ignored path that no control discovery lists stays invisible to
        // the checkpoint (matches), but the prequel cannot prove that locally:
        // it must still fall back to full discovery for the exact-path result.
        analyzer.controlCalls = 0;
        fs.writeFileSync(path.join(fixture.root, 'ignored.ts'), 'export const ignored = 1;\n');
        assert.deepEqual(await compare(['ignored.ts']), { status: 'matches' });
        assert.ok(analyzer.controlCalls >= 1, 'a newly created ignored path falls back to full control discovery');

        analyzer.controlCalls = 0;
        fs.mkdirSync(path.join(fixture.root, 'dist'), { recursive: true });
        fs.writeFileSync(path.join(fixture.root, 'dist/index.d.ts'), 'export declare const index: number;\n');
        assert.deepEqual(await compare(['dist/index.d.ts']), { status: 'matches' });
        assert.ok(analyzer.controlCalls >= 1, 'a newly created ignored declaration output falls back to full control discovery');

        analyzer.controlCalls = 0;
        fs.writeFileSync(path.join(fixture.root, 'pnpm-workspace.yaml'), 'packages: 42\n');
        assert.deepEqual(await compare(['main.ts']), { status: 'unavailable' });
        assert.equal(analyzer.controlCalls, 0, 'malformed package ownership is unavailable before resolution discovery');
    } finally {
        await analyzer.dispose();
        await fixture.close();
    }
});

test('exact-path freshness prequel falls back for a newly created tsconfig', async () => {
    const analyzer = new CountingControlAnalyzer();
    const fixture = await createFixture({
        'satori.toml': '[index]\nprofile = "minimal"\n',
        'package.json': '{"name":"fixture"}\n',
        'main.ts': 'export const value = 1;\n',
    }, analyzer);
    try {
        await fixture.context.indexCodebase(fixture.root);
        analyzer.controlCalls = 0;
        fs.writeFileSync(path.join(fixture.root, 'tsconfig.json'), '{"include":["*.ts"]}\n');
        assert.deepEqual(
            await fixture.context.compareSourcePathsToFreshnessCheckpoint(fixture.root, ['tsconfig.json']),
            { status: 'differs' },
        );
        assert.ok(analyzer.controlCalls >= 1, 'a newly created tsconfig falls back to full control discovery');
    } finally {
        await analyzer.dispose();
        await fixture.close();
    }
});

test('exact-path freshness prequel falls back for a modified referenced declaration output', async () => {
    const analyzer = new CountingControlAnalyzer();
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
    const fixture = await createFixture({
        '.gitignore': 'lib/dist/\n',
        'lib/tsconfig.json': JSON.stringify({
            compilerOptions: sharedCompilerOptions,
            include: ['src/**/*.ts'],
        }, null, 2),
        'lib/src/index.ts': 'export class Shared { run(): string { return \'v1\'; } }\n',
        'app/tsconfig.json': JSON.stringify({
            compilerOptions: sharedCompilerOptions,
            references: [{ path: '../lib' }],
            include: ['src/**/*.ts'],
        }, null, 2),
        'app/src/main.ts': 'import { Shared } from \'../../lib/src/index\';\nexport function useShared(): string { return new Shared().run(); }\n',
    }, analyzer);
    try {
        emitConfiguredProject(path.join(fixture.root, 'lib/tsconfig.json'));
        await fixture.context.indexCodebase(fixture.root);
        analyzer.controlCalls = 0;
        assert.deepEqual(
            await fixture.context.compareSourcePathsToFreshnessCheckpoint(fixture.root, ['lib/dist/index.d.ts']),
            { status: 'matches' },
        );
        assert.ok(analyzer.controlCalls >= 1, 'an ignored declaration output falls back to full control discovery');
        analyzer.controlCalls = 0;
        fs.writeFileSync(
            path.join(fixture.root, 'lib/dist/index.d.ts'),
            'export declare class Shared { run(): number; }\n',
        );
        assert.deepEqual(
            await fixture.context.compareSourcePathsToFreshnessCheckpoint(fixture.root, ['lib/dist/index.d.ts']),
            { status: 'differs' },
        );
        assert.ok(analyzer.controlCalls >= 1, 'a modified referenced declaration output falls back to full control discovery');
    } finally {
        await analyzer.dispose();
        await fixture.close();
    }
});

test('exact-path freshness prequel stays exact when resolution control discovery would fail', async (t) => {
    t.mock.method(console, 'warn', () => undefined);
    const fixture = await createFixture({
        'satori.toml': '[index]\nprofile = "minimal"\n',
        'package.json': '{"name":"fixture"}\n',
        'main.ts': 'export const value = 1;\n',
    });
    try {
        await fixture.context.indexCodebase(fixture.root);
        const failingAnalyzer: ResolutionProjectAnalyzer = {
            supportsLanguage: () => true,
            analyze: async () => { throw new Error('discovery must not analyze sources'); },
            getSourceControlFiles: async () => { throw new Error('resolution control discovery failed'); },
        };
        (fixture.context as unknown as { resolutionAnalyzer: ResolutionProjectAnalyzer }).resolutionAnalyzer = failingAnalyzer;
        // An ordinary observable source is decided without consulting the
        // failing analyzer; a control candidate still needs it and is unavailable.
        assert.deepEqual(
            await fixture.context.compareSourcePathsToFreshnessCheckpoint(fixture.root, ['main.ts']),
            { status: 'matches' },
        );
        fs.writeFileSync(path.join(fixture.root, 'tsconfig.json'), '{"include":["*.ts"]}\n');
        assert.deepEqual(
            await fixture.context.compareSourcePathsToFreshnessCheckpoint(fixture.root, ['tsconfig.json']),
            { status: 'unavailable' },
        );
    } finally {
        await fixture.close();
    }
});
