import assert from 'node:assert/strict';
import test from 'node:test';

import { LanceDbVectorDatabase } from './lancedb-vectordb.js';

test('LanceDB backend exposes the current atomic publication capability boundary', () => {
    assert.deepEqual(
        LanceDbVectorDatabase.prototype.getPublicationCapabilities.call({} as LanceDbVectorDatabase),
        { atomicCandidatePublication: 'collection_fork' },
    );
});
