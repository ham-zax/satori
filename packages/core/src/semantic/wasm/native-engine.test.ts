import { createHash } from 'node:crypto';
import fs, { mkdtempSync, rmSync, writeFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ThreadedWasmSemanticProjectAnalyzer } from './wasm-threaded-analyzer';
import assert from 'node:assert/strict';
import childProcess, { spawnSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { test, type TestContext } from 'node:test';
import { nativeSemanticEngine, nativeSemanticPath } from './native-engine';
import { WasmSemanticEngine } from './wasm-engine';

const executable = nativeSemanticPath();
const fixtures = [
    ['go', 'main.go', 'package main\nfunc foo() {}\nfunc main() { foo() }'],
    ['java', 'Main.java', 'class Main { static void foo() {} static void run() { foo(); } }'],
    ['csharp', 'Main.cs', 'class Main { static void Foo() {} static void Run() { Foo(); } }'],
    ['cpp', 'main.cpp', '#ifdef FEATURE\nint h(){return 1;}\n#endif'],
    ['rust', 'src/lib.rs', 'pub fn help() {}\npub fn run() { help(); }'],
    ['kotlin', 'Main.kt', 'fun foo() {}\nfun run() { foo() }'],
    ['php', 'main.php', '<?php function foo() {} function run() { foo(); }'],
];

test('native parser batches match WASM relationships and diagnostics across all grammars', { skip: !executable }, async () => {
    const wasm = await WasmSemanticEngine.create();
    const native = nativeSemanticEngine(executable!, 30_000);
    for (const [language, file, source] of fixtures) {
        const reference = await wasm.createSession(language);
        const candidate = await native.createSession(language);
        try {
            for (const session of [reference, candidate]) {
                if (language === 'go') session.addAuxiliary('manifest', 'go.mod', 'module example.com/test\n');
                session.addSource(file, source);
                for (let i = 1; i <= 4; i++) {
                    session.addSource(i + file, source.replaceAll('foo', 'foo' + i).replaceAll('Main', 'Main' + i));
                }
            }
            const expected = await reference.resolve();
            const actual = await candidate.resolve();
            assert.deepEqual(actual, expected, language);
            assert.deepEqual(candidate.diagnostics(), reference.diagnostics(), language);
            if (language === 'go') assert.ok(actual.length);
            if (language === 'cpp') assert.ok(candidate.diagnostics().length);
        } finally {
            reference.destroy();
            candidate.destroy();
        }
    }
});

test('native process rejects incomplete and oversized fields without output', { skip: !executable }, () => {
    for (const input of [Buffer.from([2, 0, 0, 0, 103]), Buffer.alloc(4, 255)]) {
        const result = spawnSync(executable!, [], { input });
        assert.equal(result.status, 2);
        assert.equal(result.stdout.length, 0);
    }
});

test('engine rejections carry the native error code and diagnostic', { skip: !executable }, () => {
    const result = spawnSync(executable!, [], { input: Buffer.from([1, 0, 0, 0, 120]) });
    assert.equal(result.status, 3);
    assert.match(result.stderr.toString(), /semantic error -?\d+: .+/);
});

function observeNativeLaunches(t: TestContext) {
    const spawn = childProcess.spawn;
    let launches = 0;
    const replacement = t.mock.method(childProcess, 'spawn', (function (command: string, ...args: unknown[]) {
        if (command === executable) launches++;
        return Reflect.apply(spawn, childProcess, [command, ...args]);
    }) as typeof spawn);
    syncBuiltinESMExports();
    t.after(() => {
        replacement.mock.restore();
        syncBuiltinESMExports();
    });
    return () => launches;
}

function fallbackFixture(t: TestContext) {
    const root = mkdtempSync(join(tmpdir(), 'semantic-fallback-'));
    const analyzer = new ThreadedWasmSemanticProjectAnalyzer();
    t.after(async () => {
        await analyzer.dispose();
        rmSync(root, { recursive: true, force: true });
    });
    const source = 'package main\nfunc helper() {}\nfunc main() { helper() }';
    const sourceFiles = [{ path: 'main.go', source, sourceHash: createHash('sha256').update(source).digest('hex') }];
    writeFileSync(join(root, 'main.go'), source);
    return { root, analyzer, input: { language: 'go', sourceRoot: root, sourceFiles, auxiliaryFiles: [] } };
}

for (const status of ['missing', 'invalid'] as const) {
    test(`disk framing falls back when the worker's native asset is ${status}`, { skip: !executable }, async t => {
        const { root, analyzer, input } = fallbackFixture(t);
        const launches = observeNativeLaunches(t);
        const invalid = join(root, 'semantic');
        writeFileSync(invalid, 'not a native executable');
        writeFileSync(join(root, 'manifest.json'), JSON.stringify({ sha256: '0'.repeat(64) }));
        const preload = join(root, 'resolve-semantic.cjs');
        // Change only this test worker's view of the optional parser package.
        // The installed parser and the parent's framing probe stay untouched.
        writeFileSync(preload, `
const Module = require('node:module');
const resolve = Module._resolveFilename;
Module._resolveFilename = function(request, ...args) {
    if (request === ${JSON.stringify(`@satori-code/native-linux-${process.arch}/assets/semantic-engine/semantic`)}) {
        ${status === 'missing'
            ? "throw Object.assign(new Error('Optional parser missing'), { code: 'MODULE_NOT_FOUND' });"
            : `return ${JSON.stringify(invalid)};`}
    }
    return Reflect.apply(resolve, this, [request, ...args]);
};
`);
        const argv = process.execArgv;
        try {
            process.execArgv = [...argv, '--require', preload];
            const actual = await analyzer.analyze(input);
            assert.ok(actual.occurrencesByFile.get('main.go')?.some(o => o.targetProvenance?.name === 'helper'));
            assert.equal(launches(), 0);
        } finally {
            process.execArgv = argv;
        }
    });
}

test('the parser is verified immediately before launch, not before framing the disk request', { skip: !executable }, async t => {
    const { analyzer, input } = fallbackFixture(t);
    const launches = observeNativeLaunches(t);
    await analyzer.prepareSourceTreesLazy('go', () => assert.fail('native worker was not ready'));
    const read = fs.readFileSync;
    let checks = 0;
    t.mock.method(fs, 'readFileSync', (function (file: Parameters<typeof fs.readFileSync>[0], ...args: unknown[]) {
        if (file === executable) {
            checks++;
            return Buffer.from('different bytes observed during launch verification');
        }
        return Reflect.apply(read, fs, [file, ...args]);
    }) as typeof fs.readFileSync);
    const actual = await analyzer.analyze(input);
    assert.ok(actual.occurrencesByFile.get('main.go')?.some(o => o.targetProvenance?.name === 'helper'));
    assert.equal(checks, 1);
    assert.equal(launches(), 0);
});

test('verified disk sources match inline observations and decline stale bytes and links', { skip: !executable }, async t => {
    const root = mkdtempSync(join(tmpdir(), 'semantic-input-'));
    const analyzer = new ThreadedWasmSemanticProjectAnalyzer();
    t.after(async () => { await analyzer.dispose(); rmSync(root, { recursive: true, force: true }); });
    const source = 'package main\n// 雪\nfunc foo() {}\nfunc main() { foo() }';
    const sourceHash = createHash('sha256').update(source).digest('hex');
    const file = join(root, 'main.go');
    writeFileSync(file, source);
    const input = { language: 'go', sourceFiles: [{ path: 'main.go', source, sourceHash }], auxiliaryFiles: [] };
    const expected = await analyzer.analyze(input);
    assert.ok(expected.occurrencesByFile.size);
    assert.deepEqual(await analyzer.analyze({ ...input, sourceRoot: root }), expected);
    const engine = nativeSemanticEngine(executable!, 5000, undefined, root);
    const session = await engine.createSession('go');
    session.addSource('main.go', sourceHash);
    assert.ok((await session.resolve()).length);
    writeFileSync(file, 'package main');
    await assert.rejects(session.resolve(), /observation changed/);
    assert.deepEqual(await analyzer.analyze({ ...input, sourceRoot: root }), expected);
    rmSync(file);
    writeFileSync(join(root, 'other.go'), source);
    symlinkSync('other.go', file);
    await assert.rejects(session.resolve(), /observation changed/);
    session.destroy();
});

const javaOrderProbe = process.env.SATORI_JAVA_SORT_TEST_BINARY ?? executable;
test('native Java resolves explicit imports across a four-caller batch', { skip: !javaOrderProbe }, async () => {
    const native = nativeSemanticEngine(javaOrderProbe!, 30_000);
    const session = await native.createSession('java');
    const callers = [
        ['Fourth', 'toolkit.special', 'src/toolkit/special/Shared.java'],
        ['Second', 'toolkit.basic', 'src/toolkit/basic/Shared.java'],
        ['Third', 'toolkit.special', 'src/toolkit/special/Shared.java'],
        ['First', 'toolkit.basic', 'src/toolkit/basic/Shared.java'],
    ] as const;
    try {
        session.addAuxiliary('manifest', 'pom.xml', '<project />');
        // Four explicit users enter the same native worker batch before the
        // imported definitions, whose insertion order is intentionally unsorted.
        for (const [name, pkg] of callers) {
            session.addSource('src/client/' + name + '.java',
                'package client; import ' + pkg + '.Shared; class ' + name
                + ' { static int result() { return Shared.ping(); } }');
        }
        for (const pkg of ['toolkit.special','toolkit.basic']) {
            session.addSource('src/' + pkg.replace('.', '/') + '/Shared.java',
                'package ' + pkg + '; public class Shared { public static int ping() { return 7; } }');
        }
        const raw = await session.resolve();
        for (const [name, , expected] of callers) {
            const hits = raw.filter(row => row.sourceFile === 'src/client/' + name + '.java' && row.targetName === 'ping');
            assert.deepEqual(hits.map(row => [row.targetFile, row.decision]), [[expected, 1]], name);
        }
        assert.deepEqual(session.diagnostics(), []);
    } finally {
        session.destroy();
    }
});
