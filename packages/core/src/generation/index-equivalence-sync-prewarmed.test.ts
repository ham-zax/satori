import test from 'node:test';

import { SYNC_EQUIVALENCE_SETTINGS } from './index-equivalence-harness';
import { assertPrewarmedSyncMatchesFullIndex } from './index-equivalence-split-helpers.test';

test('serial cold prewarmed sync matches a fresh index after Go and TypeScript edits', { timeout: 300_000 }, async (t) => {
    await assertPrewarmedSyncMatchesFullIndex(t, 'prewarmed', [SYNC_EQUIVALENCE_SETTINGS.baseline]);
});
