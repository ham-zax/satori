import { isRepositoryRelativePath } from '../paths/repository-path';
import { isVocabularyEvidence } from '../vocabulary/contracts';
import type { PythonFlowFact } from '../language-analysis';
import type { RelationshipAnalysisEvidence } from '../relationships';
import {
    isResolutionAuthority,
    MAX_PYTHON_FLOW_HOPS,
    NATIVE_PYTHON_PROVIDER_ID,
    type ResolutionClaim,
} from '../relationships/resolution';
import {
    isCanonicalResolutionClaim,
} from '../relationships/resolution-claim-validation';
import { unpackCompactResolutionClaims } from '../relationships/claim-codec';
export {
    isResolutionProofStep,
} from '../relationships/resolution-claim-validation';
import {
    isStructuralDefinitionStatus,
    isSymbolKind,
} from './contracts';
import type {
    RelationshipRecord,
    SymbolRecord,
    SymbolRegistryManifestFile,
} from './contracts';

export const SYMBOL_INDEX_SCHEMA_VERSION = 'symbol_index_v4';

export interface SymbolIndexFileEntry {
    path: string;
    hash: string;
    language: string;
    symbolCount: number;
    definitionStatus: SymbolRegistryManifestFile['definitionStatus'];
    shardPath: string;
}

export interface SymbolIndexFile {
    schemaVersion: typeof SYMBOL_INDEX_SCHEMA_VERSION;
    manifestHash: string;
    files: SymbolIndexFileEntry[];
}

export function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0;
}

function isNonNegativeInteger(value: unknown): value is number {
    return Number.isInteger(value) && Number(value) >= 0;
}

function isPositiveInteger(value: unknown): value is number {
    return Number.isInteger(value) && Number(value) >= 1;
}

function isOptionalNonEmptyString(value: unknown): boolean {
    return value === undefined || isNonEmptyString(value);
}

function isSymbolSpan(value: unknown): boolean {
    if (!isRecord(value)) {
        return false;
    }
    if (!isPositiveInteger(value.startLine) || !isPositiveInteger(value.endLine)) {
        return false;
    }
    if (value.endLine < value.startLine) {
        return false;
    }
    const { startByte, endByte, startColumn, endColumn } = value;
    if (startByte !== undefined && !isNonNegativeInteger(startByte)) return false;
    if (endByte !== undefined && !isNonNegativeInteger(endByte)) return false;
    if (startColumn !== undefined && !isNonNegativeInteger(startColumn)) return false;
    if (endColumn !== undefined && !isNonNegativeInteger(endColumn)) return false;
    if (typeof startByte === 'number' && typeof endByte === 'number' && endByte < startByte) {
        return false;
    }
    if (
        value.startLine === value.endLine
        && typeof startColumn === 'number'
        && typeof endColumn === 'number'
        && endColumn < startColumn
    ) {
        return false;
    }
    return true;
}

export function isSymbolIndexFile(value: unknown): value is SymbolIndexFile {
    if (!isRecord(value)) {
        return false;
    }
    return value.schemaVersion === SYMBOL_INDEX_SCHEMA_VERSION
        && isNonEmptyString(value.manifestHash)
        && Array.isArray(value.files)
        && value.files.every((file) => (
            isRecord(file)
            && isRepositoryRelativePath(file.path)
            && isNonEmptyString(file.hash)
            && isNonEmptyString(file.language)
            && isNonNegativeInteger(file.symbolCount)
            && isStructuralDefinitionStatus(file.definitionStatus)
            && isRepositoryRelativePath(file.shardPath)
        ));
}

export function isSymbolRecord(value: unknown): value is SymbolRecord {
    if (!isRecord(value)) {
        return false;
    }
    if (
        !isNonEmptyString(value.symbolKey)
        || !isNonEmptyString(value.symbolInstanceId)
        || !isNonEmptyString(value.language)
        || !isNonEmptyString(value.name)
        || !isNonEmptyString(value.qualifiedName)
        || !isNonEmptyString(value.label)
        || !isNonEmptyString(value.file)
        || !isNonEmptyString(value.fileHash)
        || !isNonEmptyString(value.extractorVersion)
    ) {
        return false;
    }
    if (!isSymbolKind(value.kind)) {
        return false;
    }
    if (!isSymbolSpan(value.span)) {
        return false;
    }
    if (!isOptionalNonEmptyString(value.parentKey)) {
        return false;
    }
    if (!Array.isArray(value.parentQualifiedNamePath) || !value.parentQualifiedNamePath.every((item) => typeof item === 'string')) {
        return false;
    }
    if (value.exported !== undefined && typeof value.exported !== 'boolean') {
        return false;
    }
    if (value.ontologyTags !== undefined && (!Array.isArray(value.ontologyTags) || !value.ontologyTags.every(isNonEmptyString))) {
        return false;
    }
    if (value.vocabulary !== undefined && !isVocabularyEvidence(value.vocabulary)) return false;
    return true;
}

const VALID_RELATIONSHIP_TYPES = new Set([
    'CALLS',
    'IMPORTS',
    'EXPORTS',
    'EXTENDS',
    'IMPLEMENTS',
    'REFERENCES',
    'TESTS',
    'GENERATES',
    'CONFIGURES',
]);

export function isRelationshipRecord(value: unknown): value is RelationshipRecord {
    if (!isRecord(value)) {
        return false;
    }
    const hasTarget = isNonEmptyString(value.targetKey)
        || isNonEmptyString(value.targetInstanceId)
        || isNonEmptyString(value.targetPath);
    return isNonEmptyString(value.sourceKey)
        && hasTarget
        && isNonEmptyString(value.type)
        && VALID_RELATIONSHIP_TYPES.has(value.type)
        && isNonEmptyString(value.file)
        && isOptionalNonEmptyString(value.sourceInstanceId)
        && isOptionalNonEmptyString(value.targetKey)
        && isOptionalNonEmptyString(value.targetInstanceId)
        && isOptionalNonEmptyString(value.targetPath)
        && (value.span === undefined || isSymbolSpan(value.span))
        && (value.confidence === 'high' || value.confidence === 'medium' || value.confidence === 'low')
        && (value.args === undefined || (Array.isArray(value.args) && value.args.every(arg => typeof arg === 'string')))
        && (value.strategy === undefined || value.strategy === 'rule' || value.strategy === 'heuristic')
        && (value.resolutionAuthority === undefined || isResolutionAuthority(value.resolutionAuthority));
}

function isSourceSpan(value: unknown): boolean {
    if (!isSymbolSpan(value) || !isRecord(value)) return false;
    return isNonNegativeInteger(value.startByte)
        && isNonNegativeInteger(value.endByte)
        && isNonNegativeInteger(value.startColumn)
        && isNonNegativeInteger(value.endColumn);
}

const PYTHON_FLOW_VALUE_KINDS = new Set(['constructor', 'call', 'member', 'identifier', 'unknown']);
const ASSIGNMENT_ORIGIN_KEYS = new Set([
    'kind',
    'targetText',
    'valueText',
    'valueKind',
    'constructorTypeName',
    'calleeName',
    'globalRebind',
    'span',
    'contextSpan',
]);
const CALL_ARGUMENT_KEYS = new Set([
    'kind',
    'calleeText',
    'argumentName',
    'argumentIndex',
    'valueText',
    'span',
    'contextSpan',
]);
const CALLABLE_SIGNATURE_KEYS = new Set([
    'kind',
    'callableName',
    'parameterNames',
    'positionalExact',
    'decorated',
    'overload',
    'span',
    'contextSpan',
]);
const CLASS_BASES_KEYS = new Set(['kind', 'className', 'baseNames', 'span', 'contextSpan']);
const RELATIONSHIP_ANALYSIS_EVIDENCE_KEYS = new Set([
    'moduleBindings',
    'callSites',
    'receiverTypeBindings',
    'pythonFlowFacts',
    'resolutionClaims',
]);
const RELATIONSHIP_SHARD_ANALYSIS_EVIDENCE_KEYS = new Set([
    'moduleBindings',
    'callSites',
    'receiverTypeBindings',
    'pythonFlowFacts',
    'resolutionClaims',
    'resolutionClaimsTable',
]);

function hasOnlyKeys(value: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
    for (const key in value) {
        if (Object.prototype.hasOwnProperty.call(value, key) && !allowed.has(key)) {
            return false;
        }
    }
    return true;
}

export function isPythonFlowFact(value: unknown): value is PythonFlowFact {
    if (!isRecord(value) || typeof value.kind !== 'string') return false;
    if (value.kind === 'assignment_origin') {
        return hasOnlyKeys(value, ASSIGNMENT_ORIGIN_KEYS)
            && isNonEmptyString(value.targetText)
            && isNonEmptyString(value.valueText)
            && typeof value.valueKind === 'string'
            && PYTHON_FLOW_VALUE_KINDS.has(value.valueKind)
            && isOptionalNonEmptyString(value.constructorTypeName)
            && isOptionalNonEmptyString(value.calleeName)
            && (value.globalRebind === undefined || typeof value.globalRebind === 'boolean')
            && isSourceSpan(value.span)
            && isSourceSpan(value.contextSpan);
    }
    if (value.kind === 'call_argument') {
        return hasOnlyKeys(value, CALL_ARGUMENT_KEYS)
            && isNonEmptyString(value.calleeText)
            && isOptionalNonEmptyString(value.argumentName)
            && (value.argumentIndex === undefined || isNonNegativeInteger(value.argumentIndex))
            && isNonEmptyString(value.valueText)
            && isSourceSpan(value.span)
            && isSourceSpan(value.contextSpan);
    }
    if (value.kind === 'callable_signature') {
        return hasOnlyKeys(value, CALLABLE_SIGNATURE_KEYS)
            && isNonEmptyString(value.callableName)
            && Array.isArray(value.parameterNames)
            && value.parameterNames.every(isNonEmptyString)
            && typeof value.positionalExact === 'boolean'
            && typeof value.decorated === 'boolean'
            && (value.overload === undefined || typeof value.overload === 'boolean')
            && isSourceSpan(value.span)
            && isSourceSpan(value.contextSpan);
    }
    if (value.kind !== 'class_bases') return false;
    return hasOnlyKeys(value, CLASS_BASES_KEYS)
        && isNonEmptyString(value.className)
        && Array.isArray(value.baseNames)
        && value.baseNames.every(isNonEmptyString)
        && isSourceSpan(value.span)
        && isSourceSpan(value.contextSpan);
}

export function isResolutionClaim(value: unknown): value is ResolutionClaim {
    return isCanonicalResolutionClaim(value)
        && (value.providerId !== NATIVE_PYTHON_PROVIDER_ID || value.flowHops <= MAX_PYTHON_FLOW_HOPS);
}

function hasValidAnalysisEvidenceCore(value: Record<string, unknown>): boolean {
    if (
        !Array.isArray(value.moduleBindings)
        || !Array.isArray(value.callSites)
        || !Array.isArray(value.receiverTypeBindings)
    ) {
        return false;
    }
    const bindingsValid = value.moduleBindings.every((binding) => {
        if (!isRecord(binding)) return false;
        if (binding.kind !== 'import' && binding.kind !== 'reexport' && binding.kind !== 'export') return false;
        if (typeof binding.typeOnly !== 'boolean' || !isSourceSpan(binding.span)) return false;
        return isOptionalNonEmptyString(binding.moduleSpecifier)
            && isOptionalNonEmptyString(binding.importedName)
            && isOptionalNonEmptyString(binding.localName)
            && isOptionalNonEmptyString(binding.exportedName);
    });
    const callsValid = value.callSites.every((call) => (
        isRecord(call)
        && (call.args === undefined || (Array.isArray(call.args) && call.args.every(arg => typeof arg === 'string')))
        && (call.kind === 'direct' || call.kind === 'member' || call.kind === 'constructor')
        && isNonEmptyString(call.calleeName)
        && isSourceSpan(call.span)
    ));
    const receiverTypesValid = value.receiverTypeBindings.every((binding) => {
        if (
            !isRecord(binding)
            || !isNonEmptyString(binding.localName)
            || !isNonEmptyString(binding.typeName)
            || !isSourceSpan(binding.span)
        ) {
            return false;
        }
        if (binding.kind === 'local_constructor') {
            return Object.keys(binding).length === 5 && isSourceSpan(binding.statementBlockSpan);
        }
        return Object.keys(binding).length === 4
            && (
                binding.kind === 'parameter_annotation'
                || binding.kind === 'local_annotation'
                || binding.kind === 'self_field_constructor'
            );
    });
    const flowFactsValid = value.pythonFlowFacts === undefined
        || (Array.isArray(value.pythonFlowFacts) && value.pythonFlowFacts.every(isPythonFlowFact));
    return bindingsValid && callsValid && receiverTypesValid && flowFactsValid;
}

export function isRelationshipAnalysisEvidence(value: unknown): value is RelationshipAnalysisEvidence {
    if (
        !isRecord(value)
        || !hasOnlyKeys(value, RELATIONSHIP_ANALYSIS_EVIDENCE_KEYS)
        || !hasValidAnalysisEvidenceCore(value)
    ) {
        return false;
    }
    return value.resolutionClaims === undefined
        || (Array.isArray(value.resolutionClaims) && value.resolutionClaims.every(isResolutionClaim));
}

/**
 * Validates and decodes persisted relationship shard analysis evidence,
 * supporting both the legacy `resolutionClaims` array and the lossless compact
 * `resolutionClaimsTable` encoding (mutually exclusive).
 */
export function decodeRelationshipAnalysisEvidence(
    filePath: string,
    value: unknown,
): RelationshipAnalysisEvidence | undefined {
    if (
        !isRecord(value)
        || !hasOnlyKeys(value, RELATIONSHIP_SHARD_ANALYSIS_EVIDENCE_KEYS)
        || !hasValidAnalysisEvidenceCore(value)
    ) {
        return undefined;
    }
    const hasClaims = value.resolutionClaims !== undefined;
    const hasTable = value.resolutionClaimsTable !== undefined;
    if (hasClaims && hasTable) return undefined;
    if (hasTable) {
        const claims = unpackCompactResolutionClaims(filePath, value.resolutionClaimsTable);
        if (!claims) return undefined;
        return {
            moduleBindings: value.moduleBindings as RelationshipAnalysisEvidence['moduleBindings'],
            callSites: value.callSites as RelationshipAnalysisEvidence['callSites'],
            receiverTypeBindings: value.receiverTypeBindings as RelationshipAnalysisEvidence['receiverTypeBindings'],
            ...(value.pythonFlowFacts !== undefined
                ? { pythonFlowFacts: value.pythonFlowFacts as RelationshipAnalysisEvidence['pythonFlowFacts'] }
                : {}),
            resolutionClaims: claims,
        };
    }
    if (hasClaims) {
        if (!Array.isArray(value.resolutionClaims) || !value.resolutionClaims.every(isResolutionClaim)) {
            return undefined;
        }
    }
    return value as unknown as RelationshipAnalysisEvidence;
}
