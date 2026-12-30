import { getLanguageIdFromFilename, type PublicationRef } from "@satori-code/core";
import { invocationJsonHeadroom } from "../telemetry/invocation.js";
import { visitRepositorySourceCandidates } from "./auto-index-policy.js";
import { findSearchLiteralOccurrences, LITERAL_SCAN_MAX_FILES, type LiteralRequest } from "./search-literal-occurrences.js";
import { buildLiteralSearchResponse } from "./search-literal-response.js";
import type { SearchQuerySupport } from "./search-query-support.js";
import { resolveRequestedSearchSubdirectory } from "./search-requested-scope.js";
import { selectSearchPublicationFiles } from "./search-retrieval-scope.js";
import type { SearchRequestInput } from "./search-types.js";
import type { SessionWorkspacePolicy } from "./session-workspace-policy.js";
import { WARNING_CODES } from "./warnings.js";

// Reuse repository admission and descriptor-bound literal reads. No publication,
// symbol identity or completeness claim can be inferred from this scan.
export async function searchRebuildFallback(options: {
    root: string;
    workspacePolicy: SessionWorkspacePolicy;
    policy?: PublicationRef["publication"]["policy"];
    input: SearchRequestInput;
    literalRequest?: LiteralRequest;
    parsedOperators: ReturnType<SearchQuerySupport["parseSearchOperators"]>;
    querySupport: Pick<SearchQuerySupport, "parseSearchOperators" | "pathMatchesAnyPattern" | "tokenMatchesAnyField">;
    navigationHelpers: Parameters<typeof buildLiteralSearchResponse>[0]["navigationHelpers"];
    signal?: AbortSignal;
}) {
    const { root, workspacePolicy, input, querySupport, literalRequest, policy, signal } = options;
    signal?.throwIfAborted();
    if (workspacePolicy.authorizeRoot(root).canonicalPath !== root) return;
    const operators = literalRequest
        ? querySupport.parseSearchOperators(literalRequest.operatorQuery ?? "") : options.parsedOperators;
    const phrase = operators.semanticQuery.trim().replace(/^"([^"]+)"$/, "$1");
    if (!literalRequest && !phrase) return;
    const files: { path: string; language: string }[] = [];
    let extensions: ReadonlySet<string> = new Set();
    const requestedSubdirectory = resolveRequestedSearchSubdirectory({ indexedRoot: root, requestedPath: input.path });
    const status = visitRepositorySourceCandidates(root, {
        customIgnorePatterns: policy?.customIgnorePatterns,
        customExtensions: policy?.customExtensions,
        visit(file, supported) {
            const [selected] = selectSearchPublicationFiles({
                files: [{ path: file, language: getLanguageIdFromFilename(file) }],
                scope: input.scope, parsedOperators: operators, requestedSubdirectory,
                matchesPath: (candidate, patterns) => querySupport.pathMatchesAnyPattern(candidate, patterns),
            });
            if (!selected) return true;
            if (files.length >= LITERAL_SCAN_MAX_FILES) return false;
            extensions = supported;
            files.push(selected);
            return true;
        },
    }, 1000);
    if (files.length === 0) return;
    const scan = await findSearchLiteralOccurrences({
        root, workspacePolicy, files: [], additions: { files, extensions: [...extensions] },
        request: literalRequest ?? { kind: "quoted", phrases: [phrase], phrasesTruncated: false },
        publicationId: null, publishedSource: new Map(), signal,
        literalOutput: input.literalOutput, limit: Math.min(input.limit, input.disclosureLimit ?? input.limit),
        groupBy: input.resultMode === "grouped" ? input.groupBy : undefined,
        accepts: (file, content, truncated) => {
            if (truncated && (operators.must.length || operators.exclude.length)) return undefined;
            const matches = (token: string) => querySupport.tokenMatchesAnyField(token, [file, content]);
            return operators.must.every(matches) && !operators.exclude.some(matches);
        },
    });
    signal?.throwIfAborted();
    if (scan.coverage.unavailableReason || scan.coverage.inspectedFiles === 0) return;
    if (status !== "complete") {
        scan.coverage.inspectionStatus = "partial";
        if (status === "budget_exceeded") scan.coverage.cappedByFiles = true;
        scan.coverage.eligibleFiles = null;
        scan.coverage.skippedFiles = null;
    }
    return buildLiteralSearchResponse({
        ...input, codebaseRoot: root, absolutePath: input.path, debugMode: input.debugMode ?? "none",
        scan, navigationState: { relationshipReady: false }, navigationHelpers: options.navigationHelpers,
        freshnessDecision: { mode: "read_only", checkedAt: new Date().toISOString(), thresholdMs: 0 },
        freshnessSummary: {
            syncMode: "read_only", lastSyncAt: null, changedFileCount: 0, gitDirtyFilesConsidered: false,
            changedFilesBoostApplied: false, changedFilesBoostSkippedForLargeChangeSet: false,
        },
        warnings: [WARNING_CODES.SEARCH_TEXT_FALLBACK], includeResultIndex: input.includeResultIndex === true,
        maxResponseBytes: 32768 - invocationJsonHeadroom(),
    });
}
