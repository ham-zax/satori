#!/usr/bin/env node
// Stage 3.2A Level 3 Production-Topology Active-Phase Confirmation:
// Runs real Rust shared broker + native relays + managed launcher + Potion + LateOn
// (1x4t, MALLOC_MMAP_THRESHOLD_=131072) across the full active registered sequence
// (ensureIndexed + settleSync + warmup -> clean -> full-debug -> 9 concurrent waves)
// comparing matched contemporary Control vs Behavior-Preserving Candidate copy
// (T4_combined_bp, plus optional valid-snap) over 3 fresh trials per scenario.
// Note: Omits the unrelated 130 s idle/hibernation sleep (active-phase diagnostic,
// not a formal Stage 3.7 acceptance run).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { buildLauncherScript } from '../../packages/cli/src/managed-launcher-script.mjs';
import { createRegistration } from './workload.mjs';
import { ACCEPTANCE, latencySummary } from './contracts.mjs';
import { assertInstalledNativeProtocolVersion, requestDiagnostic } from './diagnostics.mjs';
import { LinuxProcessLedger, startBufferedSampling } from './process-evidence.mjs';
import { buildIsolatedEnvironment, inspectInstalledLauncher, openInstalledSession } from './session.mjs';
import { loadRuntimePorts, observeHost, sha256, waitForOwnedExit } from './runner-support.mjs';
import { ensureIndexed, runQualificationQuery, settleSync, summarizeArmRepo } from '../reranker-benchmark/run.mjs';
import { normalizeHit, scoreQuery } from '../real-repo-quality/score.mjs';
import { readHostSnapshot, round2, summarizeRequiredNumericValues } from './attribution-metrics.mjs';
import { applyDisposableRuntimePatches, rebuildValidInPlaceSnapshots } from './exp-32a-treatments.mjs';

function parseArgs(argv) {
  const out = {
    envManifest: null,
    seedsManifest: null,
    outFile: null,
    trials: 3,
    scenarios: ['single', 'three'],
  };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--env-manifest') { out.envManifest = path.resolve(argv[++i]); continue; }
    if (argv[i] === '--seeds-manifest') { out.seedsManifest = path.resolve(argv[++i]); continue; }
    if (argv[i] === '--out') { out.outFile = path.resolve(argv[++i]); continue; }
    if (argv[i] === '--trials') { out.trials = Number(argv[++i]); continue; }
    if (argv[i] === '--scenarios') { out.scenarios = argv[++i].split(',').filter(Boolean); continue; }
    throw new Error('Unknown argument: ' + argv[i]);
  }
  return out;
}

function copySeeds(names, seedsManifest, stateRoot) {
  fs.mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
  for (const name of names) {
    const seedDir = seedsManifest.repos[name].seedDir;
    for (const component of ['publications', 'vector', 'typescript-resolution']) {
      const src = path.join(seedDir, component);
      if (!fs.existsSync(src)) continue;
      fs.cpSync(src, path.join(stateRoot, component), {
        recursive: true, force: true, mode: fs.constants.COPYFILE_FICLONE,
      });
    }
  }
}

function roleMap(sample) {
  const out = {};
  for (const p of sample?.processes ?? []) {
    out[p.role] = round2((out[p.role] ?? 0) + p.pssKiB / 1024);
  }
  return out;
}

async function runProdActiveTrial({ envManifest, seedsManifest, registration, scenario, launcherPath, homeDir, validSnap }) {
  const names = scenario === 'single'
    ? [registration.workload.singleRepoName]
    : registration.workload.repos.map((r) => r.name);
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `s32a-prod-${scenario}-`));
  const stateRoot = path.join(workDir, 'state');
  copySeeds(names, seedsManifest, stateRoot);

  if (validSnap) {
    await rebuildValidInPlaceSnapshots({ envManifest, stateRoot, names });
  }

  const launcher = inspectInstalledLauncher(launcherPath);
  const roots = names.map((n) => seedsManifest.repos[n].path);
  const settings = buildIsolatedEnvironment({
    stateRoot, roots, managedEnv: launcher.managedEnv, runtimeEnv: {},
    baseProcessEnv: { PATH: process.env.PATH, HOME: homeDir, LANG: 'C.UTF-8' },
  });
  const ports = await loadRuntimePorts(launcher.runtimeEntry);
  const identity = ports.buildSharedRuntimeIdentity(launcher.runtimeEntry, settings.effective);
  const paths = ports.resolveSharedRuntimePaths(identity);

  const ledger = new LinuxProcessLedger();
  const sessions = new Map();
  let phase = 'bootstrap';
  let metadata = null;
  const observeMetadata = () => {
    const observed = observeHost({ ports, paths, identity, ledger, native: true });
    if (observed) metadata = observed;
  };
  const sampler = startBufferedSampling({
    capture(p) { observeMetadata(); return ledger.capture(p); },
  }, () => phase, { intervalMs: ACCEPTANCE.sampleIntervalMs });

  const readStatus = async () => {
    observeMetadata();
    assertInstalledNativeProtocolVersion(metadata, ports.nativeProtocolVersion);
    const res = await requestDiagnostic({
      socketPath: metadata.diagnosticSocketPath,
      protocolVersion: ports.nativeProtocolVersion,
      runtimeIdentityHash: identity.hash,
      expectedBroker: { pid: metadata.hostPid, bootId: metadata.bootId, processStartTime: metadata.processStartTime },
      command: 'status',
    });
    if (res.status.engine) {
      ledger.observeRoot(res.status.engine.pid, 'engine', {
        bootId: res.status.engine.bootId, startTime: res.status.engine.processStartTime,
      }, { allowKnownRetirement: res.status.phase === 'preparing' });
    }
    return res;
  };

  const cleanRequests = [];
  const qualRequests = [];
  const concWaves = [];
  const concReqs = [];
  const milestones = {};
  let sampled = null;

  try {
    for (const name of names) {
      const session = await openInstalledSession({
        launcherPath, stateRoot, roots: [seedsManifest.repos[name].path], runtimeEnv: {},
        sdkPackageJson: path.resolve(envManifest.repoRoot, 'packages/mcp/package.json'),
        name: `s32a-prod-${scenario}-${name}`,
        baseProcessEnv: { PATH: process.env.PATH, HOME: homeDir, LANG: 'C.UTF-8' },
        onSpawn(pid) { ledger.addRoot(pid, 'native-relay'); sampler.sample(); },
      });
      sessions.set(name, session);
      observeMetadata();
    }
    await readStatus();
    const sConn = sampler.sample();
    milestones.connectedIdle = { pssMiB: round2(sConn.pssMiB), byRole: roleMap(sConn) };

    const publications = new Map();
    const tSetup0 = performance.now();
    for (const name of names) {
      const repoPath = seedsManifest.repos[name].path;
      const session = sessions.get(name);
      const idx = await ensureIndexed(session, repoPath, { timeoutMs: 180_000 });
      const sy = await settleSync(session, repoPath, { timeoutMs: 180_000 });
      if (!idx.reused) throw new Error(`Expected reused index for ${name}`);
      if (sy.publicationId && idx.publicationId && sy.publicationId !== idx.publicationId) {
        throw new Error(`Expected unchanged publicationId for ${name}, got ${idx.publicationId} -> ${sy.publicationId}`);
      }
      publications.set(name, sy.publicationId ?? idx.publicationId);
      const warm = await session.call('search_codebase', {
        path: repoPath, query: 'Find implementation that validates input and returns a result', limit: registration.workload.topK,
      });
      if (warm.isError || warm.json?.status !== 'ok') throw new Error('Warmup failed: ' + name);
    }
    const setupWallMs = round2(performance.now() - tSetup0);
    await readStatus();
    const sWarm = sampler.sample();
    milestones.afterWarmup = { pssMiB: round2(sWarm.pssMiB), byRole: roleMap(sWarm) };

    const byId = new Map(registration.workload.repos.flatMap((repo) =>
      repo.queries.map((q) => [`${repo.name}/${q.id}`, { repo: repo.name, query: q }])));
    const runQuery = async (caseId) => {
      const reg = byId.get(caseId);
      const res = await sessions.get(reg.repo).call('search_codebase', {
        path: seedsManifest.repos[reg.repo].path, query: reg.query.query, limit: registration.workload.topK,
      });
      const hits = (res.json?.results ?? []).map((raw, i) => normalizeHit({ rank: i + 1, raw }, ports.classifyPathCategory));
      return {
        caseId, elapsedMs: round2(res.elapsedMs), ok: !res.isError && res.json?.status === 'ok',
        fp: sha256(JSON.stringify({ score: scoreQuery(reg.query, hits), top3: hits.slice(0, 3).map((h) => ({ path: h.path, symbol: h.symbol })), rna: res.json?.recommendedNextAction })),
      };
    };

    phase = 'clean';
    sampler.sample();
    for (const caseId of registration.cleanCaseIds[scenario]) {
      const row = await runQuery(caseId);
      if (!row.ok) throw new Error('Clean failed: ' + caseId);
      cleanRequests.push(row);
    }
    const sClean = sampler.sample();
    milestones.afterClean = { pssMiB: round2(sClean.pssMiB), byRole: roleMap(sClean) };

    phase = 'qualification';
    sampler.sample();
    for (const caseId of registration.cleanCaseIds[scenario]) {
      const reg = byId.get(caseId);
      const qRes = await runQualificationQuery({
        session: sessions.get(reg.repo), repoPath: seedsManifest.repos[reg.repo].path,
        queryCase: reg.query, expectedPublicationId: publications.get(reg.repo),
        classifyPathCategory: ports.classifyPathCategory,
      });
      if (qRes.failed) throw new Error('Qual failed: ' + caseId + ' ' + qRes.failureReason);
      qualRequests.push({ caseId, ...qRes });
    }
    const qualitySummary = summarizeArmRepo(qualRequests);
    const sQual = sampler.sample();
    milestones.afterQualification = { pssMiB: round2(sQual.pssMiB), byRole: roleMap(sQual) };

    if (scenario === 'three') {
      phase = 'concurrent';
      sampler.sample();
      for (const wave of registration.workload.concurrency) {
        const t0 = performance.now();
        const reqs = await Promise.all(wave.cases.map((c) => runQuery(c)));
        concWaves.push({ id: wave.id, elapsedMs: round2(performance.now() - t0) });
        concReqs.push(...reqs);
      }
      sampler.sample();
    }

    phase = 'postburst';
    const sPost = sampler.sample();
    milestones.postBurst = { pssMiB: round2(sPost.pssMiB), byRole: roleMap(sPost) };

    sampled = sampler.stop();
    const active = sampled.samples.filter((s) => !['cleanup'].includes(s.phase));
    const peakFor = (pred) => {
      const rows = active.filter(pred);
      if (!rows.length) return null;
      let best = rows[0];
      for (const r of rows) if (r.pssMiB > best.pssMiB) best = r;
      return { pssMiB: round2(best.pssMiB), phase: best.phase, byRole: roleMap(best) };
    };
    const activePeak = peakFor(() => true);
    const cleanPeak = peakFor((s) => s.phase === 'clean');
    const qualPeak = peakFor((s) => s.phase === 'qualification');
    const concPeak = scenario === 'three' ? peakFor((s) => s.phase === 'concurrent') : null;
    const cleanLat = latencySummary(cleanRequests.map((r) => r.elapsedMs));
    return {
      setupWallMs,
      activePeakPssMiB: activePeak.pssMiB,
      activePeakPhase: activePeak.phase,
      activePeakByRole: activePeak.byRole,
      cleanPeakPssMiB: cleanPeak?.pssMiB ?? null,
      qualPeakPssMiB: qualPeak?.pssMiB ?? null,
      concPeakPssMiB: concPeak?.pssMiB ?? null,
      postBurstPssMiB: milestones.postBurst.pssMiB,
      postBurstByRole: milestones.postBurst.byRole,
      milestones,
      cleanP50Ms: round2(cleanLat.p50Ms),
      cleanP95Ms: round2(cleanLat.p95Ms),
      concWaveP95Ms: concWaves.length ? round2(latencySummary(concWaves.map((w) => w.elapsedMs)).p95Ms) : null,
      concReqP95Ms: concReqs.length ? round2(latencySummary(concReqs.map((r) => r.elapsedMs)).p95Ms) : null,
      strictHitAt1: qualitySummary.strictHitAt1,
      cleanDigest: sha256(JSON.stringify(cleanRequests.map((r) => [r.caseId, r.fp]))),
      lostSamples: sampled.lostSamples,
      samplingErrors: sampled.errors.length,
    };
  } finally {
    if (!sampled) sampler.stop();
    for (const s of sessions.values()) await s.close().catch(() => undefined);
    await waitForOwnedExit(ledger, 30_000).catch(() => undefined);
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const envManifest = JSON.parse(fs.readFileSync(args.envManifest, 'utf8'));
  const seedsManifest = JSON.parse(fs.readFileSync(args.seedsManifest, 'utf8'));
  const registration = createRegistration();

  // Build disposable patched candidate launcher copy
  const candDir = fs.mkdtempSync(path.join(os.tmpdir(), 's32a-prod-cand-'));
  const candHome = path.join(candDir, 'home');
  const candRuntimeRoot = path.join(candHome, '.satori', 'mcp-runtime', '@satori-code-mcp@0.18.0');
  const candBinDir = path.join(candHome, '.satori', 'bin');
  const candLauncher = path.join(candBinDir, 'satori-mcp.js');
  fs.mkdirSync(candRuntimeRoot, { recursive: true });
  fs.mkdirSync(candBinDir, { recursive: true });
  fs.cpSync(envManifest.runtimeRoot, candRuntimeRoot, { recursive: true, mode: fs.constants.COPYFILE_FICLONE });
  applyDisposableRuntimePatches(candRuntimeRoot, { fastMatchAux: true, debugClonesBp: true, rerankCacheBp: true });
  const candEntry = path.join(candRuntimeRoot, 'node_modules', '@satori-code', 'mcp', 'dist', 'index.js');
  const candEnv = {
    ...envManifest.managedEnv,
    POTION_HELPER_PATH: path.join(candRuntimeRoot, 'node_modules', '@satori-code', 'mcp', 'assets', 'potion', 'linux-x64', 'satori-potion'),
  };
  fs.writeFileSync(candLauncher, buildLauncherScript({
    command: process.execPath, args: [candEntry], managedEnv: candEnv,
    managedRuntimeRoot: candRuntimeRoot, managedLauncherPath: candLauncher,
  }), { mode: 0o755 });

  const report = { createdAt: new Date().toISOString(), trials: args.trials, hostBefore: readHostSnapshot(), scenarios: {} };

  const arms = [
    { id: 'control_copied', launcherPath: envManifest.launcherPath, homeDir: envManifest.homeDir, validSnap: false },
    { id: 'candidate_bp_copied', launcherPath: candLauncher, homeDir: candHome, validSnap: false },
    { id: 'candidate_bp_validsnap', launcherPath: candLauncher, homeDir: candHome, validSnap: true },
  ];

  try {
    for (const scenario of args.scenarios) {
      report.scenarios[scenario] = {};
      for (const arm of arms) {
        const runs = [];
        for (let t = 0; t < args.trials; t += 1) {
          runs.push(await runProdActiveTrial({
            envManifest, seedsManifest, registration, scenario,
            launcherPath: arm.launcherPath, homeDir: arm.homeDir, validSnap: arm.validSnap,
          }));
        }
        const sum = (fn, l) => summarizeRequiredNumericValues(runs.map(fn), args.trials, l);
        report.scenarios[scenario][arm.id] = {
          trials: args.trials,
          activePeakPssMiB: sum((r) => r.activePeakPssMiB, 'activePeak'),
          engineAtPeakMiB: sum((r) => r.activePeakByRole?.engine ?? 0, 'engineAtPeak'),
          lateonAtPeakMiB: sum((r) => r.activePeakByRole?.lateon ?? 0, 'lateonAtPeak'),
          cleanPeakPssMiB: sum((r) => r.cleanPeakPssMiB, 'cleanPeak'),
          qualPeakPssMiB: sum((r) => r.qualPeakPssMiB, 'qualPeak'),
          ...(scenario === 'three' ? { concPeakPssMiB: sum((r) => r.concPeakPssMiB, 'concPeak') } : {}),
          postBurstPssMiB: sum((r) => r.postBurstPssMiB, 'postBurst'),
          setupWallMs: sum((r) => r.setupWallMs, 'setupWallMs'),
          cleanP50Ms: sum((r) => r.cleanP50Ms, 'cleanP50Ms'),
          cleanP95Ms: sum((r) => r.cleanP95Ms, 'cleanP95Ms'),
          ...(scenario === 'three' ? { concWaveP95Ms: sum((r) => r.concWaveP95Ms, 'concWaveP95Ms'), concReqP95Ms: sum((r) => r.concReqP95Ms, 'concReqP95Ms') } : {}),
          cleanDigests: runs.map((r) => r.cleanDigest),
          strictHitAt1: runs.map((r) => r.strictHitAt1),
          runs,
        };
        process.stderr.write(`[ProdConfirm:${scenario}:${arm.id}] treePeak=${report.scenarios[scenario][arm.id].activePeakPssMiB.median} (eng=${report.scenarios[scenario][arm.id].engineAtPeakMiB.median}) cleanP50=${report.scenarios[scenario][arm.id].cleanP50Ms.median}ms\n`);
      }
    }
  } finally {
    fs.rmSync(candDir, { recursive: true, force: true });
  }

  report.hostAfter = readHostSnapshot();
  fs.mkdirSync(path.dirname(args.outFile), { recursive: true });
  fs.writeFileSync(args.outFile, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  process.stdout.write(JSON.stringify({ ok: true, outFile: args.outFile }) + '\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
