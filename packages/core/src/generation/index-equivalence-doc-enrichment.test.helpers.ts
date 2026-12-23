import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { TestContext } from 'node:test';

import { Context } from '../core/context';
import { withIsolatedContext } from './index-equivalence-harness';
import { NativeVectorDatabase } from '../vectordb/native-vectordb';

export async function collectState(ctx: Context, db: NativeVectorDatabase, root: string, queryTerm: string) {
    const pub = ctx.getCurrentPublication(root);
    assert.ok(pub);
    const col = pub.publication.vector.collectionName;
    const rows = await db.queryDocuments(col, { fields: ['id', 'content', 'relativePath', 'startLine', 'endLine'] });
    const searchHits = await ctx.semanticSearch(root, queryTerm, 10);
    const lexical = await db.retrieveLexical(col, { query: queryTerm, limit: 10 });
    const lexicalOwners = lexical.filter(hit => hit.document.metadata.symbolKind === 'function')
        .map(hit => hit.document.content);

    return {
        lexicalOwners,
        lexical: lexical.map(({ document }) => document.id),
        rows: rows.map((r) => ({
            id: String(r.id),
            content: String(r.content),
            relativePath: String(r.relativePath),
            startLine: Number(r.startLine),
            endLine: Number(r.endLine),
        })).sort((a, b) => a.id.localeCompare(b.id)),
        searchHits: searchHits.map((h) => ({ relativePath: h.relativePath, content: h.content })),
    };
}

export interface DocStage {
    name: string;
    content: string;
    expectTerm?: string;
    forbidTerm?: string;
}

export const DOC_STAGES: readonly DocStage[] = [
    {
        name: '1. add doc above undocumented declaration',
        content: '/** Removes stored token and returns nullish fallback. */\nexport function takeValue(): null { return null; }\n\nexport function keepValue(): number { return 1; }\n',
        expectTerm: 'nullish',
    },
    {
        name: '2. edit only the documentation',
        content: '/** Evicts cached payload and yields empty sentinel. */\nexport function takeValue(): null { return null; }\n\nexport function keepValue(): number { return 1; }\n',
        expectTerm: 'sentinel',
        forbidTerm: 'nullish',
    },
    {
        name: '3. replace documentation with identical length and line count',
        content: '/** Clears active payload and yields blank marcador. */\nexport function takeValue(): null { return null; }\n\nexport function keepValue(): number { return 1; }\n',
        expectTerm: 'marcador',
        forbidTerm: 'sentinel',
    },
    {
        name: '4. remove documentation',
        content: 'export function takeValue(): null { return null; }\n\nexport function keepValue(): number { return 1; }\n',
        forbidTerm: 'marcador',
    },
    {
        name: '5. insert blank line detaching documentation',
        content: '/** Detached phantom description. */\n\nexport function takeValue(): null { return null; }\n\nexport function keepValue(): number { return 1; }\n',
        forbidTerm: 'phantom',
    },
    {
        name: '6. move documentation between adjacent declarations',
        content: 'export function takeValue(): null { return null; }\n\n/** Transferred aurora description. */\nexport function keepValue(): number { return 1; }\n',
        expectTerm: 'aurora',
    },
    {
        name: '7. change unrelated comment',
        content: '// Top-level unrelated note changed.\n\nexport function takeValue(): null { return null; }\n\n/** Transferred aurora description. */\nexport function keepValue(): number { return 1; }\n',
        expectTerm: 'aurora',
    },
    {
        name: '8. change another declaration in the same file',
        content: '// Top-level unrelated note changed.\n\nexport function takeValue(): null { return null; }\n\n/** Transferred aurora description. */\nexport function keepValue(): number { return 2; }\n',
        expectTerm: 'aurora',
    },
];

export const INITIAL_FILE_A = 'export function takeValue(): null { return null; }\n\nexport function keepValue(): number { return 1; }\n';
export const UNCHANGED_FILE_B = '/** Unchanged helper documentation. */\nexport function untouchedHelper(): number { return 42; }\n';

/**
 * Runs a contiguous group of documentation edit stages. The repository starts
 * indexed at the content the group's first stage expects as its previous
 * state, so every stage still tests the same incremental transition.
 */
export async function runDocStages(
    t: TestContext,
    stages: readonly DocStage[],
    options: { finalChecks?: boolean } = {},
): Promise<void> {
    const startIndex = DOC_STAGES.indexOf(stages[0]);
    assert.ok(startIndex >= 0, 'stage group must come from DOC_STAGES');
    for (const [offset, stage] of stages.entries()) {
        assert.equal(DOC_STAGES[startIndex + offset], stage, 'stage group must be contiguous without losing transitions');
    }

    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-a4-doc-sync-'));
    t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));

    const repo = path.join(tempRoot, 'repo');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    const fileA = path.join(repo, 'src', 'value.ts');
    const fileB = path.join(repo, 'src', 'other.ts');
    fs.writeFileSync(fileB, UNCHANGED_FILE_B);
    fs.writeFileSync(fileA, startIndex === 0 ? INITIAL_FILE_A : DOC_STAGES[startIndex - 1].content);

    await withIsolatedContext(tempRoot, async (ctx, db, emb) => {
        await ctx.indexCodebase(repo);

        for (const stage of stages) {
            const beforeEmbedCount = emb.embeddedTexts.length;
            fs.writeFileSync(fileA, stage.content);
            await ctx.reindexByChange(repo);
            const newEmbeddings = emb.embeddedTexts.slice(beforeEmbedCount);

            // Unchanged fileB must not be re-embedded during fileA-only edits.
            assert.ok(
                !newEmbeddings.some((text) => text.includes('untouchedHelper')),
                `${stage.name}: unchanged fileB should be reused`,
            );

            // Stored document.content must never be prefixed with synthetic doc comments.
            const incState = await collectState(ctx, db, repo, stage.expectTerm ?? 'takeValue');
            const takeRow = incState.rows.find((r) => r.relativePath === 'src/value.ts' && r.content.includes('takeValue'));
            assert.ok(takeRow, `${stage.name}: expected takeValue row`);
            if (stage.expectTerm && stage.name.startsWith('1.')) {
                assert.ok(!takeRow.content.includes(stage.expectTerm), 'stored source must remain authoritative without synthetic doc prefix');
            }

            if (stage.expectTerm) {
                const ownerName = stage.expectTerm === 'aurora' ? 'keepValue' : 'takeValue';
                assert.ok(incState.lexicalOwners.some(body => body.includes(ownerName)), stage.name + ': missing lexical owner');
                assert.ok(
                    newEmbeddings.some((text) => text.includes(`doc:`) && text.includes(stage.expectTerm!)),
                    `${stage.name}: expected doc term '${stage.expectTerm}' in new embeddings`,
                );
            }
            if (stage.forbidTerm) {
                assert.ok(
                    !newEmbeddings.some((text) => text.includes(`doc:`) && text.includes(stage.forbidTerm!)),
                    `${stage.name}: forbidden stale doc term '${stage.forbidTerm}' leaked into new embeddings`,
                );
            }

            // Compare incremental publication against a clean full rebuild of the same source.
            const clean = await withIsolatedContext(tempRoot, async (cleanCtx, cleanDb, cleanEmb) => {
                await cleanCtx.indexCodebase(repo);
                assert.deepEqual(
                    newEmbeddings.slice().sort(),
                    cleanEmb.embeddedTexts.filter(text => text.includes('path:"src/value.ts"')).sort(),
                    stage.name + ': changed file embedding inputs must match a clean index',
                );
                return collectState(cleanCtx, cleanDb, repo, stage.expectTerm ?? 'takeValue');
            });
            assert.deepEqual(incState.lexical, clean.lexical, stage.name + ': lexical lookup differs');
            assert.deepEqual(incState.searchHits, clean.searchHits, stage.name + ': semantic lookup differs');
            assert.deepEqual(incState.rows, clean.rows, `${stage.name}: incremental rows must match clean rebuild`);
        }

        if (!options.finalChecks) return;

        // 9. Repeat sync without changing anything: zero new embeddings.
        const countBeforeNoop = emb.embeddedTexts.length;
        await ctx.reindexByChange(repo);
        assert.equal(emb.embeddedTexts.length, countBeforeNoop, 'unchanged repeat sync must reuse all embeddings');

        // Pinned reader lease on current generation stays readable across a subsequent sync.
        const pinnedLease = ctx.acquireCurrentPublicationRead(repo);
        assert.ok(pinnedLease);
        try {
            fs.writeFileSync(fileA, '/** Updated while reader pinned. */\nexport function takeValue(): null { return null; }\n');
            await ctx.reindexByChange(repo);
            const nextPub = ctx.getCurrentPublication(repo);
            assert.ok(nextPub && nextPub.id !== pinnedLease.publication.id);
            const oldRows = await db.queryDocuments(pinnedLease.publication.vector.collectionName, { fields: ['id'] });
            assert.ok(oldRows.length > 0, 'pinned previous generation must remain readable');
        } finally {
            pinnedLease.release();
        }
    });
}
