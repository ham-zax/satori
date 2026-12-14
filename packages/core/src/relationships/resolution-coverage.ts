import type { SourceSpan } from '../language-analysis';
import type { RelationshipRecord } from '../symbols';
import {
    RESOLUTION_CALL_CONSTRUCTS,
    isProofBackedAuthoritativeCall,
    type ResolutionCallConstruct,
    type ResolutionClaim,
} from './resolution';

export type ResolutionConstructCoverageStatus = 'ready' | 'partial' | 'unsupported';

export interface ResolutionConstructCoverageGap {
    readonly file: string;
    readonly span: SourceSpan;
    readonly decision: ResolutionClaim['decision'];
    readonly resolutionAuthority: ResolutionClaim['resolutionAuthority'];
    readonly providerId: string;
    readonly providerVersion: string;
    readonly calleeName: string;
    readonly calleeText: string;
}

export interface ResolutionConstructCandidateConflict {
    readonly file: string;
    readonly span: SourceSpan;
    readonly providerId: string;
    readonly providerVersion: string;
    readonly candidateInstanceIds: readonly string[];
    /** Candidates without a symbolInstanceId; they cannot be compared with published targets. */
    readonly unidentifiedCandidateCount: number;
    readonly publishedTargetInstanceIds: readonly string[];
}

export interface ResolutionConstructCoverage {
    readonly construct: ResolutionCallConstruct;
    readonly status: ResolutionConstructCoverageStatus;
    readonly observedCount: number;
    readonly resolvedCount: number;
    readonly ambiguousCount: number;
    readonly unresolvedCount: number;
    /** Provider-resolved observations not represented by the supplied authoritative relationship context. */
    readonly withheldResolvedCount?: number;
    readonly unsupportedCount: number;
    readonly providers: readonly {
        readonly providerId: string;
        readonly providerVersion: string;
    }[];
    readonly gapCount: number;
    readonly gapSpans: readonly ResolutionConstructCoverageGap[];
    readonly gapsTruncated: boolean;
    /** A provider's observed candidate IDs omit an authoritative target at the same site. */
    readonly conflictingCandidateCount: number;
    readonly conflictingCandidates: readonly ResolutionConstructCandidateConflict[];
    readonly conflictingCandidatesTruncated: boolean;
}

function compareStrings(left: string, right: string): number {
    return left < right ? -1 : left > right ? 1 : 0;
}

function statusForCounts(input: {
    observedCount: number;
    resolvedCount: number;
    unsupportedCount: number;
}): ResolutionConstructCoverageStatus {
    const repositoryRelevantCount = input.observedCount - input.unsupportedCount;
    if (input.observedCount > 0 && repositoryRelevantCount === 0) return 'unsupported';
    if (repositoryRelevantCount > 0 && input.resolvedCount === repositoryRelevantCount) return 'ready';
    return 'partial';
}

function exactCallSiteKey(input: {
    file: string;
    sourceInstanceId?: string;
    span?: {
        startByte?: number;
        endByte?: number;
    };
}): string | undefined {
    if (
        !input.sourceInstanceId
        || input.span?.startByte === undefined
        || input.span?.endByte === undefined
    ) {
        return undefined;
    }
    return [input.file, input.sourceInstanceId, input.span.startByte, input.span.endByte].join('\0');
}

function authoritativeResolvedCallTargets(
    relationships: readonly RelationshipRecord[],
): ReadonlyMap<string, ReadonlySet<string>> {
    const resolved = new Map<string, Set<string>>();
    for (const relationship of relationships) {
        if (!isProofBackedAuthoritativeCall(relationship) || !relationship.targetInstanceId) continue;
        const key = exactCallSiteKey({
            file: relationship.file,
            sourceInstanceId: relationship.sourceInstanceId,
            span: relationship.span,
        });
        if (!key) continue;
        const targets = resolved.get(key) ?? new Set<string>();
        targets.add(relationship.targetInstanceId);
        resolved.set(key, targets);
    }
    return resolved;
}

/**
 * Summarize the semantic evidence that was actually observed in one validated
 * relationship Publication. This is deliberately evidence-derived: it does
 * not infer support from a static language capability table.
 */
export function summarizeResolutionConstructCoverage(
    claims: readonly ResolutionClaim[],
    options?: {
        readonly gapLimit?: number;
        readonly relationships?: readonly RelationshipRecord[];
    },
): ResolutionConstructCoverage[] {
    const gapLimit = Math.max(0, Math.floor(options?.gapLimit ?? 20));
    const resolvedCallTargets = authoritativeResolvedCallTargets(options?.relationships ?? []);
    const byConstruct = new Map<ResolutionCallConstruct, ResolutionClaim[]>();
    for (const claim of claims) {
        const group = byConstruct.get(claim.observation.construct) ?? [];
        group.push(claim);
        byConstruct.set(claim.observation.construct, group);
    }

    return RESOLUTION_CALL_CONSTRUCTS
        .flatMap((construct): ResolutionConstructCoverage[] => {
            const observed = byConstruct.get(construct);
            if (!observed || observed.length === 0) return [];

            const sorted = [...observed].sort((left, right) => (
                compareStrings(left.sourceFile, right.sourceFile)
                || left.callSpan.startByte - right.callSpan.startByte
                || left.callSpan.endByte - right.callSpan.endByte
                || compareStrings(left.providerId, right.providerId)
            ));
            const isResolvedForCoverage = (claim: ResolutionClaim): boolean => {
                // Resolved JSX component references intentionally stay REFERENCES
                // (never CALLS), so they are satisfied without an admitted CALLS edge.
                if (
                    claim.decision === 'resolved'
                    && claim.relationshipType === 'REFERENCES'
                    && claim.observation.construct === 'jsx_component'
                ) {
                    return true;
                }
                const key = exactCallSiteKey({
                    file: claim.sourceFile,
                    sourceInstanceId: claim.sourceInstanceId,
                    span: claim.callSpan,
                });
                const publishedTargets = key ? resolvedCallTargets.get(key) : undefined;
                if (publishedTargets) {
                    // Non-resolved observations retain exact-site coverage when the supplied
                    // authoritative relationship context represents that site. A resolved
                    // observation counts only when that context represents its exact target.
                    if (claim.decision !== 'resolved') return true;
                    return Boolean(
                        claim.targetInstanceId
                        && publishedTargets.has(claim.targetInstanceId)
                    );
                }
                // Callers supplying authoritative relationship context report only what that
                // context represents. Standalone callers retain the claim-local fallback.
                if (options?.relationships !== undefined) return false;
                return claim.decision === 'resolved';
            };
            const resolvedCount = sorted.filter(isResolvedForCoverage).length;
            const ambiguousCount = sorted.filter((claim) => (
                !isResolvedForCoverage(claim) && claim.decision === 'ambiguous'
            )).length;
            const unsupportedCount = sorted.filter((claim) => (
                !isResolvedForCoverage(claim) && claim.resolutionAuthority === 'unsupported'
            )).length;
            const unresolvedCount = sorted.filter((claim) => (
                !isResolvedForCoverage(claim)
                && claim.decision === 'unresolved'
                && claim.resolutionAuthority !== 'unsupported'
            )).length;
            const withheldResolvedCount = sorted.filter((claim) => (
                !isResolvedForCoverage(claim) && claim.decision === 'resolved'
            )).length;
            const gaps = sorted.filter((claim) => (
                !isResolvedForCoverage(claim) && claim.resolutionAuthority !== 'unsupported'
            ));
            const conflicts = sorted.flatMap((claim): ResolutionConstructCandidateConflict[] => {
                if (claim.decision === 'resolved'
                    || claim.resolutionAuthority === 'unsupported') return [];
                const candidateIds = [...new Set(claim.observation.candidates
                    .map((candidate) => candidate.symbolInstanceId)
                    .filter((id): id is string => id !== undefined))].sort(compareStrings);
                if (candidateIds.length === 0) return [];
                const unidentifiedCandidateCount = claim.observation.candidates
                    .filter((candidate) => !candidate.symbolInstanceId).length;
                const key = exactCallSiteKey({
                    file: claim.sourceFile,
                    sourceInstanceId: claim.sourceInstanceId,
                    span: claim.callSpan,
                });
                const publishedTargets = key ? resolvedCallTargets.get(key) : undefined;
                if (!publishedTargets) return [];
                const unmatchedTargets = [...publishedTargets]
                    .filter((target) => !candidateIds.includes(target))
                    .sort(compareStrings);
                if (unmatchedTargets.length === 0) return [];
                return [{
                    file: claim.sourceFile,
                    span: { ...claim.callSpan },
                    providerId: claim.providerId,
                    providerVersion: claim.providerVersion,
                    candidateInstanceIds: candidateIds,
                    unidentifiedCandidateCount,
                    publishedTargetInstanceIds: unmatchedTargets,
                }];
            });
            const providers = [...new Map(sorted.map((claim) => [
                `${claim.providerId}\0${claim.providerVersion}`,
                { providerId: claim.providerId, providerVersion: claim.providerVersion },
            ])).values()].sort((left, right) => (
                compareStrings(left.providerId, right.providerId)
                || compareStrings(left.providerVersion, right.providerVersion)
            ));

            return [{
                construct,
                status: statusForCounts({
                    observedCount: sorted.length,
                    resolvedCount,
                    unsupportedCount,
                }),
                observedCount: sorted.length,
                resolvedCount,
                ambiguousCount,
                unresolvedCount,
                ...(withheldResolvedCount > 0 ? { withheldResolvedCount } : {}),
                unsupportedCount,
                providers,
                gapCount: gaps.length,
                gapSpans: gaps.slice(0, gapLimit).map((claim) => ({
                    file: claim.sourceFile,
                    span: { ...claim.callSpan },
                    decision: claim.decision,
                    resolutionAuthority: claim.resolutionAuthority,
                    providerId: claim.providerId,
                    providerVersion: claim.providerVersion,
                    calleeName: claim.observation.calleeName,
                    calleeText: claim.observation.calleeText,
                })),
                gapsTruncated: gaps.length > gapLimit,
                conflictingCandidateCount: conflicts.length,
                conflictingCandidates: conflicts.slice(0, gapLimit),
                conflictingCandidatesTruncated: conflicts.length > gapLimit,
            }];
        });
}
