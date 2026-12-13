import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { Socket } from 'node:net';
import { openArtifact, queryExecutable } from './native-artifact';

type Hit = [number, number];

function serve(fd: number) {
    const child = spawn(queryExecutable(), ['serve', '/proc/self/fd/3'], { stdio: ['pipe', 'pipe', 'inherit', fd] });
    const input = child.stdin as Socket;
    const output = child.stdout as Socket;
    const pending: { resolve(hits: Hit[]): void; reject(error: Error): void }[] = [];
    let failure: Error | undefined;
    function fail(error: Error) {
        failure ??= error;
        for (const request of pending.splice(0)) request.reject(failure);
        child.kill();
    }
    child.on('error', fail);
    input.on('error', fail);
    output.on('error', fail);
    const closed = new Promise<void>(resolve => child.once('close', code => {
        fail(new Error('Native query worker stopped with code ' + code));
        resolve();
    }));
    createInterface({ input: output }).on('line', line => {
        try {
            const hits: Hit[] = JSON.parse(line);
            if (!pending.length || !Array.isArray(hits)) throw new Error('Unexpected query worker response');
            pending.shift()!.resolve(hits);
            if (!pending.length) {
                child.unref();
                input.unref();
                output.unref();
            }
        } catch (error) { fail(error as Error); }
    });
    return {
        closed,
        async search(op: string, k: number, query: string, after: Hit | [], signal?: AbortSignal): Promise<Hit[]> {
            signal?.throwIfAborted();
            if (failure) throw failure;
            if (/[\r\n\t]/.test(query)) throw new Error('Invalid native query');
            child.ref();
            input.ref();
            output.ref();
            // Drain exactly one bounded response before honouring cancellation. Killing
            // the shared worker races the next request on the same generation.
            try {
                return await new Promise<Hit[]>((resolve, reject) => {
                    pending.push({ resolve, reject });
                    input.write([op, k, query, ...after].join('\t') + '\n');
                });
            } finally {
                signal?.throwIfAborted();
            }
        },
        async close() {
            child.ref();
            input.end();
            await closed;
        },
    };
}

export class NativeReader {
    readonly artifact;
    private worker?: ReturnType<typeof serve>;
    private idle?: NodeJS.Timeout;
    private users = 0;

    constructor(file: string, name: string, private readonly retire: () => void) {
        this.artifact = openArtifact(file, name);
    }

    get active() { return this.users > 0; }

    async use<T>(run: (reader: NativeReader) => Promise<T>) {
        clearTimeout(this.idle);
        this.users++;
        try {
            return await run(this);
        } finally {
            if (!--this.users) this.idle = setTimeout(this.retire, 30_000).unref();
        }
    }

    search(...args: Parameters<ReturnType<typeof serve>['search']>) {
        if (!this.worker) {
            const worker = this.worker = serve(this.artifact.fd);
            void worker.closed.then(() => { if (this.worker === worker) this.worker = undefined; });
        }
        return this.worker.search(...args);
    }

    async close() {
        clearTimeout(this.idle);
        this.artifact.close();
        await this.worker?.close();
    }
}
