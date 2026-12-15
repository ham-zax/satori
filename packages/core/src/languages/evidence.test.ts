import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildSymbolRegistry } from '../symbols/registry';
import { writeRelationshipSidecar, writeSymbolRegistrySidecar } from '../symbols/sidecar';
import { SYMBOL_REGISTRY_SCHEMA_VERSION, type SymbolRecord, type SymbolRegistryManifest } from '../symbols/contracts';
import { computeLanguageCapabilityEvidence, resolveLanguageCapabilityEvidence } from './evidence';

test('language capability evidence combines declarations with observed registry and relationship state', () => {
    const summary = computeLanguageCapabilityEvidence({
        searchable: true,
        registryStatus: 'compatible',
        relationshipStatus: 'compatible',
        files: [
            { language: 'typescript', definitionStatus: 'definitions_present' },
            { language: 'typescript', definitionStatus: 'definition_free' },
            { language: 'go', definitionStatus: 'definitions_present' },
            { language: 'markdown', definitionStatus: 'definition_free' },
        ],
        symbols: [
            { language: 'typescript', kind: 'file', file: 'src/a.ts' },
            { language: 'typescript', kind: 'function', file: 'src/a.ts' },
            { language: 'go', kind: 'function', file: 'main.go' },
        ],
    });

    assert.equal(summary.basis, 'language_declarations_and_navigation_sidecars');
    assert.equal(summary.registryEvidence, 'compatible');
    assert.equal(summary.relationshipEvidence, 'compatible');
    assert.deepEqual(summary.languages.map((entry) => entry.language), ['go', 'text', 'typescript']);

    const typescript = summary.languages[2];
    assert.equal(typescript.declaredClaim, 'type_receiver_aware');
    assert.equal(typescript.indexedFileCount, 2);
    assert.deepEqual(typescript.symbolEvidence, {
        eligibleFiles: 1,
        filesWithNonFileSymbols: 1,
        definitionBearingFiles: 1,
        definitionFreeFiles: 1,
        structurallyUnavailableFiles: 0,
        status: 'symbol_rich',
    });
    assert.deepEqual(typescript.capabilities, {
        semanticSearch: 'ready',
        exactSymbol: 'ready',
        outline: 'ready',
        callGraph: 'ready',
    });
    assert.deepEqual(typescript.degradationReasons, []);

    const go = summary.languages[0];
    assert.equal(go.declaredClaim, 'calls_v0');
    assert.equal(go.capabilities.exactSymbol, 'ready');
    assert.equal(go.capabilities.outline, 'ready');
    assert.equal(go.capabilities.callGraph, 'ready');
    assert.equal(go.relationshipEvidence, 'compatible');
    assert.deepEqual(go.degradationReasons, []);

    const text = summary.languages[1];
    assert.equal(text.declaredClaim, 'search_only');
    assert.deepEqual(text.symbolEvidence, {
        eligibleFiles: 0,
        filesWithNonFileSymbols: 0,
        definitionBearingFiles: 0,
        definitionFreeFiles: 0,
        structurallyUnavailableFiles: 0,
        status: 'search_only',
    });
    assert.equal(text.capabilities.semanticSearch, 'ready');
    assert.equal(text.capabilities.exactSymbol, 'not_applicable');
    assert.equal(text.capabilities.outline, 'not_applicable');
    assert.equal(text.capabilities.callGraph, 'not_applicable');
});

test('provider coverage degrades call-graph readiness without disabling searchable symbols', () => {
    const unavailable = computeLanguageCapabilityEvidence({
        searchable: true,
        registryStatus: 'compatible',
        relationshipStatus: 'compatible',
        files: [{ language: 'typescript', definitionStatus: 'definitions_present' }],
        symbols: [{ language: 'typescript', kind: 'function', file: 'src/run.ts' }],
        providerCoverage: [{
            language: 'typescript',
            providerId: 'satori-typescript-compiler',
            providerVersion: 'ts-compiler-v7',
            status: 'unavailable',
            sourceFileCount: 1,
            analyzedSourceFileCount: 0,
            failureReason: 'provider_failure',
            failureMessage: 'fixture compiler failure',
        }],
    });
    const unavailableTypeScript = unavailable.languages[0];
    assert.equal(unavailableTypeScript.capabilities.semanticSearch, 'ready');
    assert.equal(unavailableTypeScript.capabilities.exactSymbol, 'ready');
    assert.equal(unavailableTypeScript.capabilities.callGraph, 'unavailable');
    assert.deepEqual(unavailableTypeScript.degradationReasons, [
        'relationship_provider_unavailable:satori-typescript-compiler',
    ]);

    const degraded = computeLanguageCapabilityEvidence({
        searchable: true,
        registryStatus: 'compatible',
        relationshipStatus: 'compatible',
        files: [{ language: 'go', definitionStatus: 'definitions_present' }],
        symbols: [{ language: 'go', kind: 'function', file: 'main.go' }],
        providerCoverage: [{
            language: 'go',
            providerId: 'fixture-go',
            providerVersion: 'v1',
            status: 'degraded',
            sourceFileCount: 2,
            analyzedSourceFileCount: 1,
            skippedFiles: [{ path: 'generated.go', reason: 'source_too_large', bytes: 2_000_000 }],
        }],
    });
    const degradedGo = degraded.languages[0];
    assert.equal(degradedGo.capabilities.semanticSearch, 'ready');
    assert.equal(degradedGo.capabilities.callGraph, 'degraded');
    assert.deepEqual(degradedGo.degradationReasons, [
        'relationship_provider_degraded:fixture-go',
    ]);
});

test('Go call graph evidence requires compatible Publication relationship navigation', () => {
    const summary = computeLanguageCapabilityEvidence({
        searchable: true,
        registryStatus: 'compatible',
        relationshipStatus: 'missing',
        files: [{ language: 'go', definitionStatus: 'definitions_present' }],
        symbols: [{ language: 'go', kind: 'function', file: 'main.go' }],
    });

    const go = summary.languages[0];
    assert.equal(go.declaredClaim, 'calls_v0');
    assert.equal(go.relationshipEvidence, 'missing');
    assert.equal(go.capabilities.callGraph, 'unavailable');
    assert.deepEqual(go.degradationReasons, ['relationship_sidecar_missing']);
});

test('language capability evidence fails closed for unavailable sidecars and non-searchable lifecycle state', () => {
    const summary = computeLanguageCapabilityEvidence({
        searchable: false,
        registryStatus: 'compatible',
        relationshipStatus: 'incompatible',
        files: [{ language: 'python', definitionStatus: 'definitions_present' }],
        symbols: [{ language: 'python', kind: 'function' }],
    });

    assert.deepEqual(summary.languages[0].capabilities, {
        semanticSearch: 'unavailable',
        exactSymbol: 'unavailable',
        outline: 'unavailable',
        callGraph: 'unavailable',
    });
    assert.equal(summary.languages[0].relationshipEvidence, 'incompatible');
    assert.deepEqual(summary.languages[0].degradationReasons, [
        'index_not_searchable',
        'relationship_sidecar_incompatible',
    ]);
});

test('language capability evidence keeps recovered structural analysis degraded', () => {
    const summary = computeLanguageCapabilityEvidence({
        searchable: true,
        registryStatus: 'compatible',
        relationshipStatus: 'compatible',
        files: [
            { language: 'python', definitionStatus: 'definitions_present' },
            { language: 'python', definitionStatus: 'structural_unavailable' },
        ],
        symbols: [{ language: 'python', kind: 'function', file: 'src/healthy.py' }],
    });

    assert.deepEqual(summary.languages[0].symbolEvidence, {
        eligibleFiles: 2,
        filesWithNonFileSymbols: 1,
        definitionBearingFiles: 1,
        definitionFreeFiles: 0,
        structurallyUnavailableFiles: 1,
        status: 'mixed',
    });
    assert.equal(summary.languages[0].capabilities.exactSymbol, 'degraded');
    assert.equal(summary.languages[0].capabilities.callGraph, 'degraded');
    assert.deepEqual(summary.languages[0].degradationReasons, ['structural_evidence_unavailable']);
});

test('language capability evidence does not manufacture readiness without definitions or relationships', () => {
    const summary = computeLanguageCapabilityEvidence({
        searchable: true,
        registryStatus: 'compatible',
        relationshipStatus: 'missing',
        files: [
            { language: 'python', definitionStatus: 'definition_free' },
            { language: 'python', definitionStatus: 'definition_free' },
        ],
        symbols: [],
    });

    assert.deepEqual(summary.languages[0].symbolEvidence, {
        eligibleFiles: 0,
        filesWithNonFileSymbols: 0,
        definitionBearingFiles: 0,
        definitionFreeFiles: 2,
        structurallyUnavailableFiles: 0,
        status: 'unknown',
    });
    assert.equal(summary.languages[0].capabilities.exactSymbol, 'unavailable');
    assert.equal(summary.languages[0].capabilities.outline, 'unavailable');
    assert.equal(summary.languages[0].capabilities.callGraph, 'unavailable');
    assert.deepEqual(summary.languages[0].degradationReasons, [
        'definition_evidence_missing',
        'relationship_sidecar_missing',
    ]);
});

test('language capability evidence returns bounded global evidence when registry is unavailable', () => {
    const summary = computeLanguageCapabilityEvidence({
        searchable: false,
        registryStatus: 'missing',
        relationshipStatus: 'not_checked',
        files: [],
        symbols: [],
    });

    assert.equal(summary.registryEvidence, 'missing');
    assert.equal(summary.relationshipEvidence, 'not_checked');
    assert.deepEqual(summary.languages, []);
});

const EVIDENCE_MANIFEST_FILES = [
    { path: 'src/a.ts', hash: 'ha', language: 'typescript', symbolCount: 3, nonFileSymbolCount: 2, definitionStatus: 'definitions_present' },
    { path: 'src/b.ts', hash: 'hb', language: 'typescript', symbolCount: 1, nonFileSymbolCount: 0, definitionStatus: 'definitions_present' },
    { path: 'src/c.py', hash: 'hc', language: 'python', symbolCount: 1, nonFileSymbolCount: 0, definitionStatus: 'definition_free' },
    { path: 'main.go', hash: 'hg', language: 'go', symbolCount: 2, nonFileSymbolCount: 1, definitionStatus: 'definitions_present' },
    { path: 'README.md', hash: 'hm', language: 'markdown', symbolCount: 1, nonFileSymbolCount: 0, definitionStatus: 'definition_free' },
] as const;

const EVIDENCE_SYMBOLS: SymbolRecord[] = EVIDENCE_MANIFEST_FILES.flatMap((file) => {
    const base = {
        symbolKey: `${file.path}-file`,
        symbolInstanceId: `${file.path}-file-inst`,
        language: file.language,
        name: file.path,
        qualifiedName: file.path,
        label: file.path,
        file: file.path,
        span: { startLine: 1, endLine: 2 },
        parentQualifiedNamePath: [] as string[],
        fileHash: file.hash,
        extractorVersion: 'extractor-v1',
    };
    const records: SymbolRecord[] = [{ ...base, kind: 'file' }];
    for (let index = 0; index < file.nonFileSymbolCount; index += 1) {
        records.push({
            ...base,
            symbolKey: `${file.path}-kind-${index}`,
            symbolInstanceId: `${file.path}-inst-${index}`,
            kind: 'function',
            name: `fn${index}`,
            qualifiedName: `fn${index}`,
            label: `function fn${index}`,
        });
    }
    return records;
});

function evidenceManifest(enriched: boolean): SymbolRegistryManifest {
    return {
        schemaVersion: SYMBOL_REGISTRY_SCHEMA_VERSION,
        normalizedRootPath: '/repo',
        rootFingerprint: 'root-fingerprint',
        indexPolicyHash: 'policy-hash',
        languageRouterVersion: 'router-v1',
        extractorVersion: 'extractor-v1',
        relationshipVersion: 'relationships-v1',
        builtAt: '2026-07-11T00:00:00.000Z',
        files: EVIDENCE_MANIFEST_FILES.map((file) => enriched
            ? { ...file }
            : { path: file.path, hash: file.hash, language: file.language, symbolCount: file.symbolCount, definitionStatus: file.definitionStatus }),
    };
}

test('manifest-derived language capability evidence is deep-equal to the symbols-derived result without touching symbols', async () => {
    const legacy = computeLanguageCapabilityEvidence({
        searchable: true,
        registryStatus: 'compatible',
        relationshipStatus: 'compatible',
        files: evidenceManifest(false).files,
        symbols: EVIDENCE_SYMBOLS,
    });

    const manifestOnly = await resolveLanguageCapabilityEvidence({
        normalizedRootPath: '/repo',
        searchable: true,
        publicationId: 'pub-1',
        navigationRoot: '/unused/pub-1/navigation',
        registryRead: {
            status: 'ok',
            publicationId: 'pub-1',
            rootPath: '/unused/pub-1/navigation',
            manifestHash: 'hash',
            manifest: evidenceManifest(true),
            hasNonFileSymbolCounts: true,
        },
        relationshipsRead: { status: 'ok', manifest: { providerCoverage: [] } },
    });
    assert.deepEqual(manifestOnly, legacy);

    // Full read whose symbols getter throws: fast path must not access it.
    const registry = buildSymbolRegistry({ manifest: evidenceManifest(true), symbols: EVIDENCE_SYMBOLS });
    let accesses = 0;
    Object.defineProperty(registry, 'symbols', {
        enumerable: true,
        get() { accesses += 1; throw new Error('bulk materialization'); },
    });
    const fromFullRead = await resolveLanguageCapabilityEvidence({
        normalizedRootPath: '/repo',
        searchable: true,
        publicationId: 'pub-1',
        navigationRoot: '/unused/pub-1/navigation',
        registryRead: {
            status: 'ok',
            publicationId: 'pub-1',
            rootPath: '/unused/pub-1/navigation',
            manifestHash: 'hash',
            registry,
            warnings: [],
        },
        relationshipsRead: { status: 'ok', manifest: { providerCoverage: [] } },
    });
    assert.equal(accesses, 0);
    assert.deepEqual(fromFullRead, legacy);
});

test('resolveLanguageCapabilityEvidence falls back to symbols for legacy manifests without counts', async () => {
    const registry = buildSymbolRegistry({ manifest: evidenceManifest(false), symbols: EVIDENCE_SYMBOLS });
    const legacySymbols = registry.symbols;
    let accesses = 0;
    Object.defineProperty(registry, 'symbols', {
        enumerable: true,
        get() { accesses += 1; return legacySymbols; },
    });
    const summary = await resolveLanguageCapabilityEvidence({
        normalizedRootPath: '/repo',
        searchable: true,
        publicationId: 'pub-1',
        navigationRoot: '/unused/pub-1/navigation',
        registryRead: {
            status: 'ok',
            publicationId: 'pub-1',
            rootPath: '/unused/pub-1/navigation',
            manifestHash: 'hash',
            registry,
            warnings: [],
        },
        relationshipsRead: { status: 'ok', manifest: { providerCoverage: [] } },
    });
    assert.ok(accesses > 0);
    assert.deepEqual(summary, computeLanguageCapabilityEvidence({
        searchable: true,
        registryStatus: 'compatible',
        relationshipStatus: 'compatible',
        files: evidenceManifest(false).files,
        symbols: EVIDENCE_SYMBOLS,
    }));
});

test('resolveLanguageCapabilityEvidence binds relationship evidence to the compatible registry generation', async () => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-language-evidence-'));
    const normalizedRootPath = '/repo';
    const common = {
        language: 'typescript',
        file: 'src/run.ts',
        fileHash: 'file-hash',
        extractorVersion: 'extractor-v1',
        parentQualifiedNamePath: [],
    };
    const symbols: SymbolRecord[] = [{
        ...common,
        symbolKey: 'file-key',
        symbolInstanceId: 'file-instance',
        kind: 'file',
        name: 'run.ts',
        qualifiedName: 'src/run.ts',
        label: 'src/run.ts',
        span: { startLine: 1, endLine: 3 },
    }, {
        ...common,
        symbolKey: 'run-key',
        symbolInstanceId: 'run-instance',
        kind: 'function',
        name: 'run',
        qualifiedName: 'run',
        label: 'function run',
        span: { startLine: 1, endLine: 3 },
    }];
    const files = [{
        path: 'src/run.ts',
        hash: 'file-hash',
        language: 'typescript',
        symbolCount: 2,
        definitionStatus: 'definitions_present' as const,
    }];
    const registry = buildSymbolRegistry({
        manifest: {
            schemaVersion: SYMBOL_REGISTRY_SCHEMA_VERSION,
            normalizedRootPath,
            rootFingerprint: 'root-fingerprint',
            indexPolicyHash: 'policy-hash',
            languageRouterVersion: 'router-v1',
            extractorVersion: 'extractor-v1',
            relationshipVersion: 'relationships-v1',
            builtAt: '2026-07-11T00:00:00.000Z',
            files,
        },
        symbols,
    });

    try {
        const publicationId = 'publication-test';
        const navigationRoot = path.join(stateRoot, publicationId, 'navigation');
        const written = await writeSymbolRegistrySidecar({ navigationRoot, registry });
        await writeRelationshipSidecar({
            navigationRoot,
            normalizedRootPath,
            symbolRegistryManifestHash: written.manifestHash,
            relationshipVersion: 'relationships-v1',
            builtAt: '2026-07-11T00:00:00.000Z',
            files,
            records: [],
        });

        const summary = await resolveLanguageCapabilityEvidence({
            normalizedRootPath,
            publicationId,
            navigationRoot,
            searchable: true,
        });
        assert.equal(summary.relationshipEvidence, 'compatible');
        assert.equal(summary.languages[0].language, 'typescript');
        assert.equal(summary.languages[0].capabilities.callGraph, 'ready');
    } finally {
        fs.rmSync(stateRoot, { recursive: true, force: true });
    }
});

test('resolveLanguageCapabilityEvidence reuses pre-read relationship state without reading relationship shards', async () => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-language-evidence-preread-'));
    const normalizedRootPath = '/repo';
    const common = {
        language: 'typescript',
        file: 'src/run.ts',
        fileHash: 'file-hash',
        extractorVersion: 'extractor-v1',
        parentQualifiedNamePath: [],
    };
    const symbols: SymbolRecord[] = [{
        ...common,
        symbolKey: 'file-key',
        symbolInstanceId: 'file-instance',
        kind: 'file',
        name: 'run.ts',
        qualifiedName: 'src/run.ts',
        label: 'src/run.ts',
        span: { startLine: 1, endLine: 3 },
    }, {
        ...common,
        symbolKey: 'run-key',
        symbolInstanceId: 'run-instance',
        kind: 'function',
        name: 'run',
        qualifiedName: 'run',
        label: 'function run',
        span: { startLine: 1, endLine: 3 },
    }];
    const files = [{
        path: 'src/run.ts',
        hash: 'file-hash',
        language: 'typescript',
        symbolCount: 2,
        definitionStatus: 'definitions_present' as const,
    }];
    const registry = buildSymbolRegistry({
        manifest: {
            schemaVersion: SYMBOL_REGISTRY_SCHEMA_VERSION,
            normalizedRootPath,
            rootFingerprint: 'root-fingerprint',
            indexPolicyHash: 'policy-hash',
            languageRouterVersion: 'router-v1',
            extractorVersion: 'extractor-v1',
            relationshipVersion: 'relationships-v1',
            builtAt: '2026-07-11T00:00:00.000Z',
            files,
        },
        symbols,
    });

    try {
        const publicationId = 'publication-preread';
        const navigationRoot = path.join(stateRoot, publicationId, 'navigation');
        const written = await writeSymbolRegistrySidecar({ navigationRoot, registry });
        await writeRelationshipSidecar({
            navigationRoot,
            normalizedRootPath,
            symbolRegistryManifestHash: written.manifestHash,
            relationshipVersion: 'relationships-v1',
            builtAt: '2026-07-11T00:00:00.000Z',
            files,
            records: [],
        });

        const fromDisk = await resolveLanguageCapabilityEvidence({
            normalizedRootPath,
            publicationId,
            navigationRoot,
            searchable: true,
        });
        assert.equal(fromDisk.relationshipEvidence, 'compatible');
        assert.equal(fromDisk.languages[0].capabilities.callGraph, 'ready');

        // With the relationship sidecar gone, only a caller-supplied read can
        // still report compatible relationship evidence.
        fs.rmSync(path.join(navigationRoot, 'relationships'), { recursive: true, force: true });

        const withoutPreRead = await resolveLanguageCapabilityEvidence({
            normalizedRootPath,
            publicationId,
            navigationRoot,
            searchable: true,
        });
        assert.equal(withoutPreRead.relationshipEvidence, 'missing');
        assert.equal(withoutPreRead.languages[0].capabilities.callGraph, 'unavailable');

        const fromPreRead = await resolveLanguageCapabilityEvidence({
            normalizedRootPath,
            publicationId,
            navigationRoot,
            searchable: true,
            relationshipsRead: { status: 'ok', manifest: { providerCoverage: [] } },
        });
        assert.deepEqual(fromPreRead, fromDisk);
    } finally {
        fs.rmSync(stateRoot, { recursive: true, force: true });
    }
});
