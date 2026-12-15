import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
    beginSourceMeasurementObservation,
    withSourceMeasurementOperation,
    type SourceMeasurementLedgerRecord,
} from '../measurement/source-ledger';
import {
    assertDescriptorBoundIndexingSupported,
    canPublishRootBoundFileIdentity,
    descriptorPathInsideRoot,
    isRealPathInsideRoot,
    RootBoundFileError,
    openDirectoryInsideRootSync,
    openRegularFileInsideRoot,
    openRegularFileInsideRootNoFollow,
    openRegularFileInsideRootSync,
    openRegularFileWithIdentityInsideRoot,
    readFileDescriptorExactlySync,
    readFileHandleExactly,
    readStableRegularFileInsideRootNoFollowSync,
    resolveInsideRoot,
    sameRootBoundFileIdentity,
    verifyStableFileObservation,
    verifyStableFileDescriptorObservation,
    type RootBoundFileIdentity,
} from './root-bound-fs';

function createDirectorySymlinkOrSkip(t: TestContext, target: string, linkPath: string): boolean {
    try {
        fs.symlinkSync(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
        return true;
    } catch (error: unknown) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'EPERM' || code === 'EACCES' || code === 'ENOTSUP') {
            t.skip(`Directory symlinks are unavailable on this platform: ${code}`);
            return false;
        }
        throw error;
    }
}

function createFileSymlinkOrSkip(t: TestContext, target: string, linkPath: string): boolean {
    try {
        fs.symlinkSync(target, linkPath);
        return true;
    } catch (error: unknown) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'EPERM' || code === 'EACCES' || code === 'ENOTSUP') {
            t.skip(`File symlinks are unavailable on this platform: ${code}`);
            return false;
        }
        throw error;
    }
}

test('isRealPathInsideRoot requires a path-separator boundary', () => {
    assert.equal(isRealPathInsideRoot('/tmp/foo', '/tmp/foo'), true);
    assert.equal(isRealPathInsideRoot('/tmp/foo/bar', '/tmp/foo'), true);
    assert.equal(isRealPathInsideRoot('/tmp/foobar', '/tmp/foo'), false);
    assert.equal(isRealPathInsideRoot('/tmp/fo', '/tmp/foo'), false);
    assert.equal(isRealPathInsideRoot('/other/foo', '/tmp/foo'), false);
});

test('isRealPathInsideRoot accepts descendants of a filesystem root', () => {
    assert.equal(isRealPathInsideRoot('/tmp', '/'), true);
    assert.equal(isRealPathInsideRoot('/', '/'), true);
    const nativeRoot = path.parse(path.resolve(os.tmpdir())).root;
    assert.equal(isRealPathInsideRoot(path.join(nativeRoot, 'satori-child'), nativeRoot), true);
    assert.equal(isRealPathInsideRoot(nativeRoot, nativeRoot), true);
});

test('resolveInsideRoot rejects intermediate directory symlink escape', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-root-bound-root-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-root-bound-out-'));
    try {
        const nested = path.join(root, 'nested');
        fs.mkdirSync(nested);
        fs.writeFileSync(path.join(nested, 'file.ts'), 'export const inside = true;\n', 'utf8');
        fs.writeFileSync(path.join(outside, 'file.ts'), 'export const secret = "leaked";\n', 'utf8');

        const logicalFile = path.join(root, 'nested', 'file.ts');
        assert.equal(resolveInsideRoot(logicalFile, root), path.resolve(logicalFile));

        fs.rmSync(nested, { recursive: true, force: true });
        if (!createDirectorySymlinkOrSkip(t, outside, nested)) {
            return;
        }

        assert.equal(resolveInsideRoot(logicalFile, root), null);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
        fs.rmSync(outside, { recursive: true, force: true });
    }
});

test('openRegularFileInsideRoot rejects intermediate directory symlink escape', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-open-bound-root-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-open-bound-out-'));
    try {
        const nested = path.join(root, 'nested');
        fs.mkdirSync(nested);
        const logicalFile = path.join(nested, 'file.ts');
        fs.writeFileSync(logicalFile, 'export const inside = true;\n', 'utf8');
        fs.writeFileSync(path.join(outside, 'file.ts'), 'export const secret = "leaked";\n', 'utf8');

        const okHandle = await openRegularFileInsideRoot(logicalFile, root);
        await okHandle.close();

        fs.rmSync(nested, { recursive: true, force: true });
        if (!createDirectorySymlinkOrSkip(t, outside, nested)) {
            return;
        }

        await assert.rejects(
            () => openRegularFileInsideRoot(logicalFile, root),
            /escapes indexed root|unreadable/,
        );
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
        fs.rmSync(outside, { recursive: true, force: true });
    }
});

test('openRegularFileInsideRoot rejects final-component file symlink escape', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-open-filelink-root-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-open-filelink-out-'));
    try {
        const outsideFile = path.join(outside, 'secret.ts');
        fs.writeFileSync(outsideFile, 'export const secret = "leaked";\n', 'utf8');
        const linkPath = path.join(root, 'linked.ts');
        if (!createFileSymlinkOrSkip(t, outsideFile, linkPath)) {
            return;
        }

        await assert.rejects(
            () => openRegularFileInsideRoot(linkPath, root),
            /escapes indexed root|unreadable|non-regular/,
        );
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
        fs.rmSync(outside, { recursive: true, force: true });
    }
});

test('openRegularFileInsideRootNoFollow rejects a final-component symlink inside the root', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-open-nofollow-root-'));
    try {
        const targetPath = path.join(root, 'actual.ignore');
        const linkPath = path.join(root, '.gitignore');
        fs.writeFileSync(targetPath, 'generated/**\n', 'utf8');
        if (!createFileSymlinkOrSkip(t, targetPath, linkPath)) {
            return;
        }

        await assert.rejects(
            () => openRegularFileInsideRootNoFollow(linkPath, root),
            /symbolic-link|too many levels of symbolic links/i,
        );
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('openRegularFileInsideRootNoFollow reports root escape and a final symlink as RootBoundFileError', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-open-nofollow-class-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-open-nofollow-out-'));
    try {
        const isRootBinding = (error: unknown) => error instanceof RootBoundFileError
            && error.code === 'root_binding_invalid';
        await assert.rejects(
            () => openRegularFileInsideRootNoFollow(path.join(outside, 'x.ignore'), root),
            isRootBinding,
        );

        const targetPath = path.join(root, 'actual.ignore');
        const linkPath = path.join(root, '.gitignore');
        fs.writeFileSync(targetPath, 'generated/**\n', 'utf8');
        if (!createFileSymlinkOrSkip(t, targetPath, linkPath)) {
            return;
        }
        await assert.rejects(() => openRegularFileInsideRootNoFollow(linkPath, root), isRootBinding);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
        fs.rmSync(outside, { recursive: true, force: true });
    }
});

test('openRegularFileInsideRootNoFollow has an explicit platform capability contract for ordinary files', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-open-nofollow-capability-'));
    const filePath = path.join(root, '.gitignore');
    try {
        fs.writeFileSync(filePath, 'generated/**\n', 'utf8');
        if (process.platform !== 'linux') {
            await assert.rejects(
                () => openRegularFileInsideRootNoFollow(filePath, root),
                /descriptor-bound root validation is unavailable.*unsupported/i,
            );
            return;
        }
        const handle = await openRegularFileInsideRootNoFollow(filePath, root);
        try {
            assert.equal((await handle.stat()).isFile(), true);
        } finally {
            await handle.close();
        }
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('descriptor-bound indexing capability is preflighted explicitly', () => {
    if (process.platform === 'linux') {
        assert.doesNotThrow(() => assertDescriptorBoundIndexingSupported());
        return;
    }
    assert.throws(
        () => assertDescriptorBoundIndexingSupported(),
        /descriptor-bound root validation is unavailable.*unsupported/i,
    );
});

test('verifyStableFileObservation rejects pathname replacement after descriptor read', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-stable-observation-root-'));
    const filePath = path.join(root, '.gitignore');
    const replacementPath = path.join(root, 'replacement.ignore');
    fs.writeFileSync(filePath, 'private/**\n', 'utf8');
    fs.writeFileSync(replacementPath, 'generated/*\n', 'utf8');
    const handle = await openRegularFileInsideRootNoFollow(filePath, root);
    try {
        const before = await handle.stat();
        await readFileHandleExactly(handle, before.size);
        fs.renameSync(replacementPath, filePath);

        await assert.rejects(
            () => verifyStableFileObservation(handle, filePath, root, before, {
                rejectFinalSymlink: true,
            }),
            /file changed while being read|path was replaced while being read/i,
        );
    } finally {
        await handle.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('root-bound identity publishes only supported final-target identities', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-root-identity-'));
    const filePath = path.join(root, 'source.ts');
    fs.writeFileSync(filePath, 'export const value = true;\n', 'utf8');
    const opened = await openRegularFileWithIdentityInsideRoot(filePath, root);
    try {
        assert.equal(opened.identity.canonicalRelativePath, 'source.ts');
        if (process.platform === 'linux' && opened.identity.strength !== 'unsupported') {
            assert.equal(opened.identity.strength, 'target_only');
            assert.equal(canPublishRootBoundFileIdentity(opened.identity), true);
            assert.match(opened.identity.stableIdentity, /^[a-f0-9]{64}$/);
        } else {
            assert.equal(opened.identity.strength, 'unsupported');
            assert.equal(canPublishRootBoundFileIdentity(opened.identity), false);
        }
    } finally {
        await opened.handle.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('root-bound identity policy distinguishes strong, target-only, and unsupported evidence', () => {
    const identity = (strength: RootBoundFileIdentity['strength']): RootBoundFileIdentity => ({
        platform: 'test',
        stableIdentity: 'same-file',
        canonicalRelativePath: 'src/source.ts',
        strength,
    });

    assert.equal(canPublishRootBoundFileIdentity(identity('strong')), true);
    assert.equal(canPublishRootBoundFileIdentity(identity('target_only')), true);
    assert.equal(canPublishRootBoundFileIdentity(identity('unsupported')), false);
    assert.equal(sameRootBoundFileIdentity(identity('strong'), identity('target_only')), true);
    assert.equal(sameRootBoundFileIdentity(identity('target_only'), {
        ...identity('target_only'),
        canonicalRelativePath: 'src/replaced.ts',
    }), false);
});

test('root-bound identity rejects an atomic path replacement while the old descriptor stays stable', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-root-identity-replaced-'));
    const filePath = path.join(root, 'source.ts');
    const replacementPath = path.join(root, 'replacement.ts');
    fs.writeFileSync(filePath, 'export const source = "old";\n', 'utf8');
    fs.writeFileSync(replacementPath, 'export const source = "new";\n', 'utf8');
    const opened = await openRegularFileWithIdentityInsideRoot(filePath, root);
    let current: Awaited<ReturnType<typeof openRegularFileWithIdentityInsideRoot>> | undefined;
    try {
        await readFileHandleExactly(opened.handle, opened.observedStat.size);
        await verifyStableFileDescriptorObservation(
            opened.handle,
            filePath,
            opened.observedStat,
        );
        fs.renameSync(replacementPath, filePath);
        current = await openRegularFileWithIdentityInsideRoot(filePath, root);
        assert.equal(sameRootBoundFileIdentity(opened.identity, current.identity), false);
    } finally {
        await current?.handle.close();
        await opened.handle.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('descriptorPathInsideRoot rejects an already-open outside file', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-fd-bound-root-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-fd-bound-out-'));
    const outsideFile = path.join(outside, 'secret.ts');
    fs.writeFileSync(outsideFile, 'export const secret = "leaked";\n', 'utf8');

    const handle = await fsp.open(outsideFile, fs.constants.O_RDONLY);
    try {
        await assert.rejects(
            () => descriptorPathInsideRoot(handle, root),
            /descriptor escapes indexed root/,
        );
    } finally {
        await handle.close();
        fs.rmSync(root, { recursive: true, force: true });
        fs.rmSync(outside, { recursive: true, force: true });
    }
});

test('readFileHandleExactly rejects growth beyond the observed descriptor size', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-fd-exact-read-'));
    const filePath = path.join(root, 'source.ts');
    fs.writeFileSync(filePath, 'abc', 'utf8');
    const handle = await fsp.open(filePath, fs.constants.O_RDONLY);
    try {
        fs.appendFileSync(filePath, 'def', 'utf8');
        await assert.rejects(
            () => readFileHandleExactly(handle, 3),
            /grew beyond the observed size/,
        );
    } finally {
        await handle.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('readFileHandleExactly rejects a short descriptor read', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-fd-short-read-'));
    const filePath = path.join(root, 'source.ts');
    fs.writeFileSync(filePath, 'abc', 'utf8');
    const handle = await fsp.open(filePath, fs.constants.O_RDONLY);
    try {
        await assert.rejects(
            () => readFileHandleExactly(handle, 4),
            /does not match the observed size/,
        );
    } finally {
        await handle.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('readFileHandleExactly returns an empty buffer for a zero-length observation', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-fd-empty-read-'));
    const filePath = path.join(root, 'empty.ts');
    fs.writeFileSync(filePath, '', 'utf8');
    const handle = await fsp.open(filePath, fs.constants.O_RDONLY);
    try {
        const bytes = await readFileHandleExactly(handle, 0);
        assert.equal(bytes.length, 0);
        assert.deepEqual(bytes, Buffer.alloc(0));
    } finally {
        await handle.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('readFileHandleExactly rejects growth from a zero-length observation', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-fd-empty-growth-'));
    const filePath = path.join(root, 'empty.ts');
    fs.writeFileSync(filePath, '', 'utf8');
    const handle = await fsp.open(filePath, fs.constants.O_RDONLY);
    try {
        fs.appendFileSync(filePath, 'x', 'utf8');
        await assert.rejects(
            () => readFileHandleExactly(handle, 0),
            /grew beyond the observed size/,
        );
    } finally {
        await handle.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('openRegularFileInsideRootSync rejects intermediate and final-component symlink escapes', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-open-sync-root-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-open-sync-out-'));
    try {
        const nested = path.join(root, 'nested');
        fs.mkdirSync(nested);
        const logicalFile = path.join(nested, 'file.ts');
        fs.writeFileSync(logicalFile, 'export const inside = true;\n', 'utf8');
        const outsideFile = path.join(outside, 'file.ts');
        fs.writeFileSync(outsideFile, 'export const secret = "leaked";\n', 'utf8');

        fs.closeSync(openRegularFileInsideRootSync(logicalFile, root));
        assert.throws(() => openRegularFileInsideRootSync(nested, root), /non-file/);

        const linkPath = path.join(root, 'linked.ts');
        if (!createFileSymlinkOrSkip(t, outsideFile, linkPath)) {
            return;
        }
        assert.throws(() => openRegularFileInsideRootSync(linkPath, root), /escapes indexed root/);

        fs.rmSync(nested, { recursive: true, force: true });
        if (!createDirectorySymlinkOrSkip(t, outside, nested)) {
            return;
        }
        assert.throws(() => openRegularFileInsideRootSync(logicalFile, root), /escapes indexed root/);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
        fs.rmSync(outside, { recursive: true, force: true });
    }
});

test('readFileDescriptorExactlySync returns the same bytes as readFileHandleExactly', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-fd-sync-equivalence-'));
    try {
        // Sizes cover empty, one byte, and more than one 64 KiB stream chunk.
        for (const size of [0, 1, 8192, 200_003]) {
            const filePath = path.join(root, `source-${size}.ts`);
            const bytes = Buffer.alloc(size);
            for (let index = 0; index < size; index += 1) bytes[index] = (index * 31 + 7) % 256;
            fs.writeFileSync(filePath, bytes);

            const handle = await fsp.open(filePath, fs.constants.O_RDONLY);
            let expected: Buffer;
            try {
                expected = await readFileHandleExactly(handle, size);
            } finally {
                await handle.close();
            }
            const fd = openRegularFileInsideRootSync(filePath, fs.realpathSync(root));
            try {
                assert.deepEqual(readFileDescriptorExactlySync(fd, size), expected);
            } finally {
                fs.closeSync(fd);
            }
        }
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('readFileDescriptorExactlySync rejects growth and a short read', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-fd-sync-exact-'));
    const filePath = path.join(root, 'source.ts');
    fs.writeFileSync(filePath, 'abc', 'utf8');
    const fd = fs.openSync(filePath, fs.constants.O_RDONLY);
    try {
        assert.throws(() => readFileDescriptorExactlySync(fd, 4), /does not match the observed size/);
        fs.appendFileSync(filePath, 'def', 'utf8');
        assert.throws(() => readFileDescriptorExactlySync(fd, 3), /grew beyond the observed size/);
        assert.throws(() => readFileDescriptorExactlySync(fd, -1), /size is invalid/);
    } finally {
        fs.closeSync(fd);
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('readFileHandleExactly records failed and partial complete-scan attempts honestly', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-fd-read-outcomes-'));
    const ledgerFile = path.join(root, 'source-ledger.jsonl');
    const cases = [
        { name: 'empty.ts', content: '', expectedSize: 1, expectedStatus: 'failed' },
        { name: 'short.ts', content: 'abc', expectedSize: 4, expectedStatus: 'partial' },
        { name: 'grown.ts', content: 'abcdef', expectedSize: 3, expectedStatus: 'partial' },
    ] as const;

    try {
        await withSourceMeasurementOperation({
            operation: 'read_file',
            ledgerFile,
            rootDir: root,
        }, async () => {
            for (const row of cases) {
                const filePath = path.join(root, row.name);
                fs.writeFileSync(filePath, row.content, 'utf8');
                const handle = await fsp.open(filePath, fs.constants.O_RDONLY);
                try {
                    const observation = beginSourceMeasurementObservation({
                        owner: 'validation',
                        filePath,
                        logicalBytesRequested: row.expectedSize,
                        scanKind: 'complete',
                    });
                    await assert.rejects(() => readFileHandleExactly(
                        handle,
                        row.expectedSize,
                        observation,
                    ));
                } finally {
                    await handle.close();
                }
            }
        });

        const records = fs.readFileSync(ledgerFile, 'utf8')
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line) as SourceMeasurementLedgerRecord);
        const outcomes = records.filter(
            (record): record is Extract<SourceMeasurementLedgerRecord, { kind: 'source_observation_outcome' }> => (
                record.kind === 'source_observation_outcome'
            ),
        );
        assert.deepEqual(outcomes.map((record) => record.status), cases.map((row) => row.expectedStatus));
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('openDirectoryInsideRootSync keeps enumeration bound when its pathname becomes an outside symlink', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-dir-bound-root-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-dir-bound-out-'));
    const nested = path.join(root, 'nested');
    const moved = path.join(root, 'moved');
    fs.mkdirSync(nested);
    fs.writeFileSync(path.join(nested, 'inside.ts'), 'export const inside = true;\n', 'utf8');
    fs.writeFileSync(path.join(outside, 'secret.ts'), 'export const secret = "leaked";\n', 'utf8');

    const opened = openDirectoryInsideRootSync(nested, root);
    try {
        fs.renameSync(nested, moved);
        if (!createDirectorySymlinkOrSkip(t, outside, nested)) {
            return;
        }

        const entries = await fsp.readdir(opened.descriptorPath, { withFileTypes: true });
        assert.deepEqual(entries.map((entry) => entry.name), ['inside.ts']);
    } finally {
        fs.closeSync(opened.fd);
        fs.rmSync(root, { recursive: true, force: true });
        fs.rmSync(outside, { recursive: true, force: true });
    }
});

test('readFileHandleExactly stops issuing 64 KiB read windows on abort and records partial outcome', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-fd-read-abort-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const filePath = path.join(root, 'big.ts');
    const size = 200 * 1024;
    fs.writeFileSync(filePath, 'a'.repeat(size), 'utf8');
    const ledgerFile = path.join(root, 'source-ledger.jsonl');
    const handle = await fsp.open(filePath, fs.constants.O_RDONLY);
    t.after(() => handle.close().catch(() => undefined));

    const controller = new AbortController();
    let readCalls = 0;
    const origRead = handle.read.bind(handle);
    handle.read = (async (...args: Parameters<typeof handle.read>) => {
        readCalls += 1;
        const result = await origRead(...args);
        if (readCalls === 1) {
            controller.abort(new Error('client_disconnected'));
        }
        return result;
    }) as typeof handle.read;

    await withSourceMeasurementOperation({
        operation: 'read_file',
        ledgerFile,
        rootDir: root,
    }, async () => {
        const observation = beginSourceMeasurementObservation({
            owner: 'validation',
            filePath,
            logicalBytesRequested: size,
            scanKind: 'complete',
        });
        await assert.rejects(
            () => readFileHandleExactly(handle, size, observation, { signal: controller.signal }),
            /client_disconnected/,
        );
    });

    assert.equal(readCalls, 1, 'abort after the first 64 KiB window must stop further reads');
    const records = fs.readFileSync(ledgerFile, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as SourceMeasurementLedgerRecord);
    const outcome = records.find(
        (record): record is Extract<SourceMeasurementLedgerRecord, { kind: 'source_observation_outcome' }> => (
            record.kind === 'source_observation_outcome'
        ),
    );
    assert.equal(outcome?.status, 'partial');
});

test('readStableRegularFileInsideRootNoFollowSync preserves exact-length, scratch reuse, too_large, and TOCTOU invariants', async (t) => {
    if (process.platform !== 'linux') {
        t.skip('Linux O_NOFOLLOW and /proc/self/fd required');
        return;
    }
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-sync-stable-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-sync-stable-out-'));
    t.after(() => {
        fs.rmSync(root, { recursive: true, force: true });
        fs.rmSync(outside, { recursive: true, force: true });
    });

    const scratch = Buffer.allocUnsafe(256);
    const fileA = path.join(root, 'a.ts');
    const fileB = path.join(root, 'b.ts');
    fs.writeFileSync(fileA, 'export const a = 1;\n', 'utf8');
    fs.writeFileSync(fileB, 'export const b = "second";\n', 'utf8');

    const resA = readStableRegularFileInsideRootNoFollowSync(fileA, root, { maxBytes: 1024, scratchBuffer: scratch });
    assert.equal(resA.status, 'ok');
    assert.equal(resA.bytes.toString('utf8'), 'export const a = 1;\n');
    assert.equal(resA.realPath, fileA);

    const resB = readStableRegularFileInsideRootNoFollowSync(fileB, root, { maxBytes: 1024, scratchBuffer: scratch });
    assert.equal(resB.status, 'ok');
    assert.equal(resB.bytes.toString('utf8'), 'export const b = "second";\n');

    // Too large denied before reading
    const bigFile = path.join(root, 'big.ts');
    fs.writeFileSync(bigFile, 'x'.repeat(2048), 'utf8');
    const tooLarge = readStableRegularFileInsideRootNoFollowSync(bigFile, root, { maxBytes: 1024, scratchBuffer: scratch });
    assert.deepEqual(tooLarge, { status: 'too_large', observedSize: 2048 });

    // Rename replacement mid-read fails closed
    const swapSrc = path.join(root, 'swap.tmp');
    assert.throws(
        () => readStableRegularFileInsideRootNoFollowSync(fileA, root, {
            maxBytes: 1024,
            scratchBuffer: scratch,
            onBeforeRead: () => {
                fs.writeFileSync(swapSrc, 'export const a = 2;\n', 'utf8');
                fs.renameSync(swapSrc, fileA);
            },
        }),
        (err: unknown) => err instanceof RootBoundFileError && (
            err.code === 'path_identity_changed_during_inspection'
            || err.code === 'source_changed_during_inspection'
        ),
    );

    // Same-size in-place rewrite with mtime bump fails closed
    const sameSizeFile = path.join(root, 'same.ts');
    fs.writeFileSync(sameSizeFile, 'const x = "AAAA";\n', 'utf8');
    const oldTime = new Date(Date.now() - 10_000);
    fs.utimesSync(sameSizeFile, oldTime, oldTime);
    assert.throws(
        () => readStableRegularFileInsideRootNoFollowSync(sameSizeFile, root, {
            maxBytes: 1024,
            scratchBuffer: scratch,
            onBeforeRead: () => {
                fs.writeFileSync(sameSizeFile, 'const x = "BBBB";\n', 'utf8');
            },
        }),
        (err: unknown) => err instanceof RootBoundFileError && err.code === 'source_changed_during_inspection',
    );

    // Growth and truncation mid-read fail closed
    const growFile = path.join(root, 'grow.ts');
    fs.writeFileSync(growFile, 'short\n', 'utf8');
    assert.throws(
        () => readStableRegularFileInsideRootNoFollowSync(growFile, root, {
            maxBytes: 1024,
            scratchBuffer: scratch,
            onBeforeRead: () => { fs.appendFileSync(growFile, 'extra bytes\n'); },
        }),
        (err: unknown) => err instanceof RootBoundFileError && err.code === 'source_changed_during_inspection',
    );
    assert.throws(
        () => readStableRegularFileInsideRootNoFollowSync(growFile, root, {
            maxBytes: 1024,
            scratchBuffer: scratch,
            onBeforeRead: () => { fs.truncateSync(growFile, 2); },
        }),
        (err: unknown) => err instanceof RootBoundFileError && err.code === 'source_changed_during_inspection',
    );

    // Final symlink rejected
    const outsideFile = path.join(outside, 'secret.ts');
    fs.writeFileSync(outsideFile, 'secret\n', 'utf8');
    const symFile = path.join(root, 'sym.ts');
    if (createFileSymlinkOrSkip(t, outsideFile, symFile)) {
        assert.throws(
            () => readStableRegularFileInsideRootNoFollowSync(symFile, root, { maxBytes: 1024 }),
            (err: unknown) => err instanceof RootBoundFileError && err.code === 'root_binding_invalid',
        );
    }
});

function readLedgerRecords(ledgerFile: string): SourceMeasurementLedgerRecord[] {
    if (!fs.existsSync(ledgerFile)) return [];
    const text = fs.readFileSync(ledgerFile, 'utf8').trim();
    return text.length === 0 ? [] : text.split('\n').map((line) => JSON.parse(line) as SourceMeasurementLedgerRecord);
}

test('readFileDescriptorExactlySync records true ranges once and finishes honestly', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-fd-sync-ledger-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const okPath = path.join(root, 'ok.ts');
    const okContent = 'export const ok = 1;\n';
    fs.writeFileSync(okPath, okContent, 'utf8');
    const grownPath = path.join(root, 'grown.ts');
    fs.writeFileSync(grownPath, 'abcdef', 'utf8');
    const ledgerFile = path.join(root, 'source-ledger.jsonl');

    await withSourceMeasurementOperation({ operation: 'call_graph', ledgerFile, rootDir: root }, async () => {
        const run = (filePath: string, expectedSize: number) => {
            const fd = fs.openSync(filePath, fs.constants.O_RDONLY);
            try {
                const observation = beginSourceMeasurementObservation({
                    owner: 'graph_site', filePath, logicalBytesRequested: expectedSize, scanKind: 'complete',
                });
                assert.ok(observation);
                return readFileDescriptorExactlySync(fd, expectedSize, undefined, observation);
            } finally {
                fs.closeSync(fd);
            }
        };
        assert.equal(run(okPath, Buffer.byteLength(okContent)).toString('utf8'), okContent);
        assert.throws(() => run(grownPath, 3), /grew beyond the observed size/);
    });

    const records = readLedgerRecords(ledgerFile);
    const outcomes = records.filter((r): r is Extract<SourceMeasurementLedgerRecord, { kind: 'source_observation_outcome' }> => r.kind === 'source_observation_outcome');
    assert.deepEqual(outcomes.map((r) => r.status), ['completed', 'partial']);
    const io = records.filter((r): r is Extract<SourceMeasurementLedgerRecord, { kind: 'source_io' }> => r.kind === 'source_io');
    const okIo = io.filter((r) => r.relativeFile === 'ok.ts');
    assert.equal(okIo.reduce((sum, r) => sum + r.bytesObtained, 0), Buffer.byteLength(okContent));
    assert.ok(okIo.every((r) => r.basis === 'descriptor_read' && r.startByte >= 0 && r.endByte >= r.startByte));
    assert.equal(new Set(okIo.map((r) => r.readId)).size, okIo.length, 'each recorded range measured once');
});

test('readStableRegularFileInsideRootNoFollowSync measures success, silence on too_large, partial on truncation, failed on abort', async (t) => {
    if (process.platform !== 'linux') {
        t.skip('Linux O_NOFOLLOW and /proc/self/fd required');
        return;
    }
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-sync-stable-ledger-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const ledgerFile = path.join(root, 'source-ledger.jsonl');
    const measure = { owner: 'graph_site', scanKind: 'complete' } as const;

    await withSourceMeasurementOperation({ operation: 'call_graph', ledgerFile, rootDir: root }, async () => {
        const okPath = path.join(root, 'ok.ts');
        const okContent = 'export const ok = true;\n';
        fs.writeFileSync(okPath, okContent, 'utf8');
        const ok = readStableRegularFileInsideRootNoFollowSync(okPath, root, { maxBytes: 1024, sourceMeasurement: measure });
        assert.equal(ok.status, 'ok');
        if (ok.status === 'ok') {
            assert.equal(ok.bytes.toString('utf8'), okContent);
            assert.ok(ok.sourceMeasurementObservation, 'measured read exposes its observation for processing reuse');
        }
        // Oversized files are denied before any measured read begins.
        const bigPath = path.join(root, 'big.ts');
        fs.writeFileSync(bigPath, 'x'.repeat(64), 'utf8');
        assert.equal(readStableRegularFileInsideRootNoFollowSync(bigPath, root, { maxBytes: 8, sourceMeasurement: measure }).status, 'too_large');

        const truncPath = path.join(root, 'trunc.ts');
        fs.writeFileSync(truncPath, 'export const trunc = "long content here";\n', 'utf8');
        assert.throws(
            () => readStableRegularFileInsideRootNoFollowSync(truncPath, root, {
                maxBytes: 1024, sourceMeasurement: measure,
                onBeforeRead: () => fs.truncateSync(truncPath, 5),
            }),
            (err: unknown) => err instanceof RootBoundFileError,
        );

        const abortPath = path.join(root, 'abort.ts');
        fs.writeFileSync(abortPath, 'export const abort = true;\n', 'utf8');
        const controller = new AbortController();
        assert.throws(
            () => readStableRegularFileInsideRootNoFollowSync(abortPath, root, {
                maxBytes: 1024, sourceMeasurement: measure, signal: controller.signal,
                onBeforeRead: () => controller.abort(new Error('client_disconnected')),
            }),
            /client_disconnected/,
        );
    });

    const records = readLedgerRecords(ledgerFile);
    const byFile = (kind: string) => records.filter((r) => r.kind === kind);
    const observations = byFile('source_observation');
    assert.deepEqual(observations.map((r) => r.relativeFile).sort(), ['abort.ts', 'ok.ts', 'trunc.ts']);
    const outcomes = byFile('source_observation_outcome') as Extract<SourceMeasurementLedgerRecord, { kind: 'source_observation_outcome' }>[];
    const statusByFile = new Map(outcomes.map((r) => [r.relativeFile, r.status]));
    assert.equal(statusByFile.get('ok.ts'), 'completed');
    assert.equal(statusByFile.get('trunc.ts'), 'partial');
    assert.equal(statusByFile.get('abort.ts'), 'failed');
    const io = byFile('source_io') as Extract<SourceMeasurementLedgerRecord, { kind: 'source_io' }>[];
    assert.equal(io.filter((r) => r.relativeFile === 'ok.ts').reduce((s, r) => s + r.bytesObtained, 0), Buffer.byteLength('export const ok = true;\n'));
    assert.equal(io.filter((r) => r.relativeFile === 'trunc.ts').reduce((s, r) => s + r.bytesObtained, 0), 5);
    assert.equal(io.filter((r) => r.relativeFile === 'abort.ts').length, 0);
    assert.equal(io.filter((r) => r.relativeFile === 'big.ts').length, 0);
});
