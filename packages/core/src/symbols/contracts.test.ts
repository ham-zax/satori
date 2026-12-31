import test from 'node:test';
import assert from 'node:assert/strict';
import {
    RELATIONSHIP_FILE_CONTRIBUTION_SCHEMA_VERSION,
    RELATIONSHIP_MANIFEST_SCHEMA_VERSION,
    SYMBOL_KINDS,
    SYMBOL_REGISTRY_SCHEMA_VERSION,
    canonicalizeSymbolSpanForHash,
    isRelationshipManifest,
    isSymbolKind,
    isSymbolRegistryManifest,
} from './contracts';
import type {
    RelationshipManifest,
    SymbolRecord,
    SymbolRegistryManifest,
} from './contracts';

test('symbol contract exports stable schema versions and validates registry manifests', () => {
    assert.equal(SYMBOL_REGISTRY_SCHEMA_VERSION, 'symbol_registry_v3');

    const manifest: SymbolRegistryManifest = {
        schemaVersion: SYMBOL_REGISTRY_SCHEMA_VERSION,
        normalizedRootPath: '/repo',
        rootFingerprint: 'root-fp',
        indexPolicyHash: 'policy-hash',
        languageRouterVersion: 'router-v1',
        extractorVersion: 'extractor-v1',
        relationshipVersion: 'relationship-v1',
        builtAt: '2026-06-17T00:00:00.000Z',
        files: [{
            path: 'src/app.ts',
            hash: 'file-hash',
            language: 'typescript',
            symbolCount: 2,
            definitionStatus: 'definitions_present',
        }],
    };

    assert.equal(isSymbolRegistryManifest(manifest), true);
    assert.equal(isSymbolRegistryManifest({ ...manifest, schemaVersion: 'wrong' }), false);
    assert.equal(isSymbolRegistryManifest({
        ...manifest,
        files: [{ ...manifest.files[0], definitionStatus: undefined }],
    }), false);
    assert.equal(isSymbolRegistryManifest({ ...manifest, files: [{ path: 'src/app.ts' }] }), false);
});

test('symbol contract models stable and exact symbol identity separately', () => {
    const symbol: SymbolRecord = {
        symbolKey: 'sym-key',
        symbolInstanceId: 'sym-instance',
        language: 'typescript',
        kind: 'file',
        name: 'app.ts',
        qualifiedName: 'src/app.ts',
        label: 'src/app.ts',
        file: 'src/app.ts',
        span: {
            startLine: 1,
            endLine: 40,
        },
        parentQualifiedNamePath: [],
        fileHash: 'file-hash',
        extractorVersion: 'extractor-v1',
    };

    assert.equal(symbol.kind, 'file');
    assert.deepEqual(symbol.parentQualifiedNamePath, []);
});

test('canonicalizeSymbolSpanForHash omits absent optional fields and preserves field order', () => {
    assert.equal(
        canonicalizeSymbolSpanForHash({
            startLine: 1,
            endLine: 2,
            startByte: undefined,
            endByte: 20,
            startColumn: undefined,
            endColumn: 4,
        }),
        '{"startLine":1,"endLine":2,"endByte":20,"endColumn":4}'
    );
});

test('relationship manifest validates compatibility anchor', () => {
    assert.equal(RELATIONSHIP_MANIFEST_SCHEMA_VERSION, 'relationship_v5');
    assert.equal(RELATIONSHIP_FILE_CONTRIBUTION_SCHEMA_VERSION, 'relationship_file_contribution_v6');

    const manifest: RelationshipManifest = {
        schemaVersion: RELATIONSHIP_MANIFEST_SCHEMA_VERSION,
        fileContributionSchemaVersion: RELATIONSHIP_FILE_CONTRIBUTION_SCHEMA_VERSION,
        symbolRegistryManifestHash: 'registry-manifest-hash',
        relationshipVersion: 'relationship-v1',
        builtAt: '2026-06-17T00:00:00.000Z',
        providerCoverage: [],
        files: [{
            path: 'src/app.ts',
            hash: 'file-hash',
            shardPath: 'relationships/by-file/app.json',
            relationshipCount: 0,
            analysisEvidencePresent: true,
        }],
    };

    assert.equal(isRelationshipManifest(manifest), true);
    assert.equal(isRelationshipManifest({ ...manifest, symbolRegistryManifestHash: '' }), false);
    assert.equal(isRelationshipManifest({ ...manifest, schemaVersion: 'relationship_v1' }), false);
    assert.equal(isRelationshipManifest({ ...manifest, schemaVersion: 'relationship_v4' }), false);
    assert.equal(isRelationshipManifest({
        ...manifest,
        fileContributionSchemaVersion: 'relationship_file_contribution_v3',
    }), false);
    assert.equal(isRelationshipManifest({
        ...manifest,
        fileContributionSchemaVersion: 'relationship_file_contribution_v5',
    }), false);
    assert.equal(isRelationshipManifest({ ...manifest, files: [] }), true);
    assert.equal(isRelationshipManifest({ ...manifest, files: [{ ...manifest.files[0], relationshipCount: -1 }] }), false);

    const validSha256 = 'a'.repeat(64);
    assert.equal(isRelationshipManifest({
        ...manifest,
        files: [{ ...manifest.files[0], shardBytes: 128, shardSha256: validSha256 }],
    }), true);
    // Reject half-populated or malformed checksum metadata.
    assert.equal(isRelationshipManifest({
        ...manifest,
        files: [{ ...manifest.files[0], shardBytes: 128 }],
    }), false);
    assert.equal(isRelationshipManifest({
        ...manifest,
        files: [{ ...manifest.files[0], shardSha256: validSha256 }],
    }), false);
    assert.equal(isRelationshipManifest({
        ...manifest,
        files: [{ ...manifest.files[0], shardBytes: -1, shardSha256: validSha256 }],
    }), false);
    assert.equal(isRelationshipManifest({
        ...manifest,
        files: [{ ...manifest.files[0], shardBytes: 128, shardSha256: 'A'.repeat(64) }],
    }), false);
    assert.equal(isRelationshipManifest({
        ...manifest,
        files: [{ ...manifest.files[0], shardBytes: 128, shardSha256: 'not-hex' }],
    }), false);
});

test('symbol kinds have one canonical runtime contract', () => {
    assert.equal(SYMBOL_KINDS.includes('property'), true);
    assert.equal(isSymbolKind('method'), true);
    assert.equal(isSymbolKind('procedure'), false);
});

test('symbol registry manifest validates nonFileSymbolCount when present and permits legacy absence', () => {
    const base: SymbolRegistryManifest = {
        schemaVersion: SYMBOL_REGISTRY_SCHEMA_VERSION,
        normalizedRootPath: '/repo',
        rootFingerprint: 'root-fp',
        indexPolicyHash: 'policy-hash',
        languageRouterVersion: 'router-v1',
        extractorVersion: 'extractor-v1',
        relationshipVersion: 'relationship-v1',
        builtAt: '2026-06-17T00:00:00.000Z',
        files: [{
            path: 'src/app.ts',
            hash: 'file-hash',
            language: 'typescript',
            symbolCount: 3,
            definitionStatus: 'definitions_present',
        }],
    };
    const withCount = (value: unknown) => ({
        ...base,
        files: [{ ...base.files[0], nonFileSymbolCount: value }],
    });
    // Absent stays valid for legacy publications.
    assert.equal(isSymbolRegistryManifest(base), true);
    assert.equal(isSymbolRegistryManifest(withCount(undefined)), true);
    assert.equal(isSymbolRegistryManifest(withCount(0)), true);
    assert.equal(isSymbolRegistryManifest(withCount(3)), true);
    // Malformed or impossible counts fail closed.
    assert.equal(isSymbolRegistryManifest(withCount(4)), false);
    assert.equal(isSymbolRegistryManifest(withCount(-1)), false);
    assert.equal(isSymbolRegistryManifest(withCount(1.5)), false);
    assert.equal(isSymbolRegistryManifest(withCount('1')), false);
    assert.equal(isSymbolRegistryManifest(withCount(null)), false);
});

test('published structural outcomes validate reasons and permit absent legacy evidence', async () => {
    const { isPublishedStructuralOutcome } = await import('./contracts.js');
    for (const outcome of [{}, { structuralStatus: 'complete' },
        { structuralStatus: 'recovered', structuralReason: 'syntax_error' },
        { structuralStatus: 'recovered', structuralReason: 'parser_unavailable' },
        { structuralStatus: 'unsupported', structuralReason: 'unsupported_language' },
    ]) assert.equal(isPublishedStructuralOutcome(outcome), true);
    for (const outcome of [{ structuralStatus: 'complete', structuralReason: 'syntax_error' },
        { structuralStatus: 'recovered' }, { structuralStatus: 'recovered', structuralReason: 'made_up' },
        { structuralStatus: 'unsupported', structuralReason: 'syntax_error' }, { structuralReason: 'syntax_error' },
    ]) assert.equal(isPublishedStructuralOutcome(outcome), false);
});
