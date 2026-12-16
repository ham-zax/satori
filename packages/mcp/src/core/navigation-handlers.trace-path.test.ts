import assert from 'node:assert/strict';
import test from 'node:test';
import type {
    PublicationLease,
    RelationshipRecord,
    SymbolRecord,
    TraceRelationshipPathInput,
} from '@satori-code/core';
import { JsonNavigationStore } from '@satori-code/core';
import { ToolHandlers } from './handlers.js';
import { NavigationHandlers } from './navigation-handlers.js';

type Host = ConstructorParameters<typeof NavigationHandlers>[0];

test('trace_path binds scope and both navigation reads to the exact admitted lease', async () => {
    const observed: Record<string, unknown>[] = [];
    let released = false;
    const lease = {
        id: 'leased-publication',
        publication: { id: 'leased-publication', canonicalRoot: '/repo' },
        release: () => { released = true; },
    } as PublicationLease;
    const handler = new NavigationHandlers({
        prepareNavigationRead: async (requested: string) => {
            observed.push({ requested });
            return {
                state: 'ready',
                root: { path: '/repo', info: { status: 'indexed' } },
                publication: { id: 'leased-publication' },
                navigationStatus: 'valid',
            } as Awaited<ReturnType<Host['prepareNavigationRead']>>;
        },
        acquirePublicationLease: (_root: string, id?: string) => {
            observed.push({ acquiredId: id });
            return lease;
        },
        isPublicationAdmitted: async (admitted: PublicationLease) => admitted === lease,
        getPublicationNavigationAddress: (publication: PublicationLease) => {
            observed.push({ navigationFor: publication.id });
            return { publicationId: publication.id, navigationRoot: '/snap/leased-publication/navigation' };
        },
        tracePath: async (input: TraceRelationshipPathInput) => {
            observed.push({
                publicationId: input.publicationId,
                navigationRoot: input.navigationRoot,
                scopeSubtree: input.scopeSubtree,
                sourceSymbolId: input.sourceSymbolId,
                targetSymbolId: input.targetSymbolId,
            });
            return {
                status: 'ok',
                path: {
                    nodes: [
                        { symbolInstanceId: 'source-id', label: 'Source', kind: 'function', file: 'packages/foo/src.ts', language: 'typescript', span: { startLine: 1, endLine: 2 } },
                        { symbolInstanceId: 'middle-id', label: 'Middle', kind: 'file', file: 'packages/foo/mid.ts', language: 'typescript', span: { startLine: 1, endLine: 3 } },
                        { symbolInstanceId: 'target-id', label: 'Target', kind: 'function', file: 'packages/foo/dst.ts', language: 'typescript', span: { startLine: 4, endLine: 6 } },
                    ] as SymbolRecord[],
                    edges: [
                        { sourceInstanceId: 'source-id', targetInstanceId: 'middle-id', type: 'CALLS', file: 'packages/foo/src.ts', span: { startLine: 2, endLine: 2 }, confidence: 'low', resolutionAuthority: 'direct_binding' },
                        { sourceInstanceId: 'middle-id', targetInstanceId: 'target-id', type: 'EXPORTS', file: 'packages/foo/mid.ts', span: { startLine: 3, endLine: 3 }, confidence: 'medium' },
                    ] as RelationshipRecord[],
                },
                coverage: { visitedNodes: 3, traversedEdges: 2, truncated: false, truncatedBy: [] },
                warnings: [],
            };
        },
        stringifyToolJson: JSON.stringify,
    } as unknown as Host);

    const response = await handler.handleTracePath({
        path: '/repo/packages/foo',
        sourceSymbolId: 'source-id',
        targetSymbolId: 'target-id',
        relationshipKinds: ['CALLS'],
        maxDepth: 3,
        maxVisitedNodes: 100,
        maxTraversedEdges: 500,
    });
    const payload = JSON.parse(response.content[0]!.text);
    assert.equal(payload.status, 'ok');
    assert.equal(payload.publicationId, 'leased-publication');
    assert.equal(payload.found, true);
    assert.deepEqual(payload.shortestPath.nodes.map((node: { file: string }) => node.file), [
        'packages/foo/src.ts', 'packages/foo/mid.ts', 'packages/foo/dst.ts',
    ]);
    assert.deepEqual(payload.shortestPath.edges.map((edge: { kind: string }) => edge.kind), ['CALLS', 'EXPORTS']);
    assert.equal(payload.shortestPath.edges[0].confidence, 'low');
    assert.equal(payload.shortestPath.edges[0].resolutionAuthority, 'direct_binding');
    assert.equal(payload.shortestPath.edges[0].targetProofBacked, true);
    assert.equal(payload.shortestPath.edges[1].targetProofBacked, undefined);
    assert.deepEqual(payload.shortestPath.edges[1].site, {
        file: 'packages/foo/mid.ts', span: { startLine: 3, endLine: 3 },
    });
    assert.equal(released, true);
    assert.deepEqual(observed, [
        { requested: '/repo/packages/foo' },
        { acquiredId: 'leased-publication' },
        { navigationFor: 'leased-publication' },
        {
            publicationId: 'leased-publication',
            navigationRoot: '/snap/leased-publication/navigation',
            scopeSubtree: 'packages/foo',
            sourceSymbolId: 'source-id',
            targetSymbolId: 'target-id',
        },
    ]);
});

test('trace_path reports the freshness decision of a read served during a sync', async () => {
    const lease = {
        id: 'leased-publication',
        publication: { id: 'leased-publication', canonicalRoot: '/repo' },
        release: () => {},
    } as PublicationLease;
    const freshnessDecision = {
        mode: 'served_previous_generation',
        checkedAt: '2026-10-22T00:00:00.000Z',
        thresholdMs: 0,
        servedCollection: 'collection',
        servedPublicationId: 'leased-publication',
        pendingOperation: { action: 'sync', generation: 2 },
    };
    const handler = new NavigationHandlers({
        prepareNavigationRead: async () => ({
            state: 'ready',
            root: { path: '/repo', info: { status: 'indexed' } },
            publication: { id: 'leased-publication' },
            navigationStatus: 'valid',
            freshnessDecision,
        }) as Awaited<ReturnType<Host['prepareNavigationRead']>>,
        acquirePublicationLease: () => lease,
        isPublicationAdmitted: async () => true,
        getPublicationNavigationAddress: () => ({ publicationId: lease.id, navigationRoot: '/snap/navigation' }),
        tracePath: async () => ({
            status: 'ok',
            path: null,
            coverage: { visitedNodes: 1, traversedEdges: 0, truncated: false, truncatedBy: [] },
            warnings: [],
        }),
        stringifyToolJson: JSON.stringify,
    } as unknown as Host);

    const response = await handler.handleTracePath({
        path: '/repo', sourceSymbolId: 'source-id', targetSymbolId: 'target-id',
        relationshipKinds: ['CALLS'], maxDepth: 3, maxVisitedNodes: 100, maxTraversedEdges: 500,
    });
    const payload = JSON.parse(response.content[0]!.text);
    assert.equal(payload.status, 'ok');
    assert.deepEqual(payload.freshnessDecision, freshnessDecision);
    assert.deepEqual(payload.warnings, ['SOURCE_CHANGES_PENDING']);
    assert.equal(payload.found, false);
    assert.match(payload.message, /find_references/);
});

test('trace_path does not read navigation when the Publication lease is not admitted', async () => {
    let read = false;
    let released = false;
    const lease = {
        id: 'publication-1',
        publication: { id: 'publication-1', canonicalRoot: '/repo' },
        release: () => { released = true; },
    } as PublicationLease;
    const handler = new NavigationHandlers({
        prepareNavigationRead: async () => ({
            state: 'ready', root: { path: '/repo', info: { status: 'indexed' } },
            publication: { id: 'publication-1' }, navigationStatus: 'valid',
        }) as Awaited<ReturnType<Host['prepareNavigationRead']>>,
        acquirePublicationLease: () => lease,
        isPublicationAdmitted: async () => false,
        tracePath: async () => { read = true; throw new Error('must not read'); },
        stringifyToolJson: JSON.stringify,
    } as unknown as Host);
    const response = await handler.handleTracePath({
        path: '/repo', sourceSymbolId: 'a', targetSymbolId: 'b',
        relationshipKinds: ['CALLS'], maxDepth: 3, maxVisitedNodes: 100, maxTraversedEdges: 500,
    });
    assert.equal(JSON.parse(response.content[0]!.text).status, 'not_ready');
    assert.match(JSON.parse(response.content[0]!.text).message, /read_file/);
    assert.equal(read, false);
    assert.equal(released, true);
});

test('trace_path rejects a lease that differs from the prepared Publication', async () => {
    let read = false;
    let released = false;
    const lease = {
        id: 'other-publication',
        publication: { id: 'other-publication', canonicalRoot: '/repo' },
        release: () => { released = true; },
    } as PublicationLease;
    const handler = new NavigationHandlers({
        prepareNavigationRead: async () => ({
            state: 'ready', root: { path: '/repo', info: { status: 'indexed' } },
            publication: { id: 'prepared-publication' }, navigationStatus: 'valid',
        }) as Awaited<ReturnType<Host['prepareNavigationRead']>>,
        acquirePublicationLease: () => lease,
        isPublicationAdmitted: async () => true,
        getPublicationNavigationAddress: () => { read = true; throw new Error('must not read'); },
        stringifyToolJson: JSON.stringify,
    } as unknown as Host);
    const response = await handler.handleTracePath({
        path: '/repo', sourceSymbolId: 'a', targetSymbolId: 'b',
        relationshipKinds: ['CALLS'], maxDepth: 3, maxVisitedNodes: 100, maxTraversedEdges: 500,
    });
    assert.equal(JSON.parse(response.content[0]!.text).status, 'not_ready');
    assert.equal(read, false);
    assert.equal(released, true);
});

test('trace_path forwards additive recursion and possibleOverrides diagnostics when present', async () => {
    const lease = {
        id: 'leased-publication',
        publication: { id: 'leased-publication', canonicalRoot: '/repo' },
        release: () => {},
    } as PublicationLease;
    const diagnostics = {
        recursion: {
            state: 'confirmed' as const,
            sourceSelfRecursive: true,
            targetSelfRecursive: false,
            cycleObserved: false,
        },
        possibleOverrides: {
            status: 'unavailable' as const,
            reason: 'no_override_evidence' as const,
            targets: [] as [],
        },
    };
    const handler = new NavigationHandlers({
        prepareNavigationRead: async () => ({
            state: 'ready',
            root: { path: '/repo', info: { status: 'indexed' } },
            publication: { id: 'leased-publication' },
            navigationStatus: 'valid',
        }) as Awaited<ReturnType<Host['prepareNavigationRead']>>,
        acquirePublicationLease: () => lease,
        isPublicationAdmitted: async () => true,
        getPublicationNavigationAddress: () => ({ publicationId: lease.id, navigationRoot: '/snap/navigation' }),
        tracePath: async () => ({
            status: 'ok',
            path: null,
            coverage: { visitedNodes: 1, traversedEdges: 0, truncated: false, truncatedBy: [] },
            diagnostics,
            warnings: [],
        }),
        stringifyToolJson: JSON.stringify,
    } as unknown as Host);

    const response = await handler.handleTracePath({
        path: '/repo', sourceSymbolId: 'a', targetSymbolId: 'b',
        relationshipKinds: ['CALLS'], maxDepth: 3, maxVisitedNodes: 100, maxTraversedEdges: 500,
    });
    const payload = JSON.parse(response.content[0]!.text);
    assert.equal(payload.status, 'ok');
    assert.deepEqual(payload.diagnostics, diagnostics);
});

test('trace_path uses the runtime navigation store for the admitted publication', async t => {
    const store = new JsonNavigationStore({ persistentSnapshots: true });
    const manifest = t.mock.method(store, 'getManifest', async () => ({
        status: 'missing' as const, rootPath: '/repo', reason: 'fixture',
    }));
    const lease = { id: 'pub', publication: { canonicalRoot: '/repo' }, release() {} };
    const context = {
        acquirePublicationRead: () => lease,
        isPublicationReadAdmitted: async () => true,
        getPublicationNavigationAddress: () => ({ publicationId: 'pub', navigationRoot: '/snap/pub/navigation' }),
    };
    t.mock.method(ToolHandlers.prototype as unknown as Pick<Host, 'prepareNavigationRead'>,
        'prepareNavigationRead', async () => ({
            state: 'ready', root: { path: '/repo', info: { status: 'indexed' } }, publication: { id: lease.id }, navigationStatus: 'valid',
        } as Awaited<ReturnType<Host['prepareNavigationRead']>>));
    const handlers = new ToolHandlers(context as never, {} as never, {} as never, {} as never,
        {} as never, undefined, undefined, undefined, store);
    const response = await handlers.handleTracePath({
        path: '/repo', sourceSymbolId: 'a', targetSymbolId: 'b', relationshipKinds: ['CALLS'],
        maxDepth: 3, maxVisitedNodes: 100, maxTraversedEdges: 500,
    });
    assert.equal(manifest.mock.callCount(), 1);
    assert.deepEqual(manifest.mock.calls[0]!.arguments[0], {
        normalizedRootPath: '/repo', publicationId: 'pub', navigationRoot: '/snap/pub/navigation',
    });
    assert.equal(JSON.parse(response.content[0]!.text).reason, 'missing_navigation');
});

test("trace endpoint labels resolve within one admitted registry and never escape scope", async () => {
    const lease={id:"p",publication:{canonicalRoot:"/repo"},release(){}};
    const symbols=["one","two"].map(name=>({name,label:name,kind:"function",language:"typescript",file:"src/a.ts",symbolInstanceId:"id-"+name,span:{startLine:1,endLine:2}}));
    const handler=new NavigationHandlers({
        stringifyToolJson:JSON.stringify,
        prepareNavigationRead:async()=>({state:"ready",root:{path:"/repo"},publication:lease}),
        acquirePublicationLease:()=>lease,isPublicationAdmitted:async()=>true,
        getPublicationNavigationAddress:()=>({publicationId:"p",navigationRoot:"/nav"}),
        getPublicationNavigationStatus:async()=>"valid",
        loadPreparedNavigationManifest:async()=>({status:"ok",registry:{symbolsByFile:new Map([["src/a.ts",symbols]])}}),
        tracePath:async(input:TraceRelationshipPathInput)=>{
            assert.equal(input.sourceSymbolId,"id-one");
            assert.equal(input.targetSymbolId,"id-two");
            return {status:"ok",path:null,coverage:{},warnings:[]};
        }
    } as unknown as Host);
    const args={path:"/repo/src",sourceSymbolRef:{file:"src/a.ts",symbolLabel:"one"},targetSymbolRef:{file:"src/a.ts",symbolLabel:"two"}};
    const run=async (params:typeof args)=>JSON.parse((await handler.handleTracePath(params)).content[0].text);
    assert.equal((await run(args)).sourceSymbolId,"id-one");
    assert.equal((await run({...args,path:"/repo/other"})).reason,"symbol_outside_scope");
});
