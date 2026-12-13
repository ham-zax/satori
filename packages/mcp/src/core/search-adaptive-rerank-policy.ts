import {
    classifyPathCategory,
    computeExecutableIdentifierCoverage,
    demoteBodylessSignatureCandidates,
    extractAdaptiveQueryTokens,
    isExecutableSymbolKind,
    isRuntimePathCategory,
    preferImplementationCandidates,
    promoteCoveringEnclosingOwner,
    adaptiveTokenMatches,
    type DefinitionSpanMetadata,
    type ExecutableIdentifierCoverage,
} from "./search-ranking-policy.js";
import type { SearchQueryPlan, SearchResultLike } from "./search-lexical-scoring.js";
import type { SearchAnswerFocus } from "./search-rerank-context.js";
import type { SearchOrderAuthority } from "./search-result-set-identity.js";

export const ADAPTIVE_RERANK_NARROW_DOCUMENT_BUDGET = 14;
export const ADAPTIVE_RERANK_DEFAULT_DOCUMENT_BUDGET = 24;
export const ADAPTIVE_CONFIDENCE_BLEND_MIN_MARGIN = 0.25;

export type AdaptiveCandidateLike = {
    result: SearchResultLike;
};

export type AdaptiveRerankTier = "skip" | "narrow" | "full";

export type AdaptiveSkipReason =
    | "same_owner_top2"
    | "duplicate_adapters"
    | "attached_declaration_aligned"
    | "strong_uncontested_owner";

export type AdaptiveSkipVetoReason =
    | "low_top1_coverage"
    | "higher_ratio_rival"
    | "cross_file_tie"
    | "native_file_disagreement";

export type AdaptiveTier0Decision<T extends AdaptiveCandidateLike> =
    | {
        skip: true;
        order: T[];
        authority: SearchOrderAuthority;
        reason: AdaptiveSkipReason;
    }
    | {
        skip: false;
        reason: AdaptiveSkipVetoReason;
    };

export function isAdaptiveLocalLateOnEligible(input: {
    provider: string | undefined;
    scope: string;
    queryPlan: Pick<SearchQueryPlan, "rerankAllowed" | "intent">;
    skippedByExactPin: boolean;
    publicationOnlyStaleRead: boolean;
}): boolean {
    return input.provider === "lateon"
        && input.scope !== "docs"
        && input.queryPlan.rerankAllowed
        && input.queryPlan.intent !== "identifier"
        && !input.skippedByExactPin
        && !input.publicationOnlyStaleRead;
}

export function evaluateStructuralNativePreserve<T extends AdaptiveCandidateLike>(input: {
    scored: readonly T[];
    semanticQuery: string;
    hasAttachedDeclaration?: (result: SearchResultLike) => boolean;
}): { preserve: true; reason: Exclude<AdaptiveSkipReason, "strong_uncontested_owner"> } | { preserve: false; reason: null } {
    if (input.scored.length < 2) {
        return { preserve: false, reason: null };
    }
    const first = input.scored[0]!.result;
    const second = input.scored[1]!.result;
    const firstIsExecutable = isExecutableSymbolKind(first.symbolKind);
    const sameOwnerTop2 = Boolean(
        first.ownerSymbolInstanceId
        && first.relativePath === second.relativePath
        && first.ownerSymbolInstanceId === second.ownerSymbolInstanceId,
    );
    const duplicateAdapters = Boolean(
        first.symbolLabel
        && first.symbolLabel === second.symbolLabel
        && classifyPathCategory(first.relativePath) === "adapter"
        && classifyPathCategory(second.relativePath) === "adapter",
    );
    if (firstIsExecutable && (sameOwnerTop2 || duplicateAdapters)) {
        return {
            preserve: true,
            reason: sameOwnerTop2 ? "same_owner_top2" : "duplicate_adapters",
        };
    }
    if (first.symbolKind === "file" && input.hasAttachedDeclaration?.(first)) {
        const queryTokens = extractAdaptiveQueryTokens(input.semanticQuery);
        const commentTokens = extractAdaptiveQueryTokens(first.content ?? "");
        const matched = queryTokens.filter((queryToken) => (
            commentTokens.some((commentToken) => adaptiveTokenMatches(queryToken, commentToken))
        )).length;
        const coverageRatio = queryTokens.length > 0 ? matched / queryTokens.length : 0;
        if (matched >= 2 && coverageRatio >= 0.40) {
            return { preserve: true, reason: "attached_declaration_aligned" };
        }
    }
    return { preserve: false, reason: null };
}

/**
 * Lightweight pre-expansion estimate used strictly to decide whether to
 * overlap symbol_metadata_bm25 prefetch with the expanded semantic pass.
 */
export function isLikelyAdaptiveSkip(input: {
    primaryResults: readonly SearchResultLike[];
    semanticQuery: string;
    hasAttachedDeclaration?: (result: SearchResultLike) => boolean;
}): boolean {
    const first = input.primaryResults[0];
    if (!first) return false;
    const second = input.primaryResults[1];
    const firstIsExecutable = isExecutableSymbolKind(first.symbolKind);
    if (firstIsExecutable && second) {
        const sameOwnerTop2 = Boolean(
            first.ownerSymbolInstanceId
            && first.relativePath === second.relativePath
            && first.ownerSymbolInstanceId === second.ownerSymbolInstanceId,
        );
        const duplicateAdapters = Boolean(
            first.symbolLabel
            && first.symbolLabel === second.symbolLabel
            && classifyPathCategory(first.relativePath) === "adapter"
            && classifyPathCategory(second.relativePath) === "adapter",
        );
        if (sameOwnerTop2 || duplicateAdapters) return true;
    }
    if (firstIsExecutable && first.symbolLabel) {
        const queryTokens = extractAdaptiveQueryTokens(input.semanticQuery);
        const coverage = computeExecutableIdentifierCoverage(first, queryTokens);
        if (coverage.exec && coverage.covered >= 2 && coverage.ratio >= 0.5) {
            return true;
        }
    }
    if (first.symbolKind === "file" && input.hasAttachedDeclaration?.(first)) {
        return true;
    }
    return false;
}

function candidateOwnerIdentity(result: SearchResultLike): string | undefined {
    return result.ownerSymbolInstanceId || result.symbolLabel;
}

/**
 * Strict Tier-0 skip gate. Preserves native order only on structural consensus
 * or an uncontested executable owner whose identifier strongly covers the query,
 * vetoing whenever top-12 higher-ratio rivals, top-6 cross-file ties, or
 * native-file disagreements exist across either candidate pool.
 */
export function decideAdaptiveTier0Skip<T extends AdaptiveCandidateLike>(input: {
    scored: readonly T[];
    zeroInferenceOrder: readonly T[];
    zeroInferenceTop: T | undefined;
    definitionFusionApplied: boolean;
    semanticQuery: string;
    answerFocus: SearchAnswerFocus;
    queryPlan: Pick<
        SearchQueryPlan,
        "route" | "testSeeking" | "documentationSeeking" | "referenceSeeking" | "lexicalTerms"
    > & Partial<Pick<SearchQueryPlan, "declarationSeeking" | "semanticQuery">>;
    hasPathConstraint: boolean;
    neutralPrefersImplementation?: boolean;
    definitionMetadata?: (result: SearchResultLike) => DefinitionSpanMetadata | undefined;
    hasAttachedDeclaration?: (result: SearchResultLike) => boolean;
}): AdaptiveTier0Decision<T> {
    const structural = evaluateStructuralNativePreserve({
        scored: input.scored,
        semanticQuery: input.semanticQuery,
        hasAttachedDeclaration: input.hasAttachedDeclaration,
    });
    if (structural.preserve) {
        const implOrdered = preferImplementationCandidates({
            candidates: input.scored,
            relativePath: (candidate) => candidate.result.relativePath,
            symbolKind: (candidate) => candidate.result.symbolKind,
            answerFocus: input.answerFocus,
            queryPlan: input.queryPlan,
            hasPathConstraint: input.hasPathConstraint,
            neutralPrefersImplementation: input.neutralPrefersImplementation,
        });
        const withoutBodylessSignatures = demoteBodylessSignatureCandidates({
            candidates: implOrdered,
            candidateResult: (candidate) => candidate.result,
            answerFocus: input.answerFocus,
            queryPlan: input.queryPlan,
            hasPathConstraint: input.hasPathConstraint,
            neutralPrefersImplementation: input.neutralPrefersImplementation,
        });
        const finalOrder = promoteCoveringEnclosingOwner({
            candidates: withoutBodylessSignatures,
            candidateResult: (candidate) => candidate.result,
            semanticQuery: input.semanticQuery,
            answerFocus: input.answerFocus,
            queryPlan: input.queryPlan,
            hasPathConstraint: input.hasPathConstraint,
            neutralPrefersImplementation: input.neutralPrefersImplementation,
            definitionMetadata: input.definitionMetadata,
        });
        return {
            skip: true,
            order: finalOrder,
            authority: "retrieval_order",
            reason: structural.reason,
        };
    }

    const top = input.zeroInferenceTop;
    if (!top) {
        return { skip: false, reason: "low_top1_coverage" };
    }
    const queryTokens = extractAdaptiveQueryTokens(input.semanticQuery);
    const coverageCache = new WeakMap<SearchResultLike, ExecutableIdentifierCoverage>();
    const coverageOf = (result: SearchResultLike): ExecutableIdentifierCoverage => {
        let cached = coverageCache.get(result);
        if (!cached) {
            cached = computeExecutableIdentifierCoverage(result, queryTokens);
            coverageCache.set(result, cached);
        }
        return cached;
    };

    const topCov = coverageOf(top.result);
    if (!topCov.exec || topCov.covered < 2 || topCov.ratio < 0.5) {
        return { skip: false, reason: "low_top1_coverage" };
    }

    const topId = candidateOwnerIdentity(top.result);
    const topFile = top.result.relativePath;

    // Veto 1a: strictly higher-ratio executable rival in top-12 of either pool.
    const rivalPool12 = [...input.zeroInferenceOrder.slice(1, 12), ...input.scored.slice(0, 12)];
    for (const rival of rivalPool12) {
        const rivalId = candidateOwnerIdentity(rival.result);
        if (!rivalId || rivalId === topId) continue;
        const rivalCov = coverageOf(rival.result);
        if (rivalCov.exec && rivalCov.covered >= 2 && rivalCov.ratio > topCov.ratio + 0.05) {
            return { skip: false, reason: "higher_ratio_rival" };
        }
    }

    // Veto 1b: near-equivalent cross-file executable rival in top-6 of either pool.
    const rivalPool6 = [...input.zeroInferenceOrder.slice(1, 6), ...input.scored.slice(0, 6)];
    for (const rival of rivalPool6) {
        const rivalId = candidateOwnerIdentity(rival.result);
        if (!rivalId || rivalId === topId || rival.result.relativePath === topFile) continue;
        const rivalCov = coverageOf(rival.result);
        if (
            rivalCov.exec
            && rivalCov.covered >= 2
            && rivalCov.ratio >= 0.67
            && rivalCov.ratio >= topCov.ratio - 0.05
        ) {
            return { skip: false, reason: "cross_file_tie" };
        }
    }

    // Veto 2: fusion moved away from native top-1's file while that file holds
    // a query-matching executable candidate in top-8.
    const nativeTopFile = input.scored[0]?.result.relativePath;
    if (nativeTopFile && topFile !== nativeTopFile) {
        const nativeFileRival = input.zeroInferenceOrder.slice(1, 8).find((candidate) => {
            if (candidate.result.relativePath !== nativeTopFile) return false;
            const candidateCov = coverageOf(candidate.result);
            return candidateCov.exec && candidateCov.covered >= 1;
        });
        if (nativeFileRival) {
            return { skip: false, reason: "native_file_disagreement" };
        }
    }

    return {
        skip: true,
        order: [...input.zeroInferenceOrder],
        authority: input.definitionFusionApplied ? "definition_fusion_order" : "retrieval_order",
        reason: "strong_uncontested_owner",
    };
}

/**
 * Selects the Tier-1 narrow (14) or Tier-2 full (provider max, default 24)
 * document budget for local LateOn when Tier 0 did not skip.
 */
export function selectAdaptiveRerankDocumentBudget<T extends AdaptiveCandidateLike>(input: {
    scored: readonly T[];
    semanticQuery: string;
    providerMaximumDocuments?: number;
}): { maxDocuments: number; tier: Exclude<AdaptiveRerankTier, "skip"> } {
    const providerMax = Number.isSafeInteger(input.providerMaximumDocuments)
        && (input.providerMaximumDocuments as number) > 0
        ? (input.providerMaximumDocuments as number)
        : ADAPTIVE_RERANK_DEFAULT_DOCUMENT_BUDGET;
    if (input.scored.length <= ADAPTIVE_RERANK_NARROW_DOCUMENT_BUDGET) {
        return { maxDocuments: providerMax, tier: "full" };
    }
    const queryTokens = extractAdaptiveQueryTokens(input.semanticQuery);
    const hasStrongRuntimeTop3 = input.scored.slice(0, 3).some((candidate) => {
        const category = classifyPathCategory(candidate.result.relativePath);
        if (!isRuntimePathCategory(category)) return false;
        const coverage = computeExecutableIdentifierCoverage(candidate.result, queryTokens);
        return coverage.exec && coverage.covered >= 2 && coverage.ratio >= 0.5;
    });
    if (hasStrongRuntimeTop3) {
        return {
            maxDocuments: Math.min(providerMax, ADAPTIVE_RERANK_NARROW_DOCUMENT_BUDGET),
            tier: "narrow",
        };
    }
    return { maxDocuments: providerMax, tier: "full" };
}

export type BlendableRerankItem = {
    originalIndex: number;
    providerRank: number;
    relevanceScore: number;
};

/**
 * Applies reciprocal-rank blending between provider rank and pre-rerank slice
 * rank. For eligible local LateOn results whose top-two validated provider
 * scores are finite and separated by at least 0.25, uses confidence-aware RRF
 * weighting (0.70 provider / 0.30 slice, k = 10); otherwise retains equal-rank
 * blending (0.50 provider + 0.50 slice). Ties always break by providerRank.
 */
export function blendValidatedRerankItems<T extends BlendableRerankItem>(input: {
    items: readonly T[];
    useConfidenceAwareLateOnBlend: boolean;
}): { items: T[]; mode: "confidence_rrf" | "equal_rank" } {
    const sorted = [...input.items];
    const top1Score = input.items[0]?.relevanceScore;
    const top2Score = input.items[1]?.relevanceScore;
    const strongProviderMargin = input.useConfidenceAwareLateOnBlend
        && input.items.length >= 2
        && Number.isFinite(top1Score)
        && Number.isFinite(top2Score)
        && (top1Score! - top2Score!) >= ADAPTIVE_CONFIDENCE_BLEND_MIN_MARGIN;

    if (strongProviderMargin) {
        sorted.sort((left, right) => {
            const leftSliceRank = left.originalIndex + 1;
            const rightSliceRank = right.originalIndex + 1;
            const leftScore = 0.70 / (10 + left.providerRank) + 0.30 / (10 + leftSliceRank);
            const rightScore = 0.70 / (10 + right.providerRank) + 0.30 / (10 + rightSliceRank);
            if (leftScore !== rightScore) {
                return rightScore - leftScore;
            }
            return left.providerRank - right.providerRank;
        });
        return { items: sorted, mode: "confidence_rrf" };
    }

    sorted.sort((left, right) => {
        const leftSliceRank = left.originalIndex + 1;
        const rightSliceRank = right.originalIndex + 1;
        const leftBlend = 0.5 * left.providerRank + 0.5 * leftSliceRank;
        const rightBlend = 0.5 * right.providerRank + 0.5 * rightSliceRank;
        if (leftBlend !== rightBlend) {
            return leftBlend - rightBlend;
        }
        return left.providerRank - right.providerRank;
    });
    return { items: sorted, mode: "equal_rank" };
}
