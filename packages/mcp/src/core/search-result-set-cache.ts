import crypto from "node:crypto";
import { SATORI_SEARCH_CONTINUATION_CHECKPOINT_VERSION } from "@satori-code/core/runtime-contract";
import { serializeCanonicalJson } from "./canonical-json.js";

export const MAX_RESULT_SET_ENTRY_BYTES = 8 * 1024 * 1024;
export const MAX_RESULT_SET_CACHE_BYTES = 16 * 1024 * 1024;
export const MIN_RESIDENT_RESULT_SETS = 2;
export const MAX_RESULT_SET_CACHE_ENTRIES = 32;
export const RESULT_SET_TTL_MS = 15 * 60_000;

export type SearchResultSetLookup<T> =
    | {
        status: "hit";
        entry: Readonly<T>;
        nextOffset: number;
        expiresAtMs: number;
        lastPage: Readonly<SearchResultSetReplay> | null;
    }
    | { status: "expired" }
    | { status: "not_found" };

export type SearchResultSetReplay = {
    expectedOffset: number;
    pageSize: number;
    responseText: string;
};


/** Engine-private handoff state, in least-to-most-recently-used order. */
export type SearchResultSetCheckpoint<T> = {
    version: typeof SATORI_SEARCH_CONTINUATION_CHECKPOINT_VERSION;
    capturedAtMs: number;
    entries: Array<{
        handle: string;
        value: T;
        nextOffset: number;
        expiresAtMs: number;
        reservedReplayBytes: number;
        lastPage: SearchResultSetReplay | null;
    }>;
};

export type SearchContinuationOwnerBinding = Readonly<{
    scopeId: string;
    ownerId: string;
}>;

export type SearchResultSetOwnerBindingLookup =
    | { status: "hit"; binding: SearchContinuationOwnerBinding }
    | { status: "expired" }
    | { status: "not_found" };

export const MAX_RESULT_SET_CHECKPOINT_METADATA_BYTES = 64 * 1024;
export const MAX_RESULT_SET_CHECKPOINT_BYTES =
    MAX_RESULT_SET_CACHE_BYTES + MAX_RESULT_SET_CHECKPOINT_METADATA_BYTES;
const CHECKPOINT_MAGIC = Buffer.from(`SRCSET${String(SATORI_SEARCH_CONTINUATION_CHECKPOINT_VERSION).padStart(2, "0")}`);
const CHECKPOINT_PREFIX_BYTES = CHECKPOINT_MAGIC.byteLength + 4;

export type SearchResultSetStoreResult =
    | {
        status: "stored";
        handle: string;
        expiresAtMs: number;
        reservationBytes: number;
    }
    | {
        status: "not_admissible";
        reason: "entry_too_large";
        valueBytes: number;
        reservedReplayBytes: number;
        reservationBytes: number;
        maxEntryBytes: number;
    };

export type SearchResultSetCacheOptions = Readonly<{
    maxEntries: number;
    maxEntryBytes: number;
    maxCacheBytes: number;
    ttlMs: number;
}>;

export type ScopedOwnedSearchResultSet<T> = {
    scopeId: string;
    ownerId: string;
    value: T;
};

export type SearchResultSetCoordinatorLookup<T, TOwner extends object> =
    | {
        status: "hit";
        owner: TOwner;
        entry: Readonly<T>;
        nextOffset: number;
        expiresAtMs: number;
        lastPage: Readonly<SearchResultSetReplay> | null;
    }
    | { status: "expired" }
    | { status: "not_found" }
    | { status: "owner_unavailable" };

type CacheEntry<T> = {
    value: T;
    inspectionWitness: T | typeof UNINSPECTED_VALUE | typeof UNSUPPORTED_VALUE;
    nextOffset: number;
    expiresAtMs: number;
    reservationBytes: number;
    reservedReplayBytes: number;
    lastPage: SearchResultSetReplay | null;
};

const DEFAULT_OPTIONS: SearchResultSetCacheOptions = Object.freeze({
    maxEntries: MAX_RESULT_SET_CACHE_ENTRIES,
    maxEntryBytes: MAX_RESULT_SET_ENTRY_BYTES,
    maxCacheBytes: MAX_RESULT_SET_CACHE_BYTES,
    ttlMs: RESULT_SET_TTL_MS,
});

const UNINSPECTED_VALUE = Symbol("uninspected search result-set value");
const UNSUPPORTED_VALUE = Symbol("unsupported search result-set value");

function isDeeplyFreezable(value: unknown): boolean {
    const pending: unknown[] = [value];
    const seen = new WeakSet<object>();
    try {
        while (pending.length > 0) {
            const current = pending.pop();
            if (current === null || (typeof current !== "object" && typeof current !== "function")) continue;
            if (typeof current === "function") return false;
            if (seen.has(current)) continue;
            seen.add(current);

            if (Array.isArray(current)) {
                if (Object.getPrototypeOf(current) !== Array.prototype) return false;
            } else {
                const prototype = Object.getPrototypeOf(current);
                if (prototype !== Object.prototype && prototype !== null) return false;
            }

            for (const key of Reflect.ownKeys(current)) {
                const descriptor = Object.getOwnPropertyDescriptor(current, key);
                if (!descriptor || !("value" in descriptor)) return false;
                pending.push(descriptor.value);
            }
        }
    } catch {
        return false;
    }
    return true;
}

function freezeDeep(value: unknown, seen = new WeakSet<object>()): void {
    if (value === null || typeof value !== "object" || seen.has(value)) return;
    seen.add(value);
    for (const key of Reflect.ownKeys(value)) {
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (descriptor && "value" in descriptor) freezeDeep(descriptor.value, seen);
    }
    Object.freeze(value);
}

function resolveOptions(
    options: Partial<SearchResultSetCacheOptions> = {},
): SearchResultSetCacheOptions {
    const resolved = { ...DEFAULT_OPTIONS, ...options };
    for (const [label, value] of Object.entries(resolved)) {
        if (!Number.isSafeInteger(value) || value <= 0) {
            throw new Error(`Search result-set cache ${label} must be a positive safe integer.`);
        }
    }
    if (resolved.maxEntryBytes > resolved.maxCacheBytes) {
        throw new Error("Search result-set entry byte limit cannot exceed aggregate capacity.");
    }
    return Object.freeze(resolved);
}

function canonicalByteLength(value: unknown): number {
    const jsonWithRaw = JSON as typeof JSON & { isRawJSON?: (value: unknown) => boolean };
    let containsRawJSON = false;
    const replacer = typeof jsonWithRaw.isRawJSON === "function"
        ? (_key: string, current: unknown) => {
            if (jsonWithRaw.isRawJSON!(current)) containsRawJSON = true;
            return current;
        }
        : undefined;
    const json = JSON.stringify(value, replacer);
    if (json === undefined) {
        throw new TypeError("Search result-set cache values must be JSON-serializable.");
    }
    return containsRawJSON
        ? Buffer.byteLength(serializeCanonicalJson(JSON.parse(json)), "utf8")
        : Buffer.byteLength(json, "utf8");
}


function checkpointRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function checkpointInteger(value: unknown, label: string, minimum = 0): asserts value is number {
    if (!Number.isSafeInteger(value) || (value as number) < minimum) {
        throw new Error(`Invalid search result-set checkpoint ${label}.`);
    }
}

function checkpointIdentity(value: unknown, label: string): asserts value is string {
    if (typeof value !== "string" || !/^[0-9a-f]{48}$/.test(value)) {
        throw new Error(`Invalid search result-set checkpoint ${label}.`);
    }
}

/** Validation is atomic; it neither mutates the source checkpoint nor the live cache. */
function validateCheckpoint<T>(
    checkpoint: unknown,
    nowMs: number,
    options: SearchResultSetCacheOptions,
): Map<string, CacheEntry<T>> {
    checkpointInteger(nowMs, "restore time");
    if (!checkpointRecord(checkpoint) || checkpoint.version !== SATORI_SEARCH_CONTINUATION_CHECKPOINT_VERSION || !Array.isArray(checkpoint.entries)) {
        throw new Error("Invalid search result-set checkpoint format.");
    }
    checkpointInteger(checkpoint.capturedAtMs, "capture time");
    if (nowMs < checkpoint.capturedAtMs) {
        throw new Error("Search result-set checkpoint clock moved before its capture time.");
    }
    if (checkpoint.entries.length > options.maxEntries) {
        throw new Error("Search result-set checkpoint exceeds entry capacity.");
    }
    const handles = new Set<string>();
    const entries = new Map<string, CacheEntry<T>>();
    let totalReservationBytes = 0;
    for (const raw of checkpoint.entries) {
        if (!checkpointRecord(raw)) throw new Error("Invalid search result-set checkpoint entry.");
        checkpointIdentity(raw.handle, "handle");
        if (handles.has(raw.handle)) throw new Error("Duplicate search result-set checkpoint handle.");
        handles.add(raw.handle);
        checkpointInteger(raw.nextOffset, "cursor");
        checkpointInteger(raw.expiresAtMs, "expiry");
        checkpointInteger(raw.reservedReplayBytes, "replay reservation");
        if (
            raw.expiresAtMs <= checkpoint.capturedAtMs
            || raw.expiresAtMs - checkpoint.capturedAtMs > options.ttlMs
        ) {
            throw new Error("Invalid search result-set checkpoint absolute expiry.");
        }
        const reservationBytes = canonicalByteLength(raw.value) + raw.reservedReplayBytes;
        totalReservationBytes += reservationBytes;
        if (reservationBytes > options.maxEntryBytes || totalReservationBytes > options.maxCacheBytes) {
            throw new Error("Search result-set checkpoint exceeds byte capacity.");
        }
        const replay = raw.lastPage;
        if (replay !== null) {
            if (!checkpointRecord(replay) || typeof replay.responseText !== "string") {
                throw new Error("Invalid search result-set checkpoint replay.");
            }
            checkpointInteger(replay.expectedOffset, "replay cursor");
            checkpointInteger(replay.pageSize, "replay page size", 1);
            if (
                replay.expectedOffset > raw.nextOffset
                || Buffer.byteLength(replay.responseText, "utf8") > raw.reservedReplayBytes
            ) {
                throw new Error("Invalid search result-set checkpoint replay bounds.");
            }
        }
        if (nowMs >= raw.expiresAtMs) continue;
        entries.set(raw.handle, {
            value: raw.value as T,
            inspectionWitness: UNINSPECTED_VALUE,
            nextOffset: raw.nextOffset,
            expiresAtMs: raw.expiresAtMs,
            reservationBytes,
            reservedReplayBytes: raw.reservedReplayBytes,
            lastPage: replay as SearchResultSetReplay | null,
        });
    }
    return entries;
}

/**
 * Values use the cache's existing JSON byte semantics. Replay text is a raw UTF-8
 * segment so JSON escaping cannot multiply the host-wide replay reservation.
 */
export function encodeSearchResultSetCheckpoint<T>(checkpoint: SearchResultSetCheckpoint<T>): Buffer {
    const entries = validateCheckpoint<T>(checkpoint, checkpoint.capturedAtMs, DEFAULT_OPTIONS);
    const segments: Buffer[] = [];
    const metadataEntries = [];
    for (const [handle, entry] of entries) {
        if (!isDeeplyFreezable(entry.value)) {
            throw new Error("Search result-set checkpoint requires plain JSON values.");
        }
        const json = JSON.stringify(entry.value, function (this: unknown, _key: string, current: unknown) {
            if (
                typeof current === "bigint" || typeof current === "symbol"
                || (typeof current === "number" && !Number.isFinite(current))
                || (current === undefined && Array.isArray(this))
            ) {
                throw new Error("Search result-set checkpoint requires lossless JSON values.");
            }
            return current;
        });
        const value = Buffer.from(json, "utf8");
        const replay = entry.lastPage === null ? null : Buffer.from(entry.lastPage.responseText, "utf8");
        if (replay && replay.toString("utf8") !== entry.lastPage!.responseText) {
            throw new Error("Search result-set checkpoint replay is not lossless UTF-8.");
        }
        segments.push(value);
        if (replay) segments.push(replay);
        metadataEntries.push({
            handle,
            nextOffset: entry.nextOffset,
            expiresAtMs: entry.expiresAtMs,
            reservedReplayBytes: entry.reservedReplayBytes,
            valueBytes: value.byteLength,
            lastPage: entry.lastPage === null ? null : {
                expectedOffset: entry.lastPage.expectedOffset,
                pageSize: entry.lastPage.pageSize,
                responseBytes: replay!.byteLength,
            },
        });
    }
    const metadata = Buffer.from(JSON.stringify({
        version: SATORI_SEARCH_CONTINUATION_CHECKPOINT_VERSION,
        capturedAtMs: checkpoint.capturedAtMs,
        entries: metadataEntries,
    }), "utf8");
    if (metadata.byteLength + CHECKPOINT_PREFIX_BYTES > MAX_RESULT_SET_CHECKPOINT_METADATA_BYTES) {
        throw new Error("Search result-set checkpoint exceeds metadata capacity.");
    }
    const prefix = Buffer.alloc(CHECKPOINT_PREFIX_BYTES);
    CHECKPOINT_MAGIC.copy(prefix);
    prefix.writeUInt32BE(metadata.byteLength, CHECKPOINT_MAGIC.byteLength);
    const length = CHECKPOINT_PREFIX_BYTES + metadata.byteLength
        + segments.reduce((total, segment) => total + segment.byteLength, 0);
    if (length > MAX_RESULT_SET_CHECKPOINT_BYTES) {
        throw new Error("Search result-set checkpoint exceeds serialized capacity.");
    }
    return Buffer.concat([prefix, metadata, ...segments], length);
}

/** Only the Node authority decodes and validates opaque broker custody bytes. */
export function decodeSearchResultSetCheckpoint<T>(bytes: Uint8Array): SearchResultSetCheckpoint<T> {
    if (bytes.byteLength < CHECKPOINT_PREFIX_BYTES || bytes.byteLength > MAX_RESULT_SET_CHECKPOINT_BYTES) {
        throw new Error("Invalid search result-set checkpoint byte length.");
    }
    const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (!buffer.subarray(0, CHECKPOINT_MAGIC.byteLength).equals(CHECKPOINT_MAGIC)) {
        throw new Error("Invalid search result-set checkpoint signature.");
    }
    const metadataBytes = buffer.readUInt32BE(CHECKPOINT_MAGIC.byteLength);
    if (
        metadataBytes + CHECKPOINT_PREFIX_BYTES > MAX_RESULT_SET_CHECKPOINT_METADATA_BYTES
        || metadataBytes + CHECKPOINT_PREFIX_BYTES > buffer.byteLength
    ) {
        throw new Error("Invalid search result-set checkpoint metadata length.");
    }
    const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    let offset = CHECKPOINT_PREFIX_BYTES + metadataBytes;
    const metadata: unknown = JSON.parse(utf8.decode(buffer.subarray(CHECKPOINT_PREFIX_BYTES, offset)));
    if (
        !checkpointRecord(metadata) || metadata.version !== SATORI_SEARCH_CONTINUATION_CHECKPOINT_VERSION || !Array.isArray(metadata.entries)
        || metadata.entries.length > MAX_RESULT_SET_CACHE_ENTRIES
    ) {
        throw new Error("Invalid search result-set checkpoint metadata.");
    }
    const entries: SearchResultSetCheckpoint<T>["entries"] = [];
    const readSegment = (length: unknown): string => {
        checkpointInteger(length, "segment length");
        if (length > buffer.byteLength - offset) {
            throw new Error("Truncated search result-set checkpoint segment.");
        }
        const text = utf8.decode(buffer.subarray(offset, offset + length));
        offset += length;
        return text;
    };
    for (const raw of metadata.entries) {
        if (!checkpointRecord(raw)) throw new Error("Invalid search result-set checkpoint entry metadata.");
        const value = JSON.parse(readSegment(raw.valueBytes)) as T;
        let lastPage: SearchResultSetReplay | null = null;
        if (raw.lastPage !== null) {
            if (!checkpointRecord(raw.lastPage)) throw new Error("Invalid search result-set checkpoint replay metadata.");
            lastPage = {
                expectedOffset: raw.lastPage.expectedOffset as number,
                pageSize: raw.lastPage.pageSize as number,
                responseText: readSegment(raw.lastPage.responseBytes),
            };
        }
        entries.push({
            handle: raw.handle as string,
            value,
            nextOffset: raw.nextOffset as number,
            expiresAtMs: raw.expiresAtMs as number,
            reservedReplayBytes: raw.reservedReplayBytes as number,
            lastPage,
        });
    }
    if (offset !== buffer.byteLength) throw new Error("Trailing search result-set checkpoint bytes.");
    const checkpoint: SearchResultSetCheckpoint<T> = {
        version: SATORI_SEARCH_CONTINUATION_CHECKPOINT_VERSION,
        capturedAtMs: metadata.capturedAtMs as number,
        entries,
    };
    validateCheckpoint<T>(checkpoint, checkpoint.capturedAtMs, DEFAULT_OPTIONS);
    return checkpoint;
}

export class SearchResultSetCache<T> {
    private readonly entries = new Map<string, CacheEntry<T>>();
    private readonly options: SearchResultSetCacheOptions;
    private totalReservationBytes = 0;

    constructor(options: Partial<SearchResultSetCacheOptions> = {}) {
        this.options = resolveOptions(options);
    }

    public store(input: {
        value: T;
        nextOffset: number;
        reservedReplayBytes: number;
        nowMs: number;
    }): SearchResultSetStoreResult {
        if (
            !Number.isSafeInteger(input.reservedReplayBytes)
            || input.reservedReplayBytes < 0
        ) {
            throw new Error("Search result-set replay reservation must be a non-negative safe integer.");
        }
        const valueBytes = canonicalByteLength(input.value);
        const reservationBytes = valueBytes + input.reservedReplayBytes;
        if (reservationBytes > this.options.maxEntryBytes) {
            return {
                status: "not_admissible",
                reason: "entry_too_large",
                valueBytes,
                reservedReplayBytes: input.reservedReplayBytes,
                reservationBytes,
                maxEntryBytes: this.options.maxEntryBytes,
            };
        }

        const handle = crypto.randomBytes(24).toString("hex");
        const expiresAtMs = input.nowMs + this.options.ttlMs;
        this.entries.set(handle, {
            value: structuredClone(input.value),
            inspectionWitness: UNINSPECTED_VALUE,
            nextOffset: Math.max(0, Math.floor(input.nextOffset)),
            expiresAtMs,
            reservationBytes,
            reservedReplayBytes: input.reservedReplayBytes,
            lastPage: null,
        });
        this.totalReservationBytes += reservationBytes;
        this.prune(input.nowMs);
        return { status: "stored", handle, expiresAtMs, reservationBytes };
    }

    public lookup(
        handle: string,
        nowMs: number,
        accepts: (value: Readonly<T>) => boolean = () => true,
    ): SearchResultSetLookup<T> {
        return this.lookupValue(handle, nowMs, accepts, false);
    }

    /** Internal continuation-only read; a supported cache-owned value is deeply frozen before borrowing. */
    public lookupForInspection(
        handle: string,
        nowMs: number,
        accepts: (value: Readonly<T>) => boolean = () => true,
    ): SearchResultSetLookup<T> {
        return this.lookupValue(handle, nowMs, accepts, true);
    }

    private lookupValue(
        handle: string,
        nowMs: number,
        accepts: (value: Readonly<T>) => boolean,
        inspect: boolean,
    ): SearchResultSetLookup<T> {
        const entry = this.entries.get(handle);
        if (!entry) return { status: "not_found" };
        if (nowMs >= entry.expiresAtMs) {
            this.delete(handle, entry);
            return { status: "expired" };
        }
        if (!accepts(entry.value)) return { status: "not_found" };
        this.entries.delete(handle);
        this.entries.set(handle, entry);
        let value: T;
        if (!inspect) {
            value = structuredClone(entry.value);
        } else {
            if (entry.inspectionWitness === UNINSPECTED_VALUE) {
                if (isDeeplyFreezable(entry.value)) {
                    freezeDeep(entry.value);
                    entry.inspectionWitness = entry.value;
                } else {
                    entry.inspectionWitness = UNSUPPORTED_VALUE;
                }
            }
            value = entry.inspectionWitness === entry.value
                ? entry.value
                : structuredClone(entry.value);
        }
        return {
            status: "hit",
            entry: value,
            nextOffset: entry.nextOffset,
            expiresAtMs: entry.expiresAtMs,
            lastPage: entry.lastPage ? structuredClone(entry.lastPage) : null,
        };
    }

    public advance(input: {
        handle: string;
        expectedOffset: number;
        nextOffset: number;
        nowMs: number;
        replay: SearchResultSetReplay;
        accepts?: (value: Readonly<T>) => boolean;
    }): "advanced" | "conflict" | "expired" | "not_found" | "too_large" {
        const entry = this.entries.get(input.handle);
        if (!entry) return "not_found";
        if (input.nowMs >= entry.expiresAtMs) {
            this.delete(input.handle, entry);
            return "expired";
        }
        if (input.accepts && !input.accepts(entry.value)) return "not_found";
        if (entry.nextOffset !== input.expectedOffset) return "conflict";
        const replayBytes = Buffer.byteLength(input.replay.responseText, "utf8");
        if (replayBytes > entry.reservedReplayBytes) return "too_large";
        entry.lastPage = structuredClone(input.replay);
        entry.nextOffset = Math.max(entry.nextOffset, Math.floor(input.nextOffset));
        this.entries.delete(input.handle);
        this.entries.set(input.handle, entry);
        return "advanced";
    }

    public remove(handle: string, accepts: (value: Readonly<T>) => boolean = () => true): void {
        const entry = this.entries.get(handle);
        if (entry && accepts(entry.value)) this.delete(handle, entry);
    }

    public removeWhere(predicate: (value: Readonly<T>) => boolean): void {
        for (const [handle, entry] of this.entries) {
            if (predicate(entry.value)) this.delete(handle, entry);
        }
    }

    public clear(): void {
        this.entries.clear();
        this.totalReservationBytes = 0;
    }


    /** Called only after the engine has drained requests; exporting does not consume authority. */
    public exportCheckpoint(nowMs: number): SearchResultSetCheckpoint<T> {
        checkpointInteger(nowMs, "capture time");
        this.prune(nowMs);
        return {
            version: SATORI_SEARCH_CONTINUATION_CHECKPOINT_VERSION,
            capturedAtMs: nowMs,
            entries: [...this.entries].map(([handle, entry]) => ({
                handle,
                value: structuredClone(entry.value),
                nextOffset: entry.nextOffset,
                expiresAtMs: entry.expiresAtMs,
                reservedReplayBytes: entry.reservedReplayBytes,
                lastPage: entry.lastPage === null ? null : structuredClone(entry.lastPage),
            })),
        };
    }

    /** Restore precedes session dispatch and may never roll a live cursor backwards. */
    public restoreCheckpoint(checkpoint: SearchResultSetCheckpoint<T>, nowMs: number): void {
        if (this.entries.size !== 0) throw new Error("Search result-set checkpoint requires an empty cache.");
        const validated = validateCheckpoint<T>(checkpoint, nowMs, this.options);
        const restored = [...validated].map(([handle, entry]) => [
            handle,
            { ...entry, value: structuredClone(entry.value), lastPage: structuredClone(entry.lastPage) },
        ] as const);
        for (const [handle, entry] of restored) {
            this.entries.set(handle, entry);
            this.totalReservationBytes += entry.reservationBytes;
        }
    }

    /** Routing reads do not borrow/freeze the payload or change LRU order before a request is admitted. */
    public lookupMetadata<TMetadata>(
        handle: string,
        nowMs: number,
        project: (value: Readonly<T>) => TMetadata | undefined,
    ): { status: "hit"; metadata: TMetadata } | { status: "expired" } | { status: "not_found" } {
        const entry = this.entries.get(handle);
        if (!entry) return { status: "not_found" };
        if (nowMs >= entry.expiresAtMs) {
            this.delete(handle, entry);
            return { status: "expired" };
        }
        const metadata = project(entry.value);
        return metadata === undefined ? { status: "not_found" } : { status: "hit", metadata };
    }

    public hasValue(predicate: (value: Readonly<T>) => boolean): boolean {
        for (const entry of this.entries.values()) if (predicate(entry.value)) return true;
        return false;
    }

    private prune(nowMs: number): void {
        for (const [handle, entry] of this.entries) {
            if (nowMs >= entry.expiresAtMs) this.delete(handle, entry);
        }
        while (
            this.entries.size > this.options.maxEntries
            || this.totalReservationBytes > this.options.maxCacheBytes
        ) {
            const oldest = this.entries.entries().next().value as [string, CacheEntry<T>] | undefined;
            if (!oldest) break;
            this.delete(oldest[0], oldest[1]);
        }
    }

    private delete(handle: string, entry: CacheEntry<T>): void {
        if (!this.entries.delete(handle)) return;
        this.totalReservationBytes -= entry.reservationBytes;
    }
}

export class SearchResultSetCoordinatorPool<T> {
    private readonly cache: SearchResultSetCache<ScopedOwnedSearchResultSet<T>>;

    constructor(options: Partial<SearchResultSetCacheOptions> = {}) {
        this.cache = new SearchResultSetCache(options);
    }

    public store(input: {
        value: ScopedOwnedSearchResultSet<T>;
        nextOffset: number;
        reservedReplayBytes: number;
        nowMs: number;
    }): SearchResultSetStoreResult {
        return this.cache.store(input);
    }

    public lookup(
        scopeId: string,
        handle: string,
        nowMs: number,
    ): SearchResultSetLookup<ScopedOwnedSearchResultSet<T>> {
        return this.cache.lookup(handle, nowMs, (entry) => entry.scopeId === scopeId);
    }

    /** Internal continuation-only read preserving the same scope and cache policy checks as lookup. */
    public lookupForInspection(
        scopeId: string,
        handle: string,
        nowMs: number,
    ): SearchResultSetLookup<ScopedOwnedSearchResultSet<T>> {
        return this.cache.lookupForInspection(handle, nowMs, (entry) => entry.scopeId === scopeId);
    }

    public advance(scopeId: string, input: {
        handle: string;
        expectedOffset: number;
        nextOffset: number;
        nowMs: number;
        replay: SearchResultSetReplay;
    }): "advanced" | "conflict" | "expired" | "not_found" | "too_large" {
        return this.cache.advance({
            ...input,
            accepts: (entry) => entry.scopeId === scopeId,
        });
    }

    public remove(scopeId: string, handle: string): void {
        this.cache.remove(handle, (entry) => entry.scopeId === scopeId);
    }


    public exportCheckpoint(nowMs: number): SearchResultSetCheckpoint<ScopedOwnedSearchResultSet<T>> {
        return this.cache.exportCheckpoint(nowMs);
    }

    public restoreCheckpoint(
        checkpoint: SearchResultSetCheckpoint<ScopedOwnedSearchResultSet<T>>,
        nowMs: number,
    ): void {
        for (const entry of checkpoint.entries) {
            if (!checkpointRecord(entry.value)) throw new Error("Invalid scoped search result-set checkpoint.");
            checkpointIdentity(entry.value.scopeId, "scope");
            checkpointIdentity(entry.value.ownerId, "owner");
        }
        this.cache.restoreCheckpoint(checkpoint, nowMs);
    }

    public lookupOwnerBinding(scopeId: string, handle: string, nowMs: number): SearchResultSetOwnerBindingLookup {
        const lookup = this.cache.lookupMetadata(handle, nowMs, value => value.scopeId === scopeId
            ? { scopeId: value.scopeId, ownerId: value.ownerId }
            : undefined);
        return lookup.status === "hit" ? { status: "hit", binding: lookup.metadata } : lookup;
    }

    public hasOwnerEntries(scopeId: string, ownerId: string): boolean {
        return this.cache.hasValue(value => value.scopeId === scopeId && value.ownerId === ownerId);
    }

    public removeScope(scopeId: string): void {
        this.cache.removeWhere(entry => entry.scopeId === scopeId);
    }

    public removeOwner(scopeId: string, ownerId: string): void {
        this.cache.removeWhere((entry) => (
            entry.scopeId === scopeId && entry.ownerId === ownerId
        ));
    }

    public clear(): void {
        this.cache.clear();
    }
}

/**
 * One continuation authority scope over a potentially shared aggregate pool.
 * Sharing capacity never shares handle lookup or owner routing authority.
 */
export class SearchResultSetCoordinator<T, TOwner extends object> {
    private readonly scopeId: string;
    private readonly owners = new Map<string, TOwner>();
    private readonly ownerIds = new WeakMap<TOwner, string>();
    private released = false;

    constructor(
        private readonly pool: SearchResultSetCoordinatorPool<T> =
            new SearchResultSetCoordinatorPool<T>(),
        restoredScopeId?: string,
    ) {
        if (restoredScopeId !== undefined) checkpointIdentity(restoredScopeId, "scope");
        this.scopeId = restoredScopeId ?? crypto.randomBytes(24).toString("hex");
    }

    public registerOwner(owner: TOwner): void {
        if (this.released) throw new Error("Search continuation scope is released.");
        if (this.ownerIds.has(owner)) return;
        const ownerId = crypto.randomBytes(24).toString("hex");
        this.ownerIds.set(owner, ownerId);
        this.owners.set(ownerId, owner);
    }


    public lookupOwnerBinding(handle: string, nowMs: number): SearchResultSetOwnerBindingLookup {
        return this.pool.lookupOwnerBinding(this.scopeId, handle, nowMs);
    }

    public getScopeId(): string {
        return this.scopeId;
    }

    public getOwnerBinding(owner: TOwner): SearchContinuationOwnerBinding {
        const ownerId = this.ownerIds.get(owner);
        if (!ownerId || this.owners.get(ownerId) !== owner) {
            throw new Error("Search continuation owner is not registered.");
        }
        return { scopeId: this.scopeId, ownerId };
    }

    /** The host supplies the original semantic handler binding for this logical session. */
    public restoreOwnerBinding(owner: TOwner, binding: SearchContinuationOwnerBinding): void {
        checkpointIdentity(binding.scopeId, "scope");
        checkpointIdentity(binding.ownerId, "owner");
        if (binding.scopeId !== this.scopeId) throw new Error("Search continuation scope does not match.");
        const current = this.getOwnerBinding(owner);
        if (current.ownerId === binding.ownerId) return;
        if (this.owners.has(binding.ownerId)) throw new Error("Search continuation owner is already bound.");
        if (this.pool.hasOwnerEntries(this.scopeId, current.ownerId)) {
            throw new Error("Cannot rebind a search continuation owner with live entries.");
        }
        this.owners.delete(current.ownerId);
        this.ownerIds.set(owner, binding.ownerId);
        this.owners.set(binding.ownerId, owner);
    }

    /** Releases dormant restored owners as well as handlers that have been constructed. */
    public releaseScope(): void {
        this.released = true;
        this.pool.removeScope(this.scopeId);
        this.owners.clear();
    }

    public unregisterOwner(owner: TOwner): void {
        const ownerId = this.ownerIds.get(owner);
        if (!ownerId) return;
        this.ownerIds.delete(owner);
        this.owners.delete(ownerId);
        this.pool.removeOwner(this.scopeId, ownerId);
    }

    public store(owner: TOwner, input: {
        value: T;
        nextOffset: number;
        reservedReplayBytes: number;
        nowMs: number;
    }): SearchResultSetStoreResult {
        const ownerId = this.ownerIds.get(owner);
        if (!ownerId || this.owners.get(ownerId) !== owner) {
            throw new Error("Search continuation owner is not registered.");
        }
        return this.pool.store({
            value: { scopeId: this.scopeId, ownerId, value: input.value },
            nextOffset: input.nextOffset,
            reservedReplayBytes: input.reservedReplayBytes,
            nowMs: input.nowMs,
        });
    }

    public lookup(handle: string, nowMs: number): SearchResultSetCoordinatorLookup<T, TOwner> {
        return this.resolveLookup(handle, nowMs, false);
    }

    /** Internal continuation-only read; only a cache-owned deeply frozen value may be borrowed. */
    public lookupForInspection(handle: string, nowMs: number): SearchResultSetCoordinatorLookup<T, TOwner> {
        return this.resolveLookup(handle, nowMs, true);
    }

    private resolveLookup(
        handle: string,
        nowMs: number,
        inspect: boolean,
    ): SearchResultSetCoordinatorLookup<T, TOwner> {
        const lookup = inspect
            ? this.pool.lookupForInspection(this.scopeId, handle, nowMs)
            : this.pool.lookup(this.scopeId, handle, nowMs);
        if (lookup.status !== "hit") return lookup;
        const owner = this.owners.get(lookup.entry.ownerId);
        if (!owner) {
            this.pool.remove(this.scopeId, handle);
            return { status: "owner_unavailable" };
        }
        return {
            status: "hit",
            owner,
            entry: lookup.entry.value,
            nextOffset: lookup.nextOffset,
            expiresAtMs: lookup.expiresAtMs,
            lastPage: lookup.lastPage,
        };
    }

    public advance(input: {
        handle: string;
        expectedOffset: number;
        nextOffset: number;
        nowMs: number;
        replay: SearchResultSetReplay;
    }): "advanced" | "conflict" | "expired" | "not_found" | "too_large" {
        return this.pool.advance(this.scopeId, input);
    }

    public remove(handle: string): void {
        this.pool.remove(this.scopeId, handle);
    }
}
