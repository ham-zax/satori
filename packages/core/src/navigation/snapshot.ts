import { openSnapshotIndex, snapshotSymbols } from './snapshot-index';
import { packSnapshot, type EdgeShards } from './snapshot-writer';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import v8 from 'node:v8';
import { SATORI_NAVIGATION_SNAPSHOT_VERSION } from '../runtime-contract';
import type { RelationshipManifest, SymbolRegistry } from '../symbols';
import type { RelationshipAdjacency } from './relationship-adjacency';

export const NAVIGATION_SNAPSHOT_FILE_NAME = 'navigation-snapshot.v1.bin';

const SNAPSHOT_MAGIC = Buffer.from('SATNAV01', 'ascii');
const SNAPSHOT_PREFIX_BYTES = SNAPSHOT_MAGIC.byteLength + 4;
const MAX_SNAPSHOT_HEADER_BYTES = 16 * 1024 * 1024;
const MAX_SNAPSHOT_BYTES = 128 * 1024 * 1024;
const MAX_WITNESS_FILES = 250_000;
const WITNESS_STAT_BATCH_SIZE = 128;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const SYMBOL_MANIFEST_HASH_RE = /^(?:symmanifest_[0-9a-f]{32}|[0-9a-f]{64})$/;

export type NavigationFileStatWitness = readonly [
    dev: string,
    ino: string,
    size: string,
    mtimeNs: string,
    ctimeNs: string,
];

export interface NavigationDirectoryWitness {
    readonly files: readonly string[];
    readonly witnesses: readonly NavigationFileStatWitness[];
}

export interface SnapshotRegistryOk {
    status: 'ok';
    rootPath: string;
    manifestHash: string;
    registryManifestHash: string;
    registry: SymbolRegistry;
    warnings: string[];
}

export interface SnapshotVerificationOk {
    status: 'ok';
    rootPath: string;
    manifestHash: string;
    manifest: RelationshipManifest;
}

export interface SnapshotAdjacencyOk {
    status: 'ok';
    rootPath: string;
    manifestHash: string;
    manifest: RelationshipManifest;
    adjacency: RelationshipAdjacency;
    warnings: string[];
}

export interface NavigationSnapshotHeader {
    version: typeof SATORI_NAVIGATION_SNAPSHOT_VERSION;
    v8Version: string;
    publicationId: string;
    normalizedRootPath: string;
    navigationRoot: string;
    symbolRegistryManifestHash: string;
    relationshipManifestHash: string;
    payloadLength: number;
    payloadSha256: string;
    files: string[];
    witnesses: NavigationFileStatWitness[];
}

export interface VerifiedNavigationSnapshot {
    readonly header: NavigationSnapshotHeader;
    readonly registry: SnapshotRegistryOk;
    readonly verification: SnapshotVerificationOk;
    readonly adjacency: SnapshotAdjacencyOk;
}

function compareStrings(a: string, b: string): number {
    return a < b ? -1 : a > b ? 1 : 0;
}

function normalizeRootPath(rootPath: string): string {
    return path.resolve(rootPath);
}

function statWitness(stat: fs.BigIntStats): NavigationFileStatWitness {
    return [
        String(stat.dev),
        String(stat.ino),
        String(stat.size),
        String(stat.mtimeNs),
        String(stat.ctimeNs),
    ];
}

function sameFileWitness(a: NavigationFileStatWitness, b: NavigationFileStatWitness): boolean {
    return a[0] === b[0]
        && a[1] === b[1]
        && a[2] === b[2]
        && a[3] === b[3]
        && a[4] === b[4];
}

export function sameNavigationDirectoryWitness(
    a: NavigationDirectoryWitness,
    b: NavigationDirectoryWitness,
): boolean {
    if (a.files.length !== b.files.length || a.witnesses.length !== b.witnesses.length) return false;
    for (let index = 0; index < a.files.length; index += 1) {
        if (a.files[index] !== b.files[index]) return false;
        if (!sameFileWitness(a.witnesses[index]!, b.witnesses[index]!)) return false;
    }
    return true;
}

/**
 * Resolves the sibling snapshot path inside the publication generation directory.
 * Returns null when `navigationRoot` does not sit directly inside a directory
 * named `publicationId` so non-standard layouts never collide.
 */
export function resolveNavigationSnapshotPath(
    navigationRoot: string,
    publicationId: string,
): string | null {
    const resolvedNavRoot = path.resolve(navigationRoot);
    const generationDir = path.dirname(resolvedNavRoot);
    if (!publicationId || path.basename(generationDir) !== publicationId) {
        return null;
    }
    return path.join(generationDir, NAVIGATION_SNAPSHOT_FILE_NAME);
}

async function listNavigationRelativeFiles(resolvedNavRoot: string): Promise<string[] | null> {
    let rootStat: fs.BigIntStats;
    try {
        rootStat = await fs.promises.lstat(resolvedNavRoot, { bigint: true });
    } catch {
        return null;
    }
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return null;

    let entries: fs.Dirent[];
    try {
        entries = await fs.promises.readdir(resolvedNavRoot, { recursive: true, withFileTypes: true });
    } catch {
        return null;
    }

    const files: string[] = [];
    for (const entry of entries) {
        if (entry.isSymbolicLink()) return null;
        if (entry.isDirectory()) continue;
        if (!entry.isFile()) return null;
        const parentPath = entry.parentPath ?? resolvedNavRoot;
        const fullPath = path.join(parentPath, entry.name);
        const relativePath = path.relative(resolvedNavRoot, fullPath);
        if (!relativePath || relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
            return null;
        }
        files.push(relativePath.split(path.sep).join('/'));
        if (files.length > MAX_WITNESS_FILES) return null;
    }
    if (files.length === 0) return null;
    files.sort(compareStrings);
    return files;
}

function resolveNavigationChildPath(resolvedNavRoot: string, relativePath: string): string {
    return path.sep === '/'
        ? `${resolvedNavRoot}/${relativePath}`
        : path.join(resolvedNavRoot, ...relativePath.split('/'));
}

export async function captureNavigationDirectoryWitness(
    navigationRoot: string,
): Promise<NavigationDirectoryWitness | null> {
    const resolvedNavRoot = path.resolve(navigationRoot);
    const files = await listNavigationRelativeFiles(resolvedNavRoot);
    if (!files) return null;

    const witnesses: NavigationFileStatWitness[] = [];
    for (let offset = 0; offset < files.length; offset += WITNESS_STAT_BATCH_SIZE) {
        if (offset > 0) await yieldToEventLoop();
        const end = Math.min(files.length, offset + WITNESS_STAT_BATCH_SIZE);
        for (let index = offset; index < end; index += 1) {
            let stat: fs.BigIntStats;
            try {
                stat = fs.lstatSync(resolveNavigationChildPath(resolvedNavRoot, files[index]!), { bigint: true });
            } catch {
                return null;
            }
            if (!stat.isFile() || stat.isSymbolicLink()) return null;
            witnesses.push(statWitness(stat));
        }
    }
    return { files, witnesses };
}

export async function verifyNavigationDirectoryWitness(
    navigationRoot: string,
    expectedFiles: readonly string[],
    expectedWitnesses: readonly NavigationFileStatWitness[],
): Promise<boolean> {
    if (expectedFiles.length === 0 || expectedFiles.length !== expectedWitnesses.length) {
        return false;
    }
    const resolvedNavRoot = path.resolve(navigationRoot);
    const actualFiles = await listNavigationRelativeFiles(resolvedNavRoot);
    if (!actualFiles || actualFiles.length !== expectedFiles.length) return false;
    for (let index = 0; index < actualFiles.length; index += 1) {
        if (actualFiles[index] !== expectedFiles[index]) return false;
    }

    for (let offset = 0; offset < actualFiles.length; offset += WITNESS_STAT_BATCH_SIZE) {
        if (offset > 0) await yieldToEventLoop();
        const end = Math.min(actualFiles.length, offset + WITNESS_STAT_BATCH_SIZE);
        for (let index = offset; index < end; index += 1) {
            let stat: fs.BigIntStats;
            try {
                stat = fs.lstatSync(resolveNavigationChildPath(resolvedNavRoot, actualFiles[index]!), { bigint: true });
            } catch {
                return false;
            }
            if (!stat.isFile() || stat.isSymbolicLink()) return false;
            if (!sameFileWitness(statWitness(stat), expectedWitnesses[index]!)) {
                return false;
            }
        }
    }
    return true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isFileWitnessTuple(value: unknown): value is NavigationFileStatWitness {
    return Array.isArray(value)
        && value.length === 5
        && value.every((entry) => typeof entry === 'string' && /^\d+$/.test(entry));
}

function parseSnapshotHeader(
    raw: unknown,
    expected: {
        publicationId: string;
        normalizedRootPath: string;
        navigationRoot: string;
        payloadLength: number;
    },
): NavigationSnapshotHeader | null {
    if (!isRecord(raw)) return null;
    if (
        raw.version !== SATORI_NAVIGATION_SNAPSHOT_VERSION
        || raw.v8Version !== process.versions.v8
        || raw.publicationId !== expected.publicationId
        || raw.normalizedRootPath !== expected.normalizedRootPath
        || raw.navigationRoot !== expected.navigationRoot
        || typeof raw.symbolRegistryManifestHash !== 'string'
        || !SYMBOL_MANIFEST_HASH_RE.test(raw.symbolRegistryManifestHash)
        || typeof raw.relationshipManifestHash !== 'string'
        || !SHA256_HEX_RE.test(raw.relationshipManifestHash)
        || raw.payloadLength !== expected.payloadLength
        || typeof raw.payloadSha256 !== 'string'
        || !SHA256_HEX_RE.test(raw.payloadSha256)
        || !Array.isArray(raw.files)
        || !Array.isArray(raw.witnesses)
        || raw.files.length === 0
        || raw.files.length > MAX_WITNESS_FILES
        || raw.files.length !== raw.witnesses.length
    ) {
        return null;
    }
    for (let index = 0; index < raw.files.length; index += 1) {
        const file = raw.files[index];
        if (typeof file !== 'string' || file.length === 0 || file.startsWith('/') || file.includes('..')) {
            return null;
        }
        if (index > 0 && compareStrings(raw.files[index - 1] as string, file) >= 0) {
            return null;
        }
        if (!isFileWitnessTuple(raw.witnesses[index])) {
            return null;
        }
    }
    return raw as unknown as NavigationSnapshotHeader;
}

function validateDecodedPayload(
    decoded: unknown,
    header: NavigationSnapshotHeader,
): {
    registry: SnapshotRegistryOk;
    verification: SnapshotVerificationOk;
    adjacency: SnapshotAdjacencyOk;
} | null {
    if (!Array.isArray(decoded) || decoded.length !== 3) return null;
    const [registry, verification, adjacency] = decoded as [unknown, unknown, unknown];
    if (!isRecord(registry) || !isRecord(verification) || !isRecord(adjacency)) return null;

    if (
        registry.status !== 'ok'
        || registry.rootPath !== header.navigationRoot
        || registry.manifestHash !== header.symbolRegistryManifestHash
        || registry.registryManifestHash !== header.symbolRegistryManifestHash
        || !Array.isArray(registry.warnings)
        || !isRecord(registry.registry)
        || !isRecord(registry.registry.manifest)
        || typeof registry.registry.manifest.normalizedRootPath !== 'string'
        || normalizeRootPath(registry.registry.manifest.normalizedRootPath) !== header.normalizedRootPath
        || (!snapshotSymbols.has(registry.registry as unknown as SymbolRegistry) && (
            !(registry.registry.symbolsByFile instanceof Map)
            || !(registry.registry.symbolsByInstanceId instanceof Map)
            || !(registry.registry.symbolsByKey instanceof Map)))
    ) {
        return null;
    }

    if (
        verification.status !== 'ok'
        || verification.rootPath !== header.navigationRoot
        || verification.manifestHash !== header.relationshipManifestHash
        || !isRecord(verification.manifest)
        || verification.manifest.symbolRegistryManifestHash !== header.symbolRegistryManifestHash
    ) {
        return null;
    }

    if (
        adjacency.status !== 'ok'
        || adjacency.rootPath !== header.navigationRoot
        || adjacency.manifestHash !== header.relationshipManifestHash
        || !Array.isArray(adjacency.warnings)
        || !isRecord(adjacency.manifest)
        || adjacency.manifest.symbolRegistryManifestHash !== header.symbolRegistryManifestHash
        || !isRecord(adjacency.adjacency)
        || (!snapshotSymbols.has(registry.registry as unknown as SymbolRegistry) && (
            !(adjacency.adjacency.recordsBySourceInstanceId instanceof Map)
            || !(adjacency.adjacency.recordsByTargetInstanceId instanceof Map)))
        || typeof adjacency.adjacency.recordCount !== 'number'
        || typeof adjacency.adjacency.validatedRecordCount !== 'number'
    ) {
        return null;
    }

    return {
        registry: registry as unknown as SnapshotRegistryOk,
        verification: verification as unknown as SnapshotVerificationOk,
        adjacency: adjacency as unknown as SnapshotAdjacencyOk,
    };
}

function sha256Hex(buffer: Buffer): string {
    return crypto.createHash('sha256').update(buffer).digest('hex');
}

/**
 * Reads and cryptographically + filesystem-witness verifies a publication-bound
 * navigation snapshot. Returns null on any missing file, tamper, version drift,
 * or witness mismatch so callers fall back cleanly to authoritative sidecar reads.
 */
export async function readNavigationSnapshot(input: {
    normalizedRootPath: string;
    publicationId: string;
    navigationRoot: string;
}): Promise<VerifiedNavigationSnapshot | null> {
    const resolvedNavRoot = path.resolve(input.navigationRoot);
    const snapshotPath = resolveNavigationSnapshotPath(resolvedNavRoot, input.publicationId);
    if (!snapshotPath) return null;

    const noFollow = fs.constants.O_NOFOLLOW ?? 0;
    let handle: fs.promises.FileHandle;
    try {
        handle = await fs.promises.open(snapshotPath, fs.constants.O_RDONLY | noFollow);
    } catch {
        return null;
    }

    let rawBytes: Buffer;
    try {
        const before = await handle.stat({ bigint: true });
        if (!before.isFile()) return null;
        const size = Number(before.size);
        if (!Number.isSafeInteger(size) || size <= SNAPSHOT_PREFIX_BYTES || size > MAX_SNAPSHOT_BYTES) {
            return null;
        }
        const buffer = Buffer.allocUnsafe(size);
        let offset = 0;
        while (offset < size) {
            const { bytesRead } = await handle.read(buffer, offset, size - offset, offset);
            if (bytesRead === 0) return null;
            offset += bytesRead;
        }
        const after = await handle.stat({ bigint: true });
        if (!after.isFile() || !sameFileWitness(statWitness(before), statWitness(after))) {
            return null;
        }
        rawBytes = buffer;
    } catch {
        return null;
    } finally {
        await handle.close().catch(() => undefined);
    }

    if (!rawBytes.subarray(0, SNAPSHOT_MAGIC.byteLength).equals(SNAPSHOT_MAGIC)) {
        return null;
    }
    const headerLength = rawBytes.readUInt32LE(SNAPSHOT_MAGIC.byteLength);
    if (
        headerLength === 0
        || headerLength > MAX_SNAPSHOT_HEADER_BYTES
        || SNAPSHOT_PREFIX_BYTES + headerLength >= rawBytes.byteLength
    ) {
        return null;
    }

    const headerSlice = rawBytes.subarray(SNAPSHOT_PREFIX_BYTES, SNAPSHOT_PREFIX_BYTES + headerLength);
    const payloadSlice = rawBytes.subarray(SNAPSHOT_PREFIX_BYTES + headerLength);
    let parsedHeader: unknown;
    try {
        parsedHeader = JSON.parse(headerSlice.toString('utf8'));
    } catch {
        return null;
    }

    const header = parseSnapshotHeader(parsedHeader, {
        publicationId: input.publicationId,
        normalizedRootPath: normalizeRootPath(input.normalizedRootPath),
        navigationRoot: resolvedNavRoot,
        payloadLength: payloadSlice.byteLength,
    });
    if (!header) return null;
    if (sha256Hex(payloadSlice) !== header.payloadSha256) return null;

    const witnessOk = await verifyNavigationDirectoryWitness(
        resolvedNavRoot,
        header.files,
        header.witnesses,
    );
    if (!witnessOk) return null;

    let decoded: unknown;
    try {
        const payload = v8.deserialize(payloadSlice);
        decoded = Array.isArray(payload) ? payload : openSnapshotIndex(payload);
    } catch {
        return null;
    }
    const validated = validateDecodedPayload(decoded, header);
    if (!validated) return null;

    return {
        header,
        registry: validated.registry,
        verification: validated.verification,
        adjacency: validated.adjacency,
    };
}

/**
 * Atomically persists a verified navigation snapshot only when the live
 * `navigationRoot` directory witness matches `initialWitness` unchanged.
 * Failures never break reads; temporary files are always cleaned up.
 */
export async function writeNavigationSnapshot(input: {
    normalizedRootPath: string;
    publicationId: string;
    navigationRoot: string;
    initialWitness: NavigationDirectoryWitness;
    edgeShards?: EdgeShards;
    registry: SnapshotRegistryOk;
    verification: SnapshotVerificationOk;
    adjacency: SnapshotAdjacencyOk;
}): Promise<boolean> {
    const resolvedNavRoot = path.resolve(input.navigationRoot);
    const snapshotPath = resolveNavigationSnapshotPath(resolvedNavRoot, input.publicationId);
    if (!snapshotPath) return false;

    if (
        !SYMBOL_MANIFEST_HASH_RE.test(input.registry.manifestHash)
        || !SHA256_HEX_RE.test(input.verification.manifestHash)
        || input.verification.manifestHash !== input.adjacency.manifestHash
        || input.verification.manifest.symbolRegistryManifestHash !== input.registry.manifestHash
        || input.adjacency.manifest.symbolRegistryManifestHash !== input.registry.manifestHash
    ) {
        return false;
    }

    const finalWitness = await captureNavigationDirectoryWitness(resolvedNavRoot);
    if (!finalWitness || !sameNavigationDirectoryWitness(input.initialWitness, finalWitness)) {
        return false;
    }

    let payloadBytes: Buffer;
    try {
        payloadBytes = v8.serialize(input.edgeShards
            ? packSnapshot(input.registry, input.verification, input.adjacency, input.edgeShards)
            : [input.registry, input.verification, input.adjacency]);
    } catch {
        return false;
    }

    const header: NavigationSnapshotHeader = {
        version: SATORI_NAVIGATION_SNAPSHOT_VERSION,
        v8Version: process.versions.v8,
        publicationId: input.publicationId,
        normalizedRootPath: normalizeRootPath(input.normalizedRootPath),
        navigationRoot: resolvedNavRoot,
        symbolRegistryManifestHash: input.registry.manifestHash,
        relationshipManifestHash: input.verification.manifestHash,
        payloadLength: payloadBytes.byteLength,
        payloadSha256: sha256Hex(payloadBytes),
        files: [...finalWitness.files],
        witnesses: [...finalWitness.witnesses],
    };
    const headerBytes = Buffer.from(JSON.stringify(header), 'utf8');
    if (
        headerBytes.byteLength === 0
        || headerBytes.byteLength > MAX_SNAPSHOT_HEADER_BYTES
        || SNAPSHOT_PREFIX_BYTES + headerBytes.byteLength + payloadBytes.byteLength > MAX_SNAPSHOT_BYTES
    ) {
        return false;
    }

    const prefix = Buffer.allocUnsafe(SNAPSHOT_PREFIX_BYTES);
    SNAPSHOT_MAGIC.copy(prefix, 0);
    prefix.writeUInt32LE(headerBytes.byteLength, SNAPSHOT_MAGIC.byteLength);

    const generationDir = path.dirname(snapshotPath);
    const tempPath = path.join(
        generationDir,
        `.${NAVIGATION_SNAPSHOT_FILE_NAME}.${process.pid}.${crypto.randomBytes(8).toString('hex')}.tmp`,
    );
    const noFollow = fs.constants.O_NOFOLLOW ?? 0;
    let handle: fs.promises.FileHandle | undefined;
    let renamed = false;
    try {
        try {
            const existing = await fs.promises.lstat(snapshotPath);
            if (existing.isSymbolicLink() || !existing.isFile()) return false;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
        }
        handle = await fs.promises.open(
            tempPath,
            fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollow,
            0o600,
        );
        for (const chunk of [prefix, headerBytes, payloadBytes]) {
            let offset = 0;
            while (offset < chunk.byteLength) {
                const { bytesWritten } = await handle.write(chunk, offset, chunk.byteLength - offset);
                if (bytesWritten <= 0) return false;
                offset += bytesWritten;
            }
        }
        await handle.sync();
        await handle.close();
        handle = undefined;
        await fs.promises.rename(tempPath, snapshotPath);
        renamed = true;
        return true;
    } catch {
        return false;
    } finally {
        if (handle) {
            await handle.close().catch(() => undefined);
        }
        if (!renamed) {
            await fs.promises.rm(tempPath, { force: true }).catch(() => undefined);
        }
    }
}
