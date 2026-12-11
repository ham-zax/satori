import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Context } from '../core/context';
import { assertSyncMatchesFullIndex } from './index-equivalence-harness';

test('sync compares each edited fixture with a fresh build in the same worker mode', async (t) => {
    const rebuiltModes: Array<string | undefined> = [];
    const indexCodebase = Context.prototype.indexCodebase;
    t.mock.method(Context.prototype, 'indexCodebase', async function (this: Context, ...args: Parameters<typeof indexCodebase>) {
        if (path.basename(process.env.SATORI_STATE_ROOT ?? '').startsWith('full-state-')) {
            rebuiltModes.push(process.env.SATORI_ANALYSIS_WORKERS);
        }
        return indexCodebase.apply(this, args);
    });

    await assertSyncMatchesFullIndex('rebuild-modes', { 'sample.js': 'export const answer = 1;\n' }, [
        ['change export value', (root) => fs.writeFileSync(path.join(root, 'sample.js'), 'export const answer = 2;\n')],
    ], false);
    assert.deepEqual(rebuiltModes, ['0', '2']);
});
