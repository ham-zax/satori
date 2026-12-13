import assert from 'node:assert/strict';
import test from 'node:test';

import { NativeVectorDatabase } from './native-vectordb.js';

test('Native backend exposes the current atomic publication capability boundary', () => {
    assert.deepEqual(
        NativeVectorDatabase.prototype.getPublicationCapabilities.call({} as NativeVectorDatabase),
        { atomicCandidatePublication: 'collection_fork' },
    );
});
