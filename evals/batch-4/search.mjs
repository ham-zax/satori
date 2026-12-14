// Gates 3A and 4A. Keep ranking, visible evidence and final agent answers separate.
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadTaskManifest, prepareTasksForRepo } from '../agent-discovery/run-opencode.mjs';
import { scoreEvidenceTrajectory } from '../agent-discovery/ergonomics-scorer.mjs';
import { normalizeHit, scoreQuery } from '../real-repo-quality/score.mjs';
import { settleSync } from '../reranker-benchmark/run.mjs';
import { checkFixture, readJson, withSession } from './session.mjs';

const pins = readJson('revisions.json');
export const cases = new Map();
for (const { name, queries } of [
  ...readJson('../reranker-benchmark/cases.json').repos,
  ...readJson('../real-repo-quality/cases-heldout.json').repos,
  ...readJson('fresh.json'), ...readJson('unseen.json'), ...readJson('unseen-b415.json'),
]) {
  assert.ok(pins[name]);
  cases.set(name, [...(cases.get(name) ?? []), ...queries]);
}
const all = [...cases.values()].flat();
assert.equal(all.length, 177);
assert.equal(new Set(all.map(q => q.id)).size, all.length);

export function summarize(rows) {
  const hits = field => {
    const ranks = rows.map(r => r.score[field]);
    const count = k => ranks.filter(r => r != null && r <= k).length;
    return {
      hit1: count(1), hit3: count(3), hit5: count(5), visible: count(8), hit10: count(10),
      mrr: Number((ranks.reduce((a, r) => a + (r ? 1 / r : 0), 0) / ranks.length).toFixed(4)),
    };
  };
  return {
    n: rows.length, standard: hits('rank'), strict: hits('strictRank'),
    lateonCalls: rows.reduce((a, r) => a + r.rerankerCalls, 0),
    lateonDocs: rows.reduce((a, r) => a + r.rerankerDocs, 0),
  };
}

function checkSearch(json) {
  assert.equal(json.status, 'ok');
  assert.notEqual(json.freshnessDecision?.mode, 'served_previous_generation');
}

async function rank(session, repo, queries) {
  const policy = path.join(path.dirname(session.runtimeEntry), 'core/search-ranking-policy.js');
  const { classifyPathCategory } = await import(pathToFileURL(policy));
  const rows = [];
  for (const q of queries) {
    const { json, text } = await session.call('search_codebase', {
      path: repo, query: q.query, limit: 10, scope: 'runtime', resultMode: 'grouped', debugMode: 'ranking',
    });
    checkSearch(json);
    const hits = json.results.slice(0, 10).map((raw, i) => normalizeHit({ rank: i + 1, raw }, classifyPathCategory));
    const debug = json.hints?.debugSearch;
    rows.push({
      id: q.id, score: scoreQuery(q, hits), bytes: Buffer.byteLength(text),
      top3: hits.slice(0, 3).map(h => h.path + ':' + h.displayLabel),
      rerankerCalls: debug?.providerWork?.rerankerCalls ?? (debug?.rerank?.attempted ? 1 : 0),
      rerankerDocs: debug?.providerWork?.rerankerCandidates ?? debug?.rerank?.candidatesReranked ?? 0,
    });
  }
  return rows;
}

async function evidence(session, repo, task) {
  const tools = [];
  const sessionStartMs = Date.now();
  async function call(tool, input) {
    const { text, json, dispatchedAtMs, visibleAtMs } = await session.call(tool, input);
    tools.push({ index: tools.length + 1, tool, input, output: text, status: 'completed', dispatchedAtMs, visibleAtMs });
    return json;
  }
  const first = await call('search_codebase', { path: repo, query: task.satoriQuery, scope: 'runtime', resultMode: 'grouped' });
  checkSearch(first);
  const next = first.recommendedNextAction;
  const target = (first.results[next?.resultIndex] ?? first.results[0])?.target;
  const second = next && await call(next.tool, next.args);
  const hasGraph = (next?.tool === 'call_graph' || second?.kind === 'symbol_context')
    && (second?.relationships || second?.edges);
  if (!hasGraph && target?.symbolId) {
    await call('call_graph', {
      path: repo, symbolRef: { file: target.file, symbolId: target.symbolId }, direction: 'both', limit: 50,
    });
  }
  const top5 = first.results.slice(0, 5).map(r => r.target.file + ':' + r.displayLabel);
  const row = { id: task.id, top5, calls: tools.length, visibleBytes: tools.reduce((n, t) => n + Buffer.byteLength(t.output), 0) };
  // The overlay paraphrase was only graded for owner rank in the original run.
  if (task.expectedOwner) return { ...row, ownerRank: top5.findIndex(l => l.includes(task.expectedOwner)) + 1 || null };
  const grade = scoreEvidenceTrajectory({
    tools, task: task.evidenceSpec ? undefined : task, evidenceSpec: task.evidenceSpec ?? null,
    repoRoot: repo, fixtureRevision: pins.satori, expectedFixtureRevision: pins.satori, sessionStartMs,
  });
  return { ...row, sufficient: grade.sufficient, delivered: grade.deliveredRequirements.length,
    missing: grade.missingRequirements, callsToSuff: grade.firstSufficientEvidenceCall };
}

async function main([launcher, root, ...names]) {
  assert.ok(launcher && root, 'Usage: node evals/batch-4/search.mjs LAUNCHER|--check REPOS [NAME ...]');
  const selected = names.length ? names : [...cases.keys(), 'satori'];
  assert.equal(new Set(selected).size, selected.length);
  const tasks = [...loadTaskManifest().tasks, ...readJson('evidence.json')];
  assert.equal(tasks.length, 4);
  for (const name of selected) {
    assert.ok(cases.has(name) || name === 'satori', name);
    const repo = path.resolve(root, name);
    checkFixture(repo, pins[name]);
    if (name === 'satori') prepareTasksForRepo(repo, tasks.filter(task => task.expected), { deriveOwnerSpan: true });
  }
  if (launcher === '--check') return console.log('Verified fixtures:', selected.join(', '));
  const rows = [];
  for (const name of selected) {
    const repo = path.resolve(root, name);
    const result = await withSession(launcher, repo, async session => {
      await settleSync(session, repo);
      const report = { name, revision: pins[name], launcherSha256: session.launcherSha256 };
      if (name === 'satori') {
        report.evidence = [];
        for (const task of tasks) report.evidence.push(await evidence(session, repo, task));
      } else {
        report.rows = await rank(session, repo, cases.get(name));
        rows.push(...report.rows);
      }
      return report;
    });
    checkFixture(repo, pins[name]);
    console.log(JSON.stringify(result));
  }
  if (rows.length) console.log(JSON.stringify(summarize(rows)));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main(process.argv.slice(2));
