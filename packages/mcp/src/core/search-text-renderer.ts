/**
 * Compact plain-text rendering of a search_codebase response envelope.
 *
 * The JSON envelope carries its metadata (`meta`-style fields, format
 * version, paths, query, counts, disclosure, hints) BEFORE `results[]`, so
 * an agent slicing the first bytes of a JSON response sees no hits. This
 * renderer puts results first and moves only actionable summaries into a
 * one-line footer. It is purely presentational: the envelope remains the
 * authoritative shape, and `format: "json"` (the default) is unchanged.
 *
 * The input is `unknown` because blocked/error envelopes are produced by
 * several owners (coordinator, readiness probes, setup errors, the raw
 * byte-budget fallback) and do not all satisfy `SearchResponseEnvelope`.
 */

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown): UnknownRecord | undefined {
    return isRecord(value) ? value : undefined;
}

function asText(value: unknown): string | undefined {
    return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
    return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function spanText(span: unknown): string | undefined {
    const record = asRecord(span);
    if (!record) return undefined;
    const start = asNumber(record.startLine);
    const end = asNumber(record.endLine);
    if (start === undefined) return end === undefined ? undefined : String(end);
    return end === undefined || end === start ? String(start) : `${start}-${end}`;
}

function spanStartLine(span: unknown, fallback = 1): number {
    const start = asNumber(asRecord(span)?.startLine);
    return start !== undefined && start > 0 ? Math.floor(start) : fallback;
}

/** Line-numbered source block; numbers align to the widest line number. */
function renderNumberedLines(content: string, firstLine: number): string[] {
    const lines = content.replace(/\n$/, "").split("\n");
    const width = String(firstLine + lines.length - 1).length;
    return lines.map((line, index) => `  ${String(firstLine + index).padStart(width)} ${line}`);
}

function renderPlainLines(content: string): string[] {
    return content.replace(/\n$/, "").split("\n").map((line) => `  ${line}`);
}

/** Header + body lines for one grouped or raw hit. */
function renderHit(result: UnknownRecord, index: number, envelope: UnknownRecord): string[] {
    const target = asRecord(result.target);
    const file = asText(target?.file) ?? asText(result.file) ?? "unknown file";
    const span = target?.span ?? result.span;
    const spanLabel = spanText(span);
    const label = asText(result.displayLabel) ?? asText(result.symbolLabel) ?? asText(result.symbolKind);
    const symbolId = asText(target?.symbolId) ?? asText(result.symbolId);
    const header = `${index + 1}. ${file}${spanLabel ? `:${spanLabel}` : ""}`
        + `${label ? ` [${label}]` : ""}`
        + `${symbolId ? ` (${symbolId})` : ""}`;

    // A per-result verified excerpt wins; the envelope-level hydrated source
    // belongs to the top hit when that hit carries no excerpt of its own.
    const excerpt = asRecord(result.sourceExcerpt)
        ?? (index === 0 ? asRecord(envelope.hydratedExactSource) : undefined);
    const excerptContent = asText(excerpt?.content);

    const lines = [header];
    if (excerptContent) {
        const firstLine = spanStartLine(
            excerpt?.returnedSpan ?? excerpt?.span ?? span,
            spanStartLine(span),
        );
        lines.push(...renderNumberedLines(excerptContent, firstLine));
        return lines;
    }

    const preview = asText(result.preview);
    if (preview) {
        lines.push(...renderPlainLines(preview));
        return lines;
    }

    const content = asText(result.content);
    if (content) {
        lines.push(...renderNumberedLines(content, spanStartLine(span)));
    }
    return lines;
}

function warningCodes(envelope: UnknownRecord): string[] {
    const warnings = envelope.warnings;
    if (!Array.isArray(warnings)) return [];
    const codes: string[] = [];
    for (const warning of warnings) {
        const code = typeof warning === "string"
            ? warning
            : asText(asRecord(warning)?.code);
        if (code && !codes.includes(code)) codes.push(code);
    }
    return codes;
}

/** Compact `next=<tool>` hint; the full recommended args stay JSON-only. */
function nextActionText(envelope: UnknownRecord): string | undefined {
    const action = asRecord(envelope.recommendedNextAction);
    const tool = asText(action?.tool);
    if (!tool) return undefined;
    const args = asRecord(action?.args);
    const cursor = asText(args?.cursor);
    if (cursor) return `next=${tool} cursor=${cursor}`;
    const resultIndex = asNumber(action?.resultIndex)
        ?? asNumber(args?.resultIndex);
    return resultIndex === undefined
        ? `next=${tool}`
        : `next=${tool}#${Math.floor(resultIndex)}`;
}

function literalCoverageText(envelope: UnknownRecord): string | undefined {
    const coverage = asRecord(asRecord(envelope.hints)?.literalCoverage);
    const status = asText(coverage?.status);
    if (!status) return undefined;
    const returned = asNumber(coverage?.returnedOccurrences);
    const matched = asNumber(coverage?.matchedOccurrences);
    return returned !== undefined && matched !== undefined
        ? `literal=${status} ${Math.floor(returned)}/${Math.floor(matched)}`
        : `literal=${status}`;
}

function continuationCursor(envelope: UnknownRecord): string | undefined {
    return asText(asRecord(envelope.continuation)?.cursor);
}

/** Total groups available across pages, when the envelope discloses it. */
function totalResultCount(envelope: UnknownRecord, shown: number): number {
    const candidates = [
        asNumber(asRecord(envelope.resultCounts)?.availableGroupCount),
        asNumber(asRecord(envelope.disclosure)?.availableGroupCount),
        asNumber(asRecord(envelope.pagination)?.totalGroupCount),
    ];
    for (const candidate of candidates) {
        if (candidate !== undefined && candidate >= shown) return Math.floor(candidate);
    }
    return shown;
}

function footerParts(envelope: UnknownRecord, status: string, shown: number): string[] {
    const parts: string[] = [];
    if (status === "ok") {
        const total = totalResultCount(envelope, shown);
        parts.push(total > shown ? `${shown}/${total} results` : `${shown} results`);
        const cursor = continuationCursor(envelope);
        if (cursor) parts.push(`cursor=${cursor}`);
    }
    const retryAfterMs = asNumber(envelope.retryAfterMs);
    if (retryAfterMs !== undefined) parts.push(`retry-after=${Math.floor(retryAfterMs)}ms`);
    const literal = literalCoverageText(envelope);
    if (literal) parts.push(literal);
    const codes = warningCodes(envelope);
    if (codes.length > 0) parts.push(`warnings=${codes.join(",")}`);
    const next = nextActionText(envelope);
    if (next) parts.push(next);
    return parts;
}

/**
 * Render a parsed search_codebase envelope as compact text: hits first,
 * then a `-- …` footer line carrying only non-empty actionable info
 * (shown/total, continuation cursor, literal coverage, warning codes,
 * next action). Blocked/error envelopes lead with their status, reason or
 * code, and message instead.
 */
export function renderSearchResponseText(envelope: unknown): string {
    if (!isRecord(envelope)) {
        return typeof envelope === "string" ? envelope : JSON.stringify(envelope) ?? "";
    }

    const status = asText(envelope.status) ?? "unknown";
    const results = Array.isArray(envelope.results)
        ? envelope.results.filter(isRecord)
        : [];
    const lines: string[] = [];

    if (status !== "ok") {
        const reason = asText(envelope.reason);
        const code = asText(envelope.code);
        lines.push(
            `status=${status}`
            + `${reason ? ` reason=${reason}` : ""}`
            + `${code ? ` code=${code}` : ""}`,
        );
        const message = asText(envelope.message)
            ?? asText(asRecord(envelope.indexingFailure)?.errorMessage);
        if (message) lines.push(message);
    }

    results.forEach((result, index) => {
        lines.push(...renderHit(result, index, envelope));
    });

    if (status === "ok" && results.length === 0) {
        lines.push("0 results");
    }

    const parts = footerParts(envelope, status, results.length);
    // Avoid duplicating a lone `0 results` line into the footer.
    const footer = parts.filter((part) => !(status === "ok" && results.length === 0 && part === "0 results"));
    if (footer.length > 0) lines.push(`-- ${footer.join("; ")}`);

    return lines.join("\n");
}
