import assert from 'node:assert/strict';
import test from 'node:test';
import type { RootMutationOperation } from '@satori-code/core/integration';
import { IndexMaintenanceCoordinator } from './index-maintenance-coordinator.js';

const options = {
    enabled: true,
    runtimeEpoch: 'fixture',
    getActiveMutation: () => undefined,
    getOperation: () => undefined,
    startReindex: async () => ({ accepted: false, operationId: '', completion: null }),
};

test('workspace auto-indexing coalesces roots and serializes completion across roots', async () => {
    const started: string[] = [];
    let release!: () => void;
    const firstCompletion = new Promise<void>((resolve) => { release = resolve; });
    const coordinator = new IndexMaintenanceCoordinator({
        ...options,
        startCreate: async (root) => {
            started.push(root);
            return { accepted: true, operationId: root, completion: root === '/a' ? firstCompletion : Promise.resolve() };
        },
    });
    const first = coordinator.requestWorkspaceIndexing('/a');
    assert.equal(coordinator.requestWorkspaceIndexing('/a'), first);
    const second = coordinator.requestWorkspaceIndexing('/b');
    await Promise.resolve();
    assert.deepEqual(started, ['/a']);
    release();
    await Promise.all([first, second]);
    assert.deepEqual(started, ['/a', '/b']);
    await coordinator.requestWorkspaceIndexing('/a');
    assert.deepEqual(started, ['/a', '/b']);
});

test('transient workspace failure retries only after bounded backoff and does not block another workspace', async () => {
    const started: string[] = [];
    let now = 0;
    const coordinator = new IndexMaintenanceCoordinator({
        ...options,
        now: () => now,
        retryBackoffMs: 100,
        maxRetryBackoffMs: 1000,
        startCreate: async (root) => {
            started.push(root);
            if (root === '/a') throw new Error('ECONNRESET fixture failure');
            return { accepted: true, operationId: root, completion: Promise.resolve() };
        },
    });

    await assert.rejects(coordinator.requestWorkspaceIndexing('/a'), /ECONNRESET/);
    await coordinator.requestWorkspaceIndexing('/b');
    await coordinator.requestWorkspaceIndexing('/a');
    assert.deepEqual(started, ['/a', '/b']);

    now = 100;
    await assert.rejects(coordinator.requestWorkspaceIndexing('/a'), /ECONNRESET/);
    assert.deepEqual(started, ['/a', '/b', '/a']);

    now = 200;
    await coordinator.requestWorkspaceIndexing('/a');
    assert.deepEqual(started, ['/a', '/b', '/a']);

    now = 300;
    await assert.rejects(coordinator.requestWorkspaceIndexing('/a'), /ECONNRESET/);
    assert.deepEqual(started, ['/a', '/b', '/a', '/a']);
});

test('a durable workspace failure retries only a transient cause after its backoff window', async () => {
    let now = 0;
    let latest: RootMutationOperation | undefined;
    const started: string[] = [];
    const operation = (
        id: string,
        phase: RootMutationOperation['phase'],
        error?: string,
    ): RootMutationOperation => ({
        id,
        action: 'create',
        canonicalRoot: '/a',
        generation: 1,
        acceptedAt: new Date(0).toISOString(),
        updatedAt: new Date(0).toISOString(),
        phase,
        ...(error ? { error } : {}),
        ...(phase === 'cancelled' ? { cancelReason: 'requested_by_manage_index' } : {}),
    });
    const coordinator = new IndexMaintenanceCoordinator({
        ...options,
        now: () => now,
        retryBackoffMs: 100,
        getOperation: () => latest,
        startCreate: async (root) => {
            started.push(root);
            const operationId = `auto-${started.length}`;
            latest = operation(operationId, 'completed');
            return { accepted: true, operationId, completion: Promise.resolve() };
        },
    });

    latest = operation('prior', 'failed', 'ECONNRESET from vector backend');
    assert.equal(coordinator.admitWorkspaceIndexing('/a'), null, 'retried inside the backoff window');
    now = 99;
    assert.equal(coordinator.admitWorkspaceIndexing('/a'), null, 'retried one tick early');
    now = 100;
    const completion = coordinator.admitWorkspaceIndexing('/a');
    assert.ok(completion, 'transient durable failure must be admitted after its backoff');
    await completion;
    assert.deepEqual(started, ['/a']);

    for (const [phase, error] of [
        ['failed', 'missing embedding configuration'],
        ['failed', 'replacement candidate reached an indexing resource limit'],
        ['cancelled', undefined],
    ] as const) {
        latest = operation('prior', phase, error);
        now = 1_000_000;
        assert.equal(
            coordinator.admitWorkspaceIndexing('/a'),
            null,
            `${phase} ${error ?? 'cancelled'} must not be retried automatically`,
        );
    }
    assert.deepEqual(started, ['/a']);
});

test('automatic workspace creates stop after the per-epoch attempt budget', async () => {
    let now = 0;
    let launches = 0;
    const coordinator = new IndexMaintenanceCoordinator({
        ...options,
        now: () => now,
        retryBackoffMs: 100,
        maxAutomaticAttempts: 3,
        startCreate: async () => {
            launches += 1;
            throw new Error('ECONNRESET from vector backend');
        },
    });

    for (const at of [0, 100, 300]) {
        now = at;
        await assert.rejects(coordinator.requestWorkspaceIndexing('/a'), /ECONNRESET/);
    }
    assert.equal(launches, 3);

    now = 1_000_000;
    assert.equal(coordinator.admitWorkspaceIndexing('/a'), null, 'exhausted retries must stay suppressed');
    await coordinator.requestWorkspaceIndexing('/a');
    assert.equal(launches, 3, 'suppressed requests must not spawn another create');
});

test('concurrent automatic create admissions share one spawn', async () => {
    let launches = 0;
    let release!: () => void;
    const completion = new Promise<void>((resolve) => { release = resolve; });
    const coordinator = new IndexMaintenanceCoordinator({
        ...options,
        startCreate: async (root) => {
            launches += 1;
            return { accepted: true, operationId: `${root}-${launches}`, completion };
        },
    });

    const first = coordinator.admitWorkspaceIndexing('/a');
    const second = coordinator.admitWorkspaceIndexing('/a');
    assert.ok(first && second);
    assert.equal(first, second, 'a second admission must reuse the in-flight create');
    await Promise.resolve();
    assert.equal(launches, 1);
    release();
    await first;
    assert.equal(launches, 1);
});

test('concurrent workspace retries after backoff share one spawn', async () => {
    let now = 0;
    let launches = 0;
    const coordinator = new IndexMaintenanceCoordinator({
        ...options,
        now: () => now,
        retryBackoffMs: 100,
        startCreate: async () => {
            launches += 1;
            throw new Error('ECONNRESET from vector backend');
        },
    });

    await assert.rejects(coordinator.requestWorkspaceIndexing('/a'), /ECONNRESET/);
    assert.equal(launches, 1);

    now = 100;
    const first = coordinator.admitWorkspaceIndexing('/a');
    const second = coordinator.admitWorkspaceIndexing('/a');
    assert.ok(first && second);
    assert.equal(first, second, 'concurrent retry admissions must coalesce onto the in-flight create');
    await assert.rejects(first, /ECONNRESET/);
    assert.equal(launches, 2, 'two concurrent retries must spawn exactly one new create');
});

test('a newer manual cancellation supersedes a cached transient workspace failure', async () => {
    let now = 0;
    let launches = 0;
    let latest: RootMutationOperation | undefined;
    const coordinator = new IndexMaintenanceCoordinator({
        ...options,
        now: () => now,
        retryBackoffMs: 100,
        getOperation: () => latest,
        startCreate: async (root) => {
            launches += 1;
            latest = {
                id: `auto-${launches}`,
                action: 'create',
                canonicalRoot: root,
                generation: launches,
                acceptedAt: new Date(now).toISOString(),
                updatedAt: new Date(now).toISOString(),
                phase: 'failed',
                error: 'ECONNRESET from vector backend',
            };
            return { accepted: true, operationId: latest.id, completion: Promise.reject(new Error('ECONNRESET from vector backend')) };
        },
    });

    await assert.rejects(coordinator.requestWorkspaceIndexing('/a'), /ECONNRESET/);
    assert.equal(launches, 1);

    latest = {
        id: 'manual-cancel',
        action: 'create',
        canonicalRoot: '/a',
        generation: 99,
        acceptedAt: new Date(now).toISOString(),
        updatedAt: new Date(now).toISOString(),
        phase: 'cancelled',
        cancelReason: 'requested_by_manage_index',
    };
    now = 100_000;
    assert.equal(coordinator.admitWorkspaceIndexing('/a'), null, 'a cancelled latest operation must suppress automatic retries');
    await coordinator.requestWorkspaceIndexing('/a');
    assert.equal(launches, 1, 'suppressed retries must not spawn another create');
});

test('a newer retryable durable failure still requires its own backoff window', async () => {
    let now = 0;
    let launches = 0;
    let latest: RootMutationOperation | undefined;
    const coordinator = new IndexMaintenanceCoordinator({
        ...options,
        now: () => now,
        retryBackoffMs: 100,
        getOperation: () => latest,
        startCreate: async () => {
            launches += 1;
            throw new Error('ECONNRESET from vector backend');
        },
    });

    await assert.rejects(coordinator.requestWorkspaceIndexing('/a'), /ECONNRESET/);
    assert.equal(launches, 1);

    latest = {
        id: 'manual-failure',
        action: 'create',
        canonicalRoot: '/a',
        generation: 99,
        acceptedAt: new Date(500).toISOString(),
        updatedAt: new Date(500).toISOString(),
        phase: 'failed',
        error: 'ECONNRESET from vector backend',
    };
    now = 550;
    assert.equal(coordinator.admitWorkspaceIndexing('/a'), null, 'the newer failure backoff window has not passed yet');
    now = 600;
    const retry = coordinator.admitWorkspaceIndexing('/a');
    assert.ok(retry, 'retry is admitted once both backoff windows pass');
    await assert.rejects(retry, /ECONNRESET/);
    assert.equal(launches, 2);
});

test('deterministic workspace failure stays suppressed for the runtime epoch', async () => {
    const started: string[] = [];
    let now = 0;
    const coordinator = new IndexMaintenanceCoordinator({
        ...options,
        now: () => now,
        retryBackoffMs: 10,
        startCreate: async (root) => {
            started.push(root);
            throw new Error('missing embedding configuration');
        },
    });

    await assert.rejects(coordinator.requestWorkspaceIndexing('/a'), /configuration/);
    now = 10_000;
    await coordinator.requestWorkspaceIndexing('/a');
    assert.deepEqual(started, ['/a']);
});

test('automatic reindex retries transient failures after exponential backoff', async () => {
    let now = 0;
    let launchCount = 0;
    let currentOperation: RootMutationOperation | undefined;
    let releaseCompletion: (() => void) | undefined;
    const coordinator = new IndexMaintenanceCoordinator({
        ...options,
        now: () => now,
        retryBackoffMs: 100,
        maxRetryBackoffMs: 1000,
        getOperation: () => currentOperation,
        startReindex: async () => {
            launchCount += 1;
            const operationId = `auto-${launchCount}`;
            currentOperation = {
                id: operationId,
                action: 'reindex',
                canonicalRoot: '/repo',
                generation: launchCount,
                acceptedAt: new Date(0).toISOString(),
                phase: 'failed',
                updatedAt: new Date(0).toISOString(),
                error: 'ECONNRESET from vector backend',
            };
            const completion = new Promise<void>((resolve) => {
                releaseCompletion = resolve;
            });
            return { accepted: true, operationId, completion };
        },
    });

    assert.deepEqual(
        await coordinator.requestAutomaticReindex('/repo', 'requires_reindex'),
        { outcome: 'started' },
    );
    releaseCompletion?.();
    await new Promise<void>((resolve) => setImmediate(resolve));

    assert.deepEqual(
        await coordinator.requestAutomaticReindex('/repo', 'requires_reindex'),
        { outcome: 'suppressed' },
    );

    now = 100;
    assert.deepEqual(
        await coordinator.requestAutomaticReindex('/repo', 'requires_reindex'),
        { outcome: 'started' },
    );
    releaseCompletion?.();
    await new Promise<void>((resolve) => setImmediate(resolve));

    now = 200;
    assert.deepEqual(
        await coordinator.requestAutomaticReindex('/repo', 'requires_reindex'),
        { outcome: 'suppressed' },
    );

    now = 300;
    assert.deepEqual(
        await coordinator.requestAutomaticReindex('/repo', 'requires_reindex'),
        { outcome: 'started' },
    );
    assert.equal(launchCount, 3);
    releaseCompletion?.();
});

test('resource-blocked automatic reindex stays suppressed until a later manual success', async () => {
    let now = 0;
    let launchCount = 0;
    let currentOperation: RootMutationOperation | undefined;
    let releaseCompletion: (() => void) | undefined;
    const coordinator = new IndexMaintenanceCoordinator({
        ...options,
        now: () => now,
        retryBackoffMs: 10,
        getOperation: () => currentOperation,
        startReindex: async () => {
            launchCount += 1;
            const operationId = `resource-${launchCount}`;
            currentOperation = {
                id: operationId,
                action: 'reindex',
                canonicalRoot: '/repo',
                generation: launchCount,
                acceptedAt: new Date(0).toISOString(),
                phase: 'failed',
                updatedAt: new Date(0).toISOString(),
                error: 'replacement candidate reached an indexing resource limit',
            };
            const completion = new Promise<void>((resolve) => {
                releaseCompletion = resolve;
            });
            return { accepted: true, operationId, completion };
        },
    });

    assert.equal(
        (await coordinator.requestAutomaticReindex('/repo', 'requires_reindex')).outcome,
        'started',
    );
    releaseCompletion?.();
    await new Promise<void>((resolve) => setImmediate(resolve));

    now = 100_000;
    assert.equal(
        (await coordinator.requestAutomaticReindex('/repo', 'requires_reindex')).outcome,
        'suppressed',
    );
    assert.equal(launchCount, 1);

    currentOperation = {
        id: 'manual-success',
        action: 'reindex',
        canonicalRoot: '/repo',
        generation: 99,
        acceptedAt: new Date(0).toISOString(),
        phase: 'completed',
        updatedAt: new Date(0).toISOString(),
    };
    assert.equal(
        (await coordinator.requestAutomaticReindex('/repo', 'requires_reindex')).outcome,
        'started',
    );
    assert.equal(launchCount, 2);
    releaseCompletion?.();
});

test('a worker abort is resource-blocked and does not trigger another automatic reindex', async () => {
    let now = 0;
    let launchCount = 0;
    let currentOperation: RootMutationOperation | undefined;
    const coordinator = new IndexMaintenanceCoordinator({
        ...options,
        now: () => now,
        retryBackoffMs: 10,
        getOperation: () => currentOperation,
        startReindex: async () => {
            launchCount += 1;
            const operationId = `abort-${launchCount}`;
            currentOperation = {
                id: operationId,
                action: 'reindex',
                canonicalRoot: '/repo',
                generation: launchCount,
                acceptedAt: new Date(0).toISOString(),
                phase: 'failed',
                updatedAt: new Date(0).toISOString(),
                error: 'Mutation worker exited without a terminal operation message (signal SIGABRT).',
            };
            return { accepted: true, operationId, completion: Promise.resolve() };
        },
    });

    assert.equal((await coordinator.requestAutomaticReindex('/repo', 'requires_reindex')).outcome, 'started');
    await new Promise<void>((resolve) => setImmediate(resolve));
    now = 100_000;
    assert.equal((await coordinator.requestAutomaticReindex('/repo', 'requires_reindex')).outcome, 'suppressed');
    assert.equal(launchCount, 1);
});

test('cancelled automatic reindex never retries automatically', async () => {
    let now = 0;
    let launchCount = 0;
    let currentOperation: RootMutationOperation | undefined;
    let releaseCompletion: (() => void) | undefined;
    const coordinator = new IndexMaintenanceCoordinator({
        ...options,
        now: () => now,
        retryBackoffMs: 10,
        getOperation: () => currentOperation,
        startReindex: async () => {
            launchCount += 1;
            const operationId = `cancelled-${launchCount}`;
            currentOperation = {
                id: operationId,
                action: 'reindex',
                canonicalRoot: '/repo',
                generation: launchCount,
                acceptedAt: new Date(0).toISOString(),
                phase: 'cancelled',
                updatedAt: new Date(0).toISOString(),
                cancelReason: 'requested_by_manage_index',
            };
            const completion = new Promise<void>((resolve) => {
                releaseCompletion = resolve;
            });
            return { accepted: true, operationId, completion };
        },
    });

    assert.equal(
        (await coordinator.requestAutomaticReindex('/repo', 'requires_reindex')).outcome,
        'started',
    );
    releaseCompletion?.();
    await new Promise<void>((resolve) => setImmediate(resolve));

    now = 100_000;
    assert.equal(
        (await coordinator.requestAutomaticReindex('/repo', 'requires_reindex')).outcome,
        'suppressed',
    );
    assert.equal(launchCount, 1);
});

test('disabled automatic maintenance never creates a workspace index', async () => {
    const coordinator = new IndexMaintenanceCoordinator({
        ...options, enabled: false,
        startCreate: async () => { throw new Error('must not create'); },
    });
    await coordinator.requestWorkspaceIndexing('/a');
});

test('a successful automatic reindex that does not converge is not repeated', async () => {
    let launchCount = 0;
    let currentOperation: RootMutationOperation | undefined;
    const completed = (id: string): RootMutationOperation => ({
        id,
        action: 'reindex',
        canonicalRoot: '/repo',
        generation: launchCount,
        acceptedAt: new Date(0).toISOString(),
        phase: 'completed',
        updatedAt: new Date(0).toISOString(),
    });
    const coordinator = new IndexMaintenanceCoordinator({
        ...options,
        getOperation: () => currentOperation,
        startReindex: async () => {
            launchCount += 1;
            const operationId = `auto-${launchCount}`;
            currentOperation = completed(operationId);
            return { accepted: true, operationId, completion: Promise.resolve() };
        },
    });

    assert.equal((await coordinator.requestAutomaticReindex('/repo', 'requires_reindex')).outcome, 'started');
    await new Promise<void>((resolve) => setImmediate(resolve));
    // Nothing ran since the rebuild, yet the root still requires one: rebuilding again cannot help.
    assert.equal((await coordinator.requestAutomaticReindex('/repo', 'requires_reindex')).outcome, 'suppressed');
    assert.equal(launchCount, 1);

    // Policy inputs can change without any mutation operation, so that reason is never treated as non-convergence.
    for (const expectedLaunches of [2, 3]) {
        assert.equal((await coordinator.requestAutomaticReindex('/repo', 'runtime_policy_incompatible')).outcome, 'started');
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(launchCount, expectedLaunches);
    }

    currentOperation = completed('manual-success');
    assert.equal((await coordinator.requestAutomaticReindex('/repo', 'requires_reindex')).outcome, 'started');
    assert.equal(launchCount, 4);
});
