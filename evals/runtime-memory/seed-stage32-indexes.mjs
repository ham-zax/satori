#!/usr/bin/env node
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { buildIsolatedEnvironment, loadSdk } from './session.mjs';
import { createRegistration } from './workload.mjs';
import { ensureIndexed, settleSync } from '../reranker-benchmark/run.mjs';
import { LinuxProcessLedger, startBufferedSampling } from './process-evidence.mjs';
import { readHostSnapshot, round2 } from './attribution-metrics.mjs';

function parseArgs(argv) {
  const out = { envManifest: null, outDir: null, repos: null, reposDir: '/home/hamza/repo' };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--env-manifest') { out.envManifest = path.resolve(argv[++i]); continue; }
    if (argv[i] === '--out') { out.outDir = path.resolve(argv[++i]); continue; }
    if (argv[i] === '--repos') { out.repos = argv[++i].split(',').filter(Boolean); continue; }
    if (argv[i] === '--repos-dir') { out.reposDir = path.resolve(argv[++i]); continue; }
    throw new Error('Unknown argument: ' + argv[i]);
  }
  if (!out.envManifest || !out.outDir) throw new Error('--env-manifest and --out are required');
  return out;
}

function dirSizeBytes(dir) {
  if (!fs.existsSync(dir)) return 0;
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += dirSizeBytes(full);
    else if (entry.isFile()) total += fs.statSync(full).size;
  }
  return total;
}

function inspectPublicationArtifacts(seedDir, coreEntry) {
  const { NAVIGATION_SNAPSHOT_FILE_NAME } = createRequire(coreEntry)('./navigation/snapshot.js');
  const pubRoot = path.join(seedDir, 'publications');
  const vecRoot = path.join(seedDir, 'vector', 'native');
  const tsRoot = path.join(seedDir, 'typescript-resolution');
  let publicationId = null;
  let indexedFiles = null;
  let totalChunks = null;
  let snapshotBytes = 0;
  let navBytes = 0;
  let collectionName = null;
  if (fs.existsSync(pubRoot)) {
    for (const rootHash of fs.readdirSync(pubRoot)) {
      const curPath = path.join(pubRoot, rootHash, 'current.json');
      if (!fs.existsSync(curPath)) continue;
      const cur = JSON.parse(fs.readFileSync(curPath, 'utf8'));
      publicationId = cur.publicationId ?? cur.activePublicationId ?? null;
      if (publicationId) {
        const generationDir = path.join(pubRoot, rootHash, 'generations', publicationId);
        const pubJsonPath = path.join(generationDir, 'publication.json');
        if (fs.existsSync(pubJsonPath)) {
          const pub = JSON.parse(fs.readFileSync(pubJsonPath, 'utf8'));
          indexedFiles = pub.vector?.indexedFiles ?? pub.indexedFiles ?? pub.stats?.indexedFiles ?? pub.manifest?.indexedFiles ?? null;
          totalChunks = pub.vector?.totalChunks ?? pub.totalChunks ?? pub.stats?.totalChunks ?? pub.manifest?.totalChunks ?? null;
          collectionName = pub.vector?.collectionName ?? pub.collectionName ?? null;
        }
        const snapPath = path.join(generationDir, NAVIGATION_SNAPSHOT_FILE_NAME);
        if (fs.existsSync(snapPath)) snapshotBytes = fs.statSync(snapPath).size;
        const navDir = path.join(generationDir, 'navigation');
        if (fs.existsSync(navDir)) navBytes = dirSizeBytes(navDir);
      }
    }
  }
  return {
    publicationId,
    collectionName,
    indexedFiles,
    totalChunks,
    publicationsMiB: round2(dirSizeBytes(pubRoot) / 1048576),
    navigationMiB: round2(navBytes / 1048576),
    snapshotMiB: round2(snapshotBytes / 1048576),
    vectorMiB: round2(dirSizeBytes(vecRoot) / 1048576),
    tsResolutionMiB: round2(dirSizeBytes(tsRoot) / 1048576),
  };
}

async function seedRepo({ manifest, repoName, repoPath, seedDir, firstQuery }) {
  fs.rmSync(seedDir, { recursive: true, force: true });
  fs.mkdirSync(seedDir, { recursive: true, mode: 0o700 });
  const { Client, StdioClientTransport } = loadSdk(path.resolve(manifest.repoRoot, 'packages/mcp/package.json'));
  const { env } = buildIsolatedEnvironment({
    stateRoot: seedDir,
    roots: [repoPath],
    managedEnv: {},
    runtimeEnv: manifest.managedEnv,
    baseProcessEnv: { PATH: process.env.PATH, HOME: manifest.homeDir, LANG: 'C.UTF-8' },
  });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [manifest.runtimeEntry],
    env,
    stderr: 'pipe',
  });
  const client = new Client({ name: 'stage32-seeder', version: '1.0.0' });
  let stderrTail = '';
  transport.stderr?.on('data', (chunk) => { stderrTail = (stderrTail + chunk).slice(-4000); });
  const ledger = new LinuxProcessLedger();
  let phase = 'connect';
  let sampler = null;
  const startedMs = performance.now();
  try {
    await client.connect(transport);
    ledger.addRoot(transport.pid, 'engine');
    sampler = startBufferedSampling(ledger, () => phase, { intervalMs: 200 });

    const session = {
      async call(tool, args, { timeoutMs = 600_000 } = {}) {
        const res = await client.callTool({ name: tool, arguments: args }, { timeout: timeoutMs });
        const text = res.content?.find((c) => c.type === 'text')?.text ?? '';
        let json = null;
        try { json = JSON.parse(text); } catch { /* ignore */ }
        return { text, json, isError: res.isError === true };
      },
    };

    phase = 'indexing';
    const idxStart = performance.now();
    const indexed = await ensureIndexed(session, repoPath, { timeoutMs: 900_000 });
    const synced = await settleSync(session, repoPath, { timeoutMs: 300_000 });
    const indexWallMs = round2(performance.now() - idxStart);

    phase = 'post-index-settled';
    const afterIndexSample = sampler.sample();

    phase = 'first-search';
    const searchStart = performance.now();
    const searchRes = await session.call('search_codebase', { path: repoPath, query: firstQuery, limit: 10 });
    if (searchRes.isError || searchRes.json?.status !== 'ok') {
      throw new Error('Post-index search failed: ' + searchRes.text.slice(0, 600));
    }
    const firstSearchMs = round2(performance.now() - searchStart);
    const afterSearchSample = sampler.sample();

    const sampled = sampler.stop();
    const byPhasePeak = (targetPhase) => {
      const rows = sampled.samples.filter((s) => s.phase === targetPhase);
      if (!rows.length) return null;
      let peakRow = rows[0];
      for (const r of rows) if (r.pssMiB > peakRow.pssMiB) peakRow = r;
      const byRole = {};
      for (const p of peakRow.processes) {
        byRole[p.role] = round2((byRole[p.role] ?? 0) + p.pssKiB / 1024);
      }
      return {
        peakTotalPssMiB: round2(peakRow.pssMiB),
        peakTotalRssMiB: round2(peakRow.rssMiB),
        byRole,
      };
    };

    const roleBreakdown = (sample) => {
      const byRole = {};
      for (const p of sample.processes) {
        byRole[p.role] = round2((byRole[p.role] ?? 0) + p.pssKiB / 1024);
      }
      return { totalPssMiB: round2(sample.pssMiB), byRole };
    };

    const sourceHead = execFileSync('git', ['-C', repoPath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const trackedFiles = Number(execFileSync('git', ['-C', repoPath, 'ls-files'], { encoding: 'utf8' }).trim().split('\n').filter(Boolean).length);

    return {
      repo: repoName,
      path: repoPath,
      sourceHead,
      trackedFiles,
      seedDir,
      indexWallMs,
      firstSearchMs,
      totalWallMs: round2(performance.now() - startedMs),
      publicationId: synced.publicationId ?? indexed.publicationId,
      indexingPeak: byPhasePeak('indexing'),
      afterIndexSettled: roleBreakdown(afterIndexSample),
      afterFirstSearch: roleBreakdown(afterSearchSample),
      artifacts: inspectPublicationArtifacts(seedDir, manifest.coreEntry),
    };
  } catch (err) {
    if (sampler) sampler.stop();
    console.error('Seeder stderr for ' + repoName + ':\n' + stderrTail);
    throw err;
  } finally {
    await client.close().catch(() => undefined);
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const manifest = JSON.parse(fs.readFileSync(args.envManifest, 'utf8'));
  const { workload } = createRegistration();
  fs.mkdirSync(args.outDir, { recursive: true, mode: 0o700 });

  const results = {
    createdAt: new Date().toISOString(),
    hostBefore: readHostSnapshot(),
    repos: {},
  };
  for (const repo of workload.repos) {
    if (args.repos && !args.repos.includes(repo.name)) continue;
    const repoPath = path.join(args.reposDir, repo.name);
    const seedDir = path.join(args.outDir, repo.name);
    const row = await seedRepo({
      manifest,
      repoName: repo.name,
      repoPath,
      seedDir,
      firstQuery: repo.queries[0].query,
    });
    results.repos[repo.name] = row;
    process.stdout.write(JSON.stringify({ seeded: repo.name, ...row }) + '\n');
  }
  results.hostAfter = readHostSnapshot();
  const outManifest = path.join(args.outDir, 'seeds-manifest.json');
  fs.writeFileSync(outManifest, JSON.stringify(results, null, 2) + '\n', { mode: 0o600 });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
