import * as path from "path";
import type { SearchQueryPlan } from "./search-lexical-scoring.js";
import { compareContractStrings } from "@satori-code/core";
import type { PythonSourceBackedSpanRepair } from "./python-call-fallback.js";
import { parseSearchOperators } from "./search-query-planning.js";
import type {
    CallGraphHint,
    SearchChunkResult,
    SearchDebugHint,
    SearchFreshnessSummary,
    SearchGraphNavigationV2,
    SearchGroupResult,
    SearchNavigationUnavailableReasonV2,
    SearchRecommendedNextAction,
    SearchResponseEnvelope,
    SearchSpan,
    SearchWarningDetail,
} from "./search-types.js";
import { WARNING_CODES } from "./warnings.js";

export type SearchActionIntent = Pick<SearchQueryPlan, "semanticQuery" | "referenceSeeking" | "implementationSeeking">
    & Partial<Pick<SearchQueryPlan, "declarationSeeking">>;
export type RecommendedReadFormat = "json" | "text";

export function resolveRecommendedReadFormat(
    explicit?: RecommendedReadFormat,
): RecommendedReadFormat {
    if (explicit !== undefined) {
        return explicit;
    }
    return process.env.SATORI_RECOMMEND_TEXT_READS === "1" ? "text" : "json";
}

const SEARCH_PARTIAL_INDEX_NAVIGATION_UNAVAILABLE_WARNING = "SEARCH_PARTIAL_INDEX_NAVIGATION_UNAVAILABLE";

export function buildSearchPassWarning(passId: string): string {
    return `SEARCH_PASS_FAILED:${passId} - ${passId} semantic search pass failed; results may be degraded.`;
}

export function buildSearchWarningDetails(warnings: string[]): SearchWarningDetail[] {
    const byCode = new Map<string, SearchWarningDetail>();
    for (const warning of warnings) {
        const detail = buildSearchWarningDetail(warning);
        byCode.set(detail.code, detail);
    }
    return Array.from(byCode.values()).sort((a, b) => compareContractStrings(a.code, b.code));
}

function buildSearchWarningDetail(warning: string): SearchWarningDetail {
    const [rawCode, rawMessage] = warning.split(/\s+-\s+/, 2);
    const code = rawCode.trim();
    const fallbackMessage = rawMessage?.trim();

    if (code === "SEARCH_SPAN_START_BEFORE_DEF") {
        return {
            code,
            severity: "caution",
            blocksUse: false,
            message: "The stored Python symbol span started before the actual definition; Satori repaired the start from source.",
            action: "Use the canonical read_file request from recommendedNextAction or file_outline exact output before relying on graph traversal.",
        };
    }
    if (code === "SEARCH_TRUNCATED_SYMBOL_SPAN") {
        return {
            code,
            severity: "caution",
            blocksUse: false,
            message: "The stored Python symbol span ended before the full body; Satori extended it from source.",
            action: "Prefer the repaired span for reads and treat older relationship graph edges as suspect until reindexed.",
        };
    }
    if (code === "SEARCH_SYMBOL_SPAN_UNVERIFIED") {
        return {
            code,
            severity: "degraded",
            blocksUse: false,
            message: "Source validation could not confirm the stored Python symbol span, so open-symbol precision is degraded.",
            action: "Verify with direct read_file line windows or file_outline before trusting call_graph results for this symbol.",
        };
    }
    if (code === WARNING_CODES.SEARCH_DIRTY_WORKTREE_NOT_SYNCED) {
        return {
            code,
            severity: "caution",
            blocksUse: false,
            message: "Index freshness was checked, but currently dirty or untracked files may have changed after the last sync and may not be represented.",
            action: "Continue with Publication-backed evidence and inspect relevant dirty files directly; schedule manage_index sync when refreshed indexed evidence would materially help.",
        };
    }
    if (code === WARNING_CODES.SEARCH_DIRTY_FILE_EVIDENCE_UNAVAILABLE) {
        return {
            code,
            severity: "degraded",
            blocksUse: false,
            message: "A stale result from a dirty file was suppressed, but bounded current-source search could not replace it.",
            action: "Narrow the query and inspect the file directly with read_file; schedule manage_index sync later if refreshed indexed evidence would be useful.",
        };
    }
    if (code === WARNING_CODES.SEARCH_CHANGED_FILES_BOOST_SKIPPED) {
        return {
            code,
            severity: "info",
            blocksUse: false,
            message: "Changed-file ranking boost was skipped because the dirty file set is too large for a precise boost.",
            action: "Narrow the query with path: or sync the repo if changed-file recency should affect ranking.",
        };
    }
    if (code === WARNING_CODES.SOURCE_FRESHNESS_CHECKPOINT_UNAVAILABLE) {
        return {
            code,
            severity: "degraded",
            blocksUse: false,
            message: "Vector search is using the proven generation, but its durable source-freshness checkpoint is unavailable, so current-source freshness is unverified.",
            action: "Run manage_index reindex to restore the checkpoint; incremental sync remains disabled until then.",
        };
    }
    if (code === WARNING_CODES.SOURCE_FRESHNESS_UNVERIFIED) {
        return {
            code,
            severity: "degraded",
            blocksUse: false,
            message: "Vector search is using the proven generation, but watcher-backed source continuity is unavailable, so current-source freshness is unverified.",
            action: "Use the returned Publication-backed results with direct source verification when current-worktree parity matters; manage_index sync is optional maintenance to refresh indexed evidence.",
        };
    }
    if (code === WARNING_CODES.SOURCE_SERVED_FROM_INDEX_SNAPSHOT) {
        return {
            code,
            severity: "info",
            blocksUse: false,
            message: "Results come from the latest completed index. Live change tracking is not running for this workspace yet, so edits made after that index may not be reflected.",
            action: "Read a file directly when its exact current content matters; manage_index sync refreshes the index.",
        };
    }
    if (code === WARNING_CODES.SEARCH_TEXT_FALLBACK) {
        return {
            code, severity: "caution", blocksUse: false,
            message: "Index unavailable. Showing bounded, case-sensitive plain-text matches in current files.",
            action: "Retry after the rebuild for indexed search and navigation.",
        };
    }
    if (code === WARNING_CODES.SOURCE_CHANGES_PENDING) {
        return {
            code,
            severity: "caution",
            blocksUse: false,
            message: "Results from the previous index may be stale while changes are pending.",
            action: "Use Publication-backed evidence as historical index state and verify current source directly when current-worktree parity matters.",
        };
    }
    if (code === WARNING_CODES.FILTER_MUST_UNSATISFIED) {
        return {
            code,
            severity: "degraded",
            blocksUse: false,
            message: "The must: filter did not match any retained search result.",
            action: "Check the identifier spelling or remove must: to allow semantic discovery.",
        };
    }
    if (code === WARNING_CODES.MUST_NOT_SATISFIED_WITHIN_RETRIEVAL_BUDGET) {
        return {
            code,
            severity: "degraded",
            blocksUse: false,
            message: "The must: values were used as mandatory retrieval terms, but no candidate satisfied every must: value within the bounded retrieval budget.",
            action: "Check the identifier spelling, remove must:, or narrow the query; other matching files may exist beyond the retrieval budget.",
        };
    }
    if (code === WARNING_CODES.MUST_RESULTS_MAY_BE_INCOMPLETE_WITHIN_RETRIEVAL_BUDGET) {
        return {
            code,
            severity: "caution",
            blocksUse: false,
            message: "must: results may be incomplete: bounded must: retrieval could not guarantee full recall — the dedicated lane exhausted its candidate budget, was skipped because the result limit was already filled, or was unavailable or failed.",
            action: "Narrow the query or add path:/lang: constraints to reach more matching candidates.",
        };
    }
    if (code === WARNING_CODES.MUST_CONJUNCTIVE_RETRIEVAL_UNAVAILABLE) {
        return {
            code,
            severity: "degraded",
            blocksUse: false,
            message: "The active search backend cannot guarantee conjunctive (all-terms) lexical matching, so the dedicated must: retrieval lane was not run.",
            action: "Use must: values that are also good semantic queries, or switch to a backend that supports all-terms lexical retrieval.",
        };
    }
    if (code === WARNING_CODES.MUST_CONJUNCTIVE_RETRIEVAL_FAILED) {
        return {
            code,
            severity: "degraded",
            blocksUse: false,
            message: "The dedicated conjunctive must: retrieval lane failed before examining its candidate budget, so returned matches may be incomplete.",
            action: "Narrow the query or retry; the retrieval budget was not fully examined.",
        };
    }
    if (code === WARNING_CODES.RERANKER_FAILED) {
        const message = fallbackMessage !== undefined
            ? fallbackMessage
            : "The reranker failed, so results use retrieval ranking only.";
        return {
            code,
            severity: "degraded",
            blocksUse: false,
            message,
            action: fallbackMessage !== undefined
                ? "Check the model name and API key, then run satori reranker use voyage --model <name>."
                : "Retry once; if it recurs, use debugMode=ranking to inspect the reranker failure reason.",
        };
    }
    if (code === WARNING_CODES.RERANKER_INPUT_DEGRADED) {
        return {
            code,
            severity: "degraded",
            blocksUse: false,
            message: "Some candidates failed local document projection (source, span, or navigation evidence could not be verified), so the reranker scored a reduced candidate set. This is local projection degradation, not a reranker provider failure.",
            action: "Use debugMode=ranking to inspect hints.debugSearch.rerankerProjection failure reasons; run manage_index sync if the affected sources changed.",
        };
    }
    if (code === WARNING_CODES.RERANKER_CONTEXT_DEGRADED) {
        return {
            code,
            severity: "degraded",
            blocksUse: false,
            message: "Structural reranker context was omitted because the relationship publication does not match the sealed generation. Source- and symbol-backed documents remain usable, but relationship enrichment is not authoritative.",
            action: "Run manage_index reindex to rebuild authoritative relationship navigation.",
        };
    }
    if (code === WARNING_CODES.RERANKER_SKIPPED_INPUT) {
        return {
            code,
            severity: "degraded",
            blocksUse: false,
            message: "Fewer than two candidates survived local document projection, so reranking was skipped and retrieval order was preserved. This is local projection degradation, not a reranker provider failure.",
            action: "Use debugMode=ranking to inspect hints.debugSearch.rerankerProjection failure reasons; run manage_index sync if the affected sources changed.",
        };
    }
    if (code.startsWith("SEARCH_PASS_FAILED:")) {
        return {
            code,
            severity: "degraded",
            blocksUse: false,
            message: fallbackMessage || "A semantic retrieval pass failed; returned results may be incomplete.",
            action: "Use the recommended action for the best result, or retry with a narrower path:/must: query.",
        };
    }
    if (code.startsWith("SEARCH_RELATIONSHIP_NAVIGATION_UNAVAILABLE:")) {
        return {
            code,
            severity: "degraded",
            blocksUse: false,
            message: "Relationship-backed call graph navigation is unavailable or incompatible for these search results.",
            action: "Open the symbol first; use lexical search or tests to verify inbound impact.",
        };
    }
    if (code === WARNING_CODES.NAVIGATION_REINDEX_REQUIRED) {
        return {
            code,
            severity: "degraded",
            blocksUse: false,
            message: "The vector generation remains proven, but its local symbol or relationship navigation evidence is not authoritative.",
            action: "Run manage_index reindex for this codebase to rebuild authoritative navigation.",
        };
    }
    if (code === SEARCH_PARTIAL_INDEX_NAVIGATION_UNAVAILABLE_WARNING) {
        return {
            code,
            severity: "degraded",
            blocksUse: false,
            message: "Partial search data may exist, but deterministic navigation sidecars were not published.",
            action: "Use read_file spans for inspection; reindex only if the response asks for requires_reindex.",
        };
    }
    if (code === WARNING_CODES.SEARCH_INVALID_GROUP_TARGET_OMITTED) {
        return {
            code,
            severity: "degraded",
            blocksUse: false,
            message: "One or more grouped hits were omitted because their path, span, or score was not safe to publish.",
            action: "Use a narrower path: query or debug search evidence to inspect malformed backend metadata.",
        };
    }
    if (code === WARNING_CODES.SEARCH_RESULT_SET_NOT_CACHE_ADMISSIBLE) {
        return {
            code,
            severity: "caution",
            blocksUse: false,
            message: "The initial results are valid, but the complete frozen result set exceeds the continuation cache entry budget.",
            action: "Run a narrower search to create a pageable result set; no continuation handle was issued.",
        };
    }
    if (code === WARNING_CODES.SEARCH_RESULT_INDEX_NOT_ADMISSIBLE) {
        return {
            code,
            severity: "caution",
            blocksUse: false,
            message: "The full search results are valid, but the optional compact result index could not fit its UTF-8 response budget.",
            action: "Use the disclosed results and continue_search pages; no result order or group was removed to make room for the index.",
        };
    }
    if (code === WARNING_CODES.SEARCH_RAW_RESULTS_TRIMMED_TO_BYTE_BUDGET) {
        return {
            code,
            severity: "caution",
            blocksUse: false,
            message: "Lower-ranked raw chunks were dropped so the response fits its UTF-8 byte budget; the returned chunks keep their rank order.",
            action: "Use grouped results for pageable continuation, or narrow the query or scope to see the remaining chunks.",
        };
    }
    if (code.startsWith("SEARCH_PARTIAL_INDEX:")) {
        return {
            code,
            severity: "degraded",
            blocksUse: false,
            message: "The index was built from a partial indexing run; search results may be incomplete.",
            action: "Treat results as hints and verify with direct reads or tests before editing.",
        };
    }

    return {
        code,
        severity: "caution",
        blocksUse: false,
        message: fallbackMessage || "Search completed with a degraded condition.",
        action: "Inspect the result hints and verify with read_file before relying on this result.",
    };
}

export function buildOutlineSpanWarningCodes(repair: PythonSourceBackedSpanRepair | undefined): string[] {
    if (!repair) {
        return [];
    }
    const warnings: string[] = [];
    if (repair.startBeforeDefinition) {
        warnings.push("OUTLINE_SPAN_START_BEFORE_DEF");
    }
    if (repair.endTruncated) {
        warnings.push("OUTLINE_TRUNCATED_SYMBOL_SPAN");
    }
    if (repair.attempted && !repair.validated) {
        warnings.push("OUTLINE_SYMBOL_SPAN_UNVERIFIED");
    }
    return warnings;
}

export function buildSearchDebugSummary(
    debugHint: Pick<SearchDebugHint, "passesUsed" | "rankingProvenance" | "retrieval" | "rerank" | "changedCode"> | undefined,
    freshnessSummary: SearchFreshnessSummary,
): NonNullable<NonNullable<SearchResponseEnvelope["hints"]>["debugSummary"]> | undefined {
    if (!debugHint) {
        return undefined;
    }
    const passes = new Set(debugHint.passesUsed);
    const retrieval = passes.has("exact_registry")
        ? "exact_registry"
        : passes.has("live_path")
            ? "live_path"
            : passes.has("lexical_files")
                ? "tracked_lexical"
                : debugHint.rankingProvenance.semanticPassesUsed.join("+") || debugHint.retrieval.mode;
    const rerank = debugHint.rerank?.applied
        ? "applied"
        : debugHint.rerank?.skippedByExactPin
            ? "skipped_exact_pin"
            : debugHint.rerank?.skippedByIdentifierIntent
                ? "skipped_identifier_intent"
                : debugHint.rerank?.skippedByScopeDocs
                    ? "skipped_docs_scope"
                    : debugHint.rerank?.enabled === false
                        ? "skipped"
                        : "not_attempted";

    return {
        retrieval,
        freshness: freshnessSummary.syncMode,
        dirtyFiles: freshnessSummary.changedFileCount,
        rerank,
        ...(debugHint.changedCode?.truncated ? { changedCodeTruncated: true } : {}),
    };
}

/** Prefer plain preview reads when full symbol span would open a wall of code (L11/B2). */
export const OVERSIZED_SYMBOL_LINE_THRESHOLD = 200;
export const SEARCH_GROUP_PREVIEW_MAX_BYTES = 768;
export const SEARCH_DISPLAY_LABEL_MAX_BYTES = 160;
export const SEARCH_CALLER_TERM_MAX_BYTES = 96;
export const SEARCH_EVIDENCE_WINDOW_MAX_LINES = 40;

function symbolSpanLineCount(span: SearchSpan | undefined): number | null {
    if (!span || !Number.isFinite(span.startLine) || !Number.isFinite(span.endLine)) {
        return null;
    }
    return Math.max(0, Number(span.endLine) - Number(span.startLine) + 1);
}

function isOversizedSymbolSpan(span: SearchSpan | undefined): boolean {
    const lines = symbolSpanLineCount(span);
    return lines !== null && lines >= OVERSIZED_SYMBOL_LINE_THRESHOLD;
}

export function isValidSearchSpan(span: SearchSpan | undefined): span is SearchSpan {
    return Boolean(span)
        && Number.isSafeInteger(span?.startLine)
        && Number.isSafeInteger(span?.endLine)
        && Number(span?.startLine) > 0
        && Number(span?.endLine) >= Number(span?.startLine);
}

export function searchSpansEqual(left: SearchSpan, right: SearchSpan): boolean {
    return left.startLine === right.startLine && left.endLine === right.endLine;
}

export function searchSpanContains(container: SearchSpan, evidence: SearchSpan): boolean {
    return isValidSearchSpan(container)
        && isValidSearchSpan(evidence)
        && container.startLine <= evidence.startLine
        && evidence.endLine <= container.endLine;
}

export function boundSearchEvidenceSpan(span: SearchSpan): SearchSpan {
    return {
        startLine: span.startLine,
        endLine: Math.min(
            span.endLine,
            span.startLine + SEARCH_EVIDENCE_WINDOW_MAX_LINES - 1,
        ),
    };
}

function resolveSearchTargetAbsolutePath(
    codebaseRoot: string,
    relativeFile: string,
): string | undefined {
    if (
        !relativeFile
        || relativeFile.includes("\0")
        || path.isAbsolute(relativeFile)
        || path.win32.isAbsolute(relativeFile)
        || /^[A-Za-z]:/.test(relativeFile)
    ) {
        return undefined;
    }

    const normalizedFile = path.posix.normalize(relativeFile.replace(/\\/g, "/"));
    if (
        !normalizedFile
        || normalizedFile === ".."
        || normalizedFile.startsWith("../")
        || path.posix.isAbsolute(normalizedFile)
    ) {
        return undefined;
    }

    const resolvedRoot = path.resolve(codebaseRoot);
    const absolutePath = path.resolve(resolvedRoot, normalizedFile);
    const relativeToRoot = path.relative(resolvedRoot, absolutePath);
    if (
        relativeToRoot === ".."
        || relativeToRoot.startsWith(`..${path.sep}`)
        || path.isAbsolute(relativeToRoot)
    ) {
        return undefined;
    }
    return absolutePath;
}

export function buildSearchGroupRecommendedAction(
    codebaseRoot: string,
    result: SearchGroupResult,
    resultIndex?: number,
    intent?: SearchActionIntent,
    recommendedReadFormat?: RecommendedReadFormat,
): SearchRecommendedNextAction | undefined {
    if (!isValidSearchSpan(result.target.span)) {
        return undefined;
    }
    if (
        result.target.symbolId !== undefined
        && (result.target.symbolId.trim().length === 0 || result.target.symbolId !== result.target.symbolId.trim())
    ) {
        return undefined;
    }
    const absolutePath = resolveSearchTargetAbsolutePath(codebaseRoot, result.target.file);
    if (!absolutePath) {
        return undefined;
    }
    const readFormat = resolveRecommendedReadFormat(recommendedReadFormat);

    if (
        result.evidenceSpan
        && isValidSearchSpan(result.evidenceSpan)
        && (isOversizedSymbolSpan(result.target.span) || searchSpansEqual(result.target.span, result.evidenceSpan))
    ) {
        return {
            ...(resultIndex !== undefined ? { resultIndex } : {}),
            tool: "read_file",
            args: {
                path: absolutePath,
                codebaseRoot: path.resolve(codebaseRoot),
                start_line: result.evidenceSpan.startLine,
                end_line: result.evidenceSpan.endLine,
                ...(readFormat === "text" ? { format: "text" } : {}),
            },
            reason: "Open the matched source evidence before requesting more context.",
        };
    }

    if (typeof result.target.symbolId === "string" && result.target.symbolId.length > 0) {
        const query = intent?.semanticQuery.trim();
        const kind = result.symbolKind?.toLowerCase();
        // A bare container name only points back to its declaration as a lexical focus.
        const namedContainer = (kind === "class" || kind === "struct")
            && !!query && query === extractIdentifierFromSymbolLabel(result.displayLabel);
        const preset = intent?.referenceSeeking ? "call_context"
            : !intent?.declarationSeeking && (intent?.implementationSeeking || namedContainer)
                ? "implementation" : "definition";
        const focus = preset === "call_context" || (preset === "implementation" && !namedContainer);
        return {
            ...(resultIndex !== undefined ? { resultIndex } : {}),
            tool: "read_file",
            args: {
                path: absolutePath,
                mode: "plain",
                ...(readFormat === "text" ? { format: "text" } : {}),
                codebaseRoot: path.resolve(codebaseRoot),
                open_symbol: {
                    contractVersion: 2,
                    symbolId: result.target.symbolId,
                    context: {
                        preset,
                        ...(focus && query && query.length <= 512 ? { query } : {}),
                        ...(preset !== "definition" ? { include: { followDelegator: true } } : {}),
                    },
                },
            },
            reason: preset === "call_context"
                ? "Open symbol source and bounded call context for this reference search."
                : preset === "implementation"
                    ? "Open bounded implementation context focused on this search."
                    : "Open bounded symbol context for the highest-ranked concrete result.",
        };
    }

    return {
        ...(resultIndex !== undefined ? { resultIndex } : {}),
        tool: "read_file",
        args: {
            path: absolutePath,
            codebaseRoot: path.resolve(codebaseRoot),
            start_line: result.target.span.startLine,
            end_line: result.target.span.endLine,
            ...(readFormat === "text" ? { format: "text" } : {}),
        },
        reason: "Read the highest-ranked validated span before inferring symbol ownership.",
    };
}

const COARSE_CONTAINER_SYMBOL_KINDS = new Set([
    "file",
    "module",
    "namespace",
    "class",
    "struct",
    "interface",
    "type",
    "enum",
    "trait",
]);

const EXECUTABLE_IMPLEMENTATION_KINDS = new Set([
    "function",
    "method",
    "constructor",
]);

function isCoarseContainerResult(result: SearchGroupResult): boolean {
    if (typeof result.target.symbolId !== "string" || result.target.symbolId.trim().length === 0) {
        return true;
    }
    const kind = result.symbolKind?.toLowerCase() ?? "";
    return COARSE_CONTAINER_SYMBOL_KINDS.has(kind);
}

function resolveUnambiguousSameFileExecutableAction(
    codebaseRoot: string,
    results: SearchGroupResult[],
    firstActionableIndex: number,
    intent?: SearchActionIntent,
    recommendedReadFormat?: RecommendedReadFormat,
): SearchRecommendedNextAction | undefined {
    if (!intent?.implementationSeeking || intent.referenceSeeking || intent.declarationSeeking) {
        return undefined;
    }
    const first = results[firstActionableIndex];
    if (!first || !isCoarseContainerResult(first)) {
        return undefined;
    }

    const candidates: Array<{
        result: SearchGroupResult;
        action: SearchRecommendedNextAction;
    }> = [];
    for (let index = firstActionableIndex + 1; index < results.length; index += 1) {
        const candidate = results[index];
        if (!candidate || candidate.target.file !== first.target.file) {
            continue;
        }
        const kind = candidate.symbolKind?.toLowerCase() ?? "";
        if (!EXECUTABLE_IMPLEMENTATION_KINDS.has(kind)) {
            continue;
        }
        if (typeof candidate.target.symbolId !== "string" || candidate.target.symbolId.trim().length === 0) {
            continue;
        }
        const action = buildSearchGroupRecommendedAction(codebaseRoot, candidate, index, intent, recommendedReadFormat);
        if (!action || !("open_symbol" in action.args)) {
            continue;
        }
        candidates.push({ result: candidate, action });
    }

    if (candidates.length === 1) {
        return candidates[0].action;
    }
    const firstKind = first.symbolKind?.toLowerCase() ?? "";
    if (
        candidates.length > 1
        && firstKind !== ""
        && firstKind !== "file"
        && firstKind !== "module"
        && isValidSearchSpan(first.target.span)
    ) {
        const contained = candidates.filter(({ result }) => (
            isValidSearchSpan(result.target.span)
            && result.target.span.startLine >= first.target.span.startLine
            && result.target.span.endLine <= first.target.span.endLine
        ));
        if (contained.length === 1) {
            return contained[0].action;
        }
    }
    return undefined;
}

// A nested implementation match and its enclosing operation can both be
// independently source-backed. Use declaration spans, never preview windows,
// to offer the surrounding control flow when the leading container is weak.
function enclosingImplementation(results: SearchGroupResult[]): SearchGroupResult | undefined {
    const verified = results.filter(result => result.__sourceBackedQueryEvidence
        && result.target.symbolId && result.quality.owner === "high"
        && result.quality.semantic !== "low" && result.quality.semantic !== "unavailable"
        && EXECUTABLE_IMPLEMENTATION_KINDS.has(result.symbolKind?.toLowerCase() ?? "")
        && result.__declarationSpan && isValidSearchSpan(result.__declarationSpan));
    const child = verified[0];
    if (!child) return undefined;
    const owners = verified.filter(result => result.target.file === child.target.file
        && result.__declarationSpan!.startLine < child.__declarationSpan!.startLine
        && result.__declarationSpan!.endLine >= child.__declarationSpan!.endLine);
    return owners.length === 1 ? owners[0] : undefined;
}

export function buildTopRecommendedSearchAction(
    codebaseRoot: string,
    results: SearchGroupResult[],
    intent?: SearchActionIntent,
    recommendedReadFormat?: RecommendedReadFormat,
    frozenResults: SearchGroupResult[] = results,
): SearchRecommendedNextAction | undefined {
    const firstActionableIndex = results.findIndex(
        (result) => buildSearchGroupRecommendedAction(codebaseRoot, result, undefined, undefined, recommendedReadFormat) !== undefined,
    );
    if (firstActionableIndex < 0) {
        return undefined;
    }
    const executableAction = resolveUnambiguousSameFileExecutableAction(
        codebaseRoot,
        frozenResults,
        firstActionableIndex,
        intent,
        recommendedReadFormat,
    );
    if (executableAction?.resultIndex !== undefined && executableAction.resultIndex < results.length) {
        return executableAction;
    }
    const first = results[firstActionableIndex]!;
    if (!executableAction && intent?.implementationSeeking && !intent.referenceSeeking && !intent.declarationSeeking
        && isCoarseContainerResult(first) && first.quality.semantic === "low") {
        const owner = enclosingImplementation(frozenResults);
        if (owner) {
            const index = frozenResults.indexOf(owner);
            const action = buildSearchGroupRecommendedAction(codebaseRoot, owner,
                index < results.length ? index : undefined, intent, recommendedReadFormat);
            if (action?.args.open_symbol) {
                return { ...action, reason: "Read the enclosing implementation to see how the matched helper participates in the operation." };
            }
        }
    }
    return buildSearchGroupRecommendedAction(codebaseRoot, results[firstActionableIndex], firstActionableIndex, intent, recommendedReadFormat);
}

export function buildTopRecommendedRawSearchAction(
    codebaseRoot: string,
    results: SearchChunkResult[],
    recommendedReadFormat?: RecommendedReadFormat,
): SearchRecommendedNextAction | undefined {
    const first = results[0];
    if (!first) {
        return undefined;
    }
    const absolutePath = resolveSearchTargetAbsolutePath(codebaseRoot, first.file);
    if (!absolutePath || !isValidSearchSpan(first.span)) {
        return undefined;
    }
    const readFormat = resolveRecommendedReadFormat(recommendedReadFormat);
    return {
        resultIndex: 0,
        tool: "read_file",
        args: {
            path: absolutePath,
            codebaseRoot: path.resolve(codebaseRoot),
            start_line: first.span.startLine,
            end_line: first.span.endLine,
            ...(readFormat === "text" ? { format: "text" } : {}),
        },
        reason: "Open the top raw chunk before inferring ownership from ungrouped search results.",
    };
}

/**
 * Build a must: identifier query for empty inbound graph verification.
 * Never feeds raw multi-token labels into must: (operator tokenizer is whitespace-based).
 */
export function buildInboundVerificationSearchQuery(input: {
    symbolName?: string;
    symbolLabel?: string;
    symbolId?: string;
    file?: string;
}): { query: string; pathFilterIncluded: boolean } {
    const symbolName = input.symbolName?.trim();
    const identifier =
        (symbolName && !/\s/.test(symbolName) ? symbolName : undefined)
        || extractIdentifierFromSymbolLabel(input.symbolLabel)
        || extractIdentifierFromSymbolLabel(input.symbolId);
    if (!identifier) {
        return { query: "", pathFilterIncluded: false };
    }
    const base = `must:${identifier} ${identifier}`;
    const file = input.file?.trim() ?? "";
    const isSafeRepoRelativePath =
        file.length > 0
        && !file.startsWith("/")
        && !file.includes("://")
        && !file.includes("..")
        && !/\s/.test(file);
    if (isSafeRepoRelativePath) {
        return { query: `${base} path:${file}`, pathFilterIncluded: true };
    }
    return { query: base, pathFilterIncluded: false };
}

export function extractIdentifierFromSymbolLabel(label: string | null | undefined): string | undefined {
    if (!label) {
        return undefined;
    }
    const kindMatch = label.match(/\b(?:(?:export|default|public|private|protected|static|readonly)\s+)*(?:async\s+)?(?:function|method|def|class|const|let|var|variable|interface|type|symbol)\s+([A-Za-z_$][\w$]*)/);
    if (kindMatch) {
        return kindMatch[1];
    }
    const keywordLike = new Set([
        "export",
        "default",
        "public",
        "private",
        "protected",
        "static",
        "readonly",
        "async",
        "function",
        "method",
        "def",
        "class",
        "const",
        "let",
        "var",
        "interface",
        "type",
        "symbol",
    ]);
    const identifiers = label.match(/\b[A-Za-z_$][\w$]*\b/g) || [];
    return identifiers.find((identifier) => !keywordLike.has(identifier));
}

export function buildMissingSymbolSourceSearchHint(
    codebaseRoot: string,
    file: string,
    symbolLabel?: string,
): { recommendedNextAction?: SearchRecommendedNextAction } {
    const identifier = extractIdentifierFromSymbolLabel(symbolLabel);
    if (!identifier || symbolLabel?.trim().split(/\s+/).at(-1) !== identifier) {
        return {};
    }
    const query = `path:${JSON.stringify(file)} must:${JSON.stringify(identifier)}`;
    // Offer the handoff only if the bounded query parser preserves both restrictions.
    const operators = parseSearchOperators(query);
    if (operators.path[0] !== file || operators.must[0] !== identifier) {
        return {};
    }
    return {
        recommendedNextAction: {
            tool: "search_codebase",
            args: { path: codebaseRoot, query, scope: "mixed" },
            reason: "Search this file for the requested identifier in source.",
        },
    };
}

export function buildCallerSearchTerm(candidate: string | null | undefined): string | undefined {
    const normalized = candidate?.trim();
    if (!normalized || !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(normalized)) {
        return undefined;
    }
    return Buffer.byteLength(normalized, "utf8") <= SEARCH_CALLER_TERM_MAX_BYTES
        ? normalized
        : undefined;
}

export function buildSearchGraphNavigation(
    callGraphHint: CallGraphHint,
    callerCandidate?: string,
    unavailableReasonOverride?: SearchNavigationUnavailableReasonV2,
): SearchGraphNavigationV2 {
    if (unavailableReasonOverride) {
        return { graph: unavailableReasonOverride };
    }
    if (!callGraphHint.supported) {
        return { graph: callGraphHint.reason };
    }
    const callerSearchTerm = buildCallerSearchTerm(callerCandidate);
    return {
        graph: "ready",
        inbound: "verify",
        ...(callerSearchTerm ? { callerSearchTerm } : {}),
    };
}

export function truncateSearchUtf8(
    value: string,
    requestedMaxBytes: number,
    marker = "...",
): string {
    const maxBytes = Math.max(0, Math.floor(requestedMaxBytes));
    if (Buffer.byteLength(value, "utf8") <= maxBytes) {
        return value;
    }
    const markerBytes = Buffer.byteLength(marker, "utf8");
    if (markerBytes > maxBytes) {
        return "";
    }
    let result = "";
    let usedBytes = 0;
    for (const character of value) {
        const characterBytes = Buffer.byteLength(character, "utf8");
        if (usedBytes + characterBytes + markerBytes > maxBytes) {
            break;
        }
        result += character;
        usedBytes += characterBytes;
    }
    return `${result}${marker}`;
}

export function buildDisplaySymbolLabel(input: {
    symbolLabel?: string | null;
    symbolKind?: string;
    relativePath: string;
    span: SearchSpan;
    content?: string;
}): string {
    const normalizedLabel = normalizeSearchSymbolLabel(input.symbolLabel);
    if (normalizedLabel) {
        return truncateSearchUtf8(normalizedLabel, SEARCH_DISPLAY_LABEL_MAX_BYTES);
    }
    const content = input.content || "";
    const declaration = content.match(/\b(?:async\s+)?(?:function|def|class|const|let|var|interface|type)\s+([A-Za-z_$][\w$]*)/);
    if (declaration) {
        return truncateSearchUtf8(
            `${input.symbolKind || "symbol"} ${declaration[1]}`,
            SEARCH_DISPLAY_LABEL_MAX_BYTES,
        );
    }
    return truncateSearchUtf8(
        `${input.symbolKind || "symbol"} ${input.relativePath}:${Math.max(1, input.span.startLine)}`,
        SEARCH_DISPLAY_LABEL_MAX_BYTES,
    );
}

export function normalizeSearchSymbolLabel(label: string | null | undefined): string | undefined {
    if (typeof label !== "string") {
        return undefined;
    }
    let normalized = Array.from(label, (character) => {
        const code = character.charCodeAt(0);
        return code <= 31 || code === 127 ? " " : character;
    }).join("")
        .replace(/\s+/g, " ")
        .trim()
        .replace(/\s*\{\s*$/, "");
    if (normalized.length === 0) {
        return undefined;
    }

    const unmatchedParen = (normalized.match(/\(/g) || []).length > (normalized.match(/\)/g) || []).length;
    if (unmatchedParen) {
        const declaration = normalized.match(/\b((?:async\s+)?(?:function|method|def|class|const|let|var|interface|type))\s+([A-Za-z_$][\w$]*)/);
        if (declaration) {
            return `${declaration[1].replace(/\s+/g, " ")} ${declaration[2]}`;
        }
        normalized = normalized.replace(/\s*\([^)]*$/, "").trim();
    }

    return normalized.length > 0 ? normalized : undefined;
}

export function buildSearchGroupPreview(symbolLabel: string, content: string, previewMaxBytes: number): string {
    const normalizedLabel = normalizeSearchSymbolLabel(symbolLabel) || symbolLabel;
    const labelIdentifier = extractIdentifierFromSymbolLabel(normalizedLabel);
    const previewLines: string[] = [];
    const seen = new Set<string>();
    let skippingSignatureContinuation = false;

    for (const rawLine of content.split(/\r\n?|\n/)) {
        const line = normalizeSearchPreviewLine(rawLine);
        // A chunk can begin midway through the last argument of a call.
        if (!line || isSearchPreviewNoiseLine(line) || (!previewLines.length && /^[\w$]+\)+;?$/.test(line))) {
            continue;
        }
        if (skippingSignatureContinuation) {
            if (isSearchPreviewSignatureContinuationLine(line)) {
                if (isSearchPreviewSignatureContinuationEndLine(line)) {
                    skippingSignatureContinuation = false;
                }
                continue;
            }
            skippingSignatureContinuation = false;
        }
        const key = line.toLowerCase();
        if (seen.has(key)) {
            continue;
        }

        const lineIdentifier = extractIdentifierFromSymbolLabel(line);
        if (lineIdentifier && labelIdentifier && lineIdentifier !== labelIdentifier && isSearchPreviewNeighborDeclarationLine(line) && previewLines.length > 0) {
            break;
        }
        if (lineIdentifier && labelIdentifier && lineIdentifier === labelIdentifier && isSearchPreviewPureDuplicateDeclarationLine(line)) {
            if (isSearchPreviewOpenSignatureLine(line)) {
                skippingSignatureContinuation = true;
            }
            seen.add(key);
            continue;
        }

        previewLines.push(line);
        seen.add(key);
        if (previewLines.length >= 5) {
            break;
        }
    }

    return truncateSearchUtf8(
        previewLines.join("\n"),
        Math.min(SEARCH_GROUP_PREVIEW_MAX_BYTES, previewMaxBytes),
    );
}

function normalizeSearchPreviewLine(line: string): string {
    return line
        .replace(/\s+/g, " ")
        .replace(/^\s+|\s+$/g, "")
        .replace(/\s+([,;:)\]}])/g, "$1")
        .replace(/([({\[])\s+/g, "$1");
}

function isSearchPreviewNoiseLine(line: string): boolean {
    return line.length === 0
        || /^[@#]\s*$/.test(line)
        || /^@/.test(line)
        || /^(?:\/\/|\/\*|\*\/|\*|#)\s*$/.test(line)
        || /^[{}()[\],;]+$/.test(line);
}

function isSearchPreviewDeclarationLine(line: string): boolean {
    return /^\s*(?:export\s+)?(?:async\s+)?(?:function|def|class|const|let|var|interface|type)\s+[A-Za-z_$][\w$]*/.test(line)
        || /^\s*(?:(?:public|private|protected)\s+)?(?:async\s+)?[A-Za-z_$][\w$]*\s*\([^)]*\)\s*\{\s*$/.test(line);
}

function isSearchPreviewOpenSignatureLine(line: string): boolean {
    const openParens = (line.match(/\(/g) || []).length;
    const closeParens = (line.match(/\)/g) || []).length;
    return openParens > closeParens || /\(\s*$/.test(line);
}

function isSearchPreviewSignatureContinuationLine(line: string): boolean {
    return isSearchPreviewSignatureContinuationEndLine(line)
        || /^(?:\.\.\.)?[A-Za-z_$][\w$]*\??(?:\s*:\s*[^,=]+)?(?:\s*=\s*[^,]+)?[,]?$/.test(line)
        || /^\*{1,2}[A-Za-z_$][\w$]*(?:\s*=\s*[^,]+)?[,]?$/.test(line);
}

function isSearchPreviewSignatureContinuationEndLine(line: string): boolean {
    return /^\)\s*(?:(?:->|=>)\s*[^:{]+)?\s*[:{,;]?$/.test(line);
}

function isSearchPreviewNeighborDeclarationLine(line: string): boolean {
    return /^\s*(?:export\s+)?(?:async\s+)?(?:function|def|class|interface|type)\s+[A-Za-z_$][\w$]*/.test(line)
        || /^\s*(?:(?:public|private|protected)\s+)?(?:async\s+)?[A-Za-z_$][\w$]*\s*\([^)]*\)\s*\{\s*$/.test(line);
}

function isSearchPreviewPureDuplicateDeclarationLine(line: string): boolean {
    if (!isSearchPreviewDeclarationLine(line)) {
        return false;
    }
    return !/\breturn\b/.test(line)
        && !/=>/.test(line)
        && !/=\s*[^=>]/.test(line)
        && !/["'`]/.test(line)
        && !/\b[A-Z][A-Z0-9_]{2,}\b/.test(line);
}
