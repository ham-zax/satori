export type VectorRecord = Record<string, unknown>;

export interface VectorDocumentMetadata extends VectorRecord {
    language?: string;
    filePath?: string;
    breadcrumbs?: string[];
    indexedAt?: string;
    symbolId?: string;
    symbolLabel?: string;
    symbolKind?: string;
    ownerSymbolKey?: string;
    ownerSymbolInstanceId?: string;
    startByte?: number;
    endByte?: number;
}

// Interface definitions
export interface VectorDocument {
    id: string;
    vector: number[];
    content: string;
    relativePath: string;
    startLine: number;
    endLine: number;
    fileExtension: string;
    metadata: VectorDocumentMetadata;
}

export interface SearchProjections {
    readonly embeddingText: string;
    readonly lexicalText: string;
    readonly embeddingVersion: string;
    readonly lexicalVersion: string;
}

export interface IndexedVectorDocument {
    readonly document: VectorDocument;
    readonly projections: SearchProjections;
}

export type RetrievalMode = 'dense' | 'lexical' | 'hybrid';
export type VectorStoreProviderIdentity = 'Native';

export type ScorePolicy =
    | { kind: 'dense_similarity_min'; min: number }
    | { kind: 'topk_only' };

export type BackendScoreKind = 'dense_similarity' | 'lexical_rank' | 'rrf_fusion';

export type VectorFilterField = 'id' | 'relativePath' | 'fileExtension';
export type VectorFilterValue = string;

export type VectorFilter =
    | {
        readonly kind: 'comparison';
        readonly field: VectorFilterField;
        readonly operator: 'eq' | 'ne';
        readonly value: VectorFilterValue;
    }
    | {
        readonly kind: 'in';
        readonly field: VectorFilterField;
        readonly values: readonly VectorFilterValue[];
    }
    | {
        readonly kind: 'and';
        readonly operands: readonly VectorFilter[];
    };

export interface DenseCandidateRequest {
    readonly signal?: AbortSignal;
    readonly vector: readonly number[];
    readonly limit: number;
    readonly minimumScore?: number;
    readonly filter?: VectorFilter;
}

export interface LexicalCandidateRequest {
    readonly signal?: AbortSignal;
    readonly query: string;
    readonly limit: number;
    readonly filter?: VectorFilter;
    /** Backend-neutral term matching requested by diagnostic or retrieval policy. */
    readonly matchMode?: 'all_terms' | 'any_terms';
}

export interface VectorCandidate {
    document: VectorDocument;
    /**
     * Adapter-normalized backend rank score. The value must be finite and a
     * larger value must always represent a better match. Numeric ranges may
     * differ by retrieval arm; Core uses only the induced ordering for RRF.
     */
    score: number;
}

export type VectorSearchResult = VectorCandidate;
export type HybridSearchResult = VectorCandidate;

export type VectorDocumentField =
    | 'id'
    | 'content'
    | 'relativePath'
    | 'startLine'
    | 'endLine'
    | 'fileExtension'
    | 'metadata';

export interface VectorDocumentQuery {
    readonly filter?: VectorFilter;
    readonly fields: readonly VectorDocumentField[];
    readonly limit?: number;
}

export interface CollectionDetails {
    name: string;
    createdAt?: string;
}

export type VectorStoreBackendInfo = {
    provider: 'native';
    transport: 'embedded';
    address: string;
    lexicalMatchModes: readonly ('all_terms' | 'any_terms')[];
    defaultLexicalMatchMode: 'all_terms' | 'any_terms' | 'provider_sparse';
};

export type CollectionCreateOptions = {
    deferIndexBuild?: boolean;
};

export type CollectionForkReceipt = Readonly<{
    sourceCollectionName: string;
    targetCollectionName: string;
    strategy: 'filesystem_hardlink_cow' | 'row_copy';
    copiedDocuments: number;
    /** Logical bytes visible through the candidate collection. */
    logicalBytes?: number;
    /** Bytes physically copied while preparing the candidate. */
    physicallyCopiedBytes?: number;
    /** Immutable files shared with the source generation by hard link. */
    sharedFiles?: number;
    /** Mutable files copied into independent candidate storage. */
    copiedFiles?: number;
}>;

export type VectorPublicationCapabilities = Readonly<{
    atomicCandidatePublication: 'collection_fork' | 'unsupported';
}>;

export type VectorWriteFlushReason = 'row_limit' | 'byte_limit' | 'logical_write_end' | 'retry';

export type VectorWriteAttemptSample = {
    sequence: number;
    rows: number;
    bytes: number;
    flushReason: VectorWriteFlushReason;
};

export interface VectorWriteAggregationPolicy {
    readonly preferredMaxRows: number;
}

export type CandidatePathsForTermsResult = Readonly<{
    indexedPaths: ReadonlySet<string>;
    candidatePaths: ReadonlySet<string>;
}>;

export type VectorWriteMetricsSnapshot = {
    providerRequestCount: number;
    retryCount: number;
    submittedRows: number;
    submittedBytes: number;
    durationMs: number;
    rowLimit: number;
    byteLimit: number | null;
    recentAttempts: readonly VectorWriteAttemptSample[];
};

export interface VectorDatabase {
    /** Release adapter-owned resources when the runtime shuts down. */
    close?(): Promise<void> | void;

    /** Optional write aggregation preference declared by the backend adapter. */
    getWriteAggregationPolicy?(): VectorWriteAggregationPolicy;

    /**
     * Create collection
     * @param collectionName Collection name
     * @param dimension Vector dimension
     * @param description Collection description
     */
    createCollection(collectionName: string, dimension: number, description?: string): Promise<void>;

    /**
     * Create collection with hybrid search support
     * @param collectionName Collection name
     * @param dimension Dense vector dimension
     * @param description Collection description
     */
    createHybridCollection(
        collectionName: string,
        dimension: number,
        description?: string,
        options?: CollectionCreateOptions,
    ): Promise<void>;

    /**
     * Build deferred indexes and make a newly populated collection searchable.
     * Full indexing calls this before activating the candidate Publication.
     * Cancellation rejects after build work has stopped and leaves the
     * candidate unsearchable.
     */
    finalizeCollectionForSearch?(collectionName: string, signal?: AbortSignal): Promise<void>;

    /**
     * Create an independently writable candidate collection from one proven
     * source generation. The source must remain byte-for-byte searchable while
     * the candidate is mutated. Adapters that do not implement this capability
     * cannot provide atomic incremental publication.
     */
    forkCollection?(
        sourceCollectionName: string,
        targetCollectionName: string,
        options?: { readonly rewriteCodebasePath?: string },
    ): Promise<CollectionForkReceipt>;

    /**
     * Drop collection
     * @param collectionName Collection name
     */
    dropCollection(collectionName: string): Promise<void>;

    /**
     * Check if collection exists
     * @param collectionName Collection name
     */
    hasCollection(collectionName: string): Promise<boolean>;

    /** Disk bytes one collection owns; null when unknown. Without it no earlier Publication is retained. */
    measureCollectionBytes?(collectionName: string): number | null;

    /**
     * List all collections
     */
    listCollections(): Promise<string[]>;

    /**
     * List all collections with optional metadata such as creation timestamp
     */
    listCollectionDetails?(): Promise<CollectionDetails[]>;

    /**
     * Backend metadata for vector store capability discovery.
     */
    getBackendInfo?(): VectorStoreBackendInfo;
    getPublicationCapabilities?(): VectorPublicationCapabilities;

    /**
     * Cumulative adapter-boundary write metrics. Implementations that expose
     * this contract must count real provider attempts, including retries.
     */
    getWriteMetricsSnapshot?(): VectorWriteMetricsSnapshot;

    /** Persist searchable documents. Collection schema determines lexical support. */
    writeDocuments(collectionName: string, documents: IndexedVectorDocument[]): Promise<void>;

    retrieveDense(collectionName: string, request: DenseCandidateRequest): Promise<VectorCandidate[]>;

    retrieveLexical(collectionName: string, request: LexicalCandidateRequest): Promise<VectorCandidate[]>;

    /**
     * Delete documents
     * @param collectionName Collection name
     * @param ids Document ID array
     */
    deleteDocuments(collectionName: string, ids: string[]): Promise<void>;

    /**
     * Query documents with filter conditions
     * @param collectionName Collection name
     * @param filter Filter expression
     * @param outputFields Fields to return
     * @param limit Maximum number of results
     */
    queryDocuments(collectionName: string, request: VectorDocumentQuery): Promise<VectorRecord[]>;

    /** Return the exact number of searchable rows matching a backend-neutral filter. */
    countDocuments?(collectionName: string, filter?: VectorFilter): Promise<number>;

    /**
     * Resolve the exact set of indexed relative paths matching at least one
     * conjunctive normalized lexical term group (AND within each group at file
     * granularity, OR across groups), along with the full set of relative paths
     * covered by the collection's lexical index. Returns null when the backend
     * cannot answer directly from an immutable inverted index.
     */
    resolveCandidatePathsForTerms?(
        collectionName: string,
        termGroups: readonly (readonly string[])[],
        signal?: AbortSignal,
        sourceHashes?: ReadonlyMap<string, string>,
    ): Promise<CandidatePathsForTermsResult | null>;

    /**
     * Check collection limit
     * Returns true if collection can be created, false if limit exceeded
     */
    checkCollectionLimit(): Promise<boolean>;
}
