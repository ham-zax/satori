import * as fs from 'node:fs';
import * as path from 'node:path';

import { testRefusals } from './branch-reuse.test.helpers';

testRefusals({
    'a flipped search-index byte': (f, id, collection) => {
        const file = f.collectionFile(collection);
        const bytes = fs.readFileSync(file);
        bytes[200] ^= 0xff;
        fs.writeFileSync(file, bytes);
    },
    'a missing search index': (f, _id, collection) => fs.rmSync(path.dirname(f.collectionFile(collection)), { recursive: true }),
    'a damaged relationship manifest': (f, id) => fs.writeFileSync(path.join(f.generation(id), 'navigation/relationships/manifest.json'), '{ damaged'),
});
