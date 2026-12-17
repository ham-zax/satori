import { MessageChannel, type MessagePort, parentPort } from 'node:worker_threads';
import { WasmSemanticProjectAnalyzer } from './wasm-analyzer';
import type {
    SemanticProjectInput,
    SemanticPartialFile,
    SemanticProviderCoverage,
    SemanticResolvedOccurrence,
    SemanticSkippedFile,
} from '../contracts';

import { DiskObservationChanged, NativeUnavailable, nativeSemanticEngine, nativeSemanticPath } from './native-engine';

const analyzer = new WasmSemanticProjectAnalyzer();
const executable = nativeSemanticPath();

async function analyze(message: WasmWorkerRequest) {
    if (message.sizes && !executable) {
        parentPort!.postMessage({ id: message.id, inline: true, wasm: true } satisfies RetryRequest);
        return;
    }
    if (executable && !message.wasm) {
        const engine = nativeSemanticEngine(executable, message.timeoutMs, input => new Promise((resolve, reject) => {
            const { port1, port2 } = new MessageChannel();
            port1.once('message', (reply: NativeReply) => {
                port1.close();
                if ('output' in reply) resolve(Buffer.from(reply.output.buffer, reply.output.byteOffset, reply.output.length));
                else if (reply.changed) reject(new DiskObservationChanged(reply.error));
                else reject(reply.unavailable ? new NativeUnavailable(reply.error) : new Error(reply.error));
            });
            parentPort!.postMessage({ id: message.id, input, port: port2 } satisfies NativeRequest, [port2, input.buffer as ArrayBuffer]);
        }), message.sizes ? message.input.sourceRoot : undefined);
        try {
            return await new WasmSemanticProjectAnalyzer(async () => engine).analyzeProject(message.input, message.sizes ? {
                sizes: message.sizes, load: paths => new Promise(resolve => {
                    const { port1, port2 } = new MessageChannel();
                    port1.once('message', sources => { port1.close(); resolve(sources); });
                    parentPort!.postMessage({ id: message.id, paths, port: port2 } satisfies SourceRequest, [port2]);
                }),
            } : undefined);
        } catch (error) {
            if (message.sizes && (error instanceof DiskObservationChanged || error instanceof NativeUnavailable)) {
                parentPort!.postMessage({ id: message.id, inline: true, wasm: error instanceof NativeUnavailable } satisfies RetryRequest);
                return;
            }
            if (!(error instanceof NativeUnavailable)) throw error;
            console.warn('[satori-semantic] Native analysis failed, retrying in WASM', error);
        }
    }
    return analyzer.analyze(message.input);
}

export type SourceRequest = { id: number; paths: string[]; port: MessagePort };
export type PreparationSourcesRequest = { id: number; needsPreparationSources: true };
export type RetryRequest = { id: number; inline: true; wasm: boolean };
export type NativeRequest = { id: number; input: Uint8Array; port: MessagePort };
export type NativeReply = { output: Uint8Array } | { error: string; unavailable: boolean; changed?: boolean };

export type WasmWorkerRequest = {
    id: number;
    input: SemanticProjectInput;
    timeoutMs: number;
    sizes?: Map<string, number>;
    wasm?: boolean;
    prepareOnly?: true;
    lazyPreparation?: true;
};

export type WasmWorkerResponse =
    | {
        id: number;
        success: true;
        evidence: {
            language: string;
            occurrencesEntries: Array<[string, SemanticResolvedOccurrence[]]>;
            skippedFiles?: readonly SemanticSkippedFile[];
            partialFiles?: readonly SemanticPartialFile[];
            coverage?: SemanticProviderCoverage;
        };
    }
    | {
        id: number;
        success: false;
        error: string;
    };

if (parentPort) {
    parentPort.on('message', async (message: WasmWorkerRequest) => {
        try {
            if (message.prepareOnly) {
                if (!executable) {
                    if (message.lazyPreparation) {
                        parentPort!.postMessage({ id: message.id, needsPreparationSources: true } satisfies PreparationSourcesRequest);
                        return;
                    }
                    await analyzer.prepareSourceTrees(message.input);
                }
                parentPort!.postMessage({ id: message.id, success: true,
                    evidence: { language: message.input.language, occurrencesEntries: [] } } satisfies WasmWorkerResponse);
                return;
            }
            const evidence = await analyze(message);
            if (!evidence) return;
            const occurrencesEntries: Array<[string, SemanticResolvedOccurrence[]]> = [];
            for (const [file, occurrences] of evidence.occurrencesByFile.entries()) {
                occurrencesEntries.push([file, [...occurrences]]);
            }
            const response: WasmWorkerResponse = {
                id: message.id,
                success: true,
                evidence: {
                    language: evidence.language,
                    occurrencesEntries,
                    ...(evidence.skippedFiles ? { skippedFiles: evidence.skippedFiles } : {}),
                    ...(evidence.partialFiles ? { partialFiles: evidence.partialFiles } : {}),
                    ...(evidence.coverage ? { coverage: evidence.coverage } : {}),
                },
            };
            parentPort!.postMessage(response);
        } catch (error) {
            const response: WasmWorkerResponse = {
                id: message.id,
                success: false,
                error: error instanceof Error ? error.stack || error.message : String(error),
            };
            parentPort!.postMessage(response);
        }
    });
}
