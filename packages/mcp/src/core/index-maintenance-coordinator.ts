import type {
    RootMutationActivity,
    RootMutationOperation,
} from "@satori-code/core/integration";

import type { SessionWorkspacePolicy } from "./session-workspace-policy.js";

export type AutomaticReindexReason =
    | "requires_reindex"
    | "runtime_policy_incompatible"
    | "navigation_reindex_required"
    | "missing_collection";

export type AutomaticReindexScheduleResult = Readonly<{
    outcome: "started" | "coalesced" | "unavailable" | "suppressed";
}>;

export type AutomaticMaintenanceFailureClass =
    | "deterministic"
    | "resource_blocked"
    | "retryable_external"
    | "cancelled";

type AutomaticMaintenanceFailureState = Readonly<{
    operationId: string;
    classification: AutomaticMaintenanceFailureClass;
    attempts: number;
    retryAfterMs?: number;
}>;

/** The terminal outcome fields that decide whether maintenance may retry. */
export type AutomaticMaintenanceFailureObservation = Readonly<{
    phase?: RootMutationOperation["phase"];
    error?: string;
    cancelReason?: string;
}>;

type AutomaticReindexSuccess = Readonly<{
    operationId: string;
    reason: AutomaticReindexReason;
}>;

type AutomaticReindexLaunch = Readonly<{
    accepted: boolean;
    operationId: string;
    completion: Promise<void> | null;
}>;

type IndexMaintenanceCoordinatorOptions = Readonly<{
    enabled: boolean;
    runtimeEpoch: string;
    getActiveMutation(codebasePath: string): RootMutationActivity | undefined;
    getOperation(codebasePath: string): RootMutationOperation | undefined;
    startReindex(codebasePath: string): Promise<AutomaticReindexLaunch>;
    startCreate?(codebasePath: string, workspacePolicy?: SessionWorkspacePolicy): Promise<AutomaticReindexLaunch>;
    now?: () => number;
    retryBackoffMs?: number;
    maxRetryBackoffMs?: number;
    /** Automatic create attempts per runtime epoch, including the first one. */
    maxAutomaticAttempts?: number;
}>;

const DEFAULT_RETRY_BACKOFF_MS = 30_000;
const DEFAULT_MAX_RETRY_BACKOFF_MS = 15 * 60_000;
const DEFAULT_MAX_AUTOMATIC_ATTEMPTS = 3;

function errorText(operation: AutomaticMaintenanceFailureObservation | undefined, error?: unknown): string {
    const fragments = [
        operation?.error,
        operation?.cancelReason,
        error instanceof Error ? error.message : error === undefined ? undefined : String(error),
    ].filter((value): value is string => typeof value === "string" && value.length > 0);
    return fragments.join(" ").toLowerCase();
}

function classifyFailure(
    operation: AutomaticMaintenanceFailureObservation | undefined,
    error?: unknown,
): AutomaticMaintenanceFailureClass {
    if (operation?.phase === "cancelled") return "cancelled";
    const text = errorText(operation, error);
    if (/\bcancel(?:led|lation)?\b/.test(text)) return "cancelled";
    if (/(resource limit|chunk limit|collection limit|out of memory|heap|memory limit|quota|enospc|disk full|signal sigabrt|signal sigkill|exit code 134\b|exit code 137\b)/.test(text)) {
        return "resource_blocked";
    }
    if (/(incompatible|unsupported|invalid|missing .*config|configuration|permission|eacces|eperm|policy_changed|source changed|does not exist|not a directory|required capability)/.test(text)) {
        return "deterministic";
    }
    if (operation?.phase === "blocked") return "deterministic";
    return "retryable_external";
}

/**
 * The single classification used by automatic maintenance and by readers that
 * decide whether a durable failure may be retried automatically.
 */
export function classifyAutomaticMaintenanceFailure(
    observation: AutomaticMaintenanceFailureObservation | undefined,
): AutomaticMaintenanceFailureClass {
    return classifyFailure(observation);
}

/**
 * Process-local admission owner for transparent offline reindex maintenance.
 * Durable index truth remains Publication-owned; this coordinator only
 * coalesces current-process requests and prevents a failed automatic rebuild
 * from spinning on every subsequent read in the same runtime epoch.
 */
export class IndexMaintenanceCoordinator {
    private readonly admission = new Map<string, Promise<AutomaticReindexScheduleResult>>();
    private readonly automaticCompletions = new Map<string, Promise<void>>();
    private readonly workspaceRequests = new Map<string, Promise<void>>();
    private readonly activeWorkspaceCreates = new Set<string>();
    private workspaceQueue: Promise<void> = Promise.resolve();
    private readonly failures = new Map<string, AutomaticMaintenanceFailureState>();
    private readonly workspaceFailures = new Map<string, AutomaticMaintenanceFailureState>();
    private readonly automaticSuccesses = new Map<string, AutomaticReindexSuccess>();
    private readonly now: () => number;
    private readonly retryBackoffMs: number;
    private readonly maxRetryBackoffMs: number;
    private readonly maxAutomaticAttempts: number;

    constructor(private readonly options: IndexMaintenanceCoordinatorOptions) {
        this.now = options.now ?? (() => Date.now());
        this.retryBackoffMs = Math.max(1, options.retryBackoffMs ?? DEFAULT_RETRY_BACKOFF_MS);
        this.maxRetryBackoffMs = Math.max(
            this.retryBackoffMs,
            options.maxRetryBackoffMs ?? DEFAULT_MAX_RETRY_BACKOFF_MS,
        );
        this.maxAutomaticAttempts = Math.max(
            1,
            Math.trunc(options.maxAutomaticAttempts ?? DEFAULT_MAX_AUTOMATIC_ATTEMPTS),
        );
    }

    /** One automatic create at a time; transient failures may retry after bounded backoff. */
    requestWorkspaceIndexing(codebasePath: string, workspacePolicy?: SessionWorkspacePolicy): Promise<void> {
        return this.enqueueWorkspaceIndexing(codebasePath, workspacePolicy) ?? Promise.resolve();
    }

    /**
     * Admission for callers that must know whether this call owns the create:
     * the shared completion when admitted, null when the coordinator's
     * classification, backoff, or attempt budget suppressed it.
     */
    admitWorkspaceIndexing(codebasePath: string, workspacePolicy?: SessionWorkspacePolicy): Promise<void> | null {
        return this.enqueueWorkspaceIndexing(codebasePath, workspacePolicy);
    }

    private enqueueWorkspaceIndexing(
        codebasePath: string,
        workspacePolicy?: SessionWorkspacePolicy,
    ): Promise<void> | null {
        if (!this.options.enabled || !this.options.startCreate) return null;
        const epochKey = this.epochKey(codebasePath);
        // Coalesce onto an in-flight create before any failure bookkeeping:
        // concurrent admissions after a transient failure becomes retry-due
        // must share the one tracked launch, never delete its registration
        // and spawn a duplicate.
        const inFlight = this.workspaceRequests.get(codebasePath);
        if (inFlight && this.activeWorkspaceCreates.has(codebasePath)) return inFlight;
        const previousFailure = this.workspaceFailures.get(epochKey);
        if (previousFailure) {
            const latest = this.options.getOperation(codebasePath);
            if (this.completedReplacement(latest, previousFailure)) {
                this.workspaceFailures.delete(epochKey);
                this.workspaceRequests.delete(codebasePath);
            } else if (this.supersedingTerminalOperation(latest, previousFailure)) {
                // A newer durable operation (e.g. a manual cancel) owns the
                // retry decision now; the cached transient failure must not
                // resurrect automatic creates behind its back.
                if (classifyFailure(latest) !== "retryable_external") {
                    this.recordFailure(this.workspaceFailures, epochKey, latest!.id, latest);
                    return null;
                }
                if (
                    previousFailure.attempts >= this.maxAutomaticAttempts
                    || !this.retryDue(previousFailure)
                    || !this.durableBackoffPassed(latest!)
                ) {
                    return null;
                }
                this.workspaceRequests.delete(codebasePath);
            } else if (
                previousFailure.attempts >= this.maxAutomaticAttempts
                || !this.retryDue(previousFailure)
            ) {
                return null;
            } else {
                this.workspaceRequests.delete(codebasePath);
            }
        } else if (!this.durableFailureRetryAllowed(codebasePath)) {
            return null;
        }

        const existing = this.workspaceRequests.get(codebasePath);
        if (existing) return existing;

        this.activeWorkspaceCreates.add(codebasePath);
        let tracked!: Promise<void>;
        const attempt = this.workspaceQueue.then(async () => {
            if (this.options.getActiveMutation(codebasePath)) return;
            let launch: AutomaticReindexLaunch;
            try {
                launch = await this.options.startCreate!(codebasePath, workspacePolicy);
            } catch (error) {
                this.recordFailure(
                    this.workspaceFailures,
                    epochKey,
                    "",
                    this.options.getOperation(codebasePath),
                    error,
                );
                throw error;
            }

            if (!launch.accepted) {
                if (launch.operationId) {
                    const terminal = this.options.getOperation(codebasePath);
                    this.recordFailure(
                        this.workspaceFailures,
                        epochKey,
                        launch.operationId,
                        terminal?.id === launch.operationId ? terminal : undefined,
                    );
                }
                return;
            }

            if (!launch.completion) return;
            try {
                await launch.completion;
            } catch (error) {
                const terminal = this.options.getOperation(codebasePath);
                this.recordFailure(
                    this.workspaceFailures,
                    epochKey,
                    launch.operationId,
                    terminal?.id === launch.operationId ? terminal : undefined,
                    error,
                );
                throw error;
            }

            const terminal = this.options.getOperation(codebasePath);
            if (
                terminal?.id === launch.operationId
                && this.isTerminalFailure(terminal)
            ) {
                this.recordFailure(
                    this.workspaceFailures,
                    epochKey,
                    launch.operationId,
                    terminal,
                );
            } else {
                this.workspaceFailures.delete(epochKey);
            }
        });
        tracked = attempt.finally(() => {
            this.activeWorkspaceCreates.delete(codebasePath);
            const failure = this.workspaceFailures.get(epochKey);
            if (
                failure?.classification === "retryable_external"
                && this.workspaceRequests.get(codebasePath) === tracked
            ) {
                this.workspaceRequests.delete(codebasePath);
            }
        });
        this.workspaceRequests.set(codebasePath, tracked);
        this.workspaceQueue = tracked.catch(() => undefined);
        return tracked;
    }

    public isAutomaticMaintenanceActive(codebasePath: string): boolean {
        return this.activeWorkspaceCreates.has(codebasePath)
            || this.automaticCompletions.has(codebasePath)
            || this.admission.has(codebasePath);
    }

    async requestAutomaticReindex(
        codebasePath: string,
        reason: AutomaticReindexReason,
    ): Promise<AutomaticReindexScheduleResult> {
        if (!this.options.enabled) {
            return Object.freeze({ outcome: "unavailable" });
        }

        const active = this.options.getActiveMutation(codebasePath);
        if (active?.action === "create" || active?.action === "reindex") {
            return Object.freeze({ outcome: "coalesced" });
        }

        const epochKey = this.epochKey(codebasePath);
        const previousFailure = this.failures.get(epochKey);
        let previousAttempts = 0;
        if (previousFailure) {
            const latest = this.options.getOperation(codebasePath);
            if (this.completedReplacement(latest, previousFailure)) {
                this.failures.delete(epochKey);
            } else if (this.supersedingTerminalOperation(latest, previousFailure)) {
                if (classifyFailure(latest) !== "retryable_external") {
                    this.recordFailure(this.failures, epochKey, latest!.id, latest, undefined, previousFailure.attempts);
                    return Object.freeze({ outcome: "suppressed" });
                }
                if (!this.retryDue(previousFailure) || !this.durableBackoffPassed(latest!)) {
                    return Object.freeze({ outcome: "suppressed" });
                }
                previousAttempts = previousFailure.attempts;
            } else if (!this.retryDue(previousFailure)) {
                return Object.freeze({ outcome: "suppressed" });
            } else {
                previousAttempts = previousFailure.attempts;
            }
        }

        if (this.automaticCompletions.has(codebasePath)) {
            return Object.freeze({ outcome: "coalesced" });
        }

        if (this.isNonConvergent(codebasePath, epochKey, reason)) {
            return Object.freeze({ outcome: "suppressed" });
        }

        const pending = this.admission.get(codebasePath);
        if (pending) {
            const result = await pending;
            return result.outcome === "started"
                ? Object.freeze({ outcome: "coalesced" })
                : result;
        }

        const admission = this.startAutomaticReindex(
            codebasePath,
            epochKey,
            reason,
            previousAttempts,
        );
        this.admission.set(codebasePath, admission);
        try {
            return await admission;
        } finally {
            if (this.admission.get(codebasePath) === admission) {
                this.admission.delete(codebasePath);
            }
        }
    }

    private async startAutomaticReindex(
        codebasePath: string,
        epochKey: string,
        reason: AutomaticReindexReason,
        previousAttempts: number,
    ): Promise<AutomaticReindexScheduleResult> {
        const launch = await this.options.startReindex(codebasePath);
        const active = this.options.getActiveMutation(codebasePath);

        if (!launch.accepted) {
            if (launch.operationId) {
                const terminal = this.options.getOperation(codebasePath);
                this.recordFailure(
                    this.failures,
                    epochKey,
                    launch.operationId,
                    terminal?.id === launch.operationId ? terminal : undefined,
                    undefined,
                    previousAttempts,
                );
                return Object.freeze({ outcome: "suppressed" });
            }
            if (active?.action === "create" || active?.action === "reindex") {
                return Object.freeze({ outcome: "coalesced" });
            }
            return Object.freeze({ outcome: "unavailable" });
        }

        if (launch.operationId && launch.completion) {
            const completion = launch.completion.then(
                () => {
                    const terminal = this.options.getOperation(codebasePath);
                    if (
                        terminal?.id === launch.operationId
                        && this.isTerminalFailure(terminal)
                    ) {
                        this.recordFailure(
                            this.failures,
                            epochKey,
                            launch.operationId,
                            terminal,
                            undefined,
                            previousAttempts,
                        );
                    } else {
                        this.failures.delete(epochKey);
                        if (terminal?.id === launch.operationId && terminal.phase === "completed") {
                            this.automaticSuccesses.set(epochKey, Object.freeze({
                                operationId: launch.operationId,
                                reason,
                            }));
                        }
                    }
                },
                (error) => {
                    const terminal = this.options.getOperation(codebasePath);
                    this.recordFailure(
                        this.failures,
                        epochKey,
                        launch.operationId,
                        terminal?.id === launch.operationId ? terminal : undefined,
                        error,
                        previousAttempts,
                    );
                    throw error;
                },
            ).finally(() => {
                if (this.automaticCompletions.get(codebasePath) === completion) {
                    this.automaticCompletions.delete(codebasePath);
                }
            });
            this.automaticCompletions.set(codebasePath, completion);
            void completion.catch(() => undefined);
            return Object.freeze({ outcome: "started" });
        }

        if (active?.action === "create" || active?.action === "reindex") {
            return Object.freeze({ outcome: "coalesced" });
        }

        return Object.freeze({ outcome: "unavailable" });
    }

    /**
     * A completed automatic rebuild that is still the root's latest operation
     * already reflects every input this runtime epoch can change, except
     * policy inputs (edited without any mutation operation). If the same
     * reason is requested again, another rebuild would produce the same
     * result, so the request is suppressed until another operation runs.
     */
    private isNonConvergent(
        codebasePath: string,
        epochKey: string,
        reason: AutomaticReindexReason,
    ): boolean {
        const success = this.automaticSuccesses.get(epochKey);
        if (!success) return false;
        if (this.options.getOperation(codebasePath)?.id !== success.operationId) {
            this.automaticSuccesses.delete(epochKey);
            return false;
        }
        if (success.reason !== reason || reason === "runtime_policy_incompatible") return false;
        console.warn(
            `[INDEX-MAINTENANCE] Automatic reindex '${success.operationId}' for '${codebasePath}' `
            + `completed but the root still reports '${reason}'; not reindexing again automatically.`,
        );
        return true;
    }

    private isTerminalFailure(operation: RootMutationOperation): boolean {
        return operation.phase === "failed"
            || operation.phase === "blocked"
            || operation.phase === "cancelled";
    }

    /**
     * The durable latest operation superseded the operation behind the cached
     * failure: it is a different create/reindex that already reached a
     * terminal phase, so its classification — not the stale cached one —
     * decides whether automatic maintenance may run again.
     */
    private supersedingTerminalOperation(
        latest: RootMutationOperation | undefined,
        failure: AutomaticMaintenanceFailureState,
    ): latest is RootMutationOperation {
        return Boolean(
            latest
            && latest.id !== failure.operationId
            && (latest.action === "create" || latest.action === "reindex")
            && this.isTerminalFailure(latest),
        );
    }

    private durableBackoffPassed(operation: RootMutationOperation): boolean {
        const updatedAt = Date.parse(operation.updatedAt);
        return !Number.isFinite(updatedAt) || this.now() - updatedAt >= this.retryBackoffMs;
    }

    private completedReplacement(
        latest: RootMutationOperation | undefined,
        failure: AutomaticMaintenanceFailureState,
    ): boolean {
        return Boolean(
            latest
            && latest.id !== failure.operationId
            && (latest.action === "create" || latest.action === "reindex")
            && latest.phase === "completed"
        );
    }

    private retryDue(failure: AutomaticMaintenanceFailureState): boolean {
        return failure.classification === "retryable_external"
            && failure.retryAfterMs !== undefined
            && this.now() >= failure.retryAfterMs;
    }

    /**
     * A terminal create/reindex failure recorded before this runtime epoch
     * still owns the retry decision after a restart: a transient failure may
     * retry once its backoff window passed, while every other class waits for
     * a manual operation to replace it.
     */
    private durableFailureRetryAllowed(codebasePath: string): boolean {
        const latest = this.options.getOperation(codebasePath);
        if (
            !latest
            || !this.isTerminalFailure(latest)
            || (latest.action !== "create" && latest.action !== "reindex")
        ) {
            return true;
        }
        if (classifyFailure(latest) !== "retryable_external") return false;
        const updatedAt = Date.parse(latest.updatedAt);
        return !Number.isFinite(updatedAt) || this.now() - updatedAt >= this.retryBackoffMs;
    }

    private recordFailure(
        target: Map<string, AutomaticMaintenanceFailureState>,
        key: string,
        operationId: string,
        operation?: RootMutationOperation,
        error?: unknown,
        previousAttempts = 0,
    ): AutomaticMaintenanceFailureState {
        const classification = classifyFailure(operation, error);
        const attempts = classification === "retryable_external"
            ? Math.max(previousAttempts, target.get(key)?.attempts ?? 0) + 1
            : 1;
        const retryAfterMs = classification === "retryable_external"
            ? this.now() + Math.min(
                this.maxRetryBackoffMs,
                this.retryBackoffMs * Math.pow(2, Math.max(0, attempts - 1)),
            )
            : undefined;
        const failure = Object.freeze({
            operationId,
            classification,
            attempts,
            ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
        });
        target.set(key, failure);
        return failure;
    }

    private epochKey(codebasePath: string): string {
        return `${this.options.runtimeEpoch}\n${codebasePath}`;
    }
}
