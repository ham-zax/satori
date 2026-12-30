import assert from "node:assert/strict";
import os from "node:os";
import test from "node:test";
import { ManageMaintenanceHandlers } from "./manage-maintenance-handlers.js";
import { TrackedRootReadiness } from "./tracked-root-readiness.js";
import { ToolResponseBuilders } from "./tool-response-builders.js";

function response(
    action: string,
    path: string,
    status: string,
    message: string,
    options: Record<string, unknown> = {},
) {
    return {
        content: [{
            type: "text" as const,
            text: JSON.stringify({ action, path, status, message, ...options }),
        }],
    };
}

test("status distinguishes readable indexes from source parity while sync remains pending", async () => {
    for (const state of ["verified", "unverified", "changed", "index_snapshot", "partial"] as const) {
        const root = os.tmpdir();
        const sourceFreshness = { state, reason: state === "unverified" ? "sync_active" : "test" };
        const operation = state === "unverified" ? {
            id: "sync-op", action: "sync", canonicalRoot: root, generation: 2,
            acceptedAt: new Date(0).toISOString(), phase: "preflight", progress: 0,
            pid: 100, executorPid: 200, executorProcessGroupId: 200,
        } : undefined;
        const builders = new ToolResponseBuilders({} as never);
        const handler = new ManageMaintenanceHandlers({
            mutationRuntime: { getActiveMutation: () => operation, getOperation: () => operation },
            prepareStatusTrackedRootRead: async () => ({
                state: "ready", root: { path: root }, navigationStatus: "valid",
                publication: {
                    id: "published-1",
                    publication: {
                        status: state === "partial" ? "partial" : "complete",
                        createdAt: new Date(0).toISOString(),
                        vector: { indexedFiles: 1, totalChunks: 2, collectionName: "collection" },
                        policy: { policyHash: "policy" },
                    },
                },
            }),
            context: { inspectSourceFreshnessCheckpoint: async () => ({ status: "valid" }) },
            syncManager: { assessReadFreshness: async () => ({ sourceFreshness }) },
            acquirePublicationLease: () => undefined,
            readPublicationSymbolRegistry: async () => undefined,
            buildSyncHint: () => ({ tool: "manage_index", args: { action: "sync", path: root } }),
            manageResponse: (...args: Parameters<ToolResponseBuilders["buildManageResponseEnvelope"]>) => ({
                content: [{ type: "text", text: JSON.stringify(builders.buildManageResponseEnvelope(...args)) }],
            }),
        } as never);
        const result = await handler.handleGetIndexingStatus({ path: root });
        const payload = JSON.parse(result.content[0]?.text ?? "{}");
        assert.equal(payload.status, "ok", payload.humanText);
        if (state === "partial") {
            assert.match(payload.message, /partially indexed/);
            assert.match(payload.humanText, /Search may return incomplete results/);
        } else {
            assert.match(payload.message, /complete readable index/);
            assert.ok(payload.message.includes(`source parity: ${state}`));
            assert.deepEqual(payload.sourceFreshness, sourceFreshness);
        }
        if (state === "unverified") {
            assert.ok(!(payload.warnings ?? []).includes("SOURCE_FRESHNESS_UNVERIFIED"));
            assert.equal(payload.pendingSync.operationId, "sync-op");
            assert.match(payload.humanText, /Current source parity is unverified/);
        }
        if (state === "changed") {
            assert.ok(payload.warnings.includes("SOURCE_CHANGES_PENDING"));
        }
        if (state === "index_snapshot") {
            assert.ok(payload.warnings.includes("SOURCE_SERVED_FROM_INDEX_SNAPSHOT"));
        }
    }
});

test("status releases its lease when the request aborts during publication admission", async () => {
    const root = os.tmpdir();
    const controller = new AbortController();
    const reason = new Error("request disconnected");
    let markAdmissionStarted!: () => void;
    const admissionStarted = new Promise<void>((resolve) => { markAdmissionStarted = resolve; });
    let settleAdmission!: (admitted: boolean) => void;
    const finishAdmission = new Promise<boolean>((resolve) => { settleAdmission = resolve; });
    let releases = 0;
    let openedNavigation = false;
    const handler = new ManageMaintenanceHandlers({
        mutationRuntime: { getActiveMutation: () => undefined, getOperation: () => undefined },
        prepareStatusTrackedRootRead: async () => ({
            state: "ready", root: { path: root }, navigationStatus: "valid",
            publication: {
                id: "published-1",
                publication: {
                    status: "partial", createdAt: new Date(0).toISOString(),
                    vector: { indexedFiles: 1, totalChunks: 2, collectionName: "collection" },
                    policy: { policyHash: "policy" },
                },
            },
        }),
        acquirePublicationLease: () => ({ id: "published-1", release: () => { releases += 1; } }),
        isPublicationAdmitted: async () => {
            markAdmissionStarted();
            return finishAdmission;
        },
        getPublicationNavigationAddress: () => { openedNavigation = true; return null; },
        manageResponse: response,
    } as never);

    const result = handler.handleGetIndexingStatus({ path: root }, false, controller.signal);
    const rejected = assert.rejects(result, (error) => error === reason);
    await Promise.race([admissionStarted, result]);
    controller.abort(reason);
    settleAdmission(true);
    await rejected;
    assert.equal(releases, 1);
    assert.equal(openedNavigation, false);
});

test("cancel accepts a supervised reindex executor and never force-unlocks", async () => {
    const cancellations: Array<{ operationId: string; reason?: string }> = [];
    const activeMutation = {
        id: "op-reindex",
        action: "reindex",
        canonicalRoot: "/repo",
        generation: 3,
        pid: 100,
        acceptedAt: new Date(0).toISOString(),
        executorPid: 200,
        executorProcessGroupId: 200,
    };
    const handler = new ManageMaintenanceHandlers({
        mutationRuntime: {
            getActiveMutation: () => activeMutation,
            requestCancellation: (operationId: string, reason?: string) => {
                cancellations.push({ operationId, reason });
                return true;
            },
            getOperation: () => ({
                id: activeMutation.id,
                action: activeMutation.action,
                canonicalRoot: activeMutation.canonicalRoot,
                generation: activeMutation.generation,
                acceptedAt: activeMutation.acceptedAt,
                phase: "cancelling",
                updatedAt: activeMutation.acceptedAt,
                heartbeatAt: activeMutation.acceptedAt,
                progressAt: activeMutation.acceptedAt,
            }),
        },
        manageResponse: response,
        buildStatusHint: () => ({ tool: "manage_index", args: { action: "status", path: "/repo" } }),
    } as never);

    const result = await handler.handleCancelOperation({
        path: "/repo",
        operationId: activeMutation.id,
    });
    const payload = JSON.parse(result.content[0]?.text ?? "{}");

    assert.deepEqual(cancellations, [{
        operationId: activeMutation.id,
        reason: "requested_by_manage_index",
    }]);
    assert.equal(payload.status, "ok");
    assert.match(payload.message, /reindex operation/);
    assert.match(payload.message, /lease remains held/i);
    assert.equal("pendingSync" in payload, false);
});

test("status retains the failed sync and the actual automatic trigger during a rebuild", async () => {
    const root = os.tmpdir();
    const at = new Date(0).toISOString();
    const operation = {
        id: "repair", action: "reindex", trigger: "automatic", canonicalRoot: root, generation: 3,
        acceptedAt: at, updatedAt: at, phase: "vector", progress: 90, pid: 100,
        lastSyncFailure: { at, error: "invalid policy hash" },
        lastAutomaticReindex: { at, reason: "runtime_policy_incompatible" },
    };
    const builders = new ToolResponseBuilders({} as never);
    const handler = new ManageMaintenanceHandlers({
        mutationRuntime: { getActiveMutation: () => operation, getOperation: () => operation },
        prepareStatusTrackedRootRead: async () => ({ state: "indexing", codebasePath: root, operation }),
        buildIndexingMetadata: () => ({ autoIndexing: true, progressPct: 90 }),
        buildStatusHint: () => ({}),
        getManageRetryAfterMs: () => 1000,
        manageResponse: (...args: Parameters<ToolResponseBuilders["buildManageResponseEnvelope"]>) => ({
            content: [{ type: "text", text: JSON.stringify(builders.buildManageResponseEnvelope(...args)) }],
        }),
    } as never);
    const status = await handler.handleGetIndexingStatus({ path: root, detail: "summary" });
    const payload = JSON.parse(status.content[0]!.text);
    assert.equal(payload.status, "not_ready");
    assert.equal(payload.operation.lastAutomaticReindex.reason, "runtime_policy_incompatible");
    assert.match(payload.humanText, /90\.0%/);
    assert.match(payload.humanText, /Last sync failure .*invalid policy hash/);
    assert.match(payload.humanText, /Last automatic reindex .*runtime_policy_incompatible/);
});

test("status diagnostics detail exposes actionable watcher failure and sync retry hints", async () => {
    const root = os.tmpdir();
    const builders = new ToolResponseBuilders({} as never);
    const handler = new ManageMaintenanceHandlers({
        mutationRuntime: { getActiveMutation: () => undefined, getOperation: () => undefined },
        prepareStatusTrackedRootRead: async () => ({
            state: "ready", root: { path: root }, navigationStatus: "valid",
            publication: {
                id: "published-1",
                publication: {
                    status: "complete",
                    createdAt: new Date(0).toISOString(),
                    vector: { indexedFiles: 10, totalChunks: 20, collectionName: "collection" },
                    policy: { policyHash: "policy" },
                },
            },
        }),
        context: { inspectSourceFreshnessCheckpoint: async () => ({ status: "valid" }) },
        syncManager: {
            assessReadFreshness: async () => ({ sourceFreshness: { state: "unverified", reason: "watcher_failed" } }),
            getPreparedReadDiagnostics: () => ({
                configured: true,
                managerStarted: true,
                rootRegistered: true,
                watcherActive: false,
                lifecycleState: "failed",
                lastErrorCode: "EWATCH_MANIFEST_CAPACITY",
                lastErrorMessage: "manifest capacity exceeded",
                failedAt: "2026-12-22T00:00:00.000Z",
                nextRetryAt: "2026-12-22T00:00:30.000Z",
                retryAttempts: 2,
                activeWatchedCount: 16,
                maxWatchedCount: 16,
                checkpointStatus: "valid",
            }),
            getBackgroundSyncRetryDiagnostics: () => ({
                reason: "source_observation_changed",
                attempts: 1,
                nextRetryAt: "2026-12-22T00:00:05.000Z",
            }),
        },
        acquirePublicationLease: () => undefined,
        readPublicationSymbolRegistry: async () => undefined,
        buildSyncHint: () => ({ tool: "manage_index", args: { action: "sync", path: root } }),
        buildCompatibilityStatusLines: () => "",
        manageResponse: (...args: Parameters<ToolResponseBuilders["buildManageResponseEnvelope"]>) => ({
            content: [{ type: "text", text: JSON.stringify(builders.buildManageResponseEnvelope(...args)) }],
        }),
    } as never);

    const summary = JSON.parse((await handler.handleGetIndexingStatus({ path: root, detail: "summary" })).content[0]?.text ?? "{}");
    assert.equal(summary.hints.watcher, undefined);
    assert.equal(summary.hints.syncRetry, undefined);

    const diag = JSON.parse((await handler.handleGetIndexingStatus({ path: root, detail: "diagnostics" })).content[0]?.text ?? "{}");
    assert.equal(diag.hints.watcher.lastErrorCode, "EWATCH_MANIFEST_CAPACITY");
    assert.equal(diag.hints.watcher.lastErrorMessage, "manifest capacity exceeded");
    assert.equal(diag.hints.watcher.retryAttempts, 2);
    assert.equal(diag.hints.syncRetry.reason, "source_observation_changed");
    assert.match(diag.humanText, /EWATCH_MANIFEST_CAPACITY/);
    assert.match(diag.humanText, /source_observation_changed/);
});

test("cancel refuses a create mutation that has no bound supervised executor", async () => {
    let cancellationRequested = false;
    const activeMutation = {
        id: "op-create",
        action: "create",
        canonicalRoot: "/repo",
        generation: 4,
        pid: 100,
        acceptedAt: new Date(0).toISOString(),
    };
    const handler = new ManageMaintenanceHandlers({
        mutationRuntime: {
            getActiveMutation: () => activeMutation,
            requestCancellation: () => {
                cancellationRequested = true;
                return true;
            },
        },
        manageResponse: response,
        buildStatusHint: () => ({ tool: "manage_index", args: { action: "status", path: "/repo" } }),
    } as never);

    const result = await handler.handleCancelOperation({
        path: "/repo",
        operationId: activeMutation.id,
    });
    const payload = JSON.parse(result.content[0]?.text ?? "{}");

    assert.equal(cancellationRequested, false);
    assert.equal(payload.status, "blocked");
    assert.equal(payload.reason, "operation_not_cancellable");
    assert.match(payload.message, /No force-unlock was attempted/);
});

test("status after a failed create reports the failure instead of telling the caller to create", async () => {
    const root = os.tmpdir();
    const failedOperation = {
        id: "op-create",
        action: "create",
        canonicalRoot: root,
        generation: 1,
        acceptedAt: new Date(0).toISOString(),
        phase: "failed",
        updatedAt: new Date(1).toISOString(),
        error: "boom",
    };
    const readiness = new TrackedRootReadiness({
        isPathWithinCodebase: () => false,
        listTrackedRoots: () => [],
        getFailedIndexOperation: () => ({ error: failedOperation.error, updatedAt: failedOperation.updatedAt }),
    } as never);
    const handler = new ManageMaintenanceHandlers({
        mutationRuntime: {
            getOperation: () => failedOperation,
            getActiveMutation: () => undefined,
        },
        prepareStatusTrackedRootRead: (absolutePath: string) => readiness.prepareTrackedRootForRead(absolutePath),
        manageResponse: response,
        buildCompatibilityStatusLines: () => "",
        buildCreateHint: (path: string) => ({ tool: "manage_index", args: { action: "create", path } }),
    } as never);

    const result = await handler.handleGetIndexingStatus({ path: root });
    const payload = JSON.parse(result.content[0]?.text ?? "{}");

    assert.equal(payload.status, "error");
    assert.match(payload.message, /indexing failed/);
    assert.match(payload.message, /boom/);
    assert.equal(payload.hints?.create, undefined);
    assert.doesNotMatch(JSON.stringify(payload), /is not indexed/);
});

test("status rereads when the operation turns terminal during the read", async () => {
    const root = os.tmpdir();
    const syncOperation = (phase: string) => ({
        id: "sync-op", action: "sync", canonicalRoot: root, generation: 2,
        acceptedAt: new Date(0).toISOString(), phase, progress: phase === "completed" ? 100 : 50,
    });
    let operation = syncOperation("writing");
    let indexedFiles = 1;
    let sourceFreshness = { state: "unverified", reason: "watcher_event_pending" };
    const builders = new ToolResponseBuilders({} as never);
    const handler = new ManageMaintenanceHandlers({
        mutationRuntime: { getActiveMutation: () => undefined, getOperation: () => operation },
        prepareStatusTrackedRootRead: async () => ({
            state: "ready", root: { path: root }, navigationStatus: "valid",
            publication: {
                id: `published-${indexedFiles}`,
                publication: {
                    status: "complete",
                    createdAt: new Date(0).toISOString(),
                    vector: { indexedFiles, totalChunks: 2, collectionName: "collection" },
                    policy: { policyHash: "policy" },
                },
            },
        }),
        context: { inspectSourceFreshnessCheckpoint: async () => ({ status: "valid" }) },
        syncManager: {
            assessReadFreshness: async () => {
                const observed = sourceFreshness;
                // The sync activates its Publication, covers the watcher event and
                // completes after this read observed the older state.
                if (operation.phase !== "completed") {
                    indexedFiles = 2;
                    sourceFreshness = { state: "verified", reason: "watcher_continuity" };
                    operation = syncOperation("completed");
                }
                return { sourceFreshness: observed };
            },
        },
        acquirePublicationLease: () => undefined,
        readPublicationSymbolRegistry: async () => undefined,
        buildSyncHint: () => ({ tool: "manage_index", args: { action: "sync", path: root } }),
        manageResponse: (...args: Parameters<ToolResponseBuilders["buildManageResponseEnvelope"]>) => ({
            content: [{ type: "text", text: JSON.stringify(builders.buildManageResponseEnvelope(...args)) }],
        }),
    } as never);
    const payload = JSON.parse((await handler.handleGetIndexingStatus({ path: root })).content[0]?.text ?? "{}");
    assert.equal(payload.operation.phase, "completed");
    assert.equal(payload.publication.publicationId, "published-2");
    assert.deepEqual(payload.sourceFreshness, { state: "verified", reason: "watcher_continuity" });
});

test("status reports search-only coverage separately from claimed-language gaps", async () => {
    const root = os.tmpdir();
    const navigationRoot = `${root}/pub-1`;
    const builders = new ToolResponseBuilders({} as never);
    const handler = new ManageMaintenanceHandlers({
        mutationRuntime: { getActiveMutation: () => undefined, getOperation: () => undefined },
        prepareStatusTrackedRootRead: async () => ({
            state: "ready", root: { path: root }, navigationStatus: "valid",
            publication: {
                id: "pub-1",
                publication: {
                    status: "complete",
                    createdAt: new Date(0).toISOString(),
                    vector: { indexedFiles: 6, totalChunks: 6, collectionName: "collection" },
                    policy: { policyHash: "policy" },
                },
            },
        }),
        context: { inspectSourceFreshnessCheckpoint: async () => ({ status: "valid" }) },
        syncManager: {
            assessReadFreshness: async () => ({ sourceFreshness: { state: "verified", reason: "watcher_continuity" } }),
        },
        acquirePublicationLease: () => ({ id: "pub-1", release: () => {} }),
        isPublicationAdmitted: async () => true,
        getPublicationNavigationAddress: () => ({ publicationId: "pub-1", navigationRoot }),
        readPublicationSymbolRegistry: async () => ({
            status: "ok",
            registry: {
                manifest: {
                    files: [
                        { path: "src/complete.ts", language: "typescript", structuralStatus: "complete" },
                        { path: "src/recovered.ts", language: "typescript", structuralStatus: "recovered", structuralReason: "syntax_error" },
                        { path: "src/gap.ts", language: "typescript", definitionStatus: "structural_unavailable" },
                        { path: "docs/guide.md", language: "markdown", structuralStatus: "unsupported", structuralReason: "unsupported_language" },
                        { path: "src/main.blade.php", language: "blade", structuralStatus: "unsupported", structuralReason: "unsupported_language" },
                        { path: "src/legacy.py", language: "python" },
                    ],
                },
                symbols: [],
            },
        } as never),
        buildSyncHint: () => ({ tool: "manage_index", args: { action: "sync", path: root } }),
        buildCompatibilityStatusLines: () => "",
        manageResponse: (...args: Parameters<ToolResponseBuilders["buildManageResponseEnvelope"]>) => ({
            content: [{ type: "text", text: JSON.stringify(builders.buildManageResponseEnvelope(...args)) }],
        }),
    } as never);
    const result = await handler.handleGetIndexingStatus({ path: root, detail: "full" });
    const payload = JSON.parse(result.content[0]?.text ?? "{}");

    // Text-only files are expected coverage, so they are counted apart from failures.
    assert.deepEqual(payload.symbolQuality.structuralAnalysis, {
        completeFiles: 1, recoveredFiles: 1, searchOnlyFiles: 2, unknownFiles: 2,
        reasons: [{ reason: "syntax_error", files: 1 }],
    });
    assert.match(payload.humanText, /2 published files are search-only/);
    assert.doesNotMatch(payload.humanText, /unsupported/);

    // The absent structural capability stays disclosed through the language evidence.
    const blade = payload.languageCapabilities.languages.find((entry: { language: string }) => entry.language === "blade");
    assert.equal(blade.declaredClaim, "search_only");

    // Only a language that claims structural support produces a coverage gap.
    assert.equal(payload.structuralCoverage.status, "degraded");
    assert.equal(payload.structuralCoverage.eligibleFileCount, 4);
    assert.equal(payload.structuralCoverage.gapFileCount, 1);
    assert.deepEqual(payload.structuralCoverage.gaps, [
        { path: "src/gap.ts", language: "typescript", reason: "structural_evidence_unavailable" },
    ]);
});

test("status derives quality and capabilities from the manifest-only light read without touching full registry reads", async () => {
    const root = os.tmpdir();
    const navigationRoot = `${root}/pub-1`;
    const enrichedFiles = [
        { path: "src/a.ts", hash: "ha", language: "typescript", symbolCount: 3, nonFileSymbolCount: 2, definitionStatus: "definitions_present", structuralStatus: "complete" },
        { path: "src/b.ts", hash: "hb", language: "typescript", symbolCount: 1, nonFileSymbolCount: 0, definitionStatus: "definitions_present", structuralStatus: "complete" },
        { path: "src/gap.ts", hash: "hg", language: "typescript", symbolCount: 1, nonFileSymbolCount: 0, definitionStatus: "structural_unavailable", structuralStatus: "recovered", structuralReason: "syntax_error" },
        { path: "docs/guide.md", hash: "hd", language: "markdown", symbolCount: 1, nonFileSymbolCount: 0, definitionStatus: "definition_free", structuralStatus: "unsupported", structuralReason: "unsupported_language" },
    ];
    const legacyFiles = enrichedFiles.map(({ nonFileSymbolCount: _dropped, ...file }) => file);
    const legacySymbols = [
        { file: "src/a.ts", kind: "file", language: "typescript" },
        { file: "src/a.ts", kind: "function", language: "typescript" },
        { file: "src/a.ts", kind: "function", language: "typescript" },
        { file: "src/b.ts", kind: "file", language: "typescript" },
        { file: "src/gap.ts", kind: "file", language: "typescript" },
        { file: "docs/guide.md", kind: "file", language: "markdown" },
    ];
    const lightManifest = {
        status: "ok",
        publicationId: "pub-1",
        rootPath: navigationRoot,
        manifestHash: "symbol-hash",
        manifest: { files: enrichedFiles },
        hasNonFileSymbolCounts: true,
        relationshipManifestHash: "relationship-hash",
        relationshipManifest: { providerCoverage: [] },
    };

    const runStatus = async (mode: "light" | "legacy") => {
        const calls = { fullRegistry: 0, relationshipManifest: 0, lightManifest: 0 };
        const builders = new ToolResponseBuilders({} as never);
        const handler = new ManageMaintenanceHandlers({
            mutationRuntime: { getActiveMutation: () => undefined, getOperation: () => undefined },
            prepareStatusTrackedRootRead: async () => ({
                state: "ready", root: { path: root }, navigationStatus: "valid",
                publication: {
                    id: "pub-1",
                    publication: {
                        status: "complete",
                        createdAt: new Date(0).toISOString(),
                        vector: { indexedFiles: 4, totalChunks: 4, collectionName: "collection" },
                        policy: { policyHash: "policy" },
                    },
                },
            }),
            context: {
                inspectSourceFreshnessCheckpoint: async () => ({ status: "valid" }),
                readPublicationSymbolRegistryManifest: async () => {
                    calls.lightManifest += 1;
                    return mode === "light"
                        ? lightManifest
                        : { ...lightManifest, manifest: { files: legacyFiles }, hasNonFileSymbolCounts: false };
                },
            },
            syncManager: {
                assessReadFreshness: async () => ({ sourceFreshness: { state: "verified", reason: "watcher_continuity" } }),
            },
            acquirePublicationLease: () => ({ id: "pub-1", release: () => {} }),
            isPublicationAdmitted: async () => true,
            getPublicationNavigationAddress: () => ({ publicationId: "pub-1", navigationRoot }),
            readPublicationSymbolRegistry: async () => {
                calls.fullRegistry += 1;
                return {
                    status: "ok",
                    publicationId: "pub-1",
                    rootPath: navigationRoot,
                    manifestHash: "symbol-hash",
                    registry: { manifest: { files: legacyFiles }, symbols: legacySymbols },
                    warnings: [],
                };
            },
            readPublicationRelationshipManifest: async () => {
                calls.relationshipManifest += 1;
                return { status: "ok", manifest: { providerCoverage: [] } };
            },
            buildSyncHint: () => ({ tool: "manage_index", args: { action: "sync", path: root } }),
            buildCompatibilityStatusLines: () => "",
            manageResponse: (...args: Parameters<ToolResponseBuilders["buildManageResponseEnvelope"]>) => ({
                content: [{ type: "text", text: JSON.stringify(builders.buildManageResponseEnvelope(...args)) }],
            }),
        } as never);
        const result = await handler.handleGetIndexingStatus({ path: root, detail: "full" });
        return { payload: JSON.parse(result.content[0]?.text ?? "{}"), calls };
    };

    const lightRun = await runStatus("light");
    assert.equal(lightRun.calls.lightManifest, 1);
    assert.equal(lightRun.calls.fullRegistry, 0, "light status must not read the full symbol registry");
    assert.equal(lightRun.calls.relationshipManifest, 0, "light status must not re-read the relationship manifest");
    assert.equal(lightRun.payload.symbolQuality.status, "mixed");
    assert.equal(lightRun.payload.symbolQuality.nonFileSymbolCount, 2);
    assert.equal(lightRun.payload.symbolQuality.evidenceAvailability, "ready");
    assert.equal(lightRun.payload.structuralCoverage.gapFileCount, 1);

    const legacyRun = await runStatus("legacy");
    assert.equal(legacyRun.calls.fullRegistry, 1, "legacy publications fall back to the full registry read");
    assert.deepEqual(legacyRun.payload, lightRun.payload);
});
