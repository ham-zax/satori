import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import * as ts from './typescript-api';
import { TypeScriptFsBoundary } from './typescript-fs-boundary';

import {
    TypeScriptLanguageServiceSession,
    TypeScriptConfigBatch,
    TypeScriptConfigReadError,
    TypeScriptSourceBudgetTracker,
    loadTypeScriptConfiguredProject,
} from './typescript-configured-project';
import { referenceAuthorityReady, TypeScriptSemanticProjectAnalyzer } from '../relationships/typescript-semantic-analyzer';
import { TypeScriptProgramSession } from './typescript-program-session';
import { TypeScriptReferenceDeclarationCache } from './typescript-reference-cache';
import { analyzeTypeScriptProgram } from './typescript-compiler-provider';

function write(fileName: string, content: string): void {
    fs.mkdirSync(path.dirname(fileName), { recursive: true });
    fs.writeFileSync(fileName, content);
}

function writeJson(fileName: string, value: unknown): void {
    write(fileName, `${JSON.stringify(value, null, 2)}\n`);
}

function definitionFile(
    session: TypeScriptLanguageServiceSession,
    fileName: string,
    source: string,
    needle: string,
): string | undefined {
    const position = source.indexOf(needle);
    assert.notEqual(position, -1, needle);
    return session.getDefinitionAtPosition(fileName, position)?.[0]?.fileName.replace(/\\/g, '/');
}

test('configured TypeScript project honors extends, paths, Node package resolution, TSX, exclusions, and config invalidation', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-ts-configured-'));
    try {
        const baseConfig = path.join(root, 'base.json');
        const config = path.join(root, 'tsconfig.json');
        const serviceA = path.join(root, 'src/service-a.ts');
        const serviceB = path.join(root, 'src/service-b.ts');
        const component = path.join(root, 'src/component.tsx');
        const main = path.join(root, 'src/main.ts');
        const excluded = path.join(root, 'src/excluded.ts');
        const packageTypes = path.join(root, 'node_modules/@fixture/pkg/index.d.ts');

        writeJson(baseConfig, {
            compilerOptions: {
                target: 'ES2022',
                module: 'NodeNext',
                moduleResolution: 'NodeNext',
                strict: true,
                baseUrl: '.',
                paths: {
                    '@svc': ['src/service-a'],
                },
                jsx: 'preserve',
            },
        });
        writeJson(config, {
            extends: './base.json',
            include: ['src/**/*.ts', 'src/**/*.tsx'],
            exclude: ['src/excluded.ts'],
        });
        write(serviceA, 'export class Service { request(): "a" { return "a"; } }\n');
        write(serviceB, 'export class Service { request(): "b" { return "b"; } }\n');
        const componentSource = [
            "import { Service } from '@svc';",
            'export function componentRequest(): string {',
            '    return new Service().request();',
            '}',
            '',
        ].join('\n');
        write(component, componentSource);
        const mainSource = [
            "import { external } from '@fixture/pkg';",
            "export { componentRequest } from './component';",
            'export function packageRequest(): string {',
            '    return external();',
            '}',
            '',
        ].join('\n');
        write(main, mainSource);
        write(excluded, 'const shouldNotBeChecked: number = "excluded";\n');
        writeJson(path.join(root, 'node_modules/@fixture/pkg/package.json'), {
            name: '@fixture/pkg',
            version: '1.0.0',
            types: 'index.d.ts',
        });
        write(packageTypes, 'export declare function external(): string;\n');

        const parsed = loadTypeScriptConfiguredProject(config);
        assert.equal(parsed.errors.length, 0);
        assert.ok(parsed.fileNames.includes(component.replace(/\\/g, '/')));
        assert.ok(parsed.fileNames.includes(main.replace(/\\/g, '/')));
        assert.equal(parsed.fileNames.includes(excluded.replace(/\\/g, '/')), false);
        assert.equal(parsed.options.strict, true);

        const session = new TypeScriptLanguageServiceSession(config);
        try {
            assert.equal(session.getProgram().getSemanticDiagnostics().length, 0);
            assert.equal(
                definitionFile(session, component, componentSource, 'Service().request'),
                serviceA.replace(/\\/g, '/'),
            );
            assert.equal(
                definitionFile(session, main, mainSource, 'external()'),
                packageTypes.replace(/\\/g, '/'),
            );

            const beforeHash = session.identity.projectHash;
            writeJson(baseConfig, {
                compilerOptions: {
                    target: 'ES2022',
                    module: 'NodeNext',
                    moduleResolution: 'NodeNext',
                    strict: true,
                    baseUrl: '.',
                    paths: {
                        '@svc': ['src/service-b'],
                    },
                    jsx: 'preserve',
                },
            });
            assert.equal(session.refreshConfiguration(), true);
            assert.notEqual(session.identity.projectHash, beforeHash);
            assert.equal(
                definitionFile(session, component, componentSource, 'Service().request'),
                serviceB.replace(/\\/g, '/'),
            );
            assert.equal(session.refreshConfiguration(), false);
        } finally {
            session.dispose();
        }
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('configured TypeScript project records and resolves a representative project-reference boundary', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-ts-reference-'));
    try {
        const libConfig = path.join(root, 'lib/tsconfig.json');
        const libSource = path.join(root, 'lib/src/index.ts');
        const appConfig = path.join(root, 'app/tsconfig.json');
        const appSource = path.join(root, 'app/src/main.ts');
        const excluded = path.join(root, 'app/src/excluded.ts');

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
        writeJson(libConfig, {
            compilerOptions: sharedCompilerOptions,
            include: ['src/**/*.ts'],
        });
        write(libSource, 'export class Shared { run(): string { return "shared"; } }\n');

        writeJson(appConfig, {
            compilerOptions: sharedCompilerOptions,
            references: [{ path: '../lib' }],
            include: ['src/**/*.ts'],
            exclude: ['src/excluded.ts'],
        });
        const appText = [
            "import { Shared } from '../../lib/src/index';",
            'export function useShared(): string {',
            '    return new Shared().run();',
            '}',
            '',
        ].join('\n');
        write(appSource, appText);
        write(excluded, 'const ignored: number = "excluded";\n');

        const unbuiltSession = new TypeScriptLanguageServiceSession(appConfig);
        try {
            assert.equal(unbuiltSession.projectReferences.length, 1);
            assert.equal(unbuiltSession.configuredFiles.includes(excluded.replace(/\\/g, '/')), false);
            const diagnostics = unbuiltSession.getProgram().getSemanticDiagnostics();
            assert.deepEqual(diagnostics.map((diagnostic) => diagnostic.code), [6305]);
            // The output check cannot prove readiness when the reference is unbuilt.
            assert.equal(referenceAuthorityReady(appConfig), undefined);
            const aliasDefinition = unbuiltSession.getDefinitionAtPosition(
                appSource,
                appText.indexOf('Shared().run'),
            )[0];
            assert.ok(aliasDefinition);
            assert.equal(aliasDefinition.kind, 'ImportSpecifier');
            assert.equal(aliasDefinition.unresolvedAlias, true);
            assert.equal(aliasDefinition.isAlias, true);
            assert.equal(aliasDefinition.name, 'Shared');
            assert.equal(appText.slice(aliasDefinition.span.start, aliasDefinition.span.end), 'Shared');
            assert.equal(aliasDefinition.fileName.replace(/\\/g, '/'), appSource.replace(/\\/g, '/'));
            assert.equal(unbuiltSession.projectReferences.length, 1);
        } finally {
            unbuiltSession.dispose();
        }

        const api = new ts.API({ runExternalCode: false });
        try {
            const parsedLib = api.parseConfigFile(libConfig);
            const libProgram = api.createProgram(parsedLib.fileNames, parsedLib.options, { projectReferences: parsedLib.projectReferences });
            try {
                const output = libProgram.getDeclarationEmit(parsedLib.fileNames);
                assert.equal(output.emitSkipped, false);
                for (const [fileName, file] of output.outputFiles) write(fileName, file.text);
            } finally { libProgram.dispose(); }
        } finally { api.close(); }

        const builtSession = new TypeScriptLanguageServiceSession(appConfig);
        try {
            assert.equal(builtSession.getProgram().getSemanticDiagnostics().length, 0);
            assert.equal(referenceAuthorityReady(appConfig), true);
            assert.equal(
                definitionFile(builtSession, appSource, appText, 'Shared().run'),
                path.join(root, 'lib/dist/index.d.ts').replace(/\\/g, '/'),
            );
            const builtDefinition = builtSession.getDefinitionAtPosition(
                appSource,
                appText.indexOf('Shared().run'),
            )[0];
            assert.ok(builtDefinition);
            assert.equal(builtDefinition.name, 'Shared');
            assert.equal(builtDefinition.kind, 'ClassDeclaration');
            assert.equal(builtDefinition.isAlias, true);
            assert.ok(builtDefinition.span.end > builtDefinition.span.start);
        } finally {
            builtSession.dispose();
        }
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('the fast TS6305 decision agrees with the checker for indirect references, bare require calls, NodeNext conditions, and references without declarations', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-ts-reference-graph-'));
    const compilerOptions = {
        composite: true,
        outDir: 'dist',
        rootDir: 'src',
        module: 'commonjs',
        target: 'ES2022',
        types: [],
    };
    const decide = (config: string) => {
        const api = new ts.API({ runExternalCode: false });
        try {
            const parsed = api.parseConfigFile(config);
            assert.ok(parsed);
            const program = api.createProgram(parsed.fileNames, { ...parsed.options, disableSourceOfProjectReferenceRedirect: true }, { projectReferences: parsed.projectReferences });
            try {
                const reportsTs6305 = program.getSemanticDiagnostics().some((diagnostic) => diagnostic.code === 6305);
                return { fast: referenceAuthorityReady(config), reportsTs6305 };
            } finally { program.dispose(); }
        } finally { api.close(); }
    };
    try {
        writeJson(path.join(root, 'core/tsconfig.json'), { compilerOptions, include: ['src'] });
        write(path.join(root, 'core/src/c.ts'), 'export const c = 1;\n');
        writeJson(path.join(root, 'lib/tsconfig.json'), {
            compilerOptions,
            include: ['src'],
            references: [{ path: '../core' }],
        });
        write(path.join(root, 'lib/src/l.ts'), 'export const l = 2;\n');
        write(path.join(root, 'lib/dist/l.d.ts'), 'export declare const l = 2;\n');

        // app references lib, lib references core; only core is unbuilt.
        const indirectConfig = path.join(root, 'app/tsconfig.json');
        writeJson(indirectConfig, { compilerOptions, include: ['src'], references: [{ path: '../lib' }] });
        write(path.join(root, 'app/src/a.ts'), 'import { c } from "../../core/src/c";\nexport const a = c;\n');
        const indirect = decide(indirectConfig);
        assert.equal(indirect.reportsTs6305, true);
        assert.equal(indirect.fast, undefined);

        // A bare require() in a TypeScript file is not a module import.
        const requireConfig = path.join(root, 'req/tsconfig.json');
        writeJson(requireConfig, { compilerOptions, include: ['src'], references: [{ path: '../core' }] });
        write(
            path.join(root, 'req/src/r.ts'),
            'declare const require: (id: string) => unknown;\nexport const r = require("../../core/src/c");\n',
        );
        const bareRequire = decide(requireConfig);
        assert.equal(bareRequire.reportsTs6305, false);
        assert.equal(bareRequire.fast, undefined);

        // NodeNext: the import condition reaches a built entry, the require
        // condition an unbuilt one. Only the import condition applies here.
        const nodeNextOptions = { ...compilerOptions, module: 'NodeNext', moduleResolution: 'NodeNext' };
        writeJson(path.join(root, 'dual/tsconfig.json'), { compilerOptions: nodeNextOptions, include: ['src'] });
        writeJson(path.join(root, 'dual/package.json'), {
            name: 'dual',
            type: 'module',
            exports: { '.': { import: './src/esm.ts', require: './src/cjs.ts' } },
        });
        write(path.join(root, 'dual/src/esm.ts'), 'export const esm = 1;\n');
        write(path.join(root, 'dual/src/cjs.ts'), 'export const cjs = 1;\n');
        write(path.join(root, 'dual/dist/esm.d.ts'), 'export declare const esm = 1;\n');
        const esmConfig = path.join(root, 'esm-app/tsconfig.json');
        writeJson(esmConfig, { compilerOptions: nodeNextOptions, include: ['src'], references: [{ path: '../dual' }] });
        writeJson(path.join(root, 'esm-app/package.json'), { name: 'esm-app', type: 'module' });
        fs.mkdirSync(path.join(root, 'esm-app/node_modules'), { recursive: true });
        fs.symlinkSync(path.join(root, 'dual'), path.join(root, 'esm-app/node_modules/dual'), 'dir');
        write(path.join(root, 'esm-app/src/a.ts'), 'import { esm } from "dual";\nexport const a = esm;\n');
        const nodeNext = decide(esmConfig);
        assert.equal(nodeNext.reportsTs6305, false);
        assert.equal(nodeNext.fast, undefined);

        // A referenced project that emits no declarations: the checker still
        // expects its declaration output and reports TS6305 without it.
        const plainOptions = { outDir: 'dist', rootDir: 'src', module: 'commonjs', target: 'ES2022', types: [] };
        writeJson(path.join(root, 'plain/tsconfig.json'), { compilerOptions: plainOptions, include: ['src'] });
        write(path.join(root, 'plain/src/p.ts'), 'export const p = 1;\n');
        const plainConfig = path.join(root, 'plain-app/tsconfig.json');
        writeJson(plainConfig, { compilerOptions, include: ['src'], references: [{ path: '../plain' }] });
        write(path.join(root, 'plain-app/src/a.ts'), 'import { p } from "../../plain/src/p";\nexport const a = p;\n');
        const plain = decide(plainConfig);
        assert.equal(plain.reportsTs6305, true);
        assert.equal(plain.fast, undefined);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('disposing a native session with diamond references releases each declaration once', () => {
    // This repository's CLI project reproduces the TypeScript double release:
    // it references core directly and through mcp.
    const cliConfig = path.resolve(__dirname, '../../../cli/tsconfig.json');
    const session = new TypeScriptLanguageServiceSession(cliConfig);
    const outputs = session.getProgram().getSourceFileNames()
        .filter((filePath, index, all) => all.indexOf(filePath) !== index);
    assert.equal(outputs.length, 0, 'native programs must deduplicate declaration outputs');
    assert.doesNotThrow(() => session.dispose());
});


for (const inherited of [false, true]) {
    test(`configured TypeScript project rejects oversized ${inherited ? 'inherited' : 'root'} config through the fallback error`, () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-ts-config-budget-'));
        try {
            const config = path.join(root, 'tsconfig.json');
            const target = inherited ? path.join(root, 'base.json') : config;
            if (inherited) writeJson(config, { extends: './base.json', files: ['value.ts'] });
            write(path.join(root, 'value.ts'), 'export const value = 1;');
            write(target, '{"files":["value.ts"]}'.padEnd(1024 * 1024 + 1, ' '));
            assert.throws(() => loadTypeScriptConfiguredProject(config), (error: unknown) => {
                assert.ok(error instanceof TypeScriptConfigReadError);
                assert.match(error.message, /byte.*budget/);
                return true;
            });
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });
}

test('configured TypeScript project bounds extends reads and accepts the read-budget boundary', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-ts-config-depth-'));
    try {
        write(path.join(root, 'value.ts'), 'export const value = 1;');
        for (let index = 0; index < 65; index += 1) {
            writeJson(path.join(root, `config-${index}.json`), {
                ...(index < 64 ? { extends: `./config-${index + 1}.json` } : {}),
                files: ['value.ts'],
            });
        }
        assert.throws(() => loadTypeScriptConfiguredProject(path.join(root, 'config-0.json')), (error: unknown) => {
            assert.ok(error instanceof TypeScriptConfigReadError);
            assert.match(error.message, /read.*budget/);
            return true;
        });
        assert.equal(loadTypeScriptConfiguredProject(path.join(root, 'config-1.json')).errors.length, 0);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('configured TypeScript project rejects extends cycles through the fallback error', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-ts-config-cycle-'));
    try {
        writeJson(path.join(root, 'tsconfig.json'), { extends: './base.json', files: ['value.ts'] });
        writeJson(path.join(root, 'base.json'), { extends: './tsconfig.json' });
        write(path.join(root, 'value.ts'), 'export const value = 1;');
        assert.throws(() => loadTypeScriptConfiguredProject(path.join(root, 'tsconfig.json')), (error: unknown) => {
            assert.ok(error instanceof TypeScriptConfigReadError);
            assert.match(error.message, /[Cc]ircular/);
            return true;
        });
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('configured TypeScript project accepts the byte boundary and shared extends ancestors', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-ts-config-diamond-'));
    try {
        writeJson(path.join(root, 'tsconfig.json'), { extends: ['./left.json', './right.json'], files: ['value.ts'] });
        writeJson(path.join(root, 'left.json'), { extends: './base.json' });
        writeJson(path.join(root, 'right.json'), { extends: './base.json' });
        write(path.join(root, 'base.json'), '{"compilerOptions":{"strict":true}}'.padEnd(1024 * 1024, ' '));
        write(path.join(root, 'value.ts'), 'export const value = 1;');
        const project = loadTypeScriptConfiguredProject(path.join(root, 'tsconfig.json'));
        assert.equal(project.errors.length, 0);
        assert.equal(project.options.strict, true);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});


test('configured TypeScript project bounds bytes even when a config grows after stat', (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-ts-config-growth-'));
    try {
        const config = path.join(root, 'tsconfig.json');
        write(config, '{"files":[]}'.padEnd(1024 * 1024 + 1, ' '));
        const stat = fs.fstatSync;
        t.mock.method(fs, 'fstatSync', (fd: number) => Object.assign(stat(fd), { size: 0 }));
        const read = fs.readSync;
        let bytesRead = 0;
        t.mock.method(fs, 'readSync', (...args: unknown[]) => {
            const bytes = Reflect.apply(read, fs, args) as number;
            bytesRead += bytes;
            return bytes;
        });
        assert.throws(() => loadTypeScriptConfiguredProject(config), TypeScriptConfigReadError);
        assert.equal(bytesRead, 1024 * 1024 + 1, 'the bounded reader stops at the overflow sentinel');
    } finally {
        t.mock.restoreAll();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('configured TypeScript project preserves TypeScript BOM encodings', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-ts-config-encoding-'));
    try {
        const config = path.join(root, 'tsconfig.json');
        write(path.join(root, 'value.ts'), 'export const value = 1;');
        const json = '{"files":["value.ts"],"compilerOptions":{"strict":true}}';
        const littleEndian = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(json, 'utf16le')]);
        for (const content of [
            Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(json)]),
            littleEndian,
            Buffer.from(littleEndian).swap16(),
        ]) {
            fs.writeFileSync(config, content);
            assert.equal(loadTypeScriptConfiguredProject(config).options.strict, true);
        }
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('native session closes its process even when snapshot disposal fails', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-ts-dispose-'));
    const source = path.join(root, 'value.ts');
    write(source, 'export const value = 1;');
    const session = new TypeScriptProgramSession(root, [source], { noEmit: true, types: [] });
    try {
        session.getProgram();
        const internals = session as unknown as {
            snapshot: { dispose(): void };
            api: { close(): void };
        };
        const api = internals.api;
        let closes = 0;
        internals.api = { close() { closes++; api.close(); } };
        internals.snapshot = { dispose() { throw new Error('injected snapshot disposal failure'); } };
        assert.throws(() => session.dispose(), /injected snapshot disposal failure/);
        assert.equal(closes, 1);
        assert.doesNotThrow(() => session.dispose());
        assert.equal(closes, 1);
        assert.throws(() => session.getProgram(), /disposed/);
    } finally {
        session.dispose();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('reference readiness rejects a directory at the declaration output path', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-ts-output-directory-'));
    try {
        const compilerOptions = { composite: true, declaration: true, rootDir: 'src', outDir: 'dist', types: [] };
        writeJson(path.join(root, 'lib/tsconfig.json'), { compilerOptions, include: ['src'] });
        write(path.join(root, 'lib/src/index.ts'), 'export const value = 1;');
        fs.mkdirSync(path.join(root, 'lib/dist/index.d.ts'), { recursive: true });
        const config = path.join(root, 'app/tsconfig.json');
        writeJson(config, { compilerOptions, include: ['src'], references: [{ path: '../lib' }] });
        write(path.join(root, 'app/src/index.ts'), 'import { value } from "../../lib/src/index"; export const result = value;');
        const session = new TypeScriptLanguageServiceSession(config);
        try {
            assert.ok(session.getProgram().getSemanticDiagnostics().some(diagnostic => diagnostic.code === 6305));
            assert.equal(referenceAuthorityReady(config), undefined);
        } finally { session.dispose(); }
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

for (const importJson of [false, true]) {
    test(`source budgets ${importJson ? 'charge imported JSON without charging metadata' : 'do not charge JSON metadata'}`, () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-ts-json-budget-'));
        const main = path.join(root, 'main.ts');
        writeJson(path.join(root, 'package.json'), { type: 'commonjs', description: 'x'.repeat(5000) });
        writeJson(path.join(root, 'data.json'), { value: 'x'.repeat(5000) });
        write(main, importJson ? 'import data from "./data.json"; export const value = data;' : 'export const value = 1;');
        const session = new TypeScriptProgramSession(root, [main], {
            module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext,
            noEmit: true, noLib: true, types: [], resolveJsonModule: true,
        }, new TypeScriptSourceBudgetTracker({ maxFileBytes: 1024, maxProjectBytes: 2048 }));
        try {
            session.getProgram();
            if (importJson) assert.match(session.getResourceLimitFailure() ?? '', /data\.json.*per-file budget/);
            else assert.equal(session.getResourceLimitFailure(), undefined);
        } finally {
            session.dispose();
            fs.rmSync(root, { recursive: true, force: true });
        }
    });
}

test('JSON source overrides count toward the project budget while metadata overrides do not', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-ts-json-overrides-'));
    const main = path.join(root, 'main.ts');
    const metadata = path.join(root, 'package.json');
    const data = path.join(root, 'data.json');
    writeJson(metadata, { type: 'commonjs', description: 'x'.repeat(5000) });
    writeJson(data, { value: 'small' });
    write(main, 'import data from "./data.json"; export const value = data;');
    const session = new TypeScriptProgramSession(root, [main], {
        module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext,
        noEmit: true, noLib: true, types: [], resolveJsonModule: true,
    }, new TypeScriptSourceBudgetTracker({ maxFileBytes: 1024, maxProjectBytes: 200 }));
    try {
        session.getProgram();
        assert.equal(session.getResourceLimitFailure(), undefined);
        session.updateFile(metadata, JSON.stringify({ type: 'commonjs', description: 'x'.repeat(6000) }));
        session.getProgram();
        assert.equal(session.getResourceLimitFailure(), undefined);
        session.updateFile(data, JSON.stringify({ value: 'x'.repeat(250) }));
        session.getProgram();
        assert.match(session.getResourceLimitFailure() ?? '', /project budget.*data\.json/);
    } finally {
        session.dispose();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('oversized JSON never enters the native program or a full-file read', (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-ts-json-allocation-'));
    const main = path.join(root, 'main.ts');
    const data = path.join(root, 'data.json');
    write(main, 'import data from "./data.json"; export const value = data;');
    writeJson(data, { value: 'x'.repeat(2 * 1024 * 1024) });
    const read = fs.readFileSync;
    let fullReads = 0;
    t.mock.method(fs, 'readFileSync', (...args: unknown[]) => {
        if (args[0] === data) fullReads++;
        return Reflect.apply(read, fs, args);
    });
    const session = new TypeScriptProgramSession(root, [main], {
        noEmit: true, noLib: true, types: [], module: ts.ModuleKind.NodeNext, resolveJsonModule: true,
    }, new TypeScriptSourceBudgetTracker({ maxFileBytes: 1024, maxProjectBytes: 2048 }));
    try {
        const program = session.getProgram();
        assert.match(session.getResourceLimitFailure() ?? '', /data\.json.*native-read budget/);
        assert.equal(fullReads, 0);
        assert.equal(program.getSourceFileNames().some(file => file === data), false);
    } finally {
        session.dispose();
        t.mock.restoreAll();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('JSON transport has a total bound before native source classification', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-ts-json-total-'));
    const session = new TypeScriptProgramSession(root, [], { noEmit: true, noLib: true, types: [] },
        new TypeScriptSourceBudgetTracker({ maxFileBytes: 1024 * 1024, maxProjectBytes: 1024 * 1024 }));
    const content = '{}'.padEnd(1024 * 1024, ' ');
    try {
        for (let index = 0; index < 65; index++) session.updateFile(path.join(root, `${index}.json`), content);
        assert.equal(session.getResourceLimitFailure(), undefined);
        session.updateFile(path.join(root, 'overflow.json'), content);
        assert.match(session.getResourceLimitFailure() ?? '', /overflow\.json.*native-read budget/);
    } finally {
        session.dispose();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('cached reference proofs match uncached results after config and output mutations', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-ts-reference-cache-'));
    const cache = new TypeScriptReferenceDeclarationCache();
    try {
        const compilerOptions = { composite: true, declaration: true, rootDir: 'src', outDir: 'dist', types: [], noLib: true };
        const libConfig = path.join(root, 'lib/tsconfig.json');
        const appConfig = path.join(root, 'app/tsconfig.json');
        writeJson(libConfig, { compilerOptions, include: ['src'] });
        write(path.join(root, 'lib/src/index.ts'), 'export const value = 1;');
        write(path.join(root, 'lib/dist/index.d.ts'), 'export declare const value = 1;');
        writeJson(appConfig, { compilerOptions, files: [], references: [{ path: '../lib' }] });
        assert.equal(referenceAuthorityReady(appConfig, cache), referenceAuthorityReady(appConfig));
        assert.equal(cache.size, 1);
        writeJson(libConfig, { compilerOptions: { ...compilerOptions, outDir: 'changed' }, include: ['src'] });
        assert.equal(referenceAuthorityReady(appConfig, cache), undefined);
        assert.equal(referenceAuthorityReady(appConfig, cache), referenceAuthorityReady(appConfig));
        write(path.join(root, 'lib/changed/index.d.ts'), 'export declare const value = 1;');
        assert.equal(referenceAuthorityReady(appConfig, cache), true);
        assert.equal(referenceAuthorityReady(appConfig, cache), referenceAuthorityReady(appConfig));
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('nested project discovery reuses compiler directory answers until the referenced glob changes', async t => {
    const rootPath = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-ts-nested-'));
    t.after(() => fs.rmSync(rootPath, { recursive: true, force: true }));
    const sourceFiles = ['base/src/index.ts', 'lib/src/index.ts', 'app/src/index.ts'];
    const compilerOptions = { composite: true, declaration: true, rootDir: 'src', outDir: 'dist', types: [], noLib: true };
    for (const [name, dependency] of [['base'], ['lib', 'base'], ['app', 'lib']]) {
        writeJson(path.join(rootPath, name, 'tsconfig.json'), {
            compilerOptions, include: ['src/**/*'],
            references: dependency ? [{ path: '../' + dependency }] : [],
        });
        write(path.join(rootPath, name, 'src/index.ts'), 'export const value = 1;');
    }
    const program = t.mock.method(TypeScriptProgramSession.prototype, 'getProgram');
    const discover = async (stateDirectory?: string) => {
        const analyzer = new TypeScriptSemanticProjectAnalyzer(1, undefined, undefined, { stateDirectory });
        try {
            return await analyzer.getSourceControlFiles({ rootPath, language: 'typescript', sourceFiles });
        } finally {
            await analyzer.dispose();
        }
    };
    const saved = path.join(rootPath, 'state');
    const cold = await discover(saved);
    const coldPrograms = program.mock.callCount();
    assert.ok(coldPrograms > 0);
    assert.deepEqual(await discover(saved), cold);
    assert.equal(program.mock.callCount(), coldPrograms, 'both saved projects should be reusable in a new analyzer');
    write(path.join(rootPath, 'base/src/added.ts'), 'export const added = 1;');
    const changed = await discover(saved);
    assert.ok(program.mock.callCount() > coldPrograms);
    assert.ok(changed.includes('base/dist/added.d.ts'));
    assert.deepEqual(changed, await discover());
});

test('analyzer disposal releases its reference cache without clearing another analyzer', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-ts-cache-owner-'));
    const first = new TypeScriptSemanticProjectAnalyzer();
    const second = new TypeScriptSemanticProjectAnalyzer();
    try {
        const compilerOptions = { composite: true, declaration: true, types: [], noLib: true };
        writeJson(path.join(root, 'lib/tsconfig.json'), { compilerOptions, files: ['index.ts'] });
        write(path.join(root, 'lib/index.ts'), 'export const value = 1;');
        writeJson(path.join(root, 'app/tsconfig.json'), { compilerOptions, files: ['index.ts'], references: [{ path: '../lib' }] });
        write(path.join(root, 'app/index.ts'), 'export const value = 1;');
        const input = { rootPath: root, language: 'typescript', sourceFiles: ['app/index.ts', 'lib/index.ts'] };
        await first.getSourceControlFiles(input);
        await second.getSourceControlFiles(input);
        const firstCache = (first as unknown as { referenceDeclarations: TypeScriptReferenceDeclarationCache }).referenceDeclarations;
        const secondCache = (second as unknown as { referenceDeclarations: TypeScriptReferenceDeclarationCache }).referenceDeclarations;
        assert.equal(firstCache.size, 1);
        assert.equal(secondCache.size, 1);
        await first.dispose();
        assert.equal(firstCache.size, 0);
        assert.equal(firstCache.bytes, 0);
        assert.equal(secondCache.size, 1);
    } finally {
        await first.dispose();
        await second.dispose();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('control-only and batched multilingual discovery return the full-discovery control files', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-ts-controls-'));
    const analyzer = new TypeScriptSemanticProjectAnalyzer(1);
    try {
        const composite = { composite: true, declaration: true, rootDir: 'src', outDir: 'dist', types: [], noLib: true };
        writeJson(path.join(root, 'package.json'), { name: 'fixture' });
        writeJson(path.join(root, 'lib/tsconfig.json'), { compilerOptions: composite, files: ['src/index.ts'] });
        write(path.join(root, 'lib/src/index.ts'), 'export class Shared { run(): string { return "ok"; } }\n');
        writeJson(path.join(root, 'app/tsconfig.json'), {
            compilerOptions: { types: [], noLib: true },
            references: [{ path: '../lib' }],
            include: ['src/**/*.ts'],
        });
        write(path.join(root, 'app/src/main.ts'), 'import { Shared } from "../../lib/src/index";\nexport function useShared(): string { return new Shared().run(); }\n');
        write(path.join(root, 'loose.ts'), 'export const loose = 1;\n');
        writeJson(path.join(root, 'jsconfig.json'), {
            compilerOptions: { allowJs: true, types: [], noLib: true },
            include: ['web/**/*.js'],
        });
        write(path.join(root, 'web/app.js'), 'export function run() { return 1; }\n');

        const discover = analyzer as unknown as {
            discoverPlans(rootPath: string, files: readonly string[], language: string): readonly {
                readonly controlFiles: readonly string[];
            }[];
        };
        const fullControls = (files: readonly string[], language: 'typescript' | 'javascript') => [
            ...new Set(discover.discoverPlans(root, files, language).flatMap((plan) => plan.controlFiles)),
        ].sort();

        const typescriptFiles = ['app/src/main.ts', 'lib/src/index.ts', 'loose.ts'];
        const javascriptFiles = ['web/app.js'];
        const expectedTypeScript = fullControls(typescriptFiles, 'typescript');
        const expectedJavaScript = fullControls(javascriptFiles, 'javascript');
        // Referenced-project declaration outputs and inferred controls are part of both.
        assert.ok(expectedTypeScript.includes('lib/dist/index.d.ts'), expectedTypeScript.join('\n'));
        assert.ok(expectedTypeScript.includes('tsconfig.json') || expectedTypeScript.includes('lib/tsconfig.json'));

        assert.deepEqual(
            await analyzer.getSourceControlFiles({ rootPath: root, language: 'typescript', sourceFiles: typescriptFiles }),
            expectedTypeScript,
        );
        const batched = await analyzer.getSourceControlFilesForLanguages({
            rootPath: root,
            requests: [
                { language: 'typescript', sourceFiles: typescriptFiles },
                { language: 'javascript', sourceFiles: javascriptFiles },
            ],
        });
        assert.deepEqual(batched.get('typescript'), expectedTypeScript);
        assert.deepEqual(batched.get('javascript'), expectedJavaScript);
    } finally {
        await analyzer.dispose();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('bounded JSON reads preserve compiler-dependent executable targets', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-ts-json-types-'));
    const config = path.join(root, 'tsconfig.json');
    const main = path.join(root, 'main.ts');
    const data = path.join(root, 'data.json');
    writeJson(path.join(root, 'package.json'), { type: 'commonjs', description: 'x'.repeat(5000) });
    writeJson(config, { compilerOptions: { noLib: true, types: [], noEmit: true,
        module: 'NodeNext', moduleResolution: 'NodeNext', resolveJsonModule: true }, files: ['main.ts'] });
    write(main, [
        "import data from './data.json';",
        "export class Yes { run(): string { return 'yes'; } }",
        "export class No { other(): string { return 'no'; } }",
        "type Worker = keyof typeof data extends 'yes' ? Yes : No;",
        'export function invoke(worker: Worker): string { return worker.run(); }',
    ].join('\n'));
    writeJson(data, { yes: 1 });
    const session = new TypeScriptLanguageServiceSession(config, { maxFileBytes: 1024, maxProjectBytes: 2048 });
    const calls = () => {
        const program = session.getProgram();
        assert.equal(session.getResourceLimitFailure(), undefined);
        return analyzeTypeScriptProgram(program, [{ projectPath: 'main.ts', sourceFile: program.getSourceFile(main)! }])
            .occurrencesByFile.get('main.ts')!;
    };
    try {
        assert.equal(calls()[0].target?.ownerName, 'Yes');
        session.updateFile(data, JSON.stringify({ noo: 1 }));
        assert.equal(calls()[0].decision, 'unresolved');
        session.updateFile(data, JSON.stringify({ yes: 1 }));
        assert.equal(calls()[0].target?.ownerName, 'Yes');
    } finally {
        session.dispose();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('idle cleanup releases reference proofs even without language-service sessions', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-ts-reference-idle-'));
    const analyzer = new TypeScriptSemanticProjectAnalyzer(4, undefined, 10);
    try {
        const compilerOptions = { composite: true, declaration: true, noLib: true, types: [] };
        writeJson(path.join(root, 'lib/tsconfig.json'), { compilerOptions, files: ['index.ts'] });
        write(path.join(root, 'lib/index.ts'), 'export const value = 1;');
        writeJson(path.join(root, 'app/tsconfig.json'), { compilerOptions, files: ['index.ts'], references: [{ path: '../lib' }] });
        write(path.join(root, 'app/index.ts'), 'export const value = 1;');
        await analyzer.getSourceControlFiles({ rootPath: root, language: 'typescript', sourceFiles: ['app/index.ts', 'lib/index.ts'] });
        const cache = (analyzer as unknown as { referenceDeclarations: TypeScriptReferenceDeclarationCache }).referenceDeclarations;
        assert.equal(analyzer.getSessionStats().active, 0);
        assert.equal(cache.size, 1);
        t.mock.timers.tick(11);
        assert.equal(cache.size, 0);
        assert.equal(cache.bytes, 0);
    } finally {
        await analyzer.dispose();
        t.mock.timers.reset();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('batched project discovery rechecks extends, directory membership and negative probes', t => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'satori-config-proof-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const base = path.join(root, 'base.json');
    const configs = ['a', 'b'].map(dir => path.join(root, dir, 'tsconfig.json'));
    writeJson(base, { compilerOptions: { strict: true, types: [] } });
    for (const config of configs) {
        writeJson(config, { extends: '../base', include: ['*.ts'] });
        write(path.join(path.dirname(config), 'file.ts'), 'export const n = 1;');
    }
    let previous: TypeScriptConfigBatch['verified'] | undefined;
    const parse = () => {
        const boundary = new TypeScriptFsBoundary(root);
        const batch = new TypeScriptConfigBatch(boundary, previous);
        try {
            const parsed = configs.map(config => loadTypeScriptConfiguredProject(config, { boundary, batch }));
            for (const [i, project] of parsed.entries()) {
                assert.deepEqual(project, loadTypeScriptConfiguredProject(configs[i], { boundary }));
            }
            previous = batch.verified;
            return parsed;
        } finally { batch.close(); }
    };
    const first = parse();
    assert.equal(parse()[0], first[0]);
    write(path.join(root, 'a/added.ts'), 'export const added = 1;');
    assert.equal(parse()[0].fileNames.length, 2);
    writeJson(base, { compilerOptions: { strict: false, types: [] } });
    assert.ok(parse().every(project => project.options.strict === false));
    write(path.join(root, 'base'), '{"compilerOptions":{"noLib":true}}');
    parse();
});
