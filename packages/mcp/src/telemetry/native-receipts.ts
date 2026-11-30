import fs from "node:fs";
import path from "node:path";
import type { InvocationReceiptSink } from "./invocation.js";

export const NATIVE_RECEIPT_FILE = "invocation-telemetry.v1.jsonl";
export const NATIVE_RECEIPT_PREVIOUS_FILE = "invocation-telemetry.v1.previous.jsonl";
export const NATIVE_RECEIPT_SEGMENT_BYTES = 4 * 1024 * 1024;
export const NATIVE_RECEIPT_MAX_ROW_BYTES = 4096;

function privateRegularFile(stat: fs.Stats): boolean {
    return stat.isFile() && stat.nlink === 1 && stat.uid === process.getuid!()
        && (stat.mode & 0o077) === 0;
}

function verifyPreviousIfPresent(file: string, segmentBytes: number): boolean {
    try {
        const stat = fs.lstatSync(file);
        return privateRegularFile(stat) && stat.size <= segmentBytes;
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === "ENOENT";
    }
}

/** Discard only a torn final row left by an interrupted append. */
function recoverTail(fd: number, size: number): number | undefined {
    if (size === 0) return 0;
    const count = Math.min(size, NATIVE_RECEIPT_MAX_ROW_BYTES);
    const tail = Buffer.allocUnsafe(count);
    if (fs.readSync(fd, tail, 0, count, size - count) !== count) return undefined;
    if (tail[count - 1] === 10) return size;
    const newline = tail.lastIndexOf(10);
    if (newline < 0 && count < size) return undefined;
    const completeSize = newline < 0 ? 0 : size - count + newline + 1;
    fs.ftruncateSync(fd, completeSize);
    return completeSize;
}

/**
 * Best-effort native invocation receipts. The native broker's lifetime
 * election lock and one-engine-at-a-time lifecycle provide a single writer
 * for its identity directory, including successive engine epochs.
 *
 * Never use a caller-supplied path or raw stderr here. The directory is
 * already created by the managed launcher; its descriptor anchors child
 * access against parent replacement. Same-UID processes are in the runtime
 * trust boundary. Retain at most two bounded segments per runtime identity.
 * This is diagnostic custody, not an fsync-backed audit journal.
 */
export function createNativeInvocationReceiptSink(input: {
    metadataDirectory: string;
    runtimeIdentityHash: string;
    engineEpoch: number;
}, segmentBytes = NATIVE_RECEIPT_SEGMENT_BYTES): InvocationReceiptSink {
    return receipt => {
        if (process.platform !== "linux") return;
        let directoryFd: number | undefined;
        let outputFd: number | undefined;
        try {
            const directory = input.metadataDirectory;
            if (!path.isAbsolute(directory) || fs.realpathSync(directory) !== directory
                || !/^[a-f0-9]{64}$/.test(input.runtimeIdentityHash)
                || path.basename(directory) !== input.runtimeIdentityHash
                || !Number.isSafeInteger(input.engineEpoch) || input.engineEpoch <= 0
                || !Number.isSafeInteger(segmentBytes) || segmentBytes <= 0
                || segmentBytes > NATIVE_RECEIPT_SEGMENT_BYTES) return;
            const bytes = Buffer.from(JSON.stringify({
                ...receipt,
                runtime_identity_sha256: input.runtimeIdentityHash,
                engine_epoch: input.engineEpoch,
                engine_pid: process.pid,
            }) + "\n", "utf8");
            if (bytes.length > NATIVE_RECEIPT_MAX_ROW_BYTES || bytes.length > segmentBytes) return;
            directoryFd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
            const parent = fs.fstatSync(directoryFd);
            if (!parent.isDirectory() || parent.uid !== process.getuid!() || (parent.mode & 0o077) !== 0) return;
            const anchored = path.join("/proc/self/fd", String(directoryFd));
            const active = path.join(anchored, NATIVE_RECEIPT_FILE);
            const previous = path.join(anchored, NATIVE_RECEIPT_PREVIOUS_FILE);
            if (!verifyPreviousIfPresent(previous, segmentBytes)) return;
            const flags = fs.constants.O_RDWR | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
            outputFd = fs.openSync(active, flags | fs.constants.O_CREAT, 0o600);
            let stat = fs.fstatSync(outputFd);
            if (!privateRegularFile(stat) || stat.size > segmentBytes) return;
            const size = recoverTail(outputFd, stat.size);
            if (size === undefined) return;
            if (size + bytes.length > segmentBytes) {
                const current = fs.lstatSync(active);
                if (current.dev !== stat.dev || current.ino !== stat.ino || !privateRegularFile(current)) return;
                fs.closeSync(outputFd);
                outputFd = undefined;
                fs.renameSync(active, previous);
                outputFd = fs.openSync(active, flags | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
                stat = fs.fstatSync(outputFd);
                if (!privateRegularFile(stat)) return;
            }
            const before = fs.fstatSync(outputFd).size;
            const written = fs.writeSync(outputFd, bytes);
            if (written !== bytes.length) fs.ftruncateSync(outputFd, before);
        } catch {
            // Unavailable/full/unsafe diagnostics never alter the tool response,
            // resource ownership, or authorization. Missing joins stay missing.
        } finally {
            if (outputFd !== undefined) {
                try { fs.closeSync(outputFd); } catch { /* diagnostic only */ }
            }
            if (directoryFd !== undefined) {
                try { fs.closeSync(directoryFd); } catch { /* diagnostic only */ }
            }
        }
    };
}
