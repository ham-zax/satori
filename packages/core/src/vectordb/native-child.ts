import type { ChildProcess } from 'node:child_process';

/** Bounds a stuck process, not slow work: a full build takes seconds to a few minutes. */
export const NATIVE_INDEX_TIMEOUT_MS = 10 * 60_000;

export class NativeIndexTimeoutError extends Error {
    constructor(timeoutMs: number) {
        super(`Native index process did not finish within ${timeoutMs}ms`);
        this.name = 'NativeIndexTimeoutError';
    }
}

/**
 * Waits for a one-shot native index process, killing it on cancellation or
 * timeout. It settles only once the process has closed, so a caller can remove
 * the files the process was writing. A stop reason wins over the exit status
 * and the broken pipes that the kill itself causes.
 */
export function nativeExit(
    child: ChildProcess,
    signal?: AbortSignal,
    timeoutMs = NATIVE_INDEX_TIMEOUT_MS,
): Promise<{ code: number | null; crash: NodeJS.Signals | null }> {
    return new Promise((resolve, reject) => {
        let launchFailure: Error | undefined;
        let stopped: { reason: unknown } | undefined;
        const stop = (reason: unknown) => {
            if (stopped) return;
            stopped = { reason };
            child.kill('SIGKILL');
        };
        const onAbort = () => stop(signal!.reason);
        const timer = setTimeout(() => stop(new NativeIndexTimeoutError(timeoutMs)), timeoutMs);
        child.on('error', error => { launchFailure ??= error; });
        child.once('close', (code, crash) => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
            if (stopped) reject(stopped.reason);
            else if (launchFailure) reject(launchFailure);
            else resolve({ code, crash });
        });
        if (signal?.aborted) onAbort();
        else signal?.addEventListener('abort', onAbort, { once: true });
    });
}
