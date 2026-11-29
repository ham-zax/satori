import {
    LATEON_ACTIVATION_POLICY,
    LATEON_PROFILE_ID,
    SEARCH_RERANK_DOCUMENT_PROJECTION_VERSION,
} from "@satori-code/core/runtime-contract";

export const LATEON_RUNTIME_PROFILE_IDS = Object.freeze({
    contextV7D24: LATEON_PROFILE_ID,
} as const);

export type LateOnRuntimeProfileId =
    typeof LATEON_RUNTIME_PROFILE_IDS[keyof typeof LATEON_RUNTIME_PROFILE_IDS];

export const LATEON_ACTIVATION_POLICY_IDS = Object.freeze({
    ownerDefaultContextV7: LATEON_ACTIVATION_POLICY,
} as const);

export type LateOnActivationPolicyId =
    typeof LATEON_ACTIVATION_POLICY_IDS[keyof typeof LATEON_ACTIVATION_POLICY_IDS];

export type LateOnArtifactContract = Readonly<{
    path: string;
    sha256: string;
}>;

type LateOnRuntimeProfileBase = Readonly<{
    identity: Readonly<{
        repository: string;
        revision: string;
        license: "Apache-2.0";
        projectionVersion: typeof SEARCH_RERANK_DOCUMENT_PROJECTION_VERSION;
        projectionSha256?: string;
    }>;
    artifacts: readonly LateOnArtifactContract[];
    runtime: Readonly<{
        transformersJs: string;
        onnxruntimeNode: string;
        executionProvider: "cpu";
    }>;
    inference: Readonly<{
        modelPath: string;
        inputIdsName: string;
        attentionMaskName: string;
        outputName: string;
        embeddingDimensions: number;
        queryPrefix: string;
        documentPrefix: string;
        padTokenId: number;
        queryTokenLimit: number;
        documentTokenLimit: number;
        lowercase: boolean;
        documentSkipTokenIds: readonly number[];
        candidateDepth: number;
        documentBatchSize: 1;
        interOpThreads: number;
    }>;
}>;

export type LateOnRuntimeProfileV7 = LateOnRuntimeProfileBase & Readonly<{
    schemaVersion: "satori_lateon_runtime_profile_v7";
    profileId: typeof LATEON_RUNTIME_PROFILE_IDS.contextV7D24;
    qualificationStatus: "owner_activated_not_held_out";
    identity: LateOnRuntimeProfileBase["identity"] & Readonly<{
        projectionVersion: typeof SEARCH_RERANK_DOCUMENT_PROJECTION_VERSION;
        projectionSha256: string;
        queryProjectionVersion: "search_rerank_query_v2";
    }>;
    execution: Readonly<{
        workerProcesses: 1;
        activeModelSessions: "host_adaptive";
        executionMode: "sequential";
        graphOptimizationLevel: "all";
        queryBatchSize: 1;
        documentEncoding: "parallel_sessions";
        tokenizerParallelism: false;
        aggregateRequestTokenLimit: number;
        padding: "none_single_sequence";
        truncationSide: "right";
        truncationStrategy: "longest_suffix_discarded";
        warmupRequests: number;
    }>;
}>;

export type LateOnRuntimeProfile = LateOnRuntimeProfileV7;

export type LateOnWorkerRequest =
    | Readonly<{
        type: "initialize";
        modelDirectory: string;
        profile: LateOnRuntimeProfile;
        encoderSessions: number;
        intraOpThreads: number;
    }>
    | Readonly<{
        type: "rerank";
        requestId: number;
        query: string;
        documents: readonly string[];
        identities: readonly string[];
    }>
    | Readonly<{
        type: "cancel";
        requestId: number;
    }>;

export type LateOnWorkerResponse =
    | Readonly<{
        type: "ready";
        modelRevision: string;
        projectionVersion: LateOnRuntimeProfile["identity"]["projectionVersion"];
        candidateDepth: number;
    }>
    | Readonly<{
        type: "result";
        requestId: number;
        results: ReadonlyArray<{
            index: number;
            relevanceScore: number;
        }>;
    }>
    | Readonly<{
        type: "cancelled";
        requestId: number;
    }>
    | Readonly<{
        type: "error";
        requestId?: number;
        message: string;
    }>;

// Messages between the worker process and its encoder threads. Each encoder
// thread owns one model session and runs one job at a time.
//
// Token projections travel as one flat Float64Array plus the stride between
// token vectors, so a document never crosses the thread boundary as a boxed
// array per token. `set_query` installs the query projection an encoder scores
// against, which keeps the query out of every `score_document` message; each
// `scored` response transfers the normalized document vectors back zero-copy
// so the worker can reuse them across future queries.
export type LateOnEncoderRequest =
    | Readonly<{
        type: "initialize";
        modelDirectory: string;
        profile: LateOnRuntimeProfile;
        intraOpThreads: number;
    }>
    | Readonly<{
        type: "encode_query";
        text: string;
    }>
    | Readonly<{
        type: "set_query";
        vectors: Float64Array;
        dimensions: number;
    }>
    | Readonly<{
        type: "score_document";
        text: string;
    }>;

export type LateOnEncoderResponse =
    | Readonly<{ type: "ready" }>
    | Readonly<{
        type: "query";
        vectors: Float64Array;
        dimensions: number;
        tokenCount: number;
    }>
    | Readonly<{ type: "query_set" }>
    | Readonly<{
        type: "scored";
        relevanceScore: number;
        tokenCount: number;
        vectors: Float64Array;
        dimensions: number;
    }>
    | Readonly<{ type: "error"; message: string }>;
