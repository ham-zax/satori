import assert from 'node:assert/strict';
import test from 'node:test';
import { JsonNavigationStore } from '@satori-code/core';
import type { PublicationRef } from '@satori-code/core';
import type { TrackedRootReadinessState } from './tracked-root-readiness.js';
import { PreparedReadCacheOwner } from './prepared-read-cache-owner.js';
import type { PreparedReadCache } from './prepared-read-cache.js';

function prepared(id: string, root = '/repo'): Extract<TrackedRootReadinessState, { state: 'ready' }> {
    const publication: PublicationRef = {
        id,
        publication: {
            version: 2, id, canonicalRoot: root, createdAt: '2026-09-09T00:00:00Z', status: 'complete',
            packageOwnership: false,
            policy: {
                profile: 'default', customExtensions: [], customIgnorePatterns: [], fileBasedIgnorePatterns: [],
                supportedExtensions: ['.ts'], effectiveIgnorePatterns: [], policyHash: 'policy', controlSignature: 'control',
            },
            format: { indexFormatVersion: 'hybrid_v3', embeddingIdentity: 'fixture', relationshipVersion: 'fixture' },
            vector: { collectionName: id, indexedFiles: 0, totalChunks: 0 },
            navigation: { relativeRoot: 'navigation' },
        },
    };
    return {
        state: 'ready', root: { path: root, info: { status: 'indexed' } },
        publication, navigationStatus: 'valid',
    };
}

test('readiness cache never substitutes an overlapping root in either warm-up order', async () => {
    const parent = prepared('parent');
    const child = prepared('child', '/repo/child');
    const states = [parent, child];
    for (const order of [states, [...states].reverse()]) {
        const cache = new PreparedReadCacheOwner({
            navigationStore: new JsonNavigationStore(), clock: { now: () => 0 },
            getCurrentPublication: (root) => states.find((state) => state.root.path === root)?.publication ?? null,
            getPublicationNavigationAddress: () => null,
        });
        const operations = { preparedCacheLookups: 0, preparedCacheHits: 0, coldReadinessChecks: 0,
            postFreshnessColdChecks: 0, warmReceiptRevalidations: 0, registryLoads: 0, navigationValidationRuns: 0 };
        cache.seedPreparedRead(order[0], false);
        assert.equal((await cache.getCachedPreparedRead(order[1].root.path, operations)).status, 'miss');
        cache.seedPreparedRead(order[1], false);
        for (const state of states) {
            const result = await cache.getCachedPreparedRead(state.root.path, operations);
            assert.equal(result.status, 'hit');
            if (result.status === 'hit') assert.equal(result.state.publication.id, state.publication.id);
        }
    }
});

test('prepared relationship readiness verifies the bound publication without loading graph records', async (t) => {
    const state = prepared('publication');
    const navigationRoot = '/repo/state/publication/navigation';
    const relationshipManifestHash = 'a'.repeat(64);
    state.publication = {
        ...state.publication,
        publication: {
            ...state.publication.publication,
            navigation: { relativeRoot: 'navigation', relationshipManifestHash },
        },
    };
    const navigationStore = new JsonNavigationStore();
    const expected = {
        status: 'missing',
        rootPath: navigationRoot,
        reason: 'relationship manifest is missing',
    } as const;
    const verify = t.mock.method(navigationStore, 'verifyRelationships', async () => expected);
    const loadGraph = t.mock.method(navigationStore, 'getRelationships');
    const cache = new PreparedReadCacheOwner({
        navigationStore,
        clock: { now: () => 0 },
        getCurrentPublication: () => state.publication,
        getPublicationNavigationAddress: () => ({ publicationId: state.publication.id, navigationRoot }),
    });

    assert.equal(await cache.verifyPreparedNavigationRelationships(state, 'registry-hash'), expected);
    assert.deepEqual(verify.mock.calls.map(({ arguments: [input] }) => input), [{
        normalizedRootPath: state.root.path,
        publicationId: state.publication.id,
        navigationRoot,
        expectedSymbolRegistryManifestHash: 'registry-hash',
        expectedRelationshipManifestHash: relationshipManifestHash,
    }]);
    assert.equal(loadGraph.mock.callCount(), 0);
});

test('search adjacency binds the prepared publication and never loads a full relationship graph', async (t) => {
    const state = prepared('adjacency-publication');
    const navigationRoot = '/repo/state/adjacency-publication/navigation';
    const navigationStore = new JsonNavigationStore();
    const expected = {
        status: 'missing', rootPath: navigationRoot, reason: 'relationship manifest is missing',
    } as const;
    const compact = t.mock.method(navigationStore, 'getRelationshipAdjacency', async () => expected);
    const full = t.mock.method(navigationStore, 'getRelationships');
    const compatibility = t.mock.method(navigationStore, 'getCompatibilityState');
    const cache = new PreparedReadCacheOwner({
        navigationStore, clock: { now: () => 0 }, getCurrentPublication: () => state.publication,
        getPublicationNavigationAddress: () => ({ publicationId: state.publication.id, navigationRoot }),
    });
    assert.equal(await cache.loadPreparedNavigationAdjacency(state, 'registry-hash'), expected);
    assert.deepEqual(compact.mock.calls.map(({ arguments: [input] }) => input), [{
        normalizedRootPath: state.root.path, publicationId: state.publication.id,
        navigationRoot, expectedSymbolRegistryManifestHash: 'registry-hash',
    }]);
    assert.equal(full.mock.callCount(), 0);
    assert.equal(compatibility.mock.callCount(), 0);
});

test('traversal gate prefers indexed adjacency and falls back to full relationships only when indexed is unavailable', async (t) => {
    const state = prepared('traversal-gate-publication');
    const navigationRoot = '/repo/state/traversal-gate-publication/navigation';
    const address = {
        normalizedRootPath: state.root.path,
        publicationId: state.publication.id,
        navigationRoot,
        expectedSymbolRegistryManifestHash: 'registry-hash',
    };
    const makeCache = (navigationStore: JsonNavigationStore) => new PreparedReadCacheOwner({
        navigationStore, clock: { now: () => 0 }, getCurrentPublication: () => state.publication,
        getPublicationNavigationAddress: () => ({ publicationId: state.publication.id, navigationRoot }),
    });

    const indexedStore = new JsonNavigationStore();
    const indexedState = {
        status: 'ok', rootPath: navigationRoot, manifestHash: 'relationship-hash',
        manifest: { symbolRegistryManifestHash: 'registry-hash' },
        adjacency: {
            recordsBySourceInstanceId: new Map(), recordsByTargetInstanceId: new Map(),
            recordCount: 0, validatedRecordCount: 0,
        },
        warnings: [] as string[],
    } as never;
    const indexed = t.mock.method(indexedStore, 'getIndexedAdjacency', async () => indexedState);
    const fullWhenIndexed = t.mock.method(indexedStore, 'getRelationships');
    assert.equal(await makeCache(indexedStore).loadTraversalRelationships(state, 'registry-hash'), indexedState);
    assert.deepEqual(indexed.mock.calls.map(({ arguments: [input] }) => input), [address]);
    assert.equal(fullWhenIndexed.mock.callCount(), 0);

    const fallbackStore = new JsonNavigationStore();
    const recordsState = {
        status: 'ok', rootPath: navigationRoot, manifestHash: 'relationship-hash',
        manifest: { symbolRegistryManifestHash: 'registry-hash' }, records: [], warnings: [] as string[],
    } as never;
    t.mock.method(fallbackStore, 'getIndexedAdjacency', async () => undefined);
    const full = t.mock.method(fallbackStore, 'getRelationships', async () => recordsState);
    assert.equal(await makeCache(fallbackStore).loadTraversalRelationships(state, 'registry-hash'), recordsState);
    assert.deepEqual(full.mock.calls.map(({ arguments: [input] }) => input), [address]);
    assert.equal(full.mock.callCount(), 1);
});

test('seedPreparedRead never stores a manifest_light prepared read', async () => {
    const light = { ...prepared('manifest-light'), navigationProof: 'manifest_light' as const };
    const cache = new PreparedReadCacheOwner({
        navigationStore: new JsonNavigationStore(), clock: { now: () => 0 },
        getCurrentPublication: () => light.publication,
        getPublicationNavigationAddress: () => null,
    });
    const operations = { preparedCacheLookups: 0, preparedCacheHits: 0, coldReadinessChecks: 0,
        postFreshnessColdChecks: 0, warmReceiptRevalidations: 0, registryLoads: 0, navigationValidationRuns: 0 };
    cache.seedPreparedRead(light, false);
    assert.deepEqual(await cache.getCachedPreparedRead(light.root.path, operations),
        { status: 'miss', reason: 'cache_miss' });
    assert.equal(operations.preparedCacheHits, 0);

    // Control: the same publication without the light proof still seeds and hits.
    cache.seedPreparedRead(prepared('manifest-light'), false);
    assert.equal((await cache.getCachedPreparedRead(light.root.path, operations)).status, 'hit');
});

test('getCachedPreparedRead evicts a pre-existing manifest_light entry on read', async () => {
    const poisoned = { ...prepared('poisoned'), navigationProof: 'manifest_light' as const };
    const cache = new PreparedReadCacheOwner({
        navigationStore: new JsonNavigationStore(), clock: { now: () => 0 },
        getCurrentPublication: () => poisoned.publication,
        getPublicationNavigationAddress: () => null,
    });
    const operations = { preparedCacheLookups: 0, preparedCacheHits: 0, coldReadinessChecks: 0,
        postFreshnessColdChecks: 0, warmReceiptRevalidations: 0, registryLoads: 0, navigationValidationRuns: 0 };
    // Simulate an entry stored before the seed guard existed by seeding the
    // underlying cache directly, bypassing PreparedReadCacheOwner.seedPreparedRead.
    const inner = (cache as unknown as { preparedReadCache: PreparedReadCache<typeof poisoned> }).preparedReadCache;
    inner.seed(poisoned.root.path, poisoned, poisoned.publication.id, 0);
    assert.deepEqual(await cache.getCachedPreparedRead(poisoned.root.path, operations),
        { status: 'miss', reason: 'observation_changed' });
    assert.equal(operations.preparedCacheHits, 0);
    // Evicted, not merely rejected: the next lookup is a plain cache miss.
    assert.deepEqual(await cache.getCachedPreparedRead(poisoned.root.path, operations),
        { status: 'miss', reason: 'cache_miss' });
});
