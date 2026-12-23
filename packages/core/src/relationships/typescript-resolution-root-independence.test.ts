import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { analyzeWithOxc } from '../language-analysis/oxc-adapter';
import { loadTypeScriptConfiguredProject } from '../semantic/typescript-configured-project';
import { SYMBOL_REGISTRY_SCHEMA_VERSION } from '../symbols/contracts';
import { buildSymbolRecordsForFile, buildSymbolRegistry } from '../symbols/registry';
import { restoreResolutionState, retainResolutionState } from './typescript-resolution-retention';
import { mergeTypeScriptShardEvidence } from './typescript-resolution-shards';
import { TypeScriptSemanticProjectAnalyzer } from './typescript-semantic-analyzer';

const COMPILER_OPTIONS = { module: 'commonjs', target: 'ES2022', strict: true, types: [] };

function writeFiles(root: string, files: Record<string, string>): void {
    for (const [relativePath, content] of Object.entries(files)) {
        const full = path.join(root, relativePath);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content, 'utf8');
    }
}

function languageForFile(file: string): 'typescript' | 'javascript' {
    return /\.[cm]?jsx?$/i.test(file) ? 'javascript' : 'typescript';
}

function buildRegistry(root: string, files: readonly string[]) {
    const manifestFiles = [...files].sort().map((file) => {
        const content = fs.readFileSync(path.join(root, file), 'utf8');
        const language = languageForFile(file);
        const hash = createHash('sha256').update(content).digest('hex');
        return {
            path: file,
            hash,
            language,
            content,
        };
    });
    const symbols = manifestFiles.flatMap(({ path: relativePath, language, content, hash }) => buildSymbolRecordsForFile({
        relativePath,
        language,
        content,
        fileHash: hash,
        extractorVersion: 'test-extractor',
        chunks: [],
        extractedSymbols: analyzeWithOxc({ content, language, relativePath }).symbols,
    }));
    return buildSymbolRegistry({
        manifest: {
            schemaVersion: SYMBOL_REGISTRY_SCHEMA_VERSION,
            normalizedRootPath: root,
            rootFingerprint: 'root-fingerprint',
            indexPolicyHash: 'policy-hash',
            languageRouterVersion: 'router-v1',
            extractorVersion: 'test-extractor',
            relationshipVersion: 'relationships-v1',
            builtAt: '2026-12-23T00:00:00.000Z',
            files: manifestFiles.map(({ path: filePath, hash, language }) => ({
                path: filePath,
                hash,
                language,
                symbolCount: symbols.filter((symbol) => symbol.file === filePath).length,
                definitionStatus: 'definitions_present' as const,
            })),
        },
        symbols,
    });
}

function serializeEvidence(evidence: Awaited<ReturnType<TypeScriptSemanticProjectAnalyzer['analyze']>>): string {
    return JSON.stringify({
        language: evidence.language,
        providerId: evidence.providerId,
        providerVersion: evidence.providerVersion,
        environmentConfigId: evidence.environmentConfigId,
        claimsByFile: [...evidence.claimsByFile].sort(([left], [right]) => left.localeCompare(right)),
        moduleTargetsByFile: [...(evidence.moduleTargetsByFile ?? [])]
            .sort(([left], [right]) => left.localeCompare(right))
            .map(([file, targets]) => [file, [...targets].sort(([left], [right]) => left.localeCompare(right))]),
        affectedSourceFiles: [...(evidence.affectedSourceFiles ?? [])].sort(),
        ownedSourceFiles: evidence.ownedSourceFiles ? [...evidence.ownedSourceFiles].sort() : undefined,
        sourceControlFiles: [...(evidence.sourceControlFiles ?? [])].sort(),
        coverage: evidence.coverage,
    });
}

test('two identical checkouts in different folders produce byte-identical TS/JS evidence and serialized state', async (t) => {
    const outer = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'satori-ts-root-eq-')));
    t.after(() => fs.rmSync(outer, { recursive: true, force: true }));
    const rootA = path.join(outer, 'checkout-alpha');
    const rootB = path.join(outer, 'nested/checkout-beta');
    const stateA = path.join(outer, 'state-a');
    const stateB = path.join(outer, 'state-b');

    const tree: Record<string, string> = {
        'package.json': JSON.stringify({ name: 'fixture-monorepo', version: '1.0.0' }),
        'tsconfig.base.json': JSON.stringify({
            compilerOptions: {
                ...COMPILER_OPTIONS,
                noLib: true,
                declaration: true,
                composite: true,
            },
        }),
        'pkg-core/tsconfig.json': JSON.stringify({
            extends: '../tsconfig.base.json',
            compilerOptions: {
                rootDir: 'src',
                outDir: 'dist',
                baseUrl: '.',
                paths: { '@core/*': ['src/*'] },
            },
            include: ['src'],
        }),
        'pkg-core/src/core.ts': 'export function coreValue(): number {\n    return 1;\n}\n',
        'pkg-core/dist/core.d.ts': 'export declare function coreValue(): number;\n',
        'pkg-app/tsconfig.json': JSON.stringify({
            extends: '../tsconfig.base.json',
            compilerOptions: {
                rootDir: 'src',
                outDir: 'dist',
            },
            include: ['src'],
            references: [{ path: '../pkg-core' }],
        }),
        'pkg-app/src/app.ts': 'import { coreValue } from "../../pkg-core/src/core";\nexport function runApp(): number {\n    return coreValue();\n}\n',
        'loose/solo.ts': 'export function soloHelper(): number {\n    return 7;\n}\nexport function runSolo(): number {\n    return soloHelper();\n}\n',
        'js-pkg/jsconfig.json': JSON.stringify({
            compilerOptions: {
                allowJs: true,
                module: 'commonjs',
                target: 'ES2022',
                types: [],
            },
            include: ['src'],
        }),
        'js-pkg/src/helper.js': 'export function jsHelper() {\n    return 5;\n}\n',
        'js-pkg/src/main.js': 'import { jsHelper } from "./helper.js";\nexport function runJs() {\n    return jsHelper();\n}\n',
    };
    const trackedFiles = [
        'pkg-core/src/core.ts',
        'pkg-app/src/app.ts',
        'loose/solo.ts',
        'js-pkg/src/helper.js',
        'js-pkg/src/main.js',
    ];

    writeFiles(rootA, tree);
    writeFiles(rootB, tree);
    const registryA = buildRegistry(rootA, trackedFiles);
    const registryB = buildRegistry(rootB, trackedFiles);

    const analyzerA = new TypeScriptSemanticProjectAnalyzer(4, undefined, 0, { stateDirectory: stateA });
    const analyzerB = new TypeScriptSemanticProjectAnalyzer(4, undefined, 0, { stateDirectory: stateB });
    t.after(async () => {
        await analyzerA.dispose();
        await analyzerB.dispose();
    });

    for (const language of ['typescript', 'javascript'] as const) {
        const evidenceA = await analyzerA.analyze({ rootPath: rootA, language, registry: registryA });
        const evidenceB = await analyzerB.analyze({ rootPath: rootB, language, registry: registryB });
        const serializedEvidenceA = serializeEvidence(evidenceA);
        const serializedEvidenceB = serializeEvidence(evidenceB);
        assert.equal(serializedEvidenceA, serializedEvidenceB, `${language} analysis evidence must be byte-identical`);
        assert.equal(serializedEvidenceA.includes(rootA), false, `${language} evidence must not embed rootA`);
        assert.equal(serializedEvidenceB.includes(rootB), false, `${language} evidence must not embed rootB`);

        const exportedA = analyzerA.exportRootState(rootA, language);
        const exportedB = analyzerB.exportRootState(rootB, language);
        assert.ok(exportedA && exportedB);
        assert.equal(exportedA, exportedB, `${language} serialized state must be byte-identical`);
        assert.equal(exportedA.includes(rootA), false, `${language} serialized state must not embed rootA`);

        const jobsA = analyzerA.getProjectJobs({ rootPath: rootA, language, manifest: registryA.manifest }, 2);
        const jobsB = analyzerB.getProjectJobs({ rootPath: rootB, language, manifest: registryB.manifest }, 2);
        assert.deepEqual(jobsA, jobsB, `${language} project jobs must be identical across folders`);
    }
});

test('retained state from root A restores in root B and re-analyzes only the edited file', async (t) => {
    const outer = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'satori-ts-restore-')));
    t.after(() => fs.rmSync(outer, { recursive: true, force: true }));
    const rootA = path.join(outer, 'worktree-a');
    const rootB = path.join(outer, 'worktree-b');

    const tree: Record<string, string> = {
        'one/tsconfig.json': JSON.stringify({ compilerOptions: COMPILER_OPTIONS, include: ['src'] }),
        'one/src/a.ts': 'export function a(): number {\n    return 1;\n}\n',
        'one/src/b.ts': 'import { a } from "./a";\nexport function b(): number {\n    return a();\n}\n',
        'two/tsconfig.json': JSON.stringify({ compilerOptions: COMPILER_OPTIONS, include: ['src'] }),
        'two/src/c.ts': 'export function c(): number {\n    return 3;\n}\n',
        'two/src/d.ts': 'export function d(): number {\n    return 4;\n}\n',
    };
    const trackedFiles = ['one/src/a.ts', 'one/src/b.ts', 'two/src/c.ts', 'two/src/d.ts'];

    for (const shardCount of [1, 2]) {
        const subA = path.join(rootA, `s${shardCount}`);
        const subB = path.join(rootB, `s${shardCount}`);
        const stateDir = path.join(outer, `shared-state-${shardCount}`);
        const pubDir = path.join(outer, `pub-${shardCount}`);
        fs.mkdirSync(pubDir, { recursive: true });
        writeFiles(subA, tree);
        writeFiles(subB, tree);

        const runShards = async (
            input: Parameters<TypeScriptSemanticProjectAnalyzer['analyze']>[0],
            stateDirectory: string,
        ) => {
            const analyzers = Array.from({ length: shardCount }, (_, index) => (
                new TypeScriptSemanticProjectAnalyzer(4, undefined, 0, {
                    stateDirectory,
                    ...(shardCount > 1 ? { shard: { index, count: shardCount } } : {}),
                })
            ));
            try {
                return mergeTypeScriptShardEvidence(await Promise.all(analyzers.map((a) => a.analyzeShard(input))));
            } finally {
                await Promise.all(analyzers.map((a) => a.dispose()));
            }
        };

        const beforeA = buildRegistry(subA, trackedFiles);
        const fullA = await runShards({ rootPath: subA, language: 'typescript', registry: beforeA }, stateDir);
        retainResolutionState(stateDir, subA, pubDir);
        restoreResolutionState(stateDir, subB, pubDir);

        const beforeB = buildRegistry(subB, trackedFiles);
        writeFiles(subB, {
            'two/src/c.ts': 'export function c(): number {\n    return 30;\n}\nexport function c2(): number {\n    return c();\n}\n',
        });
        const afterB = buildRegistry(subB, trackedFiles);
        const deltaB = await runShards({
            rootPath: subB,
            language: 'typescript',
            registry: afterB,
            previousRegistry: beforeB,
            changedFiles: new Set(['two/src/c.ts']),
        }, stateDir);

        assert.deepEqual(
            [...(deltaB.affectedSourceFiles ?? [])].sort(),
            ['two/src/c.ts'],
            `shardCount=${shardCount}: only the edited file should be re-analyzed in root B`,
        );

        const freshStateB = path.join(outer, `fresh-state-${shardCount}`);
        const freshB = await runShards({ rootPath: subB, language: 'typescript', registry: afterB }, freshStateB);
        const mergedClaims = new Map([...fullA.claimsByFile, ...deltaB.claimsByFile]);
        assert.deepEqual(mergedClaims, freshB.claimsByFile, `shardCount=${shardCount}: merged claims must match fresh B`);
    }
});

test('restored state detects node_modules presence, absence, and version differences across roots', async (t) => {
    const outer = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'satori-ts-nm-diff-')));
    t.after(() => fs.rmSync(outer, { recursive: true, force: true }));

    const baseTree: Record<string, string> = {
        'package.json': JSON.stringify({ name: 'nm-fixture', version: '1.0.0', dependencies: { 'ext-lib': '1.0.0' } }),
        'app/tsconfig.json': JSON.stringify({ compilerOptions: COMPILER_OPTIONS, include: ['src'] }),
        'app/src/targets.ts': [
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
        'app/src/consumer.ts': [
            'import { select } from "ext-lib";',
            'import { Alpha, Beta } from "./targets";',
            'export function callExternal(a: Alpha, b: Beta): number {',
            '    const target = select(a, b);',
            '    return target.run();',
            '}',
            '',
        ].join('\n'),
        'other/tsconfig.json': JSON.stringify({ compilerOptions: COMPILER_OPTIONS, include: ['src'] }),
        'other/src/z.ts': 'export function z(): number { return 1; }\n',
    };
    const trackedFiles = ['app/src/targets.ts', 'app/src/consumer.ts', 'other/src/z.ts'];

    const installExtLib = (root: string, variant: 'none' | 'v1' | 'v2') => {
        if (variant === 'none') return;
        const returnType = variant === 'v1' ? 'A' : 'B';
        writeFiles(root, {
            'node_modules/ext-lib/package.json': JSON.stringify({
                name: 'ext-lib',
                version: variant === 'v1' ? '1.0.0' : '2.0.0',
                types: 'index.d.ts',
            }),
            'node_modules/ext-lib/index.d.ts': `export declare function select<A, B>(a: A, b: B): ${returnType};\n`,
        });
    };

    const cases: readonly { name: string; variantA: 'none' | 'v1' | 'v2'; variantB: 'none' | 'v1' | 'v2'; expectedTargetB: string | undefined }[] = [
        { name: 'A has types, B has no node_modules', variantA: 'v1', variantB: 'none', expectedTargetB: undefined },
        { name: 'A has no node_modules, B has types', variantA: 'none', variantB: 'v1', expectedTargetB: 'Alpha.run' },
        { name: 'A has v1, B has v2', variantA: 'v1', variantB: 'v2', expectedTargetB: 'Beta.run' },
    ];

    for (const [index, scenario] of cases.entries()) {
        const rootA = path.join(outer, `case-${index}-a`);
        const rootB = path.join(outer, `case-${index}-b`);
        const stateDir = path.join(outer, `case-${index}-state`);
        const pubDir = path.join(outer, `case-${index}-pub`);
        fs.mkdirSync(pubDir, { recursive: true });

        writeFiles(rootA, baseTree);
        writeFiles(rootB, baseTree);
        installExtLib(rootA, scenario.variantA);
        installExtLib(rootB, scenario.variantB);

        const beforeA = buildRegistry(rootA, trackedFiles);
        const analyzerA = new TypeScriptSemanticProjectAnalyzer(4, undefined, 0, { stateDirectory: stateDir });
        const fullA = await analyzerA.analyze({ rootPath: rootA, language: 'typescript', registry: beforeA });
        await analyzerA.dispose();

        retainResolutionState(stateDir, rootA, pubDir);
        restoreResolutionState(stateDir, rootB, pubDir);

        // Edit an unrelated project in B so app/ has zero tracked file changes.
        const beforeB = buildRegistry(rootB, trackedFiles);
        writeFiles(rootB, { 'other/src/z.ts': 'export function z(): number { return 2; }\n' });
        const afterB = buildRegistry(rootB, trackedFiles);

        const analyzerB = new TypeScriptSemanticProjectAnalyzer(4, undefined, 0, { stateDirectory: stateDir });
        const deltaB = await analyzerB.analyze({
            rootPath: rootB,
            language: 'typescript',
            registry: afterB,
            previousRegistry: beforeB,
            changedFiles: new Set(['other/src/z.ts']),
        });
        await analyzerB.dispose();

        const freshAnalyzerB = new TypeScriptSemanticProjectAnalyzer(4, undefined, 0);
        const freshB = await freshAnalyzerB.analyze({ rootPath: rootB, language: 'typescript', registry: afterB });
        await freshAnalyzerB.dispose();

        const mergedClaims = new Map([...fullA.claimsByFile, ...deltaB.claimsByFile]);
        assert.deepEqual(mergedClaims, freshB.claimsByFile, `${scenario.name}: merged claims in B must equal fresh B`);

        const runClaim = mergedClaims.get('app/src/consumer.ts')?.find((c) => c.observation.calleeName === 'run');
        assert.ok(runClaim, `${scenario.name}: expected target.run() claim`);
        assert.equal(runClaim.targetSymbol, scenario.expectedTargetB, `${scenario.name}: target symbol mismatch`);
    }
});

test('tsconfig extending outside the root with different content in A and B does not match across folders', async (t) => {
    const outer = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'satori-ts-ext-outside-')));
    t.after(() => fs.rmSync(outer, { recursive: true, force: true }));

    const parentA = path.join(outer, 'env-a');
    const parentB = path.join(outer, 'env-b');
    const rootA = path.join(parentA, 'repo');
    const rootB = path.join(parentB, 'repo');

    writeFiles(parentA, {
        'outside-base.json': JSON.stringify({ compilerOptions: { strict: true } }),
    });
    writeFiles(parentB, {
        'outside-base.json': JSON.stringify({ compilerOptions: { strict: false } }),
    });
    const repoTree: Record<string, string> = {
        'tsconfig.json': JSON.stringify({
            extends: '../outside-base.json',
            compilerOptions: { module: 'commonjs', target: 'ES2022', types: [] },
            include: ['src'],
        }),
        'src/main.ts': 'export function work(): number { return 1; }\nexport const value = work();\n',
    };
    writeFiles(rootA, repoTree);
    writeFiles(rootB, repoTree);

    // 1. Direct configured-project identity (when outside extends is readable) must not match.
    const projA = loadTypeScriptConfiguredProject(path.join(rootA, 'tsconfig.json'), { rootPath: rootA });
    const projB = loadTypeScriptConfiguredProject(path.join(rootB, 'tsconfig.json'), { rootPath: rootB });
    assert.notEqual(projA.identity.projectHash, projB.identity.projectHash);

    // 2. Full analyzer (with boundary active) must also produce distinct environmentConfigIds so
    //    projects referencing different outside-root files never falsely match across folders.
    const stateA = path.join(outer, 'state-a');
    const stateB = path.join(outer, 'state-b');
    const analyzerA = new TypeScriptSemanticProjectAnalyzer(4, undefined, 0, { stateDirectory: stateA });
    const analyzerB = new TypeScriptSemanticProjectAnalyzer(4, undefined, 0, { stateDirectory: stateB });
    t.after(async () => {
        await analyzerA.dispose();
        await analyzerB.dispose();
    });

    const evidenceA = await analyzerA.analyze({
        rootPath: rootA,
        language: 'typescript',
        registry: buildRegistry(rootA, ['src/main.ts']),
    });
    const evidenceB = await analyzerB.analyze({
        rootPath: rootB,
        language: 'typescript',
        registry: buildRegistry(rootB, ['src/main.ts']),
    });
    assert.notEqual(
        evidenceA.environmentConfigId,
        evidenceB.environmentConfigId,
        'projects with different outside-root extends targets must not share an environmentConfigId',
    );
});
