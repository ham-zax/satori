import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SYMBOL_REGISTRY_SCHEMA_VERSION } from '../symbols/contracts';
import { buildSymbolRecordsForFile, buildSymbolRegistry } from '../symbols/registry';
import { stagePublicationNavigation } from '../symbols/sidecar-lifecycle';
import { JsonNavigationStore } from './store';
import {
    IDENTIFIER_POSTINGS_FILE_NAME,
    IDENTIFIER_POSTINGS_MAX_TOKENS_PER_FILE,
    buildIdentifierPostingsBuffer,
    extractExactIdentifierQueryTokens,
    extractWholeFileIdentifierTokens,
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
