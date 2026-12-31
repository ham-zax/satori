import {
    compareRelationshipRecords as compareShardRecords,
    serializeRelationshipAnalysisEvidenceForShard,
} from './shard-format';
import {
    attachPackedResolutionClaims,
    compactTableMatchesChangedFiles,
    extractResolvedCallClaimsFromCompactTable,
    getPackedResolutionClaims,
    type CompactResolutionClaimsTable,
} from './claim-codec';
import { drainResolutionWork, drainResolutionWorkAsync, type RelationshipResolutionWork, type RelationshipResolutionWorkOptions } from './resolution-work';
import { isLanguageCapabilitySupportedForLanguage } from '../language';
import type { LanguageAnalysisResult } from '../language-analysis';
import type { RelationshipRecord, SymbolRecord, SymbolRegistry } from '../symbols';

import {
    compareRelationshipRecords,
    compareStrings,
    relationshipKey,
    relationshipSpan,
    resolvePythonModulePath,
    resolveRelativeModulePath,
} from './python-resolution';

import type { ResolutionClaim, ResolutionProjectEvidence } from './resolution';
import { admitAuthoritativeProofBackedCalls } from './admission';
import { isTestOrFixturePath } from './test-path';
import { pythonResolutionContributionEngine } from './contributions/python';
import { syntacticResolutionContributionEngine } from './contributions/syntactic';
import { CbmSemanticContributionEngine } from './contributions/cbm';
import type { RelationshipBuildMode } from './contributions/contracts';
import {
    type LanguageResolutionStrategyRegistry,
    defaultResolutionStrategyRegistry,
    DefaultLanguageResolutionStrategyRegistry,
} from './resolution-strategy-registry';
import type { SemanticProjectEvidence } from '../semantic';
import { defaultSemanticLanguageRegistry, type SemanticLanguageRegistry } from '../semantic/descriptor';

export type RelationshipAnalysisEvidence =
    Pick<LanguageAnalysisResult, 'moduleBindings' | 'callSites'>
    & Partial<Pick<LanguageAnalysisResult, 'receiverTypeBindings' | 'pythonFlowFacts'>>
    & {
        readonly resolutionClaims?: readonly ResolutionClaim[];
    };

export interface BuildCallRelationshipsForRegistryInput {
    registry: SymbolRegistry;
    analysisByFile: Map<string, RelationshipAnalysisEvidence> | Record<string, RelationshipAnalysisEvidence>;
    /**
     * When provided, only calls originating from these files are rebuilt.
     * Other files in registry are treated as unchanged and retained in the
     * analysis map as semantic context for cross-file resolution.
     */
    sourceFiles?: ReadonlySet<string>;
    mode?: RelationshipBuildMode;
    strategyRegistry?: LanguageResolutionStrategyRegistry;
    semanticRegistry?: SemanticLanguageRegistry;
    semanticEvidenceByLanguage?: ReadonlyMap<string, SemanticProjectEvidence> | Record<string, SemanticProjectEvidence>;
    resolutionEvidenceByLanguage?: ReadonlyMap<string, ResolutionProjectEvidence> | Record<string, ResolutionProjectEvidence>;
}


export type BuildRelationshipsForRegistryInput = BuildCallRelationshipsForRegistryInput;

export interface BuildRelationshipDeltaInput extends BuildRelationshipsForRegistryInput {
    previousRegistry: SymbolRegistry;
    existingRecords: readonly RelationshipRecord[];
    changedFiles: ReadonlySet<string>;
    previousAnalysisByFile?: Map<string, RelationshipAnalysisEvidence> | Record<string, RelationshipAnalysisEvidence>;
}

export interface BuildRelationshipDeltaResult {
    records: RelationshipRecord[];
    affectedFiles: string[];
    filesToRewrite: string[];
}

function relationshipJson(value: unknown): string {
    return JSON.stringify(value) ?? 'undefined';
}

function relationshipRecordsJsonByFile(
    records: readonly RelationshipRecord[],
    filesFilter?: ReadonlySet<string>,
): Map<string, string> {
    const recordsByFile = new Map<string, RelationshipRecord[]>();
    for (const record of records) {
        if (filesFilter && !filesFilter.has(record.file)) continue;
        const fileRecords = recordsByFile.get(record.file);
        if (fileRecords) {
            fileRecords.push(record);
        } else {
            recordsByFile.set(record.file, [record]);
        }
    }
    return new Map([...recordsByFile].map(([file, fileRecords]) => [
        file,
        relationshipJson(fileRecords.sort(compareShardRecords)),
    ]));
}

function resolveUniqueLocalSymbol(
    file: string,
    name: string,
    symbolsByFile: Map<string, SymbolRecord[]>,
): SymbolRecord | undefined {
    const fileSymbols = symbolsByFile.get(file);
    if (!fileSymbols) return undefined;
    const matches = fileSymbols.filter((symbol) => (
        symbol.kind !== 'file'
        && symbol.name === name
        && symbol.parentQualifiedNamePath.length === 0
    ));
    return matches.length === 1 ? matches[0] : undefined;
}

function resolveModulePathForDelta(
    sourceFile: string,
    specifier: string,
    registry: SymbolRegistry,
    language: string,
    availableFiles: ReadonlySet<string>,
): string | undefined {
    return language === 'python'
        ? resolvePythonModulePath(sourceFile, specifier, registry, availableFiles)
        : resolveRelativeModulePath(sourceFile, specifier, registry, language, availableFiles);
}

function getEvidence(
    analysisByFile: Map<string, RelationshipAnalysisEvidence> | Record<string, RelationshipAnalysisEvidence> | undefined,
    file: string,
): RelationshipAnalysisEvidence | undefined {
    if (!analysisByFile) return undefined;
    if (analysisByFile instanceof Map) {
        return analysisByFile.get(file);
    }
    return analysisByFile[file];
}

function getEvidenceEntries(
    analysisByFile: Map<string, RelationshipAnalysisEvidence> | Record<string, RelationshipAnalysisEvidence> | undefined,
): Array<[string, RelationshipAnalysisEvidence]> {
    if (!analysisByFile) return [];
    if (analysisByFile instanceof Map) {
        return [...analysisByFile.entries()];
    }
    return Object.entries(analysisByFile);
}

function attachResolutionClaims(
    analysisByFile: Map<string, RelationshipAnalysisEvidence> | Record<string, RelationshipAnalysisEvidence>,
    claimsByFile: Map<string, ResolutionClaim[]>,
    packedClaimsByFile: Map<string, CompactResolutionClaimsTable>,
    sourceFiles?: ReadonlySet<string>,
): void {
    for (const [file, evidence] of getEvidenceEntries(analysisByFile)) {
        if (sourceFiles && !sourceFiles.has(file)) continue;
        // Rebuilt owners replace all claims, even when a provider returns none.
        // Retained evidence can still belong to the previous publication, so
        // copy instead of mutating. No claims omits the field, as a fresh build does.
        const packed = packedClaimsByFile.get(file);
        const claims = claimsByFile.get(file);
        if (!packed && !claims && evidence.resolutionClaims === undefined && !getPackedResolutionClaims(evidence)) continue;
        const rest: { -readonly [K in keyof RelationshipAnalysisEvidence]: RelationshipAnalysisEvidence[K] } = { ...evidence };
        delete rest.resolutionClaims;
        let nextEvidence: RelationshipAnalysisEvidence;
        if (packed) {
            nextEvidence = rest;
            attachPackedResolutionClaims(nextEvidence, file, packed);
        } else if (claims) {
            nextEvidence = {
                ...rest,
                resolutionClaims: [...claims].sort((left, right) =>
                    left.callSpan.startByte - right.callSpan.startByte
                ),
            };
        } else {
            nextEvidence = rest;
        }
        if (analysisByFile instanceof Map) {
            analysisByFile.set(file, nextEvidence);
        } else {
            analysisByFile[file] = nextEvidence;
        }
    }
}



export {
    admitAuthoritativeProofBackedCalls,
    admitResolvedCallClaims,
} from './admission';

export function buildCallRelationshipsForRegistry(input: BuildCallRelationshipsForRegistryInput): RelationshipRecord[] {
    return drainResolutionWork(buildCallRelationshipsForRegistryWork(input));
}

export function buildCallRelationshipsForRegistryAsync(
    input: BuildCallRelationshipsForRegistryInput,
    options?: RelationshipResolutionWorkOptions,
): Promise<RelationshipRecord[]> {
    return drainResolutionWorkAsync(buildCallRelationshipsForRegistryWork(input), options);
}

function resolutionEvidence(input: BuildRelationshipsForRegistryInput, language: string): ResolutionProjectEvidence | undefined {
    const providers = input.resolutionEvidenceByLanguage;
    return providers instanceof Map ? providers.get(language)
        : (providers as Record<string, ResolutionProjectEvidence> | undefined)?.[language];
}

function* buildCallRelationshipsForRegistryWork(input: BuildCallRelationshipsForRegistryInput): RelationshipResolutionWork<RelationshipRecord[]> {
    const semanticRegistry = input.semanticRegistry ?? defaultSemanticLanguageRegistry;
    const strategyRegistry = input.strategyRegistry ?? (input.semanticRegistry ? new DefaultLanguageResolutionStrategyRegistry(undefined, semanticRegistry) : defaultResolutionStrategyRegistry);
    const recordsByKey = new Map<string, RelationshipRecord>();
    const allClaimsByFile = new Map<string, ResolutionClaim[]>();
    const allPackedClaimsByFile = new Map<string, CompactResolutionClaimsTable>();

    // 1. Partition files by strategy and language, evaluating capability eligibility per language
    const filesByStrategyAndLanguage = new Map<string, Map<string, Set<string>>>();

    for (const file of input.registry.manifest.files) {
        if (input.sourceFiles && !input.sourceFiles.has(file.path)) continue;

        let strategy = strategyRegistry.strategyForLanguage(file.language);
        const isEligible = isLanguageCapabilitySupportedForLanguage(file.language, 'callGraphBuild')
            || (input.mode?.kind === 'qualification' && input.mode.enabledUnpromotedCallLanguages.has(file.language));
        if (!isEligible) continue;

        // JavaScript files inside an explicitly JS-enabled configured compiler project
        // route solely through compiler claims (no dual engine and no silent fallback).
        if (strategy === 'syntactic' && file.language === 'javascript') {
            const jsEvidence = resolutionEvidence(input, 'javascript');
            if (jsEvidence && (
                jsEvidence.ownedSourceFiles !== undefined
                    ? jsEvidence.ownedSourceFiles.has(file.path)
                    : (jsEvidence.claimsByFile.has(file.path) || jsEvidence.packedClaimsByFile?.has(file.path) === true)
            )) {
                strategy = 'typescript_semantic';
            }
        }

        let langMap = filesByStrategyAndLanguage.get(strategy);
        if (!langMap) {
            langMap = new Map();
            filesByStrategyAndLanguage.set(strategy, langMap);
        }
        let fileSet = langMap.get(file.language);
        if (!fileSet) {
            fileSet = new Set();
            langMap.set(file.language, fileSet);
        }
        fileSet.add(file.path);
    }

    // 2. Dispatch Python engine for python_native files
    const pythonLangs = filesByStrategyAndLanguage.get('python_native');
    if (pythonLangs) {
        const pythonFiles = new Set<string>();
        for (const files of pythonLangs.values()) {
            for (const f of files) pythonFiles.add(f);
        }
        if (pythonFiles.size > 0) {
            const pythonResult = yield* pythonResolutionContributionEngine.resolveCallsWork({
                registry: input.registry,
                analysisByFile: input.analysisByFile,
                sourceFiles: pythonFiles,
                mode: input.mode,
                strategyRegistry,
            });
            for (const record of pythonResult.records) {
                recordsByKey.set(relationshipKey(record), record);
            }
            if (pythonResult.claimsByFile) {
                for (const [file, claims] of pythonResult.claimsByFile) {
                    allClaimsByFile.set(file, [...claims]);
                }
            }
        }
    }

    // 3. Dispatch Syntactic engine for syntactic files
    const syntacticLangs = filesByStrategyAndLanguage.get('syntactic');
    if (syntacticLangs) {
        const syntacticFiles = new Set<string>();
        for (const files of syntacticLangs.values()) {
            for (const f of files) syntacticFiles.add(f);
        }
        if (syntacticFiles.size > 0) {
            const syntacticResult = syntacticResolutionContributionEngine.resolveCalls({
                registry: input.registry,
                analysisByFile: input.analysisByFile,
                sourceFiles: syntacticFiles,
                mode: input.mode,
                strategyRegistry,
            });
            for (const record of syntacticResult.records) {
                recordsByKey.set(relationshipKey(record), record);
            }
            if (syntacticResult.claimsByFile) {
                for (const [file, claims] of syntacticResult.claimsByFile) {
                    const existing = allClaimsByFile.get(file) ?? [];
                    existing.push(...claims);
                    allClaimsByFile.set(file, existing);
                }
            }
        }
    }

    // 4. Dispatch provider-neutral TypeScript semantic claims through central admission.
    const typeScriptLangs = filesByStrategyAndLanguage.get('typescript_semantic');
    if (typeScriptLangs) {
        for (const [language, files] of typeScriptLangs) {
            if (files.size === 0) continue;
            const evidence = resolutionEvidence(input, language);
            if (!evidence) continue;

            const claims: ResolutionClaim[] = [];
            for (const file of files) {
                // Generic delta invalidation can select unchanged semantic owners.
                // The provider's explicit affected set witnesses which retained
                // claims remain current; all claims still pass central admission.
                const useRetained = evidence.affectedSourceFiles !== undefined && !evidence.affectedSourceFiles.has(file);
                if (useRetained) {
                    const retainedEvidence = getEvidence(input.analysisByFile, file);
                    const retainedPacked = getPackedResolutionClaims(retainedEvidence);
                    if (retainedPacked && retainedPacked.file === file) {
                        const resolvedCalls = extractResolvedCallClaimsFromCompactTable(file, retainedPacked.table);
                        if (resolvedCalls.length > 0) claims.push(...resolvedCalls);
                        allPackedClaimsByFile.set(file, retainedPacked.table);
                        continue;
                    }
                    const fileClaims = retainedEvidence?.resolutionClaims ?? [];
                    if (fileClaims.length > 0) claims.push(...fileClaims);
                    allClaimsByFile.set(file, [...fileClaims]);
                    continue;
                }
                const packed = evidence.packedClaimsByFile?.get(file);
                if (packed) {
                    // Extract only resolved CALLS for central admission; keep the
                    // full claim set in compact form without allocating JS objects.
                    const resolvedCalls = extractResolvedCallClaimsFromCompactTable(file, packed);
                    if (resolvedCalls.length > 0) claims.push(...resolvedCalls);
                    allPackedClaimsByFile.set(file, packed);
                    continue;
                }
                const fileClaims = evidence.claimsByFile.get(file) ?? [];
                if (fileClaims.length > 0) {
                    claims.push(...fileClaims);
                }
                allClaimsByFile.set(file, [...fileClaims]);
            }
            const deriveTests = isLanguageCapabilitySupportedForLanguage(language, 'testLinks');
            for (const record of admitAuthoritativeProofBackedCalls({
                registry: input.registry,
                claims,
            })) {
                recordsByKey.set(relationshipKey(record), record);
                if (deriveTests && record.targetInstanceId && isTestOrFixturePath(record.file)) {
                    const target = input.registry.symbolsByInstanceId.get(record.targetInstanceId);
                    if (target && !isTestOrFixturePath(target.file)) {
                        const testRecord: RelationshipRecord = { ...record, type: 'TESTS' };
                        recordsByKey.set(relationshipKey(testRecord), testRecord);
                    }
                }
            }
        }
    }

    // 5. Dispatch generic CBM contribution engine for each cbm_semantic language
    const cbmLangs = filesByStrategyAndLanguage.get('cbm_semantic');
    if (cbmLangs) {
        for (const [language, files] of cbmLangs) {
            if (files.size === 0) continue;
            let semanticEvidence: SemanticProjectEvidence | undefined;
            if (input.semanticEvidenceByLanguage) {
                semanticEvidence = input.semanticEvidenceByLanguage instanceof Map
                    ? input.semanticEvidenceByLanguage.get(language)
                    : (input.semanticEvidenceByLanguage as Record<string, SemanticProjectEvidence>)[language];
            }
            const cbmEngine = new CbmSemanticContributionEngine(language, undefined, input.semanticRegistry);
            const cbmResult = cbmEngine.resolveCalls({
                registry: input.registry,
                analysisByFile: input.analysisByFile,
                sourceFiles: files,
                mode: input.mode,
                strategyRegistry,
                semanticEvidence,
            });
            for (const record of cbmResult.records) {
                recordsByKey.set(relationshipKey(record), record);
            }
            if (cbmResult.claimsByFile) {
                for (const [file, claims] of cbmResult.claimsByFile) {
                    const existing = allClaimsByFile.get(file) ?? [];
                    existing.push(...claims);
                    allClaimsByFile.set(file, existing);
                }
            }
        }
    }

    // Index argument evidence once per file. Duplicate sites remain unknown;
    // a line can contain nested or repeated calls to the same target.
    const argsByFile = new Map<string, Map<string, readonly string[] | null>>();
    for (const record of recordsByKey.values()) {
        if (record.type !== 'CALLS' && record.type !== 'TESTS') continue;
        let argsBySite = argsByFile.get(record.file);
        if (!argsBySite) {
            argsBySite = new Map();
            for (const call of getEvidence(input.analysisByFile, record.file)?.callSites ?? []) {
                for (const key of [`byte:${call.span.startByte}`, `line:${call.span.startLine}:${call.calleeName}`]) {
                    argsBySite.set(key, argsBySite.has(key) ? null : call.args ?? null);
                }
            }
            argsByFile.set(record.file, argsBySite);
        }
        const target = record.targetInstanceId ? input.registry.symbolsByInstanceId.get(record.targetInstanceId) : undefined;
        const args = argsBySite.get(record.span?.startByte !== undefined
            ? `byte:${record.span.startByte}` : `line:${record.span?.startLine}:${target?.name}`);
        if (args) record.args = [...args];
        record.strategy = record.resolutionAuthority === 'direct_binding' || record.resolutionAuthority === 'origin_flow'
            ? 'rule' : 'heuristic';
    }
    attachResolutionClaims(input.analysisByFile, allClaimsByFile, allPackedClaimsByFile, input.sourceFiles);
    return [...recordsByKey.values()].sort(compareRelationshipRecords);
}


function buildImportExportRelationshipsForRegistry(input: BuildRelationshipsForRegistryInput): RelationshipRecord[] {
    const sources = input.sourceFiles
        ? [...input.sourceFiles].flatMap(file => input.registry.symbolsByFile.get(file) ?? [])
        : input.registry.symbols;
    const tsModuleTargets = resolutionEvidence(input, 'typescript')?.moduleTargetsByFile;
    const jsModuleTargets = resolutionEvidence(input, 'javascript')?.moduleTargetsByFile;
    const symbolsByFile = input.registry.symbolsByFile;
    const availableFiles = new Set(input.registry.manifest.files.map((file) => file.path));
    const recordsByKey = new Map<string, RelationshipRecord>();

    for (const source of sources.filter((symbol) => symbol.kind === 'file')) {
        if (input.sourceFiles && !input.sourceFiles.has(source.file)) continue;
        const evidence = getEvidence(input.analysisByFile, source.file);
        if (!evidence) continue;
        for (const binding of evidence.moduleBindings) {
            if (binding.kind === 'import' || binding.kind === 'reexport') {
                const specifier = binding.moduleSpecifier;
                const submodulePath = source.language === 'python' && specifier
                    && /^\.+$/.test(specifier) && binding.importedName
                    ? resolvePythonModulePath(
                        source.file, `${specifier}${binding.importedName}`, input.registry, availableFiles,
                    )
                    : undefined;
                const workspaceTarget = (source.language === 'typescript' || source.language === 'javascript')
                    && specifier && !specifier.startsWith('.')
                    ? (source.language === 'javascript' ? jsModuleTargets : tsModuleTargets)?.get(source.file)?.get(specifier)
                    : undefined;
                const targetPath = submodulePath ?? workspaceTarget ?? (specifier
                    ? source.language === 'python'
                        ? resolvePythonModulePath(source.file, specifier, input.registry, availableFiles)
                        : resolveRelativeModulePath(
                            source.file,
                            specifier,
                            input.registry,
                            source.language,
                            availableFiles,
                        )
                    : undefined);
                const target = targetPath ? symbolsByFile.get(targetPath)?.filter(symbol => symbol.kind === 'file').at(-1) : undefined;
                if (!target) continue;
                const record: RelationshipRecord = {
                    sourceKey: source.symbolKey,
                    sourceInstanceId: source.symbolInstanceId,
                    targetKey: target.symbolKey,
                    targetInstanceId: target.symbolInstanceId,
                    targetPath: target.file,
                    type: binding.kind === 'import' ? 'IMPORTS' : 'EXPORTS',
                    file: source.file,
                    span: relationshipSpan(binding),
                    confidence: 'high',
                };
                recordsByKey.set(relationshipKey(record), record);
                continue;
            }

            const localName = binding.localName ?? binding.exportedName;
            const target = localName
                ? resolveUniqueLocalSymbol(source.file, localName, symbolsByFile)
                : undefined;

            if (!target) continue;
            const record: RelationshipRecord = {
                sourceKey: source.symbolKey,
                sourceInstanceId: source.symbolInstanceId,
                targetKey: target.symbolKey,
                targetInstanceId: target.symbolInstanceId,
                type: 'EXPORTS',
                file: source.file,
                span: relationshipSpan(binding),
                confidence: 'high',
            };
            recordsByKey.set(relationshipKey(record), record);
        }
    }

    return [...recordsByKey.values()].sort(compareRelationshipRecords);
}

export function buildRelationshipsForRegistry(input: BuildRelationshipsForRegistryInput): RelationshipRecord[] {
    return drainResolutionWork(buildRelationshipsForRegistryWork(input));
}

export function buildRelationshipsForRegistryAsync(
    input: BuildRelationshipsForRegistryInput,
    options?: RelationshipResolutionWorkOptions,
): Promise<RelationshipRecord[]> {
    return drainResolutionWorkAsync(buildRelationshipsForRegistryWork(input), options);
}

function* buildRelationshipsForRegistryWork(input: BuildRelationshipsForRegistryInput): RelationshipResolutionWork<RelationshipRecord[]> {
    const recordsByKey = new Map<string, RelationshipRecord>();
    for (const record of [
        ...buildImportExportRelationshipsForRegistry(input),
        ...(yield* buildCallRelationshipsForRegistryWork(input)),
    ]) {
        recordsByKey.set(relationshipKey(record), record);
    }
    return [...recordsByKey.values()].sort(compareRelationshipRecords);
}

export function buildRelationshipDelta(input: BuildRelationshipDeltaInput): BuildRelationshipDeltaResult {
    return drainResolutionWork(buildRelationshipDeltaWork(input));
}

export function buildRelationshipDeltaAsync(
    input: BuildRelationshipDeltaInput,
    options?: RelationshipResolutionWorkOptions,
): Promise<BuildRelationshipDeltaResult> {
    return drainResolutionWorkAsync(buildRelationshipDeltaWork(input), options);
}

function* buildRelationshipDeltaWork(input: BuildRelationshipDeltaInput): RelationshipResolutionWork<BuildRelationshipDeltaResult> {
    const affectedFiles = new Set(input.changedFiles);
    const changedTargetNames = new Map<string, Set<string>>();
    const noteTarget = (symbol: SymbolRecord) => {
        if (symbol.kind === 'file') return;
        const languages = changedTargetNames.get(symbol.name) ?? new Set<string>();
        languages.add(symbol.language);
        changedTargetNames.set(symbol.name, languages);
    };
    const strategies = input.strategyRegistry ?? (input.semanticRegistry
        ? new DefaultLanguageResolutionStrategyRegistry(undefined, input.semanticRegistry)
        : defaultResolutionStrategyRegistry);
    const previousFilesByPath = new Map(
        input.previousRegistry.manifest.files.map((file) => [file.path, file]),
    );
    const previousAvailableFiles = new Set(previousFilesByPath.keys());
    const availableFiles = new Set(input.registry.manifest.files.map((file) => file.path));
    const changedPreviousTargetInstanceIds = new Set<string>();
    for (const file of input.changedFiles) {
        for (const symbol of input.previousRegistry.symbolsByFile.get(file) ?? []) {
            if (symbol.kind === 'file') continue;
            changedPreviousTargetInstanceIds.add(symbol.symbolInstanceId);
            noteTarget(symbol);
        }
        for (const symbol of input.registry.symbolsByFile.get(file) ?? []) {
            noteTarget(symbol);
        }
    }
    for (const record of input.existingRecords) {
        if (record.targetInstanceId && changedPreviousTargetInstanceIds.has(record.targetInstanceId)) {
            affectedFiles.add(record.file);
        }
    }
    if (input.previousAnalysisByFile && input.changedFiles.size > 0) {
        const changedFilesList = [...input.changedFiles];
        const hasColonInChanged = changedFilesList.some((file) => file.includes(':'));
        const changedPrefixes = hasColonInChanged
            ? changedFilesList.map((file) => `${file}:`)
            : undefined;
        for (const [ownerFile, evidence] of getEvidenceEntries(input.previousAnalysisByFile)) {
            if (affectedFiles.has(ownerFile)) continue;
            const packed = getPackedResolutionClaims(evidence);
            if (packed) {
                if (compactTableMatchesChangedFiles(packed.table, input.changedFiles, changedPrefixes)) {
                    affectedFiles.add(packed.file);
                }
                continue;
            }
            for (const claim of evidence.resolutionClaims ?? []) {
                if (affectedFiles.has(claim.sourceFile)) continue;
                const matched = changedPrefixes
                    ? claim.dependencyKeys.some((dependencyKey) => (
                        changedPrefixes.some((prefix) => dependencyKey.startsWith(prefix))
                    ))
                    : claim.dependencyKeys.some((dependencyKey) => {
                        const colon = dependencyKey.indexOf(':');
                        return colon > 0 && input.changedFiles.has(dependencyKey.slice(0, colon));
                    });
                if (matched) {
                    affectedFiles.add(claim.sourceFile);
                }
            }
        }
    }

    for (const file of input.registry.manifest.files) {
        if (affectedFiles.has(file.path)) continue;
        const evidence = getEvidence(input.analysisByFile, file.path);
        if (!evidence) continue;
        // CBM resolves within one language. An unrelated namesake must not
        // rebuild an untouched owner without its provider's evidence.
        if (evidence.callSites.some(({ calleeName }) => {
            const languages = changedTargetNames.get(calleeName);
            return languages && (languages.has(file.language) || strategies.strategyForLanguage(file.language) !== 'cbm_semantic');
        })) {
            affectedFiles.add(file.path);
            continue;
        }
        const previousFile = previousFilesByPath.get(file.path);
        const language = previousFile?.language ?? file.language;
        const resolutionChanged = evidence.moduleBindings.some((binding) => {
            if ((binding.kind !== 'import' && binding.kind !== 'reexport') || !binding.moduleSpecifier) {
                return false;
            }
            const previousTarget = resolveModulePathForDelta(
                file.path,
                binding.moduleSpecifier,
                input.previousRegistry,
                language,
                previousAvailableFiles,
            );
            const nextTarget = resolveModulePathForDelta(
                file.path,
                binding.moduleSpecifier,
                input.registry,
                file.language,
                availableFiles,
            );
            return previousTarget !== nextTarget
                || (previousTarget !== undefined && input.changedFiles.has(previousTarget))
                || (nextTarget !== undefined && input.changedFiles.has(nextTarget));
        });
        if (resolutionChanged) affectedFiles.add(file.path);
    }

    if (input.resolutionEvidenceByLanguage) {
        const entries = input.resolutionEvidenceByLanguage instanceof Map
            ? [...input.resolutionEvidenceByLanguage.entries()]
            : Object.entries(input.resolutionEvidenceByLanguage);
        for (const [lang, evidence] of entries) {
            if (evidence.affectedSourceFiles) {
                for (const file of evidence.affectedSourceFiles) affectedFiles.add(file);
                continue;
            }
            for (const file of input.registry.manifest.files) {
                if (file.language === lang) affectedFiles.add(file.path);
            }
        }
    }

    if (input.semanticEvidenceByLanguage) {
        const entries = input.semanticEvidenceByLanguage instanceof Map
            ? [...input.semanticEvidenceByLanguage.entries()]
            : Object.entries(input.semanticEvidenceByLanguage);
        for (const [lang, evidence] of entries) {
            if (evidence.affectedSourceFiles) {
                for (const file of evidence.affectedSourceFiles) affectedFiles.add(file);
                continue;
            }
            for (const file of input.registry.manifest.files) {
                if (file.language === lang) {
                    affectedFiles.add(file.path);
                }
            }
        }
    }

    const tsSemanticOwners = resolutionEvidence(input, 'typescript')?.affectedSourceFiles;
    const jsSemanticOwners = resolutionEvidence(input, 'javascript')?.affectedSourceFiles;
    const retained = input.existingRecords.filter((record) => {
        if (!affectedFiles.has(record.file)) return true;
        // A same-name edit can select an unchanged caller whose compiler
        // evidence was reused. Its package bindings are still authoritative.
        const prevLanguage = previousFilesByPath.get(record.file)?.language;
        const semanticOwners = prevLanguage === 'typescript'
            ? tsSemanticOwners
            : prevLanguage === 'javascript'
                ? jsSemanticOwners
                : undefined;
        if (!semanticOwners || semanticOwners.has(record.file) || input.changedFiles.has(record.file)
            || (record.type !== 'IMPORTS' && record.type !== 'EXPORTS')
            || !record.targetInstanceId || !input.registry.symbolsByInstanceId.has(record.targetInstanceId)) return false;
        return getEvidence(input.analysisByFile, record.file)?.moduleBindings.some(binding =>
            binding.moduleSpecifier && !binding.moduleSpecifier.startsWith('.')
            && binding.span.startByte === record.span?.startByte && binding.span.endByte === record.span.endByte) ?? false;
    });
    // Snapshot the persisted form before rebuilding replaces claims on affected owners.
    const existingEvidenceByFile = new Map<string, string>();
    for (const file of affectedFiles) {
        if (!input.changedFiles.has(file)) {
            existingEvidenceByFile.set(file, relationshipJson(serializeRelationshipAnalysisEvidenceForShard(
                file,
                getEvidence(input.previousAnalysisByFile, file),
            )));
        }
    }
    const rebuilt = yield* buildRelationshipsForRegistryWork({
        registry: input.registry,
        analysisByFile: input.analysisByFile,
        sourceFiles: affectedFiles,
        mode: input.mode,
        strategyRegistry: input.strategyRegistry,
        semanticRegistry: input.semanticRegistry,
        semanticEvidenceByLanguage: input.semanticEvidenceByLanguage,
        resolutionEvidenceByLanguage: input.resolutionEvidenceByLanguage,
    });

    const recordsByKey = new Map<string, RelationshipRecord>();
    for (const record of [...retained, ...rebuilt]) {
        recordsByKey.set(relationshipKey(record), record);
    }
    const records = [...recordsByKey.values()].sort(compareRelationshipRecords);
    const unchangedAffectedFiles = new Set<string>();
    for (const file of affectedFiles) {
        if (!input.changedFiles.has(file)) unchangedAffectedFiles.add(file);
    }
    const finalRecordsByFile = unchangedAffectedFiles.size > 0
        ? relationshipRecordsJsonByFile(records, unchangedAffectedFiles)
        : new Map<string, string>();
    const existingRecordsByFile = unchangedAffectedFiles.size > 0
        ? relationshipRecordsJsonByFile(input.existingRecords, unchangedAffectedFiles)
        : new Map<string, string>();
    // A relationship shard is a function of its file path, file hash, records, and analysis evidence.
    // Outside changedFiles, the hash stays unchanged. Records are compared with the stored shard (existingRecords),
    // and evidence with the stored evidence (previousAnalysisByFile), so only an identical shard is linked.
    // Any difference, including order or representation, requires a rewrite. Without previousAnalysisByFile,
    // every affected unchanged file with evidence is rewritten.
    const filesToRewrite = [...affectedFiles].filter((file) => (
        input.changedFiles.has(file)
        || (finalRecordsByFile.get(file) ?? '[]') !== (existingRecordsByFile.get(file) ?? '[]')
        || relationshipJson(serializeRelationshipAnalysisEvidenceForShard(file, getEvidence(input.analysisByFile, file))) !== existingEvidenceByFile.get(file)
    )).sort(compareStrings);
    return {
        records,
        affectedFiles: [...affectedFiles].sort(compareStrings),
        filesToRewrite,
    };
}
