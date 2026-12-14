import test from "node:test";
import assert from "node:assert/strict";
import {
    buildSymbolRegistry,
    isTestOrFixturePath,
    type RelationshipRecord,
    type SymbolRecord,
    type SymbolRegistry,
} from "@satori-code/core";
import {
    RelationshipBackedCallGraph,
    prioritizeInboundSuppressedNotes,
    shouldInspectInboundSourceReferences,
    uniqueInboundCallerSiteFile,
} from "./relationship-backed-call-graph.js";
import { projectCallGraphEvidence } from "./call-graph-evidence-projection.js";
import type { PythonSourceBackedSpanRepair } from "./python-call-fallback.js";
import type { CallGraphNoteResult as CallGraphNote } from "./search-types.js";

test("uniqueInboundCallerSiteFile returns sole suppressed caller site, else undefined", () => {
    const one: CallGraphNote[] = [{
        type: "suppressed_edge",
        file: "src/caller.ts",
        startLine: 10,
        detail: "Suppressed low-confidence caller candidate function run() at src/caller.ts:10.",
    }];
    assert.equal(uniqueInboundCallerSiteFile(one), "src/caller.ts");

    const multi: CallGraphNote[] = [
        {
            type: "suppressed_edge",
            file: "src/a.ts",
            startLine: 1,
            detail: "Suppressed low-confidence caller candidate function a() at src/a.ts:1.",
        },
        {
            type: "suppressed_edge",
            file: "src/b.ts",
            startLine: 2,
            detail: "Suppressed low-confidence caller candidate function b() at src/b.ts:2.",
        },
    ];
    assert.equal(uniqueInboundCallerSiteFile(multi), undefined);

    const mixedProdAndTest: CallGraphNote[] = [
        {
            type: "suppressed_edge",
            file: "src/core/gate.test.ts",
            startLine: 1,
            detail: "Suppressed low-confidence caller candidate async function <anonymous>() at src/core/gate.test.ts:1.",
        },
        {
            type: "suppressed_edge",
            file: "src/core/handlers.ts",
            startLine: 20,
            detail: "Suppressed low-confidence caller candidate method run() at src/core/handlers.ts:20.",
        },
        {
            type: "suppressed_edge",
            file: "src/core/gate.spec.ts",
            startLine: 5,
            detail: "Suppressed low-confidence caller candidate function now() at src/core/gate.spec.ts:5.",
        },
    ];
    assert.equal(uniqueInboundCallerSiteFile(mixedProdAndTest), "src/core/handlers.ts");
});

test("isTestOrFixturePath detects test and fixture paths", () => {
    assert.equal(isTestOrFixturePath("packages/mcp/src/core/runtime-owner.test.ts"), true);
    assert.equal(isTestOrFixturePath("packages/mcp/src/core/runtime-owner.ts"), false);
    assert.equal(isTestOrFixturePath("fixtures/navigation/go-basic-symbols/svc.go"), true);
});

test("prioritizeInboundSuppressedNotes puts production callers first and collapses excess tests", () => {
    const notes: CallGraphNote[] = [
        {
            type: "suppressed_edge",
            file: "a.test.ts",
            startLine: 1,
            detail: "Suppressed low-confidence caller candidate t1 at a.test.ts:1.",
        },
        {
            type: "suppressed_edge",
            file: "b.test.ts",
            startLine: 1,
            detail: "Suppressed low-confidence caller candidate t2 at b.test.ts:1.",
        },
        {
            type: "suppressed_edge",
            file: "c.test.ts",
            startLine: 1,
            detail: "Suppressed low-confidence caller candidate t3 at c.test.ts:1.",
        },
        {
            type: "suppressed_edge",
            file: "d.test.ts",
            startLine: 1,
            detail: "Suppressed low-confidence caller candidate t4 at d.test.ts:1.",
        },
        {
            type: "suppressed_edge",
            file: "src/prod.ts",
            startLine: 1,
            detail: "Suppressed low-confidence caller candidate method run() at src/prod.ts:1.",
        },
        {
            type: "suppressed_edge",
            file: "src/other.ts",
            startLine: 1,
            detail: "Suppressed low-confidence callee candidate x at src/other.ts:1.",
        },
    ];
    const prioritized = prioritizeInboundSuppressedNotes(notes);
    assert.equal(prioritized[0]?.file, "src/prod.ts");
    const testDetailed = prioritized.filter((n) => n.file && isTestOrFixturePath(n.file));
    assert.equal(testDetailed.length, 3);
    assert.ok(prioritized.some((n) => typeof n.detail === "string" && n.detail.includes("additional low-confidence test/fixture")));
    assert.ok(prioritized.some((n) => n.detail?.includes("callee candidate")));
});

test("exact source fallback is required for absent or bounded inbound coverage, never callee-only traversal", () => {
    assert.equal(shouldInspectInboundSourceReferences({
        direction: "callers",
        hasNoInboundEdges: true,
        suppressedInboundCount: 0,
        warnings: [],
    }), true);
    assert.equal(shouldInspectInboundSourceReferences({
        direction: "both",
        hasNoInboundEdges: false,
        suppressedInboundCount: 0,
        warnings: ["RELATIONSHIP_TRAVERSAL_TRUNCATED"],
    }), true);
    assert.equal(shouldInspectInboundSourceReferences({
        direction: "callers",
        hasNoInboundEdges: false,
        suppressedInboundCount: 1,
        warnings: [],
    }), true);
    assert.equal(shouldInspectInboundSourceReferences({
        direction: "callees",
        hasNoInboundEdges: true,
        suppressedInboundCount: 1,
        warnings: ["RELATIONSHIP_TRAVERSAL_LIMIT_REACHED"],
    }), false);
});

test("uniqueInboundCallerSiteFile ignores callee-only and aggregate notes", () => {
    const ignored: CallGraphNote[] = [
        {
            type: "suppressed_edge",
            file: "src/callee.ts",
            startLine: 5,
            detail: "Suppressed low-confidence callee candidate function helper() at src/callee.ts:5.",
        },
        {
            type: "suppressed_edge",
            file: "(aggregate)",
            startLine: 0,
            detail: "Suppressed 2 additional low-confidence test/fixture caller candidate(s).",
        },
    ];
    assert.equal(uniqueInboundCallerSiteFile(ignored), undefined);
});

test("call graph source fallback propagates partial Publication coverage without fabricating stale references", async () => {
    const target = {
        symbolKey: "target-key",
        symbolInstanceId: "target-id",
        language: "typescript",
        kind: "function",
        qualifiedName: "target",
        name: "target",
        label: "function target()",
        span: { startLine: 1, endLine: 1 },
        parentQualifiedNamePath: [],
        file: "src/target.ts",
        fileHash: "target-hash",
        extractorVersion: "fixture",
    } as SymbolRecord;
    const caller = {
        ...target,
        symbolKey: "caller-key",
        symbolInstanceId: "caller-id",
        qualifiedName: "caller",
        name: "caller",
        label: "function caller()",
        file: "src/caller.ts",
    } as SymbolRecord;
    const importOwner = {
        ...caller,
        symbolKey: "module-key",
        symbolInstanceId: "module-id",
        kind: "module",
        qualifiedName: "tests",
        name: "tests",
        label: "module tests",
        file: "src/current.ts",
    } as SymbolRecord;
    const registry = {
        manifest: { files: [] },
        symbolsByFile: new Map([
            [target.file, [target]],
            [caller.file, [caller]],
            [importOwner.file, [importOwner]],
        ]),
        symbolsByInstanceId: new Map([
            [target.symbolInstanceId, target],
            [caller.symbolInstanceId, caller],
            [importOwner.symbolInstanceId, importOwner],
        ]),
    } as unknown as SymbolRegistry;
    const relationshipManifest = {
        schemaVersion: "relationship_v3",
        symbolRegistryManifestHash: "registry-hash",
        relationshipVersion: "fixture",
        builtAt: "2026-09-22T00:00:00.000Z",
        providerCoverage: [],
        files: [],
    };
    const navigationStore = {
        getRelationships: async () => ({
            status: "ok",
            rootPath: "/repo",
            manifest: relationshipManifest,
            records: [],
            warnings: [],
        }),
        getResolutionEvidence: async () => ({
            status: "ok",
            rootPath: "/repo",
            manifest: relationshipManifest,
            matches: [],
            warnings: [],
        }),
    };
    const graph = new RelationshipBackedCallGraph({ navigationStore: navigationStore as never });
    const result = await graph.build({
        codebaseRoot: "/repo",
        publicationId: "publication-old",
        navigationRoot: "/state/publication-old/navigation",
        registry,
        registryManifestHash: "registry-hash",
        resolvedSymbol: target,
        direction: "callers",
        depth: 1,
        limit: 20,
        findExactSourceReferences: async () => ({
            target: {
                symbolId: target.symbolInstanceId,
                symbolLabel: target.label,
                name: target.name,
                qualifiedName: target.qualifiedName,
                file: target.file,
                span: target.span,
            },
            references: [{
                file: "src/current.ts",
                span: { startLine: 1, endLine: 1, startColumn: 3, endColumn: 9 },
                owningSymbol: {
                    symbolId: importOwner.symbolInstanceId,
                    symbolLabel: importOwner.label,
                    file: importOwner.file,
                    span: importOwner.span,
                },
                occurrenceKind: "identifier",
                matchedText: "target",
                evidenceClass: "published_source_text",
            }, {
                file: "src/current.ts",
                span: { startLine: 2, endLine: 2, startColumn: 3, endColumn: 9 },
                owningSymbol: {
                    symbolId: caller.symbolInstanceId,
                    symbolLabel: caller.label,
                    file: caller.file,
                    span: caller.span,
                },
                occurrenceKind: "identifier",
                matchedText: "target",
                evidenceClass: "published_source_text",
            }],
            coverage: {
                status: "partial",
                publishedFileCount: 3,
                eligibleFileCount: 3,
                inspectedFileCount: 2,
                skippedFileCount: 1,
                matchedOccurrenceCount: 2,
                returnedOccurrenceCount: 2,
                reasons: [{ code: "source_changed", file: "src/stale.ts" }],
            },
        }),
    });

    assert.ok(result);
    assert.equal(result!.sourceReferenceCoverage?.status, "partial");
    assert.equal(result!.inboundCoverageEvidence?.sourceReferenceCoverage, "partial");
    assert.ok(result!.warnings?.includes("CALL_GRAPH_SOURCE_REFERENCE_COVERAGE_PARTIAL"));
    assert.deepEqual(result!.sourceReferences?.map((reference) => reference.site.startLine), [1, 2]);
    assert.equal(result!.sourceReferences?.some((reference) => reference.site.file === "src/stale.ts"), false);
    assert.ok(result!.hints?.nextSteps);
    const sourceFallback = (result!.hints.nextSteps as Array<{ tool: string; args: { path: string; start_line: number }; reason: string }>)[0];
    assert.equal(sourceFallback.tool, "read_file");
    assert.deepEqual(sourceFallback.args, { path: "/repo/src/current.ts", start_line: 2, end_line: 2 });
    assert.match(sourceFallback.reason, /observational text, not a proven call/);
    const projected = projectCallGraphEvidence({
        status: "ok",
        path: "/repo",
        symbolRef: { file: target.file, symbolId: target.symbolInstanceId },
        ...result!,
    });
    assert.equal(projected.sourceReferences, undefined);
    assert.ok(projected.hints?.nextSteps);
    assert.deepEqual((projected.hints.nextSteps as unknown[])[0], sourceFallback);
});

test("call graph retains exact reference evidence beyond the legacy 100-row disclosure ceiling", async () => {
    const target = {
        symbolKey: "target-key",
        symbolInstanceId: "target-id",
        language: "typescript",
        kind: "method",
        qualifiedName: "Target.request",
        name: "request",
        label: "method request()",
        span: { startLine: 1, endLine: 3 },
        parentQualifiedNamePath: ["Target"],
        file: "src/target.ts",
        fileHash: "target-hash",
        extractorVersion: "fixture",
    } as SymbolRecord;
    const registry = {
        manifest: { files: [] },
        symbolsByFile: new Map([[target.file, [target]]]),
        symbolsByInstanceId: new Map([[target.symbolInstanceId, target]]),
    } as unknown as SymbolRegistry;
    const relationshipManifest = {
        schemaVersion: "relationship_v3",
        symbolRegistryManifestHash: "registry-hash",
        relationshipVersion: "fixture",
        builtAt: "2026-09-22T00:00:00.000Z",
        providerCoverage: [],
        files: [],
    };
    const inboundMatches = Array.from({ length: 125 }, (_, index) => ({
        matchKind: "resolved_target" as const,
        claim: {
            providerId: "fixture",
            providerVersion: "v1",
            environmentConfigId: "fixture-env",
            sourceFile: `tests/case-${String(index).padStart(3, "0")}.ts`,
            targetInstanceId: target.symbolInstanceId,
            targetSymbol: target.qualifiedName,
            callSpan: {
                startLine: index + 1,
                endLine: index + 1,
                startByte: index * 10,
                endByte: index * 10 + 8,
                startColumn: 0,
                endColumn: 8,
            },
            observation: {
                kind: "call" as const,
                calleeName: "request",
                calleeText: "client.request",
                construct: "typed_member_call" as const,
                candidates: [],
            },
            decision: "resolved" as const,
            relationshipType: "REFERENCES" as const,
            resolutionAuthority: "direct_binding" as const,
            proofSteps: [{
                kind: "exact_target_definition" as const,
                subject: target.qualifiedName,
            }],
            dependencyKeys: [],
            flowHops: 0,
        },
    }));
    const navigationStore = {
        getRelationships: async () => ({
            status: "ok",
            rootPath: "/repo",
            manifest: relationshipManifest,
            records: [],
            warnings: [],
        }),
        getResolutionEvidence: async (input: { sourceInstanceId?: string }) => ({
            status: "ok",
            rootPath: "/repo",
            manifest: relationshipManifest,
            matches: input.sourceInstanceId ? [] : inboundMatches,
            warnings: [],
        }),
    };
    const graph = new RelationshipBackedCallGraph({ navigationStore: navigationStore as never });
    const result = await graph.build({
        codebaseRoot: "/repo",
        publicationId: "publication-1",
        navigationRoot: "/state/publication-1/navigation",
        registry,
        registryManifestHash: "registry-hash",
        resolvedSymbol: target,
        direction: "callers",
        depth: 1,
        limit: 20,
    });

    assert.ok(result);
    assert.equal(result!.exactReferences?.length, 125);
    assert.equal(result!.exactReferences?.[124]?.site.file, "tests/case-124.ts");
    assert.equal(result!.warnings?.includes("CALL_GRAPH_EXACT_REFERENCES_LIMIT_REACHED"), false);
    assert.ok(result!.hints?.nextSteps);
    const exactFallback = (result!.hints.nextSteps as Array<{ tool: string; args: { path: string; start_line: number }; reason: string }>)[0];
    assert.equal(exactFallback.tool, "read_file");
    assert.deepEqual(exactFallback.args, { path: "/repo/tests/case-000.ts", start_line: 1, end_line: 1 });
    assert.match(exactFallback.reason, /no CALLS edge was admitted/);
});

test("call graph path scope excludes sibling graph and semantic evidence before summary and paging", async () => {
    const symbol = (id: string, file: string, name: string): SymbolRecord => ({
        symbolKey: `${id}-key`,
        symbolInstanceId: id,
        language: "typescript",
        kind: "function",
        qualifiedName: name,
        name,
        label: `function ${name}()`,
        span: { startLine: 1, endLine: 3 },
        parentQualifiedNamePath: [],
        file,
        fileHash: `${id}-hash`,
        extractorVersion: "fixture",
    });
    const target = symbol("target-id", "packages/a/src/target.ts", "target");
    const localCaller = symbol("local-caller-id", "packages/a/src/local-caller.ts", "localCaller");
    const siblingCaller = symbol("sibling-caller-id", "packages/b/src/caller.ts", "siblingCaller");
    const localTest = symbol("local-test-id", "packages/a/test/target.test.ts", "localTest");
    const siblingTest = symbol("sibling-test-id", "packages/b/test/target.test.ts", "siblingTest");
    const registry = buildSymbolRegistry({
        manifest: { files: [] } as never,
        symbols: [target, localCaller, siblingCaller, localTest, siblingTest],
    });
    const relationshipManifest = {
        schemaVersion: "relationship_v3",
        symbolRegistryManifestHash: "registry-hash",
        relationshipVersion: "fixture",
        builtAt: "2026-09-22T00:00:00.000Z",
        providerCoverage: [],
        files: [],
    };
    const callRecord = (source: SymbolRecord): RelationshipRecord => ({
        sourceKey: source.symbolKey,
        sourceInstanceId: source.symbolInstanceId,
        targetKey: target.symbolKey,
        targetInstanceId: target.symbolInstanceId,
        type: "CALLS",
        file: source.file,
        span: { startLine: 2, endLine: 2 },
        confidence: "high",
        resolutionAuthority: "direct_binding",
    });
    const testRecord = (source: SymbolRecord): RelationshipRecord => ({
        sourceKey: source.symbolKey,
        sourceInstanceId: source.symbolInstanceId,
        targetKey: target.symbolKey,
        targetInstanceId: target.symbolInstanceId,
        type: "TESTS",
        file: source.file,
        span: { startLine: 2, endLine: 2 },
        confidence: "high",
    });
    const resolvedTargetMatch = (sourceFile: string, sourceInstanceId?: string) => ({
        matchKind: "resolved_target" as const,
        claim: {
            providerId: "fixture",
            providerVersion: "v1",
            environmentConfigId: "fixture-env",
            sourceFile,
            ...(sourceInstanceId ? { sourceInstanceId } : {}),
            targetInstanceId: target.symbolInstanceId,
            targetSymbol: target.qualifiedName,
            callSpan: {
                startLine: 2,
                endLine: 2,
                startByte: 10,
                endByte: 20,
                startColumn: 0,
                endColumn: 10,
            },
            observation: {
                kind: "call" as const,
                calleeName: "target",
                calleeText: "target()",
                construct: "direct_call" as const,
                candidates: [],
            },
            decision: "resolved" as const,
            relationshipType: "REFERENCES" as const,
            resolutionAuthority: "direct_binding" as const,
            proofSteps: [],
            dependencyKeys: [],
            flowHops: 0,
        },
    });
    const sourceGapMatch = (sourceFile: string) => ({
        matchKind: "source_call" as const,
        claim: {
            providerId: "fixture",
            providerVersion: "v1",
            environmentConfigId: "fixture-env",
            sourceFile,
            sourceInstanceId: target.symbolInstanceId,
            callSpan: {
                startLine: 2,
                endLine: 2,
                startByte: 30,
                endByte: 40,
                startColumn: 0,
                endColumn: 10,
            },
            observation: {
                kind: "call" as const,
                calleeName: "missing",
                calleeText: "missing()",
                construct: "direct_call" as const,
                candidates: [],
            },
            decision: "unresolved" as const,
            relationshipType: "CALLS" as const,
            resolutionAuthority: "unresolved" as const,
            proofSteps: [],
            dependencyKeys: [],
            flowHops: 0,
        },
    });
    const records = [
        callRecord(localCaller),
        callRecord(siblingCaller),
        testRecord(localTest),
        testRecord(siblingTest),
    ];
    const navigationStore = {
        getManifest: async () => ({
            status: "ok",
            rootPath: "/repo",
            manifestHash: "registry-hash",
            registryManifestHash: "registry-hash",
            registry,
            warnings: [],
        }),
        getRelationships: async () => ({
            status: "ok",
            rootPath: "/repo",
            manifestHash: "relationship-hash",
            manifest: relationshipManifest,
            records,
            warnings: [],
        }),
        getResolutionEvidence: async (input: { sourceInstanceId?: string }) => ({
            status: "ok",
            rootPath: "/repo",
            manifestHash: "relationship-hash",
            manifest: relationshipManifest,
            matches: input.sourceInstanceId
                ? [
                    sourceGapMatch(target.file),
                    sourceGapMatch("packages/b/src/foreign-source.ts"),
                ]
                : [
                    resolvedTargetMatch(localCaller.file, localCaller.symbolInstanceId),
                    resolvedTargetMatch(siblingCaller.file, siblingCaller.symbolInstanceId),
                    resolvedTargetMatch("packages/a/src/ownerless.ts"),
                    resolvedTargetMatch("packages/b/src/ownerless.ts"),
                ],
            warnings: [],
        }),
    };
    const graph = new RelationshipBackedCallGraph({ navigationStore: navigationStore as never });
    const result = await graph.build({
        codebaseRoot: "/repo",
        publicationId: "publication-1",
        navigationRoot: "/state/publication-1/navigation",
        registry,
        registryManifestHash: "registry-hash",
        resolvedSymbol: target,
        direction: "callers",
        depth: 2,
        limit: 20,
        pathScope: { subtree: "packages/a" },
    });

    assert.ok(result);
    assert.deepEqual(result!.edges.map((edge) => edge.srcSymbolId), [localCaller.symbolInstanceId]);
    assert.deepEqual(result!.nodes.map((node) => node.symbolId).sort(), [
        localCaller.symbolInstanceId,
        target.symbolInstanceId,
    ].sort());
    assert.deepEqual(result!.exactReferences?.map((reference) => reference.site.file), [
        localCaller.file,
        "packages/a/src/ownerless.ts",
    ]);
    assert.deepEqual(result!.testReferences?.map((reference) => reference.file), [localTest.file]);
    assert.equal(result!.constructCoverage?.[0]?.gapCount, 1);
    assert.equal(result!.constructCoverage?.[0]?.gapSpans[0]?.file, target.file);

    const envelope = {
        status: "ok" as const,
        path: "/repo/packages/a",
        codebaseRoot: "/repo",
        symbolRef: { file: target.file, symbolId: target.symbolInstanceId },
        navigationAuthority: {
            publicationId: "publication-1",
            relationshipManifestSha256: "relationship-hash",
            relationshipBuiltAt: relationshipManifest.builtAt,
            publicationCompletedAt: relationshipManifest.builtAt,
        },
        ...result!,
    };
    const projected = projectCallGraphEvidence(envelope);
    assert.equal(projected.evidenceSummary?.callEdgeCount, 1);
    assert.equal(projected.evidenceSummary?.resolvedExactTargetReferenceCount, 2);
    assert.equal(projected.evidenceSummary?.resolvedExactTargetReferenceOwnerCount, 1);
    assert.equal(projected.evidenceSummary?.referenceOnlyOwnerCount, 0);
    assert.equal(projected.evidenceSummary?.ownerlessResolvedExactTargetReferenceCount, 1);
    assert.equal(projected.evidenceSummary?.testReferenceCount, 1);
    assert.equal(projected.evidenceSummary?.constructGapCount, 1);

    const firstPage = projectCallGraphEvidence(envelope, {
        kind: "exact_references",
        limit: 1,
    });
    assert.equal(firstPage.evidencePage?.availableCount, 2);
    assert.match(
        firstPage.evidencePage?.kind === "exact_references"
            ? firstPage.evidencePage.items[0]?.site.file ?? ""
            : "",
        /^packages\/a\//,
    );
    const secondPage = projectCallGraphEvidence(envelope, {
        kind: "exact_references",
        limit: 1,
        cursor: firstPage.evidencePage?.nextCursor,
    });
    assert.equal(secondPage.evidencePage?.returnedCount, 1);
    assert.match(
        secondPage.evidencePage?.kind === "exact_references"
            ? secondPage.evidencePage.items[0]?.site.file ?? ""
            : "",
        /^packages\/a\//,
    );

    const rootResult = await graph.build({
        codebaseRoot: "/repo",
        publicationId: "publication-1",
        navigationRoot: "/state/publication-1/navigation",
        registry,
        registryManifestHash: "registry-hash",
        resolvedSymbol: target,
        direction: "callers",
        depth: 2,
        limit: 20,
    });
    assert.ok(rootResult);
    assert.deepEqual(rootResult!.edges.map((edge) => edge.srcSymbolId).sort(), [
        localCaller.symbolInstanceId,
        siblingCaller.symbolInstanceId,
    ].sort());
    assert.equal(rootResult!.exactReferences?.length, 4);
    assert.equal(rootResult!.testReferences?.length, 2);
});

test("call graph path scope filters textual fallback references returned by the source floor", async () => {
    const target = {
        symbolKey: "target-key",
        symbolInstanceId: "target-id",
        language: "typescript",
        kind: "function",
        qualifiedName: "target",
        name: "target",
        label: "function target()",
        span: { startLine: 1, endLine: 1 },
        parentQualifiedNamePath: [],
        file: "packages/a/src/target.ts",
        fileHash: "target-hash",
        extractorVersion: "fixture",
    } as SymbolRecord;
    const registry = buildSymbolRegistry({
        manifest: { files: [] } as never,
        symbols: [target],
    });
    const relationshipManifest = {
        schemaVersion: "relationship_v3",
        symbolRegistryManifestHash: "registry-hash",
        relationshipVersion: "fixture",
        builtAt: "2026-09-22T00:00:00.000Z",
        providerCoverage: [],
        files: [],
    };
    const navigationStore = {
        getRelationships: async () => ({
            status: "ok",
            rootPath: "/repo",
            manifestHash: "relationship-hash",
            manifest: relationshipManifest,
            records: [],
            warnings: [],
        }),
        getResolutionEvidence: async () => ({
            status: "ok",
            rootPath: "/repo",
            manifestHash: "relationship-hash",
            manifest: relationshipManifest,
            matches: [],
            warnings: [],
        }),
    };
    const graph = new RelationshipBackedCallGraph({ navigationStore: navigationStore as never });
    const result = await graph.build({
        codebaseRoot: "/repo",
        publicationId: "publication-1",
        navigationRoot: "/state/publication-1/navigation",
        registry,
        registryManifestHash: "registry-hash",
        resolvedSymbol: target,
        direction: "callers",
        depth: 1,
        limit: 20,
        pathScope: { subtree: "packages/a" },
        findExactSourceReferences: async () => ({
            target: {
                symbolId: target.symbolInstanceId,
                symbolLabel: target.label,
                name: target.name,
                qualifiedName: target.qualifiedName,
                file: target.file,
                span: target.span,
            },
            references: [
                {
                    file: "packages/a/src/local.ts",
                    span: { startLine: 2, endLine: 2, startColumn: 0, endColumn: 6 },
                    occurrenceKind: "identifier",
                    matchedText: "target",
                    evidenceClass: "published_source_text",
                },
                {
                    file: "packages/b/src/sibling.ts",
                    span: { startLine: 3, endLine: 3, startColumn: 0, endColumn: 6 },
                    occurrenceKind: "identifier",
                    matchedText: "target",
                    evidenceClass: "published_source_text",
                },
            ],
            coverage: {
                status: "complete",
                publishedFileCount: 2,
                eligibleFileCount: 1,
                inspectedFileCount: 1,
                skippedFileCount: 0,
                matchedOccurrenceCount: 1,
                returnedOccurrenceCount: 1,
                reasons: [],
            },
        }),
    });

    assert.ok(result);
    assert.deepEqual(result!.sourceReferences?.map((reference) => reference.site.file), [
        "packages/a/src/local.ts",
    ]);
    assert.equal(result!.inboundCoverageEvidence?.sourceReferenceCount, 1);
});

test("call graph keeps published source references and drops current_source_text hits", async () => {
    const target = {
        symbolKey: "target-key",
        symbolInstanceId: "target-id",
        language: "typescript",
        kind: "function",
        qualifiedName: "target",
        name: "target",
        label: "function target()",
        span: { startLine: 1, endLine: 1 },
        parentQualifiedNamePath: [],
        file: "src/target.ts",
        fileHash: "target-hash",
        extractorVersion: "fixture",
    } as SymbolRecord;
    const registry = buildSymbolRegistry({
        manifest: { files: [] } as never,
        symbols: [target],
    });
    const relationshipManifest = {
        schemaVersion: "relationship_v3",
        symbolRegistryManifestHash: "registry-hash",
        relationshipVersion: "fixture",
        builtAt: "2026-09-22T00:00:00.000Z",
        providerCoverage: [],
        files: [],
    };
    const navigationStore = {
        getRelationships: async () => ({
            status: "ok",
            rootPath: "/repo",
            manifestHash: "relationship-hash",
            manifest: relationshipManifest,
            records: [],
            warnings: [],
        }),
        getResolutionEvidence: async () => ({
            status: "ok",
            rootPath: "/repo",
            manifestHash: "relationship-hash",
            manifest: relationshipManifest,
            matches: [],
            warnings: [],
        }),
    };
    const graph = new RelationshipBackedCallGraph({ navigationStore: navigationStore as never });
    const result = await graph.build({
        codebaseRoot: "/repo",
        publicationId: "publication-1",
        navigationRoot: "/state/publication-1/navigation",
        registry,
        registryManifestHash: "registry-hash",
        resolvedSymbol: target,
        direction: "callers",
        depth: 1,
        limit: 20,
        findExactSourceReferences: async () => ({
            target: {
                symbolId: target.symbolInstanceId,
                symbolLabel: target.label,
                name: target.name,
                qualifiedName: target.qualifiedName,
                file: target.file,
                span: target.span,
            },
            references: [
                {
                    file: "src/edited.ts",
                    span: { startLine: 2, endLine: 2, startColumn: 0, endColumn: 6 },
                    occurrenceKind: "identifier",
                    matchedText: "target",
                    evidenceClass: "current_source_text",
                },
                {
                    file: "src/published.ts",
                    span: { startLine: 3, endLine: 3, startColumn: 0, endColumn: 6 },
                    occurrenceKind: "identifier",
                    matchedText: "target",
                    evidenceClass: "published_source_text",
                },
            ],
            coverage: {
                status: "partial",
                publishedFileCount: 2,
                eligibleFileCount: 2,
                inspectedFileCount: 2,
                skippedFileCount: 0,
                matchedOccurrenceCount: 2,
                returnedOccurrenceCount: 2,
                reasons: [{ code: "source_changed", file: "src/edited.ts", detail: "fixture edit" }],
            },
        }),
    });

    assert.ok(result);
    assert.deepEqual(result!.sourceReferences?.map((reference) => [reference.site.file, reference.evidenceClass]), [
        ["src/published.ts", "published_source_text"],
    ]);
    assert.equal(result!.inboundCoverageEvidence?.sourceReferenceCount, 1);
});

test("call graph discloses semantic provider skips for the root file and same-language callers", async () => {
    const target = {
        symbolKey: "target-key",
        symbolInstanceId: "target-id",
        language: "rust",
        kind: "function",
        qualifiedName: "depth::search",
        name: "search",
        label: "fn search()",
        span: { startLine: 1, endLine: 3 },
        parentQualifiedNamePath: [],
        file: "src/depth.rs",
        fileHash: "target-hash",
        extractorVersion: "fixture",
    } as SymbolRecord;
    const registry = {
        manifest: { files: [] },
        symbolsByFile: new Map([[target.file, [target]]]),
        symbolsByInstanceId: new Map([[target.symbolInstanceId, target]]),
    } as unknown as SymbolRegistry;
    const coverage = (language: string, paths: string[]) => ({
        language,
        providerId: "cbm",
        providerVersion: "v1",
        status: "degraded" as const,
        sourceFileCount: 10,
        analyzedSourceFileCount: 10 - paths.length,
        skippedFiles: paths.map((path) => ({ path, reason: "unmodeled_source" as const, bytes: 100 })),
    });
    const relationshipManifest = {
        schemaVersion: "relationship_v3",
        symbolRegistryManifestHash: "registry-hash",
        relationshipVersion: "fixture",
        builtAt: "2026-09-22T00:00:00.000Z",
        providerCoverage: [
            coverage("rust", ["src/depth.rs", "src/deadline.rs"]),
            coverage("typescript", ["web/app.ts"]),
        ],
        files: [],
    };
    const navigationStore = {
        getRelationships: async () => ({
            status: "ok",
            rootPath: "/repo",
            manifest: relationshipManifest,
            records: [],
            warnings: [],
        }),
        getResolutionEvidence: async () => ({
            status: "ok",
            rootPath: "/repo",
            manifest: relationshipManifest,
            matches: [],
            warnings: [],
        }),
    };
    const graph = new RelationshipBackedCallGraph({ navigationStore: navigationStore as never });
    const build = (direction: "callers" | "callees") => graph.build({
        codebaseRoot: "/repo",
        publicationId: "publication-1",
        navigationRoot: "/state/publication-1/navigation",
        registry,
        registryManifestHash: "registry-hash",
        resolvedSymbol: target,
        direction,
        depth: 1,
        limit: 20,
    });

    const callees = await build("callees");
    assert.ok(callees?.warnings?.includes("CALL_GRAPH_SOURCE_FILE_UNANALYZED:unmodeled_source"));
    assert.equal(callees?.warnings?.some((warning) => warning.startsWith("CALL_GRAPH_INBOUND_UNANALYZED_FILES")), false);

    const callers = await build("callers");
    assert.ok(callers?.warnings?.includes("CALL_GRAPH_INBOUND_UNANALYZED_FILES:2"));
    assert.equal(callers?.warnings?.some((warning) => warning.startsWith("CALL_GRAPH_SOURCE_FILE_UNANALYZED")), false);
});

test("call graph discloses partial semantic files for the root file and same-language callers", async () => {
    const target = {
        symbolKey: "target-key",
        symbolInstanceId: "target-id",
        language: "cpp",
        kind: "function",
        qualifiedName: "depth::search",
        name: "search",
        label: "fn search()",
        span: { startLine: 1, endLine: 3 },
        parentQualifiedNamePath: [],
        file: "src/depth.cpp",
        fileHash: "target-hash",
        extractorVersion: "fixture",
    } as SymbolRecord;
    const registry = {
        manifest: { files: [] },
        symbolsByFile: new Map([[target.file, [target]]]),
        symbolsByInstanceId: new Map([[target.symbolInstanceId, target]]),
    } as unknown as SymbolRegistry;
    const coverage = (language: string, paths: string[]) => ({
        language,
        providerId: "cbm",
        providerVersion: "v1",
        status: "degraded" as const,
        sourceFileCount: 10,
        analyzedSourceFileCount: 10,
        partialFiles: paths.map((path) => ({ path, reason: "excluded_regions" as const, bytes: 100 })),
    });
    const relationshipManifest = {
        schemaVersion: "relationship_v3",
        symbolRegistryManifestHash: "registry-hash",
        relationshipVersion: "fixture",
        builtAt: "2026-09-22T00:00:00.000Z",
        providerCoverage: [
            coverage("cpp", ["src/depth.cpp", "src/deadline.cpp"]),
            coverage("typescript", ["web/app.ts"]),
        ],
        files: [],
    };
    const navigationStore = {
        getRelationships: async () => ({
            status: "ok",
            rootPath: "/repo",
            manifest: relationshipManifest,
            records: [],
            warnings: [],
        }),
        getResolutionEvidence: async () => ({
            status: "ok",
            rootPath: "/repo",
            manifest: relationshipManifest,
            matches: [],
            warnings: [],
        }),
    };
    const graph = new RelationshipBackedCallGraph({ navigationStore: navigationStore as never });
    const build = (direction: "callers" | "callees" | "both") => graph.build({
        codebaseRoot: "/repo",
        publicationId: "publication-1",
        navigationRoot: "/state/publication-1/navigation",
        registry,
        registryManifestHash: "registry-hash",
        resolvedSymbol: target,
        direction,
        depth: 1,
        limit: 20,
    });

    const callees = await build("callees");
    assert.ok(callees?.warnings?.includes("CALL_GRAPH_SOURCE_FILE_PARTIAL:excluded_regions"));
    assert.equal(callees?.warnings?.some((warning) => warning.startsWith("CALL_GRAPH_INBOUND_PARTIAL_FILES")), false);

    const callers = await build("callers");
    assert.ok(callers?.warnings?.includes("CALL_GRAPH_INBOUND_PARTIAL_FILES:2"));
    assert.equal(callers?.warnings?.some((warning) => warning.startsWith("CALL_GRAPH_SOURCE_FILE_PARTIAL")), false);

    const both = await build("both");
    assert.ok(both?.warnings?.includes("CALL_GRAPH_SOURCE_FILE_PARTIAL:excluded_regions"));
    assert.ok(both?.warnings?.includes("CALL_GRAPH_INBOUND_PARTIAL_FILES:2"));
});

test("a shifted current span never removes a published call site", async () => {
    const target = {
        symbolKey: "target-key",
        symbolInstanceId: "target-id",
        language: "python",
        kind: "function",
        qualifiedName: "target",
        name: "target",
        label: "function target()",
        span: { startLine: 1, endLine: 2 },
        parentQualifiedNamePath: [],
        file: "src/target.py",
        fileHash: "target-hash",
        extractorVersion: "fixture",
    } as SymbolRecord;
    const caller = {
        ...target,
        symbolKey: "caller-key",
        symbolInstanceId: "caller-id",
        qualifiedName: "caller",
        name: "caller",
        label: "function caller()",
        file: "src/caller.py",
    } as SymbolRecord;
    const callee = {
        ...target,
        symbolKey: "callee-key",
        symbolInstanceId: "callee-id",
        qualifiedName: "callee",
        name: "callee",
        label: "function callee()",
    } as SymbolRecord;
    const registry = {
        manifest: { files: [] },
        symbolsByFile: new Map([
            [target.file, [target, callee]],
            [caller.file, [caller]],
        ]),
        symbolsByInstanceId: new Map([
            [target.symbolInstanceId, target],
            [caller.symbolInstanceId, caller],
            [callee.symbolInstanceId, callee],
        ]),
    } as unknown as SymbolRegistry;
    const relationshipManifest = {
        schemaVersion: "relationship_v3",
        symbolRegistryManifestHash: "registry-hash",
        relationshipVersion: "fixture",
        builtAt: "2026-09-22T00:00:00.000Z",
        providerCoverage: [],
        files: [],
    };
    const records: RelationshipRecord[] = [{
        sourceKey: caller.symbolKey,
        sourceInstanceId: caller.symbolInstanceId,
        targetKey: target.symbolKey,
        targetInstanceId: target.symbolInstanceId,
        type: "CALLS",
        confidence: "high",
        resolutionAuthority: "direct_binding",
        strategy: "rule",
        file: caller.file,
        span: { startLine: 2, endLine: 2 },
    }, {
        sourceKey: target.symbolKey,
        sourceInstanceId: target.symbolInstanceId,
        targetKey: callee.symbolKey,
        targetInstanceId: callee.symbolInstanceId,
        type: "CALLS",
        confidence: "high",
        resolutionAuthority: "direct_binding",
        strategy: "rule",
        file: target.file,
        span: { startLine: 2, endLine: 2 },
    }];
    const navigationStore = {
        getRelationships: async () => ({
            status: "ok",
            rootPath: "/repo",
            manifest: relationshipManifest,
            records,
            warnings: [],
        }),
        getResolutionEvidence: async () => ({
            status: "ok",
            rootPath: "/repo",
            manifest: relationshipManifest,
            matches: [],
            warnings: [],
        }),
    };
    const graph = new RelationshipBackedCallGraph({ navigationStore: navigationStore as never });
    const build = (sourceSpanRepair?: PythonSourceBackedSpanRepair) => graph.build({
        codebaseRoot: "/repo",
        publicationId: "publication-1",
        navigationRoot: "/state/publication-1/navigation",
        registry,
        registryManifestHash: "registry-hash",
        resolvedSymbol: target,
        ...(sourceSpanRepair ? { sourceSpanRepair } : {}),
        direction: "both",
        depth: 1,
        limit: 20,
    });

    const published = await build();
    assert.ok(published);
    assert.equal(published.edges.length, 2);
    assert.deepEqual(published.edges.map(edge => [edge.srcSymbolId, edge.dstSymbolId, edge.site.file, edge.site.startLine]), [
        [caller.symbolInstanceId, target.symbolInstanceId, caller.file, 2],
        [target.symbolInstanceId, callee.symbolInstanceId, target.file, 2],
    ]);

    // The declaration moved down in the current file. The published call site
    // is judged against the published span, so no published edge is dropped.
    const shifted = await build({
        symbol: { ...target, span: { startLine: 11, endLine: 12 } },
        attempted: true,
        validated: true,
        repaired: true,
        startBeforeDefinition: false,
        endTruncated: false,
    });
    assert.ok(shifted);
    assert.deepEqual(shifted.edges, published.edges);
    assert.equal(
        (shifted.warnings ?? []).some((warning) => warning.startsWith("CALL_GRAPH_EDGE_OUTSIDE_SOURCE_SPAN")),
        false,
    );
});

test("buildTestReferences distinguishes recorded call sites from symbol-start fallbacks", async () => {
    const target = {
        symbolKey: "target-key",
        symbolInstanceId: "target-id",
        language: "typescript",
        kind: "function",
        qualifiedName: "target",
        name: "target",
        label: "function target()",
        span: { startLine: 1, endLine: 3 },
        parentQualifiedNamePath: [],
        file: "src/target.ts",
        fileHash: "target-hash",
        extractorVersion: "fixture",
    } as SymbolRecord;
    const recordedTest = {
        ...target,
        symbolKey: "test-recorded-key",
        symbolInstanceId: "test-recorded-id",
        qualifiedName: "testRecorded",
        name: "testRecorded",
        label: "function testRecorded()",
        span: { startLine: 10, endLine: 16 },
        file: "tests/target.test.ts",
    } as SymbolRecord;
    const fallbackTest = {
        ...target,
        symbolKey: "test-fallback-key",
        symbolInstanceId: "test-fallback-id",
        qualifiedName: "testFallback",
        name: "testFallback",
        label: "function testFallback()",
        span: { startLine: 20, endLine: 25 },
        file: "tests/target.test.ts",
    } as SymbolRecord;
    const registry = {
        manifest: { files: [] },
        symbolsByFile: new Map([
            [target.file, [target]],
            ["tests/target.test.ts", [recordedTest, fallbackTest]],
        ]),
        symbolsByInstanceId: new Map([
            [target.symbolInstanceId, target],
            [recordedTest.symbolInstanceId, recordedTest],
            [fallbackTest.symbolInstanceId, fallbackTest],
        ]),
    } as unknown as SymbolRegistry;
    const relationshipManifest = {
        schemaVersion: "relationship_v3",
        symbolRegistryManifestHash: "registry-hash",
        relationshipVersion: "fixture",
        builtAt: "2026-11-23T00:00:00.000Z",
        providerCoverage: [],
        files: [],
    };
    const records: RelationshipRecord[] = [
        {
            sourceKey: recordedTest.symbolKey,
            sourceInstanceId: recordedTest.symbolInstanceId,
            targetKey: target.symbolKey,
            targetInstanceId: target.symbolInstanceId,
            type: "TESTS",
            confidence: "high",
            resolutionAuthority: "direct_binding",
            strategy: "rule",
            file: "tests/target.test.ts",
            span: { startLine: 13, endLine: 13 },
        },
        {
            sourceKey: fallbackTest.symbolKey,
            sourceInstanceId: fallbackTest.symbolInstanceId,
            targetKey: target.symbolKey,
            targetInstanceId: target.symbolInstanceId,
            type: "TESTS",
            confidence: "medium",
            resolutionAuthority: "heuristic_reference",
            strategy: "heuristic",
            file: "tests/target.test.ts",
        },
    ];
    const navigationStore = {
        getRelationships: async () => ({
            status: "ok",
            rootPath: "/repo",
            manifest: relationshipManifest,
            records,
            warnings: [],
        }),
        getResolutionEvidence: async () => ({
            status: "ok",
            rootPath: "/repo",
            manifest: relationshipManifest,
            matches: [],
            warnings: [],
        }),
    };
    const graph = new RelationshipBackedCallGraph({ navigationStore: navigationStore as never });
    const result = await graph.build({
        codebaseRoot: "/repo",
        publicationId: "publication-1",
        navigationRoot: "/state/publication-1/navigation",
        registry,
        registryManifestHash: "registry-hash",
        resolvedSymbol: target,
        direction: "callers",
        depth: 1,
        limit: 20,
    });

    assert.ok(result);
    assert.deepEqual(result.testReferences, [
        {
            file: "tests/target.test.ts",
            symbolId: "test-recorded-id",
            symbolLabel: "function testRecorded()",
            span: { startLine: 10, endLine: 16 },
            site: { file: "tests/target.test.ts", startLine: 13, endLine: 13 },
            siteProvenance: "recorded_call_site",
            targetSymbolId: "target-id",
            kind: "call",
            confidence: 0.95,
        },
        {
            file: "tests/target.test.ts",
            symbolId: "test-fallback-id",
            symbolLabel: "function testFallback()",
            span: { startLine: 20, endLine: 25 },
            site: { file: "tests/target.test.ts", startLine: 20 },
            siteProvenance: "symbol_start_fallback",
            targetSymbolId: "target-id",
            kind: "call",
            confidence: 0.65,
        },
    ]);
});

test("call graph surfaces resolved JSX component references as reference-only exactReferences without fabricating CALLS edges", async () => {
    const card = {
        symbolKey: "card-key",
        symbolInstanceId: "card-id",
        language: "typescript",
        kind: "function",
        qualifiedName: "Card",
        name: "Card",
        label: "function Card()",
        span: { startLine: 1, endLine: 1 },
        parentQualifiedNamePath: [],
        file: "src/ui.tsx",
        fileHash: "card-hash",
        extractorVersion: "fixture",
    } as SymbolRecord;
    const view = {
        symbolKey: "view-key",
        symbolInstanceId: "view-id",
        language: "typescript",
        kind: "function",
        qualifiedName: "View",
        name: "View",
        label: "function View()",
        span: { startLine: 2, endLine: 4 },
        parentQualifiedNamePath: [],
        file: "src/app.tsx",
        fileHash: "view-hash",
        extractorVersion: "fixture",
    } as SymbolRecord;
    const registry = {
        manifest: { files: [] },
        symbolsByFile: new Map([[card.file, [card]], [view.file, [view]]]),
        symbolsByInstanceId: new Map([[card.symbolInstanceId, card], [view.symbolInstanceId, view]]),
    } as unknown as SymbolRegistry;
    const relationshipManifest = {
        schemaVersion: "relationship_v5",
        symbolRegistryManifestHash: "registry-hash",
        relationshipVersion: "fixture",
        builtAt: "2026-12-14T00:00:00.000Z",
        providerCoverage: [],
        files: [],
    };
    const jsxMatch = {
        matchKind: "resolved_target" as const,
        claim: {
            providerId: "satori-typescript-compiler",
            providerVersion: "ts-compiler-v14",
            environmentConfigId: "fixture-env",
            sourceFile: view.file,
            sourceInstanceId: view.symbolInstanceId,
            targetInstanceId: card.symbolInstanceId,
            targetSymbol: card.qualifiedName,
            callSpan: { startLine: 3, endLine: 3, startByte: 40, endByte: 48, startColumn: 10, endColumn: 18 },
            observation: {
                kind: "call" as const,
                calleeName: "Card",
                calleeText: "Card",
                construct: "jsx_component" as const,
                candidates: [{
                    file: card.file,
                    span: { startLine: 1, endLine: 1, startByte: 7, endByte: 39, startColumn: 7, endColumn: 39 },
                    name: card.name,
                    qualifiedName: card.qualifiedName,
                    symbolInstanceId: card.symbolInstanceId,
                }],
            },
            decision: "resolved" as const,
            relationshipType: "REFERENCES" as const,
            resolutionAuthority: "direct_binding" as const,
            proofSteps: [{ kind: "exact_target_definition" as const, subject: card.qualifiedName }],
            dependencyKeys: [],
            flowHops: 0,
        },
    };
    const navigationStore = {
        getRelationships: async () => ({
            status: "ok",
            rootPath: "/repo",
            manifest: relationshipManifest,
            records: [],
            warnings: [],
        }),
        getResolutionEvidence: async (input: { sourceInstanceId?: string }) => ({
            status: "ok",
            rootPath: "/repo",
            manifest: relationshipManifest,
            matches: input.sourceInstanceId ? [] : [jsxMatch],
            warnings: [],
        }),
    };
    const graph = new RelationshipBackedCallGraph({ navigationStore: navigationStore as never });
    const result = await graph.build({
        codebaseRoot: "/repo",
        publicationId: "publication-1",
        navigationRoot: "/state/publication-1/navigation",
        registry,
        registryManifestHash: "registry-hash",
        resolvedSymbol: card,
        direction: "callers",
        depth: 1,
        limit: 20,
    });
    assert.ok(result);
    assert.equal(result.edges.length, 0);
    assert.equal(result.exactReferences?.length, 1);
    assert.equal(result.exactReferences?.[0]?.construct, "jsx_component");
    assert.equal(result.exactReferences?.[0]?.sourceSymbolId, view.symbolInstanceId);
    assert.equal(result.exactReferences?.[0]?.targetSymbolId, card.symbolInstanceId);
    const projected = projectCallGraphEvidence({
        status: "ok",
        path: "/repo",
        symbolRef: { file: card.file, symbolId: card.symbolInstanceId },
        ...result,
    }, { kind: "exact_references", limit: 10 });
    assert.equal(projected.evidenceSummary?.callEdgeCount, 0);
    assert.equal(projected.evidenceSummary?.resolvedExactTargetReferenceCount, 1);
    assert.equal(projected.evidenceSummary?.referenceOnlyOwnerCount, 1);
    assert.equal(projected.evidencePage?.items.length, 1);
});
