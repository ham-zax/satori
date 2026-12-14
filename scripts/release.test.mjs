import test from 'node:test';
import assert from 'node:assert/strict';
import { runRelease } from './release.mjs';

const report = (core, mcp = 'published-identical', cli = 'published-identical', cbmExtractors = 'published-identical', languageRuntime = 'published-identical', nativeLinuxX64 = 'published-identical', nativeLinuxArm64 = 'published-identical') => ({
  packages: { cbmExtractors: { status: cbmExtractors }, languageRuntime: { status: languageRuntime }, nativeLinuxX64: { status: nativeLinuxX64 }, nativeLinuxArm64: { status: nativeLinuxArm64 }, core: { status: core }, mcp: { status: mcp }, cli: { status: cli } },
});

function harness({
  dirty = false,
  dirtyAfterBuild = false,
  branch = 'master',
  statuses = report('published-identical', 'stale-version'),
  changed = [{ key: 'mcp', to: '0.9.0' }, { key: 'cli', to: '0.6.3' }],
  fail,
  failError,
} = {}) {
  const calls = [];
  let built = false;
  return {
    calls,
    options: {
      argv: [],
      log: () => {},
      execFileSyncImpl: (command, args) => {
        calls.push(command === 'pnpm' ? ['build'] : args);
        if (command === 'pnpm') built = true;
        if (args[0] === fail) throw failError || new Error(`${fail} failed`);
        if (args[0] === 'status') return dirty || (built && dirtyAfterBuild) ? ' M source.ts' : '';
        if (args[0] === 'branch') return branch;
        if (args[0] === 'rev-parse') return 'head';
        return '';
      },
      detectImpl: async () => { calls.push(['detect']); return statuses; },
      bumpImpl: async (input) => { calls.push(['bump', input]); return { changed }; },
      publishImpl: async (options) => { calls.push(['publish', options]); },
    },
  };
}

test('release bumps only changed packages with a default minor, commits, pushes, then publishes', async () => {
  const { calls, options } = harness();
  await runRelease(options);
  assert.deepEqual(calls.map(([name]) => name), [
    'status', 'branch', 'fetch', 'rev-parse', 'rev-parse', 'merge-base',
    'build', 'status', 'detect', 'bump', 'add', 'commit', 'push', 'publish',
  ]);
  const [, bump] = calls.find(([name]) => name === 'bump');
  assert.deepEqual({ targets: bump.targets, bump: bump.bump, apply: bump.apply }, {
    targets: ['mcp'], bump: 'minor', apply: true,
  });
  assert.deepEqual(calls.find(([name]) => name === 'commit'), [
    'commit', '-m', 'chore(release): bump mcp 0.9.0, cli 0.6.3', '--only', '--',
    'packages/cbm-extractors/package.json', 'packages/language-runtime/package.json', 'packages/native-linux-x64/package.json', 'packages/native-linux-arm64/package.json', 'packages/core/package.json', 'packages/mcp/package.json', 'packages/cli/package.json', 'server.json',
  ]);
  assert.deepEqual(calls.find(([name]) => name === 'push'), [
    'push', 'https://github.com/ham-zax/satori.git', 'HEAD:refs/heads/master',
  ]);
});

test('an explicit major bump applies to every changed package', async () => {
  const { calls, options } = harness({ statuses: report('stale-version', 'published-identical', 'non-monotonic-version') });
  await runRelease({ ...options, argv: ['major'] });
  const [, bump] = calls.find(([name]) => name === 'bump');
  assert.deepEqual([bump.targets, bump.bump], [['core', 'cli'], 'major']);
});

test('unchanged packages release nothing', async () => {
  const { calls, options } = harness({ statuses: report('published-identical') });
  assert.equal(await runRelease(options), null);
  assert.equal(calls.some(([name]) => ['bump', 'commit', 'push', 'publish'].includes(name)), false);
});

test('prepared but unpublished versions publish without another bump', async () => {
  const { calls, options } = harness({ statuses: report('published-identical', 'unpublished', 'unpublished') });
  await runRelease(options);
  assert.equal(calls.some(([name]) => name === 'bump' || name === 'commit'), false);
  assert.deepEqual(calls.slice(-2).map(([name]) => name), ['push', 'publish']);
});

test('the normal release dispatches the pushed commit and watches that exact GitHub run', async () => {
  const { calls, options } = harness({ statuses: report('published-identical', 'unpublished', 'unpublished') });
  delete options.publishImpl;
  const exec = options.execFileSyncImpl;
  const sha = 'a'.repeat(40);
  options.execFileSyncImpl = (command, args, opts) => {
    if (command === 'git' && args[0] === 'rev-parse') return sha + '\n';
    if (command !== 'gh') {
      assert.notEqual(command, 'npm', 'the local command must not log in or publish');
      return exec(command, args, opts);
    }
    calls.push(['gh', args, opts]);
    if (args[0] === 'api') {
      return JSON.stringify({ workflow_run_id: 1234, html_url: 'https://github.com/ham-zax/satori/actions/runs/1234' });
    }
    return '';
  };
  await runRelease(options);
  const github = calls.filter(([command]) => command === 'gh');
  const [, dispatch, { input }] = github[0];
  assert.ok(calls.indexOf(github[0]) > calls.findIndex(([name]) => name === 'push'));
  assert.ok(dispatch.includes('repos/ham-zax/satori/actions/workflows/release.yml/dispatches'));
  assert.deepEqual(JSON.parse(input), { ref: 'master', inputs: { expected_sha: sha } });
  assert.deepEqual(github[1][1].slice(0, 3), ['run', 'watch', '1234']);
  assert.ok(github[1][1].includes('--exit-status'));
  assert.equal(github.length, 2);
});

test('failed or unconfirmed dispatch and failed runs never fall back to a local publish', async () => {
  for (const failure of ['dispatch', 'missing receipt', 'watch']) {
    const { options } = harness({ statuses: report('published-identical', 'unpublished', 'unpublished') });
    delete options.publishImpl;
    const exec = options.execFileSyncImpl;
    let attempts = 0;
    options.execFileSyncImpl = (command, args, opts) => {
      if (command !== 'gh') return exec(command, args, opts);
      if (args[0] === 'api') {
        attempts++;
        if (failure === 'dispatch') throw new Error('dispatch failed');
        return failure === 'missing receipt' ? '' : JSON.stringify({ workflow_run_id: 42 });
      }
      throw new Error('watch failed');
    };
    await assert.rejects(runRelease(options), /dispatch failed|workflow run ID|watch failed/);
    assert.equal(attempts, 1);
  }
});

test('an inconsistent registry response stops the release before commit or push', async () => {
  const { calls, options } = harness({ statuses: report('invalid-graph', 'stale-version') });
  await assert.rejects(runRelease(options), /invalid-graph/);
  assert.equal(calls.some(([name]) => ['bump', 'commit', 'push', 'publish'].includes(name)), false);
});

test('a bump that changes no version does not create an empty commit', async () => {
  const { calls, options } = harness({ changed: [] });
  await runRelease(options);
  assert.equal(calls.some(([name]) => name === 'commit' || name === 'add'), false);
  assert.equal(calls.at(-1)[0], 'publish');
});

test('dirty, wrong-branch, divergent, and build-dirtied checkouts stop before bumping', async () => {
  for (const input of [{ dirty: true }, { branch: 'feature' }, { fail: 'merge-base' }, { dirtyAfterBuild: true }]) {
    const { calls, options } = harness(input);
    await assert.rejects(runRelease(options));
    assert.equal(calls.some(([name]) => name === 'bump'), false);
  }

  const { calls, options } = harness({
    fail: 'merge-base',
    failError: Object.assign(new Error('merge-base exited 1'), { status: 1 }),
  });
  await assert.rejects(runRelease(options), /not an ancestor of HEAD/);
  assert.equal(calls.some(([name]) => name === 'bump'), false);
});

test('unexpected ancestry-check errors stop before release side effects and preserve the error', async () => {
  const failure = Object.assign(new Error('merge-base exited 128'), { status: 128 });
  const { calls, options } = harness({ fail: 'merge-base', failError: failure });
  await assert.rejects(runRelease(options), (error) => error === failure);
  assert.equal(
    calls.some(([name]) => ['build', 'bump', 'add', 'commit', 'push', 'publish'].includes(name)),
    false,
  );
});

test('build, commit, and push failures prevent publication', async () => {
  for (const fail of ['build', 'commit', 'push']) {
    const { calls, options } = harness({ fail });
    if (fail === 'build') {
      options.execFileSyncImpl = ((inner) => (command, args) => {
        if (command === 'pnpm') throw new Error('build failed');
        return inner(command, args);
      })(options.execFileSyncImpl);
    }
    await assert.rejects(runRelease(options), new RegExp(`${fail} failed`));
    assert.notEqual(calls.at(-1)?.[0], 'publish');
  }
});

test('emergency flag preserves publish-only behavior', async () => {
  const { calls, options } = harness();
  await runRelease({ ...options, argv: ['--allow-unpushed-head'] });
  assert.deepEqual(calls, [['publish', { cwd: process.cwd(), allowUnpushedHead: true }]]);
});

test('invalid arguments stop before side effects', async () => {
  for (const argv of [['minor', '--apply'], ['mcp'], ['mcp', 'minor']]) {
    const { calls, options } = harness();
    await assert.rejects(runRelease({ ...options, argv }), /Usage:/);
    assert.deepEqual(calls, []);
  }
});
