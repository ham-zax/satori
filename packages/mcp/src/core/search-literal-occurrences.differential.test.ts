import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
    buildIdentifierPostingsBuffer,
    createNativeLiteralClient,
    extractWholeFileIdentifierTokens,
    isValidUtf8Bytes,
    parseIdentifierPostingsBuffer,
    type NativeLiteralClient,
} from "@satori-code/core";
import { createSessionWorkspacePolicy } from "./session-workspace-policy.js";
import {
    extractIdentifierRunLiteralPhrases,
    findSearchLiteralOccurrences,
    LiteralUtf8WitnessStore,
    restrictIndexedPathsToUtf8Witnesses,
    type LiteralRequest,
} from "./search-literal-occurrences.js";

const hashBytes = (content: string | Buffer) => createHash("sha256").update(content).digest("hex");
const quoted = (phrase: string): LiteralRequest => ({ kind: "quoted", phrases: [phrase], phrasesTruncated: false });

/** Deterministic PRNG (mulberry32); never Math.random in this suite. */
function mulberry32(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function agedSignature(stat: fs.Stats, capturedAtMs: number) {
    return { size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, observedAtMs: capturedAtMs };
}

type FixtureFile = { path: string; language: string; hash: string };
type Fixture = {
    root: string;
    files: FixtureFile[];
    publishedHashes: Map<string, string>;
    sourceStats: Map<string, ReturnType<typeof agedSignature>>;
    nowMs: number;
    workspacePolicy: ReturnType<typeof createSessionWorkspacePolicy>;
    buffer: Buffer;
    postingsInputs: Array<{ path: string; hash: string; tokens: string[] | null; validUtf8: boolean }>;
    totalBytes: number;
};

/**
 * Build an immutable-on-disk corpus with aged stat witnesses (the established
 * pattern from search-literal-occurrences.test.ts): files are written, their
 * mtimes pinned 60s into the past, and the captured-at witness timestamp is
 * simulated 60s into the future so isSourceStatWitnessSafeAtCapture passes
 * at query time (nowMs = captured + 5s).
 */
function buildFixture(
    t: { after(fn: () => void): void },
    prefix: string,
    contents: Record<string, string | Buffer>,
    options: { unindexedPaths?: ReadonlySet<string> } = {},
): Fixture {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const agedTime = new Date(Date.now() - 60_000);
    const capturedAtMs = Date.now() + 60_000;
    const files: FixtureFile[] = [];
    const sourceStats = new Map<string, ReturnType<typeof agedSignature>>();
    const postingsInputs: Fixture["postingsInputs"] = [];
    let totalBytes = 0;
    for (const [rel, content] of Object.entries(contents)) {
        const abs = path.join(root, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, content);
        fs.utimesSync(abs, agedTime, agedTime);
        const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
        totalBytes += bytes.length;
        const hash = hashBytes(bytes);
        files.push({ path: rel, language: "typescript", hash });
        sourceStats.set(rel, agedSignature(fs.lstatSync(abs), capturedAtMs));
        const unindexed = options.unindexedPaths?.has(rel) === true;
        const text = bytes.toString("utf8");
        postingsInputs.push({
            path: rel,
            hash,
            tokens: unindexed ? null : extractWholeFileIdentifierTokens(text),
            validUtf8: !unindexed && isValidUtf8Bytes(bytes),
        });
    }
    const buffer = buildIdentifierPostingsBuffer(postingsInputs);
    assert.ok(buffer, "postings buffer must build");
    const workspacePolicy = createSessionWorkspacePolicy({
        roots: [root], homeDirectory: path.dirname(root), stateRoot: path.join(root, ".state"),
    });
    return {
        root, files,
        publishedHashes: new Map(files.map((f) => [f.path, f.hash])),
        sourceStats, nowMs: capturedAtMs + 5_000, workspacePolicy, buffer, postingsInputs, totalBytes,
    };
}

type ScanResult = Awaited<ReturnType<typeof findSearchLiteralOccurrences>>;
type Budget = { files: number; bytes: number; positions?: number };

function scanExhaustive(fx: Fixture, phrase: string, overrides: {
    budget?: Budget;
    accepts?: (file: string, content: string, truncated: boolean) => boolean | undefined;
    utf8WitnessSink?: LiteralUtf8WitnessStore;
} = {}): Promise<ScanResult> {
    return findSearchLiteralOccurrences({
        root: fx.root, workspacePolicy: fx.workspacePolicy, files: fx.files,
        request: quoted(phrase), publicationId: "pub-literal-differential", limit: 100,
        publishedSource: fx.publishedHashes, accepts: overrides.accepts ?? (() => true),
        budget: overrides.budget ?? { files: 1000, bytes: 64 * 1024 * 1024 },
        ...(overrides.utf8WitnessSink ? { utf8WitnessSink: overrides.utf8WitnessSink } : {}),
    });
}

/**
 * The production optimized pipeline, mirrored from search-request-coordinator:
 * identifier-run phrases only, resolver must be allSupported, elimination is
 * gated on persisted/session UTF-8 witnesses over the publication hash, and
 * budgetSafeElimination preserves exhaustive cap accounting. Any failure
 * (corrupt artifact, unsupported phrase, thrown resolution, no witnesses)
 * falls back to the exhaustive scan, exactly as production does.
 */
function scanOptimized(fx: Fixture, phrase: string, overrides: {
    budget?: Budget;
    accepts?: (file: string, content: string, truncated: boolean) => boolean | undefined;
    buffer?: Buffer;
    witnesses?: LiteralUtf8WitnessStore;
    nativeLiteral?: NativeLiteralClient;
} = {}): Promise<ScanResult> {
    const bases = {
        root: fx.root, workspacePolicy: fx.workspacePolicy, files: fx.files,
        request: quoted(phrase), publicationId: "pub-literal-differential", limit: 100,
        publishedSource: fx.publishedHashes, accepts: overrides.accepts ?? (() => true),
        budget: overrides.budget ?? { files: 1000, bytes: 64 * 1024 * 1024 },
        ...(overrides.nativeLiteral ? { nativeLiteral: overrides.nativeLiteral } : {}),
        ...(overrides.witnesses ? { utf8WitnessSink: overrides.witnesses } : {}),
    };
    if (!extractIdentifierRunLiteralPhrases([phrase])) return findSearchLiteralOccurrences(bases);
    const parsed = parseIdentifierPostingsBuffer(overrides.buffer ?? fx.buffer);
    if (parsed.status !== "ok") return findSearchLiteralOccurrences(bases);
    let resolved;
    try {
        resolved = parsed.index.resolveLiteralSubstringCandidates([phrase], fx.publishedHashes);
    } catch {
        return findSearchLiteralOccurrences(bases);
    }
    if (!resolved.allSupported) return findSearchLiteralOccurrences(bases);
    const witnessed = restrictIndexedPathsToUtf8Witnesses(
        resolved.indexedPaths, fx.publishedHashes,
        overrides.witnesses ?? new LiteralUtf8WitnessStore(), resolved.validUtf8Paths,
    );
    if (witnessed.size === 0) return findSearchLiteralOccurrences(bases);
    return findSearchLiteralOccurrences({
        ...bases,
        candidatePrefilter: {
            indexedPaths: witnessed, candidatePaths: resolved.candidatePaths,
            sourceStats: fx.sourceStats, nowMs: fx.nowMs, budgetSafeElimination: true,
        },
    });
}

const COVERAGE_FIELDS = [
    "eligibleFiles", "inspectedFiles", "skippedFiles", "invalidatedFiles",
    "cappedByFiles", "cappedByBytes", "cappedByOccurrences", "matchedOccurrences",
    "inspectionStatus", "status",
] as const;

function assertSameScan(label: string, optimized: ScanResult, exhaustive: ScanResult): void {
    assert.deepEqual(optimized.occurrences, exhaustive.occurrences, `${label}: occurrences`);
    for (const field of COVERAGE_FIELDS) {
        assert.equal(optimized.coverage[field], exhaustive.coverage[field],
            `${label}: coverage.${field} optimized=${optimized.coverage[field]} exhaustive=${exhaustive.coverage[field]}`);
    }
    assert.ok(optimized.coverage.bytesBudgeted <= exhaustive.coverage.bytesBudgeted,
        `${label}: optimized bytesBudgeted must not exceed exhaustive`);
}

const PHRASES: readonly string[] = [
    "foo", "foo_bar", "foo1bar", "foo$bar", "_private", "$scope", "café", "λ_val",
    "foo\u200cbar", "αβγ", "RegistryFast", "runExactRegistryFastPath", "egistryFast",
    "exactRegistry", "bar", "foobar", "caféToken", "foo(", ".bar", "a.b(c)",
    "return true;", "x = 42;", "obj.foo", "foo.bar(", "(café", "café(", "λ_val(",
    "->", "::scope", "error: boom", '"quoted text"', "[index]", "{key: 1}",
    "foo::bar", "$foo.bar$", "_x.y_z(", "return true", "const foo_bar = 1",
    "line1\r\nline2", "===", "a(", "(((", "absentPhrase99", "zzzNotPresent(", "caféAbsent(\n",
];

function buildCorpus(t: { after(fn: () => void): void }): Fixture & { badRel: string; badBytes: Buffer } {
    const rng = mulberry32(0xc0ffee);
    const pick = <T,>(items: readonly T[]): T => items[Math.floor(rng() * items.length)]!;
    const contents: Record<string, string | Buffer> = {};
    const fileCount = 24;
    for (let i = 0; i < fileCount; i++) {
        const rel = i >= 20 ? `src/sub/f${String(i).padStart(2, "0")}.ts` : `src/f${String(i).padStart(2, "0")}.ts`;
        if (i === 5) { contents[rel] = ""; continue; }
        const segments: string[] = [];
        const segmentCount = 5 + Math.floor(rng() * 9);
        for (let j = 0; j < segmentCount; j++) {
            const roll = rng();
            if (roll < 0.55) segments.push(`const v${i}_${j} = "${pick(PHRASES)}";`);
            else if (roll < 0.8) segments.push(`export const filler_${i}_${j} = ${j};`);
            else segments.push(`// note ${pick(["alpha", "beta", "café", "λ_val", "RegistryFast"])} tail`);
        }
        const sep = i === 6 ? "\r\n" : rng() < 0.3 ? "\r\n" : "\n";
        let text = segments.join(sep) + sep;
        if (i === 0) text = `${PHRASES[0]}\n${text}`;
        if (i === 1) text = `const xRegistryFast = 1;\n${text}runExactRegistryFastPath(`;
        if (i === fileCount - 1) text = `${text}café`;
        if (i === 7) text = `line1\r\nline2\r\n${text}`;
        contents[rel] = text;
    }
    const badRel = "src/z-bad-utf8.ts";
    const badBytes = Buffer.concat([
        Buffer.from('const bad = "RegistryFast foo_bar café";\n', "utf8"),
        Buffer.from([0xff, 0xfe, 0x80]),
        Buffer.from("\nconst after = 1;\n", "utf8"),
    ]);
    contents[badRel] = badBytes;
    contents["src/z-overcap.ts"] = Array.from({ length: 60 }, (_, k) => `const token${k} = "RegistryFast";`).join("\n") + "\n";
    const fx = buildFixture(t, "satori-literal-diff-", contents, {
        unindexedPaths: new Set(["src/z-overcap.ts"]),
    });
    return { ...fx, badRel, badBytes };
}

test("differential: optimized v2 pipeline equals exhaustive oracle across randomized corpus and caps", async (t) => {
    const fx = buildCorpus(t);
    assert.ok(fx.files.length >= 20, `corpus files=${fx.files.length}`);
    assert.ok(PHRASES.length >= 40, `phrases=${PHRASES.length}`);
    // The invalid-UTF-8 file carries the needle bytes but must never decode,
    // never be cold-eliminated, and never appear in occurrences.
    assert.equal(isValidUtf8Bytes(fx.badBytes), false);
    const tightBytes = Math.max(64, Math.floor(fx.totalBytes * 0.4));
    let phrasesWithHits = 0;
    for (let i = 0; i < PHRASES.length; i++) {
        const phrase = PHRASES[i]!;
        const exhaustive = await scanExhaustive(fx, phrase);
        if (exhaustive.occurrences.length > 0) phrasesWithHits++;
        assert.ok(exhaustive.occurrences.every((hit) => hit.file !== fx.badRel),
            `${JSON.stringify(phrase)}: invalid-UTF-8 file must never match`);
        const optimized = await scanOptimized(fx, phrase);
        assertSameScan(`phrase=${JSON.stringify(phrase)} generous`, optimized, exhaustive);
        const rotating = i % 3 === 0
            ? { files: 5, bytes: 64 * 1024 * 1024 }
            : i % 3 === 1
                ? { files: 1000, bytes: tightBytes }
                : { files: 1000, bytes: 64 * 1024 * 1024, positions: 2 };
        const exhaustiveCapped = await scanExhaustive(fx, phrase, { budget: rotating });
        const optimizedCapped = await scanOptimized(fx, phrase, { budget: rotating });
        assertSameScan(`phrase=${JSON.stringify(phrase)} rotating-cap`, optimizedCapped, exhaustiveCapped);
    }
    assert.ok(phrasesWithHits >= 20, `expected many phrases present, got ${phrasesWithHits}`);
    // Elimination really happens for a supported phrase (not a vacuous fallback).
    const exhaustive = await scanExhaustive(fx, "RegistryFast");
    const optimized = await scanOptimized(fx, "RegistryFast");
    assertSameScan("RegistryFast elimination proof", optimized, exhaustive);
    assert.ok(optimized.coverage.bytesBudgeted < exhaustive.coverage.bytesBudgeted,
        "budget-safe elimination must skip reading proven non-candidates");
    assert.ok(optimized.coverage.bytesBudgeted >= fx.badBytes.length,
        "invalid-UTF-8 file must be disk-scanned, never cold-eliminated");
    assert.equal(optimized.coverage.status, "partial", "undecodable file keeps coverage partial in both paths");
});

test("differential: every cap flavour matches exhaustive for a repeated phrase", async (t) => {
    const fx = buildCorpus(t);
    const phrase = "RegistryFast";
    const budgets: Budget[] = [
        { files: 3, bytes: 64 * 1024 * 1024 },
        { files: 1000, bytes: Math.max(64, Math.floor(fx.totalBytes * 0.25)) },
        { files: 1000, bytes: 64 * 1024 * 1024, positions: 1 },
        { files: 1000, bytes: 64 * 1024 * 1024, positions: 3 },
        { files: 1, bytes: 16 },
    ];
    for (const budget of budgets) {
        const exhaustive = await scanExhaustive(fx, phrase, { budget });
        const optimized = await scanOptimized(fx, phrase, { budget });
        assertSameScan(`budget=${JSON.stringify(budget)}`, optimized, exhaustive);
    }
});

function padPreservingSize(content: string, targetBytes: number): string {
    const bytes = Buffer.byteLength(content, "utf8");
    assert.ok(bytes <= targetBytes, "pad target must fit");
    const padding = " ".repeat(targetBytes - bytes);
    return content.endsWith("\n") ? `${content.slice(0, -1)}${padding}\n` : `${content}${padding}`;
}

for (const variant of ["same-size", "different-size"] as const) {
    test(`chaos: mid-scan ${variant} rewrite of an eliminable file is never missed`, async (t) => {
        const needle = "RegistryFast";
        const originalTarget = "export const fillerZpad9 = 9;\n";
        const rewrittenTarget = variant === "same-size"
            ? padPreservingSize("const xRegistryFast = 9;\n", Buffer.byteLength(originalTarget))
            : "const xRegistryFast = 9;\nconst secondRegistryFastHit = 10;\n";
        if (variant === "same-size") {
            assert.equal(Buffer.byteLength(rewrittenTarget), Buffer.byteLength(originalTarget));
        }
        const fx = buildFixture(t, "satori-literal-diff-rewrite-", {
            "src/a-hit.ts": "const xRegistryFast = 1;\n",
            "src/b-miss.ts": "export const fillerB = 2;\n",
            "src/c-miss.ts": "export const fillerC = 3;\n",
            "src/z-target.ts": originalTarget,
        });
        let rewritten = false;
        const optimized = await scanOptimized(fx, needle, {
            accepts: (file) => {
                if (file === "src/a-hit.ts" && !rewritten) {
                    rewritten = true;
                    fs.writeFileSync(path.join(fx.root, "src/z-target.ts"), rewrittenTarget, "utf8");
                }
                return true;
            },
        });
        assert.equal(rewritten, true);
        assert.ok(optimized.occurrences.some((hit) => hit.file === "src/z-target.ts"),
            "rewritten eliminable file must be read fresh and its hit must not be missed");
        const exhaustive = await scanExhaustive(fx, needle);
        assertSameScan(`rewrite ${variant}`, optimized, exhaustive);
    });
}

test("chaos: mid-scan deletion of later files skips cleanly in both paths", async (t) => {
    const fx = buildFixture(t, "satori-literal-diff-delete-", {
        "src/a-hit.ts": "const xRegistryFast = 1;\n",
        "src/b-miss.ts": "export const fillerB = 2;\n",
        "src/m-hit.ts": "const yRegistryFast = 3;\n",
        "src/z-miss.ts": "export const fillerZ = 4;\n",
    });
    let deleted = false;
    const optimized = await scanOptimized(fx, "RegistryFast", {
        budget: { files: 100, bytes: 4 * 1024 * 1024 },
        accepts: (file) => {
            if (file === "src/a-hit.ts" && !deleted) {
                deleted = true;
                fs.unlinkSync(path.join(fx.root, "src/m-hit.ts"));
                fs.unlinkSync(path.join(fx.root, "src/z-miss.ts"));
            }
            return true;
        },
    });
    assert.equal(deleted, true);
    assert.deepEqual(optimized.occurrences.map((hit) => hit.file), ["src/a-hit.ts"]);
    const exhaustive = await scanExhaustive(fx, "RegistryFast");
    assertSameScan("mid-scan deletion", optimized, exhaustive);
});

test("chaos: mid-scan parent-directory symlink swap never falsely eliminates swapped children", async (t) => {
    const fx = buildFixture(t, "satori-literal-diff-swap-", {
        "src/a-hit.ts": "const xRegistryFast = 1;\n",
        "src/sub/b-miss.ts": "export const fillerB = 2;\n",
        "src/sub/c-miss.ts": "export const fillerC = 3;\n",
    });
    let swapped = false;
    const optimized = await scanOptimized(fx, "RegistryFast", {
        accepts: (file) => {
            if (file === "src/a-hit.ts" && !swapped) {
                swapped = true;
                fs.renameSync(path.join(fx.root, "src/sub"), path.join(fx.root, "src/sub-moved"));
                fs.symlinkSync(path.join(fx.root, "src/sub-moved"), path.join(fx.root, "src/sub"), "dir");
            }
            return true;
        },
    });
    assert.equal(swapped, true);
    assert.deepEqual(optimized.occurrences.map((hit) => hit.file), ["src/a-hit.ts"]);
    assert.equal(optimized.coverage.inspectedFiles, 1, "swapped children must not count as inspected/eliminated");
    assert.equal(optimized.coverage.skippedFiles, 2);
    const exhaustive = await scanExhaustive(fx, "RegistryFast");
    assertSameScan("symlink swap", optimized, exhaustive);
});

test("differential: native literal scan equals exhaustive oracle across corpus and caps", async (t) => {
    const fx = buildCorpus(t);
    const nativeLiteral = createNativeLiteralClient();
    t.after(() => nativeLiteral.close());
    const tightBytes = Math.max(64, Math.floor(fx.totalBytes * 0.4));
    for (let i = 0; i < PHRASES.length; i++) {
        const phrase = PHRASES[i]!;
        const exhaustive = await scanExhaustive(fx, phrase);
        const native = await scanOptimized(fx, phrase, { nativeLiteral });
        assertSameScan(`native phrase=${JSON.stringify(phrase)} generous`, native, exhaustive);
        const rotating = i % 3 === 0
            ? { files: 5, bytes: 64 * 1024 * 1024 }
            : i % 3 === 1
                ? { files: 1000, bytes: tightBytes }
                : { files: 1000, bytes: 64 * 1024 * 1024, positions: 2 };
        const exhaustiveCapped = await scanExhaustive(fx, phrase, { budget: rotating });
        const nativeCapped = await scanOptimized(fx, phrase, { budget: rotating, nativeLiteral });
        assertSameScan(`native phrase=${JSON.stringify(phrase)} rotating-cap`, nativeCapped, exhaustiveCapped);
    }
    const exhaustive = await scanExhaustive(fx, "RegistryFast");
    const native = await scanOptimized(fx, "RegistryFast", { nativeLiteral });
    assertSameScan("native RegistryFast elimination proof", native, exhaustive);
    assert.ok(native.coverage.bytesBudgeted < exhaustive.coverage.bytesBudgeted,
        "native elimination must skip reading proven non-candidates");
    assert.ok(native.coverage.bytesBudgeted >= fx.badBytes.length,
        "invalid-UTF-8 file must be charged, never cold-eliminated");
    assert.equal(native.coverage.status, "partial", "undecodable file keeps coverage partial in both paths");
});

test("chaos: mid-scan rewrite is never missed on the native path", async (t) => {
    const needle = "RegistryFast";
    const originalTarget = "export const fillerZpad9 = 9;\n";
    const rewrittenTarget = padPreservingSize("const xRegistryFast = 9;\n", Buffer.byteLength(originalTarget));
    assert.equal(Buffer.byteLength(rewrittenTarget), Buffer.byteLength(originalTarget));
    const fx = buildFixture(t, "satori-literal-native-rewrite-", {
        "src/a-hit.ts": "const xRegistryFast = 1;\n",
        "src/b-miss.ts": "export const fillerB = 2;\n",
        "src/c-miss.ts": "export const fillerC = 3;\n",
        "src/z-target.ts": originalTarget,
    });
    const nativeLiteral = createNativeLiteralClient();
    t.after(() => nativeLiteral.close());
    let rewritten = false;
    const optimized = await scanOptimized(fx, needle, {
        nativeLiteral,
        accepts: (file) => {
            if (file === "src/a-hit.ts" && !rewritten) {
                rewritten = true;
                fs.writeFileSync(path.join(fx.root, "src/z-target.ts"), rewrittenTarget, "utf8");
            }
            return true;
        },
    });
    assert.equal(rewritten, true);
    assert.ok(optimized.occurrences.some((hit) => hit.file === "src/z-target.ts"),
        "rewritten eliminable file must be read fresh and its hit must not be missed");
    const exhaustive = await scanExhaustive(fx, needle);
    assertSameScan("native rewrite", optimized, exhaustive);
});

test("chaos: mid-scan deletion skips cleanly on the native path", async (t) => {
    const fx = buildFixture(t, "satori-literal-native-delete-", {
        "src/a-hit.ts": "const xRegistryFast = 1;\n",
        "src/b-miss.ts": "export const fillerB = 2;\n",
        "src/m-hit.ts": "const yRegistryFast = 3;\n",
        "src/z-miss.ts": "export const fillerZ = 4;\n",
    });
    const nativeLiteral = createNativeLiteralClient();
    t.after(() => nativeLiteral.close());
    let deleted = false;
    const optimized = await scanOptimized(fx, "RegistryFast", {
        nativeLiteral,
        budget: { files: 100, bytes: 4 * 1024 * 1024 },
        accepts: (file) => {
            if (file === "src/a-hit.ts" && !deleted) {
                deleted = true;
                fs.unlinkSync(path.join(fx.root, "src/m-hit.ts"));
                fs.unlinkSync(path.join(fx.root, "src/z-miss.ts"));
            }
            return true;
        },
    });
    assert.equal(deleted, true);
    assert.deepEqual(optimized.occurrences.map((hit) => hit.file), ["src/a-hit.ts"]);
    const exhaustive = await scanExhaustive(fx, "RegistryFast");
    assertSameScan("native deletion", optimized, exhaustive);
});

test("chaos: mid-scan parent-directory symlink swap never falsely eliminates swapped children (native)", async (t) => {
    const fx = buildFixture(t, "satori-literal-native-swap-", {
        "src/a-hit.ts": "const xRegistryFast = 1;\n",
        "src/sub/b-miss.ts": "export const fillerB = 2;\n",
        "src/sub/c-miss.ts": "export const fillerC = 3;\n",
    });
    const nativeLiteral = createNativeLiteralClient();
    t.after(() => nativeLiteral.close());
    let swapped = false;
    const optimized = await scanOptimized(fx, "RegistryFast", {
        nativeLiteral,
        accepts: (file) => {
            if (file === "src/a-hit.ts" && !swapped) {
                swapped = true;
                fs.renameSync(path.join(fx.root, "src/sub"), path.join(fx.root, "src/sub-moved"));
                fs.symlinkSync(path.join(fx.root, "src/sub-moved"), path.join(fx.root, "src/sub"), "dir");
            }
            return true;
        },
    });
    assert.equal(swapped, true);
    assert.deepEqual(optimized.occurrences.map((hit) => hit.file), ["src/a-hit.ts"]);
    assert.equal(optimized.coverage.inspectedFiles, 1, "swapped children must not count as inspected/eliminated");
    assert.equal(optimized.coverage.skippedFiles, 2);
    const exhaustive = await scanExhaustive(fx, "RegistryFast");
    assertSameScan("native symlink swap", optimized, exhaustive);
});

test("chaos: policy epoch revocation during native IPC discards the chunk (native)", async (t) => {
    // The eliminable miss sorts first: Attack A only verifies a chunk
    // starting at the scan position, so a hit-first fixture would never
    // reach verifyBatch (the eliminable file sits behind the first batch).
    const fx = buildFixture(t, "satori-literal-native-revoked-", {
        "src/a-miss.ts": "export const fillerB = 2;\n",
        "src/z-hit.ts": "const xRegistryFast = 1;\n",
    });
    const stateRoot = path.join(fx.root, ".revoked-state");
    fs.mkdirSync(stateRoot, { recursive: true });
    const policyPath = path.join(stateRoot, "workspace-policy.json");
    fs.writeFileSync(policyPath, JSON.stringify({ version: 1, mode: "automatic", approvedRoots: [] }), "utf8");
    const basePolicy = createSessionWorkspacePolicy({
        roots: [fx.root], homeDirectory: path.dirname(fx.root), stateRoot,
        allowImplicitBroadContainerRoot: true,
    });
    assert.equal(typeof basePolicy.policyEpoch, "function");
    // The session policy object is frozen: wrap it, forwarding every
    // method, with only policyEpochIsCurrent revoked mid-scan. All
    // delegated methods preserve identity with the real policy
    // (authorizePath/authoriseRoot equality), so `supportsPolicyEpoch`
    // engages exactly as production would.
    let revoked = false;
    const revokedPolicy: typeof basePolicy = {
        roots: basePolicy.roots,
        authorizeRoot: (candidate) => basePolicy.authorizeRoot(candidate),
        authorizePath: (candidate) => basePolicy.authorizePath(candidate),
        authorizeDestructiveRoot: (candidate) => basePolicy.authorizeDestructiveRoot(candidate),
        policyEpoch: () => basePolicy.policyEpoch!(),
        policyEpochIsCurrent: (epoch) => !revoked && basePolicy.policyEpochIsCurrent!(epoch),
        authorizeCanonicalChild: (root, pathValue, epoch) =>
            basePolicy.authorizeCanonicalChild!(root, pathValue, epoch),
    };
    let counts = { verify: 0, scan: 0 };
    const realClient = createNativeLiteralClient();
    t.after(() => realClient.close());
    // One counting wrapper also flips `revoked` after the first real IPC,
    // deterministically simulating a mid-scan policy revocation.
    const countingClient: NativeLiteralClient = {
        verifyBatch: async (...args) => {
            counts.verify += 1;
            const result = await realClient.verifyBatch(...args);
            revoked = true;
            return result;
        },
        scanBatch: async (...args) => { counts.scan += 1; return realClient.scanBatch(...args); },
        close: () => realClient.close(),
    };
    const base = {
        root: fx.root, workspacePolicy: revokedPolicy, files: fx.files,
        request: quoted("RegistryFast"), publicationId: "pub-literal-native-revoked", limit: 100,
        publishedSource: fx.publishedHashes, accepts: () => true,
        budget: { files: 1000, bytes: 64 * 1024 * 1024 },
    };
    const isAuthorized = () => {
        try {
            const requestedPath = path.resolve(fx.root, "src/a-miss.ts");
            return revokedPolicy.authorizePath(requestedPath).canonicalPath === requestedPath;
        } catch {
            return false;
        }
    };
    assert.equal(isAuthorized(), true);
    const candidatePrefilter = {
        indexedPaths: new Set(["src/a-miss.ts"]),
        candidatePaths: new Set<string>(),
        sourceStats: fx.sourceStats, nowMs: fx.nowMs, budgetSafeElimination: true,
    };
    const optimized = await findSearchLiteralOccurrences({
        ...base, nativeLiteral: countingClient, candidatePrefilter,
    });
    assert.equal(revoked, true, "native verify must have run for the epoch-flip assertion");
    assert.ok(counts.verify >= 1, "native verify IPC must have been attempted");
    assert.equal(optimized.coverage.inspectedFiles, 2, "chunk discarded: no file eliminated on the revoked epoch");
    const exhaustive = await findSearchLiteralOccurrences(base);
    assertSameScan("policy revocation discards chunk", optimized, exhaustive);
});

test("chaos: corrupted, truncated, and v1-downgraded postings fall back without false negatives", async (t) => {
    const fx = buildCorpus(t);
    const phrase = "RegistryFast";
    const exhaustive = await scanExhaustive(fx, phrase);

    const corrupt = Buffer.from(fx.buffer);
    corrupt[Math.min(80, corrupt.length - 1)] = corrupt[Math.min(80, corrupt.length - 1)]! ^ 0xff;
    assert.notEqual(parseIdentifierPostingsBuffer(corrupt).status, "ok");
    const corruptScan = await scanOptimized(fx, phrase, { buffer: corrupt });
    assertSameScan("corrupted buffer", corruptScan, exhaustive);
    assert.equal(corruptScan.coverage.bytesBudgeted, exhaustive.coverage.bytesBudgeted,
        "corrupt artifact must fall back to exhaustive reads");

    const truncated = fx.buffer.subarray(0, Math.floor(fx.buffer.length / 2));
    assert.notEqual(parseIdentifierPostingsBuffer(truncated).status, "ok");
    const truncatedScan = await scanOptimized(fx, phrase, { buffer: truncated });
    assertSameScan("truncated buffer", truncatedScan, exhaustive);
    assert.equal(truncatedScan.coverage.bytesBudgeted, exhaustive.coverage.bytesBudgeted);

    // v2 -> v1 downgrade: same tokens, witness flags cleared, version byte
    // rewritten to 1 with a repaired digest (the established downgrade shape).
    const v1Body = buildIdentifierPostingsBuffer(
        fx.postingsInputs.map((input) => ({ path: input.path, hash: input.hash, tokens: input.tokens })),
    );
    assert.ok(v1Body);
    const v1 = Buffer.from(v1Body);
    v1.writeUInt32LE(1, 8);
    createHash("sha256").update(v1.subarray(0, v1.length - 32)).digest().copy(v1, v1.length - 32);
    const v1Parsed = parseIdentifierPostingsBuffer(v1);
    assert.equal(v1Parsed.status, "ok");
    if (v1Parsed.status === "ok") {
        assert.equal(v1Parsed.index.version, 1);
        assert.equal(v1Parsed.index.resolveLiteralSubstringCandidates([phrase], fx.publishedHashes).validUtf8Paths.size, 0,
            "v1 artifacts carry no cold UTF-8 witness");
    }
    const coldV1 = await scanOptimized(fx, phrase, { buffer: v1 });
    assertSameScan("v1 cold fallback", coldV1, exhaustive);
    assert.equal(coldV1.coverage.bytesBudgeted, exhaustive.coverage.bytesBudgeted,
        "v1 cold must not eliminate (no persisted witness, empty session store)");

    // v1 warm-only: harvest session witnesses natively via computeMissHash
    // on scan #1, then verify warm v1 eliminates soundly via verifyBatch.
    const witnesses = new LiteralUtf8WitnessStore();
    const realNative = createNativeLiteralClient();
    t.after(() => realNative.close());
    let nativeScanCalls = 0;
    let nativeVerifyCalls = 0;
    const countingNative: NativeLiteralClient = {
        verifyBatch: (...args) => { nativeVerifyCalls += 1; return realNative.verifyBatch(...args); },
        scanBatch: (...args) => { nativeScanCalls += 1; return realNative.scanBatch(...args); },
        close: () => realNative.close(),
    };
    const learnedV1 = await scanOptimized(fx, phrase, { buffer: v1, witnesses, nativeLiteral: countingNative });
    assertSameScan("native v1 learns hash-verified witnesses", learnedV1, exhaustive);
    assert.ok(nativeScanCalls > 0, "v1 witness learning must use native scanBatch (computeMissHash)");
    assert.ok(witnesses.size > 0);
    const warmV1 = await scanOptimized(fx, phrase, { buffer: v1, witnesses, nativeLiteral: countingNative });
    assertSameScan("v1 warm elimination", warmV1, exhaustive);
    assert.ok(nativeVerifyCalls > 0, "warm v1 elimination must engage native verifyBatch");
    assert.ok(warmV1.coverage.bytesBudgeted < exhaustive.coverage.bytesBudgeted,
        "warm v1 elimination must actually skip proven non-candidate reads");
});

test("chaos: accepts() mutation and policy revocation inside a multi-hit native chunk stay equivalent to exhaustive", async (t) => {
    const fx = buildFixture(t, "satori-literal-native-chunk-chaos-", {
        "src/01-first-hit.ts": "export const trigger = 'NeedleChunk';\n",
        "src/02-later-rewrite.ts": "export const filler = 'xxxxxxxxxxx';\n",
        "src/03-later-hit.ts": "export const tail = 'NeedleChunk';\n",
    });
    const nativeLiteral = createNativeLiteralClient();
    t.after(() => nativeLiteral.close());

    // Case 1: accepts() on file 01 rewrites file 02 (same size) inside the same 16-file chunk.
    let mutated = false;
    const rewriteAccepts = (file: string) => {
        if (file === "src/01-first-hit.ts" && !mutated) {
            mutated = true;
            fs.writeFileSync(path.join(fx.root, "src/02-later-rewrite.ts"), "export const filler = 'NeedleChunk';\n", "utf8");
        }
        return true;
    };
    const nativeRes = await findSearchLiteralOccurrences({
        root: fx.root, workspacePolicy: fx.workspacePolicy, files: fx.files,
        request: quoted("NeedleChunk"), publicationId: "pub-chunk-chaos", limit: 100,
        publishedSource: fx.publishedHashes, accepts: rewriteAccepts,
        budget: { files: 1000, bytes: 64 * 1024 * 1024 },
        nativeLiteral,
    });
    assert.equal(mutated, true);
    assert.deepEqual(
        nativeRes.occurrences.map(o => o.file),
        ["src/01-first-hit.ts", "src/02-later-rewrite.ts", "src/03-later-hit.ts"],
        "same-size rewrite of a later file inside a native chunk must not be missed",
    );

    // Case 2: accepts() on file 01 revokes workspace-policy.json before file 03 is consumed.
    const stateRoot = path.join(fx.root, ".chunk-revoke-state");
    fs.mkdirSync(stateRoot, { recursive: true });
    const policyPath = path.join(stateRoot, "workspace-policy.json");
    fs.writeFileSync(policyPath, JSON.stringify({ version: 1, mode: "automatic", approvedRoots: [] }), "utf8");
    const policy = createSessionWorkspacePolicy({
        roots: [fx.root], homeDirectory: path.dirname(fx.root), stateRoot,
        allowImplicitBroadContainerRoot: true,
    });
    let revoked = false;
    const revokeAccepts = (file: string) => {
        if (file === "src/01-first-hit.ts" && !revoked) {
            revoked = true;
            fs.writeFileSync(policyPath, JSON.stringify({ version: 1, mode: "approved_only", approvedRoots: [] }), "utf8");
        }
        return true;
    };
    const revokedNative = await findSearchLiteralOccurrences({
        root: fx.root, workspacePolicy: policy, files: fx.files,
        request: quoted("NeedleChunk"), publicationId: "pub-chunk-revoke", limit: 100,
        publishedSource: fx.publishedHashes, accepts: revokeAccepts,
        budget: { files: 1000, bytes: 64 * 1024 * 1024 },
        nativeLiteral,
    });
    assert.equal(revoked, true);
    assert.equal(revokedNative.coverage.inspectedFiles, 1,
        "revoked files after accepts() inside a native chunk must not be counted as inspected");
    assert.equal(revokedNative.coverage.skippedFiles, 2);

    // Case 3: aged files (mtime/ctime older than 2s relative to Date.now())
    // exercise the post-accepts() realpathSync.native + 5-field bigint lstatSync
    // revalidation branch without skipping via the young-timestamp cutoff.
    const agedFx = buildFixture(t, "satori-literal-native-chunk-aged-", {
        "src/01-first-hit.ts": "export const trigger = 'NeedleAged';\n",
        "src/02-aged-rewrite.ts": "export const filler = 'xxxxxxxxxx';\n",
        "src/03-aged-hit.ts": "export const tail = 'NeedleAged';\n",
    });
    const agedBaseMs = Date.now();
    const dateNowMock = t.mock.method(Date, "now", () => agedBaseMs + 10_000);
    const realpathSpy = t.mock.method(fs.realpathSync, "native");
    let agedMutated = false;
    const agedRewriteAccepts = (file: string) => {
        if (file === "src/01-first-hit.ts" && !agedMutated) {
            agedMutated = true;
            const target = path.join(agedFx.root, "src/02-aged-rewrite.ts");
            fs.writeFileSync(target, "export const filler = 'NeedleAged';\n", "utf8");
            const nextSec = (agedBaseMs + 2_000) / 1000;
            fs.utimesSync(target, nextSec, nextSec);
        }
        return true;
    };
    let agedRes: Awaited<ReturnType<typeof findSearchLiteralOccurrences>>;
    try {
        agedRes = await findSearchLiteralOccurrences({
            root: agedFx.root, workspacePolicy: agedFx.workspacePolicy, files: agedFx.files,
            request: quoted("NeedleAged"), publicationId: "pub-chunk-aged", limit: 100,
            publishedSource: agedFx.publishedHashes, accepts: agedRewriteAccepts,
            budget: { files: 1000, bytes: 64 * 1024 * 1024 },
            nativeLiteral,
        });
    } finally {
        dateNowMock.mock.restore();
    }
    const realpathArgs = realpathSpy.mock.calls.map(c => String(c.arguments[0]));
    realpathSpy.mock.restore();
    assert.equal(agedMutated, true);
    assert.ok(
        realpathArgs.some(arg => arg.endsWith(path.join("src", "02-aged-rewrite.ts")))
        && realpathArgs.some(arg => arg.endsWith(path.join("src", "03-aged-hit.ts"))),
        "aged files must enter the realpathSync.native + 5-field lstatSync revalidation branch",
    );
    assert.deepEqual(
        agedRes.occurrences.map(o => o.file),
        ["src/01-first-hit.ts", "src/02-aged-rewrite.ts", "src/03-aged-hit.ts"],
        "aged file rewritten mid-chunk must be re-read and matched while untouched aged hit stays valid",
    );
});
