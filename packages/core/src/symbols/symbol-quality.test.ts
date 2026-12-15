import test from 'node:test';
import assert from 'node:assert/strict';
import {
    computeSymbolQualitySummary,
    computeSymbolQualitySummaryFromRegistry,
    computeSymbolQualitySummaryFromSidecarRead,
    formatSymbolQualityMarker,
    isLanguageSymbolEligible,
    unknownSymbolQualitySummary,
} from './symbol-quality';
import type { SymbolRegistry } from './registry';
import type {
    ReadSymbolRegistryManifestSidecarResult,
    ReadSymbolRegistrySidecarResult,
} from './sidecar-reads';

test('typescript is symbol-eligible; markdown/json-style search_only are not', () => {
    assert.equal(isLanguageSymbolEligible('typescript'), true);
    assert.equal(isLanguageSymbolEligible('python'), true);
    // search_only claims in capability matrix
    assert.equal(isLanguageSymbolEligible('markdown'), false);
    assert.equal(isLanguageSymbolEligible('json'), false);
    assert.equal(isLanguageSymbolEligible('totally-unknown-lang'), null);
});

test('computeSymbolQualitySummary returns symbol_rich when most eligible files have non-file symbols', () => {
    const summary = computeSymbolQualitySummary({
        files: [
            { path: 'a.ts', language: 'typescript' },
            { path: 'b.ts', language: 'typescript' },
            { path: 'c.ts', language: 'typescript' },
            { path: 'd.ts', language: 'typescript' },
            { path: 'e.ts', language: 'typescript' },
        ],
        symbols: [
            { file: 'a.ts', kind: 'file' },
            { file: 'a.ts', kind: 'function' },
            { file: 'b.ts', kind: 'file' },
            { file: 'b.ts', kind: 'class' },
            { file: 'c.ts', kind: 'file' },
            { file: 'c.ts', kind: 'method' },
            { file: 'd.ts', kind: 'file' },
            { file: 'e.ts', kind: 'file' },
        ],
    });
    // 3/5 = 0.60 → symbol_rich
    assert.equal(summary.status, 'symbol_rich');
    assert.equal(summary.basis, 'symbol_registry');
    assert.equal(summary.evidenceAvailability, 'ready');
    assert.equal(summary.eligibleFiles, 5);
    assert.equal(summary.filesWithNonFileSymbols, 3);
    assert.equal(summary.fileOwnerOnlyFiles, 2);
    assert.equal(summary.nonFileSymbolCount, 3);
    assert.equal(summary.languages[0]?.language, 'typescript');
    assert.equal(summary.languages[0]?.status, 'symbol_rich');
    assert.match(summary.message, /symbol evidence/i);
});

test('computeSymbolQualitySummary returns mixed for partial coverage', () => {
    const summary = computeSymbolQualitySummary({
        files: [
            { path: 'a.ts', language: 'typescript' },
            { path: 'b.ts', language: 'typescript' },
            { path: 'c.ts', language: 'typescript' },
            { path: 'd.ts', language: 'typescript' },
            { path: 'e.ts', language: 'typescript' },
        ],
        symbols: [
            { file: 'a.ts', kind: 'file' },
            { file: 'a.ts', kind: 'function' },
            { file: 'b.ts', kind: 'file' },
            { file: 'c.ts', kind: 'file' },
            { file: 'd.ts', kind: 'file' },
            { file: 'e.ts', kind: 'file' },
        ],
    });
    // 1/5 = 0.20 → mixed
    assert.equal(summary.status, 'mixed');
    assert.equal(summary.filesWithNonFileSymbols, 1);
    assert.equal(summary.fileOwnerOnlyFiles, 4);
});

test('computeSymbolQualitySummary returns symbol_sparse for file-owner-only eligible files', () => {
    const summary = computeSymbolQualitySummary({
        files: [
            { path: 'a.ts', language: 'typescript' },
            { path: 'b.ts', language: 'typescript' },
            { path: 'c.ts', language: 'typescript' },
        ],
        symbols: [
            { file: 'a.ts', kind: 'file' },
            { file: 'b.ts', kind: 'file' },
            { file: 'c.ts', kind: 'file' },
        ],
    });
    assert.equal(summary.status, 'symbol_sparse');
    assert.equal(summary.eligibleFiles, 3);
    assert.equal(summary.filesWithNonFileSymbols, 0);
    assert.equal(summary.fileOwnerOnlyFiles, 3);
    assert.match(summary.message, /weak navigation/i);
});

test('computeSymbolQualitySummary returns search_only for search-only languages only', () => {
    const summary = computeSymbolQualitySummary({
        files: [
            { path: 'README.md', language: 'markdown' },
            { path: 'data.json', language: 'json' },
        ],
        symbols: [
            { file: 'README.md', kind: 'file' },
            { file: 'data.json', kind: 'file' },
        ],
    });
    assert.equal(summary.status, 'search_only');
    assert.equal(summary.eligibleFiles, 0);
    assert.equal(summary.fileOwnerOnlyFiles, 0);
    assert.notEqual(summary.status, 'symbol_sparse');
});

test('computeSymbolQualitySummary does not mark search_only repo as symbol_sparse when mixed with eligible empty', () => {
    const summary = computeSymbolQualitySummary({
        files: [
            { path: 'README.md', language: 'markdown' },
            { path: 'a.ts', language: 'typescript' },
        ],
        symbols: [
            { file: 'README.md', kind: 'file' },
            { file: 'a.ts', kind: 'file' },
        ],
    });
    // one eligible file-owner-only → ratio 0 → symbol_sparse (eligible exists)
    assert.equal(summary.status, 'symbol_sparse');
    assert.equal(summary.eligibleFiles, 1);
    assert.equal(summary.languages.find((entry) => entry.language === 'markdown')?.status, 'search_only');
});

test('computeSymbolQualitySummary returns unknown for empty files', () => {
    const summary = computeSymbolQualitySummary({ files: [], symbols: [] });
    assert.equal(summary.status, 'unknown');
    assert.equal(summary.eligibleFiles, 0);
});

test('unknownSymbolQualitySummary is stable', () => {
    const summary = unknownSymbolQualitySummary();
    assert.equal(summary.status, 'unknown');
    assert.equal(summary.basis, 'symbol_registry');
    assert.equal(summary.evidenceAvailability, 'missing');
    assert.equal(formatSymbolQualityMarker(summary), 'symbolQuality=unknown');
});

test('formatSymbolQualityMarker is deterministic compact form', () => {
    assert.equal(
        formatSymbolQualityMarker(computeSymbolQualitySummary({
            files: [{ path: 'a.ts', language: 'typescript' }],
            symbols: [{ file: 'a.ts', kind: 'file' }, { file: 'a.ts', kind: 'function' }],
        })),
        'symbolQuality=symbol_rich',
    );
});

test('published parser degradation stays visible with recovered symbols and legacy unknown evidence', () => {
    const summary = computeSymbolQualitySummary({
        files: [
            { path: 'complete.ts', language: 'typescript', structuralStatus: 'complete' },
            { path: 'recovered.ts', language: 'typescript', structuralStatus: 'recovered', structuralReason: 'syntax_error' },
            { path: 'empty.ts', language: 'typescript', structuralStatus: 'recovered', structuralReason: 'syntax_error' },
            { path: 'missing.py', language: 'python', structuralStatus: 'recovered', structuralReason: 'parser_unavailable' },
            { path: 'failed.go', language: 'go', structuralStatus: 'recovered', structuralReason: 'analysis_failure' },
            { path: 'readme.md', language: 'markdown', structuralStatus: 'unsupported', structuralReason: 'unsupported_language' },
            { path: 'legacy.ts', language: 'typescript' },
        ], symbols: [{ file: 'recovered.ts', kind: 'function' }],
    });
    assert.equal(summary.filesWithNonFileSymbols, 1);
    assert.deepEqual(summary.structuralAnalysis, {
        completeFiles: 1, recoveredFiles: 4, searchOnlyFiles: 1, unknownFiles: 1,
        reasons: [
            { reason: 'analysis_failure', files: 1 }, { reason: 'parser_unavailable', files: 1 },
            { reason: 'syntax_error', files: 2 },
        ],
    });
});

test('published coverage separates expected text-only files from recovery failures', () => {
    const files = [
        { path: 'docs/guide.md', language: 'markdown', structuralStatus: 'unsupported', structuralReason: 'unsupported_language' },
        { path: 'data/config.json', language: 'json', structuralStatus: 'unsupported' },
        { path: 'src/main.blade.php', language: 'blade', structuralStatus: 'unsupported', structuralReason: 'unsupported_language' },
        { path: 'src/complete.ts', language: 'typescript', structuralStatus: 'complete' },
        { path: 'src/empty.ts', language: 'typescript', structuralStatus: 'complete' },
        { path: 'src/recovered.go', language: 'go', structuralStatus: 'recovered', structuralReason: 'parser_unavailable' },
        { path: 'src/failed.rs', language: 'rust', structuralStatus: 'recovered', structuralReason: 'analysis_failure' },
        { path: 'src/legacy.py', language: 'python' },
    ] as const;
    const summary = computeSymbolQualitySummary({ files: [...files], symbols: [] });
    const analysis = summary.structuralAnalysis;

    // Text-only formats are expected coverage, so they are not failure reasons.
    assert.equal(analysis.searchOnlyFiles, 3);
    assert.equal(analysis.completeFiles, 2);
    assert.equal(analysis.recoveredFiles, 2);
    assert.equal(analysis.unknownFiles, 1);
    assert.equal(
        analysis.completeFiles + analysis.recoveredFiles + analysis.searchOnlyFiles + analysis.unknownFiles,
        files.length,
    );
    assert.deepEqual(analysis.reasons, [
        { reason: 'analysis_failure', files: 1 },
        { reason: 'parser_unavailable', files: 1 },
    ]);
    assert.ok(!analysis.reasons.some((entry) => (entry.reason as string) === 'unsupported_language'));
    assert.ok(!('unsupportedFiles' in analysis));

    // A code format without structural support still discloses the missing capability.
    assert.deepEqual(
        summary.languages.find((entry) => entry.language === 'blade'),
        { language: 'blade', eligibleFiles: 0, filesWithNonFileSymbols: 0, status: 'search_only' },
    );
    // Complete analysis of a symbol-free file stays complete rather than search-only.
    assert.equal(summary.languages.find((entry) => entry.language === 'typescript')?.status, 'symbol_sparse');
    assert.equal(summary.eligibleFiles, 5);
});

test('missing and unverified publication evidence keeps unknown coverage', () => {
    for (const evidenceAvailability of ['missing', 'unverified'] as const) {
        const summary = unknownSymbolQualitySummary(undefined, evidenceAvailability);
        assert.equal(summary.status, 'unknown');
        assert.equal(summary.evidenceAvailability, evidenceAvailability);
        assert.deepEqual(summary.structuralAnalysis, {
            completeFiles: 0, recoveredFiles: 0, searchOnlyFiles: 0, unknownFiles: 0, reasons: [],
        });
    }
});

const QUALITY_MANIFEST_FILES = [
    { path: 'a.ts', hash: 'ha', language: 'typescript', symbolCount: 3, nonFileSymbolCount: 2, definitionStatus: 'definitions_present', structuralStatus: 'complete' },
    { path: 'b.ts', hash: 'hb', language: 'typescript', symbolCount: 1, nonFileSymbolCount: 0, definitionStatus: 'definitions_present', structuralStatus: 'complete' },
    { path: 'c.py', hash: 'hc', language: 'python', symbolCount: 2, nonFileSymbolCount: 1, definitionStatus: 'definitions_present', structuralStatus: 'recovered', structuralReason: 'syntax_error' },
    { path: 'd.md', hash: 'hd', language: 'markdown', symbolCount: 1, nonFileSymbolCount: 0, definitionStatus: 'definition_free', structuralStatus: 'unsupported', structuralReason: 'unsupported_language' },
    { path: 'e.zzz', hash: 'he', language: 'unknownlang', symbolCount: 2, nonFileSymbolCount: 1, definitionStatus: 'definitions_present' },
    { path: 'f.go', hash: 'hf', language: 'go', symbolCount: 1, nonFileSymbolCount: 0, definitionStatus: 'definition_free' },
] as const;

const QUALITY_SYMBOLS = [
    { file: 'a.ts', kind: 'file' }, { file: 'a.ts', kind: 'function' }, { file: 'a.ts', kind: 'class' },
    { file: 'b.ts', kind: 'file' },
    { file: 'c.py', kind: 'file' }, { file: 'c.py', kind: 'function' },
    { file: 'd.md', kind: 'file' },
    { file: 'e.zzz', kind: 'file' }, { file: 'e.zzz', kind: 'class' },
    { file: 'f.go', kind: 'file' },
];

function qualityManifest(enriched: boolean) {
    return {
        schemaVersion: 'symbol_registry_v3' as const,
        normalizedRootPath: '/repo',
        rootFingerprint: 'root',
        indexPolicyHash: 'policy',
        languageRouterVersion: 'router',
        extractorVersion: 'extractor',
        relationshipVersion: 'relationship',
        builtAt: new Date(0).toISOString(),
        files: QUALITY_MANIFEST_FILES.map((file) => enriched
            ? { ...file }
            : { path: file.path, hash: file.hash, language: file.language, symbolCount: file.symbolCount, definitionStatus: file.definitionStatus, ...('structuralStatus' in file ? { structuralStatus: file.structuralStatus } : {}), ...('structuralReason' in file ? { structuralReason: file.structuralReason } : {}) }),
    };
}

test('manifest-derived symbol quality is deep-equal to the symbols-derived summary', () => {
    const legacy = computeSymbolQualitySummary({
        files: qualityManifest(false).files,
        symbols: QUALITY_SYMBOLS,
    });
    const manifestOnlyRead = {
        status: 'ok',
        publicationId: 'pub-1',
        rootPath: '/repo/pub-1/navigation',
        manifestHash: 'hash',
        manifest: qualityManifest(true),
        hasNonFileSymbolCounts: true,
    } as unknown as ReadSymbolRegistryManifestSidecarResult;
    assert.deepEqual(computeSymbolQualitySummaryFromSidecarRead(manifestOnlyRead), legacy);

    const fullRead = {
        status: 'ok',
        publicationId: 'pub-1',
        rootPath: '/repo/pub-1/navigation',
        manifestHash: 'hash',
        registry: {
            manifest: qualityManifest(true),
            get symbols() { throw new Error('registry.symbols must not be accessed'); },
        },
        warnings: [],
    } as unknown as ReadSymbolRegistrySidecarResult;
    assert.deepEqual(computeSymbolQualitySummaryFromSidecarRead(fullRead), legacy);
});

test('manifest fast path never accesses registry.symbols; legacy manifests still use symbols', () => {
    let accesses = 0;
    const enrichedRegistry = {
        manifest: qualityManifest(true),
    } as unknown as SymbolRegistry;
    Object.defineProperty(enrichedRegistry, 'symbols', {
        enumerable: true,
        get() { accesses += 1; throw new Error('bulk materialization'); },
    });
    const fast = computeSymbolQualitySummaryFromRegistry(enrichedRegistry);
    assert.equal(accesses, 0);
    assert.equal(fast.nonFileSymbolCount, 4);
    assert.equal(fast.filesWithNonFileSymbols, 3);

    const legacyRegistry = {
        manifest: qualityManifest(false),
        symbols: QUALITY_SYMBOLS,
    } as unknown as SymbolRegistry;
    let legacyAccesses = 0;
    const legacySymbols = legacyRegistry.symbols;
    Object.defineProperty(legacyRegistry, 'symbols', {
        enumerable: true,
        get() { legacyAccesses += 1; return legacySymbols; },
    });
    const legacy = computeSymbolQualitySummaryFromRegistry(legacyRegistry);
    assert.ok(legacyAccesses > 0);
    assert.deepEqual(legacy, fast);
});

test('manifest-only read without non-file counts reports unverified instead of guessing', () => {
    const legacyManifestRead = {
        status: 'ok',
        publicationId: 'pub-1',
        rootPath: '/repo/pub-1/navigation',
        manifestHash: 'hash',
        manifest: qualityManifest(false),
        hasNonFileSymbolCounts: false,
    } as unknown as ReadSymbolRegistryManifestSidecarResult;
    const summary = computeSymbolQualitySummaryFromSidecarRead(legacyManifestRead);
    assert.equal(summary.status, 'unknown');
    assert.equal(summary.evidenceAvailability, 'unverified');
});

test('computeSymbolQualitySummaryFromRegistry observes registry edits and isolates returned summaries', () => {
    const registry = {
        manifest: {
            files: [
                { path: 'a.ts', language: 'typescript', structuralStatus: 'complete' },
                { path: 'b.ts', language: 'typescript', structuralStatus: 'complete' },
            ],
        },
        symbols: [
            { file: 'a.ts', kind: 'file' },
            { file: 'a.ts', kind: 'function' },
            { file: 'b.ts', kind: 'file' },
        ],
    } as unknown as SymbolRegistry;
    const first = computeSymbolQualitySummaryFromRegistry(registry);
    assert.equal(first.status, 'mixed');
    // Caller mutation must not corrupt cached summary.
    first.structuralAnalysis.completeFiles = 999;
    const second = computeSymbolQualitySummaryFromRegistry(registry);
    assert.equal(second.structuralAnalysis.completeFiles, 2);
    registry.manifest.files[0]!.structuralStatus = 'recovered';
    registry.manifest.files[0]!.structuralReason = 'syntax_error';
    assert.equal(computeSymbolQualitySummaryFromRegistry(registry).structuralAnalysis.recoveredFiles, 1);
    // Extending symbols invalidates the cached summary.
    (registry.symbols as Array<{ file: string; kind: string }>).push({ file: 'b.ts', kind: 'function' });
    const third = computeSymbolQualitySummaryFromRegistry(registry);
    assert.equal(third.status, 'symbol_rich');
});
