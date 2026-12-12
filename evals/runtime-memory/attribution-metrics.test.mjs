import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifySmapsMapping,
  parseMallocInfoSummary,
  parseSmapsGrouped,
  parseSmapsRollup,
  summarizeNumericValues,
  summarizeRequiredNumericValues,
  validateProductionTrialInvariants,
  validateScenarioSummaryInvariants,
} from './attribution-metrics.mjs';

test('parseSmapsRollup extracts MiB memory counters without summing overlapping fields', () => {
  const sample = [
    '55b8a8000000-7ffd00000000 ---p 00000000 00:00 0 [rollup]',
    'Rss:              204800 kB',
    'Pss:              153600 kB',
    'Pss_Anon:         102400 kB',
    'Pss_File:          49152 kB',
    'Pss_Shmem:          2048 kB',
    'Shared_Clean:      51200 kB',
    'Shared_Dirty:       1024 kB',
    'Private_Clean:      4096 kB',
    'Private_Dirty:    100352 kB',
    'Swap:               2048 kB',
    'SwapPss:            1024 kB',
  ].join('\n');
  const parsed = parseSmapsRollup(sample);
  assert.equal(parsed.rssMiB, 200);
  assert.equal(parsed.pssMiB, 150);
  assert.equal(parsed.pssAnonMiB, 100);
  assert.equal(parsed.pssFileMiB, 48);
  assert.equal(parsed.pssShmemMiB, 2);
  assert.equal(parsed.privateDirtyMiB, 98);
  assert.equal(parsed.swapPssMiB, 1);
});

test('parseSmapsGrouped separates virtual reservations from resident PSS by library category', () => {
  const sample = [
    '7f0000000000-7f0280000000 ---p 00000000 00:00 0',
    'Size:           10485760 kB',
    'Rss:                   0 kB',
    'Pss:                   0 kB',
    'Private_Dirty:         0 kB',
    'Private_Clean:         0 kB',
    'Shared_Clean:          0 kB',
    'Shared_Dirty:          0 kB',
    'SwapPss:               0 kB',
    '7f1000000000-7f1008000000 r-xp 00000000 08:10 123 /tmp/app/node_modules/@lancedb/lancedb-linux-x64-gnu/lancedb.linux-x64-gnu.node',
    'Size:             131072 kB',
    'Rss:               65536 kB',
    'Pss:               65536 kB',
    'Private_Dirty:      4096 kB',
    'Private_Clean:     61440 kB',
    'Shared_Clean:          0 kB',
    'Shared_Dirty:          0 kB',
    'SwapPss:               0 kB',
    '550000000000-550004000000 rw-p 00000000 00:00 0 [heap]',
    'Size:              65536 kB',
    'Rss:               32768 kB',
    'Pss:               32768 kB',
    'Private_Dirty:     32768 kB',
    'Private_Clean:         0 kB',
    'Shared_Clean:          0 kB',
    'Shared_Dirty:          0 kB',
    'SwapPss:               0 kB',
  ].join('\n');
  const { grouped, topMappings } = parseSmapsGrouped(sample);
  assert.equal(grouped['anon-rw'].sizeMiB, 10240);
  assert.equal(grouped['anon-rw'].pssMiB, 0);
  assert.equal(grouped['lancedb-native'].pssMiB, 64);
  assert.equal(grouped['lancedb-native'].privateCleanMiB, 60);
  assert.equal(grouped.heap.pssMiB, 32);
  assert.equal(topMappings[0].category, 'lancedb-native');
  assert.equal(classifySmapsMapping('/home/user/.satori/models/potion/model.safetensors', 'r--p'), 'model-files');
});

test('parseMallocInfoSummary aggregates multi-arena glibc totals accurately', () => {
  const xml = [
    '<malloc version="1">',
    '<heap nr="0">',
    '<total type="fast" count="2" size="1048576"/>',
    '<total type="rest" count="4" size="3145728"/>',
    '<system type="current" size="10485760"/>',
    '<system type="max" size="12582912"/>',
    '</heap>',
    '<heap nr="1">',
    '<total type="fast" count="1" size="1048576"/>',
    '<total type="rest" count="2" size="5242880"/>',
    '<system type="current" size="8388608"/>',
    '<system type="max" size="8388608"/>',
    '</heap>',
    '<total type="mmap" count="3" size="16777216"/>',
    '<system type="current" size="18874368"/>',
    '</malloc>',
  ].join('');
  const summary = parseMallocInfoSummary(xml);
  assert.equal(summary.arenaCount, 2);
  assert.equal(summary.nonEmptyArenas, 2);
  assert.equal(summary.totalFastMiB, 2);
  assert.equal(summary.totalRestMiB, 8);
  assert.equal(summary.totalFreeInArenasMiB, 10);
  assert.equal(summary.totalSystemMiB, 18);
  assert.equal(summary.totalMmapMiB, 16);
});

test('summarizeNumericValues computes median, min, max and preserves individual values', () => {
  const summary = summarizeNumericValues([105.4, 98.2, 101.6]);
  assert.deepEqual(summary, { median: 101.6, min: 98.2, max: 105.4, values: [105.4, 98.2, 101.6] });
});

test('summarizeRequiredNumericValues rejects missing or non-finite trial values instead of silently filtering', () => {
  assert.throws(
    () => summarizeRequiredNumericValues([932.72, null, 930.68], 3, 'activePeakPssMiB'),
    /activePeakPssMiB/,
  );
  assert.throws(
    () => summarizeRequiredNumericValues([932.72, 946.5], 3, 'activePeakPssMiB'),
    /activePeakPssMiB/,
  );
  const ok = summarizeRequiredNumericValues([932.72, 946.5, 930.68], 3, 'activePeakPssMiB');
  assert.deepEqual(ok, { median: 932.72, min: 930.68, max: 946.5, values: [932.72, 946.5, 930.68] });
});

test('validateProductionTrialInvariants catches active peak below milestone, role mismatch, incomplete sample, and unranked query', () => {
  const validTrial = {
    scenario: 'single',
    samplingErrors: [],
    lostSamples: 0,
    samples: [
      {
        complete: true,
        phase: 'clean',
        pssMiB: 720.5,
        processes: [
          { role: 'engine', pssKiB: 400 * 1024 },
          { role: 'lateon', pssKiB: 320.5 * 1024 },
        ],
      },
      {
        complete: true,
        phase: 'parked',
        idleElapsedMs: 125000,
        pssMiB: 2.5,
        processes: [{ role: 'broker', pssKiB: 2.5 * 1024 }],
      },
    ],
    activePeakPssMiB: 720.5,
    activePeakByRole: { engine: 400, lateon: 320.5 },
    milestones: {
      connectedIdle: { pssMiB: 90, byRole: { engine: 90 } },
      postBurst: { pssMiB: 720.5, byRole: { engine: 400, lateon: 320.5 } },
    },
    cleanRequests: [{ caseId: 'trufflehog/th1', ok: true, ranked: true, elapsedMs: 400 }],
    qualificationRequests: [{ caseId: 'trufflehog/th1', failed: false, rerankApplied: true, rerankerFailures: 0, rerankerTimeouts: 0 }],
    wakeRequests: [{ caseId: 'trufflehog/th1', ok: true, ranked: true, elapsedMs: 1800 }],
    parkedVerified: true,
    remainingProcesses: [],
  };
  assert.deepEqual(validateProductionTrialInvariants(validTrial), []);

  // Active peak < postBurst milestone (regression for the 930.68 vs 932.72 bug)
  const peakBelowMilestone = { ...validTrial, activePeakPssMiB: 710.0 };
  assert.ok(validateProductionTrialInvariants(peakBelowMilestone).some((f) => f.code === 'active_peak_below_milestone'));

  // Role sum does not match active peak PSS
  const roleMismatch = { ...validTrial, activePeakByRole: { engine: 300, lateon: 320.5 } };
  assert.ok(validateProductionTrialInvariants(roleMismatch).some((f) => f.code === 'peak_role_sum_mismatch'));

  // Incomplete sample cannot pass
  const incompleteSample = {
    ...validTrial,
    samples: [{ ...validTrial.samples[0], complete: false }, validTrial.samples[1]],
  };
  assert.ok(validateProductionTrialInvariants(incompleteSample).some((f) => f.code === 'incomplete_sample'));

  // Unranked query cannot pass
  const unranked = {
    ...validTrial,
    cleanRequests: [{ caseId: 'trufflehog/th1', ok: true, ranked: false, elapsedMs: 400 }],
  };
  assert.ok(validateProductionTrialInvariants(unranked).some((f) => f.code === 'unranked_or_failed_request'));
});

test('validateScenarioSummaryInvariants catches mismatched median vs individual trial values', () => {
  const badSummary = {
    activePeakPssMiB: { median: 932.72, min: 930.68, max: 946.5, values: [930.68, 946.5, 930.68] },
    parkedMedianPssMiB: { median: 3.65, min: 3.63, max: 3.67, values: [3.67, 3.63, 3.65] },
    warmP50Ms: { median: 557.16, min: 502.75, max: 627.39, values: [502.75, 557.16, 627.39] },
    wakeFirstRankedMs: { median: 2199.78, min: 2042.91, max: 2533.47, values: [2042.91, 2533.47, 2199.78] },
    trials: [{ activePeakPssMiB: 930.68 }, { activePeakPssMiB: 946.5 }, { activePeakPssMiB: 930.68 }],
  };
  assert.ok(validateScenarioSummaryInvariants(badSummary, 3).some((f) => f.code === 'summary_median_mismatch'));
});
