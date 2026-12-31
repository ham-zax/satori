import assert from 'node:assert/strict';
import test from 'node:test';

import { analyzeWithOxc } from '../language-analysis/oxc-adapter';
import { analyzeTypeScriptProject } from '../semantic/typescript-compiler-provider';
import { SYMBOL_REGISTRY_SCHEMA_VERSION } from '../symbols/contracts';
import { buildSymbolRecordsForFile, buildSymbolRegistry } from '../symbols/registry';
import { buildTypeScriptResolutionClaims } from './typescript-resolution';
import { isCanonicalResolutionClaim } from './resolution-claim-validation';
import { admitAuthoritativeProofBackedCalls } from './admission';
import { summarizeResolutionConstructCoverage } from './resolution-coverage';
import * as ts from '../semantic/typescript-api';

const sources = [
    { path: 'targets.ts', source: `
export function primary() { return 1; }
export class Worker { constructor() {} run() { return 1; } }
export class OtherWorker { run() { return 2; } }
export class NominalWorker { private brand = true; run() { return 1; } }
export class BaseWorker { inherited() { return 1; } }
export class DerivedWorker extends BaseWorker {}
export interface WorkerContract { run(): number; }
export function overloaded(value: string): string;
export function overloaded(value: number): string;
export function overloaded(value: string | number): string { return String(value); }
` },
    { path: 'caller.ts', source: `
import { primary as alias, Worker, OtherWorker, NominalWorker, DerivedWorker, WorkerContract, overloaded } from './targets';
export function caller(dynamic: any, value: any) {
    alias();
    const worker: OtherWorker = new Worker();
    worker.run();
    const directWorker = new Worker();
    directWorker.run();
    new Worker().run();
    overloaded(value);
    dynamic.run();
}
export class FieldProof {
    private worker = new NominalWorker();
    run() { return this.worker.run(); }
}
export class ParameterProof {
    constructor(private worker: NominalWorker) {}
    run() { return this.worker.run(); }
}
export class AssignmentProof {
    private worker;
    constructor(worker: NominalWorker) { this.worker = worker; }
    run() { return this.worker.run(); }
}
export class OverwrittenProof {
    private worker;
    constructor(worker: NominalWorker) {
        this.worker = worker;
        this.worker = new NominalWorker();
    }
    run() { return this.worker.run(); }
}
export class UninitializedProof {
    private worker!: NominalWorker;
    run() { return this.worker.run(); }
}
export function optional(worker: NominalWorker | undefined) { return worker?.run(); }
export function inherited() { return new DerivedWorker().inherited(); }
export function contract(worker: WorkerContract) { return worker.run(); }
export function branches(flag: boolean) {
    let worker: Worker;
    if (flag) { worker = new Worker(); } else { worker = new OtherWorker(); }
    return worker.run();
}
export function reassigned() {
    let worker = new Worker();
    worker = new OtherWorker();
    return worker.run();
}
export function closureWrite() {
    let worker = new Worker();
    const mutate = () => { worker = new OtherWorker(); };
    mutate();
    return worker.run();
}
` },
];

function fixture() {
    const sourceFiles = sources.map((file) => ({ ...file, sourceHash: file.path }));
    const evidence = analyzeTypeScriptProject({ language: 'typescript', sourceFiles, auxiliaryFiles: [] });
    const symbols = sources.flatMap((file) => buildSymbolRecordsForFile({
        relativePath: file.path,
        language: 'typescript',
        content: file.source,
        fileHash: file.path,
        extractorVersion: 'test',
        chunks: [],
        extractedSymbols: analyzeWithOxc({
            content: file.source, language: 'typescript', relativePath: file.path,
        }).symbols,
    }));
    const registry = buildSymbolRegistry({
        manifest: {
            schemaVersion: SYMBOL_REGISTRY_SCHEMA_VERSION,
            normalizedRootPath: '/test', rootFingerprint: 'test', indexPolicyHash: 'test',
            languageRouterVersion: 'test', extractorVersion: 'test', relationshipVersion: 'test',
            builtAt: '2026-10-26T00:00:00.000Z',
            files: sources.map((file) => ({
                path: file.path, hash: file.path, language: 'typescript', symbolCount: 0,
                definitionStatus: 'definitions_present' as const,
            })),
        },
        symbols,
    });
    const convert = (occurrencesByFile = evidence.occurrencesByFile) => buildTypeScriptResolutionClaims({
        registry, environmentConfigId: 'test', providerId: evidence.providerId,
        providerVersion: evidence.providerVersion, occurrencesByFile,
    }).get('caller.ts')!;
    return { evidence, registry, convert };
}

test('compiler binding and allocation proofs survive exact canonical conversion', () => {
    const { evidence, convert } = fixture();
    const calls = evidence.occurrencesByFile.get('caller.ts')!;
    const claims = convert();
    const alias = calls.find((call) => call.calleeText === 'alias')!;
    assert.equal(alias.target?.name, 'primary');
    assert.equal(alias.bindingProofs?.[0].kind, 'relative_import');
    assert.equal(alias.bindingProofs?.[0].subject, 'alias');
    assert.equal(alias.bindingProofs?.[0].detail, './targets');
    const aliasClaim = claims.find((claim) => claim.observation?.calleeText === 'alias')!;
    assert.equal(aliasClaim.resolutionAuthority, 'direct_binding');
    assert.ok(aliasClaim.proofSteps.some((step) => step.kind === 'relative_import'));
    assert.deepEqual(aliasClaim.dependencyKeys, [
        `typescript-call:caller.ts:${alias.callSpan.startByte}:${alias.callSpan.endByte}:alias`,
        'typescript-project:test',
        `typescript-target:targets.ts:${alias.target!.span.startByte}:${alias.target!.span.endByte}`,
    ]);

    for (const text of ['Worker', 'new Worker().run']) {
        const claim = claims.find((item) => item.observation?.calleeText === text)!;
        assert.equal(claim.decision, 'resolved', text);
        assert.ok(claim.proofSteps.some((step) => step.kind === 'constructor_origin'), text);
    }
    const allocated = claims.find((claim) => claim.observation?.calleeText === 'worker.run')!;
    assert.equal(allocated.resolutionAuthority, 'origin_flow');
    assert.ok(allocated.proofSteps.some((step) => step.kind === 'allocation_origin'));
    const direct = claims.find((claim) => claim.observation?.calleeText === 'directWorker.run')!;
    assert.equal(direct.resolutionAuthority, 'direct_binding');
    assert.ok(direct.proofSteps.some((step) => step.kind === 'constructor_origin'));
    const withoutProof = convert(new Map([['caller.ts', calls.map(({ bindingProofs: _proof, ...call }) => call)]]));
    assert.equal(withoutProof.find((claim) => claim.observation?.calleeText === 'worker.run')?.resolutionAuthority, 'direct_binding');
});

test('an unsupported target retains its call site, binding proof and project dependencies', () => {
    const { evidence, convert } = fixture();
    const call = evidence.occurrencesByFile.get('caller.ts')!.find(
        item => item.bindingProofs?.some(step => step.kind === 'flow_hop'),
    )!;
    const [claim] = convert(new Map([['caller.ts', [{
        ...call, target: undefined, candidates: [], decision: 'unsupported', reason: 'target_not_indexable',
    }]]]));
    assert.equal(claim.resolutionAuthority, 'unsupported');
    assert.equal(claim.proofSteps[0].kind, 'call_site');
    assert.deepEqual(claim.proofSteps[0].span, call.callSpan);
    assert.equal(claim.proofSteps.at(-1)?.subject, 'target_not_indexable');
    assert.equal(claim.flowHops, 1);
    assert.deepEqual(claim.proofSteps.filter(step => step.kind === 'flow_hop'),
        call.bindingProofs!.filter(step => step.kind === 'flow_hop'));
    assert.deepEqual(claim.dependencyKeys, [
        `typescript-call:caller.ts:${call.callSpan.startByte}:${call.callSpan.endByte}:${call.calleeName}`,
        'typescript-project:test',
    ]);
});

test('ambiguous, dynamic, and unmapped targets retain abstention', () => {
    const { registry, convert } = fixture();
    const claims = convert();
    const overloaded = claims.find((claim) => claim.observation?.calleeText === 'overloaded')!;
    assert.equal(overloaded.decision, 'ambiguous');
    assert.equal(overloaded.targetInstanceId, undefined);
    assert.ok(overloaded.proofSteps.some((step) => step.kind === 'ambiguity'
        && step.subject === 'multiple_overload_candidates'));
    const dynamic = claims.find((claim) => claim.observation?.calleeText === 'dynamic.run')!;
    assert.equal(dynamic.decision, 'unresolved');
    assert.equal(dynamic.resolutionAuthority, 'unresolved');
    assert.equal(dynamic.targetInstanceId, undefined);
    registry.symbolsByFile.set('targets.ts', []);
    const unmapped = convert().find((claim) => claim.observation?.calleeText === 'alias')!;
    assert.equal(unmapped.decision, 'unresolved');
    assert.equal(unmapped.targetInstanceId, undefined);
});

test('compiler proof facts preserve field links, optional calls, inheritance and ambiguous contracts', () => {
    const { registry, convert } = fixture();
    const claims = convert();
    const claimFrom = (owner: string, callee: string) => {
        const claim = claims.find((item) => item.observation?.calleeText === callee
            && registry.symbolsByInstanceId.get(item.sourceInstanceId!)?.qualifiedName === owner);
        assert.ok(claim, owner);
        assert.equal(isCanonicalResolutionClaim(claim), true, owner);
        return claim;
    };
    for (const owner of ['FieldProof.run', 'ParameterProof.run', 'AssignmentProof.run']) {
        const claim = claimFrom(owner, 'this.worker.run');
        assert.equal(claim.resolutionAuthority, 'origin_flow');
        assert.ok(claim.proofSteps.some((step) => step.kind === 'field_origin'));
        assert.ok(claim.proofSteps.some((step) => step.kind === 'constructor_origin'));
    }
    const assignment = claimFrom('AssignmentProof.run', 'this.worker.run');
    assert.equal(assignment.flowHops, 1);
    assert.ok(assignment.proofSteps.some((step) => step.kind === 'assignment_origin'));
    assert.ok(assignment.proofSteps.some((step) => step.kind === 'flow_hop' && step.hop === 1));
    for (const owner of ['OverwrittenProof.run', 'UninitializedProof.run']) {
        const claim = claimFrom(owner, 'this.worker.run');
        assert.equal(claim.resolutionAuthority, 'direct_binding');
        assert.equal(claim.proofSteps.some((step) => step.kind === 'field_origin'), false);
        assert.equal(claim.proofSteps.some((step) => step.kind === 'flow_hop'), false);
    }
    assert.ok(claimFrom('optional', 'worker?.run').proofSteps.some((step) => step.kind === 'optional_receiver'));
    assert.ok(claimFrom('inherited', 'new DerivedWorker().inherited').proofSteps.some((step) => step.kind === 'class_inheritance'));
    const contract = claimFrom('contract', 'worker.run');
    assert.equal(contract.decision, 'ambiguous');
    assert.equal(contract.targetInstanceId, undefined);
    assert.ok(contract.proofSteps.some((step) => step.kind === 'interface_contract'));
    const branch = claimFrom('branches', 'worker.run');
    assert.equal(branch.decision, 'ambiguous');
    assert.equal(branch.targetInstanceId, undefined);
    assert.ok(branch.proofSteps.some((step) => step.kind === 'branch_origin'));
    for (const owner of ['reassigned', 'closureWrite']) {
        const uncertain = claimFrom(owner, 'worker.run');
        assert.equal(uncertain.decision, 'ambiguous');
        assert.equal(uncertain.targetInstanceId, undefined);
        const alternatives = uncertain.proofSteps.filter((step) => step.kind === 'branch_origin');
        assert.equal(alternatives.length, 2);
        assert.ok(alternatives.every((step) => step.detail?.includes('reachability are not established')));
    }
    assert.ok(claimFrom('caller', 'alias').proofSteps.some((step) => step.kind === 'alias_binding'));
});

test('unsupported non-indexable targets retain their unsupported authority', () => {
    const { evidence, convert } = fixture();
    const calls = evidence.occurrencesByFile.get('caller.ts')!;
    const claims = convert(new Map([['caller.ts', calls.map((call) => call.calleeText === 'dynamic.run'
        ? { ...call, reason: 'target_not_indexable' as const } : call)]]));
    const claim = claims.find((item) => item.observation?.calleeText === 'dynamic.run')!;
    assert.equal(claim.decision, 'unresolved');
    assert.equal(claim.resolutionAuthority, 'unsupported');
    assert.equal(isCanonicalResolutionClaim(claim), true);
});

test('JSX component references resolve exact component targets as REFERENCES without fabricating CALLS', () => {
    const jsxSources = [
        { path: 'ui.tsx', source: [
            'export function Card() { return null; }',
            'export namespace UI { export function Badge() { return null; } }',
            'export const Panel = () => null;',
            'export class Widget { render() { return null; } }',
        ].join('\n') + '\n' },
        { path: 'app.tsx', source: [
            'import { Card, Card as AliasedCard, UI, Panel, Widget } from "./ui";',
            'function LocalComp() { return null; }',
            'export function View() {',
            '  return (',
            '    <>',
            '      <div className="box">',
            '        <Card />',
            '        <AliasedCard>hello</AliasedCard>',
            '        <UI.Badge />',
            '        <Panel />',
            '        <Widget />',
            '        <LocalComp />',
            '        <Missing />',
            '      </div>',
            '    </>',
            '  );',
            '}',
            'export function Shadowed(Card: any) {',
            '  return <Card />;',
            '}',
            'export function DirectCall() {',
            '  return Card();',
            '}',
        ].join('\n') + '\n' },
    ];
    const sourceFiles = jsxSources.map((file) => ({ ...file, sourceHash: file.path }));
    const evidence = analyzeTypeScriptProject({ language: 'typescript', sourceFiles, auxiliaryFiles: [] });
    const symbols = jsxSources.flatMap((file) => buildSymbolRecordsForFile({
        relativePath: file.path,
        language: 'typescript',
        content: file.source,
        fileHash: file.path,
        extractorVersion: 'test',
        chunks: [],
        extractedSymbols: analyzeWithOxc({
            content: file.source, language: 'typescript', relativePath: file.path,
        }).symbols,
    }));
    const registry = buildSymbolRegistry({
        manifest: {
            schemaVersion: SYMBOL_REGISTRY_SCHEMA_VERSION,
            normalizedRootPath: '/test', rootFingerprint: 'test', indexPolicyHash: 'test',
            languageRouterVersion: 'test', extractorVersion: 'test', relationshipVersion: 'test',
            builtAt: '2026-12-14T00:00:00.000Z',
            files: jsxSources.map((file) => ({
                path: file.path, hash: file.path, language: 'typescript', symbolCount: 0,
                definitionStatus: 'definitions_present' as const,
            })),
        },
        symbols,
    });
    const claims = buildTypeScriptResolutionClaims({
        registry, environmentConfigId: 'test', providerId: evidence.providerId,
        providerVersion: evidence.providerVersion, occurrencesByFile: evidence.occurrencesByFile,
    }).get('app.tsx')!;
    for (const claim of claims) {
        assert.equal(isCanonicalResolutionClaim(claim), true, `${claim.observation.calleeText} (${claim.decision})`);
    }

    const jsxClaims = claims.filter((claim) => claim.observation.construct === 'jsx_component');
    // Lowercase <div>, fragments <></>, and closing </AliasedCard> must not emit claims.
    assert.deepEqual(
        jsxClaims.map((claim) => [
            registry.symbolsByInstanceId.get(claim.sourceInstanceId!)?.qualifiedName,
            claim.observation.calleeText,
            claim.decision,
            claim.relationshipType,
            claim.targetSymbol ?? null,
        ]),
        [
            ['View', 'Card', 'resolved', 'REFERENCES', 'Card'],
            ['View', 'AliasedCard', 'resolved', 'REFERENCES', 'Card'],
            ['View', 'UI.Badge', 'resolved', 'REFERENCES', 'UI.Badge'],
            ['View', 'Panel', 'resolved', 'REFERENCES', 'Panel'],
            ['View', 'Widget', 'resolved', 'REFERENCES', 'Widget'],
            ['View', 'LocalComp', 'resolved', 'REFERENCES', 'LocalComp'],
            ['View', 'Missing', 'unresolved', 'REFERENCES', null],
            ['Shadowed', 'Card', 'unresolved', 'REFERENCES', null],
        ],
    );

    const admitted = admitAuthoritativeProofBackedCalls({ registry, claims });
    // Only ordinary Card() becomes a CALLS edge; zero JSX elements become CALLS.
    assert.equal(admitted.length, 1);
    assert.equal(registry.symbolsByInstanceId.get(admitted[0]!.sourceInstanceId!)?.qualifiedName, 'DirectCall');
    assert.equal(registry.symbolsByInstanceId.get(admitted[0]!.targetInstanceId!)?.qualifiedName, 'Card');

    const jsxCoverage = summarizeResolutionConstructCoverage(claims, { relationships: admitted })
        .find((entry) => entry.construct === 'jsx_component');
    assert.ok(jsxCoverage);
    assert.equal(jsxCoverage.observedCount, 8);
    assert.equal(jsxCoverage.resolvedCount, 6);
    assert.equal(jsxCoverage.unresolvedCount, 2);
    assert.equal(jsxCoverage.withheldResolvedCount, undefined);
});

test('JavaScript compiler analysis retains JavaScript provenance for calls and JSX components', () => {
    const jsSources = [
        { path: 'card.jsx', source: 'export function Card() { return null; }\n' },
        { path: 'view.jsx', source: 'import { Card } from "./card.jsx";\nexport function View() { return <Card />; }\nexport function callIt() { return Card(); }\n' },
    ];
    const evidence = analyzeTypeScriptProject(
        { language: 'javascript', sourceFiles: jsSources.map((file) => ({ ...file, sourceHash: file.path })), auxiliaryFiles: [] },
        { compilerOptions: { allowJs: true, checkJs: false, jsx: ts.JsxEmit.Preserve } },
    );
    assert.equal(evidence.language, 'javascript');
    assert.equal(evidence.providerId, 'satori-javascript-compiler');
    const symbols = jsSources.flatMap((file) => buildSymbolRecordsForFile({
        relativePath: file.path,
        language: 'javascript',
        content: file.source,
        fileHash: file.path,
        extractorVersion: 'test',
        chunks: [],
        extractedSymbols: analyzeWithOxc({
            content: file.source, language: 'javascript', relativePath: file.path,
        }).symbols,
    }));
    const registry = buildSymbolRegistry({
        manifest: {
            schemaVersion: SYMBOL_REGISTRY_SCHEMA_VERSION,
            normalizedRootPath: '/test', rootFingerprint: 'test', indexPolicyHash: 'test',
            languageRouterVersion: 'test', extractorVersion: 'test', relationshipVersion: 'test',
            builtAt: '2026-12-14T00:00:00.000Z',
            files: jsSources.map((file) => ({
                path: file.path, hash: file.path, language: 'javascript', symbolCount: 0,
                definitionStatus: 'definitions_present' as const,
            })),
        },
        symbols,
    });
    const claims = buildTypeScriptResolutionClaims({
        registry, environmentConfigId: 'js-env', providerId: evidence.providerId,
        providerVersion: evidence.providerVersion, occurrencesByFile: evidence.occurrencesByFile,
        language: 'javascript',
    }).get('view.jsx')!;
    assert.ok(claims.every((claim) => claim.providerId === 'satori-javascript-compiler'));
    assert.ok(claims.every((claim) => claim.dependencyKeys.every((key) => key.startsWith('javascript-'))));
    const jsxClaim = claims.find((claim) => claim.observation.construct === 'jsx_component')!;
    assert.equal(jsxClaim.decision, 'resolved');
    assert.equal(jsxClaim.relationshipType, 'REFERENCES');
    assert.equal(jsxClaim.targetSymbol, 'Card');
    const admitted = admitAuthoritativeProofBackedCalls({ registry, claims });
    assert.equal(admitted.length, 1);
    assert.equal(registry.symbolsByInstanceId.get(admitted[0]!.sourceInstanceId!)?.qualifiedName, 'callIt');
});
