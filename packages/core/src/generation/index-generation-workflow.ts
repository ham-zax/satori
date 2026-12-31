import { indexForks } from '../navigation/query-index';
import { indexSemanticEvidence } from '../navigation/semantic-delta';
import { selectDeltaSource, snapshotSemanticKeys } from '../navigation/delta-dependencies';
import { previousTypeScriptTargetClaims } from '../relationships/typescript-resolution';
import { registryLookupView, overlayRegistry } from '../navigation/snapshot-index';
import { buildIdentifierPostingsBuffer } from '../navigation/identifier-postings';
import { readNavigationSnapshot, writeNavigationReceipt } from '../navigation/snapshot';
import { IndexingResourcePlanner, type IndexingResourcePlan, type IndexingMemoryStatus, type IndexingProgress } from '../indexing/resources';
/**
 * Phase 4.5 — Core index generation workflow.
 *
 * Owns full-index domain orchestration: candidate generation,
 * generation proof, publication/retention calls, and Core domain
 * results. All dependencies are narrow ports provided by Context; it never
 * acquires authority state by reachability through Context.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { observeGitCheckout, stableGitCheckout, waitForGitIndexLock, type GitCheckout } from './git-checkout';
import { describeReusablePublication } from './storage-maintenance';
import { selectCloserPublication, type PublicationSource } from './publication-reuse';
import { seedIndexFromSibling } from './sibling-seed';
import type {
    IndexCodebaseResult,
    ObservedResolvedIndexPolicy,
    Publication,
    PublicationLease,
    PublicationRef,
} from './contracts';
import type { StagedPublicationNavigation } from '../symbols/sidecar-lifecycle';
import type { SymbolRecord, SymbolRegistryManifestFile } from '../symbols/contracts';
import type { SymbolRegistry } from '../symbols/registry';
import type {
    RelationshipAnalysisEvidence,
    ResolutionProjectAnalyzer,
    ResolutionProjectEvidence,
} from '../relationships';
import { isPerfTraceEnabled, perfSpan, perfTrace } from '../utils/perf-trace';
import { relationshipIndexingProgress } from '../relationships/resolution-work';
import { buildRelationshipDeltaAsync, buildRelationshipsForRegistryAsync, type RelationshipResolutionProgress } from '../relationships';
import type {
    SemanticAuxiliaryFile,
    SemanticProjectAnalyzer,
    SemanticProjectEvidence,
    SemanticProviderCoverage,
    SemanticSourceFile,
} from '../semantic';
import { defaultSemanticLanguageRegistry, type SemanticLanguageRegistry } from '../semantic/descriptor';
import type { LanguageAnalysisPort } from '../language-analysis';
import type { RelationshipRecord } from '../symbols/contracts';

import {
    deleteCollectionWithVerification,
    type VectorFilter,
    type VectorWriteMetricsSnapshot,
} from '../vectordb';
import type { VectorDatabase } from '../vectordb/types';
import type { IndexProfile } from '../config/defaults';
import type { ResolvedIndexPolicy, IndexPolicyRuntimeService } from '../policy/index-policy-runtime-service';
import { IndexPolicyProbeRejections } from '../config/index-policy';
import type { Embedding, EmbeddingOperationMetricsSnapshot } from '../embedding';
import { FileSynchronizer } from '../sync/synchronizer';
import { collectPublicationSourceControls } from './publication-source-controls';
import type { PublicationSourceCheckpoint } from '../sync/snapshot-codec';
import type { IndexAuthorityCoordinator } from './index-authority-coordinator';
import {
    type IndexedSourceFileObservation,
    type ProcessedFileList,
} from '../core/indexing-pipeline';
import type { RootMutationLease } from './root-mutation-coordinator';
import { PublicationActivationError } from './publication-store';
import {
    recordSnapshotPersistenceFailure,
    stagePublicationNavigation,
} from '../symbols/sidecar-lifecycle';
import type { SatoriRepoConfig } from '../config/repo-config';
import { validateRepositoryRelativePath, type RepositoryRelativePath } from '../paths/repository-path';
import type { CustomIndexPolicyUpdate } from './contracts';
import {
    buildPublicationPackageOwnership,
    type PublicationPackageOwnership,
} from '../packages/ownership';

import {
    buildSymbolRegistry,
    readRelationshipSidecar,
    readSymbolRegistrySidecar,
    SYMBOL_REGISTRY_SCHEMA_VERSION,
} from '../symbols';
import {
    assertDescriptorBoundIndexingSupported,
    openRegularFileInsideRoot,
    openRegularFileInsideRootSync,
} from '../sync/root-bound-fs';
import { AtomicIncrementalPublicationUnsupportedError } from './errors';

// ---- Moved private types (Phase 4.5) ----
type NavigationDeltaBuildResult = {
    readonly candidate?: StagedPublicationNavigation;
    readonly state?: CachedNavigationDeltaState;
};
type ReindexByChangeOptions = {
    targetCollectionName?: string;
    assertMutationCurrent?: () => void;
    rootMutationLease?: RootMutationLease;
    publicationSignal?: AbortSignal;
    sourcePublication?: PublicationRef;
    canReadSiblingRoot?: (siblingRoot: string) => boolean;
    onPhaseTiming?: (
        phase:
            | 'publication_source_navigation_load'
            | 'publication_fork'
            | 'publication_payload_delta'
            | 'publication_navigation_checkpoint'
            | 'publication_navigation_delta'
            | 'publication_relationship_load'
            | 'publication_relationship_delta'
            | 'publication_sidecar_stage'
            | 'publication_checkpoint_stage'
            | 'publication_payload_count'
            | 'publication_activation',
        durationMs: number,
    ) => void;
};
type MutationGuardOptions = {
    assertMutationCurrent?: () => void;
    rootMutationLease?: RootMutationLease;
    publicationSignal?: AbortSignal;
    forceReindex?: boolean;
    canReadSiblingRoot?: (siblingRoot: string) => boolean;
    deferPartialPublication?: boolean;
    indexPolicy?: ObservedResolvedIndexPolicy;
    /** Called once when the full-index source scan has finished. */
    onSourceScanCompleted?: () => void;
};
type ReindexByChangeResult = {
    added: number;
    removed: number;
    modified: number;
    changedFiles: string[];
    navigationRecovery?: 'rebuilt' | 'failed';
    collectionName?: string;
    indexedFiles?: number;
    totalChunks?: number;
    indexStatus?: 'completed' | 'limit_reached';
    publicationId?: string;
    indexedPaths?: readonly string[];
};
function boundedProviderFailureMessage(error: unknown): string {
    const message = error instanceof Error ? error.message : String(error);
    const normalized = message.trim() || 'provider failure';
    return normalized.length <= 1024 ? normalized : `${normalized.slice(0, 1021)}...`;
}

function providerCoverageKey(coverage: Pick<SemanticProviderCoverage, 'language' | 'providerId'>): string {
    return `${coverage.language}\0${coverage.providerId}`;
}

function unavailableProviderCoverage(input: {
    language: string;
    providerId: string;
    providerVersion: string;
    environmentConfigId?: string;
    sourceFileCount: number;
    error: unknown;
}): SemanticProviderCoverage {
    return {
        language: input.language,
        providerId: input.providerId,
        providerVersion: input.providerVersion,
        ...(input.environmentConfigId ? { environmentConfigId: input.environmentConfigId } : {}),
        status: 'unavailable',
        sourceFileCount: input.sourceFileCount,
        analyzedSourceFileCount: 0,
        failureReason: 'provider_failure',
        failureMessage: boundedProviderFailureMessage(input.error),
    };
}

type CachedNavigationDeltaState = {
    readonly semanticKeys?: ReadonlyMap<string, string>;
    readonly canonicalRoot: string;
    readonly publicationId: string;
    readonly navigationRoot: string;
    readonly symbolRegistryManifestHash: string;
    readonly relationshipManifestHash: string;
    readonly navigationObservationToken?: string;
    readonly registry: SymbolRegistry;
    readonly records: readonly RelationshipRecord[];
    readonly analysisByFile: Map<string, RelationshipAnalysisEvidence>;
    readonly providerCoverage: readonly SemanticProviderCoverage[];
};

// Warm incremental navigation state trades RAM (a full registry, graph and
// analysis evidence) for sync latency. It is released once syncs stop arriving
// so an idle process does not keep a whole graph resident.
const NAVIGATION_DELTA_STATE_IDLE_MS = 2 * 60_000;

// Delta deletion batches changed paths so the backend commits one delete
// version per batch. Kept small because the backend plans every filter literal
// in the generated SQL, so a huge `relativePath IN (...)` costs more to plan
// than the delete itself.
const DELTA_DELETED_PATH_BATCH_SIZE = 200;

type PreparedSourceChanges = {
    readonly synchronizer: FileSynchronizer;
    readonly preparedChanges: Awaited<ReturnType<FileSynchronizer['prepareChanges']>>;
    readonly resolutionSourceControls: ReadonlySet<string>;
    readonly packageOwnershipSourceControls: ReadonlySet<string>;
};

// ---- Narrow dependency ports ----
export interface IndexGenerationWorkflowPorts {
    indexingResourcePlanner?: Pick<IndexingResourcePlanner, 'createPlan'>;
    recordIndexingMemoryBudget?: (root: string, status: IndexingMemoryStatus) => void;
    isRepositoryVocabularyIndexingEnabled?: () => boolean;
    activatePublication(publication: Publication, lease: RootMutationLease): PublicationRef;
    reserveIndexCandidate(
        canonicalRoot: string,
        collectionName: string,
        lease: RootMutationLease,
    ): void;
    markIndexCandidateCollectionCreated(
        canonicalRoot: string,
        operationId: string,
        lease: RootMutationLease,
    ): void;
    clearIndexCandidate(
        canonicalRoot: string,
        operationId: string,
        lease: RootMutationLease,
    ): void;
    getCurrentPublicationSourceCheckpoint(canonicalRoot: string): {
        ref: PublicationRef;
        checkpoint: PublicationSourceCheckpoint;
        observationToken: string;
    } | null;
    stagePublicationSourceCheckpoint(
        canonicalRoot: string,
        publicationId: string,
        checkpoint: PublicationSourceCheckpoint,
        lease: RootMutationLease,
    ): void;
    stagePublicationPackageOwnership(
        canonicalRoot: string,
        publicationId: string,
        ownership: PublicationPackageOwnership,
        lease: RootMutationLease,
    ): void;
    preparePublicationNavigationRoot(
        canonicalRoot: string,
        publicationId: string,
        lease: RootMutationLease,
    ): string;
    discardUnpublishedPublication(
        canonicalRoot: string,
        publicationId: string,
        lease: RootMutationLease,
    ): void;
    relabelCurrentPublicationGit(
        canonicalRoot: string,
        publicationId: string,
        git: GitCheckout,
        lease: RootMutationLease,
    ): void;
    listReusablePublications(canonicalRoot: string): PublicationSource[];
    hasCurrentPublication?(canonicalRoot: string): boolean;
    canReadSiblingRoot?: (siblingRoot: string) => boolean;
    listSiblingPublications?(
        canonicalRoot: string,
        siblingRoots: readonly string[],
        identity: string,
    ): PublicationSource[];
    acquireSiblingPublicationRead?(
        siblingRoot: string,
        publicationId: string,
    ): PublicationLease | null;
    isPublicationIntact(publication: PublicationRef): Promise<boolean>;
    reactivatePublication(
        canonicalRoot: string,
        publicationId: string,
        git: GitCheckout | null,
        lease: RootMutationLease,
    ): PublicationRef;
    collectPublicationGarbage(
        canonicalRoot: string,
        lease: RootMutationLease,
    ): Promise<string[]>;
    getPublicationNavigation(
        canonicalRoot: string,
        publicationId: string,
    ): { publicationId: string; navigationRoot: string } | null;
    assertResolvedIndexPolicyRoot(codebasePath: string, policy: ResolvedIndexPolicy): void;
    buildPublicationFormat(): Publication['format'];
    buildRootFingerprint(canonicalRoot: string): string;
    canonicalizeCodebasePath(codebasePath: string): string;
    countIndexedPayloadExactly(
            collectionName: string,
            filter: VectorFilter | undefined,
            expectedMaximum?: number,
        ): Promise<number | null>;
    deleteFileChunks(
            collectionName: string,
            relativePath: string,
            assertMutationCurrent?: () => void,
        ): Promise<void>;
    /**
     * Batched form of `deleteFileChunks`. Optional so narrow test doubles that
     * only model the per-file port keep working through the fallback loop.
     */
    deleteFilesChunks?(
            collectionName: string,
            relativePaths: readonly string[],
            assertMutationCurrent?: () => void,
        ): Promise<void>;
    getActiveIgnorePatterns(codebasePath?: string): string[];
    getActiveIndexedCollectionName(codebasePath: string): Promise<string | null>;
    getCodeFiles(
            codebasePath: string,
            indexPolicy?: ResolvedIndexPolicy,
            probeRejections?: IndexPolicyProbeRejections,
        ): Promise<string[]>;
    getIndexedExtensionsForCodebase(codebasePath: string): string[];
    getIsHybrid(): boolean;
    getLanguageRouterVersion(): string;
    getRelationshipVersion(): string;
    getSymbolExtractorVersion(): string;
    isObservedIndexPolicyControlSignatureCurrent(policy: ObservedResolvedIndexPolicy): Promise<boolean>;
    loadIgnorePatterns(codebasePath: string): Promise<void>;
    loadIndexProfileForCodebase(codebasePath: string): SatoriRepoConfig;
    normalizeRelativePathForCodebase(
            codebasePath: string,
            candidatePath: string,
        ): RepositoryRelativePath | null;
    normalizeRelativePathsForCodebase(codebasePath: string, relativePaths: string[]): string[];
    prepareCollection(
            codebasePath: string,
            forceReindex: boolean,
            assertMutationCurrent: (() => void) | undefined,
            collectionName: string,
        ): Promise<void>;
    processFileList(
            filePaths: string[],
            codebasePath: string,
            onFileProcessed: ((filePath: string, fileIndex: number, totalFiles: number) => void) | undefined,
            collectionName: string,
            assertMutationCurrent?: () => void,
            indexPolicy?: ResolvedIndexPolicy,
            resourcePlan?: IndexingResourcePlan,
        ): Promise<ProcessedFileList>;
    refreshRuntimePolicyAuthority(canonicalRoot: string): void;
    resolveCollectionName(codebasePath: string): string;
    resolveIndexPolicyFromCurrentInputs(
            canonicalRoot: string,
            update: CustomIndexPolicyUpdate,
            inheritActiveCustomPolicy: boolean,
            activateRuntimeProfile: boolean,
        ): Promise<ObservedResolvedIndexPolicy>;
    resolveNavigationObservationToken(
            canonicalRoot: string,
            publicationId: string,
        ): string | null;
    resolvePublicationCollectionName(codebasePath: string, publicationId: string): string;
    setIndexProfileForCodebase(codebasePath: string, profile: IndexProfile): void;
    subtractEmbeddingMetrics(
        after: EmbeddingOperationMetricsSnapshot | null,
        before: EmbeddingOperationMetricsSnapshot | null,
    ): EmbeddingOperationMetricsSnapshot | null;
    subtractVectorWriteMetrics(
        after: VectorWriteMetricsSnapshot | null,
        before: VectorWriteMetricsSnapshot | null,
    ): VectorWriteMetricsSnapshot | null;
    summarizeVectorWriteMetrics(
        metrics: VectorWriteMetricsSnapshot | null,
        logicalRows: number,
    ): Record<string, unknown> | null;
    buildIndexPolicyHash(codebasePath: string): string;

    readIndexableFileObservationInsideRoot(
            absoluteFile: string,
            canonicalRoot: string,
            indexPolicy?: ResolvedIndexPolicy,
        ): Promise<{ content: string; sourceHash: string } | null>;
    languageAnalyzer: LanguageAnalysisPort;
    semanticAnalyzer?: SemanticProjectAnalyzer;
    semanticLanguageRegistry?: SemanticLanguageRegistry;
    resolutionAnalyzer?: ResolutionProjectAnalyzer;
    embedding: Embedding;
    vectorDatabase: VectorDatabase & {
        // Optional immutable query projection. The generation owns its lifetime,
        // including failed candidates, pinned readers and eventual retirement.
        stageQueryArtifact?(candidate: {
            navigation: StagedPublicationNavigation;
            collectionName: string;
            totalChunks: number;
            format: Publication['format'];
            policyHash: string;
        }): Promise<void>;
    };
    indexAuthorityCoordinator: IndexAuthorityCoordinator;
    indexPolicyRuntimeService: IndexPolicyRuntimeService;
    getSynchronizerForPublication(
        synchronizerKey: string,
        publicationId: string,
    ): FileSynchronizer | undefined;
    registerSynchronizerForPublication(
        synchronizerKey: string,
        publicationId: string,
        synchronizer: FileSynchronizer,
    ): void;
    getSynchronizerMutationTarget(synchronizerKey: string): string | undefined;
    setSynchronizerMutationTarget(synchronizerKey: string, collectionName: string): void;
    clearSynchronizerMutationTarget(synchronizerKey: string): void;
}

export class IndexGenerationWorkflow {
    private readonly reindexByChangeQueues = new Map<string, Promise<void>>();
    /**
     * Phase 8.4B - the workflow also owns the navigation warm state:
     * the staged-delta WeakMap and the promoted delta, with the complete
     * stage -> promote -> delete lifecycle.
     */
    private navigationDeltaState?: CachedNavigationDeltaState;
    private navigationDeltaStateReleaseTimer?: ReturnType<typeof setTimeout>;
    private readonly preparedNavigationDeltaStates =
        new WeakMap<StagedPublicationNavigation, CachedNavigationDeltaState>();
    // Successful writes retire immediately. Strict failures stay observable
    // until the next sync for this root or the final context drain.
    private readonly pendingDeltaSnapshots = new Map<string, Set<Promise<void>>>();

    constructor(private readonly ports: IndexGenerationWorkflowPorts) {}

    private startPendingDeltaSnapshot(
        canonicalRoot: string,
        preparedNavigation: StagedPublicationNavigation,
    ): void {
        const promise = (async () => {
            try {
                await perfSpan('navigation.sync.snapshot', () => writeNavigationReceipt({
                    publicationId: preparedNavigation.publicationId,
                    navigationRoot: preparedNavigation.navigationRoot,
                    normalizedRootPath: preparedNavigation.normalizedRootPath,
                    symbolRegistryManifestHash: preparedNavigation.manifestHash,
                    relationshipManifestHash: preparedNavigation.relationshipManifestHash,
                }));
            } catch (snapshotError) {
                // Strict mode rethrows here and rejects the tracked promise;
                // the next sync drains it and surfaces the failure. Non-strict
                // recording never throws, so the pack settles fulfilled.
                recordSnapshotPersistenceFailure(preparedNavigation.publicationId, 'sync-snapshot', snapshotError);
            }
        })();
        const pending = this.pendingDeltaSnapshots.get(canonicalRoot) ?? new Set<Promise<void>>();
        this.pendingDeltaSnapshots.set(canonicalRoot, pending);
        pending.add(promise);
        // Attach a rejection handler now, without consuming the failure on the
        // original promise or losing it when another pack starts.
        void promise.then(() => {
            pending.delete(promise);
            if (!pending.size) this.pendingDeltaSnapshots.delete(canonicalRoot);
        }, () => undefined);
    }

    async drainPendingDeltaSnapshots(canonicalRoot?: string): Promise<void> {
        const failures: unknown[] = [];
        for (;;) {
            const batch = Array.from(this.pendingDeltaSnapshots)
                .filter(([root]) => canonicalRoot === undefined || root === canonicalRoot)
                .flatMap(([root, pending]) => Array.from(pending, task => ({ root, pending, task })));
            if (!batch.length) break;
            // Keep the batch visible to overlapping sync and shutdown drains.
            const results = await Promise.allSettled(batch.map(entry => entry.task));
            for (const [index, result] of results.entries()) {
                if (result.status === 'rejected') failures.push(result.reason);
                const { root, pending, task } = batch[index];
                pending.delete(task);
                if (!pending.size && this.pendingDeltaSnapshots.get(root) === pending) {
                    this.pendingDeltaSnapshots.delete(root);
                }
            }
        }
        if (failures.length === 1) throw failures[0];
        if (failures.length) throw new AggregateError(failures, 'Delta snapshot persistence failed');
    }

    private retainNavigationDeltaState(
        state: CachedNavigationDeltaState | undefined,
        releaseWhenIdle = true,
    ): void {
        this.navigationDeltaState = state;
        if (this.navigationDeltaStateReleaseTimer) {
            clearTimeout(this.navigationDeltaStateReleaseTimer);
            this.navigationDeltaStateReleaseTimer = undefined;
        }
        if (!state || !releaseWhenIdle) return;
        this.navigationDeltaStateReleaseTimer = setTimeout(() => {
            if (this.navigationDeltaState === state) this.retainNavigationDeltaState(undefined);
        }, NAVIGATION_DELTA_STATE_IDLE_MS);
        this.navigationDeltaStateReleaseTimer.unref?.();
    }

    public stagePreparedNavigationDelta(
        candidate: StagedPublicationNavigation,
        state: CachedNavigationDeltaState,
    ): void {
        this.preparedNavigationDeltaStates.set(candidate, state);
    }

    public promotePreparedNavigationDelta(
        candidate: StagedPublicationNavigation,
        resolveNavigationObservationToken: () => string | null,
    ): void {
        const preparedDeltaState = this.preparedNavigationDeltaStates.get(candidate);
        const navigationObservationToken = preparedDeltaState
            ? resolveNavigationObservationToken()
            : null;
        if (preparedDeltaState && navigationObservationToken) {
            this.retainNavigationDeltaState({
                ...preparedDeltaState,
                navigationObservationToken,
            });
        }
        this.preparedNavigationDeltaStates.delete(candidate);
    }

    public async stageSymbolRegistryForCompletedIndex(
        codebasePath: string,
        publicationId: string,
        navigationRoot: string,
        symbolRecords: SymbolRecord[],
        symbolManifestFiles: SymbolRegistryManifestFile[],
        observedFileHashes: ReadonlyMap<string, string>,
        assertMutationCurrent?: () => void,
        suppliedAnalysisByFile?: Map<string, RelationshipAnalysisEvidence>,
        indexPolicy?: ResolvedIndexPolicy,
        capturedSources?: readonly IndexedSourceFileObservation[],
        onRelationshipProgress?: (progress: RelationshipResolutionProgress) => void,
        resourcePlan?: IndexingResourcePlan,
        identifierTokensByFile?: ReadonlyMap<string, readonly string[] | null>,
        identifierValidUtf8ByFile?: ReadonlyMap<string, boolean>,
        publicationSignal?: AbortSignal,
        releaseIdentifierTokens = false,
        parallelResolutionReady?: Promise<void>,
    ): Promise<StagedPublicationNavigation | undefined> {
        if (indexPolicy) {
            this.ports.assertResolvedIndexPolicyRoot(codebasePath, indexPolicy);
        }
        const canonicalRoot = indexPolicy?.canonicalRoot ?? this.ports.canonicalizeCodebasePath(codebasePath);
        const manifestFiles = [...symbolManifestFiles].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
        const registryStartedAt = isPerfTraceEnabled() ? performance.now() : undefined;
        const registry = buildSymbolRegistry({
            manifest: {
                schemaVersion: SYMBOL_REGISTRY_SCHEMA_VERSION,
                normalizedRootPath: canonicalRoot,
                rootFingerprint: this.ports.buildRootFingerprint(canonicalRoot),
                indexPolicyHash: indexPolicy?.policyHash ?? this.ports.buildIndexPolicyHash(canonicalRoot),
                languageRouterVersion: this.ports.getLanguageRouterVersion(),
                extractorVersion: this.ports.getSymbolExtractorVersion(),
                relationshipVersion: this.ports.getRelationshipVersion(),
                builtAt: new Date().toISOString(),
                files: manifestFiles,
            },
            symbols: symbolRecords,
        });
        if (registryStartedAt !== undefined) perfTrace('navigation.registry', performance.now() - registryStartedAt);

        const analysisByFile = new Map(suppliedAnalysisByFile ?? []);
        const capturedSourcesByPath = new Map(
            (capturedSources ?? []).map((source) => [source.path, source]),
        );
        for (const file of manifestFiles) {
            const absoluteFile = path.resolve(canonicalRoot, file.path);
            const relativeFromRoot = path.relative(canonicalRoot, absoluteFile);
            if (!relativeFromRoot || relativeFromRoot.startsWith('..') || path.isAbsolute(relativeFromRoot)) {
                throw new Error(`Navigation manifest path '${file.path}' escapes the codebase root.`);
            }
            const capturedSource = capturedSourcesByPath.get(validateRepositoryRelativePath(file.path));
            if (capturedSource && capturedSource.sourceHash !== file.hash) {
                throw new Error(`Source changed before navigation publication for '${file.path}'.`);
            }
            if (analysisByFile.has(file.path)) {
                continue;
            }
            const sourceObservation = await this.ports.readIndexableFileObservationInsideRoot(
                absoluteFile,
                canonicalRoot,
                indexPolicy,
            );
            if (sourceObservation === null) {
                throw new Error(`Navigation source no longer satisfies the active policy for '${file.path}'.`);
            }
            if (sourceObservation.sourceHash !== file.hash) {
                throw new Error(`Source changed before navigation publication for '${file.path}'.`);
            }
            const analysis = await this.ports.languageAnalyzer.analyze({
                content: sourceObservation.content,
                language: file.language,
                relativePath: file.path,
            });
            analysisByFile.set(file.path, {
                moduleBindings: analysis.moduleBindings,
                callSites: analysis.callSites,
                receiverTypeBindings: analysis.receiverTypeBindings,
                pythonFlowFacts: analysis.pythonFlowFacts ?? [],
            });
        }


        // Pre-build the compact identifier-postings binary immediately while the
        // manifest and extracted tokens are ready, so raw token arrays (and any
        // sliced source strings they retain) can be freed before semantic/TS
        // resolution allocates its peak working set.
        let prebuiltIdentifierPostings: { readonly buffer: Buffer | null; readonly buildMs?: number } | undefined;
        if (identifierTokensByFile) {
            const postingsStartedAt = isPerfTraceEnabled() ? performance.now() : undefined;
            const buffer = buildIdentifierPostingsBuffer(
                manifestFiles.map((file) => ({
                    path: file.path,
                    hash: file.hash,
                    tokens: identifierTokensByFile.get(file.path) ?? null,
                    validUtf8: identifierValidUtf8ByFile?.get(file.path) === true,
                })),
            );
            prebuiltIdentifierPostings = {
                buffer,
                buildMs: postingsStartedAt !== undefined ? performance.now() - postingsStartedAt : undefined,
            };
            if (releaseIdentifierTokens && identifierTokensByFile instanceof Map) {
                identifierTokensByFile.clear();
            }
        }

        const semanticCoverageEntries: Array<[string, SemanticProviderCoverage]> = [];
        const resolutionCoverageEntries: Array<[string, SemanticProviderCoverage]> = [];
        const semanticKeys = new Map<string, string>();
        const semanticEvidenceByLanguage = new Map<string, SemanticProjectEvidence>();
        const resolutionEvidenceByLanguage = new Map<string, ResolutionProjectEvidence>();

        const runSemanticAnalysis = async (): Promise<void> => {
            if (!this.ports.semanticAnalyzer) return;
            const semanticRegistry = this.ports.semanticLanguageRegistry ?? defaultSemanticLanguageRegistry;
            const semanticManifestByLanguage = new Map<string, SymbolRegistryManifestFile[]>();
            for (const file of manifestFiles) {
                if (!this.ports.semanticAnalyzer.supportsLanguage(file.language)) {
                    continue;
                }
                const list = semanticManifestByLanguage.get(file.language) ?? [];
                list.push(file);
                semanticManifestByLanguage.set(file.language, list);
            }

            const recordUnavailableProvider = (language: string, sourceFileCount: number, error: unknown): void => {
                const descriptor = semanticRegistry.getDescriptor(language);
                if (!descriptor) {
                    throw new Error(`Semantic provider metadata is unavailable for '${language}'.`);
                }
                const coverage = unavailableProviderCoverage({
                    language,
                    providerId: descriptor.providerId,
                    providerVersion: descriptor.providerVersion,
                    environmentConfigId: descriptor.environmentConfigId,
                    sourceFileCount,
                    error,
                });
                semanticCoverageEntries.push([providerCoverageKey(coverage), coverage]);
                semanticEvidenceByLanguage.set(language, {
                    language,
                    occurrencesByFile: new Map(),
                    coverage,
                });
                console.warn(
                    `[Context] Optional semantic provider '${coverage.providerId}' failed for '${language}'; `
                    + `continuing with degraded relationship coverage: ${coverage.failureMessage}`,
                );
            };
            try {
                for (const [language, semanticFiles] of semanticManifestByLanguage) {
                    const semanticLoopStartedAt = isPerfTraceEnabled() ? performance.now() : undefined;
                    try {
                        // Skip re-reading every source when captured sizes already prove
                        // the provider session would fail; the outcome is the same
                        // degraded coverage analyze() reports for that failure.
                        const capturedSizes = semanticFiles.map((file) => capturedSourcesByPath.get(validateRepositoryRelativePath(file.path))?.sourceStat?.size);
                        const limitFailure = capturedSizes.every((size): size is number => size !== undefined)
                            ? this.ports.semanticAnalyzer.provableLimitFailure?.(language, capturedSizes)
                            : undefined;
                        if (limitFailure !== undefined) {
                            recordUnavailableProvider(language, semanticFiles.length, new Error(limitFailure));
                            continue;
                        }
                        const sourceFiles: SemanticSourceFile[] = [];
                        for (const file of semanticFiles) {
                            const absoluteFile = path.resolve(canonicalRoot, file.path);
                            const sourceObservation = await this.ports.readIndexableFileObservationInsideRoot(
                                absoluteFile,
                                canonicalRoot,
                                indexPolicy,
                            );
                            if (sourceObservation === null) {
                                throw new Error(`Semantic source no longer satisfies the active policy for '${file.path}'.`);
                            }
                            if (sourceObservation.sourceHash !== file.hash) {
                                throw new Error(`Source changed before semantic navigation publication for '${file.path}'.`);
                            }
                            sourceFiles.push({
                                path: file.path,
                                source: sourceObservation.content,
                                sourceHash: sourceObservation.sourceHash,
                            });
                        }

                        const auxiliaryFiles = await this.collectSemanticAuxiliariesForLanguage(
                            canonicalRoot,
                            language,
                            semanticRegistry,
                            observedFileHashes,
                        );
                        const descriptor = semanticRegistry.getDescriptor(language);
                        if (!descriptor) {
                            throw new Error(`Semantic provider metadata is unavailable for '${language}'.`);
                        }
                        try {
                            const evidence = await perfSpan('navigation.semantic', () => this.ports.semanticAnalyzer!.analyze({
                                language,
                                sourceRoot: canonicalRoot,
                                sourceFiles,
                                auxiliaryFiles,
                            }), { language: language, files: sourceFiles.length });
                            const coverage = evidence.coverage ?? {
                                language,
                                providerId: descriptor.providerId,
                                providerVersion: descriptor.providerVersion,
                                environmentConfigId: descriptor.environmentConfigId,
                                status: 'complete' as const,
                                sourceFileCount: sourceFiles.length,
                                analyzedSourceFileCount: sourceFiles.length,
                            };
                            semanticEvidenceByLanguage.set(language, indexSemanticEvidence(
                                semanticKeys, sourceFiles, evidence, coverage,
                            ));
                            semanticCoverageEntries.push([providerCoverageKey(coverage), coverage]);
                        } catch (error) {
                            recordUnavailableProvider(language, sourceFiles.length, error);
                        }
                    } finally {
                        if (semanticLoopStartedAt !== undefined) {
                            perfTrace('navigation.semantic.language', performance.now() - semanticLoopStartedAt, {
                                language, files: semanticFiles.length,
                            });
                        }
                    }
                }
            } finally {
                if (semanticManifestByLanguage.size > 0 && !resourcePlan?.releaseSemanticBeforeResolution) {
                    await this.ports.semanticAnalyzer?.releaseIdleWorker?.().catch(() => undefined);
                }
            }
        };

        const runResolutionAnalysis = async (): Promise<void> => {
            if (!this.ports.resolutionAnalyzer) return;
            for (const language of new Set(manifestFiles.map((file) => file.language))) {
                if (!this.ports.resolutionAnalyzer.supportsLanguage(language)) continue;
                const sourceFileCount = manifestFiles.filter((file) => file.language === language).length;
                try {
                    const evidence = await perfSpan('navigation.resolution', () => this.ports.resolutionAnalyzer!.analyze({
                        rootPath: canonicalRoot,
                        language,
                        registry,
                        resourcePlan,
                        allowPackedClaims: true,
                    }, parallelResolutionReady), { language, files: sourceFileCount });
                    resolutionEvidenceByLanguage.set(language, evidence);
                    const coverage = evidence.coverage ?? {
                        language,
                        providerId: evidence.providerId,
                        providerVersion: evidence.providerVersion,
                        environmentConfigId: evidence.environmentConfigId,
                        status: 'complete' as const,
                        sourceFileCount,
                        analyzedSourceFileCount: sourceFileCount,
                    };
                    if (!(language === 'javascript' && coverage.sourceFileCount === 0 && coverage.status === 'complete')) {
                        resolutionCoverageEntries.push([providerCoverageKey(coverage), coverage]);
                    }
                } catch (error) {
                    let metadata: Awaited<ReturnType<NonNullable<ResolutionProjectAnalyzer['getProviderMetadata']>>>;
                    try {
                        metadata = await this.ports.resolutionAnalyzer.getProviderMetadata?.(language);
                    } catch {
                        metadata = undefined;
                    }
                    if (!metadata) throw error;
                    let ownedFiles: ReadonlySet<string> | undefined;
                    if (language === 'javascript') {
                        const errorOwned = (error as { ownedSourceFiles?: ReadonlySet<string> } | undefined)?.ownedSourceFiles;
                        if (errorOwned) {
                            ownedFiles = errorOwned;
                        } else {
                            try {
                                ownedFiles = await this.ports.resolutionAnalyzer.getOwnedSourceFiles?.({
                                    rootPath: canonicalRoot,
                                    language,
                                    registry,
                                });
                            } catch {
                                ownedFiles = undefined;
                            }
                        }
                    }
                    const unavailableLanguageFiles = ownedFiles ?? new Set(
                        manifestFiles
                            .filter((file) => file.language === language)
                            .map((file) => file.path),
                    );
                    const coverage = unavailableProviderCoverage({
                        language,
                        providerId: metadata.providerId,
                        providerVersion: metadata.providerVersion,
                        ...(metadata.environmentConfigId
                            ? { environmentConfigId: metadata.environmentConfigId }
                            : {}),
                        sourceFileCount: unavailableLanguageFiles.size,
                        error,
                    });
                    resolutionCoverageEntries.push([providerCoverageKey(coverage), coverage]);
                    resolutionEvidenceByLanguage.set(language, {
                        language,
                        providerId: coverage.providerId,
                        providerVersion: coverage.providerVersion,
                        environmentConfigId: coverage.environmentConfigId ?? `unavailable:${coverage.providerId}`,
                        claimsByFile: new Map(),
                        affectedSourceFiles: unavailableLanguageFiles,
                        ...(language === 'javascript' ? { ownedSourceFiles: unavailableLanguageFiles } : {}),
                        coverage,
                    });
                    console.warn(
                        `[Context] Optional resolution provider '${coverage.providerId}' failed for '${language}'; `
                        + `continuing with degraded relationship coverage: ${coverage.failureMessage}`,
                    );
                }
            }
        };

        if (resourcePlan?.releaseSemanticBeforeResolution) {
            await runSemanticAnalysis();
            await this.ports.semanticAnalyzer?.releaseIdleWorker?.();
            await runResolutionAnalysis();
        } else {
            // Semantic (C++/Rust/Go/Java/C#) and resolution (TS/JS) analyze disjoint
            // languages; overlap them when the memory plan permits both workers,
            // draining both before propagating any failure.
            const [semanticOutcome, resolutionOutcome] = await Promise.allSettled([
                runSemanticAnalysis(),
                runResolutionAnalysis(),
            ]);
            if (semanticOutcome.status === 'rejected') throw semanticOutcome.reason;
            if (resolutionOutcome.status === 'rejected') throw resolutionOutcome.reason;
        }

        const providerCoverageByKey = new Map<string, SemanticProviderCoverage>();
        for (const [key, coverage] of semanticCoverageEntries) providerCoverageByKey.set(key, coverage);
        for (const [key, coverage] of resolutionCoverageEntries) providerCoverageByKey.set(key, coverage);

        const relationshipRecords = await perfSpan('navigation.relationships', () => buildRelationshipsForRegistryAsync({
            registry,
            analysisByFile,
            semanticRegistry: this.ports.semanticLanguageRegistry ?? defaultSemanticLanguageRegistry,
            semanticEvidenceByLanguage,
            resolutionEvidenceByLanguage,
        }, { assertCurrent: assertMutationCurrent, onProgress: onRelationshipProgress }));

        assertMutationCurrent?.();
        const result = await perfSpan('navigation.stage', () => stagePublicationNavigation({
            signal: publicationSignal,
            semanticKeys,
            repositoryVocabularyEnabled: this.ports.isRepositoryVocabularyIndexingEnabled?.() ?? false,
            publicationId,
            navigationRoot,
            registry,
            records: relationshipRecords,
            analysisByFile,
            identifierTokensByFile: prebuiltIdentifierPostings ? undefined : identifierTokensByFile,
            identifierValidUtf8ByFile: prebuiltIdentifierPostings ? undefined : identifierValidUtf8ByFile,
            prebuiltIdentifierPostings,
            providerCoverage: [...providerCoverageByKey.values()],
        }));
        this.stagePreparedNavigationDelta(result, {
            semanticKeys,
            canonicalRoot,
            publicationId,
            navigationRoot,
            symbolRegistryManifestHash: result.manifestHash,
            relationshipManifestHash: result.relationshipManifestHash,
            registry,
            records: relationshipRecords,
            analysisByFile,
            providerCoverage: [...providerCoverageByKey.values()],
        });
        console.log(`[Context] 🧭 Staged Publication '${publicationId}' navigation with ${result.symbolCount} symbols across ${result.fileShardCount} symbol shards and ${result.relationshipCount} relationships across ${result.relationshipFileShardCount} relationship shards`);
        return result;
    }


    refreshEmbedding(embedding: Embedding): void {
        this.ports.embedding = embedding;
    }

    refreshVectorDatabase(vectorDatabase: VectorDatabase): void {
        this.ports.vectorDatabase = vectorDatabase;
    }


    private async finalizePreparedCollection(
        collectionName: string,
        assertMutationCurrent?: () => void,
        signal?: AbortSignal,
    ): Promise<void> {
        if (!this.ports.getIsHybrid() || !this.ports.vectorDatabase.finalizeCollectionForSearch) {
            return;
        }
        // Authority publication must remain after this boundary. Before finalization the
        // collection accepts writes but is intentionally neither indexed nor searchable.
        assertMutationCurrent?.();
        await this.ports.vectorDatabase.finalizeCollectionForSearch(collectionName, signal);
    }

    private buildTask2Publication(input: {
        git: GitCheckout | null;
        publicationId: string;
        canonicalRoot: string;
        indexPolicy: ObservedResolvedIndexPolicy;
        collectionName: string;
        indexedFiles: number;
        totalChunks: number;
        status: Publication['status'];
        relationshipManifestHash?: string;
    }): Publication {
        const format = this.ports.buildPublicationFormat();
        return Object.freeze({
            version: 2 as const,
            id: input.publicationId,
            git: input.git,
            canonicalRoot: input.canonicalRoot,
            createdAt: new Date().toISOString(),
            status: input.status,
            policy: Object.freeze({
                profile: input.indexPolicy.profile,
                customExtensions: Object.freeze([...input.indexPolicy.customExtensions]),
                customIgnorePatterns: Object.freeze([...input.indexPolicy.customIgnorePatterns]),
                fileBasedIgnorePatterns: Object.freeze([...input.indexPolicy.fileBasedIgnorePatterns]),
                supportedExtensions: Object.freeze([...input.indexPolicy.supportedExtensions]),
                effectiveIgnorePatterns: Object.freeze([...input.indexPolicy.effectiveIgnorePatterns]),
                policyHash: input.indexPolicy.policyHash,
                controlSignature: input.indexPolicy.controlSignature,
            }),
            format: Object.freeze({ ...format }),
            vector: Object.freeze({
                collectionName: input.collectionName,
                indexedFiles: input.indexedFiles,
                totalChunks: input.totalChunks,
            }),
            packageOwnership: true,
            navigation: input.status === 'complete'
                ? Object.freeze({
                    relativeRoot: 'navigation' as const,
                    ...(input.relationshipManifestHash !== undefined
                        ? { relationshipManifestHash: input.relationshipManifestHash }
                        : {}),
                })
                : null,
        });
    }

    async indexCodebase(
        codebasePath: string,
        progressCallback?: (progress: IndexingProgress) => void,
        options: MutationGuardOptions = {},
        suppliedResourcePlan?: IndexingResourcePlan,
    ): Promise<IndexCodebaseResult> {
        const resourcePlan = suppliedResourcePlan ?? (this.ports.indexingResourcePlanner ?? new IndexingResourcePlanner()).createPlan();
        const originalProgress = progressCallback;
        progressCallback = (progress) => originalProgress?.({ ...progress, memoryBudget: resourcePlan.memoryBudget });
        const { memoryBudget: resourceStatus, ...resourceValues } = resourcePlan;
        perfTrace('index.resource_plan', 0, resourceValues);
        console.log(`[IndexResources] ${resourceStatus.hint}`);
        const operationStartedAt = Date.now();
        const embeddingMetricsBefore = this.ports.embedding.getOperationMetricsSnapshot?.() ?? null;
        const vectorWriteMetricsBefore = this.ports.vectorDatabase.getWriteMetricsSnapshot?.() ?? null;
        let prepareCollectionMs: number;
        let scanFilesMs: number;
        let payloadPipelineMs = 0;
        let finalizeCollectionMs = 0;
        let navigationMs = 0;
        let publicationMs = 0;
        assertDescriptorBoundIndexingSupported();
        if (options.indexPolicy) {
            this.ports.assertResolvedIndexPolicyRoot(codebasePath, options.indexPolicy);
        }
        const mutationLease = options.rootMutationLease;
        if (!mutationLease) {
            throw new Error('Full candidate construction requires the Core-owned root mutation lease.');
        }
        const canonicalRoot = this.ports.canonicalizeCodebasePath(codebasePath);
        if (mutationLease.canonicalRoot !== canonicalRoot) {
            throw new Error(`Full candidate mutation lease does not own '${canonicalRoot}'.`);
        }
        await this.drainPendingDeltaSnapshots(canonicalRoot);
        this.ports.recordIndexingMemoryBudget?.(canonicalRoot, resourcePlan.memoryBudget);
        const publicationId = mutationLease.operationId;
        const initialGit = await observeGitCheckout(canonicalRoot);
        const isHybrid = this.ports.getIsHybrid();
        const searchType = isHybrid === true ? 'hybrid search' : 'semantic search';
        console.log(`[Context] 🚀 Starting to index codebase with ${searchType}: ${codebasePath}`);

        const profileStartedAt = isPerfTraceEnabled() ? performance.now() : undefined;
        if (options.indexPolicy) {
            this.ports.setIndexProfileForCodebase(codebasePath, options.indexPolicy.profile);
        } else {
            this.ports.loadIndexProfileForCodebase(codebasePath);
        }
        if (profileStartedAt !== undefined) perfTrace('index.profile', performance.now() - profileStartedAt);
        const policyStartedAt = isPerfTraceEnabled() ? performance.now() : undefined;
        const indexPolicy = options.indexPolicy
            ?? await this.resolveIndexPolicyForCodebase(codebasePath);
        if (policyStartedAt !== undefined) perfTrace('index.policy', performance.now() - policyStartedAt);

        const canReadSiblingRoot = options.canReadSiblingRoot ?? this.ports.canReadSiblingRoot;
        if (
            canReadSiblingRoot
            && this.ports.listSiblingPublications
            && this.ports.acquireSiblingPublicationRead
        ) {
            const seeded = await seedIndexFromSibling({
                canonicalRoot,
                initialGit,
                indexPolicy,
                forceReindex: options.forceReindex === true,
                publicationSignal: options.publicationSignal,
                assertMutationCurrent: options.assertMutationCurrent,
                onSourceScanCompleted: options.onSourceScanCompleted,
            }, {
                canReadSiblingRoot,
                hasCurrentPublication: (root) => (
                    this.ports.hasCurrentPublication?.(root)
                    ?? this.ports.getCurrentPublicationSourceCheckpoint(root) !== null
                ),
                supportsCollectionFork: () => (
                    this.ports.vectorDatabase.getPublicationCapabilities?.().atomicCandidatePublication !== 'unsupported'
                    && typeof this.ports.vectorDatabase.forkCollection === 'function'
                ),
                buildPublicationFormat: () => this.ports.buildPublicationFormat(),
                listSiblingSources: (root, siblingRoots, identity) => (
                    this.ports.listSiblingPublications!(root, siblingRoots, identity)
                ),
                acquireSiblingRead: (siblingRoot, siblingPublicationId) => (
                    this.ports.acquireSiblingPublicationRead!(siblingRoot, siblingPublicationId)
                ),
                isPublicationIntact: (publication) => this.ports.isPublicationIntact(publication),
                createSynchronizer: (root, policy, sourceCheckpoint) => new FileSynchronizer(
                    root,
                    policy.effectiveIgnorePatterns,
                    policy.supportedExtensions,
                    sourceCheckpoint
                        ? { sourceCheckpoint: { ...sourceCheckpoint, canonicalRoot: root } }
                        : undefined,
                ),
                prepareSourceChanges: (root, sync, signal, prepareOptions) => (
                    this.prepareSourceChanges(root, sync, signal, prepareOptions)
                ),
                restoreResolutionStateFromSibling: (targetRoot, siblingRoot, siblingPublicationId) => (
                    this.restoreResolutionStateFromSibling(targetRoot, siblingRoot, siblingPublicationId)
                ),
                clearResolutionState: (targetRoot) => {
                    this.ports.resolutionAnalyzer?.clearState?.(targetRoot);
                },
                performSiblingDeltaPublication: async ({ sourcePublication, preparedSource }) => {
                    const deltaResult = await this.performAtomicDeltaPublication({
                        initialGit,
                        codebasePath,
                        canonicalRoot,
                        sourcePublication,
                        currentPublicationId: undefined,
                        sourceCollectionName: sourcePublication.publication.vector.collectionName,
                        sealedPolicy: indexPolicy,
                        synchronizerKey: this.ports.resolveCollectionName(codebasePath),
                        ...preparedSource,
                        options: {
                            assertMutationCurrent: options.assertMutationCurrent,
                            rootMutationLease: mutationLease,
                            publicationSignal: options.publicationSignal,
                        },
                        progressCallback,
                        resourcePlan,
                    });
                    return {
                        indexedFiles: deltaResult.indexedFiles ?? 0,
                        totalChunks: deltaResult.totalChunks ?? 0,
                        status: deltaResult.indexStatus ?? 'completed',
                        collectionName: deltaResult.collectionName ?? this.ports.resolvePublicationCollectionName(codebasePath, publicationId),
                        indexedPaths: deltaResult.indexedPaths ?? [],
                        publication: {
                            id: deltaResult.publicationId ?? publicationId,
                            status: 'activated',
                        },
                    };
                },
            });
            if (seeded) {
                progressCallback?.({ phase: 'Indexing completed', current: 100, total: 100, percentage: 100 });
                return seeded;
            }
        }

        progressCallback?.({ phase: 'Preparing collection...', current: 0, total: 100, percentage: 0 });
        const writeCollectionName = this.ports.resolvePublicationCollectionName(codebasePath, publicationId);
        this.ports.reserveIndexCandidate(canonicalRoot, writeCollectionName, mutationLease);
        const prepareStartedAt = Date.now();
        await this.ports.prepareCollection(
            codebasePath,
            true,
            options.assertMutationCurrent,
            writeCollectionName,
        );
        this.ports.markIndexCandidateCollectionCreated(
            canonicalRoot,
            publicationId,
            mutationLease,
        );
        prepareCollectionMs = Date.now() - prepareStartedAt;

        progressCallback?.({ phase: 'Scanning files...', current: 5, total: 100, percentage: 5 });
        const scanStartedAt = Date.now();
        const probeRejections = new IndexPolicyProbeRejections();
        // The reader checks both the resolved file and its spelling against the owned root.
        // Keep the caller's alias out of the scan, payload paths and navigation artifacts.
        const scannedCodeFiles = await this.ports.getCodeFiles(canonicalRoot, indexPolicy, probeRejections);
        const scannedRelativePaths = scannedCodeFiles.map((filePath) => {
            const relativePath = this.ports.normalizeRelativePathForCodebase(canonicalRoot, filePath);
            if (!relativePath) {
                throw new Error(`Full index selected source path '${filePath}' is outside '${canonicalRoot}'.`);
            }
            return relativePath;
        });
        const { publicationSourceControls } = await collectPublicationSourceControls(
            canonicalRoot,
            scannedRelativePaths,
            this.ports.resolutionAnalyzer,
        );
        // Full indexing rebuilds TypeScript projects in isolated workers and
        // discards shard sessions before analysis. Release the discovery shard
        // now so its compiler sessions do not stay resident during file parsing
        // and embedding.
        await this.ports.resolutionAnalyzer?.releaseIdleWorkers?.();
        const publicationControlSet = new Set(publicationSourceControls);
        const codeFiles = scannedCodeFiles.filter((filePath, index) => !publicationControlSet.has(scannedRelativePaths[index]));
        scanFilesMs = Date.now() - scanStartedAt;
        options.onSourceScanCompleted?.();
        console.log(`[Context] 📁 Found ${codeFiles.length} searchable code files`);
        const indexingStartPercentage = 10;
        const indexingEndPercentage = 90;
        const indexingRange = indexingEndPercentage - indexingStartPercentage;

        let navigationCandidate: StagedPublicationNavigation | undefined;
        let publicationStatus: 'staged' | 'activated' = 'staged';
        let result!: ProcessedFileList;
        let synchronizer: FileSynchronizer | undefined;
        let payloadDrain: Promise<void> | undefined;
        try {
            const payloadStartedAt = Date.now();
            result = await this.ports.processFileList(
                codeFiles,
                canonicalRoot,
                (filePath, fileIndex, totalFiles) => {
                    // Calculate progress percentage
                    const progressPercentage = indexingStartPercentage + (fileIndex / totalFiles) * indexingRange;

                    progressCallback?.({
                        phase: `Processing files (${fileIndex}/${totalFiles})...`,
                        current: fileIndex,
                        total: totalFiles,
                        percentage: Math.round(progressPercentage)
                    });
                },
                writeCollectionName,
                options.assertMutationCurrent,
                indexPolicy,
                resourcePlan,
            );
            // Analysis is complete here; embedding and vector writes may still be
            // draining. Navigation below needs only the analysis, so it runs
            // while the payload finishes. Every publication step waits for it.
            const processed = result;
            payloadDrain = (async () => {
                await processed.payloadSettled;
                payloadPipelineMs = Date.now() - payloadStartedAt;
                // All document embeddings for this full index are complete.
                // Release idle local embedding helpers before finalization and
                // TypeScript/navigation peaks so they do not hold memory idle.
                await this.ports.embedding.releaseIdleWorker?.().catch(() => undefined);
                const finalizeStartedAt = Date.now();
                const collectionFinalizeStartedAt = isPerfTraceEnabled() ? performance.now() : undefined;
                await this.finalizePreparedCollection(writeCollectionName, options.assertMutationCurrent, options.publicationSignal);
                if (collectionFinalizeStartedAt !== undefined) perfTrace('index.finalize_collection', performance.now() - collectionFinalizeStartedAt);
                finalizeCollectionMs = Date.now() - finalizeStartedAt;
            })();
            payloadDrain.catch(() => undefined);

            console.log(`[Context] ✅ Codebase indexing completed! Processed ${result.processedFiles} files in total, generated ${result.totalChunks} code chunks`);

            const sourcePathsStartedAt = isPerfTraceEnabled() ? performance.now() : undefined;
            const selectedSourcePaths = codeFiles.map((filePath) => {
                const relativePath = this.ports.normalizeRelativePathForCodebase(canonicalRoot, filePath);
                if (!relativePath) {
                    throw new Error(`Full index selected source path '${filePath}' is outside '${canonicalRoot}'.`);
                }
                return relativePath;
            });
            if (sourcePathsStartedAt !== undefined) perfTrace('index.source_paths', performance.now() - sourcePathsStartedAt);
            const sourceCoverageStartedAt = isPerfTraceEnabled() ? performance.now() : undefined;
            const selectedSourcePathSet = new Set(selectedSourcePaths);
            const consumedSourcePaths = new Set(result.sourceFiles.map((source) => source.path));
            if ([...consumedSourcePaths].some((filePath) => !selectedSourcePathSet.has(filePath))) {
                throw new Error('Full index captured source evidence for a path outside the selected source set.');
            }
            if (sourceCoverageStartedAt !== undefined) perfTrace('index.source_coverage', performance.now() - sourceCoverageStartedAt);
            const sourceCaptureStartedAt = isPerfTraceEnabled() ? performance.now() : undefined;
            const capturedFullIndexSource = {
                fileHashes: new Map(result.sourceFiles.map((source) => [source.path, source.sourceHash])),
                fileStats: new Map(result.sourceFiles.map((source) => [source.path, source.sourceStat])),
                unprocessedPaths: selectedSourcePaths.filter((filePath) => !consumedSourcePaths.has(filePath)),
            };
            if (sourceCaptureStartedAt !== undefined) perfTrace('index.source_capture', performance.now() - sourceCaptureStartedAt);

            if (result.status === 'completed') {
                if (result.sourceFiles.length !== result.processedFiles) {
                    throw new Error(
                        `Completed full index source coverage is inconsistent: ${result.processedFiles} processed files but ${result.sourceFiles.length} captured source observations.`,
                    );
                }
                if (capturedFullIndexSource.unprocessedPaths.length > 0) {
                    throw new Error('Completed full index source coverage is missing selected source paths.');
                }
                const synchronizerStartedAt = isPerfTraceEnabled() ? performance.now() : undefined;
                synchronizer = new FileSynchronizer(
                    canonicalRoot,
                    indexPolicy.effectiveIgnorePatterns,
                    indexPolicy.supportedExtensions,
                    { additionalObservablePaths: publicationSourceControls },
                );
                if (synchronizerStartedAt !== undefined) perfTrace('index.synchronizer', performance.now() - synchronizerStartedAt);
                const prepareChangesStartedAt = isPerfTraceEnabled() ? performance.now() : undefined;
                const preparedChanges = await synchronizer.prepareChanges({
                    capturedFullIndexSource,
                    probeRejections,
                    publicationSignal: options.publicationSignal,
                });
                if (prepareChangesStartedAt !== undefined) perfTrace('index.prepare_changes', performance.now() - prepareChangesStartedAt);
                const navigationStartedAt = Date.now();
                const navigationRootStartedAt = isPerfTraceEnabled() ? performance.now() : undefined;
                const navigationRoot = this.ports.preparePublicationNavigationRoot(
                    canonicalRoot,
                    publicationId,
                    mutationLease,
                );
                if (navigationRootStartedAt !== undefined) perfTrace('navigation.root', performance.now() - navigationRootStartedAt);
                navigationCandidate = await this.stageSymbolRegistryForCompletedIndex(
                    codebasePath,
                    publicationId,
                    navigationRoot,
                    result.symbolRecords,
                    result.symbolManifestFiles,
                    preparedChanges.fileHashes,
                    options.assertMutationCurrent,
                    result.analysisByFile,
                    indexPolicy,
                    result.sourceFiles,
                    (progress) => progressCallback?.(relationshipIndexingProgress(progress)),
                    resourcePlan,
                    result.identifierTokensByFile,
                    result.identifierValidUtf8ByFile,
                    options.publicationSignal,
                    true,
                    this.ports.getIsHybrid() && this.ports.vectorDatabase.finalizeCollectionForSearch ? payloadDrain : undefined,
                );
                navigationMs = Date.now() - navigationStartedAt;
                const payloadDrainStartedAt = isPerfTraceEnabled() ? performance.now() : undefined;
                await payloadDrain;
                if (payloadDrainStartedAt !== undefined) perfTrace('publication.payload_drain', performance.now() - payloadDrainStartedAt);
                if (navigationCandidate && this.ports.vectorDatabase.stageQueryArtifact) {
                    await this.ports.vectorDatabase.stageQueryArtifact({
                        navigation: navigationCandidate,
                        collectionName: writeCollectionName,
                        totalChunks: result.totalChunks,
                        format: this.ports.buildPublicationFormat(),
                        policyHash: indexPolicy.policyHash,
                    });
                }
                const packageOwnershipStartedAt = isPerfTraceEnabled() ? performance.now() : undefined;
                const packageOwnership = buildPublicationPackageOwnership(
                    canonicalRoot,
                    result.sourceFiles.map((source) => source.path),
                    preparedChanges.fileHashes,
                );
                if (packageOwnershipStartedAt !== undefined) perfTrace('publication.package_ownership.build', performance.now() - packageOwnershipStartedAt);
                const packageStageStartedAt = isPerfTraceEnabled() ? performance.now() : undefined;
                this.ports.stagePublicationPackageOwnership(
                    canonicalRoot,
                    publicationId,
                    packageOwnership,
                    mutationLease,
                );
                if (packageStageStartedAt !== undefined) perfTrace('publication.package_ownership.stage', performance.now() - packageStageStartedAt);
                const checkpointStartedAt = isPerfTraceEnabled() ? performance.now() : undefined;
                this.ports.stagePublicationSourceCheckpoint(
                    canonicalRoot,
                    publicationId,
                    preparedChanges.sourceCheckpoint,
                    mutationLease,
                );
                if (checkpointStartedAt !== undefined) perfTrace('publication.source_checkpoint', performance.now() - checkpointStartedAt);
                const sourceCurrentStartedAt = isPerfTraceEnabled() ? performance.now() : undefined;
                const git = await stableGitCheckout(canonicalRoot, initialGit);
                await preparedChanges.assertSourceObservationCurrent();
                if (sourceCurrentStartedAt !== undefined) perfTrace('publication.source_current', performance.now() - sourceCurrentStartedAt);
                const policyCurrentStartedAt = isPerfTraceEnabled() ? performance.now() : undefined;
                if (!await this.ports.isObservedIndexPolicyControlSignatureCurrent(indexPolicy)) {
                    throw new Error(`index_policy_changed: Repository index-policy controls changed while indexing '${canonicalRoot}'.`);
                }
                if (policyCurrentStartedAt !== undefined) perfTrace('publication.policy_current', performance.now() - policyCurrentStartedAt);
                options.assertMutationCurrent?.();
                const publicationStartedAt = Date.now();
                if (!navigationCandidate) {
                    throw new Error(`Completed index candidate for '${canonicalRoot}' did not produce sealed navigation.`);
                }
                const publicationBuildStartedAt = isPerfTraceEnabled() ? performance.now() : undefined;
                const publication = this.buildTask2Publication({
                    git,
                    publicationId,
                    canonicalRoot,
                    indexPolicy,
                    collectionName: writeCollectionName,
                    indexedFiles: result.processedFiles,
                    totalChunks: result.totalChunks,
                    status: 'complete',
                    relationshipManifestHash: navigationCandidate.relationshipManifestHash,
                });
                if (publicationBuildStartedAt !== undefined) perfTrace('publication.build', performance.now() - publicationBuildStartedAt);
                const activationStartedAt = isPerfTraceEnabled() ? performance.now() : undefined;
                try {
                    this.ports.activatePublication(publication, mutationLease);
                } catch (error) {
                    if (
                        !(error instanceof PublicationActivationError)
                        || error.ref.id !== publicationId
                        || error.durability !== 'durable'
                    ) {
                        throw error;
                    }
                    console.warn(`[Context] Publication '${publicationId}' became crash-durable before activation acknowledgement failed: ${error.activationCause instanceof Error ? error.activationCause.message : String(error.activationCause)}`);
                }
                if (activationStartedAt !== undefined) perfTrace('publication.activate', performance.now() - activationStartedAt);
                publicationStatus = 'activated';
                const candidateClearStartedAt = isPerfTraceEnabled() ? performance.now() : undefined;
                try {
                    this.ports.clearIndexCandidate(canonicalRoot, publicationId, mutationLease);
                } catch (receiptError) {
                    console.warn(
                        `[Context] Publication '${publicationId}' is active but its stale candidate receipt could not be cleared: ${receiptError instanceof Error ? receiptError.message : String(receiptError)}`,
                    );
                }
                if (candidateClearStartedAt !== undefined) perfTrace('publication.candidate_clear', performance.now() - candidateClearStartedAt);
                const promoteStartedAt = isPerfTraceEnabled() ? performance.now() : undefined;
                this.promotePreparedNavigationDelta(
                    navigationCandidate,
                    () => this.ports.resolveNavigationObservationToken(canonicalRoot, publicationId),
                );
                if (promoteStartedAt !== undefined) perfTrace('publication.navigation_promote', performance.now() - promoteStartedAt);
                const commitStartedAt = isPerfTraceEnabled() ? performance.now() : undefined;
                await preparedChanges.commit(options.assertMutationCurrent);
                if (commitStartedAt !== undefined) perfTrace('publication.commit', performance.now() - commitStartedAt);
                const registerCandidateStartedAt = isPerfTraceEnabled() ? performance.now() : undefined;
                this.ports.registerSynchronizerForPublication(
                    writeCollectionName,
                    publicationId,
                    synchronizer,
                );
                if (registerCandidateStartedAt !== undefined) perfTrace('publication.synchronizer.register_candidate', performance.now() - registerCandidateStartedAt);
                const registerCurrentStartedAt = isPerfTraceEnabled() ? performance.now() : undefined;
                this.ports.registerSynchronizerForPublication(
                    this.ports.resolveCollectionName(codebasePath),
                    publicationId,
                    synchronizer,
                );
                if (registerCurrentStartedAt !== undefined) perfTrace('publication.synchronizer.register_current', performance.now() - registerCurrentStartedAt);
                publicationMs = Date.now() - publicationStartedAt;
            } else {
                await payloadDrain;
                console.warn('[Context] ⚠️  Skipping symbol registry sidecar write because indexing stopped before processing the full file set.');
                if (!options.deferPartialPublication) {
                    const synchronizerStartedAt = isPerfTraceEnabled() ? performance.now() : undefined;
                    synchronizer = new FileSynchronizer(
                        canonicalRoot,
                        indexPolicy.effectiveIgnorePatterns,
                        indexPolicy.supportedExtensions,
                        { additionalObservablePaths: publicationSourceControls },
                    );
                    if (synchronizerStartedAt !== undefined) perfTrace('index.synchronizer', performance.now() - synchronizerStartedAt);
                    const prepareChangesStartedAt = isPerfTraceEnabled() ? performance.now() : undefined;
                    const preparedChanges = await synchronizer.prepareChanges({
                        capturedFullIndexSource,
                        probeRejections,
                        publicationSignal: options.publicationSignal,
                    });
                    if (prepareChangesStartedAt !== undefined) perfTrace('index.prepare_changes', performance.now() - prepareChangesStartedAt);
                    const packageOwnershipStartedAt = isPerfTraceEnabled() ? performance.now() : undefined;
                    const packageOwnership = buildPublicationPackageOwnership(
                        canonicalRoot,
                        result.sourceFiles.slice(0, result.processedFiles).map((source) => source.path),
                        preparedChanges.fileHashes,
                    );
                    if (packageOwnershipStartedAt !== undefined) perfTrace('publication.package_ownership.build', performance.now() - packageOwnershipStartedAt);
                    const packageStageStartedAt = isPerfTraceEnabled() ? performance.now() : undefined;
                    this.ports.stagePublicationPackageOwnership(
                        canonicalRoot,
                        publicationId,
                        packageOwnership,
                        mutationLease,
                    );
                    if (packageStageStartedAt !== undefined) perfTrace('publication.package_ownership.stage', performance.now() - packageStageStartedAt);
                    const checkpointStartedAt = isPerfTraceEnabled() ? performance.now() : undefined;
                    this.ports.stagePublicationSourceCheckpoint(
                        canonicalRoot,
                        publicationId,
                        preparedChanges.sourceCheckpoint,
                        mutationLease,
                    );
                    if (checkpointStartedAt !== undefined) perfTrace('publication.source_checkpoint', performance.now() - checkpointStartedAt);
                    const sourceCurrentStartedAt = isPerfTraceEnabled() ? performance.now() : undefined;
                    const git = await stableGitCheckout(canonicalRoot, initialGit);
                    await preparedChanges.assertSourceObservationCurrent();
                    if (sourceCurrentStartedAt !== undefined) perfTrace('publication.source_current', performance.now() - sourceCurrentStartedAt);
                    const policyCurrentStartedAt = isPerfTraceEnabled() ? performance.now() : undefined;
                    if (!await this.ports.isObservedIndexPolicyControlSignatureCurrent(indexPolicy)) {
                        throw new Error(`index_policy_changed: Repository index-policy controls changed while indexing '${canonicalRoot}'.`);
                    }
                    if (policyCurrentStartedAt !== undefined) perfTrace('publication.policy_current', performance.now() - policyCurrentStartedAt);
                    const publicationStartedAt = Date.now();
                    const publicationBuildStartedAt = isPerfTraceEnabled() ? performance.now() : undefined;
                    const publication = this.buildTask2Publication({
                        git,
                        publicationId,
                        canonicalRoot,
                        indexPolicy,
                        collectionName: writeCollectionName,
                        indexedFiles: result.processedFiles,
                        totalChunks: result.totalChunks,
                        status: 'partial',
                    });
                    if (publicationBuildStartedAt !== undefined) perfTrace('publication.build', performance.now() - publicationBuildStartedAt);
                    const activationStartedAt = isPerfTraceEnabled() ? performance.now() : undefined;
                    try {
                        this.ports.activatePublication(publication, mutationLease);
                    } catch (error) {
                        if (
                            !(error instanceof PublicationActivationError)
                            || error.ref.id !== publicationId
                            || error.durability !== 'durable'
                        ) {
                            throw error;
                        }
                        console.warn(`[Context] Publication '${publicationId}' became crash-durable before activation acknowledgement failed: ${error.activationCause instanceof Error ? error.activationCause.message : String(error.activationCause)}`);
                    }
                    if (activationStartedAt !== undefined) perfTrace('publication.activate', performance.now() - activationStartedAt);
                    publicationStatus = 'activated';
                    const candidateClearStartedAt = isPerfTraceEnabled() ? performance.now() : undefined;
                    try {
                        this.ports.clearIndexCandidate(canonicalRoot, publicationId, mutationLease);
                    } catch (receiptError) {
                        console.warn(
                            `[Context] Publication '${publicationId}' is active but its stale candidate receipt could not be cleared: ${receiptError instanceof Error ? receiptError.message : String(receiptError)}`,
                        );
                    }
                    if (candidateClearStartedAt !== undefined) perfTrace('publication.candidate_clear', performance.now() - candidateClearStartedAt);
                    const commitStartedAt = isPerfTraceEnabled() ? performance.now() : undefined;
                    await preparedChanges.commit(options.assertMutationCurrent);
                    if (commitStartedAt !== undefined) perfTrace('publication.commit', performance.now() - commitStartedAt);
                    const registerCandidateStartedAt = isPerfTraceEnabled() ? performance.now() : undefined;
                    this.ports.registerSynchronizerForPublication(
                        writeCollectionName,
                        publicationId,
                        synchronizer,
                    );
                    if (registerCandidateStartedAt !== undefined) perfTrace('publication.synchronizer.register_candidate', performance.now() - registerCandidateStartedAt);
                    const registerCurrentStartedAt = isPerfTraceEnabled() ? performance.now() : undefined;
                    this.ports.registerSynchronizerForPublication(
                        this.ports.resolveCollectionName(codebasePath),
                        publicationId,
                        synchronizer,
                    );
                    if (registerCurrentStartedAt !== undefined) perfTrace('publication.synchronizer.register_current', performance.now() - registerCurrentStartedAt);
                    console.warn('[Context] ⚠️  Activated limit_reached partial Publication (navigation remains null).');
                    publicationMs = Date.now() - publicationStartedAt;
                }
            }

            if (publicationStatus === 'activated') {
                try {
                    const gcStartedAt = isPerfTraceEnabled() ? performance.now() : undefined;
                    await this.ports.collectPublicationGarbage(canonicalRoot, mutationLease);
                    if (gcStartedAt !== undefined) perfTrace('publication.gc', performance.now() - gcStartedAt);
                } catch (gcError) {
                    console.warn(
                        `[Context] Publication GC after full-index activation retained retryable historical state for '${canonicalRoot}': ${gcError instanceof Error ? gcError.message : String(gcError)}`,
                    );
                }
            }
        } catch (error) {
            // Never clean up while embedding or vector writes are still in flight.
            await payloadDrain?.catch(() => undefined);
            if (
                error instanceof PublicationActivationError
                && error.ref.id === publicationId
                && error.durability === 'visible_unconfirmed'
            ) {
                console.error(
                    `[Context] Publication '${publicationId}' current pointer is visible but crash durability is unconfirmed; retaining the new generation and selectors while surfacing activation failure.`,
                );
                throw error;
            }
            if (publicationStatus === 'activated') {
                console.warn(
                    `[Context] Publication '${publicationId}' is already current; retaining the committed generation after post-activation acknowledgement failed: ${
                        error instanceof Error ? error.message : String(error)
                    }`,
                );
            } else {
                try {
                    this.ports.discardUnpublishedPublication(canonicalRoot, publicationId, mutationLease);
                } catch (cleanupError) {
                    console.warn(
                        `[Context] Failed to discard unpublished Publication '${publicationId}': ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
                    );
                }
                try {
                    await deleteCollectionWithVerification(
                        this.ports.vectorDatabase,
                        writeCollectionName,
                        {
                            beforeDropAttempt: options.assertMutationCurrent,
                        },
                    );
                    this.ports.clearIndexCandidate(canonicalRoot, publicationId, mutationLease);
                } catch (cleanupError) {
                    console.warn(
                        `[Context] Unpublished collection '${writeCollectionName}' remains cleanup-pending; retaining its durable candidate receipt: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
                    );
                }
                throw error;
            }
        }

        progressCallback?.({
            phase: result.status === 'completed' ? 'Indexing complete!' : 'Indexing stopped at resource limit',
            current: result.processedFiles,
            total: codeFiles.length,
            percentage: 100
        });

        const embeddingMetrics = this.ports.subtractEmbeddingMetrics(
            this.ports.embedding.getOperationMetricsSnapshot?.() ?? null,
            embeddingMetricsBefore,
        );
        const vectorWriteMetrics = this.ports.subtractVectorWriteMetrics(
            this.ports.vectorDatabase.getWriteMetricsSnapshot?.() ?? null,
            vectorWriteMetricsBefore,
        );
        const vectorWriteSummary = this.ports.summarizeVectorWriteMetrics(
            vectorWriteMetrics,
            result.totalChunks,
        );
        const pipelinePerformance = result.performance ?? {
            analysisMs: 0,
            embeddedInputBytes: 0,
            logicalEmbeddingRequests: 0,
            logicalEmbeddingDurationMs: 0,
            logicalVectorWriteRequests: 0,
            logicalVectorWriteDurationMs: 0,
        };
        for (const [phase, ms] of Object.entries({
            prepareCollection: prepareCollectionMs,
            scanFiles: scanFilesMs,
            payloadPipeline: payloadPipelineMs,
            analysisWait: pipelinePerformance.analysisMs,
            embedding: pipelinePerformance.logicalEmbeddingDurationMs,
            vectorWrites: pipelinePerformance.logicalVectorWriteDurationMs,
            finalizeCollection: finalizeCollectionMs,
            navigation: navigationMs,
            publication: publicationMs,
        })) {
            perfTrace(`index.${phase}`, ms, { files: result.processedFiles, chunks: result.totalChunks });
        }
        // This single bounded record intentionally contains counts and timings,
        // never source text, paths, provider credentials, or request payloads.
        console.log(`[Context] 📊 Indexing performance: ${JSON.stringify({
            totalMs: Date.now() - operationStartedAt,
            phaseMs: {
                prepareCollection: prepareCollectionMs,
                scanFiles: scanFilesMs,
                payloadPipeline: payloadPipelineMs,
                analysis: pipelinePerformance.analysisMs,
                finalizeCollection: finalizeCollectionMs,
                navigation: navigationMs,
                publication: publicationMs,
            },
            payload: {
                files: result.processedFiles,
                chunks: result.totalChunks,
                embeddedInputBytes: pipelinePerformance.embeddedInputBytes,
            },
            embedding: {
                logicalRequests: pipelinePerformance.logicalEmbeddingRequests,
                logicalDurationMs: pipelinePerformance.logicalEmbeddingDurationMs,
                provider: embeddingMetrics,
            },
            vectorWrites: {
                logicalRequests: pipelinePerformance.logicalVectorWriteRequests,
                logicalDurationMs: pipelinePerformance.logicalVectorWriteDurationMs,
                provider: vectorWriteSummary,
            },
        })}`);

        return {
            indexedFiles: result.processedFiles,
            totalChunks: result.totalChunks,
            status: result.status,
            collectionName: writeCollectionName,
            indexedPaths: result.sourceFiles
                .slice(0, result.processedFiles)
                .map((source) => source.path),
            publication: {
                id: publicationId,
                status: publicationStatus,
            },
        };
    }

    private async performAtomicDeltaPublication(input: {
        initialGit: GitCheckout | null;
        codebasePath: string;
        canonicalRoot: string;
        sourcePublication: PublicationRef;
        /** Differs from the source when a retained Publication is closer, or undefined when seeding from a sibling root. */
        currentPublicationId: string | undefined;
        sourceCollectionName: string;
        sealedPolicy: ResolvedIndexPolicy;
        synchronizerKey: string;
        synchronizer: FileSynchronizer;
        preparedChanges: Awaited<ReturnType<FileSynchronizer['prepareChanges']>>;
        resolutionSourceControls: ReadonlySet<string>;
        packageOwnershipSourceControls: ReadonlySet<string>;
        options: ReindexByChangeOptions;
        progressCallback?: (progress: IndexingProgress) => void;
        resourcePlan: IndexingResourcePlan;
    }): Promise<ReindexByChangeResult> {
        const measurePublicationPhase = async <T>(
            phase:
                | 'publication_source_navigation_load'
                | 'publication_fork'
                | 'publication_payload_delta'
                | 'publication_navigation_checkpoint'
                | 'publication_navigation_delta'
                | 'publication_relationship_load'
                | 'publication_relationship_delta'
                | 'publication_sidecar_stage'
                | 'publication_checkpoint_stage'
                | 'publication_payload_count'
                | 'publication_activation',
            run: () => Promise<T>,
        ): Promise<T> => {
            const startedAt = performance.now();
            try {
                return await run();
            } finally {
                input.options.onPhaseTiming?.(
                    phase,
                    Math.max(0, performance.now() - startedAt),
                );
            }
        };
        const { added, removed, modified } = input.preparedChanges.changes;
        const changedFiles = Array.from(new Set([...added, ...removed, ...modified]));
        const totalChanges = changedFiles.length;
        const sourcePublicationId = input.sourcePublication.id;
        if (!input.sourcePublication.publication.navigation) {
            throw new Error('Atomic delta publication requires navigation owned by the active source Publication; reindex is required.');
        }
        if (!this.ports.vectorDatabase.forkCollection) {
            throw new AtomicIncrementalPublicationUnsupportedError();
        }
        const sourceRoot = input.sourcePublication.publication.canonicalRoot ?? input.canonicalRoot;
        const mutationLease = input.options.rootMutationLease;
        if (!mutationLease || mutationLease.canonicalRoot !== input.canonicalRoot) {
            throw new Error('Atomic delta publication requires the Core-owned root mutation lease.');
        }
        if (input.currentPublicationId !== undefined) {
            const currentSource = this.ports.getCurrentPublicationSourceCheckpoint(input.canonicalRoot);
            if (!currentSource || currentSource.ref.id !== input.currentPublicationId) {
                throw new Error(`Cannot incrementally synchronize '${input.codebasePath}': current Publication changed before candidate construction.`);
            }
        } else if (
            this.ports.hasCurrentPublication?.(input.canonicalRoot)
            ?? this.ports.getCurrentPublicationSourceCheckpoint(input.canonicalRoot) !== null
        ) {
            throw new Error(`Cannot seed '${input.codebasePath}' from sibling: target root already has a current Publication.`);
        }
        const sourceNavigationResource = this.ports.getPublicationNavigation(
            sourceRoot,
            sourcePublicationId,
        );
        if (!sourceNavigationResource) {
            throw new Error('Atomic delta publication cannot resolve its source Publication navigation; reindex is required.');
        }
        const reusableNavigationState = sourceRoot === input.canonicalRoot
            ? this.resolveReusableNavigationDeltaState(
                input.canonicalRoot,
                sourcePublicationId,
                sourceNavigationResource.navigationRoot,
            )
            : undefined;
        let existingRegistry: SymbolRegistry;
        if (reusableNavigationState) {
            existingRegistry = reusableNavigationState.registry;
        } else {
            existingRegistry = await measurePublicationPhase(
                'publication_source_navigation_load',
                async () => {
                    const source = {
                        normalizedRootPath: sourceRoot,
                        publicationId: sourcePublicationId,
                        navigationRoot: sourceNavigationResource.navigationRoot,
                    };
                    // Only a receipt matching this publication and the current pack
                    // can replace a full scan of the parent symbol contributions.
                    const snapshot = await readNavigationSnapshot(source);
                    if (snapshot) return snapshot.registry.registry;
                    const registryRead = await readSymbolRegistrySidecar(source);
                    if (registryRead.status !== 'ok') {
                        throw new Error('Atomic delta publication cannot read its source Publication navigation; reindex is required.');
                    }
                    return registryRead.registry;
                },
            );
        }

        const semanticRegistry = this.ports.semanticLanguageRegistry ?? defaultSemanticLanguageRegistry;
        const publicationSourceControls = new Set([
            ...input.resolutionSourceControls,
            ...input.packageOwnershipSourceControls,
        ]);
        const isSearchable = (filePath: string) => (
            !semanticRegistry.isAuxiliaryPath(filePath)
            && !publicationSourceControls.has(filePath)
        );
        const existingSearchablePaths = new Set(
            existingRegistry.manifest.files.map((file) => file.path),
        );
        const newlySearchablePaths = [...input.preparedChanges.fileHashes.keys()]
            .filter((filePath) => isSearchable(filePath) && !existingSearchablePaths.has(filePath));
        // Package-membership transitions can turn an indexed file into a control/auxiliary
        // path without editing it; its existing documents must be removed.
        const noLongerSearchablePaths = existingRegistry.manifest.files
            .filter((file) => !isSearchable(file.path))
            .map((file) => file.path);
        const searchableChangedFiles = Array.from(new Set([
            ...changedFiles.filter(isSearchable),
            ...newlySearchablePaths,
            ...noLongerSearchablePaths,
        ]));
        const navigationChangedFiles = Array.from(new Set([
            ...changedFiles,
            ...newlySearchablePaths,
            ...noLongerSearchablePaths,
        ]));
        const publicationId = mutationLease.operationId;
        const candidateCollectionName = this.ports.resolvePublicationCollectionName(input.canonicalRoot, publicationId);
        const publicationState = { activated: false };
        try {
            input.options.publicationSignal?.throwIfAborted();
            input.options.assertMutationCurrent?.();
            const sourceStats = new Map(input.preparedChanges.sourceCheckpoint.fileStats);
            for (const filePath of input.preparedChanges.fileHashes.keys()) {
                if (isSearchable(filePath) && sourceStats.get(filePath)?.size === undefined) {
                    throw new Error(`Atomic delta publication is missing source stat evidence for '${filePath}'.`);
                }
            }
            this.ports.reserveIndexCandidate(input.canonicalRoot, candidateCollectionName, mutationLease);
            await measurePublicationPhase(
                'publication_fork',
                () => this.ports.vectorDatabase.forkCollection!(
                    input.sourceCollectionName,
                    candidateCollectionName,
                    sourceRoot !== input.canonicalRoot ? { rewriteCodebasePath: input.canonicalRoot } : undefined,
                ),
            );

            this.ports.markIndexCandidateCollectionCreated(
                input.canonicalRoot,
                publicationId,
                mutationLease,
            );
            input.options.publicationSignal?.throwIfAborted();

            const payloadDelta = await measurePublicationPhase(
                'publication_payload_delta',
                async () => {
                    let replacedPayloadCount = 0;
                    const deleteFilesChunks = this.ports.deleteFilesChunks;
                    if (deleteFilesChunks && searchableChangedFiles.length > 0) {
                        // One count and one delete per path batch keeps the
                        // backend at a single delete version per batch instead
                        // of one per changed file.
                        for (
                            let offset = 0;
                            offset < searchableChangedFiles.length;
                            offset += DELTA_DELETED_PATH_BATCH_SIZE
                        ) {
                            const batch = searchableChangedFiles.slice(
                                offset,
                                offset + DELTA_DELETED_PATH_BATCH_SIZE,
                            );
                            const filter: VectorFilter = batch.length === 1
                                ? { kind: 'comparison', field: 'relativePath', operator: 'eq', value: batch[0] }
                                : { kind: 'in', field: 'relativePath', values: batch };
                            const batchCount = await this.ports.countIndexedPayloadExactly(
                                candidateCollectionName,
                                filter,
                                input.sourcePublication.publication.vector.totalChunks,
                            );
                            if (batchCount === null) {
                                throw new Error(
                                    `Atomic delta publication could not count existing payload for ${batch.length} changed file(s).`,
                                );
                            }
                            replacedPayloadCount += batchCount;
                            await deleteFilesChunks(
                                candidateCollectionName,
                                batch,
                                input.options.assertMutationCurrent,
                            );
                        }
                    } else {
                        for (const relativePath of searchableChangedFiles) {
                            const pathCount = await this.ports.countIndexedPayloadExactly(
                                candidateCollectionName,
                                { kind: 'comparison', field: 'relativePath', operator: 'eq', value: relativePath },
                                input.sourcePublication.publication.vector.totalChunks,
                            );
                            if (pathCount === null) {
                                throw new Error(`Atomic delta publication could not count existing payload for '${relativePath}'.`);
                            }
                            replacedPayloadCount += pathCount;
                            await this.ports.deleteFileChunks(candidateCollectionName, relativePath, input.options.assertMutationCurrent);
                        }
                    }

                    let processedChanges = 0;
                    const filesToIndex = Array.from(new Set([
                        ...added,
                        ...modified,
                        ...newlySearchablePaths,
                    ]))
                        .filter(isSearchable)
                        .map((file) => path.join(input.canonicalRoot, file));
                    const indexedDelta = filesToIndex.length > 0
                        ? await this.ports.processFileList(
                            filesToIndex,
                            input.canonicalRoot,
                            (filePath) => {
                                processedChanges += 1;
                                input.progressCallback?.({
                                    phase: `Indexed ${filePath}`,
                                    current: processedChanges,
                                    total: Math.max(1, totalChanges),
                                    percentage: Math.round((processedChanges / Math.max(1, totalChanges)) * 80),
                                });
                            },
                            candidateCollectionName,
                            input.options.assertMutationCurrent,
                            input.sealedPolicy,
                            input.resourcePlan,
                        ).then(async (processed) => {
                            await processed.payloadSettled;
                            return processed;
                        })
                        : {
                            processedFiles: 0,
                            totalChunks: 0,
                            status: 'completed' as const,
                            symbolRecords: [] as SymbolRecord[],
                            symbolManifestFiles: [] as SymbolRegistryManifestFile[],
                            analysisByFile: new Map<string, RelationshipAnalysisEvidence>(),
                            identifierTokensByFile: new Map<string, readonly string[] | null>(),
                            identifierValidUtf8ByFile: new Map<string, boolean>(),
                        };
                    return { indexedDelta, replacedPayloadCount };
                },
            );
            const { indexedDelta, replacedPayloadCount } = payloadDelta;
            if (indexedDelta.status !== 'completed') {
                throw new Error('Atomic delta publication stopped before every changed file was indexed.');
            }
            const totalChunks = input.sourcePublication.publication.vector.totalChunks - replacedPayloadCount + indexedDelta.totalChunks;
            if (!Number.isSafeInteger(totalChunks) || totalChunks < 0) {
                throw new Error('Atomic delta publication produced an invalid payload count.');
            }

            const candidateNavigationRoot = this.ports.preparePublicationNavigationRoot(
                input.canonicalRoot,
                publicationId,
                mutationLease,
            );
            const navigationPromise = measurePublicationPhase(
                'publication_navigation_delta',
                () => this.rebuildNavigationArtifactsForSyncDelta(
                    input.canonicalRoot,
                    existingRegistry,
                    navigationChangedFiles,
                    indexedDelta.symbolRecords,
                    indexedDelta.symbolManifestFiles,
                    sourcePublicationId,
                    sourceNavigationResource.navigationRoot,
                    publicationId,
                    candidateNavigationRoot,
                    input.preparedChanges.fileHashes,
                    input.options.assertMutationCurrent,
                    indexedDelta.analysisByFile,
                    reusableNavigationState,
                    input.options.onPhaseTiming,
                    (progress) => input.progressCallback?.(relationshipIndexingProgress(progress)),
                    input.resourcePlan,
                    indexedDelta.identifierTokensByFile,
                    indexedDelta.identifierValidUtf8ByFile,
                    input.options.publicationSignal,
                    sourceRoot,
                ),
            ).then((result) => {
                if (!result.candidate) {
                    throw new Error('Atomic delta publication cannot publish a repository without navigation state.');
                }
                return result;
            });
            const payloadCountPromise = measurePublicationPhase(
                'publication_payload_count',
                () => this.ports.countIndexedPayloadExactly(
                    candidateCollectionName,
                    undefined,
                    totalChunks,
                ),
            );
            // Every payload write settled above, so the search index can be built
            // beside navigation instead of after it. The count goes first because
            // finalization closes the writable candidate.
            const finalizePromise = payloadCountPromise.then(() => {
                input.options.assertMutationCurrent?.();
                return perfSpan('sync.finalize_collection', async () => this.ports.vectorDatabase.finalizeCollectionForSearch?.(
                    candidateCollectionName, input.options.publicationSignal,
                ));
            });
            let candidateResults: Awaited<ReturnType<typeof Promise.all<[
                typeof navigationPromise,
                typeof payloadCountPromise,
                typeof finalizePromise,
            ]>>>;
            try {
                candidateResults = await measurePublicationPhase(
                    'publication_navigation_checkpoint',
                    () => Promise.all([
                        navigationPromise,
                        payloadCountPromise,
                        finalizePromise,
                    ]),
                );
            } catch (error) {
                await Promise.allSettled([navigationPromise, payloadCountPromise, finalizePromise]);
                throw error;
            }
            const [preparedNavigationResult, observedTotalChunks] = candidateResults;
            const preparedNavigation = preparedNavigationResult.candidate;
            if (!preparedNavigation || !preparedNavigationResult.state) {
                throw new Error('Atomic delta publication did not prepare reusable navigation state.');
            }
            const preparedNavigationState = preparedNavigationResult.state;
            const searchablePreparedFileHashes = new Map(
                [...input.preparedChanges.fileHashes.entries()].filter(([filePath]) => isSearchable(filePath)),
            );
            await measurePublicationPhase(
                'publication_checkpoint_stage',
                async () => {
                    const packageOwnership = buildPublicationPackageOwnership(
                        input.canonicalRoot,
                        [...searchablePreparedFileHashes.keys()],
                        input.preparedChanges.fileHashes,
                    );
                    this.ports.stagePublicationPackageOwnership(
                        input.canonicalRoot,
                        publicationId,
                        packageOwnership,
                        mutationLease,
                    );
                    this.ports.stagePublicationSourceCheckpoint(
                        input.canonicalRoot,
                        publicationId,
                        input.preparedChanges.sourceCheckpoint,
                        mutationLease,
                    );
                },
            );
            await measurePublicationPhase(
                'publication_activation',
                async () => {
                    await perfSpan('sync.verify_publication', () => this.verifyPreparedSyncPublication(
                        input.codebasePath,
                        candidateCollectionName,
                        input.preparedChanges.fileHashes,
                        publicationSourceControls,
                        totalChunks,
                        preparedNavigation,
                        observedTotalChunks,
                    ));
                    await this.ports.vectorDatabase.stageQueryArtifact?.({
                        navigation: preparedNavigation,
                        collectionName: candidateCollectionName,
                        totalChunks,
                        format: this.ports.buildPublicationFormat(),
                        policyHash: input.sealedPolicy.policyHash,
                    });
                    const git = await stableGitCheckout(input.canonicalRoot, input.initialGit);
                    await perfSpan('sync.source_current', () => input.preparedChanges.assertSourceObservationCurrent());
                    if (!await this.ports.isObservedIndexPolicyControlSignatureCurrent(
                        input.sealedPolicy as ObservedResolvedIndexPolicy,
                    )) {
                        throw new Error(
                            `index_policy_changed: Repository index-policy controls changed while synchronizing '${input.canonicalRoot}'.`,
                        );
                    }
                    input.options.assertMutationCurrent?.();
                    const publication = this.buildTask2Publication({
                        git,
                        publicationId,
                        canonicalRoot: input.canonicalRoot,
                        indexPolicy: input.sealedPolicy as ObservedResolvedIndexPolicy,
                        collectionName: candidateCollectionName,
                        indexedFiles: searchablePreparedFileHashes.size,
                        totalChunks,
                        status: 'complete',
                        relationshipManifestHash: preparedNavigation.relationshipManifestHash,
                    });
                    try {
                        this.ports.activatePublication(publication, mutationLease);
                    } catch (error) {
                        if (
                            !(error instanceof PublicationActivationError)
                            || error.ref.id !== publicationId
                            || error.durability !== 'durable'
                        ) {
                            throw error;
                        }
                        console.warn(`[Context] Publication '${publicationId}' became crash-durable before sync activation acknowledgement failed: ${error.activationCause instanceof Error ? error.activationCause.message : String(error.activationCause)}`);
                    }
                    publicationState.activated = true;
                    await input.preparedChanges.commit(input.options.assertMutationCurrent);
                    try {
                        this.ports.clearIndexCandidate(input.canonicalRoot, publicationId, mutationLease);
                    } catch (receiptError) {
                        console.warn(
                            `[Context] Publication '${publicationId}' is active but its stale candidate receipt could not be cleared: ${receiptError instanceof Error ? receiptError.message : String(receiptError)}`,
                        );
                    }
                    const navigationObservationToken = this.ports.resolveNavigationObservationToken(
                        input.canonicalRoot,
                        publicationId,
                    );
                    // Selective reads cannot seed a complete in-memory evidence cache.
                    this.retainNavigationDeltaState(navigationObservationToken
                        && preparedNavigationState.analysisByFile.size === preparedNavigationState.registry.manifest.files.length
                        ? {
                            ...preparedNavigationState,
                            navigationObservationToken,
                        }
                        : undefined);

                },
            );

            this.ports.registerSynchronizerForPublication(
                input.synchronizerKey,
                publicationId,
                input.synchronizer,
            );
            this.ports.registerSynchronizerForPublication(
                candidateCollectionName,
                publicationId,
                input.synchronizer,
            );
            try {
                await this.ports.collectPublicationGarbage(input.canonicalRoot, mutationLease);
            } catch (gcError) {
                console.warn(
                    `[Context] Publication GC after sync activation retained retryable historical state for '${input.canonicalRoot}': ${gcError instanceof Error ? gcError.message : String(gcError)}`,
                );
            }
            // Only the small filesystem receipt is deferred. The query index
            // is already immutable and independent of the parent generation.
            this.startPendingDeltaSnapshot(input.canonicalRoot, preparedNavigation);

            return {
                added: added.length,
                removed: removed.length,
                modified: modified.length,
                changedFiles,
                collectionName: candidateCollectionName,
                indexedFiles: searchablePreparedFileHashes.size,
                totalChunks,
                indexStatus: 'completed',
                publicationId,
                indexedPaths: [...searchablePreparedFileHashes.keys()],
            };
        } catch (error) {
            if (
                error instanceof PublicationActivationError
                && error.ref.id === publicationId
                && error.durability === 'visible_unconfirmed'
            ) {
                console.error(
                    `[Context] Publication '${publicationId}' current pointer is visible but crash durability is unconfirmed; retaining the sync generation and selectors while surfacing activation failure.`,
                );
                throw error;
            }
            if (!publicationState.activated) {
                try {
                    this.ports.discardUnpublishedPublication(
                        input.canonicalRoot,
                        publicationId,
                        mutationLease,
                    );
                } catch (cleanupError) {
                    console.warn(
                        `[Context] Failed to discard unpublished Publication '${publicationId}': ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
                    );
                }
                try {
                    await this.ports.vectorDatabase.dropCollection(candidateCollectionName);
                    this.ports.clearIndexCandidate(input.canonicalRoot, publicationId, mutationLease);
                } catch (cleanupError) {
                    console.warn(
                        `[Context] Unpublished collection '${candidateCollectionName}' remains cleanup-pending; retaining its durable candidate receipt: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
                    );
                }
            }
            throw error;
        }
    }

    private async performReindexByChange(
        codebasePath: string,
        progressCallback: ((progress: IndexingProgress) => void) | undefined,
        options: ReindexByChangeOptions,
    ): Promise<ReindexByChangeResult> {
        const resourcePlan = (this.ports.indexingResourcePlanner ?? new IndexingResourcePlanner()).createPlan();
        const originalProgress = progressCallback;
        progressCallback = (progress) => originalProgress?.({ ...progress, memoryBudget: resourcePlan.memoryBudget });
        const { memoryBudget: resourceStatus, ...resourceValues } = resourcePlan;
        perfTrace('index.resource_plan', 0, resourceValues);
        console.log(`[IndexResources] ${resourceStatus.hint}`);
        const canonicalRoot = this.ports.canonicalizeCodebasePath(codebasePath);
        await perfSpan('sync.git_lock_wait', () => waitForGitIndexLock(canonicalRoot, options.publicationSignal));
        // Drain the previous sync's deferred delta pack for this root before
        // doing new work: packing is idempotent, and a strict-mode pack
        // failure surfaces here instead of being lost in the background.
        await this.drainPendingDeltaSnapshots(canonicalRoot);
        this.ports.recordIndexingMemoryBudget?.(canonicalRoot, resourcePlan.memoryBudget);
        this.ports.refreshRuntimePolicyAuthority(canonicalRoot);
        const currentPublicationSource = this.ports.getCurrentPublicationSourceCheckpoint(canonicalRoot);

        if (!currentPublicationSource) {
            console.warn(`[Context] ⚠️  No current Publication exists for '${codebasePath}'. Rebuilding full index before incremental sync resumes.`);
            const changedFiles = this.ports.normalizeRelativePathsForCodebase(
                canonicalRoot,
                await this.ports.getCodeFiles(canonicalRoot),
            );
            if (changedFiles.length === 0) {
                progressCallback?.({ phase: 'No files to index', current: 100, total: 100, percentage: 100 });
                return { added: 0, removed: 0, modified: 0, changedFiles: [] };
            }
            const indexResult = await this.indexCodebase(codebasePath, progressCallback, options, resourcePlan);
            return {
                added: changedFiles.length,
                removed: 0,
                modified: 0,
                changedFiles,
                collectionName: indexResult.collectionName,
                indexedFiles: indexResult.indexedFiles,
                totalChunks: indexResult.totalChunks,
                indexStatus: indexResult.status,
            };
        }

        if (
            options.sourcePublication
            && options.sourcePublication.id !== currentPublicationSource.ref.id
        ) {
            throw new Error(`Cannot incrementally synchronize '${codebasePath}': prepared source Publication changed before candidate construction.`);
        }

        const collectionName = currentPublicationSource.ref.publication.vector.collectionName;
        if (options.targetCollectionName && options.targetCollectionName.trim() !== collectionName) {
            throw new Error(`Cannot incrementally synchronize '${codebasePath}': target collection must be the current Publication vector collection.`);
        }
        if (!(await this.ports.vectorDatabase.hasCollection(collectionName))) {
            throw new Error(`Cannot incrementally synchronize '${codebasePath}': current Publication vector collection '${collectionName}' is missing; reindex is required.`);
        }

        const sealedPolicy = this.ports.indexAuthorityCoordinator.getPublishedResolvedPolicy(canonicalRoot);
        if (
            !sealedPolicy
            || this.ports.indexPolicyRuntimeService.getPolicyRuntimeCompatibility(canonicalRoot) !== true
            || sealedPolicy.policyHash !== currentPublicationSource.ref.publication.policy.policyHash
            || sealedPolicy.controlSignature !== currentPublicationSource.ref.publication.policy.controlSignature
        ) {
            throw new Error(`Cannot incrementally synchronize '${codebasePath}': current Publication policy is not runtime-compatible; reindex is required.`);
        }

        await this.ports.loadIgnorePatterns(codebasePath);
        const synchronizerKey = this.ports.resolveCollectionName(codebasePath);
        const currentPublicationId = currentPublicationSource.ref.id;
        const currentSynchronizer = this.ports.getSynchronizerForPublication(
            synchronizerKey,
            currentPublicationId,
        ) ?? this.ports.getSynchronizerForPublication(
            collectionName,
            currentPublicationId,
        ) ?? new FileSynchronizer(
            canonicalRoot,
            this.ports.getActiveIgnorePatterns(codebasePath),
            this.ports.getIndexedExtensionsForCodebase(codebasePath),
            { sourceCheckpoint: currentPublicationSource.checkpoint },
        );
        this.ports.registerSynchronizerForPublication(
            synchronizerKey,
            currentPublicationId,
            currentSynchronizer,
        );
        this.ports.registerSynchronizerForPublication(
            collectionName,
            currentPublicationId,
            currentSynchronizer,
        );

        progressCallback?.({ phase: 'Checking for file changes...', current: 0, total: 100, percentage: 0 });
        const initialGit = await observeGitCheckout(canonicalRoot);
        const preparedSource = await this.prepareSourceChanges(
            canonicalRoot, currentSynchronizer, options.publicationSignal,
        );
        const { preparedChanges } = preparedSource;
        const { added, removed, modified } = preparedChanges.changes;
        const totalChanges = added.length + removed.length + modified.length;

        if (totalChanges === 0) {
            options.assertMutationCurrent?.();
            await preparedChanges.commit(options.assertMutationCurrent);
            // Committing already-indexed edits moves HEAD without changing content.
            // Only a clean checkout that held still around the scan proves the match.
            const publishedGit = currentPublicationSource.ref.publication.git;
            if (
                options.rootMutationLease
                && initialGit?.commit
                && !initialGit.dirty
                && (publishedGit?.commit !== initialGit.commit || publishedGit.dirty)
            ) {
                const git = await stableGitCheckout(canonicalRoot, initialGit);
                if (git) {
                    this.ports.relabelCurrentPublicationGit(
                        canonicalRoot, currentPublicationId, git, options.rootMutationLease,
                    );
                }
            }
            progressCallback?.({ phase: 'No changes detected', current: 100, total: 100, percentage: 100 });
            console.log('[Context] ✅ No file changes detected.');
            this.ports.clearSynchronizerMutationTarget(synchronizerKey);
            return {
                added: 0,
                removed: 0,
                modified: 0,
                changedFiles: [],
                collectionName,
                indexedFiles: currentPublicationSource.ref.publication.vector.indexedFiles,
                totalChunks: currentPublicationSource.ref.publication.vector.totalChunks,
                indexStatus: currentPublicationSource.ref.publication.status === 'complete' ? 'completed' : 'limit_reached',
            };
        }

        if (
            !currentPublicationSource.ref.publication.navigation
            || this.ports.vectorDatabase.getPublicationCapabilities?.().atomicCandidatePublication === 'unsupported'
            || !this.ports.vectorDatabase.forkCollection
        ) {
            throw new AtomicIncrementalPublicationUnsupportedError();
        }

        const reused = await this.syncFromRetainedPublication({
            initialGit, codebasePath, canonicalRoot, sealedPolicy, synchronizerKey,
            current: currentPublicationSource, currentChanges: preparedChanges,
            options, progressCallback, resourcePlan,
        });
        if (reused) return reused;

        this.retainResolutionState(canonicalRoot, currentPublicationSource.ref, false);
        return this.performAtomicDeltaPublication({
            initialGit,
            codebasePath,
            canonicalRoot,
            sourcePublication: currentPublicationSource.ref,
            currentPublicationId,
            sourceCollectionName: collectionName,
            sealedPolicy,
            synchronizerKey,
            ...preparedSource,
            options,
            progressCallback,
            resourcePlan,
        });
    }

    /** Compares the checkout with one Publication's source checkpoint. */
    private async prepareSourceChanges(
        canonicalRoot: string,
        synchronizer: FileSynchronizer,
        publicationSignal: AbortSignal | undefined,
        options?: { readonly forceFullHash?: boolean },
    ): Promise<PreparedSourceChanges> {
        let {
            resolutionSourceControls,
            packageOwnershipSourceControls,
            publicationSourceControls,
        } = await perfSpan('sync.source_controls', () => collectPublicationSourceControls(
            canonicalRoot,
            synchronizer.getTrackedRelativePaths(),
            this.ports.resolutionAnalyzer,
        ), { initial: true });
        synchronizer.setAdditionalObservablePaths(publicationSourceControls);
        const prepareSource = () => synchronizer.prepareChanges({
            publicationSignal,
            ...(options?.forceFullHash ? { forceFullHash: true } : {}),
        });
        let preparedChanges = await perfSpan('sync.prepare_changes', prepareSource);
        const initialControlSet = new Set(publicationSourceControls);
        const controlsMayHaveChanged = preparedChanges.changes.added.length > 0
            || preparedChanges.changes.removed.length > 0
            || preparedChanges.changes.modified.some((filePath) => initialControlSet.has(filePath));
        if (controlsMayHaveChanged) {
            const nextResolutionSourcePaths = new Set(synchronizer.getTrackedRelativePaths());
            for (const filePath of preparedChanges.changes.removed) nextResolutionSourcePaths.delete(filePath);
            for (const filePath of preparedChanges.changes.added) nextResolutionSourcePaths.add(filePath);
            const {
                resolutionSourceControls: nextResolutionSourceControls,
                packageOwnershipSourceControls: nextPackageOwnershipSourceControls,
                publicationSourceControls: nextPublicationSourceControls,
            } = await perfSpan('sync.source_controls', () => collectPublicationSourceControls(
                canonicalRoot,
                [...nextResolutionSourcePaths],
                this.ports.resolutionAnalyzer,
            ));
            if (JSON.stringify(nextPublicationSourceControls) !== JSON.stringify(publicationSourceControls)) {
                resolutionSourceControls = nextResolutionSourceControls;
                packageOwnershipSourceControls = nextPackageOwnershipSourceControls;
                publicationSourceControls = nextPublicationSourceControls;
                synchronizer.setAdditionalObservablePaths(publicationSourceControls);
                preparedChanges = await perfSpan('sync.prepare_changes', prepareSource, { retry: true });
            }
        }
        return {
            synchronizer,
            preparedChanges,
            resolutionSourceControls: new Set(resolutionSourceControls),
            packageOwnershipSourceControls: new Set(packageOwnershipSourceControls),
        };
    }

    /** The Publication directory that owns an address's navigation root. */
    private publicationDirectory(canonicalRoot: string, publicationId: string): string | undefined {
        const navigation = this.ports.getPublicationNavigation(canonicalRoot, publicationId);
        return navigation ? path.dirname(navigation.navigationRoot) : undefined;
    }

    private retainResolutionState(canonicalRoot: string, publication: PublicationRef, replacing: boolean): void {
        // An ordinary edit on a dirty checkout never comes back, so it needs no copy.
        if (!replacing && !describeReusablePublication(publication.publication)) return;
        const directory = this.publicationDirectory(canonicalRoot, publication.id);
        if (directory) this.ports.resolutionAnalyzer?.retainState?.(canonicalRoot, directory);
    }

    private restoreResolutionState(canonicalRoot: string, publicationId: string): void {
        const directory = this.publicationDirectory(canonicalRoot, publicationId);
        if (directory) this.ports.resolutionAnalyzer?.restoreState?.(canonicalRoot, directory);
    }

    private restoreResolutionStateFromSibling(
        targetRoot: string,
        siblingRoot: string,
        siblingPublicationId: string,
    ): void {
        const directory = this.publicationDirectory(siblingRoot, siblingPublicationId);
        if (directory) {
            this.ports.resolutionAnalyzer?.restoreState?.(targetRoot, directory, siblingRoot);
        }
    }

    /**
     * Syncs from a retained Publication when one is closer to the checkout than the
     * current one. Returns null whenever that is not provably right, and the caller
     * then syncs from the current Publication as if nothing had been retained.
     */
    private async syncFromRetainedPublication(input: {
        initialGit: GitCheckout | null;
        codebasePath: string;
        canonicalRoot: string;
        sealedPolicy: ResolvedIndexPolicy;
        synchronizerKey: string;
        current: PublicationSource;
        currentChanges: PreparedSourceChanges['preparedChanges'];
        options: ReindexByChangeOptions;
        progressCallback?: (progress: IndexingProgress) => void;
        resourcePlan: IndexingResourcePlan;
    }): Promise<ReindexByChangeResult | null> {
        const { canonicalRoot, codebasePath, options } = input;
        const lease = options.rootMutationLease;
        if (!lease) return null;
        const { added, removed, modified } = input.currentChanges.changes;
        // Callers track changes against what was current, not against the reused source.
        const changedFiles = Array.from(new Set([...added, ...removed, ...modified]));
        const reported = { added: added.length, removed: removed.length, modified: modified.length, changedFiles };
        let restored = false;
        try {
            const source = await perfSpan('sync.select_retained', async () => selectCloserPublication(
                this.ports.listReusablePublications(canonicalRoot), input.currentChanges.fileHashes, changedFiles.length,
            ));
            if (!source || !await perfSpan('sync.verify_retained', () => this.ports.isPublicationIntact(source.ref))) return null;
            const { publication } = source.ref;
            const prepared = await this.prepareSourceChanges(canonicalRoot, new FileSynchronizer(
                canonicalRoot,
                this.ports.getActiveIgnorePatterns(codebasePath),
                this.ports.getIndexedExtensionsForCodebase(codebasePath),
                { sourceCheckpoint: source.checkpoint },
            ), options.publicationSignal);
            const { changes } = prepared.preparedChanges;
            const remaining = changes.added.length + changes.removed.length + changes.modified.length;
            // Files can change between the two scans.
            if (remaining >= changedFiles.length) return null;
            // Each scan trusts its own checkpoint's hash for a file whose stat still
            // matches, so a wrong retained hash shows only as a disagreement.
            const observed = input.currentChanges.fileHashes;
            const { fileHashes } = prepared.preparedChanges;
            if (fileHashes.size !== observed.size
                || [...fileHashes].some(([filePath, hash]) => observed.get(filePath) !== hash)) return null;

            // The retained state replaces the current one, so keep that first: an
            // abandoned sync leaves the current Publication as the next base.
            this.retainResolutionState(canonicalRoot, input.current.ref, true);
            this.restoreResolutionState(canonicalRoot, source.ref.id);
            restored = true;
            if (remaining > 0) {
                const result = await this.performAtomicDeltaPublication({
                    initialGit: input.initialGit,
                    codebasePath,
                    canonicalRoot,
                    sourcePublication: source.ref,
                    currentPublicationId: input.current.ref.id,
                    sourceCollectionName: publication.vector.collectionName,
                    sealedPolicy: input.sealedPolicy,
                    synchronizerKey: input.synchronizerKey,
                    ...prepared,
                    options,
                    progressCallback: input.progressCallback,
                    resourcePlan: input.resourcePlan,
                });
                return { ...result, ...reported };
            }

            const git = await stableGitCheckout(canonicalRoot, input.initialGit);
            await prepared.preparedChanges.assertSourceObservationCurrent();
            if (!await this.ports.isObservedIndexPolicyControlSignatureCurrent(
                input.sealedPolicy as ObservedResolvedIndexPolicy,
            )) throw new Error('index_policy_changed: Repository index-policy controls changed during the sync.');
            options.assertMutationCurrent?.();
            if (this.ports.getCurrentPublicationSourceCheckpoint(canonicalRoot)?.ref.id !== input.current.ref.id) {
                throw new Error(`Cannot reuse Publication '${source.ref.id}': the current Publication changed during the sync.`);
            }
            try {
                this.ports.reactivatePublication(canonicalRoot, source.ref.id, git, lease);
            } catch (error) {
                if (!(error instanceof PublicationActivationError) || error.durability !== 'durable') throw error;
                console.warn(`[Context] Publication '${source.ref.id}' became crash-durable before reactivation acknowledgement failed: ${String(error.activationCause)}`);
            }
            await prepared.preparedChanges.commit(options.assertMutationCurrent);
            for (const key of [input.synchronizerKey, publication.vector.collectionName]) {
                this.ports.registerSynchronizerForPublication(key, source.ref.id, prepared.synchronizer);
            }
            this.retainNavigationDeltaState(undefined);
            try {
                await this.ports.collectPublicationGarbage(canonicalRoot, lease);
            } catch (error) {
                console.warn(`[Context] Publication GC after reuse retained retryable historical state for '${canonicalRoot}': ${String(error)}`);
            }
            input.progressCallback?.({ phase: 'Reused an earlier index', current: 100, total: 100, percentage: 100 });
            console.log(`[Context] ✅ Reused Publication '${source.ref.id}' for ${changedFiles.length} changed file(s).`);
            return {
                ...reported,
                collectionName: publication.vector.collectionName,
                indexedFiles: publication.vector.indexedFiles,
                totalChunks: publication.vector.totalChunks,
                indexStatus: 'completed',
            };
        } catch (error) {
            options.assertMutationCurrent?.();
            options.publicationSignal?.throwIfAborted();
            // The pointer may already have moved, so another attempt has no safe base.
            if (this.ports.getCurrentPublicationSourceCheckpoint(canonicalRoot)?.ref.id !== input.current.ref.id) throw error;
            if (restored) this.restoreResolutionState(canonicalRoot, input.current.ref.id);
            console.warn(`[Context] Could not reuse a retained Publication for '${canonicalRoot}'; syncing from the current one: ${error instanceof Error ? error.message : String(error)}`);
            return null;
        }
    }

    private async collectSemanticAuxiliariesForLanguage(
        canonicalRoot: string,
        language: string,
        registry: SemanticLanguageRegistry,
        observedFileHashes: ReadonlyMap<string, string>,
    ): Promise<SemanticAuxiliaryFile[]> {
        const desc = registry.getDescriptor(language);
        if (!desc || desc.auxiliaryFiles.length === 0) return [];

        const results: SemanticAuxiliaryFile[] = [];
        // The prepared checkpoint owns file selection, including ignore and observation policy.
        for (const [relativePath, expectedHash] of observedFileHashes) {
            const match = registry.matchAuxiliaries(relativePath).find((entry) => entry.language === language);
            if (!match) continue;
            const handle = await openRegularFileInsideRoot(path.resolve(canonicalRoot, relativePath), canonicalRoot);
            let contentBytes: Buffer;
            try {
                contentBytes = await handle.readFile();
            } finally {
                await handle.close();
            }
            // Observed hashes cover raw bytes: hash before decoding so non-UTF-8 sources match.
            const sourceHash = crypto.createHash('sha256').update(contentBytes).digest('hex');
            const content = contentBytes.toString('utf8');
            if (sourceHash !== expectedHash) {
                throw new Error(`Semantic auxiliary source hash mismatch for ${relativePath}: expected ${expectedHash}, got ${sourceHash}`);
            }
            results.push({ path: relativePath, role: match.role, source: content, sourceHash });
        }
        return results.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    }

    private readSemanticSources(canonicalRoot: string, files: readonly SymbolRegistryManifestFile[]): SemanticSourceFile[] {
        const sourceFiles: SemanticSourceFile[] = [];
        for (const f of files) {
            const fullPath = path.resolve(canonicalRoot, f.path);
            let sourceBytes: Buffer;
            try {
                // The delta rebuild reads every file of an affected language.
                const fd = openRegularFileInsideRootSync(fullPath, canonicalRoot);
                try {
                    sourceBytes = fs.readFileSync(fd);
                } finally {
                    fs.closeSync(fd);
                }
            } catch {
                throw new Error(`Failed to read semantic source file during delta rebuild: ${f.path}`);
            }
            // Manifest hashes cover raw bytes, including non-UTF-8 input.
            const sourceHash = crypto.createHash('sha256').update(sourceBytes).digest('hex');
            const source = sourceBytes.toString('utf8');
            if (f.hash && f.hash !== sourceHash) {
                throw new Error(`Semantic source hash mismatch for ${f.path}: expected ${f.hash}, got ${sourceHash}`);
            }
            sourceFiles.push({ path: f.path, source, sourceHash });
        }
        return sourceFiles;
    }

    private async rebuildNavigationArtifactsForSyncDelta(
        canonicalRoot: string,
        existingRegistry: SymbolRegistry,
        changedRelativePaths: string[],
        rebuiltSymbolRecords: SymbolRecord[],
        rebuiltManifestFiles: SymbolRegistryManifestFile[],
        sourcePublicationId: string,
        sourceNavigationRoot: string,
        publicationId: string,
        navigationRoot: string,
        observedFileHashes: ReadonlyMap<string, string>,
        assertMutationCurrent?: () => void,
        analysisByFile?: Map<string, RelationshipAnalysisEvidence>,
        existingRelationshipState?: CachedNavigationDeltaState,
        onPhaseTiming?: ReindexByChangeOptions['onPhaseTiming'],
        onRelationshipProgress?: (progress: RelationshipResolutionProgress) => void,
        resourcePlan?: IndexingResourcePlan,
        identifierTokensByFile?: ReadonlyMap<string, readonly string[] | null>,
        identifierValidUtf8ByFile?: ReadonlyMap<string, boolean>,
        publicationSignal?: AbortSignal,
        sourceNormalizedRootPath: string = canonicalRoot,
    ): Promise<NavigationDeltaBuildResult> {
        const measurePhase = async <T>(
            phase:
                | 'publication_relationship_load'
                | 'publication_relationship_delta'
                | 'publication_sidecar_stage',
            run: () => Promise<T> | T,
        ): Promise<T> => {
            const startedAt = performance.now();
            try {
                return await run();
            } finally {
                onPhaseTiming?.(phase, Math.max(0, performance.now() - startedAt));
            }
        };
        const replacedPaths = new Set<string>([
            ...changedRelativePaths.map((filePath) => filePath.replace(/\\/g, '/').replace(/^\/+/, '')),
            ...rebuiltManifestFiles.map((file) => file.path),
        ]);
        const retainedAnalysisByFile = new Map<string, RelationshipAnalysisEvidence>();
        const previousAnalysisByFile = new Map<string, RelationshipAnalysisEvidence>();
        let loadMs = 0;
        const selected = existingRelationshipState || this.ports.isRepositoryVocabularyIndexingEnabled?.() ? undefined
            : selectDeltaSource(existingRegistry, replacedPaths, rebuiltSymbolRecords, rebuiltManifestFiles);
        const loadEvidence = async (files: ReadonlySet<string>) => {
            if (!selected) return;
            const start = performance.now();
            await measurePhase('publication_relationship_load', () =>
                selected.load(files, sourcePublicationId, sourceNavigationRoot));
            loadMs += performance.now() - start;
        };
        if (selected) await loadEvidence(selected.selected);
        const existingRelationships = existingRelationshipState
            ? {
                status: 'ok' as const,
                records: existingRelationshipState.records,
                analysisByFile: existingRelationshipState.analysisByFile,
                providerCoverage: existingRelationshipState.providerCoverage,
            }
            : selected ? { ...selected, status: 'ok' as const } : await measurePhase(
                'publication_relationship_load',
                () => readRelationshipSidecar({
                    normalizedRootPath: sourceNormalizedRootPath,
                    publicationId: sourcePublicationId,
                    navigationRoot: sourceNavigationRoot,
                }),
            );
        if (existingRelationships.status === 'ok') {
            for (const file of existingRegistry.manifest.files) {
                const evidence = existingRelationships.analysisByFile.get(file.path);
                if (evidence) previousAnalysisByFile.set(file.path, evidence);
                if (replacedPaths.has(file.path)) continue;
                if (evidence) retainedAnalysisByFile.set(file.path, evidence);
            }
        }
        for (const [filePath, evidence] of analysisByFile ?? []) {
            retainedAnalysisByFile.set(filePath, evidence);
        }

        const mergedManifestFiles = [
            ...existingRegistry.manifest.files.filter((file) => !replacedPaths.has(file.path)),
            ...rebuiltManifestFiles,
        ].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

        if (existingRelationships.status !== 'ok') {
            throw new Error('Atomic navigation delta cannot read the source Publication relationships; reindex is required.');
        }

        {
            const replacement = buildSymbolRegistry({
                manifest: {
                    schemaVersion: SYMBOL_REGISTRY_SCHEMA_VERSION,
                    normalizedRootPath: canonicalRoot,
                    rootFingerprint: this.ports.buildRootFingerprint(canonicalRoot),
                    indexPolicyHash: existingRegistry.manifest.indexPolicyHash,
                    languageRouterVersion: this.ports.getLanguageRouterVersion(),
                    extractorVersion: this.ports.getSymbolExtractorVersion(),
                    relationshipVersion: this.ports.getRelationshipVersion(),
                    builtAt: new Date().toISOString(),
                    files: mergedManifestFiles,
                },
                symbols: selected ? rebuiltSymbolRecords : [
                    ...existingRegistry.symbols.filter(s => !replacedPaths.has(s.file)), ...rebuiltSymbolRecords,
                ],
            });
            const registry = selected ? overlayRegistry(existingRegistry, replacement, replacedPaths) : replacement;
            if (selected) indexForks.set(registry, {
                parent: selected.parent, changed: replacedPaths, retained: selected.retained,
                replacement, removedExact: selected.removedExact,
            });

            const semanticRegistry = this.ports.semanticLanguageRegistry ?? defaultSemanticLanguageRegistry;
            const inheritedProviderCoverage: readonly SemanticProviderCoverage[] = existingRelationshipState
                ? existingRelationshipState.providerCoverage
                : ('manifest' in existingRelationships
                    ? existingRelationships.manifest.providerCoverage
                    : []);
            const providerCoverageByKey = new Map<string, SemanticProviderCoverage>(
                inheritedProviderCoverage.map((coverage) => [providerCoverageKey(coverage), coverage]),
            );
            const semanticKeys = new Map(existingRelationshipState?.semanticKeys
                ?? selected?.semanticKeys ?? snapshotSemanticKeys(existingRegistry));
            for (const path of replacedPaths) semanticKeys.delete(path);
            const semanticEvidenceByLanguage = new Map<string, SemanticProjectEvidence>();

            if (this.ports.semanticAnalyzer) {
                const affectedSemanticLanguages = new Set<string>();
                for (const filePath of replacedPaths) {
                    const auxMatches = semanticRegistry.matchAuxiliaries(filePath);
                    for (const match of auxMatches) {
                        if (this.ports.semanticAnalyzer.supportsLanguage(match.language)) {
                            affectedSemanticLanguages.add(match.language);
                        }
                    }
                    const fileEntry = mergedManifestFiles.find((f) => f.path === filePath)
                        ?? existingRegistry.manifest.files.find((f) => f.path === filePath);
                    if (fileEntry && this.ports.semanticAnalyzer.supportsLanguage(fileEntry.language)) {
                        affectedSemanticLanguages.add(fileEntry.language);
                    }
                }

                for (const lang of affectedSemanticLanguages) {
                    const langFiles = mergedManifestFiles.filter((f) => f.language === lang);
                    for (const file of langFiles) semanticKeys.delete(file.path);
                    const readStartedAt = performance.now();
                    const sourceFiles = this.readSemanticSources(canonicalRoot, langFiles);
                    perfTrace('navigation.semantic.read', performance.now() - readStartedAt, { language: lang, files: langFiles.length });
                    const auxiliaryFiles = await perfSpan('navigation.semantic.auxiliaries', () => this.collectSemanticAuxiliariesForLanguage(
                        canonicalRoot,
                        lang,
                        semanticRegistry,
                        observedFileHashes,
                    ), { language: lang });
                    const descriptor = semanticRegistry.getDescriptor(lang);
                    if (!descriptor) {
                        throw new Error(`Semantic provider metadata is unavailable for '${lang}'.`);
                    }
                    try {
                        const evidence = await perfSpan('navigation.semantic', () => this.ports.semanticAnalyzer!.analyze({
                            language: lang,
                            sourceRoot: canonicalRoot,
                            sourceFiles,
                            auxiliaryFiles,
                        }), { language: lang, files: sourceFiles.length });
                        const coverage = evidence.coverage ?? {
                            language: lang,
                            providerId: descriptor.providerId,
                            providerVersion: descriptor.providerVersion,
                            environmentConfigId: descriptor.environmentConfigId,
                            status: 'complete' as const,
                            sourceFileCount: sourceFiles.length,
                            analyzedSourceFileCount: sourceFiles.length,
                        };
                        semanticEvidenceByLanguage.set(lang, indexSemanticEvidence(
                            semanticKeys, sourceFiles, evidence, coverage,
                            selected ? { retained: selected.retained, changed: replacedPaths } : undefined,
                        ));
                        providerCoverageByKey.set(providerCoverageKey(coverage), coverage);
                    } catch (error) {
                        const coverage = unavailableProviderCoverage({
                            language: lang,
                            providerId: descriptor.providerId,
                            providerVersion: descriptor.providerVersion,
                            environmentConfigId: descriptor.environmentConfigId,
                            sourceFileCount: sourceFiles.length,
                            error,
                        });
                        providerCoverageByKey.set(providerCoverageKey(coverage), coverage);
                        semanticEvidenceByLanguage.set(lang, {
                            language: lang,
                            occurrencesByFile: new Map(),
                            coverage,
                        });
                        console.warn(
                            `[Context] Optional semantic provider '${coverage.providerId}' failed for '${lang}' during delta rebuild; `
                            + `continuing with degraded relationship coverage: ${coverage.failureMessage}`,
                        );
                    }
                }
            }

            const resolutionEvidenceByLanguage = new Map<string, ResolutionProjectEvidence>();
            if (this.ports.resolutionAnalyzer) {
                // When the base publication had no JS-configured projects and every
                // changed path is a TypeScript source file, JS project membership
                // and resolution cannot change.
                const existingJsCoverage = inheritedProviderCoverage.find(
                    (coverage) => coverage.language === 'javascript',
                );
                const jsCouldBeAffected = existingJsCoverage !== undefined
                    || [...replacedPaths].some((filePath) => !/\.(?:ts|tsx|mts|cts)$/i.test(filePath));
                for (const language of new Set(mergedManifestFiles.map((file) => file.language))) {
                    if (!this.ports.resolutionAnalyzer.supportsLanguage(language)) continue;
                    if (language === 'javascript' && !jsCouldBeAffected) continue;
                    const languageFiles = mergedManifestFiles
                        .filter((file) => file.language === language)
                        .map((file) => file.path);
                    try {
                        const evidence = await perfSpan('navigation.resolution', () => this.ports.resolutionAnalyzer!.analyze({
                            rootPath: canonicalRoot,
                            language,
                            registry,
                            previousRegistry: existingRegistry,
                            previousTargetClaims: language === 'typescript' && existingRelationships.status === 'ok'
                                ? previousTypeScriptTargetClaims(replacedPaths, previousAnalysisByFile) : undefined,
                            changedFiles: replacedPaths,
                            resourcePlan,
                            allowPackedClaims: true,
                        }), { language, files: languageFiles.length });
                        resolutionEvidenceByLanguage.set(language, evidence);
                        const coverage = evidence.coverage ?? {
                            language,
                            providerId: evidence.providerId,
                            providerVersion: evidence.providerVersion,
                            environmentConfigId: evidence.environmentConfigId,
                            status: 'complete' as const,
                            sourceFileCount: languageFiles.length,
                            analyzedSourceFileCount: languageFiles.length,
                        };
                        if (!(language === 'javascript' && coverage.sourceFileCount === 0 && coverage.status === 'complete')) {
                            providerCoverageByKey.set(providerCoverageKey(coverage), coverage);
                        }
                    } catch (error) {
                        let metadata: Awaited<ReturnType<NonNullable<ResolutionProjectAnalyzer['getProviderMetadata']>>>;
                        try {
                            metadata = await this.ports.resolutionAnalyzer.getProviderMetadata?.(language);
                        } catch {
                            metadata = undefined;
                        }
                        if (!metadata) throw error;
                        let ownedFiles: ReadonlySet<string> | undefined;
                        if (language === 'javascript') {
                            const errorOwned = (error as { ownedSourceFiles?: ReadonlySet<string> } | undefined)?.ownedSourceFiles;
                            if (errorOwned) {
                                ownedFiles = errorOwned;
                            } else {
                                try {
                                    ownedFiles = await this.ports.resolutionAnalyzer.getOwnedSourceFiles?.({
                                        rootPath: canonicalRoot,
                                        language,
                                        registry,
                                    });
                                } catch {
                                    ownedFiles = undefined;
                                }
                            }
                        }
                        const unavailableLanguageFiles = ownedFiles ?? new Set(languageFiles);
                        const coverage = unavailableProviderCoverage({
                            language,
                            providerId: metadata.providerId,
                            providerVersion: metadata.providerVersion,
                            ...(metadata.environmentConfigId
                                ? { environmentConfigId: metadata.environmentConfigId }
                                : {}),
                            sourceFileCount: unavailableLanguageFiles.size,
                            error,
                        });
                        providerCoverageByKey.set(providerCoverageKey(coverage), coverage);
                        resolutionEvidenceByLanguage.set(language, {
                            language,
                            providerId: coverage.providerId,
                            providerVersion: coverage.providerVersion,
                            environmentConfigId: coverage.environmentConfigId ?? `unavailable:${coverage.providerId}`,
                            claimsByFile: new Map(),
                            affectedSourceFiles: unavailableLanguageFiles,
                            ...(language === 'javascript' ? { ownedSourceFiles: unavailableLanguageFiles } : {}),
                            coverage,
                        });
                        console.warn(
                            `[Context] Optional resolution provider '${coverage.providerId}' failed for '${language}' during delta rebuild; `
                            + `continuing with degraded relationship coverage: ${coverage.failureMessage}`,
                        );
                    }
                }
            }

            if (selected) {
                // Semantic providers may widen the dependency-based set. Fetch those
                // owners before admission so their full call and binding facts survive.
                const additional = new Set<string>();
                for (const [language, evidence] of resolutionEvidenceByLanguage) {
                    if (evidence.affectedSourceFiles) {
                        for (const file of evidence.affectedSourceFiles) additional.add(file);
                    } else {
                        for (const file of mergedManifestFiles) if (file.language === language) additional.add(file.path);
                    }
                }
                for (const file of mergedManifestFiles) {
                    const evidence = semanticEvidenceByLanguage.get(file.language);
                    if (evidence && (!evidence.affectedSourceFiles || evidence.affectedSourceFiles.has(file.path))) {
                        additional.add(file.path);
                    }
                }
                await loadEvidence(additional);
                for (const [file, evidence] of selected.analysisByFile) {
                    previousAnalysisByFile.set(file, evidence);
                    if (!replacedPaths.has(file)) retainedAnalysisByFile.set(file, evidence);
                }
                perfTrace('navigation.delta.evidence', loadMs, { loaded: selected.analysisByFile.size, retained: selected.retained.size });
            }
            const relationshipDelta = await measurePhase(
                'publication_relationship_delta',
                () => buildRelationshipDeltaAsync({
                    previousRegistry: registryLookupView(existingRegistry),
                    registry,
                    existingRecords: existingRelationships.records,
                    analysisByFile: retainedAnalysisByFile,
                    changedFiles: replacedPaths,
                    previousAnalysisByFile,
                    semanticRegistry,
                    semanticEvidenceByLanguage,
                    resolutionEvidenceByLanguage,
                }, { assertCurrent: assertMutationCurrent, onProgress: onRelationshipProgress }),
            );
            assertMutationCurrent?.();
            const fork = indexForks.get(registry);
            if (fork && selected) fork.removedExact = selected.removedExact;
            const candidate = await measurePhase(
                'publication_sidecar_stage',
                () => stagePublicationNavigation({
                    signal: publicationSignal,
                    semanticKeys,
                    repositoryVocabularyEnabled: this.ports.isRepositoryVocabularyIndexingEnabled?.() ?? false,
                    publicationId,
                    navigationRoot,
                    registry,
                    records: relationshipDelta.records,
                    analysisByFile: retainedAnalysisByFile,
                    identifierTokensByFile,
                    identifierValidUtf8ByFile,
                    providerCoverage: [...providerCoverageByKey.values()],
                    deltaReuse: {
                        retainedKeys: selected?.retained,
                        basePublicationId: sourcePublicationId,
                        baseNavigationRoot: sourceNavigationRoot,
                        baseNormalizedRootPath: sourceNormalizedRootPath,
                        symbolFilesToRewrite: [...replacedPaths],
                        relationshipFilesToRewrite: relationshipDelta.filesToRewrite,
                    },
                }),
            );
            console.log(
                `[Context] 🧭 Staged Publication '${publicationId}' navigation delta affecting `
                + `${relationshipDelta.affectedFiles.length} relationship owner(s), rewriting ${relationshipDelta.filesToRewrite.length}; `
                + `shared ${candidate.physical.sharedFiles} file(s) and wrote `
                + `${candidate.physical.physicallyWrittenBytes} physical byte(s).`,
            );
            return {
                candidate,
                state: {
                    canonicalRoot,
                    publicationId,
                    navigationRoot,
                    symbolRegistryManifestHash: candidate.manifestHash,
                    relationshipManifestHash: candidate.relationshipManifestHash,
                    registry,
                    semanticKeys,
                    records: relationshipDelta.records,
                    analysisByFile: retainedAnalysisByFile,
                    providerCoverage: [...providerCoverageByKey.values()],
                },
            };
        }

    }

    async reindexByChange(
        codebasePath: string,
        progressCallback?: (progress: IndexingProgress) => void,
        options: ReindexByChangeOptions = {}
    ): Promise<ReindexByChangeResult> {
        assertDescriptorBoundIndexingSupported();
        const canonicalRoot = this.ports.canonicalizeCodebasePath(codebasePath);
        return this.runSerializedReindexByChange(
            canonicalRoot,
            () => this.performReindexByChange(codebasePath, progressCallback, options),
        );
    }

    async resolveIndexPolicyForCodebase(
        codebasePath: string,
        update: CustomIndexPolicyUpdate = {},
    ): Promise<ObservedResolvedIndexPolicy> {
        const canonicalRoot = this.ports.canonicalizeCodebasePath(codebasePath);
        const loadPolicyStartedAt = isPerfTraceEnabled() ? performance.now() : undefined;
        this.ports.indexPolicyRuntimeService.loadCurrentPublicationPolicy(canonicalRoot);
        if (loadPolicyStartedAt !== undefined) perfTrace('index.policy.load_publication', performance.now() - loadPolicyStartedAt);
        if (!isPerfTraceEnabled()) {
            return this.ports.resolveIndexPolicyFromCurrentInputs(canonicalRoot, update, true, true);
        }
        const policyStartedAt = performance.now();
        const policy = await this.ports.resolveIndexPolicyFromCurrentInputs(canonicalRoot, update, true, true);
        perfTrace('index.policy.resolve_observed', performance.now() - policyStartedAt, { profile: policy.profile });
        return policy;
    }

    /**
     * Loads a Publication's registry and relationships into the warm delta
     * state before a sync needs them (the pre-started sync worker). The state
     * is retained only when the navigation observation token is unchanged
     * across the reads; `resolveReusableNavigationDeltaState` checks it again
     * at use, so a stale preload falls back to the sidecar reads. The
     * preload has no idle release: its process exists only to run one sync.
     */
    async prewarmNavigationDeltaState(
        canonicalRoot: string,
        publicationId: string,
        navigationRoot: string,
        preparationSignal?: AbortSignal,
    ): Promise<boolean> {
        const tokenBefore = this.ports.resolveNavigationObservationToken(canonicalRoot, publicationId);
        if (!tokenBefore) return false;
        const source = { normalizedRootPath: canonicalRoot, publicationId, navigationRoot };
        const snapshot = await readNavigationSnapshot(source);
        const registryRead = await readSymbolRegistrySidecar(source);
        if (registryRead.status !== 'ok') return false;
        const relationshipRead = await readRelationshipSidecar({
            normalizedRootPath: canonicalRoot,
            publicationId,
            navigationRoot,
        });
        if (relationshipRead.status !== 'ok') return false;
        const analyzer = this.ports.semanticAnalyzer;
        if ((analyzer?.prepareSourceTreesLazy || analyzer?.prepareSourceTrees) && !preparationSignal?.aborted) {
            const files = registryRead.registry.manifest.files;
            const languages = new Set(files.map(file => file.language).filter(language => analyzer.supportsLanguage(language)));
            if (languages.size === 1) {
                const language = [...languages][0];
                try {
                    const load = () => this.readSemanticSources(canonicalRoot, files.filter(file => file.language === language));
                    if (analyzer.prepareSourceTreesLazy) {
                        await analyzer.prepareSourceTreesLazy(language, load, preparationSignal);
                    } else {
                        await analyzer.prepareSourceTrees?.({ language, sourceFiles: load(), auxiliaryFiles: [] }, preparationSignal);
                    }
                } catch (error) {
                    if (!preparationSignal?.aborted) {
                        console.warn(`[Context] Semantic source preparation failed for '${language}': ${error instanceof Error ? error.message : String(error)}`);
                    }
                }
            }
        }
        if (this.ports.resolveNavigationObservationToken(canonicalRoot, publicationId) !== tokenBefore) {
            return false;
        }
        this.retainNavigationDeltaState({
            semanticKeys: snapshot ? snapshotSemanticKeys(snapshot.registry.registry) : undefined,
            canonicalRoot,
            publicationId,
            navigationRoot,
            symbolRegistryManifestHash: registryRead.manifestHash,
            relationshipManifestHash: relationshipRead.manifestHash,
            navigationObservationToken: tokenBefore,
            registry: registryRead.registry,
            records: relationshipRead.records,
            analysisByFile: relationshipRead.analysisByFile,
            providerCoverage: relationshipRead.manifest.providerCoverage,
        }, false);
        return true;
    }

    resolveReusableNavigationDeltaState(
        canonicalRoot: string,
        sourcePublicationId: string,
        navigationRoot: string,
    ): CachedNavigationDeltaState | undefined {
        const cached = this.navigationDeltaState;
        const currentObservation = cached
            && cached.canonicalRoot === canonicalRoot
            && cached.publicationId === sourcePublicationId
            && cached.navigationRoot === navigationRoot
            ? this.ports.resolveNavigationObservationToken(
                canonicalRoot,
                sourcePublicationId,
            )
            : null;
        if (
            cached
            && cached.canonicalRoot === canonicalRoot
            && cached.publicationId === sourcePublicationId
            && cached.navigationRoot === navigationRoot
            && cached.navigationObservationToken === currentObservation
        ) {
            this.retainNavigationDeltaState(cached);
            return cached;
        }
        if (cached?.canonicalRoot === canonicalRoot) {
            this.retainNavigationDeltaState(undefined);
        }
        return undefined;
    }

    private async runSerializedReindexByChange<T>(
        canonicalRoot: string,
        operation: () => Promise<T>,
    ): Promise<T> {
        const previous = this.reindexByChangeQueues.get(canonicalRoot) || Promise.resolve();
        let release!: () => void;
        const current = new Promise<void>((resolve) => {
            release = resolve;
        });
        this.reindexByChangeQueues.set(canonicalRoot, current);

        await previous;
        try {
            return await operation();
        } finally {
            release();
            if (this.reindexByChangeQueues.get(canonicalRoot) === current) {
                this.reindexByChangeQueues.delete(canonicalRoot);
            }
        }
    }

    private async verifyPreparedSyncPublication(
        codebasePath: string,
        collectionName: string,
        preparedFileHashes: ReadonlyMap<string, string>,
        publicationSourceControls: ReadonlySet<string>,
        expectedTotalChunks: number,
        navigationCandidate: StagedPublicationNavigation,
        preparedObservedTotalChunks?: number | null,
    ): Promise<void> {
        const canonicalRoot = this.ports.canonicalizeCodebasePath(codebasePath);
        const semanticRegistry = this.ports.semanticLanguageRegistry ?? defaultSemanticLanguageRegistry;
        const searchablePreparedFileHashes = new Map(
            [...preparedFileHashes.entries()].filter(([filePath]) => (
                !semanticRegistry.isAuxiliaryPath(filePath)
                && !publicationSourceControls.has(filePath)
            )),
        );
        // Navigation was staged from exactly these prepared files in this
        // process; re-reading and re-hashing it here only duplicated that work.
        if (
            navigationCandidate.normalizedRootPath !== canonicalRoot
            || navigationCandidate.sourceFileCount !== searchablePreparedFileHashes.size
        ) {
            throw new Error(
                'Cannot publish incremental completion proof: staged Publication navigation does not match the prepared synchronizer checkpoint.',
            );
        }

        const observedTotalChunks = preparedObservedTotalChunks === undefined
            ? await this.ports.countIndexedPayloadExactly(collectionName, undefined, expectedTotalChunks)
            : preparedObservedTotalChunks;
        if (observedTotalChunks === null) {
            throw new Error(
                `Cannot publish incremental completion proof: backend cannot prove the exact payload count for '${collectionName}'.`,
            );
        }
        if (observedTotalChunks !== expectedTotalChunks) {
            throw new Error(
                `Cannot publish incremental completion proof: expected ${expectedTotalChunks} chunks but observed ${observedTotalChunks}.`,
            );
        }
    }

}
