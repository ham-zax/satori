import type { RelationshipAnalysisEvidence } from './builder';
import type { RelationshipRecord } from '../symbols/contracts';
import type {
    PythonFlowFact,
    SourceSpan,
} from '../language-analysis';
import type {
    ResolutionCallObservation,
    ResolutionClaim,
    ResolutionProofStep,
} from './resolution';

export function compareStrings(a: string, b: string): number {
    return a < b ? -1 : a > b ? 1 : 0;
}

// Deterministic relationship record ordering
export function compareRelationshipRecords(a: RelationshipRecord, b: RelationshipRecord): number {
    if (a.file !== b.file) return compareStrings(a.file, b.file);
    if (a.type !== b.type) return compareStrings(a.type, b.type);
    if (a.sourceKey !== b.sourceKey) return compareStrings(a.sourceKey, b.sourceKey);
    const aTarget = a.targetKey || a.targetInstanceId || a.targetPath || '';
    const bTarget = b.targetKey || b.targetInstanceId || b.targetPath || '';
    if (aTarget !== bTarget) return compareStrings(aTarget, bTarget);
    const aLine = a.span?.startLine ?? 0;
    const bLine = b.span?.startLine ?? 0;
    if (aLine !== bLine) return aLine - bLine;
    return compareStrings(a.sourceInstanceId || '', b.sourceInstanceId || '');
}

function canonicalizeSourceSpan(span: SourceSpan): SourceSpan {
    return { ...span };
}

function canonicalizePythonFlowFact(fact: PythonFlowFact): PythonFlowFact {
    if (fact.kind === 'assignment_origin') {
        return {
            kind: fact.kind,
            targetText: fact.targetText,
            valueText: fact.valueText,
            valueKind: fact.valueKind,
            ...(fact.constructorTypeName === undefined ? {} : { constructorTypeName: fact.constructorTypeName }),
            ...(fact.calleeName === undefined ? {} : { calleeName: fact.calleeName }),
            ...(fact.globalRebind === undefined ? {} : { globalRebind: fact.globalRebind }),
            span: canonicalizeSourceSpan(fact.span),
            contextSpan: canonicalizeSourceSpan(fact.contextSpan),
        };
    }
    if (fact.kind === 'call_argument') {
        return {
            kind: fact.kind,
            calleeText: fact.calleeText,
            ...(fact.argumentName === undefined ? {} : { argumentName: fact.argumentName }),
            ...(fact.argumentIndex === undefined ? {} : { argumentIndex: fact.argumentIndex }),
            valueText: fact.valueText,
            span: canonicalizeSourceSpan(fact.span),
            contextSpan: canonicalizeSourceSpan(fact.contextSpan),
        };
    }
    if (fact.kind === 'callable_signature') {
        return {
            kind: fact.kind,
            callableName: fact.callableName,
            parameterNames: [...fact.parameterNames],
            positionalExact: fact.positionalExact,
            decorated: fact.decorated,
            ...(fact.overload === undefined ? {} : { overload: fact.overload }),
            span: canonicalizeSourceSpan(fact.span),
            contextSpan: canonicalizeSourceSpan(fact.contextSpan),
        };
    }
    return {
        kind: fact.kind,
        className: fact.className,
        baseNames: [...fact.baseNames],
        span: canonicalizeSourceSpan(fact.span),
        contextSpan: canonicalizeSourceSpan(fact.contextSpan),
    };
}

function compareResolutionClaims(left: ResolutionClaim, right: ResolutionClaim): number {
    if (left.sourceFile !== right.sourceFile) return compareStrings(left.sourceFile, right.sourceFile);
    if (left.callSpan.startByte !== right.callSpan.startByte) return left.callSpan.startByte - right.callSpan.startByte;
    if (left.callSpan.endByte !== right.callSpan.endByte) return left.callSpan.endByte - right.callSpan.endByte;
    if (left.decision !== right.decision) return compareStrings(left.decision, right.decision);
    return compareStrings(left.targetSymbol ?? '', right.targetSymbol ?? '');
}

function canonicalizeResolutionProofStep(step: ResolutionProofStep): ResolutionProofStep {
    return {
        kind: step.kind,
        subject: step.subject,
        ...(step.detail === undefined ? {} : { detail: step.detail }),
        ...(step.span === undefined ? {} : { span: canonicalizeSourceSpan(step.span) }),
        ...(step.hop === undefined ? {} : { hop: step.hop }),
    };
}

function canonicalizeResolutionCallObservation(
    observation: ResolutionCallObservation,
): ResolutionCallObservation {
    return {
        kind: 'call',
        calleeName: observation.calleeName,
        calleeText: observation.calleeText,
        ...(observation.receiverText === undefined ? {} : { receiverText: observation.receiverText }),
        ...(observation.receiverType === undefined ? {} : { receiverType: observation.receiverType }),
        construct: observation.construct,
        candidates: [...observation.candidates]
            .map((candidate) => ({
                file: candidate.file,
                span: canonicalizeSourceSpan(candidate.span),
                name: candidate.name,
                ...(candidate.qualifiedName === undefined ? {} : { qualifiedName: candidate.qualifiedName }),
                ...(candidate.symbolInstanceId === undefined ? {} : { symbolInstanceId: candidate.symbolInstanceId }),
            }))
            .sort((left, right) => (
                compareStrings(left.file, right.file)
                || left.span.startByte - right.span.startByte
                || left.span.endByte - right.span.endByte
                || compareStrings(left.name, right.name)
                || compareStrings(left.symbolInstanceId ?? '', right.symbolInstanceId ?? '')
            )),
    };
}

function canonicalizeResolutionClaim(claim: ResolutionClaim): ResolutionClaim {
    return {
        providerId: claim.providerId,
        providerVersion: claim.providerVersion,
        environmentConfigId: claim.environmentConfigId,
        sourceFile: claim.sourceFile,
        ...(claim.sourceInstanceId === undefined ? {} : { sourceInstanceId: claim.sourceInstanceId }),
        ...(claim.targetInstanceId === undefined ? {} : { targetInstanceId: claim.targetInstanceId }),
        ...(claim.targetSymbol === undefined ? {} : { targetSymbol: claim.targetSymbol }),
        callSpan: canonicalizeSourceSpan(claim.callSpan),
        observation: canonicalizeResolutionCallObservation(claim.observation),
        decision: claim.decision,
        relationshipType: claim.relationshipType,
        resolutionAuthority: claim.resolutionAuthority,
        proofSteps: claim.proofSteps.map((step) => canonicalizeResolutionProofStep(step)),
        dependencyKeys: [...claim.dependencyKeys].sort(compareStrings),
        flowHops: claim.flowHops,
    };
}

export function canonicalizeRelationshipAnalysisEvidence(
    evidence: RelationshipAnalysisEvidence | undefined,
): RelationshipAnalysisEvidence | undefined {
    if (!evidence) return undefined;
    return {
        moduleBindings: [...evidence.moduleBindings],
        callSites: [...evidence.callSites],
        receiverTypeBindings: [...(evidence.receiverTypeBindings ?? [])],
        ...(evidence.pythonFlowFacts && evidence.pythonFlowFacts.length > 0
            ? { pythonFlowFacts: evidence.pythonFlowFacts.map((fact) => canonicalizePythonFlowFact(fact)) }
            : {}),
        ...(evidence.resolutionClaims === undefined
            ? {}
            : {
                resolutionClaims: [...evidence.resolutionClaims]
                    .sort(compareResolutionClaims)
                    .map((claim) => canonicalizeResolutionClaim(claim)),
            }),
    };
}
