import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import {
    computeIndexPolicyControlSignature,
    createIndexMutationPort,
    createSourceFreshnessPort,
    FileSynchronizer,
    IndexPolicyPublicationError,
    observeIndexPolicyInputs,
    SynchronizerCheckpointPublicationError,
} from "@zokizuan/satori-core";
import type {
    CanonicalPublicationBinding,
    IndexMutationPort,
    IndexMutationPortDependencies,
    IndexPolicyPublicationReceipt,
    SourceFreshnessPort,
    SourceFreshnessPortDependencies,
} from "@zokizuan/satori-core";
import { ManageIndexingHandlers } from "./manage-indexing-handlers.js";
import type {
    IndexFingerprint,
    IndexOperationPhase,
    IndexOperationReceipt,
} from "../config.js";
import {
    MutationLeaseCoordinator,
    type RootMutationLease,
} from "./mutation-lease.js";
import type {
    CandidateWatcherPolicy,
    FullIndexSourceHandoffBarrierInput,
    FullIndexSourceHandoffInput,
    WatcherBootstrapCapture,
} from "./sync.js";

function unimplementedPortOp(): never {
    throw new Error("Unexpected port operation invoked by the test host.");
}

function testIndexMutationPort(overrides: object = {}): IndexMutationPort {
    return createIndexMutationPort({
        checkCollectionLimit: () => unimplementedPortOp(),
        deleteCollectionWithVerification: () => unimplementedPortOp(),
        prepareIndexCollection: () => unimplementedPortOp(),
        discardPreparedIndexCollection: () => unimplementedPortOp(),
        proveVectorGeneration: () => unimplementedPortOp(),
        proveIndexedGeneration: () => unimplementedPortOp(),
        repairIndex: () => unimplementedPortOp(),
        captureDurableIndexAuthority: () => unimplementedPortOp(),
        restoreDurableIndexAuthority: () => unimplementedPortOp(),
        publishCompletedIndexMarker: () => unimplementedPortOp(),
        publishNavigationCandidate: () => unimplementedPortOp(),
        discardNavigationCandidate: () => unimplementedPortOp(),
        resolveIndexPolicyForReindex: () => unimplementedPortOp(),
        resolveIndexPolicyForCodebase: () => unimplementedPortOp(),
        describeEmbeddingProvider: () => unimplementedPortOp(),
        indexCodebase: () => unimplementedPortOp(),
        isObservedIndexPolicyControlSignatureCurrent: () => unimplementedPortOp(),
        publishResolvedIndexPolicy: () => unimplementedPortOp(),
        registerSynchronizer: () => unimplementedPortOp(),
        indexCompletionMarkersEqual: () => unimplementedPortOp(),
        ...overrides,
    } as unknown as IndexMutationPortDependencies);
}

function testSourceFreshnessPort(overrides: object = {}): SourceFreshnessPort {
    return createSourceFreshnessPort({
        inspectSourceFreshnessCheckpoint: () => unimplementedPortOp(),
        compareSourceObservationToFreshnessCheckpoint: () => unimplementedPortOp(),
        compareAllSourceToFreshnessCheckpoint: () => unimplementedPortOp(),
        getRegisteredSourceFreshnessCheckpointObservation: () => unimplementedPortOp(),
        ...overrides,
    } as unknown as SourceFreshnessPortDependencies);
}

const RUNTIME_FINGERPRINT: IndexFingerprint = {
    embeddingProvider: "VoyageAI",
    embeddingModel: "voyage-code-3",
    embeddingDimension: 1024,
    embeddingArtifactDigest: null,
    embeddingNormalizationPolicy: "provider_output_v1",
    vectorStoreProvider: "Milvus",
    schemaVersion: "hybrid_v3",
    parserVersion: "parser-v1",
    extractorVersion: "extractor-v1",
    relationshipVersion: "relationships-v1",
    embeddingProjectionVersion: "embedding-projection-v1",
    lexicalProjectionVersion: "lexical-projection-v1",
};

const DEFAULT_INDEX_SOURCE = "export const value = 1;\n";

type PublishedPolicyBinding = {
    collectionName: string;
    navigation:
        | { status: 'not_bound' }
        | { status: 'sealed'; generationId: string; sealHash: string };
    publication?: CanonicalPublicationBinding;
};

function sourceHashes(sources: Readonly<Record<string, string>>): ReadonlyMap<string, string> {
    return new Map(Object.entries(sources).map(([relativePath, content]) => [
        relativePath,
        crypto.createHash("sha256").update(content).digest("hex"),
    ]));
}

function completedIndexResult(
    sources: Readonly<Record<string, string>> = { "index.ts": DEFAULT_INDEX_SOURCE },
    options: { totalChunks?: number } = {},
) {
    return {
        indexedFiles: Object.keys(sources).length,
        totalChunks: options.totalChunks ?? Object.keys(sources).length,
        status: "completed" as const,
        indexedFileHashes: sourceHashes(sources),
    };
}

function partialIndexResult(totalChunks: number) {
    return {
        indexedFiles: 1,
        totalChunks,
        status: "limit_reached" as const,
        indexedFileHashes: sourceHashes({ "index.ts": DEFAULT_INDEX_SOURCE }),
    };
}

function buildMarker(codebasePath: string, overrides: Record<string, unknown> = {}) {
    return {
        kind: 'satori_index_completion_v3' as const,
        codebasePath,
        fingerprint: RUNTIME_FINGERPRINT,
        indexedFiles: 3,
        totalChunks: 9,
        completedAt: new Date(0).toISOString(),
        runId: 'test-run',
        indexPolicyHash: 'a'.repeat(64),
        indexStatus: 'completed' as const,
        navigation: { status: 'not_bound' as const },
        ...overrides,
    };
}

const REPAIR_PROOF = {
    collection: { status: "matched", basis: "selected_snapshot_collection" },
    snapshot: { status: "matched", basis: "verified_snapshot_fingerprint" },
    marker: { status: "missing", basis: "completion_marker_missing" },
    fingerprint: { status: "matched", basis: "verified_snapshot_fingerprint" },
    payload: { status: "matched", expectedCount: 2, observedCount: 2, missingCount: 0 },
    staleRemoteChunks: { status: "matched", extraCount: 0 },
    navigation: { status: "matched", basis: "navigation_sidecars_rebuilt" },
} as const;

type StartBackgroundIndexing = {
    startBackgroundIndexing(
        codebasePath: string,
        forceReindex: boolean,
        writeCollectionName?: string,
        mutationLease?: RootMutationLease,
        previousIndexedInfo?: Record<string, unknown>,
        policyUpdate?: { customExtensions?: string[]; customIgnorePatterns?: string[] },
    ): Promise<void>;
};

function withTempRepo<T>(fn: (repoPath: string) => Promise<T>): Promise<T> {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "satori-mcp-manage-indexing-"));
    const repoPath = path.join(tempDir, "repo");
    fs.mkdirSync(repoPath, { recursive: true });
    fs.writeFileSync(path.join(repoPath, "index.ts"), DEFAULT_INDEX_SOURCE);
    return fn(repoPath).finally(async () => {
        await FileSynchronizer.deleteSnapshot(repoPath);
        fs.rmSync(tempDir, { recursive: true, force: true });
    });
}

function resolveCollectionName(codebasePath: string): string {
    const digest = crypto.createHash("md5").update(path.resolve(codebasePath)).digest("hex").slice(0, 8);
    return `hybrid_code_chunks_${digest}`;
}

type RepairResult = {
    status: "ok" | "blocked" | "requires_reindex";
    reason?: "needs_create" | "requires_reindex" | "repair_proof_limit";
    message: string;
    missingCount?: number;
    warnings?: string[];
    indexedFiles?: number;
    totalChunks?: number;
    trackedRelativePaths?: string[];
    collectionName?: string;
    activatedGeneration?: {
        collectionName: string;
        markerRunId: string;
        sourceCheckpointDocumentDigest: string;
        relationshipVersion: string;
        navigation: {
            generationId: string;
            sealHash: string;
            symbolRegistryManifestHash: string;
            relationshipManifestHash: string;
        };
    };
    proof?: Record<string, { status: string; [key: string]: unknown }>;
};

type RepairOptionsLike = {
    onProofUpdate?: (proof: Record<string, { status: string; [key: string]: unknown }>) => void;
    assertMutationCurrent?: () => void;
    publishMutation?: (publish: () => void) => void;
    publicationAuthority?: {
        ownerId: string;
        generation: number;
        operationId: string;
    };
};

function provenRepairGeneration(
    collectionName = "repair-collection",
    indexedFiles = 1,
    totalChunks = 2,
) {
    return {
        collectionName,
        marker: {
            runId: "repair-marker",
            indexedFiles,
            totalChunks,
        },
        exactPayloadCount: totalChunks,
        navigation: {
            generationId: "repair-navigation",
            navigationSealHash: "a".repeat(64),
            symbolRegistryManifestHash: "symmanifest_00000000000000000000000000000000",
            relationshipManifestHash: "b".repeat(64),
        },
    };
}

function createRepairReceiptHarness(
    repoPath: string,
    options: {
        withLease?: boolean;
        failAcceptedSave?: boolean;
        repairIndex?: (repairOptions?: RepairOptionsLike) => Promise<RepairResult>;
        touchWatchedCodebase?: () => Promise<void>;
        proveIndexedGeneration?: () => Promise<ReturnType<typeof provenRepairGeneration> | null>;
        inspectSourceFreshnessCheckpoint?: () => Promise<{
            status: "valid" | "missing" | "corrupt";
            documentDigest?: string;
        }>;
    } = {},
) {
    const events: string[] = [];
    const persisted: Array<{ phase: IndexOperationPhase; indexed: boolean }> = [];
    let receipt: IndexOperationReceipt | undefined;
    let indexed = false;
    let compatibilitySaveCalls = 0;
    let repairCalls = 0;
    let failedAcceptedSave = false;
    const coordinator = options.withLease === false
        ? undefined
        : new MutationLeaseCoordinator({
            stateDir: path.join(path.dirname(repoPath), "repair-receipt-leases"),
            ownerId: "repair-receipt-owner",
        });

    const handler = new ManageIndexingHandlers({
        indexMutationPort: testIndexMutationPort({
            repairIndex: async (_codebasePath: string, repairOptions?: RepairOptionsLike) => {
                repairCalls += 1;
                events.push("repair");
                return options.repairIndex
                    ? options.repairIndex(repairOptions)
                    : {
                        status: "ok" as const,
                        message: "repaired",
                        indexedFiles: 1,
                        totalChunks: 2,
                        warnings: [],
                        trackedRelativePaths: ["src/repaired.ts"],
                        collectionName: "repair-collection",
                        proof: REPAIR_PROOF,
                    };
            },
            proveIndexedGeneration: options.proveIndexedGeneration
                ?? (async () => provenRepairGeneration()),
        }),
        sourceFreshnessPort: testSourceFreshnessPort({
            inspectSourceFreshnessCheckpoint: options.inspectSourceFreshnessCheckpoint
                ?? (async () => ({
                    status: "valid" as const,
                    documentDigest: "c".repeat(64),
                })),
        }),
        snapshotManager: {
            startOperation: (lease: RootMutationLease) => {
                events.push("start:accepted");
                receipt = {
                    id: lease.operationId,
                    action: lease.action,
                    canonicalRoot: lease.canonicalRoot,
                    generation: lease.generation,
                    acceptedAt: lease.acquiredAt,
                    phase: "accepted",
                    lastDurableTransitionAt: lease.acquiredAt,
                    runtimeFingerprint: RUNTIME_FINGERPRINT,
                    writer: {
                        ownerId: lease.ownerId,
                        pid: lease.pid,
                        satoriVersion: "test",
                    },
                };
                return receipt;
            },
            transitionOperation: (_lease: RootMutationLease, phase: IndexOperationPhase) => {
                assert.ok(receipt);
                events.push(`transition:${phase}`);
                receipt = {
                    ...receipt,
                    phase,
                    lastDurableTransitionAt: new Date().toISOString(),
                };
                return receipt;
            },
            saveCodebaseSnapshot: () => {
                assert.ok(receipt);
                events.push(`save:${receipt.phase}`);
                if (options.failAcceptedSave && receipt.phase === "accepted" && !failedAcceptedSave) {
                    failedAcceptedSave = true;
                    return false;
                }
                persisted.push({ phase: receipt.phase, indexed });
                return true;
            },
            setCodebaseIndexed: () => {
                events.push("set:indexed");
                indexed = true;
            },
            setCodebaseIndexManifest: () => events.push("set:manifest"),
        },
        syncManager: {},
        runtimeFingerprint: RUNTIME_FINGERPRINT,
        manageResponse: (action: string, responsePath: string, status: string, message: string, responseOptions?: Record<string, unknown>) => ({
            content: [{ type: "text", text: JSON.stringify({ action, path: responsePath, status, message, ...responseOptions }) }],
        }),
        buildRuntimeOwnerConflictResponseIfBlocked: async () => null,
        recoverStaleIndexingStateIfNeeded: async () => {
            events.push("recover-stale-indexing");
        },
        getSnapshotIndexingCodebases: () => [],
        getSnapshotCodebaseInfo: () => ({
            status: "indexed",
            collectionName: "repair-collection",
            indexFingerprint: RUNTIME_FINGERPRINT,
            fingerprintSource: "verified",
        }),
        buildManageActionBlockedMessage: () => "blocked",
        buildCreateHint: (codebasePath: string) => ({ tool: "manage_index", args: { action: "create", path: codebasePath } }),
        buildReindexHint: (codebasePath: string) => ({ tool: "manage_index", args: { action: "reindex", path: codebasePath } }),
        buildStatusHint: (codebasePath: string) => ({ tool: "manage_index", args: { action: "status", path: codebasePath } }),
        getManageRetryAfterMs: () => 2000,
        buildIndexingMetadata: () => undefined,
        buildManageRequiresReindexHints: () => ({}),
        manageVectorBackendResponse: (
            action: string,
            responsePath: string,
            diagnostic: { code: string; message: string },
            _humanText?: string,
            operation?: IndexOperationReceipt,
            repairProof?: Record<string, unknown>,
        ) => ({
            content: [{
                type: "text",
                text: JSON.stringify({
                    action,
                    path: responsePath,
                    status: "error",
                    code: diagnostic.code,
                    message: diagnostic.message,
                    operation,
                    repairProof,
                }),
            }],
        }),
        getContextTrackedRelativePaths: () => [],
        setIndexingStats: () => undefined,
        rebuildCallGraphForIndex: async () => events.push("rebuild:call-graph"),
        touchWatchedCodebase: options.touchWatchedCodebase
            ?? (async () => { events.push("touch:watch"); }),
        saveSnapshotIfSupported: () => {
            compatibilitySaveCalls += 1;
            events.push("save:compatibility");
        },
        mutationLeaseCoordinator: coordinator,
    } as unknown as ConstructorParameters<typeof ManageIndexingHandlers>[0]);

    return {
        coordinator,
        events,
        get compatibilitySaveCalls() {
            return compatibilitySaveCalls;
        },
        get persisted() {
            return persisted;
        },
        get repairCalls() {
            return repairCalls;
        },
        handler,
    };
}

function createFailedIndexingHarness(
    existingCollections: Set<string>,
    options: {
        mutationLeaseCoordinator?: MutationLeaseCoordinator;
        indexCodebase?: (
            codebasePath: string,
            progressCallback?: (progress: { phase: string; current: number; total: number; percentage: number }) => void,
            forceReindex?: boolean,
            mutationOptions?: {
                assertMutationCurrent?: () => void;
                publishMutation?: (publish: () => void) => void;
            },
        ) => Promise<{
            indexedFiles: number;
            totalChunks: number;
            status: "completed" | "limit_reached";
            indexedFileHashes: ReadonlyMap<string, string>;
        }>;
        beforeHasCollection?: (collectionName: string) => void;
        touchWatchedCodebase?: (
            codebasePath: string,
            candidatePolicy?: CandidateWatcherPolicy,
        ) => Promise<void>;
        captureWatcherBootstrap?: (
            codebasePath: string,
            candidatePolicyHash: string,
        ) => WatcherBootstrapCapture | undefined;
        beginFullIndexSourceHandoff?: (
            codebasePath: string,
            input: FullIndexSourceHandoffBarrierInput,
            mutationLease?: RootMutationLease,
        ) => void;
        rejectFullIndexSourceHandoff?: (
            codebasePath: string,
            input: FullIndexSourceHandoffBarrierInput,
            mutationLease?: RootMutationLease,
        ) => boolean;
        completeFullIndexSourceHandoff?: (
            codebasePath: string,
            input: FullIndexSourceHandoffInput,
            mutationLease?: RootMutationLease,
        ) => Promise<boolean>;
        restoreActiveWatcherPolicy?: (
            codebasePath: string,
            candidatePolicyHash: string,
        ) => Promise<boolean>;
        unwatchCodebase?: (codebasePath: string) => Promise<void>;
        rebuildCallGraphForIndex?: () => Promise<void>;
        publishNavigationCandidate?: (candidate: { generationId: string }) => Promise<void>;
        pruneIndexedCollectionFamily?: (keepCollectionName: string) => Promise<string[]>;
        previousIndexedInfo?: Record<string, unknown>;
        initialCustomExtensions?: string[];
        initialCustomIgnorePatterns?: string[];
        failPolicyPublicationAfterCommit?: boolean;
        omitPolicyPublicationDocumentDigest?: boolean;
        policyPublicationDocumentDigest?: string;
        legacyRollback?: boolean;
        proveVectorGenerationError?: Error;
        recordCurrentIgnoreControlSignature?: (observedSignature?: string) => Promise<void>;
        captureOperationPhases?: boolean;
    } = {},
) {
    const droppedCollections: string[] = [];
    const failedSnapshots: Array<{ path: string; errorMessage: string; progress?: number }> = [];
    const indexingProgress: number[] = [];
    const publicationEvents: string[] = [];
    const authorityEvents: string[] = [];
    const clearedExpectedDocumentDigests: Array<string | undefined> = [];
    let publishedCustomExtensions = [...(options.initialCustomExtensions ?? [])];
    let publishedCustomIgnorePatterns = [...(options.initialCustomIgnorePatterns ?? [])];
    let standardPolicyResolutionCalls = 0;
    let reindexPolicyResolutionCalls = 0;
    let indexedSnapshots = 0;
    let registeredSynchronizers = 0;
    let completionMarkerClearCalls = 0;
    let publishedPolicyCollection: string | null = null;
    let publishedPolicyHash: string | null = null;
    let publishedPolicyControlSignature: string | null = null;
    let publishedPolicyDocumentDigest: string | null = null;
    let publishedPolicyBinding: PublishedPolicyBinding | null = null;
    let publishedMarker: ReturnType<typeof buildMarker> | null = null;
    let publishedMarkerCollection: string | null = null;
    let navigationPublished = false;
    let lifecycle: "indexing" | "indexed" = "indexing";
    let latestOperation: IndexOperationReceipt | undefined;
    const publishedSnapshots: Array<{ status: string; collectionName?: string }> = [];
    const resolvedPolicyObservations: Array<{
        policyHash: string;
        fileBasedIgnorePatterns: string[];
        controlSignature: string;
    }> = [];

    const vectorStore = {
        hasCollection: async (collectionName: string) => {
            options.beforeHasCollection?.(collectionName);
            return existingCollections.has(collectionName);
        },
        dropCollection: async (collectionName: string) => {
            droppedCollections.push(collectionName);
            existingCollections.delete(collectionName);
        },
    };

    const indexMutationPort = createIndexMutationPort({
        checkCollectionLimit: async () => true,
        deleteCollectionWithVerification: async (
            collectionName: string,
            deleteOptions?: { beforeDropAttempt?: () => void },
        ) => {
            if (!await vectorStore.hasCollection(collectionName)) {
                return { collectionName, attempts: 0, verifiedAbsent: true };
            }
            deleteOptions?.beforeDropAttempt?.();
            await vectorStore.dropCollection(collectionName);
            return { collectionName, attempts: 1, verifiedAbsent: true };
        },
        prepareIndexCollection: async (
            codebasePath: string,
            binding: { generation: number; operationId: string; collectionName: string },
            assertMutationCurrent?: () => void,
        ) => {
            assertMutationCurrent?.();
            existingCollections.add(binding.collectionName);
            return Object.freeze({
                canonicalRoot: path.resolve(codebasePath),
                collectionName: binding.collectionName,
                generation: binding.generation,
                operationId: binding.operationId,
            });
        },
        discardPreparedIndexCollection: () => undefined,
        indexCompletionMarkersEqual: (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right),
        resolveIndexPolicyForCodebase: async (_root: string, update: { customExtensions?: string[]; customIgnorePatterns?: string[] } = {}) => {
            standardPolicyResolutionCalls += 1;
            const observed = await observeIndexPolicyInputs(path.resolve(_root));
            const customIgnorePatterns = update.customIgnorePatterns ?? publishedCustomIgnorePatterns;
            const policy = {
                canonicalRoot: path.resolve(_root),
                profile: observed.profileConfig.profile,
                customExtensions: update.customExtensions ?? publishedCustomExtensions,
                customIgnorePatterns,
                supportedExtensions: ['.ts', ...(update.customExtensions ?? publishedCustomExtensions)],
                fileBasedIgnorePatterns: [...observed.fileBasedIgnorePatterns],
                effectiveIgnorePatterns: [...customIgnorePatterns, ...observed.fileBasedIgnorePatterns],
                policyHash: crypto.createHash('sha256').update(JSON.stringify({
                    update,
                    profile: observed.profileConfig.profile,
                    fileBasedIgnorePatterns: observed.fileBasedIgnorePatterns,
                })).digest('hex'),
                controlSignature: observed.controlSignature,
            };
            resolvedPolicyObservations.push({
                policyHash: policy.policyHash,
                fileBasedIgnorePatterns: [...policy.fileBasedIgnorePatterns],
                controlSignature: policy.controlSignature,
            });
            return policy;
        },
        resolveIndexPolicyForReindex: async (_root: string, update: { customExtensions?: string[]; customIgnorePatterns?: string[] } = {}) => {
            reindexPolicyResolutionCalls += 1;
            const observed = await observeIndexPolicyInputs(path.resolve(_root));
            const customIgnorePatterns = update.customIgnorePatterns ?? [];
            const policy = {
                canonicalRoot: path.resolve(_root),
                profile: observed.profileConfig.profile,
                customExtensions: update.customExtensions ?? [],
                customIgnorePatterns,
                supportedExtensions: ['.ts', ...(update.customExtensions ?? [])],
                fileBasedIgnorePatterns: [...observed.fileBasedIgnorePatterns],
                effectiveIgnorePatterns: [...customIgnorePatterns, ...observed.fileBasedIgnorePatterns],
                policyHash: crypto.createHash('sha256').update(JSON.stringify({
                    update,
                    profile: observed.profileConfig.profile,
                    fileBasedIgnorePatterns: observed.fileBasedIgnorePatterns,
                })).digest('hex'),
                controlSignature: observed.controlSignature,
            };
            resolvedPolicyObservations.push({
                policyHash: policy.policyHash,
                fileBasedIgnorePatterns: [...policy.fileBasedIgnorePatterns],
                controlSignature: policy.controlSignature,
            });
            return policy;
        },
        isObservedIndexPolicyControlSignatureCurrent: async (policy: { canonicalRoot: string; controlSignature: string }) => (
            await computeIndexPolicyControlSignature(policy.canonicalRoot)
        ) === policy.controlSignature,
        publishResolvedIndexPolicy: (
            policy: { canonicalRoot: string; policyHash: string; controlSignature?: string; customExtensions: string[]; customIgnorePatterns: string[] },
            binding: PublishedPolicyBinding,
            publishMutation?: (publish: () => void) => void,
        ) => {
            const receipt = {
                status: 'committed' as const,
                operation: 'publish' as const,
                canonicalRoot: policy.canonicalRoot,
                ...(options.omitPolicyPublicationDocumentDigest
                    ? {}
                    : { documentDigest: options.policyPublicationDocumentDigest ?? 'a'.repeat(64) }),
                policyHash: policy.policyHash,
                collectionName: binding.collectionName,
                navigation: { ...binding.navigation },
                ...(binding.publication ? { publication: structuredClone(binding.publication) } : {}),
            } as Extract<IndexPolicyPublicationReceipt, { operation: 'publish' }>;
            const publish = () => {
                publishedCustomExtensions = [...policy.customExtensions];
                publishedCustomIgnorePatterns = [...policy.customIgnorePatterns];
                publishedPolicyCollection = binding.collectionName;
                publishedPolicyHash = policy.policyHash;
                publishedPolicyControlSignature = policy.controlSignature ?? null;
                publishedPolicyDocumentDigest = receipt.documentDigest ?? null;
                publishedPolicyBinding = structuredClone(binding);
                publicationEvents.push('policy:publish');
            };
            if (publishMutation) {
                publishMutation(publish);
            } else {
                publish();
            }
            if (options.failPolicyPublicationAfterCommit) {
                throw new IndexPolicyPublicationError(
                    'policy committed before acknowledgement failed',
                    receipt,
                    new Error('publication wrapper rejected receipt'),
                );
            }
            return receipt;
        },
        captureDurableIndexAuthority: () => {
            authorityEvents.push('capture');
            return {
                canonicalRoot: '/test/repo',
                policyDocument: { content: '{"legacyPolicy":true}', digest: 'b'.repeat(64) },
                navigationPointer: { content: '{"legacyPointer":true}', digest: 'c'.repeat(64) },
                testPolicy: {
                    customExtensions: [...publishedCustomExtensions],
                    customIgnorePatterns: [...publishedCustomIgnorePatterns],
                },
            };
        },
        restoreDurableIndexAuthority: async (snapshot: { testPolicy?: { customExtensions: string[]; customIgnorePatterns: string[] } }) => {
            authorityEvents.push('restore');
            publishedCustomExtensions = [...(snapshot.testPolicy?.customExtensions ?? [])];
            publishedCustomIgnorePatterns = [...(snapshot.testPolicy?.customIgnorePatterns ?? [])];
        },
        registerSynchronizer: () => {
            registeredSynchronizers += 1;
        },
        describeEmbeddingProvider: () => ({
            provider: "VoyageAI",
            dimension: 1024,
        }),
        indexCodebase: async (...args: Parameters<NonNullable<typeof options.indexCodebase>>) => {
            // The production Context full-rebuild owner creates the staged
            // collection. Keep failure-cleanup fixtures faithful without
            // reintroducing the removed background-worker pre-create.
            const indexOptions = args[3] as { writeCollectionName?: string } | undefined;
            if (indexOptions?.writeCollectionName) {
                existingCollections.add(indexOptions.writeCollectionName);
            }
            const result = options.indexCodebase
                ? await options.indexCodebase(...args)
                : await Promise.reject(new Error("boom after staged collection create"));
            return result.status === "completed"
                ? {
                    ...result,
                    navigationCandidate: {
                        rootPath: "/tmp/navigation",
                        normalizedRootPath: args[0],
                        manifestHash: "manifest-hash",
                        relationshipManifestHash: "relationship-manifest-hash",
                        generationId: "candidate-generation",
                        fileShardCount: 1,
                        symbolCount: 1,
                        relationshipCount: 0,
                        relationshipFileShardCount: 1,
                    },
                }
                : result;
        },
        publishCompletedIndexMarker: async (_path: string, _files: number, _chunks: number, _collection: string, status: string, _guard?: unknown, _candidate?: unknown, policyHash?: string, runId?: string) => {
            publishedMarkerCollection = _collection;
            publishedMarker = buildMarker("repo", {
                indexedFiles: _files,
                totalChunks: _chunks,
                indexStatus: status,
                indexPolicyHash: policyHash ?? 'a'.repeat(64),
                runId: runId ?? 'run_candidate',
                navigation: status === "completed"
                    ? {
                        status: "sealed",
                        generationId: "candidate-generation",
                        symbolRegistryManifestHash: "manifest-hash",
                        relationshipManifestHash: "relationship-manifest-hash",
                        sealHash: "navigation-seal-hash",
                    }
                    : { status: "not_bound" },
            });
            publicationEvents.push(`marker:${status}`);
        },
        publishNavigationCandidate: async (candidate: { generationId: string }) => {
            publicationEvents.push(`navigation:publish:${candidate.generationId}`);
            await options.publishNavigationCandidate?.(candidate);
            navigationPublished = true;
        },
        discardNavigationCandidate: async (candidate: { generationId: string }) => {
            publicationEvents.push(`navigation:discard:${candidate.generationId}`);
        },
        proveVectorGeneration: async (root: string) => {
            if (
                publishedMarker
                && publishedMarkerCollection
                && publishedPolicyCollection === publishedMarkerCollection
                && publishedPolicyHash === publishedMarker.indexPolicyHash
            ) {
                return {
                    collectionName: publishedMarkerCollection,
                    marker: publishedMarker,
                    policyDocumentDigest: publishedPolicyDocumentDigest ?? 'a'.repeat(64),
                    policy: {
                        canonicalRoot: path.resolve(root),
                        profile: 'default' as const,
                        customExtensions: [...publishedCustomExtensions],
                        customIgnorePatterns: [...publishedCustomIgnorePatterns],
                        fileBasedIgnorePatterns: [],
                        supportedExtensions: ['.ts', ...publishedCustomExtensions],
                        effectiveIgnorePatterns: [...publishedCustomIgnorePatterns],
                        policyHash: publishedPolicyHash,
                        ...(publishedPolicyControlSignature
                            ? { controlSignature: publishedPolicyControlSignature }
                            : {}),
                    },
                };
            }
            if (options.proveVectorGenerationError) throw options.proveVectorGenerationError;
            if (!options.previousIndexedInfo || typeof options.previousIndexedInfo.collectionName !== 'string') return null;
            return {
                collectionName: options.previousIndexedInfo.collectionName,
                marker: buildMarker('repo', {
                    indexedFiles: Number(options.previousIndexedInfo.indexedFiles ?? 0),
                    totalChunks: Number(options.previousIndexedInfo.totalChunks ?? 0),
                    indexStatus: 'completed' as const,
                }),
                policy: {
                    canonicalRoot: path.resolve(root),
                    profile: 'default' as const,
                    customExtensions: [...publishedCustomExtensions],
                    customIgnorePatterns: [...publishedCustomIgnorePatterns],
                    fileBasedIgnorePatterns: [],
                    supportedExtensions: ['.ts', ...publishedCustomExtensions],
                    effectiveIgnorePatterns: [...publishedCustomIgnorePatterns],
                    policyHash: 'policy-hash',
                },
            };
        },
        proveIndexedGeneration: async (root: string) => {
            if (!navigationPublished) return null;
            return indexMutationPort.proveVectorGeneration(root);
        },
    } as unknown as IndexMutationPortDependencies);

    const host = {
        indexMutationPort,
        snapshotManager: {
            setCodebaseIndexing: (_codebasePath: string, progress: number) => {
                lifecycle = "indexing";
                indexingProgress.push(progress);
            },
            setCodebaseIndexFailed: (codebasePath: string, errorMessage: string, progress?: number) => {
                failedSnapshots.push({ path: codebasePath, errorMessage, progress });
            },
            setCodebaseIndexed: (_path: string, stats: { status: string }, _fingerprint?: unknown, _source?: unknown, collectionName?: string) => {
                lifecycle = "indexed";
                indexedSnapshots += 1;
                publishedSnapshots.push({ status: stats.status, collectionName });
            },
            setCodebaseIndexManifest: () => undefined,
            setCodebaseCallGraphSidecar: () => undefined,
            ...(options.captureOperationPhases ? {
                getLatestOperation: () => latestOperation,
                startOperation: (lease: RootMutationLease) => {
                    latestOperation = {
                        id: lease.operationId,
                        action: lease.action,
                        canonicalRoot: lease.canonicalRoot,
                        generation: lease.generation,
                        acceptedAt: lease.acquiredAt,
                        phase: "accepted",
                        lastDurableTransitionAt: lease.acquiredAt,
                        runtimeFingerprint: RUNTIME_FINGERPRINT,
                        writer: {
                            ownerId: lease.ownerId,
                            pid: lease.pid,
                            satoriVersion: "test",
                        },
                    };
                    return latestOperation;
                },
                transitionOperation: (_lease: RootMutationLease, phase: IndexOperationPhase) => {
                    assert.ok(latestOperation);
                    latestOperation = {
                        ...latestOperation,
                        phase,
                        lastDurableTransitionAt: new Date().toISOString(),
                    };
                    return latestOperation;
                },
                saveCodebaseSnapshot: () => true,
            } : {}),
        },
        syncManager: {
            recordCurrentIgnoreControlSignature: options.recordCurrentIgnoreControlSignature
                ?? (async () => undefined),
            recordObservedIgnoreControlSignature: async (
                _codebasePath: string,
                observedSignature: string,
            ) => options.recordCurrentIgnoreControlSignature?.(observedSignature),
            touchWatchedCodebase: async (
                codebasePath: string,
                candidatePolicy?: CandidateWatcherPolicy,
            ) => options.touchWatchedCodebase?.(codebasePath, candidatePolicy),
            captureWatcherBootstrap: (
                codebasePath: string,
                candidatePolicyHash: string,
            ) => options.captureWatcherBootstrap?.(codebasePath, candidatePolicyHash),
            beginFullIndexSourceHandoff: (
                codebasePath: string,
                input: FullIndexSourceHandoffBarrierInput,
                mutationLease?: RootMutationLease,
            ) => options.beginFullIndexSourceHandoff?.(codebasePath, input, mutationLease),
            rejectFullIndexSourceHandoff: (
                codebasePath: string,
                input: FullIndexSourceHandoffBarrierInput,
                mutationLease?: RootMutationLease,
            ) => options.rejectFullIndexSourceHandoff?.(codebasePath, input, mutationLease) ?? true,
            completeFullIndexSourceHandoff: async (
                codebasePath: string,
                input: FullIndexSourceHandoffInput,
                mutationLease?: RootMutationLease,
            ) => options.completeFullIndexSourceHandoff?.(
                codebasePath,
                input,
                mutationLease,
            ) ?? false,
            restoreActiveWatcherPolicy: async (
                codebasePath: string,
                candidatePolicyHash: string,
            ) => options.restoreActiveWatcherPolicy?.(
                codebasePath,
                candidatePolicyHash,
            ) ?? true,
            unwatchCodebase: async (codebasePath: string) => options.unwatchCodebase?.(codebasePath),
        },
        runtimeFingerprint: RUNTIME_FINGERPRINT,
        resolveCollectionName,
        loadIndexProfileForCodebase: () => ({ profile: "default" }),
        getContextActiveIgnorePatterns: () => [],
        getContextIndexedExtensions: () => [".ts"],
        canonicalizeCodebasePath: (codebasePath: string) => path.resolve(codebasePath),
        getSnapshotCodebaseInfo: () => options.previousIndexedInfo,
        pruneIndexedCollectionFamily: async (_codebasePath: string, keepCollectionName: string) =>
            options.pruneIndexedCollectionFamily?.(keepCollectionName) ?? [],
        pruneUnprovenStagedCollectionFamily: async () => [],
        getContextTrackedRelativePaths: () => [],
        setIndexingStats: () => undefined,
        rebuildCallGraphForIndex: options.rebuildCallGraphForIndex ?? (async () => undefined),
        touchWatchedCodebase: async (codebasePath: string) => {
            await options.touchWatchedCodebase?.(codebasePath);
        },
        saveSnapshotIfSupported: () => undefined,
        clearIndexCompletionMarker: async () => {
            completionMarkerClearCalls += 1;
        },
        getSnapshotIndexingProgress: () => 42,
        buildCollectionLimitMessage: async () => "collection limit",
        mutationLeaseCoordinator: options.mutationLeaseCoordinator,
        manageResponse: (action: string, responsePath: string, status: string, message: string, responseOptions?: Record<string, unknown>) => ({
            content: [{ type: "text", text: JSON.stringify({ action, path: responsePath, status, message, ...responseOptions }) }],
        }),
        buildRuntimeOwnerConflictResponseIfBlocked: async () => null,
        assertIndexMutationCapabilities: () => undefined,
        recoverStaleIndexingStateIfNeeded: async () => undefined,
        getSnapshotIndexingCodebases: () => [],
        getSnapshotIndexedCodebases: () => [],
        buildManageActionBlockedMessage: () => "blocked",
        buildCreateHint: () => ({}),
        buildReindexHint: () => ({}),
        buildStatusHint: () => ({}),
        getManageRetryAfterMs: () => 2000,
        buildIndexingMetadata: () => undefined,
        buildReindexInstruction: () => "reindex",
        buildManageRequiresReindexHints: () => ({}),
        validateCompletionProof: async () => ({ outcome: "stale_local", reason: "missing_marker_doc" }),
        recoverIndexedSnapshotFromCompletionProof: async () => false,
        isLegacyCloudBackend: () => false,
        dropLegacyCloudCollectionForCreate: async () => ({ status: "unmapped" }),
        resolveStagedCollectionName: (codebasePath: string, generationId: string) => `${resolveCollectionName(codebasePath)}__gen_${generationId}`,
        manageVectorBackendResponse: () => ({ content: [{ type: "text", text: "backend error" }] }),
    };

    return {
        droppedCollections,
        failedSnapshots,
        indexingProgress,
        get lifecycle() {
            return lifecycle;
        },
        get latestOperation() {
            return latestOperation;
        },
        get indexedSnapshots() {
            return indexedSnapshots;
        },
        get registeredSynchronizers() {
            return registeredSynchronizers;
        },
        get completionMarkerClearCalls() {
            return completionMarkerClearCalls;
        },
        get publishedMarker() {
            return publishedMarker;
        },
        get publishedPolicyBinding() {
            return publishedPolicyBinding;
        },
        get reindexPolicyResolutionCalls() {
            return reindexPolicyResolutionCalls;
        },
        get standardPolicyResolutionCalls() {
            return standardPolicyResolutionCalls;
        },
        publishedSnapshots,
        resolvedPolicyObservations,
        publicationEvents,
        authorityEvents,
        clearedExpectedDocumentDigests,
        get publishedCustomExtensions() {
            return publishedCustomExtensions;
        },
        get publishedCustomIgnorePatterns() {
            return publishedCustomIgnorePatterns;
        },
        handler: new ManageIndexingHandlers(host as unknown as ConstructorParameters<typeof ManageIndexingHandlers>[0]) as unknown as ManageIndexingHandlers & StartBackgroundIndexing,
    };
}

function createIndexLaunchHarness(
    repoPath: string,
    options: {
        canonicalizeCodebasePath?: (codebasePath: string) => string;
        startBackgroundIndexing?: (codebasePath: string, lease?: RootMutationLease) => Promise<void> | void;
        touchWatchedCodebase?: (codebasePath: string) => Promise<void>;
        assertIndexMutationCapabilities?: (coordinator: MutationLeaseCoordinator) => void;
        initialIndexed?: boolean;
    } = {},
) {
    const coordinator = new MutationLeaseCoordinator({
        stateDir: path.join(path.dirname(repoPath), "launch-leases"),
        ownerId: "launch-owner",
    });
    let lifecycle: "not_found" | "indexing" | "indexed" | "indexfailed" = options.initialIndexed ? "indexed" : "not_found";
    let failedCalls = 0;
    let saveCalls = 0;
    let canonicalizeCalls = 0;
    let writeCollectionOverride: string | null = null;
    let preparedReceipt: object | null = null;
    const launchedRoots: string[] = [];
    const failedRoots: string[] = [];
    const ownerCheckedRoots: string[] = [];
    const preflightRoots: string[] = [];
    const handler = new ManageIndexingHandlers({
        indexMutationPort: testIndexMutationPort({
            checkCollectionLimit: async () => true,
            deleteCollectionWithVerification: async (
                collectionName: string,
                deleteOptions?: { beforeDropAttempt?: () => void },
            ) => {
                if (writeCollectionOverride === null) {
                    return { collectionName, attempts: 0, verifiedAbsent: true };
                }
                deleteOptions?.beforeDropAttempt?.();
                writeCollectionOverride = null;
                return { collectionName, attempts: 1, verifiedAbsent: true };
            },
            prepareIndexCollection: async (
                codebasePath: string,
                binding: { generation: number; operationId: string; collectionName: string },
                assertMutationCurrent?: () => void,
            ) => {
                assertMutationCurrent?.();
                writeCollectionOverride = binding.collectionName;
                preparedReceipt = Object.freeze({
                    canonicalRoot: path.resolve(codebasePath),
                    collectionName: binding.collectionName,
                    generation: binding.generation,
                    operationId: binding.operationId,
                });
                return preparedReceipt;
            },
            discardPreparedIndexCollection: (receipt: object) => {
                if (receipt === preparedReceipt) {
                    preparedReceipt = null;
                }
            },
            proveVectorGeneration: async () => options.initialIndexed ? {
                collectionName: resolveCollectionName(repoPath),
                marker: buildMarker(repoPath, {
                    indexedFiles: 3,
                    totalChunks: 9,
                    indexStatus: 'completed',
                }),
            } : null,
        }),
        snapshotManager: {
            setCodebaseIndexing: () => { lifecycle = "indexing"; },
            setCodebaseIndexFailed: (codebasePath: string) => {
                lifecycle = "indexfailed";
                failedCalls += 1;
                failedRoots.push(codebasePath);
            },
            setCodebaseIndexed: () => { lifecycle = "indexed"; },
            saveCodebaseSnapshot: () => {
                saveCalls += 1;
                return true;
            },
        },
        syncManager: {},
        runtimeFingerprint: RUNTIME_FINGERPRINT,
        startBackgroundIndexing: (codebasePath: string, _force: boolean, _collection?: string, lease?: RootMutationLease) => {
            launchedRoots.push(codebasePath);
            return options.startBackgroundIndexing?.(codebasePath, lease);
        },
        manageResponse: (action: string, responsePath: string, status: string, message: string, responseOptions?: Record<string, unknown>) => ({
            content: [{ type: "text", text: JSON.stringify({ action, path: responsePath, status, message, ...responseOptions }) }],
        }),
        buildRuntimeOwnerConflictResponseIfBlocked: async (_action: string, codebasePath: string) => {
            ownerCheckedRoots.push(codebasePath);
            return null;
        },
        recoverStaleIndexingStateIfNeeded: async () => undefined,
        getSnapshotIndexingCodebases: () => lifecycle === "indexing" ? [repoPath] : [],
        getSnapshotCodebaseInfo: () => lifecycle === "not_found" ? undefined : lifecycle === "indexed" || (options.initialIndexed && lifecycle === "indexing") ? {
            status: lifecycle,
            indexedFiles: 3,
            totalChunks: 9,
            indexStatus: 'completed',
            indexFingerprint: RUNTIME_FINGERPRINT,
            fingerprintSource: 'verified',
            collectionName: resolveCollectionName(repoPath),
        } : { status: lifecycle },
        getSnapshotIndexedCodebases: () => lifecycle === "indexed" ? [repoPath] : [],
        buildManageActionBlockedMessage: () => "blocked",
        buildCreateHint: () => ({}),
        buildReindexHint: () => ({}),
        buildStatusHint: () => ({}),
        getManageRetryAfterMs: () => 2000,
        buildIndexingMetadata: () => undefined,
        buildReindexInstruction: () => "reindex",
        buildManageRequiresReindexHints: () => ({}),
        validateCompletionProof: async () => ({ outcome: "stale_local", reason: "missing_marker_doc" }),
        recoverIndexedSnapshotFromCompletionProof: async () => false,
        isLegacyCloudBackend: () => false,
        resolveCollectionName,
        dropLegacyCloudCollectionForCreate: async () => ({ status: "unmapped" }),
        resolveStagedCollectionName: (codebasePath: string, generationId: string) => `${resolveCollectionName(codebasePath)}__gen_${generationId}`,
        buildCollectionLimitMessage: async () => "collection limit",
        manageVectorBackendResponse: () => ({ content: [{ type: "text", text: "backend error" }] }),
        saveSnapshotIfSupported: () => {
            saveCalls += 1;
        },
        touchWatchedCodebase: options.touchWatchedCodebase ?? (async () => undefined),
        setWriteCollectionOverride: (_codebasePath: string, collectionName: string | null) => {
            writeCollectionOverride = collectionName;
        },
        loadIndexProfileForCodebase: () => ({ profile: "default" }),
        getContextActiveIgnorePatterns: () => [],
        getContextIndexedExtensions: () => [".ts"],
        canonicalizeCodebasePath: (codebasePath: string) => {
            canonicalizeCalls += 1;
            return options.canonicalizeCodebasePath?.(codebasePath) ?? fs.realpathSync(codebasePath);
        },
        pruneIndexedCollectionFamily: async () => [],
        pruneUnprovenStagedCollectionFamily: async () => [],
        getContextTrackedRelativePaths: () => [],
        setIndexingStats: () => undefined,
        rebuildCallGraphForIndex: async () => undefined,
        getSnapshotIndexingProgress: () => 0,
        clearIndexCompletionMarker: async () => undefined,
        evaluateReindexPreflight: (codebasePath: string) => {
            preflightRoots.push(codebasePath);
            return { outcome: "unknown", warnings: [] };
        },
        assertIndexMutationCapabilities: () => options.assertIndexMutationCapabilities?.(coordinator),
        mutationLeaseCoordinator: coordinator,
    } as unknown as ConstructorParameters<typeof ManageIndexingHandlers>[0]);

    return {
        coordinator,
        handler,
        launchedRoots,
        get canonicalizeCalls() {
            return canonicalizeCalls;
        },
        get failedCalls() {
            return failedCalls;
        },
        failedRoots,
        get lifecycle() {
            return lifecycle;
        },
        ownerCheckedRoots,
        preflightRoots,
        get preparedReceipt() {
            return preparedReceipt;
        },
        get saveCalls() {
            return saveCalls;
        },
        get writeCollectionOverride() {
            return writeCollectionOverride;
        },
    };
}

test("background worker leaves lease release to its launcher", async () => {
    await withTempRepo(async (repoPath) => {
        const stateDir = path.join(path.dirname(repoPath), "lease-state");
        const currentProcess = { pid: 101, processStartTime: "start-101" };
        const coordinator = new MutationLeaseCoordinator({
            stateDir,
            ownerId: "owner-a",
            currentProcess,
            processInspector: {
                inspect: (pid) => pid === currentProcess.pid ? currentProcess : null,
            },
        });
        const acquired = coordinator.acquire(repoPath, "create");
        assert.equal(acquired.acquired, true);
        if (!acquired.acquired) return;

        let finishIndexing!: (value: ReturnType<typeof completedIndexResult>) => void;
        const indexing = new Promise<ReturnType<typeof completedIndexResult>>((resolve) => {
            finishIndexing = resolve;
        });
        let signalIndexStarted!: () => void;
        const indexStarted = new Promise<void>((resolve) => {
            signalIndexStarted = resolve;
        });
        let indexPublicationRan = false;
        const { handler } = createFailedIndexingHarness(new Set(), {
            mutationLeaseCoordinator: coordinator,
            indexCodebase: (_path, _progress, _force, mutationOptions) => {
                assert.equal(typeof mutationOptions?.assertMutationCurrent, "function");
                assert.equal(typeof mutationOptions?.publishMutation, "function");
                mutationOptions?.publishMutation?.(() => {
                    indexPublicationRan = true;
                });
                signalIndexStarted();
                return indexing;
            },
        });

        const background = handler.startBackgroundIndexing(repoPath, false, undefined, acquired.lease);
        await indexStarted;
        assert.equal(coordinator.isCurrent(acquired.lease), true);
        assert.equal(indexPublicationRan, true);

        finishIndexing(completedIndexResult());
        await background;
        assert.equal(coordinator.isCurrent(acquired.lease), true);
        coordinator.release(acquired.lease);
    });
});

test("handleIndexCodebase launcher releases an injected worker lease exactly once", async () => {
    await withTempRepo(async (repoPath) => {
        let finishWorker!: () => void;
        const worker = new Promise<void>((resolve) => { finishWorker = resolve; });
        const harness = createIndexLaunchHarness(repoPath, {
            startBackgroundIndexing: () => worker,
        });
        const originalRelease = harness.coordinator.release.bind(harness.coordinator);
        let releaseCalls = 0;
        harness.coordinator.release = (lease) => {
            releaseCalls += 1;
            return originalRelease(lease);
        };

        const response = await harness.handler.handleIndexCodebase({ path: repoPath });
        const payload = JSON.parse(response.content[0].text);
        const activeLease = harness.coordinator.getActiveLease(repoPath);
        assert.equal(payload.status, "ok");
        assert.ok(activeLease);
        assert.equal(releaseCalls, 0);

        finishWorker();
        await new Promise((resolve) => setImmediate(resolve));

        assert.equal(harness.coordinator.getActiveLease(repoPath), undefined);
        assert.equal(releaseCalls, 1);
    });
});

test("handleIndexCodebase launcher publishes failed lifecycle when an injected worker rejects", async () => {
    await withTempRepo(async (repoPath) => {
        let rejectWorker!: (error: Error) => void;
        const worker = new Promise<void>((_resolve, reject) => { rejectWorker = reject; });
        const harness = createIndexLaunchHarness(repoPath, {
            startBackgroundIndexing: () => worker,
        });

        const response = await harness.handler.handleIndexCodebase({ path: repoPath });
        assert.equal(JSON.parse(response.content[0].text).status, "ok");

        rejectWorker(new Error("injected worker failed"));
        await new Promise((resolve) => setImmediate(resolve));

        assert.equal(harness.lifecycle, "indexfailed");
        assert.equal(harness.failedCalls, 1);
        assert.equal(harness.saveCalls, 2);
        assert.equal(harness.coordinator.getActiveLease(repoPath), undefined);
    });
});

test("handleIndexCodebase validates mutation capabilities before acquiring a lease", async () => {
    await withTempRepo(async (repoPath) => {
        let capabilityChecks = 0;
        let leaseWasActiveDuringCapabilityCheck = false;
        const harness = createIndexLaunchHarness(repoPath, {
            assertIndexMutationCapabilities: (coordinator) => {
                capabilityChecks += 1;
                leaseWasActiveDuringCapabilityCheck = coordinator.getActiveLease(repoPath) !== undefined;
                throw new Error("mutation capabilities unavailable");
            },
        });

        const response = await harness.handler.handleIndexCodebase({ path: repoPath });
        const payload = JSON.parse(response.content[0].text);

        assert.equal(payload.status, "error");
        assert.match(payload.message, /mutation capabilities unavailable/i);
        assert.equal(capabilityChecks, 1);
        assert.equal(leaseWasActiveDuringCapabilityCheck, false);
        assert.equal(harness.lifecycle, "not_found");
        assert.equal(harness.saveCalls, 0);
        assert.deepEqual(harness.launchedRoots, []);
        assert.equal(harness.coordinator.getActiveLease(repoPath), undefined);
    });
});

test("handleIndexCodebase foreground failure after indexing publication becomes indexfailed", async () => {
    await withTempRepo(async (repoPath) => {
        const harness = createIndexLaunchHarness(repoPath, {
            touchWatchedCodebase: async () => {
                throw new Error("watcher setup failed");
            },
        });

        const response = await harness.handler.handleIndexCodebase({ path: repoPath });
        const payload = JSON.parse(response.content[0].text);

        assert.equal(payload.status, "error");
        assert.match(payload.message, /watcher setup failed/i);
        assert.equal(harness.lifecycle, "indexfailed");
        assert.equal(harness.failedCalls, 1);
        assert.equal(harness.saveCalls, 2);
        assert.equal(harness.launchedRoots.length, 0);
        assert.equal(harness.preparedReceipt, null);
        assert.equal(harness.writeCollectionOverride, null);
        assert.equal(harness.coordinator.getActiveLease(repoPath), undefined);
    });
});

test("handleIndexCodebase restores a live proven generation when force-reindex launch fails", async () => {
    await withTempRepo(async (repoPath) => {
        const harness = createIndexLaunchHarness(repoPath, {
            initialIndexed: true,
            touchWatchedCodebase: async () => {
                throw new Error("watcher setup failed");
            },
        });

        const response = await harness.handler.handleIndexCodebase({ path: repoPath, force: true });
        const payload = JSON.parse(response.content[0].text);

        assert.equal(payload.status, "error");
        assert.equal(harness.lifecycle, "indexed");
        assert.equal(harness.failedCalls, 0);
        assert.equal(harness.launchedRoots.length, 0);
    });
});

test("handleIndexCodebase keeps the canonical root when foreground publication fails", async () => {
    await withTempRepo(async (repoPath) => {
        const aliasPath = path.join(path.dirname(repoPath), "repo-failure-alias");
        fs.symlinkSync(repoPath, aliasPath, "dir");
        const harness = createIndexLaunchHarness(repoPath, {
            canonicalizeCodebasePath: (candidate) => fs.realpathSync(candidate),
            touchWatchedCodebase: async () => {
                throw new Error("watcher setup failed");
            },
        });

        const response = await harness.handler.handleIndexCodebase({ path: aliasPath });
        const payload = JSON.parse(response.content[0].text);

        assert.equal(payload.status, "error");
        assert.equal(payload.path, repoPath);
        assert.deepEqual(harness.failedRoots, [repoPath]);
        assert.equal(harness.canonicalizeCalls, 1);
    });
});

test("handleIndexCodebase canonicalizes the root once before lifecycle and launch", async () => {
    await withTempRepo(async (repoPath) => {
        const aliasPath = path.join(path.dirname(repoPath), "repo-alias");
        fs.symlinkSync(repoPath, aliasPath, "dir");
        const harness = createIndexLaunchHarness(repoPath, {
            canonicalizeCodebasePath: (candidate) => fs.realpathSync(candidate),
        });

        const response = await harness.handler.handleIndexCodebase({ path: aliasPath });
        const payload = JSON.parse(response.content[0].text);
        await new Promise((resolve) => setImmediate(resolve));

        assert.equal(payload.status, "ok");
        assert.equal(payload.path, repoPath);
        assert.deepEqual(harness.launchedRoots, [repoPath]);
        assert.equal(harness.canonicalizeCalls, 1);
    });
});

test("handleReindexCodebase canonicalizes once before ownership, preflight, and launch", async () => {
    await withTempRepo(async (repoPath) => {
        const aliasPath = path.join(path.dirname(repoPath), "repo-reindex-alias");
        fs.symlinkSync(repoPath, aliasPath, "dir");
        const harness = createIndexLaunchHarness(repoPath, {
            canonicalizeCodebasePath: (candidate) => fs.realpathSync(candidate),
        });

        const response = await harness.handler.handleReindexCodebase({ path: aliasPath });
        const payload = JSON.parse(response.content[0].text);
        await new Promise((resolve) => setImmediate(resolve));

        assert.equal(payload.status, "ok");
        assert.equal(payload.path, repoPath);
        assert.equal(harness.canonicalizeCalls, 1);
        assert.deepEqual(harness.preflightRoots, [repoPath]);
        assert.ok(harness.ownerCheckedRoots.length > 0);
        assert.ok(harness.ownerCheckedRoots.every((candidate) => candidate === repoPath));
        assert.deepEqual(harness.launchedRoots, [repoPath]);
    });
});

test("handleIndexCodebase synchronous startBackgroundIndexing throw does not transfer lease ownership", async () => {
    await withTempRepo(async (repoPath) => {
        let releaseCalls = 0;
        let startCalls = 0;
        const harness = createIndexLaunchHarness(repoPath, {
            startBackgroundIndexing: () => {
                startCalls += 1;
                throw new Error("synchronous startBackgroundIndexing throw");
            },
        });
        const originalRelease = harness.coordinator.release.bind(harness.coordinator);
        harness.coordinator.release = (lease) => {
            releaseCalls += 1;
            return originalRelease(lease);
        };

        const response = await harness.handler.handleIndexCodebase({ path: repoPath });
        const payload = JSON.parse(response.content[0].text);

        assert.equal(payload.status, "error");
        assert.match(payload.message, /synchronous startBackgroundIndexing throw/i);
        assert.equal(startCalls, 1);
        assert.equal(harness.lifecycle, "indexfailed");
        assert.equal(harness.failedCalls, 1);
        assert.equal(harness.preparedReceipt, null);
        assert.equal(harness.coordinator.getActiveLease(repoPath), undefined);
        assert.equal(releaseCalls, 1);
    });
});

test("handleIndexCodebase asynchronous startBackgroundIndexing rejection transfers lease ownership to background handler", async () => {
    await withTempRepo(async (repoPath) => {
        let rejectWorker!: (error: Error) => void;
        const worker = new Promise<void>((_resolve, reject) => { rejectWorker = reject; });
        const harness = createIndexLaunchHarness(repoPath, {
            startBackgroundIndexing: () => worker,
        });
        let releaseCalls = 0;
        const originalRelease = harness.coordinator.release.bind(harness.coordinator);
        harness.coordinator.release = (lease) => {
            releaseCalls += 1;
            return originalRelease(lease);
        };

        const response = await harness.handler.handleIndexCodebase({ path: repoPath });
        const payload = JSON.parse(response.content[0].text);
        assert.equal(payload.status, "ok");
        assert.match(payload.message, /Started background indexing/i);
        assert.equal(releaseCalls, 0);
        assert.ok(harness.coordinator.getActiveLease(repoPath));

        rejectWorker(new Error("asynchronous background failure"));
        await new Promise((resolve) => setImmediate(resolve));

        assert.equal(harness.lifecycle, "indexfailed");
        assert.equal(harness.failedCalls, 1);
        assert.equal(harness.coordinator.getActiveLease(repoPath), undefined);
        assert.equal(releaseCalls, 1);
    });
});

test("background full-index sequence executes scanning, indexing, publication, and terminal lease release", async () => {
    await withTempRepo(async (repoPath) => {
        const coordinator = new MutationLeaseCoordinator({
            stateDir: path.join(path.dirname(repoPath), "full-index-seq-leases"),
            ownerId: "full-index-seq-owner",
        });
        let releaseCalls = 0;
        const originalRelease = coordinator.release.bind(coordinator);
        coordinator.release = (lease) => {
            releaseCalls += 1;
            return originalRelease(lease);
        };

        let workerFinishedResolve!: () => void;
        const workerFinished = new Promise<void>((resolve) => {
            workerFinishedResolve = resolve;
        });

        const harness = createFailedIndexingHarness(new Set(), {
            mutationLeaseCoordinator: coordinator,
            captureOperationPhases: true,
            indexCodebase: async () => completedIndexResult(),
            publishNavigationCandidate: async () => {
                // called during publication
            },
        });

        const originalStartBackgroundIndexing = harness.handler["startBackgroundIndexing"].bind(harness.handler);
        harness.handler["startBackgroundIndexing"] = async (...args: Parameters<typeof originalStartBackgroundIndexing>) => {
            try {
                return await originalStartBackgroundIndexing(...args);
            } finally {
                workerFinishedResolve();
            }
        };

        const response = await harness.handler.handleIndexCodebase({ path: repoPath });
        const payload = JSON.parse(response.content[0].text);
        assert.equal(payload.status, "ok");
        assert.match(payload.message, /Started background indexing/i);

        await workerFinished;
        await new Promise((resolve) => setImmediate(resolve));

        assert.equal(harness.lifecycle, "indexed");
        assert.equal(harness.indexedSnapshots, 1);
        assert.equal(harness.failedSnapshots.length, 0);
        assert.equal(harness.latestOperation?.phase, "completed");
        assert.equal(coordinator.getActiveLease(repoPath), undefined);
        assert.equal(releaseCalls, 1);
    });
});

test("background full-index aborts and fails closed when lease is preempted during indexing", async () => {
    await withTempRepo(async (repoPath) => {
        const coordinator = new MutationLeaseCoordinator({
            stateDir: path.join(path.dirname(repoPath), "lease-preempt-leases"),
            ownerId: "lease-preempt-owner",
        });
        let releaseCalls = 0;
        const originalRelease = coordinator.release.bind(coordinator);
        coordinator.release = (lease) => {
            releaseCalls += 1;
            return originalRelease(lease);
        };

        let workerFinishedResolve!: () => void;
        const workerFinished = new Promise<void>((resolve) => {
            workerFinishedResolve = resolve;
        });

        const harness = createFailedIndexingHarness(new Set(), {
            mutationLeaseCoordinator: coordinator,
            captureOperationPhases: true,
            indexCodebase: async (_path, _progress, _force, mutationOptions) => {
                const otherCoordinator = new MutationLeaseCoordinator({
                    stateDir: path.join(path.dirname(repoPath), "lease-preempt-leases"),
                    ownerId: "preempting-owner",
                });
                const preemptAcquired = otherCoordinator.acquire(repoPath, "repair", { stealStale: true });
                assert.equal(preemptAcquired.acquired, true);

                mutationOptions?.assertMutationCurrent?.();
                return completedIndexResult();
            },
        });

        const originalStartBackgroundIndexing = harness.handler["startBackgroundIndexing"].bind(harness.handler);
        harness.handler["startBackgroundIndexing"] = async (...args: Parameters<typeof originalStartBackgroundIndexing>) => {
            try {
                return await originalStartBackgroundIndexing(...args);
            } finally {
                workerFinishedResolve();
            }
        };

        const response = await harness.handler.handleIndexCodebase({ path: repoPath });
        const payload = JSON.parse(response.content[0].text);
        assert.equal(payload.status, "ok");

        await workerFinished;
        await new Promise((resolve) => setImmediate(resolve));

        assert.equal(harness.indexedSnapshots, 0);
        assert.notEqual(harness.latestOperation?.phase, "completed");
        assert.equal(releaseCalls, 1);
    });
});

test("background full-index detects source drift before commit and fails closed", async () => {
    await withTempRepo(async (repoPath) => {
        const coordinator = new MutationLeaseCoordinator({
            stateDir: path.join(path.dirname(repoPath), "source-drift-leases"),
            ownerId: "source-drift-owner",
        });

        let workerFinishedResolve!: () => void;
        const workerFinished = new Promise<void>((resolve) => {
            workerFinishedResolve = resolve;
        });

        const harness = createFailedIndexingHarness(new Set(), {
            mutationLeaseCoordinator: coordinator,
            captureOperationPhases: true,
            indexCodebase: async () => {
                fs.writeFileSync(path.join(repoPath, "index.ts"), "export const drifted = 2;\n");
                return completedIndexResult();
            },
        });

        const originalStartBackgroundIndexing = harness.handler["startBackgroundIndexing"].bind(harness.handler);
        harness.handler["startBackgroundIndexing"] = async (...args: Parameters<typeof originalStartBackgroundIndexing>) => {
            try {
                return await originalStartBackgroundIndexing(...args);
            } finally {
                workerFinishedResolve();
            }
        };

        const response = await harness.handler.handleIndexCodebase({ path: repoPath });
        const payload = JSON.parse(response.content[0].text);
        assert.equal(payload.status, "ok");

        await workerFinished;
        await new Promise((resolve) => setImmediate(resolve));

        assert.equal(harness.indexedSnapshots, 0);
        assert.equal(harness.failedSnapshots.length, 1);
        assert.equal(coordinator.getActiveLease(repoPath), undefined);
    });
});

test("background indexing treats candidate watcher setup as best effort before indexing", async () => {
    await withTempRepo(async (repoPath) => {
        const harness = createFailedIndexingHarness(new Set(), {
            indexCodebase: async () => completedIndexResult(),
            touchWatchedCodebase: async () => {
                throw new Error("watcher touch failed");
            },
        });

        await harness.handler.startBackgroundIndexing(repoPath, false);

        assert.equal(harness.indexedSnapshots, 1);
        assert.equal(harness.failedSnapshots.length, 0);
        assert.deepEqual(harness.publicationEvents, [
            "marker:completed",
            "policy:publish",
            "navigation:publish:candidate-generation",
        ]);
    });
});

test("background indexing reserves public 100 percent until publication completes", async () => {
    await withTempRepo(async (repoPath) => {
        const coordinator = new MutationLeaseCoordinator({
            stateDir: path.join(path.dirname(repoPath), "progress-publication-leases"),
            ownerId: "progress-publication-owner",
        });
        const acquired = coordinator.acquire(repoPath, "create");
        assert.equal(acquired.acquired, true);
        if (!acquired.acquired) return;

        let publicationEnteredResolve!: () => void;
        let releasePublication!: () => void;
        const publicationEntered = new Promise<void>((resolve) => {
            publicationEnteredResolve = resolve;
        });
        const publicationBarrier = new Promise<void>((resolve) => {
            releasePublication = resolve;
        });
        const harness = createFailedIndexingHarness(new Set(), {
            mutationLeaseCoordinator: coordinator,
            captureOperationPhases: true,
            indexCodebase: async (_codebasePath, onProgress) => {
                onProgress?.({
                    phase: "writing",
                    current: 1,
                    total: 1,
                    percentage: 100,
                });
                return completedIndexResult();
            },
            publishNavigationCandidate: async () => {
                publicationEnteredResolve();
                await publicationBarrier;
            },
        });

        const worker = harness.handler.startBackgroundIndexing(
            repoPath,
            false,
            undefined,
            acquired.lease,
        );
        try {
            await publicationEntered;

            assert.equal(harness.latestOperation?.phase, "publishing");
            assert.equal(harness.lifecycle, "indexing");
            assert.equal(harness.indexedSnapshots, 0);
            assert.equal(harness.indexingProgress.at(-1), 99);
        } finally {
            releasePublication();
            await worker;
            coordinator.release(acquired.lease);
        }

        assert.equal(harness.latestOperation?.phase, "completed");
        assert.equal(harness.lifecycle, "indexed");
        assert.equal(harness.indexedSnapshots, 1);
    });
});

test("background reindex publishes an exact post-index source checkpoint with the new authority", async () => {
    await withTempRepo(async (repoPath) => {
        const sourcePath = path.join(repoPath, "index.ts");
        const staleSynchronizer = new FileSynchronizer(repoPath, [], [".ts"]);
        await staleSynchronizer.initialize();
        const snapshotPath = FileSynchronizer.getSnapshotPathForCodebase(repoPath);
        const staleSnapshot = fs.readFileSync(snapshotPath, "utf8");
        fs.writeFileSync(sourcePath, "export const value = 2;\n", "utf8");

        const coordinator = new MutationLeaseCoordinator({
            stateDir: path.join(path.dirname(repoPath), "v4-full-index-leases"),
            ownerId: "v4-full-index-owner",
        });
        const acquired = coordinator.acquire(repoPath, "reindex");
        assert.equal(acquired.acquired, true);
        if (!acquired.acquired) return;
        const harness = createFailedIndexingHarness(new Set(), {
            mutationLeaseCoordinator: coordinator,
            indexCodebase: async () => completedIndexResult({ "index.ts": "export const value = 2;\n" }),
        });
        try {
            await harness.handler.startBackgroundIndexing(
                repoPath,
                true,
                undefined,
                acquired.lease,
            );
        } finally {
            coordinator.release(acquired.lease);
        }

        const candidateCollection = resolveCollectionName(repoPath);
        const candidateSnapshotPath = FileSynchronizer.getSnapshotPathForGeneration(repoPath, candidateCollection);
        assert.equal(fs.readFileSync(snapshotPath, "utf8"), staleSnapshot);
        assert.equal(fs.existsSync(candidateSnapshotPath), true);
        const verifier = new FileSynchronizer(repoPath, [], [".ts"], {
            checkpointIdentity: candidateCollection,
            checkpointAuthority: {
                collectionName: candidateCollection,
                markerRunId: harness.publishedMarker?.runId ?? 'missing-run-id',
                indexPolicyHash: harness.publishedMarker?.indexPolicyHash ?? 'a'.repeat(64),
            },
        });
        await verifier.initialize(undefined, undefined, { requireExistingCheckpoint: true });
        const firstFreshnessCheck = await verifier.prepareChanges({ forceFullHash: true });
        assert.deepEqual(firstFreshnessCheck.changes.added, []);
        assert.deepEqual(firstFreshnessCheck.changes.removed, []);
        assert.deepEqual(firstFreshnessCheck.changes.modified, []);
        assert.equal(harness.indexedSnapshots, 1);
        const checkpoint = await verifier.inspectOwnedSnapshot();
        assert.equal(checkpoint.status, "valid");
        if (checkpoint.status !== "valid") return;
        assert.deepEqual(harness.publishedPolicyBinding?.publication, {
            activationId: harness.publishedPolicyBinding?.publication?.activationId,
            sourceCheckpoint: {
                collectionName: candidateCollection,
                markerRunId: harness.publishedMarker?.runId,
                indexPolicyHash: harness.publishedMarker?.indexPolicyHash,
                merkleRoot: checkpoint.merkleRoot,
                documentDigest: checkpoint.documentDigest,
            },
            graph: {
                kind: "relationship_manifest_v2",
                manifestHash: "relationship-manifest-hash",
            },
            receipt: {
                ownerId: acquired.lease.ownerId,
                generation: acquired.lease.generation,
                operationId: acquired.lease.operationId,
            },
        });
        assert.match(
            harness.publishedPolicyBinding?.publication?.activationId ?? "",
            /^[0-9a-f-]{36}$/,
        );
    });
});

test("completed full indexing hands the candidate watcher checkpoint to source authority before lifecycle completion", async () => {
    await withTempRepo(async (repoPath) => {
        const coordinator = new MutationLeaseCoordinator({
            stateDir: path.join(path.dirname(repoPath), "watcher-handoff-leases"),
            ownerId: "watcher-handoff-owner",
        });
        const acquired = coordinator.acquire(repoPath, "reindex");
        assert.equal(acquired.acquired, true);
        if (!acquired.acquired) return;

        let candidateWatcherBound = false;
        let sourceHandoffBarrier: FullIndexSourceHandoffBarrierInput | undefined;
        let capture: WatcherBootstrapCapture | undefined;
        let handoffCalls = 0;
        let harness!: ReturnType<typeof createFailedIndexingHarness>;
        harness = createFailedIndexingHarness(new Set(), {
            mutationLeaseCoordinator: coordinator,
            beginFullIndexSourceHandoff: (codebasePath, input, mutationLease) => {
                assert.equal(codebasePath, repoPath);
                assert.equal(candidateWatcherBound, false);
                assert.deepEqual(mutationLease, acquired.lease);
                sourceHandoffBarrier = input;
            },
            touchWatchedCodebase: async (codebasePath, candidatePolicy) => {
                assert.ok(sourceHandoffBarrier);
                if (!candidatePolicy) return;
                assert.equal(codebasePath, repoPath);
                assert.ok(candidatePolicy.policyHash.length > 0);
                assert.deepEqual(candidatePolicy.effectiveIgnorePatterns, []);
                candidateWatcherBound = true;
            },
            indexCodebase: async () => {
                assert.equal(candidateWatcherBound, true);
                return completedIndexResult();
            },
            captureWatcherBootstrap: (codebasePath, candidatePolicyHash) => {
                assert.equal(codebasePath, repoPath);
                capture = Object.freeze({
                    canonicalRoot: repoPath,
                    watcherGeneration: 7,
                    observedEventEpoch: 3,
                    candidatePolicyHash,
                });
                return capture;
            },
            completeFullIndexSourceHandoff: async (codebasePath, input, mutationLease) => {
                handoffCalls += 1;
                assert.equal(codebasePath, repoPath);
                assert.equal(harness.lifecycle, "indexing");
                assert.deepEqual(harness.publicationEvents, [
                    "marker:completed",
                    "policy:publish",
                    "navigation:publish:candidate-generation",
                ]);
                assert.deepEqual(input.capture, capture);
                assert.equal(input.candidatePolicyHash, capture?.candidatePolicyHash);
                assert.equal(input.provenGeneration.marker.runId, sourceHandoffBarrier?.markerRunId);
                assert.equal(input.provenGeneration.collectionName, resolveCollectionName(repoPath));
                assert.equal(input.provenGeneration.marker.indexStatus, "completed");
                assert.equal(input.provenGeneration.marker.indexPolicyHash, capture?.candidatePolicyHash);
                assert.ok(input.checkpointObservation.length > 0);
                assert.deepEqual(mutationLease, acquired.lease);
                return true;
            },
        });

        try {
            await harness.handler.startBackgroundIndexing(
                repoPath,
                true,
                undefined,
                acquired.lease,
            );
        } finally {
            coordinator.release(acquired.lease);
        }

        assert.equal(handoffCalls, 1);
        assert.equal(harness.lifecycle, "indexed");
        assert.equal(harness.indexedSnapshots, 1);
    });
});

test("background reindex rejects an ABA source mismatch between indexed bytes and checkpoint", async () => {
    await withTempRepo(async (repoPath) => {
        const sourcePath = path.join(repoPath, "index.ts");
        const baselineSynchronizer = new FileSynchronizer(repoPath, [], [".ts"]);
        await baselineSynchronizer.initialize();
        const snapshotPath = FileSynchronizer.getSnapshotPathForCodebase(repoPath);
        const baselineSnapshot = fs.readFileSync(snapshotPath, "utf8");
        const harness = createFailedIndexingHarness(new Set(), {
            indexCodebase: async () => {
                const indexedContent = "export const value = 2;\n";
                fs.writeFileSync(sourcePath, indexedContent, "utf8");
                const indexedHash = crypto.createHash("sha256").update(indexedContent).digest("hex");
                fs.writeFileSync(sourcePath, "export const value = 1;\n", "utf8");
                return {
                    indexedFiles: 1,
                    totalChunks: 1,
                    status: "completed",
                    indexedFileHashes: new Map([["index.ts", indexedHash]]),
                };
            },
        });

        await harness.handler.startBackgroundIndexing(repoPath, true);

        assert.equal(fs.readFileSync(snapshotPath, "utf8"), baselineSnapshot);
        assert.equal(harness.indexedSnapshots, 0);
        assert.equal(harness.failedSnapshots.length, 1);
        assert.deepEqual(harness.publicationEvents, ["navigation:discard:candidate-generation"]);
    });
});

test("background reindex does not publish authority when checkpoint acknowledgement fails after commit", async () => {
    await withTempRepo(async (repoPath) => {
        const sourcePath = path.join(repoPath, "index.ts");
        const baselineSynchronizer = new FileSynchronizer(repoPath, [], [".ts"]);
        await baselineSynchronizer.initialize();
        fs.writeFileSync(sourcePath, "export const value = 2;\n", "utf8");

        const coordinator = new MutationLeaseCoordinator({
            stateDir: path.join(path.dirname(repoPath), "checkpoint-commit-ack-leases"),
            ownerId: "checkpoint-commit-ack-owner",
        });
        const acquired = coordinator.acquire(repoPath, "reindex");
        assert.equal(acquired.acquired, true);
        if (!acquired.acquired) return;

        const originalPrepareChanges = FileSynchronizer.prototype.prepareChanges;
        FileSynchronizer.prototype.prepareChanges = async function prepareWithFailedAcknowledgement(options) {
            const prepared = await originalPrepareChanges.call(this, options);
            return {
                ...prepared,
                commit: async (...args) => {
                    const receipt = await prepared.commit(...args);
                    throw new SynchronizerCheckpointPublicationError(
                        "checkpoint acknowledgement failed",
                        receipt,
                        new Error("checkpoint acknowledgement failed"),
                    );
                },
                stageCheckpoint: async (...args) => {
                    const staged = await prepared.stageCheckpoint(...args);
                    const receipt: import("@zokizuan/satori-core").PreparedFileChangeCommitReceipt = {
                        status: 'committed',
                        checkpointVersion: 1,
                        merkleRoot: staged.merkleRoot,
                    };
                    throw new SynchronizerCheckpointPublicationError(
                        "checkpoint acknowledgement failed",
                        receipt,
                        new Error("checkpoint acknowledgement failed"),
                    );
                },
            };
        };

        const existingCollections = new Set<string>();
        const harness = createFailedIndexingHarness(existingCollections, {
            mutationLeaseCoordinator: coordinator,
            indexCodebase: async () => completedIndexResult({ "index.ts": "export const value = 2;\n" }),
        });
        const candidateCollection = `${resolveCollectionName(repoPath)}__gen_checkpoint_ack`;

        try {
            await harness.handler.startBackgroundIndexing(
                repoPath,
                true,
                candidateCollection,
                acquired.lease,
            );
        } finally {
            FileSynchronizer.prototype.prepareChanges = originalPrepareChanges;
            coordinator.release(acquired.lease);
        }

        assert.equal(harness.authorityEvents.includes("restore"), false);
        assert.equal(harness.registeredSynchronizers, 0);
        assert.deepEqual(harness.publishedSnapshots, []);
        assert.equal(harness.failedSnapshots.length, 1);
        assert.deepEqual(harness.publicationEvents, ["navigation:discard:candidate-generation"]);
        assert.equal(
            fs.existsSync(FileSynchronizer.getSnapshotPathForGeneration(repoPath, candidateCollection)),
            false,
        );
    });
});

test("limit_reached indexing publishes no synchronizer checkpoint or ignore signature", async () => {
    await withTempRepo(async (repoPath) => {
        let ignoreSignatureWrites = 0;
        const harness = createFailedIndexingHarness(new Set(), {
            indexCodebase: async () => partialIndexResult(2),
            recordCurrentIgnoreControlSignature: async () => {
                ignoreSignatureWrites += 1;
            },
        });

        await harness.handler.startBackgroundIndexing(repoPath, false);

        assert.equal(harness.indexedSnapshots, 1);
        assert.equal(harness.registeredSynchronizers, 0);
        assert.equal(ignoreSignatureWrites, 0);
        assert.equal(fs.existsSync(FileSynchronizer.getSnapshotPathForCodebase(repoPath)), false);
        assert.deepEqual(harness.publicationEvents, ["policy:publish", "marker:limit_reached"]);
    });
});

test("background reindex leaves the prior source checkpoint unchanged when authority publication fails", async () => {
    await withTempRepo(async (repoPath) => {
        const sourcePath = path.join(repoPath, "index.ts");
        const staleSynchronizer = new FileSynchronizer(repoPath, [], [".ts"]);
        await staleSynchronizer.initialize();
        const snapshotPath = FileSynchronizer.getSnapshotPathForCodebase(repoPath);
        const staleSnapshot = fs.readFileSync(snapshotPath, "utf8");
        fs.writeFileSync(sourcePath, "export const value = 2;\n", "utf8");

        const coordinator = new MutationLeaseCoordinator({
            stateDir: path.join(path.dirname(repoPath), "checkpoint-publication-failure-leases"),
            ownerId: "checkpoint-publication-failure-owner",
        });
        const acquired = coordinator.acquire(repoPath, "reindex");
        assert.equal(acquired.acquired, true);
        if (!acquired.acquired) return;
        const harness = createFailedIndexingHarness(new Set(), {
            mutationLeaseCoordinator: coordinator,
            indexCodebase: async () => completedIndexResult({ "index.ts": "export const value = 2;\n" }),
            publishNavigationCandidate: async () => {
                throw new Error("navigation pointer publication failed");
            },
        });

        const candidateCollection = `${resolveCollectionName(repoPath)}__gen_candidate`;
        try {
            await harness.handler.startBackgroundIndexing(
                repoPath,
                true,
                candidateCollection,
                acquired.lease,
            );
        } finally {
            coordinator.release(acquired.lease);
        }

        assert.equal(fs.readFileSync(snapshotPath, "utf8"), staleSnapshot);
        const verifier = new FileSynchronizer(repoPath, [], [".ts"]);
        await verifier.initialize();
        const pending = await verifier.prepareChanges();
        assert.deepEqual(pending.changes.modified, ["index.ts"]);
        assert.equal(harness.indexedSnapshots, 0);
        assert.equal(
            fs.existsSync(FileSynchronizer.getSnapshotPathForGeneration(repoPath, candidateCollection)),
            false,
        );
    });
});

test("background reindex retains committed authority when lifecycle acknowledgement fails", async () => {
    await withTempRepo(async (repoPath) => {
        const sourcePath = path.join(repoPath, "index.ts");
        const staleSynchronizer = new FileSynchronizer(repoPath, [], [".ts"]);
        await staleSynchronizer.initialize();
        const snapshotPath = FileSynchronizer.getSnapshotPathForCodebase(repoPath);
        fs.writeFileSync(sourcePath, "export const value = 2;\n", "utf8");

        const coordinator = new MutationLeaseCoordinator({
            stateDir: path.join(path.dirname(repoPath), "checkpoint-acknowledgement-leases"),
            ownerId: "checkpoint-acknowledgement-owner",
        });
        const acquired = coordinator.acquire(repoPath, "reindex");
        assert.equal(acquired.acquired, true);
        if (!acquired.acquired) return;
        let checkpointObserved = false;
        const existingCollections = new Set<string>();
        const harness = createFailedIndexingHarness(existingCollections, {
            mutationLeaseCoordinator: coordinator,
            indexCodebase: async () => completedIndexResult({ "index.ts": "export const value = 2;\n" }),
            recordCurrentIgnoreControlSignature: async () => {
                const verifier = new FileSynchronizer(repoPath, [], [".ts"], {
                    checkpointIdentity: candidateCollection,
                    checkpointAuthority: {
                        collectionName: candidateCollection,
                        markerRunId: harness.publishedMarker?.runId ?? 'missing-run-id',
                        indexPolicyHash: harness.publishedMarker?.indexPolicyHash ?? 'a'.repeat(64),
                    },
                });
                await verifier.initialize(undefined, undefined, { requireExistingCheckpoint: true });
                const pending = await verifier.prepareChanges({ forceFullHash: true });
                checkpointObserved = pending.changes.modified.length === 0;
                throw new Error("ignore-control acknowledgement failed");
            },
        });
        const candidateCollection = `${resolveCollectionName(repoPath)}__gen_candidate`;

        try {
            await harness.handler.startBackgroundIndexing(
                repoPath,
                true,
                candidateCollection,
                acquired.lease,
            );
        } finally {
            coordinator.release(acquired.lease);
        }

        assert.equal(checkpointObserved, true);
        assert.equal(existingCollections.has(candidateCollection), true);
        assert.equal(harness.authorityEvents.includes("restore"), false);
        assert.equal(harness.publicationEvents.includes("navigation:discard:candidate-generation"), false);
        assert.deepEqual(harness.publishedSnapshots, [{ status: "completed", collectionName: candidateCollection }]);
        assert.equal(fs.existsSync(snapshotPath), true);
        assert.equal(
            fs.existsSync(FileSynchronizer.getSnapshotPathForGeneration(repoPath, candidateCollection)),
            true,
        );
    });
});

test("background indexing resolves create policy normally and force reindex policy without persisted authority", async () => {
    await withTempRepo(async (repoPath) => {
        const createHarness = createFailedIndexingHarness(new Set(), {
            indexCodebase: async () => completedIndexResult(),
        });

        await createHarness.handler.startBackgroundIndexing(repoPath, false);

        assert.equal(createHarness.standardPolicyResolutionCalls, 1);
        assert.equal(createHarness.reindexPolicyResolutionCalls, 0);

        const reindexHarness = createFailedIndexingHarness(new Set(), {
            indexCodebase: async () => completedIndexResult(),
        });

        await reindexHarness.handler.startBackgroundIndexing(repoPath, true);

        assert.equal(reindexHarness.standardPolicyResolutionCalls, 0);
        assert.equal(reindexHarness.reindexPolicyResolutionCalls, 1);
    });
});

test("background indexing acknowledges the control signature captured with its candidate policy", async () => {
    await withTempRepo(async (repoPath) => {
        let acknowledgedSignature: string | undefined;
        const harness = createFailedIndexingHarness(new Set(), {
            indexCodebase: async () => completedIndexResult(),
            recordCurrentIgnoreControlSignature: async (observedSignature) => {
                acknowledgedSignature = observedSignature;
            },
        });

        await harness.handler.startBackgroundIndexing(repoPath, false);

        assert.equal(acknowledgedSignature, await computeIndexPolicyControlSignature(repoPath));
    });
});

test("background indexing rejects candidate activation when root policy controls drift after resolution", async () => {
    await withTempRepo(async (repoPath) => {
        const ignorePath = path.join(repoPath, '.satoriignore');
        fs.writeFileSync(ignorePath, 'data/\n', 'utf8');
        const candidateControlSignature = await computeIndexPolicyControlSignature(repoPath);
        let acknowledgedSignature: string | undefined;
        let watcherTouches = 0;
        let watcherRestores = 0;
        let watcherRemovals = 0;
        const harness = createFailedIndexingHarness(new Set(), {
            indexCodebase: async () => {
                fs.writeFileSync(ignorePath, '# pattern removed\n', 'utf8');
                return completedIndexResult();
            },
            recordCurrentIgnoreControlSignature: async (observedSignature) => {
                acknowledgedSignature = observedSignature;
            },
            touchWatchedCodebase: async () => {
                watcherTouches += 1;
            },
            restoreActiveWatcherPolicy: async () => {
                watcherRestores += 1;
                return true;
            },
            unwatchCodebase: async () => {
                watcherRemovals += 1;
            },
        });

        await harness.handler.startBackgroundIndexing(repoPath, false);

        assert.equal(acknowledgedSignature, undefined);
        assert.equal(harness.resolvedPolicyObservations.length, 1);
        assert.deepEqual(harness.resolvedPolicyObservations[0]?.fileBasedIgnorePatterns, ['data/']);
        assert.equal(harness.resolvedPolicyObservations[0]?.controlSignature, candidateControlSignature);
        assert.notEqual(await computeIndexPolicyControlSignature(repoPath), candidateControlSignature);
        assert.deepEqual(harness.publicationEvents, ['navigation:discard:candidate-generation']);
        assert.equal(harness.publishedMarker, null);
        assert.equal(harness.indexedSnapshots, 0);
        assert.equal(watcherTouches, 1);
        assert.equal(watcherRestores, 0);
        assert.equal(watcherRemovals, 1);
        assert.equal(harness.failedSnapshots.length, 1);
        assert.match(harness.failedSnapshots[0]?.errorMessage ?? '', /index_policy_changed/);
    });
});

test("background indexing rejects policy drift during call-graph rebuild before candidate authority publication", async () => {
    await withTempRepo(async (repoPath) => {
        const ignorePath = path.join(repoPath, '.satoriignore');
        fs.writeFileSync(ignorePath, 'data/\n', 'utf8');
        const candidateControlSignature = await computeIndexPolicyControlSignature(repoPath);
        let rebuildEnteredResolve!: () => void;
        let releaseRebuild!: () => void;
        const rebuildEntered = new Promise<void>((resolve) => {
            rebuildEnteredResolve = resolve;
        });
        const rebuildBarrier = new Promise<void>((resolve) => {
            releaseRebuild = resolve;
        });
        let acknowledgedSignature: string | undefined;
        let watcherTouches = 0;
        let watcherRestores = 0;
        let watcherRemovals = 0;
        const harness = createFailedIndexingHarness(new Set(), {
            indexCodebase: async () => completedIndexResult(),
            rebuildCallGraphForIndex: async () => {
                rebuildEnteredResolve();
                await rebuildBarrier;
            },
            recordCurrentIgnoreControlSignature: async (observedSignature) => {
                acknowledgedSignature = observedSignature;
            },
            touchWatchedCodebase: async () => {
                watcherTouches += 1;
            },
            restoreActiveWatcherPolicy: async () => {
                watcherRestores += 1;
                return true;
            },
            unwatchCodebase: async () => {
                watcherRemovals += 1;
            },
        });

        const worker = harness.handler.startBackgroundIndexing(repoPath, false);
        await rebuildEntered;
        fs.writeFileSync(ignorePath, '# pattern removed during call-graph rebuild\n', 'utf8');
        releaseRebuild();
        await worker;

        assert.equal(acknowledgedSignature, undefined);
        assert.equal(harness.resolvedPolicyObservations[0]?.controlSignature, candidateControlSignature);
        assert.notEqual(await computeIndexPolicyControlSignature(repoPath), candidateControlSignature);
        assert.deepEqual(harness.publicationEvents, ['navigation:discard:candidate-generation']);
        assert.equal(harness.publishedMarker, null);
        assert.equal(harness.indexedSnapshots, 0);
        assert.equal(watcherTouches, 1);
        assert.equal(watcherRestores, 0);
        assert.equal(watcherRemovals, 1);
        assert.equal(harness.failedSnapshots.length, 1);
        assert.match(harness.failedSnapshots[0]?.errorMessage ?? '', /index_policy_changed/);
    });
});

test("force reindex continues when retired authority prevents optional previous-generation proof", async () => {
    await withTempRepo(async (repoPath) => {
        const harness = createFailedIndexingHarness(new Set([resolveCollectionName(repoPath)]), {
            previousIndexedInfo: {
                status: "indexed",
                indexStatus: "completed",
                fingerprintSource: "verified",
                indexFingerprint: RUNTIME_FINGERPRINT,
                collectionName: resolveCollectionName(repoPath),
                indexedFiles: 1,
                totalChunks: 1,
            },
            proveVectorGenerationError: new Error("index policy v2 requires reindex"),
            indexCodebase: async () => completedIndexResult(),
        });

        await harness.handler.startBackgroundIndexing(repoPath, true);

        assert.equal(harness.indexedSnapshots, 1);
        assert.equal(harness.failedSnapshots.length, 0);
        assert.equal(harness.reindexPolicyResolutionCalls, 1);
    });
});

test("background indexing publishes partial custom-policy updates without erasing omitted fields", async () => {
    await withTempRepo(async (repoPath) => {
        const harness = createFailedIndexingHarness(new Set(), {
            initialCustomExtensions: ['.foo'],
            initialCustomIgnorePatterns: ['private/**'],
            indexCodebase: async () => completedIndexResult(),
        });

        await harness.handler.startBackgroundIndexing(
            repoPath,
            false,
            undefined,
            undefined,
            undefined,
            { customIgnorePatterns: ['generated/**'] },
        );

        assert.deepEqual(harness.publishedCustomExtensions, ['.foo']);
        assert.deepEqual(harness.publishedCustomIgnorePatterns, ['generated/**']);
    });
});

test("background indexing preserves the previous proven collection when navigation publication fails", async () => {
    await withTempRepo(async (repoPath) => {
        const previousCollection = resolveCollectionName(repoPath);
        const stagedCollection = `${previousCollection}__gen_candidate`;
        const existingCollections = new Set([previousCollection]);
        const harness = createFailedIndexingHarness(existingCollections, {
            initialCustomExtensions: ['.foo'],
            initialCustomIgnorePatterns: ['private/**'],
            indexCodebase: async () => completedIndexResult(),
            previousIndexedInfo: {
                status: "indexing",
                indexedFiles: 3,
                totalChunks: 9,
                indexStatus: "completed",
                indexFingerprint: RUNTIME_FINGERPRINT,
                fingerprintSource: "verified",
                collectionName: previousCollection,
            },
            rebuildCallGraphForIndex: async () => {
                throw new Error("navigation publication failed");
            },
            pruneIndexedCollectionFamily: async (keepCollectionName) => {
                const dropped: string[] = [];
                for (const collectionName of Array.from(existingCollections)) {
                    if (collectionName !== keepCollectionName) {
                        existingCollections.delete(collectionName);
                        harness.droppedCollections.push(collectionName);
                        dropped.push(collectionName);
                    }
                }
                return dropped;
            },
        });

        await harness.handler.startBackgroundIndexing(
            repoPath,
            true,
            stagedCollection,
            undefined,
            undefined,
            { customIgnorePatterns: ['generated/**'] },
        );

        assert.equal(existingCollections.has(previousCollection), true);
        assert.equal(existingCollections.has(stagedCollection), false);
        assert.deepEqual(harness.droppedCollections, [stagedCollection]);
        assert.deepEqual(harness.publishedSnapshots, [{ status: "completed", collectionName: previousCollection }]);
        assert.deepEqual(harness.failedSnapshots, []);
        assert.deepEqual(harness.publicationEvents, ["navigation:discard:candidate-generation"]);
    });
});

test("background indexing restores the sealed previous policy when navigation pointer publication fails", async () => {
    await withTempRepo(async (repoPath) => {
        const coordinator = new MutationLeaseCoordinator({
            stateDir: path.join(path.dirname(repoPath), 'sealed-rollback-lease-state'),
            ownerId: 'sealed-rollback-owner',
        });
        const acquired = coordinator.acquire(repoPath, 'reindex');
        assert.equal(acquired.acquired, true);
        if (!acquired.acquired) return;
        const previousCollection = resolveCollectionName(repoPath);
        const stagedCollection = `${previousCollection}__gen_candidate`;
        const existingCollections = new Set([previousCollection]);
        const harness = createFailedIndexingHarness(existingCollections, {
            mutationLeaseCoordinator: coordinator,
            initialCustomExtensions: ['.foo'],
            initialCustomIgnorePatterns: ['private/**'],
            indexCodebase: async () => completedIndexResult(),
            previousIndexedInfo: {
                status: "indexing",
                indexedFiles: 3,
                totalChunks: 9,
                indexStatus: "completed",
                indexFingerprint: RUNTIME_FINGERPRINT,
                fingerprintSource: "verified",
                collectionName: previousCollection,
            },
            publishNavigationCandidate: async () => {
                throw new Error("navigation pointer publication failed");
            },
        });

        await harness.handler.startBackgroundIndexing(
            repoPath,
            true,
            stagedCollection,
            acquired.lease,
            undefined,
            { customIgnorePatterns: ['generated/**'] },
        );

        assert.equal(existingCollections.has(previousCollection), true);
        assert.equal(existingCollections.has(stagedCollection), false);
        assert.deepEqual(harness.publishedCustomExtensions, ['.foo']);
        assert.deepEqual(harness.publishedCustomIgnorePatterns, ['private/**']);
        assert.deepEqual(harness.publicationEvents, [
            'marker:completed',
            'policy:publish',
            'navigation:publish:candidate-generation',
            'navigation:discard:candidate-generation',
        ]);
        assert.deepEqual(harness.authorityEvents, ['capture', 'capture', 'restore']);
        assert.deepEqual(harness.publishedSnapshots, [{ status: 'completed', collectionName: previousCollection }]);
        assert.deepEqual(harness.failedSnapshots, []);
    });
});

test("background indexing restores captured absent authority when first navigation publication fails", async () => {
    await withTempRepo(async (repoPath) => {
        const coordinator = new MutationLeaseCoordinator({
            stateDir: path.join(path.dirname(repoPath), "initial-policy-rollback-leases"),
            ownerId: "initial-policy-rollback-owner",
        });
        const acquired = coordinator.acquire(repoPath, "create");
        assert.equal(acquired.acquired, true);
        if (!acquired.acquired) return;
        const collectionName = `${resolveCollectionName(repoPath)}__gen_initial`;
        const existingCollections = new Set<string>();
        const harness = createFailedIndexingHarness(existingCollections, {
            mutationLeaseCoordinator: coordinator,
            indexCodebase: async () => completedIndexResult(),
            publishNavigationCandidate: async () => {
                throw new Error("initial navigation pointer publication failed");
            },
        });

        try {
            await harness.handler.startBackgroundIndexing(
                repoPath,
                false,
                collectionName,
                acquired.lease,
                undefined,
                { customIgnorePatterns: ['generated/**'] },
            );
        } finally {
            coordinator.release(acquired.lease);
        }

        assert.equal(existingCollections.has(collectionName), false);
        assert.deepEqual(harness.publishedCustomExtensions, []);
        assert.deepEqual(harness.publishedCustomIgnorePatterns, []);
        assert.deepEqual(harness.clearedExpectedDocumentDigests, []);
        assert.deepEqual(harness.publicationEvents, [
            'marker:completed',
            'policy:publish',
            'navigation:publish:candidate-generation',
            'navigation:discard:candidate-generation',
        ]);
        assert.deepEqual(harness.authorityEvents, ['capture', 'capture', 'restore']);
    });
});

test("background indexing restores captured authority when a committed policy receipt lacks its digest", async () => {
    await withTempRepo(async (repoPath) => {
        const coordinator = new MutationLeaseCoordinator({
            stateDir: path.join(path.dirname(repoPath), "missing-policy-digest-leases"),
            ownerId: "missing-policy-digest-owner",
        });
        const acquired = coordinator.acquire(repoPath, "create");
        assert.equal(acquired.acquired, true);
        if (!acquired.acquired) return;
        const collectionName = `${resolveCollectionName(repoPath)}__gen_initial`;
        const existingCollections = new Set<string>();
        const harness = createFailedIndexingHarness(existingCollections, {
            mutationLeaseCoordinator: coordinator,
            omitPolicyPublicationDocumentDigest: true,
            indexCodebase: async () => completedIndexResult(),
            publishNavigationCandidate: async () => {
                throw new Error("initial navigation pointer publication failed");
            },
        });

        try {
            await harness.handler.startBackgroundIndexing(
                repoPath,
                false,
                collectionName,
                acquired.lease,
                undefined,
                { customIgnorePatterns: ['generated/**'] },
            );
        } finally {
            coordinator.release(acquired.lease);
        }

        assert.equal(existingCollections.has(collectionName), false);
        assert.deepEqual(harness.publishedCustomIgnorePatterns, []);
        assert.deepEqual(harness.clearedExpectedDocumentDigests, []);
        assert.deepEqual(harness.publicationEvents, [
            'marker:completed',
            'policy:publish',
            'navigation:publish:candidate-generation',
            'navigation:discard:candidate-generation',
        ]);
        assert.deepEqual(harness.authorityEvents, ['capture', 'capture', 'restore']);
        assert.equal(harness.failedSnapshots.length, 1);
    });
});

test("background indexing restores captured authority for every malformed policy receipt digest", async (t) => {
    const invalidDigests = [
        "",
        "abc",
        "A".repeat(64),
        "g".repeat(64),
        ` ${"a".repeat(64)} `,
    ];
    for (const invalidDigest of invalidDigests) {
        await t.test(JSON.stringify(invalidDigest), async () => {
            await withTempRepo(async (repoPath) => {
                const coordinator = new MutationLeaseCoordinator({
                    stateDir: path.join(path.dirname(repoPath), `invalid-policy-digest-${invalidDigest.length}`),
                    ownerId: `invalid-policy-digest-owner-${invalidDigest.length}`,
                });
                const acquired = coordinator.acquire(repoPath, "create");
                assert.equal(acquired.acquired, true);
                if (!acquired.acquired) return;
                const collectionName = `${resolveCollectionName(repoPath)}__gen_initial`;
                const existingCollections = new Set<string>();
                const harness = createFailedIndexingHarness(existingCollections, {
                    mutationLeaseCoordinator: coordinator,
                    policyPublicationDocumentDigest: invalidDigest,
                    indexCodebase: async () => completedIndexResult(),
                    publishNavigationCandidate: async () => {
                        throw new Error("initial navigation pointer publication failed");
                    },
                });

                try {
                    await harness.handler.startBackgroundIndexing(
                        repoPath,
                        false,
                        collectionName,
                        acquired.lease,
                        undefined,
                        { customIgnorePatterns: ["generated/**"] },
                    );
                } finally {
                    coordinator.release(acquired.lease);
                }

                assert.equal(existingCollections.has(collectionName), false);
                assert.deepEqual(harness.clearedExpectedDocumentDigests, []);
                assert.equal(harness.publicationEvents.includes("navigation:discard:candidate-generation"), true);
                assert.deepEqual(harness.authorityEvents, ['capture', 'capture', 'restore']);
            });
        });
    }
});

test("background indexing restores an existing generation when policy commits before acknowledgement fails", async () => {
    await withTempRepo(async (repoPath) => {
        const baselineSynchronizer = new FileSynchronizer(repoPath, [], [".ts"]);
        await baselineSynchronizer.initialize();
        const checkpointPath = FileSynchronizer.getSnapshotPathForCodebase(repoPath);
        const checkpointBefore = fs.readFileSync(checkpointPath, "utf8");
        const coordinator = new MutationLeaseCoordinator({
            stateDir: path.join(path.dirname(repoPath), 'ack-existing-rollback-lease-state'),
            ownerId: 'ack-existing-rollback-owner',
        });
        const acquired = coordinator.acquire(repoPath, 'reindex');
        assert.equal(acquired.acquired, true);
        if (!acquired.acquired) return;
        const previousCollection = resolveCollectionName(repoPath);
        const stagedCollection = `${previousCollection}__gen_candidate`;
        const existingCollections = new Set([previousCollection]);
        const harness = createFailedIndexingHarness(existingCollections, {
            mutationLeaseCoordinator: coordinator,
            initialCustomIgnorePatterns: ['private/**'],
            indexCodebase: async () => completedIndexResult(),
            previousIndexedInfo: {
                status: "indexing",
                indexedFiles: 3,
                totalChunks: 9,
                indexStatus: "completed",
                indexFingerprint: RUNTIME_FINGERPRINT,
                fingerprintSource: "verified",
                collectionName: previousCollection,
            },
            failPolicyPublicationAfterCommit: true,
        });

        await harness.handler.startBackgroundIndexing(
            repoPath,
            true,
            stagedCollection,
            acquired.lease,
            undefined,
            { customIgnorePatterns: ['generated/**'] },
        );

        assert.equal(existingCollections.has(previousCollection), true);
        assert.equal(existingCollections.has(stagedCollection), false);
        assert.deepEqual(harness.droppedCollections, [stagedCollection]);
        assert.deepEqual(harness.publicationEvents, ['marker:completed', 'policy:publish', 'navigation:discard:candidate-generation']);
        assert.deepEqual(harness.authorityEvents, ['capture', 'capture', 'restore']);
        assert.deepEqual(harness.failedSnapshots, []);
        assert.deepEqual(harness.publishedSnapshots, [{ status: 'completed', collectionName: previousCollection }]);
        assert.equal(fs.readFileSync(checkpointPath, "utf8"), checkpointBefore);
    });
});

test("background indexing restores absent authority when initial policy commits before acknowledgement fails", async () => {
    await withTempRepo(async (repoPath) => {
        const coordinator = new MutationLeaseCoordinator({
            stateDir: path.join(path.dirname(repoPath), 'ack-initial-rollback-lease-state'),
            ownerId: 'ack-initial-rollback-owner',
        });
        const acquired = coordinator.acquire(repoPath, 'create');
        assert.equal(acquired.acquired, true);
        if (!acquired.acquired) return;
        const stagedCollection = `${resolveCollectionName(repoPath)}__gen_initial`;
        const existingCollections = new Set<string>();
        const harness = createFailedIndexingHarness(existingCollections, {
            mutationLeaseCoordinator: coordinator,
            indexCodebase: async () => completedIndexResult(),
            failPolicyPublicationAfterCommit: true,
        });

        await harness.handler.startBackgroundIndexing(
            repoPath,
            false,
            stagedCollection,
            acquired.lease,
            undefined,
            { customIgnorePatterns: ['generated/**'] },
        );

        assert.equal(existingCollections.has(stagedCollection), false);
        assert.deepEqual(harness.droppedCollections, [stagedCollection]);
        assert.deepEqual(harness.publicationEvents, ['marker:completed', 'policy:publish', 'navigation:discard:candidate-generation']);
        assert.deepEqual(harness.authorityEvents, ['capture', 'capture', 'restore']);
        assert.equal(harness.failedSnapshots.length, 1);
        assert.equal(fs.existsSync(FileSynchronizer.getSnapshotPathForCodebase(repoPath)), false);
    });
});

test("background indexing does not replace a previous complete generation with limit_reached", async () => {
    await withTempRepo(async (repoPath) => {
        const previousCollection = resolveCollectionName(repoPath);
        const stagedCollection = `${previousCollection}__gen_partial`;
        const existingCollections = new Set([previousCollection]);
        const harness = createFailedIndexingHarness(existingCollections, {
            initialCustomExtensions: ['.foo'],
            initialCustomIgnorePatterns: ['private/**'],
            indexCodebase: async () => partialIndexResult(2),
            previousIndexedInfo: {
                status: "indexing",
                indexedFiles: 3,
                totalChunks: 9,
                indexStatus: "completed",
                indexFingerprint: RUNTIME_FINGERPRINT,
                fingerprintSource: "verified",
                collectionName: previousCollection,
            },
            pruneIndexedCollectionFamily: async (keepCollectionName) => {
                const dropped: string[] = [];
                for (const collectionName of Array.from(existingCollections)) {
                    if (collectionName !== keepCollectionName) {
                        existingCollections.delete(collectionName);
                        harness.droppedCollections.push(collectionName);
                        dropped.push(collectionName);
                    }
                }
                return dropped;
            },
        });

        await harness.handler.startBackgroundIndexing(
            repoPath,
            true,
            stagedCollection,
            undefined,
            undefined,
            { customIgnorePatterns: ['generated/**'] },
        );

        assert.equal(existingCollections.has(previousCollection), true);
        assert.equal(existingCollections.has(stagedCollection), false);
        assert.deepEqual(harness.publishedSnapshots, [{ status: "completed", collectionName: previousCollection }]);
        assert.deepEqual(harness.publicationEvents, []);
        assert.deepEqual(harness.publishedCustomExtensions, ['.foo']);
        assert.deepEqual(harness.publishedCustomIgnorePatterns, ['private/**']);
    });
});

test("background indexing preserves a complete generation after it transitions through sync_completed", async () => {
    await withTempRepo(async (repoPath) => {
        const previousCollection = resolveCollectionName(repoPath);
        const stagedCollection = `${previousCollection}__gen_partial_after_sync`;
        const existingCollections = new Set([previousCollection]);
        const harness = createFailedIndexingHarness(existingCollections, {
            indexCodebase: async () => partialIndexResult(2),
            previousIndexedInfo: {
                status: "sync_completed",
                added: 1,
                removed: 0,
                modified: 1,
                totalChanges: 2,
                indexedFiles: 3,
                totalChunks: 9,
                indexStatus: "completed",
                indexFingerprint: RUNTIME_FINGERPRINT,
                fingerprintSource: "verified",
                collectionName: previousCollection,
            },
            pruneIndexedCollectionFamily: async (keepCollectionName) => {
                const dropped: string[] = [];
                for (const collectionName of Array.from(existingCollections)) {
                    if (collectionName !== keepCollectionName) {
                        existingCollections.delete(collectionName);
                        harness.droppedCollections.push(collectionName);
                        dropped.push(collectionName);
                    }
                }
                return dropped;
            },
        });

        await harness.handler.startBackgroundIndexing(repoPath, true, stagedCollection);

        assert.equal(existingCollections.has(previousCollection), true);
        assert.equal(existingCollections.has(stagedCollection), false);
        assert.deepEqual(harness.droppedCollections, [stagedCollection]);
        assert.deepEqual(harness.publishedSnapshots, [{ status: "completed", collectionName: previousCollection }]);
        assert.deepEqual(harness.publicationEvents, []);
    });
});

test("startBackgroundIndexing deletes failed staged collection", async () => {
    await withTempRepo(async (repoPath) => {
        const stagedCollection = `${resolveCollectionName(repoPath)}__gen_run_failed`;
        const existingCollections = new Set<string>([stagedCollection]);
        const harness = createFailedIndexingHarness(existingCollections);

        await harness.handler.startBackgroundIndexing(repoPath, false, stagedCollection);

        assert.deepEqual(harness.droppedCollections, [stagedCollection]);
        assert.equal(existingCollections.has(stagedCollection), false);
        assert.equal(harness.failedSnapshots.length, 1);
        assert.match(harness.failedSnapshots[0].errorMessage, /boom after staged collection create/);
        assert.equal(harness.completionMarkerClearCalls, 0);
    });
});

test("failed initial create removes its candidate watcher instead of restoring an active watcher", async () => {
    await withTempRepo(async (repoPath) => {
        const stagedCollection = `${resolveCollectionName(repoPath)}__gen_run_failed_watcher`;
        const existingCollections = new Set<string>([stagedCollection]);
        let barrier: FullIndexSourceHandoffBarrierInput | undefined;
        let rejectedBarriers = 0;
        let restoredWatchers = 0;
        let unwatchedRoots = 0;
        const harness = createFailedIndexingHarness(existingCollections, {
            beginFullIndexSourceHandoff: (codebasePath, input) => {
                assert.equal(codebasePath, repoPath);
                barrier = input;
            },
            rejectFullIndexSourceHandoff: (codebasePath, input) => {
                assert.equal(codebasePath, repoPath);
                assert.deepEqual(input, barrier);
                rejectedBarriers += 1;
                return true;
            },
            restoreActiveWatcherPolicy: async () => {
                restoredWatchers += 1;
                return true;
            },
            unwatchCodebase: async (codebasePath) => {
                assert.equal(codebasePath, repoPath);
                unwatchedRoots += 1;
            },
        });

        await harness.handler.startBackgroundIndexing(repoPath, false, stagedCollection);

        assert.ok(barrier);
        assert.equal(rejectedBarriers, 1);
        assert.equal(restoredWatchers, 0);
        assert.equal(unwatchedRoots, 1);
        assert.equal(harness.failedSnapshots.length, 1);
    });
});

test("startBackgroundIndexing keeps stable collection after non-staged failure", async () => {
    await withTempRepo(async (repoPath) => {
        const stableCollection = resolveCollectionName(repoPath);
        const existingCollections = new Set<string>([stableCollection]);
        const { handler, droppedCollections, failedSnapshots } = createFailedIndexingHarness(existingCollections);

        await handler.startBackgroundIndexing(repoPath, false);

        assert.deepEqual(droppedCollections, []);
        assert.equal(existingCollections.has(stableCollection), true);
        assert.equal(failedSnapshots.length, 1);
    });
});

test("startBackgroundIndexing restores captured legacy authority after candidate publication fails", async () => {
    await withTempRepo(async (repoPath) => {
        const coordinator = new MutationLeaseCoordinator({
            stateDir: path.join(path.dirname(repoPath), "legacy-rollback-lease-state"),
            ownerId: "legacy-rollback-owner",
        });
        const acquired = coordinator.acquire(repoPath, "reindex");
        assert.equal(acquired.acquired, true);
        if (!acquired.acquired) return;
        const previousCollection = resolveCollectionName(repoPath);
        const stagedCollection = `${previousCollection}__gen_legacy_rollback`;
        const existingCollections = new Set<string>([previousCollection]);
        const harness = createFailedIndexingHarness(existingCollections, {
            mutationLeaseCoordinator: coordinator,
            legacyRollback: true,
            previousIndexedInfo: {
                indexedFiles: 3,
                totalChunks: 9,
                indexStatus: "completed",
                indexFingerprint: RUNTIME_FINGERPRINT,
                fingerprintSource: "verified",
                collectionName: previousCollection,
            },
            indexCodebase: async () => completedIndexResult(undefined, { totalChunks: 12 }),
            publishNavigationCandidate: async () => {
                throw new Error("failure after candidate authority publication");
            },
        });

        await harness.handler.startBackgroundIndexing(
            repoPath,
            true,
            stagedCollection,
            acquired.lease,
        );

        assert.equal(existingCollections.has(previousCollection), true);
        assert.deepEqual(harness.publishedSnapshots, [{ status: "completed", collectionName: previousCollection }]);
        assert.deepEqual(harness.publicationEvents, [
            "marker:completed",
            "policy:publish",
            "navigation:publish:candidate-generation",
            "navigation:discard:candidate-generation",
        ]);
        assert.deepEqual(harness.authorityEvents, ["capture", "capture", "restore"]);
    });
});

test("startBackgroundIndexing refuses durable authority rollback without a mutation fence", async () => {
    await withTempRepo(async (repoPath) => {
        const previousCollection = resolveCollectionName(repoPath);
        const stagedCollection = `${previousCollection}__gen_unfenced_rollback`;
        const existingCollections = new Set<string>([previousCollection]);
        const harness = createFailedIndexingHarness(existingCollections, {
            previousIndexedInfo: {
                indexedFiles: 3,
                totalChunks: 9,
                indexStatus: "completed",
                indexFingerprint: RUNTIME_FINGERPRINT,
                fingerprintSource: "verified",
                collectionName: previousCollection,
            },
            indexCodebase: async () => completedIndexResult(undefined, { totalChunks: 12 }),
            publishNavigationCandidate: async () => {
                throw new Error("failure after candidate authority publication");
            },
        });

        await harness.handler.startBackgroundIndexing(repoPath, true, stagedCollection);

        assert.deepEqual(harness.authorityEvents, ["capture", "capture"]);
    });
});

test("startBackgroundIndexing does not clean or publish failure after lease loss during cleanup", async () => {
    await withTempRepo(async (repoPath) => {
        const stateDir = path.join(path.dirname(repoPath), "lease-state");
        const coordinator = new MutationLeaseCoordinator({ stateDir, ownerId: "owner-a" });
        const acquired = coordinator.acquire(repoPath, "create");
        assert.equal(acquired.acquired, true);
        if (!acquired.acquired) return;

        const stagedCollection = `${resolveCollectionName(repoPath)}__gen_run_failed`;
        const existingCollections = new Set<string>([stagedCollection]);
        let released = false;
        const { handler, droppedCollections, failedSnapshots } = createFailedIndexingHarness(existingCollections, {
            mutationLeaseCoordinator: coordinator,
            beforeHasCollection: () => {
                if (!released) {
                    released = true;
                    coordinator.release(acquired.lease);
                }
            },
        });

        await handler.startBackgroundIndexing(repoPath, false, stagedCollection, acquired.lease);

        assert.deepEqual(droppedCollections, []);
        assert.equal(existingCollections.has(stagedCollection), true);
        assert.deepEqual(failedSnapshots, []);
    });
});

test("background indexing never restores captured authority after lease loss following candidate publication", async () => {
    await withTempRepo(async (repoPath) => {
        const coordinator = new MutationLeaseCoordinator({
            stateDir: path.join(path.dirname(repoPath), 'rollback-lease-loss-state'),
            ownerId: 'rollback-owner-a',
        });
        const acquired = coordinator.acquire(repoPath, 'create');
        assert.equal(acquired.acquired, true);
        if (!acquired.acquired) return;
        const stagedCollection = `${resolveCollectionName(repoPath)}__gen_lease_loss`;
        const existingCollections = new Set<string>([stagedCollection]);
        const harness = createFailedIndexingHarness(existingCollections, {
            mutationLeaseCoordinator: coordinator,
            indexCodebase: async () => completedIndexResult(),
            publishNavigationCandidate: async () => {
                coordinator.release(acquired.lease);
                throw new Error('candidate publication lost its mutation lease');
            },
        });

        await harness.handler.startBackgroundIndexing(
            repoPath,
            false,
            stagedCollection,
            acquired.lease,
        );

        assert.deepEqual(harness.authorityEvents, ['capture', 'capture']);
        assert.equal(existingCollections.has(stagedCollection), true);
        assert.deepEqual(harness.failedSnapshots, []);
    });
});

test("handleRepairIndex saves the manifest paths verified by repair", async () => {
    await withTempRepo(async (repoPath) => {
        let manifestPaths: string[] | null = null;
        let repairOptions: Record<string, unknown> | undefined;
        const handler = new ManageIndexingHandlers({
            indexMutationPort: testIndexMutationPort({
                repairIndex: async (_codebasePath: string, options?: Record<string, unknown>) => {
                    repairOptions = options;
                    return {
                        status: "ok",
                        message: "repaired",
                        indexedFiles: 1,
                        totalChunks: 2,
                        warnings: [],
                        trackedRelativePaths: ["src/repaired.ts"],
                        collectionName: "snapshot-selected-collection",
                    };
                },
                proveIndexedGeneration: async () => provenRepairGeneration(
                    "snapshot-selected-collection",
                ),
            }),
            sourceFreshnessPort: testSourceFreshnessPort({
                inspectSourceFreshnessCheckpoint: async () => ({
                    status: "valid",
                    documentDigest: "c".repeat(64),
                }),
            }),
            snapshotManager: {
                setCodebaseIndexed: () => undefined,
                setCodebaseIndexManifest: (_codebasePath: string, paths: string[]) => {
                    manifestPaths = paths;
                },
            },
            syncManager: {},
            runtimeFingerprint: RUNTIME_FINGERPRINT,
            manageResponse: (action: string, responsePath: string, status: string, message: string, options?: Record<string, unknown>) => ({
                content: [{ type: "text", text: JSON.stringify({ action, path: responsePath, status, message, ...options }) }],
            }),
            buildRuntimeOwnerConflictResponseIfBlocked: async () => null,
            recoverStaleIndexingStateIfNeeded: async () => undefined,
            getSnapshotIndexingCodebases: () => [],
            getSnapshotCodebaseInfo: () => ({
                status: "indexed",
                lastUpdated: new Date(0).toISOString(),
                collectionName: "snapshot-selected-collection",
                indexFingerprint: RUNTIME_FINGERPRINT,
                fingerprintSource: "verified",
            }),
            getSnapshotIndexedCodebases: () => [],
            buildManageActionBlockedMessage: () => "blocked",
            buildCreateHint: (codebasePath: string) => ({ tool: "manage_index", args: { action: "create", path: codebasePath } }),
            buildStatusHint: (codebasePath: string) => ({ tool: "manage_index", args: { action: "status", path: codebasePath } }),
            getManageRetryAfterMs: () => 2000,
            buildIndexingMetadata: () => undefined,
            buildReindexInstruction: () => "reindex",
            buildManageRequiresReindexHints: () => ({}),
            validateCompletionProof: async () => ({ outcome: "missing_collection" }),
            recoverIndexedSnapshotFromCompletionProof: () => false,
            isLegacyCloudBackend: () => false,
            resolveCollectionName,
            dropLegacyCloudCollectionForCreate: async () => ({}),
            resolveStagedCollectionName: (codebasePath: string, generationId: string) => `${resolveCollectionName(codebasePath)}__gen_${generationId}`,
            buildCollectionLimitMessage: async () => "collection limit",
            manageVectorBackendResponse: (action: string, responsePath: string) => ({
                content: [{ type: "text", text: JSON.stringify({ action, path: responsePath, status: "error" }) }],
            }),
            saveSnapshotIfSupported: () => undefined,
            touchWatchedCodebase: async () => undefined,
            setWriteCollectionOverride: () => undefined,
            loadIndexProfileForCodebase: () => ({ profile: "default" }),
            getContextActiveIgnorePatterns: () => [],
            getContextIndexedExtensions: () => [".ts"],
            canonicalizeCodebasePath: (codebasePath: string) => path.resolve(codebasePath),
            pruneIndexedCollectionFamily: async () => [],
            pruneUnprovenStagedCollectionFamily: async () => [],
            getContextTrackedRelativePaths: () => ["stale/from-context.ts"],
            setIndexingStats: () => undefined,
            rebuildCallGraphForIndex: async () => undefined,
            getSnapshotIndexingProgress: () => undefined,
            clearIndexCompletionMarker: async () => undefined,
            evaluateReindexPreflight: () => ({ allowed: true }),
        } as unknown as ConstructorParameters<typeof ManageIndexingHandlers>[0]);

        const response = await handler.handleRepairIndex({ path: repoPath });
        const payload = JSON.parse(response.content[0].text);

        assert.equal(payload.status, "ok");
        assert.deepEqual(manifestPaths, ["src/repaired.ts"]);
        assert.equal(typeof repairOptions?.onProofUpdate, "function");
        const proofOptions = { ...(repairOptions || {}) };
        delete proofOptions.onProofUpdate;
        assert.deepEqual(proofOptions, {
            snapshotEvidence: {
                status: "verified",
                basis: "verified_snapshot_fingerprint",
                fingerprint: RUNTIME_FINGERPRINT,
            },
            preferredCollectionName: "snapshot-selected-collection",
        });
    });
});

test("handleRepairIndex recovers abandoned indexing before the indexing gate", async () => {
    await withTempRepo(async (repoPath) => {
        let recoverCalls = 0;
        let indexingProbeCalls = 0;
        let stillIndexing = true;
        const handler = new ManageIndexingHandlers({
            indexMutationPort: testIndexMutationPort({
                repairIndex: async () => ({
                    status: "ok",
                    message: "repaired",
                    indexedFiles: 1,
                    totalChunks: 2,
                    warnings: [],
                    trackedRelativePaths: ["src/repaired.ts"],
                    collectionName: "snapshot-selected-collection",
                    proof: {
                        collection: { status: "matched" },
                        snapshot: { status: "matched" },
                        marker: { status: "matched" },
                        fingerprint: { status: "matched" },
                        payload: { status: "matched" },
                        staleRemoteChunks: { status: "matched" },
                        navigation: { status: "not_checked" },
                    },
                }),
                proveIndexedGeneration: async () => provenRepairGeneration(
                    "snapshot-selected-collection",
                ),
            }),
            sourceFreshnessPort: testSourceFreshnessPort({
                inspectSourceFreshnessCheckpoint: async () => ({
                    status: "valid",
                    documentDigest: "c".repeat(64),
                }),
            }),
            snapshotManager: {
                setCodebaseIndexed: () => undefined,
                setCodebaseIndexManifest: () => undefined,
            },
            syncManager: {},
            runtimeFingerprint: RUNTIME_FINGERPRINT,
            manageResponse: (action: string, responsePath: string, status: string, message: string, options?: Record<string, unknown>) => ({
                content: [{ type: "text", text: JSON.stringify({ action, path: responsePath, status, message, ...options }) }],
            }),
            buildRuntimeOwnerConflictResponseIfBlocked: async () => null,
            recoverStaleIndexingStateIfNeeded: async () => {
                recoverCalls += 1;
                stillIndexing = false;
            },
            getSnapshotIndexingCodebases: () => {
                indexingProbeCalls += 1;
                return stillIndexing ? [repoPath] : [];
            },
            getSnapshotCodebaseInfo: () => ({
                status: "indexed",
                collectionName: "snapshot-selected-collection",
                indexFingerprint: RUNTIME_FINGERPRINT,
                fingerprintSource: "verified",
            }),
            buildStatusHint: (codebasePath: string) => ({ tool: "manage_index", args: { action: "status", path: codebasePath } }),
            getManageRetryAfterMs: () => 2000,
            buildIndexingMetadata: () => undefined,
            buildManageActionBlockedMessage: () => "blocked-by-indexing",
            buildReindexInstruction: () => "reindex",
            buildManageRequiresReindexHints: () => ({}),
            buildCreateHint: (codebasePath: string) => ({ tool: "manage_index", args: { action: "create", path: codebasePath } }),
            getContextTrackedRelativePaths: () => [],
            setIndexingStats: () => undefined,
            rebuildCallGraphForIndex: async () => undefined,
            touchWatchedCodebase: async () => undefined,
            saveSnapshotIfSupported: () => undefined,
            getSnapshotIndexingProgress: () => undefined,
            clearIndexCompletionMarker: async () => undefined,
        } as unknown as ConstructorParameters<typeof ManageIndexingHandlers>[0]);

        const response = await handler.handleRepairIndex({ path: repoPath });
        const payload = JSON.parse(response.content[0].text);

        assert.equal(recoverCalls, 1);
        assert.ok(indexingProbeCalls >= 1);
        assert.equal(payload.status, "ok");
        assert.notEqual(payload.reason, "indexing");
    });
});

test("handleRepairIndex does not publish success after lease loss during exact generation proof", async () => {
    await withTempRepo(async (repoPath) => {
        const coordinator = new MutationLeaseCoordinator({
            stateDir: path.join(path.dirname(repoPath), "lease-state"),
            ownerId: "owner-a",
        });
        let indexedCalls = 0;
        let saveCalls = 0;
        const handler = new ManageIndexingHandlers({
            indexMutationPort: testIndexMutationPort({
                repairIndex: async () => ({
                    status: "ok",
                    message: "repaired",
                    indexedFiles: 1,
                    totalChunks: 2,
                    warnings: [],
                    trackedRelativePaths: ["src/repaired.ts"],
                    collectionName: "snapshot-selected-collection",
                }),
                proveIndexedGeneration: async () => {
                    const lease = coordinator.getActiveLease(repoPath);
                    assert.ok(lease);
                    coordinator.release(lease);
                    return provenRepairGeneration("snapshot-selected-collection");
                },
            }),
            snapshotManager: {
                setCodebaseIndexed: () => { indexedCalls += 1; },
                setCodebaseIndexManifest: () => undefined,
            },
            syncManager: {},
            runtimeFingerprint: RUNTIME_FINGERPRINT,
            manageResponse: (action: string, responsePath: string, status: string, message: string) => ({
                content: [{ type: "text", text: JSON.stringify({ action, path: responsePath, status, message }) }],
            }),
            buildRuntimeOwnerConflictResponseIfBlocked: async () => null,
            recoverStaleIndexingStateIfNeeded: async () => undefined,
            getSnapshotIndexingCodebases: () => [],
            getSnapshotCodebaseInfo: () => ({
                status: "indexed",
                collectionName: "snapshot-selected-collection",
                indexFingerprint: RUNTIME_FINGERPRINT,
                fingerprintSource: "verified",
            }),
            buildStatusHint: (codebasePath: string) => ({ tool: "manage_index", args: { action: "status", path: codebasePath } }),
            getManageRetryAfterMs: () => 2000,
            buildIndexingMetadata: () => undefined,
            buildReindexInstruction: () => "reindex",
            buildManageRequiresReindexHints: () => ({}),
            buildCreateHint: (codebasePath: string) => ({ tool: "manage_index", args: { action: "create", path: codebasePath } }),
            getContextTrackedRelativePaths: () => [],
            setIndexingStats: () => undefined,
            rebuildCallGraphForIndex: async () => {
                throw new Error("legacy call graph rebuild must not run");
            },
            touchWatchedCodebase: async () => undefined,
            saveSnapshotIfSupported: () => { saveCalls += 1; },
            getSnapshotIndexingProgress: () => undefined,
            clearIndexCompletionMarker: async () => undefined,
            mutationLeaseCoordinator: coordinator,
        } as unknown as ConstructorParameters<typeof ManageIndexingHandlers>[0]);

        const response = await handler.handleRepairIndex({ path: repoPath });
        const payload = JSON.parse(response.content[0].text);

        assert.equal(payload.status, "error");
        assert.match(payload.message, /mutation lease .* is no longer current/i);
        assert.equal(indexedCalls, 0);
        assert.equal(saveCalls, 0);
    });
});

test("handleRepairIndex durably accepts before repair and commits completed receipt with lifecycle", async () => {
    await withTempRepo(async (repoPath) => {
        let repairPublicationRan = false;
        const harness = createRepairReceiptHarness(repoPath, {
            repairIndex: async (repairOptions) => {
                assert.equal(typeof repairOptions?.assertMutationCurrent, "function");
                assert.equal(typeof repairOptions?.publishMutation, "function");
                assert.equal(repairOptions?.publicationAuthority?.ownerId, "repair-receipt-owner");
                assert.equal(repairOptions?.publicationAuthority?.generation, 1);
                assert.equal(
                    repairOptions?.publicationAuthority?.operationId,
                    harness.coordinator?.getActiveLease(repoPath)?.operationId,
                );
                repairOptions?.publishMutation?.(() => {
                    repairPublicationRan = true;
                });
                return {
                    status: "ok",
                    message: "repaired",
                    indexedFiles: 1,
                    totalChunks: 2,
                    warnings: [],
                    trackedRelativePaths: ["src/repaired.ts"],
                    collectionName: "repair-collection",
                    proof: REPAIR_PROOF,
                };
            },
        });

        const response = await harness.handler.handleRepairIndex({ path: repoPath });
        const payload = JSON.parse(response.content[0].text) as {
            status: string;
            operation?: IndexOperationReceipt;
        };

        assert.equal(payload.status, "ok");
        assert.equal(payload.operation?.phase, "completed");
        assert.deepEqual(
            harness.persisted.map((entry) => entry.phase),
            ["accepted", "proving", "publishing", "completed"],
        );
        assert.equal(harness.persisted.at(-1)?.indexed, true);
        assert.equal(repairPublicationRan, true);
        assert.ok(harness.events.indexOf("save:accepted") < harness.events.indexOf("repair"));
        assert.ok(harness.events.indexOf("save:proving") < harness.events.indexOf("repair"));
        assert.ok(harness.events.indexOf("set:indexed") < harness.events.indexOf("save:completed"));
        assert.equal(harness.coordinator?.getActiveLease(repoPath), undefined);
    });
});

test("handleRepairIndex accepts a relationship-only repair only after exact generation and checkpoint proof", async () => {
    await withTempRepo(async (repoPath) => {
        const proven = provenRepairGeneration();
        const harness = createRepairReceiptHarness(repoPath, {
            repairIndex: async () => ({
                status: "ok",
                message: "relationship navigation repaired",
                indexedFiles: 1,
                totalChunks: 2,
                warnings: [],
                trackedRelativePaths: ["src/repaired.ts"],
                collectionName: proven.collectionName,
                proof: REPAIR_PROOF,
                activatedGeneration: {
                    collectionName: proven.collectionName,
                    markerRunId: proven.marker.runId,
                    sourceCheckpointDocumentDigest: "c".repeat(64),
                    relationshipVersion: RUNTIME_FINGERPRINT.relationshipVersion!,
                    navigation: {
                        generationId: proven.navigation.generationId,
                        sealHash: proven.navigation.navigationSealHash,
                        symbolRegistryManifestHash:
                            proven.navigation.symbolRegistryManifestHash,
                        relationshipManifestHash:
                            proven.navigation.relationshipManifestHash,
                    },
                },
            }),
            proveIndexedGeneration: async () => proven,
        });

        const response = await harness.handler.handleRepairIndex({ path: repoPath });
        const payload = JSON.parse(response.content[0].text) as {
            status: string;
            repairProof?: typeof REPAIR_PROOF;
        };

        assert.equal(payload.status, "ok");
        assert.equal(
            payload.repairProof?.navigation.basis,
            "activated_generation_proven",
        );
        assert.equal(harness.events.includes("rebuild:call-graph"), false);
    });
});

test("handleRepairIndex rejects generic repair success when the effective source checkpoint is invalid", async () => {
    await withTempRepo(async (repoPath) => {
        const harness = createRepairReceiptHarness(repoPath, {
            inspectSourceFreshnessCheckpoint: async () => ({
                status: "corrupt",
            }),
        });

        const response = await harness.handler.handleRepairIndex({ path: repoPath });
        const payload = JSON.parse(response.content[0].text) as {
            status: string;
            message?: string;
            operation?: IndexOperationReceipt;
        };

        assert.equal(payload.status, "error");
        assert.match(payload.message ?? "", /did not preserve a valid source checkpoint/i);
        assert.equal(payload.operation?.phase, "failed");
        assert.equal(harness.persisted.at(-1)?.indexed, false);
    });
});

test("handleRepairIndex refuses repair side effects when accepted receipt is not durable", async () => {
    await withTempRepo(async (repoPath) => {
        const harness = createRepairReceiptHarness(repoPath, { failAcceptedSave: true });

        const response = await harness.handler.handleRepairIndex({ path: repoPath });
        const payload = JSON.parse(response.content[0].text) as {
            status: string;
            operation?: IndexOperationReceipt;
        };

        assert.equal(payload.status, "error");
        assert.equal(payload.operation?.phase, "failed");
        assert.equal(harness.repairCalls, 0);
        assert.deepEqual(harness.persisted.map((entry) => entry.phase), ["failed"]);
        assert.equal(harness.coordinator?.getActiveLease(repoPath), undefined);
    });
});

test("handleRepairIndex publishes blocked receipt when proof requires reindex", async () => {
    await withTempRepo(async (repoPath) => {
        const harness = createRepairReceiptHarness(repoPath, {
            repairIndex: async () => ({
                status: "requires_reindex",
                reason: "requires_reindex",
                message: "fingerprint mismatch",
                proof: {
                    ...REPAIR_PROOF,
                    marker: { status: "failed", basis: "completion_marker_fingerprint_mismatch" },
                    fingerprint: { status: "failed", basis: "completion_marker_fingerprint_mismatch" },
                    payload: { status: "not_checked" },
                    staleRemoteChunks: { status: "not_checked" },
                    navigation: { status: "not_checked" },
                },
            }),
        });

        const response = await harness.handler.handleRepairIndex({ path: repoPath });
        const payload = JSON.parse(response.content[0].text) as {
            status: string;
            operation?: IndexOperationReceipt;
            repairProof?: typeof REPAIR_PROOF;
            hints?: Record<string, unknown>;
        };

        assert.equal(payload.status, "requires_reindex");
        assert.equal(payload.operation?.phase, "blocked");
        assert.equal(payload.repairProof?.marker.status, "failed");
        assert.deepEqual(payload.hints?.nextAction, {
            tool: "manage_index",
            args: { action: "reindex", path: repoPath },
        });
        assert.equal(harness.persisted.at(-1)?.phase, "blocked");
        assert.equal(harness.coordinator?.getActiveLease(repoPath), undefined);
    });
});

test("handleRepairIndex publishes blocked proof-limit receipt without remediation hints", async () => {
    await withTempRepo(async (repoPath) => {
        const harness = createRepairReceiptHarness(repoPath, {
            repairIndex: (async () => ({
                status: "blocked",
                reason: "repair_proof_limit",
                message: "backend cannot prove one stable payload state",
                proof: {
                    ...REPAIR_PROOF,
                    payload: { status: "unproven", basis: "same_state_payload_authority_unavailable" },
                    staleRemoteChunks: { status: "unproven", basis: "same_state_payload_authority_unavailable" },
                    navigation: { status: "not_checked" },
                },
            })) as unknown as (repairOptions?: RepairOptionsLike) => Promise<RepairResult>,
        });

        const response = await harness.handler.handleRepairIndex({ path: repoPath });
        const payload = JSON.parse(response.content[0].text) as {
            version: number;
            status: string;
            reason?: string;
            hints?: Record<string, unknown>;
            operation?: IndexOperationReceipt;
            repairProof?: typeof REPAIR_PROOF;
        };

        assert.equal(payload.status, "blocked");
        assert.equal(payload.reason, "repair_proof_limit");
        assert.equal(payload.operation?.phase, "blocked");
        assert.equal(payload.repairProof?.payload.status, "unproven");
        assert.equal(payload.hints, undefined);
        assert.equal(harness.persisted.at(-1)?.phase, "blocked");
        assert.equal(harness.coordinator?.getActiveLease(repoPath), undefined);
    });
});

test("handleRepairIndex publishes failed receipt when repair throws", async () => {
    await withTempRepo(async (repoPath) => {
        const harness = createRepairReceiptHarness(repoPath, {
            repairIndex: async () => {
                throw new Error("repair exploded");
            },
        });

        const response = await harness.handler.handleRepairIndex({ path: repoPath });
        const payload = JSON.parse(response.content[0].text) as {
            status: string;
            operation?: IndexOperationReceipt;
        };

        assert.equal(payload.status, "error");
        assert.equal(payload.operation?.phase, "failed");
        assert.equal(harness.persisted.at(-1)?.phase, "failed");
        assert.equal(harness.coordinator?.getActiveLease(repoPath), undefined);
    });
});

test("handleRepairIndex preserves partial proof when the vector backend fails", async () => {
    await withTempRepo(async (repoPath) => {
        const harness = createRepairReceiptHarness(repoPath, {
            repairIndex: async (repairOptions) => {
                repairOptions?.onProofUpdate?.({
                    ...REPAIR_PROOF,
                    payload: { status: "not_checked" },
                    staleRemoteChunks: { status: "not_checked" },
                    navigation: { status: "not_checked" },
                });
                throw new Error("milvus connection closed during repair proof");
            },
        });

        const response = await harness.handler.handleRepairIndex({ path: repoPath });
        const payload = JSON.parse(response.content[0].text) as {
            status: string;
            code?: string;
            repairProof?: typeof REPAIR_PROOF;
            operation?: IndexOperationReceipt;
        };

        assert.equal(payload.status, "error");
        assert.equal(payload.code, "VECTOR_BACKEND_CONNECTION_CLOSED");
        assert.equal(payload.operation?.phase, "failed");
        assert.equal(payload.repairProof?.collection.status, "matched");
        assert.equal(payload.repairProof?.navigation.status, "not_checked");
        assert.equal(harness.coordinator?.getActiveLease(repoPath), undefined);
    });
});

test("handleRepairIndex treats watcher touch as best effort after navigation proof", async () => {
    await withTempRepo(async (repoPath) => {
        const harness = createRepairReceiptHarness(repoPath, {
            touchWatchedCodebase: async () => {
                throw new Error("watcher touch failed");
            },
        });

        const response = await harness.handler.handleRepairIndex({ path: repoPath });
        const payload = JSON.parse(response.content[0].text) as {
            status: string;
            message: string;
            repairProof?: typeof REPAIR_PROOF;
            operation?: IndexOperationReceipt;
        };

        assert.equal(payload.status, "ok");
        assert.equal(payload.operation?.phase, "completed");
        assert.equal(payload.repairProof?.navigation.status, "matched");
        assert.equal(payload.repairProof?.navigation.basis, "activated_generation_proven");
    });
});

test("handleRepairIndex without lease capability does not fabricate a receipt", async () => {
    await withTempRepo(async (repoPath) => {
        const harness = createRepairReceiptHarness(repoPath, { withLease: false });

        const response = await harness.handler.handleRepairIndex({ path: repoPath });
        const payload = JSON.parse(response.content[0].text) as {
            status: string;
            operation?: IndexOperationReceipt;
        };

        assert.equal(payload.status, "ok");
        assert.equal(payload.operation, undefined);
        assert.deepEqual(harness.persisted, []);
        assert.equal(harness.compatibilitySaveCalls, 1);
    });
});
