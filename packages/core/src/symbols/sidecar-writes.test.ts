import { contribution } from './navigation-pack-fixture';
import { NavigationPack, NavigationPackWriter } from './navigation-pack';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SYMBOL_REGISTRY_SCHEMA_VERSION } from './contracts';
import { buildSymbolRegistry } from './registry';
import { fileShardName, readRelationshipSidecar } from './sidecar-reads';
import { writeRelationshipSidecar, writeSymbolRegistrySidecar } from './sidecar-writes';

test('relationship sidecar preserves skipped semantic source files in provider coverage', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-skipped-coverage-'));
    const publicationId = 'fixture-publication';
    const navigationRoot = path.join(root, publicationId, 'navigation');
    const symbolRegistryManifestHash = 'fixture-symbol-hash';
    try {
        await writeRelationshipSidecar({
            normalizedRootPath: root,
            navigationRoot,
            symbolRegistryManifestHash,
            relationshipVersion: 'fixture-version',
            builtAt: new Date(0).toISOString(),
            records: [],
            providerCoverage: [{
                language: 'rust',
                providerId: 'fixture',
                providerVersion: '1',
                status: 'degraded',
                sourceFileCount: 2,
                analyzedSourceFileCount: 1,
                skippedFiles: [
                    { path: 'z.rs', reason: 'source_too_large', bytes: 10 },
                    { path: 'a.rs', reason: 'source_too_large', bytes: 20 },
                ],
            }],
        });
        const read = await readRelationshipSidecar({
            normalizedRootPath: root,
            expectedSymbolRegistryManifestHash: symbolRegistryManifestHash,
            navigationRoot,
            publicationId,
        });
        assert.equal(read.status, 'ok', read.status === 'ok' ? '' : read.reason);
        assert.deepEqual(read.manifest.providerCoverage[0]?.skippedFiles, [
            { path: 'a.rs', reason: 'source_too_large', bytes: 20 },
            { path: 'z.rs', reason: 'source_too_large', bytes: 10 },
        ]);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('symbol publication roundtrip preserves parser reasons and legacy unknown evidence', async () => {
    const { buildSymbolRegistry, computeSymbolRegistryManifestHash } = await import('./registry.js');
    const { SYMBOL_REGISTRY_SCHEMA_VERSION } = await import('./contracts.js');
    const { writeSymbolRegistrySidecar } = await import('./sidecar-writes.js');
    const { readSymbolRegistrySidecar } = await import('./sidecar-reads.js');
    const { computeSymbolQualitySummaryFromSidecarRead } = await import('./symbol-quality.js');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-parser-outcomes-'));
    const navigationRoot = path.join(root, 'fixture', 'navigation');
    try {
        const registry = buildSymbolRegistry({ manifest: {
            schemaVersion: SYMBOL_REGISTRY_SCHEMA_VERSION, normalizedRootPath: root, rootFingerprint: 'root',
            indexPolicyHash: 'policy', languageRouterVersion: 'router', extractorVersion: 'extractor',
            relationshipVersion: 'relationship', builtAt: new Date(0).toISOString(),
            files: [
                { path: 'a.ts', hash: 'a', language: 'typescript', symbolCount: 0, definitionStatus: 'structural_unavailable', structuralStatus: 'recovered', structuralReason: 'syntax_error' },
                { path: 'legacy.ts', hash: 'b', language: 'typescript', symbolCount: 0, definitionStatus: 'structural_unavailable' },
            ],
        }, symbols: [] });
        const changed = { ...registry.manifest, files: registry.manifest.files.map(file => ({ ...file, structuralReason: file.structuralReason ? 'parser_unavailable' as const : undefined })) };
        assert.notEqual(computeSymbolRegistryManifestHash(registry.manifest), computeSymbolRegistryManifestHash(changed));
        await writeSymbolRegistrySidecar({ registry, navigationRoot });
        const read = await readSymbolRegistrySidecar({ normalizedRootPath: root, publicationId: 'fixture', navigationRoot });
        assert.equal(read.status, 'ok', read.status === 'ok' ? '' : read.reason);
        assert.deepEqual(computeSymbolQualitySummaryFromSidecarRead(read).structuralAnalysis, {
            completeFiles: 0, recoveredFiles: 1, searchOnlyFiles: 0, unknownFiles: 1,
            reasons: [{ reason: 'syntax_error', files: 1 }],
        });
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

const IMMEDIATE_SHARD_FAILURE = 'injected immediate shard write failure';
const GATED_SHARD_FAILURE = 'injected gated shard write failure';

interface ShardWriteFault {
    /** Shard whose write fails as soon as the batch reaches it. */
    immediateFailureShard: string;
    /** Shard whose write fails only after the gate is released. */
    gatedFailureShard: string;
    /** Shard that is written only after the gate is released. */
    gatedWriteShard: string;
}

interface ShardWriteFaultInjection {
    /** Ordered record of the shard writes and of the staging call settlement. */
    events: string[];
    /** Resolves once the immediate shard failure was injected. */
    failureInjected: Promise<void>;
    /** Releases the gated writers. */
    releaseGate: () => void;
}

/**
 * Injects shard write faults through the file system the shard writers use, so
 * one writer can be held behind a gate while a sibling in the same batch
 * fails. The gate is resolved by hand, so the fixture never depends on timing.
 * The cleanup is recorded because it must not start while a writer runs.
 */
function installShardWriteFault(
    t: TestContext,
    fault: ShardWriteFault,
): ShardWriteFaultInjection {
    const events: string[] = [];
    let releaseGate = (): void => undefined;
    const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
    let reportFailure = (): void => undefined;
    const failureInjected = new Promise<void>((resolve) => { reportFailure = resolve; });
    const add = NavigationPackWriter.prototype.add;
    const originalRm = fs.promises.rm;
    t.mock.method(NavigationPackWriter.prototype, 'add', async function(this: NavigationPackWriter, key: string, data: Buffer) {
        const shard = path.basename(key);
        if (shard === fault.immediateFailureShard) {
            reportFailure();
            throw new Error(IMMEDIATE_SHARD_FAILURE);
        }
        if (shard === fault.gatedFailureShard) {
            await gate;
            throw new Error(GATED_SHARD_FAILURE);
        }
        if (shard === fault.gatedWriteShard) {
            await gate;
        }
        const hash = await add.call(this, key, data);
        events.push(`write:${shard}`);
        return hash;
    });

    t.mock.method(fs.promises, 'rm', async (
        target: Parameters<typeof fs.promises.rm>[0],
        options?: Parameters<typeof fs.promises.rm>[1],
    ): Promise<void> => {
        events.push('cleanup:start');
        await originalRm(target, options);
    });

    return { events, failureInjected, releaseGate: () => releaseGate() };
}

/**
 * A failed shard batch must not leave a sibling writer running: the staging
 * call removes the build root when it fails, so a writer that outlives the
 * rejection could write into a removed directory.
 */
async function assertShardBatchSettlesBeforeFailure(
    t: TestContext,
    fault: ShardWriteFault,
    write: () => Promise<unknown>,
    navigationRoot: string,
): Promise<void> {
    const injection = installShardWriteFault(t, fault);
    try {
        const call = write();
        let settled = false;
        call.then(
            () => { settled = true; injection.events.push('settled'); },
            () => { settled = true; injection.events.push('reject'); },
        );

        await injection.failureInjected;
        assert.equal(
            settled,
            false,
            'the staging call must not settle while a shard writer is still pending',
        );

        injection.releaseGate();
        await assert.rejects(call, new RegExp(GATED_SHARD_FAILURE));

        await new Promise((resolve) => setImmediate(resolve));
        const rejectIndex = injection.events.indexOf('reject');
        assert.notEqual(rejectIndex, -1, 'the staging call must reject');
        const cleanupIndex = injection.events.indexOf('cleanup:start');
        assert.notEqual(cleanupIndex, -1, 'a failed staging must clean up the build root');
        const gatedWriteIndex = injection.events.indexOf(`write:${fault.gatedWriteShard}`);
        assert.notEqual(
            gatedWriteIndex,
            -1,
            'the gated writer must finish before the staging call rejects',
        );
        assert.ok(
            gatedWriteIndex < cleanupIndex,
            'the cleanup must not start while a shard writer is still pending',
        );
        assert.ok(
            gatedWriteIndex < rejectIndex,
            'a shard write must not happen after the rejection',
        );
        assert.deepEqual(
            injection.events.filter((event, index) => index > rejectIndex && event.startsWith('write:')),
            [],
            'no shard write may happen after the rejection',
        );
        assert.deepEqual(
            fs.readdirSync(navigationRoot).filter((entry) => entry.startsWith('.satori-tmp-')),
            [],
            'a failed staging must not leave a build root behind',
        );
    } finally {
        injection.releaseGate();
    }
}

test('symbol shard staging settles every started writer before it reports the first failure', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-symbol-shard-batch-'));
    const navigationRoot = path.join(root, 'fixture-publication', 'navigation');
    try {
        const registry = buildSymbolRegistry({
            manifest: {
                schemaVersion: SYMBOL_REGISTRY_SCHEMA_VERSION,
                normalizedRootPath: root,
                rootFingerprint: 'root',
                indexPolicyHash: 'policy',
                languageRouterVersion: 'router',
                extractorVersion: 'extractor',
                relationshipVersion: 'relationship',
                builtAt: new Date(0).toISOString(),
                files: [
                    { path: 'a.ts', hash: 'hash-a', language: 'typescript', symbolCount: 0, definitionStatus: 'definition_free' },
                    { path: 'b.ts', hash: 'hash-b', language: 'typescript', symbolCount: 0, definitionStatus: 'definition_free' },
                    { path: 'c.ts', hash: 'hash-c', language: 'typescript', symbolCount: 0, definitionStatus: 'definition_free' },
                ],
            },
            symbols: [],
        });
        await assertShardBatchSettlesBeforeFailure(
            t,
            {
                immediateFailureShard: fileShardName('b.ts', 'hash-b'),
                gatedFailureShard: fileShardName('a.ts', 'hash-a'),
                gatedWriteShard: fileShardName('c.ts', 'hash-c'),
            },
            () => writeSymbolRegistrySidecar({ registry, navigationRoot }),
            navigationRoot,
        );
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('relationship shard staging settles every started writer before it reports the first failure', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-relationship-shard-batch-'));
    const navigationRoot = path.join(root, 'fixture-publication', 'navigation');
    try {
        await assertShardBatchSettlesBeforeFailure(
            t,
            {
                immediateFailureShard: fileShardName('b.ts', 'hash-b'),
                gatedFailureShard: fileShardName('a.ts', 'hash-a'),
                gatedWriteShard: fileShardName('c.ts', 'hash-c'),
            },
            () => writeRelationshipSidecar({
                normalizedRootPath: root,
                navigationRoot,
                symbolRegistryManifestHash: 'fixture-symbol-hash',
                relationshipVersion: 'fixture-version',
                builtAt: new Date(0).toISOString(),
                records: [],
                files: [
                    { path: 'a.ts', hash: 'hash-a', language: 'typescript', symbolCount: 0, definitionStatus: 'definition_free' },
                    { path: 'b.ts', hash: 'hash-b', language: 'typescript', symbolCount: 0, definitionStatus: 'definition_free' },
                    { path: 'c.ts', hash: 'hash-c', language: 'typescript', symbolCount: 0, definitionStatus: 'definition_free' },
                ],
            }),
            navigationRoot,
        );
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('large navigation shards are gzip-compressed on disk and corrupt gzip shards report corrupt', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-gzip-shard-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const publicationId = 'fixture-gzip';
    const navigationRoot = path.join(root, publicationId, 'navigation');
    const symbolRegistryManifestHash = 'fixture-symbol-hash';

    const records = Array.from({ length: 40 }, (_, idx) => ({
        sourceKey: `big.ts#caller_${idx}`,
        targetKey: `big.ts#callee_${idx}`,
        type: 'CALLS' as const,
        file: 'big.ts',
        confidence: 'high' as const,
    }));
    await writeRelationshipSidecar({
        normalizedRootPath: root,
        navigationRoot,
        symbolRegistryManifestHash,
        relationshipVersion: 'fixture-version',
        builtAt: new Date(0).toISOString(),
        records,
        files: [
            { path: 'big.ts', hash: 'hash-big', language: 'typescript', symbolCount: 40, definitionStatus: 'definitions_present' },
        ],
    });

    const shard = await contribution(navigationRoot, path.join('relationships', 'by-file', fileShardName('big.ts', 'hash-big')));
    const raw = shard.bytes;
    assert.equal(raw[0], 0x1f, 'large shard begins with gzip magic byte 0');
    assert.equal(raw[1], 0x8b, 'large shard begins with gzip magic byte 1');

    const okRead = await readRelationshipSidecar({
        normalizedRootPath: root,
        expectedSymbolRegistryManifestHash: symbolRegistryManifestHash,
        navigationRoot,
        publicationId,
    });
    assert.equal(okRead.status, 'ok');
    if (okRead.status === 'ok') {
        assert.equal(okRead.records.length, 40);
    }

    // Corrupt gzip payload must be classified as corrupt rather than throwing.
    await shard.replace(Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0xff, 0xff, 0xff]));
    const corruptRead = await readRelationshipSidecar({
        normalizedRootPath: root,
        expectedSymbolRegistryManifestHash: symbolRegistryManifestHash,
        navigationRoot,
        publicationId,
    });
    assert.equal(corruptRead.status, 'corrupt');
});

test('relationship sidecar records accurate on-disk shardBytes and shardSha256 and verifies hardlink reuse', async (t) => {
    const crypto = await import('node:crypto');
    const { writeRelationshipSidecarInternal } = await import('./sidecar-writes.js');
    const { readRelationshipManifestSidecar } = await import('./sidecar-reads.js');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-rel-checksums-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));

    const basePublicationId = 'pub-base';
    const baseNavRoot = path.join(root, basePublicationId, 'navigation');
    const symbolRegistryManifestHash = 'fixture-symbol-hash';
    const smallFile = 'src/small.ts';
    const largeFile = 'src/large.ts';
    const largeRecords = Array.from({ length: 40 }, (_, index) => ({
        sourceKey: `src/large.ts::caller${index}`,
        targetKey: `src/large.ts::callee${index}`,
        type: 'CALLS' as const,
        file: largeFile,
        span: { startLine: index + 1, endLine: index + 1 },
        confidence: 'high' as const,
    }));

    await writeRelationshipSidecar({
        normalizedRootPath: root,
        navigationRoot: baseNavRoot,
        symbolRegistryManifestHash,
        relationshipVersion: 'fixture-version',
        builtAt: new Date(0).toISOString(),
        records: largeRecords,
        files: [
            { path: smallFile, hash: 'h-small', language: 'typescript', symbolCount: 0, definitionStatus: 'definition_free' },
            { path: largeFile, hash: 'h-large', language: 'typescript', symbolCount: 0, definitionStatus: 'definition_free' },
        ],
    });

    const baseManifestRead = await readRelationshipManifestSidecar({
        normalizedRootPath: root,
        expectedSymbolRegistryManifestHash: symbolRegistryManifestHash,
        navigationRoot: baseNavRoot,
        publicationId: basePublicationId,
    });
    assert.equal(baseManifestRead.status, 'ok');
    if (baseManifestRead.status !== 'ok') return;

    for (const entry of baseManifestRead.manifest.files) {
        const diskBytes = (await contribution(baseNavRoot, entry.shardPath)).bytes;
        assert.equal(entry.shardBytes, diskBytes.length);
        assert.equal(
            entry.shardSha256,
            crypto.createHash('sha256').update(diskBytes).digest('hex'),
        );
    }

    // Hardlink reuse succeeds when base shards are intact and preserves checksums.
    const reusePublicationId = 'pub-reuse-ok';
    const reuseNavRoot = path.join(root, reusePublicationId, 'navigation');
    await writeRelationshipSidecarInternal(
        {
            normalizedRootPath: root,
            navigationRoot: reuseNavRoot,
            symbolRegistryManifestHash,
            relationshipVersion: 'fixture-version',
            builtAt: new Date(0).toISOString(),
            records: [],
            files: [
                { path: smallFile, hash: 'h-small', language: 'typescript', symbolCount: 0, definitionStatus: 'definition_free' },
                { path: largeFile, hash: 'h-large', language: 'typescript', symbolCount: 0, definitionStatus: 'definition_free' },
            ],
        },
        {
            sourceRoot: baseNavRoot,
            filesByPath: new Map(baseManifestRead.manifest.files.map((entry) => [entry.path, entry])),
            filesToRewrite: new Set<string>(),
        },
    );
    const reuseManifestRead = await readRelationshipManifestSidecar({
        normalizedRootPath: root,
        expectedSymbolRegistryManifestHash: symbolRegistryManifestHash,
        navigationRoot: reuseNavRoot,
        publicationId: reusePublicationId,
    });
    assert.equal(reuseManifestRead.status, 'ok');
    if (reuseManifestRead.status === 'ok') {
        assert.deepEqual(reuseManifestRead.manifest.files, baseManifestRead.manifest.files);
    }

    // Legacy checksum-less base omits checksums instead of stamping unverified shards.
    const legacyBaseFiles = baseManifestRead.manifest.files.map(({ shardBytes: _b, shardSha256: _s, ...rest }) => rest);
    const legacyReusePubId = 'pub-reuse-legacy';
    const legacyReuseNavRoot = path.join(root, legacyReusePubId, 'navigation');
    await writeRelationshipSidecarInternal(
        {
            normalizedRootPath: root,
            navigationRoot: legacyReuseNavRoot,
            symbolRegistryManifestHash,
            relationshipVersion: 'fixture-version',
            builtAt: new Date(0).toISOString(),
            records: [],
            files: [
                { path: smallFile, hash: 'h-small', language: 'typescript', symbolCount: 0, definitionStatus: 'definition_free' },
                { path: largeFile, hash: 'h-large', language: 'typescript', symbolCount: 0, definitionStatus: 'definition_free' },
            ],
        },
        {
            sourceRoot: baseNavRoot,
            filesByPath: new Map(legacyBaseFiles.map((entry) => [entry.path, entry])),
            filesToRewrite: new Set<string>(),
        },
    );
    const legacyManifestRead = await readRelationshipManifestSidecar({
        normalizedRootPath: root,
        expectedSymbolRegistryManifestHash: symbolRegistryManifestHash,
        navigationRoot: legacyReuseNavRoot,
        publicationId: legacyReusePubId,
    });
    assert.equal(legacyManifestRead.status, 'ok');
    if (legacyManifestRead.status === 'ok') {
        for (const entry of legacyManifestRead.manifest.files) {
            assert.equal(entry.shardBytes, undefined);
            assert.equal(entry.shardSha256, undefined);
        }
    }

    // Same-size byte flip in a reused base shard must fail staging loudly.
    const smallEntry = baseManifestRead.manifest.files.find((entry) => entry.path === smallFile)!;
    const small = await contribution(baseNavRoot, smallEntry.shardPath);
    const smallBuf = small.bytes;
    smallBuf[0] = smallBuf[0]! ^ 0x01;
    small.overwrite(smallBuf);
    await assert.rejects(
        writeRelationshipSidecarInternal(
            {
                normalizedRootPath: root,
                navigationRoot: path.join(root, 'pub-reuse-corrupt', 'navigation'),
                symbolRegistryManifestHash,
                relationshipVersion: 'fixture-version',
                builtAt: new Date(0).toISOString(),
                records: [],
                files: [
                    { path: smallFile, hash: 'h-small', language: 'typescript', symbolCount: 0, definitionStatus: 'definition_free' },
                    { path: largeFile, hash: 'h-large', language: 'typescript', symbolCount: 0, definitionStatus: 'definition_free' },
                ],
            },
            {
                sourceRoot: baseNavRoot,
                filesByPath: new Map(baseManifestRead.manifest.files.map((entry) => [entry.path, entry])),
                filesToRewrite: new Set<string>(),
            },
        ),
        /checksum mismatch/,
    );
});

async function stageLightFixture(t: TestContext) {
    const { buildSymbolRegistry } = await import('./registry.js');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-light-manifests-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const publicationId = 'fixture';
    const navigationRoot = path.join(root, publicationId, 'navigation');
    const mkSymbol = (file: string, hash: string, kind: string, name: string) => ({
        symbolKey: `${file}-${name}-key`,
        symbolInstanceId: `${file}-${name}-inst`,
        language: 'typescript',
        kind,
        name,
        qualifiedName: name === file ? file : name,
        label: name === file ? file : `function ${name}`,
        file,
        span: { startLine: 1, endLine: 2 },
        parentQualifiedNamePath: [],
        fileHash: hash,
        extractorVersion: 'extractor-v1',
    });
    const registry = buildSymbolRegistry({
        manifest: {
            schemaVersion: SYMBOL_REGISTRY_SCHEMA_VERSION,
            normalizedRootPath: root,
            rootFingerprint: 'root',
            indexPolicyHash: 'policy',
            languageRouterVersion: 'router',
            extractorVersion: 'extractor',
            relationshipVersion: 'relationship',
            builtAt: new Date(0).toISOString(),
            files: [
                { path: 'a.ts', hash: 'ha', language: 'typescript', symbolCount: 3, definitionStatus: 'definitions_present' },
                { path: 'b.ts', hash: 'hb', language: 'typescript', symbolCount: 1, nonFileSymbolCount: 0, definitionStatus: 'definition_free' },
            ],
        },
        symbols: [
            mkSymbol('a.ts', 'ha', 'file', 'a.ts'),
            mkSymbol('a.ts', 'ha', 'function', 'run'),
            mkSymbol('a.ts', 'ha', 'class', 'Widget'),
            mkSymbol('b.ts', 'hb', 'file', 'b.ts'),
        ] as never,
    });
    const written = await writeSymbolRegistrySidecar({ registry, navigationRoot });
    await writeRelationshipSidecar({
        navigationRoot,
        normalizedRootPath: root,
        symbolRegistryManifestHash: written.manifestHash,
        relationshipVersion: 'relationship',
        builtAt: new Date(0).toISOString(),
        files: registry.manifest.files,
        records: [],
    });
    return { root, publicationId, navigationRoot, written, registry };
}

test('written manifest persists nonFileSymbolCount and light reads derive identical quality', async (t) => {
    const { readPublicationManifestsLight, readSymbolRegistryManifestSidecar, readSymbolRegistrySidecar } = await import('./sidecar-reads.js');
    const { computeSymbolRegistryManifestHash } = await import('./registry.js');
    const { computeSymbolQualitySummary, computeSymbolQualitySummaryFromSidecarRead } = await import('./symbol-quality.js');
    const fx = await stageLightFixture(t);
    const diskManifest = JSON.parse(fs.readFileSync(path.join(fx.navigationRoot, 'manifest.json'), 'utf8'));
    assert.deepEqual(
        diskManifest.files.map((file: { path: string; nonFileSymbolCount?: number }) => [file.path, file.nonFileSymbolCount]),
        [['a.ts', 2], ['b.ts', 0]],
    );
    assert.equal(computeSymbolRegistryManifestHash(diskManifest), fx.written.manifestHash);

    const light = await readPublicationManifestsLight({
        normalizedRootPath: fx.root,
        publicationId: fx.publicationId,
        navigationRoot: fx.navigationRoot,
        expectedRelationshipManifestHash: undefined,
    });
    assert.equal(light.status, 'ok', light.status === 'ok' ? '' : light.reason);
    if (light.status !== 'ok') return;
    assert.equal(light.manifestHash, fx.written.manifestHash);
    assert.equal(light.hasNonFileSymbolCounts, true);

    const manifestOnly = await readSymbolRegistryManifestSidecar({
        normalizedRootPath: fx.root,
        publicationId: fx.publicationId,
        navigationRoot: fx.navigationRoot,
    });
    assert.equal(manifestOnly.status, 'ok');
    if (manifestOnly.status === 'ok') assert.equal(manifestOnly.hasNonFileSymbolCounts, true);

    const full = await readSymbolRegistrySidecar({
        normalizedRootPath: fx.root,
        publicationId: fx.publicationId,
        navigationRoot: fx.navigationRoot,
    });
    assert.equal(full.status, 'ok', full.status === 'ok' ? '' : full.reason);
    if (full.status !== 'ok') return;
    const legacyOracle = computeSymbolQualitySummary({
        files: full.registry.manifest.files.map(({ path, language, structuralStatus, structuralReason }) => ({ path, language, structuralStatus, structuralReason })),
        symbols: full.registry.symbols,
    });
    assert.deepEqual(computeSymbolQualitySummaryFromSidecarRead(light), legacyOracle);
    assert.deepEqual(computeSymbolQualitySummaryFromSidecarRead(full), legacyOracle);
});

test('light manifest read ignores shard corruption that the full read rejects', async (t) => {
    const { readPublicationManifestsLight, readSymbolRegistrySidecar } = await import('./sidecar-reads.js');
    const fx = await stageLightFixture(t);
    const shardName = fileShardName('a.ts', 'ha');
    await (await contribution(fx.navigationRoot, path.join('symbols', 'by-file', shardName))).replace(Buffer.from('not json at all'));
    const light = await readPublicationManifestsLight({
        normalizedRootPath: fx.root,
        publicationId: fx.publicationId,
        navigationRoot: fx.navigationRoot,
    });
    assert.equal(light.status, 'ok', light.status === 'ok' ? '' : light.reason);
    const full = await readSymbolRegistrySidecar({
        normalizedRootPath: fx.root,
        publicationId: fx.publicationId,
        navigationRoot: fx.navigationRoot,
    });
    assert.notEqual(full.status, 'ok');
});

test('light manifest read fails closed on hash mismatch, missing, and malformed counts', async (t) => {
    const { readPublicationManifestsLight } = await import('./sidecar-reads.js');

    const mismatch = await stageLightFixture(t);
    const relPath = path.join(mismatch.navigationRoot, 'relationships', 'manifest.json');
    const relManifest = JSON.parse(fs.readFileSync(relPath, 'utf8'));
    relManifest.symbolRegistryManifestHash = 'tampered';
    fs.writeFileSync(relPath, `${JSON.stringify(relManifest, null, 2)}\n`);
    const mismatchRead = await readPublicationManifestsLight({
        normalizedRootPath: mismatch.root,
        publicationId: mismatch.publicationId,
        navigationRoot: mismatch.navigationRoot,
    });
    assert.equal(mismatchRead.status, 'incompatible');

    const wrongExpected = await stageLightFixture(t);
    const corruptRead = await readPublicationManifestsLight({
        normalizedRootPath: wrongExpected.root,
        publicationId: wrongExpected.publicationId,
        navigationRoot: wrongExpected.navigationRoot,
        expectedRelationshipManifestHash: '0'.repeat(64),
    });
    assert.equal(corruptRead.status, 'corrupt');

    const missing = await stageLightFixture(t);
    fs.rmSync(path.join(missing.navigationRoot, 'manifest.json'));
    const missingRead = await readPublicationManifestsLight({
        normalizedRootPath: missing.root,
        publicationId: missing.publicationId,
        navigationRoot: missing.navigationRoot,
    });
    assert.equal(missingRead.status, 'missing');

    const malformed = await stageLightFixture(t);
    const manifestPath = path.join(malformed.navigationRoot, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    manifest.files[0].nonFileSymbolCount = 99;
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    const malformedRead = await readPublicationManifestsLight({
        normalizedRootPath: malformed.root,
        publicationId: malformed.publicationId,
        navigationRoot: malformed.navigationRoot,
    });
    assert.equal(malformedRead.status, 'incompatible');
});

test('legacy disk manifest without nonFileSymbolCount stays readable and reports hasNonFileSymbolCounts false', async (t) => {
    const { readPublicationManifestsLight, readSymbolRegistrySidecar } = await import('./sidecar-reads.js');
    const { computeSymbolRegistryManifestHash } = await import('./registry.js');
    const fx = await stageLightFixture(t);
    const manifestPath = path.join(fx.navigationRoot, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    for (const file of manifest.files) delete file.nonFileSymbolCount;
    const legacyHash = computeSymbolRegistryManifestHash(manifest);
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    const indexPath = path.join(fx.navigationRoot, 'symbols', 'index.json');
    const index = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
    index.manifestHash = legacyHash;
    fs.writeFileSync(indexPath, `${JSON.stringify(index, null, 2)}\n`);
    const relPath = path.join(fx.navigationRoot, 'relationships', 'manifest.json');
    const relManifest = JSON.parse(fs.readFileSync(relPath, 'utf8'));
    relManifest.symbolRegistryManifestHash = legacyHash;
    fs.writeFileSync(relPath, `${JSON.stringify(relManifest, null, 2)}\n`);

    const light = await readPublicationManifestsLight({
        normalizedRootPath: fx.root,
        publicationId: fx.publicationId,
        navigationRoot: fx.navigationRoot,
    });
    assert.equal(light.status, 'ok', light.status === 'ok' ? '' : light.reason);
    if (light.status === 'ok') {
        assert.equal(light.hasNonFileSymbolCounts, false);
        assert.equal(light.manifestHash, legacyHash);
    }
    const full = await readSymbolRegistrySidecar({
        normalizedRootPath: fx.root,
        publicationId: fx.publicationId,
        navigationRoot: fx.navigationRoot,
    });
    assert.equal(full.status, 'ok', full.status === 'ok' ? '' : full.reason);
});

test('a failed shard read waits for sibling reads to settle', async t => {
    const { readSymbolRegistrySidecar } = await import('./sidecar-reads.js');
    const fx = await stageLightFixture(t);
    const original = NavigationPack.prototype.read;
    let settled = false;
    t.mock.method(NavigationPack.prototype, 'read', async function(this: NavigationPack, ...args: Parameters<typeof original>) {
        const name = path.basename(String(args[0]));
        if (name === fileShardName('a.ts', 'ha')) throw new Error('injected read failure');
        if (name === fileShardName('b.ts', 'hb')) {
            await new Promise<void>(resolve => setImmediate(resolve));
            settled = true;
            throw new Error('later failure');
        }
        return original.call(this, ...args);
    });
    const result = await readSymbolRegistrySidecar({
        normalizedRootPath: fx.root, publicationId: fx.publicationId, navigationRoot: fx.navigationRoot,
    });
    assert.ok(result.status !== 'ok');
    assert.match(result.reason, /injected read failure/);
    assert.equal(settled, true);
});

test('failed standalone pack publication restores the symbol manifest and index', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-symbol-rollback-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const navigationRoot = path.join(root, 'fixture', 'navigation');
    const publish = (indexPolicyHash: string) => writeSymbolRegistrySidecar({
        navigationRoot,
        registry: buildSymbolRegistry({ manifest: {
            schemaVersion: SYMBOL_REGISTRY_SCHEMA_VERSION, normalizedRootPath: root, rootFingerprint: 'root',
            indexPolicyHash, languageRouterVersion: 'router', extractorVersion: 'extractor',
            relationshipVersion: 'relationship', builtAt: new Date(0).toISOString(), files: [],
        }, symbols: [] }),
    });
    await publish('first');
    const state = () => ['manifest.json', 'symbols/index.json'].map(file => fs.readFileSync(path.join(navigationRoot, file), 'utf8'));
    const initial = state();
    t.mock.method(NavigationPackWriter.prototype, 'publish', async () => { throw new Error('pack failed'); });
    await assert.rejects(publish('second'), /pack failed/);
    assert.deepEqual(state(), initial);
});
