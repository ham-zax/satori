import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";
import type { SymbolRecord, SymbolRegistry } from "@satori-code/core";
import {
    createImpactReferenceBatch,
    findExactPublishedSourceReferences,
    type ExactReferenceSourceRead,
} from "./exact-reference-search.js";

test("exact reference cancellation drains started reads before rejecting", async () => {
    const nav = registry();
    const target = nav.symbolsByInstanceId.get("target")!;
    const controller = new AbortController();
    const reason = new Error("deterministic read cancellation");
    const pending: Array<() => void> = [];
    let active = 0;
    let started = 0;
    let readsStarted!: () => void;
    const startedGate = new Promise<void>((resolve) => { readsStarted = resolve; });
    const input = {
        registry: nav,
        target,
        signal: controller.signal,
        readPublishedSource: async (file: string) => {
            active += 1;
            started += 1;
            if (started === 3) readsStarted();
            await new Promise<void>((resolve) => { pending.push(resolve); });
            active -= 1;
            return { status: "ok" as const, text: sources.get(file)! };
        },
    };
    const result = findExactPublishedSourceReferences(input);
    let settled = false;
    const assertion = assert.rejects(result, (error: unknown) => {
        assert.equal(active, 0, "all started reads must finish before the lease can release");
        return error === reason;
    }).finally(() => { settled = true; });
    await startedGate;
    controller.abort(reason);
    pending[0]!();
    // Flush continuations while two reads remain blocked by explicit gates.
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(settled, false);
    assert.equal(active, 2);
    for (const resolve of pending.slice(1)) resolve();
    await assertion;
});

function symbol(input: Partial<SymbolRecord> & Pick<SymbolRecord, "symbolInstanceId" | "name" | "file">): SymbolRecord {
    const { symbolInstanceId, name, file, ...overrides } = input;
    return {
        symbolKey: symbolInstanceId,
        language: "typescript",
        kind: "function",
        qualifiedName: overrides.qualifiedName ?? name,
        label: overrides.label ?? `function ${name}()`,
        span: overrides.span ?? { startLine: 1, endLine: 3 },
        parentQualifiedNamePath: [],
        fileHash: "fixture",
        extractorVersion: "fixture",
        ...overrides,
        symbolInstanceId,
        name,
        file,
    } as SymbolRecord;
}

function registry(): SymbolRegistry {
    const target = symbol({
        symbolInstanceId: "target",
        name: "request",
        file: "src/target.ts",
        span: { startLine: 1, endLine: 1 },
    });
    const caller = symbol({
        symbolInstanceId: "caller",
        name: "run",
        file: "src/caller.ts",
        span: { startLine: 1, endLine: 3 },
    });
    const ignored = symbol({
        symbolInstanceId: "ignored",
        name: "ignoredRun",
        file: "src/ignored/caller.ts",
        span: { startLine: 1, endLine: 3 },
    });
    return {
        manifest: {
            files: [
                { path: "src/caller.ts" },
                { path: "src/ignored/caller.ts" },
                { path: "src/target.ts" },
            ],
        },
        symbolsByFile: new Map([
            ["src/target.ts", [target]],
            ["src/caller.ts", [caller]],
            ["src/ignored/caller.ts", [ignored]],
        ]),
        symbolsByInstanceId: new Map([
            [target.symbolInstanceId, target],
            [caller.symbolInstanceId, caller],
            [ignored.symbolInstanceId, ignored],
        ]),
    } as unknown as SymbolRegistry;
}

const sources = new Map([
    ["src/target.ts", "export function request() {}\n"],
    ["src/caller.ts", "export function run(client: any) {\n  return client.request();\n}\n"],
    ["src/ignored/caller.ts", "export function ignoredRun(client: any) {\n  return client.request();\n}\n"],
]);

test("exact reference search materializes only the bounded prefix but counts every match", async (t) => {
    const nav = registry();
    const target = nav.symbolsByInstanceId.get("target")!;
    const getSymbols = nav.symbolsByFile.get.bind(nav.symbolsByFile);
    let materialized = 0;
    t.mock.method(nav.symbolsByFile, "get", (file: string) => {
        materialized += 1;
        if (materialized > 2) throw new Error("materialized occurrence beyond result limit");
        return getSymbols(file);
    });
    const result = await findExactPublishedSourceReferences({
        registry: nav,
        target,
        limit: 2,
        readPublishedSource: async (file) => ({
            status: "ok",
            text: file === "src/caller.ts" ? "client.request();\n".repeat(5000) : sources.get(file)!,
        }),
    });
    assert.equal(materialized, 2);
    assert.equal(result.coverage.matchedOccurrenceCount, 5002);
    assert.equal(result.coverage.inspectedFileCount, 3);
    assert.equal(result.coverage.returnedOccurrenceCount, 2);
    assert.deepEqual(result.references.map((reference) => [reference.file, reference.span.startLine]), [
        ["src/caller.ts", 1], ["src/caller.ts", 2],
    ]);
    assert.deepEqual(result.coverage.reasons, [{
        code: "result_limit",
        detail: "Matched 5002 occurrences; returned first 2 in deterministic source order.",
    }]);
});

test("bounded exact references equal the unlimited source-order prefix", async () => {
    const nav = registry();
    const input = {
        registry: nav,
        target: nav.symbolsByInstanceId.get("target")!,
        readPublishedSource: async (file: string) => ({ status: "ok" as const, text: sources.get(file)! }),
    };
    const unlimited = await findExactPublishedSourceReferences({ ...input, limit: 100 });
    for (const limit of [1, 2, 3, 4]) {
        const result = await findExactPublishedSourceReferences({ ...input, limit });
        assert.deepEqual(result.references, unlimited.references.slice(0, limit));
        assert.equal(result.coverage.matchedOccurrenceCount, unlimited.coverage.matchedOccurrenceCount);
        if (limit >= unlimited.references.length) assert.deepEqual(result, unlimited);
    }
});

test("offset pages concatenate to the unlimited source-order references", async () => {
    const nav = registry();
    // A recursive call on the declaration line is an identifier even on a later page.
    const pagedSources = new Map([...sources, ["src/target.ts", "export function request() { return request(); }\n"]]);
    const input = {
        registry: nav,
        target: nav.symbolsByInstanceId.get("target")!,
        readPublishedSource: async (file: string) => ({ status: "ok" as const, text: pagedSources.get(file)! }),
    };
    const unlimited = await findExactPublishedSourceReferences({ ...input, limit: 100 });
    assert.ok(unlimited.references.length >= 3);
    assert.ok(unlimited.references.some((reference) => reference.file === "src/target.ts" && reference.occurrenceKind === "identifier"));
    for (const limit of [1, 2]) {
        const pages = [];
        let offset: number | undefined = 0;
        while (offset !== undefined) {
            const page = await findExactPublishedSourceReferences({ ...input, limit, offset });
            assert.equal(page.coverage.matchedOccurrenceCount, unlimited.coverage.matchedOccurrenceCount);
            pages.push(...page.references);
            offset = page.nextOffset;
        }
        // Classification (declaration vs reference) must not depend on the page window.
        assert.deepEqual(pages, unlimited.references);
    }
    assert.equal(unlimited.nextOffset, undefined);
});

function sha256(value: string): string {
    return crypto.createHash("sha256").update(value).digest("hex");
}

function withPublishedHashes(nav: SymbolRegistry): SymbolRegistry {
    return {
        ...nav,
        manifest: {
            ...nav.manifest,
            files: nav.manifest.files.map((entry) => ({
                ...entry,
                hash: sha256(sources.get(entry.path)!),
            })),
        },
    } as SymbolRegistry;
}

test("exact reference search scans the scoped Publication source universe without ranking", async () => {
    const nav = registry();
    const target = nav.symbolsByInstanceId.get("target")!;
    const inspected: string[] = [];
    const result = await findExactPublishedSourceReferences({
        registry: nav,
        target,
        scope: { subtree: "src", excludePaths: ["src/ignored"] },
        limit: 10,
        readPublishedSource: async (file) => {
            inspected.push(file);
            return { status: "ok", text: sources.get(file)! };
        },
    });

    assert.equal(result.coverage.status, "complete");
    assert.deepEqual(inspected, ["src/caller.ts", "src/target.ts"]);
    assert.equal(result.coverage.eligibleFileCount, 2);
    assert.equal(result.coverage.inspectedFileCount, 2);
    assert.equal(result.references.length, 2);
    const caller = result.references.find((reference) => reference.file === "src/caller.ts");
    assert.ok(caller);
    assert.equal(caller!.occurrenceKind, "member");
    assert.equal(caller!.owningSymbol?.symbolId, "caller");
    assert.equal(caller!.span.startLine, 2);
    assert.equal(caller!.matchedText, "request");
    assert.equal(caller!.evidenceClass, "published_source_text");
});

test("exact reference completeness becomes partial for output limits or skipped source", async () => {
    const nav = registry();
    const target = nav.symbolsByInstanceId.get("target")!;
    const limited = await findExactPublishedSourceReferences({
        registry: nav,
        target,
        scope: { includePaths: ["src/caller.ts", "src/target.ts"] },
        limit: 1,
        readPublishedSource: async (file) => ({ status: "ok", text: sources.get(file)! }),
    });
    assert.equal(limited.coverage.status, "partial");
    assert.equal(limited.coverage.inspectedFileCount, 2);
    assert.equal(limited.coverage.matchedOccurrenceCount, 2);
    assert.equal(limited.coverage.returnedOccurrenceCount, 1);
    assert.ok(limited.coverage.reasons.some((reason) => reason.code === "result_limit"));

    const skipped = await findExactPublishedSourceReferences({
        registry: nav,
        target,
        scope: { includePaths: ["src/caller.ts", "src/target.ts"] },
        readPublishedSource: async (file) => (
            file === "src/caller.ts"
                ? { status: "skipped", code: "source_too_large", detail: "fixture ceiling" }
                : { status: "ok", text: sources.get(file)! }
        ),
    });
    assert.equal(skipped.coverage.status, "partial");
    assert.equal(skipped.coverage.inspectedFileCount, 1);
    assert.equal(skipped.coverage.skippedFileCount, 1);
    assert.ok(skipped.coverage.reasons.some((reason) => (
        reason.code === "source_too_large" && reason.file === "src/caller.ts"
    )));
});

test("Publication hash without bound source bytes is source_unverified and never complete", async () => {
    const nav = withPublishedHashes(registry());
    const target = nav.symbolsByInstanceId.get("target")!;
    const result = await findExactPublishedSourceReferences({
        registry: nav,
        target,
        scope: { includePaths: ["src/caller.ts"] },
        readPublishedSource: async (file) => ({ status: "ok", text: sources.get(file)! }),
    });

    assert.equal(result.coverage.status, "partial");
    assert.equal(result.coverage.inspectedFileCount, 0);
    assert.equal(result.coverage.skippedFileCount, 1);
    assert.deepEqual(result.references, []);
    assert.ok(result.coverage.reasons.some((reason) => (
        reason.code === "source_unverified" && reason.file === "src/caller.ts"
    )));
});

test("edited target file never labels a current line by the published declaration line", async () => {
    const nav = withPublishedHashes(registry());
    const target = nav.symbolsByInstanceId.get("target")!;
    // A line added above the declaration takes the published declaration line 1.
    const edited = "request();\nexport function request() {}\n";
    const result = await findExactPublishedSourceReferences({
        registry: nav,
        target,
        scope: { includePaths: ["src/target.ts"] },
        readPublishedSource: async () => ({ status: "ok", text: edited, sourceSha256: sha256(edited) }),
    });

    assert.deepEqual(result.references.map((reference) => [
        reference.span.startLine,
        reference.occurrenceKind,
        reference.evidenceClass,
    ]), [
        [1, "identifier", "current_source_text"],
        [2, "identifier", "current_source_text"],
    ]);
    assert.equal(result.coverage.status, "partial");
});

test("Unicode identifier continuations do not create false exact references", async () => {
    const target = symbol({
        symbolInstanceId: "foo-target",
        name: "foo",
        file: "src/foo.ts",
        span: { startLine: 1, endLine: 1 },
    });
    const nav = {
        manifest: { files: [{ path: "src/foo.ts" }] },
        symbolsByFile: new Map([["src/foo.ts", [target]]]),
        symbolsByInstanceId: new Map([[target.symbolInstanceId, target]]),
    } as unknown as SymbolRegistry;
    const text = [
        "foo();",
        "fooβ();",
        "βfoo();",
        "foo\u0301();",
        "foo$bar();",
        "foo_bar();",
    ].join("\n");

    const result = await findExactPublishedSourceReferences({
        registry: nav,
        target,
        readPublishedSource: async () => ({ status: "ok", text }),
    });

    assert.equal(result.coverage.status, "complete");
    assert.deepEqual(result.references.map((reference) => reference.span.startLine), [1]);
    assert.equal(result.references[0]?.matchedText, "foo");
});

test("identifier fast path equals the full scan for files without the identifier", async () => {
    // Both fixtures contribute zero occurrences from src/ignored/caller.ts:
    // one omits the identifier entirely (fast path), the other contains it only
    // inside a longer identifier (full scan). Identical output proves the fast
    // path skips exactly the files the scan would have found nothing in.
    const nav = registry();
    const target = nav.symbolsByInstanceId.get("target")!;
    const run = (text: string) => findExactPublishedSourceReferences({
        registry: nav,
        target,
        scope: { includePaths: ["src/caller.ts", "src/ignored/caller.ts"] },
        readPublishedSource: async (file) => ({
            status: "ok" as const,
            text: file === "src/ignored/caller.ts" ? text : sources.get(file)!,
        }),
    });

    const fastPath = await run("export const unrelated = 1;\n");
    const fullScan = await run("export const requestUnrelated = 1;\n");

    assert.deepEqual(fastPath, fullScan);
    assert.equal(fastPath.coverage.status, "complete");
    assert.equal(fastPath.coverage.inspectedFileCount, 2);
    assert.equal(fastPath.coverage.skippedFileCount, 0);
    assert.equal(fastPath.coverage.matchedOccurrenceCount, 1);
    assert.deepEqual(fastPath.coverage.reasons, []);
    assert.deepEqual(fastPath.references.map((reference) => reference.file), ["src/caller.ts"]);
});

test("identifier fast path keeps source_changed coverage for edited files without the identifier", async () => {
    const nav = withPublishedHashes(registry());
    const target = nav.symbolsByInstanceId.get("target")!;
    const run = (text: string) => findExactPublishedSourceReferences({
        registry: nav,
        target,
        scope: { includePaths: ["src/ignored/caller.ts"] },
        readPublishedSource: async () => ({ status: "ok" as const, text, sourceSha256: sha256(text) }),
    });

    const fastPath = await run("export const unrelated = 1;\n");
    const fullScan = await run("export const requestUnrelated = 1;\n");

    assert.deepEqual(fastPath, fullScan);
    assert.equal(fastPath.coverage.status, "partial");
    assert.equal(fastPath.coverage.inspectedFileCount, 1);
    assert.equal(fastPath.coverage.skippedFileCount, 0);
    assert.equal(fastPath.coverage.matchedOccurrenceCount, 0);
    assert.deepEqual(fastPath.references, []);
    assert.deepEqual(fastPath.coverage.reasons.map((reason) => reason.code), ["source_changed"]);
});

test("exact reference reads overlap but results keep path order", async () => {
    const nav = registry();
    const target = nav.symbolsByInstanceId.get("target")!;
    let inFlight = 0;
    let maxInFlight = 0;
    const order = ["src/caller.ts", "src/ignored/caller.ts", "src/target.ts"];
    const result = await findExactPublishedSourceReferences({
        registry: nav,
        target,
        limit: 10,
        readPublishedSource: async (file) => {
            inFlight += 1;
            maxInFlight = Math.max(maxInFlight, inFlight);
            // Earlier paths finish last.
            await new Promise((resolve) => setTimeout(resolve, (order.length - order.indexOf(file)) * 5));
            inFlight -= 1;
            return { status: "ok", text: sources.get(file)! };
        },
    });

    assert.equal(maxInFlight, 3);
    assert.deepEqual(result.references.map((reference) => [reference.file, reference.occurrenceKind]), [
        ["src/caller.ts", "member"],
        ["src/ignored/caller.ts", "member"],
        ["src/target.ts", "declaration"],
    ]);
});

test("one impact request shares authorized reads across seeds and preserves exact evidence", async () => {
    const nav = registry();
    const targets = [...nav.symbolsByInstanceId.values()];
    const ids = targets.map(target => target.symbolInstanceId);
    const batch = createImpactReferenceBatch(ids);
    let reads = 0;
    const readPublishedSource = async (file: string) => {
        reads++;
        if (file.includes("ignored")) return { status: "skipped" as const, code: "source_unreadable" as const };
        return { status: "ok" as const, text: sources.get(file)!, sourceSha256: "a".repeat(64) };
    };
    const entries = nav.manifest.files;
    Object.assign(entries[0]!, { hash: "b".repeat(64) });
    const input = { registry: nav, readPublishedSource, limit: Number.MAX_SAFE_INTEGER };
    const expected = await Promise.all(targets.map(target => findExactPublishedSourceReferences({ ...input, target })));
    reads = 0;
    for (const [i, target] of targets.entries()) {
        assert.deepEqual(await batch({ ...input, target }), expected[i]);
    }
    assert.equal(reads, entries.length);
    const other = registry();
    const changed = { ...input, registry: other, target: other.symbolsByInstanceId.get("caller")! };
    assert.deepEqual(await batch(changed), await findExactPublishedSourceReferences(changed));
    assert.equal(reads, entries.length * 3, "a different registry cannot reuse the first observation");
    const repaired = { ...targets[0]!, span: { startLine: 2, endLine: 2 } };
    assert.deepEqual(await batch({ ...input, target: repaired }), await findExactPublishedSourceReferences({ ...input, target: repaired }));
});

test("impact batches fall back for partial, scoped and paged observations", async () => {
    const nav = registry();
    const target = nav.symbolsByInstanceId.get("target")!;
    const caller = nav.symbolsByInstanceId.get("caller")!;
    const readPublishedSource = async (file: string) => ({
        status: "ok" as const,
        text: file === caller.file ? "run();\n".repeat(4200) : sources.get(file)!,
    });
    const input = { registry: nav, readPublishedSource, limit: Number.MAX_SAFE_INTEGER };
    const batch = createImpactReferenceBatch(["target", "caller"]);
    await batch({ ...input, target });
    for (const request of [
        { ...input, target: caller },
        { ...input, target, scope: { excludePaths: ["src/ignored"] } },
        { ...input, target, offset: 1 },
        { ...input, target, limit: 1 },
    ]) {
        assert.deepEqual(await batch(request), await findExactPublishedSourceReferences(request));
    }
    const signal = AbortSignal.abort(new Error("cancelled between seeds"));
    await assert.rejects(batch({ ...input, target, signal }), error => error === signal.reason);
});

test("failed impact reference batches drain all pending reads before returning", async () => {
    const nav = registry();
    const batch = createImpactReferenceBatch(["target", "caller"]);
    let active = 0;
    const failure = new Error("injected observation failure");
    await assert.rejects(batch({
        registry: nav, target: nav.symbolsByInstanceId.get("target")!, limit: Number.MAX_SAFE_INTEGER,
        readPublishedSource: async file => {
            if (file === "src/caller.ts") throw failure;
            active++;
            await new Promise<void>(resolve => setImmediate(resolve));
            active--;
            return { status: "ok", text: "" };
        },
    }), error => error === failure);
    assert.equal(active, 0);
});

test("readPublishedSourceSync path matches async path across batches, pagination, dirty files, and cancellation", async () => {
    const fileCount = 70;
    const files: Array<{ path: string; hash: string }> = [];
    const symbolsByFile = new Map<string, SymbolRecord[]>();
    const symbolsByInstanceId = new Map<string, SymbolRecord>();
    const fileContents = new Map<string, string>();
    const target = symbol({
        symbolInstanceId: "target",
        name: "request",
        file: "src/f000.ts",
        span: { startLine: 1, endLine: 1 },
    });
    symbolsByFile.set("src/f000.ts", [target]);
    symbolsByInstanceId.set(target.symbolInstanceId, target);
    for (let i = 0; i < fileCount; i += 1) {
        const rel = `src/f${String(i).padStart(3, "0")}.ts`;
        const content = i === 0
            ? "export function request() {}\n"
            : i % 5 === 0
                ? `export function caller${i}() { return request(); }\n`
                : `export const unrelated${i} = ${i};\n`;
        fileContents.set(rel, content);
        const hash = i === 10 ? sha256("stale-published-content") : sha256(content);
        files.push({ path: rel, hash });
    }
    const nav = {
        manifest: { files },
        symbolsByFile,
        symbolsByInstanceId,
    } as unknown as SymbolRegistry;

    const readOne = (file: string) => {
        if (file === "src/f025.ts") return { status: "skipped" as const, code: "source_replaced" as const, detail: "swapped" };
        const text = fileContents.get(file)!;
        return { status: "ok" as const, text, sourceSha256: sha256(text) };
    };

    const asyncResult = await findExactPublishedSourceReferences({
        registry: nav,
        target,
        limit: 5,
        offset: 2,
        readPublishedSource: async (file) => readOne(file),
    });
    let batches = 0;
    const syncResult = await findExactPublishedSourceReferences({
        registry: nav,
        target,
        limit: 5,
        offset: 2,
        readPublishedSource: async () => { throw new Error("async reader should not run when sync reader is supplied"); },
        readPublishedSourceSync: readOne,
        beforeSyncBatch: () => { batches += 1; },
    });
    assert.deepEqual(syncResult, asyncResult);
    assert.equal(batches, 3, "70 files in 32-file batches should invoke beforeSyncBatch 3 times");

    // Cancellation mid-scan stops before subsequent batches
    const controller = new AbortController();
    const cancelReason = new Error("sync_batch_cancelled");
    let syncReads = 0;
    await assert.rejects(
        () => findExactPublishedSourceReferences({
            registry: nav,
            target,
            signal: controller.signal,
            readPublishedSource: async () => ({ status: "ok", text: "" }),
            readPublishedSourceSync: (file) => {
                syncReads += 1;
                if (syncReads === 10) controller.abort(cancelReason);
                return readOne(file);
            },
        }),
        (err: unknown) => err === cancelReason,
    );
    assert.equal(syncReads, 10);

    // Impact batch strips readPublishedSourceSync so multi-seed deduplication still runs
    const batch = createImpactReferenceBatch(["target"]);
    let asyncCalls = 0;
    const batched = await batch({
        registry: nav,
        target,
        limit: Number.MAX_SAFE_INTEGER,
        readPublishedSource: async (file) => {
            asyncCalls += 1;
            return readOne(file);
        },
        readPublishedSourceSync: () => { throw new Error("impact batch must not bypass shared async reader"); },
    });
    assert.equal(asyncCalls, fileCount);
    assert.equal(batched.coverage.inspectedFileCount, fileCount - 1);
});

test("exact references include trimmed lineText snippets and center long lines around the match", async () => {
    const longPrefix = "a".repeat(140);
    const longSuffix = "b".repeat(140);
    const source = [
        "export function targetFn(x: number) { return x; }",
        "    const result = targetFn(42);",
        `const wide = "${longPrefix}" + targetFn(99) + "${longSuffix}";`,
    ].join("\n");
    const target: SymbolRecord = {
        symbolInstanceId: "sym_targetFn",
        symbolKey: "src/a.ts:1:1:function:targetFn",
        name: "targetFn",
        qualifiedName: "targetFn",
        parentQualifiedNamePath: [],
        kind: "function",
        file: "src/a.ts",
        label: "function targetFn(x: number)",
        span: { startLine: 1, endLine: 1 },
        language: "typescript",
        fileHash: "h1",
        extractorVersion: "1",
    };
    const registry = {
        manifest: { files: [{ path: "src/a.ts" }] },
        symbolsByFile: new Map([["src/a.ts", [target]]]),
    } as unknown as SymbolRegistry;

    const result = await findExactPublishedSourceReferences({
        registry,
        target,
        readPublishedSource: async () => ({ status: "ok", text: source }),
    });

    assert.equal(result.references.length, 3);
    assert.equal(result.references[0]?.lineText, "export function targetFn(x: number) { return x; }");
    assert.equal(result.references[1]?.lineText, "const result = targetFn(42);");
    const longSnippet = result.references[2]?.lineText ?? "";
    assert.ok(longSnippet.includes("targetFn(99)"), `expected match in centered snippet: ${longSnippet}`);
    assert.ok(longSnippet.length <= 202, `expected bounded snippet length, got ${longSnippet.length}`);
    assert.ok(longSnippet.startsWith("…") && longSnippet.endsWith("…"));
});

test("immediately-resolved scans and multi-seed impact batches yield for queued cancellation", async () => {
    const fileCount = 256;
    const files: Array<{ path: string; hash: string }> = [];
    const symbolsByFile = new Map<string, SymbolRecord[]>();
    const symbolsByInstanceId = new Map<string, SymbolRecord>();
    const seedA = symbol({ symbolInstanceId: "seedA", name: "alphaFn", file: "src/f000.ts", span: { startLine: 1, endLine: 1 } });
    const seedB = symbol({ symbolInstanceId: "seedB", name: "betaFn", file: "src/f001.ts", span: { startLine: 1, endLine: 1 } });
    symbolsByFile.set("src/f000.ts", [seedA]);
    symbolsByFile.set("src/f001.ts", [seedB]);
    symbolsByInstanceId.set(seedA.symbolInstanceId, seedA);
    symbolsByInstanceId.set(seedB.symbolInstanceId, seedB);
    for (let i = 0; i < fileCount; i++) {
        const rel = `src/f${String(i).padStart(3, "0")}.ts`;
        files.push({ path: rel, hash: sha256(`export const x${i} = ${i};\n`) });
    }
    const nav = { manifest: { files }, symbolsByFile, symbolsByInstanceId } as unknown as SymbolRegistry;

    // 1. Multi-seed impact batch with immediately-resolved reads (256 files, 2 seeds)
    {
        const controller = new AbortController();
        const reason = new Error("queued_impact_cancel");
        let readsStarted = 0;
        const batch = createImpactReferenceBatch(["seedA", "seedB"]);
        setImmediate(() => controller.abort(reason));
        await assert.rejects(
            () => batch({
                registry: nav,
                target: seedA,
                limit: Number.MAX_SAFE_INTEGER,
                signal: controller.signal,
                readPublishedSource: async (file) => {
                    readsStarted += 1;
                    return { status: "ok" as const, text: "", sourceSha256: files.find((f) => f.path === file)!.hash };
                },
            }),
            (err: unknown) => err === reason,
        );
        assert.ok(readsStarted < 100, `expected bounded cancellation before scanning all 256 files, got ${readsStarted}`);
    }

    // 2. Single-target async scan with immediately-resolved skips (0 candidates)
    {
        const controller = new AbortController();
        const reason = new Error("queued_single_cancel");
        let readsStarted = 0;
        setImmediate(() => controller.abort(reason));
        await assert.rejects(
            () => findExactPublishedSourceReferences({
                registry: nav,
                target: seedA,
                signal: controller.signal,
                readPublishedSource: async (file) => {
                    readsStarted += 1;
                    return { status: "ok" as const, text: "", sourceSha256: files.find((f) => f.path === file)!.hash };
                },
            }),
            (err: unknown) => err === reason,
        );
        assert.ok(readsStarted < 100, `expected bounded cancellation on 0-candidate async scan, got ${readsStarted}`);
    }
});

test("multi-seed impact batch with whole-file identifier prefilter matches unfiltered scan across skipped, dirty, capped, and unsupported seeds", async () => {
    const fileMap = new Map<string, { published: string; current: string; indexed: boolean }>([
        ["src/a.ts", {
            published: "export function seedAlpha() { return 1; }\nexport function seedBeta() { return seedAlpha(); }\n",
            current: "export function seedAlpha() { return 1; }\nexport function seedBeta() { return seedAlpha(); }\n",
            indexed: true,
        }],
        ["src/clean_skip.ts", {
            published: "export const unrelated = 123;\n",
            current: "export const unrelated = 123;\n",
            indexed: true,
        }],
        ["src/only_beta.ts", {
            published: "export function callerBeta() { return seedBeta(); }\n",
            current: "export function callerBeta() { return seedBeta(); }\n",
            indexed: true,
        }],
        ["src/dirty_new_alpha.ts", {
            published: "export const beforeEdit = 1;\n",
            current: "export const afterEdit = seedAlpha();\n",
            indexed: true,
        }],
        ["src/capped_unindexed.ts", {
            published: "export const inCapped = seedAlpha();\n",
            current: "export const inCapped = seedAlpha();\n",
            indexed: false,
        }],
    ]);

    const seedAlpha = symbol({ symbolInstanceId: "seedAlpha", name: "seedAlpha", file: "src/a.ts", span: { startLine: 1, endLine: 1 } });
    const seedBeta = symbol({ symbolInstanceId: "seedBeta", name: "seedBeta", file: "src/a.ts", span: { startLine: 2, endLine: 2 } });
    const nav = {
        manifest: {
            files: [...fileMap.entries()].map(([p, v]) => ({ path: p, hash: sha256(v.published) })),
        },
        symbolsByFile: new Map([["src/a.ts", [seedAlpha, seedBeta]]]),
        symbolsByInstanceId: new Map([
            [seedAlpha.symbolInstanceId, seedAlpha],
            [seedBeta.symbolInstanceId, seedBeta],
        ]),
    } as unknown as SymbolRegistry;

    const readDisk = (file: string, opened: string[]): ExactReferenceSourceRead => {
        opened.push(file);
        const entry = fileMap.get(file)!;
        return { status: "ok", text: entry.current, sourceSha256: sha256(entry.current) };
    };

    // Ground truth without prefilter
    const unfilteredOpened: string[] = [];
    const expectedAlpha = await findExactPublishedSourceReferences({
        registry: nav,
        target: seedAlpha,
        limit: Number.MAX_SAFE_INTEGER,
        readPublishedSource: async (file) => readDisk(file, unfilteredOpened),
    });
    const expectedBeta = await findExactPublishedSourceReferences({
        registry: nav,
        target: seedBeta,
        limit: Number.MAX_SAFE_INTEGER,
        readPublishedSource: async (file) => readDisk(file, unfilteredOpened),
    });

    // Multi-seed batch with prefilter:
    // - clean_skip.ts is absent for both seeds and unchanged -> skipped via trySkipAll
    // - dirty_new_alpha.ts is absent at publication time, but changed on disk -> trySkipAll returns null, read from disk, and isProvablyAbsentForPublishedFile is NOT consulted because source_changed!
    // - capped_unindexed.ts is not in indexedPaths -> read from disk
    // - only_beta.ts is read once for seedBeta, and seedAlpha skips scanning it via per-symbol isProvablyAbsentForPublishedFile
    const prefilteredOpened: string[] = [];
    let perSymbolAbsentChecks = 0;
    const batch = createImpactReferenceBatch(["seedAlpha", "seedBeta"]);
    const resolveBatchPrefilter = async () => ({
        trySkipAll: (file: string): ExactReferenceSourceRead | null => {
            if (file === "src/clean_skip.ts") {
                return { status: "ok", text: "", sourceSha256: sha256(fileMap.get(file)!.published) };
            }
            // dirty_new_alpha.ts fails stat witness on disk -> returns null
            return null;
        },
        isProvablyAbsentForPublishedFile: (identifier: string, file: string, observedHash: string): boolean => {
            const entry = fileMap.get(file);
            if (!entry || !entry.indexed || observedHash !== sha256(entry.published)) return false;
            if (identifier === "seedAlpha" && file === "src/only_beta.ts") {
                perSymbolAbsentChecks += 1;
                return true;
            }
            return false;
        },
    });

    const actualAlpha = await batch({
        registry: nav,
        target: seedAlpha,
        limit: Number.MAX_SAFE_INTEGER,
        readPublishedSource: async (file) => readDisk(file, prefilteredOpened),
        resolveBatchPrefilter,
    });
    const actualBeta = await batch({
        registry: nav,
        target: seedBeta,
        limit: Number.MAX_SAFE_INTEGER,
        readPublishedSource: async (file) => readDisk(file, prefilteredOpened),
        resolveBatchPrefilter,
    });

    assert.deepEqual(actualAlpha, expectedAlpha);
    assert.deepEqual(actualBeta, expectedBeta);
    assert.equal(prefilteredOpened.includes("src/clean_skip.ts"), false, "clean_skip.ts must skip disk read");
    assert.deepEqual(prefilteredOpened.sort(), [
        "src/a.ts",
        "src/capped_unindexed.ts",
        "src/dirty_new_alpha.ts",
        "src/only_beta.ts",
    ]);
    assert.equal(perSymbolAbsentChecks, 1, "seedAlpha should skip scanning only_beta.ts via per-symbol absence");
});
