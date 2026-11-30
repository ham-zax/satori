import { STALENESS_THRESHOLDS_MS, type PathCategory, type SearchScope } from "./search-constants.js";
import type { SearchQueryPlan } from "./search-lexical-scoring.js";
import type { SearchAnswerFocus } from "./search-rerank-context.js";
import type { StalenessBucket } from "./search-types.js";

type SearchCandidateLike = {
    result: {
        relativePath: string;
    };
    exactMatchPinned: boolean;
    exactLexicalMatch: boolean;
    rerankAdjusted: boolean;
    retrievalPasses: string[];
    backendScoreKindsSeen: Array<"dense_similarity" | "lexical_rank" | "rrf_fusion" | "unknown">;
};

type SearchOwnerSourceLike = "owner_metadata" | "registry_repair" | "fallback";

export function normalizeSearchPath(relativePath: string): string {
    return relativePath.replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase();
}

export function hasPathSegment(normalizedPath: string, segment: string): boolean {
    return normalizedPath === segment
        || normalizedPath.startsWith(`${segment}/`)
        || normalizedPath.includes(`/${segment}/`);
}

function hasLeadingPathSegment(normalizedPath: string, segment: string): boolean {
    return normalizedPath === segment || normalizedPath.startsWith(`${segment}/`);
}

export function isTestPath(normalizedPath: string): boolean {
    return hasPathSegment(normalizedPath, "test")
        || hasPathSegment(normalizedPath, "tests")
        || hasPathSegment(normalizedPath, "__tests__")
        || /\.test\.[^/]+$/.test(normalizedPath)
        || /\.spec\.[^/]+$/.test(normalizedPath)
        || /_(?:test|tests)\.[^/]+$/.test(normalizedPath);
}

export function isDocPath(normalizedPath: string): boolean {
    return hasPathSegment(normalizedPath, "docs")
        || hasPathSegment(normalizedPath, "doc")
        || hasPathSegment(normalizedPath, "documentation")
        || hasPathSegment(normalizedPath, "guide")
        || hasPathSegment(normalizedPath, "guides")
        || normalizedPath.endsWith(".md")
        || normalizedPath.endsWith(".mdx")
        || normalizedPath.endsWith(".rst")
        || normalizedPath.endsWith(".adoc")
        || normalizedPath.endsWith(".txt");
}

export function isGeneratedPath(normalizedPath: string): boolean {
    return hasPathSegment(normalizedPath, "dist")
        || hasPathSegment(normalizedPath, "build")
        || hasPathSegment(normalizedPath, "coverage")
        || hasPathSegment(normalizedPath, ".next")
        || hasPathSegment(normalizedPath, ".output")
        || hasPathSegment(normalizedPath, "generated")
        || normalizedPath.endsWith(".min.js")
        || normalizedPath.endsWith(".min.css");
}

export function isFixturePath(normalizedPath: string): boolean {
    return hasPathSegment(normalizedPath, "fixtures")
        || hasPathSegment(normalizedPath, "__fixtures__");
}

const CONFIGURATION_PATH_EXTENSIONS = [
    ".json", ".jsonc", ".yaml", ".yml", ".toml", ".ini", ".xml", ".properties", ".env",
];

export function isConfigurationPath(normalizedPath: string): boolean {
    const baseName = normalizedPath.split("/").pop() || "";
    return baseName === "dockerfile"
        || CONFIGURATION_PATH_EXTENSIONS.some((extension) => normalizedPath.endsWith(extension));
}

function isArtifactPath(normalizedPath: string): boolean {
    return hasLeadingPathSegment(normalizedPath, "reports")
        || hasLeadingPathSegment(normalizedPath, "report")
        || hasLeadingPathSegment(normalizedPath, "investigations")
        || hasLeadingPathSegment(normalizedPath, "investigation")
        || hasLeadingPathSegment(normalizedPath, "scripts/archive")
        || hasPathSegment(normalizedPath, ".codebase-memory")
        || hasPathSegment(normalizedPath, ".satori");
}

function isLandingPath(normalizedPath: string): boolean {
    return hasPathSegment(normalizedPath, "satori-landing")
        || hasPathSegment(normalizedPath, "landing")
        || hasPathSegment(normalizedPath, "landing-page");
}

function isExamplePath(normalizedPath: string): boolean {
    return hasPathSegment(normalizedPath, "examples")
        || hasPathSegment(normalizedPath, "example")
        || hasPathSegment(normalizedPath, "demo")
        || hasPathSegment(normalizedPath, "samples")
        || hasPathSegment(normalizedPath, "sample");
}

function isAdapterPath(normalizedPath: string): boolean {
    return hasPathSegment(normalizedPath, "adapters")
        || hasPathSegment(normalizedPath, "adapter")
        || hasPathSegment(normalizedPath, "tools")
        || hasPathSegment(normalizedPath, "cli")
        || normalizedPath.split("/").some((segment) => /(?:^|[-_])mcp[-_](?:server|client)$/.test(segment));
}

function isEntrypointPath(normalizedPath: string): boolean {
    const entryNames = ["main.", "index.", "app.", "server.", "cli.", "entry."];
    const baseName = normalizedPath.split("/").pop() || "";
    return entryNames.some((prefix) => baseName.startsWith(prefix));
}

function isScriptRuntimePath(normalizedPath: string): boolean {
    return normalizedPath === "scripts" || normalizedPath.startsWith("scripts/");
}

const PATH_CATEGORY_CACHE_MAX_ENTRIES = 16_384;
const pathCategoryCache = new Map<string, PathCategory>();

export function classifyPathCategory(relativePath: string): PathCategory {
    const cached = pathCategoryCache.get(relativePath);
    if (cached !== undefined) return cached;
    const normalized = normalizeSearchPath(relativePath);
    let category: PathCategory;
    if (isGeneratedPath(normalized)) category = "generated";
    else if (isFixturePath(normalized)) category = "fixture";
    else if (isLandingPath(normalized)) category = "landing";
    else if (isArtifactPath(normalized)) category = "artifact";
    else if (isTestPath(normalized)) category = "tests";
    else if (isDocPath(normalized)) category = "docs";
    else if (isExamplePath(normalized)) category = "example";
    else if (isScriptRuntimePath(normalized)) category = "scriptRuntime";
    else if (isAdapterPath(normalized)) category = "adapter";
    else if (isEntrypointPath(normalized)) category = "entrypoint";
    else if (normalized.includes("/src/core/") || normalized.includes("/core/")) category = "core";
    else if (normalized.includes("/src/")) category = "srcRuntime";
    else category = "neutral";
    if (pathCategoryCache.size >= PATH_CATEGORY_CACHE_MAX_ENTRIES) {
        const oldest = pathCategoryCache.keys().next().value as string | undefined;
        if (oldest !== undefined) pathCategoryCache.delete(oldest);
    }
    pathCategoryCache.set(relativePath, category);
    return category;
}

export function shouldIncludeCategoryInScope(scope: SearchScope, category: PathCategory): boolean {
    if (scope === "runtime") {
        return category !== "docs"
            && category !== "generated"
            && category !== "artifact"
            && category !== "landing"
            && category !== "fixture";
    }
    if (scope === "docs") return category === "docs";
    return true;
}

export function isWriterActionTerm(term: string): boolean {
    return /^(?:write|writes|writing|written|update|updates|updated|updating|create|creates|created|creating|generate|generates|generated|generating|emit|emits|emitted|emitting|persist|persists|persisted|persisting|configure|configures|configured|configuring|install|installs|installed|installing|build|builds|built|builder)$/.test(term);
}

export function getStalenessBucket(indexedAt: string | undefined, nowMs: number): StalenessBucket {
    if (!indexedAt) return "unknown";
    const indexedAtMs = Date.parse(indexedAt);
    if (!Number.isFinite(indexedAtMs)) return "unknown";
    const ageMs = Math.max(0, nowMs - indexedAtMs);
    if (ageMs <= STALENESS_THRESHOLDS_MS.fresh) return "fresh";
    if (ageMs <= STALENESS_THRESHOLDS_MS.aging) return "aging";
    return "stale";
}

export function buildSearchCandidateProvenance(
    candidate: SearchCandidateLike,
    ownerSource: SearchOwnerSourceLike = "fallback",
) {
    const retrievalPasses = [...candidate.retrievalPasses].sort();
    const backendScoreKinds = [...candidate.backendScoreKindsSeen].sort();
    return {
        retrievalPasses,
        backendScoreKinds,
        semanticCandidate: retrievalPasses.some((passId) => passId === "primary" || passId === "expanded"),
        lexicalCandidate: retrievalPasses.some((passId) => passId === "lexical_files" || passId === "live_path")
            || backendScoreKinds.includes("lexical_rank"),
        rerankAdjusted: candidate.rerankAdjusted,
        exactMatchPinned: candidate.exactMatchPinned,
        ownerRepairApplied: ownerSource === "registry_repair",
    };
}

export type ImplementationCandidatePartition<T> = Readonly<{
    applies: boolean;
    implementations: T[];
    adapters: T[];
    supporting: T[];
}>;

const NON_EXECUTABLE_DECLARATION_KINDS = new Set([
    "type",
    "type_alias",
    "interface",
    "struct",
    "enum",
    "constant",
    "property",
    "variable",
]);

const FALLBACK_DECLARATION_SEEKING_CUE =
    /\b(?:type|types|typedef|interface|interfaces|enum|enums|struct|structs|const|constant|constants)\s+(?:definition|declaration|signature|fields|members|values|variants|alias)\b|\b(?:defined|declared)\s+as\s+(?:a|an)\s+(?:type|interface|enum|struct|constant)\b|\b(?:show|find|get|display|inspect|locate|what|which|where)\b[^?\n]{0,40}\b(?:type|types|typedef|interface|interfaces|enum|enums|struct|structs|const|constant|constants)\b(?!\s+(?:is|are)?\s*(?:validated|checked|enforced|resolved|parsed|converted|cast|serialized|deserialized|handled|used|applied|compared|computed|evaluated|when|during|in)\b)/i;

function isExplicitDeclarationSeekingQuery(
    plan: Partial<Pick<SearchQueryPlan, "declarationSeeking" | "semanticQuery">>,
): boolean {
    if (typeof plan.declarationSeeking === "boolean") return plan.declarationSeeking;
    const query = plan.semanticQuery?.trim();
    return query ? FALLBACK_DECLARATION_SEEKING_CUE.test(query) : false;
}

function isNonExecutableDeclarationCandidate<T>(
    candidate: T,
    symbolKind: ((candidate: T) => string | undefined) | undefined,
): boolean {
    if (!symbolKind) return false;
    const kind = symbolKind(candidate)?.trim().toLowerCase();
    return kind ? NON_EXECUTABLE_DECLARATION_KINDS.has(kind) : false;
}

/**
 * Partition candidates by implementation role using the single authoritative
 * answer-intent policy. Callers both before rerank selection and after rerank
 * ordering share this partition so skipped supporting candidates can never
 * outrank reranked implementations. Within implementation focus, verified
 * non-executable declarations (types, interfaces, enums, constants, variables)
 * rank behind executable implementation bodies without overriding explicit
 * declaration/type/config/test/exact-path requests.
 */
export function partitionImplementationCandidates<T>(input: {
    candidates: readonly T[];
    relativePath: (candidate: T) => string;
    symbolKind?: (candidate: T) => string | undefined;
    answerFocus: SearchAnswerFocus;
    queryPlan: Pick<SearchQueryPlan, "route" | "testSeeking" | "documentationSeeking" | "referenceSeeking" | "lexicalTerms"> & Partial<Pick<SearchQueryPlan, "declarationSeeking" | "semanticQuery">>;
    hasPathConstraint: boolean;
    neutralPrefersImplementation?: boolean;
}): ImplementationCandidatePartition<T> {
    const plan = input.queryPlan;
    const prefersImplementation = input.answerFocus === "implementation"
        || (input.neutralPrefersImplementation === true && input.answerFocus === "neutral");
    if (!prefersImplementation || input.hasPathConstraint
        || plan.testSeeking || plan.documentationSeeking || plan.referenceSeeking
        || plan.route.kind === "exact_path" || plan.route.kind === "configuration"
        || plan.route.kind === "references") {
        return {
            applies: false,
            implementations: [...input.candidates],
            adapters: [],
            supporting: [],
        };
    }
    const declarationSeeking = isExplicitDeclarationSeekingQuery(plan);
    const queryTerms = new Set(plan.lexicalTerms.map((term) => term.value.toLowerCase()));
    const implementations: T[] = [];
    const declarationRivals: T[] = [];
    const adapters: T[] = [];
    const supporting: T[] = [];
    for (const candidate of input.candidates) {
        const path = normalizeSearchPath(input.relativePath(candidate));
        const category = classifyPathCategory(path);
        if (category === "adapter") {
            // A named integration is implementation evidence when the query
            // asks for that integration. Its package name alone is not enough.
            const requested = path.split(/[^a-z0-9]+/).some((term) => (
                /^(?:mcp|cli|tools?|adapters?)$/.test(term) && queryTerms.has(term)
            ));
            (requested ? implementations : adapters).push(candidate);
        } else if (category === "tests" || category === "fixture" || category === "docs"
            || category === "generated" || category === "example" || category === "artifact"
            || category === "landing" || isConfigurationPath(path)) {
            supporting.push(candidate);
        } else if (!declarationSeeking && isNonExecutableDeclarationCandidate(candidate, input.symbolKind)) {
            declarationRivals.push(candidate);
        } else {
            implementations.push(candidate);
        }
    }
    return {
        applies: true,
        implementations: [...implementations, ...declarationRivals],
        adapters,
        supporting,
    };
}

/**
 * Apply answer intent without blending relevance scores or reordering peers.
 *
 * `neutralPrefersImplementation` extends the implementation role split to
 * neutral answer focus. It never overrides an explicit test, documentation,
 * configuration, reference, exact-path or path-constrained request.
 */
export function preferImplementationCandidates<T>(input: {
    candidates: readonly T[];
    relativePath: (candidate: T) => string;
    symbolKind?: (candidate: T) => string | undefined;
    answerFocus: SearchAnswerFocus;
    queryPlan: Pick<SearchQueryPlan, "route" | "testSeeking" | "documentationSeeking" | "referenceSeeking" | "lexicalTerms"> & Partial<Pick<SearchQueryPlan, "declarationSeeking" | "semanticQuery">>;
    hasPathConstraint: boolean;
    neutralPrefersImplementation?: boolean;
}): T[] {
    const partitioned = partitionImplementationCandidates(input);
    if (!partitioned.applies) return partitioned.implementations;
    return [
        ...partitioned.implementations,
        ...partitioned.adapters,
        ...partitioned.supporting,
    ];
}
