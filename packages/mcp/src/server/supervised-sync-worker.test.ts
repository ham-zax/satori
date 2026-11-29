import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import type { MutationOperationPhase, RootMutationExecution, RootMutationRuntime } from '@satori-code/core/integration';
import { startSupervisedSyncWorker } from './supervised-sync-worker.js';

async function waitFor(check: () => boolean, label: string): Promise<void> {
    const deadline = Date.now() + 5_000;
    while (!check()) {
        if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}`);
        await new Promise<void>(resolve => setImmediate(resolve));
    }
}

function absent(pid: number): boolean {
    try { process.kill(-pid, 0); return false; }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') return true;
        throw error;
    }
}

function fixture(options: {
    terminalPhase?: 'completed' | 'blocked';
    holdCompletion?: boolean;
    waitForCancellation?: boolean;
    failBinding?: boolean;
    manualProgress?: boolean;
    withholdCancellationReceipt?: boolean;
} = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-demand-sync-'));
    const workerPath = path.join(root, 'worker.cjs');
    const pidFile = path.join(root, 'pids');
    const startedFile = path.join(root, 'started');
    const terminalFile = path.join(root, 'terminal');
    const cancelledFile = path.join(root, 'cancelled');
    const commandsFile = path.join(root, 'commands.json');
    const terminalPhase = options.terminalPhase ?? 'completed';
    fs.writeFileSync(workerPath, `
const fs = require('node:fs');
const operationId = process.env.SATORI_MUTATION_OPERATION_ID;
fs.appendFileSync(${JSON.stringify(pidFile)}, process.pid + '\\n');
process.on('SIGUSR1', () => process.exit(0));
process.on('SIGWINCH', () => {
    const messages = JSON.parse(fs.readFileSync(${JSON.stringify(commandsFile)}, 'utf8'));
    for (const message of messages) process.send({ ...message, operationId: message.operationId ?? operationId });
    process.send({ type: 'mutation_worker_heartbeat', operationId });
});
process.on('message', message => {
    if (message.type === 'mutation_worker_cancel') {
        fs.writeFileSync(${JSON.stringify(cancelledFile)}, message.reason || '');
        if (${options.withholdCancellationReceipt === true}) return;
        process.send({ type: 'mutation_worker_cancelled', operationId, reason: message.reason },
            () => { if (!${options.waitForCancellation === true}) process.exit(0); });
    }
    if (message.type !== 'mutation_worker_start') return;
    fs.writeFileSync(${JSON.stringify(startedFile)}, message.boundOperationId);
    if (${options.manualProgress === true}) return;
    process.send({ type: 'mutation_worker_progress', operationId, sequence: 1, phase: 'scanning', progress: 25 });
    if (${options.waitForCancellation === true}) return;
    process.send({ type: 'mutation_worker_progress', operationId, sequence: 2,
        phase: ${JSON.stringify(terminalPhase)}, progress: 100 });
    process.send({ type: 'mutation_worker_completed', operationId,
        result: { mode: 'synced', stats: { added: 1, removed: 2, modified: 3 } } }, () => {
        fs.writeFileSync(${JSON.stringify(terminalFile)}, '');
        if (!${options.holdCompletion === true}) process.exit(0);
    });
});
process.send({ type: 'mutation_worker_ready', operationId });
`);
    const controller = new AbortController();
    const bound: Array<{ pid: number; processGroupId: number }> = [];
    const updates: Array<{ phase: string; progress?: number }> = [];
    const activity = { operationId: 'sync-fixture' };
    let operation: { id: string; phase: MutationOperationPhase } | undefined = { id: 'sync-fixture', phase: 'scanning' };
    let heartbeatCount = 0;
    let updateAttempts = 0;
    let updateError: Error | undefined;
    let sequence = 0;
    const completions: Array<Promise<unknown>> = [];
    const execution = {
        id: 'sync-fixture',
        signal: controller.signal,
        heartbeat: () => { heartbeatCount += 1; },
        update: (phase: MutationOperationPhase, update: { progress?: number }) => {
            updateAttempts += 1;
            if (updateError) throw updateError;
            updates.push({ phase, ...update });
            if (operation) operation = { ...operation, phase };
        },
        bindExecutor: (executor: { pid: number; processGroupId: number }) => {
            if (options.failBinding) throw new Error('binding rejected');
            bound.push(executor);
            return activity;
        },
    } as unknown as RootMutationExecution;
    const mutationRuntime = {
        getCurrentOperation: () => operation,
        requestCancellation: () => { throw new Error('unexpected no-progress cancellation'); },
    } as unknown as RootMutationRuntime;
    const pids = () => fs.existsSync(pidFile)
        ? fs.readFileSync(pidFile, 'utf8').trim().split('\n').filter(Boolean).map(Number)
        : [];
    const release = () => {
        for (const pid of pids()) {
            try { process.kill(pid, 'SIGUSR1'); } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
            }
        }
    };
    const start = async () => {
        const started = await startSupervisedSyncWorker({ codebasePath: root, execution, mutationRuntime, workerPath });
        completions.push(started.completion);
        void started.completion.catch(() => undefined);
        return started;
    };
    const post = (messages: Array<Record<string, unknown>>) => {
        fs.writeFileSync(commandsFile, JSON.stringify(messages));
        process.kill(pids()[0], 'SIGWINCH');
    };
    const progress = async (...reports: Array<{ phase?: MutationOperationPhase; progress?: number }>) => {
        const before = heartbeatCount;
        post(reports.map(report => ({ type: 'mutation_worker_progress', sequence: ++sequence, ...report })));
        await waitFor(() => heartbeatCount > before, 'progress IPC delivery');
    };
    const cleanup = async () => {
        controller.abort(new Error('test cleanup'));
        release();
        for (const pid of pids()) await waitFor(() => absent(pid), 'sync process group to exit');
        await Promise.allSettled(completions);
        fs.rmSync(root, { recursive: true, force: true });
    };
    return {
        start, controller, pids, bound, updates, activity, startedFile, terminalFile, cancelledFile, release, cleanup,
        progress, post,
        setOperation: (value: typeof operation) => { operation = value; },
        failUpdate: (error: Error) => { updateError = error; },
        updateAttempts: () => updateAttempts,
    };
}

for (const terminalPhase of ['completed', 'blocked'] as const) {
    test(`on-demand sync preserves ${terminalPhase} results and executor binding`, { skip: process.platform !== 'linux' }, async () => {
        const scope = fixture({ terminalPhase });
        try {
            assert.deepEqual(scope.pids(), [], 'no worker exists before an admitted sync starts');
            const started = await scope.start();
            const result = await started.completion;
            assert.equal(started.boundActivity, scope.activity);
            assert.deepEqual(scope.bound, [{ pid: scope.pids()[0], processGroupId: scope.pids()[0] }]);
            assert.equal(fs.readFileSync(scope.startedFile, 'utf8'), 'sync-fixture');
            assert.deepEqual(scope.updates, [{ phase: 'scanning', progress: 25 }]);
            assert.deepEqual(result, {
                terminalPhase, terminalProgress: 100, mode: 'synced',
                stats: { added: 1, removed: 2, modified: 3 },
            });
            assert.equal(absent(scope.pids()[0]), true, 'completion proves the process group has drained');
        } finally {
            await scope.cleanup();
        }
    });
}

test('on-demand sync completion waits for the terminal worker to leave its group', { skip: process.platform !== 'linux' }, async () => {
    const scope = fixture({ holdCompletion: true });
    let completion: Promise<unknown> | undefined;
    try {
        const started = await scope.start();
        let settled = false;
        completion = started.completion.then(() => { settled = true; });
        await waitFor(() => fs.existsSync(scope.terminalFile), 'terminal message');
        assert.equal(settled, false);
        assert.equal(absent(scope.pids()[0]), false);
        scope.release();
        await completion;
        assert.equal(absent(scope.pids()[0]), true);
    } finally {
        scope.release();
        await completion?.catch(() => undefined);
        await scope.cleanup();
    }
});

test('on-demand sync cancellation retains the completion fence until the worker exits', { skip: process.platform !== 'linux' }, async () => {
    const scope = fixture({ waitForCancellation: true });
    let completion: Promise<unknown> | undefined;
    try {
        const started = await scope.start();
        let settled = false;
        completion = started.completion.then(
            () => { settled = true; return undefined; },
            error => { settled = true; return error; },
        );
        await waitFor(() => fs.existsSync(scope.startedFile), 'start delivery');
        scope.controller.abort(new Error('fixture cancellation'));
        await waitFor(() => fs.existsSync(scope.cancelledFile), 'cancellation delivery');
        assert.equal(settled, false);
        assert.equal(absent(scope.pids()[0]), false);
        scope.release();
        const error = await completion;
        assert.ok(error instanceof Error);
        assert.match(error.message, /fixture cancellation/);
        assert.equal(absent(scope.pids()[0]), true);
    } finally {
        scope.release();
        await completion?.catch(() => undefined);
        await scope.cleanup();
    }
});

test('on-demand sync startup failure drains its unbound worker before rejecting', { skip: process.platform !== 'linux' }, async () => {
    const scope = fixture({ failBinding: true });
    try {
        await assert.rejects(scope.start(), /binding rejected/);
        assert.deepEqual(scope.bound, []);
        assert.equal(fs.existsSync(scope.startedFile), false);
        assert.equal(scope.pids().length, 1);
        assert.equal(absent(scope.pids()[0]), true);
    } finally {
        await scope.cleanup();
    }
});

test('sync progress bursts deliver the latest present fields within one bounded interval', { skip: process.platform !== 'linux' }, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const scheduled = t.mock.method(globalThis, 'setTimeout');
    const scope = fixture({ manualProgress: true });
    try {
        await scope.start();
        await scope.progress({ phase: 'scanning', progress: 10 }, { progress: 20 }, { phase: 'writing' });
        assert.deepEqual(scope.updates, [], 'internal phase ticks stay buffered');
        assert.equal(scheduled.mock.calls.filter(call => call.arguments[1] === 100).length, 1);
        t.mock.timers.tick(99);
        assert.deepEqual(scope.updates, []);
        await scope.progress({ progress: 30 });
        t.mock.timers.tick(1);
        assert.deepEqual(scope.updates, [{ phase: 'writing', progress: 30 }], 'new reports do not postpone the first deadline');
        t.mock.timers.tick(100);
        assert.equal(scope.updates.length, 1, 'the timer does not repeat without progress');

        await scope.progress({ phase: 'proving' });
        t.mock.timers.tick(100);
        await scope.progress({ progress: 45 });
        t.mock.timers.tick(100);
        assert.deepEqual(scope.updates, [
            { phase: 'writing', progress: 30 },
            { phase: 'proving' },
            { phase: 'proving', progress: 45 },
        ], 'missing fields merge only within the pending snapshot; progress-only reports use the current phase');
    } finally {
        await scope.cleanup();
    }
});

for (const guarded of [
    undefined,
    { id: 'another-operation', phase: 'writing' },
    ...(['cancelling', 'completed', 'failed', 'blocked', 'cancelled'] as const)
        .map(phase => ({ id: 'sync-fixture', phase })),
] as Array<{ id: string; phase: MutationOperationPhase } | undefined>) {
    test('pending sync progress rechecks the ' + (guarded?.id === 'another-operation' ? 'stale owner' : guarded?.phase ?? 'missing operation') + ' guard', { skip: process.platform !== 'linux' }, async t => {
        t.mock.timers.enable({ apis: ['setTimeout'] });
        const scope = fixture({ manualProgress: true });
        try {
            await scope.start();
            await scope.progress({ phase: 'writing', progress: 40 });
            scope.setOperation(guarded);
            t.mock.timers.tick(100);
            assert.deepEqual(scope.updates, []);
            scope.setOperation({ id: 'sync-fixture', phase: 'scanning' });
            t.mock.timers.tick(100);
            assert.deepEqual(scope.updates, [], 'an obsolete snapshot cannot reappear when a later observation is valid');
        } finally {
            await scope.cleanup();
        }
    });
}

for (const phase of ['completed', 'blocked'] as const) {
    test(phase + ' sync progress drains the latest nonterminal snapshot without publishing terminal state', { skip: process.platform !== 'linux' }, async t => {
        t.mock.timers.enable({ apis: ['setTimeout'] });
        const scope = fixture({ manualProgress: true });
        try {
            await scope.start();
            await scope.progress({ phase: 'writing', progress: 10 }, { progress: 35 });
            assert.deepEqual(scope.updates, []);
            await scope.progress({ phase, progress: 100 });
            assert.deepEqual(scope.updates, [{ phase: 'writing', progress: 35 }]);
            await scope.progress({ phase: 'publishing', progress: 80 });
            t.mock.timers.tick(500);
            assert.deepEqual(scope.updates, [{ phase: 'writing', progress: 35 }], 'terminal receipt closes progress delivery');
            assert.equal(absent(scope.pids()[0]), false, 'progress receipt is not a process-group drain proof');
        } finally {
            await scope.cleanup();
        }
    });
}

for (const phase of ['failed', 'cancelled'] as const) {
    test(phase + ' sync progress discards its pending snapshot', { skip: process.platform !== 'linux' }, async t => {
        t.mock.timers.enable({ apis: ['setTimeout'] });
        const scope = fixture({ manualProgress: true });
        try {
            await scope.start();
            await scope.progress({ phase: 'writing', progress: 10 });
            await scope.progress({ phase });
            t.mock.timers.tick(100);
            assert.deepEqual(scope.updates, []);
        } finally {
            await scope.cleanup();
        }
    });
}

test('sync cancellation drops buffered progress while retaining the executor drain fence', { skip: process.platform !== 'linux' }, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const scope = fixture({ manualProgress: true, waitForCancellation: true });
    try {
        const started = await scope.start();
        let settled = false;
        const completion = started.completion.then(
            () => { settled = true; return undefined; },
            error => { settled = true; return error; },
        );
        await scope.progress({ phase: 'writing', progress: 10 });
        scope.controller.abort(new Error('buffered cancellation'));
        await waitFor(() => fs.existsSync(scope.cancelledFile), 'cancellation delivery');
        t.mock.timers.tick(100);
        assert.deepEqual(scope.updates, []);
        assert.equal(settled, false);
        assert.equal(absent(scope.pids()[0]), false);
        scope.release();
        assert.match(String(await completion), /buffered cancellation/);
        assert.equal(absent(scope.pids()[0]), true);
        t.mock.timers.tick(100);
        assert.deepEqual(scope.updates, [], 'no progress survives release');
    } finally {
        await scope.cleanup();
    }
});

for (const kind of ['completed', 'failed', 'cancelled'] as const) {
    test('authenticated ' + kind + ' receipt clears pending sync delivery before worker exit', { skip: process.platform !== 'linux' }, async t => {
        t.mock.timers.enable({ apis: ['setTimeout'] });
        const scheduled = t.mock.method(globalThis, 'setTimeout');
        const cleared = t.mock.method(globalThis, 'clearTimeout');
        const scope = fixture({ manualProgress: true });
        try {
            const started = await scope.start();
            let settled = false;
            const completion = started.completion.then(
                () => { settled = true; return undefined; },
                error => { settled = true; return error; },
            );
            await scope.progress({ phase: 'writing', progress: 25 });
            const timer = scheduled.mock.calls.find(call => call.arguments[1] === 100)?.result;
            assert.ok(timer, 'one bounded progress timer is owned');
            scope.post([{
                type: 'mutation_worker_' + kind,
                ...(kind === 'failed' ? { error: 'terminal fixture failure' } : {}),
                ...(kind === 'cancelled' ? { reason: 'terminal fixture cancellation' } : {}),
            }]);
            await waitFor(() => cleared.mock.calls.some(call => call.arguments[0] === timer), 'terminal receipt timer cleanup');
            assert.equal(settled, false);
            assert.equal(absent(scope.pids()[0]), false);
            const expected = kind === 'completed' ? [{ phase: 'writing', progress: 25 }] : [];
            assert.deepEqual(scope.updates, expected);
            t.mock.timers.tick(100);
            assert.deepEqual(scope.updates, expected);
            scope.release();
            const result = await completion;
            if (kind === 'completed') assert.equal(result, undefined);
            else assert.match(String(result), /terminal fixture/);
            assert.equal(absent(scope.pids()[0]), true);
            t.mock.timers.tick(100);
            assert.deepEqual(scope.updates, expected);
        } finally {
            await scope.cleanup();
        }
    });
}

test('delayed progress failure owns cancellation and rejects only after the worker drains', { skip: process.platform !== 'linux' }, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const scope = fixture({ manualProgress: true, waitForCancellation: true });
    const failure = new Error('progress lease no longer current');
    try {
        const started = await scope.start();
        let settled = false;
        const completion = started.completion.then(
            () => { settled = true; return undefined; },
            error => { settled = true; return error; },
        );
        scope.failUpdate(failure);
        await scope.progress({ phase: 'writing', progress: 30 });
        assert.equal(scope.updateAttempts(), 0);
        assert.doesNotThrow(() => t.mock.timers.tick(100), 'the timer must not create an unowned exception');
        await waitFor(() => fs.existsSync(scope.cancelledFile), 'owned progress-error cancellation');
        assert.equal(scope.updateAttempts(), 1);
        assert.equal(settled, false);
        assert.equal(absent(scope.pids()[0]), false);
        t.mock.timers.tick(100);
        assert.equal(scope.updateAttempts(), 1);
        scope.release();
        assert.equal(await completion, failure);
        assert.equal(absent(scope.pids()[0]), true);
    } finally {
        await scope.cleanup();
    }
});

test('unexpected sync exit clears buffered progress through the completion error path', { skip: process.platform !== 'linux' }, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const scope = fixture({ manualProgress: true });
    try {
        const started = await scope.start();
        await scope.progress({ phase: 'writing', progress: 30 });
        assert.deepEqual(scope.updates, []);
        scope.release();
        await assert.rejects(started.completion, /without a terminal operation message/);
        assert.equal(absent(scope.pids()[0]), true);
        t.mock.timers.tick(100);
        assert.deepEqual(scope.updates, []);
    } finally {
        await scope.cleanup();
    }
});



test('supervisor-owned cancellation clears buffered sync progress before a terminal receipt', { skip: process.platform !== 'linux' }, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const scope = fixture({ manualProgress: true, waitForCancellation: true, withholdCancellationReceipt: true });
    try {
        const started = await scope.start();
        const completion = started.completion.catch(error => error);
        await scope.progress({ phase: 'writing', progress: 30 });
        scope.post([{ type: 'mutation_worker_progress', operationId: 'wrong-id', sequence: 99, progress: 60 }]);
        await waitFor(() => fs.existsSync(scope.cancelledFile), 'supervisor-owned cancellation delivery');
        assert.equal(scope.controller.signal.aborted, false, 'protocol cancellation is independent of the caller signal');
        t.mock.timers.tick(100);
        assert.deepEqual(scope.updates, []);
        assert.equal(absent(scope.pids()[0]), false);
        scope.release();
        assert.match(String(await completion), /worker_protocol_identity_mismatch/);
        assert.equal(absent(scope.pids()[0]), true);
    } finally {
        await scope.cleanup();
    }
});

test('sync startup failure leaves no delayed progress delivery', { skip: process.platform !== 'linux' }, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const scope = fixture({ manualProgress: true, failBinding: true });
    try {
        await assert.rejects(scope.start(), /binding rejected/);
        t.mock.timers.tick(100);
        assert.deepEqual(scope.updates, []);
        assert.equal(absent(scope.pids()[0]), true);
    } finally {
        await scope.cleanup();
    }
});
