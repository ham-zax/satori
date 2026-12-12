// Re-export types and interfaces
export {
    VectorDocument,
    IndexedVectorDocument,
    SearchProjections,
    DenseCandidateRequest,
    LexicalCandidateRequest,
    VectorCandidate,
    VectorFilter,
    VectorFilterField,
    VectorFilterValue,
    VectorDocumentField,
    VectorDocumentQuery,
    VectorSearchResult,
    VectorDatabase,
    CollectionDetails,
    VectorStoreBackendInfo,
    VectorWriteAttemptSample,
    VectorWriteFlushReason,
    VectorWriteMetricsSnapshot,
    HybridSearchResult,
    RetrievalMode,
    ScorePolicy,
    BackendScoreKind,
    VectorStoreProviderIdentity,
} from './types';

// Implementation class exports
export { VectorDatabaseTestAdapter } from './test-adapter';
export {
    RemoteCollectionDeletePendingError,
    deleteCollectionWithVerification,
    VerifiedCollectionDeleteOptions,
    VerifiedCollectionDeleteResult
} from './remote-delete';
export {
    DELETED_ID_BATCH_SIZE,
    DELETED_PATH_BATCH_SIZE,
    deleteIndexedChunksForRelativePaths,
    type DeleteIndexedChunksOptions,
} from './path-chunk-delete';
