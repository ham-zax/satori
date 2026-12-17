import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test, { type TestContext } from 'node:test';
import { DiskObservationChanged, NativeUnavailable, nativeSemanticPath, runNative } from './native-engine';
import { ThreadedWasmSemanticProjectAnalyzer } from './wasm-threaded-analyzer';

function fakeChild() {
    return Object.assign(new EventEmitter(), {
        stdin: new PassThrough().resume(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        kills: [] as NodeJS.Signals[],
        kill(signal: NodeJS.Signals) { this.kills.push(signal); return true; },
    });
}

function mockSpawn(t: TestContext, launch: () => ReturnType<typeof fakeChild>) {
    const stub = t.mock.method(childProcess, 'spawn', launch as unknown as typeof childProcess.spawn);
    syncBuiltinESMExports();
    t.after(() => {
        stub.mock.restore();
        syncBuiltinESMExports();
    });
    return stub;
}

const epipe = () => Object.assign(new Error('early EPIPE'), { code: 'EPIPE' });
const input = Buffer.from('test');

for (const [scenario, exitCode, signal] of [
    ['crash with an early broken input pipe', null, 'SIGSEGV'],
    ['crash without an input error', null, 'SIGABRT'],
    ['native output failure', 4, null],
    ['helper not executable', 126, null],
    ['helper missing at launch', 127, null],
    ['unexpected native exit', 19, null],
    ['input lost although helper reported success', 0, null],
] as const) {
    test(`native ${scenario} permits WASM fallback`, async t => {
        const child = fakeChild();
        mockSpawn(t, () => child);
        const result = runNative('/fixture/native-semantic', input, new AbortController().signal);
        const checked = assert.rejects(result, NativeUnavailable);
        if (signal === 'SIGSEGV' || exitCode === 0) child.stdin.emit('error', epipe());
        child.emit('close', exitCode, signal);
        await checked;
    });
}

for (const exitCode of [2, 3, 5] as const) {
    test(`native status ${exitCode} keeps its meaning even after early EPIPE`, async t => {
        const child = fakeChild();
        mockSpawn(t, () => child);
        const result = runNative('/fixture/native-semantic', input, new AbortController().signal);
        const checked = assert.rejects(result, error => {
            assert(!(error instanceof NativeUnavailable));
            if (exitCode === 5) return error instanceof DiskObservationChanged;
            assert(error instanceof Error);
            return error.message === 'intentional engine diagnostic';
        });
        child.stdin.emit('error', epipe());
        child.stderr.write('intentional engine diagnostic\n');
        child.emit('close', exitCode, null);
        await checked;
    });
}

test('the native output limit is an error, not a WASM retry even after a crash', async t => {
    const child = fakeChild();
    mockSpawn(t, () => child);
    const result = runNative('/fixture/native-semantic', input, new AbortController().signal);
    const checked = assert.rejects(result, error => error instanceof Error && !(error instanceof NativeUnavailable)
        && error.message === 'Native semantic output exceeds limit');
    // The accounting only uses length before refusing the chunk.
    child.stdout.emit('data', { length: 100 * 1024 * 1024 + 1 } as Buffer);
    child.stdin.emit('error', epipe());
    child.emit('close', null, 'SIGKILL');
    assert.deepEqual(child.kills, ['SIGKILL']);
    await checked;
});

test('caller abort takes precedence over an early pipe error and later native crash', async t => {
    const child = fakeChild();
    const spawns = mockSpawn(t, () => child);
    const controller = new AbortController();
    const reason = new Error('caller cancelled');
    const result = runNative('/fixture/native-semantic', input, controller.signal);
    const checked = assert.rejects(result, error => error === reason);
    controller.abort(reason);
    child.stdin.emit('error', epipe());
    child.emit('close', null, 'SIGKILL');
    await checked;
    await assert.rejects(runNative('/fixture/native-semantic', input, controller.signal), error => error === reason);
    assert.equal(spawns.mock.callCount(), 1, 'an already aborted request must not create a child');
    assert.deepEqual(child.kills, ['SIGKILL']);
});

const executable = nativeSemanticPath();
for (const failure of ['crash with EPIPE', 'exit 4', 'exit 126', 'exit 127'] as const) {
    test(`threaded disk analysis recovers from ${failure} using actual WASM`, { skip: !executable }, async t => {
        const root = mkdtempSync(join(tmpdir(), 'satori-semantic-runtime-fallback-'));
        const analyzer = new ThreadedWasmSemanticProjectAnalyzer();
        t.after(async () => { await analyzer.dispose(); rmSync(root, { recursive: true, force: true }); });
        const source = 'package main\nfunc helper() {}\nfunc main() { helper() }\n';
        writeFileSync(join(root, 'main.go'), source);
        const spawns = mockSpawn(t, () => {
            const child = fakeChild();
            child.stdin.once('finish', () => queueMicrotask(() => {
                if (failure === 'crash with EPIPE') {
                    child.stdin.emit('error', epipe());
                    child.emit('close', null, 'SIGSEGV');
                } else child.emit('close', Number(failure.split(' ')[1]), null);
            }));
            return child;
        });
        const evidence = await analyzer.analyze({
            language: 'go', sourceRoot: root, auxiliaryFiles: [],
            sourceFiles: [{ path: 'main.go', source, sourceHash: createHash('sha256').update(source).digest('hex') }],
        });
        assert(evidence.occurrencesByFile.get('main.go')?.some(row => row.targetProvenance?.name === 'helper'));
        assert.equal(evidence.coverage?.status, 'complete');
        assert.equal(spawns.mock.callCount(), 1, 'fall back to WASM, not another native attempt');
    });
}
