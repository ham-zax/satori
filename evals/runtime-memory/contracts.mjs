import { parkedTransportFailures } from './diagnostics.mjs';

function freeze(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

// Registered before Phase 2 measurements. Do not change aggregation or limits
// after seeing a run. Historical Phase 1 medians are not acceptance baselines.
export const ACCEPTANCE = freeze({
  schemaVersion: 1,
  baselineSourceHead: '1747421f0e0786030d6a316b3f7ec724180dfa29',
  platforms: ['linux-x64', 'linux-arm64'],
  repeats: 3,
  sampleIntervalMs: 200,
  connectedIdleAfterMs: 120_000,
  connectedIdlePssMiB: 40,
  warmCleanQueryP50Ms: 500,
  firstRankedWakeAnswerMs: 2_000,
  scenarios: {
    single: { clients: 1, roots: 1, activePeakPssMiB: 650 },
    three: { clients: 3, roots: 3, activePeakPssMiB: 750 },
  },
  concurrency: {
    pairs: 3,
    requestMetric: 'median of per-trial request p95',
    waveMetric: 'median of per-trial wave p95',
    rule: 'candidate <= paired Phase 1 baseline for both metrics; no tolerance',
    plans: 'exact match unless changing the execution plan is the preregistered treatment',
  },
  memoryScope: 'Sum PSS over every unique owned process; include bootstrap and wake peaks. Never sum worker-thread RSS as separate processes.',
  wakeScope: 'Single wake: that ranked answer. Simultaneous wake: earliest ranked answer. Preserve and report every request and wave latency.',
});

// A prospective combined treatment, not a waiver for the failed component
// studies. Only session/thread topology may differ; model identity never may.
export const NATIVE_ENGINE_SINGLE_SESSION_TREATMENT = freeze({
  kind: 'native-engine-single-session-v1',
  baseline: 'adaptive',
  candidate: { encoderSessions: 1, intraOpThreads: { maximum: 4, basis: 'observed-engine-affinity-cpus' } },
  invariantFields: ['profileId', 'profileDigest', 'modelRevision'],
});

export const NATIVE_WORKER_SINGLE_SESSION_TREATMENT = freeze({
  kind: 'native-worker-single-session-v1',
  baseline: 'adaptive',
  candidate: {
    encoderSessions: 1,
    intraOpThreads: 1,
    concurrentCallers: { maximum: 4, basis: 'observed-engine-affinity-cpus' },
    cpuMemArena: true,
    affinityCpuCount: 'observed-engine-affinity-cpus',
  },
  invariantFields: ['profileId', 'profileDigest', 'modelRevision'],
});

export function validateInferencePlanTreatment(value) {
  if (value === undefined || value === null) return null;
  const serialized = JSON.stringify(value);
  for (const declaration of [NATIVE_ENGINE_SINGLE_SESSION_TREATMENT, NATIVE_WORKER_SINGLE_SESSION_TREATMENT]) {
    if (serialized === JSON.stringify(declaration)) return declaration;
  }
  throw new Error('Inference-plan treatment declaration is invalid');
}

const finite = (value) => Number.isFinite(value) && value >= 0;
const positiveInteger = (value) => Number.isSafeInteger(value) && value > 0;
export function normalizeExecutionPlan(plan) {
  if (!plan || !positiveInteger(plan.encoderSessions) || !positiveInteger(plan.intraOpThreads)
      || typeof plan.profileId !== 'string' || !plan.profileId
      || !/^[a-f0-9]{64}$/.test(plan.profileDigest ?? '')
      || typeof plan.modelRevision !== 'string' || !plan.modelRevision) return null;
  const identity = {
    encoderSessions: plan.encoderSessions, intraOpThreads: plan.intraOpThreads,
    profileId: plan.profileId, profileDigest: plan.profileDigest, modelRevision: plan.modelRevision,
  };
  const { concurrentCallers, cpuMemArena, affinityCpuCount } = plan;
  if (!['concurrentCallers', 'cpuMemArena', 'affinityCpuCount'].some(field => Object.hasOwn(plan, field))) return identity;
  if (!positiveInteger(concurrentCallers) || typeof cpuMemArena !== 'boolean' || !positiveInteger(affinityCpuCount)) return null;
  return { ...identity, concurrentCallers, cpuMemArena, affinityCpuCount };
}
function planKeys(plans) {
  if (!Array.isArray(plans) || !plans.length) return null;
  const normalized = plans.map(normalizeExecutionPlan);
  return normalized.includes(null) ? null : [...new Set(normalized.map(plan => JSON.stringify(plan)))].sort();
}
function modelKeys(plans) {
  return [...new Set(plans.map(plan => JSON.stringify({
    profileId: plan.profileId, profileDigest: plan.profileDigest, modelRevision: plan.modelRevision,
  })))].sort();
}

export function assessDeclaredCandidatePlans(trial, declaration) {
  const failures = [];
  try { declaration = validateInferencePlanTreatment(declaration); }
  catch (error) { return [{ code: 'invalid_inference_plan_treatment', reason: error.message }]; }
  if (!declaration) return failures;
  const plans = planKeys(trial.inferencePlans);
  const rows = trial.planReceipt?.rows;
  const actual = planKeys(rows);
  if (!plans || !actual || JSON.stringify(plans) !== JSON.stringify(actual)) {
    return [{ code: 'candidate_initialization_receipt_mismatch' }];
  }
  const nativeWorker = declaration === NATIVE_WORKER_SINGLE_SESSION_TREATMENT;
  const engines = trial.engineHistory ?? [];
  const enginesByPid = new Map(engines.map(engine => [engine.pid, engine]));
  if (!engines.length || engines.length !== enginesByPid.size
      || new Set(engines.map(engine => engine.epoch)).size !== engines.length
      || (nativeWorker && engines.some(engine => !positiveInteger(engine.epoch)))) {
    return [{ code: 'invalid_candidate_engine_history' }];
  }
  const processes = (trial.samples ?? []).flatMap(sample => sample.processes ?? []);
  const sameBirth = (engine, process) =>
    engine.bootId === process.bootId && engine.processStartTime === process.startTime;
  if (nativeWorker) {
    for (const process of processes.filter(process => process.role === 'engine')) {
      const engine = enginesByPid.get(process.pid);
      if (!engine || !sameBirth(engine, process)) {
        return [{ code: 'unattested_candidate_engine_sample', enginePid: process.pid }];
      }
    }
    if (trial.wakes?.length) {
      const wake = trial.afterWakeStatus?.engine;
      const engine = enginesByPid.get(wake?.pid);
      if (!engine || engine.epoch !== wake.epoch || engine.bootId !== wake.bootId
          || engine.processStartTime !== wake.processStartTime
          || trial.parkEvidence?.some(park => wake.epoch <= park.previousEngine?.epoch)) {
        failures.push({ code: 'unattested_candidate_wake_engine' });
      }
    }
  }
  const receiptPids = new Set(rows.map(row => row.enginePid));
  for (const engine of engines) {
    if (!receiptPids.has(engine.pid)) {
      failures.push({ code: 'missing_candidate_engine_initialization_receipt', enginePid: engine.pid, epoch: engine.epoch });
    }
  }
  if (modelKeys(trial.inferencePlans).length !== 1) failures.push({ code: 'candidate_model_identity_changed' });
  for (const row of rows) {
    if (!positiveInteger(row.enginePid) || !positiveInteger(row.workerPid) || !positiveInteger(row.sequence)) {
      failures.push({ code: 'invalid_candidate_initialization_identity' });
      continue;
    }
    // The wake query can finish before the sampler learns the new engine's role.
    // Bind those samples to the broker's attested PID, boot ID and start time.
    const engine = enginesByPid.get(row.enginePid);
    const observed = processes
      .filter(process => process.pid === row.enginePid && engine && (
        process.role === 'engine'
        || (process.role === 'other' && sameBirth(engine, process))
      ));
    const cpuCounts = new Set(observed.map(process => process.affinityCpuCount));
    if (!observed.length || cpuCounts.size !== 1
        || observed.some(process => !sameBirth(engine, process)
          || typeof process.bootId !== 'string' || !process.bootId
          || typeof process.startTime !== 'string' || !/^\d+$/.test(process.startTime)
          || !positiveInteger(process.affinityCpuCount))) {
      failures.push({ code: 'unattested_candidate_engine_affinity', enginePid: row.enginePid });
      continue;
    }
    const { affinityCpuCount } = observed[0];
    const expected = nativeWorker ? {
      encoderSessions: declaration.candidate.encoderSessions,
      intraOpThreads: declaration.candidate.intraOpThreads,
      concurrentCallers: Math.min(declaration.candidate.concurrentCallers.maximum, affinityCpuCount),
      cpuMemArena: declaration.candidate.cpuMemArena,
      affinityCpuCount,
    } : {
      encoderSessions: declaration.candidate.encoderSessions,
      intraOpThreads: Math.min(declaration.candidate.intraOpThreads.maximum, affinityCpuCount),
    };
    const actual = Object.fromEntries(Object.keys(expected).map(field => [field, row[field]]));
    if (Object.keys(expected).some(field => actual[field] !== expected[field])) {
      failures.push({ code: 'candidate_execution_plan_not_declared', enginePid: row.enginePid,
        expected, actual });
    }
  }
  return failures;
}
export function quantile(values, fraction) {
  if (!values.length || values.some((value) => !finite(value)) || !(fraction > 0 && fraction <= 1)) {
    throw new Error('Quantiles require a nonempty finite sample set');
  }
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * fraction) - 1];
}
export function median(values) {
  if (!values.length || values.some((value) => !finite(value))) throw new Error('Median requires finite observations');
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[index] : (sorted[index - 1] + sorted[index]) / 2;
}
export function latencySummary(values) {
  return { samples: values.length, p50Ms: quantile(values, 0.5), p95Ms: quantile(values, 0.95), maxMs: Math.max(...values) };
}

function validRequest(request) {
  return request.ok === true && request.ranked === true && finite(request.elapsedMs);
}

function verifiedSeed(trial, registration) {
  if (trial.seedCondition !== registration.seedCondition) return false;
  if (registration.seedCondition === undefined) return true;
  return registration.seedCondition === 'valid' && trial.seedSnapshots?.verified === true;
}

export function assessTrial(trial, registration, { enforceTargets = true } = {}) {
  const failures = [];
  const fail = (code, details) => failures.push({ code, ...(details === undefined ? {} : { details }) });
  const scenario = ACCEPTANCE.scenarios[trial.scenario];
  if (!scenario) return { passed: false, failures: [{ code: 'unknown_scenario' }] };
  if (trial.clients !== scenario.clients || trial.roots !== scenario.roots) fail('scenario_scope_changed');
  if (trial.sampleIntervalMs !== ACCEPTANCE.sampleIntervalMs) fail('sample_interval_changed');
  if (trial.workloadDigest !== registration.workloadDigest) fail('workload_changed');
  if (!verifiedSeed(trial, registration)) fail('not_verified_steady_state');
  if (trial.completed !== true) fail('trial_incomplete');
  if (!Array.isArray(trial.protocolErrors) || trial.protocolErrors.length) fail('protocol_errors', trial.protocolErrors);
  if (!Array.isArray(trial.remainingProcesses) || trial.remainingProcesses.length) fail('owned_processes_remain', trial.remainingProcesses);
  if (trial.samplingErrors?.length || trial.lostSamples !== 0) fail('sampling_loss');

  const samples = Array.isArray(trial.samples) ? trial.samples : [];
  if (!samples.length) fail('no_process_samples');
  for (const sample of samples) {
    const processes = sample.processes ?? [];
    const identities = processes.map((row) => row.bootId + ':' + row.pid + ':' + row.startTime);
    const total = processes.reduce((sum, row) => sum + row.pssKiB, 0) / 1024;
    if (!sample.complete || !finite(sample.pssMiB) || !finite(total)
        || sample.pssMiB !== total || new Set(identities).size !== identities.length) {
      fail('incomplete_process_sample', { at: sample.at, phase: sample.phase, errors: sample.errors });
    }
  }
  const active = samples.filter((sample) => !['parked', 'cleanup'].includes(sample.phase));
  const requiredPhases = ['bootstrap', 'clean', 'wake'];
  for (const phase of requiredPhases) {
    if (!active.some((sample) => sample.phase === phase && sample.processes?.length)) fail('missing_phase_samples', phase);
  }
  const activePeakPssMiB = active.length ? Math.max(...active.map((sample) => sample.pssMiB)) : null;
  if (enforceTargets && (!finite(activePeakPssMiB) || activePeakPssMiB > scenario.activePeakPssMiB)) {
    fail('active_pss_budget', { actualMiB: activePeakPssMiB, limitMiB: scenario.activePeakPssMiB });
  }

  const expectedClean = registration.cleanCaseIds?.[trial.scenario] ?? [];
  const clean = trial.cleanRequests ?? [];
  const observedClean = clean.map((request) => request.caseId);
  if (!expectedClean.length || JSON.stringify(observedClean) !== JSON.stringify(expectedClean)) fail('clean_workload_changed');
  if (!clean.length || clean.some((request) => !validRequest(request))) fail('clean_query_failure');
  const cleanLatency = clean.length && clean.every((request) => finite(request.elapsedMs))
    ? latencySummary(clean.map((request) => request.elapsedMs)) : null;
  if (enforceTargets && (!cleanLatency || cleanLatency.p50Ms > ACCEPTANCE.warmCleanQueryP50Ms)) {
    fail('warm_query_latency', cleanLatency);
  }

  const qualification = trial.qualification ?? [];
  if (JSON.stringify(qualification.map((row) => row.caseId)) !== JSON.stringify(expectedClean)
      || qualification.some((row) => row.failed || row.rerankApplied !== true || row.rerankerFailures || row.rerankerTimeouts)) fail('quality_or_provider_qualification_failed');

  const wakes = trial.wakes ?? [];
  if (!Number.isSafeInteger(registration.wakesPerTrial) || registration.wakesPerTrial < 1
      || wakes.length !== registration.wakesPerTrial) fail('wake_cycle_count_changed');
  if (JSON.stringify(wakes.map((wake) => wake.mode)) !== JSON.stringify(registration.wakeModes?.[trial.scenario])) fail('wake_mode_changed');
  const wakeSummaries = [];
  for (const wake of wakes) {
    const requests = wake.requests ?? [];
    const expectedCount = wake.mode === 'single' ? 1 : wake.mode === 'simultaneous' ? scenario.clients : 0;
    if (!expectedCount || requests.length !== expectedCount || requests.some((request) => !validRequest(request))) {
      fail('wake_query_failure', { cycle: wake.cycle, requests });
    }
    const ranked = requests.filter(validRequest);
    const firstRankedMs = ranked.length && ranked.every((request) => finite(request.answerAfterWakeMs))
      ? Math.min(...ranked.map((request) => request.answerAfterWakeMs)) : null;
    if (enforceTargets && (!finite(firstRankedMs) || firstRankedMs > ACCEPTANCE.firstRankedWakeAnswerMs)) {
      fail('first_ranked_wake_latency', { cycle: wake.cycle, firstRankedMs });
    }
    wakeSummaries.push({
      cycle: wake.cycle, mode: wake.mode, firstRankedMs,
      requests: requests.length && requests.every((request) => finite(request.elapsedMs))
        ? latencySummary(requests.map((request) => request.elapsedMs)) : null,
      waveMs: wake.waveMs,
    });
  }

  const parked = samples.filter((sample) =>
    sample.phase === 'parked' && sample.idleElapsedMs >= ACCEPTANCE.connectedIdleAfterMs);
  if (enforceTargets && !parked.length) fail('no_connected_120_second_park_samples');
  if (enforceTargets && samples.some((sample) => sample.idleElapsedMs >= ACCEPTANCE.connectedIdleAfterMs && sample.phase !== 'parked')) fail('engine_not_parked_after_120_seconds');
  for (const sample of parked) {
    if (sample.pssMiB > ACCEPTANCE.connectedIdlePssMiB) fail('parked_pss_budget', { at: sample.at, pssMiB: sample.pssMiB });
    if (!sample.processes.length || sample.processes.some((row) => !['broker', 'native-relay'].includes(row.role)
      || !trial.nativeExecutable || row.executable !== trial.nativeExecutable)) {
      fail('non_native_process_while_parked', { at: sample.at, roles: sample.processes.map((row) => row.role) });
    }
  }
  if (enforceTargets) {
    const evidence = trial.parkEvidence ?? [];
    if (evidence.length !== registration.wakesPerTrial) fail('missing_park_evidence');
    for (const park of evidence) {
      if (!park.status) { fail('missing_park_status'); continue; }
      for (const reason of parkedTransportFailures(park.status, { expectedSessions: scenario.clients })) fail(reason);
      for (const key of ['engineIdentityGone', 'engineGroupGone', 'leasesGone', 'frontendIdentitiesUnchanged']) {
        if (park[key] !== true) fail('park_ownership_not_proved', key);
      }
      const last = park.status.lastHibernate;
      if (!last?.drain || last.drain.sessions !== scenario.clients || last.drain.operations !== 0
          || last.drain.activeToolCalls !== 0 || last.drain.watchParityReady !== true) {
        fail('missing_prepared_drain_receipt');
      }
      const prior = park.previousEngine;
      if (!prior || !last || prior.epoch !== last.epoch || prior.pid !== last.engine?.pid
          || prior.bootId !== last.engine?.bootId || prior.processStartTime !== last.engine?.processStartTime) {
        fail('park_engine_identity_changed');
      }
      if (park.status.watches.some((watch) => watch.coverageLost)) fail('watch_coverage_lost_while_parked');
    }
  }
  if (enforceTargets) failures.push(...assessDeclaredCandidatePlans(trial, registration.inferencePlanTreatment));
  return {
    passed: failures.length === 0, failures, activePeakPssMiB, cleanLatency, wakes: wakeSummaries,
    parkedPssMiB: parked.length ? { samples: parked.length, median: median(parked.map((row) => row.pssMiB)), max: Math.max(...parked.map((row) => row.pssMiB)) } : null,
    phasePeaksMiB: Object.fromEntries([...new Set(samples.map((row) => row.phase))].map((phase) =>
      [phase, Math.max(...samples.filter((row) => row.phase === phase).map((row) => row.pssMiB))])),
  };
}

function concurrencyMetrics(trial, expectedWaves) {
  const waves = trial.concurrentWaves ?? [];
  if (!waves.length || waves.length !== expectedWaves.length
      || waves.some((wave, index) => {
        const expected = expectedWaves[index];
        return wave.id !== expected.id || !finite(wave.elapsedMs) || wave.requests?.length !== expected.cases.length
          || wave.requests.some((request, client) => request.caseId !== expected.cases[client] || !validRequest(request));
      })) {
    throw new Error('Concurrent workload or successful response count changed');
  }
  return {
    requests: latencySummary(waves.flatMap((wave) => wave.requests.map((request) => request.elapsedMs))),
    waves: latencySummary(waves.map((wave) => wave.elapsedMs)),
  };
}

export function compareConcurrency({ baseline, candidate, registration }) {
  const failures = [];
  if (baseline.length !== ACCEPTANCE.repeats || candidate.length !== ACCEPTANCE.repeats) {
    return { passed: false, failures: [{ code: 'concurrent_pair_count_changed' }] };
  }
  const expectedWaves = registration.workload?.concurrency;
  if (!Array.isArray(expectedWaves) || expectedWaves.length !== registration.concurrentWaves) {
    return { passed: false, failures: [{ code: 'concurrent_workload_invalid' }] };
  }
  const pairs = [];
  for (let index = 0; index < ACCEPTANCE.repeats; index++) {
    const control = baseline[index];
    const treatment = candidate[index];
    try {
      if (control.pair !== index + 1 || treatment.pair !== index + 1
          || !verifiedSeed(control, registration) || !verifiedSeed(treatment, registration)
          || control.workloadDigest !== registration.workloadDigest || treatment.workloadDigest !== registration.workloadDigest
          || control.scenario !== 'three' || treatment.scenario !== 'three') {
        throw new Error('Concurrent pair identity or workload changed');
      }
      if (!['platform', 'architecture', 'kernel', 'node', 'cpu', 'availableParallelism']
        .every(field => control.host?.[field] !== undefined && control.host[field] === treatment.host?.[field])) {
        throw new Error('Concurrent pair host configuration changed');
      }
      let declaration;
      try { declaration = validateInferencePlanTreatment(registration.inferencePlanTreatment); }
      catch (error) {
        failures.push({ code: 'invalid_inference_plan_treatment', pair: index + 1, reason: error.message });
      }
      const controlPlans = planKeys(control.inferencePlans);
      const treatmentPlans = planKeys(treatment.inferencePlans);
      const plansMatched = controlPlans !== null && treatmentPlans !== null
        && JSON.stringify(controlPlans) === JSON.stringify(treatmentPlans);
      if (!controlPlans || !treatmentPlans || (!plansMatched && !declaration)) {
        failures.push({ code: 'unmatched_or_missing_inference_plan', pair: index + 1 });
      }
      if (controlPlans && treatmentPlans
          && (modelKeys(control.inferencePlans).length !== 1
            || JSON.stringify(modelKeys(control.inferencePlans)) !== JSON.stringify(modelKeys(treatment.inferencePlans)))) {
        failures.push({ code: 'inference_plan_model_identity_mismatch', pair: index + 1 });
      }
      if (declaration) failures.push(...assessDeclaredCandidatePlans(treatment, declaration)
        .map(failure => ({ ...failure, pair: index + 1 })));
      pairs.push({
        pair: index + 1, plansMatched,
        baseline: concurrencyMetrics(control, expectedWaves),
        candidate: concurrencyMetrics(treatment, expectedWaves),
      });
    } catch (error) { failures.push({ code: 'concurrent_workload_invalid', pair: index + 1, reason: error.message }); }
  }
  if (pairs.length !== ACCEPTANCE.repeats) return { passed: false, failures, pairs };
  const metrics = {};
  for (const metric of ['requests', 'waves']) {
    const control = median(pairs.map((pair) => pair.baseline[metric].p95Ms));
    const treatment = median(pairs.map((pair) => pair.candidate[metric].p95Ms));
    metrics[metric] = { baselineMedianTrialP95Ms: control, candidateMedianTrialP95Ms: treatment };
    if (treatment > control) failures.push({ code: 'concurrent_' + metric + '_p95_regression', ...metrics[metric] });
  }
  return { passed: failures.length === 0, failures, pairs, metrics };
}
