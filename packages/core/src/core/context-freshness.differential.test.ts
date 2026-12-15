import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FileSynchronizer, type SourceFreshnessPathComparison } from '../sync/synchronizer';
import type { PublicationSourceCheckpoint } from '../sync/snapshot-codec';
import {
    tryCollectPublicationSourceControls,
    tryDiscoverPackageOwnershipSourceControls,
} from '../generation/publication-source-controls';
import { MAX_INDEXED_SOURCE_FILE_BYTES } from '../config/index-policy';
import { Context } from './context';
import { Embedding, EMBEDDING_NORMALIZATION_POLICY_VERSION } from '../embedding';
import { NativeVectorDatabase } from '../vectordb/native-vectordb';
import type { ResolutionProjectAnalyzer } from '../relationships/resolution';

/**
 * Deterministic stand-in for resolution-control discovery: the controls a
 * TypeScript project analyzer would report for this fixture (the root
 * tsconfig and a referenced declaration output), present on disk only.
 * Package-ownership controls (package.json, pnpm-workspace.yaml) are
 * discovered by the real production code inside
 * collectPublicationSourceControls, never by this stub.
 */
const RESOLUTION_CONTROL_CANDIDATES = ['tsconfig.json', 'lib/dist/index.d.ts'] as const;
const stubAnalyzer = {
    supportsLanguage: () => true,
    analyze: async () => ({ language: 'typescript', occurrencesByFile: new Map() }),
    getSourceControlFiles: async ({ rootPath }: { rootPath: string }) =>
        RESOLUTION_CONTROL_CANDIDATES.filter((rel) => fs.existsSync(path.join(rootPath, rel))),
} as unknown as ResolutionProjectAnalyzer;

type CompareOutcome = {
    readonly full: SourceFreshnessPathComparison;
    readonly final: SourceFreshnessPathComparison;
    readonly fast: 'compared' | 'additional-controls-required' | 'unavailable';
};

const IGNORES = ['ignored.ts', 'lib/dist/**'];
const EXTENSIONS = ['.ts', '.js'];

function makeRoot(
    t: { after(fn: () => void): void },
    prefix: string,
    files: Record<string, string | Buffer>,
): string {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    for (const [rel, content] of Object.entries(files)) {
        const abs = path.join(root, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, content);
    }
    return root;
}

async function makeCheckpoint(
    root: string,
    ignores: readonly string[],
    extensions: readonly string[],
    additional: readonly string[],
): Promise<PublicationSourceCheckpoint> {
    const synchronizer = new FileSynchronizer(root, [...ignores], [...extensions], {
        additionalObservablePaths: additional,
    });
    return (await synchronizer.prepareChanges()).sourceCheckpoint;
}

/** Full oracle: comparePathsToOwnedCheckpoint with the full collected control set. */
async function fullOracle(
    root: string,
    checkpoint: PublicationSourceCheckpoint,
    ignores: readonly string[],
    extensions: readonly string[],
    paths: readonly string[],
): Promise<SourceFreshnessPathComparison> {
    const collected = await tryCollectPublicationSourceControls(
        'context-freshness-differential-oracle',
        root,
        checkpoint.fileHashes.map(([rel]) => rel),
        stubAnalyzer,
    );
    if (!collected) return { status: 'unavailable' };
    return new FileSynchronizer(root, [...ignores], [...extensions], {
        sourceCheckpoint: checkpoint,
        additionalObservablePaths: collected.publicationSourceControls,
    }).comparePathsToOwnedCheckpoint(paths);
}

/**
 * Optimized final result, mirroring Context.compareSourcePathsToFreshnessCheckpoint:
 * package-ownership controls first (malformed workspace -> unavailable), then
 * the fast-path prequel; only a deferral pays for full control discovery.
 * The invariant under test: final deep-equals the full oracle, and the fast
 * path never reports compared/matches when the oracle does not match.
 */
async function compareAll(
    label: string,
    root: string,
    checkpoint: PublicationSourceCheckpoint,
    ignores: readonly string[],
    extensions: readonly string[],
    paths: readonly string[],
): Promise<CompareOutcome> {
    const full = await fullOracle(root, checkpoint, ignores, extensions, paths);
    const packageControls = await tryDiscoverPackageOwnershipSourceControls(
        'context-freshness-differential-fast',
        root,
    );
    if (!packageControls) {
        assert.deepEqual(full, { status: 'unavailable' }, `${label}: malformed controls must make the oracle unavailable too`);
        return { full, final: { status: 'unavailable' }, fast: 'unavailable' };
    }
    const fast = await new FileSynchronizer(root, [...ignores], [...extensions], {
        sourceCheckpoint: checkpoint,
        additionalObservablePaths: packageControls,
    }).comparePathsToOwnedCheckpointFastPath(paths);
    const outcome: CompareOutcome = fast.status === 'compared'
        ? { full, final: fast.comparison, fast: 'compared' }
        : { full, final: full, fast: 'additional-controls-required' };
    assert.deepEqual(outcome.final, full, `${label}: fast-prequel final result must equal the full oracle`);
    if (full.status !== 'matches') {
        assert.notEqual(outcome.final.status, 'matches', `${label}: must never fast-path to matches`);
    }
    return outcome;
}

function write(root: string, rel: string, content: string | Buffer): void {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
}

test('differential freshness: clean, modified sources, and every control class agree with the full oracle', async (t) => {
    const root = makeRoot(t, 'satori-freshness-diff-', {
        'main.ts': 'export const value = 1;\n',
        'app.js': 'export const script = 1;\n',
        'package.json': '{"name":"fixture"}\n',
        'tsconfig.json': '{"include":["*.ts"]}\n',
        'Cargo.toml': '[package]\nname = "fixture"\n',
        'lib/dist/index.d.ts': 'export declare const v: number;\n',
    });
    const checkpoint = await makeCheckpoint(root, IGNORES, EXTENSIONS, [
        'package.json', 'tsconfig.json', 'lib/dist/index.d.ts',
    ]);
    const compare = (label: string, paths: readonly string[]) =>
        compareAll(label, root, checkpoint, IGNORES, EXTENSIONS, paths);

    // Clean no-op on normal sources: the fast path proves it locally.
    let outcome = await compare('clean sources', ['main.ts', 'app.js']);
    assert.deepEqual(outcome.final, { status: 'matches' });
    assert.equal(outcome.fast, 'compared');

    // Modified normal sources differ in both paths.
    write(root, 'main.ts', 'export const value = 2;\n');
    outcome = await compare('modified main.ts', ['main.ts']);
    assert.deepEqual(outcome.final, { status: 'differs' });
    assert.equal(outcome.fast, 'compared');
    write(root, 'main.ts', 'export const value = 1;\n');

    write(root, 'app.js', 'export const script = 2;\n');
    outcome = await compare('modified app.js', ['app.js']);
    assert.deepEqual(outcome.final, { status: 'differs' });
    write(root, 'app.js', 'export const script = 1;\n');

    // Modified package.json (package-ownership control) differs.
    write(root, 'package.json', '{"name":"changed"}\n');
    outcome = await compare('modified package.json', ['package.json']);
    assert.deepEqual(outcome.final, { status: 'differs' });
    write(root, 'package.json', '{"name":"fixture"}\n');

    // Modified tsconfig.json: not a package control, so the fast path must
    // defer and the final (full) result differs.
    write(root, 'tsconfig.json', '{"include":["*.ts"],"compilerOptions":{"strict":true}}\n');
    outcome = await compare('modified tsconfig.json', ['tsconfig.json']);
    assert.deepEqual(outcome.final, { status: 'differs' });
    assert.equal(outcome.fast, 'additional-controls-required');
    write(root, 'tsconfig.json', '{"include":["*.ts"]}\n');

    // Modified referenced .d.ts (resolution control, ignored by policy):
    // fast path defers, final differs.
    write(root, 'lib/dist/index.d.ts', 'export declare const v: string;\n');
    outcome = await compare('modified referenced d.ts', ['lib/dist/index.d.ts']);
    assert.deepEqual(outcome.final, { status: 'differs' });
    assert.equal(outcome.fast, 'additional-controls-required');
    write(root, 'lib/dist/index.d.ts', 'export declare const v: number;\n');

    // Added pnpm-workspace.yaml is a package control: both differ.
    write(root, 'pnpm-workspace.yaml', 'packages:\n  - "."\n');
    outcome = await compare('added pnpm-workspace.yaml', ['pnpm-workspace.yaml']);
    assert.deepEqual(outcome.final, { status: 'differs' });
    fs.unlinkSync(path.join(root, 'pnpm-workspace.yaml'));

    // Cargo.toml is excluded from publication *control discovery* (a
    // malformed Cargo manifest must never make freshness unavailable), but
    // it is a semantic-auxiliary observable file at scan time
    // (isObservableFileObservationByPolicy), so it sits in the checkpoint
    // and a modification differs in BOTH paths -- the differential property
    // (fast prequel == full oracle) is what is asserted here.
    write(root, 'Cargo.toml', '[package]\nname = "changed"\n');
    outcome = await compare('modified Cargo.toml', ['Cargo.toml']);
    assert.deepEqual(outcome.final, { status: 'differs' });
    assert.equal(outcome.fast, 'compared');
    // Malformed Cargo.toml: discovery ignores Cargo entirely, so freshness
    // stays computable (differs) instead of unavailable.
    write(root, 'Cargo.toml', '[workspace]\nmembers = 42\n');
    outcome = await compare('malformed Cargo.toml', ['Cargo.toml']);
    assert.deepEqual(outcome.final, { status: 'differs' });
    write(root, 'Cargo.toml', '[package]\nname = "fixture"\n');

    // Ignored path: fast path defers (listing it could flip the observation),
    // full oracle still matches because no control set lists it.
    write(root, 'ignored.ts', 'export const ignored = 1;\n');
    outcome = await compare('added ignored.ts', ['ignored.ts']);
    assert.deepEqual(outcome.final, { status: 'matches' });
    assert.equal(outcome.fast, 'additional-controls-required');
    fs.unlinkSync(path.join(root, 'ignored.ts'));

    // Binary (non-observable by policy) path: defers, final matches.
    write(root, 'blob.bin', Buffer.from([0x00, 0xff, 0xfe, 0x41, 0x00]));
    outcome = await compare('added binary blob', ['blob.bin']);
    assert.deepEqual(outcome.final, { status: 'matches' });
    assert.equal(outcome.fast, 'additional-controls-required');
    fs.unlinkSync(path.join(root, 'blob.bin'));

    // Oversized (non-observable by policy) path: defers, final matches.
    write(root, 'big.ts', Buffer.alloc(MAX_INDEXED_SOURCE_FILE_BYTES + 1, 0x61));
    outcome = await compare('added oversized ts', ['big.ts']);
    assert.deepEqual(outcome.final, { status: 'matches' });
    assert.equal(outcome.fast, 'additional-controls-required');
    fs.unlinkSync(path.join(root, 'big.ts'));

    // Back to the checkpoint state: everything matches again.
    outcome = await compare('restored clean', ['main.ts', 'app.js', 'package.json', 'tsconfig.json']);
    assert.deepEqual(outcome.final, { status: 'matches' });
});

test('differential freshness: added tsconfig differs via deferral to the full oracle', async (t) => {
    const root = makeRoot(t, 'satori-freshness-diff-add-', {
        'main.ts': 'export const value = 1;\n',
        'package.json': '{"name":"fixture"}\n',
    });
    const checkpoint = await makeCheckpoint(root, IGNORES, EXTENSIONS, ['package.json']);
    write(root, 'tsconfig.json', '{"include":["*.ts"]}\n');
    const outcome = await compareAll('added tsconfig', root, checkpoint, IGNORES, EXTENSIONS, ['tsconfig.json']);
    assert.deepEqual(outcome.final, { status: 'differs' });
    assert.equal(outcome.fast, 'additional-controls-required');
});

test('differential freshness: malformed pnpm-workspace.yaml is unavailable in both paths', async (t) => {
    t.mock.method(console, 'warn', () => undefined);
    const root = makeRoot(t, 'satori-freshness-diff-malformed-', {
        'main.ts': 'export const value = 1;\n',
        'package.json': '{"name":"fixture"}\n',
    });
    const checkpoint = await makeCheckpoint(root, IGNORES, EXTENSIONS, ['package.json']);
    write(root, 'pnpm-workspace.yaml', 'packages: 42\n');
    const outcome = await compareAll('malformed workspace', root, checkpoint, IGNORES, EXTENSIONS, ['main.ts']);
    assert.deepEqual(outcome.full, { status: 'unavailable' });
    assert.deepEqual(outcome.final, { status: 'unavailable' });
});

test('chaos: same-inode content mutation (same size) differs in both paths', async (t) => {
    const root = makeRoot(t, 'satori-freshness-diff-inode-', {
        'main.ts': 'export const value = AAAA;\n',
        'package.json': '{"name":"fixture"}\n',
    });
    const checkpoint = await makeCheckpoint(root, IGNORES, EXTENSIONS, ['package.json']);
    const abs = path.join(root, 'main.ts');
    const before = fs.statSync(abs);
    // Same inode, same size, different content (writeFileSync truncates in place).
    fs.writeFileSync(abs, 'export const value = BBBB;\n');
    const after = fs.statSync(abs);
    assert.equal(after.ino, before.ino);
    assert.equal(after.size, before.size);
    const outcome = await compareAll('same-inode same-size', root, checkpoint, IGNORES, EXTENSIONS, ['main.ts']);
    assert.deepEqual(outcome.final, { status: 'differs' });
    assert.equal(outcome.fast, 'compared');
});

test('chaos: atomic rename replacement with same size and pinned mtime never fast-paths to matches', async (t) => {
    const root = makeRoot(t, 'satori-freshness-diff-rename-', {
        'main.ts': 'export const value = AAAA;\n',
        'package.json': '{"name":"fixture"}\n',
    });
    const checkpoint = await makeCheckpoint(root, IGNORES, EXTENSIONS, ['package.json']);
    const abs = path.join(root, 'main.ts');
    const before = fs.statSync(abs);
    const staging = path.join(root, '.main.ts.replacement');
    fs.writeFileSync(staging, 'export const value = CCCC;\n');
    assert.equal(fs.statSync(staging).size, before.size);
    // Pin the replacement mtime to the checkpoint-era mtime (as a racy writer
    // inside the stat-witness margin would); ctime and inode still change.
    fs.utimesSync(staging, before.atime, before.mtime);
    assert.ok(Math.abs(fs.statSync(staging).mtimeMs - before.mtimeMs) < 2,
        'replacement mtime must be pinned to the original within float-ms rounding');
    fs.renameSync(staging, abs);
    const outcome = await compareAll('atomic rename same-size', root, checkpoint, IGNORES, EXTENSIONS, ['main.ts']);
    assert.deepEqual(outcome.full, { status: 'differs' });
    assert.deepEqual(outcome.final, { status: 'differs' });
    assert.notEqual(outcome.final.status, 'matches');
});

test('chaos: same-inode growth past the policy cap mid-probe never proves matches', async (t) => {
    const root = makeRoot(t, 'satori-freshness-diff-growth-', {
        'main.ts': 'export const value = 1;\n',
        'package.json': '{"name":"fixture"}\n',
    });
    const checkpoint = await makeCheckpoint(root, IGNORES, EXTENSIONS, ['package.json']);
    // 'run' is absent from the checkpoint, so its expected hash is undefined.
    // It starts as a small shebang script, then grows past the policy size
    // cap on the same inode while being probed.
    const candidate = path.join(root, 'run');
    fs.writeFileSync(candidate, '#!/usr/bin/env python3\nprint("x")\n');
    const probeHandle = await fs.promises.open(candidate, 'r');
    const fileHandlePrototype = Object.getPrototypeOf(probeHandle) as {
        read: (...args: unknown[]) => Promise<unknown>;
    };
    await probeHandle.close();
    const originalRead = fileHandlePrototype.read;
    let mutated = false;
    fileHandlePrototype.read = async function (this: unknown, ...args: unknown[]) {
        const result = await (originalRead as (...inner: unknown[]) => Promise<unknown>).apply(this, args);
        if (!mutated) {
            mutated = true;
            const fd = fs.openSync(candidate, 'a');
            try {
                fs.writeSync(fd, Buffer.alloc(MAX_INDEXED_SOURCE_FILE_BYTES + 1, 0x78));
            } finally {
                fs.closeSync(fd);
            }
        }
        return result;
    };
    try {
        const fast = await new FileSynchronizer(root, IGNORES, EXTENSIONS, {
            sourceCheckpoint: checkpoint,
        }).comparePathsToOwnedCheckpointFastPath(['run']);
        assert.ok(
            fast.status !== 'compared' || fast.comparison.status !== 'matches',
            `same-inode size transition must not prove matches: ${JSON.stringify(fast)}`,
        );
    } finally {
        fileHandlePrototype.read = originalRead;
    }
    assert.equal(mutated, true);
    // If 'run' were listed as a control, the full comparison proves the
    // difference the fast path was required to protect.
    const fullWithControl = await new FileSynchronizer(root, IGNORES, EXTENSIONS, {
        sourceCheckpoint: checkpoint,
        additionalObservablePaths: ['run'],
    }).comparePathsToOwnedCheckpoint(['run']);
    assert.deepEqual(fullWithControl, { status: 'differs' });
    // And the differential final result still equals the collected-controls oracle.
    const outcome = await compareAll('growth settled', root, checkpoint, IGNORES, EXTENSIONS, ['run']);
    assert.deepEqual(outcome.final, outcome.full);
});

class FixtureEmbedding extends Embedding {
    protected maxTokens = 8192;
    getDimension() { return 4; }
    getProvider() { return 'fixture'; }
    getIdentity() {
        return {
            provider: 'fixture',
            model: 'fixture',
            dimension: 4,
            artifactDigest: null,
            normalizationPolicy: EMBEDDING_NORMALIZATION_POLICY_VERSION,
        };
    }
    async detectDimension() { return 4; }
    async embedQuery() { return { vector: [1, 0, 0, 0], dimension: 4 }; }
    async embedDocuments(texts: string[]) { return Promise.all(texts.map(() => this.embedQuery())); }
}

test('differential freshness: Context.compareSourcePathsToFreshnessCheckpoint equals the full oracle', async (t) => {
    t.mock.method(console, 'warn', () => undefined);
    const root = makeRoot(t, 'satori-freshness-diff-context-', {
        'satori.toml': '[index]\nprofile = "minimal"\n',
        'package.json': '{"name":"fixture"}\n',
        'main.ts': 'export const value = 1;\n',
        'app.js': 'export const script = 1;\n',
        'Cargo.toml': '[package]\nname = "fixture"\n',
        '.gitignore': 'ignored.ts\n',
    });
    const database = new NativeVectorDatabase({ databasePath: path.join(root, '..', `vectors-${path.basename(root)}`) });
    const context = new Context({
        embedding: new FixtureEmbedding(),
        vectorDatabase: database,
        semanticAnalyzer: {
            supportsLanguage: () => false,
            analyze: async (input) => ({ language: input.language, occurrencesByFile: new Map() }),
        },
    });
    try {
        await context.indexCodebase(root);
        const publication = context.getCurrentPublication(root);
        assert.ok(publication);
        const checkpoint = context.getPublicationSourceCheckpoint(publication);
        assert.ok(checkpoint);
        const ignores = publication.publication.policy.effectiveIgnorePatterns;
        const extensions = publication.publication.policy.supportedExtensions;
        const assertContext = async (label: string, paths: readonly string[], expectedStatus?: string) => {
            const actual = await context.compareSourcePathsToFreshnessCheckpoint(root, paths);
            const oracle = await fullOracle(root, checkpoint, ignores, extensions, paths);
            assert.deepEqual(actual, oracle, `${label}: Context prequel must equal full oracle`);
            if (expectedStatus) assert.equal(actual.status, expectedStatus, label);
            return actual;
        };

        await assertContext('context clean', ['main.ts', 'app.js'], 'matches');

        write(root, 'main.ts', 'export const value = 2;\n');
        await assertContext('context modified main.ts', ['main.ts'], 'differs');
        write(root, 'main.ts', 'export const value = 1;\n');

        write(root, 'package.json', '{"name":"changed"}\n');
        await assertContext('context modified package.json', ['package.json'], 'differs');
        write(root, 'package.json', '{"name":"fixture"}\n');

        write(root, 'tsconfig.json', '{"include":["*.ts"]}\n');
        await assertContext('context added tsconfig.json', ['tsconfig.json'], 'differs');
        fs.unlinkSync(path.join(root, 'tsconfig.json'));

        write(root, 'pnpm-workspace.yaml', 'packages:\n  - "."\n');
        await assertContext('context added pnpm-workspace.yaml', ['pnpm-workspace.yaml'], 'differs');
        fs.unlinkSync(path.join(root, 'pnpm-workspace.yaml'));

        // Cargo.toml is filtered out of control discovery, but it is a
        // semantic-auxiliary observable in the checkpoint scan, so a
        // modification differs in both the prequel and the full oracle
        // (and a malformed Cargo manifest must stay computable, not
        // unavailable, because discovery never parses it).
        write(root, 'Cargo.toml', '[package]\nname = "changed"\n');
        await assertContext('context modified Cargo.toml', ['Cargo.toml'], 'differs');
        write(root, 'Cargo.toml', '[workspace]\nmembers = 42\n');
        await assertContext('context malformed Cargo.toml', ['Cargo.toml'], 'differs');
        write(root, 'Cargo.toml', '[package]\nname = "fixture"\n');

        write(root, 'ignored.ts', 'export const ignored = 1;\n');
        await assertContext('context added ignored.ts', ['ignored.ts'], 'matches');
        fs.unlinkSync(path.join(root, 'ignored.ts'));

        write(root, 'blob.bin', Buffer.from([0x00, 0xff, 0xfe, 0x41]));
        await assertContext('context added binary', ['blob.bin'], 'matches');
        fs.unlinkSync(path.join(root, 'blob.bin'));

        write(root, 'pnpm-workspace.yaml', 'packages: 42\n');
        await assertContext('context malformed workspace', ['main.ts'], 'unavailable');
        fs.unlinkSync(path.join(root, 'pnpm-workspace.yaml'));

        await assertContext('context restored clean', ['main.ts'], 'matches');
    } finally {
        await context.dispose();
        await database.close();
        // The vector database lives beside the fixture root (inside its
        // parent temp dir), outside the t.after cleanup of the root itself.
        fs.rmSync(path.join(path.dirname(root), `vectors-${path.basename(root)}`), { recursive: true, force: true });
    }
});
