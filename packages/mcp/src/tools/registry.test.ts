import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { CapabilityResolver } from '../core/capabilities.js';
import { createSessionWorkspacePolicy, WorkspaceAuthorizationError } from '../core/session-workspace-policy.js';
import { ContextMcpConfig } from '../config.js';
import { buildMcpToolList, getMcpToolList, toolRegistry } from './registry.js';
import { normalizeToolArgumentsForTool } from './input-normalization.js';
import { ToolContext } from './types.js';

type SchemaProperty = Record<string, unknown> & {
    default?: unknown;
};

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

function buildContext(overrides: Partial<ContextMcpConfig> = {}): ToolContext {
    const capabilities = new CapabilityResolver(buildConfig(overrides));
    return {
        capabilities,
        workspacePolicy: createSessionWorkspacePolicy({
            roots: [path.join(os.tmpdir(), 'satori-registry-test')],
            homeDirectory: os.homedir(),
            stateRoot: path.join(os.homedir(), '.satori'),
        }),
    } as ToolContext;
}

test('tool registry exposes the twelve public tools', () => {
    const names = Object.keys(toolRegistry);
    assert.deepEqual(names, ['manage_index', 'search_codebase', 'architecture_overview', 'continue_search', 'call_graph', 'trace_path', 'find_references', 'detect_changes', 'file_outline', 'read_file', 'list_codebases', 'run_script']);
});

test('generated ListTools payload returns the twelve tools', () => {
    const list = getMcpToolList(buildContext());
    const names = list.map((tool) => tool.name);

    assert.deepEqual(names, ['manage_index', 'search_codebase', 'architecture_overview', 'continue_search', 'call_graph', 'trace_path', 'find_references', 'detect_changes', 'file_outline', 'read_file', 'list_codebases', 'run_script']);
});

test('advertised schemas let aliases reach the strict server-side validators', () => {
    const ctx = buildContext();
    for (const tool of getMcpToolList(ctx)) {
        assert.doesNotMatch(JSON.stringify(tool.inputSchema), /"additionalProperties":false/, tool.name);
    }

    const readFile = toolRegistry.read_file!;
    const input = { path: '/repo/example.ts', startLine: 1, endLine: 2 };
    const normalized = normalizeToolArgumentsForTool(readFile, input, ctx);
    assert.ok(normalized.ok);
    const schema = readFile.inputSchemaZod(ctx);
    assert.ok(schema.safeParse(normalized.value).success);
    const withTypo = normalizeToolArgumentsForTool(readFile, { ...input, strayField: 1 }, ctx);
    assert.ok(withTypo.ok);
    assert.equal(schema.safeParse(withTypo.value).success, false);
});

test('the tool catalog advertises read-only hints only for audited lookups', () => {
    const advertised = getMcpToolList(buildContext());
    assert.deepEqual(
        advertised.filter((tool) => tool.annotations?.readOnlyHint === true).map((tool) => tool.name),
        ['file_outline', 'list_codebases'],
    );
    assert.equal(advertised.find((tool) => tool.name === 'search_codebase')?.annotations, undefined);
    assert.equal(advertised.find((tool) => tool.name === 'read_file')?.annotations, undefined);
});

test('find_references description exposes observational and completeness semantics', () => {
    const tools = getMcpToolList(buildContext());
    const references = tools.find((tool) => tool.name === 'find_references');

    assert.ok(references);
    assert.match(references!.description, /ranking-independent/i);
    assert.match(references!.description, /observational/i);
    assert.match(references!.description, /coverage=complete/i);
    assert.match(references!.description, /coverage=partial/i);
});

test('search_codebase description exposes current retrieval and remediation guidance', () => {
    const tools = getMcpToolList(buildContext());
    const searchTool = tools.find((tool) => tool.name === 'search_codebase');

    assert.ok(searchTool);
    assert.match(searchTool!.description, /\.satoriignore/);
    assert.match(searchTool!.description, /scope=\"runtime\"/);
    assert.match(searchTool!.description, /runtime-first/i);
    assert.match(searchTool!.description, /must:/);
    assert.match(searchTool!.description, /debugMode=summary\|ranking\|freshness\|full/i);
    assert.match(searchTool!.description, /hints/i);
    assert.match(searchTool!.description, /sourceExcerpt/);
    assert.match(searchTool!.description, /stop without calling read_file/i);
    assert.match(searchTool!.description, /exact substring lookup/i);
});

// F-AC-01: MCP tool description must calibrate CALLS as capability-gated, conservative, bounded, and advisory.
test('call_graph description is capability-based and calibrates conservative CALLS v0', () => {
    const tools = getMcpToolList(buildContext());
    const callGraphTool = tools.find((tool) => tool.name === 'call_graph');
    assert.ok(callGraphTool);

    assert.match(callGraphTool!.description, /^Use \{ file, symbolLabel \} directly as symbolRef, or pass a grouped result target/);
    assert.match(callGraphTool!.description, /canonical language capability/i);
    assert.match(callGraphTool!.description, /current Publication/i);
    assert.match(callGraphTool!.description, /heuristic/i);
    assert.match(callGraphTool!.description, /name-based/i);
    assert.match(callGraphTool!.description, /qualified direct-call/i);
    assert.match(callGraphTool!.description, /receiver\/type-aware dispatch/i);
    assert.match(callGraphTool!.description, /bounded/i);
    assert.match(callGraphTool!.description, /advisory/i);
    assert.match(callGraphTool!.description, /not.*authoritative blast-radius/i);
    assert.match(callGraphTool!.description, /not a compiler-grade call graph/i);
    assert.doesNotMatch(callGraphTool!.description, /TS\/JS\/Python/i);
    assert.ok(
        callGraphTool!.description.length <= 700,
        `call_graph description should stay concise for agent context budgets (got ${callGraphTool!.description.length} chars)`,
    );
});

test('all MCP tool descriptions stay concise to minimize per-turn context tax', () => {
    const tools = getMcpToolList(buildContext());
    const totalChars = tools.reduce((sum, tool) => sum + tool.description.length, 0);
    for (const tool of tools) {
        assert.ok(
            tool.description.length <= 800,
            `${tool.name} description exceeded 800 chars (${tool.description.length})`,
        );
    }
    assert.ok(
        totalChars <= 5000,
        `Total MCP tool descriptions exceeded 5000 chars (${totalChars})`,
    );
});

test('full serialized tools/list payload stays within per-tool and total byte budgets', () => {
    const tools = getMcpToolList(buildContext());
    const maxToolBytes = 6_000;
    const maxTotalPayloadBytes = 24_576;

    for (const tool of tools) {
        const entryBytes = Buffer.byteLength(JSON.stringify(tool), 'utf8');
        assert.ok(
            entryBytes <= maxToolBytes,
            `${tool.name} serialized tools/list entry exceeded ${maxToolBytes}B (${entryBytes}B)`,
        );
    }

    const totalPayloadBytes = Buffer.byteLength(JSON.stringify({ tools }), 'utf8');
    assert.ok(
        totalPayloadBytes <= maxTotalPayloadBytes,
        `Full serialized tools/list payload exceeded ${maxTotalPayloadBytes}B (${totalPayloadBytes}B)`,
    );
});

test('search_codebase schema exposes scoped grouped/raw controls', () => {
    const tools = getMcpToolList(buildContext());
    const searchTool = tools.find((tool) => tool.name === 'search_codebase');
    assert.ok(searchTool);

    const properties = searchTool!.inputSchema.properties as Record<string, SchemaProperty>;
    assert.ok(properties.scope);
    assert.ok(properties.resultMode);
    assert.ok(properties.groupBy);
    assert.ok(properties.rankingMode);
    assert.equal(properties.reservation_policy, undefined);
    assert.equal(properties.flags, undefined);
    assert.equal(properties.debug, undefined);
    assert.ok(properties.debugMode);
    assert.equal(properties.debugCandidateLimit, undefined);
    assert.equal(properties.scope.default, 'runtime');
    assert.equal(properties.resultMode.default, 'grouped');
    assert.equal(properties.groupBy.default, 'symbol');
    assert.equal(properties.rankingMode.default, 'auto_changed_first');
    assert.equal(properties.limit.default, 200);
    assert.equal(properties.limit.maximum, Number.MAX_SAFE_INTEGER);
    assert.match(String(properties.limit.description), /grouped mode: total frozen result-set bound across continuation pages/i);
    assert.equal(properties.disclosureLimit.maximum, 200);
    assert.match(String(properties.disclosureLimit.description), /page size only, default 8/i);
    assert.match(String(properties.limit.description), /raw mode: maximum returned chunk count/i);
    assert.match(String(properties.disclosureLimit.description), /limit=100 and disclosureLimit=20 returns up to 20 initially and freezes up to 100 total/i);
    assert.deepEqual(properties.debugMode.enum, ['summary', 'ranking', 'freshness', 'full']);
    assert.equal(Object.prototype.hasOwnProperty.call(properties, 'useReranker'), false);

    const required = searchTool!.inputSchema.required as string[];
    assert.ok(properties.path, 'path is advertised');
    assert.equal(required.includes('path'), false, 'path is optional when one session workspace root is bound');
    assert.match(String(properties.path.description), /relative to the single session workspace root/);
    assert.ok(required.includes('query'));
});

test('read_file advertises shallow typed symbol requests', () => {
    const schema = getMcpToolList(buildContext()).find((tool) => tool.name === 'read_file')!.inputSchema;
    const fields = (schema.properties!.open_symbol as SchemaProperty).properties as Record<string, SchemaProperty>;
    assert.deepEqual(fields.contractVersion.enum, [2]);
    for (const field of [fields.symbolId, fields.symbolLabel]) {
        assert.equal(field.type, 'string');
        assert.equal(field.minLength, 1);
        assert.equal(field.maxLength, 512);
    }
    assert.equal(fields.startLine.type, 'integer');
    assert.equal(fields.endLine.minimum, 1);
    const context = fields.context.properties as Record<string, SchemaProperty>;
    assert.deepEqual(context.preset.enum, ['definition', 'implementation', 'call_context']);
    assert.equal(context.query.type, 'string');
    assert.equal(context.include.type, 'object');
    assert.equal(context.budgets.type, 'object');
    const continuation = fields.continuation.properties as Record<string, SchemaProperty>;
    assert.deepEqual(continuation.kind.enum, ['source_range', 'caller_page', 'callee_page']);
    const { domains, terminal, ...requestFields } = continuation;
    assert.equal(domains.type, "array");
    assert.equal(terminal.type, "boolean");
    assert.deepEqual(Object.values(requestFields).map((field) => field.type),
        ['string', 'string', 'integer', 'integer', 'string', 'integer']);
    assert.equal(fields.continuation.anyOf, undefined);
});

test('continue_search advertises an opaque cursor and bounded legacy controls', () => {
    const tools = getMcpToolList(buildContext());
    const continueTool = tools.find((tool) => tool.name === 'continue_search');
    assert.ok(continueTool);

    const properties = continueTool!.inputSchema.properties as Record<string, SchemaProperty>;
    assert.deepEqual(Object.keys(properties), ['format', 'cursor', 'handle', 'expectedOffset', 'limit']);
    assert.equal(properties.cursor.type, 'string');
    assert.equal(properties.handle.type, 'string');
    assert.equal(properties.expectedOffset.minimum, 0);
    assert.equal(properties.expectedOffset.maximum, 200);
    assert.equal(properties.limit.maximum, 200);

    assert.deepEqual(continueTool!.inputSchema.required ?? [], []);
});

test('read_file schema includes optional start_line and end_line parameters', () => {
    const tools = getMcpToolList(buildContext());
    const readFileTool = tools.find((tool) => tool.name === 'read_file');
    assert.ok(readFileTool);

    const properties = readFileTool!.inputSchema.properties as Record<string, SchemaProperty>;
    assert.ok(properties.path);
    assert.ok(properties.start_line);
    assert.ok(properties.end_line);
    assert.ok(properties.mode);
    assert.ok(properties.presentation);
    assert.ok(properties.open_symbol);
    assert.equal(Object.prototype.hasOwnProperty.call(properties.mode, 'default'), false);
    assert.deepEqual(properties.presentation.enum, ['compact', 'full']);
    assert.equal(Object.prototype.hasOwnProperty.call(properties.presentation, 'default'), false);

    assert.ok(properties.targets, 'targets[] batch alternative is advertised');
    const required = readFileTool!.inputSchema.required as string[] | undefined;
    assert.deepEqual(required ?? [], [], 'path is optional when targets[] is provided');
    assert.equal(Object.prototype.hasOwnProperty.call(properties.start_line, 'default'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(properties.end_line, 'default'), false);
});

test('read_file description documents bounded symbol reads and exact full-source reads', () => {
    const tools = getMcpToolList(buildContext());
    const readFileTool = tools.find((tool) => tool.name === 'read_file');
    assert.ok(readFileTool);

    assert.match(readFileTool!.description, /open_symbol \/ symbol_context/);
    assert.match(readFileTool!.description, /bounded symbol source/);
    assert.match(readFileTool!.description, /continuation-aware excerpts/);
    assert.match(readFileTool!.description, /exact requested source range/);
    assert.match(readFileTool!.description, /raw multiline source/);

    const properties = readFileTool!.inputSchema.properties as Record<string, SchemaProperty>;
    assert.match(String(properties.open_symbol?.description ?? ''), /bounded symbol source/);
    assert.match(String(properties.open_symbol?.description ?? ''), /continuation-aware excerpts/);
});

test('manage_index schema does not expose deprecated splitter knob', () => {
    const tools = getMcpToolList(buildContext());
    const manageIndexTool = tools.find((tool) => tool.name === 'manage_index');
    assert.ok(manageIndexTool);

    const properties = manageIndexTool!.inputSchema.properties as Record<string, SchemaProperty>;
    assert.equal(Object.prototype.hasOwnProperty.call(properties, 'splitter'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(properties, 'allowUnnecessaryReindex'), true);
    assert.deepEqual(properties.detail.enum, ['summary', 'capabilities', 'diagnostics', 'full']);
});

test('file_outline schema exposes path/file and line window controls', () => {
    const tools = getMcpToolList(buildContext());
    const fileOutlineTool = tools.find((tool) => tool.name === 'file_outline');
    assert.ok(fileOutlineTool);
    assert.match(fileOutlineTool!.description, /Python or Go structural metrics/i);

    const properties = fileOutlineTool!.inputSchema.properties as Record<string, SchemaProperty>;
    assert.ok(properties.path);
    assert.ok(properties.file);
    assert.ok(properties.start_line);
    assert.ok(properties.end_line);
    assert.ok(properties.limitSymbols);
    assert.ok(properties.resolveMode);
    assert.ok(properties.symbolIdExact);
    assert.ok(properties.symbolLabelExact);
    assert.equal(properties.limitSymbols.default, 500);
    assert.equal(properties.resolveMode.default, 'outline');

    const required = fileOutlineTool!.inputSchema.required as string[];
    assert.deepEqual(required, ['file']);
});

test('call_graph schema exposes symbolRef, direction, depth, and limit controls', () => {
    const tools = getMcpToolList(buildContext());
    const callGraphTool = tools.find((tool) => tool.name === 'call_graph');
    assert.ok(callGraphTool);

    const properties = callGraphTool!.inputSchema.properties as Record<string, SchemaProperty>;
    assert.ok(properties.path);
    assert.ok(properties.symbolRef);
    assert.ok(properties.direction);
    assert.ok(properties.depth);
    assert.ok(properties.limit);
    assert.equal(properties.direction.default, 'both');
    assert.equal(properties.depth.default, 1);
    assert.equal(properties.limit.default, 20);
});

test('getMcpToolList matches uncached buildMcpToolList across profiles and reuses frozen witness entries', () => {
    const connected = buildContext();
    const offline = buildContext({
        executionProfile: 'offline',
        networkPolicy: { kind: 'local-only' },
        vectorStoreProvider: 'Native',
        vectorDbPath: path.join(os.tmpdir(), 'satori-registry-native'),
        encoderProvider: 'Potion',
        encoderModel: 'potion',
        encoderOutputDimension: 256,
        rerankerProvider: 'lateon',
        lateOnModelPath: path.join(os.tmpdir(), 'satori-registry-lateon'),
    });

    const connectedFirst = getMcpToolList(connected);
    const connectedSecond = getMcpToolList(connected);
    const offlineFirst = getMcpToolList(offline);

    assert.deepEqual(connectedFirst, buildMcpToolList(connected));
    assert.deepEqual(offlineFirst, buildMcpToolList(offline));
    assert.notEqual(connectedFirst, connectedSecond, 'callers receive a fresh array wrapper');
    assert.equal(connectedFirst[0], connectedSecond[0], 'repeat calls for the same CapabilityResolver reuse cached tool entries');
    assert.equal(Object.isFrozen(connectedFirst[0]), true);
    assert.equal(Object.isFrozen(connectedFirst[0].inputSchema), true);
    assert.notEqual(connectedFirst[0], offlineFirst[0], 'distinct CapabilityResolver instances maintain separate cache entries');
});

test('getMcpToolList falls back to uncached build when capabilities witness is not a frozen CapabilityResolver', () => {
    const customCaps = {
        getMaxSearchResultTotal: () => 42,
        getDefaultSearchLimit: (mode: 'grouped' | 'raw' = 'grouped') => (mode === 'raw' ? 5 : 17),
        getMaxSearchPageSize: () => 19,
        getMaxFrozenSearchResults: () => 23,
    };
    const stubCtx = { capabilities: customCaps } as unknown as ToolContext;
    const first = getMcpToolList(stubCtx);
    const second = getMcpToolList(stubCtx);

    assert.deepEqual(first, buildMcpToolList(stubCtx));
    assert.notEqual(first[0], second[0]);
    const searchTool = first.find((tool) => tool.name === 'search_codebase')!;
    const searchProps = searchTool.inputSchema.properties as Record<string, SchemaProperty>;
    assert.equal(searchProps.limit.maximum, 42);
    assert.equal(searchProps.limit.default, 17);
    assert.equal(searchProps.disclosureLimit.maximum, 19);

    const continueTool = first.find((tool) => tool.name === 'continue_search')!;
    const continueProps = continueTool.inputSchema.properties as Record<string, SchemaProperty>;
    assert.equal(continueProps.expectedOffset.maximum, 23);
    assert.equal(continueProps.limit.maximum, 19);
});

test("tool advertisements are cached by capability and profile while CodeMode disablement is applied after", () => {
    const enabled = buildContext();
    const disabled = { ...enabled, codeMode: { enabled: false, compact: false, configPath: undefined } };
    const compact = { ...enabled, codeMode: { enabled: true, compact: true, configPath: undefined } };
    assert.equal(getMcpToolList(disabled).some((tool) => tool.name === "run_script"), false);
    const compactList = getMcpToolList(compact);
    assert.equal(compactList.length, 8);
    assert.ok(compactList.some(tool => tool.name === "find_references"));
    assert.ok(Buffer.byteLength(JSON.stringify(compactList)) <= 12_000);
    const withoutFieldDescriptions = (schema: unknown) =>
        JSON.parse(JSON.stringify(schema, (key, value) => key === "description" ? undefined : value));
    const fullList = getMcpToolList(enabled);
    assert.equal(fullList.length, 12);
    for (const [index, tool] of getMcpToolList(compact).entries()) {
        assert.equal(tool, compactList[index]);
        const full = fullList.find(({ name }) => name === tool.name)!;
        assert.deepEqual(tool.inputSchema, withoutFieldDescriptions(full.inputSchema));
        if (tool.name !== "run_script") assert.deepEqual(tool, { ...full, inputSchema: tool.inputSchema });
    }
    assert.match(compactList.find(({ name }) => name === "run_script")!.description, /tools\.trace_path\(/);
    assert.match(compactList.find(({ name }) => name === "run_script")!.description, /use search_codebase directly for a known path/);
    assert.doesNotMatch(fullList.find(({ name }) => name === "run_script")!.description, /tools\.trace_path\(/);
    assert.equal(getMcpToolList(disabled).some((tool) => tool.name === "run_script"), false);
});

test("advertised catalog avoids unsupported integer-bound and const keywords across profiles", () => {
    const visit = (value: unknown): void => {
        if (value === null || typeof value !== "object") return;
        if (Array.isArray(value)) {
            value.forEach(visit);
            return;
        }
        const schema = value as Record<string, unknown>;
        assert.equal(schema.const, undefined);
        assert.notEqual(schema.exclusiveMinimum, 0);
        Object.values(schema).forEach(visit);
    };
    for (const mode of [{ enabled: true, compact: false }, { enabled: true, compact: true }, { enabled: false, compact: false }]) {
        const ctx = { ...buildContext(), codeMode: mode } as ToolContext;
        for (const tool of getMcpToolList(ctx)) visit(tool.inputSchema);
    }
});

test('navigation defaults only to the single session root and still checks authorization', async () => {
    const ctx = buildContext();
    const root = ctx.workspacePolicy.roots[0]!;
    const other = path.join(os.tmpdir(), 'other-workspace');
    const symbolRef = { file: 'src/index.ts', symbolId: 'id' };
    const inputs = {
        architecture_overview: {},
        call_graph: { symbolRef },
        trace_path: { sourceSymbolId: 'a', targetSymbolId: 'b' },
        find_references: { symbolRef },
        detect_changes: {},
        file_outline: { file: symbolRef.file },
    };
    const calls: string[] = [];
    const deny = (requested: string): never => {
        calls.push(requested);
        throw new WorkspaceAuthorizationError('ROOT_NOT_AUTHORIZED', 'blocked for test');
    };
    for (const [name, args] of Object.entries(inputs)) {
        const tool = toolRegistry[name]!;
        const advertised = getMcpToolList(ctx).find(t => t.name === name)!;
        assert.ok(!advertised.inputSchema.required?.includes('path'), name);
        assert.ok(tool.inputSchemaZod(ctx).safeParse(args).success, name);
        const run = (roots: string[], input: unknown) => tool.execute(input, {
            ...ctx, workspacePolicy: { ...ctx.workspacePolicy, roots, authorizePath: deny, authorizeRoot: deny },
        });
        const implicit = await run([root], args);
        assert.equal(implicit.isError, true, name);
        assert.deepEqual(implicit, await run([root], { ...args, path: root }), name);
        for (const roots of [[], [root, other]]) {
            const result = await run(roots, args);
            assert.equal(result.isError, true, name);
            assert.match(result.content[0]!.text, /absolute.*path/i);
        }
        assert.equal((await run([root], { ...args, path: '' })).isError, true);
        await run([root, other], { ...args, path: other });
        assert.deepEqual(calls.splice(0), [root, root, other], name);
    }
});

test("managed continuation renders after pagination and leaves JSON replay intact", async t => {
    const previous = process.env.SATORI_SEARCH_DEFAULT_FORMAT;
    t.after(() => {
        if (previous === undefined) delete process.env.SATORI_SEARCH_DEFAULT_FORMAT;
        else process.env.SATORI_SEARCH_DEFAULT_FORMAT = previous;
    });
    const handle = "b".repeat(48);
    const page = JSON.stringify({ status: "ok", results: [], revision: { current: { dirty: true } } });
    const ctx = buildContext();
    Object.assign(ctx, {toolHandlers: {handleContinueSearch: async (args: unknown) => {
        assert.deepEqual(args, {handle, expectedOffset: 1});
        return {content: [{type: "text", text: page}]};
    }}});
    const replay = async (format?: string) => (await toolRegistry.continue_search.execute({
        cursor: handle + ":1", ...(format ? {format} : {}),
    }, ctx)).content[0].text;
    process.env.SATORI_SEARCH_DEFAULT_FORMAT = "text";
    assert.match(await replay(), /0 results.*[\s\S]*dirty/);
    assert.equal(await replay("json"), page);
    delete process.env.SATORI_SEARCH_DEFAULT_FORMAT;
    assert.equal(await replay(), page);
    assert.match(await replay("text"), /0 results/);
});

test("relative navigation resolves the authorized child and rejects lexical or physical escapes", async () => {
    const ctx = buildContext();
    const root = ctx.workspacePolicy!.roots[0];
    const resolved: string[] = [];
    const run = (directory: string, physical: string) => toolRegistry.architecture_overview.execute({path:directory}, {
        ...ctx, workspacePolicy: { ...ctx.workspacePolicy!,
            authorizePath: () => ({canonicalPath:physical,workspaceRoot:root,relativePath:path.relative(root,physical)}),
            authorizeRoot: (p: string) => { resolved.push(p); throw new WorkspaceAuthorizationError("ROOT_NOT_AUTHORIZED","test"); },
        } as ToolContext["workspacePolicy"],
    });
    await run("src", path.join(root,"src"));
    await run("../other", root);
    await run("link", os.tmpdir());
    assert.deepEqual(resolved, [path.join(root,"src")]);
});

test("literal file projections require a quoted grouped query", () => {
    const schema = toolRegistry.search_codebase.inputSchemaZod(buildContext());
    const args = {query: '"entry"', literalOutput: "count"};
    assert.ok(schema.safeParse(args).success);
    for (const extra of [{query:"entry"}, {resultMode:"raw"}, {groupBy:"symbol"}]) {
        assert.equal(schema.safeParse({...args,...extra}).success, false);
    }
});

test("undefined navigation paths use the same workspace as omitted paths", async () => {
    const ctx = buildContext();
    const run = (args: object) => toolRegistry.architecture_overview.execute(args, {
        ...ctx, workspacePolicy: {...ctx.workspacePolicy!, authorizeRoot() {
            throw new WorkspaceAuthorizationError("ROOT_NOT_AUTHORIZED", "bound");
        }},
    });
    assert.deepEqual(await run({path:undefined}), await run({}));
});
