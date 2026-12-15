import { constants } from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";
import { Client, type CallToolResult } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
    fileWitnessEqual,
    readFileWitnessSync,
    trackBackgroundTimer,
    type FileWitness,
    type TrackedBackgroundTimer,
} from "@satori-code/core";
import { z } from "zod";

const CONFIG_MAX_BYTES = 64 * 1024;
const MESSAGE_MAX_BYTES = 1024 * 1024;
const DEFAULT_IDLE_MS = 30_000;
const CONNECT_TIMEOUT_MS = 5_000;
const CALL_TIMEOUT_MS = 15_000;
const IDLE_TIMER_LABEL = "codemode-downstream-idle";
const serverSchema = z.strictObject({
    command: z.string().min(1).max(4096).refine((value) => !value.includes("\0")),
    args: z.array(z.string().max(4096).refine((value) => !value.includes("\0"))).max(64).optional(),
    allowedTools: z.array(z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/)).min(1).max(32),
});
const configSchema = z.strictObject({
    mcpServers: z.record(z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/), serverSchema),
});
type ServerConfig = z.infer<typeof serverSchema>;

async function readConfig(configPath: string) {
    if (!path.isAbsolute(configPath)) {
        throw new Error("SATORI_CODEMODE_MCP_CONFIG must be an absolute path.");
    }
    const file = await open(configPath, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
        if (!(await file.stat()).isFile()) throw new Error("Configuration must be a regular file.");
        const buffer = Buffer.alloc(CONFIG_MAX_BYTES + 1);
        let offset = 0;
        while (offset < buffer.length) {
            const { bytesRead } = await file.read(buffer, offset, buffer.length - offset);
            if (bytesRead === 0) break;
            offset += bytesRead;
        }
        if (offset > CONFIG_MAX_BYTES) throw new Error("Configuration exceeds 64 KiB.");
        let config: unknown;
        try {
            config = JSON.parse(buffer.toString("utf8", 0, offset));
        } catch {
            // JSON.parse diagnostics can include excerpts of operator-only command arguments.
            throw new Error("CodeMode MCP configuration is not valid JSON.");
        }
        const parsed = configSchema.safeParse(config);
        if (!parsed.success || Object.keys(parsed.data.mcpServers).length > 16) {
            throw new Error("Invalid mcpServers entries. Use command, optional args, and explicit allowedTools.");
        }
        return parsed.data.mcpServers;
    } finally {
        await file.close();
    }
}

// The SDK may close on handshake failure or invalid frames. Keep the same close promise
// so script cleanup waits for that operation too, including after partial startup.
class ScriptTransport extends StdioClientTransport {
    private closing?: Promise<void>;

    override close(): Promise<void> {
        return this.closing ??= super.close();
    }
}

export interface DownstreamClientPool {
    close(): Promise<void>;
}

type PooledEntry = {
    readonly key: string;
    readonly configPath: string;
    readonly configWitness: FileWitness;
    ready: Promise<void>;
    readonly client: Client;
    readonly transport: ScriptTransport;
    activeUsers: number;
    idleTimer: TrackedBackgroundTimer | null;
    poisoned: boolean;
    evicted: boolean;
    closePromise?: Promise<void>;
};

type PoolState = {
    closed: boolean;
    closePromise?: Promise<void>;
    readonly idleMs: number;
    readonly entries: Map<string, PooledEntry>;
    readonly pendingCloses: Set<Promise<void>>;
};

const pools = new WeakMap<DownstreamClientPool, PoolState>();

function requirePoolState(pool: DownstreamClientPool): PoolState {
    const state = pools.get(pool);
    if (!state) throw new Error("Downstream client pool was not created by createDownstreamClientPool.");
    return state;
}

function closeEntry(state: PoolState, entry: PooledEntry): Promise<void> {
    entry.evicted = true;
    if (entry.idleTimer) {
        entry.idleTimer.clear();
        entry.idleTimer = null;
    }
    if (state.entries.get(entry.key) === entry) state.entries.delete(entry.key);
    if (!entry.closePromise) {
        const closing = entry.transport.close().catch(() => undefined);
        entry.closePromise = closing;
        state.pendingCloses.add(closing);
        void closing.finally(() => state.pendingCloses.delete(closing));
    }
    return entry.closePromise;
}

function poisonEntry(state: PoolState, entry: PooledEntry): Promise<void> {
    entry.poisoned = true;
    return closeEntry(state, entry);
}

function scheduleIdleRetirement(state: PoolState, entry: PooledEntry): void {
    if (state.closed || entry.evicted || entry.poisoned || entry.activeUsers > 0 || entry.idleTimer) return;
    const timer = setTimeout(() => {
        tracked.markFired();
        if (entry.idleTimer === tracked) entry.idleTimer = null;
        if (!state.closed && !entry.poisoned && entry.activeUsers === 0 && state.entries.get(entry.key) === entry) {
            void closeEntry(state, entry);
        }
    }, state.idleMs);
    const tracked = trackBackgroundTimer(IDLE_TIMER_LABEL, timer);
    entry.idleTimer = tracked;
}

function closePool(state: PoolState): Promise<void> {
    if (state.closePromise) return state.closePromise;
    state.closed = true;
    const entries = [...state.entries.values()];
    state.entries.clear();
    state.closePromise = (async () => {
        const closes = entries.map((entry) => closeEntry(state, entry));
        for (const pending of state.pendingCloses) closes.push(pending);
        await Promise.allSettled(closes);
        await Promise.allSettled(entries.map((entry) => entry.ready.catch(() => undefined)));
    })();
    return state.closePromise;
}

export function createDownstreamClientPool(options?: { idleMs?: number }): DownstreamClientPool {
    const state: PoolState = {
        closed: false,
        idleMs: options?.idleMs ?? DEFAULT_IDLE_MS,
        entries: new Map(),
        pendingCloses: new Set(),
    };
    const pool: DownstreamClientPool = {
        close() {
            return closePool(state);
        },
    };
    pools.set(pool, state);
    return pool;
}

async function evictStaleEntries(state: PoolState, configPath: string, configWitness: FileWitness): Promise<void> {
    const closes: Promise<void>[] = [];
    for (const entry of [...state.entries.values()]) {
        if (entry.configPath === configPath && !fileWitnessEqual(entry.configWitness, configWitness)) {
            closes.push(closeEntry(state, entry));
        }
    }
    await Promise.allSettled(closes);
}

function pooledKey(configPath: string, server: string, config: ServerConfig): string {
    return `${configPath}\0${server}\0${JSON.stringify([config.command, config.args ?? []])}`;
}

function acquirePooledEntry(
    state: PoolState,
    configPath: string,
    configWitness: FileWitness,
    server: string,
    config: ServerConfig,
    callSignal: AbortSignal,
): PooledEntry {
    if (state.closed) throw new Error("CodeMode downstream client pool is closed.");
    const key = pooledKey(configPath, server, config);
    const existing = state.entries.get(key);
    if (existing
        && !existing.poisoned
        && !existing.evicted
        && fileWitnessEqual(existing.configWitness, configWitness)) {
        if (existing.idleTimer) {
            existing.idleTimer.clear();
            existing.idleTimer = null;
        }
        return existing;
    }
    if (existing) void closeEntry(state, existing);
    const client = new Client({ name: "satori-codemode", version: "1" }, { versionNegotiation: { mode: "legacy" } });
    const transport = new ScriptTransport({
        command: config.command,
        args: config.args,
        cwd: path.dirname(configPath),
        stderr: "ignore",
        maxBufferSize: MESSAGE_MAX_BYTES,
    });
    const entry: PooledEntry = {
        key,
        configPath,
        configWitness,
        ready: Promise.resolve(),
        client,
        transport,
        activeUsers: 0,
        idleTimer: null,
        poisoned: false,
        evicted: false,
    };
    entry.ready = client.connect(transport, { signal: callSignal, timeout: CONNECT_TIMEOUT_MS }).catch((error: unknown) => {
        void poisonEntry(state, entry);
        throw error;
    });
    // Connect failures are observed by awaiting callers; keep a handler attached so an
    // abandoned entry never turns into an unhandled rejection.
    entry.ready.catch(() => undefined);
    state.entries.set(key, entry);
    return entry;
}

export async function configureDownstream(
    configPath: string,
    reservedNames: readonly string[],
    aliasFor: (name: string) => string,
    signal: AbortSignal,
    pool?: DownstreamClientPool,
) {
    const state = pool ? requirePoolState(pool) : undefined;
    const witnessBefore = state
        ? readFileWitnessSync(configPath, { followSymlinks: true }).witness
        : undefined;
    const configured = await readConfig(configPath);
    const witnessAfter = state
        ? readFileWitnessSync(configPath, { followSymlinks: true }).witness
        : undefined;
    // Only pool against a witness captured on both sides of a stable read.
    const configWitness = state && witnessBefore && witnessAfter && fileWitnessEqual(witnessBefore, witnessAfter)
        ? witnessAfter
        : undefined;
    const pooledState = state && configWitness ? state : undefined;
    if (pooledState && configWitness) {
        await evictStaleEntries(pooledState, configPath, configWitness);
    }

    const clients = new Map<string, { ready: Promise<void>; client: Client; transport: ScriptTransport }>();
    const touched = new Set<PooledEntry>();
    const names = new Set(reservedNames);
    const tools = new Map<string, (args: unknown, callSignal: AbortSignal) => Promise<CallToolResult>>();

    function clientFor(server: string, config: ServerConfig) {
        const existing = clients.get(server);
        if (existing) return existing;
        const client = new Client({ name: "satori-codemode", version: "1" }, { versionNegotiation: { mode: "legacy" } });
        const transport = new ScriptTransport({
            command: config.command,
            args: config.args,
            cwd: path.dirname(configPath),
            stderr: "ignore",
            maxBufferSize: MESSAGE_MAX_BYTES,
        });
        const ready = client.connect(transport, { signal, timeout: CONNECT_TIMEOUT_MS });
        const entry = { ready, client, transport };
        clients.set(server, entry);
        return entry;
    }

    function touchPooledEntry(entry: PooledEntry): void {
        if (touched.has(entry)) return;
        touched.add(entry);
        entry.activeUsers += 1;
    }

    for (const [server, config] of Object.entries(configured)) {
        for (const tool of config.allowedTools) {
            const name = `${server}__${tool}`;
            const alias = aliasFor(name);
            if (names.has(name) || names.has(alias)) {
                throw new Error(`Duplicate CodeMode tool name or alias: ${name}`);
            }
            names.add(name);
            names.add(alias);
            tools.set(name, async (args, callSignal) => {
                if (args === null || typeof args !== "object" || Array.isArray(args)) {
                    throw new Error("MCP tool arguments must be an object.");
                }
                callSignal.throwIfAborted();
                if (!pooledState || !configWitness) {
                    const { ready, client } = clientFor(server, config);
                    await ready;
                    callSignal.throwIfAborted();
                    return client.callTool({ name: tool, arguments: args as Record<string, unknown> }, {
                        signal: callSignal,
                        timeout: CALL_TIMEOUT_MS,
                    });
                }
                const entry = acquirePooledEntry(pooledState, configPath, configWitness, server, config, callSignal);
                touchPooledEntry(entry);
                try {
                    await entry.ready;
                    callSignal.throwIfAborted();
                    const result = await entry.client.callTool(
                        { name: tool, arguments: args as Record<string, unknown> },
                        { signal: callSignal, timeout: CALL_TIMEOUT_MS },
                    );
                    callSignal.throwIfAborted();
                    return result;
                } catch (error) {
                    await poisonEntry(pooledState, entry);
                    throw error;
                }
            });
        }
    }

    return {
        tools,
        async close() {
            if (pooledState) {
                const closes: Promise<void>[] = [];
                for (const entry of touched) {
                    entry.activeUsers = Math.max(0, entry.activeUsers - 1);
                    if (entry.poisoned
                        || entry.evicted
                        || pooledState.closed
                        || pooledState.entries.get(entry.key) !== entry) {
                        closes.push(entry.closePromise ?? closeEntry(pooledState, entry));
                    } else if (entry.activeUsers === 0) {
                        scheduleIdleRetirement(pooledState, entry);
                    }
                }
                touched.clear();
                await Promise.allSettled(closes);
                return;
            }
            await Promise.allSettled([...clients.values()].map(({ transport }) => transport.close()));
        },
    };
}
