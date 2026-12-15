import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildSymbolRegistry, type PublicationLease, type SymbolRecord } from "@satori-code/core";
import { ToolHandlers } from "./handlers.js";
import { NavigationHandlers, COMPLETE_FILE_OUTLINE_MAX_SYMBOLS } from "./navigation-handlers.js";
import { buildRegistryFileOutlinePayload } from "./registry-file-outline.js";
import { createSessionWorkspacePolicy } from "./session-workspace-policy.js";
import type { CallGraphResponseEnvelope, FileOutlineResponseEnvelope } from "./search-types.js";
import { detectChangeImpact } from "./change-impact.js";
import { readCompleteFileOutline } from "../tools/detect_changes.js";

type Counters = {
    prepareNavigationRead: number;
    loadSymbolsByFile: number;
    relationshipNavigation: number;
    touchWatched: number;
    freshnessHashCalls: number;
    stringifyCalls: number;
    leaseAcquired: number;
    leaseReleased: number;
};

const zeroCounters = (): Counters => ({
    prepareNavigationRead: 0, loadSymbolsByFile: 0, relationshipNavigation: 0,
    touchWatched: 0, freshnessHashCalls: 0, stringifyCalls: 0,
    leaseAcquired: 0, leaseReleased: 0,
});

function makeFixture(
    t: { after: (cleanup: () => void) => void },
    input: {
        file: string;
        source: string;
        symbols: SymbolRecord[];
        extraFiles?: Array<{ file: string; source: string; symbols: SymbolRecord[] }>;
        onLoadSymbols?: () => void;
        onRelationshipNavigation?: () => void;
    },
) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "complete-outline-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.writeFileSync(path.join(root, input.file), input.source);
    for (const extra of input.extraFiles ?? []) fs.writeFileSync(path.join(root, extra.file), extra.source);
    const registry = buildSymbolRegistry({
        manifest: { files: [{ path: input.file }, ...(input.extraFiles ?? []).map(extra => ({ path: extra.file }))], builtAt: "2026-10-20" } as never,
        symbols: [...input.symbols, ...(input.extraFiles ?? []).flatMap(extra => extra.symbols)],
    });
    const counters = zeroCounters();
    const lease = { id: "publication", publication: { id: "publication", canonicalRoot: root, createdAt: "2026-10-20" },
        release: () => { counters.leaseReleased += 1; } } as unknown as PublicationLease;
    const proto = ToolHandlers.prototype as unknown as Record<string, (...args: never[]) => unknown>;
    const realFreshness = proto["getRegistryFileFreshness"]!.bind(Object.create(ToolHandlers.prototype)) as (i: never) => unknown;
    const host = Object.assign(Object.create(ToolHandlers.prototype), {
        prepareNavigationRead: async () => { counters.prepareNavigationRead += 1; return { state: "ready", root: { path: root }, publication: lease }; },
        acquirePublicationLease: () => { counters.leaseAcquired += 1; return lease; }, isPublicationAdmitted: async () => true,
        getPublicationNavigationStatus: async () => "valid", isPartialIndexNavigationUnavailable: () => false,
        withProofDebugHint: (payload: unknown) => payload, normalizeRelativeFilePath: (file: string) => file,
        stringifyToolJson: (payload: unknown) => { counters.stringifyCalls += 1; return JSON.stringify(payload); },
        touchWatchedCodebase: async () => { counters.touchWatched += 1; },
        isCallGraphLanguageSupported: () => true, getOutlineStatusForLanguage: () => "ok",
        loadPreparedNavigationSymbolsByFile: async (_p: unknown, file: string) => {
            counters.loadSymbolsByFile += 1;
            input.onLoadSymbols?.();
            return { status: "ok", registry, manifestHash: "registry", symbols: registry.symbolsByFile.get(file) ?? [] };
        },
        loadRegistryValidatedRelationshipNavigation: async () => { counters.relationshipNavigation += 1; input.onRelationshipNavigation?.(); return { relationshipReady: true }; },
        getRegistryFileFreshness: (freshnessInput: never) => { counters.freshnessHashCalls += 1; return realFreshness(freshnessInput); },
        buildRegistrySymbolCallGraphHint: (symbol: SymbolRecord) => ({ supported: true, symbolRef: { file: symbol.file, symbolId: symbol.symbolInstanceId } }),
        buildOutlineSpanWarningCodes: () => [],
        toolResponseBuilders: {
            buildInvalidFileOutlineRequestPayload: (_r: string, _f: string, message: string) => { throw new Error(message); },
            buildInvalidCallGraphRequestPayload: (_c: unknown, _m: string) => { throw new Error("unused"); },
        },
    });
    const handlers = new NavigationHandlers(host);
    const policy = createSessionWorkspacePolicy({ roots: [root], homeDirectory: os.homedir(), stateRoot: path.join(root, "state") });
    const resetCounters = () => Object.assign(counters, zeroCounters());
    /** The former public pagination walk, exactly as detect_changes drove it. */
    const paginatedWalk = (signal?: AbortSignal) => {
        let pages = 0;
        const offsets: Array<number | undefined> = [];
        const walk = readCompleteFileOutline(async (startLine, symbolOffset) => {
            pages += 1;
            offsets.push(symbolOffset);
            const response = await handlers.handleFileOutline({ path: root, file: input.file, limitSymbols: 500,
                ...(symbolOffset === undefined ? {} : { symbolOffset }),
                ...(startLine === undefined ? {} : { start_line: startLine }) }, policy,
            { requireCurrentSource: true, signal });
            return JSON.parse(response.content[0].text) as FileOutlineResponseEnvelope;
        }, signal);
        return { walk, pages: () => pages, offsets };
    };
    return { root, handlers, policy, counters, resetCounters, paginatedWalk };
}

const record = (name: string, file: string, lang: string, kind: SymbolRecord["kind"],
    startLine: number, endLine: number, fileHash: string): SymbolRecord => ({
    symbolKey: name, symbolInstanceId: name, name, qualifiedName: name, label: `${kind} ${name}`,
    language: lang, kind, file, span: { startLine, endLine, startColumn: 1, endColumn: 1 },
    parentQualifiedNamePath: [], fileHash, extractorVersion: "complete-outline-test",
});

test("resolveCompleteFileOutline matches the paginated walk on a multi-page file with one pass of work", async (t) => {
    const fnCount = 1200;
    let source = "";
    for (let i = 0; i < fnCount; i += 1) source += `def fn${i}():\n    return ${i}\n\n`;
    const fileHash = createHash("sha256").update(source).digest("hex");
    const symbols: SymbolRecord[] = [
        // Enclosing symbol repeated on every public page (deduped by the walk).
        record("Big", "big.py", "python", "class", 1, fnCount * 3 + 2, fileHash),
        ...Array.from({ length: fnCount }, (_unused, i) =>
            record(`fn${i}`, "big.py", "python", "function", i * 3 + 1, i * 3 + 2, fileHash)),
        // Many symbols sharing one start line, enough to straddle the first
        // byte-budgeted page boundary: exercises symbolOffset paging.
        ...Array.from({ length: 300 }, (_unused, i) =>
            record(`shared${i}`, "big.py", "python", "function", 1, 2, fileHash)),
    ];
    const f = makeFixture(t, { file: "big.py", source, symbols });

    // Count actual descriptor bytes read from the source file.
    const probeHandle = await fs.promises.open(path.join(f.root, "big.py"), "r");
    await probeHandle.close();
    const handleProto = Object.getPrototypeOf(probeHandle) as Record<string, unknown>;
    const originalRead = handleProto["read"] as ((...a: unknown[]) => Promise<{ bytesRead: number }>) | undefined;
    let sourceBytesRead = 0;
    if (typeof originalRead === "function") {
        handleProto["read"] = async function (this: unknown, ...args: unknown[]) {
            const result = await originalRead.apply(this, args);
            sourceBytesRead += result.bytesRead;
            return result;
        };
    }
    try {
        f.resetCounters();
        sourceBytesRead = 0;
        const { walk, pages, offsets } = f.paginatedWalk();
        const walked = await walk;
        const walkCounters = { ...f.counters };
        const walkBytes = sourceBytesRead;
        const walkPages = pages();

        f.resetCounters();
        sourceBytesRead = 0;
        const complete = await f.handlers.resolveCompleteFileOutline(
            { path: f.root, file: "big.py" }, f.policy, { requireCurrentSource: true });

        assert.equal(complete.status, "ok");
        assert.equal(complete.hasMore, false);
        assert.equal(walked.hasMore, false);
        assert.deepEqual(complete.outline?.symbols, walked.outline?.symbols);
        assert.equal(complete.outline?.symbols.length, fnCount + 301);
        assert.ok(offsets.some(offset => offset !== undefined && offset > 0),
            `expected a symbolOffset continuation, got offsets ${JSON.stringify(offsets)}`);
        assert.ok(walkPages > 1, `expected multi-page walk, got ${walkPages} page(s)`);
        // One pass: readiness, registry load, relationship navigation, the
        // freshness hash, and the watched touch each happen exactly once,
        // and nothing is serialized (the public walk stringifies per page
        // plus per byte-budget probe).
        assert.deepEqual(f.counters, {
            prepareNavigationRead: 1, loadSymbolsByFile: 1, relationshipNavigation: 1,
            touchWatched: 1, freshnessHashCalls: 1, stringifyCalls: 0,
            leaseAcquired: 1, leaseReleased: 1,
        });
        assert.equal(walkCounters.leaseReleased, walkCounters.leaseAcquired);
        assert.ok(walkCounters.prepareNavigationRead > 1);
        assert.ok(walkCounters.freshnessHashCalls > 1);
        assert.ok(walkCounters.stringifyCalls > walkPages);
        assert.ok(sourceBytesRead >= source.length);
        assert.ok(sourceBytesRead <= 2 * source.length, `complete read ${sourceBytesRead}B of ${source.length}B source`);
        assert.ok(walkBytes > 2 * sourceBytesRead, `walk read ${walkBytes}B vs complete ${sourceBytesRead}B`);
    } finally {
        if (typeof originalRead === "function") handleProto["read"] = originalRead;
    }
});

test("complete outline stops on cancellation without a second pass", async (t) => {
    const source = "def target():\n    return 1\n";
    const fileHash = createHash("sha256").update(source).digest("hex");
    const symbols = [record("target", "seed.py", "python", "function", 1, 2, fileHash)];

    const preAborted = makeFixture(t, { file: "seed.py", source, symbols });
    const reason = new Error("cancel before outline");
    const controller = new AbortController();
    controller.abort(reason);
    await assert.rejects(
        preAborted.handlers.resolveCompleteFileOutline({ path: preAborted.root, file: "seed.py" },
            preAborted.policy, { requireCurrentSource: true, signal: controller.signal }),
        (error: unknown) => error === reason,
    );
    assert.equal(preAborted.counters.prepareNavigationRead, 0);
    assert.equal(preAborted.counters.leaseAcquired, 0);
    assert.equal(preAborted.counters.leaseReleased, preAborted.counters.leaseAcquired);

    const midFlight = new AbortController();
    const live = makeFixture(t, { file: "seed.py", source, symbols,
        onLoadSymbols: () => midFlight.abort(reason) });
    await assert.rejects(
        live.handlers.resolveCompleteFileOutline({ path: live.root, file: "seed.py" },
            live.policy, { requireCurrentSource: true, signal: midFlight.signal }),
        (error: unknown) => error === reason,
    );
    assert.equal(live.counters.prepareNavigationRead, 1);
    assert.equal(live.counters.loadSymbolsByFile, 1);
    assert.equal(live.counters.leaseAcquired, 1);
    assert.equal(live.counters.leaseReleased, live.counters.leaseAcquired);
});

test("mid-build abort during relationship navigation releases the lease without finishing the outline build", async (t) => {
    // TypeScript symbols skip the Python span-repair read (which checks the
    // signal itself), so only the explicit post-await abort check in
    // buildFileOutlineFromAuthorizedFile can stop the build here.
    const source = "export function target() {\n  return 1;\n}\n";
    const fileHash = createHash("sha256").update(source).digest("hex");
    const symbols = [record("target", "seed.ts", "typescript", "function", 1, 3, fileHash)];
    const reason = new Error("cancel during relationship navigation");
    const controller = new AbortController();
    const f = makeFixture(t, { file: "seed.ts", source, symbols,
        onRelationshipNavigation: () => controller.abort(reason) });
    await assert.rejects(
        f.handlers.resolveCompleteFileOutline({ path: f.root, file: "seed.ts" },
            f.policy, { requireCurrentSource: true, signal: controller.signal }),
        (error: unknown) => error === reason,
    );
    assert.equal(f.counters.relationshipNavigation, 1);
    // Prompt abort: the post-payload watched touch must not run, proving the
    // build stopped at the relationship-navigation await instead of running
    // the full outline build first.
    assert.equal(f.counters.touchWatched, 0);
    assert.equal(f.counters.leaseAcquired, 1);
    assert.equal(f.counters.leaseReleased, f.counters.leaseAcquired);
});

test("complete outline keeps dirty-source witness semantics of the public path", async (t) => {
    const published = Buffer.from("def target():\n    return other()\n\ndef other():\n    return 2\n");
    const fileHash = createHash("sha256").update(published).digest("hex");
    const symbols = [
        record("target", "seed.py", "python", "function", 1, 2, fileHash),
        record("other", "seed.py", "python", "function", 4, 5, fileHash),
    ];
    const f = makeFixture(t, { file: "seed.py", source: published.toString(), symbols });
    fs.writeFileSync(path.join(f.root, "seed.py"), "# inserted\n".repeat(3) + published.toString());

    const refused = await f.handlers.resolveCompleteFileOutline(
        { path: f.root, file: "seed.py" }, f.policy, { requireCurrentSource: true });
    assert.equal(refused.status, "requires_reindex");
    assert.equal(refused.reason, "stale_symbol_ref");

    const { walk } = f.paginatedWalk();
    const walkedRefused = await walk;
    assert.equal(walkedRefused.status, refused.status);
    assert.equal(walkedRefused.reason, refused.reason);

    const witnessed = await f.handlers.resolveCompleteFileOutline(
        { path: f.root, file: "seed.py" }, f.policy, { requireCurrentSource: true, publishedSource: published });
    assert.equal(witnessed.status, "ok");
    assert.deepEqual(witnessed.outline?.symbols.map(s => [s.symbolId, s.span]),
        [["target", symbols[0]!.span], ["other", symbols[1]!.span]]);
});

test("complete outline symbol ceiling retains hasMore disclosure beyond the former 40-page bound", async () => {
    assert.equal(COMPLETE_FILE_OUTLINE_MAX_SYMBOLS, 40 * 500);
    const count = COMPLETE_FILE_OUTLINE_MAX_SYMBOLS + 1;
    const fileHash = createHash("sha256").update("ceiling").digest("hex");
    const symbols = Array.from({ length: count }, (_unused, i) =>
        record(`s${i}`, "many.ts", "typescript", "function", i + 1, i + 1, fileHash));
    const payload = await buildRegistryFileOutlinePayload({
        codebaseRoot: "/r", file: "many.ts", symbols,
        limitSymbols: COMPLETE_FILE_OUTLINE_MAX_SYMBOLS,
        resolveMode: "outline", publishedSpans: true,
        buildCallGraphHint: (symbol) => ({ supported: true, validated: true, validatedAt: "2026-10-20", relationshipBuiltAt: "2026-10-20", symbolRef: { file: symbol.file, symbolId: symbol.symbolInstanceId } }),
        buildOutlineSpanWarningCodes: () => [],
        readSourceLines: async () => undefined,
    });
    assert.equal(payload.status, "ok");
    assert.equal(payload.outline?.symbols.length, COMPLETE_FILE_OUTLINE_MAX_SYMBOLS);
    assert.equal(payload.hasMore, true);
});

test("handler-level complete outline returns the 20,000-symbol ceiling with hasMore beyond it", async (t) => {
    const count = COMPLETE_FILE_OUTLINE_MAX_SYMBOLS + 1;
    const source = Array.from({ length: count }, (_unused, i) => `export const s${i} = ${i};`).join("\n") + "\n";
    const fileHash = createHash("sha256").update(source).digest("hex");
    const symbols: SymbolRecord[] = Array.from({ length: count }, (_unused, i) =>
        record(`s${i}`, "many.ts", "typescript", "function", i + 1, i + 1, fileHash));
    const f = makeFixture(t, { file: "many.ts", source, symbols });
    const complete = await f.handlers.resolveCompleteFileOutline(
        { path: f.root, file: "many.ts" }, f.policy, { requireCurrentSource: true });
    assert.equal(complete.status, "ok");
    assert.equal(complete.hasMore, true);
    assert.equal(complete.outline?.symbols.length, COMPLETE_FILE_OUTLINE_MAX_SYMBOLS);
    assert.equal(f.counters.leaseAcquired, 1);
    assert.equal(f.counters.leaseReleased, f.counters.leaseAcquired);
});

// Differential coverage: the former public pagination walk (40 pages x
// 500 limitSymbols, each page also capped by the 48 KiB response budget)
// against the typed single-pass complete outline, through the real
// handlers and the real downstream `detect_changes` seeding.

const gitCommitBase = (root: string, baseFiles: Record<string, string>, modifiedFiles: Record<string, string>) => {
    execFileSync("git", ["init", "-q"], { cwd: root });
    execFileSync("git", ["config", "user.email", "fixture@example.invalid"], { cwd: root });
    execFileSync("git", ["config", "user.name", "Fixture"], { cwd: root });
    for (const [file, content] of Object.entries(baseFiles)) fs.writeFileSync(path.join(root, file), content);
    execFileSync("git", ["add", "."], { cwd: root });
    execFileSync("git", ["commit", "-qm", "base"], { cwd: root });
    for (const [file, content] of Object.entries(modifiedFiles)) fs.writeFileSync(path.join(root, file), content);
};

type CompleteOutlineFixture = ReturnType<typeof makeFixture>;

/** The former `detect_changes` fallback: public pages of 500, byte-budgeted. */
const oldWalkOutline = (f: CompleteOutlineFixture) => async (file: string, publishedSource?: Buffer) =>
    readCompleteFileOutline(async (startLine, symbolOffset) => {
        const response = await f.handlers.handleFileOutline({ path: f.root, file, limitSymbols: 500,
            ...(symbolOffset === undefined ? {} : { symbolOffset }),
            ...(startLine === undefined ? {} : { start_line: startLine }) }, f.policy,
        { requireCurrentSource: true, ...(publishedSource ? { publishedSource } : {}) });
        return JSON.parse(response.content[0].text) as FileOutlineResponseEnvelope;
    });

const newOutline = (f: CompleteOutlineFixture) => async (file: string, publishedSource?: Buffer) =>
    f.handlers.resolveCompleteFileOutline({ path: f.root, file }, f.policy,
        { requireCurrentSource: true, ...(publishedSource ? { publishedSource } : {}) });

const runSeedImpact = (f: CompleteOutlineFixture, outline: ReturnType<typeof newOutline>) =>
    detectChangeImpact({ path: f.root, codebaseRoot: f.root, baseRef: "HEAD", depth: 1, limit: 20 }, {
        outline,
        callers: async (_root, symbol) => ({
            status: "ok", path: f.root,
            symbolRef: { file: symbol.file, symbolId: symbol.symbolId },
            supported: true, direction: "callers", depth: 1, limit: 20,
            nodes: [{ symbolId: symbol.symbolId, symbolLabel: symbol.symbolLabel ?? `function ${symbol.symbolId}()`,
                file: symbol.file, language: symbol.language ?? "typescript", span: symbol.span }],
            edges: [], notes: [], exactReferences: [],
        } as unknown as CallGraphResponseEnvelope),
    });

test("complete outline extends the former public walk as a prefix on a 6000-symbol file", async (t) => {
    const fnCount = 6000;
    const source = Array.from({ length: fnCount }, (_unused, i) => `export const fn${i} = ${i};`).join("\n") + "\n";
    const fileHash = createHash("sha256").update(source).digest("hex");
    const symbols: SymbolRecord[] = [
        record("Big", "big.ts", "typescript", "class", 1, fnCount, fileHash),
        ...Array.from({ length: fnCount }, (_unused, i) =>
            record(`fn${i}`, "big.ts", "typescript", "function", i + 1, i + 1, fileHash)),
    ];
    const f = makeFixture(t, { file: "big.ts", source, symbols });

    f.resetCounters();
    const { walk, pages, offsets } = f.paginatedWalk();
    const walked = await walk;
    const walkCounters = { ...f.counters };

    f.resetCounters();
    const complete = await f.handlers.resolveCompleteFileOutline(
        { path: f.root, file: "big.ts" }, f.policy, { requireCurrentSource: true });

    assert.equal(walked.status, "ok");
    assert.ok(walked.outline);
    assert.equal(complete.status, "ok");
    assert.ok(complete.outline);
    // Former walk: the 40-page cap is reached while symbols remain, so the
    // merged envelope discloses truncation and stops far short of the file.
    assert.equal(pages(), 40);
    assert.equal(offsets.length, 40);
    assert.equal(walked.hasMore, true);
    assert.ok(walked.outline.symbols.length < complete.outline.symbols.length);
    // Typed path: every symbol under the internal ceiling, no truncation.
    assert.equal(complete.outline.symbols.length, fnCount + 1);
    assert.equal(complete.hasMore, false);
    assert.equal(complete.outline.symbols.at(-1)?.symbolId, `fn${fnCount - 1}`);
    // Prefix property: each walked symbol is identical (id, span, label,
    // call-graph hint) to the complete outline's symbol at the same index;
    // the recovered symbols are exactly the tail the walk never reached.
    const walkedIds = walked.outline.symbols.map(symbol => symbol.symbolId);
    assert.deepEqual(walkedIds, complete.outline.symbols.slice(0, walkedIds.length).map(symbol => symbol.symbolId));
    assert.deepEqual(walked.outline.symbols,
        JSON.parse(JSON.stringify(complete.outline.symbols.slice(0, walkedIds.length))) as typeof walked.outline.symbols);
    // One pass of work against forty passes plus per-page serialization.
    assert.deepEqual(f.counters, {
        prepareNavigationRead: 1, loadSymbolsByFile: 1, relationshipNavigation: 1,
        touchWatched: 1, freshnessHashCalls: 1, stringifyCalls: 0,
        leaseAcquired: 1, leaseReleased: 1,
    });
    assert.equal(walkCounters.leaseReleased, walkCounters.leaseAcquired);
    assert.equal(walkCounters.loadSymbolsByFile, 40);
    assert.ok(walkCounters.stringifyCalls > 40);
    assert.ok(walkCounters.freshnessHashCalls > 1);
});

test("detect_changes seeds the recovered inner symbol, not only its enclosing class", async (t) => {
    const fillerCount = 6000;
    const baseLines = ["export class Big {"];
    for (let i = 0; i < fillerCount; i += 1) baseLines.push(`  filler${i}() { return ${i}; }`);
    baseLines.push("  lastInner() {", "    return 2;", "  }");
    const modifiedLines = [...baseLines];
    modifiedLines[fillerCount + 1] = "  lastInner() { /* changed */";
    modifiedLines[fillerCount + 2] = "    return 3;";
    const source = modifiedLines.join("\n") + "\n";
    const fileHash = createHash("sha256").update(source).digest("hex");
    const symbols: SymbolRecord[] = [
        record("Big", "big.ts", "typescript", "class", 1, fillerCount + 4, fileHash),
        ...Array.from({ length: fillerCount }, (_unused, i) =>
            record(`filler${i}`, "big.ts", "typescript", "function", i + 2, i + 2, fileHash)),
        record("lastInner", "big.ts", "typescript", "function", fillerCount + 2, fillerCount + 4, fileHash),
    ];
    const f = makeFixture(t, { file: "big.ts", source, symbols });
    gitCommitBase(f.root, { "big.ts": baseLines.join("\n") + "\n" }, { "big.ts": source });

    f.resetCounters();
    const completeImpact = await runSeedImpact(f, newOutline(f));
    const completeCounters = { ...f.counters };

    f.resetCounters();
    const walkedImpact = await runSeedImpact(f, oldWalkOutline(f));

    // Intended seeding contract: a hunk inside a member seeds that member.
    // The two changed lines are one overlapping hunk inside lastInner and
    // dedupe to a single seed; the complete outline needs no truncation
    // disclosure and costs one handler pass.
    assert.deepEqual(completeImpact.seeds.map(seed => seed.symbolId), ["lastInner"]);
    assert.equal(completeImpact.truncated, false);
    assert.equal(completeCounters.loadSymbolsByFile, 1);
    // Characterized former behavior (the data loss being corrected, not an
    // endorsed oracle): the walk never reached lastInner, so its hunk could
    // only seed the enclosing class, and the outline disclosed truncation.
    assert.ok(!walkedImpact.seeds.some(seed => seed.symbolId === "lastInner"));
    assert.equal(walkedImpact.truncated, true);
    assert.equal(f.counters.loadSymbolsByFile, 40);
});

test("recovered precise seeds are accounted for when they consume the 50-seed budget", async (t) => {
    const aCount = 6000;
    const aBaseLines = Array.from({ length: aCount }, (_unused, i) => `export const a${i} = ${i};`);
    const aModifiedLines = [...aBaseLines];
    aModifiedLines[0] = "export const a0 = 100000;";
    aModifiedLines[aCount - 1] = `export const a${aCount - 1} = 100000;`;
    const bBaseLines: string[] = [];
    const bModifiedLines: string[] = [];
    for (let i = 0; i < 49; i += 1) {
        bBaseLines.push(`export function b${i}() {`, `  return ${i};`, "}");
        bModifiedLines.push(`export function b${i}() {`, `  return ${1000 + i};`, "}");
    }
    const aSource = aModifiedLines.join("\n") + "\n";
    const bSource = bModifiedLines.join("\n") + "\n";
    const aHash = createHash("sha256").update(aSource).digest("hex");
    const bHash = createHash("sha256").update(bSource).digest("hex");
    const aSymbols = Array.from({ length: aCount }, (_unused, i) =>
        record(`a${i}`, "a.ts", "typescript", "function", i + 1, i + 1, aHash));
    const bSymbols = Array.from({ length: 49 }, (_unused, i) =>
        record(`b${i}`, "b.ts", "typescript", "function", 3 * i + 1, 3 * i + 3, bHash));
    const f = makeFixture(t, { file: "a.ts", source: aSource, symbols: aSymbols,
        extraFiles: [{ file: "b.ts", source: bSource, symbols: bSymbols }] });
    gitCommitBase(f.root,
        { "a.ts": aBaseLines.join("\n") + "\n", "b.ts": bBaseLines.join("\n") + "\n" },
        { "a.ts": aSource, "b.ts": bSource });

    const walkedImpact = await runSeedImpact(f, oldWalkOutline(f));
    const completeImpact = await runSeedImpact(f, newOutline(f));

    // Former walk: a0 plus b0..b48 are the only precise candidates (50); the
    // hunk in a4999 maps to no walked symbol. Seeded plus omitted accounts
    // for every candidate, with no silent loss.
    assert.ok(!walkedImpact.seeds.some(seed => seed.symbolId === `a${aCount - 1}`));
    assert.equal(walkedImpact.omitted.seeds + walkedImpact.seeds.length, 50);
    // Complete outline: a4999 is a precise candidate too (51 total). It takes
    // a round-robin slot, so one previously seeded candidate is dropped by
    // the budget; the accounting invariants disclose that loss instead of
    // hiding it. Which candidate the round-robin drops is not frozen here.
    const completeIds = completeImpact.seeds.map(seed => seed.symbolId);
    assert.ok(completeIds.includes("a0"));
    assert.ok(completeIds.includes(`a${aCount - 1}`));
    assert.equal(completeImpact.omitted.seeds + completeImpact.seeds.length, 51);
    assert.equal(completeImpact.seedOmittedFiles.reduce((sum, entry) => sum + entry.omittedSeedCount, 0), 1);
    assert.equal(completeImpact.truncated, true);
});
