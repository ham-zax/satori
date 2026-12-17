import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import type { Socket } from 'node:net';
import { queryExecutable } from './native-artifact';

export interface NativeFileStat {
    size: bigint;
    mtimeNs: bigint;
    ctimeNs: bigint;
    dev: bigint;
    ino: bigint;
}

export type NativeVerifyStatus = 'ok' | 'missing' | 'not_regular' | 'symlink_or_escape' | 'error';

export interface NativeVerifyResult {
    relPath: string;
    status: NativeVerifyStatus;
    stat?: NativeFileStat;
}

export type NativeScanStatus = NativeVerifyStatus | 'miss' | 'hit' | 'too_large' | 'invalid_utf8' | 'changed_during_read';

export interface NativeScanResult {
    relPath: string;
    status: NativeScanStatus;
    stat?: NativeFileStat;
    bytes?: Buffer;
    /** Lowercase hex SHA-256 of the validated UTF-8 miss file when requested via `computeMissHash`. */
    missSha256?: string;
}

export interface NativeLiteralClient {
    verifyBatch(root: string, relPaths: readonly string[], signal?: AbortSignal): Promise<NativeVerifyResult[] | null>;
    scanBatch(
        root: string,
        relPaths: readonly string[],
        phrases: readonly string[],
        maxBytesPerFile: number,
        signal?: AbortSignal,
        options?: { computeMissHash?: boolean },
    ): Promise<NativeScanResult[] | null>;
    close(): void;
}

const MAX_FRAME_BYTES = 128 * 1024 * 1024;
const DEFAULT_IDLE_RETIRE_MS = 30_000;
const OP_VERIFY = 1;
const OP_SCAN = 2;
const OP_SCAN_WITH_HASH = 3;

const STATUS_BY_BYTE: readonly NativeScanStatus[] = [
    'ok',
    'miss',
    'hit',
    'missing',
    'not_regular',
    'symlink_or_escape',
    'error',
    'too_large',
    'invalid_utf8',
    'changed_during_read',
];

type BatchResult = NativeVerifyResult[] | NativeScanResult[] | null;

interface Job {
    kind: 'verify' | 'scan';
    root: string;
    relPaths: readonly string[];
    phrases?: readonly string[];
    maxBytesPerFile?: number;
    computeMissHash?: boolean;
    signal?: AbortSignal;
    resolve: (result: BatchResult) => void;
    reject: (error: unknown) => void;
    callerSettled: boolean;
    onAbort: () => void;
}

interface ChildState {
    proc: ChildProcess;
    stdin: Socket;
    stdout: Socket;
    intentionalKill: boolean;
}

function lengthPrefixed(value: string): Buffer {
    const bytes = Buffer.from(value, 'utf8');
    const prefix = Buffer.allocUnsafe(4);
    prefix.writeUInt32LE(bytes.length, 0);
    return Buffer.concat([prefix, bytes]);
}

function uint32(value: number): Buffer {
    const bytes = Buffer.allocUnsafe(4);
    bytes.writeUInt32LE(value, 0);
    return bytes;
}

function buildFrame(job: Job, maxFrameBytes: number = MAX_FRAME_BYTES): Buffer | null {
    const op = job.kind === 'verify' ? OP_VERIFY : (job.computeMissHash ? OP_SCAN_WITH_HASH : OP_SCAN);
    const chunks: Buffer[] = [
        Buffer.from([op]),
        lengthPrefixed(job.root),
        uint32(job.relPaths.length),
    ];
    for (const relPath of job.relPaths) chunks.push(lengthPrefixed(relPath));
    if (job.kind === 'scan') {
        const maxBytes = Buffer.allocUnsafe(8);
        maxBytes.writeBigUInt64LE(BigInt(job.maxBytesPerFile!), 0);
        chunks.push(maxBytes, uint32(job.phrases!.length));
        for (const phrase of job.phrases!) chunks.push(lengthPrefixed(phrase));
    }
    const payloadLength = chunks.reduce((total, chunk) => total + chunk.length, 0);
    // Reject oversized payloads before copying them into a frame: sending
    // one would make the worker exit and latch the whole session, whereas
    // the caller only loses this single job.
    if (payloadLength > maxFrameBytes) return null;
    const payload = Buffer.concat(chunks, payloadLength);
    return Buffer.concat([uint32(payload.length), payload]);
}

function parseResponse(
    payload: Buffer, job: Pick<Job,'relPaths' | 'computeMissHash'>, observationOnly = false,
): BatchResult {
    let pos = 0;
    const ensure = (count: number): void => {
        if (pos + count > payload.length) throw new Error('Truncated native literal response');
    };
    const readU8 = (): number => {
        ensure(1);
        return payload[pos++]!;
    };
    const readU32 = (): number => {
        ensure(4);
        const value = payload.readUInt32LE(pos);
        pos += 4;
        return value;
    };
    const readU64 = (): bigint => {
        ensure(8);
        const value = payload.readBigUInt64LE(pos);
        pos += 8;
        return value;
    };
    const readI64 = (): bigint => {
        ensure(8);
        const value = payload.readBigInt64LE(pos);
        pos += 8;
        return value;
    };

    const count = readU32();
    if (count !== job.relPaths.length) throw new Error('Native literal response count mismatch');
    const results: NativeScanResult[] = [];
    for (let index = 0; index < count; index++) {
        const status = STATUS_BY_BYTE[readU8()];
        if (status === undefined) throw new Error('Unknown native literal status byte');
        if (observationOnly && !['ok','missing','not_regular','symlink_or_escape','error'].includes(status)) {
            throw new Error('Unexpected status in native observation reply');
        }
        const hasStat = readU8();
        if (hasStat !== 0 && hasStat !== 1) throw new Error('Malformed native literal stat flag');
        let stat: NativeFileStat | undefined;
        if (hasStat === 1) {
            const size = readU64();
            const mtimeSec = readI64();
            const mtimeNsec = readI64();
            const ctimeSec = readI64();
            const ctimeNsec = readI64();
            if (observationOnly && (mtimeNsec < 0n || mtimeNsec >= 1_000_000_000n || ctimeNsec < 0n || ctimeNsec >= 1_000_000_000n)) {
                throw new Error('Invalid nanosecond witness in native observation reply');
            }
            stat = {
                size,
                mtimeNs: mtimeSec * 1_000_000_000n + mtimeNsec,
                ctimeNs: ctimeSec * 1_000_000_000n + ctimeNsec,
                dev: readU64(),
                ino: readU64(),
            };
        }
        if (observationOnly && status === 'ok' && !stat) throw new Error('Native observation omitted its stat witness');
        let bytes: Buffer | undefined;
        let missSha256: string | undefined;
        if (status === 'hit') {
            const length = readU32();
            ensure(length);
            bytes = Buffer.from(payload.subarray(pos, pos + length));
            pos += length;
        } else if (status === 'miss' && job.computeMissHash) {
            ensure(32);
            missSha256 = payload.subarray(pos, pos + 32).toString('hex');
            pos += 32;
        }
        results.push({
            relPath: job.relPaths[index]!,
            status,
            ...(stat === undefined ? {} : { stat }),
            ...(bytes === undefined ? {} : { bytes }),
            ...(missSha256 === undefined ? {} : { missSha256 }),
        });
    }
    if (pos !== payload.length) throw new Error('Malformed native literal response length');
    return results as NativeVerifyResult[];
}

// Both read-only workers use the same ordered stat-frame codec. Source
// observation deliberately accepts only the statuses possible for metadata.
export function decodeNativeObservation(payload: Buffer, relPaths: readonly string[]): NativeVerifyResult[] {
    return parseResponse(payload,{relPaths},true) as NativeVerifyResult[];
}

// maxFrameBytes defaults to the 128 MiB protocol limit and exists so tests
// can exercise the oversized-request path without allocating a huge frame.
export function createNativeLiteralClient(options?: { idleRetireMs?: number; maxFrameBytes?: number }): NativeLiteralClient {
    const idleRetireMs = options?.idleRetireMs ?? DEFAULT_IDLE_RETIRE_MS;
    const maxFrameBytes = options?.maxFrameBytes ?? MAX_FRAME_BYTES;
    let closed = false;
    let unavailable = false;
    let current: ChildState | undefined;
    let inFlight: Job | undefined;
    let idleTimer: NodeJS.Timeout | undefined;
    let receiveChunks: Buffer[] = [];
    let receiveLength = 0;
    const queue: Job[] = [];

    function removeAbortListener(job: Job): void {
        job.signal?.removeEventListener('abort', job.onAbort);
    }

    function settleNull(job: Job): void {
        removeAbortListener(job);
        if (!job.callerSettled) {
            job.callerSettled = true;
            job.resolve(null);
        }
    }

    function drainQueueAsNull(): void {
        const pending: Job[] = [];
        if (inFlight !== undefined) {
            pending.push(inFlight);
            inFlight = undefined;
        }
        pending.push(...queue.splice(0, queue.length));
        for (const job of pending) settleNull(job);
    }

    function clearIdleTimer(): void {
        if (idleTimer !== undefined) {
            clearTimeout(idleTimer);
            idleTimer = undefined;
        }
    }

    // Protocol, spawn, and unexpected-exit failures are latched for the session:
    // callers fall back to JS and no later request respawns the worker.
    function latchUnavailable(state?: ChildState): void {
        unavailable = true;
        clearIdleTimer();
        resetReceiveBuffer();
        const target = state ?? current;
        if (target !== undefined) {
            target.intentionalKill = true;
            if (current === target) current = undefined;
            try { target.proc.kill(); } catch { /* already gone */ }
        }
        if (current !== undefined) {
            const extra = current;
            current = undefined;
            extra.intentionalKill = true;
            try { extra.proc.kill(); } catch { /* already gone */ }
        }
        drainQueueAsNull();
    }

    function retireChild(state: ChildState): void {
        if (current !== state || closed || unavailable) return;
        if (inFlight !== undefined || queue.length > 0) return;
        current = undefined;
        state.intentionalKill = true;
        resetReceiveBuffer();
        try { state.stdin.end(); } catch { /* already gone */ }
        try { state.proc.kill(); } catch { /* already gone */ }
    }

    function scheduleIdle(): void {
        if (closed || unavailable || inFlight !== undefined || queue.length > 0 || current === undefined) return;
        const state = current;
        clearIdleTimer();
        try { state.proc.unref(); } catch { /* already gone */ }
        try { state.stdin.unref(); } catch { /* already gone */ }
        try { state.stdout.unref(); } catch { /* already gone */ }
        idleTimer = setTimeout(() => {
            idleTimer = undefined;
            retireChild(state);
        }, idleRetireMs);
        idleTimer.unref();
    }

    function resetReceiveBuffer(): void {
        receiveChunks = [];
        receiveLength = 0;
    }

    function peekReceivePayloadLength(): number {
        let value = 0;
        let consumed = 0;
        for (const chunk of receiveChunks) {
            const take = Math.min(4 - consumed, chunk.length);
            for (let index = 0; index < take; index++) {
                value = (value | (chunk[index]! << (8 * (consumed + index)))) >>> 0;
            }
            consumed += take;
            if (consumed === 4) break;
        }
        return value;
    }

    function onData(state: ChildState, chunk: Buffer): void {
        receiveChunks.push(chunk);
        receiveLength += chunk.length;
        for (;;) {
            if (receiveLength < 4) return;
            const payloadLength = peekReceivePayloadLength();
            if (payloadLength > maxFrameBytes) {
                latchUnavailable(state);
                return;
            }
            if (receiveLength < 4 + payloadLength) return;
            // Concat only once a full frame has arrived; per-chunk concats
            // made receiving large frames quadratic in the chunk count.
            const buffered = Buffer.concat(receiveChunks, receiveLength);
            const payload = buffered.subarray(4, 4 + payloadLength);
            const remainder = buffered.subarray(4 + payloadLength);
            receiveChunks = remainder.length === 0 ? [] : [Buffer.from(remainder)];
            receiveLength = remainder.length;
            consumePayload(state, payload);
            if (current !== state || unavailable || closed) return;
        }
    }

    function consumePayload(state: ChildState, payload: Buffer): void {
        const job = inFlight;
        if (job === undefined) {
            latchUnavailable(state);
            return;
        }
        let results: BatchResult;
        try {
            results = parseResponse(payload, job);
        } catch {
            latchUnavailable(state);
            return;
        }
        inFlight = undefined;
        removeAbortListener(job);
        if (!job.callerSettled) {
            job.callerSettled = true;
            job.resolve(results);
        }
        pump();
    }

    function spawnChild(): ChildState {
        const child = spawn(queryExecutable(), ['serve-literal'], { stdio: ['pipe', 'pipe', 'ignore'] });
        const state: ChildState = {
            proc: child,
            stdin: child.stdin as unknown as Socket,
            stdout: child.stdout as unknown as Socket,
            intentionalKill: false,
        };
        current = state;
        const onFailure = (): void => {
            if (current === state && !state.intentionalKill) latchUnavailable(state);
        };
        child.on('error', onFailure);
        child.on('close', onFailure);
        state.stdin.on('error', onFailure);
        state.stdout.on('error', onFailure);
        state.stdout.on('data', (chunk: Buffer) => {
            if (current === state) onData(state, chunk);
        });
        return state;
    }

    function pump(): void {
        if (closed || unavailable) {
            drainQueueAsNull();
            return;
        }
        if (inFlight !== undefined) return;
        if (queue.length === 0) {
            scheduleIdle();
            return;
        }
        if (current === undefined) {
            try {
                spawnChild();
            } catch {
                latchUnavailable();
                return;
            }
        }
        const state = current!;
        clearIdleTimer();
        try { state.proc.ref(); } catch { /* already gone */ }
        try { state.stdin.ref(); } catch { /* already gone */ }
        try { state.stdout.ref(); } catch { /* already gone */ }
        const job = queue.shift()!;
        if (job.callerSettled) {
            removeAbortListener(job);
            pump();
            return;
        }
        let frame: Buffer | null;
        try {
            frame = buildFrame(job, maxFrameBytes);
        } catch (error) {
            removeAbortListener(job);
            job.callerSettled = true;
            job.reject(error);
            pump();
            return;
        }
        if (frame === null) {
            // Oversized payload: fail only this job (null, like other
            // per-session fallbacks) and keep the worker/session alive.
            settleNull(job);
            pump();
            return;
        }
        inFlight = job;
        try {
            state.stdin.write(frame);
        } catch {
            latchUnavailable(state);
        }
    }

    function enqueue(
        kind: Job['kind'],
        root: string,
        relPaths: readonly string[],
        phrases: readonly string[] | undefined,
        maxBytesPerFile: number | undefined,
        signal: AbortSignal | undefined,
        computeMissHash?: boolean,
    ): Promise<BatchResult> {
        return new Promise<BatchResult>((resolve, reject) => {
            let job: Job;
            const onAbort = (): void => {
                if (job.callerSettled) return;
                job.callerSettled = true;
                removeAbortListener(job);
                reject(signal?.reason);
                if (inFlight !== job) {
                    const index = queue.indexOf(job);
                    if (index >= 0) queue.splice(index, 1);
                    pump();
                }
                // In-flight aborts reject only this caller; the response frame is
                // still consumed and discarded so the FIFO queue stays aligned.
            };
            job = {
                kind,
                root,
                relPaths,
                ...(phrases === undefined ? {} : { phrases }),
                ...(maxBytesPerFile === undefined ? {} : { maxBytesPerFile }),
                ...(computeMissHash ? { computeMissHash: true } : {}),
                ...(signal === undefined ? {} : { signal }),
                resolve,
                reject,
                callerSettled: false,
                onAbort,
            };
            signal?.addEventListener('abort', onAbort, { once: true });
            queue.push(job);
            pump();
        });
    }

    async function verifyBatch(
        root: string,
        relPaths: readonly string[],
        signal?: AbortSignal,
    ): Promise<NativeVerifyResult[] | null> {
        signal?.throwIfAborted();
        if (relPaths.length === 0) return [];
        if (closed || unavailable) return null;
        return enqueue('verify', root, relPaths, undefined, undefined, signal) as Promise<NativeVerifyResult[] | null>;
    }

    async function scanBatch(
        root: string,
        relPaths: readonly string[],
        phrases: readonly string[],
        maxBytesPerFile: number,
        signal?: AbortSignal,
        options?: { computeMissHash?: boolean },
    ): Promise<NativeScanResult[] | null> {
        signal?.throwIfAborted();
        if (relPaths.length === 0) return [];
        if (closed || unavailable) return null;
        return enqueue(
            'scan',
            root,
            relPaths,
            phrases,
            maxBytesPerFile,
            signal,
            options?.computeMissHash,
        ) as Promise<NativeScanResult[] | null>;
    }

    function close(): void {
        if (closed) return;
        closed = true;
        clearIdleTimer();
        resetReceiveBuffer();
        const state = current;
        current = undefined;
        if (state !== undefined) {
            state.intentionalKill = true;
            try { state.stdin.end(); } catch { /* already gone */ }
            try { state.proc.kill(); } catch { /* already gone */ }
        }
        drainQueueAsNull();
    }

    return { verifyBatch, scanBatch, close };
}
