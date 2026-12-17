import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readRelationshipSidecar, readSymbolRegistrySidecar } from '../symbols';
import { assertSyncMatchesFullIndex, SYNC_EQUIVALENCE_SETTINGS, withIsolatedContext } from './index-equivalence-harness';

test('Go navigation keeps one canonical root through a symlinked full index and sync', { timeout: 120_000 }, async t => {
    const temp = realpathSync(mkdtempSync(join(tmpdir(), 'satori-alias-')));
    t.after(() => rmSync(temp, { recursive: true, force: true }));
    const root = join(temp, 'repo');
    const alias = join(temp, 'alias');
    mkdirSync(root);
    symlinkSync(root, alias, process.platform === 'win32' ? 'junction' : 'dir');
    writeFileSync(join(root, 'go.mod'), 'module example.org/pkg\n\ngo 1.22\n');
    writeFileSync(join(root, 'helper.go'), 'package pkg\n\nfunc Run() int { return 1 }\n');
    writeFileSync(join(root, 'main.go'), 'package pkg\n\nfunc Main() int { return Run() }\n');

    await withIsolatedContext(temp, async context => {
        const readPublished = async () => {
            const current = context.getCurrentPublication(root);
            assert.ok(current);
            const address = context.getPublicationNavigationAddress(current);
            assert.ok(address);
            const input = { normalizedRootPath: root, ...address };
            const registry = await readSymbolRegistrySidecar(input);
            assert.equal(registry.status, 'ok');
            assert.equal(registry.registry.manifest.normalizedRootPath, root);
            const relationships = await readRelationshipSidecar(input);
            assert.equal(relationships.status, 'ok');
            assert.ok(relationships.records.some(edge => edge.type === 'CALLS' && edge.file === 'main.go'));
            return registry.registry.manifest.rootFingerprint;
        };
        await context.indexCodebase(alias);
        const fingerprint = await readPublished();
        writeFileSync(join(root, 'helper.go'), 'package pkg\n\nfunc Run() int { return 42 }\n');
        assert.equal((await context.reindexByChange(alias)).modified, 1);
        assert.equal(await readPublished(), fingerprint);
    });
});

for (const cold of [true, false]) {
    test(`${cold ? 'cold' : 'warm'} sync preserves independent Go calls after a same-name TypeScript edit`, { timeout: 120_000 }, async () => {
        await assertSyncMatchesFullIndex('cross-language-call', {
            'go.mod': 'module example.org/pkg\n\ngo 1.22\n',
            'helper.go': 'package pkg\n\nfunc Run() int { return 1 }\n',
            'main.go': 'package pkg\n\nfunc Main() int { return Run() }\n',
            'tsconfig.json': '{"include":["*.ts"]}',
            'helper.ts': 'export function Run(): number { return 1; }\n',
        }, [
            ['unrelated TypeScript body', root => writeFileSync(join(root, 'helper.ts'),
                'export function Run(): number { return 42; }\n')],
        ], cold, false, [SYNC_EQUIVALENCE_SETTINGS.baseline]);
    });
}
