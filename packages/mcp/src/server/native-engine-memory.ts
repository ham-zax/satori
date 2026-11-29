import { SATORI_NATIVE_ENGINE_MMAP_THRESHOLD_BYTES } from "@satori-code/core/runtime-contract";

const RESTORE_MARKER = "SATORI_NATIVE_ENGINE_MMAP_DEFAULT";

/** Choose the engine-only default without overriding an explicit user policy. */
export function resolveNativeEngineMmapThresholdBytes(env: NodeJS.ProcessEnv): number | undefined {
    if (env.MALLOC_MMAP_THRESHOLD_ !== undefined) return undefined;
    const explicitTunable = env.GLIBC_TUNABLES?.split(":").some(entry =>
        entry.split("=", 1)[0]?.trim() === "glibc.malloc.mmap_threshold");
    return explicitTunable ? undefined : SATORI_NATIVE_ENGINE_MMAP_THRESHOLD_BYTES;
}

/**
 * glibc reads the engine's injected policy at process startup. Remove that
 * default from the mutable child environment before any providers are made;
 * model and mutation workers retain the original launcher's allocator policy.
 */
export function restoreNativeEngineChildEnvironment(env: NodeJS.ProcessEnv): void {
    const marker = env[RESTORE_MARKER];
    if (marker === undefined) return;
    if (marker !== "1"
        || env.MALLOC_MMAP_THRESHOLD_ !== String(SATORI_NATIVE_ENGINE_MMAP_THRESHOLD_BYTES)) {
        throw new Error("Invalid native engine allocator restoration state.");
    }
    delete env.MALLOC_MMAP_THRESHOLD_;
    delete env[RESTORE_MARKER];
}
