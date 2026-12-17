import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { verifiedExecutable } from '../../utils/native-executable';
import type { SemanticEngine } from './wasm-analyzer';
import { decodeResults, decodeDiagnostics } from './wasm-engine';
import { DIAGNOSTIC_STRUCT_SIZE, RESULT_STRUCT_SIZE, SATORI_SEMANTIC_ABI_VERSION, type RawSemanticDiagnostic } from './wasm-types';

function nativeSemanticAssetPath(): string | undefined {
    if (process.platform !== 'linux' || !['arm64', 'x64'].includes(process.arch)) return;
    try {
        return require.resolve(`@satori-code/native-linux-${process.arch}/assets/semantic-engine/semantic`);
    } catch {
        return;
    }
}

/** Eligibility hint for request framing, not permission to run the asset. */
export function hasNativeSemanticAsset(): boolean {
    return nativeSemanticAssetPath() !== undefined;
}

export function nativeSemanticPath(): string | undefined {
    const executable = nativeSemanticAssetPath();
    if (!executable) return;
    try {
        return verifiedExecutable(executable);
    } catch {
        return;
    }
}

function encodeProject(language: string, auxiliary: string[], sources: string[], root?: string): Buffer {
    let size = 12 + Buffer.byteLength(language) + (root ? 8 + Buffer.byteLength(root) : 0);
    for (const fields of [auxiliary, sources]) {
        for (const value of fields) size += 4 + Buffer.byteLength(value);
    }
    const input = Buffer.allocUnsafeSlow(size);
    let offset = 0;
    function word(n: number) {
        offset = input.writeUInt32LE(n, offset);
    }
    function field(value: string) {
        word(Buffer.byteLength(value));
        offset += input.write(value, offset);
    }
    if (root) { field(''); field(root); }
    field(language);
    word(auxiliary.length / 3);
    auxiliary.forEach(field);
    word(sources.length / 2);
    sources.forEach(field);
    return input;
}

function decodeProject(bytes: Buffer) {
    const count = bytes.readUInt32LE(4);
    const diagnostics = bytes.readUInt32LE(8);
    const diagnosticStart = 16 + count * RESULT_STRUCT_SIZE;
    const strings = diagnosticStart + diagnostics * DIAGNOSTIC_STRUCT_SIZE;
    if (bytes.readUInt32LE(0) !== SATORI_SEMANTIC_ABI_VERSION || strings + bytes.readUInt32LE(12) !== bytes.length) {
        throw new Error('Invalid native semantic result frame');
    }
    const memory = {
        getValue(pos: number, type: string) {
            if (type === 'i8') return bytes.readInt8(pos);
            if (type === 'float') return bytes.readFloatLE(pos);
            return bytes.readInt32LE(pos);
        },
        UTF8ToString(pos: number) {
            const end = bytes.indexOf(0, pos);
            if (pos < strings || end < pos) throw new Error('Invalid native semantic string');
            return bytes.toString('utf8', pos, end);
        },
    };
    return {
        results: decodeResults(memory, count, 16, strings),
        diagnostics: decodeDiagnostics(memory, diagnostics, diagnosticStart, strings),
    };
}

export class DiskObservationChanged extends Error {}
export class NativeUnavailable extends Error {}

export function runNative(executable: string, input: Uint8Array, signal: AbortSignal): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        signal.throwIfAborted();
        const unavailable = (error: unknown) =>
            new NativeUnavailable(error instanceof Error ? error.message : String(error), { cause: error });
        let child: ChildProcessWithoutNullStreams;
        try {
            child = spawn(executable, []);
        } catch (error) {
            reject(unavailable(error));
            return;
        }
        const output: Buffer[] = [];
        let bytes = 0;
        let diagnostic = '';
        let outputFailure: Error | undefined;
        let transportFailure: NativeUnavailable | undefined;
        const kill = () => { child.kill('SIGKILL'); };
        signal.addEventListener('abort', kill, { once: true });
        const brokenTransport = (error: Error) => { transportFailure ??= unavailable(error); };
        child.on('error', brokenTransport);
        child.stdin.on('error', brokenTransport);
        child.stderr.on('data', chunk => { if (diagnostic.length < 4096) diagnostic += chunk; });
        child.stdout.on('data', chunk => {
            if (outputFailure) return;
            bytes += chunk.length;
            if (bytes <= 100 * 1024 * 1024) output.push(chunk);
            else {
                outputFailure = new Error('Native semantic output exceeds limit');
                kill();
            }
        });
        child.on('close', (code, crash) => {
            signal.removeEventListener('abort', kill);
            if (signal.aborted) reject(signal.reason);
            else if (code === 5) reject(new DiskObservationChanged('Source observation changed'));
            else if (code === 2 || code === 3) reject(new Error(diagnostic.trim() || 'Invalid semantic input'));
            // An early EPIPE can precede the real exit status. The explicit
            // input, disk and output-limit outcomes above are not retryable.
            else if (outputFailure) reject(outputFailure);
            else if (crash) reject(new NativeUnavailable('Semantic engine terminated by ' + crash, { cause: transportFailure }));
            else if (transportFailure) reject(transportFailure);
            else if (code !== 0) reject(new NativeUnavailable('Semantic engine exited with status ' + code));
            else {
                const result = Buffer.allocUnsafeSlow(bytes);
                let offset = 0;
                for (const chunk of output) offset += chunk.copy(result, offset);
                resolve(result);
            }
        });
        child.stdin.end(input);
    });
}

export function nativeSemanticEngine(executable: string, timeout: number,
    run = (input: Buffer) => runNative(executable, input, AbortSignal.timeout(timeout)), root?: string): SemanticEngine {
    return {
        async createSession(language) {
            const sources: string[] = [];
            const auxiliary: string[] = [];
            let diagnostics: RawSemanticDiagnostic[] = [];
            return {
                addSource(path, source) { sources.push(path, source); },
                addAuxiliary(role, path, source) { auxiliary.push(role, path, source); },
                async prepare() { /* The native process prepares its trees during resolve. */ },
                async resolve() {
                    const output = await run(encodeProject(language, auxiliary, sources, root));
                    const decoded = decodeProject(output);
                    diagnostics = decoded.diagnostics;
                    return decoded.results;
                },
                diagnostics() { return diagnostics; },
                destroy() { sources.length = auxiliary.length = diagnostics.length = 0; },
            };
        },
    };
}
