import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import test, { type TestContext } from 'node:test';

import { listSiblingCheckouts } from './git-siblings';

const sorted = (...roots: string[]) => [...roots].sort();

function tempDirectory(t: TestContext): string {
    const directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'satori-git-siblings-')));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    return directory;
}

function git(cwd: string, ...args: string[]): string {
    // oxlint-disable-next-line satori-guardrails/no-raw-git-exec -- drives a throwaway test repository
    return execFileSync('git', [
        '-C', cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.org', ...args,
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function initRepository(root: string): void {
    fs.mkdirSync(root, { recursive: true });
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'commit', '-q', '--allow-empty', '-m', 'initial');
}

test('lists main and linked worktrees from each checkout and skips a removed one', async (t) => {
    const tempRoot = tempDirectory(t);
    const main = path.join(tempRoot, 'main');
    initRepository(main);
    const first = path.join(tempRoot, 'wt-one');
    const second = path.join(tempRoot, 'wt-two');
    git(main, 'worktree', 'add', '-q', '-b', 'one', first);
    git(main, 'worktree', 'add', '-q', '-b', 'two', second);

    assert.deepEqual(await listSiblingCheckouts(main), sorted(first, second));
    assert.deepEqual(await listSiblingCheckouts(first), sorted(main, second));
    assert.deepEqual(await listSiblingCheckouts(second), sorted(main, first));

    const removed = path.join(tempRoot, 'wt-removed');
    git(main, 'worktree', 'add', '-q', '-b', 'removed', removed);
    assert.deepEqual(await listSiblingCheckouts(main), sorted(first, second, removed));
    fs.rmSync(removed, { recursive: true, force: true });
    assert.deepEqual(await listSiblingCheckouts(main), sorted(first, second));
});

test('rejects candidates whose .git does not verify against the same common directory', async (t) => {
    const tempRoot = tempDirectory(t);
    const main = path.join(tempRoot, 'main');
    initRepository(main);
    const other = path.join(tempRoot, 'other');
    initRepository(other);

    const valid = path.join(tempRoot, 'wt-valid');
    git(main, 'worktree', 'add', '-q', '-b', 'valid', valid);

    const foreign = path.join(tempRoot, 'wt-foreign');
    git(main, 'worktree', 'add', '-q', '-b', 'foreign', foreign);
    fs.writeFileSync(path.join(foreign, '.git'), `gitdir: ${path.join(other, '.git')}\n`);

    const symlinked = path.join(tempRoot, 'wt-symlinked');
    fs.mkdirSync(symlinked);
    fs.symlinkSync(path.join(main, '.git'), path.join(symlinked, '.git'), 'dir');
    const symlinkAdmin = path.join(main, '.git', 'worktrees', 'symlinked');
    fs.mkdirSync(symlinkAdmin, { recursive: true });
    fs.writeFileSync(path.join(symlinkAdmin, 'gitdir'), `${path.join(symlinked, '.git')}\n`);

    const malformedAdmin = path.join(main, '.git', 'worktrees', 'malformed');
    fs.mkdirSync(malformedAdmin, { recursive: true });
    fs.writeFileSync(path.join(malformedAdmin, 'gitdir'), '\0not a pointer');

    assert.deepEqual(await listSiblingCheckouts(main), [valid]);
    assert.deepEqual(await listSiblingCheckouts(symlinked), []);
});

test('bare repositories have no main checkout', async (t) => {
    const tempRoot = tempDirectory(t);
    const seed = path.join(tempRoot, 'seed');
    initRepository(seed);
    const bare = path.join(tempRoot, 'bare.git');
    git(tempRoot, 'clone', '--bare', '-q', seed, bare);
    const first = path.join(tempRoot, 'bare-one');
    const second = path.join(tempRoot, 'bare-two');
    git(bare, 'worktree', 'add', '-q', '-b', 'one', first);
    git(bare, 'worktree', 'add', '-q', '-b', 'two', second);

    assert.deepEqual(await listSiblingCheckouts(first), [second]);
    assert.deepEqual(await listSiblingCheckouts(second), [first]);
    assert.deepEqual(await listSiblingCheckouts(bare), []);
});

test('a plain folder or a subfolder of a checkout has no siblings', async (t) => {
    const tempRoot = tempDirectory(t);
    const main = path.join(tempRoot, 'main');
    initRepository(main);
    const linked = path.join(tempRoot, 'linked');
    git(main, 'worktree', 'add', '-q', '-b', 'linked', linked);
    const plain = path.join(tempRoot, 'plain');
    fs.mkdirSync(plain);
    const subfolder = path.join(main, 'src');
    fs.mkdirSync(subfolder);

    assert.deepEqual(await listSiblingCheckouts(plain), []);
    assert.deepEqual(await listSiblingCheckouts(subfolder), []);
});
