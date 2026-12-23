import assert from 'node:assert/strict';
import test from 'node:test';
import {
  validateProductionTrialInvariants,
} from './attribution-metrics.mjs';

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
