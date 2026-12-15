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
import { summarizeCancellationTiming } from './cancellation-timing.mjs';
import { correlateLedgerExecutions } from './ledger-reconcile.mjs';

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
  // Protocol fields after the count are additive (see observe-reads.py);
  // timestamps fall back to local receipt time if an older monitor is used.
  async function read(expected) {
    const { value } = await lines.next();
    assert.ok(value?.startsWith(expected + ' '), 'Missing read observation: ' + expected);
    const fields = value.split(' ');
    const atMs = Number(fields[2]);
    return {
      count: Number(fields[1]),
      atMs: Number.isFinite(atMs) && atMs > 0 ? atMs : Date.now(),
      lastAccessAtMs: Number(fields[3]) || null,
      // -1 is the monitor's "sizes unavailable" sentinel; 0 is a real zero.
      distinctBytes: Number(fields[4]) >= 0 ? Number(fields[4]) : null,
    };
  }
  // Fleeting-open FD samples only: reads open/close descriptors in bursts,
  // so a zero sample shows no descriptor at that instant — never server
  // drain or publication lease release (see cancellation-timing.mjs).
  const countOpenFds = () => session.pids().flatMap(pid => {
    const dir = '/proc/' + pid + '/fd';
    return fs.readdirSync(dir).filter(fd => {
      try { return fs.readlinkSync(path.join(dir, fd)).startsWith(args.path + '/'); }
      catch (err) { if (err.code !== 'ENOENT') throw err; return false; }
    });
  }).length;
  const controller = new AbortController();
  let request;
  let settledAtMs = null;
  try {
    const watching = (await read('ready')).count;
    // Bracket this execution's ledger byte window (null when capture off).
    // The product flushes a scope's records once at server-side exit, so a
    // cancelled scope flushing after the window is detected as split or
    // stray by the correlator instead of being attributed by guess.
    const ledgerFromByte = session.sourceLedgerSize();
    const dispatchedAtMs = Date.now();
    request = session.call(name, args, { signal: controller.signal }).then(
      response => { settledAtMs = Date.now(); return { response }; },
      error => { settledAtMs = Date.now(); return { error }; });
    const threshold = await read('threshold');
    let abortSentAtMs = null;
    if (cancel) { abortSentAtMs = Date.now(); controller.abort(); }
    const { response, error } = await request;
    settledAtMs ??= Date.now();
    if (cancel) assert.ok(error, 'Request finished before cancellation');
    else if (error) throw error;
    // Immediate settle snapshot: separates reads during client-acknowledged
    // cleanup from the pre-existing delayed snapshots below (unchanged).
    monitor.stdin.write('snapshot\n');
    const settleSnapshot = await read('count');
    const snapshots = [{ label: 'settle', atMs: settleSnapshot.atMs, distinctFiles: settleSnapshot.count }];
    const openAtSettle = countOpenFds();
    await delay(500);
    monitor.stdin.write('snapshot\n');
    const afterSnapshot = await read('count');
    const after = afterSnapshot.count;
    snapshots.push({ label: 'after', atMs: afterSnapshot.atMs, distinctFiles: after });
    await delay(300);
    monitor.stdin.end('stop\n');
    const finalSnapshot = await read('count');
    const final = finalSnapshot.count;
    snapshots.push({ label: 'final', atMs: finalSnapshot.atMs, distinctFiles: final });
    const open = countOpenFds();
    const ledgerToByte = session.sourceLedgerSize();
    const ledgerWindow = ledgerFromByte === null || ledgerToByte === null
      ? null : { fromByte: ledgerFromByte, toByte: ledgerToByte };
    const timing = summarizeCancellationTiming({
      cancel, dispatchedAtMs, thresholdAtMs: threshold.atMs,
      thresholdDistinctFiles: threshold.count, abortSentAtMs, settledAtMs, snapshots,
    });
    return { watching, atThreshold: threshold.count, after, final, open, openAtSettle,
      status: response?.json.status, seeds: response?.json.seeds?.length, timing, ledgerWindow,
      distinctBytesAtFinal: finalSnapshot.distinctBytes, lastAccessAtMs: finalSnapshot.lastAccessAtMs };
  } finally {
    controller.abort();
    await request;
    monitor.stdin.destroy();
    monitor.kill();
    await ended;
  }
}

// Serial-measurement readiness only: with SATORI_B4_SOURCE_LEDGER=1 the
// session captures the product source ledger under its disposable state.
// Read it here, before that state is removed, and correlate each observed
// execution only with the ledger records flushed inside its own byte
// window. Grouping the whole file by operationId and comparing every group
// with the full run's monitor counts (the old behavior) misattributes
// cancelled and warm-up scopes. Scopes the summarizer rejects (e.g.
// observations left open by cancellation) are reported corrupt with their
// error, never silently dropped; scopes outside every window (warm-up,
// lookup) are listed as unmatched with no observed comparison.
function summarizeOperationLedgers(session, report) {
  if (!session.sourceLedgerFile || !fs.existsSync(session.sourceLedgerFile)) return null;
  const buffer = fs.readFileSync(session.sourceLedgerFile);
  const allRecords = buffer.toString('utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
  const sliceWindow = (window) => {
    if (!window) return { records: null, incomplete: false };
    if (window.toByte < window.fromByte || window.fromByte > buffer.length) {
      return { records: [], incomplete: true };
    }
    const text = buffer.subarray(window.fromByte, Math.min(window.toByte, buffer.length)).toString('utf8');
    const complete = !text || text.endsWith('\n');
    const lines = text.split('\n').filter(Boolean);
    if (!complete) lines.pop(); // torn final record: exclude, flag incomplete
    return { records: lines.map(line => JSON.parse(line)), incomplete: !complete };
  };
  const executions = [];
  for (const name of ['call_graph', 'detect_changes']) {
    for (const [key, kind] of [['stopped', 'cancelled'], ['full', 'full']]) {
      const observed = report[name]?.[key];
      if (!observed) continue;
      const slice = sliceWindow(observed.ledgerWindow);
      executions.push({
        executionId: `${name}:${kind}`, operation: name, kind,
        observedDistinctFiles: observed.final,
        observedDistinctBytes: observed.distinctBytesAtFinal ?? null,
        ledgerRecords: slice.records,
        ledgerSliceIncomplete: slice.incomplete,
      });
    }
  }
  return correlateLedgerExecutions({ executions, allRecords });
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
  report.sourceLedger = summarizeOperationLedgers(session, report);
  const started = performance.now();
  report.newId = await verifyReindex(session, repo, pointer, index.publicationId);
  report.reindexMs = Math.round(performance.now() - started);
  return report;
}

const report = await withFixture(revision, repo =>
  withSession(launcher, repo, (session, index) => qualify(repo, session, index), { graph: true }));
console.log(JSON.stringify(report));
