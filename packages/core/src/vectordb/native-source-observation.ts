import { spawn, type ChildProcess } from 'node:child_process';
import { queryExecutable } from './native-artifact';
import { decodeNativeObservation, type NativeFileStat } from './native-literal';

const LIMIT = 256;
const DEADLINE_MS = 750;
const MAX_REQUEST_BYTES = 96 * 1024;
type ParentWitness = Readonly<{ dev: bigint; ino: bigint }>;
type Observation = ReadonlyMap<string, NativeFileStat>;
type ObserverOptions = {
    deadlineMs?: number;
    launch?: (executable: string, rootFd: number) => ChildProcess;
};

function field(value: string, max: number, directory = false): Buffer | null {
    const bytes = Buffer.from(value, 'utf8');
    if (
        bytes.toString('utf8') !== value || bytes.length > max
        || value.includes('\0') || value.includes('\\')
        || (!directory && value.includes('/'))
        || ((value || !directory) && value.split('/').some(c => !c || c === '.' || c === '..'))
    ) return null;
    const length = Buffer.allocUnsafe(4);
    length.writeUInt32LE(bytes.length);
    return Buffer.concat([length, bytes]);
}

function request(sequence: number, directory: string, parent: ParentWitness, names: readonly string[]): Buffer | null {
    if (!names.length || names.length > LIMIT || new Set(names).size !== names.length) return null;
    const prefix = field(directory,4095,true);
    if (!prefix || parent.dev < 0n || parent.ino < 0n ||
        parent.dev > 0xffffffffffffffffn || parent.ino > 0xffffffffffffffffn) return null;
    const header = Buffer.allocUnsafe(8), authority = Buffer.allocUnsafe(20);
    header.writeUInt32LE(sequence,4);
    authority.writeBigUInt64LE(parent.dev,0);
    authority.writeBigUInt64LE(parent.ino,8);
    authority.writeUInt32LE(names.length,16);
    const parts = [header,prefix,authority];
    for (const name of names) {
        const item = field(name,255);
        if (!item) return null;
        parts.push(item);
    }
    const size = parts.reduce((sum,b)=>sum+b.length,0);
    if (size - 4 > MAX_REQUEST_BYTES) return null;
    header.writeUInt32LE(size-4,0);
    return Buffer.concat(parts,size);
}

type Worker = { proc: ChildProcess; closed: Promise<void>; };
const defaultLaunch: NonNullable<ObserverOptions['launch']> = (executable, rootFd) =>
    spawn(executable,['serve-source-observation'],{stdio:['pipe','pipe','ignore',rootFd]});

/**
 * One read-only worker owned by one root scan; no concurrent request queue.
 * A bad frame, failed launch or deadline retires it before JS fallback.
 */
export class NativeSourceObservation {
    readonly batchLimit = LIMIT;
    private worker?: Worker;
    private retirement?: Promise<void>;
    private sequence = 0;
    private unavailable = false;
    private busy = false;

    constructor(private rootFd: number, private executable: string, private options: ObserverOptions = {}) {}

    private start(): Worker {
        const proc = (this.options.launch ?? defaultLaunch)(this.executable,this.rootFd);
        const closed = new Promise<void>(resolve => proc.once('close', () => {
            if (this.worker?.proc === proc) this.unavailable = true;
            resolve();
        }));
        // The active request listens too. After a request fails, an EPIPE or
        // process error during retirement must not become an unhandled event.
        proc.on('error', () => undefined);
        proc.stdin?.on('error', () => undefined);
        proc.stdout?.on('error', () => undefined);
        this.worker = { proc,closed };
        return this.worker;
    }

    async observe(directory: string, parent: ParentWitness, names: readonly string[], signal?: AbortSignal): Promise<Observation | null> {
        signal?.throwIfAborted();
        if (this.unavailable || this.busy || this.sequence >= 0xffff_ffff) return null;
        const sequence = ++this.sequence;
        const frame = request(sequence,directory,parent,names);
        if (!frame) return null;
        this.busy = true;
        try {
            const worker = this.worker ?? this.start();
            const response = await this.exchange(worker,frame,names.length,signal);
            signal?.throwIfAborted();
            if (response.readUInt32LE(0) !== sequence) throw new Error('Native observation sequence mismatch');
            return new Map(decodeNativeObservation(response.subarray(4),names).flatMap(row =>
                row.status === 'ok' && row.stat ? [[row.relPath,row.stat] as const] : []));
        } catch {
            this.unavailable = true;
            await this.retire(true);
            signal?.throwIfAborted();
            return null;
        } finally {
            this.busy = false;
        }
    }

    private exchange(worker: Worker, frame: Buffer, count: number, signal?: AbortSignal): Promise<Buffer> {
        const { proc } = worker;
        const input = proc.stdin, output = proc.stdout;
        if (!input || !output || proc.exitCode !== null || proc.signalCode !== null) {
            return Promise.reject(new Error('Native observation worker is unavailable'));
        }
        // Four-byte frame length, sequence, count and at most 58 bytes/row.
        const buffer = Buffer.allocUnsafe(12+count*58);
        return new Promise((resolve,reject) => {
            let used = 0;
            let finished = false;
            const timer = setTimeout(() => fail(new Error('Native observation deadline exceeded')),
                this.options.deadlineMs ?? DEADLINE_MS);
            const onAbort = () => fail(signal?.reason);
            const onClose = () => fail(new Error('Native observation worker exited'));
            function cleanup() {
                finished = true;
                clearTimeout(timer);
                output!.pause();
                output!.off('data',onData);
                output!.off('error',fail);
                input!.off('error',fail);
                proc.off('error',fail);
                proc.off('close',onClose);
                signal?.removeEventListener('abort',onAbort);
            }
            function fail(error: unknown) {
                if (finished) return;
                cleanup();
                reject(error);
            }
            function onData(chunk: Buffer) {
                if (chunk.length > buffer.length-used) return fail(new Error('Oversized native observation frame'));
                used += chunk.copy(buffer,used);
                if (used < 4) return;
                const length = buffer.readUInt32LE(0);
                if (length < 8 || length > buffer.length-4 || used > 4+length) {
                    return fail(new Error('Malformed native observation frame length'));
                }
                if (used === 4+length) {
                    cleanup();
                    resolve(buffer.subarray(4,used));
                }
            }
            signal?.addEventListener('abort',onAbort,{once:true});
            output.on('data',onData);
            output.on('error',fail);
            input.on('error',fail);
            proc.on('error',fail);
            proc.once('close',onClose);
            if (signal?.aborted) onAbort();
            if (finished) return;
            output.resume();
            try { input.write(frame); } catch (error) { fail(error); }
        });
    }

    private retire(force: boolean): Promise<void> {
        if (this.retirement) return this.retirement;
        const active = this.worker;
        if (!active) return Promise.resolve();
        this.worker = undefined;
        const kill = () => { try { active.proc.kill('SIGKILL'); } catch { /* already gone */ } };
        // Even a graceful EOF close is bounded, and nothing is handed back to
        // the scanner before the OS reports the child and its pipes are closed.
        const timer = setTimeout(kill,DEADLINE_MS);
        if (force) kill();
        else {
            try { active.proc.stdin?.end(); } catch { kill(); }
        }
        this.retirement = active.closed.finally(() => clearTimeout(timer));
        return this.retirement;
    }

    close(): Promise<void> {
        this.unavailable = true;
        return this.retire(this.busy);
    }
}

export function openNativeSourceObservation(rootFd: number): NativeSourceObservation | undefined {
    if (process.platform !== 'linux' || !['x64','arm64'].includes(process.arch)) return;
    try { return new NativeSourceObservation(rootFd,queryExecutable()); }
    catch { return undefined; }
}
