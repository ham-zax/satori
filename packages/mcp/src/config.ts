import { readCodeModeSettings, type CodeModeSettings } from "./codemode/settings.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import crypto from "node:crypto";
import {
    DEFAULT_VOYAGE_RERANKER_MODEL,
    EMBEDDING_NORMALIZATION_POLICY_VERSION,
    envManager,
    EMBEDDING_PROJECTION_VERSION,
    LANGUAGE_PARSER_VERSION,
    LEXICAL_PROJECTION_VERSION,
    RELATIONSHIP_BUILDER_VERSION,
    SYMBOL_EXTRACTOR_VERSION,
    POTION_DIMENSION,
    POTION_MAX_TIMEOUT_MS,
    POTION_MODEL_ID,
    POTION_SEMANTIC_VERSION,
    resolveExecutionPolicy,
    type ExecutionProfile,
    type NetworkPolicy,
} from "@satori-code/core";
import { resolveSatoriStateRoot } from "@satori-code/core/integration";
import {
    LATEON_ACTIVATION_POLICY_IDS,
    LATEON_RUNTIME_PROFILE_IDS,
    type LateOnActivationPolicyId,
    type LateOnRuntimeProfileId,
} from "./server/lateon-reranker-protocol.js";
import { assertRemovedRuntimeEnvUnset } from "./removed-runtime-env.js";

export { assertRemovedRuntimeEnvUnset };

export type EmbeddingProvider = 'Potion';
export type VectorStoreProvider = 'Native';
export type RerankerProvider = 'none' | 'voyage' | 'lateon';
export type ResolvedVectorStoreConfig = { vectorStoreProvider: 'Native'; vectorDbPath: string };
/**
 * Distinct freshness / sync timing knobs. Values may coincide numerically but
 * must not be treated as one concept.
 *
 * BACKGROUND_SYNC_INITIAL_DELAY_MS — first background tick after embedding runtime starts.
 * BACKGROUND_SYNC_INTERVAL_MS — delay between background ticks (self-scheduling).
 * SEARCH_FRESHNESS_THRESHOLD_MS — search-path read-only freshness assessment max age.
 * BACKGROUND_FRESHNESS_THRESHOLD_MS — background-path ensureFreshness max age.
 */
export const BACKGROUND_SYNC_INITIAL_DELAY_MS = 5_000;
export const BACKGROUND_SYNC_INTERVAL_MS = 3 * 60 * 1000;
export const WATCHER_SYNC_QUIET_DELAY_MS = 2_000;
export const WATCHER_SYNC_MAX_DELAY_MS = 10_000;
export const CONCURRENT_EDIT_RETRY_BASE_DELAY_MS = 5_000;
export const CONCURRENT_EDIT_RETRY_MAX_DELAY_MS = 30_000;
export const WATCHER_RETRY_BASE_DELAY_MS = 30_000;
export const WATCHER_RETRY_MAX_DELAY_MS = 5 * 60 * 1000;
export const DEFAULT_MAX_WATCHED_CODEBASES = 16;
export const SEARCH_FRESHNESS_THRESHOLD_MS = 3 * 60 * 1000;
export const BACKGROUND_FRESHNESS_THRESHOLD_MS = 3 * 60 * 1000;
export const DEFAULT_MANAGE_RETRY_AFTER_MS = 2000;

export function resolveVectorStoreConfig(input: {
    provider?: string;
    vectorDbPath?: string;
    stateRoot?: string;
    homeDir: string;
}): ResolvedVectorStoreConfig {
    const provider = input.provider || 'Native';
    if (provider === 'Milvus' || provider === 'LanceDB') {
        throw new Error(
            `VECTOR_STORE_PROVIDER='${provider}' is no longer supported; Satori uses local Native vector storage. Reinstall with \`satori install\` and reindex.`,
        );
    }
    if (provider !== 'Native') {
        throw new Error(`Invalid VECTOR_STORE_PROVIDER '${provider}'. Expected Native.`);
    }

    const stateRoot = input.stateRoot || path.join(input.homeDir, '.satori');
    const configuredPath = input.vectorDbPath?.trim();
    const databasePath = configuredPath || path.join(stateRoot, 'vector', 'native');
    if (!path.isAbsolute(databasePath)) {
        throw new Error('SATORI_VECTOR_PATH must be absolute when VECTOR_STORE_PROVIDER=Native.');
    }
    return {
        vectorStoreProvider: 'Native',
        vectorDbPath: path.resolve(databasePath),
    };
}

/** Package version from packages/mcp/package.json (not the stale historical default 1.0.0). */
export function resolveMcpPackageVersion(): string {
    try {
        const packageJsonPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "package.json");
        const raw = fs.readFileSync(packageJsonPath, "utf8");
        const parsed = JSON.parse(raw) as { version?: unknown };
        if (typeof parsed.version === "string" && parsed.version.trim().length > 0) {
            return parsed.version.trim();
        }
    } catch {
        // fall through
    }
    return "0.0.0";
}

export interface IndexFingerprint {
    embeddingProvider: EmbeddingProvider;
    embeddingModel: string;
    embeddingDimension: number;
    embeddingArtifactDigest?: string | null;
    embeddingNormalizationPolicy: string;
    vectorStoreProvider: VectorStoreProvider;
    schemaVersion: 'dense_v3' | 'hybrid_v3';
    parserVersion: string;
    extractorVersion: string;
    relationshipVersion: string;
    embeddingProjectionVersion: string;
    lexicalProjectionVersion: string;
}

export function summarizeIndexFingerprint(fingerprint: IndexFingerprint): string {
    const summarizeIdentity = (identity: string): string =>
        crypto.createHash('sha256').update(identity, 'utf8').digest('hex').slice(0, 12);
    return [
        fingerprint.embeddingProvider,
        fingerprint.embeddingModel,
        fingerprint.embeddingDimension,
        fingerprint.vectorStoreProvider,
        fingerprint.schemaVersion,
        `artifact=${fingerprint.embeddingArtifactDigest ? summarizeIdentity(fingerprint.embeddingArtifactDigest) : 'none'}`,
        `normalization=${fingerprint.embeddingNormalizationPolicy}`,
        `parser=${summarizeIdentity(fingerprint.parserVersion)}`,
        `extractor=${summarizeIdentity(fingerprint.extractorVersion)}`,
        `relationship=${summarizeIdentity(fingerprint.relationshipVersion)}`,
        `embedding_projection=${summarizeIdentity(fingerprint.embeddingProjectionVersion)}`,
        `lexical_projection=${summarizeIdentity(fingerprint.lexicalProjectionVersion)}`,
    ].join('/');
}

export interface ContextMcpConfig {
    codeMode?: CodeModeSettings;
    name: string;
    version: string;
    // Canonical absolute state root for the MCP runtime. Resolved from
    // SATORI_STATE_ROOT when configured; otherwise <homeDir>/.satori.
    stateRoot: string;
    executionProfile: ExecutionProfile;
    networkPolicy: NetworkPolicy;
    // Embedding provider configuration
    encoderProvider: EmbeddingProvider;
    encoderModel: string;
    encoderOutputDimension?: number;
    embeddingArtifactDigest?: string;
    // Optional Voyage reranker API key (used only when SATORI_RERANKER_PROVIDER=voyage)
    voyageKey?: string;
    // Installer-managed Potion configuration.
    potionHelperPath?: string;
    potionModelPath?: string;
    potionRequestTimeoutMs?: number;
    // Vector database configuration
    vectorStoreProvider: VectorStoreProvider;
    vectorDbPath?: string;
    // Reranker configuration
    rerankerProvider?: RerankerProvider;
    rankerModel?: string;
    lateOnModelPath?: string;
    lateOnProfileId?: LateOnRuntimeProfileId;
    lateOnActivationPolicy?: LateOnActivationPolicyId;
    // read_file behavior
    readFileMaxLines?: number;
    readFileMaxBytes?: number;
    // Filesystem observation behavior
    watchSyncEnabled?: boolean;
    // Automatic background workspace indexing/reindexing within byte budgets.
    autoIndexWorkspace?: boolean;
}

export function resolveRerankerProvider(config: ContextMcpConfig): RerankerProvider {
    if (config.rerankerProvider) return config.rerankerProvider;
    if (config.lateOnModelPath) return 'lateon';
    return 'none';
}

export function assertExecutionPolicyAllowsRuntime(input: {
    executionProfile: ExecutionProfile;
    encoderProvider: EmbeddingProvider;
    vectorStoreProvider: VectorStoreProvider;
}): void {
    if (input.executionProfile !== 'offline') {
        throw new Error(
            `Unsupported SATORI_RUNTIME_PROFILE '${String(input.executionProfile)}'; expected offline.`,
        );
    }
    if (input.encoderProvider !== 'Potion') {
        throw new Error(
            `Unsupported EMBEDDING_PROVIDER '${String(input.encoderProvider)}'; Satori uses local Potion embeddings.`,
        );
    }
    if (input.vectorStoreProvider !== 'Native') {
        throw new Error(
            `Unsupported VECTOR_STORE_PROVIDER '${String(input.vectorStoreProvider)}'; Satori uses local Native vector storage.`,
        );
    }
}

// Helper function to get default model for each provider
export function getDefaultModelForProvider(_provider: string): string {
    return POTION_MODEL_ID;
}

// Helper function to get the configured embedding model for a provider
export function getEmbeddingModelForProvider(_provider: string): string {
    return POTION_MODEL_ID;
}

function getSchemaVersionFromEnv(): 'dense_v3' | 'hybrid_v3' {
    const hybridModeRaw = envManager.get('HYBRID_MODE');
    if (!hybridModeRaw) {
        return 'hybrid_v3';
    }
    return hybridModeRaw.toLowerCase() === 'true' ? 'hybrid_v3' : 'dense_v3';
}

export function resolveConfiguredEmbeddingDimension(_config: ContextMcpConfig): number {
    return POTION_DIMENSION;
}

export function buildRuntimeIndexFingerprint(config: ContextMcpConfig, embeddingDimension: number): IndexFingerprint {
    return {
        embeddingProvider: config.encoderProvider,
        embeddingModel: config.encoderModel,
        embeddingDimension,
        embeddingArtifactDigest: config.embeddingArtifactDigest ?? null,
        embeddingNormalizationPolicy: EMBEDDING_NORMALIZATION_POLICY_VERSION,
        vectorStoreProvider: config.vectorStoreProvider,
        schemaVersion: getSchemaVersionFromEnv(),
        parserVersion: LANGUAGE_PARSER_VERSION,
        extractorVersion: SYMBOL_EXTRACTOR_VERSION,
        relationshipVersion: RELATIONSHIP_BUILDER_VERSION,
        embeddingProjectionVersion: EMBEDDING_PROJECTION_VERSION,
        lexicalProjectionVersion: LEXICAL_PROJECTION_VERSION,
    };
}

export interface ResolvedMcpRuntimeBootstrap {
    config: Readonly<ContextMcpConfig>;
    runtimeFingerprint: IndexFingerprint;
}

export async function resolveMcpRuntimeBootstrap(
    config: ContextMcpConfig,
): Promise<ResolvedMcpRuntimeBootstrap> {
    assertExecutionPolicyAllowsRuntime({
        executionProfile: config.executionProfile,
        encoderProvider: config.encoderProvider,
        vectorStoreProvider: config.vectorStoreProvider,
    });
    if (config.encoderProvider === 'Potion') {
        if (config.encoderModel !== POTION_MODEL_ID) {
            throw new Error(`Potion requires the pinned model identity '${POTION_MODEL_ID}'.`);
        }
        if (
            config.encoderOutputDimension !== undefined
            && config.encoderOutputDimension !== POTION_DIMENSION
        ) {
            throw new Error(`Potion requires EMBEDDING_OUTPUT_DIMENSION=${POTION_DIMENSION}.`);
        }
        const resolvedConfig = Object.freeze({
            ...config,
            encoderModel: `${POTION_MODEL_ID}+${POTION_SEMANTIC_VERSION}`,
            encoderOutputDimension: POTION_DIMENSION,
            embeddingArtifactDigest: undefined,
        });
        return Object.freeze({
            config: resolvedConfig,
            runtimeFingerprint: buildRuntimeIndexFingerprint(
                resolvedConfig,
                POTION_DIMENSION,
            ),
        });
    }
    const resolvedConfig = Object.freeze({ ...config });
    return Object.freeze({
        config: resolvedConfig,
        runtimeFingerprint: buildRuntimeIndexFingerprint(
            resolvedConfig,
            resolveConfiguredEmbeddingDimension(resolvedConfig),
        ),
    });
}

export function createMcpConfig(): ContextMcpConfig {
    assertRemovedRuntimeEnvUnset((name) => envManager.get(name));
    const executionPolicy = resolveExecutionPolicy(envManager.get('SATORI_RUNTIME_PROFILE'));
    const configuredProvider = envManager.get('EMBEDDING_PROVIDER')?.trim();
    if (configuredProvider && configuredProvider !== 'Potion') {
        if (['OpenAI', 'VoyageAI', 'Gemini'].includes(configuredProvider)) {
            throw new Error(
                `EMBEDDING_PROVIDER='${configuredProvider}' is no longer supported; Satori uses local Potion embeddings. Reinstall with \`satori install\` and reindex.`,
            );
        }
        throw new Error(
            `Invalid EMBEDDING_PROVIDER '${configuredProvider}'. Expected Potion.`,
        );
    }
    const defaultProvider: EmbeddingProvider = 'Potion';
    const defaultReadFileMaxLines = 1000;
    const defaultReadFileMaxBytes = 8 * 1024 * 1024;
    const readFileMaxBytesMin = 65_536;
    const readFileMaxBytesMax = 67_108_864;
    const stateRoot = resolveSatoriStateRoot({
        configured: envManager.get('SATORI_STATE_ROOT'),
        homeDir: os.homedir(),
    });
    const configuredVectorStoreProvider = envManager.get('VECTOR_STORE_PROVIDER')?.trim();
    if (!configuredVectorStoreProvider && envManager.get('MILVUS_ADDRESS')?.trim()) {
        throw new Error(
            "MILVUS_ADDRESS is no longer supported; Satori uses local Native vector storage. Unset MILVUS_ADDRESS or reinstall with `satori install` and reindex.",
        );
    }
    if (envManager.get('LANCEDB_PATH')?.trim()) {
        throw new Error(
            "LANCEDB_PATH is no longer supported; Satori uses SATORI_VECTOR_PATH with local Native vector storage. Unset LANCEDB_PATH or reinstall with `satori install` and reindex.",
        );
    }
    const vectorStore = resolveVectorStoreConfig({
        provider: configuredVectorStoreProvider || 'Native',
        vectorDbPath: envManager.get('SATORI_VECTOR_PATH'),
        stateRoot,
        homeDir: os.homedir(),
    });
    assertExecutionPolicyAllowsRuntime({
        executionProfile: executionPolicy.executionProfile,
        encoderProvider: defaultProvider,
        vectorStoreProvider: vectorStore.vectorStoreProvider,
    });

    // Parse output dimension from env var
    const outputDimensionStr = envManager.get('EMBEDDING_OUTPUT_DIMENSION');
    let encoderOutputDimension: number | undefined;
    if (outputDimensionStr) {
        const parsed = Number(outputDimensionStr);
        if (parsed === POTION_DIMENSION) {
            encoderOutputDimension = parsed;
        } else {
            console.warn(`[WARN] Invalid EMBEDDING_OUTPUT_DIMENSION value for Potion: ${outputDimensionStr}. Expected ${POTION_DIMENSION}.`);
        }
    } else {
        encoderOutputDimension = POTION_DIMENSION;
    }

    const configuredModel = envManager.get('EMBEDDING_MODEL');
    if (configuredModel && configuredModel !== POTION_MODEL_ID) {
        throw new Error(`Potion requires EMBEDDING_MODEL=${POTION_MODEL_ID} when EMBEDDING_MODEL is set.`);
    }

    const potionRequestTimeoutRaw = envManager.get('POTION_REQUEST_TIMEOUT_MS');
    let potionRequestTimeoutMs: number = 5_000;
    if (potionRequestTimeoutRaw) {
        const parsed = Number(potionRequestTimeoutRaw);
        if (
            !Number.isSafeInteger(parsed)
            || parsed <= 0
            || parsed > POTION_MAX_TIMEOUT_MS
        ) {
            throw new Error(
                `POTION_REQUEST_TIMEOUT_MS must be between 1 and ${POTION_MAX_TIMEOUT_MS}.`,
            );
        }
        potionRequestTimeoutMs = parsed;
    }

    const configuredRerankerProvider = envManager.get('SATORI_RERANKER_PROVIDER');
    if (
        configuredRerankerProvider
        && !['none', 'voyage', 'lateon'].includes(configuredRerankerProvider)
    ) {
        throw new Error(
            `Invalid SATORI_RERANKER_PROVIDER '${configuredRerankerProvider}'. `
            + 'Expected none, voyage, or lateon.',
        );
    }
    const lateOnModelPathRaw = envManager.get('SATORI_LATEON_MODEL_PATH');
    if (lateOnModelPathRaw && !path.isAbsolute(lateOnModelPathRaw)) {
        throw new Error('SATORI_LATEON_MODEL_PATH must be absolute.');
    }
    const lateOnModelPath = lateOnModelPathRaw
        ? path.resolve(lateOnModelPathRaw)
        : undefined;
    // VOYAGEAI_API_KEY never implicitly enables remote inference; Voyage
    // reranking activates only when SATORI_RERANKER_PROVIDER=voyage is set.
    const rerankerProvider: RerankerProvider = configuredRerankerProvider
        ? configuredRerankerProvider as RerankerProvider
        : lateOnModelPath
            ? 'lateon'
            : 'none';
    if (rerankerProvider === 'lateon' && !lateOnModelPath) {
        throw new Error(
            'SATORI_RERANKER_PROVIDER=lateon requires SATORI_LATEON_MODEL_PATH.',
        );
    }
    if (rerankerProvider === 'voyage' && !envManager.get('VOYAGEAI_API_KEY')) {
        throw new Error(
            'SATORI_RERANKER_PROVIDER=voyage requires VOYAGEAI_API_KEY.',
        );
    }

    const lateOnProfileRaw = rerankerProvider === 'lateon'
        ? envManager.get('SATORI_LATEON_PROFILE')
        : undefined;
    if (lateOnProfileRaw && lateOnProfileRaw !== LATEON_RUNTIME_PROFILE_IDS.contextV7D24) {
        throw new Error(
            `Invalid SATORI_LATEON_PROFILE '${lateOnProfileRaw}'. Expected ${LATEON_RUNTIME_PROFILE_IDS.contextV7D24}; reinstall is required.`,
        );
    }
    const lateOnProfileId = rerankerProvider === 'lateon'
        ? (lateOnProfileRaw as LateOnRuntimeProfileId | undefined)
            ?? LATEON_RUNTIME_PROFILE_IDS.contextV7D24
        : undefined;
    const lateOnActivationPolicyRaw = rerankerProvider === 'lateon'
        ? envManager.get('SATORI_LATEON_ACTIVATION_POLICY')
        : undefined;
    if (
        lateOnActivationPolicyRaw
        && lateOnActivationPolicyRaw !== LATEON_ACTIVATION_POLICY_IDS.ownerDefaultContextV7
    ) {
        throw new Error(
            `Invalid SATORI_LATEON_ACTIVATION_POLICY '${lateOnActivationPolicyRaw}'. `
            + `Expected ${LATEON_ACTIVATION_POLICY_IDS.ownerDefaultContextV7}; reinstall is required.`,
        );
    }
    const lateOnActivationPolicy = (
        rerankerProvider === 'lateon' && lateOnProfileRaw === undefined
            ? lateOnActivationPolicyRaw ?? LATEON_ACTIVATION_POLICY_IDS.ownerDefaultContextV7
            : lateOnActivationPolicyRaw
    ) as LateOnActivationPolicyId | undefined;

    // Parse Voyage reranker model from env var. The name is passed through
    // as typed (trimmed); unset or blank uses the core default.
    const rankerModelEnv = envManager.get('VOYAGEAI_RERANKER_MODEL')?.trim();
    const rankerModel = rankerModelEnv || DEFAULT_VOYAGE_RERANKER_MODEL;

    let readFileMaxLines = defaultReadFileMaxLines;
    const readFileMaxLinesRaw = envManager.get('READ_FILE_MAX_LINES');
    if (readFileMaxLinesRaw) {
        const parsed = Number.parseInt(readFileMaxLinesRaw, 10);
        if (Number.isFinite(parsed) && parsed > 0) {
            readFileMaxLines = parsed;
        } else {
            console.warn(`[WARN] Invalid READ_FILE_MAX_LINES value: ${readFileMaxLinesRaw}. Using default ${defaultReadFileMaxLines}.`);
        }
    }

    let readFileMaxBytes = defaultReadFileMaxBytes;
    const readFileMaxBytesRaw = envManager.get('READ_FILE_MAX_BYTES');
    if (readFileMaxBytesRaw) {
        const parsedBytes = Number.parseInt(readFileMaxBytesRaw, 10);
        if (Number.isFinite(parsedBytes) && parsedBytes >= readFileMaxBytesMin && parsedBytes <= readFileMaxBytesMax) {
            readFileMaxBytes = parsedBytes;
        } else {
            console.warn(`[WARN] Invalid READ_FILE_MAX_BYTES value: ${readFileMaxBytesRaw}. Using default ${defaultReadFileMaxBytes}.`);
        }
    }

    const watchSyncEnabledRaw = envManager.get('MCP_ENABLE_WATCHER');
    const watchSyncEnabled = watchSyncEnabledRaw
        ? watchSyncEnabledRaw.toLowerCase() === 'true'
        : true;

    const config: ContextMcpConfig = {
        name: envManager.get('MCP_SERVER_NAME') || "Satori MCP Server",
        version: envManager.get('MCP_SERVER_VERSION') || resolveMcpPackageVersion(),
        stateRoot,
        executionProfile: executionPolicy.executionProfile,
        networkPolicy: executionPolicy.networkPolicy,
        // Embedding provider configuration
        encoderProvider: defaultProvider,
        encoderModel: getEmbeddingModelForProvider(defaultProvider),
        encoderOutputDimension,
        // Optional Voyage reranker API key
        voyageKey: envManager.get('VOYAGEAI_API_KEY'),
        // The installer pins these paths to its integrity- and capability-verified runtime bundle.
        potionHelperPath: envManager.get('POTION_HELPER_PATH'),
        potionModelPath: envManager.get('POTION_MODEL_PATH'),
        potionRequestTimeoutMs,
        // Vector database configuration
        vectorStoreProvider: vectorStore.vectorStoreProvider,
        vectorDbPath: vectorStore.vectorDbPath,
        // Reranker configuration
        rerankerProvider,
        rankerModel,
        ...(lateOnModelPath ? { lateOnModelPath } : {}),
        ...(lateOnProfileId ? { lateOnProfileId } : {}),
        ...(lateOnActivationPolicy ? { lateOnActivationPolicy } : {}),
        // read_file behavior
        readFileMaxLines,
        readFileMaxBytes,
        codeMode: readCodeModeSettings((name) => process.env[name]),
        // filesystem observation and background workspace indexing behavior
        watchSyncEnabled,
        autoIndexWorkspace: (() => {
            const raw = envManager.get('SATORI_AUTO_INDEX_WORKSPACE')?.trim().toLowerCase();
            if (raw === 'true') return true;
            if (raw === 'false') return false;
            const runModeEnv = envManager.get('SATORI_RUN_MODE')?.trim().toLowerCase();
            return runModeEnv !== 'cli' && runModeEnv !== 'postflight';
        })(),
    };

    // Make in-process readers and spawned children use the same state root as the config.
    if (process.env.SATORI_STATE_ROOT === undefined) {
        process.env.SATORI_STATE_ROOT = config.stateRoot;
    }
    return config;
}

export function logConfigurationSummary(config: ContextMcpConfig): void {
    // Log configuration summary before starting server
    console.log(`[MCP] 🚀 Starting Satori MCP Server`);
    console.log(`[MCP] Configuration Summary:`);
    console.log(`[MCP]   Server: ${config.name} v${config.version}`);
    console.log(`[MCP]   Runtime Profile: ${config.executionProfile} (${config.networkPolicy.kind})`);
    console.log(`[MCP]   Embedding Provider: ${config.encoderProvider}`);
    console.log(`[MCP]   Reranker Provider: ${resolveRerankerProvider(config)}`);
    console.log(`[MCP]   Embedding Model: ${config.encoderModel}`);
    console.log(`[MCP]   Vector Store: ${config.vectorStoreProvider}`);
    console.log(`[MCP]   Vector DB Path: ${config.vectorDbPath}`);
    console.log(`[MCP]   Filesystem Watcher: ${config.watchSyncEnabled ? 'enabled (observation only)' : 'disabled'}`);
    console.log(`[MCP]   Potion Helper: ${config.potionHelperPath ? '✅ Configured' : '❌ Missing'}`);
    console.log(`[MCP]   Potion Model Artifacts: ${config.potionModelPath ? '✅ Configured' : '❌ Missing'}`);
    console.log(`[MCP] 🔧 Initializing server components...`);
}

export function showHelpMessage(): void {
    console.log(`
Satori MCP Server

Usage:
  satori [options]
  node /path/to/@satori-code/mcp/dist/index.js [options]

Options:
  --help, -h                          Show this help message

Environment Variables:
  MCP_SERVER_NAME         Server name
  MCP_SERVER_VERSION      Server version

  Local Inference Configuration:
  EMBEDDING_PROVIDER      Embedding provider: Potion (default: Potion)
  POTION_HELPER_PATH      Absolute path to verified satori-potion helper binary
  POTION_MODEL_PATH       Absolute path to verified Potion model directory
  SATORI_RERANKER_PROVIDER Reranker provider: lateon, voyage, or none (default: lateon when SATORI_LATEON_MODEL_PATH is set, else none)
  SATORI_LATEON_MODEL_PATH Absolute path to verified LateOn model directory
  VOYAGEAI_API_KEY        VoyageAI API key (used only when SATORI_RERANKER_PROVIDER=voyage)
  VOYAGEAI_RERANKER_MODEL Voyage reranker model (default: rerank-3-lite)

  Vector Database Configuration:
  VECTOR_STORE_PROVIDER   Vector store: Native (default: Native)
  SATORI_VECTOR_PATH      Absolute Native vector directory (default: <state>/vector/native)

  Read File Configuration:
  READ_FILE_MAX_LINES     Max lines returned by read_file when no explicit range is provided (default: 1000)
  SATORI_CODEMODE          Set to 0 to disable run_script (default: enabled)
  SATORI_TOOL_PROFILE      compact (default, 8 direct tools) or full (12) with CodeMode enabled
  SATORI_CODEMODE_MCP_CONFIG Absolute path to an optional downstream MCP server allowlist
  READ_FILE_MAX_BYTES     Max whole-file bytes read_file may read before range selection (default: 8388608, min 65536, max 67108864)

  Filesystem Observation:
  MCP_ENABLE_WATCHER      Observe source changes for freshness-aware reads (default: true)

  Workspace Scope:
  SATORI_SESSION_ROOTS_JSON JSON array of 1-16 absolute workspace roots (default: [process.cwd()])
                           Explicit roots restrict all tools to those workspaces. Implicit local sessions default to
                           automatic mode (launch scope plus Git repos under $HOME; destructive clear stays launch-scoped)
                           and obey ~/.satori/workspace-policy.json (mode: automatic | approved_only).
  SATORI_ALLOW_BROAD_ROOTS  Set to 'true' to authorize a broad workspace root (filesystem root, home directory, or state root). Broad roots stay rejected by default; indexing a home directory can be slow and expensive.

Examples:
  # Install resident MCP config without package-manager startup on every client launch
  npx -y @satori-code/cli@latest install --client all

  # Switch reranker on an installed managed runtime
  satori reranker status
  satori reranker use lateon
  satori reranker use voyage
  satori reranker use none

        `);
}
