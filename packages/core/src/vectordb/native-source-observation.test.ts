import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { NativeSourceObservation } from './native-source-observation';
import { queryExecutable } from './native-artifact';
import { FileSynchronizer } from '../sync/synchronizer';

const executable = (() => { try { return queryExecutable(); } catch { return undefined; } })();
function fixture(t: TestContext) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'source-observation-'));
    const fd = fs.openSync(root, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    t.after(() => { fs.closeSync(fd); fs.rmSync(root, { recursive:true, force:true }); });
    return { root, fd, witness: fs.fstatSync(fd, { bigint:true }) };
}
const gone = (pid: number) => assert.throws(() => process.kill(pid,0), { code:'ESRCH' });

test('accepted rows exactly match an independent filesystem stat in request order', { skip:!executable }, async t => {
    const { root, fd, witness } = fixture(t);
    const names = Array.from({length:17}, (_, i) => 'name-' + (16-i) + '.ts');
    for (const [i,name] of names.entries()) {
        fs.writeFileSync(path.join(root,name), 'x'.repeat(3*i));
        fs.utimesSync(path.join(root,name), 1_700_000_000, 1_700_000_000 + i/7);
    }
    const worker = new NativeSourceObservation(fd,executable!);
    try {
        const actual = await worker.observe('',witness,names);
        assert.deepEqual([...actual!.keys()],names);
        for(const name of names) {
            const { dev, ino, size, mtimeNs, ctimeNs } = fs.lstatSync(path.join(root,name),{bigint:true});
            assert.deepEqual(actual!.get(name), { dev,ino,size,mtimeNs,ctimeNs });
        }
    } finally { await worker.close(); }
});

test('replacing a parent, linking a file, and a non-file decline native observation', { skip:!executable }, async t => {
    const { root, fd } = fixture(t);
    const sub = path.join(root,'parent');
    fs.mkdirSync(sub);
    fs.writeFileSync(path.join(sub,'real.ts'),'original');
    fs.symlinkSync('real.ts',path.join(sub,'link.ts'));
    fs.mkdirSync(path.join(sub,'dir.ts'));
    const parent = fs.statSync(sub,{bigint:true});
    const worker = new NativeSourceObservation(fd,executable!);
    try {
        const mixed = await worker.observe('parent',parent,['link.ts','real.ts','dir.ts','missing.ts']);
        assert.deepEqual([...mixed!.keys()],['real.ts']);
        fs.renameSync(sub,path.join(root,'parked'));
        fs.mkdirSync(sub);
        fs.writeFileSync(path.join(sub,'real.ts'),'replacement');
        assert.equal((await worker.observe('parent',parent,['real.ts']))?.size,0);
        fs.rmSync(sub,{recursive:true});
        fs.symlinkSync('parked',sub);
        assert.equal((await worker.observe('parent',parent,['real.ts']))?.size,0);
        assert.equal(await worker.observe('..',parent,['real.ts']),null);
    } finally { await worker.close(); }
});

test('a corrupt reply closes its worker and cannot supply a filesystem witness', async t => {
    const { fd,witness } = fixture(t);
    let pid = 0;
    const corrupt = 'process.stdin.once("data",()=>process.stdout.write(Buffer.from("0a0000000100000001000000ff00","hex")));';
    const worker = new NativeSourceObservation(fd,process.execPath,{
        launch: (command) => {
            const child = spawn(command,['-e',corrupt],{stdio:['pipe','pipe','ignore']});
            pid=child.pid!;
            return child;
        },
    });
    try {
        assert.equal(await worker.observe('',witness,['main.ts']),null);
        assert(pid > 0);
        gone(pid);
        assert.equal(await worker.observe('',witness,['main.ts']),null);
    } finally { await worker.close(); }
});

test('a stalled worker is reaped before abort settles, and a fresh worker can read', { skip:!executable }, async t => {
    const { root,fd,witness } = fixture(t);
    fs.writeFileSync(path.join(root,'main.ts'),'export const answer = 1;');
    const abort = new AbortController();
    let notify!: () => void;
    let fail!: (error: Error) => void;
    const started = new Promise<void>((resolve,reject) => { notify=resolve; fail=reject; });
    let pid = 0;
    const worker = new NativeSourceObservation(fd,process.execPath,{
        launch: (command) => {
            const child = spawn(command,['-e','setInterval(()=>{},60000)'],{stdio:['pipe','pipe','ignore']});
            child.once('spawn',()=>{ pid=child.pid!; notify(); });
            child.once('error',fail);
            return child;
        },
    });
    const fresh = new NativeSourceObservation(fd,executable!);
    try {
        const operation=worker.observe('',witness,['main.ts'],abort.signal);
        await started;
        const reason = new Error('fixture abort');
        abort.abort(reason);
        await assert.rejects(operation,err=>err===reason);
        gone(pid);
        assert((await fresh.observe('',witness,['main.ts']))?.has('main.ts'));
    } finally { await worker.close(); await fresh.close(); }
});

test('deadline fallback reaps a stalled observer before returning', async t => {
    const { fd,witness } = fixture(t);
    let pid=0;
    const worker = new NativeSourceObservation(fd,process.execPath,{
        deadlineMs:30,
        launch: (command) => {
            const child = spawn(command,['-e','setInterval(()=>{},60000)'],{stdio:['pipe','pipe','ignore']});
            pid=child.pid!;
            return child;
        },
    });
    try {
        assert.equal(await worker.observe('',witness,['main.ts']),null);
        assert(pid>0);
        gone(pid);
    } finally { await worker.close(); }
});

test('opt-in sync keeps policy and hashes same-size edits and rejects final-observation changes', { skip:!executable }, async t => {
    const { root } = fixture(t);
    const previous = process.env.SATORI_RUST_SOURCE_OBSERVE;
    process.env.SATORI_RUST_SOURCE_OBSERVE = '1';
    t.after(() => {
        if(previous===undefined) delete process.env.SATORI_RUST_SOURCE_OBSERVE;
        else process.env.SATORI_RUST_SOURCE_OBSERVE=previous;
    });
    for(let i=0;i<12;i++) fs.writeFileSync(path.join(root,'s'+i+'.ts'), 'export const x = 1;');
    const file=path.join(root,'s0.ts'), original=fs.statSync(file);
    const sync=new FileSynchronizer(root,[],['.ts']);
    const initial=await sync.prepareChanges();
    await initial.commit();
    fs.writeFileSync(file,'export const x = 2;');
    fs.utimesSync(file,original.atime,original.mtime);
    const observe = t.mock.method(NativeSourceObservation.prototype, 'observe');
    const signal = new AbortController().signal;
    assert.deepEqual(await sync.compareSourceObservationToOwnedCheckpoint(), { status: 'differs', changedPaths: ['s0.ts'] });
    assert.equal(observe.mock.callCount(), 0, 'read-only freshness launched the native worker');
    const prepared = await sync.prepareChanges({ publicationSignal: signal });
    assert.equal(observe.mock.callCount(), 0, 'discovery launched the native worker before the final publication check');
    assert.deepEqual(prepared.changes.modified,['s0.ts']);
    assert.equal(prepared.fileHashes.get('s0.ts'),createHash('sha256').update('export const x = 2;').digest('hex'));
    await prepared.assertSourceObservationCurrent();
    assert.equal(observe.mock.callCount(), 1, 'the prepared writer did not use its bounded Rust check');
    assert.equal(observe.mock.calls[0]?.arguments[3], signal);
    fs.writeFileSync(file,'export const x = 3;');
    fs.utimesSync(file,original.atime,original.mtime);
    await assert.rejects(prepared.assertSourceObservationCurrent(),/source_observation_changed|changed/i);
});

test('cancellation reaches the live publication observation without advancing the checkpoint', {
    skip: !executable,
}, async t => {
    const { root } = fixture(t);
    t.mock.method(NativeSourceObservation.prototype, 'observe', async (...[, , , signal]: Parameters<NativeSourceObservation['observe']>) => {
        assert.equal(signal, controller.signal, 'writer did not forward cancellation to its observation');
        controller.abort(reason);
        signal?.throwIfAborted();
        return null;
    });
    const previous = process.env.SATORI_RUST_SOURCE_OBSERVE;
    process.env.SATORI_RUST_SOURCE_OBSERVE = '1';
    t.after(() => {
        if (previous === undefined) delete process.env.SATORI_RUST_SOURCE_OBSERVE;
        else process.env.SATORI_RUST_SOURCE_OBSERVE = previous;
    });
    const controller = new AbortController();
    const reason = new Error('cancelled at native observation');
    for (let i = 0; i < 5; i++) fs.writeFileSync(path.join(root, `p${i}.ts`), 'const x = 1;');
    const sync = new FileSynchronizer(root, [], ['.ts']);
    const prepared = await sync.prepareChanges({ publicationSignal: controller.signal });
    await assert.rejects(prepared.assertSourceObservationCurrent(), error => error === reason);
    assert.deepEqual(sync.getTrackedRelativePaths(), []);
});
