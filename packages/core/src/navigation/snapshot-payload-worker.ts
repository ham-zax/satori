import { parentPort } from 'node:worker_threads';
import v8 from 'node:v8';
import {
    readRelationshipManifestSidecar,
    readRelationshipSidecarProjection,
    readSymbolRegistrySidecar,
} from '../symbols';
import {
    buildRelationshipAdjacency,
    projectRelationshipAdjacencyShard,
    type RelationshipAdjacencyRecord,
} from './relationship-adjacency';
import { encodeShard, packSnapshot, shardClaimKeys, type EdgeShards } from './snapshot-writer';
import type { SnapshotAdjacencyOk, SnapshotRegistryOk, SnapshotVerificationOk } from './snapshot';

export type SnapshotPayloadWorkerRequest = {
    normalizedRootPath: string;
    publicationId: string;
    navigationRoot: string;
    symbolRegistryManifestHash: string;
    relationshipManifestHash: string;
    /** Pack the indexed snapshot payload; otherwise serialize the plain trio. */
    packed: boolean;
};

export type SnapshotPayloadWorkerResponse =
    | { ok: true; payload: ArrayBuffer }
    | { ok: false; error: string };

/**
 * Builds one navigation snapshot payload on a worker thread from the
 * publication sidecars named by path and manifest hash. The worker re-reads
 * the authoritative sidecars itself, so the main thread never structured-
 * clones tens of thousands of symbol/edge objects to offload the work. The
 * main thread retains the directory-witness check, SHA-256 and the atomic
 * temp-file rename. Any failure here makes the caller fall back to the
 * chunked main-thread packing path.
 */
async function buildPayload(request: SnapshotPayloadWorkerRequest): Promise<Buffer> {
    const base = {
        normalizedRootPath: request.normalizedRootPath,
        publicationId: request.publicationId,
        navigationRoot: request.navigationRoot,
    };
    const registryResult = await readSymbolRegistrySidecar(base);
    if (registryResult.status !== 'ok') {
        throw new Error(`snapshot worker registry read failed: ${registryResult.status}`);
    }
    if (registryResult.manifestHash !== request.symbolRegistryManifestHash) {
        throw new Error('snapshot worker registry hash mismatch');
    }
    const registry: SnapshotRegistryOk = {
        status: 'ok',
        rootPath: registryResult.rootPath,
        manifestHash: registryResult.manifestHash,
        registryManifestHash: registryResult.manifestHash,
        registry: registryResult.registry,
        warnings: registryResult.warnings,
    };
    // The main thread already checksum-verified the trio these hashes
    // came from; the worker binds to the same manifest by hash and lets
    // the projection reader validate every shard record semantically.
    // The caller's post-pack witness check catches any directory drift
    // in between, so re-hashing every shard here would be pure latency.
    const verificationResult = await readRelationshipManifestSidecar({
        ...base,
        expectedSymbolRegistryManifestHash: request.symbolRegistryManifestHash,
    });
    if (verificationResult.status !== 'ok') {
        throw new Error(`snapshot worker verification failed: ${verificationResult.status}`);
    }
    if (verificationResult.manifestHash !== request.relationshipManifestHash) {
        throw new Error('snapshot worker relationship hash mismatch');
    }
    const verification: SnapshotVerificationOk = {
        status: 'ok',
        rootPath: verificationResult.rootPath,
        manifestHash: verificationResult.manifestHash,
        manifest: verificationResult.manifest,
    };
    const projectedByFile = new Map<string, readonly RelationshipAdjacencyRecord[]>();
    const edgeShards: EdgeShards | undefined = request.packed ? new Map() : undefined;
    let validatedRecordCount = 0;
    const adjacencyResult = await readRelationshipSidecarProjection({
        ...base,
        expectedSymbolRegistryManifestHash: request.symbolRegistryManifestHash,
        projectShard: (filePath, records, evidence) => {
            validatedRecordCount += records.length;
            if (edgeShards) {
                edgeShards.set(filePath, encodeShard(records, shardClaimKeys(evidence?.resolutionClaims)));
            }
            projectedByFile.set(filePath, projectRelationshipAdjacencyShard(records));
        },
    });
    if (adjacencyResult.status !== 'ok') {
        throw new Error(`snapshot worker adjacency read failed: ${adjacencyResult.status}`);
    }
    const adjacency: SnapshotAdjacencyOk = {
        status: 'ok',
        rootPath: adjacencyResult.rootPath,
        manifestHash: adjacencyResult.manifestHash,
        manifest: adjacencyResult.manifest,
        adjacency: buildRelationshipAdjacency(projectedByFile, validatedRecordCount),
        warnings: adjacencyResult.warnings,
    };
    const value = request.packed && edgeShards
        ? await packSnapshot(registry, verification, adjacency, edgeShards)
        : [registry, verification, adjacency];
    return v8.serialize(value);
}

if (parentPort) {
    const port = parentPort;
    port.on('message', async (request: SnapshotPayloadWorkerRequest) => {
        try {
            const bytes = await buildPayload(request);
            const payload: ArrayBuffer = bytes.byteOffset === 0 && bytes.buffer.byteLength === bytes.byteLength
                ? (bytes.buffer as ArrayBuffer)
                : (Uint8Array.from(bytes).buffer as ArrayBuffer);
            port.postMessage({ ok: true, payload } satisfies SnapshotPayloadWorkerResponse, [payload]);
        } catch (error) {
            port.postMessage({
                ok: false,
                error: error instanceof Error ? error.message : String(error),
            } satisfies SnapshotPayloadWorkerResponse);
        }
    });
}
