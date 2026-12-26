import { buildSourceIgnoreMatcher } from "../core/source-ignore.js";
import { bindNavigationRevision } from "../core/navigation-revision.js";
import { isUtf8 } from "node:buffer";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
    detectLanguageId,
    isLanguageCapabilitySupportedForExtension,
    isLanguageCapabilitySupportedForLanguage,
    isSearchableLanguageSource,
    pathDeterminedLanguageId,
    recordSourceProcessing,
} from "@satori-code/core";
import {
    McpTool,
    ToolContext,
    absoluteFilesystemPathSchema,
    formatZodError,
} from "./types.js";
import { resolveVectorBackedToolContext } from "./provider-context.js";
import { requireAbsoluteFilesystemPath } from "../utils.js";
import {
    PublishedFileAuthorizationError,
} from "../core/published-file-authorization.js";
import {
    AuthorizedSourceReadError,
    READ_FILE_MAX_BYTES_DEFAULT,
    readAuthorizedPublishedSource,
    readAuthorizedUnindexedSource,
} from "../core/published-source-reader.js";
import { WorkspaceAuthorizationError } from "../core/session-workspace-policy.js";
import {
    getChangedFilesForCodebase,
} from "../core/working-tree-state.js";
import { SEARCH_CHANGED_FILES_CACHE_TTL_MS } from "../core/search-constants.js";
import type {
    ReadFileAnnotatedOutlineStatus,
    ReadFileAnnotatedResponseEnvelope,
    FileOutlineResponseEnvelope,
    ReadFileStructuredErrorResponseEnvelope,
} from "../core/search-types.js";
import {
    SYMBOL_CONTEXT_FORMAT_VERSION,
    SYMBOL_CONTEXT_KIND,
    SYMBOL_CONTEXT_LIMITS,
    composePublicSymbolContextEnvelope,
    exactSymbolOpenRequestSchema,
    openSymbolRequestSchema,
    resolveSymbolContextOperation,
    type ExactSymbolOpenRequest,
    type ResolvedSymbolContextOperation,
} from "../core/symbol-context-public-contract.js";
import type { ComposedSymbolContext } from "../core/symbol-context-composer.js";
import {
    renderBatchedTargetsText,
    renderOrdinaryRangeText,
    renderSymbolContextText,
    type BatchedReadSection,
} from "../core/symbol-context-text-renderer.js";

const openSymbolDescription = "Read bounded symbol source with continuation-aware excerpts.";

/**
 * Lean advertised `open_symbol` shape: field names/types are discoverable,
 * but nested `include`/`budgets` detail is left to the strict runtime
 * schema to keep the serialized tools/list entry small.
 */
const leanOpenSymbolAdvertisedSchema = z.strictObject({
    contractVersion: z.literal(2).optional(),
    symbolId: z.string().min(1).max(512).optional(),
    symbolLabel: z.string().min(1).max(512).optional(),
    context: z.strictObject({
        preset: z.enum(["definition", "implementation", "call_context"]),
        query: z.string().optional(),
        include: z.strictObject({
            source: z.boolean().optional(),
            lexicalContext: z.boolean().optional(),
            callers: z.boolean().optional(),
            callees: z.boolean().optional(),
            followDelegator: z.boolean().optional(),
        }).optional(),
        budgets: z.strictObject({
            sourceBytes: z.number().int().optional(),
            sourceLines: z.number().int().optional(),
            excerpts: z.number().int().optional(),
            siblings: z.number().int().optional(),
            edgesPerDirection: z.number().int().optional(),
            totalResponseBytes: z.number().int().optional(),
        }).optional(),
    }).optional(),
    continuation: z.strictObject({
        kind: z.enum(["source_range", "caller_page", "callee_page"]),
        fingerprint: z.string(),
        startLine: z.number().int().optional(),
        endLine: z.number().int().optional(),
        domains: z.array(z.string()).optional(),
        terminal: z.boolean().optional(),
        cursor: z.string().optional(),
        pageSize: z.number().int().optional(),
    }).optional(),
    startLine: z.number().int().optional(),
    endLine: z.number().int().positive().optional(),
});

// Not z.tuple: its `prefixItems` JSON Schema is rejected by Gemini's function declarations.
const readTargetRangeSchema = z.array(z.number().int().positive()).length(2).refine(([start, end]) => start <= end, {
    message: "range start must not exceed range end.",
});

const readFileTargetSchema = z.strictObject({
    path: z.string().trim().min(1).max(4096),
    symbols: z.array(z.string().trim().min(1).max(512)).min(1).max(12).optional(),
    ranges: z.array(readTargetRangeSchema).min(1).max(10).optional(),
    start_line: z.number().int().positive().optional(),
    end_line: z.number().int().positive().optional(),
});

export type ReadFileTarget = z.infer<typeof readFileTargetSchema>;

/** Default batched-read budget: ~4 bytes per token across the whole batch. */
const READ_FILE_BATCH_MAX_TOKENS_DEFAULT = 4000;
const READ_FILE_BATCH_BYTES_PER_TOKEN = 4;

export const readFileInputSchema = z.object({
    path: z.string().trim().min(1).max(4096).optional().describe("Absolute or root-relative path."),
    codebaseRoot: absoluteFilesystemPathSchema(
        "Optional root binding.",
    ).optional(),
    start_line: z.number().int().positive().optional().describe("Start line (1-based)."),
    end_line: z.number().int().positive().optional().describe("End line (1-based, inclusive)."),
    mode: z.enum(["plain", "annotated"]).optional().describe("plain|annotated (default plain)."),
    format: z.enum(["json", "text"]).optional().describe("json|text (default json; targets[] default text)."),
    presentation: z.enum(["compact", "full"]).optional().describe("compact|full (ordinary reads)."),
    symbol: z.string().trim().min(1).max(512).optional().describe("Symbol name/ID shorthand."),
    open_symbol: openSymbolRequestSchema.optional().describe(openSymbolDescription),
    targets: z.array(readFileTargetSchema).min(1).max(12).optional().describe("Batch: up to 12 files, ranges each. Exclusive with path."),
    max_tokens: z.number().int().min(1).max(16000).optional().describe("Batch budget (~tokens x4 bytes). Default 4000."),
}).strict().superRefine((input, ctx) => {
    if (input.path !== undefined && input.targets !== undefined) {
        ctx.addIssue({ code: "custom", path: ["targets"], message: "targets is mutually exclusive with path; pass one or the other." });
    }
    if (input.path === undefined && input.targets === undefined) {
        ctx.addIssue({ code: "custom", path: ["path"], message: "path is required when targets is not provided." });
    }
    if (input.max_tokens !== undefined && input.targets === undefined) {
        ctx.addIssue({ code: "custom", path: ["max_tokens"], message: "max_tokens applies only to targets batch reads." });
    }
    if (input.targets !== undefined) {
        if (input.mode === "annotated") {
            ctx.addIssue({ code: "custom", path: ["mode"], message: "mode=annotated cannot be combined with targets." });
        }
        for (const field of ["start_line", "end_line", "symbol", "open_symbol", "presentation"] as const) {
            if (input[field] !== undefined) {
                ctx.addIssue({ code: "custom", path: [field], message: `${field} cannot be combined with targets; put ranges on each target.` });
            }
        }
        if (input.targets.reduce((n,t) => n + (t.symbols?.length ?? 0), 0) > 12)
            ctx.addIssue({code:"custom",path:["targets"],message:"At most 12 symbols across a batch."});
        input.targets.forEach((target, index) => {
            if (target.symbols && (target.ranges || target.start_line || target.end_line))
                ctx.addIssue({code:"custom",path:["targets",index],message:"Use symbols or line ranges per target."});
            if (target.ranges !== undefined && (target.start_line !== undefined || target.end_line !== undefined)) {
                ctx.addIssue({ code: "custom", path: ["targets", index, "ranges"], message: "ranges cannot be combined with start_line/end_line on the same target." });
            }
            if (target.start_line !== undefined && target.end_line !== undefined && target.start_line > target.end_line) {
                ctx.addIssue({ code: "custom", path: ["targets", index, "end_line"], message: `start_line (${target.start_line}) must not exceed end_line (${target.end_line}).` });
            }
        });
    }
    if (input.start_line !== undefined && input.end_line !== undefined && input.start_line > input.end_line) {
        ctx.addIssue({
            code: "custom",
            path: ["end_line"],
            message: `start_line (${input.start_line}) must not exceed end_line (${input.end_line}).`,
        });
    }
    if (input.symbol && input.open_symbol) {
        ctx.addIssue({
            code: "custom",
            path: ["symbol"],
            message: "symbol shorthand cannot be combined with open_symbol.",
        });
    }
    const symbolField = input.symbol ? "symbol" : input.open_symbol ? "open_symbol" : undefined;
    if (!symbolField) return;
    if (input.start_line !== undefined || input.end_line !== undefined) {
        ctx.addIssue({
            code: "custom",
            path: [symbolField],
            message: `${symbolField} cannot be combined with top-level line ranges.`,
        });
    }
    if (input.presentation !== undefined) {
        ctx.addIssue({
            code: "custom",
            path: ["presentation"],
            message: `presentation applies only to ordinary reads and cannot be combined with ${symbolField}.`,
        });
    }
});

function splitIntoLines(content: string): string[] {
    if (content.length === 0) {
        return [];
    }

    const lines = content.split(/\r?\n/);
    if (lines.length > 1 && lines[lines.length - 1] === "") {
        lines.pop();
    }
    return lines;
}

function normalizeRelativePath(value: string): string {
    return value.replace(/\\/g, "/");
}

const TOP_LEVEL_DECLARATION = /^(?:(?:export|default|declare|abstract|async|public|private|protected|static|sealed|final|open|internal|external|pub(?:\([^)]*\))?)\s+)*(?:function|class|interface|type|enum|namespace|module|const|let|var|def|struct|trait|impl|fn|func|record|object|data\s+class|test|it|describe|beforeEach|afterEach|beforeAll|afterAll)\b|^(?:test|it|describe|beforeEach|afterEach|beforeAll|afterAll)(?:\.(?:only|skip|todo))?\s*\(/;

type ReadFileCompactEnvelope = {
    presentation: "compact";
    path: string;
    startLine: number;
    endLine: number;
    totalLines: number;
    eof: boolean;
    preview: string;
    source: string;
};

function compactSourceRange(
    lines: string[],
    startLine: number,
    endLine: number,
    totalLines: number,
    absolutePath: string,
): ReadFileCompactEnvelope {
    const declarationAnchor = lines.find(
        (line) => line.length > 0 && !/^\s/.test(line) && TOP_LEVEL_DECLARATION.test(line),
    );
    const firstNonBlank = lines.find((line) => line.trim().length > 0);
    return {
        presentation: "compact",
        path: absolutePath,
        startLine,
        endLine,
        totalLines,
        eof: endLine >= totalLines,
        preview: declarationAnchor ?? firstNonBlank ?? "",
        source: lines.join("\n"),
    };
}

type ReadFileSearchableStatus = 'indexed' | 'indexing';
type ReadFileCodebaseCandidate = {
    path: string;
    status: ReadFileSearchableStatus;
};

type ReadFileIndexingBlock = {
    codebaseRoot: string;
    progressPct: number | null;
    lastUpdated: string | null;
};

type ToolTextResponse = {
    content: Array<{ type: "text"; text: string }>;
    isError?: boolean;
};

const READ_FILE_DISCOVERY_STATUSES = new Set<ReadFileSearchableStatus>(['indexed', 'indexing']);
const READ_FILE_RESOLVE_STATUSES = new Set<ReadFileSearchableStatus>(['indexed']);
/** Statuses that may serve file content via read_file. */
const READ_FILE_CONTENT_ALLOW_STATUSES = new Set<ReadFileSearchableStatus>(['indexed']);

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function readFileErrorResponse(payload: ReadFileStructuredErrorResponseEnvelope) {
    return {
        content: [{
            type: "text" as const,
            text: JSON.stringify(payload, null, 2)
        }],
        isError: true
    };
}

function readFileAuthorizationDenial(input: {
    reason: string;
    code: string;
    path: string;
    message: string;
    maxBytes?: number;
}): ToolTextResponse {
    const payload = {
        status: "error" as const,
        reason: input.reason,
        code: input.code,
        path: input.path,
        ...(input.maxBytes !== undefined ? { maxBytes: input.maxBytes } : {}),
        message: input.message,
    };
    return {
        content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
        isError: true,
    };
}

function publishedFileAuthorizationDenial(error: PublishedFileAuthorizationError, pathValue: string): ToolTextResponse {
    switch (error.code) {
        case "FILE_NOT_PUBLISHED":
            return readFileAuthorizationDenial({
                reason: "file_not_published",
                code: "FILE_NOT_PUBLISHED",
                path: pathValue,
                message: error.message,
            });
        case "FINAL_SYMLINK_REJECTED":
            return readFileAuthorizationDenial({
                reason: "symlink_rejected",
                code: "FINAL_SYMLINK_REJECTED",
                path: pathValue,
                message: error.message,
            });
        case "NOT_A_REGULAR_FILE":
            return readFileAuthorizationDenial({
                reason: "not_a_regular_file",
                code: "NOT_A_REGULAR_FILE",
                path: pathValue,
                message: error.message,
            });
        case "OUTSIDE_CODEBASE_ROOT":
            return outsideIndexedRootResponse(pathValue);
    }
}

type SymbolContextErrorCode =
    | "STALE_CONTINUATION"
    | "AMBIGUOUS_SYMBOL"
    | "SYMBOL_NOT_FOUND"
    | "NAVIGATION_UNAVAILABLE"
    | "INVALID_RELATIONSHIP_CONTINUATION"
    | "UNSUPPORTED_CONTINUATION_KIND"
    | "ROOT_BINDING_INVALID"
    | "MINIMUM_SYMBOL_CONTEXT_EXCEEDS_LIMIT";

function symbolContextErrorResponse(input: {
    code: SymbolContextErrorCode;
    reason: string;
    message: string;
    extra?: Record<string, string | number>;
}): ToolTextResponse {
    const payload = {
        formatVersion: SYMBOL_CONTEXT_FORMAT_VERSION,
        kind: SYMBOL_CONTEXT_KIND,
        status: "error",
        code: input.code,
        reason: input.reason,
        ...input.extra,
        message: input.message,
    };
    const serialized = JSON.stringify(payload);
    const errorLimit = input.code === "MINIMUM_SYMBOL_CONTEXT_EXCEEDS_LIMIT"
        || input.code === "ROOT_BINDING_INVALID"
        ? SYMBOL_CONTEXT_LIMITS.emergencyErrorLimitBytes
        : SYMBOL_CONTEXT_LIMITS.acceptedErrorLimitBytes;
    if (Buffer.byteLength(serialized, "utf8") > errorLimit) {
        throw new Error("The fixed symbol-context error envelope exceeded its transport limit.");
    }
    return {
        content: [{ type: "text", text: serialized }],
        isError: true,
    };
}

function isExactSymbolRequest(
    request: z.infer<typeof openSymbolRequestSchema> | undefined,
): request is ExactSymbolOpenRequest {
    return exactSymbolOpenRequestSchema.safeParse(request).success;
}

function composeSymbolContextRequest(input: {
    root: string;
    relativeFile: string;
    request: ExactSymbolOpenRequest;
    symbolQuery?: string;
    operation: Exclude<ResolvedSymbolContextOperation, { kind: "unsupported_continuation" }>;
    format?: "json" | "text";
}) {
    const target = input.symbolQuery
        ? { symbolQuery: input.symbolQuery }
        : input.request.symbolId
            ? { symbolId: input.request.symbolId }
            : { symbolLabel: input.request.symbolLabel as string };
    return {
        codebaseRoot: input.root,
        relativeFile: input.relativeFile,
        ...target,
        include: input.operation.include,
        budgets: input.operation.budgets,
        ...(input.operation.kind === "context" && input.operation.query
            ? { query: input.operation.query }
            : {}),
        ...(input.operation.kind === "continuation"
            ? { continuation: input.operation.continuation }
            : {}),
        ...(input.format === "text"
            ? {
                measureResponseBytes: (context: ComposedSymbolContext) => Buffer.byteLength(
                    renderSymbolContextText({
                        codebaseRoot: input.root,
                        envelope: composePublicSymbolContextEnvelope({
                            effectiveRequest: input.operation.effectiveRequest,
                            context,
                        }),
                    }),
                    "utf8",
                ),
            }
            : {}),
    };
}

function outsideIndexedRootResponse(requestedPath: string): ToolTextResponse {
    return {
        content: [{
            type: "text",
            text: JSON.stringify({
                status: "outside_indexed_root",
                reason: "outside_indexed_root",
                path: requestedPath,
                message: `Error: path '${requestedPath}' is not under an indexed/searchable codebase root. Use list_codebases to find tracked roots, or manage_index action=create to index this repository first, then retry with an absolute path under that root.`,
                hints: {
                    nextSteps: [
                        { tool: "list_codebases", args: {} }
                    ]
                }
            }, null, 2)
        }],
        isError: true
    };
}

function relativePathRejectedResponse(requestedPath: string): ToolTextResponse {
    return {
        content: [{
            type: "text",
            text: JSON.stringify({
                status: "outside_indexed_root",
                reason: "relative_path_not_allowed",
                path: requestedPath,
                message: `Error: path '${requestedPath}' must be an absolute path under an indexed/searchable codebase root.`,
                hints: {
                    nextSteps: [
                        { tool: "list_codebases", args: {} }
                    ]
                }
            }, null, 2)
        }],
        isError: true
    };
}


/**
 * Resolve to an absolute path and, when the target exists, its real path
 * (follows symlinks). Non-existent paths keep path.resolve output so `..`
 * segments are still collapsed.
 */
function canonicalizeFilesystemPath(inputPath: string): string {
    const resolved = path.resolve(inputPath);
    try {
        return fs.realpathSync.native(resolved);
    } catch {
        return resolved;
    }
}

function isPathInsideRoot(targetPath: string, rootPath: string): boolean {
    return targetPath === rootPath || targetPath.startsWith(`${rootPath}${path.sep}`);
}

/**
 * The published searchable-file manifest for a resolved root is the exact file
 * coverage recorded in the current Publication's source.json. Partial
 * Publication unprocessedPaths are deliberately excluded because those paths
 * were not published into the vector generation.
 */
async function resolvePublishedRelativePaths(codebaseRoot: string, ctx: ToolContext): Promise<Set<string>> {
    const publication = ctx.context.getCurrentPublication(codebaseRoot);
    if (!publication) return new Set<string>();
    await bindNavigationRevision(publication);
    const checkpoint = ctx.context.getPublicationSourceCheckpoint(publication);
    return new Set(
        (checkpoint?.fileHashes ?? []).map(([relativePath]) => normalizeRelativePath(relativePath)),
    );
}

// Published roots require active session policy. Unindexed roots may have
// no session patterns yet. Both require readable on-disk policy and hard denies.
async function buildReadFileIgnoreMatcher(
    codebaseRoot: string,
    ctx: ToolContext,
    requireActive = true,
): Promise<(relativePath: string) => boolean> {
    return buildSourceIgnoreMatcher(codebaseRoot, () => ctx.context.getActiveIgnorePatterns?.(codebaseRoot), requireActive);
}

// Check only after the parent has passed workspace and root confinement.
// Existing literal names (including symlinks) always take precedence.
async function inlineRange(file: string, requestedPath: string) {
    const match = /:([1-9]\d{0,8})(?:-([1-9]\d{0,8}))?$/.exec(file);
    if (!match || +match[1] > +(match[2] ?? match[1])) return;
    const base = file.slice(0,match.index);
    if (!base || path.dirname(base) !== path.dirname(file) || [".",".."].includes(path.basename(base))) return;
    try { await fs.promises.lstat(file); }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return {
            path:path.join(path.dirname(requestedPath), path.basename(base)), start_line:+match[1], end_line:+(match[2] ?? match[1]),
        };
    }
}

type ResolvedRequestPath =
    | { resolvedPath: string; relativeBaseRoot?: string }
    | { relativeRejected: true };

/**
 * Resolve a requested path for one read. Absolute paths resolve lexically;
 * relative paths resolve only against an explicitly bound codebaseRoot or
 * the session's single authorized workspace root. Anything else (no root,
 * or several roots with no codebaseRoot) fails closed as relative-rejected;
 * containment inside the chosen base is verified by the caller after
 * workspace authorization canonicalizes the parent directory.
 */
function resolveRawRequestPath(
    rawPath: string,
    boundRoot: string | undefined,
    ctx: ToolContext,
): ResolvedRequestPath {
    if (path.isAbsolute(rawPath)) {
        return { resolvedPath: path.resolve(rawPath) };
    }
    if (boundRoot) {
        return { resolvedPath: path.resolve(boundRoot, rawPath), relativeBaseRoot: boundRoot };
    }
    const roots = ctx.workspacePolicy.roots;
    if (roots.length !== 1) {
        return { relativeRejected: true };
    }
    let base: string;
    try {
        base = ctx.workspacePolicy.authorizeRoot(roots[0]!).canonicalPath;
    } catch {
        return { relativeRejected: true };
    }
    return { resolvedPath: path.resolve(base, rawPath), relativeBaseRoot: base };
}

function mapSourceReadError(error: unknown, requestedPath: string, maxBytes: number): ToolTextResponse | undefined {
    if (error instanceof PublishedFileAuthorizationError) {
        return publishedFileAuthorizationDenial(error, requestedPath);
    }
    if (error instanceof WorkspaceAuthorizationError) {
        return readFileAuthorizationDenial({
            reason: error.code === "WORKSPACE_POLICY_NOT_BOUND" ? "workspace_policy_not_bound" : "root_not_authorized",
            code: error.code === "WORKSPACE_POLICY_NOT_BOUND" ? "WORKSPACE_POLICY_NOT_BOUND" : "ROOT_NOT_AUTHORIZED",
            path: requestedPath,
            message: error.message,
        });
    }
    if (error instanceof AuthorizedSourceReadError) {
        if (error.code === "FILE_TOO_LARGE") {
            return readFileAuthorizationDenial({
                reason: "file_too_large",
                code: "FILE_TOO_LARGE",
                path: requestedPath,
                maxBytes,
                message: error.message,
            });
        }
        return readFileAuthorizationDenial({
            reason: "file_replaced",
            code: "FILE_REPLACED",
            path: requestedPath,
            message: error.message,
        });
    }
    return undefined;
}

function readBoundedLanguageProbe(absoluteFile: string, maxBytes: number = 4096): string | undefined {
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
    let fd: number | undefined;
    try {
        fd = fs.openSync(absoluteFile, flags);
        if (!fs.fstatSync(fd).isFile()) return undefined;
        const buffer = Buffer.allocUnsafe(maxBytes);
        const bytesRead = fs.readSync(fd, buffer, 0, maxBytes, 0);
        return buffer.subarray(0, bytesRead).toString("utf8");
    } catch {
        return undefined;
    } finally {
        if (fd !== undefined) {
            try { fs.closeSync(fd); } catch { /* best-effort */ }
        }
    }
}

/**
 * Live-path admission for one requested file, mirroring the search freshness
 * policy: the path must be changed/untracked per git status, language-capable
 * for search (using bounded content disambiguation for `.cls`/`.m`/shebangs),
 * and not excluded by the active or live on-disk ignore rules.
 */
async function isLivePathAdmittedForRead(
    codebaseRoot: string,
    relativePath: string,
    ctx: ToolContext,
): Promise<boolean> {
    const changed = getChangedFilesForCodebase({
        codebasePath: codebaseRoot,
        nowMs: Date.now(),
        changedFilesCache: new Map(),
        ttlMs: SEARCH_CHANGED_FILES_CACHE_TTL_MS,
    });
    if (!changed.available || !changed.files.has(relativePath)) {
        return false;
    }
    const matcher = await buildReadFileIgnoreMatcher(codebaseRoot, ctx);
    if (matcher(relativePath)) {
        return false;
    }
    const pathLanguage = pathDeterminedLanguageId(relativePath);
    if (pathLanguage !== undefined) {
        if (!isLanguageCapabilitySupportedForLanguage(pathLanguage, "search")) {
            return false;
        }
    } else {
        const probe = readBoundedLanguageProbe(path.join(codebaseRoot, relativePath));
        if (probe === undefined || !isSearchableLanguageSource(relativePath, probe)) {
            return false;
        }
    }
    return true;
}

function collectCodebaseCandidatesForFile(
    absolutePath: string,
    ctx: ToolContext,
    allowedStatuses: ReadonlySet<ReadFileSearchableStatus>
): ReadFileCodebaseCandidate[] {
    const tracked = new Map<string, ReadFileSearchableStatus>();
    for (const publication of ctx.context.listCurrentPublications()) {
        tracked.set(publication.publication.canonicalRoot, 'indexed');
    }
    for (const activity of ctx.mutationRuntime.listActiveMutations()) {
        if (activity.action === 'create' || activity.action === 'reindex') {
            if (activity.action === 'reindex' && tracked.has(activity.canonicalRoot)) continue;
            tracked.set(activity.canonicalRoot, 'indexing');
        }
    }

    const candidates: ReadFileCodebaseCandidate[] = [];
    for (const [rootPath, status] of tracked) {
        const rootResult = requireAbsoluteFilesystemPath(rootPath, "codebase.path");
        if (!rootResult.ok) continue;
        const candidatePath = canonicalizeFilesystemPath(rootResult.absolutePath);
        if (!isPathInsideRoot(absolutePath, candidatePath) || !allowedStatuses.has(status)) {
            continue;
        }
        try {
            ctx.workspacePolicy.authorizeRoot(candidatePath);
        } catch {
            continue;
        }
        candidates.push({ path: candidatePath, status });
    }

    candidates.sort((a, b) => b.path.length - a.path.length || a.path.localeCompare(b.path));
    return candidates;
}

/**
 * Returns the longest searchable root that contains the canonical path, or undefined.
 * Only roots with a current Publication may serve content.
 */
function resolveContentAllowedRoot(canonicalPath: string, ctx: ToolContext): string | undefined {
    const candidates = collectCodebaseCandidatesForFile(canonicalPath, ctx, READ_FILE_CONTENT_ALLOW_STATUSES);
    return candidates[0]?.path;
}

function buildRootDiscoveryNextSteps(absolutePath: string, ctx: ToolContext): Array<{ tool: string; args: Record<string, unknown> }> {
    const candidates = collectCodebaseCandidatesForFile(absolutePath, ctx, READ_FILE_DISCOVERY_STATUSES);
    if (candidates.length !== 1) {
        return [{ tool: "list_codebases", args: {} }];
    }

    const [{ path: candidateRoot, status }] = candidates;
    const nextSteps: Array<{ tool: string; args: Record<string, unknown> }> = [
        { tool: "manage_index", args: { action: "status", path: candidateRoot } }
    ];
    if (status !== 'indexing') {
        nextSteps.push({ tool: "manage_index", args: { action: "reindex", path: candidateRoot } });
    }
    return nextSteps;
}

function isOutlineSupportedFile(absolutePath: string, content?: string): boolean {
    if (content !== undefined) {
        const language = detectLanguageId(absolutePath, content, "");
        return language !== "" && isLanguageCapabilitySupportedForLanguage(language, "fileOutline");
    }
    const ext = path.extname(absolutePath).toLowerCase();
    return isLanguageCapabilitySupportedForExtension(ext, "fileOutline");
}

function resolveCodebaseRootForFile(absolutePath: string, ctx: ToolContext): string | undefined {
    const candidates = collectCodebaseCandidatesForFile(absolutePath, ctx, READ_FILE_RESOLVE_STATUSES);
    if (candidates.length === 0) {
        return undefined;
    }
    return candidates[0].path;
}

async function touchResolvedCodebaseRoot(absolutePath: string, ctx: ToolContext, boundRoot?: string): Promise<void> {
    const codebaseRoot = boundRoot ?? resolveCodebaseRootForFile(absolutePath, ctx);
    if (!codebaseRoot) {
        return;
    }

    const syncManager = ctx.syncManager as unknown as {
        touchWatchedCodebase?: (path: string) => Promise<void> | void;
        registerCodebaseWatcher?: (path: string) => Promise<void> | void;
    };

    if (typeof syncManager.touchWatchedCodebase === "function") {
        await syncManager.touchWatchedCodebase(codebaseRoot);
        return;
    }

    if (typeof syncManager.registerCodebaseWatcher === "function") {
        await syncManager.registerCodebaseWatcher(codebaseRoot);
    }
}

function resolveIndexingBlockForFile(absolutePath: string, ctx: ToolContext, boundRoot?: string): ReadFileIndexingBlock | undefined {
    const candidates: Array<{
        codebaseRoot: string;
        progressPct: number | null;
        lastUpdated: string | null;
    }> = [];

    const activeMutations = ctx.mutationRuntime.listActiveMutations();
    if (activeMutations.length === 0) return undefined;
    const publishedRoots = new Set(ctx.context.listCurrentPublications().map(({ publication }) => publication.canonicalRoot));
    for (const activity of activeMutations) {
        if (activity.action !== 'create' && activity.action !== 'reindex') continue;
        if (activity.action === 'reindex' && publishedRoots.has(activity.canonicalRoot)) continue;
        const rootResult = requireAbsoluteFilesystemPath(activity.canonicalRoot, "codebase.path");
        if (!rootResult.ok) continue;
        const codebaseRoot = canonicalizeFilesystemPath(rootResult.absolutePath);
        if (boundRoot && codebaseRoot !== boundRoot) continue;
        try {
            ctx.workspacePolicy.authorizeRoot(codebaseRoot);
        } catch {
            continue;
        }
        if (!isPathInsideRoot(absolutePath, codebaseRoot)) continue;
        const operation = ctx.mutationRuntime.getOperation(activity.canonicalRoot);
        candidates.push({
            codebaseRoot,
            progressPct: operation?.progress ?? null,
            lastUpdated: operation?.updatedAt ?? activity.acceptedAt,
        });
    }

    candidates.sort((a, b) => b.codebaseRoot.length - a.codebaseRoot.length || a.codebaseRoot.localeCompare(b.codebaseRoot));
    return candidates[0];
}

// Keep recovery in the existing message so text and JSON clients see it
// without changing the error envelope or running commands on their behalf.
function plainReadRecovery(code: string): string {
    switch (code) {
        case "FILE_TOO_LARGE":
            return " If shell access is authorized, use rg -n -F -m 10 -- 'literal' FILE or sed -n '1,40p' -- FILE for a focused excerpt.";
        case "FILE_REPLACED":
            return " Retry this file once after writes finish. If it keeps changing, continue with other files.";
        case "FILE_NOT_PUBLISHED":
        case "NOT_A_REGULAR_FILE":
            return " Check the path and codebaseRoot.";
        case "FINAL_SYMLINK_REJECTED":
            return " Request the regular file directly if it is within the authorized root.";
        default:
            return "";
    }
}

class PlainSourceDenial extends Error {
    readonly code: string;
    constructor(code: string, message: string) {
        super((code === "FILE_NOT_PUBLISHED" ? "File unavailable for plain UTF-8 reading." : message) + plainReadRecovery(code));
        this.name = "PlainSourceDenial";
        this.code = code;
    }
}

function plainDenialReason(code: string): string {
    switch (code) {
        case "FILE_NOT_PUBLISHED": return "file_not_published";
        case "FINAL_SYMLINK_REJECTED": return "symlink_rejected";
        case "NOT_A_REGULAR_FILE": return "not_a_regular_file";
        case "FILE_TOO_LARGE": return "file_too_large";
        case "FILE_REPLACED": return "file_replaced";
        case "ROOT_BINDING_INVALID": return "root_binding_invalid";
        case "ROOT_NOT_AUTHORIZED": return "root_not_authorized";
        case "WORKSPACE_POLICY_NOT_BOUND": return "workspace_policy_not_bound";
        default: return code.toLowerCase();
    }
}

function plainSourceDenialFromError(error: unknown): PlainSourceDenial | undefined {
    if (error instanceof PlainSourceDenial) return error;
    if (error instanceof PublishedFileAuthorizationError) return new PlainSourceDenial(error.code, error.message);
    if (error instanceof WorkspaceAuthorizationError) return new PlainSourceDenial(error.code, error.message);
    if (error instanceof AuthorizedSourceReadError) return new PlainSourceDenial(error.code, error.message);
    return undefined;
}

type PlainReadableSource = {
    bytes: Buffer;
    codebaseRoot: string;
    sourceObservation?: Awaited<ReturnType<typeof readAuthorizedPublishedSource>>["sourceMeasurementObservation"];
};

/**
 * Single and batch reads honor an explicit root even during initial indexing.
 * Without a binding, prefer the deepest Publication. Files outside the selected
 * manifest must pass ignore policy at every enclosing authoritative root.
 */
async function acquirePlainReadableSource(input: {
    ctx: ToolContext;
    resolvedPath: string;
    absolutePath: string;
    boundRoot?: string;
    relativeBaseRoot?: string;
    workspaceRoot?: string;
    maxBytes: number;
    sourceMeasurement?: Parameters<typeof readAuthorizedPublishedSource>[0]["sourceMeasurement"];
    onPublishedAuthorized?: (codebaseRoot: string) => Promise<void> | void;
    ignoreMatcherCache?: Map<string, Promise<(relativePath: string) => boolean>>;
}): Promise<PlainReadableSource> {
    const { ctx } = input;
    ctx.requestSignal?.throwIfAborted();
    // Indexing roots still contribute ignore rules, but plain text needs no
    // completed navigation generation.
    const candidates = collectCodebaseCandidatesForFile(input.absolutePath, ctx, READ_FILE_DISCOVERY_STATUSES);
    const publishedCandidates = candidates.filter(candidate => candidate.status === "indexed");
    const exactBoundRoot = publishedCandidates.find(candidate => candidate.path === input.boundRoot)?.path;
    const finalStat = await fs.promises.lstat(input.absolutePath).catch(() => undefined);
    if (finalStat?.isSymbolicLink()) {
        throw new PlainSourceDenial(
            "FINAL_SYMLINK_REJECTED",
            `Final path component is a symlink: ${input.resolvedPath}`,
        );
    }
    const publishedRoot = input.boundRoot ? exactBoundRoot : publishedCandidates[0]?.path;
    const publishedRelativePaths = publishedRoot
        ? await resolvePublishedRelativePaths(publishedRoot, ctx)
        : undefined;
    // Keep the publication gate's uniform denial for missing and special files.
    if (publishedRoot && publishedRelativePaths && (
        !finalStat?.isFile()
        || publishedRelativePaths.has(normalizeRelativePath(path.relative(publishedRoot, input.absolutePath)))
    )) {
        try {
            const sourceRead = await readAuthorizedPublishedSource({
                workspacePolicy: ctx.workspacePolicy,
                codebaseRoot: publishedRoot,
                requestedPath: input.resolvedPath,
                publishedRelativePaths,
                maxBytes: input.maxBytes,
                signal: ctx.requestSignal,
                ...(input.sourceMeasurement ? { sourceMeasurement: input.sourceMeasurement } : {}),
                ...(input.onPublishedAuthorized
                    ? { onAuthorized: () => input.onPublishedAuthorized!(publishedRoot) }
                    : {}),
            });
            return {
                bytes: sourceRead.bytes,
                codebaseRoot: publishedRoot,
                sourceObservation: sourceRead.sourceMeasurementObservation,
            };
        } catch (error) {
            const denial = plainSourceDenialFromError(error);
            if (denial) throw denial;
            throw error;
        }
    }

    const fallbackRoot = input.boundRoot ?? publishedRoot ?? input.relativeBaseRoot ?? input.workspaceRoot;
    if (!fallbackRoot) {
        throw new PlainSourceDenial(
            "OUTSIDE_CODEBASE_ROOT",
            `Requested path resolves outside the codebase root: ${input.resolvedPath}`,
        );
    }
    const fallbackRelative = normalizeRelativePath(path.relative(fallbackRoot, input.absolutePath));
    if (
        !fallbackRelative
        || fallbackRelative === ".."
        || fallbackRelative.startsWith("../")
        || path.isAbsolute(fallbackRelative)
    ) {
        throw new PlainSourceDenial(
            "ROOT_BINDING_INVALID",
            "The requested file is outside its authorized root.",
        );
    }
    const authoritativeRoots = [...new Set(
        [input.workspaceRoot, input.relativeBaseRoot, input.boundRoot, fallbackRoot, ...candidates.map(candidate => candidate.path)]
            .filter((root): root is string => Boolean(root)),
    )].filter((root) => isPathInsideRoot(input.absolutePath, root));
    for (const root of authoritativeRoots) {
        const rel = normalizeRelativePath(path.relative(root, input.absolutePath));
        const strict = publishedCandidates.some(candidate => candidate.path === root);
        const key = strict ? `published:${root}` : root;
        let matcherPromise = input.ignoreMatcherCache?.get(key);
        if (!matcherPromise) {
            matcherPromise = buildReadFileIgnoreMatcher(root, ctx, strict);
            input.ignoreMatcherCache?.set(key, matcherPromise);
        }
        const matcher = await matcherPromise;
        if (matcher(rel)) {
            throw new PlainSourceDenial(
                "FILE_NOT_PUBLISHED",
                `File is not available for plain reading: ${input.resolvedPath}`,
            );
        }
    }
    try {
        const sourceRead = await readAuthorizedUnindexedSource({
            workspacePolicy: ctx.workspacePolicy,
            codebaseRoot: fallbackRoot,
            requestedPath: input.resolvedPath,
            expectedCanonicalPath: input.absolutePath,
            maxBytes: input.maxBytes,
            signal: ctx.requestSignal,
            ...(input.sourceMeasurement ? { sourceMeasurement: input.sourceMeasurement } : {}),
        });
        // Validate the same bounded descriptor bytes that will be returned.
        if (sourceRead.bytes.includes(0) || !isUtf8(sourceRead.bytes)) {
            throw new PlainSourceDenial("FILE_NOT_PUBLISHED", "File is not available for plain reading.");
        }
        return {
            bytes: sourceRead.bytes,
            codebaseRoot: fallbackRoot,
            sourceObservation: sourceRead.sourceMeasurementObservation,
        };
    } catch (error) {
        if (publishedCandidates.length && error instanceof PublishedFileAuthorizationError && error.code === "NOT_A_REGULAR_FILE") {
            throw new PlainSourceDenial("FILE_NOT_PUBLISHED", error.message);
        }
        const denial = plainSourceDenialFromError(error);
        if (denial) throw denial;
        throw error;
    }
}

function navigationRoot(absolutePath: string, ctx: ToolContext, boundRoot?: string) {
    return boundRoot
        ? collectCodebaseCandidatesForFile(absolutePath, ctx, READ_FILE_CONTENT_ALLOW_STATUSES)
            .find((candidate) => candidate.path === boundRoot)?.path
        : resolveContentAllowedRoot(absolutePath, ctx);
}

async function batchSymbolSource(ctx: ToolContext, root: string, relativeFile: string, symbol: string) {
    const request: ExactSymbolOpenRequest = {contractVersion: 2, symbolLabel: symbol, context: {preset: "definition"}};
    const operation = resolveSymbolContextOperation({mode: "plain", format: "json", request});
    if (operation.kind === "unsupported_continuation") throw new Error("Unexpected definition continuation");
    const result = await ctx.toolHandlers.composeSymbolContext(
        composeSymbolContextRequest({root, relativeFile, request, symbolQuery: symbol, operation}),
        ctx.requestSignal,
    );
    if (result.status !== "ok") {
        throw {code: result.status.toUpperCase(), message: symbol + " " + (result.status === "ambiguous_symbol"
            ? result.reason : "Verify with file_outline or use line ranges.")} satisfies BatchFailure;
    }
    const source = result.context.source;
    if (!("excerpts" in source) || !source.excerpts.length) {
        throw {code:"SYMBOL_UNAVAILABLE", message: symbol + " has no readable source."} satisfies BatchFailure;
    }
    return source;
}

type BatchFailure = { code: string; message: string };

function isBatchFailure(error: unknown): error is BatchFailure {
    return typeof error === "object" && error !== null
        && "code" in error && "message" in error
        && typeof (error as BatchFailure).code === "string"
        && !(error instanceof Error);
}

function batchFailureFromError(error: unknown): BatchFailure {
    if (error instanceof PublishedFileAuthorizationError) return { code: error.code, message: error.message };
    if (error instanceof WorkspaceAuthorizationError) return { code: error.code, message: error.message };
    if (error instanceof AuthorizedSourceReadError) return { code: error.code, message: error.message };
    return { code: "READ_ERROR", message: errorMessage(error) };
}

type BatchJsonSlice = {
    range: [number, number];
    totalLines: number;
    lines: string[];
    truncated?: boolean;
    error?: BatchFailure;
};

type BatchGroup = {
    symbolErrors?: BatchFailure[];
    displayPath: string;
    slices: BatchJsonSlice[];
    error?: BatchFailure;
};

function batchSliceToJson(slice: BatchJsonSlice): Record<string, unknown> {
    const out: Record<string, unknown> = { range: [slice.range[0], slice.range[1]] };
    // Slices with no included lines (empty files, range errors, and the
    // single budget placeholder) omit start/end entirely: an end before the
    // start would be an invalid range.
    if (slice.lines.length > 0) {
        out.startLine = slice.range[0];
        out.endLine = slice.range[0] + slice.lines.length - 1;
    }
    out.totalLines = slice.totalLines;
    out.source = slice.lines.join("\n");
    if (slice.truncated) {
        out.truncated = true;
    }
    if (slice.error) {
        out.error = slice.error;
    }
    return out;
}

function batchGroupsToSections(groups: readonly BatchGroup[]): BatchedReadSection[] {
    const sections: BatchedReadSection[] = [];
    for (const group of groups) {
        if (group.error) {
            sections.push({
                kind: "error",
                displayPath: group.displayPath,
                code: group.error.code,
                message: group.error.message,
            });
            continue;
        }
        for (const slice of group.slices) {
            if (slice.error) {
                sections.push({
                    kind: "error",
                    displayPath: group.displayPath,
                    code: slice.error.code,
                    message: slice.error.message,
                });
                continue;
            }
            if (slice.lines.length === 0 && slice.totalLines > 0) {
                // Budget placeholder with no included lines: never render an
                // empty text section (that is the `path:1-0` spam shape).
                continue;
            }
            sections.push({
                kind: "slice",
                displayPath: group.displayPath,
                startLine: slice.lines.length > 0 ? slice.range[0] : 1,
                endLine: slice.lines.length > 0 ? slice.range[0] + slice.lines.length - 1 : 1,
                totalLines: slice.totalLines,
                lines: slice.lines,
            });
        }
        for (const failure of group.symbolErrors ?? []) {
            sections.push({kind: "error", displayPath: group.displayPath, ...failure});
        }
    }
    return sections;
}

function batchGroupsToJsonTargets(groups: readonly BatchGroup[]): Array<Record<string, unknown>> {
    return groups.map((group) => (group.error
        ? { path: group.displayPath, error: group.error }
        : { path: group.displayPath, slices: group.slices.map(batchSliceToJson), ...(group.symbolErrors?.length ? {symbolErrors: group.symbolErrors} : {}) }));
}

function renderBatchGroups(input: {
    groups: readonly BatchGroup[];
    format: "json" | "text";
    truncated: boolean;
    maxTokens: number;
}): string {
    if (input.format === "json") {
        return JSON.stringify({
            targets: batchGroupsToJsonTargets(input.groups),
            truncated: input.truncated,
            maxTokens: input.maxTokens,
        });
    }
    return renderBatchedTargetsText({
        sections: batchGroupsToSections(input.groups),
        truncated: input.truncated,
    });
}

/**
 * Exact final budget enforcement: measure the actually rendered output
 * (headers, errors, truncation footer, and JSON escaping included) and drop
 * trailing lines/items until it fits `budgetBytes`. The only permitted
 * overrun is a bounded constant minimal envelope that cannot be represented
 * any smaller: the text truncation footer alone, or — for JSON — the single
 * first target/slice/error entry with its variable-length path and error
 * message replaced by empty strings (codes, ranges, and line counts are
 * short bounded fields, so the envelope size no longer varies with the
 * filename or error text). Acquisition has already stopped by this point,
 * so trimming never reads more source.
 */
function trimBatchGroupsToBudget(input: {
    groups: BatchGroup[];
    format: "json" | "text";
    truncated: boolean;
    maxTokens: number;
    budgetBytes: number;
}): boolean {
    let truncated = input.truncated;
    let rendered = renderBatchGroups({
        groups: input.groups,
        format: input.format,
        truncated,
        maxTokens: input.maxTokens,
    });
    let sanitizedToMinimalEnvelope = false;
    let guard = 0;
    while (Buffer.byteLength(rendered, "utf8") > input.budgetBytes) {
        if (++guard > 10000) {
            break;
        }
        let dropped = false;
        // Keep successful definitions ahead of diagnostics under a tight budget.
        for (let i = input.groups.length - 1; i >= 0; i--) {
            if (input.groups[i].symbolErrors?.pop()) {
                dropped = truncated = true;
                break;
            }
        }
        for (let gi = input.groups.length - 1; gi >= 0 && !dropped; gi -= 1) {
            const group = input.groups[gi]!;
            if (group.error) continue;
            for (let si = group.slices.length - 1; si >= 0; si -= 1) {
                const slice = group.slices[si]!;
                if (slice.lines.length === 0) continue;
                const excess = Buffer.byteLength(rendered, "utf8") - input.budgetBytes;
                let freed = 0;
                let drop = 0;
                for (let li = slice.lines.length - 1; li >= 0 && freed < excess; li -= 1) {
                    freed += input.format === "json"
                        ? Buffer.byteLength(JSON.stringify(slice.lines[li]), "utf8")
                        : Buffer.byteLength(`${slice.range[0] + li}| ${slice.lines[li]}\n`, "utf8");
                    drop += 1;
                }
                if (drop === 0) drop = 1;
                slice.lines.length -= drop;
                slice.truncated = true;
                truncated = true;
                dropped = true;
                break;
            }
        }
        if (!dropped) {
            if (input.groups.length === 0) {
                break;
            }
            if (input.format === "json") {
                if (input.groups.length > 1) {
                    input.groups.pop();
                    truncated = true;
                } else {
                    const only = input.groups[0]!;
                    if (!only.error && only.slices.length > 1) {
                        only.slices.pop();
                        truncated = true;
                    } else if (!sanitizedToMinimalEnvelope) {
                        // Nothing left to drop, yet the single remaining
                        // entry still exceeds the budget (e.g. max_tokens=1
                        // against a long path or a long error message that
                        // embeds it). Replace the two unbounded fields with
                        // empty strings so the emitted envelope is bounded
                        // and constant for a given code/range/totalLines
                        // instead of growing with the filename or error.
                        sanitizedToMinimalEnvelope = true;
                        truncated = true;
                        only.displayPath = "";
                        if (only.error) {
                            only.slices = [];
                            only.error = { code: only.error.code, message: "" };
                        } else if (only.slices.length > 0) {
                            const slice = only.slices[0]!;
                            slice.lines = [];
                            slice.truncated = true;
                            if (slice.error) {
                                slice.error = { code: slice.error.code, message: "" };
                            }
                            only.slices = [slice];
                        } else {
                            only.slices = [{ range: [1, 1], totalLines: 0, lines: [], truncated: true }];
                        }
                    } else {
                        break;
                    }
                }
            } else {
                input.groups.pop();
                truncated = true;
            }
        }
        rendered = renderBatchGroups({
            groups: input.groups,
            format: input.format,
            truncated,
            maxTokens: input.maxTokens,
        });
    }
    return truncated;
}

async function executeBatchedTargets(input: {
    targets: ReadFileTarget[];
    maxTokens?: number;
    format?: "json" | "text";
    codebaseRoot?: string;
}, ctx: ToolContext): Promise<ToolTextResponse> {
    let boundRoot: string | undefined;
    try {
        boundRoot = input.codebaseRoot
            ? ctx.workspacePolicy.authorizeRoot(input.codebaseRoot).canonicalPath
            : undefined;
    } catch (error) {
        if (error instanceof WorkspaceAuthorizationError) {
            return readFileAuthorizationDenial({
                reason: "root_not_authorized",
                code: error.code,
                path: input.codebaseRoot ?? "",
                message: error.message,
            });
        }
        throw error;
    }
    const effectiveMaxTokens = input.maxTokens ?? READ_FILE_BATCH_MAX_TOKENS_DEFAULT;
    const budgetBytes = effectiveMaxTokens * READ_FILE_BATCH_BYTES_PER_TOKEN;
    const isJson = input.format === "json";
    const maxBytes = Math.max(1, ctx.readFileMaxBytes ?? READ_FILE_MAX_BYTES_DEFAULT);
    const groups: BatchGroup[] = [];
    let truncated = false;
    let exhausted = false;
    // Approximate format-aware charging stops acquisition early; the exact
    // rendered-byte trim after the loop is the hard guarantee.
    let chargedBytes = isJson
        ? Buffer.byteLength(
            JSON.stringify({ targets: [], truncated: true, maxTokens: effectiveMaxTokens }),
            "utf8",
        )
        : 0;
    const ignoreMatcherCache = new Map<string, Promise<(relativePath: string) => boolean>>();
    const tryCharge = (bytes: number): boolean => {
        if (chargedBytes + bytes > budgetBytes) {
            return false;
        }
        chargedBytes += bytes;
        return true;
    };
    const recordTargetError = (displayPath: string, failure: BatchFailure): void => {
        const cost = isJson
            ? Buffer.byteLength(JSON.stringify({ path: displayPath, error: failure }), "utf8")
                + (groups.length > 0 ? 1 : 0)
            : Buffer.byteLength(
                `=== ${displayPath}: error ${failure.code} ===\n${failure.message}`,
                "utf8",
            ) + (groups.length > 0 ? 2 : 0);
        if (!tryCharge(cost)) {
            truncated = true;
            exhausted = true;
            if (groups.length === 0) {
                groups.push({ displayPath, slices: [], error: failure });
            }
            return;
        }
        groups.push({ displayPath, slices: [], error: failure });
    };

    for (const target of input.targets) {
        if (exhausted) {
            break;
        }
        ctx.requestSignal?.throwIfAborted();
        if (groups.length > 0 && chargedBytes >= budgetBytes) {
            truncated = true;
            break;
        }
        let displayPath = target.path;
        let group: BatchGroup | undefined;
        try {
            const resolution = resolveRawRequestPath(target.path, boundRoot, ctx);
            if ("relativeRejected" in resolution) {
                throw {
                    code: "RELATIVE_PATH_NOT_ALLOWED",
                    message: `Error: path '${target.path}' must be absolute, or pass codebaseRoot, or use a session with a single workspace root.`,
                } satisfies BatchFailure;
            }
            const resolvedPath = resolution.resolvedPath;
            let parentAuth: ReturnType<ToolContext["workspacePolicy"]["authorizePath"]>;
            try {
                parentAuth = ctx.workspacePolicy.authorizePath(path.dirname(resolvedPath));
            } catch (error) {
                if (boundRoot && error instanceof WorkspaceAuthorizationError) {
                    throw { code: "ROOT_BINDING_INVALID", message: "The requested file is outside its originating codebase root." } satisfies BatchFailure;
                }
                throw error;
            }
            let absolutePath = path.join(parentAuth.canonicalPath, path.basename(resolvedPath));
            displayPath = resolvedPath;
            if (boundRoot && !isPathInsideRoot(absolutePath, boundRoot)) {
                throw { code: "ROOT_BINDING_INVALID", message: "The requested file is outside its originating codebase root." } satisfies BatchFailure;
            }
            if (resolution.relativeBaseRoot && !isPathInsideRoot(absolutePath, resolution.relativeBaseRoot)) {
                throw { code: "ROOT_BINDING_INVALID", message: "The requested relative path resolves outside its authorized root." } satisfies BatchFailure;
            }
            const inline = target.ranges || target.symbols || target.start_line || target.end_line ? undefined : await inlineRange(absolutePath, resolvedPath);
            if (inline) {
                displayPath = inline.path;
                absolutePath = path.join(parentAuth.canonicalPath, path.basename(inline.path));
            }
            const acquired = await acquirePlainReadableSource({
                ctx,
                resolvedPath: inline?.path ?? resolvedPath,
                absolutePath,
                ...(boundRoot ? { boundRoot } : {}),
                ...(resolution.relativeBaseRoot
                    ? { relativeBaseRoot: resolution.relativeBaseRoot }
                    : {}),
                workspaceRoot: parentAuth.workspaceRoot,
                maxBytes,
                ignoreMatcherCache,
            });
            ctx.requestSignal?.throwIfAborted();
            const lines = splitIntoLines(acquired.bytes.toString("utf8"));
            const totalLines = lines.length;
            const requestedRanges: Array<[number, number]> = target.ranges
                ? target.ranges.map(([s, e]) => [s, e] as [number, number])
                : target.symbols ? [] : [[inline?.start_line ?? target.start_line ?? 1, inline?.end_line ?? target.end_line ?? Math.max(totalLines, 1)]];
            const symbolErrors: BatchFailure[] = [];
            if (target.symbols) {
                const root = navigationRoot(absolutePath, ctx, boundRoot);
                const unavailable = {code:"NAVIGATION_UNAVAILABLE", message:"Check the index state or use line ranges."};
                if (!root || root !== acquired.codebaseRoot || resolveIndexingBlockForFile(absolutePath, ctx, boundRoot)) {
                    throw unavailable;
                }
                const relativeFile = normalizeRelativePath(path.relative(root, absolutePath));
                const execution = await resolveVectorBackedToolContext(ctx, {
                    tool: "read_file", path: root, file: relativeFile,
                    messagePrefix: "Exact-symbol navigation authority could not be verified.",
                });
                if (!execution.ok) throw unavailable;
                await touchResolvedCodebaseRoot(absolutePath, execution.context, root);
                for (const symbol of new Set(target.symbols)) {
                    ctx.requestSignal?.throwIfAborted();
                    let source;
                    try {
                        source = await batchSymbolSource(execution.context, root, relativeFile, symbol);
                    } catch (error) {
                        ctx.requestSignal?.throwIfAborted();
                        symbolErrors.push(isBatchFailure(error) ? error :
                            {code:"SYMBOL_UNAVAILABLE", message:symbol + " could not be read. Use line ranges."});
                        continue;
                    }
                    ctx.requestSignal?.throwIfAborted();
                    // Never apply spans from another file revision to the acquired buffer.
                    if (!source.excerpts.every(e => {
                        const current = lines.slice(e.startLine - 1, e.endLine).join("\n");
                        const excerpt = e.content.replace(/\r\n/g, "\n");
                        return e.endLine <= lines.length && (excerpt === current || excerpt === current + "\n");
                    })) {
                        symbolErrors.push({code:"SOURCE_CHANGED",message:"Check the current file and retry."});
                        continue;
                    }
                    for (const e of source.excerpts) requestedRanges.push([e.startLine,e.endLine]);
                    if (source.truncated || source.omittedRanges.length) truncated = true;
                }
                requestedRanges.sort((a,b)=>a[0]-b[0]);
                for (let i = requestedRanges.length-1; i > 0; i--) {
                    if (requestedRanges[i-1][1] >= requestedRanges[i][0]) {
                        requestedRanges[i-1][1] = Math.max(requestedRanges[i-1][1],requestedRanges[i][1]);
                        requestedRanges.splice(i,1);
                    }
                }
            }
            for (const [rangeStart, rangeEnd] of requestedRanges) {
                if (exhausted) {
                    break;
                }
                ctx.requestSignal?.throwIfAborted();
                const clampedEnd = Math.min(rangeEnd, totalLines);
                if (totalLines > 0 && rangeStart > totalLines) {
                    const failure: BatchFailure = {
                        code: "RANGE_PAST_END",
                        message: `Requested range ${rangeStart}-${rangeEnd} is past end of '${displayPath}' (${totalLines} lines).`,
                    };
                    const slice: BatchJsonSlice = {
                        range: [rangeStart, rangeEnd],
                        totalLines,
                        lines: [],
                        error: failure,
                    };
                    const cost = isJson
                        ? Buffer.byteLength(JSON.stringify(batchSliceToJson(slice)), "utf8")
                            + (group ? 0 : Buffer.byteLength(
                                JSON.stringify({ path: displayPath, slices: [] }),
                                "utf8",
                            ))
                        : Buffer.byteLength(
                            `=== ${displayPath}: error ${failure.code} ===\n${failure.message}`,
                            "utf8",
                        ) + (groups.length > 0 ? 2 : 0);
                    if (!tryCharge(cost)) {
                        truncated = true;
                        exhausted = true;
                        if (groups.length === 0) {
                            groups.push({ displayPath, slices: [slice] });
                        }
                        break;
                    }
                    if (!group) {
                        group = { displayPath, slices: [] };
                        groups.push(group);
                    }
                    group.slices.push(slice);
                    continue;
                }
                const slice: BatchJsonSlice = {
                    range: [rangeStart, rangeEnd],
                    totalLines,
                    lines: [],
                };
                const skeletonBytes = isJson
                    ? Buffer.byteLength(JSON.stringify({
                        range: [rangeStart, rangeEnd],
                        startLine: rangeStart,
                        endLine: Math.max(rangeStart, clampedEnd),
                        totalLines,
                        source: "",
                        truncated: true,
                    }), "utf8")
                        + (group ? 0 : Buffer.byteLength(
                            JSON.stringify({ path: displayPath, slices: [] }),
                            "utf8",
                        ))
                        + (!group && groups.length > 0 ? 1 : 0)
                    : Buffer.byteLength(
                        `=== ${displayPath}:${rangeStart}-${Math.max(rangeStart, clampedEnd)} (of ${totalLines}) ===\n`,
                        "utf8",
                    ) + (groups.length > 0 ? 2 : 0);
                if (!tryCharge(skeletonBytes)) {
                    slice.truncated = true;
                    truncated = true;
                    exhausted = true;
                    if (groups.length === 0) {
                        groups.push({ displayPath, slices: [slice] });
                    }
                    break;
                }
                if (!group) {
                    group = { displayPath, slices: [] };
                    groups.push(group);
                }
                group.slices.push(slice);
                for (let lineNo = rangeStart; lineNo <= clampedEnd; lineNo += 1) {
                    const line = lines[lineNo - 1]!.replace(/\r$/, "");
                    // JSON cost is the escaped source cost, not the raw line:
                    // quotes, backslashes and control characters expand.
                    const cost = isJson
                        ? Buffer.byteLength(JSON.stringify(line), "utf8") - 2
                            + (slice.lines.length > 0 ? 2 : 0)
                        : Buffer.byteLength(`${lineNo}| ${line}\n`, "utf8");
                    if (cost > budgetBytes - chargedBytes) {
                        slice.truncated = true;
                        truncated = true;
                        exhausted = true;
                        break;
                    }
                    chargedBytes += cost;
                    slice.lines.push(line);
                }
                if (exhausted) {
                    break;
                }
            }
            if (symbolErrors.length) {
                if (group) {
                    const cost = isJson
                        ? Buffer.byteLength(JSON.stringify({symbolErrors})) - 1
                        : Buffer.byteLength(renderBatchedTargetsText({
                            sections: symbolErrors.map(error => ({kind:"error", displayPath, ...error})), truncated:false,
                        })) + 2;
                    if (tryCharge(cost)) group.symbolErrors = symbolErrors;
                    else truncated = exhausted = true;
                } else if (!requestedRanges.length) recordTargetError(displayPath, {
                    code: symbolErrors[0].code, message: symbolErrors.map(error => error.message).join(" "),
                });
            }
        } catch (error) {
            ctx.requestSignal?.throwIfAborted();
            const failure: BatchFailure = error instanceof PlainSourceDenial
                ? { code: error.code, message: error.message }
                : isBatchFailure(error)
                    ? error
                    : batchFailureFromError(error);
            recordTargetError(displayPath, failure);
        }
    }

    truncated = trimBatchGroupsToBudget({
        groups,
        format: isJson ? "json" : "text",
        truncated,
        maxTokens: effectiveMaxTokens,
        budgetBytes,
    });
    const successfulSlices = groups.reduce(
        (count, group) => (group.error
            ? count
            : count + group.slices.filter(
                (slice) => !slice.error && (slice.lines.length > 0 || slice.totalLines === 0),
            ).length),
        0,
    );
    const allFailed = successfulSlices === 0;
    const text = renderBatchGroups({
        groups,
        format: isJson ? "json" : "text",
        truncated,
        maxTokens: effectiveMaxTokens,
    });
    return {
        content: [{ type: "text", text }],
        ...(allFailed ? { isError: true } : {}),
    };
}

export const readFileTool: McpTool = {
    name: "read_file",
    description: () =>
        "Read authorized UTF-8 text even outside the index. Symbol and annotated reads require a Publication. open_symbol / symbol_context: bounded symbol source with continuation-aware excerpts. start_line/end_line: exact requested source range; presentation=\"full\" raw multiline source. Batch up to 12 targets: [{path,ranges:[[start,end]]}], max_tokens optional. Relative files use the sole workspace root or explicit codebaseRoot.",
    inputSchemaZod: () => readFileInputSchema,
    advertisedInputSchemaZod: () => z.strictObject({
        ...readFileInputSchema.shape,
        // Lean advertised variants of the simple fields: no descriptions or
        // bound annotations on the wire; the strict runtime schema above
        // remains the validation authority.
        start_line: z.number().int().positive().optional(),
        end_line: z.number().int().positive().optional(),
        mode: z.enum(["plain", "annotated"]).optional(),
        format: z.enum(["json", "text"]).optional(),
        presentation: z.enum(["compact", "full"]).optional(),
        symbol: z.string().trim().min(1).max(512).optional(),
        open_symbol: leanOpenSymbolAdvertisedSchema.optional().describe(openSymbolDescription),
    }),
    execute: async (args: unknown, ctx: ToolContext) => {
        const parsed = readFileInputSchema.safeParse(args || {});
        if (!parsed.success) {
            const rawArgs = args && typeof args === "object" ? args as Record<string, unknown> : {};
            const rawPath = typeof rawArgs.path === "string" ? rawArgs.path : "";
            return {
                content: [{
                    type: "text",
                    text: formatZodError("read_file", parsed.error) + "\nExample: " + JSON.stringify({
                        path: path.isAbsolute(rawPath) ? rawPath : "/absolute/path/to/file.ts",
                        open_symbol: { contractVersion: 2, symbolId: "<symbolId from search_codebase>" },
                    })
                }],
                isError: true
            };
        }

        const input = parsed.data;
        const mode = input.mode || "plain";
        const shorthandSymbolQuery = input.symbol;
        const exactRequest: ExactSymbolOpenRequest | undefined = shorthandSymbolQuery
            ? {
                contractVersion: 2,
                symbolLabel: shorthandSymbolQuery,
                context: { preset: "call_context" },
            }
            : isExactSymbolRequest(input.open_symbol)
                ? input.open_symbol
                : undefined;

        if (input.targets !== undefined) {
            return executeBatchedTargets({
                targets: input.targets,
                ...(input.max_tokens !== undefined ? { maxTokens: input.max_tokens } : {}),
                ...(input.format !== undefined ? { format: input.format } : {}),
                ...(input.codebaseRoot !== undefined ? { codebaseRoot: input.codebaseRoot } : {}),
            }, ctx);
        }

        try {
            ctx.requestSignal?.throwIfAborted();
            const boundRoot = input.codebaseRoot
                ? ctx.workspacePolicy.authorizeRoot(input.codebaseRoot).canonicalPath
                : undefined;
            const resolution = resolveRawRequestPath(input.path!, boundRoot, ctx);
            if ("relativeRejected" in resolution) {
                return relativePathRejectedResponse(input.path!);
            }
            const resolvedPath = resolution.resolvedPath;
            const relativeBaseRoot = resolution.relativeBaseRoot;
            // Authorize the directory without resolving the final component. A link's
            // destination must never determine the public denial for a file read.
            let parent: string | undefined;
            let parentAuth: ReturnType<ToolContext["workspacePolicy"]["authorizePath"]> | undefined;
            try {
                parentAuth = ctx.workspacePolicy.authorizePath(path.dirname(resolvedPath));
                parent = parentAuth.canonicalPath;
            } catch (error) {
                if (!boundRoot || !(error instanceof WorkspaceAuthorizationError)) throw error;
            }
            const absolutePath = parent ? path.join(parent, path.basename(resolvedPath)) : resolvedPath;
            if (relativeBaseRoot && !boundRoot && (!parent || !isPathInsideRoot(absolutePath, relativeBaseRoot))) {
                return readFileAuthorizationDenial({
                    reason: "root_binding_invalid",
                    code: "ROOT_BINDING_INVALID",
                    path: resolvedPath,
                    message: "The requested relative path resolves outside its authorized root.",
                });
            }
            if (boundRoot && (!parent || !isPathInsideRoot(absolutePath, boundRoot))) {
                if (exactRequest) {
                    return symbolContextErrorResponse({
                        code: "ROOT_BINDING_INVALID",
                        reason: "root_binding_invalid",
                        message: "The requested file is outside its originating codebase root.",
                    });
                }
                return readFileAuthorizationDenial({
                    reason: "root_binding_invalid",
                    code: "ROOT_BINDING_INVALID",
                    path: resolvedPath,
                    message: "The requested file is outside its originating codebase root.",
                });
            }

            if (parent && !input.start_line && !input.end_line && !input.symbol && !input.open_symbol) {
                const range = await inlineRange(absolutePath, resolvedPath);
                if (range) return readFileTool.execute({...input,...range},ctx);
            }
            let allowedRoot: string | undefined;
            // Plain-read preload: set only by the shared plain acquisition
            // owner below, in which case the publication-bound read further
            // down is skipped entirely.
            let preloadedBytes: Buffer | undefined;
            let preloadedObservation: import("@satori-code/core").SourceMeasurementObservation | undefined;
            const isPlainOrdinaryRead = mode === "plain" && !input.open_symbol && !input.symbol;
            if (isPlainOrdinaryRead) {
                // Single and batched plain reads share acquirePlainReadableSource
                // (authoritative-root selection, publication or text admission,
                // ancestor ignore policy and symlink gates,
                // descriptor-bound read), so a nested caller codebaseRoot can
                // never bypass the authoritative workspace/repository rules.
                const plainMaxBytes = Math.max(1, ctx.readFileMaxBytes ?? READ_FILE_MAX_BYTES_DEFAULT);
                try {
                    const acquired = await acquirePlainReadableSource({
                        ctx,
                        resolvedPath,
                        absolutePath,
                        ...(boundRoot ? { boundRoot } : {}),
                        ...(relativeBaseRoot ? { relativeBaseRoot } : {}),
                        ...(parentAuth ? { workspaceRoot: parentAuth.workspaceRoot } : {}),
                        maxBytes: plainMaxBytes,
                        sourceMeasurement: {
                            owner: "validation",
                            filePath: absolutePath,
                            scanKind: "complete",
                        },
                        onPublishedAuthorized: (root) => touchResolvedCodebaseRoot(absolutePath, ctx, root),
                    });
                    preloadedBytes = acquired.bytes;
                    preloadedObservation = acquired.sourceObservation;
                    allowedRoot = acquired.codebaseRoot;
                } catch (error) {
                    if (error instanceof PlainSourceDenial) {
                        if (error.code === "OUTSIDE_CODEBASE_ROOT") {
                            return outsideIndexedRootResponse(resolvedPath);
                        }
                        return readFileAuthorizationDenial({
                            reason: plainDenialReason(error.code),
                            code: error.code,
                            path: resolvedPath,
                            ...(error.code === "FILE_TOO_LARGE" ? { maxBytes: plainMaxBytes } : {}),
                            message: error.message,
                        });
                    }
                    throw error;
                }
            } else {
                // Symbol, annotated, and direct-span reads stay
                // Publication-bound with their existing indexing gate and
                // exact-bound root resolution.
                const indexingBlock = resolveIndexingBlockForFile(absolutePath, ctx, boundRoot);
                if (indexingBlock) {
                    if (exactRequest) {
                        return symbolContextErrorResponse({
                            code: "NAVIGATION_UNAVAILABLE",
                            reason: "navigation_unavailable",
                            message: "Current navigation authority is unavailable; wait for indexing to complete and retry.",
                        });
                    }
                    const payload = {
                        status: "not_ready",
                        reason: "indexing",
                        path: absolutePath,
                        codebaseRoot: indexingBlock.codebaseRoot,
                        message: `Codebase '${indexingBlock.codebaseRoot}' is currently indexing. Wait for indexing to complete, then retry.`,
                        hints: {
                            status: {
                                tool: "manage_index",
                                args: {
                                    action: "status",
                                    path: indexingBlock.codebaseRoot
                                }
                            },
                            debugIndexing: {
                                completionProof: "current_publication"
                            }
                        },
                        indexing: {
                            progressPct: indexingBlock.progressPct,
                            ...(indexingBlock.lastUpdated !== undefined ? { lastUpdated: indexingBlock.lastUpdated } : {}),
                            phase: null
                        }
                    };
                    return {
                        content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
                        structuredContent: payload,
                    };
                }
                allowedRoot = navigationRoot(absolutePath, ctx, boundRoot);
                if (!allowedRoot) {
                    if (exactRequest) {
                        return symbolContextErrorResponse({
                            code: "NAVIGATION_UNAVAILABLE",
                            reason: "navigation_unavailable",
                            message: "Current navigation authority is unavailable; refresh the indexed root state and retry.",
                        });
                    }
                    return outsideIndexedRootResponse(resolvedPath);
                }
            }

            // This check provides a stable diagnostic. The descriptor opener enforces
            // the same restriction at open and when validating the final observation.
            const finalStat = await fs.promises.lstat(absolutePath).catch(() => undefined);
            if (finalStat?.isSymbolicLink()) {
                return publishedFileAuthorizationDenial(
                    new PublishedFileAuthorizationError(
                        "FINAL_SYMLINK_REJECTED",
                        `Final path component is a symlink: ${resolvedPath}`,
                    ),
                    resolvedPath,
                );
            }

            if (exactRequest) {
                const relativeFile = normalizeRelativePath(path.relative(allowedRoot, absolutePath));
                const operation = resolveSymbolContextOperation({
                    mode: input.mode as "plain" | "annotated",
                    ...(input.format !== undefined ? { format: input.format } : {}),
                    request: exactRequest,
                });
                if (operation.kind === "unsupported_continuation") {
                    return symbolContextErrorResponse({
                        code: "UNSUPPORTED_CONTINUATION_KIND",
                        reason: "unsupported_continuation_kind",
                        message: "The requested symbol-context continuation kind is unsupported.",
                    });
                }

                const executionContext = await resolveVectorBackedToolContext(ctx, {
                    tool: "read_file",
                    path: allowedRoot,
                    file: relativeFile,
                    messagePrefix: "Exact-symbol navigation authority could not be verified.",
                });
                if (!executionContext.ok) {
                    return symbolContextErrorResponse({
                        code: "NAVIGATION_UNAVAILABLE",
                        reason: "navigation_unavailable",
                        message: "Current navigation authority is unavailable; refresh the index state and retry.",
                    });
                }

                ctx.requestSignal?.throwIfAborted();
                await touchResolvedCodebaseRoot(absolutePath, executionContext.context, allowedRoot);
                ctx.requestSignal?.throwIfAborted();
                const result = await executionContext.context.toolHandlers.composeSymbolContext(
                    composeSymbolContextRequest({
                        root: allowedRoot,
                        relativeFile,
                        request: exactRequest,
                        ...(shorthandSymbolQuery ? { symbolQuery: shorthandSymbolQuery } : {}),
                        operation,
                        ...(input.format !== undefined ? { format: input.format } : {}),
                    }),
                    ctx.requestSignal,
                );
                ctx.requestSignal?.throwIfAborted();
                if (result.status === "ok") {
                    const envelope = composePublicSymbolContextEnvelope({
                        effectiveRequest: operation.effectiveRequest,
                        context: result.context,
                    });
                    const hardLimit = operation.effectiveRequest.budgets.totalResponseBytes;
                    if (input.format === "text") {
                        const text = renderSymbolContextText({
                            codebaseRoot: allowedRoot,
                            envelope,
                        });
                        if (Buffer.byteLength(text, "utf8") > hardLimit) {
                            return symbolContextErrorResponse({
                                code: "MINIMUM_SYMBOL_CONTEXT_EXCEEDS_LIMIT",
                                reason: "minimum_safe_package_exceeds_limit",
                                message: "The exact symbol cannot be represented safely within the bounded response contract.",
                                extra: {
                                    symbolId: result.context.symbol.symbolId,
                                    minimumRequiredResponseBytes: Buffer.byteLength(text, "utf8"),
                                    hardResponseLimitBytes: SYMBOL_CONTEXT_LIMITS.hardResponseLimitBytes,
                                },
                            });
                        }
                        return {
                            content: [{ type: "text", text }],
                        };
                    }
                    const payload = { codebaseRoot: allowedRoot, ...envelope };
                    const serialized = JSON.stringify(payload);
                    if (Buffer.byteLength(serialized, "utf8") > hardLimit) {
                        return symbolContextErrorResponse({
                            code: "MINIMUM_SYMBOL_CONTEXT_EXCEEDS_LIMIT",
                            reason: "minimum_safe_package_exceeds_limit",
                            message: "The exact symbol cannot be represented safely within the bounded response contract.",
                            extra: {
                                symbolId: result.context.symbol.symbolId,
                                minimumRequiredResponseBytes: Buffer.byteLength(serialized, "utf8"),
                                hardResponseLimitBytes: SYMBOL_CONTEXT_LIMITS.hardResponseLimitBytes,
                            },
                        });
                    }
                    return {
                        content: [{ type: "text", text: serialized }],
                    };
                }

                switch (result.status) {
                    case "symbol_not_found":
                        return symbolContextErrorResponse({
                            code: "SYMBOL_NOT_FOUND",
                            reason: "symbol_not_found",
                            message: "No exact symbol matched the current navigation snapshot.",
                        });
                    case "ambiguous_symbol":
                        return symbolContextErrorResponse({
                            code: "AMBIGUOUS_SYMBOL",
                            reason: "ambiguous_symbol",
                            message: result.reason,
                        });
                    case "stale_continuation":
                        return symbolContextErrorResponse({
                            code: "STALE_CONTINUATION",
                            reason: "continuation_identity_changed",
                            message: "The continuation no longer matches current evidence; request fresh symbol context.",
                        });
                    case "invalid_relationship_continuation":
                        return symbolContextErrorResponse({
                            code: "INVALID_RELATIONSHIP_CONTINUATION",
                            reason: "invalid_relationship_continuation",
                            message: "The relationship cursor is invalid for the current traversal.",
                        });
                    case "safety_error":
                        return symbolContextErrorResponse({
                            code: "ROOT_BINDING_INVALID",
                            reason: "root_binding_invalid",
                            message: "Source evidence could not be bound safely to the indexed root.",
                        });
                    case "resource_limit": {
                        const publicLimit = operation.effectiveRequest.budgets.totalResponseBytes;
                        const wrapperBytes = publicLimit - operation.budgets.maxSerializedResponseBytes;
                        return symbolContextErrorResponse({
                            code: "MINIMUM_SYMBOL_CONTEXT_EXCEEDS_LIMIT",
                            reason: "minimum_safe_package_exceeds_limit",
                            message: "The exact symbol cannot be represented safely within the bounded response contract.",
                            extra: {
                                symbolId: result.symbolId,
                                minimumRequiredResponseBytes: result.minimumRequiredResponseBytes + wrapperBytes,
                                hardResponseLimitBytes: SYMBOL_CONTEXT_LIMITS.hardResponseLimitBytes,
                            },
                        });
                    }
                    case "navigation_unavailable":
                    case "stale":
                        return symbolContextErrorResponse({
                            code: "NAVIGATION_UNAVAILABLE",
                            reason: "navigation_unavailable",
                            message: "Current navigation authority is unavailable; refresh the index state and retry.",
                        });
                }
            }

            const maxBytes = Math.max(1, ctx.readFileMaxBytes ?? READ_FILE_MAX_BYTES_DEFAULT);
            let sourceBytes: Buffer;
            let sourceObservation: import("@satori-code/core").SourceMeasurementObservation | undefined;
            if (preloadedBytes !== undefined) {
                sourceBytes = preloadedBytes;
                sourceObservation = preloadedObservation;
            } else {
            // Publication-bound authorization: the file must be in the current
            // published searchable-file manifest OR admitted by the live-path
            // source policy (changed/untracked, in-scope, non-ignored). Both
            // paths use the shared descriptor-bound open. The earlier final-symlink
            // check runs after workspace and root authorization and gives the same
            // denial for every destination. Unpublished regular and missing paths
            // get the same denial from the publication gate.
            const publishedRelativePaths = await resolvePublishedRelativePaths(allowedRoot, ctx);
            const requestedRelativePath = normalizeRelativePath(path.relative(allowedRoot, absolutePath));
            if (
                requestedRelativePath.length > 0
                && !publishedRelativePaths.has(requestedRelativePath)
                && await isLivePathAdmittedForRead(allowedRoot, requestedRelativePath, ctx)
            ) {
                publishedRelativePaths.add(requestedRelativePath);
            }

            try {
                // Publication-bound read through the shared bounded reader: the
                // same open, byte-ceiling, descriptor read, and stability
                // verification every navigation tool uses. The reader performs
                // the source-measurement bookkeeping (observation, io, outcome)
                // so the read_file ledger contract is unchanged.
                const sourceRead = await readAuthorizedPublishedSource({
                    workspacePolicy: ctx.workspacePolicy,
                    codebaseRoot: allowedRoot,
                    // Pass the unresolved path so the authorizer can reject a
                    // final symlink; absolutePath is already realpathed.
                    requestedPath: resolvedPath,
                    publishedRelativePaths,
                    maxBytes,
                    signal: ctx.requestSignal,
                    sourceMeasurement: {
                        owner: "validation",
                        filePath: absolutePath,
                        scanKind: "complete",
                    },
                    // Touch the resolved codebase only after the authorized open
                    // and byte check, so a watcher callback that observes the
                    // working tree cannot be used to influence the authorization
                    // decision; the touch still runs before the content read.
                    onAuthorized: () => touchResolvedCodebaseRoot(absolutePath, ctx, allowedRoot),
                });
                sourceBytes = sourceRead.bytes;
                sourceObservation = sourceRead.sourceMeasurementObservation;
            } catch (error) {
                const mapped = mapSourceReadError(error, resolvedPath, maxBytes);
                if (mapped) return mapped;
                throw error;
            }
            }

            {
                const selectorStartedAt = performance.now();
                let selectorOutcome: "success" | "failed" = "failed";
                let content: string;
                let lines: string[];
                try {
                    content = sourceBytes.toString("utf8");
                    lines = splitIntoLines(content);
                    selectorOutcome = "success";
                } finally {
                    recordSourceProcessing({
                        observation: sourceObservation,
                        owner: "selector",
                        inputBytesProcessed: sourceBytes.length,
                        basis: "shared_buffer",
                        outcome: selectorOutcome,
                        durationMs: performance.now() - selectorStartedAt,
                    });
                }
                const totalLines = lines.length;
                const requestedStart = input.start_line ?? input.open_symbol?.startLine;
                const requestedEnd = input.end_line ?? input.open_symbol?.endLine;
                // Clamping a start past the end would serve the last line as if
                // it were the requested one.
                if (requestedStart !== undefined && requestedStart > Math.max(totalLines, 1)) {
                    return {
                        content: [{
                            type: "text",
                            text: `Error: start_line ${requestedStart} is past the end of '${absolutePath}' (${totalLines} lines).`,
                        }],
                        isError: true,
                    };
                }

                const maxLines = Math.max(1, ctx.readFileMaxLines ?? totalLines);
                const startLine = requestedStart ?? 1;
                const endLine = Math.min(requestedEnd ?? startLine + maxLines - 1, totalLines);
                const addContinuationHint = requestedEnd === undefined && endLine < totalLines;

                const selectedLines = totalLines === 0 ? [] : lines.slice(startLine - 1, endLine);
                const nextStartLine = addContinuationHint ? endLine + 1 : undefined;
                if (input.format === "text" && mode === "plain") {
                    const text = renderOrdinaryRangeText({
                        absolutePath,
                        ...(allowedRoot ? { codebaseRoot: allowedRoot } : {}),
                        startLine,
                        endLine,
                        lines: selectedLines,
                        ...(nextStartLine !== undefined ? { nextStartLine } : {}),
                    });
                    return {
                        content: [{
                            type: "text",
                            text,
                        }],
                    };
                }
                const shouldCompact = input.format !== "text"
                    && !input.open_symbol
                    && input.presentation === "compact";
                const compactEnvelope = shouldCompact
                    ? compactSourceRange(selectedLines, startLine, endLine, totalLines, absolutePath)
                    : undefined;
                const selected = input.format === "text"
                    ? renderOrdinaryRangeText({
                        absolutePath,
                        ...(allowedRoot ? { codebaseRoot: allowedRoot } : {}),
                        mode,
                        startLine,
                        endLine,
                        lines: selectedLines,
                        ...(nextStartLine !== undefined ? { nextStartLine } : {}),
                    })
                    : compactEnvelope
                        ? JSON.stringify({
                            ...compactEnvelope,
                            ...(nextStartLine !== undefined ? {
                                continuation: {
                                    path: absolutePath,
                                    codebaseRoot: allowedRoot,
                                    mode,
                                    presentation: "compact",
                                    start_line: nextStartLine,
                                },
                            } : {}),
                        })
                        : totalLines === 0 ? content : selectedLines.join("\n");
                const hint = !compactEnvelope && input.format !== "text" && addContinuationHint
                    ? `\n\n(File truncated at line ${endLine}. To read more, call read_file with path="${absolutePath}" and start_line=${nextStartLine}.)`
                    : "";
                const contentWithHint = `${selected}${hint}`;

            if (mode === "plain") {
                return {
                    content: [{
                        type: "text",
                        text: contentWithHint
                    }],
                };
            }

            const outlineSupported = isOutlineSupportedFile(absolutePath, content);
            const resolvedRoot = allowedRoot;
            const relativeFile = resolvedRoot
                ? normalizeRelativePath(path.relative(resolvedRoot, absolutePath))
                : undefined;
            let outlineStatus: ReadFileAnnotatedOutlineStatus = outlineSupported ? "requires_reindex" : "unsupported";
            let outlineReason: ReadFileAnnotatedResponseEnvelope["outlineReason"];
            let outline: FileOutlineResponseEnvelope["outline"] = null;
            let hasMore = false;
            let warnings: string[] | undefined;
            let hints: Record<string, unknown> | undefined;

            if (!outlineSupported) {
                outlineStatus = "unsupported";
            } else if (!resolvedRoot || !relativeFile) {
                outlineStatus = "requires_reindex";
                const nextSteps = buildRootDiscoveryNextSteps(absolutePath, ctx);
                hints = {
                    nextSteps
                };
            } else {
                try {
                    const executionContext = await resolveVectorBackedToolContext(ctx, {
                        tool: "read_file",
                        path: resolvedRoot,
                        file: relativeFile,
                        messagePrefix: "Annotated outline metadata is unavailable because navigation readiness could not be verified.",
                    });
                    if (!executionContext.ok) {
                        const parsedFailure = JSON.parse(executionContext.response.content?.[0]?.text || "{}");
                        outlineStatus = "requires_reindex";
                        if (parsedFailure?.hints && typeof parsedFailure.hints === "object") {
                            hints = parsedFailure.hints;
                        }
                    } else {
                        const outlineResponse = await executionContext.context.toolHandlers.handleFileOutline({
                            path: resolvedRoot,
                            file: relativeFile,
                            start_line: totalLines === 0 ? undefined : startLine,
                            end_line: totalLines === 0 ? undefined : endLine,
                        }, ctx.workspacePolicy, {
                            requireCurrentSource: true,
                            ...(ctx.requestSignal ? { signal: ctx.requestSignal } : {}),
                        });
                        const parsedOutline = JSON.parse(outlineResponse.content?.[0]?.text || "{}");
                        const status = parsedOutline?.status;
                        if (status === "ok" || status === "not_ready" || status === "requires_reindex" || status === "unsupported" || status === "ambiguous") {
                            outlineStatus = status;
                        } else {
                            outlineStatus = "requires_reindex";
                        }
                        if (outlineStatus !== "ok" && typeof parsedOutline?.reason === "string") {
                            outlineReason = parsedOutline.reason;
                        }
                        outline = outlineStatus === "ok" && parsedOutline?.outline ? parsedOutline.outline : null;
                        hasMore = parsedOutline?.hasMore === true;
                        if (Array.isArray(parsedOutline?.warnings)) {
                            warnings = parsedOutline.warnings.filter((item: unknown): item is string => typeof item === "string");
                        }
                        if (parsedOutline?.hints && typeof parsedOutline.hints === "object") {
                            hints = parsedOutline.hints;
                        }
                    }
                } catch (error) {
                    if (ctx.requestSignal?.aborted) {
                        throw error;
                    }
                    outlineStatus = "requires_reindex";
                }
            }

            const payload: ReadFileAnnotatedResponseEnvelope = {
                path: absolutePath,
                mode: "annotated",
                content: contentWithHint,
                outlineStatus,
                ...(outlineReason ? { outlineReason } : {}),
                outline,
                hasMore,
                ...(warnings && warnings.length > 0 ? { warnings } : {}),
                ...(hints ? { hints } : {})
            };
            if (input.format === "text") {
                const annotations = [
                    `Outline: ${outlineStatus}${outlineReason ? ` (${outlineReason})` : ""}`,
                    ...(outline?.symbols.map((symbol) => `- ${symbol.symbolLabel} (${symbol.span.startLine}-${symbol.span.endLine}) [${symbol.symbolId}]`) ?? []),
                    ...(hasMore ? ["More symbols are available through file_outline."] : []),
                    ...(warnings ?? []),
                    ...(hints ? [`Hints: ${JSON.stringify(hints)}`] : []),
                ];
                return {
                    content: [{ type: "text", text: `${contentWithHint}\n\n${annotations.join("\n")}` }],
                };
            }
            return {
                content: [{
                    type: "text",
                    text: JSON.stringify(payload, null, 2),
                }],
            };
            }
        } catch (error) {
            ctx.requestSignal?.throwIfAborted();
            if (error instanceof WorkspaceAuthorizationError) {
                return readFileAuthorizationDenial({
                    reason: error.code.toLowerCase(),
                    code: error.code,
                    path: input.path ?? "",
                    message: error.message,
                });
            }
            if (exactRequest) {
                return symbolContextErrorResponse({
                    code: "NAVIGATION_UNAVAILABLE",
                    reason: "navigation_unavailable",
                    message: "Current symbol context could not be prepared safely; refresh index state and retry.",
                });
            }
            if (mode === "annotated" || input.open_symbol) {
                return readFileErrorResponse({
                    status: "not_ready",
                    message: `Error reading file: ${errorMessage(error)}`,
                });
            }
            return {
                content: [{ type: "text", text: `Error reading file: ${errorMessage(error)}` }],
                isError: true
            };
        }
    }
};
