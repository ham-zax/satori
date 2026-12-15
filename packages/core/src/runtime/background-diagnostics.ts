import { SATORI_STRICT_BACKGROUND_ENV } from '../runtime-contract';

/**
 * Sole owner of background-failure diagnostics. Detached/opportunistic work
 * (snapshot persistence, worker lifecycle) records unexpected failures here
 * instead of silently swallowing them: a bounded ring buffer retains the
 * evidence, an optional sink observes it, `console.warn` reports it once per
 * key, and strict mode (`SATORI_STRICT_BACKGROUND=1`) throws so CI/tests can
 * never pass over a programming bug hidden in a background task. Intentional
 * fail-closed skips (`expected: true`, e.g. aborts and ENOENT) are never
 * recorded, warned, or thrown — even in strict mode.
 */

export interface BackgroundDiagnosticEntry {
    timestampMs: number;
    source: string;
    key: string;
    message: string;
    error: unknown;
}

export type BackgroundErrorSink = (entry: BackgroundDiagnosticEntry) => void;

/** Maximum retained diagnostic entries; oldest are evicted beyond this bound. */
export const MAX_BACKGROUND_DIAGNOSTICS = 100;

const MAX_WARNDED_KEYS = 100;

const diagnostics: BackgroundDiagnosticEntry[] = [];
const warnedKeys = new Set<string>();
let errorSink: BackgroundErrorSink | undefined;
// Identity idempotence: one `Error` instance bubbling through several
// reporting layers is one failure, recorded (and sunk/warned) exactly once.
// A WeakSet so retained instances never pin the error objects themselves;
// re-created by `clearBackgroundDiagnostics()` for test isolation.
let recordedErrorObjects = new WeakSet<object>();

export function isStrictBackgroundModeEnabled(): boolean {
    return process.env[SATORI_STRICT_BACKGROUND_ENV] === '1';
}

function toError(error: unknown, message: string): Error {
    return error instanceof Error ? error : new Error(message, { cause: error });
}

/**
 * Records an unexpected background failure. `expected: true` is a complete
 * no-op (never records, warns, or throws, even in strict mode). Otherwise the
 * entry is appended to the bounded ring buffer, delivered to the registered
 * sink if any, warned via `console.warn` (deduplicated per `${source}:${key}`
 * with a bounded 100-key set unless `warnOnce` is `false`), and — in strict
 * mode — thrown (wrapping non-`Error` values) so the failure surfaces.
 * Re-entry with the identical error object is idempotent: no duplicate
 * entry, sink delivery, or warning — only the strict-mode rethrow repeats.
 */
export function recordBackgroundError(input: {
    source: string;
    key: string;
    error: unknown;
    expected?: boolean;
    warnOnce?: boolean;
    message?: string;
}): void {
    if (input.expected === true) return;
    if (typeof input.error === 'object' && input.error !== null && recordedErrorObjects.has(input.error)) {
        // Already recorded under this exact object identity: never append a
        // duplicate entry, re-invoke the sink, or re-warn. Strict mode still
        // rethrows so every layer of the bubble surfaces the failure.
        if (isStrictBackgroundModeEnabled()) {
            const duplicateMessage = input.message
                ?? (input.error instanceof Error ? input.error.message : String(input.error));
            throw toError(input.error, duplicateMessage);
        }
        return;
    }
    if (typeof input.error === 'object' && input.error !== null) {
        recordedErrorObjects.add(input.error);
    }
    const message = input.message
        ?? (input.error instanceof Error ? input.error.message : String(input.error));
    const entry: BackgroundDiagnosticEntry = {
        timestampMs: Date.now(),
        source: input.source,
        key: input.key,
        message,
        error: input.error,
    };
    diagnostics.push(entry);
    if (diagnostics.length > MAX_BACKGROUND_DIAGNOSTICS) {
        diagnostics.splice(0, diagnostics.length - MAX_BACKGROUND_DIAGNOSTICS);
    }
    errorSink?.(entry);
    if (input.warnOnce === false) {
        console.warn(`[satori background:${input.source}] ${message}`, entry.error);
    } else {
        const dedupKey = `${input.source}:${input.key}`;
        if (!warnedKeys.has(dedupKey)) {
            if (warnedKeys.size >= MAX_WARNDED_KEYS) {
                const oldest = warnedKeys.keys().next().value as string | undefined;
                if (oldest !== undefined) warnedKeys.delete(oldest);
            }
            warnedKeys.add(dedupKey);
            console.warn(`[satori background:${input.source}] ${message}`, entry.error);
        }
    }
    if (isStrictBackgroundModeEnabled()) {
        throw toError(entry.error, message);
    }
}

/** Snapshot of the retained diagnostics, oldest first. */
export function getBackgroundDiagnostics(): readonly BackgroundDiagnosticEntry[] {
    return diagnostics.slice();
}

/** Clears the ring buffer, warn-once dedup keys, and recorded-error identities, for clean test isolation. */
export function clearBackgroundDiagnostics(): void {
    diagnostics.length = 0;
    warnedKeys.clear();
    recordedErrorObjects = new WeakSet<object>();
}

/**
 * Registers the sink invoked for every recorded (non-expected) diagnostic.
 * Returns a disposer that restores the previously registered sink.
 */
export function setBackgroundErrorSink(sink?: BackgroundErrorSink): () => void {
    const previous = errorSink;
    errorSink = sink;
    return () => {
        errorSink = previous;
    };
}

/**
 * Lightweight registry of live background timer handles, so tests can prove
 * that drain/shutdown paths leave zero lingering timers. Tracking never keeps
 * the process alive: the timer is `unref`'d on registration.
 */
export interface TrackedBackgroundTimer<T extends ReturnType<typeof setTimeout> = ReturnType<typeof setTimeout>> {
    timer: T;
    /** Unregisters the timer and clears it. Idempotent. */
    clear: () => void;
    /** Unregisters the timer because it fired. Idempotent. */
    markFired: () => void;
}

const activeBackgroundTimers = new Set<{ label: string }>();

export function trackBackgroundTimer<T extends ReturnType<typeof setTimeout>>(
    label: string,
    timer: T,
): TrackedBackgroundTimer<T> {
    timer.unref?.();
    const record = { label };
    activeBackgroundTimers.add(record);
    let settled = false;
    const settle = (): void => {
        if (settled) return;
        settled = true;
        activeBackgroundTimers.delete(record);
    };
    return {
        timer,
        clear: () => {
            settle();
            clearTimeout(timer);
        },
        markFired: () => {
            settle();
        },
    };
}

export function getActiveBackgroundTimers(): readonly { label: string }[] {
    return [...activeBackgroundTimers].map((record) => ({ label: record.label }));
}

export function assertNoActiveBackgroundTimers(): void {
    if (activeBackgroundTimers.size > 0) {
        const labels = [...activeBackgroundTimers].map((record) => record.label).join(', ');
        throw new Error(`Active background timers leaked: ${labels}`);
    }
}
