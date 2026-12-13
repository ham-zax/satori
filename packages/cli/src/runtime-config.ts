import path from "node:path";
import {
    LATEON_ACTIVATION_POLICY,
    LATEON_PROFILE_ID,
    POTION_DIMENSION,
    POTION_MODEL_ID,
} from "./local-runtime-contract.js";
import { satoriCliCommand } from "./cli-command.js";
import { RERANKER_PROVIDERS } from "./reranker-providers.js";

export type RuntimeConfigCheckStatus = "ok" | "error";

export interface RuntimeConfigCheck {
    name: string;
    status: RuntimeConfigCheckStatus;
    message: string;
    nextStep?: string;
}

export interface RuntimeConfigSelection {
    executionProfile: string;
    embeddingProvider: string;
    embeddingModel: string;
    embeddingDimension: string;
    rerankerProvider: string;
    vectorStore: string;
}

const SUPPORTED_EMBEDDING_PROVIDERS = new Set(["Potion"]);
const SUPPORTED_VECTOR_STORES = new Set(["Native"]);
const RERANKER_PROVIDER_NAMES = Object.keys(RERANKER_PROVIDERS);
const SUPPORTED_RERANKER_PROVIDERS = new Set(RERANKER_PROVIDER_NAMES);

function selectedExecutionProfile(env: NodeJS.ProcessEnv): string {
    return env.SATORI_RUNTIME_PROFILE?.trim() || "offline";
}

export function selectedVectorStore(env: NodeJS.ProcessEnv): string {
    return env.VECTOR_STORE_PROVIDER?.trim() || "Native";
}

function selectedProvider(env: NodeJS.ProcessEnv): string {
    return env.EMBEDDING_PROVIDER?.trim() || "Potion";
}

function defaultModelForProvider(provider: string): string {
    return provider === "Potion" ? POTION_MODEL_ID : "unknown";
}

function selectedModel(env: NodeJS.ProcessEnv, provider: string): string {
    return env.EMBEDDING_MODEL?.trim() || defaultModelForProvider(provider);
}

export function resolveRuntimeConfigSelection(env: NodeJS.ProcessEnv): RuntimeConfigSelection {
    const embeddingProvider = selectedProvider(env);
    return {
        executionProfile: selectedExecutionProfile(env),
        embeddingProvider,
        embeddingModel: selectedModel(env, embeddingProvider),
        embeddingDimension: env.EMBEDDING_OUTPUT_DIMENSION?.trim()
            || (embeddingProvider === "Potion" ? String(POTION_DIMENSION) : "provider default"),
        rerankerProvider: env.SATORI_RERANKER_PROVIDER?.trim()
            || (env.SATORI_LATEON_MODEL_PATH?.trim() ? "lateon" : "none"),
        vectorStore: selectedVectorStore(env),
    };
}

export interface StaticRuntimeConfigOptions {
    expectedLateOnProfileId?: string;
    expectedLateOnActivationPolicy?: string;
}

export function evaluateStaticRuntimeConfig(
    env: NodeJS.ProcessEnv,
    options?: StaticRuntimeConfigOptions,
): RuntimeConfigCheck[] {
    if (env.SATORI_RERANK_APPLICATION_MODE !== undefined) {
        return [{
            name: "rerank_application_mode",
            status: "error",
            message: "SATORI_RERANK_APPLICATION_MODE has been removed; the native reranker order is now mandatory.",
            nextStep: "Unset SATORI_RERANK_APPLICATION_MODE.",
        }];
    }
    const selection = resolveRuntimeConfigSelection(env);
    const executionProfile = selection.executionProfile;
    if (executionProfile !== "offline") {
        return [{
            name: "runtime_profile",
            status: "error",
            message: executionProfile === "connected"
                ? "SATORI_RUNTIME_PROFILE=connected is no longer supported; Satori uses local Potion embeddings with the native vector store."
                : `Unsupported runtime profile: ${executionProfile}. Use offline.`,
            nextStep: `Reinstall with \`${satoriCliCommand("install")}\` and reindex.`,
        }];
    }
    const provider = selection.embeddingProvider;
    if (!SUPPORTED_EMBEDDING_PROVIDERS.has(provider)) {
        return [{
            name: "embedding_provider",
            status: "error",
            message: ["OpenAI", "VoyageAI", "Gemini"].includes(provider)
                ? `Embedding provider ${provider} is no longer supported; Satori uses local Potion embeddings.`
                : `Unsupported embedding provider: ${provider}. Use Potion.`,
            nextStep: `Reinstall with \`${satoriCliCommand("install")}\` and reindex.`,
        }];
    }

    const vectorStore = selection.vectorStore;
    if (!SUPPORTED_VECTOR_STORES.has(vectorStore)) {
        return [{
            name: "vector_store_provider",
            status: "error",
            message: vectorStore === "Milvus" || vectorStore === "LanceDB"
                ? `VECTOR_STORE_PROVIDER=${vectorStore} is no longer supported; Satori uses the native vector store.`
                : `Unsupported vector store provider: ${vectorStore}. Use Native.`,
            nextStep: `Reinstall with \`${satoriCliCommand("install")}\` and reindex.`,
        }];
    }

    if (!env.VECTOR_STORE_PROVIDER?.trim() && env.MILVUS_ADDRESS?.trim()) {
        return [{
            name: "vector_store_provider",
            status: "error",
            message: "MILVUS_ADDRESS is no longer supported; Satori uses the native vector store.",
            nextStep: `Unset MILVUS_ADDRESS, reinstall with \`${satoriCliCommand("install")}\`, and reindex.`,
        }];
    }

    const model = selection.embeddingModel;
    const checks: RuntimeConfigCheck[] = [
        {
            name: "runtime_profile",
            status: "ok",
            message: `Runtime profile: ${executionProfile}.`,
        },
        {
            name: "embedding_provider",
            status: "ok",
            message: `Embedding provider: ${provider}.`,
        },
        model !== POTION_MODEL_ID
            ? {
                name: "embedding_model",
                status: "error",
                message: `Potion requires the pinned model identity ${POTION_MODEL_ID}; received ${model}.`,
                nextStep: `Re-run ${satoriCliCommand("install")}.`,
            }
            : {
                name: "embedding_model",
                status: "ok",
                message: `Embedding model: ${model}.`,
            },
        {
            name: "vector_store_provider",
            status: "ok",
            message: `Vector store provider: ${vectorStore}.`,
        },
    ];

    const rerankerProvider = selection.rerankerProvider;
    if (!SUPPORTED_RERANKER_PROVIDERS.has(rerankerProvider)) {
        checks.push({
            name: "reranker_provider",
            status: "error",
            message: `Unsupported reranker provider: ${rerankerProvider}. Use ${RERANKER_PROVIDER_NAMES.join(", ")}.`,
            nextStep: `Set SATORI_RERANKER_PROVIDER to ${RERANKER_PROVIDER_NAMES.join(", ")}.`,
        });
    } else if (rerankerProvider === "lateon") {
        const modelPath = env.SATORI_LATEON_MODEL_PATH?.trim();
        checks.push(modelPath && path.isAbsolute(modelPath)
            ? {
                name: "reranker_provider",
                status: "ok",
                message: "LateOn uses an absolute shared model directory.",
            }
            : {
                name: "reranker_provider",
                status: "error",
                message: "LateOn requires an absolute SATORI_LATEON_MODEL_PATH.",
                nextStep: "Set SATORI_LATEON_MODEL_PATH to the pinned shared model directory.",
            });
        const expectedProfileId = options?.expectedLateOnProfileId ?? LATEON_PROFILE_ID;
        const expectedActivationPolicy = options?.expectedLateOnActivationPolicy ?? LATEON_ACTIVATION_POLICY;
        const activationPolicy = env.SATORI_LATEON_ACTIVATION_POLICY?.trim();
        if (activationPolicy && activationPolicy !== expectedActivationPolicy) {
            checks.push({
                name: "lateon_activation_policy",
                status: "error",
                message: `Invalid LateOn activation policy: ${activationPolicy}.`,
                nextStep: `Reinstall with \`${satoriCliCommand("install --reranker lateon")}\`.`,
            });
        } else if (activationPolicy) {
            const lateOnProfileId = env.SATORI_LATEON_PROFILE?.trim() ?? expectedProfileId;
            checks.push(lateOnProfileId === expectedProfileId
                ? {
                    name: "lateon_activation_policy",
                    status: "ok",
                    message: `LateOn activation policy: ${activationPolicy}.`,
                }
                : {
                    name: "lateon_activation_policy",
                    status: "error",
                    message: `SATORI_LATEON_ACTIVATION_POLICY=${expectedActivationPolicy} requires SATORI_LATEON_PROFILE=${expectedProfileId}; received ${lateOnProfileId}.`,
                    nextStep: `Reinstall with \`${satoriCliCommand("install --reranker lateon")}\`.`,
                });
        } else {
            checks.push({
                name: "lateon_activation_policy",
                status: "ok",
                message: "No LateOn activation policy is bound.",
            });
        }
    } else if (rerankerProvider === "voyage") {
        checks.push({
            name: "reranker_provider",
            status: "ok",
            message: "Voyage reranking is online.",
        });
        if (!env.VOYAGEAI_API_KEY?.trim()) {
            checks.push({
                name: "reranker_api_key",
                status: "error",
                message: "Voyage reranking requires VOYAGEAI_API_KEY.",
                nextStep: "Set VOYAGEAI_API_KEY from the Voyage AI dashboard API keys page.",
            });
        }
    } else {
        checks.push({
            name: "reranker_provider",
            status: "ok",
            message: `Reranker provider: ${rerankerProvider}.`,
        });
    }

    const dimensionValue = env.EMBEDDING_OUTPUT_DIMENSION?.trim();
    if (dimensionValue) {
        const dimension = Number(dimensionValue);
        if (dimension !== POTION_DIMENSION) {
            checks.push({
                name: "embedding_dimension",
                status: "error",
                message: `Invalid embedding output dimension for Potion: ${dimensionValue}. Use ${POTION_DIMENSION}.`,
                nextStep: "Re-run install so the pinned Potion dimension is recorded.",
            });
        } else {
            checks.push({
                name: "embedding_dimension",
                status: "ok",
                message: `Embedding output dimension: ${dimensionValue}.`,
            });
        }
    } else {
        checks.push({
            name: "embedding_dimension",
            status: "ok",
            message: `Embedding output dimension: ${POTION_DIMENSION}.`,
        });
    }

    checks.push({
        name: "embedding_provider_env",
        status: "ok",
        message: "Potion does not require an API key.",
    });

    const vectorPath = env.SATORI_VECTOR_PATH?.trim();
    if (vectorPath && !path.isAbsolute(vectorPath)) {
        checks.push({
            name: "vector_path",
            status: "error",
            message: "SATORI_VECTOR_PATH must be absolute when configured.",
            nextStep: "Set SATORI_VECTOR_PATH to an absolute installer-owned directory or remove it to use the default.",
        });
    } else {
        checks.push({
            name: "vector_path",
            status: "ok",
            message: vectorPath
                ? `Vector path: ${vectorPath}.`
                : "Vector path uses the installer-owned default.",
        });
    }

    const helperPath = env.POTION_HELPER_PATH?.trim();
    const modelPath = env.POTION_MODEL_PATH?.trim();
    const validPaths = Boolean(
        helperPath
        && modelPath
        && path.isAbsolute(helperPath)
        && path.isAbsolute(modelPath),
    );
    checks.push(validPaths
        ? { name: "potion_artifacts", status: "ok", message: "Pinned Potion artifact paths are configured." }
        : {
            name: "potion_artifacts",
            status: "error",
            message: "Potion requires absolute POTION_HELPER_PATH and POTION_MODEL_PATH values.",
            nextStep: `Re-run ${satoriCliCommand("install")}.`,
        });

    return checks;
}
