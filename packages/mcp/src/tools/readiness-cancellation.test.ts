import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { PublicationLease, PublicationRef } from "@satori-code/core";
import { ToolHandlers } from "../core/handlers.js";
import { NavigationHandlers } from "../core/navigation-handlers.js";
import { createSessionWorkspacePolicy } from "../core/session-workspace-policy.js";
import {
    TrackedRootReadiness,
    type TrackedRootReadinessHost,
} from "../core/tracked-root-readiness.js";
import type { ToolContext } from "./types.js";
import { detectChangesTool } from "./detect_changes.js";

// Integration coverage for readiness-signal forwarding: an aborted navigation
// waiter must abandon only its own wait on the shared readiness flight (no
// Publication lease, no second proof evaluation), while a concurrent waiter
// on the same flight still completes. The flight is parked deterministically
// inside validateCompletionProof until the test releases it.

function publication(root: string): PublicationRef {
    return {
        id: 'publication-1',
        publication: {
            version: 2,
            packageOwnership: false,
            id: 'publication-1',
            canonicalRoot: root,
            createdAt: '2026-09-22T00:00:00.000Z',
            status: 'complete',
            policy: {
                profile: 'default',
                customExtensions: [],
                customIgnorePatterns: [],
                fileBasedIgnorePatterns: [],
                supportedExtensions: ['.ts'],
                effectiveIgnorePatterns: [],
                policyHash: 'policy',
                controlSignature: 'control',
            },
            format: {
                indexFormatVersion: 'hybrid_v3',
                embeddingIdentity: 'fixture',
                relationshipVersion: 'relationship_v3',
            },
            vector: {
                collectionName: 'collection-1',
                indexedFiles: 1,
                totalChunks: 1,
            },
            navigation: { relativeRoot: 'navigation' },
        },
    };
}

const flushTurns = async (turns = 2): Promise<void> => {
    for (let turn = 0; turn < turns; turn += 1) {
        await new Promise<void>((resolve) => { setImmediate(resolve); });
    }
};

// 'pending' unless the promise settles within a bounded number of event-loop
// turns: a signal-dropping implementation fails fast instead of hanging.
const settledWithinTurns = async (promise: Promise<unknown>, turns = 20): Promise<string> => Promise.race([
    promise.then(
        () => 'settled',
        (error: unknown) => `rejected:${error instanceof Error ? error.name : String(error)}`,
    ),
    (async () => {
        await flushTurns(turns);
        return 'pending';
    })(),
]);

const waitUntil = async (predicate: () => boolean, timeoutMs = 5000): Promise<boolean> => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
        if (Date.now() >= deadline) return false;
        await new Promise((resolve) => { setTimeout(resolve, 5); });
    }
    return true;
};

function createHarness(root: string) {
    let proofCalls = 0;
    let releaseProof!: () => void;
    const proofBlocked = new Promise<void>((resolve) => { releaseProof = resolve; });
    const readinessHost = {
        isPathWithinCodebase: (targetPath: string, rootPath: string) => targetPath === rootPath,
        listTrackedRoots: () => [{ path: root, info: { status: 'indexed' as const } }],
        validateCompletionProof: async () => {
            proofCalls += 1;
            await proofBlocked;
            return {
                outcome: 'valid' as const,
                publication: publication(root),
                navigationStatus: 'valid' as const,
            };
        },
        probeLocalSearchCollectionState: async () => ({ state: 'ready' as const, collectionName: 'collection-1' }),
    } as unknown as TrackedRootReadinessHost;
    const trackedRootReadiness = new TrackedRootReadiness(readinessHost);

    const counts = { leases: 0, releases: 0, seeds: 0 };
    const lease = {
        ...publication(root),
        release: () => { counts.releases += 1; },
    } as unknown as PublicationLease;
    const acquirePublicationLease = (): PublicationLease => {
        counts.leases += 1;
        return lease;
    };

    // Real ToolHandlers readiness methods over the real TrackedRootReadiness
    // flight; only the prepared-read cache, freshness seam, and mutation
    // runtime are stubbed because this test targets the flight wait itself.
    const toolHandlers = Object.assign(Object.create(ToolHandlers.prototype), {
        trackedRootReadiness,
        preparedReadCacheOwner: {
            getCachedPreparedRead: async () => ({ status: 'miss', reason: 'cache_miss' }),
            seedPreparedRead: () => { counts.seeds += 1; },
        },
        syncManager: {
            assessReadFreshness: async () => ({
                mode: 'read_only',
                checkedAt: new Date().toISOString(),
                thresholdMs: 0,
            }),
        },
        mutationRuntime: { getActiveMutation: () => null },
        getIndexingOperationForReadiness: () => undefined,
        now: () => Date.now(),
        resolveIndexedRoot: () => root,
        getReadFileMaxBytes: () => 1024 * 1024,
        acquirePublicationLease,
        isPublicationLeaseAdmitted: async () => true,
    }) as ToolHandlers;

    const navigationHandlers = new NavigationHandlers({
        prepareNavigationRead: (absolutePath: string, signal?: AbortSignal) =>
            (toolHandlers as any).prepareNavigationRead(absolutePath, signal),
        acquirePublicationLease,
        isPublicationAdmitted: async () => true,
        getPublicationNavigationAddress: () => ({ publicationId: lease.id, navigationRoot: root }),
        getPublicationNavigationStatus: async () => 'valid' as const,
        tracePath: async () => ({ status: 'ok', path: null, warnings: [], coverage: {} }),
        stringifyToolJson: JSON.stringify,
        normalizeRelativeFilePath: (file: string) => file,
        getOutlineStatusForLanguage: () => 'ok',
        loadPreparedNavigationSymbolsByFile: async () => ({ status: 'missing', reason: 'fixture_missing_registry' }),
        buildRequiresReindexFileOutlinePayload: (_root: string, _args: unknown, message?: string) => ({
            status: 'not_ready', message,
        }),
        toolResponseBuilders: {
            buildInvalidFileOutlineRequestPayload: () => ({ status: 'error', outline: null, hasMore: false }),
            buildNotIndexedFileOutlinePayload: () => ({ status: 'not_indexed', outline: null, hasMore: false }),
            buildNotReadyFileOutlinePayload: () => ({ status: 'not_ready', outline: null, hasMore: false }),
        },
    } as never);
    (toolHandlers as any).navigationHandlers = navigationHandlers;

    return {
        counts,
        lease,
        navigationHandlers,
        toolHandlers,
        proofCalls: () => proofCalls,
        releaseProof: () => { releaseProof(); },
    };
}

const traceArgs = (root: string) => ({
    path: root,
    sourceSymbolId: 'source',
    targetSymbolId: 'target',
    relationshipKinds: ['CALLS'],
    maxDepth: 1,
    maxVisitedNodes: 10,
    maxTraversedEdges: 10,
});

test('aborting one trace_path waiter abandons only its readiness wait; the shared flight serves the survivor and the aborted waiter never leases', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-readiness-cancel-trace-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const harness = createHarness(root);

    const controller = new AbortController();
    const abortedTrace = harness.navigationHandlers.handleTracePath(traceArgs(root), controller.signal);
    void abortedTrace.catch(() => undefined);
    const survivingTrace = harness.navigationHandlers.handleTracePath(traceArgs(root), undefined);

    assert.equal(await waitUntil(() => harness.proofCalls() === 1), true, 'both waiters must join the blocked readiness flight');
    await flushTurns(3);
    assert.equal(harness.proofCalls(), 1);

    controller.abort();
    const abortedOutcomePromise = settledWithinTurns(abortedTrace);
    const survivingOutcomePromise = settledWithinTurns(survivingTrace, 5);
    const abortedOutcome = await abortedOutcomePromise;
    const survivingOutcome = await survivingOutcomePromise;
    harness.releaseProof();
    const surviving = await survivingTrace;
    await abortedTrace.catch(() => undefined);

    assert.equal(abortedOutcome, 'rejected:AbortError');
    assert.equal(survivingOutcome, 'pending');
    assert.equal(harness.proofCalls(), 1);
    assert.equal(harness.counts.leases, 1, 'only the surviving waiter may acquire a Publication lease');
    assert.equal(harness.counts.releases, 1);
    const payload = JSON.parse(surviving.content[0].text);
    assert.equal(payload.status, 'ok');
    assert.equal(payload.found, false);
    assert.equal(payload.publicationId, 'publication-1');
});

test('aborting detect_changes abandons its outline readiness wait while a concurrent waiter still completes on the same flight', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-readiness-cancel-detect-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
    git('init', '-q');
    git('config', 'user.email', 'fixture@example.invalid');
    git('config', 'user.name', 'Fixture');
    fs.writeFileSync(path.join(root, 'seed.ts'), 'export function target() {\n  return 1;\n}\n');
    git('add', '.');
    git('commit', '-qm', 'base');
    fs.writeFileSync(path.join(root, 'seed.ts'), 'export function target() {\n  return 2;\n}\n');

    const harness = createHarness(root);
    const workspacePolicy = createSessionWorkspacePolicy({
        roots: [root],
        homeDirectory: os.homedir(),
        stateRoot: path.join(root, 'state'),
    });

    const controller = new AbortController();
    const ctx = {
        workspacePolicy,
        toolHandlers: harness.toolHandlers,
        requestSignal: controller.signal,
        capabilities: { getConfig: () => ({ executionProfile: 'local-only' }) },
    } as unknown as ToolContext;
    const detectPromise = detectChangesTool.execute(
        { path: root, baseRef: 'HEAD', depth: 1, limit: 10 },
        ctx,
    );
    void detectPromise.catch(() => undefined);
    // The survivor is started only after the detect_changes outline stage is
    // provably parked in the flight (proofCalls can only come from that
    // outline at this point), so the abort below lands while the outline
    // itself is waiting on readiness — not during detect_changes' earlier
    // git-diff phase, whose own signal checks would mask a dropped outline
    // signal. The survivor then joins the same blocked flight.
    assert.equal(await waitUntil(() => harness.proofCalls() === 1), true, 'detect_changes outline must enter the blocked readiness flight');
    const survivingTrace = harness.navigationHandlers.handleTracePath(traceArgs(root), undefined);
    await flushTurns(3);
    assert.equal(harness.proofCalls(), 1);

    controller.abort();
    const detectOutcomePromise = settledWithinTurns(detectPromise, 30);
    const survivingOutcomePromise = settledWithinTurns(survivingTrace, 5);
    const detectOutcome = await detectOutcomePromise;
    const survivingOutcome = await survivingOutcomePromise;
    harness.releaseProof();
    const surviving = await survivingTrace;
    const detectResponse = await detectPromise;

    assert.equal(detectOutcome, 'settled', 'detect_changes must settle promptly on abort instead of waiting for the flight');
    assert.equal(survivingOutcome, 'pending');
    assert.equal(detectResponse.isError, true);
    const detectPayload = JSON.parse(detectResponse.content[0].text);
    assert.equal(detectPayload.status, 'error');
    assert.match(detectPayload.message, /abort/i);
    assert.equal(harness.proofCalls(), 1);
    assert.equal(harness.counts.leases, 1, 'the aborted detect_changes outline must not acquire a Publication lease');
    assert.equal(harness.counts.releases, 1);
    assert.equal(JSON.parse(surviving.content[0].text).status, 'ok');
});
