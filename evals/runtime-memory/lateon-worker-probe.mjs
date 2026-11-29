#!/usr/bin/env node
// Component-only experiment through the production constructor.executionPlan
// seam. This deliberately cannot stand in for installed-launcher acceptance.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
import { LinuxProcessLedger, startBufferedSampling } from './process-evidence.mjs';
import { validateRegistration } from './workload.mjs';
import { assessWorkerProbe, exactProviderOutput, summarizeWorkerTrial, workerProbeWorkload } from './lateon-probe-contracts.mjs';
import { readRunArguments, sha256, verifyArtifacts, waitForOwnedExit } from './runner-support.mjs';

async function runWorkerTrial({ config, corpus, workload, arm, pair, outputDirectory, runtime }) {
  const { LateOnReranker, resolveHostLateOnExecutionPlan } = runtime;
  const selectedPlan = arm === 'adaptive' ? resolveHostLateOnExecutionPlan()
    : Object.freeze({ encoderSessions: 1, intraOpThreads: Math.min(4, os.availableParallelism()) });
  const trial = {
    schemaVersion: 1, arm, pair, startedAt: new Date().toISOString(), selectedPlan,
    actualPlans: [], requests: [], waves: [], samples: [], samplingErrors: [], lostSamples: 0,
    hostBefore: { availableParallelism: os.availableParallelism(),
      availableMemoryMiB: process.availableMemory() / 1048576, load: os.loadavg() },
    completed: false,
  };
  const ledger = new LinuxProcessLedger();
  let phase = 'initialization';
  let sampler;
  let reranker;
  let failure;
  const request = async (input, requestPhase) => {
    const started = performance.now();
    let diagnostics;
    const row = { phase: requestPhase, key: input.key, documents: input.documents.length };
    try {
      const result = await reranker.rerank(input.query, input.documents, {
        ...(input.identities ? { identities: input.identities } : {}),
        onExecutionDiagnostics: (value) => { diagnostics = value; },
      });
      row.elapsedMs = performance.now() - started;
      row.ok = true;
      row.result = result;
      row.outputEqual = exactProviderOutput(result, input.capturedResult, input.documents.length);
      row.rank = result.map((entry) => entry.index);
      row.resultSha256 = sha256(JSON.stringify(result));
      if (!row.outputEqual) throw new Error('Exact original score/rank mismatch: ' + input.key);
    } catch (error) {
      row.elapsedMs ??= performance.now() - started;
      row.ok = false;
      row.error = { name: error.name, message: error.message, reason: error.reason ?? null };
      throw error;
    } finally {
      if (diagnostics) row.executionDiagnostics = diagnostics;
      trial.requests.push(row);
    }
    return row;
  };
  const wave = async (input, requestPhase) => {
    const started = performance.now();
    const outcomes = await Promise.allSettled(input.cases.map((row) => request(row, requestPhase)));
    trial.waves.push({ phase: requestPhase, id: input.id, cases: input.cases.map((row) => row.key),
      elapsedMs: performance.now() - started, completed: outcomes.every((row) => row.status === 'fulfilled') });
    const failed = outcomes.find((row) => row.status === 'rejected');
    if (failed) throw failed.reason;
  };
  try {
    reranker = new LateOnReranker({
      modelDirectory: config.modelDirectory,
      profileId: 'lateon_offline_quality_projection_v7_d24',
      executionPlan: selectedPlan,
      // Common probe-only lifetime: keep the worker active through the exact
      // workload; no idle transition or memory claim is inferred from this.
      idleShutdownMs: 0,
      onExecutionPlanSelected: (observation) => {
        trial.actualPlans.push({ ...observation });
        try {
          if (!Number.isSafeInteger(observation.workerPid)) throw new Error('Actual worker PID missing');
          ledger.addRoot(observation.workerPid, 'lateon');
        } catch (error) { trial.samplingErrors.push({ code: 'WORKER_OWNERSHIP', message: error.message }); }
      },
    });
    trial.providerIdentity = reranker.getIdentity();
    if (JSON.stringify(trial.providerIdentity) !== JSON.stringify(config.expectedProviderIdentity)) {
      throw new Error('Worker profile/model identity differs from the frozen actual-input capture');
    }
    if (corpus.cases.some((row) => row.documents.length > reranker.getMaxDocuments())) {
      throw new Error('Frozen input exceeds the production D24 cap');
    }
    sampler = startBufferedSampling(ledger, () => phase, { intervalMs: 200 });
    const readyAt = performance.now();
    await reranker.waitUntilReady();
    trial.readyMs = performance.now() - readyAt;
    trial.readySnapshot = sampler.sample();
    if (trial.actualPlans.length !== 1 || trial.samplingErrors.length) throw new Error('Worker initialization identity is incomplete');
    phase = 'cold-wave';
    for (const row of workload.coldWaves) await wave(row, phase);
    trial.afterColdWaves = sampler.sample();
    phase = 'remaining-cold';
    for (const row of workload.remainingCold) await request(row, phase);
    trial.afterColdWorkload = sampler.sample();
    phase = 'warm';
    for (const row of workload.warmCases) await request(row, phase);
    trial.afterWarmWorkload = sampler.sample();
    phase = 'warm-wave';
    for (const row of workload.warmWaves) await wave(row, phase);
    phase = 'retained-active';
    trial.retained = sampler.sample();
    trial.operationalAfterWorkload = reranker.getOperationalSnapshot();
    if (trial.operationalAfterWorkload.activeRequest || trial.operationalAfterWorkload.activeTask
        || trial.operationalAfterWorkload.queuedRequest || trial.operationalAfterWorkload.pendingWorkerRequests) {
      throw new Error('Retained snapshot was taken before production work drained');
    }
    trial.completed = true;
  } catch (error) {
    failure = error;
    trial.error = { name: error.name, message: error.message, reason: error.reason ?? null };
  } finally {
    if (sampler) {
      const samples = sampler.stop();
      trial.samples = samples.samples;
      trial.samplingErrors.push(...samples.errors);
      trial.lostSamples = samples.lostSamples;
    }
    if (reranker) {
      try { await reranker.close(); }
      catch (error) { failure ??= error; trial.error ??= { name: error.name, message: error.message }; }
      trial.operationalAfterClose = reranker.getOperationalSnapshot();
    }
    trial.remainingProcesses = await waitForOwnedExit(ledger);
    trial.ownedProcesses = ledger.inventory();
    trial.hostAfter = { availableMemoryMiB: process.availableMemory() / 1048576, load: os.loadavg() };
    trial.finishedAt = new Date().toISOString();
    const file = path.join(outputDirectory, 'pair-' + pair + '-' + arm + '.json');
    fs.writeFileSync(file, JSON.stringify(trial, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    const summary = summarizeWorkerTrial(trial);
    process.stdout.write(JSON.stringify({ phase: 'worker-probe-trial', receipt: file,
      sha256: sha256(fs.readFileSync(file)), summary, operationalFailure: Boolean(failure) }) + '\n');
  }
  if (failure || trial.remainingProcesses.length) {
    const error = failure ?? new Error('Owned LateOn worker remained after close');
    error.workerProbeTrial = trial;
    throw error;
  }
  return trial;
}

export async function runLateOnWorkerProbe({ configPath, outputDirectory }) {
  for (const name of ['NODE_OPTIONS', 'MALLOC_ARENA_MAX', 'SATORI_SEARCH_FLAGS', 'SATORI_PERF_TRACE']) {
    if (process.env[name]) throw new Error('Disallowed inherited probe override: ' + name);
  }
  const configBytes = fs.readFileSync(configPath);
  const config = JSON.parse(configBytes);
  if (config.scope !== 'constructor-execution-plan-worker-probe'
      || !path.isAbsolute(config.runtimeModule ?? '') || !path.isAbsolute(config.modelDirectory ?? '')
      || fs.existsSync(outputDirectory)) throw new Error('Fresh explicit worker-probe configuration required');
  const registeredBytes = fs.readFileSync(config.probeRegistrationPath);
  const registered = JSON.parse(registeredBytes);
  if (sha256(registeredBytes) !== config.probeRegistrationSha256
      || registered.repeats !== 3
      || JSON.stringify(registered.order) !== JSON.stringify([
        ['adaptive', 'single-session'], ['single-session', 'adaptive'], ['adaptive', 'single-session'],
      ])) throw new Error('Preregistered paired experiment changed');
  const inputBytes = fs.readFileSync(config.corpusPath);
  if (sha256(inputBytes) !== config.corpusSha256) throw new Error('Frozen current-v6 corpus changed');
  const corpus = JSON.parse(inputBytes);
  const registration = validateRegistration(JSON.parse(fs.readFileSync(config.registrationPath, 'utf8')));
  const workload = workerProbeWorkload(corpus, registration);
  fs.mkdirSync(outputDirectory, { mode: 0o700 });
  const report = { schemaVersion: 1, scope: config.scope, startedAt: new Date().toISOString(),
    configSha256: sha256(configBytes), corpusSha256: config.corpusSha256,
    probeRegistrationSha256: config.probeRegistrationSha256, trials: [],
    runtimeIdentity: config.runtimeIdentity, finalInstalledAcceptance: false };
  let failure;
  const oldReceiptPath = process.env.SATORI_LATEON_PLAN_RECEIPT_PATH;
  process.env.SATORI_LATEON_PLAN_RECEIPT_PATH = path.join(outputDirectory, 'actual-plans.jsonl');
  try {
    report.artifactsBefore = verifyArtifacts(config.artifacts);
    const { LateOnReranker } = await import(pathToFileURL(config.runtimeModule).href);
    const { resolveHostLateOnExecutionPlan } = await import(pathToFileURL(
      path.join(path.dirname(config.runtimeModule), 'lateon-execution-plan.js')).href);
    const runtime = { LateOnReranker, resolveHostLateOnExecutionPlan };
    for (let index = 0; index < registered.order.length; index++) {
      for (const arm of registered.order[index]) {
        try {
          report.trials.push(await runWorkerTrial({
            config, corpus, workload, arm, pair: index + 1, outputDirectory, runtime,
          }));
        } catch (error) {
          if (error.workerProbeTrial) report.trials.push(error.workerProbeTrial);
          throw error;
        }
      }
    }
  } catch (error) {
    failure = error;
    report.error = { name: error.name, message: error.message };
  } finally {
    if (oldReceiptPath === undefined) delete process.env.SATORI_LATEON_PLAN_RECEIPT_PATH;
    else process.env.SATORI_LATEON_PLAN_RECEIPT_PATH = oldReceiptPath;
    try { report.artifactsAfter = verifyArtifacts(config.artifacts); }
    catch (error) { failure ??= error; report.error ??= { message: error.message }; }
    report.finishedAt = new Date().toISOString();
    report.gate = assessWorkerProbe(report.trials, registration);
    if (failure) report.gate.passed = false;
    const reportPath = path.join(outputDirectory, 'probe.json');
    const summaryPath = path.join(outputDirectory, 'summary.json');
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    fs.writeFileSync(summaryPath, JSON.stringify({
      scope: report.scope, startedAt: report.startedAt, finishedAt: report.finishedAt,
      corpusSha256: config.corpusSha256, probeRegistrationSha256: config.probeRegistrationSha256,
      runtimeIdentity: config.runtimeIdentity, error: report.error ?? null,
      ...report.gate, reportSha256: sha256(fs.readFileSync(reportPath)),
      finalInstalledAcceptance: false,
    }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    process.stdout.write(JSON.stringify({ phase: 'worker-probe-finished', passed: report.gate.passed,
      receipt: summaryPath, sha256: sha256(fs.readFileSync(summaryPath)) }) + '\n');
  }
  if (failure) throw failure;
  if (!report.gate.passed) throw new Error('Preregistered worker-only gate failed');
  return report;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await runLateOnWorkerProbe(readRunArguments(process.argv.slice(2))); }
  catch (error) { process.stderr.write(error.message + '\n'); process.exitCode = 1; }
}
