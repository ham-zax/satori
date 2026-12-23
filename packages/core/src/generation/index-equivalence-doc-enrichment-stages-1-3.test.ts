import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';

import { withIsolatedContext } from './index-equivalence-harness';
import { DOC_STAGES, runDocStages } from './index-equivalence-doc-enrichment.test.helpers';

test('incremental sync matches clean rebuild across documentation-only edit cases: stages 1-3', { timeout: 120_000 }, async (t) => {
    await runDocStages(t, DOC_STAGES.slice(0, 3));
});

test('optional documentation cannot push an indexable declaration over the embedding limit', async t => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-a4-limit-'));
    t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
    const repo = path.join(tempRoot, 'repo');
    fs.mkdirSync(repo);
    const body = 'export function readValue(): number { return 1; }';
    const file = path.join(repo, 'value.ts');
    fs.writeFileSync(file, body);
    await withIsolatedContext(tempRoot, async (ctx, _db, emb) => {
        await ctx.indexCodebase(repo);
        const plain = emb.embeddedTexts.find(text => text.includes('function readValue('));
        assert.ok(plain);
        emb.embeddedTexts.length = 0;
        emb.getBatchPolicy = () => ({
            preferredMaxItems: 1, hardMaxItems: 1, hardTokenLimit: Math.ceil(plain.length / 4),
        });
        fs.writeFileSync(file, '/** Retrieves a value. */\n' + body);
        await ctx.reindexByChange(repo);
        assert.deepEqual(emb.embeddedTexts.filter(text => text.includes('function readValue(')), [plain]);
    });
});
