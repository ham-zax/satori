import { isRepositoryRelativePath } from '../paths/repository-path';
import {
    RESOLUTION_CALL_CONSTRUCTS,
    isResolutionAuthority,
    resolutionAuthorityForProof,
    type ResolutionCallObservation,
    type ResolutionClaim,
    type ResolutionProofStep,
} from './resolution';

const RESOLUTION_DECISIONS = new Set(['resolved', 'unresolved', 'ambiguous']);
const RESOLUTION_PROOF_STEP_KINDS = new Set([
    'call_site',
    'containing_caller',
    'absolute_import',
    'relative_import',
    'alias_binding',
    'optional_receiver',
    'interface_contract',
    'branch_origin',
    'same_file_definition',
    'constructor_origin',
    'parameter_annotation',
    'package_binding',
    'receiver_type_binding',
    'exact_target_definition',
    'allocation_origin',
    'assignment_origin',
    'field_origin',
    'callback_origin',
    'class_inheritance',
    'flow_hop',
    'candidate_set',
    'ambiguity',
    'unresolved_dependency',
]);
const RESOLUTION_CALL_CONSTRUCT_SET = new Set<string>(RESOLUTION_CALL_CONSTRUCTS);
const ORIGIN_FLOW_PROOF_KINDS = new Set([
    'assignment_origin',
    'flow_hop',
    'callback_origin',
    'allocation_origin',
    'field_origin',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const OBSERVATION_KEYS = new Set([
    'kind',
    'calleeName',
    'calleeText',
    'receiverText',
    'receiverType',
    'construct',
    'candidates',
]);
const CANDIDATE_KEYS = new Set(['file', 'span', 'name', 'qualifiedName', 'symbolInstanceId']);
const PROOF_STEP_KEYS = new Set(['kind', 'subject', 'detail', 'span', 'hop']);
const CLAIM_KEYS = new Set([
    'providerId',
    'providerVersion',
    'environmentConfigId',
    'sourceFile',
    'sourceInstanceId',
    'targetInstanceId',
    'targetSymbol',
    'callSpan',
    'observation',
    'decision',
    'relationshipType',
    'resolutionAuthority',
    'proofSteps',
    'dependencyKeys',
    'flowHops',
]);

function hasOnlyKeys(value: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
    for (const key in value) {
        if (Object.prototype.hasOwnProperty.call(value, key) && !allowed.has(key)) {
            return false;
        }
    }
    return true;
}

function isNonEmptyString(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0;
}

function isOptionalNonEmptyString(value: unknown): boolean {
    return value === undefined || isNonEmptyString(value);
}

function isNonNegativeInteger(value: unknown): value is number {
    return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isPositiveInteger(value: unknown): value is number {
    return typeof value === 'number' && Number.isInteger(value) && value >= 1;
}

function isSourceSpan(value: unknown): boolean {
    if (!isRecord(value)
        || !isPositiveInteger(value.startLine)
        || !isPositiveInteger(value.endLine)
        || value.endLine < value.startLine
        || !isNonNegativeInteger(value.startByte)
        || !isNonNegativeInteger(value.endByte)
        || !isNonNegativeInteger(value.startColumn)
        || !isNonNegativeInteger(value.endColumn)) {
        return false;
    }
    return value.endByte >= value.startByte
        && (value.startLine !== value.endLine || value.endColumn >= value.startColumn);
}

export function isResolutionCallObservation(value: unknown): value is ResolutionCallObservation {
    if (!isRecord(value)
        || !hasOnlyKeys(value, OBSERVATION_KEYS)
        || value.kind !== 'call'
        || !isNonEmptyString(value.calleeName)
        || !isNonEmptyString(value.calleeText)
        || !isOptionalNonEmptyString(value.receiverText)
        || !isOptionalNonEmptyString(value.receiverType)
        || typeof value.construct !== 'string'
        || !RESOLUTION_CALL_CONSTRUCT_SET.has(value.construct)
        || !Array.isArray(value.candidates)) {
        return false;
    }
    return value.candidates.every((candidate) => (
        isRecord(candidate)
        && hasOnlyKeys(candidate, CANDIDATE_KEYS)
        && isRepositoryRelativePath(candidate.file)
        && isSourceSpan(candidate.span)
        && isNonEmptyString(candidate.name)
        && isOptionalNonEmptyString(candidate.qualifiedName)
        && isOptionalNonEmptyString(candidate.symbolInstanceId)
    ));
}

export function isResolutionProofStep(value: unknown): value is ResolutionProofStep {
    if (!isRecord(value)
        || !hasOnlyKeys(value, PROOF_STEP_KEYS)
        || typeof value.kind !== 'string'
        || !RESOLUTION_PROOF_STEP_KINDS.has(value.kind)
        || !isNonEmptyString(value.subject)
        || !isOptionalNonEmptyString(value.detail)
        || (value.span !== undefined && !isSourceSpan(value.span))
        || (value.hop !== undefined && !isNonNegativeInteger(value.hop))) {
        return false;
    }
    return true;
}

export function isCanonicalResolutionClaim(value: unknown): value is ResolutionClaim {
    if (!isRecord(value)
        || !hasOnlyKeys(value, CLAIM_KEYS)
        || !isNonEmptyString(value.providerId)
        || !isNonEmptyString(value.providerVersion)
        || !isNonEmptyString(value.environmentConfigId)
        || !isRepositoryRelativePath(value.sourceFile)
        || !isOptionalNonEmptyString(value.sourceInstanceId)
        || !isOptionalNonEmptyString(value.targetInstanceId)
        || !isOptionalNonEmptyString(value.targetSymbol)
        || !isSourceSpan(value.callSpan)
        || !isResolutionCallObservation(value.observation)
        || typeof value.decision !== 'string'
        || !RESOLUTION_DECISIONS.has(value.decision)
        || (value.relationshipType !== 'CALLS' && value.relationshipType !== 'REFERENCES')
        || !isResolutionAuthority(value.resolutionAuthority)
        || !Array.isArray(value.proofSteps)
        || value.proofSteps.length === 0
        || !value.proofSteps.every(isResolutionProofStep)
        || !Array.isArray(value.dependencyKeys)
        || !value.dependencyKeys.every(isNonEmptyString)
        || !isNonNegativeInteger(value.flowHops)) {
        return false;
    }

    if (value.decision === 'resolved') {
        if (
            !isNonEmptyString(value.targetInstanceId)
            || !isNonEmptyString(value.targetSymbol)
            || (value.resolutionAuthority !== 'direct_binding' && value.resolutionAuthority !== 'origin_flow')
        ) {
            return false;
        }
        if (
            value.relationshipType === 'CALLS'
                ? !isNonEmptyString(value.sourceInstanceId)
                : value.observation.construct !== 'jsx_component' && value.sourceInstanceId !== undefined
        ) {
            return false;
        }

        const derivedAuthority = resolutionAuthorityForProof({
            decision: value.decision,
            proofSteps: value.proofSteps,
            flowHops: value.flowHops,
        });
        if (derivedAuthority !== value.resolutionAuthority) return false;

        if (
            value.resolutionAuthority === 'origin_flow'
            && !value.proofSteps.some((step) => ORIGIN_FLOW_PROOF_KINDS.has(step.kind))
        ) {
            return false;
        }
        return true;
    }

    return value.relationshipType === 'REFERENCES'
        && value.dependencyKeys.length > 0
        && value.targetInstanceId === undefined
        && value.targetSymbol === undefined
        && (value.resolutionAuthority === 'ambiguous'
            || value.resolutionAuthority === 'unresolved'
            || value.resolutionAuthority === 'unsupported'
            || value.resolutionAuthority === 'heuristic_reference');
}
