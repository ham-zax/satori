import { continueSearchTool } from "../tools/continue_search.js";
import type { ToolContext } from "../tools/types.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
    SATORI_WORKSPACE_POLICY_FILENAME,
    SATORI_WORKSPACE_POLICY_VERSION,
} from "@satori-code/core/runtime-contract";
import { createSessionWorkspacePolicy, type SessionWorkspacePolicy } from "./session-workspace-policy.js";
import { serializeCanonicalJson } from "./canonical-json.js";
import { SEARCH_DISCLOSURE_POLICY_VERSION } from "./search-disclosure.js";
import {
    buildSearchRankedSetBinding,
    resolveSearchRankingPolicyIdentity,
} from "./search-result-set-identity.js";
import {
    SearchContinuationCoordinator,
    SearchRequestCoordinator,
    type FrozenSearchResultSet,
    type SearchRequestCoordinatorCollaborators,
} from "./search-request-coordinator.js";
import { SearchQuerySupport } from "./search-query-support.js";
import {
    MAX_RESULT_SET_ENTRY_BYTES,
    MAX_RESULT_SET_CHECKPOINT_BYTES,
    encodeSearchResultSetCheckpoint,
    decodeSearchResultSetCheckpoint,
    type ScopedOwnedSearchResultSet,
    SearchResultSetCache,
    SearchResultSetCoordinator,
    SearchResultSetCoordinatorPool,
    type SearchResultSetStoreResult,
} from "./search-result-set-cache.js";

function requireStored(result: SearchResultSetStoreResult): Extract<
    SearchResultSetStoreResult,
    { status: "stored" }
> {
    assert.equal(result.status, "stored");
    if (result.status !== "stored") throw new Error("Expected stored result set.");
    return result;
}

function valueBytes(value: unknown): number {
    return Buffer.byteLength(serializeCanonicalJson(value), "utf8");
}

function legacyValueBytes(value: unknown): number {
    const json = JSON.stringify(value);
    if (json === undefined) {
        throw new TypeError("Search result-set cache values must be JSON-serializable.");
    }
    return Buffer.byteLength(serializeCanonicalJson(JSON.parse(json)), "utf8");
}

function captureThrown(run: () => unknown): unknown {
    try {
        run();
    } catch (error) {
        return error;
    }
    assert.fail("Expected the operation to throw.");
}

function compareStoreWithLegacyCount(value: unknown): void {
    const expectedBytes = legacyValueBytes(value);
    const reservedReplayBytes = 17;
    for (const admitted of [true, false]) {
        const maxEntryBytes = expectedBytes + reservedReplayBytes - (admitted ? 0 : 1);
        const cache = new SearchResultSetCache<unknown>({
            maxEntries: 2,
            maxEntryBytes,
            maxCacheBytes: maxEntryBytes,
            ttlMs: 100,
        });
        if (!admitted) {
            assert.deepEqual(cache.store({ value, nextOffset: 3, reservedReplayBytes, nowMs: 10 }), {
                status: "not_admissible",
                reason: "entry_too_large",
                valueBytes: expectedBytes,
                reservedReplayBytes,
                reservationBytes: expectedBytes + reservedReplayBytes,
                maxEntryBytes,
            });
            continue;
        }

        let expectedClone: unknown;
        let cloneError: unknown;
        try {
            expectedClone = structuredClone(value);
        } catch (error) {
            cloneError = error;
        }
        if (cloneError !== undefined) {
            assert.throws(
                () => cache.store({ value, nextOffset: 3, reservedReplayBytes, nowMs: 10 }),
                (error: unknown) => error instanceof Error
                    && cloneError instanceof Error
                    && error.name === cloneError.name
                    && error.message === cloneError.message,
            );
            continue;
        }

        const stored = requireStored(cache.store({ value, nextOffset: 3, reservedReplayBytes, nowMs: 10 }));
        assert.equal(stored.reservationBytes, expectedBytes + reservedReplayBytes);
        assert.equal(stored.expiresAtMs, 110);
        const lookup = cache.lookup(stored.handle, 11);
        assert.equal(lookup.status, "hit");
        if (lookup.status === "hit") assert.deepEqual(lookup.entry, expectedClone);
    }
}

test("byte accounting matches the legacy canonical count for JSON and rawJSON values", () => {
    const sparse: unknown[] = [];
    sparse.length = 6;
    sparse[2] = "line\nquote\" slash\\";
    sparse[4] = Number.POSITIVE_INFINITY;
    sparse[5] = Number.NaN;
    const inheritedToJSON = Object.assign(Object.create({
        toJSON: () => ({ z: "é漢🙂", a: "quote\" slash\\" }),
    }), { ignoredByJSON: "original object is cloned after accounting" });
    const values: unknown[] = [
        { z: "é漢🙂\u2028\u2029", a: ["/", "\\", "\u0000"] },
        { a: { nested: true }, z: [3, 2, 1] },
        { sparse, z: Number.NEGATIVE_INFINITY },
        new Date("2025-02-03T04:05:06.000Z"),
        inheritedToJSON,
    ];
    const jsonWithRaw = JSON as typeof JSON & {
        rawJSON?: (rawText: string) => unknown;
        isRawJSON?: (value: unknown) => boolean;
    };
    assert.equal(typeof jsonWithRaw.rawJSON, "function", "the supported Node runtime exposes JSON.rawJSON");
    assert.equal(typeof jsonWithRaw.isRawJSON, "function");
    const rawNumber = jsonWithRaw.rawJSON!("1e3");
    const rawEscapedString = jsonWithRaw.rawJSON!('"\\u0061"');
    const rawJSONToJSON = Object.assign(Object.create({ toJSON: () => rawNumber }), { ignored: true });
    values.push(rawNumber, { rawNumber, rawEscapedString }, rawJSONToJSON);

    assert.notEqual(Buffer.byteLength(JSON.stringify(rawNumber)!, "utf8"), legacyValueBytes(rawNumber));
    assert.notEqual(
        Buffer.byteLength(JSON.stringify(rawEscapedString)!, "utf8"),
        legacyValueBytes(rawEscapedString),
    );
    for (const value of values) compareStoreWithLegacyCount(value);
});

test("byte accounting keeps undefined, cyclic, and throwing serialization errors", () => {
    const cache = new SearchResultSetCache<unknown>();
    const store = (value: unknown) => cache.store({ value, nextOffset: 0, reservedReplayBytes: 0, nowMs: 0 });
    assert.throws(() => store(undefined), {
        name: "TypeError",
        message: "Search result-set cache values must be JSON-serializable.",
    });
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const legacyCycleError = captureThrown(() => legacyValueBytes(cyclic));
    const actualCycleError = captureThrown(() => store(cyclic));
    assert.ok(legacyCycleError instanceof Error);
    assert.ok(actualCycleError instanceof Error);
    assert.equal(actualCycleError.name, legacyCycleError.name);
    assert.equal(actualCycleError.message, legacyCycleError.message);
    const sentinel = new Error("toJSON sentinel");
    const throwing = Object.create({ toJSON: () => { throw sentinel; } });
    assert.throws(() => store(throwing), error => error === sentinel);
});

test("search result-set cache reserves replay bytes and evicts least-recently-used entries", () => {
    const bytes = valueBytes({ value: "a".repeat(20) });
    const cache = new SearchResultSetCache<{ value: string }>({
        maxEntries: 3,
        maxEntryBytes: bytes,
        maxCacheBytes: bytes * 2,
        ttlMs: 1_000,
    });
    const first = requireStored(cache.store({
        value: { value: "a".repeat(20) },
        nextOffset: 1,
        reservedReplayBytes: 0,
        nowMs: 0,
    }));
    const second = requireStored(cache.store({
        value: { value: "b".repeat(20) },
        nextOffset: 1,
        reservedReplayBytes: 0,
        nowMs: 0,
    }));
    assert.equal(cache.lookup(first.handle, 1).status, "hit");
    assert.equal(cache.lookupForInspection(first.handle, 1).status, "hit");
    const third = requireStored(cache.store({
        value: { value: "c".repeat(20) },
        nextOffset: 1,
        reservedReplayBytes: 0,
        nowMs: 1,
    }));

    assert.equal(cache.lookup(second.handle, 2).status, "not_found");
    assert.equal(cache.lookup(first.handle, 2).status, "hit");
    assert.equal(cache.lookup(third.handle, 2).status, "hit");
});

test("search result-set cache measures optional fields with response JSON semantics", () => {
    const expectedBytes = valueBytes({ value: "result" });
    const cache = new SearchResultSetCache<{ value: string; optional?: string }>({
        maxEntries: 1,
        maxEntryBytes: expectedBytes,
        maxCacheBytes: expectedBytes,
        ttlMs: 1_000,
    });
    const stored = requireStored(cache.store({
        value: { value: "result", optional: undefined },
        nextOffset: 1,
        reservedReplayBytes: 0,
        nowMs: 0,
    }));

    assert.equal(stored.reservationBytes, expectedBytes);
    const lookup = cache.lookup(stored.handle, 1);
    assert.equal(lookup.status, "hit");
    if (lookup.status === "hit") {
        assert.deepEqual(JSON.parse(JSON.stringify(lookup.entry)), { value: "result" });
    }
});

test("search result-set cache distinguishes expiry and concurrent offset conflicts", () => {
    const cache = new SearchResultSetCache<{ value: string }>({
        maxEntries: 2,
        maxEntryBytes: 1_024,
        maxCacheBytes: 2_048,
        ttlMs: 100,
    });
    const stored = requireStored(cache.store({
        value: { value: "result" },
        nextOffset: 2,
        reservedReplayBytes: 100,
        nowMs: 10,
    }));
    assert.equal(cache.advance({
        handle: stored.handle,
        expectedOffset: 1,
        nextOffset: 3,
        nowMs: 20,
        replay: { expectedOffset: 1, pageSize: 1, responseText: "wrong" },
    }), "conflict");
    assert.equal(cache.advance({
        handle: stored.handle,
        expectedOffset: 2,
        nextOffset: 3,
        nowMs: 20,
        replay: { expectedOffset: 2, pageSize: 1, responseText: "page" },
    }), "advanced");
    const advanced = cache.lookup(stored.handle, 20);
    assert.equal(advanced.status, "hit");
    if (advanced.status === "hit") {
        assert.equal(advanced.nextOffset, 3);
        assert.deepEqual(advanced.lastPage, {
            expectedOffset: 2,
            pageSize: 1,
            responseText: "page",
        });
    }
    assert.equal(cache.lookup(stored.handle, 110).status, "expired");
    assert.equal(cache.lookup(stored.handle, 111).status, "not_found");
});

test("search result-set replay overflow leaves admitted state unchanged", () => {
    const value = { value: "result" };
    const bytes = valueBytes(value);
    const cache = new SearchResultSetCache<typeof value>({
        maxEntries: 2,
        maxEntryBytes: bytes + 4,
        maxCacheBytes: (bytes + 4) * 2,
        ttlMs: 100,
    });
    const stored = requireStored(cache.store({
        value,
        nextOffset: 0,
        reservedReplayBytes: 4,
        nowMs: 0,
    }));

    assert.equal(cache.advance({
        handle: stored.handle,
        expectedOffset: 0,
        nextOffset: 1,
        nowMs: 1,
        replay: { expectedOffset: 0, pageSize: 1, responseText: "12345" },
    }), "too_large");
    const unchanged = cache.lookup(stored.handle, 1);
    assert.equal(unchanged.status, "hit");
    if (unchanged.status === "hit") {
        assert.equal(unchanged.nextOffset, 0);
        assert.equal(unchanged.lastPage, null);
    }
});

test("search result-set entry rejection is typed and leaves existing state unchanged", () => {
    const firstValue = { value: "first" };
    const firstBytes = valueBytes(firstValue);
    const cache = new SearchResultSetCache<{ value: string }>({
        maxEntries: 2,
        maxEntryBytes: firstBytes,
        maxCacheBytes: firstBytes * 2,
        ttlMs: 100,
    });
    const first = requireStored(cache.store({
        value: firstValue,
        nextOffset: 0,
        reservedReplayBytes: 0,
        nowMs: 0,
    }));
    const rejected = cache.store({
        value: { value: "too large" },
        nextOffset: 0,
        reservedReplayBytes: firstBytes,
        nowMs: 1,
    });

    assert.deepEqual(rejected, {
        status: "not_admissible",
        reason: "entry_too_large",
        valueBytes: valueBytes({ value: "too large" }),
        reservedReplayBytes: firstBytes,
        reservationBytes: valueBytes({ value: "too large" }) + firstBytes,
        maxEntryBytes: firstBytes,
    });
    assert.equal(cache.lookup(first.handle, 2).status, "hit");
});

test("two maximum reservations coexist and a third evicts the deterministic oldest", () => {
    const value = { value: "maximum" };
    const reservationBytes = valueBytes(value) + 10;
    const cache = new SearchResultSetCache<typeof value>({
        maxEntries: 32,
        maxEntryBytes: reservationBytes,
        maxCacheBytes: reservationBytes * 2,
        ttlMs: 1_000,
    });
    const first = requireStored(cache.store({ value, nextOffset: 0, reservedReplayBytes: 10, nowMs: 0 }));
    const second = requireStored(cache.store({ value, nextOffset: 0, reservedReplayBytes: 10, nowMs: 1 }));
    assert.equal(cache.lookup(first.handle, 2).status, "hit");
    const third = requireStored(cache.store({ value, nextOffset: 0, reservedReplayBytes: 10, nowMs: 3 }));

    assert.equal(cache.lookup(second.handle, 4).status, "not_found");
    assert.equal(cache.lookup(first.handle, 4).status, "hit");
    assert.equal(cache.lookup(third.handle, 4).status, "hit");
});

test("coordinator scopes share aggregate capacity without sharing handle authority", () => {
    const value = { value: "shared" };
    const reservationBytes = valueBytes({ scopeId: "x".repeat(48), ownerId: "x".repeat(48), value }) + 5;
    const pool = new SearchResultSetCoordinatorPool<typeof value>({
        maxEntries: 2,
        maxEntryBytes: reservationBytes,
        maxCacheBytes: reservationBytes * 2,
        ttlMs: 100,
    });
    const firstScope = new SearchResultSetCoordinator<typeof value, object>(pool);
    const secondScope = new SearchResultSetCoordinator<typeof value, object>(pool);
    const firstOwner = {};
    const secondOwner = {};
    firstScope.registerOwner(firstOwner);
    secondScope.registerOwner(secondOwner);

    const first = requireStored(firstScope.store(firstOwner, {
        value,
        nextOffset: 1,
        reservedReplayBytes: 5,
        nowMs: 0,
    }));
    const second = requireStored(secondScope.store(secondOwner, {
        value,
        nextOffset: 2,
        reservedReplayBytes: 5,
        nowMs: 1,
    }));
    assert.equal(secondScope.lookup(first.handle, 2).status, "not_found");
    assert.equal(firstScope.lookup(second.handle, 2).status, "not_found");
    assert.equal(firstScope.lookup(first.handle, 2).status, "hit");

    firstScope.unregisterOwner(firstOwner);
    assert.equal(firstScope.lookup(first.handle, 2).status, "not_found");
    assert.equal(secondScope.lookup(second.handle, 2).status, "hit");
    pool.clear();
    assert.equal(secondScope.lookup(second.handle, 2).status, "not_found");
});

test("coordinator removes expired ownership with the cached entry", () => {
    const pool = new SearchResultSetCoordinatorPool<{ value: string }>({
        maxEntries: 2,
        maxEntryBytes: 4_096,
        maxCacheBytes: 8_192,
        ttlMs: 10,
    });
    const coordinator = new SearchResultSetCoordinator<{ value: string }, object>(pool);
    const owner = {};
    coordinator.registerOwner(owner);
    const stored = requireStored(coordinator.store(owner, {
        value: { value: "result" },
        nextOffset: 1,
        reservedReplayBytes: 100,
        nowMs: 0,
    }));

    assert.equal(coordinator.lookup(stored.handle, 10).status, "expired");
    assert.equal(coordinator.lookup(stored.handle, 11).status, "not_found");
});

test("inspection preserves scope, owner, expiry, advance, and replay metadata", () => {
    const value = { nested: { names: ["first", "second"] } };
    const replayReservation = 128;
    const pool = new SearchResultSetCoordinatorPool<typeof value>({
        maxEntries: 4,
        maxEntryBytes: 4_096,
        maxCacheBytes: 8_192,
        ttlMs: 100,
    });
    const firstScope = new SearchResultSetCoordinator<typeof value, object>(pool);
    const secondScope = new SearchResultSetCoordinator<typeof value, object>(pool);
    const firstOwner = {};
    const secondOwner = {};
    firstScope.registerOwner(firstOwner);
    secondScope.registerOwner(secondOwner);
    const first = requireStored(firstScope.store(firstOwner, {
        value,
        nextOffset: 1,
        reservedReplayBytes: replayReservation,
        nowMs: 0,
    }));
    const second = requireStored(secondScope.store(secondOwner, {
        value,
        nextOffset: 5,
        reservedReplayBytes: replayReservation,
        nowMs: 0,
    }));

    assert.equal(secondScope.lookupForInspection(first.handle, 1).status, "not_found");
    assert.equal(firstScope.lookupForInspection(second.handle, 1).status, "not_found");
    const firstRead = firstScope.lookupForInspection(first.handle, 1);
    assert.equal(firstRead.status, "hit");
    if (firstRead.status !== "hit") throw new Error("Expected the owning scope inspection to hit.");
    assert.equal(firstRead.owner, firstOwner);
    assert.ok(Object.isFrozen(firstRead.entry));
    assert.ok(Object.isFrozen(firstRead.entry.nested));
    assert.ok(Object.isFrozen(firstRead.entry.nested.names));

    assert.equal(firstScope.advance({
        handle: first.handle,
        expectedOffset: 1,
        nextOffset: 3,
        nowMs: 2,
        replay: { expectedOffset: 1, pageSize: 2, responseText: "page one" },
    }), "advanced");
    const replayRead = firstScope.lookupForInspection(first.handle, 3);
    assert.equal(replayRead.status, "hit");
    if (replayRead.status === "hit") {
        assert.equal(replayRead.nextOffset, 3);
        assert.deepEqual(replayRead.lastPage, { expectedOffset: 1, pageSize: 2, responseText: "page one" });
        replayRead.lastPage!.responseText = "caller mutation";
    }
    const replayRetry = firstScope.lookupForInspection(first.handle, 4);
    assert.equal(replayRetry.status, "hit");
    if (replayRetry.status === "hit") {
        assert.deepEqual(replayRetry.lastPage, { expectedOffset: 1, pageSize: 2, responseText: "page one" });
    }

    const expired = requireStored(firstScope.store(firstOwner, {
        value,
        nextOffset: 0,
        reservedReplayBytes: 0,
        nowMs: 5,
    }));
    assert.equal(firstScope.lookupForInspection(expired.handle, 105).status, "expired");
    firstScope.unregisterOwner(firstOwner);
    assert.equal(firstScope.lookupForInspection(first.handle, 6).status, "not_found");
    assert.equal(secondScope.lookupForInspection(second.handle, 6).status, "hit");
    pool.clear();
    assert.equal(secondScope.lookupForInspection(second.handle, 7).status, "not_found");
});

test("inspection borrows one frozen snapshot while ordinary lookup keeps mutable copies", () => {
    const value = { orderedResults: [{ target: { file: "src/original.ts" } }], nested: { values: [1, 2] } };
    const coordinator = new SearchResultSetCoordinator<typeof value, object>();
    const owner = {};
    coordinator.registerOwner(owner);
    const stored = requireStored(coordinator.store(owner, {
        value,
        nextOffset: 2,
        reservedReplayBytes: 128,
        nowMs: 0,
    }));
    const warmed = coordinator.lookupForInspection(stored.handle, 1);
    assert.equal(warmed.status, "hit");
    if (warmed.status !== "hit") throw new Error("Expected inspection to hit.");
    assert.throws(() => {
        (warmed.entry.orderedResults[0]!.target as { file: string }).file = "src/mutated.ts";
    }, TypeError);
    assert.throws(() => warmed.entry.nested.values.push(3), TypeError);
    assert.equal(coordinator.advance({
        handle: stored.handle,
        expectedOffset: 2,
        nextOffset: 4,
        nowMs: 2,
        replay: { expectedOffset: 2, pageSize: 2, responseText: "page two" },
    }), "advanced");

    const originalStructuredClone = globalThis.structuredClone;
    let fullSnapshotClones = 0;
    globalThis.structuredClone = ((candidate: unknown) => {
        const owned = candidate as { value?: { orderedResults?: unknown[] } } | null;
        if (owned?.value && Array.isArray(owned.value.orderedResults)) fullSnapshotClones++;
        return originalStructuredClone(candidate);
    }) as typeof structuredClone;
    try {
        for (let index = 0; index < 4; index++) {
            const validCursor = coordinator.lookupForInspection(stored.handle, 2 + index);
            assert.equal(validCursor.status, "hit");
            if (validCursor.status !== "hit") throw new Error("Expected valid-cursor inspection to hit.");
            assert.equal(validCursor.nextOffset, 4);

            const staleCursor = coordinator.lookupForInspection(stored.handle, 2 + index);
            assert.equal(staleCursor.status, "hit");
            if (staleCursor.status !== "hit") throw new Error("Expected stale-cursor inspection to retain cache semantics.");
            assert.notEqual(staleCursor.nextOffset, 99);
            assert.deepEqual(staleCursor.lastPage, { expectedOffset: 2, pageSize: 2, responseText: "page two" });
            if (staleCursor.lastPage) {
                (staleCursor.lastPage as { responseText: string }).responseText = "caller mutation";
            }
            const replayRetry = coordinator.lookupForInspection(stored.handle, 2 + index);
            assert.equal(replayRetry.status, "hit");
            if (replayRetry.status === "hit") {
                assert.deepEqual(replayRetry.lastPage, { expectedOffset: 2, pageSize: 2, responseText: "page two" });
            }
        }
    } finally {
        globalThis.structuredClone = originalStructuredClone;
    }
    assert.equal(fullSnapshotClones, 0);

    const mutableFirst = coordinator.lookup(stored.handle, 7);
    assert.equal(mutableFirst.status, "hit");
    if (mutableFirst.status !== "hit") throw new Error("Expected ordinary lookup to hit.");
    assert.equal(mutableFirst.nextOffset, 4);
    assert.equal(Object.isFrozen(mutableFirst.entry), false);
    mutableFirst.entry.orderedResults[0]!.target.file = "src/mutated.ts";
    mutableFirst.entry.nested.values.push(3);
    const mutableSecond = coordinator.lookup(stored.handle, 8);
    assert.equal(mutableSecond.status, "hit");
    if (mutableSecond.status === "hit") {
        assert.notEqual(mutableSecond.entry, mutableFirst.entry);
        assert.equal(mutableSecond.entry.orderedResults[0]!.target.file, "src/original.ts");
        assert.deepEqual(mutableSecond.entry.nested.values, [1, 2]);
    }
});

test("continuation uses borrowed reads for cursor, replay, and concurrent replay decisions", async t => {
    const publication = {
        id: "publication-1",
        publication: {
            vector: { collectionName: "collection-1" },
            policy: { policyHash: "policy-1" },
        },
    } as unknown as FrozenSearchResultSet["publication"];
    const queryPolicyDigest = "c".repeat(64);
    const orderedResults = [{
        target: { file: "src/result.ts", span: { startLine: 1, endLine: 2 }, symbolId: "result-1" },
        displayLabel: "src/result.ts",
        language: "typescript",
        symbolKind: "function",
        quality: { owner: "high", semantic: "high" },
        evidenceChunks: 1,
        preview: "export function result() {}",
    }] as unknown as FrozenSearchResultSet["orderedResults"];
    const recommendedActions: FrozenSearchResultSet["recommendedActions"] = [null];
    const rankedSetBinding = buildSearchRankedSetBinding({
        queryPolicyDigest,
        rankingPolicyIdentity: resolveSearchRankingPolicyIdentity({ orderAuthority: "retrieval_order" }),
        disclosurePolicyVersion: SEARCH_DISCLOSURE_POLICY_VERSION,
        publicationIdentity: {
            publicationId: publication.id,
            collectionName: publication.publication.vector.collectionName,
            policyHash: publication.publication.policy.policyHash,
            navigation: publication.publication.navigation ? { status: "bound" } : { status: "not_bound" },
        },
        rerankerIdentity: { kind: "deterministic_baseline", policy: "B" },
        rerankerProjectionIdentity: "not_applicable",
        rerankerRequestIdentity: null,
        orderedResults,
        recommendedActions,
    });
    const snapshot: FrozenSearchResultSet = {
        canonicalRoot: "/repo",
        publication,
        queryPolicyDigest,
        rankedSetBinding,
        responseByteLimit: 32_000,
        pageSize: 2,
        baseEnvelope: {
            query: "result",
            scope: "repository",
            rankedSetDigest: rankedSetBinding.rankedSetDigest,
        } as unknown as FrozenSearchResultSet["baseEnvelope"],
        orderedResults,
        recommendedActions,
    };

    let admissionChecks = 0;
    const collaborators = {
        readiness: {},
        hints: {
            stringifyToolJson: (payload: unknown) => JSON.stringify(payload),
            buildGeneratedArtifactsVerificationHint: () => undefined,
        },
        preparedRead: {
            isPublicationAdmitted: async () => { admissionChecks++; return true; },
        },
        freshness: {},
        environment: {
            now: () => 10,
            getCapabilities: () => ({ getMaxFrozenSearchResults: () => 100 }),
        },
    } as unknown as SearchRequestCoordinatorCollaborators;
    const searchQuerySupport = {
        parseSearchOperators: () => ({ path: [] }),
        buildNoiseMitigationHint: () => undefined,
    } as unknown as SearchQuerySupport;
    const continuationCoordinator = new SearchContinuationCoordinator();
    const owner = new SearchRequestCoordinator(collaborators, searchQuerySupport, null, continuationCoordinator);
    t.after(() => owner.releaseContinuationOwnership());
    const expired = await owner.continueOwned({ handle: "a".repeat(48), expectedOffset: 0 }, { status: "expired" });
    assert.equal(JSON.parse(expired.content[0]!.text).code, "SEARCH_RESULT_SET_EXPIRED");
    assert.match(JSON.parse(expired.content[0]!.text).message, /Discard the old cursor/);
    const cancelled = requireStored(continuationCoordinator.store(owner, {
        value: snapshot, nextOffset: 0, reservedReplayBytes: 4_096, nowMs: 0,
    }));
    const controller = new AbortController();
    const reason = new Error("request disconnected");
    const admission = collaborators.preparedRead.isPublicationAdmitted;
    let cancelledAdmissionChecks = 0;
    collaborators.preparedRead.isPublicationAdmitted = async () => {
        // Cancel at the last admission check, immediately before cursor advance.
        if (++cancelledAdmissionChecks === 2) controller.abort(reason);
        return true;
    };
    await assert.rejects(
        owner.continueOwned({ handle: cancelled.handle, expectedOffset: 0 }, undefined, controller.signal),
        (error) => error === reason,
    );
    const remaining = continuationCoordinator.lookupForInspection(cancelled.handle, 10);
    assert.equal(remaining.status, "hit");
    assert.equal(remaining.nextOffset, 0);
    assert.equal(remaining.lastPage, null);
    collaborators.preparedRead.isPublicationAdmitted = admission;

    const stored = requireStored(continuationCoordinator.store(owner, {
        value: snapshot,
        nextOffset: 0,
        reservedReplayBytes: 4_096,
        nowMs: 0,
    }));

    const originalAdvance = continuationCoordinator.advance.bind(continuationCoordinator);
    continuationCoordinator.advance = input => {
        assert.equal(originalAdvance(input), "advanced", "the concurrent request advances the shared cursor first");
        return "conflict";
    };

    const originalStructuredClone = globalThis.structuredClone;
    let fullSnapshotClones = 0;
    globalThis.structuredClone = ((candidate: unknown) => {
        const owned = candidate as { value?: { orderedResults?: unknown[] } } | null;
        if (owned?.value && Array.isArray(owned.value.orderedResults)) fullSnapshotClones++;
        return originalStructuredClone(candidate);
    }) as typeof structuredClone;
    try {
        const staleCursor = await owner.continueOwned({ handle: stored.handle, expectedOffset: 9 });
        assert.equal(JSON.parse(staleCursor.content[0]!.text).code, "SEARCH_RESULT_SET_CONFLICT");
        assert.equal(admissionChecks, 1, "publication admission still precedes a cursor error");

        const racedPage = await owner.continueOwned({ handle: stored.handle, expectedOffset: 0 });
        assert.equal(racedPage.isError, undefined);
        assert.equal(admissionChecks, 3, "both admission gates still run before the concurrent replay check");

        const replayedPage = await owner.continueOwned({ handle: stored.handle, expectedOffset: 0 });
        assert.equal(replayedPage.content[0]?.text, racedPage.content[0]?.text);
        assert.equal(admissionChecks, 4, "publication admission still precedes the replay result");

        const consumedCursor = await owner.continueOwned({ handle: stored.handle, expectedOffset: 1 });
        assert.equal(JSON.parse(consumedCursor.content[0]!.text).code, "SEARCH_RESULT_SET_CONSUMED");
        assert.equal(admissionChecks, 5, "publication admission still precedes the consumed-cursor result");
    } finally {
        globalThis.structuredClone = originalStructuredClone;
    }
    assert.equal(fullSnapshotClones, 0, "valid, stale, replay, and concurrent replay reads borrow the frozen snapshot");
});

test("continueOwned aborts during publication admission without advancing the cursor", async (t) => {
    const publication = {
        id: "pub-abort",
        publication: {
            id: "pub-abort",
            vector: { collectionName: "collection-abort" },
            policy: { policyHash: "policy-abort" },
        },
    } as unknown as FrozenSearchResultSet["publication"];
    const queryPolicyDigest = "d".repeat(64);
    const orderedResults = [{
        target: { file: "src/result.ts", span: { startLine: 1, endLine: 2 }, symbolId: "result-1" },
        displayLabel: "src/result.ts",
        language: "typescript",
        symbolKind: "function",
        quality: { owner: "high", semantic: "high" },
        evidenceChunks: 1,
        preview: "export function result() {}",
    }] as unknown as FrozenSearchResultSet["orderedResults"];
    const recommendedActions: FrozenSearchResultSet["recommendedActions"] = [null];
    const rankedSetBinding = buildSearchRankedSetBinding({
        queryPolicyDigest,
        rankingPolicyIdentity: resolveSearchRankingPolicyIdentity({ orderAuthority: "retrieval_order" }),
        disclosurePolicyVersion: SEARCH_DISCLOSURE_POLICY_VERSION,
        publicationIdentity: {
            publicationId: publication.id,
            collectionName: publication.publication.vector.collectionName,
            policyHash: publication.publication.policy.policyHash,
            navigation: { status: "not_bound" },
        },
        rerankerIdentity: { kind: "deterministic_baseline", policy: "B" },
        rerankerProjectionIdentity: "not_applicable",
        rerankerRequestIdentity: null,
        orderedResults,
        recommendedActions,
    });
    const snapshot: FrozenSearchResultSet = {
        canonicalRoot: "/repo",
        publication,
        queryPolicyDigest,
        rankedSetBinding,
        responseByteLimit: 32_000,
        pageSize: 2,
        baseEnvelope: {
            query: "result",
            scope: "repository",
            rankedSetDigest: rankedSetBinding.rankedSetDigest,
        } as unknown as FrozenSearchResultSet["baseEnvelope"],
        orderedResults,
        recommendedActions,
    };

    const controller = new AbortController();
    let admissionCalls = 0;
    const collaborators = {
        readiness: {},
        hints: {
            stringifyToolJson: (payload: unknown) => JSON.stringify(payload),
            buildGeneratedArtifactsVerificationHint: () => undefined,
        },
        preparedRead: {
            isPublicationAdmitted: async () => {
                admissionCalls += 1;
                if (admissionCalls === 1) {
                    controller.abort(new Error("continue_aborted"));
                }
                return true;
            },
        },
        freshness: {},
        environment: {
            now: () => 10,
            getCapabilities: () => ({ getMaxFrozenSearchResults: () => 100 }),
        },
    } as unknown as SearchRequestCoordinatorCollaborators;
    const searchQuerySupport = {
        parseSearchOperators: () => ({ path: [] }),
        buildNoiseMitigationHint: () => undefined,
    } as unknown as SearchQuerySupport;
    const continuationCoordinator = new SearchContinuationCoordinator();
    const owner = new SearchRequestCoordinator(collaborators, searchQuerySupport, null, continuationCoordinator);
    t.after(() => owner.releaseContinuationOwnership());
    const stored = requireStored(continuationCoordinator.store(owner, {
        value: snapshot,
        nextOffset: 0,
        reservedReplayBytes: 4_096,
        nowMs: 0,
    }));

    await assert.rejects(
        owner.continueOwned({ handle: stored.handle, expectedOffset: 0 }, undefined, controller.signal),
        /continue_aborted/,
    );
    assert.equal(admissionCalls, 1);

    // Cursor was not advanced, so retrying expectedOffset=0 succeeds cleanly.
    const next = await owner.continueOwned({ handle: stored.handle, expectedOffset: 0 });
    assert.equal(next.isError, undefined);
});

test("inspection falls back to defensive copies for structured-clone exotic values", () => {
    const values: unknown[] = [
        new Date("2025-01-02T03:04:05.000Z"),
        new Map([["key", { value: 1 }]]),
        new Set(["value"]),
        new Uint8Array([1, 2, 3]),
    ];
    for (const value of values) {
        const cache = new SearchResultSetCache<unknown>({ maxEntries: 2, maxEntryBytes: 4_096, maxCacheBytes: 8_192, ttlMs: 100 });
        const stored = requireStored(cache.store({ value, nextOffset: 0, reservedReplayBytes: 0, nowMs: 0 }));
        const first = cache.lookupForInspection(stored.handle, 1);
        assert.equal(first.status, "hit");
        if (first.status !== "hit") throw new Error("Expected exotic value inspection to hit.");
        assert.equal(Object.isFrozen(first.entry), false);
        const second = cache.lookupForInspection(stored.handle, 2);
        assert.equal(second.status, "hit");
        if (second.status === "hit") assert.notEqual(second.entry, first.entry);
    }

    const mixed = { exotic: new Map([["key", "value"]]), safe: { nested: { value: 1 } } };
    const mixedCache = new SearchResultSetCache<typeof mixed>({ maxEntries: 2, maxEntryBytes: 4_096, maxCacheBytes: 8_192, ttlMs: 100 });
    const mixedStored = requireStored(mixedCache.store({ value: mixed, nextOffset: 0, reservedReplayBytes: 0, nowMs: 0 }));
    const mixedRead = mixedCache.lookupForInspection(mixedStored.handle, 1);
    assert.equal(mixedRead.status, "hit");
    if (mixedRead.status === "hit") {
        assert.equal(Object.isFrozen(mixedRead.entry.safe), false, "unsupported graphs are not partially frozen");
        assert.equal(Object.isFrozen(mixedRead.entry.safe.nested), false);
    }

    const custom = Object.assign(Object.create({ kind: "custom" }), { nested: { value: 1 } });
    Object.defineProperty(custom, "accessed", { enumerable: true, get: () => "read once by structuredClone" });
    const cache = new SearchResultSetCache<typeof custom>({ maxEntries: 2, maxEntryBytes: 4_096, maxCacheBytes: 8_192, ttlMs: 100 });
    const stored = requireStored(cache.store({ value: custom, nextOffset: 0, reservedReplayBytes: 0, nowMs: 0 }));
    const normalized = cache.lookupForInspection(stored.handle, 1);
    assert.equal(normalized.status, "hit");
    if (normalized.status === "hit") {
        assert.equal(Object.getPrototypeOf(normalized.entry), Object.prototype);
        assert.equal(normalized.entry.accessed, "read once by structuredClone");
        assert.ok(Object.isFrozen(normalized.entry), "only the normalized cache-owned graph is frozen");
    }
});

test("checkpoint restore preserves handles, absolute expiry, LRU, cursor CAS, and exact replay", () => {
    const options = { maxEntries: 2, maxEntryBytes: 1_000, maxCacheBytes: 2_000, ttlMs: 100 };
    const original = new SearchResultSetCache<{ name: string }>(options);
    const first = requireStored(original.store({
        value: { name: "first" }, nextOffset: 1, reservedReplayBytes: 100, nowMs: 0,
    }));
    const second = requireStored(original.store({
        value: { name: "second" }, nextOffset: 2, reservedReplayBytes: 100, nowMs: 5,
    }));
    const replay = { expectedOffset: 1, pageSize: 2, responseText: '{"results":["exact\\nbytes"],"cursor":3}' };
    assert.equal(original.advance({
        handle: first.handle, expectedOffset: 1, nextOffset: 3, nowMs: 10, replay,
    }), "advanced");
    const checkpoint = original.exportCheckpoint(20);
    assert.deepEqual(checkpoint.entries.map(entry => entry.handle), [second.handle, first.handle]);
    const restored = new SearchResultSetCache<{ name: string }>(options);
    restored.restoreCheckpoint(checkpoint, 40);
    assert.deepEqual(restored.exportCheckpoint(40).entries, checkpoint.entries);
    assert.deepEqual(restored.lookup(first.handle, 41), original.lookup(first.handle, 41));
    assert.equal(restored.advance({
        handle: first.handle, expectedOffset: 1, nextOffset: 5, nowMs: 42, replay,
    }), "conflict");
    checkpoint.entries[1]!.value.name = "outside mutation";
    const unaffected = restored.lookup(first.handle, 43);
    assert.equal(unaffected.status, "hit");
    if (unaffected.status === "hit") assert.equal(unaffected.entry.name, "first");
    assert.equal(original.lookup(first.handle, 43).status, "hit");
    const third = requireStored(restored.store({
        value: { name: "third" }, nextOffset: 0, reservedReplayBytes: 100, nowMs: 50,
    }));
    assert.equal(restored.lookup(second.handle, 51).status, "not_found");
    assert.equal(restored.lookup(first.handle, 99).status, "hit");
    assert.equal(restored.lookup(first.handle, 100).status, "expired");
    assert.equal(restored.lookup(third.handle, 100).status, "hit");
});

test("checkpoint restore rejects malformed state atomically and never replaces a live cache", async t => {
    const options = { maxEntries: 2, maxEntryBytes: 300, maxCacheBytes: 500, ttlMs: 100 };
    const source = new SearchResultSetCache<{ name: string }>(options);
    const stored = requireStored(source.store({
        value: { name: "kept" }, nextOffset: 2, reservedReplayBytes: 100, nowMs: 0,
    }));
    source.advance({
        handle: stored.handle, expectedOffset: 2, nextOffset: 3, nowMs: 5,
        replay: { expectedOffset: 2, pageSize: 1, responseText: '{"results":[1]}' },
    });
    const valid = source.exportCheckpoint(10);
    const corruptions: Array<[string, (checkpoint: typeof valid) => void]> = [
        ["duplicate handle", checkpoint => { checkpoint.entries.push(structuredClone(checkpoint.entries[0]!)); }],
        ["invalid handle", checkpoint => { checkpoint.entries[0]!.handle = "foreign"; }],
        ["negative offset", checkpoint => { checkpoint.entries[0]!.nextOffset = -1; }],
        ["extended TTL", checkpoint => { checkpoint.entries[0]!.expiresAtMs = 111; }],
        ["entry overflow", checkpoint => { checkpoint.entries[0]!.value.name = "x".repeat(300); }],
        ["replay overflow", checkpoint => { checkpoint.entries[0]!.lastPage!.responseText = "x".repeat(101); }],
        ["future replay offset", checkpoint => { checkpoint.entries[0]!.lastPage!.expectedOffset = 4; }],
        ["negative reservation", checkpoint => { checkpoint.entries[0]!.reservedReplayBytes = -1; }],
        ["aggregate overflow", checkpoint => {
            checkpoint.entries[0]!.value.name = "x".repeat(180);
            const second = structuredClone(checkpoint.entries[0]!);
            second.handle = "f".repeat(48);
            checkpoint.entries.push(second);
        }],
        ["entry count overflow", checkpoint => {
            checkpoint.entries.push(...["a", "b"].map(prefix => ({
                ...structuredClone(checkpoint.entries[0]!), handle: prefix.repeat(48),
            })));
        }],
    ];
    for (const [label, corrupt] of corruptions) {
        await t.test(label, () => {
            const candidate = structuredClone(valid);
            corrupt(candidate);
            const restored = new SearchResultSetCache<{ name: string }>(options);
            assert.throws(() => restored.restoreCheckpoint(candidate, 20));
            assert.deepEqual(restored.exportCheckpoint(20).entries, []);
            restored.restoreCheckpoint(valid, 20);
            assert.equal(restored.lookup(stored.handle, 21).status, "hit");
        });
    }
    assert.throws(() => source.restoreCheckpoint(valid, 20), /empty/i);
    assert.deepEqual(source.lookup(stored.handle, 21), {
        status: "hit", entry: { name: "kept" }, nextOffset: 3, expiresAtMs: 100,
        lastPage: { expectedOffset: 2, pageSize: 1, responseText: '{"results":[1]}' },
    });
    const expired = new SearchResultSetCache<{ name: string }>(options);
    expired.restoreCheckpoint(valid, 100);
    assert.deepEqual(expired.exportCheckpoint(100).entries, []);
    assert.throws(
        () => new SearchResultSetCache(options).restoreCheckpoint(valid, 9),
        /clock|time/i,
    );
});

test("restored coordinator binds original owners only inside the same logical session scope", () => {
    const pool = new SearchResultSetCoordinatorPool<{ name: string }>();
    const session = new SearchResultSetCoordinator<{ name: string }, object>(pool);
    const owner = {};
    session.registerOwner(owner);
    const binding = session.getOwnerBinding(owner);
    const stored = requireStored(session.store(owner, {
        value: { name: "scoped" }, nextOffset: 1, reservedReplayBytes: 100, nowMs: 0,
    }));
    const checkpoint = pool.exportCheckpoint(10);
    const restoredPool = new SearchResultSetCoordinatorPool<{ name: string }>();
    const restored = new SearchResultSetCoordinator<{ name: string }, object>(
        restoredPool, session.getScopeId(),
    );
    const restoredOwner = {};
    restored.registerOwner(restoredOwner);
    restored.restoreOwnerBinding(restoredOwner, binding);
    restoredPool.restoreCheckpoint(checkpoint, 20);
    const result = restored.lookup(stored.handle, 21);
    assert.equal(result.status, "hit");
    if (result.status === "hit") {
        assert.equal(result.owner, restoredOwner);
        assert.deepEqual(result.entry, { name: "scoped" });
        assert.equal(result.expiresAtMs, stored.expiresAtMs);
    }
    const otherSession = new SearchResultSetCoordinator<{ name: string }, object>(restoredPool);
    const otherOwner = {};
    otherSession.registerOwner(otherOwner);
    assert.throws(() => otherSession.restoreOwnerBinding(otherOwner, binding), /scope/i);
    assert.equal(otherSession.lookup(stored.handle, 21).status, "not_found");
    const impostor = {};
    restored.registerOwner(impostor);
    assert.throws(() => restored.restoreOwnerBinding(impostor, binding), /owner/i);
    const fresh = requireStored(restored.store(impostor, {
        value: { name: "new" }, nextOffset: 0, reservedReplayBytes: 10, nowMs: 21,
    }));
    assert.throws(
        () => restored.restoreOwnerBinding(impostor, { scopeId: binding.scopeId, ownerId: "f".repeat(48) }),
        /entries/i,
    );
    assert.equal(restored.lookup(fresh.handle, 22).status, "hit");
    restored.unregisterOwner(restoredOwner);
    assert.equal(restored.lookup(stored.handle, 22).status, "not_found");
});

test("checkpoint framing retains full raw replay reservations without JSON escape expansion", () => {
    const source = new SearchResultSetCache<{ marker: string }>();
    const value = { marker: "checkpoint" };
    const reservedReplayBytes = MAX_RESULT_SET_ENTRY_BYTES - Buffer.byteLength(JSON.stringify(value), "utf8");
    for (let i = 0; i < 2; i++) {
        const stored = requireStored(source.store({
            value, nextOffset: 0, reservedReplayBytes, nowMs: 0,
        }));
        assert.equal(source.advance({
            handle: stored.handle, expectedOffset: 0, nextOffset: 1, nowMs: 1,
            replay: { expectedOffset: 0, pageSize: 1, responseText: "\u0000".repeat(reservedReplayBytes) },
        }), "advanced");
    }
    const checkpoint = source.exportCheckpoint(10);
    const encoded = encodeSearchResultSetCheckpoint(checkpoint);
    assert.ok(encoded.byteLength <= MAX_RESULT_SET_CHECKPOINT_BYTES);
    assert.ok(encoded.byteLength > 16 * 1024 * 1024, "both full reservations plus metadata fit");
    const decoded = decodeSearchResultSetCheckpoint<{ marker: string }>(encoded);
    assert.deepEqual(decoded, checkpoint);
    const restored = new SearchResultSetCache<{ marker: string }>();
    restored.restoreCheckpoint(decoded, 20);
    assert.deepEqual(restored.exportCheckpoint(20).entries, checkpoint.entries);
});

test("checkpoint framing rejects truncated, oversized, corrupt, and trailing bytes", async t => {
    const source = new SearchResultSetCache<{ marker: string }>();
    const stored = requireStored(source.store({
        value: { marker: "valid" }, nextOffset: 0, reservedReplayBytes: 10, nowMs: 0,
    }));
    source.advance({
        handle: stored.handle, expectedOffset: 0, nextOffset: 1, nowMs: 1,
        replay: { expectedOffset: 0, pageSize: 1, responseText: "exact" },
    });
    const valid = encodeSearchResultSetCheckpoint(source.exportCheckpoint(10));
    const invalidSignature = Buffer.from(valid);
    invalidSignature[0] = 0;
    const invalidMetadata = Buffer.from(valid);
    invalidMetadata.writeUInt32BE(64 * 1024, 8);
    const invalidUtf8 = Buffer.from(valid);
    invalidUtf8[invalidUtf8.length - 1] = 0xff;
    for (const [label, bytes] of [
        ["truncated prefix", valid.subarray(0, 11)],
        ["truncated replay", valid.subarray(0, valid.byteLength - 1)],
        ["invalid signature", invalidSignature],
        ["invalid metadata bounds", invalidMetadata],
        ["invalid UTF-8", invalidUtf8],
        ["trailing bytes", Buffer.concat([valid, Buffer.from("x")])],
        ["oversized frame", Buffer.alloc(MAX_RESULT_SET_CHECKPOINT_BYTES + 1)],
    ] as const) {
        await t.test(label, () => assert.throws(() => decodeSearchResultSetCheckpoint(bytes)));
    }
    assert.equal(source.lookup(stored.handle, 11).status, "hit", "encoding failures cannot consume live authority");
});

test("checkpoint encoding refuses values or replay text that cannot round trip without semantic loss", () => {
    const source = new SearchResultSetCache<unknown>();
    source.store({ value: { date: new Date(0) }, nextOffset: 0, reservedReplayBytes: 0, nowMs: 0 });
    assert.throws(() => encodeSearchResultSetCheckpoint(source.exportCheckpoint(1)), /JSON/i);
    source.clear();
    const stored = requireStored(source.store({
        value: {}, nextOffset: 0, reservedReplayBytes: 10, nowMs: 0,
    }));
    source.advance({
        handle: stored.handle, expectedOffset: 0, nextOffset: 1, nowMs: 1,
        replay: { expectedOffset: 0, pageSize: 1, responseText: "\ud800" },
    });
    assert.throws(() => encodeSearchResultSetCheckpoint(source.exportCheckpoint(2)), /UTF-8/i);
});

function checkpointContinuationFixture() {
    const publication = {
        id: "checkpoint-publication",
        publication: { vector: { collectionName: "collection" }, policy: { policyHash: "policy" } },
    } as unknown as FrozenSearchResultSet["publication"];
    const orderedResults = [1, 2, 3].map(index => ({
        target: { file: `src/result${index}.ts`, span: { startLine: 1, endLine: 2 }, symbolId: `result-${index}` },
        displayLabel: `result-${index}`,
        language: "typescript", symbolKind: "function",
        quality: { owner: "high", semantic: "high" },
        evidenceChunks: 1, preview: `export function result${index}() {}`,
        optionalField: undefined,
    })) as unknown as FrozenSearchResultSet["orderedResults"];
    const recommendedActions = [null, null, null];
    const queryPolicyDigest = "c".repeat(64);
    const rankedSetBinding = buildSearchRankedSetBinding({
        queryPolicyDigest,
        rankingPolicyIdentity: resolveSearchRankingPolicyIdentity({ orderAuthority: "retrieval_order" }),
        disclosurePolicyVersion: SEARCH_DISCLOSURE_POLICY_VERSION,
        publicationIdentity: {
            publicationId: publication.id, collectionName: "collection", policyHash: "policy",
            navigation: { status: "not_bound" },
        },
        rerankerIdentity: { kind: "deterministic_baseline", policy: "B" },
        rerankerProjectionIdentity: "not_applicable", rerankerRequestIdentity: null,
        orderedResults, recommendedActions,
    });
    const snapshot: FrozenSearchResultSet = {
        canonicalRoot: "/repo", publication, queryPolicyDigest, rankedSetBinding,
        responseByteLimit: 32_000, pageSize: 1,
        baseEnvelope: {
            query: "result", scope: "repository", rankedSetDigest: rankedSetBinding.rankedSetDigest,
        } as unknown as FrozenSearchResultSet["baseEnvelope"],
        orderedResults, recommendedActions,
    };
    const state = { admitted: true, admissionChecks: 0 };
    const collaborators = {
        readiness: {}, freshness: {},
        hints: {
            stringifyToolJson: (payload: unknown) => JSON.stringify(payload),
            buildGeneratedArtifactsVerificationHint: () => undefined,
        },
        preparedRead: {
            isPublicationAdmitted: async () => { state.admissionChecks++; return state.admitted; },
        },
        environment: {
            now: () => 30,
            getCapabilities: () => ({ getMaxFrozenSearchResults: () => 100, getMaxSearchPageSize: () => 100 }),
        },
    } as unknown as SearchRequestCoordinatorCollaborators;
    const support = {
        parseSearchOperators: () => ({ path: [] }), buildNoiseMitigationHint: () => undefined,
    } as unknown as SearchQuerySupport;
    return { snapshot, state, collaborators, support };
}

test("continued output and exact retry remain equal after checkpoint restore while publication and rank guards remain active", async t => {
    const fixture = checkpointContinuationFixture();
    const pool = new SearchResultSetCoordinatorPool<FrozenSearchResultSet>();
    const session = new SearchContinuationCoordinator(pool);
    const owner = new SearchRequestCoordinator(fixture.collaborators, fixture.support, null, session);
    t.after(() => owner.releaseContinuationOwnership());
    const binding = owner.getContinuationBinding();
    const stored = requireStored(session.store(owner, {
        value: fixture.snapshot, nextOffset: 0, reservedReplayBytes: 32_000, nowMs: 0,
    }));
    const first = await owner.continueOwned({ handle: stored.handle, expectedOffset: 0 });
    const bytes = encodeSearchResultSetCheckpoint(pool.exportCheckpoint(30));

    const restoredPool = new SearchResultSetCoordinatorPool<FrozenSearchResultSet>();
    const restoredSession = new SearchContinuationCoordinator(restoredPool, binding.scopeId);
    restoredPool.restoreCheckpoint(decodeSearchResultSetCheckpoint(bytes), 30);
    assert.deepEqual(restoredSession.lookupOwnerBinding(stored.handle, 30), { status: "hit", binding });
    const restoredOwner = new SearchRequestCoordinator(fixture.collaborators, fixture.support, null, restoredSession);
    t.after(() => restoredOwner.releaseContinuationOwnership());
    restoredOwner.restoreContinuationBinding(binding);
    const replay = await restoredOwner.continueOwned({ handle: stored.handle, expectedOffset: 0 });
    assert.deepEqual(replay, first);
    const originalNext = await owner.continueOwned({ handle: stored.handle, expectedOffset: 1 });
    const restoredNext = await restoredOwner.continueOwned({ handle: stored.handle, expectedOffset: 1 });
    assert.deepEqual(restoredNext, originalNext);
    assert.equal(restoredNext.isError, undefined);
    assert.ok(fixture.state.admissionChecks >= 7, "restore never bypasses publication admission");
    fixture.state.admitted = false;
    const stalePublication = await restoredOwner.continueOwned({ handle: stored.handle, expectedOffset: 1 });
    assert.equal(JSON.parse(stalePublication.content[0]!.text).code, "SEARCH_RESULT_SET_STALE");
    assert.match(JSON.parse(stalePublication.content[0]!.text).message, /original query and scope/);

    const altered = decodeSearchResultSetCheckpoint<ScopedOwnedSearchResultSet<FrozenSearchResultSet>>(bytes);
    altered.entries[0]!.value.value.orderedResults.reverse();
    const alteredPool = new SearchResultSetCoordinatorPool<FrozenSearchResultSet>();
    const alteredSession = new SearchContinuationCoordinator(alteredPool, binding.scopeId);
    const alteredOwner = new SearchRequestCoordinator(fixture.collaborators, fixture.support, null, alteredSession);
    t.after(() => alteredOwner.releaseContinuationOwnership());
    alteredOwner.restoreContinuationBinding(binding);
    alteredPool.restoreCheckpoint(altered, 30);
    fixture.state.admitted = true;
    const checksBeforeCorruption = fixture.state.admissionChecks;
    const staleRanking = await alteredOwner.continueOwned({ handle: stored.handle, expectedOffset: 0 });
    assert.equal(JSON.parse(staleRanking.content[0]!.text).code, "SEARCH_RESULT_SET_STALE");
    assert.equal(fixture.state.admissionChecks, checksBeforeCorruption, "rank binding is checked before publication or replay");
});

test("owner routing metadata preserves an unbound restored handle and remains scoped and expiry bounded", () => {
    const options = { ttlMs: 100 };
    const sourcePool = new SearchResultSetCoordinatorPool<{ marker: string }>(options);
    const source = new SearchResultSetCoordinator<{ marker: string }, object>(sourcePool);
    const sourceOwner = {};
    source.registerOwner(sourceOwner);
    const binding = source.getOwnerBinding(sourceOwner);
    const stored = requireStored(source.store(sourceOwner, {
        value: { marker: "frozen" }, nextOffset: 0, reservedReplayBytes: 100, nowMs: 0,
    }));
    source.advance({
        handle: stored.handle, expectedOffset: 0, nextOffset: 1, nowMs: 1,
        replay: { expectedOffset: 0, pageSize: 1, responseText: "\ufeffexact\r\nbytes" },
    });
    const restoredPool = new SearchResultSetCoordinatorPool<{ marker: string }>(options);
    restoredPool.restoreCheckpoint(
        decodeSearchResultSetCheckpoint(encodeSearchResultSetCheckpoint(sourcePool.exportCheckpoint(10))), 20,
    );
    const restored = new SearchResultSetCoordinator<{ marker: string }, object>(restoredPool, source.getScopeId());
    const other = new SearchResultSetCoordinator<{ marker: string }, object>(restoredPool);
    assert.equal(other.lookupOwnerBinding(stored.handle, 21).status, "not_found");
    assert.deepEqual(restored.lookupOwnerBinding(stored.handle, 21), { status: "hit", binding });
    assert.equal(restoredPool.exportCheckpoint(21).entries.length, 1, "unbound routing does not remove the handle");
    const newOwner = {};
    restored.registerOwner(newOwner);
    restored.restoreOwnerBinding(newOwner, binding);
    const result = restored.lookup(stored.handle, 22);
    assert.equal(result.status, "hit");
    if (result.status === "hit") {
        assert.equal(result.owner, newOwner);
        assert.equal(result.nextOffset, 1);
        assert.equal(result.lastPage?.responseText, "\ufeffexact\r\nbytes");
    }
    assert.equal(restored.lookupOwnerBinding(stored.handle, 100).status, "expired");
    assert.equal(restored.lookupOwnerBinding(stored.handle, 101).status, "not_found");
});

test("releasing a restored session scope removes dormant owners without touching another session", () => {
    const sourcePool = new SearchResultSetCoordinatorPool<{ marker: string }>();
    const first = new SearchResultSetCoordinator<{ marker: string }, object>(sourcePool);
    const second = new SearchResultSetCoordinator<{ marker: string }, object>(sourcePool);
    const firstOwner = {}, secondOwner = {};
    first.registerOwner(firstOwner); second.registerOwner(secondOwner);
    const firstHandle = requireStored(first.store(firstOwner, {
        value: { marker: "closed session" }, nextOffset: 1, reservedReplayBytes: 100, nowMs: 0,
    })).handle;
    const secondHandle = requireStored(second.store(secondOwner, {
        value: { marker: "live session" }, nextOffset: 1, reservedReplayBytes: 100, nowMs: 0,
    })).handle;
    const restoredPool = new SearchResultSetCoordinatorPool<{ marker: string }>();
    restoredPool.restoreCheckpoint(sourcePool.exportCheckpoint(10), 20);
    const restoredFirst = new SearchResultSetCoordinator<{ marker: string }, object>(restoredPool, first.getScopeId());
    const restoredSecond = new SearchResultSetCoordinator<{ marker: string }, object>(restoredPool, second.getScopeId());
    assert.equal(restoredFirst.lookupOwnerBinding(firstHandle, 21).status, "hit");
    restoredFirst.releaseScope();
    restoredFirst.releaseScope();
    assert.equal(restoredFirst.lookupOwnerBinding(firstHandle, 22).status, "not_found");
    assert.equal(restoredSecond.lookupOwnerBinding(secondHandle, 22).status, "hit");
    assert.equal(restoredPool.exportCheckpoint(22).entries.length, 1);
    assert.throws(() => restoredFirst.registerOwner({}), /released/);
});

test("cursor-only tool calls and legacy calls share actual continuation replay", async t => {
    const fixture = checkpointContinuationFixture();
    const session = new SearchContinuationCoordinator();
    const owner = new SearchRequestCoordinator(fixture.collaborators, fixture.support, null, session);
    t.after(() => owner.releaseContinuationOwnership());
    const { handle } = requireStored(session.store(owner, {
        value: fixture.snapshot, nextOffset: 0, reservedReplayBytes: 32_000, nowMs: 0,
    }));
    const ctx = {
        capabilities: { getMaxFrozenSearchResults: () => 100, getMaxSearchPageSize: () => 100 },
        workspacePolicy: createSessionWorkspacePolicy({
            roots: ["/repo"],
            homeDirectory: "/home/tester",
            stateRoot: "/home/tester/.satori",
        }),
        toolHandlers: {
            handleContinueSearch: (args: Record<string, unknown>, signal?: AbortSignal, policy?: SessionWorkspacePolicy) =>
                owner.continueOwned(args, undefined, signal, policy),
        },
    } as unknown as ToolContext;
    const cursor = `${handle}:0`;
    const first = await continueSearchTool.execute({ cursor }, ctx);
    assert.equal(first.isError, undefined);
    assert.equal(JSON.parse(first.content[0]!.text).continuation.cursor, `${handle}:1`);
    assert.deepEqual(await continueSearchTool.execute({ handle, expectedOffset: 0 }, ctx), first);
    const wrongPageSize = await continueSearchTool.execute({ cursor, limit: 2 }, ctx);
    assert.equal(JSON.parse(wrongPageSize.content[0]!.text).code, "SEARCH_RESULT_SET_CONFLICT");
});

test("continueOwned reauthorizes publication root before replay or admission and evicts revoked handles", async (t) => {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "satori-cursor-reauth-")));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const home = path.join(base, "home");
    const stateRoot = path.join(home, ".satori");
    const repoA = path.join(home, "repo", "webharness");
    const repoB = path.join(home, "repo", "gemini-autopilot");
    fs.mkdirSync(path.join(repoA, ".git"), { recursive: true });
    fs.mkdirSync(path.join(repoB, ".git"), { recursive: true });
    fs.mkdirSync(stateRoot, { recursive: true });

    const fixture = checkpointContinuationFixture();
    fixture.snapshot.canonicalRoot = repoB;
    (fixture.snapshot.publication.publication as { canonicalRoot: string }).canonicalRoot = repoB;

    const session = new SearchContinuationCoordinator();
    const owner = new SearchRequestCoordinator(fixture.collaborators, fixture.support, null, session);
    t.after(() => owner.releaseContinuationOwnership());

    const policy = createSessionWorkspacePolicy({
        roots: [repoA],
        homeDirectory: home,
        stateRoot,
        allowImplicitBroadContainerRoot: true,
    });
    const ctx = {
        capabilities: { getMaxFrozenSearchResults: () => 100, getMaxSearchPageSize: () => 100 },
        workspacePolicy: policy,
        toolHandlers: {
            handleContinueSearch: (args: Record<string, unknown>, signal?: AbortSignal, requestPolicy?: SessionWorkspacePolicy) =>
                owner.continueOwned(args, undefined, signal, requestPolicy),
        },
    } as unknown as ToolContext;

    const { handle } = requireStored(session.store(owner, {
        value: fixture.snapshot, nextOffset: 0, reservedReplayBytes: 32_000, nowMs: 0,
    }));

    // Automatic mode: page 0 succeeds and caches lastPage for offset 0.
    const page0 = await continueSearchTool.execute({ cursor: `${handle}:0` }, ctx);
    assert.equal(page0.isError, undefined);
    const checksAfterPage0 = fixture.state.admissionChecks;

    // Switch live to approved_only without repoB: BOTH same-offset replay (0) and next offset (1) must deny before admission.
    const policyPath = path.join(stateRoot, SATORI_WORKSPACE_POLICY_FILENAME);
    fs.writeFileSync(policyPath, JSON.stringify({
        version: SATORI_WORKSPACE_POLICY_VERSION,
        mode: "approved_only",
        approvedRoots: [repoA],
    }));

    const replayDenied = await continueSearchTool.execute({ cursor: `${handle}:0` }, ctx);
    assert.equal(replayDenied.isError, true);
    assert.equal(JSON.parse(replayDenied.content[0]!.text).code, "ROOT_NOT_AUTHORIZED");
    assert.equal(fixture.state.admissionChecks, checksAfterPage0);

    // Handle was evicted on denial, so even restoring automatic mode cannot resurrect it.
    fs.unlinkSync(policyPath);
    const evicted = await continueSearchTool.execute({ cursor: `${handle}:1` }, ctx);
    assert.equal(evicted.isError, true);
    assert.equal(JSON.parse(evicted.content[0]!.text).code, "SEARCH_RESULT_SET_NOT_FOUND");
});

test("continueOwned reauthorizes original subdirectory scope inside a containing publication", async (t) => {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "satori-cursor-subdir-")));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const home = path.join(base, "home");
    const stateRoot = path.join(home, ".satori");
    const monorepo = path.join(home, "repo", "monorepo");
    const pkgApp = path.join(monorepo, "packages", "app");
    const pkgOther = path.join(monorepo, "packages", "other");
    fs.mkdirSync(path.join(monorepo, ".git"), { recursive: true });
    fs.mkdirSync(pkgApp, { recursive: true });
    fs.mkdirSync(pkgOther, { recursive: true });
    fs.mkdirSync(stateRoot, { recursive: true });

    const policyPath = path.join(stateRoot, SATORI_WORKSPACE_POLICY_FILENAME);
    fs.writeFileSync(policyPath, JSON.stringify({
        version: SATORI_WORKSPACE_POLICY_VERSION,
        mode: "approved_only",
        approvedRoots: [pkgApp],
    }));

    const fixture = checkpointContinuationFixture();
    fixture.snapshot.canonicalRoot = monorepo;
    fixture.snapshot.authorizedScopePath = pkgApp;
    (fixture.snapshot.publication.publication as { canonicalRoot: string }).canonicalRoot = monorepo;

    const session = new SearchContinuationCoordinator();
    const owner = new SearchRequestCoordinator(fixture.collaborators, fixture.support, null, session);
    t.after(() => owner.releaseContinuationOwnership());

    const policy = createSessionWorkspacePolicy({
        roots: [pkgApp],
        homeDirectory: home,
        stateRoot,
        allowImplicitBroadContainerRoot: true,
    });
    const ctx = {
        capabilities: { getMaxFrozenSearchResults: () => 100, getMaxSearchPageSize: () => 100 },
        workspacePolicy: policy,
        toolHandlers: {
            handleContinueSearch: (args: Record<string, unknown>, signal?: AbortSignal, requestPolicy?: SessionWorkspacePolicy) =>
                owner.continueOwned(args, undefined, signal, requestPolicy),
        },
    } as unknown as ToolContext;

    const { handle } = requireStored(session.store(owner, {
        value: fixture.snapshot, nextOffset: 0, reservedReplayBytes: 32_000, nowMs: 0,
    }));

    // Package-only approval can page through results served by the containing monorepo publication.
    const page0 = await continueSearchTool.execute({ cursor: `${handle}:0` }, ctx);
    assert.equal(page0.isError, undefined, JSON.stringify(page0));
    const page1 = await continueSearchTool.execute({ cursor: `${handle}:1` }, ctx);
    assert.equal(page1.isError, undefined, JSON.stringify(page1));

    // Revoking pkgApp denies and evicts the cursor immediately.
    fs.writeFileSync(policyPath, JSON.stringify({
        version: SATORI_WORKSPACE_POLICY_VERSION,
        mode: "approved_only",
        approvedRoots: [pkgOther],
    }));
    const revoked = await continueSearchTool.execute({ cursor: `${handle}:2` }, ctx);
    assert.equal(revoked.isError, true);
    assert.equal(JSON.parse(revoked.content[0]!.text).code, "ROOT_NOT_AUTHORIZED");

    // Conversely, a cursor created for the whole monorepo is denied when approval narrows to pkgApp.
    fs.writeFileSync(policyPath, JSON.stringify({
        version: SATORI_WORKSPACE_POLICY_VERSION,
        mode: "approved_only",
        approvedRoots: [pkgApp],
    }));
    const wholeRepoSnapshot = {
        ...fixture.snapshot,
        authorizedScopePath: monorepo,
    };
    const { handle: wholeHandle } = requireStored(session.store(owner, {
        value: wholeRepoSnapshot, nextOffset: 0, reservedReplayBytes: 32_000, nowMs: 0,
    }));
    const narrowedDenied = await continueSearchTool.execute({ cursor: `${wholeHandle}:0` }, ctx);
    assert.equal(narrowedDenied.isError, true);
    assert.equal(JSON.parse(narrowedDenied.content[0]!.text).code, "ROOT_NOT_AUTHORIZED");
});
