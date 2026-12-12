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
import { buildSymbolRegistry, SYMBOL_REGISTRY_SCHEMA_VERSION, type PublicationLease, type PublicationRef, type SymbolRegistry } from '@satori-code/core';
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
            vectorStoreProvider: 'LanceDB',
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
            vectorStoreProvider: 'LanceDB',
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
                assessReadFreshness: async () => ({
                    mode: 'read_only',
                    checkedAt: new Date().toISOString(),
                    thresholdMs: 0,
                    sourceFreshness: comparison ? { state: 'changed', reason: comparison }
                        : { state: 'verified', reason: 'watcher_continuity' },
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
                            operation: { action: 'sync' as const, generation: 11, phase: 'writing' },
                            searchableGenerationAvailable: true,
                            searchableRead: ready,
                        }
                        : ready;
                },
                loadRegistryValidatedRelationshipNavigation: async () => ({ relationshipReady: false }),
                getWatcherObservation: () => ({ coverage: 'ready', available: true, snapshot: 'watch' } as any),
                getChangedFilesForCodebase: () => ({ available: true, files: changedFiles }),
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
            assert.equal(partial.results.length, 1);
            const restricted = (await search(`path:${sourceFile} ${query}`, literalFlags)).envelope;
            assert.equal(restricted.hints.literalCoverage.status, 'complete');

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
                assert.equal((await search(query)).envelope.hints.literalCoverage.inspectionStatus, 'partial');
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
    } finally {
        coordinator?.releaseContinuationOwnership();
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }
});
