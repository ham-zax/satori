import assert from 'node:assert/strict';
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
