import test from 'node:test';

import { assertToggleEquivalence, tsMonorepo } from './index-equivalence-harness';

/** Execution-toggle equivalence (see index-equivalence-harness.ts). */

for (const [state, built] of [
    ['partly built', ['core']],
    ['indirect chain unbuilt', ['lib']],
] as const) {
    test(`execution toggles publish identical results for a TypeScript monorepo (${state})`, { timeout: 300_000 }, async () => {
        await assertToggleEquivalence(`ts-${state.replace(/\s+/g, '-')}`, tsMonorepo(built));
    });
}
