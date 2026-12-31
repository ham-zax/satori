import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { openSnapshotIndex, snapshotSymbols } from './snapshot-index';
import { readRelationshipSidecar } from '../symbols/sidecar-reads';
import { SnapshotSpool, type Section } from './snapshot-spool';
import { encodePublicationEdges, buildSnapshot, type EdgeShards } from './snapshot-writer';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { decodeSnapshot, encodeSnapshotSections } from './snapshot-codec';
import { NAVIGATION_PACK, NavigationPack, NavigationPackWriter, QUERY_INDEX } from '../symbols/navigation-pack';
import { SATORI_NAVIGATION_SNAPSHOT_VERSION } from '../runtime-contract';
import { recordBackgroundError } from '../runtime/background-diagnostics';
import type { RelationshipManifest, SymbolRegistry } from '../symbols';
import type { RelationshipAdjacency } from './relationship-adjacency';

export const NAVIGATION_SNAPSHOT_FILE_NAME = 'navigation-snapshot.receipt';

const SNAPSHOT_MAGIC = Buffer.from('SATRCPT1', 'ascii');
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

export type SnapshotAdjacencyInput = Omit<SnapshotAdjacencyOk, 'adjacency'> & {
    adjacency: Pick<RelationshipAdjacency, 'recordCount' | 'validatedRecordCount'>;
};

export interface NavigationSnapshotHeader {
    version: typeof SATORI_NAVIGATION_SNAPSHOT_VERSION;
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
    },
): NavigationSnapshotHeader | null {
    if (!isRecord(raw)) return null;
    if (
        raw.version !== SATORI_NAVIGATION_SNAPSHOT_VERSION
        || raw.publicationId !== expected.publicationId
        || raw.normalizedRootPath !== expected.normalizedRootPath
        || raw.navigationRoot !== expected.navigationRoot
        || typeof raw.symbolRegistryManifestHash !== 'string'
        || !SYMBOL_MANIFEST_HASH_RE.test(raw.symbolRegistryManifestHash)
        || typeof raw.relationshipManifestHash !== 'string'
        || !SHA256_HEX_RE.test(raw.relationshipManifestHash)
        || typeof raw.payloadLength !== 'number'
        || raw.payloadLength <= 0 || raw.payloadLength > MAX_SNAPSHOT_BYTES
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

function isExpectedSnapshotPersistenceSkip(error: unknown): boolean {
    if (typeof error !== 'object' || error === null) return false;
    const record = error as { code?: unknown; cause?: unknown; name?: unknown };
    if (record.code === 'ENOENT' || record.name === 'AbortError' || record.cause === 'aborted') return true;
    const cause = record.cause;
    return typeof cause === 'object' && cause !== null && (cause as { code?: unknown }).code === 'ENOENT';
}

/**
 * Records an unexpected snapshot-persistence failure via the shared
 * background diagnostic sink: warned once per `publicationId:phase`,
 * retained in the bounded diagnostics ring, and thrown in strict
 * background mode. Intentional aborts and missing-file (ENOENT) skips
 * pass `expected: true` and never record, warn, or throw.
 */
export function warnSnapshotPersistenceOnce(publicationId: string, phase: string, error: unknown): void {
    recordBackgroundError({
        source: 'navigation.snapshot',
        key: `${publicationId}:${phase}`,
        error,
        expected: isExpectedSnapshotPersistenceSkip(error),
        warnOnce: true,
        message: `[satori navigation snapshot] ${phase} failed for publication ${publicationId}; snapshot persistence skipped`,
    });
}

/**
 * Packs an already-validated trio into its serialized section buffers without
 * concatenating them into one contiguous buffer. `packSnapshot` yields to the
 * event loop between chunks, so packing a publication's snapshot never blocks
 * query traffic for longer than one yield budget.
 */
async function packNavigationSnapshotSections(input: {
    publicationId: string;
    edgeShards?: EdgeShards;
    registry: SnapshotRegistryOk;
    verification: SnapshotVerificationOk;
    adjacency: SnapshotAdjacencyInput;
    signal?: AbortSignal;
    spool?: SnapshotSpool;
}): Promise<{ readonly chunks: readonly Section[]; readonly length: number } | null> {
    try {
        if (!input.edgeShards) return null;
        return encodeSnapshotSections(await buildSnapshot(
            input.registry,
            input.verification,
            input.adjacency,
            input.edgeShards,
            input.signal,
            input.spool,
        ));
    } catch (error) {
        // A skipped index is acceptable; continuing cancelled work is not.
        input.signal?.throwIfAborted();
        warnSnapshotPersistenceOnce(input.publicationId, 'payload', error);
        return null;
    }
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
        if (!Number.isSafeInteger(size) || size <= SNAPSHOT_PREFIX_BYTES || size > MAX_SNAPSHOT_HEADER_BYTES + SNAPSHOT_PREFIX_BYTES) {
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
        || SNAPSHOT_PREFIX_BYTES + headerLength !== rawBytes.byteLength
    ) {
        return null;
    }

    const headerSlice = rawBytes.subarray(SNAPSHOT_PREFIX_BYTES, SNAPSHOT_PREFIX_BYTES + headerLength);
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
    });
    if (!header) return null;

    const witnessOk = await verifyNavigationDirectoryWitness(
        resolvedNavRoot,
        header.files,
        header.witnesses,
    );
    if (!witnessOk) return null;

    let decoded: unknown;
    try {
        const pack = await NavigationPack.open(resolvedNavRoot);
        try {
            const entry = pack.extent(QUERY_INDEX);
            if (entry.length !== header.payloadLength || entry.hash !== header.payloadSha256) return null;
            const witness = header.witnesses[header.files.indexOf(NAVIGATION_PACK)];
            if (!witness || !sameFileWitness(statWitness(pack.stat), witness)) return null;
            const bytes = await pack.read(QUERY_INDEX);
            if (!sameFileWitness(statWitness(await pack.file.stat({ bigint: true })), witness)) return null;
            decoded = openSnapshotIndex(decodeSnapshot(bytes));
        } finally {
            await pack.file.close();
        }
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
 *
 * Publication creation and sync are the only writers, so this runs on a
 * publication path rather than on a read: no currency callback is needed, and a
 * stale witness is what stops an obsolete payload from being published. `signal`
 * is the publication's own cancellation and is the one failure that propagates.
 */
interface SnapshotWriteInput {
    normalizedRootPath: string;
    publicationId: string;
    navigationRoot: string;
    initialWitness?: NavigationDirectoryWitness;
    pack?: NavigationPackWriter;
    spool?: SnapshotSpool;
    edgeShards?: EdgeShards;
    registry: SnapshotRegistryOk;
    verification: SnapshotVerificationOk;
    adjacency: SnapshotAdjacencyInput;
    signal?: AbortSignal;
}

export async function writeNavigationSnapshot(input: SnapshotWriteInput): Promise<boolean> {
    if (input.pack) return writeSnapshot(input);
    const spool = new SnapshotSpool(input.signal);
    try { return await writeSnapshot({ ...input, spool }); }
    finally { spool.close(); }
}

async function writeSnapshot(input: SnapshotWriteInput): Promise<boolean> {
    const resolvedNavRoot = path.resolve(input.navigationRoot);
    const snapshotPath = resolveNavigationSnapshotPath(resolvedNavRoot, input.publicationId);
    if (!snapshotPath) return false;
    if (
        !SYMBOL_MANIFEST_HASH_RE.test(input.registry.manifestHash)
        || !SHA256_HEX_RE.test(input.verification.manifestHash)
        || input.verification.manifest.symbolRegistryManifestHash !== input.registry.manifestHash
        || input.verification.manifestHash !== input.adjacency.manifestHash
        || input.adjacency.manifest.symbolRegistryManifestHash !== input.registry.manifestHash
    ) {
        return false;
    }

    let edgeShards = input.edgeShards;
    if (!input.pack && !edgeShards) {
        // Offline seed preparation has only a validated adjacency. Rebuild
        // its exact rows and claim locators from the authoritative pack.
        const existing = await fs.promises.lstat(snapshotPath).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== 'ENOENT') throw error;
        });
        if (existing && !existing.isFile()) return false;
        const source = await readRelationshipSidecar({
            ...input, expectedSymbolRegistryManifestHash: input.registry.manifestHash,
        });
        if (source.status !== 'ok' || source.manifestHash !== input.verification.manifestHash) return false;
        ({ edgeShards } = await encodePublicationEdges(
            source.records, source.manifest, file => source.analysisByFile.get(file)?.resolutionClaims,
        ));
    }
    const payload = await packNavigationSnapshotSections({ ...input, edgeShards });
    if (!payload || payload.length > MAX_SNAPSHOT_BYTES) return false;
    if (input.pack) {
        await input.pack.addChunks(QUERY_INDEX, payload.chunks);
        return true;
    }

    // Direct writers assemble a private publication from already written contributions.
    const current = await captureNavigationDirectoryWitness(resolvedNavRoot);
    if (!current || !input.initialWitness || !sameNavigationDirectoryWitness(input.initialWitness, current)) return false;
    const source = await NavigationPack.open(resolvedNavRoot);
    const writer = new NavigationPackWriter();
    try {
        for (const kind of ['symbols', 'relationships'] as const) {
            for (const key of source.keys(kind)) {
                const { length, hash } = source.extent(key);
                writer.retain(key, length, hash);
            }
        }
    } finally {
        await source.file.close();
    }
    await writer.addChunks(QUERY_INDEX, payload.chunks);
    await writer.publish(resolvedNavRoot, resolvedNavRoot, undefined, input.signal);
    return writeNavigationReceipt({
        ...input, symbolRegistryManifestHash: input.registry.manifestHash,
        relationshipManifestHash: input.verification.manifestHash,
    });
}

export async function writeNavigationReceipt(input: {
    navigationRoot: string;
    publicationId: string;
    normalizedRootPath: string;
    symbolRegistryManifestHash: string;
    relationshipManifestHash: string;
}): Promise<boolean> {
    const resolvedNavRoot = path.resolve(input.navigationRoot);
    const snapshotPath = resolveNavigationSnapshotPath(resolvedNavRoot, input.publicationId);
    if (!snapshotPath) return false;
    const finalWitness = await captureNavigationDirectoryWitness(resolvedNavRoot);
    if (!finalWitness) return false;
    const pack = await NavigationPack.open(resolvedNavRoot);
    let entry;
    try {
        entry = pack.index();
        if (!entry) return false;
    } finally {
        await pack.file.close();
    }
    const header: NavigationSnapshotHeader = {
        version: SATORI_NAVIGATION_SNAPSHOT_VERSION,
        publicationId: input.publicationId,
        normalizedRootPath: normalizeRootPath(input.normalizedRootPath),
        navigationRoot: resolvedNavRoot,
        symbolRegistryManifestHash: input.symbolRegistryManifestHash,
        relationshipManifestHash: input.relationshipManifestHash,
        payloadLength: entry.length,
        payloadSha256: entry.hash,
        files: [...finalWitness.files],
        witnesses: [...finalWitness.witnesses],
    };
    const headerBytes = Buffer.from(JSON.stringify(header), 'utf8');
    if (
        headerBytes.byteLength === 0
        || headerBytes.byteLength > MAX_SNAPSHOT_HEADER_BYTES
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
        for (const chunk of [prefix, headerBytes]) {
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
