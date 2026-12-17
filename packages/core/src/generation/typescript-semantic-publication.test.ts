import test from 'node:test';
import assert from 'node:assert/strict';
import * as ts from '../semantic/typescript-api';
import { Worker } from 'node:worker_threads';
import { LazyTypeScriptSemanticProjectAnalyzer } from '../relationships/lazy-typescript-semantic-analyzer';
import { TypeScriptSemanticProjectAnalyzer } from '../relationships/typescript-semantic-analyzer';
import type { ResolutionProjectAnalyzer } from '../relationships/resolution';
import {
    callTargets,
    createFixture,
    readNavigation,
    tsconfig,
} from './typescript-semantic-publication.test.helpers';

for (const failure of ['project throw', 'worker death'] as const) {
    test(`an isolated TypeScript ${failure} publishes degraded coverage after worker cleanup`, { timeout: 60_000 }, async () => {
        const analyzer = new LazyTypeScriptSemanticProjectAnalyzer();
        const original = Worker.prototype.postMessage;
        const jobs: Worker[] = [];
        Worker.prototype.postMessage = function (message, ...args) {
            if (message.method === 'analyze' && message.input?.language === 'typescript') {
                jobs.push(this);
                if (failure === 'worker death') void this.terminate();
                else {
                    // Inject the response a throwing project job sends, at the
                    // real worker request boundary; cleanup must still await exit.
                    this.emit('message', { id: message.id, ok: false, error: 'injected project job throw' });
                }
                return;
            }
            return original.call(this, message, ...args);
        };
        const fixture = await createFixture({
            'tsconfig.json': tsconfig(),
            'src/run.ts': 'export function target() { return 1; }\nexport function run() { return target(); }\n',
            'helper.py': 'def helper():\n    return 1\n\ndef run():\n    return helper()\n',
        }, analyzer);
        try {
            const result = await fixture.context.indexCodebase(fixture.root);
            assert.equal(result.status, 'completed');
            assert.equal(result.publication.status, 'activated');
            const state = await readNavigation(fixture.context, fixture.root);
            const coverage = state.relationships.manifest.providerCoverage.find((entry) => entry.providerId === 'satori-typescript-compiler');
            assert.ok(coverage);
            assert.equal(coverage.status, 'unavailable');
            assert.equal(coverage.failureReason, 'provider_failure');
            assert.match(coverage.failureMessage ?? '', failure === 'worker death' ? /TypeScript resolution worker exited/ : /injected project job throw/);
            assert.equal(coverage.sourceFileCount, 1);
            assert.equal(coverage.analyzedSourceFileCount, 0);
            assert.ok(state.registry.symbols.some((symbol) => symbol.name === 'target'));
            const calls = callTargets(state.relationships.records, state.registry.symbolsByInstanceId);
            assert.ok(calls.some(({ source, target }) => source.file === 'helper.py' && target.file === 'helper.py'), 'other-language call evidence must remain published');
            assert.ok(!calls.some(({ source }) => source.file === 'src/run.ts'));
            assert.ok(jobs.length > 0);
            assert.ok(jobs.every((worker) => worker.threadId === -1));
            const inner = await (analyzer as unknown as {
                analyzerPromise: Promise<{ shards: { worker?: Worker }[]; activeJobs: Set<unknown> }>;
            }).analyzerPromise;
            assert.equal(inner.activeJobs.size, 0);
            assert.ok(inner.shards.every((shard) => shard.worker === undefined), 'coverage recovery must not restart a worker');
        } finally {
            Worker.prototype.postMessage = original;
            await fixture.close();
        }
    });
}

test('cancelling an isolated TypeScript project job drains indexing without publication', { timeout: 60_000 }, async () => {
    const analyzer = new LazyTypeScriptSemanticProjectAnalyzer();
    const original = Worker.prototype.postMessage;
    let started!: (worker: Worker) => void;
    const jobStarted = new Promise<Worker>((resolve) => { started = resolve; });
    Worker.prototype.postMessage = function (message, ...args) {
        if (message.method === 'analyze' && message.input?.language === 'typescript') {
            started(this);
            return;
        }
        return original.call(this, message, ...args);
    };
    const fixture = await createFixture({
        'tsconfig.json': tsconfig(),
        'src/run.ts': 'export function run() { return 1; }\n',
    }, analyzer);
    try {
        const rejection = assert.rejects(fixture.context.indexCodebase(fixture.root), /disposed/);
        const worker = await jobStarted;
        await analyzer.dispose();
        await rejection;
        assert.equal(worker.threadId, -1);
        assert.equal(fixture.context.getCurrentPublication(fixture.root) ?? null, null);
    } finally {
        Worker.prototype.postMessage = original;
        await fixture.close();
    }
});

test('late TypeScript resolution failure preserves a searchable Publication with unavailable call-graph coverage', async () => {
    const failingAnalyzer: ResolutionProjectAnalyzer = {
        supportsLanguage: (language) => language === 'typescript',
        getProviderMetadata: () => ({
            providerId: 'satori-typescript-compiler',
            providerVersion: 'ts-compiler-v7',
        }),
        analyze: async () => {
            throw new Error('fixture compiler crashed after vector finalization');
        },
    };
    const fixture = await createFixture({
        'tsconfig.json': tsconfig(),
        'src/run.ts': `
export function target(): string { return 'ok'; }
export function run(): string { return target(); }
`,
    }, failingAnalyzer);

    try {
        const result = await fixture.context.indexCodebase(fixture.root);
        assert.equal(result.status, 'completed');
        assert.equal(result.publication.status, 'activated');

        const state = await readNavigation(fixture.context, fixture.root);
        assert.equal(state.current.publication.status, 'complete');
        assert.equal(
            state.relationships.records.some((record) => record.type === 'CALLS'),
            false,
        );
        const coverage = state.relationships.manifest.providerCoverage.find(
            (entry) => entry.providerId === 'satori-typescript-compiler',
        );
        assert.ok(coverage);
        assert.equal(coverage.status, 'unavailable');
        assert.equal(coverage.failureReason, 'provider_failure');
        assert.match(coverage.failureMessage ?? '', /fixture compiler crashed/);
        assert.equal(coverage.sourceFileCount, 1);
        assert.equal(coverage.analyzedSourceFileCount, 0);
    } finally {
        await fixture.close();
    }
});

test('TypeScript semantic resource limits degrade call-graph coverage without failing searchable publication', async () => {
    const analyzer = new TypeScriptSemanticProjectAnalyzer(1, {
        maxFileBytes: 128,
        maxProjectBytes: 256,
    });
    const fixture = await createFixture({
        'tsconfig.json': tsconfig(),
        'src/oversized.ts': `
export function target(): string { return 'ok'; }
export function run(): string {
    const padding = '${'x'.repeat(256)}';
    return padding ? target() : '';
}
`,
    }, analyzer);

    try {
        const result = await fixture.context.indexCodebase(fixture.root);
        assert.equal(result.status, 'completed');
        assert.equal(result.publication.status, 'activated');

        const state = await readNavigation(fixture.context, fixture.root);
        const coverage = state.relationships.manifest.providerCoverage.find(
            (entry) => entry.providerId === 'satori-typescript-compiler',
        );
        assert.ok(coverage);
        assert.equal(coverage.status, 'unavailable');
        assert.equal(coverage.failureReason, 'resource_limit');
        assert.match(coverage.failureMessage ?? '', /per-file budget/);
        assert.equal(coverage.analyzedSourceFileCount, 0);
        assert.equal(
            state.relationships.records.some((record) => record.type === 'CALLS'),
            false,
        );
    } finally {
        await fixture.close();
        await analyzer.dispose();
    }
});

test('oversized JSON refuses semantic claims while preserving searchable publication', async () => {
    const analyzer = new TypeScriptSemanticProjectAnalyzer(1, { maxFileBytes: 512, maxProjectBytes: 1024 });
    const fixture = await createFixture({
        'tsconfig.json': tsconfig({ resolveJsonModule: true, noLib: true, types: [] }),
        'src/data.json': JSON.stringify({ value: 'x'.repeat(2 * 1024 * 1024) }),
        'src/main.ts': "import data from './data.json'; export function target() { return data.value; } export function run() { return target(); }",
    }, analyzer);
    try {
        const result = await fixture.context.indexCodebase(fixture.root);
        assert.equal(result.status, 'completed');
        assert.equal(result.publication.status, 'activated');
        const state = await readNavigation(fixture.context, fixture.root);
        const coverage = state.relationships.manifest.providerCoverage.find(entry => entry.providerId === 'satori-typescript-compiler');
        assert.ok(coverage);
        assert.equal(coverage.status, 'unavailable');
        assert.equal(coverage.failureReason, 'resource_limit');
        assert.match(coverage.failureMessage ?? '', /data\.json.*native-read budget/);
        assert.equal(coverage.analyzedSourceFileCount, 0);
        assert.equal(state.relationships.records.some(record => record.type === 'CALLS'), false);
        assert.ok(state.registry.symbols.some(symbol => symbol.name === 'target'));
    } finally {
        await fixture.close();
        await analyzer.dispose();
    }
});

test('TypeScript semantic project byte limits degrade call-graph coverage without failing searchable publication', async () => {
    const analyzer = new TypeScriptSemanticProjectAnalyzer(1, {
        maxFileBytes: 512,
        maxProjectBytes: 300,
    });
    const fixture = await createFixture({
        'tsconfig.json': tsconfig(),
        'src/one.ts': `
export const one = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
`,
        'src/two.ts': `
export const two = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
`,
    }, analyzer);

    try {
        const result = await fixture.context.indexCodebase(fixture.root);
        assert.equal(result.status, 'completed');
        assert.equal(result.publication.status, 'activated');

        const state = await readNavigation(fixture.context, fixture.root);
        const coverage = state.relationships.manifest.providerCoverage.find(
            (entry) => entry.providerId === 'satori-typescript-compiler',
        );
        assert.ok(coverage);
        assert.equal(coverage.status, 'unavailable');
        assert.equal(coverage.failureReason, 'resource_limit');
        assert.match(coverage.failureMessage ?? '', /project budget/);
        assert.equal(coverage.sourceFileCount, 2);
        assert.equal(coverage.analyzedSourceFileCount, 0);
    } finally {
        await fixture.close();
        await analyzer.dispose();
    }
});

test('production indexing publishes proof-backed TypeScript CALLS and abstains on open-world interface dispatch', async () => {
    const fixture = await createFixture({
        'tsconfig.json': tsconfig(),
        'src/cases.ts': `
export class Worker {
    request(): string { return 'worker'; }
}
export class Decoy {
    request(count: number): string { return String(count); }
}
export class FieldService {
    worker: Worker = new Worker();
    run(): string { return this.worker.request(); }
}
export class ParamService {
    constructor(public worker: Worker) {}
    run(): string { return this.worker.request(); }
}
export class AssignedService {
    worker: Worker;
    constructor(worker: Worker) { this.worker = worker; }
    run(): string { return this.worker.request(); }
}
const baseWorker = new Worker();
const aliasWorker = baseWorker;
export function aliasCall(): string { return aliasWorker.request(); }

export interface WorkerLike {
    request(): string;
}
export function interfaceCall(worker: WorkerLike): string {
    return worker.request();
}
`,
    });
    try {
        await fixture.context.indexCodebase(fixture.root);
        const state = await readNavigation(fixture.context, fixture.root);
        const calls = callTargets(state.relationships.records, state.registry.symbolsByInstanceId);
        const workerCalls = calls.filter(({ target }) => target.qualifiedName === 'Worker.request');
        assert.deepEqual(
            workerCalls.map(({ source }) => source.qualifiedName).sort(),
            ['AssignedService.run', 'FieldService.run', 'ParamService.run', 'aliasCall'],
        );
        assert.equal(calls.some(({ target }) => target.qualifiedName === 'Decoy.request'), false);
        assert.equal(calls.some(({ source }) => source.qualifiedName === 'interfaceCall'), false);
        for (const { record } of workerCalls) {
            assert.equal(record.resolutionAuthority === 'direct_binding' || record.resolutionAuthority === 'origin_flow', true);
        }

        const claims = state.relationships.analysisByFile.get('src/cases.ts')?.resolutionClaims ?? [];
        assert.equal(claims.some((claim) => claim.providerId === 'satori-typescript-compiler'), true);
        assert.equal(
            claims.some((claim) => claim.environmentConfigId.startsWith(`typescript:${ts.version}:configured:`)),
            true,
        );
        const interfaceClaim = claims.find((claim) => (
            claim.callSpan
            && claim.decision !== 'resolved'
            && claim.proofSteps.some((step) => step.subject === 'worker.request')
        ));
        assert.ok(interfaceClaim);

        const checkpoint = fixture.context.getPublicationSourceCheckpoint(state.current);
        assert.ok(checkpoint);
        assert.equal(checkpoint.fileHashes.some(([file]) => file === 'tsconfig.json'), true);
        assert.equal(state.registry.manifest.files.some((file) => file.path === 'tsconfig.json'), false);
    } finally {
        await fixture.close();
    }
});

test('production indexing resolves same-class TypeScript this-member calls', async () => {
    const fixture = await createFixture({
        'tsconfig.json': tsconfig(),
        'src/client.ts': `
export class Client {
    request(): void {
        this.cancelDecision();
        this.pump();
    }

    private cancelDecision(): void {}
    private pump(): void {}
}
`,
    });
    try {
        await fixture.context.indexCodebase(fixture.root);
        const state = await readNavigation(fixture.context, fixture.root);
        const claims = state.relationships.analysisByFile.get('src/client.ts')?.resolutionClaims ?? [];
        const byCallee = new Map(claims.map((claim) => [claim.observation.calleeText, claim]));

        for (const calleeText of ['this.cancelDecision', 'this.pump']) {
            const claim = byCallee.get(calleeText);
            assert.ok(claim, calleeText);
            assert.equal(claim.decision, 'resolved', calleeText);
            assert.equal(claim.relationshipType, 'CALLS', calleeText);
            assert.equal(claim.resolutionAuthority, 'direct_binding', calleeText);
        }
    } finally {
        await fixture.close();
    }
});

for (const registration of [
    { name: 'named registration callback', expression: 'scenario', owner: 'scenario() callback' },
    { name: 'anonymous callback without a stable registration', expression: '(choose ? scenario : otherScenario)', owner: undefined },
]) {
test(`production indexing preserves exact TypeScript targets for ${registration.name}`, async () => {
    const fixture = await createFixture({
        'tsconfig.json': tsconfig(),
        'src/worker.ts': `
export class Worker {
    request(): string { return 'worker'; }
}
`,
        'src/cases.test.ts': `
import { Worker } from './worker';

declare function scenario(callback: () => void): void;
declare function otherScenario(callback: () => void): void;
declare const choose: boolean;

${registration.expression}(() => {
    const client = new Worker();
    client.request();
});
`,
    });
    try {
        await fixture.context.indexCodebase(fixture.root);
        const state = await readNavigation(fixture.context, fixture.root);
        const claims = state.relationships.analysisByFile.get('src/cases.test.ts')?.resolutionClaims ?? [];
        const requestClaim = claims.find((claim) => claim.observation.calleeText === 'client.request');

        assert.ok(requestClaim);
        assert.equal(requestClaim.decision, 'resolved');
        assert.equal(requestClaim.relationshipType, registration.owner ? 'CALLS' : 'REFERENCES');
        assert.equal(requestClaim.resolutionAuthority, 'direct_binding');
        if (registration.owner) {
            const caller = state.registry.symbolsByInstanceId.get(requestClaim.sourceInstanceId!);
            assert.equal(caller?.qualifiedName, registration.owner);
            assert.equal(caller?.kind, 'function');
            assert.equal(caller?.span.startLine, 8);
            assert.equal(caller?.span.endLine, 11);
        } else {
            assert.equal(requestClaim.sourceInstanceId, undefined);
        }
        assert.equal(requestClaim.targetSymbol, 'Worker.request');
        assert.equal(typeof requestClaim.targetInstanceId, 'string');

        const calls = callTargets(state.relationships.records, state.registry.symbolsByInstanceId);
        assert.equal(
            calls.some(({ target, record }) => (
                target.qualifiedName === 'Worker.request'
                && record.file === 'src/cases.test.ts'
            )),
            Boolean(registration.owner),
        );
    } finally {
        await fixture.close();
    }
});
}
