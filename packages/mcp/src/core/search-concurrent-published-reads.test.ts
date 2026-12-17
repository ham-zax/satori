import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runSearchFrontDoor, type SearchFrontDoorHost } from './search-frontdoor.js';
import { SearchContinuationCoordinator, SearchRequestCoordinator } from './search-request-coordinator.js';
import { SearchQuerySupport } from './search-query-support.js';
import { CapabilityResolver } from './capabilities.js';
import { ToolResponseBuilders } from './tool-response-builders.js';
import { buildGroupedSearchEnvelope } from './search-response-envelopes.js';
import type { SearchResponseCommonInput } from './search-response-envelopes.js';
import { SEARCH_RESPONSE_FORMAT_VERSION } from './search-types.js';
import { buildIdentifierPostingsBuffer, buildSymbolRegistry, extractWholeFileIdentifierTokens, parseIdentifierPostingsBuffer, SYMBOL_REGISTRY_SCHEMA_VERSION, type PublicationLease, type PublicationRef, type SymbolRegistry } from '@satori-code/core';
import { createSessionWorkspacePolicy } from './session-workspace-policy.js';

function publicationRef(
    root: string,
    id: string,
    collectionName: string,
    policyHash: string,
    totalChunks = 1,
): PublicationRef {
    return {
        id,
        publication: {
            version: 2,
            packageOwnership: false,
            id,
            canonicalRoot: root,
            createdAt: '2026-08-15T00:00:00.000Z',
            status: 'complete',
            policy: {
                profile: 'default',
                customExtensions: [],
                customIgnorePatterns: [],
                fileBasedIgnorePatterns: [],
                supportedExtensions: ['.ts'],
                effectiveIgnorePatterns: [],
                policyHash,
                controlSignature: `control-${id}`,
            },
            format: {
                indexFormatVersion: 'hybrid_v3',
                embeddingIdentity: 'test-embedding',
                relationshipVersion: 'relationship-v1',
            },
            vector: { collectionName, indexedFiles: 1, totalChunks },
            navigation: { relativeRoot: 'navigation' },
        },
    };
}

test('parallel searches execute concurrently against pinned publication during active sync (FrontDoor)', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-concurrent-reads-'));
    const preparedRead = {
        state: 'ready' as const,
        root: { path: tempRoot, info: { status: 'indexed' as const } },
        proofDebugHint: undefined,
        publication: publicationRef(tempRoot, 'publication-15', 'col_gen_15', 'pol-15'),
        navigationStatus: 'valid' as const,
    };

    let concurrentReadsObserved = 0;
    let maxConcurrentReads = 0;

    const host = {
        prepareInitialTrackedRootRead: async () => {
            concurrentReadsObserved += 1;
            maxConcurrentReads = Math.max(maxConcurrentReads, concurrentReadsObserved);
            // Simulate realistic async read latency
            await new Promise((resolve) => setTimeout(resolve, 20));
            concurrentReadsObserved -= 1;
            return {
                state: 'indexing' as const,
                codebasePath: tempRoot,
                operation: { action: 'sync' as const, generation: 16, phase: 'writing', id: 'op-16' },
                searchableGenerationAvailable: true,
                searchableRead: preparedRead,
            };
        },
        assessSearchFreshness: async () => {
            throw new Error('assessSearchFreshness should not be invoked during stale-while-sync');
        },
        noteFreshnessMode: () => undefined,
        buildFreshnessBlockedSearchPayload: () => null,
        isPartialIndexNavigationUnavailable: () => false,
        partialIndexWarnings: [],
        canSyncStaleLocal: () => false,
        buildBlockedReadinessPayload: () => null,
        trackedRootReadiness: {
            buildMissingLocalCollectionSearchPayload: () => ({}),
            buildIndexFailedSearchPayload: () => ({}),
        },
    } as unknown as SearchFrontDoorHost;

    try {
        const queries = [
            'aws credential validation',
            'git commit walking',
            'entropy regex prefilter',
            'archive decompression zip',
            'source manager memory lease',
        ];

        const results = await Promise.all(
            queries.map((query) => runSearchFrontDoor({
                path: tempRoot,
                query,
                scope: 'runtime',
                groupBy: 'symbol',
                resultMode: 'grouped',
                limit: 5,
            }, host)),
        );

        assert.equal(results.length, 5);
        assert.ok(maxConcurrentReads >= 2, `Expected concurrent execution, observed max concurrency: ${maxConcurrentReads}`);

        for (let i = 0; i < results.length; i++) {
            const res = results[i];
            assert.equal(res.kind, 'ready', `Query ${i} should be ready`);
            if (res.kind === 'ready') {
                assert.equal(res.freshnessDecision.mode, 'served_previous_generation');
                assert.equal(res.freshnessDecision.servedCollection, 'col_gen_15');
                assert.equal(res.freshnessDecision.servedPublicationId, 'publication-15');
                assert.deepEqual(res.freshnessDecision.pendingOperation, { action: 'sync', generation: 16 });

                // Construct envelope and verify metadata
                const commonInput: SearchResponseCommonInput = {
                    absolutePath: tempRoot,
                    codebaseRoot: tempRoot,
                    query: queries[i],
                    scope: 'runtime',
                    groupBy: 'symbol',
                    limit: 5,
                    freshnessDecision: res.freshnessDecision,
                    freshnessSummary: {
                        syncMode: res.freshnessDecision.mode,
                        lastSyncAt: '2026-08-15T00:00:00Z',
                        changedFileCount: 0,
                        gitDirtyFilesConsidered: false,
                        changedFilesBoostApplied: false,
                        changedFilesBoostSkippedForLargeChangeSet: false,
                    },
                    warnings: [],
                    debugMode: 'none',
                };

                const envelope = buildGroupedSearchEnvelope({
                    ...commonInput,
                    results: [],
                });
                assert.equal(envelope.status, 'ok');
                assert.equal(envelope.formatVersion, SEARCH_RESPONSE_FORMAT_VERSION);
                assert.deepEqual(envelope.freshness, {
                    state: 'sync_in_progress',
                    servedCollection: 'col_gen_15',
                    servedPublicationId: 'publication-15',
                    pendingOperation: { action: 'sync', generation: 16 },
                });
            }
        }
    } finally {
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }
});

test('SearchRequestCoordinator preserves pinned reader A on Gen N across Gen N+1 activation while B binds Gen N+1', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-mvcc-race-'));
    let coordinator: SearchRequestCoordinator | undefined;
    try {
        fs.writeFileSync(path.join(tempRoot, 'main.ts'), 'export const a = 1;\n');

        const publicationN = publicationRef(tempRoot, 'publication-n', 'col_gen_n', 'pol-n', 10);
        const publicationN1 = publicationRef(tempRoot, 'publication-n1', 'col_gen_n1', 'pol-n1', 12);

        let currentGeneration = 'N';
        let currentAuthorityObservation = 'obs-n';

        const boundCollectionsForA: string[] = [];
        const boundCollectionsForB: string[] = [];
        let unpinnedSemanticSearchCalls = 0;

        let searchAInFlightResolve!: () => void;
        const searchAInFlight = new Promise<void>((resolve) => {
            searchAInFlightResolve = resolve;
        });

        let releaseSearchAResolve!: () => void;
        const releaseSearchA = new Promise<void>((resolve) => {
            releaseSearchAResolve = resolve;
        });

        const activeLeases = new Set<string>();

        const capabilities = new CapabilityResolver({
            name: 'test',
            version: '1.0.0',
            stateRoot: tempRoot,
            executionProfile: 'connected',
            networkPolicy: { kind: 'local-only' },
            vectorStoreProvider: 'Native',
            encoderProvider: 'VoyageAI',
            encoderModel: 'voyage-4-large',
            encoderOutputDimension: 1024,
            rankerModel: undefined,
        } as any);

        const support = new SearchQuerySupport({
            normalizeSearchPath: (value) => value,
            hasPathSegment: () => false,
            isGeneratedPath: () => false,
            isTestPath: () => false,
            isFixturePath: () => false,
            isDocPath: () => false,
            getContextActiveIgnorePatterns: () => [],
            getContextTrackedRelativePaths: () => [],
            classifyPathCategory: () => "core",
            shouldIncludeCategoryInScope: () => true,
            capabilities,
            runtimeFingerprint: { schemaVersion: "hybrid-v1" } as any,
            reranker: null,
            gitignoreForceReloadEveryN: 1000,
        });

        const toolResponseBuilders = new ToolResponseBuilders({
            buildManageIndexRecommendedAction: () => ({ action: 'none', label: '' } as any),
            buildCreateHint: () => ({ tool: 'manage_index', args: { action: 'create', path: tempRoot } }),
            buildReindexHint: () => ({ tool: 'manage_index', args: { action: 'reindex', path: tempRoot } }),
            buildSyncHint: () => ({ tool: 'manage_index', args: { action: 'sync', path: tempRoot } }),
            buildStatusHint: () => ({ tool: 'manage_index', args: { action: 'status', path: tempRoot } }),
            buildStaleLocalMessage: () => '',
            buildIndexingMetadata: () => ({ formatVersion: 'test' } as any),
            buildCompatibilityDiagnostics: () => ({ status: 'valid' } as any),
            buildRuntimeMismatchHint: () => ({ tool: 'manage_index', args: { action: 'status', path: tempRoot } }),
            isRuntimeFingerprintMismatch: () => false,
            summarizeFingerprint: () => 'fp',
        } as any);

        coordinator = new SearchRequestCoordinator({
            readiness: {
                touchWatchedCodebaseBestEffort: async () => {},
                assessReadFreshness: async () => ({
                    mode: 'read_only',
                    checkedAt: new Date().toISOString(),
                    thresholdMs: 0,
                    sourceFreshness: { state: 'verified', reason: 'watcher_continuity' },
                }),
                prepareTrackedRootReadWithObservation: async (): Promise<any> => {
                    const isN = currentGeneration === 'N';
                    const publication = isN ? publicationN : publicationN1;
                    const ready = {
                        state: 'ready' as const,
                        root: { path: tempRoot, info: { status: 'indexed' as const } },
                        proofDebugHint: undefined,
                        publication,
                        navigationStatus: 'valid' as const,
                    };
                    return isN
                        ? {
                            state: 'indexing' as const,
                            codebasePath: tempRoot,
                            operation: { action: 'sync' as const, generation: 16, phase: 'writing' },
                            searchableGenerationAvailable: true,
                            searchableRead: ready,
                        }
                        : ready;
                },
                loadRegistryValidatedRelationshipNavigation: async () => ({ relationshipReady: false }),
                getWatcherObservation: () => ({ coverage: 'ready', available: true, snapshot: 'watch' } as any),
                getChangedFilesForCodebase: () => ({ available: true, files: new Set() }),
                getTrackedRootReadiness: () => ({} as any),
                isPartialIndexNavigationUnavailable: () => false,
                getIndexingOperationForReadiness: () => undefined,
                probeLocalSearchCollectionState: async (_root, collectionName) => ({ state: 'ready', collectionName }),
            },
            hints: {
                stringifyToolJson: (p) => JSON.stringify(p),
                getToolResponseBuilders: () => toolResponseBuilders,
                getSearchNavigationHelpers: () => ({
                    now: () => Date.now(),
                    sanitizeIndexedRelativeFilePath: (f: string) => f,
                    isCallGraphLanguageSupported: () => false,
                    getOutlineStatusForLanguage: () => 'valid' as any,
                }),
                buildGeneratedArtifactsVerificationHint: () => undefined,
                buildChangedCodeDebug: async () => undefined,
                withProofDebugHint: (p) => p,
                buildSyncHint: () => ({ tool: 'manage_index', args: { action: 'sync', path: tempRoot } }),
                buildStaleLocalMessage: () => '',
                buildRelationshipBackedCallGraph: async () => null,
                buildManageIndexRecommendedAction: () => ({ action: 'none', label: '' } as any),
                buildCreateHint: () => ({ tool: 'manage_index', args: { action: 'create', path: tempRoot } }),
                sanitizeIndexedRelativeFilePath: (f) => f,
            },
            preparedRead: {
                isPublishedSource: () => true,
                loadPreparedNavigationManifest: async (): Promise<any> => ({ status: 'unavailable', reason: 'unsupported', rootPath: tempRoot }),
                getPreparedAuthorityObservation: () => currentAuthorityObservation,
                getPublicationNavigationAddress: (publication) => ({
                    publicationId: publication.id,
                    navigationRoot: path.join(tempRoot, '.navigation', publication.id),
                }),
                seedPreparedRead: () => {},
                evictPreparedRead: () => {},
                loadPreparedNavigationAdjacency: async (): Promise<any> => ({ status: 'unavailable', reason: 'unsupported', rootPath: tempRoot }),
                getCachedPreparedRead: async (): Promise<any> => ({ status: 'miss', reason: 'cold_initial' }),
                acquirePublicationLease: (_codebasePath, publicationId) => {
                    const publication = publicationId === undefined
                        ? (currentGeneration === 'N+1' ? publicationN1 : publicationN)
                        : (publicationId === publicationN1.id ? publicationN1 : publicationN);
                    const leaseId = 'lease-' + Math.random();
                    activeLeases.add(leaseId);
                    return {
                        ...publication,
                        release: () => activeLeases.delete(leaseId),
                    } satisfies PublicationLease;
                },
                isPublicationLeaseAdmitted: async () => true,
                isPublicationAdmitted: async () => true,
                getPublicationNavigationStatus: async () => 'valid',
            },
            freshness: {
                inspectSourceFreshnessCheckpoint: async () => ({} as any),
                compareAllSourceToFreshnessCheckpoint: async () => ({ status: 'matches', changedFiles: [] } as any),
                compareSourceObservationToFreshnessCheckpoint: async () => ({ status: 'matches', changedFiles: [] } as any),
                compareSourcePathsToFreshnessCheckpoint: async () => ({ status: 'matches', changedFiles: [] } as any),
            },
            environment: {
                now: () => Date.now(),
                getCapabilities: () => capabilities,
                getReadFileMaxBytes: () => 100000,
                parseIndexedAtMs: () => Date.now(),
                getEmbeddingProviderName: () => 'test-encoder',
                semanticSearch: async () => {
                    unpinnedSemanticSearchCalls += 1;
                    return [];
                },
                semanticSearchInPublication: async (publication) => {
                    const collectionName = publication.publication.vector.collectionName;
                    if (collectionName === 'col_gen_n') {
                        boundCollectionsForA.push(collectionName);
                        searchAInFlightResolve();
                        await releaseSearchA;
                    } else if (collectionName === 'col_gen_n1') {
                        boundCollectionsForB.push(collectionName);
                    }
                    return [];
                },
            },
        }, support, null);

        // 1. Start Search A on Gen N
        const searchAPromise = coordinator.attempt({
            path: tempRoot,
            query: 'query for A',
            scope: 'runtime',
            groupBy: 'symbol',
            resultMode: 'grouped',
            limit: 5,
        });

        // 2. Wait until Search A has acquired its lease and entered semanticSearch on Gen N
        await searchAInFlight;
        assert.equal(activeLeases.size, 1, 'Search A must hold active read lease during search');

        // 3. Switch prepared authority to Gen N+1 (simulating sync activation)
        currentGeneration = 'N+1';
        currentAuthorityObservation = 'obs-n1';

        // 4. Start Search B and verify it completes against Gen N+1
        const searchBResult = await coordinator.attempt({
            path: tempRoot,
            query: 'query for B',
            scope: 'runtime',
            groupBy: 'symbol',
            resultMode: 'grouped',
            limit: 5,
        });

        // 5. Release Search A
        releaseSearchAResolve();
        const searchAResult = await searchAPromise;
        assert.equal(activeLeases.size, 0, 'All read leases must be released after searches complete');

        // 6. Assertions
        assert.ok(boundCollectionsForA.length > 0);
        assert.ok(boundCollectionsForA.every((c) => c === 'col_gen_n'));
        assert.ok(boundCollectionsForB.length > 0);
        assert.ok(boundCollectionsForB.every((c) => c === 'col_gen_n1'));
        assert.equal(unpinnedSemanticSearchCalls, 0);

        const aEnvelope = JSON.parse(searchAResult.content[0]!.text);
        const bEnvelope = JSON.parse(searchBResult.content[0]!.text);
        assert.equal(aEnvelope.status, 'ok');
        assert.equal(bEnvelope.status, 'ok');
        assert.equal(aEnvelope.freshness?.servedCollection, 'col_gen_n');
        assert.equal(aEnvelope.freshness?.state, 'sync_in_progress');
    } finally {
        coordinator?.releaseContinuationOwnership();
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }
});

test('coordinator characterization: five parallel stale reads stay pinned across simulated activation', async t => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-product-char-'));
    let coordinator: SearchRequestCoordinator | undefined;
    try {
        fs.writeFileSync(path.join(tempRoot, 'main.ts'), 'export const x = 1;\n');

        const publicationN = publicationRef(tempRoot, 'publication-n', 'col_gen_n', 'pol-n', 10);
        const publicationN1 = publicationRef(tempRoot, 'publication-n1', 'col_gen_n1', 'pol-n1', 12);

        let currentGeneration = 'N';
        let currentAuthorityObservation = 'obs-n';
        const servedCollections: string[] = [];
        let unpinnedSemanticSearchCalls = 0;
        let abortOnTouch: AbortController | undefined;
        let paginated = false;
        let stores = 0;
        let rejectFinalAdmission = false;
        let admissionChecks = 0;
        let registry: SymbolRegistry | undefined;
        let publishedHashes: Map<string, string> | undefined;
        let changedFiles = new Set<string>();
        let nonGitChanges: string[] | undefined;
        let comparison: "exact_source_comparison" | "full_source_comparison" | undefined;
        const lifecycle: string[] = [];
        const sourceFile = 'src/billing0.ts';
        const sourceText = 'export function calculateBilling() {\n    return "Literal receipt marker";\n}\n// required elsewhere\n';
        const continuations = new SearchContinuationCoordinator();
        const store = continuations.store.bind(continuations);
        continuations.store = (...args) => { stores += 1; return store(...args); };

        const capabilities = new CapabilityResolver({
            name: 'test',
            version: '1.0.0',
            stateRoot: tempRoot,
            executionProfile: 'connected',
            networkPolicy: { kind: 'local-only' },
            vectorStoreProvider: 'Native',
            encoderProvider: 'VoyageAI',
            encoderModel: 'voyage-4-large',
            encoderOutputDimension: 1024,
            rankerModel: undefined,
        } as any);

        const support = new SearchQuerySupport({
            normalizeSearchPath: (value) => value,
            hasPathSegment: () => false,
            isGeneratedPath: () => false,
            isTestPath: () => false,
            isFixturePath: () => false,
            isDocPath: () => false,
            getContextActiveIgnorePatterns: () => ['ignored.ts'],
            getContextTrackedRelativePaths: () => [],
            classifyPathCategory: () => "core",
            shouldIncludeCategoryInScope: () => true,
            capabilities,
            runtimeFingerprint: { schemaVersion: "hybrid-v1" } as any,
            reranker: null,
            gitignoreForceReloadEveryN: 1000,
        });

        const toolResponseBuilders = new ToolResponseBuilders({
            buildManageIndexRecommendedAction: () => ({ action: 'none', label: '' } as any),
            buildCreateHint: () => ({ tool: 'manage_index', args: { action: 'create', path: tempRoot } }),
            buildReindexHint: () => ({ tool: 'manage_index', args: { action: 'reindex', path: tempRoot } }),
            buildSyncHint: () => ({ tool: 'manage_index', args: { action: 'sync', path: tempRoot } }),
            buildStatusHint: () => ({ tool: 'manage_index', args: { action: 'status', path: tempRoot } }),
            buildStaleLocalMessage: () => '',
            buildIndexingMetadata: () => ({ formatVersion: 'test' } as any),
            buildCompatibilityDiagnostics: () => ({ status: 'valid' } as any),
            buildRuntimeMismatchHint: () => ({ tool: 'manage_index', args: { action: 'status', path: tempRoot } }),
            isRuntimeFingerprintMismatch: () => false,
            summarizeFingerprint: () => 'fp',
        } as any);

        coordinator = new SearchRequestCoordinator({
            readiness: {
                touchWatchedCodebaseBestEffort: async root => {
                    lifecycle.push(`touch:${root}`);
                    abortOnTouch?.abort();
                },
                assessReadFreshness: async (_root, _threshold, options) => {
                    if (nonGitChanges) options?.onSourceChangedPaths?.(nonGitChanges);
                    return {
                        mode: 'read_only',
                        checkedAt: new Date().toISOString(),
                        thresholdMs: 0,
                        sourceFreshness: comparison ? { state: 'changed', reason: comparison }
                            : { state: 'verified', reason: 'watcher_continuity' },
                    };
                },
                prepareTrackedRootReadWithObservation: async (): Promise<any> => {
                    const isN = currentGeneration === 'N';
                    const publication = isN ? publicationN : publicationN1;
                    const ready = {
                        state: 'ready' as const,
                        root: { path: tempRoot, info: { status: 'indexed' as const } },
                        proofDebugHint: undefined,
                        publication,
                        navigationStatus: 'valid' as const,
                    };
                    return isN
                        ? {
                            state: 'indexing' as const,
                            codebasePath: tempRoot,
                            operation: { action: 'sync' as const, generation: 11, phase: 'writing' },
                            searchableGenerationAvailable: true,
                            searchableRead: ready,
                        }
                        : ready;
                },
                loadRegistryValidatedRelationshipNavigation: async () => ({ relationshipReady: false }),
                getWatcherObservation: () => ({ coverage: 'ready', available: true, snapshot: 'watch' } as any),
                getChangedFilesForCodebase: () => ({ available: !nonGitChanges, files: changedFiles }),
                getTrackedRootReadiness: () => ({} as any),
                isPartialIndexNavigationUnavailable: () => false,
                getIndexingOperationForReadiness: () => undefined,
                probeLocalSearchCollectionState: async (_root, collectionName) => ({ state: 'ready', collectionName }),
            },
            hints: {
                stringifyToolJson: (p) => JSON.stringify(p),
                getToolResponseBuilders: () => toolResponseBuilders,
                getSearchNavigationHelpers: () => ({
                    now: () => Date.now(),
                    sanitizeIndexedRelativeFilePath: (f: string) => f,
                    isCallGraphLanguageSupported: () => false,
                    getOutlineStatusForLanguage: () => 'valid' as any,
                }),
                buildGeneratedArtifactsVerificationHint: () => undefined,
                buildChangedCodeDebug: async () => undefined,
                withProofDebugHint: (p) => p,
                buildSyncHint: () => ({ tool: 'manage_index', args: { action: 'sync', path: tempRoot } }),
                buildStaleLocalMessage: () => '',
                buildRelationshipBackedCallGraph: async () => null,
                buildManageIndexRecommendedAction: () => ({ action: 'none', label: '' } as any),
                buildCreateHint: () => ({ tool: 'manage_index', args: { action: 'create', path: tempRoot } }),
                sanitizeIndexedRelativeFilePath: (f) => f,
            },
            preparedRead: {
                isPublishedSource: () => true,
                getPublicationSourceHashes: () => publishedHashes ?? null,
                loadPreparedNavigationManifest: async () => registry
                    ? {
                        status: 'ok', registry, rootPath: tempRoot, manifestHash: 'fixture-manifest',
                        registryManifestHash: 'fixture-manifest', warnings: [],
                    }
                    : { status: 'missing', reason: 'unsupported', rootPath: tempRoot },
                getPreparedAuthorityObservation: () => currentAuthorityObservation,
                getPublicationNavigationAddress: (publication) => ({
                    publicationId: publication.id,
                    navigationRoot: path.join(tempRoot, '.navigation', publication.id),
                }),
                seedPreparedRead: () => { lifecycle.push('seed'); },
                evictPreparedRead: () => {},
                loadPreparedNavigationAdjacency: async (): Promise<any> => ({ status: 'unavailable', reason: 'unsupported', rootPath: tempRoot }),
                getCachedPreparedRead: async (): Promise<any> => ({ status: 'miss', reason: 'cold_initial' }),
                acquirePublicationLease: (_codebasePath, publicationId) => {
                    const publication = publicationId === undefined
                        ? (currentGeneration === 'N+1' ? publicationN1 : publicationN)
                        : (publicationId === publicationN1.id ? publicationN1 : publicationN);
                    return { ...publication, release: () => undefined } satisfies PublicationLease;
                },
                isPublicationLeaseAdmitted: async () => {
                    admissionChecks += 1;
                    if (rejectFinalAdmission && admissionChecks === 2) return false;
                    return true;
                },
                isPublicationAdmitted: async () => true,
                getPublicationNavigationStatus: async () => 'valid',
            },
            freshness: {
                inspectSourceFreshnessCheckpoint: async () => ({} as any),
                compareAllSourceToFreshnessCheckpoint: async () => ({ status: 'matches', changedFiles: [] } as any),
                compareSourceObservationToFreshnessCheckpoint: async () => ({ status: 'matches', changedFiles: [] } as any),
                compareSourcePathsToFreshnessCheckpoint: async () => ({ status: 'matches', changedFiles: [] } as any),
            },
            environment: {
                now: () => Date.now(),
                getCapabilities: () => capabilities,
                getReadFileMaxBytes: () => 100000,
                parseIndexedAtMs: () => Date.now(),
                getEmbeddingProviderName: () => 'test-encoder',
                semanticSearch: async () => {
                    unpinnedSemanticSearchCalls += 1;
                    return [];
                },
                semanticSearchInPublication: async (publication) => {
                    servedCollections.push(publication.publication.vector.collectionName);
                    if (registry) return [{
                        relativePath: sourceFile, startLine: 1, endLine: 3, language: 'typescript',
                        content: sourceText, score: 1, symbolLabel: 'function calculateBilling()', symbolKind: 'function',
                        ownerSymbolKey: 'billing-key', ownerSymbolInstanceId: 'billing-symbol',
                    }];
                    return paginated ? [0, 1, 2].map((index) => ({
                        relativePath: `src/billing${index}.ts`, startLine: 1, endLine: 1,
                        language: 'typescript', content: `export function billing${index}() {}`,
                        score: 1 - index / 10, symbolLabel: `function billing${index}()`,
                    })) : [];
                },
            },
        }, support, null, continuations);

        // 1. Hold real sync in writing: fire 5 parallel searches without settle or sleep ritual
        const queries = [
            'database connection pool',
            'http request handler middleware',
            'token bucket rate limiter',
            'bloom filter membership',
            'lru cache eviction policy',
        ];

        const results = await Promise.all(
            queries.map((q) => coordinator!.attempt({
                path: tempRoot,
                query: q,
                scope: 'runtime',
                groupBy: 'symbol',
                resultMode: 'grouped',
                limit: 5,
            })),
        );

        // Require: 5/5 responses, 0 x -32001, 0 x not_ready, each response identifies old immutable publication + pending sync
        assert.equal(results.length, 5);
        for (let i = 0; i < 5; i++) {
            const res = results[i];
            assert.ok(res.content && res.content.length > 0);
            assert.equal(res.isError, undefined);
            const envelope = JSON.parse(res.content[0]!.text);
            assert.equal(envelope.status, 'ok', `Query '${queries[i]}' must return status ok`);
            assert.equal(envelope.freshness?.state, 'sync_in_progress');
            assert.equal(envelope.freshness?.servedCollection, 'col_gen_n');
            assert.deepEqual(envelope.freshness?.pendingOperation, { action: 'sync', generation: 11 });
        }
        assert.equal(unpinnedSemanticSearchCalls, 0);
        assert.ok(servedCollections.length >= 5);
        assert.ok(servedCollections.slice(0, 10).every((c) => c === 'col_gen_n'));

        // 2. Activate Generation N+1
        currentGeneration = 'N+1';
        currentAuthorityObservation = 'obs-n1';

        // 3. New requests immediately use new publication
        const nextResult = await coordinator.attempt({
            path: tempRoot,
            query: 'new search after activation',
            scope: 'runtime',
            groupBy: 'symbol',
            resultMode: 'grouped',
            limit: 5,
        });

        const nextEnvelope = JSON.parse(nextResult.content[0]!.text);
        assert.equal(nextEnvelope.status, 'ok');
        assert.equal(servedCollections[servedCollections.length - 1], 'col_gen_n1');

        paginated = true;
        abortOnTouch = new AbortController();
        await assert.rejects(coordinator.attempt({
            path: tempRoot, query: 'billing implementation', limit: 3, disclosureLimit: 1,
        }, 0, abortOnTouch.signal), { name: 'AbortError' });
        assert.equal(stores, 0, 'cancelled first page must not store a continuation');

        abortOnTouch = undefined;
        const first = JSON.parse((await coordinator.attempt({
            path: tempRoot, query: 'billing implementation', limit: 3, disclosureLimit: 1,
        })).content[0]!.text);
        assert.equal(stores, 1);
        assert.equal(first.pagination.continuation, 'attached');
        const args = { handle: first.continuation.handle, expectedOffset: first.continuation.nextOffset };
        const page = await coordinator.continueOwned(args);
        assert.equal(JSON.parse(page.content[0]!.text).status, 'ok');
        const replay = await coordinator.continueOwned(args);
        assert.equal(replay.content[0]!.text, page.content[0]!.text);
        const middle = JSON.parse(page.content[0]!.text);
        assert.deepEqual(middle.pagination, { totalGroupCount: 3, returnedGroupCount: 1, continuation: "attached" });
        const last = await coordinator.continueOwned({ handle: args.handle, expectedOffset: middle.continuation.nextOffset });
        assert.deepEqual(JSON.parse(last.content[0]!.text).pagination, {
            totalGroupCount: 3, returnedGroupCount: 1, continuation: "complete",
        });

        admissionChecks = 0;
        rejectFinalAdmission = true;
        const retried = JSON.parse((await coordinator.attempt({
            path: tempRoot, query: 'billing implementation', limit: 3, disclosureLimit: 1,
        })).content[0]!.text);
        assert.equal(retried.pagination.continuation, 'attached');
        assert.equal(stores, 2, 'only the admitted retry may store a continuation');

        rejectFinalAdmission = false;
        const sourcePath = path.join(tempRoot, sourceFile);
        fs.mkdirSync(path.dirname(sourcePath));
        fs.writeFileSync(sourcePath, sourceText);
        const hash = createHash('sha256').update(sourceText).digest('hex');
        publishedHashes = new Map([[sourceFile, hash]]);
        registry = buildSymbolRegistry({
            manifest: {
                schemaVersion: SYMBOL_REGISTRY_SCHEMA_VERSION, normalizedRootPath: tempRoot,
                rootFingerprint: 'fixture', indexPolicyHash: 'pol-n1', languageRouterVersion: 'fixture',
                extractorVersion: 'fixture', relationshipVersion: 'relationship-v1',
                builtAt: '2026-08-15T00:00:00Z',
                files: [{ path: sourceFile, hash, language: 'typescript', symbolCount: 1, definitionStatus: 'definitions_present' }],
            },
            symbols: [{
                file: sourceFile, name: 'calculateBilling', qualifiedName: 'calculateBilling', parentQualifiedNamePath: [],
                label: 'function calculateBilling()', kind: 'function', language: 'typescript',
                span: { startLine: 1, endLine: 3 }, fileHash: hash, extractorVersion: 'fixture',
                symbolKey: 'billing-key', symbolInstanceId: 'billing-symbol',
            }],
        });
        const workspacePolicy = createSessionWorkspacePolicy({
            roots: [tempRoot], homeDirectory: os.homedir(), stateRoot: path.join(tempRoot, '.satori'),
        });
        const search = async (query: string, args: Record<string, unknown> = {}) => {
            const response = await coordinator!.attempt({ path: tempRoot, query, ...args }, 0, undefined, workspacePolicy);
            assert.equal(response.isError, undefined);
            const diagnostics = response.meta?.searchDiagnostics as { routeKind?: string } | undefined;
            return { envelope: JSON.parse(response.content[0]!.text), route: diagnostics?.routeKind };
        };
        const literalFlags = { flags: { literal_occurrences: true } };

        await t.test('lexical search suppresses a deleted source named by comparison without Git', async () => {
            const before = await search('calculateBilling');
            assert.equal(before.envelope.results[0]?.target.file, sourceFile);
            fs.unlinkSync(sourcePath);
            try {
                comparison = 'full_source_comparison';
                nonGitChanges = [sourceFile];
                const deleted = await search('calculateBilling');
                assert.ok(!deleted.envelope.results.some((hit: { target: { file: string } }) => hit.target.file === sourceFile));
            } finally {
                fs.writeFileSync(sourcePath, sourceText);
                comparison = undefined;
                nonGitChanges = undefined;
            }
        });

        await t.test('literal coverage tracks only in-scope unpublished changes and records successful reads', async () => {
            const query = 'must:required "Literal receipt marker"';
            changedFiles = new Set([sourceFile, 'ignored.ts', 'docs/unindexed.md']);
            fs.writeFileSync(sourcePath, '// modified after publication\n' + sourceText);
            lifecycle.length = 0;
            const current = await search(query, literalFlags);
            assert.deepEqual(lifecycle, [`touch:${tempRoot}`, 'seed']);
            assert.equal(current.route, 'literal');
            assert.equal(current.envelope.hints.literalCoverage.status, 'complete');
            assert.equal(current.envelope.results[0].literalEvidence.sourceAuthority, 'current_source_text');

            const unindexed = 'src/unindexed.ts';
            fs.writeFileSync(path.join(tempRoot, unindexed), sourceText);
            changedFiles.add('src\\unindexed.ts');
            const partial = (await search(query, literalFlags)).envelope;
            assert.equal(partial.hints.literalCoverage.status, 'partial');
            assert.equal(partial.hints.literalCoverage.inspectionStatus, 'partial');
            assert.equal(partial.results.length, 2);
            assert.deepEqual(partial.results.map((hit: { target: { file: string } }) => hit.target.file).sort(),
                [sourceFile, unindexed].sort());
            assert.ok(partial.results.every((hit: { literalEvidence: { sourceAuthority: string } }) =>
                hit.literalEvidence.sourceAuthority === 'current_source_text'));
            const restricted = (await search(`path:${sourceFile} ${query}`, literalFlags)).envelope;
            assert.equal(restricted.hints.literalCoverage.status, 'complete');

            fs.unlinkSync(path.join(tempRoot, unindexed));
            try {
                const deleted = (await search(query, literalFlags)).envelope;
                assert.deepEqual(deleted.results.map((hit: { target: { file: string } }) => hit.target.file), [sourceFile]);
            } finally {
                fs.writeFileSync(path.join(tempRoot, unindexed), sourceText);
            }
            fs.writeFileSync(sourcePath, sourceText);
            changedFiles = new Set();
        });

        await t.test('literal inspection distinguishes scanned edits from unknown changes and preserves warnings', async () => {
            const query = '"Literal receipt marker"';
            const warm = await search(query);
            try {
                changedFiles = new Set([sourceFile]);
                comparison = 'exact_source_comparison';
                const cold = await search(query);
                assert.ok(cold.envelope.warnings.some((warning: { code: string }) => warning.code === 'SOURCE_CHANGES_PENDING'));
                assert.deepEqual(cold.envelope.hints.literalCoverage, warm.envelope.hints.literalCoverage);
                changedFiles.add('src/unindexed.ts');
                assert.equal((await search(query)).envelope.hints.literalCoverage.inspectionStatus, 'partial');
                comparison = 'full_source_comparison';
                changedFiles.clear();
                // Lever 1 #3: the freshness warning is preserved, but the
                // scan inspected every published path, so inspection stays
                // complete (unknown *unpublished* dirty files above still
                // force partial via unscannedDirtyFile).
                const unknown = (await search(query)).envelope;
                assert.ok(unknown.warnings.some((warning: { code: string }) => warning.code === 'SOURCE_CHANGES_PENDING'));
                assert.equal(unknown.hints.literalCoverage.inspectionStatus, 'complete');
            } finally {
                changedFiles.clear();
                comparison = undefined;
            }
        });

        await t.test('a complete diagnostic miss falls through while a quoted miss stays literal', async () => {
            const query = 'Authentication token is invalid';
            const callsBefore = servedCollections.length;
            const miss = await coordinator!.attempt({ path: tempRoot, query, ...literalFlags }, 0, undefined, workspacePolicy, true);
            assert.equal(miss, undefined);
            assert.equal(servedCollections.length, callsBefore);
            const diagnostic = await search(query, literalFlags);
            assert.notEqual(diagnostic.route, 'literal');
            assert.ok(servedCollections.length > callsBefore);
            assert.equal(diagnostic.envelope.results[0]?.target.file, sourceFile);
            const callsAfter = servedCollections.length;

            const explicit = await search(`"${query}"`, literalFlags);
            assert.equal(explicit.route, 'literal');
            assert.equal(explicit.envelope.hints.literalCoverage.status, 'complete');
            assert.deepEqual(explicit.envelope.results, []);
            assert.equal(servedCollections.length, callsAfter);
        });

        await t.test('hydrateExact false disables inline source on ordinary and exact registry routes', async () => {
            const flags = { source_excerpts: true };
            const ordinary = 'how is billing calculated for invoices';
            const control = await search(ordinary, { flags });
            assert.ok(control.envelope.results[0]?.sourceExcerpt, JSON.stringify(control));
            const callsBefore = servedCollections.length;
            const disabled = await search(ordinary, { flags, hydrateExact: false });
            assert.ok(servedCollections.length > callsBefore);
            assert.equal(disabled.envelope.results[0]?.target.symbolId, 'billing-symbol');
            assert.equal(disabled.envelope.results[0]?.sourceExcerpt, undefined);
            const callsAfter = servedCollections.length;
            const exact = await search('calculateBilling', { flags, hydrateExact: false });
            assert.equal(servedCollections.length, callsAfter);
            assert.equal(exact.envelope.results[0]?.target.symbolId, 'billing-symbol');
            assert.equal(exact.envelope.results[0]?.sourceExcerpt, undefined);
            assert.equal(exact.envelope.hydratedExactSource, undefined);
        });

        await t.test('capture publishes the accepted retry and the exact fast path once each', async () => {
            const captureDir = path.join(tempRoot, 'eval-capture');
            const originalDir = process.env.SATORI_EVAL_CAPTURE_DIR;
            const originalForce = process.env.SATORI_EVAL_FORCE_RERANK;
            process.env.SATORI_EVAL_CAPTURE_DIR = captureDir;
            delete process.env.SATORI_EVAL_FORCE_RERANK;
            try {
                admissionChecks = 0;
                rejectFinalAdmission = true;
                const ordinary = await search('how is billing calculated for invoices', { debugMode: 'full', hydrateExact: false });
                assert.ok(admissionChecks > 2, 'the ordinary search must retry after the authority check');
                const [ordinaryFile, ...otherFiles] = fs.readdirSync(captureDir);
                assert.deepEqual(otherFiles, []);
                const ordinaryRecord = JSON.parse(fs.readFileSync(path.join(captureDir, ordinaryFile!), 'utf8'));
                assert.equal(ordinaryRecord.request.publicationId, publicationN1.id);
                assert.equal(ordinaryRecord.terminalPath, undefined);
                assert.equal(ordinaryRecord.disclosed.results[0].symbolId, ordinary.envelope.results[0].target.symbolId);

                rejectFinalAdmission = false;
                const callsBefore = servedCollections.length;
                const exact = await search('calculateBilling', { debugMode: 'full', hydrateExact: false });
                assert.equal(servedCollections.length, callsBefore);
                const exactFiles = fs.readdirSync(captureDir).filter(file => file !== ordinaryFile);
                assert.equal(exactFiles.length, 1);
                const exactRecord = JSON.parse(fs.readFileSync(path.join(captureDir, exactFiles[0]!), 'utf8'));
                assert.equal(exactRecord.terminalPath, 'exact_fast_path');
                assert.equal(exactRecord.request.publicationId, publicationN1.id);
                assert.equal(exactRecord.disclosed.results[0].symbolId, exact.envelope.results[0].target.symbolId);
            } finally {
                rejectFinalAdmission = false;
                if (originalDir === undefined) delete process.env.SATORI_EVAL_CAPTURE_DIR;
                else process.env.SATORI_EVAL_CAPTURE_DIR = originalDir;
                if (originalForce === undefined) delete process.env.SATORI_EVAL_FORCE_RERANK;
                else process.env.SATORI_EVAL_FORCE_RERANK = originalForce;
            }
        });
    } finally {
        coordinator?.releaseContinuationOwnership();
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }
});

test('coordinator substring route: persisted validUtf8 witness eliminates cold on request #1 and stays warm', async t => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-lit-coord-'));
    let coordinator: SearchRequestCoordinator | undefined;
    try {
        const contents: Record<string, string> = {
            'src/hit.ts': 'export const lateRegistryFast = 1;\n',
            'src/miss1.ts': 'export const fillerOne = 1;\n',
            'src/miss2.ts': 'export const fillerTwo = 2;\n',
            'src/miss3.ts': 'export const fillerThree = 3;\n',
        };
        const manifestFiles: Array<{ path: string; hash: string; language: string }> = [];
        const publishedHashes = new Map<string, string>();
        // Capture signatures aged >2s past the files' own timestamps, as the
        // indexing pipeline records them (buildCapturedSourceStatSignature).
        // The warm scan below mocks Date forward so the aged-current check
        // passes deterministically without sleeping past the racy margin:
        // freshly written files cannot be backdated (ctime is not settable).
        const sourceStats = new Map<string, { size: number; mtimeMs: number; ctimeMs: number; observedAtMs: number }>();
        for (const [rel, content] of Object.entries(contents)) {
            const abs = path.join(tempRoot, rel);
            fs.mkdirSync(path.dirname(abs), { recursive: true });
            fs.writeFileSync(abs, content, 'utf8');
            const fileHash = createHash('sha256').update(content).digest('hex');
            manifestFiles.push({ path: rel, hash: fileHash, language: 'typescript' });
            publishedHashes.set(rel, fileHash);
            const st = fs.lstatSync(abs);
            sourceStats.set(rel, {
                size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs,
                observedAtMs: Math.max(st.mtimeMs, st.ctimeMs) + 5_000,
            });
        }
        const publication = publicationRef(tempRoot, 'publication-lit', 'col_gen_lit', 'pol-lit', 4);
        const registry = buildSymbolRegistry({
            manifest: {
                schemaVersion: SYMBOL_REGISTRY_SCHEMA_VERSION, normalizedRootPath: tempRoot,
                rootFingerprint: 'fixture', indexPolicyHash: 'pol-lit', languageRouterVersion: 'fixture',
                extractorVersion: 'fixture', relationshipVersion: 'relationship-v1',
                builtAt: '2026-08-15T00:00:00Z',
                files: manifestFiles.map(file => ({ ...file, symbolCount: 0, definitionStatus: 'definitions_present' })),
            },
            symbols: [],
        });
        // Real dictionary resolution over a real postings buffer; only the
        // lease-to-address plumbing of Context is stubbed by the collaborator.
        // Every fixture file is valid UTF-8 with a persisted witness, so the
        // very first (cold) request must already eliminate proven misses.
        const buffer = buildIdentifierPostingsBuffer(manifestFiles.map(file => ({
            path: file.path, hash: file.hash,
            tokens: extractWholeFileIdentifierTokens(fs.readFileSync(path.join(tempRoot, file.path)).toString('utf8')),
            validUtf8: true,
        })));
        assert.ok(buffer);
        const parsed = parseIdentifierPostingsBuffer(buffer);
        assert.equal(parsed.status, 'ok');
        let resolverCalls = 0;
        const resolverPhrases: string[][] = [];
        let semanticCalls = 0;

        const capabilities = new CapabilityResolver({
            name: 'test', version: '1.0.0', stateRoot: tempRoot, executionProfile: 'connected',
            networkPolicy: { kind: 'local-only' }, vectorStoreProvider: 'Native',
            encoderProvider: 'VoyageAI', encoderModel: 'voyage-4-large',
            rankerModel: undefined,
        } as any);
        const support = new SearchQuerySupport({
            normalizeSearchPath: (value) => value,
            hasPathSegment: () => false,
            isGeneratedPath: () => false,
            isTestPath: () => false,
            isFixturePath: () => false,
            isDocPath: () => false,
            getContextActiveIgnorePatterns: () => [],
            getContextTrackedRelativePaths: () => [],
            classifyPathCategory: () => 'core',
            shouldIncludeCategoryInScope: () => true,
            capabilities,
            runtimeFingerprint: { schemaVersion: 'hybrid-v1' } as any,
            reranker: null,
            gitignoreForceReloadEveryN: 1000,
        });
        const toolResponseBuilders = new ToolResponseBuilders({
            buildManageIndexRecommendedAction: () => ({ action: 'none', label: '' } as any),
            buildCreateHint: () => ({ tool: 'manage_index', args: { action: 'create', path: tempRoot } }),
            buildReindexHint: () => ({ tool: 'manage_index', args: { action: 'reindex', path: tempRoot } }),
            buildSyncHint: () => ({ tool: 'manage_index', args: { action: 'sync', path: tempRoot } }),
            buildStatusHint: () => ({ tool: 'manage_index', args: { action: 'status', path: tempRoot } }),
            buildStaleLocalMessage: () => '',
            buildIndexingMetadata: () => ({ formatVersion: 'test' } as any),
            buildCompatibilityDiagnostics: () => ({ status: 'valid' } as any),
            buildRuntimeMismatchHint: () => ({ tool: 'manage_index', args: { action: 'status', path: tempRoot } }),
            isRuntimeFingerprintMismatch: () => false,
            summarizeFingerprint: () => 'fp',
        } as any);
        const ready = {
            state: 'ready' as const,
            root: { path: tempRoot, info: { status: 'indexed' as const } },
            proofDebugHint: undefined,
            publication,
            navigationStatus: 'valid' as const,
        };
        coordinator = new SearchRequestCoordinator({
            readiness: {
                touchWatchedCodebaseBestEffort: async () => {},
                assessReadFreshness: async () => ({
                    mode: 'read_only',
                    checkedAt: new Date().toISOString(),
                    thresholdMs: 0,
                    sourceFreshness: { state: 'verified', reason: 'watcher_continuity' },
                }),
                prepareTrackedRootReadWithObservation: async (): Promise<any> => ready,
                loadRegistryValidatedRelationshipNavigation: async () => ({ relationshipReady: false }),
                getWatcherObservation: () => ({ coverage: 'ready', available: true, snapshot: 'watch' } as any),
                getChangedFilesForCodebase: () => ({ available: true, files: new Set() }),
                getTrackedRootReadiness: () => ({} as any),
                isPartialIndexNavigationUnavailable: () => false,
                getIndexingOperationForReadiness: () => undefined,
                probeLocalSearchCollectionState: async (_root, collectionName) => ({ state: 'ready', collectionName }),
            },
            hints: {
                stringifyToolJson: (p) => JSON.stringify(p),
                getToolResponseBuilders: () => toolResponseBuilders,
                getSearchNavigationHelpers: () => ({
                    now: () => Date.now(),
                    sanitizeIndexedRelativeFilePath: (f: string) => f,
                    isCallGraphLanguageSupported: () => false,
                    getOutlineStatusForLanguage: () => 'valid' as any,
                }),
                buildGeneratedArtifactsVerificationHint: () => undefined,
                buildChangedCodeDebug: async () => undefined,
                withProofDebugHint: (p) => p,
                buildSyncHint: () => ({ tool: 'manage_index', args: { action: 'sync', path: tempRoot } }),
                buildStaleLocalMessage: () => '',
                buildRelationshipBackedCallGraph: async () => null,
                buildManageIndexRecommendedAction: () => ({ action: 'none', label: '' } as any),
                buildCreateHint: () => ({ tool: 'manage_index', args: { action: 'create', path: tempRoot } }),
                sanitizeIndexedRelativeFilePath: (f) => f,
            },
            preparedRead: {
                isPublishedSource: () => true,
                getPublicationSourceHashes: () => publishedHashes,
                getPublicationSourceStats: () => sourceStats,
                resolvePublicationIdentifierSubstringCandidates: async (_publication, phrases) => {
                    resolverCalls += 1;
                    resolverPhrases.push([...phrases]);
                    return parsed.index.resolveLiteralSubstringCandidates(phrases, publishedHashes);
                },
                loadPreparedNavigationManifest: async () => ({
                    status: 'ok', registry, rootPath: tempRoot, manifestHash: 'fixture-manifest',
                    registryManifestHash: 'fixture-manifest', warnings: [],
                }),
                getPreparedAuthorityObservation: () => 'obs-lit',
                getPublicationNavigationAddress: (pub) => ({
                    publicationId: pub.id,
                    navigationRoot: path.join(tempRoot, '.navigation', pub.id),
                }),
                seedPreparedRead: () => {},
                evictPreparedRead: () => {},
                loadPreparedNavigationAdjacency: async (): Promise<any> => ({ status: 'unavailable', reason: 'unsupported', rootPath: tempRoot }),
                getCachedPreparedRead: async (): Promise<any> => ({ status: 'miss', reason: 'cold_initial' }),
                acquirePublicationLease: () => ({ ...publication, release: () => undefined }) satisfies PublicationLease,
                isPublicationLeaseAdmitted: async () => true,
                isPublicationAdmitted: async () => true,
                getPublicationNavigationStatus: async () => 'valid',
            },
            freshness: {
                inspectSourceFreshnessCheckpoint: async () => ({} as any),
                compareAllSourceToFreshnessCheckpoint: async () => ({ status: 'matches', changedFiles: [] } as any),
                compareSourceObservationToFreshnessCheckpoint: async () => ({ status: 'matches', changedFiles: [] } as any),
                compareSourcePathsToFreshnessCheckpoint: async () => ({ status: 'matches', changedFiles: [] } as any),
            },
            environment: {
                now: () => Date.now(),
                getCapabilities: () => capabilities,
                getReadFileMaxBytes: () => 100000,
                parseIndexedAtMs: () => Date.now(),
                getEmbeddingProviderName: () => 'test-encoder',
                semanticSearch: async () => { semanticCalls += 1; return []; },
                semanticSearchInPublication: async () => { semanticCalls += 1; return []; },
            },
        }, support, null, new SearchContinuationCoordinator());

        const workspacePolicy = createSessionWorkspacePolicy({
            roots: [tempRoot], homeDirectory: os.homedir(), stateRoot: path.join(tempRoot, '.satori'),
        });
        const search = async (query: string) => {
            const response = await coordinator!.attempt(
                { path: tempRoot, query, flags: { literal_occurrences: true } }, 0, undefined, workspacePolicy);
            assert.equal(response.isError, undefined, JSON.stringify(response.content?.[0]?.text));
            const envelope = JSON.parse(response.content[0]!.text);
            const route = (response.meta?.searchDiagnostics as { routeKind?: string } | undefined)?.routeKind;
            return { envelope, route };
        };
        const resultFiles = (envelope: any) => (envelope.results ?? []).map((r: any) => r.file ?? r.target?.file);

        // Aged-stat checks compare against Date.now(); mock it forward before
        // the first request so cold elimination is deterministic (no sleeps).
        t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 10_000 });
        const first = await search('"RegistryFast"');
        assert.equal(first.route, 'literal');
        assert.equal(first.envelope.hints.literalCoverage.status, 'complete');
        assert.equal(first.envelope.hints.literalCoverage.eligibleFiles, 4);
        assert.equal(resolverCalls, 1, 'cold request resolves via the persisted validUtf8 witness');
        assert.deepEqual(resolverPhrases, [['RegistryFast']]);
        assert.deepEqual(resultFiles(first.envelope), ['src/hit.ts']);
        assert.equal(first.envelope.hints.literalCoverage.bytesBudgeted,
            Buffer.byteLength(contents['src/hit.ts']),
            'cold request reads only the candidate file, never proven misses');

        const second = await search('must:RegistryFast "RegistryFast"');
        assert.equal(second.route, 'literal');
        assert.equal(resolverCalls, 2, 'warm request resolves candidates exactly once more');
        assert.deepEqual(resolverPhrases, [['RegistryFast'], ['RegistryFast']]);
        assert.deepEqual(resultFiles(second.envelope), resultFiles(first.envelope));
        assert.equal(second.envelope.hints.literalCoverage.status, 'complete');
        assert.equal(second.envelope.hints.literalCoverage.inspectedFiles,
            first.envelope.hints.literalCoverage.inspectedFiles);
        assert.equal(second.envelope.hints.literalCoverage.bytesBudgeted,
            first.envelope.hints.literalCoverage.bytesBudgeted,
            'warm request eliminates the same misses without reading them');

        // Generalized phrase: a suffix run plus trailing punctuation never
        // resolved through identifier postings before. It must take the
        // same cold budget-safe path and return the same hit.
        const third = await search('"lateRegistryFast ="');
        assert.equal(third.route, 'literal');
        assert.equal(resolverCalls, 3);
        assert.deepEqual(resolverPhrases[2], ['lateRegistryFast =']);
        assert.deepEqual(resultFiles(third.envelope), ['src/hit.ts']);
        assert.equal(third.envelope.hints.literalCoverage.status, 'complete');
        assert.equal(third.envelope.hints.literalCoverage.bytesBudgeted,
            Buffer.byteLength(contents['src/hit.ts']));
        assert.equal(semanticCalls, 0, 'literal route never falls through to semantic search');
    } finally {
        coordinator?.releaseContinuationOwnership();
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }
});
