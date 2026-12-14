import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { mergeSource, normalizeUpstreamSource, replay, reviewPatch, showUpstreamFile, snapshot, upstreamPath } from './sync-cbm.mjs';

test('CBM source layout keeps the WASM bridge and local shims outside replay', () => {
    for (const name of ['languages/type_rep.h', 'satori_semantic.c', 'minimal-compat/hash_table.c',
        'tree_sitter/parser.c', 'cbm.h', 'arena.h']) assert.equal(upstreamPath(name), undefined);
    assert.equal(upstreamPath('languages/csharp/cs_lsp.c'), 'internal/cbm/lsp/cs_lsp.c');
    assert.equal(upstreamPath('languages/rust/rust_crates_seed.c'), 'internal/cbm/lsp/generated/rust_crates_seed.c');
    assert.equal(upstreamPath('common/arena.h'), 'internal/cbm/arena.h');
    assert.equal(upstreamPath('grammars/tree-sitter-c-sharp/tree_sitter/parser.h'),
        'internal/cbm/vendored/grammars/c_sharp/tree_sitter/parser.h');
});

test('three-way replay preserves a local guard and fails on an overlapping edit', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cbm-test-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const base = Buffer.from('old guard\ncontext\nold binding\n');
    const ours = Buffer.from('local guard\ncontext\nold binding\n');
    const theirs = Buffer.from('old guard\ncontext\nnew binding\n');
    const merged = mergeSource(ours, base, theirs, dir);
    assert.equal(merged.toString(), 'local guard\ncontext\nnew binding\n');
    assert.deepEqual(mergeSource(merged, base, theirs, dir), merged);
    assert.throws(() => mergeSource(ours, base, Buffer.from('other guard\ncontext\nold binding\n'), dir));
    assert.deepEqual(mergeSource(base, base, theirs, dir), theirs);
});

test('bad dependencies roll back the whole contribution and allow later independent fixes', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cbm-rollback-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const files = ['resolver.c', 'resolver.h'];
    const base = Buffer.from('original');
    const next = Buffer.from('changed');
    for (const file of files) fs.writeFileSync(path.join(dir, file), base);
    const changes = files.map(file => ({ base, next, destinations: [file] }));
    const read = () => files.map(file => fs.readFileSync(path.join(dir, file)));
    assert.throws(() => replay(dir, changes, dir, names => {
        assert.deepEqual(names, files);
        assert.deepEqual(read(), [next, next]);
        throw new Error('missing dependency');
    }), /missing dependency/);
    assert.deepEqual(read(), [base, base]);
    replay(dir, [changes[0]], dir, names => assert.deepEqual(names, [files[0]]));
    assert.deepEqual(read(), [next, base]);
});

test('review patch includes binary packs and refuses a changed starting tree', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cbm-patch-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const root = path.join(dir, 'root');
    const candidate = path.join(dir, 'candidate');
    const relative = 'packages/core/assets/cbm-extractor/extended/one.wasm';
    const write = (base, value) => {
        fs.mkdirSync(path.dirname(path.join(base, relative)), { recursive: true });
        fs.writeFileSync(path.join(base, relative), Buffer.from([0, value]));
    };
    write(root, 1);
    write(candidate, 2);
    snapshot(root, path.join(dir, 'before'));
    const patch = reviewPatch(root, candidate, dir, dir);
    assert.match(fs.readFileSync(patch, 'utf8'), /GIT binary patch/);
    assert.equal(fs.readFileSync(path.join(root, relative))[1], 1);
    fs.unlinkSync(patch);
    write(root, 3);
    assert.throws(() => reviewPatch(root, candidate, dir, dir));
});

test('upstream foundation includes normalize to local shims and newly added files replay and roll back cleanly', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cbm-newfile-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const raw = Buffer.from('#include "../../../src/foundation/mem_core.h"\n#include "../../../src/foundation/hash_table.h"\n');
    assert.equal(normalizeUpstreamSource(raw).toString('utf8'), '#include "mem_core.h"\n#include "hash_table.h"\n');

    const dest = 'common/member_walk.c';
    fs.mkdirSync(path.join(dir, 'common'), { recursive: true });
    fs.writeFileSync(path.join(dir, dest), Buffer.alloc(0));
    const added = Buffer.from('int member_walk_ok(void) { return 1; }\n');
    const change = [{ base: Buffer.alloc(0), next: added, destinations: [dest] }];

    assert.throws(() => replay(dir, change, dir, () => {
        throw new Error('syntax check failed');
    }), /syntax check failed/);
    assert.equal(fs.readFileSync(path.join(dir, dest)).length, 0);

    const applied = replay(dir, change, dir, () => {});
    assert.deepEqual(applied, [dest]);
    assert.deepEqual(fs.readFileSync(path.join(dir, dest)), added);
    assert.deepEqual(replay(dir, change, dir, () => {}), []);
});

test('showUpstreamFile distinguishes missing parent paths from fatal git errors', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cbm-show-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const repo = path.join(dir, 'repo');
    const notRepo = path.join(dir, 'not-a-repo');
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(notRepo, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
    fs.writeFileSync(path.join(repo, 'present.c'), '#include "../../../src/foundation/mem_core.h"\n');
    execFileSync('git', ['add', 'present.c'], { cwd: repo });
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo });
    const rev = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();

    assert.equal(showUpstreamFile(repo, rev, 'present.c').toString('utf8'), '#include "mem_core.h"\n');
    assert.equal(showUpstreamFile(repo, rev, 'absent.c').length, 0);
    assert.throws(() => showUpstreamFile(repo, '0000000000000000000000000000000000000000', 'present.c'));
    assert.throws(() => showUpstreamFile(notRepo, rev, 'present.c'));
});
