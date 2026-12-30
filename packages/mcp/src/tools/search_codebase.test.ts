import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runScript } from '../codemode/runner.js';
import { toolRegistry } from './registry.js';
import { searchCodebaseTool } from './search_codebase.js';
import { CapabilityResolver } from '../core/capabilities.js';
import { ContextMcpConfig } from '../config.js';
import { ToolContext } from './types.js';
import {
    createSessionWorkspacePolicy,
    type SessionWorkspacePolicy,
} from '../core/session-workspace-policy.js';

function buildWorkspacePolicy(roots: readonly string[]): SessionWorkspacePolicy {
    return createSessionWorkspacePolicy({
        roots,
        homeDirectory: os.homedir(),
        stateRoot: path.join(os.tmpdir(), 'search-codebase-test-state'),
    });
}

/** Session policy authorizing the synthetic '/repo' fixture used by existing tests. */
const REPO_WORKSPACE_POLICY = buildWorkspacePolicy(['/repo']);

function rawResponseFixture(count: number, content: string) {
    return {
        formatVersion: 3,
        status: 'ok',
        path: '/repo',
        codebaseRoot: '/repo',
        query: 'billing',
        scope: 'runtime',
        groupBy: 'symbol',
        limit: count,
        resultMode: 'raw',
        results: Array.from({ length: count }, (_, index) => ({
            file: `src/billing${index}.ts`,
            span: { startLine: 1, endLine: 4 },
            content,
            score: 1 - index / 100,
            indexedAt: null,
            stalenessBucket: 'unknown',
        })),
    };
}

async function deliverRawResponse(text: string, limit: number, debugMode?: 'full') {
    const response = { content: [{ type: 'text', text }], meta: { searchDiagnostics: { resultsAfterFilter: limit } } };
    const ctx = {
        capabilities: new CapabilityResolver(buildConfig()),
        workspacePolicy: REPO_WORKSPACE_POLICY,
        toolHandlers: { handleSearchCode: async () => response },
    } as unknown as ToolContext;
    return searchCodebaseTool.execute({ path: '/repo', query: 'billing', resultMode: 'raw', limit, debugMode }, ctx);
}

test('raw final delivery bounds limit=20 and preserves complete ranked hits with omission warning', async () => {
    const envelope = rawResponseFixture(20, 'x'.repeat(2100));
    const text = JSON.stringify(envelope);
    assert.ok(Buffer.byteLength(text, 'utf8') > 43080);
    const response = await deliverRawResponse(text, 20);
    assert.ok(Buffer.byteLength(response.content[0].text, 'utf8') <= 32768);
    const delivered = JSON.parse(response.content[0].text);
    assert.ok(delivered.results.length > 0 && delivered.results.length < 20);
    assert.deepEqual(delivered.results, envelope.results.slice(0, delivered.results.length));
    assert.equal(delivered.limit, 20);
    assert.ok(delivered.warnings.some((warning: { code: string }) => warning.code === 'SEARCH_RAW_RESULTS_TRIMMED_TO_BYTE_BUDGET'));
    assert.deepEqual(response.meta, { searchDiagnostics: { resultsAfterFilter: 20 } });
});

test('raw final delivery measures escaped JSON and UTF-8 with indentation', async () => {
    const envelope = rawResponseFixture(20, '\u{1f600}漢字\n"\\'.repeat(190));
    const response = await deliverRawResponse(JSON.stringify(envelope, null, 2), 20);
    assert.ok(Buffer.byteLength(response.content[0].text, 'utf8') <= 32768);
    const delivered = JSON.parse(response.content[0].text);
    assert.ok(delivered.results.length > 0 && delivered.results.length < 20);
    assert.deepEqual(delivered.results, envelope.results.slice(0, delivered.results.length));
});

test('raw final delivery preserves ordinary response bytes and requested limits', async () => {
    for (const limit of [1, 5, 20]) {
        for (const indent of [undefined, 2]) {
            const text = JSON.stringify(rawResponseFixture(limit, 'ordinary code'), null, indent);
            const response = await deliverRawResponse(text, limit);
            assert.equal(response.content[0].text, text);
            assert.equal(response.isError, undefined);
        }
    }
});

test('raw final delivery discloses complete omission for a single oversized hit or metadata', async () => {
    const fixtures = [
        rawResponseFixture(1, 'x'.repeat(40000)),
        { ...rawResponseFixture(20, 'ordinary code'), query: '漢'.repeat(12000) },
        { ...rawResponseFixture(1, 'ordinary code'), hints: { proof: 'x'.repeat(40000) } },
    ];
    for (const envelope of fixtures) {
        const response = await deliverRawResponse(JSON.stringify(envelope), envelope.limit);
        assert.ok(Buffer.byteLength(response.content[0].text, 'utf8') <= 32768);
        const delivered = JSON.parse(response.content[0].text);
        assert.equal(response.isError, true);
        assert.equal(delivered.status, 'not_ready');
        assert.equal(delivered.code, 'SEARCH_RESULT_SET_PAGE_TOO_LARGE');
        assert.match(delivered.message, /no raw chunks were returned/i);
        assert.deepEqual(delivered.results, []);
        assert.equal(delivered.recommendedNextAction, undefined);
    }
});

test('raw full diagnostics retain their established separate response budget', async () => {
    const text = JSON.stringify(rawResponseFixture(20, 'x'.repeat(2100)));
    const response = await deliverRawResponse(text, 20, 'full');
    assert.equal(response.content[0].text, text);
});

function buildConfig(overrides: Partial<ContextMcpConfig> = {}): ContextMcpConfig {
    return {
        name: 'test',
        version: '1.0.0',
        stateRoot: path.join(os.tmpdir(), 'satori-test-state-root'),
        executionProfile: 'offline',
        networkPolicy: { kind: 'local-only' },
        vectorStoreProvider: 'Native',
        vectorDbPath: '/tmp/satori-native',
        encoderProvider: 'Potion',
        encoderModel: 'minishlab/potion-code-16M-v2@e9d2a44ca6a05ac6685f3b23709ea57eb7352d5b',
        encoderOutputDimension: 256,
        rankerModel: 'rerank-3-lite',
        ...overrides,
    };
}

function captureTelemetry(run: () => Promise<void>): Promise<string[]> {
    const lines: string[] = [];
    const originalWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array, ...args: unknown[]) => {
        const text = String(chunk);
        if (text.includes('[TELEMETRY]')) {
            lines.push(text.trim());
        }
        return originalWrite(
            chunk as string,
            ...(args as [NodeJS.BufferEncoding?, ((err?: Error | null | undefined) => void)?])
        );
    }) as typeof process.stderr.write;

    return run().finally(() => {
        process.stderr.write = originalWrite as typeof process.stderr.write;
    }).then(() => lines);
}

test('search_codebase forwards cancellation through provider acquisition and execution', async () => {
    const controller = new AbortController();
    const observed: Array<AbortSignal | undefined> = [];
    const ctx = {
        capabilities: new CapabilityResolver(buildConfig()),
        workspacePolicy: REPO_WORKSPACE_POLICY,
        requestSignal: controller.signal,
        toolHandlers: {
            handleSearchCode: async (_args: unknown, signal?: AbortSignal) => {
                observed.push(signal);
                controller.abort(new Error('cancel search'));
                signal?.throwIfAborted();
                return { content: [{ type: 'text', text: '{}' }] };
            },
        },
        providerRuntime: {
            requireToolContext: async (_operation: string, request?: { signal?: AbortSignal }) => {
                observed.push(request?.signal);
                return ctx;
            },
        },
    } as unknown as ToolContext;
    await assert.rejects(searchCodebaseTool.execute({ path: '/repo', query: 'cache invalidation' }, ctx),
        /cancel search/);
    assert.deepEqual(observed, [controller.signal, controller.signal]);
});

test('search_codebase does not execute after cancellation during provider acquisition', async () => {
    const controller = new AbortController();
    let executed = false;
    const ctx = {
        capabilities: new CapabilityResolver(buildConfig()),
        workspacePolicy: REPO_WORKSPACE_POLICY,
        requestSignal: controller.signal,
        toolHandlers: { handleSearchCode: async () => { executed = true; return {}; } },
        providerRuntime: {
            requireToolContext: async () => {
                controller.abort(new Error('cancel acquisition'));
                return ctx;
            },
        },
    } as unknown as ToolContext;
    await assert.rejects(searchCodebaseTool.execute({ path: '/repo', query: 'cache invalidation' }, ctx),
        /cancel acquisition/);
    assert.equal(executed, false);
});

test('search_codebase rejects relative path without CWD resolve', async () => {
    const capabilities = new CapabilityResolver(buildConfig());
    const ctx = {
        capabilities,
        toolHandlers: {
            handleSearchCode: async () => {
                throw new Error('handler must not run for relative path');
            }
        }
    } as unknown as ToolContext;

    const response = await searchCodebaseTool.execute({
        path: 'relative/repo',
        query: 'auth',
    }, ctx);

    assert.equal(response.isError, true);
    assert.match(response.content[0].text, /absolute filesystem path|Invalid arguments for 'search_codebase'/i);
    assert.doesNotMatch(response.content[0].text, /handler must not run/);
});

function groupedAuthEnvelope(path: string, resultCount = 1) {
    return JSON.stringify({
        formatVersion: 3,
        status: 'ok',
        path,
        codebaseRoot: path,
        query: 'auth',
        scope: 'runtime',
        groupBy: 'symbol',
        resultMode: 'grouped',
        limit: 10,
        results: Array.from({ length: resultCount }, (_, index) => ({
            target: {
                file: `src/auth${index}.ts`,
                span: { startLine: 1, endLine: 3 },
                symbolId: `sym_auth_${index}`,
            },
            displayLabel: 'function login',
            language: 'typescript',
            quality: { owner: 'high', semantic: 'high' },
            preview: 'export function login() {}',
            navigation: { graph: 'ready', inbound: 'verify' },
        })),
    });
}

test('search_codebase format=text renders compact results-first text without structuredContent', async () => {
    const capabilities = new CapabilityResolver(buildConfig());
    const calls: Array<Record<string, unknown>> = [];
    const ctx = {
        capabilities,
        workspacePolicy: REPO_WORKSPACE_POLICY,
        toolHandlers: {
            handleSearchCode: async (args: Record<string, unknown>) => {
                calls.push(args);
                return {
                    content: [{ type: 'text' as const, text: groupedAuthEnvelope(String(args.path)) }],
                    structuredContent: { results: ['must not leak into text mode'] },
                };
            },
        },
    } as unknown as ToolContext;

    const response = await searchCodebaseTool.execute(
        { path: '/repo', query: 'auth', format: 'text' },
        ctx,
    );

    assert.equal(response.isError, undefined);
    const text = response.content[0].text;
    assert.ok(text.startsWith('1. src/auth0.ts:1-3 [function login] (sym_auth_0)\n'), text);
    assert.ok(text.includes('  export function login() {}'));
    assert.doesNotMatch(text, /^\{/);
    assert.equal(response.structuredContent, undefined);
    // format is transport-only: the pipeline never receives it.
    assert.equal(Object.prototype.hasOwnProperty.call(calls[0] ?? {}, 'format'), false);
    assert.equal(calls[0]?.path, '/repo');
});

test('search_codebase format=text renders blocked envelopes as status-first text', async () => {
    const capabilities = new CapabilityResolver(buildConfig());
    const ctx = {
        capabilities,
        workspacePolicy: REPO_WORKSPACE_POLICY,
        toolHandlers: {
            handleSearchCode: async () => ({
                content: [{
                    type: 'text' as const,
                    text: JSON.stringify({
                        formatVersion: 3,
                        status: 'not_ready',
                        reason: 'indexing',
                        path: '/repo',
                        codebaseRoot: '/repo',
                        query: 'auth',
                        scope: 'runtime',
                        groupBy: 'symbol',
                        limit: 10,
                        resultMode: 'grouped',
                        message: 'Indexing in progress; retry shortly.',
                        results: [],
                    }),
                }],
            }),
        },
    } as unknown as ToolContext;

    const telemetry = await captureTelemetry(async () => {
        const response = await searchCodebaseTool.execute(
            { path: '/repo', query: 'auth', format: 'text' },
            ctx,
        );
        assert.ok(response.content[0].text.startsWith('status=not_ready reason=indexing\n'));
        assert.ok(response.content[0].text.includes('Indexing in progress'));
    });
    const event = JSON.parse(telemetry[0].replace(/^\[TELEMETRY\]\s*/, ''));
    assert.equal(event.search_status, 'not_ready');
    assert.equal(event.search_usable, false);
});

test('search_codebase text mode keeps telemetry results_returned from the JSON envelope', async () => {
    const capabilities = new CapabilityResolver(buildConfig());
    const ctx = {
        capabilities,
        workspacePolicy: REPO_WORKSPACE_POLICY,
        reranker: null,
        toolHandlers: {
            handleSearchCode: async (args: Record<string, unknown>) => ({
                content: [{ type: 'text' as const, text: groupedAuthEnvelope(String(args.path), 2) }],
                meta: {
                    searchDiagnostics: {
                        resultsBeforeFilter: 9,
                        resultsAfterFilter: 5,
                        excludedByIgnore: 4,
                    },
                },
            }),
        },
    } as unknown as ToolContext;

    let response: Awaited<ReturnType<typeof searchCodebaseTool.execute>> | undefined;
    const telemetry = await captureTelemetry(async () => {
        response = await searchCodebaseTool.execute(
            { path: '/repo', query: 'auth', format: 'text' },
            ctx,
        );
    });

    assert.equal(telemetry.length, 1);
    const payload = JSON.parse(telemetry[0].replace(/^\[TELEMETRY\]\s*/, ''));
    // Returned page size (2), not resultsAfterFilter (5): captured pre-render.
    assert.equal(payload.search_status, 'ok');
    assert.equal(payload.search_usable, true);
    assert.equal(payload.results_returned, 2);
    assert.equal(payload.results_after_filter, 5);
    assert.equal(payload.response_bytes, Buffer.byteLength(response!.content[0].text, 'utf8'));
});

test('search_codebase honors SATORI_SEARCH_DEFAULT_FORMAT=text unless format=json is explicit', async () => {
    const capabilities = new CapabilityResolver(buildConfig());
    const ctx = {
        capabilities,
        workspacePolicy: REPO_WORKSPACE_POLICY,
        toolHandlers: {
            handleSearchCode: async (args: Record<string, unknown>) => ({
                content: [{ type: 'text' as const, text: groupedAuthEnvelope(String(args.path)) }],
            }),
        },
    } as unknown as ToolContext;

    const previous = process.env.SATORI_SEARCH_DEFAULT_FORMAT;
    try {
        process.env.SATORI_SEARCH_DEFAULT_FORMAT = 'text';
        const envText = await searchCodebaseTool.execute({ path: '/repo', query: 'auth' }, ctx);
        assert.ok(envText.content[0].text.startsWith('1. src/auth0.ts'));
        const direct = await toolRegistry.search_codebase.execute({ path: '/repo', query: 'auth' }, ctx);
        assert.equal(direct.content[0].text, envText.content[0].text);
        const script = await runScript({
            code: `
                const [hits, compact] = await Promise.all([
                    tools.search_codebase({ path: "/repo", query: "auth" }),
                    tools.search_codebase({ path: "/repo", query: "auth", format: "text" }),
                ]);
                return [hits.status, hits.results, compact];
            `,
            callSessionTool: (name, args) => toolRegistry[name].execute(args, ctx),
        });
        assert.equal(script.isError, undefined, script.content[0].text);
        assert.deepEqual(JSON.parse(script.content[0].text), ['ok', JSON.parse(groupedAuthEnvelope('/repo')).results, direct.content[0].text]);

        const explicitJson = await searchCodebaseTool.execute(
            { path: '/repo', query: 'auth', format: 'json' },
            ctx,
        );
        assert.equal(JSON.parse(explicitJson.content[0].text).status, 'ok');
    } finally {
        if (previous === undefined) delete process.env.SATORI_SEARCH_DEFAULT_FORMAT;
        else process.env.SATORI_SEARCH_DEFAULT_FORMAT = previous;
    }
});

test('search_codebase resolves omitted, dot, and relative paths against the single workspace root', async () => {
    const capabilities = new CapabilityResolver(buildConfig());
    const seenPaths: unknown[] = [];
    const ctx = {
        capabilities,
        workspacePolicy: REPO_WORKSPACE_POLICY,
        toolHandlers: {
            handleSearchCode: async (args: Record<string, unknown>) => {
                seenPaths.push(args.path);
                return { content: [{ type: 'text' as const, text: groupedAuthEnvelope(String(args.path)) }] };
            },
        },
    } as unknown as ToolContext;

    for (const [inputPath, expected] of [
        [undefined, '/repo'],
        ['.', '/repo'],
        ['./src', '/repo/src'],
        ['src/sub', '/repo/src/sub'],
    ] as const) {
        const args: Record<string, unknown> = { query: 'auth' };
        if (inputPath !== undefined) args.path = inputPath;
        const response = await searchCodebaseTool.execute(args, ctx);
        assert.equal(response.isError, undefined, JSON.stringify(response.content[0].text));
        assert.equal(seenPaths.at(-1), expected);
    }
});

test('search_codebase fails closed for relative paths without exactly one workspace root', async () => {
    const capabilities = new CapabilityResolver(buildConfig());
    let handlerCalls = 0;
    const toolHandlers = {
        handleSearchCode: async () => {
            handlerCalls += 1;
            return { content: [{ type: 'text' as const, text: '{}' }] };
        },
    };

    const multiRoot = {
        capabilities,
        workspacePolicy: buildWorkspacePolicy(['/repo', '/other']),
        toolHandlers,
    } as unknown as ToolContext;
    const multiRootResponse = await searchCodebaseTool.execute({ path: 'src', query: 'auth' }, multiRoot);
    assert.equal(multiRootResponse.isError, true);
    assert.match(multiRootResponse.content[0].text, /absolute filesystem path/);

    const unbound = { capabilities, toolHandlers } as unknown as ToolContext;
    const unboundResponse = await searchCodebaseTool.execute({ query: 'auth' }, unbound);
    assert.equal(unboundResponse.isError, true);
    assert.match(unboundResponse.content[0].text, /absolute filesystem path/);

    assert.equal(handlerCalls, 0);
});

test('search_codebase still denies relative paths that escape the single workspace root', async () => {
    const capabilities = new CapabilityResolver(buildConfig());
    let handlerCalls = 0;
    const ctx = {
        capabilities,
        workspacePolicy: REPO_WORKSPACE_POLICY,
        toolHandlers: {
            handleSearchCode: async () => {
                handlerCalls += 1;
                return { content: [{ type: 'text' as const, text: '{}' }] };
            },
        },
    } as unknown as ToolContext;

    const response = await searchCodebaseTool.execute({ path: '../outside', query: 'auth' }, ctx);
    assert.equal(response.isError, true);
    assert.match(response.content[0].text, /ROOT_NOT_AUTHORIZED/);
    assert.equal(handlerCalls, 0);
});

test('search_codebase relative path cannot escape the bound root into an authorized sibling repo', async () => {
    const capabilities = new CapabilityResolver(buildConfig());
    let handlerCalls = 0;
    // A Git project under $HOME whose subdirectory is the single session
    // root: session authorization would admit the parent repo via automatic
    // discovery, but a relative path must stay bound to the root itself.
    const base = fs.mkdtempSync(path.join(os.homedir(), '.satori-search-containment-'));
    try {
        const repoRoot = path.join(base, 'repo');
        const boundRoot = path.join(repoRoot, 'packages', 'mcp');
        fs.mkdirSync(path.join(repoRoot, '.git'), { recursive: true });
        fs.mkdirSync(boundRoot, { recursive: true });
        const workspacePolicy = createSessionWorkspacePolicy({
            roots: [boundRoot],
            homeDirectory: os.homedir(),
            stateRoot: path.join(base, 'state'),
            allowImplicitBroadContainerRoot: true,
        });
        const ctx = {
            capabilities,
            workspacePolicy,
            toolHandlers: {
                handleSearchCode: async () => {
                    handlerCalls += 1;
                    return { content: [{ type: 'text' as const, text: '{}' }] };
                },
            },
        } as unknown as ToolContext;

        const response = await searchCodebaseTool.execute({ path: '../..', query: 'auth' }, ctx);
        assert.equal(response.isError, true);
        assert.match(response.content[0].text, /escapes the session workspace root/);
        assert.equal(handlerCalls, 0);

        // An absolute path to the same parent repo remains the explicit
        // repository-switching form and is still session-authorized.
        const absolute = await searchCodebaseTool.execute({ path: repoRoot, query: 'auth' }, ctx);
        assert.equal(absolute.isError, undefined, JSON.stringify(absolute.content[0].text));
        assert.equal(handlerCalls, 1);
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
    }
});

test('search_codebase rejects operator-only queries without a positive retrieval term', async () => {
    const capabilities = new CapabilityResolver(buildConfig());
    const ctx = {
        capabilities,
        toolHandlers: {
            handleSearchCode: async () => {
                throw new Error('handler must not run for an empty derived query');
            },
        },
    } as unknown as ToolContext;

    const response = await searchCodebaseTool.execute({
        path: '/repo',
        query: 'exclude:legacy -path:tests',
    }, ctx);

    assert.equal(response.isError, true);
    assert.match(response.content[0]?.text || '', /requires semantic text or a positive must:.*path:.*lang:/i);
    assert.doesNotMatch(response.content[0]?.text || '', /handler must not run/);
});

test('search_codebase forwards public debugMode selectors to the handler contract', async () => {
    const capabilities = new CapabilityResolver(buildConfig());
    const calls: Array<Record<string, unknown>> = [];
    const ctx = {
        capabilities,
        workspacePolicy: REPO_WORKSPACE_POLICY,
        toolHandlers: {
            handleSearchCode: async (args: Record<string, unknown>) => {
                calls.push(args);
                return {
                    content: [{
                        type: 'text' as const,
                        text: JSON.stringify({
                            formatVersion: 2,
                            status: 'ok',
                            path: '/repo',
                            codebaseRoot: '/repo',
                            query: 'auth',
                            scope: 'runtime',
                            groupBy: 'symbol',
                            resultMode: 'grouped',
                            limit: 10,
                            freshnessDecision: { mode: 'skipped_recent' },
                            freshnessSummary: {
                                syncMode: 'skipped_recent',
                                lastSyncAt: null,
                                changedFileCount: 0,
                                gitDirtyFilesConsidered: false,
                                changedFilesBoostApplied: false,
                                changedFilesBoostSkippedForLargeChangeSet: false,
                            },
                            results: [],
                        }),
                    }],
                };
            },
        },
    } as unknown as ToolContext;

    await searchCodebaseTool.execute({ path: '/repo', query: 'auth' }, ctx);
    await searchCodebaseTool.execute({ path: '/repo', query: 'auth', debugMode: 'freshness' }, ctx);
    await searchCodebaseTool.execute({ path: '/repo', query: 'auth', debugMode: 'ranking' }, ctx);
    await searchCodebaseTool.execute({ path: '/repo', query: 'auth', debugMode: 'full' }, ctx);

    assert.equal('debug' in (calls[0] ?? {}), false);
    assert.equal(calls[0]?.debugMode, 'none');
    assert.equal('debug' in (calls[1] ?? {}), false);
    assert.equal(calls[1]?.debugMode, 'freshness');
    assert.equal('debug' in (calls[2] ?? {}), false);
    assert.equal(calls[2]?.debugMode, 'ranking');
    assert.equal('debug' in (calls[3] ?? {}), false);
    assert.equal(calls[3]?.debugMode, 'full');
});

test('search_codebase rejects the retired debug selector', async () => {
    const capabilities = new CapabilityResolver(buildConfig());
    const response = await searchCodebaseTool.execute({
        path: '/repo',
        query: 'auth',
        debug: false,
        debugMode: 'summary',
    }, { capabilities } as unknown as ToolContext);

    assert.equal(response.isError, true);
    assert.match(response.content[0]?.text || '', /Unrecognized key.*debug/i);
});

test('search_codebase accepts bounded diagnostic candidate depth only with full diagnostics', async () => {
    const capabilities = new CapabilityResolver(buildConfig());
    const calls: Array<Record<string, unknown>> = [];
    const ctx = {
        capabilities,
        workspacePolicy: REPO_WORKSPACE_POLICY,
        toolHandlers: {
            handleSearchCode: async (args: Record<string, unknown>) => {
                calls.push(args);
                return {
                    content: [{ type: 'text' as const, text: JSON.stringify({
                        formatVersion: 2,
                        status: 'ok',
                        path: '/repo',
                        codebaseRoot: '/repo',
                        query: 'auth',
                        scope: 'runtime',
                        groupBy: 'symbol',
                        resultMode: 'grouped',
                        limit: 3,
                        freshnessDecision: { mode: 'skipped_recent' },
                        freshnessSummary: {
                            syncMode: 'skipped_recent',
                            lastSyncAt: null,
                            changedFileCount: 0,
                            gitDirtyFilesConsidered: false,
                            changedFilesBoostApplied: false,
                            changedFilesBoostSkippedForLargeChangeSet: false,
                        },
                        results: [],
                    }) }],
                };
            },
        },
    } as unknown as ToolContext;

    const accepted = await searchCodebaseTool.execute({
        path: '/repo',
        query: 'auth',
        limit: 3,
        debugMode: 'full',
        debugCandidateLimit: 160,
    }, ctx);
    const rejectedWithoutFull = await searchCodebaseTool.execute({
        path: '/repo',
        query: 'auth',
        debugMode: 'ranking',
        debugCandidateLimit: 160,
    }, ctx);
    const rejectedAboveBound = await searchCodebaseTool.execute({
        path: '/repo',
        query: 'auth',
        debugMode: 'full',
        debugCandidateLimit: 161,
    }, ctx);

    assert.equal(accepted.isError, undefined);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.debugCandidateLimit, 160);
    assert.equal(calls[0]?.limit, 3);
    assert.equal(rejectedWithoutFull.isError, true);
    assert.match(rejectedWithoutFull.content[0]?.text || '', /debugCandidateLimit.*full/i);
    assert.equal(rejectedAboveBound.isError, true);
    assert.match(rejectedAboveBound.content[0]?.text || '', /160|less than or equal/i);
});

test('search_codebase accepts a smaller grouped disclosure without lowering retrieval limit', async () => {
    const capabilities = new CapabilityResolver(buildConfig());
    const calls: Array<Record<string, unknown>> = [];
    const ctx = {
        capabilities,
        workspacePolicy: REPO_WORKSPACE_POLICY,
        toolHandlers: {
            handleSearchCode: async (args: Record<string, unknown>) => {
                calls.push(args);
                return {
                    content: [{ type: 'text' as const, text: JSON.stringify({
                        status: 'ok',
                        results: [],
                    }) }],
                };
            },
        },
    } as unknown as ToolContext;

    const accepted = await searchCodebaseTool.execute({
        path: '/repo',
        query: 'auth',
        limit: 10,
        disclosureLimit: 3,
    }, ctx);
    const rejectedAboveLimit = await searchCodebaseTool.execute({
        path: '/repo',
        query: 'auth',
        limit: 3,
        disclosureLimit: 4,
    }, ctx);
    const rejectedRaw = await searchCodebaseTool.execute({
        path: '/repo',
        query: 'auth',
        resultMode: 'raw',
        disclosureLimit: 1,
    }, ctx);

    assert.equal(accepted.isError, undefined);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.limit, 10);
    assert.equal(calls[0]?.disclosureLimit, 3);
    assert.equal(rejectedAboveLimit.isError, true);
    assert.match(rejectedAboveLimit.content[0]?.text ?? '', /disclosureLimit.*limit/i);
    assert.equal(rejectedRaw.isError, true);
    assert.match(rejectedRaw.content[0]?.text ?? '', /disclosureLimit.*grouped/i);
});

test('search_codebase accepts an optional compact result index only for grouped results', async () => {
    const capabilities = new CapabilityResolver(buildConfig());
    const calls: Array<Record<string, unknown>> = [];
    const ctx = {
        capabilities,
        workspacePolicy: REPO_WORKSPACE_POLICY,
        toolHandlers: {
            handleSearchCode: async (args: Record<string, unknown>) => {
                calls.push(args);
                return { content: [{ type: 'text' as const, text: '{"status":"ok","results":[]}' }] };
            },
        },
    } as unknown as ToolContext;

    const defaultOmitted = await searchCodebaseTool.execute({
        path: '/repo',
        query: 'auth ownership',
    }, ctx);
    const acceptedGrouped = await searchCodebaseTool.execute({
        path: '/repo',
        query: 'auth ownership',
        resultMode: 'grouped',
        includeResultIndex: true,
    }, ctx);
    const rejectedRaw = await searchCodebaseTool.execute({
        path: '/repo',
        query: 'auth ownership',
        resultMode: 'raw',
        includeResultIndex: true,
    }, ctx);

    assert.equal(defaultOmitted.isError, undefined);
    assert.equal(acceptedGrouped.isError, undefined);
    assert.equal(rejectedRaw.isError, true);
    assert.equal(calls.length, 2);
    assert.equal(Object.prototype.hasOwnProperty.call(calls[0] ?? {}, 'includeResultIndex'), false);
    assert.equal(calls[1]?.includeResultIndex, true);
    assert.match(rejectedRaw.content[0]?.text ?? '', /includeResultIndex.*grouped/i);
});

test('search_codebase keeps a default continuation pool and accepts custom totals and pages', async () => {
    for (const encoderProvider of ['Potion'] as const) {
        const calls: Array<Record<string, unknown>> = [];
        const ctx = {
            capabilities: new CapabilityResolver(buildConfig({ encoderProvider })),
            workspacePolicy: REPO_WORKSPACE_POLICY,
            toolHandlers: {
                handleSearchCode: async (args: Record<string, unknown>) => {
                    calls.push(args);
                    return { content: [{ type: 'text' as const, text: '{"status":"ok","results":[]}' }] };
                },
            },
        } as unknown as ToolContext;

        for (const options of [{}, { disclosureLimit: 35 }, { limit: 90, disclosureLimit: 12 }, { resultMode: 'raw' }]) {
            const response = await searchCodebaseTool.execute({ path: '/repo', query: 'auth ownership', ...options }, ctx);
            assert.equal(response.isError, undefined);
        }
        assert.deepEqual(calls.map(call => call.limit), [200, 200, 90, 8]);
        assert.deepEqual(calls.map(call => call.disclosureLimit), [undefined, 35, 12, undefined]);
    }
});

test('search_codebase accepts a large logical total on Potion while independently bounding disclosure', async () => {
    const capabilities = new CapabilityResolver(buildConfig({
        executionProfile: 'offline',
        networkPolicy: { kind: 'local-only' },
        vectorStoreProvider: 'Native',
        vectorDbPath: '/tmp/satori-native',
        encoderProvider: 'Potion',
        encoderModel: 'pinned-potion',
    }));
    const calls: Array<Record<string, unknown>> = [];
    const ctx = {
        capabilities,
        workspacePolicy: REPO_WORKSPACE_POLICY,
        toolHandlers: {
            handleSearchCode: async (args: Record<string, unknown>) => {
                calls.push(args);
                return { content: [{ type: 'text' as const, text: '{"status":"ok","results":[]}' }] };
            },
        },
    } as unknown as ToolContext;

    const accepted = await searchCodebaseTool.execute({
        path: '/repo',
        query: 'auth ownership',
        limit: 10_000,
        disclosureLimit: 200,
    }, ctx);
    const unsafe = await searchCodebaseTool.execute({
        path: '/repo',
        query: 'auth ownership',
        limit: Number.MAX_SAFE_INTEGER + 1,
    }, ctx);
    const oversizedPage = await searchCodebaseTool.execute({
        path: '/repo',
        query: 'auth ownership',
        limit: 10_000,
        disclosureLimit: 201,
    }, ctx);
    const pageAboveDefaultTotal = await searchCodebaseTool.execute({
        path: '/repo',
        query: 'auth ownership',
        disclosureLimit: 201,
    }, ctx);

    assert.equal(accepted.isError, undefined);
    assert.equal(calls[0]?.limit, 10_000);
    assert.equal(calls[0]?.disclosureLimit, 200);
    assert.equal(unsafe.isError, true);
    assert.equal(oversizedPage.isError, true);
    assert.equal(pageAboveDefaultTotal.isError, true);
    assert.equal(calls.length, 1);
});

test('search_codebase acquires embedding context only for routes that require dense retrieval', async () => {
    const capabilities = new CapabilityResolver(buildConfig());
    const requestedOperations: string[] = [];
    const handler = {
        handleSearchCode: async () => ({
            content: [{
                type: 'text',
                text: JSON.stringify({ status: 'ok', results: [] }),
            }],
        }),
    };
    const providerContext = {
        capabilities,
        workspacePolicy: REPO_WORKSPACE_POLICY,
        runtimeFingerprint: {
            embeddingProvider: 'VoyageAI',
            embeddingModel: 'voyage-4-large',
            embeddingDimension: 1024,
            vectorStoreProvider: 'Milvus',
            schemaVersion: 'hybrid_v3',
        },
        toolHandlers: handler,
    } as unknown as ToolContext;
    const ctx = {
        ...providerContext,
        providerRuntime: {
            requireToolContext: async (operation: string) => {
                requestedOperations.push(operation);
                return providerContext;
            },
        },
    } as unknown as ToolContext;

    await searchCodebaseTool.execute({
        path: '/repo',
        query: '"SOURCE_CHECKPOINT_MISSING"',
    }, ctx);
    await searchCodebaseTool.execute({
        path: '/repo',
        query: 'explain how checkpoint recovery preserves authority',
    }, ctx);

    assert.deepEqual(requestedOperations, ['vector_only', 'embedding_vector']);
});

test('search_codebase delegates debug projection to the handler without reparsing its response', async () => {
    const capabilities = new CapabilityResolver(buildConfig());
    const ctx = {
        capabilities,
        workspacePolicy: REPO_WORKSPACE_POLICY,
        toolHandlers: {
            handleSearchCode: async () => ({
                content: [{
                    type: 'text' as const,
                    text: JSON.stringify({
                        formatVersion: 2,
                        status: 'ok',
                        hints: {
                            version: 1,
                            debugSummary: { path: 'exact_registry', totalLatencyMs: 4 },
                            debugSearch: { phaseTimingsMs: { prepareRead: 3 }, candidates: ['large'] },
                        },
                        results: [{ target: { file: 'src/a.ts' }, debug: { score: 1 } }],
                    }),
                }],
            }),
        },
    } as unknown as ToolContext;

    const response = await searchCodebaseTool.execute({
        path: '/repo',
        query: 'auth',
        debugMode: 'summary',
    }, ctx);
    const payload = JSON.parse(response.content[0]?.text ?? '{}');

    assert.deepEqual(payload.hints.debugSummary, { path: 'exact_registry', totalLatencyMs: 4 });
    assert.deepEqual(payload.hints.debugSearch, { phaseTimingsMs: { prepareRead: 3 }, candidates: ['large'] });
    assert.deepEqual(payload.results[0].debug, { score: 1 });
    assert.equal(Buffer.byteLength(response.content[0]?.text ?? '', 'utf8') < 8 * 1024, true);
});

test('search_codebase emits telemetry with diagnostics from handler meta', async () => {
    const capabilities = new CapabilityResolver(buildConfig());
    const responseText = JSON.stringify({
        status: 'ok',
        path: '/repo',
        query: 'auth',
        scope: 'runtime',
        groupBy: 'symbol',
        resultMode: 'grouped',
        limit: 10,
        freshnessDecision: { mode: 'skipped_recent' },
        results: [{ kind: 'group', groupId: 'sym_auth', file: 'src/auth.ts' }]
    });

    const ctx = {
        capabilities,
        workspacePolicy: REPO_WORKSPACE_POLICY,
        reranker: null,
        toolHandlers: {
            handleSearchCode: async () => ({
                content: [{
                    type: 'text',
                    text: responseText
                }],
                meta: {
                    searchDiagnostics: {
                        resultsBeforeFilter: 9,
                        resultsAfterFilter: 5,
                        excludedByIgnore: 4,
                        freshnessMode: 'skipped_recent',
                        routeKind: 'conceptual',
                        retrievalMode: 'hybrid',
                        semanticSearchAttempts: 2,
                        embeddingCallsByCurrentContract: 2,
                        denseQueriesByCurrentContract: 2,
                        sparseQueriesByCurrentContract: 2,
                        rerankerCalls: 1,
                        rerankerCandidates: 6,
                        rerankerInputBytes: 1536,
                        candidatesWithSemanticEvidence: 5,
                        candidatesWithLexicalEvidence: 1,
                        candidatesWithCurrentSourceEvidence: 0,
                        semanticExpansionAttempted: true,
                        semanticExpansionReason: 'primary_candidate_pool_small',
                    }
                }
            })
        }
    } as unknown as ToolContext;

    const telemetry = await captureTelemetry(async () => {
        const response = await searchCodebaseTool.execute({
            path: '/repo',
            query: 'auth',
            scope: 'runtime',
            resultMode: 'grouped',
            groupBy: 'symbol',
            limit: 10
        }, ctx);

        assert.equal(response.isError, undefined);
    });

    assert.equal(telemetry.length, 1);
    const payload = JSON.parse(telemetry[0].replace(/^\[TELEMETRY\]\s*/, ''));
    assert.equal(payload.event, 'search_executed');
    assert.equal(payload.reranker_attempted, false);
    assert.equal(payload.reranker_used, false);
    assert.equal(payload.results_before_filter, 9);
    assert.equal(payload.results_after_filter, 5);
    assert.equal(payload.results_returned, 1);
    assert.equal(payload.excluded_by_ignore, 4);
    assert.equal(payload.freshness_mode, 'skipped_recent');
    assert.equal(payload.route, 'conceptual');
    assert.equal(payload.retrieval_mode, 'hybrid');
    assert.equal(payload.semantic_search_attempts, 2);
    assert.equal(payload.embedding_calls_by_current_contract, 2);
    assert.equal(payload.dense_queries_by_current_contract, 2);
    assert.equal(payload.sparse_queries_by_current_contract, 2);
    assert.equal(payload.reranker_calls, 1);
    assert.equal(payload.reranker_candidates, 6);
    assert.equal(payload.reranker_input_bytes, 1536);
    assert.equal(payload.candidates_with_semantic_evidence, 5);
    assert.equal(payload.candidates_with_lexical_evidence, 1);
    assert.equal(payload.candidates_with_current_source_evidence, 0);
    assert.equal(payload.semantic_expansion_attempted, true);
    assert.equal(payload.semantic_expansion_reason, 'primary_candidate_pool_small');
    assert.equal(Object.prototype.hasOwnProperty.call(payload, 'parallel_fanout'), false);
    assert.doesNotMatch(telemetry[0], /auth|src\/auth\.ts/);
    assert.equal(payload.response_bytes, Buffer.byteLength(responseText, 'utf8'));
});

test('search_codebase telemetry reports reranker_used when handler diagnostics indicate rerank applied', async () => {
    const capabilities = new CapabilityResolver(buildConfig());

    const ctx = {
        capabilities,
        workspacePolicy: REPO_WORKSPACE_POLICY,
        reranker: null,
        toolHandlers: {
            handleSearchCode: async () => ({
                content: [{
                    type: 'text',
                    text: JSON.stringify({
                        status: 'ok',
                        path: '/repo',
                        query: 'auth',
                        scope: 'runtime',
                        groupBy: 'symbol',
                        resultMode: 'grouped',
                        limit: 10,
                        freshnessDecision: { mode: 'skipped_recent' },
                        results: [{ kind: 'group', groupId: 'sym_auth', file: 'src/auth.ts' }]
                    })
                }],
                meta: {
                    searchDiagnostics: {
                        resultsBeforeFilter: 3,
                        resultsAfterFilter: 1,
                        excludedByIgnore: 2,
                        freshnessMode: 'skipped_recent',
                        rerankerAttempted: true,
                        rerankerUsed: true
                    }
                }
            })
        }
    } as unknown as ToolContext;

    const telemetry = await captureTelemetry(async () => {
        const response = await searchCodebaseTool.execute({
            path: '/repo',
            query: 'auth',
            scope: 'runtime',
            resultMode: 'grouped',
            groupBy: 'symbol',
            limit: 10
        }, ctx);

        assert.equal(response.isError, undefined);
    });

    assert.equal(telemetry.length, 1);
    const payload = JSON.parse(telemetry[0].replace(/^\[TELEMETRY\]\s*/, ''));
    assert.equal(payload.reranker_attempted, true);
    assert.equal(payload.reranker_used, true);
});

test('search_codebase falls back to parsed JSON response for telemetry diagnostics', async () => {
    const capabilities = new CapabilityResolver(buildConfig());

    const ctx = {
        capabilities,
        workspacePolicy: REPO_WORKSPACE_POLICY,
        reranker: null,
        toolHandlers: {
            handleSearchCode: async () => ({
                content: [{
                    type: 'text',
                    text: JSON.stringify({
                        status: 'ok',
                        path: '/repo',
                        query: 'token',
                        scope: 'docs',
                        groupBy: 'file',
                        resultMode: 'raw',
                        limit: 20,
                        freshnessDecision: { mode: 'synced' },
                        results: [
                            { kind: 'chunk', file: 'docs/auth.md' },
                            { kind: 'chunk', file: 'docs/token.md' }
                        ]
                    })
                }]
            })
        }
    } as unknown as ToolContext;

    const telemetry = await captureTelemetry(async () => {
        const response = await searchCodebaseTool.execute({
            path: '/repo',
            query: 'token',
            scope: 'docs',
            resultMode: 'raw',
            groupBy: 'file',
            limit: 20
        }, ctx);

        assert.equal(response.isError, undefined);
    });

    assert.equal(telemetry.length, 1);
    const payload = JSON.parse(telemetry[0].replace(/^\[TELEMETRY\]\s*/, ''));
    assert.equal(payload.results_before_filter, 2);
    assert.equal(payload.results_after_filter, 2);
    assert.equal(payload.results_returned, 2);
    assert.equal(payload.freshness_mode, 'synced');
});

test('search_codebase returns validation error for invalid arguments', async () => {
    const capabilities = new CapabilityResolver(buildConfig());

    const ctx = {
        capabilities,
        reranker: null,
        toolHandlers: {
            handleSearchCode: async () => ({
                content: [{ type: 'text', text: 'should not run' }]
            })
        }
    } as unknown as ToolContext;

    const response = await searchCodebaseTool.execute({
        path: '/repo',
        query: '',
    }, ctx);

    assert.equal(response.isError, true);
    assert.match(response.content[0].text, /Invalid arguments for 'search_codebase'/);
});

test('search_codebase returns structured backend diagnostics when provider runtime fails', async () => {
    const capabilities = new CapabilityResolver(buildConfig());

    const ctx = {
        capabilities,
        workspacePolicy: REPO_WORKSPACE_POLICY,
        reranker: null,
        providerRuntime: {
            requireToolContext: async () => {
                throw new Error('16 UNAUTHENTICATED: The action is unavailable under current cluster status STOPPED.');
            }
        },
        toolHandlers: {
            handleSearchCode: async () => {
                throw new Error('should not run');
            }
        }
    } as unknown as ToolContext;

    const telemetry = await captureTelemetry(async () => {
        const response = await searchCodebaseTool.execute({
            path: '/repo',
            query: 'auth',
            scope: 'runtime',
            resultMode: 'grouped',
            groupBy: 'symbol',
            limit: 10
        }, ctx);
        const payload = JSON.parse(response.content[0].text);

        assert.equal(payload.status, 'not_ready');
        assert.equal(payload.reason, 'vector_backend_unavailable');
        assert.equal(payload.code, 'LEGACY_CLOUD_CLUSTER_STOPPED');
        assert.equal(payload.freshnessDecision, undefined);
        assert.deepEqual(payload.results, []);
        assert.equal(payload.hints.backend.code, 'LEGACY_CLOUD_CLUSTER_STOPPED');
        assert.match(payload.hints.backend.nextSteps.join(' '), /Resume the LegacyCloud Cloud cluster/);
        assert.doesNotMatch(payload.message, /UNAUTHENTICATED/);
    });

    assert.equal(telemetry.length, 1);
    const payload = JSON.parse(telemetry[0].replace(/^\[TELEMETRY\]\s*/, ''));
    assert.equal(payload.error, 'LEGACY_CLOUD_CLUSTER_STOPPED');
    assert.equal(payload.search_status, 'not_ready');
    assert.equal(payload.search_usable, false);
});

test('search_codebase returns structured backend diagnostics when handler backend call fails', async () => {
    const capabilities = new CapabilityResolver(buildConfig());

    const ctx = {
        capabilities,
        workspacePolicy: REPO_WORKSPACE_POLICY,
        reranker: null,
        toolHandlers: {
            handleSearchCode: async () => {
                throw new Error('Connection closed');
            }
        }
    } as unknown as ToolContext;

    const response = await searchCodebaseTool.execute({
        path: '/repo',
        query: 'auth',
        scope: 'runtime',
        resultMode: 'grouped',
        groupBy: 'symbol',
        limit: 10
    }, ctx);
    const payload = JSON.parse(response.content[0].text);

    assert.equal(payload.status, 'not_ready');
    assert.equal(payload.reason, 'vector_backend_unavailable');
    assert.equal(payload.code, 'VECTOR_BACKEND_CONNECTION_CLOSED');
    assert.deepEqual(payload.results, []);
});

test('search_codebase denies an unauthorized root in grouped mode without running the handler', async () => {
    const rootA = fs.mkdtempSync(path.join(os.tmpdir(), 'search-codebase-auth-a-'));
    const rootB = fs.mkdtempSync(path.join(os.tmpdir(), 'search-codebase-auth-b-'));
    try {
        const capabilities = new CapabilityResolver(buildConfig());
        let handlerRan = false;
        const ctx = {
            capabilities,
            workspacePolicy: buildWorkspacePolicy([rootA]),
            toolHandlers: {
                handleSearchCode: async () => {
                    handlerRan = true;
                    throw new Error('handler must not run for an unauthorized path');
                },
            },
        } as unknown as ToolContext;

        const telemetry = await captureTelemetry(async () => {
            const response = await searchCodebaseTool.execute({
                path: rootB,
                query: 'auth',
                resultMode: 'grouped',
            }, ctx);
            const payload = JSON.parse(response.content[0].text);

            assert.equal(response.isError, true);
            assert.equal(payload.status, 'error');
            assert.equal(payload.code, 'ROOT_NOT_AUTHORIZED');
            assert.equal(payload.reason, 'root_not_authorized');
            assert.equal(payload.path, rootB);
            assert.equal(typeof payload.message, 'string');
        });

        assert.equal(handlerRan, false);
        // The gate precedes telemetry: a denied search emits no [TELEMETRY] line.
        assert.equal(telemetry.length, 0);
    } finally {
        fs.rmSync(rootA, { recursive: true, force: true });
        fs.rmSync(rootB, { recursive: true, force: true });
    }
});

test('search_codebase does not resolve a provider context for a denied path', async () => {
    const rootA = fs.mkdtempSync(path.join(os.tmpdir(), 'search-codebase-auth-a-'));
    const rootB = fs.mkdtempSync(path.join(os.tmpdir(), 'search-codebase-auth-b-'));
    try {
        const capabilities = new CapabilityResolver(buildConfig());
        let providerResolved = false;
        let handlerRan = false;
        const ctx = {
            capabilities,
            workspacePolicy: buildWorkspacePolicy([rootA]),
            providerRuntime: {
                requireToolContext: async () => {
                    providerResolved = true;
                    throw new Error('provider resolution must not run for a denied path');
                },
            },
            toolHandlers: {
                handleSearchCode: async () => {
                    handlerRan = true;
                    throw new Error('handler must not run for an unauthorized path');
                },
            },
        } as unknown as ToolContext;

        const response = await searchCodebaseTool.execute({
            path: rootB,
            query: 'auth',
        }, ctx);
        const payload = JSON.parse(response.content[0].text);

        assert.equal(response.isError, true);
        assert.equal(payload.code, 'ROOT_NOT_AUTHORIZED');
        assert.equal(providerResolved, false);
        assert.equal(handlerRan, false);
    } finally {
        fs.rmSync(rootA, { recursive: true, force: true });
        fs.rmSync(rootB, { recursive: true, force: true });
    }
});

test("search_codebase isolates sessions: session B cannot search session A's root", async () => {
    const rootA = fs.mkdtempSync(path.join(os.tmpdir(), 'search-codebase-auth-a-'));
    const rootB = fs.mkdtempSync(path.join(os.tmpdir(), 'search-codebase-auth-b-'));
    try {
        const capabilities = new CapabilityResolver(buildConfig());
        const receivedPaths: string[] = [];
        const ctxA = {
            capabilities,
            workspacePolicy: buildWorkspacePolicy([rootA]),
            toolHandlers: {
                handleSearchCode: async (args: Record<string, unknown>) => {
                    receivedPaths.push(String(args.path));
                    return { content: [{ type: 'text' as const, text: '{"status":"ok","results":[]}' }] };
                },
            },
        } as unknown as ToolContext;
        const ctxB = {
            capabilities,
            workspacePolicy: buildWorkspacePolicy([rootB]),
            toolHandlers: {
                handleSearchCode: async (args: Record<string, unknown>) => {
                    receivedPaths.push(String(args.path));
                    return { content: [{ type: 'text' as const, text: '{"status":"ok","results":[]}' }] };
                },
            },
        } as unknown as ToolContext;

        const denied = await searchCodebaseTool.execute({ path: rootB, query: 'auth' }, ctxA);
        const deniedPayload = JSON.parse(denied.content[0].text);

        assert.equal(denied.isError, true);
        assert.equal(deniedPayload.code, 'ROOT_NOT_AUTHORIZED');
        assert.equal(receivedPaths.length, 0);

        const authorized = await searchCodebaseTool.execute({ path: rootB, query: 'auth' }, ctxB);

        assert.equal(authorized.isError, undefined);
        // The handler receives the authorized canonical path (real path of B).
        assert.deepEqual(receivedPaths, [fs.realpathSync(rootB)]);
    } finally {
        fs.rmSync(rootA, { recursive: true, force: true });
        fs.rmSync(rootB, { recursive: true, force: true });
    }
});

test('search_codebase authorizes a nested subdirectory of an authorized root with its canonical path', async () => {
    const rootA = fs.mkdtempSync(path.join(os.tmpdir(), 'search-codebase-auth-a-'));
    const subdir = path.join(rootA, 'nested', 'repo');
    fs.mkdirSync(subdir, { recursive: true });
    try {
        const capabilities = new CapabilityResolver(buildConfig());
        const receivedPaths: string[] = [];
        const ctx = {
            capabilities,
            workspacePolicy: buildWorkspacePolicy([rootA]),
            toolHandlers: {
                handleSearchCode: async (args: Record<string, unknown>) => {
                    receivedPaths.push(String(args.path));
                    return { content: [{ type: 'text' as const, text: '{"status":"ok","results":[]}' }] };
                },
            },
        } as unknown as ToolContext;

        const response = await searchCodebaseTool.execute({ path: subdir, query: 'auth' }, ctx);

        assert.equal(response.isError, undefined);
        assert.deepEqual(receivedPaths, [fs.realpathSync(subdir)]);
    } finally {
        fs.rmSync(rootA, { recursive: true, force: true });
    }
});

test('search_codebase denial envelope never carries a continuation handle', async () => {
    const rootA = fs.mkdtempSync(path.join(os.tmpdir(), 'search-codebase-auth-a-'));
    const rootB = fs.mkdtempSync(path.join(os.tmpdir(), 'search-codebase-auth-b-'));
    try {
        const capabilities = new CapabilityResolver(buildConfig());
        const ctx = {
            capabilities,
            workspacePolicy: buildWorkspacePolicy([rootA]),
            toolHandlers: {
                handleSearchCode: async () => {
                    throw new Error('handler must not run for an unauthorized path');
                },
            },
        } as unknown as ToolContext;

        const response = await searchCodebaseTool.execute({
            path: rootB,
            query: 'auth',
            limit: 3,
            disclosureLimit: 2,
        }, ctx);
        const payload = JSON.parse(response.content[0].text);

        assert.equal(response.isError, true);
        assert.equal(payload.code, 'ROOT_NOT_AUTHORIZED');
        for (const leakedField of ['handle', 'nextOffset', 'continuation', 'results']) {
            assert.equal(Object.prototype.hasOwnProperty.call(payload, leakedField), false);
        }
    } finally {
        fs.rmSync(rootA, { recursive: true, force: true });
        fs.rmSync(rootB, { recursive: true, force: true });
    }
});
test('explicit diagnostics and exact preflight acquire only the necessary capability', async () => {
    const calls: string[] = [];
    const response = { content: [{ type: 'text' as const, text: JSON.stringify({ status: 'ok', results: [] }) }] };
    let miss = false;
    let ready = false;
    const base = {
        capabilities: new CapabilityResolver(buildConfig()),
        workspacePolicy: REPO_WORKSPACE_POLICY,
        runtimeFingerprint: {
            embeddingProvider: 'VoyageAI', embeddingModel: 'voyage-4-large', embeddingDimension: 1024,
            vectorStoreProvider: 'Milvus', schemaVersion: 'hybrid_v3',
        },
    };
    const cheap = {
        ...base,
        toolHandlers: {
            handleSearchCode: async () => { calls.push('cheap-search'); return response; },
            handleSearchCodePreflight: async () => { calls.push('preflight'); return miss ? undefined : response; },
        },
    };
    const full = {
        ...base,
        toolHandlers: { handleSearchCode: async () => { calls.push('full-search'); return response; } },
    };
    const ctx = {
        ...full,
        providerRuntime: {
            hasReadyToolContext: () => ready,
            requireToolContext: async (operation: string) => {
                calls.push(operation);
                return operation === 'vector_only' ? cheap : full;
            },
        },
    } as unknown as ToolContext;
    const search = async (query: string, flags?: Record<string, boolean>) => {
        calls.length = 0;
        const result = await searchCodebaseTool.execute({ path: '/repo', query, ...(flags ? { flags } : {}) }, ctx);
        assert.equal(result.isError, undefined);
    };
    await search('Managed Satori runtime package identity is incomplete', { literal_occurrences: true });
    assert.deepEqual(calls, ['vector_only', 'preflight']);
    await search('where is readInstalledMcpLauncher');
    assert.deepEqual(calls, ['vector_only', 'preflight']);
    miss = true;
    await search('where is readInstalledMcpLauncher');
    assert.deepEqual(calls, ['vector_only', 'preflight', 'embedding_vector', 'full-search']);
    await search('explain how checkpoint recovery preserves authority');
    assert.deepEqual(calls, ['embedding_vector', 'full-search']);
    ready = true;
    await search('where is readInstalledMcpLauncher');
    assert.deepEqual(calls, ['embedding_vector', 'full-search']);
});

test("unpinned registry text includes the revision of the serving publication", async () => {
    const {toolRegistry} = await import("./registry.js");
    const {bindNavigationRevision} = await import("../core/navigation-revision.js");
    const ctx = {
        capabilities: new CapabilityResolver(buildConfig()), workspacePolicy: REPO_WORKSPACE_POLICY, reranker: null,
        toolHandlers: { handleSearchCode: async () => {
            await bindNavigationRevision({id:"p",publication:{canonicalRoot:"/repo",git:{commit:"a".repeat(40),dirty:true}}} as unknown as Parameters<typeof bindNavigationRevision>[0]);
            return {content:[{type:"text",text:groupedAuthEnvelope("/repo",1)}]};
        }},
    } as unknown as ToolContext;
    let bytes = 0;
    const telemetry = await captureTelemetry(async () => {
        const response = await toolRegistry.search_codebase.execute({path:"/repo",query:"auth",format:"text"},ctx);
        assert.match(response.content[0].text,/indexed=a{40}\+dirty/);
        bytes = Buffer.byteLength(response.content[0].text);
    });
    assert.equal(telemetry.length, 1);
    assert.equal(JSON.parse(telemetry[0].replace(/^\[TELEMETRY\]\s*/, "")).response_bytes, bytes);
});
