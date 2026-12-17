import assert from 'node:assert/strict';
import test from 'node:test';
import { checkOutcomes } from './slice-oracle.mjs';

// Synthetic observations test the gate, not a claim about a shipped CLI defect.
// The contract comes from the fixture, never from either observed result.
const contracts = [
  { id: 'edited', expected: { lines: ['new text'], stale: false } },
  { id: 'rank', expected: ['exact.ts', 'related.ts'] },
];
const valid = { rank: ['exact.ts', 'related.ts'], edited: { lines: ['new text'], stale: false } };
const stale = { ...valid, edited: { lines: ['old text'], stale: true } };
const reversed = { ...valid, rank: ['related.ts', 'exact.ts'] };
const evidence = 'Synthetic fixture: after a save, only the new text may be returned.';
const correction = { evidence, legacy: { lines: ['old text'], stale: true } };
const approved = [{ ...contracts[0], correction }, contracts[1]];
const rejected = /baseline|candidate|drift|change|contract|correction|observation|outcome|witness|missing|evidence|expected/i;

test('stable results match the independent contract and are reported in contract order', () => {
  assert.deepEqual(checkOutcomes(contracts, valid, structuredClone(valid)), [
    { id: 'edited', classification: 'stable' },
    { id: 'rank', classification: 'stable' },
  ]);
});

test('matching wrong results fail, including equal hit sets in the wrong order', () => {
  for (const wrong of [stale, reversed]) {
    assert.throws(() => checkOutcomes(contracts, wrong, structuredClone(wrong)), rejected);
  }
});

test('neither a regression nor an undocumented improvement is ordinary parity', () => {
  assert.throws(() => checkOutcomes(contracts, valid, stale), rejected);
  assert.throws(() => checkOutcomes(contracts, stale, valid), rejected);
});

test('only a witnessed failure followed by the intended result counts as a correction', () => {
  assert.deepEqual(checkOutcomes(approved, stale, valid), [
    { id: 'edited', classification: 'approved-correction' },
    { id: 'rank', classification: 'stable' },
  ]);
  const otherFailure = { ...valid, edited: { lines: [], stale: false } };
  assert.throws(() => checkOutcomes(approved, valid, valid), rejected);
  assert.throws(() => checkOutcomes(approved, otherFailure, valid), rejected);
  assert.throws(() => checkOutcomes(approved, stale, stale), rejected);
  assert.throws(() => checkOutcomes(approved, stale, otherFailure), rejected);
  assert.throws(() => checkOutcomes(approved, stale, reversed), rejected);
});

test('missing evidence or a witness that already meets the contract cannot authorize a fix', () => {
  for (const invalid of [
    { evidence },
    { legacy: correction.legacy },
    { evidence: ' ', legacy: correction.legacy },
    { evidence, legacy: contracts[0].expected },
  ]) {
    const spec = [{ ...contracts[0], correction: invalid }, contracts[1]];
    const baseline = invalid.legacy === contracts[0].expected ? valid : stale;
    assert.throws(() => checkOutcomes(spec, baseline, valid), rejected);
  }
});

test('missing, unregistered, duplicate or empty cases fail closed', () => {
  for (const incomplete of [{ rank: valid.rank }, { ...valid, surprise: false }]) {
    assert.throws(() => checkOutcomes(contracts, incomplete, valid), rejected);
    assert.throws(() => checkOutcomes(contracts, valid, incomplete), rejected);
  }
  assert.throws(() => checkOutcomes([...contracts, contracts[0]], valid, valid), rejected);
  assert.throws(() => checkOutcomes([], {}, {}), rejected);
});
