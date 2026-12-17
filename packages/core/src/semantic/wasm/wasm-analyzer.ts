import fs from 'node:fs';
import path from 'node:path';
import type {
    SemanticProjectAnalyzer,
} from '../analyzer-port';
import type {
    SemanticDecision,
    SemanticPartialFile,
    SemanticProjectEvidence,
    SemanticProjectInput,
    SemanticReceiverBindingKind,
    SemanticResolvedOccurrence,
    SemanticSkippedFile,
    SemanticStrategy,
    SemanticTargetKind,
    SemanticTargetProvenance,
} from '../contracts';
import { resolveSemanticEngineDir } from '../../language-analysis/language-runtime-assets';
import { Utf8SourceMap } from '../../language-analysis/source-map';
import { defaultSemanticLanguageRegistry, type SemanticLanguageRegistry } from '../descriptor';
import { WasmSemanticEngine, type WasmSemanticSession } from './wasm-engine';
import { ReceiverBindingKind, SATORI_SEMANTIC_DIAG_PARTIAL_SOURCE, SATORI_SEMANTIC_DIAG_UNMODELED_SOURCE, SemanticDecision as WasmSemanticDecision, SemanticStrategy as WasmSemanticStrategy } from './wasm-types';

function loadEngineManifestLanguages(): Set<string> {
    const manifestPath = path.join(resolveSemanticEngineDir(), 'semantic-engine.manifest.json');
    if (!fs.existsSync(manifestPath)) {
        throw new Error(`Semantic engine manifest missing at ${manifestPath}`);
    }
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (manifest && manifest.languages && typeof manifest.languages === 'object') {
        return new Set(Object.keys(manifest.languages).map((l) => l.toLowerCase()));
    }
    throw new Error(`Invalid semantic engine manifest at ${manifestPath}: missing or malformed 'languages' map`);
}

/**
 * Default per-file UTF-8 byte budget for one WASM analysis session.
 * Measured transient blowup is ~40x per source byte inside the session;
 * generated parser tables above this size reliably exhaust the heap and
 * abort the whole language batch, so they are skipped and reported.
 */
export const DEFAULT_MAX_SEMANTIC_SOURCE_BYTES = 1_048_576;

/**
 * Session limits enforced by the native engine
 * (third_party/cbm-semantic/satori_semantic.h: SATORI_MAX_SOURCES,
 * SATORI_MAX_AGGREGATE_SOURCE_BYTES). The engine stays the authority; these
 * mirrors only let callers skip a session that is provably over a limit.
 */
export const NATIVE_MAX_SESSION_SOURCES = 20_000;
export const NATIVE_MAX_SESSION_SOURCE_BYTES = 100 * 1024 * 1024;

export interface SemanticEngine {
    createSession(language: string): Promise<Pick<WasmSemanticSession,
        'addSource' | 'addAuxiliary' | 'prepare' | 'resolve' | 'diagnostics' | 'destroy'>>;
}

export class WasmSemanticProjectAnalyzer implements SemanticProjectAnalyzer {
    private readonly compiledNativeLanguages: Set<string>;
    private readonly maxSourceBytes: number;

    constructor(
        private readonly engineProvider: () => Promise<SemanticEngine> = () => WasmSemanticEngine.create(),
        private readonly languageRegistry: SemanticLanguageRegistry = defaultSemanticLanguageRegistry,
        compiledNativeLanguages?: readonly string[],
        /**
         * Per-file UTF-8 byte budget for one analysis session. Sources over
         * budget are skipped (and reported) instead of being duplicated into
         * WASM linear memory, where multi-megabyte generated files observe
         * ~40x transient blowup and abort the session. Defaults to 1 MiB:
         * every in-repo engine-language source below it is kept, including
         * the largest hand-written tables observed.
         */
        maxSourceBytes: number = DEFAULT_MAX_SEMANTIC_SOURCE_BYTES,
    ) {
        this.compiledNativeLanguages = new Set(
            compiledNativeLanguages ? compiledNativeLanguages.map((l) => l.toLowerCase()) : loadEngineManifestLanguages(),
        );
        this.maxSourceBytes = maxSourceBytes;
    }

    supportsLanguage(language: string): boolean {
        const canonical = language.toLowerCase();
        // Intersection of: (1) descriptor registered in registry AND (2) language compiled into native WASM engine
        return this.languageRegistry.supportsLanguage(canonical) && this.compiledNativeLanguages.has(canonical);
    }

    provableLimitFailure(language: string, sourceFileBytes: readonly number[]): string | undefined {
        if (!this.supportsLanguage(language)) return undefined;
        // Decoded UTF-8 is at least the on-disk size (invalid bytes only grow
        // into U+FFFD) and at most three times it. A file with 3 * size within
        // the per-file budget is therefore certainly added to the session, so
        // these files give a lower bound on the session's sources and bytes.
        let certainSources = 0;
        let certainBytes = 0;
        for (const bytes of sourceFileBytes) {
            if (bytes * 3 > this.maxSourceBytes) continue;
            certainSources += 1;
            certainBytes += bytes;
        }
        if (certainSources > NATIVE_MAX_SESSION_SOURCES) {
            return `Source count limit exceeded (${NATIVE_MAX_SESSION_SOURCES}): at least ${certainSources} ${language} sources`;
        }
        if (certainBytes > NATIVE_MAX_SESSION_SOURCE_BYTES) {
            return `Total source bytes limit exceeded (100MB): at least ${certainBytes} ${language} source bytes`;
        }
        return undefined;
    }

    async prepareSourceTrees(input: SemanticProjectInput, signal?: AbortSignal): Promise<void> {
        signal?.throwIfAborted();
        if (!this.supportsLanguage(input.language)) return;
        const engine = await this.engineProvider();
        signal?.throwIfAborted();
        const session = await engine.createSession(input.language);
        try {
            signal?.throwIfAborted();
            for (const source of input.sourceFiles) {
                if (Buffer.byteLength(source.source, 'utf8') <= this.maxSourceBytes) {
                    session.addSource(source.path, source.source);
                }
            }
            await session.prepare();
        } finally {
            session.destroy();
        }
    }

    async analyze(input: SemanticProjectInput): Promise<SemanticProjectEvidence> {
        return this.analyzeProject(input);
    }

    async analyzeProject(input: SemanticProjectInput, disk?: {
        sizes: ReadonlyMap<string, number>;
        load: (paths: string[]) => Promise<Map<string, string>>;
    }): Promise<SemanticProjectEvidence> {
        if (!this.supportsLanguage(input.language)) {
            return {
                language: input.language,
                occurrencesByFile: new Map(),
            };
        }

        const engine = await this.engineProvider();
        const session = await engine.createSession(input.language);

        try {
            const sourceMapByFile = new Map<string, Utf8SourceMap>();
            let sources = new Map<string, string>();
            const sourceMap = (file: string) => {
                if (!sourceMapByFile.has(file)) {
                    const source = sources.get(file);
                    if (source !== undefined) sourceMapByFile.set(file, new Utf8SourceMap(source));
                }
                return sourceMapByFile.get(file);
            };
            const skippedFiles: SemanticSkippedFile[] = [];
            const partialFiles: SemanticPartialFile[] = [];
            const skipOverBudget = (kind: string, filePath: string, bytes: number): boolean => {
                if (bytes <= this.maxSourceBytes) return false;
                skippedFiles.push({ path: filePath, reason: 'source_too_large', bytes });
                console.warn(
                    `[satori-semantic] Skipping ${kind} '${filePath}' for ${input.language} analysis: `
                    + `${bytes} bytes exceeds the ${this.maxSourceBytes} byte per-file budget`,
                );
                return true;
            };

            for (const aux of input.auxiliaryFiles) {
                if (skipOverBudget('auxiliary file', aux.path, Buffer.byteLength(aux.source))) continue;
                session.addAuxiliary(aux.role, aux.path, aux.source);
            }

            for (const src of input.sourceFiles) {
                if (skipOverBudget('source file', src.path, disk?.sizes.get(src.path) ?? Buffer.byteLength(src.source))) continue;
                session.addSource(src.path, disk ? src.sourceHash : src.source);
                if (!disk) sources.set(src.path, src.source);
            }

            const rawResults = await session.resolve();
            if (disk) {
                const paths = new Set<string>();
                for (const raw of rawResults) {
                    paths.add(raw.sourceFile);
                    if (raw.targetFile) paths.add(raw.targetFile);
                }
                sources = await disk.load([...paths]);
            }
            const rawDiagnostics = session.diagnostics();
            if (rawDiagnostics.length > 0) {
                const sourceBytesByPath = new Map<string, number>();
                for (const src of input.sourceFiles) {
                    sourceBytesByPath.set(src.path, disk?.sizes.get(src.path) ?? Buffer.byteLength(src.source, 'utf8'));
                }
                const seenSkipped = new Set(skippedFiles.map((file) => file.path));
                const seenPartial = new Set<string>();
                for (const raw of rawDiagnostics) {
                    const bytes = sourceBytesByPath.get(raw.file);
                    if (bytes === undefined) continue;
                    if (raw.code === SATORI_SEMANTIC_DIAG_PARTIAL_SOURCE) {
                        if (!seenPartial.has(raw.file)) {
                            seenPartial.add(raw.file);
                            partialFiles.push({ path: raw.file, reason: 'excluded_regions', bytes });
                        }
                        continue;
                    }
                    if (raw.code !== SATORI_SEMANTIC_DIAG_UNMODELED_SOURCE) continue;
                    if (seenSkipped.has(raw.file)) continue;
                    seenSkipped.add(raw.file);
                    skippedFiles.push({ path: raw.file, reason: 'unmodeled_source', bytes });
                }
            }
            const occurrencesByFile = new Map<string, SemanticResolvedOccurrence[]>();

            for (const raw of rawResults) {
                const occurrences = occurrencesByFile.get(raw.sourceFile) ?? [];
                const srcMap = sourceMap(raw.sourceFile) ?? new Utf8SourceMap('');

                let strategy: SemanticStrategy = 'unknown';
                if (raw.strategy === WasmSemanticStrategy.DIRECT_CALL) strategy = 'direct_call';
                else if (raw.strategy === WasmSemanticStrategy.TYPE_DISPATCH) strategy = 'type_dispatch';
                else if (raw.strategy === WasmSemanticStrategy.EMBED_DISPATCH) strategy = 'embed_dispatch';
                else if (raw.strategy === WasmSemanticStrategy.INTERFACE_DISPATCH) strategy = 'interface_dispatch';

                let decision: SemanticDecision = 'resolved';
                if (raw.decision === WasmSemanticDecision.UNRESOLVED) decision = 'unresolved';
                else if (raw.decision === WasmSemanticDecision.AMBIGUOUS) decision = 'ambiguous';

                let receiverKind: SemanticReceiverBindingKind = 'none';
                if (raw.receiverBindingKind === ReceiverBindingKind.TYPED_PARAMETER) receiverKind = 'typed_parameter';
                else if (raw.receiverBindingKind === ReceiverBindingKind.CONSTRUCTOR_RETURN) receiverKind = 'constructor_return';
                else if (raw.receiverBindingKind === ReceiverBindingKind.COMPOSITE_LITERAL) receiverKind = 'composite_literal';
                else if (raw.receiverBindingKind === ReceiverBindingKind.FIELD_ACCESS) receiverKind = 'field_access';
                else if (raw.receiverBindingKind === ReceiverBindingKind.MULTI_RETURN) receiverKind = 'multi_return';
                else if (raw.receiverBindingKind === ReceiverBindingKind.RANGE_VARIABLE) receiverKind = 'range_variable';
                else if (raw.receiverBindingKind === ReceiverBindingKind.EMBEDDED_PROMOTED) receiverKind = 'embedded_promoted';

                const targetMap = raw.targetFile ? sourceMap(raw.targetFile) : undefined;
                const targetKind: SemanticTargetKind = raw.targetKind === 2 ? 'method' : (raw.targetKind === 1 ? 'function' : 'none');

                let targetProvenance: SemanticTargetProvenance | undefined;
                if (
                    raw.targetFile &&
                    raw.targetName &&
                    targetMap &&
                    raw.targetStartByte !== undefined &&
                    raw.targetEndByte !== undefined &&
                    raw.targetEndByte > raw.targetStartByte
                ) {
                    targetProvenance = {
                        file: raw.targetFile,
                        span: targetMap.span(raw.targetStartByte, raw.targetEndByte),
                        name: raw.targetName,
                        kind: targetKind,
                        ownerName: raw.receiverType,
                    };
                }

                if (decision === 'resolved' && !targetProvenance) {
                    decision = 'unresolved';
                }

                const occurrence: SemanticResolvedOccurrence = {
                    sourceFile: raw.sourceFile,
                    callSpan: srcMap.span(raw.callStartByte, raw.callEndByte),
                    targetProvenance,
                    proof: {
                        strategy,
                        packageBinding: raw.importPath ? {
                            importPath: raw.importPath,
                        } : undefined,
                        receiverBinding: raw.receiverType && receiverKind !== 'none' ? {
                            kind: receiverKind,
                            receiverType: raw.receiverType,
                        } : undefined,
                    },
                    decision,
                    confidence: raw.confidence,
                };

                occurrences.push(occurrence);
                occurrencesByFile.set(raw.sourceFile, occurrences);
            }

            const descriptor = this.languageRegistry.getDescriptor(input.language);
            const sourcePaths = new Set(input.sourceFiles.map((source) => source.path));
            const skippedSourceFileCount = skippedFiles
                .filter((file) => sourcePaths.has(file.path))
                .length;
            return {
                language: input.language,
                occurrencesByFile,
                ...(skippedFiles.length > 0 ? { skippedFiles } : {}),
                ...(partialFiles.length > 0 ? { partialFiles } : {}),
                ...(descriptor ? {
                    coverage: {
                        language: input.language,
                        providerId: descriptor.providerId,
                        providerVersion: descriptor.providerVersion,
                        environmentConfigId: descriptor.environmentConfigId,
                        status: skippedFiles.length > 0 || partialFiles.length > 0 ? 'degraded' : 'complete',
                        sourceFileCount: input.sourceFiles.length,
                        analyzedSourceFileCount: Math.max(
                            0,
                            input.sourceFiles.length - skippedSourceFileCount,
                        ),
                        ...(skippedFiles.length > 0 ? { skippedFiles } : {}),
                        ...(partialFiles.length > 0 ? { partialFiles } : {}),
                    },
                } : {}),
            };
        } finally {
            session.destroy();
        }
    }
}
