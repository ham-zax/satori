import { createRequire } from 'node:module';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { brotliDecompressSync } from 'node:zlib';

// Owns resolution of the split language-runtime assets (semantic engine and
// Scala tree-sitter WASM). Resolution is relative to Core (this module's
// require), never to a caller or the process cwd, and it fails closed: a Core
// install without its language-runtime package is broken and must not fall
// back to any other location.
const localRequire = createRequire(__filename);

export function resolveLanguageRuntimeAssetRoot(): string {
    let packageJsonPath: string;
    try {
        packageJsonPath = localRequire.resolve('@satori-code/language-runtime/package.json');
    } catch (error) {
        throw new Error(
            '@satori-code/language-runtime is not installed alongside @satori-code/core; reinstall Satori.',
            { cause: error },
        );
    }
    const assetRoot = path.join(path.dirname(packageJsonPath), 'assets');
    if (!fs.existsSync(path.join(assetRoot, 'semantic-engine'))
        || !fs.existsSync(path.join(assetRoot, 'tree-sitter'))) {
        throw new Error(
            `Language runtime assets are missing from the split package at '${assetRoot}'; reinstall Satori.`,
        );
    }
    return assetRoot;
}

export function resolveSemanticEngineDir(): string {
    return path.join(resolveLanguageRuntimeAssetRoot(), 'semantic-engine');
}

export function resolveTreeSitterDir(): string {
    return path.join(resolveLanguageRuntimeAssetRoot(), 'tree-sitter');
}

export interface BrotliAssetIntegrity {
    readonly compressedFile: string;
    readonly compressedSizeBytes: number;
    readonly compressedSha256: string;
    readonly uncompressedSizeBytes: number;
    readonly uncompressedSha256: string;
}

/**
 * Reads a precompressed Brotli asset with full integrity enforcement:
 * the compressed file must be a regular non-symlink file contained in its
 * directory, must match the pinned compressed size and SHA-256, is
 * decompressed with the pinned uncompressed size as a hard output bound,
 * and the decoded bytes must match the pinned uncompressed size and SHA-256
 * (the identity existing publications were built against).
 */
export function readVerifiedBrotliAsset(directory: string, integrity: BrotliAssetIntegrity): Buffer {
    const { compressedFile, compressedSizeBytes, compressedSha256, uncompressedSizeBytes, uncompressedSha256 } = integrity;
    if (!compressedFile || path.basename(compressedFile) !== compressedFile
        || !/^[a-f0-9]{64}$/.test(compressedSha256) || !/^[a-f0-9]{64}$/.test(uncompressedSha256)
        || !Number.isSafeInteger(compressedSizeBytes) || compressedSizeBytes <= 0
        || !Number.isSafeInteger(uncompressedSizeBytes) || uncompressedSizeBytes <= 0) {
        throw new Error(`Brotli asset integrity metadata is malformed for '${String(compressedFile)}'`);
    }
    const filePath = path.join(directory, compressedFile);
    const stat = fs.lstatSync(filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
        throw new Error(`Brotli asset '${filePath}' must be a regular non-symlink file`);
    }
    const realDirectory = fs.realpathSync(directory);
    const realPath = fs.realpathSync(filePath);
    const relative = path.relative(realDirectory, realPath);
    if (relative === '' || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        throw new Error(`Brotli asset '${filePath}' resolves outside its package directory`);
    }
    if (stat.size !== compressedSizeBytes) {
        throw new Error(
            `Brotli asset '${compressedFile}' failed size integrity check (expected ${compressedSizeBytes} bytes, got ${stat.size})`,
        );
    }
    const compressed = fs.readFileSync(realPath);
    const compressedDigest = crypto.createHash('sha256').update(compressed).digest('hex');
    if (compressedDigest !== compressedSha256) {
        throw new Error(`Brotli asset '${compressedFile}' failed SHA-256 checksum verification`);
    }
    let decoded: Buffer;
    try {
        decoded = brotliDecompressSync(compressed, { maxOutputLength: uncompressedSizeBytes });
    } catch (error) {
        throw new Error(
            `Brotli asset '${compressedFile}' failed bounded decompression: ${(error as Error).message}`,
            { cause: error },
        );
    }
    if (decoded.length !== uncompressedSizeBytes) {
        throw new Error(
            `Brotli asset '${compressedFile}' decoded to ${decoded.length} bytes; expected ${uncompressedSizeBytes}`,
        );
    }
    const decodedDigest = crypto.createHash('sha256').update(decoded).digest('hex');
    if (decodedDigest !== uncompressedSha256) {
        throw new Error(`Brotli asset '${compressedFile}' failed decoded SHA-256 verification`);
    }
    return decoded;
}
