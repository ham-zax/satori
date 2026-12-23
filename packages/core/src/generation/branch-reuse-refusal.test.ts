import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import test from 'node:test';

import { branchFixture, feature, type BranchFixture } from './branch-reuse.test.helpers';

for (const [name, damage] of Object.entries({
    'a flipped search-index byte': (f, id, collection) => {
        const file = f.collectionFile(collection);
        const bytes = fs.readFileSync(file);
        bytes[200] ^= 0xff;
        fs.writeFileSync(file, bytes);
    },
    'a missing search index': (f, _id, collection) => fs.rmSync(path.dirname(f.collectionFile(collection)), { recursive: true }),
    'a damaged relationship manifest': (f, id) => fs.writeFileSync(path.join(f.generation(id), 'navigation/relationships/manifest.json'), '{ damaged'),
    'a changed source hash': (f, id) => {
        const file = path.join(f.generation(id), 'source.json');
        const source = JSON.parse(fs.readFileSync(file, 'utf8'));
        source.fileHashes.find(([name]: [string]) => name === 'src/a.ts')[1] = '0'.repeat(64);
        // Always past the racy margin, so the scan trusts this hash without reading the file.
        const stat = source.fileStats.find(([name]: [string]) => name === 'src/a.ts')[1];
        stat.observedAtMs = Math.max(stat.mtimeMs, stat.ctimeMs) + 3_000;
        fs.writeFileSync(file, JSON.stringify(source));
    },
    'an unreadable source checkpoint': (f, id) => fs.writeFileSync(path.join(f.generation(id), 'source.json'), '{ damaged'),
    // Each identity field is covered by publication-retention.test.ts.
    'another policy': (f, id) => {
        const file = path.join(f.generation(id), 'publication.json');
        const publication = JSON.parse(fs.readFileSync(file, 'utf8'));
        publication.policy.policyHash = 'another';
        fs.writeFileSync(file, JSON.stringify(publication));
    },
} satisfies Record<string, (f: BranchFixture, id: string, collection: string) => void>)) {
    test(`a retained index with ${name} is refused`, async (t) => {
        const f = branchFixture(t);
        const main = await f.index();
        const collection = await f.open(async (context) => context.getCurrentPublication(f.root)!.publication.vector.collectionName);
        f.branch('feature', () => feature(f.root));
        await f.open((context) => context.reindexByChange(f.root));
        assert.ok(fs.existsSync(f.generation(main)));
        damage(f, main, collection);
        f.git('checkout', '-q', 'main');
        const rebuilt = await f.sync('main');
        assert.notEqual(rebuilt.id, main);
        assert.ok(rebuilt.work.parsedFiles > 0);
    });
}
