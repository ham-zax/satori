import test from 'node:test';

import { POLYGLOT, SCRIPTED_EDITS, SYNC_EQUIVALENCE_SETTINGS, assertSyncMatchesFullIndex, tsMonorepo } from './index-equivalence-harness';
import { applyEquivalenceEdits } from './index-equivalence-split-helpers.test';

test('worker warm sync after scripted import and tsconfig edits publishes the same state as a full index of the edited tree', { timeout: 300_000 }, async () => {
    await assertSyncMatchesFullIndex(
        'scripted-warm-workers-projects',
        applyEquivalenceEdits({ ...POLYGLOT, ...tsMonorepo(['lib']) }, SCRIPTED_EDITS.slice(0, 3)),
        SCRIPTED_EDITS.slice(3),
        false,
        false,
        [SYNC_EQUIVALENCE_SETTINGS.workers],
    );
});
