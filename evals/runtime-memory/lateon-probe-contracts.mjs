import { isDeepStrictEqual } from 'node:util';
import { latencySummary, median } from './contracts.mjs';

export function validateProbeCorpus(corpus, registration) {
  if (corpus.schemaVersion !== 1 || corpus.workloadDigest !== registration.workloadDigest
      || !Array.isArray(corpus.cases) || corpus.cases.length !== 45) {
    throw new Error('Worker probe requires the frozen complete45 current-input corpus');
  }
  const expected = registration.workload.cleanCaseIds.three;
  const keys = corpus.cases.map((row) => row.key);
  if (!isDeepStrictEqual(keys, expected)) throw new Error('Worker probe case order or membership changed');
  for (const row of corpus.cases) {
    if (typeof row.query !== 'string' || !row.query.trim()
        || !Array.isArray(row.documents) || row.documents.length < 1 || row.documents.length > 24
        || row.documents.some((document) => typeof document !== 'string' || !document)
        || (row.identities !== null && (!Array.isArray(row.identities) || row.identities.length !== row.documents.length
          || row.identities.some((identity) => typeof identity !== 'string')))
        || !validProviderOutput(row.capturedResult, row.documents.length)) {
      throw new Error('Malformed frozen current-v6 input: ' + row.key);
    }
  }
  return corpus;
}

export function validProviderOutput(result, count) {
  return Array.isArray(result) && result.length === count
    && new Set(result.map((row) => row.index)).size === count
    && result.every((row) => Number.isSafeInteger(row.index) && row.index >= 0 && row.index < count
      && Number.isFinite(row.relevanceScore));
}

export function exactProviderOutput(actual, expected, count) {
  return validProviderOutput(actual, count) && validProviderOutput(expected, count)
    && isDeepStrictEqual(actual, expected);
}

export function workerProbeWorkload(corpus, registration) {
  validateProbeCorpus(corpus, registration);
  const byKey = new Map(corpus.cases.map((row) => [row.key, row]));
  const coldWaves = registration.workload.concurrency.map((wave) => ({
    id: wave.id, cases: wave.cases.map((key) => byKey.get(key)),
  }));
  const used = new Set(coldWaves.flatMap((wave) => wave.cases.map((row) => row.key)));
  return { coldWaves, remainingCold: corpus.cases.filter((row) => !used.has(row.key)),
    warmCases: corpus.cases, warmWaves: coldWaves };
}

export function summarizeWorkerTrial(trial) {
  const requests = (phase) => trial.requests.filter((row) => row.phase === phase);
  const waves = (phase) => trial.waves.filter((row) => row.phase === phase);
  const safeSummary = (rows, field) => rows.length ? latencySummary(rows.map((row) => row[field])) : null;
  const phases = {};
  for (const sample of trial.samples ?? []) {
    const phase = phases[sample.phase] ??= { samples: 0, peakPssMiB: 0, peakSwapPssMiB: 0 };
    phase.samples++;
    phase.peakPssMiB = Math.max(phase.peakPssMiB, sample.pssMiB);
    phase.peakSwapPssMiB = Math.max(phase.peakSwapPssMiB, sample.swapPssMiB);
  }
  return {
    arm: trial.arm, pair: trial.pair, readyMs: trial.readyMs ?? null,
    actualPlans: trial.actualPlans, retainedPssMiB: trial.retained?.pssMiB ?? null,
    peakPssMiB: trial.samples?.length ? Math.max(...trial.samples.map((row) => row.pssMiB)) : null,
    phases, warm: safeSummary(requests('warm'), 'elapsedMs'),
    coldConcurrentRequests: safeSummary(requests('cold-wave'), 'elapsedMs'),
    coldWaves: safeSummary(waves('cold-wave'), 'elapsedMs'),
    warmConcurrentRequests: safeSummary(requests('warm-wave'), 'elapsedMs'),
    warmWaves: safeSummary(waves('warm-wave'), 'elapsedMs'),
    outputEquality: trial.requests.every((row) => row.outputEqual === true),
    remainingProcesses: trial.remainingProcesses ?? [],
  };
}

export function assessWorkerProbe(trials, registration) {
  const failures = [];
  const summaries = trials.map(summarizeWorkerTrial);
  const add = (code, details) => failures.push({ code, details });
  const warmKeys = registration?.workload?.cleanCaseIds?.three ?? [];
  const waveKeys = registration?.workload?.concurrency?.flatMap((wave) => wave.cases) ?? [];
  const coldRemaining = warmKeys.filter((key) => !waveKeys.includes(key));
  if (warmKeys.length !== 45 || waveKeys.length !== 27) add('missing_registered_workload', null);
  for (const arm of ['adaptive', 'single-session']) {
    const rows = trials.filter((row) => row.arm === arm);
    if (rows.length !== 3 || new Set(rows.map((row) => row.pair)).size !== 3
        || rows.some((row) => ![1, 2, 3].includes(row.pair))) add('three_complete_pairs_required', arm);
  }
  for (const trial of trials) {
    const identity = trial.arm + '/' + trial.pair;
    if (!trial.completed || trial.error || trial.remainingProcesses?.length
        || trial.samplingErrors?.length || trial.lostSamples !== 0
        || !trial.samples?.length || trial.samples.some((sample) => !sample.complete)) {
      add('trial_or_process_evidence_incomplete', identity);
    }
    if (trial.actualPlans?.length !== 1
        || trial.actualPlans.some((plan) => plan.encoderSessions !== trial.selectedPlan.encoderSessions
          || plan.intraOpThreads !== trial.selectedPlan.intraOpThreads)) {
      add('actual_initialization_plan_mismatch', identity);
    }
    const counts = Object.fromEntries(['cold-wave', 'remaining-cold', 'warm', 'warm-wave'].map((phase) =>
      [phase, trial.requests.filter((row) => row.phase === phase).length]));
    if (!isDeepStrictEqual(counts, { 'cold-wave': 27, 'remaining-cold': 18, warm: 45, 'warm-wave': 27 })
        || trial.waves.filter((row) => row.phase === 'cold-wave').length !== 9
        || trial.waves.filter((row) => row.phase === 'warm-wave').length !== 9) add('worker_workload_incomplete', identity);
    for (const [phase, expected] of [['cold-wave', waveKeys], ['remaining-cold', coldRemaining], ['warm', warmKeys], ['warm-wave', waveKeys]]) {
      const observed = trial.requests.filter((row) => row.phase === phase).map((row) => row.key).sort();
      if (!isDeepStrictEqual(observed, [...expected].sort())) add('case_identity_changed', { identity, phase });
    }
    if (trial.requests.some((row) => !row.ok || !row.outputEqual)) add('exact_score_or_rank_mismatch', identity);
    const summary = summaries.find((row) => row.arm === trial.arm && row.pair === trial.pair);
    if (trial.arm === 'single-session') {
      if (!trial.retained?.complete || !Number.isFinite(summary.retainedPssMiB)
          || summary.retainedPssMiB > 235) add('retained_worker_over235MiB', { identity, pssMiB: summary.retainedPssMiB });
      if (!summary.warm || summary.warm.p50Ms > 500) add('warm_p50_over500ms', identity);
    }
  }
  const comparisons = [];
  for (const metric of ['coldConcurrentRequests', 'coldWaves', 'warmConcurrentRequests', 'warmWaves']) {
    const control = summaries.filter((row) => row.arm === 'adaptive').map((row) => row[metric]?.p95Ms);
    const treatment = summaries.filter((row) => row.arm === 'single-session').map((row) => row[metric]?.p95Ms);
    if (control.length !== 3 || treatment.length !== 3
        || [...control, ...treatment].some((value) => !Number.isFinite(value))) {
      add('missing_concurrency_metric', metric);
      continue;
    }
    const baselineMedianMs = median(control);
    const treatmentMedianMs = median(treatment);
    const passed = treatmentMedianMs <= baselineMedianMs;
    comparisons.push({ metric, baselinePerTrialP95Ms: control, treatmentPerTrialP95Ms: treatment,
      baselineMedianMs, treatmentMedianMs, deltaMs: treatmentMedianMs - baselineMedianMs, passed });
    if (!passed) add('concurrency_regression', metric);
  }
  return { passed: failures.length === 0, scope: 'Worker-only constructor treatment gate', failures, summaries, comparisons };
}
