import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import {
    resolveNativeEngineMmapThresholdBytes,
    restoreNativeEngineChildEnvironment,
} from "./native-engine-memory.js";

test("native host allocation default respects explicit environment and glibc tunable policies", () => {
    assert.equal(resolveNativeEngineMmapThresholdBytes({}), 128 * 1024);
    for (const value of ["", "0", "262144"]) {
        assert.equal(resolveNativeEngineMmapThresholdBytes({ MALLOC_MMAP_THRESHOLD_: value }), undefined);
    }
    for (const value of [
        "glibc.malloc.mmap_threshold=262144",
        "glibc.malloc.arena_max=7:glibc.malloc.mmap_threshold=0:glibc.malloc.trim_threshold=65536",
    ]) {
        assert.equal(resolveNativeEngineMmapThresholdBytes({ GLIBC_TUNABLES: value }), undefined);
    }
    assert.equal(resolveNativeEngineMmapThresholdBytes({ GLIBC_TUNABLES: "glibc.malloc.arena_max=7" }), 128 * 1024);
});

const childAllocatorEnvironment = (env: NodeJS.ProcessEnv) => JSON.parse(execFileSync(process.execPath, [
    "-e",
    "process.stdout.write(JSON.stringify(Object.fromEntries(['MALLOC_MMAP_THRESHOLD_','MALLOC_ARENA_MAX','MALLOC_TRIM_THRESHOLD_','SATORI_NATIVE_ENGINE_MMAP_DEFAULT'].map(key => [key, process.env[key] ?? null]))))",
], { env, encoding: "utf8", timeout: 10_000 }));

test("restoring the injected host default gives real model children the original allocator environment", () => {
    const env = {
        ...process.env,
        MALLOC_MMAP_THRESHOLD_: "131072",
        MALLOC_ARENA_MAX: "7",
        MALLOC_TRIM_THRESHOLD_: "65536",
        SATORI_NATIVE_ENGINE_MMAP_DEFAULT: "1",
    };
    restoreNativeEngineChildEnvironment(env);
    assert.deepEqual(childAllocatorEnvironment(env), {
        MALLOC_MMAP_THRESHOLD_: null,
        MALLOC_ARENA_MAX: "7",
        MALLOC_TRIM_THRESHOLD_: "65536",
        SATORI_NATIVE_ENGINE_MMAP_DEFAULT: null,
    });
    restoreNativeEngineChildEnvironment(env);
    assert.equal(env.MALLOC_ARENA_MAX, "7", "restoration is idempotent and leaves unrelated policy intact");
});

test("an explicit user threshold without the native marker stays inherited by real children", () => {
    const env: NodeJS.ProcessEnv = { ...process.env, MALLOC_MMAP_THRESHOLD_: "262144" };
    delete env.SATORI_NATIVE_ENGINE_MMAP_DEFAULT;
    restoreNativeEngineChildEnvironment(env);
    assert.equal(childAllocatorEnvironment(env).MALLOC_MMAP_THRESHOLD_, "262144");
});

test("malformed native restoration state fails before changing any child environment value", () => {
    for (const [marker, threshold] of [["0", "131072"], ["1", "262144"], ["1", undefined]] as const) {
        const env: NodeJS.ProcessEnv = { SATORI_NATIVE_ENGINE_MMAP_DEFAULT: marker, MALLOC_MMAP_THRESHOLD_: threshold };
        const before = { ...env };
        assert.throws(() => restoreNativeEngineChildEnvironment(env), /Invalid native engine allocator/);
        assert.deepEqual(env, before);
    }
});
