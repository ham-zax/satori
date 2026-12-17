import { NavigationPackWriter } from '../symbols/navigation-pack';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import * as ts from '../semantic/typescript-api';
import { Worker } from 'node:worker_threads';
import { LazyTypeScriptSemanticProjectAnalyzer } from '../relationships/lazy-typescript-semantic-analyzer';
import { indexForks } from '../navigation/query-index';

import { Context } from '../core/context';
import { Embedding, EMBEDDING_NORMALIZATION_POLICY_VERSION } from '../embedding';
import { TypeScriptSemanticProjectAnalyzer } from '../relationships/typescript-semantic-analyzer';
import type {
    ResolutionProjectAnalyzer,
    ResolutionProjectEvidence,
    ResolutionProjectInput,
} from '../relationships/resolution';
import {
    readRelationshipSidecar,
    readSymbolRegistrySidecar,
    type RelationshipRecord,
    type SymbolRecord,
} from '../symbols';
import { NativeVectorDatabase } from '../vectordb/native-vectordb';

class FixtureEmbedding extends Embedding {
    protected maxTokens = 8192;
    getDimension() { return 4; }
    getProvider() { return 'fixture'; }
    getIdentity() {
        return {
            provider: 'fixture',
            model: 'fixture',
            dimension: 4,
            artifactDigest: null,
            normalizationPolicy: EMBEDDING_NORMALIZATION_POLICY_VERSION,
        };
    }
    async detectDimension() { return 4; }
    async embedQuery() { return { vector: [1, 0, 0, 0], dimension: 4 }; }
    async embedDocuments(texts: string[]) { return Promise.all(texts.map(() => this.embedQuery())); }
}

async function createFixture(
    files: Readonly<Record<string, string>>,
    resolutionAnalyzer?: ResolutionProjectAnalyzer,
) {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-ts-semantic-publication-'));
    const root = path.join(tempRoot, 'repo');
    fs.mkdirSync(root, { recursive: true });
    for (const [relativePath, source] of Object.entries(files)) {
        const absolutePath = path.join(root, relativePath);
        fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
        fs.writeFileSync(absolutePath, source);
    }
    const database = new NativeVectorDatabase({ databasePath: path.join(tempRoot, 'vectors') });
    const context = new Context({
        embedding: new FixtureEmbedding(),
        vectorDatabase: database,
        semanticAnalyzer: {
            supportsLanguage: () => false,
            analyze: async (input) => ({ language: input.language, occurrencesByFile: new Map() }),
        },
        ...(resolutionAnalyzer ? { resolutionAnalyzer } : {}),
    });
    return {
        root,
        context,
        database,
        async close() {
            await context.dispose();
            await database.close();
            fs.rmSync(tempRoot, { recursive: true, force: true });
        },
    };
}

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

async function readNavigation(context: Context, root: string) {
    const current = context.getCurrentPublication(root);
    assert.ok(current);
    const navigation = context.getPublicationNavigationAddress(current);
    assert.ok(navigation);
    const registry = await readSymbolRegistrySidecar({
        normalizedRootPath: root,
        ...navigation,
    });
    assert.equal(registry.status, 'ok');
    if (registry.status !== 'ok') throw new Error('Missing symbol registry');
    const relationships = await readRelationshipSidecar({
        normalizedRootPath: root,
        ...navigation,
    });
    assert.equal(relationships.status, 'ok');
    if (relationships.status !== 'ok') throw new Error('Missing relationship sidecar');
    return { current, navigation, registry: registry.registry, relationships };
}

function callTargets(
    records: readonly RelationshipRecord[],
    symbolsByInstanceId: ReadonlyMap<string, SymbolRecord>,
): Array<{ source: SymbolRecord; target: SymbolRecord; record: RelationshipRecord }> {
    const calls: Array<{ source: SymbolRecord; target: SymbolRecord; record: RelationshipRecord }> = [];
    for (const record of records) {
        if (record.type !== 'CALLS' || !record.sourceInstanceId || !record.targetInstanceId) continue;
        const source = symbolsByInstanceId.get(record.sourceInstanceId);
        const target = symbolsByInstanceId.get(record.targetInstanceId);
        if (source && target) calls.push({ source, target, record });
    }
    return calls;
}

function tsconfig(extraCompilerOptions: Record<string, unknown> = {}): string {
    return JSON.stringify({
        compilerOptions: {
            target: 'ES2022',
            module: 'NodeNext',
            moduleResolution: 'NodeNext',
            strict: true,
            ...extraCompilerOptions,
        },
        include: ['src/**/*.ts'],
    }, null, 2);
}

function emitConfiguredProject(configPath: string): void {
    const api = new ts.API({ runExternalCode: false });
    try {
        const read = api.readConfigFile(configPath);
        assert.equal(read.error, undefined);
        const parsed = api.parseConfigFile(configPath);
        const program = api.createProgram(parsed.fileNames, parsed.options, { projectReferences: parsed.projectReferences });
        try {
            const emitted = program.getDeclarationEmit(parsed.fileNames);
            assert.equal(emitted.emitSkipped, false);
            for (const [fileName, file] of emitted.outputFiles) {
                fs.mkdirSync(path.dirname(fileName), { recursive: true });
                fs.writeFileSync(fileName, file.text);
            }
        } finally { program.dispose(); }
    } finally { api.close(); }
}

class CapturingTypeScriptSemanticProjectAnalyzer extends TypeScriptSemanticProjectAnalyzer {
    lastEvidence?: ResolutionProjectEvidence;

    override async analyze(input: ResolutionProjectInput): Promise<ResolutionProjectEvidence> {
        const evidence = await super.analyze(input);
        this.lastEvidence = evidence;
        return evidence;
    }
}

for (const failure of ['project throw', 'worker death'] as const) {
    test(`an isolated TypeScript ${failure} publishes degraded coverage after worker cleanup`, { timeout: 60_000 }, async () => {
        const analyzer = new LazyTypeScriptSemanticProjectAnalyzer();
        const original = Worker.prototype.postMessage;
        const jobs: Worker[] = [];
        Worker.prototype.postMessage = function (message, ...args) {
            if (message.method === 'analyze' && message.input?.language === 'typescript') {
                jobs.push(this);
                if (failure === 'worker death') void this.terminate();
                else {
                    // Inject the response a throwing project job sends, at the
                    // real worker request boundary; cleanup must still await exit.
                    this.emit('message', { id: message.id, ok: false, error: 'injected project job throw' });
                }
                return;
            }
            return original.call(this, message, ...args);
        };
        const fixture = await createFixture({
            'tsconfig.json': tsconfig(),
            'src/run.ts': 'export function target() { return 1; }\nexport function run() { return target(); }\n',
            'helper.py': 'def helper():\n    return 1\n\ndef run():\n    return helper()\n',
        }, analyzer);
        try {
            const result = await fixture.context.indexCodebase(fixture.root);
            assert.equal(result.status, 'completed');
            assert.equal(result.publication.status, 'activated');
            const state = await readNavigation(fixture.context, fixture.root);
            const coverage = state.relationships.manifest.providerCoverage.find((entry) => entry.providerId === 'satori-typescript-compiler');
            assert.ok(coverage);
            assert.equal(coverage.status, 'unavailable');
            assert.equal(coverage.failureReason, 'provider_failure');
            assert.match(coverage.failureMessage ?? '', failure === 'worker death' ? /TypeScript resolution worker exited/ : /injected project job throw/);
            assert.equal(coverage.sourceFileCount, 1);
            assert.equal(coverage.analyzedSourceFileCount, 0);
            assert.ok(state.registry.symbols.some((symbol) => symbol.name === 'target'));
            const calls = callTargets(state.relationships.records, state.registry.symbolsByInstanceId);
            assert.ok(calls.some(({ source, target }) => source.file === 'helper.py' && target.file === 'helper.py'), 'other-language call evidence must remain published');
            assert.ok(!calls.some(({ source }) => source.file === 'src/run.ts'));
            assert.ok(jobs.length > 0);
            assert.ok(jobs.every((worker) => worker.threadId === -1));
            const inner = await (analyzer as unknown as {
                analyzerPromise: Promise<{ shards: { worker?: Worker }[]; activeJobs: Set<unknown> }>;
            }).analyzerPromise;
            assert.equal(inner.activeJobs.size, 0);
            assert.ok(inner.shards.every((shard) => shard.worker === undefined), 'coverage recovery must not restart a worker');
        } finally {
            Worker.prototype.postMessage = original;
            await fixture.close();
        }
    });
}

test('cancelling an isolated TypeScript project job drains indexing without publication', { timeout: 60_000 }, async () => {
    const analyzer = new LazyTypeScriptSemanticProjectAnalyzer();
    const original = Worker.prototype.postMessage;
    let started!: (worker: Worker) => void;
    const jobStarted = new Promise<Worker>((resolve) => { started = resolve; });
    Worker.prototype.postMessage = function (message, ...args) {
        if (message.method === 'analyze' && message.input?.language === 'typescript') {
            started(this);
            return;
        }
        return original.call(this, message, ...args);
    };
    const fixture = await createFixture({
        'tsconfig.json': tsconfig(),
        'src/run.ts': 'export function run() { return 1; }\n',
    }, analyzer);
    try {
        const rejection = assert.rejects(fixture.context.indexCodebase(fixture.root), /disposed/);
        const worker = await jobStarted;
        await analyzer.dispose();
        await rejection;
        assert.equal(worker.threadId, -1);
        assert.equal(fixture.context.getCurrentPublication(fixture.root) ?? null, null);
    } finally {
        Worker.prototype.postMessage = original;
        await fixture.close();
    }
});

test('late TypeScript resolution failure preserves a searchable Publication with unavailable call-graph coverage', async () => {
    const failingAnalyzer: ResolutionProjectAnalyzer = {
        supportsLanguage: (language) => language === 'typescript',
        getProviderMetadata: () => ({
            providerId: 'satori-typescript-compiler',
            providerVersion: 'ts-compiler-v7',
        }),
        analyze: async () => {
            throw new Error('fixture compiler crashed after vector finalization');
        },
    };
    const fixture = await createFixture({
        'tsconfig.json': tsconfig(),
        'src/run.ts': `
export function target(): string { return 'ok'; }
export function run(): string { return target(); }
`,
    }, failingAnalyzer);

    try {
        const result = await fixture.context.indexCodebase(fixture.root);
        assert.equal(result.status, 'completed');
        assert.equal(result.publication.status, 'activated');

        const state = await readNavigation(fixture.context, fixture.root);
        assert.equal(state.current.publication.status, 'complete');
        assert.equal(
            state.relationships.records.some((record) => record.type === 'CALLS'),
            false,
        );
        const coverage = state.relationships.manifest.providerCoverage.find(
            (entry) => entry.providerId === 'satori-typescript-compiler',
        );
        assert.ok(coverage);
        assert.equal(coverage.status, 'unavailable');
        assert.equal(coverage.failureReason, 'provider_failure');
        assert.match(coverage.failureMessage ?? '', /fixture compiler crashed/);
        assert.equal(coverage.sourceFileCount, 1);
        assert.equal(coverage.analyzedSourceFileCount, 0);
    } finally {
        await fixture.close();
    }
});

test('TypeScript semantic resource limits degrade call-graph coverage without failing searchable publication', async () => {
    const analyzer = new TypeScriptSemanticProjectAnalyzer(1, {
        maxFileBytes: 128,
        maxProjectBytes: 256,
    });
    const fixture = await createFixture({
        'tsconfig.json': tsconfig(),
        'src/oversized.ts': `
export function target(): string { return 'ok'; }
export function run(): string {
    const padding = '${'x'.repeat(256)}';
    return padding ? target() : '';
}
`,
    }, analyzer);

    try {
        const result = await fixture.context.indexCodebase(fixture.root);
        assert.equal(result.status, 'completed');
        assert.equal(result.publication.status, 'activated');

        const state = await readNavigation(fixture.context, fixture.root);
        const coverage = state.relationships.manifest.providerCoverage.find(
            (entry) => entry.providerId === 'satori-typescript-compiler',
        );
        assert.ok(coverage);
        assert.equal(coverage.status, 'unavailable');
        assert.equal(coverage.failureReason, 'resource_limit');
        assert.match(coverage.failureMessage ?? '', /per-file budget/);
        assert.equal(coverage.analyzedSourceFileCount, 0);
        assert.equal(
            state.relationships.records.some((record) => record.type === 'CALLS'),
            false,
        );
    } finally {
        await fixture.close();
        await analyzer.dispose();
    }
});

test('oversized JSON refuses semantic claims while preserving searchable publication', async () => {
    const analyzer = new TypeScriptSemanticProjectAnalyzer(1, { maxFileBytes: 512, maxProjectBytes: 1024 });
    const fixture = await createFixture({
        'tsconfig.json': tsconfig({ resolveJsonModule: true, noLib: true, types: [] }),
        'src/data.json': JSON.stringify({ value: 'x'.repeat(2 * 1024 * 1024) }),
        'src/main.ts': "import data from './data.json'; export function target() { return data.value; } export function run() { return target(); }",
    }, analyzer);
    try {
        const result = await fixture.context.indexCodebase(fixture.root);
        assert.equal(result.status, 'completed');
        assert.equal(result.publication.status, 'activated');
        const state = await readNavigation(fixture.context, fixture.root);
        const coverage = state.relationships.manifest.providerCoverage.find(entry => entry.providerId === 'satori-typescript-compiler');
        assert.ok(coverage);
        assert.equal(coverage.status, 'unavailable');
        assert.equal(coverage.failureReason, 'resource_limit');
        assert.match(coverage.failureMessage ?? '', /data\.json.*native-read budget/);
        assert.equal(coverage.analyzedSourceFileCount, 0);
        assert.equal(state.relationships.records.some(record => record.type === 'CALLS'), false);
        assert.ok(state.registry.symbols.some(symbol => symbol.name === 'target'));
    } finally {
        await fixture.close();
        await analyzer.dispose();
    }
});

test('TypeScript semantic project byte limits degrade call-graph coverage without failing searchable publication', async () => {
    const analyzer = new TypeScriptSemanticProjectAnalyzer(1, {
        maxFileBytes: 512,
        maxProjectBytes: 300,
    });
    const fixture = await createFixture({
        'tsconfig.json': tsconfig(),
        'src/one.ts': `
export const one = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
`,
        'src/two.ts': `
export const two = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
`,
    }, analyzer);

    try {
        const result = await fixture.context.indexCodebase(fixture.root);
        assert.equal(result.status, 'completed');
        assert.equal(result.publication.status, 'activated');

        const state = await readNavigation(fixture.context, fixture.root);
        const coverage = state.relationships.manifest.providerCoverage.find(
            (entry) => entry.providerId === 'satori-typescript-compiler',
        );
        assert.ok(coverage);
        assert.equal(coverage.status, 'unavailable');
        assert.equal(coverage.failureReason, 'resource_limit');
        assert.match(coverage.failureMessage ?? '', /project budget/);
        assert.equal(coverage.sourceFileCount, 2);
        assert.equal(coverage.analyzedSourceFileCount, 0);
    } finally {
        await fixture.close();
        await analyzer.dispose();
    }
});

test('production indexing publishes proof-backed TypeScript CALLS and abstains on open-world interface dispatch', async () => {
    const fixture = await createFixture({
        'tsconfig.json': tsconfig(),
        'src/cases.ts': `
export class Worker {
    request(): string { return 'worker'; }
}
export class Decoy {
    request(count: number): string { return String(count); }
}
export class FieldService {
    worker: Worker = new Worker();
    run(): string { return this.worker.request(); }
}
export class ParamService {
    constructor(public worker: Worker) {}
    run(): string { return this.worker.request(); }
}
export class AssignedService {
    worker: Worker;
    constructor(worker: Worker) { this.worker = worker; }
    run(): string { return this.worker.request(); }
}
const baseWorker = new Worker();
const aliasWorker = baseWorker;
export function aliasCall(): string { return aliasWorker.request(); }

export interface WorkerLike {
    request(): string;
}
export function interfaceCall(worker: WorkerLike): string {
    return worker.request();
}
`,
    });
    try {
        await fixture.context.indexCodebase(fixture.root);
        const state = await readNavigation(fixture.context, fixture.root);
        const calls = callTargets(state.relationships.records, state.registry.symbolsByInstanceId);
        const workerCalls = calls.filter(({ target }) => target.qualifiedName === 'Worker.request');
        assert.deepEqual(
            workerCalls.map(({ source }) => source.qualifiedName).sort(),
            ['AssignedService.run', 'FieldService.run', 'ParamService.run', 'aliasCall'],
        );
        assert.equal(calls.some(({ target }) => target.qualifiedName === 'Decoy.request'), false);
        assert.equal(calls.some(({ source }) => source.qualifiedName === 'interfaceCall'), false);
        for (const { record } of workerCalls) {
            assert.equal(record.resolutionAuthority === 'direct_binding' || record.resolutionAuthority === 'origin_flow', true);
        }

        const claims = state.relationships.analysisByFile.get('src/cases.ts')?.resolutionClaims ?? [];
        assert.equal(claims.some((claim) => claim.providerId === 'satori-typescript-compiler'), true);
        assert.equal(
            claims.some((claim) => claim.environmentConfigId.startsWith(`typescript:${ts.version}:configured:`)),
            true,
        );
        const interfaceClaim = claims.find((claim) => (
            claim.callSpan
            && claim.decision !== 'resolved'
            && claim.proofSteps.some((step) => step.subject === 'worker.request')
        ));
        assert.ok(interfaceClaim);

        const checkpoint = fixture.context.getPublicationSourceCheckpoint(state.current);
        assert.ok(checkpoint);
        assert.equal(checkpoint.fileHashes.some(([file]) => file === 'tsconfig.json'), true);
        assert.equal(state.registry.manifest.files.some((file) => file.path === 'tsconfig.json'), false);
    } finally {
        await fixture.close();
    }
});

test('production indexing resolves same-class TypeScript this-member calls', async () => {
    const fixture = await createFixture({
        'tsconfig.json': tsconfig(),
        'src/client.ts': `
export class Client {
    request(): void {
        this.cancelDecision();
        this.pump();
    }

    private cancelDecision(): void {}
    private pump(): void {}
}
`,
    });
    try {
        await fixture.context.indexCodebase(fixture.root);
        const state = await readNavigation(fixture.context, fixture.root);
        const claims = state.relationships.analysisByFile.get('src/client.ts')?.resolutionClaims ?? [];
        const byCallee = new Map(claims.map((claim) => [claim.observation.calleeText, claim]));

        for (const calleeText of ['this.cancelDecision', 'this.pump']) {
            const claim = byCallee.get(calleeText);
            assert.ok(claim, calleeText);
            assert.equal(claim.decision, 'resolved', calleeText);
            assert.equal(claim.relationshipType, 'CALLS', calleeText);
            assert.equal(claim.resolutionAuthority, 'direct_binding', calleeText);
        }
    } finally {
        await fixture.close();
    }
});

for (const registration of [
    { name: 'named registration callback', expression: 'scenario', owner: 'scenario() callback' },
    { name: 'anonymous callback without a stable registration', expression: '(choose ? scenario : otherScenario)', owner: undefined },
]) {
test(`production indexing preserves exact TypeScript targets for ${registration.name}`, async () => {
    const fixture = await createFixture({
        'tsconfig.json': tsconfig(),
        'src/worker.ts': `
export class Worker {
    request(): string { return 'worker'; }
}
`,
        'src/cases.test.ts': `
import { Worker } from './worker';

declare function scenario(callback: () => void): void;
declare function otherScenario(callback: () => void): void;
declare const choose: boolean;

${registration.expression}(() => {
    const client = new Worker();
    client.request();
});
`,
    });
    try {
        await fixture.context.indexCodebase(fixture.root);
        const state = await readNavigation(fixture.context, fixture.root);
        const claims = state.relationships.analysisByFile.get('src/cases.test.ts')?.resolutionClaims ?? [];
        const requestClaim = claims.find((claim) => claim.observation.calleeText === 'client.request');

        assert.ok(requestClaim);
        assert.equal(requestClaim.decision, 'resolved');
        assert.equal(requestClaim.relationshipType, registration.owner ? 'CALLS' : 'REFERENCES');
        assert.equal(requestClaim.resolutionAuthority, 'direct_binding');
        if (registration.owner) {
            const caller = state.registry.symbolsByInstanceId.get(requestClaim.sourceInstanceId!);
            assert.equal(caller?.qualifiedName, registration.owner);
            assert.equal(caller?.kind, 'function');
            assert.equal(caller?.span.startLine, 8);
            assert.equal(caller?.span.endLine, 11);
        } else {
            assert.equal(requestClaim.sourceInstanceId, undefined);
        }
        assert.equal(requestClaim.targetSymbol, 'Worker.request');
        assert.equal(typeof requestClaim.targetInstanceId, 'string');

        const calls = callTargets(state.relationships.records, state.registry.symbolsByInstanceId);
        assert.equal(
            calls.some(({ target, record }) => (
                target.qualifiedName === 'Worker.request'
                && record.file === 'src/cases.test.ts'
            )),
            Boolean(registration.owner),
        );
    } finally {
        await fixture.close();
    }
});
}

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
