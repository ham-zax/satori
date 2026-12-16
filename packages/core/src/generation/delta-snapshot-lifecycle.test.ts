import assert from 'node:assert/strict';
import fs from 'node:fs';
import { setImmediate as turn } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import { Context } from '../core/context';
import { SATORI_STRICT_BACKGROUND_ENV } from '../runtime-contract';
import { clearBackgroundDiagnostics, getBackgroundDiagnostics } from '../runtime/background-diagnostics';
import { IndexGenerationWorkflow, type IndexGenerationWorkflowPorts } from './index-generation-workflow';

function gate() {
    let release!: () => void;
    const waiting = new Promise<void>(resolve => { release = resolve; });
    return { waiting, release };
}

function fixture(t: TestContext, strict = true) {
    const previous = process.env[SATORI_STRICT_BACKGROUND_ENV];
    process.env[SATORI_STRICT_BACKGROUND_ENV] = strict ? '1' : '0';
    clearBackgroundDiagnostics();
    t.after(() => {
        clearBackgroundDiagnostics();
        if (previous === undefined) delete process.env[SATORI_STRICT_BACKGROUND_ENV];
        else process.env[SATORI_STRICT_BACKGROUND_ENV] = previous;
    });
    const writes = new Map<string, Promise<void>>();
    // Block the real writer at its first witness, then either fail the witness
    // check or report a missing directory (a normal best-effort skip).
    const lstat = fs.promises.lstat;
    t.mock.method(fs.promises, 'lstat', async (path: string, options: object) => {
        const write = writes.get(path);
        if (!write) return lstat(path, options);
        const failure = await write.catch(error => error);
        return { isDirectory(): boolean {
            if (failure) throw failure;
            return false;
        } };
    });
    const workflow = new IndexGenerationWorkflow({
        embedding: {},
        vectorDatabase: {},
        getIsHybrid: () => { throw new Error('entered full rebuild'); },
        canonicalizeCodebasePath: (path: string) => path,
        refreshRuntimePolicyAuthority: () => { throw new Error('entered new sync'); },
    } as unknown as IndexGenerationWorkflowPorts);
    const internals = workflow as unknown as {
        pendingDeltaSnapshots: Map<string, unknown>;
        startPendingDeltaSnapshot(root: string, navigation: { publicationId: string; navigationRoot: string }, state: object): void;
    };
    const start = (root: string, write: Promise<void>) => {
        const publicationId = 'pack-' + writes.size;
        const navigationRoot = '/mock/' + publicationId + '/navigation';
        writes.set(navigationRoot, write);
        internals.startPendingDeltaSnapshot(root, { publicationId, navigationRoot }, {});
    };
    const context: Context = Object.assign(Object.create(Context.prototype), { indexGenerationWorkflow: workflow });
    return { start, workflow, context, pending: internals.pendingDeltaSnapshots };
}

for (const when of ['before', 'during']) {
    test(`strict delta failure ${when} next sync reaches that sync exactly once`, async t => {
        const { start, workflow, pending } = fixture(t);
        const barrier = gate();
        const failure = new Error('strict pack failed');
        start('/repo', barrier.waiting.then(() => { throw failure; }));
        if (when === 'before') {
            barrier.release();
            await turn();
        }
        const sync = assert.rejects(workflow.reindexByChange('/repo'), error => error === failure);
        await turn();
        barrier.release();
        await sync;
        assert.equal(pending.size, 0);
        await assert.rejects(workflow.reindexByChange('/repo'), /entered new sync/);
    });
}

for (const when of ['before', 'during'] as const) {
    test(`full rebuild observes strict delta failure ${when} rebuild and leaves other roots alone`, async t => {
        const { start, workflow, pending } = fixture(t);
        const barrier = gate(), other = gate();
        const failure = new Error('strict pack failed');
        start('/other', other.waiting);
        start('/repo', barrier.waiting.then(() => { throw failure; }));
        if (when === 'before') {
            barrier.release();
            await turn();
        }
        const rebuild = () => workflow.indexCodebase('/repo', undefined, {
            rootMutationLease: { canonicalRoot: '/repo', operationId: 'next' } as never,
        });
        const result = rebuild().catch(error => error);
        await turn();
        barrier.release();
        try {
            assert.equal(await result, failure);
            assert.deepEqual([...pending.keys()], ['/other']);
            await assert.rejects(rebuild(), /entered full rebuild/);
        } finally {
            other.release();
            await workflow.drainPendingDeltaSnapshots();
        }
    });
}

test('successful and best-effort writes retire without a drain and retain diagnostics', async t => {
    const { start, context, pending } = fixture(t, false);
    start('/ok', Promise.resolve());
    const error = new Error('nonfatal pack');
    start('/failed', Promise.reject(error));
    await turn();
    assert.equal(pending.size, 0);
    assert.deepEqual(getBackgroundDiagnostics().map(x => x.error), [error]);
    await context.dispose();
});

test('overlapping sync and disposal both observe a blocked failure and wait for every owned pack', async t => {
    const { start, workflow, context, pending } = fixture(t);
    const first = gate(), other = gate();
    const failure = new Error('first write failed');
    start('/a', first.waiting.then(() => { throw failure; }));
    start('/a', Promise.resolve());
    start('/b', other.waiting);
    await turn();
    const sync = workflow.reindexByChange('/a');
    const observed = sync.catch(error => error);
    await turn();
    let settled = false;
    const disposal = context.dispose().finally(() => { settled = true; }).catch(error => error);
    first.release();
    await turn();
    const returnedEarly = settled;
    other.release();
    assert.equal(await observed, failure);
    assert.equal(await disposal, failure);
    assert.equal(returnedEarly, false);
    assert.equal(pending.size, 0);
});

for (const failure of ['none', 'analyzer', 'both']) {
    test(`context disposal waits for persistence and reports all failures (${failure})`, async t => {
        const { start, context, pending } = fixture(t);
        const barrier = gate();
        const analyzerError = new Error('analyzer disposal failed');
        const packError = new Error('snapshot disposal failed');
        start('/repo', barrier.waiting.then(() => {
            if (failure === 'both') throw packError;
        }));
        let disposed = false;
        Object.assign(context, {
            semanticAnalyzer: { dispose: async () => { if (failure !== 'none') throw analyzerError; } },
            resolutionAnalyzer: { dispose: async () => { disposed = true; } },
        });
        let settled = false;
        const closing = context.dispose();
        assert.equal(context.dispose(), closing);
        const result = closing.finally(() => { settled = true; }).catch(error => error);
        await turn();
        const returnedEarly = settled;
        barrier.release();
        const error = await result;
        assert.equal(returnedEarly, false);
        assert.equal(disposed, true);
        if (failure === 'none') assert.equal(error, undefined);
        if (failure === 'analyzer') assert.equal(error, analyzerError);
        if (failure === 'both') {
            assert.ok(error instanceof AggregateError);
            assert.deepEqual(new Set(error.errors), new Set([analyzerError, packError]));
        }
        assert.equal(pending.size, 0);
    });
}
