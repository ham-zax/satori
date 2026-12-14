import { test } from 'node:test';
import assert from 'node:assert/strict';
import { brotliCompressSync, constants } from 'node:zlib';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readVerifiedBrotliAsset, type BrotliAssetIntegrity } from '../../language-analysis/language-runtime-assets';
import { loadScalaLanguage } from '../../language-analysis/tree-sitter-adapter';

const sha256 = (bytes: Buffer) => crypto.createHash('sha256').update(bytes).digest('hex');

function fixture(decoded: Buffer): { dir: string; integrity: BrotliAssetIntegrity } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-brotli-asset-'));
    const compressed = brotliCompressSync(decoded, { params: { [constants.BROTLI_PARAM_QUALITY]: 6 } });
    fs.writeFileSync(path.join(dir, 'engine.wasm.br'), compressed);
    return {
        dir,
        integrity: {
            compressedFile: 'engine.wasm.br',
            compressedSizeBytes: compressed.length,
            compressedSha256: sha256(compressed),
            uncompressedSizeBytes: decoded.length,
            uncompressedSha256: sha256(decoded),
        },
    };
}

test('verified brotli asset round-trips byte-identically', () => {
    const decoded = Buffer.from(Array.from({ length: 4096 }, (_, index) => index % 251));
    const { dir, integrity } = fixture(decoded);
    try {
        assert.deepEqual(readVerifiedBrotliAsset(dir, integrity), decoded);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('corrupt compressed bytes are rejected', () => {
    const { dir, integrity } = fixture(Buffer.from('wasm-bytes-wasm-bytes'));
    try {
        const filePath = path.join(dir, 'engine.wasm.br');
        const corrupted = Buffer.from(fs.readFileSync(filePath));
        corrupted[0] ^= 0xff;
        fs.writeFileSync(filePath, corrupted);
        assert.throws(() => readVerifiedBrotliAsset(dir, integrity), /SHA-256|size integrity|decompression/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('decompressed-size overflow is rejected by the bound', () => {
    const { dir, integrity } = fixture(Buffer.alloc(8192, 7));
    try {
        assert.throws(
            () => readVerifiedBrotliAsset(dir, { ...integrity, uncompressedSizeBytes: 1024 }),
            /decompression|decoded to/,
        );
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('decoded-hash mismatch is rejected', () => {
    const { dir, integrity } = fixture(Buffer.from('wasm-bytes-wasm-bytes'));
    try {
        assert.throws(
            () => readVerifiedBrotliAsset(dir, { ...integrity, uncompressedSha256: '0'.repeat(64) }),
            /decoded SHA-256/,
        );
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('scala loader rejects self-consistent bytes that differ from the pinned parser identity', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-scala-identity-'));
    try {
        // Bytes that are valid Brotli content with a matching adjacent
        // manifest, but not the pinned Scala parser: the identity pin, not
        // the adjacent manifest, is authoritative.
        const decoded = Buffer.from('not the pinned scala parser');
        const compressed = brotliCompressSync(decoded, { params: { [constants.BROTLI_PARAM_QUALITY]: 6 } });
        fs.writeFileSync(path.join(dir, 'tree-sitter-scala.wasm.br'), compressed);
        fs.writeFileSync(path.join(dir, 'tree-sitter-scala.manifest.json'), JSON.stringify({
            schemaVersion: 1,
            wasm: {
                compressedFile: 'tree-sitter-scala.wasm.br',
                compressedSizeBytes: compressed.length,
                compressedSha256: sha256(compressed),
                uncompressedSizeBytes: decoded.length,
                uncompressedSha256: sha256(decoded),
            },
        }));
        await assert.rejects(loadScalaLanguage(dir), /does not match pinned SCALA_PARSER_IDENTITY/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('compressed-hash and size mismatches are rejected', () => {
    const { dir, integrity } = fixture(Buffer.from('wasm-bytes-wasm-bytes'));
    try {
        assert.throws(
            () => readVerifiedBrotliAsset(dir, { ...integrity, compressedSha256: '0'.repeat(64) }),
            /SHA-256 checksum/,
        );
        assert.throws(
            () => readVerifiedBrotliAsset(dir, { ...integrity, compressedSizeBytes: integrity.compressedSizeBytes + 1 }),
            /size integrity/,
        );
        assert.throws(
            () => readVerifiedBrotliAsset(dir, { ...integrity, compressedFile: '../escape.wasm.br' }),
            /malformed/,
        );
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
