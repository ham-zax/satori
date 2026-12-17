/**
 * Authoritative runtime identity declarations shared by the core package and
 * the standalone CLI. This leaf is pure constants: it has no imports or side
 * effects so the installer can read identity before managed core is installed.
 */

/** Managed launcher process leases shared by CLI retention and native transport custody. */
export const SATORI_MANAGED_RUNTIME_LEASE_VERSION = 1 as const;

/** User-controlled workspace access policy file shared by MCP sessions and the CLI. */
export const SATORI_WORKSPACE_POLICY_VERSION = 1 as const;
export const SATORI_WORKSPACE_POLICY_FILENAME = 'workspace-policy.json' as const;

/** Private native relay/broker to engine wire; native builds inject this canonical value. */
export const SATORI_NATIVE_RUNTIME_PROTOCOL_VERSION = 3 as const;

/** Fixed glibc mmap policy for the native engine only; explicit user settings take precedence. */
export const SATORI_NATIVE_ENGINE_MMAP_THRESHOLD_BYTES = 128 * 1024;

/** Opaque search continuation state carried across a drained engine replacement. */
export const SATORI_SEARCH_CONTINUATION_CHECKPOINT_VERSION = 1 as const;

/** Publication-bound binary navigation snapshot format version. */
export const SATORI_NAVIGATION_SNAPSHOT_VERSION = 5 as const;
export const NAVIGATION_SHARD_ENCODING = 'SATPK001' as const;

/** Publication-bound whole-file exact identifier postings artifact version. */
export const SATORI_IDENTIFIER_POSTINGS_VERSION = 2 as const;

export const EMBEDDING_PROJECTION_VERSION = 'embedding_projection_v4' as const;
export const LEXICAL_PROJECTION_VERSION = 'lexical_projection_v3' as const;
export const SEARCH_RERANK_DOCUMENT_PROJECTION_VERSION = 'search_rerank_document_v6' as const;
export const POTION_MODEL_ID =
    'minishlab/potion-code-16M-v2@e9d2a44ca6a05ac6685f3b23709ea57eb7352d5b';
export const POTION_DIMENSION = 256;
export const LATEON_PROFILE_ID = 'lateon_offline_quality_projection_v7_d24' as const;
export const LATEON_ACTIVATION_POLICY = 'lateon_context_v7_d24_owner_default' as const;

/** When set to `'1'`, unexpected background errors throw instead of being swallowed (CI/tests). */
export const SATORI_STRICT_BACKGROUND_ENV = 'SATORI_STRICT_BACKGROUND' as const;
