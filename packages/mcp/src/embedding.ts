import {
    Embedding,
    PotionEmbeddingPool,
    defaultPotionHelperCount,
} from "@satori-code/core";
import os from "node:os";
import { ContextMcpConfig } from "./config.js";

// Helper function to create embedding instance based on provider
export async function createEmbeddingInstance(config: ContextMcpConfig): Promise<Embedding> {
    console.error(`[EMBEDDING] Creating ${config.encoderProvider} embedding instance...`);

    if (config.encoderProvider !== 'Potion') {
        console.error(`[EMBEDDING] ❌ Unsupported embedding provider: ${String(config.encoderProvider)}`);
        throw new Error(`Unsupported embedding provider: ${String(config.encoderProvider)}`);
    }

    if (!config.potionHelperPath || !config.potionModelPath) {
        throw new Error('POTION_HELPER_PATH and POTION_MODEL_PATH are required for Potion');
    }
    const availableMemoryBytes = typeof process.availableMemory === "function"
        ? process.availableMemory()
        : undefined;
    const potionEmbedding = await PotionEmbeddingPool.create({
        helperPath: config.potionHelperPath,
        modelPath: config.potionModelPath,
        requestTimeoutMs: config.potionRequestTimeoutMs,
    }, defaultPotionHelperCount(os.availableParallelism(), availableMemoryBytes));
    console.error(`[EMBEDDING] ✅ Potion embedding instance created successfully`);
    return potionEmbedding;
}

export function logEmbeddingProviderInfo(config: ContextMcpConfig, embedding: Embedding): void {
    console.error(`[EMBEDDING] ✅ Successfully initialized ${config.encoderProvider} embedding provider`);
    console.error(`[EMBEDDING] Provider details - Model: ${config.encoderModel}, Dimension: ${embedding.getDimension()}`);
    console.error(`[EMBEDDING] Potion configuration - pinned local worker, model: ${config.encoderModel}`);
}
