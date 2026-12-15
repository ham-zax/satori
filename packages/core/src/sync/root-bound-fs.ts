import * as fsp from 'fs/promises';
import * as fsSync from 'fs';
import * as path from 'path';
import * as crypto from 'node:crypto';
import {
    beginSourceMeasurementObservation,
    finishSourceMeasurementObservation,
    recordSourceIo,
    type SourceIoOwner,
    type SourceMeasurementObservation,
} from '../measurement/source-ledger';

export type RootBoundFileIdentityStrength = 'strong' | 'target_only' | 'unsupported';

export interface RootBoundFileIdentity {
    platform: string;
    stableIdentity: string;
    canonicalRelativePath: string;
    traversalIdentity?: string;
    strength: RootBoundFileIdentityStrength;
}

export type RootBoundFileErrorCode =
    | 'root_binding_invalid'
    | 'path_identity_unavailable'
    | 'source_changed_during_inspection'
    | 'path_identity_changed_during_inspection';

export class RootBoundFileError extends Error {
    constructor(
        readonly code: RootBoundFileErrorCode,
        message: string,
    ) {
        super(message);
        this.name = 'RootBoundFileError';
    }
}

const UNSUPPORTED_LINUX_FILE_SYSTEM_TYPES = new Set<bigint>([
    0x6969n, // NFS
    0xff534d42n, // CIFS
    0xfe534d42n, // SMB2
    0x65735546n, // FUSE
    0x01021997n, // 9P
    0x00c36400n, // Ceph
]);

/**
 * True when `realPath` (already realpath-resolved) is `rootDir` or a descendant.
 * Uses a separator boundary so `/tmp/foo` does not match `/tmp/foobar`.
 */
export function isRealPathInsideRoot(realPath: string, rootDir: string): boolean {
    const root = trimTrailingSeparators(path.normalize(rootDir));
    const candidate = trimTrailingSeparators(path.normalize(realPath));
    if (process.platform === 'win32') {
        const rootKey = root.toLowerCase();
        const candidateKey = candidate.toLowerCase();
        return candidateKey === rootKey || candidateKey.startsWith(withTrailingSeparator(rootKey, '\\'));
    }
    return candidate === root || candidate.startsWith(withTrailingSeparator(root, path.sep));
}

/** A filesystem root (`/`, `C:\`) already ends in a separator; appending another rejects every descendant. */
function withTrailingSeparator(root: string, separator: string): string {
    return root.endsWith(separator) ? root : `${root}${separator}`;
}

export function trimTrailingSeparators(inputPath: string): string {
    const parsedRoot = path.parse(inputPath).root;
    if (inputPath === parsedRoot) {
        return inputPath;
    }
    return inputPath.replace(/[\\/]+$/, '');
}

/**
 * Resolve `candidatePath` to a real path that stays under `rootDir`.
 * Returns null when missing, unreadable, or escaped (including intermediate symlinks).
 */
export function resolveInsideRoot(candidatePath: string, rootDir: string): string | null {
    let realPath: string;
    try {
        // Synchronous by design: the promise form costs about 6 times the CPU
        // per call, and a scan resolves every observed entry. The native form
        // is the same realpath(3) call the promise form makes.
        realPath = fsSync.realpathSync.native(candidatePath);
    } catch {
        return null;
    }
    realPath = trimTrailingSeparators(path.normalize(realPath));
    if (!isRealPathInsideRoot(realPath, rootDir)) {
        return null;
    }
    return realPath;
}

function requiredOpenFlag(name: 'O_NOFOLLOW' | 'O_DIRECTORY'): number {
    const constants = fsSync.constants;
    const flag = constants[name];
    if (process.platform !== 'linux' || typeof flag !== 'number' || flag === 0) {
        throw new RootBoundFileError(
            'path_identity_unavailable',
            `Descriptor-bound root validation is unavailable: ${name} is unsupported on ${process.platform}`,
        );
    }
    return flag;
}

/**
 * Open a regular file by its name under an open directory descriptor
 * (`/proc/self/fd/<dir>/<name>`), never by its pathname: replacing the
 * directory's pathname cannot redirect the read. O_NOFOLLOW refuses a name
 * swapped to a symlink, and the identity check refuses any other swap after
 * `expected` was observed. The caller closes the descriptor with fs.closeSync.
 */
export function openRegularFileAtDirectoryDescriptorSync(
    descriptorFilePath: string,
    expected: Pick<fsSync.Stats, 'dev' | 'ino'>,
): number {
    const fd = fsSync.openSync(descriptorFilePath, fsSync.constants.O_RDONLY | requiredOpenFlag('O_NOFOLLOW'));
    try {
        const opened = fsSync.fstatSync(fd);
        if (!opened.isFile() || !sameFileIdentity(opened, expected)) {
            throw new RootBoundFileError(
                'path_identity_changed_during_inspection',
                'File changed identity during inspection.',
            );
        }
        return fd;
    } catch (error) {
        try {
            fsSync.closeSync(fd);
        } catch {
            // The identity error is the one to report.
        }
        throw error;
    }
}

/**
 * Fail before indexing mutates durable state when the runtime cannot provide
 * the descriptor guarantees required by root-bound source and policy reads.
 */
export function assertDescriptorBoundIndexingSupported(): void {
    requiredOpenFlag('O_NOFOLLOW');
    requiredOpenFlag('O_DIRECTORY');
    if (!fsSync.existsSync('/proc/self/fd')) {
        throw new Error(`Descriptor-bound root validation is unavailable: /proc/self/fd is unsupported on ${process.platform}`);
    }
}

function descriptorLink(handle: fsp.FileHandle): string {
    return descriptorLinkForFd(handle.fd);
}

function descriptorLinkForFd(fd: number): string {
    if (process.platform !== 'linux') {
        throw new RootBoundFileError(
            'path_identity_unavailable',
            `Descriptor-bound root validation is unavailable on ${process.platform}`,
        );
    }
    return `/proc/self/fd/${fd}`;
}

export async function descriptorPathInsideRoot(handle: fsp.FileHandle, rootDir: string): Promise<string> {
    const link = descriptorLink(handle);
    let openedPath: string;
    try {
        openedPath = await fsp.readlink(link);
    } catch (error: unknown) {
        throw new Error(`Cannot verify opened descriptor against indexed root: ${String(error)}`, { cause: error });
    }
    return validateDescriptorPath(openedPath, rootDir);
}

/** Synchronous form of descriptorPathInsideRoot for a raw descriptor. */
export function descriptorPathInsideRootSync(fd: number, rootDir: string): string {
    let openedPath: string;
    try {
        openedPath = fsSync.readlinkSync(descriptorLinkForFd(fd));
    } catch (error: unknown) {
        throw new Error(`Cannot verify opened descriptor against indexed root: ${String(error)}`, { cause: error });
    }
    return validateDescriptorPath(openedPath, rootDir);
}

function validateDescriptorPath(openedPath: string, rootDir: string): string {
    if (!path.isAbsolute(openedPath) || openedPath.endsWith(' (deleted)')) {
        throw new Error(`Opened descriptor has no stable absolute path: ${openedPath}`);
    }

    const normalized = trimTrailingSeparators(path.normalize(openedPath));
    if (!isRealPathInsideRoot(normalized, rootDir)) {
        throw new RootBoundFileError(
            'root_binding_invalid',
            'Opened descriptor escapes indexed root.',
        );
    }
    return normalized;
}

interface OpenedInsideRoot {
    handle: fsp.FileHandle;
    realPath: string;
}

function sameFileIdentity(
    left: Pick<fsSync.Stats, 'dev' | 'ino'>,
    right: Pick<fsSync.Stats, 'dev' | 'ino'>,
): boolean {
    return left.dev === right.dev && left.ino === right.ino;
}

async function openInsideRoot(
    candidatePath: string,
    rootDir: string,
    kind: 'file' | 'directory',
): Promise<OpenedInsideRoot> {
    let realPath: string;
    try {
        realPath = trimTrailingSeparators(path.normalize(await fsp.realpath(candidatePath)));
    } catch {
        throw new Error(`Path is unreadable: ${candidatePath}`);
    }
    if (!isRealPathInsideRoot(realPath, rootDir)) {
        throw new RootBoundFileError(
            'root_binding_invalid',
            'Resolved path escapes indexed root.',
        );
    }

    const preStat = await fsp.lstat(realPath);
    const expectedKind = kind === 'file' ? preStat.isFile() : preStat.isDirectory();
    if (preStat.isSymbolicLink() || !expectedKind) {
        throw new Error(`Attempted to open non-${kind} path: ${candidatePath}`);
    }

    let flags = fsSync.constants.O_RDONLY | requiredOpenFlag('O_NOFOLLOW');
    if (kind === 'directory') {
        flags |= requiredOpenFlag('O_DIRECTORY');
    }

    const handle = await fsp.open(realPath, flags);
    try {
        const postStat = await handle.stat();
        const openedKind = kind === 'file' ? postStat.isFile() : postStat.isDirectory();
        if (!openedKind || postStat.dev !== preStat.dev || postStat.ino !== preStat.ino) {
            throw new Error(`Opened descriptor drifted from verified path: ${candidatePath}`);
        }

        const openedRealPath = await descriptorPathInsideRoot(handle, rootDir);
        return { handle, realPath: openedRealPath };
    } catch (error) {
        await handle.close().catch(() => undefined);
        throw error;
    }
}

function canonicalRelativePath(realPath: string, rootDir: string): string {
    const relativePath = path.relative(rootDir, realPath);
    if (
        relativePath.length === 0
        || relativePath === '..'
        || relativePath.startsWith(`..${path.sep}`)
        || path.isAbsolute(relativePath)
    ) {
        throw new RootBoundFileError(
            'root_binding_invalid',
            'Opened file does not have a root-confined relative path.',
        );
    }
    return relativePath.replace(/\\/g, '/');
}

function stableFileIdentityDigest(platform: string, device: bigint, inode: bigint): string {
    return crypto.createHash('sha256')
        .update(`${platform}\0${device.toString(10)}\0${inode.toString(10)}`)
        .digest('hex');
}

/**
 * Project one opened descriptor through the platform identity capability. The
 * The canonical adapter deliberately claims only final-target identity: it does
 * not imply that the directory or symlink traversal chain stayed unchanged.
 */
export async function observeRootBoundFileIdentity(
    handle: fsp.FileHandle,
    rootDir: string,
    openedRealPath?: string,
): Promise<RootBoundFileIdentity> {
    const realPath = openedRealPath ?? await descriptorPathInsideRoot(handle, rootDir);
    const relativePath = canonicalRelativePath(realPath, rootDir);
    if (process.platform !== 'linux') {
        return {
            platform: process.platform,
            stableIdentity: 'unsupported',
            canonicalRelativePath: relativePath,
            strength: 'unsupported',
        };
    }

    let fileSystemType: bigint;
    try {
        fileSystemType = (await fsp.statfs(descriptorLink(handle), { bigint: true })).type;
    } catch {
        return {
            platform: process.platform,
            stableIdentity: 'unsupported',
            canonicalRelativePath: relativePath,
            strength: 'unsupported',
        };
    }
    const stat = await handle.stat({ bigint: true });
    if (
        stat.dev < 0n
        || stat.ino <= 0n
        || UNSUPPORTED_LINUX_FILE_SYSTEM_TYPES.has(fileSystemType)
    ) {
        return {
            platform: process.platform,
            stableIdentity: 'unsupported',
            canonicalRelativePath: relativePath,
            strength: 'unsupported',
        };
    }

    return {
        platform: process.platform,
        stableIdentity: stableFileIdentityDigest(process.platform, stat.dev, stat.ino),
        canonicalRelativePath: relativePath,
        strength: 'target_only',
    };
}

export function canPublishRootBoundFileIdentity(identity: RootBoundFileIdentity): boolean {
    return identity.strength === 'strong' || identity.strength === 'target_only';
}

export function sameRootBoundFileIdentity(
    left: RootBoundFileIdentity,
    right: RootBoundFileIdentity,
): boolean {
    return canPublishRootBoundFileIdentity(left)
        && canPublishRootBoundFileIdentity(right)
        && left.platform === right.platform
        && left.stableIdentity === right.stableIdentity
        && left.canonicalRelativePath === right.canonicalRelativePath;
}

export interface OpenedRootBoundRegularFile {
    handle: fsp.FileHandle;
    identity: RootBoundFileIdentity;
    observedStat: fsSync.Stats;
}

export async function openRegularFileWithIdentityInsideRoot(
    filePath: string,
    rootDir: string,
    options: { rejectFinalSymlink?: boolean } = {},
): Promise<OpenedRootBoundRegularFile> {
    const opened = options.rejectFinalSymlink
        ? await openFileInsideRootNoFollow(filePath, rootDir)
        : await openInsideRoot(filePath, rootDir, 'file');
    try {
        const identity = await observeRootBoundFileIdentity(
            opened.handle,
            rootDir,
            opened.realPath,
        );
        // Keep this as the final descriptor observation returned to callers;
        // they compare it synchronously at the path-rebinding boundary.
        const observedStat = await opened.handle.stat();
        return {
            handle: opened.handle,
            identity,
            observedStat,
        };
    } catch (error) {
        await opened.handle.close().catch(() => undefined);
        throw error;
    }
}

/**
 * Open a regular file only after binding it to the verified indexed root:
 * 1) realpath must stay under root (rejects intermediate symlink escape),
 * 2) open that verified path with required Linux O_NOFOLLOW semantics,
 * 3) require the opened descriptor's dev/ino to match the pre-open lstat,
 * 4) re-check the opened descriptor's real path stays under root.
 */
export async function openRegularFileInsideRoot(
    filePath: string,
    rootDir: string,
): Promise<fsp.FileHandle> {
    return (await openInsideRoot(filePath, rootDir, 'file')).handle;
}

/**
 * Open a regular file while rejecting a symbolic link in the final pathname
 * component. This is used for policy control files whose contract forbids
 * symlinks even when the target remains inside the repository.
 */
export async function openRegularFileInsideRootNoFollow(
    filePath: string,
    rootDir: string,
): Promise<fsp.FileHandle> {
    return (await openFileInsideRootNoFollow(filePath, rootDir)).handle;
}

async function openFileInsideRootNoFollow(filePath: string, rootDir: string): Promise<OpenedInsideRoot> {
    const normalizedRoot = trimTrailingSeparators(path.normalize(rootDir));
    const normalizedPath = path.normalize(path.resolve(filePath));
    if (!isRealPathInsideRoot(normalizedPath, normalizedRoot)) {
        throw new RootBoundFileError(
            'root_binding_invalid',
            `Path escapes indexed root or is unreadable: ${filePath}`,
        );
    }

    const preStat = await fsp.lstat(normalizedPath);
    if (preStat.isSymbolicLink() || !preStat.isFile()) {
        throw new RootBoundFileError(
            'root_binding_invalid',
            `Attempted to open symbolic-link or non-file path: ${filePath}`,
        );
    }

    const handle = await fsp.open(
        normalizedPath,
        fsSync.constants.O_RDONLY | requiredOpenFlag('O_NOFOLLOW'),
    );
    try {
        const postStat = await handle.stat();
        if (!postStat.isFile() || !sameFileIdentity(preStat, postStat)) {
            throw new Error(`Opened descriptor drifted from verified path: ${filePath}`);
        }
        const realPath = await descriptorPathInsideRoot(handle, normalizedRoot);
        return { handle, realPath };
    } catch (error) {
        await handle.close().catch(() => undefined);
        throw error;
    }
}

/**
 * Verify only the retained descriptor. Callers that need a source-validation
 * linearization point must perform their authority checks next and the fresh
 * path-to-identity rebinding last.
 */
export async function verifyStableFileDescriptorObservation(
    handle: fsp.FileHandle,
    filePath: string,
    before: fsSync.Stats,
): Promise<fsSync.Stats> {
    const after = await handle.stat();
    if (
        !sameFileIdentity(before, after)
        || after.size !== before.size
        || after.mtimeMs !== before.mtimeMs
        || after.ctimeMs !== before.ctimeMs
    ) {
        throw new RootBoundFileError(
            'source_changed_during_inspection',
            `File changed while being read: ${filePath}`,
        );
    }
    return after;
}

/**
 * Verify that an observed descriptor stayed unchanged and that the pathname
 * still names the same file after the read completed.
 */
export async function verifyStableFileObservation(
    handle: fsp.FileHandle,
    filePath: string,
    rootDir: string,
    before: fsSync.Stats,
    options: { rejectFinalSymlink?: boolean } = {},
): Promise<void> {
    const after = await verifyStableFileDescriptorObservation(handle, filePath, before);

    const currentPathHandle = options.rejectFinalSymlink
        ? await openRegularFileInsideRootNoFollow(filePath, rootDir)
        : await openRegularFileInsideRoot(filePath, rootDir);
    try {
        const currentPathStat = await currentPathHandle.stat();
        if (!sameFileIdentity(after, currentPathStat)) {
            throw new RootBoundFileError(
                'path_identity_changed_during_inspection',
                `File path was replaced while being read: ${filePath}`,
            );
        }
    } finally {
        await currentPathHandle.close().catch(() => undefined);
    }
}

/**
 * Read window for readFileHandleExactly. It matches the highWaterMark of the
 * ReadStream this replaced, so the measurement ledger keeps the same maximum
 * window while the read itself stays a plain descriptor read. A descriptor
 * read may return fewer bytes than the window, so per-chunk read boundaries
 * are not guaranteed to be identical to the stream's.
 */
const EXACT_READ_WINDOW_BYTES = 64 * 1024;

/**
 * Read exactly the byte length already observed from an open descriptor.
 * The read is capped at one byte beyond that length so concurrent growth is
 * detected without allowing an unbounded read-to-EOF allocation.
 */
export async function readFileHandleExactly(
    handle: fsp.FileHandle,
    expectedSize: number,
    measurementObservation?: SourceMeasurementObservation,
    options: { deferSuccessfulObservationOutcome?: boolean; signal?: AbortSignal } = {},
): Promise<Buffer> {
    let totalBytes = 0;
    try {
        options.signal?.throwIfAborted();
        if (!Number.isSafeInteger(expectedSize) || expectedSize < 0) {
            throw new Error(`Observed file size is invalid: ${expectedSize}`);
        }
        // The extra byte is the growth probe: reading it proves the file did
        // not grow past the observed length. For a zero-length observation the
        // probe is the whole read, so an empty file still costs one read.
        const buffer = Buffer.allocUnsafe(expectedSize + 1);
        while (totalBytes < buffer.length) {
            options.signal?.throwIfAborted();
            const { bytesRead } = await handle.read(
                buffer,
                totalBytes,
                Math.min(EXACT_READ_WINDOW_BYTES, buffer.length - totalBytes),
                totalBytes,
            );
            if (bytesRead === 0) break;
            const startByte = totalBytes;
            totalBytes += bytesRead;
            recordSourceIo({
                observation: measurementObservation,
                startByte,
                endByte: totalBytes,
                basis: 'stream_chunk',
            });
            options.signal?.throwIfAborted();
            if (totalBytes > expectedSize) {
                throw new RootBoundFileError(
                    'source_changed_during_inspection',
                    'File grew beyond the observed size while being read.',
                );
            }
        }
        options.signal?.throwIfAborted();
        if (totalBytes !== expectedSize) {
            throw new RootBoundFileError(
                'source_changed_during_inspection',
                `File byte length ${totalBytes} does not match the observed size ${expectedSize}.`,
            );
        }
        if (!options.deferSuccessfulObservationOutcome) {
            finishSourceMeasurementObservation({
                observation: measurementObservation,
                status: 'completed',
            });
        }
        return totalBytes === 0 ? Buffer.alloc(0) : buffer.subarray(0, totalBytes);
    } catch (error) {
        finishSourceMeasurementObservation({
            observation: measurementObservation,
            status: totalBytes > 0 ? 'partial' : 'failed',
        });
        throw error;
    }
}

/**
 * Synchronous form of readFileHandleExactly for a raw descriptor, with the
 * same exact-length contract: it reads at most one byte beyond the observed
 * size so growth is detected without an unbounded read-to-EOF allocation.
 * When a measurement observation is supplied, each chunk's true range is
 * recorded once as it is obtained and the observation finishes on success
 * (unless deferred for post-read stability verification) or on failure as
 * partial/failed by the bytes actually obtained.
 */
export function readFileDescriptorExactlySync(
    fd: number,
    expectedSize: number,
    scratchBuffer?: Buffer,
    measurementObservation?: SourceMeasurementObservation,
    options: { deferSuccessfulObservationOutcome?: boolean } = {},
): Buffer {
    let totalBytes = 0;
    try {
        if (!Number.isSafeInteger(expectedSize) || expectedSize < 0) {
            throw new Error(`Observed file size is invalid: ${expectedSize}`);
        }
        const limit = expectedSize + 1;
        const buffer = scratchBuffer && scratchBuffer.length >= limit
            ? scratchBuffer
            : Buffer.allocUnsafe(limit);
        while (totalBytes < limit) {
            const bytesRead = fsSync.readSync(fd, buffer, totalBytes, limit - totalBytes, totalBytes);
            if (bytesRead === 0) break;
            const startByte = totalBytes;
            totalBytes += bytesRead;
            recordSourceIo({
                observation: measurementObservation,
                startByte,
                endByte: totalBytes,
                basis: 'descriptor_read',
            });
            if (totalBytes > expectedSize) {
                throw new RootBoundFileError(
                    'source_changed_during_inspection',
                    'File grew beyond the observed size while being read.',
                );
            }
        }
        if (totalBytes !== expectedSize) {
            throw new RootBoundFileError(
                'source_changed_during_inspection',
                `File byte length ${totalBytes} does not match the observed size ${expectedSize}.`,
            );
        }
        if (!options.deferSuccessfulObservationOutcome) {
            finishSourceMeasurementObservation({
                observation: measurementObservation,
                status: 'completed',
            });
        }
        return totalBytes === 0 ? Buffer.alloc(0) : buffer.subarray(0, totalBytes);
    } catch (error) {
        finishSourceMeasurementObservation({
            observation: measurementObservation,
            status: totalBytes > 0 ? 'partial' : 'failed',
        });
        throw error;
    }
}

export function canUseDescriptorBoundSyncReads(): boolean {
    const noFollow = fsSync.constants.O_NOFOLLOW;
    return process.platform === 'linux' && typeof noFollow === 'number' && noFollow !== 0;
}

export interface ReadStableRegularFileSyncOptions {
    maxBytes: number;
    preStat?: fsSync.Stats;
    scratchBuffer?: Buffer;
    /**
     * When supplied, the read is measured as one whole-file observation:
     * true descriptor ranges are recorded as they are obtained and the
     * outcome finishes completed only after post-read stability passes
     * (partial/failed by bytes obtained on failure or abort). The byte
     * ceiling is enforced before the observation begins, mirroring the
     * async authorized reader, so denied oversized files record nothing.
     */
    sourceMeasurement?: { owner: SourceIoOwner; scanKind: 'complete' | 'partial' };
    signal?: AbortSignal;
    /** Optional test hook invoked after open and size check, before content read. */
    onBeforeRead?: (observedStat: fsSync.Stats) => void;
}

export type ReadStableRegularFileSyncResult =
    | {
        status: 'ok';
        bytes: Buffer;
        observedStat: fsSync.Stats;
        realPath: string;
        /** Measurement observation for processing reuse by the caller, when measured. */
        sourceMeasurementObservation?: SourceMeasurementObservation;
    }
    | {
        status: 'too_large';
        observedSize: number;
    };

/**
 * Synchronous descriptor-bound regular-file read with post-read stability
 * verification and final-symlink rejection.
 *
 * Security & TOCTOU invariants (Linux O_NOFOLLOW + /proc/self/fd):
 * 1. Opens with O_RDONLY | O_NOFOLLOW | O_NONBLOCK so a raced final symlink
 *    or FIFO cannot redirect or block the read.
 * 2. Verifies fstat matches preStat (dev/ino + regular file) and readlink of
 *    /proc/self/fd/<fd> equals the exact canonical path inside rootDir,
 *    blocking any concurrent parent-directory symlink swap before reading.
 * 3. Enforces maxBytes on postStat.size before allocating or reading bytes.
 * 4. Reads at most expectedSize + 1 bytes (exact-length growth/truncation check).
 * 5. While fd is still open, re-verifies fstat (dev/ino/size/mtime/ctime),
 *    re-verifies /proc/self/fd/<fd> (catches unlink/rename-over-top -> "(deleted)"),
 *    and lstats the pathname to confirm it still names the same regular inode.
 *
 * When scratchBuffer is supplied, the returned `bytes` may be a subarray view
 * into scratchBuffer and is only valid until the next call reusing that buffer.
 */
export function readStableRegularFileInsideRootNoFollowSync(
    filePath: string,
    rootDir: string,
    options: ReadStableRegularFileSyncOptions,
): ReadStableRegularFileSyncResult {
    const normalizedRoot = trimTrailingSeparators(path.normalize(rootDir));
    const normalizedPath = path.normalize(path.resolve(filePath));
    if (!isRealPathInsideRoot(normalizedPath, normalizedRoot)) {
        throw new RootBoundFileError(
            'root_binding_invalid',
            `Path escapes indexed root or is unreadable: ${filePath}`,
        );
    }

    const preStat = options.preStat ?? fsSync.lstatSync(normalizedPath);
    if (preStat.isSymbolicLink() || !preStat.isFile()) {
        throw new RootBoundFileError(
            'root_binding_invalid',
            `Attempted to open symbolic-link or non-file path: ${filePath}`,
        );
    }

    const openFlags = fsSync.constants.O_RDONLY
        | requiredOpenFlag('O_NOFOLLOW')
        | (fsSync.constants.O_NONBLOCK ?? 0);
    let fd: number;
    try {
        fd = fsSync.openSync(normalizedPath, openFlags);
    } catch (error: unknown) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code === 'ELOOP' || code === 'ENOENT') {
            throw new RootBoundFileError(
                'path_identity_changed_during_inspection',
                `File path was replaced before open: ${filePath}`,
            );
        }
        throw error;
    }

    try {
        const postStat = fsSync.fstatSync(fd);
        if (!postStat.isFile() || !sameFileIdentity(preStat, postStat)) {
            throw new RootBoundFileError(
                'path_identity_changed_during_inspection',
                `Opened descriptor drifted from verified path: ${filePath}`,
            );
        }
        const realPath = descriptorPathInsideRootSync(fd, normalizedRoot);
        if (realPath !== normalizedPath) {
            throw new RootBoundFileError(
                'root_binding_invalid',
                `Opened file differs from its authorized path: ${filePath}`,
            );
        }
        if (postStat.size > options.maxBytes) {
            return { status: 'too_large', observedSize: postStat.size };
        }
        options.signal?.throwIfAborted();
        const measurementObservation = options.sourceMeasurement
            ? beginSourceMeasurementObservation({
                owner: options.sourceMeasurement.owner,
                filePath: normalizedPath,
                logicalBytesRequested: postStat.size,
                scanKind: options.sourceMeasurement.scanKind,
            })
            : undefined;
        // The exact reader finishes the observation itself when it throws;
        // after it returns (deferred success) this function owns finishing:
        // completed only once stability passes, otherwise partial/failed by
        // the bytes actually obtained, on failure and abort alike.
        let obtainedBytes = 0;
        let exactFinishedObservation = false;
        let bytes: Buffer;
        try {
            options.onBeforeRead?.(postStat);
            options.signal?.throwIfAborted();
            try {
                bytes = readFileDescriptorExactlySync(fd, postStat.size, options.scratchBuffer, measurementObservation, {
                    deferSuccessfulObservationOutcome: true,
                });
            } catch (error) {
                exactFinishedObservation = true;
                throw error;
            }
            obtainedBytes = postStat.size;
            options.signal?.throwIfAborted();
        } catch (error) {
            if (measurementObservation && !exactFinishedObservation) {
                finishSourceMeasurementObservation({
                    observation: measurementObservation,
                    status: obtainedBytes > 0 ? 'partial' : 'failed',
                });
            }
            throw error;
        }

        let measurementFinished = false;
        try {
        options.signal?.throwIfAborted();
        const afterStat = fsSync.fstatSync(fd);
        if (
            !sameFileIdentity(postStat, afterStat)
            || afterStat.size !== postStat.size
            || afterStat.mtimeMs !== postStat.mtimeMs
            || afterStat.ctimeMs !== postStat.ctimeMs
        ) {
            throw new RootBoundFileError(
                'source_changed_during_inspection',
                `File changed while being read: ${filePath}`,
            );
        }
        let postRealPath: string;
        try {
            postRealPath = descriptorPathInsideRootSync(fd, normalizedRoot);
        } catch {
            throw new RootBoundFileError(
                'path_identity_changed_during_inspection',
                `File path was replaced while being read: ${filePath}`,
            );
        }
        if (postRealPath !== normalizedPath) {
            throw new RootBoundFileError(
                'path_identity_changed_during_inspection',
                `File path was replaced while being read: ${filePath}`,
            );
        }
        let currentStat: fsSync.Stats;
        try {
            currentStat = fsSync.lstatSync(normalizedPath);
        } catch {
            throw new RootBoundFileError(
                'path_identity_changed_during_inspection',
                `File path was replaced while being read: ${filePath}`,
            );
        }
        if (
            currentStat.isSymbolicLink()
            || !currentStat.isFile()
            || !sameFileIdentity(afterStat, currentStat)
        ) {
            throw new RootBoundFileError(
                'path_identity_changed_during_inspection',
                `File path was replaced while being read: ${filePath}`,
            );
        }
        options.signal?.throwIfAborted();
        if (measurementObservation) {
            measurementFinished = true;
            finishSourceMeasurementObservation({ observation: measurementObservation, status: 'completed' });
        }
        return {
            status: 'ok',
            bytes,
            observedStat: postStat,
            realPath,
            ...(measurementObservation ? { sourceMeasurementObservation: measurementObservation } : {}),
        };
        } catch (error) {
            if (measurementObservation && !measurementFinished) {
                finishSourceMeasurementObservation({
                    observation: measurementObservation,
                    status: obtainedBytes > 0 ? 'partial' : 'failed',
                });
            }
            throw error;
        }
    } finally {
        try {
            fsSync.closeSync(fd);
        } catch {
            // Preserve any read/validation error over close errors.
        }
    }
}

/**
 * Synchronous form of openRegularFileInsideRoot, with the same checks in the
 * same order. Per-file source reads run once per indexed file, and the async
 * form costs about seven thread-pool round trips each. The caller closes the
 * descriptor with fs.closeSync.
 */
export function openRegularFileInsideRootSync(filePath: string, rootDir: string): number {
    let realPath: string;
    try {
        realPath = trimTrailingSeparators(path.normalize(fsSync.realpathSync.native(filePath)));
    } catch {
        throw new Error(`Path is unreadable: ${filePath}`);
    }
    if (!isRealPathInsideRoot(realPath, rootDir)) {
        throw new RootBoundFileError(
            'root_binding_invalid',
            'Resolved path escapes indexed root.',
        );
    }

    const preStat = fsSync.lstatSync(realPath);
    if (preStat.isSymbolicLink() || !preStat.isFile()) {
        throw new Error(`Attempted to open non-file path: ${filePath}`);
    }

    const fd = fsSync.openSync(realPath, fsSync.constants.O_RDONLY | requiredOpenFlag('O_NOFOLLOW'));
    try {
        const postStat = fsSync.fstatSync(fd);
        if (!postStat.isFile() || !sameFileIdentity(postStat, preStat)) {
            throw new Error(`Opened descriptor drifted from verified path: ${filePath}`);
        }
        descriptorPathInsideRootSync(fd, rootDir);
        return fd;
    } catch (error) {
        try {
            fsSync.closeSync(fd);
        } catch {
            // The open error is the one to report.
        }
        throw error;
    }
}

export interface OpenedDirectoryInsideRoot {
    fd: number;
    descriptorPath: string;
    realPath: string;
}

/**
 * Synchronous form of openInsideRoot for directories, with the same checks in
 * the same order. A scan opens every directory, and the async form costs about
 * six thread-pool round trips each; under indexing load the pool also serves
 * vector and payload I/O, so those waits dominate the scan. The caller closes
 * the descriptor with fs.closeSync.
 */
export function openDirectoryInsideRootSync(
    directoryPath: string,
    rootDir: string,
): OpenedDirectoryInsideRoot {
    let realPath: string;
    try {
        realPath = trimTrailingSeparators(path.normalize(fsSync.realpathSync.native(directoryPath)));
    } catch {
        throw new Error(`Path is unreadable: ${directoryPath}`);
    }
    if (!isRealPathInsideRoot(realPath, rootDir)) {
        throw new RootBoundFileError(
            'root_binding_invalid',
            'Resolved path escapes indexed root.',
        );
    }

    const preStat = fsSync.lstatSync(realPath);
    if (preStat.isSymbolicLink() || !preStat.isDirectory()) {
        throw new Error(`Attempted to open non-directory path: ${directoryPath}`);
    }

    const fd = fsSync.openSync(
        realPath,
        fsSync.constants.O_RDONLY | requiredOpenFlag('O_NOFOLLOW') | requiredOpenFlag('O_DIRECTORY'),
    );
    try {
        const postStat = fsSync.fstatSync(fd);
        if (!postStat.isDirectory() || !sameFileIdentity(postStat, preStat)) {
            throw new Error(`Opened descriptor drifted from verified path: ${directoryPath}`);
        }
        return {
            fd,
            realPath: descriptorPathInsideRootSync(fd, rootDir),
            descriptorPath: descriptorLinkForFd(fd),
        };
    } catch (error) {
        try {
            fsSync.closeSync(fd);
        } catch {
            // The open error is the one to report.
        }
        throw error;
    }
}
