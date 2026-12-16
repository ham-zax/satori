import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import {
    buildSymbolRecordsForFile, buildSymbolRegistry, createLanguageAnalysisService,
    type PublicationLease, type SymbolRecord, type SymbolRegistry,
} from "@satori-code/core";
import { ToolHandlers } from "../core/handlers.js";
import { NavigationHandlers } from "../core/navigation-handlers.js";
import { buildRegistryFileOutlinePayload } from "../core/registry-file-outline.js";
import { parseSearchOperators } from "../core/search-query-planning.js";
import { createSessionWorkspacePolicy } from "../core/session-workspace-policy.js";
import {
    findReferencesInputSchema,
    findReferencesTool,
} from "./find_references.js";
import type { ToolContext } from "./types.js";

test("find_references cancellation stops source scanning and releases the publication lease", async (t) => {
    const root = fs.mkdtempSync(path.resolve("satori-find-references-test-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const files = Array.from({ length: 32 }, (_, i) => `${String(i).padStart(2, "0")}.ts`);
    for (const file of files) fs.writeFileSync(path.join(root, file), "request();\n");
    const target = {
        symbolInstanceId: "target", name: "request", file: files[0]!, language: "typescript",
        kind: "function", label: "request", qualifiedName: "request", parentQualifiedNamePath: [],
        span: { startLine: 1, endLine: 1 },
        symbolKey: "target", fileHash: "fixture", extractorVersion: "fixture",
    } as SymbolRecord;
    const registry = {
        manifest: { files: files.map((file) => ({ path: file })) },
        symbolsByFile: new Map([[target.file, [target]]]),
    } as unknown as SymbolRegistry;
    let released = false;
    let published = false;
    let sourceReads = 0;
    const controller = new AbortController();
    const abortReason = new Error("deterministic scan cancellation");
    const lease = {
        id: "publication-1", publication: { id: "publication-1", canonicalRoot: root },
        release: () => { released = true; },
    } as PublicationLease;
    const policy = createSessionWorkspacePolicy({ roots: [root], homeDirectory: path.dirname(root), stateRoot: path.join(root, "state") });
    const navigationHandlers = new NavigationHandlers({
        prepareNavigationRead: async () => ({ state: "ready", root: { path: root }, publication: lease }),
        acquirePublicationLease: () => lease,
        isPublicationAdmitted: () => true,
        getPublicationNavigationStatus: async () => "valid",
        loadPreparedNavigationManifest: async () => ({ status: "ok", registry }),
        normalizeRelativeFilePath: (file: string) => file,
        touchWatchedCodebase: async () => { published = true; },
        stringifyToolJson: JSON.stringify,
    } as unknown as ConstructorParameters<typeof NavigationHandlers>[0]);
    const toolHandlers = {
        navigationHandlers,
        handleFindReferences: ToolHandlers.prototype.handleFindReferences,
    } as unknown as ToolHandlers;
    const ctx = {
        toolHandlers,
        requestSignal: controller.signal,
        workspacePolicy: {
            ...policy,
            authorizePath(file: string) {
                sourceReads += 1;
                controller.abort(abortReason);
                return policy.authorizePath(file);
            },
        },
    } as unknown as ToolContext;
    await assert.rejects(findReferencesTool.execute({
        path: root, symbolRef: { file: target.file, symbolId: "target" },
    }, ctx), (error: unknown) => error === abortReason);
    assert.equal(released, true);
    assert.equal(published, false);
    assert.equal(sourceReads, 1);
});

test("find_references schema requires canonical symbol target and safe repo-relative scope", () => {
    assert.equal(findReferencesInputSchema.safeParse({
        path: path.resolve("/tmp/repo"),
        symbolRef: { file: "src/target.ts", symbolId: "target" },
        subtree: "src",
        includePaths: ["src/app"],
        excludePaths: ["src/generated"],
    }).success, true);

    assert.equal(findReferencesInputSchema.safeParse({
        path: path.resolve("/tmp/repo"),
        symbolRef: { file: "/tmp/repo/src/../outside.ts", symbolId: "target" },
    }).success, false);

    assert.equal(findReferencesInputSchema.safeParse({
        path: path.resolve("/tmp/repo"),
        symbolRef: { file: "src/target.ts", symbolId: "target" },
        subtree: "../escape",
    }).success, false);
});

test("find_references documents Publication-hash-bound completeness", () => {
    const description = findReferencesTool.description({} as ToolContext);
    assert.match(description, /Publication content hash/i);
    assert.match(description, /changed\/unverified source/i);
    assert.match(description, /coverage=partial/i);
});

test("find_references dispatches through the authorized root without provider retrieval", async () => {
    const root = path.resolve("/tmp/repo");
    let dispatched: unknown;
    const ctx = {
        workspacePolicy: {
            authorizeRoot(requested: string) {
                assert.equal(requested, root);
                return { canonicalPath: root };
            },
        },
        toolHandlers: {
            async handleFindReferences(args: unknown) {
                dispatched = args;
                return {
                    content: [{ type: "text", text: JSON.stringify({ status: "ok", rankingIndependent: true }) }],
                };
            },
        },
    } as unknown as ToolContext;

    const response = await findReferencesTool.execute({
        path: root,
        symbolRef: { file: "src/target.ts", symbolId: "target" },
        subtree: "src",
        excludePaths: ["src/generated"],
        limit: 25,
    }, ctx);

    assert.equal(response.isError, undefined);
    assert.deepEqual(dispatched, {
        path: root,
        symbolRef: { file: "src/target.ts", symbolId: "target" },
        subtree: "src",
        excludePaths: ["src/generated"],
        limit: 25,
    });
});

test("find_references pages through every occurrence with a scope-bound cursor", async (t) => {
    const root = fs.mkdtempSync(path.resolve("satori-find-references-test-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const files = ["a.ts", "b.ts", "c.ts"];
    for (const file of files) fs.writeFileSync(path.join(root, file), "request();\nrequest();\n");
    const target = {
        symbolInstanceId: "target", name: "request", file: files[0]!, language: "typescript",
        kind: "function", label: "request", qualifiedName: "request", parentQualifiedNamePath: [],
        span: { startLine: 1, endLine: 1 },
        symbolKey: "target", fileHash: "fixture", extractorVersion: "fixture",
    } as SymbolRecord;
    const registry = {
        manifest: { files: files.map((file) => ({ path: file })) },
        symbolsByFile: new Map([[target.file, [target]]]),
    } as unknown as SymbolRegistry;
    const lease = {
        id: "publication-1", publication: { id: "publication-1", canonicalRoot: root },
        release: () => {},
    } as PublicationLease;
    const policy = createSessionWorkspacePolicy({ roots: [root], homeDirectory: path.dirname(root), stateRoot: path.join(root, "state") });
    const navigationHandlers = new NavigationHandlers({
        prepareNavigationRead: async () => ({ state: "ready", root: { path: root }, publication: lease }),
        acquirePublicationLease: () => lease,
        isPublicationAdmitted: () => true,
        getPublicationNavigationStatus: async () => "valid",
        loadPreparedNavigationManifest: async () => ({ status: "ok", registry }),
        normalizeRelativeFilePath: (file: string) => file,
        touchWatchedCodebase: async () => {},
        stringifyToolJson: JSON.stringify,
        readFileMaxBytes: 1024 * 1024,
    } as unknown as ConstructorParameters<typeof NavigationHandlers>[0]);
    const ctx = {
        toolHandlers: {
            navigationHandlers,
            handleFindReferences: ToolHandlers.prototype.handleFindReferences,
        } as unknown as ToolHandlers,
        workspacePolicy: policy,
    } as unknown as ToolContext;
    const call = async (args: Record<string, unknown>) => {
        const response = await findReferencesTool.execute({
            path: root, symbolRef: { file: target.file, symbolId: "target" }, ...args,
        }, ctx);
        return { isError: response.isError, payload: JSON.parse(response.content[0]!.text as string) };
    };

    const unpaged = await call({});
    assert.equal(unpaged.payload.references.length, 6);
    assert.equal(unpaged.payload.nextCursor, undefined);
    const occurrences = [];
    let args: Record<string, unknown> = { limit: 4 };
    for (;;) {
        const page = await call(args);
        assert.equal(page.payload.status, "ok");
        assert.equal(page.payload.nextOffset, undefined);
        occurrences.push(...page.payload.references);
        if (!page.payload.nextCursor) break;
        assert.equal(page.payload.hints.nextPage.args.cursor, page.payload.nextCursor);
        args = page.payload.hints.nextPage.args;
        delete args.path;
        delete args.symbolRef;
    }
    assert.deepEqual(occurrences, unpaged.payload.references);

    const first = await call({ limit: 4 });
    const crossScope = await call({ limit: 4, excludePaths: ["c.ts"], cursor: first.payload.nextCursor });
    assert.equal(crossScope.isError, true);
    assert.equal(crossScope.payload.status, "not_found");
    assert.equal(crossScope.payload.reason, "invalid_continuation");
    assert.match(crossScope.payload.message, /without the cursor/);
});

test("returned object methods have distinct exact identities and scoped source occurrences", async (t) => {
    const root = fs.mkdtempSync(path.resolve("satori-find-references-test-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const factoryFile = "runtime factories.ts";
    const interfaceFile = "session.ts";
    const name = "installWorkspaceTemplateWithOutcome";
    const label = `method ${name}`;
    const files = [
        { path: factoryFile, content: [
            `export function createAppRuntime() {
                const local = { async recoveryOnly() {} };
                void local;
                function makeTx() {
                    return { async ${name}() { return "nested"; } };
                }
                const makePreview = () => ({ async ${name}() { return "local"; } });
                return { async ${name}() { return "installed"; } };
            }`,
            `export function createPreviewRuntime() { return { async ${name}() { return "preview"; } }; }`,
        ].join("\n") },
        { path: interfaceFile, content: `export interface WorkspaceSession { ${name}(): Promise<string>; }\n` },
    ];
    const analyzer = createLanguageAnalysisService();
    const symbols: SymbolRecord[] = [];
    const manifestFiles = [];
    for (const { path: file, content } of files) {
        fs.writeFileSync(path.join(root, file), content);
        const analysis = await analyzer.analyze({ content, relativePath: file, language: "typescript" });
        const fileHash = sha256(content);
        const records = buildSymbolRecordsForFile({
            relativePath: file, language: "typescript", content, fileHash, extractorVersion: "fixture",
            chunks: [...analysis.chunks], extractedSymbols: analysis.symbols,
        });
        manifestFiles.push({ path: file, hash: fileHash, symbolCount: records.length });
        symbols.push(...records);
    }
    const registry = buildSymbolRegistry({ manifest: { files: manifestFiles } as never, symbols });
    const lease = {
        id: "publication-1", publication: { id: "publication-1", canonicalRoot: root }, release: () => {},
    } as PublicationLease;
    const policy = createSessionWorkspacePolicy({ roots: [root], homeDirectory: path.dirname(root), stateRoot: path.join(root, "state") });
    const handlers = new NavigationHandlers({
        prepareNavigationRead: async () => ({ state: "ready", root: { path: root }, publication: lease }),
        acquirePublicationLease: () => lease,
        isPublicationAdmitted: () => true,
        getPublicationNavigationStatus: async () => "valid",
        loadPreparedNavigationManifest: async () => ({ status: "ok", registry }),
        normalizeRelativeFilePath: (file: string) => file,
        touchWatchedCodebase: async () => {},
        stringifyToolJson: JSON.stringify,
        readFileMaxBytes: 1024 * 1024,
    } as unknown as ConstructorParameters<typeof NavigationHandlers>[0]);
    const find = async (file: string, ref: { symbolLabel: string } | { symbolId: string } = { symbolLabel: label }) => {
        const result = await handlers.handleFindReferences({ path: root, symbolRef: { file, ...ref } }, policy);
        return JSON.parse(result.content[0]!.text);
    };
    const exactOutline = (symbolLabelExact: string) => buildRegistryFileOutlinePayload({
        codebaseRoot: root, file: factoryFile, symbols: registry.symbolsByFile.get(factoryFile) ?? [],
        resolveMode: "exact", symbolLabelExact, publishedSpans: true, limitSymbols: 10,
        buildCallGraphHint: () => ({ supported: false, reason: "missing_symbol" }),
        buildOutlineSpanWarningCodes: () => [], readSourceLines: async () => undefined,
    });
    const outline = await exactOutline(label);
    assert.equal(outline.status, "ambiguous");
    assert.ok(outline.outline);
    const methods = outline.outline.symbols;
    assert.deepEqual(methods.map(symbol => [symbol.qualifiedName, symbol.parentResolution]), [
        [`createAppRuntime.makeTx.${name}`, "resolved"],
        [`createAppRuntime.makePreview.${name}`, "resolved"],
        [`createAppRuntime.${name}`, "resolved"],
        [`createPreviewRuntime.${name}`, "resolved"],
    ]);
    assert.equal(new Set(methods.map(symbol => symbol.symbolId)).size, 4);
    assert.equal((await find(factoryFile)).reason, "ambiguous_symbol");
    for (const method of methods) {
        const result = await find(factoryFile, { symbolId: method.symbolId });
        assert.equal(result.status, "ok");
        assert.equal(result.target.qualifiedName, method.qualifiedName);
    }

    const localLabel = "method recoveryOnly";
    for (const miss of [await find(factoryFile, { symbolLabel: localLabel }), await exactOutline(localLabel)]) {
        assert.equal(miss.status, "not_found");
        assert.equal(miss.reason, "missing_symbol");
        const action = miss.recommendedNextAction;
        assert.equal(action?.tool, "search_codebase");
        assert.equal(action.args.path, root);
        const operators = parseSearchOperators(action.args.query);
        assert.deepEqual(operators.path, [factoryFile]);
        assert.deepEqual(operators.must, ["recoveryOnly"]);
    }
    assert.equal((await find(factoryFile, { symbolId: "unknown-id" })).recommendedNextAction, undefined);

    const control = await find(interfaceFile);
    assert.equal(control.status, "ok");
    assert.equal(control.recommendedNextAction, undefined);
    assert.equal(control.target.qualifiedName, `WorkspaceSession.${name}`);
    assert.deepEqual(control.references.map((ref: { file: string; owningSymbol: { symbolId: string }; evidenceClass: string }) => [
        ref.file, ref.owningSymbol.symbolId, ref.evidenceClass,
    ]), [
        ...methods.map(method => [factoryFile, method.symbolId, "published_source_text"]),
        [interfaceFile, control.target.symbolId, "published_source_text"],
    ]);
});

function sha256(value: string): string {
    return crypto.createHash("sha256").update(value).digest("hex");
}

/** The racy-timestamp margin sourceDigestFor applies to a stat witness. */
const SOURCE_DIGEST_RACY_MARGIN_MS = 2_000;

type SourceDigestProbe = {
    sourceDigestFor(
        codebaseRoot: string,
        relativeFilePath: string,
        sourceRead: { bytes: Buffer; observedStat: fs.Stats },
        nowMs?: number,
    ): string;
};

/** sourceDigestFor touches no host state, so an empty host is enough to probe it. */
function sourceDigestProbe(): SourceDigestProbe {
    return new NavigationHandlers(
        {} as unknown as ConstructorParameters<typeof NavigationHandlers>[0],
    ) as unknown as SourceDigestProbe;
}

/**
 * A stat witness with no file behind it. A real file cannot be aged: every
 * write and every utimesSync refreshes ctime, so only a synthetic witness can
 * exercise the aged branch deterministically.
 */
function statWitness(overrides: Partial<Record<"dev" | "ino" | "size" | "mtimeMs" | "ctimeMs", number>> = {}): fs.Stats {
    return {
        dev: 1, ino: 42, size: 11, mtimeMs: 1_000_000, ctimeMs: 1_000_000,
        ...overrides,
    } as unknown as fs.Stats;
}

/**
 * One published root whose only file is `a.ts`, plus the find_references entry
 * point that serves it. The Publication content hash is the hash of `content`,
 * so any later byte change is observable as source_changed.
 */
function digestFixture(t: TestContext, content: string) {
    const root = fs.mkdtempSync(path.resolve("satori-find-references-digest-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const file = path.join(root, "a.ts");
    fs.writeFileSync(file, content);
    const target = {
        symbolInstanceId: "target", name: "request", file: "a.ts", language: "typescript",
        kind: "function", label: "request", qualifiedName: "request", parentQualifiedNamePath: [],
        span: { startLine: 1, endLine: 1 },
        symbolKey: "target", fileHash: "fixture", extractorVersion: "fixture",
    } as SymbolRecord;
    const registry = {
        manifest: { files: [{ path: "a.ts", hash: sha256(content) }] },
        symbolsByFile: new Map([["a.ts", [target]]]),
    } as unknown as SymbolRegistry;
    const lease = {
        id: "publication-1", publication: { id: "publication-1", canonicalRoot: root },
        release: () => {},
    } as PublicationLease;
    const policy = createSessionWorkspacePolicy({
        roots: [root], homeDirectory: path.dirname(root), stateRoot: path.join(root, "state"),
    });
    const navigationHandlers = new NavigationHandlers({
        prepareNavigationRead: async () => ({ state: "ready", root: { path: root }, publication: lease }),
        acquirePublicationLease: () => lease,
        isPublicationAdmitted: () => true,
        getPublicationNavigationStatus: async () => "valid",
        loadPreparedNavigationManifest: async () => ({ status: "ok", registry }),
        normalizeRelativeFilePath: (value: string) => value,
        touchWatchedCodebase: async () => {},
        stringifyToolJson: JSON.stringify,
        readFileMaxBytes: 1024 * 1024,
    } as unknown as ConstructorParameters<typeof NavigationHandlers>[0]);
    const ctx = {
        toolHandlers: {
            navigationHandlers,
            handleFindReferences: ToolHandlers.prototype.handleFindReferences,
        } as unknown as ToolHandlers,
        workspacePolicy: policy,
    } as unknown as ToolContext;
    const call = async () => {
        const response = await findReferencesTool.execute({
            path: root, symbolRef: { file: "a.ts", symbolId: "target" },
        }, ctx);
        return { isError: response.isError, payload: JSON.parse(response.content[0]!.text as string) };
    };
    return { root, file, navigationHandlers, call };
}

test("sourceDigestFor reuses an aged digest and re-hashes when the stat witness changes", () => {
    const probe = sourceDigestProbe();
    const root = path.resolve("satori-find-references-digest-root");
    const aged = statWitness();
    const nowMs = aged.mtimeMs + 60_000;
    const digest = (bytes: string, observedStat: fs.Stats, codebaseRoot = root) => (
        probe.sourceDigestFor(codebaseRoot, "a.ts", { bytes: Buffer.from(bytes), observedStat }, nowMs)
    );

    const first = digest("request();\n", aged);
    assert.equal(first, sha256("request();\n"));
    // The witness is unchanged, so the cached digest answers even for different
    // bytes. That reuse is exactly what find_references depends on.
    assert.equal(digest("request();\n", aged), first);
    assert.equal(digest("request(1)\n", aged), first);

    // A changed witness re-hashes instead of answering from the cache.
    const moved = statWitness({ mtimeMs: aged.mtimeMs - 1, ctimeMs: aged.ctimeMs - 1 });
    assert.equal(digest("request(1)\n", moved), sha256("request(1)\n"));

    // A digest cached under one root never answers for another root's file,
    // even when the stat witness is identical (unstable-inode filesystems).
    assert.equal(digest("request(2)\n", moved, path.join(root, "other-root")), sha256("request(2)\n"));
});

test("sourceDigestFor never caches a stat observed inside the racy margin", () => {
    const probe = sourceDigestProbe();
    const root = path.resolve("satori-find-references-digest-root");
    const nowMs = 1_000_000;
    // A same-size in-place write inside one filesystem timestamp tick leaves
    // this witness identical, so it must never be trusted.
    const racy = statWitness({ mtimeMs: nowMs - 500, ctimeMs: nowMs - 500 });
    const digest = (bytes: string, atMs: number) => (
        probe.sourceDigestFor(root, "a.ts", { bytes: Buffer.from(bytes), observedStat: racy }, atMs)
    );

    assert.equal(digest("request();\n", nowMs), sha256("request();\n"));
    assert.equal(digest("request(1)\n", nowMs), sha256("request(1)\n"));

    // The margin is exclusive: a stat exactly at the margin is still racy.
    assert.equal(
        digest("request(2)\n", nowMs - 500 + SOURCE_DIGEST_RACY_MARGIN_MS),
        sha256("request(2)\n"),
    );

    // The same witness becomes cacheable once it is older than the margin.
    const agedAtMs = nowMs + 60_000;
    assert.equal(digest("request();\n", agedAtMs), sha256("request();\n"));
    assert.equal(digest("request(1)\n", agedAtMs), sha256("request();\n"));
});

test("find_references re-hashes a same-size in-place write on a racy file", async (t) => {
    const original = "request();\n";
    const edited = "request(1)\n";
    assert.equal(Buffer.byteLength(original), Buffer.byteLength(edited));
    const fixture = digestFixture(t, original);

    const first = await fixture.call();
    assert.equal(first.payload.status, "ok");
    assert.equal(first.payload.coverage.status, "complete");
    assert.equal(first.payload.references[0].evidenceClass, "published_source_text");
    assert.equal(first.payload.coverage.reasons.length, 0);

    // Same byte length, written in place while the file is still inside the
    // racy margin: the digest must be recomputed, never served from cache.
    fs.writeFileSync(fixture.file, edited);
    const second = await fixture.call();
    assert.equal(second.payload.status, "ok");
    assert.equal(second.payload.coverage.status, "partial");
    assert.ok(second.payload.coverage.reasons.some((reason: { code: string; file?: string }) => (
        reason.code === "source_changed" && reason.file === "a.ts"
    )));
    assert.equal(second.payload.references[0].evidenceClass, "current_source_text");
});

test("find_references keeps an unchanged published file on published_source_text across calls", async (t) => {
    // A real file's ctime is always fresh after a write, so this exercises the
    // racy branch end to end: repeated calls must re-hash and still agree with
    // the Publication hash instead of reporting a false source_changed.
    const fixture = digestFixture(t, "request();\n");

    for (let call = 0; call < 2; call += 1) {
        const page = await fixture.call();
        assert.equal(page.payload.status, "ok");
        assert.equal(page.payload.coverage.status, "complete");
        assert.equal(page.payload.references[0].evidenceClass, "published_source_text");
        assert.equal(page.payload.coverage.reasons.length, 0);
    }
});

test("find_references resolves unique symbolLabel across cursor pages and fails closed on ambiguous_symbol", async (t) => {
    const tmpBase = fs.mkdtempSync(path.resolve("satori-find-references-label-"));
    t.after(() => fs.rmSync(tmpBase, { recursive: true, force: true }));
    const realRoot = path.join(tmpBase, "real-repo");
    const linkRoot = path.join(tmpBase, "link-repo");
    fs.mkdirSync(path.join(realRoot, "src"), { recursive: true });
    fs.symlinkSync(realRoot, linkRoot, "dir");

    const fileA = path.join(realRoot, "src", "a.ts");
    const fileB = path.join(realRoot, "src", "b.ts");
    fs.writeFileSync(fileA, "export function uniqueWorker() {}\nuniqueWorker();\n");
    fs.writeFileSync(fileB, "export function dup() {}\nexport function dup(x: number) {}\n");

    const uniqueSymbol = {
        symbolInstanceId: "syminst_unique_worker",
        name: "uniqueWorker",
        file: "src/a.ts",
        language: "typescript",
        kind: "function",
        label: "function uniqueWorker()",
        qualifiedName: "uniqueWorker",
        parentQualifiedNamePath: [],
        span: { startLine: 1, endLine: 1 },
        symbolKey: "key_unique",
        fileHash: sha256(fs.readFileSync(fileA, "utf8")),
        extractorVersion: "1.0.0",
    } as SymbolRecord;
    const dup1 = {
        symbolInstanceId: "syminst_dup_1",
        name: "dup",
        file: "src/b.ts",
        language: "typescript",
        kind: "function",
        label: "function dup()",
        qualifiedName: "dup",
        parentQualifiedNamePath: [],
        span: { startLine: 1, endLine: 1 },
        symbolKey: "key_dup_1",
        fileHash: sha256(fs.readFileSync(fileB, "utf8")),
        extractorVersion: "1.0.0",
    } as SymbolRecord;
    const dup2 = {
        symbolInstanceId: "syminst_dup_2",
        name: "dup",
        file: "src/b.ts",
        language: "typescript",
        kind: "function",
        label: "function dup(x: number)",
        qualifiedName: "dup",
        parentQualifiedNamePath: [],
        span: { startLine: 2, endLine: 2 },
        symbolKey: "key_dup_2",
        fileHash: sha256(fs.readFileSync(fileB, "utf8")),
        extractorVersion: "1.0.0",
    } as SymbolRecord;

    const registry = {
        manifest: {
            files: [
                { path: "src/a.ts", hash: sha256(fs.readFileSync(fileA, "utf8")) },
                { path: "src/b.ts", hash: sha256(fs.readFileSync(fileB, "utf8")) },
            ],
        },
        symbolsByFile: new Map([
            ["src/a.ts", [uniqueSymbol]],
            ["src/b.ts", [dup1, dup2]],
        ]),
    } as unknown as SymbolRegistry;
    const canonicalRoot = fs.realpathSync(realRoot);
    const lease = {
        id: "publication-1",
        publication: { id: "publication-1", canonicalRoot },
        release: () => {},
    } as PublicationLease;
    const policy = createSessionWorkspacePolicy({
        roots: [canonicalRoot, linkRoot],
        homeDirectory: tmpBase,
        stateRoot: path.join(tmpBase, "state"),
    });
    const navigationHandlers = new NavigationHandlers({
        prepareNavigationRead: async () => ({ state: "ready", root: { path: canonicalRoot }, publication: lease }),
        acquirePublicationLease: () => lease,
        isPublicationAdmitted: () => true,
        getPublicationNavigationStatus: async () => "valid",
        loadPreparedNavigationManifest: async () => ({ status: "ok", registry }),
        normalizeRelativeFilePath: (value: string) => value,
        touchWatchedCodebase: async () => {},
        stringifyToolJson: JSON.stringify,
        readFileMaxBytes: 1024 * 1024,
    } as unknown as ConstructorParameters<typeof NavigationHandlers>[0]);
    const ctx = {
        toolHandlers: {
            navigationHandlers,
            handleFindReferences: ToolHandlers.prototype.handleFindReferences,
        } as unknown as ToolHandlers,
        workspacePolicy: policy,
    } as unknown as ToolContext;

    // 1. Unique symbolLabel + symlinked-root absolute symbolRef.file + cursor paging
    const page1 = await findReferencesTool.execute({
        path: linkRoot,
        symbolRef: { file: path.join(linkRoot, "src", "a.ts"), symbolLabel: "uniqueWorker" },
        limit: 1,
    }, ctx);
    assert.equal(page1.isError, undefined);
    const p1 = JSON.parse(page1.content[0]!.text);
    assert.equal(p1.status, "ok");
    assert.equal(p1.references.length, 1);
    assert.equal(p1.hints.nextPage.args.symbolRef.symbolId, "syminst_unique_worker");

    const page2 = await findReferencesTool.execute({
        path: linkRoot,
        symbolRef: { file: "src/a.ts", symbolLabel: "function uniqueWorker()" },
        limit: 1,
        cursor: p1.nextCursor,
    }, ctx);
    assert.equal(page2.isError, undefined);
    const p2 = JSON.parse(page2.content[0]!.text);
    assert.equal(p2.status, "ok");
    assert.equal(p2.references.length, 1);
    assert.equal(p2.nextCursor, undefined);

    for (const [requestRoot, fileRoot] of [[linkRoot, canonicalRoot], [canonicalRoot, linkRoot]]) {
        const mixed = await findReferencesTool.execute({
            path: requestRoot,
            symbolRef: { file: path.join(fileRoot, "src", "a.ts"), symbolLabel: "uniqueWorker" },
            limit: 1,
        }, ctx);
        assert.equal(mixed.isError, undefined, mixed.content[0]!.text);
        assert.deepEqual(JSON.parse(mixed.content[0]!.text).references, p1.references);
    }

    const outside = await findReferencesTool.execute({
        path: linkRoot,
        symbolRef: { file: path.join(tmpBase, "outside.ts"), symbolLabel: "uniqueWorker" },
    }, ctx);
    assert.equal(outside.isError, true);
    const outsidePayload = JSON.parse(outside.content[0]!.text);
    assert.equal(outsidePayload.reason, "invalid_request");
    assert.match(outsidePayload.message, /must resolve inside the indexed codebase root/);

    // 2. Ambiguous symbolLabel fails closed with deterministic candidates
    const ambig = await findReferencesTool.execute({
        path: canonicalRoot,
        symbolRef: { file: "src/b.ts", symbolLabel: "dup" },
    }, ctx);
    assert.equal(ambig.isError, undefined);
    const ambigPayload = JSON.parse(ambig.content[0]!.text);
    assert.equal(ambigPayload.status, "not_found");
    assert.equal(ambigPayload.reason, "ambiguous_symbol");
    assert.equal(ambigPayload.totalCandidateCount, 2);
    assert.deepEqual(ambigPayload.candidates, [
        {
            symbolId: "syminst_dup_1",
            symbolLabel: "function dup()",
            kind: "function",
            file: "src/b.ts",
            span: { startLine: 1, endLine: 1 },
        },
        {
            symbolId: "syminst_dup_2",
            symbolLabel: "function dup(x: number)",
            kind: "function",
            file: "src/b.ts",
            span: { startLine: 2, endLine: 2 },
        },
    ]);
});

test("find_references inverted-index prefilter skips aged clean non-candidates while catching dirty, racy, and unindexed files", async (t) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.resolve("satori-find-references-prefilter-")));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));

    const files: Record<string, string> = {
        "target.ts": "export function rareNeedle() { return 1; }\n",
        "clean_skip.ts": "export const noise = 123;\n",
        "dirty_added.ts": "export const initiallyClean = 456;\n",
        "racy_file.ts": "export const recentWrite = 789;\n",
        "unindexed_file.ts": "export const callSite = rareNeedle();\n",
    };
    const fileHashes = new Map<string, string>();
    const sourceStats = new Map<string, { size: number; mtimeMs: number; ctimeMs: number; observedAtMs?: number }>();
    const simulatedNowMs = Date.now() + 60_000;

    for (const [name, content] of Object.entries(files)) {
        const abs = path.join(root, name);
        fs.writeFileSync(abs, content, "utf8");
        const st = fs.lstatSync(abs);
        fileHashes.set(name, sha256(content));
        sourceStats.set(name, { size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, observedAtMs: simulatedNowMs });
    }

    // Simulate aged clock for published files (60s later), while racy_file.ts sits at simulated now
    const racyAbs = path.join(root, "racy_file.ts");
    const racyDate = new Date(simulatedNowMs - 500);
    fs.utimesSync(racyAbs, racyDate, racyDate);
    const racySt = fs.lstatSync(racyAbs);
    sourceStats.set("racy_file.ts", { size: racySt.size, mtimeMs: racySt.mtimeMs, ctimeMs: racySt.ctimeMs });

    // Mutate dirty_added.ts on disk AFTER Publication stat capture to add a live reference!
    fs.writeFileSync(path.join(root, "dirty_added.ts"), "export const live = rareNeedle();\n", "utf8");

    const target = {
        symbolInstanceId: "sym_rareNeedle",
        name: "rareNeedle",
        file: "target.ts",
        language: "typescript",
        kind: "function",
        label: "function rareNeedle()",
        qualifiedName: "rareNeedle",
        parentQualifiedNamePath: [],
        span: { startLine: 1, endLine: 1 },
        symbolKey: "target.ts:1:1:function:rareNeedle",
        fileHash: fileHashes.get("target.ts")!,
        extractorVersion: "fixture",
    } as SymbolRecord;

    const registry = {
        manifest: {
            files: Object.keys(files).map((file) => ({ path: file, hash: fileHashes.get(file)! })),
        },
        symbolsByFile: new Map([["target.ts", [target]]]),
    } as unknown as SymbolRegistry;

    const lease = {
        id: "pub-prefilter-1",
        publication: { id: "pub-prefilter-1", canonicalRoot: root },
        release: () => {},
    } as PublicationLease;
    const policy = createSessionWorkspacePolicy({
        roots: [root],
        homeDirectory: path.dirname(root),
        stateRoot: path.join(root, "state"),
    });

    const openedViaPrefilterMiss: string[] = [];
    const navigationHandlers = new NavigationHandlers({
        prepareNavigationRead: async () => ({ state: "ready", root: { path: root }, publication: lease }),
        acquirePublicationLease: () => lease,
        isPublicationAdmitted: () => true,
        getPublicationNavigationStatus: async () => "valid",
        getPublicationSourceStats: () => sourceStats,
        nowMs: () => simulatedNowMs,
        resolvePublicationCandidatePathsForTerms: async (_pub: unknown, termGroups: readonly (readonly string[])[]) => {
            assert.deepEqual(termGroups, [["rareneedle"]]);
            return {
                indexedPaths: new Set(["target.ts", "clean_skip.ts", "dirty_added.ts", "racy_file.ts"]),
                candidatePaths: new Set(["target.ts"]),
            };
        },
        loadPreparedNavigationManifest: async () => ({ status: "ok", registry }),
        normalizeRelativeFilePath: (value: string) => value,
        touchWatchedCodebase: async () => {},
        stringifyToolJson: JSON.stringify,
        readFileMaxBytes: 1024 * 1024,
    } as unknown as ConstructorParameters<typeof NavigationHandlers>[0]);

    const origDigest = (navigationHandlers as unknown as { sourceDigestFor: (...args: unknown[]) => string }).sourceDigestFor.bind(navigationHandlers);
    (navigationHandlers as unknown as { sourceDigestFor: (...args: unknown[]) => string }).sourceDigestFor = (...args: unknown[]) => {
        openedViaPrefilterMiss.push(String(args[1]));
        return origDigest(...args);
    };

    const ctx = {
        toolHandlers: {
            navigationHandlers,
            handleFindReferences: ToolHandlers.prototype.handleFindReferences,
        } as unknown as ToolHandlers,
        workspacePolicy: policy,
    } as unknown as ToolContext;

    const response = await findReferencesTool.execute({
        path: root,
        symbolRef: { file: "target.ts", symbolId: "sym_rareNeedle" },
    }, ctx);
    assert.equal(response.isError, undefined, response.content[0]!.text);
    const payload = JSON.parse(response.content[0]!.text);

    assert.equal(payload.coverage.eligibleFileCount, 5);
    assert.equal(payload.coverage.inspectedFileCount, 5);
    assert.equal(payload.coverage.skippedFileCount, 0);
    // dirty_added.ts diverged from Publication hash (source_changed), so coverage truthfully reports partial
    assert.equal(payload.coverage.status, "partial");
    assert.ok(!openedViaPrefilterMiss.includes("clean_skip.ts"), "clean_skip.ts must skip disk read & hashing");
    assert.ok(openedViaPrefilterMiss.includes("target.ts"));
    assert.ok(openedViaPrefilterMiss.includes("dirty_added.ts"));
    assert.ok(openedViaPrefilterMiss.includes("racy_file.ts"));
    assert.ok(openedViaPrefilterMiss.includes("unindexed_file.ts"));
    assert.deepEqual(
        payload.references.map((r: { file: string; evidenceClass: string }) => [r.file, r.evidenceClass]),
        [
            ["dirty_added.ts", "current_source_text"],
            ["target.ts", "published_source_text"],
            ["unindexed_file.ts", "published_source_text"],
        ],
    );
    assert.ok(payload.references.every((r: { lineText?: string }) => typeof r.lineText === "string" && r.lineText.includes("rareNeedle")));
    assert.ok(payload.coverage.reasons.some((r: { code: string; file?: string }) => r.code === "source_changed" && r.file === "dirty_added.ts"));
});

test("find_references prefers whole-file identifier postings over legacy SATLQ001 and enforces stat/hash witness checks", async (t) => {
    const {
        buildIdentifierPostingsBuffer,
        extractWholeFileIdentifierTokens,
        parseIdentifierPostingsBuffer,
    } = await import("@satori-code/core");
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "satori-find-refs-wholefile-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));

    const files: Record<string, string> = {
        "target.ts": "export function café$Sym() { return 1; }\n",
        "clean_skip.ts": "export const other = 42;\n",
        "dirty_added.ts": "export const placeholder = 1;\n",
        "capped_outlier.ts": "export const ref = café$Sym();\n",
    };
    const fileHashes = new Map<string, string>();
    const sourceStats = new Map<string, { size: number; mtimeMs: number; ctimeMs: number; observedAtMs?: number }>();
    const simulatedNowMs = Date.now() + 60_000;
    for (const [name, content] of Object.entries(files)) {
        const abs = path.join(root, name);
        fs.writeFileSync(abs, content, "utf8");
        const st = fs.lstatSync(abs);
        fileHashes.set(name, sha256(content));
        sourceStats.set(name, { size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, observedAtMs: simulatedNowMs });
    }
    // Mutate dirty_added.ts on disk after Publication capture
    fs.writeFileSync(path.join(root, "dirty_added.ts"), "export const live = café$Sym();\n", "utf8");

    // Build real SATID001 whole-file postings (mark capped_outlier.ts unindexed via null tokens)
    const wholeFileBuf = buildIdentifierPostingsBuffer([
        { path: "target.ts", hash: fileHashes.get("target.ts"), tokens: extractWholeFileIdentifierTokens(files["target.ts"]!) },
        { path: "clean_skip.ts", hash: fileHashes.get("clean_skip.ts"), tokens: extractWholeFileIdentifierTokens(files["clean_skip.ts"]!) },
        { path: "dirty_added.ts", hash: fileHashes.get("dirty_added.ts"), tokens: extractWholeFileIdentifierTokens(files["dirty_added.ts"]!) },
        { path: "capped_outlier.ts", hash: fileHashes.get("capped_outlier.ts"), tokens: null },
    ]);
    assert.ok(wholeFileBuf);
    const parsed = parseIdentifierPostingsBuffer(wholeFileBuf);
    assert.equal(parsed.status, "ok");

    const target = {
        symbolInstanceId: "sym_cafe",
        name: "café$Sym",
        file: "target.ts",
        language: "typescript",
        kind: "function",
        label: "function café$Sym()",
        qualifiedName: "café$Sym",
        parentQualifiedNamePath: [],
        span: { startLine: 1, endLine: 1 },
        symbolKey: "target.ts:1:1:function:café$Sym",
        fileHash: fileHashes.get("target.ts")!,
        extractorVersion: "fixture",
    } as SymbolRecord;

    const registry = {
        manifest: { files: Object.keys(files).map((file) => ({ path: file, hash: fileHashes.get(file)! })) },
        symbolsByFile: new Map([["target.ts", [target]]]),
    } as unknown as SymbolRegistry;
    const lease = {
        id: "pub-wholefile-1",
        publication: { id: "pub-wholefile-1", canonicalRoot: root },
        release: () => {},
    } as PublicationLease;
    const policy = createSessionWorkspacePolicy({
        roots: [root],
        homeDirectory: path.dirname(root),
        stateRoot: path.join(root, "state"),
    });

    let legacyCalled = false;
    const opened: string[] = [];
    const navigationHandlers = new NavigationHandlers({
        prepareNavigationRead: async () => ({ state: "ready", root: { path: root }, publication: lease }),
        acquirePublicationLease: () => lease,
        isPublicationAdmitted: () => true,
        getPublicationNavigationStatus: async () => "valid",
        getPublicationSourceStats: () => sourceStats,
        nowMs: () => simulatedNowMs,
        resolvePublicationIdentifierCandidates: async (_pub: unknown, identifiers: readonly string[]) => (
            parsed.index.resolveCandidates(identifiers, fileHashes)
        ),
        resolvePublicationCandidatePathsForTerms: async () => {
            legacyCalled = true;
            return null;
        },
        loadPreparedNavigationManifest: async () => ({ status: "ok", registry }),
        normalizeRelativeFilePath: (value: string) => value,
        touchWatchedCodebase: async () => {},
        stringifyToolJson: JSON.stringify,
        readFileMaxBytes: 1024 * 1024,
    } as unknown as ConstructorParameters<typeof NavigationHandlers>[0]);

    const origDigest = (navigationHandlers as unknown as { sourceDigestFor: (...args: unknown[]) => string }).sourceDigestFor.bind(navigationHandlers);
    (navigationHandlers as unknown as { sourceDigestFor: (...args: unknown[]) => string }).sourceDigestFor = (...args: unknown[]) => {
        opened.push(String(args[1]));
        return origDigest(...args);
    };

    const ctx = {
        toolHandlers: { navigationHandlers, handleFindReferences: ToolHandlers.prototype.handleFindReferences } as unknown as ToolHandlers,
        workspacePolicy: policy,
    } as unknown as ToolContext;

    const response = await findReferencesTool.execute({
        path: root,
        symbolRef: { file: "target.ts", symbolId: "sym_cafe" },
    }, ctx);
    assert.equal(response.isError, undefined, response.content[0]!.text);
    const payload = JSON.parse(response.content[0]!.text);

    assert.equal(legacyCalled, false, "whole-file postings should supersede legacy SATLQ001 lookup");
    assert.equal(opened.includes("clean_skip.ts"), false, "aged clean non-candidate must skip disk read");
    assert.ok(opened.includes("target.ts"));
    assert.ok(opened.includes("dirty_added.ts"));
    assert.ok(opened.includes("capped_outlier.ts"));
    assert.deepEqual(
        payload.references.map((r: { file: string; evidenceClass: string }) => [r.file, r.evidenceClass]),
        [
            ["capped_outlier.ts", "published_source_text"],
            ["dirty_added.ts", "current_source_text"],
            ["target.ts", "published_source_text"],
        ],
    );
});

test("prefilter enforces readFileMaxBytes and preserves source_too_large coverage for single-target and multi-seed scans", async (t) => {
    const {
        buildIdentifierPostingsBuffer,
        extractWholeFileIdentifierTokens,
        parseIdentifierPostingsBuffer,
    } = await import("@satori-code/core");
    const { createImpactReferenceBatch } = await import("../core/exact-reference-search.js");
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "satori-prefilter-maxsize-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));

    const files: Record<string, string> = {
        "target.ts": "export function alphaSym() { return 1; }\nexport function betaSym() { return alphaSym(); }\n",
        "small_clean.ts": "export const other = 1;\n",
        "oversized_clean.ts": `${"// padding line\n".repeat(260)}export const big = 1;\n`, // > 4096 bytes
    };
    const fileHashes = new Map<string, string>();
    const sourceStats = new Map<string, { size: number; mtimeMs: number; ctimeMs: number; observedAtMs?: number }>();
    const simulatedNowMs = Date.now() + 60_000;
    for (const [name, content] of Object.entries(files)) {
        const abs = path.join(root, name);
        fs.writeFileSync(abs, content, "utf8");
        const st = fs.lstatSync(abs);
        fileHashes.set(name, sha256(content));
        sourceStats.set(name, { size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, observedAtMs: simulatedNowMs });
    }
    const maxBytes = 1024;
    assert.ok(sourceStats.get("oversized_clean.ts")!.size > maxBytes);

    const postingsBuf = buildIdentifierPostingsBuffer(
        Object.entries(files).map(([name, content]) => ({
            path: name,
            hash: fileHashes.get(name),
            tokens: extractWholeFileIdentifierTokens(content),
        })),
    );
    assert.ok(postingsBuf);
    const parsed = parseIdentifierPostingsBuffer(postingsBuf);
    assert.equal(parsed.status, "ok");

    const alpha = {
        symbolInstanceId: "sym_alpha",
        name: "alphaSym",
        file: "target.ts",
        language: "typescript",
        kind: "function",
        label: "function alphaSym()",
        qualifiedName: "alphaSym",
        parentQualifiedNamePath: [],
        span: { startLine: 1, endLine: 1 },
        symbolKey: "target.ts:1:1:function:alphaSym",
        fileHash: fileHashes.get("target.ts")!,
        extractorVersion: "fixture",
    } as SymbolRecord;
    const beta = {
        ...alpha,
        symbolInstanceId: "sym_beta",
        name: "betaSym",
        label: "function betaSym()",
        qualifiedName: "betaSym",
        span: { startLine: 2, endLine: 2 },
        symbolKey: "target.ts:2:2:function:betaSym",
    } as SymbolRecord;

    const registry = {
        manifest: { files: Object.keys(files).map((file) => ({ path: file, hash: fileHashes.get(file)! })) },
        symbolsByFile: new Map([["target.ts", [alpha, beta]]]),
        symbolsByInstanceId: new Map([
            [alpha.symbolInstanceId, alpha],
            [beta.symbolInstanceId, beta],
        ]),
    } as unknown as SymbolRegistry;
    const lease = {
        id: "pub-maxsize-1",
        publication: { id: "pub-maxsize-1", canonicalRoot: root },
        release: () => {},
    } as PublicationLease;
    const policy = createSessionWorkspacePolicy({
        roots: [root],
        homeDirectory: path.dirname(root),
        stateRoot: path.join(root, "state"),
    });

    const makeHandlers = (withPrefilter: boolean) => new NavigationHandlers({
        prepareNavigationRead: async () => ({ state: "ready", root: { path: root }, publication: lease }),
        acquirePublicationLease: () => lease,
        isPublicationAdmitted: () => true,
        getPublicationNavigationStatus: async () => "valid",
        getPublicationSourceStats: () => sourceStats,
        nowMs: () => simulatedNowMs,
        ...(withPrefilter
            ? {
                resolvePublicationIdentifierCandidates: async (_pub: unknown, identifiers: readonly string[]) => (
                    parsed.index.resolveCandidates(identifiers, fileHashes)
                ),
            }
            : {}),
        loadPreparedNavigationManifest: async () => ({ status: "ok", registry }),
        normalizeRelativeFilePath: (value: string) => value,
        touchWatchedCodebase: async () => {},
        stringifyToolJson: JSON.stringify,
        readFileMaxBytes: maxBytes,
    } as unknown as ConstructorParameters<typeof NavigationHandlers>[0]);

    // 1. Single-target find_references differential check
    const runFindRefs = async (withPrefilter: boolean) => {
        const navigationHandlers = makeHandlers(withPrefilter);
        const ctx = {
            toolHandlers: { navigationHandlers, handleFindReferences: ToolHandlers.prototype.handleFindReferences } as unknown as ToolHandlers,
            workspacePolicy: policy,
        } as unknown as ToolContext;
        const resp = await findReferencesTool.execute({
            path: root,
            symbolRef: { file: "target.ts", symbolId: "sym_alpha" },
        }, ctx);
        assert.equal(resp.isError, undefined, resp.content[0]!.text);
        return JSON.parse(resp.content[0]!.text);
    };

    const baselineSingle = await runFindRefs(false);
    const prefilteredSingle = await runFindRefs(true);
    assert.deepEqual(prefilteredSingle.coverage, baselineSingle.coverage);
    assert.deepEqual(prefilteredSingle.references, baselineSingle.references);
    assert.equal(prefilteredSingle.coverage.status, "partial");
    assert.equal(prefilteredSingle.coverage.skippedFileCount, 1);
    assert.ok(prefilteredSingle.coverage.reasons.some((r: { code: string; file?: string }) => (
        r.code === "source_too_large" && r.file === "oversized_clean.ts"
    )));

    // 2. Multi-seed batch prefilter differential check
    const runBatch = async (withPrefilter: boolean) => {
        const handlers = makeHandlers(withPrefilter);
        const batchPrefilter = withPrefilter
            ? await (handlers as unknown as {
                buildExactReferenceBatchPrefilter(args: unknown): Promise<unknown>;
            }).buildExactReferenceBatchPrefilter({
                lease,
                codebaseRoot: root,
                targets: [alpha, beta],
                publishedHashByPath: fileHashes,
                workspacePolicy: policy,
            })
            : null;
        const batch = createImpactReferenceBatch([alpha.symbolInstanceId, beta.symbolInstanceId]);
        const readPublishedSource = async (rel: string) => {
            const st = fs.lstatSync(path.join(root, rel));
            if (st.size > maxBytes) {
                return { status: "skipped" as const, code: "source_too_large" as const, detail: `size ${st.size} > ${maxBytes}` };
            }
            const text = fs.readFileSync(path.join(root, rel), "utf8");
            return { status: "ok" as const, text, sourceSha256: sha256(text) };
        };
        const resAlpha = await batch({
            registry,
            target: alpha,
            limit: Number.MAX_SAFE_INTEGER,
            readPublishedSource,
            ...(batchPrefilter ? { resolveBatchPrefilter: async () => batchPrefilter as never } : {}),
        });
        const resBeta = await batch({
            registry,
            target: beta,
            limit: Number.MAX_SAFE_INTEGER,
            readPublishedSource,
            ...(batchPrefilter ? { resolveBatchPrefilter: async () => batchPrefilter as never } : {}),
        });
        return { resAlpha, resBeta };
    };

    const baselineBatch = await runBatch(false);
    const prefilteredBatch = await runBatch(true);
    assert.deepEqual(prefilteredBatch, baselineBatch);
    assert.equal(prefilteredBatch.resAlpha.coverage.skippedFileCount, 1);
    assert.equal(prefilteredBatch.resBeta.coverage.skippedFileCount, 1);
});

test("prefilter never trusts a stat witness that was racy at capture time even after query-time aging elapses", async (t) => {
    const {
        buildIdentifierPostingsBuffer,
        extractWholeFileIdentifierTokens,
        parseIdentifierPostingsBuffer,
    } = await import("@satori-code/core");
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "satori-prefilter-racy-capture-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));

    // Simulate a coarse-timestamp (1s resolution) same-size write right after capture:
    // original indexed content is "alpha();", edited content is "bravo();" (identical byte length).
    const original = "alpha();\n";
    const modified = "bravo();\n";
    assert.equal(Buffer.byteLength(original), Buffer.byteLength(modified));

    const targetContent = "export function bravo() { return 1; }\n";
    fs.writeFileSync(path.join(root, "target.ts"), targetContent, "utf8");
    const editedAbs = path.join(root, "edited.ts");
    // Simulate a coarse-timestamp (1s resolution) same-size write right after capture:
    // original indexed bytes are "alpha();\n", then a same-tick write replaces them with
    // "bravo();\n" leaving (size, mtimeMs, ctimeMs) identical to the captured witness.
    fs.writeFileSync(editedAbs, modified, "utf8");

    const stTarget = fs.lstatSync(path.join(root, "target.ts"));
    const stEdited = fs.lstatSync(editedAbs);
    const captureNowMs = Math.max(stTarget.mtimeMs, stTarget.ctimeMs, stEdited.mtimeMs, stEdited.ctimeMs) + 10;

    // Witness captured when edited.ts was modified 10ms ago (racy at capture: mtime/ctime within 2s of captureNowMs).
    const fileHashes = new Map([
        ["target.ts", sha256(targetContent)],
        ["edited.ts", sha256(original)],
    ]);
    const sourceStats = new Map<string, { size: number; mtimeMs: number; ctimeMs: number; observedAtMs?: number }>([
        ["target.ts", { size: stTarget.size, mtimeMs: stTarget.mtimeMs, ctimeMs: stTarget.ctimeMs, observedAtMs: captureNowMs + 60_000 }],
        // Same (size, mtimeMs, ctimeMs) as disk, but captured racy (observedAtMs omitted / within margin)
        ["edited.ts", { size: stEdited.size, mtimeMs: stEdited.mtimeMs, ctimeMs: stEdited.ctimeMs, observedAtMs: captureNowMs }],
    ]);

    const postingsBuf = buildIdentifierPostingsBuffer([
        { path: "target.ts", hash: fileHashes.get("target.ts"), tokens: extractWholeFileIdentifierTokens(targetContent) },
        { path: "edited.ts", hash: fileHashes.get("edited.ts"), tokens: extractWholeFileIdentifierTokens(original) },
    ]);
    assert.ok(postingsBuf);
    const parsed = parseIdentifierPostingsBuffer(postingsBuf);
    assert.equal(parsed.status, "ok");

    const bravoSym = {
        symbolInstanceId: "sym_bravo",
        name: "bravo",
        file: "target.ts",
        language: "typescript",
        kind: "function",
        label: "function bravo()",
        qualifiedName: "bravo",
        parentQualifiedNamePath: [],
        span: { startLine: 1, endLine: 1 },
        symbolKey: "target.ts:1:1:function:bravo",
        fileHash: fileHashes.get("target.ts")!,
        extractorVersion: "fixture",
    } as SymbolRecord;

    const registry = {
        manifest: { files: [{ path: "target.ts", hash: fileHashes.get("target.ts")! }, { path: "edited.ts", hash: fileHashes.get("edited.ts")! }] },
        symbolsByFile: new Map([["target.ts", [bravoSym]]]),
        symbolsByInstanceId: new Map([[bravoSym.symbolInstanceId, bravoSym]]),
    } as unknown as SymbolRegistry;
    const lease = {
        id: "pub-racy-capture-1",
        publication: { id: "pub-racy-capture-1", canonicalRoot: root },
        release: () => {},
    } as PublicationLease;
    const policy = createSessionWorkspacePolicy({
        roots: [root],
        homeDirectory: path.dirname(root),
        stateRoot: path.join(root, "state"),
    });

    // Even 2.15s (and 60s) AFTER capture, the racy-at-capture witness must NEVER skip edited.ts!
    for (const delayMs of [2_150, 60_000]) {
        const navigationHandlers = new NavigationHandlers({
            prepareNavigationRead: async () => ({ state: "ready", root: { path: root }, publication: lease }),
            acquirePublicationLease: () => lease,
            isPublicationAdmitted: () => true,
            getPublicationNavigationStatus: async () => "valid",
            getPublicationSourceStats: () => sourceStats,
            nowMs: () => captureNowMs + delayMs,
            resolvePublicationIdentifierCandidates: async (_pub: unknown, identifiers: readonly string[]) => (
                parsed.index.resolveCandidates(identifiers, fileHashes)
            ),
            loadPreparedNavigationManifest: async () => ({ status: "ok", registry }),
            normalizeRelativeFilePath: (value: string) => value,
            touchWatchedCodebase: async () => {},
            stringifyToolJson: JSON.stringify,
            readFileMaxBytes: 1024 * 1024,
        } as unknown as ConstructorParameters<typeof NavigationHandlers>[0]);

        const ctx = {
            toolHandlers: { navigationHandlers, handleFindReferences: ToolHandlers.prototype.handleFindReferences } as unknown as ToolHandlers,
            workspacePolicy: policy,
        } as unknown as ToolContext;

        const resp = await findReferencesTool.execute({
            path: root,
            symbolRef: { file: "target.ts", symbolId: "sym_bravo" },
        }, ctx);
        assert.equal(resp.isError, undefined, resp.content[0]!.text);
        const payload = JSON.parse(resp.content[0]!.text);
        assert.ok(
            payload.references.some((r: { file: string; evidenceClass: string }) => r.file === "edited.ts" && r.evidenceClass === "current_source_text"),
            `expected bravo() in edited.ts to be found after ${delayMs}ms delay (zero false negatives)`,
        );
    }
});

test("find_references during indexing distinguishes text matches from reference evidence", async t => {
    const root = fs.realpathSync(fs.mkdtempSync(path.resolve("satori-references-indexing-")));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const navigationHandlers = new NavigationHandlers({
        prepareNavigationRead: async () => ({ state: "indexing", codebasePath: root }),
        stringifyToolJson: JSON.stringify,
    } as unknown as ConstructorParameters<typeof NavigationHandlers>[0]);
    const ctx = {
        toolHandlers: { navigationHandlers, handleFindReferences: ToolHandlers.prototype.handleFindReferences },
        workspacePolicy: createSessionWorkspacePolicy({ roots: [root], homeDirectory: path.dirname(root), stateRoot: path.join(root, ".state") }),
    } as unknown as ToolContext;
    const result = await findReferencesTool.execute({
        path: root, symbolRef: { file: "src/main.ts", symbolId: "target" },
    }, ctx);
    const payload = JSON.parse(result.content[0].text);
    assert.equal(payload.status, "not_ready");
    assert.equal(payload.reason, "indexing");
    assert.match(payload.message, /read_file.*rg -n.*candidates only/);
    assert.equal(payload.references, undefined);
});
