import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';

import { withIsolatedContext } from './index-equivalence-harness';
import { DOC_STAGES, runDocStages } from './index-equivalence-doc-enrichment.test.helpers';
import { RootMutationRuntime } from './root-mutation-runtime';

test('incremental sync matches clean rebuild across documentation-only edit cases: stages 7-8, no-op repeat and pinned reader', { timeout: 120_000 }, async (t) => {
    await runDocStages(t, DOC_STAGES.slice(6), { finalChecks: true });
});

test('cancelling or failing an enriched sync keeps the prior publication and releases the mutation lease', async t => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-a4-abort-'));
    t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
    const repo = path.join(tempRoot, 'repo');
    fs.mkdirSync(repo);
    const fileA = path.join(repo, 'value.ts');
    fs.writeFileSync(fileA, 'export function takeValue(): null { return null; }\n');
    const runtime = new RootMutationRuntime({ stateDir: path.join(tempRoot, 'mutations') });
    await withIsolatedContext(tempRoot, async (ctx, _db, emb) => {
        await ctx.indexCodebase(repo);
        const prior = ctx.getCurrentPublication(repo)!;
        const original = emb.embedDocuments.bind(emb);
        for (const mode of ['cancel', 'fail']) {
            let reached = false;
            emb.embedDocuments = async texts => {
                if (texts.some(text => text.includes('doc:') && text.includes('Unpublished'))) {
                    reached = true;
                    if (mode === 'fail') throw new Error('injected embedding failure');
                    assert.ok(runtime.requestCancellation(runtime.getActiveMutation(repo)!.id, 'cancel enrichment'));
                }
                return original(texts);
            };
            fs.writeFileSync(fileA, '/** Unpublished ' + mode + ' documentation. */\nexport function takeValue(): null { return null; }\n');
            await assert.rejects(ctx.reindexByChange(repo), mode === 'fail' ? /injected embedding failure/ : /cancel/i);
            assert.equal(reached, true);
            assert.equal(ctx.getCurrentPublication(repo)?.id, prior.id);
            assert.equal(runtime.getActiveMutation(repo), undefined);
            assert.equal(await ctx.isPublicationReadAdmitted(prior), true);
        }
    }, runtime);
});
