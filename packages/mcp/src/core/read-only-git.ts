import { buildReadOnlyGitArgs } from "@satori-code/core/integration";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const DEFAULT_READ_ONLY_GIT_TIMEOUT_MS = 30_000;
const DEFAULT_READ_ONLY_GIT_MAX_BUFFER_BYTES = 2 * 1024 * 1024;

export type ReadOnlyGitOptions = Readonly<{
    timeoutMs?: number;
    maxBufferBytes?: number;
}>;

/** Authoritative synchronous runner for read-only Git queries in MCP tools. */
export function execReadOnlyGitTextSync(
    codebaseRoot: string,
    subcommandArgs: readonly string[],
    options: ReadOnlyGitOptions = {},
): string {
    return execFileSync("git", buildReadOnlyGitArgs(codebaseRoot, subcommandArgs), {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: options.timeoutMs ?? DEFAULT_READ_ONLY_GIT_TIMEOUT_MS,
        maxBuffer: options.maxBufferBytes ?? DEFAULT_READ_ONLY_GIT_MAX_BUFFER_BYTES,
    });
}

/** Authoritative async UTF-8 runner for read-only Git queries in MCP tools. */
export async function execReadOnlyGitText(
    codebaseRoot: string,
    subcommandArgs: readonly string[],
    options: ReadOnlyGitOptions & { signal?: AbortSignal } = {},
): Promise<string> {
    const result = await execFileAsync("git", buildReadOnlyGitArgs(codebaseRoot, subcommandArgs), {
        encoding: "utf8",
        signal: options.signal,
        timeout: options.timeoutMs ?? DEFAULT_READ_ONLY_GIT_TIMEOUT_MS,
        maxBuffer: options.maxBufferBytes ?? DEFAULT_READ_ONLY_GIT_MAX_BUFFER_BYTES,
    });
    return result.stdout;
}

/** Authoritative async binary runner for read-only Git object reads (e.g. `git show`). */
export async function execReadOnlyGitBuffer(
    codebaseRoot: string,
    subcommandArgs: readonly string[],
    options: ReadOnlyGitOptions & { signal?: AbortSignal } = {},
): Promise<Buffer> {
    const result = await execFileAsync("git", buildReadOnlyGitArgs(codebaseRoot, subcommandArgs), {
        encoding: "buffer",
        signal: options.signal,
        timeout: options.timeoutMs ?? DEFAULT_READ_ONLY_GIT_TIMEOUT_MS,
        maxBuffer: options.maxBufferBytes ?? DEFAULT_READ_ONLY_GIT_MAX_BUFFER_BYTES,
    });
    return result.stdout;
}
