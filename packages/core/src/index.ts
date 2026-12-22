export {
    DEFAULT_IGNORE_PATTERNS,
    getSupportedExtensionsForIndexProfile,
} from './config/defaults';
export {
    MAX_INDEXED_SOURCE_FILE_BYTES,
    classifyFilePathByPolicy,
    isIndexableFileByPolicySync,
    isIndexableFileObservationByPolicySync,
    normalizeSupportedExtensions,
} from './config/index-policy';
export {
    loadSatoriRepoConfig,
} from './config/repo-config';
export {
    assertNetworkPolicyAllowsEndpoint,
    resolveExecutionPolicy,
} from './config/execution-profile';
export type {
    ExecutionProfile,
    NetworkPolicy,
} from './config/execution-profile';
export {
    SATORI_COLLECTION_FAMILY_PREFIXES,
} from './core/collection-naming';
export {
    Context,
} from './core/context';
export type {
    ContextConfig,
    ResolvedIndexPolicy,
} from './core/context';
export {
    parseIgnorePatterns,
    translateNestedGitignorePatterns,
} from './core/ignore-file-inputs';
export {
    getCustomExtensionsFromEnvironment,
    getCustomIgnorePatternsFromEnvironment,
} from './core/ignore-rule-service';
export {
    createIndexIgnoreMatcher,
} from './core/ignore-matcher';
export type {
    IndexIgnoreMatcher,
} from './core/ignore-matcher';
export {
    computeIndexPolicyControlSignature,
    observeIndexPolicyInputs,
} from './core/index-policy-input-observer';
export {
    EMBEDDING_PROJECTION_VERSION,
    LEXICAL_PROJECTION_VERSION,
} from './core/search-projections';
export {
    LexicalRetrievalModeUnsupportedError,
} from './core/semantic-search-service';
export {
    EMBEDDING_NORMALIZATION_POLICY_VERSION,
    Embedding,
    EmbeddingProviderError,
} from './embedding/base-embedding';
export type {
    EmbeddingIdentity,
    EmbeddingProviderErrorCode,
    EmbeddingVector,
} from './embedding/base-embedding';
export {
    POTION_DIMENSION,
    POTION_MAX_TIMEOUT_MS,
    POTION_MODEL_ID,
    POTION_SEMANTIC_VERSION,
    PotionEmbedding,
    restoreVerifiedOwnerExecutableBit,
} from './embedding/potion-embedding';
export { PotionEmbeddingPool, defaultPotionHelperCount } from './embedding/potion-embedding-pool';
export type {
    CustomIndexPolicyUpdate,
    IndexCodebaseResult,
    ObservedResolvedIndexPolicy,
    PublicationLease,
    PublicationNavigationStatus,
    PublicationRef,
} from './generation/contracts';
export { RuntimeArtifactMissingError } from './utils/worker-threads';
export type { RepositoryVocabularyResult, RepositoryVocabularyMatch, RepositoryVocabularyFilter } from './vocabulary/contracts';
export {
    AtomicIncrementalPublicationUnsupportedError,
    IndexFormatIncompatibleError,
} from './generation/errors';
export {
    DEFAULT_MAX_STORAGE_GIB,
    DEFAULT_WORKTREE_IDLE_DAYS,
    inspectSatoriStorage,
    runPublicationStorageMaintenance,
} from './generation/storage-maintenance';
export type {
    ReclaimRootReason,
    ReclaimedCollectionRecord,
    ReclaimedGenerationRecord,
    ReclaimedRootRecord,
    StorageBreakdown,
    StorageMaintenanceOptions,
    StorageMaintenanceResult,
} from './generation/storage-maintenance';
export {
    createLanguageAnalysisService,
} from './language-analysis/service';
export {
    analyzeGoSymbolStructure,
    analyzePythonSymbolStructure,
} from './language-analysis/tree-sitter-adapter';
export type {
    GoStructuralAnalysis,
    PythonStructuralAnalysis,
    SymbolStructuralAnalysis,
} from './language-analysis/tree-sitter-adapter';
export type {
    CodeChunk,
    LanguageAnalysisPort,
} from './language-analysis/types';
export {
    LANGUAGE_PARSER_VERSION,
    RELATIONSHIP_BUILDER_VERSION,
    SYMBOL_EXTRACTOR_VERSION,
} from './language-analysis/versions';
export {
    detectLanguageId,
    getLanguageIdFromFilename,
    getSupportedExtensionsForCapability,
    isSearchableLanguageSource,
    pathDeterminedLanguageId,
    isLanguageCapabilitySupportedForExtension,
    isLanguageCapabilitySupportedForFilename,
    isLanguageCapabilitySupportedForLanguage,
    normalizeLanguageId,
} from './language/registry';
export {
    resolveLanguageCapabilityEvidence,
} from './languages/evidence';
export type {
    LanguageCapabilityEvidenceSummary,
} from './languages/evidence';
export {
    beginSourceMeasurementObservation,
    finishSourceMeasurementObservation,
    recordSourceIo,
    recordSourceProcessing,
    sourceIoOwnerForCurrentOperation,
    withSourceMeasurementOperation,
} from './measurement/source-ledger';
export type {
    SourceIoOwner,
    SourceMeasurementObservation,
    SourceProcessingOutcome,
} from './measurement/source-ledger';
export {
    getGraphNeighbors,
    getRelationshipsForSymbol,
} from './navigation/query';
export { TRACE_PATH_RELATIONSHIP_KINDS, traceRelationshipPath } from './navigation/trace-path';
export type { TracePathDiagnostics, TracePathRelationshipKind, TraceRelationshipPathInput, TraceRelationshipPathResult } from './navigation/trace-path';
export type {
    GetRelationshipManifestInput,
} from './navigation/query';
export {
    JsonNavigationStore,
} from './navigation/store';
export {
    NAVIGATION_SNAPSHOT_FILE_NAME,
    resolveNavigationSnapshotPath,
} from './navigation/snapshot';
export {
    IDENTIFIER_POSTINGS_FILE_NAME,
    IDENTIFIER_POSTINGS_MAX_TOKENS_PER_FILE,
    MAX_IDENTIFIER_POSTINGS_BYTES,
    IdentifierPostingsIndex,
    buildIdentifierPostingsBuffer,
    extractExactIdentifierQueryTokens,
    extractSingleIdentifierLiteralPhrase,
    extractLiteralPhraseIdentifierRuns,
    extractWholeFileIdentifierTokens,
    isValidUtf8Bytes,
    parseIdentifierPostingsBuffer,
    readIdentifierPostingsFile,
    updateIdentifierPostingsBuffer,
} from './navigation/identifier-postings';
export type {
    LiteralPhraseIdentifierRun,
    LiteralPhraseIdentifierRunKind,
    IdentifierCandidatesResult,
    IdentifierPostingsDeltaInput,
    IdentifierPostingsFileInput,
    IdentifierPostingsFileRecord,
    IdentifierPostingsReadResult,
} from './navigation/identifier-postings';
export { rankSymbolMetadataBm25, splitIdentifierComponents, tokenizeMetadataField } from './navigation/metadata';
export { registryLookupView, lookupStructuralEdges } from './navigation/snapshot-index';
export type { RelationshipAdjacency, RelationshipAdjacencyRecord } from './navigation/relationship-adjacency';
export type {
    NavigationRelationshipAdjacencyState,
    NavigationResolutionEvidenceMatch,
    NavigationResolutionEvidenceMatchKind,
    NavigationResolutionEvidenceQueryInput,
    NavigationResolutionEvidenceState,
} from './navigation/store';
export {
    isRepositoryRelativePath,
} from './paths/repository-path';
export {
    PACKAGE_OWNERSHIP_SCHEMA_VERSION,
} from './packages/ownership';
export type {
    DiscoveredPackageOwnership,
    PackageFileOwnership,
    PackageOwnershipPackage,
    PackageWorkspaceKind,
    PackageWorkspaceRecord,
    CargoWorkspaceRecord,
    PublicationPackageOwnership,
} from './packages/ownership';
export {
    RESOLUTION_CALL_CONSTRUCTS,
    isProofBackedAuthoritativeCall,
} from './relationships/resolution';
export type {
    ResolutionCallConstruct,
    ResolutionCallObservation,
    ResolutionClaim,
    ResolutionObservedCandidate,
} from './relationships/resolution';
export {
    summarizeResolutionConstructCoverage,
} from './relationships/resolution-coverage';
export type {
    ResolutionConstructCoverage,
    ResolutionConstructCoverageGap,
    ResolutionConstructCandidateConflict,
    ResolutionConstructCoverageStatus,
} from './relationships/resolution-coverage';
export {
    isTestOrFixturePath,
} from './relationships/test-path';
export type {
    RerankExecutionDiagnostics,
    RerankOptions,
    RerankResult,
    Reranker,
} from './reranker/reranker';
export {
    DEFAULT_VOYAGE_RERANKER_MODEL,
    RerankerRequestError,
    VoyageAIReranker,
} from './reranker/voyageai-reranker';
export type {
    RerankerFailureKind,
} from './reranker/voyageai-reranker';
export {
    SYMBOL_REGISTRY_SCHEMA_VERSION,
} from './symbols/contracts';
export type {
    RelationshipManifest,
    RelationshipRecord,
    RepositoryOntologyTag,
    SymbolKind,
    SymbolRecord,
    SymbolRegistryManifest,
    SymbolSpan,
} from './symbols/contracts';
export {
    buildSymbolRecordsForFile,
    buildSymbolRegistry,
    createSymbolInstanceId,
    createSymbolKey,
    resolveOwnerSymbolForChunk,
} from './symbols/registry';
export type {
    SymbolRegistry,
} from './symbols/registry';
export {
    readSymbolRegistrySidecar,
} from './symbols/sidecar-reads';
export type {
    ReadSymbolRegistrySidecarResult,
} from './symbols/sidecar-reads';
export {
    computeSymbolQualitySummaryFromSidecarRead,
    computeSymbolQualitySummaryFromRegistry,
    summarizePublishedStructuralAnalysis,
    formatSymbolQualityMarker,
    unknownSymbolQualitySummary,
} from './symbols/symbol-quality';
export type {
    SymbolQualitySummary,
} from './symbols/symbol-quality';
export {
    SOURCE_OBSERVATION_CHANGED_ERROR_CODE,
    SourceObservationChangedError,
    isSourceObservationChangedError,
} from './sync/synchronizer';
export type { SourceObservationChangedStage } from './sync/synchronizer';
export {
    SOURCE_STAT_WITNESS_RACY_MARGIN_MS,
    buildCapturedSourceStatSignature,
    isSourceStatWitnessCurrent,
    isSourceStatWitnessSafeAtCapture,
} from './sync/source-stat-witness';
export {
    captureFileWitness,
    fileWitnessEqual,
    isRegularFileStat,
    readFileWitnessSync,
    readStableFileWithWitnessSync,
} from './sync/file-witness';
export type { FileWitness } from './sync/file-witness';
export { SATORI_STRICT_BACKGROUND_ENV } from './runtime-contract';
export {
    MAX_BACKGROUND_DIAGNOSTICS,
    assertNoActiveBackgroundTimers,
    clearBackgroundDiagnostics,
    getActiveBackgroundTimers,
    getBackgroundDiagnostics,
    isStrictBackgroundModeEnabled,
    recordBackgroundError,
    setBackgroundErrorSink,
    trackBackgroundTimer,
} from './runtime/background-diagnostics';
export type {
    BackgroundDiagnosticEntry,
    BackgroundErrorSink,
    TrackedBackgroundTimer,
} from './runtime/background-diagnostics';
export type { SnapshotFileStatSignature } from './sync/snapshot-codec';
export {
    RootBoundFileWindowLimitError,
    readStableRootBoundFileWindow,
} from './sync/root-bound-file-window';
export {
    RootBoundFileError,
    canUseDescriptorBoundSyncReads,
    descriptorPathInsideRootSync,
    openDirectoryInsideRootSync,
    canPublishRootBoundFileIdentity,
    openRegularFileInsideRoot,
    openRegularFileInsideRootNoFollow,
    openRegularFileWithIdentityInsideRoot,
    readFileDescriptorExactlySync,
    readFileHandleExactly,
    readStableRegularFileInsideRootNoFollowSync,
    sameRootBoundFileIdentity,
    verifyStableFileDescriptorObservation,
    verifyStableFileObservation,
} from './sync/root-bound-fs';
export type {
    ReadStableRegularFileSyncOptions,
    ReadStableRegularFileSyncResult,
    RootBoundFileIdentity,
} from './sync/root-bound-fs';
export type {
    SemanticSearchCandidateTrace,
    SemanticSearchCandidateTraceOccurrence,
    SemanticSearchCandidateTraceOptions,
    SemanticSearchExecutionResult,
    SemanticSearchRequest,
    SemanticSearchResult,
} from './types';
export {
    compareContractStrings,
} from './utils/compare-contract-strings';
export {
    envManager,
} from './utils/env-manager';
export { isPerfTraceEnabled, perfSpan, perfTrace } from './utils/perf-trace';
export {
    RemoteCollectionDeletePendingError,
    deleteCollectionWithVerification,
} from './vectordb/remote-delete';
export {
    terms as tokenizeNativeLexicalTerms,
} from './vectordb/native-artifact';
export type {
    CandidatePathsForTermsResult,
    VectorDatabase,
} from './vectordb/types';
export { createNativeLiteralClient } from './vectordb/native-literal';
export type { NativeFileStat, NativeLiteralClient, NativeScanResult, NativeScanStatus, NativeVerifyResult, NativeVerifyStatus } from './vectordb/native-literal';

export { IndexingResourcePlanner, restoreIndexingResourcePlan } from './indexing/resources';
export type { IndexingResourcePlan, IndexingProgress, IndexingMemoryStatus } from './indexing/resources';
