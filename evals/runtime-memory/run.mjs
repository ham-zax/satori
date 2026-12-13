#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { ensureIndexed, settleSync, runQualificationQuery, summarizeArmRepo } from '../reranker-benchmark/run.mjs';
import { normalizeHit, scoreQuery } from '../real-repo-quality/score.mjs';
import {
  ACCEPTANCE, NATIVE_WORKER_SINGLE_SESSION_TREATMENT, assessTrial, validateInferencePlanTreatment,
} from './contracts.mjs';
import { assertInstalledNativeProtocolVersion, requestDiagnostic } from './diagnostics.mjs';
import { LinuxProcessLedger, startBufferedSampling } from './process-evidence.mjs';
import { buildIsolatedEnvironment, inspectInstalledLauncher, openInstalledSession } from './session.mjs';
import { inspectParkedAuthorityFiles, readExecutionPlanReceipt } from './state-evidence.mjs';
import { validateRegistration } from './workload.mjs';
import { inspectSeedSnapshots } from './seed-snapshots.mjs';
import {
  copyIndexSeeds, loadRuntimePorts, observeHost, processGroupGone, readRunArguments,
  sameProcessLive, sha256, signalKnownHostForCleanup, sleep, validateRunConfig,
  verifyArtifacts, verifySeedContinuity, verifyWorkspaces, waitForOwnedExit,
} from './runner-support.mjs';

const NATIVE_WORKER_ENV = 'SATORI_LATEON_NATIVE_WORKER';

export function buildTrialRuntimeEnv(config, registration, planReceiptPath) {
  const declared = validateInferencePlanTreatment(registration.inferencePlanTreatment);
  const expected = config.arm === 'candidate' && declared === NATIVE_WORKER_SINGLE_SESSION_TREATMENT ? '1' : undefined;
  if (config.runtimeEnv?.[NATIVE_WORKER_ENV] !== expected) {
    throw new Error(NATIVE_WORKER_ENV + ' must be explicitly set to "1" only in a preregistered native-worker candidate');
  }
  // Pin older candidate registrations to Node. An undefined control value lets the launcher
  // merge check reject a managed override.
  return { ...config.runtimeEnv, [NATIVE_WORKER_ENV]: expected ?? (config.arm === 'candidate' ? '0' : undefined), SATORI_LATEON_PLAN_RECEIPT_PATH: planReceiptPath };
}

export async function runTrial({ configPath, outputDirectory }) {
  const configBytes = fs.readFileSync(configPath);
  const config = JSON.parse(configBytes.toString('utf8'));
  const registrationBytes = fs.readFileSync(config.registrationPath);
  const registration = validateRegistration(JSON.parse(registrationBytes.toString('utf8')));
  const names = validateRunConfig(config, registration, outputDirectory);
  const planReceiptPath = path.join(outputDirectory, 'execution-plans.jsonl');
  const runtimeEnv = buildTrialRuntimeEnv(config, registration, planReceiptPath);
  if (!ACCEPTANCE.platforms.includes(process.platform + '-' + process.arch)) {
    throw new Error('Runtime memory qualification requires Linux x64 or ARM64');
  }
  fs.mkdirSync(outputDirectory, { mode: 0o700 });
  const stateRoot = path.join(outputDirectory, 'state');
  const reportPath = path.join(outputDirectory, 'trial.json');
  const report = {
    schemaVersion: 1, arm: config.arm, pair: config.pair, scenario: config.scenario,
    seedCondition: registration.seedCondition,
    clients: names.length, roots: names.length, workloadDigest: registration.workloadDigest,
    registrationSha256: sha256(registrationBytes), configSha256: sha256(configBytes),
    startedAt: new Date().toISOString(), completed: false, stateRoot,
    sourceIdentity: config.sourceIdentity ?? null,
    command: { executable: process.execPath, runner: fileURLToPath(import.meta.url), configPath, outputDirectory },
    host: {
      platform: process.platform, architecture: process.arch, kernel: os.release(), node: process.version,
      cpu: os.cpus()[0]?.model, availableParallelism: os.availableParallelism(),
      availableMemoryMiB: process.availableMemory() / 1048576, load: os.loadavg(),
    },
    sampleIntervalMs: ACCEPTANCE.sampleIntervalMs, nativeExecutable: config.arm === 'candidate'
      ? fs.realpathSync(config.nativeExecutable) : null,
    samples: [], samplingErrors: [], lostSamples: 0, cleanRequests: [], qualification: [],
    concurrentWaves: [], wakes: [], parkEvidence: [], protocolErrors: [], remainingProcesses: [],
    setup: [], engineHistory: [], engineRetirements: [], milestones: [], cleanupErrors: [],
  };
  const milestone = (phase) => {
    const row = { at: new Date().toISOString(), phase };
    report.milestones.push(row);
    process.stdout.write(JSON.stringify({ arm: config.arm, scenario: config.scenario, pair: config.pair, ...row }) + '\n');
  };
  const sessions = new Map();
  const ledger = new LinuxProcessLedger();
  const knownEngines = new Map();
  let phase = 'bootstrap';
  let idleStart = null;
  let metadata = null;
  let ports;
  let paths;
  let identity;
  let sampler;
  let lastEngine = null;
  let diagnostic;
  let failure = null;
  const launcher = inspectInstalledLauncher(config.launcherPath);
  let snapshotInput;
  try {
    report.artifactsBefore = verifyArtifacts(config.artifacts);
    report.workspacesBefore = verifyWorkspaces(names, config.workspaces);
    report.copiedIndexes = copyIndexSeeds(names, config.workspaces, stateRoot);
    const settings = buildIsolatedEnvironment({
      stateRoot, roots: names.map((name) => config.workspaces[name].path),
      arm: config.arm, managedEnv: launcher.managedEnv, runtimeEnv,
    });
    report.recordedSettings = settings.recordedSettings;
    if (settings.effective[NATIVE_WORKER_ENV] !== undefined) {
      report.recordedSettings[NATIVE_WORKER_ENV] = settings.effective[NATIVE_WORKER_ENV];
    }
    ports = await loadRuntimePorts(launcher.runtimeEntry);
    if (registration.seedCondition) {
      const condition = registration.seedCondition;
      snapshotInput = { coreEntry: ports.coreEntry, stateRoot, roots: names.map((name) => config.workspaces[name].path) };
      const started = performance.now();
      const before = await inspectSeedSnapshots({
        ...snapshotInput, prepare: condition !== 'moved', corrupt: condition === 'corrupt',
      });
      report.seedSnapshots = { before, preparationMs: performance.now() - started };
      // Phase 1 predates persistent snapshots. Still verify its publication and shards.
      if (config.arm === 'baseline' && condition === 'valid' && before.every(row => row.witness === 'unsupported')) {
        report.seedSnapshots.storage = 'shards-only';
      } else if (before.some(row => ['missing', 'unsupported'].includes(row.witness) || row.valid !== (condition === 'valid'))) {
        throw new Error('Seed does not match registered condition: ' + condition);
      }
    }
    identity = ports.buildSharedRuntimeIdentity(launcher.runtimeEntry, settings.effective);
    paths = ports.resolveSharedRuntimePaths(identity, settings.effective);
    report.runtimeIdentityHash = identity.hash;
    report.metadataPath = paths.metadataPath;
    const observeMetadata = () => {
      const observed = observeHost({ ports, paths, identity, ledger, native: config.arm === 'candidate' });
      if (observed) {
        if (metadata && metadata.hostPid !== observed.hostPid) throw new Error('Broker/shared host changed within a trial');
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
    sampler = startBufferedSampling(collector, () => phase);
    const capture = () => sampler.sample();
    const readStatus = async (command = 'status') => {
      observeMetadata();
      if (!metadata || !ports.nativeProtocolVersion || !metadata.diagnosticSocketPath) {
        throw new Error('Native broker diagnostic discovery is missing');
      }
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
        const observation = ledger.observeRoot(lastEngine.pid, 'engine', {
          bootId: lastEngine.bootId, startTime: lastEngine.processStartTime,
        }, { allowKnownRetirement: result.status.phase === 'preparing' });
        if (observation.observation === 'retired-known') report.engineRetirements.push({
          at: new Date().toISOString(), phase: result.status.phase, ...observation,
        });
        const key = lastEngine.bootId + ':' + lastEngine.pid + ':' + lastEngine.processStartTime;
        if (!knownEngines.has(key)) {
          knownEngines.set(key, lastEngine);
          report.engineHistory.push(lastEngine);
        }
      }
      return result;
    };
    milestone('bootstrap');
    for (const name of names) {
      const workspace = config.workspaces[name];
      const session = await openInstalledSession({
        arm: config.arm, launcherPath: config.launcherPath, stateRoot, roots: [workspace.path], runtimeEnv,
        sdkPackageJson: config.sdkPackageJson, name: 'satori-runtime-memory-' + config.arm + '-' + name,
        onSpawn(pid) {
          ledger.addRoot(pid, config.arm === 'candidate' ? 'native-relay' : 'legacy-relay');
          capture();
        },
      });
      sessions.set(name, session);
      observeMetadata();
      if (!metadata) throw new Error('Managed launcher did not publish a shared host identity');
      report.setup.push({ repo: name, relayPid: session.pid, connectedMs: session.connectedMs, launcher: session.launcher });
    }
    if (config.arm === 'candidate') report.initialNativeStatus = (await readStatus()).status;
    const publications = new Map();
    for (const name of names) {
      const session = sessions.get(name);
      const workspace = config.workspaces[name];
      const indexed = await ensureIndexed(session, workspace.path, { timeoutMs: config.setupTimeoutMs ?? 180000 });
      const synced = await settleSync(session, workspace.path, { timeoutMs: config.setupTimeoutMs ?? 180000 });
      publications.set(name, synced.publicationId ?? indexed.publicationId);
      if (snapshotInput && report.seedSnapshots.before.find((row) => row.root === workspace.path)?.publicationId !== publications.get(name)) {
        throw new Error('Seed publication changed during setup: ' + name);
      }
      const warm = await session.call('search_codebase', {
        path: workspace.path, query: 'Find implementation that validates input and returns a result', limit: 10,
      });
      if (warm.isError || warm.json?.status !== 'ok') throw new Error('Untimed warmup failed: ' + name);
    }
    if (config.arm === 'candidate') await readStatus();
    const byId = new Map(registration.workload.repos.flatMap((repo) =>
      repo.queries.map((query) => [repo.name + '/' + query.id, { repo: repo.name, query }])));
    const query = async (caseId, wakeStartedMs) => {
      const registered = byId.get(caseId);
      if (!registered || !sessions.has(registered.repo)) throw new Error('Unregistered query: ' + caseId);
      const response = await sessions.get(registered.repo).call('search_codebase', {
        path: config.workspaces[registered.repo].path, query: registered.query.query, limit: registration.workload.topK,
      });
      const answeredAt = performance.now();
      const hits = (response.json?.results ?? []).map((raw, index) =>
        normalizeHit({ rank: index + 1, raw }, ports.classifyPathCategory));
      const semantics = {
        score: scoreQuery(registered.query, hits),
        top3: hits.slice(0, 3).map((hit) => ({ path: hit.path, symbol: hit.symbol })),
        recommendedNextAction: response.json?.recommendedNextAction,
      };
      return {
        caseId, elapsedMs: response.elapsedMs, ok: !response.isError && response.json?.status === 'ok',
        ranked: Array.isArray(response.json?.results) && response.json.results.length > 0,
        ...(wakeStartedMs === undefined ? {} : { answerAfterWakeMs: answeredAt - wakeStartedMs }),
        ...semantics, semanticFingerprint: sha256(JSON.stringify(semantics)),
      };
    };
    phase = 'clean'; capture(); milestone('clean');
    for (const caseId of registration.cleanCaseIds[config.scenario]) report.cleanRequests.push(await query(caseId));
    capture();
    phase = 'qualification'; milestone('qualification');
    for (const caseId of registration.cleanCaseIds[config.scenario]) {
      const registered = byId.get(caseId);
      const result = await runQualificationQuery({
        session: sessions.get(registered.repo), repoPath: config.workspaces[registered.repo].path,
        queryCase: registered.query, expectedPublicationId: publications.get(registered.repo),
        classifyPathCategory: ports.classifyPathCategory,
      });
      report.qualification.push({ caseId, ...result });
    }
    report.qualitySummary = summarizeArmRepo(report.qualification);
    capture();
    if (config.scenario === 'three') {
      phase = 'concurrent'; milestone('concurrent');
      for (const wave of registration.workload.concurrency) {
        const started = performance.now();
        const requests = await Promise.all(wave.cases.map((caseId) => query(caseId)));
        report.concurrentWaves.push({ id: wave.id, elapsedMs: performance.now() - started, requests });
      }
      capture();
    }
    phase = 'postburst';
    report.postburst = capture();
    if (config.arm === 'candidate') await readStatus();
    const priorEngine = lastEngine;
    const frontendIdentities = [...sessions.values()].map((session) => ledger.identity(session.pid));
    phase = 'connected-idle';
    idleStart = performance.now();
    milestone('connected-idle');
    let idleHeartbeat = false;
    while (performance.now() - idleStart < registration.idleObservationMs) {
      if (config.arm === 'candidate') {
        const response = await readStatus();
        if (!response.accepted || response.status.phase === 'failed') throw new Error('Broker failed during connected idle');
        phase = response.status.phase === 'sleeping' ? 'parked' : 'connected-idle';
      }
      if (!idleHeartbeat && performance.now() - idleStart >= 60_000) {
        idleHeartbeat = true; milestone('connected-idle-60s');
      }
      await sleep(250);
    }
    capture();
    if (config.arm === 'candidate') {
      const response = await readStatus();
      const authority = inspectParkedAuthorityFiles(stateRoot);
      report.parkEvidence.push({
        cycle: 1, status: response.status, previousEngine: priorEngine,
        engineIdentityGone: Boolean(priorEngine && !sameProcessLive(ledger, priorEngine)),
        engineGroupGone: Boolean(priorEngine && processGroupGone(priorEngine.pid)),
        leasesGone: authority.passed, authority,
        frontendIdentitiesUnchanged: frontendIdentities.every((original) => {
          if (!original) return false;
          const current = ledger.identity(original.pid);
          return current && current.state !== 'Z' && current.bootId === original.bootId && current.startTime === original.startTime;
        }),
      });
    }
    idleStart = null;
    phase = 'wake'; capture(); milestone('wake');
    const wakeStarted = performance.now();
    const wakeRequests = await Promise.all(registration.workload.wakeCases[config.scenario].map((caseId) => query(caseId, wakeStarted)));
    report.wakes.push({
      cycle: 1, mode: config.scenario === 'single' ? 'single' : 'simultaneous',
      requests: wakeRequests, waveMs: performance.now() - wakeStarted,
    });
    capture();
    if (config.arm === 'candidate') report.afterWakeStatus = (await readStatus()).status;
    const cleanById = new Map(report.cleanRequests.map((row) => [row.caseId, row]));
    const repeated = [...report.concurrentWaves.flatMap((wave) => wave.requests), ...wakeRequests];
    report.repeatedQueryChanges = repeated.filter((row) => row.semanticFingerprint !== cleanById.get(row.caseId)?.semanticFingerprint);
    if (report.repeatedQueryChanges.length) throw new Error('Concurrent/wake query semantics changed from clean execution');
    report.planReceipt = readExecutionPlanReceipt(planReceiptPath);
    report.inferencePlans = report.planReceipt.plans;
    report.completed = true;
  } catch (error) {
    failure = error;
    report.error = { name: error.name, code: error.code ?? null, message: String(error.message).slice(0, 2000) };
  } finally {
    idleStart = null;
    phase = 'cleanup';
    if (sampler) {
      const sampled = sampler.stop();
      report.samples = sampled.samples;
      report.samplingErrors = sampled.errors;
      report.lostSamples = sampled.lostSamples;
    }
    for (const [name, session] of [...sessions.entries()].reverse()) {
      try { await session.close(); }
      catch (error) { report.cleanupErrors.push({ stage: 'client-close', repo: name, code: error.code ?? 'FAILED' }); }
      const evidence = session.evidence();
      report.protocolErrors.push(...evidence.protocolErrors);
      if (evidence.prematureCloseEvents) report.protocolErrors.push({ code: 'premature_client_close', repo: name, count: evidence.prematureCloseEvents });
      fs.writeFileSync(path.join(outputDirectory, name + '.stderr.log'), session.stderr(), { flag: 'wx', mode: 0o600 });
    }
    if (metadata) {
      if (config.arm === 'candidate' && diagnostic && sameProcessLive(ledger, {
        pid: metadata.hostPid, bootId: metadata.bootId, processStartTime: metadata.processStartTime,
      })) {
        try { report.shutdown = await requestDiagnostic({ ...diagnostic, command: 'shutdown', timeoutMs: 30000 }); }
        catch (error) { report.cleanupErrors.push({ stage: 'broker-shutdown', code: error.code ?? 'FAILED', message: error.message }); }
      } else if (config.arm === 'baseline') {
        try { report.shutdown = signalKnownHostForCleanup(ledger, metadata); }
        catch (error) { report.cleanupErrors.push({ stage: 'host-cleanup', code: error.code ?? 'FAILED' }); }
      }
    }
    report.remainingProcesses = await waitForOwnedExit(ledger);
    report.ownedProcessInventory = ledger.inventory();
    try {
      report.artifactsAfter = verifyArtifacts(config.artifacts);
      report.workspacesAfter = verifyWorkspaces(names, config.workspaces);
      if (snapshotInput && report.completed) {
        const snapshots = report.seedSnapshots;
        snapshots.after = await inspectSeedSnapshots(snapshotInput);
        verifySeedContinuity(snapshots.storage ?? registration.seedCondition, snapshots.before, snapshots.after);
        snapshots.verified = true;
      }
    } catch (error) {
      report.runtimeOrSourceChanged = true;
      report.cleanupErrors.push({ stage: 'final-provenance', message: error.message });
    }
    report.finishedAt = new Date().toISOString();
    report.milestones.push({ at: report.finishedAt, phase: 'finished' });
    report.assessment = assessTrial(report, registration, { enforceTargets: config.arm === 'candidate' });
    if (report.cleanupErrors.length || report.runtimeOrSourceChanged) report.assessment.passed = false;
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    fs.writeFileSync(path.join(outputDirectory, 'summary.json'), JSON.stringify({
      arm: report.arm, pair: report.pair, scenario: report.scenario, workloadDigest: report.workloadDigest,
      completed: report.completed, passed: report.assessment.passed, assessment: report.assessment,
      quality: report.qualitySummary, plans: report.inferencePlans,
      error: report.error, cleanupErrors: report.cleanupErrors, remainingProcesses: report.remainingProcesses,
      reportPath, reportSha256: sha256(fs.readFileSync(reportPath)),
    }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    process.stdout.write(JSON.stringify({ arm: config.arm, scenario: config.scenario, pair: config.pair, phase: 'finished', passed: report.assessment.passed, reportPath }) + '\n');
  }
  if (failure) throw failure;
  if (!report.assessment.passed) throw new Error('Registered trial acceptance failed; inspect ' + reportPath);
  return report;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await runTrial(readRunArguments(process.argv.slice(2))); }
  catch (error) { process.stderr.write(error.message + '\n'); process.exitCode = 1; }
}
