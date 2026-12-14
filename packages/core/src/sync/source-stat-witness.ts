import type { SnapshotFileStatSignature } from './snapshot-codec';

/**
 * Minimum age (in milliseconds) between a file's observed `mtime`/`ctime` and
 * the moment its bytes were captured (and later re-checked) required before an
 * identical `(size, mtimeMs, ctimeMs)` stat tuple can prove unchanged content.
 *
 * A 2-second margin defends against coarse-granularity filesystems (1-second
 * timestamp ticks) where a same-size in-place write immediately after hashing
 * can leave `(size, mtimeMs, ctimeMs)` identical while the bytes changed.
 */
export const SOURCE_STAT_WITNESS_RACY_MARGIN_MS = 2_000;

export interface ObservedFileStatSample {
    readonly size: number;
    readonly mtimeMs: number;
    readonly ctimeMs: number;
}

/**
 * Build a persisted stat witness from a descriptor-verified file observation.
 *
 * `observedAtMs` is recorded ONLY when the file's timestamps were already older
 * than `SOURCE_STAT_WITNESS_RACY_MARGIN_MS` relative to `observationStartedAtMs`
 * (captured BEFORE reading the file bytes). A file that was racy at capture
 * time intentionally omits `observedAtMs` so it can NEVER later become trusted
 * merely because wall-clock time elapsed.
 */
export function buildCapturedSourceStatSignature(
    stat: ObservedFileStatSample,
    observationStartedAtMs: number,
): SnapshotFileStatSignature {
    const base: SnapshotFileStatSignature = {
        size: stat.size,
        mtimeMs: Number(stat.mtimeMs),
        ctimeMs: Number(stat.ctimeMs),
    };
    if (
        Number.isFinite(observationStartedAtMs)
        && Number.isFinite(base.mtimeMs)
        && Number.isFinite(base.ctimeMs)
        && observationStartedAtMs - Math.max(base.mtimeMs, base.ctimeMs) > SOURCE_STAT_WITNESS_RACY_MARGIN_MS
    ) {
        return { ...base, observedAtMs: observationStartedAtMs };
    }
    return base;
}

/**
 * True only when the persisted stat witness proves the file was non-racy at
 * capture time. Legacy witnesses lacking `observedAtMs` and witnesses captured
 * within the racy margin return `false` and must fall back to full disk reads.
 */
export function isSourceStatWitnessSafeAtCapture(
    witness: SnapshotFileStatSignature | undefined,
): boolean {
    if (!witness) return false;
    if (
        typeof witness.observedAtMs !== 'number'
        || !Number.isFinite(witness.observedAtMs)
        || !Number.isFinite(witness.mtimeMs)
        || !Number.isFinite(witness.ctimeMs)
    ) {
        return false;
    }
    return witness.observedAtMs - Math.max(witness.mtimeMs, witness.ctimeMs) > SOURCE_STAT_WITNESS_RACY_MARGIN_MS;
}

/**
 * Authoritative prefilter freshness check shared by exact-reference and
 * literal-occurrence readers:
 *
 * 1. The persisted witness must have been non-racy at capture time.
 * 2. Both persisted and current sizes must stay within `maxBytes` (when given).
 * 3. Current `(size, mtimeMs, ctimeMs)` must exactly match the persisted witness.
 * 4. Current timestamps must also be aged relative to `nowMs` (defense against
 *    clock skew or future-dated timestamps).
 */
export function isSourceStatWitnessCurrent(input: {
    expected: SnapshotFileStatSignature | undefined;
    current: ObservedFileStatSample;
    nowMs: number;
    maxBytes?: number;
}): boolean {
    const { expected, current, nowMs, maxBytes } = input;
    if (!expected || !isSourceStatWitnessSafeAtCapture(expected)) {
        return false;
    }
    if (maxBytes !== undefined && (expected.size > maxBytes || current.size > maxBytes)) {
        return false;
    }
    if (
        current.size !== expected.size
        || current.mtimeMs !== expected.mtimeMs
        || current.ctimeMs !== expected.ctimeMs
    ) {
        return false;
    }
    if (nowMs - Math.max(current.mtimeMs, current.ctimeMs) <= SOURCE_STAT_WITNESS_RACY_MARGIN_MS) {
        return false;
    }
    return true;
}
