import { isDeepStrictEqual } from "node:util";
import type { ChildProcess } from "node:child_process";
import { createLateOnSession } from "./lateon-reranker-worker.js";
import { fork } from "node:child_process";
import * as crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
    Reranker,
    RerankExecutionDiagnostics,
    RerankOptions,
    RerankResult,
} from "@satori-code/core";
import { SEARCH_RERANK_DOCUMENT_PROJECTION_VERSION } from "@satori-code/core/runtime-contract";
import { removeOwnedFileLockIfUnchanged } from "@satori-code/core/integration";
import { serializeCanonicalJson } from "../core/canonical-json.js";
import {
    resolveHostLateOnExecutionPlan,
    type LateOnExecutionPlan,
} from "./lateon-execution-plan.js";
import type {
    LateOnRuntimeProfile,
    LateOnWorkerRequest,
    LateOnWorkerResponse,
} from "./lateon-reranker-protocol.js";
import {
    LATEON_RUNTIME_PROFILE_IDS,
    type LateOnRuntimeProfileId,
} from "./lateon-reranker-protocol.js";

export { LATEON_RUNTIME_PROFILE_IDS } from "./lateon-reranker-protocol.js";
export type { LateOnRuntimeProfileId } from "./lateon-reranker-protocol.js";

export type LateOnOperationalReason =
    | "lateon_not_ready"
    | "lateon_execution_timeout"
    | "lateon_cancelled"
    | "lateon_invalid_output"
    | "lateon_worker_failure";

export class LateOnOperationalError extends Error {
    readonly reason: LateOnOperationalReason;
    override readonly cause?: unknown;

    constructor(reason: LateOnOperationalReason, message: string, cause?: unknown) {
        super(message);
        this.name = "LateOnOperationalError";
        this.reason = reason;
        this.cause = cause;
    }
}

const PROFILE_PATHS: Readonly<Partial<Record<LateOnRuntimeProfileId, string>>> = Object.freeze({
    [LATEON_RUNTIME_PROFILE_IDS.contextV7D24]: fileURLToPath(
        new URL("../../assets/lateon/runtime-profile-v7-d24.json", import.meta.url),
    ),
});

type PendingWorkerRequest = {
    resolve: (response: LateOnWorkerResponse) => void;
    reject: (error: Error) => void;
};

type QueuedRerank = {
    query: string;
    documents: readonly string[];
    identities: readonly string[];
    offeredAt: number;
    resolve: (results: RerankResult[]) => void;
    reject: (error: Error) => void;
    signal?: AbortSignal;
    abortListener?: () => void;
    cancelled?: boolean;
    executionStartedAt?: number;
    workerRequestId?: number;
    cancelGraceTimer?: NodeJS.Timeout;
    onExecutionDiagnostics?: (diagnostics: RerankExecutionDiagnostics) => void;
};

// "idle": no worker process is resident; the next request starts one.
type WorkerState = "idle" | "loading" | "ready" | "unhealthy" | "closed";

const MAXIMUM_BOOTSTRAP_ATTEMPTS = 2;
const LATEON_HARD_OPERATION_TIMEOUT_MS = 300_000;
const LATEON_DEFAULT_COOPERATIVE_CANCEL_GRACE_MS = 5_000;
// The model worker holds 0.5-1.7 GB depending on the host's execution plan
// (lateon-execution-plan.ts). It starts on first use and is
// released after this long without rerank activity.
const LATEON_DEFAULT_IDLE_SHUTDOWN_MS = 2 * 60_000;
// Requests queue behind one active execution; beyond this the caller gets a
// not-ready failure and search degrades to unreranked results.
const LATEON_MAXIMUM_QUEUED_REQUESTS = 16;

export type LateOnExecutionPlanObservation = Readonly<LateOnExecutionPlan & {
    /** Local sequence of actual worker initialization messages, including retries. */
    sequence: number;
    workerPid: number | null;
    profileId: LateOnRuntimeProfileId;
    profileDigest: string;
    modelRevision: string;
}>;

const LATEON_PLAN_RECEIPT_MAX_BYTES = 64 * 1024;

/**
 * Harness-only observation output, shared by instrumented control/treatment.
 * One append per actual initialization; failures never affect query authority.
 */
export function appendLateOnExecutionPlanReceipt(
    observation: LateOnExecutionPlanObservation,
    receiptPath = process.env.SATORI_LATEON_PLAN_RECEIPT_PATH,
): boolean {
    if (!receiptPath || process.platform !== "linux") return false;
    let directoryDescriptor: number | undefined;
    let lockDescriptor: number | undefined;
    let outputDescriptor: number | undefined;
    let lockPath: string | undefined;
    let lockIdentity: fs.Stats | undefined;
    let written = false;
    try {
        if (!path.isAbsolute(receiptPath) || path.resolve(receiptPath) !== receiptPath) return false;
        const directory = path.dirname(receiptPath);
        const temporaryRoot = fs.realpathSync(os.tmpdir());
        if (!directory.startsWith(temporaryRoot + path.sep) || fs.realpathSync(directory) !== directory) return false;
        directoryDescriptor = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
        const directoryStat = fs.fstatSync(directoryDescriptor);
        if (!directoryStat.isDirectory() || directoryStat.uid !== process.getuid!() || (directoryStat.mode & 0o077) !== 0) return false;
        // Retain the checked directory inode while opening children; no parent
        // symlink substitution can redirect this diagnostic append.
        const anchoredPath = path.join("/proc/self/fd", String(directoryDescriptor), path.basename(receiptPath));
        lockPath = anchoredPath + ".lock";
        lockDescriptor = fs.openSync(lockPath, "wx", 0o600);
        lockIdentity = fs.fstatSync(lockDescriptor);
        outputDescriptor = fs.openSync(
            anchoredPath,
            fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW,
            0o600,
        );
        const outputStat = fs.fstatSync(outputDescriptor);
        if (!outputStat.isFile() || outputStat.nlink !== 1 || outputStat.uid !== process.getuid!()
            || (outputStat.mode & 0o077) !== 0) return false;
        const bytes = Buffer.from(JSON.stringify({
            enginePid: process.pid,
            recordedAtMs: Date.now(),
            ...observation,
        }) + "\n");
        if (outputStat.size + bytes.length > LATEON_PLAN_RECEIPT_MAX_BYTES) return false;
        written = fs.writeSync(outputDescriptor, bytes) === bytes.length;
    } catch {
        // Missing, busy, unsafe, or full diagnostic output never changes search.
    } finally {
        if (outputDescriptor !== undefined) {
            try { fs.closeSync(outputDescriptor); } catch { /* Diagnostic only. */ }
        }
        if (lockDescriptor !== undefined) {
            try { fs.closeSync(lockDescriptor); } catch { /* Diagnostic only. */ }
        }
        if (lockPath && lockIdentity) {
            try {
                removeOwnedFileLockIfUnchanged(lockPath, lockIdentity);
            } catch { /* Never remove a replacement lock. */ }
        }
        if (directoryDescriptor !== undefined) {
            try { fs.closeSync(directoryDescriptor); } catch { /* Diagnostic only. */ }
        }
    }
    return written;
}

export type LateOnRerankerConfig = Readonly<{
    modelDirectory: string;
    profileId?: LateOnRuntimeProfileId;
    workerPath?: string;
    /** Idle window before the worker process is released. 0 keeps it resident. */
    idleShutdownMs?: number;
    /** Bounded grace window for cooperative worker cancellation before fallback termination. */
    cooperativeCancelGraceMs?: number;
    /** Fixed pool layout; by default each worker start sizes the pool to this host. */
    executionPlan?: LateOnExecutionPlan;
    /** Optional probe for active index/sync mutations to cap concurrent ONNX sessions. */
    getActiveMutationCount?: () => number;
    /** Read-only, synchronous diagnostic observer; never participates in plan selection. */
    onExecutionPlanSelected?: (observation: LateOnExecutionPlanObservation) => void;
}>;

function safeIntegerAtLeast(value: unknown, minimum: number, label: string): number {
    if (!Number.isSafeInteger(value) || (value as number) < minimum) {
        throw new Error(`${label} must be a safe integer of at least ${minimum}.`);
    }
    return value as number;
}

function positiveSafeInteger(value: unknown, label: string): number {
    return safeIntegerAtLeast(value, 1, label);
}

function validateCommonProfile(profile: Partial<LateOnRuntimeProfile>): void {
    if (
        profile.identity?.license !== "Apache-2.0"
        || !Array.isArray(profile.artifacts)
        || profile.artifacts.length === 0
        || profile.runtime?.executionProvider !== "cpu"
        || typeof profile.runtime?.tokenizers !== "string"
        || profile.runtime.tokenizers.length === 0
        || typeof profile.runtime?.onnxruntimeNode !== "string"
        || profile.runtime.onnxruntimeNode.length === 0
        || profile.inference?.documentBatchSize !== 1
    ) {
        throw new Error("LateOn runtime profile is malformed or unsupported.");
    }
    positiveSafeInteger(profile.inference.candidateDepth, "LateOn candidate depth");
    positiveSafeInteger(profile.inference.interOpThreads, "LateOn inter-op thread count");
}

export function loadLateOnRuntimeProfile(
    profileIdOrPath: LateOnRuntimeProfileId | string = LATEON_RUNTIME_PROFILE_IDS.contextV7D24,
): LateOnRuntimeProfile {
    const profilePath = PROFILE_PATHS[profileIdOrPath as LateOnRuntimeProfileId]
        ?? (path.isAbsolute(profileIdOrPath) ? profileIdOrPath : undefined);
    if (!profilePath) {
        throw new Error(
            `Unsupported LateOn runtime profile '${profileIdOrPath}'; reinstall is required.`,
        );
    }
    const parsed = JSON.parse(fs.readFileSync(profilePath, "utf8")) as Partial<LateOnRuntimeProfile>;
    validateCommonProfile(parsed);
    if (parsed.schemaVersion !== "satori_lateon_runtime_profile_v7") {
        throw new Error("LateOn runtime profile schema is retired or unsupported.");
    }
    if (
        parsed.profileId !== LATEON_RUNTIME_PROFILE_IDS.contextV7D24
        || parsed.identity?.projectionVersion !== SEARCH_RERANK_DOCUMENT_PROJECTION_VERSION
        || !/^[a-f0-9]{64}$/.test(parsed.identity?.projectionSha256 ?? "")
        || parsed.identity?.queryProjectionVersion !== "search_rerank_query_v2"
        || parsed.qualificationStatus !== "owner_activated_not_held_out"
    ) {
        throw new Error("LateOn v7 runtime profile is malformed or unsupported.");
    }
    validateExecutionContract(parsed);
    if (parsed.inference?.candidateDepth !== 24) {
        throw new Error(`LateOn ${parsed.profileId} must use candidate depth 24.`);
    }
    return parsed as LateOnRuntimeProfile;
}

function validateExecutionContract(
    parsed: Partial<LateOnRuntimeProfile>,
): void {
    if (
        parsed.execution?.workerProcesses !== 1
        || parsed.execution.activeModelSessions !== "host_adaptive"
        || parsed.execution.executionMode !== "sequential"
        || parsed.execution.graphOptimizationLevel !== "all"
        || parsed.execution.queryBatchSize !== 1
        || parsed.execution.documentEncoding !== "parallel_sessions"
        || parsed.execution.tokenizerParallelism !== false
    ) {
        throw new Error("LateOn execution contract is malformed or unsupported.");
    }
}

function profileDigest(profile: LateOnRuntimeProfile): string {
    return crypto.createHash("sha256")
        .update(serializeCanonicalJson(profile), "utf8")
        .digest("hex");
}

function operationalError(
    reason: LateOnOperationalReason,
    message: string,
    cause?: unknown,
): LateOnOperationalError {
    return new LateOnOperationalError(
        reason,
        message,
        cause,
    );
}

type LateOnWorker = ChildProcess | ReturnType<typeof createLateOnSession>;

async function terminateWorker(worker: LateOnWorker | null) {
    if (!worker) return;
    if ("close" in worker) return worker.close();
    if (worker.exitCode !== null || worker.signalCode !== null) return;
    const exited = new Promise<void>(resolve => worker.once("exit", () => resolve()));
    worker.kill("SIGKILL");
    await exited;
}

export class LateOnReranker implements Reranker {
    private readonly profile: LateOnRuntimeProfile;
    private readonly rawProfileDigest: string;
    private readonly identity: ReturnType<Reranker["getIdentity"]>;
    private readonly modelDirectory: string;
    private readonly getActiveMutationCount?: () => number;
    private readonly resolveExecutionPlan: () => LateOnExecutionPlan;
    private readonly onExecutionPlanSelected?: (observation: LateOnExecutionPlanObservation) => void;
    private executionPlanObservation: LateOnExecutionPlanObservation | null = null;
    private executionPlanSequence = 0;
    private readonly workerPath?: string;
    private readonly idleShutdownMs: number;
    private readonly cooperativeCancelGraceMs: number;
    private idleShutdownTimer?: NodeJS.Timeout;
    private worker: LateOnWorker | null = null;
    private workerState: WorkerState = "idle";
    private readinessPromise: Promise<void>;
    private resolveReadiness!: () => void;
    private rejectReadiness!: (error: Error) => void;
    private readinessTimer?: NodeJS.Timeout;
    private readonly pending = new Map<number, PendingWorkerRequest>();
    private nextRequestId = 1;
    private active = false;
    private activeRerankCalls = 0;
    private activeRequest: QueuedRerank | null = null;
    private activeTask: Promise<void> | null = null;
    private readonly queue: QueuedRerank[] = [];
    private termination: Promise<void> | null = null;
    private closed = false;
    private hasReachedReady = false;
    private bootstrapAttemptCount = 0;
    private initialBootstrapFailure?: LateOnOperationalError;
    private lastBootstrapFailure?: LateOnOperationalError;
    private terminalBootstrapFailure?: LateOnOperationalError;

    constructor(config: LateOnRerankerConfig) {
        this.profile = loadLateOnRuntimeProfile(
            config.profileId ?? LATEON_RUNTIME_PROFILE_IDS.contextV7D24,
        );
        this.rawProfileDigest = profileDigest(this.profile);
        this.modelDirectory = path.resolve(config.modelDirectory);
        const executionPlan = config.executionPlan;
        const getActiveMutationCount = config.getActiveMutationCount;
        this.getActiveMutationCount = getActiveMutationCount;
        this.onExecutionPlanSelected = config.onExecutionPlanSelected;
        this.resolveExecutionPlan = executionPlan
            ? () => executionPlan
            : () => resolveHostLateOnExecutionPlan({
                activeMutations: getActiveMutationCount ? getActiveMutationCount() : 0,
            });
        this.identity = Object.freeze({
            provider: "lateon",
            model: `${this.profile.identity.repository}@${this.profile.identity.revision}`,
            profile: this.rawProfileDigest,
        });
        this.workerPath = config.workerPath
            ? path.resolve(config.workerPath)
            : undefined;
        this.idleShutdownMs = Math.max(0, config.idleShutdownMs ?? LATEON_DEFAULT_IDLE_SHUTDOWN_MS);
        this.cooperativeCancelGraceMs = Math.max(
            1,
            config.cooperativeCancelGraceMs ?? LATEON_DEFAULT_COOPERATIVE_CANCEL_GRACE_MS,
        );
        this.readinessPromise = this.createReadinessPromise();
    }

    getIdentity(): ReturnType<Reranker["getIdentity"]> {
        return this.identity;
    }

    getMaxDocuments(): number {
        return this.profile.inference.candidateDepth;
    }

    getDocumentProjectionVersion(): LateOnRuntimeProfile["identity"]["projectionVersion"] {
        return this.profile.identity.projectionVersion;
    }

    getQueryProjectionVersion(): string {
        return this.profile.identity.queryProjectionVersion;
    }

    getProfileId(): LateOnRuntimeProfileId {
        return this.profile.profileId;
    }

    /** Last actual initialization sent; this does not imply current residency or readiness. */
    getExecutionPlanObservation(): LateOnExecutionPlanObservation | null {
        return this.executionPlanObservation;
    }

    getOperationalState(): WorkerState {
        return this.workerState;
    }

    getOperationalSnapshot(): Readonly<{
        state: WorkerState;
        closed: boolean;
        workerAttached: boolean;
        activeRequest: boolean;
        activeTask: boolean;
        queuedRequest: boolean;
        pendingWorkerRequests: number;
        readinessTimerActive: boolean;
        terminationActive: boolean;
        bootstrap: Readonly<{
            attemptCount: number;
            initialFailureReason?: LateOnOperationalReason;
            lastFailureReason?: LateOnOperationalReason;
        }>;
    }> {
        const bootstrap = Object.freeze({
            attemptCount: this.bootstrapAttemptCount,
            ...(this.initialBootstrapFailure
                ? { initialFailureReason: this.initialBootstrapFailure.reason }
                : {}),
            ...(this.lastBootstrapFailure
                ? { lastFailureReason: this.lastBootstrapFailure.reason }
                : {}),
        });
        return Object.freeze({
            state: this.workerState,
            closed: this.closed,
            workerAttached: this.worker !== null,
            activeRequest: this.activeRequest !== null,
            activeTask: this.activeTask !== null,
            queuedRequest: this.queue.length > 0,
            pendingWorkerRequests: this.pending.size,
            readinessTimerActive: this.readinessTimer !== undefined,
            terminationActive: this.termination !== null,
            bootstrap,
        });
    }

    /**
     * Start the ONNX worker asynchronously when idle so session initialization
     * overlaps with pre-rerank search phases. Skips warmup while indexing/sync
     * mutations are active, after close, or after terminal bootstrap failure.
     */
    warmUp(): void {
        if (
            this.closed
            || this.worker
            || this.termination
            || this.terminalBootstrapFailure
            || this.workerState !== "idle"
        ) {
            return;
        }
        if ((this.getActiveMutationCount?.() ?? 0) > 0) {
            return;
        }
        this.startWorker();
    }

    async waitUntilReady(): Promise<void> {
        if (this.closed) {
            throw operationalError("lateon_cancelled", "LateOn reranker is closed.");
        }
        await this.ensureWorkerStarted();
        const readiness = this.readinessPromise;
        await readiness;
        // Readiness belongs to the worker that was awaited. A close that began
        // while the waiter was suspended must not report that worker as usable.
        if (this.closed) {
            throw operationalError("lateon_cancelled", "LateOn reranker is closed.");
        }
        this.scheduleIdleShutdown();
    }

    // Worker startup stays owned by the shared readiness promise; only this
    // caller's wait is abandoned on abort, so other waiters still see readiness.
    private async waitUntilReadyOrCancelled(signal: AbortSignal | undefined): Promise<void> {
        const ready = this.waitUntilReady();
        if (!signal) return ready;
        let onAbort!: () => void;
        const cancelled = new Promise<never>((_resolve, reject) => {
            onAbort = () => reject(operationalError("lateon_cancelled", "LateOn rerank was cancelled."));
            if (signal.aborted) onAbort();
            else signal.addEventListener("abort", onAbort, { once: true });
        });
        // An abandoned wait must not surface its later outcome as unhandled.
        ready.catch(() => {});
        try {
            await Promise.race([ready, cancelled]);
        } finally {
            signal.removeEventListener("abort", onAbort);
        }
    }

    private async ensureWorkerStarted(): Promise<void> {
        this.clearIdleShutdown();
        // A detached worker may still be terminating. Wait for it before
        // observing an inherited readiness result or starting a replacement.
        while (this.termination) await this.termination;
        if (this.closed) {
            throw operationalError("lateon_cancelled", "LateOn reranker is closed.");
        }
        if (this.worker) return;
        if (
            this.workerState === "idle"
            || (this.workerState === "unhealthy" && !this.terminalBootstrapFailure)
        ) {
            this.startWorker();
        }
    }

    private clearIdleShutdown(): void {
        if (this.idleShutdownTimer) clearTimeout(this.idleShutdownTimer);
        this.idleShutdownTimer = undefined;
    }

    private scheduleIdleShutdown(): void {
        this.clearIdleShutdown();
        if (this.idleShutdownMs <= 0 || this.closed || this.workerState !== "ready") return;
        this.idleShutdownTimer = setTimeout(() => {
            this.idleShutdownTimer = undefined;
            void this.releaseIdleWorker();
        }, this.idleShutdownMs);
        this.idleShutdownTimer.unref();
    }

    public async releaseIdleWorker(): Promise<void> {
        if (this.termination) {
            await this.termination;
        }
        if (
            this.closed
            || this.active
            || this.activeRerankCalls > 0
            || this.queue.length > 0
            || this.pending.size > 0
            || this.workerState !== "ready"
            || !this.worker
            || this.termination
        ) {
            return;
        }
        this.clearIdleShutdown();
        const worker = this.worker;
        this.worker = null;
        this.workerState = "idle";
        const termination = terminateWorker(worker);
        this.termination = termination;
        try {
            await termination;
        } finally {
            if (this.termination === termination) this.termination = null;
        }
    }

    async rerank(
        query: string,
        documents: string[],
        options: RerankOptions = {},
    ): Promise<RerankResult[]> {
        if (this.closed) {
            throw operationalError("lateon_cancelled", "LateOn reranker is closed.");
        }
        if (!query.trim()) throw new Error("Query cannot be empty.");
        if (documents.length === 0) return [];
        if (documents.length > this.getMaxDocuments()) {
            throw new Error(
                `LateOn accepts at most ${this.getMaxDocuments()} documents per request.`,
            );
        }
        const identities = options.identities
            ? [...options.identities]
            : documents.map((_document, index) => String(index));
        if (identities.length !== documents.length) {
            throw new Error("LateOn candidate identities and documents must have equal lengths.");
        }
        const signal = (options as RerankOptions & { signal?: AbortSignal }).signal;
        if (signal?.aborted) {
            throw operationalError("lateon_cancelled", "LateOn rerank was cancelled.");
        }
        this.activeRerankCalls += 1;
        try {
            if (this.workerState !== "ready") {
                if (this.terminalBootstrapFailure) {
                    throw this.terminalBootstrapFailure;
                }
                await this.waitUntilReadyOrCancelled(signal);
            }
            if (this.closed || signal?.aborted) {
                throw operationalError(
                    "lateon_cancelled",
                    this.closed ? "LateOn reranker is closed." : "LateOn rerank was cancelled.",
                );
            }
            if (this.active && this.queue.length >= LATEON_MAXIMUM_QUEUED_REQUESTS) {
                throw operationalError(
                    "lateon_not_ready",
                    `LateOn rerank queue is full (${LATEON_MAXIMUM_QUEUED_REQUESTS} waiting requests).`,
                );
            }
            this.clearIdleShutdown();

            const offeredAt = Date.now();
            let submittedRequest!: QueuedRerank;
            const result = new Promise<RerankResult[]>((resolve, reject) => {
                const request: QueuedRerank = {
                    query,
                    documents: [...documents],
                    identities,
                    offeredAt,
                    resolve,
                    reject,
                    ...(signal ? { signal } : {}),
                    ...(options.onExecutionDiagnostics
                        ? { onExecutionDiagnostics: options.onExecutionDiagnostics }
                        : {}),
                };
                submittedRequest = request;
                if (signal) {
                    request.abortListener = () => this.cancelRequest(request);
                    signal.addEventListener("abort", request.abortListener, { once: true });
                }
                if (!this.active) {
                    this.startExecution(request);
                    return;
                }
                this.queue.push(request);
            });
            return await result.finally(() => {
                if (signal && submittedRequest.abortListener) {
                    signal.removeEventListener("abort", submittedRequest.abortListener);
                }
            });
        } finally {
            this.activeRerankCalls -= 1;
        }
    }

    private createReadinessPromise(): Promise<void> {
        const readiness = new Promise<void>((resolve, reject) => {
            this.resolveReadiness = resolve;
            this.rejectReadiness = reject;
        });
        void readiness.catch(() => undefined);
        return readiness;
    }

    private startWorker(): void {
        if (this.closed || this.worker || this.termination) return;
        this.workerState = "loading";
        if (this.hasReachedReady) {
            this.readinessPromise = this.createReadinessPromise();
        } else {
            this.bootstrapAttemptCount += 1;
        }
        const executionPlan = this.resolveExecutionPlan();
        const receive = (message: unknown) => {
            if (this.worker === worker) this.handleWorkerMessage(worker, message, executionPlan);
        };
        const worker: LateOnWorker = !this.workerPath && executionPlan.concurrentCallers !== undefined
            ? createLateOnSession(receive, () => fail(operationalError(
                "lateon_worker_failure", "Native LateOn exited before completion.",
            )))
            : fork(this.workerPath ?? fileURLToPath(new URL("./lateon-reranker-worker.js", import.meta.url)), [], {
                stdio: ["ignore", "ignore", "ignore", "ipc"],
                execArgv: process.execArgv.filter(argument => !argument.startsWith("--input-type")),
            });
        this.worker = worker;
        const fail = (error: LateOnOperationalError): void => {
            if (this.worker !== worker) return;
            this.failWorker(error, true);
        };
        if ("on" in worker) {
            worker.once("error", (error) => fail(operationalError(
                "lateon_worker_failure",
                "LateOn worker process failed.",
                error,
            )));
            worker.once("exit", (code, signal) => {
                if (this.worker !== worker) return;
                fail(operationalError(
                    "lateon_worker_failure",
                    `LateOn worker exited before completion (${signal ?? code ?? "unknown"}).`,
                ));
            });
            worker.on("message", receive);
        }
        this.readinessTimer = setTimeout(() => {
            fail(operationalError(
                "lateon_not_ready",
                `LateOn worker readiness exceeded ${LATEON_HARD_OPERATION_TIMEOUT_MS} ms.`,
            ));
        }, LATEON_HARD_OPERATION_TIMEOUT_MS);
        this.readinessTimer.unref();
        const initialization = {
            type: "initialize",
            modelDirectory: this.modelDirectory,
            profile: this.profile,
            ...executionPlan,
        } satisfies LateOnWorkerRequest;
        worker.send(initialization);
        if (executionPlan.concurrentCallers === undefined) this.recordPlan(worker, executionPlan);
    }

    private recordPlan(worker: LateOnWorker, executionPlan: LateOnExecutionPlan): void {
        const observation = Object.freeze({
            sequence: ++this.executionPlanSequence,
            workerPid: worker.pid ?? null,
            ...executionPlan,
            profileId: this.profile.profileId,
            profileDigest: this.rawProfileDigest,
            modelRevision: this.profile.identity.revision,
        });
        this.executionPlanObservation = observation;
        appendLateOnExecutionPlanReceipt(observation);
        try {
            this.onExecutionPlanSelected?.(observation);
        } catch {
            // A diagnostic observer cannot change bootstrap, ranking, or cleanup.
        }
    }

    private handleWorkerMessage(worker: LateOnWorker, message: unknown, executionPlan: LateOnExecutionPlan): void {
        if (!message || typeof message !== "object" || !("type" in message)) {
            this.failWorker(operationalError(
                "lateon_invalid_output",
                "LateOn worker emitted a malformed message.",
            ), false);
            return;
        }
        const response = message as Record<string, unknown> & {
            type?: LateOnWorkerResponse["type"];
            requestId?: unknown;
        };
        if (
            response.type !== "ready"
            && response.type !== "result"
            && response.type !== "cancelled"
            && response.type !== "error"
        ) {
            this.failWorker(operationalError(
                "lateon_invalid_output",
                "LateOn worker emitted an unsupported message.",
            ), false);
            return;
        }
        if (response.type === "ready") {
            if (
                (executionPlan.concurrentCallers !== undefined && !isDeepStrictEqual(response.executionPlan, executionPlan))
                || response.modelRevision !== this.profile.identity.revision
                || response.projectionVersion !== this.profile.identity.projectionVersion
                || response.candidateDepth !== this.profile.inference.candidateDepth
            ) {
                this.failWorker(operationalError(
                    "lateon_worker_failure",
                    "LateOn worker readiness identity does not match the selected profile.",
                ), false);
                return;
            }
            if (this.readinessTimer) clearTimeout(this.readinessTimer);
            this.readinessTimer = undefined;
            if (executionPlan.concurrentCallers !== undefined) this.recordPlan(worker, executionPlan);
            this.workerState = "ready";
            this.hasReachedReady = true;
            this.resolveReadiness();
            if (!this.active && this.queue.length === 0) this.scheduleIdleShutdown();
            return;
        }
        if (response.type === "error" && response.requestId === undefined) {
            this.failWorker(operationalError(
                "lateon_worker_failure",
                typeof response.message === "string"
                    ? response.message
                    : "LateOn worker initialization failed.",
            ), true);
            return;
        }
        const requestId = response.requestId;
        if (!Number.isSafeInteger(requestId)) {
            this.failWorker(operationalError(
                "lateon_invalid_output",
                "LateOn worker response has an invalid request identity.",
            ), false);
            return;
        }
        const pending = this.pending.get(requestId as number);
        if (!pending) return;
        this.pending.delete(requestId as number);
        if (response.type === "cancelled") {
            pending.reject(operationalError(
                "lateon_cancelled",
                "LateOn rerank was cancelled.",
            ));
        } else if (response.type === "error") {
            pending.reject(operationalError(
                "lateon_worker_failure",
                typeof response.message === "string"
                    ? response.message
                    : "LateOn worker request failed.",
            ));
        } else {
            pending.resolve(response as LateOnWorkerResponse);
        }
    }

    private startExecution(request: QueuedRerank): void {
        request.executionStartedAt = Date.now();
        this.active = true;
        this.activeRequest = request;
        let task!: Promise<void>;
        task = (async () => {
            try {
                const outcome = await this.rerankOnce(request);
                if (request.signal?.aborted || request.cancelled) {
                    request.reject(operationalError("lateon_cancelled", "LateOn rerank was cancelled."));
                } else if (outcome.ok) {
                    this.reportExecutionDiagnostics(request, outcome.diagnostics);
                    request.resolve(outcome.results);
                } else {
                    if (outcome.diagnostics) {
                        this.reportExecutionDiagnostics(request, outcome.diagnostics);
                    }
                    request.reject(outcome.error);
                }
            } catch (error) {
                if (request.signal?.aborted || request.cancelled) {
                    request.reject(operationalError("lateon_cancelled", "LateOn rerank was cancelled."));
                } else {
                    request.reject(error instanceof Error ? error : new Error(String(error)));
                }
            } finally {
                this.active = false;
                if (this.activeRequest === request) this.activeRequest = null;
                if (this.activeTask === task) this.activeTask = null;
                this.startQueuedIfPossible();
                if (!this.active && this.queue.length === 0) this.scheduleIdleShutdown();
            }
        })();
        this.activeTask = task;
        void task.catch(() => undefined);
    }

    private cancelRequest(request: QueuedRerank): void {
        request.cancelled = true;
        const cancellation = operationalError(
            "lateon_cancelled",
            "LateOn rerank was cancelled.",
        );
        const queuedIndex = this.queue.indexOf(request);
        if (queuedIndex >= 0) {
            this.queue.splice(queuedIndex, 1);
            request.reject(cancellation);
            return;
        }
        if (this.activeRequest === request) {
            // Cooperative cancellation: reject the caller immediately and ask
            // the worker to stop before the next document while keeping warm
            // caches alive. If the worker does not settle within the grace
            // ceiling, fall back to worker termination so queued callers never wedge.
            request.reject(cancellation);
            if (request.workerRequestId !== undefined && this.worker?.connected) {
                try {
                    this.worker.send({
                        type: "cancel",
                        requestId: request.workerRequestId,
                    } satisfies LateOnWorkerRequest);
                } catch {
                    // If IPC is already broken, the grace timer or worker exit cleans up.
                }
            }
            if (!request.cancelGraceTimer) {
                const graceMs = this.cooperativeCancelGraceMs;
                request.cancelGraceTimer = setTimeout(() => {
                    request.cancelGraceTimer = undefined;
                    if (this.activeRequest === request) {
                        void this.stopWorker(cancellation, true);
                    }
                }, graceMs);
                request.cancelGraceTimer.unref();
            }
        }
    }

    private startQueuedIfPossible(): void {
        if (this.active || this.queue.length === 0) return;
        if (this.closed) {
            const cancellation = operationalError("lateon_cancelled", "LateOn reranker is closed.");
            for (const queued of this.queue.splice(0)) queued.reject(cancellation);
            return;
        }
        if (this.workerState !== "ready") {
            void this.waitUntilReady().then(
                () => this.startQueuedIfPossible(),
                (error: unknown) => {
                    const failure = error instanceof Error ? error : new Error(String(error));
                    for (const queued of this.queue.splice(0)) queued.reject(failure);
                },
            );
            return;
        }
        const queued = this.queue.shift();
        if (!queued) return;
        if (queued.signal?.aborted) {
            queued.reject(operationalError("lateon_cancelled", "LateOn rerank was cancelled."));
            this.startQueuedIfPossible();
            return;
        }
        this.startExecution(queued);
    }

    private reportExecutionDiagnostics(
        request: QueuedRerank,
        diagnostics: RerankExecutionDiagnostics,
    ): void {
        if (!request.onExecutionDiagnostics) return;
        try {
            request.onExecutionDiagnostics(diagnostics);
        } catch {
            // Diagnostics are observational only: a throwing telemetry
            // callback must never alter ranking behavior or mask the
            // terminal error classification.
        }
    }

    private async rerankOnce(
        request: QueuedRerank,
    ): Promise<
        | { ok: true; results: RerankResult[]; diagnostics: RerankExecutionDiagnostics }
        | { ok: false; error: LateOnOperationalError; diagnostics?: RerankExecutionDiagnostics }
    > {
        if (request.signal?.aborted) {
            throw operationalError("lateon_cancelled", "LateOn rerank was cancelled.");
        }
        const worker = this.worker;
        if (!worker || this.workerState !== "ready") {
            throw operationalError("lateon_not_ready", "LateOn worker is not ready.");
        }
        const executionStartedAt = request.executionStartedAt ?? Date.now();
        const queueWaitMs = Math.max(0, executionStartedAt - request.offeredAt);
        const timeoutMilliseconds = LATEON_HARD_OPERATION_TIMEOUT_MS;
        const timeoutError = operationalError(
            "lateon_execution_timeout",
            `LateOn scoring exceeded the ${timeoutMilliseconds} ms hard safety ceiling.`,
        );
        const requestId = this.nextRequestId++;
        request.workerRequestId = requestId;
        let timeout: NodeJS.Timeout | undefined;
        let terminationAfterTimeout: Promise<void> | undefined;
        const operation = new Promise<LateOnWorkerResponse>((resolve, reject) => {
            this.pending.set(requestId, { resolve, reject });
            try {
                const message = {
                    type: "rerank",
                    requestId,
                    query: request.query,
                    documents: request.documents,
                    identities: request.identities,
                } satisfies LateOnWorkerRequest;
                if ("close" in worker) return worker.send(message);
                worker.send(message, (error) => {
                    if (!error) return;
                    const pending = this.pending.get(requestId);
                    if (!pending) return;
                    this.pending.delete(requestId);
                    pending.reject(operationalError(
                        "lateon_worker_failure",
                        "LateOn worker request could not be sent.",
                        error,
                    ));
                });
            } catch (error) {
                this.pending.delete(requestId);
                reject(operationalError(
                    "lateon_worker_failure",
                    "LateOn worker request could not be sent.",
                    error,
                ));
            }
        });
        const deadline = new Promise<never>((_resolve, reject) => {
            timeout = setTimeout(() => {
                terminationAfterTimeout = this.stopWorker(timeoutError, true);
                reject(timeoutError);
            }, timeoutMilliseconds);
            timeout.unref();
        });
        try {
            const response = await Promise.race([operation, deadline]);
            const results = this.validateResponse(response, requestId, request.documents.length);
            return {
                ok: true,
                results,
                diagnostics: {
                    attempts: 1,
                    retries: 0,
                    timeouts: 0,
                    queueWaitMs,
                    effectiveScoreDeadlineMs: timeoutMilliseconds,
                    observedWallMs: Date.now() - executionStartedAt,
                },
            };
        } catch (error) {
            if (terminationAfterTimeout) await terminationAfterTimeout;
            const classified = error instanceof LateOnOperationalError
                ? error
                : operationalError("lateon_invalid_output", "LateOn emitted invalid output.", error);
            const observedWallMs = Date.now() - executionStartedAt;
            const diagnostics: RerankExecutionDiagnostics | undefined = classified.reason === "lateon_cancelled"
                ? undefined
                : {
                    attempts: 1,
                    retries: 0,
                    timeouts: classified.reason === "lateon_execution_timeout" ? 1 : 0,
                    queueWaitMs,
                    effectiveScoreDeadlineMs: timeoutMilliseconds,
                    observedWallMs,
                    ...(classified.reason === "lateon_execution_timeout"
                        ? { deadlineLatenessMs: Math.max(0, observedWallMs - timeoutMilliseconds) }
                        : {}),
                };
            if (
                classified.reason === "lateon_invalid_output"
                || classified.reason === "lateon_worker_failure"
            ) {
                await this.stopWorker(classified, true);
            }
            return { ok: false, error: classified, ...(diagnostics ? { diagnostics } : {}) };
        } finally {
            if (timeout) clearTimeout(timeout);
            if (request.cancelGraceTimer) {
                clearTimeout(request.cancelGraceTimer);
                request.cancelGraceTimer = undefined;
            }
            request.workerRequestId = undefined;
            this.pending.delete(requestId);
        }
    }

    private validateResponse(
        response: LateOnWorkerResponse,
        requestId: number,
        documentCount: number,
    ): RerankResult[] {
        if (response.type !== "result" || response.requestId !== requestId) {
            throw operationalError("lateon_invalid_output", "LateOn worker returned an invalid response.");
        }
        if (response.results.length !== documentCount) {
            throw operationalError(
                "lateon_invalid_output",
                "LateOn worker returned an incomplete result set.",
            );
        }
        const indexes = new Set<number>();
        return response.results.map((row) => {
            if (
                !Number.isSafeInteger(row.index)
                || row.index < 0
                || row.index >= documentCount
                || indexes.has(row.index)
                || !Number.isFinite(row.relevanceScore)
            ) {
                throw operationalError(
                    "lateon_invalid_output",
                    "LateOn worker returned an invalid result row.",
                );
            }
            indexes.add(row.index);
            return { index: row.index, relevanceScore: row.relevanceScore };
        });
    }

    private failWorker(error: LateOnOperationalError, retryableBeforeReady: boolean): void {
        if (this.workerState === "ready") {
            void this.stopWorker(error, true);
            return;
        }
        if (!this.hasReachedReady) {
            void this.finishBootstrapAttempt(error, retryableBeforeReady);
            return;
        }
        void this.stopWorker(error, false);
    }

    private async finishBootstrapAttempt(
        error: LateOnOperationalError,
        retryable: boolean,
    ): Promise<void> {
        this.initialBootstrapFailure ??= error;
        this.lastBootstrapFailure = error;
        const retry = retryable
            && this.bootstrapAttemptCount < MAXIMUM_BOOTSTRAP_ATTEMPTS;
        if (!retry) this.terminalBootstrapFailure = error;
        await this.stopWorker(error, false, !retry);
        if (retry && !this.closed && !this.hasReachedReady) this.startWorker();
    }

    private async stopWorker(
        error: LateOnOperationalError,
        restart: boolean,
        rejectReadiness: boolean = true,
    ): Promise<void> {
        if (this.termination) return this.termination;
        const worker = this.worker;
        this.worker = null;
        if (this.readinessTimer) clearTimeout(this.readinessTimer);
        this.readinessTimer = undefined;
        if (this.activeRequest?.cancelGraceTimer) {
            clearTimeout(this.activeRequest.cancelGraceTimer);
            this.activeRequest.cancelGraceTimer = undefined;
        }
        if (!this.closed) this.workerState = "unhealthy";
        if (rejectReadiness) this.rejectReadiness(error);
        const pendingRequests = [...this.pending.values()];
        this.pending.clear();
        const termination = terminateWorker(worker);
        this.termination = termination;
        try {
            await termination;
        } finally {
            if (this.termination === termination) this.termination = null;
        }
        for (const pending of pendingRequests) pending.reject(error);
        if (restart && !this.closed) this.startWorker();
    }

    async close(): Promise<void> {
        if (this.closed) return;
        this.closed = true;
        this.clearIdleShutdown();
        this.workerState = "closed";
        const cancellation = operationalError("lateon_cancelled", "LateOn reranker is closed.");
        this.rejectReadiness(cancellation);
        for (const queued of this.queue.splice(0)) queued.reject(cancellation);
        await this.stopWorker(cancellation, false);
        await this.activeTask?.catch(() => undefined);
    }
}
