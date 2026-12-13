#!/usr/bin/env node
// Stage 3.2A Closeout — Primary Managed Production-Topology Qualification (Objectives A, B, C)
// Executes the real managed launcher + Rust shared broker + native relays + Potion + LateOn (1x4t)
// with MALLOC_MMAP_THRESHOLD_=131072 and rebuilt, independently verified valid in-place navigation
// snapshots across three matched arms in interleaved trial blocks:
//   - P0:  Unmodified Stage 3.1 production runtime (valid snapshots)
//   - P2:  T2-CS production-credible cloning removal + structured serialization (valid snapshots)
//   - P12: T1 auxiliary pre-indexing + T2-CS (valid snapshots, unchanged 32 MiB rerank cache)
// Enforces active-phase invariants (complete samples, zero lost/error samples, role-sum equality,
// activePeak >= milestones, zero sync workers, unchanged publicationId, full normalized envelope
// equivalence digests across all clean & full-debug queries, treatment SHA-256 activation witness).
// Note: Omits the unrelated 130s connected-idle/wake phase (active-phase diagnostic, not Stage 3.7).
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { buildLauncherScript } from '../../packages/cli/src/managed-launcher-script.mjs';
import { createRegistration } from './workload.mjs';
import { ACCEPTANCE, latencySummary, median } from './contracts.mjs';
import { assertInstalledNativeProtocolVersion, requestDiagnostic } from './diagnostics.mjs';
import { LinuxProcessLedger, startBufferedSampling } from './process-evidence.mjs';
import { buildIsolatedEnvironment, inspectInstalledLauncher, openInstalledSession } from './session.mjs';
import { loadRuntimePorts, observeHost, sha256, waitForOwnedExit } from './runner-support.mjs';
import { ensureIndexed, runQualificationQuery, settleSync, summarizeArmRepo } from '../reranker-benchmark/run.mjs';
import { normalizeHit, scoreQuery } from '../real-repo-quality/score.mjs';
import { readHostSnapshot, round2, summarizeRequiredNumericValues } from './attribution-metrics.mjs';
import { rebuildValidInPlaceSnapshots } from './exp-32a-treatments.mjs';
import { applyCloseoutPatches } from './exp-32a-closeout-patches.mjs';
import { normalizeToolResponseForEquivalence } from './exp-32a-equivalence.mjs';

function parseArgs(argv) {
  const out = {
    envManifest: null,
    seedsManifest: null,
    outFile: null,
    trials: 3,
    scenarios: ['single', 'three'],
    arms: ['P0', 'P2', 'P12'],
  };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--env-manifest') { out.envManifest = path.resolve(argv[++i]); continue; }
    if (argv[i] === '--seeds-manifest') { out.seedsManifest = path.resolve(argv[++i]); continue; }
    if (argv[i] === '--out') { out.outFile = path.resolve(argv[++i]); continue; }
    if (argv[i] === '--trials') { out.trials = Number(argv[++i]); continue; }
    if (argv[i] === '--scenarios') { out.scenarios = argv[++i].split(',').filter(Boolean); continue; }
    if (argv[i] === '--arms') { out.arms = argv[++i].split(',').filter(Boolean); continue; }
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

function signedMedian(values) {
  if (!values.length || values.some((v) => typeof v !== 'number' || !Number.isFinite(v))) {
    throw new Error(`signedMedian requires finite numbers: ${JSON.stringify(values)}`);
  }
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return round2(s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2);
}

function roleMap(sample) {
  const out = {};
  for (const p of sample?.processes ?? []) {
    out[p.role] = round2((out[p.role] ?? 0) + p.pssKiB / 1024);
  }
  return out;
}

function validateActiveTrialInvariants(trial, scenario) {
  const errors = [];
  if (trial.lostSamples !== 0) errors.push(`lostSamples=${trial.lostSamples}`);
  if (trial.samplingErrors !== 0) errors.push(`samplingErrors=${trial.samplingErrors}`);
  if (trial.incompleteSamples !== 0) errors.push(`incompleteSamples=${trial.incompleteSamples}`);
  if (trial.querySyncWorkerSamples !== 0) errors.push(`querySyncWorkerSamples=${trial.querySyncWorkerSamples}`);
  if (!Number.isFinite(trial.activePeakPssMiB)) errors.push('activePeakPssMiB non-finite');
  const roleSum = round2(Object.values(trial.activePeakByRole ?? {}).reduce((a, b) => a + b, 0));
  if (Math.abs(roleSum - trial.activePeakPssMiB) > 0.1) {
    errors.push(`roleSum(${roleSum}) != activePeakPssMiB(${trial.activePeakPssMiB})`);
  }
  for (const [mName, m] of Object.entries(trial.milestones ?? {})) {
    if (m && Number.isFinite(m.pssMiB) && trial.activePeakPssMiB + 0.05 < m.pssMiB) {
      errors.push(`activePeak(${trial.activePeakPssMiB}) < milestone.${mName}(${m.pssMiB})`);
    }
  }
  const expectedCount = scenario === 'single' ? 15 : 45;
  if (trial.cleanCount !== expectedCount) errors.push(`cleanCount=${trial.cleanCount} != ${expectedCount}`);
  if (trial.qualCount !== expectedCount) errors.push(`qualCount=${trial.qualCount} != ${expectedCount}`);
  if (scenario === 'three' && trial.concWaveCount !== 9) errors.push(`concWaveCount=${trial.concWaveCount} != 9`);
  if (trial.remainingProcesses.length > 0) errors.push(`remainingProcesses=${trial.remainingProcesses.length}`);
  if (errors.length > 0) {
    throw new Error(`Active trial invariant failure (${scenario}/${trial.arm}/block${trial.block}): ${errors.join('; ')}`);
  }
}

async function runManagedActiveTrial({ envManifest, seedsManifest, registration, scenario, arm, block, launcherPath, homeDir, expectedRuntimeRoot }) {
  const names = scenario === 'single'
    ? [registration.workload.singleRepoName]
    : registration.workload.repos.map((r) => r.name);
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `s32ac-prod-${scenario}-${arm}-b${block}-`));
  const stateRoot = path.join(workDir, 'state');
  copySeeds(names, seedsManifest, stateRoot);

  // Rebuild and independently verify valid in-place navigation snapshots outside the measured process.
  await rebuildValidInPlaceSnapshots({ envManifest, stateRoot, names });

  const launcher = inspectInstalledLauncher(launcherPath);
  // Witness: verify launcher resolves to the exact expected isolated runtime root
  assert.equal(fs.realpathSync(launcher.runtimeEntry), fs.realpathSync(path.join(expectedRuntimeRoot, 'node_modules/@satori-code/mcp/dist/index.js')),
    `Launcher runtimeEntry mismatch for ${arm}`);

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
  let diagnostic = null;
  let observedEngineCmd = null;
  const observeMetadata = () => {
    const observed = observeHost({ ports, paths, identity, ledger, native: true });
    if (observed) {
      if (metadata && metadata.hostPid !== observed.hostPid) {
        throw new Error('Broker PID changed mid-trial');
      }
      metadata = observed;
    }
  };
  const sampler = startBufferedSampling({
    capture(p) { observeMetadata(); return ledger.capture(p); },
  }, () => phase, { intervalMs: ACCEPTANCE.sampleIntervalMs });

  const readStatus = async () => {
    observeMetadata();
    assertInstalledNativeProtocolVersion(metadata, ports.nativeProtocolVersion);
    diagnostic = {
      socketPath: metadata.diagnosticSocketPath,
      protocolVersion: ports.nativeProtocolVersion,
      runtimeIdentityHash: identity.hash,
      expectedBroker: { pid: metadata.hostPid, bootId: metadata.bootId, processStartTime: metadata.processStartTime },
    };
    const res = await requestDiagnostic({ ...diagnostic, command: 'status' });
    if (res.status.engine) {
      ledger.observeRoot(res.status.engine.pid, 'engine', {
        bootId: res.status.engine.bootId, startTime: res.status.engine.processStartTime,
      }, { allowKnownRetirement: res.status.phase === 'preparing' });
      if (!observedEngineCmd) {
        try {
          observedEngineCmd = fs.readFileSync(`/proc/${res.status.engine.pid}/cmdline`, 'utf8').replace(/\0/g, ' ').trim();
        } catch {}
      }
    }
    return res;
  };

  const cleanRequests = [];
  const qualRequests = [];
  const qualEnvelopeDigests = [];
  const concWaves = [];
  const concReqs = [];
  const milestones = {};
  let setupWallMs = null;
  let firstRankedSearchMs = null;
  let qualitySummary = null;
  let sampled = null;
  let remainingProcesses = [];

  try {
    for (const name of names) {
      const session = await openInstalledSession({
        launcherPath, stateRoot, roots: [seedsManifest.repos[name].path], runtimeEnv: {},
        sdkPackageJson: path.resolve(envManifest.repoRoot, 'packages/mcp/package.json'),
        name: `s32ac-prod-${scenario}-${arm}-${name}`,
        baseProcessEnv: { PATH: process.env.PATH, HOME: homeDir, LANG: 'C.UTF-8' },
        onSpawn(pid) { ledger.addRoot(pid, 'native-relay'); sampler.sample(); },
      });
      sessions.set(name, session);
      observeMetadata();
    }
    await readStatus();
    // Verify live engine process actually launched our exact runtimeEntry
    assert.ok(observedEngineCmd && observedEngineCmd.includes(fs.realpathSync(launcher.runtimeEntry)),
      `Live engine cmdline does not match expected runtimeEntry (${arm}): ${observedEngineCmd}`);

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
        throw new Error(`Publication changed during setup for ${name}: ${idx.publicationId} -> ${sy.publicationId}`);
      }
      publications.set(name, sy.publicationId ?? idx.publicationId);
      const warm = await session.call('search_codebase', {
        path: repoPath, query: 'Find implementation that validates input and returns a result', limit: registration.workload.topK,
      });
      const warmRanked = Array.isArray(warm.json?.results) && warm.json.results.length > 0;
      if (warm.isError || warm.json?.status !== 'ok' || !warmRanked) {
        throw new Error('Untimed warmup failed or unranked: ' + name);
      }
      if (firstRankedSearchMs === null) firstRankedSearchMs = round2(warm.elapsedMs);
    }
    setupWallMs = round2(performance.now() - tSetup0);
    await readStatus();
    const sWarm = sampler.sample();
    milestones.afterWarmup = { pssMiB: round2(sWarm.pssMiB), byRole: roleMap(sWarm) };

    const byId = new Map(registration.workload.repos.flatMap((repo) =>
      repo.queries.map((q) => [`${repo.name}/${q.id}`, { repo: repo.name, query: q }])));

    const runQuery = async (caseId, { fullDebug = false } = {}) => {
      const reg = byId.get(caseId);
      const session = sessions.get(reg.repo);
      const args = {
        path: seedsManifest.repos[reg.repo].path,
        query: reg.query.query,
        limit: registration.workload.topK,
        ...(fullDebug ? { debugMode: 'full', debugCandidateLimit: 80 } : {}),
      };
      const res = await session.call('search_codebase', args);
      const ranked = Array.isArray(res.json?.results) && res.json.results.length > 0;
      if (res.isError || res.json?.status !== 'ok' || !ranked) {
        throw new Error(`Query failed/unranked (${fullDebug ? 'full' : 'clean'}): ${caseId}`);
      }
      const norm = normalizeToolResponseForEquivalence({
        isError: res.isError,
        content: [{ type: 'text', text: res.text }],
      });
      const fullEnvelopeSha256 = sha256(norm.content[0].text);
      const hits = (res.json?.results ?? []).map((raw, i) => normalizeHit({ rank: i + 1, raw }, ports.classifyPathCategory));
      const score = scoreQuery(reg.query, hits);
      return {
        caseId,
        elapsedMs: round2(res.elapsedMs),
        fullEnvelopeSha256,
        score,
        rerankApplied: res.json?.hints?.debugSearch?.rerank?.applied === true,
        publicationId: res.json?.publication?.publicationId ?? res.json?.revision?.publicationId ?? null,
      };
    };

    // Clean warm pass
    phase = 'clean';
    sampler.sample();
    for (const caseId of registration.cleanCaseIds[scenario]) {
      cleanRequests.push(await runQuery(caseId));
    }
    const sClean = sampler.sample();
    milestones.afterClean = { pssMiB: round2(sClean.pssMiB), byRole: roleMap(sClean) };

    // Full-debug qualification pass (capturing BOTH full normalized envelope digest AND official score)
    phase = 'qualification';
    sampler.sample();
    for (const caseId of registration.cleanCaseIds[scenario]) {
      const reg = byId.get(caseId);
      const t0 = performance.now();
      const rawRes = await sessions.get(reg.repo).call('search_codebase', {
        path: seedsManifest.repos[reg.repo].path,
        query: reg.query.query,
        limit: registration.workload.topK,
        debugMode: 'full',
        debugCandidateLimit: 80,
      });
      const elapsedMs = round2(performance.now() - t0);
      if (rawRes.isError || rawRes.json?.status !== 'ok') {
        throw new Error(`Full-debug query failed: ${caseId}`);
      }
      const ds = rawRes.json?.hints?.debugSearch ?? {};
      if (ds.rerank?.applied !== true) {
        throw new Error(`Full-debug query not reranked: ${caseId}`);
      }
      const pubId = rawRes.json?.publication?.publicationId ?? ds.readiness?.publicationId ?? rawRes.json?.revision?.publicationId;
      if (pubId && pubId !== publications.get(reg.repo)) {
        throw new Error(`Publication drift on ${caseId}: ${publications.get(reg.repo)} -> ${pubId}`);
      }
      const norm = normalizeToolResponseForEquivalence({
        isError: rawRes.isError,
        content: [{ type: 'text', text: rawRes.text }],
      });
      qualEnvelopeDigests.push([caseId, sha256(norm.content[0].text)]);
      const hits = (rawRes.json?.results ?? []).slice(0, 10).map((raw, i) => normalizeHit({ rank: i + 1, raw }, ports.classifyPathCategory));
      qualRequests.push({
        caseId,
        elapsedMs,
        failed: false,
        rerankApplied: true,
        score: scoreQuery(reg.query, hits),
      });
    }
    qualitySummary = summarizeArmRepo(qualRequests);
    const sQual = sampler.sample();
    milestones.afterQualification = { pssMiB: round2(sQual.pssMiB), byRole: roleMap(sQual) };

    // Concurrent waves (3-root)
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
  } finally {
    sampled = sampler.stop();
    for (const s of [...sessions.values()].reverse()) await s.close().catch(() => undefined);
    if (metadata && diagnostic) {
      await requestDiagnostic({ ...diagnostic, command: 'shutdown', timeoutMs: 30_000 }).catch(() => undefined);
    }
    remainingProcesses = await waitForOwnedExit(ledger, 30_000).catch(() => []);
    fs.rmSync(workDir, { recursive: true, force: true });
  }

  const samples = sampled.samples;
  const incompleteSamples = samples.filter((s) => s.complete === false).length;
  const bootstrapSyncWorkerSamples = samples.filter((s) => s.phase === 'bootstrap' && (s.processes ?? []).some((p) => p.role === 'sync')).length;
  const querySyncWorkerSamples = samples.filter((s) => s.phase !== 'bootstrap' && (s.processes ?? []).some((p) => p.role === 'sync')).length;
  const peakFor = (pred) => {
    const rows = samples.filter(pred);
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
  const qualLat = latencySummary(qualRequests.map((r) => r.elapsedMs));

  const trial = {
    scenario,
    arm,
    block,
    setupWallMs,
    firstRankedSearchMs,
    activePeakPssMiB: activePeak.pssMiB,
    activePeakPhase: activePeak.phase,
    activePeakByRole: activePeak.byRole,
    cleanPeakPssMiB: cleanPeak.pssMiB,
    qualPeakPssMiB: qualPeak.pssMiB,
    concPeakPssMiB: concPeak?.pssMiB ?? null,
    postBurstPssMiB: milestones.postBurst.pssMiB,
    postBurstByRole: milestones.postBurst.byRole,
    milestones,
    cleanCount: cleanRequests.length,
    qualCount: qualRequests.length,
    concWaveCount: concWaves.length,
    cleanP50Ms: round2(cleanLat.p50Ms),
    cleanP95Ms: round2(cleanLat.p95Ms),
    qualP50Ms: round2(qualLat.p50Ms),
    qualP95Ms: round2(qualLat.p95Ms),
    concWaveP95Ms: concWaves.length ? round2(latencySummary(concWaves.map((w) => w.elapsedMs)).p95Ms) : null,
    concReqP95Ms: concReqs.length ? round2(latencySummary(concReqs.map((r) => r.elapsedMs)).p95Ms) : null,
    strictHitAt1: qualitySummary.strictHitAt1,
    cleanFullEnvelopeDigest: sha256(JSON.stringify(cleanRequests.map((r) => [r.caseId, r.fullEnvelopeSha256]))),
    qualFullEnvelopeDigest: sha256(JSON.stringify(qualEnvelopeDigests)),
    lostSamples: sampled.lostSamples,
    samplingErrors: sampled.errors.length,
    incompleteSamples,
    bootstrapSyncWorkerSamples,
    querySyncWorkerSamples,
    remainingProcesses,
    observedEngineCmd,
  };
  validateActiveTrialInvariants(trial, scenario);
  return trial;
}

const ARM_CONFIGS = {
  P0: { flags: {}, description: 'Original unmodified Stage 3.1 runtime (valid snapshots)' },
  P2: { flags: { debugClonesOnly: true, structuredSerialize: true }, description: 'T2-CS production-credible cloning removal + structured serialization (valid snapshots)' },
  P12: { flags: { fastMatchAux: true, debugClonesOnly: true, structuredSerialize: true }, description: 'T1 auxiliary pre-indexing + T2-CS (valid snapshots, 32 MiB cache unchanged)' },
};

function buildArmLauncher(envManifest, baseDir, armName, flags) {
  if (Object.keys(flags).length === 0) {
    return {
      launcherPath: envManifest.launcherPath,
      homeDir: envManifest.homeDir,
      runtimeRoot: envManifest.runtimeRoot,
      patchReceipt: { flags: {}, modifiedFiles: [] },
    };
  }
  const homeDir = path.join(baseDir, `home-${armName}`);
  const runtimeRoot = path.join(homeDir, '.satori', 'mcp-runtime', '@satori-code-mcp@0.18.0');
  const binDir = path.join(homeDir, '.satori', 'bin');
  const launcherPath = path.join(binDir, 'satori-mcp.js');
  fs.mkdirSync(runtimeRoot, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.cpSync(envManifest.runtimeRoot, runtimeRoot, { recursive: true, mode: fs.constants.COPYFILE_FICLONE });
  const patchReceipt = applyCloseoutPatches(runtimeRoot, flags);
  const entry = path.join(runtimeRoot, 'node_modules', '@satori-code', 'mcp', 'dist', 'index.js');
  const managedEnv = {
    ...envManifest.managedEnv,
    POTION_HELPER_PATH: path.join(runtimeRoot, 'node_modules', '@satori-code', 'mcp', 'assets', 'potion', 'linux-x64', 'satori-potion'),
  };
  fs.writeFileSync(launcherPath, buildLauncherScript({
    command: process.execPath,
    args: [entry],
    managedEnv,
    managedRuntimeRoot: runtimeRoot,
    managedLauncherPath: launcherPath,
  }), { mode: 0o755 });
  return { launcherPath, homeDir, runtimeRoot, patchReceipt };
}

function summarizeArmTrials(runs, trials, scenario) {
  const sum = (fn, label) => summarizeRequiredNumericValues(runs.map(fn), trials, label);
  return {
    trials,
    activePeakPssMiB: sum((r) => r.activePeakPssMiB, 'activePeakPssMiB'),
    engineAtPeakMiB: sum((r) => r.activePeakByRole?.engine ?? 0, 'engineAtPeakMiB'),
    lateonAtPeakMiB: sum((r) => r.activePeakByRole?.lateon ?? 0, 'lateonAtPeakMiB'),
    potionAtPeakMiB: sum((r) => r.activePeakByRole?.potion ?? 0, 'potionAtPeakMiB'),
    cleanPeakPssMiB: sum((r) => r.cleanPeakPssMiB, 'cleanPeakPssMiB'),
    qualPeakPssMiB: sum((r) => r.qualPeakPssMiB, 'qualPeakPssMiB'),
    ...(scenario === 'three' ? { concPeakPssMiB: sum((r) => r.concPeakPssMiB, 'concPeakPssMiB') } : {}),
    postBurstPssMiB: sum((r) => r.postBurstPssMiB, 'postBurstPssMiB'),
    setupWallMs: sum((r) => r.setupWallMs, 'setupWallMs'),
    firstRankedSearchMs: sum((r) => r.firstRankedSearchMs, 'firstRankedSearchMs'),
    cleanP50Ms: sum((r) => r.cleanP50Ms, 'cleanP50Ms'),
    cleanP95Ms: sum((r) => r.cleanP95Ms, 'cleanP95Ms'),
    qualP50Ms: sum((r) => r.qualP50Ms, 'qualP50Ms'),
    qualP95Ms: sum((r) => r.qualP95Ms, 'qualP95Ms'),
    ...(scenario === 'three' ? {
      concReqP95Ms: sum((r) => r.concReqP95Ms, 'concReqP95Ms'),
      concWaveP95Ms: sum((r) => r.concWaveP95Ms, 'concWaveP95Ms'),
    } : {}),
    strictHitAt1: runs.map((r) => r.strictHitAt1),
    cleanFullEnvelopeDigests: runs.map((r) => r.cleanFullEnvelopeDigest),
    qualFullEnvelopeDigests: runs.map((r) => r.qualFullEnvelopeDigest),
    runs,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const envManifest = JSON.parse(fs.readFileSync(args.envManifest, 'utf8'));
  const seedsManifest = JSON.parse(fs.readFileSync(args.seedsManifest, 'utf8'));
  const registration = createRegistration();

  const armsBaseDir = fs.mkdtempSync(path.join(os.tmpdir(), 's32ac-arms-'));
  const armInstallations = {};
  for (const armName of args.arms) {
    const cfg = ARM_CONFIGS[armName];
    if (!cfg) throw new Error('Unknown arm: ' + armName);
    armInstallations[armName] = {
      ...cfg,
      ...buildArmLauncher(envManifest, armsBaseDir, armName, cfg.flags),
    };
  }

  const report = {
    createdAt: new Date().toISOString(),
    trials: args.trials,
    interleavedOrder: true,
    hostBefore: readHostSnapshot(),
    armReceipts: Object.fromEntries(Object.entries(armInstallations).map(([k, v]) => [k, {
      description: v.description,
      launcherPath: v.launcherPath,
      runtimeRoot: v.runtimeRoot,
      patchReceipt: v.patchReceipt,
    }])),
    scenarios: {},
  };

  try {
    for (const scenario of args.scenarios) {
      const runsByArm = Object.fromEntries(args.arms.map((a) => [a, []]));
      const executionOrder = [];
      // Balanced cyclic Latin-square block interleaving to cancel time/cache drift:
      // block 0: [P0, P2, P12], block 1: [P2, P12, P0], block 2: [P12, P0, P2]
      for (let b = 0; b < args.trials; b += 1) {
        const order = args.arms.map((_, idx) => args.arms[(idx + b) % args.arms.length]);
        for (const armName of order) {
          executionOrder.push({ block: b + 1, arm: armName });
          const inst = armInstallations[armName];
          const trial = await runManagedActiveTrial({
            envManifest,
            seedsManifest,
            registration,
            scenario,
            arm: armName,
            block: b + 1,
            launcherPath: inst.launcherPath,
            homeDir: inst.homeDir,
            expectedRuntimeRoot: inst.runtimeRoot,
          });
          runsByArm[armName].push(trial);
          process.stderr.write(
            `[Prod:${scenario}:b${b + 1}:${armName}] phase=${trial.activePeakPhase} treePeak=${trial.activePeakPssMiB} eng=${trial.activePeakByRole.engine} qualPeak=${trial.qualPeakPssMiB} cleanP50=${trial.cleanP50Ms}ms qualP50=${trial.qualP50Ms}ms bootSync=${trial.bootstrapSyncWorkerSamples}\n`,
          );
        }
      }
      const armsSummary = {};
      for (const armName of args.arms) {
        armsSummary[armName] = summarizeArmTrials(runsByArm[armName], args.trials, scenario);
      }
      // Compute block-matched deltas (P2-P0, P12-P0, P12-P2)
      const blockDeltas = {};
      const pairs = [['P2', 'P0'], ['P12', 'P0'], ['P12', 'P2']].filter(([a, b]) => runsByArm[a] && runsByArm[b]);
      for (const [a, b] of pairs) {
        const key = `${a}_minus_${b}`;
        const dTree = runsByArm[a].map((r, i) => round2(r.activePeakPssMiB - runsByArm[b][i].activePeakPssMiB));
        const dEng = runsByArm[a].map((r, i) => round2((r.activePeakByRole.engine ?? 0) - (runsByArm[b][i].activePeakByRole.engine ?? 0)));
        const dQual = runsByArm[a].map((r, i) => round2(r.qualP50Ms - runsByArm[b][i].qualP50Ms));
        const dClean = runsByArm[a].map((r, i) => round2(r.cleanP50Ms - runsByArm[b][i].cleanP50Ms));
        blockDeltas[key] = {
          treePeakMiB: { values: dTree, median: signedMedian(dTree) },
          engineAtPeakMiB: { values: dEng, median: signedMedian(dEng) },
          qualP50Ms: { values: dQual, median: signedMedian(dQual) },
          cleanP50Ms: { values: dClean, median: signedMedian(dClean) },
        };
      }
      report.scenarios[scenario] = { executionOrder, arms: armsSummary, blockDeltas };
    }
  } finally {
    fs.rmSync(armsBaseDir, { recursive: true, force: true });
  }

  report.hostAfter = readHostSnapshot();
  fs.mkdirSync(path.dirname(args.outFile), { recursive: true });
  fs.writeFileSync(args.outFile, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  process.stdout.write(JSON.stringify({ ok: true, outFile: args.outFile }) + '\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
