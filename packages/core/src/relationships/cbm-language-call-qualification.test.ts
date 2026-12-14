import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { WasmSemanticProjectAnalyzer } from '../semantic/wasm/wasm-analyzer';
import { WasmSemanticEngine } from '../semantic/wasm/wasm-engine';
import {
    buildSymbolRegistry,
    SYMBOL_REGISTRY_SCHEMA_VERSION,
    type SymbolRecord,
} from '../symbols';
import { createLanguageAnalysisService } from '../language-analysis/service';
import { buildSymbolRecordsForFile } from '../symbols';
import { buildRelationshipsForRegistry } from './builder';

interface SourceInput {
    readonly path: string;
    readonly source: string;
}

interface AuxiliaryInput {
    readonly path: string;
    readonly role: string;
    readonly source: string;
}

interface SymbolInput {
    readonly file: string;
    readonly source: string;
    readonly language: 'java' | 'csharp' | 'cpp' | 'rust' | 'kotlin' | 'php';
    readonly name: string;
    readonly marker: string;
    readonly kind: 'function' | 'method';
    readonly qualifiedName: string;
    readonly parentQualifiedNamePath?: readonly string[];
}

const enginePromise = WasmSemanticEngine.create();
const analyzer = new WasmSemanticProjectAnalyzer(() => enginePromise);

function lineForByte(source: string, byte: number): number {
    return 1 + (source.slice(0, byte).match(/\n/g)?.length ?? 0);
}

function columnForByte(source: string, byte: number): number {
    const previousNewline = source.lastIndexOf('\n', Math.max(0, byte - 1));
    return byte - (previousNewline + 1);
}

function bracedSpan(source: string, marker: string) {
    const startByte = source.indexOf(marker);
    assert.notEqual(startByte, -1, `Missing callable marker: ${marker}`);
    const bodyStart = source.indexOf('{', startByte);
    assert.notEqual(bodyStart, -1, `Missing callable body for marker: ${marker}`);

    let depth = 0;
    let endByte = -1;
    for (let i = bodyStart; i < source.length; i++) {
        if (source[i] === '{') depth++;
        if (source[i] === '}') {
            depth--;
            if (depth === 0) {
                endByte = i + 1;
                break;
            }
        }
    }
    assert.notEqual(endByte, -1, `Unterminated callable body for marker: ${marker}`);

    return {
        startLine: lineForByte(source, startByte),
        endLine: lineForByte(source, endByte),
        startByte,
        endByte,
        startColumn: columnForByte(source, startByte),
        endColumn: columnForByte(source, endByte),
    };
}

function symbol(input: SymbolInput): SymbolRecord {
    return {
        symbolKey: `${input.file}#${input.qualifiedName}`,
        symbolInstanceId: `inst:${input.file}:${input.qualifiedName}`,
        name: input.name,
        label: input.name,
        qualifiedName: input.qualifiedName,
        kind: input.kind,
        file: input.file,
        language: input.language,
        span: bracedSpan(input.source, input.marker),
        parentQualifiedNamePath: [...(input.parentQualifiedNamePath ?? [])],
        fileHash: `hash-${input.file}`,
        extractorVersion: 'cbm-language-qualification',
    };
}

function createRegistry(
    language: SymbolInput['language'],
    sources: readonly SourceInput[],
    symbols: readonly SymbolRecord[],
) {
    return buildSymbolRegistry({
        manifest: {
            schemaVersion: SYMBOL_REGISTRY_SCHEMA_VERSION,
            normalizedRootPath: '/qualification',
            rootFingerprint: `${language}-qualification-root`,
            indexPolicyHash: `${language}-qualification-policy`,
            languageRouterVersion: `${language}-qualification-router`,
            extractorVersion: 'cbm-language-qualification',
            relationshipVersion: 'cbm-language-qualification',
            builtAt: '2026-08-28T00:00:00.000Z',
            files: sources.map((source) => ({
                path: source.path,
                hash: `hash-${source.path}`,
                language,
                symbolCount: symbols.filter((entry) => entry.file === source.path).length,
                definitionStatus: 'definitions_present' as const,
            })),
        },
        symbols: [...symbols],
    });
}

async function analyze(
    language: SymbolInput['language'],
    sources: readonly SourceInput[],
    auxiliaries: readonly AuxiliaryInput[] = [],
) {
    return analyzer.analyze({
        language,
        sourceFiles: sources.map((source) => ({
            ...source,
            sourceHash: `hash-${source.path}`,
        })),
        auxiliaryFiles: auxiliaries.map((auxiliary) => ({
            ...auxiliary,
            sourceHash: `hash-${auxiliary.path}`,
        })),
    });
}

async function qualify(
    language: SymbolInput['language'],
    sources: readonly SourceInput[],
    symbols: readonly SymbolRecord[],
    auxiliaries: readonly AuxiliaryInput[] = [],
) {
    const evidence = await analyze(language, sources, auxiliaries);
    const registry = createRegistry(language, sources, symbols);
    const analysisByFile = new Map(
        sources.map((source) => [
            source.path,
            { moduleBindings: [], callSites: [], receiverTypeBindings: [], pythonFlowFacts: [] },
        ]),
    );
    const records = buildRelationshipsForRegistry({
        registry,
        analysisByFile,
        mode: {
            kind: 'qualification',
            enabledUnpromotedCallLanguages: new Set([language]),
        },
        semanticEvidenceByLanguage: new Map([[language, evidence]]),
    });
    return { evidence, records };
}

function calls(records: readonly { readonly type: string }[]) {
    return records.filter((record) => record.type === 'CALLS');
}

for (const fixture of [
    {
        language: 'java' as const,
        targetPath: 'src/demo/Util.java',
        targetSource: 'package demo; public class Util { public static int Help() { return 1; } }',
        targetMarker: 'public static int Help()',
        targetQualifiedName: 'Util.Help',
        targetParents: ['Util'],
        callerPath: 'src/demo/Main.java',
        callerSource: 'package demo; public class Main { public static int Run() { return Util.Help(); } }',
        callerMarker: 'public static int Run()',
        callerQualifiedName: 'Main.Run',
        callerParents: ['Main'],
        auxiliaries: [{ path: 'pom.xml', role: 'manifest', source: '<project />' }],
    },
    {
        language: 'csharp' as const,
        targetPath: 'src/Demo/Util.cs',
        targetSource: 'namespace Demo; public static class Util { public static int Help() { return 1; } }',
        targetMarker: 'public static int Help()',
        targetQualifiedName: 'Demo.Util.Help',
        targetParents: ['Demo', 'Util'],
        callerPath: 'src/Demo/Main.cs',
        callerSource: 'namespace Demo; public static class Main { public static int Run() { return Util.Help(); } }',
        callerMarker: 'public static int Run()',
        callerQualifiedName: 'Demo.Main.Run',
        callerParents: ['Demo', 'Main'],
        auxiliaries: [{ path: 'Demo.csproj', role: 'manifest', source: '<Project />' }],
    },
] as const) {
    test(`${fixture.language} qualification admits exact cross-file static calls and abstains on receiver dispatch`, async () => {
        const sources = [
            { path: fixture.targetPath, source: fixture.targetSource },
            { path: fixture.callerPath, source: fixture.callerSource },
        ];
        const symbols = [
            symbol({
                file: fixture.targetPath,
                source: fixture.targetSource,
                language: fixture.language,
                name: 'Help',
                marker: fixture.targetMarker,
                kind: 'method',
                qualifiedName: fixture.targetQualifiedName,
                parentQualifiedNamePath: fixture.targetParents,
            }),
            symbol({
                file: fixture.callerPath,
                source: fixture.callerSource,
                language: fixture.language,
                name: 'Run',
                marker: fixture.callerMarker,
                kind: 'method',
                qualifiedName: fixture.callerQualifiedName,
                parentQualifiedNamePath: fixture.callerParents,
            }),
        ];

        const { evidence, records } = await qualify(fixture.language, sources, symbols, fixture.auxiliaries);
        assert.equal(calls(records).length, 1);
        const occurrence = (evidence.occurrencesByFile.get(fixture.callerPath) ?? [])[0];
        assert.ok(occurrence);
        assert.equal(occurrence.proof.strategy, 'direct_call');
        assert.equal(occurrence.decision, 'resolved');
        assert.equal(occurrence.targetProvenance?.file, fixture.targetPath);
        assert.equal(occurrence.targetProvenance?.name, 'Help');

        const receiverSource = fixture.language === 'java'
            ? 'class S { int Help() { return 1; } int Run() { return Help(); } }'
            : 'class S { int Help() { return 1; } int Run() { return Help(); } }';
        const receiverEvidence = await analyze(
            fixture.language,
            [{ path: fixture.language === 'java' ? 'src/S.java' : 'src/S.cs', source: receiverSource }],
            fixture.auxiliaries,
        );
        const receiverOccurrences = [...receiverEvidence.occurrencesByFile.values()].flat();
        assert.equal(receiverOccurrences.length, 1);
        assert.equal(receiverOccurrences[0]?.proof.strategy, 'type_dispatch');

        const crossProjectSources = fixture.language === 'java'
            ? [
                { path: 'project-a/src/demo/Util.java', source: fixture.targetSource },
                { path: 'project-b/src/demo/Main.java', source: fixture.callerSource },
            ]
            : [
                { path: 'project-a/src/Demo/Util.cs', source: fixture.targetSource },
                { path: 'project-b/src/Demo/Main.cs', source: fixture.callerSource },
            ];
        const crossProjectAuxiliaries = fixture.language === 'java'
            ? [
                { path: 'project-a/pom.xml', role: 'manifest', source: '<project />' },
                { path: 'project-b/pom.xml', role: 'manifest', source: '<project />' },
            ]
            : [
                { path: 'project-a/Demo.csproj', role: 'manifest', source: '<Project />' },
                { path: 'project-b/Demo.csproj', role: 'manifest', source: '<Project />' },
            ];
        const crossProjectEvidence = await analyze(fixture.language, crossProjectSources, crossProjectAuxiliaries);
        const crossProjectCall = [...crossProjectEvidence.occurrencesByFile.values()].flat()[0];
        assert.ok(crossProjectCall);
        assert.equal(crossProjectCall.decision, 'unresolved');
        assert.equal(crossProjectCall.targetProvenance, undefined);

        // The same qualified name in a sibling project must not make the
        // caller's own definition ambiguous.
        const targetA = crossProjectSources[0]!.path;
        const targetB = targetA.replace('project-a/', 'project-b/');
        const sharedNameEvidence = await analyze(fixture.language, [
            { path: targetA, source: fixture.targetSource },
            { path: targetB, source: fixture.targetSource },
            crossProjectSources[1]!,
        ], crossProjectAuxiliaries);
        const sharedNameCall = [...sharedNameEvidence.occurrencesByFile.values()].flat()[0];
        assert.equal(sharedNameCall?.decision, 'resolved');
        assert.equal(sharedNameCall?.targetProvenance?.file, targetB);
    });
}

test('C# keeps call evidence when the file ends in a directive without a final newline', async () => {
    const source = 'class S { int Help() { return 1; } int Run() { return Help(); } }\n#region x\n#endregion';
    const evidence = await analyze('csharp', [{ path: 'src/S.cs', source }], [
        { path: 'Demo.csproj', role: 'manifest', source: '<Project />' },
    ]);
    const occurrences = [...evidence.occurrencesByFile.values()].flat();
    assert.equal(occurrences.length, 1);
    assert.equal(occurrences[0]?.proof.strategy, 'type_dispatch');
});

test('C++ qualification admits same-TU direct calls and rejects unproved cross-TU visibility and receiver dispatch', async () => {
    const source = 'int Help() { return 1; } int Run() { return Help(); }';
    const sources = [{ path: 'src/main.cpp', source }];
    const symbols = [
        symbol({
            file: 'src/main.cpp', source, language: 'cpp', name: 'Help',
            marker: 'int Help()', kind: 'function', qualifiedName: 'Help',
        }),
        symbol({
            file: 'src/main.cpp', source, language: 'cpp', name: 'Run',
            marker: 'int Run()', kind: 'function', qualifiedName: 'Run',
        }),
    ];
    const { records } = await qualify('cpp', sources, symbols);
    assert.equal(calls(records).length, 1);

    const crossEvidence = await analyze('cpp', [
        { path: 'src/a.cpp', source: 'int Hidden() { return 1; }' },
        { path: 'src/b.cpp', source: 'int Run() { return Hidden(); }' },
    ]);
    const crossCall = (crossEvidence.occurrencesByFile.get('src/b.cpp') ?? [])
        .find((occurrence) => occurrence.callSpan.endByte > occurrence.callSpan.startByte);
    assert.ok(crossCall);
    assert.equal(crossCall.decision, 'unresolved');
    assert.equal(crossCall.targetProvenance, undefined);

    const receiverEvidence = await analyze('cpp', [{
        path: 'src/method.cpp',
        source: 'struct S { int Help() { return 1; } int Run() { return Help(); } };',
    }]);
    assert.equal([...receiverEvidence.occurrencesByFile.values()].flat().length, 0);

    const conditionalEvidence = await analyze('cpp', [{
        path: 'src/config.cpp',
        source: '#if FEATURE\nint Help() { return 1; }\n#endif\nint Run() { return Help(); }',
    }]);
    assert.equal([...conditionalEvidence.occurrencesByFile.values()].flat()
        .some((occurrence) => occurrence.decision === 'resolved'), false);
});

test('C++ macro-wrapped callers keep their own outbound calls', async () => {
    const source = fs.readFileSync(path.join(__dirname, '../language-analysis/__fixtures__/cpp-macro-definitions.cpp'), 'utf8');
    const file = 'src/macros.cpp';
    const analysis = await createLanguageAnalysisService().analyze({ content: source, relativePath: file, language: 'cpp' });
    const symbols = buildSymbolRecordsForFile({
        relativePath: file, content: source, language: 'cpp', fileHash: 'hash-macros',
        extractorVersion: 'cbm-language-qualification', chunks: [...analysis.chunks], extractedSymbols: analysis.symbols,
    });
    const { records } = await qualify('cpp', [{ path: file, source }], symbols);
    const names = new Map(symbols.map((entry) => [entry.symbolKey, entry.qualifiedName]));
    const edges = records.filter((entry) => entry.type === 'CALLS')
        .map((entry) => [names.get(entry.sourceKey), entry.targetKey && names.get(entry.targetKey)]);
    assert.deepEqual(edges.filter(([caller]) => ['first_caller', 'later_function', 'Cls.Reload', 'ordinary'].includes(caller ?? '')).sort(), [
        ['first_caller', 'first_sink'],
        ['later_function', 'second_sink'],
        ['Cls.Reload', 'first_sink'],
        ['ordinary', 'second_sink'],
        ['ordinary', 'first_caller'],
        ['ordinary', 'later_function'],
        ['ordinary', 'Cls.Reload'],
    ].sort());
});

test('C include closure admits a target declared in an included header', async () => {
    const evidence = await analyze('cpp', [
        { path: 'src/util.h', source: 'int add(int,int);' },
        { path: 'src/util.c', source: 'int add(int a,int b){return a+b;}' },
        { path: 'src/main.c', source: '#include "util.h"\nint main(){return add(1,2);}' },
    ]);
    const calls = evidence.occurrencesByFile.get('src/main.c') ?? [];
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.decision, 'resolved');
    assert.equal(calls[0]?.targetProvenance?.file, 'src/util.c');
    assert.equal(calls[0]?.targetProvenance?.name, 'add');
});

test('C transitive include closure admits a declaration through include cycles', async () => {
    const evidence = await analyze('cpp', [
        { path: 'src/util.h', source: '#include "a.h"\nint add(int,int);' },
        { path: 'src/a.h', source: '#include "util.h"' },
        { path: 'src/util.c', source: 'int add(int a,int b){return a+b;}' },
        { path: 'src/main.c', source: '#include "a.h"\nint main(){return add(1,2);}' },
    ]);
    const calls = evidence.occurrencesByFile.get('src/main.c') ?? [];
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.decision, 'resolved');
    assert.equal(calls[0]?.targetProvenance?.file, 'src/util.c');
});

test('C missing include leaves a cross-file target unresolved', async () => {
    const evidence = await analyze('cpp', [
        { path: 'src/util.h', source: 'int add(int,int);' },
        { path: 'src/util.c', source: 'int add(int a,int b){return a+b;}' },
        { path: 'src/main.c', source: 'int main(){return add(1,2);}' },
    ]);
    const calls = evidence.occurrencesByFile.get('src/main.c') ?? [];
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.decision, 'unresolved');
    assert.equal(calls[0]?.targetProvenance, undefined);
});

test('C ambiguous system include leaves a cross-file target unresolved', async () => {
    const evidence = await analyze('cpp', [
        { path: 'a/util.h', source: 'int add(int,int);' },
        { path: 'b/util.h', source: 'int add(int,int);' },
        { path: 'src/util.c', source: 'int add(int a,int b){return a+b;}' },
        { path: 'src/main.c', source: '#include <util.h>\nint main(){return add(1,2);}' },
    ]);
    const calls = evidence.occurrencesByFile.get('src/main.c') ?? [];
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.decision, 'unresolved');
    assert.equal(calls[0]?.targetProvenance, undefined);
});

for (const fixture of [
    { name: 'normalizes quoted relative paths', include: '#include "../include/./nested/../util.h"', header: 'include/util.h', decision: 'resolved' },
    { name: 'uses unique suffixes for quoted paths', include: '#include "util.h"', header: 'include/util.h', decision: 'resolved' },
    { name: 'uses unique suffixes for system paths', include: '#include <util.h>', header: 'include/util.h', decision: 'resolved' },
    { name: 'ignores root-escaping paths', include: '#include "../../include/util.h"', header: 'include/util.h', decision: 'unresolved' },
    { name: 'ignores macro includes', include: '#define HEADER "util.h"\n#include HEADER', header: 'src/util.h', decision: 'unresolved' },
    { name: 'ignores excluded includes', include: '#ifdef FEATURE\n#include "util.h"\n#endif', header: 'src/util.h', decision: 'unresolved' },
] as const) {
    test(`C include resolution ${fixture.name}`, async () => {
        const evidence = await analyze('cpp', [
            { path: fixture.header, source: 'int add(int,int);' },
            { path: 'src/util.c', source: 'int add(int a,int b){return a+b;}' },
            { path: 'src/main.c', source: `${fixture.include}\nint main(){return add(1,2);}` },
        ]);
        const calls = evidence.occurrencesByFile.get('src/main.c') ?? [];
        assert.equal(calls.length, 1);
        assert.equal(calls[0]?.decision, fixture.decision);
        assert.equal(calls[0]?.targetProvenance?.file, fixture.decision === 'resolved' ? 'src/util.c' : undefined);
    });
}

test('C include closure admits a definition in the target header itself', async () => {
    const evidence = await analyze('cpp', [
        { path: 'src/util.h', source: 'int add(int a,int b){return a+b;}' },
        { path: 'src/main.c', source: '#include "util.h"\nint main(){return add(1,2);}' },
    ]);
    const calls = evidence.occurrencesByFile.get('src/main.c') ?? [];
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.decision, 'resolved');
    assert.equal(calls[0]?.targetProvenance?.file, 'src/util.h');
});

test('C include closure collects callable declarations inside function bodies', async () => {
    const evidence = await analyze('cpp', [
        { path: 'src/util.h', source: 'void declarations(){ int add(int,int); }' },
        { path: 'src/util.c', source: 'int add(int a,int b){return a+b;}' },
        { path: 'src/main.c', source: '#include "util.h"\nint main(){return add(1,2);}' },
    ]);
    const calls = evidence.occurrencesByFile.get('src/main.c') ?? [];
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.decision, 'resolved');
    assert.equal(calls[0]?.targetProvenance?.file, 'src/util.c');
});

for (const fixture of [
    { name: 'namespace', header: 'namespace N { int add(int,int); }', definition: 'namespace N { int add(int a,int b){return a+b;} }', call: 'N::add(1,2)', decision: 'resolved' },
    { name: 'class', header: 'struct S { static int add(int,int); };', definition: 'int S::add(int a,int b){return a+b;}', call: 'S::add(1,2)', decision: 'resolved' },
    { name: 'different namespace', header: 'namespace Other { int add(int,int); }', definition: 'namespace N { int add(int a,int b){return a+b;} }', call: 'N::add(1,2)', decision: 'unresolved' },
    { name: 'excluded declaration', header: '#ifdef FEATURE\nint add(int,int);\n#endif', definition: 'int add(int a,int b){return a+b;}', call: 'add(1,2)', decision: 'unresolved' },
] as const) {
    test(`C++ include declarations preserve ${fixture.name} qualification`, async () => {
        const evidence = await analyze('cpp', [
            { path: 'src/util.h', source: fixture.header },
            { path: 'src/util.cpp', source: fixture.definition },
            { path: 'src/main.cpp', source: `#include "util.h"\nint main(){return ${fixture.call};}` },
        ]);
        const calls = evidence.occurrencesByFile.get('src/main.cpp') ?? [];
        assert.equal(calls.length, 1);
        assert.equal(calls[0]?.decision, fixture.decision);
        assert.equal(calls[0]?.targetProvenance?.file, fixture.decision === 'resolved' ? 'src/util.cpp' : undefined);
    });
}

test('clean multi-file C++ same-file occurrences retain decisions, targets, and spans', async () => {
    const evidence = await analyze('cpp', [
        { path: 'src/a.cpp', source: 'int h() { return 1; }\nint r() { return h(); }' },
        { path: 'src/b.cpp', source: 'int k() { return 2; }\nint s() { return k(); }' },
    ]);
    const occurrences = [...evidence.occurrencesByFile.values()].flat().map((occurrence) => ({
        source: occurrence.sourceFile,
        decision: occurrence.decision,
        callSpan: occurrence.callSpan,
        target: occurrence.targetProvenance,
    }));
    const callSpan = { startLine: 2, endLine: 2, startColumn: 17, endColumn: 20, startByte: 39, endByte: 42 };
    const targetSpan = { startLine: 1, endLine: 1, startColumn: 0, endColumn: 21, startByte: 0, endByte: 21 };
    assert.deepEqual(occurrences, [
        {
            source: 'src/a.cpp', decision: 'resolved', callSpan,
            target: { file: 'src/a.cpp', name: 'h', kind: 'function', span: targetSpan, ownerName: undefined },
        },
        {
            source: 'src/b.cpp', decision: 'resolved', callSpan,
            target: { file: 'src/b.cpp', name: 'k', kind: 'function', span: targetSpan, ownerName: undefined },
        },
    ]);
    assert.equal(evidence.coverage?.status, 'complete');
});

test('Rust qualification uses Cargo ownership, admits exact direct calls, and models receiver/cfg contexts', async () => {
    const cargo = [{
        path: 'Cargo.toml',
        role: 'manifest',
        source: '[package]\nname = "demo"\nversion = "0.1.0"\n',
    }];
    const libSource = 'mod util; pub fn Run() -> i32 { crate::util::Help() }';
    const utilSource = 'pub fn Help() -> i32 { 1 }';
    const sources = [
        { path: 'src/lib.rs', source: libSource },
        { path: 'src/util.rs', source: utilSource },
    ];
    const symbols = [
        symbol({
            file: 'src/lib.rs', source: libSource, language: 'rust', name: 'Run',
            marker: 'pub fn Run()', kind: 'function', qualifiedName: 'Run',
        }),
        symbol({
            file: 'src/util.rs', source: utilSource, language: 'rust', name: 'Help',
            marker: 'pub fn Help()', kind: 'function', qualifiedName: 'Help',
        }),
    ];
    const { evidence, records } = await qualify('rust', sources, symbols, cargo);
    assert.equal(calls(records).length, 1);
    const direct = (evidence.occurrencesByFile.get('src/lib.rs') ?? [])
        .find((occurrence) => occurrence.proof.strategy === 'direct_call');
    assert.ok(direct);
    assert.equal(direct.decision, 'resolved');
    assert.equal(direct.targetProvenance?.file, 'src/util.rs');

    const missingCargo = await analyze('rust', [{
        path: 'src/lib.rs',
        source: 'pub fn Help() -> i32 { 1 } pub fn Run() -> i32 { Help() }',
    }]);
    assert.equal([...missingCargo.occurrencesByFile.values()].flat().length, 0);

    const receiverEvidence = await analyze('rust', [{
        path: 'src/lib.rs',
        source: 'pub struct S; impl S { pub fn Help(&self)->i32 {1} pub fn Run(&self)->i32 { self.Help() } }',
    }], cargo);
    const receiver = [...receiverEvidence.occurrencesByFile.values()].flat();
    assert.equal(receiver.length, 1);
    assert.equal(receiver[0]?.proof.strategy, 'type_dispatch');

    const cfgEvidence = await analyze('rust', [{
        path: 'src/lib.rs',
        source: '#[cfg(feature = "x")] pub fn Help() -> i32 { 1 } pub fn Run() -> i32 { Help() }',
    }], cargo);
    // Code under a non-test cfg is real code in some build, so the call resolves.
    const cfgCalls = [...cfgEvidence.occurrencesByFile.values()].flat();
    assert.equal(cfgCalls.length, 1);
    assert.equal(cfgCalls[0]?.decision, 'resolved');
    assert.equal(cfgCalls[0]?.proof.strategy, 'direct_call');
});

test('Rust admits bare calls through use imports as exact direct calls', async () => {
    const cargo = [{
        path: 'Cargo.toml',
        role: 'manifest',
        source: '[package]\nname = "demo"\nversion = "0.1.0"\n',
    }];
    const libSource = 'mod eval;\nmod features;\n';
    const evalSource = 'pub fn production_pips() -> f32 { 1.0 }';
    const featuresSource = 'use crate::eval::production_pips;\npub fn f() -> f32 { production_pips() }';
    const sources = [
        { path: 'src/lib.rs', source: libSource },
        { path: 'src/eval.rs', source: evalSource },
        { path: 'src/features.rs', source: featuresSource },
    ];
    const symbols = [
        symbol({
            file: 'src/eval.rs', source: evalSource, language: 'rust', name: 'production_pips',
            marker: 'pub fn production_pips', kind: 'function', qualifiedName: 'production_pips',
        }),
        symbol({
            file: 'src/features.rs', source: featuresSource, language: 'rust', name: 'f',
            marker: 'pub fn f', kind: 'function', qualifiedName: 'f',
        }),
    ];
    const { evidence, records } = await qualify('rust', sources, symbols, cargo);
    const resolved = (evidence.occurrencesByFile.get('src/features.rs') ?? [])
        .find((occurrence) => occurrence.decision === 'resolved');
    assert.ok(resolved, 'use-imported bare call resolves to the defining file');
    assert.equal(resolved?.targetProvenance?.file, 'src/eval.rs');
    assert.equal(resolved?.proof.strategy, 'direct_call');
    assert.equal(calls(records).length, 1);
});

test('Rust type-qualified calls never bind to a same-named free function (CBM ec4f0eaa)', async () => {
    const cargo = [{
        path: 'Cargo.toml',
        role: 'manifest',
        source: '[package]\nname = "demo"\nversion = "0.1.0"\n',
    }];
    const libSource = [
        'use fsx::Opts;',
        'pub fn write() -> i32 { 1 }',
        'pub fn run() { Opts::write(true); }',
        'pub fn bare() -> i32 { write() }',
    ].join('\n');
    const evidence = await analyze('rust', [{ path: 'src/lib.rs', source: libSource }], cargo);
    const resolved = (evidence.occurrencesByFile.get('src/lib.rs') ?? [])
        .filter((occurrence) => occurrence.decision === 'resolved');
    const qualifiedCall = libSource.indexOf('Opts::write');
    assert.deepEqual(
        resolved.filter((occurrence) => occurrence.callSpan.startByte === qualifiedCall),
        [],
        '`Opts::write` is an associated function of an external type',
    );
    assert.equal(resolved.length, 1, 'the bare `write()` call still resolves');
});

test('Rust test-only direct calls remain unadmitted while ordinary direct calls resolve', async () => {
    const cargo = [{
        path: 'Cargo.toml',
        role: 'manifest',
        source: '[package]\nname = "demo"\nversion = "0.1.0"\n',
    }];
    const testOnlySource = [
        'pub fn search_maxn() -> i32 { 1 }',
        '#[cfg(test)] mod tests {',
        '    use super::*;',
        '    #[test] fn calls_maxn() { search_maxn(); }',
        '}',
    ].join('\n');
    const ordinarySource = testOnlySource.replace('#[cfg(test)] mod tests', 'mod tests');
    const testOnly = await analyze('rust', [{ path: 'src/lib.rs', source: testOnlySource }], cargo);
    const ordinary = await analyze('rust', [{ path: 'src/lib.rs', source: ordinarySource }], cargo);

    assert.equal((testOnly.occurrencesByFile.get('src/lib.rs') ?? []).length, 0);
    assert.equal((ordinary.occurrencesByFile.get('src/lib.rs') ?? []).some((occurrence) => (
        occurrence.decision === 'resolved'
        && occurrence.proof.strategy === 'direct_call'
    )), true);
});

function allOccurrences(evidence: { readonly occurrencesByFile: ReadonlyMap<string, readonly { readonly proof: { readonly strategy: string }; readonly decision: string; readonly targetProvenance?: { readonly file?: string; readonly name?: string } }[]> }) {
    return [...evidence.occurrencesByFile.values()].flat();
}

test('Kotlin qualification admits package, import, and companion calls and abstains on receivers and unimported names', async () => {
    const gradle = [{ path: 'build.gradle.kts', role: 'manifest', source: '' }];
    const utilSource = 'package demo\n\nfun help(): Int {\n    return 1\n}\n';
    const mainSource = 'package demo\n\nfun run(): Int {\n    return help()\n}\n';
    const sources = [
        { path: 'src/demo/Util.kt', source: utilSource },
        { path: 'src/demo/Main.kt', source: mainSource },
    ];
    const symbols = [
        symbol({
            file: 'src/demo/Util.kt', source: utilSource, language: 'kotlin', name: 'help',
            marker: 'fun help()', kind: 'function', qualifiedName: 'help',
        }),
        symbol({
            file: 'src/demo/Main.kt', source: mainSource, language: 'kotlin', name: 'run',
            marker: 'fun run()', kind: 'function', qualifiedName: 'run',
        }),
    ];
    const { evidence, records } = await qualify('kotlin', sources, symbols, gradle);
    assert.equal(calls(records).length, 1);
    const [same] = allOccurrences(evidence);
    assert.equal(same?.proof.strategy, 'direct_call');
    assert.equal(same?.decision, 'resolved');
    assert.equal(same?.targetProvenance?.file, 'src/demo/Util.kt');

    const imported = allOccurrences(await analyze('kotlin', [
        { path: 'src/demo/Util.kt', source: utilSource },
        { path: 'src/app/Main.kt', source: 'package app\n\nimport demo.help\n\nfun run(): Int {\n    return help()\n}\n' },
    ], gradle));
    assert.equal(imported.length, 1);
    assert.equal(imported[0]?.proof.strategy, 'direct_call');
    assert.equal(imported[0]?.targetProvenance?.file, 'src/demo/Util.kt');

    // Another package without an import cannot see `help`; CBM's sole-definer
    // fallback would bind it anyway, and Satori removes that fallback.
    const unimported = await analyze('kotlin', [
        { path: 'src/demo/Util.kt', source: utilSource },
        { path: 'src/app/Main.kt', source: 'package app\n\nfun run(): Int {\n    return help()\n}\n' },
    ], gradle);
    assert.equal(allOccurrences(unimported).length, 0);

    const companion = allOccurrences(await analyze('kotlin', [
        { path: 'src/demo/Util.kt', source: 'package demo\n\nclass Util {\n    companion object {\n        fun make(): Int {\n            return 1\n        }\n    }\n}\n' },
        { path: 'src/demo/Main.kt', source: 'package demo\n\nfun run(): Int {\n    return Util.make()\n}\n' },
    ], gradle));
    assert.equal(companion.length, 1);
    assert.equal(companion[0]?.proof.strategy, 'direct_call');
    assert.equal(companion[0]?.targetProvenance?.name, 'make');

    const receiver = allOccurrences(await analyze('kotlin', [{
        path: 'src/demo/S.kt',
        source: 'package demo\n\nclass S {\n    fun help(): Int {\n        return 1\n    }\n\n    fun run(): Int {\n        return help()\n    }\n}\n',
    }], gradle));
    assert.deepEqual(receiver.map((occurrence) => occurrence.proof.strategy), ['type_dispatch']);
});

test('PHP qualification admits namespace, use-imported static, and global calls and abstains on receivers and short-name guesses', async () => {
    const composer = [{ path: 'composer.json', role: 'manifest', source: '{}' }];
    const utilSource = '<?php\nnamespace Demo;\n\nfunction help(): int {\n    return 1;\n}\n';
    const mainSource = '<?php\nnamespace Demo;\n\nfunction run(): int {\n    return help();\n}\n';
    const sources = [
        { path: 'src/Util.php', source: utilSource },
        { path: 'src/Main.php', source: mainSource },
    ];
    const symbols = [
        symbol({
            file: 'src/Util.php', source: utilSource, language: 'php', name: 'help',
            marker: 'function help()', kind: 'function', qualifiedName: 'Demo.help', parentQualifiedNamePath: ['Demo'],
        }),
        symbol({
            file: 'src/Main.php', source: mainSource, language: 'php', name: 'run',
            marker: 'function run()', kind: 'function', qualifiedName: 'Demo.run', parentQualifiedNamePath: ['Demo'],
        }),
    ];
    const { evidence, records } = await qualify('php', sources, symbols, composer);
    assert.equal(calls(records).length, 1);
    const [namespaced] = allOccurrences(evidence);
    assert.equal(namespaced?.proof.strategy, 'direct_call');
    assert.equal(namespaced?.targetProvenance?.file, 'src/Util.php');

    const staticCall = allOccurrences(await analyze('php', [
        { path: 'src/Demo/Util.php', source: '<?php\nnamespace Demo;\n\nclass Util {\n    public static function make(): int {\n        return 1;\n    }\n}\n' },
        { path: 'src/App/Main.php', source: '<?php\nnamespace App;\n\nuse Demo\\Util;\n\nfunction run(): int {\n    return Util::make();\n}\n' },
    ], composer));
    assert.equal(staticCall.length, 1);
    assert.equal(staticCall[0]?.proof.strategy, 'direct_call');
    assert.equal(staticCall[0]?.targetProvenance?.file, 'src/Demo/Util.php');
    assert.equal(staticCall[0]?.targetProvenance?.name, 'make');

    // A grouped clause names its target relative to the group namespace.
    const groupedCall = allOccurrences(await analyze('php', [
        { path: 'src/Demo/Util.php', source: '<?php\nnamespace Demo;\n\nclass Util {\n    public static function make(): int {\n        return 1;\n    }\n}\n' },
        { path: 'src/App/Main.php', source: '<?php\nnamespace App;\n\nuse Demo\\{Util as U};\n\nfunction run(): int {\n    return U::make();\n}\n' },
    ], composer));
    assert.equal(groupedCall.length, 1);
    assert.equal(groupedCall[0]?.proof.strategy, 'direct_call');
    assert.equal(groupedCall[0]?.targetProvenance?.file, 'src/Demo/Util.php');

    // Without the import, `Util` means App\Util, which does not exist; CBM's
    // short-name class fallback must not turn Demo\Util into direct proof.
    const unimportedClass = allOccurrences(await analyze('php', [
        { path: 'src/Demo/Util.php', source: '<?php\nnamespace Demo;\n\nclass Util {\n    public static function make(): int {\n        return 1;\n    }\n}\n' },
        { path: 'src/App/Main.php', source: '<?php\nnamespace App;\n\nfunction run(): int {\n    return Util::make();\n}\n' },
    ], composer));
    assert.equal(unimportedClass.some((occurrence) => occurrence.proof.strategy === 'direct_call'), false);

    const global = allOccurrences(await analyze('php', [
        { path: 'src/util.php', source: '<?php\nfunction help() {\n    return 1;\n}\n' },
        { path: 'src/main.php', source: '<?php\nfunction run() {\n    return help();\n}\n' },
    ], composer));
    assert.equal(global.length, 1);
    assert.equal(global[0]?.proof.strategy, 'direct_call');
    assert.equal(global[0]?.targetProvenance?.file, 'src/util.php');

    // PHP function names are case-insensitive: inside namespace Demo, help()
    // calls Demo\HELP(), so the global help() must not be claimed.
    const shadowed = allOccurrences(await analyze('php', [
        { path: 'src/util.php', source: '<?php\nfunction help() {\n    return 1;\n}\n' },
        { path: 'src/Demo/Upper.php', source: '<?php\nnamespace Demo;\n\nfunction HELP() {\n    return 2;\n}\n' },
        { path: 'src/Demo/Main.php', source: '<?php\nnamespace Demo;\n\nfunction run() {\n    return help();\n}\n' },
    ], composer));
    assert.equal(shadowed.some((occurrence) => (
        occurrence.proof.strategy === 'direct_call' && occurrence.targetProvenance?.file === 'src/util.php'
    )), false);

    // `help()` in namespace Other is neither Other\help nor a global function;
    // CBM's any-namespace short-name match must never become direct proof.
    const guessed = allOccurrences(await analyze('php', [
        { path: 'src/Util.php', source: utilSource },
        { path: 'src/Main.php', source: '<?php\nnamespace Other;\n\nfunction run(): int {\n    return help();\n}\n' },
    ], composer));
    assert.equal(guessed.some((occurrence) => occurrence.proof.strategy === 'direct_call'), false);

    const receiver = allOccurrences(await analyze('php', [{
        path: 'src/S.php',
        source: '<?php\nnamespace Demo;\n\nclass S {\n    public function help(): int {\n        return 1;\n    }\n\n    public function run(): int {\n        return $this->help() + self::help();\n    }\n}\n',
    }], composer));
    assert.equal(receiver.length, 2);
    assert.equal(receiver.every((occurrence) => occurrence.proof.strategy === 'type_dispatch'), true);
});

async function promotedCalls(
    language: 'kotlin' | 'php',
    sources: readonly SourceInput[],
    auxiliaries: readonly AuxiliaryInput[],
) {
    const service = createLanguageAnalysisService();
    const symbols: SymbolRecord[] = [];
    for (const source of sources) {
        const analysis = await service.analyze({ content: source.source, relativePath: source.path, language });
        assert.equal(analysis.backend, 'cbm_definitions');
        symbols.push(...buildSymbolRecordsForFile({
            relativePath: source.path,
            language,
            content: source.source,
            fileHash: `hash-${source.path}`,
            extractorVersion: 'cbm-language-qualification',
            chunks: [...analysis.chunks],
            extractedSymbols: analysis.symbols,
        }));
    }
    const records = buildRelationshipsForRegistry({
        registry: createRegistry(language, sources, symbols),
        analysisByFile: new Map(sources.map((source) => [
            source.path,
            { moduleBindings: [], callSites: [], receiverTypeBindings: [], pythonFlowFacts: [] },
        ])),
        semanticEvidenceByLanguage: new Map([[language, await analyze(language, sources, auxiliaries)]]),
    });
    const label = new Map(symbols.map((entry) => [entry.symbolKey, `${entry.file}#${entry.qualifiedName}`]));
    return records
        .filter((record) => record.type === 'CALLS')
        .map((record) => [label.get(record.sourceKey), record.targetKey && label.get(record.targetKey)]);
}

test('promoted Kotlin and PHP calls bind CBM extractor symbols without qualification mode', async () => {
    assert.deepEqual(await promotedCalls('kotlin', [
        { path: 'src/demo/Util.kt', source: 'package demo\n\nobject Tools {\n    fun noop() {}\n}\n\nfun help(): Int {\n    return 1\n}\n' },
        { path: 'src/app/Main.kt', source: 'package app\n\nimport demo.help\n\nclass Main {\n    fun run(): Int {\n        return help()\n    }\n}\n' },
    ], [{ path: 'build.gradle.kts', role: 'manifest', source: '' }]), [['src/app/Main.kt#Main.run', 'src/demo/Util.kt#help']]);

    assert.deepEqual(await promotedCalls('php', [
        { path: 'src/Demo/Util.php', source: '<?php\nnamespace Demo;\n\nclass Util {\n    public static function make(): int {\n        return 1;\n    }\n}\n' },
        { path: 'src/App/Main.php', source: '<?php\nnamespace App;\n\nuse Demo\\Util;\n\nfunction run(): int {\n    return Util::make();\n}\n' },
    ], [{ path: 'composer.json', role: 'manifest', source: '{}' }]), [['src/App/Main.php#run', 'src/Demo/Util.php#Util.make']]);
});

test('Kotlin binds calls on typed class properties to the property type', async () => {
    // Each receiver type declares `inserir`, so a name guess would pick the wrong file.
    const occurrences = allOccurrences(await analyze('kotlin', [
        { path: 'src/a/Repo.kt', source: 'package a\n\ninterface Repo {\n    fun inserir(x: String): Long\n}\n' },
        { path: 'src/b/Audit.kt', source: 'package b\n\nclass Audit {\n    fun inserir(x: String): Long = 0L\n}\n' },
        { path: 'src/app/Service.kt', source: 'package app\n\nimport a.Repo\nimport b.Audit\n\n'
            + 'class Service(private val repository: Repo, private val audit: Audit) {\n'
            + '    fun save(x: String): Long = repository.inserir(x)\n'
            + '    fun log(x: String): Long = audit.inserir(x)\n}\n\n'
            + 'class Holder {\n    private val audit: Audit = Audit()\n'
            + '    fun hold(x: String): Long = this.audit.inserir(x)\n}\n' },
    ], [{ path: 'build.gradle.kts', role: 'manifest', source: '' }]))
        .filter((occurrence) => occurrence.targetProvenance?.name === 'inserir');
    assert.deepEqual(
        occurrences.map((occurrence) => [occurrence.decision, occurrence.proof.strategy, occurrence.targetProvenance?.file]),
        [
            ['resolved', 'type_dispatch', 'src/a/Repo.kt'],
            ['resolved', 'type_dispatch', 'src/b/Audit.kt'],
            ['resolved', 'type_dispatch', 'src/b/Audit.kt'],
        ],
    );
});

test('combined C++ language analysis and semantic engine bind CRLF-spliced and GoogleTest calls end-to-end', async () => {
    const sources: SourceInput[] = [
        {
            path: 'inc/util.h',
            source: '#ifndef UTIL_H\n#define UTIL_H\nint helper(int x);\n#endif\n',
        },
        {
            path: 'src/util.cpp',
            source: '#include "../inc/util.h"\nint helper(int x) { return x + 1; }\n',
        },
        {
            path: 'src/main.cpp',
            source: '#include "../inc/util.h"\r\n#define MULTI "a\\\r\nb"\r\nint run_app() { return helper(1); }\r\n',
        },
        {
            path: 'tests/math_test.cpp',
            source: '#include "../inc/util.h"\n#define TEST(a, b) void TEST_##a##_##b()\nTEST(MathSuite, Adds) {\n  helper(2);\n}\n',
        },
    ];
    const service = createLanguageAnalysisService();
    const symbols: SymbolRecord[] = [];
    for (const source of sources) {
        const analysis = await service.analyze({ content: source.source, relativePath: source.path, language: 'cpp' });
        symbols.push(...buildSymbolRecordsForFile({
            relativePath: source.path,
            language: 'cpp',
            content: source.source,
            fileHash: `hash-${source.path}`,
            extractorVersion: 'cbm-language-qualification',
            chunks: [...analysis.chunks],
            extractedSymbols: analysis.symbols,
        }));
    }
    const evidence = await analyze('cpp', sources, []);
    const records = buildRelationshipsForRegistry({
        registry: createRegistry('cpp', sources, symbols),
        analysisByFile: new Map(sources.map((source) => [
            source.path,
            { moduleBindings: [], callSites: [], receiverTypeBindings: [], pythonFlowFacts: [] },
        ])),
        semanticEvidenceByLanguage: new Map([['cpp', evidence]]),
    });
    const label = new Map(symbols.map((entry) => [entry.symbolKey, `${entry.file}#${entry.qualifiedName}`]));
    const callPairs = records
        .filter((record) => record.type === 'CALLS')
        .map((record) => [label.get(record.sourceKey), record.targetKey && label.get(record.targetKey)]);
    assert.ok(
        callPairs.some(([src, tgt]) => src === 'src/main.cpp#run_app' && tgt === 'src/util.cpp#helper'),
        `CRLF-spliced C++ caller must bind to helper definition, got ${JSON.stringify(callPairs)}`,
    );
    const gtestOccurrences = (evidence.occurrencesByFile.get('tests/math_test.cpp') ?? []).filter(
        (occurrence) => occurrence.decision === 'resolved' && occurrence.targetProvenance?.file === 'src/util.cpp' && occurrence.targetProvenance?.name === 'helper',
    );
    assert.equal(gtestOccurrences.length, 1, 'GoogleTest body must emit resolved semantic occurrence to helper');
});

test('Rust vec! resolves calls in list and repeat arguments without inventing literal calls', async () => {
    for (const expression of ['vec![make(2)]', 'vec![make(3); 4]', 'vec![42]']) {
        const file = 'src/lib.rs';
        const source = 'fn make(x: usize) -> usize { x + 1 }\n' +
            'pub fn run() -> Vec<usize> { ' + expression + ' }\n';
        const symbols = ['make', 'run'].map(name => symbol({
            file, source, language: 'rust', name, marker: 'fn ' + name, kind: 'function', qualifiedName: name,
        }));
        const { evidence, records } = await qualify('rust', [{ path: file, source }], symbols, [{
            path: 'Cargo.toml', role: 'manifest', source: '[package]\nname = "demo"\nversion = "0.1.0"\n',
        }]);
        const expected = expression.includes('make') ? 1 : 0;
        const resolved = (evidence.occurrencesByFile.get(file) ?? [])
            .filter(call => call.decision === 'resolved' && call.proof.strategy === 'direct_call');
        assert.equal(resolved.length, expected, expression);
        assert.equal(calls(records).length, expected, expression);
    }
});

test('Java record patterns accept final components but still diagnose a missing binding', async () => {
    for (const binding of ['final int x', 'final int']) {
        const result = await analyze('java', [{
            path: 'src/demo/Point.java',
            source: 'package demo; record Point(int x) { boolean check(Object obj) { return obj instanceof Point(' +
                binding + '); } }',
        }]);
        assert.equal(result.partialFiles?.length ?? 0, binding === 'final int x' ? 0 : 1, binding);
    }
});

test('Java A1 compiler-verified interface and concrete receiver dispatch admit declared targets and never guess implementors', async (t) => {
    const sources: SourceInput[] = [
        { path: 'src/demo/Task.java', source: 'package demo;\npublic interface Task {\n    int value();\n}\n' },
        { path: 'src/demo/Only.java', source: 'package demo;\npublic class Only implements Task {\n    public int value() { return 1; }\n}\n' },
        { path: 'src/demo/Second.java', source: 'package demo;\npublic class Second implements Task {\n    public int value() { return 2; }\n}\n' },
        { path: 'src/demo/Unrelated.java', source: 'package demo;\npublic class Unrelated {\n    public int value() { return 3; }\n}\n' },
        {
            path: 'src/demo/Caller.java',
            source: 'package demo;\npublic class Caller {\n    int runInterface(Task task) { return task.value(); }\n    int runConcrete(Only only) { return only.value(); }\n}\n',
        },
    ];
    const pom = [{ path: 'pom.xml', role: 'manifest', source: '<project />' }];

    // Verify compiler truth with javac + javap -c in disposable storage.
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-java-a1-'));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const outDir = path.join(tmpDir, 'classes');
    fs.mkdirSync(outDir, { recursive: true });
    const javaPaths: string[] = [];
    for (const entry of sources) {
        const full = path.join(tmpDir, entry.path);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, entry.source, 'utf8');
        javaPaths.push(full);
    }
    execFileSync('javac', ['-d', outDir, ...javaPaths], { stdio: 'pipe' });
    const bytecode = execFileSync('javap', ['-c', '-cp', outDir, 'demo.Caller'], { encoding: 'utf8' });
    assert.match(bytecode, /invokeinterface\s+#\d+,\s+\d+\s+\/\/\s+InterfaceMethod\s+demo\/Task\.value:\(\)I/);
    assert.match(bytecode, /invokevirtual\s+#\d+\s+\/\/\s+Method\s+demo\/Only\.value:\(\)I/);

    const service = createLanguageAnalysisService();
    async function resolveJavaCalls(inputSources: readonly SourceInput[]) {
        const symbols: SymbolRecord[] = [];
        for (const source of inputSources) {
            const analysis = await service.analyze({ content: source.source, relativePath: source.path, language: 'java' });
            symbols.push(...buildSymbolRecordsForFile({
                relativePath: source.path,
                language: 'java',
                content: source.source,
                fileHash: `hash-${source.path}`,
                extractorVersion: 'cbm-language-qualification',
                chunks: [...analysis.chunks],
                extractedSymbols: analysis.symbols,
            }));
        }
        const evidence = await analyze('java', inputSources, pom);
        const records = buildRelationshipsForRegistry({
            registry: createRegistry('java', inputSources, symbols),
            analysisByFile: new Map(inputSources.map((source) => [
                source.path,
                { moduleBindings: [], callSites: [], receiverTypeBindings: [], pythonFlowFacts: [] },
            ])),
            semanticEvidenceByLanguage: new Map([['java', evidence]]),
        });
        const byId = new Map(symbols.map((entry) => [entry.symbolInstanceId, `${entry.file}#${entry.qualifiedName}`]));
        const callEdges = records
            .filter((record) => record.type === 'CALLS')
            .map((record) => `${byId.get(record.sourceInstanceId!)} -> ${byId.get(record.targetInstanceId!)}`);
        return { evidence, callEdges };
    }

    // Multiple implementors + unrelated same-name method: interface call targets Task.value, concrete targets Only.value.
    const full = await resolveJavaCalls(sources);
    assert.deepEqual(full.callEdges.sort(), [
        'src/demo/Caller.java#Caller.runConcrete -> src/demo/Only.java#Only.value',
        'src/demo/Caller.java#Caller.runInterface -> src/demo/Task.java#Task.value',
    ]);
    const callerOccurrences = full.evidence.occurrencesByFile.get('src/demo/Caller.java') ?? [];
    assert.equal(callerOccurrences.find((o) => o.targetProvenance?.file === 'src/demo/Task.java')?.proof.strategy, 'interface_dispatch');
    assert.equal(callerOccurrences.find((o) => o.targetProvenance?.file === 'src/demo/Only.java')?.proof.strategy, 'type_dispatch');

    // Single-implementor negative guard: removing Second must NEVER collapse Task.value() into Only.value().
    const singleImpl = await resolveJavaCalls(sources.filter((s) => s.path !== 'src/demo/Second.java'));
    assert.deepEqual(singleImpl.callEdges.sort(), [
        'src/demo/Caller.java#Caller.runConcrete -> src/demo/Only.java#Only.value',
        'src/demo/Caller.java#Caller.runInterface -> src/demo/Task.java#Task.value',
    ]);

    // Changing the receiver type replaces the old edge cleanly (no stale edge).
    const changed = await resolveJavaCalls(sources.map((s) => (
        s.path === 'src/demo/Caller.java'
            ? { ...s, source: 'package demo;\npublic class Caller {\n    int runInterface(Second task) { return task.value(); }\n    int runConcrete(Only only) { return only.value(); }\n}\n' }
            : s
    )));
    assert.deepEqual(changed.callEdges.sort(), [
        'src/demo/Caller.java#Caller.runConcrete -> src/demo/Only.java#Only.value',
        'src/demo/Caller.java#Caller.runInterface -> src/demo/Second.java#Second.value',
    ]);

    // Cross-package explicit single-type import resolves; conflicting explicit single-type
    // imports (in either order), ambiguous dual wildcard imports, and unknown receivers abstain,
    // while repeated identical explicit imports remain resolved.
    const importsResult = await resolveJavaCalls([
        { path: 'src/a/Box.java', source: 'package a;\npublic class Box {\n    public int ping() { return 1; }\n}\n' },
        { path: 'src/b/Box.java', source: 'package b;\npublic class Box {\n    public int ping() { return 2; }\n}\n' },
        { path: 'src/c/Explicit.java', source: 'package c;\nimport a.Box;\npublic class Explicit {\n    int run(Box box) { return box.ping(); }\n}\n' },
        { path: 'src/c/Repeated.java', source: 'package c;\nimport a.Box;\nimport a.Box;\npublic class Repeated {\n    int run(Box box) { return box.ping(); }\n}\n' },
        { path: 'src/c/ConflictAB.java', source: 'package c;\nimport a.Box;\nimport b.Box;\npublic class ConflictAB {\n    int run(Box box) { return box.ping(); }\n}\n' },
        { path: 'src/c/ConflictBA.java', source: 'package c;\nimport b.Box;\nimport a.Box;\npublic class ConflictBA {\n    int run(Box box) { return box.ping(); }\n}\n' },
        { path: 'src/c/Ambiguous.java', source: 'package c;\nimport a.*;\nimport b.*;\npublic class Ambiguous {\n    int run(Box box) { return box.ping(); }\n}\n' },
        { path: 'src/c/UnknownRecv.java', source: 'package c;\npublic class UnknownRecv {\n    int run(Missing box) { return box.ping(); }\n}\n' },
    ]);
    assert.deepEqual(importsResult.callEdges.sort(), [
        'src/c/Explicit.java#Explicit.run -> src/a/Box.java#Box.ping',
        'src/c/Repeated.java#Repeated.run -> src/a/Box.java#Box.ping',
    ]);

    // A sibling type is only a fallback when the name has no single-type import.
    const localBox = await resolveJavaCalls([
        ...['a', 'b', 'c'].map(pkg => ({
            path: `src/${pkg}/Box.java`,
            source: `package ${pkg};\npublic class Box { public int ping() { return 1; } }\n`,
        })),
        ...Object.entries({
            Single: 'import a.Box;',
            Double: 'import a.Box;\nimport a.Box;',
            ConflictAB: 'import a.Box;\nimport b.Box;',
            ConflictBA: 'import b.Box;\nimport a.Box;',
            Missing: 'import missing.Box;',
            Local: '',
        }).map(([name, imports]) => ({
            path: `src/c/${name}.java`,
            source: `package c;\n${imports}\npublic class ${name} { int run(Box box) { return box.ping(); } }\n`,
        })),
    ]);
    assert.deepEqual(localBox.callEdges.sort(), [
        'src/c/Double.java#Double.run -> src/a/Box.java#Box.ping',
        'src/c/Local.java#Local.run -> src/c/Box.java#Box.ping',
        'src/c/Single.java#Single.run -> src/a/Box.java#Box.ping',
    ]);

    // Multi-field class with parameter shadowing preserves exact field and parameter types (CBM 99fda2aa).
    const fieldsResult = await resolveJavaCalls([
        { path: 'src/demo/A.java', source: 'package demo;\npublic class A { public int go() { return 1; } }\n' },
        { path: 'src/demo/B.java', source: 'package demo;\npublic class B { public int go() { return 2; } }\n' },
        {
            path: 'src/demo/Holder.java',
            source: 'package demo;\npublic class Holder {\n    A first;\n    B second;\n    int f1; int f2; int f3;\n    int callFields() { return first.go() + second.go(); }\n    int callShadowed(B first) { return first.go(); }\n}\n',
        },
    ]);
    assert.deepEqual(fieldsResult.callEdges.sort(), [
        'src/demo/Holder.java#Holder.callFields -> src/demo/A.java#A.go',
        'src/demo/Holder.java#Holder.callFields -> src/demo/B.java#B.go',
        'src/demo/Holder.java#Holder.callShadowed -> src/demo/B.java#B.go',
    ]);
});

test('PHP A2 synced member walk, deep constructor stack, cyclic ancestry, and same-namespace resolution', async () => {
    const composer = [{ path: 'composer.json', role: 'manifest', source: '{}' }];
    const deepStmts = Array.from({ length: 80 }, (_, i) => `        $x${i} = ${i};`).join('\n');
    const evidence = await analyze('php', [
        { path: 'src/App/SameNs.php', source: '<?php\nnamespace App;\nclass Helper { public static function ping(): int { return 1; } }\nfunction local_fn(): int { return 1; }\n' },
        { path: 'src/Other/SameNs.php', source: '<?php\nnamespace Other;\nclass Helper { public static function ping(): int { return 2; } }\nfunction local_fn(): int { return 2; }\n' },
        {
            path: 'src/App/Caller.php',
            source: `<?php\nnamespace App;\nclass Base { public function fromBase(): int { return 2; } }\nclass Dep { public function hit(): int { return 3; } }\nclass Sub extends Base {\n    private Dep $dep;\n    public function __construct(Dep $dep) {\n${deepStmts}\n        $this->dep = $dep;\n    }\n    public function run(Sub $s): int {\n        return Helper::ping() + local_fn() + $s->fromBase() + $this->dep->hit();\n    }\n}\n`,
        },
        {
            path: 'src/App/Cyclic.php',
            source: '<?php\nnamespace App;\nclass CycA extends CycB {}\nclass CycB extends CycA { public function go(CycA $a): int { return $a->missing(); } }\n',
        },
    ], composer);

    const callerOccs = evidence.occurrencesByFile.get('src/App/Caller.php') ?? [];
    assert.ok(callerOccs.some((o) => o.proof.strategy === 'direct_call' && o.decision === 'resolved' && o.targetProvenance?.file === 'src/App/SameNs.php' && o.targetProvenance.name === 'ping'));
    assert.ok(callerOccs.some((o) => o.proof.strategy === 'direct_call' && o.decision === 'resolved' && o.targetProvenance?.file === 'src/App/SameNs.php' && o.targetProvenance.name === 'local_fn'));
    const fromBaseOcc = callerOccs.find((o) => o.proof.strategy === 'type_dispatch' && o.decision === 'resolved' && o.targetProvenance?.name === 'fromBase');
    assert.ok(fromBaseOcc);
    // Declaring owner is Base, but the declared receiver is Sub; unproven receiverBinding must be omitted.
    assert.equal(fromBaseOcc.targetProvenance?.ownerName, 'Base');
    assert.equal(fromBaseOcc.proof.receiverBinding, undefined);
    assert.ok(callerOccs.some((o) => o.proof.strategy === 'type_dispatch' && o.decision === 'resolved' && o.targetProvenance?.name === 'hit'));
    const cyclicOccs = evidence.occurrencesByFile.get('src/App/Cyclic.php') ?? [];
    assert.equal(cyclicOccs.some((o) => o.decision === 'resolved'), false);
});

test('Rust A2 repeated analyses preserve scratch lifetime and seed-type fields without fabricating external calls', async () => {
    const cargo = [{ path: 'Cargo.toml', role: 'manifest', source: '[package]\nname = "demo"\nversion = "0.1.0"\n' }];
    const source = 'use reqwest::Client;\nstruct Api { client: Client }\nfn helper() -> usize { 1 }\npub fn run(api: &Api) -> Vec<usize> { let _ = api.client.get("https://example.com"); vec![helper(), 42] }\n';
    for (let i = 0; i < 3; i++) {
        const evidence = await analyze('rust', [{ path: 'src/lib.rs', source }], cargo);
        const resolved = (evidence.occurrencesByFile.get('src/lib.rs') ?? [])
            .filter((o) => o.decision === 'resolved');
        assert.equal(resolved.length, 1, `iteration ${i}`);
        assert.equal(resolved[0]?.proof.strategy, 'direct_call');
        assert.equal(resolved[0]?.targetProvenance?.name, 'helper');
    }
});
