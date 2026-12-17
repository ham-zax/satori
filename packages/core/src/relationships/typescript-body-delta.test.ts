import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { analyzeWithOxc } from '../language-analysis/oxc-adapter';
import { SYMBOL_REGISTRY_SCHEMA_VERSION } from '../symbols/contracts';
import { buildSymbolRecordsForFile, buildSymbolRegistry } from '../symbols/registry';
import { previousTypeScriptTargetClaims } from './typescript-resolution';
import { TypeScriptSemanticProjectAnalyzer } from './typescript-semantic-analyzer';
import type { ResolutionProjectInput } from './resolution';

test('cold TypeScript delta matches full claims through a barrel, including shifted definitions and signature changes', async t => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'satori-body-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const stateDirectory = path.join(root, 'state');
    const write = (name: string, text: string) => fs.writeFileSync(path.join(root, name), text);
    const files = ['lib.ts', 'index.ts', 'caller.ts', 'client.ts'];
    write('tsconfig.json', JSON.stringify({ compilerOptions: { module: 'commonjs', types: [], strict: true }, files }));
    write('index.ts', 'export * from "./lib";');
    write('caller.ts', 'import { first, second } from "./index"; export function run() { return first() + second(); }');
    write('client.ts', 'import { run } from "./caller"; export const result = run();');
    const registryFor = (first: string) => {
        write('lib.ts', first + '\nexport function second(): number { return 2; }');
        const sources = files.map(file => {
            const content = fs.readFileSync(path.join(root, file), 'utf8');
            return { file, content, hash: createHash('sha256').update(content).digest('hex') };
        });
        return buildSymbolRegistry({
            manifest: {
                schemaVersion: SYMBOL_REGISTRY_SCHEMA_VERSION,
                normalizedRootPath: root, rootFingerprint: 'test', indexPolicyHash: 'test',
                languageRouterVersion: 'test', extractorVersion: 'test', relationshipVersion: 'test',
                builtAt: '2026-10-26T00:00:00.000Z',
                files: sources.map(({ file, hash }) => ({
                    path: file, hash, language: 'typescript', symbolCount: 0, definitionStatus: 'definitions_present' as const,
                })),
            },
            symbols: sources.flatMap(({ file, content, hash }) => buildSymbolRecordsForFile({
                relativePath: file, language: 'typescript', content, fileHash: hash, extractorVersion: 'test', chunks: [],
                extractedSymbols: analyzeWithOxc({ content, language: 'typescript', relativePath: file }).symbols,
            })),
        });
    };
    const analyze = async (input: ResolutionProjectInput, fresh = false) => {
        const analyzer = new TypeScriptSemanticProjectAnalyzer(4, undefined, 0, fresh ? {} : { stateDirectory });
        try { return await analyzer.analyze(input); } finally { await analyzer.dispose(); }
    };
    const project = { rootPath: root, language: 'typescript' };
    let previousRegistry = registryFor('export function first(): number { return 1; }');
    let prior = await analyze({ ...project, registry: previousRegistry });
    assert.equal(prior.claimsByFile.get('caller.ts')?.filter(c => c.targetInstanceId).length, 2);
    for (const [source, expected] of [
        ['export function first(): number { const n = 41; return n + 1; }', ['caller.ts', 'lib.ts']],
        ['export function first(n = 2): number { return n; }', files],
        ['export function first(n = 2): number { return n * 2; }', ['caller.ts', 'lib.ts']],
        ['export function first(n = 2): string { return String(n); }', files],
    ] as const) {
        const registry = registryFor(source);
        const changedFiles = new Set(['lib.ts']);
        const retained = new Map([...prior.claimsByFile].map(([file, resolutionClaims]) => [file, { resolutionClaims }]));
        const delta = await analyze({ ...project, registry, previousRegistry, changedFiles,
            previousTargetClaims: previousTypeScriptTargetClaims(changedFiles, retained) });
        const full = await analyze({ ...project, registry }, true);
        assert.deepEqual([...delta.affectedSourceFiles!].sort(), [...expected].sort(), source);
        assert.deepEqual(new Map([...prior.claimsByFile, ...delta.claimsByFile]), full.claimsByFile, source);
        assert.deepEqual(delta.moduleTargetsByFile, full.moduleTargetsByFile);
        prior = full;
        previousRegistry = registry;
    }

    // Replacing an import must discard the old reverse edge on the next cold sync.
    write('caller.ts', 'export function run() { return 0; }');
    const detached = registryFor('export function first(n = 2): string { return String(n); }');
    const detach = await analyze({ ...project, registry: detached, previousRegistry, changedFiles: new Set(['caller.ts']) });
    const detachedFull = await analyze({ ...project, registry: detached }, true);
    assert.deepEqual(new Map([...prior.claimsByFile, ...detach.claimsByFile]), detachedFull.claimsByFile);
    const registry = registryFor('export function first(n = 2): number { return n; }');
    const delta = await analyze({ ...project, registry, previousRegistry: detached, changedFiles: new Set(['lib.ts']) });
    assert.deepEqual([...delta.affectedSourceFiles!].sort(), ['index.ts', 'lib.ts']);
    assert.deepEqual(new Map([...detachedFull.claimsByFile, ...delta.claimsByFile]),
        (await analyze({ ...project, registry }, true)).claimsByFile);
});
