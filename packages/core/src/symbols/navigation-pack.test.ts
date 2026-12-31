import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { NAVIGATION_PACK, NavigationPack, NavigationPackWriter, QUERY_INDEX } from './navigation-pack';
import { contribution } from './navigation-pack-fixture';

const symbol = 'symbols/by-file/' + 'a'.repeat(32) + '.json';
const relationship = 'relationships/by-file/' + 'a'.repeat(32) + '.json';
const removed = 'relationships/by-file/' + 'b'.repeat(32) + '.json';

test('navigation fork and full build agree byte for byte after replacement, reuse and deletion', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-nav-fork-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const [base, child, full] = ['base', 'child', 'full'].map(name => {
        const dir = path.join(root, name);
        fs.mkdirSync(dir);
        return dir;
    });
    const parent = new NavigationPackWriter();
    await parent.add(symbol, Buffer.from('original'));
    await parent.add(removed, Buffer.from('deleted'));
    await parent.add(QUERY_INDEX, Buffer.from('parent index'));
    const retained = Buffer.alloc(1024 * 1024 + 1, 42);
    const hash = await parent.add(relationship, retained);
    await parent.publish(base);

    const delta = new NavigationPackWriter();
    delta.retain(relationship, retained.length, hash);
    await delta.add(symbol, Buffer.from('modified'));
    await delta.add(QUERY_INDEX, Buffer.from('child index'));
    await delta.publish(child, base);
    const rebuilt = new NavigationPackWriter();
    await rebuilt.add(QUERY_INDEX, Buffer.from('child index'));
    await rebuilt.add(symbol, Buffer.from('modified'));
    await rebuilt.add(relationship, retained);
    await rebuilt.publish(full);

    const expected = fs.readFileSync(path.join(full, NAVIGATION_PACK));
    assert.deepEqual(fs.readFileSync(path.join(child, NAVIGATION_PACK)), expected);
    const source = await contribution(base, relationship);
    source.overwrite(Buffer.alloc(retained.length));
    const retry = new NavigationPackWriter();
    retry.retain(relationship, retained.length, hash);
    await assert.rejects(retry.publish(child, base), /checksum mismatch/);
    assert.deepEqual(fs.readdirSync(child), [NAVIGATION_PACK]);
    assert.deepEqual(fs.readFileSync(path.join(child, NAVIGATION_PACK)), expected);
});

test('navigation reader rejects corrupt directories, truncation and damaged query data', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-nav-integrity-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const writer = new NavigationPackWriter();
    await writer.add(QUERY_INDEX, Buffer.from('index'));
    await writer.publish(root);
    const file = path.join(root, NAVIGATION_PACK);
    const original = fs.readFileSync(file);
    const index = await contribution(root, QUERY_INDEX);
    index.overwrite(Buffer.from('INDEX'));
    const pack = await NavigationPack.open(root);
    try {
        await assert.rejects(pack.read(QUERY_INDEX), /checksum mismatch/);
    } finally {
        await pack.file.close();
    }
    fs.writeFileSync(file, original.subarray(0, original.length - 1));
    await assert.rejects(NavigationPack.open(root), SyntaxError);
    original[index.offset + index.bytes.length] ^= 1;
    fs.writeFileSync(file, original);
    await assert.rejects(NavigationPack.open(root), /directory checksum mismatch/);
});

test('standalone reuse preserves only contributions belonging to the destination', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-nav-preserve-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const base = path.join(root, 'base');
    fs.mkdirSync(base);
    const parent = new NavigationPackWriter();
    await parent.add(symbol, Buffer.from('base'));
    await parent.add(removed, Buffer.from('orphan'));
    await parent.publish(base);
    const local = new NavigationPackWriter();
    await local.add(relationship, Buffer.from('local'));
    await local.publish(root);
    const writer = new NavigationPackWriter();
    writer.retain(symbol);
    await writer.publish(root, base, 'relationships');
    const pack = await NavigationPack.open(root);
    try {
        assert.deepEqual(pack.keys('relationships'), [relationship]);
        assert.equal((await pack.read(relationship)).toString(), 'local');
        assert.equal((await pack.read(symbol)).toString(), 'base');
    } finally {
        await pack.file.close();
    }
});

test('chunked navigation contributions match single-buffer contributions byte for byte', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-nav-chunks-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const singleDir = path.join(root, 'single');
    const chunkedDir = path.join(root, 'chunked');
    fs.mkdirSync(singleDir);
    fs.mkdirSync(chunkedDir);
    const chunks = [
        Buffer.from('header:'),
        Buffer.alloc(0),
        Buffer.alloc(64 * 1024, 0x33),
        Buffer.from(':tail'),
    ];
    const combined = Buffer.concat(chunks);

    const single = new NavigationPackWriter();
    const singleHash = await single.add(QUERY_INDEX, combined);
    await single.publish(singleDir);

    const chunked = new NavigationPackWriter();
    const chunkedHash = await chunked.addChunks(QUERY_INDEX, chunks);
    await chunked.publish(chunkedDir);

    assert.equal(chunkedHash, singleHash);
    assert.deepEqual(
        fs.readFileSync(path.join(chunkedDir, NAVIGATION_PACK)),
        fs.readFileSync(path.join(singleDir, NAVIGATION_PACK)),
    );
});
