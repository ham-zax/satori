import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';

const record = value => value && typeof value === 'object'
  && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
const json = value => value === null || typeof value === 'string' || typeof value === 'boolean'
  || Number.isFinite(value) || (Array.isArray(value) && [...value].every(json))
  || (record(value) && Reflect.ownKeys(value).every(key => typeof key === 'string' && json(value[key])));

function requireCases(label, observations, ids) {
  assert(record(observations) && Object.keys(observations).length === ids.size
    && [...ids].every(id => Object.hasOwn(observations, id) && json(observations[id])),
  `${label} observation cases are missing, invalid or unregistered`);
}

/**
 * The contract is registered before observing either arm. An intentional
 * correction also registers a separately witnessed old result and its source.
 * A difference alone never authorizes changing behavior.
 */
export function checkOutcomes(contracts, baseline, candidate) {
  assert(Array.isArray(contracts) && contracts.length > 0, 'an independent outcome contract is required');
  const ids = new Set();
  for (const spec of contracts) {
    assert(record(spec) && typeof spec.id === 'string' && spec.id.trim() === spec.id && spec.id.length > 0
      && !ids.has(spec.id) && Object.hasOwn(spec, 'expected') && json(spec.expected),
    'invalid or duplicate outcome contract');
    ids.add(spec.id);
  }
  requireCases('baseline', baseline, ids);
  requireCases('candidate', candidate, ids);
  return contracts.map(({ id, expected, correction }) => {
    if (correction !== undefined) {
      assert(record(correction) && typeof correction.evidence === 'string' && correction.evidence.trim()
        && Object.hasOwn(correction, 'legacy') && json(correction.legacy)
        && !isDeepStrictEqual(correction.legacy, expected), `correction contract for ${id} needs a witnessed old failure and evidence`);
      assert(isDeepStrictEqual(baseline[id], correction.legacy), `baseline did not reproduce the registered correction witness for ${id}`);
    } else {
      assert(isDeepStrictEqual(baseline[id], expected), `baseline violates expected outcome for ${id}; diagnose before measuring`);
    }
    assert(isDeepStrictEqual(candidate[id], expected), `candidate violates expected outcome for ${id}`);
    return { id, classification: correction === undefined ? 'stable' : 'approved-correction' };
  });
}
