// node --test evals/score.test.mjs
//
// Three things this file exists to pin down, because each one can silently pass while
// being wrong:
//
//   1. STRICT and LENIENT must actually diverge on a path-only query. If they ever agree
//      everywhere, one of them is not doing its job and every strict number in a writeup
//      is a lenient number wearing a strict label.
//   2. An unresolved target must be a non-zero exit that NAMES the query. A silent zero
//      is the failure mode harness-logger.mjs:346 documents, and it is the reason the
//      guard exists.
//   3. The regression list must name every regressed query with baseline rank, current
//      rank, and a reason. A count without names is not actionable.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { resolveJudge, ranksUnder, aggregate, legacyAggregate } from './score.mjs';
import { scoreQuery } from './real-repo-quality/score.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// Compact fixtures preserve recorded target sets, admission, final ranks, and hits
// from 84bfedc0; original raw runs are retained on the recovery branch.
const RQ = path.join(HERE, 'fixtures', 'search-quality');
const V1 = path.join(RQ, 'judge-v1.json');
const V2 = path.join(HERE, 'judges', 'judge-v2.json');

const judgeV1 = JSON.parse(fs.readFileSync(V1, 'utf8'));
const judgeV2 = JSON.parse(fs.readFileSync(V2, 'utf8'));

const asMap = recs => new Map(recs.map(r => [r.query_id, r]));
const readLog = name => asMap(JSON.parse(fs.readFileSync(path.join(RQ, name, 'harness-log.json'), 'utf8')));
const readHits = name => {
    const raw = JSON.parse(fs.readFileSync(path.join(RQ, name, 'result.json'), 'utf8'));
    const out = new Map();
    for (const repo of raw.repos ?? []) for (const q of repo.queries ?? []) out.set(q.id, (q.hits ?? []).slice().sort((a, b) => a.rank - b.rank));
    return out;
};
const run = argv => {
    try {
        return { code: 0, out: execFileSync(process.execPath, [path.join(HERE, 'score.mjs'), ...argv], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) };
    } catch (e) {
        return { code: e.status, out: `${e.stdout ?? ''}${e.stderr ?? ''}` };
    }
};

// ---------------------------------------------------------------- 1. strict vs lenient

test('STRICT and LENIENT diverge on the path-only query p5_rewritten', () => {
    const log = readLog('baseline');
    const hits = readHits('baseline');

    const q = judgeV2.queries.p5_rewritten;
    assert.ok(q.entries.some(e => e.granularity === 'path'), 'p5_rewritten must have a path-level entry for this test to mean anything');
    assert.ok(!q.entries.some(e => e.granularity === 'symbol'), 'p5_rewritten is the path-only case: adding a symbol entry would stop testing the divergence');

    const strict = ranksUnder(judgeV2, log, { mode: 'strict', hits, scoreQuery });
    const lenient = ranksUnder(judgeV2, log, { mode: 'lenient', hits, scoreQuery });

    // Lenient admits the whole-file result on the path-level entry; strict has no
    // symbol-level entry to match, so it scores nothing.
    assert.equal(lenient.get('p5_rewritten').rank, 4, 'lenient should score the rank-4 whole-file result on predicate_pushdown/');
    assert.equal(strict.get('p5_rewritten').rank, null, 'strict has no symbol-level entry, so it must not score');

    const aggStrict = aggregate([...log.values()], strict, judgeV2);
    const aggLenient = aggregate([...log.values()], lenient, judgeV2);
    assert.notEqual(aggStrict.all.hit5, aggLenient.all.hit5, 'the two modes must produce different Hit@5 columns');
    assert.ok(aggLenient.all.counts.h5 > aggStrict.all.counts.h5, 'lenient can only be >= strict; it admits a superset of entries');
});

test('under a chunk-level judge strict and lenient are the same number by construction', () => {
    const log = readLog('baseline');
    const a = ranksUnder(judgeV1, log, { mode: 'strict' });
    const b = ranksUnder(judgeV1, log, { mode: 'lenient' });
    for (const [id, ra] of a) assert.deepEqual(ra.rank, b.get(id).rank, `${id} must not differ under a granularity-free judge`);
});

// ---------------------------------------------------------------- 2. fail on unresolved

test('the CLI exits non-zero and names the query when targets do not resolve', () => {
    // unresolved was scored against cases.json: 26 of its 28 ids are absent
    // from every committed judge.
    const r = run(['--log', path.join(RQ, 'unresolved', 'harness-log.json'), '--judge', V1, '--strict']);
    assert.equal(r.code, 1, 'must exit 1, not 0 and not a crash');
    assert.match(r.out, /FAIL: 26 target\(s\) failed to resolve under judge v1/);
    assert.match(r.out, /^\s+p9: not present in judge$/m);
    assert.match(r.out, /^\s+f10: not present in judge$/m);
    // A failure must still print the judge hash, or the failure is unattributable.
    assert.match(r.out, /judge sha256\s+[0-9a-f]{64}/);
    // And it must not print an aggregate table it cannot stand behind.
    assert.doesNotMatch(r.out, /^\| all \|/m);
});

// ---------------------------------------------------------------- 3. regression list

test('the Baseline vs Condition A diff names all 5 known regressions on the committed logs', () => {
    const r = run([
        '--log', path.join(RQ, 'expanded', 'harness-log.json'),
        '--judge', V1, '--strict',
        '--baseline', path.join(RQ, 'baseline', 'harness-log.json'),
    ]);
    assert.equal(r.code, 0);
    assert.match(r.out, /REGRESSIONS \(5\):/);
    for (const id of ['r8', 'r5_rewritten', 'fresh_r6', 'fresh_p2', 'f10_rewritten']) {
        assert.match(r.out, new RegExp(`^  ${id}: baseline rank \\d+ -> current rank`, 'm'), `${id} must be named with both ranks`);
    }
    assert.match(r.out, /r8: baseline rank 6 -> current rank absent; dropped out of the top 10 \(baseline rank 6\)/);
    assert.match(r.out, /fresh_p2: baseline rank 1 -> current rank 8; rank worsened by 7 \(1 -> 8\), over the threshold of 3/);
});

// ---------------------------------------------------------------- known-good reproduction

test('judge-v1 reproduces the known-good Baseline numbers exactly', () => {
    const log = readLog('baseline');
    const ranks = ranksUnder(judgeV1, log, { mode: 'strict' });
    const a = aggregate([...log.values()], ranks, judgeV1);
    assert.equal(a.all.hit1, '5/46');
    assert.equal(a.all.hit5, '11/46');
    assert.equal(a.all.hit10, '16/46');
    assert.equal(a.all.mrr, 0.168);
    assert.equal(a.gap.pool80, '2/23');
    assert.equal(a.control.pool80, '23/23');
    assert.equal(a.all.unanswerable, 5, 'the 5 zero-target v1 entries are reported, not absorbed');
});

test('judge-v1 reproduces the known-good Condition A numbers exactly', () => {
    const log = readLog('expanded');
    const ranks = ranksUnder(judgeV1, log, { mode: 'strict' });
    const a = aggregate([...log.values()], ranks, judgeV1);
    assert.equal(a.all.hit1, '6/46');
    assert.equal(a.all.hit5, '12/46');
    assert.equal(a.all.hit10, '17/46');
    assert.equal(a.all.mrr, 0.187);
    assert.equal(a.gap.pool80, '13/23');
    assert.equal(a.control.pool80, '23/23');
});

test('the v2 judge binds to every one of its 46 queries with no unresolvable query', () => {
    const log = readLog('baseline');
    const { unresolved, unanswerable } = resolveJudge(judgeV2, log);
    assert.deepEqual(unresolved, []);
    // fresh_f6 left this list at C4: its pathRegex was a filename-case error
    // (^docs/source/(WhitePaper|FlatBuffers)\.md$), corrected to the regex the
    // blind adjudicator itself proposed. See v2-adjudication.md "Post-adjudication
    // path repairs (C4)". 40 answerable / 6 unanswerable.
    assert.equal(unanswerable.length, 6);
    assert.deepEqual(unanswerable.map(u => u.query_id).sort(), ['f1_rewritten', 'fresh_p1', 'fresh_p4', 'fresh_p5', 'fresh_p6', 'fresh_r5']);
});

test('a C4 repaired pathRegex matches its repaired path and not the path it replaced', () => {
    // The point of a path repair is that the old string resolved to nothing. If
    // this regresses, the entry is unsatisfiable again and the query is silently
    // unanswerable without being flagged.
    const repaired = [
        { id: 'fresh_f6', pathRegex: '^docs/source/white_paper\\.md$', good: 'docs/source/white_paper.md', bad: ['docs/source/WhitePaper.md', 'docs/source/FlatBuffers.md'] },
        { id: 'fresh_f3', pathRegex: '^java/src/main/java/com/google/flatbuffers/FlexBuffers\\.java$', good: 'java/src/main/java/com/google/flatbuffers/FlexBuffers.java', bad: ['java/com/google/flatbuffers/FlexBuffers.java'] },
    ];
    for (const r of repaired) {
        const rx = new RegExp(r.pathRegex);
        assert.ok(rx.test(r.good), `${r.id}: ${r.pathRegex} must match ${r.good}`);
        for (const b of r.bad) assert.equal(rx.test(b), false, `${r.id}: ${r.pathRegex} must not match the path it replaced (${b})`);
        const entry = judgeV2.queries[r.id].entries.find(e => e.pathRegex === r.pathRegex);
        assert.ok(entry, `${r.id} must actually carry the repaired pathRegex`);
        assert.equal(entry.adjudicatedVerdict, 'yes');
    }
});

// ---------------------------------------------------------------- 4. full scorecard + legacy separation

test('answerable-only denominators drop the unanswerable queries and keep the numerators', () => {
    const judge = {
        granularity: 'chunk',
        queries: {
            a: { cohort: 'gap' },
            b: { cohort: 'gap', unanswerable: true },
            c: { cohort: 'gap' },
            d: { cohort: 'control', unanswerable: true },
            e: { cohort: 'control' },
        },
    };
    const rec = (qid, rank) => ({ query_id: qid, fusion: { in_top80: true, in_rerank_window: true }, final: { final_rank: rank } });
    const records = [rec('a', 1), rec('b', 4), rec('c', 2), rec('d', 3), rec('e', null)];
    const ranks = new Map([['a', { rank: 1 }], ['b', { rank: 4 }], ['c', { rank: 2 }], ['d', { rank: 3 }], ['e', { rank: null }]]);
    const agg = aggregate(records, ranks, judge);

    // Full denominator: everything counts, which is what reproduces history.
    assert.equal(agg.all.n, 5);
    assert.equal(agg.all.unanswerable, 2);
    assert.equal(agg.all.hit1, '1/5');

    // Answerable-only: n falls by the two unanswerable queries. b (rank 4) and
    // d (rank 3) leave the denominator without contributing a numerator here, so
    // Hit@1 over 3 is 1/3 -- this is a DIFFERENT measurement, not a better one.
    assert.equal(agg.answerable.all.n, 3);
    assert.equal(agg.answerable.all.dropped, 2);
    assert.equal(agg.answerable.all.hit1, '1/3');
    assert.equal(agg.answerable.all.mrr, 0.5, '(1/1 + 1/2) / 3');

    // gap lost one unanswerable, control lost one.
    assert.equal(agg.answerable.gap.n, 2);
    assert.equal(agg.answerable.gap.dropped, 1);
    assert.equal(agg.answerable.control.n, 1);
    assert.equal(agg.answerable.control.dropped, 1);
});

test('legacyAggregate reads only final.final_rank and can disagree with the new scorer', () => {
    // The whole point of separating the blocks: the same log can yield different
    // numbers depending on which oracle is applied, and neither is wrong.
    const judge = { granularity: 'chunk', queries: { a: { cohort: 'gap' }, b: { cohort: 'gap' } } };
    const records = [
        { query_id: 'a', fusion: {}, final: { final_rank: 1 } },
        { query_id: 'b', fusion: {}, final: { final_rank: null } },
    ];
    const leg = legacyAggregate(records, judge);
    assert.equal(leg.all.hit1, '1/2');
    assert.equal(leg.all.recorded, 1, 'only one query carried a final_rank');

    // The new scorer resolves targets instead, and finds b at rank 3.
    const ranks = new Map([['a', { rank: 1 }], ['b', { rank: 3 }]]);
    const agg = aggregate(records, ranks, judge);
    assert.equal(agg.all.hit1, '1/2');
    assert.equal(agg.all.hit10, '2/2', 'the new scorer resolves b; the legacy field recorded null for it');

    // legacyAggregate must ignore anything that is not final_rank.
    assert.equal(legacyAggregate([{ query_id: 'a', fusion: {}, final: {} }], judge).all.recorded, 0);
    assert.equal(legacyAggregate([{ query_id: 'a', fusion: {}, strictRank: 1 }], judge).all.recorded, 0);
});

// ---------------------------------------------------------------- 5. corrected denominators (D14)

test('answerableCorrected honors the unanswerableQueries map without touching the flag logic', () => {
    // A query the map lists but the flag misses stays in `answerable` (n=40
    // as-run behaviour) and leaves only in `answerableCorrected` (n=39). The
    // numerators must be identical: only denominators move.
    const judge = {
        granularity: 'chunk',
        unanswerableQueries: { b: { reason: 'map-listed without a flag' } },
        queries: {
            a: { cohort: 'gap' },
            b: { cohort: 'gap' },
            c: { cohort: 'gap' },
            d: { cohort: 'control', unanswerable: true },
            e: { cohort: 'control' },
        },
    };
    // b mirrors fresh_f6 in the frozen judge-v2: map-listed, flag missing, and
    // never retrieved (rank null, outside the pool), so it contributes no
    // numerator anywhere.
    const rec = (qid, rank, inPool = true) => ({ query_id: qid, fusion: { in_top80: inPool, in_rerank_window: inPool }, final: { final_rank: rank } });
    const records = [rec('a', 1), rec('b', null, false), rec('c', 2), rec('d', 3), rec('e', null)];
    const ranks = new Map([['a', { rank: 1 }], ['b', { rank: null }], ['c', { rank: 2 }], ['d', { rank: 3 }], ['e', { rank: null }]]);
    const agg = aggregate(records, ranks, judge);

    // The flag-based table is unchanged by the map: b still counts there.
    assert.equal(agg.answerable.all.n, 4);
    assert.equal(agg.answerable.all.hit1, '1/4');

    // The corrected table drops b as well. Every numerator count is unchanged;
    // only the denominator moves (4 -> 3). MRR is a mean, so its value moves
    // (0.375 -> 0.5) while its numerator, the reciprocal sum 1.5, does not.
    assert.equal(agg.answerableCorrected.all.n, 3);
    assert.equal(agg.answerableCorrected.all.dropped, 2);
    assert.equal(agg.answerableCorrected.all.hit1, '1/3');
    assert.equal(agg.answerableCorrected.all.mrr, 0.5);
    for (const k of ['h1', 'h5', 'h10', 'r64', 'r80']) {
        assert.equal(agg.answerableCorrected.all.counts[k], agg.answerable.all.counts[k], `numerator ${k} must not move`);
    }
    assert.equal(agg.answerableCorrected.gap.n, 2);
    assert.equal(agg.answerableCorrected.control.n, 1);
});

test('on the committed c0 log the corrected table is n=39 with identical numerators', () => {
    // judge-v2 is frozen: fresh_f6 is map-listed without a flag, so the flag
    // table reads n=40 and the corrected table n=39. If the judge file is ever
    // reconciled, this test names the query that must move tables.
    const log = readLog('denominators');
    const hits = readHits('denominators');
    const ranks = ranksUnder(judgeV2, log, { mode: 'lenient', hits, scoreQuery });
    const agg = aggregate([...log.values()], ranks, judgeV2);

    assert.equal(agg.answerable.all.n, 40);
    assert.equal(agg.answerableCorrected.all.n, 39);
    assert.equal(agg.answerableCorrected.all.dropped, agg.answerable.all.dropped + 1);
    for (const k of ['h1', 'h5', 'h10', 'r64', 'r80']) {
        assert.equal(agg.answerableCorrected.all.counts[k], agg.answerable.all.counts[k], `numerator ${k} must not move`);
    }
    assert.equal(agg.answerableCorrected.gap.n, 17);
    assert.equal(agg.answerableCorrected.control.n, 22);
    assert.ok(Object.hasOwn(judgeV2.unanswerableQueries, 'fresh_f6'), 'fresh_f6 must still be map-listed in the untouched judge file');
    assert.notEqual(judgeV2.queries.fresh_f6.unanswerable, true, 'fresh_f6 must still lack the flag in the untouched judge file');
});
