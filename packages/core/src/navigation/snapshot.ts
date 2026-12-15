import { openSnapshotIndex, snapshotSymbols } from './snapshot-index';
import { packSnapshot, type EdgeShards } from './snapshot-writer';
import type {
    SnapshotPayloadWorkerRequest,
    SnapshotPayloadWorkerResponse,
} from './snapshot-payload-worker';
import { filterWorkerExecArgv, resolveWorkerScriptPath } from '../utils/worker-threads';
import { Worker } from 'node:worker_threads';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import v8 from 'node:v8';
import { SATORI_NAVIGATION_SNAPSHOT_VERSION } from '../runtime-contract';
import { recordBackgroundError, trackBackgroundTimer } from '../runtime/background-diagnostics';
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

/** Elapsed-time budget between event-loop yields while hashing a payload. */
const HASH_YIELD_BUDGET_MS = 6;
const HASH_SLICE_BYTES = 4 * 1024 * 1024;

/** SHA-256 fed in slices so hashing a multi-megabyte payload never stalls the event loop for its full duration. */
async function sha256Hex(buffer: Buffer): Promise<string> {
    const hash = crypto.createHash('sha256');
    let budgetStart = performance.now();
    for (let offset = 0; offset < buffer.byteLength; offset += HASH_SLICE_BYTES) {
        hash.update(buffer.subarray(offset, Math.min(buffer.byteLength, offset + HASH_SLICE_BYTES)));
        if (performance.now() - budgetStart >= HASH_YIELD_BUDGET_MS) {
            await yieldToEventLoop();
            budgetStart = performance.now();
        }
    }
    return hash.digest('hex');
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
 * Upper bound on joining worker termination after a terminal outcome.
 * `terminate()` on a healthy one-shot worker settles in milliseconds;
 * the bound only guards a worker stuck in uninterruptible native work,
 * whose (unref'd) thread is left to finish terminating in the background
 * rather than hanging the awaiting write/drain forever.
 */
const SNAPSHOT_PAYLOAD_WORKER_TERMINATE_TIMEOUT_MS = 5_000;

/**
 * Execution deadline for one payload-worker request: a worker that
 * neither responds, errors, nor exits within this bound is recorded as
 * timed out, terminated, and its outcome joined like any other terminal
 * signal, so a wedged worker can never hang the awaiting write forever.
 */
export const SNAPSHOT_PAYLOAD_WORKER_EXECUTION_TIMEOUT_MS = 60_000;

/**
 * Structural view of the one-shot payload worker used by the lifecycle
 * runner. `error` is a persistent listener: after the first error records
 * the outcome, later worker errors during termination are absorbed by it
 * instead of crashing the process as an unhandled `'error'` event.
 */
export type SnapshotPayloadWorkerLike = {
    once(event: 'message', listener: (message: SnapshotPayloadWorkerResponse) => void): unknown;
    on(event: 'error', listener: (error: Error) => void): unknown;
    once(event: 'exit', listener: (code: number) => void): unknown;
    off?(event: string, listener: (...args: never[]) => void): unknown;
    removeListener?(event: string, listener: (...args: never[]) => void): unknown;
    postMessage(message: SnapshotPayloadWorkerRequest): void;
    terminate(): Promise<number>;
};

type SnapshotPayloadWorkerOutcome =
    | { status: 'ok'; payload: Buffer }
    | { status: 'aborted' }
    | { status: 'error'; error: Error };

/**
 * Runs one request on a payload worker and settles exactly once from the
 * first terminal signal — a response message, a worker `error`, worker
 * `exit` (including a clean exit that never responded), the execution
 * deadline (`executionTimeoutMs`), or a synchronous `postMessage`
 * failure. Ownership returns only after the worker's actual
 * termination has been joined (bounded by `terminateTimeoutMs`; see
 * `SNAPSHOT_PAYLOAD_WORKER_TERMINATE_TIMEOUT_MS`), so no caller can race
 * a still-running worker into fallback packing, publishing, or drain.
 * A termination failure never masks the recorded outcome.
 */
export async function runSnapshotPayloadWorker(
    worker: SnapshotPayloadWorkerLike,
    input: SnapshotPayloadWorkerRequest,
    options: { terminateTimeoutMs?: number; executionTimeoutMs?: number; signal?: AbortSignal } = {},
): Promise<Buffer> {
    const terminateTimeoutMs = options.terminateTimeoutMs ?? SNAPSHOT_PAYLOAD_WORKER_TERMINATE_TIMEOUT_MS;
    const executionTimeoutMs = options.executionTimeoutMs ?? SNAPSHOT_PAYLOAD_WORKER_EXECUTION_TIMEOUT_MS;
    let outcome: SnapshotPayloadWorkerOutcome | undefined;
    let signalOutcome!: () => void;
    const outcomeRecorded = new Promise<void>((resolve) => { signalOutcome = resolve; });
    const recordOutcome = (next: SnapshotPayloadWorkerOutcome): void => {
        if (outcome !== undefined) return;
        outcome = next;
        signalOutcome();
    };
    worker.once('message', (message) => {
        if (message?.ok !== true || !(message.payload instanceof ArrayBuffer)) {
            recordOutcome({ status: 'error', error: new Error('snapshot payload worker returned an invalid response') });
            return;
        }
        recordOutcome({ status: 'ok', payload: Buffer.from(message.payload) });
    });
    // Persistent: a second worker 'error' during terminate() must be
    // absorbed, not thrown as an uncaught ERR_UNHANDLED_ERROR.
    const onWorkerError = (error: Error) => {
        recordOutcome({ status: 'error', error });
    };
    worker.on('error', onWorkerError);
    const onAbort = () => {
        recordOutcome({ status: 'aborted' });
    };
    const signal = options.signal;
    if (signal) {
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
    }
    let workerExited = false;
    worker.once('exit', (code) => {
        workerExited = true;
        recordOutcome({
            status: 'error',
            error: new Error(`snapshot payload worker exited with code ${code} before responding`),
        });
    });
    if (!signal?.aborted) {
        // An already-aborted runner never posts the request.
        try {
            worker.postMessage(input);
        } catch (error) {
            recordOutcome({ status: 'error', error: error instanceof Error ? error : new Error(String(error)) });
        }
    }
    let executionTimer: ReturnType<typeof setTimeout> | undefined;
    executionTimer = setTimeout(() => {
        recordOutcome({ status: 'error', error: new Error('snapshot payload worker timed out before responding') });
    }, executionTimeoutMs);
    const trackedExecutionTimer = trackBackgroundTimer(
        `navigation.snapshot.worker.execution:${input.publicationId}`,
        executionTimer,
    );
    try {
        await outcomeRecorded;
    } finally {
        trackedExecutionTimer.clear();
    }
    const termination = await terminateSnapshotPayloadWorker(
        worker,
        terminateTimeoutMs,
        `navigation.snapshot.worker.terminate:${input.publicationId}`,
    );
    if (termination !== 'terminated') {
        try {
            recordBackgroundError({
                source: 'navigation.snapshot.worker',
                key: input.publicationId,
                error: new Error(`snapshot payload worker termination ${termination} for publication ${input.publicationId}`),
                warnOnce: true,
                message: `[satori navigation snapshot] payload worker termination ${termination} for publication ${input.publicationId}`,
            });
        } catch (diagnosticError) {
            // Already recorded (and warned) by the sink; in strict mode the
            // recorder throws, but a termination failure must never mask the
            // recorded payload outcome (see the runner contract above).
            void diagnosticError;
        }
    }
    if (signal) signal.removeEventListener('abort', onAbort);
    const detachWorkerError = () => {
        (worker.off ?? worker.removeListener)?.call(worker, 'error', onWorkerError);
    };
    if (termination === 'terminated' || workerExited) {
        detachWorkerError();
    } else {
        // Termination timed out or failed and the worker has not exited:
        // keep absorbing late 'error' events until it actually exits, or
        // a late error would crash the process as ERR_UNHANDLED_ERROR.
        worker.once('exit', detachWorkerError);
    }
    const finalOutcome = outcome!;
    if (finalOutcome.status === 'ok') return finalOutcome.payload;
    if (finalOutcome.status === 'aborted') {
        throw new Error('snapshot payload worker aborted', { cause: 'aborted' });
    }
    throw finalOutcome.error;
}

async function terminateSnapshotPayloadWorker(
    worker: SnapshotPayloadWorkerLike,
    timeoutMs: number,
    label = 'navigation.snapshot.worker.terminate',
): Promise<'terminated' | 'failed' | 'timeout'> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), timeoutMs);
    });
    const trackedTimer = trackBackgroundTimer(label, timer!);
    const terminated = Promise.resolve()
        .then(() => worker.terminate())
        .then(() => 'terminated' as const, () => 'failed' as const);
    try {
        return await Promise.race([terminated, timedOut]);
    } finally {
        trackedTimer.clear();
    }
}

/**
 * Generates one snapshot payload on a one-shot worker thread that re-reads
 * the publication sidecars by path and manifest hash. Packing, corpus
 * building and `v8.serialize` all stay off the main thread; this thread
 * retains the witness checks, hashing and atomic rename. Throws when the
 * worker cannot be spawned or reports a failure so callers can fall back
 * to the chunked main-thread path.
 */
export async function generateNavigationSnapshotPayloadInWorker(input: {
    normalizedRootPath: string;
    publicationId: string;
    navigationRoot: string;
    symbolRegistryManifestHash: string;
    relationshipManifestHash: string;
    packed: boolean;
    signal?: AbortSignal;
}): Promise<Buffer> {
    const worker = new Worker(resolveWorkerScriptPath(__filename, 'snapshot-payload-worker'), {
        execArgv: filterWorkerExecArgv(),
    });
    // The write task awaiting this payload owns completion; the worker
    // itself must never keep the process alive.
    worker.unref();
    const { signal, ...request } = input;
    return await runSnapshotPayloadWorker(worker as unknown as SnapshotPayloadWorkerLike, request, { signal });
}

/** Lazy main-thread trio: built only if the worker fails (see `writeNavigationSnapshot`). */
export type NavigationSnapshotTrio = {
    registry: SnapshotRegistryOk;
    verification: SnapshotVerificationOk;
    adjacency: SnapshotAdjacencyOk;
};

/**
 * Worker payload first; chunked main-thread packing as the fallback when
 * spawning or running the worker fails. An abort (supersedence/eviction)
 * skips the fallback entirely — the publication is gone, so packing its
 * payload on the main thread would be wasted work. With `lazyTrio`, the
 * expensive trio (grouping/encoding/adjacency) is only built when the
 * worker actually failed. With `skipWorker` (shutdown drain), the
 * already-resident trio is packed directly, avoiding a slow sidecar
 * re-read when no interactive queries can arrive anymore.
 */
async function generateNavigationSnapshotPayload(input: {
    normalizedRootPath: string;
    publicationId: string;
    navigationRoot: string;
    signal?: AbortSignal;
    skipWorker?: boolean;
    packed?: boolean;
    lazyTrio?: () => Promise<NavigationSnapshotTrio & { edgeShards?: EdgeShards }>;
    edgeShards?: EdgeShards;
    registry: SnapshotRegistryOk;
    verification: SnapshotVerificationOk;
    adjacency?: SnapshotAdjacencyOk;
}): Promise<Buffer | null> {
    if (!input.skipWorker && !input.signal?.aborted) {
        try {
            return await generateNavigationSnapshotPayloadInWorker({
                normalizedRootPath: input.normalizedRootPath,
                publicationId: input.publicationId,
                navigationRoot: input.navigationRoot,
                symbolRegistryManifestHash: input.registry.manifestHash,
                relationshipManifestHash: input.verification.manifestHash,
                packed: input.packed ?? input.edgeShards !== undefined,
                signal: input.signal,
            });
        } catch (error) {
            if (input.signal?.aborted || (error as { cause?: unknown } | null)?.cause === 'aborted') return null;
            // Fall through to the chunked main-thread path below.
        }
    }
    try {
        let edgeShards = input.edgeShards;
        let { registry, verification, adjacency } = input;
        if (input.lazyTrio) {
            const trio = await input.lazyTrio();
            ({ registry, verification, adjacency } = trio);
            edgeShards = trio.edgeShards;
            // The fallback trio must agree with the hashes the caller
            // already validated before any worker was spawned.
            if (verification.manifestHash !== input.verification.manifestHash
                || verification.manifest.symbolRegistryManifestHash !== registry.manifestHash
                || adjacency.manifestHash !== verification.manifestHash
                || adjacency.manifest.symbolRegistryManifestHash !== registry.manifestHash) {
                return null;
            }
        }
        if (input.signal?.aborted) return null;
        if (!adjacency) return null;
        const wantPacked = input.packed ?? edgeShards !== undefined;
        if (!wantPacked) {
            return v8.serialize([registry, verification, adjacency]);
        }
        // Packed format is the indexed snapshot; without edge shards it
        // cannot be built, so an explicit packed request with no shards
        // (and no lazy trio supplying them) fails closed to null.
        if (!edgeShards) return null;
        return v8.serialize(await packSnapshot(registry, verification, adjacency, edgeShards));
    } catch (error) {
        if (!input.signal?.aborted) {
            warnSnapshotPersistenceOnce(input.publicationId, 'payload', error);
        }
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
    if (await sha256Hex(payloadSlice) !== header.payloadSha256) return null;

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
    signal?: AbortSignal;
    isCurrent?: () => boolean;
    skipWorker?: boolean;
    packed?: boolean;
    lazyTrio?: () => Promise<NavigationSnapshotTrio & { edgeShards?: EdgeShards }>;
    edgeShards?: EdgeShards;
    registry: SnapshotRegistryOk;
    verification: SnapshotVerificationOk;
    adjacency?: SnapshotAdjacencyOk;
}): Promise<boolean> {
    const resolvedNavRoot = path.resolve(input.navigationRoot);
    const snapshotPath = resolveNavigationSnapshotPath(resolvedNavRoot, input.publicationId);
    if (!snapshotPath) return false;
    // Cancellation and currency are re-checked after every async boundary
    // through publication below: an abort or supersedence landing at any
    // point — including between the last fsync/close and the rename —
    // must never publish. Returning false lets the `finally` close any
    // open handle and delete the temp file without touching snapshotPath.
    const isCancelled = () => input.signal?.aborted === true || (input.isCurrent !== undefined && !input.isCurrent());

    // Registry + verification hashes are always known up front (the
    // verification object is O(1) and already resident). Adjacency may be
    // deferred behind `lazyTrio` on the interactive path; when present it
    // is validated here, and the fallback trio is re-validated after
    // `lazyTrio()` resolves in `generateNavigationSnapshotPayload`.
    if (!input.adjacency && !input.lazyTrio) return false;
    if (
        !SYMBOL_MANIFEST_HASH_RE.test(input.registry.manifestHash)
        || !SHA256_HEX_RE.test(input.verification.manifestHash)
        || input.verification.manifest.symbolRegistryManifestHash !== input.registry.manifestHash
        || (input.adjacency && (
            input.verification.manifestHash !== input.adjacency.manifestHash
            || input.adjacency.manifest.symbolRegistryManifestHash !== input.registry.manifestHash
        ))
    ) {
        return false;
    }

    const finalWitness = await captureNavigationDirectoryWitness(resolvedNavRoot);
    if (!finalWitness || !sameNavigationDirectoryWitness(input.initialWitness, finalWitness)) {
        return false;
    }
    if (isCancelled()) return false;

    const payloadBytes = await generateNavigationSnapshotPayload(input);
    if (!payloadBytes) return false;
    if (isCancelled()) return false;
    // Payload generation (worker or chunked main thread) takes long enough
    // for the publication directory to change underneath it: never publish
    // a snapshot whose witness no longer matches the live directory.
    const witnessedAfterPack = await captureNavigationDirectoryWitness(resolvedNavRoot);
    if (!witnessedAfterPack || !sameNavigationDirectoryWitness(input.initialWitness, witnessedAfterPack)) {
        return false;
    }
    if (isCancelled()) return false;

    const payloadSha256 = await sha256Hex(payloadBytes);
    if (isCancelled()) return false;
    const header: NavigationSnapshotHeader = {
        version: SATORI_NAVIGATION_SNAPSHOT_VERSION,
        v8Version: process.versions.v8,
        publicationId: input.publicationId,
        normalizedRootPath: normalizeRootPath(input.normalizedRootPath),
        navigationRoot: resolvedNavRoot,
        symbolRegistryManifestHash: input.registry.manifestHash,
        relationshipManifestHash: input.verification.manifestHash,
        payloadLength: payloadBytes.byteLength,
        payloadSha256,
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
        if (isCancelled()) return false;
        handle = await fs.promises.open(
            tempPath,
            fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollow,
            0o600,
        );
        if (isCancelled()) return false;
        for (const chunk of [prefix, headerBytes, payloadBytes]) {
            let offset = 0;
            while (offset < chunk.byteLength) {
                if (isCancelled()) return false;
                const { bytesWritten } = await handle.write(chunk, offset, chunk.byteLength - offset);
                if (isCancelled()) return false;
                if (bytesWritten <= 0) return false;
                offset += bytesWritten;
            }
        }
        await handle.sync();
        if (isCancelled()) return false;
        await handle.close();
        handle = undefined;
        if (isCancelled()) return false;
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
