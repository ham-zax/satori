import test from 'node:test';

import {
    SYNC_EQUIVALENCE_SETTINGS,
    TS_CROSS_PROJECT_EDITS,
    assertSyncMatchesFullIndex,
    tsCrossProject,
} from './index-equivalence-harness';
import { applyEquivalenceEdits } from './index-equivalence-split-helpers.test';

test('worker warm sync after cross-project TypeScript output and deletion edits publishes the same state as a full index', { timeout: 300_000 }, async () => {
    await assertSyncMatchesFullIndex(
        'typescript-warm-workers-outputs',
        applyEquivalenceEdits(tsCrossProject(), TS_CROSS_PROJECT_EDITS.slice(0, 3)),
        TS_CROSS_PROJECT_EDITS.slice(3),
        false,
        false,
        [SYNC_EQUIVALENCE_SETTINGS.workers],
    );
});
