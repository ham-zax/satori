import test from 'node:test';
import assert from 'node:assert/strict';
import {
    buildPublicationSourceCheckpoint,
    publicationSourceCheckpointState,
} from './snapshot-codec';
import {
    SOURCE_STAT_WITNESS_RACY_MARGIN_MS,
    buildCapturedSourceStatSignature,
    isSourceStatWitnessCurrent,
    isSourceStatWitnessSafeAtCapture,
} from './source-stat-witness';

const HASH = 'a'.repeat(64);

test('source checkpoint round-trips pre-epoch timestamps', () => {
    const root = '/repo';
    const signature = { size: 3, mtimeMs: -315619200000, ctimeMs: -315619200000 };
    const checkpoint = buildPublicationSourceCheckpoint(root, {
        fileHashes: new Map([['old.ts', HASH]]),
        fileStats: new Map([['old.ts', signature]]),
        unprocessedPaths: [],
    });
    assert.deepEqual(publicationSourceCheckpointState(checkpoint).fileStats.get('old.ts'), signature);
});

test('source checkpoint still rejects non-finite timestamps and negative sizes', () => {
    for (const signature of [
        { size: -1, mtimeMs: 1, ctimeMs: 1 },
        { size: 1, mtimeMs: Number.NaN, ctimeMs: 1 },
        { size: 1, mtimeMs: 1, ctimeMs: Number.POSITIVE_INFINITY },
    ]) {
        assert.throws(() => buildPublicationSourceCheckpoint('/repo', {
            fileHashes: new Map([['a.ts', HASH]]),
            fileStats: new Map([['a.ts', signature]]),
            unprocessedPaths: [],
        }), /Invalid publication source stat/);
    }
});

test('source checkpoint round-trips capture-time observedAtMs and rejects non-finite observedAtMs', () => {
    const root = '/repo';
    const capturedAt = 1_700_000_060_000;
    const aged = buildCapturedSourceStatSignature(
        { size: 42, mtimeMs: 1_700_000_000_000, ctimeMs: 1_700_000_000_000 },
        capturedAt,
    );
    assert.equal(aged.observedAtMs, capturedAt);
    assert.equal(isSourceStatWitnessSafeAtCapture(aged), true);

    const racy = buildCapturedSourceStatSignature(
        { size: 42, mtimeMs: capturedAt - SOURCE_STAT_WITNESS_RACY_MARGIN_MS, ctimeMs: capturedAt - 500 },
        capturedAt,
    );
    assert.equal(racy.observedAtMs, undefined);
    assert.equal(isSourceStatWitnessSafeAtCapture(racy), false);
    assert.equal(
        isSourceStatWitnessCurrent({
            expected: racy,
            current: { size: 42, mtimeMs: racy.mtimeMs, ctimeMs: racy.ctimeMs },
            nowMs: capturedAt + 60_000,
        }),
        false,
        'racy-at-capture witness must remain untrusted regardless of query-time delay',
    );

    const checkpoint = buildPublicationSourceCheckpoint(root, {
        fileHashes: new Map([['aged.ts', HASH], ['racy.ts', HASH]]),
        fileStats: new Map([['aged.ts', aged], ['racy.ts', racy]]),
        unprocessedPaths: [],
    });
    const restored = publicationSourceCheckpointState(checkpoint);
    assert.deepEqual(restored.fileStats.get('aged.ts'), aged);
    assert.deepEqual(restored.fileStats.get('racy.ts'), racy);

    assert.throws(() => buildPublicationSourceCheckpoint(root, {
        fileHashes: new Map([['bad.ts', HASH]]),
        fileStats: new Map([['bad.ts', { size: 1, mtimeMs: 1, ctimeMs: 1, observedAtMs: Number.NaN }]]),
        unprocessedPaths: [],
    }), /Invalid publication source stat/);
});
