import { contribution } from '../symbols/navigation-pack-fixture';
import { NavigationPack } from '../symbols/navigation-pack';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import type { TestContext } from 'node:test';
import type { RelationshipRecord, RelationshipManifest } from '../symbols/contracts';
import { writeRelationshipSidecar } from '../symbols/sidecar-writes';
import { readRelationshipSidecarProjection, verifyRelationshipSidecarChecksums } from '../symbols/sidecar-reads';
import { isProofBackedAuthoritativeCall } from '../relationships/resolution';
import { JsonNavigationStore } from './store';
import { projectRelationshipAdjacencyShard } from './relationship-adjacency';

const symbolHash = 'fixture-symbol-hash';
const rootFor = (t: TestContext) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-compact-adjacency-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    return root;
};
const edge = (overrides: Partial<RelationshipRecord> = {}): RelationshipRecord => ({
    file: 'a.ts', sourceKey: 'caller', sourceInstanceId: 'caller-id',
    targetKey: 'target', targetInstanceId: 'target-id', type: 'CALLS',
    span: { startLine: 2, endLine: 3 }, confidence: 'high', ...overrides,
});
const compact = (record: RelationshipRecord) => ({
    file: record.file, sourceKey: record.sourceKey,
    sourceInstanceId: record.sourceInstanceId!, targetInstanceId: record.targetInstanceId!,
    type: record.type, confidence: record.confidence,
    ...(record.resolutionAuthority !== undefined ? { resolutionAuthority: record.resolutionAuthority } : {}),
});
const evidence = () => ({ moduleBindings: [], callSites: [], receiverTypeBindings: [], resolutionClaims: [] });

async function publication(root: string, id = 'publication-a', records = [edge()], files = ['a.ts', 'z.ts']) {
    const navigationRoot = path.join(root, id, 'navigation');
    await writeRelationshipSidecar({
        normalizedRootPath: root, navigationRoot, symbolRegistryManifestHash: symbolHash,
        relationshipVersion: 'fixture-v1', builtAt: new Date(0).toISOString(), records,
        analysisByFile: new Map(files.map(file => [file, evidence()])),
    });
    return { normalizedRootPath: root, publicationId: id, navigationRoot, expectedSymbolRegistryManifestHash: symbolHash };
}
type Input = Awaited<ReturnType<typeof publication>>;

function manifestAt(input: Input): { file: string; value: RelationshipManifest } {
    const file = path.join(input.navigationRoot, 'relationships/manifest.json');
    return { file, value: JSON.parse(fs.readFileSync(file, 'utf8')) as RelationshipManifest };
}
async function rewriteShard(input: Input, file: string, mutate: (value: Record<string, unknown>) => void, raw?: string) {
    const manifest = manifestAt(input);
    const entry = manifest.value.files.find(row => row.path === file)!;
    const target = await contribution(input.navigationRoot, entry.shardPath);
    const bytes = target.bytes;
    const decoded = bytes[0] === 0x1f && bytes[1] === 0x8b ? zlib.gunzipSync(bytes) : bytes;
    const shard = JSON.parse(decoded.toString('utf8')) as Record<string, unknown>;
    mutate(shard);
    const replacement = Buffer.from(raw ?? JSON.stringify(shard), 'utf8');
    await target.replace(replacement);
    entry.shardBytes = replacement.length;
    entry.shardSha256 = crypto.createHash('sha256').update(replacement).digest('hex');
    fs.writeFileSync(manifest.file, JSON.stringify(manifest.value));
}

test('compact projection preserves both stable sort passes and low-confidence proof fields', () => {
    const projected = projectRelationshipAdjacencyShard([
        edge({ sourceKey: 'z', confidence: 'low', resolutionAuthority: 'direct_binding' }),
        edge({ sourceKey: 'a', targetKey: 'z', confidence: 'low', resolutionAuthority: 'origin_flow' }),
        edge({ sourceKey: 'a', targetKey: 'a', confidence: 'high' }),
        edge({ sourceKey: 'a', targetKey: 'a', confidence: 'medium' }),
        edge({ sourceKey: 'later', span: { startLine: 2, endLine: 2 }, confidence: 'low' }),
    ]);
    assert.deepEqual(projected.map(row => [row.confidence, row.resolutionAuthority]), [
        ['low', undefined], ['high', undefined], ['medium', undefined],
        ['low', 'origin_flow'], ['low', 'direct_binding'],
    ]);
    assert.equal(projected.filter(isProofBackedAuthoritativeCall).length, 2);
    for (const row of projected) {
        assert.deepEqual(Object.keys(row).sort(), [
            'confidence', ...(row.resolutionAuthority ? ['resolutionAuthority'] : []),
            'file', 'sourceInstanceId', 'sourceKey', 'targetInstanceId', 'type',
        ].sort());
    }
});

test('shared indexes exactly match full canonical order across unsorted manifest files and all exact edge types', async t => {
    const input = await publication(rootFor(t), 'publication-a', [
        edge({ file: 'z.ts', confidence: 'low', resolutionAuthority: 'direct_binding' }),
        edge({ sourceKey: 'z', confidence: 'low', resolutionAuthority: 'direct_binding', args: ['bulky source argument'] }),
        edge({ sourceKey: 'a', confidence: 'medium', resolutionAuthority: 'origin_flow' }),
        edge({ sourceKey: 'a', type: 'TESTS' }),
        edge({ sourceKey: 'a', type: 'REFERENCES', targetInstanceId: 'other-target' }),
        edge({ sourceInstanceId: undefined }),
        edge({ targetInstanceId: undefined, type: 'IMPORTS' }),
    ]);
    const manifest = manifestAt(input);
    manifest.value.files.reverse();
    fs.writeFileSync(manifest.file, JSON.stringify(manifest.value));
    const full = await new JsonNavigationStore().getRelationships(input);
    assert.equal(full.status, 'ok');
    if (full.status !== 'ok') return;
    const store = new JsonNavigationStore();
    const read = t.mock.method(NavigationPack.prototype, 'read');
    const [first, second] = await Promise.all([
        store.getRelationshipAdjacency(input), store.getRelationshipAdjacency(input),
    ]);
    assert.equal(first.status, 'ok');
    assert.equal(second.status, 'ok');
    if (first.status !== 'ok' || second.status !== 'ok') return;
    assert.strictEqual(first.adjacency, second.adjacency);
    assert.strictEqual((await store.getRelationshipAdjacency(input)), first);
    assert.equal(read.mock.calls.filter(call => String(call.arguments[0]).includes('/by-file/')).length, 2);
    read.mock.restore();
    assert.equal(store.hasResidentRelationships(input), false, 'compact reads must not populate the full-record/shard-reuse cache');
    assert.equal(store.hasResidentRelationshipAdjacency(input), true);
    assert.equal(first.adjacency.validatedRecordCount, 7);
    assert.equal(first.adjacency.recordCount, 5);
    assert.deepEqual([...first.adjacency.recordsBySourceInstanceId.get('caller-id')!],
        full.records.filter(row => row.sourceInstanceId && row.targetInstanceId).map(compact));
    assert.deepEqual([...first.adjacency.recordsByTargetInstanceId.get('target-id')!],
        full.records.filter(row => row.sourceInstanceId && row.targetInstanceId === 'target-id').map(compact));
    const sourceRecord = first.adjacency.recordsBySourceInstanceId.get('caller-id')![0]!;
    assert.ok(first.adjacency.recordsByTargetInstanceId.get(sourceRecord.targetInstanceId)!.includes(sourceRecord),
        'the source and target indexes share each compact record object');
    assert.equal('records' in first, false);
    assert.equal('analysisByFile' in first, false);
    assert.equal('shardsByReuseKey' in first, false);
    assert.equal((await store.getRelationships(input)).status, 'ok', 'full graph remains independently available');
});

test('selected analysis reuses compact full-validation proof without retaining or rescanning unrelated bodies', async t => {
    const input = await publication(rootFor(t));
    const store = new JsonNavigationStore();
    const selected = await store.getAnalysisEvidenceForFiles({ ...input, files: ['a.ts'] });
    assert.equal(selected.status, 'ok');
    assert.equal(store.hasResidentRelationships(input), false);
    assert.equal(store.hasResidentRelationshipAdjacency(input), true);
    const manifest = manifestAt(input).value;
    const unrelated = manifest.files.find(row => row.path === 'z.ts')!;
    await (await contribution(input.navigationRoot, unrelated.shardPath)).replace();
    const read = t.mock.method(NavigationPack.prototype, 'read');
    const repeated = await store.getAnalysisEvidenceForFiles({ ...input, files: ['a.ts'] });
    assert.deepEqual(repeated, selected);
    const shardReads = read.mock.calls.map(call => String(call.arguments[0])).filter(file => file.includes('/by-file/'));
    assert.equal(shardReads.length, 1);
    assert.equal(shardReads[0], manifest.files.find(row => row.path === 'a.ts')!.shardPath);
});

const invalidShards: Array<[string, (shard: Record<string, unknown>) => void, string?]> = [
    ['malformed JSON', () => {}, '{'],
    ['record schema', shard => { shard.relationships = [{ type: 'INVALID' }]; }],
    ['record count', shard => { (shard.relationships as Record<string, unknown>[]).push({ type: 'INVALID' }); }],
    ['contribution schema', shard => { shard.schemaVersion = 'unsupported'; }],
    ['file coherence', shard => {
        shard.relationships = [{ ...edge({ file: 'other.ts' }), sourceInstanceId: undefined, targetInstanceId: undefined }];
    }],
    ['analysis presence', shard => { delete shard.analysisEvidence; }],
    ['analysis shape', shard => { shard.analysisEvidence = { invalid: true }; }],
    ['resolution source claim', shard => {
        shard.analysisEvidence = { ...evidence(), resolutionClaims: [{
            providerId: 'p', providerVersion: '1', environmentConfigId: 'e', sourceFile: 'other.ts',
            sourceInstanceId: 'caller-id', callSpan: { startLine: 1, endLine: 1, startColumn: 0, endColumn: 1, startByte: 0, endByte: 1 },
            observation: { kind: 'call', calleeName: 'f', calleeText: 'f', construct: 'direct_call', candidates: [] },
            targetInstanceId: 'target-id', targetSymbol: 'f', decision: 'resolved', relationshipType: 'CALLS',
            resolutionAuthority: 'direct_binding', proofSteps: [
                { kind: 'call_site', subject: 'f()' },
                { kind: 'exact_target_definition', subject: 'target-id' },
            ], dependencyKeys: [], flowHops: 0,
        }] };
    }],
];
for (const [name, mutate, raw] of invalidShards) {
    test('unselected ' + name + ' remains a full semantic validation failure with self-consistent checksums', async t => {
        const input = await publication(rootFor(t), 'publication-a', [edge(), edge({ file: 'z.ts' })]);
        await rewriteShard(input, 'z.ts', mutate, raw);
        const manifest = manifestAt(input);
        const checksum = await verifyRelationshipSidecarChecksums({
            ...input, expectedRelationshipManifestHash: crypto.createHash('sha256').update(fs.readFileSync(manifest.file)).digest('hex'),
        });
        assert.equal(checksum.status, 'ok', 'checksum-only validation must not substitute for semantic parsing');
        const full = await new JsonNavigationStore().getRelationships(input);
        assert.notEqual(full.status, 'ok');
        if (full.status !== 'ok' && name === 'resolution source claim') {
            assert.equal(full.reason, 'relationship resolution claim source does not match z.ts');
        }
        const store = new JsonNavigationStore();
        assert.deepEqual(await store.getRelationshipAdjacency(input), full);
        assert.deepEqual(await store.getAnalysisEvidenceForFiles({ ...input, files: ['a.ts'] }), full);
        assert.equal(store.hasResidentRelationshipAdjacency(input), false, 'failed projection is not retained');
        assert.equal(store.hasResidentRelationships(input), false);
    });
}

test('semantic failure precedence follows manifest order, not final adjacency file order', async t => {
    const input = await publication(rootFor(t), 'publication-a', [edge(), edge({ file: 'z.ts' })]);
    await rewriteShard(input, 'a.ts', shard => { shard.schemaVersion = 'unsupported'; });
    await rewriteShard(input, 'z.ts', () => {}, '{');
    const manifest = manifestAt(input);
    manifest.value.files.sort((a, b) => b.path.localeCompare(a.path));
    fs.writeFileSync(manifest.file, JSON.stringify(manifest.value));
    const full = await new JsonNavigationStore().getRelationships(input);
    assert.equal(full.status, 'incompatible');
    assert.equal(full.sourceStatus, 'corrupt');
    assert.deepEqual(await new JsonNavigationStore().getRelationshipAdjacency(input), full);
});

test('projection retains manifest missing/incompatible/corrupt and symbol-binding failure contracts', async t => {
    const input = await publication(rootFor(t));
    const mismatch = { ...input, expectedSymbolRegistryManifestHash: 'wrong-symbol-hash' };
    assert.deepEqual(await new JsonNavigationStore().getRelationshipAdjacency(mismatch),
        await new JsonNavigationStore().getRelationships(mismatch));
    const manifest = manifestAt(input);
    for (const value of [{ schemaVersion: 'unsupported' }, {}, null]) {
        fs.writeFileSync(manifest.file, JSON.stringify(value));
        assert.deepEqual(await new JsonNavigationStore().getRelationshipAdjacency(input),
            await new JsonNavigationStore().getRelationships(input));
    }
    fs.rmSync(manifest.file);
    assert.deepEqual(await new JsonNavigationStore().getRelationshipAdjacency(input),
        await new JsonNavigationStore().getRelationships(input));
});

test('compact publication ownership replaces old state and respects LRU, idle and memory-pressure release', async t => {
    const root = rootFor(t);
    const first = await publication(root, 'publication-a');
    const replacement = await publication(root, 'publication-b');
    const other = await publication(path.join(root, 'other'));
    const third = await publication(path.join(root, 'third'));
    let available = 1000;
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const store = new JsonNavigationStore({
        maxRelationshipRoots: 2, idleMs: 20, lowMemoryThresholdBytes: 100,
        availableMemoryBytes: () => available,
    });
    await store.getRelationshipAdjacency(first);
    await store.getRelationshipAdjacency(replacement);
    assert.equal(store.hasResidentRelationshipAdjacency(first), false);
    assert.equal(store.hasResidentRelationshipAdjacency(replacement), true);
    await store.getRelationshipAdjacency(other);
    await store.getRelationshipAdjacency(third);
    assert.equal(store.hasResidentRelationshipAdjacency(replacement), false);
    assert.equal(store.hasResidentRelationshipAdjacency(other), true);
    available = 0;
    await store.getRelationshipAdjacency(replacement);
    assert.equal(store.hasResidentRelationshipAdjacency(other), false);
    assert.equal(store.hasResidentRelationshipAdjacency(third), false);
    assert.equal(store.hasResidentRelationshipAdjacency(replacement), true);
    t.mock.timers.tick(19);
    assert.equal(store.hasResidentRelationshipAdjacency(replacement), true);
    t.mock.timers.tick(1);
    assert.equal(store.hasResidentRelationshipAdjacency(replacement), false);
});

test('a completed old projection cannot reinsert itself over a newer publication', async t => {
    const root = rootFor(t);
    const first = await publication(root, 'publication-a');
    const second = await publication(root, 'publication-b');
    const store = new JsonNavigationStore({ idleMs: 0, lowMemoryThresholdBytes: 0 });
    let release!: () => void;
    let started!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const observed = new Promise<void>(resolve => { started = resolve; });
    const originalStat = NavigationPack.open.bind(NavigationPack);
    let intercepted = false;
    t.mock.method(NavigationPack, 'open', async (...args: Parameters<typeof NavigationPack.open>) => {
        if (!intercepted && String(args[0]).startsWith(first.navigationRoot)) {
            intercepted = true;
            started();
            await blocked;
        }
        return originalStat(...args);
    });
    const stale = store.getRelationshipAdjacency(first);
    await observed;
    try {
        assert.equal((await store.getRelationshipAdjacency(second)).status, 'ok');
    } finally {
        release();
    }
    assert.equal((await stale).status, 'ok');
    assert.equal(store.hasResidentRelationshipAdjacency(first), false);
    assert.equal(store.hasResidentRelationshipAdjacency(second), true);
});

test('the explicit projection reader visits validated shards before reading the next bounded batch', async t => {
    const root = rootFor(t);
    const files = Array.from({ length: 70 }, (_, index) => String(index).padStart(3, '0') + '.ts');
    const input = await publication(root, 'publication-a', files.map(file => edge({ file })), files);
    const read = t.mock.method(NavigationPack.prototype, 'read');
    const observations: Array<{ file: string; reads: number; count: number }> = [];
    const result = await readRelationshipSidecarProjection({
        ...input,
        projectShard: (file, records) => {
            observations.push({
                file, count: records.length,
                reads: read.mock.calls.filter(call => String(call.arguments[0]).includes('/by-file/')).length,
            });
        },
    });
    assert.equal(result.status, 'ok');
    assert.deepEqual(observations.map(row => row.file), files);
    assert.equal(observations[0]!.reads, 64);
    assert.equal(observations[63]!.reads, 64);
    assert.equal(observations[64]!.reads, 70);
    assert.ok(observations.every(row => row.count === 1));
    assert.equal('records' in result, false);
    assert.equal('analysisByFile' in result, false);
});
