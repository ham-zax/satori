import path from 'node:path';
import { createRequire } from 'node:module';
import crypto from 'node:crypto';
import fs from 'node:fs';
import {
    readVerifiedBrotliAsset,
    resolveSemanticEngineDir,
    type BrotliAssetIntegrity,
} from '../../language-analysis/language-runtime-assets';

const localRequire = createRequire(__filename);

export interface NativeSemanticEngine {
    HEAPU8: Uint8Array;
    HEAP32: Int32Array;
    HEAPF32: Float32Array;
    _malloc(size: number): number;
    _free(ptr: number): void;
    _satori_semantic_abi_version(): number;
    _satori_semantic_engine_version(): number;
    _satori_semantic_global_last_error_message(): number;
    _satori_semantic_last_error_message(handle: number): number;
    _satori_semantic_last_error(handle: number): number;
    _satori_semantic_create(langPtr: number, langLen: number, outHandlePtr: number): number;
    _satori_semantic_add_source(handle: number, pathPtr: number, pathLen: number, srcPtr: number, srcLen: number): number;
    _satori_semantic_add_auxiliary(handle: number, rolePtr: number, roleLen: number, pathPtr: number, pathLen: number, srcPtr: number, srcLen: number): number;
    _satori_semantic_prepare(handle: number): Promise<number> | number;
    _satori_semantic_resolve(handle: number): Promise<number> | number;
    _satori_semantic_result_count(handle: number): number;
    _satori_semantic_results(handle: number): number;
    _satori_semantic_relationship_count(handle: number): number;
    _satori_semantic_relationships(handle: number): number;
    _satori_semantic_definition_count(handle: number): number;
    _satori_semantic_definitions(handle: number): number;
    _satori_semantic_diagnostic_count(handle: number): number;
    _satori_semantic_diagnostics(handle: number): number;
    _satori_semantic_string_table(handle: number, outLenPtr: number): number;
    _satori_semantic_destroy(handle: number): void;
    _satori_semantic_free(handle: number): void;
    _satori_semantic_go_smoke(): Promise<number> | number;
    UTF8ToString(ptr: number): string;
    getValue(ptr: number, type: string): number;
}

let enginePromise: Promise<NativeSemanticEngine> | undefined;

interface SemanticEngineManifest {
    readonly jsSha256?: unknown;
    readonly wasm?: BrotliAssetIntegrity;
}

function readEngineManifest(directory: string): SemanticEngineManifest {
    const manifestPath = path.join(directory, 'semantic-engine.manifest.json');
    let manifest: SemanticEngineManifest;
    try {
        manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as SemanticEngineManifest;
    } catch (error) {
        throw new Error(`Semantic engine manifest is missing or corrupt at ${manifestPath}`, { cause: error });
    }
    if (!manifest.wasm || typeof manifest.wasm !== 'object') {
        throw new Error(`Semantic engine manifest at ${manifestPath} has no compressed wasm integrity entry`);
    }
    return manifest;
}

export async function loadSemanticEngine(): Promise<NativeSemanticEngine> {
    if (!enginePromise) {
        enginePromise = (async () => {
            const directory = resolveSemanticEngineDir();
            const manifest = readEngineManifest(directory);
            const wasmBinary = readVerifiedBrotliAsset(directory, manifest.wasm as BrotliAssetIntegrity);
            const assetPath = path.join(directory, 'satori-semantic-engine.js');
            if (typeof manifest.jsSha256 === 'string' && /^[a-f0-9]{64}$/.test(manifest.jsSha256)) {
                const jsDigest = crypto.createHash('sha256').update(fs.readFileSync(assetPath)).digest('hex');
                if (jsDigest !== manifest.jsSha256) {
                    throw new Error('Semantic engine glue failed SHA-256 verification');
                }
            }
            const createEngine = localRequire(assetPath) as (settings?: { wasmBinary: Uint8Array }) => Promise<NativeSemanticEngine>;
            const engine = await createEngine({ wasmBinary });
            return engine;
        })();
    }
    return enginePromise;
}
