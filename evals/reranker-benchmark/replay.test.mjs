import test from 'node:test';
import { normalizeHit, scoreQuery } from '../real-repo-quality/score.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import {
  analyzeCaptureAndScore,
  createEttinSurvivalAnalyzer,
  createLateOnSurvivalAnalyzer,
  discoverDefaultLateOnModelDir,
  loadProductionReplayModules,
  parseReplayArgs,
  replayCapturedRecord,
  verifyQueryParity,
} from './replay.mjs';

const HERE = path.dirname(new URL(import.meta.url).pathname);
const SATORI_REPO = path.resolve(HERE, '../..');

function buildMinimalWordPieceTokenizerFiles(dir, { lowercase = true, modelMaxLength = 12 } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const vocab = {
    '[UNK]': 0,
    '[CLS]': 1,
    '[SEP]': 2,
    '[d]': 99,
    '[D]': 100,
    'alpha': 1001,
    'beta': 1002,
    'gamma': 1003,
    'delta': 1004,
    'epsilon': 1005,
    'zeta': 1006,
    '.': 27,
    ':': 28,
    'skipme': 60,
  };
  const tokenizerJson = {
    version: '1.0',
    truncation: null,
    padding: null,
    added_tokens: [
      { id: 0, content: '[UNK]', special: true },
      { id: 1, content: '[CLS]', special: true },
      { id: 2, content: '[SEP]', special: true },
      { id: 99, content: '[d]', special: true },
      { id: 100, content: '[D]', special: true },
    ],
    normalizer: lowercase ? { type: 'Lowercase' } : null,
    pre_tokenizer: { type: 'WhitespaceSplit' },
    post_processor: null,
    decoder: null,
    model: {
      type: 'WordPiece',
      vocab,
      unk_token: '[UNK]',
      continuing_subword_prefix: '##',
      max_input_chars_per_word: 100,
    },
  };
  const tokenizerConfig = {
    model_max_length: modelMaxLength,
    cls_token: '[CLS]',
    sep_token: '[SEP]',
    unk_token: '[UNK]',
  };
  fs.writeFileSync(path.join(dir, 'tokenizer.json'), JSON.stringify(tokenizerJson), 'utf8');
  fs.writeFileSync(path.join(dir, 'tokenizer_config.json'), JSON.stringify(tokenizerConfig), 'utf8');
}

test('parseReplayArgs handles multi-path lists and optional tokenizer overrides', () => {
  const parsed = parseReplayArgs([
    '--capture-dir', '/tmp/a,/tmp/b',
    '--results', '/tmp/r1.json,/tmp/r2.json',
    '--cases', 'evals/reranker-benchmark/cases.json',
    '--out-dir', '/tmp/out',
    '--ettin-tokenizer', '/tmp/ettin',
    '--allow-parity-mismatch',
  ]);
  assert.deepEqual(parsed.captureDirs, [path.resolve('/tmp/a'), path.resolve('/tmp/b')]);
  assert.deepEqual(parsed.resultsPaths, [path.resolve('/tmp/r1.json'), path.resolve('/tmp/r2.json')]);
  assert.equal(parsed.strict, false);
  assert.equal(parsed.ettinTokenizerPath, path.resolve('/tmp/ettin'));
});

test('LateOn and Ettin survival analyzers enforce token caps, prefix, lowercase, and skip IDs', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-tok-test-'));
  try {
    const lateonDir = path.join(tmpDir, 'lateon');
    buildMinimalWordPieceTokenizerFiles(lateonDir, { lowercase: true, modelMaxLength: 6 });
    const analyzer = await createLateOnSurvivalAnalyzer({ modelDir: lateonDir });
    const stats = analyzer.analyzePacket('Alpha . skipme Beta Gamma Delta Epsilon Zeta');
    assert.equal(stats.effectiveCap, 6);
    assert.equal(stats.truncated, true);
    // Input tokens: [D] + alpha + . + skipme + beta + gamma + delta + epsilon + zeta -> 9 tokens, kept 6
    assert.equal(stats.keptTokens, 6);
    assert.equal(stats.droppedBySkipIds, 2); // '.' (27) and 'skipme' (60)
    assert.equal(stats.survivingText, 'alpha beta gamma');
    assert.match(stats.truncatedTailText ?? '', /delta epsilon zeta/);

    const ettinDir = path.join(tmpDir, 'ettin');
    buildMinimalWordPieceTokenizerFiles(ettinDir, { lowercase: false, modelMaxLength: 512 });
    const ettin = createEttinSurvivalAnalyzer({ tokenizerPath: ettinDir, maxTokenCap: 8 });
    // budget = 8 - 3 = 5. query=2 tokens, doc=4 tokens -> doc trimmed to 3 tokens
    const ettinOut = ettin.analyzePacket('alpha beta', 'gamma delta epsilon zeta');
    assert.equal(ettinOut.truncated, true);
    assert.equal(ettinOut.keptQueryTokens, 2);
    assert.equal(ettinOut.keptDocTokens, 3);
    assert.equal(ettinOut.survivingDocText, 'gamma delta epsilon');

    // Also verify default local LateOn tokenizer if installed on host
    const defaultDir = discoverDefaultLateOnModelDir();
    if (defaultDir) {
      const modules = await loadProductionReplayModules(SATORI_REPO);
      const realAnalyzer = await createLateOnSurvivalAnalyzer({
        modelDir: defaultDir,
        createLateOnTokenizer: modules.createLateOnTokenizer,
      });
      const realOut = realAnalyzer.analyzePacket('function helloWorld() { return 42; }');
      assert.equal(realOut.effectiveCap, 2047);
      assert.ok(realOut.survivingTokens > 0);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

async function makeCapturedFixture({ queryCase, forceRerank, skip = false } = {}) {
  const modules = await loadProductionReplayModules(SATORI_REPO);
  const core = (file) => import(`../../packages/mcp/dist/core/${file}.js`);
  const [
    { parseSearchOperators, buildSearchQueryPlan },
    { resolveSearchAnswerFocus },
    { runSearchExecution },
    { createSearchEvalCaptureRecorder, extractStructuralGraphCapture, collectTargetOwnerInstanceIdsForEval },
    { finalizeSearchResults },
    { resolveSearchPolicy },
    { SearchQuerySupport },
  ] = await Promise.all([
    core('search-query-planning'), core('search-answer-focus'), core('search-execution'),
    core('search-eval-capture'), core('search-result-finalization'), core('search-policy'), core('search-query-support'),
  ]);
  const { query } = queryCase;
  const parsedOperators = parseSearchOperators(query);
  const { semanticQuery } = parsedOperators;
  const queryPlan = buildSearchQueryPlan(semanticQuery, true, parsedOperators);
  const { focus: answerFocus } = resolveSearchAnswerFocus(queryPlan);
  const candidates = Array.from({ length: 5 }, (_, i) => ({
    candidateId: `c${i}`,
    relativePath: `src/service${i}.ts`,
    language: 'typescript',
    symbolKind: 'function',
    symbolLabel: i === 1 ? 'function rotateSessionToken' : `function helper${i}`,
    content: i === 1 ? 'export function rotateSessionToken() { return rotate(); }' : `export function helper${i}() { return none(); }`,
    ownerSymbolInstanceId: `s${i}`,
    ownerSymbolKey: `k${i}`,
    startLine: 1,
    endLine: 3,
    score: 1 - i / 10,
    indexedAt: '2025-12-01T00:00:00.000Z',
  }));
  const symbols = candidates.map((r, i) => ({
    symbolInstanceId: r.ownerSymbolInstanceId, symbolKey: r.ownerSymbolKey,
    kind: 'function', name: r.symbolLabel.slice(9), qualifiedName: r.symbolLabel.slice(9), label: r.symbolLabel,
    language: r.language, file: r.relativePath, span: { startLine: 1, endLine: 3 }, parentQualifiedNamePath: [],
    fileHash: `hash${i}`, extractorVersion: 'test',
  }));
  const registry = {
    manifest: { builtAt: '2026-01-01T00:00:00.000Z', files: [] },
    symbols, symbolsByInstanceId: new Map(symbols.map((s) => [s.symbolInstanceId, s])),
  };
  const reranker = skip ? null : {
    getIdentity: () => ({ provider: 'lateon', model: 'fixture' }),
    getMaxDocuments: () => 24,
    rerank: async (_query, docs) => docs.map((doc, index) => ({
      document: doc, index, relevanceScore: doc.includes('rotateSessionToken') ? 10 : 1,
    })).sort((a, b) => b.relevanceScore - a.relevanceScore),
  };
  const searchQuerySupport = new SearchQuerySupport({
    normalizeSearchPath: (p) => p,
    hasPathSegment: () => false,
    isGeneratedPath: () => false,
    isTestPath: () => false,
    isFixturePath: () => false,
    isDocPath: () => false,
    getContextActiveIgnorePatterns: () => [],
    getContextTrackedRelativePaths: () => [],
    classifyPathCategory: modules.classifyPathCategory,
    shouldIncludeCategoryInScope: () => true,
    capabilities: { hasReranker: () => Boolean(reranker) },
    runtimeFingerprint: {},
    reranker,
  });
  const common = { effectiveRoot: '/tmp/repo', scope: 'runtime', rankingMode: 'default', resultMode: 'grouped',
    limit: 10, debugMode: 'full', semanticQuery, answerFocus, parsedOperators, queryPlan };
  const rerankQuery = `focused: ${semanticQuery}`;
  const evalCapture = createSearchEvalCaptureRecorder({
    ...common, query, rerankQuery, rerankQueryProjectionIdentity: 'semantic_query_raw_v1',
    publicationId: 'p1', navigationAuthority: 'valid', groupBy: 'symbol', disclosureLimit: 8,
  });
  if (forceRerank) evalCapture.record.forceRerank = forceRerank;
  const measureSearchPhase = async (_p, run) => run();
  const outcome = await runSearchExecution({
    ...common, rerankQuery, rerankQueryProjectionIdentity: 'semantic_query_raw_v1',
    exactRegistryEligible: false, exactRegistryFallbackForTrackedLexical: false, freshnessMode: 'synced',
    observedChangedFilesState: { available: false, files: new Set() }, dirtyFilesNotFreshened: false,
    retrievalPolicy: resolveSearchPolicy({ resultLimit: 10, hasMustOperators: false }), evalCapture,
  }, {
    searchQuerySupport, reranker, measureSearchPhase,
    semanticSearch: async () => candidates,
    definitionMetadata: (result) => registry.symbolsByInstanceId.get(result.ownerSymbolInstanceId),
    classifyEmbeddingProviderError: () => null,
    classifyVectorBackendError: () => null,
  }, {
    resultsBeforeFilter: 0, resultsAfterFilter: 0, searchPassCount: 0, searchPassSuccessCount: 0, searchPassFailureCount: 0,
    rerankerCalls: 0, rerankerCandidates: 0, rerankerInputBytes: 0, rerankerFailures: 0, rerankerRetries: 0, rerankerTimeouts: 0,
  });
  assert.equal(outcome.kind, 'ok');
  const now = () => Date.parse('2026-01-20T00:00:00.000Z');
  const finalized = await finalizeSearchResults({
    ...common, absolutePath: common.effectiveRoot, query, groupBy: 'symbol', disclosureLimit: 8,
    includeResultIndex: false, rerankerResultLimit: 10, freshnessDecision: { mode: 'synced' },
    freshnessSummary: outcome.freshnessSummary, partialIndexSearchWarnings: [], phaseTimings: {}, readiness: {},
    maxAttempts: 1, searchSymbolRegistry: registry, searchSymbolRegistryManifestHash: 'mh',
    execution: outcome, navigationAuthority: 'valid', navigationStatus: 'valid',
  }, {
    searchQuerySupport, measureSearchPhase, now,
    loadRegistryValidatedRelationshipNavigation: async () => ({ relationshipReady: false }),
    buildChangedCodeDebug: async () => undefined,
    buildGeneratedArtifactsVerificationHint: () => undefined,
    getSearchNavigationHelpers: () => ({
      now, sanitizeIndexedRelativeFilePath: (p) => p, isCallGraphLanguageSupported: () => true,
      getOutlineStatusForLanguage: () => 'supported',
    }),
    parseIndexedAtMs: (indexedAt) => indexedAt ? Date.parse(indexedAt) : undefined,
    resolveSearchOwnerFromRegistry: (result) => ({
      ownerSymbolKey: result.ownerSymbolKey, ownerSymbolInstanceId: result.ownerSymbolInstanceId,
      ownerSource: 'registry_repair', ownerProof: { symbolInstanceId: result.ownerSymbolInstanceId, basis: 'lines' },
    }),
  });
  assert.equal(finalized.kind, 'ok');
  const { record } = evalCapture;
  record.structuralGraph = extractStructuralGraphCapture({
    ownerInstanceIds: collectTargetOwnerInstanceIdsForEval({
      stage1Scored: record.stage1.postFilterScored, postPolicyScored: outcome.scored,
      resolvedOwnersByCandidateId: record.resolvedOwnersByCandidateId,
    }),
    registry,
  });
  const hits = finalized.envelope.results.map((raw, index) => normalizeHit({ rank: index + 1, raw }, modules.classifyPathCategory));
  const disclosed = hits.map(({ rank, path, symbol, granularity }) => ({ rank, path, symbol, granularity }));
  return {
    record: JSON.parse(JSON.stringify(record)),
    row: { id: queryCase.id, query, publicationId: 'p1', failed: false,
      rerankApplied: outcome.rerankerApplied, orderAuthority: outcome.orderAuthority,
      top3: disclosed.slice(0, 3), disclosed, score: scoreQuery(queryCase, hits) },
    modules,
  };
}

const queryCase = {
  id: 'q1', query: 'where are bearer tokens validated', tags: ['ts'],
  acceptable: [{ pathRegex: '^src/service1[.]ts$', symbolRegex: '^rotateSessionToken$' }],
};

test('production capture replays provider policy, owner repair and full disclosure', async () => {
  const { record, row, modules } = await makeCapturedFixture({ queryCase });
  assert.equal(row.rerankApplied, true, JSON.stringify({ adaptive: record.adaptive, provider: record.rawProvider }));
  const replay = replayCapturedRecord(record, modules);
  assert.equal(replay.postBlend.mode, 'confidence_rrf');
  assert.equal(replay.top3[0].symbol, 'rotateSessionToken');
  assert.equal(replay.disclosed.length, 5);
  const parity = verifyQueryParity({ record, replay, expectedRow: row, queryCase, modules });
  assert.equal(parity.passed, true, parity.discrepancies.join('; '));
});

test('unreranked policy is rebuilt from stage 1 and independent of the captured policy output', async () => {
  const { record, row, modules } = await makeCapturedFixture({ queryCase, skip: true });
  assert.equal(row.rerankApplied, false);
  const forced = await makeCapturedFixture({ queryCase, forceRerank: 'full24' });
  const queries = [];
  const analyzed = analyzeCaptureAndScore({
    record, queryCase, repo: 'demo', expectedRow: row, modules, forcedRecords: [forced.record],
    lateonAnalyzer: { analyzePacket: () => ({}), analyzeQuery: (query) => { queries.push(query); return {}; } },
    ettinAnalyzer: { analyzePacket: (query) => { queries.push(query); return {}; } },
  });
  assert.equal(analyzed.parity.passed, true, analyzed.parity.discrepancies.join('; '));
  assert.equal(analyzed.counterfactuals[0].tokenizerSurvival.packetCount, 5);
  assert.ok(queries.length > 1);
  assert.ok(queries.every((q) => q === forced.record.request.rerankQuery && q !== queryCase.query));

  record.postPolicy.finalPolicyOrder.reverse();
  const replay = replayCapturedRecord(record, modules);
  assert.deepEqual(replay.top3, row.top3);
  const parity = verifyQueryParity({ record, replay, expectedRow: row, queryCase, modules });
  assert.deepEqual(parity.discrepancies, ['postPolicy.finalPolicyOrder missing or divergent']);
});

test('strict CLI requires a complete bijection and full ordered parity', async (t) => {
  const fixture = await makeCapturedFixture({ queryCase });
  const skipped = await makeCapturedFixture({ queryCase, skip: true });
  const forcedAdaptive = await makeCapturedFixture({ queryCase, forceRerank: 'adaptive' });
  const forcedFull24 = await makeCapturedFixture({ queryCase, forceRerank: 'full24' });
  const useSkipped = (f, captures) => {
    f.record = skipped.record;
    f.rows = [skipped.row];
    f.forced = captures;
    f.casesInManifest[0].forcedAdaptiveFile = 'forced-adaptive/capture.json';
    f.casesInManifest[0].forcedFull24File = 'forced-full24/capture.json';
  };
  const scenarios = [
    ['complete manifest replay', () => {}, 0, 'coveragePassed'],
    ['complete skipped case with both forced captures', (f) => useSkipped(f, [forcedAdaptive, forcedFull24]), 0, 'coveragePassed'],
    ['missing forced capture', (f) => useSkipped(f, [forcedAdaptive]), 1, 'missingCaptures'],
    ['complete manifest-free replay', (f) => { f.legacy = true; }, 0, 'coveragePassed'],
    ['empty directory', (f) => { f.noCapture = true; f.noManifest = true; }, 1, 'missingCaptures'],
    ['no cases', (f) => { f.cases = []; }, 1, 'expectedCases'],
    ['missing results argument', (f) => { f.noResults = true; }, 1, 'resultsOmitted'],
    ['empty results file', (f) => { f.emptyResultsFile = true; }, 1, 'inputErrors'],
    ['missing capture', (f) => { f.noCapture = true; }, 1, 'missingCaptures'],
    ['missing result row', (f) => { f.rows = []; }, 1, 'missingResults'],
    ['extra result row', (f) => { f.rows.push({ ...f.rows[0], id: 'extra' }); }, 1, 'extraResults'],
    ['duplicate result row', (f) => { f.rows.push(f.rows[0]); }, 1, 'duplicateResults'],
    ['failed expected row', (f) => { f.rows[0].failed = true; }, 1, 'failedExpectedRows'],
    ['wrong publication', (f) => { f.rows[0].publicationId = 'other'; }, 1, 'publicationMismatches'],
    ['duplicate capture binding', (f) => { f.casesInManifest.push(f.casesInManifest[0]); }, 1, 'duplicateCaptures'],
    ['duplicate legacy capture', (f) => { f.legacy = true; f.extra = { ...f.record }; }, 1, 'duplicateCaptures'],
    ['extra capture', (f) => { f.extra = { ...f.record, requestId: 'other' }; }, 1, 'extraCaptures'],
    ['unmatched legacy query', (f) => { f.legacy = true; f.record.request.query = 'unmatched'; }, 1, 'missingCaptures'],
    ['missing stage', (f) => { delete f.record.postDefinitionFusion; }, 1, 'parityFailures'],
    ['unavailable tokenizer for captured packets', (f) => { f.noTokenizer = true; }, 1, 'parityFailures'],
    ['missing ordered disclosure oracle', (f) => { delete f.rows[0].disclosed; }, 1, 'resultBindingMismatches'],
    ['divergent disclosed preview', (f) => { f.record.disclosed.results[0].previewSha256 = 'wrong'; }, 1, 'parityFailures'],
    ['divergent disclosed order beyond top-three', (f) => {
      const results = f.record.disclosed.results;
      [results[3], results[4]] = [results[4], results[3]];
    }, 1, 'parityFailures'],
  ];
  for (const [name, mutate, exit, check] of scenarios) {
    await t.test(name, () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-replay-strict-'));
      try {
        const f = {
          record: structuredClone(fixture.record), rows: [structuredClone(fixture.row)], cases: [queryCase],
          casesInManifest: [{ id: queryCase.id, query: queryCase.query, liveCaptureFile: 'live/capture.json' }],
        };
        mutate(f);
        const captureDir = path.join(root, 'capture');
        const live = path.join(captureDir, 'live');
        fs.mkdirSync(live, { recursive: true });
        const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value));
        if (!f.legacy && !f.noManifest) write(path.join(captureDir, 'capture-manifest.json'), {
          armId: 'offline-lateon', repoName: 'demo', publicationId: 'p1', cases: f.casesInManifest,
        });
        if (!f.noCapture) write(path.join(live, 'capture.json'), f.record);
        if (f.extra) write(path.join(live, 'extra.json'), f.extra);
        for (const { record } of f.forced ?? []) {
          const forcedDir = path.join(captureDir, `forced-${record.forceRerank}`);
          fs.mkdirSync(forcedDir, { recursive: true });
          write(path.join(forcedDir, 'capture.json'), record);
        }
        const cases = path.join(root, 'cases.json');
        const results = path.join(root, 'results.json');
        const out = path.join(root, 'out');
        write(cases, { repos: [{ name: 'demo', path: '/tmp/repo', queries: f.cases }] });
        if (f.emptyResultsFile) fs.writeFileSync(results, '');
        else write(results, { arms: { 'offline-lateon': { repos: { demo: { queries: f.rows } } } } });
        const args = [path.join(HERE, 'replay.mjs'), '--strict', '--capture-dir', captureDir, '--cases', cases, '--out-dir', out];
        if (!f.noResults) args.push('--results', results);
        const tokenizer = path.join(root, 'tokenizer');
        if (!f.noTokenizer) buildMinimalWordPieceTokenizerFiles(tokenizer);
        args.push('--lateon-model-dir', tokenizer);
        const proc = spawnSync(process.execPath, args, { encoding: 'utf8' });
        assert.equal(proc.status, exit, proc.stdout + proc.stderr);
        const summary = JSON.parse(fs.readFileSync(path.join(out, 'attribution.json'), 'utf8'));
        if (check === 'expectedCases') assert.equal(summary.expectedCases, 0);
        else if (Array.isArray(summary[check])) assert.ok(summary[check].length > 0);
        else assert.equal(summary[check], true);
        if (exit === 0) assert.equal(summary.parityPassed, 1);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    });
  }
});
