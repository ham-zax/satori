// Installed Gate 5.4. Exercise cancellation after actual reads, then verify publication turnover.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { withSession, withFixture } from './session.mjs';
import { verifyReindex } from './verify-reindex.mjs';

const revision = '90386b22358f42d774007225649dfd409f0f5d59';
const launcher = process.argv[2];
assert.ok(launcher, 'Usage: node evals/batch-4/graph.mjs /path/to/satori-mcp.js');

function editSeeds(repo) {
  const filesToTouch = [
    ["packages/mcp/src/core/search-exact-fast-path.ts", "export async function runExactRegistryFastPath"],
    ["packages/mcp/src/core/search-request-coordinator.ts", "executeSearchAttempt("],
    ["packages/mcp/src/core/call-graph-evidence-projection.ts", "export function projectCallGraphEvidence"],
    ["packages/mcp/src/core/search-exact-registry-hit.ts", "export function attachHydratedExactSource"],
    ["packages/mcp/src/core/architecture-overview.ts", "const markTruncated ="],
  ];
  for (const [rel, needle] of filesToTouch) {
    const p = path.join(repo, rel);
    const orig = fs.readFileSync(p, "utf8");
    const idx = orig.indexOf(needle);
    assert.ok(idx >= 0, `Needle not found in ${rel}`);
    const lineEnd = orig.indexOf("\n", idx);
    fs.writeFileSync(p, orig.slice(0, lineEnd + 1) + "/* b4d-cancel-seed-edit */\n" + orig.slice(lineEnd + 1));
  }
}

async function observe(session, manifest, name, args, cancel) {
  const monitor = spawn('uv', ['run', '--offline', '--no-project', 'python', '-u',
    path.join(import.meta.dirname, 'observe-reads.py'), manifest], { stdio: ['pipe', 'pipe', 'inherit'] });
  const ended = once(monitor, 'exit');
  const lines = createInterface({ input: monitor.stdout })[Symbol.asyncIterator]();
  async function read(expected) {
    const { value } = await lines.next();
    assert.ok(value?.startsWith(expected + ' '), 'Missing read observation: ' + expected);
    return Number(value.split(' ')[1]);
  }
  const controller = new AbortController();
  let request;
  try {
    const watching = await read('ready');
    request = session.call(name, args, { signal: controller.signal }).then(
      response => ({ response }), error => ({ error }));
    const atThreshold = await read('threshold');
    if (cancel) controller.abort();
    const { response, error } = await request;
    if (cancel) assert.ok(error, 'Request finished before cancellation');
    else if (error) throw error;
    await delay(500);
    monitor.stdin.write('snapshot\n');
    const after = await read('count');
    await delay(300);
    monitor.stdin.end('stop\n');
    const final = await read('count');
    const open = session.pids().flatMap(pid => {
      const dir = '/proc/' + pid + '/fd';
      return fs.readdirSync(dir).filter(fd => {
        try { return fs.readlinkSync(path.join(dir, fd)).startsWith(args.path + '/'); }
        catch (err) { if (err.code !== 'ENOENT') throw err; return false; }
      });
    }).length;
    return { watching, atThreshold, after, final, open, status: response?.json.status, seeds: response?.json.seeds?.length };
  } finally {
    controller.abort();
    await request;
    monitor.stdin.destroy();
    monitor.kill();
    await ended;
  }
}

async function qualify(repo, session, index) {
  const base = path.join(session.state, 'publications');
  const roots = fs.readdirSync(base);
  assert.equal(roots.length, 1);
  const pointer = path.join(base, roots[0], 'current.json');
  const manifest = path.join(base, roots[0], 'generations', index.publicationId, 'navigation/manifest.json');
  const lookup = await session.call('search_codebase', { path: repo, query: 'runExactRegistryFastPath' });
  const { file, symbolId } = lookup.json.results[0].target;
  assert.equal(file, 'packages/mcp/src/core/search-exact-fast-path.ts');
  assert.ok(symbolId);
  editSeeds(repo);
  const graph = { path: repo, symbolRef: { file, symbolId }, direction: 'both', depth: 1, limit: 20 };
  const warm = await session.call('call_graph', { ...graph, direction: 'callees' });
  assert.equal(warm.json.status, 'ok');
  const report = { revision, launcherSha256: session.launcherSha256, oldId: index.publicationId };
  for (const [name, args] of [
    ['call_graph', graph],
    ['detect_changes', { path: repo, baseRef: 'HEAD', depth: 1, limit: 20 }],
  ]) {
    const stopped = await observe(session, manifest, name, args, true);
    const full = await observe(session, manifest, name, args, false);
    report[name] = { stopped, full };
    assert.equal(full.status, 'ok');
    assert.equal(stopped.open, 0);
    assert.equal(stopped.after, stopped.final);
    assert.ok(stopped.final < full.final);
    if (name === 'detect_changes') assert.ok(full.seeds > 1);
  }
  const started = performance.now();
  report.newId = await verifyReindex(session, repo, pointer, index.publicationId);
  report.reindexMs = Math.round(performance.now() - started);
  return report;
}

const report = await withFixture(revision, repo =>
  withSession(launcher, repo, (session, index) => qualify(repo, session, index), { graph: true }));
console.log(JSON.stringify(report));
