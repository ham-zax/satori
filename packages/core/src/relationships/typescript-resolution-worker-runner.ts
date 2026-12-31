import { overlayRegistry, registryLookupView, reopenWorkerSymbols, type WorkerSymbolIndex } from '../navigation/snapshot-index';
import { parentPort, workerData, type Transferable } from 'node:worker_threads';
import { encodeWorkerClaimsMap } from './claim-codec';
import { type DiscoveredPlans, TypeScriptSemanticProjectAnalyzer, TypeScriptShardsRequired } from './typescript-semantic-analyzer';
import type { ResolutionProjectDiscoveryInput, ResolutionProjectInput } from './resolution';
import type { TypeScriptResourceFailureRank } from './typescript-resolution-shards';

export type TypeScriptResolutionWorkerRequest =
    | { id: number; method: 'analyze'; parent?: WorkerSymbolIndex; input: ResolutionProjectInput; unsharded?: boolean; plans?: DiscoveredPlans }
    | { id: number; method: 'getProjectJobs'; input: ResolutionProjectDiscoveryInput; shardCount: number }
    | { id: number; method: 'importProjectStates'; rootPath: string; states: readonly string[]; language?: string }
    | { id: number; method: 'getProviderMetadata'; language: string }
    | { id: number; method: 'getSourceControlFiles'; input: { rootPath: string; language: string; sourceFiles: readonly string[] } }
    | { id: number; method: 'getSourceControlFilesForLanguages'; input: { rootPath: string; requests: readonly { language: string; sourceFiles: readonly string[] }[] } }
    | { id: number; method: 'getOwnedSourceFiles'; input: ResolutionProjectDiscoveryInput };

export type TypeScriptResolutionWorkerResponse =
    | { id: number; ok: true; value: unknown }
    | { id: number; ok: false; error: string; projectFailureRank?: TypeScriptResourceFailureRank };

// One analyzer per worker keeps its TypeScript sessions and snapshots across calls.
const options = workerData as {
    maxSessions: number;
    stateDirectory?: string;
    referenceCacheDirectory?: string;
    referenceCacheReadOnly?: boolean;
    shard?: { index: number; count: number };
    projectKey?: string;
};
const analyzer = new TypeScriptSemanticProjectAnalyzer(options.maxSessions, undefined, undefined, {
    stateDirectory: options.stateDirectory,
    referenceCacheDirectory: options.referenceCacheDirectory,
    referenceCacheReadOnly: options.referenceCacheReadOnly,
    shard: options.shard,
    projectKey: options.projectKey,
});

if (parentPort) {
    const port = parentPort;
    port.on('message', async (request: TypeScriptResolutionWorkerRequest) => {
        try {
            let value: unknown;
            const transfer: Transferable[] = [];
            switch (request.method) {
                case 'analyze': {
                    const previous = request.parent && reopenWorkerSymbols(request.parent);
                    const result = await analyzer.analyzeShard(
                        previous ? { ...request.input, previousRegistry: registryLookupView(previous),
                            registry: overlayRegistry(previous, request.input.registry, request.input.changedFiles!),
                        } : request.input,
                        { unsharded: request.unsharded, plans: request.plans },
                    ).catch(error => {
                        if (request.unsharded && error instanceof TypeScriptShardsRequired) return { plans: error.plans };
                        throw error;
                    });
                    if ('evidence' in result && result.evidence.claimsByFile.size > 0) {
                        const packedClaims = encodeWorkerClaimsMap(result.evidence.claimsByFile, {
                            canonicalOrder: request.input.allowPackedClaims === true,
                        });
                        transfer.push(packedClaims.buffer);
                        const packedResult = {
                            ...result,
                            evidence: { ...result.evidence, claimsByFile: new Map() },
                            packedClaims,
                        };
                        value = options.projectKey === undefined ? packedResult : {
                            ...packedResult, state: analyzer.exportRootState(request.input.rootPath, request.input.language),
                        };
                    } else {
                        value = options.projectKey === undefined ? result : {
                            ...result, state: analyzer.exportRootState(request.input.rootPath, request.input.language),
                        };
                    }
                    break;
                }
                case 'getProjectJobs': value = analyzer.getProjectJobs(request.input, request.shardCount); break;
                case 'importProjectStates': value = analyzer.importProjectStates(request.rootPath, request.states, request.language); break;
                case 'getProviderMetadata': value = analyzer.getProviderMetadata(request.language); break;
                case 'getSourceControlFiles': value = await analyzer.getSourceControlFiles(request.input); break;
                case 'getSourceControlFilesForLanguages': value = await analyzer.getSourceControlFilesForLanguages(request.input); break;
                case 'getOwnedSourceFiles': value = analyzer.discoverOwnedSourceFiles(request.input); break;
            }
            port.postMessage({ id: request.id, ok: true, value } satisfies TypeScriptResolutionWorkerResponse, transfer);
        } catch (error) {
            port.postMessage({
                id: request.id,
                ok: false,
                error: error instanceof Error ? error.message : String(error),
                projectFailureRank: request.method === 'analyze' ? analyzer.getProjectFailureRank() : undefined,
            } satisfies TypeScriptResolutionWorkerResponse);
        }
    });
}
