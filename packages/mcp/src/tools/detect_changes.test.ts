import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
    buildSymbolRegistry,
    Context,
    Embedding,
    EMBEDDING_NORMALIZATION_POLICY_VERSION,
    JsonNavigationStore,
    readSymbolRegistrySidecar,
    type NavigationResolutionEvidenceMatch,
    type PublicationLease,
    type RelationshipRecord,
    type SymbolRecord,
    type VectorDatabase,
} from "@satori-code/core";
import { ToolHandlers } from "../core/handlers.js";
import { NavigationHandlers } from "../core/navigation-handlers.js";
import { PreparedReadCacheOwner } from "../core/prepared-read-cache-owner.js";
import { prepareRelationshipTraversals } from "../core/prepared-relationship-traversal.js";
import { RelationshipBackedCallGraph } from "../core/relationship-backed-call-graph.js";
import { createSessionWorkspacePolicy } from "../core/session-workspace-policy.js";
import type { CallGraphResponseEnvelope, FileOutlineResponseEnvelope } from "../core/search-types.js";
import type { ToolContext } from "../tools/types.js";
import { detectChangesTool, readCompleteFileOutline } from "./detect_changes.js";
import { runScript } from "../codemode/runner.js";

const symbol = (symbolId: string, startLine: number, endLine: number) => ({
    symbolId, symbolLabel: symbolId, kind: "method", language: "typescript", file: "big.ts", span: { startLine, endLine },
});

test("readCompleteFileOutline follows nextPage so members of a large class reach change seeding", async () => {
    const pages = new Map<number | undefined, FileOutlineResponseEnvelope>([
        [undefined, { status: "ok", path: "/r", file: "big.ts", hasMore: true,
            outline: { symbols: [symbol("Big", 1, 900), symbol("first", 2, 10)] },
            hints: { nextPage: { tool: "file_outline", args: { start_line: 500 } } } } as unknown as FileOutlineResponseEnvelope],
        [500, { status: "ok", path: "/r", file: "big.ts", hasMore: false,
            outline: { symbols: [symbol("Big", 1, 900), symbol("edited", 500, 520)] } } as unknown as FileOutlineResponseEnvelope],
    ]);
    const requested: Array<number | undefined> = [];
    const merged = await readCompleteFileOutline(async startLine => {
        requested.push(startLine);
        return pages.get(startLine)!;
    });

    assert.deepEqual(requested, [undefined, 500]);
    assert.deepEqual(merged.outline?.symbols.map(entry => entry.symbolId), ["Big", "first", "edited"]);
    assert.equal(merged.hasMore, false);
});

test("readCompleteFileOutline stops after cancellation during an outline page", async () => {
    const cancel = new AbortController();
    const reason = new Error("cancel after reading first outline page");
    let requests = 0;
    await assert.rejects(readCompleteFileOutline(async () => {
        requests += 1;
        cancel.abort(reason);
        return { status: "ok", path: "/r", file: "big.ts", hasMore: true,
            outline: { symbols: [] }, hints: { nextPage: { args: { start_line: 500 } } } };
    }, cancel.signal), (error: unknown) => error === reason);
    assert.equal(requests, 1);
});

test("detectChangesTool preserves unprojected uncertainCallReferences and directSeedTestReferences live while public handleCallGraph strips them", async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "satori-detect-changes-e2e-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));

    const seedBase = "export function target() {\n  return 1;\n}\n";
    const callerSource = "import { target } from './seed';\nexport function caller() {\n  return target();\n}\n";
    const testSource = "import { target } from './seed';\ntest('calls target', () => {\n  target();\n});\n";
    const wrapperTestSource = "import { caller } from './caller';\ntest('calls caller', () => {\n  caller();\n});\n";
    fs.writeFileSync(path.join(root, "seed.ts"), seedBase);
    fs.writeFileSync(path.join(root, "caller.ts"), callerSource);
    fs.writeFileSync(path.join(root, "seed.test.ts"), testSource);
    fs.writeFileSync(path.join(root, "wrapper.test.ts"), wrapperTestSource);

    execFileSync("git", ["init", "-q"], { cwd: root });
    execFileSync("git", ["config", "user.email", "fixture@example.invalid"], { cwd: root });
    execFileSync("git", ["config", "user.name", "Fixture"], { cwd: root });
    execFileSync("git", ["add", "."], { cwd: root });
    execFileSync("git", ["commit", "-qm", "base"], { cwd: root });

    // Edit seed.ts in the working tree so detect_changes maps the hunk onto
    // published target() coordinates via baseRef.
    fs.writeFileSync(path.join(root, "seed.ts"), "export function target() {\n  return 2;\n}\n");

    const record = (name: string, file: string, startLine: number, endLine: number, content: string): SymbolRecord => ({
        symbolKey: name,
        symbolInstanceId: name,
        name,
        qualifiedName: name,
        label: `function ${name}()`,
        language: "typescript",
        kind: "function",
        file,
        span: { startLine, endLine, startColumn: 1, endColumn: 1 },
        parentQualifiedNamePath: [],
        fileHash: createHash("sha256").update(content).digest("hex"),
        extractorVersion: "fixture",
    });

    const target = record("target", "seed.ts", 1, 3, seedBase);
    const caller = record("caller", "caller.ts", 2, 4, callerSource);
    const testSym = record("testTarget", "seed.test.ts", 2, 4, testSource);
    const wrapperTestSym = record("testCaller", "wrapper.test.ts", 2, 4, wrapperTestSource);
    const manifest = {
        files: [{ path: "seed.ts" }, { path: "caller.ts" }, { path: "seed.test.ts" }, { path: "wrapper.test.ts" }],
        builtAt: "2026-11-23T00:00:00.000Z",
    };
    const registry = buildSymbolRegistry({
        manifest: manifest as never,
        symbols: [target, caller, testSym, wrapperTestSym],
    });
    const relationships: RelationshipRecord[] = [
        {
            sourceKey: caller.symbolKey,
            sourceInstanceId: caller.symbolInstanceId,
            targetKey: target.symbolKey,
            targetInstanceId: target.symbolInstanceId,
            type: "CALLS",
            confidence: "high",
            resolutionAuthority: "direct_binding",
            strategy: "rule",
            file: caller.file,
            span: { startLine: 3, endLine: 3 },
        },
        {
            sourceKey: testSym.symbolKey,
            sourceInstanceId: testSym.symbolInstanceId,
            targetKey: target.symbolKey,
            targetInstanceId: target.symbolInstanceId,
            type: "TESTS",
            confidence: "high",
            resolutionAuthority: "direct_binding",
            strategy: "rule",
            file: testSym.file,
            span: { startLine: 3, endLine: 3 },
        },
        {
            sourceKey: wrapperTestSym.symbolKey,
            sourceInstanceId: wrapperTestSym.symbolInstanceId,
            targetKey: caller.symbolKey,
            targetInstanceId: caller.symbolInstanceId,
            type: "TESTS",
            confidence: "high",
            resolutionAuthority: "direct_binding",
            strategy: "rule",
            file: wrapperTestSym.file,
            span: { startLine: 3, endLine: 3 },
        },
    ];
    const evidenceMatches: NavigationResolutionEvidenceMatch[] = [
        {
            matchKind: "candidate_target",
            claim: {
                providerId: "typescript",
                providerVersion: "1.0.0",
                environmentConfigId: "fixture-env",
                sourceFile: "caller.ts",
                sourceInstanceId: "caller",
                callSpan: { startLine: 3, endLine: 3, startByte: 40, endByte: 52, startColumn: 2, endColumn: 14 },
                observation: {
                    kind: "call",
                    calleeName: "target",
                    calleeText: "svc.target()",
                    construct: "typed_member_call",
                    candidates: [],
                },
                decision: "ambiguous",
                relationshipType: "CALLS",
                resolutionAuthority: "origin_flow",
                proofSteps: [],
                dependencyKeys: [],
                flowHops: 0,
            },
        },
    ];
    const relationshipManifest = {
        schemaVersion: "relationship_v3",
        symbolRegistryManifestHash: "registry-hash",
        relationshipVersion: "fixture",
        builtAt: "2026-11-23T00:00:00.000Z",
        files: [],
        providerCoverage: [],
    };
    const verifiedRelationships = {
        status: "ok",
        rootPath: root,
        manifestHash: "relationships-hash",
        manifest: relationshipManifest,
    } as const;
    const navigationStore = {
        verifyRelationships: async () => verifiedRelationships,
        getIndexedAdjacency: async () => undefined, // This fixture serves resident relationship records.
        getRelationships: async () => ({
            ...verifiedRelationships,
            records: relationships,
            warnings: [],
        }),
        getResolutionEvidence: async (query: { sourceInstanceId?: string }) => ({
            status: "ok",
            rootPath: root,
            manifestHash: "relationships-hash",
            manifest: relationshipManifest,
            matches: query.sourceInstanceId ? [] : evidenceMatches,
            warnings: [],
        }),
        getSymbols: async () => ({
            status: "ok",
            rootPath: root,
            registry,
            manifestHash: "registry-hash",
        }),
    };
    const graph = new RelationshipBackedCallGraph({ navigationStore: navigationStore as never });
    const lease = {
        id: "pub-1",
        publication: { id: "pub-1", canonicalRoot: root, createdAt: "2026-11-23T00:00:00.000Z" },
        release: () => undefined,
    } as unknown as PublicationLease;
    const preparedReadCacheOwner = new PreparedReadCacheOwner({
        getCurrentPublication: () => lease,
        getPublicationNavigationAddress: () => ({ publicationId: lease.id, navigationRoot: root }),
        navigationStore: navigationStore as never,
        clock: { now: Date.now },
    });
    const host = Object.assign(Object.create(ToolHandlers.prototype), {
        preparedReadCacheOwner,
        loadTraversalRelationships: preparedReadCacheOwner.loadTraversalRelationships.bind(preparedReadCacheOwner),
        prepareNavigationRead: async () => ({ state: "ready", root: { path: root }, publication: lease }),
        acquirePublicationLease: () => lease,
        isPublicationAdmitted: async () => true,
        getPublicationNavigationStatus: async () => "valid",
        isPartialIndexNavigationUnavailable: () => false,
        withProofDebugHint: (payload: unknown) => payload,
        normalizeRelativeFilePath: (file: string) => file,
        stringifyToolJson: JSON.stringify,
        touchWatchedCodebase: async () => undefined,
        isCallGraphLanguageSupported: () => true,
        getOutlineStatusForLanguage: () => "ok",
        loadPreparedNavigationSymbolsByFile: async (_prepared: unknown, file: string) => ({
            status: "ok",
            registry,
            manifestHash: "registry-hash",
            symbols: registry.symbolsByFile.get(file) ?? [],
        }),
        loadPreparedNavigationCompatibility: async () => ({
            relationships: {
                status: "ok",
                manifestHash: "relationships-hash",
                manifest: relationshipManifest,
                records: relationships,
                warnings: [],
            },
        }),
        loadPreparedNavigationAnalysisEvidence: async () => ({ status: "ok", analysisByFile: new Map() }),
        getPublicationNavigationAddress: () => ({ publicationId: "pub-1", navigationRoot: root }),
        buildRegistrySymbolCallGraphHint: (symbol: SymbolRecord) => ({
            supported: true,
            symbolRef: { file: symbol.file, symbolId: symbol.symbolInstanceId },
        }),
        buildOutlineSpanWarningCodes: () => [],
        buildRelationshipBackedCallGraph: graph.build.bind(graph),
        buildCallerTestReferences: graph.resolveTestReferencesForTargets.bind(graph),
        readFileMaxBytes: 1024 * 1024,
        toolResponseBuilders: {
            buildInvalidFileOutlineRequestPayload: (_root: string, _file: string, message: string) => {
                throw new Error(message);
            },
            buildInvalidCallGraphRequestPayload: (_ctx: unknown, message: string) => {
                throw new Error(message);
            },
        },
    });
    const navigationHandlers = new NavigationHandlers(host);
    const toolHandlers = Object.assign(Object.create(ToolHandlers.prototype), {
        navigationHandlers,
        resolveIndexedRoot: () => root,
    }) as ToolHandlers;
    const workspacePolicy = createSessionWorkspacePolicy({
        roots: [root],
        homeDirectory: os.homedir(),
        stateRoot: path.join(root, "state"),
    });

    // Public handleCallGraph still projects/strips exactReferences & testReferences
    const publicGraphResponse = await toolHandlers.handleCallGraph(
        {
            path: root,
            symbolRef: { file: "seed.ts", symbolId: "target" },
            direction: "callers",
            depth: 1,
            limit: 20,
        },
        workspacePolicy,
        undefined,
        { publishedSource: Buffer.from(seedBase) },
    );
    const publicGraph = JSON.parse(publicGraphResponse.content[0].text) as CallGraphResponseEnvelope;
    assert.equal(publicGraph.status, "ok");
    assert.equal(publicGraph.exactReferences, undefined);
    assert.equal(publicGraph.testReferences, undefined);
    assert.equal(publicGraph.evidenceSummary?.testReferenceCount, 1);
    assert.equal(publicGraph.evidenceSummary?.ambiguousTargetReferenceCount, 1);

    // Live detectChangesTool.execute receives unprojected graph payload and
    // surfaces BOTH uncertainCallReferences and directSeedTestReferences.
    const ctx = {
        workspacePolicy,
        toolHandlers,
        capabilities: { getConfig: () => ({ executionProfile: "local-only" }) },
    } as unknown as ToolContext;
    const response = await detectChangesTool.execute({ path: root, baseRef: "HEAD", depth: 2, limit: 20 }, ctx);
    assert.equal(response.isError, undefined);
    const result = JSON.parse(response.content[0].text);
    assert.equal(result.status, "ok");
    assert.deepEqual(result.seeds.map((seed: { symbolId: string }) => seed.symbolId), ["target"]);
    assert.deepEqual(result.impacted.map((node: { symbolId: string }) => node.symbolId), ["caller"]);
    assert.equal(result.uncertainCallReferences.length, 1);
    assert.equal(result.uncertainCallReferences[0]?.calleeText, "svc.target()");
    assert.deepEqual(result.directSeedTestReferences, [
        {
            seedSymbolId: "target",
            file: "seed.test.ts",
            symbolId: "testTarget",
            symbolLabel: "function testTarget()",
            span: { startLine: 2, endLine: 4 },
            siteProvenance: "recorded_call_site",
            callSite: { file: "seed.test.ts", startLine: 3, endLine: 3 },
            confidence: 0.95,
        },
    ]);
    assert.equal(result.testReferenceCoverage.scope, "direct_seed_persisted_tests_only");
    assert.equal(result.testReferenceCoverage.exhaustive, false);
    assert.equal(result.testReferenceCoverage.returnedCount, 1);
    assert.equal(result.indirectTestReferences, undefined);

    // Opt-in includeIndirectTests=true agrees between direct MCP and compact CodeMode.
    const indirectArgs = { path: root, baseRef: "HEAD", depth: 2, limit: 20, includeIndirectTests: true };
    const directIndirectResponse = await detectChangesTool.execute(indirectArgs, ctx);
    assert.equal(directIndirectResponse.isError, undefined);
    const directIndirect = JSON.parse(directIndirectResponse.content[0].text);
    assert.equal(directIndirect.indirectTestReferences.length, 1);
    assert.deepEqual(directIndirect.indirectTestReferences[0], {
        seedSymbolId: "target",
        callerSymbolId: "caller",
        callerFile: "caller.ts",
        callerSymbolLabel: "function caller()",
        distance: 1,
        evidenceClass: "proof_backed",
        callerChain: [
            {
                callerSymbolId: "caller",
                calleeSymbolId: "target",
                site: { file: "caller.ts", startLine: 3, endLine: 3 },
                strategy: "rule",
                confidence: 0.95,
                resolutionAuthority: "direct_binding",
            },
        ],
        file: "wrapper.test.ts",
        symbolId: "testCaller",
        symbolLabel: "function testCaller()",
        span: { startLine: 2, endLine: 4 },
        siteProvenance: "recorded_call_site",
        callSite: { file: "wrapper.test.ts", startLine: 3, endLine: 3 },
        confidence: 0.95,
    });
    assert.equal(directIndirect.indirectTestReferenceCoverage.scope, "impacted_caller_persisted_tests_only");
    assert.equal(directIndirect.indirectTestReferenceCoverage.returnedCount, 1);

    const codeModeResponse = await runScript({
        code: `return await tools.detect_changes(${JSON.stringify(indirectArgs)});`,
        callSessionTool: async (name, toolArgs) => {
            assert.equal(name, "detect_changes");
            return detectChangesTool.execute(toolArgs as Record<string, unknown>, ctx);
        },
    });
    assert.equal(codeModeResponse.isError, undefined, codeModeResponse.content[0]?.text);
    assert.deepEqual(JSON.parse(codeModeResponse.content[0]!.text), directIndirect);
});

test("detect_changes surfaces direct and indirect TypeScript tests derived from compiler-backed CALLS", async (t) => {
    const tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "satori-detect-ts-tests-")));
    const root = path.join(tempRoot, "repo");
    fs.mkdirSync(root, { recursive: true });

    const leafBase = "export function leaf(x: number): number {\n  return x + 1;\n}\n";
    const leafEdited = "export function leaf(x: number): number {\n  return x + 2;\n}\n";
    const wrapperSource = 'import { leaf } from "./leaf";\nexport function wrapper(x: number): number {\n  return leaf(x);\n}\n';
    const leafTestSource = 'import { leaf } from "../src/leaf";\nexport function testLeaf() {\n  return leaf(1);\n}\n';
    const wrapperTestSource = 'import { wrapper } from "../src/wrapper";\nexport function testWrapper() {\n  return wrapper(2);\n}\n';
    const sources: Record<string, string> = {
        "tsconfig.json": JSON.stringify({
            compilerOptions: {
                target: "ES2022",
                module: "NodeNext",
                moduleResolution: "NodeNext",
                strict: true,
                noEmit: true,
            },
            include: ["src/**/*.ts", "tests/**/*.ts"],
        }),
        "src/leaf.ts": leafBase,
        "src/wrapper.ts": wrapperSource,
        "tests/leaf.test.ts": leafTestSource,
        "tests/wrapper.test.ts": wrapperTestSource,
    };

    for (const [rel, content] of Object.entries(sources)) {
        const full = path.join(root, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content);
    }
    execFileSync("git", ["init", "-q"], { cwd: root });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: root });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
    execFileSync("git", ["add", "."], { cwd: root });
    execFileSync("git", ["commit", "-q", "-m", "base"], { cwd: root });

    class FixtureEmbedding extends Embedding {
        protected maxTokens = 8192;
        getDimension() { return 4; }
        getProvider() { return "fixture"; }
        getIdentity() {
            return {
                provider: "fixture",
                model: "fixture",
                dimension: 4,
                artifactDigest: null,
                normalizationPolicy: EMBEDDING_NORMALIZATION_POLICY_VERSION,
            };
        }
        async detectDimension() { return 4; }
        async embedQuery() { return { vector: [1, 0, 0, 0], dimension: 4 }; }
        async embedDocuments(texts: string[]) { return Promise.all(texts.map(() => this.embedQuery())); }
    }

    const req = createRequire(import.meta.url);
    const { NativeVectorDatabase } = req("@satori-code/core/native") as {
        NativeVectorDatabase: new (config: { databasePath: string }) => VectorDatabase & { close(): Promise<void> };
    };
    const database = new NativeVectorDatabase({ databasePath: path.join(tempRoot, "vectors") });
    const context = new Context({
        embedding: new FixtureEmbedding(),
        vectorDatabase: database,
        semanticAnalyzer: {
            supportsLanguage: () => false,
            analyze: async (input) => ({ language: input.language, occurrencesByFile: new Map() }),
        },
    });
    t.after(async () => {
        await context.dispose();
        await database.close();
        fs.rmSync(tempRoot, { recursive: true, force: true });
    });

    await context.indexCodebase(root);
    const current = context.getCurrentPublication(root);
    assert.ok(current);
    const navAddress = context.getPublicationNavigationAddress(current);
    assert.ok(navAddress);

    const navigationStore = new JsonNavigationStore();
    const registryRead = await readSymbolRegistrySidecar({
        normalizedRootPath: root,
        publicationId: navAddress.publicationId,
        navigationRoot: navAddress.navigationRoot,
    });
    assert.equal(registryRead.status, "ok");
    if (registryRead.status !== "ok") throw new Error("Missing symbol registry");
    const relRead = await navigationStore.getRelationships({
        normalizedRootPath: root,
        publicationId: navAddress.publicationId,
        navigationRoot: navAddress.navigationRoot,
        expectedSymbolRegistryManifestHash: registryRead.manifestHash,
    });
    assert.equal(relRead.status, "ok");
    if (relRead.status !== "ok") throw new Error("Missing relationships");
    assert.equal(relRead.records.filter((record) => record.type === "TESTS").length, 2);

    // Prepared traversal differential on the real published store: persist a
    // snapshot with a reopened writer, then require the indexed gate from a
    // fresh reader to project the same traversals as the full-records gate
    // for `leaf` (called by wrapper and testLeaf before the edit below) and
    // for `wrapper`, whose callers (testWrapper) and callees (leaf) are both
    // nonempty, including one-sided requests where the opposite direction
    // must not be prepared.
    const snapshotWriter = new JsonNavigationStore({ persistentSnapshots: true });
    const publicationInput = {
        normalizedRootPath: root,
        publicationId: navAddress.publicationId,
        navigationRoot: navAddress.navigationRoot,
        expectedSymbolRegistryManifestHash: registryRead.manifestHash,
    };
    assert.equal((await snapshotWriter.getManifest(publicationInput)).status, "ok");
    assert.equal((await snapshotWriter.verifyRelationships({
        ...publicationInput,
        expectedRelationshipManifestHash: relRead.manifestHash,
    })).status, "ok");
    assert.equal((await snapshotWriter.getRelationshipAdjacency(publicationInput)).status, "ok");
    await snapshotWriter.drainPendingSnapshotWrites();

    const reopenedReader = new JsonNavigationStore({ persistentSnapshots: true });
    const indexedGate = await reopenedReader.getIndexedAdjacency(publicationInput);
    if (!indexedGate || indexedGate.status !== "ok") {
        assert.fail("reopened snapshot must serve an indexed traversal gate");
    }
    assert.equal(reopenedReader.hasResidentRelationships(publicationInput), false);
    const leafTarget = registryRead.registry.symbols.find((symbol) => symbol.name === "leaf");
    assert.ok(leafTarget);
    const traversalInput = {
        rootPath: root,
        publicationId: navAddress.publicationId,
        navigationRoot: navAddress.navigationRoot,
        registryManifestIdentity: registryRead.manifestHash,
        registry: registryRead.registry,
        target: leafTarget,
    };
    const recordsTraversals = await prepareRelationshipTraversals({ ...traversalInput, gate: relRead });
    const indexedTraversals = await prepareRelationshipTraversals({ ...traversalInput, gate: indexedGate });
    assert.ok(recordsTraversals);
    assert.ok(recordsTraversals.callers.edges.some((edge) => edge.dstSymbolId === leafTarget.symbolInstanceId));
    assert.deepEqual(indexedTraversals, recordsTraversals);

    const wrapperTarget = registryRead.registry.symbols.find((symbol) => symbol.name === "wrapper");
    assert.ok(wrapperTarget);
    const wrapperInput = { ...traversalInput, target: wrapperTarget };
    const wrapperRecords = await prepareRelationshipTraversals({ ...wrapperInput, gate: relRead });
    const wrapperIndexed = await prepareRelationshipTraversals({ ...wrapperInput, gate: indexedGate });
    assert.ok(wrapperRecords);
    assert.ok(wrapperRecords.callers.edges.some((edge) => edge.dstSymbolId === wrapperTarget.symbolInstanceId));
    assert.ok(wrapperRecords.callees.edges.some((edge) => edge.srcSymbolId === wrapperTarget.symbolInstanceId));
    assert.deepEqual(wrapperIndexed, wrapperRecords);

    const emptyDirection = { edges: [], availableCount: 0, suppressedCount: 0, suppressionNotes: [] };
    const wrapperIndexedCallersOnly = await prepareRelationshipTraversals({
        ...wrapperInput, gate: indexedGate, include: { callers: true, callees: false },
    });
    assert.deepEqual(wrapperIndexedCallersOnly?.callers, wrapperRecords.callers);
    assert.deepEqual(wrapperIndexedCallersOnly?.callees, emptyDirection);
    const wrapperIndexedCalleesOnly = await prepareRelationshipTraversals({
        ...wrapperInput, gate: indexedGate, include: { callers: false, callees: true },
    });
    assert.deepEqual(wrapperIndexedCalleesOnly?.callees, wrapperRecords.callees);
    assert.deepEqual(wrapperIndexedCalleesOnly?.callers, emptyDirection);
    const wrapperRecordsCallersOnly = await prepareRelationshipTraversals({
        ...wrapperInput, gate: relRead, include: { callers: true, callees: false },
    });
    assert.deepEqual(wrapperRecordsCallersOnly, wrapperIndexedCallersOnly);
    const wrapperRecordsCalleesOnly = await prepareRelationshipTraversals({
        ...wrapperInput, gate: relRead, include: { callers: false, callees: true },
    });
    assert.deepEqual(wrapperRecordsCalleesOnly, wrapperIndexedCalleesOnly);

    fs.writeFileSync(path.join(root, "src/leaf.ts"), leafEdited);

    const graph = new RelationshipBackedCallGraph({ navigationStore });
    const lease = {
        id: navAddress.publicationId,
        publication: { id: navAddress.publicationId, canonicalRoot: root, createdAt: "2026-12-14T00:00:00.000Z" },
        release: () => undefined,
    } as unknown as PublicationLease;
    const preparedReadCacheOwner = new PreparedReadCacheOwner({
        getCurrentPublication: () => lease,
        getPublicationNavigationAddress: () => navAddress,
        navigationStore,
        clock: { now: Date.now },
    });
    const host = Object.assign(Object.create(ToolHandlers.prototype), {
        preparedReadCacheOwner,
        loadTraversalRelationships: preparedReadCacheOwner.loadTraversalRelationships.bind(preparedReadCacheOwner),
        prepareNavigationRead: async () => ({ state: "ready", root: { path: root }, publication: lease }),
        acquirePublicationLease: () => lease,
        isPublicationAdmitted: async () => true,
        getPublicationNavigationStatus: async () => "valid",
        isPartialIndexNavigationUnavailable: () => false,
        withProofDebugHint: (payload: unknown) => payload,
        normalizeRelativeFilePath: (file: string) => file,
        stringifyToolJson: JSON.stringify,
        touchWatchedCodebase: async () => undefined,
        isCallGraphLanguageSupported: () => true,
        getOutlineStatusForLanguage: () => "ok",
        loadPreparedNavigationSymbolsByFile: async (_prepared: unknown, file: string) => ({
            status: "ok",
            registry: registryRead.registry,
            manifestHash: registryRead.manifestHash,
            symbols: registryRead.registry.symbolsByFile.get(file) ?? [],
        }),
        loadPreparedNavigationCompatibility: async () => ({
            relationships: {
                status: "ok",
                manifestHash: relRead.manifestHash,
                manifest: relRead.manifest,
                records: relRead.records,
                warnings: relRead.warnings,
            },
        }),
        loadPreparedNavigationAnalysisEvidence: async () => ({ status: "ok", analysisByFile: new Map() }),
        getPublicationNavigationAddress: () => navAddress,
        buildRegistrySymbolCallGraphHint: (symbol: SymbolRecord) => ({
            supported: true,
            symbolRef: { file: symbol.file, symbolId: symbol.symbolInstanceId },
        }),
        buildOutlineSpanWarningCodes: () => [],
        buildRelationshipBackedCallGraph: graph.build.bind(graph),
        buildCallerTestReferences: graph.resolveTestReferencesForTargets.bind(graph),
        readFileMaxBytes: 1024 * 1024,
        toolResponseBuilders: {
            buildInvalidFileOutlineRequestPayload: (_root: string, _file: string, message: string) => {
                throw new Error(message);
            },
            buildInvalidCallGraphRequestPayload: (_ctx: unknown, message: string) => {
                throw new Error(message);
            },
        },
    });
    const navigationHandlers = new NavigationHandlers(host);
    const toolHandlers = Object.assign(Object.create(ToolHandlers.prototype), {
        navigationHandlers,
        resolveIndexedRoot: () => root,
    }) as ToolHandlers;
    const workspacePolicy = createSessionWorkspacePolicy({
        roots: [root],
        homeDirectory: os.homedir(),
        stateRoot: path.join(tempRoot, "state"),
    });
    const ctx = {
        workspacePolicy,
        toolHandlers,
        capabilities: { getConfig: () => ({ executionProfile: "local-only" }) },
    } as unknown as ToolContext;

    const response = await detectChangesTool.execute(
        { path: root, baseRef: "HEAD", depth: 2, limit: 20, includeIndirectTests: true },
        ctx,
    );
    assert.equal(response.isError, undefined, response.content[0]?.text);
    const result = JSON.parse(response.content[0]!.text);
    assert.equal(result.status, "ok");
    assert.deepEqual(
        result.directSeedTestReferences.map((entry: { file: string }) => entry.file),
        ["tests/leaf.test.ts"],
    );
    assert.deepEqual(
        result.indirectTestReferences.map((entry: { file: string; callerFile: string }) => [entry.file, entry.callerFile]),
        [["tests/wrapper.test.ts", "src/wrapper.ts"]],
    );
});
