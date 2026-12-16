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
/**
 * Score margin above which local LateOn's own ordering outweighs the Stage-1
 * slice rank. Below it both still count, at a smoother ratio than 50/50.
 */
export const ADAPTIVE_CONFIDENCE_BLEND_MIN_MARGIN = 0.20;
/**
 * Minimum share of an identifier's own parts a Tier-0 top candidate must
 * cover (covered / identifier parts, from computeExecutableIdentifierCoverage)
 * before it may be treated as the uncontested owner. This is NOT a share of
 * query concepts: a two-word wrapper on a twelve-word query scores 1.00 here,
 * which is why the query-coverage floor below also applies.
 */
const ADAPTIVE_UNCONTESTED_OWNER_MIN_RATIO = 0.75;
/**
 * Minimum share of distinct query tokens the top candidate's identifier must
 * cover (covered / query tokens) for a Tier-0 skip. Requiring at least half
 * the query's concepts (on top of the absolute covered>=2 floor) keeps
 * short wrappers on long queries in front of the neural reranker; failing
 * the floor only costs a rerank, never a wrong skip.
 */
const ADAPTIVE_UNCONTESTED_OWNER_MIN_QUERY_RATIO = 0.5;
const ADAPTIVE_CROSS_FILE_RIVAL_POOL_SIZE = 8;
const ADAPTIVE_CROSS_FILE_RIVAL_MAX_RATIO_GAP = 0.15;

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
    | "equal_coverage_rival"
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

export type AdaptiveAttachedDeclarationDiagnostics = {
    firstIsFile: boolean;
    hasAttachedDeclaration: boolean;
    matchedTerms: number;
    coverageRatio: number;
    queryTokenCount: number;
    triggered: boolean;
};

export type AdaptiveRivalDiagnostics = {
    rank: number;
    result: SearchResultLike;
    coverage: ExecutableIdentifierCoverage;
    hasAttachedDeclaration: boolean;
    pathCategory: ReturnType<typeof classifyPathCategory>;
};

export type AdaptiveTier0Diagnostics<T extends AdaptiveCandidateLike = AdaptiveCandidateLike> = {
    skip: boolean;
    reason: AdaptiveSkipReason | AdaptiveSkipVetoReason;
    structuralMeaningfulRival: boolean;
    attachedDeclarationAligned?: AdaptiveAttachedDeclarationDiagnostics;
    topCov: ExecutableIdentifierCoverage;
    queryTokens: string[];
    vetoDetails?: Record<string, unknown>;
    top12Rivals: AdaptiveRivalDiagnostics[];
    order?: T[];
};

export type AdaptiveBudgetDiagnostics = {
    maxDocuments: number;
    tier: Exclude<AdaptiveRerankTier, "skip">;
    hasStrongRuntimeTop3: boolean;
    providerMax: number;
};

export type AdaptiveBlendDiagnostics<T extends BlendableRerankItem = BlendableRerankItem> = {
    mode: AdaptiveBlendMode;
    providerWeight: number;
    sliceWeight: number;
    top2Margin: number;
    items: Array<{
        item: T;
        sliceRank: number;
        blendRank: number;
        blendScore: number;
    }>;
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
    onDiagnostics?: (detail: {
        structuralMeaningfulRival: boolean;
        attachedDeclarationAligned?: AdaptiveAttachedDeclarationDiagnostics;
    }) => void;
}): { preserve: true; reason: Exclude<AdaptiveSkipReason, "strong_uncontested_owner"> } | { preserve: false; reason: null } {
    if (input.scored.length < 2) {
        input.onDiagnostics?.({ structuralMeaningfulRival: false });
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
    let structuralMeaningfulRival = false;
    if (firstIsExecutable && (sameOwnerTop2 || duplicateAdapters)) {
        // A same-owner/duplicate top pair is only structural consensus when
        // no different-owner rival also names the query: a rival executable
        // covering at least two query concepts at ratio >= 0.50 contests
        // ownership, so the neural reranker must compare bodies (the gin
        // FullPath covered=0 miss, where the top pair shared an owner the
        // query never named). Rivals sharing the top owner identity are
        // chunks of the same owner, not rivals.
        const structuralQueryTokens = extractAdaptiveQueryTokens(input.semanticQuery);
        const topOwnerIdentity = first.ownerSymbolInstanceId || first.symbolLabel;
        const hasMeaningfulRival = input.scored.slice(2, 12).some((candidate) => {
            const rival = candidate.result;
            const rivalIdentity = rival.ownerSymbolInstanceId || rival.symbolLabel;
            if (rivalIdentity && rivalIdentity === topOwnerIdentity) return false;
            const rivalCoverage = computeExecutableIdentifierCoverage(rival, structuralQueryTokens);
            return rivalCoverage.exec && rivalCoverage.covered >= 2 && rivalCoverage.ratio >= 0.5;
        });
        structuralMeaningfulRival = hasMeaningfulRival;
        if (!hasMeaningfulRival) {
            input.onDiagnostics?.({ structuralMeaningfulRival: false });
            return {
                preserve: true,
                reason: sameOwnerTop2 ? "same_owner_top2" : "duplicate_adapters",
            };
        }
    }
    if (first.symbolKind === "file" && input.hasAttachedDeclaration?.(first)) {
        const queryTokens = extractAdaptiveQueryTokens(input.semanticQuery);
        const commentTokens = extractAdaptiveQueryTokens(first.content ?? "");
        const matched = queryTokens.filter((queryToken) => (
            commentTokens.some((commentToken) => adaptiveTokenMatches(queryToken, commentToken))
        )).length;
        const coverageRatio = queryTokens.length > 0 ? matched / queryTokens.length : 0;
        const triggered = matched >= 2 && coverageRatio >= 0.40;
        input.onDiagnostics?.({
            structuralMeaningfulRival,
            attachedDeclarationAligned: {
                firstIsFile: true,
                hasAttachedDeclaration: true,
                matchedTerms: matched,
                coverageRatio,
                queryTokenCount: queryTokens.length,
                triggered,
            },
        });
        if (triggered) {
            return { preserve: true, reason: "attached_declaration_aligned" };
        }
        return { preserve: false, reason: null };
    }
    input.onDiagnostics?.({
        structuralMeaningfulRival,
        ...(first.symbolKind === "file"
            ? {
                attachedDeclarationAligned: {
                    firstIsFile: true,
                    hasAttachedDeclaration: Boolean(input.hasAttachedDeclaration?.(first)),
                    matchedTerms: 0,
                    coverageRatio: 0,
                    queryTokenCount: extractAdaptiveQueryTokens(input.semanticQuery).length,
                    triggered: false,
                },
            }
            : {}),
    });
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
        if (coverage.exec && coverage.covered >= 2 && coverage.ratio >= ADAPTIVE_UNCONTESTED_OWNER_MIN_RATIO
            && (queryTokens.length === 0 || coverage.covered / queryTokens.length >= ADAPTIVE_UNCONTESTED_OWNER_MIN_QUERY_RATIO)) {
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
 * (with no meaningful different-owner rival) or an uncontested executable
 * owner whose identifier covers at least 75% of its own parts and at least
 * half the distinct query tokens, vetoing whenever top-12 higher-ratio
 * rivals, top-8 cross-file near-equivalent rivals, same-file equal-coverage
 * rivals, or native-file disagreements exist across either candidate pool.
 * A partial-name match (a wrapper or client helper) is not an owner: it must
 * be judged by the neural reranker on body evidence.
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
    onDiagnostics?: (diag: AdaptiveTier0Diagnostics<T>) => void;
}): AdaptiveTier0Decision<T> {
    let structuralMeaningfulRival = false;
    let attachedDeclarationAligned: AdaptiveAttachedDeclarationDiagnostics | undefined;
    const structural = evaluateStructuralNativePreserve({
        scored: input.scored,
        semanticQuery: input.semanticQuery,
        hasAttachedDeclaration: input.hasAttachedDeclaration,
        ...(input.onDiagnostics
            ? {
                onDiagnostics: (detail) => {
                    structuralMeaningfulRival = detail.structuralMeaningfulRival;
                    attachedDeclarationAligned = detail.attachedDeclarationAligned;
                },
            }
            : {}),
    });
    const emitDiagnostics = input.onDiagnostics ? (
        diag: Omit<AdaptiveTier0Diagnostics<T>, "structuralMeaningfulRival" | "attachedDeclarationAligned" | "top12Rivals">,
        coverageOf?: (result: SearchResultLike) => ExecutableIdentifierCoverage,
    ): void => {
        if (!input.onDiagnostics) return;
        const tokens = diag.queryTokens;
        const resolveCov = coverageOf
            ?? ((result: SearchResultLike) => computeExecutableIdentifierCoverage(result, tokens));
        const top12Rivals: AdaptiveRivalDiagnostics[] = input.scored.slice(0, 12).map((cand, index) => ({
            rank: index + 1,
            result: cand.result,
            coverage: resolveCov(cand.result),
            hasAttachedDeclaration: Boolean(input.hasAttachedDeclaration?.(cand.result)),
            pathCategory: classifyPathCategory(cand.result.relativePath),
        }));
        input.onDiagnostics({
            ...diag,
            structuralMeaningfulRival,
            ...(attachedDeclarationAligned ? { attachedDeclarationAligned } : {}),
            top12Rivals,
        });
    } : undefined;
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
        if (input.onDiagnostics) {
            const queryTokens = extractAdaptiveQueryTokens(input.semanticQuery);
            const topCand = finalOrder[0]?.result;
            const topCov: ExecutableIdentifierCoverage = topCand
                ? computeExecutableIdentifierCoverage(topCand, queryTokens)
                : { exec: false, covered: 0, total: 0, ratio: 0, identifier: "" };
            emitDiagnostics?.({
                skip: true,
                reason: structural.reason,
                topCov,
                queryTokens,
                order: finalOrder,
            });
        }
        return {
            skip: true,
            order: finalOrder,
            authority: "retrieval_order",
            reason: structural.reason,
        };
    }

    const top = input.zeroInferenceTop;
    if (!top) {
        emitDiagnostics?.({
            skip: false,
            reason: "low_top1_coverage",
            topCov: { exec: false, covered: 0, total: 0, ratio: 0, identifier: "" },
            queryTokens: extractAdaptiveQueryTokens(input.semanticQuery),
            vetoDetails: { cause: "missing_zero_inference_top" },
        });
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
    if (!topCov.exec || topCov.covered < 2 || topCov.ratio < ADAPTIVE_UNCONTESTED_OWNER_MIN_RATIO) {
        emitDiagnostics?.({
            skip: false,
            reason: "low_top1_coverage",
            topCov,
            queryTokens,
            vetoDetails: {
                cause: !topCov.exec ? "non_executable_top" : topCov.covered < 2 ? "covered_below_2" : "ratio_below_0_75",
                topPath: top.result.relativePath,
                topLabel: top.result.symbolLabel,
                topSymbolKind: top.result.symbolKind,
            },
        }, coverageOf);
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
            emitDiagnostics?.({
                skip: false,
                reason: "higher_ratio_rival",
                topCov,
                queryTokens,
                vetoDetails: {
                    rivalPath: rival.result.relativePath,
                    rivalLabel: rival.result.symbolLabel,
                    rivalOwnerInstanceId: rival.result.ownerSymbolInstanceId,
                    rivalCoverage: rivalCov,
                },
            }, coverageOf);
            return { skip: false, reason: "higher_ratio_rival" };
        }
    }

    // Veto 1b: near-equivalent cross-file executable rival in top-8 of either
    // pool. Whenever another file also holds a strong executable candidate, the
    // neural reranker compares both bodies instead of guessing from names.
    // Near-equivalence is a ratio within the gap of the top candidate (whose
    // ratio already cleared 0.75, so no separate ratio floor is reachable),
    // or an absolute covered count at least the top candidate's — a longer
    // identifier dilutes ratio while naming just as many query concepts.
    const rivalPool8 = [
        ...input.zeroInferenceOrder.slice(1, ADAPTIVE_CROSS_FILE_RIVAL_POOL_SIZE),
        ...input.scored.slice(0, ADAPTIVE_CROSS_FILE_RIVAL_POOL_SIZE),
    ];
    for (const rival of rivalPool8) {
        const rivalId = candidateOwnerIdentity(rival.result);
        if (!rivalId || rivalId === topId || rival.result.relativePath === topFile) continue;
        const rivalCov = coverageOf(rival.result);
        if (
            rivalCov.exec
            && rivalCov.covered >= 2
            && (rivalCov.ratio >= topCov.ratio - ADAPTIVE_CROSS_FILE_RIVAL_MAX_RATIO_GAP
                || rivalCov.covered >= topCov.covered)
        ) {
            emitDiagnostics?.({
                skip: false,
                reason: "cross_file_tie",
                topCov,
                queryTokens,
                vetoDetails: {
                    rivalPath: rival.result.relativePath,
                    rivalLabel: rival.result.symbolLabel,
                    rivalOwnerInstanceId: rival.result.ownerSymbolInstanceId,
                    rivalCoverage: rivalCov,
                },
            }, coverageOf);
            return { skip: false, reason: "cross_file_tie" };
        }
    }

    // Veto 1c: same-file different-owner rival naming at least as many query
    // concepts as the top candidate (absolute covered count). Identifier-part
    // ratio alone misses this: flask's beforeAppRequest covers 2 concepts
    // over 3 parts (0.667) against beforeRequest 2 over 2 (1.00), yet both
    // name the same hook concepts and ownership is genuinely contested.
    for (const rival of rivalPool12) {
        const rivalId = candidateOwnerIdentity(rival.result);
        if (!rivalId || rivalId === topId || rival.result.relativePath !== topFile) continue;
        const rivalCov = coverageOf(rival.result);
        if (rivalCov.exec && rivalCov.covered >= 2 && rivalCov.covered >= topCov.covered) {
            emitDiagnostics?.({
                skip: false,
                reason: "equal_coverage_rival",
                topCov,
                queryTokens,
                vetoDetails: {
                    rivalPath: rival.result.relativePath,
                    rivalLabel: rival.result.symbolLabel,
                    rivalOwnerInstanceId: rival.result.ownerSymbolInstanceId,
                    rivalCoverage: rivalCov,
                },
            }, coverageOf);
            return { skip: false, reason: "equal_coverage_rival" };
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
            emitDiagnostics?.({
                skip: false,
                reason: "native_file_disagreement",
                topCov,
                queryTokens,
                vetoDetails: {
                    nativeTopFile,
                    topFile,
                    rivalPath: nativeFileRival.result.relativePath,
                    rivalLabel: nativeFileRival.result.symbolLabel,
                    rivalCoverage: coverageOf(nativeFileRival.result),
                },
            }, coverageOf);
            return { skip: false, reason: "native_file_disagreement" };
        }
    }

    // Query-concept floor: the identifier-part ratio above can be 1.00 for a
    // two-word wrapper on a long query. Require the top identifier to cover
    // at least half the distinct query tokens before skipping the reranker;
    // checked after the rival vetoes so their reasons stay specific.
    if (queryTokens.length > 0
        && topCov.covered / queryTokens.length < ADAPTIVE_UNCONTESTED_OWNER_MIN_QUERY_RATIO) {
        emitDiagnostics?.({
            skip: false,
            reason: "low_top1_coverage",
            topCov,
            queryTokens,
            vetoDetails: {
                cause: "query_token_ratio_below_0_5",
                covered: topCov.covered,
                queryTokenCount: queryTokens.length,
            },
        }, coverageOf);
        return { skip: false, reason: "low_top1_coverage" };
    }

    const order = [...input.zeroInferenceOrder];
    emitDiagnostics?.({
        skip: true,
        reason: "strong_uncontested_owner",
        topCov,
        queryTokens,
        order,
    }, coverageOf);
    return {
        skip: true,
        order,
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
    onDiagnostics?: (diag: AdaptiveBudgetDiagnostics) => void;
}): { maxDocuments: number; tier: Exclude<AdaptiveRerankTier, "skip"> } {
    const providerMax = Number.isSafeInteger(input.providerMaximumDocuments)
        && (input.providerMaximumDocuments as number) > 0
        ? (input.providerMaximumDocuments as number)
        : ADAPTIVE_RERANK_DEFAULT_DOCUMENT_BUDGET;
    if (input.scored.length <= ADAPTIVE_RERANK_NARROW_DOCUMENT_BUDGET) {
        input.onDiagnostics?.({
            maxDocuments: providerMax,
            tier: "full",
            hasStrongRuntimeTop3: false,
            providerMax,
        });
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
        const maxDocuments = Math.min(providerMax, ADAPTIVE_RERANK_NARROW_DOCUMENT_BUDGET);
        input.onDiagnostics?.({
            maxDocuments,
            tier: "narrow",
            hasStrongRuntimeTop3: true,
            providerMax,
        });
        return {
            maxDocuments,
            tier: "narrow",
        };
    }
    input.onDiagnostics?.({
        maxDocuments: providerMax,
        tier: "full",
        hasStrongRuntimeTop3: false,
        providerMax,
    });
    return { maxDocuments: providerMax, tier: "full" };
}

export type BlendableRerankItem = {
    originalIndex: number;
    providerRank: number;
    relevanceScore: number;
};

export type AdaptiveBlendMode = "confidence_rrf" | "balanced_rrf" | "equal_rank";

function validatedScoreMargin(items: readonly BlendableRerankItem[]): number | undefined {
    const top1Score = items[0]?.relevanceScore;
    const top2Score = items[1]?.relevanceScore;
    return items.length >= 2 && Number.isFinite(top1Score) && Number.isFinite(top2Score)
        ? top1Score! - top2Score!
        : undefined;
}

/**
 * Applies reciprocal-rank blending between provider rank and pre-rerank slice
 * rank.
 *
 * Local LateOn keeps the Stage-1 slice rank as a prior at every margin, never
 * as an equal vote. With a finite top-two score margin of at least 0.20 the
 * provider ordering dominates (0.75 provider / 0.25 slice); with a tight or
 * unknown margin both still count (0.62 / 0.38) so Stage-1 consensus breaks
 * ties without overriding a confident neural winner. Non-LateOn callers keep
 * the legacy equal-rank blend (0.50 / 0.50). All modes use k = 10 and break
 * exact ties by providerRank.
 */
export function blendValidatedRerankItems<T extends BlendableRerankItem>(input: {
    items: readonly T[];
    useConfidenceAwareLateOnBlend: boolean;
    onDiagnostics?: (diag: AdaptiveBlendDiagnostics<T>) => void;
}): { items: T[]; mode: AdaptiveBlendMode } {
    if (!input.useConfidenceAwareLateOnBlend) {
        const sorted = [...input.items];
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
        input.onDiagnostics?.({
            mode: "equal_rank",
            providerWeight: 0.5,
            sliceWeight: 0.5,
            top2Margin: validatedScoreMargin(input.items) ?? 0,
            items: sorted.map((item, idx) => {
                const sliceRank = item.originalIndex + 1;
                return {
                    item,
                    sliceRank,
                    blendRank: idx + 1,
                    blendScore: 0.5 * item.providerRank + 0.5 * sliceRank,
                };
            }),
        });
        return { items: sorted, mode: "equal_rank" };
    }

    const top2Margin = validatedScoreMargin(input.items) ?? 0;
    const strongProviderMargin = top2Margin >= ADAPTIVE_CONFIDENCE_BLEND_MIN_MARGIN;
    const providerWeight = strongProviderMargin ? 0.75 : 0.62;
    const sliceWeight = strongProviderMargin ? 0.25 : 0.38;
    const mode: AdaptiveBlendMode = strongProviderMargin ? "confidence_rrf" : "balanced_rrf";
    const sorted = [...input.items];
    sorted.sort((left, right) => {
        const leftSliceRank = left.originalIndex + 1;
        const rightSliceRank = right.originalIndex + 1;
        const leftScore = providerWeight / (10 + left.providerRank) + sliceWeight / (10 + leftSliceRank);
        const rightScore = providerWeight / (10 + right.providerRank) + sliceWeight / (10 + rightSliceRank);
        if (leftScore !== rightScore) {
            return rightScore - leftScore;
        }
        return left.providerRank - right.providerRank;
    });
    input.onDiagnostics?.({
        mode,
        providerWeight,
        sliceWeight,
        top2Margin,
        items: sorted.map((item, idx) => {
            const sliceRank = item.originalIndex + 1;
            return {
                item,
                sliceRank,
                blendRank: idx + 1,
                blendScore: providerWeight / (10 + item.providerRank) + sliceWeight / (10 + sliceRank),
            };
        }),
    });
    return { items: sorted, mode };
}
