import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ignore from 'ignore';
import {
    observeSynchronizerPath,
    observeSynchronizerPathWithSensitivity,
    runBoundedWorkers,
    scanSynchronizerState,
    type SynchronizerScanContext,
} from './sync-scan';
import type { FileStatSignature } from './sync-scan';
import { buildPublicationSourceCheckpoint, publicationSourceCheckpointState } from './snapshot-codec';
import { SOURCE_STAT_WITNESS_RACY_MARGIN_MS } from './source-stat-witness';
import { IndexPolicyProbeRejections } from '../config/index-policy';

const SPARSE_ANCHOR_BYTES = 256 * 1024 * 1024;

function sha256(value: string): string {
    return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'satori-sync-scan-'));
    try {
        await fn(dir);
    } finally {
        await fs.promises.rm(dir, { recursive: true, force: true });
    }
}

/** Sparse anchor: first 8 KiB are 'a', the rest are zeros. Fast to create, slow to hash. */
function writeSparseAnchor(filePath: string, bytes = SPARSE_ANCHOR_BYTES): void {
    const fd = fs.openSync(filePath, 'w');
    try {
        fs.writeSync(fd, Buffer.alloc(8192, 'a'));
        fs.ftruncateSync(fd, bytes);
    } finally {
        fs.closeSync(fd);
    }
}

function makeContext(
    rootDir: string,
    options: {
        ignorePatterns?: string[];
        extensions?: string[];
        forceFullHash?: boolean;
        hashConcurrency?: number;
        additionalObservablePaths?: ReadonlySet<string>;
        excludedPaths?: ReadonlySet<string>;
        previousHashes?: Map<string, string>;
        previousStats?: Map<string, FileStatSignature>;
    } = {},
): SynchronizerScanContext {
    const matcher = ignore();
    matcher.add(options.ignorePatterns ?? []);
    return {
        rootDir,
        ignoreMatcher: matcher,
        supportedExtensions: options.extensions ?? ['.ts'],
        forceFullHash: options.forceFullHash ?? true,
        hashConcurrency: options.hashConcurrency ?? 4,
        additionalObservablePaths: options.additionalObservablePaths,
        excludedPaths: options.excludedPaths,
        previousHashes: options.previousHashes ?? new Map(),
        previousStats: options.previousStats ?? new Map(),
    };
}

test('runBoundedWorkers enforces the concurrency bound deterministically', async () => {
    let active = 0;
    let peak = 0;
    let completed = 0;
    const gates: Array<() => void> = [];

    const promise = runBoundedWorkers(3, 7, async (index) => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise<void>((resolve) => gates.push(resolve));
        active -= 1;
        completed += 1;
        return index * 2;
    });

    // The first three workers start synchronously and park on their gates.
    assert.equal(peak, 3);
    assert.equal(active, 3);
    assert.equal(gates.length, 3);

    // Releasing one gate lets that worker finish and immediately claim the next
    // item, so the in-flight count returns to the bound before any further work.
    gates.shift()!();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(completed, 1);
    assert.equal(active, 3);
    assert.equal(gates.length, 3);
    assert.equal(peak, 3);

    while (gates.length > 0) {
        gates.shift()!();
        await new Promise<void>((resolve) => setImmediate(resolve));
    }
    assert.deepEqual(await promise, [0, 2, 4, 6, 8, 10, 12]);
    assert.equal(completed, 7);
    assert.equal(peak, 3);
});

test('runBoundedWorkers preserves order and works below and above the bound', async () => {
    assert.deepEqual(
        await runBoundedWorkers(1, 3, async (index) => index),
        [0, 1, 2],
    );
    assert.deepEqual(
        await runBoundedWorkers(10, 3, async (index) => index),
        [0, 1, 2],
    );
    await assert.rejects(
        () => runBoundedWorkers(2, 3, async (index) => {
            if (index === 1) throw new Error('worker failed');
            return index;
        }),
        /worker failed/,
    );
});

test('scanSynchronizerState returns complete immutable scan results', async () => {
    await withTempDir(async (rootDir) => {
        fs.mkdirSync(path.join(rootDir, 'nested'), { recursive: true });
        fs.writeFileSync(path.join(rootDir, 'a.ts'), 'export const a = 1;\n', 'utf8');
        fs.writeFileSync(path.join(rootDir, 'nested', 'b.ts'), 'export const b = 2;\n', 'utf8');
        fs.writeFileSync(path.join(rootDir, 'ignored.txt'), 'not indexed\n', 'utf8');

        const previousHashes = new Map([['stale.ts', 'old-hash']]);
        const previousStats = new Map([['stale.ts', { size: 1, mtimeMs: 1, ctimeMs: 1 }]]);
        const output = await scanSynchronizerState(makeContext(rootDir, {
            previousHashes,
            previousStats,
        }));

        assert.equal(output.hashedCount, 2);
        assert.equal(output.partialScan, false);
        assert.deepEqual(output.unscannedDirPrefixes, []);
        assert.equal(output.unreadableFiles.size, 0);
        assert.deepEqual(
            [...output.fileHashes.keys()].sort(),
            ['a.ts', 'nested/b.ts'],
        );
        assert.equal(output.fileHashes.get('a.ts'), sha256('export const a = 1;\n'));
        assert.equal(output.fileHashes.get('nested/b.ts'), sha256('export const b = 2;\n'));
        // The scan never mutates the caller's previous evidence.
        assert.equal(previousHashes.has('stale.ts'), true);
        // Results are fresh maps, not aliases of the context evidence.
        assert.notEqual(output.fileHashes, previousHashes);
    });
});

test('scanSynchronizerState reuses a probe rejection only while the stat witness is unchanged', async () => {
    await withTempDir(async (rootDir) => {
        const scriptPath = path.join(rootDir, 'tool');
        fs.writeFileSync(scriptPath, '#!/usr/bin/env python3\nprint(1)\n', 'utf8');
        const scan = (probeRejections?: IndexPolicyProbeRejections) => scanSynchronizerState({
            ...makeContext(rootDir, { forceFullHash: false }),
            probeRejections,
        });
        assert.deepEqual([...(await scan()).fileHashes.keys()], ['tool']);

        // A recorded rejection with the current witness skips the content probe.
        const rejections = new IndexPolicyProbeRejections();
        assert.equal(rejections.bind(new Set(['.ts'])), true);
        rejections.record('tool', fs.statSync(scriptPath));
        assert.deepEqual([...(await scan(rejections)).fileHashes.keys()], []);

        // Any write changes the witness, so the scan probes the file again.
        fs.writeFileSync(scriptPath, '#!/usr/bin/env python3\nprint(2)\nprint(3)\n', 'utf8');
        assert.deepEqual([...(await scan(rejections)).fileHashes.keys()], ['tool']);
        assert.equal(rejections.bind(new Set(['.ts', '.py'])), false);
    });
});

test('scanSynchronizerState honors the ignore matcher and skips symlinks', async () => {
    await withTempDir(async (rootDir) => {
        const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-sync-scan-outside-'));
        try {
            fs.writeFileSync(path.join(rootDir, 'keep.ts'), 'export const keep = true;\n', 'utf8');
            fs.writeFileSync(path.join(rootDir, 'skip.ts'), 'export const skip = true;\n', 'utf8');
            fs.writeFileSync(path.join(outside, 'external.ts'), 'export const external = true;\n', 'utf8');
            let linked = false;
            try {
                fs.symlinkSync(path.join(outside, 'external.ts'), path.join(rootDir, 'linked.ts'));
                linked = true;
            } catch {
                // Platform without symlink support: nothing to skip via symlink.
            }

            const output = await scanSynchronizerState(makeContext(rootDir, {
                ignorePatterns: ['skip.ts'],
            }));
            assert.deepEqual([...output.fileHashes.keys()].sort(), ['keep.ts']);
            if (linked) {
                assert.equal(output.fileHashes.has('linked.ts'), false);
            }
        } finally {
            fs.rmSync(outside, { recursive: true, force: true });
        }
    });
});

test('scanSynchronizerState rehashes legacy and racy same-size observations even after time passes', async (t) => {
    await withTempDir(async (rootDir) => {
        const file = path.join(rootDir, 'a.ts');
        fs.writeFileSync(file, 'bravo();');
        const { size, mtimeMs, ctimeMs } = fs.statSync(file);
        const capturedAt = Math.max(mtimeMs, ctimeMs);
        t.mock.method(Date, 'now', () => capturedAt + 60_000);
        // Simulate a same-tick edit: the old bytes had exactly the current stat tuple.
        for (const previous of [
            { size, mtimeMs, ctimeMs },
            { size, mtimeMs, ctimeMs, observedAtMs: capturedAt },
        ]) {
            const context = makeContext(rootDir, {
                forceFullHash: false,
                previousHashes: new Map([['a.ts', sha256('alpha();')]]),
                previousStats: new Map([['a.ts', previous]]),
            });
            const scanned = await scanSynchronizerState(context);
            const forced = await scanSynchronizerState({ ...context, forceFullHash: true });
            assert.equal(scanned.fileHashes.get('a.ts'), sha256('bravo();'));
            assert.deepEqual(scanned.fileHashes, forced.fileHashes);
            assert.deepEqual(scanned.fileStats, forced.fileStats);
            assert.equal(scanned.hashedCount, 1);
            const restored = publicationSourceCheckpointState(buildPublicationSourceCheckpoint(rootDir, {
                fileHashes: scanned.fileHashes,
                fileStats: scanned.fileStats,
                unprocessedPaths: [],
            }));
            const next = await scanSynchronizerState(makeContext(rootDir, {
                forceFullHash: false,
                previousHashes: new Map(restored.fileHashes),
                previousStats: new Map(restored.fileStats),
            }));
            assert.equal(next.hashedCount, 0);
            assert.deepEqual(next.fileHashes, forced.fileHashes);
            assert.deepEqual(next.fileStats, forced.fileStats);
        }
    });
});

test('scanSynchronizerState reuses cached evidence and honors forceFullHash', async (t) => {
    await withTempDir(async (rootDir) => {
        fs.writeFileSync(path.join(rootDir, 'a.ts'), 'export const a = 1;\n', 'utf8');
        fs.writeFileSync(path.join(rootDir, 'b.ts'), 'export const b = 2;\n', 'utf8');

        // Exercise the cache hit with files already old enough when first hashed.
        const observedAtMs = Date.now() + SOURCE_STAT_WITNESS_RACY_MARGIN_MS + 100;
        t.mock.method(Date, 'now', () => observedAtMs);
        const first = await scanSynchronizerState(makeContext(rootDir, { forceFullHash: true }));
        assert.equal(first.hashedCount, 2);

        const second = await scanSynchronizerState(makeContext(rootDir, {
            forceFullHash: false,
            previousHashes: new Map(first.fileHashes),
            previousStats: new Map(first.fileStats),
        }));
        assert.equal(second.hashedCount, 0);
        assert.deepEqual(second.fileHashes, first.fileHashes);
        assert.deepEqual(second.fileStats, first.fileStats);

        const third = await scanSynchronizerState(makeContext(rootDir, {
            forceFullHash: true,
            previousHashes: new Map(first.fileHashes),
            previousStats: new Map(first.fileStats),
        }));
        assert.equal(third.hashedCount, 2);
    });
});

test('scanSynchronizerState preserves previous evidence for unreadable paths', async (t) => {
    if (typeof process.getuid === 'function' && process.getuid() === 0) {
        t.skip('cannot simulate unreadable paths as root');
        return;
    }
    await withTempDir(async (rootDir) => {
        fs.writeFileSync(path.join(rootDir, 'ok.ts'), 'export const ok = true;\n', 'utf8');
        const secretPath = path.join(rootDir, 'secret.ts');
        fs.writeFileSync(secretPath, 'export const secret = 1;\n', 'utf8');
        fs.chmodSync(secretPath, 0o000);

        const output = await scanSynchronizerState(makeContext(rootDir, {
            previousHashes: new Map([['secret.ts', 'previous-hash']]),
            previousStats: new Map([['secret.ts', { size: 21, mtimeMs: 21, ctimeMs: 21 }]]),
        }));

        assert.equal(output.partialScan, true);
        assert.equal(output.unreadableFiles.has('secret.ts'), true);
        // Unreadable files keep their last-known evidence instead of vanishing.
        assert.equal(output.fileHashes.get('secret.ts'), 'previous-hash');
        assert.deepEqual(output.fileStats.get('secret.ts'), { size: 21, mtimeMs: 21, ctimeMs: 21 });
        assert.equal(output.fileHashes.has('ok.ts'), true);
    });
});

test('scanSynchronizerState marks files unreadable when their directory moves during inspection', async (t) => {
    await withTempDir(async (rootDir) => {
        fs.mkdirSync(path.join(rootDir, 'a'));
        fs.writeFileSync(path.join(rootDir, 'a', 'x.ts'), 'export const x = 1;\n', 'utf8');
        fs.writeFileSync(path.join(rootDir, 'a', 'y.ts'), 'export const y = 1;\n', 'utf8');
        fs.writeFileSync(path.join(rootDir, 'top.ts'), 'export const top = 1;\n', 'utf8');
        // Reused evidence means neither the hash nor the policy probe reopens the files.
        const first = await scanSynchronizerState(makeContext(rootDir));
        const originalLstatSync = fs.lstatSync;
        let moved = false;
        t.mock.method(fs, 'lstatSync', (...args: Parameters<typeof originalLstatSync>) => {
            const result = originalLstatSync(...args);
            // The root listing is already read, so the renamed directory is never visited.
            if (!moved && String(args[0]).endsWith(`${path.sep}x.ts`)) {
                moved = true;
                fs.renameSync(path.join(rootDir, 'a'), path.join(rootDir, 'moved'));
            }
            return result;
        });

        const output = await scanSynchronizerState(makeContext(rootDir, {
            forceFullHash: false,
            previousHashes: new Map(first.fileHashes),
            previousStats: new Map(first.fileStats),
        }));

        assert.equal(moved, true);
        assert.equal(output.partialScan, true);
        assert.deepEqual([...output.unreadableFiles].sort(), ['a/x.ts', 'a/y.ts']);
        assert.deepEqual(output.unscannedDirPrefixes, []);
    });
});

test('scanSynchronizerState probes policy through the directory descriptor when the directory is replaced by an outside symlink', async (t) => {
    await withTempDir(async (rootDir) => {
        const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'satori-sync-scan-outside-')));
        try {
            const script = '#!/usr/bin/env python3\nprint("inside")\n';
            fs.mkdirSync(path.join(rootDir, 'a'));
            fs.writeFileSync(path.join(rootDir, 'a', 'run'), script, 'utf8');
            fs.writeFileSync(path.join(outside, 'run'), '#!/usr/bin/env python3\nprint("outside")\n', 'utf8');
            // Reused evidence means the hash does not reopen the file, so only the
            // extensionless shebang probe can read it.
            const first = await scanSynchronizerState(makeContext(rootDir));
            assert.equal(first.fileHashes.has('a/run'), true);
            const originalLstatSync = fs.lstatSync;
            const originalReadSync = fs.readSync;
            let moved = false;
            let outsideReads = 0;
            t.mock.method(fs, 'lstatSync', (...args: Parameters<typeof originalLstatSync>) => {
                const result = originalLstatSync(...args);
                if (!moved && String(args[0]).endsWith(`${path.sep}run`)) {
                    moved = true;
                    fs.renameSync(path.join(rootDir, 'a'), path.join(rootDir, 'moved'));
                    fs.symlinkSync(outside, path.join(rootDir, 'a'), 'dir');
                }
                return result;
            });
            t.mock.method(fs, 'readSync', (...args: Parameters<typeof originalReadSync>) => {
                if (fs.readlinkSync(`/proc/self/fd/${args[0]}`).startsWith(outside)) outsideReads += 1;
                return originalReadSync(...args);
            });

            const output = await scanSynchronizerState(makeContext(rootDir, {
                forceFullHash: false,
                previousHashes: new Map(first.fileHashes),
                previousStats: new Map(first.fileStats),
            }));

            assert.equal(moved, true);
            assert.equal(outsideReads, 0);
            assert.equal(output.partialScan, true);
            assert.deepEqual([...output.unreadableFiles], ['a/run']);
            assert.equal(output.fileHashes.get('a/run'), first.fileHashes.get('a/run'));
        } finally {
            fs.rmSync(outside, { recursive: true, force: true });
        }
    });
});

test('scanSynchronizerState records unreadable files that fail the index-policy probe', async (t) => {
    if (typeof process.getuid === 'function' && process.getuid() === 0) {
        t.skip('cannot simulate unreadable paths as root');
        return;
    }
    await withTempDir(async (rootDir) => {
        fs.writeFileSync(path.join(rootDir, 'ok.ts'), 'export const ok = true;\n', 'utf8');
        // An unknown extension triggers the shebang probe; a large .js triggers the large-asset probe.
        fs.writeFileSync(path.join(rootDir, 'notes.custom'), '#!/usr/bin/env node\n', 'utf8');
        fs.writeFileSync(path.join(rootDir, 'bundle.js'), 'x'.repeat(200 * 1024), 'utf8');
        fs.chmodSync(path.join(rootDir, 'notes.custom'), 0o000);
        fs.chmodSync(path.join(rootDir, 'bundle.js'), 0o000);

        const output = await scanSynchronizerState(makeContext(rootDir, {
            extensions: ['.ts', '.js'],
            previousHashes: new Map([['bundle.js', 'previous-hash']]),
            previousStats: new Map([['bundle.js', { size: 1, mtimeMs: 1, ctimeMs: 1 }]]),
        }));

        assert.equal(output.partialScan, true);
        assert.equal(output.unreadableFiles.has('notes.custom'), true);
        assert.equal(output.unreadableFiles.has('bundle.js'), true);
        assert.equal(output.fileHashes.get('bundle.js'), 'previous-hash');
        assert.equal(output.fileHashes.has('ok.ts'), true);
    });
});

for (const code of ['EACCES', 'ENOENT']) {
    test(`policy-probe ${code} preserves evidence while other files scan`, async (t) => {
        await withTempDir(async (rootDir) => {
            fs.writeFileSync(path.join(rootDir, 'ok.ts'), 'export const ok = true;\n');
            fs.writeFileSync(path.join(rootDir, 'notes.custom'), '#!/usr/bin/env node\nconsole.log(1);\n');
            fs.writeFileSync(path.join(rootDir, 'bundle.js'), `// bundle\n${'x'.repeat(200 * 1024)}`);
            const baseline = await scanSynchronizerState(makeContext(rootDir, { extensions: ['.ts', '.js'] }));
            const targets = ['notes.custom', 'bundle.js'];
            const originalOpen = fs.promises.open;
            t.mock.method(fs.promises, 'open', async (...args: Parameters<typeof originalOpen>) => {
                if (targets.some((target) => args[0] === path.join(rootDir, target))) {
                    throw Object.assign(new Error(`injected ${code}`), { code });
                }
                return originalOpen(...args);
            });
            const output = await scanSynchronizerState(makeContext(rootDir, {
                extensions: ['.ts', '.js'],
                previousHashes: new Map(baseline.fileHashes),
                previousStats: new Map(baseline.fileStats),
            }));
            assert.equal(output.partialScan, true);
            assert.deepEqual([...output.unreadableFiles].sort(), targets.sort());
            for (const target of targets) {
                assert.ok(baseline.fileHashes.has(target));
                assert.equal(output.fileHashes.get(target), baseline.fileHashes.get(target));
                assert.deepEqual(output.fileStats.get(target), baseline.fileStats.get(target));
            }
            assert.equal(output.fileHashes.get('ok.ts'), baseline.fileHashes.get('ok.ts'));
        });
    });
}

test('bounded hashing preserves complete hashes for empty, one-byte, and multi-chunk sources', async () => {
    await withTempDir(async (rootDir) => {
        const files = new Map([
            ['empty.ts', ''],
            ['one.ts', 'x'],
            ['chunks.ts', 'x'.repeat(128 * 1024) + 'z'],
        ]);
        for (const [file, content] of files) fs.writeFileSync(path.join(rootDir, file), content);
        const context = makeContext(rootDir);
        const scanned = await scanSynchronizerState(context);
        assert.deepEqual(scanned.fileHashes, new Map([...files].map(([file, content]) => [file, sha256(content)])));
        for (const [file, content] of files) {
            const observed = await observeSynchronizerPath(context, file);
            assert.equal(observed.kind, 'indexed');
            assert.equal(observed.hash, sha256(content));
        }
    });
});

test('observeSynchronizerPath reads at most one byte past the observed size of a growing file', async () => {
    await withTempDir(async (rootDir) => {
        const targetPath = path.join(rootDir, 'grow.ts');
        const original = 'export const grow = 1;\n';
        fs.writeFileSync(targetPath, original, 'utf8');

        // createHash runs after the size was observed and before the first read,
        // so growing the file here models a writer racing the hash read.
        const realCreateHash = crypto.createHash;
        let hashedBytes = 0;
        let grew = false;
        (crypto as { createHash: typeof crypto.createHash }).createHash = ((algorithm: string) => {
            const hasher = realCreateHash(algorithm);
            if (!grew) {
                grew = true;
                fs.appendFileSync(targetPath, 'y'.repeat(8 * 1024 * 1024));
            }
            const update = hasher.update.bind(hasher) as (chunk: Buffer) => crypto.Hash;
            hasher.update = ((chunk: Buffer) => {
                hashedBytes += chunk.length;
                return update(chunk);
            }) as typeof hasher.update;
            return hasher;
        }) as typeof crypto.createHash;
        try {
            await assert.rejects(
                () => observeSynchronizerPath(makeContext(rootDir), 'grow.ts'),
                /File changed while being hashed/,
            );
        } finally {
            (crypto as { createHash: typeof crypto.createHash }).createHash = realCreateHash;
        }
        assert.equal(grew, true);
        assert.ok(hashedBytes <= Buffer.byteLength(original) + 1, `hashed ${hashedBytes} bytes`);
    });
});

test('scanSynchronizerState bounds concurrent hashing to hashConcurrency', async () => {
    await withTempDir(async (rootDir) => {
        writeSparseAnchor(path.join(rootDir, 'anchor.ts'));
        fs.writeFileSync(path.join(rootDir, 'target.ts'), 'export const target = 1;\n', 'utf8');

        // With hashConcurrency=1 the sparse anchor is hashed first (sorted order),
        // so target.ts is not opened until the anchor hash finishes. Deleting it
        // during that window must land it in unreadableFiles, never in the results.
        const scanPromise = scanSynchronizerState(makeContext(rootDir, {
            hashConcurrency: 1,
            additionalObservablePaths: new Set(['anchor.ts']),
        }));
        await sleep(25);
        fs.rmSync(path.join(rootDir, 'target.ts'));

        const output = await scanPromise;
        assert.equal(output.fileHashes.has('target.ts'), false);
        assert.equal(output.unreadableFiles.has('target.ts'), true);
        assert.equal(output.fileHashes.has('anchor.ts'), true);
    });
});

test('scanSynchronizerState persists the signature of the bytes it hashed', async (t) => {
    await withTempDir(async (rootDir) => {
        const targetPath = path.join(rootDir, 'target.ts');
        fs.writeFileSync(targetPath, 'export const target = 1;\n', 'utf8');
        fs.utimesSync(targetPath, 1_600_000_000, 1_600_000_000);
        const oldMtime = fs.statSync(targetPath).mtimeMs;
        const capturedAt = Date.now();
        t.mock.method(Date, 'now', () => capturedAt);

        // Keep the scan-time witness old, but guarantee the same-size rewrite
        // precedes the hash open without depending on disk or timer speed.
        const originalLstat = fs.lstatSync;
        let rewrote = false;
        t.mock.method(fs, 'lstatSync', (...args: Parameters<typeof originalLstat>) => {
            const stat = originalLstat(...args);
            if (!rewrote && String(args[0]).endsWith(`${path.sep}target.ts`)) {
                assert.ok(stat);
                assert.equal(stat.mtimeMs, oldMtime);
                rewrote = true;
                fs.writeFileSync(targetPath, 'export const target = 2;\n', 'utf8');
            }
            return stat;
        });
        const output = await scanSynchronizerState(makeContext(rootDir));
        assert.equal(rewrote, true);
        const current = fs.statSync(targetPath);
        assert.notEqual(current.mtimeMs, oldMtime);
        const expectedSignature: FileStatSignature = {
            size: current.size,
            mtimeMs: Number(current.mtimeMs),
            ctimeMs: Number(current.ctimeMs),
        };
        assert.equal(output.fileHashes.get('target.ts'), sha256('export const target = 2;\n'));
        assert.deepEqual(output.fileStats.get('target.ts'), expectedSignature);
    });
});

test('scanSynchronizerState reapplies the index policy to the descriptor it hashes', async () => {
    const previousMaxBytes = process.env.SATORI_ALL_TEXT_MAX_BYTES;
    process.env.SATORI_ALL_TEXT_MAX_BYTES = '32';
    try {
        await withTempDir(async (rootDir) => {
            writeSparseAnchor(path.join(rootDir, 'anchor.ts'));
            const notesPath = path.join(rootDir, 'notes.unknown');
            fs.writeFileSync(notesPath, 'changed text\n', 'utf8');

            // The anchor occupies the single hash worker; growing notes.unknown
            // beyond the text limit during that window must re-run the policy
            // against the opened descriptor and drop the file.
            const scanPromise = scanSynchronizerState(makeContext(rootDir, {
                hashConcurrency: 1,
                extensions: ['.ts', '<all-text>'],
                additionalObservablePaths: new Set(['anchor.ts']),
            }));
            await sleep(25);
            fs.writeFileSync(notesPath, 'x'.repeat(64), 'utf8');
            const output = await scanPromise;

            assert.equal(output.fileHashes.has('notes.unknown'), false);
            assert.equal(output.fileStats.has('notes.unknown'), false);
        });
    } finally {
        if (previousMaxBytes === undefined) delete process.env.SATORI_ALL_TEXT_MAX_BYTES;
        else process.env.SATORI_ALL_TEXT_MAX_BYTES = previousMaxBytes;
    }
});

test('observeSynchronizerPath classifies explicit paths', async () => {
    await withTempDir(async (rootDir) => {
        const context = makeContext(rootDir, { ignorePatterns: ['ignored.ts'] });
        const absent = await observeSynchronizerPath(context, 'missing.ts');
        assert.equal(absent.kind, 'absent');

        fs.writeFileSync(path.join(rootDir, 'present.ts'), 'export const present = true;\n', 'utf8');
        const indexed = await observeSynchronizerPath(context, 'present.ts');
        assert.equal(indexed.kind, 'indexed');
        assert.equal(indexed.hash, sha256('export const present = true;\n'));

        fs.writeFileSync(path.join(rootDir, 'ignored.ts'), 'export const ignored = true;\n', 'utf8');
        const ignored = await observeSynchronizerPath(context, 'ignored.ts');
        assert.equal(ignored.kind, 'not_indexable');

        const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-sync-scan-outside-'));
        try {
            fs.writeFileSync(path.join(outside, 'external.ts'), 'export const external = true;\n', 'utf8');
            try {
                fs.symlinkSync(path.join(outside, 'external.ts'), path.join(rootDir, 'linked.ts'));
            } catch {
                return;
            }
            const linked = await observeSynchronizerPath(context, 'linked.ts');
            assert.equal(linked.kind, 'not_indexable');
        } finally {
            fs.rmSync(outside, { recursive: true, force: true });
        }
    });
});

test('observeSynchronizerPathWithSensitivity derives sensitivity from the same observation', async (t) => {
    await withTempDir(async (rootDir) => {
        const context = makeContext(rootDir, {
            ignorePatterns: ['ignored.ts'],
            excludedPaths: new Set(['excluded.ts']),
        });
        const sensitivityOf = async (file: string, sensitivityContext: SynchronizerScanContext = context) => {
            const withSensitivity = await observeSynchronizerPathWithSensitivity(sensitivityContext, file);
            // The wrapped form is exactly the sensitivity derivation's observation.
            assert.deepEqual(withSensitivity.observation, await observeSynchronizerPath(sensitivityContext, file));
            return withSensitivity;
        };

        assert.deepEqual(
            await sensitivityOf('missing.ts'),
            { observation: { kind: 'absent' }, additionalControlCouldAffect: false },
        );

        fs.writeFileSync(path.join(rootDir, 'present.ts'), 'export const present = true;\n', 'utf8');
        const present = await sensitivityOf('present.ts');
        assert.equal(present.observation.kind, 'indexed');
        assert.equal(present.additionalControlCouldAffect, false);

        fs.writeFileSync(path.join(rootDir, 'ignored.ts'), 'export const ignored = true;\n', 'utf8');
        const ignored = await sensitivityOf('ignored.ts');
        assert.equal(ignored.observation.kind, 'not_indexable');
        assert.equal(ignored.additionalControlCouldAffect, true, 'listing an ignored regular file would index it');
        const ignoredListed = await sensitivityOf('ignored.ts', makeContext(rootDir, {
            ignorePatterns: ['ignored.ts'],
            additionalObservablePaths: new Set(['ignored.ts']),
        }));
        assert.equal(ignoredListed.observation.kind, 'indexed', 'already-listed paths keep their indexed observation');
        assert.equal(ignoredListed.additionalControlCouldAffect, false);

        fs.writeFileSync(path.join(rootDir, 'excluded.ts'), 'export const excluded = true;\n', 'utf8');
        const excluded = await sensitivityOf('excluded.ts');
        assert.equal(excluded.observation.kind, 'not_indexable');
        assert.equal(excluded.additionalControlCouldAffect, false, 'exclusion wins over additional membership');

        fs.writeFileSync(path.join(rootDir, 'notes.custom'), 'plain text without a shebang\n', 'utf8');
        const policyRejected = await sensitivityOf('notes.custom');
        assert.equal(policyRejected.observation.kind, 'not_indexable');
        assert.equal(policyRejected.additionalControlCouldAffect, true, 'listing a policy-rejected regular file would index it');

        // Same-inode oversize: policy rejects by size alone, listing flips it.
        const oversizedPath = path.join(rootDir, 'oversized.ts');
        const fd = fs.openSync(oversizedPath, 'w');
        try {
            fs.writeSync(fd, 'export const oversized = true;\n');
            fs.ftruncateSync(fd, 8 * 1024 * 1024 + 1);
        } finally {
            fs.closeSync(fd);
        }
        const oversized = await sensitivityOf('oversized.ts');
        assert.equal(oversized.observation.kind, 'not_indexable');
        assert.equal(oversized.additionalControlCouldAffect, true);

        try {
            fs.symlinkSync(path.join(rootDir, 'present.ts'), path.join(rootDir, 'linked.ts'));
            const linked = await sensitivityOf('linked.ts');
            assert.equal(linked.observation.kind, 'not_indexable');
            assert.equal(linked.additionalControlCouldAffect, false, 'a symlink observation cannot flip by listing');
        } catch {
            t.skip('symlinks are unavailable on this platform');
        }
    });
});

test('observeSynchronizerPath reports a path below a regular file as absent', async () => {
    await withTempDir(async (rootDir) => {
        fs.writeFileSync(path.join(rootDir, 'file.txt'), 'plain\n', 'utf8');
        const observed = await observeSynchronizerPath(makeContext(rootDir), 'file.txt/a.ts');
        assert.equal(observed.kind, 'absent');
    });
});

test('observeSynchronizerPath does not index a path below a symlinked directory', async (t) => {
    await withTempDir(async (rootDir) => {
        fs.mkdirSync(path.join(rootDir, 'real'));
        fs.writeFileSync(path.join(rootDir, 'real', 'a.ts'), 'export const a = 1;\n', 'utf8');
        try {
            fs.symlinkSync(path.join(rootDir, 'real'), path.join(rootDir, 'link'), 'dir');
        } catch {
            t.skip('directory symlinks are unavailable on this platform');
            return;
        }
        const context = makeContext(rootDir);
        assert.equal((await observeSynchronizerPath(context, 'real/a.ts')).kind, 'indexed');
        assert.equal((await observeSynchronizerPath(context, 'link/a.ts')).kind, 'not_indexable');
        // Matches the scan, which never descends into the symlinked directory.
        const scanned = await scanSynchronizerState(context);
        assert.deepEqual([...scanned.fileHashes.keys()], ['real/a.ts']);
    });
});

test('runBoundedWorkers drains active observations before reporting failure', async () => {
    let finished = false;
    const failure = new Error('failed observation');
    await assert.rejects(runBoundedWorkers(2, 2, async (index) => {
        if (index === 0) throw failure;
        await new Promise<void>((resolve) => setImmediate(resolve));
        finished = true;
    }), failure);
    assert.equal(finished, true);
});
