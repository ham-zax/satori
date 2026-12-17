import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { PassThrough } from 'node:stream';
import test, { type TestContext } from 'node:test';
import { queryDirectories } from './query-index';

test('query index reports the native rejection of a mismatched document count', async () => {
    await assert.rejects(queryDirectories(Buffer.alloc(0), Buffer.alloc(0), [1]), /invalid document count/);
});

// An early exit can close stdin before stderr drains. Control the order rather
// than relying on pipe capacity or racing the native process in a large test.
function controlledQuery(t: TestContext) {
    const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough().resume(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
    });
    const spawn = t.mock.method(childProcess, 'spawn', (() => child) as unknown as typeof childProcess.spawn);
    syncBuiltinESMExports();
    t.after(() => {
        spawn.mock.restore();
        syncBuiltinESMExports();
    });
    const result = queryDirectories(Buffer.alloc(0), Buffer.alloc(0), []);
    return { child, result };
}

test('an early broken pipe does not mask a later query index diagnostic', async t => {
    const { child, result } = controlledQuery(t);
    child.stdin.emit('error', Object.assign(new Error('broken pipe'), { code: 'EPIPE' }));
    child.stderr.write('error: invalid document count\n');
    child.emit('close', 1);
    await assert.rejects(result, { message: 'error: invalid document count' });
});

test('a query executable launch failure takes precedence over write errors', async t => {
    const { child, result } = controlledQuery(t);
    const launch = new Error('could not launch query');
    child.emit('error', launch);
    child.stdin.emit('error', Object.assign(new Error('broken pipe'), { code: 'EPIPE' }));
    child.emit('close', -1);
    await assert.rejects(result, error => error === launch);
});

for (const [status, diagnostic, code] of [[0, 'notice', 'EPIPE'], [1, '  ', 'EPIPE'], [1, 'error', 'EIO']] as const) {
    test(`query index retains ${code} on exit ${status} without a superseding diagnostic`, async t => {
        const { child, result } = controlledQuery(t);
        const transport = Object.assign(new Error('write failed'), { code });
        child.stderr.write(diagnostic);
        child.stdin.emit('error', transport);
        child.emit('close', status);
        await assert.rejects(result, error => error === transport);
    });
}
