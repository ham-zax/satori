import { defaultSearchFormat } from "../core/search-format.js";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { requireAbsoluteFilesystemPath } from "../utils.js";
import {
    McpTool,
    MissingProviderConfigIssue,
    ToolContext,
    ToolResponse,
    formatZodError,
} from "./types.js";
import { resolveSearchFlags } from "../core/search-flags.js";
import { resolveLiteralRequest } from "../core/search-literal-occurrences.js";
import { canResolveRegistryQuery } from "../core/search/exact-registry.js";
import { emitSearchTelemetry } from "../telemetry/search.js";
import { boundSerializedRawSearchResponse } from "../core/search-response-envelopes.js";
import { renderSearchResponseText } from "../core/search-text-renderer.js";
import {
    classifyVectorBackendError,
    formatSearchProviderConfigError,
    formatSearchVectorBackendError,
    isMissingProviderConfigIssue
} from "./setup-errors.js";
import {
    buildSearchQueryPlan,
    parseSearchOperators,
} from "../core/search-query-planning.js";
import {
    SEARCH_ALT_TERMS_MAX,
    SEARCH_ALT_TERMS_STRING_MAX_CHARS,
    SEARCH_ALT_TERMS_TERM_MAX_CHARS,
    SEARCH_DEFAULT_DISCLOSURE_LIMIT,
    SEARCH_MAX_DIAGNOSTIC_CANDIDATES,
} from "../core/search-constants.js";
import {
    WorkspaceAuthorizationError,
    type AuthorizedWorkspacePath,
} from "../core/session-workspace-policy.js";

interface SearchDiagnostics {
    status?: string;
    resultsBeforeFilter: number;
    resultsAfterFilter: number;
    excludedByIgnore: number;
    resultsReturned: number;
    freshnessMode?: string;
    searchPassCount?: number;
    searchPassSuccessCount?: number;
    searchPassFailureCount?: number;
    rerankerAttempted?: boolean;
    rerankerUsed?: boolean;
    routeKind?: string;
    retrievalMode?: string;
    semanticSearchAttempts?: number;
    embeddingCallsByCurrentContract?: number;
    denseQueriesByCurrentContract?: number;
    sparseQueriesByCurrentContract?: number;
    rerankerCalls?: number;
    rerankerCandidates?: number;
    rerankerInputBytes?: number;
    candidatesWithSemanticEvidence?: number;
    candidatesWithLexicalEvidence?: number;
    candidatesWithCurrentSourceEvidence?: number;
    semanticExpansionAttempted?: boolean;
    semanticExpansionReason?: string;
}

type PublicSearchDebugMode = "none" | "summary" | "ranking" | "freshness" | "full";

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null;
}

function getProfile(ctx: ToolContext): string {
    return ctx.capabilities.getEmbeddingLocality();
}

function getErrorMessage(response: ToolResponse): string {
    const text = response.content?.[0]?.text;
    if (typeof text === "string" && text.trim().length > 0) {
        return text;
    }
    return "Unknown error";
}

export function getResponseBytes(response: ToolResponse): number {
    const text = response.content
        ?.map((part) => typeof part.text === "string" ? part.text : "")
        .join("") ?? "";
    return Buffer.byteLength(text, "utf8");
}

function safeNumber(value: unknown, fallback = 0): number {
    if (typeof value !== "number" || !Number.isFinite(value)) {
        return fallback;
    }
    return value;
}

function searchStatus(value: unknown): string | undefined {
    return typeof value === "string" && ["ok", "not_ready", "not_indexed", "requires_reindex", "error"].includes(value)
        ? value : undefined;
}

function getReturnedPage(response: ToolResponse) {
    const text = response.content?.[0]?.text;
    if (typeof text !== "string") return null;

    try {
        const parsed = JSON.parse(text);
        if (!isRecord(parsed) || !Array.isArray(parsed.results)) return null;
        return { count: parsed.results.length, status: searchStatus(parsed.status) };
    } catch {
        return null;
    }
}

/**
 * Replace a JSON envelope payload with its compact text rendering. Parses
 * defensively: non-JSON payloads pass through untouched, and no
 * `structuredContent` is carried into the text response.
 */
export function renderResponseAsText(response: ToolResponse): ToolResponse {
    const first = response.content?.[0];
    if (!first || typeof first.text !== "string") {
        return response;
    }
    let rendered: string;
    try {
        rendered = renderSearchResponseText(JSON.parse(first.text) as unknown);
    } catch {
        return response;
    }
    const copy: ToolResponse = { ...response };
    delete copy.structuredContent;
    return {
        ...copy,
        content: [{ ...first, text: rendered }, ...response.content.slice(1)],
    };
}

function extractDiagnostics(response: ToolResponse): SearchDiagnostics {
    const fallback: SearchDiagnostics = {
        resultsBeforeFilter: 0,
        resultsAfterFilter: 0,
        excludedByIgnore: 0,
        resultsReturned: 0,
    };

    const responseMeta = isRecord(response.meta) ? response.meta : null;
    const metaDiagnostics = responseMeta && isRecord(responseMeta.searchDiagnostics)
        ? responseMeta.searchDiagnostics
        : null;
    if (metaDiagnostics) {
        const afterFilter = safeNumber(metaDiagnostics.resultsAfterFilter, 0);
        const page = getReturnedPage(response);
        return {
            resultsBeforeFilter: safeNumber(metaDiagnostics.resultsBeforeFilter, afterFilter),
            resultsAfterFilter: afterFilter,
            excludedByIgnore: safeNumber(metaDiagnostics.excludedByIgnore, 0),
            status: page?.status,
            resultsReturned: page?.count ?? afterFilter,
            freshnessMode: typeof metaDiagnostics.freshnessMode === "string" ? metaDiagnostics.freshnessMode : undefined,
            searchPassCount: safeNumber(metaDiagnostics.searchPassCount, 0),
            searchPassSuccessCount: safeNumber(metaDiagnostics.searchPassSuccessCount, 0),
            searchPassFailureCount: safeNumber(metaDiagnostics.searchPassFailureCount, 0),
            rerankerAttempted: metaDiagnostics.rerankerAttempted === true,
            rerankerUsed: metaDiagnostics.rerankerUsed === true,
            routeKind: typeof metaDiagnostics.routeKind === "string" ? metaDiagnostics.routeKind : undefined,
            retrievalMode: typeof metaDiagnostics.retrievalMode === "string" ? metaDiagnostics.retrievalMode : undefined,
            semanticSearchAttempts: safeNumber(metaDiagnostics.semanticSearchAttempts, 0),
            embeddingCallsByCurrentContract: safeNumber(metaDiagnostics.embeddingCallsByCurrentContract, 0),
            denseQueriesByCurrentContract: safeNumber(metaDiagnostics.denseQueriesByCurrentContract, 0),
            sparseQueriesByCurrentContract: safeNumber(metaDiagnostics.sparseQueriesByCurrentContract, 0),
            rerankerCalls: safeNumber(metaDiagnostics.rerankerCalls, 0),
            rerankerCandidates: safeNumber(metaDiagnostics.rerankerCandidates, 0),
            rerankerInputBytes: safeNumber(metaDiagnostics.rerankerInputBytes, 0),
            candidatesWithSemanticEvidence: safeNumber(metaDiagnostics.candidatesWithSemanticEvidence, 0),
            candidatesWithLexicalEvidence: safeNumber(metaDiagnostics.candidatesWithLexicalEvidence, 0),
            candidatesWithCurrentSourceEvidence: safeNumber(metaDiagnostics.candidatesWithCurrentSourceEvidence, 0),
            semanticExpansionAttempted: metaDiagnostics.semanticExpansionAttempted === true,
            semanticExpansionReason: typeof metaDiagnostics.semanticExpansionReason === "string"
                ? metaDiagnostics.semanticExpansionReason
                : undefined,
        };
    }

    const text = response.content?.[0]?.text;
    if (typeof text !== "string") {
        return fallback;
    }

    try {
        const parsed = JSON.parse(text);
        const parsedRecord = isRecord(parsed) ? parsed : null;
        const results = Array.isArray(parsedRecord?.results) ? parsedRecord.results.length : 0;
        const freshnessDecision = isRecord(parsedRecord?.freshnessDecision) ? parsedRecord.freshnessDecision : null;
        const hints = isRecord(parsedRecord?.hints) ? parsedRecord.hints : null;
        const debugSearch = isRecord(hints?.debugSearch) ? hints.debugSearch : null;
        const rerank = isRecord(debugSearch?.rerank) ? debugSearch.rerank : null;
        const route = isRecord(debugSearch?.route) ? debugSearch.route : null;
        const retrieval = isRecord(debugSearch?.retrieval) ? debugSearch.retrieval : null;
        const providerWork = isRecord(debugSearch?.providerWork) ? debugSearch.providerWork : null;
        const semanticExpansion = isRecord(debugSearch?.semanticExpansion) ? debugSearch.semanticExpansion : null;
        return {
            resultsBeforeFilter: safeNumber(parsedRecord?.resultsBeforeFilter, results),
            resultsAfterFilter: safeNumber(parsedRecord?.resultsAfterFilter, results),
            excludedByIgnore: safeNumber(parsedRecord?.excludedByIgnore, 0),
            status: searchStatus(parsedRecord?.status),
            resultsReturned: results,
            freshnessMode: typeof freshnessDecision?.mode === "string" ? freshnessDecision.mode : undefined,
            searchPassCount: safeNumber(parsedRecord?.searchPassCount, 0),
            searchPassSuccessCount: safeNumber(parsedRecord?.searchPassSuccessCount, 0),
            searchPassFailureCount: safeNumber(parsedRecord?.searchPassFailureCount, 0),
            rerankerAttempted: rerank?.attempted === true,
            rerankerUsed: rerank?.applied === true,
            routeKind: typeof route?.kind === "string" ? route.kind : undefined,
            retrievalMode: typeof retrieval?.mode === "string" ? retrieval.mode : undefined,
            semanticSearchAttempts: safeNumber(providerWork?.semanticSearchAttempts, 0),
            embeddingCallsByCurrentContract: safeNumber(providerWork?.embeddingCallsByCurrentContract, 0),
            denseQueriesByCurrentContract: safeNumber(providerWork?.denseQueriesByCurrentContract, 0),
            sparseQueriesByCurrentContract: safeNumber(providerWork?.sparseQueriesByCurrentContract, 0),
            rerankerCalls: safeNumber(providerWork?.rerankerCalls, 0),
            rerankerCandidates: safeNumber(providerWork?.rerankerCandidates, 0),
            rerankerInputBytes: safeNumber(providerWork?.rerankerInputBytes, 0),
            candidatesWithSemanticEvidence: safeNumber(providerWork?.candidatesWithSemanticEvidence, 0),
            candidatesWithLexicalEvidence: safeNumber(providerWork?.candidatesWithLexicalEvidence, 0),
            candidatesWithCurrentSourceEvidence: safeNumber(providerWork?.candidatesWithCurrentSourceEvidence, 0),
            semanticExpansionAttempted: semanticExpansion?.attempted === true,
            semanticExpansionReason: typeof semanticExpansion?.reason === "string"
                ? semanticExpansion.reason
                : undefined,
        };
    } catch {
        return fallback;
    }
}

function emitSearchBackendErrorTelemetry(emit: typeof emitSearchTelemetry, args: {
    profile: string;
    queryLength: number;
    limit: number;
    startedAt: number;
    code: string;
    routeKind?: string;
    retrievalMode?: string;
    responseBytes?: number;
}): void {
    emit({
        event: "search_executed",
        tool_name: "search_codebase",
        profile: args.profile,
        query_length: args.queryLength,
        limit_requested: args.limit,
        results_before_filter: 0,
        results_after_filter: 0,
        results_returned: 0,
        search_status: "not_ready",
        search_usable: false,
        excluded_by_ignore: 0,
        reranker_used: false,
        reranker_attempted: false,
        latency_ms: Date.now() - args.startedAt,
        route: args.routeKind,
        retrieval_mode: args.retrievalMode,
        ...(args.responseBytes !== undefined ? { response_bytes: args.responseBytes } : {}),
        error: args.code,
    });
}

/**
 * Structured workspace denial per the security hardening contract. The
 * `reason` is the snake_case form of the policy's authorization code, so the
 * common rejection (ROOT_NOT_AUTHORIZED) renders exactly as documented while
 * BROAD_ROOT_NOT_ALLOWED / INVALID_WORKSPACE_ROOT / WORKSPACE_POLICY_NOT_BOUND
 * stay distinguishable to callers. The envelope never carries continuation
 * handles or frozen result sets from an unauthorized request.
 */
function formatWorkspaceAuthorizationError(
    toolName: string,
    path: string,
    error: unknown,
): ToolResponse {
    const code = error instanceof WorkspaceAuthorizationError
        ? error.code
        : "WORKSPACE_POLICY_NOT_BOUND";
    const message = error instanceof Error
        ? error.message
        : `${toolName}: ${String(error)}`;
    return {
        content: [{
            type: "text",
            text: JSON.stringify({
                status: "error",
                reason: code.toLowerCase(),
                code,
                path,
                message,
            }),
        }],
        isError: true,
    };
}

/**
 * Separator-boundary containment of a canonical path inside a root,
 * canonicalizing the root best-effort (session roots are already canonical;
 * synthetic/non-existent roots fall back to lexical resolution).
 */
function isPathInsideCanonicalRoot(canonicalPath: string, root: string): boolean {
    let canonicalRoot: string;
    try {
        canonicalRoot = fs.realpathSync.native(root);
    } catch {
        canonicalRoot = path.resolve(root);
    }
    if (canonicalRoot === path.sep) return canonicalPath.startsWith(path.sep);
    return canonicalPath === canonicalRoot || canonicalPath.startsWith(`${canonicalRoot}${path.sep}`);
}

const buildSearchSchema = (ctx: ToolContext) => z.object({
    path: z.string().min(1).optional().describe("Absolute path to a repository or subdirectory, or a path relative to the single session workspace root (omit to use that root). Eligible unindexed Git repositories can auto-index on demand."),
    query: z.string().min(1).describe("Plain English or identifier for behavior/ownership, or \"quoted exact text\" / pasted error for exact substring lookup. Prefixes: lang:, path:, -path:, must:, exclude:."),
    scope: z.enum(["runtime", "mixed", "docs"]).optional().meta({ default: "runtime" }).describe("runtime (default): source/tests, excl. docs/generated/artifacts/fixtures; docs: documentation only (no tests); mixed: all. Docs skips the reranker."),
    resultMode: z.enum(["grouped", "raw"]).optional().meta({ default: "grouped" }).describe("grouped (default): merged groups; raw: chunk hits."),
    groupBy: z.enum(["symbol", "file"]).optional().meta({ default: "symbol" }).describe("Grouping strategy (grouped mode)."),
    rankingMode: z.enum(["default", "auto_changed_first"]).optional().meta({ default: "auto_changed_first" }).describe("Retained for compatibility; both values currently rank changed files neutrally."),
    limit: z.number().int().positive().max(ctx.capabilities.getMaxSearchResultTotal()).optional().meta({ default: ctx.capabilities.getDefaultSearchLimit() }).describe(`Grouped mode: total frozen result-set bound across continuation pages, default ${ctx.capabilities.getDefaultSearchLimit()}. Raw mode: maximum returned chunk count, default ${ctx.capabilities.getDefaultSearchLimit("raw")}.`),
    disclosureLimit: z.number().int().positive().max(ctx.capabilities.getMaxSearchPageSize()).optional().describe(`Initial grouped page size only, default ${SEARCH_DEFAULT_DISCLOSURE_LIMIT}, bounded by limit (e.g. limit=100 and disclosureLimit=20 returns up to 20 initially and freezes up to 100 total). Later pages: continue_search.limit.`),
    literalOutput: z.enum(["files", "count"]).optional().describe("Quoted literals only, grouped by file."),
    includeResultIndex: z.boolean().optional().describe("Optional grouped-mode compact index over the frozen ranked results. Defaults to false when omitted."),
    hydrateExact: z.boolean().optional().describe("Inline verified top-owner source in grouped mode (default true; false omits it)."),
    debugMode: z.enum(["summary", "ranking", "freshness", "full"]).optional().describe("Bounded diagnostic projection."),
    debugCandidateLimit: z.number().int().positive().max(SEARCH_MAX_DIAGNOSTIC_CANDIDATES).optional().describe("Diagnostic-only retrieval depth. Valid only with full diagnostics; it does not change the visible result limit or reranker ceilings."),
    flags: z.record(z.string(), z.boolean()).optional().describe("Experimental search flags for candidate expansion or retrieval ablation. Set repo_vocab=true to try source-grounded repository vocabulary expansion."),
    alt_terms: z.array(z.string().max(SEARCH_ALT_TERMS_TERM_MAX_CHARS)).max(SEARCH_ALT_TERMS_MAX).or(z.string().max(SEARCH_ALT_TERMS_STRING_MAX_CHARS)).optional().describe(`Likely code identifiers for plain-English queries (e.g. ['destroy', 'unmount']); omit for quoted literals. At most ${SEARCH_ALT_TERMS_MAX} terms (${SEARCH_ALT_TERMS_TERM_MAX_CHARS} chars each; string form splits on commas/whitespace).`),
    format: z.enum(["json", "text"]).optional().describe("Managed launchers default to compact text. Use json for structured results."),
    reservation_policy: z.enum(["cap55", "cap64", "off"]).optional().describe("Primary-slot reservation policy for the caller-expansion pass. cap55 reserves up to 55 primary slots (default, current behavior); cap64 reserves up to 64; off disables the reservation so the pool keeps fused-score order."),
}).strict().superRefine((value, refinementContext) => {
    if (value.debugCandidateLimit !== undefined && value.debugMode !== "full") {
        refinementContext.addIssue({
            code: "custom",
            path: ["debugCandidateLimit"],
            message: "debugCandidateLimit requires debugMode=full.",
        });
    }
    if (value.disclosureLimit !== undefined && value.resultMode === "raw") {
        refinementContext.addIssue({
            code: "custom",
            path: ["disclosureLimit"],
            message: "disclosureLimit is available only with grouped results.",
        });
    }
    if (value.literalOutput && (value.resultMode === "raw" || value.groupBy === "symbol"
        || !resolveSearchFlags(value.flags).literal_occurrences
        || resolveLiteralRequest(value.query, parseSearchOperators(value.query).prefixBlockChars)?.kind !== "quoted")) {
        refinementContext.addIssue({code: "custom", path: ["literalOutput"],
            message: "Use a quoted literal with grouped file results."});
    }
    if (value.includeResultIndex !== undefined && value.resultMode === "raw") {
        refinementContext.addIssue({
            code: "custom",
            path: ["includeResultIndex"],
            message: "includeResultIndex is available only with grouped results.",
        });
    }
    const effectiveRequestedTotal = value.limit ?? ctx.capabilities.getDefaultSearchLimit(value.resultMode);
    if (value.disclosureLimit !== undefined
        && value.disclosureLimit > effectiveRequestedTotal) {
        refinementContext.addIssue({
            code: "custom",
            path: ["disclosureLimit"],
            message: "disclosureLimit cannot exceed limit.",
        });
    }
    if (parseSearchOperators(value.query).semanticQuery.trim().length === 0) {
        refinementContext.addIssue({
            code: "custom",
            path: ["query"],
            message: "Operator-only search requires semantic text or a positive must:, path:, or lang: value.",
        });
    }
});

export const searchCodebaseTool: McpTool = {
    name: "search_codebase",
    description: () =>
        `First-stop search (runtime-first, scope="runtime"). Switch repositories by passing the new absolute path; eligible Git repos auto-index. Omit path or pass a path relative to the single session workspace root to search it. Plain language (+ up to ${SEARCH_ALT_TERMS_MAX} alt_terms), or "quoted text"/pasted diagnostics for exact substring lookup (hints.literalCoverage). Filters: lang:, path:, -path:, must:, exclude:. Grouped hits may include sourceExcerpt/hydratedExactSource and hints; if inline source suffices, stop without calling read_file. format="text" gives compact results-first output. Grouped limit bounds all pages, disclosureLimit sizes the first. Page via continue_search(cursor); noise via .satoriignore + manage_index sync. debugMode=summary|ranking|freshness|full.`,
    inputSchemaZod: (ctx: ToolContext) => buildSearchSchema(ctx),
    // The advertised schema mirrors the executable one for `path` (optional;
    // absolute, or relative to the single bound workspace root) so agents
    // discover the relative form from tools/list. Rare/diagnostic params
    // stay accepted server-side but unadvertised to hold the size budget.
    advertisedInputSchemaZod: (ctx) => z.strictObject(buildSearchSchema(ctx).shape)
        .omit({ reservation_policy: true, flags: true, debugCandidateLimit: true, includeResultIndex: true }),
    execute: async (args: unknown, ctx: ToolContext) => {
        const schema = buildSearchSchema(ctx);
        const parsed = schema.safeParse(args || {});
        if (!parsed.success) {
            return {
                content: [{
                    type: "text",
                    text: formatZodError("search_codebase", parsed.error)
                }],
                isError: true
            };
        }

        const emit = ctx.searchTelemetry ?? emitSearchTelemetry;
        const responseFormat = parsed.data.format ?? defaultSearchFormat(process.env);
        // Workspace-relative resolution: an omitted/relative path resolves
        // against the single session workspace root only, and the resolved
        // candidate still goes through authorizePath below, so `../`
        // escapes and unbound/multi-root sessions fail closed.
        let requestedAbsolutePath: string;
        let relativeToBoundRoot: string | undefined;
        const rawPath = parsed.data.path;
        if (rawPath !== undefined && path.isAbsolute(rawPath)) {
            const absolutePathResult = requireAbsoluteFilesystemPath(rawPath, "path");
            if (!absolutePathResult.ok) {
                return {
                    content: [{
                        type: "text",
                        text: absolutePathResult.message,
                    }],
                    isError: true,
                };
            }
            requestedAbsolutePath = absolutePathResult.absolutePath;
        } else {
            const roots = ctx.workspacePolicy?.roots ?? [];
            if (roots.length !== 1) {
                return {
                    content: [{
                        type: "text",
                        text: `Error: 'path' must be an absolute filesystem path, or be omitted/relative with exactly one session workspace root bound (got ${roots.length} roots). Relative paths are not resolved against the MCP process CWD.`,
                    }],
                    isError: true,
                };
            }
            requestedAbsolutePath = path.resolve(roots[0], rawPath ?? ".");
            relativeToBoundRoot = roots[0];
        }

        // Session workspace gate: the requested path must be authorized before
        // input normalization, query planning, provider resolution, telemetry,
        // or the search pipeline can run. An unbound policy fails closed with
        // WORKSPACE_POLICY_NOT_BOUND. The authorized canonical path is the only
        // path that reaches the downstream request.
        const workspacePolicy = ctx.workspacePolicy;
        if (!workspacePolicy) {
            const denied = formatWorkspaceAuthorizationError(
                "search_codebase",
                requestedAbsolutePath,
                new WorkspaceAuthorizationError(
                    "WORKSPACE_POLICY_NOT_BOUND",
                    "Tool context has not been bound to an MCP session workspace policy.",
                ),
            );
            return responseFormat === "text" ? renderResponseAsText(denied) : denied;
        }
        let authorized: AuthorizedWorkspacePath;
        try {
            authorized = workspacePolicy.authorizePath(requestedAbsolutePath);
        } catch (error) {
            if (error instanceof WorkspaceAuthorizationError) {
                const denied = formatWorkspaceAuthorizationError(
                    "search_codebase",
                    requestedAbsolutePath,
                    error,
                );
                return responseFormat === "text" ? renderResponseAsText(denied) : denied;
            }
            throw error;
        }
        // A relative/omitted path is bound to the one session workspace
        // root: authorizePath alone would also admit sibling Git
        // repositories via automatic discovery, silently escaping the
        // bound root (e.g. `../..` from a subdirectory root). Absolute
        // paths keep the broader session authorization for repo switching.
        if (relativeToBoundRoot !== undefined && !isPathInsideCanonicalRoot(authorized.canonicalPath, relativeToBoundRoot)) {
            const denied = {
                content: [{
                    type: "text" as const,
                    text: `Error: relative 'path' escapes the session workspace root. Pass a path inside the bound root, or switch repositories with a new absolute path.`,
                }],
                isError: true,
            };
            return responseFormat === "text" ? renderResponseAsText(denied) : denied;
        }

        const normalizedInput = parsed.data;
        const normalizedDebugMode: PublicSearchDebugMode = normalizedInput.debugMode ?? "none";
        const input = {
            ...normalizedInput,
            path: authorized.canonicalPath,
            scope: normalizedInput.scope ?? "runtime",
            resultMode: normalizedInput.resultMode ?? "grouped",
            groupBy: normalizedInput.literalOutput ? "file" : normalizedInput.groupBy ?? "symbol",
            rankingMode: normalizedInput.rankingMode ?? "auto_changed_first",
            debugMode: normalizedDebugMode,
        };
        // `format` is a transport-only rendering choice; never pass it to
        // the search pipeline or envelope builders.
        delete input.format;
        const startedAt = Date.now();
        const limit = input.limit ?? ctx.capabilities.getDefaultSearchLimit(input.resultMode);
        const profile = getProfile(ctx);
        const parsedOperators = parseSearchOperators(input.query);
        const queryPlan = buildSearchQueryPlan(
            parsedOperators.semanticQuery,
            ctx.runtimeFingerprint?.schemaVersion.startsWith("hybrid") === true,
            parsedOperators,
        );
        const providerOperation = queryPlan.retrievalMode === "lexical"
            ? "vector_only"
            : "embedding_vector";
        let preflightResponse: ToolResponse | undefined;
        let executionContext: ToolContext | MissingProviderConfigIssue;
        try {
            if (providerOperation === "embedding_vector"
                && ctx.providerRuntime?.hasReadyToolContext?.("embedding_vector") === false) {
                const literal = resolveSearchFlags(input.flags).literal_occurrences
                    && resolveLiteralRequest(input.query, parsedOperators.prefixBlockChars);
                // A path filter may be exact. The registry validates it during preflight.
                const exact = input.resultMode === "grouped" && input.groupBy === "symbol"
                    && canResolveRegistryQuery(queryPlan, parsedOperators.path.length > 0);
                if (literal || exact) {
                    const cheap = await ctx.providerRuntime.requireToolContext("vector_only", { signal: ctx.requestSignal });
                    if (!isMissingProviderConfigIssue(cheap)) {
                        preflightResponse = await cheap.toolHandlers.handleSearchCodePreflight(
                            { ...input, limit }, ctx.requestSignal, workspacePolicy,
                        );
                    }
                }
            }
            executionContext = preflightResponse ? ctx : ctx.providerRuntime
                ? await ctx.providerRuntime.requireToolContext(providerOperation, { signal: ctx.requestSignal })
                : ctx;
        } catch (error) {
            const diagnostic = classifyVectorBackendError(error);
            if (!diagnostic) {
                throw error;
            }
            const response = formatSearchVectorBackendError({
                ...input,
                limit,
            }, diagnostic);
            emitSearchBackendErrorTelemetry(emit, {
                profile,
                queryLength: input.query.length,
                limit,
                startedAt,
                code: diagnostic.code,
                routeKind: queryPlan.route.kind,
                retrievalMode: queryPlan.retrievalMode,
                responseBytes: getResponseBytes(response),
            });
            return responseFormat === "text" ? renderResponseAsText(response) : response;
        }
        ctx.requestSignal?.throwIfAborted();
        if (isMissingProviderConfigIssue(executionContext)) {
            const response = formatSearchProviderConfigError({
                ...input,
                limit,
            }, executionContext);
            emit({
                event: "search_executed",
                tool_name: "search_codebase",
                profile,
                query_length: input.query.length,
                limit_requested: limit,
                results_before_filter: 0,
                results_after_filter: 0,
                results_returned: 0,
                search_status: "not_ready",
                search_usable: false,
                excluded_by_ignore: 0,
                reranker_used: false,
                reranker_attempted: false,
                latency_ms: Date.now() - startedAt,
                route: queryPlan.route.kind,
                retrieval_mode: queryPlan.retrievalMode,
                semantic_search_attempts: 0,
                embedding_calls_by_current_contract: 0,
                dense_queries_by_current_contract: 0,
                sparse_queries_by_current_contract: 0,
                reranker_calls: 0,
                reranker_candidates: 0,
                reranker_input_bytes: 0,
                response_bytes: getResponseBytes(response),
                error: executionContext.code,
            });
            return responseFormat === "text" ? renderResponseAsText(response) : response;
        }

        let response: ToolResponse;
        try {
            response = preflightResponse ?? await executionContext.toolHandlers.handleSearchCode({
                ...input,
                limit
            }, ctx.requestSignal, workspacePolicy);
        } catch (error) {
            const diagnostic = classifyVectorBackendError(error);
            if (!diagnostic) {
                throw error;
            }
            response = formatSearchVectorBackendError({
                ...input,
                limit,
            }, diagnostic);
            emitSearchBackendErrorTelemetry(emit, {
                profile,
                queryLength: input.query.length,
                limit,
                startedAt,
                code: diagnostic.code,
                routeKind: queryPlan.route.kind,
                retrievalMode: queryPlan.retrievalMode,
                responseBytes: getResponseBytes(response),
            });
            return responseFormat === "text" ? renderResponseAsText(response) : response;
        }

        if (input.resultMode === "raw" && input.debugMode !== "full") {
            const bounded = boundSerializedRawSearchResponse(response.content[0].text);
            response = {
                ...response,
                content: [{ ...response.content[0], text: bounded.text }, ...response.content.slice(1)],
                ...(bounded.isError ? { isError: true } : {}),
            };
        }

        // Diagnostics (incl. resultsReturned) are captured from the JSON
        // envelope before any compact-text rendering replaces the payload.
        const diagnostics = extractDiagnostics(response);
        if (responseFormat === "text") {
            response = renderResponseAsText(response);
        }
        emit({
            event: "search_executed",
            tool_name: "search_codebase",
            profile,
            query_length: input.query.length,
            limit_requested: limit,
            results_before_filter: diagnostics.resultsBeforeFilter,
            results_after_filter: diagnostics.resultsAfterFilter,
            results_returned: diagnostics.resultsReturned,
            search_status: diagnostics.status,
            search_usable: diagnostics.status === undefined ? undefined
                : diagnostics.status === "ok" && diagnostics.resultsReturned > 0,
            excluded_by_ignore: diagnostics.excludedByIgnore,
            reranker_used: diagnostics.rerankerUsed === true,
            reranker_attempted: diagnostics.rerankerAttempted === true,
            latency_ms: Date.now() - startedAt,
            freshness_mode: diagnostics.freshnessMode,
            search_pass_count: diagnostics.searchPassCount,
            search_pass_success_count: diagnostics.searchPassSuccessCount,
            search_pass_failure_count: diagnostics.searchPassFailureCount,
            route: diagnostics.routeKind,
            retrieval_mode: diagnostics.retrievalMode,
            semantic_search_attempts: diagnostics.semanticSearchAttempts,
            embedding_calls_by_current_contract: diagnostics.embeddingCallsByCurrentContract,
            dense_queries_by_current_contract: diagnostics.denseQueriesByCurrentContract,
            sparse_queries_by_current_contract: diagnostics.sparseQueriesByCurrentContract,
            reranker_calls: diagnostics.rerankerCalls,
            reranker_candidates: diagnostics.rerankerCandidates,
            reranker_input_bytes: diagnostics.rerankerInputBytes,
            candidates_with_semantic_evidence: diagnostics.candidatesWithSemanticEvidence,
            candidates_with_lexical_evidence: diagnostics.candidatesWithLexicalEvidence,
            candidates_with_current_source_evidence: diagnostics.candidatesWithCurrentSourceEvidence,
            semantic_expansion_attempted: diagnostics.semanticExpansionAttempted,
            semantic_expansion_reason: diagnostics.semanticExpansionReason,
            response_bytes: getResponseBytes(response),
            ...(response.isError ? { error: getErrorMessage(response) } : {})
        });

        return response;
    }
};
