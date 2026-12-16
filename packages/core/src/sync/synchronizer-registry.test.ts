import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FileSynchronizer } from './synchronizer';
import { SynchronizerRegistry, type PublicationSourceComparison } from './synchronizer-registry';
import type { PublicationSourceCheckpoint } from './snapshot-codec';

function freeze<T>(value: T): T {
    if (value !== null && typeof value === 'object') {
        for (const child of Object.values(value)) freeze(child);
        Object.freeze(value);
    }
    return value;
}
function registry(): SynchronizerRegistry {
    return new SynchronizerRegistry({
        canonicalizeCodebasePath: (root) => root,
        getCurrentPublicationSourceCheckpoint: () => null,
        getActiveIgnorePatterns: () => [],
        getIndexedExtensionsForCodebase: () => ['.ts'],
        loadIndexProfileForCodebase: () => undefined,
        resolveCollectionName: (root) => root,
    });
}
async function fixture(run: (root: string, checkpoint: PublicationSourceCheckpoint) => Promise<void>): Promise<void> {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'satori-registry-')));
    try {
        fs.writeFileSync(path.join(root, 'source.ts'), 'export const value = 1;\n');
        await run(root, (await new FileSynchronizer(root, [], ['.ts']).prepareChanges()).sourceCheckpoint);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
}
async function results(comparison: PublicationSourceComparison) {
    return Promise.all([
        comparison.comparePathsToOwnedCheckpoint(['source.ts']),
        comparison.compareAllSourceToOwnedCheckpoint(),
        comparison.compareSourceObservationToOwnedCheckpoint(),
    ]);
}
const sourceDiffers = [
    { status: 'differs' },
    { status: 'differs', changedPaths: ['source.ts'] },
    { status: 'differs', changedPaths: ['source.ts'] },
];

test('frozen identity reuses construction while comparisons observe real changes and deletion', async () => {
    await fixture(async (root, checkpoint) => {
        freeze(checkpoint);
        const owner = registry();
        const cached = owner.getPublicationSourceComparison(root, checkpoint, [], ['.ts']);
        assert.equal(owner.getPublicationSourceComparison(root, checkpoint, [], ['.ts']), cached);
        const uncached = () => new FileSynchronizer(root, [], ['.ts'], { sourceCheckpoint: checkpoint });
        assert.deepEqual(await results(cached), await results(uncached()));
        assert.deepEqual(await results(cached), Array(3).fill({ status: 'matches' }));
        fs.writeFileSync(path.join(root, 'source.ts'), 'export const changed = 200;\n');
        assert.deepEqual(await results(cached), await results(uncached()));
        assert.deepEqual(await results(cached), sourceDiffers);
        fs.unlinkSync(path.join(root, 'source.ts'));
        assert.deepEqual(await results(cached), await results(uncached()));
    });
});

test('reload and pinned/current checkpoint generations remain independent and root checked', async () => {
    await fixture(async (root, checkpoint) => {
        freeze(checkpoint);
        const owner = registry();
        const pinned = owner.getPublicationSourceComparison(root, checkpoint, [], ['.ts']);
        const reload = freeze(JSON.parse(JSON.stringify(checkpoint)) as PublicationSourceCheckpoint);
        assert.notEqual(owner.getPublicationSourceComparison(root, reload, [], ['.ts']), pinned);
        fs.writeFileSync(path.join(root, 'source.ts'), 'export const nextGeneration = 200;\n');
        const next = freeze((await new FileSynchronizer(root, [], ['.ts']).prepareChanges()).sourceCheckpoint);
        const current = owner.getPublicationSourceComparison(root, next, [], ['.ts']);
        assert.notEqual(current, pinned);
        assert.deepEqual(await results(current), await results(new FileSynchronizer(root, [], ['.ts'], { sourceCheckpoint: next })));
        assert.deepEqual(await results(current), Array(3).fill({ status: 'matches' }));
        assert.deepEqual(await results(pinned), sourceDiffers);
        assert.equal(owner.getPublicationSourceComparison(root, checkpoint, [], ['.ts']), pinned);
        assert.throws(() => owner.getPublicationSourceComparison(path.join(root, 'other'), checkpoint, [], ['.ts']), /root does not match/);
    });
});

test('ignore and extension policy changes rebuild and match uncached results', async () => {
    await fixture(async (root, checkpoint) => {
        freeze(checkpoint);
        const owner = registry();
        let previous = owner.getPublicationSourceComparison(root, checkpoint, [], ['.ts']);
        for (const [ignores, extensions] of [[['source.ts'], ['.ts']], [[], ['.js']]] as const) {
            const changed = owner.getPublicationSourceComparison(root, checkpoint, ignores, extensions);
            assert.notEqual(changed, previous);
            assert.equal(owner.getPublicationSourceComparison(root, checkpoint, [...ignores], [...extensions]), changed);
            assert.deepEqual(await results(changed), await results(new FileSynchronizer(root, [...ignores], [...extensions], { sourceCheckpoint: checkpoint })));
            assert.deepEqual(await results(changed), sourceDiffers);
            previous = changed;
        }
    });
});

test('comparison observes publication controls outside the extension and ignore policy', async () => {
    await fixture(async (root) => {
        const controls = ['package.json', 'config/tsconfig.json'];
        fs.mkdirSync(path.join(root, 'config'));
        for (const control of controls) fs.writeFileSync(path.join(root, control), '{}\n');
        const ignores = ['config/**'];
        const checkpoint = freeze((await new FileSynchronizer(root, ignores, ['.ts'], {
            additionalObservablePaths: controls,
        }).prepareChanges()).sourceCheckpoint);
        const owner = registry();
        const comparison = owner.getPublicationSourceComparison(root, checkpoint, ignores, ['.ts'], controls);
        assert.deepEqual(await results(comparison), Array(3).fill({ status: 'matches' }));
        assert.deepEqual(await comparison.comparePathsToOwnedCheckpoint(controls), { status: 'matches' });
        for (const control of controls) {
            fs.writeFileSync(path.join(root, control), '{"changed":true}\n');
            assert.deepEqual(await comparison.comparePathsToOwnedCheckpoint([control]), { status: 'differs' });
            const changed = { status: 'differs', changedPaths: [control] };
            assert.deepEqual(await comparison.compareAllSourceToOwnedCheckpoint(), changed);
            assert.deepEqual(await comparison.compareSourceObservationToOwnedCheckpoint(), changed);
            fs.writeFileSync(path.join(root, control), '{}\n');
            fs.unlinkSync(path.join(root, control));
            assert.deepEqual(await comparison.comparePathsToOwnedCheckpoint([control]), { status: 'differs' });
            assert.deepEqual(await comparison.compareAllSourceToOwnedCheckpoint(), changed);
            fs.writeFileSync(path.join(root, control), '{}\n');
        }
    });
});

test('new control paths invalidate cached comparison policy and detect additions', async () => {
    await fixture(async (root, checkpoint) => {
        freeze(checkpoint);
        const owner = registry();
        const previous = owner.getPublicationSourceComparison(root, checkpoint, [], ['.ts'], []);
        fs.writeFileSync(path.join(root, 'package.json'), '{}\n');
        const comparison = owner.getPublicationSourceComparison(root, checkpoint, [], ['.ts'], ['package.json']);
        assert.notEqual(comparison, previous);
        assert.equal(owner.getPublicationSourceComparison(root, checkpoint, [], ['.ts'], ['package.json']), comparison);
        assert.deepEqual(await comparison.comparePathsToOwnedCheckpoint(['package.json']), { status: 'differs' });
        const changed = { status: 'differs', changedPaths: ['package.json'] };
        assert.deepEqual(await comparison.compareAllSourceToOwnedCheckpoint(), changed);
        assert.deepEqual(await comparison.compareSourceObservationToOwnedCheckpoint(), changed);
    });
});

test('alternating control sets stay resident without thrashing and the per-checkpoint cache is bounded', async () => {
    await fixture(async (root, checkpoint) => {
        freeze(checkpoint);
        const owner = registry();
        const packageOnly = owner.getPublicationSourceComparison(root, checkpoint, [], ['.ts'], ['package.json']);
        const fullControl = owner.getPublicationSourceComparison(root, checkpoint, [], ['.ts'], ['package.json', 'tsconfig.json']);
        assert.notEqual(fullControl, packageOnly);
        for (let attempt = 0; attempt < 3; attempt++) {
            assert.equal(owner.getPublicationSourceComparison(root, checkpoint, [], ['.ts'], ['package.json']), packageOnly);
            assert.equal(owner.getPublicationSourceComparison(root, checkpoint, [], ['.ts'], ['package.json', 'tsconfig.json']), fullControl);
        }
        // Bounded at four entries per checkpoint: a fifth distinct policy
        // evicts the least-recently-used entry, which is rebuilt on demand.
        const bounded = registry();
        const kept = [[], ['a.json'], ['b.json'], ['c.json'], ['d.json']].map((controls) =>
            bounded.getPublicationSourceComparison(root, checkpoint, [], ['.ts'], controls));
        assert.equal(bounded.getPublicationSourceComparison(root, checkpoint, [], ['.ts'], ['d.json']), kept[4]);
        assert.notEqual(bounded.getPublicationSourceComparison(root, checkpoint, [], ['.ts'], []), kept[0]);
        assert.equal(bounded.getPublicationSourceComparison(root, checkpoint, [], ['.ts'], ['d.json']), kept[4]);
    });
});

test('fast-path exact comparison defers only when additional controls could flip a candidate', async () => {
    await fixture(async (root, checkpoint) => {
        const owner = registry();
        const packageOnly = owner.getPublicationSourceComparison(root, checkpoint, [], ['.ts'], ['package.json']);
        assert.deepEqual(
            await packageOnly.comparePathsToOwnedCheckpointFastPath(['source.ts']),
            { status: 'compared', comparison: { status: 'matches' } },
        );
        // Absent paths and paths already in the additional set cannot flip.
        assert.deepEqual(
            await packageOnly.comparePathsToOwnedCheckpointFastPath(['package.json', 'tsconfig.json']),
            { status: 'compared', comparison: { status: 'matches' } },
        );
        fs.writeFileSync(path.join(root, 'tsconfig.json'), '{}\n');
        assert.deepEqual(
            await packageOnly.comparePathsToOwnedCheckpointFastPath(['tsconfig.json']),
            { status: 'additional-controls-required' },
        );
        const full = owner.getPublicationSourceComparison(root, checkpoint, [], ['.ts'], ['package.json', 'tsconfig.json']);
        assert.deepEqual(await full.comparePathsToOwnedCheckpoint(['tsconfig.json']), { status: 'differs' });
        fs.writeFileSync(path.join(root, 'data.json'), '{}\n');
        assert.deepEqual(
            await packageOnly.comparePathsToOwnedCheckpointFastPath(['data.json']),
            { status: 'additional-controls-required' },
        );
        fs.writeFileSync(path.join(root, 'source.ts'), 'export const changed = 2;\n');
        assert.deepEqual(
            await packageOnly.comparePathsToOwnedCheckpointFastPath(['source.ts']),
            { status: 'compared', comparison: { status: 'differs' } },
        );
    });
});

test('fast-path exact comparison never proves matches across a same-inode size transition', async () => {
    await fixture(async (root, checkpoint) => {
        // The candidate is absent from the checkpoint, so its expected hash is
        // undefined. It starts as a small policy-observable shebang script,
        // then grows past the policy size cap on the same inode while being
        // probed: a package-only observation then reads not_indexable while
        // the full additional-controls comparison reads a hash, i.e. differs.
        // The fast path must defer or report unavailable, never matches.
        const candidate = path.join(root, 'run');
        fs.writeFileSync(candidate, '#!/usr/bin/env python3\nprint("x")\n');
        const comparison = new FileSynchronizer(root, [], ['.ts'], { sourceCheckpoint: checkpoint });
        const probeHandle = await fs.promises.open(candidate, 'r');
        const fileHandlePrototype = Object.getPrototypeOf(probeHandle) as {
            read: (...args: unknown[]) => Promise<unknown>;
        };
        await probeHandle.close();
        const originalRead = fileHandlePrototype.read;
        let mutated = false;
        fileHandlePrototype.read = async function (this: unknown, ...args: unknown[]) {
            const result = await (originalRead as (...inner: unknown[]) => Promise<unknown>).apply(this, args);
            if (!mutated) {
                mutated = true;
                const fd = fs.openSync(candidate, 'a');
                try {
                    fs.writeSync(fd, Buffer.alloc(8 * 1024 * 1024 + 1, 'x'));
                } finally {
                    fs.closeSync(fd);
                }
            }
            return result;
        };
        try {
            const fast = await comparison.comparePathsToOwnedCheckpointFastPath(['run']);
            assert.ok(
                fast.status !== 'compared' || fast.comparison.status !== 'matches',
                `same-inode size transition must not prove matches: ${JSON.stringify(fast)}`,
            );
        } finally {
            fileHandlePrototype.read = originalRead;
        }
        assert.equal(mutated, true);
        // Once the mutation settles, the full comparison proves the difference
        // the fast path was required to protect.
        const full = new FileSynchronizer(root, [], ['.ts'], {
            sourceCheckpoint: checkpoint,
            additionalObservablePaths: ['run'],
        });
        assert.deepEqual(await full.comparePathsToOwnedCheckpoint(['run']), { status: 'differs' });
    });
});

test('mutable and shallow frozen checkpoints never cache and hash mutation changes admission', async () => {
    await fixture(async (root, checkpoint) => {
        const owner = registry();
        for (const shallow of [false, true]) {
            const mutable = JSON.parse(JSON.stringify(checkpoint)) as PublicationSourceCheckpoint;
            if (shallow) Object.freeze(mutable);
            const first = owner.getPublicationSourceComparison(root, mutable, [], ['.ts']);
            assert.notEqual(owner.getPublicationSourceComparison(root, mutable, [], ['.ts']), first);
            mutable.fileHashes[0]![1] = '0'.repeat(64);
            const changed = owner.getPublicationSourceComparison(root, mutable, [], ['.ts']);
            assert.deepEqual(await first.comparePathsToOwnedCheckpoint(['source.ts']), { status: 'matches' });
            assert.deepEqual(await results(changed), await results(new FileSynchronizer(root, [], ['.ts'], { sourceCheckpoint: mutable })));
            assert.deepEqual(await changed.comparePathsToOwnedCheckpoint(['source.ts']), { status: 'differs' });
        }
    });
});

test('registered mutable synchronizer commits cannot advance comparison source authority', async () => {
    await fixture(async (root, checkpoint) => {
        freeze(checkpoint);
        const owner = registry();
        const mutable = new FileSynchronizer(root, [], ['.ts'], { sourceCheckpoint: checkpoint });
        owner.registerSynchronizerForPublication('collection', 'pinned', mutable);
        const comparison = owner.getPublicationSourceComparison(root, checkpoint, [], ['.ts']);
        assert.notEqual(comparison, mutable);
        assert.equal(owner.getSynchronizerForPublication('collection', 'pinned'), mutable);
        fs.writeFileSync(path.join(root, 'source.ts'), 'export const advanced = 200;\n');
        await (await mutable.prepareChanges()).commit();
        assert.deepEqual(await mutable.comparePathsToOwnedCheckpoint(['source.ts']), { status: 'matches' });
        assert.deepEqual(await comparison.comparePathsToOwnedCheckpoint(['source.ts']), { status: 'differs' });
        owner.clearSynchronizerForCollection('collection');
        assert.equal(owner.getPublicationSourceComparison(root, checkpoint, [], ['.ts']), comparison);
        assert.equal(owner.getActiveSynchronizers().size, 0);
    });
});

test('uncertain frozen accessor witnesses stay uncached and frozen invalid checkpoints still validate', async () => {
    await fixture(async (root, checkpoint) => {
        const owner = registry();
        freeze(checkpoint);
        const accessor = Object.freeze({
            ...checkpoint,
            get fileHashes() { return checkpoint.fileHashes; },
        });
        assert.notEqual(
            owner.getPublicationSourceComparison(root, accessor, [], ['.ts']),
            owner.getPublicationSourceComparison(root, accessor, [], ['.ts']),
        );
        const invalid = freeze({ ...checkpoint, fileHashes: [['source.ts', 'invalid']] }) as PublicationSourceCheckpoint;
        assert.throws(() => owner.getPublicationSourceComparison(root, invalid, [], ['.ts']), /Invalid publication source hash/);
    });
});

// Alias ownership depends only on object identity, with no filesystem state.
function fakeSynchronizer(): FileSynchronizer {
    return {} as FileSynchronizer;
}

test('four fresh generations retain only two current aliases and clearing family retires both', () => {
    const owner = registry();
    for (let generation = 0; generation < 4; generation++) {
        const synchronizer = fakeSynchronizer();
        const physical = `physical-${generation}`;
        const publicationId = `publication-${generation}`;
        owner.registerSynchronizerForPublication(physical, publicationId, synchronizer);
        owner.registerSynchronizerForPublication('family', publicationId, synchronizer);
        assert.deepEqual(owner.getActiveSynchronizers(), new Map([[physical, synchronizer], ['family', synchronizer]]));
        for (let previous = 0; previous < generation; previous++) {
            assert.equal(owner.getMutationTarget(`physical-${previous}`), undefined);
        }
        assert.equal(owner.getMutationTarget('family'), undefined);
        owner.setMutationTarget(physical, 'target');
        owner.setMutationTarget('family', 'target');
    }
    owner.clearSynchronizerForCollection('family');
    assert.equal(owner.getActiveSynchronizers().size, 0);
    for (let generation = 0; generation < 4; generation++) {
        assert.equal(owner.getMutationTarget(`physical-${generation}`), undefined);
    }
    assert.equal(owner.getMutationTarget('family'), undefined);
});

test('clearing physical retires its family and preserves other roots and unrelated targets', () => {
    const owner = registry();
    const first = fakeSynchronizer();
    const other = fakeSynchronizer();
    for (const [key, synchronizer] of [['physical', first], ['family', first], ['other-physical', other], ['other-family', other]] as const) {
        owner.registerSynchronizerForPublication(key, 'publication', synchronizer);
        owner.setMutationTarget(key, 'destination');
    }
    owner.setMutationTarget('unrelated', 'physical');
    owner.clearSynchronizerForCollection('physical');
    assert.deepEqual(owner.getActiveSynchronizers(), new Map([['other-physical', other], ['other-family', other]]));
    assert.equal(owner.getMutationTarget('physical'), undefined);
    assert.equal(owner.getMutationTarget('family'), undefined);
    assert.equal(owner.getMutationTarget('other-physical'), 'destination');
    assert.equal(owner.getMutationTarget('other-family'), 'destination');
    assert.equal(owner.getMutationTarget('unrelated'), 'physical');
    owner.setMutationTarget('unregistered', 'destination');
    owner.clearSynchronizerForCollection('unregistered');
    assert.equal(owner.getMutationTarget('unregistered'), undefined);
    assert.equal(owner.getMutationTarget('unrelated'), 'physical');
    assert.equal(owner.getActiveSynchronizers().size, 2);
});

test('same object and publication preserve sibling aliases and their targets', () => {
    const owner = registry();
    const synchronizer = fakeSynchronizer();
    owner.registerSynchronizerForPublication('physical', 'publication', synchronizer);
    owner.registerSynchronizerForPublication('family', 'publication', synchronizer);
    owner.setMutationTarget('physical', 'physical-target');
    owner.setMutationTarget('family', 'family-target');
    owner.registerSynchronizerForPublication('family', 'publication', synchronizer);
    assert.deepEqual(owner.getActiveSynchronizers(), new Map([['physical', synchronizer], ['family', synchronizer]]));
    assert.equal(owner.getMutationTarget('physical'), 'physical-target');
    assert.equal(owner.getMutationTarget('family'), undefined);
});

test('same object advancing publication retires old aliases and their targets only', () => {
    const owner = registry();
    const synchronizer = fakeSynchronizer();
    const other = fakeSynchronizer();
    owner.registerSynchronizerForPublication('physical-old', 'old', synchronizer);
    owner.registerSynchronizerForPublication('family', 'old', synchronizer);
    owner.registerSynchronizerForPublication('other-root', 'other', other);
    for (const key of ['physical-old', 'family', 'other-root']) owner.setMutationTarget(key, 'target');
    owner.registerSynchronizerForPublication('physical-new', 'new', synchronizer);
    assert.deepEqual(owner.getActiveSynchronizers(), new Map([['other-root', other], ['physical-new', synchronizer]]));
    assert.equal(owner.getSynchronizerForPublication('physical-new', 'new'), synchronizer);
    assert.equal(owner.getMutationTarget('physical-old'), undefined);
    assert.equal(owner.getMutationTarget('family'), undefined);
    assert.equal(owner.getMutationTarget('other-root'), 'target');
});

test('replacement retires displaced object but preserves candidate aliases and other roots', () => {
    const owner = registry();
    const active = fakeSynchronizer();
    const candidate = fakeSynchronizer();
    const other = fakeSynchronizer();
    owner.registerSynchronizerForPublication('active-physical', 'active', active);
    owner.registerSynchronizerForPublication('family', 'active', active);
    owner.registerSynchronizerForPublication('candidate-physical', 'candidate', candidate);
    owner.registerSynchronizerForPublication('other-root', 'other', other);
    for (const key of ['active-physical', 'family', 'candidate-physical', 'other-root', 'unrelated']) {
        owner.setMutationTarget(key, `${key}-target`);
    }
    owner.registerSynchronizerForPublication('family', 'candidate', candidate);
    assert.deepEqual(owner.getActiveSynchronizers(), new Map([
        ['candidate-physical', candidate], ['other-root', other], ['family', candidate],
    ]));
    assert.equal(owner.getMutationTarget('active-physical'), undefined);
    assert.equal(owner.getMutationTarget('family'), undefined);
    for (const key of ['candidate-physical', 'other-root', 'unrelated']) {
        assert.equal(owner.getMutationTarget(key), `${key}-target`);
    }
});

test('recreate without authority retires aliases; required authority failure preserves them', async () => {
    const owner = registry();
    const synchronizer = fakeSynchronizer();
    const other = fakeSynchronizer();
    owner.registerSynchronizerForPublication('physical', 'publication', synchronizer);
    owner.registerSynchronizerForPublication('family', 'publication', synchronizer);
    owner.registerSynchronizerForPublication('other-root', 'other', other);
    for (const key of ['physical', 'family', 'other-root']) owner.setMutationTarget(key, 'target');
    await assert.rejects(owner.recreateSynchronizerForCodebase('family', () => assert.fail('no authority'), {
        requireAuthorityCheckpoint: true,
    }), /no current Publication source checkpoint/);
    assert.equal(owner.getActiveSynchronizers().size, 3);
    await owner.recreateSynchronizerForCodebase('family', () => assert.fail('no authority'));
    assert.deepEqual(owner.getActiveSynchronizers(), new Map([['other-root', other]]));
    assert.equal(owner.getMutationTarget('physical'), undefined);
    assert.equal(owner.getMutationTarget('family'), undefined);
    assert.equal(owner.getMutationTarget('other-root'), 'target');
});

test('a verified read refreshes legacy stat evidence without advancing publication hashes', async t => {
    await fixture(async (root, checkpoint) => {
        const now = Date.now() + 5000;
        t.mock.method(Date, 'now', () => now);
        const comparison = new FileSynchronizer(root, [], ['.ts'], { sourceCheckpoint: checkpoint });
        const original = comparison.getSourceCheckpoint();
        const open = t.mock.method(fs.promises, 'open');
        assert.deepEqual(await comparison.compareSourceObservationToOwnedCheckpoint(), { status: 'matches' });
        assert.ok(open.mock.callCount() > 0);
        open.mock.resetCalls();
        assert.deepEqual(await comparison.compareSourceObservationToOwnedCheckpoint(), { status: 'matches' });
        assert.equal(open.mock.callCount(), 0);
        assert.deepEqual(await comparison.compareAllSourceToOwnedCheckpoint(), { status: 'matches' });
        assert.ok(open.mock.callCount() > 0);
        const file = path.join(root, 'source.ts');
        fs.writeFileSync(file, 'export const value = 2;\n');
        fs.utimesSync(file, new Date(0), new Date(0));
        assert.deepEqual(await comparison.compareSourceObservationToOwnedCheckpoint(), sourceDiffers[2]);
        assert.deepEqual(comparison.getSourceCheckpoint(), original);
    });
});
