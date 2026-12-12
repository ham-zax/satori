// Keep the native LanceDB dependency behind an explicit lazy-load boundary so
// importing general Core utilities does not load the native addon eagerly.
export { LanceDbVectorDatabase, resolveLanceDbIndexCacheBytes } from './vectordb/lancedb-vectordb';
export type { LanceDbConfig } from './vectordb/lancedb-vectordb';
