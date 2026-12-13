import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { POTION_DIMENSION, POTION_MODEL_ID } from '@satori-code/core';
import { CapabilityResolver } from './capabilities.js';
import { ContextMcpConfig } from '../config.js';
import { SearchQuerySupport, type SearchQuerySupportHost } from './search-query-support.js';
import type { SearchQueryPlan } from './search-lexical-scoring.js';

function baseConfig(overrides: Partial<ContextMcpConfig> = {}): ContextMcpConfig {
    return {
        name: 'test',
        version: '1.0.0',
        stateRoot: path.join(os.tmpdir(), 'satori-test-state-root'),
        executionProfile: 'offline',
        networkPolicy: { kind: 'local-only' },
        vectorStoreProvider: 'Native',
        vectorDbPath: '/tmp/satori-native',
        encoderProvider: 'Potion',
        encoderModel: POTION_MODEL_ID,
        encoderOutputDimension: POTION_DIMENSION,
        rankerModel: 'rerank-3-lite',
        ...overrides,
    };
}

test('offline policy disables cloud reranking even when Voyage credentials remain configured', () => {
    const resolver = new CapabilityResolver(baseConfig({
        voyageKey: 'retained-cloud-key',
    }));

    assert.equal(resolver.getEmbeddingLocality(), 'local');
    assert.equal(resolver.hasReranker(), false);
    assert.equal(resolver.getDefaultSearchLimit(), 200);
    assert.equal(resolver.getDefaultSearchLimit('raw'), 8);
});

test('capability resolver recognizes explicit Voyage reranking under local-only policy', () => {
    const resolver = new CapabilityResolver(baseConfig({
        rerankerProvider: 'voyage',
        voyageKey: 'explicit-voyage-key',
    }));

    assert.equal(resolver.hasReranker(), true);
});

test('capability resolver reports no reranker when Voyage is selected without an API key', () => {
    const resolver = new CapabilityResolver(baseConfig({
        rerankerProvider: 'voyage',
        voyageKey: undefined,
    }));

    assert.equal(resolver.hasReranker(), false);
});

test('a search reranks when Voyage is explicitly selected with Potion embeddings', () => {
    const capabilities = new CapabilityResolver(baseConfig({
        rerankerProvider: 'voyage',
        voyageKey: 'explicit-voyage-key',
    }));
    const support = new SearchQuerySupport({ capabilities, reranker: {} } as unknown as SearchQuerySupportHost);

    const decision = support.resolveRerankDecision(
        'runtime',
        { rerankAllowed: true, exactMatchPinningEnabled: false } as unknown as SearchQueryPlan,
    );

    assert.equal(decision.enabled, true);
});

test('Potion retains the full frozen result pool without cloud reranking', () => {
    const resolver = new CapabilityResolver(baseConfig({
        voyageKey: 'retained-cloud-key',
    }));

    assert.equal(resolver.getEmbeddingLocality(), 'local');
    assert.equal(resolver.hasReranker(), false);
    assert.equal(resolver.getMaxSearchResultTotal(), Number.MAX_SAFE_INTEGER);
    assert.equal(resolver.getMaxFrozenSearchResults(), 200);
    assert.equal(resolver.getMaxSearchPageSize(), 200);
    assert.equal(resolver.getMaxSearchLimit(), Number.MAX_SAFE_INTEGER);
});

test('qualified LateOn enables local reranking without cloud credentials', () => {
    const resolver = new CapabilityResolver(baseConfig({
        voyageKey: undefined,
        rerankerProvider: 'lateon',
        lateOnModelPath: '/opt/satori/models/lateon-code-edge',
    }));

    assert.equal(resolver.hasReranker(), true);
});

test('capability resolver requires a resolved Native vector path to be vector-ready', () => {
    assert.equal(new CapabilityResolver(baseConfig({ vectorDbPath: undefined })).hasVectorStore(), false);
    assert.equal(new CapabilityResolver(baseConfig({ vectorDbPath: '/tmp/satori-native' })).hasVectorStore(), true);
});
