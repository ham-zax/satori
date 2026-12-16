import { z } from 'zod';
import { requireAbsoluteFilesystemPath } from '../utils.js';
import {
    McpTool,
    ToolContext,
    ToolResponse,
    absoluteFilesystemPathSchema,
    formatZodError,
} from './types.js';
import { navigationBoundaryFilePathSchema } from './call_graph.js';
import { resolveVectorBackedToolContext } from './provider-context.js';
import {
    WorkspaceAuthorizationError,
    type AuthorizedWorkspacePath,
} from '../core/session-workspace-policy.js';

const fileOutlineInputSchema = z.object({
    path: absoluteFilesystemPathSchema('Absolute path to the indexed codebase root.'),
    file: navigationBoundaryFilePathSchema('Repo-relative file path inside the codebase root, or an absolute file path inside it.'),
    start_line: z.number().int().positive().optional().describe('Start line (1-based, inclusive).'),
    end_line: z.number().int().positive().optional().describe('End line (1-based, inclusive).'),
    symbolOffset: z.number().int().nonnegative().optional().describe('Continuation offset within start_line. Use the value from hints.nextPage.args.'),
    limitSymbols: z.number().int().positive().optional().meta({ default: 500 }).describe('Max symbols starting in the window; enclosing symbols repeat per page, uncounted.'),
    resolveMode: z.enum(['outline', 'exact']).optional().meta({ default: 'outline' }).describe('outline: all symbols in the window; exact: deterministic symbol match in this file.'),
    symbolIdExact: z.string().min(1).optional().describe('With resolveMode=\"exact\": exact symbolId (symbolInstanceId on symbol-owned flows).'),
    symbolLabelExact: z.string().min(1).optional().describe('With resolveMode=\"exact\": exact symbol label in the target file.'),
    detail: z.enum(['summary', 'analysis', 'relationships', 'relationship_coverage']).optional().meta({ default: 'summary' }).describe('Summary returns the outline. Analysis adds Python/Go structural-v1 metrics. Relationships adds direct metadata for one exact symbol. relationship_coverage adds file-wide observed ResolutionClaim construct calibration and does not require a symbol.'),
}).superRefine((input, ctx) => {
    if (input.resolveMode === 'exact') {
        if (!input.symbolIdExact && !input.symbolLabelExact) {
            ctx.addIssue({
                code: "custom",
                path: ['symbolIdExact'],
                message: 'resolveMode=\"exact\" requires symbolIdExact or symbolLabelExact.'
            });
        }
    } else if (input.symbolIdExact || input.symbolLabelExact) {
        ctx.addIssue({
            code: "custom",
            path: [input.symbolIdExact ? 'symbolIdExact' : 'symbolLabelExact'],
            message: 'symbolIdExact and symbolLabelExact require resolveMode=\"exact\"; outline mode does not filter by symbol.'
        });
    }
    if (
        (input.detail === 'analysis' || input.detail === 'relationships')
        && (input.resolveMode !== 'exact' || !input.symbolIdExact)
    ) {
        ctx.addIssue({
            code: "custom",
            path: ['detail'],
            message: `detail=\"${input.detail}\" requires resolveMode=\"exact\" and symbolIdExact.`
        });
    }
});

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
        : 'WORKSPACE_POLICY_NOT_BOUND';
    const message = error instanceof Error
        ? error.message
        : `${toolName}: ${String(error)}`;
    return {
        content: [{
            type: 'text',
            text: JSON.stringify({
                status: 'error',
                reason: code.toLowerCase(),
                code,
                path,
                message,
            }),
        }],
        isError: true,
    };
}

export const fileOutlineTool: McpTool = {
    name: 'file_outline',
    description: () => 'Indexed symbols for one published file, with call_graph jump handles when available. Edited files keep published IDs/spans plus source-drift warnings (currentSpan when proven). detail="summary" (default); "analysis" = Python or Go structural metrics (exact symbol only, refuses stale); "relationships" = exact symbol metadata; "relationship_coverage" = file-wide call-construct calibration.',
    inputSchemaZod: () => fileOutlineInputSchema,
    // Continuation/diagnostic params stay accepted server-side but unadvertised.
    advertisedInputSchemaZod: () => z.strictObject(fileOutlineInputSchema.shape)
        .omit({ symbolOffset: true, detail: true }),
    execute: async (args: unknown, ctx: ToolContext) => {
        const parsed = fileOutlineInputSchema.safeParse(args || {});
        if (!parsed.success) {
            return {
                content: [{
                    type: 'text',
                    text: formatZodError('file_outline', parsed.error)
                }],
                isError: true
            };
        }

        const absolutePathResult = requireAbsoluteFilesystemPath(parsed.data.path, 'path');
        if (!absolutePathResult.ok) {
            return {
                content: [{ type: 'text', text: absolutePathResult.message }],
                isError: true,
            };
        }

        // Session workspace gate: the requested path must be authorized before
        // provider resolution, telemetry, or the navigation pipeline can run.
        // An unbound policy fails closed with WORKSPACE_POLICY_NOT_BOUND. The
        // authorized canonical path is the only path that reaches the
        // downstream request.
        const workspacePolicy = ctx.workspacePolicy;
        if (!workspacePolicy) {
            return formatWorkspaceAuthorizationError(
                'file_outline',
                absolutePathResult.absolutePath,
                new WorkspaceAuthorizationError(
                    'WORKSPACE_POLICY_NOT_BOUND',
                    'Tool context has not been bound to an MCP session workspace policy.',
                ),
            );
        }
        let authorized: AuthorizedWorkspacePath;
        try {
            authorized = workspacePolicy.authorizePath(absolutePathResult.absolutePath);
        } catch (error) {
            if (error instanceof WorkspaceAuthorizationError) {
                return formatWorkspaceAuthorizationError(
                    'file_outline',
                    absolutePathResult.absolutePath,
                    error,
                );
            }
            throw error;
        }

        const input = {
            ...parsed.data,
            path: authorized.canonicalPath,
        };

        const executionContext = await resolveVectorBackedToolContext(ctx, {
            tool: 'file_outline',
            path: input.path,
            file: input.file,
        });
        if (!executionContext.ok) {
            return executionContext.response;
        }

        return executionContext.context.toolHandlers.handleFileOutline(
            input,
            workspacePolicy,
            ctx.requestSignal ? { signal: ctx.requestSignal } : undefined,
        );
    }
};
