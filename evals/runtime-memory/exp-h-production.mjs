#!/usr/bin/env node
// Stage 3.2 Experiment H — Production-topology diagnostic executing the full
// registered workload sequence (setup/warmup, clean, full-debug qualification,
// nine 3-client concurrent waves, 130s connected idle + hibernation proof, wake)
// using the isolated Stage 3.1 managed launcher and Rust shared broker.
// Note: Does NOT execute a paired Phase 1 baseline, so concurrency p95 is
// reported as an observed production diagnostic, not a qualified pass.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { createRegistration } from './workload.mjs';
import { ACCEPTANCE, assessTrial, latencySummary, median } from './contracts.mjs';
import { assertInstalledNativeProtocolVersion, parkedTransportFailures, requestDiagnostic } from './diagnostics.mjs';
import { LinuxProcessLedger, startBufferedSampling } from './process-evidence.mjs';
import { buildIsolatedEnvironment, inspectInstalledLauncher, openInstalledSession } from './session.mjs';
import { inspectParkedAuthorityFiles } from './state-evidence.mjs';
import {
  loadRuntimePorts,
  observeHost,
  processGroupGone,
  sameProcessLive,
  sha256,
  sleep,
  waitForOwnedExit,
} from './runner-support.mjs';
import { ensureIndexed, runQualificationQuery, settleSync, summarizeArmRepo } from '../reranker-benchmark/run.mjs';
import { normalizeHit, scoreQuery } from '../real-repo-quality/score.mjs';
import {
  readHostSnapshot,
  readSmapsGrouped,
  readSmapsRollup,
  round2,
  summarizeRequiredNumericValues,
  validateProductionTrialInvariants,
  validateScenarioSummaryInvariants,
} from './attribution-metrics.mjs';

const TARGET_FAILURE_CODES = new Set([
  'active_pss_budget',
  'warm_query_latency',
  'first_ranked_wake_latency',
]);

function parseArgs(argv) {
  const out = {
    envManifest: null,
    seedsManifest: null,
    outFile: null,
    scenarios: ['single', 'three'],
    trials: 3,
    idleMs: 130_000,
  };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--env-manifest') { out.envManifest = path.resolve(argv[++i]); continue; }
    if (argv[i] === '--seeds-manifest') { out.seedsManifest = path.resolve(argv[++i]); continue; }
    if (argv[i] === '--out') { out.outFile = path.resolve(argv[++i]); continue; }
    if (argv[i] === '--scenarios') { out.scenarios = argv[++i].split(',').filter(Boolean); continue; }
    if (argv[i] === '--trials') { out.trials = Number(argv[++i]); continue; }
    if (argv[i] === '--idle-ms') { out.idleMs = Number(argv[++i]); continue; }
    throw new Error('Unknown argument: ' + argv[i]);
  }
  if (!out.envManifest || !out.seedsManifest || !out.outFile) {
    throw new Error('--env-manifest, --seeds-manifest, and --out are required');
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
        recursive: true,
        force: true,
        mode: fs.constants.COPYFILE_FICLONE,
      });
    }
  }
}

function roleMap(sample) {
  const out = {};
  for (const p of sample.processes ?? []) {
    out[p.role] = round2((out[p.role] ?? 0) + p.pssKiB / 1024);
  }
  return out;
}

async function runProductionTrial({ envManifest, seedsManifest, registration, scenario, trialIndex, idleMs }) {
  const names = scenario === 'single'
    ? [registration.workload.singleRepoName]
    : registration.workload.repos.map((r) => r.name);
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `s32-expH-${scenario}-t${trialIndex}-`));
  const stateRoot = path.join(workDir, 'state');
  copySeeds(names, seedsManifest, stateRoot);

  const launcher = inspectInstalledLauncher(envManifest.launcherPath);
  const roots = names.map((n) => seedsManifest.repos[n].path);
  const settings = buildIsolatedEnvironment({
    stateRoot,
    roots,
    managedEnv: launcher.managedEnv,
    runtimeEnv: {},
    baseProcessEnv: { PATH: process.env.PATH, HOME: envManifest.homeDir, LANG: 'C.UTF-8' },
  });
  const ports = await loadRuntimePorts(launcher.runtimeEntry);
  const identity = ports.buildSharedRuntimeIdentity(launcher.runtimeEntry, settings.effective);
  const paths = ports.resolveSharedRuntimePaths(identity);
  const nativeExecutable = fs.realpathSync(envManifest.nativeExecutable);

  const ledger = new LinuxProcessLedger();
  const sessions = new Map();
  let phase = 'bootstrap';
  let idleStart = null;
  let metadata = null;
  let diagnostic = null;
  let lastEngine = null;

  const observeMetadata = () => {
    const observed = observeHost({ ports, paths, identity, ledger, native: true });
    if (observed) {
      if (metadata && metadata.hostPid !== observed.hostPid) {
        throw new Error('Broker identity changed within trial');
      }
      metadata = observed;
    }
  };
  const collector = {
    capture(currentPhase) {
      observeMetadata();
      const sample = ledger.capture(currentPhase);
      if (idleStart !== null) sample.idleElapsedMs = performance.now() - idleStart;
      return sample;
    },
  };
  const sampler = startBufferedSampling(collector, () => phase, { intervalMs: ACCEPTANCE.sampleIntervalMs });

  const readStatus = async (command = 'status') => {
    observeMetadata();
    assertInstalledNativeProtocolVersion(metadata, ports.nativeProtocolVersion);
    diagnostic = {
      socketPath: metadata.diagnosticSocketPath,
      protocolVersion: ports.nativeProtocolVersion,
      runtimeIdentityHash: identity.hash,
      expectedBroker: { pid: metadata.hostPid, bootId: metadata.bootId, processStartTime: metadata.processStartTime },
    };
    const result = await requestDiagnostic({ ...diagnostic, command });
    if (result.status.engine) {
      lastEngine = result.status.engine;
      ledger.observeRoot(lastEngine.pid, 'engine', {
        bootId: lastEngine.bootId,
        startTime: lastEngine.processStartTime,
      }, { allowKnownRetirement: result.status.phase === 'preparing' });
    }
    return result;
  };

  const result = {
    scenario,
    trialIndex,
    clients: names.length,
    roots: names.length,
    hostBefore: readHostSnapshot(),
    milestones: {},
    cleanRequests: [],
    qualificationRequests: [],
    concurrentWaves: [],
    concurrentRequests: [],
    wakeRequests: [],
    wakes: [],
    parkEvidence: [],
    protocolErrors: [],
    firstRankedSearchMs: null,
    wakeFirstRankedMs: null,
    wakeWaveMs: null,
    repeatedQueryChanges: 0,
    qualitySummary: null,
    parkedVerified: false,
    parkedFailures: [],
    remainingProcesses: [],
    samplingErrors: [],
    lostSamples: 0,
    completed: false,
  };

  let sampled = null;
  try {
    for (const name of names) {
      const repoPath = seedsManifest.repos[name].path;
      const session = await openInstalledSession({
        launcherPath: envManifest.launcherPath,
        stateRoot,
        roots: [repoPath],
        runtimeEnv: {},
        sdkPackageJson: path.resolve(envManifest.repoRoot, 'packages/mcp/package.json'),
        name: `s32-expH-${scenario}-${name}`,
        baseProcessEnv: { PATH: process.env.PATH, HOME: envManifest.homeDir, LANG: 'C.UTF-8' },
        onSpawn(pid) {
          ledger.addRoot(pid, 'native-relay');
          sampler.sample();
        },
      });
      sessions.set(name, session);
      observeMetadata();
    }
    await readStatus();
    const connectedIdleSample = sampler.sample();
    result.milestones.connectedIdle = { pssMiB: round2(connectedIdleSample.pssMiB), byRole: roleMap(connectedIdleSample) };

    // Registered setup + untimed warmup (matching evals/runtime-memory/run.mjs)
    const publications = new Map();
    for (const name of names) {
      const repoPath = seedsManifest.repos[name].path;
      const session = sessions.get(name);
      const idx = await ensureIndexed(session, repoPath, { timeoutMs: 180_000 });
      const synced = await settleSync(session, repoPath, { timeoutMs: 180_000 });
      if (!idx.reused) throw new Error('Exp H expected reused index for ' + name);
      publications.set(name, synced.publicationId ?? idx.publicationId);
      const warm = await session.call('search_codebase', {
        path: repoPath,
        query: 'Find implementation that validates input and returns a result',
        limit: registration.workload.topK,
      });
      const warmRanked = Array.isArray(warm.json?.results) && warm.json.results.length > 0;
      if (warm.isError || warm.json?.status !== 'ok' || !warmRanked) {
        throw new Error('Untimed warmup failed or unranked: ' + name);
      }
      if (result.firstRankedSearchMs === null) {
        result.firstRankedSearchMs = round2(warm.elapsedMs);
      }
    }
    await readStatus();
    const afterWarmupSample = sampler.sample();
    result.milestones.afterFirstSearch = { pssMiB: round2(afterWarmupSample.pssMiB), byRole: roleMap(afterWarmupSample) };

    const byId = new Map(registration.workload.repos.flatMap((repo) =>
      repo.queries.map((q) => [`${repo.name}/${q.id}`, { repo: repo.name, query: q }])));

    const runQuery = async (caseId, wakeStartedMs) => {
      const registered = byId.get(caseId);
      if (!registered) throw new Error('Unregistered query: ' + caseId);
      const res = await sessions.get(registered.repo).call('search_codebase', {
        path: seedsManifest.repos[registered.repo].path,
        query: registered.query.query,
        limit: registration.workload.topK,
      });
      const answeredAt = performance.now();
      const hits = (res.json?.results ?? []).map((raw, index) =>
        normalizeHit({ rank: index + 1, raw }, ports.classifyPathCategory));
      const semantics = {
        score: scoreQuery(registered.query, hits),
        top3: hits.slice(0, 3).map((hit) => ({ path: hit.path, symbol: hit.symbol })),
        recommendedNextAction: res.json?.recommendedNextAction,
      };
      return {
        caseId,
        elapsedMs: round2(res.elapsedMs),
        ok: !res.isError && res.json?.status === 'ok',
        ranked: Array.isArray(res.json?.results) && res.json.results.length > 0,
        ...(wakeStartedMs === undefined ? {} : { answerAfterWakeMs: round2(answeredAt - wakeStartedMs) }),
        semanticFingerprint: sha256(JSON.stringify(semantics)),
      };
    };

    // Clean warm workload
    phase = 'clean';
    sampler.sample();
    for (const caseId of registration.cleanCaseIds[scenario]) {
      const row = await runQuery(caseId);
      if (!row.ok || !row.ranked) throw new Error('Clean query failed or unranked: ' + caseId);
      result.cleanRequests.push(row);
    }
    const afterCleanSample = sampler.sample();
    result.milestones.afterClean = { pssMiB: round2(afterCleanSample.pssMiB), byRole: roleMap(afterCleanSample) };

    // Registered full-debug qualification pass (matching evals/runtime-memory/run.mjs)
    phase = 'qualification';
    sampler.sample();
    for (const caseId of registration.cleanCaseIds[scenario]) {
      const registered = byId.get(caseId);
      const qRes = await runQualificationQuery({
        session: sessions.get(registered.repo),
        repoPath: seedsManifest.repos[registered.repo].path,
        queryCase: registered.query,
        expectedPublicationId: publications.get(registered.repo),
        classifyPathCategory: ports.classifyPathCategory,
      });
      result.qualificationRequests.push({ caseId, ...qRes });
    }
    result.qualitySummary = summarizeArmRepo(result.qualificationRequests);
    const afterQualSample = sampler.sample();
    result.milestones.afterQualification = { pssMiB: round2(afterQualSample.pssMiB), byRole: roleMap(afterQualSample) };

    // Concurrent waves for 3-root
    if (scenario === 'three') {
      phase = 'concurrent';
      sampler.sample();
      for (const wave of registration.workload.concurrency) {
        const t0 = performance.now();
        const requests = await Promise.all(wave.cases.map((caseId) => runQuery(caseId)));
        const elapsedMs = round2(performance.now() - t0);
        if (requests.some((r) => !r.ok || !r.ranked)) {
          throw new Error('Concurrent wave failed or unranked: ' + wave.id);
        }
        result.concurrentWaves.push({ id: wave.id, elapsedMs, requests });
        result.concurrentRequests.push(...requests);
      }
      sampler.sample();
    }

    // Post-burst steady state + detailed smaps on trial 1
    phase = 'postburst';
    const postBurst = sampler.sample();
    result.milestones.postBurst = { pssMiB: round2(postBurst.pssMiB), byRole: roleMap(postBurst) };
    if (trialIndex === 1) {
      result.postBurstSmaps = {};
      for (const proc of postBurst.processes) {
        try {
          result.postBurstSmaps[`${proc.role}:${proc.pid}`] = {
            rollup: readSmapsRollup(proc.pid),
            grouped: readSmapsGrouped(proc.pid).grouped,
          };
        } catch { /* process may have exited */ }
      }
    }

    // Connected idle -> hibernation (matching evals/runtime-memory/run.mjs)
    await readStatus();
    const priorEngine = lastEngine;
    const frontendIdentities = [...sessions.values()].map((s) => ledger.identity(s.pid));
    phase = 'connected-idle';
    idleStart = performance.now();
    while (performance.now() - idleStart < idleMs) {
      const statusRes = await readStatus();
      if (!statusRes.accepted || statusRes.status.phase === 'failed') {
        throw new Error('Broker failed during connected idle');
      }
      phase = statusRes.status.phase === 'sleeping' ? 'parked' : 'connected-idle';
      await sleep(250);
    }
    sampler.sample();
    const parkedStatus = (await readStatus()).status;
    const authority = inspectParkedAuthorityFiles(stateRoot);
    const engineIdentityGone = Boolean(priorEngine && !sameProcessLive(ledger, priorEngine));
    const engineGroupGone = Boolean(priorEngine && processGroupGone(priorEngine.pid));
    const frontendIdentitiesUnchanged = frontendIdentities.every((orig) => {
      if (!orig) return false;
      const cur = ledger.identity(orig.pid);
      return cur && cur.state !== 'Z' && cur.bootId === orig.bootId && cur.startTime === orig.startTime;
    });
    result.parkEvidence.push({
      cycle: 1,
      status: parkedStatus,
      previousEngine: priorEngine,
      engineIdentityGone,
      engineGroupGone,
      leasesGone: authority.passed,
      authority,
      frontendIdentitiesUnchanged,
    });
    const parkFails = parkedTransportFailures(parkedStatus, { expectedSessions: names.length });
    if (!engineIdentityGone) parkFails.push('engine_still_live');
    if (!engineGroupGone) parkFails.push('engine_group_live');
    if (!authority.passed) parkFails.push('authority_leases_remain');
    if (!frontendIdentitiesUnchanged) parkFails.push('frontend_identity_changed');
    result.parkedVerified = parkFails.length === 0;
    result.parkedFailures = parkFails;

    // Wake
    idleStart = null;
    phase = 'wake';
    sampler.sample();
    const wakeT0 = performance.now();
    const wakeRequests = await Promise.all(
      registration.workload.wakeCases[scenario].map((caseId) => runQuery(caseId, wakeT0)),
    );
    const wakeWaveMs = round2(performance.now() - wakeT0);
    if (wakeRequests.some((r) => !r.ok || !r.ranked)) {
      throw new Error('Wake query failed or unranked');
    }
    result.wakeRequests = wakeRequests;
    result.wakes.push({
      cycle: 1,
      mode: scenario === 'single' ? 'single' : 'simultaneous',
      requests: wakeRequests,
      waveMs: wakeWaveMs,
    });
    result.wakeFirstRankedMs = Math.min(...wakeRequests.map((r) => r.answerAfterWakeMs));
    result.wakeWaveMs = wakeWaveMs;
    // Attest woken engine identity before taking the afterWake milestone sample.
    await readStatus();
    const afterWakeSample = sampler.sample();
    result.milestones.afterWake = { pssMiB: round2(afterWakeSample.pssMiB), byRole: roleMap(afterWakeSample) };

    const cleanById = new Map(result.cleanRequests.map((r) => [r.caseId, r]));
    const repeated = [...result.concurrentRequests, ...wakeRequests];
    const changed = repeated.filter((r) => r.semanticFingerprint !== cleanById.get(r.caseId)?.semanticFingerprint);
    result.repeatedQueryChanges = changed.length;
    if (changed.length > 0) {
      throw new Error('Repeated concurrent/wake query semantics diverged from clean pass');
    }
    result.completed = true;
  } finally {
    sampled = sampler.stop();
    result.samplingErrors = sampled.errors;
    result.lostSamples = sampled.lostSamples;

    const active = sampled.samples.filter((s) => !['parked', 'cleanup'].includes(s.phase));
    const parked = sampled.samples.filter((s) => s.phase === 'parked' && (s.idleElapsedMs ?? 0) >= ACCEPTANCE.connectedIdleAfterMs);
    let peakRow = active[0] ?? null;
    for (const s of active) if (s.pssMiB > peakRow.pssMiB) peakRow = s;
    result.activePeakPssMiB = peakRow ? round2(peakRow.pssMiB) : null;
    result.activePeakPhase = peakRow?.phase ?? null;
    result.activePeakByRole = peakRow ? roleMap(peakRow) : null;
    result.phasePeaksMiB = Object.fromEntries(
      [...new Set(sampled.samples.map((s) => s.phase))].map((p) => [
        p,
        round2(Math.max(...sampled.samples.filter((s) => s.phase === p).map((s) => s.pssMiB))),
      ]),
    );
    result.sampleCount = sampled.samples.length;
    result.completeSampleCount = sampled.samples.filter((s) => s.complete).length;
    result.parkedPssMiB = parked.length
      ? { median: round2(median(parked.map((s) => s.pssMiB))), max: round2(Math.max(...parked.map((s) => s.pssMiB))), samples: parked.length }
      : null;
    result.warmSummary = result.cleanRequests.length
      ? latencySummary(result.cleanRequests.map((r) => r.elapsedMs))
      : null;
    result.concurrentWaveSummary = result.concurrentWaves.length
      ? latencySummary(result.concurrentWaves.map((w) => w.elapsedMs))
      : null;
    result.concurrentRequestSummary = result.concurrentRequests.length
      ? latencySummary(result.concurrentRequests.map((r) => r.elapsedMs))
      : null;

    for (const session of [...sessions.values()].reverse()) {
      await session.close().catch(() => undefined);
      const ev = session.evidence();
      result.protocolErrors.push(...ev.protocolErrors);
      if (ev.prematureCloseEvents) result.protocolErrors.push({ code: 'premature_client_close', count: ev.prematureCloseEvents });
    }
    if (metadata && diagnostic) {
      await requestDiagnostic({ ...diagnostic, command: 'shutdown', timeoutMs: 30_000 }).catch(() => undefined);
    }
    result.remainingProcesses = await waitForOwnedExit(ledger, 30_000);
    result.hostAfter = readHostSnapshot();
    fs.rmSync(workDir, { recursive: true, force: true });
  }

  // Evaluate authoritative registered trial checks and measurement invariants.
  const trialForContract = {
    scenario,
    clients: names.length,
    roots: names.length,
    sampleIntervalMs: ACCEPTANCE.sampleIntervalMs,
    workloadDigest: registration.workloadDigest,
    completed: result.completed,
    protocolErrors: result.protocolErrors,
    remainingProcesses: result.remainingProcesses,
    samplingErrors: result.samplingErrors,
    lostSamples: result.lostSamples,
    samples: sampled.samples,
    cleanRequests: result.cleanRequests,
    qualification: result.qualificationRequests,
    wakes: result.wakes,
    parkEvidence: result.parkEvidence,
    nativeExecutable,
  };
  result.contractAssessment = assessTrial(trialForContract, registration, { enforceTargets: true });
  result.invariantFailures = validateProductionTrialInvariants({ ...result, samples: sampled.samples });

  const structuralContractFailures = result.contractAssessment.failures.filter(
    (f) => !TARGET_FAILURE_CODES.has(f.code),
  );
  if (structuralContractFailures.length > 0 || result.invariantFailures.length > 0) {
    throw new Error(
      `Exp H ${scenario} trial ${trialIndex} failed integrity checks: contract=${JSON.stringify(structuralContractFailures)} invariants=${JSON.stringify(result.invariantFailures)}`,
    );
  }

  // Trim verbose per-request arrays from persisted output only after full validation.
  return {
    ...result,
    cleanRequestCount: result.cleanRequests.length,
    qualificationRequestCount: result.qualificationRequests.length,
    concurrentRequestCount: result.concurrentRequests.length,
    cleanRequests: undefined,
    qualificationRequests: undefined,
    concurrentRequests: undefined,
    concurrentWaves: undefined,
    parkEvidence: undefined,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const envManifest = JSON.parse(fs.readFileSync(args.envManifest, 'utf8'));
  const seedsManifest = JSON.parse(fs.readFileSync(args.seedsManifest, 'utf8'));
  const registration = createRegistration();

  const report = {
    createdAt: new Date().toISOString(),
    evaluationScope: 'production_topology_diagnostic_registered_workload_no_paired_baseline',
    concurrencyQualificationStatus: 'unqualified_no_paired_baseline',
    workloadDigest: registration.workloadDigest,
    trialsPerScenario: args.trials,
    idleMs: args.idleMs,
    hostBefore: readHostSnapshot(),
    scenarios: {},
  };

  for (const scenario of args.scenarios) {
    const trials = [];
    for (let t = 1; t <= args.trials; t += 1) {
      process.stderr.write(`[Exp H] starting ${scenario} trial ${t}/${args.trials}\n`);
      const row = await runProductionTrial({
        envManifest, seedsManifest, registration, scenario, trialIndex: t, idleMs: args.idleMs,
      });
      trials.push(row);
      process.stderr.write(
        `[Exp H] finished ${scenario} trial ${t}: peak=${row.activePeakPssMiB}MiB (${row.activePeakPhase}) warmP50=${row.warmSummary?.p50Ms}ms wake=${row.wakeFirstRankedMs}ms parked=${row.parkedPssMiB?.median}MiB ok=${row.parkedVerified} contractFails=${row.contractAssessment.failures.map((f) => f.code).join(',') || 'none'}\n`,
      );
    }
    const scenarioSummary = {
      activePeakPssMiB: summarizeRequiredNumericValues(trials.map((r) => r.activePeakPssMiB), args.trials, `${scenario}.activePeakPssMiB`),
      parkedMedianPssMiB: summarizeRequiredNumericValues(trials.map((r) => r.parkedPssMiB?.median), args.trials, `${scenario}.parkedMedianPssMiB`),
      parkedMaxPssMiB: summarizeRequiredNumericValues(trials.map((r) => r.parkedPssMiB?.max), args.trials, `${scenario}.parkedMaxPssMiB`),
      firstRankedSearchMs: summarizeRequiredNumericValues(trials.map((r) => r.firstRankedSearchMs), args.trials, `${scenario}.firstRankedSearchMs`),
      warmP50Ms: summarizeRequiredNumericValues(trials.map((r) => r.warmSummary?.p50Ms), args.trials, `${scenario}.warmP50Ms`),
      warmP95Ms: summarizeRequiredNumericValues(trials.map((r) => r.warmSummary?.p95Ms), args.trials, `${scenario}.warmP95Ms`),
      wakeFirstRankedMs: summarizeRequiredNumericValues(trials.map((r) => r.wakeFirstRankedMs), args.trials, `${scenario}.wakeFirstRankedMs`),
      ...(scenario === 'three' ? {
        concurrentRequestP95Ms: summarizeRequiredNumericValues(trials.map((r) => r.concurrentRequestSummary?.p95Ms), args.trials, `${scenario}.concurrentRequestP95Ms`),
        concurrentWaveP95Ms: summarizeRequiredNumericValues(trials.map((r) => r.concurrentWaveSummary?.p95Ms), args.trials, `${scenario}.concurrentWaveP95Ms`),
        concurrencyQualificationStatus: 'unqualified_no_paired_baseline',
      } : {}),
      allParkedVerified: trials.every((r) => r.parkedVerified),
      zeroRemainingProcesses: trials.every((r) => r.remainingProcesses.length === 0),
      zeroSamplingErrors: trials.every((r) => r.samplingErrors.length === 0 && r.lostSamples === 0 && r.sampleCount === r.completeSampleCount),
      trials,
    };
    const summaryFailures = validateScenarioSummaryInvariants(scenarioSummary, args.trials);
    if (summaryFailures.length > 0) {
      throw new Error(`Exp H ${scenario} summary invariant failure: ${JSON.stringify(summaryFailures)}`);
    }
    report.scenarios[scenario] = scenarioSummary;
  }

  report.hostAfter = readHostSnapshot();
  fs.mkdirSync(path.dirname(args.outFile), { recursive: true });
  fs.writeFileSync(args.outFile, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  process.stdout.write(JSON.stringify({ ok: true, outFile: args.outFile }) + '\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
