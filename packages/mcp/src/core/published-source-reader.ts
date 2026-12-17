import fs from "node:fs";
import path from "node:path";
import {
    RootBoundFileError,
    beginSourceMeasurementObservation,
    canUseDescriptorBoundSyncReads,
    finishSourceMeasurementObservation,
    openRegularFileWithIdentityInsideRoot,
    openRegularFileInsideRootNoFollow,
    readFileHandleExactly,
    readStableRegularFileInsideRootNoFollowSync,
    sourceIoOwnerForCurrentOperation,
    verifyStableFileObservation,
    type RootBoundFileIdentity,
    type SourceIoOwner,
    type SourceMeasurementObservation,
} from "@satori-code/core";
import {
    openAuthorizedPublishedFile,
    PublishedFileAuthorizationError,
} from "./published-file-authorization.js";
import type { SessionWorkspacePolicy, WorkspacePolicyEpoch } from "./session-workspace-policy.js";

/**
 * Whole-file byte ceiling for navigation source reads. Mirrors the read_file
 * contract (config READ_FILE_MAX_BYTES; default 8 MiB) so file_outline and
 * call_graph never allocate or serve source bytes above the same ceiling.
 */
export const READ_FILE_MAX_BYTES_DEFAULT = 8 * 1024 * 1024;

export type AuthorizedSourceReadErrorCode = "FILE_TOO_LARGE" | "FILE_REPLACED";

/**
 * Structured failure raised by readAuthorizedPublishedSource after a file was
 * authorized. Tools map the code onto their own denial envelope; the error
 * never carries source content.
 */
export class AuthorizedSourceReadError extends Error {
    readonly code: AuthorizedSourceReadErrorCode;
    readonly maxBytes?: number;
    readonly observedSize?: number;

    constructor(
        code: AuthorizedSourceReadErrorCode,
        message: string,
        extra?: { maxBytes?: number; observedSize?: number },
    ) {
        super(message);
        this.name = "AuthorizedSourceReadError";
        this.code = code;
        if (extra?.maxBytes !== undefined) {
            this.maxBytes = extra.maxBytes;
        }
        if (extra?.observedSize !== undefined) {
            this.observedSize = extra.observedSize;
        }
    }
}

export type AuthorizedSourceRead = Readonly<{
    bytes: Buffer;
    codebaseRoot: string;
    absolutePath: string;
    relativePath: string;
    observedStat: fs.Stats;
    identity: RootBoundFileIdentity;
    /**
     * The measurement observation the reader created when sourceMeasurement
     * was supplied; consumers use it for their own processing bookkeeping
     * (for example read_file's selector record).
     */
    sourceMeasurementObservation?: SourceMeasurementObservation;
}>;

/**
 * Read one authorized published file under the navigation byte ceiling.
 *
 * Composition, in order:
 *
 * 1. openAuthorizedPublishedFile performs the full publication authorization
 *    (workspace policy, codebase-root containment, manifest membership, final
 *    symlink/regular-file checks, descriptor-bound root binding). It is
 *    unchanged; this reader only composes it.
 * 2. The byte ceiling is enforced on the observed stat BEFORE any allocation
 *    or content read (FILE_TOO_LARGE).
 * 3. The optional onAuthorized hook runs after the ceiling check and before
 *    the content read (read_file uses it to touch the resolved codebase root;
 *    navigation handlers do not need it).
 * 4. The content read is descriptor-bound and capped at the observed byte
 *    length (readFileHandleExactly), so concurrent growth can never allocate
 *    beyond the ceiling and is detected as a change.
 * 5. verifyStableFileObservation re-checks the descriptor stat and reopens the
 *    pathname to confirm it still names the same file; any drift fails closed
 *    as FILE_REPLACED.
 * 6. The descriptor is closed on success AND failure; the caller never owns a
 *    handle and no pathname-based read ever happens here.
 */
type AuthorizedSourceOpenInput = {
    workspacePolicy: SessionWorkspacePolicy;
    codebaseRoot: string;
    requestedPath: string;
    maxBytes?: number;
    signal?: AbortSignal;
    onAuthorized?: (observedStat: fs.Stats) => Promise<void> | void;
    sourceMeasurement?: {
        owner: SourceIoOwner;
        filePath: string;
        scanKind: "complete" | "partial";
    };
};

/**
 * Open an authorized regular file under `codebaseRoot` WITHOUT a publication
 * manifest check. This is the plain-read fallback opener: callers must apply
 * their own path policy (workspace authorization above, ignore rules in the
 * caller) before calling, because no manifest membership is verified here.
 * Every other layer of `openAuthorizedPublishedFile` is preserved exactly:
 * workspace root/parent authorization, separator-boundary containment,
 * final-symlink rejection before any existence disclosure, regular-file
 * rejection, and the descriptor-bound identity open.
 */
export async function openAuthorizedUnindexedFile(input: {
    expectedCanonicalPath?: string;
    workspacePolicy: SessionWorkspacePolicy;
    codebaseRoot: string;
    requestedPath: string;
}): Promise<Awaited<ReturnType<typeof openAuthorizedPublishedFile>>> {
    const canonicalRoot = input.workspacePolicy.authorizeRoot(input.codebaseRoot).canonicalPath;
    if (canonicalRoot !== path.resolve(input.codebaseRoot)) {
        throw new PublishedFileAuthorizationError("OUTSIDE_CODEBASE_ROOT", "The codebase root changed.");
    }
    const logicalPath = path.resolve(input.requestedPath);
    const parent = input.workspacePolicy.authorizePath(path.dirname(logicalPath)).canonicalPath;
    const canonicalPath = path.join(parent, path.basename(logicalPath));
    // An ancestor alias may have changed since the caller evaluated ignore rules.
    if (input.expectedCanonicalPath && input.expectedCanonicalPath !== canonicalPath) {
        throw new PublishedFileAuthorizationError(
            "OUTSIDE_CODEBASE_ROOT",
            `Requested path changed during authorization: ${input.requestedPath}`,
        );
    }
    if (!(canonicalPath === canonicalRoot || canonicalPath.startsWith(`${canonicalRoot}${path.sep}`))) {
        throw new PublishedFileAuthorizationError(
            "OUTSIDE_CODEBASE_ROOT",
            `Requested path resolves outside the codebase root: ${input.requestedPath}`,
        );
    }
    const relativePath = normalizeRelativePath(path.relative(canonicalRoot, canonicalPath));
    if (
        relativePath.length === 0
        || relativePath === ".."
        || relativePath.startsWith("../")
        || path.isAbsolute(relativePath)
    ) {
        throw new PublishedFileAuthorizationError(
            "OUTSIDE_CODEBASE_ROOT",
            `Requested path has no codebase-relative path: ${input.requestedPath}`,
        );
    }
    let preStat: fs.Stats | undefined;
    try {
        preStat = fs.lstatSync(canonicalPath);
    } catch {
        preStat = undefined;
    }
    if (preStat?.isSymbolicLink()) {
        throw new PublishedFileAuthorizationError(
            "FINAL_SYMLINK_REJECTED",
            `Final path component is a symlink: ${input.requestedPath}`,
        );
    }
    if (!preStat) {
        throw new PublishedFileAuthorizationError(
            "NOT_A_REGULAR_FILE",
            `Requested file does not exist: ${input.requestedPath}`,
        );
    }
    if (!preStat.isFile()) {
        throw new PublishedFileAuthorizationError(
            "NOT_A_REGULAR_FILE",
            `Requested path is not a regular file: ${input.requestedPath}`,
        );
    }
    const opened = await openRegularFileWithIdentityInsideRoot(canonicalPath, canonicalRoot, {
        rejectFinalSymlink: true,
    });
    if (opened.identity.canonicalRelativePath !== relativePath) {
        await opened.handle.close();
        throw new PublishedFileAuthorizationError(
            "OUTSIDE_CODEBASE_ROOT",
            `Opened file differs from its authorized path: ${input.requestedPath}`,
        );
    }
    return Object.freeze({
        handle: opened.handle,
        codebaseRoot: canonicalRoot,
        absolutePath: canonicalPath,
        relativePath,
        observedStat: opened.observedStat,
        identity: opened.identity,
    });
}

async function readAuthorizedSourceWithOpener(
    input: AuthorizedSourceOpenInput,
    open: () => Promise<Awaited<ReturnType<typeof openAuthorizedPublishedFile>>>,
): Promise<AuthorizedSourceRead> {
    input.signal?.throwIfAborted();
    const maxBytes = Math.max(1, input.maxBytes ?? READ_FILE_MAX_BYTES_DEFAULT);
    const authorized = await open();
    const { handle, codebaseRoot, absolutePath, relativePath, observedStat, identity } = authorized;
    try {
        input.signal?.throwIfAborted();
        // Hard pre-read byte ceiling: deny before allocating a whole-file
        // buffer or reading any content.
        if (observedStat.size > maxBytes) {
            throw new AuthorizedSourceReadError(
                "FILE_TOO_LARGE",
                `File size ${observedStat.size} exceeds READ_FILE_MAX_BYTES (${maxBytes}).`,
                { maxBytes, observedSize: observedStat.size },
            );
        }

        await input.onAuthorized?.(observedStat);
        input.signal?.throwIfAborted();

        const measurementObservation = input.sourceMeasurement
            ? beginSourceMeasurementObservation({
                owner: input.sourceMeasurement.owner,
                filePath: input.sourceMeasurement.filePath,
                logicalBytesRequested: observedStat.size,
                scanKind: input.sourceMeasurement.scanKind,
            })
            : undefined;

        // Descriptor-bound read capped at the observed byte length with deferred outcome:
        // growth, truncation, or path identity drift during read/verification surfaces
        // as a RootBoundFileError and is caught and mapped to AuthorizedSourceReadError("FILE_REPLACED").
        // Measurement observation is finalized as completed only after verifyStableFileObservation passes.
        let bytes: Buffer;
        let readSucceeded = false;
        let measurementFinished = false;
        try {
            bytes = await readFileHandleExactly(
                handle,
                observedStat.size,
                measurementObservation,
                {
                    deferSuccessfulObservationOutcome: true,
                    ...(input.signal ? { signal: input.signal } : {}),
                },
            );
            readSucceeded = true;
            input.signal?.throwIfAborted();

            await verifyStableFileObservation(handle, absolutePath, codebaseRoot, observedStat, {
                rejectFinalSymlink: true,
            });
            input.signal?.throwIfAborted();

            if (measurementObservation) {
                measurementFinished = true;
                finishSourceMeasurementObservation({
                    observation: measurementObservation,
                    status: "completed",
                });
            }
        } catch (error) {
            if (readSucceeded && measurementObservation && !measurementFinished) {
                finishSourceMeasurementObservation({
                    observation: measurementObservation,
                    status: bytes!.length > 0 ? "partial" : "failed",
                });
            }
            if (error instanceof RootBoundFileError) {
                throw new AuthorizedSourceReadError("FILE_REPLACED", error.message);
            }
            throw error;
        }

        return Object.freeze({
            bytes,
            codebaseRoot,
            absolutePath,
            relativePath,
            observedStat,
            identity,
            ...(measurementObservation ? { sourceMeasurementObservation: measurementObservation } : {}),
        });
    } finally {
        // The descriptor is released on success, denial, and error alike.
        await handle.close().catch(() => undefined);
    }
}

export async function readAuthorizedPublishedSource(input: AuthorizedSourceOpenInput & {
    publishedRelativePaths: ReadonlySet<string>;
}): Promise<AuthorizedSourceRead> {
    return readAuthorizedSourceWithOpener(input, () => openAuthorizedPublishedFile({
        workspacePolicy: input.workspacePolicy,
        codebaseRoot: input.codebaseRoot,
        requestedPath: input.requestedPath,
        publishedRelativePaths: input.publishedRelativePaths,
    }));
}

/**
 * Plain-read fallback twin of `readAuthorizedPublishedSource` for roots with
 * no ready Publication. Shares the byte ceiling, descriptor-bound read, and
 * stability verification; the opener skips only the manifest membership
 * check (see `openAuthorizedUnindexedFile`). Callers own ignore-policy
 * enforcement before invoking this reader.
 */
export async function readAuthorizedUnindexedSource(
    input: AuthorizedSourceOpenInput & { expectedCanonicalPath?: string },
): Promise<AuthorizedSourceRead> {
    return readAuthorizedSourceWithOpener(input, () => openAuthorizedUnindexedFile({
        expectedCanonicalPath: input.expectedCanonicalPath,
        workspacePolicy: input.workspacePolicy,
        codebaseRoot: input.codebaseRoot,
        requestedPath: input.requestedPath,
    }));
}

/**
 * Bounded, symlink-rejecting, descriptor-bound root read for callers without
 * an active SessionWorkspacePolicy (e.g. direct unit-level change-impact
 * invocation). Enforces the same byte ceiling and stability invariants as
 * `readAuthorizedPublishedSource` and returns `undefined` on any denial,
 * symlink, size overflow, or concurrent file replacement.
 */
export async function readBoundedRootSourceText(input: {
    codebaseRoot: string;
    relativeFile: string;
    maxBytes?: number;
    signal?: AbortSignal;
}): Promise<string | undefined> {
    input.signal?.throwIfAborted();
    const maxBytes = Math.max(1, input.maxBytes ?? READ_FILE_MAX_BYTES_DEFAULT);
    const requestedPath = path.resolve(input.codebaseRoot, input.relativeFile);
    let handle: Awaited<ReturnType<typeof openRegularFileInsideRootNoFollow>>;
    try {
        handle = await openRegularFileInsideRootNoFollow(requestedPath, input.codebaseRoot);
    } catch (error) {
        if (input.signal?.aborted) throw error;
        return undefined;
    }
    try {
        input.signal?.throwIfAborted();
        const observedStat = await handle.stat();
        if (!observedStat.isFile() || observedStat.size > maxBytes) {
            return undefined;
        }
        const bytes = await readFileHandleExactly(handle, observedStat.size, undefined, {
            ...(input.signal ? { signal: input.signal } : {}),
        });
        input.signal?.throwIfAborted();
        await verifyStableFileObservation(handle, requestedPath, input.codebaseRoot, observedStat, {
            rejectFinalSymlink: true,
        });
        return bytes.toString("utf8");
    } catch (error) {
        if (input.signal?.aborted) throw error;
        return undefined;
    } finally {
        await handle.close().catch(() => undefined);
    }
}

export type AuthorizedPublishedSourceView = Readonly<{
    bytes: Buffer;
    codebaseRoot: string;
    absolutePath: string;
    relativePath: string;
    observedStat: fs.Stats;
    /**
     * Measurement observation for this read when a source-measurement
     * operation is active; consumers attach processing bookkeeping over
     * these shared bytes to it instead of recording phantom I/O.
     */
    sourceMeasurementObservation?: SourceMeasurementObservation;
}>;

export interface AuthorizedPublishedSourceReader {
    readonly supportsSync: boolean;
    /** Force the next read to re-run workspacePolicy.authorizeRoot (called at scan batch boundaries). */
    revalidateBatch(): void;
    /**
     * Synchronously read an authorized published file into a borrow-scoped view.
     * `view.bytes` may alias a reusable scratch buffer and must not be retained
     * past `consume`.
     */
    withReadSync<T>(
        requestedPath: string,
        consume: (source: AuthorizedPublishedSourceView) => T,
        options?: {
            signal?: AbortSignal;
            onBeforeRead?: (observedStat: fs.Stats) => void;
        },
    ): T;
    /** Borrow-scoped read that uses the Linux descriptor-bound sync path when supported. */
    withRead<T>(
        input: { requestedPath: string; signal?: AbortSignal },
        consume: (source: AuthorizedPublishedSourceView) => T,
    ): Promise<T>;
    /** Read an owned copy of the authorized published bytes. */
    readCopy(input: { requestedPath: string; signal?: AbortSignal }): Promise<AuthorizedPublishedSourceView>;
}

const SCRATCH_BUFFER_BYTES = 256 * 1024;
const ROOT_REVALIDATE_FILE_INTERVAL = 32;

function normalizeRelativePath(value: string): string {
    return value.replace(/\\/g, "/");
}

/**
 * Request-scoped authorized reader for repeated published-file reads under one
 * fixed Publication and SessionWorkspacePolicy (such as call_graph's inbound
 * observational scan and node freshness verification).
 *
 * Consolidated invariants:
 * - `workspacePolicy.authorizeRoot(codebaseRoot)` is validated on first use and
 *   after every `revalidateBatch()` call (each 32-file scan batch), instead of
 *   repeating on every file.
 * - When the policy exposes policy epochs, the verified root is additionally
 *   bound to the epoch captured with it and re-checked on EVERY read (one
 *   stat-witness `lstatSync`): any `workspace-policy.json` change clears the
 *   cached exact parents and re-runs `authorizeRoot` before another byte is
 *   read, so revocation has zero staleness. Policies without epochs (test
 *   doubles) keep the bounded 32-file revalidation interval above.
 * - `authorizedExactParents` memoizes ONLY non-symlinked parent directories
 *   whose canonical path equals their lexical path (`authParent === parentDir`).
 *   Symlinked parent directories are never cached, and if a cached directory is
 *   later swapped to a symlink concurrently, `readStableRegularFileInsideRootNoFollowSync`
 *   checks `/proc/self/fd/<fd> === canonicalPath` before reading any bytes and
 *   fails closed with `OUTSIDE_CODEBASE_ROOT`.
 * - Each file still goes through final-symlink rejection (`lstatSync` +
 *   `O_NOFOLLOW`), manifest membership (`publishedRelativePaths.has`), byte
 *   ceiling enforcement, exact-length descriptor read, and post-read fstat +
 *   `/proc/self/fd` + `lstat` stability verification.
 */
export function createAuthorizedPublishedSourceReader(input: {
    workspacePolicy: SessionWorkspacePolicy;
    codebaseRoot: string;
    publishedRelativePaths: ReadonlySet<string>;
    maxBytes?: number;
}): AuthorizedPublishedSourceReader {
    const { workspacePolicy, codebaseRoot, publishedRelativePaths } = input;
    const maxBytes = Math.max(1, input.maxBytes ?? READ_FILE_MAX_BYTES_DEFAULT);
    const resolvedRoot = path.resolve(codebaseRoot);
    const supportsSync = canUseDescriptorBoundSyncReads();
    const scratchBuffer = supportsSync ? Buffer.allocUnsafe(SCRATCH_BUFFER_BYTES + 1) : undefined;
    const authorizedExactParents = new Set<string>();
    let rootVerifiedForBatch = false;
    let readsSinceRootCheck = 0;
    let verifiedCanonicalRoot: string | undefined;
    let verifiedPolicyEpoch: WorkspacePolicyEpoch | undefined;
    const supportsPolicyEpoch = typeof workspacePolicy.policyEpoch === "function"
        && typeof workspacePolicy.policyEpochIsCurrent === "function";

    const ensureAuthorizedRoot = (): string => {
        if (rootVerifiedForBatch && verifiedCanonicalRoot !== undefined) {
            if (supportsPolicyEpoch) {
                // Zero-staleness path: the cached root is valid only while the
                // policy epoch captured with it is still current (one stat
                // witness check). Any policy-file change clears the cached
                // exact parents and re-authorizes BEFORE more bytes are read,
                // closing the old 32-file revocation gap entirely.
                if (
                    verifiedPolicyEpoch !== undefined
                    && workspacePolicy.policyEpochIsCurrent!(verifiedPolicyEpoch)
                ) {
                    readsSinceRootCheck += 1;
                    return verifiedCanonicalRoot;
                }
                authorizedExactParents.clear();
            } else if (readsSinceRootCheck < ROOT_REVALIDATE_FILE_INTERVAL) {
                // Fallback for policies without epochs (test doubles): bounded
                // 32-file revalidation interval, exactly as before.
                readsSinceRootCheck += 1;
                return verifiedCanonicalRoot;
            }
        }
        // Capture-then-authorize, verified against a second currency check so
        // a policy flip racing authorization can never pair a stale root
        // decision with a fresh epoch (or vice versa). One retry covers the
        // race; a still-unstable policy fails closed.
        for (let attempt = 0; attempt < 2; attempt += 1) {
            const capturedEpoch = supportsPolicyEpoch ? workspacePolicy.policyEpoch!() : undefined;
            const canonicalRoot = workspacePolicy.authorizeRoot(codebaseRoot).canonicalPath;
            if (
                supportsPolicyEpoch
                && (capturedEpoch === undefined || !workspacePolicy.policyEpochIsCurrent!(capturedEpoch))
            ) {
                authorizedExactParents.clear();
                continue;
            }
            if (canonicalRoot !== resolvedRoot) {
                rootVerifiedForBatch = false;
                readsSinceRootCheck = 0;
                verifiedCanonicalRoot = undefined;
                verifiedPolicyEpoch = undefined;
                authorizedExactParents.clear();
                throw new PublishedFileAuthorizationError(
                    "OUTSIDE_CODEBASE_ROOT",
                    "The published codebase root changed.",
                );
            }
            verifiedCanonicalRoot = canonicalRoot;
            verifiedPolicyEpoch = capturedEpoch;
            rootVerifiedForBatch = true;
            readsSinceRootCheck = 1;
            return canonicalRoot;
        }
        rootVerifiedForBatch = false;
        readsSinceRootCheck = 0;
        verifiedCanonicalRoot = undefined;
        verifiedPolicyEpoch = undefined;
        authorizedExactParents.clear();
        throw new PublishedFileAuthorizationError(
            "OUTSIDE_CODEBASE_ROOT",
            "Workspace policy changed during root authorization.",
        );
    };

    const withReadSync = <T>(
        requestedPath: string,
        consume: (source: AuthorizedPublishedSourceView) => T,
        options?: {
            signal?: AbortSignal;
            onBeforeRead?: (observedStat: fs.Stats) => void;
        },
    ): T => {
        options?.signal?.throwIfAborted();
        const canonicalRoot = ensureAuthorizedRoot();
        const logicalPath = path.resolve(requestedPath);
        const parentDir = path.dirname(logicalPath);
        let canonicalParent: string;
        if (authorizedExactParents.has(parentDir)) {
            canonicalParent = parentDir;
        } else {
            canonicalParent = workspacePolicy.authorizePath(parentDir).canonicalPath;
            if (canonicalParent === parentDir) {
                authorizedExactParents.add(parentDir);
            }
        }
        const canonicalPath = path.join(canonicalParent, path.basename(logicalPath));

        if (!(canonicalPath === canonicalRoot || canonicalPath.startsWith(`${canonicalRoot}${path.sep}`))) {
            throw new PublishedFileAuthorizationError(
                "OUTSIDE_CODEBASE_ROOT",
                `Requested path resolves outside the codebase root: ${requestedPath}`,
            );
        }
        const relativePath = normalizeRelativePath(path.relative(canonicalRoot, canonicalPath));
        if (
            relativePath.length === 0
            || relativePath === ".."
            || relativePath.startsWith("../")
            || path.isAbsolute(relativePath)
        ) {
            throw new PublishedFileAuthorizationError(
                "OUTSIDE_CODEBASE_ROOT",
                `Requested path has no codebase-relative path: ${requestedPath}`,
            );
        }

        // Preserve final-symlink rejection before publication lookup (matches
        // openAuthorizedPublishedFile so an in-root symlink to an unpublished
        // file never leaks its resolved relativePath in FILE_NOT_PUBLISHED).
        let preStat: fs.Stats | undefined;
        try {
            preStat = fs.lstatSync(canonicalPath);
        } catch {
            preStat = undefined;
        }
        if (preStat?.isSymbolicLink()) {
            throw new PublishedFileAuthorizationError(
                "FINAL_SYMLINK_REJECTED",
                `Final path component is a symlink: ${requestedPath}`,
            );
        }
        if (!publishedRelativePaths.has(relativePath)) {
            throw new PublishedFileAuthorizationError(
                "FILE_NOT_PUBLISHED",
                `File is not in the published source manifest: ${relativePath}`,
            );
        }
        if (!preStat) {
            throw new PublishedFileAuthorizationError(
                "NOT_A_REGULAR_FILE",
                `Requested file does not exist: ${requestedPath}`,
            );
        }
        if (!preStat.isFile()) {
            throw new PublishedFileAuthorizationError(
                "NOT_A_REGULAR_FILE",
                `Requested path is not a regular file: ${requestedPath}`,
            );
        }

        options?.signal?.throwIfAborted();
        let readResult: ReturnType<typeof readStableRegularFileInsideRootNoFollowSync>;
        try {
            // This reader exists for navigation bulk scans, so its reads are
            // measured whenever a ledger operation is active (owner derived
            // from the operation, graph_site by default). With no active
            // operation the observation is undefined and measurement is a
            // no-op, keeping the disabled path cheap.
            readResult = readStableRegularFileInsideRootNoFollowSync(canonicalPath, canonicalRoot, {
                maxBytes,
                preStat,
                scratchBuffer,
                sourceMeasurement: {
                    owner: sourceIoOwnerForCurrentOperation("graph_site"),
                    scanKind: "complete",
                },
                ...(options?.signal ? { signal: options.signal } : {}),
                ...(options?.onBeforeRead ? { onBeforeRead: options.onBeforeRead } : {}),
            });
        } catch (error) {
            if (error instanceof RootBoundFileError) {
                if (error.code === "root_binding_invalid") {
                    authorizedExactParents.delete(parentDir);
                    throw new PublishedFileAuthorizationError("OUTSIDE_CODEBASE_ROOT", error.message);
                }
                throw new AuthorizedSourceReadError("FILE_REPLACED", error.message);
            }
            throw error;
        }
        if (readResult.status === "too_large") {
            throw new AuthorizedSourceReadError(
                "FILE_TOO_LARGE",
                `File size ${readResult.observedSize} exceeds READ_FILE_MAX_BYTES (${maxBytes}).`,
                { maxBytes, observedSize: readResult.observedSize },
            );
        }
        options?.signal?.throwIfAborted();
        return consume({
            bytes: readResult.bytes,
            codebaseRoot: canonicalRoot,
            absolutePath: canonicalPath,
            relativePath,
            observedStat: readResult.observedStat,
            ...(readResult.sourceMeasurementObservation
                ? { sourceMeasurementObservation: readResult.sourceMeasurementObservation }
                : {}),
        });
    };

    return {
        supportsSync,
        revalidateBatch(): void {
            rootVerifiedForBatch = false;
            readsSinceRootCheck = 0;
        },
        withReadSync,
        async withRead<T>(
            readInput: { requestedPath: string; signal?: AbortSignal },
            consume: (source: AuthorizedPublishedSourceView) => T,
        ): Promise<T> {
            if (supportsSync) {
                return withReadSync(readInput.requestedPath, consume, { signal: readInput.signal });
            }
            const sourceRead = await readAuthorizedPublishedSource({
                workspacePolicy,
                codebaseRoot,
                requestedPath: readInput.requestedPath,
                publishedRelativePaths,
                maxBytes,
                signal: readInput.signal,
                sourceMeasurement: {
                    owner: sourceIoOwnerForCurrentOperation("graph_site"),
                    filePath: readInput.requestedPath,
                    scanKind: "complete",
                },
            });
            return consume(sourceRead);
        },
        async readCopy(readInput: { requestedPath: string; signal?: AbortSignal }): Promise<AuthorizedPublishedSourceView> {
            if (supportsSync) {
                return withReadSync(readInput.requestedPath, (source) => Object.freeze({
                    bytes: Buffer.from(source.bytes),
                    codebaseRoot: source.codebaseRoot,
                    absolutePath: source.absolutePath,
                    relativePath: source.relativePath,
                    observedStat: source.observedStat,
                    ...(source.sourceMeasurementObservation
                        ? { sourceMeasurementObservation: source.sourceMeasurementObservation }
                        : {}),
                }), { signal: readInput.signal });
            }
            return readAuthorizedPublishedSource({
                workspacePolicy,
                codebaseRoot,
                requestedPath: readInput.requestedPath,
                publishedRelativePaths,
                maxBytes,
                signal: readInput.signal,
                sourceMeasurement: {
                    owner: sourceIoOwnerForCurrentOperation("graph_site"),
                    filePath: readInput.requestedPath,
                    scanKind: "complete",
                },
            });
        },
    };
}
