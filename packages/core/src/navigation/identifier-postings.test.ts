import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SATORI_IDENTIFIER_POSTINGS_VERSION } from '../runtime-contract';
import { SYMBOL_REGISTRY_SCHEMA_VERSION } from '../symbols/contracts';
import { buildSymbolRecordsForFile, buildSymbolRegistry } from '../symbols/registry';
import { stagePublicationNavigation } from '../symbols/sidecar-lifecycle';
import { JsonNavigationStore } from './store';
import {
    IDENTIFIER_POSTINGS_FILE_NAME,
    IDENTIFIER_POSTINGS_MAX_TOKENS_PER_FILE,
    buildIdentifierPostingsBuffer,
    extractExactIdentifierQueryTokens,
    extractSingleIdentifierLiteralPhrase,
    extractLiteralPhraseIdentifierRuns,
    extractWholeFileIdentifierTokens,
    isValidUtf8Bytes,
    parseIdentifierPostingsBuffer,
    readIdentifierPostingsFile,
    updateIdentifierPostingsBuffer,
} from './identifier-postings';

function sha256(text: string): string {
    return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^$()|[\]\\{}]/g, '\\$&');
}

// Mirrors packages/mcp/src/core/exact-reference-search.ts:227-229 verbatim.
function exactReferenceMatches(text: string, identifier: string): boolean {
    const trimmed = identifier.trim();
    if (!trimmed || !text.includes(trimmed)) return false;
    const escaped = escapeRegExp(trimmed);
    const identifierPart = '\\p{ID_Continue}$\\u200C\\u200D';
    const matcher = new RegExp(`(^|[^${identifierPart}])(${escaped})(?=$|[^${identifierPart}])`, 'gu');
    for (const line of text.split(/\r?\n/)) {
        matcher.lastIndex = 0;
        if (matcher.test(line)) return true;
    }
    return false;
}

test('identifier postings match exact-reference semantics across Unicode, $, combining marks, comments, strings, and compound names', () => {
    const invalidUtf8 = Buffer.concat([
        Buffer.from('const prefix = '),
        Buffer.from([0xff, 0xfe]),
        Buffer.from(' afterBadUtf8;\n'),
    ]).toString('utf8');

    const corpus = [
        {
            path: 'src/unicode.ts',
            text: [
                'const café = 1;',
                'const cafe\u0301 = 2;',
                'const αβγ = 3;',
                'const 計算 = 4;',
                'const данные = 5;',
                'const zwnj\u200Cid = 6;',
                'const zwj\u200Did = 7;',
                'const astral𐐀id = 8;',
                'const emoji = "foo🚀bar";',
            ].join('\n'),
        },
        {
            path: 'src/dollars.ts',
            text: [
                'const $ = 1; const $$ = 2; const $foo = 3; const foo$bar = 4; const foo$ = 5;',
                'const dotted = obj.memberName;',
                'const kebab = "test-fast";',
                'const proto = "SearchResultSetCache.prototype.store";',
                'const crlfA = 1;\r\ncrlfTarget();\r\n',
            ].join('\r\n'),
        },
        {
            path: 'src/comments.ts',
            text: '\uFEFFbomFirstToken\n// commentOnlySym\n/* blockSym */\nconst s = "stringSym";\nconst t = `p_${tplSym}_s`;\nconst end = lastLineSym',
        },
        {
            path: 'src/bad-utf8.ts',
            text: invalidUtf8,
        },
        {
            path: 'src/weird.ts',
            text: `const ${'x'.repeat(200)} = 1;\nconst cb = test("alpha") callback;\nconst ops = a +++ b;\n`,
        },
    ];

    const hashes = new Map(corpus.map((f) => [f.path, sha256(f.text)]));
    const buffer = buildIdentifierPostingsBuffer(
        corpus.map((f) => ({
            path: f.path,
            hash: hashes.get(f.path),
            tokens: extractWholeFileIdentifierTokens(f.text),
        })),
    );
    assert.ok(buffer);
    const parsed = parseIdentifierPostingsBuffer(buffer);
    assert.equal(parsed.status, 'ok');
    const index = parsed.index;
    assert.equal(index.indexedPathCount, corpus.length);

    const queries = [
        'café', 'cafe\u0301', 'αβγ', '計算', 'данные', 'zwnj\u200Cid', 'zwj\u200Did', 'astral𐐀id',
        'foo', 'bar', '$', '$$', '$foo', 'foo$bar', 'foo$', 'memberName', 'obj.memberName',
        'test-fast', 'SearchResultSetCache.prototype.store', 'crlfTarget', 'bomFirstToken',
        'commentOnlySym', 'blockSym', 'stringSym', 'tplSym', 'lastLineSym', 'afterBadUtf8',
        'x'.repeat(200), 'test("alpha") callback', 'missing_symbol_xyz', 'zwnj', 'cafe',
    ];

    for (const query of queries) {
        const expectedFiles = new Set(corpus.filter((f) => exactReferenceMatches(f.text, query)).map((f) => f.path));
        const res = index.resolveCandidates([query], hashes);
        assert.equal(res.allSupported, true, `query should be supported: ${query}`);
        assert.equal(res.indexedPaths.size, corpus.length);
        for (const expectedFile of expectedFiles) {
            assert.ok(
                res.candidatePaths.has(expectedFile),
                `FALSE NEGATIVE for query=${JSON.stringify(query)} in ${expectedFile}`,
            );
        }
    }

    // Boundary precision checks
    assert.equal(index.resolveCandidates(['zwnj'], hashes).candidatePaths.size, 0);
    assert.equal(index.resolveCandidates(['cafe'], hashes).candidatePaths.size, 0);

    // Unsupported queries must return allSupported=false and null per-identifier entry (full-scan fallback)
    for (const unsupported of ['', '   ', '+++', '()', 'a\nb', 'lone\uD800surrogate']) {
        assert.equal(extractExactIdentifierQueryTokens(unsupported), null);
        const res = index.resolveCandidates([unsupported], hashes);
        assert.equal(res.allSupported, false);
        assert.equal(res.perIdentifierCandidates.get(unsupported.trim()), null);
    }
});

test('per-file token cap marks outlier files unindexed and witness hash mismatches force fallback', () => {
    const normalText = 'export function targetSym() { return helperSym(); }\n';
    const bigTokens = Array.from({ length: 40 }, (_, i) => `tok_${i}`);
    const bigText = `${bigTokens.join(' ')} targetSym\n`;
    const cleanText = 'export const unrelated = 1;\n';

    const hashes = new Map([
        ['src/normal.ts', sha256(normalText)],
        ['src/big.ts', sha256(bigText)],
        ['src/clean.ts', sha256(cleanText)],
    ]);

    const buffer = buildIdentifierPostingsBuffer(
        [
            { path: 'src/normal.ts', hash: hashes.get('src/normal.ts'), tokens: extractWholeFileIdentifierTokens(normalText, 20) },
            { path: 'src/big.ts', hash: hashes.get('src/big.ts'), tokens: extractWholeFileIdentifierTokens(bigText, 20) },
            { path: 'src/clean.ts', hash: hashes.get('src/clean.ts'), tokens: extractWholeFileIdentifierTokens(cleanText, 20) },
        ],
        { maxTokensPerFile: 20 },
    );
    assert.ok(buffer);

    const parsed = parseIdentifierPostingsBuffer(buffer);
    assert.equal(parsed.status, 'ok');
    assert.equal(parsed.index.maxTokensPerFile, 20);

    const res = parsed.index.resolveCandidates(['targetSym'], hashes);
    assert.equal(res.indexedPaths.has('src/normal.ts'), true);
    assert.equal(res.indexedPaths.has('src/clean.ts'), true);
    assert.equal(res.indexedPaths.has('src/big.ts'), false, 'capped file must not be in indexedPaths');
    assert.equal(res.candidatePaths.has('src/normal.ts'), true);
    assert.equal(res.candidatePaths.has('src/clean.ts'), false);

    // Mutation check on hash witness: changing clean.ts expected hash must remove it from indexedPaths
    const mutatedHashes = new Map(hashes);
    mutatedHashes.set('src/clean.ts', '0'.repeat(64));
    const mutatedRes = parsed.index.resolveCandidates(['targetSym'], mutatedHashes);
    assert.equal(mutatedRes.indexedPaths.has('src/clean.ts'), false, 'hash-mismatched file must fall back');
    assert.equal(mutatedRes.indexedPaths.has('src/normal.ts'), true);
});

test('incremental update is byte-for-byte identical to full build across modify, add, delete, and rename', () => {
    const baseFiles = [
        { path: 'a.ts', text: 'export function alpha() { return shared(); }\n' },
        { path: 'b.ts', text: 'export function beta() { return shared() + gamma(); }\n' },
        { path: 'c.ts', text: 'export function gamma() { return 3; }\n' },
        { path: 'd.ts', text: 'export function delta() { return alpha(); }\n' },
    ];
    const toInput = (list: typeof baseFiles) => list.map((f) => ({
        path: f.path,
        hash: sha256(f.text),
        tokens: extractWholeFileIdentifierTokens(f.text),
    }));

    const baseBuf = buildIdentifierPostingsBuffer(toInput(baseFiles));
    assert.ok(baseBuf);
    const baseParsed = parseIdentifierPostingsBuffer(baseBuf);
    assert.equal(baseParsed.status, 'ok');

    // Case 1: Pure modify-in-place (exercises identity-remap fast path)
    const modifiedFiles = [
        baseFiles[0]!,
        { path: 'b.ts', text: 'export function betaRenamed() { return shared() + brandNew(); }\n' },
        baseFiles[2]!,
        baseFiles[3]!,
    ];
    const incMod = updateIdentifierPostingsBuffer(baseParsed.index, {
        replaced: toInput([modifiedFiles[1]!]),
        deletedPaths: [],
    });
    const fullMod = buildIdentifierPostingsBuffer(toInput(modifiedFiles));
    assert.ok(incMod && fullMod);
    assert.equal(incMod.equals(fullMod), true, 'modify-in-place incremental buffer must match full build byte-for-byte');

    // Case 2: Add + modify + delete + rename (c.ts -> e.ts)
    const complexFiles = [
        { path: 'a.ts', text: 'export function alphaV2() { return brandNew(); }\n' },
        baseFiles[1]!,
        { path: 'e.ts', text: 'export function gamma() { return 3; }\n' },
        { path: 'f.ts', text: 'export const addedSym = 99;\n' },
    ];
    const incComplex = updateIdentifierPostingsBuffer(baseParsed.index, {
        replaced: toInput([complexFiles[0]!, complexFiles[2]!, complexFiles[3]!]),
        deletedPaths: ['c.ts', 'd.ts'],
    });
    const fullComplex = buildIdentifierPostingsBuffer(toInput(complexFiles));
    assert.ok(incComplex && fullComplex);
    assert.equal(incComplex.equals(fullComplex), true, 'add/modify/delete/rename incremental buffer must match full build byte-for-byte');

    const complexParsed = parseIdentifierPostingsBuffer(incComplex);
    assert.equal(complexParsed.status, 'ok');
    const hashes = new Map(complexFiles.map((f) => [f.path, sha256(f.text)]));
    assert.deepEqual([...complexParsed.index.resolveCandidates(['alpha'], hashes).candidatePaths], []);
    assert.deepEqual([...complexParsed.index.resolveCandidates(['alphaV2'], hashes).candidatePaths], ['a.ts']);
    assert.deepEqual([...complexParsed.index.resolveCandidates(['gamma'], hashes).candidatePaths], ['b.ts', 'e.ts']);
    assert.deepEqual([...complexParsed.index.resolveCandidates(['delta'], hashes).candidatePaths], []);
    assert.deepEqual([...complexParsed.index.resolveCandidates(['addedSym'], hashes).candidatePaths], ['f.ts']);
});

test('full and incremental builds store terms in UTF-8 byte order with their own postings', () => {
    // UTF-16 order puts U+10000 before U+FA0E; UTF-8 byte order does not.
    const terms = ['b', 'a', 'ab', 'a0', 'Z', '_', '$', 'é', 'e\u0301', 'ÿ', 'z', 'Ω', 'ab\u0301', '東京', '\uFA0E', '\u{10000}', '\u{20BB7}', 'a\uFA0E', 'a\u{10000}'];
    const input = (docId: number) => ({
        path: `f${docId}.ts`,
        hash: sha256(`f${docId}`),
        tokens: extractWholeFileIdentifierTokens(terms.filter((_, index) => index % 3 !== docId).join(' ')),
    });
    const expected = terms
        .map((term, index) => ({ bytes: Buffer.from(term, 'utf8'), docIds: [0, 1, 2].filter((docId) => index % 3 !== docId) }))
        .sort((left, right) => left.bytes.compare(right.bytes));
    const expectedTerms = Buffer.concat(expected.map(({ bytes }) => bytes));
    const expectedPostings = Buffer.from(expected.flatMap(({ docIds }) => [docIds[0]!, docIds[1]! - docIds[0]!]));

    const full = buildIdentifierPostingsBuffer([input(0), input(1), input(2)]);
    const base = parseIdentifierPostingsBuffer(buildIdentifierPostingsBuffer([input(0)])!);
    assert.equal(base.status, 'ok');
    const incremental = updateIdentifierPostingsBuffer(base.index, { replaced: [input(1), input(2)], deletedPaths: [] });
    for (const buffer of [full, incremental]) {
        assert.ok(buffer);
        const parsed = parseIdentifierPostingsBuffer(buffer);
        assert.equal(parsed.status, 'ok');
        assert.equal(parsed.index.termCount, terms.length);
        assert.deepEqual(Buffer.from(parsed.index.rawTermBytes), expectedTerms);
        assert.deepEqual(Buffer.from(parsed.index.rawPostings), expectedPostings);
    }
});

test('reader rejects missing, truncated, corrupted, incompatible-version, and symlinked artifacts safely', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-id-postings-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    // Missing
    const missing = await readIdentifierPostingsFile(dir);
    assert.equal(missing.status, 'missing');

    // Valid write + read
    const validBuf = buildIdentifierPostingsBuffer([
        { path: 'src/a.ts', hash: sha256('const x = 1;'), tokens: ['const', 'x', '1'] },
    ]);
    assert.ok(validBuf);
    const targetPath = path.join(dir, IDENTIFIER_POSTINGS_FILE_NAME);
    fs.writeFileSync(targetPath, validBuf);
    const ok = await readIdentifierPostingsFile(dir);
    assert.equal(ok.status, 'ok');
    assert.equal(ok.index.maxTokensPerFile, IDENTIFIER_POSTINGS_MAX_TOKENS_PER_FILE);

    // Corrupted byte (even after valid cached read of same path)
    const corruptBuf = Buffer.from(validBuf);
    corruptBuf[corruptBuf.length - 35]! ^= 0xff;
    fs.writeFileSync(targetPath, corruptBuf);
    assert.equal((await readIdentifierPostingsFile(dir)).status, 'corrupt');

    // Truncated
    fs.writeFileSync(targetPath, validBuf.subarray(0, 20));
    assert.equal((await readIdentifierPostingsFile(dir)).status, 'corrupt');

    // Incompatible version with valid trailing digest
    const badVer = Buffer.from(validBuf);
    badVer.writeUInt32LE(99, 8);
    const digest = crypto.createHash('sha256').update(badVer.subarray(0, badVer.length - 32)).digest();
    digest.copy(badVer, badVer.length - 32);
    fs.writeFileSync(targetPath, badVer);
    assert.equal((await readIdentifierPostingsFile(dir)).status, 'incompatible');

    // Symlink rejection (O_NOFOLLOW)
    const outside = path.join(dir, 'outside.bin');
    fs.writeFileSync(outside, validBuf);
    fs.unlinkSync(targetPath);
    fs.symlinkSync(outside, targetPath);
    assert.equal((await readIdentifierPostingsFile(dir)).status, 'corrupt');
});

test('stagePublicationNavigation stages and delta-updates identifier postings across generations without rereading unchanged files', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-id-postings-stage-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));

    const fileA = 'export function alphaToken() { return sharedToken(); }\n';
    const fileB = 'export function sharedToken() { return 1; }\n';
    const fileBEdited = 'export function sharedTokenV2() { return alphaToken(); }\n';
    const fileC = 'export const addedToken$1 = 42;\n';

    const makeRegistry = (files: Array<{ path: string; content: string }>) => {
        const symbols = files.flatMap((f) => buildSymbolRecordsForFile({
            relativePath: f.path,
            language: 'typescript',
            content: f.content,
            fileHash: sha256(f.content),
            extractorVersion: 'fixture',
            extractedSymbols: [],
            chunks: [],
        }));
        return buildSymbolRegistry({
            manifest: {
                schemaVersion: SYMBOL_REGISTRY_SCHEMA_VERSION,
                normalizedRootPath: root,
                rootFingerprint: 'fp',
                indexPolicyHash: 'policy',
                languageRouterVersion: 'router',
                extractorVersion: 'fixture',
                relationshipVersion: 'rel',
                builtAt: new Date(0).toISOString(),
                files: files.map((f) => ({
                    path: f.path,
                    hash: sha256(f.content),
                    language: 'typescript',
                    symbolCount: 1,
                    definitionStatus: 'definition_free' as const,
                })),
            },
            symbols,
        });
    };

    const emptyAnalysis = (paths: string[]) => new Map(
        paths.map((p) => [p, { moduleBindings: [], callSites: [], receiverTypeBindings: [] }]),
    );

    const nav1Root = path.join(root, 'pub-1', 'navigation');
    const reg1 = makeRegistry([
        { path: 'a.ts', content: fileA },
        { path: 'b.ts', content: fileB },
    ]);
    await stagePublicationNavigation({
        publicationId: 'pub-1',
        navigationRoot: nav1Root,
        registry: reg1,
        records: [],
        analysisByFile: emptyAnalysis(['a.ts', 'b.ts']),
        identifierTokensByFile: new Map([
            ['a.ts', extractWholeFileIdentifierTokens(fileA)],
            ['b.ts', extractWholeFileIdentifierTokens(fileB)],
        ]),
    });

    const store = new JsonNavigationStore();
    const loaded1 = await store.getIdentifierPostings({
        normalizedRootPath: root,
        publicationId: 'pub-1',
        navigationRoot: nav1Root,
    });
    assert.equal(loaded1.status, 'ok');
    const hashes1 = new Map([['a.ts', sha256(fileA)], ['b.ts', sha256(fileB)]]);
    assert.deepEqual([...loaded1.index.resolveCandidates(['sharedToken'], hashes1).candidatePaths].sort(), ['a.ts', 'b.ts']);

    // Delta generation: modify b.ts, add c.ts, keep a.ts unchanged (note: a.ts is NOT in identifierTokensByFile!)
    const nav2Root = path.join(root, 'pub-2', 'navigation');
    const reg2 = makeRegistry([
        { path: 'a.ts', content: fileA },
        { path: 'b.ts', content: fileBEdited },
        { path: 'c.ts', content: fileC },
    ]);
    await stagePublicationNavigation({
        publicationId: 'pub-2',
        navigationRoot: nav2Root,
        registry: reg2,
        records: [],
        analysisByFile: emptyAnalysis(['a.ts', 'b.ts', 'c.ts']),
        identifierTokensByFile: new Map([
            ['b.ts', extractWholeFileIdentifierTokens(fileBEdited)],
            ['c.ts', extractWholeFileIdentifierTokens(fileC)],
        ]),
        deltaReuse: {
            basePublicationId: 'pub-1',
            baseNavigationRoot: nav1Root,
            symbolFilesToRewrite: ['b.ts', 'c.ts'],
            relationshipFilesToRewrite: ['b.ts', 'c.ts'],
        },
    });

    // Generation switch: store loads pub-2 and evicts pub-1
    const loaded2 = await store.getIdentifierPostings({
        normalizedRootPath: root,
        publicationId: 'pub-2',
        navigationRoot: nav2Root,
    });
    assert.equal(loaded2.status, 'ok');
    const hashes2 = new Map([['a.ts', sha256(fileA)], ['b.ts', sha256(fileBEdited)], ['c.ts', sha256(fileC)]]);
    assert.deepEqual([...loaded2.index.resolveCandidates(['alphaToken'], hashes2).candidatePaths].sort(), ['a.ts', 'b.ts']);
    assert.deepEqual([...loaded2.index.resolveCandidates(['sharedToken'], hashes2).candidatePaths].sort(), ['a.ts']);
    assert.deepEqual([...loaded2.index.resolveCandidates(['sharedTokenV2'], hashes2).candidatePaths].sort(), ['b.ts']);
    assert.deepEqual([...loaded2.index.resolveCandidates(['addedToken$1'], hashes2).candidatePaths].sort(), ['c.ts']);

    // Corrupt base artifact during delta staging falls back cleanly (omits postings rather than failing publication)
    fs.writeFileSync(path.join(nav2Root, IDENTIFIER_POSTINGS_FILE_NAME), Buffer.from('corrupt-bytes'));
    const nav3Root = path.join(root, 'pub-3', 'navigation');
    await stagePublicationNavigation({
        publicationId: 'pub-3',
        navigationRoot: nav3Root,
        registry: reg2,
        records: [],
        analysisByFile: emptyAnalysis(['a.ts', 'b.ts', 'c.ts']),
        identifierTokensByFile: new Map([['b.ts', extractWholeFileIdentifierTokens(fileBEdited)]]),
        deltaReuse: {
            basePublicationId: 'pub-2',
            baseNavigationRoot: nav2Root,
            symbolFilesToRewrite: ['b.ts'],
            relationshipFilesToRewrite: ['b.ts'],
        },
    });
    const loaded3 = await store.getIdentifierPostings({
        normalizedRootPath: root,
        publicationId: 'pub-3',
        navigationRoot: nav3Root,
    });
    assert.equal(loaded3.status, 'missing');
});

test('reader always verifies trailing SHA-256 even when stat identity and trailing digest match a prior read', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-id-postings-race-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const validBuf = buildIdentifierPostingsBuffer([
        { path: 'src/a.ts', hash: sha256('export const alpha = 1;'), tokens: ['export', 'const', 'alpha', '1'] },
    ]);
    assert.ok(validBuf);
    const targetPath = path.join(dir, IDENTIFIER_POSTINGS_FILE_NAME);
    fs.writeFileSync(targetPath, validBuf);

    // First read succeeds and captures the original stat identity.
    const originalStat = fs.lstatSync(targetPath, { bigint: true });
    const first = await readIdentifierPostingsFile(dir);
    assert.equal(first.status, 'ok');

    // Mutate a term byte in-place while keeping the trailing 32-byte digest intact
    // and replaying the original stat identity (simulating a concurrent write between stat and read).
    const mutated = Buffer.from(validBuf);
    const alphaOffset = mutated.indexOf(Buffer.from('alpha', 'utf8'));
    assert.ok(alphaOffset > 0);
    mutated[alphaOffset] = 'z'.charCodeAt(0); // 'alpha' -> 'zlpha', same length, same trailing digest
    fs.writeFileSync(targetPath, mutated);

    const realOpen = fs.promises.open;
    t.mock.method(fs.promises, 'open', async (filePath: fs.PathLike, ...rest: unknown[]) => {
        const handle = await (realOpen as (...args: unknown[]) => Promise<fs.promises.FileHandle>)(filePath, ...rest);
        t.mock.method(handle, 'stat', async () => originalStat);
        return handle;
    });

    const second = await readIdentifierPostingsFile(dir);
    assert.equal(second.status, 'corrupt', 'corrupted body with replayed stat and trailing digest must never pass as ok');
});

test('writer enforces symmetric artifact byte budget on full builds and incremental updates', () => {
    const fileA = {
        path: 'src/a.ts',
        hash: sha256('a'),
        tokens: Array.from({ length: 40 }, (_, i) => `alphaToken_${i}`),
    };
    const fileB = {
        path: 'src/b.ts',
        hash: sha256('b'),
        tokens: Array.from({ length: 40 }, (_, i) => `betaToken_${i}`),
    };

    const fullA = buildIdentifierPostingsBuffer([fileA]);
    assert.ok(fullA);
    assert.equal(parseIdentifierPostingsBuffer(fullA).status, 'ok');

    // Tight budget rejects full build cleanly instead of producing an unreadable artifact
    const overBudgetFull = buildIdentifierPostingsBuffer([fileA, fileB], { maxArtifactBytes: fullA.length });
    assert.equal(overBudgetFull, null);

    // Exact budget accepts fullA
    const exactFullA = buildIdentifierPostingsBuffer([fileA], { maxArtifactBytes: fullA.length });
    assert.ok(exactFullA && exactFullA.equals(fullA));

    // Incremental update that crosses budget returns null instead of an over-budget buffer
    const parsedA = parseIdentifierPostingsBuffer(fullA);
    assert.equal(parsedA.status, 'ok');
    const overBudgetInc = updateIdentifierPostingsBuffer(
        parsedA.index,
        { replaced: [fileB], deletedPaths: [] },
        { maxArtifactBytes: fullA.length + 10 },
    );
    assert.equal(overBudgetInc, null);

    // Sufficient budget succeeds and matches full build byte-for-byte
    const fullAB = buildIdentifierPostingsBuffer([fileA, fileB]);
    assert.ok(fullAB);
    const okInc = updateIdentifierPostingsBuffer(
        parsedA.index,
        { replaced: [fileB], deletedPaths: [] },
        { maxArtifactBytes: fullAB.length },
    );
    assert.ok(okInc && okInc.equals(fullAB));
});

test('reader returns corrupt and closes descriptor on EIO read/stat failures without aborting delta publication', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-id-postings-eio-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const fileA = 'export const alpha = 1;\n';
    const validBuf = buildIdentifierPostingsBuffer([
        { path: 'a.ts', hash: sha256(fileA), tokens: extractWholeFileIdentifierTokens(fileA) },
    ]);
    assert.ok(validBuf);
    const targetPath = path.join(dir, IDENTIFIER_POSTINGS_FILE_NAME);
    fs.writeFileSync(targetPath, validBuf);

    let closedCount = 0;
    const realOpen = fs.promises.open;
    t.mock.method(fs.promises, 'open', async (filePath: fs.PathLike, ...rest: unknown[]) => {
        const handle = await (realOpen as (...args: unknown[]) => Promise<fs.promises.FileHandle>)(filePath, ...rest);
        if (String(filePath).endsWith(IDENTIFIER_POSTINGS_FILE_NAME)) {
            const realClose = handle.close.bind(handle);
            t.mock.method(handle, 'read', async () => {
                throw Object.assign(new Error('injected EIO read failure'), { code: 'EIO' });
            });
            t.mock.method(handle, 'close', async () => {
                closedCount += 1;
                return realClose();
            });
        }
        return handle;
    });

    const result = await readIdentifierPostingsFile(dir);
    assert.equal(result.status, 'corrupt');
    assert.match(result.reason, /injected EIO read failure/);
    assert.equal(closedCount, 1, 'file descriptor must be closed after EIO read failure');
});

test('literal substring candidates equal brute-force maximal-token substring scan (exact, interior, longer-token, case, Unicode)', () => {
    const corpus = [
        { path: 'a.ts', text: 'export function runExactRegistryFastPath() { const my$registry_fast1 = 1; return RegistryFast; }\n' },
        { path: 'b.ts', text: 'const RegistryFastPath = 1; const xRegistryFastY = 2; const registryfast = 3;\n' },
        { path: 'c.ts', text: 'const café = 1; const cafe\u0301Token = 2; const astral𐐀id = 3;\n' },
        { path: 'd.ts', text: 'const ab = 1; const cd = 2;\n' },
        { path: 'e.ts', text: 'const runExactRegistryFastPath = 1;\n' },
    ];
    const hashes = new Map(corpus.map((f) => [f.path, sha256(f.text)]));
    const tokensByPath = new Map(corpus.map((f) => [f.path, extractWholeFileIdentifierTokens(f.text)]));
    const buffer = buildIdentifierPostingsBuffer(corpus.map((f) => ({
        path: f.path,
        hash: hashes.get(f.path),
        // e.ts simulates a capped/unindexed file: present in the table, never proven.
        tokens: f.path === 'e.ts' ? null : tokensByPath.get(f.path),
    })));
    assert.ok(buffer);
    const parsed = parseIdentifierPostingsBuffer(buffer);
    assert.equal(parsed.status, 'ok');
    const index = parsed.index;
    const indexed = ['a.ts', 'b.ts', 'c.ts', 'd.ts'];

    const bruteForce = (phrase: string): string[] => indexed.filter((p) =>
        (tokensByPath.get(p) ?? []).some((token) => token.includes(phrase))).sort();

    const queries = [
        'runExactRegistryFastPath', // exact token equality is only one case
        'RegistryFast', // interior substring of longer tokens
        'runExact', // prefix substring
        'FastPath', // suffix substring
        'xRegistryFastY',
        'registryfast', // case-sensitive: only b.ts has the lowercase token
        'REGISTRYFAST', // case-sensitive miss everywhere
        'café',
        'afé',
        'cafe\u0301', // combining-mark substring inside cafe\u0301Token
        'cafe', // ASCII substring of the combining-mark token only
        'astral𐐀id',
        '𐐀id',
        'Token',
        '$registry',
        'registry_fast1',
        'ree', // short interior substring across many tokens of a.ts
        'missingNeedle',
    ];
    for (const query of queries) {
        assert.equal(extractSingleIdentifierLiteralPhrase(query), query, query);
        const res = index.resolveLiteralSubstringCandidates([query], hashes);
        assert.equal(res.allSupported, true, query);
        assert.deepEqual([...res.indexedPaths].sort(), indexed, query);
        assert.deepEqual([...res.candidatePaths].sort(), bruteForce(query), query);
        assert.deepEqual([...res.perIdentifierCandidates.get(query)!].sort(), bruteForce(query), query);
    }

    // Multi-phrase union with per-phrase provenance.
    const multi = index.resolveLiteralSubstringCandidates(['RegistryFast', 'café'], hashes);
    assert.equal(multi.allSupported, true);
    assert.deepEqual([...multi.perIdentifierCandidates.get('RegistryFast')!].sort(), ['a.ts', 'b.ts']);
    assert.deepEqual([...multi.perIdentifierCandidates.get('café')!], ['c.ts']);
    assert.deepEqual([...multi.candidatePaths].sort(), ['a.ts', 'b.ts', 'c.ts']);

    // Hash-witness mutation: breaking a.ts's expected hash drops it from the
    // proven set (callers then disk-scan it) while b.ts stays proven.
    const mutated = new Map(hashes);
    mutated.set('a.ts', '0'.repeat(64));
    const mutatedRes = index.resolveLiteralSubstringCandidates(['RegistryFast'], mutated);
    assert.equal(mutatedRes.indexedPaths.has('a.ts'), false);
    assert.deepEqual([...mutatedRes.candidatePaths], ['b.ts']);
    assert.deepEqual([...mutatedRes.perIdentifierCandidates.get('RegistryFast')!], ['b.ts']);

    // Phrases with at least one usable identifier run now resolve through
    // the generalized run prefilter (see the dedicated generalized test
    // below); candidates remain a superset of files literally containing
    // the phrase.
    for (const supported of [' foo', 'foo ', 'foo bar', 'foo.bar', 'foo-bar', 'foo/bar']) {
        assert.equal(extractSingleIdentifierLiteralPhrase(supported), null, JSON.stringify(supported));
        const res = index.resolveLiteralSubstringCandidates([supported], hashes);
        assert.equal(res.allSupported, true, JSON.stringify(supported));
        const literalFiles = indexed.filter((p) => corpus.find((f) => f.path === p)!.text.includes(supported));
        for (const file of literalFiles) {
            assert.ok(res.candidatePaths.has(file), `FALSE NEGATIVE for ${JSON.stringify(supported)} in ${file}`);
        }
    }
    // Unsupported phrases fall back: null per-phrase entry, allSupported=false.
    for (const unsupported of ['', 'a\nb', 'lone\uD800x', '+++']) {
        const res = index.resolveLiteralSubstringCandidates([unsupported], hashes);
        assert.equal(res.allSupported, false, JSON.stringify(unsupported));
        assert.equal(res.perIdentifierCandidates.get(unsupported), null, JSON.stringify(unsupported));
    }
    // One unsupported phrase poisons the batch even though the other resolves.
    const mixed = index.resolveLiteralSubstringCandidates(['RegistryFast', '+++'], hashes);
    assert.equal(mixed.allSupported, false);
    assert.equal(mixed.perIdentifierCandidates.get('+++'), null);

    // Cancellation is honored before scanning.
    assert.throws(
        () => index.resolveLiteralSubstringCandidates(['RegistryFast'], hashes, AbortSignal.abort()),
        { name: 'AbortError' },
    );
});

test('validUtf8 flag roundtrips, gates cold elimination, and version 1 buffers decode unproven', () => {
    // ASCII proof is pure scan; any byte >= 0x80 pays the fatal decoder.
    assert.equal(isValidUtf8Bytes(Buffer.from('plain ascii $foo();', 'utf8')), true);
    assert.equal(isValidUtf8Bytes(Buffer.from('café \u{1F600}', 'utf8')), true);
    assert.equal(isValidUtf8Bytes(Buffer.from([0xff, 0xfe])), false);
    assert.equal(isValidUtf8Bytes(Buffer.from([0xc0, 0x80])), false, 'overlong encoding is invalid');
    assert.equal(isValidUtf8Bytes(Buffer.from([0xe2, 0x82])), false, 'truncated sequence is invalid');
    assert.equal(isValidUtf8Bytes(Buffer.alloc(0)), true);

    const hashes = new Map([
        ['good.ts', sha256('const alpha = 1;')],
        ['bad.ts', sha256('const beta = 2;')],
        ['plain.ts', sha256('const gamma = 3;')],
    ]);
    const buffer = buildIdentifierPostingsBuffer([
        { path: 'good.ts', hash: hashes.get('good.ts'), tokens: ['alpha'], validUtf8: true },
        { path: 'bad.ts', hash: hashes.get('bad.ts'), tokens: ['beta'], validUtf8: false },
        { path: 'plain.ts', hash: hashes.get('plain.ts'), tokens: ['gamma'] },
    ]);
    assert.ok(buffer);
    const parsed = parseIdentifierPostingsBuffer(buffer);
    assert.equal(parsed.status, 'ok');
    assert.equal(parsed.index.version, 2);
    const byPath = new Map(parsed.index.files.map((f) => [f.path, f]));
    assert.equal(byPath.get('good.ts')!.validUtf8, true);
    assert.equal(byPath.get('bad.ts')!.validUtf8, false);
    assert.equal(byPath.get('plain.ts')!.validUtf8, false);

    const res = parsed.index.resolveLiteralSubstringCandidates(['alpha'], hashes);
    assert.deepEqual([...res.validUtf8Paths], ['good.ts'], 'only the persisted-witness file proves cold UTF-8 validity');
    assert.deepEqual([...res.indexedPaths].sort(), ['bad.ts', 'good.ts', 'plain.ts']);
    assert.deepEqual([...parsed.index.resolveCandidates(['alpha'], hashes).validUtf8Paths], ['good.ts']);

    // Hash mismatch drops the persisted witness: the file falls back to a
    // disk scan instead of cold elimination.
    const mutated = new Map(hashes);
    mutated.set('good.ts', '0'.repeat(64));
    assert.deepEqual([...parsed.index.resolveLiteralSubstringCandidates(['alpha'], mutated).validUtf8Paths], []);

    // Version 1: same body with every witness clear decodes as unproven.
    const v1Body = buildIdentifierPostingsBuffer([
        { path: 'good.ts', hash: hashes.get('good.ts'), tokens: ['alpha'] },
    ]);
    assert.ok(v1Body);
    const v1 = Buffer.from(v1Body);
    v1.writeUInt32LE(1, 8);
    crypto.createHash('sha256').update(v1.subarray(0, v1.length - 32)).digest()
        .copy(v1, v1.length - 32);
    const v1Parsed = parseIdentifierPostingsBuffer(v1);
    assert.equal(v1Parsed.status, 'ok');
    assert.equal(v1Parsed.index.version, 1);
    assert.equal(v1Parsed.index.files[0]!.validUtf8, false);
    assert.deepEqual(
        [...v1Parsed.index.resolveLiteralSubstringCandidates(['alpha'], hashes).validUtf8Paths],
        [],
        'version 1 artifacts never prove cold UTF-8 validity',
    );

    // Version 1 records must not smuggle the version 2 flag bit.
    const v1Flagged = Buffer.from(buffer);
    v1Flagged.writeUInt32LE(1, 8);
    crypto.createHash('sha256').update(v1Flagged.subarray(0, v1Flagged.length - 32)).digest()
        .copy(v1Flagged, v1Flagged.length - 32);
    assert.equal(parseIdentifierPostingsBuffer(v1Flagged).status, 'corrupt');
});

test('generalized literal phrase runs: exact/prefix/suffix/substring classification with zero false negatives', () => {
    const corpus = [
        { path: 'a.ts', text: 'export function runExactRegistryFastPath() { return true; }\n' },
        { path: 'b.ts', text: 'const fooValue = getFoo(); const barista = 1; const xfoo = 2; const foobar = 3;\n' },
        { path: 'c.ts', text: 'const obj = { foo: 1, bar: 2 };\nconst café = 3; const caféToken = 4; const xcafé = 5;\n' },
        { path: 'd.ts', text: 'const s = "foo.bar";\n' },
        { path: 'e.ts', text: 'async function runExactRegistryFastPath() {}\nconst runExactRegistryFastPathExtra = 1;\n' },
        { path: 'f.ts', text: 'const caféToken = 1;\nconst fooé = 2;\nfooé();\n' },
        { path: 'g.ts', text: 'const unrelated = 1;\nreturn true;\n' },
    ];
    const hashes = new Map(corpus.map((f) => [f.path, sha256(f.text)]));
    const buffer = buildIdentifierPostingsBuffer(corpus.map((f) => ({
        path: f.path,
        hash: hashes.get(f.path),
        tokens: extractWholeFileIdentifierTokens(f.text),
        validUtf8: true,
    })));
    assert.ok(buffer);
    const parsed = parseIdentifierPostingsBuffer(buffer);
    assert.equal(parsed.status, 'ok');
    const index = parsed.index;

    // Classification and evaluation order (exact -> prefix -> suffix, longest first).
    assert.deepEqual(
        extractLiteralPhraseIdentifierRuns('runExactRegistryFastPath(')?.map((r) => [r.text, r.kind]),
        [['runExactRegistryFastPath', 'suffix']],
    );
    assert.deepEqual(
        extractLiteralPhraseIdentifierRuns('foo.bar')?.map((r) => [r.text, r.kind]),
        [['bar', 'prefix'], ['foo', 'suffix']],
    );
    assert.deepEqual(
        extractLiteralPhraseIdentifierRuns('async function runExactRegistryFastPath(')?.map((r) => [r.text, r.kind]),
        [['runExactRegistryFastPath', 'exact'], ['function', 'exact'], ['async', 'suffix']],
    );
    assert.equal(extractLiteralPhraseIdentifierRuns('==='), null);
    assert.equal(extractLiteralPhraseIdentifierRuns('a('), null, 'lone 1-byte suffix run falls back');
    assert.equal(extractLiteralPhraseIdentifierRuns(''), null);

    const expectations: Array<[string, string[]]> = [
        // Suffix: token must END with the run; the Extra token in e.ts does not qualify.
        ['runExactRegistryFastPath(', ['a.ts', 'e.ts']],
        // Multi-run intersection: async suffix excludes a.ts, function exact keeps e.ts.
        ['async function runExactRegistryFastPath(', ['e.ts']],
        // Suffix foo (xfoo in b, foo in c/d) intersect prefix bar (barista/bar).
        ['foo.bar', ['b.ts', 'c.ts', 'd.ts']],
        // Suffix return intersect exact true.
        ['return true;', ['a.ts', 'g.ts']],
        // Prefix: token must START with the run.
        ['(runExact', ['a.ts', 'e.ts']],
        // Exact: token bounded on both sides inside the phrase.
        ['= true;', ['a.ts', 'g.ts']],
        // Unicode suffix: caféToken in f.ts does not end with café; fooé does not either.
        ['café(', ['c.ts']],
        // Unicode prefix: café and caféToken both start with café.
        ['(café', ['c.ts', 'f.ts']],
        // ASCII run next to non-ASCII token chars: fooé in f.ts is not a token ending in foo.
        ['foo(', ['b.ts', 'c.ts', 'd.ts']],
    ];
    for (const [phrase, expected] of expectations) {
        const res = index.resolveLiteralSubstringCandidates([phrase], hashes);
        assert.equal(res.allSupported, true, phrase);
        assert.deepEqual([...res.candidatePaths].sort(), expected, phrase);
        assert.deepEqual([...res.validUtf8Paths].sort(), corpus.map((f) => f.path).sort(), phrase);
        // Zero false negatives against literal containment in the source text.
        for (const file of corpus) {
            if (file.text.includes(phrase)) {
                assert.ok(res.candidatePaths.has(file.path), `FALSE NEGATIVE for ${JSON.stringify(phrase)} in ${file.path}`);
            }
        }
    }

    // Punctuation-only fallback: no run at all.
    const punct = index.resolveLiteralSubstringCandidates(['==='], hashes);
    assert.equal(punct.allSupported, false);
    assert.equal(punct.perIdentifierCandidates.get('==='), null);
});

test('literal substring scan rejects concatenated-term cross-boundary hits and throws on corrupt postings', () => {
    const hashes = new Map([['f1.ts', sha256('ab')], ['f2.ts', sha256('cd')]]);
    const buffer = buildIdentifierPostingsBuffer([
        { path: 'f1.ts', hash: hashes.get('f1.ts'), tokens: ['ab'] },
        { path: 'f2.ts', hash: hashes.get('f2.ts'), tokens: ['cd'] },
    ]);
    assert.ok(buffer);
    const parsed = parseIdentifierPostingsBuffer(buffer);
    assert.equal(parsed.status, 'ok');
    const index = parsed.index;
    // Term bytes are "abcd": "bc" hits only across the f1/f2 boundary.
    assert.deepEqual([...index.resolveLiteralSubstringCandidates(['bc'], hashes).candidatePaths], []);
    assert.deepEqual([...index.resolveLiteralSubstringCandidates(['abcd'], hashes).candidatePaths], []);
    assert.deepEqual([...index.resolveLiteralSubstringCandidates(['ab'], hashes).candidatePaths], ['f1.ts']);
    assert.deepEqual([...index.resolveLiteralSubstringCandidates(['cd'], hashes).candidatePaths], ['f2.ts']);

    // Corrupt a posting varint in-memory: resolution must throw (Context maps
    // this to null -> full-scan fallback), never silently prove absence.
    const corruptParsed = parseIdentifierPostingsBuffer(buffer);
    assert.equal(corruptParsed.status, 'ok');
    (corruptParsed.index.rawPostings as Buffer)[0] = 0xff;
    assert.throws(() => corruptParsed.index.resolveLiteralSubstringCandidates(['ab'], hashes));
});

function resignIdentifierPostingsBuffer(buffer: Buffer): Buffer {
    const resigned = Buffer.from(buffer);
    crypto.createHash('sha256').update(resigned.subarray(0, resigned.length - 32)).digest()
        .copy(resigned, resigned.length - 32);
    return resigned;
}

// Build a legacy v1 wire buffer: version field 1 over a body whose records
// carry no validUtf8 witness (callers must not set validUtf8 here).
function makeLegacyV1Buffer(
    files: Parameters<typeof buildIdentifierPostingsBuffer>[0],
): Buffer {
    const v2 = buildIdentifierPostingsBuffer(files);
    assert.ok(v2);
    const v1 = Buffer.from(v2);
    v1.writeUInt32LE(1, 8);
    return resignIdentifierPostingsBuffer(v1);
}

test('validUtf8Paths excludes unindexed (capped) files even when validUtf8 witness is true', () => {
    const hashes = new Map([
        ['good.ts', sha256('const alpha = 1;')],
        ['capped.ts', sha256('const cappedToken = 1;')],
    ]);
    const buffer = buildIdentifierPostingsBuffer([
        { path: 'good.ts', hash: hashes.get('good.ts'), tokens: ['alpha'], validUtf8: true },
        // Capped/unindexed record (tokens: null) with the witness supplied:
        // the persisted flag roundtrips, but cold elimination requires indexed.
        { path: 'capped.ts', hash: hashes.get('capped.ts'), tokens: null, validUtf8: true },
    ]);
    assert.ok(buffer);
    const parsed = parseIdentifierPostingsBuffer(buffer);
    assert.equal(parsed.status, 'ok');
    const byPath = new Map(parsed.index.files.map((f) => [f.path, f]));
    assert.equal(byPath.get('capped.ts')!.indexed, false);
    assert.equal(byPath.get('capped.ts')!.validUtf8, true);
    assert.equal(byPath.get('good.ts')!.indexed, true);

    const res = parsed.index.resolveCandidates(['alpha'], hashes);
    assert.equal(res.validUtf8Paths.has('capped.ts'), false, 'unindexed file must never prove cold UTF-8 validity');
    assert.equal(res.validUtf8Paths.has('good.ts'), true);
    const literal = parsed.index.resolveLiteralSubstringCandidates(['alpha'], hashes);
    assert.equal(literal.validUtf8Paths.has('capped.ts'), false);
    assert.equal(literal.validUtf8Paths.has('good.ts'), true);
});

test('updateIdentifierPostingsBuffer upgrades a legacy v1 base to v2 keeping retained files unproven', () => {
    const retainedHash = sha256('const retainedToken = 1;');
    const oldReplacedHash = sha256('const oldToken = 1;');
    const newReplacedHash = sha256('const newToken = 2;');
    const addedHash = sha256('const addedToken = 3;');
    const v1Buffer = makeLegacyV1Buffer([
        { path: 'replaced.ts', hash: oldReplacedHash, tokens: ['oldToken'] },
        { path: 'retained.ts', hash: retainedHash, tokens: ['retainedToken'] },
    ]);
    const baseParsed = parseIdentifierPostingsBuffer(v1Buffer);
    assert.equal(baseParsed.status, 'ok');
    assert.equal(baseParsed.index.version, 1);
    assert.ok(baseParsed.index.files.every((f) => f.validUtf8 === false));

    const updated = updateIdentifierPostingsBuffer(baseParsed.index, {
        replaced: [
            { path: 'replaced.ts', hash: newReplacedHash, tokens: ['newToken'], validUtf8: true },
            { path: 'added.ts', hash: addedHash, tokens: ['addedToken'], validUtf8: true },
        ],
        deletedPaths: [],
    });
    assert.ok(updated);
    assert.equal(updated.readUInt32LE(8), SATORI_IDENTIFIER_POSTINGS_VERSION, 'encoded header must be v2');
    const parsed = parseIdentifierPostingsBuffer(updated);
    assert.equal(parsed.status, 'ok');
    assert.equal(parsed.index.version, SATORI_IDENTIFIER_POSTINGS_VERSION);
    const byPath = new Map(parsed.index.files.map((f) => [f.path, f]));
    assert.equal(byPath.get('retained.ts')!.validUtf8, false, 'retained v1 file keeps validUtf8: false');
    assert.equal(byPath.get('retained.ts')!.indexed, true);
    assert.equal(byPath.get('replaced.ts')!.validUtf8, true, 'replaced file carries its supplied witness');
    assert.equal(byPath.get('added.ts')!.validUtf8, true);

    const hashes = new Map([
        ['retained.ts', retainedHash],
        ['replaced.ts', newReplacedHash],
        ['added.ts', addedHash],
    ]);
    const res = parsed.index.resolveCandidates(['newToken'], hashes);
    assert.deepEqual([...res.validUtf8Paths].sort(), ['added.ts', 'replaced.ts']);
    assert.deepEqual([...parsed.index.resolveCandidates(['retainedToken'], hashes).candidatePaths], ['retained.ts']);
    assert.deepEqual([...parsed.index.resolveCandidates(['oldToken'], hashes).candidatePaths], []);
});

test('readIdentifierPostingsFile reads legacy v1 only when v2 is missing and never falls back from a bad v2', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-id-postings-legacy-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    // Legacy artifact name mirrors the private v1 file name in identifier-postings.ts.
    const legacyPath = path.join(dir, 'identifier-postings.v1.bin');
    const v2Path = path.join(dir, IDENTIFIER_POSTINGS_FILE_NAME);
    const hash = sha256('export const alphaToken = 1;');
    const files = [{ path: 'a.ts', hash, tokens: ['alphaToken'] }];
    fs.writeFileSync(legacyPath, makeLegacyV1Buffer(files));

    // v2 missing: the legacy sibling is read (all records unproven).
    const legacyOnly = await readIdentifierPostingsFile(dir);
    assert.equal(legacyOnly.status, 'ok');
    assert.equal(legacyOnly.index.version, 1);
    assert.equal(legacyOnly.index.files[0]!.validUtf8, false);

    // v2 corrupt with a valid legacy sibling present: corrupt, never the sibling.
    const validV2 = buildIdentifierPostingsBuffer(files);
    assert.ok(validV2);
    const corruptV2 = Buffer.from(validV2);
    corruptV2[corruptV2.length - 35]! ^= 0xff;
    fs.writeFileSync(v2Path, corruptV2);
    assert.equal((await readIdentifierPostingsFile(dir)).status, 'corrupt');

    // v2 unsupported version (valid checksum) with the same sibling: incompatible.
    const unsupportedV2 = Buffer.from(validV2);
    unsupportedV2.writeUInt32LE(99, 8);
    fs.writeFileSync(v2Path, resignIdentifierPostingsBuffer(unsupportedV2));
    assert.equal((await readIdentifierPostingsFile(dir)).status, 'incompatible');

    // The sibling was valid throughout: removing v2 reads it again.
    fs.unlinkSync(v2Path);
    assert.equal((await readIdentifierPostingsFile(dir)).status, 'ok');
});

test('parse rejects non-monotonic term metadata even with a recomputed valid checksum', () => {
    const buffer = buildIdentifierPostingsBuffer([
        { path: 'a.ts', hash: sha256('const alphaBetaGamma = 1;'), tokens: ['alpha', 'beta', 'gamma'] },
    ]);
    assert.ok(buffer);
    assert.equal(parseIdentifierPostingsBuffer(buffer).status, 'ok');
    const termCount = buffer.readUInt32LE(16);
    assert.equal(termCount, 3);
    const termMetaOffset = buffer.readUInt32LE(32);
    // TERM_META_STRIDE in identifier-postings.ts (not exported).
    const stride = 12;
    const readTermEnd = (buf: Buffer, i: number) => buf.readUInt32LE(termMetaOffset + i * stride);
    const readPostingEnd = (buf: Buffer, i: number) => buf.readUInt32LE(termMetaOffset + i * stride + 4);

    // Term ends 5,9,14 -> swap the first two: 9,5,14. The last end still
    // equals the term-bytes length, so only the monotonicity check can reject it.
    const termEndViolation = Buffer.from(buffer);
    termEndViolation.writeUInt32LE(readTermEnd(buffer, 1), termMetaOffset);
    termEndViolation.writeUInt32LE(readTermEnd(buffer, 0), termMetaOffset + stride);
    assert.equal(
        parseIdentifierPostingsBuffer(resignIdentifierPostingsBuffer(termEndViolation)).status,
        'corrupt',
        'non-strictly-increasing term ends must be corrupt',
    );

    // Posting ends 1,2,3 -> swap the first two: 2,1,3 (last end unchanged).
    const postingEndViolation = Buffer.from(buffer);
    postingEndViolation.writeUInt32LE(readPostingEnd(buffer, 1), termMetaOffset + 4);
    postingEndViolation.writeUInt32LE(readPostingEnd(buffer, 0), termMetaOffset + stride + 4);
    assert.equal(
        parseIdentifierPostingsBuffer(resignIdentifierPostingsBuffer(postingEndViolation)).status,
        'corrupt',
        'decreasing posting ends must be corrupt',
    );
});
