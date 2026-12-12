// Run node evals/runtime-memory/g01-probe.mjs from a built checkout on Linux.
// Measures only the engine. Cache release happens after each disposable trial.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { execFileSync } from 'node:child_process';
import { buildIsolatedEnvironment, inspectInstalledLauncher, loadSdk } from './session.mjs';
import { createRegistration } from './workload.mjs';
import { ensureIndexed } from '../reranker-benchmark/run.mjs';

const { workload } = createRegistration();
const { Client, StdioClientTransport } = loadSdk(path.resolve('packages/mcp/package.json'));
const { managedEnv } = inspectInstalledLauncher(path.join(os.homedir(), '.satori/bin/satori-mcp.js'));
const files = ['pkg/verificationcache/verification_cache.go', 'packages/ssot/src/hlc.ts', 'bin/claivelib/memcap.py'];
const roots = workload.repos.map(r => path.join(os.homedir(), 'repo', r.name));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'g01-'));
const preload = path.join(tmp, 'measure.cjs');
const entry = path.resolve('packages/mcp/dist/index.js');

function copyIndex(from, to) {
  for (const component of ['publications', 'vector', 'typescript-resolution']) {
    const source = path.join(from, component);
    if (fs.existsSync(source)) fs.cpSync(source, path.join(to, component), { recursive: true });
  }
}

function readMemory(pid) {
  const data = fs.readFileSync('/proc/' + pid + '/smaps_rollup', 'utf8');
  return Object.fromEntries([...data.matchAll(/^(Rss|Pss|Pss_Anon|Pss_File|Pss_Shmem):\s+(\d+)/gm)]
    .map(([, key, value]) => [key, value / 1024]));
}

async function run(stateRoot, count, seed, trial) {
  const selected = roots.slice(0, count);
  const { env } = buildIsolatedEnvironment({ stateRoot, roots: selected, runtimeEnv: managedEnv, managedEnv: {},
    baseProcessEnv: { PATH: process.env.PATH, HOME: tmp, G01_ALLOCATOR_PROBE: process.env.G01_ALLOCATOR_PROBE ?? '', LANG: 'C.UTF-8' } });
  const transport = new StdioClientTransport({ command: process.execPath,
    args: ['--expose-gc', '--require', preload, entry], env, stderr: 'pipe' });
  const client = new Client({ name: 'g01', version: '1.0.0' });
  let errors = '', timer, peak = 0, rss = 0;
  transport.stderr.on('data', data => { errors = (errors + data).slice(-3000); });
  async function call(name, args) {
    const response = await client.callTool({ name, arguments: args }, { timeout: 180000 });
    const text = response.content[0].text;
    if (response.isError) throw Error(text.slice(0, 700));
    return { json: JSON.parse(text), text };
  }
  const rows = {};
  try {
    await client.connect(transport);
    const pid = transport.pid;
    function sample() {
      const m = readMemory(pid);
      peak = Math.max(peak, m.Pss);
      rss = Math.max(rss, m.Rss);
      return m;
    }
    async function snapshot(label) {
      const dest = path.join(stateRoot, 'sample');
      fs.writeFileSync(dest + '.phase', label);
      process.kill(pid, 'SIGUSR2');
      for (let i = 0; !fs.existsSync(dest) && i < 1000; i++) await sleep(10);
      const { resident, ...usage } = JSON.parse(fs.readFileSync(dest));
      fs.unlinkSync(dest);
      const row = { ...sample(), ...resident, ...Object.fromEntries(Object.entries(usage).map(([k,v]) => [k,v/1048576])) };
      row.residual = row.Pss_Anon - row.heapUsed - row.external;
      rows[label] = row;
    }
    if (!seed) {
      timer = setInterval(() => { try { sample(); } catch (e) { if (e.code !== 'ENOENT') throw e; } }, 100);
      await snapshot('connected');
    }
    for (const root of selected) {
      const indexed = await ensureIndexed({ call }, root);
      if (!seed && !indexed.reused) throw Error('Unexpected rebuild');
      if (seed) console.error(root, indexed.indexWallMs);
    }
    if (seed) return;
    await snapshot('ready');
    for (let round = 1; round <= 3; round++) {
      for (const [i, root] of selected.entries()) {
        const { json } = await call('file_outline', { path: root, file: files[i] });
        if (json.status !== 'ok') throw Error(JSON.stringify(json).slice(0,500));
      }
      await snapshot('outline' + round);
    }
    for (let round = 1; round <= 3; round++) {
      for (const [i, root] of selected.entries()) {
        const { json } = await call('search_codebase', { path: root, query: workload.repos[i].queries[0].query, limit: 10 });
        if (json.status !== 'ok') throw Error(JSON.stringify(json).slice(0,500));
      }
      await snapshot('search' + round);
    }
    clearInterval(timer);
    rows.peak = { peak, rss, load: os.loadavg()[0] };
    if (!rows.search3.navigationEntries) throw Error('No resident navigation caches observed');
    await snapshot('releasedNavigation');
    if (process.env.G01_ALLOCATOR_PROBE) await snapshot('trimmed');
    console.log(JSON.stringify({ count, trial, rows }));
    return rows;
  } catch (e) {
    console.error(errors);
    throw e;
  } finally {
    clearInterval(timer);
    await client.close();
  }
}

try {
  console.error(tmp, process.version, os.loadavg(), workload.casesSha256);
  for (const root of roots) console.error(root, execFileSync('git', ['rev-parse','HEAD'], {cwd: root, encoding:'utf8'}).trim());
  fs.writeFileSync(preload, `
    const fs = require('node:fs');
    const { PublicationStateCache } = require(${JSON.stringify(path.resolve('packages/core/dist/navigation/publication-state-cache.js'))});
    const caches = new Set();
    const get = PublicationStateCache.prototype.get;
    PublicationStateCache.prototype.get = function (...args) {
      caches.add(this);
      return get.apply(this, args);
    };
    // Optional local probe reports allocator counters in bytes and trims only on request.
    const allocator = process.env.G01_ALLOCATOR_PROBE && require(process.env.G01_ALLOCATOR_PROBE);
    function releaseNavigation() {
      for (const cache of caches) {
        for (const [root, entry] of cache.entries) cache.release(root, entry);
      }
    }
    process.on('SIGUSR2', () => {
      const dest = process.env.SATORI_STATE_ROOT + '/sample';
      const phase = fs.readFileSync(dest + '.phase', 'utf8');
      if (phase === 'releasedNavigation') releaseNavigation();
      global.gc();
      global.gc();
      if (phase === 'trimmed') allocator(true);
      const roots = new Set();
      let entries = 0;
      for (const cache of caches) {
        for (const [root, entry] of cache.entries) {
          if (entry.retained) { roots.add(root); entries++; }
        }
      }
      fs.writeFileSync(dest + '.tmp', JSON.stringify({
        ...process.memoryUsage(),
        resident: { navigationRoots: roots.size, navigationEntries: entries },
        v8Malloc: require('node:v8').getHeapStatistics().malloced_memory,
        ...(allocator && allocator()),
      }));
      fs.renameSync(dest + '.tmp', dest);
    });
  `);
  const seed = path.join(tmp, 'seed');
  fs.mkdirSync(seed);
  if (process.env.G01_SEED) copyIndex(process.env.G01_SEED, seed);
  for (const count of [1, 3]) {
    await run(seed, count, true);
    const trials = [];
    for (let trial = 1; trial <= 3; trial++) {
      const state = path.join(tmp, 'trial');
      fs.mkdirSync(state);
      copyIndex(seed, state);
      trials.push(await run(state, count, false, trial));
      fs.rmSync(state, { recursive: true });
    }
    for (const [phase, row] of Object.entries(trials[0])) {
      console.error(count, phase, Object.keys(row).map(key => key + '=' +
        trials.map(t => t[phase][key]).sort((a,b) => a-b)[1].toFixed(2)).join(' '));
    }
  }
} finally {
  fs.rmSync(tmp, { recursive: true });
}
