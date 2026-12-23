import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import {
    buildFusedPoolEntries,
    buildQueryHarnessRecord,
    computeCohortAggregates,
    computeSummaryReport,
    generateHarnessSummaryMarkdown,
    isDistractorPath,
    resolveRepoTargetChunkIds,
    setDistractorPathClassifier,
    sha256String,
} from './harness-logger.mjs';

// The harness must classify non-production paths exactly as production does, so
// it never keeps its own copy. This test injects the production predicate the
// same way run.mjs does, from the built dist.
const distUrl = new URL('../../packages/mcp/dist/core/search-non-production-path.js', import.meta.url);
const { isNonProductionDistractor: productionClassifier } = await import(distUrl.href);
setDistractorPathClassifier(productionClassifier);

const PROVENANCE = {
    gitSha: 'a'.repeat(40),
    dirtyTreeHash: sha256String('diff --git a/x b/x\n'),
    dirtyTreeUntrackedPaths: [],
    resolvedFlags: {
        compound_join: true,
        path_demotion: true,
        dealias: false,
        focus_cue_wide: false,
        prf: false,
        rerank_blend: true,
    },
    reservation: { enabled: true, cap: 55 },
    altTermsCap: 4,
    judgeFileSha256: sha256String('{"cases":[]}'),
    altTermsFileSha256: sha256String('{"r1":{"alt_terms":["destroy"]}}'),
    altTermsModel: 'claude-sonnet',
};

const QUERY = {
    id: 'r1',
    query: 'where does react run the cleanup function',
    acceptable: [{ pathRegex: 'ReactFiberCommitWork', symbolRegex: 'commitHook', evidence: 'x:10' }],
};

/** A response whose expanded pass ran and emitted terms. */
function responseWithExpansion() {
    return {
        hints: {
            debugSearch: {
                semanticExpansion: {
                    expand: true,
                    attempted: true,
                    reason: 'caller_alt_terms',
                    termsEmitted: ['destroy', 'unmount', 'teardown', 'dispose'],
                    termsDropped: ['release', 'free'],
                },
                candidateSurvival: {
                    stages: [
                        {
                            stage: 'mcp_fusion',
                            candidates: [
                                { candidateId: 'a', relativePath: 'src/a.ts', rank: 1, score: 0.9 },
                                { candidateId: 'b', relativePath: 'src/__tests__/a.test.ts', rank: 2, score: 0.8 },
                            ],
                        },
                    ],
                    // No lexicalRequests: the tracked-lexical debug lane did not run.
                },
                phaseTimingsMs: { semanticSearch: 12, expandedSearch: 7, mcpFusion: 3, rerank: 4 },
            },
        },
    };
}

function build(overrides = {}) {
    return buildQueryHarnessRecord({
        query: QUERY,
        repoName: 'react',
        commit: 'deadbeef',
        response: responseWithExpansion(),
        elapsedMs: 26.4,
        scoreResult: { rank: 1, matched: true },
        targetChunkIds: new Set(),
        flags: PROVENANCE.resolvedFlags,
        workspaceHead: 'a'.repeat(40),
        provenance: PROVENANCE,
        ...overrides,
    });
}

test('the injected production classifier drives distractor share', () => {
    const record = build();
    // The fusion stage holds one production path and one __tests__ path.
    assert.equal(record.lanes.dense_primary.distractorShareTop10, 0);
    // The harness delegates to the production predicate, so these two answers
    // come from packages/mcp, not from this module.
    assert.equal(isDistractorPath('src/a.ts'), false);
    assert.equal(isDistractorPath('src/__tests__/a.test.ts'), true);
});

test('a record built without provenance still reads, with provenance null', () => {
    // Historical harness-log.json files have no provenance field, and the
    // aggregators must keep working over them.
    const record = build({ provenance: null });
    assert.equal(record.provenance, null);
    assert.equal(record.config.altTermsCap, null);
    const records = [record];
    assert.equal(computeCohortAggregates(records).count, 1);
    const markdown = generateHarnessSummaryMarkdown(records, computeSummaryReport(records));
    assert.ok(markdown.includes('# '));
    assert.equal(markdown.includes('## Provenance'), false);
});

test('historical records without a provenance field are still summarized', () => {
    // A record shaped like the pre-A7 output: no provenance, no altTermsCap,
    // no expansionAttempted.
    const historical = {
        query_id: 'r1',
        repo: 'react',
        commit: 'deadbeef',
        query_text: 'q',
        variant: 'original',
        split: 'tune',
        cohort: 'gap',
        token_overlap: 2,
        targets: [],
        config: {
            workspaceHead: 'a'.repeat(40),
            flags: { synonyms: false, compound_join: true, dealias: false, path_demotion: true, prf: false },
        },
        expansion_trace: { termsEmitted: [], expandedQueryString: '' },
        lanes: {
            dense_primary: { targetRank: 3, score: 0.5, distractorShareTop10: 0.1 },
            lexical_primary: { targetRank: null, score: null, distractorShareTop10: 0 },
            dense_expanded: { targetRank: null, score: null, distractorShareTop10: 0 },
            lexical_expanded: { targetRank: null, score: null, distractorShareTop10: 0 },
        },
        fusion: { fused_rank: 3, in_top80: true, in_rerank_window: true },
        final: { final_rank: 3, matchedTarget: true },
        latency: { primaryPassMs: 1, expandedPassMs: 0, fusionMs: 0, rerankMs: 0, totalElapsedMs: 5 },
    };
    const records = [historical];
    const report = computeSummaryReport(records, null);
    assert.equal(report.aggregates.cohorts.all.count, 1);
    assert.equal(report.aggregates.cohorts.all.counts.fused80, 1);
    assert.equal(report.aggregates.cohorts.all.hit5, 1);
    const markdown = generateHarnessSummaryMarkdown(records, report);
    assert.ok(markdown.includes('r1'));
    // The historical record has no provenance, so no provenance section.
    assert.equal(markdown.includes('## Provenance'), false);
});

// ---------------------------------------------------------------------------
// Target resolution.
//
// The distinction these tests pin down is between a query that cannot be
// answered against this index (the judge's acceptable entries match nothing)
// and an infrastructure failure (the index cannot be read at all). The first is
// a property of the judge and must not destroy every other query's result; the
// second means the run's numbers are meaningless and must still abort.
// ---------------------------------------------------------------------------

const { NativeVectorDatabase } = await import(pathToFileURL(
    path.resolve('packages/core/dist/native.js'),
).href);

const REPO_DIR = '/tmp/satori-harness-test-repo';

/**
 * A published index holding two chunks for REPO_DIR: one whose symbol label the
 * `fresh_r1` judge target names, and one it does not.
 */
async function makeIndexWithRows() {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-harness-index-'));
    const db = new NativeVectorDatabase({ databasePath: path.join(stateRoot, 'vector', 'native') });
    await db.createHybridCollection('chunks', 2);
    await db.writeDocuments('chunks', [
        {
            id: 'chunk-a',
            relativePath: 'src/found.ts',
            startLine: 1,
            endLine: 40,
            metadata: { codebasePath: REPO_DIR, symbolLabel: 'function foundSymbol' },
        },
        {
            id: 'chunk-b',
            relativePath: 'src/other.ts',
            startLine: 1,
            endLine: 40,
            metadata: { codebasePath: REPO_DIR, symbolLabel: 'function otherSymbol' },
        },
    ].map(row => ({
        document: { ...row, vector: [1, 0], content: '', fileExtension: '.ts' }, projections: { lexicalText: '' },
    })));
    await db.close();
    return stateRoot;
}

function captureWarnings(fn) {
    const original = console.warn;
    const lines = [];
    console.warn = (...args) => { lines.push(args.join(' ')); };
    return fn().finally(() => { console.warn = original; }).then(
        value => ({ value, warnings: lines }),
        error => ({ error, warnings: lines }),
    );
}

test('a judge target that matches zero rows is unanswerable, not fatal', async (t) => {
    const stateRoot = await makeIndexWithRows();
    t.after(() => fs.rmSync(stateRoot, { recursive: true, force: true }));

    const queries = [
        {
            id: 'fresh_r1',
            acceptable: [{ pathRegex: 'src/found\\.ts$', symbolRegex: 'foundSymbol' }],
        },
        {
            // Acceptable path is well-formed but matches no indexed row.
            id: 'fresh_r5',
            acceptable: [{ pathRegex: 'src/ReactFiberCommitWork\\.new\\.js$', symbolRegex: 'commitHookEffectListUnmount' }],
        },
    ];

    const { value: targetMap, error, warnings } = await captureWarnings(
        () => resolveRepoTargetChunkIds(stateRoot, REPO_DIR, queries),
    );
    assert.equal(error, undefined, 'a zero-chunk target must not abort the run');

    // Both queries are still present: the answerable one resolved, the
    // unanswerable one is recorded with an empty target set.
    assert.deepEqual([...targetMap.keys()].sort(), ['fresh_r1', 'fresh_r5']);
    assert.deepEqual([...targetMap.get('fresh_r1')], ['chunk-a']);
    assert.equal(targetMap.get('fresh_r5').size, 0);

    // The failure is reported loudly, naming the query, so it cannot pass unnoticed.
    const warned = warnings.filter(l => l.includes('[harness] WARNING:'));
    assert.equal(warned.length, 1, `expected exactly one warning, got ${JSON.stringify(warnings)}`);
    assert.ok(warned[0].includes('fresh_r5'), 'the warning must name the unanswerable query');
    assert.ok(!warned[0].includes('fresh_r1 '), 'the answerable query must not be named as unanswerable');
});

test('target resolution still fails hard when the index cannot be read', async (t) => {
    // A file where the database directory belongs: the run's numbers would be
    // meaningless, so this must still abort rather than report every query a miss.
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-harness-broken-'));
    t.after(() => fs.rmSync(stateRoot, { recursive: true, force: true }));
    fs.mkdirSync(path.join(stateRoot, 'vector'), { recursive: true });
    fs.writeFileSync(path.join(stateRoot, 'vector', 'native'), 'not a database');

    await assert.rejects(
        () => resolveRepoTargetChunkIds(stateRoot, REPO_DIR, [{ id: 'q1', acceptable: [] }]),
        /harness target resolution failed: cannot open the vector index/,
    );
});

test('target resolution still fails hard when no index table covers the repo', async (t) => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-harness-empty-'));
    t.after(() => fs.rmSync(stateRoot, { recursive: true, force: true }));
    fs.mkdirSync(path.join(stateRoot, 'vector', 'native'), { recursive: true });

    await assert.rejects(
        () => resolveRepoTargetChunkIds(stateRoot, REPO_DIR, [{ id: 'q1', acceptable: [] }]),
        /no published index table for/,
    );
});

/** A full debug response with fusion, per-pass, grouped, and rerank stages. */
function responseWithFusedPool() {
    const fusion = [
        { candidateId: 'c1', relativePath: 'src/a.ts', startLine: 1, endLine: 10, rank: 1, score: 0.9 },
        { candidateId: 'c2', relativePath: 'src/b.ts', startLine: 20, endLine: 30, rank: 2, score: 0.8 },
        { candidateId: 'c3', relativePath: 'src/c.ts', startLine: 5, endLine: 9, rank: 3, score: 0.7 },
    ];
    return {
        hints: {
            debugSearch: {
                candidateSurvival: {
                    stages: [
                        {
                            stage: 'mcp_pass', passId: 'attempt:1/primary',
                            candidates: [fusion[0], fusion[2]].map(c => ({ ...c })),
                        },
                        {
                            stage: 'mcp_pass', passId: 'attempt:1/expanded',
                            candidates: [fusion[1], fusion[2]].map(c => ({ ...c })),
                        },
                        { stage: 'mcp_fusion', passId: 'attempt:1', candidates: fusion.map(c => ({ ...c })) },
                        {
                            stage: 'grouped',
                            candidates: [
                                { candidateId: 'c1', relativePath: 'src/a.ts', startLine: 1, endLine: 10, rank: 1, groupReplay: { displayLabel: 'function alfa()' } },
                                { candidateId: 'c2', relativePath: 'src/b.ts', startLine: 20, endLine: 30, rank: 2, groupReplay: { displayLabel: 'file src/b.ts:1' } },
                                { candidateId: 'c3', relativePath: 'src/c.ts', startLine: 5, endLine: 9, rank: 3 },
                            ],
                        },
                        {
                            stage: 'reranker_input',
                            candidates: [fusion[0], fusion[1]].map(c => ({ ...c })),
                        },
                    ],
                },
            },
        },
    };
}

test('the fused pool does not borrow a symbol from a regrouped owner and span', () => {
    const relativePath = 'packages/react-reconciler/src/ReactFiberHooks.js';
    const candidate = {
        candidateId: 'chunk_147219204377335a',
        ownerId: JSON.stringify(['symbol', relativePath, 'syminst_b602137bfb6c3743fe9874cb9aff1673']),
        relativePath, startLine: 2769, endLine: 2781, rank: 15, score: 0.9,
    };
    const response = {
        hints: { debugSearch: { candidateSurvival: { stages: [
            { stage: 'mcp_pass', passId: 'attempt:1/primary', candidates: [{ ...candidate }] },
            { stage: 'mcp_fusion', candidates: [{ ...candidate }] },
            { stage: 'grouped', candidates: [{
                ...candidate,
                ownerId: JSON.stringify(['symbol', relativePath, 'syminst_eba54485f7efd4eb005479038cd40eba']),
                startLine: 456, endLine: 503,
                groupReplay: { displayLabel: 'function areHookInputsEqual' },
            }] },
            { stage: 'reranker_input', candidates: [{ ...candidate }] },
        ] } } },
    };

    assert.deepEqual(buildFusedPoolEntries(response, 'r3'), [{
        rank: 15,
        key: `${relativePath}||2769-2781`,
        path: relativePath,
        symbol: '',
        span: '2769-2781',
        retrievalPasses: ['primary'],
        fusedScore: 0.9,
        in_rerank_window: true,
    }]);
});

test('the fused pool requires the same owner even when candidate and span match', () => {
    const response = responseWithFusedPool();
    const stages = response.hints.debugSearch.candidateSurvival.stages;
    const fusion = stages.find(s => s.stage === 'mcp_fusion').candidates[0];
    const grouped = stages.find(s => s.stage === 'grouped').candidates[0];
    fusion.ownerId = JSON.stringify(['symbol', fusion.relativePath, 'owner-original']);
    grouped.ownerId = fusion.ownerId;
    const matching = buildFusedPoolEntries(response, 'q1');
    assert.equal(matching[0].symbol, 'function alfa()');

    grouped.ownerId = JSON.stringify(['symbol', fusion.relativePath, 'owner-later']);

    assert.deepEqual(buildFusedPoolEntries(response, 'q1'), [
        { ...matching[0], key: 'src/a.ts||1-10', symbol: '' },
        ...matching.slice(1),
    ]);
});

test('the fused pool fails loudly when the fusion stage is absent', () => {
    assert.throws(
        () => buildFusedPoolEntries({ hints: { debugSearch: { candidateSurvival: { stages: [] } } } }, 'q9'),
        /fused pool unavailable for q9: mcp_fusion stage is absent/,
    );
    assert.throws(
        () => buildFusedPoolEntries({ hints: {} }, 'q9'),
        /fused pool unavailable for q9/,
    );
});

/** A debug response whose fusion target has a known candidateId and rank. */
function responseWithTargetInFusion({ fusedRank = 1, rerankIds = null, fusedId = 'target-1' }) {
    const target = { candidateId: fusedId, relativePath: 'src/ReactFiberCommitWork.js', startLine: 8, endLine: 12, rank: fusedRank, score: 0.9 };
    const stages = [{ stage: 'mcp_fusion', candidates: [{ ...target }] }];
    if (rerankIds !== null) {
        stages.push({
            stage: 'reranker_input',
            // A non-target id must not match via the path/evidence fallback
            // either; otherwise the "omitted" case would still match.
            candidates: rerankIds.map((id, i) => (id === fusedId
                ? { candidateId: id, relativePath: 'src/ReactFiberCommitWork.js', startLine: 8, endLine: 12, rank: i + 1, score: 0.8 }
                : { candidateId: id, relativePath: 'src/unrelated-other.ts', startLine: 100, endLine: 110, rank: i + 1, score: 0.8 })),
        });
    }
    return { hints: { debugSearch: { candidateSurvival: { stages }, phaseTimingsMs: {} } } };
}

test('in_rerank_window measures actual reranker_input admission, never fused rank', () => {
    const ids = new Set(['target-1']);
    const absent = build({ response: responseWithTargetInFusion({ fusedRank: 1, rerankIds: null }), targetChunkIds: ids });
    assert.equal(absent.fusion.fused_rank, 1);
    assert.equal(absent.fusion.in_rerank_window, false);
    const empty = build({ response: responseWithTargetInFusion({ fusedRank: 1, rerankIds: [] }), targetChunkIds: ids });
    assert.equal(empty.fusion.in_rerank_window, false);
    const omitted = build({ response: responseWithTargetInFusion({ fusedRank: 1, rerankIds: ['other-1'] }), targetChunkIds: ids });
    assert.equal(omitted.fusion.in_rerank_window, false);
    const admitted = build({ response: responseWithTargetInFusion({ fusedRank: 1, rerankIds: ['target-1'] }), targetChunkIds: ids });
    assert.equal(admitted.fusion.in_rerank_window, true);
});

test('the record and fused-pool sidecar agree on rerank membership', () => {
    const ids = new Set(['target-1']);
    const cases = [
        { fusedRank: 1, rerankIds: ['other-1'] },
        { fusedRank: 1, rerankIds: ['target-1'] },
        { fusedRank: 70, rerankIds: ['target-1'] },
    ];
    for (const { fusedRank, rerankIds } of cases) {
        const response = responseWithTargetInFusion({ fusedRank, rerankIds });
        const record = build({ response, targetChunkIds: ids });
        const entries = buildFusedPoolEntries(response, 'q1');
        const entry = entries.find(e => e.rank === fusedRank);
        assert.equal(entry.in_rerank_window, record.fusion.in_rerank_window);
    }
});
