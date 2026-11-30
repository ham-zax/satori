import { buildGroupedSearchEnvelope, buildRawSearchEnvelope } from "./search-response-envelopes.js";
import { literalCoverageForDelivery, type LiteralScan } from "./search-literal-occurrences.js";
import type { SearchChunkResult, SearchGroupResult, SearchResponseEnvelope } from "./search-types.js";
import type { SearchResponseCommonInput } from "./search-response-envelopes.js";
import { WARNING_CODES } from "./warnings.js";

export function buildLiteralSearchResponse(input: SearchResponseCommonInput & {
    scan: LiteralScan;
    resultMode: "grouped" | "raw";
    includeResultIndex: boolean;
    maxResponseBytes: number;
}): SearchResponseEnvelope {
    // These are observed text locations, not inferred current symbol owners.
    // A dirty file never receives a stale registry symbol ID or graph hint.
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
            const results: SearchGroupResult[] = occurrences.map(hit => ({
                target: { file: hit.file, span: hit.span },
                displayLabel: `${hit.file}:${hit.span.startLine} (literal occurrence)`,
                language: hit.language, quality: { owner: "low", semantic: "unavailable" },
                preview: hit.preview, evidenceSpan: hit.span,
                navigation: { graph: "missing_symbol" },
                literalEvidence: hit.literalEvidence,
                __groupId: `${hit.file}:${hit.literalEvidence.startByte}`,
                __candidateIds: [], __exactLexicalMatch: true,
            }));
            envelope = buildGroupedSearchEnvelope({ ...common, results });
        } else {
            const results: SearchChunkResult[] = occurrences.map(hit => ({
                kind: "chunk", file: hit.file, span: hit.span, language: hit.language,
                content: hit.preview, score: 1, stalenessBucket: "unknown",
                literalEvidence: hit.literalEvidence,
            }));
            envelope = buildRawSearchEnvelope({ ...common, results });
        }
        const coverage = literalCoverageForDelivery(input.scan.coverage, occurrences.length);
        return {
            ...envelope,
            hints: { ...envelope.hints, version: 1, literalCoverage: coverage },
            ...(coverage.status === "partial" ? {
                message: coverage.unavailableReason
                    ? "Literal source inspection unavailable: " + coverage.unavailableReason + ". No source-scan cursor is available."
                    : "Literal coverage is partial. Narrow path/lang/scope or increase limit/disclosureLimit for omitted matches. Raw mode enumerates repeated occurrences. No source-scan cursor is available.",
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
