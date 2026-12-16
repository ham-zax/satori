import { STALENESS_THRESHOLDS_MS, type PathCategory, type SearchScope } from "./search-constants.js";
import type { SearchQueryPlan, SearchResultLike } from "./search-lexical-scoring.js";
import type { SearchAnswerFocus } from "./search-rerank-context.js";
import { extractIdentifierFromSymbolLabel } from "./search-response-helpers.js";
import { splitIdentifierComponents } from "./search-symbol-metadata-bm25.js";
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

/**
 * Non-executable contract sources: IDL/schema definitions and type-only stubs.
 * They describe a shape that executable code consumes, in every language, so
 * they are never the body an implementation query is asking for.
 */
const SCHEMA_OR_STUB_EXTENSIONS = [
    ".proto", ".graphql", ".gql", ".thrift", ".fbs", ".avsc",
    ".d.ts", ".d.mts", ".d.cts", ".pyi",
];

function isSchemaOrStubPath(normalizedPath: string): boolean {
    return SCHEMA_OR_STUB_EXTENSIONS.some((extension) => normalizedPath.endsWith(extension));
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

/**
 * Unambiguous tooling nouns that make standalone scripts the requested
 * answer. Exact forms only for short/ambiguous terms: "eval" must not match
 * "evaluate", and "ci" is already exact-only. Generic behavioral verbs
 * (build, release, tool) are deliberately absent — "build combinations" and
 * "tool calling" ask for behavior, not tooling, and must not bypass the
 * script demotion.
 */
const SCRIPT_REQUEST_EXACT_QUERY_TERMS = new Set([
    "script", "scripts", "benchmark", "benchmarks", "eval", "evals",
    "migration", "migrations", "automation", "ci",
]);

/** Long unambiguous tooling stems where simple inflections stay tooling. */
const SCRIPT_REQUEST_QUERY_STEMS = ["script", "benchmark", "migration", "automation"];

/**
 * Exact IDL/stub terms that make schema files the requested answer. "type"
 * and "interface" are deliberately absent: declaration-seeking handles
 * "show me the interface definition" asks, while behavioral queries such as
 * "exception type" or "where is the union type validated" must keep the
 * FALLBACK_DECLARATION_SEEKING_CUE negative-lookahead grammar in force so
 * `.proto`/`.d.ts`/`.pyi` sources stay demoted. Short stems stay exact
 * ("proto" must not prefix-match "protocol").
 */
const SCHEMA_REQUEST_EXACT_QUERY_TERMS = new Set([
    "proto", "protos", "protobuf", "protobufs", "idl", "avro", "stub", "stubs",
    "typedef", "typedefs", "declaration", "declarations",
]);

/** Long unambiguous IDL stems where simple inflections stay schema asks. */
const SCHEMA_REQUEST_QUERY_STEMS = ["graphql", "thrift", "flatbuffer"];

/**
 * Behavioral verbs that pair with a bare "schema" word in implementation
 * queries ("schema changes", "collection schema validated"). Mirrors the
 * verb family in the FALLBACK_DECLARATION_SEEKING_CUE negative lookahead,
 * plus handle/change forms, so a bare schema mention inside a behavioral
 * question does not keep stubs in place. Explicit IDL terms above are
 * unaffected: "handle the protobuf schema" still requests the schema.
 */
const SCHEMA_BEHAVIORAL_VERB_CUE =
    /\b(?:handle|handles|handling|handled|validate|validates|validating|validated|enforce|enforces|enforcing|enforced|parse|parses|parsing|parsed|serialize|serializes|serializing|serialized|deserialize|deserializes|deserializing|deserialized|convert|converts|converting|converted|cast|casts|casting|check|checks|checking|checked|resolve|resolves|resolving|resolved|compute|computes|computing|computed|evaluate|evaluates|evaluating|evaluated|compare|compares|comparing|compared|apply|applies|applied|used|uses|using|change|changes|changed|changing|work|works|working)\b/i;

function matchesQueryStem(term: string, stem: string): boolean {
    return term === stem || (stem.length >= 4 && term.startsWith(stem));
}

function requestsAnyQueryStem(queryTerms: ReadonlySet<string>, stems: readonly string[]): boolean {
    for (const term of queryTerms) {
        if (stems.some((stem) => matchesQueryStem(term, stem))) return true;
    }
    return false;
}

function requestsAnyExactQueryTerm(queryTerms: ReadonlySet<string>, terms: ReadonlySet<string>): boolean {
    for (const term of queryTerms) {
        if (terms.has(term)) return true;
    }
    return false;
}

/** Bare "schema" counts only outside a behavioral framing (see the cue above). */
function requestsBareSchemaTerm(queryTerms: ReadonlySet<string>, semanticQuery: string | undefined): boolean {
    if (!queryTerms.has("schema") && !queryTerms.has("schemas")) return false;
    const queryText = semanticQuery ?? [...queryTerms].join(" ");
    return !SCHEMA_BEHAVIORAL_VERB_CUE.test(queryText);
}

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
 * and schema/IDL/type-stub files rank behind executable implementation bodies,
 * and standalone tooling ranks behind runtime code unless the query asks for
 * it, without overriding explicit declaration/type/config/test/exact-path
 * requests and without dropping any candidate from the result set.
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
    const scriptRequested = requestsAnyExactQueryTerm(queryTerms, SCRIPT_REQUEST_EXACT_QUERY_TERMS)
        || requestsAnyQueryStem(queryTerms, SCRIPT_REQUEST_QUERY_STEMS);
    const schemaRequested = requestsAnyExactQueryTerm(queryTerms, SCHEMA_REQUEST_EXACT_QUERY_TERMS)
        || requestsAnyQueryStem(queryTerms, SCHEMA_REQUEST_QUERY_STEMS)
        || requestsBareSchemaTerm(queryTerms, plan.semanticQuery);
    const implementations: T[] = [];
    const declarationRivals: T[] = [];
    const adapters: T[] = [];
    const supporting: T[] = [];
    for (const candidate of input.candidates) {
        const path = normalizeSearchPath(input.relativePath(candidate));
        const category = classifyPathCategory(path);
        if (category === "scriptRuntime") {
            // A standalone eval/deploy/build script is tooling, not the library
            // or service body a behavioral query asks for. It stays in the
            // result set, behind runtime code, unless the query names tooling.
            (scriptRequested ? implementations : adapters).push(candidate);
        } else if (category === "adapter") {
            // A query can name the module itself without saying "tool" or
            // "adapter". Require a whole compound identifier so ordinary
            // prose and fragments like "file" do not opt in unrelated tools.
            const stem = path.slice(path.lastIndexOf("/") + 1).replace(/\.[^.]+$/, "");
            const namedModule = /[_-]/.test(stem)
                && plan.lexicalTerms.some(term => term.kind === "whole" && term.value.toLowerCase() === stem);
            const requested = namedModule || path.split(/[^a-z0-9]+/).some((term) => (
                /^(?:mcp|cli|tools?|adapters?)$/.test(term) && queryTerms.has(term)
            ));
            (requested ? implementations : adapters).push(candidate);
        } else if (category === "tests" || category === "fixture" || category === "docs"
            || category === "generated" || category === "example" || category === "artifact"
            || category === "landing" || isConfigurationPath(path)) {
            supporting.push(candidate);
        } else if (!declarationSeeking && isSchemaOrStubPath(path) && !schemaRequested) {
            declarationRivals.push(candidate);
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

const RUNTIME_PATH_CATEGORIES = new Set<PathCategory>([
    "entrypoint",
    "core",
    "srcRuntime",
    "adapter",
    "neutral",
]);

const EXECUTABLE_OWNER_SYMBOL_KINDS = new Set([
    "function",
    "method",
    "constructor",
]);

const ADAPTIVE_QUERY_STOPWORDS = new Set([
    "the", "a", "an", "and", "or", "of", "to", "in", "for", "is", "are", "be",
    "does", "do", "where", "when", "how", "what", "which", "current", "against",
    "from", "with", "by", "on", "at", "into", "as", "its", "that", "this", "their",
]);

const BODYLESS_SIGNATURE_MAX_LINES = 12;
const BODYLESS_STATEMENT_PREFIX = /^(?:return|throw|const|let|var|await|yield)\b/;
const ENCLOSING_OWNER_SCAN_LIMIT = 8;

export function isRuntimePathCategory(category: PathCategory): boolean {
    return RUNTIME_PATH_CATEGORIES.has(category);
}

export function isExecutableSymbolKind(kind: string | undefined): boolean {
    return typeof kind === "string" && EXECUTABLE_OWNER_SYMBOL_KINDS.has(kind.trim().toLowerCase());
}

/**
 * Identifies single-line or multiline bodyless declarations (e.g. TypeScript
 * interface methods, C/C++ prototypes, abstract signatures) while preserving
 * short executable bodies (`{`, `=>`) and ordinary statements.
 */
export function isBodylessSignatureCandidate(
    result: Pick<SearchResultLike, "startLine" | "endLine" | "content"> | undefined,
): boolean {
    if (!result) return false;
    const spanLines = (Number.isInteger(result.startLine) && Number.isInteger(result.endLine))
        ? (result.endLine! - result.startLine! + 1)
        : 1;
    if (spanLines < 1 || spanLines > BODYLESS_SIGNATURE_MAX_LINES) return false;
    const text = String(result.content ?? "").trim();
    if (!text || !text.endsWith(";")) return false;
    if (text.includes("{") || text.includes("=>")) return false;
    if (!text.includes("(") || !text.includes(")")) return false;
    if (BODYLESS_STATEMENT_PREFIX.test(text)) return false;
    return true;
}

export function extractAdaptiveQueryTokens(query: string): string[] {
    return [...new Set(
        String(query ?? "")
            .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
            .toLowerCase()
            .match(/[a-z0-9]{3,}/g)
            ?.filter((token) => !ADAPTIVE_QUERY_STOPWORDS.has(token)) ?? [],
    )];
}

export function adaptiveTokenMatches(left: string, right: string): boolean {
    return left === right
        || (left.length >= 4 && right.startsWith(left))
        || (right.length >= 4 && left.startsWith(right));
}

export type ExecutableIdentifierCoverage = Readonly<{
    exec: boolean;
    covered: number;
    total: number;
    ratio: number;
    identifier: string;
}>;

export function computeExecutableIdentifierCoverage(
    result: Pick<SearchResultLike, "symbolKind" | "symbolLabel" | "startLine" | "endLine" | "content"> | undefined,
    queryTokens: readonly string[],
): ExecutableIdentifierCoverage {
    if (!result || !isExecutableSymbolKind(result.symbolKind) || isBodylessSignatureCandidate(result)) {
        return { exec: false, covered: 0, total: 0, ratio: 0, identifier: "" };
    }
    const identifier = extractIdentifierFromSymbolLabel(result.symbolLabel);
    if (!identifier) {
        return { exec: true, covered: 0, total: 0, ratio: 0, identifier: "" };
    }
    const parts = [...new Set(
        splitIdentifierComponents(identifier)
            .map((part) => part.toLowerCase())
            .filter((part) => part.length >= 3 && !ADAPTIVE_QUERY_STOPWORDS.has(part)),
    )];
    if (parts.length === 0) {
        return { exec: true, covered: 0, total: 0, ratio: 0, identifier };
    }
    let covered = 0;
    for (const part of parts) {
        if (queryTokens.some((queryToken) => adaptiveTokenMatches(part, queryToken))) {
            covered += 1;
        }
    }
    return { exec: true, covered, total: parts.length, ratio: covered / parts.length, identifier };
}

function allowsImplementationBodyPreference(input: {
    answerFocus: SearchAnswerFocus;
    queryPlan: Pick<SearchQueryPlan, "route" | "testSeeking" | "documentationSeeking" | "referenceSeeking">
        & Partial<Pick<SearchQueryPlan, "declarationSeeking" | "semanticQuery">>;
    hasPathConstraint: boolean;
    neutralPrefersImplementation?: boolean;
}): boolean {
    const plan = input.queryPlan;
    const prefersImplementation = input.answerFocus === "implementation"
        || (input.neutralPrefersImplementation === true && input.answerFocus === "neutral");
    if (!prefersImplementation || input.hasPathConstraint
        || isExplicitDeclarationSeekingQuery(plan)
        || plan.testSeeking || plan.documentationSeeking || plan.referenceSeeking
        || plan.route.kind === "exact_path" || plan.route.kind === "configuration"
        || plan.route.kind === "references") {
        return false;
    }
    return true;
}

/**
 * Stably demotes bodyless signature declarations behind executable bodies on
 * implementation-seeking queries while leaving declaration/interface queries,
 * tests, docs, references, and path-constrained searches untouched.
 */
export function demoteBodylessSignatureCandidates<T>(input: {
    candidates: readonly T[];
    candidateResult: (candidate: T) => Pick<SearchResultLike, "startLine" | "endLine" | "content"> | undefined;
    answerFocus: SearchAnswerFocus;
    queryPlan: Pick<SearchQueryPlan, "route" | "testSeeking" | "documentationSeeking" | "referenceSeeking">
        & Partial<Pick<SearchQueryPlan, "declarationSeeking" | "semanticQuery">>;
    hasPathConstraint: boolean;
    neutralPrefersImplementation?: boolean;
}): T[] {
    if (!allowsImplementationBodyPreference(input)) {
        return [...input.candidates];
    }
    const normal: T[] = [];
    const signatureOnly: T[] = [];
    for (const candidate of input.candidates) {
        if (isBodylessSignatureCandidate(input.candidateResult(candidate))) {
            signatureOnly.push(candidate);
        } else {
            normal.push(candidate);
        }
    }
    return [...normal, ...signatureOnly];
}

export type DefinitionSpanMetadata = {
    span?: { startLine: number; endLine: number };
};

/**
 * Promotes a same-file enclosing executable owner over a nested helper at
 * rank 1 when the enclosing owner covers strictly more query tokens than the
 * nested helper. Preserves source identity and leaves non-implementation or
 * declaration queries untouched.
 */
export function promoteCoveringEnclosingOwner<T>(input: {
    candidates: readonly T[];
    candidateResult: (candidate: T) => SearchResultLike;
    semanticQuery: string;
    answerFocus: SearchAnswerFocus;
    queryPlan: Pick<SearchQueryPlan, "route" | "testSeeking" | "documentationSeeking" | "referenceSeeking">
        & Partial<Pick<SearchQueryPlan, "declarationSeeking" | "semanticQuery">>;
    hasPathConstraint: boolean;
    neutralPrefersImplementation?: boolean;
    definitionMetadata?: (result: SearchResultLike) => DefinitionSpanMetadata | undefined;
}): T[] {
    if (input.candidates.length < 2 || !allowsImplementationBodyPreference(input)) {
        return [...input.candidates];
    }
    const resolveSpan = (result: SearchResultLike): { startLine: number; endLine: number } | null => {
        const metaSpan = input.definitionMetadata?.(result)?.span;
        if (metaSpan && Number.isInteger(metaSpan.startLine) && Number.isInteger(metaSpan.endLine)) {
            return metaSpan;
        }
        if (Number.isInteger(result.startLine) && Number.isInteger(result.endLine)) {
            return { startLine: result.startLine!, endLine: result.endLine! };
        }
        return null;
    };

    const top = input.candidateResult(input.candidates[0]!);
    if (!isExecutableSymbolKind(top.symbolKind)) {
        return [...input.candidates];
    }
    const topSpan = resolveSpan(top);
    if (!topSpan) {
        return [...input.candidates];
    }
    const queryTokens = extractAdaptiveQueryTokens(input.semanticQuery);
    const topCoverage = computeExecutableIdentifierCoverage(top, queryTokens);
    const scanEnd = Math.min(input.candidates.length, ENCLOSING_OWNER_SCAN_LIMIT);
    for (let index = 1; index < scanEnd; index += 1) {
        const candidateResult = input.candidateResult(input.candidates[index]!);
        if (candidateResult.relativePath !== top.relativePath) continue;
        if (!isExecutableSymbolKind(candidateResult.symbolKind)) continue;
        const candidateSpan = resolveSpan(candidateResult);
        if (
            !candidateSpan
            || candidateSpan.startLine >= topSpan.startLine
            || candidateSpan.endLine < topSpan.endLine
        ) {
            continue;
        }
        const candidateCoverage = computeExecutableIdentifierCoverage(candidateResult, queryTokens);
        if (candidateCoverage.exec && candidateCoverage.covered > topCoverage.covered) {
            const promoted = [...input.candidates];
            const [owner] = promoted.splice(index, 1);
            promoted.unshift(owner!);
            return promoted;
        }
    }
    return [...input.candidates];
}
