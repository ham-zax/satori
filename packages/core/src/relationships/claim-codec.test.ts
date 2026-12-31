import assert from 'node:assert/strict';
import test from 'node:test';

import {
    COMPACT_RESOLUTION_CLAIMS_VERSION,
    compactTableHasDependencyPrefix,
    compactTableMatchesChangedFiles,
    decodeWorkerClaimsMap,
    decodeWorkerClaimsTables,
    dependencyTargetFilesFromCompactTable,
    encodeWorkerClaimsMap,
    extractResolvedCallClaimsFromCompactTable,
    packCompactResolutionClaims,
    shardClaimKeysFromCompactTable,
    unpackCompactResolutionClaims,
} from './claim-codec';
import { shardClaimKeys } from '../navigation/snapshot-writer';
import { MAX_PYTHON_FLOW_HOPS, NATIVE_PYTHON_PROVIDER_ID, type ResolutionClaim } from './resolution';
import { decodeRelationshipAnalysisEvidence } from '../symbols/sidecar-validators';
import { serializeRelationshipAnalysisEvidenceForShard } from './shard-format';

const callSpan = {
    startLine: 10,
    endLine: 10,
    startByte: 200,
    endByte: 215,
    startColumn: 4,
    endColumn: 19,
};

const targetSpan = {
    startLine: 2,
    endLine: 4,
    startByte: 18,
    endByte: 76,
    startColumn: 0,
    endColumn: 1,
};

function unsupportedClaim(overrides: Partial<ResolutionClaim> = {}): ResolutionClaim {
    return {
        providerId: 'satori-typescript-compiler',
        providerVersion: 'typescript-compiler-v1',
        environmentConfigId: 'typescript:7.1.1-rc:configured:abc123',
        sourceFile: 'src/app.ts',
        sourceInstanceId: 'sym_caller_1',
        callSpan,
        observation: {
            kind: 'call',
            calleeName: 'push',
            calleeText: 'items.push',
            receiverText: 'items',
            receiverType: 'Array',
            construct: 'typed_member_call',
            candidates: [],
        },
        decision: 'unresolved',
        relationshipType: 'REFERENCES',
        resolutionAuthority: 'unsupported',
        proofSteps: [{ kind: 'unresolved_dependency', subject: 'target_not_indexable' }],
        dependencyKeys: ['typescript-unsupported'],
        flowHops: 0,
        ...overrides,
    };
}

function resolvedClaim(overrides: Partial<ResolutionClaim> = {}): ResolutionClaim {
    return {
        providerId: 'satori-typescript-compiler',
        providerVersion: 'typescript-compiler-v1',
        environmentConfigId: 'typescript:7.1.1-rc:configured:abc123',
        sourceFile: 'src/app.ts',
        sourceInstanceId: 'sym_caller_1',
        targetInstanceId: 'sym_target_1',
        targetSymbol: 'Worker.run',
        callSpan,
        observation: {
            kind: 'call',
            calleeName: 'run',
            calleeText: 'worker.run',
            receiverText: 'worker',
            receiverType: 'Worker',
            construct: 'typed_member_call',
            candidates: [{
                file: 'src/worker.ts',
                span: targetSpan,
                name: 'run',
                qualifiedName: 'Worker.run',
                symbolInstanceId: 'sym_target_1',
            }],
        },
        decision: 'resolved',
        relationshipType: 'CALLS',
        resolutionAuthority: 'origin_flow',
        proofSteps: [
            { kind: 'call_site', subject: 'worker.run', span: callSpan },
            { kind: 'allocation_origin', subject: 'new Worker()', detail: 'assigned locally', span: targetSpan },
            { kind: 'flow_hop', subject: 'worker', span: callSpan, hop: 1 },
            { kind: 'exact_target_definition', subject: 'Worker.run', span: targetSpan },
        ],
        dependencyKeys: ['typescript-target:src/worker.ts:18:76'],
        flowHops: 1,
        ...overrides,
    };
}

test('compact claim codec losslessly round-trips unsupported, resolved, ambiguous, and JSX claims', () => {
    const jsxClaim: ResolutionClaim = {
        providerId: 'satori-typescript-compiler',
        providerVersion: 'typescript-compiler-v1',
        environmentConfigId: 'typescript:7.1.1-rc:configured:abc123',
        sourceFile: 'src/app.ts',
        sourceInstanceId: 'sym_view',
        targetInstanceId: 'sym_card',
        targetSymbol: 'Card',
        callSpan: { ...callSpan, startByte: 250, endByte: 258 },
        observation: {
            kind: 'call',
            calleeName: 'Card',
            calleeText: 'Card',
            construct: 'jsx_component',
            candidates: [{
                file: 'src/ui.tsx',
                span: targetSpan,
                name: 'Card',
                qualifiedName: 'Card',
                symbolInstanceId: 'sym_card',
            }],
        },
        decision: 'resolved',
        relationshipType: 'REFERENCES',
        resolutionAuthority: 'direct_binding',
        proofSteps: [
            { kind: 'call_site', subject: 'Card', span: { ...callSpan, startByte: 250, endByte: 258 } },
            { kind: 'exact_target_definition', subject: 'Card', span: targetSpan },
        ],
        dependencyKeys: ['typescript-target:src/ui.tsx:18:76'],
        flowHops: 0,
    };

    const ambiguousClaim: ResolutionClaim = {
        providerId: 'satori-typescript-compiler',
        providerVersion: 'typescript-compiler-v1',
        environmentConfigId: 'typescript:7.1.1-rc:configured:abc123',
        sourceFile: 'src/app.ts',
        callSpan: { ...callSpan, startByte: 300, endByte: 312 },
        observation: {
            kind: 'call',
            calleeName: 'exec',
            calleeText: 'exec',
            construct: 'direct_call',
            candidates: [
                { file: 'src/b.ts', span: targetSpan, name: 'exec', qualifiedName: 'exec' },
                { file: 'src/a.ts', span: targetSpan, name: 'exec', qualifiedName: 'exec', symbolInstanceId: 'sym_a' },
            ],
        },
        decision: 'ambiguous',
        relationshipType: 'REFERENCES',
        resolutionAuthority: 'ambiguous',
        proofSteps: [
            { kind: 'call_site', subject: 'exec', span: { ...callSpan, startByte: 300, endByte: 312 } },
            { kind: 'ambiguity', subject: 'multiple_overload_candidates', detail: '2 overloads' },
        ],
        dependencyKeys: ['typescript-target:src/b.ts:18:76', 'typescript-target:src/a.ts:18:76'],
        flowHops: 0,
    };

    const claims = [ambiguousClaim, unsupportedClaim(), resolvedClaim(), jsxClaim];
    const table = packCompactResolutionClaims('src/app.ts', claims);
    assert.ok(table);
    assert.equal(table.v, COMPACT_RESOLUTION_CLAIMS_VERSION);
    assert.equal(table.r.filter((row) => row[0] === 0).length, 1, 'unsupported claim uses tag-0 compact tuple');
    assert.equal(table.r.filter((row) => row[0] === 1).length, 3, 'other claims use tag-1 compact tuple');

    const jsonRoundTrip = JSON.parse(JSON.stringify(table));
    const unpacked = unpackCompactResolutionClaims('src/app.ts', jsonRoundTrip);
    assert.ok(unpacked);
    assert.equal(unpacked.length, 4);

    // Packing again produces byte-identical canonical JSON.
    const repacked = packCompactResolutionClaims('src/app.ts', unpacked);
    assert.deepEqual(repacked, table);

    // Worker IPC zero-copy buffer round-trip preserves exact order and values.
    const workerMap = new Map<string, readonly ResolutionClaim[]>([
        ['src/app.ts', claims],
        ['src/empty.ts', []],
    ]);
    const encoded = encodeWorkerClaimsMap(workerMap);
    assert.equal(encoded.byteOffset, 0);
    assert.equal(encoded.byteLength, encoded.buffer.byteLength, 'must be unpooled for safe ArrayBuffer transfer');
    const decoded = decodeWorkerClaimsMap(encoded);
    assert.deepEqual(decoded.get('src/empty.ts'), []);
    assert.deepEqual(decoded.get('src/app.ts'), claims);
});

test('compact claim codec rejects malformed tables, out-of-bounds indices, invalid spans, and Python hop overflow', () => {
    const validTable = packCompactResolutionClaims('src/app.ts', [unsupportedClaim(), resolvedClaim()])!;
    const tag0Idx = validTable.r.findIndex((row) => row[0] === 0);
    const tag1Idx = validTable.r.findIndex((row) => row[0] === 1);
    assert.ok(tag0Idx >= 0 && tag1Idx >= 0);
    const clone = () => JSON.parse(JSON.stringify(validTable)) as Record<string, unknown>;

    const invalidCases: Array<[string, unknown]> = [
        ['non-object', null],
        ['array', []],
        ['wrong version', { ...clone(), v: 2 }],
        ['extra top-level key', { ...clone(), extra: 1 }],
        ['empty string in dictionary', { ...clone(), d: ['', ...(validTable.d.slice(1))] }],
        ['non-string in dictionary', { ...clone(), d: [123, ...(validTable.d.slice(1))] }],
        ['unknown row tag', { ...clone(), r: [[9, 0, 1]] }],
        ['truncated tag-0 row', { ...clone(), r: [validTable.r[tag0Idx]!.slice(0, 10)] }],
        ['truncated tag-1 row', { ...clone(), r: [validTable.r[tag1Idx]!.slice(0, 20)] }],
        ['out-of-bounds dictionary index', (() => {
            const c = clone();
            const r0 = [...(c.r as unknown[][])[tag0Idx]!];
            r0[1] = 9999;
            c.r = [r0];
            return c;
        })()],
        ['negative dictionary index on required field', (() => {
            const c = clone();
            const r0 = [...(c.r as unknown[][])[tag0Idx]!];
            r0[1] = -1;
            c.r = [r0];
            return c;
        })()],
        ['invalid callSpan (endByte < startByte)', (() => {
            const c = clone();
            const r0 = [...(c.r as unknown[][])[tag0Idx]!];
            r0[7] = 50;
            r0[8] = 10;
            c.r = [r0];
            return c;
        })()],
        ['empty candidates array instead of 0 sentinel', (() => {
            const c = clone();
            const r1 = [...(c.r as unknown[][])[tag1Idx]!];
            r1[18] = [];
            c.r = [r1];
            return c;
        })()],
        ['empty proofSteps array', (() => {
            const c = clone();
            const r1 = [...(c.r as unknown[][])[tag1Idx]!];
            r1[22] = [];
            c.r = [r1];
            return c;
        })()],
        ['non-canonical resolved claim missing targetSymbol', (() => {
            const c = clone();
            const r1 = [...(c.r as unknown[][])[tag1Idx]!];
            r1[6] = -1;
            c.r = [r1];
            return c;
        })()],
    ];

    for (const [name, bad] of invalidCases) {
        assert.equal(unpackCompactResolutionClaims('src/app.ts', bad), undefined, `expected rejection for: ${name}`);
    }

    // Python flowHops bound must still be enforced when unpacking from compact tables.
    const pythonOverLimit = unsupportedClaim({
        providerId: NATIVE_PYTHON_PROVIDER_ID,
        resolutionAuthority: 'unresolved',
        flowHops: MAX_PYTHON_FLOW_HOPS + 1,
    });
    const packedPy = packCompactResolutionClaims('src/app.ts', [pythonOverLimit]);
    assert.ok(packedPy);
    assert.equal(unpackCompactResolutionClaims('src/app.ts', packedPy), undefined);
});

test('shard analysisEvidence decoder accepts both legacy resolutionClaims and compact resolutionClaimsTable, and rejects having both', () => {
    const claims = [unsupportedClaim(), resolvedClaim()];
    const evidence = {
        moduleBindings: [],
        callSites: [],
        receiverTypeBindings: [],
        resolutionClaims: claims,
    };

    const serialized = serializeRelationshipAnalysisEvidenceForShard('src/app.ts', evidence)!;
    assert.ok(serialized.resolutionClaimsTable);
    assert.equal(serialized.resolutionClaims, undefined);

    const decodedCompact = decodeRelationshipAnalysisEvidence('src/app.ts', JSON.parse(JSON.stringify(serialized)));
    assert.ok(decodedCompact);
    assert.equal(decodedCompact.resolutionClaims?.length, 2);

    const decodedLegacy = decodeRelationshipAnalysisEvidence('src/app.ts', JSON.parse(JSON.stringify(evidence)));
    assert.ok(decodedLegacy);
    assert.equal(decodedLegacy.resolutionClaims?.length, 2);

    // Mutually exclusive: containing both fields must be rejected.
    const both = {
        ...JSON.parse(JSON.stringify(serialized)),
        resolutionClaims: JSON.parse(JSON.stringify(claims)),
    };
    assert.equal(decodeRelationshipAnalysisEvidence('src/app.ts', both), undefined);

    // Cross-file claim source falls back to legacy array so shard-level sourceFile check still catches it.
    const crossFile = packCompactResolutionClaims('src/other.ts', claims);
    assert.equal(crossFile, undefined);
});

test('zero-materialization compact table helpers match materialized claim operations exactly', () => {
    const jsxResolved: ResolutionClaim = {
        ...resolvedClaim({
            relationshipType: 'REFERENCES',
            resolutionAuthority: 'direct_binding',
            targetInstanceId: 'sym_jsx',
            targetSymbol: 'Card',
            proofSteps: [
                { kind: 'call_site', subject: 'Card', span: callSpan },
                { kind: 'exact_target_definition', subject: 'Card', span: targetSpan },
            ],
            dependencyKeys: ['typescript-target:src/ui.tsx:18:76'],
            flowHops: 0,
        }),
        observation: {
            kind: 'call',
            calleeName: 'Card',
            calleeText: 'Card',
            construct: 'jsx_component',
            candidates: [{
                file: 'src/ui.tsx',
                span: targetSpan,
                name: 'Card',
                qualifiedName: 'Card',
                symbolInstanceId: 'sym_jsx',
            }],
        },
    };
    const claims = [unsupportedClaim(), resolvedClaim(), jsxResolved];
    const table = packCompactResolutionClaims('src/app.ts', claims)!;

    // Only resolved CALLS claims are extracted for admission (not unsupported or JSX REFERENCES).
    const extracted = extractResolvedCallClaimsFromCompactTable('src/app.ts', table);
    assert.equal(extracted.length, 1);
    assert.equal(extracted[0]!.targetInstanceId, 'sym_target_1');
    assert.equal(extracted[0]!.relationshipType, 'CALLS');

    // Locator keys match shardClaimKeys(unpacked) as a set.
    const unpacked = unpackCompactResolutionClaims('src/app.ts', table)!;
    assert.deepEqual(
        shardClaimKeysFromCompactTable(table).sort(),
        shardClaimKeys(unpacked).sort(),
    );

    // Dependency target files and prefix/changed-file queries match without unpacking.
    assert.deepEqual(
        dependencyTargetFilesFromCompactTable(table).sort(),
        ['src/ui.tsx', 'src/worker.ts'],
    );
    assert.equal(compactTableHasDependencyPrefix(table, 'typescript-target:src/worker.ts:'), true);
    assert.equal(compactTableHasDependencyPrefix(table, 'typescript-target:src/missing.ts:'), false);
    assert.equal(compactTableMatchesChangedFiles(table, new Set(['src/worker.ts'])), false);
    assert.equal(compactTableMatchesChangedFiles(table, new Set(['typescript-target'])), true);

    // Worker table decode keeps CompactResolutionClaimsTable packed.
    const encoded = encodeWorkerClaimsMap(new Map([['src/app.ts', claims]]), { canonicalOrder: true });
    const tables = decodeWorkerClaimsTables(encoded);
    const entry = tables.get('src/app.ts');
    assert.ok(entry && !Array.isArray(entry));
    assert.deepEqual(entry, table);
});
