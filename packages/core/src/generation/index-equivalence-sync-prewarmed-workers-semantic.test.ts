import test from 'node:test';

import { SYNC_EQUIVALENCE_SETTINGS } from './index-equivalence-harness';
import {
    PREWARMED_EDITS,
    applyEquivalenceEdits,
    assertPrewarmedSyncMatchesFullIndex,
    prewarmedInitial,
} from './index-equivalence-split-helpers.test';

test('worker cold prewarmed sync matches a fresh index after Go call and TypeScript edits', { timeout: 300_000 }, async (t) => {
    await assertPrewarmedSyncMatchesFullIndex(
        t,
        'prewarmed-workers-semantic',
        [SYNC_EQUIVALENCE_SETTINGS.workers],
        applyEquivalenceEdits(prewarmedInitial(), PREWARMED_EDITS.slice(0, 2)),
        PREWARMED_EDITS.slice(2),
    );
});
