import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { perfTrace } from "@satori-code/core";
import type {
    MutationOperationPhase,
    RootMutationActivity,
    RootMutationExecution,
    RootMutationRuntime,
} from "@satori-code/core/integration";
import type { SyncWorkerResult } from "../core/sync.js";
import type { SessionWorkspacePolicy } from "../core/session-workspace-policy.js";
import {
    spawnSupervisedMutationWorker,
    type MutationWorkerProgress,
    type MutationWorkerStoppingReason,
} from "./mutation-worker-supervisor.js";

// This is a quiet-window deadline, not a total-runtime ceiling; heartbeats do not reset it.
const SYNC_NO_PROGRESS_TIMEOUT_MS = 30 * 60 * 1000;
const SYNC_PROGRESS_INTERVAL_MS = 100;

export const TERMINAL_OPERATION_PHASES: ReadonlySet<MutationOperationPhase> = new Set<MutationOperationPhase>([
    "completed",
    "failed",
    "blocked",
    "cancelled",
]);

export type StartedSyncWorker = Readonly<{
    boundActivity: RootMutationActivity;
    completion: Promise<SyncWorkerResult>;
}>;

function resolveMutationSyncWorkerPath(): string {
    const built = fileURLToPath(new URL("./mutation-sync-worker.js", import.meta.url));
    if (fs.existsSync(built)) return built;
    return fileURLToPath(new URL("./mutation-sync-worker.ts", import.meta.url));
}

function parseStats(value: unknown): SyncWorkerResult["stats"] {
    if (!value || typeof value !== "object") return undefined;
    const { added, removed, modified } = value as Record<string, unknown>;
    if (typeof added !== "number" || typeof removed !== "number" || typeof modified !== "number") return undefined;
    return { added, removed, modified };
}

type SyncWorkerHandlers = Readonly<{
    onHeartbeat(): void;
    onProgress(progress: MutationWorkerProgress): void;
    onNoProgress(): void;
    onStopping(reason: MutationWorkerStoppingReason): void;
    onCompleted(result?: Readonly<Record<string, unknown>>): void;
}>;

/**
 * Runs one incremental sync for `execution` in a supervised child process.
 *
 * The child binds to the parent's root mutation lease, so the lease stays with
 * this process while all sync memory lives, and is returned to the OS, in the
 * child. The worker is allocated only for this admitted mutation, and the
 * returned completion retains the process-group drain fence.
 */
export async function startSupervisedSyncWorker(input: Readonly<{
    codebasePath: string;
    execution: RootMutationExecution;
    mutationRuntime: RootMutationRuntime;
    workspacePolicy?: SessionWorkspacePolicy;
    /** Overrides the sync worker entry point for lifecycle tests. */
    workerPath?: string;
}>): Promise<StartedSyncWorker> {
    const { codebasePath, execution, mutationRuntime, workspacePolicy } = input;
    const startedAt = performance.now();
    let terminalAt: number | undefined;
    let terminalPhase: SyncWorkerResult["terminalPhase"];
    let terminalProgress: number | undefined;
    let completedResult: Readonly<Record<string, unknown>> | undefined;
    let pendingProgress: Pick<MutationWorkerProgress, "phase" | "progress"> | undefined;
    let progressTimer: NodeJS.Timeout | undefined;
    let progressClosed = false;
    let progressFailed = false;
    let progressError: unknown;
    const clearPendingProgress = (): void => {
        if (progressTimer !== undefined) clearTimeout(progressTimer);
        progressTimer = undefined;
        pendingProgress = undefined;
    };
    const closeProgress = (): void => {
        progressClosed = true;
        clearPendingProgress();
        execution.signal.removeEventListener("abort", closeProgress);
    };
    const failProgress = (error: unknown): void => {
        if (!progressFailed) {
            progressFailed = true;
            progressError = error;
        }
        closeProgress();
        worker.requestCancellation("progress_callback_failed");
    };
    const flushProgress = (): void => {
        const progress = pendingProgress;
        clearPendingProgress();
        if (!progress || progressClosed || execution.signal.aborted) return;
        try {
            const operation = mutationRuntime.getCurrentOperation(codebasePath);
            if (
                !operation
                || operation.id !== execution.id
                || operation.phase === "cancelling"
                || TERMINAL_OPERATION_PHASES.has(operation.phase)
            ) {
                return;
            }
            execution.update(
                progress.phase ?? operation.phase,
                progress.progress !== undefined ? { progress: progress.progress } : {},
            );
        } catch (error) {
            failProgress(error);
        }
    };
    const handlers: SyncWorkerHandlers = {
        onHeartbeat: () => {
            const operation = mutationRuntime.getCurrentOperation(codebasePath);
            if (operation?.id === execution.id && !TERMINAL_OPERATION_PHASES.has(operation.phase)) {
                execution.heartbeat();
            }
        },
        onProgress: (progress) => {
            if (progressClosed || execution.signal.aborted) return;
            if (progress.phase && TERMINAL_OPERATION_PHASES.has(progress.phase)) {
                if (progress.phase === "completed" || progress.phase === "blocked") {
                    flushProgress();
                    terminalPhase = progress.phase;
                    terminalProgress = progress.progress;
                }
                closeProgress();
                return;
            }
            const operation = mutationRuntime.getCurrentOperation(codebasePath);
            if (
                !operation
                || operation.id !== execution.id
                || operation.phase === "cancelling"
                || TERMINAL_OPERATION_PHASES.has(operation.phase)
            ) {
                clearPendingProgress();
                return;
            }
            pendingProgress = {
                ...pendingProgress,
                ...(progress.phase !== undefined ? { phase: progress.phase } : {}),
                ...(progress.progress !== undefined ? { progress: progress.progress } : {}),
            };
            if (progressTimer === undefined) {
                // Keep the first deadline so a steady stream cannot postpone delivery.
                progressTimer = setTimeout(flushProgress, SYNC_PROGRESS_INTERVAL_MS);
                progressTimer.unref();
            }
        },
        onNoProgress: () => {
            mutationRuntime.requestCancellation(execution.id, "sync_no_progress_timeout");
        },
        onStopping: (reason) => {
            if (reason.kind === "terminal" && reason.type === "mutation_worker_completed") flushProgress();
            closeProgress();
        },
        onCompleted: (result) => {
            terminalAt = performance.now();
            completedResult = result;
        },
    };

    const worker = spawnSupervisedMutationWorker({
        operationId: execution.id,
        workerPath: input.workerPath ?? resolveMutationSyncWorkerPath(),
        workerArgs: [JSON.stringify({
            path: codebasePath,
            ...(workspacePolicy?.describePolicy ? { workspacePolicy: workspacePolicy.describePolicy() } : {}),
        })],
        signal: execution.signal,
        noProgressTimeoutMs: SYNC_NO_PROGRESS_TIMEOUT_MS,
        ...handlers,
    });
    if (execution.signal.aborted) closeProgress();
    else execution.signal.addEventListener("abort", closeProgress, { once: true });
    let boundActivity: RootMutationActivity;
    try {
        await worker.ready;
        if (execution.signal.aborted) {
            throw execution.signal.reason ?? new Error("Sync cancelled before executor binding.");
        }
        boundActivity = execution.bindExecutor(worker.executor);
        perfTrace("sync.parent.worker_ready", performance.now() - startedAt, { operationId: execution.id });
        worker.start(execution.id);
    } catch (error) {
        closeProgress();
        worker.requestCancellation("sync_startup_failed");
        await worker.completion.catch(() => undefined);
        throw error;
    }

    return {
        boundActivity,
        completion: worker.completion.then(() => {
            if (progressFailed) throw progressError;
            return {
                ...(terminalPhase ? { terminalPhase } : {}),
                ...(terminalProgress !== undefined ? { terminalProgress } : {}),
                ...(typeof completedResult?.mode === "string" ? { mode: completedResult.mode } : {}),
                ...(parseStats(completedResult?.stats) ? { stats: parseStats(completedResult?.stats) } : {}),
            };
        }, (error) => {
            throw progressFailed ? progressError : error;
        }).finally(() => {
            closeProgress();
            const completedAt = performance.now();
            perfTrace("sync.parent.worker_round_trip", completedAt - startedAt, { operationId: execution.id });
            if (terminalAt !== undefined) {
                perfTrace("sync.parent.worker_quiescence", completedAt - terminalAt, { operationId: execution.id });
            }
        }),
    };
}
