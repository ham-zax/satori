import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type { PublicationRef } from '@satori-code/core';
import {
    TrackedRootReadiness,
    type TrackedRootReadinessHost,
} from './tracked-root-readiness.js';

function publication(root: string): PublicationRef {
    return {
        id: 'publication-1',
        publication: {
            version: 2,
            packageOwnership: false,
            id: 'publication-1',
            canonicalRoot: root,
            createdAt: '2026-09-22T00:00:00.000Z',
            status: 'complete',
            policy: {
                profile: 'default',
                customExtensions: [],
                customIgnorePatterns: [],
                fileBasedIgnorePatterns: [],
                supportedExtensions: ['.ts'],
                effectiveIgnorePatterns: [],
                policyHash: 'policy',
                controlSignature: 'control',
            },
            format: {
                indexFormatVersion: 'hybrid_v3',
                embeddingIdentity: 'fixture',
                relationshipVersion: 'relationship_v3',
            },
            vector: {
                collectionName: 'collection-1',
                indexedFiles: 1,
                totalChunks: 1,
            },
            navigation: { relativeRoot: 'navigation' },
        },
    };
}

test('parallel cold readiness checks share one root evaluation flight', async () => {
    const root = '/repo';
    let completionProofCalls = 0;
    let collectionProbeCalls = 0;
    let releaseProof!: () => void;
    const proofBlocked = new Promise<void>((resolve) => {
        releaseProof = resolve;
    });

    const host = {
        isPathWithinCodebase: (targetPath: string, rootPath: string) => targetPath === rootPath,
        listTrackedRoots: () => [{
            path: root,
            info: { status: 'indexed' as const },
        }],
        validateCompletionProof: async () => {
            completionProofCalls += 1;
            await proofBlocked;
            return {
                outcome: 'valid' as const,
                publication: publication(root),
                navigationStatus: 'valid' as const,
            };
        },
        probeLocalSearchCollectionState: async () => {
            collectionProbeCalls += 1;
            return { state: 'ready' as const, collectionName: 'collection-1' };
        },
    } as unknown as TrackedRootReadinessHost;

    const readiness = new TrackedRootReadiness(host);
    const reads = Array.from({ length: 5 }, () => (
        readiness.prepareTrackedRootForRead(root, 'semantic')
    ));

    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(completionProofCalls, 1);

    releaseProof();
    const results = await Promise.all(reads);
    assert.equal(results.every((result) => result.state === 'ready'), true);
    assert.equal(completionProofCalls, 1);
    assert.equal(collectionProbeCalls, 1);

    const next = await readiness.prepareTrackedRootForRead(root, 'semantic');
    assert.equal(next.state, 'ready');
    assert.equal(completionProofCalls, 2);
    assert.equal(collectionProbeCalls, 2);
});

test('a failed create with no tracked root reads as index_failed, not not_indexed', async () => {
    const failedOperation = { error: 'boom', progress: 12.5, updatedAt: '2026-09-30T00:00:00.000Z' };
    const host = (failed: typeof failedOperation | undefined) => ({
        isPathWithinCodebase: () => false,
        listTrackedRoots: () => [],
        getFailedIndexOperation: () => failed,
    }) as unknown as TrackedRootReadinessHost;

    const failed = await new TrackedRootReadiness(host(failedOperation)).prepareTrackedRootForRead('/repo', 'semantic');
    assert.equal(failed.state, 'index_failed');
    assert.equal(failed.state === 'index_failed' && failed.info.errorMessage, 'boom');
    assert.equal(failed.state === 'index_failed' && failed.info.lastAttemptedPercentage, 12.5);

    const never = await new TrackedRootReadiness(host(undefined)).prepareTrackedRootForRead('/repo', 'semantic');
    assert.equal(never.state, 'not_indexed');
});

test('a retryable failed create is retried at the same root and reads as indexing', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-readiness-retry-'));
    fs.mkdirSync(path.join(root, '.git'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const targets: string[] = [];
    const host = {
        isPathWithinCodebase: () => false,
        listTrackedRoots: () => [],
        getFailedIndexOperation: () => ({
            error: 'ECONNRESET from vector backend',
            progress: 40,
            updatedAt: '2026-09-30T00:00:00.000Z',
        }),
        getIndexingOperation: () => ({ action: 'create' as const, phase: 'scanning' as const, generation: 3 }),
        requestAutomaticCreate: (target: string) => {
            targets.push(target);
            return true;
        },
    } as unknown as TrackedRootReadinessHost;

    const result = await new TrackedRootReadiness(host).prepareTrackedRootForRead(root, 'semantic');
    assert.equal(result.state, 'indexing');
    if (result.state === 'indexing') {
        assert.equal(result.codebasePath, root);
        assert.equal(result.searchableGenerationAvailable, false);
        assert.deepEqual(result.operation, { action: 'create', phase: 'scanning', generation: 3 });
    }
    assert.deepEqual(targets, [root]);
});

test('a retryable failed create stays index_failed when admission is suppressed', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-readiness-backoff-'));
    fs.mkdirSync(path.join(root, '.git'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    let creates = 0;
    const host = {
        isPathWithinCodebase: () => false,
        listTrackedRoots: () => [],
        getFailedIndexOperation: () => ({ error: 'ECONNRESET from vector backend', updatedAt: '2026-09-30T00:00:00.000Z' }),
        requestAutomaticCreate: () => {
            creates += 1;
            return false;
        },
    } as unknown as TrackedRootReadinessHost;

    const result = await new TrackedRootReadiness(host).prepareTrackedRootForRead(root, 'semantic');
    assert.equal(result.state, 'index_failed');
    assert.equal(result.state === 'index_failed' && result.info.errorMessage, 'ECONNRESET from vector backend');
    assert.equal(creates, 1, 'readiness must ask the coordinator whether a retry is admitted');
});

test('resource, deterministic, and cancelled failures stay index_failed without an automatic create', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-readiness-terminal-'));
    fs.mkdirSync(path.join(root, '.git'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    let creates = 0;
    for (const error of [
        'replacement candidate reached an indexing resource limit',
        'missing embedding configuration',
        'Indexing was cancelled.',
    ]) {
        const host = {
            isPathWithinCodebase: () => false,
            listTrackedRoots: () => [],
            getFailedIndexOperation: () => ({ error, updatedAt: '2026-09-30T00:00:00.000Z' }),
            requestAutomaticCreate: () => {
                creates += 1;
                return true;
            },
        } as unknown as TrackedRootReadinessHost;
        const result = await new TrackedRootReadiness(host).prepareTrackedRootForRead(root, 'semantic');
        assert.equal(result.state, 'index_failed', error);
        assert.equal(result.state === 'index_failed' && result.info.errorMessage, error);
    }
    assert.equal(creates, 0);
});

test('a failed read that disallows automatic creation never schedules a retry', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-readiness-no-create-'));
    fs.mkdirSync(path.join(root, '.git'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    let creates = 0;
    const host = {
        isPathWithinCodebase: () => false,
        listTrackedRoots: () => [],
        getFailedIndexOperation: () => ({ error: 'ECONNRESET from vector backend', updatedAt: '2026-09-30T00:00:00.000Z' }),
        requestAutomaticCreate: () => {
            creates += 1;
            return true;
        },
    } as unknown as TrackedRootReadinessHost;

    const result = await new TrackedRootReadiness(host).prepareTrackedRootForRead(
        root,
        'semantic',
        undefined,
        { allowAutomaticCreate: false },
    );
    assert.equal(result.state, 'index_failed');
    assert.equal(creates, 0);
});

test('a failed subpath read does not create an ancestor root', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-readiness-subpath-'));
    fs.mkdirSync(path.join(root, '.git'));
    const subdir = path.join(root, 'src');
    fs.mkdirSync(subdir);
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    let creates = 0;
    const host = {
        isPathWithinCodebase: () => false,
        listTrackedRoots: () => [],
        getFailedIndexOperation: () => ({ error: 'ECONNRESET from vector backend', updatedAt: '2026-09-30T00:00:00.000Z' }),
        requestAutomaticCreate: () => {
            creates += 1;
            return true;
        },
    } as unknown as TrackedRootReadinessHost;

    const result = await new TrackedRootReadiness(host).prepareTrackedRootForRead(subdir, 'semantic');
    assert.equal(result.state, 'index_failed');
    assert.equal(creates, 0);
});

test('prepareTrackedRootForRead attaches searchableRead during reindex only when previous publication is compatible and collection is ready', async () => {
    const root = '/repo';
    const buildHost = (
        action: 'create' | 'sync' | 'reindex',
        proofOutcome: 'valid' | 'policy_incompatible',
        collectionState: 'ready' | 'missing' | 'unknown',
        observedCollection = 'collection-1',
    ): TrackedRootReadinessHost => ({
        isPathWithinCodebase: (targetPath: string, rootPath: string) => targetPath === rootPath,
        listTrackedRoots: () => [{
            path: root,
            info: { status: 'indexing' as const },
        }],
        getIndexingOperation: () => ({ action, phase: 'vector', generation: 4 }),
        hasSearchableGeneration: () => action !== 'create',
        validateCompletionProof: async () => (
            proofOutcome === 'valid'
                ? {
                    outcome: 'valid' as const,
                    publication: publication(root),
                    navigationStatus: 'valid' as const,
                }
                : {
                    outcome: 'policy_incompatible' as const,
                    reason: 'runtime_policy_incompatible' as const,
                }
        ),
        probeLocalSearchCollectionState: async (_root: string, selectedCollection?: string) => ({
            state: collectionState,
            collectionName: (assert.equal(selectedCollection, 'collection-1'), observedCollection),
        }),
    } as unknown as TrackedRootReadinessHost);

    const compatibleReindex = await new TrackedRootReadiness(
        buildHost('reindex', 'valid', 'ready'),
    ).prepareTrackedRootForRead(root, 'semantic');
    assert.equal(compatibleReindex.state, 'indexing');
    if (compatibleReindex.state === 'indexing') {
        assert.equal(compatibleReindex.searchableGenerationAvailable, true);
        assert.equal(compatibleReindex.operation?.action, 'reindex');
        assert.equal(compatibleReindex.searchableRead?.publication.id, 'publication-1');
    }

    const incompatibleReindex = await new TrackedRootReadiness(
        buildHost('reindex', 'policy_incompatible', 'ready'),
    ).prepareTrackedRootForRead(root, 'semantic');
    assert.equal(incompatibleReindex.state, 'indexing');
    if (incompatibleReindex.state === 'indexing') {
        assert.equal(incompatibleReindex.searchableGenerationAvailable, true);
        assert.equal(incompatibleReindex.searchableRead, undefined);
    }

    const missingCollectionReindex = await new TrackedRootReadiness(
        buildHost('reindex', 'valid', 'missing'),
    ).prepareTrackedRootForRead(root, 'semantic');
    assert.equal(missingCollectionReindex.state, 'indexing');
    if (missingCollectionReindex.state === 'indexing') {
        assert.equal(missingCollectionReindex.searchableGenerationAvailable, true);
        assert.equal(missingCollectionReindex.searchableRead, undefined);
    }

    for (const [collectionState, collectionName] of [['unknown', 'collection-1'], ['ready', 'another-collection']] as const) {
        const unproven = await new TrackedRootReadiness(
            buildHost('reindex', 'valid', collectionState, collectionName),
        ).prepareTrackedRootForRead(root, 'semantic');
        assert.equal(unproven.state, 'indexing');
        assert.equal(unproven.searchableRead, undefined);
    }

    const nested = await new TrackedRootReadiness({
        ...buildHost('reindex', 'valid', 'ready'),
        isPathWithinCodebase: (target, parent) => target === parent || target.startsWith(`${parent}/`),
        listTrackedRoots: () => [
            { path: '/repo', info: { status: 'indexed' } },
            { path: '/repo/nested', info: { status: 'indexing' } },
        ],
        validateCompletionProof: async (selectedRoot) => ({
            outcome: 'valid', publication: publication(selectedRoot), navigationStatus: 'valid',
        }),
    }).prepareTrackedRootForRead('/repo/nested/src');
    assert.equal(nested.state, 'indexing');
    assert.equal(nested.searchableRead?.root.path, '/repo/nested');

    const initialCreate = await new TrackedRootReadiness(
        buildHost('create', 'valid', 'ready'),
    ).prepareTrackedRootForRead(root, 'semantic');
    assert.equal(initialCreate.state, 'indexing');
    if (initialCreate.state === 'indexing') {
        assert.equal(initialCreate.searchableGenerationAvailable, false);
        assert.equal(initialCreate.searchableRead, undefined);
    }
});
const flushTurns = async (turns = 2): Promise<void> => {
    for (let turn = 0; turn < turns; turn += 1) {
        await new Promise<void>((resolve) => { setImmediate(resolve); });
    }
};

// 'pending' unless the promise settles within a couple of event-loop turns:
// lets a broken (signal-dropping) implementation fail fast instead of hanging.
const settledWithinTurns = async (promise: Promise<unknown>): Promise<string> => Promise.race([
    promise.then(
        () => 'settled',
        (error: unknown) => `rejected:${error instanceof Error ? error.name : String(error)}`,
    ),
    (async () => {
        await flushTurns();
        return 'pending';
    })(),
]);

test('a pre-aborted readiness signal rejects before any host evaluation starts', async () => {
    let proofCalls = 0;
    const host = {
        isPathWithinCodebase: () => true,
        listTrackedRoots: () => [{ path: '/repo', info: { status: 'indexed' as const } }],
        validateCompletionProof: async () => {
            proofCalls += 1;
            return { outcome: 'valid' as const, publication: publication('/repo'), navigationStatus: 'valid' as const };
        },
        probeLocalSearchCollectionState: async () => ({ state: 'ready' as const, collectionName: 'collection-1' }),
    } as unknown as TrackedRootReadinessHost;
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
        new TrackedRootReadiness(host).prepareTrackedRootForRead('/repo', 'semantic', undefined, {
            signal: controller.signal,
        }),
        (error: unknown) => error instanceof Error && error.name === 'AbortError',
    );
    assert.equal(proofCalls, 0);
});

test('aborting one readiness waiter abandons only that wait; the shared flight still serves other waiters', async () => {
    let proofCalls = 0;
    let releaseProof!: () => void;
    const proofBlocked = new Promise<void>((resolve) => { releaseProof = resolve; });
    const host = {
        isPathWithinCodebase: () => true,
        listTrackedRoots: () => [{ path: '/repo', info: { status: 'indexed' as const } }],
        validateCompletionProof: async () => {
            proofCalls += 1;
            await proofBlocked;
            return { outcome: 'valid' as const, publication: publication('/repo'), navigationStatus: 'valid' as const };
        },
        probeLocalSearchCollectionState: async () => ({ state: 'ready' as const, collectionName: 'collection-1' }),
    } as unknown as TrackedRootReadinessHost;
    const readiness = new TrackedRootReadiness(host);
    const controller = new AbortController();
    const abortedWaiter = readiness.prepareTrackedRootForRead('/repo', 'navigation', undefined, {
        signal: controller.signal,
    });
    const survivingWaiter = readiness.prepareTrackedRootForRead('/repo', 'navigation');
    await flushTurns();
    assert.equal(proofCalls, 1);

    controller.abort();
    const abortedOutcome = await settledWithinTurns(abortedWaiter);
    const survivingOutcome = await settledWithinTurns(survivingWaiter);
    releaseProof();
    const surviving = await survivingWaiter;

    assert.equal(abortedOutcome, 'rejected:AbortError');
    assert.equal(survivingOutcome, 'pending');
    assert.equal(surviving.state, 'ready');
    assert.equal(proofCalls, 1);
});

test('an aborted sole readiness waiter leaves no unhandled rejection when the shared flight later fails', async () => {
    let proofCalls = 0;
    let releaseProof!: () => void;
    const proofBlocked = new Promise<void>((resolve) => { releaseProof = resolve; });
    const host = {
        isPathWithinCodebase: () => true,
        listTrackedRoots: () => [{ path: '/repo', info: { status: 'indexed' as const } }],
        validateCompletionProof: async () => {
            proofCalls += 1;
            await proofBlocked;
            throw new Error('proof boom');
        },
        probeLocalSearchCollectionState: async () => ({ state: 'ready' as const, collectionName: 'collection-1' }),
    } as unknown as TrackedRootReadinessHost;
    const readiness = new TrackedRootReadiness(host);
    const controller = new AbortController();
    const unhandled: unknown[] = [];
    const onUnhandled = (error: unknown): void => { unhandled.push(error); };
    process.on('unhandledRejection', onUnhandled);
    try {
        const waiter = readiness.prepareTrackedRootForRead('/repo', 'semantic', undefined, {
            signal: controller.signal,
        });
        await flushTurns();
        assert.equal(proofCalls, 1);
        controller.abort();
        const outcome = await settledWithinTurns(waiter);
        releaseProof();
        await flushTurns(3);
        assert.equal(outcome, 'rejected:AbortError');
        assert.deepEqual(unhandled, []);
        // The abandoned flight still cleans itself up: the next read re-evaluates.
        await assert.rejects(readiness.prepareTrackedRootForRead('/repo', 'semantic'), /proof boom/);
        assert.equal(proofCalls, 2);
    } finally {
        process.off('unhandledRejection', onUnhandled);
    }
});

test('settled and aborted readiness waits leave no abort listeners on the caller signal', async () => {
    const settleHost = {
        isPathWithinCodebase: () => true,
        listTrackedRoots: () => [{ path: '/repo', info: { status: 'indexed' as const } }],
        validateCompletionProof: async () => ({
            outcome: 'valid' as const,
            publication: publication('/repo'),
            navigationStatus: 'valid' as const,
        }),
        probeLocalSearchCollectionState: async () => ({ state: 'ready' as const, collectionName: 'collection-1' }),
    } as unknown as TrackedRootReadinessHost;
    const settleController = new AbortController();
    const settled = await new TrackedRootReadiness(settleHost).prepareTrackedRootForRead('/repo', 'semantic', undefined, {
        signal: settleController.signal,
    });
    assert.equal(settled.state, 'ready');
    assert.equal(getEventListeners(settleController.signal, 'abort').length, 0);

    let proofCalls = 0;
    let releaseProof!: () => void;
    const proofBlocked = new Promise<void>((resolve) => { releaseProof = resolve; });
    const abortHost = {
        isPathWithinCodebase: () => true,
        listTrackedRoots: () => [{ path: '/repo', info: { status: 'indexed' as const } }],
        validateCompletionProof: async () => {
            proofCalls += 1;
            await proofBlocked;
            return {
                outcome: 'valid' as const,
                publication: publication('/repo'),
                navigationStatus: 'valid' as const,
            };
        },
        probeLocalSearchCollectionState: async () => ({ state: 'ready' as const, collectionName: 'collection-1' }),
    } as unknown as TrackedRootReadinessHost;
    const controller = new AbortController();
    const waiter = new TrackedRootReadiness(abortHost).prepareTrackedRootForRead('/repo', 'semantic', undefined, {
        signal: controller.signal,
    });
    await flushTurns();
    assert.equal(proofCalls, 1);
    assert.equal(getEventListeners(controller.signal, 'abort').length, 1);
    controller.abort();
    assert.equal(await settledWithinTurns(waiter), 'rejected:AbortError');
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
    releaseProof();
    await flushTurns(3);
});

test('aborting the indexing-branch searchableRead wait rejects promptly and leaves the shared flight usable', async () => {
    const root = '/repo';
    let proofCalls = 0;
    let releaseProof!: () => void;
    const proofBlocked = new Promise<void>((resolve) => { releaseProof = resolve; });
    const host = {
        isPathWithinCodebase: (targetPath: string, rootPath: string) => targetPath === rootPath,
        listTrackedRoots: () => [{ path: root, info: { status: 'indexing' as const } }],
        getIndexingOperation: () => ({ action: 'reindex' as const, phase: 'vector', generation: 4 }),
        hasSearchableGeneration: () => true,
        validateCompletionProof: async () => {
            proofCalls += 1;
            await proofBlocked;
            return {
                outcome: 'valid' as const,
                publication: publication(root),
                navigationStatus: 'valid' as const,
            };
        },
        probeLocalSearchCollectionState: async () => ({ state: 'ready' as const, collectionName: 'collection-1' }),
    } as unknown as TrackedRootReadinessHost;
    const readiness = new TrackedRootReadiness(host);
    const controller = new AbortController();
    const waiter = readiness.prepareTrackedRootForRead(root, 'semantic', undefined, {
        signal: controller.signal,
    });
    await flushTurns();
    assert.equal(proofCalls, 1);
    controller.abort();
    assert.equal(await settledWithinTurns(waiter), 'rejected:AbortError');
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
    releaseProof();
    await flushTurns(3);
    const after = await readiness.prepareTrackedRootForRead(root, 'semantic');
    assert.equal(after.state, 'indexing');
    if (after.state === 'indexing') {
        assert.equal(after.searchableGenerationAvailable, true);
        assert.equal(after.searchableRead?.publication.id, 'publication-1');
    }
    assert.equal(proofCalls, 2);
});

test('read-only and automatic-reindex readiness flights keep distinct mutation authority', async () => {
    let reindexes = 0;
    const host = {
        isPathWithinCodebase: () => true,
        listTrackedRoots: () => [{ path: '/repo', info: { status: 'indexed' } }],
        validateCompletionProof: async () => ({ outcome: 'policy_incompatible', reason: 'runtime_policy_incompatible' }),
        requestAutomaticReindex: async () => { reindexes += 1; return { outcome: 'started' }; },
        getIndexingOperation: () => ({ action: 'reindex', phase: 'vector', generation: 1 }),
        hasSearchableGeneration: () => false,
    } as unknown as TrackedRootReadinessHost;
    const readiness = new TrackedRootReadiness(host);
    const [cheap, normal] = await Promise.all([
        readiness.prepareTrackedRootForRead('/repo', 'semantic', undefined, {
            allowAutomaticCreate: false,
            allowAutomaticReindex: false,
        }),
        readiness.prepareTrackedRootForRead('/repo', 'semantic'),
    ]);
    assert.equal(cheap.state, 'requires_reindex');
    assert.equal(normal.state, 'indexing');
    assert.equal(reindexes, 1);
});

test('light navigation readiness uses the manifest-only proof only when requested and never for navigation reads', async () => {
    const root = '/repo';
    let fullCalls = 0;
    let lightCalls = 0;
    const host = {
        isPathWithinCodebase: (targetPath: string, rootPath: string) => targetPath === rootPath,
        listTrackedRoots: () => [{ path: root, info: { status: 'indexed' as const } }],
        validateCompletionProof: async () => {
            fullCalls += 1;
            return {
                outcome: 'valid' as const,
                publication: publication(root),
                navigationStatus: 'valid' as const,
            };
        },
        validateCompletionProofLight: async () => {
            lightCalls += 1;
            return {
                outcome: 'valid' as const,
                publication: publication(root),
                navigationStatus: 'corrupt' as const,
            };
        },
        probeLocalSearchCollectionState: async () => ({ state: 'ready' as const, collectionName: 'collection-1' }),
    } as unknown as TrackedRootReadinessHost;
    const readiness = new TrackedRootReadiness(host);

    const light = await readiness.prepareTrackedRootForRead(root, 'semantic', undefined, {
        allowAutomaticCreate: false,
        lightNavigation: true,
    });
    assert.equal(light.state, 'ready');
    assert.equal(light.state === 'ready' && light.navigationStatus, 'corrupt');
    assert.equal(light.state === 'ready' && light.navigationProof, 'manifest_light');
    assert.equal(lightCalls, 1);
    assert.equal(fullCalls, 0);

    const navigation = await readiness.prepareTrackedRootForRead(root, 'navigation', undefined, {
        allowAutomaticCreate: false,
        lightNavigation: true,
    });
    assert.equal(navigation.state, 'ready');
    assert.equal(navigation.state === 'ready' && navigation.navigationStatus, 'valid');
    assert.equal(navigation.state === 'ready' && navigation.navigationProof, undefined);
    assert.equal(lightCalls, 1);
    assert.equal(fullCalls, 1);

    const full = await readiness.prepareTrackedRootForRead(root, 'semantic', undefined, {
        allowAutomaticCreate: false,
    });
    assert.equal(full.state, 'ready');
    assert.equal(full.state === 'ready' && full.navigationStatus, 'valid');
    assert.equal(lightCalls, 1);
    assert.equal(fullCalls, 2);
});

test('light navigation readiness falls back to the full proof when no light validator is supplied', async () => {
    const root = '/repo';
    let fullCalls = 0;
    const host = {
        isPathWithinCodebase: (targetPath: string, rootPath: string) => targetPath === rootPath,
        listTrackedRoots: () => [{ path: root, info: { status: 'indexed' as const } }],
        validateCompletionProof: async () => {
            fullCalls += 1;
            return {
                outcome: 'valid' as const,
                publication: publication(root),
                navigationStatus: 'valid' as const,
            };
        },
        probeLocalSearchCollectionState: async () => ({ state: 'ready' as const, collectionName: 'collection-1' }),
    } as unknown as TrackedRootReadinessHost;
    const readiness = new TrackedRootReadiness(host);
    const result = await readiness.prepareTrackedRootForRead(root, 'semantic', undefined, {
        allowAutomaticCreate: false,
        lightNavigation: true,
    });
    assert.equal(result.state, 'ready');
    assert.equal(fullCalls, 1);
});
