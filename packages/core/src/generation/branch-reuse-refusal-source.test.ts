import * as fs from 'node:fs';
import * as path from 'node:path';

import { testRefusals } from './branch-reuse.test.helpers';

testRefusals({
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
});
