import assert from 'node:assert/strict';
import test from 'node:test';

import { analyzeWithOxc } from '../language-analysis/oxc-adapter';
import type { SemanticProjectInput } from './contracts';
import * as ts from './typescript-api';
import {
    analyzeTypeScriptProgram,
    analyzeTypeScriptProject,
    type TypeScriptCallEvidence,
} from './typescript-compiler-provider';

const workersSource = `
export class WorkerA {
    private readonly workerKind = 'a';
    request(): string { return 'a'; }
}

export class WorkerB {
    private readonly workerKind = 'b';
    request(): string { return 'b'; }
}

export class StructuralA {
    request(): string { return 'structural-a'; }
    structuralOnly(): void {}
}

export class StructuralB {
    request(): string { return 'structural-b'; }
    structuralOnly(): void {}
}

export interface WorkerLike {
    request(): string;
}

export class OverloadedWorker {
    run(value: string): string;
    run(value: number): string;
    run(value: string | number): string { return String(value); }
}

export class BaseWorker {
    inherited(): string { return 'base'; }
}

export class DerivedWorker extends BaseWorker {}

export function directCall(): string {
    return 'direct';
}

export function overloaded(value: string): string;
export function overloaded(value: number): string;
export function overloaded(value: string | number): string {
    return String(value);
}

export function makeWorker(): WorkerA {
    return new WorkerA();
}

export function identity<T>(value: T): T {
    return value;
}

export function genericReceiver<T extends WorkerLike>(worker: T): string {
    return worker.request();
}
`;

const consumerSource = `
import {
    BaseWorker,
    DerivedWorker,
    OverloadedWorker,
    StructuralA,
    StructuralB,
    WorkerA,
    WorkerB,
    type WorkerLike,
    directCall,
    identity,
    makeWorker,
    overloaded,
} from './workers';

export class Consumer {
    private typedField: WorkerA;
    private assignedField;
    private structuralField: StructuralA;
    private readonly structuralReadonly: StructuralA = new StructuralB();

    constructor(
        private parameterProperty: WorkerA,
        worker: WorkerA,
    ) {
        this.typedField = worker;
        this.assignedField = worker;
        this.structuralField = new StructuralB();
    }

    run(local: WorkerA, iface: WorkerLike, maybe: WorkerA | undefined, chooseA: boolean): void {
        directCall();
        local.request();
        const typedLocal: WorkerA = local;
        typedLocal.request();
        new WorkerB().request();
        this.typedField.request();
        this.parameterProperty.request();
        this.assignedField.request();

        const alias = this.typedField;
        alias.request();

        const structuralAlias = this.structuralReadonly;
        const structuralAliasChain = structuralAlias;
        structuralAliasChain.request();

        maybe?.request();

        new DerivedWorker().inherited();

        iface.request();

        const concreteInterface: WorkerLike = new WorkerA();
        concreteInterface.request();

        overloaded('x');
        new OverloadedWorker().run('x');

        makeWorker().request();
        identity(new WorkerA()).request();

        const nested = { worker: this.typedField };
        nested.worker.request();

        let reassigned: WorkerA | WorkerB = this.typedField;
        reassigned = new WorkerB();
        reassigned.request();

        let conflicted: WorkerA | WorkerB;
        if (chooseA) {
            conflicted = new WorkerA();
        } else {
            conflicted = new WorkerB();
        }
        conflicted.request();

        const structurallyInitialized: StructuralA = new StructuralB();
        structurallyInitialized.request();

        let structurallyReassigned: StructuralA = new StructuralA();
        structurallyReassigned = new StructuralB();
        structurallyReassigned.request();

        let structurallyConflicted: StructuralA;
        if (chooseA) {
            structurallyConflicted = new StructuralA();
        } else {
            structurallyConflicted = new StructuralB();
        }
        structurallyConflicted.request();

        let loopReassigned: StructuralA = new StructuralA();
        for (const ignored of [1]) {
            void ignored;
            loopReassigned = new StructuralB();
        }
        loopReassigned.request();

        let closureReassigned: StructuralA = new StructuralA();
        const mutateClosure = () => {
            closureReassigned = new StructuralB();
        };
        mutateClosure();
        closureReassigned.request();

        const structuralBox: { worker: StructuralA } = { worker: new StructuralB() };
        const { worker: destructuredStructural } = structuralBox;
        destructuredStructural.request();

        let nestedScopeReassigned: StructuralA = new StructuralA();
        {
            nestedScopeReassigned = new StructuralB();
        }
        nestedScopeReassigned.request();

        this.structuralField.request();
        this.structuralReadonly.request();

        const dynamic: any = this.typedField;
        dynamic.request();

        const key = 'request';
        this.typedField[key]();
    }
}
`;

function project(): SemanticProjectInput {
    return {
        language: 'typescript',
        sourceFiles: [
            { path: 'src/workers.ts', source: workersSource, sourceHash: 'workers' },
            { path: 'src/consumer.ts', source: consumerSource, sourceHash: 'consumer' },
        ],
        auxiliaryFiles: [],
    };
}

function callsByCallee(evidence: ReturnType<typeof analyzeTypeScriptProject>): Map<string, TypeScriptCallEvidence[]> {
    const out = new Map<string, TypeScriptCallEvidence[]>();
    for (const call of evidence.occurrencesByFile.get('src/consumer.ts') ?? []) {
        const list = out.get(call.calleeName) ?? [];
        list.push(call);
        out.set(call.calleeName, list);
    }
    return out;
}

function resolvedTargets(calls: readonly TypeScriptCallEvidence[]): string[] {
    return calls
        .filter((call) => call.decision === 'resolved' && call.target)
        .map((call) => [
            call.target!.file,
            call.target!.ownerName ?? '',
            call.target!.name,
        ].join(':'));
}

test('TypeScript compiler provider resolves project semantic calls and abstains on dynamic dispatch', () => {
    const evidence = analyzeTypeScriptProject(project(), { collectDiagnostics: true });
    const calls = callsByCallee(evidence);

    assert.equal(evidence.diagnostics?.syntactic, 0);
    assert.equal(evidence.diagnostics?.semantic, 0);

    assert.deepEqual(resolvedTargets(calls.get('directCall') ?? []), [
        'src/workers.ts::directCall',
    ]);

    const requestCalls = calls.get('request') ?? [];
    const requestTargets = resolvedTargets(requestCalls);

    assert.ok(
        requestTargets.filter((target) => target === 'src/workers.ts:WorkerA:request').length >= 8,
        `expected WorkerA request bindings, got ${JSON.stringify(requestTargets)}`,
    );
    assert.ok(
        requestTargets.includes('src/workers.ts:WorkerB:request'),
        `expected the explicit WorkerB receiver to bind to WorkerB, got ${JSON.stringify(requestTargets)}`,
    );

    const reassigned = requestCalls.find((call) => call.calleeText === 'reassigned.request');
    assert.equal(reassigned?.decision, 'resolved');
    assert.equal(reassigned?.target?.ownerName, 'WorkerB');

    const interfaceCall = requestCalls.find((call) => call.calleeText === 'iface.request');
    assert.equal(interfaceCall?.decision, 'ambiguous');
    assert.equal(interfaceCall?.reason, 'multiple_executable_targets');

    const concreteInterface = requestCalls.find((call) => call.calleeText === 'concreteInterface.request');
    assert.equal(concreteInterface?.decision, 'resolved');
    assert.equal(concreteInterface?.target?.ownerName, 'WorkerA');

    const dynamicCall = requestCalls.find((call) => call.calleeText === 'dynamic.request');
    assert.equal(dynamicCall?.decision, 'unsupported');
    assert.equal(dynamicCall?.reason, 'dynamic_receiver');

    const computedCall = (evidence.occurrencesByFile.get('src/consumer.ts') ?? [])
        .find((call) => call.calleeText === 'this.typedField[key]');
    assert.equal(computedCall?.decision, 'unsupported');
    assert.equal(computedCall?.reason, 'dynamic_callee');

    const conflicted = requestCalls.find((call) => call.calleeText === 'conflicted.request');
    assert.equal(conflicted?.decision, 'ambiguous');
    assert.deepEqual(
        conflicted?.candidates?.map((target) => `${target.ownerName}.${target.name}`).sort(),
        ['WorkerA.request', 'WorkerB.request'],
    );

    const structurallyConflicted = requestCalls.find((call) => call.calleeText === 'structurallyConflicted.request');
    assert.equal(structurallyConflicted?.decision, 'ambiguous');
    assert.deepEqual(
        structurallyConflicted?.candidates?.map((target) => `${target.ownerName}.${target.name}`).sort(),
        ['StructuralA.request', 'StructuralB.request'],
    );

    const structurallyInitialized = requestCalls.find((call) => call.calleeText === 'structurallyInitialized.request');
    assert.equal(structurallyInitialized?.decision, 'resolved');
    assert.equal(structurallyInitialized?.target?.ownerName, 'StructuralB');

    const structurallyReassigned = requestCalls.find((call) => call.calleeText === 'structurallyReassigned.request');
    assert.equal(structurallyReassigned?.decision, 'ambiguous');
    assert.equal(structurallyReassigned?.target, undefined);
    assert.deepEqual(
        structurallyReassigned?.candidates?.map((target) => `${target.ownerName}.${target.name}`).sort(),
        ['StructuralA.request', 'StructuralB.request'],
    );

    const loopReassigned = requestCalls.find((call) => call.calleeText === 'loopReassigned.request');
    assert.equal(loopReassigned?.decision, 'ambiguous');
    assert.equal(loopReassigned?.target, undefined);
    assert.deepEqual(
        loopReassigned?.candidates?.map((target) => `${target.ownerName}.${target.name}`).sort(),
        ['StructuralA.request', 'StructuralB.request'],
    );

    for (const calleeText of [
        'closureReassigned.request',
        'destructuredStructural.request',
        'nestedScopeReassigned.request',
        'this.structuralField.request',
    ]) {
        const call = requestCalls.find((item) => item.calleeText === calleeText);
        assert.equal(call?.decision, 'ambiguous', calleeText);
        assert.equal(call?.target, undefined, calleeText);
        assert.deepEqual(
            call?.candidates?.map((target) => `${target.ownerName}.${target.name}`).sort(),
            ['StructuralA.request', 'StructuralB.request'],
            calleeText,
        );
    }

    const readonlyField = requestCalls.find((call) => call.calleeText === 'this.structuralReadonly.request');
    assert.equal(readonlyField?.decision, 'resolved');
    assert.equal(readonlyField?.target?.ownerName, 'StructuralB');

    const structuralAliasChain = requestCalls.find((call) => call.calleeText === 'structuralAliasChain.request');
    assert.equal(structuralAliasChain?.decision, 'resolved');
    assert.equal(structuralAliasChain?.target?.ownerName, 'StructuralB');

    const inherited = (calls.get('inherited') ?? []).find((call) => call.calleeText.endsWith('.inherited'));
    assert.equal(inherited?.decision, 'resolved');
    assert.equal(inherited?.target?.ownerName, 'BaseWorker');
    assert.equal(inherited?.target?.name, 'inherited');

    const overload = (calls.get('overloaded') ?? [])[0];
    assert.equal(overload?.decision, 'resolved');
    assert.equal(overload?.target?.name, 'overloaded');
    assert.equal(overload?.target?.file, 'src/workers.ts');

    const overloadedMethod = (calls.get('run') ?? [])[0];
    assert.equal(overloadedMethod?.decision, 'resolved');
    assert.equal(overloadedMethod?.target?.ownerName, 'OverloadedWorker');
    assert.equal(overloadedMethod?.target?.name, 'run');

    const genericReceiver = (evidence.occurrencesByFile.get('src/workers.ts') ?? [])
        .find((call) => call.calleeText === 'worker.request');
    assert.equal(genericReceiver?.decision, 'unresolved');
    assert.equal(genericReceiver?.reason, 'generic_receiver');
});

test('TypeScript compiler provider resolves private this members and excludes non-project APIs from repository targets', () => {
    const source = `
export class Client {
    request(): number {
        this.cancelDecision();
        this.pump();
        return Math.max(1, performance.now());
    }

    private cancelDecision(): void {}
    private pump(): void {}
}

export function coerce(): boolean {
    return Boolean(1);
}
`;
    const evidence = analyzeTypeScriptProject({
        language: 'typescript',
        sourceFiles: [{ path: 'src/client.ts', source, sourceHash: 'client' }],
        auxiliaryFiles: [],
    });
    const calls = evidence.occurrencesByFile.get('src/client.ts') ?? [];

    for (const calleeText of ['this.cancelDecision', 'this.pump']) {
        const call = calls.find((item) => item.calleeText === calleeText);
        assert.equal(call?.decision, 'resolved', calleeText);
        assert.equal(call?.target?.ownerName, 'Client', calleeText);
    }

    for (const calleeText of ['Math.max', 'performance.now', 'Boolean']) {
        const call = calls.find((item) => item.calleeText === calleeText);
        assert.equal(call?.decision, 'unsupported', calleeText);
        assert.equal(call?.target, undefined, calleeText);
    }
});

test('TypeScript compiler provider dispatches public this members through the class type', () => {
    const source = `
export class Recorder {
    record(): void {
        this.flush();
        this.render();
    }
    flush(): void {}
    render(): void {}
}

export class FancyRecorder extends Recorder {
    override render(): void {}
}
`;
    const evidence = analyzeTypeScriptProject({
        language: 'typescript',
        sourceFiles: [{ path: 'src/recorder.ts', source, sourceHash: 'recorder' }],
        auxiliaryFiles: [],
    });
    const calls = evidence.occurrencesByFile.get('src/recorder.ts') ?? [];

    const flush = calls.find((item) => item.calleeText === 'this.flush');
    assert.equal(flush?.decision, 'resolved');
    assert.equal(flush?.target?.ownerName, 'Recorder');

    const render = calls.find((item) => item.calleeText === 'this.render');
    assert.equal(render?.decision, 'ambiguous');
    assert.deepEqual(
        render?.candidates?.map((target) => target.ownerName).sort(),
        ['FancyRecorder', 'Recorder'],
    );
});

test('TypeScript target provenance spans match OXC symbol spans and reject same-name decoys', () => {
    const evidence = analyzeTypeScriptProject(project());
    const structural = analyzeWithOxc({
        content: workersSource,
        language: 'typescript',
        relativePath: 'src/workers.ts',
    });
    assert.equal(structural.complete, true);
    const structuralSymbols = structural.complete ? structural.symbols : [];
    const resolvedWorkerTargets = [...evidence.occurrencesByFile.values()]
        .flat()
        .filter((call) => call.decision === 'resolved' && call.target?.file === 'src/workers.ts')
        .map((call) => call.target!);
    for (const target of resolvedWorkerTargets) {
        assert.ok(structuralSymbols.some((symbol) => (
            symbol.name === target.name
            && symbol.span.startByte === target.span.startByte
            && symbol.span.endByte === target.span.endByte
        )), `missing exact OXC provenance match for ${target.ownerName ?? ''}.${target.name}`);
    }

    const requestCalls = callsByCallee(evidence).get('request') ?? [];

    const localCall = requestCalls.find((call) => call.calleeText === 'local.request');
    assert.equal(localCall?.decision, 'resolved');
    assert.equal(localCall?.target?.ownerName, 'WorkerA');

    const target = localCall?.target;
    assert.ok(target);
    const targetSource = workersSource.slice(target.span.startByte, target.span.endByte);
    assert.match(targetSource, /^request\(\): string \{ return 'a'; \}/);
    assert.doesNotMatch(targetSource, /return 'b'/);

    const workerBCall = requestCalls.find((call) => call.calleeText === 'new WorkerB().request');
    assert.equal(workerBCall?.decision, 'resolved');
    assert.equal(workerBCall?.target?.ownerName, 'WorkerB');
    const workerBTarget = workerBCall?.target;
    assert.ok(workerBTarget);
    const workerBSource = workersSource.slice(workerBTarget.span.startByte, workerBTarget.span.endByte);
    assert.match(workerBSource, /^request\(\): string \{ return 'b'; \}/);
    assert.doesNotMatch(workerBSource, /return 'a'/);
});

test('TypeScript compiler provider handles constructor inference, aliases, optional receivers, chains, and concrete generic inference', () => {
    const evidence = analyzeTypeScriptProject(project());
    const requestCalls = callsByCallee(evidence).get('request') ?? [];

    const expectedResolved = [
        'typedLocal.request',
        'this.typedField.request',
        'this.parameterProperty.request',
        'this.assignedField.request',
        'alias.request',
        'maybe?.request',
        'makeWorker().request',
        'identity(new WorkerA()).request',
        'nested.worker.request',
    ];

    for (const calleeText of expectedResolved) {
        const call = requestCalls.find((item) => item.calleeText === calleeText);
        assert.equal(call?.decision, 'resolved', calleeText);
        assert.equal(call?.target?.ownerName, 'WorkerA', calleeText);
    }
});

test('TypeScript receiver descriptions stay bounded for large external structural types', () => {
    const fields = Array.from({ length: 100 }, (_, index) => `field${index}: string;`).join('\n');
    const source = `declare const external: { run(): void; ${fields} };\nexternal.run();`;
    const evidence = analyzeTypeScriptProject({
        language: 'typescript',
        sourceFiles: [{ path: 'src/consumer.ts', source, sourceHash: 'consumer' }],
        auxiliaryFiles: [],
    }, {
        compilerOptions: { noErrorTruncation: true },
    });
    const call = evidence.occurrencesByFile.get('src/consumer.ts')?.[0];

    assert.equal(call?.calleeText, 'external.run');
    assert.equal(call?.receiverType, 'object');
});

test('TypeScript receiver descriptions keep inaccessible aliases instead of expanding them', () => {
    const fields = Array.from({ length: 80 }, (_, index) => `field${index}: string;`).join('\n');
    const matchers = `
export declare function expect<T>(value: T): Matchers<T>;
type Matchers<T> = {
    not: Matchers<T>;
    run(): void;
    ${fields}
};
`;
    const consumer = `
import { expect } from './matchers';
declare const external: { id: string };
expect(external).run();
`;
    const evidence = analyzeTypeScriptProject({
        language: 'typescript',
        sourceFiles: [
            { path: 'src/matchers.ts', source: matchers, sourceHash: 'matchers' },
            { path: 'src/alias-consumer.ts', source: consumer, sourceHash: 'alias-consumer' },
        ],
        auxiliaryFiles: [],
    }, {
        compilerOptions: { noErrorTruncation: true },
    });
    const call = evidence.occurrencesByFile.get('src/alias-consumer.ts')
        ?.find((item) => item.calleeText === 'expect(external).run');

    assert.equal(call?.receiverType, 'Matchers');
});

test('batched TS 7.1 IPC execution matches serial execution byte-for-byte', () => {
    const batched = analyzeTypeScriptProject(project(), {
        collectDiagnostics: true,
        executionMode: 'batched',
    });
    const serial = analyzeTypeScriptProject(project(), {
        collectDiagnostics: true,
        executionMode: 'serial',
    });

    assert.deepEqual(
        [...batched.occurrencesByFile.entries()],
        [...serial.occurrencesByFile.entries()],
    );
    assert.deepEqual(batched.diagnostics, serial.diagnostics);
});

test('batched dispatch matches serial when calls and classes exceed one request batch', () => {
    const classes = Array.from({ length: 600 }, (_, i) =>
        `class Worker${i} { run${i}(): void {} }`);
    const calls = Array.from({ length: 256 }, (_, i) =>
        `function call${i}(receiver: Worker${i}) { receiver.run${i}(); }`);
    const file = 'src/workers.ts';
    const input: SemanticProjectInput = {
        language: 'typescript',
        sourceFiles: [{ path: file, source: [...classes, ...calls].join('\n'), sourceHash: 'workers' }],
        auxiliaryFiles: [],
    };

    const batched = analyzeTypeScriptProject(input);
    const serial = analyzeTypeScriptProject(input, { executionMode: 'serial' });

    assert.equal(serial.occurrencesByFile.get(file)?.length, calls.length);
    assert.deepEqual(batched.occurrencesByFile, serial.occurrencesByFile);
});

test('batched dispatch preserves inherited, disjoint and shared class members across receiver branches', () => {
    const file = 'src/dispatch.ts';
    const source = `
        interface Service { first(): void; second(): void }
        abstract class Base { first() {} }
        class Left extends Base { second() {} }
        class Right { first() {} second() {} }
        class Unrelated { first() {} }
        function invoke(service: Service, maybe: Left | Right | undefined) {
            service.first();
            service.second();
            maybe?.['first']();
            service.toString();
        }
    `;
    const input: SemanticProjectInput = {
        language: 'typescript', sourceFiles: [{ path: file, source, sourceHash: 'dispatch' }], auxiliaryFiles: [],
    };
    const serial = analyzeTypeScriptProject(input, { executionMode: 'serial' });
    const batched = analyzeTypeScriptProject(input);
    const calls = batched.occurrencesByFile.get(file)!;
    assert.deepEqual(calls[0].candidates?.map(target => target.ownerName).sort(), ['Base', 'Right']);
    assert.deepEqual(calls[1].candidates?.map(target => target.ownerName).sort(), ['Left', 'Right']);
    assert.deepEqual(batched.occurrencesByFile, serial.occurrencesByFile);
});

test('primitive arguments do not hide an uncertain argument in an overloaded call', () => {
    const file = 'src/overload.ts';
    const source = `
        function choose(key: string, value: number, flag: boolean): number;
        function choose(key: string, value: string, flag: boolean): string;
        function choose(key: string, value: number | string, flag: boolean) { return value; }
        choose('key', 1, true);
        choose('key', 1 as any, false);
    `;
    const evidence = analyzeTypeScriptProject({
        language: 'typescript', sourceFiles: [{ path: file, source, sourceHash: 'overload' }], auxiliaryFiles: [],
    });
    const [concrete, uncertain] = evidence.occurrencesByFile.get(file)!;
    assert.equal(concrete.decision, 'resolved');
    assert.equal(uncertain.reason, 'multiple_overload_candidates');
});

test('call batches keep symbols and argument types attached to their original nodes across pages', () => {
    const file = 'src/batches.ts';
    // Put the missing symbol last in a 1024-call chunk, then cross the type page inside pick.
    const prefix = 1023;
    const source = `
        import { run as alias, Worker } from './worker';
        function pick(...args: number[]): number;
        function pick(...args: string[]): string;
        function pick(...args: (string | number)[]) { return args[0]; }
        function invoke(value: number, worker: Worker, dynamic: any, key: string) {
            ${'alias();'.repeat(prefix)}
            missing();
            worker.run();
            dynamic[key](value);
            pick(${'value, '.repeat(1024)}value as any);
            pick(value);
            alias();
        }
    `;
    const input: SemanticProjectInput = {
        language: 'typescript',
        sourceFiles: [
            { path: file, source, sourceHash: 'batches' },
            {
                path: 'src/worker.ts', sourceHash: 'worker',
                source: 'export function run() {} export class Worker { run() { this.stop(); } stop() {} }',
            },
        ],
        auxiliaryFiles: [],
    };
    const serial = analyzeTypeScriptProject(input, { executionMode: 'serial', collectDiagnostics: true });
    const batched = analyzeTypeScriptProject(input, { collectDiagnostics: true });
    const [missing, member, dynamic, uncertain, concrete, alias] = batched.occurrencesByFile.get(file)!.slice(prefix);
    assert.equal(missing.decision, 'unsupported');
    assert.equal(missing.reason, 'missing_symbol');
    assert.equal(member.target?.ownerName, 'Worker');
    assert.equal(dynamic.reason, 'dynamic_callee');
    assert.equal(uncertain.reason, 'multiple_overload_candidates');
    assert.equal(concrete.decision, 'resolved');
    assert.equal(alias.target?.name, 'run');
    assert.deepEqual(batched.occurrencesByFile, serial.occurrencesByFile);
    assert.deepEqual(batched.diagnostics, serial.diagnostics);
});

test('direct calls preserve signature-only targets across assignments and constructor proofs', () => {
    const file = 'src/direct.ts';
    const source = `
        function first(value: number) { return value; }
        function second(value: string) { return value; }
        declare const uncertain: any;
        first(uncertain);
        let fn: typeof first | typeof second = first;
        fn(1);
        fn = second;
        fn('two');
        function apply<T extends typeof first>(callback: T) { callback(1); }
        class Job { constructor(value: number) {} }
        new Job(1);
        declare const optional: typeof first | undefined;
        optional?.(1);
        String(uncertain);
        new String(uncertain);
        const arrow = (value: string) => value;
        arrow('a');
        declare const typed: (value: string) => string;
        typed('b');
        interface Callable { (arg: number): void; new (arg: number): Job }
        declare const factory: Callable;
        factory(1);
        new factory(1);
    `;
    const input: SemanticProjectInput = {
        language: 'typescript', sourceFiles: [{ path: file, source, sourceHash: 'direct' }], auxiliaryFiles: [],
    };
    const serial = analyzeTypeScriptProject(input, { executionMode: 'serial', collectDiagnostics: true });
    const batched = analyzeTypeScriptProject(input, { collectDiagnostics: true });
    const calls = batched.occurrencesByFile.get(file)!;
    assert.deepEqual(calls.slice(0, 6).map(call => call.target?.name),
        ['first', 'first', 'second', 'first', 'constructor', 'first']);
    assert.equal(calls[4].bindingProofs?.[0].kind, 'constructor_origin');
    assert.deepEqual(batched.occurrencesByFile, serial.occurrencesByFile);
    assert.deepEqual(batched.diagnostics, serial.diagnostics);
});

test('member dispatch shares checker answers without sharing call-site evidence across batches', () => {
    const file = 'src/members.ts';
    const source = `
        interface Service { run(): void; stop(): void }
        class First {
            private first = true;
            run() {}
            stop() {}
        }
        class Second {
            private second = true;
            run() {}
            stop() {}
        }
        class Owner {
            private readonly left: Service = new First();
            private readonly right: Service = new Second();
            private notify() {}
            use() { this.left.run(); this.right.run(); this.notify(); this['notify'](); }
        }
        function use(service: Service, first: First, maybe: First | undefined) {
            service.run();
            first.run();
            maybe?.run();
            first.missing();
            ${'service.stop();'.repeat(1024)}
            first.stop();
            service.run();
            maybe.run();
            maybe?.run();
            first.missing();
            const left: Service = new First();
            const right: Service = new Second();
            left.run();
            right.run();
        }
    `;
    const input: SemanticProjectInput = {
        language: 'typescript', sourceFiles: [{ path: file, source, sourceHash: 'members' }], auxiliaryFiles: [],
    };
    const serial = analyzeTypeScriptProject(input, { executionMode: 'serial', collectDiagnostics: true });
    const batched = analyzeTypeScriptProject(input, { collectDiagnostics: true });
    const calls = batched.occurrencesByFile.get(file)!;
    const runs = calls.filter(call => call.calleeText === 'service.run');
    assert.equal(runs.length, 2);
    assert.deepEqual(runs[1].candidates?.map(target => target.ownerName).sort(), ['First', 'Second']);
    assert.deepEqual(calls.slice(-2).map(call => call.target?.ownerName), ['First', 'Second']);
    // Compare rows separately so a repeated error has a bounded failure diff.
    assert.deepEqual([...batched.occurrencesByFile.keys()], [...serial.occurrencesByFile.keys()]);
    const expected = serial.occurrencesByFile.get(file)!;
    assert.equal(calls.length, expected.length);
    for (let i = 0; i < calls.length; i++) assert.deepEqual(calls[i], expected[i]);
    assert.deepEqual(batched.diagnostics, serial.diagnostics);
});

test('selected calls retain program-order dispatch and distinct constructor writes', () => {
    const main = '/project/main.ts';
    const implementations = '/project/workers.ts';
    const api = new ts.API({ runExternalCode: false });
    try {
        const snapshot = api.createSnapshot({
            fileSystem: ts.createFileSystemLayer([
                [implementations, 'class First { run() {} } class Second { run() {} }'],
                [main, `
                    interface WorkerLike { run(): void }
                    class Last { run() {} }
                    class Owner {
                        left: WorkerLike;
                        right: WorkerLike;
                        constructor(a: WorkerLike, b: WorkerLike) {
                            this.left = a;
                            this.right = b;
                        }
                        replace(other: WorkerLike) { this.right = other; }
                        invoke() { this.left.run(); this.right.run(); }
                    }
                    class Other {
                        left: WorkerLike;
                        constructor(c: WorkerLike) { this.left = c; }
                        invoke() { this.left.run(); }
                    }
                `],
            ]),
            createPrograms: [{ rootFiles: [implementations, main], compilerOptions: { noLib: true, types: [] } }],
        });
        try {
            const program = snapshot.operation.createdPrograms[0];
            const files = [main, implementations].map(projectPath => ({
                projectPath, sourceFile: program.getSourceFile(projectPath)!,
            }));
            const full = analyzeTypeScriptProgram(program, files, { api, executionMode: 'serial' });
            const selected = analyzeTypeScriptProgram(program, files, { api, sourceFiles: new Set([main]) });
            const calls = selected.occurrencesByFile.get(main)!;
            assert.deepEqual([...selected.occurrencesByFile.keys()], [main]);
            assert.deepEqual(calls, full.occurrencesByFile.get(main));
            assert.deepEqual(calls[0].candidates?.map(target => target.ownerName), ['First', 'Second', 'Last']);
            assert.deepEqual(calls.map(call => call.bindingProofs?.find(proof =>
                proof.kind === 'constructor_origin')?.subject), ['a: WorkerLike', undefined, 'c: WorkerLike']);
        } finally { snapshot.dispose(); }
    } finally { api.close(); }
});
