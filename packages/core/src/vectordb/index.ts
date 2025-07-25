// Re-export types and interfaces
export {
    VectorDocument,
    SearchOptions,
    VectorSearchResult,
    VectorDatabase,
    COLLECTION_LIMIT_MESSAGE
} from './types';

// Re-export abstract base class and config
export {
    AbstractMilvusVectorDatabase,
    BaseMilvusConfig
} from './abstract-milvus-vectordb';

// Implementation class exports
export { MilvusRestfulVectorDatabase, MilvusRestfulConfig } from './milvus-restful-vectordb';
export { MilvusVectorDatabase, MilvusConfig } from './milvus-vectordb';
export {
    ClusterManager,
    LegacyCloudConfig,
    Project,
    Cluster,
    CreateFreeClusterRequest,
    CreateFreeClusterResponse,
    CreateFreeClusterWithDetailsResponse,
    DescribeClusterResponse
} from './legacy-cloud-utils'; 