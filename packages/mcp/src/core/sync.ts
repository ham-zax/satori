import { needsAdmissionUpgrade } from "@satori-code/core/integration";
import type { SearchWorkingTree } from "./working-tree-state.js";
import * as fs from "fs";
import { createHash } from "node:crypto";
import * as path from "path";
import chokidar, { FSWatcher } from "chokidar";
import type {
    SourceObservationDriver,
    SourceObservationEvent,
    SourceObservationLease,
    SourceObservationSnapshot,
    WatchPolicyWitness,
} from "./source-observation-driver.js";
import {
    AtomicIncrementalPublicationUnsupportedError,
    computeIndexPolicyControlSignature,
    isSourceObservationChangedError,
    readFileWitnessSync,
    Context,
    createIndexIgnoreMatcher,
    type IndexIgnoreMatcher,
    type PublicationRef,
} from "@satori-code/core";
import {
    RootMutationInProgressError,
    RootMutationRuntime,
    type MutationOperationPhase,
    type RootMutationActivity,
    type RootMutationExecution,
    type RootMutationOperation,
} from "@satori-code/core/integration";
import {
    BACKGROUND_FRESHNESS_THRESHOLD_MS,
    BACKGROUND_SYNC_INITIAL_DELAY_MS,
    BACKGROUND_SYNC_INTERVAL_MS,
    CONCURRENT_EDIT_RETRY_BASE_DELAY_MS,
    CONCURRENT_EDIT_RETRY_MAX_DELAY_MS,
    DEFAULT_MAX_WATCHED_CODEBASES,
    WATCHER_RETRY_BASE_DELAY_MS,
    WATCHER_RETRY_MAX_DELAY_MS,
    WATCHER_SYNC_QUIET_DELAY_MS,
    WATCHER_SYNC_MAX_DELAY_MS,
} from "../config.js";
import {
    SourceObservationState,
    type SourceCheckpointObservationSnapshot,
} from "./source-observation-state.js";

/** Completes one externally executed sync against the watcher state captured before it started. */
export interface ExternalSyncFlight {
    complete(): Promise<void>;
}

interface SyncManagerOptions {
    watchEnabled?: boolean;
    sourceObservation?: SourceObservationDriver;
    /** Maximum active watched roots retained concurrently (LRU eviction when exceeded). */
    maxWatchedCodebases?: number;
    now?: () => number;
    onSyncCompleted?: (
        codebasePath: string,
        stats: SyncStats,
        assertMutationCurrent: () => void,
    ) => Promise<void> | void;
    mutationRuntime: RootMutationRuntime;
    onLifecycleActivityChanged?: () => void;
    preparedReadObservationSource?: (codebasePath: string) => PreparedReadObservationResult | undefined;
    externalSyncFlightSource?: (codebasePath: string) => ExternalSyncFlight | undefined;
    /**
     * Runs the incremental sync for a held lease in a disposable process, so
     * sync memory is returned to the OS instead of staying in the host.
     * Omitted, the sync runs in-process.
     */
    runSyncInWorker?: (codebasePath: string, execution: RootMutationExecution) => Promise<SyncWorkerResult>;
}

/** Outcome a sync worker reports for the sync it ran. */
export type SyncWorkerResult = Readonly<{
    terminalPhase?: 'completed' | 'blocked';
    terminalProgress?: number;
    mode?: string;
    stats?: Readonly<{ added: number; removed: number; modified: number }>;
}>;

export type FreshnessDecisionMode =
    | 'synced'
    | 'skipped_recent'
    | 'skipped_source_unchanged'
    | 'coalesced'
    | 'skipped_indexing'
    | 'skipped_requires_reindex'
    | 'skipped_source_checkpoint_unavailable'
    | 'skipped_mutation_in_progress'
    | 'skipped_missing_path'
    | 'reconciled_ignore_change'
    | 'ignore_reload_failed'
    | 'served_previous_generation'
    | 'read_only';

export type SourceFreshnessAssessment =
    | {
        state: 'verified';
        reason: 'watcher_continuity' | 'exact_source_comparison' | 'full_source_comparison';
    }
    | {
        state: 'changed';
        reason: 'ignore_control_changed' | 'exact_source_comparison' | 'full_source_comparison';
    }
    | {
        // Live change tracking is simply not running for this root (disabled,
        // not started yet, or still starting). Reads serve the latest completed
        // index; nothing has failed, so this is reported apart from 'unverified'.
        state: 'index_snapshot';
        reason: LiveTrackingInactiveReason;
    }
    | {
        state: 'unverified';
        reason:
            | Exclude<PreparedReadObservationUnavailableReason, LiveTrackingInactiveReason>
            | 'source_checkpoint_probe_failed'
            | 'ignore_control_probe_failed'
            | 'exact_source_comparison_unavailable'
            | 'exact_source_comparison_failed'
            | 'full_source_comparison_unavailable'
            | 'full_source_comparison_failed';
    };

export interface FreshnessDecision {
    mode: FreshnessDecisionMode;
    checkedAt: string;
    thresholdMs: number;
    lastSyncAt?: string;
    ageMs?: number;
    stats?: { added: number; removed: number; modified: number };
    ignoreRulesVersion?: number;
    deletedFiles?: number;
    newlyIgnoredFiles?: number;
    addedFiles?: number;
    pendingAdds?: number;
    coalescedEdits?: number;
    durationMs?: number;
    errorMessage?: string;
    fallbackSyncExecuted?: boolean;
    fallbackStats?: { added: number; removed: number; modified: number };
    activeMutation?: RootMutationActivity;
    operation?: RootMutationOperation;
    checkpointStatus?: 'missing' | 'corrupt';
    servedCollection?: string;
    servedPublicationId?: string;
    servedGeneration?: number;
    pendingOperation?: {
        action: string;
        generation: number;
    };
    sourceFreshness?: SourceFreshnessAssessment;
}

export type FreshnessTriggerReason =
    | 'watcher_pending'
    | 'exact_compare_differs'
    | 'exact_compare_unavailable'
    | 'full_compare_differs'
    | 'full_compare_unavailable'
    | 'ignore_control_changed'
    | 'checkpoint_changed'
    | 'threshold_expired'
    | 'manual_zero_threshold';

export interface FreshnessTriggerInput {
    watcherPending?: boolean;
    exactComparison?: { status: string; changedPaths?: readonly string[] };
    fullComparison?: { status: string };
    ignoreControlChanged?: boolean;
    checkpointChanged?: boolean;
    thresholdMs?: number;
    timeSinceLastSyncMs?: number;
}

export function determineFreshnessTriggerReason(input: FreshnessTriggerInput): FreshnessTriggerReason {
    if (input.ignoreControlChanged) return 'ignore_control_changed';
    if (input.checkpointChanged) return 'checkpoint_changed';
    if (input.exactComparison?.status === 'differs') return 'exact_compare_differs';
    if (input.fullComparison?.status === 'differs') return 'full_compare_differs';
    if (input.watcherPending) return 'watcher_pending';
    if (input.exactComparison?.status === 'unavailable') return 'exact_compare_unavailable';
    if (input.fullComparison?.status === 'unavailable') return 'full_compare_unavailable';
    if (input.thresholdMs === 0) return 'manual_zero_threshold';
    return 'threshold_expired';
}

export type WatcherLifecycleState = 'starting' | 'ready' | 'failed' | 'stopped';
export type WatcherObservationCoverage = WatcherLifecycleState | 'disabled';
export type WatcherEventReason =
    | 'source_changed'
    | 'ignore_rules_changed'
    | 'directory_changed';

export type CandidateWatcherPolicy = Readonly<{
    policyHash: string;
    effectiveIgnorePatterns: readonly string[];
}>;

type WatcherRegistrationFlight = {
    cancelled: boolean;
    completion: Promise<void>;
};

export type WatcherBootstrapCapture = Readonly<{
    canonicalRoot: string;
    watcherGeneration: number;
    observedEventEpoch: number;
    candidatePolicyHash: string;
}>;

export type FullIndexSourceHandoffInput = Readonly<{
    capture: WatcherBootstrapCapture;
    publicationId: string;
    checkpointObservation: string;
}>;

export type FullIndexSourceHandoffBarrierInput = Readonly<{
    publicationId: string;
}>;

export interface WatcherObservationSnapshot {
    observedEventEpoch: number;
    comparedThroughEventEpoch: number;
    latestEpochByReason: Readonly<Record<WatcherEventReason, number>>;
    lastEventAt?: number;
    coverage: WatcherObservationCoverage;
    coverageGapSinceEpoch?: number;
    lastWatcherError?: string;
    pending: boolean;
}

const LIVE_TRACKING_INACTIVE_REASONS = [
    'watcher_disabled',
    'watcher_manager_not_started',
    'root_not_registered',
    'watcher_starting',
] as const;

type LiveTrackingInactiveReason = typeof LIVE_TRACKING_INACTIVE_REASONS[number];

function isLiveTrackingInactiveReason(
    reason: PreparedReadObservationUnavailableReason,
): reason is LiveTrackingInactiveReason {
    return (LIVE_TRACKING_INACTIVE_REASONS as readonly string[]).includes(reason);
}

export type PreparedReadObservationUnavailableReason =
    | 'watcher_disabled'
    | 'watcher_manager_not_started'
    | 'root_not_registered'
    | 'watcher_starting'
    | 'root_watcher_not_active'
    | 'watcher_failed'
    | 'watcher_event_pending'
    | 'watcher_observation_gap'
    | 'sync_active'
    | 'ignore_reconcile_active'
    | 'source_observation_failed'
    | 'checkpoint_unverified'
    | 'checkpoint_missing'
    | 'checkpoint_corrupt'
    | 'checkpoint_observation_mismatch';

export type PreparedReadObservation = {
    freshnessEpoch: number;
    watcherState: 'ready';
    checkpointObservation?: string;
};

export type PreparedReadObservationResult =
    | {
        available: true;
        observation: PreparedReadObservation;
    }
    | {
        available: false;
        reason: PreparedReadObservationUnavailableReason;
        freshnessEpoch: number;
        watcherState?: WatcherLifecycleState;
    };

export type PreparedReadWatcherDiagnostics = {
    configured: boolean;
    managerStarted: boolean;
    rootRegistered: boolean;
    watcherActive: boolean;
    lifecycleState?: WatcherLifecycleState;
    lastErrorCode?: string;
    lastErrorMessage?: string;
    failedAt?: string;
    nextRetryAt?: string;
    retryAttempts?: number;
    activeWatchedCount?: number;
    maxWatchedCount?: number;
    checkpointStatus:
        | 'valid'
        | 'missing'
        | 'corrupt'
        | 'observation_mismatch'
        | 'unverified';
};

export type BackgroundSyncRetryReason = 'source_observation_changed' | 'sync_failed' | 'requires_reindex';

export type BackgroundSyncRetryDiagnostics = Readonly<{
    reason: BackgroundSyncRetryReason;
    lastErrorMessage?: string;
    attempts: number;
    nextRetryAt: string;
}>;

type WatcherErrorRecord = {
    code: string;
    message: string;
    failedAt: number;
    nextRetryAt: number;
    attempts: number;
};

type BackgroundSyncRetryRecord = {
    retryAt: number;
    reason: BackgroundSyncRetryReason;
    lastErrorMessage?: string;
    attempts: number;
};

interface SyncExecutionOutcome {
    mode: Exclude<
        FreshnessDecisionMode,
        'skipped_recent' | 'skipped_source_unchanged' | 'skipped_source_checkpoint_unavailable' | 'read_only'
    >;
    stats?: SyncStats;
    activeMutation?: RootMutationActivity;
    operation?: RootMutationOperation;
    errorMessage?: string;
}

interface SyncStats {
    added: number;
    removed: number;
    modified: number;
    changedFiles: string[];
    navigationRecovery?: 'rebuilt' | 'failed';
    collectionName?: string;
    indexedFiles?: number;
    totalChunks?: number;
    indexStatus?: 'completed' | 'limit_reached';
}

type SourceFreshnessCheckpointEvidence = Awaited<
    ReturnType<Context['inspectSourceFreshnessCheckpoint']>
>;
type ValidSourceFreshnessCheckpointEvidence = Extract<
    SourceFreshnessCheckpointEvidence,
    { status: 'valid' }
>;
type SourceFreshnessCheckpointValidation =
    | { checkpoint: ValidSourceFreshnessCheckpointEvidence | null }
    | { failure: FreshnessDecision };

type WholeTreeSourceComparisonResult = Awaited<
    ReturnType<Context['compareSourceObservationToFreshnessCheckpoint']>
>;

interface RootWatcherObservation {
    observedEventEpoch: number;
    comparedThroughEventEpoch: number;
    latestEpochByReason: Map<WatcherEventReason, number>;
    lastEventAt?: number;
    coverage: WatcherObservationCoverage;
    /** Monotonic counter bumped on every coverage transition so scans across a gap never cache or share. */
    coverageEpoch?: number;
    coverageGapSinceEpoch?: number;
    lastWatcherError?: string;
    // A complete source comparison found differences against this checkpoint at
    // this event epoch. Valid only while coverage stays continuously ready in the
    // same watcher generation and coverage epoch: a gap or restart can miss events.
    differingComparison?: {
        publicationId: string;
        checkoutKey?: string;
        comparedEventEpoch: number;
        watcherGeneration: number;
        coverageEpoch: number;
        changedPaths?: readonly string[];
    };
}


export type SyncSourceObservationCheckpoint = Readonly<{
    canonicalRoot: string;
    observation: SourceObservationSnapshot;
    comparedThroughEventEpoch: number;
    latestEpochByReason: Readonly<Record<WatcherEventReason, number>>;
    coverageGapSinceEpoch?: number;
    lastEventAt?: number;
    lastSyncAt?: number;
    freshnessEpoch: number;
    checkpoint: SourceCheckpointObservationSnapshot;
}>;

type ComparisonStartSnapshot = Readonly<{
    observation: RootWatcherObservation | undefined;
    coverage: WatcherObservationCoverage | undefined;
    coverageEpoch: number;
    watcherGeneration: number;
    observedEventEpoch: number | undefined;
}>;

interface EnsureFreshnessOptions {
    reason?: 'default' | 'ignore_change';
    coalescedEdits?: number;
    skipIgnoreControlCheck?: boolean;
    preparedPublication?: PublicationRef;
    exactSourceComparisonPaths?: readonly string[];
    fullSourceComparison?: boolean;
    onSyncProgress?: (progress: {
        phase: string;
        current: number;
        total: number;
        percentage: number;
    }) => void;
    onPhaseTiming?: (
        phase:
            | 'checkpoint_proof'
            | 'exact_path_comparison'
            | 'incremental_publication'
            | 'publication_source_navigation_load'
            | 'publication_fork'
            | 'publication_payload_delta'
            | 'publication_navigation_checkpoint'
            | 'publication_navigation_delta'
            | 'publication_relationship_load'
            | 'publication_relationship_delta'
            | 'publication_sidecar_stage'
            | 'publication_checkpoint_stage'
            | 'publication_payload_count'
            | 'publication_activation',
        durationMs: number,
    ) => void;
}

// Git names additions, removals and moves even before watcher delivery. An edit
// to an already dirty path need not change that list, so bind it to its inode
// and nanosecond timestamps too. Larger or uncertain observations rescan.
function comparisonCheckoutKey(root: string, state?: SearchWorkingTree): string | undefined {
    if (!state?.available || !state.checkout?.commit || state.files.size > 256
        || state.checkout.dirty !== (state.files.size > 0)) return;
    const hash = createHash("sha256").update(state.checkout.commit);
    try {
        for (const file of [...state.files].sort()) {
            const {witness, stat} = readFileWitnessSync(path.join(root, file));
            if (stat && !stat.isFile()) return;
            hash.update("\0" + file + "\0");
            if (witness.exists) {
                hash.update([witness.dev, witness.ino, witness.size, witness.mtimeNs, witness.ctimeNs].join(":"));
            }
        }
        return hash.digest("hex");
    } catch {
        return;
    }
}

export type ReadFreshnessOptions = Pick<
    EnsureFreshnessOptions,
    'preparedPublication' | 'exactSourceComparisonPaths' | 'fullSourceComparison' | 'onPhaseTiming'
> & {
    // Search without a covering Git observation needs the current diff even on a quiet watcher.
    requireCurrentChangedPaths?: boolean;
    comparisonCheckout?: SearchWorkingTree;
    // Receives the paths a full source comparison found different from the publication.
    onSourceChangedPaths?: (paths: readonly string[]) => void;
};

type SyncExecutionRequest = Pick<
    EnsureFreshnessOptions,
    'exactSourceComparisonPaths' | 'onSyncProgress' | 'onPhaseTiming'
>;

type WatchIgnoreMatcher = IndexIgnoreMatcher & WatchPolicyWitness;

interface IgnoreReloadResult {
    previousMatcher?: IndexIgnoreMatcher;
    matcher: IndexIgnoreMatcher;
    version: number;
}

// v1 policy: only root-level control files trigger index-policy reconciliation.
const IGNORE_RULE_CONTROL_FILES = new Set(['.satoriignore', '.gitignore', 'satori.toml']);

function errorMessage(error: unknown, fallback = "unknown_error"): string {
    if (error instanceof Error && error.message) {
        return error.message;
    }
    if (typeof error === "string" && error.length > 0) {
        return error;
    }
    if (error === null || error === undefined) {
        return fallback;
    }
    return String(error);
}

function errorCode(error: unknown): string | undefined {
    if (typeof error !== "object" || error === null || !("code" in error)) {
        return undefined;
    }
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
}

export class SyncOperationError extends Error {
    public override readonly cause: unknown;

    constructor(
        message: string,
        public readonly operation: RootMutationOperation | undefined,
        options?: { cause?: unknown },
    ) {
        super(message);
        this.name = "SyncOperationError";
        this.cause = options?.cause;
    }
}

export class SyncManager {
    private context: Context;
    private activeSyncs: Map<string, Promise<SyncExecutionOutcome>> = new Map();
    private lastSyncTimes: Map<string, number> = new Map();
    private backgroundSyncTimer: NodeJS.Timeout | null = null;
    private backgroundSyncEnabled = false;
    private backgroundSyncFlight: Promise<void> | null = null;
    private backgroundPendingFirstEventAt: number | null = null;
    private backgroundSyncRetryState = new Map<string, BackgroundSyncRetryRecord>();
    private watcherModeStarted = false;
    private searchObservationOnly = false;
    private watchEnabled: boolean;
    private readonly maxWatchedCodebases: number;
    private watchedCodebases: Set<string> = new Set();
    private readonly watcherLastTouchedAt = new Map<string, number>();
    private provisionalWatchRoots?: Set<string>;
    private readonly unwatchingCodebases = new Map<string, number>();
    private watchers: Map<string, Pick<FSWatcher, 'close'>> = new Map();
    private readonly sourceObservation?: SourceObservationDriver;
    private readonly sourceObservationLeases = new Map<string, {
        lease: SourceObservationLease;
        snapshot?: SourceObservationSnapshot;
    }>();
    private readonly sourceObservationFlights = new Set<Promise<unknown>>();
    private readonly pendingSourceObservationCheckpoints = new Map<string, SyncSourceObservationCheckpoint>();
    private sourceObservationLifecycle = 0;
    private sourceObservationStopped = false;
    // A root has one registration owner until its async setup has settled.
    private pendingWatcherRegistrations: Map<string, WatcherRegistrationFlight> = new Map();
    // Keep a close owned and joinable after removing its watcher from the active map.
    private watcherCloseFlights: Map<string, Promise<void>> = new Map();
    private watcherLifecycleStates: Map<string, WatcherLifecycleState> = new Map();
    private watcherErrorCodes: Map<string, string> = new Map();
    private readonly watcherErrorDetails = new Map<string, WatcherErrorRecord>();
    /** Outlives reinstallation: backoff resets only after a watcher stayed up for WATCHER_RETRY_MAX_DELAY_MS. */
    private readonly watcherFailureStreaks = new Map<string, { attempts: number; installedAt?: number }>();
    private watcherIgnoreMatchers: Map<string, WatchIgnoreMatcher> = new Map();
    private watcherCandidatePolicies: Map<string, CandidateWatcherPolicy> = new Map();
    private watcherGenerations: Map<string, number> = new Map();
    private nextWatcherGeneration = 0;
    private ignoreRulesVersions: Map<string, number> = new Map();
    private activeIgnoreReconciles: Map<string, Promise<FreshnessDecision>> = new Map();
    private freshnessEpochs: Map<string, number> = new Map();
    private watcherObservations: Map<string, RootWatcherObservation> = new Map();
    private readonly activeSourceComparisons = new Map<string, Promise<WholeTreeSourceComparisonResult>>();
    private readonly sourceObservationState: SourceObservationState;
    private readonly now: () => number;
    private onSyncCompleted?: SyncManagerOptions['onSyncCompleted'];
    private readonly mutationRuntime: RootMutationRuntime;
    private readonly onLifecycleActivityChanged?: () => void;
    private readonly runSyncInWorker?: SyncManagerOptions['runSyncInWorker'];
    private readonly preparedReadObservationSource?: SyncManagerOptions['preparedReadObservationSource'];
    private readonly externalSyncFlightSource?: SyncManagerOptions['externalSyncFlightSource'];

    constructor(context: Context, options: SyncManagerOptions) {
        this.context = context;
        this.watchEnabled = options.watchEnabled === true;
        this.sourceObservation = options.sourceObservation;
        this.maxWatchedCodebases = SyncManager.resolveMaxWatchedCodebases(options.maxWatchedCodebases);
        this.now = options.now || (() => Date.now());
        this.onSyncCompleted = options.onSyncCompleted;
        this.mutationRuntime = options.mutationRuntime;
        this.onLifecycleActivityChanged = options.onLifecycleActivityChanged;
        this.runSyncInWorker = options.runSyncInWorker;
        this.preparedReadObservationSource = options.preparedReadObservationSource;
        this.externalSyncFlightSource = options.externalSyncFlightSource;
        this.sourceObservationState = new SourceObservationState({
            assertMutationCurrent: (root) => this.mutationRuntime.assertCurrent(root),
            hasCurrentWatcherCapture: (root, capture) => this.hasCurrentWatcherCapture(root, capture),
            coverWatcherObservation: (root, observedEventEpoch) => (
                this.coverWatcherObservation(root, observedEventEpoch)
            ),
            inspectSourceFreshnessCheckpoint: (root) => (
                this.context.inspectSourceFreshnessCheckpoint(root)
            ),
            getCurrentPublicationSourceObservation: (root) => (
                this.context.getCurrentPublicationSourceObservation(root)
            ),
            isPreparedReadAvailable: (root) => this.getPreparedReadObservation(root).available,
        });
        for (const root of this.selectInitialWatchedRoots(this.context.listCurrentPublications())) {
            this.watchedCodebases.add(root);
            this.watcherLastTouchedAt.set(root, this.now());
        }
    }

    private static resolveMaxWatchedCodebases(configured?: number): number {
        const raw = configured ?? (() => {
            const envValue = process.env.SATORI_MAX_WATCHED_CODEBASES?.trim();
            if (!envValue) return undefined;
            const parsed = Number.parseInt(envValue, 10);
            return Number.isFinite(parsed) ? parsed : undefined;
        })();
        const candidate = raw ?? DEFAULT_MAX_WATCHED_CODEBASES;
        return Math.max(1, Math.min(64, Math.floor(candidate)));
    }

    private selectInitialWatchedRoots(publications: readonly PublicationRef[]): string[] {
        if (publications.length <= this.maxWatchedCodebases) {
            return publications.map((publication) => this.canonicalWatcherRoot(publication.publication.canonicalRoot));
        }
        const ranked = publications.map((publication, index) => {
            const root = this.canonicalWatcherRoot(publication.publication.canonicalRoot);
            const createdAt = typeof publication.publication.createdAt === 'string'
                ? Date.parse(publication.publication.createdAt)
                : Number.NaN;
            return {
                root,
                alreadyWatched: this.watchedCodebases.has(root) ? 1 : 0,
                touchedAt: this.watcherLastTouchedAt.get(root) ?? 0,
                createdAt: Number.isFinite(createdAt) ? createdAt : 0,
                index,
            };
        });
        ranked.sort((left, right) => (
            right.alreadyWatched - left.alreadyWatched
            || right.touchedAt - left.touchedAt
            || right.createdAt - left.createdAt
            || left.index - right.index
        ));
        return ranked.slice(0, this.maxWatchedCodebases).map((entry) => entry.root);
    }

    private hasCurrentWatcherCapture(
        root: string,
        capture: WatcherBootstrapCapture,
    ): boolean {
        const observation = this.watcherObservations.get(root);
        return this.watchEnabled
            && this.watcherModeStarted
            && this.watchedCodebases.has(root)
            && this.watchers.has(root)
            && this.watcherLifecycleStates.get(root) === 'ready'
            && observation?.coverage === 'ready'
            && observation.observedEventEpoch >= capture.observedEventEpoch
            && this.watcherGenerations.get(root) === capture.watcherGeneration
            && this.watcherCandidatePolicies.get(root)?.policyHash === capture.candidatePolicyHash;
    }

    private bumpFreshnessEpoch(codebasePath: string): void {
        this.freshnessEpochs.set(codebasePath, (this.freshnessEpochs.get(codebasePath) ?? 0) + 1);
    }

    private canonicalWatcherRoot(codebasePath: string): string {
        return path.resolve(codebasePath);
    }

    private ensureWatcherObservation(
        codebasePath: string,
        coverage: WatcherObservationCoverage = this.watchEnabled ? 'starting' : 'disabled',
    ): RootWatcherObservation {
        const root = this.canonicalWatcherRoot(codebasePath);
        const existing = this.watcherObservations.get(root);
        if (existing) {
            return existing;
        }
        const observation: RootWatcherObservation = {
            observedEventEpoch: 0,
            comparedThroughEventEpoch: 0,
            latestEpochByReason: new Map(),
            coverage,
            coverageEpoch: 0,
            ...(coverage === 'ready' || coverage === 'disabled' ? {} : { coverageGapSinceEpoch: 0 }),
        };
        this.watcherObservations.set(root, observation);
        return observation;
    }

    private setWatcherCoverage(
        codebasePath: string,
        coverage: WatcherObservationCoverage,
        error?: string,
    ): void {
        const root = this.canonicalWatcherRoot(codebasePath);
        const observation = this.ensureWatcherObservation(root, coverage);
        if (observation.coverage !== coverage) {
            observation.coverageEpoch = (observation.coverageEpoch ?? 0) + 1;
        }
        observation.coverage = coverage;
        if (coverage === 'starting' || coverage === 'failed' || coverage === 'stopped') {
            observation.coverageGapSinceEpoch ??= observation.observedEventEpoch;
        }
        if (coverage !== 'ready') delete observation.differingComparison;
        if (error) {
            observation.lastWatcherError = error;
        } else if (coverage === 'starting' || coverage === 'ready') {
            delete observation.lastWatcherError;
        }
        if (coverage === 'disabled') {
            delete observation.coverageGapSinceEpoch;
            this.watcherLifecycleStates.delete(root);
        } else {
            this.watcherLifecycleStates.set(root, coverage);
        }
    }

    public recordWatcherEvent(
        codebasePath: string,
        reason: WatcherEventReason,
    ): number | null {
        const root = this.canonicalWatcherRoot(codebasePath);
        if (!this.watchEnabled || !this.watcherModeStarted || !this.canObserveRoot(root)) {
            return null;
        }
        const observation = this.ensureWatcherObservation(root);
        return this.recordWatcherEpoch(root, reason, observation.observedEventEpoch + 1);
    }

    private recordWatcherEpoch(root: string, reason: WatcherEventReason, epoch: number): number {
        const observation = this.ensureWatcherObservation(root);
        observation.observedEventEpoch = epoch;
        observation.latestEpochByReason.set(reason, observation.observedEventEpoch);
        observation.lastEventAt = this.now();
        this.bumpFreshnessEpoch(root);
        if (this.backgroundSyncEnabled) {
            this.backgroundPendingFirstEventAt ??= observation.lastEventAt;
            if (!this.backgroundSyncFlight) {
                this.scheduleBackgroundSync(this.pendingWatcherSyncDelay() ?? BACKGROUND_SYNC_INTERVAL_MS);
            }
        }
        return observation.observedEventEpoch;
    }

    public getWatcherObservation(codebasePath: string): WatcherObservationSnapshot {
        const root = this.canonicalWatcherRoot(codebasePath);
        const observation = this.watcherObservations.get(root) ?? {
            observedEventEpoch: 0,
            comparedThroughEventEpoch: 0,
            latestEpochByReason: new Map<WatcherEventReason, number>(),
            coverage: !this.watchEnabled
                ? 'disabled' as const
                : this.watcherErrorCodes.has(root)
                    ? 'failed' as const
                    : this.watcherModeStarted
                        ? 'starting' as const
                        : 'stopped' as const,
            ...(this.watchEnabled ? { coverageGapSinceEpoch: 0 } : {}),
            ...(this.watcherErrorCodes.get(root)
                ? { lastWatcherError: this.watcherErrorCodes.get(root) }
                : {}),
        };
        const latestEpochByReason = {
            source_changed: observation.latestEpochByReason.get('source_changed') ?? 0,
            ignore_rules_changed: observation.latestEpochByReason.get('ignore_rules_changed') ?? 0,
            directory_changed: observation.latestEpochByReason.get('directory_changed') ?? 0,
        };
        return {
            observedEventEpoch: observation.observedEventEpoch,
            comparedThroughEventEpoch: observation.comparedThroughEventEpoch,
            latestEpochByReason,
            ...(observation.lastEventAt !== undefined ? { lastEventAt: observation.lastEventAt } : {}),
            coverage: observation.coverage,
            ...(observation.coverageGapSinceEpoch !== undefined
                ? { coverageGapSinceEpoch: observation.coverageGapSinceEpoch }
                : {}),
            ...(observation.lastWatcherError ? { lastWatcherError: observation.lastWatcherError } : {}),
            pending: observation.observedEventEpoch > observation.comparedThroughEventEpoch
                || observation.coverageGapSinceEpoch !== undefined,
        };
    }


    public exportSourceObservations(): SyncSourceObservationCheckpoint[] {
        if (!this.sourceObservation) return [];
        if (this.getActiveLifecycleOperationCount() !== 0 || this.activeSourceComparisons.size !== 0) {
            throw new Error('Source observation checkpoint requires drained lifecycle work.');
        }
        const checkpoints: SyncSourceObservationCheckpoint[] = [...this.pendingSourceObservationCheckpoints]
            .filter(([root]) => !this.sourceObservationLeases.has(root))
            .map(([, checkpoint]) => structuredClone(checkpoint));
        for (const [root, owner] of this.sourceObservationLeases) {
            const native = owner.snapshot;
            const observation = this.watcherObservations.get(root);
            if (!native || !observation) continue;
            const lastSyncAt = this.lastSyncTimes.get(root);
            checkpoints.push({
                canonicalRoot: root,
                observation: { ...native },
                comparedThroughEventEpoch: observation.comparedThroughEventEpoch,
                latestEpochByReason: { ...this.getWatcherObservation(root).latestEpochByReason },
                ...(observation.coverageGapSinceEpoch !== undefined
                    ? { coverageGapSinceEpoch: observation.coverageGapSinceEpoch } : {}),
                ...(observation.lastEventAt !== undefined ? { lastEventAt: observation.lastEventAt } : {}),
                ...(lastSyncAt !== undefined ? { lastSyncAt } : {}),
                freshnessEpoch: this.freshnessEpochs.get(root) ?? 0,
                checkpoint: this.sourceObservationState.exportCheckpoint(root),
            });
        }
        return checkpoints.sort((left, right) => left.canonicalRoot < right.canonicalRoot ? -1 : left.canonicalRoot > right.canonicalRoot ? 1 : 0);
    }

    public async restoreSourceObservations(checkpoints: readonly SyncSourceObservationCheckpoint[]): Promise<void> {
        if (!this.sourceObservation || !this.watchEnabled || this.sourceObservationStopped) return;
        const lifecycle = this.sourceObservationLifecycle;
        const roots = new Set<string>();
        for (const saved of checkpoints) {
            if (
                !saved || typeof saved.canonicalRoot !== 'string'
                || this.canonicalWatcherRoot(saved.canonicalRoot) !== saved.canonicalRoot
                || roots.has(saved.canonicalRoot)
                || !saved.observation || !saved.checkpoint || !saved.latestEpochByReason
            ) throw new Error('Invalid source observation checkpoint.');
            roots.add(saved.canonicalRoot);
            const numbers = [
                saved.observation.generation, saved.observation.dirtyEpoch, saved.comparedThroughEventEpoch,
                saved.freshnessEpoch, ...Object.values(saved.latestEpochByReason),
                ...(saved.coverageGapSinceEpoch === undefined ? [] : [saved.coverageGapSinceEpoch]),
                ...(saved.lastEventAt === undefined ? [] : [saved.lastEventAt]),
                ...(saved.lastSyncAt === undefined ? [] : [saved.lastSyncAt]),
            ];
            if (
                numbers.some(value => !Number.isSafeInteger(value) || value < 0)
                || typeof saved.observation.ready !== 'boolean'
                || typeof saved.observation.coverageLost !== 'boolean'
                || saved.comparedThroughEventEpoch > saved.observation.dirtyEpoch
                || Object.values(saved.latestEpochByReason).some(epoch => epoch > saved.observation.dirtyEpoch)
                || (saved.coverageGapSinceEpoch !== undefined && saved.coverageGapSinceEpoch > saved.observation.dirtyEpoch)
                || (saved.observation.coverageLost && saved.coverageGapSinceEpoch === undefined)
                || (saved.checkpoint.status !== undefined && !['valid', 'missing', 'corrupt'].includes(saved.checkpoint.status))
                || (saved.checkpoint.observationToken !== undefined && (typeof saved.checkpoint.observationToken !== 'string' || !saved.checkpoint.observationToken))
                || (saved.checkpoint.status === 'valid' && !saved.checkpoint.observationToken)
                || (saved.checkpoint.handoffBarrier !== undefined
                    && (typeof saved.checkpoint.handoffBarrier?.publicationId !== 'string' || !saved.checkpoint.handoffBarrier.publicationId.trim()))
            ) throw new Error('Invalid source observation checkpoint bounds.');
        }
        for (const saved of checkpoints) {
            if (lifecycle !== this.sourceObservationLifecycle || this.sourceObservationStopped) return;
            const root = saved.canonicalRoot;
            const owner = this.sourceObservationLeases.get(root);
            const observation = this.watcherObservations.get(root);
            if (!owner || !observation) {
                if (!this.pendingSourceObservationCheckpoints.has(root)) {
                    this.pendingSourceObservationCheckpoints.set(root, structuredClone(saved));
                }
                continue;
            }
            this.pendingSourceObservationCheckpoints.delete(root);
            // A newly acquired proof or mutation barrier supersedes a staged old-engine observation.
            if (this.sourceObservationState.getCheckpointStatus(root) !== undefined
                || this.sourceObservationState.hasHandoffBarrier(root)) continue;
            const stillCurrent = () => {
                const current = owner.snapshot;
                return lifecycle === this.sourceObservationLifecycle && this.watcherModeStarted
                    && this.watchedCodebases.has(root) && this.sourceObservationLeases.get(root) === owner
                    && this.watchers.get(root) === owner.lease
                    && this.watcherObservations.get(root) === observation
                    && current?.ready === true && saved.observation.ready
                    && current.generation === saved.observation.generation
                    && current.dirtyEpoch === saved.observation.dirtyEpoch
                    && current.coverageLost === saved.observation.coverageLost;
            };
            const restored = await this.ownSourceObservationWork(() => this.sourceObservationState.restoreCheckpoint(
                root, saved.checkpoint, stillCurrent,
                () => lifecycle === this.sourceObservationLifecycle && this.watchedCodebases.has(root)
                    && this.sourceObservationLeases.get(root) === owner && this.watchers.get(root) === owner.lease,
            ));
            if (!restored || !stillCurrent()) continue;
            observation.comparedThroughEventEpoch = saved.comparedThroughEventEpoch;
            observation.latestEpochByReason = new Map(Object.entries(saved.latestEpochByReason) as Array<[WatcherEventReason, number]>);
            if (saved.coverageGapSinceEpoch === undefined) delete observation.coverageGapSinceEpoch;
            else observation.coverageGapSinceEpoch = saved.coverageGapSinceEpoch;
            if (saved.lastEventAt === undefined) delete observation.lastEventAt;
            else observation.lastEventAt = saved.lastEventAt;
            if (saved.lastSyncAt !== undefined) this.lastSyncTimes.set(root, saved.lastSyncAt);
            this.freshnessEpochs.set(root, Math.max(this.freshnessEpochs.get(root) ?? 0, saved.freshnessEpoch));
        }
    }

    private captureWatcherFlightEpoch(codebasePath: string): number | undefined {
        const observation = this.watcherObservations.get(this.canonicalWatcherRoot(codebasePath));
        if (!observation) return undefined;
        return observation.observedEventEpoch;
    }

    /**
     * Captures the exact watcher observation that a completed full-index
     * candidate may later hand off to the prepared-source authority.
     */
    public captureWatcherBootstrap(
        codebasePath: string,
        candidatePolicyHash: string,
    ): WatcherBootstrapCapture | undefined {
        const root = this.canonicalWatcherRoot(codebasePath);
        const observation = this.watcherObservations.get(root);
        const watcherGeneration = this.watcherGenerations.get(root);
        const candidatePolicy = this.watcherCandidatePolicies.get(root);
        if (
            !this.watchEnabled
            || !this.watcherModeStarted
            || !this.watchedCodebases.has(root)
            || !this.canObserveRoot(root)
            || !this.watchers.has(root)
            || this.watcherLifecycleStates.get(root) !== 'ready'
            || observation?.coverage !== 'ready'
            || watcherGeneration === undefined
            || candidatePolicy?.policyHash !== candidatePolicyHash
        ) {
            return undefined;
        }
        return Object.freeze({
            canonicalRoot: root,
            watcherGeneration,
            observedEventEpoch: observation.observedEventEpoch,
            candidatePolicyHash,
        });
    }

    public beginFullIndexSourceHandoff(
        codebasePath: string,
        input: FullIndexSourceHandoffBarrierInput,
    ): void {
        const root = this.canonicalWatcherRoot(codebasePath);
        this.sourceObservationState.beginHandoff(root, input);
    }

    public rejectFullIndexSourceHandoff(
        codebasePath: string,
        input: FullIndexSourceHandoffBarrierInput,
    ): boolean {
        const root = this.canonicalWatcherRoot(codebasePath);
        return this.sourceObservationState.rejectHandoff(root, input);
    }

    public finishUncapturedFullIndex(codebasePath: string, input: FullIndexSourceHandoffBarrierInput): void {
        const root = this.canonicalWatcherRoot(codebasePath);
        // Throttle periodic work only. An uncaptured publication never proves watcher
        // continuity, and a starting watcher still has a gap requiring comparison.
        if (this.sourceObservationState.rejectHandoff(root, input) && !this.watchEnabled) {
            this.lastSyncTimes.set(root, this.now());
        }
    }

    private supersedeFullIndexSourceHandoffAfterSync(
        codebasePath: string,
        publicationId: string | undefined,
    ): boolean {
        const root = this.canonicalWatcherRoot(codebasePath);
        return this.sourceObservationState.supersedeHandoffAfterSync(root, publicationId);
    }

    /**
     * Binds an already-proven completed generation/checkpoint to the watcher
     * observation captured for the same candidate. This deliberately bypasses
     * ordinary current-Publication checkpoint lookup because the candidate is
     * not current until this handoff succeeds or fails closed.
     */
    public async completeFullIndexSourceHandoff(
        codebasePath: string,
        input: FullIndexSourceHandoffInput,
    ): Promise<boolean> {
        const root = this.canonicalWatcherRoot(codebasePath);
        const completed = await this.sourceObservationState.completeHandoff(root, input);
        // A proven full-index Publication is as fresh as a committed sync; without
        // this the first periodic pass sees no sync time and republishes unchanged source.
        if (completed) this.lastSyncTimes.set(root, this.now());
        return completed;
    }

    private hasPendingWatcherObservation(codebasePath: string): boolean {
        const observation = this.watcherObservations.get(this.canonicalWatcherRoot(codebasePath));
        if (
            !observation
            || observation.coverage === 'failed'
            || observation.coverage === 'disabled'
            || observation.coverage === 'stopped'
        ) {
            return false;
        }
        return observation.observedEventEpoch > observation.comparedThroughEventEpoch
            || observation.coverageGapSinceEpoch !== undefined;
    }

    private async coverWatcherObservation(codebasePath: string, flightEpoch: number | undefined): Promise<void> {
        if (flightEpoch === undefined) return;
        const root = this.canonicalWatcherRoot(codebasePath);
        const observation = this.watcherObservations.get(root);
        if (!observation) return;
        if (this.sourceObservation) {
            const owner = this.sourceObservationLeases.get(root);
            const captured = owner?.snapshot;
            if (!owner || !captured?.ready || captured.dirtyEpoch !== flightEpoch) return;
            try {
                const receipt = await this.ownSourceObservationWork(() => owner.lease.acknowledge({
                    generation: captured.generation, dirtyEpoch: flightEpoch,
                }));
                if (this.sourceObservationLeases.get(root) !== owner) return;
                this.applySourceObservation(root, owner, receipt.observation);
                const current = owner.snapshot!;
                if (
                    !receipt.accepted || !current.ready || current.coverageLost
                    || current.generation !== captured.generation || current.dirtyEpoch !== flightEpoch
                    || this.watcherObservations.get(root) !== observation
                ) return;
            } catch (error) {
                if (this.sourceObservationLeases.get(root) === owner) await this.handleWatcherError(root, error);
                return;
            }
        }
        observation.comparedThroughEventEpoch = Math.max(
            observation.comparedThroughEventEpoch,
            flightEpoch,
        );
        for (const [reason, latestEpoch] of observation.latestEpochByReason.entries()) {
            if (latestEpoch <= observation.comparedThroughEventEpoch) {
                observation.latestEpochByReason.delete(reason);
            }
        }
        if (
            observation.coverage === 'ready'
            && observation.coverageGapSinceEpoch !== undefined
            && observation.coverageGapSinceEpoch <= observation.comparedThroughEventEpoch
        ) {
            delete observation.coverageGapSinceEpoch;
        }
    }

    public getPreparedReadObservation(codebasePath: string): PreparedReadObservationResult {
        const root = this.canonicalWatcherRoot(codebasePath);
        const freshnessEpoch = this.freshnessEpochs.get(root) ?? 0;
        const unavailable = (
            reason: PreparedReadObservationUnavailableReason,
        ): PreparedReadObservationResult => ({
            available: false,
            reason,
            freshnessEpoch,
            ...(this.watcherLifecycleStates.get(root)
                ? { watcherState: this.watcherLifecycleStates.get(root) }
                : {}),
        });
        if (!this.watchEnabled) return unavailable('watcher_disabled');
        if (!this.watcherModeStarted) return unavailable('watcher_manager_not_started');
        if (!this.watchedCodebases.has(root)) return unavailable('root_not_registered');
        if (this.watcherErrorCodes.has(root)) return unavailable('watcher_failed');
        const watcherState = this.watcherLifecycleStates.get(root);
        if (watcherState === 'starting') return unavailable('watcher_starting');
        if (watcherState !== 'ready' || !this.watchers.has(root)) {
            return unavailable('root_watcher_not_active');
        }
        const watcherObservation = this.watcherObservations.get(root);
        if (watcherObservation?.coverageGapSinceEpoch !== undefined) {
            return unavailable('watcher_observation_gap');
        }
        if (
            watcherObservation
            && watcherObservation.observedEventEpoch > watcherObservation.comparedThroughEventEpoch
        ) {
            return unavailable('watcher_event_pending');
        }
        if (this.activeSyncs.has(root)) return unavailable('sync_active');
        if (this.activeIgnoreReconciles.has(root)) return unavailable('ignore_reconcile_active');
        if (this.sourceObservationState.hasHandoffBarrier(root)) return unavailable('checkpoint_unverified');

        const checkpointInspectionSupported = typeof this.context.inspectSourceFreshnessCheckpoint === 'function';
        const checkpointObservation = this.sourceObservationState.getCheckpointObservation(root);
        const currentCheckpointObservation = this.context.getCurrentPublicationSourceObservation(root);
        const checkpointStatus = this.sourceObservationState.getCheckpointStatus(root);
        if (checkpointInspectionSupported && checkpointStatus === 'missing') {
            return unavailable('checkpoint_missing');
        }
        if (checkpointInspectionSupported && checkpointStatus === 'corrupt') {
            return unavailable('checkpoint_corrupt');
        }
        if (checkpointInspectionSupported && checkpointStatus !== 'valid') {
            return unavailable('checkpoint_unverified');
        }
        if (checkpointInspectionSupported && (!checkpointObservation || !currentCheckpointObservation)) {
            return unavailable('checkpoint_observation_mismatch');
        }
        if (checkpointInspectionSupported && currentCheckpointObservation !== checkpointObservation) {
            return unavailable('checkpoint_observation_mismatch');
        }
        return {
            available: true,
            observation: {
                freshnessEpoch,
                watcherState: 'ready',
                ...(checkpointObservation ? { checkpointObservation } : {}),
            },
        };
    }

    public getPreparedReadDiagnostics(codebasePath: string): PreparedReadWatcherDiagnostics {
        const root = this.canonicalWatcherRoot(codebasePath);
        const checkpointState = this.sourceObservationState.hasHandoffBarrier(root)
            ? 'unverified' as const
            : this.sourceObservationState.getCheckpointStatus(root) ?? 'unverified';
        const checkpointObservation = this.sourceObservationState.getCheckpointObservation(root);
        const registeredCheckpointObservation = typeof this.context.getCurrentPublicationSourceObservation === 'function'
            ? this.context.getCurrentPublicationSourceObservation(root)
            : undefined;
        const checkpointStatus = checkpointState === 'valid'
            && (!checkpointObservation || registeredCheckpointObservation !== checkpointObservation)
            ? 'observation_mismatch'
            : checkpointState;
        const lifecycleState = this.watcherLifecycleStates.get(root);
        const lastErrorCode = this.watcherErrorCodes.get(root);
        const errorDetail = this.watcherErrorDetails.get(root);
        return {
            configured: this.watchEnabled,
            managerStarted: this.watcherModeStarted,
            rootRegistered: this.watchedCodebases.has(root),
            watcherActive: lifecycleState === 'ready' && this.watchers.has(root),
            ...(lifecycleState ? { lifecycleState } : {}),
            ...(lastErrorCode ? { lastErrorCode } : {}),
            ...(errorDetail ? {
                lastErrorMessage: errorDetail.message,
                failedAt: new Date(errorDetail.failedAt).toISOString(),
                nextRetryAt: new Date(errorDetail.nextRetryAt).toISOString(),
                retryAttempts: errorDetail.attempts,
            } : {}),
            activeWatchedCount: this.watchers.size,
            maxWatchedCount: this.maxWatchedCodebases,
            checkpointStatus,
        };
    }

    public getBackgroundSyncRetryDiagnostics(codebasePath: string): BackgroundSyncRetryDiagnostics | undefined {
        const root = this.canonicalWatcherRoot(codebasePath);
        const retry = this.backgroundSyncRetryState.get(root);
        if (!retry) return undefined;
        return {
            reason: retry.reason,
            ...(retry.lastErrorMessage && { lastErrorMessage: retry.lastErrorMessage }),
            attempts: retry.attempts,
            nextRetryAt: new Date(retry.retryAt).toISOString(),
        };
    }

    private async inspectSourceFreshnessCheckpoint(
        codebasePath: string,
        preparedPublication?: PublicationRef,
    ) {
        const publication = preparedPublication ?? this.context.getCurrentPublication(codebasePath) ?? undefined;
        if (!publication || publication.publication.status !== 'complete') return null;
        return this.context.inspectSourceFreshnessCheckpoint(
            codebasePath,
            preparedPublication,
        );
    }

    private async validateSourceFreshnessCheckpoint(
        codebasePath: string,
        checkedAt: string,
        thresholdMs: number,
        preparedPublication?: PublicationRef,
    ): Promise<SourceFreshnessCheckpointValidation> {
        const checkpointEvidence = await this.inspectSourceFreshnessCheckpoint(
            codebasePath,
            preparedPublication,
        );
        if (checkpointEvidence?.status === 'valid') {
            const previousObservation = this.sourceObservationState.recordValidCheckpointObservation(
                codebasePath,
                checkpointEvidence.observationToken,
            );
            if (previousObservation && previousObservation !== checkpointEvidence.observationToken) {
                this.bumpFreshnessEpoch(codebasePath);
            }
            return { checkpoint: checkpointEvidence };
        }
        if (!checkpointEvidence) return { checkpoint: null };

        this.sourceObservationState.recordUnavailableCheckpoint(codebasePath, checkpointEvidence.status);
        this.lastSyncTimes.delete(codebasePath);
        this.bumpFreshnessEpoch(codebasePath);
        return {
            failure: {
                mode: 'skipped_source_checkpoint_unavailable',
                checkedAt,
                thresholdMs,
                checkpointStatus: checkpointEvidence.status,
                errorMessage: checkpointEvidence.message,
            },
        };
    }

    private getLiveOperation(codebasePath: string): RootMutationOperation | undefined {
        return this.mutationRuntime.getCurrentOperation(codebasePath);
    }

    private publishOperationPhase(
        codebasePath: string,
        phase: MutationOperationPhase,
        update: { progress?: number; error?: string } = {},
    ): RootMutationOperation {
        return this.mutationRuntime.updateCurrentOperation(codebasePath, phase, update);
    }

    private resolveFullSourceComparator():
        | ((codebasePath: string, publication?: PublicationRef) => Promise<WholeTreeSourceComparisonResult>)
        | undefined {
        // Prefer stat-reusing observation (reuses sealed checkpoint size/mtime/ctime
        // and hashes only changed/unseen paths) over forceFullHash re-hashing of the
        // entire tree; fall back to compareAllSourceToFreshnessCheckpoint when a
        // caller/test only provides that hook.
        if (typeof this.context.compareSourceObservationToFreshnessCheckpoint === 'function') {
            return this.context.compareSourceObservationToFreshnessCheckpoint;
        }
        if (typeof this.context.compareAllSourceToFreshnessCheckpoint === 'function') {
            return this.context.compareAllSourceToFreshnessCheckpoint;
        }
        return undefined;
    }

    private captureComparisonStartSnapshot(codebasePath: string): ComparisonStartSnapshot {
        const observation = this.watcherObservations.get(codebasePath);
        return {
            observation,
            coverage: observation?.coverage,
            coverageEpoch: observation?.coverageEpoch ?? 0,
            watcherGeneration: this.watcherGenerations.get(codebasePath) ?? 0,
            observedEventEpoch: observation?.observedEventEpoch,
        };
    }

    private runCoalescedWholeTreeComparison(
        codebasePath: string,
        publicationId: string | undefined,
        start: ComparisonStartSnapshot,
        comparator: (
            codebasePath: string,
            publication?: PublicationRef,
        ) => Promise<WholeTreeSourceComparisonResult>,
        sourcePublication: PublicationRef | undefined,
        checkoutKey?: string,
    ): Promise<WholeTreeSourceComparisonResult> {
        // Only share an in-flight scan when coverage is continuously ready: during a
        // coverage gap ('starting', etc.), file edits do not bump observedEventEpoch,
        // so sharing a scan started earlier could return a stale file list.
        if (start.coverage !== 'ready' || start.observedEventEpoch === undefined) {
            return Promise.resolve().then(() => comparator.call(
                this.context,
                codebasePath,
                sourcePublication,
            ));
        }
        const key = `${codebasePath}\0${publicationId ?? ''}\0${start.watcherGeneration}\0${start.coverageEpoch}\0${start.observedEventEpoch}\0${checkoutKey ?? ""}`;
        const existing = this.activeSourceComparisons.get(key);
        if (existing) {
            return existing;
        }
        const flight = Promise.resolve().then(() => comparator.call(
            this.context,
            codebasePath,
            sourcePublication,
        ));
        this.activeSourceComparisons.set(key, flight);
        const cleanup = () => {
            if (this.activeSourceComparisons.get(key) === flight) {
                this.activeSourceComparisons.delete(key);
            }
        };
        flight.then(cleanup, cleanup);
        return flight;
    }

    private recordDifferingComparison(
        codebasePath: string,
        start: ComparisonStartSnapshot,
        comparedPublicationId: string | undefined,
        changedPaths?: readonly string[],
        checkoutKey?: string,
    ): void {
        const observation = start.observation;
        // Record only when the comparison both started and finished under continuous
        // 'ready' coverage of the same watcher generation, coverage epoch, and event
        // epoch. A scan that began during a coverage gap may have missed edits before
        // 'ready' was emitted.
        if (
            observation !== undefined
            && start.coverage === 'ready'
            && start.observedEventEpoch !== undefined
            && this.watcherObservations.get(codebasePath) === observation
            && observation.coverage === 'ready'
            && (observation.coverageEpoch ?? 0) === start.coverageEpoch
            && (this.watcherGenerations.get(codebasePath) ?? 0) === start.watcherGeneration
            && observation.observedEventEpoch === start.observedEventEpoch
            && comparedPublicationId !== undefined
        ) {
            observation.differingComparison = {
                publicationId: comparedPublicationId,
                checkoutKey,
                comparedEventEpoch: start.observedEventEpoch,
                watcherGeneration: start.watcherGeneration,
                coverageEpoch: start.coverageEpoch,
                ...(changedPaths ? { changedPaths: [...changedPaths] } : {}),
            };
        }
    }

    /**
     * Read-only freshness assessment for ordinary search/navigation requests.
     *
     * This may inspect source/checkpoint state and advance watcher proof only
     * when a source comparison proves equality. It never starts, joins, or
     * awaits Publication mutation.
     */
    public async assessReadFreshness(
        codebasePath: string,
        thresholdMs: number = 60000,
        options: ReadFreshnessOptions = {},
    ): Promise<FreshnessDecision> {
        codebasePath = this.canonicalWatcherRoot(codebasePath);
        const flightEpoch = this.captureWatcherFlightEpoch(codebasePath);
        const checkedAtMs = this.now();
        const checkedAt = new Date(checkedAtMs).toISOString();
        const sourcePublication = options.preparedPublication
            ?? this.context.getCurrentPublication(codebasePath)
            ?? undefined;
        const lastSync = this.lastSyncTimes.get(codebasePath);
        const withReadMetadata = (
            decision: Omit<FreshnessDecision, 'checkedAt' | 'thresholdMs'>,
        ): FreshnessDecision => ({
            ...decision,
            checkedAt,
            thresholdMs,
            ...(lastSync !== undefined
                ? {
                    lastSyncAt: new Date(lastSync).toISOString(),
                    ageMs: Math.max(0, checkedAtMs - lastSync),
                }
                : {}),
        });

        let checkpointValidation: SourceFreshnessCheckpointValidation;
        try {
            const checkpointValidationStartedAt = Date.now();
            checkpointValidation = await this.validateSourceFreshnessCheckpoint(
                codebasePath,
                checkedAt,
                thresholdMs,
                sourcePublication,
            );
            options.onPhaseTiming?.(
                'checkpoint_proof',
                Math.max(0, Date.now() - checkpointValidationStartedAt),
            );
        } catch (error) {
            return withReadMetadata({
                mode: 'read_only',
                errorMessage: errorMessage(error),
                sourceFreshness: {
                    state: 'unverified',
                    reason: 'source_checkpoint_probe_failed',
                },
            });
        }
        if ('failure' in checkpointValidation) {
            return {
                ...checkpointValidation.failure,
                ...(lastSync !== undefined
                    ? {
                        lastSyncAt: new Date(lastSync).toISOString(),
                        ageMs: Math.max(0, checkedAtMs - lastSync),
                    }
                    : {}),
                sourceFreshness: {
                    state: 'unverified',
                    reason: checkpointValidation.failure.checkpointStatus === 'corrupt'
                        ? 'checkpoint_corrupt'
                        : 'checkpoint_missing',
                },
            };
        }

        try {
            const acceptedIgnoreControlSignature = sourcePublication?.publication.policy.controlSignature;
            if (
                typeof acceptedIgnoreControlSignature === 'string'
                && acceptedIgnoreControlSignature !== await this.computeIgnoreControlSignature(codebasePath)
            ) {
                return withReadMetadata({
                    mode: 'read_only',
                    sourceFreshness: {
                        state: 'changed',
                        reason: 'ignore_control_changed',
                    },
                });
            }
        } catch (error) {
            return withReadMetadata({
                mode: 'read_only',
                errorMessage: errorMessage(error),
                sourceFreshness: {
                    state: 'unverified',
                    reason: 'ignore_control_probe_failed',
                },
            });
        }

        const comparedPublicationId = checkpointValidation.checkpoint?.publicationId;
        // Live lookup so watcher events or coverage transitions during earlier awaits
        // invalidate any previously cached differing comparison before reuse.
        const getCurrentDifferingComparison = (): RootWatcherObservation['differingComparison'] | undefined => {
            const currentObservation = this.watcherObservations.get(codebasePath);
            const currentGeneration = this.watcherGenerations.get(codebasePath) ?? 0;
            if (
                currentObservation?.coverage !== 'ready'
                || comparedPublicationId === undefined
                || currentObservation.differingComparison?.publicationId !== comparedPublicationId
                || currentObservation.differingComparison.comparedEventEpoch !== currentObservation.observedEventEpoch
                || currentObservation.differingComparison.watcherGeneration !== currentGeneration
                || currentObservation.differingComparison.coverageEpoch !== (currentObservation.coverageEpoch ?? 0)
            ) {
                return undefined;
            }
            return currentObservation.differingComparison;
        };
        if (
            options.fullSourceComparison !== true
            // A navigation-only manager records a gap on first touch. Before
            // watcher startup no scan can close it or prove live continuity.
            && this.watcherModeStarted
            && !getCurrentDifferingComparison()
            && this.hasPendingWatcherObservation(codebasePath)
        ) {
            const compareSourceObservation = this.context.compareSourceObservationToFreshnessCheckpoint;
            if (typeof compareSourceObservation === 'function') {
                const start = this.captureComparisonStartSnapshot(codebasePath);
                if (start.observedEventEpoch !== undefined) {
                    try {
                        const observationComparisonStartedAt = Date.now();
                        const comparison = await this.runCoalescedWholeTreeComparison(
                            codebasePath,
                            comparedPublicationId,
                            start,
                            compareSourceObservation,
                            sourcePublication,
                        );
                        options.onPhaseTiming?.(
                            'exact_path_comparison',
                            Math.max(0, Date.now() - observationComparisonStartedAt),
                        );
                        if (comparison.status === 'matches') {
                            // Cover only watcher events captured before this complete source
                            // observation. Later events remain pending and still invalidate reads.
                            await this.coverWatcherObservation(codebasePath, start.observedEventEpoch);
                        }
                        if (comparison.status === 'differs') {
                            this.recordDifferingComparison(
                                codebasePath,
                                start,
                                comparedPublicationId,
                                comparison.changedPaths,
                            );
                        }
                    } catch {
                        // Preserve the existing fail-closed watcher_event_pending result.
                    }
                }
            }
        }

        let exactMatched = false;
        let exactComparisonUnverifiedReason:
            | 'exact_source_comparison_unavailable'
            | 'exact_source_comparison_failed'
            | undefined;
        const exactSourceComparisonPaths = options.exactSourceComparisonPaths;
        if (exactSourceComparisonPaths && exactSourceComparisonPaths.length > 0) {
            const compareSourcePaths = this.context.compareSourcePathsToFreshnessCheckpoint;
            if (typeof compareSourcePaths !== 'function') {
                exactComparisonUnverifiedReason = 'exact_source_comparison_unavailable';
            } else {
                try {
                    const exactComparisonStartedAt = Date.now();
                    const comparison = await compareSourcePaths.call(
                        this.context,
                        codebasePath,
                        exactSourceComparisonPaths,
                        sourcePublication,
                    );
                    options.onPhaseTiming?.(
                        'exact_path_comparison',
                        Math.max(0, Date.now() - exactComparisonStartedAt),
                    );
                    if (comparison.status === 'differs') {
                        return withReadMetadata({
                            mode: 'read_only',
                            sourceFreshness: {
                                state: 'changed',
                                reason: 'exact_source_comparison',
                            },
                        });
                    }
                    if (comparison.status === 'matches') {
                        exactMatched = true;
                    } else {
                        exactComparisonUnverifiedReason = 'exact_source_comparison_unavailable';
                    }
                } catch {
                    exactComparisonUnverifiedReason = 'exact_source_comparison_failed';
                }
            }
        }

        let fullMatched = false;
        if (options.fullSourceComparison === true) {
            const checkoutKey = comparisonCheckoutKey(codebasePath, options.comparisonCheckout);
            const currentDifferingComparison = getCurrentDifferingComparison();
            if (currentDifferingComparison && (!options.requireCurrentChangedPaths
                || (checkoutKey && currentDifferingComparison.checkoutKey === checkoutKey
                    && currentDifferingComparison.changedPaths?.length))) {
                const cachedChangedPaths = currentDifferingComparison.changedPaths;
                if (cachedChangedPaths) options.onSourceChangedPaths?.(cachedChangedPaths);
                return withReadMetadata({
                    mode: 'read_only',
                    sourceFreshness: {
                        state: 'changed',
                        reason: 'full_source_comparison',
                    },
                });
            }
            const compareFullSource = this.resolveFullSourceComparator();
            if (!compareFullSource) {
                return withReadMetadata({
                    mode: 'read_only',
                    sourceFreshness: {
                        state: 'unverified',
                        reason: 'full_source_comparison_unavailable',
                    },
                });
            }
            try {
                const fullComparisonStartedAt = Date.now();
                const start = this.captureComparisonStartSnapshot(codebasePath);
                const comparison = await this.runCoalescedWholeTreeComparison(
                    codebasePath,
                    comparedPublicationId,
                    start,
                    compareFullSource,
                    sourcePublication,
                    checkoutKey,
                );
                options.onPhaseTiming?.(
                    'exact_path_comparison',
                    Math.max(0, Date.now() - fullComparisonStartedAt),
                );
                if (comparison.status === 'differs') {
                    this.recordDifferingComparison(
                        codebasePath,
                        start,
                        comparedPublicationId,
                        comparison.changedPaths,
                        checkoutKey && comparisonCheckoutKey(codebasePath, options.comparisonCheckout) === checkoutKey
                            ? checkoutKey : undefined,
                    );
                    if (comparison.changedPaths) options.onSourceChangedPaths?.(comparison.changedPaths);
                    return withReadMetadata({
                        mode: 'read_only',
                        sourceFreshness: {
                            state: 'changed',
                            reason: 'full_source_comparison',
                        },
                    });
                }
                if (comparison.status === 'unavailable') {
                    return withReadMetadata({
                        mode: 'read_only',
                        sourceFreshness: {
                            state: 'unverified',
                            reason: 'full_source_comparison_unavailable',
                        },
                    });
                }
                fullMatched = true;
                await this.coverWatcherObservation(codebasePath, start.observedEventEpoch);
                // A whole-tree match proves what a no-op sync would; without this
                // the first periodic pass after a restart republishes unchanged source.
                this.lastSyncTimes.set(codebasePath, checkedAtMs);
            } catch (error) {
                return withReadMetadata({
                    mode: 'read_only',
                    errorMessage: errorMessage(error),
                    sourceFreshness: {
                        state: 'unverified',
                        reason: 'full_source_comparison_failed',
                    },
                });
            }
        } else if (exactMatched && !this.hasPendingWatcherObservation(codebasePath)) {
            await this.coverWatcherObservation(codebasePath, flightEpoch);
        }

        if (exactComparisonUnverifiedReason && !fullMatched) {
            return withReadMetadata({
                mode: 'read_only',
                sourceFreshness: {
                    state: 'unverified',
                    reason: exactComparisonUnverifiedReason,
                },
            });
        }

        let preparedObservation = this.getPreparedReadObservation(codebasePath);
        if (
            !preparedObservation.available
            && preparedObservation.reason === 'watcher_manager_not_started'
            && this.preparedReadObservationSource
        ) {
            // The local provider-free manager owns no watcher; watcher continuity is
            // owned by the watcher-running provider manager for the same root.
            const delegated = this.preparedReadObservationSource(codebasePath);
            if (delegated !== undefined) {
                preparedObservation = delegated;
            }
        }
        if (!preparedObservation.available) {
            const reason = preparedObservation.reason;
            return withReadMetadata({
                mode: exactMatched || fullMatched ? 'skipped_source_unchanged' : 'read_only',
                sourceFreshness: isLiveTrackingInactiveReason(reason)
                    ? { state: 'index_snapshot', reason }
                    : { state: 'unverified', reason },
            });
        }

        return withReadMetadata({
            mode: exactMatched || fullMatched ? 'skipped_source_unchanged' : 'read_only',
            sourceFreshness: {
                state: 'verified',
                reason: fullMatched
                    ? 'full_source_comparison'
                    : exactMatched
                        ? 'exact_source_comparison'
                        : 'watcher_continuity',
            },
        });
    }

    /**
     * Ensures the codebase is fresh before use.
     * Unified entry point for explicit/background sync operations.
     */
    public async ensureFreshness(
        codebasePath: string,
        thresholdMs: number = 60000,
        options: EnsureFreshnessOptions = {}
    ): Promise<FreshnessDecision> {
        codebasePath = this.canonicalWatcherRoot(codebasePath);
        const flightEpoch = this.captureWatcherFlightEpoch(codebasePath);
        const watcherObservationPending = this.hasPendingWatcherObservation(codebasePath);
        if (watcherObservationPending) {
            thresholdMs = 0;
        }
        const checkedAtMs = this.now();
        const checkedAt = new Date(checkedAtMs).toISOString();
        const sourcePublication = options.preparedPublication
            ?? this.context.getCurrentPublication(codebasePath)
            ?? undefined;

        if (options.reason === 'ignore_change') {
            const checkpointValidation = await this.validateSourceFreshnessCheckpoint(
                codebasePath,
                checkedAt,
                thresholdMs,
                sourcePublication,
            );
            if ('failure' in checkpointValidation) return checkpointValidation.failure;
            const decision = await this.runIgnoreReconcile(
                codebasePath,
                options.coalescedEdits,
                undefined,
                sourcePublication,
                options,
            );
            if (decision.mode === 'reconciled_ignore_change') {
                await this.coverWatcherObservation(codebasePath, flightEpoch);
            }
            return decision;
        }

        // Join a live mutation before inspecting its checkpoint. The owner may be
        // between Publication activation and checkpoint publication.
        const coalescedDecision = async (flight: Promise<SyncExecutionOutcome>): Promise<FreshnessDecision> => {
            console.log(`[SYNC] 🛡️ Request Coalesced: Attaching to active sync for '${codebasePath}'`);
            const outcome = await flight;
            const lastSync = this.lastSyncTimes.get(codebasePath);
            return {
                mode: 'coalesced',
                checkedAt,
                thresholdMs,
                lastSyncAt: lastSync ? new Date(lastSync).toISOString() : undefined,
                ageMs: lastSync ? Math.max(0, checkedAtMs - lastSync) : undefined,
                stats: outcome?.stats ? {
                    added: outcome.stats.added,
                    removed: outcome.stats.removed,
                    modified: outcome.stats.modified,
                } : undefined,
                activeMutation: outcome?.activeMutation,
                operation: outcome?.operation,
            };
        };
        const activeSync = this.activeSyncs.get(codebasePath);
        if (activeSync) return coalescedDecision(activeSync);

        // Source-freshness ownership is a precondition for every incremental path,
        // including ignore reconciliation. The identity comes from the current
        // Publication and its source checkpoint.
        const checkpointValidationStartedAt = Date.now();
        const checkpointValidation = await this.validateSourceFreshnessCheckpoint(
            codebasePath,
            checkedAt,
            thresholdMs,
            sourcePublication,
        );
        options.onPhaseTiming?.(
            'checkpoint_proof',
            Math.max(0, Date.now() - checkpointValidationStartedAt),
        );
        if ('failure' in checkpointValidation) return checkpointValidation.failure;

        let currentIgnoreControlSignature: string | undefined;
        if (options.skipIgnoreControlCheck !== true) {
            currentIgnoreControlSignature = await this.computeIgnoreControlSignature(codebasePath);
            const acceptedIgnoreControlSignature = sourcePublication?.publication.policy.controlSignature;

            if (
                typeof acceptedIgnoreControlSignature === 'string'
                && acceptedIgnoreControlSignature !== currentIgnoreControlSignature
            ) {
                const decision = await this.runIgnoreReconcile(
                    codebasePath,
                    1,
                    currentIgnoreControlSignature,
                    sourcePublication,
                    options,
                );
                if (decision.mode === 'reconciled_ignore_change') {
                    await this.coverWatcherObservation(codebasePath, flightEpoch);
                }
                return decision;
            }
        }

        let exactComparisonResult: { status: string; changedPaths?: readonly string[] } | undefined;
        const exactSourceComparisonPaths = options.exactSourceComparisonPaths;
        if (!watcherObservationPending && exactSourceComparisonPaths && exactSourceComparisonPaths.length > 0) {
            const compareSourcePaths = this.context.compareSourcePathsToFreshnessCheckpoint;
            if (typeof compareSourcePaths === 'function') {
                const exactComparisonStartedAt = Date.now();
                const comparison = await compareSourcePaths.call(
                    this.context,
                    codebasePath,
                    exactSourceComparisonPaths,
                    sourcePublication,
                );
                exactComparisonResult = comparison;
                options.onPhaseTiming?.(
                    'exact_path_comparison',
                    Math.max(0, Date.now() - exactComparisonStartedAt),
                );
                if (comparison.status === 'matches') {
                    await this.coverWatcherObservation(codebasePath, flightEpoch);
                    return {
                        mode: 'skipped_source_unchanged',
                        checkedAt,
                        thresholdMs,
                    };
                }
            }
        }

        let fullComparisonResult: { status: string } | undefined;
        if (options.fullSourceComparison === true) {
            const compareFullSource = this.resolveFullSourceComparator();
            if (compareFullSource) {
                const fullComparisonStartedAt = Date.now();
                const comparison = await compareFullSource.call(
                    this.context,
                    codebasePath,
                    sourcePublication,
                );
                fullComparisonResult = comparison;
                options.onPhaseTiming?.(
                    'exact_path_comparison',
                    Math.max(0, Date.now() - fullComparisonStartedAt),
                );
                if (comparison.status === 'matches') {
                    await this.coverWatcherObservation(codebasePath, flightEpoch);
                    // A whole-tree match proves what a no-op sync would.
                    this.lastSyncTimes.set(codebasePath, checkedAtMs);
                    return {
                        mode: 'skipped_source_unchanged',
                        checkedAt,
                        thresholdMs,
                    };
                }
            }
        }

        // 2. Throttling: Skip if recently synced
        const lastSync = this.lastSyncTimes.get(codebasePath) || 0;
        const timeSince = checkedAtMs - lastSync;
        if (thresholdMs > 0 && timeSince < thresholdMs) {
            console.log(`[SYNC] ⏩ Skipped (Fresh): '${codebasePath}' was synced ${Math.round(timeSince / 1000)}s ago (Threshold: ${thresholdMs / 1000}s)`);
            return {
                mode: 'skipped_recent',
                checkedAt,
                thresholdMs,
                lastSyncAt: lastSync > 0 ? new Date(lastSync).toISOString() : undefined,
                ageMs: lastSync > 0 ? timeSince : undefined,
            };
        }

        // 3. Execution Gate
        const triggerReason = determineFreshnessTriggerReason({
            watcherPending: watcherObservationPending,
            exactComparison: exactComparisonResult,
            fullComparison: fullComparisonResult,
            ignoreControlChanged: false,
            thresholdMs,
            timeSinceLastSyncMs: timeSince,
        });
        console.log(`[SYNC] 🔄 Triggering Sync for '${codebasePath}'. Trigger: ${triggerReason} (Threshold: ${thresholdMs}ms)`);

        // Preparation awaits can race. Check again without yielding before ownership is installed.
        const preparedSync = this.activeSyncs.get(codebasePath);
        if (preparedSync) return coalescedDecision(preparedSync);
        this.bumpFreshnessEpoch(codebasePath);
        const syncPromise = Promise.resolve().then(async () => {
            try {
                const outcome = await this.syncCodebase(
                    codebasePath,
                    currentIgnoreControlSignature,
                    {
                        exactSourceComparisonPaths: options.exactSourceComparisonPaths,
                        onSyncProgress: options.onSyncProgress,
                        onPhaseTiming: options.onPhaseTiming,
                    },
                    sourcePublication,
                );
                await this.recordCommittedSync(
                    codebasePath,
                    outcome.mode === 'synced' && !outcome.errorMessage,
                    flightEpoch,
                    options.onPhaseTiming,
                );
                return outcome;
            } catch (e) {
                // Log and rethrow to allow callers to handle/see failure
                console.error(`[SYNC] Error syncing '${codebasePath}':`, e);
                throw e;
            } finally {
                if (this.activeSyncs.get(codebasePath) === syncPromise) {
                    this.activeSyncs.delete(codebasePath);
                    this.onLifecycleActivityChanged?.();
                    this.bumpFreshnessEpoch(codebasePath);
                }
            }
        });

        this.activeSyncs.set(codebasePath, syncPromise);
        this.onLifecycleActivityChanged?.();
        const outcome = await syncPromise;
        const lastSyncedAt = this.lastSyncTimes.get(codebasePath);
        const decision: FreshnessDecision = {
            mode: outcome.mode,
            checkedAt,
            thresholdMs,
            lastSyncAt: lastSyncedAt ? new Date(lastSyncedAt).toISOString() : undefined,
            ageMs: lastSyncedAt ? Math.max(0, checkedAtMs - lastSyncedAt) : undefined,
            stats: outcome.stats ? {
                added: outcome.stats.added,
                removed: outcome.stats.removed,
                modified: outcome.stats.modified
            } : undefined,
            activeMutation: outcome.activeMutation,
            operation: outcome.operation,
            errorMessage: outcome.errorMessage,
        };
        return decision;
    }

    /**
     * Records the checkpoint a finished sync committed and, when it synced,
     * acknowledges watcher events observed up to `flightEpoch` (captured
     * before the sync read source). Events after that epoch stay pending.
     */
    private async recordCommittedSync(
        codebasePath: string,
        synced: boolean,
        flightEpoch: number | undefined,
        onPhaseTiming?: EnsureFreshnessOptions['onPhaseTiming'],
    ): Promise<void> {
        const committedCheckpointStartedAt = Date.now();
        const committedCheckpoint = await this.inspectSourceFreshnessCheckpoint(codebasePath);
        onPhaseTiming?.(
            'checkpoint_proof',
            Math.max(0, Date.now() - committedCheckpointStartedAt),
        );
        if (committedCheckpoint?.status === 'valid') {
            this.sourceObservationState.recordValidCheckpointObservation(
                codebasePath,
                committedCheckpoint.observationToken,
            );
        } else {
            if (committedCheckpoint?.status === 'missing' || committedCheckpoint?.status === 'corrupt') {
                this.sourceObservationState.recordUnavailableCheckpoint(codebasePath, committedCheckpoint.status);
            } else {
                this.sourceObservationState.clearCheckpointObservation(codebasePath);
            }
        }
        if (synced) {
            this.lastSyncTimes.set(codebasePath, this.now());
            this.backgroundSyncRetryState.delete(codebasePath);
            await this.coverWatcherObservation(codebasePath, flightEpoch);
            if (committedCheckpoint?.status === 'valid') {
                this.supersedeFullIndexSourceHandoffAfterSync(
                    codebasePath,
                    committedCheckpoint.publicationId,
                );
            }
        }
    }

    /**
     * Explicit `manage_index sync` runs in a supervised worker with its own
     * SyncManager, so this process's watcher observation and checkpoint state
     * never see that sync. The caller captures a flight before starting the
     * worker and completes it only after the worker reports success.
     */
    public captureExternalSyncFlight(codebasePath: string): ExternalSyncFlight {
        const root = this.canonicalWatcherRoot(codebasePath);
        const flightEpoch = this.captureWatcherFlightEpoch(root);
        // A provider-free manager owns no watcher; the watcher-running managers
        // for the same root must observe the completion to close their gaps.
        const delegated = this.externalSyncFlightSource?.(root);
        return {
            complete: async () => {
                this.lastSyncTimes.set(root, this.now());
                await this.recordCommittedSync(root, true, flightEpoch);
                if (this.watchEnabled && this.watcherModeStarted && this.watchedCodebases.has(root) && this.watcherErrorDetails.has(root)) {
                    await this.registerCodebaseWatcher(root, { forceRetry: true });
                }
                this.bumpFreshnessEpoch(root);
                await delegated?.complete();
            },
        };
    }

    private async runIgnoreReconcile(
        codebasePath: string,
        coalescedEdits: number = 1,
        nextIgnoreControlSignature?: string,
        preparedPublication?: PublicationRef,
        executionRequest: SyncExecutionRequest = {},
    ): Promise<FreshnessDecision> {
        const reconcileKey = this.normalizeReconcileKey(codebasePath);
        const inFlight = this.activeIgnoreReconciles.get(reconcileKey);
        const checkedAtMs = this.now();
        const checkedAt = new Date(checkedAtMs).toISOString();

        if (inFlight) {
            console.log(`[SYNC] 🛡️ Ignore-rule reconcile coalesced for '${codebasePath}'.`);
            const inFlightResult = await inFlight;
            return {
                ...inFlightResult,
                mode: 'coalesced',
                checkedAt,
            };
        }

        try {
            return await this.mutationRuntime.run(codebasePath, 'sync', async () => {
                let lastOperation = this.getLiveOperation(codebasePath);
                try {
                    console.log(`[SYNC] 🔁 Ignore control files changed for '${codebasePath}', running reconciliation.`);
                    const promise = this.reconcileIgnoreRulesChange(
                        codebasePath,
                        coalescedEdits,
                        nextIgnoreControlSignature,
                        preparedPublication,
                        executionRequest,
                    );
                    this.activeIgnoreReconciles.set(reconcileKey, promise);
                    this.onLifecycleActivityChanged?.();
                    const decision = await promise;
                    const phase = decision.mode === "ignore_reload_failed"
                        ? "failed"
                        : decision.mode === "skipped_requires_reindex"
                            ? "blocked"
                            : "completed";
                    lastOperation = this.publishOperationPhase(codebasePath, phase);
                    return {
                        ...decision,
                        operation: lastOperation,
                    };
                } catch (error) {
                    if (this.mutationRuntime.isCurrent(codebasePath)) {
                        try {
                            lastOperation = this.publishOperationPhase(
                                codebasePath,
                                "failed",
                                { error: errorMessage(error) },
                            );
                        } catch {
                            // Keep the last live state this operation owned.
                        }
                    }
                    throw new SyncOperationError(errorMessage(error), lastOperation, { cause: error });
                } finally {
                    if (this.activeIgnoreReconciles.delete(reconcileKey)) {
                        this.onLifecycleActivityChanged?.();
                    }
                }
            });
        } catch (error) {
            if (error instanceof RootMutationInProgressError) {
                return {
                    mode: 'skipped_mutation_in_progress',
                    checkedAt,
                    thresholdMs: 0,
                    activeMutation: error.activeMutation,
                };
            }
            throw error;
        }
    }

    private async reconcileIgnoreRulesChange(
        codebasePath: string,
        coalescedEdits: number = 1,
        nextIgnoreControlSignature?: string,
        preparedPublication?: PublicationRef,
        executionRequest: SyncExecutionRequest = {},
    ): Promise<FreshnessDecision> {
        const checkedAtMs = this.now();
        const checkedAt = new Date(checkedAtMs).toISOString();
        const startedAt = checkedAtMs;
        if (nextIgnoreControlSignature !== undefined && !nextIgnoreControlSignature.startsWith('v1:')) {
            throw new Error('Observed ignore-control signature is invalid.');
        }
        let policyObservationEstablished = false;

        try {
            if (this.activeSyncs.has(codebasePath)) {
                console.log(`[SYNC] ⏳ Ignore-rule reconcile waiting for in-flight sync '${codebasePath}'`);
                await this.activeSyncs.get(codebasePath);
            }

            const candidatePolicy = await this.context.observeIndexPolicyForIncrementalReconciliation(codebasePath);
            policyObservationEstablished = true;
            this.mutationRuntime.assertCurrent(codebasePath);
            if (!await this.context.activateObservedIndexPolicyForIncrementalReconciliation(candidatePolicy)) {
                return {
                    mode: 'skipped_requires_reindex',
                    checkedAt,
                    thresholdMs: 0,
                    coalescedEdits: Math.max(1, coalescedEdits),
                    durationMs: Math.max(0, this.now() - startedAt),
                    errorMessage: 'index_policy_changed',
                };
            }

            const sourcePublication = preparedPublication ?? this.context.getCurrentPublication(codebasePath) ?? undefined;
            const sourceCheckpoint = sourcePublication
                ? this.context.getPublicationSourceCheckpoint(sourcePublication)
                : null;
            if (!sourceCheckpoint) {
                throw new Error('missing_publication_source_checkpoint');
            }
            const indexedPathsBeforeReload = sourceCheckpoint.fileHashes.map(([relativePath]) => relativePath);

            const { previousMatcher, matcher, version } = await this.refreshIgnoreMatcherForCodebase(codebasePath);

            this.mutationRuntime.assertCurrent(codebasePath);
            await this.context.recreateSynchronizerForCodebase(
                codebasePath,
                { requireAuthorityCheckpoint: true },
            );
            this.mutationRuntime.assertCurrent(codebasePath);

            // Report-only: newly ignored paths are removed inside
            // `candidateCollectionName` by `recreateSynchronizerForCodebase` +
            // `ensureFreshness` (`reindexByChange`) during atomic delta publication.
            // Deleting them from the live published collection here would mutate the
            // immutable live publication before the candidate fork, breaking snapshot
            // isolation and the chunk-count proof.
            const toDelete = indexedPathsBeforeReload.filter((relativePath) => this.matcherIgnoresRelativePath(matcher, relativePath));

            // `preparedPublication` carries the pre-reconcile publication into
            // `ensureFreshness`, so Core validates and forks from that exact
            // source generation once it holds the mutation lease.
            const syncDecision = await this.ensureFreshness(codebasePath, 0, {
                skipIgnoreControlCheck: true,
                preparedPublication,
                onSyncProgress: executionRequest.onSyncProgress,
                onPhaseTiming: executionRequest.onPhaseTiming,
            });
            const lastSyncAt = syncDecision.lastSyncAt;
            const lastSyncMs = lastSyncAt ? Date.parse(lastSyncAt) : undefined;
            const newlyIgnoredCount = previousMatcher
                ? indexedPathsBeforeReload.filter((relativePath) => !this.matcherIgnoresRelativePath(previousMatcher, relativePath) && this.matcherIgnoresRelativePath(matcher, relativePath)).length
                : toDelete.length;

            return {
                mode: 'reconciled_ignore_change',
                checkedAt,
                thresholdMs: 0,
                lastSyncAt,
                ageMs: lastSyncMs !== undefined ? Math.max(0, this.now() - lastSyncMs) : undefined,
                stats: syncDecision.stats,
                ignoreRulesVersion: version,
                deletedFiles: syncDecision.mode === 'synced' ? toDelete.length : 0,
                addedFiles: syncDecision.stats?.added ?? 0,
                pendingAdds: 0,
                coalescedEdits: Math.max(1, coalescedEdits),
                durationMs: Math.max(0, this.now() - startedAt),
                newlyIgnoredFiles: newlyIgnoredCount,
                fallbackSyncExecuted: false,
            };
        } catch (error) {
            let fallbackSyncExecuted = false;
            let fallbackStats: { added: number; removed: number; modified: number } | undefined;
            if (policyObservationEstablished) {
                try {
                    const fallbackDecision = await this.ensureFreshness(codebasePath, 0, {
                        skipIgnoreControlCheck: true,
                        onSyncProgress: executionRequest.onSyncProgress,
                        onPhaseTiming: executionRequest.onPhaseTiming,
                    });
                    fallbackSyncExecuted = true;
                    fallbackStats = fallbackDecision.stats;
                } catch {
                    // Preserve primary failure metadata even if fallback sync fails.
                }
            }

            return {
                mode: 'ignore_reload_failed',
                checkedAt,
                thresholdMs: 0,
                ignoreRulesVersion: this.ignoreRulesVersions.get(codebasePath),
                coalescedEdits: Math.max(1, coalescedEdits),
                durationMs: Math.max(0, this.now() - startedAt),
                errorMessage: errorMessage(error, "unknown_ignore_reload_error"),
                fallbackSyncExecuted,
                fallbackStats,
            };
        }
    }

    private async syncCodebase(
        codebasePath: string,
        _currentIgnoreControlSignature?: string,
        joinRequest: SyncExecutionRequest = {},
        preparedPublication?: PublicationRef,
    ): Promise<SyncExecutionOutcome> {
        const currentPublication = preparedPublication ?? this.context.getCurrentPublication(codebasePath) ?? undefined;
        if (!currentPublication) {
            const activeMutation = this.mutationRuntime.getActiveMutation(codebasePath);
            if (activeMutation?.action === 'create' || activeMutation?.action === 'reindex') {
                console.log(`[SYNC] ⏭️  Skipping sync for '${codebasePath}' because indexing is active.`);
                return { mode: 'skipped_indexing', activeMutation };
            }
            return { mode: 'skipped_requires_reindex' };
        }
        if (currentPublication.publication.status !== 'complete') {
            console.log(`[SYNC] ⏭️  Skipping sync for '${codebasePath}' because the current Publication is partial.`);
            return { mode: 'skipped_requires_reindex' };
        }

        try {
            return await this.mutationRuntime.run(codebasePath, 'sync', async (execution) => {
                // Ignore-rule reconciliation runs its sync inside its own lease; keep that in-process.
                if (this.runSyncInWorker && !this.activeIgnoreReconciles.has(this.normalizeReconcileKey(codebasePath))) {
                    return await this.syncInWorker(codebasePath, execution, this.runSyncInWorker);
                }
                let lastOperation = this.getLiveOperation(codebasePath);
                try {
                    let pathMissing = false;
                    try {
                        this.mutationRuntime.assertCurrent(codebasePath);
                        await fs.promises.access(codebasePath);
                    } catch (error) {
                        const code = errorCode(error);
                        if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
                        pathMissing = true;
                    }

                    if (pathMissing) {
                        console.log(`[SYNC] 🗑️ Codebase '${codebasePath}' no longer exists. Clearing Publication-owned index state.`);
                        this.mutationRuntime.assertCurrent(codebasePath);
                        await this.context.clearIndex(codebasePath);
                        this.mutationRuntime.assertCurrent(codebasePath);
                        lastOperation = this.publishOperationPhase(codebasePath, "completed", { progress: 100 });
                        await this.unwatchCodebase(codebasePath);
                        return { mode: 'skipped_missing_path', operation: lastOperation };
                    }

                    const fencedCheckpointStartedAt = Date.now();
                    const fencedCheckpoint = await this.inspectSourceFreshnessCheckpoint(
                        codebasePath,
                        currentPublication,
                    );
                    joinRequest.onPhaseTiming?.(
                        'checkpoint_proof',
                        Math.max(0, Date.now() - fencedCheckpointStartedAt),
                    );
                    if (fencedCheckpoint && fencedCheckpoint.status !== 'valid') {
                        throw new Error(
                            `Incremental sync cannot continue because its authoritative source checkpoint is ${fencedCheckpoint.status}: ${fencedCheckpoint.message}`,
                        );
                    }
                    if (fencedCheckpoint?.status === 'valid') {
                        this.sourceObservationState.recordCheckpointObservation(
                            codebasePath,
                            fencedCheckpoint.observationToken,
                        );
                        const registeredObservation = this.context.getCurrentPublicationSourceObservation(codebasePath);
                        if (registeredObservation !== fencedCheckpoint.observationToken) {
                            await this.context.recreateSynchronizerForCodebase(
                                codebasePath,
                                { requireAuthorityCheckpoint: true },
                            );
                            this.mutationRuntime.assertCurrent(codebasePath);
                        }
                    }

                    const syncOptions = {
                        sourcePublication: currentPublication,
                        ...(joinRequest.onPhaseTiming
                            ? { onPhaseTiming: joinRequest.onPhaseTiming }
                            : {}),
                    };
                    this.mutationRuntime.assertCurrent(codebasePath);
                    lastOperation = this.publishOperationPhase(codebasePath, "writing");
                    const publicationStartedAt = Date.now();
                    const stats: SyncStats = await this.context.reindexByChange(
                        codebasePath,
                        joinRequest.onSyncProgress,
                        syncOptions,
                    );
                    joinRequest.onPhaseTiming?.(
                        'incremental_publication',
                        Math.max(0, Date.now() - publicationStartedAt),
                    );
                    this.mutationRuntime.assertCurrent(codebasePath);

                    this.lastSyncTimes.set(codebasePath, this.now());

                    if (stats.navigationRecovery === 'failed') {
                        lastOperation = this.publishOperationPhase(
                            codebasePath,
                            "failed",
                            { error: 'Incremental sync completed, but Publication navigation recovery failed.' },
                        );
                        return { mode: 'skipped_requires_reindex', stats, operation: lastOperation };
                    }

                    if (this.onSyncCompleted) {
                        const assertMutationCurrent = () => this.mutationRuntime.assertCurrent(codebasePath);
                        assertMutationCurrent();
                        await this.onSyncCompleted(codebasePath, {
                            added: stats.added,
                            removed: stats.removed,
                            modified: stats.modified,
                            changedFiles: Array.isArray(stats.changedFiles) ? stats.changedFiles : []
                        }, assertMutationCurrent);
                        assertMutationCurrent();
                    }

                    lastOperation = this.publishOperationPhase(codebasePath, "completed", { progress: 100 });

                    if (stats.added > 0 || stats.removed > 0 || stats.modified > 0) {
                        console.log(`[SYNC] ✅ Sync Result for '${codebasePath}': +${stats.added}, -${stats.removed}, ~${stats.modified}`);
                    }
                    return { mode: 'synced', stats, operation: lastOperation };
                } catch (error) {
                    console.error(`[SYNC] Failed to sync '${codebasePath}':`, error);
                    if (error instanceof AtomicIncrementalPublicationUnsupportedError) {
                        lastOperation = this.publishOperationPhase(
                            codebasePath,
                            'blocked',
                            { error: error.message },
                        );
                        return {
                            mode: 'skipped_requires_reindex',
                            operation: lastOperation,
                        };
                    }
                    if (this.mutationRuntime.isCurrent(codebasePath)) {
                        try {
                            lastOperation = this.publishOperationPhase(
                                codebasePath,
                                "failed",
                                { error: errorMessage(error) },
                            );
                        } catch {
                            // Keep the last live state this operation owned.
                        }
                    }
                    throw new SyncOperationError(errorMessage(error), lastOperation, { cause: error });
                }
            });
        } catch (error) {
            if (error instanceof RootMutationInProgressError) {
                return { mode: 'skipped_mutation_in_progress', activeMutation: error.activeMutation };
            }
            throw error;
        }
    }

    private async syncInWorker(
        codebasePath: string,
        execution: RootMutationExecution,
        runSyncInWorker: NonNullable<SyncManagerOptions['runSyncInWorker']>,
    ): Promise<SyncExecutionOutcome> {
        let result: SyncWorkerResult;
        try {
            result = await runSyncInWorker(codebasePath, execution);
        } catch (error) {
            console.error(`[SYNC] Failed to sync '${codebasePath}':`, error);
            let lastOperation = this.getLiveOperation(codebasePath);
            if (this.mutationRuntime.isCurrent(codebasePath) && lastOperation?.id === execution.id) {
                try {
                    lastOperation = this.publishOperationPhase(codebasePath, 'failed', { error: errorMessage(error) });
                } catch {
                    // Keep the last live state this operation owned.
                }
            }
            throw new SyncOperationError(errorMessage(error), lastOperation, { cause: error });
        }
        this.mutationRuntime.assertCurrent(codebasePath);

        if (result.mode === 'skipped_missing_path') {
            const operation = this.publishOperationPhase(codebasePath, 'completed', { progress: 100 });
            await this.unwatchCodebase(codebasePath);
            return { mode: 'skipped_missing_path', operation };
        }
        if (result.terminalPhase === 'blocked') {
            return {
                mode: 'skipped_requires_reindex',
                operation: this.publishOperationPhase(codebasePath, 'blocked'),
            };
        }

        this.lastSyncTimes.set(codebasePath, this.now());
        const stats: SyncStats = {
            added: result.stats?.added ?? 0,
            removed: result.stats?.removed ?? 0,
            modified: result.stats?.modified ?? 0,
            changedFiles: [],
        };
        if (this.onSyncCompleted) {
            const assertMutationCurrent = () => this.mutationRuntime.assertCurrent(codebasePath);
            await this.onSyncCompleted(codebasePath, stats, assertMutationCurrent);
            assertMutationCurrent();
        }
        // Only the parent can see live readers. Sweep under the current sync
        // lease, including on no-op syncs after a reader released an old generation.
        try {
            await this.context.collectPublicationGarbage(codebasePath);
        } catch (error) {
            console.warn(`[SYNC] Publication GC retained retryable state for '${codebasePath}': ${errorMessage(error)}`);
        }
        this.mutationRuntime.assertCurrent(codebasePath);
        const operation = this.publishOperationPhase(codebasePath, 'completed', { progress: 100 });
        if (stats.added > 0 || stats.removed > 0 || stats.modified > 0) {
            console.log(`[SYNC] ✅ Sync Result for '${codebasePath}': +${stats.added}, -${stats.removed}, ~${stats.modified}`);
        }
        return { mode: 'synced', stats, operation };
    }

    public async handleSyncIndex(): Promise<void> {
        const indexedCodebases = this.context.listCurrentPublications()
            .filter(({ publication }) => publication.status === 'complete');
        // Another process can remove an index. Only this pass settles retry
        // records, so one for an unlisted root would keep waking it forever.
        const indexedRoots = new Set(indexedCodebases.map(({ publication }) => this.canonicalWatcherRoot(publication.canonicalRoot)));
        for (const root of this.backgroundSyncRetryState.keys()) {
            if (!indexedRoots.has(root)) this.backgroundSyncRetryState.delete(root);
        }
        if (indexedCodebases.length === 0) return;

        // Execute sequentially to avoid resource spikes, but through the ensureFreshness gate.
        // Use BACKGROUND_FRESHNESS_THRESHOLD_MS (not 0). thresholdMs=0 always acquires a
        // mutation lease even for a no-op sync; that bumps mutationGeneration and invalidates
        // warm prepared-read observations mid multi-sample search sessions.
        // Recent search-driven syncs therefore skip; idle roots still recheck every interval.
        for (const { publication } of indexedCodebases) {
            const codebasePath = publication.canonicalRoot;
            if (this.backgroundSyncFlight && !this.backgroundSyncEnabled) return;
            const root = this.canonicalWatcherRoot(codebasePath);
            // Automatically retry recoverable watcher failures once their backoff expires.
            if (
                this.watchEnabled
                && this.watcherModeStarted
                && this.watchedCodebases.has(root)
                && !this.watchers.has(root)
            ) {
                const watcherFailure = this.watcherErrorDetails.get(root);
                if (watcherFailure && watcherFailure.nextRetryAt <= this.now()) {
                    await this.registerCodebaseWatcher(root);
                }
            }
            // An incremental operation cannot change the admission contract.
            // Recheck the selected publication on each sweep without spawning a worker.
            if (needsAdmissionUpgrade(publication.policy)) {
                this.backgroundSyncRetryState.set(root, {
                    reason: 'requires_reindex', attempts: 0, retryAt: this.now() + BACKGROUND_SYNC_INTERVAL_MS,
                    lastErrorMessage: 'Incremental sync paused until reindex after a file admission policy upgrade.',
                });
                continue;
            }
            if (this.backgroundSyncRetryState.get(root)?.reason === 'requires_reindex') {
                this.backgroundSyncRetryState.delete(root);
            }
            const retryState = this.backgroundSyncRetryState.get(root);
            if (retryState && retryState.retryAt > this.now()) continue;
            const thresholdMs = retryState?.reason === 'source_observation_changed'
                ? 0
                : BACKGROUND_FRESHNESS_THRESHOLD_MS;
            try {
                const decision = await this.ensureFreshness(codebasePath, thresholdMs);
                if (this.backgroundSyncEnabled && (decision.errorMessage
                    || decision.mode === 'skipped_requires_reindex'
                    || decision.mode === 'skipped_source_checkpoint_unavailable'
                    || decision.mode === 'ignore_reload_failed')) {
                    this.recordBackgroundSyncFailure(root, decision.errorMessage ?? decision.mode);
                } else {
                    this.backgroundSyncRetryState.delete(root);
                }
            } catch (e) {
                // Individual codebase failure shouldn't stop the loop
                if (this.backgroundSyncEnabled) {
                    this.recordBackgroundSyncFailure(root, e);
                }
                console.error(`[SYNC] Periodic sync failed for '${codebasePath}':`, e);
            }
        }
    }

    private recordBackgroundSyncFailure(root: string, error: unknown): void {
        const previous = this.backgroundSyncRetryState.get(root);
        if (isSourceObservationChangedError(error)) {
            const attempts = previous?.reason === 'source_observation_changed'
                ? previous.attempts + 1
                : 1;
            const delayMs = Math.min(
                CONCURRENT_EDIT_RETRY_MAX_DELAY_MS,
                CONCURRENT_EDIT_RETRY_BASE_DELAY_MS * (2 ** Math.min(attempts - 1, 4)),
            );
            this.backgroundSyncRetryState.set(root, {
                retryAt: this.now() + delayMs,
                reason: 'source_observation_changed',
                attempts,
            });
            return;
        }
        this.backgroundSyncRetryState.set(root, {
            retryAt: this.now() + BACKGROUND_SYNC_INTERVAL_MS,
            reason: 'sync_failed',
            lastErrorMessage: errorMessage(error).slice(0, 1024),
            attempts: previous?.reason === 'sync_failed' ? previous.attempts + 1 : 1,
        });
    }

    public startBackgroundSync(): void {
        if (this.backgroundSyncEnabled) {
            return;
        }

        this.backgroundSyncEnabled = true;
        this.scheduleBackgroundSync(BACKGROUND_SYNC_INITIAL_DELAY_MS);
    }

    private scheduleBackgroundSync(delayMs: number): void {
        if (!this.backgroundSyncEnabled) return;
        if (this.backgroundSyncTimer) clearTimeout(this.backgroundSyncTimer);
        this.mutationRuntime.runOutsideMutationScope(() => {
            this.backgroundSyncTimer = setTimeout(() => {
                this.backgroundSyncTimer = null;
                void this.runBackgroundSync();
            }, delayMs);
        });
    }

    private pendingWatcherSyncDelay(): number | undefined {
        let lastEventAt: number | undefined;
        let nextRetryAt: number | undefined;
        const now = this.now();
        if (this.watcherModeStarted) {
            for (const [root, observation] of this.watcherObservations) {
                if (
                    this.watchedCodebases.has(root)
                    && observation.coverage !== 'failed'
                    && observation.coverage !== 'disabled'
                    && observation.coverage !== 'stopped'
                    && observation.observedEventEpoch > observation.comparedThroughEventEpoch
                    && observation.lastEventAt !== undefined
                ) {
                    const retryAt = this.backgroundSyncRetryState.get(root)?.retryAt;
                    if (retryAt !== undefined && retryAt > now) {
                        nextRetryAt = Math.min(nextRetryAt ?? retryAt, retryAt);
                        continue;
                    }
                    lastEventAt = Math.max(lastEventAt ?? observation.lastEventAt, observation.lastEventAt);
                }
            }
        }
        // Concurrent-edit aborts must wake promptly even for unwatched or watcher_failed roots.
        for (const retry of this.backgroundSyncRetryState.values()) {
            if (retry.reason !== 'source_observation_changed') continue;
            const wakeAt = Math.max(now, retry.retryAt);
            nextRetryAt = Math.min(nextRetryAt ?? wakeAt, wakeAt);
        }
        if (lastEventAt === undefined) {
            this.backgroundPendingFirstEventAt = null;
            return nextRetryAt === undefined ? undefined : Math.max(0, nextRetryAt - now);
        }
        this.backgroundPendingFirstEventAt ??= now;
        return Math.max(0, Math.min(
            lastEventAt + WATCHER_SYNC_QUIET_DELAY_MS,
            this.backgroundPendingFirstEventAt + WATCHER_SYNC_MAX_DELAY_MS,
            nextRetryAt ?? Number.POSITIVE_INFINITY,
        ) - now);
    }

    private runBackgroundSync(): Promise<void> {
        if (this.backgroundSyncFlight) return this.backgroundSyncFlight;
        if (!this.backgroundSyncEnabled) return Promise.resolve();
        this.backgroundPendingFirstEventAt = null;
        // Install the lifecycle owner before any preparation or worker can start.
        const flight = Promise.resolve().then(async () => {
            if (!this.backgroundSyncEnabled) return;
            try {
                await this.handleSyncIndex();
            } catch (error) {
                console.error('[SYNC] Periodic synchronization pass failed:', error);
            }
        });
        this.backgroundSyncFlight = flight;
        this.onLifecycleActivityChanged?.();
        void flight.finally(() => {
            if (this.backgroundSyncFlight === flight) {
                this.backgroundSyncFlight = null;
                this.onLifecycleActivityChanged?.();
            }
            if (!this.backgroundSyncEnabled) return;
            const pendingDelay = this.pendingWatcherSyncDelay();
            this.scheduleBackgroundSync(pendingDelay === undefined
                ? BACKGROUND_SYNC_INTERVAL_MS
                : Math.max(WATCHER_SYNC_QUIET_DELAY_MS, pendingDelay));
        });
        return flight;
    }

    public stopBackgroundSync(): void {
        this.backgroundSyncEnabled = false;
        this.backgroundPendingFirstEventAt = null;
        this.backgroundSyncRetryState.clear();
        if (this.backgroundSyncTimer) {
            clearTimeout(this.backgroundSyncTimer);
            this.backgroundSyncTimer = null;
        }
    }

    /**
     * Stops new provider-owned synchronization work and joins every lifecycle
     * flight that may still hold mutation or backend authority.
     */
    public async stopAndDrainLifecycle(): Promise<void> {
        this.stopBackgroundSync();
        await this.stopWatcherMode();

        for (;;) {
            const pending = new Set<Promise<unknown>>();
            if (this.backgroundSyncFlight) {
                pending.add(this.backgroundSyncFlight);
            }
            for (const flight of this.activeSyncs.values()) {
                pending.add(flight);
            }
            for (const flight of this.activeIgnoreReconciles.values()) {
                pending.add(flight);
            }
            for (const flight of this.sourceObservationFlights) pending.add(flight);
            if (pending.size === 0) return;
            await Promise.allSettled(pending);
        }
    }

    public getActiveLifecycleOperationCount(): number {
        return (this.backgroundSyncFlight ? 1 : 0)
            + this.activeSyncs.size
            + this.activeIgnoreReconciles.size
            + this.sourceObservationFlights.size
            + (this.sourceObservation ? this.pendingWatcherRegistrations.size + this.watcherCloseFlights.size : 0);
    }

    private canObserveRoot(codebasePath: string): boolean {
        if (this.context.getCurrentPublication(codebasePath)) return true;
        const activeMutation = this.mutationRuntime.getActiveMutation(codebasePath);
        return activeMutation?.action === 'create'
            || activeMutation?.action === 'reindex'
            || activeMutation?.action === 'sync';
    }

    private getIgnoreRuleVersion(codebasePath: string): number {
        const current = this.ignoreRulesVersions.get(codebasePath);
        return Number.isFinite(current) ? Number(current) : 0;
    }

    private async refreshIgnoreMatcherForCodebase(codebasePath: string): Promise<IgnoreReloadResult> {
        const previousMatcher = this.watcherIgnoreMatchers.get(codebasePath);

        const matcher = await this.buildIgnoreMatcherForCodebase(codebasePath);
        this.mutationRuntime.assertCurrent(codebasePath);
        this.watcherIgnoreMatchers.set(codebasePath, matcher);

        const version = this.getIgnoreRuleVersion(codebasePath) + 1;
        this.ignoreRulesVersions.set(codebasePath, version);

        return { previousMatcher, matcher, version };
    }

    private buildIgnoreMatcherForCodebase(
        codebasePath: string,
        effectiveIgnorePatterns?: readonly string[],
    ): WatchIgnoreMatcher {
        // The fingerprint covers the ordered effective inputs used by the matcher.
        const patterns = effectiveIgnorePatterns
            ?? this.context.getActiveIgnorePatterns?.(codebasePath)
            ?? [];
        return {
            ...createIndexIgnoreMatcher(patterns),
            fingerprint: createHash("sha256").update(JSON.stringify(patterns)).digest("hex"),
        };
    }

    private async computeIgnoreControlSignature(codebasePath: string): Promise<string> {
        return computeIndexPolicyControlSignature(path.resolve(codebasePath));
    }

    private normalizeReconcileKey(codebasePath: string): string {
        const resolved = path.resolve(codebasePath);
        const root = path.parse(resolved).root;
        if (resolved === root) {
            return resolved;
        }
        return resolved.replace(/[\\/]+$/, '');
    }

    private normalizeRelativePath(codebasePath: string, candidatePath: string): string {
        return path
            .relative(codebasePath, path.resolve(candidatePath))
            .replace(/\\/g, '/')
            .replace(/^\/+/, '');
    }

    private isIgnoreRuleControlFile(relativePath: string): boolean {
        if (!relativePath || relativePath === '.' || relativePath.startsWith('..')) {
            return false;
        }
        return IGNORE_RULE_CONTROL_FILES.has(relativePath) || relativePath.endsWith('/.gitignore');
    }

    private matcherIgnoresRelativePath(matcher: IndexIgnoreMatcher, relativePath: string): boolean {
        const normalized = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
        if (!normalized || normalized === '.') {
            return false;
        }
        if (matcher.ignores(normalized)) {
            return true;
        }
        const withSlash = normalized.endsWith('/') ? normalized : `${normalized}/`;
        return matcher.ignores(withSlash);
    }

    private getIgnoreMatcherForCodebase(codebasePath: string): WatchIgnoreMatcher {
        const existing = this.watcherIgnoreMatchers.get(codebasePath);
        if (existing) {
            return existing;
        }

        const matcher = this.buildIgnoreMatcherForCodebase(codebasePath);
        this.watcherIgnoreMatchers.set(codebasePath, matcher);
        return matcher;
    }

    private shouldIgnoreWatchPath(codebasePath: string, candidatePath: string): boolean {
        const relativePath = this.normalizeRelativePath(codebasePath, candidatePath);

        if (!relativePath || relativePath === '.') {
            return false;
        }

        if (relativePath.startsWith('..')) {
            return true;
        }

        if (this.isIgnoreRuleControlFile(relativePath)) {
            return false;
        }

        const matcher = this.getIgnoreMatcherForCodebase(codebasePath);
        if (matcher.ignores(relativePath)) {
            return true;
        }

        const withSlash = relativePath.endsWith('/') ? relativePath : `${relativePath}/`;
        return matcher.ignores(withSlash);
    }

    private markWatcherInstalled(root: string): void {
        this.watcherErrorDetails.delete(root);
        const streak = this.watcherFailureStreaks.get(root);
        if (streak) streak.installedAt = this.now();
    }

    private async handleWatcherError(codebasePath: string, error: unknown): Promise<void> {
        codebasePath = this.canonicalWatcherRoot(codebasePath);
        const message = errorMessage(error, "Unknown watcher error");
        const code = errorCode(error);
        const watcherError = code || 'WATCHER_ERROR';
        const now = this.now();
        const streak = this.watcherFailureStreaks.get(codebasePath);
        const recovered = streak?.installedAt !== undefined && now - streak.installedAt >= WATCHER_RETRY_MAX_DELAY_MS;
        const attempts = streak && !recovered ? streak.attempts + 1 : 1;
        this.watcherFailureStreaks.set(codebasePath, { attempts });
        const retryDelayMs = Math.min(
            WATCHER_RETRY_MAX_DELAY_MS,
            WATCHER_RETRY_BASE_DELAY_MS * (2 ** Math.min(attempts - 1, 4)),
        );
        this.setWatcherCoverage(codebasePath, 'failed', watcherError);
        this.watcherErrorCodes.set(codebasePath, watcherError);
        this.watcherErrorDetails.set(codebasePath, {
            code: watcherError,
            message,
            failedAt: now,
            nextRetryAt: now + retryDelayMs,
            attempts,
        });
        if (code === 'ENOSPC' || message.includes('ENOSPC')) {
            console.error(`[SYNC-WATCH] ENOSPC detected while watching '${codebasePath}'. Disabling watcher mode and relying on periodic/manual sync.`);
            await this.stopWatcherMode();
            return;
        }

        console.error(`[SYNC-WATCH] Watcher error for '${codebasePath}':`, error);
        this.bumpFreshnessEpoch(codebasePath);
        await this.unregisterCodebaseWatcher(codebasePath);
        if (this.backgroundPendingFirstEventAt !== null && !this.backgroundSyncFlight && this.backgroundSyncEnabled) {
            this.scheduleBackgroundSync(this.pendingWatcherSyncDelay() ?? BACKGROUND_SYNC_INTERVAL_MS);
        }
    }

    private async evictExcessWatchedCodebases(protectedRoot: string): Promise<void> {
        while (this.watchedCodebases.size > this.maxWatchedCodebases) {
            let victim: string | undefined;
            let victimScore = Number.POSITIVE_INFINITY;
            for (const candidate of this.watchedCodebases) {
                if (
                    candidate === protectedRoot
                    || this.activeSyncs.has(candidate)
                    || this.activeIgnoreReconciles.has(this.normalizeReconcileKey(candidate))
                    || this.watcherCandidatePolicies.has(candidate)
                    || this.pendingWatcherRegistrations.has(candidate)
                    || this.mutationRuntime.getActiveMutation(candidate) !== undefined
                ) {
                    continue;
                }
                // Prefer evicting failed or quiet idle roots before roots with pending events.
                const observation = this.watcherObservations.get(candidate);
                const hasUncomparedEvents = observation !== undefined
                    && observation.coverage === 'ready'
                    && observation.observedEventEpoch > observation.comparedThroughEventEpoch;
                const touchedAt = this.watcherLastTouchedAt.get(candidate) ?? 0;
                const penalty = hasUncomparedEvents ? 1e15 : 0;
                const score = penalty + touchedAt;
                if (score < victimScore) {
                    victimScore = score;
                    victim = candidate;
                }
            }
            if (!victim) return;
            await this.demoteWatchedCodebaseToSnapshot(victim);
        }
    }

    private async demoteWatchedCodebaseToSnapshot(codebasePath: string): Promise<void> {
        const root = this.canonicalWatcherRoot(codebasePath);
        this.watchedCodebases.delete(root);
        this.provisionalWatchRoots?.delete(root);
        this.watcherLastTouchedAt.delete(root);
        this.pendingSourceObservationCheckpoints.delete(root);
        await this.unregisterCodebaseWatcher(root);
        this.watcherObservations.delete(root);
        this.watcherGenerations.delete(root);
        this.watcherLifecycleStates.delete(root);
        this.watcherErrorCodes.delete(root);
        this.watcherErrorDetails.delete(root);
        this.watcherFailureStreaks.delete(root);
        this.bumpFreshnessEpoch(root);
    }

    public async touchWatchedCodebase(
        codebasePath: string,
        request?: CandidateWatcherPolicy | { search: true },
    ): Promise<void> {
        // A navigation read can use an existing proof. Starting a new watcher
        // here would force a recursive comparison before opening one symbol.
        if (this.searchObservationOnly && !request) return;
        const candidatePolicy = request && 'policyHash' in request ? request : undefined;
        codebasePath = this.canonicalWatcherRoot(codebasePath);
        // A concurrent search takes ownership even if provider promotion later fails.
        this.provisionalWatchRoots?.delete(codebasePath);
        this.watcherLastTouchedAt.set(codebasePath, this.now());
        const wasWatched = this.watchedCodebases.has(codebasePath);
        this.watchedCodebases.add(codebasePath);
        this.ensureWatcherObservation(codebasePath, this.watchEnabled ? 'starting' : 'disabled');
        if (candidatePolicy) {
            const previousCandidatePolicy = this.watcherCandidatePolicies.get(codebasePath);
            this.watcherCandidatePolicies.set(codebasePath, {
                policyHash: candidatePolicy.policyHash,
                effectiveIgnorePatterns: Object.freeze([...candidatePolicy.effectiveIgnorePatterns]),
            });
            if (
                (this.watchers.has(codebasePath) || this.pendingWatcherRegistrations.has(codebasePath))
                && previousCandidatePolicy?.policyHash !== candidatePolicy.policyHash
            ) {
                await this.unregisterCodebaseWatcher(codebasePath);
            }
        }
        if (!this.watchEnabled || !this.watcherModeStarted) {
            return;
        }
        if (!wasWatched && this.watchedCodebases.size > this.maxWatchedCodebases) {
            await this.evictExcessWatchedCodebases(codebasePath);
        }
        await this.registerCodebaseWatcher(codebasePath, { forceRetry: Boolean(candidatePolicy) });
    }

    /**
     * Rebinds observation to the active published policy after a candidate is
     * rejected. The replacement gets a new watcher generation and retains the
     * existing observation gap until an ordinary freshness proof covers it.
     */
    public async restoreActiveWatcherPolicy(
        codebasePath: string,
        candidatePolicyHash: string,
    ): Promise<boolean> {
        const root = this.canonicalWatcherRoot(codebasePath);
        if (this.watcherCandidatePolicies.get(root)?.policyHash !== candidatePolicyHash) {
            return false;
        }

        this.watcherCandidatePolicies.delete(root);
        await this.unregisterCodebaseWatcher(root);
        if (this.watchEnabled && this.watcherModeStarted && this.canObserveRoot(root)) {
            await this.registerCodebaseWatcher(root, { forceRetry: true });
        }
        return true;
    }

    public async unwatchCodebase(codebasePath: string): Promise<void> {
        codebasePath = this.canonicalWatcherRoot(codebasePath);
        this.pendingSourceObservationCheckpoints.delete(codebasePath);
        this.unwatchingCodebases.set(codebasePath, (this.unwatchingCodebases.get(codebasePath) ?? 0) + 1);
        try {
            this.watchedCodebases.delete(codebasePath);
            this.watcherLastTouchedAt.delete(codebasePath);
            this.backgroundSyncRetryState.delete(codebasePath);
            if (this.backgroundPendingFirstEventAt !== null && !this.backgroundSyncFlight) {
                this.scheduleBackgroundSync(this.pendingWatcherSyncDelay() ?? BACKGROUND_SYNC_INTERVAL_MS);
            }
            await this.unregisterCodebaseWatcher(codebasePath);
            this.lastSyncTimes.delete(codebasePath);
            this.ignoreRulesVersions.delete(codebasePath);
            this.freshnessEpochs.delete(codebasePath);
            this.watcherObservations.delete(codebasePath);
            this.sourceObservationState.clearCodebase(codebasePath);
            this.watcherCandidatePolicies.delete(codebasePath);
            this.watcherGenerations.delete(codebasePath);
            // activeIgnoreReconciles is owned by runIgnoreReconcile, which removes its
            // entry when the flight settles; lifecycle drain must still see it here.
            this.watcherLifecycleStates.delete(codebasePath);
            this.watcherErrorCodes.delete(codebasePath);
            this.watcherErrorDetails.delete(codebasePath);
            this.watcherFailureStreaks.delete(codebasePath);
        } finally {
            const remaining = this.unwatchingCodebases.get(codebasePath)! - 1;
            if (remaining === 0) this.unwatchingCodebases.delete(codebasePath);
            else this.unwatchingCodebases.set(codebasePath, remaining);
        }
    }

    private isCurrentWatcherRegistration(
        codebasePath: string,
        registration: WatcherRegistrationFlight,
    ): boolean {
        return this.pendingWatcherRegistrations.get(codebasePath) === registration
            && !registration.cancelled
            && this.watchEnabled
            && this.watcherModeStarted
            && this.canObserveRoot(codebasePath);
    }

    private retireWatcherRegistration(
        codebasePath: string,
        registration: WatcherRegistrationFlight,
    ): void {
        if (this.pendingWatcherRegistrations.get(codebasePath) === registration) {
            this.pendingWatcherRegistrations.delete(codebasePath);
            if (this.sourceObservation) this.onLifecycleActivityChanged?.();
        }
    }


    private ownSourceObservationWork<T>(work: () => Promise<T>): Promise<T> {
        const flight = Promise.resolve().then(work);
        this.sourceObservationFlights.add(flight);
        this.onLifecycleActivityChanged?.();
        const settled = () => {
            this.sourceObservationFlights.delete(flight);
            this.onLifecycleActivityChanged?.();
        };
        flight.then(settled, settled);
        return flight;
    }

    private applySourceObservation(
        root: string,
        owner: { lease: SourceObservationLease; snapshot?: SourceObservationSnapshot },
        next: SourceObservationEvent,
    ): void {
        if (this.sourceObservationLeases.get(root) !== owner || this.watchers.get(root) !== owner.lease) return;
        if (
            !Number.isSafeInteger(next.generation) || next.generation < 0
            || !Number.isSafeInteger(next.dirtyEpoch) || next.dirtyEpoch < 0
            || typeof next.coverageLost !== 'boolean' || typeof next.ready !== 'boolean'
        ) {
            throw new Error('Invalid source observation witness.');
        }
        const previous = owner.snapshot;
        if (previous && (next.generation < previous.generation || next.dirtyEpoch < previous.dirtyEpoch)) return;
        if (previous && next.generation !== previous.generation && next.dirtyEpoch <= previous.dirtyEpoch) {
            throw new Error('Source observation replacement did not advance its epoch.');
        }
        owner.snapshot = { generation: next.generation, dirtyEpoch: next.dirtyEpoch,
            coverageLost: next.coverageLost, ready: next.ready };
        const observation = this.ensureWatcherObservation(root);
        if (!previous || previous.generation !== next.generation) {
            this.watcherGenerations.set(root, ++this.nextWatcherGeneration);
            observation.coverageEpoch = (observation.coverageEpoch ?? 0) + 1;
            observation.coverageGapSinceEpoch ??= next.dirtyEpoch;
            delete observation.differingComparison;
        }
        this.setWatcherCoverage(root, next.ready ? 'ready' : 'starting');
        if (next.coverageLost) observation.coverageGapSinceEpoch ??= next.dirtyEpoch;
        if (next.dirtyEpoch > observation.observedEventEpoch) {
            const relativePath = next.relativePath ?? '';
            const reason: WatcherEventReason = this.isIgnoreRuleControlFile(relativePath)
                ? 'ignore_rules_changed'
                : next.kind === 'addDir' || next.kind === 'unlinkDir'
                    ? 'directory_changed'
                    : 'source_changed';
            this.recordWatcherEpoch(root, reason, next.dirtyEpoch);
        }
    }

    private async registerSourceObservation(
        root: string,
        registration: WatcherRegistrationFlight,
    ): Promise<void> {
        let owner: { lease: SourceObservationLease; snapshot?: SourceObservationSnapshot } | undefined;
        const onError = (error: unknown) => {
            if (!owner || this.sourceObservationLeases.get(root) !== owner) return;
            void this.ownSourceObservationWork(() => this.handleWatcherError(root, error))
                .catch(failure => console.error('[SYNC-WATCH] Source observation cleanup failed:', failure));
        };
        const lease = await this.sourceObservation!.watch({
            canonicalRoot: root,
            shouldIgnorePath: absolutePath => this.shouldIgnoreWatchPath(root, absolutePath),
            getPolicyWitness: () => this.getIgnoreMatcherForCodebase(root),
            onObservation: next => {
                if (!owner) return;
                try { this.applySourceObservation(root, owner, next); } catch (error) { onError(error); }
            },
            onError,
        });
        if (!this.isCurrentWatcherRegistration(root, registration)) {
            await this.closeWatcher(root, lease);
            return;
        }
        owner = { lease };
        this.watcherErrorCodes.delete(root);
        this.markWatcherInstalled(root);
        this.watchers.set(root, lease);
        this.sourceObservationLeases.set(root, owner);
        this.setWatcherCoverage(root, 'starting');
        // The current snapshot covers events delivered before the lease was installed.
        this.applySourceObservation(root, owner, lease.getSnapshot());
        const pending = this.pendingSourceObservationCheckpoints.get(root);
        if (pending) await this.restoreSourceObservations([pending]);
        this.retireWatcherRegistration(root, registration);
    }

    private async performWatcherRegistration(
        codebasePath: string,
        registration: WatcherRegistrationFlight,
    ): Promise<void> {
        if (!this.isCurrentWatcherRegistration(codebasePath, registration)) {
            return;
        }
        const closeFlight = this.watcherCloseFlights.get(codebasePath);
        if (closeFlight) {
            await closeFlight;
            if (!this.isCurrentWatcherRegistration(codebasePath, registration)) {
                return;
            }
        }

        let stat: Awaited<ReturnType<typeof fs.promises.stat>>;
        try {
            stat = await fs.promises.stat(codebasePath);
        } catch {
            return;
        }
        if (!this.isCurrentWatcherRegistration(codebasePath, registration)) {
            return;
        }
        if (!stat.isDirectory()) {
            return;
        }

        let watcher: FSWatcher;
        try {
            const candidatePolicy = this.watcherCandidatePolicies.get(codebasePath);
            const matcher = await this.buildIgnoreMatcherForCodebase(
                codebasePath,
                candidatePolicy?.effectiveIgnorePatterns,
            );
            if (!this.isCurrentWatcherRegistration(codebasePath, registration)) {
                return;
            }
            this.watcherIgnoreMatchers.set(codebasePath, matcher);
            if (this.sourceObservation) {
                await this.registerSourceObservation(codebasePath, registration);
                return;
            }
            watcher = chokidar.watch(codebasePath, {
                persistent: true,
                ignoreInitial: true,
                ignored: (watchPath) => this.shouldIgnoreWatchPath(codebasePath, watchPath),
            });
        } catch (error) {
            if (!this.isCurrentWatcherRegistration(codebasePath, registration)) {
                return;
            }
            // Error recovery can drain registrations, so this flight must no longer
            // be visible before recovery awaits stop/unregister for this root.
            this.retireWatcherRegistration(codebasePath, registration);
            this.watcherIgnoreMatchers.delete(codebasePath);
            await this.handleWatcherError(codebasePath, error);
            return;
        }

        // There is no await between the last current-flight check and installation.
        this.retireWatcherRegistration(codebasePath, registration);
        const onPathChange = (
            watchPath: string,
            eventReason: Exclude<WatcherEventReason, 'ignore_rules_changed'>,
        ) => {
            if (this.watchers.get(codebasePath) !== watcher) {
                return;
            }
            const relativePath = this.normalizeRelativePath(codebasePath, watchPath);
            const observationReason: WatcherEventReason = this.isIgnoreRuleControlFile(relativePath)
                ? 'ignore_rules_changed'
                : eventReason;
            this.recordWatcherEvent(codebasePath, observationReason);
        };

        this.watcherErrorCodes.delete(codebasePath);
        this.markWatcherInstalled(codebasePath);
        this.setWatcherCoverage(codebasePath, 'starting');
        this.watcherGenerations.set(codebasePath, ++this.nextWatcherGeneration);
        this.watchers.set(codebasePath, watcher);
        watcher
            .on('ready', () => {
                if (this.watchers.get(codebasePath) === watcher) {
                    this.setWatcherCoverage(codebasePath, 'ready');
                }
            })
            .on('add', (watchPath) => onPathChange(watchPath, 'source_changed'))
            .on('change', (watchPath) => onPathChange(watchPath, 'source_changed'))
            .on('unlink', (watchPath) => onPathChange(watchPath, 'source_changed'))
            .on('addDir', (watchPath) => onPathChange(watchPath, 'directory_changed'))
            .on('unlinkDir', (watchPath) => onPathChange(watchPath, 'directory_changed'))
            .on('error', (error) => {
                // A burst from one watcher is one failure, not several backoff steps.
                if (this.watchers.get(codebasePath) !== watcher) return;
                void this.handleWatcherError(codebasePath, error);
            });

        console.log(`[SYNC-WATCH] Observing '${codebasePath}' for source events.`);
    }

    public async registerCodebaseWatcher(
        codebasePath: string,
        options: { forceRetry?: boolean } = {},
    ): Promise<void> {
        codebasePath = this.canonicalWatcherRoot(codebasePath);
        if (!this.watchEnabled || !this.watcherModeStarted) {
            return;
        }

        if (!this.canObserveRoot(codebasePath)) {
            return;
        }

        if (this.watchers.has(codebasePath)) {
            return;
        }

        if (!options.forceRetry) {
            const failed = this.watcherErrorDetails.get(codebasePath);
            if (failed && failed.nextRetryAt > this.now()) {
                return;
            }
        }

        const existing = this.pendingWatcherRegistrations.get(codebasePath);
        if (existing) {
            await existing.completion;
            if (existing.cancelled && this.watchedCodebases.has(codebasePath)) {
                await this.registerCodebaseWatcher(codebasePath);
            }
            return;
        }

        const registration: WatcherRegistrationFlight = {
            cancelled: false,
            completion: Promise.resolve(),
        };
        // Queue setup by one microtask so the shared completion is installed before
        // any async setup or reentrant caller can observe this record.
        const completion = Promise.resolve()
            .then(() => this.performWatcherRegistration(codebasePath, registration))
            .finally(() => this.retireWatcherRegistration(codebasePath, registration));
        registration.completion = completion;
        this.pendingWatcherRegistrations.set(codebasePath, registration);
        if (this.sourceObservation) this.onLifecycleActivityChanged?.();
        await completion;
    }

    private closeWatcher(codebasePath: string, watcher: Pick<FSWatcher, 'close'>): Promise<void> {
        const existing = this.watcherCloseFlights.get(codebasePath);
        if (existing) {
            return existing;
        }

        let closing!: Promise<void>;
        closing = Promise.resolve()
            .then(async () => {
                try {
                    await watcher.close();
                } catch (error) {
                    console.error(`[SYNC-WATCH] Failed to close watcher for '${codebasePath}':`, error);
                }
            })
            .finally(() => {
                if (this.watcherCloseFlights.get(codebasePath) === closing) {
                    this.watcherCloseFlights.delete(codebasePath);
                    if (this.sourceObservation) this.onLifecycleActivityChanged?.();
                }
            });
        this.watcherCloseFlights.set(codebasePath, closing);
        if (this.sourceObservation) this.onLifecycleActivityChanged?.();
        return closing;
    }

    public async unregisterCodebaseWatcher(codebasePath: string): Promise<void> {
        codebasePath = this.canonicalWatcherRoot(codebasePath);
        const registration = this.pendingWatcherRegistrations.get(codebasePath);
        if (registration) {
            registration.cancelled = true;
            await registration.completion;
        }

        const watcher = this.watchers.get(codebasePath);
        if (!watcher) {
            await this.watcherCloseFlights.get(codebasePath);
            this.watcherIgnoreMatchers.delete(codebasePath);
            return;
        }

        this.watcherIgnoreMatchers.delete(codebasePath);
        if (this.watcherLifecycleStates.get(codebasePath) !== 'failed') {
            this.setWatcherCoverage(codebasePath, 'stopped');
        }
        this.watchers.delete(codebasePath);
        this.sourceObservationLeases.delete(codebasePath);
        await this.closeWatcher(codebasePath, watcher);
    }

    public async refreshWatchersFromWatchList(): Promise<void> {
        if (!this.watchEnabled || !this.watcherModeStarted) {
            return;
        }

        const watchableCodebases = new Set(
            Array.from(this.watchedCodebases).filter((codebasePath) => this.canObserveRoot(codebasePath))
        );

        for (const watchedPath of Array.from(this.watchers.keys())) {
            if (!watchableCodebases.has(watchedPath)) {
                await this.unregisterCodebaseWatcher(watchedPath);
            }
        }

        for (const codebasePath of watchableCodebases) {
            await this.registerCodebaseWatcher(codebasePath);
        }
    }

    /** Observe requested roots only. No periodic work or embedding-dependent sync. */
    public startReadObservation(): void {
        if (!this.watchEnabled || this.watcherModeStarted) return;
        this.sourceObservationStopped = false;
        this.watchedCodebases.clear();
        this.searchObservationOnly = true;
        this.watcherModeStarted = true;
    }

    /** Both tool contexts share the publication runtime and mutation authority.
     * Keep the live leases, epochs and outstanding comparisons across promotion.
     */
    public promoteReadObservation(context: Context, onSyncCompleted: SyncManagerOptions['onSyncCompleted']): void {
        this.context = context;
        this.searchObservationOnly = false;
        this.onSyncCompleted = onSyncCompleted;
        this.startBackgroundSync();
        this.provisionalWatchRoots = undefined;
    }

    public async rollbackReadObservationPromotion(): Promise<void> {
        const roots = this.provisionalWatchRoots;
        this.provisionalWatchRoots = undefined;
        if (roots) await Promise.allSettled([...roots].map(root => this.unwatchCodebase(root)));
    }

    public async startWatcherMode(): Promise<void> {
        if (!this.watchEnabled || this.watcherModeStarted) {
            return;
        }

        this.sourceObservationStopped = false;
        this.watcherModeStarted = true;
        await this.watchCurrentPublications();
    }

    public async watchCurrentPublications(): Promise<void> {
        if (!this.watcherModeStarted) return;
        if (this.searchObservationOnly) this.provisionalWatchRoots = new Set();
        const selected = this.selectInitialWatchedRoots(this.context.listCurrentPublications());
        for (const root of selected) {
            if (!this.watchedCodebases.has(root)) this.provisionalWatchRoots?.add(root);
            this.watchedCodebases.add(root);
            if (!this.watcherLastTouchedAt.has(root)) {
                this.watcherLastTouchedAt.set(root, this.now());
            }
        }
        await this.refreshWatchersFromWatchList();
        console.log(`[SYNC-WATCH] Watcher mode enabled.`);
    }

    public async stopWatcherMode(): Promise<void> {
        this.sourceObservationStopped = true;
        this.provisionalWatchRoots = undefined;
        this.searchObservationOnly = false;
        this.sourceObservationLifecycle += 1;
        this.pendingSourceObservationCheckpoints.clear();
        this.watcherModeStarted = false;
        if (this.backgroundPendingFirstEventAt !== null && !this.backgroundSyncFlight) {
            this.backgroundPendingFirstEventAt = null;
            this.scheduleBackgroundSync(BACKGROUND_SYNC_INTERVAL_MS);
        }
        const registrations = Array.from(this.pendingWatcherRegistrations.values());
        for (const registration of registrations) {
            registration.cancelled = true;
        }

        for (const codebasePath of this.watchers.keys()) {
            this.setWatcherCoverage(codebasePath, 'stopped');
            this.bumpFreshnessEpoch(codebasePath);
        }

        this.watcherIgnoreMatchers.clear();
        this.watcherCandidatePolicies.clear();
        this.watcherGenerations.clear();
        this.lastSyncTimes.clear();
        this.ignoreRulesVersions.clear();
        this.freshnessEpochs.clear();
        this.watcherObservations.clear();
        this.sourceObservationState.clearAll();
        this.watchedCodebases.clear();
        this.watcherLastTouchedAt.clear();
        this.watcherErrorDetails.clear();
        this.watcherFailureStreaks.clear();

        const watchers = Array.from(this.watchers.entries());
        this.watchers.clear();
        this.sourceObservationLeases.clear();

        const closing = watchers.map(([codebasePath, watcher]) => this.closeWatcher(codebasePath, watcher));
        await Promise.all([
            ...registrations.map((registration) => registration.completion),
            ...closing,
            ...this.watcherCloseFlights.values(),
        ]);
        this.watcherLifecycleStates.clear();
    }
}
