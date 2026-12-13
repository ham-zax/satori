import { normalizeLanguageId } from "@satori-code/core";
import { SEARCH_OPERATOR_PREFIX_MAX_CHARS } from "./search-constants.js";
import { DEFAULT_SEARCH_FLAGS } from "./search-flags.js";
import type {
    SearchIntentConfidence,
    EntrypointQueryIntent,
    EntrypointQueryIntentKind,
    SearchLexicalTerm,
    SearchLexicalTermKind,
    SearchQueryIntent,
    SearchQueryPlan,
    SearchReferenceDirection,
    SearchRouteContract,
    SearchRouteKind,
    SearchRouteReason,
} from "./search-lexical-scoring.js";

const SEARCH_OPERATOR_KEYS = new Map<string, keyof SearchOperatorFilters>([
    ["lang", "lang"], ["path", "path"], ["-path", "excludePath"], ["must", "must"], ["exclude", "exclude"],
]);
// English filler only. Words that are also common identifiers or keywords
// (get, set, new, not, all, each, after, before) stay searchable.
const SEARCH_QUERY_STOPWORDS = new Set([
    "a", "about", "an", "and", "are", "as", "at", "be", "been", "being", "by", "can", "could",
    "did", "do", "does", "find", "for", "from", "had", "has", "have", "how",
    "in", "into", "is", "it", "its", "logic", "of", "or", "should", "than", "that", "the", "their",
    "them", "there", "these", "they", "this", "those", "to", "used", "uses", "using", "via",
    "was", "were", "what", "when", "where", "which", "who", "whose", "why", "will", "would",
    "you", "your",
]);
const SEARCH_STRUCTURAL_CUE_WORDS = new Set([
    "call", "calls", "caller", "callers", "callee", "callees",
    "own", "owns", "owner", "owners", "owning", "reference", "references",
]);
const SEARCH_EXPLICIT_TARGET_FRAME_WORDS = new Set([
    ...SEARCH_QUERY_STOPWORDS,
    ...SEARCH_STRUCTURAL_CUE_WORDS,
    "called", "referenced", "usage", "use",
    "import", "imports", "imported",
    "instantiate", "instantiated", "instantiation",
]);

function classifyEntrypointQueryIntent(
    normalizedQuery: string,
    testSeeking: boolean,
    explicitTestSeeking: boolean,
): EntrypointQueryIntent {
    const startupCue = /\b(start|starts|started|starting|startup|launch|launches|launched|launching|enter|enters|entered|entering|entry|entrypoint|bootstrap|bootstraps|bootstrapped|bootstrapping|invoke|invokes|invoked|invoking)\b/.test(normalizedQuery);
    const commandSubject = /\b(command[- ]line(?: interface| application)?|cli|terminal command|installed command|binary|executable|application)\b/.test(normalizedQuery);
    const declarationCue = /\b(declar(?:e|es|ed|ation)|manifest|project scripts?|package scripts?|configured as|registered as)\b/.test(normalizedQuery);
    const targetCue = /\btarget\b/.test(normalizedQuery);
    const developmentCue = /\b(dev|development|local)\b/.test(normalizedQuery)
        || /\bdevelopment script\b/.test(normalizedQuery);
    const postStartupCue = /\b(after (?:the )?(?:command|application|cli) (?:has )?(?:already )?started|after argument parsing|shutdown|shut down|post-startup|runtime helper|execute(?:s|d|ing)? (?:a )?request)\b/.test(normalizedQuery);
    const installedCommandCue = /\b(installed command|terminal command|binary|executable)\b/.test(normalizedQuery);
    const kinds: EntrypointQueryIntentKind[] = [];
    const reasons: string[] = [];

    if (postStartupCue) {
        return {
            kinds: ["post_startup_runtime"],
            reasons: ["post_startup_runtime_cue"],
        };
    }
    if (explicitTestSeeking && startupCue) {
        return {
            kinds: ["test_startup"],
            reasons: ["test_startup_cue"],
        };
    }
    if (developmentCue && startupCue) {
        return {
            kinds: ["development_execution"],
            reasons: ["development_execution_cue"],
        };
    }
    if (testSeeking && startupCue) {
        return {
            kinds: ["test_startup"],
            reasons: ["test_startup_cue"],
        };
    }
    if (declarationCue && commandSubject) {
        kinds.push("command_declaration");
        reasons.push("command_declaration_cue");
    }
    if ((startupCue || targetCue) && commandSubject && installedCommandCue) {
        kinds.push("installed_command_ownership");
        reasons.push("installed_command_ownership_cue");
    } else if (startupCue && commandSubject && !declarationCue) {
        kinds.push("application_startup_ownership");
        reasons.push("application_startup_ownership_cue");
    }

    return { kinds, reasons };
}

type SearchOperatorFilters = {
    lang: string[];
    path: string[];
    excludePath: string[];
    must: string[];
    exclude: string[];
};

type SearchOperatorToken = { start: number; end: number; key: keyof SearchOperatorFilters; value: string };

export type ParsedSearchOperators = SearchOperatorFilters & {
    semanticQuery: string;
    prefixBlockChars: number;
};

/** End of a quotation at an opening delimiter, exclusive. */
export function readSearchQueryQuoteEnd(query: string, start: number): number | undefined {
    const quote = query[start];
    if (quote !== '"' && quote !== "'" && quote !== "`") return undefined;
    if (start > 0 && /[\w\\]/.test(query[start - 1])) return undefined;
    for (let end = start + 1; end < query.length; end++) {
        const char = query[end];
        if (char === quote) return end + 1;
        if (quote === '"' && char === "\\" && /["\\]/.test(query[end + 1] ?? "")) end++;
    }
    return undefined;
}

function unquoteOperatorValue(value: string): string {
    const trimmed = value.trim();
    if (trimmed.length < 2) {
        return trimmed;
    }

    if (trimmed.startsWith("\"") && trimmed.endsWith("\"")) {
        const inner = trimmed.slice(1, -1);
        return inner.replace(/\\"/g, "\"").replace(/\\\\/g, "\\");
    }

    return trimmed;
}

function deriveOperatorOnlySemanticQuery(operators: ParsedSearchOperators): string | null {
    const mustTerms = operators.must.map((value) => value.trim()).filter(Boolean);
    if (mustTerms.length > 0) {
        return mustTerms.join(" ");
    }

    const pathTerms = operators.path.map((value) => value.trim()).filter(Boolean);
    if (pathTerms.length > 0) {
        return pathTerms.join(" ");
    }

    const languageTerms = operators.lang.map((value) => value.trim()).filter(Boolean);
    if (languageTerms.length > 0) {
        return languageTerms.join(" ");
    }

    return null;
}

export function scanSearchQueryPrefix(query: string) {
    const maxPrefixChars = query.trim() ? Math.min(SEARCH_OPERATOR_PREFIX_MAX_CHARS, query.length) : 0;
    const operatorTokens: SearchOperatorToken[] = [];
    const semanticTokens: string[] = [];
    let blankLineOffset: number | undefined;
    let cursor = 0;
    // The cutoff limits token starts. A token already started owns its full value.
    while (cursor < maxPrefixChars) {
        if (query.startsWith("\n\n", cursor)) {
            blankLineOffset = cursor;
            cursor += 2;
            break;
        }
        if (/\s/.test(query[cursor])) {
            cursor++;
            continue;
        }
        const start = cursor;
        let unclosedDoubleQuote = false;
        while (cursor < query.length && !/\s/.test(query[cursor])) {
            const char = query[cursor];
            const quoteEnd = readSearchQueryQuoteEnd(query, cursor);
            if (quoteEnd !== undefined) {
                cursor = quoteEnd;
            } else if (char === '"' && (cursor === 0 || !/[\w\\]/.test(query[cursor - 1]))) {
                cursor = query.length;
                unclosedDoubleQuote = true;
            } else {
                cursor += char === "\\" && cursor + 1 < query.length ? 2 : 1;
            }
        }
        const token = query.slice(start, cursor);
        if (token.startsWith("\\") && token.length > 1) {
            semanticTokens.push(token.slice(1));
            continue;
        }
        const separator = token.indexOf(":");
        const key = separator > 0 ? SEARCH_OPERATOR_KEYS.get(token.slice(0, separator)) : undefined;
        if (!key || unclosedDoubleQuote) {
            semanticTokens.push(token);
            continue;
        }
        let value = unquoteOperatorValue(token.slice(separator + 1));
        if (value.length === 0) {
            continue;
        }
        if (key === "lang") {
            value = normalizeLanguageId(value);
        } else if (key === "path" || key === "excludePath") {
            value = value.replace(/\\/g, "/");
        }
        operatorTokens.push({ start, end: cursor, key, value });
    }

    return {
        operatorTokens,
        semanticQuery: [semanticTokens.join(" ").trim(), query.slice(cursor).trim()]
            .filter(Boolean).join(blankLineOffset === undefined ? " " : "\n"),
        prefixBlockChars: blankLineOffset ?? maxPrefixChars,
    };
}

export function parseSearchOperators(query: string): ParsedSearchOperators {
    const { operatorTokens, semanticQuery, prefixBlockChars } = scanSearchQueryPrefix(query);
    const operators: ParsedSearchOperators = {
        semanticQuery, prefixBlockChars, lang: [], path: [], excludePath: [], must: [], exclude: [],
    };
    for (const { key, value } of operatorTokens) operators[key].push(value);
    operators.semanticQuery ||= deriveOperatorOnlySemanticQuery(operators) ?? "";
    return operators;
}

function tokenizeLexicalTerms(tokens: string[]): SearchLexicalTerm[] {
    const terms = new Map<string, SearchLexicalTerm>();
    const addTerm = (value: string, kind: SearchLexicalTermKind): void => {
        const normalized = value
            .replace(/^['"`]+|['"`]+$/g, "")
            .replace(/[(){}\[\],;]+/g, " ")
            .replace(/^[!?.,:]+|[!?.,:]+$/g, "")
            .trim()
            .toLowerCase();
        if (normalized.length === 0) {
            return;
        }

        const existing = terms.get(normalized);
        if (!existing || (existing.kind === "fragment" && kind === "whole")) {
            terms.set(normalized, { value: normalized, kind });
        }
    };

    for (const token of tokens) {
        const trimmed = token.trim();
        if (trimmed.length === 0) {
            continue;
        }

        addTerm(trimmed, "whole");
    }

    for (const token of tokens) {
        const trimmed = token.trim();
        if (trimmed.length === 0) {
            continue;
        }
        const expanded = trimmed
            .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
            .replace(/[/\\._:-]+/g, " ")
            .replace(/[(){}\[\],;]+/g, " ")
            .toLowerCase();
        for (const part of expanded.split(/\s+/)) {
            const normalizedPart = part.trim();
            if (normalizedPart.length >= 2) {
                addTerm(normalizedPart, "fragment");
            }
        }
    }

    return Array.from(terms.values());
}

const KNOWN_COMPOUND_PAIRS: Array<[string, string, string]> = [
    ["bail", "out", "bailout"],
    ["clean", "up", "cleanup"],
    ["tear", "down", "teardown"],
    ["set", "up", "setup"],
    ["shut", "down", "shutdown"],
    ["fall", "back", "fallback"],
    ["roll", "back", "rollback"],
    ["hook", "up", "hookup"],
    ["look", "up", "lookup"],
    ["build", "out", "buildout"],
    ["work", "around", "workaround"],
    ["time", "out", "timeout"],
];

/**
 * Build the lexical fallback terms for a query.
 *
 * `options.compoundJoin` is the ONLY input. This function used to fall back to
 * resolveSearchFlags(), which reads process.env.SATORI_SEARCH_FLAGS, so its
 * behavior depended on ambient process state that no caller passed in and that
 * no caller could see. Every production caller now passes the flag explicitly
 * (search-execution.ts), so the env read is gone: a missing option means "use
 * the flag's default", not "use whatever the environment happens to say".
 */
export function buildSearchLexicalFallbackTerms(
    semanticQuery: string,
    options?: { compoundJoin?: boolean },
): string[] {
    const enableCompoundJoin = options?.compoundJoin ?? DEFAULT_SEARCH_FLAGS.compound_join;
    const tokens = semanticQuery
        .split(/\s+/)
        .map((token) => token.trim())
        .filter((token) => token.length > 0);
    const rawTokens = [...tokens];
    if (enableCompoundJoin) {
        const lowerTokens = tokens.map((t) => t.toLowerCase().replace(/^[^a-z0-9]+|[^a-z0-9]+$/gi, ""));
        for (let i = 0; i < lowerTokens.length; i++) {
            for (const [w1, w2, joined] of KNOWN_COMPOUND_PAIRS) {
                if (lowerTokens[i] === w1 && lowerTokens[i + 1] === w2) {
                    rawTokens.push(joined);
                } else if (lowerTokens[i] === joined) {
                    rawTokens.push(w1);
                }
            }
        }
    }
    const ranked = tokenizeLexicalTerms(rawTokens)
        .map((term, index) => ({
            index,
            value: term.value
                .replace(/^[^a-z0-9]+|[^a-z0-9]+$/gi, "")
                .toLowerCase(),
        }))
        .filter((term) => (
            term.value.length >= 3
            && !SEARCH_QUERY_STOPWORDS.has(term.value)
        ));
    const deduped = new Map<string, { index: number; value: string }>();
    for (const term of ranked) {
        if (!deduped.has(term.value)) {
            deduped.set(term.value, term);
        }
    }
    return [...deduped.values()]
        .sort((left, right) => (
            Number(SEARCH_STRUCTURAL_CUE_WORDS.has(right.value))
            - Number(SEARCH_STRUCTURAL_CUE_WORDS.has(left.value))
            || right.value.length - left.value.length
            || left.index - right.index
            || left.value.localeCompare(right.value)
        ))
        .slice(0, 8)
        .map((term) => term.value);
}

function isIdentifierLikeToken(token: string): boolean {
    const trimmed = token.trim();
    if (trimmed.length === 0) {
        return false;
    }
    return /[A-Z]/.test(trimmed)
        || /[_/\\.\-:]/.test(trimmed)
        || /\d/.test(trimmed);
}

function normalizeExactIdentifierTarget(token: string): string | null {
    const normalized = token
        .trim()
        .replace(/^[('"`\[{]+/, "")
        .replace(/[?'"`)\]},;]+$/, "");
    if (!/^[A-Za-z_$][A-Za-z0-9_$]*(?:(?:\.|#|\/|::)[A-Za-z_$][A-Za-z0-9_$]*)*$/.test(normalized)) {
        return null;
    }
    if (!/[A-Z_]/.test(normalized) && !/(?:\.|#|\/|::)/.test(normalized)) {
        return null;
    }
    return normalized;
}

function hasCodeIdentifierShape(target: string): boolean {
    return /[a-z0-9][A-Z]|_|\.|#|\/|::/.test(target);
}

function normalizeFrameWord(token: string): string {
    return token
        .trim()
        .replace(/^[^A-Za-z0-9_$]+|[^A-Za-z0-9_$]+$/g, "")
        .toLowerCase();
}

function extractExactIdentifierTarget(tokens: string[], referenceSeeking: boolean): string | undefined {
    const candidateEntries = tokens
        .map((token, index) => ({
            index,
            target: normalizeExactIdentifierTarget(token),
        }))
        .filter((entry): entry is { index: number; target: string } => {
            if (entry.target === null) return false;
            const normalized = entry.target.toLowerCase();
            return !SEARCH_QUERY_STOPWORDS.has(normalized)
                && !SEARCH_STRUCTURAL_CUE_WORDS.has(normalized);
        });
    if (candidateEntries.length === 0) {
        return undefined;
    }

    // Capitalization alone (e.g. prose acronyms like "JSON" or proper nouns like
    // "Flask") is insufficient evidence of an exact symbol target inside ordinary
    // multi-word prose. Accept capitalization-only tokens only for bare lookups
    // or explicit target-only frames (e.g. "callers of JSON", "what does JSON call").
    const candidateIndices = new Set(candidateEntries.map((entry) => entry.index));
    const isBareOrExplicitTargetFrame = tokens.length === 1 || tokens.every((token, index) => {
        if (candidateIndices.has(index)) return true;
        const word = normalizeFrameWord(token);
        return word.length === 0 || SEARCH_EXPLICIT_TARGET_FRAME_WORDS.has(word)
            || (referenceSeeking && /^(?:tests?|specs?)$/.test(word));
    });
    if (isBareOrExplicitTargetFrame) {
        const targets = [...new Set(candidateEntries.map((entry) => entry.target))];
        return targets.length === 1 ? targets[0] : undefined;
    }

    const codeShapedEntries = candidateEntries.filter((entry) => hasCodeIdentifierShape(entry.target));
    const codeShapedTargets = [...new Set(codeShapedEntries.map((entry) => entry.target))];
    if (codeShapedTargets.length !== 1) {
        return undefined;
    }
    // A long multi-concept behavioral question that mentions one code-shaped
    // subject alongside many other domain terms (e.g. "Where is a CreateDecision
    // RPC request encoded into array wire format...") asks for the behavior's
    // owner, not a direct symbol-registry lookup on that single mentioned noun.
    const codeShapedIndices = new Set(codeShapedEntries.map((entry) => entry.index));
    let nonFrameProseTokens = 0;
    for (let index = 0; index < tokens.length; index += 1) {
        if (codeShapedIndices.has(index)) continue;
        const word = normalizeFrameWord(tokens[index]!);
        if (word.length > 0 && !SEARCH_EXPLICIT_TARGET_FRAME_WORDS.has(word)) {
            nonFrameProseTokens += 1;
        }
    }
    return nonFrameProseTokens <= 3 ? codeShapedTargets[0] : undefined;
}

function resolveReferenceDirection(query: string): SearchReferenceDirection {
    const normalized = query.toLowerCase();
    if (/\b(?:callees?|what\s+(?:does|do)\b.*\bcall)\b/.test(normalized)) {
        return "callees";
    }
    if (/\b(?:callers?|who\s+calls?|who\s+uses?|references?\s+(?:to|of))\b/.test(normalized)) {
        return "callers";
    }
    return "both";
}

function extractQuotedLiteralPhrases(query: string): string[] {
    const phrases = new Set<string>();
    const pattern = /(["'`])([^"'`]+?)\1/g;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(query)) !== null) {
        const normalized = match[2]
            .trim()
            .replace(/\s+/g, " ")
            .toLowerCase();
        if (normalized.length >= 3) {
            phrases.add(normalized);
        }
    }
    return Array.from(phrases.values()).slice(0, 4);
}

function buildRouteContract(kind: SearchRouteKind, reason: SearchRouteReason): SearchRouteContract {
    if (kind === "exact_identifier") {
        return {
            kind,
            reason,
            deterministicFirst: true,
            navigation: "required",
            allowedSources: ["registry", "tracked_lexical", "dense", "sparse"],
            currentProviderBudget: { semanticPassesPerAttempt: 1, rerankCalls: 0 },
        };
    }
    if (kind === "exact_path") {
        return {
            kind,
            reason,
            deterministicFirst: true,
            navigation: "preferred",
            allowedSources: ["registry", "live_path", "tracked_lexical", "dense", "sparse"],
            currentProviderBudget: { semanticPassesPerAttempt: 1, rerankCalls: 0 },
        };
    }
    if (kind === "literal") {
        return {
            kind,
            reason,
            deterministicFirst: true,
            navigation: "not_required",
            allowedSources: ["tracked_lexical", "sparse", "dense"],
            currentProviderBudget: { semanticPassesPerAttempt: 1, rerankCalls: 0 },
        };
    }
    if (kind === "references") {
        return {
            kind,
            reason,
            deterministicFirst: true,
            navigation: "preferred",
            allowedSources: ["registry", "relationships", "tracked_lexical", "dense", "sparse"],
            currentProviderBudget: { semanticPassesPerAttempt: 2, rerankCalls: 1 },
        };
    }
    if (kind === "ownership") {
        return {
            kind,
            reason,
            deterministicFirst: true,
            navigation: "preferred",
            allowedSources: ["registry", "tracked_lexical", "dense", "sparse"],
            currentProviderBudget: { semanticPassesPerAttempt: 2, rerankCalls: 1 },
        };
    }
    if (kind === "structural") {
        return {
            kind,
            reason,
            deterministicFirst: true,
            navigation: "preferred",
            allowedSources: ["registry", "relationships", "dense", "sparse"],
            currentProviderBudget: { semanticPassesPerAttempt: 2, rerankCalls: 1 },
        };
    }
    if (kind === "configuration") {
        return {
            kind,
            reason,
            deterministicFirst: true,
            navigation: "not_required",
            allowedSources: ["tracked_lexical", "registry", "sparse", "dense"],
            currentProviderBudget: { semanticPassesPerAttempt: 1, rerankCalls: 0 },
        };
    }
    return {
        kind,
        reason,
        deterministicFirst: false,
        navigation: "not_required",
        allowedSources: ["dense", "sparse", "tracked_lexical"],
        currentProviderBudget: { semanticPassesPerAttempt: 2, rerankCalls: 1 },
    };
}

function classifySearchRoute(input: {
    semanticQuery: string;
    intent: SearchQueryIntent;
    identifierTargetPresent: boolean;
    quotedLiteralSeeking: boolean;
    referenceSeeking: boolean;
    parsedOperators?: ParsedSearchOperators;
}): SearchRouteContract {
    const normalizedQuery = input.semanticQuery.toLowerCase();
    const pathOperatorPresent = (input.parsedOperators?.path.length ?? 0) > 0;
    const pathShapedQuery = /(?:^|\s)(?:\.?\.?\/)?[\w@.-]+(?:\/[\w@.-]+)+\.[a-z0-9]+(?:$|\s)/i.test(input.semanticQuery)
        || /\b[\w@.-]+\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|rb|php|json|ya?ml|toml)\b/i.test(input.semanticQuery);
    if (pathOperatorPresent) {
        return buildRouteContract("exact_path", "exact_path_operator");
    }
    if (pathShapedQuery) {
        return buildRouteContract("exact_path", "path_shaped_query");
    }
    if (input.quotedLiteralSeeking) {
        return buildRouteContract("literal", "quoted_literal");
    }
    const strongConfigurationCue = /\b(config|configuration|setting|settings|constant|constants|environment|env|flag|flags)\b/.test(normalizedQuery);
    const configuredPredicate = /\b(?:where|how)\s+(?:is|are|was|were)\s+[^\n]*\bconfigured\b/.test(normalizedQuery);
    if (strongConfigurationCue || configuredPredicate) {
        return buildRouteContract("configuration", "configuration_cue");
    }
    if (input.referenceSeeking) {
        return buildRouteContract("references", "reference_cue");
    }
    const explicitOwnershipCue = /\b(who\s+owns?|owner|owning)\b/.test(normalizedQuery);
    const exactWhereIsCue = input.identifierTargetPresent
        && /\bwhere\s+is\b/.test(normalizedQuery);
    // A leading scope can identify the subsystem without naming an exact
    // symbol. Keep ownership intent without looking up the scope as a target.
    const scopedWhereIsCue = /^\s*(?:in|within)\s+[^?\n]+\bwhere\s+is\b/.test(normalizedQuery);
    if (explicitOwnershipCue || exactWhereIsCue || scopedWhereIsCue) {
        return buildRouteContract("ownership", "ownership_cue");
    }
    if (/\b(architecture|architectural|trace|pipeline|flow|entrypoint|call\s+graph|structure|structural)\b/.test(normalizedQuery)) {
        return buildRouteContract("structural", "structural_cue");
    }
    if (input.intent === "identifier") {
        return buildRouteContract("exact_identifier", "identifier_intent");
    }
    if (input.intent === "mixed") {
        return buildRouteContract("mixed", "mixed_intent");
    }
    if (input.intent === "semantic") {
        return buildRouteContract("conceptual", "conceptual_intent");
    }
    return buildRouteContract("conceptual", "uncertain_fallback");
}

export function buildSearchQueryPlan(
    semanticQuery: string,
    hybridEnabled: boolean,
    parsedOperators?: ParsedSearchOperators,
): SearchQueryPlan {
    const tokens = semanticQuery
        .split(/\s+/)
        .map((token) => token.trim())
        .filter((token) => token.length > 0);
    const normalizedQuery = semanticQuery.toLowerCase();
    const normalizedTokens = tokens.map((token) => token.toLowerCase());
    const identifierTokens = tokens.filter((token) => isIdentifierLikeToken(token));
    const naturalLanguageTokens = tokens
        .filter((token) => (
            !isIdentifierLikeToken(token)
            && (SEARCH_QUERY_STOPWORDS.has(token.toLowerCase()) || token.length >= 4)
        ))
        .map((token) => token.toLowerCase());
    const singleBareLookup = tokens.length === 1
        && /^[a-z][a-z0-9]{2,63}$/.test(tokens[0])
        && !SEARCH_QUERY_STOPWORDS.has(normalizedTokens[0] || "");
    // A lone leading capital ("Go", "React", "C++") is a proper noun in a
    // question, not a typed symbol. Pinning on it holds whichever candidate
    // shares any query word above the reranker, so require identifier shape.
    const exactPinEligible = identifierTokens.some((token) => /_|[a-z0-9][A-Z]/.test(token));
    const quotedLiteralPhrases = extractQuotedLiteralPhrases(semanticQuery);
    const quotedLiteralSeeking = quotedLiteralPhrases.length > 0;
    const lexicalSourceTokens = identifierTokens.length > 0 && naturalLanguageTokens.length > 0
        ? [
            ...identifierTokens,
            ...tokens.filter((token) => !isIdentifierLikeToken(token)),
        ]
        : (identifierTokens.length > 0 ? identifierTokens : tokens);
    const lexicalTerms = tokenizeLexicalTerms(lexicalSourceTokens)
        .filter((term) => !SEARCH_QUERY_STOPWORDS.has(term.value))
        .slice(0, 8);
    // In a behavioral question, a when-clause describes the trigger; its calls
    // do not ask for the callers or references of the implementation.
    const referenceQuestion = /^\s*(?:where|how)\s+(?:does|do|is|are)\b/.test(normalizedQuery)
        ? normalizedQuery.split(/\bwhen\b/, 1)[0]
        : normalizedQuery;
    const explicitReferenceSeeking = /\b(used|uses?|usage|references?|referenced|calls?|callers?|callees?|called|imports?|imported|instantiat(?:e|ed|ion))\b/.test(referenceQuestion);
    const referenceSeeking = explicitReferenceSeeking;
    const exactIdentifierTarget = extractExactIdentifierTarget(tokens, referenceSeeking);
    const rawTestSeeking = /\b(test|tests|tested|testing|spec|specs|coverage|assert|asserts|assertion|assertions|fixture|fixtures|mock|mocks|mocked|stub|stubs)\b/.test(normalizedQuery)
        || /\.test\b/.test(normalizedQuery)
        || /\.spec\b/.test(normalizedQuery);
    const explicitTestSeeking = /\b(test|tests|tested|testing|spec|specs|coverage|assert|asserts|assertion|assertions)\b/.test(normalizedQuery)
        || /\.test\b/.test(normalizedQuery)
        || /\.spec\b/.test(normalizedQuery);
    const entrypointIntent = classifyEntrypointQueryIntent(
        normalizedQuery,
        rawTestSeeking,
        explicitTestSeeking,
    );
    const testSeeking = rawTestSeeking
        && !entrypointIntent.kinds.includes("development_execution");
    const documentationSeeking = /\b(doc|docs|documentation|documented|explained|readme|guide|manual)\b/.test(normalizedQuery);
    const declarationSeeking = !testSeeking && !documentationSeeking && (
        /\b(?:type|types|typedef|interface|interfaces|enum|enums|struct|structs|const|constant|constants)\s+(?:definition|declaration|signature|fields|members|values|variants|alias)\b/.test(normalizedQuery)
        || /\b(?:defined|declared)\s+as\s+(?:a|an)\s+(?:type|interface|enum|struct|constant)\b/.test(normalizedQuery)
        || /\b(?:show|find|get|display|inspect|locate|what|which|where)\b[^?\n]{0,40}\b(?:type|types|typedef|interface|interfaces|enum|enums|struct|structs|const|constant|constants)\b(?!\s+(?:is|are)?\s*(?:validated|checked|enforced|resolved|parsed|converted|cast|serialized|deserialized|handled|used|applied|compared|computed|evaluated|when|during|in)\b)/.test(normalizedQuery)
    );
    const writerSeeking = /\b(writes?|writing|written|updates?|updated|updating|creates?|created|creating|generates?|generated|generating|emits?|emitted|emitting|persists?|persisted|persisting|configures?|configured|configuring|installs?|installed|installing)\b/.test(normalizedQuery);
    const implementationCue = /\b(implement|implements|implemented|implementation|owner|owning|built|build|builds|builder|construct|constructed|create|creates|created|install|installs|installed|emit|emits|emitted|producer|produces|normalize|normalizes|normalized|cap|caps|capped|script|scripts|check|checks|checked|wire|wired|assemble|assembles|assembled|decide|decides|decided|deciding|freshness|reconcile|reconciles|reconciled|reconciliation|control)\b/.test(normalizedQuery);
    const behavioralHowCue = /\bhow\s+(?:does|do|is|are)\b[^\n?]*\b(?:send|sends|sending|reject|rejects|rejecting|drop|drops|dropping|cancel|cancels|cancelling|queue|queues|queuing|dispatch|dispatches|dispatching|route|routes|routing|handle|handles|handling|block|blocks|blocking|prevent|prevents|preventing|validate|validates|validating|gate|gates|gating|control|controls|controlling|decide|decides|deciding|determine|determines|determining|select|selects|selecting|choose|chooses|choosing)\b/.test(normalizedQuery);
    const behavioralOwnerSeeking = !testSeeking && (
        /\bwhere\s+is\b.*\b(?:implemented|enforced)\b/.test(normalizedQuery)
        || /\bwhich\s+implementation\s+owns?\b/.test(normalizedQuery)
        || /\bwhat\s+(?:blocks|prevents|validates|gates|controls|decides|determines|selects|chooses)\b/.test(normalizedQuery)
        || (!documentationSeeking && !writerSeeking && behavioralHowCue)
    );
    const ownerWhereSeeking = identifierTokens.length > 0
        && !explicitReferenceSeeking
        && /\bwhere\s+(?:does|is|are)\b/.test(normalizedQuery);
    const implementationSeeking = !testSeeking && (implementationCue || ownerWhereSeeking || writerSeeking);

    let intent: SearchQueryIntent = "uncertain";
    let confidence: SearchIntentConfidence = "low";
    const reasons: string[] = [];

    if (identifierTokens.length > 0 && naturalLanguageTokens.length > 0) {
        intent = "mixed";
        confidence = identifierTokens.length >= 2 ? "high" : "medium";
        reasons.push("identifier_terms_present", "natural_language_terms_present");
    } else if (identifierTokens.length > 0) {
        intent = "identifier";
        confidence = tokens.length === identifierTokens.length ? "high" : "medium";
        reasons.push(tokens.length === 1 ? "single_identifier_token" : "identifier_tokens_present");
    } else if (singleBareLookup) {
        intent = "uncertain";
        confidence = "medium";
        reasons.push("single_term_lookup");
    } else if (naturalLanguageTokens.length >= 2 || tokens.length >= 4) {
        intent = "semantic";
        confidence = "high";
        reasons.push("natural_language_query");
    } else {
        reasons.push("ambiguous_short_query");
    }
    if (referenceSeeking) {
        reasons.push("reference_seeking_query");
    }
    if (quotedLiteralSeeking) {
        reasons.push("quoted_literal_query");
    }
    if (testSeeking) {
        reasons.push("test_seeking_query");
    }
    if (implementationSeeking) {
        reasons.push("implementation_seeking_query");
    }
    if (behavioralOwnerSeeking) {
        reasons.push("behavioral_owner_seeking_query");
    }
    if (writerSeeking) {
        reasons.push("writer_seeking_query");
    }
    reasons.push(...entrypointIntent.reasons);
    const route = classifySearchRoute({
        semanticQuery,
        intent,
        identifierTargetPresent: exactIdentifierTarget !== undefined,
        quotedLiteralSeeking,
        referenceSeeking,
        parsedOperators,
    });
    const sparseOnlyRoute = route.kind === "exact_identifier"
        || route.kind === "exact_path"
        || route.kind === "literal"
        || route.kind === "configuration";

    return {
        semanticQuery,
        route,
        ...(exactIdentifierTarget ? { exactIdentifierTarget } : {}),
        ...(route.kind === "references" && exactIdentifierTarget
            ? { referenceDirection: resolveReferenceDirection(semanticQuery) }
            : {}),
        intent,
        confidence,
        reasons,
        quotedLiteralPhrases,
        referenceSeeking,
        testSeeking,
        documentationSeeking,
        declarationSeeking,
        implementationSeeking,
        behavioralOwnerSeeking,
        writerSeeking,
        entrypointIntent,
        lexicalTerms,
        retrievalMode: hybridEnabled
            ? (sparseOnlyRoute ? "lexical" : "hybrid")
            : "dense",
        scorePolicyKind: "topk_only",
        // A single bare word is a lookup: hits that contain the whole word
        // rank above dense neighbours that do not, so fusion cannot tie them.
        exactMatchPinningEnabled: intent === "identifier"
            || singleBareLookup
            || quotedLiteralSeeking
            || (writerSeeking && exactPinEligible),
        rerankAllowed: !sparseOnlyRoute && intent !== "identifier" && !quotedLiteralSeeking && !singleBareLookup,
    };
}
