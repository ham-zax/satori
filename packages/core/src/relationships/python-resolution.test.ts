import test from 'node:test';
import assert from 'node:assert/strict';
import {
    SYMBOL_REGISTRY_SCHEMA_VERSION,
    buildSymbolRegistry,
    buildSymbolRecordsForFile,
} from '../symbols';
import type { SymbolRecord, SymbolRegistryManifest } from '../symbols';
import { createLanguageAnalysisService } from '../language-analysis';
import { getLanguageIdFromFilename } from '../language';
import { relationshipIndexingProgress } from './resolution-work';
import { admitAuthoritativeProofBackedCalls } from './admission';
import {
    resolvePythonRelationships,
    resolvePythonRelationshipsAsync,
    type PythonResolutionAnalysisInput,
} from './python-resolution';

async function analyzeFiles(
    sources: Map<string, string> | Record<string, string>,
) {
    const analyzer = createLanguageAnalysisService();
    const entries = sources instanceof Map ? [...sources.entries()] : Object.entries(sources);
    return new Map(await Promise.all(entries.map(async ([relativePath, content]) => [
        relativePath,
        await analyzer.analyze({
            content,
            language: getLanguageIdFromFilename(relativePath, 'text'),
            relativePath,
        }),
    ] as const)));
}

async function buildAnalyzedPythonRegistry(
    sources: Map<string, string> | Record<string, string>,
) {
    const entries = (sources instanceof Map ? [...sources.entries()] : Object.entries(sources))
        .sort(([left], [right]) => left.localeCompare(right));
    const analysisByFile = await analyzeFiles(new Map(entries));
    const symbols: SymbolRecord[] = [];
    const files: SymbolRegistryManifest['files'] = [];

    for (const [relativePath, content] of entries) {
        const analysis = analysisByFile.get(relativePath);
        assert.ok(analysis);
        const fileHash = `hash-${relativePath}`;
        const fileSymbols = buildSymbolRecordsForFile({
            relativePath,
            language: 'python',
            content,
            fileHash,
            extractorVersion: 'test-extractor-v1',
            chunks: [],
            extractedSymbols: analysis.symbols,
        });
        symbols.push(...fileSymbols);
        files.push({
            path: relativePath,
            hash: fileHash,
            language: 'python',
            symbolCount: fileSymbols.length,
            definitionStatus: analysis.structuralStatus === 'complete'
                ? 'definitions_present'
                : 'structural_unavailable',
        });
    }

    return {
        analysisByFile: analysisByFile as Map<string, PythonResolutionAnalysisInput>,
        registry: buildSymbolRegistry({
            manifest: {
                schemaVersion: SYMBOL_REGISTRY_SCHEMA_VERSION,
                normalizedRootPath: '/repo',
                rootFingerprint: 'root-fingerprint',
                indexPolicyHash: 'policy-hash',
                languageRouterVersion: 'router-v1',
                extractorVersion: 'test-extractor-v1',
                relationshipVersion: 'relationship-v1',
                builtAt: '2026-06-17T00:00:00.000Z',
                files,
            },
            symbols,
        }),
    };
}

const ledgerSource = [
    'class SignalLedger:',
    '    def record(self): pass',
    '',
    'class OtherLedger:',
    '    def record(self): pass',
].join('\n');
const servicesSource = [
    'class Services:',
    '    pass',
    '',
    'def consume(services: Services):',
    '    services.signal_ledger.record()',
].join('\n');
const engineSource = [
    'from .ledger import OtherLedger, SignalLedger',
    'from .services import Services',
    '',
    'class Engine:',
    '    def __init__(self):',
    '        self.signal_ledger = SignalLedger()',
    '',
    'def build_services(engine: Engine):',
    '    return Services(signal_ledger=engine.signal_ledger)',
    '',
    'def run():',
    '    engine = Engine()',
    '    build_services(engine=engine)',
].join('\n');

test('resolvePythonRelationships uses TYPE_CHECKING imports only for annotations', async () => {
    const { registry, analysisByFile } = await buildAnalyzedPythonRegistry({
        'pkg/models.py': 'class Widget:\n    def method(self): pass\n',
        'pkg/helpers.py': 'def helper(): pass\n',
        'pkg/app.py': [
            'from typing import TYPE_CHECKING',
            'import typing',
            'if TYPE_CHECKING:',
            '    from .models import Widget',
            '    from .helpers import helper',
            '    from . import helpers as submodule',
            'if typing.TYPE_CHECKING:',
            '    import pkg.helpers as helpers',
            '    import pkg.models',
            'def run(value: "Widget"):',
            '    helper()',
            '    Widget()',
            '    Widget.method()',
            '    helpers.helper()',
            '    pkg.models.Widget()',
            '    submodule.helper()',
            '    instance = Widget()',
            '    instance.method()',
            '    callback = helper',
            '    callback()',
            '    value.method()',
        ].join('\n'),
        'pkg/compat.py': [
            'from typing import TYPE_CHECKING',
            'if TYPE_CHECKING:',
            '    from .helpers import helper',
            'else:',
            '    from .helpers import helper',
            'def run():',
            '    helper()',
        ].join('\n'),
    });
    const result = resolvePythonRelationships({ registry, analysisByFile });

    assert.deepEqual(result.records.map((record) => [
        record.file,
        record.span?.startLine,
        registry.symbolsByInstanceId.get(record.targetInstanceId || '')?.qualifiedName,
    ]), [
        ['pkg/app.py', 21, 'Widget.method'],
        ['pkg/compat.py', 7, 'helper'],
    ]);
});

test('resolvePythonRelationships resolves direct imported calls with exact binding proof', async () => {
    const { registry, analysisByFile } = await buildAnalyzedPythonRegistry({
        'src/util.py': 'def helper(): return 1\n',
        'src/app.py': 'from .util import helper\n\ndef run():\n    return helper()\n',
    });
    const result = resolvePythonRelationships({ registry, analysisByFile });
    const symbolsById = registry.symbolsByInstanceId;

    assert.deepEqual(
        result.records.map((record) => [
            record.file,
            record.type,
            symbolsById.get(record.sourceInstanceId || '')?.qualifiedName,
            symbolsById.get(record.targetInstanceId || '')?.qualifiedName,
            record.confidence,
            record.resolutionAuthority,
        ]),
        [
            ['src/app.py', 'CALLS', 'run', 'helper', 'low', 'direct_binding'],
        ],
    );

    const claims = result.claimsByFile.get('src/app.py') ?? [];
    assert.equal(claims.length, 1);
    const [claim] = claims;
    assert.equal(claim.decision, 'resolved');
    assert.equal(claim.relationshipType, 'CALLS');
    assert.equal(claim.resolutionAuthority, 'direct_binding');
    assert.equal(claim.flowHops, 0);
    assert.deepEqual(claim.proofSteps.map((step) => step.kind), [
        'call_site',
        'containing_caller',
        'relative_import',
    ]);
    assert.deepEqual(claim.dependencyKeys, []);

    const admitted = admitAuthoritativeProofBackedCalls({ registry, claims: [claim] });
    assert.equal(admitted.length, 1);
    assert.equal(admitted[0].sourceInstanceId, claim.sourceInstanceId);
    assert.equal(admitted[0].targetInstanceId, claim.targetInstanceId);
    assert.equal(admitted[0].resolutionAuthority, 'direct_binding');
});

test('resolvePythonRelationships follows named package re-exports to exact definitions', async () => {
    const { registry, analysisByFile } = await buildAnalyzedPythonRegistry({
        'pkg/__init__.py': 'from .bridge import Widget, helper as work\n',
        'pkg/bridge.py': 'from .models import Widget\nfrom .helpers import helper\n',
        'pkg/models.py': 'class Widget:\n    def method(self): pass\n',
        'pkg/helpers.py': 'def helper(): pass\n',
        'app.py': [
            'from pkg import Widget as Alias, work',
            'import pkg',
            'def run(value: Alias):',
            '    Alias()',
            '    pkg.Widget()',
            '    work()',
            '    callback = work',
            '    callback()',
            '    value.method()',
        ].join('\n'),
    });
    const result = resolvePythonRelationships({ registry, analysisByFile });
    const rows = (records: typeof result.records) => records.map((record) => [
        record.span?.startLine,
        registry.symbolsByInstanceId.get(record.targetInstanceId || '')?.file,
        registry.symbolsByInstanceId.get(record.targetInstanceId || '')?.qualifiedName,
    ]);
    assert.deepEqual(rows(result.records), [
        [4, 'pkg/models.py', 'Widget'],
        [5, 'pkg/models.py', 'Widget'],
        [6, 'pkg/helpers.py', 'helper'],
        [8, 'pkg/helpers.py', 'helper'],
        [9, 'pkg/models.py', 'Widget.method'],
    ]);
    const scoped = resolvePythonRelationships({ registry, analysisByFile, settings: { sourceFiles: new Set(['app.py']) } });
    assert.deepEqual(rows(scoped.records), rows(result.records));
});

test('resolvePythonRelationships rejects ambiguous, cyclic, and unproven package re-exports', async (t) => {
    const scenarios = [
        { name: 'conflicting imports', init: 'from .models import Widget\nfrom .other import Widget\n' },
        { name: 'unresolved competing import', init: 'from .models import Widget\nfrom .missing import Widget\n' },
        { name: 'definition conflicts with import', init: 'from .models import Widget\nclass Widget: pass\n' },
        { name: 'conditional import', init: 'if enabled:\n    from .models import Widget\n' },
        { name: 'function-local import', init: 'def load():\n    from .models import Widget\n' },
        { name: 'annotation-only import', init: 'if TYPE_CHECKING:\n    from .models import Widget\n' },
        { name: 'rebound name', init: 'from .models import Widget\nWidget = unknown\n' },
        { name: 'cycle', init: 'from .loop import Widget\n' },
        { name: 'hop limit', init: 'from .hop0 import Widget\n' },
    ];
    for (const scenario of scenarios) {
        await t.test(scenario.name, async () => {
            const { registry, analysisByFile } = await buildAnalyzedPythonRegistry({
                'pkg/__init__.py': scenario.init,
                'pkg/models.py': 'class Widget: pass\n',
                'pkg/other.py': 'class Widget: pass\n',
                'pkg/loop.py': 'from . import Widget\n',
                ...Object.fromEntries(Array.from({ length: 17 }, (_, index) => [
                    `pkg/hop${index}.py`,
                    index === 16 ? 'from .models import Widget\n' : `from .hop${index + 1} import Widget\n`,
                ])),
                'app.py': 'from pkg import Widget\nimport pkg\ndef run():\n    Widget()\n    pkg.Widget()\n',
            });
            const result = resolvePythonRelationships({ registry, analysisByFile });
            assert.deepEqual(result.records.filter((record) => record.file === 'app.py'), []);
        });
    }
});

test('resolvePythonRelationships resolves calls through from-imported submodules', async () => {
    const { registry, analysisByFile } = await buildAnalyzedPythonRegistry({
        'lib/pkg/__init__.py': 'def shadow(): return 0\n',
        'lib/pkg/config.py': 'def allowed(): return 1\n',
        'lib/pkg/util.py': 'def helper(): return 2\n',
        'lib/pkg/shadow.py': 'def helper(): return 3\n',
        'lib/pkg/cli.py': [
            'from pkg import config',
            'from . import util as u',
            'from pkg import shadow',
            '',
            'def run():',
            '    config.allowed()',
            '    u.helper()',
            '    shadow.helper()',
        ].join('\n'),
    });
    const result = resolvePythonRelationships({ registry, analysisByFile });
    const symbolsById = registry.symbolsByInstanceId;

    // `shadow` is defined in the package itself, so `shadow.helper()` stays unproven.
    assert.deepEqual(
        result.records.map((record) => [
            record.type,
            symbolsById.get(record.sourceInstanceId || '')?.qualifiedName,
            symbolsById.get(record.targetInstanceId || '')?.file,
            symbolsById.get(record.targetInstanceId || '')?.qualifiedName,
        ]),
        [
            ['CALLS', 'run', 'lib/pkg/config.py', 'allowed'],
            ['CALLS', 'run', 'lib/pkg/util.py', 'helper'],
        ],
    );
    const claims = result.claimsByFile.get('lib/pkg/cli.py') ?? [];
    assert.deepEqual(
        claims.map((claim) => [claim.observation?.calleeText, claim.decision]),
        [
            ['config.allowed', 'resolved'],
            ['u.helper', 'resolved'],
            ['shadow.helper', 'ambiguous'],
        ],
    );
});

test('resolvePythonRelationships keeps package imports from shadowing submodules', async (t) => {
    const scenarios = [
        {
            name: 'from-import re-export',
            packageInit: 'from .other import config\n',
            otherSource: 'def config(): return 0\n',
            extraFiles: {},
            resolvesSubmodule: false,
        },
        {
            name: 'alias re-export',
            packageInit: 'from .other import other_config as config\n',
            otherSource: 'def other_config(): return 0\n',
            extraFiles: {},
            resolvesSubmodule: false,
        },
        {
            name: 'plain import with alias',
            packageInit: 'import pkg.other as config\n',
            otherSource: 'def helper(): return 0\n',
            extraFiles: {},
            resolvesSubmodule: false,
        },
        {
            name: 'dotted import binds its first component',
            packageInit: 'import config.helpers\n',
            otherSource: 'def unrelated(): return 0\n',
            extraFiles: {
                'lib/config/__init__.py': '',
                'lib/config/helpers.py': 'def helper(): return 2\n',
            },
            resolvesSubmodule: false,
        },
        {
            name: 'unrelated package import leaves the submodule available',
            packageInit: 'from .other import unrelated\n',
            otherSource: 'def unrelated(): return 0\n',
            extraFiles: {},
            resolvesSubmodule: true,
        },
    ] as const;

    for (const scenario of scenarios) {
        await t.test(scenario.name, async () => {
            const callerFile = 'lib/pkg/cli.py';
            const { registry, analysisByFile } = await buildAnalyzedPythonRegistry({
                'lib/pkg/__init__.py': scenario.packageInit,
                'lib/pkg/other.py': scenario.otherSource,
                'lib/pkg/config.py': 'def helper(): return 1\n',
                [callerFile]: 'from pkg import config\n\ndef run():\n    config.helper()\n',
                ...scenario.extraFiles,
            });
            const result = resolvePythonRelationships({ registry, analysisByFile });
            const symbolsById = registry.symbolsByInstanceId;
            const rows = result.records
                .filter((record) => record.file === callerFile)
                .map((record) => [
                    record.file,
                    record.type,
                    symbolsById.get(record.sourceInstanceId || '')?.qualifiedName,
                    symbolsById.get(record.targetInstanceId || '')?.file,
                    symbolsById.get(record.targetInstanceId || '')?.qualifiedName,
                ]);

            assert.deepEqual(
                rows,
                scenario.resolvesSubmodule
                    ? [['lib/pkg/cli.py', 'CALLS', 'run', 'lib/pkg/config.py', 'helper']]
                    : [],
            );
            const claims = result.claimsByFile.get(callerFile) ?? [];
            assert.equal(claims.length, 1);
            const [claim] = claims;
            assert.equal(claim?.observation?.calleeText, 'config.helper');
            assert.equal(claim?.relationshipType, scenario.resolvesSubmodule ? 'CALLS' : 'REFERENCES');
            if (scenario.resolvesSubmodule) {
                assert.equal(claim?.decision, 'resolved');
            } else {
                assert.notEqual(claim?.decision, 'resolved');
            }
        });
    }
});

test('resolvePythonRelationships resolves typed member calls with parameter proof', async () => {
    const { registry, analysisByFile } = await buildAnalyzedPythonRegistry({
        'src/ledger.py': 'class SignalLedger:\n    def record(self): pass\n',
        'src/caller.py': 'from .ledger import SignalLedger\n\ndef typed(ledger: SignalLedger):\n    ledger.record()\n',
    });
    const result = resolvePythonRelationships({ registry, analysisByFile });
    const symbolsById = registry.symbolsByInstanceId;

    assert.deepEqual(
        result.records.map((record) => [
            record.file,
            record.type,
            symbolsById.get(record.sourceInstanceId || '')?.qualifiedName,
            symbolsById.get(record.targetInstanceId || '')?.qualifiedName,
            record.confidence,
            record.resolutionAuthority,
        ]),
        [
            ['src/caller.py', 'CALLS', 'typed', 'SignalLedger.record', 'low', 'direct_binding'],
        ],
    );

    const claims = result.claimsByFile.get('src/caller.py') ?? [];
    assert.equal(claims.length, 1);
    const [claim] = claims;
    assert.equal(claim.decision, 'resolved');
    assert.equal(claim.relationshipType, 'CALLS');
    assert.equal(claim.resolutionAuthority, 'direct_binding');
    assert.deepEqual(claim.proofSteps.map((step) => step.kind), [
        'call_site',
        'containing_caller',
        'parameter_annotation',
    ]);
    assert.deepEqual(claim.dependencyKeys, []);
});

test('resolvePythonRelationships resolves flow-origin member calls with ordered flow_hop proof', async () => {
    const { registry, analysisByFile } = await buildAnalyzedPythonRegistry({
        'src/ledger.py': ledgerSource,
        'src/services.py': servicesSource,
        'src/engine.py': engineSource,
    });
    const result = resolvePythonRelationships({ registry, analysisByFile });
    const symbolsById = registry.symbolsByInstanceId;

    assert.deepEqual(
        result.records
            .filter((record) => record.file === 'src/services.py')
            .map((record) => [
                symbolsById.get(record.sourceInstanceId || '')?.qualifiedName,
                symbolsById.get(record.targetInstanceId || '')?.qualifiedName,
                record.type,
                record.confidence,
                record.resolutionAuthority,
            ]),
        [
            ['consume', 'SignalLedger.record', 'CALLS', 'low', 'origin_flow'],
        ],
    );

    const claims = result.claimsByFile.get('src/services.py') ?? [];
    assert.equal(claims.length, 1);
    const [claim] = claims;
    assert.equal(claim.decision, 'resolved');
    assert.equal(claim.relationshipType, 'CALLS');
    assert.equal(claim.resolutionAuthority, 'origin_flow');
    assert.equal(claim.flowHops, 2);
    assert.deepEqual(claim.proofSteps.map((step) => step.kind), [
        'call_site',
        'containing_caller',
        'parameter_annotation',
        'allocation_origin',
        'constructor_origin',
        'flow_hop',
        'field_origin',
        'flow_hop',
        'allocation_origin',
    ]);
    assert.deepEqual(
        claim.proofSteps.filter((step) => step.kind === 'flow_hop').map((step) => step.hop),
        [1, 2],
    );
    assert.equal(claim.dependencyKeys.length, 2);
    assert.ok(claim.dependencyKeys.every((key) => key.startsWith('src/engine.py:')));

    const admitted = admitAuthoritativeProofBackedCalls({ registry, claims: [claim] });
    assert.equal(admitted.length, 1);
    assert.equal(admitted[0].resolutionAuthority, 'origin_flow');

    const engineClaims = result.claimsByFile.get('src/engine.py') ?? [];
    assert.equal(engineClaims.length, 4);
    assert.ok(engineClaims.every((engineClaim) => (
        engineClaim.decision === 'resolved' && engineClaim.resolutionAuthority === 'direct_binding'
    )));
});

test('resolvePythonRelationships reports ambiguous member calls as REFERENCES claims without records', async () => {
    const { registry, analysisByFile } = await buildAnalyzedPythonRegistry({
        'src/caller.py': [
            'class Alpha:',
            '    def run(self): pass',
            '',
            'class Beta:',
            '    def run(self): pass',
            '',
            'def invoke(service):',
            '    service.run()',
        ].join('\n'),
    });
    const result = resolvePythonRelationships({ registry, analysisByFile });

    assert.deepEqual(result.records, []);

    const claims = result.claimsByFile.get('src/caller.py') ?? [];
    assert.equal(claims.length, 1);
    const [claim] = claims;
    assert.equal(claim.decision, 'ambiguous');
    assert.equal(claim.relationshipType, 'REFERENCES');
    assert.equal(claim.resolutionAuthority, 'ambiguous');
    assert.equal(claim.flowHops, 0);
    assert.deepEqual(claim.proofSteps.map((step) => step.kind), [
        'call_site',
        'containing_caller',
        'candidate_set',
        'ambiguity',
    ]);
    assert.equal(claim.dependencyKeys.length, 1);
    assert.ok(claim.dependencyKeys[0].startsWith('src/caller.py:'));
    assert.ok(claim.dependencyKeys[0].includes('service:run'));
});

test('resolvePythonRelationships reports unresolved direct calls as REFERENCES claims without records', async () => {
    const { registry, analysisByFile } = await buildAnalyzedPythonRegistry({
        'src/caller.py': 'def run():\n    return missing_helper()\n',
    });
    const result = resolvePythonRelationships({ registry, analysisByFile });

    assert.deepEqual(result.records, []);

    const claims = result.claimsByFile.get('src/caller.py') ?? [];
    assert.equal(claims.length, 1);
    const [claim] = claims;
    assert.equal(claim.decision, 'unresolved');
    assert.equal(claim.relationshipType, 'REFERENCES');
    assert.equal(claim.resolutionAuthority, 'unresolved');
    assert.equal(claim.flowHops, 0);
    assert.deepEqual(claim.proofSteps.map((step) => step.kind), [
        'call_site',
        'containing_caller',
        'unresolved_dependency',
    ]);
    assert.equal(claim.dependencyKeys.length, 1);
    assert.ok(claim.dependencyKeys[0].includes('missing_helper'));
});

test('resolvePythonRelationships is side-effect free and deterministically ordered', async () => {
    const { registry, analysisByFile } = await buildAnalyzedPythonRegistry({
        'src/ledger.py': ledgerSource,
        'src/services.py': servicesSource,
        'src/engine.py': engineSource,
        'src/unresolved.py': 'def run():\n    return missing_helper()\n',
    });
    const snapshotAnalysis = () => JSON.stringify(
        [...analysisByFile.entries()].sort(([left], [right]) => left.localeCompare(right)),
    );
    const snapshotRegistry = () => JSON.stringify({
        manifest: registry.manifest,
        symbols: [...registry.symbols].sort((left, right) => (
            left.symbolKey.localeCompare(right.symbolKey)
        )),
        warnings: registry.warnings,
    });
    const beforeAnalysis = snapshotAnalysis();
    const beforeRegistry = snapshotRegistry();

    const first = resolvePythonRelationships({ registry, analysisByFile });

    // The engine publishes nothing: inputs are not mutated and no claims are
    // attached to analysis evidence (the builder facade performs attachment
    // during emit).
    assert.equal(snapshotAnalysis(), beforeAnalysis);
    assert.equal(snapshotRegistry(), beforeRegistry);
    for (const evidence of analysisByFile.values()) {
        assert.equal((evidence as { resolutionClaims?: unknown }).resolutionClaims, undefined);
    }

    // A run on fresh but identical inputs yields identical records and
    // claims, including claim ordering and proof-step order.
    const secondInput = await buildAnalyzedPythonRegistry({
        'src/ledger.py': ledgerSource,
        'src/services.py': servicesSource,
        'src/engine.py': engineSource,
        'src/unresolved.py': 'def run():\n    return missing_helper()\n',
    });
    const second = resolvePythonRelationships({
        registry: secondInput.registry,
        analysisByFile: secondInput.analysisByFile,
    });
    assert.deepEqual(second.records, first.records);
    assert.deepEqual(second.claimsByFile, first.claimsByFile);
    assert.ok(first.claimsByFile.size > 0);
});

test('resolvePythonRelationships scopes function-local imports to their owning callable', async () => {
    const { registry, analysisByFile } = await buildAnalyzedPythonRegistry({
        'src/alpha.py': 'def helper(): pass\n',
        'src/beta.py': 'def helper(): pass\n',
        'src/app.py': [
            'def a():',
            '    from .alpha import helper',
            '    helper()',
            '',
            'def b():',
            '    from .beta import helper',
            '    helper()',
            '',
            'def c():',
            '    helper()',
        ].join('\n'),
    });
    const result = resolvePythonRelationships({ registry, analysisByFile });
    const symbolsById = registry.symbolsByInstanceId;
    const calls = result.records
        .filter((record) => record.type === 'CALLS')
        .map((record) => [
            symbolsById.get(record.sourceInstanceId || '')?.qualifiedName,
            symbolsById.get(record.targetInstanceId || '')?.file,
            symbolsById.get(record.targetInstanceId || '')?.qualifiedName,
        ])
        .sort((left, right) => String(left[0]).localeCompare(String(right[0])));

    assert.deepEqual(calls, [
        ['a', 'src/alpha.py', 'helper'],
        ['b', 'src/beta.py', 'helper'],
    ]);
    const c = [...(result.claimsByFile.get('src/app.py') ?? [])].find((claim) => (
        symbolsById.get(claim.sourceInstanceId || '')?.qualifiedName === 'c'
    ));
    assert.ok(c);
    assert.notEqual(c.decision, 'resolved');
    assert.equal(c.relationshipType, 'REFERENCES');
});

test('resolvePythonRelationships proves repeated function-local imports without admitting conflicting modules', async () => {
    const { registry, analysisByFile } = await buildAnalyzedPythonRegistry({
        'bin/pkg/__init__.py': '',
        'bin/pkg/channels.py': 'def send_peer(): return 1\n',
        'bin/pkg/other.py': 'def send_peer(): return 2\n',
        'bin/pkg/cli.py': [
            'def main(mode):',
            '    if mode == "open":',
            '        from pkg import channels',
            '        channels.send_peer()',
            '    if mode == "send":',
            '        from pkg import channels',
            '        channels.send_peer()',
            '',
            'def conflicting(mode):',
            '    from pkg import channels',
            '    if mode == "send":',
            '        from pkg import other as channels',
            '    channels.send_peer()',
            '',
            'def named(mode):',
            '    if mode == "open":',
            '        from pkg.channels import send_peer',
            '        send_peer()',
            '    if mode == "send":',
            '        from pkg.channels import send_peer',
            '        send_peer()',
            '',
            'def rebound(value):',
            '    from pkg import channels',
            '    from pkg import channels',
            '    channels = value',
            '    channels.send_peer()',
        ].join('\n'),
    });
    const result = resolvePythonRelationships({ registry, analysisByFile });
    const admitted = admitAuthoritativeProofBackedCalls({
        registry,
        claims: [...result.claimsByFile.values()].flat(),
    });
    assert.deepEqual(admitted.map((record) => [
        registry.symbolsByInstanceId.get(record.sourceInstanceId || '')?.qualifiedName,
        registry.symbolsByInstanceId.get(record.targetInstanceId || '')?.file,
        record.span?.startLine,
    ]), [
        ['main', 'bin/pkg/channels.py', 4],
        ['main', 'bin/pkg/channels.py', 7],
        ['named', 'bin/pkg/channels.py', 18],
        ['named', 'bin/pkg/channels.py', 21],
    ]);
});

test('resolvePythonRelationships admits equivalent branch-local class imports and refuses conflicting destinations', async () => {
    const input = await buildAnalyzedPythonRegistry({
        'pkg/channels.py': 'class Channel:\n    @staticmethod\n    def send_peer(): pass\n',
        'pkg/other.py': 'class Channel:\n    @staticmethod\n    def send_peer(): pass\n',
        'pkg/cli.py': [
            'def main(mode):',
            '    if mode == "open":',
            '        from pkg.channels import Channel',
            '        Channel.send_peer()',
            '    if mode == "send":',
            '        from pkg.channels import Channel',
            '        Channel.send_peer()',
            '',
            'def conflicting(mode):',
            '    from pkg.channels import Channel',
            '    if mode:',
            '        from pkg.other import Channel',
            '    Channel.send_peer()',
        ].join('\n'),
    });
    const result = resolvePythonRelationships(input);
    const admitted = admitAuthoritativeProofBackedCalls({
        registry: input.registry,
        claims: [...result.claimsByFile.values()].flat(),
    });
    assert.deepEqual(admitted.map((record) => [
        input.registry.symbolsByInstanceId.get(record.sourceInstanceId!)?.qualifiedName,
        input.registry.symbolsByInstanceId.get(record.targetInstanceId!)?.qualifiedName,
        record.span?.startLine,
    ]), [
        ['main', 'Channel.send_peer', 4],
        ['main', 'Channel.send_peer', 7],
    ]);
});

test('resolvePythonRelationships uses dominating local reimports without overlooking later assignments', async () => {
    const input = await buildAnalyzedPythonRegistry({
        'pkg/channels.py': 'def send_peer(): pass\n',
        'pkg/cli.py': [
            'from pkg import channels',
            'channels = None',
            '',
            'def reimport(value):',
            '    from pkg import channels',
            '    channels = value',
            '    from pkg import channels',
            '    channels.send_peer()',
            '',
            'def fresh_local():',
            '    from pkg import channels',
            '    channels.send_peer()',
            '',
            'def rebound(value):',
            '    from pkg import channels',
            '    channels = value',
            '    from pkg import channels',
            '    channels = value',
            '    channels.send_peer()',
            '',
            'def conditional(value, mode):',
            '    from pkg import channels',
            '    channels = value',
            '    if mode:',
            '        from pkg import channels',
            '    channels.send_peer()',
        ].join('\n'),
    });
    const result = resolvePythonRelationships(input);
    const admitted = admitAuthoritativeProofBackedCalls({
        registry: input.registry,
        claims: [...result.claimsByFile.values()].flat(),
    });
    assert.deepEqual(admitted.map((record) => [
        input.registry.symbolsByInstanceId.get(record.sourceInstanceId!)?.qualifiedName,
        input.registry.symbolsByInstanceId.get(record.targetInstanceId!)?.qualifiedName,
        record.span?.startLine,
    ]), [
        ['reimport', 'send_peer', 8],
        ['fresh_local', 'send_peer', 12],
    ]);
});

test('resolvePythonRelationships keeps branch-conflicted origins non-authoritative while preserving straight-line reassignment', async () => {
    const { registry, analysisByFile } = await buildAnalyzedPythonRegistry({
        'src/app.py': [
            'class A:',
            '    def run(self): pass',
            'class B:',
            '    def run(self): pass',
            '',
            'def straight():',
            '    value = A()',
            '    value = B()',
            '    value.run()',
            '',
            'def conditional(flag):',
            '    value = A()',
            '    if flag:',
            '        value = B()',
            '    value.run()',
            '',
            'def if_else(flag):',
            '    if flag:',
            '        value = A()',
            '    else:',
            '        value = B()',
            '    value.run()',
            '',
            'def nested(first, second):',
            '    value = A()',
            '    if first:',
            '        if second:',
            '            value = B()',
            '    value.run()',
        ].join('\n'),
    });
    const result = resolvePythonRelationships({ registry, analysisByFile });
    const symbolsById = registry.symbolsByInstanceId;

    const straightCall = result.records.find((record) => (
        record.type === 'CALLS'
        && symbolsById.get(record.sourceInstanceId || '')?.qualifiedName === 'straight'
        && symbolsById.get(record.targetInstanceId || '')?.qualifiedName === 'B.run'
    ));
    assert.ok(straightCall);

    for (const callerName of ['conditional', 'if_else', 'nested']) {
        assert.equal(result.records.some((record) => (
            record.type === 'CALLS'
            && symbolsById.get(record.sourceInstanceId || '')?.qualifiedName === callerName
            && symbolsById.get(record.targetInstanceId || '')?.name === 'run'
        )), false, callerName);
        const claim = [...(result.claimsByFile.get('src/app.py') ?? [])].find((candidate) => (
            symbolsById.get(candidate.sourceInstanceId || '')?.qualifiedName === callerName
            && candidate.proofSteps[0]?.subject === 'run'
        ));
        assert.ok(claim, callerName);
        assert.notEqual(claim.decision, 'resolved', callerName);
        assert.equal(claim.relationshipType, 'REFERENCES', callerName);
    }
});

test('resolvePythonRelationships resolves string annotations, typed aliases, inherited methods, and overrides', async () => {
    const { registry, analysisByFile } = await buildAnalyzedPythonRegistry({
        'src/models.py': 'class Service:\n    def run(self): pass\n',
        'src/app.py': [
            'from .models import Service',
            '',
            'class Base:',
            '    def ping(self): pass',
            '',
            'class Child(Base):',
            '    def run(self): pass',
            '',
            'def typed(service: "Service"):',
            '    alias = service',
            '    alias.run()',
            '',
            'def inherited():',
            '    child = Child()',
            '    child.ping()',
            '',
            'def overridden():',
            '    child = Child()',
            '    child.run()',
        ].join('\n'),
    });
    const result = resolvePythonRelationships({ registry, analysisByFile });
    const symbolsById = registry.symbolsByInstanceId;
    const targetByCaller = new Map(
        result.records
            .filter((record) => record.type === 'CALLS')
            .map((record) => [
                symbolsById.get(record.sourceInstanceId || '')?.qualifiedName,
                symbolsById.get(record.targetInstanceId || '')?.qualifiedName,
            ] as const),
    );

    assert.equal(targetByCaller.get('typed'), 'Service.run');
    assert.equal(targetByCaller.get('inherited'), 'Base.ping');
    assert.equal(targetByCaller.get('overridden'), 'Child.run');
});

test('resolvePythonRelationships retains exact class identities through inherited method lookup', async () => {
    const { registry, analysisByFile } = await buildAnalyzedPythonRegistry({
        'pkg/first.py': [
            'class Base:',
            '    def method(self): pass',
            'class Child(Base):',
            '    def run(self):',
            '        self.method()',
            '    def run_class(cls):',
            '        cls.method()',
        ].join('\n'),
        'pkg/second.py': [
            'class Base:',
            '    def method(self): pass',
            'class Child(Base):',
            '    def run(self):',
            '        self.method()',
        ].join('\n'),
        'app.py': [
            'from pkg.first import Child as First',
            'from pkg.second import Child as Second',
            'def typed(first: First, second: Second):',
            '    first.method()',
            '    second.method()',
            'def allocated():',
            '    first = First()',
            '    first.method()',
            '    second = Second()',
            '    second.method()',
            'def class_receiver():',
            '    First.method()',
            '    Second.method()',
        ].join('\n'),
    });
    const result = resolvePythonRelationships({ registry, analysisByFile });

    assert.deepEqual(result.records.filter((record) => (
        registry.symbolsByInstanceId.get(record.targetInstanceId || '')?.name === 'method'
    )).map((record) => [
        record.file,
        record.span?.startLine,
        registry.symbolsByInstanceId.get(record.targetInstanceId || '')?.file,
    ]), [
        ['app.py', 4, 'pkg/first.py'],
        ['app.py', 5, 'pkg/second.py'],
        ['app.py', 8, 'pkg/first.py'],
        ['app.py', 10, 'pkg/second.py'],
        ['app.py', 12, 'pkg/first.py'],
        ['app.py', 13, 'pkg/second.py'],
        ['pkg/first.py', 5, 'pkg/first.py'],
        ['pkg/first.py', 7, 'pkg/first.py'],
        ['pkg/second.py', 5, 'pkg/second.py'],
    ]);
});

test('resolvePythonRelationships rejects ambiguous bases and cyclic inheritance with duplicate class names', async () => {
    const { registry, analysisByFile } = await buildAnalyzedPythonRegistry({
        'pkg/first.py': 'class Base:\n    def method(self): pass\n',
        'pkg/second.py': 'class Base:\n    def method(self): pass\n',
        'pkg/unknown.py': 'class Child(Base):\n    def run(self):\n        self.method()\n',
        'pkg/conflict.py': [
            'from .first import Base',
            'from .second import Base',
            'class Child(Base):',
            '    def run(self):',
            '        self.method()',
        ].join('\n'),
        'pkg/cycle.py': 'class Child(Loop):\n    def run(self):\n        self.method()\nclass Loop(Child): pass\n',
    });
    const result = resolvePythonRelationships({ registry, analysisByFile });

    assert.deepEqual(result.records, []);
});

test('resolvePythonRelationships propagates exact callbacks and callable-object origins', async () => {
    const { registry, analysisByFile } = await buildAnalyzedPythonRegistry({
        'src/app.py': [
            'class Handler:',
            '    def __call__(self): pass',
            '',
            'def target(): pass',
            '',
            'def invoke(cb):',
            '    cb()',
            '',
            'def entry():',
            '    invoke(target)',
            '    handler = Handler()',
            '    handler()',
        ].join('\n'),
    });
    const result = resolvePythonRelationships({ registry, analysisByFile });
    const symbolsById = registry.symbolsByInstanceId;

    const callbackClaim = [...(result.claimsByFile.get('src/app.py') ?? [])].find((claim) => (
        symbolsById.get(claim.sourceInstanceId || '')?.qualifiedName === 'invoke'
        && claim.proofSteps[0]?.subject === 'cb'
    ));
    assert.equal(callbackClaim?.decision, 'resolved');
    assert.equal(callbackClaim?.targetSymbol, 'target');
    assert.equal(callbackClaim?.resolutionAuthority, 'origin_flow');

    const callableObjectClaim = [...(result.claimsByFile.get('src/app.py') ?? [])].find((claim) => (
        symbolsById.get(claim.sourceInstanceId || '')?.qualifiedName === 'entry'
        && claim.proofSteps[0]?.subject === 'handler'
    ));
    assert.equal(callableObjectClaim?.decision, 'resolved');
    assert.equal(callableObjectClaim?.targetSymbol, 'Handler.__call__');
    assert.equal(callableObjectClaim?.resolutionAuthority, 'origin_flow');
});

test('resolvePythonRelationships fails closed for protocol-only dispatch and decorated callable rebinding', async () => {
    const { registry, analysisByFile } = await buildAnalyzedPythonRegistry({
        'src/app.py': [
            'from typing import Protocol',
            '',
            'class Runner(Protocol):',
            '    def run(self): ...',
            '',
            'class Impl:',
            '    def run(self): pass',
            '',
            'def use(value: Runner):',
            '    value.run()',
            '',
            'def replacement(): pass',
            '',
            'def replace(fn):',
            '    return replacement',
            '',
            '@replace',
            'def original(): pass',
            '',
            'def go():',
            '    original()',
        ].join('\n'),
    });
    const result = resolvePythonRelationships({ registry, analysisByFile });
    const symbolsById = registry.symbolsByInstanceId;

    for (const [callerName, calleeName] of [['use', 'run'], ['go', 'original']] as const) {
        assert.equal(result.records.some((record) => (
            record.type === 'CALLS'
            && symbolsById.get(record.sourceInstanceId || '')?.qualifiedName === callerName
        )), false, callerName);
        const claim = [...(result.claimsByFile.get('src/app.py') ?? [])].find((candidate) => (
            symbolsById.get(candidate.sourceInstanceId || '')?.qualifiedName === callerName
            && candidate.proofSteps[0]?.subject === calleeName
        ));
        assert.ok(claim, callerName);
        assert.notEqual(claim.decision, 'resolved', callerName);
        assert.equal(claim.relationshipType, 'REFERENCES', callerName);
    }
});

test('resolvePythonRelationships maps exact positional constructor arguments into parameter flow', async () => {
    const { registry, analysisByFile } = await buildAnalyzedPythonRegistry({
        'src/app.py': [
            'from typing import Any',
            '',
            'class Ledger:',
            '    def record(self): pass',
            '',
            'class Engine:',
            '    def __init__(self):',
            '        self.ledger = Ledger()',
            '',
            'class Services:',
            '    def __init__(self, ledger: Any):',
            '        self.ledger = ledger',
            '',
            'def consume(services: Services):',
            '    services.ledger.record()',
            '',
            'def entry():',
            '    engine = Engine()',
            '    services = Services(engine.ledger)',
            '    consume(services=services)',
        ].join('\n'),
    });
    const result = resolvePythonRelationships({ registry, analysisByFile });
    const claim = [...(result.claimsByFile.get('src/app.py') ?? [])].find((candidate) => (
        candidate.callSpan.startLine === 15 && candidate.proofSteps[0]?.subject === 'record'
    ));

    assert.equal(claim?.decision, 'resolved');
    assert.equal(claim?.targetSymbol, 'Ledger.record');
    assert.equal(claim?.resolutionAuthority, 'origin_flow');
    assert.equal(claim?.flowHops, 2);
    assert.equal(claim?.proofSteps.filter((step) => step.kind === 'flow_hop').length, 2);
});


test('async Python resolution yields after completed calls and preserves complete records and claims', async () => {
    const input = await buildAnalyzedPythonRegistry({
        'src/app.py': ['def target(): pass', 'def entry():', ...Array.from({ length: 130 }, () => '    target()')].join('\n'),
    });
    const expected = resolvePythonRelationships(input);
    let eventLoopRan = false;
    const eventLoopWork = new Promise<void>((resolve) => setImmediate(() => {
        eventLoopRan = true;
        resolve();
    }));
    const completed: number[] = [];
    let workerProgress = 90;
    const workerUpdates: number[] = [];
    const result = await resolvePythonRelationshipsAsync(input, {
        onProgress(progress) {
            assert.equal(progress.totalCalls, 130);
            assert.ok(progress.completedCalls > (completed.at(-1) ?? 0));
            completed.push(progress.completedCalls);
            const mapped = relationshipIndexingProgress(progress);
            assert.equal(mapped.current, progress.completedCalls);
            assert.equal(mapped.total, progress.totalCalls);
            // The supervised index worker retains monotonic progress and caps
            // it at 98 until candidate construction completes.
            workerProgress = Math.max(workerProgress, Math.min(98, Math.round(mapped.percentage)));
            workerUpdates.push(workerProgress);
            if (progress.completedCalls > 1) assert.equal(eventLoopRan, true);
        },
    });
    await eventLoopWork;
    assert.equal(eventLoopRan, true);
    assert.equal(completed[0], 1);
    assert.equal(completed.at(-1), 130);
    assert.ok(workerUpdates.some((progress) => progress > 90 && progress < 98));
    assert.equal(workerUpdates.at(-1), 98);
    assert.deepEqual(result, expected);
});

test('argument caches preserve different parameter positions and per-run input scope', async () => {
    const sources = {
        'src/app.py': [
            'def first(): pass',
            'def second(): pass',
            'def invoke(callback):',
            '    callback()',
            'def invoke_other(value, callback):',
            '    callback()',
            'def entry():',
            '    invoke(first)',
            '    invoke_other(None, second)',
        ].join('\n'),
    };
    const input = await buildAnalyzedPythonRegistry(sources);
    const result = resolvePythonRelationships(input);
    const targets = result.records.filter((record) => (
        record.type === 'CALLS' && record.resolutionAuthority === 'origin_flow'
    )).map((record) => [
        input.registry.symbolsByInstanceId.get(record.sourceInstanceId!)?.name,
        input.registry.symbolsByInstanceId.get(record.targetInstanceId!)?.name,
    ]);
    assert.deepEqual(targets.sort(), [['invoke', 'first'], ['invoke_other', 'second']]);

    const changedInput = await buildAnalyzedPythonRegistry({
        'src/app.py': sources['src/app.py'].replace('invoke(first)', 'invoke(second)'),
    });
    const changed = resolvePythonRelationships(changedInput);
    const invoke = changed.records.find((record) => (
        record.type === 'CALLS' && record.resolutionAuthority === 'origin_flow'
        && changedInput.registry.symbolsByInstanceId.get(record.sourceInstanceId!)?.name === 'invoke'
    ));
    assert.equal(changedInput.registry.symbolsByInstanceId.get(invoke?.targetInstanceId ?? '')?.name, 'second');
});

test('resolvePythonRelationships targets own and inherited __init__ and falls back to class when absent', async () => {
    const { registry, analysisByFile } = await buildAnalyzedPythonRegistry({
        'pkg/base.py': [
            'class Base:',
            '    def __init__(self, value):',
            '        self.value = value',
        ].join('\n'),
        'pkg/models.py': [
            'from pkg.base import Base',
            '',
            'class Inherited(Base):',
            '    pass',
            '',
            'class Own:',
            '    def __init__(self):',
            '        pass',
            '',
            'class Plain:',
            '    pass',
            '',
            'def build():',
            '    Base(1)',
            '    Inherited(2)',
            '    Own()',
            '    Plain()',
        ].join('\n'),
    });
    const result = resolvePythonRelationships({ registry, analysisByFile });
    const symbolsById = registry.symbolsByInstanceId;
    const calls = result.records
        .filter((record) => record.type === 'CALLS')
        .map((record) => [
            record.span?.startLine,
            symbolsById.get(record.targetInstanceId ?? '')?.file,
            symbolsById.get(record.targetInstanceId ?? '')?.qualifiedName,
            symbolsById.get(record.targetInstanceId ?? '')?.kind,
            record.confidence,
        ]);
    assert.deepEqual(calls, [
        [14, 'pkg/base.py', 'Base.__init__', 'method', 'low'],
        [15, 'pkg/base.py', 'Base.__init__', 'method', 'low'],
        [16, 'pkg/models.py', 'Own.__init__', 'method', 'high'],
        [17, 'pkg/models.py', 'Plain', 'class', 'low'],
    ]);
});

test('resolvePythonRelationships invalidates global-rebound module names while keeping read-only global declarations', async () => {
    const { registry, analysisByFile } = await buildAnalyzedPythonRegistry({
        'pkg/a.py': 'class R:\n    def save(self): pass\n',
        'pkg/b.py': 'class R:\n    def save(self): pass\n',
        'pkg/rebind_import.py': [
            'from pkg.a import R',
            'def setup():',
            '    global R',
            '    from pkg.b import R',
            'def use(x: R):',
            '    x.save()',
            'def call_it():',
            '    R()',
        ].join('\n'),
        'pkg/rebind_assign.py': [
            'from pkg.a import R',
            'def use(x: R):',
            '    x.save()',
            'def call_it():',
            '    R()',
            'def setup():',
            '    global R',
            '    R = object',
        ].join('\n'),
        'pkg/readonly_global.py': [
            'from pkg.a import R',
            'def setup():',
            '    global R',
            '    return R',
            'def use(x: R):',
            '    x.save()',
            'def call_it():',
            '    R()',
        ].join('\n'),
    });
    const result = resolvePythonRelationships({ registry, analysisByFile });
    const symbolsById = registry.symbolsByInstanceId;
    const calls = result.records
        .filter((record) => record.type === 'CALLS')
        .map((record) => [
            record.file,
            symbolsById.get(record.sourceInstanceId ?? '')?.qualifiedName,
            symbolsById.get(record.targetInstanceId ?? '')?.file,
            symbolsById.get(record.targetInstanceId ?? '')?.qualifiedName,
        ]);
    assert.deepEqual(calls, [
        ['pkg/readonly_global.py', 'use', 'pkg/a.py', 'R.save'],
        ['pkg/readonly_global.py', 'call_it', 'pkg/a.py', 'R'],
    ]);
});

test('resolvePythonRelationships resolves @overload implementations and fails closed on conflicting overload aliases', async () => {
    const { registry, analysisByFile } = await buildAnalyzedPythonRegistry({
        'pkg/other.py': 'def wrap(fn): return fn\n',
        'pkg/resp.py': [
            'from typing import overload, overload as ovl',
            'import typing as t',
            'class Response:',
            '    @overload',
            '    def __init__(self, body: str): ...',
            '    def __init__(self, body): pass',
            '    @overload',
            '    def replace(self, cls: type) -> "Response": ...',
            '    @overload',
            '    def replace(self, cls: None = None) -> "Response": ...',
            '    def replace(self, cls=None): pass',
            '    @ovl',
            '    def opts(self, a: int): ...',
            '    def opts(self, a): pass',
            '@t.overload',
            'def fn(x: int) -> int: ...',
            'def fn(x): return x',
            '@overload',
            'def stub_only(x: int) -> int: ...',
        ].join('\n'),
        'pkg/conflict.py': [
            'from typing import overload as ovl',
            'from pkg.other import wrap as ovl',
            '@ovl',
            'def cfn(x: int) -> int: ...',
            'def cfn(x): return x',
            'def use_local():',
            '    cfn(1)',
        ].join('\n'),
        'pkg/shadowed.py': [
            'from typing import overload as ovl',
            'def ovl(fn): return fn',
            '@ovl',
            'def sfn(x: int) -> int: ...',
            'def sfn(x): return x',
            'def use_local():',
            '    sfn(1)',
        ].join('\n'),
        'pkg/use.py': [
            'from pkg.resp import Response, fn, stub_only',
            'from pkg.conflict import cfn',
            'from pkg.shadowed import sfn',
            'def run():',
            '    fn(1)',
            '    stub_only(1)',
            '    cfn(1)',
            '    sfn(1)',
            '    r = Response("hi")',
            '    r.replace(cls=None)',
            '    r.opts(1)',
        ].join('\n'),
    });
    const result = resolvePythonRelationships({ registry, analysisByFile });
    const symbolsById = registry.symbolsByInstanceId;
    const calls = result.records
        .filter((record) => record.type === 'CALLS')
        .map((record) => [
            record.file,
            record.span?.startLine,
            symbolsById.get(record.targetInstanceId ?? '')?.file,
            symbolsById.get(record.targetInstanceId ?? '')?.qualifiedName,
        ]);
    assert.deepEqual(calls, [
        ['pkg/use.py', 5, 'pkg/resp.py', 'fn'],
        ['pkg/use.py', 9, 'pkg/resp.py', 'Response.__init__'],
        ['pkg/use.py', 10, 'pkg/resp.py', 'Response.replace'],
        ['pkg/use.py', 11, 'pkg/resp.py', 'Response.opts'],
    ]);
});

test('resolvePythonRelationships keeps the class target when custom __new__ or metaclass makes __init__ uncertain', async () => {
    const { registry, analysisByFile } = await buildAnalyzedPythonRegistry({
        'pkg/factory.py': [
            'class Redirecting:',
            '    def __new__(cls):',
            '        return 42',
            '    def __init__(self):',
            '        pass',
            'class BaseWithNew:',
            '    def __new__(cls):',
            '        return object.__new__(cls)',
            'class ChildInheritsNew(BaseWithNew):',
            '    def __init__(self):',
            '        pass',
            'class Meta(type):',
            '    def __call__(cls):',
            '        return None',
            'class MetaManaged(metaclass=Meta):',
            '    def __init__(self):',
            '        pass',
            'class Plain:',
            '    def __init__(self):',
            '        pass',
        ].join('\n'),
        'pkg/use.py': [
            'from pkg.factory import Redirecting, ChildInheritsNew, MetaManaged, Plain',
            'def run():',
            '    Redirecting()',
            '    ChildInheritsNew()',
            '    MetaManaged()',
            '    Plain()',
        ].join('\n'),
    });
    const result = resolvePythonRelationships({ registry, analysisByFile });
    const symbolsById = registry.symbolsByInstanceId;
    const calls = result.records
        .filter((record) => record.type === 'CALLS')
        .map((record) => [
            record.span?.startLine,
            symbolsById.get(record.targetInstanceId ?? '')?.qualifiedName,
            symbolsById.get(record.targetInstanceId ?? '')?.kind,
        ]);
    assert.deepEqual(calls, [
        [3, 'Redirecting', 'class'],
        [4, 'ChildInheritsNew', 'class'],
        [5, 'MetaManaged', 'class'],
        [6, 'Plain.__init__', 'method'],
    ]);
});

test('resolvePythonRelationships breaks cyclic field-origin flows without losing valid origins', async () => {
    const { registry, analysisByFile } = await buildAnalyzedPythonRegistry({
        'pkg/cyclic_fields.py': [
            'class Worker:',
            '    def execute(self):',
            '        return 1',
            'class Node:',
            '    def __init__(self):',
            '        self.handler = Worker()',
            '    def rebind_via_local(self):',
            '        prev = self.handler',
            '        self.handler = prev',
            '    def rebind_direct(self):',
            '        self.handler = self.handler',
            '    def mutual_a(self):',
            '        self.a = self.b',
            '    def mutual_b(self):',
            '        self.b = self.a',
            '    def nested_receiver_cycle(self):',
            '        self.loop = self',
            '        self.loop.loop = self.loop',
            '    def run(self):',
            '        self.handler.execute()',
            '        self.a.missing()',
            '        self.loop.missing()',
        ].join('\n'),
    });
    const result = resolvePythonRelationships({ registry, analysisByFile });
    const symbolsById = registry.symbolsByInstanceId;
    const callsFromRun = result.records
        .filter((record) => (
            record.type === 'CALLS'
            && symbolsById.get(record.sourceInstanceId ?? '')?.qualifiedName === 'Node.run'
        ))
        .map((record) => symbolsById.get(record.targetInstanceId ?? '')?.qualifiedName);
    assert.deepEqual(callsFromRun, ['Worker.execute']);
});

test('resolvePythonRelationships follows an unvisited sibling field when another receiver type is active', async () => {
    const { registry, analysisByFile } = await buildAnalyzedPythonRegistry({
        'pkg/multi_receiver_fields.py': [
            'class WorkerB:',
            '    def execute(self):',
            '        return 2',
            'class Base:',
            '    def copy_handler_to(self, child: "ChildA"):',
            '        bind(child, self)',
            'class ChildA(Base): pass',
            'class ChildB(Base):',
            '    def __init__(self):',
            '        self.handler = WorkerB()',
            'def bind(child: ChildA, peer):',
            '    child.handler = peer.handler',
            'def run_child_a(a: ChildA):',
            '    a.handler.execute()',
        ].join('\n'),
    });
    const result = resolvePythonRelationships({ registry, analysisByFile });
    const symbolsById = registry.symbolsByInstanceId;
    const callsFromChildA = result.records
        .filter((record) => (
            record.type === 'CALLS'
            && symbolsById.get(record.sourceInstanceId ?? '')?.qualifiedName === 'run_child_a'
        ))
        .map((record) => symbolsById.get(record.targetInstanceId ?? '')?.qualifiedName);
    // The outer lookup starts at ChildA alone. The self argument from Base
    // re-enters handler with both the active ChildA and the unvisited ChildB.
    assert.deepEqual(callsFromChildA, ['WorkerB.execute']);
    const childAClaim = [...(result.claimsByFile.get('pkg/multi_receiver_fields.py') ?? [])].find((claim) => (
        symbolsById.get(claim.sourceInstanceId ?? '')?.qualifiedName === 'run_child_a'
    ));
    assert.ok(childAClaim);
    assert.equal(childAClaim.decision, 'resolved');
    assert.equal(childAClaim.targetSymbol, 'WorkerB.execute');
    assert.deepEqual(childAClaim.proofSteps
        .filter((step) => step.kind === 'field_origin')
        .map((step) => [step.subject, step.span?.startLine]), [
        ['self.handler', 10],
        ['child.handler', 12],
    ]);
});

test('resolvePythonRelationships preserves independent field origins across multiple receiver types', async () => {
    const { registry, analysisByFile } = await buildAnalyzedPythonRegistry({
        'pkg/multi_receiver_fields.py': [
            'class WorkerB:',
            '    def execute(self):',
            '        return 2',
            'class Base:',
            '    def run(self):',
            '        self.handler.execute()',
            'class ChildA(Base):',
            '    def __init__(self, peer: "ChildB"):',
            '        self.handler = peer.handler',
            '    def cyclic(self):',
            '        prev = self.handler',
            '        self.handler = prev',
            'class ChildB(Base):',
            '    def __init__(self):',
            '        self.handler = WorkerB()',
            'def run_child_a(a: ChildA):',
            '    a.handler.execute()',
            'def run_base(b: Base):',
            '    b.handler.execute()',
        ].join('\n'),
    });
    const result = resolvePythonRelationships({ registry, analysisByFile });
    const symbolsById = registry.symbolsByInstanceId;
    const callsBySource = (sourceName: string) => result.records
        .filter((record) => (
            record.type === 'CALLS'
            && symbolsById.get(record.sourceInstanceId ?? '')?.qualifiedName === sourceName
        ))
        .map((record) => symbolsById.get(record.targetInstanceId ?? '')?.qualifiedName)
        .sort();
    assert.deepEqual(callsBySource('run_child_a'), ['WorkerB.execute']);
    assert.deepEqual(callsBySource('Base.run'), ['WorkerB.execute']);
    // ChildA's assignment flows through ChildB.handler -> WorkerB even when Base's polymorphic receiver includes both ChildA and ChildB
    const childAClaim = [...(result.claimsByFile.get('pkg/multi_receiver_fields.py') ?? [])].find((claim) => (
        symbolsById.get(claim.sourceInstanceId ?? '')?.qualifiedName === 'run_child_a'
    ));
    assert.equal(childAClaim?.decision, 'resolved');
    assert.equal(childAClaim?.targetSymbol, 'WorkerB.execute');
});

test('resolvePythonRelationships retains competing field origins reached through a parameter', async () => {
    const file = 'pkg/competing.py';
    const { registry, analysisByFile } = await buildAnalyzedPythonRegistry({
        [file]: [
            'class Later:',
            '    def execute(self): pass',
            'class First:',
            '    def __init__(self):',
            '        self.next_worker = Later()',
            '    def execute(self): pass',
            'class Node:',
            '    def __init__(self):',
            '        self.handler = First()',
            'def assign(node: Node, worker):',
            '    node.handler = worker',
            'def advance(a: Node):',
            '    assign(a, a.handler.next_worker)',
            'def run(a: Node):',
            '    a.handler.execute()',
        ].join('\n'),
    });
    const result = resolvePythonRelationships({ registry, analysisByFile });
    const claims = (result.claimsByFile.get(file) ?? []).filter((claim) =>
        registry.symbolsByInstanceId.get(claim.sourceInstanceId ?? '')?.qualifiedName === 'run');
    assert.deepEqual(claims.map((claim) => claim.decision), ['ambiguous']);
});
