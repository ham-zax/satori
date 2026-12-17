import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { buildSymbolRegistry, SYMBOL_REGISTRY_SCHEMA_VERSION, withSourceMeasurementOperation, type SymbolRecord } from '@satori-code/core';
import type { CapabilityResolver } from './capabilities.js';
import { SearchQuerySupport } from './search-query-support.js';
import type { SearchQuerySupportHost } from './search-query-support.js';
import { buildSearchQueryPlan, parseSearchOperators } from './search-query-planning.js';
import { projectPublicationBoundSearchRerankDocument, searchRerankCandidateId } from './search-rerank-projection.js';

for (const producer of ['live_path', 'tracked_exact', 'tracked_general'] as const) {
    test(`${producer} candidates retain live source authority through rerank projection`, async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-live-rerank-'));
        const relativePath = 'src/a.ts';
        const published = 'export const TARGET_CODE = "previous policy";\n';
        const current = 'export const TARGET_CODE = "authorization policy";\n';
        try {
            fs.mkdirSync(path.join(root, 'src'));
            fs.writeFileSync(path.join(root, relativePath), current);
            const registry = buildSymbolRegistry({
                manifest: {
                    schemaVersion: SYMBOL_REGISTRY_SCHEMA_VERSION,
                    normalizedRootPath: root,
                    rootFingerprint: 'test',
                    indexPolicyHash: 'test',
                    languageRouterVersion: 'test',
                    extractorVersion: 'test',
                    relationshipVersion: 'test',
                    builtAt: '2026-10-22T00:00:00.000Z',
                    files: [{ path: relativePath, language: 'typescript', symbolCount: 0, definitionStatus: 'structural_unavailable',
                        hash: crypto.createHash('sha256').update(published).digest('hex') }],
                },
                symbols: [],
            });
            const support = buildTrackedLexicalSupport([relativePath]);
            const query = producer === 'tracked_general'
                ? 'where does authorization policy begin'
                : `path:${relativePath} TARGET_CODE`;
            const parsedOperators = parseSearchOperators(query);
            const queryPlan = buildSearchQueryPlan(parsedOperators.semanticQuery, true, parsedOperators);
            const results = producer === 'live_path'
                ? await support.buildLivePathScopedSearchResults({ effectiveRoot: root, parsedOperators, queryPlan,
                    changedFiles: new Set([relativePath]) })
                : (await support.buildTrackedLexicalSearchResults({ effectiveRoot: root, parsedOperators, queryPlan,
                    scope: 'runtime', limit: 8, exactRegistryFallback: true })).results;
            assert.equal(results.length, 1);
            const candidate = results[0]!;
            const candidateId = searchRerankCandidateId(candidate);
            const project = (result = candidate) => projectPublicationBoundSearchRerankDocument({
                candidateId, codebaseRoot: root, semanticQuery: parsedOperators.semanticQuery, result, registry,
            });
            const accepted = await project();
            assert.equal(accepted.ok, true, JSON.stringify(accepted));
            if (accepted.ok) assert.match(accepted.document, /authorization policy/);
            assert.deepEqual(await project({ ...candidate, dirtyOverlaySourceHash: undefined }), {
                ok: false, candidateId, reason: 'source_hash_mismatch',
            });
            fs.writeFileSync(path.join(root, relativePath), `${current}// second edit\n`);
            assert.deepEqual(await project(), { ok: false, candidateId, reason: 'source_hash_mismatch' });
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });
}

for (const producer of ['live_path', 'tracked_exact', 'tracked_general'] as const) {
    test(`${producer} file windows stay distinct from canonical owners in populated registries`, async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-live-rerank-owner-'));
        const relativePath = 'src/a.ts';
        const source = 'export function owner() {\n  const TARGET_CODE = "authorization policy";\n}\n\nexport function other() {\n  return 2;\n}\n';
        const fileHash = crypto.createHash('sha256').update(source).digest('hex');
        const owner: SymbolRecord = {
            symbolKey: 'owner', symbolInstanceId: 'owner', name: 'owner', qualifiedName: 'owner', label: 'owner',
            language: 'typescript', kind: 'function', file: relativePath, span: { startLine: 1, endLine: 3 },
            fileHash, parentQualifiedNamePath: [], extractorVersion: 'test',
        };
        const other: SymbolRecord = { ...owner, symbolKey: 'other', symbolInstanceId: 'other', name: 'other',
            qualifiedName: 'other', label: 'other', span: { startLine: 5, endLine: 7 } };
        const registry = buildSymbolRegistry({ manifest: {
            schemaVersion: SYMBOL_REGISTRY_SCHEMA_VERSION, normalizedRootPath: root,
            rootFingerprint: 'test', indexPolicyHash: 'test', languageRouterVersion: 'test',
            extractorVersion: 'test', relationshipVersion: 'test', builtAt: '2026-10-22T00:00:00.000Z',
            files: [{ path: relativePath, language: 'typescript', hash: fileHash, symbolCount: 2,
                definitionStatus: 'definitions_present' }],
        }, symbols: [owner, other] });
        try {
            fs.mkdirSync(path.join(root, 'src'));
            const support = buildTrackedLexicalSupport([relativePath]);
            for (const prefix of ['', '// current edit\n']) {
                fs.writeFileSync(path.join(root, relativePath), prefix + source);
                const parsedOperators = parseSearchOperators(producer === 'tracked_general'
                    ? 'where does authorization policy begin' : `path:${relativePath} TARGET_CODE`);
                const queryPlan = buildSearchQueryPlan(parsedOperators.semanticQuery, true, parsedOperators);
                const results = producer === 'live_path'
                    ? await support.buildLivePathScopedSearchResults({ effectiveRoot: root, parsedOperators, queryPlan,
                        changedFiles: new Set([relativePath]) })
                    : (await support.buildTrackedLexicalSearchResults({ effectiveRoot: root, parsedOperators, queryPlan,
                        scope: 'runtime', limit: 8, exactRegistryFallback: true })).results;
                assert.equal(results.length, 1);
                const candidate = results[0]!;
                assert.equal(candidate.ownerSymbolInstanceId, undefined);
                assert.equal(candidate.ownerSymbolKey, undefined);
                assert.ok(candidate.endLine! > owner.span.endLine, 'file windows can extend outside a declaration');
                const candidateId = searchRerankCandidateId(candidate);
                const outcome = await projectPublicationBoundSearchRerankDocument({ candidateId,
                    codebaseRoot: root, semanticQuery: parsedOperators.semanticQuery, result: candidate, registry });
                assert.equal(outcome.ok, true, JSON.stringify(outcome));
                assert.deepEqual(await projectPublicationBoundSearchRerankDocument({ candidateId,
                    codebaseRoot: root, semanticQuery: parsedOperators.semanticQuery, registry,
                    result: { ...candidate, dirtyOverlaySourceHash: undefined, ownerSymbolInstanceId: owner.symbolInstanceId },
                }), { ok: false, candidateId, reason: 'candidate_span_invalid' });
            }
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });
}

function buildTrackedLexicalSupport(trackedPaths: string[], activePatterns: string[] = []): SearchQuerySupport {
    return new SearchQuerySupport({
        normalizeSearchPath: (value) => value,
        hasPathSegment: () => false,
        isGeneratedPath: () => false,
        isTestPath: () => false,
        isFixturePath: () => false,
        isDocPath: () => false,
        getContextActiveIgnorePatterns: () => activePatterns,
        getContextTrackedRelativePaths: () => trackedPaths,
        classifyPathCategory: () => 'srcRuntime',
        shouldIncludeCategoryInScope: () => true,
        capabilities: {} as CapabilityResolver,
        runtimeFingerprint: {} as never,
        reranker: null,
        gitignoreForceReloadEveryN: 25,
    });
}

test('normalizeRelativePathForIgnoreCheck enforces canonical repo-relative identity', () => {
    const support = new SearchQuerySupport({} as SearchQuerySupportHost);

    assert.equal(support.normalizeRelativePathForIgnoreCheck('/etc/passwd'), null);
    assert.equal(support.normalizeRelativePathForIgnoreCheck('C:\\Windows\\system.ini'), null);
    assert.equal(support.normalizeRelativePathForIgnoreCheck('C:secret.ts'), null);
    assert.equal(support.normalizeRelativePathForIgnoreCheck('\\\\server\\share\\file.ts'), null);
    assert.equal(support.normalizeRelativePathForIgnoreCheck('src/secret\0.ts'), null);
    assert.equal(support.normalizeRelativePathForIgnoreCheck('src/../../outside.ts'), null);
    assert.equal(support.normalizeRelativePathForIgnoreCheck('src/./service.ts'), 'src/service.ts');
    assert.equal(support.normalizeRelativePathForIgnoreCheck('src//service.ts'), 'src/service.ts');
    assert.equal(support.normalizeRelativePathForIgnoreCheck('src\\service.ts'), 'src/service.ts');
});

test('SearchQuerySupport owns the root gitignore matcher cache', () => {
    const repositoryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-root-gitignore-cache-'));
    try {
        fs.writeFileSync(path.join(repositoryRoot, '.gitignore'), '**/*.test.*\n', 'utf8');

        const support = new SearchQuerySupport({
            normalizeSearchPath: (value) => value,
            hasPathSegment: () => false,
            isGeneratedPath: () => false,
            isTestPath: () => true,
            isFixturePath: () => false,
            isDocPath: () => false,
            getContextActiveIgnorePatterns: () => [],
            getContextTrackedRelativePaths: () => [],
            classifyPathCategory: () => 'srcRuntime',
            shouldIncludeCategoryInScope: () => true,
            capabilities: {} as CapabilityResolver,
            runtimeFingerprint: {} as never,
            reranker: null,
            gitignoreForceReloadEveryN: 25,
        });

        const hint = support.buildNoiseMitigationHint(
            repositoryRoot,
            ['tests/auth.test.ts'],
            'mixed',
            { path: [] },
        );

        assert.ok(hint);
        assert.deepEqual(hint.suggestedIgnorePatterns, []);
        assert.match(hint.nextStep, /already covered by root \.gitignore/i);
    } finally {
        fs.rmSync(repositoryRoot, { recursive: true, force: true });
    }
});

test('root gitignore matcher never reads an outside symlink, including after a cached regular file', (t) => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-gitignore-symlink-'));
    try {
        const repositoryRoot = path.join(temp, 'repo');
        fs.mkdirSync(repositoryRoot);
        const gitignorePath = path.join(repositoryRoot, '.gitignore');
        const outsidePath = path.join(temp, 'outside-ignore');
        const contents = '**/*.test.*\n';
        fs.writeFileSync(outsidePath, contents);
        const host: SearchQuerySupportHost = {
            normalizeSearchPath: (value) => value,
            hasPathSegment: () => false,
            isGeneratedPath: () => false,
            isTestPath: () => true,
            isFixturePath: () => false,
            isDocPath: () => false,
            getContextActiveIgnorePatterns: () => [],
            getContextTrackedRelativePaths: () => [],
            classifyPathCategory: () => 'srcRuntime',
            shouldIncludeCategoryInScope: () => true,
            capabilities: {} as CapabilityResolver,
            runtimeFingerprint: {} as never,
            reranker: null,
            gitignoreForceReloadEveryN: 25,
        };
        const support = new SearchQuerySupport(host);
        const hint = () => support.buildNoiseMitigationHint(repositoryRoot, ['tests/auth.test.ts'], 'mixed', { path: [] });
        const readFileSync = fs.readFileSync;
        let outsideReads = 0;
        t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof fs.readFileSync>) => {
            if (String(args[0]) === gitignorePath && fs.lstatSync(gitignorePath).isSymbolicLink()) {
                outsideReads += 1;
                throw new Error('outside gitignore read denied by regression fixture');
            }
            return Reflect.apply(readFileSync, fs, args);
        });
        syncBuiltinESMExports();

        fs.symlinkSync(outsidePath, gitignorePath);
        hint();
        assert.equal(outsideReads, 0, 'fresh matcher must not attempt an outside read');

        const cachedSupport = new SearchQuerySupport(host);
        const cachedHint = () => cachedSupport.buildNoiseMitigationHint(repositoryRoot, ['tests/auth.test.ts'], 'mixed', { path: [] });
        fs.unlinkSync(gitignorePath);
        fs.writeFileSync(gitignorePath, contents);
        assert.match(cachedHint()!.nextStep, /already covered by root \.gitignore/i);
        const stat = fs.statSync(gitignorePath);
        fs.utimesSync(outsidePath, stat.atime, stat.mtime);
        fs.unlinkSync(gitignorePath);
        fs.symlinkSync(outsidePath, gitignorePath);
        // Exercise the cached ready branch before its periodic reload.
        assert.doesNotMatch(cachedHint()!.nextStep, /already covered by root \.gitignore/i);
        assert.equal(outsideReads, 0, 'cached matcher replacement must not attempt an outside read');
    } finally {
        t.mock.restoreAll();
        syncBuiltinESMExports();
        fs.rmSync(temp, { recursive: true, force: true });
    }
});

test('tracked lexical fallback anchors the window on the first line with lexical evidence', async () => {
    const repositoryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-tracked-lexical-'));
    const relativePath = 'src/match.ts';
    try {
        fs.mkdirSync(path.join(repositoryRoot, 'src'), { recursive: true });
        const lines = [
            ...Array.from({ length: 79 }, (_, index) => `const filler${index} = true;`),
            'const TARGETCODE = true;',
            'export const after = TARGETCODE;',
        ];
        fs.writeFileSync(path.join(repositoryRoot, relativePath), lines.join('\n'));

        const parsedOperators = parseSearchOperators('where does TARGETCODE get used');
        const queryPlan = buildSearchQueryPlan(
            parsedOperators.semanticQuery,
            true,
            parsedOperators,
        );
        const support = buildTrackedLexicalSupport([relativePath]);
        const response = await support.buildTrackedLexicalSearchResults({
            effectiveRoot: repositoryRoot,
            parsedOperators,
            queryPlan,
            scope: 'runtime',
            limit: 8,
            exactRegistryFallback: true,
        });

        assert.equal(response.results.length, 1);
        assert.deepEqual(
            [response.results[0]?.startLine, response.results[0]?.endLine],
            [78, 81],
        );
        assert.match(response.results[0]?.content || '', /TARGETCODE/);
    } finally {
        fs.rmSync(repositoryRoot, { recursive: true, force: true });
    }
});

test('buildSearchQueryPlan classifies explicit routes without changing legacy retrieval policy', () => {
    const cases = [
        { query: 'writeSourceCheckpoint', route: 'exact_identifier', retrievalMode: 'lexical' },
        { query: 'path:src/search/ranking.ts rankCandidates', route: 'exact_path', retrievalMode: 'lexical' },
        { query: '"SOURCE_CHECKPOINT_MISSING"', route: 'literal', retrievalMode: 'lexical' },
        { query: 'where is RERANK_TOP_K configured', route: 'configuration', retrievalMode: 'lexical' },
        {
            query: 'Which function runs a complete backtest for a configured pair?',
            route: 'mixed',
            retrievalMode: 'hybrid',
        },
        { query: 'owner of rankCandidates', route: 'ownership', retrievalMode: 'hybrid' },
        { query: 'who calls writeSourceCheckpoint', route: 'references', retrievalMode: 'hybrid' },
        { query: 'trace public search architecture', route: 'structural', retrievalMode: 'hybrid' },
        { query: 'decide whether exact or semantic retrieval is needed', route: 'conceptual', retrievalMode: 'hybrid' },
        { query: 'rankCandidates diversity policy', route: 'mixed', retrievalMode: 'hybrid' },
    ] as const;

    for (const row of cases) {
        const parsed = parseSearchOperators(row.query);
        const plan = buildSearchQueryPlan(parsed.semanticQuery, true, parsed);
        assert.equal(plan.route.kind, row.route, row.query);
        assert.equal(plan.route.currentProviderBudget.semanticPassesPerAttempt >= 1, true);
        assert.equal(plan.retrievalMode, row.retrievalMode, row.query);
    }
});

test('buildSearchQueryPlan retains technical compound terms before bounded natural-language terms', () => {
    const parsed = parseSearchOperators(
        'Where is the final local candidate score composed from fusion, lexical, path, changed-file, agent-fit, and owner evidence?',
    );
    const plan = buildSearchQueryPlan(parsed.semanticQuery, true, parsed);

    assert.deepEqual(
        plan.lexicalTerms.map((term) => term.value),
        ['changed-file', 'agent-fit', 'final', 'local', 'candidate', 'score', 'composed', 'fusion'],
    );
});

test('buildSearchQueryPlan distinguishes entrypoint ownership from adjacent CLI intent', () => {
    const cases = [
        {
            query: 'Where does the command-line application start, and which function owns startup?',
            kinds: ['application_startup_ownership'],
        },
        {
            query: 'Find the function that creates and launches the user-facing command line interface.',
            kinds: ['application_startup_ownership'],
        },
        {
            query: 'How does running the qap terminal command enter the application?',
            kinds: ['installed_command_ownership'],
        },
        {
            query: 'Which function is the installed command target?',
            kinds: ['installed_command_ownership'],
        },
        {
            query: 'Where is the qap binary declared?',
            kinds: ['command_declaration'],
        },
        {
            query: 'Where are CLI startup tests?',
            kinds: ['test_startup'],
            testSeeking: true,
        },
        {
            query: 'Where is the development startup test?',
            kinds: ['test_startup'],
            testSeeking: true,
        },
        {
            query: 'Where is the mock CLI startup test?',
            kinds: ['test_startup'],
            testSeeking: true,
        },
        {
            query: 'Where is the mock CLI startup?',
            kinds: ['test_startup'],
            testSeeking: true,
        },
        {
            query: 'Where does the fixture application start?',
            kinds: ['test_startup'],
            testSeeking: true,
        },
        {
            query: 'Find the stub command entrypoint.',
            kinds: ['test_startup'],
            testSeeking: true,
        },
        {
            query: 'Which development script launches the mock application?',
            kinds: ['development_execution'],
            testSeeking: false,
        },
        {
            query: 'Where is the startup configuration parsed?',
            kinds: [],
        },
        {
            query: 'How is the application running?',
            kinds: [],
        },
        {
            query: 'Where is the running application worker?',
            kinds: [],
        },
        {
            query: 'Where is the target application configuration?',
            kinds: [],
        },
        {
            query: 'Find the helper used after the command has already started.',
            kinds: ['post_startup_runtime'],
        },
        {
            query: 'Where is application shutdown handled?',
            kinds: ['post_startup_runtime'],
        },
        {
            query: 'cli_entry_point',
            kinds: [],
        },
    ] as const;

    for (const row of cases) {
        const parsed = parseSearchOperators(row.query);
        const plan = buildSearchQueryPlan(parsed.semanticQuery, true, parsed);
        assert.deepEqual(plan.entrypointIntent.kinds, row.kinds, row.query);
        if ('testSeeking' in row) {
            assert.equal(plan.testSeeking, row.testSeeking, row.query);
        }
    }
});

test('parseSearchOperators derives clean retrieval text for operator-only requests', () => {
    const cases = [
        {
            query: 'must:spread path:src/python/core -path:scripts',
            semanticQuery: 'spread',
        },
        {
            query: 'must:Kelly must:fractional path:src/python',
            semanticQuery: 'Kelly fractional',
        },
        {
            query: 'must:"position sizing" path:src/python',
            semanticQuery: 'position sizing',
        },
        {
            query: 'path:src/python/core -path:tests',
            semanticQuery: 'src/python/core',
        },
        {
            query: 'lang:python -path:tests',
            semanticQuery: 'python',
        },
        {
            query: 'must:spread path:src/python spread calculation',
            semanticQuery: 'spread calculation',
        },
        {
            query: '\\path:literal',
            semanticQuery: 'path:literal',
        },
        {
            query: 'exclude:legacy -path:tests',
            semanticQuery: '',
        },
    ];

    for (const row of cases) {
        assert.equal(parseSearchOperators(row.query).semanticQuery, row.semanticQuery, row.query);
    }
});

test('buildSearchQueryPlan routes path-shaped queries deterministically to exact_path', () => {
    const cases = [
        { query: 'src/search/ranking.ts', route: 'exact_path', retrievalMode: 'lexical', rerankAllowed: false },
        { query: 'open src/search/ranking.ts', route: 'exact_path', retrievalMode: 'lexical', rerankAllowed: false },
        { query: 'path:src/search/ranking.ts rankCandidates', route: 'exact_path', retrievalMode: 'lexical', rerankAllowed: false },
        {
            query: 'reconcile ignore rules when .gitignore or satori.toml changes during sync',
            route: 'exact_path',
            retrievalMode: 'lexical',
            rerankAllowed: false,
        },
        { query: 'who calls initialization', route: 'references', retrievalMode: 'hybrid', rerankAllowed: true },
        { query: 'where is retry threshold configured', route: 'configuration', retrievalMode: 'lexical', rerankAllowed: false },
        { query: 'trace the startup pipeline', route: 'structural', retrievalMode: 'hybrid', rerankAllowed: true },
    ] as const;

    for (const row of cases) {
        const parsed = parseSearchOperators(row.query);
        const plan = buildSearchQueryPlan(parsed.semanticQuery, true, parsed);
        assert.equal(plan.route.kind, row.route, row.query);
        assert.equal(plan.retrievalMode, row.retrievalMode, row.query);
        assert.equal(plan.rerankAllowed, row.rerankAllowed, row.query);
    }
});

test('buildSearchQueryPlan extracts one strong structural target and reference direction', () => {
    const ownership = parseSearchOperators('who owns rankCandidates');
    const ownershipPlan = buildSearchQueryPlan(ownership.semanticQuery, true, ownership);
    assert.equal(ownershipPlan.route.kind, 'ownership');
    assert.equal(ownershipPlan.exactIdentifierTarget, 'rankCandidates');
    assert.equal(ownershipPlan.referenceDirection, undefined);

    const capitalizedOwnership = parseSearchOperators('Who owns rankCandidates?');
    const capitalizedOwnershipPlan = buildSearchQueryPlan(
        capitalizedOwnership.semanticQuery,
        true,
        capitalizedOwnership,
    );
    assert.equal(capitalizedOwnershipPlan.route.kind, 'ownership');
    assert.equal(capitalizedOwnershipPlan.exactIdentifierTarget, 'rankCandidates');

    const callers = parseSearchOperators('Who calls writeSourceCheckpoint?');
    const callerPlan = buildSearchQueryPlan(callers.semanticQuery, true, callers);
    assert.equal(callerPlan.route.kind, 'references');
    assert.equal(callerPlan.exactIdentifierTarget, 'writeSourceCheckpoint');
    assert.equal(callerPlan.referenceDirection, 'callers');

    const conceptual = parseSearchOperators('where is retry policy decided');
    const conceptualPlan = buildSearchQueryPlan(conceptual.semanticQuery, true, conceptual);
    assert.equal(conceptualPlan.exactIdentifierTarget, undefined);
    assert.equal(conceptualPlan.referenceDirection, undefined);
});

test('buildSearchQueryPlan keeps conceptual where-is questions on a semantic route', () => {
    const conceptualQueries = [
        'where is authentication behavior handled',
        'where is retry policy decided',
        'where is search quality enforced',
    ];

    for (const query of conceptualQueries) {
        const parsed = parseSearchOperators(query);
        const plan = buildSearchQueryPlan(parsed.semanticQuery, true, parsed);
        assert.equal(plan.route.kind, 'conceptual', query);
        assert.equal(plan.referenceSeeking, false, query);
        if (!query.includes('decided')) {
            assert.equal(plan.implementationSeeking, false, query);
        }
    }

    const exactTarget = parseSearchOperators('where is rankCandidates handled');
    assert.equal(
        buildSearchQueryPlan(exactTarget.semanticQuery, true, exactTarget).route.kind,
        'ownership',
    );
});

test('exact live-path recovery rejects substring-only whole-token evidence', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-search-live-path-'));
    const relativePath = 'src/a.ts';
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    const support = new SearchQuerySupport({
        getContextActiveIgnorePatterns: () => [],
    } as unknown as SearchQuerySupportHost);
    const run = async (content: string) => {
        fs.writeFileSync(path.join(root, relativePath), content, 'utf8');
        const parsedOperators = parseSearchOperators(`path:${relativePath} auth`);
        return support.buildLivePathScopedSearchResults({
            effectiveRoot: root,
            parsedOperators,
            queryPlan: buildSearchQueryPlan(parsedOperators.semanticQuery, true),
            changedFiles: new Set([relativePath]),
        });
    };

    try {
        assert.deepEqual(await run('const author = true;\n'), []);
        const positive = await run('const auth = true;\n');
        assert.equal(positive.length, 1);
        assert.match(positive[0]?.content ?? '', /\bauth\b/);

        const ledgerFile = path.join(root, 'source-ledger.jsonl');
        const measured = await withSourceMeasurementOperation({
            operation: 'search_codebase',
            ledgerFile,
            rootDir: root,
        }, () => run('const auth = true;\n'));
        assert.deepEqual(measured, positive);
        const records = fs.readFileSync(ledgerFile, 'utf8')
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line));
        assert.deepEqual(records.map((record) => record.kind), [
            'source_observation',
            'source_io',
            'source_observation_outcome',
            'source_processing',
        ]);
        assert.equal(records[0].owner, 'search_evidence');
        assert.equal(records[1].bytesObtained, Buffer.byteLength('const auth = true;\n'));
        assert.equal(records[2].status, 'completed');
        assert.equal(records[3].owner, 'search_evidence');
        assert.equal(records[3].outcome, 'success');
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('exact live-path recovery reads unrecognized extensions and admits them by shebang', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-search-live-shebang-'));
    fs.mkdirSync(path.join(root, 'cgi'), { recursive: true });
    const support = new SearchQuerySupport({
        getContextActiveIgnorePatterns: () => [],
    } as unknown as SearchQuerySupportHost);
    const run = async (relativePath: string, content: string) => {
        fs.writeFileSync(path.join(root, relativePath), content, 'utf8');
        const parsedOperators = parseSearchOperators(`path:${relativePath} auth`);
        return support.buildLivePathScopedSearchResults({
            effectiveRoot: root,
            parsedOperators,
            queryPlan: buildSearchQueryPlan(parsedOperators.semanticQuery, true),
            changedFiles: new Set([relativePath]),
        });
    };

    try {
        const script = await run('cgi/report.cgi', '#!/usr/bin/env python3\nauth = True\n');
        assert.equal(script.length, 1);
        assert.equal(script[0]?.language, 'python');
        assert.deepEqual(await run('cgi/notes.cgi', 'auth notes\n'), []);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('active ignore matcher keeps the built-in denylist authoritative over re-include rules', () => {
    const support = new SearchQuerySupport({
        normalizeSearchPath: (value) => value,
        hasPathSegment: () => false,
        isGeneratedPath: () => false,
        isTestPath: () => false,
        isFixturePath: () => false,
        isDocPath: () => false,
        getContextActiveIgnorePatterns: () => ['!package-lock.json', '!vendor/x.min.js'],
        getContextTrackedRelativePaths: () => [],
        classifyPathCategory: () => 'srcRuntime',
        shouldIncludeCategoryInScope: () => true,
        capabilities: {} as CapabilityResolver,
        runtimeFingerprint: {} as never,
        reranker: null,
        gitignoreForceReloadEveryN: 25,
    });
    const matcher = (support as unknown as {
        buildActiveIgnoreMatcher(root: string): ((relativePath: string) => boolean) | undefined;
    }).buildActiveIgnoreMatcher('/repo');
    assert.ok(matcher);
    assert.equal(matcher('package-lock.json'), true);
    assert.equal(matcher('vendor/x.min.js'), true);
    assert.equal(matcher('src/app.ts'), false);
});

test('dirty overlay ranks matches across chunks before capping and reports files it could not read', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-dirty-overlay-'));
    try {
        fs.mkdirSync(path.join(root, 'src'), { recursive: true });
        // Twenty weak matches precede the one chunk naming both query terms.
        const weak = Array.from(
            { length: 40 },
            (_, index) => `export function weak${index}() {\n    return invoiceTotal(${index});\n}\n`,
        );
        const strong = 'export function strongest() {\n    return invoiceTotal(taxRate);\n}\n';
        fs.writeFileSync(path.join(root, 'src/billing.ts'), [...weak, strong].join('\n'));
        // Over the per-file read bound, so the overlay cannot replace its indexed evidence.
        fs.writeFileSync(
            path.join(root, 'src/huge.ts'),
            `export const big = "${'x'.repeat(300 * 1024)}";\nexport const t = invoiceTotal(taxRate);\n`,
        );

        // Present but unreadable, so its indexed evidence must not be suppressed.
        fs.writeFileSync(path.join(root, 'src/locked.ts'), 'export const t = invoiceTotal(taxRate);\n');
        fs.chmodSync(path.join(root, 'src/locked.ts'), 0o000);

        const parsedOperators = parseSearchOperators('invoiceTotal taxRate');
        const queryPlan = buildSearchQueryPlan(parsedOperators.semanticQuery, true, parsedOperators);
        const support = buildTrackedLexicalSupport([]);
        const overlay = await support.buildDirtyFileSearchResults({
            effectiveRoot: root,
            queryPlan,
            changedFiles: new Set(['src/billing.ts', 'src/huge.ts', 'src/deleted.ts', 'src/locked.ts']),
        });

        assert.equal(overlay.results.length, 32);
        assert.match(overlay.results[0]?.content ?? '', /strongest/);
        assert.equal(overlay.results[0]?.symbolKind, 'function');
        assert.ok(overlay.results.every((result) => result.relativePath === 'src/billing.ts'));
        // A deleted file is read as absent; oversized and unreadable files stay unread.
        assert.deepEqual([...overlay.unreadPaths].sort(), ['src/huge.ts', 'src/locked.ts']);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('dirty overlay handles 120 bulk-edited files, qualified symbol matches, and suppresses all deleted files', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-dirty-bulk-'));
    try {
        fs.mkdirSync(path.join(root, 'src'), { recursive: true });
        const changed = new Set<string>();
        for (let i = 0; i < 120; i += 1) {
            const rel = `src/mod_${String(i).padStart(3, '0')}.ts`;
            changed.add(rel);
            const body = i === 105
                ? 'export class BulkEngine {\n    computeRealtimeToken() {\n        return 42;\n    }\n}\n'
                : `export function unrelated${i}() {\n    return ${i};\n}\n`;
            fs.writeFileSync(path.join(root, rel), body);
        }
        // Also simulate 40 deleted files (never created on disk) alongside bulk edits.
        for (let i = 0; i < 40; i += 1) {
            changed.add(`src/deleted_${String(i).padStart(3, '0')}.ts`);
        }

        const support = buildTrackedLexicalSupport([]);
        const parsed = parseSearchOperators('BulkEngine.computeRealtimeToken');
        const queryPlan = buildSearchQueryPlan(parsed.semanticQuery, true, parsed);
        const overlay = await support.buildDirtyFileSearchResults({
            effectiveRoot: root,
            queryPlan,
            changedFiles: changed,
        });

        assert.equal(overlay.unreadPaths.size, 0, 'all 120 edited files and 40 deleted files must be accounted for');
        assert.ok(overlay.results.length >= 1);
        assert.ok(overlay.results.every((result) => result.relativePath === 'src/mod_105.ts'));
        assert.ok(overlay.results.some((result) => result.symbolLabel === 'method computeRealtimeToken'));

        // Even with no lexical terms, deleted files must still be suppressed from unreadPaths.
        const emptyLexicalPlan = { ...queryPlan, lexicalTerms: [], quotedLiteralPhrases: [] };
        const emptyOverlay = await support.buildDirtyFileSearchResults({
            effectiveRoot: root,
            queryPlan: emptyLexicalPlan,
            changedFiles: new Set(['src/mod_000.ts', 'src/deleted_000.ts']),
        });
        assert.deepEqual([...emptyOverlay.unreadPaths], ['src/mod_000.ts']);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('dirty overlay matches fragments of generated method labels absent from source text', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-overlay-fragment-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.writeFileSync(path.join(root, 'x.ts'), 'export class BulkEngine {\n    computeRealtimeToken() { return 42; }\n}\n');
    const parsed = parseSearchOperators('meth');
    const queryPlan = buildSearchQueryPlan(parsed.semanticQuery, true, parsed);
    const overlay = await buildTrackedLexicalSupport([]).buildDirtyFileSearchResults({
        effectiveRoot: root, queryPlan, changedFiles: new Set(['x.ts']),
    });
    assert.ok(overlay.results.some(result => result.symbolLabel === 'method computeRealtimeToken'));
});

test('dirty overlay charges concurrent reads against the byte limit and admits later small files', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-overlay-budget-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const files = Array.from({ length: 100 }, (_, i) => `file-${String(i).padStart(2, '0')}.cgi`);
    const body = Buffer.alloc(200 * 1024, 32);
    for (const file of files) fs.writeFileSync(path.join(root, file), body);
    const last = 'export const budgetToken = true;\n';
    fs.writeFileSync(path.join(root, 'last.ts'), last);
    const parsed = parseSearchOperators('budgetToken');
    const ledgerFile = path.join(root, 'ledger.jsonl');
    const overlay = await withSourceMeasurementOperation({
        operation: 'search_codebase', ledgerFile, rootDir: root,
    }, () => buildTrackedLexicalSupport([]).buildDirtyFileSearchResults({
        effectiveRoot: root, queryPlan: buildSearchQueryPlan(parsed.semanticQuery, true, parsed),
        changedFiles: new Set([...files, 'last.ts', 'removed.ts']),
    }));
    const records = fs.readFileSync(ledgerFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const bytes = records.reduce((sum, record) => sum + (record.kind === 'source_io' ? record.bytesObtained : 0), 0);
    const admitted = Math.floor(16 * 1024 * 1024 / body.length);
    assert.equal(bytes, admitted * body.length + Buffer.byteLength(last));
    assert.deepEqual([...overlay.unreadPaths], files.slice(admitted));
    assert.ok(overlay.results.some(result => result.relativePath === 'last.ts'));
});

test('termless dirty overlay ignores excluded files and never resolves a symlink parent', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-overlay-link-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.writeFileSync(path.join(root, '.gitignore'), 'ignored.ts\n');
    fs.writeFileSync(path.join(root, 'ignored.ts'), 'export const excluded = 1;');
    fs.symlinkSync(os.tmpdir(), path.join(root, 'outside'));
    const parsed = parseSearchOperators('test');
    const queryPlan = { ...buildSearchQueryPlan(parsed.semanticQuery, true, parsed), lexicalTerms: [], quotedLiteralPhrases: [] };
    const patterns = fs.readFileSync(path.join(root, '.gitignore'), 'utf8').trim().split('\n');
    const overlay = await buildTrackedLexicalSupport([], patterns).buildDirtyFileSearchResults({
        effectiveRoot: root, queryPlan, changedFiles: new Set(['ignored.ts', 'outside/missing.ts', 'deleted/missing.ts']),
    });
    assert.deepEqual([...overlay.unreadPaths], ['outside/missing.ts']);
});
