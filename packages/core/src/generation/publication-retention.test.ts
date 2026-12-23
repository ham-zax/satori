import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';

import { observeBranchTips, waitForGitIndexLock } from './git-checkout';
import {
    MAX_RETAINED_PUBLICATION_BYTES, describeReusablePublication, selectRetainedPublications,
    type RetentionCandidate,
} from './storage-maintenance';

const publication = (commit: string | null, overrides: Record<string, unknown> = {}) => ({
    status: 'complete', packageOwnership: true, navigation: { relativeRoot: 'navigation' },
    git: commit === null ? null : { commit, dirty: false },
    policy: { policyHash: 'policy', controlSignature: 'controls' },
    format: { indexFormatVersion: 'format', embeddingIdentity: 'embedding', relationshipVersion: 'relationships' },
    ...overrides,
});
const candidate = (id: string, lastCurrentMs: number, bytes: number | null = 1, value = publication(id)): RetentionCandidate => ({
    ...describeReusablePublication(value)!, id, lastCurrentMs, measureBytes: () => bytes,
});
const select = (candidates: RetentionCandidate[], branchTips?: ReadonlySet<string>, current: unknown = publication('current')) => (
    [...selectRetainedPublications({ current, candidates, branchTips })].sort()
);

test('retention keeps the two most recent clean indexes, branch tips first, within the byte limit', () => {
    const three = [candidate('a', 1), candidate('b', 2), candidate('c', 3)];
    assert.deepEqual(select(three), ['b', 'c']);
    assert.deepEqual(select(three, new Set(['a'])), ['a', 'c']);
    assert.deepEqual(select([candidate('a', 1), candidate('b', 2, MAX_RETAINED_PUBLICATION_BYTES), candidate('c', 3)]), ['a', 'c']);
    assert.deepEqual(select([candidate('a', 1, null)]), [], 'unmeasurable storage is not kept');
    assert.deepEqual(select([candidate('current', 1)]), [], 'a second copy of the current commit is not kept');
    assert.deepEqual(select([
        candidate('old', 1, 1, publication('same')), candidate('new', 2, 1, publication('same')),
    ]), ['new']);
    const current = publication('current');
    for (const group of ['policy', 'format'] as const) {
        for (const field of Object.keys(current[group])) {
            const other = publication('current', { [group]: { ...current[group], [field]: 'another' } });
            assert.deepEqual(select(three, undefined, other), [], `another ${field}`);
        }
    }
    assert.deepEqual(select(three, undefined, null), [], 'nothing is kept once the index is cleared');
});

test('only a complete index of a clean commit can be retained', () => {
    assert.ok(describeReusablePublication(publication('a')));
    for (const value of [
        publication(null), publication('a', { git: { commit: 'a', dirty: true } }), publication('a', { status: 'partial' }),
        publication('a', { navigation: null }), publication('a', { packageOwnership: false }), publication('a', { format: {} }), null,
    ]) assert.equal(describeReusablePublication(value), null);
});

test('a sync waits for a running Git command in this worktree only, and never for a crashed one', async (t) => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-git-lock-'));
    t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
    const root = path.join(temp, 'repo');
    const linked = path.join(temp, 'linked');
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.org', ...args], { encoding: 'utf8' }).trim();
    git('init', '-q', '-b', 'main', root);
    git('-C', root, 'commit', '-q', '--allow-empty', '-m', 'one');
    git('-C', root, 'worktree', 'add', '-q', '-b', 'other', linked);
    git('-C', linked, 'commit', '-q', '--allow-empty', '-m', 'two');
    assert.deepEqual([...await observeBranchTips(root)].sort(), [git('-C', root, 'rev-parse', 'main'), git('-C', root, 'rev-parse', 'other')].sort());
    assert.deepEqual([...await observeBranchTips(temp)], []);

    const settled = async (checkout: string, limitMs?: number) => {
        const controller = new AbortController();
        let done = false;
        const wait = waitForGitIndexLock(checkout, controller.signal, limitMs).then(() => { done = true; });
        // Without a lock the wait performs no timer turn at all.
        await new Promise((resolve) => setImmediate(resolve));
        return { done, wait, controller };
    };
    const lock = path.join(git('-C', linked, 'rev-parse', '--absolute-git-dir'), 'index.lock');
    fs.writeFileSync(lock, '');
    assert.equal((await settled(root)).done, true, 'another worktree is not blocked');
    const waiting = await settled(linked);
    assert.equal(waiting.done, false);
    fs.rmSync(lock);
    await waiting.wait;

    fs.writeFileSync(lock, '');
    const cancelled = await settled(linked);
    cancelled.controller.abort();
    await assert.rejects(cancelled.wait, { name: 'AbortError' });
    await (await settled(linked, 60)).wait;
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lock, old, old);
    assert.equal((await settled(linked)).done, true, 'an abandoned lock does not delay every sync');
});
