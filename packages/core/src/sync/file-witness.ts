import fs from 'node:fs';

/**
 * Canonical 5-field filesystem witness primitive for Core.
 *
 * A witness identifies one generation of a file: device, inode, size and the
 * nanosecond modification/change times of that inode. Comparing witnesses
 * therefore separates an in-place edit (times/size move) from an atomic
 * rename replacement (inode — and usually times — move) even when the byte
 * size is unchanged.
 *
 * This is an in-memory, nanosecond-precision primitive only. The persisted
 * `SnapshotFileStatSignature` (`snapshot-codec.ts`) and the racy-margin
 * policy in `source-stat-witness.ts` keep their millisecond format and stay
 * backward-compatible; nothing here replaces them.
 */
export type FileWitness =
    | Readonly<{ exists: false }>
    | Readonly<{
        exists: true;
        dev: bigint;
        ino: bigint;
        size: bigint;
        mtimeNs: bigint;
        ctimeNs: bigint;
    }>;

const ABSENT_FILE_WITNESS: Extract<FileWitness, { exists: false }> = Object.freeze({ exists: false } as const);

type StatLike = {
    readonly dev: bigint | number;
    readonly ino: bigint | number;
    readonly size: bigint | number;
    readonly mtimeNs?: bigint | number;
    readonly ctimeNs?: bigint | number;
    readonly mtimeMs?: bigint | number;
    readonly ctimeMs?: bigint | number;
    readonly mode?: bigint | number;
};

function toBigIntField(value: bigint | number, field: string): bigint {
    if (typeof value === 'bigint') return value;
    if (typeof value === 'number' && Number.isInteger(value)) return BigInt(value);
    throw new TypeError(`File witness field '${field}' must be an integer number or a bigint.`);
}

/**
 * Nanosecond timestamp of a stat field. A real `BigIntStats` carries
 * `*Ns` bigints; a mocked regular `Stats` carries only float `*Ms`, which is
 * converted exactly (milliseconds scaled to nanoseconds) rather than failing.
 */
function statTimeNs(nsValue: bigint | number | undefined, msValue: bigint | number | undefined, field: string): bigint {
    if (typeof nsValue === 'bigint' || typeof nsValue === 'number') return toBigIntField(nsValue, field);
    if (typeof msValue === 'bigint') return msValue * 1_000_000n;
    if (typeof msValue === 'number' && Number.isFinite(msValue)) return BigInt(Math.round(msValue * 1_000_000));
    throw new TypeError(`File witness stat lacks a '${field}' timestamp.`);
}

/**
 * Builds an exists-witness from a stat result. Accepts a real `BigIntStats`
 * (requested with `{ bigint: true }`) and, cleanly, a mocked regular `Stats`
 * whose fields (including a number-overridden `size` on a bigint stat) are
 * plain numbers: number fields are converted to bigint and millisecond
 * timestamps are scaled to nanoseconds.
 */
export function captureFileWitness(stat: fs.BigIntStats): Extract<FileWitness, { exists: true }> {
    const candidate = stat as unknown as StatLike;
    return Object.freeze({
        exists: true as const,
        dev: toBigIntField(candidate.dev, 'dev'),
        ino: toBigIntField(candidate.ino, 'ino'),
        size: toBigIntField(candidate.size, 'size'),
        mtimeNs: statTimeNs(candidate.mtimeNs, candidate.mtimeMs, 'mtimeNs'),
        ctimeNs: statTimeNs(candidate.ctimeNs, candidate.ctimeMs, 'ctimeNs'),
    });
}

/** True when both witnesses agree on existence and, when present, every field. */
export function fileWitnessEqual(left: FileWitness, right: FileWitness): boolean {
    if (!left.exists || !right.exists) return left.exists === right.exists;
    return left.dev === right.dev
        && left.ino === right.ino
        && left.size === right.size
        && left.mtimeNs === right.mtimeNs
        && left.ctimeNs === right.ctimeNs;
}

/**
 * True only for a regular file. Decided from the mode bits (normalized to a
 * number first) so a bigint stat — and a mocked stat mixing bigint fields
 * with number overrides, whose inherited `isFile()` would throw — is judged
 * consistently. `isFile()` is consulted only when no mode is present.
 */
export function isRegularFileStat(stat: fs.BigIntStats): boolean {
    const { mode } = stat as unknown as StatLike;
    if (mode !== undefined) return (Number(mode) & fs.constants.S_IFMT) === fs.constants.S_IFREG;
    try {
        return stat.isFile();
    } catch {
        return false;
    }
}

function isMissingPathError(error: unknown): boolean {
    if (!error || typeof error !== 'object' || !('code' in error)) return false;
    const code = (error as { readonly code?: unknown }).code;
    // `throwIfNoEntry: false` already yields `undefined` for these; this also
    // covers a stat implementation (or mock) that throws instead.
    return code === 'ENOENT' || code === 'ENOTDIR';
}

/**
 * Stats one path and captures its witness. Uses `lstatSync` by default so a
 * symlink witnesses the link itself; `followSymlinks: true` stats the target
 * instead (matching the previous plain `statSync` call sites). A missing
 * path (`ENOENT`/`ENOTDIR`) yields `{ exists: false }` with no stat;
 * unexpected IO errors (permissions, `ELOOP`, ...) are rethrown.
 */
export function readFileWitnessSync(
    filePath: string,
    options?: { readonly followSymlinks?: boolean },
): { witness: FileWitness; stat?: fs.BigIntStats } {
    let stat: fs.BigIntStats | undefined;
    try {
        stat = options?.followSymlinks
            ? fs.statSync(filePath, { bigint: true, throwIfNoEntry: false })
            : fs.lstatSync(filePath, { bigint: true, throwIfNoEntry: false });
    } catch (error) {
        if (isMissingPathError(error)) return { witness: ABSENT_FILE_WITNESS };
        throw error;
    }
    if (!stat) return { witness: ABSENT_FILE_WITNESS };
    return { witness: captureFileWitness(stat), stat };
}

/**
 * Reads a file through `read` and returns its value together with a witness
 * that is safe to stamp. The witness is returned ONLY when the file existed
 * as a regular file both before and after the read and the two witnesses are
 * equal — a concurrent same-size replacement, an in-place edit or a deletion
 * during the read yields `witness: undefined`, so callers can never stamp a
 * TOCTOU-poisoned witness onto bytes they did not actually observe stably.
 *
 * `read` receives the pre-read stat (undefined at runtime only when the file
 * was already absent at capture, in which case `read` is expected to surface
 * its own IO error). Unexpected IO errors from either capture are rethrown.
 */
export function readStableFileWithWitnessSync<T>(
    filePath: string,
    read: (beforeStat: fs.BigIntStats) => T,
    options?: { readonly followSymlinks?: boolean },
): { value: T; witness: Extract<FileWitness, { exists: true }> | undefined } {
    const before = readFileWitnessSync(filePath, options);
    const value = read(before.stat as fs.BigIntStats);
    const after = readFileWitnessSync(filePath, options);
    const witness = before.witness.exists
        && after.witness.exists
        && before.stat !== undefined
        && after.stat !== undefined
        && isRegularFileStat(before.stat)
        && isRegularFileStat(after.stat)
        && fileWitnessEqual(before.witness, after.witness)
        ? before.witness
        : undefined;
    return { value, witness };
}
