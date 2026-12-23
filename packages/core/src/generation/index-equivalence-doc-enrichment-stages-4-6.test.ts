import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';

import { withIsolatedContext } from './index-equivalence-harness';
import { DOC_STAGES, runDocStages } from './index-equivalence-doc-enrichment.test.helpers';
import { EMBEDDING_PROJECTION_VERSION, LEXICAL_PROJECTION_VERSION } from '../runtime-contract';

test('incremental sync matches clean rebuild across documentation-only edit cases: stages 4-6', { timeout: 120_000 }, async (t) => {
    await runDocStages(t, DOC_STAGES.slice(3, 6));
});

test('mutation check: pre-A4 publication projection versions are rejected as requires_reindex', { timeout: 60_000 }, async (t) => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-a4-compat-'));
    t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));

    const repo = path.join(tempRoot, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    fs.writeFileSync(path.join(repo, 'a.ts'), '/** Doc */\nexport function alpha(): number { return 1; }\n');

    await withIsolatedContext(tempRoot, async (ctx) => {
        await ctx.indexCodebase(repo);
        const current = ctx.getCurrentPublication(repo);
        assert.ok(current);
        assert.equal(await ctx.isPublicationReadAdmitted(current), true);
        assert.equal((await ctx.getCurrentPublicationForValidation(repo)).status, 'valid');

        // Mutate the publication format witness back to pre-A4 v3/v2 and verify rejection.
        const staleIndexFormat = current.publication.format.indexFormatVersion
            .replace(EMBEDDING_PROJECTION_VERSION, 'embedding_projection_v3')
            .replace(LEXICAL_PROJECTION_VERSION, 'lexical_projection_v2');
        assert.notEqual(staleIndexFormat, current.publication.format.indexFormatVersion);

        const staleRef = {
            ...current,
            publication: {
                ...current.publication,
                format: {
                    ...current.publication.format,
                    indexFormatVersion: staleIndexFormat,
                },
            },
        };
        assert.equal(await ctx.isPublicationReadAdmitted(staleRef), false, 'pre-A4 projection versions must not be admitted');
    });
});
