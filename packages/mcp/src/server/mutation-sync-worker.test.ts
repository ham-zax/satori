import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { spawnSupervisedMutationWorker } from './mutation-worker-supervisor.js';
import { startSupervisedSyncWorker } from './supervised-sync-worker.js';
import { createSessionWorkspacePolicy } from '../core/session-workspace-policy.js';
import type { RootMutationExecution, RootMutationRuntime } from '@satori-code/core/integration';

test('standby defers provider bootstrap and navigation preload until start', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-sync-bootstrap-'));
    const wrapper = path.join(root, 'worker.cjs');
    const calls = path.join(root, 'calls');
    const providerPath = fileURLToPath(new URL('./provider-runtime.ts', import.meta.url));
    const workerPath = fileURLToPath(new URL('./mutation-sync-worker.ts', import.meta.url));
    fs.writeFileSync(wrapper, `
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');
(async () => {
    const { ProviderRuntime } = await import(pathToFileURL(${JSON.stringify(providerPath)}).href);
    ProviderRuntime.prototype.requireSyncContext = async function () {
        fs.appendFileSync(${JSON.stringify(calls)}, this.readFileMaxLines + '\\n');
        return { context: { prewarmSyncNavigationState: async () => {
            throw new Error('standby must not prewarm navigation state');
        } } };
    };
    ProviderRuntime.prototype.shutdown = async function () {};
    await import(pathToFileURL(${JSON.stringify(workerPath)}).href);
})().catch(error => { console.error(error); process.exit(1); });
`);
    const worker = spawnSupervisedMutationWorker({
        operationId: 'bootstrap-regression', workerPath: wrapper,
        workerArgs: [JSON.stringify({ path: root })],
        env: { HOME: root, SATORI_STATE_ROOT: path.join(root, 'state'), READ_FILE_MAX_LINES: '100',
            EMBEDDING_PROVIDER: 'Potion', VECTOR_STORE_PROVIDER: 'Native' },
    });
    try {
        await worker.ready;
        await new Promise((resolve) => setTimeout(resolve, 150));
        assert.equal(fs.existsSync(calls), false, 'idle standby must not bootstrap ProviderRuntime before start');
        worker.start();
        // The fixture has no mutation lease; the real worker exits after bootstrapping its provider.
        await worker.completion.catch(() => undefined);
        assert.deepEqual(fs.readFileSync(calls, 'utf8').trim().split('\n'), ['100']);
    } finally {
        worker.requestCancellation('test cleanup');
        await worker.completion.catch(() => undefined);
        fs.rmSync(root, { recursive: true, force: true });
    }
});

for (const fail of [false, true]) {
    test(`sync worker reports its terminal result only after snapshot teardown (failure=${fail})`, async t => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-sync-teardown-'));
        t.after(() => fs.rmSync(root, { recursive: true, force: true }));
        const wrapper = path.join(root, 'worker.cjs');
        const calls = path.join(root, 'calls');
        const providerPath = fileURLToPath(new URL('./provider-runtime.ts', import.meta.url));
        const workerPath = fileURLToPath(new URL('./mutation-sync-worker.ts', import.meta.url));
        fs.writeFileSync(wrapper, `
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');
const { Context } = require('node:module').createRequire(${JSON.stringify(providerPath)})('@satori-code/core');
const record = event => fs.appendFileSync(${JSON.stringify(calls)}, event + '\\n');
const send = process.send.bind(process);
process.send = (message, ...args) => {
    if (['mutation_worker_completed', 'mutation_worker_failed'].includes(message.type)) record(message.type);
    return send(message, ...args);
};
(async () => {
    const { ProviderRuntime } = await import(pathToFileURL(${JSON.stringify(providerPath)}).href);
    ProviderRuntime.prototype.requireSyncContext = async function () {
        this.mutationRuntime.runBoundExecutor = async (root, kind, id, run) => run();
        const context = Object.assign(Object.create(Context.prototype), {
            getVectorStore: () => ({}),
            indexGenerationWorkflow: {
                async drainPendingDeltaSnapshots() {
                    await new Promise(resolve => setImmediate(resolve));
                    record('drained');
                    if (${fail}) throw new Error('strict snapshot failure');
                },
            },
        });
        const syncManager = { ensureFreshness: async () => ({ mode: 'read_only' }), stopAndDrainLifecycle: async () => {} };
        this.activeContexts.push({ context, syncManager });
        return { context, syncManager };
    };
    await import(pathToFileURL(${JSON.stringify(workerPath)}).href);
})().catch(error => { console.error(error); process.exit(1); });
`);
        const worker = spawnSupervisedMutationWorker({
            operationId: 'snapshot-teardown', workerPath: wrapper,
            workerArgs: [JSON.stringify({ path: root })],
            env: { HOME: root, SATORI_STATE_ROOT: path.join(root, 'state'),
                EMBEDDING_PROVIDER: 'Potion', VECTOR_STORE_PROVIDER: 'Native' },
        });
        try {
            await worker.ready;
            worker.start();
            if (fail) await assert.rejects(worker.completion, /strict snapshot failure/);
            else await worker.completion;
            assert.deepEqual(fs.readFileSync(calls, 'utf8').trim().split('\n'), [
                'drained', fail ? 'mutation_worker_failed' : 'mutation_worker_completed',
            ]);
        } finally {
            worker.requestCancellation('test cleanup');
            await worker.completion.catch(() => undefined);
        }
    });
}

test('sync worker enforces the forwarded SessionWorkspacePolicy for sibling root authorization', async (t) => {
    const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'satori-sync-policy-')));
    t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
    const allowedRoot = path.join(temp, 'allowed-wt');
    const allowedSibling = path.join(temp, 'allowed-main');
    const deniedSibling = path.join(temp, 'denied-other');
    for (const dir of [allowedRoot, allowedSibling, deniedSibling]) fs.mkdirSync(dir, { recursive: true });

    const policy = createSessionWorkspacePolicy({
        roots: [allowedRoot, allowedSibling],
        homeDirectory: path.join(temp, 'home'),
        stateRoot: path.join(temp, 'state'),
    });

    const wrapper = path.join(temp, 'worker.cjs');
    const observedPath = path.join(temp, 'observed.json');
    const providerPath = fileURLToPath(new URL('./provider-runtime.ts', import.meta.url));
    const workerPath = fileURLToPath(new URL('./mutation-sync-worker.ts', import.meta.url));
    fs.writeFileSync(wrapper, `
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');
(async () => {
    const { ProviderRuntime } = await import(pathToFileURL(${JSON.stringify(providerPath)}).href);
    ProviderRuntime.prototype.requireSyncContext = async function () {
        const check = this.canReadSiblingRoot;
        fs.writeFileSync(${JSON.stringify(observedPath)}, JSON.stringify({
            hasAuthorizer: typeof check === 'function',
            allowedSibling: typeof check === 'function' ? check(${JSON.stringify(allowedSibling)}) : null,
            deniedSibling: typeof check === 'function' ? check(${JSON.stringify(deniedSibling)}) : null,
        }));
        return { context: {}, syncManager: { ensureFreshness: async () => ({ mode: 'read_only' }) } };
    };
    ProviderRuntime.prototype.shutdown = async function () {};
    await import(pathToFileURL(${JSON.stringify(workerPath)}).href);
})().catch(error => { console.error(error); process.exit(1); });
`);

    const runCase = async (withPolicy: boolean) => {
        fs.rmSync(observedPath, { force: true });
        const controller = new AbortController();
        const execution = {
            id: `policy-test-${withPolicy ? 'with' : 'without'}`,
            signal: controller.signal,
            heartbeat: () => {},
            update: () => {},
            bindExecutor: () => ({ operationId: 'policy-test' }),
        } as unknown as RootMutationExecution;
        const mutationRuntime = {
            getCurrentOperation: () => ({ id: execution.id, phase: 'scanning' }),
            requestCancellation: () => false,
        } as unknown as RootMutationRuntime;
        const started = await startSupervisedSyncWorker({
            codebasePath: allowedRoot,
            execution,
            mutationRuntime,
            ...(withPolicy ? { workspacePolicy: policy } : {}),
            workerPath: wrapper,
        });
        await started.completion.catch(() => undefined);
        return JSON.parse(fs.readFileSync(observedPath, 'utf8'));
    };

    const withPolicyResult = await runCase(true);
    assert.deepEqual(withPolicyResult, {
        hasAuthorizer: true,
        allowedSibling: true,
        deniedSibling: false,
    });

    const withoutPolicyResult = await runCase(false);
    assert.deepEqual(withoutPolicyResult, {
        hasAuthorizer: false,
        allowedSibling: null,
        deniedSibling: null,
    });
});
