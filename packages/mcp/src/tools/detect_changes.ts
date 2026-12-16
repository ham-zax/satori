import crypto from "node:crypto";
import path from "node:path";
import { z } from "zod";
import { sourceIoOwnerForCurrentOperation } from "@satori-code/core";
import { bindNavigationRevision } from "../core/navigation-revision.js";
import { detectChangeImpact } from "../core/change-impact.js";
import { createImpactReferenceBatch } from "../core/exact-reference-search.js";
import { READ_FILE_MAX_BYTES_DEFAULT, readAuthorizedPublishedSource } from "../core/published-source-reader.js";
import type { CallGraphResponseEnvelope, FileOutlineResponseEnvelope } from "../core/search-types.js";
import { absoluteFilesystemPathSchema, formatZodError, type McpTool } from "./types.js";
import { resolveVectorBackedToolContext } from "./provider-context.js";

const MAX_OUTLINE_PAGES = 40;

/**
 * Fallback complete-outline walk over the public paginated `file_outline`:
 * change seeding needs every member symbol, or hunks inside a big class map
 * only to the enclosing class. Hosts with the internal single-pass
 * `resolveCompleteFileOutline` bypass this loop (and its repeated
 * readiness, source reads, hashes, and serializations); this walk remains
 * for handler implementations that only expose the public page operation.
 */
export async function readCompleteFileOutline(
    fetchPage: (startLine: number | undefined, symbolOffset?: number) => Promise<FileOutlineResponseEnvelope>,
    signal?: AbortSignal,
): Promise<FileOutlineResponseEnvelope> {
    let startLine: number | undefined;
    let symbolOffset: number | undefined;
    let merged: FileOutlineResponseEnvelope | undefined;
    const seen = new Set<string>();
    for (let page = 0; page < MAX_OUTLINE_PAGES; page += 1) {
        signal?.throwIfAborted();
        const envelope = await fetchPage(startLine, symbolOffset);
        signal?.throwIfAborted();
        if (envelope.status !== "ok" || !envelope.outline) return merged ?? envelope;
        // Pages repeat enclosing symbols that overlap their window.
        const symbols = envelope.outline.symbols.filter(symbol => !seen.has(symbol.symbolId));
        for (const symbol of symbols) seen.add(symbol.symbolId);
        merged = merged
            ? { ...merged, hasMore: envelope.hasMore,
                outline: { ...merged.outline!, symbols: [...merged.outline!.symbols, ...symbols] } }
            : envelope;
        const next = (envelope.hints as { nextPage?: { args?: { start_line?: number; symbolOffset?: number } } } | undefined)?.nextPage?.args;
        if (next?.start_line === undefined) return merged;
        startLine = next.start_line;
        symbolOffset = next.symbolOffset;
    }
    return merged!;
}

const inputSchema = z.object({
    format: z.enum(["json", "text"]).optional(),
    path: absoluteFilesystemPathSchema("Absolute indexed repository root, or a directory inside it to limit the diff to that directory."),
    baseRef: z.string().trim().min(1).max(256).default("HEAD").describe("Git commit/ref compared with the tracked working tree, e.g. HEAD~5. Includes staged and unstaged tracked changes; excludes untracked files."),
    depth: z.number().int().min(1).max(3).default(3).describe("Maximum transitive caller depth."),
    limit: z.number().int().min(1).max(200).default(25).describe("Maximum returned impacted symbols. At most 50 files and 50 seeds are inspected."),
    includeIndirectTests: z.boolean().default(false).describe("Opt in to persisted TESTS edges targeting impacted callers (indirectTestReferences) with caller-chain explanations."),
}).strict();

export const detectChangesTool: McpTool = {
    name: "detect_changes",
    description: () => "Map tracked Git changes to symbols (spanBasis=current|published). Follow bounded inbound CALLS from seeds to direct/transitive callers with causal paths, evidenceClass=proof_backed|heuristic, uncertainCallReferences and completeness bounds. When space permits, directSeedTestReferences lists candidate tests with testReferenceCoverage. Use includeIndirectTests=true for persisted TESTS on impacted callers with callerChain explanations. Advisory, not exhaustive blast-radius proof.",
    inputSchemaZod: () => inputSchema,
    execute: async (args, ctx) => {
        const parsed = inputSchema.safeParse(args);
        if (!parsed.success) return { content: [{ type: "text", text: formatZodError("detect_changes", parsed.error) }], isError: true };
        try {
            ctx.requestSignal?.throwIfAborted();
            const authorized = ctx.workspacePolicy.authorizePath(parsed.data.path);
            const resolved = await resolveVectorBackedToolContext(ctx, { tool: "detect_changes", path: authorized.canonicalPath });
            if (!resolved.ok) return resolved.response;
            const handlers = resolved.context.toolHandlers;
            // An unindexed path keeps itself as the root; its outlines then report not_indexed.
            const input = { ...parsed.data, path: authorized.canonicalPath,
                codebaseRoot: handlers.resolveIndexedRoot(authorized.canonicalPath) ?? authorized.canonicalPath };
            const publication = resolved.context.context?.getCurrentPublication?.(input.codebaseRoot);
            if (publication) await bindNavigationRevision(publication);
            const checkpoint = publication
                ? resolved.context.context?.getPublicationSourceCheckpoint?.(publication)
                : null;
            const publishedHashes = checkpoint ? new Map(checkpoint.fileHashes) : null;
            const publishedRelativePaths = publishedHashes ? new Set(publishedHashes.keys()) : null;
            const maxTriviaSourceBytes = typeof handlers.getReadFileMaxBytes === "function"
                ? handlers.getReadFileMaxBytes()
                : READ_FILE_MAX_BYTES_DEFAULT;
            let impactReferences: ReturnType<typeof createImpactReferenceBatch> | undefined;
            const result = await detectChangeImpact(input, {
                outline: (file, publishedSource) => {
                    const sourceOptions = {
                        requireCurrentSource: true,
                        signal: ctx.requestSignal,
                        ...(publishedSource ? { publishedSource } : {}),
                    };
                    if (typeof handlers.resolveCompleteFileOutline === "function") {
                        return handlers.resolveCompleteFileOutline({ path: input.path, file }, ctx.workspacePolicy, sourceOptions);
                    }
                    return readCompleteFileOutline(async (startLine, symbolOffset) => {
                        const response = await handlers.handleFileOutline({ path: input.path, file, limitSymbols: 500,
                            ...(symbolOffset === undefined ? {} : { symbolOffset }),
                            ...(startLine === undefined ? {} : { start_line: startLine }) }, ctx.workspacePolicy, sourceOptions);
                        return JSON.parse(response.content[0].text) as FileOutlineResponseEnvelope;
                    }, ctx.requestSignal);
                },
                readCurrentSource: async (file, signal) => {
                    const normalized = file.replace(/\\/g, "/");
                    const sourceRead = await readAuthorizedPublishedSource({
                        workspacePolicy: ctx.workspacePolicy,
                        codebaseRoot: input.codebaseRoot,
                        requestedPath: path.resolve(input.codebaseRoot, normalized),
                        publishedRelativePaths: publishedRelativePaths ?? new Set([normalized]),
                        maxBytes: maxTriviaSourceBytes,
                        signal,
                        sourceMeasurement: {
                            owner: sourceIoOwnerForCurrentOperation("validation"),
                            filePath: path.resolve(input.codebaseRoot, normalized),
                            scanKind: "complete",
                        },
                    }).catch((error) => {
                        if (signal?.aborted) throw error;
                        return undefined;
                    });
                    if (!sourceRead) return undefined;
                    if (publishedHashes) {
                        const expectedHash = publishedHashes.get(normalized)?.trim().toLowerCase();
                        if (expectedHash) {
                            const observedHash = crypto.createHash("sha256").update(sourceRead.bytes).digest("hex");
                            if (observedHash !== expectedHash) return undefined;
                        }
                    }
                    return sourceRead.bytes.toString("utf8");
                },
                callers: async (root, symbol, publishedSource, seedIds) => {
                    const callGraphArgs = {
                        path: root,
                        symbolRef: { file: symbol.file, symbolId: symbol.symbolId },
                        direction: "callers",
                        depth: input.depth,
                        limit: input.limit,
                    };
                    const sourceOptions = publishedSource ? { publishedSource } : undefined;
                    if (typeof handlers.resolveUnprojectedCallGraph === "function") {
                        impactReferences ??= createImpactReferenceBatch(seedIds);
                        return handlers.resolveUnprojectedCallGraph(callGraphArgs, ctx.workspacePolicy, ctx.requestSignal, {
                            ...sourceOptions, impactReferences,
                        });
                    }
                    const response = await handlers.handleCallGraph(callGraphArgs, ctx.workspacePolicy, ctx.requestSignal, sourceOptions);
                    return JSON.parse(response.content[0].text) as CallGraphResponseEnvelope;
                },
                ...(parsed.data.includeIndirectTests && typeof handlers.resolveCallerTestReferences === "function"
                    ? {
                        callerTests: (root, callerIds) => handlers.resolveCallerTestReferences(
                            { path: root, callerSymbolIds: callerIds },
                            ctx.workspacePolicy,
                            ctx.requestSignal,
                        ),
                    }
                    : {}),
            }, ctx.requestSignal);
            return { content: [{ type: "text", text: JSON.stringify(result) }] };
        } catch (error) {
            return { content: [{ type: "text", text: JSON.stringify({ status: "error", path: parsed.data.path,
                message: error instanceof Error ? error.message : String(error) }) }], isError: true };
        }
    },
};
