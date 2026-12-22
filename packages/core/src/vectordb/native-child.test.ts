import assert from 'node:assert/strict';
import childProcess, { type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { queryDirectories } from '../navigation/query-index';
import { NAVIGATION_PACK, NavigationPackWriter, QUERY_INDEX } from '../symbols/navigation-pack';
import { NativeIndexTimeoutError, NATIVE_INDEX_TIMEOUT_MS, nativeExit } from './native-child';
import { NativeVectorDatabase } from './native-vectordb';

const launch = childProcess.spawn;
const hang = (options: childProcess.SpawnOptions = {}) =>
    launch(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], options);

// Every native launch becomes a real process that never reads, writes or exits.
function stuckNative(t: TestContext) {
    let started!: (child: ChildProcess) => void;
    const child = new Promise<ChildProcess>(resolve => { started = resolve; });
    const stub = t.mock.method(childProcess, 'spawn', ((_file: string, _args: string[], options?: childProcess.SpawnOptions) => {
        const process = hang(options);
        started(process);
        return process;
    }) as unknown as typeof childProcess.spawn);
    syncBuiltinESMExports();
    t.after(async () => {
        stub.mock.restore();
        syncBuiltinESMExports();
    });
    return child;
}

function workspace(t: TestContext) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-native-child-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    return root;
}

async function candidate(root: string) {
    const database = new NativeVectorDatabase({ databasePath: root });
    await database.createHybridCollection('stuck', 256, undefined, { deferIndexBuild: true });
    return database;
}

const jobs: Record<string, (t: TestContext) => Promise<{
    run(signal?: AbortSignal): Promise<unknown>;
    verify(): void;
}>> = {
    'query index': async () => ({
        run: signal => queryDirectories(Buffer.alloc(0), Buffer.alloc(0), [], undefined, signal),
        verify() {},
    }),
    'navigation pack': async t => {
        const root = workspace(t);
        const writer = new NavigationPackWriter();
        // Larger than a pipe buffer, so the write is still pending at the kill.
        await writer.add(QUERY_INDEX, Buffer.alloc(4 * 1024 * 1024, 1));
        return {
            run: signal => writer.publish(root, undefined, undefined, signal),
            verify: () => assert.deepEqual(fs.readdirSync(root), [], NAVIGATION_PACK + ' must not be published'),
        };
    },
    'collection build': async t => {
        const root = workspace(t);
        const database = await candidate(root);
        t.after(() => database.dropCollection('stuck'));
        return {
            run: signal => database.finalizeCollectionForSearch('stuck', signal),
            verify() {
                const left = fs.readdirSync(root, { recursive: true }).map(String);
                assert.ok(left.every(file => !/build-|index$/.test(file)), left.join());
            },
        };
    },
};

for (const [name, prepare] of Object.entries(jobs)) {
    test(`cancelling a stuck ${name} kills it before rejecting and publishes nothing`, { timeout: 20_000 }, async t => {
        const job = await prepare(t);
        const started = stuckNative(t);
        const controller = new AbortController();
        const reason = new Error('mutation cancelled');
        const result = assert.rejects(job.run(controller.signal), error => error === reason);
        const child = await started;
        controller.abort(reason);
        await result;
        assert.equal(child.signalCode, 'SIGKILL');
        job.verify();
    });

    test(`a stuck ${name} stops at the time limit`, { timeout: 20_000 }, async t => {
        const job = await prepare(t);
        const started = stuckNative(t);
        t.mock.timers.enable({ apis: ['setTimeout'] });
        const result = assert.rejects(job.run(), NativeIndexTimeoutError);
        const child = await started;
        await new Promise(resolve => setImmediate(resolve));
        t.mock.timers.tick(NATIVE_INDEX_TIMEOUT_MS);
        await result;
        assert.equal(child.signalCode, 'SIGKILL');
        job.verify();
    });

    test(`an already cancelled ${name} starts no process`, async t => {
        const job = await prepare(t);
        const spawn = t.mock.method(childProcess, 'spawn');
        syncBuiltinESMExports();
        t.after(() => { spawn.mock.restore(); syncBuiltinESMExports(); });
        await assert.rejects(job.run(AbortSignal.abort(new Error('before'))), /before/);
        assert.equal(spawn.mock.callCount(), 0);
    });
}

test('a finished process reports its status and ignores a later abort', async () => {
    const controller = new AbortController();
    const child = launch(process.execPath, ['-e', 'process.exit(3)']);
    assert.deepEqual(await nativeExit(child, controller.signal), { code: 3, crash: null });
    controller.abort();
    assert.equal(child.signalCode, null);
});

test('a launch failure is reported as itself', async () => {
    await assert.rejects(nativeExit(launch('/nonexistent/satori-query')), { code: 'ENOENT' });
});
