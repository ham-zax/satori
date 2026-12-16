import { buildRegistrySymbolCallGraphHint, type SearchNavigationHelpers, type SearchNavigationState } from "./search-navigation.js";
import { buildSearchGraphNavigation } from "./search-response-helpers.js";
import { buildGroupedSearchEnvelope, buildRawSearchEnvelope } from "./search-response-envelopes.js";
import { literalCoverageForDelivery, type LiteralScan } from "./search-literal-occurrences.js";
import type { SearchChunkResult, SearchGroupResult, SearchResponseEnvelope } from "./search-types.js";
import type { SearchResponseCommonInput } from "./search-response-envelopes.js";
import { WARNING_CODES } from "./warnings.js";

export function buildLiteralSearchResponse(input: SearchResponseCommonInput & {
    literalOutput?: "count" | "files";
    scan: LiteralScan;
    navigationState: SearchNavigationState;
    navigationHelpers: SearchNavigationHelpers;
    resultMode: "grouped" | "raw";
    includeResultIndex: boolean;
    maxResponseBytes: number;
}): SearchResponseEnvelope {
    const build = (count: number): SearchResponseEnvelope => {
        const occurrences = input.scan.occurrences.slice(0, count);
        const common = {
            ...input,
            warnings: [...new Set([
                ...input.warnings,
                ...(input.includeResultIndex ? [WARNING_CODES.SEARCH_RESULT_INDEX_NOT_ADMISSIBLE] : []),
            ])],
        };
        let envelope: SearchResponseEnvelope;
        if (input.resultMode === "grouped") {
            const results: SearchGroupResult[] = occurrences.map(hit => {
                const { owner } = hit;
                return {
                    target: owner
                        ? { file: hit.file, symbolId: owner.symbolInstanceId, span: owner.span }
                        : { file: hit.file, span: hit.span },
                    displayLabel: owner ? owner.label : `${hit.file}:${hit.span.startLine} (literal occurrence)`,
                    ...(owner ? { symbolKind: owner.kind } : {}),
                    language: hit.language,
                    quality: { owner: owner ? "high" : "low", semantic: "unavailable" },
                    preview: hit.preview, evidenceSpan: hit.span,
                    navigation: owner
                        ? buildSearchGraphNavigation(buildRegistrySymbolCallGraphHint(
                            owner, hit.file, input.navigationState, input.navigationHelpers,
                        ), owner.name, input.warnings.includes("SEARCH_PARTIAL_INDEX_NAVIGATION_UNAVAILABLE")
                            ? "partial_index_navigation_unavailable" : undefined)
                        : { graph: "missing_symbol" },
                    literalEvidence: hit.literalEvidence,
                    __groupId: input.groupBy === "file" ? hit.file : owner?.symbolInstanceId
                        ?? `${hit.file}:${hit.literalEvidence.startByte}:${hit.literalEvidence.endByte}`,
                    __candidateIds: [], __exactLexicalMatch: true,
                };
            });
            envelope = buildGroupedSearchEnvelope({ ...common, results });
            if (input.literalOutput) {
                for (const [index, result] of envelope.results.entries()) {
                    if (!("preview" in result)) continue;
                    result.preview = "";
                    delete result.literalEvidence;
                    if (input.literalOutput === "count") result.matchCount = occurrences[index].matchCount;
                }
            }
        } else {
            const results: SearchChunkResult[] = occurrences.map(hit => ({
                kind: "chunk", file: hit.file, span: hit.span, language: hit.language,
                content: hit.preview, score: 1, stalenessBucket: "unknown",
                literalEvidence: hit.literalEvidence,
            }));
            envelope = buildRawSearchEnvelope({ ...common, results });
        }
        const represented = input.literalOutput
            ? occurrences.reduce((sum, hit) => sum + (hit.matchCount ?? 0), 0) : occurrences.length;
        const coverage = literalCoverageForDelivery(input.scan.coverage, represented);
        return {
            ...envelope,
            ...(input.literalOutput ? { literalOutput: input.literalOutput } : {}),
            hints: { ...envelope.hints, version: 1, literalCoverage: coverage },
            ...(coverage.status === "partial" ? {
                message: coverage.unavailableReason
                    ? "Literal source inspection unavailable: " + coverage.unavailableReason + ". No source-scan cursor is available."
                    : [
                        "Literal coverage is partial.",
                        ...(coverage.invalidatedFiles > 0 ? ["Files changed during inspection and their matches were removed."] : []),
                        ...(coverage.inspectionStatus === "partial" ? ["Narrow path/lang/scope to reduce the inspection scope."] : []),
                        ...(coverage.resultsTruncated ? ["Increase limit/disclosureLimit for omitted matches. Raw mode enumerates repeated occurrences."] : []),
                        "No source-scan cursor is available.",
                    ].join(" "),
            } : {}),
        };
    };
    // Size the actual envelope, including occurrence metadata and coverage.
    // Do not truncate a verified phrase, or silently discard omitted counts.
    let low = 0;
    let high = input.scan.occurrences.length;
    let best = build(0);
    while (low <= high) {
        const mid = Math.floor((low + high) / 2);
        const candidate = build(mid);
        if (Buffer.byteLength(JSON.stringify(candidate), "utf8") <= input.maxResponseBytes) {
            best = candidate;
            low = mid + 1;
        } else {
            high = mid - 1;
        }
    }
    if (Buffer.byteLength(JSON.stringify(best), "utf8") > input.maxResponseBytes) {
        return {
            ...best,
            status: "not_ready",
            code: "SEARCH_RESULT_SET_PAGE_TOO_LARGE",
            query: "",
            message: "The literal response metadata exceeds the byte budget. Use a shorter query.",
        };
    }
    return best;
}
