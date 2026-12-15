import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createNativeLiteralClient } from './native-literal.js';
import type { NativeFileStat, NativeScanResult } from './native-literal.js';

function makeFixture(t: { after: (callback: () => void) => void }) {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'satori-native-literal-')));
    const root = path.join(base, 'root');
    fs.mkdirSync(root);
    const client = createNativeLiteralClient();
    t.after(() => {
        client.close();
        fs.rmSync(base, { recursive: true, force: true });
    });
    return { base, root, client };
}

function assertStat(stat: NativeFileStat | undefined, expectedSize: number): NativeFileStat {
    assert.ok(stat, 'expected a stat');
    assert.equal(typeof stat.size, 'bigint');
    assert.equal(typeof stat.mtimeNs, 'bigint');
    assert.equal(typeof stat.ctimeNs, 'bigint');
    assert.equal(typeof stat.dev, 'bigint');
    assert.equal(typeof stat.ino, 'bigint');
    assert.equal(stat.size, BigInt(expectedSize));
    assert.ok(stat.mtimeNs > 0n, 'mtimeNs should be positive');
    assert.ok(stat.ctimeNs > 0n, 'ctimeNs should be positive');
    assert.ok(stat.dev > 0n, 'dev should be positive');
    assert.ok(stat.ino > 0n, 'ino should be positive');
    return stat;
}

function nodeStat(file: string): NativeFileStat {
    const stat = fs.statSync(file, { bigint: true });
    return { size: stat.size, mtimeNs: stat.mtimeNs, ctimeNs: stat.ctimeNs, dev: stat.dev, ino: stat.ino };
}

test('verifyBatch reports ok, missing, symlink, escape, and directory statuses', async (t) => {
    const { base, root, client } = makeFixture(t);
    const content = 'export const value = 1;\n';
    fs.writeFileSync(path.join(root, 'real.ts'), content);
    fs.mkdirSync(path.join(root, 'real-dir'));
    fs.writeFileSync(path.join(root, 'real-dir', 'nested.ts'), content);
    fs.symlinkSync(path.join(root, 'real.ts'), path.join(root, 'leaf-link.ts'));
    fs.symlinkSync(path.join(root, 'real-dir'), path.join(root, 'dir-link'));
    fs.mkdirSync(path.join(root, 'a-directory'));
    fs.writeFileSync(path.join(base, 'outside.ts'), 'outside secret-phrase\n');

    assert.deepEqual(await client.verifyBatch(root, []), []);

    const results = await client.verifyBatch(root, [
        'real.ts',
        'absent.ts',
        'leaf-link.ts',
        'dir-link/nested.ts',
        '../outside.ts',
        'a-directory',
    ]);
    assert.ok(results, 'expected native results, not null');
    assert.deepEqual(results.map(result => result.relPath), [
        'real.ts',
        'absent.ts',
        'leaf-link.ts',
        'dir-link/nested.ts',
        '../outside.ts',
        'a-directory',
    ]);
    assert.deepEqual(results.map(result => result.status), [
        'ok',
        'missing',
        'symlink_or_escape',
        'symlink_or_escape',
        'symlink_or_escape',
        'not_regular',
    ]);

    const stat = assertStat(results[0]!.stat, Buffer.byteLength(content));
    assert.deepEqual(stat, nodeStat(path.join(root, 'real.ts')));
    for (const result of results.slice(1, 5)) assert.equal(result.stat, undefined, result.relPath);
});

test('scanBatch returns hit bytes and stat, miss stat, and rejects invalid, oversized, and escaping files', async (t) => {
    const { base, root, client } = makeFixture(t);
    const hitContent = 'const needle = "secret-phrase";\n';
    const missContent = 'const other = 1;\n';
    fs.writeFileSync(path.join(root, 'hit.ts'), hitContent);
    fs.writeFileSync(path.join(root, 'miss.ts'), missContent);
    fs.writeFileSync(
        path.join(root, 'binary.bin'),
        Buffer.concat([Buffer.from([0xff, 0xfe, 0x00]), Buffer.from('secret-phrase'), Buffer.from([0xff])]),
    );
    fs.writeFileSync(path.join(root, 'big.ts'), `secret-phrase ${'x'.repeat(128)}\n`);
    const outside = path.join(base, 'outside.ts');
    fs.writeFileSync(outside, 'outside secret-phrase\n');
    fs.symlinkSync(outside, path.join(root, 'escape.ts'));

    const results = await client.scanBatch(
        root,
        ['hit.ts', 'miss.ts', 'binary.bin', 'escape.ts'],
        ['secret-phrase'],
        1024 * 1024,
    );
    assert.ok(results, 'expected native results, not null');
    assert.deepEqual(results.map(result => result.status), ['hit', 'miss', 'invalid_utf8', 'symlink_or_escape']);

    const hit = results[0]!;
    assert.deepEqual(hit.bytes, Buffer.from(hitContent));
    assert.deepEqual(assertStat(hit.stat, Buffer.byteLength(hitContent)), nodeStat(path.join(root, 'hit.ts')));

    const miss = results[1]!;
    assert.equal(miss.bytes, undefined);
    assertStat(miss.stat, Buffer.byteLength(missContent));

    const binary = results[2]!;
    assert.equal(binary.bytes, undefined);
    assert.ok(binary.stat, 'invalid_utf8 should carry a stat');
    assert.equal(typeof binary.stat.size, 'bigint');

    const escape = results[3]!;
    assert.equal(escape.bytes, undefined);
    assert.equal(escape.stat, undefined);

    const oversized = await client.scanBatch(root, ['big.ts'], ['secret-phrase'], 8);
    assert.ok(oversized, 'expected native results, not null');
    assert.deepEqual(oversized.map(result => result.status), ['too_large']);
    assert.equal(oversized[0]!.bytes, undefined);
});

test('close resolves null for later calls and is idempotent', async (t) => {
    const { root, client } = makeFixture(t);
    fs.writeFileSync(path.join(root, 'a.ts'), 'value\n');
    assert.equal((await client.verifyBatch(root, ['a.ts']))?.[0]?.status, 'ok');
    client.close();
    client.close();
    assert.equal(await client.verifyBatch(root, ['a.ts']), null);
    assert.equal(await client.scanBatch(root, ['a.ts'], ['value'], 1024), null);
});

test('idle retire respawns the worker for the next request', async (t) => {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'satori-native-literal-idle-')));
    const root = path.join(base, 'root');
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'a.ts'), 'value\n');
    const client = createNativeLiteralClient({ idleRetireMs: 50 });
    t.after(() => {
        client.close();
        fs.rmSync(base, { recursive: true, force: true });
    });

    assert.equal((await client.verifyBatch(root, ['a.ts']))?.[0]?.status, 'ok');
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.equal((await client.verifyBatch(root, ['a.ts']))?.[0]?.status, 'ok');
});

test('fifo paths return not_regular promptly instead of blocking on open', async (t) => {
    const { root, client } = makeFixture(t);
    fs.writeFileSync(path.join(root, 'warm.ts'), 'value\n');
    // Warm the worker so process spawn time is not part of the timing.
    assert.equal((await client.verifyBatch(root, ['warm.ts']))?.[0]?.status, 'ok');

    try {
        execFileSync('mkfifo', [path.join(root, 'a-fifo')]);
    } catch {
        t.skip('mkfifo is unavailable on this platform');
        return;
    }

    // Fail deterministically (instead of hanging the runner) if a blocking
    // open wedges the worker; cleanup in makeFixture kills that worker.
    const promptly = async <T>(promise: Promise<T>, label: string): Promise<T> => {
        let timer: NodeJS.Timeout | undefined;
        try {
            return await Promise.race([
                promise,
                new Promise<never>((_, reject) => {
                    timer = setTimeout(() => reject(new Error(`${label} did not return promptly on a fifo`)), 1000);
                }),
            ]);
        } finally {
            if (timer !== undefined) clearTimeout(timer);
        }
    };

    const verifyStart = Date.now();
    const verified = await promptly(client.verifyBatch(root, ['a-fifo']), 'verifyBatch');
    const verifyElapsed = Date.now() - verifyStart;
    assert.ok(verified, 'expected native results, not null');
    assert.equal(verified[0]?.status, 'not_regular');
    assert.ok(verifyElapsed < 1000, `verifyBatch on a fifo took ${verifyElapsed}ms`);

    const scanStart = Date.now();
    const scanned = await promptly(client.scanBatch(root, ['a-fifo'], ['value'], 1024), 'scanBatch');
    const scanElapsed = Date.now() - scanStart;
    assert.ok(scanned, 'expected native results, not null');
    assert.equal(scanned[0]?.status, 'not_regular');
    assert.ok(scanElapsed < 1000, `scanBatch on a fifo took ${scanElapsed}ms`);

    // The worker is not wedged: a normal file still verifies afterwards.
    assert.equal((await promptly(client.verifyBatch(root, ['warm.ts']), 'verifyBatch after fifo'))?.[0]?.status, 'ok');
});

test('an oversized frame fails only that job and does not latch the session', async (t) => {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'satori-native-literal-oversized-')));
    const root = path.join(base, 'root');
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'a.ts'), 'value\n');
    // A small frame limit exercises the oversized path without a 128 MiB frame.
    const client = createNativeLiteralClient({ maxFrameBytes: 256 });
    t.after(() => {
        client.close();
        fs.rmSync(base, { recursive: true, force: true });
    });
    assert.equal((await client.verifyBatch(root, ['a.ts']))?.[0]?.status, 'ok');

    // The request payload for a 512-char path exceeds the 256-byte limit.
    assert.equal(await client.verifyBatch(root, ['x'.repeat(512)]), null);

    // The worker and session survive: later normal jobs still succeed.
    assert.equal((await client.verifyBatch(root, ['a.ts']))?.[0]?.status, 'ok');
    const scanned = await client.scanBatch(root, ['a.ts'], ['value'], 1024);
    assert.equal(scanned?.[0]?.status, 'hit');
});

test('a pre-aborted signal rejects with the abort reason', async (t) => {
    const { root, client } = makeFixture(t);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
        client.verifyBatch(root, ['a.ts'], controller.signal),
        (error: unknown) => error === controller.signal.reason,
    );
    await assert.rejects(
        client.scanBatch(root, ['a.ts'], ['value'], 1024, controller.signal),
        (error: unknown) => error === controller.signal.reason,
    );
});

test('scanBatch computeMissHash returns exact SHA-256 digests on misses only', async (t) => {
    const { root, client } = makeFixture(t);
    const files: Record<string, Buffer> = {
        'empty.ts': Buffer.from('', 'utf8'),
        'abc.ts': Buffer.from('abc', 'utf8'),
        'pad-55.ts': Buffer.from('a'.repeat(55), 'utf8'),
        'pad-56.ts': Buffer.from('b'.repeat(56), 'utf8'),
        'pad-63.ts': Buffer.from('c'.repeat(63), 'utf8'),
        'pad-64.ts': Buffer.from('d'.repeat(64), 'utf8'),
        'long.ts': Buffer.from('export const café = "λ_val";\n'.repeat(20), 'utf8'),
        'hit.ts': Buffer.from('export function findNeedle() { return true; }\n', 'utf8'),
        'bad.bin': Buffer.from([0xff, 0xfe, 0x80]),
    };
    for (const [name, content] of Object.entries(files)) {
        fs.writeFileSync(path.join(root, name), content);
    }
    const names = Object.keys(files);

    const withoutHash = await client.scanBatch(root, names, ['findNeedle'], 4096);
    if (!withoutHash) assert.fail('expected withoutHash results');
    for (const item of withoutHash) assert.equal(item.missSha256, undefined);

    const withHash = await client.scanBatch(root, names, ['findNeedle'], 4096, undefined, { computeMissHash: true });
    if (!withHash) assert.fail('expected withHash results');
    assert.equal(withHash.length, names.length);
    for (let i = 0; i < names.length; i++) {
        const name = names[i]!;
        const item: NativeScanResult = withHash[i]!;
        if (name === 'hit.ts') {
            assert.equal(item.status, 'hit');
            assert.equal(item.missSha256, undefined);
            assert.deepEqual(item.bytes, files[name]);
        } else if (name === 'bad.bin') {
            assert.equal(item.status, 'invalid_utf8');
            assert.equal(item.missSha256, undefined);
        } else {
            assert.equal(item.status, 'miss');
            const expectedHex = createHash('sha256').update(files[name]!).digest('hex');
            assert.equal(item.missSha256, expectedHex, `SHA-256 mismatch for ${name}`);
        }
    }
});
