import test from 'node:test';

import { SYNC_EQUIVALENCE_SETTINGS } from './index-equivalence-harness';
import {
    PREWARMED_EDITS,
    assertPrewarmedSyncMatchesFullIndex,
    prewarmedInitial,
} from './index-equivalence-split-helpers.test';

test('worker cold prewarmed sync matches a fresh index after Go structural edits', { timeout: 300_000 }, async (t) => {
    await assertPrewarmedSyncMatchesFullIndex(
        t,
        'prewarmed-workers',
        [SYNC_EQUIVALENCE_SETTINGS.workers],
        prewarmedInitial(),
        PREWARMED_EDITS.slice(0, 2),
    );
});
