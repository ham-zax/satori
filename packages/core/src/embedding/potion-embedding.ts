import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
    Embedding,
    EmbeddingProviderError,
    type EmbeddingBatchPolicy,
    type EmbeddingIdentity,
    type EmbeddingVector,
} from './base-embedding';
import { POTION_DIMENSION, POTION_MODEL_ID } from '../runtime-contract';

export { POTION_DIMENSION, POTION_MODEL_ID };

export const POTION_SEMANTIC_VERSION = 'potion_semantics_v1';
export const POTION_RETAINED_TOKEN_LIMIT = 4096;
export const POTION_MAX_TIMEOUT_MS = 300_000;
const MAX_WORKER_FRAME_BYTES = 1_048_576;
const DEFAULT_REQUEST_TIMEOUT_MS = 5_000;
const DEFAULT_STARTUP_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_BATCH_ITEMS = 64;
const MAX_BATCH_ITEMS = 64;
const MAX_PENDING_ITEMS = 256;
const FOREGROUND_QUERY_RESERVE_ITEMS = 1;
const NORMALIZATION_TOLERANCE = 1e-5;
const POTION_STARTUP_SMOKE_TEXT = 'satori potion runtime conformance smoke';
// SIGKILL cannot be caught, but the parent still owns the wait for the child's
// exit. This bound only guards against a process stuck in uninterruptible
// sleep; the normal kill is observed within a few milliseconds.
const CHILD_EXIT_TIMEOUT_MS = 1_000;
const BINARY_FRAME_MAGIC_0 = 0x50; // 'P'
const BINARY_FRAME_MAGIC_1 = 0x54; // 'T'
const BINARY_FRAME_MAGIC_2 = 0x46; // 'F'
const BINARY_FRAME_MAGIC_3 = 0x31; // '1'
const BINARY_FRAME_HEADER_BYTES = 16;
const BINARY_FRAME_KIND_SINGLE = 1;
const BINARY_FRAME_KIND_BATCH = 2;
const MAX_BINARY_REQUEST_ID_BYTES = 256;
const MAX_BINARY_DIMENSION = 4096;
const EMPTY_BUFFER = Buffer.alloc(0);
const HOST_IS_LITTLE_ENDIAN = os.endianness() === 'LE';

export interface PotionEmbeddingConfig {
    helperPath: string;
    modelPath: string;
    requestTimeoutMs?: number;
    startupTimeoutMs?: number;
    maxBatchItems?: number;
    /**
     * Normal/background outstanding item capacity (defaults to 2x maxBatchItems).
     * One additional foreground query slot is reserved separately.
     */
    maxPendingItems?: number;
    /**
     * The worker process is released after this long without embedding
     * activity and restarted on the next request. 0 keeps it resident.
     */
    idleShutdownMs?: number;
}

// Semantic search needs Potion often, so it keeps a longer warm window than
// the reranker before its worker memory is returned to the OS.
const DEFAULT_IDLE_SHUTDOWN_MS = 5 * 60_000;

interface WorkerResponse {
    id?: unknown;
    ok?: unknown;
    retainedTokenCount?: unknown;
    vector?: unknown;
    items?: unknown;
    errorCode?: unknown;
    ready?: unknown;
    modelLoadedOnce?: unknown;
    retainedTokenLimit?: unknown;
    networkBlocked?: unknown;
    binaryF32Frames?: unknown;
}

interface PendingRequest {
    resolve: (response: WorkerResponse) => void;
    reject: (error: EmbeddingProviderError) => void;
    timeout: NodeJS.Timeout;
    itemCount: number;
}

// 'idle': the worker was released after inactivity; the next request restarts it.
type WorkerState = 'starting' | 'ready' | 'idle' | 'closing' | 'closed' | 'failed';

function providerError(options: {
    code: 'EMBEDDING_PROVIDER_ERROR' | 'EMBEDDING_PROVIDER_TIMEOUT' | 'EMBEDDING_PROVIDER_UNAVAILABLE' | 'EMBEDDING_PROVIDER_INVALID_REQUEST';
    message: string;
    retryable: boolean;
}): EmbeddingProviderError {
    return new EmbeddingProviderError({
        provider: 'Potion',
        code: options.code,
        message: options.message,
        retryable: options.retryable,
    });
}

function boundedPositiveInteger(
    value: number | undefined,
    fallback: number,
    maximum: number,
    name: string,
): number {
    const resolved = value ?? fallback;
    if (!Number.isSafeInteger(resolved) || resolved <= 0 || resolved > maximum) {
        throw new Error(`${name} must be a positive safe integer no greater than ${maximum}.`);
    }
    return resolved;
}

function serializeBatchRequest(
    id: string,
    texts: readonly string[],
    binaryF32 = false,
): string {
    return `${JSON.stringify(binaryF32
        ? { op: 'encode_batch', id, texts, format: 'f32_le' }
        : { op: 'encode_batch', id, texts })}\n`;
}

function classifyNativePotionError(response: WorkerResponse): EmbeddingProviderError | null {
    if (response.ok === true) return null;
    const nativeCode = typeof response.errorCode === 'string'
        ? response.errorCode
        : 'UNCLASSIFIED_NATIVE_ERROR';
    const invalidInput = new Set([
        'EMPTY_INPUT',
        'ALL_UNKNOWN_INPUT',
        'OVERSIZED_INPUT',
        'FRAME_TOO_LARGE',
        'INVALID_FRAME',
    ]).has(nativeCode);
    return providerError({
        code: invalidInput
            ? 'EMBEDDING_PROVIDER_INVALID_REQUEST'
            : 'EMBEDDING_PROVIDER_ERROR',
        retryable: false,
        message: `Potion embedding request was rejected (${nativeCode}).`,
    });
}

async function sha256File(filePath: string): Promise<string> {
    const digest = crypto.createHash('sha256');
    await new Promise<void>((resolve, reject) => {
        const input = fs.createReadStream(filePath);
        input.on('data', (chunk) => digest.update(chunk));
        input.once('error', reject);
        input.once('end', resolve);
    });
    return digest.digest('hex');
}

// Installation owns the managed model cache and repairs it on rerun.
const POTION_RESTORE_HINT = 'Rerun `npx -y @satori-code/cli@latest install` to restore it.';

async function assertFileDigest(filePath: string, expected: string, label: string): Promise<void> {
    let actual: string;
    try {
        actual = await sha256File(filePath);
    } catch {
        throw providerError({
            code: 'EMBEDDING_PROVIDER_UNAVAILABLE',
            retryable: false,
            message: `Pinned Potion ${label} is unavailable. ${POTION_RESTORE_HINT}`,
        });
    }
    if (actual !== expected) {
        throw providerError({
            code: 'EMBEDDING_PROVIDER_UNAVAILABLE',
            retryable: false,
            message: `Pinned Potion ${label} failed checksum verification. ${POTION_RESTORE_HINT}`,
        });
    }
}

/**
 * Repair the owner execute bit on a pinned artifact after exact byte
 * verification. Installation/preflight is the single owner of this integrity
 * repair; runtime startup never attempts it. The repair is limited to the
 * owner execute bit; group and world modes are never widened.
 */
export async function restoreVerifiedOwnerExecutableBit(input: {
    filePath: string;
    expectedSha256: string;
    label: string;
}): Promise<void> {
    let stats: fs.Stats;
    try {
        stats = await fs.promises.lstat(input.filePath);
    } catch {
        throw providerError({
            code: 'EMBEDDING_PROVIDER_UNAVAILABLE',
            retryable: false,
            message: `Pinned Potion ${input.label} is unavailable.`,
        });
    }
    if (stats.isSymbolicLink() || !stats.isFile()) {
        throw providerError({
            code: 'EMBEDDING_PROVIDER_UNAVAILABLE',
            retryable: false,
            message: `Pinned Potion ${input.label} must be a regular file.`,
        });
    }
    await assertFileDigest(input.filePath, input.expectedSha256, input.label);
    if ((stats.mode & 0o100) === 0) {
        try {
            await fs.promises.chmod(input.filePath, stats.mode | 0o100);
        } catch {
            throw providerError({
                code: 'EMBEDDING_PROVIDER_UNAVAILABLE',
                retryable: false,
                message: `Failed to set executable mode on pinned Potion ${input.label}.`,
            });
        }
    }
    try {
        await fs.promises.access(input.filePath, fs.constants.X_OK);
    } catch {
        throw providerError({
            code: 'EMBEDDING_PROVIDER_UNAVAILABLE',
            retryable: false,
            message: `Pinned Potion ${input.label} is not executable.`,
        });
    }
}

/**
 * Structurally validate the pinned Potion runtime closure at startup - without
 * re-hashing. Byte integrity is owned by install/preflight (pinned manifest and
 * artifact closure); PotionEmbedding.create() proves execution through the
 * readiness contract and a capability smoke embedding.
 */
export async function verifyPinnedPotionArtifacts(config: {
    helperPath: string;
    modelPath: string;
}): Promise<void> {
    if (process.platform !== 'linux' || (process.arch !== 'x64' && process.arch !== 'arm64')) {
        throw providerError({
            code: 'EMBEDDING_PROVIDER_UNAVAILABLE',
            retryable: false,
            message: 'The Potion helper supports Linux x64 and Linux arm64 only.',
        });
    }
    if (!path.isAbsolute(config.helperPath) || !path.isAbsolute(config.modelPath)) {
        throw providerError({
            code: 'EMBEDDING_PROVIDER_INVALID_REQUEST',
            retryable: false,
            message: 'Potion helper and model paths must be absolute.',
        });
    }
    let helperStats: fs.Stats;
    try {
        helperStats = await fs.promises.lstat(config.helperPath);
    } catch {
        throw providerError({
            code: 'EMBEDDING_PROVIDER_UNAVAILABLE',
            retryable: false,
            message: 'Pinned Potion helper is unavailable.',
        });
    }
    if (helperStats.isSymbolicLink() || !helperStats.isFile()) {
        throw providerError({
            code: 'EMBEDDING_PROVIDER_UNAVAILABLE',
            retryable: false,
            message: 'Pinned Potion helper must be a regular file.',
        });
    }
    try {
        await fs.promises.access(config.helperPath, fs.constants.X_OK);
    } catch {
        throw providerError({
            code: 'EMBEDDING_PROVIDER_UNAVAILABLE',
            retryable: false,
            message: 'Pinned Potion helper is not executable.',
        });
    }
    const requiredModelFiles = [
        { path: path.join(config.modelPath, 'model.safetensors'), label: 'model' },
        { path: path.join(config.modelPath, 'tokenizer.json'), label: 'tokenizer' },
        { path: path.join(config.modelPath, 'config.json'), label: 'configuration' },
    ];
    for (const item of requiredModelFiles) {
        let stats: fs.Stats;
        try {
            stats = await fs.promises.lstat(item.path);
        } catch {
            throw providerError({
                code: 'EMBEDDING_PROVIDER_UNAVAILABLE',
                retryable: false,
                message: `Pinned Potion ${item.label} is unavailable.`,
            });
        }
        if (stats.isSymbolicLink() || !stats.isFile()) {
            throw providerError({
                code: 'EMBEDDING_PROVIDER_UNAVAILABLE',
                retryable: false,
                message: `Pinned Potion ${item.label} must be a regular file.`,
            });
        }
    }
}

export class PotionEmbedding extends Embedding {
    protected maxTokens = POTION_RETAINED_TOKEN_LIMIT;
    private readonly helperPath: string;
    private readonly modelPath: string;
    private readonly requestTimeoutMs: number;
    private readonly startupTimeoutMs: number;
    private readonly maxBatchItems: number;
    private readonly maxPendingItems: number;
    private readonly idleShutdownMs: number;
    private idleShutdownTimer: ReturnType<typeof setTimeout> | null = null;
    private idleRelease: Promise<void> | null = null;
    private restart: Promise<void> | null = null;
    private readonly pending = new Map<string, PendingRequest>();
    private pendingItemsCount = 0;
    private activeOperations = 0;
    private child: ChildProcessWithoutNullStreams | null = null;
    private state: WorkerState = 'starting';
    private binaryF32Frames = false;
    private stdoutBuffer: Buffer = EMPTY_BUFFER;
    /**
     * Scan state of the frame at the start of stdoutBuffer. A reply larger than
     * one pipe read arrives in several chunks, and each chunk resumes the scan
     * instead of rescanning the frame from its first byte.
     */
    private frameScan = { index: 0, depth: 0, inString: false, escaped: false };
    private lastHelperOutputAt = 0;
    private requestSequence = 0;
    private startupPromise: Promise<void> | null = null;
    private closePromise: Promise<void> | null = null;
    private resolveStartup: (() => void) | null = null;
    private rejectStartup: ((error: EmbeddingProviderError) => void) | null = null;

    private constructor(config: Readonly<PotionEmbeddingConfig>) {
        super();
        this.helperPath = config.helperPath;
        this.modelPath = config.modelPath;
        this.requestTimeoutMs = boundedPositiveInteger(
            config.requestTimeoutMs,
            DEFAULT_REQUEST_TIMEOUT_MS,
            POTION_MAX_TIMEOUT_MS,
            'Potion request timeout',
        );
        this.startupTimeoutMs = boundedPositiveInteger(
            config.startupTimeoutMs,
            DEFAULT_STARTUP_TIMEOUT_MS,
            POTION_MAX_TIMEOUT_MS,
            'Potion startup timeout',
        );
        this.maxBatchItems = boundedPositiveInteger(
            config.maxBatchItems,
            DEFAULT_MAX_BATCH_ITEMS,
            MAX_BATCH_ITEMS,
            'Potion maximum batch size',
        );
        this.maxPendingItems = boundedPositiveInteger(
            config.maxPendingItems,
            2 * this.maxBatchItems,
            MAX_PENDING_ITEMS,
            'Potion worker pending capacity',
        );
        if (this.maxPendingItems < this.maxBatchItems) {
            throw new Error('Potion worker pending capacity must be no smaller than the maximum batch size.');
        }
        this.idleShutdownMs = Math.max(0, config.idleShutdownMs ?? DEFAULT_IDLE_SHUTDOWN_MS);
    }

    private clearIdleShutdown(): void {
        if (this.idleShutdownTimer) clearTimeout(this.idleShutdownTimer);
        this.idleShutdownTimer = null;
    }

    private scheduleIdleShutdown(): void {
        this.clearIdleShutdown();
        if (this.idleShutdownMs <= 0 || this.state !== 'ready' || this.activeOperations > 0 || this.pending.size > 0) return;
        this.idleShutdownTimer = setTimeout(() => {
            this.idleShutdownTimer = null;
            // Background idle release has no caller to propagate to; surface
            // teardown failures instead of leaking an unhandled rejection.
            void this.releaseIdleWorker().catch((error: unknown) => {
                console.warn(`[Potion] Idle worker release failed: ${error instanceof Error ? error.message : String(error)}`);
            });
        }, this.idleShutdownMs);
        this.idleShutdownTimer.unref?.();
    }

    public override async releaseIdleWorker(): Promise<void> {
        const child = this.child;
        if (this.state === 'ready' && this.activeOperations === 0 && this.pending.size === 0 && child) {
            this.clearIdleShutdown();
            this.child = null;
            this.state = 'idle';
            this.stdoutBuffer = Buffer.alloc(0);
            this.frameScan = { index: 0, depth: 0, inString: false, escaped: false };
            this.idleRelease = this.stopChild(child, true).then(
                () => {
                    this.idleRelease = null;
                },
                (error) => {
                    // stopChild could not confirm the helper exited (e.g. it
                    // is stuck in uninterruptible sleep). Retain ownership of
                    // the child and the rejected release: clearing either
                    // would let close() report closed over a live helper and
                    // let a restart spawn a second helper while the first is
                    // unaccounted for. A later actual exit confirms teardown
                    // and clears the retained failure.
                    if (this.child === null) this.child = child;
                    child.once('exit', () => {
                        if (this.child !== child) return;
                        this.child = null;
                        this.idleRelease = null;
                    });
                    throw error;
                },
            );
        }
        await this.idleRelease;
    }

    /** Resolves true once the child exited, false when the bounded wait expired. */
    private waitForChildExit(child: ChildProcessWithoutNullStreams, timeoutMs: number): Promise<boolean> {
        if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
        return new Promise<boolean>((resolve) => {
            let timer: NodeJS.Timeout;
            const onExit = (): void => {
                clearTimeout(timer);
                resolve(true);
            };
            timer = setTimeout(() => {
                child.off('exit', onExit);
                resolve(false);
            }, timeoutMs);
            child.once('exit', onExit);
        });
    }

    private async stopChild(child: ChildProcessWithoutNullStreams, requestShutdown: boolean): Promise<void> {
        if (requestShutdown) {
            const shutdownFrame = `${JSON.stringify({
                op: 'shutdown',
                id: `potion-${++this.requestSequence}`,
            })}\n`;
            child.stdin.end(shutdownFrame);
            if (await this.waitForChildExit(child, Math.min(this.requestTimeoutMs, CHILD_EXIT_TIMEOUT_MS))) return;
        }
        child.kill('SIGKILL');
        // A clean close must mean the helper is gone, not merely signalled:
        // the mutation worker exits right after this and a surviving helper
        // would keep the worker's process group alive. If the bounded wait
        // expires (e.g. an uninterruptible child), teardown fails loudly:
        // callers must not observe a successful close over a live helper.
        // The child's exit handler still finishes closure if it exits later.
        if (!await this.waitForChildExit(child, CHILD_EXIT_TIMEOUT_MS)) {
            throw new Error(
                `[Potion] Worker ${child.pid ?? 'unknown'} did not exit within ${CHILD_EXIT_TIMEOUT_MS}ms of SIGKILL; teardown cannot be reported complete.`,
            );
        }
    }

    private async ensureStarted(): Promise<void> {
        this.clearIdleShutdown();
        if (this.restart) {
            await this.restart;
            return;
        }
        if (this.state !== 'idle') return;
        this.restart = (async () => {
            await this.idleRelease;
            if (this.state !== 'idle') return;
            this.state = 'starting';
            this.startupPromise = null;
            await this.start();
        })().finally(() => {
            this.restart = null;
        });
        await this.restart;
    }

    private nextRequestId(): string {
        this.requestSequence += 1;
        return `potion-${this.requestSequence}`;
    }

    static async create(
        config: Readonly<PotionEmbeddingConfig>,
    ): Promise<PotionEmbedding> {
        await verifyPinnedPotionArtifacts(config);
        const embedding = new PotionEmbedding(config);
        try {
            await embedding.start();
            // Capability smokes: installation-integrity ownership lives in
            // install/preflight; startup proves the worker executes, loads the
            // model, and returns a valid normalized embedding.
            await embedding.embedDocuments([POTION_STARTUP_SMOKE_TEXT]);
            return embedding;
        } catch (error) {
            await embedding.close();
            throw error;
        }
    }

    private async start(): Promise<void> {
        if (this.startupPromise) return this.startupPromise;
        this.startupPromise = new Promise<void>((resolve, reject) => {
            this.resolveStartup = resolve;
            this.rejectStartup = reject;
        });

        let child: ChildProcessWithoutNullStreams;
        try {
            child = spawn(
                this.helperPath,
                ['worker', this.modelPath, '--block-network'],
                { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
            );
        } catch {
            this.failWorker(providerError({
                code: 'EMBEDDING_PROVIDER_UNAVAILABLE',
                retryable: false,
                message: 'Potion worker could not be started.',
            }));
            return this.startupPromise;
        }
        this.child = child;
        // A worker released for idleness may still flush or exit; only the
        // current child can affect provider state.
        child.stdout.on('data', (chunk: Buffer) => {
            if (this.child === child) this.handleStdout(chunk);
        });
        // Consume native diagnostics so the pipe cannot block. Their content is
        // intentionally neither retained nor copied into public errors.
        child.stderr.on('data', () => undefined);
        child.stdin.on('error', () => undefined);
        child.once('error', () => this.child === child && this.failWorker(providerError({
            code: 'EMBEDDING_PROVIDER_UNAVAILABLE',
            retryable: false,
            message: 'Potion worker failed.',
        })));
        child.once('exit', () => {
            if (this.child !== child) return;
            if (this.state === 'closing' || this.state === 'closed') {
                this.finishClosed();
                return;
            }
            if (this.state === 'idle') {
                // The retained child of a failed idle release exited late:
                // teardown is now confirmed, so the failure clears and a
                // restart may spawn its replacement.
                this.child = null;
                this.idleRelease = null;
                return;
            }
            this.failWorker(providerError({
                code: 'EMBEDDING_PROVIDER_UNAVAILABLE',
                retryable: true,
                message: 'Potion worker exited.',
            }));
        });

        const startupTimer = setTimeout(() => {
            // As with request expiry, synchronous parent work can leave an
            // already-written ready frame waiting behind expired timers.
            setImmediate(() => {
                if (this.child !== child || this.state !== 'starting') return;
                this.failWorker(providerError({
                    code: 'EMBEDDING_PROVIDER_TIMEOUT',
                    retryable: true,
                    message: 'Potion worker readiness timed out.',
                }));
            });
        }, this.startupTimeoutMs);
        this.startupPromise.finally(() => clearTimeout(startupTimer)).catch(() => undefined);
        return this.startupPromise;
    }

    private handleStdout(chunk: Buffer): void {
        // 'idle' is included for the retained child of a failed idle release:
        // a helper being torn down must not drive provider state.
        if (this.state === 'idle' || this.state === 'closing' || this.state === 'closed' || this.state === 'failed') return;
        this.lastHelperOutputAt = Date.now();
        this.stdoutBuffer = this.stdoutBuffer.length === 0 ? chunk : Buffer.concat([this.stdoutBuffer, chunk]);
        while (true) {
            const scan = this.frameScan;
            if (scan.index === 0) {
                let leadingWhitespace = 0;
                while (
                    leadingWhitespace < this.stdoutBuffer.length
                    && this.stdoutBuffer[leadingWhitespace] <= 0x20
                ) {
                    leadingWhitespace += 1;
                }
                if (leadingWhitespace > 0) {
                    this.stdoutBuffer = leadingWhitespace === this.stdoutBuffer.length
                        ? EMPTY_BUFFER
                        : this.stdoutBuffer.subarray(leadingWhitespace);
                }
                if (this.stdoutBuffer.length === 0) return;

                if (this.stdoutBuffer[0] === BINARY_FRAME_MAGIC_0) {
                    const available = this.stdoutBuffer.length;
                    if (
                        (available >= 2 && this.stdoutBuffer[1] !== BINARY_FRAME_MAGIC_1)
                        || (available >= 3 && this.stdoutBuffer[2] !== BINARY_FRAME_MAGIC_2)
                        || (available >= 4 && this.stdoutBuffer[3] !== BINARY_FRAME_MAGIC_3)
                    ) {
                        this.failWorker(providerError({
                            code: 'EMBEDDING_PROVIDER_ERROR',
                            retryable: false,
                            message: 'Potion worker returned an invalid frame.',
                        }));
                        return;
                    }
                    if (available < BINARY_FRAME_HEADER_BYTES) return;
                    if (this.state === 'starting') {
                        this.failWorker(providerError({
                            code: 'EMBEDDING_PROVIDER_ERROR',
                            retryable: false,
                            message: 'Potion worker readiness contract did not match.',
                        }));
                        return;
                    }
                    const kind = this.stdoutBuffer[4]!;
                    const reserved = this.stdoutBuffer[5]!;
                    const idLen = this.stdoutBuffer.readUInt16LE(6);
                    const count = this.stdoutBuffer.readUInt32LE(8);
                    const dim = this.stdoutBuffer.readUInt32LE(12);
                    const validKind = (kind === BINARY_FRAME_KIND_SINGLE && count === 1)
                        || (kind === BINARY_FRAME_KIND_BATCH && count >= 1 && count <= MAX_BATCH_ITEMS);
                    if (
                        reserved !== 0
                        || !validKind
                        || idLen === 0
                        || idLen > MAX_BINARY_REQUEST_ID_BYTES
                        || dim === 0
                        || dim > MAX_BINARY_DIMENSION
                    ) {
                        this.failWorker(providerError({
                            code: 'EMBEDDING_PROVIDER_ERROR',
                            retryable: false,
                            message: 'Potion worker returned an invalid frame.',
                        }));
                        return;
                    }
                    const totalBytes = BINARY_FRAME_HEADER_BYTES + count * 4 + count * dim * 4 + idLen;
                    if (totalBytes > MAX_WORKER_FRAME_BYTES) {
                        this.failWorker(providerError({
                            code: 'EMBEDDING_PROVIDER_ERROR',
                            retryable: false,
                            message: 'Potion worker returned an oversized frame.',
                        }));
                        return;
                    }
                    if (available < totalBytes) return;
                    const frame = this.stdoutBuffer.subarray(0, totalBytes);
                    this.stdoutBuffer = totalBytes === available
                        ? EMPTY_BUFFER
                        : this.stdoutBuffer.subarray(totalBytes);
                    this.handleBinaryFrame(frame, kind, idLen, count, dim);
                    if (this.isTerminal()) return;
                    continue;
                }

                if (this.stdoutBuffer[0] !== 0x7b) {
                    this.failWorker(providerError({
                        code: 'EMBEDDING_PROVIDER_ERROR',
                        retryable: false,
                        message: 'Potion worker returned an invalid frame.',
                    }));
                    return;
                }
            }

            let { depth, inString, escaped } = scan;
            let frameEnd = -1;
            let index = scan.index;
            for (; index < this.stdoutBuffer.length; index += 1) {
                const byte = this.stdoutBuffer[index];
                if (inString) {
                    if (escaped) {
                        escaped = false;
                    } else if (byte === 0x5c) {
                        escaped = true;
                    } else if (byte === 0x22) {
                        inString = false;
                    }
                    continue;
                }
                if (byte === 0x22) {
                    inString = true;
                } else if (byte === 0x7b || byte === 0x5b) {
                    depth += 1;
                } else if (byte === 0x7d || byte === 0x5d) {
                    depth -= 1;
                    if (depth === 0) {
                        frameEnd = index + 1;
                        break;
                    }
                    if (depth < 0) break;
                }
            }
            if (frameEnd < 0) {
                this.frameScan = { index, depth, inString, escaped };
                if (this.stdoutBuffer.length > MAX_WORKER_FRAME_BYTES) {
                    this.failWorker(providerError({
                        code: 'EMBEDDING_PROVIDER_ERROR',
                        retryable: false,
                        message: 'Potion worker returned an oversized frame.',
                    }));
                }
                return;
            }
            const frame = this.stdoutBuffer.subarray(0, frameEnd);
            this.stdoutBuffer = frameEnd === this.stdoutBuffer.length
                ? EMPTY_BUFFER
                : this.stdoutBuffer.subarray(frameEnd);
            this.frameScan = { index: 0, depth: 0, inString: false, escaped: false };
            if (frame.length > MAX_WORKER_FRAME_BYTES) {
                this.failWorker(providerError({
                    code: 'EMBEDDING_PROVIDER_ERROR',
                    retryable: false,
                    message: 'Potion worker returned an oversized frame.',
                }));
                return;
            }
            this.handleFrame(frame);
            if (this.isTerminal()) return;
        }
    }

    private handleBinaryFrame(
        frame: Buffer,
        kind: number,
        idLen: number,
        count: number,
        dim: number,
    ): void {
        const countsOffset = BINARY_FRAME_HEADER_BYTES;
        const vectorsOffset = countsOffset + count * 4;
        const idOffset = vectorsOffset + count * dim * 4;
        const id = frame.toString('utf8', idOffset, idOffset + idLen);
        const alignedF32 = HOST_IS_LITTLE_ENDIAN && ((frame.byteOffset + vectorsOffset) & 3) === 0
            ? new Float32Array(frame.buffer, frame.byteOffset + vectorsOffset, count * dim)
            : null;

        const decodeVector = (itemIndex: number): number[] => {
            const vector = new Array<number>(dim);
            if (alignedF32) {
                const base = itemIndex * dim;
                for (let d = 0; d < dim; d += 1) {
                    vector[d] = alignedF32[base + d]!;
                }
            } else {
                const baseByte = vectorsOffset + itemIndex * dim * 4;
                for (let d = 0; d < dim; d += 1) {
                    vector[d] = frame.readFloatLE(baseByte + d * 4);
                }
            }
            return vector;
        };

        if (kind === BINARY_FRAME_KIND_SINGLE) {
            this.handleResponse({
                id,
                ok: true,
                retainedTokenCount: frame.readUInt32LE(countsOffset),
                vector: decodeVector(0),
            });
            return;
        }

        const items = new Array<{ retainedTokenCount: number; vector: number[] }>(count);
        for (let i = 0; i < count; i += 1) {
            items[i] = {
                retainedTokenCount: frame.readUInt32LE(countsOffset + i * 4),
                vector: decodeVector(i),
            };
        }
        this.handleResponse({ id, ok: true, items });
    }

    private isTerminal(): boolean {
        return this.state === 'closed' || this.state === 'failed';
    }

    private handleFrame(frame: Buffer): void {
        let response: WorkerResponse;
        try {
            response = JSON.parse(frame.toString('utf8')) as WorkerResponse;
        } catch {
            this.failWorker(providerError({
                code: 'EMBEDDING_PROVIDER_ERROR',
                retryable: false,
                message: 'Potion worker returned an invalid frame.',
            }));
            return;
        }
        if (this.state === 'starting') {
            if (
                response.ready !== true
                || response.modelLoadedOnce !== true
                || response.retainedTokenLimit !== POTION_RETAINED_TOKEN_LIMIT
                || response.networkBlocked !== true
            ) {
                this.failWorker(providerError({
                    code: 'EMBEDDING_PROVIDER_ERROR',
                    retryable: false,
                    message: 'Potion worker readiness contract did not match.',
                }));
                return;
            }
            this.binaryF32Frames = response.binaryF32Frames === true;
            this.state = 'ready';
            this.resolveStartup?.();
            this.resolveStartup = null;
            this.rejectStartup = null;
            return;
        }
        this.handleResponse(response);
    }

    private handleResponse(response: WorkerResponse): void {
        if (!response || typeof response !== 'object') {
            this.failWorker(providerError({
                code: 'EMBEDDING_PROVIDER_ERROR',
                retryable: false,
                message: 'Potion worker returned a malformed response.',
            }));
            return;
        }
        if (typeof response.id !== 'string') {
            this.failWorker(providerError({
                code: 'EMBEDDING_PROVIDER_ERROR',
                retryable: false,
                message: 'Potion worker response omitted its request identity.',
            }));
            return;
        }
        const pending = this.pending.get(response.id);
        if (!pending) {
            this.failWorker(providerError({
                code: 'EMBEDDING_PROVIDER_ERROR',
                retryable: false,
                message: 'Potion worker returned an unknown request identity.',
            }));
            return;
        }
        this.pending.delete(response.id);
        this.pendingItemsCount = Math.max(0, this.pendingItemsCount - pending.itemCount);
        clearTimeout(pending.timeout);
        pending.resolve(response);
        if (this.pending.size === 0) this.scheduleIdleShutdown();
    }

    /**
     * A request times out only when the helper has been silent for the whole
     * limit. After synchronous work blocks this thread past the limit (the
     * synchronizer scan runs for about 16 s on LibreOffice), Node runs expired
     * timers before it reads helper output that is already in the pipe, and one
     * poll phase reads at most one pipe buffer of a larger reply. The decision
     * therefore waits for the next poll phase, and any output it delivered
     * restarts the timer for the rest of the silence window.
     */
    private expireRequest(id: string): void {
        setImmediate(() => {
            const pending = this.pending.get(id);
            if (!pending) return;
            const silentMs = Date.now() - this.lastHelperOutputAt;
            if (silentMs < this.requestTimeoutMs) {
                pending.timeout = setTimeout(() => this.expireRequest(id), this.requestTimeoutMs - silentMs);
                return;
            }
            this.failWorker(providerError({
                code: 'EMBEDDING_PROVIDER_TIMEOUT',
                retryable: true,
                message: 'Potion embedding request timed out.',
            }));
        });
    }

    private failWorker(error: EmbeddingProviderError): void {
        if (this.state === 'failed' || this.state === 'closed') return;
        this.state = 'failed';
        this.rejectStartup?.(error);
        this.resolveStartup = null;
        this.rejectStartup = null;
        this.pendingItemsCount = 0;
        for (const pending of this.pending.values()) {
            clearTimeout(pending.timeout);
            pending.reject(error);
        }
        this.pending.clear();
        this.child?.kill('SIGKILL');
    }

    private finishClosed(): void {
        this.state = 'closed';
        this.child = null;
        this.stdoutBuffer = Buffer.alloc(0);
        this.frameScan = { index: 0, depth: 0, inString: false, escaped: false };
        this.pendingItemsCount = 0;
    }

    private request(role: 'query' | 'document', text: string): Promise<WorkerResponse> {
        if (this.state !== 'ready' || !this.child) {
            return Promise.reject(providerError({
                code: 'EMBEDDING_PROVIDER_UNAVAILABLE',
                retryable: false,
                message: 'Potion worker is not available.',
            }));
        }
        const itemCount = 1;
        const capacityLimit = role === 'query'
            ? this.maxPendingItems + FOREGROUND_QUERY_RESERVE_ITEMS
            : this.maxPendingItems;
        if (this.pendingItemsCount + itemCount > capacityLimit) {
            return Promise.reject(providerError({
                code: 'EMBEDDING_PROVIDER_INVALID_REQUEST',
                retryable: false,
                message: 'Potion worker queue is full.',
            }));
        }
        const id = this.nextRequestId();
        const frame = `${JSON.stringify(this.binaryF32Frames
            ? { op: 'encode', id, role, text, format: 'f32_le' }
            : { op: 'encode', id, role, text })}\n`;
        if (Buffer.byteLength(frame) > MAX_WORKER_FRAME_BYTES) {
            return Promise.reject(providerError({
                code: 'EMBEDDING_PROVIDER_INVALID_REQUEST',
                retryable: false,
                message: 'Potion embedding input exceeds the bounded worker frame.',
            }));
        }
        this.clearIdleShutdown();
        this.pendingItemsCount += itemCount;
        const response = new Promise<WorkerResponse>((resolve, reject) => {
            const timeout = setTimeout(() => this.expireRequest(id), this.requestTimeoutMs);
            this.pending.set(id, { resolve, reject, timeout, itemCount });
        });
        this.child.stdin.write(frame, (error) => {
            if (error) {
                this.failWorker(providerError({
                    code: 'EMBEDDING_PROVIDER_UNAVAILABLE',
                    retryable: true,
                    message: 'Potion worker request could not be delivered.',
                }));
            }
        });
        return response;
    }

    private requestBatchFrame(id: string, frame: string, itemCount: number): Promise<WorkerResponse> {
        if (this.state !== 'ready' || !this.child) {
            return Promise.reject(providerError({
                code: 'EMBEDDING_PROVIDER_UNAVAILABLE',
                retryable: false,
                message: 'Potion worker is not available.',
            }));
        }
        if (this.pendingItemsCount + itemCount > this.maxPendingItems) {
            return Promise.reject(providerError({
                code: 'EMBEDDING_PROVIDER_INVALID_REQUEST',
                retryable: false,
                message: 'Potion worker queue is full.',
            }));
        }
        if (Buffer.byteLength(frame, 'utf8') > MAX_WORKER_FRAME_BYTES) {
            return Promise.reject(providerError({
                code: 'EMBEDDING_PROVIDER_INVALID_REQUEST',
                retryable: false,
                message: 'Potion embedding input exceeds the bounded worker frame.',
            }));
        }
        this.clearIdleShutdown();
        this.pendingItemsCount += itemCount;
        const response = new Promise<WorkerResponse>((resolve, reject) => {
            const timeout = setTimeout(() => this.expireRequest(id), this.requestTimeoutMs);
            this.pending.set(id, { resolve, reject, timeout, itemCount });
        });
        this.child.stdin.write(frame, (error) => {
            if (error) {
                this.failWorker(providerError({
                    code: 'EMBEDDING_PROVIDER_UNAVAILABLE',
                    retryable: true,
                    message: 'Potion worker request could not be delivered.',
                }));
            }
        });
        return response;
    }

    private validateItem(item: unknown): EmbeddingVector {
        if (!item || typeof item !== 'object') {
            throw providerError({
                code: 'EMBEDDING_PROVIDER_ERROR',
                retryable: false,
                message: 'Potion worker returned an invalid embedding item.',
            });
        }
        const record = item as { retainedTokenCount?: unknown; vector?: unknown };
        if (
            !Number.isSafeInteger(record.retainedTokenCount)
            || (record.retainedTokenCount as number) <= 0
            || (record.retainedTokenCount as number) > POTION_RETAINED_TOKEN_LIMIT
            || !Array.isArray(record.vector)
            || record.vector.length !== POTION_DIMENSION
        ) {
            throw providerError({
                code: 'EMBEDDING_PROVIDER_ERROR',
                retryable: false,
                message: 'Potion worker returned an invalid embedding.',
            });
        }
        const vector = record.vector as number[];
        let squaredNorm = 0;
        for (let index = 0; index < POTION_DIMENSION; index += 1) {
            const value = vector[index];
            if (typeof value !== 'number' || !Number.isFinite(value)) {
                throw providerError({
                    code: 'EMBEDDING_PROVIDER_ERROR',
                    retryable: false,
                    message: 'Potion worker returned an invalid embedding.',
                });
            }
            squaredNorm += value * value;
        }
        const norm = Math.sqrt(squaredNorm);
        if (!Number.isFinite(norm) || norm <= Number.EPSILON) {
            throw providerError({
                code: 'EMBEDDING_PROVIDER_ERROR',
                retryable: false,
                message: 'Potion worker returned a zero-norm or non-finite embedding.',
            });
        }
        if (Math.abs(norm - 1) > NORMALIZATION_TOLERANCE) {
            throw providerError({
                code: 'EMBEDDING_PROVIDER_ERROR',
                retryable: false,
                message: 'Potion worker returned an unnormalized embedding.',
            });
        }
        return { vector, dimension: POTION_DIMENSION };
    }

    private validateResponse(response: WorkerResponse): EmbeddingVector {
        const nativeError = classifyNativePotionError(response);
        if (nativeError) throw nativeError;
        return this.validateItem(response);
    }

    private validateBatchResponse(response: WorkerResponse, expectedCount: number): EmbeddingVector[] {
        const nativeError = classifyNativePotionError(response);
        if (nativeError) throw nativeError;
        if (!Array.isArray(response.items) || response.items.length !== expectedCount) {
            throw providerError({
                code: 'EMBEDDING_PROVIDER_ERROR',
                retryable: false,
                message: 'Potion worker returned an invalid batch result array.',
            });
        }
        return response.items.map((item) => this.validateItem(item));
    }

    async detectDimension(): Promise<number> {
        return POTION_DIMENSION;
    }

    async embedQuery(text: string, signal?: AbortSignal): Promise<EmbeddingVector> {
        signal?.throwIfAborted();
        this.activeOperations += 1;
        try {
            await this.ensureStarted();
            signal?.throwIfAborted();
            // The shared native worker cannot cancel one request; wait for it to settle.
            const response = await this.request('query', text);
            signal?.throwIfAborted();
            return this.validateResponse(response);
        } finally {
            this.activeOperations -= 1;
            if (this.activeOperations === 0 && this.pending.size === 0) {
                this.scheduleIdleShutdown();
            }
        }
    }

    async embedDocuments(texts: string[]): Promise<EmbeddingVector[]> {
        if (texts.length === 0) return [];
        if (texts.length > this.maxBatchItems) {
            throw providerError({
                code: 'EMBEDDING_PROVIDER_INVALID_REQUEST',
                retryable: false,
                message: `Potion embedding batch exceeds ${this.maxBatchItems} items.`,
            });
        }

        const planSubbatches = (binaryF32: boolean) => {
            const NATIVE_SUBBATCH_LIMIT = MAX_BATCH_ITEMS;
            type PlannedSubbatch = { id: string; texts: string[]; frame: string };
            const planned: PlannedSubbatch[] = [];
            let currentTexts: string[] = [];
            let currentId = this.nextRequestId();
            let currentBytes = 0;
            const emptyFrameBytes = (id: string) => Buffer.byteLength(serializeBatchRequest(id, [], binaryF32), 'utf8');
            const closeSubbatch = () => {
                planned.push({ id: currentId, texts: currentTexts, frame: serializeBatchRequest(currentId, currentTexts, binaryF32) });
            };

            for (const text of texts) {
                const textBytes = Buffer.byteLength(JSON.stringify(text), 'utf8');
                if (emptyFrameBytes(currentId) + textBytes > MAX_WORKER_FRAME_BYTES) {
                    throw providerError({
                        code: 'EMBEDDING_PROVIDER_INVALID_REQUEST',
                        retryable: false,
                        message: 'Potion embedding input exceeds the bounded worker frame.',
                    });
                }
                if (
                    currentTexts.length >= NATIVE_SUBBATCH_LIMIT
                    || (currentTexts.length > 0 && currentBytes + 1 + textBytes > MAX_WORKER_FRAME_BYTES)
                ) {
                    closeSubbatch();
                    currentId = this.nextRequestId();
                    currentTexts = [];
                }
                currentBytes = currentTexts.length === 0
                    ? emptyFrameBytes(currentId) + textBytes
                    : currentBytes + 1 + textBytes;
                currentTexts.push(text);
            }
            if (currentTexts.length > 0) closeSubbatch();
            return planned;
        };

        let plannedBinary = this.binaryF32Frames;
        let subbatches = planSubbatches(plannedBinary);

        this.activeOperations += 1;
        try {
            await this.ensureStarted();
            if (this.binaryF32Frames !== plannedBinary) {
                plannedBinary = this.binaryF32Frames;
                subbatches = planSubbatches(plannedBinary);
            }
            const results: EmbeddingVector[] = [];
            for (const subbatch of subbatches) {
                const response = await this.requestBatchFrame(subbatch.id, subbatch.frame, subbatch.texts.length);
                results.push(...this.validateBatchResponse(response, subbatch.texts.length));
            }
            return results;
        } finally {
            this.activeOperations -= 1;
            if (this.activeOperations === 0 && this.pending.size === 0) {
                this.scheduleIdleShutdown();
            }
        }
    }

    getDimension(): number {
        return POTION_DIMENSION;
    }

    getProvider(): string {
        return 'Potion';
    }

    override getIdentity(): Readonly<EmbeddingIdentity> {
        return this.buildIdentity(
            `${POTION_MODEL_ID}+${POTION_SEMANTIC_VERSION}`,
            null,
        );
    }

    override getBatchPolicy(): EmbeddingBatchPolicy {
        return {
            preferredMaxItems: this.maxBatchItems,
            hardMaxItems: this.maxBatchItems,
            // Full batches that fit the worker's pending capacity at once.
            maxConcurrentRequests: Math.floor(this.maxPendingItems / this.maxBatchItems),
        };
    }

    override async close(): Promise<void> {
        if (this.closePromise) return this.closePromise;
        this.closePromise = (async () => {
            this.clearIdleShutdown();
            if (this.state === 'closed') return;
            const child = this.child;
            const canRequestShutdown = this.state === 'ready';
            this.state = 'closing';
            const closeError = providerError({
                code: 'EMBEDDING_PROVIDER_UNAVAILABLE',
                retryable: false,
                message: 'Potion worker is shutting down.',
            });
            this.rejectStartup?.(closeError);
            this.resolveStartup = null;
            this.rejectStartup = null;
            for (const pending of this.pending.values()) {
                clearTimeout(pending.timeout);
                pending.reject(closeError);
            }
            this.pending.clear();
            if (!child) {
                await this.idleRelease;
                this.finishClosed();
                return;
            }
            await this.stopChild(child, canRequestShutdown);
            this.finishClosed();
        })();
        return this.closePromise;
    }
}
