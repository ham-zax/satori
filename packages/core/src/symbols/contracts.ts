import type { StructuralStatus, StructuralReason } from '../language-analysis/types';
import { isRepositoryRelativePath } from '../paths/repository-path';
import type { ResolutionAuthority } from '../relationships/resolution';
import type { RepositoryVocabularyEvidence } from '../vocabulary/contracts';
import {
    SEMANTIC_PROVIDER_COVERAGE_STATUSES,
    type SemanticProviderCoverage,
} from '../semantic/contracts';

export { isRepositoryRelativePath } from '../paths/repository-path';

export const SYMBOL_REGISTRY_SCHEMA_VERSION = 'symbol_registry_v3';
export const RELATIONSHIP_MANIFEST_SCHEMA_VERSION = 'relationship_v5';
export const RELATIONSHIP_FILE_CONTRIBUTION_SCHEMA_VERSION = 'relationship_file_contribution_v5';

export const SYMBOL_KINDS = [
    'file',
    'module',
    'namespace',
    'class',
    'interface',
    'type',
    'enum',
    'trait',
    'macro',
    'function',
    'method',
    'property',
    'component',
    'hook',
    'config',
    'test',
] as const;

export type SymbolKind = typeof SYMBOL_KINDS[number];

const SYMBOL_KIND_SET = new Set<string>(SYMBOL_KINDS);

export function isSymbolKind(value: unknown): value is SymbolKind {
    return typeof value === 'string' && SYMBOL_KIND_SET.has(value);
}

export function isCallableSymbolKind(kind: SymbolKind): boolean {
    return kind === 'function'
        || kind === 'method'
        || kind === 'component'
        || kind === 'hook'
        || kind === 'test';
}

export type RepositoryOntologyTag =
    | 'API'
    | 'CONTROLLER'
    | 'SERVICE'
    | 'MODEL'
    | 'SCHEMA'
    | 'CONFIG'
    | 'MIGRATION'
    | 'TEST'
    | 'GENERATED'
    | 'HOOK'
    | 'COMPONENT'
    | 'UTILITY';

export interface SymbolSpan {
    startLine: number;
    endLine: number;
    startByte?: number;
    endByte?: number;
    startColumn?: number;
    endColumn?: number;
}

export interface SymbolRecord {
    symbolKey: string;
    symbolInstanceId: string;
    language: string;
    kind: SymbolKind;
    name: string;
    qualifiedName: string;
    label: string;
    file: string;
    span: SymbolSpan;
    parentKey?: string;
    parentQualifiedNamePath: string[];
    exported?: boolean;
    fileHash: string;
    extractorVersion: string;
    ontologyTags?: RepositoryOntologyTag[];
    vocabulary?: RepositoryVocabularyEvidence;
}

export const STRUCTURAL_DEFINITION_STATUSES = [
    'definitions_present',
    'definition_free',
    'structural_unavailable',
] as const;

export type StructuralDefinitionStatus = typeof STRUCTURAL_DEFINITION_STATUSES[number];

const STRUCTURAL_DEFINITION_STATUS_SET = new Set<string>(STRUCTURAL_DEFINITION_STATUSES);

export function isStructuralDefinitionStatus(value: unknown): value is StructuralDefinitionStatus {
    return typeof value === 'string' && STRUCTURAL_DEFINITION_STATUS_SET.has(value);
}

/** True only when the file carries a well-formed nonFileSymbolCount. */
export function hasValidNonFileSymbolCount(
    file: Pick<SymbolRegistryManifestFile, 'symbolCount' | 'nonFileSymbolCount'>,
): boolean {
    return file.nonFileSymbolCount !== undefined
        && Number.isSafeInteger(file.nonFileSymbolCount)
        && file.nonFileSymbolCount >= 0
        && file.nonFileSymbolCount <= file.symbolCount;
}

/**
 * True when every manifest file carries a valid nonFileSymbolCount, so
 * symbol-quality and language-capability evidence can be derived from the
 * manifest alone. Vacuously true for an empty file list.
 */
export function manifestFilesHaveNonFileSymbolCounts(
    files: readonly Pick<SymbolRegistryManifestFile, 'symbolCount' | 'nonFileSymbolCount'>[],
): boolean {
    return files.every(hasValidNonFileSymbolCount);
}

/** Validates optional published parser evidence without inventing legacy outcomes. */
export function isPublishedStructuralOutcome(file: Record<string, unknown>): boolean {
    if (file.structuralStatus === undefined) return file.structuralReason === undefined;
    if (file.structuralStatus === 'complete') return file.structuralReason === undefined;
    if (file.structuralStatus === 'unsupported') return file.structuralReason === 'unsupported_language';
    return file.structuralStatus === 'recovered'
        && ['syntax_error', 'parser_unavailable', 'analysis_failure'].includes(String(file.structuralReason));
}

export interface SymbolRegistryManifestFile {
    path: string;
    hash: string;
    language: string;
    symbolCount: number;
    /**
     * Symbols in this file whose kind is not 'file'. Present on publications
     * written after this field was introduced; absent (undefined) on legacy
     * publications, which must fall back to counting registry symbols.
     */
    readonly nonFileSymbolCount?: number;
    definitionStatus: StructuralDefinitionStatus;
    /** Absent in older Publications; absence does not establish parser quality. */
    structuralStatus?: StructuralStatus;
    structuralReason?: StructuralReason;
}

export interface SymbolRegistryManifest {
    schemaVersion: typeof SYMBOL_REGISTRY_SCHEMA_VERSION;
    normalizedRootPath: string;
    rootFingerprint: string;
    repoIdentity?: string;
    indexPolicyHash: string;
    languageRouterVersion: string;
    extractorVersion: string;
    relationshipVersion: string;
    builtAt: string;
    files: SymbolRegistryManifestFile[];
}

export type RelationshipType =
    | 'CALLS'
    | 'IMPORTS'
    | 'EXPORTS'
    | 'EXTENDS'
    | 'IMPLEMENTS'
    | 'REFERENCES'
    | 'TESTS'
    | 'GENERATES'
    | 'CONFIGURES';

export interface RelationshipRecord {
    args?: readonly string[];
    strategy?: 'rule' | 'heuristic';
    sourceKey: string;
    sourceInstanceId?: string;
    targetKey?: string;
    targetInstanceId?: string;
    targetPath?: string;
    type: RelationshipType;
    file: string;
    span?: SymbolSpan;
    confidence: 'high' | 'medium' | 'low';
    /** Present on proof-backed CALLS records. */
    resolutionAuthority?: ResolutionAuthority;
}

export interface RelationshipManifest {
    schemaVersion: typeof RELATIONSHIP_MANIFEST_SCHEMA_VERSION;
    fileContributionSchemaVersion?: typeof RELATIONSHIP_FILE_CONTRIBUTION_SCHEMA_VERSION;
    symbolRegistryManifestHash: string;
    relationshipVersion: string;
    builtAt: string;
    providerCoverage: SemanticProviderCoverage[];
    files: RelationshipManifestFile[];
}

export interface RelationshipManifestFile {
    path: string;
    hash: string;
    shardPath: string;
    relationshipCount: number;
    analysisEvidencePresent: boolean;
    shardBytes?: number;
    shardSha256?: string;
}

export function canonicalizeSymbolSpanForHash(span: SymbolSpan): string {
    const canonical: Record<string, number> = {
        startLine: span.startLine,
        endLine: span.endLine,
    };
    if (span.startByte !== undefined) {
        canonical.startByte = span.startByte;
    }
    if (span.endByte !== undefined) {
        canonical.endByte = span.endByte;
    }
    if (span.startColumn !== undefined) {
        canonical.startColumn = span.startColumn;
    }
    if (span.endColumn !== undefined) {
        canonical.endColumn = span.endColumn;
    }
    return JSON.stringify(canonical);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0;
}

function isNonNegativeInteger(value: unknown): value is number {
    return Number.isSafeInteger(value) && Number(value) >= 0;
}

function isSha256Hex(value: unknown): value is string {
    return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

export function isSymbolRegistryManifest(value: unknown): value is SymbolRegistryManifest {
    if (!isRecord(value)) {
        return false;
    }
    if (value.schemaVersion !== SYMBOL_REGISTRY_SCHEMA_VERSION) {
        return false;
    }
    for (const field of [
        'normalizedRootPath',
        'rootFingerprint',
        'indexPolicyHash',
        'languageRouterVersion',
        'extractorVersion',
        'relationshipVersion',
        'builtAt',
    ]) {
        if (!isNonEmptyString(value[field])) {
            return false;
        }
    }
    if (value.repoIdentity !== undefined && typeof value.repoIdentity !== 'string') {
        return false;
    }
    if (!Array.isArray(value.files)) {
        return false;
    }
    const seenPaths = new Set<string>();
    return value.files.every((file) => (
        isRecord(file)
        && isRepositoryRelativePath(file.path)
        && isNonEmptyString(file.hash)
        && isNonEmptyString(file.language)
        && isNonNegativeInteger(file.symbolCount)
        && (file.nonFileSymbolCount === undefined
            || (isNonNegativeInteger(file.nonFileSymbolCount)
                && file.nonFileSymbolCount <= Number(file.symbolCount)))
        && isStructuralDefinitionStatus(file.definitionStatus)
        && isPublishedStructuralOutcome(file)
        && !seenPaths.has(file.path)
        && Boolean(seenPaths.add(file.path))
    ));
}

function isSemanticProviderCoverage(value: unknown): value is SemanticProviderCoverage {
    if (!isRecord(value)
        || !isNonEmptyString(value.language)
        || !isNonEmptyString(value.providerId)
        || !isNonEmptyString(value.providerVersion)
        || !SEMANTIC_PROVIDER_COVERAGE_STATUSES.includes(value.status as never)
        || !isNonNegativeInteger(value.sourceFileCount)
        || !isNonNegativeInteger(value.analyzedSourceFileCount)
        || Number(value.analyzedSourceFileCount) > Number(value.sourceFileCount)) {
        return false;
    }
    if (value.environmentConfigId !== undefined && !isNonEmptyString(value.environmentConfigId)) {
        return false;
    }
    if (value.failureReason !== undefined
        && value.failureReason !== 'provider_failure'
        && value.failureReason !== 'resource_limit') {
        return false;
    }
    if (value.failureMessage !== undefined
        && (!isNonEmptyString(value.failureMessage) || value.failureMessage.length > 1024)) {
        return false;
    }
    if (value.skippedFiles !== undefined && (
        !Array.isArray(value.skippedFiles)
        || !value.skippedFiles.every((file) => (
            isRecord(file)
            && isRepositoryRelativePath(file.path)
            && (file.reason === 'source_too_large' || file.reason === 'unmodeled_source')
            && isNonNegativeInteger(file.bytes)
        ))
    )) {
        return false;
    }
    if (value.partialFiles !== undefined && (
        !Array.isArray(value.partialFiles)
        || !value.partialFiles.every((file) => (
            isRecord(file)
            && isRepositoryRelativePath(file.path)
            && file.reason === 'excluded_regions'
            && isNonNegativeInteger(file.bytes)
        ))
    )) {
        return false;
    }
    return true;
}

export function isRelationshipManifest(value: unknown): value is RelationshipManifest {
    if (!(isRecord(value)
        && value.schemaVersion === RELATIONSHIP_MANIFEST_SCHEMA_VERSION
        && value.fileContributionSchemaVersion === RELATIONSHIP_FILE_CONTRIBUTION_SCHEMA_VERSION
        && isNonEmptyString(value.symbolRegistryManifestHash)
        && isNonEmptyString(value.relationshipVersion)
        && isNonEmptyString(value.builtAt)
        && Array.isArray(value.providerCoverage)
        && value.providerCoverage.every(isSemanticProviderCoverage)
        && Array.isArray(value.files))) {
        return false;
    }
    const seenPaths = new Set<string>();
    const seenShards = new Set<string>();
    return value.files.every((file) => (
        isRecord(file)
        && isRepositoryRelativePath(file.path)
        && isNonEmptyString(file.hash)
        && isRepositoryRelativePath(file.shardPath)
        && file.shardPath.startsWith('relationships/by-file/')
        && isNonNegativeInteger(file.relationshipCount)
        && typeof file.analysisEvidencePresent === 'boolean'
        && (
            (file.shardBytes === undefined && file.shardSha256 === undefined)
            || (isNonNegativeInteger(file.shardBytes) && isSha256Hex(file.shardSha256))
        )
        && !seenPaths.has(file.path)
        && Boolean(seenPaths.add(file.path))
        && !seenShards.has(file.shardPath)
        && Boolean(seenShards.add(file.shardPath))
    ));
}
