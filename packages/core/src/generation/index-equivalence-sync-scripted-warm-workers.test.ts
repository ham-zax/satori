import test from 'node:test';

import { POLYGLOT, SCRIPTED_EDITS, SYNC_EQUIVALENCE_SETTINGS, assertSyncMatchesFullIndex, tsMonorepo } from './index-equivalence-harness';

test('worker warm sync after scripted file edits publishes the same state as a full index of the edited tree', { timeout: 300_000 }, async () => {
    await assertSyncMatchesFullIndex('scripted-warm-workers', { ...POLYGLOT, ...tsMonorepo(['lib']) }, SCRIPTED_EDITS.slice(0, 3), false, false, [SYNC_EQUIVALENCE_SETTINGS.workers]);
});
