import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { isPerfTraceEnabled, perfTrace } from '../utils/perf-trace';
import { createIndexIgnoreMatcher, type IndexIgnoreMatcher } from './ignore-matcher';
import type {
    Embedding,
    EmbeddingIdentity,
    EmbeddingVector,
} from '../embedding';
import {
    classifyFilePathByPolicy,
    normalizeSupportedExtensions,
    isIndexableFileByPolicy,
    isIndexableFileObservationByPolicy,
    MAX_INDEXED_SOURCE_FILE_BYTES,
    type IndexPolicyProbeRejections,
} from '../config/index-policy';
import type {
    CodeChunk,
    LanguageAnalysisPort,
    LanguageAnalysisResult,
} from '../language-analysis';
import { detectLanguageId, normalizeLanguageId } from '../language';
import {
    createIndexingChunkPlan,
    hasIndexingAnalysisCapability,
    type IndexingAnalysisResult,
} from '../language-analysis/indexing-analysis';
import { buildSearchProjections, type SearchProjectionInput } from './search-projections';
import { extractLeadingDocSummary } from './leading-doc-summary';
import { createConfiguredNativeProjectionBatchBuilder } from './native-search-projections';
import { streamIndexingProjections, type IndexingProjectionEvent } from './indexing-projection-stream';
import { buildIndexedChunkId } from './indexed-chunk-identity';
import {
    buildSymbolRecordsForFile,
    resolveOwnerSymbolForChunk,
} from '../symbols';
import type {
    SymbolRecord,
    SymbolRegistryManifestFile,
} from '../symbols';
import { isRepositoryRelativePath, type RepositoryRelativePath } from '../paths/repository-path';
import type { RelationshipAnalysisEvidence } from '../relationships';
import { defaultSemanticLanguageRegistry, type SemanticLanguageRegistry } from '../semantic/descriptor';
import type { SemanticProjectAnalyzer } from '../semantic';
import {
    openRegularFileInsideRootSync,
    readFileDescriptorExactlySync,
} from '../sync/root-bound-fs';
import type { SnapshotFileStatSignature } from '../sync/snapshot-codec';
import { buildCapturedSourceStatSignature } from '../sync/source-stat-witness';
import type {
    IndexedVectorDocument,
    SearchProjections,
    VectorDatabase,
} from '../vectordb';
import { envManager } from '../utils/env-manager';
import type { IndexingResourcePlan } from '../indexing/resources';
import { compareContractStrings } from '../utils/compare-contract-strings';
import { withSourceVocabulary } from '../vocabulary/extract';
import { resolveRepositoryVocabularyIndexingEnabled } from '../vocabulary/config';
import { extractWholeFileIdentifierTokens, isValidUtf8Bytes } from '../navigation/identifier-postings';

const DEFAULT_EMBEDDING_BATCH_SIZE = 100;
const MAX_EMBEDDING_BATCH_SIZE = 1000;
// October 2026 LibreOffice scan (159k entries): 1 at a time 53 s, 16 at a
// time 33 s; 64 gives no more because the JS thread becomes the limit.
const SOURCE_SCAN_CONCURRENCY = 16;

export type IndexingPipelineMetrics = {
    analysisMs: number;
    embeddedInputBytes: number;
    logicalEmbeddingRequests: number;
    logicalEmbeddingDurationMs: number;
    logicalVectorWriteRequests: number;
    logicalVectorWriteDurationMs: number;
};

export interface AnalyzedIndexedFile {
    readonly relativePath: RepositoryRelativePath;
    readonly source: string;
    /** Strict UTF-8 validity of the exact hashed source bytes; absent means unproven. */
    readonly sourceValidUtf8?: boolean;
    readonly sourceHash: string;
    readonly sourceStat: SnapshotFileStatSignature;
    readonly language: string;
    readonly structuralStatus: LanguageAnalysisResult['structuralStatus'];
    readonly structuralReason?: LanguageAnalysisResult['structuralReason'];
    readonly chunks: CodeChunk[];
    readonly extractedSymbols: LanguageAnalysisResult['symbols'];
    readonly moduleBindings: LanguageAnalysisResult['moduleBindings'];
    readonly callSites: LanguageAnalysisResult['callSites'];
    readonly receiverTypeBindings: LanguageAnalysisResult['receiverTypeBindings'];
    readonly pythonFlowFacts: LanguageAnalysisResult['pythonFlowFacts'];
}

export interface IndexedSourceFileObservation {
    readonly path: RepositoryRelativePath;
    readonly sourceHash: string;
    readonly sourceStat: SnapshotFileStatSignature;
}

export interface AnalyzedFileSymbolFacts {
    readonly symbolRecords: SymbolRecord[];
    readonly manifestFile: SymbolRegistryManifestFile;
    readonly relationshipEvidence: RelationshipAnalysisEvidence;
}

export type ExpectedIndexedChunk = Readonly<{
    id: string;
    relativePath: string;
    startLine: number;
    endLine: number;
    content: string;
    language: string;
    chunkIndex: number;
}>;

export type ProcessedFileList = Readonly<{
    processedFiles: number;
    totalChunks: number;
    status: 'completed' | 'limit_reached';
    symbolRecords: SymbolRecord[];
    symbolManifestFiles: SymbolRegistryManifestFile[];
    analysisByFile: Map<string, RelationshipAnalysisEvidence>;
    identifierTokensByFile?: ReadonlyMap<string, readonly string[] | null>;
    /** Per-file strict UTF-8 witness over the hashed source bytes, for the persisted postings flag. */
    identifierValidUtf8ByFile?: ReadonlyMap<string, boolean>;
    sourceFiles: readonly IndexedSourceFileObservation[];
    /** Embedding and vector-write metrics; final once payloadSettled resolves. */
    performance: IndexingPipelineMetrics;
    /**
     * Resolves when every chunk is embedded and written, rejects with the first
     * payload failure. Analysis results above are complete when this is returned,
     * so callers may do navigation work while the payload drains.
     */
    payloadSettled: Promise<void>;
}>;

export type ExpectedChunksAndSymbols = Readonly<{
    expectedChunks: ExpectedIndexedChunk[];
    symbolRecords: SymbolRecord[];
    symbolManifestFiles: SymbolRegistryManifestFile[];
    analysisByFile: Map<string, RelationshipAnalysisEvidence>;
}>;

export type IndexingPolicy = Readonly<{
    supportedExtensions: string[];
    effectiveIgnorePatterns: string[];
}>;

export interface ProjectedChunkEntry {
    readonly chunk: CodeChunk;
    readonly relativePath: RepositoryRelativePath;
    readonly fileChunkIndex: number;
    readonly projections: SearchProjections;
}

interface PendingIndexedChunk extends ProjectedChunkEntry {
    readonly codebasePath: string;
}

type IndexingPipelineConfig = Readonly<{
    getVectorDatabase: () => VectorDatabase;
    languageAnalyzer: LanguageAnalysisPort;
    getMutationSignal?: (root: string) => AbortSignal;
    createIndexingAnalyzer?: (plan: IndexingResourcePlan, root: string) => LanguageAnalysisPort;
    semanticAnalyzer?: SemanticProjectAnalyzer;
    semanticLanguageRegistry?: SemanticLanguageRegistry;
    getEmbedding: () => Embedding;
    assertEmbeddingIdentityCurrent: () => Readonly<EmbeddingIdentity>;
    isHybridEnabled: () => boolean;
    canonicalizeCodebasePath: (codebasePath: string) => string;
    normalizeRelativePathForCodebase: (
        codebasePath: string,
        filePath: string,
    ) => RepositoryRelativePath | null;
    getIndexedExtensionsForCodebase: (codebasePath: string) => string[];
    matchesIgnorePattern: (
        filePath: string,
        codebasePath: string,
        isDirectory: boolean,
        matcher?: IndexIgnoreMatcher,
    ) => boolean;
    getSymbolExtractorVersion: () => string;
    repositoryVocabularyEnabled?: boolean;
}>;


/** Orders paths below one root as the name-sorted depth-first walk visits them. */
function compareSourceWalkOrder(left: string, right: string): number {
    const leftParts = left.split(path.sep);
    const rightParts = right.split(path.sep);
    for (let index = 0; index < Math.min(leftParts.length, rightParts.length); index++) {
        const order = compareContractStrings(leftParts[index], rightParts[index]);
        if (order !== 0) return order;
    }
    return leftParts.length - rightParts.length;
}

function resolveEmbeddingBatchSize(
    rawValue: string | undefined,
    preferredSize: number = DEFAULT_EMBEDDING_BATCH_SIZE,
    hardMaxSize: number = MAX_EMBEDDING_BATCH_SIZE,
): number {
    const boundedPreferredSize = Math.min(
        preferredSize,
        hardMaxSize,
        MAX_EMBEDDING_BATCH_SIZE,
    );
    if (!rawValue) return boundedPreferredSize;
    const parsed = Number(rawValue);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) return boundedPreferredSize;
    return Math.min(parsed, hardMaxSize, MAX_EMBEDDING_BATCH_SIZE);
}

function estimateEmbeddingTokens(text: string): number {
    return Math.ceil(text.length / 4);
}

function chunksWithTrustedRelativePath(
    chunks: readonly CodeChunk[],
    relativePath: RepositoryRelativePath,
): CodeChunk[] {
    return chunks.map((chunk) => ({
        ...chunk,
        metadata: { ...chunk.metadata, filePath: relativePath },
    }));
}

function chunkWithTrustedRelativePath(
    chunk: CodeChunk,
    relativePath: RepositoryRelativePath,
): CodeChunk {
    return {
        ...chunk,
        metadata: { ...chunk.metadata, filePath: relativePath },
    };
}

function chunksWithResolvedOwners(
    chunks: readonly CodeChunk[],
    symbols: SymbolRecord[],
): CodeChunk[] {
    return chunks.map((chunk) => {
        const owner = resolveOwnerSymbolForChunk({ chunk, symbols });
        return {
            ...chunk,
            metadata: {
                ...chunk.metadata,
                ownerSymbolKey: owner.symbolKey,
                ownerSymbolInstanceId: owner.symbolInstanceId,
                symbolKind: owner.kind,
            },
        };
    });
}

type ProcessingAnalysisFile = Omit<AnalyzedIndexedFile, 'chunks'> & (
    | { readonly chunks: CodeChunk[]; readonly deferredAnalysis: null }
    | { readonly chunks: null; readonly deferredAnalysis: IndexingAnalysisResult }
);

export class IndexingPipeline {
    private readonly getVectorDatabase: () => VectorDatabase;
    private readonly languageAnalyzer: LanguageAnalysisPort;
    private readonly createIndexingAnalyzer?: IndexingPipelineConfig['createIndexingAnalyzer'];
    private readonly getMutationSignal?: IndexingPipelineConfig['getMutationSignal'];
    private readonly semanticAnalyzer?: SemanticProjectAnalyzer;
    private readonly semanticLanguageRegistry: SemanticLanguageRegistry;
    private readonly getEmbedding: () => Embedding;
    private readonly assertEmbeddingIdentityCurrent: () => Readonly<EmbeddingIdentity>;
    private readonly isHybridEnabled: () => boolean;
    private readonly canonicalizeCodebasePath: (codebasePath: string) => string;
    private readonly normalizeRelativePathForCodebase: IndexingPipelineConfig[
        'normalizeRelativePathForCodebase'
    ];
    private readonly getIndexedExtensionsForCodebase: (
        codebasePath: string,
    ) => string[];
    private readonly matchesIgnorePattern: IndexingPipelineConfig['matchesIgnorePattern'];
    private readonly getSymbolExtractorVersion: () => string;
    private readonly repositoryVocabularyEnabled: boolean;

    constructor(config: IndexingPipelineConfig) {
        this.getVectorDatabase = config.getVectorDatabase;
        this.languageAnalyzer = config.languageAnalyzer;
        this.createIndexingAnalyzer = config.createIndexingAnalyzer;
        this.getMutationSignal = config.getMutationSignal;
        this.semanticAnalyzer = config.semanticAnalyzer;
        this.semanticLanguageRegistry = config.semanticLanguageRegistry ?? defaultSemanticLanguageRegistry;
        this.getEmbedding = config.getEmbedding;
        this.assertEmbeddingIdentityCurrent = config.assertEmbeddingIdentityCurrent;
        this.isHybridEnabled = config.isHybridEnabled;
        this.canonicalizeCodebasePath = config.canonicalizeCodebasePath;
        this.normalizeRelativePathForCodebase = config.normalizeRelativePathForCodebase;
        this.getIndexedExtensionsForCodebase = config.getIndexedExtensionsForCodebase;
        this.matchesIgnorePattern = config.matchesIgnorePattern;
        this.getSymbolExtractorVersion = config.getSymbolExtractorVersion;
        this.repositoryVocabularyEnabled = config.repositoryVocabularyEnabled
            ?? resolveRepositoryVocabularyIndexingEnabled();
    }

    isRepositoryVocabularyIndexingEnabled(): boolean {
        return this.repositoryVocabularyEnabled;
    }


    async getCodeFiles(
        codebasePath: string,
        indexPolicy?: IndexingPolicy,
        probeRejections?: IndexPolicyProbeRejections,
    ): Promise<string[]> {
        const files: string[] = [];
        // Normalize once per scan; policy checks take a Set as already normalized.
        const supportedExtensions: ReadonlySet<string> = new Set(normalizeSupportedExtensions(
            indexPolicy?.supportedExtensions ?? this.getIndexedExtensionsForCodebase(codebasePath),
        ));
        const rejections = probeRejections?.bind(supportedExtensions) ? probeRejections : undefined;
        const policyMatcher = indexPolicy
            ? createIndexIgnoreMatcher(indexPolicy.effectiveIgnorePatterns)
            : null;

        // Directory reads and file probes run SOURCE_SCAN_CONCURRENCY at a time.
        // The result is sorted below, so visit order never reaches it. Every
        // task settles before this returns or throws, and the failure reported
        // is the one the name-sorted depth-first walk meets first.
        const queue: Array<{ fullPath: string; run: () => Promise<void> }> = [];
        // Assigned only inside tasks; the cast keeps TypeScript from narrowing it to null.
        let firstFailure = null as { fullPath: string; error: unknown } | null;
        let active = 0;
        let settle!: () => void;
        const settled = new Promise<void>((resolve) => { settle = resolve; });
        const pump = (): void => {
            while (active < SOURCE_SCAN_CONCURRENCY && queue.length > 0) {
                const task = queue.pop()!;
                // A task after a known failure in walk order, and everything
                // below it, cannot change which failure is reported.
                if (firstFailure && compareSourceWalkOrder(task.fullPath, firstFailure.fullPath) > 0) continue;
                active++;
                void task.run().catch((error: unknown) => {
                    if (!firstFailure || compareSourceWalkOrder(task.fullPath, firstFailure.fullPath) < 0) {
                        firstFailure = { fullPath: task.fullPath, error };
                    }
                }).finally(() => {
                    active--;
                    pump();
                    if (active === 0 && queue.length === 0) settle();
                });
            }
        };
        const visitDirectory = async (currentPath: string): Promise<void> => {
            const entries = await fs.promises.readdir(currentPath, { withFileTypes: true });
            for (const entry of entries) {
                // Full indexing and sync admit the same portable raw path names.
                if (!isRepositoryRelativePath(entry.name)) continue;
                const fullPath = path.join(currentPath, entry.name);
                if (this.matchesIgnorePattern(
                    fullPath,
                    codebasePath,
                    entry.isDirectory(),
                    policyMatcher ?? undefined,
                )) {
                    continue;
                }
                if (entry.isDirectory()) {
                    queue.push({ fullPath, run: () => visitDirectory(fullPath) });
                } else if (entry.isFile()) {
                    const relativePath = path.relative(codebasePath, fullPath).replace(/\\/g, '/');
                    if (classifyFilePathByPolicy(relativePath, supportedExtensions) === 'reject') continue;
                    queue.push({
                        fullPath,
                        run: async () => {
                            const stat = await fs.promises.stat(fullPath);
                            if (await isIndexableFileByPolicy(
                                relativePath,
                                fullPath,
                                stat.size,
                                supportedExtensions,
                            )) {
                                files.push(fullPath);
                            } else {
                                rejections?.record(relativePath, stat);
                            }
                        },
                    });
                }
            }
        };

        queue.push({ fullPath: codebasePath, run: () => visitDirectory(codebasePath) });
        pump();
        await settled;
        if (firstFailure) throw firstFailure.error;
        return files.sort((left, right) => compareContractStrings(
            path.relative(codebasePath, left).replace(/\\/g, '/'),
            path.relative(codebasePath, right).replace(/\\/g, '/'),
        ));
    }

    async readIndexableFileObservationInsideRoot(
        filePath: string,
        codebasePath: string,
        indexPolicy?: IndexingPolicy,
    ): Promise<{ content: string; sourceValidUtf8?: boolean; sourceHash: string; sourceStat: SnapshotFileStatSignature } | null> {
        const canonicalRoot = this.canonicalizeCodebasePath(codebasePath);
        const observationStartedAtMs = Date.now();
        // Synchronous root-bound I/O: this runs once per indexed file, and the
        // promise form costs about fifteen thread-pool round trips per file.
        const fd = openRegularFileInsideRootSync(filePath, canonicalRoot);
        try {
            const before = fs.fstatSync(fd);
            const relativePath = this.normalizeRelativePathForCodebase(
                canonicalRoot,
                filePath,
            );
            if (!relativePath || !before.isFile()) {
                throw new Error(
                    `Indexed source is not a regular file inside the codebase root: ${filePath}`,
                );
            }
            const indexable = await isIndexableFileObservationByPolicy(
                relativePath,
                before.size,
                indexPolicy?.supportedExtensions
                    ?? this.getIndexedExtensionsForCodebase(canonicalRoot),
                async () => {
                    const buffer = Buffer.alloc(Math.min(before.size, 8192));
                    const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, 0);
                    return buffer.subarray(0, bytesRead);
                },
            );
            if (!indexable) return null;

            const sourceBytes = readFileDescriptorExactlySync(fd, before.size);
            const content = sourceBytes.toString('utf8');
            const after = fs.fstatSync(fd);
            if (
                after.dev !== before.dev
                || after.ino !== before.ino
                || after.size !== before.size
                || after.mtimeMs !== before.mtimeMs
                || after.ctimeMs !== before.ctimeMs
            ) {
                throw new Error(`Indexed source changed while being read: ${filePath}`);
            }
            const currentPathFd = openRegularFileInsideRootSync(filePath, canonicalRoot);
            try {
                const currentPathStat = fs.fstatSync(currentPathFd);
                if (currentPathStat.dev !== after.dev || currentPathStat.ino !== after.ino) {
                    throw new Error(`Indexed source path was replaced while being read: ${filePath}`);
                }
            } finally {
                try {
                    fs.closeSync(currentPathFd);
                } catch {
                    // The rebinding result is the one to report.
                }
            }
            return {
                content,
                // The raw bytes are already in hand: pure-ASCII files prove
                // valid UTF-8 in the scan alone, others pay one fatal decode.
                sourceValidUtf8: isValidUtf8Bytes(sourceBytes),
                sourceHash: crypto.createHash('sha256').update(sourceBytes).digest('hex'),
                sourceStat: buildCapturedSourceStatSignature(
                    {
                        size: after.size,
                        mtimeMs: after.mtimeMs,
                        ctimeMs: after.ctimeMs,
                    },
                    observationStartedAtMs,
                ),
            };
        } finally {
            try {
                fs.closeSync(fd);
            } catch {
                // The read result or read error is the one to report.
            }
        }
    }

    async readIndexableFileInsideRoot(
        filePath: string,
        codebasePath: string,
        indexPolicy?: IndexingPolicy,
    ): Promise<string | null> {
        const observation = await this.readIndexableFileObservationInsideRoot(
            filePath,
            codebasePath,
            indexPolicy,
        );
        return observation?.content ?? null;
    }

    private async analyzeFileForProcessing(
        filePath: string,
        codebasePath: string,
        indexPolicy: IndexingPolicy | undefined,
        languageAnalyzer: LanguageAnalysisPort,
        onSourceObserved?: (sourceBytes: number) => void,
    ): Promise<ProcessingAnalysisFile | null> {
        if (!hasIndexingAnalysisCapability(languageAnalyzer)) {
            const analyzed = await this.analyzeIndexedFile(filePath, codebasePath, indexPolicy, languageAnalyzer);
            if (analyzed !== null) onSourceObserved?.(analyzed.sourceStat.size);
            return analyzed === null ? null : { ...analyzed, deferredAnalysis: null };
        }
        const sourceObservation = await this.readIndexableFileObservationInsideRoot(
            filePath,
            codebasePath,
            indexPolicy,
        );
        if (sourceObservation === null) return null;
        onSourceObserved?.(sourceObservation.sourceStat.size);

        const relativePath = this.normalizeRelativePathForCodebase(codebasePath, filePath);
        if (!relativePath) {
            throw new Error(`Unable to derive relative path for indexed file ${filePath}`);
        }
        const source = sourceObservation.content;
        const language = detectLanguageId(filePath, source);
        const analysis = await languageAnalyzer.analyzeForIndexing({
            content: source,
            language,
            relativePath,
        });
        return {
            relativePath,
            source,
            sourceValidUtf8: sourceObservation.sourceValidUtf8,
            sourceHash: sourceObservation.sourceHash,
            sourceStat: sourceObservation.sourceStat,
            language,
            structuralStatus: analysis.structuralStatus,
            ...(analysis.structuralReason ? { structuralReason: analysis.structuralReason } : {}),
            extractedSymbols: analysis.symbols,
            moduleBindings: analysis.moduleBindings,
            callSites: analysis.callSites,
            receiverTypeBindings: analysis.receiverTypeBindings,
            pythonFlowFacts: analysis.pythonFlowFacts ?? [],
            chunks: null,
            deferredAnalysis: analysis,
        };
    }

    async analyzeIndexedFile(
        filePath: string,
        codebasePath: string,
        indexPolicy?: IndexingPolicy,
        languageAnalyzer = this.languageAnalyzer,
    ): Promise<AnalyzedIndexedFile | null> {
        const sourceObservation = await this.readIndexableFileObservationInsideRoot(
            filePath,
            codebasePath,
            indexPolicy,
        );
        if (sourceObservation === null) return null;

        const relativePath = this.normalizeRelativePathForCodebase(
            codebasePath,
            filePath,
        );
        if (!relativePath) {
            throw new Error(`Unable to derive relative path for indexed file ${filePath}`);
        }
        const source = sourceObservation.content;
        const language = detectLanguageId(filePath, source);
        const analysis = await languageAnalyzer.analyze({
            content: source,
            language,
            relativePath,
        });
        return {
            relativePath,
            source,
            sourceValidUtf8: sourceObservation.sourceValidUtf8,
            sourceHash: sourceObservation.sourceHash,
            sourceStat: sourceObservation.sourceStat,
            language,
            structuralStatus: analysis.structuralStatus,
            ...(analysis.structuralReason ? { structuralReason: analysis.structuralReason } : {}),
            chunks: chunksWithTrustedRelativePath(analysis.chunks, relativePath),
            extractedSymbols: analysis.symbols,
            moduleBindings: analysis.moduleBindings,
            callSites: analysis.callSites,
            receiverTypeBindings: analysis.receiverTypeBindings,
            pythonFlowFacts: analysis.pythonFlowFacts ?? [],
        };
    }

    buildAnalyzedFileSymbolFacts(
        analyzed: AnalyzedIndexedFile,
    ): AnalyzedFileSymbolFacts {
        const baseSymbols = buildSymbolRecordsForFile({
            relativePath: analyzed.relativePath,
            language: analyzed.language,
            content: analyzed.source,
            fileHash: analyzed.sourceHash,
            extractorVersion: this.getSymbolExtractorVersion(),
            extractedSymbols: analyzed.extractedSymbols,
            chunks: analyzed.chunks,
        });
        const symbolRecords = this.repositoryVocabularyEnabled
            ? withSourceVocabulary(baseSymbols, analyzed.source)
            : baseSymbols;
        const hasDefinitions = symbolRecords.some((symbol) => symbol.kind !== 'file');
        // A recovered parse keeps the declarations outside its error regions;
        // structuralStatus stays 'recovered' so readers report partial coverage.
        const definitionStatus = hasDefinitions
            ? 'definitions_present'
            : analyzed.structuralStatus !== 'complete'
                ? 'structural_unavailable'
                : 'definition_free';
        return {
            symbolRecords,
            manifestFile: {
                path: analyzed.relativePath,
                hash: analyzed.sourceHash,
                language: analyzed.language,
                symbolCount: symbolRecords.length,
                definitionStatus,
                structuralStatus: analyzed.structuralStatus,
                ...(analyzed.structuralReason ? { structuralReason: analyzed.structuralReason } : {}),
            },
            relationshipEvidence: {
                moduleBindings: analyzed.moduleBindings,
                callSites: analyzed.callSites,
                receiverTypeBindings: analyzed.receiverTypeBindings,
                pythonFlowFacts: analyzed.pythonFlowFacts ?? [],
            },
        };
    }

    async processFileList(input: {
        filePaths: string[];
        codebasePath: string;
        collectionName: string;
        onFileProcessed?: (
            filePath: string,
            fileIndex: number,
            totalFiles: number,
        ) => void;
        assertMutationCurrent?: () => void;
        indexPolicy?: IndexingPolicy;
        resourcePlan?: IndexingResourcePlan;
    }): Promise<ProcessedFileList> {
        const analyzer = input.resourcePlan && this.createIndexingAnalyzer
            ? this.createIndexingAnalyzer(input.resourcePlan, input.codebasePath) : this.languageAnalyzer;
        try {
            return await this.processFileListWithAnalyzer(input, analyzer);
        } finally {
            if (isPerfTraceEnabled()) analyzer.reportPerfTrace?.();
            // Each operation owns its pool. Await exit before returning or throwing,
            // including failed file loops; shared custom ports keep their owner.
            if (analyzer !== this.languageAnalyzer) await analyzer.dispose?.();
        }
    }

    private async processFileListWithAnalyzer(
        input: Parameters<IndexingPipeline['processFileList']>[0],
        languageAnalyzer: LanguageAnalysisPort,
    ): Promise<ProcessedFileList> {
        const nativeProjections = createConfiguredNativeProjectionBatchBuilder(
            () => this.getMutationSignal?.(input.codebasePath),
        );
        try {
        const tracing = isPerfTraceEnabled();
        const timing = tracing ? {
            planMs: 0, planCount: 0, countMs: 0, countCount: 0,
            factsMs: 0, factsCount: 0,
        } : undefined;
        const cpuBefore = tracing ? process.cpuUsage() : undefined;
        const threadCpuUsage = (process as typeof process & {
            threadCpuUsage?: (previous?: NodeJS.CpuUsage) => NodeJS.CpuUsage;
        }).threadCpuUsage;
        const threadCpuBefore = tracing && threadCpuUsage ? threadCpuUsage() : undefined;
        let timingReported = false;
        const reportTiming = timing ? (): void => {
            if (timingReported || !cpuBefore) return;
            timingReported = true;
            perfTrace('payload.chunk_plan', timing.planMs, { count: timing.planCount });
            perfTrace('payload.chunk_count', timing.countMs, { count: timing.countCount });
            perfTrace('payload.symbol_facts', timing.factsMs, { count: timing.factsCount });
            // process.cpuUsage includes every worker thread, so report its scope explicitly.
            const cpu = process.cpuUsage(cpuBefore);
            perfTrace('payload.process.cpu', (cpu.user + cpu.system) / 1000, {
                userMs: cpu.user / 1000, systemMs: cpu.system / 1000,
            });
            const threadCpu = threadCpuBefore && threadCpuUsage ? threadCpuUsage(threadCpuBefore) : undefined;
            perfTrace('payload.main_thread.cpu', threadCpu ? (threadCpu.user + threadCpu.system) / 1000 : 0, {
                available: threadCpu !== undefined,
                userMs: (threadCpu?.user ?? 0) / 1000, systemMs: (threadCpu?.system ?? 0) / 1000,
            });
        } : undefined;
        const isHybrid = this.isHybridEnabled();
        const embedding = this.getEmbedding();
        const batchPolicy = embedding.getBatchPolicy?.() ?? null;
        const embeddingBatchSize = resolveEmbeddingBatchSize(
            envManager.get('EMBEDDING_BATCH_SIZE'),
            batchPolicy?.preferredMaxItems ?? DEFAULT_EMBEDDING_BATCH_SIZE,
            Math.min(batchPolicy?.hardMaxItems ?? MAX_EMBEDDING_BATCH_SIZE, input.resourcePlan?.embeddingBatchMaxItems ?? MAX_EMBEDDING_BATCH_SIZE),
        );
        const targetEstimatedTokens = batchPolicy?.targetEstimatedTokens;
        const hardTokenLimit = batchPolicy?.hardTokenLimit;
        console.log(
            `[Context] 🔧 Embedding batch policy: max_items=${embeddingBatchSize}`
            + `${targetEstimatedTokens ? `, target_estimated_tokens=${targetEstimatedTokens}` : ''}`,
        );

        const writeAggregationPolicy = this.getVectorDatabase().getWriteAggregationPolicy?.();
        if (writeAggregationPolicy) {
            if (
                !Number.isSafeInteger(writeAggregationPolicy.preferredMaxRows)
                || writeAggregationPolicy.preferredMaxRows <= 0
            ) {
                throw new Error(
                    `Invalid VectorWriteAggregationPolicy preferredMaxRows: ${writeAggregationPolicy.preferredMaxRows}. Must be a positive safe integer.`,
                );
            }
        }
        const vectorWriteMaxRows = Math.min(
            writeAggregationPolicy?.preferredMaxRows ?? Number.MAX_SAFE_INTEGER,
            input.resourcePlan?.vectorWriteMaxRows ?? 256,
        );
        let pendingVectorWrites: IndexedVectorDocument[] = [];
        let chunkBuffer: PendingIndexedChunk[] = [];
        let chunkBufferEstimatedTokens = 0;
        let processedFiles = 0;
        let totalChunks = 0;
        const symbolRecords: SymbolRecord[] = [];
        const symbolManifestFiles: SymbolRegistryManifestFile[] = [];
        const analysisByFile = new Map<string, RelationshipAnalysisEvidence>();
        const identifierTokensByFile = new Map<string, readonly string[] | null>();
        const identifierValidUtf8ByFile = new Map<string, boolean>();
        const sourceFiles: IndexedSourceFileObservation[] = [];
        const performance: IndexingPipelineMetrics = {
            analysisMs: 0,
            embeddedInputBytes: 0,
            logicalEmbeddingRequests: 0,
            logicalEmbeddingDurationMs: 0,
            logicalVectorWriteRequests: 0,
            logicalVectorWriteDurationMs: 0,
        };
        const describeError = (error: unknown): string => (
            error instanceof Error ? error.message : String(error)
        );
        // Embedding and vector writes run in the background so the file loop (and
        // the caller's navigation work) is not held behind them. Up to
        // embeddingConcurrency embedding requests overlap; vector writes stay one
        // chain in submission order, so write order and batch boundaries are the
        // same as one request at a time. Queued embedding text is bounded; the
        // loop waits for the oldest batches when it is exceeded.
        const embeddingConcurrency = batchPolicy?.maxConcurrentRequests ?? 1;
        if (!Number.isSafeInteger(embeddingConcurrency) || embeddingConcurrency <= 0) {
            throw new Error(
                `Invalid EmbeddingBatchPolicy maxConcurrentRequests: ${embeddingConcurrency}. Must be a positive safe integer.`,
            );
        }
        const queuedPayloadByteLimit = input.resourcePlan?.queuedEmbeddingTextBytes ?? 64 * 1024 * 1024;
        let payloadChain: Promise<void> = Promise.resolve();
        let payloadError: Error | undefined;
        let queuedPayloadBytes = 0;
        // Settlement of each of the last embeddingConcurrency embedding requests;
        // a request starts only after the one embeddingConcurrency earlier settles.
        const embeddingSlots: Promise<void>[] = [];
        let submittedPayloads = 0;
        // Write steps not yet settled, oldest first; each removes itself.
        const pendingPayloadSteps: Promise<void>[] = [];
        const persistChunks = async (
            embedded: Promise<IndexedVectorDocument[]>,
            failureContext: string,
        ): Promise<void> => {
            const searchType = isHybrid ? 'hybrid' : 'regular';
            try {
                const documents = await embedded;
                if (payloadError) return;
                pendingVectorWrites.push(...documents);
                if (writeAggregationPolicy) {
                    while (pendingVectorWrites.length >= vectorWriteMaxRows) {
                        const batch = pendingVectorWrites.splice(0, vectorWriteMaxRows);
                        await this.flushVectorWriteBuffer(
                            input.collectionName,
                            batch,
                            input.assertMutationCurrent,
                            performance,
                        );
                    }
                } else {
                    const batch = pendingVectorWrites.splice(0, pendingVectorWrites.length);
                    await this.flushVectorWriteBuffer(
                        input.collectionName,
                        batch,
                        input.assertMutationCurrent,
                        performance,
                    );
                }
            } catch (error) {
                console.error(
                    `[Context] ❌ Failed to process ${failureContext} for ${searchType}:`,
                    error,
                );
                if (error instanceof Error) console.error('[Context] Stack trace:', error.stack);
                pendingVectorWrites = [];
                throw new Error(
                    `Failed to persist ${failureContext} for ${searchType}: ${describeError(error)}`,
                    { cause: error },
                );
            }
        };
        const flushChunkBuffer = async (failureContext: string): Promise<void> => {
            if (payloadError) throw payloadError;
            if (chunkBuffer.length === 0) return;
            const chunks = chunkBuffer;
            const chunkBytes = chunks.reduce((sum, entry) => sum + Buffer.byteLength(entry.projections.embeddingText, 'utf8'), 0);
            chunkBuffer = [];
            chunkBufferEstimatedTokens = 0;
            queuedPayloadBytes += chunkBytes;
            const slot = submittedPayloads % embeddingConcurrency;
            submittedPayloads++;
            const embedded = (embeddingSlots[slot] ?? Promise.resolve()).then(() => (
                payloadError ? [] : this.processChunkBuffer(chunks, input.collectionName, performance)
            ));
            // Observed by its write step below, which every path awaits.
            embedded.catch(() => undefined);
            embeddingSlots[slot] = embedded.then(() => undefined, () => undefined);
            payloadChain = payloadChain.then(async () => {
                try {
                    await persistChunks(embedded, failureContext);
                } catch (error) {
                    payloadError ??= error instanceof Error ? error : new Error(String(error));
                } finally {
                    queuedPayloadBytes -= chunkBytes;
                    pendingPayloadSteps.shift();
                }
            });
            pendingPayloadSteps.push(payloadChain);
            while (queuedPayloadBytes > queuedPayloadByteLimit && pendingPayloadSteps.length > 0) {
                await pendingPayloadSteps[0];
            }
            if (payloadError) throw payloadError;
        };

        // A failed index must not return while embedding or vector writes are
        // still running: callers clean up the candidate collection on failure.
        // payloadChain awaits every submitted embedding request in order.
        const stopPayload = async (error: unknown): Promise<void> => {
            payloadError ??= error instanceof Error ? error : new Error(String(error));
            await payloadChain;
        };

        // Files are read and analyzed ahead of consumption, up to the resource
        // plan's window (twice the analyzer's concurrency without a plan), and
        // consumed in path order: output is the same as analyzing one file at a time.
        const analysisWindow = input.resourcePlan?.analysisWindowFiles ?? Math.max(1, languageAnalyzer.concurrency ?? 1) * 2;
        const analysisWindowSourceBytes = input.resourcePlan?.analysisWindowSourceBytes ?? 64 * 1024 * 1024;
        const pendingAnalyses = new Map<number, Promise<ProcessingAnalysisFile | null>>();
        const analysisReservations = new Map<number, number>();
        let reservedAnalysisSourceBytes = 0;
        let nextAnalysisIndex = 0;
        let consumingIndex = 0;
        let schedulingStopped = false;
        const releaseAnalysisReservation = (fileIndex: number): void => {
            const reserved = analysisReservations.get(fileIndex);
            if (reserved === undefined) return;
            analysisReservations.delete(fileIndex);
            reservedAnalysisSourceBytes -= reserved;
        };
        const scheduleAnalyses = () => {
            while (
                !schedulingStopped
                && nextAnalysisIndex < input.filePaths.length
                && nextAnalysisIndex < consumingIndex + analysisWindow
            ) {
                const analysisIndex = nextAnalysisIndex;
                const reservationBytes = MAX_INDEXED_SOURCE_FILE_BYTES;
                const isCurrentFile = analysisIndex === consumingIndex;
                if (!isCurrentFile && reservedAnalysisSourceBytes + reservationBytes > analysisWindowSourceBytes) {
                    break;
                }
                analysisReservations.set(analysisIndex, reservationBytes);
                reservedAnalysisSourceBytes += reservationBytes;
                const analysis = this.analyzeFileForProcessing(
                    input.filePaths[analysisIndex],
                    input.codebasePath,
                    input.indexPolicy,
                    languageAnalyzer,
                    (sourceBytes) => {
                        const reserved = analysisReservations.get(analysisIndex);
                        if (reserved === undefined) return;
                        // The verified observation replaces the worst-case read
                        // reservation; retained source stays charged until consumed.
                        const observedReservation = Math.min(reserved, Math.max(0, sourceBytes));
                        analysisReservations.set(analysisIndex, observedReservation);
                        reservedAnalysisSourceBytes -= reserved - observedReservation;
                        scheduleAnalyses();
                    },
                );
                // Observed when consumed; an early stop leaves later ones unread.
                analysis.catch(() => undefined);
                pendingAnalyses.set(analysisIndex, analysis);
                nextAnalysisIndex++;
                if (reservedAnalysisSourceBytes > analysisWindowSourceBytes) break;
            }
        };

        const prepareFile = async (fileIndex: number) => {
            consumingIndex = fileIndex;
            const filePath = input.filePaths[fileIndex];
            const analysisStartedAt = Date.now();
            scheduleAnalyses();
            const analyzed = await pendingAnalyses.get(fileIndex)!;
            pendingAnalyses.delete(fileIndex);
            if (analyzed === null) return null;
            const planStartedAt = timing ? globalThis.performance.now() : 0;
            const deferredPlan = analyzed.deferredAnalysis === null
                ? undefined
                : createIndexingChunkPlan({
                    content: analyzed.source,
                    relativePath: analyzed.relativePath,
                    language: normalizeLanguageId(analyzed.language),
                    symbols: analyzed.extractedSymbols,
                    result: analyzed.deferredAnalysis,
                });
            if (timing && deferredPlan) {
                timing.planMs += globalThis.performance.now() - planStartedAt;
                timing.planCount++;
            }
            const countStartedAt = timing ? globalThis.performance.now() : 0;
            const chunkCount = deferredPlan ? deferredPlan.count() : analyzed.chunks!.length;
            if (timing) {
                timing.countMs += globalThis.performance.now() - countStartedAt;
                timing.countCount++;
            }
            const chunkSpans = deferredPlan?.spans();
            const factsStartedAt = timing ? globalThis.performance.now() : 0;
            const symbolFacts = this.buildAnalyzedFileSymbolFacts(
                { ...analyzed, chunks: analyzed.chunks ?? [] },
            );
            if (timing) {
                timing.factsMs += globalThis.performance.now() - factsStartedAt;
                timing.factsCount++;
            }
            const { relativePath } = analyzed;
            analysisByFile.set(relativePath, symbolFacts.relationshipEvidence);
            identifierTokensByFile.set(relativePath, extractWholeFileIdentifierTokens(analyzed.source));
            identifierValidUtf8ByFile.set(relativePath, analyzed.sourceValidUtf8 === true);
            sourceFiles.push({
                path: analyzed.relativePath,
                sourceHash: analyzed.sourceHash,
                sourceStat: analyzed.sourceStat,
            });
            symbolRecords.push(...symbolFacts.symbolRecords);
            symbolManifestFiles.push(symbolFacts.manifestFile);
            performance.analysisMs += Date.now() - analysisStartedAt;

            if (chunkCount > 50) {
                console.warn(
                    `[Context] ⚠️  File ${filePath} generated ${chunkCount} chunks (${Math.round(analyzed.source.length / 1024)}KB)`,
                );
            } else if (analyzed.source.length > 100_000) {
                console.log(
                    `📄 Large file ${filePath}: ${Math.round(analyzed.source.length / 1024)}KB -> ${chunkCount} chunks`,
                );
            }

            // Both paths consume the same deferred iterator exactly once and resolve
            // trusted identity before projection. Only the opt-in path retains a window.
            let docSource: { sourceLines: string[]; declarationEnds: Set<number> } | undefined;
            const resolveProjectionInput = (fileChunkIndex: number): SearchProjectionInput => {
                const span = chunkSpans?.next();
                if (deferredPlan && (!span || span.done)) {
                    throw new Error(`Deferred chunk span count changed while indexing '${relativePath}'.`);
                }
                const untrustedChunk = deferredPlan
                    ? deferredPlan.materialize(span!.value)
                    : analyzed.chunks![fileChunkIndex];
                const trustedChunk = chunkWithTrustedRelativePath(untrustedChunk, relativePath);
                const owner = resolveOwnerSymbolForChunk({
                    chunk: trustedChunk,
                    symbols: symbolFacts.symbolRecords,
                });
                const chunk: CodeChunk = {
                    ...trustedChunk,
                    metadata: {
                        ...trustedChunk.metadata,
                        ownerSymbolKey: owner.symbolKey,
                        ownerSymbolInstanceId: owner.symbolInstanceId,
                        symbolKind: owner.kind,
                    },
                };
                let leadingDocSummary: string | undefined;
                if (owner.kind !== 'file' && owner.span.startLine >= 2) {
                    docSource ??= {
                        sourceLines: analyzed.source.split(/\r?\n/),
                        declarationEnds: new Set(symbolFacts.symbolRecords
                            .filter(symbol => symbol.kind !== 'file')
                            .map(symbol => symbol.span.endLine)),
                    };
                    leadingDocSummary = extractLeadingDocSummary({ ...docSource, chunk, owner });
                }
                return { chunk, relativePath, leadingDocSummary };
            };
            return { chunkCount, resolveProjectionInput };
        };
        // Both paths share token checks, identities and embedding batch boundaries.
        // The default loop awaits only a real embedding flush.
        const enqueueChunk = (
            projectionInput: SearchProjectionInput,
            fileChunkIndex: number,
            projections: SearchProjections,
            filePath: string,
        ): Promise<void> | undefined => {
            const { chunk } = projectionInput;
            const relativePath = projectionInput.relativePath as RepositoryRelativePath;
            let chunkEstimatedTokens = estimateEmbeddingTokens(projections.embeddingText);
            // Optional retrieval context must not make a previously indexable chunk fail.
            if (projectionInput.leadingDocSummary && hardTokenLimit !== undefined && chunkEstimatedTokens > hardTokenLimit) {
                projections = buildSearchProjections({ chunk, relativePath });
                chunkEstimatedTokens = estimateEmbeddingTokens(projections.embeddingText);
            }
            if (hardTokenLimit !== undefined && chunkEstimatedTokens > hardTokenLimit) {
                throw new Error(
                    `Embedding projection for '${relativePath}' chunk ${fileChunkIndex} is estimated at ${chunkEstimatedTokens} tokens, exceeding the provider hard limit of ${hardTokenLimit}.`,
                );
            }
            const append = (): Promise<void> | undefined => {
                chunkBuffer.push({ chunk, codebasePath: input.codebasePath, relativePath, fileChunkIndex, projections });
                chunkBufferEstimatedTokens += chunkEstimatedTokens;
                totalChunks++;
                if (chunkBuffer.length >= embeddingBatchSize) {
                    return flushChunkBuffer(`chunk batch while indexing ${filePath}`);
                }
            };
            if (chunkBuffer.length > 0 && targetEstimatedTokens !== undefined
                && chunkBufferEstimatedTokens + chunkEstimatedTokens > targetEstimatedTokens) {
                return flushChunkBuffer(`chunk batch while indexing ${filePath}`).then(append);
            }
            return append();
        };
        const completeFile = (filePath: string): void => {
            processedFiles++;
            input.onFileProcessed?.(filePath, processedFiles, input.filePaths.length);
        };
        let activeFilePath = input.filePaths[0];
        try {
            if (nativeProjections) {
                const events = async function* (): AsyncGenerator<IndexingProjectionEvent> {
                    for (let fileIndex = 0; fileIndex < input.filePaths.length; fileIndex++) {
                        const filePath = input.filePaths[fileIndex];
                        try {
                            const prepared = await prepareFile(fileIndex);
                            if (prepared === null) continue;
                            for (let fileChunkIndex = 0; fileChunkIndex < prepared.chunkCount; fileChunkIndex++) {
                                const projectionInput = prepared.resolveProjectionInput(fileChunkIndex);
                                yield { kind: 'chunk', input: projectionInput, filePath, fileIndex, fileChunkIndex };
                            }
                            yield { kind: 'file-complete', filePath, fileIndex };
                        } catch (error) {
                            yield { kind: 'file-error', filePath, fileIndex, error };
                            return;
                        } finally {
                            // Emitted chunks now belong to the separately bounded projection queue.
                            releaseAnalysisReservation(fileIndex);
                        }
                    }
                };
                for await (const event of streamIndexingProjections(events(), nativeProjections, {
                    onTelemetry: metrics => perfTrace('payload.native_projection_queue', 0, { ...metrics }),
                })) {
                    activeFilePath = event.filePath;
                    if (event.kind === 'file-error') throw event.error;
                    if (event.kind === 'file-complete') completeFile(event.filePath);
                    else {
                        const pending = enqueueChunk(
                            event.input,
                            event.fileChunkIndex, event.projections, event.filePath,
                        );
                        if (pending) await pending;
                    }
                }
            } else {
                for (let fileIndex = 0; fileIndex < input.filePaths.length; fileIndex++) {
                    activeFilePath = input.filePaths[fileIndex];
                    try {
                        const prepared = await prepareFile(fileIndex);
                        if (prepared === null) continue;
                        for (let fileChunkIndex = 0; fileChunkIndex < prepared.chunkCount; fileChunkIndex++) {
                            const projectionInput = prepared.resolveProjectionInput(fileChunkIndex);
                            const pending = enqueueChunk(projectionInput, fileChunkIndex,
                                buildSearchProjections(projectionInput), activeFilePath);
                            if (pending) await pending;
                        }
                        completeFile(activeFilePath);
                    } finally { releaseAnalysisReservation(fileIndex); }
                }
            }
        } catch (error) {
            schedulingStopped = true;
            console.error(`[Context] ❌ Failed to index file ${activeFilePath}: ${describeError(error)}`);
            // The projection iterator closes and drains before payload/read cleanup begins.
            await stopPayload(error);
            await Promise.allSettled(pendingAnalyses.values());
            for (const reservedIndex of [...analysisReservations.keys()]) releaseAnalysisReservation(reservedIndex);
            reportTiming?.();
            throw error;
        }
        schedulingStopped = true;
        try {
            // Analysis is done. Each analysis worker holds its parsers (about 1.2 GB
            // for the pool here); free them before navigation starts its own workers.
            if (languageAnalyzer === this.languageAnalyzer) languageAnalyzer.releaseIdleWorkers?.();

            if (chunkBuffer.length > 0) {
                const searchType = isHybrid ? 'hybrid' : 'regular';
                console.log(
                    `📝 Processing final batch of ${chunkBuffer.length} chunks for ${searchType}`,
                );
                await flushChunkBuffer('final chunk batch');
            }
            if (sourceFiles.length !== processedFiles) {
                throw new Error(
                    `Completed full index source coverage is inconsistent: ${processedFiles} processed files but ${sourceFiles.length} source observations.`,
                );
            }
        } catch (error) {
            // Submitted embedding requests must settle before the caller sees the failure.
            await stopPayload(error);
            reportTiming?.();
            throw error;
        }
        const payloadSettled = payloadChain.then(async () => {
            try {
                if (payloadError) throw payloadError;
                if (pendingVectorWrites.length > 0) {
                    const batch = pendingVectorWrites.splice(0, pendingVectorWrites.length);
                    await this.flushVectorWriteBuffer(
                        input.collectionName,
                        batch,
                        input.assertMutationCurrent,
                        performance,
                    );
                }
            } finally {
                reportTiming?.();
            }
        });
        // Observed by the caller; this only prevents an unhandled rejection if
        // the caller fails first and never awaits it.
        payloadSettled.catch(() => undefined);
        return {
            processedFiles,
            totalChunks,
            status: 'completed',
            symbolRecords,
            symbolManifestFiles,
            analysisByFile,
            identifierTokensByFile,
            identifierValidUtf8ByFile,
            sourceFiles,
            performance,
            payloadSettled,
        };
        } finally {
            nativeProjections?.report();
        }
    }

    async getExpectedChunksAndSymbols(
        filePaths: string[],
        codebasePath: string,
        indexPolicy?: IndexingPolicy,
    ): Promise<ExpectedChunksAndSymbols> {
        const expectedChunks: ExpectedIndexedChunk[] = [];
        const symbolRecords: SymbolRecord[] = [];
        const symbolManifestFiles: SymbolRegistryManifestFile[] = [];
        const analysisByFile = new Map<string, RelationshipAnalysisEvidence>();

        for (const filePath of filePaths) {
            const analyzed = await this.analyzeIndexedFile(
                filePath,
                codebasePath,
                indexPolicy,
            );
            if (analyzed === null) {
                throw new Error(
                    `Indexed source no longer satisfies the active policy: ${filePath}`,
                );
            }
            const symbolFacts = this.buildAnalyzedFileSymbolFacts(analyzed);
            const chunks = chunksWithResolvedOwners(
                analyzed.chunks,
                symbolFacts.symbolRecords,
            );
            const { relativePath } = analyzed;
            analysisByFile.set(relativePath, symbolFacts.relationshipEvidence);
            for (let index = 0; index < chunks.length; index++) {
                const chunk = chunks[index];
                expectedChunks.push({
                    id: buildIndexedChunkId(relativePath, chunk, index),
                    relativePath,
                    startLine: chunk.metadata.startLine || 0,
                    endLine: chunk.metadata.endLine || 0,
                    content: chunk.content,
                    language: chunk.metadata.language || 'unknown',
                    chunkIndex: index,
                });
            }
            symbolRecords.push(...symbolFacts.symbolRecords);
            symbolManifestFiles.push(symbolFacts.manifestFile);
        }
        return {
            expectedChunks,
            symbolRecords,
            symbolManifestFiles,
            analysisByFile,
        };
    }

    async embedChunkBatch(
        chunkEntries: ProjectedChunkEntry[],
        codebasePath: string,
        collectionName: string,
        performance?: IndexingPipelineMetrics,
    ): Promise<IndexedVectorDocument[]> {
        const indexedAt = new Date().toISOString();
        const chunks = chunkEntries.map(({ chunk }) => chunk);
        const projections = chunkEntries.map((entry) => entry.projections);
        const embeddingTexts = projections.map(({ embeddingText }) => embeddingText);
        const embeddingIdentity = this.assertEmbeddingIdentityCurrent();
        const embedding = this.getEmbedding();
        const batchPolicy = embedding.getBatchPolicy?.() ?? null;
        if (batchPolicy && chunkEntries.length > batchPolicy.hardMaxItems) {
            throw new Error(
                `Embedding batch contains ${chunkEntries.length} items, exceeding the provider hard limit of ${batchPolicy.hardMaxItems}.`,
            );
        }
        const hardTokenLimit = batchPolicy?.hardTokenLimit;
        if (hardTokenLimit !== undefined) {
            const tokenEstimates = embeddingTexts.map(estimateEmbeddingTokens);
            const oversizedIndex = tokenEstimates.findIndex((estimatedTokens) => (
                estimatedTokens > hardTokenLimit
            ));
            if (oversizedIndex >= 0) {
                const entry = chunkEntries[oversizedIndex];
                throw new Error(
                    `Embedding projection for '${entry.relativePath}' chunk ${entry.fileChunkIndex} is estimated at ${tokenEstimates[oversizedIndex]} tokens, exceeding the provider hard limit of ${hardTokenLimit}.`,
                );
            }
            const batchEstimatedTokens = tokenEstimates.reduce(
                (total, estimate) => total + estimate,
                0,
            );
            if (batchEstimatedTokens > hardTokenLimit) {
                throw new Error(
                    `Embedding batch is estimated at ${batchEstimatedTokens} tokens, exceeding the provider hard limit of ${hardTokenLimit}.`,
                );
            }
        }
        if (performance) {
            performance.embeddedInputBytes += embeddingTexts.reduce(
                (total, content) => total + Buffer.byteLength(content, 'utf8'),
                0,
            );
            performance.logicalEmbeddingRequests += 1;
        }
        const embeddingStartedAt = Date.now();
        let embeddings: EmbeddingVector[];
        try {
            embeddings = await embedding.embedDocuments(embeddingTexts);
        } finally {
            if (performance) {
                performance.logicalEmbeddingDurationMs += Date.now() - embeddingStartedAt;
            }
        }
        this.assertEmbeddingIdentityCurrent();
        const expectedDimension = embeddingIdentity.dimension;
        if (!Array.isArray(embeddings) || embeddings.length !== chunks.length) {
            throw new Error(
                `Embedding batch returned ${Array.isArray(embeddings) ? embeddings.length : 'a non-array result'} for ${chunks.length} chunks.`,
            );
        }
        for (let index = 0; index < embeddings.length; index++) {
            const embeddingResult = embeddings[index] as unknown;
            if (
                !embeddingResult
                || typeof embeddingResult !== 'object'
                || Array.isArray(embeddingResult)
            ) {
                throw new Error(
                    `Embedding batch result ${index} is not a valid embedding object.`,
                );
            }
            const record = embeddingResult as { vector?: unknown; dimension?: unknown };
            if (!Array.isArray(record.vector)) {
                throw new Error(`Embedding batch result ${index} has no vector array.`);
            }
            if (
                record.vector.length !== expectedDimension
                || record.dimension !== expectedDimension
            ) {
                throw new Error(
                    `Embedding batch result ${index} has dimension ${record.vector.length}; expected ${expectedDimension}.`,
                );
            }
            if (
                !record.vector.every((value) => (
                    typeof value === 'number' && Number.isFinite(value)
                ))
            ) {
                throw new Error(
                    `Embedding batch result ${index} contains a non-finite vector value.`,
                );
            }
        }

        const documentIds = chunkEntries.map(({ chunk, relativePath, fileChunkIndex }) => (
            buildIndexedChunkId(relativePath, chunk, fileChunkIndex)
        ));
        if (new Set(documentIds).size !== documentIds.length) {
            throw new Error(
                `Duplicate chunk identities generated for collection '${collectionName}'.`,
            );
        }
        return chunks.map((chunk, index) => {
            const relativePath = chunkEntries[index].relativePath;
            const fileExtension = path.extname(relativePath);
            const {
                filePath: omittedFilePath,
                startLine: omittedStartLine,
                endLine: omittedEndLine,
                ...restMetadata
            } = chunk.metadata;
            void omittedFilePath;
            void omittedStartLine;
            void omittedEndLine;
            return {
                document: {
                    id: documentIds[index],
                    content: chunk.content,
                    vector: embeddings[index].vector,
                    relativePath,
                    startLine: chunk.metadata.startLine || 0,
                    endLine: chunk.metadata.endLine || 0,
                    fileExtension,
                    metadata: {
                        ...restMetadata,
                        codebasePath,
                        language: chunk.metadata.language || 'unknown',
                        chunkIndex: chunkEntries[index].fileChunkIndex,
                        indexedAt,
                    },
                },
                projections: projections[index],
            };
        });
    }

    async flushVectorWriteBuffer(
        collectionName: string,
        documents: IndexedVectorDocument[],
        assertMutationCurrent?: () => void,
        performance?: IndexingPipelineMetrics,
    ): Promise<void> {
        if (documents.length === 0) return;
        assertMutationCurrent?.();
        this.assertEmbeddingIdentityCurrent();
        if (performance) performance.logicalVectorWriteRequests += 1;
        const writeStartedAt = Date.now();
        try {
            await this.getVectorDatabase().writeDocuments(collectionName, documents);
        } finally {
            if (performance) {
                performance.logicalVectorWriteDurationMs += Date.now() - writeStartedAt;
            }
        }
    }

    async processChunkBatch(
        chunkEntries: ProjectedChunkEntry[],
        codebasePath: string,
        collectionName: string,
        assertMutationCurrent?: () => void,
        performance?: IndexingPipelineMetrics,
    ): Promise<void> {
        const documents = await this.embedChunkBatch(
            chunkEntries,
            codebasePath,
            collectionName,
            performance,
        );
        await this.flushVectorWriteBuffer(
            collectionName,
            documents,
            assertMutationCurrent,
            performance,
        );
    }

    private async processChunkBuffer(
        chunkBuffer: PendingIndexedChunk[],
        collectionName: string,
        performance?: IndexingPipelineMetrics,
    ): Promise<IndexedVectorDocument[]> {
        if (chunkBuffer.length === 0) return [];
        const codebasePath = chunkBuffer[0].codebasePath;
        return this.embedChunkBatch(
            chunkBuffer,
            codebasePath,
            collectionName,
            performance,
        );
    }
}
