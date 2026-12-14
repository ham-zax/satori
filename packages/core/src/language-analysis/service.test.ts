import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';
import { Parser } from 'web-tree-sitter';

import { createLanguageAnalysisService } from './service';
import { createIndexingChunkPlan, type IndexingAnalysisCapability } from './indexing-analysis';
import { getLanguageCapabilityDeclarations } from '../languages/capabilities';
import { buildSymbolRecordsForFile, resolveOwnerSymbolForChunk } from '../symbols/registry';

const localRequire = createRequire(__filename);

test('production-ready parser capabilities resolve to structural analysis backends', () => {
    const analyzer = createLanguageAnalysisService();
    const productionReady = getLanguageCapabilityDeclarations()
        .filter((declaration) => declaration.parserCapability === 'production_ready');

    for (const declaration of productionReady) {
        assert.equal(
            analyzer.getStrategyForLanguage(declaration.languageId).structural,
            true,
            declaration.languageId,
        );
    }
});

test('language analysis routes TypeScript through Oxc with structural evidence', async () => {
    const analyzer = createLanguageAnalysisService({ chunkSize: 2500, chunkOverlap: 300 });
    const source = [
        "import type { Input } from './types';",
        "export { helper } from './helper';",
        'export async function run(input: Input) {',
        '    return helper(input);',
        '}',
    ].join('\n');

    const result = await analyzer.analyze({
        content: source,
        language: 'typescript',
        relativePath: 'src/run.ts',
    });

    assert.equal(result.backend, 'oxc');
    assert.equal(result.structuralStatus, 'complete');
    assert.ok(!('structuralReason' in result));
    assert.ok(result.symbols.some((symbol) => symbol.kind === 'function' && symbol.name === 'run'));
    assert.ok(result.moduleBindings.some((binding) => (
        binding.kind === 'import'
        && binding.moduleSpecifier === './types'
        && binding.typeOnly
    )));
    assert.ok(result.moduleBindings.some((binding) => (
        binding.kind === 'reexport'
        && binding.moduleSpecifier === './helper'
    )));
    assert.ok(result.callSites.some((call) => call.calleeName === 'helper'));
    assert.ok(result.chunks.some((chunk) => chunk.metadata.symbolLabel?.includes('run')));
});

test('Oxc callable expressions are navigation symbols and suppress local scalar variables', async () => {
    const analyzer = createLanguageAnalysisService();
    const result = await analyzer.analyze({
        content: [
            'const run = () => { const temporary = 1; return helper(temporary); };',
            'class Service { execute = function () { return helper(); }; }',
            'const moduleConstant = 1;',
        ].join('\n'),
        language: 'typescript',
        relativePath: 'src/callables.ts',
    });

    assert.ok(result.symbols.some((symbol) => symbol.kind === 'function' && symbol.name === 'run'));
    assert.ok(result.symbols.some((symbol) => (
        symbol.kind === 'method'
        && symbol.name === 'execute'
        && symbol.qualifiedName === 'Service.execute'
    )));
    assert.ok(result.symbols.some((symbol) => symbol.kind === 'variable' && symbol.name === 'moduleConstant'));
    assert.ok(!result.symbols.some((symbol) => symbol.name === 'temporary'));
    assert.equal(result.callSites.filter((call) => call.calleeName === 'helper').length, 2);
});

test('nested callable declarations publish a concrete owner for search navigation', async () => {
    const analyzer = createLanguageAnalysisService();
    const source = [
        '(() => {',
        '    const temporary = 1;',
        '    const buildSnapshot = (): number => {',
        '        return temporary;',
        '    };',
        '    return buildSnapshot();',
        '})();',
    ].join('\n');
    const result = await analyzer.analyze({
        content: source,
        language: 'typescript',
        relativePath: 'src/bridge.ts',
    });

    assert.equal(result.structuralStatus, 'complete');
    assert.ok(!result.symbols.some((symbol) => symbol.name === 'temporary'));
    const extracted = result.symbols.find((symbol) => symbol.name === 'buildSnapshot');
    assert.equal(extracted?.kind, 'function');
    assert.equal(extracted?.span.startLine, 3);

    const records = buildSymbolRecordsForFile({
        relativePath: 'src/bridge.ts',
        language: 'typescript',
        content: source,
        fileHash: 'bridge-hash',
        extractorVersion: 'test',
        chunks: [...result.chunks],
        extractedSymbols: result.symbols,
    });
    const matchingChunk = result.chunks.find((chunk) => chunk.metadata.symbolLabel?.includes('buildSnapshot'));
    assert.ok(matchingChunk);
    const owner = resolveOwnerSymbolForChunk({ chunk: matchingChunk, symbols: records });
    assert.equal(owner.name, 'buildSnapshot');
    assert.equal(owner.kind, 'function');
});

test('language analysis classifies direct, member, and constructor calls explicitly', async () => {
    const analyzer = createLanguageAnalysisService();
    const result = await analyzer.analyze({
        content: 'run(); service.run(); new Service();',
        language: 'typescript',
        relativePath: 'src/calls.ts',
    });

    assert.deepEqual(result.callSites.map((call) => [call.calleeName, call.kind]), [
        ['run', 'direct'],
        ['run', 'member'],
        ['Service', 'constructor'],
    ]);
});

test('Tree-sitter emits typed member and constructor call evidence', async () => {
    const analyzer = createLanguageAnalysisService();
    const result = await analyzer.analyze({
        content: 'class Example { void run() { service.save(); new Service(); } }',
        language: 'java',
        relativePath: 'src/Example.java',
    });

    assert.deepEqual(result.callSites.map((call) => [call.calleeName, call.kind]), [
        ['save', 'member'],
        ['Service', 'constructor'],
    ]);
});

test('language analysis does not throw when input normalization fails', async () => {
    const analyzer = createLanguageAnalysisService();
    let languageReads = 0;
    const input = {
        content: 'source remains available',
        relativePath: 'src/unknown.txt',
        get language(): string {
            languageReads += 1;
            throw new Error('injected normalization failure');
        },
    };

    const result = await analyzer.analyze(input);

    assert.equal(result.structuralStatus, 'recovered');
    assert.equal(result.structuralReason, 'analysis_failure');
    assert.ok(result.chunks.some((chunk) => chunk.content.includes('source remains available')));
    assert.equal(languageReads, 2);
});

test('invalid overlap input still produces bounded searchable chunks', async () => {
    const analyzer = createLanguageAnalysisService({
        chunkSize: 12,
        chunkOverlap: Symbol('invalid overlap') as unknown as number,
    });
    const source = 'alpha beta gamma delta epsilon';

    const result = await analyzer.analyze({
        content: source,
        language: 'text',
        relativePath: 'notes/recovery.txt',
    });

    assert.equal(result.backend, 'bounded_text');
    assert.equal(result.structuralStatus, 'unsupported');
    assert.equal(result.structuralReason, 'unsupported_language');
    assert.ok(result.chunks.length > 1);
    assert.ok(result.chunks.every((chunk) => Buffer.byteLength(chunk.content, 'utf8') <= 12));
    assert.ok(result.chunks.every((chunk) => chunk.metadata.filePath === 'notes/recovery.txt'));
    assert.equal(result.chunks[0]?.metadata.startByte, 0);
    assert.equal(result.chunks.at(-1)?.metadata.endByte, Buffer.byteLength(source, 'utf8'));
});

for (const overlap of [Number.NaN, Number.POSITIVE_INFINITY]) {
    test(`language analysis bounds non-finite chunk overlap ${String(overlap)}`, async () => {
        const analyzer = createLanguageAnalysisService({ chunkSize: 2500, chunkOverlap: overlap });
        const source = 'x'.repeat(6000);
        const result = await analyzer.analyze({ content: source, language: 'text', relativePath: 'large.txt' });

        assert.ok(result.chunks.length >= 3);
        assert.ok(result.chunks.length < 10);
        assert.equal(result.chunks[0]?.metadata.startByte, 0);
        assert.equal(result.chunks.at(-1)?.metadata.endByte, 6000);
    });
}

test('Oxc infrastructure exceptions degrade to searchable recovered text', async () => {
    const analyzer = createLanguageAnalysisService();
    let reads = 0;
    const input = {
        language: 'typescript',
        relativePath: 'src/run.ts',
        get content(): string {
            reads += 1;
            if (reads === 1) throw new Error('injected Oxc failure');
            return 'export function run() { return 1; }';
        },
    };

    const result = await analyzer.analyze(input);

    assert.equal(result.backend, 'oxc');
    assert.equal(result.structuralStatus, 'recovered');
    assert.equal(result.structuralReason, 'analysis_failure');
    assert.deepEqual(result.symbols, []);
    assert.ok(result.chunks.some((chunk) => chunk.content.includes('function run')));
});

test('language analysis preserves same-line duplicate TypeScript declarations by byte span', async () => {
    const analyzer = createLanguageAnalysisService();
    const result = await analyzer.analyze({
        content: 'function duplicate() {} function duplicate() {}',
        language: 'typescript',
        relativePath: 'src/duplicates.ts',
    });

    const duplicates = result.symbols.filter((symbol) => symbol.name === 'duplicate');
    assert.equal(duplicates.length, 2);
    assert.notEqual(duplicates[0].span.startByte, duplicates[1].span.startByte);
});

test('Oxc emits declaration-only TypeScript signatures as distinct exact symbols', async () => {
    const analyzer = createLanguageAnalysisService();
    const result = await analyzer.analyze({
        content: [
            'declare function parse(value: string): string;',
            'function parse(value: number): number;',
            'function parse(value: string | number) { return String(value); }',
            'interface Reader {',
            '    read(value: string): string;',
            '    read(value: Uint8Array): string;',
            '}',
            'abstract class Base {',
            '    abstract load(value: string): number;',
            '    concrete() { return 1; }',
            '}',
        ].join('\n'),
        language: 'typescript',
        relativePath: 'src/declarations.ts',
    });

    const parseSymbols = result.symbols.filter((symbol) => symbol.name === 'parse');
    assert.equal(parseSymbols.length, 3);
    assert.ok(parseSymbols.every((symbol) => (
        symbol.kind === 'function'
        && symbol.qualifiedName === 'parse'
        && symbol.parentQualifiedNamePath?.length === 0
    )));
    assert.equal(new Set(parseSymbols.map((symbol) => symbol.span.startByte)).size, 3);

    const readSymbols = result.symbols.filter((symbol) => symbol.name === 'read');
    assert.equal(readSymbols.length, 2);
    assert.ok(readSymbols.every((symbol) => (
        symbol.kind === 'method'
        && symbol.qualifiedName === 'Reader.read'
        && symbol.parentQualifiedNamePath?.join('.') === 'Reader'
    )));
    assert.equal(new Set(readSymbols.map((symbol) => symbol.span.startByte)).size, 2);

    const load = result.symbols.find((symbol) => symbol.name === 'load');
    assert.equal(load?.kind, 'method');
    assert.equal(load?.qualifiedName, 'Base.load');
    assert.deepEqual(load?.parentQualifiedNamePath, ['Base']);
    assert.deepEqual(result.callSites.map((call) => call.calleeName), ['String']);
});

test('Oxc emits identifier namespaces and reparents only their lexical descendants', async () => {
    const analyzer = createLanguageAnalysisService();
    const result = await analyzer.analyze({
        content: [
            'export function outside() {}',
            'namespace Billing {',
            '    export class Invoice {}',
            '    export interface Reader {}',
            '    export function run() {}',
            '    export const value = 1;',
            '    export function parse(value: string): string;',
            '    export function parse(value: string) { return value; }',
            '    namespace Inner { export function nested() {} }',
            '}',
            'namespace Billing { export function reopened() {} }',
            'declare module "ambient" { export function external(): void; }',
        ].join('\n'),
        language: 'typescript',
        relativePath: 'src/namespaces.ts',
    });

    const billing = result.symbols.filter((symbol) => (
        symbol.kind === 'namespace' && symbol.qualifiedName === 'Billing'
    ));
    assert.equal(billing.length, 2);
    assert.equal(new Set(billing.map((symbol) => symbol.span.startByte)).size, 2);

    for (const name of ['Invoice', 'Reader', 'run', 'value', 'parse', 'reopened']) {
        const matches = result.symbols.filter((symbol) => symbol.name === name);
        assert.ok(matches.length >= 1, name);
        assert.ok(matches.every((symbol) => (
            symbol.qualifiedName === `Billing.${name}`
            && symbol.parentQualifiedNamePath?.join('.') === 'Billing'
        )), name);
    }

    const inner = result.symbols.find((symbol) => symbol.name === 'Inner');
    assert.equal(inner?.kind, 'namespace');
    assert.equal(inner?.qualifiedName, 'Billing.Inner');
    assert.deepEqual(inner?.parentQualifiedNamePath, ['Billing']);

    const nested = result.symbols.find((symbol) => symbol.name === 'nested');
    assert.equal(nested?.qualifiedName, 'Billing.Inner.nested');
    assert.deepEqual(nested?.parentQualifiedNamePath, ['Billing', 'Inner']);

    const outside = result.symbols.find((symbol) => symbol.name === 'outside');
    assert.equal(outside?.qualifiedName, 'outside');
    assert.deepEqual(outside?.parentQualifiedNamePath, []);

    assert.ok(!result.symbols.some((symbol) => (
        symbol.kind === 'namespace' && symbol.name === 'ambient'
    )));
    const external = result.symbols.find((symbol) => symbol.name === 'external');
    assert.equal(external?.qualifiedName, 'external');
    assert.deepEqual(external?.parentQualifiedNamePath, []);
});

test('Oxc UTF-16 offsets become exact UTF-8 symbol byte spans', async () => {
    const analyzer = createLanguageAnalysisService();
    const source = 'const greeting = "é";\nexport function run() { return "你好"; }\n';
    const result = await analyzer.analyze({
        content: source,
        language: 'typescript',
        relativePath: 'src/unicode.ts',
    });

    const run = result.symbols.find((symbol) => symbol.name === 'run');
    assert.ok(run?.span.startByte !== undefined);
    assert.ok(run?.span.endByte !== undefined);
    const expectedStart = Buffer.byteLength(source.slice(0, source.indexOf('function')));
    const declarationEnd = source.indexOf('\n', source.indexOf('function'));
    const expectedEnd = Buffer.byteLength(source.slice(0, declarationEnd));

    assert.equal(run.span.startByte, expectedStart);
    assert.equal(run.span.endByte, expectedEnd);
    assert.equal(
        Buffer.from(source).subarray(run.span.startByte, run.span.endByte).toString('utf8'),
        'function run() { return "你好"; }',
    );
    assert.ok(result.chunks.some((chunk) => (
        chunk.metadata.symbolLabel === 'function run'
        && chunk.content === 'function run() { return "你好"; }'
    )));
});

test('language analysis keeps imports and module-level text searchable beside symbol chunks', async () => {
    const analyzer = createLanguageAnalysisService({ chunkSize: 40, chunkOverlap: 5 });
    const result = await analyzer.analyze({
        content: "import { helper } from './helper';\n\n// module policy\nexport function run() { return helper(); }\n",
        language: 'typescript',
        relativePath: 'src/run.ts',
    });

    assert.ok(result.chunks.some((chunk) => chunk.content.includes("from './helper'")));
    assert.ok(result.chunks.some((chunk) => chunk.content.includes('module policy')));
    assert.ok(result.chunks.some((chunk) => chunk.metadata.symbolLabel === 'function run'));
});

test('indexing analysis defers chunk text and recreates complete eager chunks', async () => {
    const service = createLanguageAnalysisService({ chunkSize: 24, chunkOverlap: 7 });
    const indexing = service as typeof service & IndexingAnalysisCapability;
    const samples = [
        { relativePath: 'nested.ts', language: 'typescript', content: 'function outer() { function inner() { return "😀"; } }\n' },
        { relativePath: 'notes.txt', language: 'text', content: 'plain text stays searchable\n' },
    ];
    try {
        for (const input of samples) {
            const [eager, deferred] = await Promise.all([
                service.analyze(input),
                indexing.analyzeForIndexing(input),
            ]);
            assert.equal('chunks' in deferred, false);
            assert.deepEqual(
                [...createIndexingChunkPlan({
                    content: input.content,
                    relativePath: input.relativePath,
                    language: input.language,
                    symbols: deferred.symbols,
                    result: deferred,
                }).chunks()],
                eager.chunks,
            );
            const deferredEvidence = Object.fromEntries(
                Object.entries(deferred).filter(([key]) => key !== 'chunkPlan'),
            );
            const eagerEvidence = Object.fromEntries(
                Object.entries(eager).filter(([key]) => key !== 'chunks'),
            );
            assert.deepEqual(deferredEvidence, eagerEvidence);
        }

        const recoveredInput = () => {
            let languageReads = 0;
            return {
                content: 'recovered fallback text remains searchable',
                relativePath: 'notes/recovered.txt',
                get language(): string {
                    languageReads++;
                    if (languageReads === 1) throw new Error('injected input normalization failure');
                    return 'text';
                },
            };
        };
        const eagerRecovered = await service.analyze(recoveredInput());
        const deferredRecovered = await indexing.analyzeForIndexing(recoveredInput());
        assert.equal(deferredRecovered.structuralStatus, 'recovered');
        assert.equal('chunks' in deferredRecovered, false);
        assert.deepEqual(
            [...createIndexingChunkPlan({
                content: 'recovered fallback text remains searchable',
                relativePath: 'notes/recovered.txt',
                language: 'text',
                symbols: deferredRecovered.symbols,
                result: deferredRecovered,
            }).chunks()],
            eagerRecovered.chunks,
        );
    } finally {
        await service.dispose?.();
    }
});

test('language analysis chunk boundaries preserve UTF-8 text', async () => {
    const analyzer = createLanguageAnalysisService({ chunkSize: 7, chunkOverlap: 2 });
    const source = 'const message = "你好世界";';
    const result = await analyzer.analyze({
        content: source,
        language: 'typescript',
        relativePath: 'src/message.ts',
    });

    assert.ok(result.chunks.length > 1);
    assert.ok(result.chunks.every((chunk) => !chunk.content.includes('\ufffd')));
});

test('Rust impl methods retain their implemented type as qualified ownership', async () => {
    const analyzer = createLanguageAnalysisService();
    const result = await analyzer.analyze({
        content: 'pub struct Stack;\nimpl Stack { pub fn push(&mut self) {} }\n',
        language: 'rust',
        relativePath: 'src/stack.rs',
    });

    const method = result.symbols.find((symbol) => symbol.kind === 'method' && symbol.name === 'push');
    assert.equal(method?.qualifiedName, 'Stack.push');
    assert.deepEqual(method?.parentQualifiedNamePath, ['Stack']);
});

test('Rust modules, trait methods, and generic impl methods retain structural ownership', async () => {
    const analyzer = createLanguageAnalysisService();
    const result = await analyzer.analyze({
        content: [
            'mod storage { pub fn load() {} }',
            'trait Runner { fn run(&self); }',
            'struct Boxed<T>(T);',
            'impl<T> Boxed<T> { fn get(&self) {} }',
        ].join('\n'),
        language: 'rust',
        relativePath: 'src/lib.rs',
    });

    assert.ok(result.symbols.some((symbol) => symbol.kind === 'module' && symbol.name === 'storage'));
    assert.ok(result.symbols.some((symbol) => (
        symbol.kind === 'method' && symbol.qualifiedName === 'Runner.run'
    )));
    assert.ok(result.symbols.some((symbol) => (
        symbol.kind === 'method' && symbol.qualifiedName === 'Boxed.get'
    )));
});

test('Rust emits module aliases, unions, and macros while excluding callable-local definitions', async () => {
    const analyzer = createLanguageAnalysisService();
    const result = await analyzer.analyze({
        content: [
            'mod storage {',
            '    pub type ItemId = u64;',
            '    pub union Payload { number: u32 }',
            '    macro_rules! build { () => {} }',
            '    pub fn load() {}',
            '}',
            'type RootId = String;',
            'union RootPayload { number: u32 }',
            'macro_rules! root_macro { () => {} }',
            'fn outer() {',
            '    type Local = u8;',
            '    struct LocalStruct;',
            '    macro_rules! local_macro { () => {} }',
            '}',
        ].join('\n'),
        language: 'rust',
        relativePath: 'src/definitions.rs',
    });

    assert.deepEqual(
        result.symbols.map((symbol) => [symbol.kind, symbol.qualifiedName]),
        [
            ['module', 'storage'],
            ['type', 'storage.ItemId'],
            ['type', 'storage.Payload'],
            ['macro', 'storage.build'],
            ['function', 'storage.load'],
            ['type', 'RootId'],
            ['type', 'RootPayload'],
            ['macro', 'root_macro'],
            ['function', 'outer'],
        ],
    );
});

test('Go types, interfaces, and receiver methods retain structural ownership', async () => {
    const analyzer = createLanguageAnalysisService();
    const result = await analyzer.analyze({
        content: [
            'package service',
            'type Service struct {}',
            'type Runner interface { Run() }',
            'func (service *Service) Run() {}',
        ].join('\n'),
        language: 'go',
        relativePath: 'service.go',
    });

    assert.ok(result.symbols.some((symbol) => symbol.kind === 'struct' && symbol.name === 'Service'));
    assert.ok(result.symbols.some((symbol) => symbol.kind === 'interface' && symbol.name === 'Runner'));
    assert.ok(result.symbols.some((symbol) => (
        symbol.kind === 'method' && symbol.qualifiedName === 'Service.Run'
    )));
});

test('Go excludes callable-local named types while preserving top-level definitions', async () => {
    const analyzer = createLanguageAnalysisService();
    const result = await analyzer.analyze({
        content: [
            'package sample',
            'type Public struct {}',
            'func outer() { type Local struct {} }',
        ].join('\n'),
        language: 'go',
        relativePath: 'sample.go',
    });

    assert.deepEqual(
        result.symbols.map((symbol) => [symbol.kind, symbol.qualifiedName]),
        [
            ['struct', 'Public'],
            ['function', 'outer'],
        ],
    );
});

test('C# block and file-scoped namespaces reparent only their governed declarations', async () => {
    const analyzer = createLanguageAnalysisService();
    const block = await analyzer.analyze({
        content: [
            'namespace Billing {',
            '    public class Invoice { public void Run() {} }',
            '}',
            'namespace Billing { public class Reopened {} }',
            'public class Outside {}',
        ].join('\n'),
        language: 'csharp',
        relativePath: 'src/Billing.cs',
    });
    assert.deepEqual(
        block.symbols.map((symbol) => [symbol.kind, symbol.qualifiedName]),
        [
            ['namespace', 'Billing'],
            ['class', 'Billing.Invoice'],
            ['method', 'Billing.Invoice.Run'],
            ['namespace', 'Billing'],
            ['class', 'Billing.Reopened'],
            ['class', 'Outside'],
        ],
    );

    const fileScoped = await analyzer.analyze({
        content: [
            'namespace Billing.Inner;',
            'public class Worker { public void Work() {} }',
        ].join('\n'),
        language: 'csharp',
        relativePath: 'src/Worker.cs',
    });
    assert.deepEqual(
        fileScoped.symbols.map((symbol) => [symbol.kind, symbol.qualifiedName]),
        [
            ['namespace', 'Billing.Inner'],
            ['class', 'Billing.Inner.Worker'],
            ['method', 'Billing.Inner.Worker.Work'],
        ],
    );
});

test('Java audit preserves repository definitions while excluding callable-local classes', async () => {
    const analyzer = createLanguageAnalysisService();
    const result = await analyzer.analyze({
        content: [
            'class Public {',
            '    void run() { class Local { void hidden() {} } }',
            '}',
            'interface Reader { void read(); }',
            'enum Mode { A }',
        ].join('\n'),
        language: 'java',
        relativePath: 'src/Sample.java',
    });

    assert.deepEqual(
        result.symbols.map((symbol) => [symbol.kind, symbol.qualifiedName]),
        [
            ['class', 'Public'],
            ['method', 'Public.run'],
            ['interface', 'Reader'],
            ['method', 'Reader.read'],
            ['enum', 'Mode'],
        ],
    );
});

test('Scala packages, enums, and types retain bounded lexical ownership', async () => {
    const analyzer = createLanguageAnalysisService();
    const block = await analyzer.analyze({
        content: [
            'package billing { class Invoice {} }',
            'class Outside {}',
        ].join('\n'),
        language: 'scala',
        relativePath: 'src/Block.scala',
    });
    assert.deepEqual(
        block.symbols.map((symbol) => [symbol.kind, symbol.qualifiedName]),
        [
            ['namespace', 'billing'],
            ['class', 'billing.Invoice'],
            ['class', 'Outside'],
        ],
    );

    const chained = await analyzer.analyze({
        content: [
            'package billing',
            'package internal',
            'class Worker {}',
        ].join('\n'),
        language: 'scala',
        relativePath: 'src/Chained.scala',
    });
    assert.deepEqual(
        chained.symbols.map((symbol) => [symbol.kind, symbol.qualifiedName]),
        [
            ['namespace', 'billing'],
            ['namespace', 'billing.internal'],
            ['class', 'billing.internal.Worker'],
        ],
    );

    const flat = await analyzer.analyze({
        content: [
            'package billing.core',
            'enum Mode { case Fast, Safe }',
            'type ItemId = String',
            'class Service { def run(): Unit = {} }',
            'def outer(): Unit = { type Local = Int; def hidden(): Unit = {} }',
        ].join('\n'),
        language: 'scala',
        relativePath: 'src/Flat.scala',
    });
    assert.deepEqual(
        flat.symbols.map((symbol) => [symbol.kind, symbol.qualifiedName]),
        [
            ['namespace', 'billing.core'],
            ['enum', 'billing.core.Mode'],
            ['type', 'billing.core.ItemId'],
            ['class', 'billing.core.Service'],
            ['method', 'billing.core.Service.run'],
            ['function', 'billing.core.outer'],
        ],
    );
});

test('Scala emits only direct named package bindings', async () => {
    const analyzer = createLanguageAnalysisService();
    const result = await analyzer.analyze({
        content: [
            'package billing.core',
            'val top = 1',
            'var mutable = 2',
            'given ordering: Ordering[Int] = Ordering.Int',
            'val (left, right) = (1, 2)',
            'given Ordering[String] = Ordering.String',
            'class Service { val field = 1; def run(): Unit = { val local = 2 } }',
            'def outer(): Unit = { val localTop = 3 }',
        ].join('\n'),
        language: 'scala',
        relativePath: 'src/Bindings.scala',
    });

    assert.deepEqual(
        result.symbols
            .filter((symbol) => symbol.kind === 'constant' || symbol.kind === 'variable')
            .map((symbol) => [symbol.kind, symbol.qualifiedName]),
        [
            ['constant', 'billing.core.top'],
            ['variable', 'billing.core.mutable'],
            ['variable', 'billing.core.ordering'],
        ],
    );
});

test('Python decorated definitions include their decorators in the symbol span', async () => {
    const analyzer = createLanguageAnalysisService();
    const source = '@registered\ndef run():\n    return 1\n';
    const result = await analyzer.analyze({
        content: source,
        language: 'python',
        relativePath: 'src/service.py',
    });

    const run = result.symbols.find((symbol) => symbol.name === 'run');
    assert.equal(run?.span.startLine, 1);
    assert.equal(run?.span.startByte, 0);
});

test('Python emits only direct simple module assignments as navigation variables', async () => {
    const analyzer = createLanguageAnalysisService();
    const source = [
        'cache = {}',
        'MAX_RETRIES = 3',
        'DEFAULT_TIMEOUT: float = 5.0',
        'T = TypeVar("T")',
        'a, b = (1, 2)',
        'obj.value = 3',
        'class Service:',
        '    class_value = 1',
        '    def run(self):',
        '        local = 2',
        '        return local',
        '@registered',
        'def decorated():',
        '    return True',
    ].join('\n');
    const result = await analyzer.analyze({
        content: source,
        language: 'python',
        relativePath: 'src/settings.py',
    });

    const variables = result.symbols.filter((symbol) => symbol.kind === 'variable');
    assert.deepEqual(variables.map((symbol) => symbol.name), [
        'cache',
        'MAX_RETRIES',
        'DEFAULT_TIMEOUT',
        'T',
    ]);
    assert.ok(variables.every((symbol) => (
        symbol.qualifiedName === symbol.name
        && symbol.parentQualifiedNamePath?.length === 0
    )));
    assert.deepEqual(
        variables.map((symbol) => Buffer.from(source)
            .subarray(symbol.span.startByte, symbol.span.endByte)
            .toString('utf8')),
        [
            'cache = {}',
            'MAX_RETRIES = 3',
            'DEFAULT_TIMEOUT: float = 5.0',
            'T = TypeVar("T")',
        ],
    );
    for (const variable of variables) {
        assert.ok(result.chunks.some((chunk) => chunk.metadata.symbolLabel === `variable ${variable.name}`));
    }

    for (const excluded of ['a', 'b', 'value', 'class_value', 'local']) {
        assert.ok(!variables.some((symbol) => symbol.name === excluded), excluded);
    }
    assert.ok(!result.moduleBindings.some((binding) => (
        binding.kind === 'export'
        && variables.some((symbol) => symbol.name === binding.exportedName)
    )));

    const decorated = result.symbols.find((symbol) => symbol.name === 'decorated');
    assert.equal(decorated?.span.startLine, 12);
    assert.equal(decorated?.span.startByte, Buffer.byteLength(source.split('\n').slice(0, 11).join('\n') + '\n'));
});

test('Python nested functions inside methods remain local functions and plain imports are retained', async () => {
    const analyzer = createLanguageAnalysisService();
    const result = await analyzer.analyze({
        content: [
            'import package',
            'import package.module as alias',
            'class Service:',
            '    def run(self):',
            '        def helper():',
            '            return 1',
            '        return helper()',
        ].join('\n'),
        language: 'python',
        relativePath: 'src/service.py',
    });

    assert.ok(result.symbols.some((symbol) => (
        symbol.kind === 'method' && symbol.qualifiedName === 'Service.run'
    )));
    assert.ok(result.symbols.some((symbol) => (
        symbol.kind === 'function' && symbol.name === 'helper'
    )));
    assert.ok(!result.symbols.some((symbol) => symbol.qualifiedName === 'Service.helper'));
    assert.deepEqual(
        result.moduleBindings
            .filter((binding) => binding.kind === 'import')
            .map((binding) => binding.moduleSpecifier),
        ['package', 'package.module'],
    );
});

test('Python import statement aliases are retained as local module bindings', async () => {
    const analyzer = createLanguageAnalysisService();
    const result = await analyzer.analyze({
        content: [
            'import package.rules as rules',
            'import package.utils',
        ].join('\n'),
        language: 'python',
        relativePath: 'src/service.py',
    });

    const aliased = result.moduleBindings.find((binding) => (
        binding.kind === 'import'
        && binding.moduleSpecifier === 'package.rules'
    ));
    assert.ok(aliased);
    assert.equal(aliased?.localName, 'rules');

    const plain = result.moduleBindings.find((binding) => (
        binding.kind === 'import'
        && binding.moduleSpecifier === 'package.utils'
    ));
    assert.ok(plain);
    assert.equal(plain?.localName, undefined);
});

test('Python methods in a class nested inside a function use the nearest declaration container', async () => {
    const analyzer = createLanguageAnalysisService();
    const result = await analyzer.analyze({
        content: [
            'def outer():',
            '    class Worker:',
            '        def run(self):',
            '            return True',
        ].join('\n'),
        language: 'python',
        relativePath: 'src/worker.py',
    });

    assert.ok(result.symbols.some((symbol) => (
        symbol.kind === 'method' && symbol.qualifiedName === 'outer.Worker.run'
    )));
});

test('C++ class member functions are methods owned by their class', async () => {
    const analyzer = createLanguageAnalysisService();
    const result = await analyzer.analyze({
        content: 'class Service { public: int run() { return 1; } };\n',
        language: 'cpp',
        relativePath: 'src/service.cpp',
    });

    assert.ok(result.symbols.some((symbol) => (
        symbol.kind === 'method' && symbol.qualifiedName === 'Service.run'
    )));
});

test('C++ qualified out-of-class definitions retain method ownership', async () => {
    const analyzer = createLanguageAnalysisService();
    const result = await analyzer.analyze({
        content: 'class Service { public: int run(); };\nint Service::run() { return 1; }\n',
        language: 'cpp',
        relativePath: 'src/service.cpp',
    });

    assert.ok(result.symbols.some((symbol) => (
        symbol.kind === 'method' && symbol.qualifiedName === 'Service.run'
    )));
});

test('C++ macro-wrapped definitions retain distinct names and class ownership', async () => {
    const content = fs.readFileSync(path.join(__dirname, '__fixtures__/cpp-macro-definitions.cpp'), 'utf8');
    const result = await createLanguageAnalysisService().analyze({
        content, language: 'cpp', relativePath: 'src/macros.cpp',
    });
    const definitions = result.symbols.filter((symbol) => symbol.kind === 'function' || symbol.kind === 'method');
    assert.deepEqual(
        definitions.filter((symbol) => [5, 6, 7].includes(symbol.span.startLine))
            .map((symbol) => [symbol.name, symbol.qualifiedName, symbol.kind]),
        [
            ['first_caller', 'first_caller', 'function'],
            ['later_function', 'later_function', 'function'],
            ['Reload', 'Cls.Reload', 'method'],
        ],
    );
    for (const name of ['ordinary', 'pick', 'PAIR', 'WRAP']) {
        assert.ok(definitions.some((symbol) => symbol.name === name), name);
    }
    for (const name of ['FNAME', '__API_HOOK', 'alpha', 'beta', 'Name', 'proto_only', 'k']) {
        assert.ok(!definitions.some((symbol) => symbol.name === name), name);
    }
});

test('C++ emits bounded declarations, typedefs, and unions without callable-local noise', async () => {
    const analyzer = createLanguageAnalysisService();
    const source = [
        'int declared(int value);',
        'int first(), second();',
        'typedef struct { int value; } Item;',
        'typedef struct Named { int value; } Alias;',
        'union Payload { int number; char text[8]; };',
        'class Worker { void run(); };',
        'void Worker::run() {}',
        'void outer() {',
        '    void localPrototype();',
        '    typedef int LocalId;',
        '    struct LocalType {};',
        '    auto local = []() {};',
        '}',
    ].join('\n');
    const result = await analyzer.analyze({
        content: source,
        language: 'cpp',
        relativePath: 'src/parity.cpp',
    });

    const expected = new Map([
        ['declared', 'function'],
        ['first', 'function'],
        ['second', 'function'],
        ['Item', 'type'],
        ['Named', 'struct'],
        ['Alias', 'type'],
        ['Payload', 'type'],
        ['Worker', 'class'],
        ['outer', 'function'],
    ]);
    for (const [name, kind] of expected) {
        assert.ok(result.symbols.some((symbol) => symbol.name === name && symbol.kind === kind), name);
    }
    const workerRuns = result.symbols.filter((symbol) => (
        symbol.kind === 'method' && symbol.qualifiedName === 'Worker.run'
    ));
    assert.equal(workerRuns.length, 2);
    assert.equal(new Set(workerRuns.map((symbol) => symbol.span.startByte)).size, 2);

    const sourceSlice = (name: string): string => {
        const symbol = result.symbols.find((candidate) => candidate.name === name);
        assert.ok(symbol?.span.startByte !== undefined && symbol.span.endByte !== undefined, name);
        return Buffer.from(source)
            .subarray(symbol.span.startByte, symbol.span.endByte)
            .toString('utf8');
    };
    assert.equal(sourceSlice('declared'), 'int declared(int value);');
    assert.equal(sourceSlice('first'), 'first()');
    assert.equal(sourceSlice('second'), 'second()');
    assert.equal(sourceSlice('Item'), 'typedef struct { int value; } Item;');

    for (const excluded of ['localPrototype', 'LocalId', 'LocalType', 'local']) {
        assert.ok(!result.symbols.some((symbol) => symbol.name === excluded), excluded);
    }
});

test('C++ namespaces reparent lexical descendants without reclassifying free functions', async () => {
    const analyzer = createLanguageAnalysisService();
    const result = await analyzer.analyze({
        content: [
            'void outside() {}',
            'namespace A {',
            '    class Item { void run(); };',
            '    void free_fn() {}',
            '    namespace B { struct Nested {}; }',
            '    void Item::run() {}',
            '}',
            'namespace A::B::C { class Deep {}; void deep_fn() {} }',
            'namespace A { class Item2 {}; }',
        ].join('\n'),
        language: 'cpp',
        relativePath: 'src/namespaces.cpp',
    });

    const namespaceA = result.symbols.filter((symbol) => (
        symbol.kind === 'namespace' && symbol.qualifiedName === 'A'
    ));
    assert.equal(namespaceA.length, 2);
    assert.equal(new Set(namespaceA.map((symbol) => symbol.span.startByte)).size, 2);

    const namespaceB = result.symbols.find((symbol) => (
        symbol.kind === 'namespace' && symbol.name === 'B'
    ));
    assert.equal(namespaceB?.qualifiedName, 'A.B');
    assert.deepEqual(namespaceB?.parentQualifiedNamePath, ['A']);

    const namespaceC = result.symbols.find((symbol) => (
        symbol.kind === 'namespace' && symbol.name === 'C'
    ));
    assert.equal(namespaceC?.qualifiedName, 'A.B.C');
    assert.deepEqual(namespaceC?.parentQualifiedNamePath, ['A', 'B']);

    const expectedQualifiedNames = new Map([
        ['Item', 'A.Item'],
        ['free_fn', 'A.free_fn'],
        ['Nested', 'A.B.Nested'],
        ['Deep', 'A.B.C.Deep'],
        ['deep_fn', 'A.B.C.deep_fn'],
        ['Item2', 'A.Item2'],
    ]);
    for (const [name, qualifiedName] of expectedQualifiedNames) {
        assert.ok(result.symbols.some((symbol) => (
            symbol.name === name && symbol.qualifiedName === qualifiedName
        )), name);
    }
    assert.ok(result.symbols.some((symbol) => (
        symbol.kind === 'function' && symbol.qualifiedName === 'A.free_fn'
    )));
    assert.ok(result.symbols.some((symbol) => (
        symbol.kind === 'function' && symbol.qualifiedName === 'A.B.C.deep_fn'
    )));

    const itemRuns = result.symbols.filter((symbol) => symbol.qualifiedName === 'A.Item.run');
    assert.equal(itemRuns.length, 2);
    assert.ok(itemRuns.every((symbol) => symbol.kind === 'method'));

    const outside = result.symbols.find((symbol) => symbol.name === 'outside');
    assert.equal(outside?.qualifiedName, 'outside');
    assert.deepEqual(outside?.parentQualifiedNamePath, []);
});

test('language analysis parses large TypeScript files without native binding failures', async () => {
    const analyzer = createLanguageAnalysisService();
    const source = Array.from({ length: 5000 }, (_, index) => (
        `export function fn${index}() { return ${index}; }`
    )).join('\n');

    const result = await analyzer.analyze({
        content: source,
        language: 'typescript',
        relativePath: 'src/large.ts',
    });

    assert.equal(result.structuralStatus, 'complete');
    assert.equal(result.symbols.filter((symbol) => symbol.kind === 'function').length, 5000);
});

test('language analysis routes Python through Tree-sitter WASM', async () => {
    const analyzer = createLanguageAnalysisService();
    const result = await analyzer.analyze({
        content: 'class Service:\n    def run(self):\n        return 1\n',
        language: 'python',
        relativePath: 'src/service.py',
    });

    assert.equal(result.backend, 'tree_sitter_wasm');
    assert.equal(result.structuralStatus, 'complete');
    assert.ok(result.symbols.some((symbol) => symbol.kind === 'class' && symbol.name === 'Service'));
    assert.ok(result.symbols.some((symbol) => symbol.kind === 'method' && symbol.name === 'run'));
});

test('language aliases route through their structural parsers', async () => {
    const analyzer = createLanguageAnalysisService();
    const fixtures = [
        { language: 'py', path: 'service.py', source: 'def run():\n    return 1\n', name: 'run' },
        { language: 'rs', path: 'lib.rs', source: 'fn run() {}\n', name: 'run' },
        { language: 'cs', path: 'Service.cs', source: 'class Service {}\n', name: 'Service' },
        { language: 'c++', path: 'service.cpp', source: 'class Service {};\n', name: 'Service' },
    ];

    for (const fixture of fixtures) {
        const result = await analyzer.analyze({
            content: fixture.source,
            language: fixture.language,
            relativePath: fixture.path,
        });
        assert.equal(result.backend, 'tree_sitter_wasm');
        assert.equal(result.structuralStatus, 'complete');
        assert.ok(result.symbols.some((symbol) => symbol.name === fixture.name));
    }
});

test('missing Tree-sitter assets degrade to searchable recovered text', async () => {
    const analyzer = createLanguageAnalysisService({ assetRoot: '/definitely/missing/satori-assets' });
    const source = 'def run():\n    return 1\n';
    const result = await analyzer.analyze({
        content: source,
        language: 'python',
        relativePath: 'src/service.py',
    });

    assert.equal(result.backend, 'tree_sitter_wasm');
    assert.equal(result.structuralStatus, 'recovered');
    assert.equal(result.structuralReason, 'parser_unavailable');
    assert.deepEqual(result.symbols, []);
    assert.ok(result.chunks.some((chunk) => chunk.content.includes('def run')));
});

test('Tree-sitter retries a language load after a transient asset failure', async () => {
    const assetRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-tree-sitter-retry-'));
    const analyzer = createLanguageAnalysisService({ assetRoot });
    const input = {
        content: 'def run():\n    return 1\n',
        language: 'python',
        relativePath: 'src/service.py',
    };

    try {
        const unavailable = await analyzer.analyze(input);
        assert.equal(unavailable.structuralStatus, 'recovered');
        assert.equal(unavailable.structuralReason, 'parser_unavailable');

        fs.copyFileSync(
            localRequire.resolve('@vscode/tree-sitter-wasm/wasm/tree-sitter-python.wasm'),
            path.join(assetRoot, 'tree-sitter-python.wasm'),
        );

        const recovered = await analyzer.analyze(input);
        assert.equal(recovered.structuralStatus, 'complete');
        assert.ok(recovered.symbols.some((symbol) => symbol.name === 'run'));
    } finally {
        fs.rmSync(assetRoot, { recursive: true, force: true });
    }
});

test('Tree-sitter parse exceptions degrade as analysis failures', async () => {
    const analyzer = createLanguageAnalysisService();
    const originalParse = Parser.prototype.parse;
    Parser.prototype.parse = function injectedParseFailure(): never {
        throw new Error('injected parse failure');
    };

    try {
        const result = await analyzer.analyze({
            content: 'def run():\n    return 1\n',
            language: 'python',
            relativePath: 'src/service.py',
        });

        assert.equal(result.structuralStatus, 'recovered');
        assert.equal(result.structuralReason, 'analysis_failure');
    } finally {
        Parser.prototype.parse = originalParse;
    }
});

const wasmLanguageFixtures = [
    {
        language: 'go',
        relativePath: 'main.go',
        content: 'package main\nfunc run() int { return 1 }\n',
        expected: { kind: 'function', name: 'run' },
    },
    {
        language: 'rust',
        relativePath: 'src/lib.rs',
        content: 'pub struct Service;\nimpl Service { pub fn run(&self) -> i32 { 1 } }\n',
        expected: { kind: 'struct', name: 'Service' },
    },
    {
        language: 'java',
        relativePath: 'src/Service.java',
        content: 'class Service { int run() { return 1; } }\n',
        expected: { kind: 'class', name: 'Service' },
    },
    {
        language: 'csharp',
        relativePath: 'src/Service.cs',
        content: 'class Service { int Run() { return 1; } }\n',
        expected: { kind: 'class', name: 'Service' },
    },
    {
        language: 'cpp',
        relativePath: 'src/service.cpp',
        content: 'class Service {};\nint run() { return 1; }\n',
        expected: { kind: 'class', name: 'Service' },
    },
    {
        language: 'scala',
        relativePath: 'src/Service.scala',
        content: 'class Service { def run(): Int = 1 }\n',
        expected: { kind: 'class', name: 'Service' },
    },
] as const;

const wasmUnicodeSpanFixtures = [
    {
        language: 'python',
        relativePath: 'src/unicode.py',
        content: '# café 你好 😀\r\ndef run():\r\n    helper("你好😀")\r\n',
        symbolName: 'run',
        expectedSlice: 'def run():\r\n    helper("你好😀")',
        callName: 'helper',
        expectedCallSlice: 'helper("你好😀")',
        expectedStartColumn: 0,
    },
    {
        language: 'go',
        relativePath: 'unicode.go',
        content: '// café 你好 😀\r\npackage main\r\nfunc run() { helper() }\r\n',
        symbolName: 'run',
        expectedSlice: 'func run() { helper() }',
        callName: 'helper',
        expectedCallSlice: 'helper()',
        expectedStartColumn: 0,
    },
    {
        language: 'rust',
        relativePath: 'src/unicode.rs',
        content: '// café 你好 😀\r\nfn run() { helper(); }\r\n',
        symbolName: 'run',
        expectedSlice: 'fn run() { helper(); }',
        callName: 'helper',
        expectedCallSlice: 'helper()',
        expectedStartColumn: 0,
    },
    {
        language: 'java',
        relativePath: 'src/Unicode.java',
        content: '// café 你好 😀\r\nclass Unicode { void run() { helper(); } }\r\n',
        symbolName: 'run',
        expectedSlice: 'void run() { helper(); }',
        callName: 'helper',
        expectedCallSlice: 'helper()',
        expectedStartColumn: 16,
    },
    {
        language: 'csharp',
        relativePath: 'src/Unicode.cs',
        content: '// café 你好 😀\r\nclass Unicode { void Run() { Helper(); } }\r\n',
        symbolName: 'Run',
        expectedSlice: 'void Run() { Helper(); }',
        callName: 'Helper',
        expectedCallSlice: 'Helper()',
        expectedStartColumn: 16,
    },
    {
        language: 'cpp',
        relativePath: 'src/unicode.cpp',
        content: '// café 你好 😀\r\nvoid run() { helper(); }\r\n',
        symbolName: 'run',
        expectedSlice: 'void run() { helper(); }',
        callName: 'helper',
        expectedCallSlice: 'helper()',
        expectedStartColumn: 0,
    },
    {
        language: 'scala',
        relativePath: 'src/Unicode.scala',
        content: '// café 你好 😀\r\ndef run(): Unit = helper()\r\n',
        symbolName: 'run',
        expectedSlice: 'def run(): Unit = helper()',
        callName: 'helper',
        expectedCallSlice: 'helper()',
        expectedStartColumn: 0,
    },
] as const;

for (const fixture of wasmUnicodeSpanFixtures) {
    test(`Tree-sitter ${fixture.language} spans use UTF-8 bytes and UTF-16 columns`, async () => {
        const result = await createLanguageAnalysisService().analyze(fixture);
        const symbol = result.symbols.find((candidate) => candidate.name === fixture.symbolName);
        const call = result.callSites.find((candidate) => candidate.calleeName === fixture.callName);
        assert.ok(symbol?.span.startByte !== undefined);
        assert.ok(symbol?.span.endByte !== undefined);
        assert.ok(call);

        const bytes = Buffer.from(fixture.content);
        assert.equal(
            bytes.subarray(symbol.span.startByte, symbol.span.endByte).toString('utf8'),
            fixture.expectedSlice,
        );
        assert.equal(
            bytes.subarray(call.span.startByte, call.span.endByte).toString('utf8'),
            fixture.expectedCallSlice,
        );
        assert.equal(symbol.span.startColumn, fixture.expectedStartColumn);
        assert.ok(result.chunks.some((chunk) => chunk.content === fixture.expectedSlice));
    });
}

test('Tree-sitter Python module-binding spans remain exact after Unicode', async () => {
    const source = '# 😀 café\r\nfrom naïve import helper\r\n';
    const result = await createLanguageAnalysisService().analyze({
        content: source,
        language: 'python',
        relativePath: 'src/imports.py',
    });
    const binding = result.moduleBindings.find((candidate) => candidate.kind === 'import');
    assert.ok(binding);
    assert.equal(binding.importedName, 'helper');
    assert.equal(binding.localName, 'helper');
    assert.equal(
        Buffer.from(source).subarray(binding.span.startByte, binding.span.endByte).toString('utf8'),
        'from naïve import helper',
    );
});

test('Tree-sitter Python import-from bindings retain exact names without authorizing aliases as the original name', async () => {
    const result = await createLanguageAnalysisService().analyze({
        content: [
            'from .factory import SpreadModelFactory',
            'from .other import OtherFactory as Factory',
        ].join('\n'),
        language: 'python',
        relativePath: 'src/imports.py',
    });

    assert.deepEqual(
        result.moduleBindings
            .filter((binding) => binding.kind === 'import')
            .map((binding) => [
                binding.moduleSpecifier,
                binding.importedName,
                binding.localName,
            ]),
        [
            ['.factory', 'SpreadModelFactory', 'SpreadModelFactory'],
            ['.other', 'OtherFactory', 'Factory'],
        ],
    );
});

test('Tree-sitter Python records bounded constructor receiver evidence', async () => {
    const result = await createLanguageAnalysisService().analyze({
        content: [
            'class Runner:',
            '    def __init__(self):',
            '        self.signal_gen = SignalGenerator()',
            '        if enabled:',
            '            self.nested = SignalGenerator()',
            '',
            '    def run(self):',
            '        local = SignalGenerator()',
            '        local.check_entry()',
            '        if enabled:',
            '            nested = SignalGenerator()',
            '            nested.check_entry()',
            '        factory = make_generator()',
            '        factory.check_entry()',
        ].join('\n'),
        language: 'python',
        relativePath: 'src/receivers.py',
    });

    assert.deepEqual(
        result.receiverTypeBindings.map((binding) => [
            binding.localName,
            binding.typeName,
            binding.kind,
            'statementBlockSpan' in binding ? binding.statementBlockSpan.startLine : undefined,
        ]),
        [
            ['self.signal_gen', 'SignalGenerator', 'self_field_constructor', undefined],
            ['local', 'SignalGenerator', 'local_constructor', 8],
            ['nested', 'SignalGenerator', 'local_constructor', 11],
        ],
    );
    const memberCalls = result.callSites.filter((call) => call.kind === 'member');
    assert.deepEqual(
        memberCalls.map((call) => [call.qualifiedCallee, call.statementBlockSpan?.startLine]),
        [
            ['local.check_entry', 8],
            ['nested.check_entry', 11],
            ['factory.check_entry', 8],
        ],
    );
});

test('Tree-sitter Python records simple identifier and quoted forward parameter receiver types', async () => {
    const result = await createLanguageAnalysisService().analyze({
        content: [
            'def accepted(model: MetricsModel, fallback: OtherModel = None):',
            '    pass',
            '',
            'def excluded(',
            '    string_name: "MetricsModel",',
            '    optional: Optional[MetricsModel],',
            '    union: MetricsModel | None,',
            '    attribute: models.MetricsModel,',
            '):',
            '    pass',
        ].join('\n'),
        language: 'python',
        relativePath: 'src/typed_receivers.py',
    });

    assert.deepEqual(
        result.receiverTypeBindings.map((binding) => [
            binding.localName,
            binding.typeName,
            binding.kind,
        ]),
        [
            ['model', 'MetricsModel', 'parameter_annotation'],
            ['fallback', 'OtherModel', 'parameter_annotation'],
            ['string_name', 'MetricsModel', 'parameter_annotation'],
        ],
    );
});

for (const fixture of wasmLanguageFixtures) {
    test(`language analysis extracts ${fixture.language} symbols through Tree-sitter WASM`, async () => {
        const analyzer = createLanguageAnalysisService();
        const result = await analyzer.analyze(fixture);

        assert.equal(result.backend, 'tree_sitter_wasm');
        assert.equal(result.structuralStatus, 'complete');
        assert.ok(result.symbols.some((symbol) => (
            symbol.kind === fixture.expected.kind && symbol.name === fixture.expected.name
        )));
    });
}

test('Tree-sitter assigns Java enum methods to their enum owner', async () => {
    const result = await createLanguageAnalysisService().analyze({
        content: 'enum E { VALUE; void run() {} }\n',
        language: 'java',
        relativePath: 'src/E.java',
    });
    const method = result.symbols.find((symbol) => symbol.name === 'run');
    assert.ok(method);
    assert.equal(method.kind, 'method');
    assert.deepEqual(method.parentQualifiedNamePath, ['E']);
    assert.equal(method.qualifiedName, 'E.run');
});

test('Tree-sitter classifies Scala class definitions as methods', async () => {
    const result = await createLanguageAnalysisService().analyze({
        content: 'class Service { def run(): Int = 1 }\n',
        language: 'scala',
        relativePath: 'src/Service.scala',
    });
    const method = result.symbols.find((symbol) => symbol.name === 'run');
    assert.ok(method);
    assert.equal(method.kind, 'method');
    assert.deepEqual(method.parentQualifiedNamePath, ['Service']);
    assert.equal(method.qualifiedName, 'Service.run');
});

test('malformed structural source remains searchable without authoritative symbols', async () => {
    const analyzer = createLanguageAnalysisService();
    const result = await analyzer.analyze({
        content: 'def broken(:\n    return 1\n',
        language: 'python',
        relativePath: 'src/broken.py',
    });

    assert.equal(result.structuralStatus, 'recovered');
    assert.equal(result.structuralReason, 'syntax_error');
    assert.deepEqual(result.symbols, []);
    assert.ok(result.chunks.length > 0);
});

for (const fixture of [
    {
        language: 'python',
        relativePath: 'src/recovered.py',
        content: 'def intact():\n    return helper()\n\ndef broken(:\n    return 1\n',
    },
    {
        language: 'go',
        relativePath: 'src/recovered.go',
        content: 'package main\nfunc intact() int { return helper() }\nfunc broken( { return 1 }\n',
    },
    {
        language: 'cpp',
        relativePath: 'src/recovered.h',
        content: '#define API_EXPORT __declspec(dllexport)\nint intact() { return helper(); }\nint broken( { return 1; }\n',
    },
]) {
    test(`Tree-sitter recovers intact ${fixture.language} siblings without relationship evidence`, async () => {
        const result = await createLanguageAnalysisService().analyze(fixture);

        assert.equal(result.structuralStatus, 'recovered');
        assert.equal(result.structuralReason, 'syntax_error');
        assert.deepEqual(result.symbols.map((symbol) => symbol.name), ['intact']);
        assert.ok(result.chunks.some((chunk) => chunk.content.includes('intact')));
        assert.deepEqual(result.moduleBindings, []);
        assert.deepEqual(result.callSites, []);
        assert.deepEqual(result.receiverTypeBindings, []);
        assert.deepEqual(result.pythonFlowFacts, []);
    });
}

for (const fixture of [
    { namespace: 'A', parentSegments: ['A'] },
    { namespace: 'A::B', parentSegments: ['A', 'B'] },
]) {
    test(`Tree-sitter recovers intact children of errored C++ namespace ${fixture.namespace}`, async () => {
        const result = await createLanguageAnalysisService().analyze({
            language: 'cpp',
            relativePath: 'src/recovered_namespace.cpp',
            content: [
                `namespace ${fixture.namespace} {`,
                '    int broken() { return +; }',
                '    int intact() { return helper(); }',
                '}',
                'int outside() { return helper(); }',
            ].join('\n'),
        });

        assert.equal(result.structuralStatus, 'recovered');
        assert.equal(result.structuralReason, 'syntax_error');
        assert.deepEqual(result.symbols.map((symbol) => ({
            kind: symbol.kind,
            qualifiedName: symbol.qualifiedName,
            parentQualifiedNamePath: symbol.parentQualifiedNamePath,
        })), [
            {
                kind: 'function',
                qualifiedName: [...fixture.parentSegments, 'intact'].join('.'),
                parentQualifiedNamePath: fixture.parentSegments,
            },
            { kind: 'function', qualifiedName: 'outside', parentQualifiedNamePath: [] },
        ]);
        assert.deepEqual(result.moduleBindings, []);
        assert.deepEqual(result.callSites, []);
        assert.deepEqual(result.receiverTypeBindings, []);
        assert.deepEqual(result.pythonFlowFacts, []);
    });
}

for (const fixture of [
    {
        name: 'malformed name',
        namespace: 'namespace A:: { int intact() { return 1; } }',
    },
    {
        name: 'absent name',
        namespace: 'namespace { int broken() { return +; } int intact() { return 1; } }',
    },
    {
        name: 'missing closing brace',
        namespace: 'namespace A { int intact() { return 1; }',
    },
]) {
    test(`Tree-sitter rejects C++ namespace recovery with ${fixture.name}`, async () => {
        const result = await createLanguageAnalysisService().analyze({
            language: 'cpp',
            relativePath: 'src/unsafe_namespace.cpp',
            content: `int outside() { return 1; }\n${fixture.namespace}\n`,
        });

        assert.equal(result.structuralStatus, 'recovered');
        assert.equal(result.structuralReason, 'syntax_error');
        assert.deepEqual(result.symbols.map((symbol) => ({
            kind: symbol.kind,
            qualifiedName: symbol.qualifiedName,
            parentQualifiedNamePath: symbol.parentQualifiedNamePath,
        })), [
            { kind: 'function', qualifiedName: 'outside', parentQualifiedNamePath: [] },
        ]);
    });
}

test('Tree-sitter excludes declarations with broken bodies and definitions inside error nodes', async () => {
    const result = await createLanguageAnalysisService().analyze({
        language: 'python',
        relativePath: 'src/broken_body.py',
        content: 'def intact():\n    return 1\n\ndef broken():\n    if :\n        def nested():\n            return 2\n\nbroken_binding = [1,,2]\n',
    });

    assert.equal(result.structuralStatus, 'recovered');
    assert.deepEqual(result.symbols.map((symbol) => symbol.name), ['intact']);
});

test('unsupported languages use bounded search-only fallback', async () => {
    const analyzer = createLanguageAnalysisService();
    const result = await analyzer.analyze({
        content: '# Heading\n\nText',
        language: 'markdown',
        relativePath: 'README.md',
    });

    assert.equal(result.backend, 'bounded_text');
    assert.equal(result.structuralStatus, 'unsupported');
    assert.equal(result.structuralReason, 'unsupported_language');
    assert.deepEqual(result.symbols, []);
    assert.ok(result.chunks.length > 0);
});

test('languages promoted by CBM parity evidence analyze through CBM definition extractors', async () => {
    const analyzer = createLanguageAnalysisService();
    assert.deepEqual(analyzer.getStrategyForLanguage('kotlin'), { backend: 'cbm_definitions', structural: true });
    assert.deepEqual(analyzer.getStrategyForLanguage('swift'), { backend: 'cbm_definitions', structural: true });
    const swift = await analyzer.analyze({ content: 'struct Registry { func add() {} }', relativePath: 'Registry.swift', language: 'swift' });
    assert.equal(swift.structuralStatus, 'complete');
    assert.deepEqual(swift.symbols.map((symbol) => symbol.qualifiedName), ['Registry', 'Registry.add']);

    const content = 'package shop\n\nclass Registry {\n    fun add(item: String) { println(item) }\n}\n\nfun total(): Int = 1\n';
    const analysis = await analyzer.analyze({ content, relativePath: 'src/Registry.kt', language: 'kotlin' });
    assert.equal(analysis.backend, 'cbm_definitions');
    assert.equal(analysis.structuralStatus, 'complete');
    assert.deepEqual(analysis.symbols.map((symbol) => [symbol.kind, symbol.qualifiedName, symbol.parentQualifiedNamePath]), [
        ['class', 'Registry', []],
        ['method', 'Registry.add', ['Registry']],
        ['function', 'total', []],
    ]);
    const records = buildSymbolRecordsForFile({
        relativePath: 'src/Registry.kt',
        language: 'kotlin',
        content,
        fileHash: 'kotlin-hash',
        extractorVersion: 'test-extractor-v1',
        chunks: [...analysis.chunks],
        extractedSymbols: analysis.symbols,
    });
    assert.deepEqual(records.filter((record) => record.kind !== 'file').map((record) => record.qualifiedName), ['Registry', 'Registry.add', 'total']);
});

test('Flow-annotated JavaScript keeps its declarations searchable at symbol level', async () => {
    const analyzer = createLanguageAnalysisService();
    const content = [
        '/** @flow */',
        "import type {Fiber} from './Fiber';",
        'export function areEqual(a: ?Fiber, b: ?Fiber): boolean {',
        '  return a === b;',
        '}',
        'export const mount = (fiber: Fiber): number => {',
        '  const local = 1;',
        '  return local;',
        '};',
        'class Queue {',
        '  push(item: Fiber): void {}',
        '}',
    ].join('\n');
    const result = await analyzer.analyze({ content, language: 'javascript', relativePath: 'src/flow.js' });

    assert.equal(result.structuralStatus, 'recovered');
    assert.equal(result.structuralReason, 'syntax_error');
    const spans = Object.fromEntries(result.symbols.map((symbol) => [symbol.qualifiedName, `${symbol.kind}:${symbol.span.startLine}-${symbol.span.endLine}`]));
    assert.deepEqual(spans, {
        areEqual: 'function:3-5',
        mount: 'function:6-9',
        Queue: 'class:10-12',
        'Queue.push': 'method:11-11',
    });
    assert.equal(result.callSites.length, 0);
});

test('Flow annotations without an @flow pragma still recover typed JavaScript declarations', async () => {
    const analyzer = createLanguageAnalysisService();
    // Without the pragma Oxc reports a generic syntax error, not "Flow is not supported".
    const content = [
        "describe('ReactFlightDOM', () => {",
        '  async function readInto(container: Document, stream: ReadableStream) {',
        '    return container;',
        '  }',
        '});',
    ].join('\n');
    const result = await analyzer.analyze({ content, language: 'javascript', relativePath: 'src/__tests__/Flight-test.js' });

    assert.equal(result.structuralStatus, 'recovered');
    assert.equal(result.structuralReason, 'syntax_error');
    assert.ok(result.symbols.some((symbol) => symbol.name === 'readInto'), JSON.stringify(result.symbols.map((symbol) => symbol.name)));
});

test('C# extension members belong to the enclosing class while real constructors retain local functions', async () => {
    const service = createLanguageAnalysisService();
    const { symbols } = await service.analyze({
        language: 'csharp', relativePath: 'Helpers.cs',
        content: [
            'public static class Helpers { extension(string text) { public int Size() => text.Length; } }',
            'class @extension { public extension() { int Local() => 1; } }',
        ].join('\n'),
    });
    assert.deepEqual(symbols.filter(item => item.kind === 'method' || item.kind === 'constructor')
        .map(item => [item.kind, item.name, item.parentQualifiedNamePath]), [
        ['method', 'Size', ['Helpers']],
        ['constructor', 'extension', ['@extension']],
    ]);
});
