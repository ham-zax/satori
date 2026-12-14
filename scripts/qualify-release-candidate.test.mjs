import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  RELEASE_QUALIFICATION_COMMANDS,
  createQualificationCache,
  qualifyReleaseCandidate,
} from './qualify-release-candidate.mjs';

const quietProgress = { interactive: false, write: () => {} };

const fakePackImpl = async (dir) => {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'satori-code-core-0.0.0.tgz'), 'fake tarball');
  return { core: 'a'.repeat(64) };
};

test('qualification runs the complete gate before packed graph verification with sync runner', async () => {
  const order = [];
  let statusCalls = 0;
  const report = { valid: true };
  const result = await qualifyReleaseCandidate({ packImpl: fakePackImpl,
    cwd: '/repo',
    tempRoot: '/tmp/release',
    keepTempDirectory: true,
    progressOptions: quietProgress,
    gitStatusImpl: () => {
      statusCalls += 1;
      return '';
    },
    runCommandImpl: (entry) => order.push(entry.label),
    checkGraphImpl: (options) => {
      order.push('packed release graph');
      assert.equal(options.cwd, '/repo');
      assert.equal(options.tempRoot, '/tmp/release');
      assert.equal(options.keepTempDirectory, true);
      return report;
    },
  });

  assert.equal(result, report);
  assert.equal(statusCalls, 3);
  assert.deepEqual(order, [
    ...RELEASE_QUALIFICATION_COMMANDS.map((entry) => entry.label),
    'packed release graph',
  ]);
});

test('qualification runs with async runner', async () => {
  const executed = [];
  const report = { valid: true };
  const result = await qualifyReleaseCandidate({ packImpl: fakePackImpl,
    cwd: '/repo',
    progressOptions: quietProgress,
    gitStatusImpl: () => '',
    runCommandImpl: async (entry) => {
      await new Promise((resolve) => setImmediate(resolve));
      executed.push(entry.label);
    },
    checkGraphImpl: async () => report,
  });

  assert.equal(result, report);
  assert.equal(executed.length, RELEASE_QUALIFICATION_COMMANDS.length);
});

test('qualification gives inherited test output exclusive use of the terminal', async () => {
  const output = [];
  let sawWorkspaceTests = false;
  await qualifyReleaseCandidate({ packImpl: fakePackImpl,
    cwd: '/repo',
    progressOptions: { interactive: true, write: (chunk) => output.push(chunk) },
    gitStatusImpl: () => '',
    runCommandImpl: (entry, options) => {
      if (entry.label === 'Workspace tests') {
        sawWorkspaceTests = true;
        assert.equal(options.stdio, 'inherit');
        assert.doesNotMatch(output.at(-1), /Satori release qualification/);
      }
    },
    checkGraphImpl: () => ({ valid: true }),
  });
  assert.equal(sawWorkspaceTests, true);
});

test('qualification stops subsequent phases when a command fails', async () => {
  const executed = [];
  await assert.rejects(
    qualifyReleaseCandidate({ packImpl: fakePackImpl,
      cwd: '/repo',
      progressOptions: quietProgress,
      gitStatusImpl: () => '',
      runCommandImpl: (entry) => {
        executed.push(entry.label);
        if (entry.label === 'clean release build') {
          throw new Error('Build failed');
        }
      },
      checkGraphImpl: async () => ({ valid: true }),
    }),
    /Build failed/,
  );

  assert.deepEqual(executed, [
    'refresh workspace links',
    'repository lint and version checks',
    'MCP native assets',
    'clean release build',
  ]);
});

test('qualification refuses a dirty initial worktree before running commands', async () => {
  let commandCalls = 0;
  await assert.rejects(
    qualifyReleaseCandidate({ packImpl: fakePackImpl,
      progressOptions: quietProgress,
      gitStatusImpl: () => ' M package.json',
      runCommandImpl: () => { commandCalls += 1; },
    }),
    /Working tree is not clean/,
  );
  assert.equal(commandCalls, 0);
});

test('qualification refuses generated drift before graph verification', async () => {
  let statusCalls = 0;
  let graphCalls = 0;
  await assert.rejects(
    qualifyReleaseCandidate({ packImpl: fakePackImpl,
      progressOptions: quietProgress,
      gitStatusImpl: () => {
        statusCalls += 1;
        return statusCalls === 1 ? '' : ' M server.json';
      },
      runCommandImpl: () => {},
      checkGraphImpl: () => { graphCalls += 1; },
    }),
    /Working tree became dirty during release qualification/,
  );
  assert.equal(graphCalls, 0);
});

test('qualification refuses packed-graph drift after verification', async () => {
  let statusCalls = 0;
  let graphCalls = 0;
  await assert.rejects(
    qualifyReleaseCandidate({ packImpl: fakePackImpl,
      progressOptions: quietProgress,
      gitStatusImpl: () => {
        statusCalls += 1;
        return statusCalls < 3 ? '' : ' M packages/mcp/package.json';
      },
      runCommandImpl: () => {},
      checkGraphImpl: () => {
        graphCalls += 1;
        return { valid: true };
      },
    }),
    /Working tree became dirty during packed release graph verification/,
  );
  assert.equal(graphCalls, 1);
});

test('a qualified source skips cached checks but always rebuilds and verifies the packed graph', async () => {
  const executed = [];
  let recorded = 0;
  await qualifyReleaseCandidate({ packImpl: fakePackImpl,
    progressOptions: quietProgress,
    gitStatusImpl: () => '',
    runCommandImpl: (entry) => executed.push(entry.label),
    checkGraphImpl: () => {
      executed.push('packed release graph');
      return { valid: true };
    },
    cache: { isQualified: () => true, recordQualified: () => { recorded += 1; } },
  });
  assert.deepEqual(executed, [
    ...RELEASE_QUALIFICATION_COMMANDS.filter((entry) => !entry.cached).map((entry) => entry.label),
    'packed release graph',
  ]);
  assert.ok(executed.includes('clean release build'));
  assert.equal(recorded, 1);
});

test('packed smokes run concurrently and a failed qualification is not recorded', async () => {
  let running = 0;
  let maxRunning = 0;
  let recorded = 0;
  await assert.rejects(qualifyReleaseCandidate({ packImpl: fakePackImpl,
    progressOptions: quietProgress,
    gitStatusImpl: () => '',
    runCommandImpl: async (entry) => {
      if (!entry.parallel) return;
      running += 1;
      maxRunning = Math.max(maxRunning, running);
      await new Promise((resolve) => setTimeout(resolve, 10));
      running -= 1;
      if (entry.label === 'CLI packed smoke') throw new Error('smoke failed');
    },
    checkGraphImpl: () => ({ valid: true }),
    cache: { isQualified: () => false, recordQualified: () => { recorded += 1; } },
  }), /smoke failed/);
  assert.equal(maxRunning, 2);
  assert.equal(recorded, 0);
});

function cacheKeyFor(sources) {
  const tree = Object.keys(sources).map((file) => `100644 blob abc\t${file}`).join('\n');
  const execFileSyncImpl = (_command, args) => (args[0] === 'ls-tree'
    ? tree
    : sources[String(args[1]).slice('HEAD:'.length)]);
  return createQualificationCache({ cwd: '/repo', execFileSyncImpl }).key();
}

function bumpFileSources(mutator) {
  const sources = {
    'packages/core/package.json': JSON.stringify({
      name: '@satori-code/core', version: '3.6.1',
      dependencies: { '@satori-code/cbm-extractors': 'workspace:*', '@satori-code/language-runtime': 'workspace:*', 'oxc-parser': '0.155.0' },
    }),
    'packages/mcp/package.json': JSON.stringify({
      name: '@satori-code/mcp', version: '6.8.2',
      dependencies: { '@satori-code/core': 'workspace:*' },
    }),
    'packages/cli/package.json': JSON.stringify({
      name: '@satori-code/cli', version: '1.9.3',
      dependencies: { '@modelcontextprotocol/client': '2.4.0' },
      satoriManagedRuntime: { core: '3.6.1', mcp: '6.8.2', cbmExtractors: '0.1.0', languageRuntime: '0.2.0', typescript: '7.1.1-rc' },
    }),
    'packages/cbm-extractors/package.json': JSON.stringify({ name: '@satori-code/cbm-extractors', version: '0.1.0' }),
    'packages/language-runtime/package.json': JSON.stringify({ name: '@satori-code/language-runtime', version: '0.2.0' }),
    'server.json': JSON.stringify({ version: '6.8.2', packages: [{ name: '@satori-code/mcp', version: '6.8.2' }] }),
  };
  if (mutator) mutator(sources);
  return sources;
}

test('qualification key ignores only own graph versions and managed pins', () => {
  const base = cacheKeyFor(bumpFileSources());
  const bumped = cacheKeyFor(bumpFileSources((sources) => {
    const core = JSON.parse(sources['packages/core/package.json']); core.version = '3.6.2';
    sources['packages/core/package.json'] = JSON.stringify(core);
    const cli = JSON.parse(sources['packages/cli/package.json']);
    cli.version = '1.9.4'; cli.satoriManagedRuntime.core = '3.6.2';
    sources['packages/cli/package.json'] = JSON.stringify(cli);
    sources['server.json'] = JSON.stringify({ version: '6.8.3', packages: [{ name: '@satori-code/mcp', version: '6.8.3' }] });
  }));
  assert.equal(bumped, base);

  const externalPin = cacheKeyFor(bumpFileSources((sources) => {
    const core = JSON.parse(sources['packages/core/package.json']); core.dependencies['oxc-parser'] = '0.156.0';
    sources['packages/core/package.json'] = JSON.stringify(core);
  }));
  assert.notEqual(externalPin, base);

  const externalManaged = cacheKeyFor(bumpFileSources((sources) => {
    const cli = JSON.parse(sources['packages/cli/package.json']); cli.satoriManagedRuntime.typescript = '7.2.0-rc';
    sources['packages/cli/package.json'] = JSON.stringify(cli);
  }));
  assert.notEqual(externalManaged, base);
});

test('packed smokes always run on the candidate pack even on a cache hit', async () => {
  const executed = [];
  await qualifyReleaseCandidate({
    packImpl: fakePackImpl,
    progressOptions: quietProgress,
    gitStatusImpl: () => '',
    runCommandImpl: (entry) => executed.push(entry),
    checkGraphImpl: () => ({ valid: true }),
    cache: { isQualified: () => true, recordQualified: () => {} },
  });
  for (const label of ['MCP packed smoke', 'CLI packed smoke']) {
    const entry = executed.find((candidate) => candidate.label === label);
    assert.ok(entry, label);
    assert.ok(entry.args.includes('--tarball-dir'));
  }
});

test('qualification is recorded only after packed graph success', async () => {
  let recorded = 0;
  await assert.rejects(qualifyReleaseCandidate({
    packImpl: fakePackImpl,
    progressOptions: quietProgress,
    gitStatusImpl: () => '',
    runCommandImpl: () => {},
    checkGraphImpl: () => { throw new Error('graph invalid'); },
    cache: { isQualified: () => false, recordQualified: () => { recorded += 1; } },
  }), /graph invalid/);
  assert.equal(recorded, 0);
});

test('pack scratch directory is cleaned when packing fails', async () => {
  let capturedDir;
  await assert.rejects(qualifyReleaseCandidate({
    packImpl: async (dir) => { capturedDir = dir; throw new Error('pack exploded'); },
    progressOptions: quietProgress,
    gitStatusImpl: () => '',
    runCommandImpl: () => {},
    checkGraphImpl: () => ({ valid: true }),
  }), /pack exploded/);
  assert.equal(fs.existsSync(capturedDir), false);
});

test('original pack copies are scratch even when the graph report is retained', async () => {
  let capturedDir;
  const packImpl = async (dir) => { capturedDir = dir; return fakePackImpl(dir); };
  await qualifyReleaseCandidate({
    packImpl,
    keepTempDirectory: true,
    progressOptions: quietProgress,
    gitStatusImpl: () => '',
    runCommandImpl: () => {},
    checkGraphImpl: () => ({ valid: true }),
  });
  assert.equal(fs.existsSync(capturedDir), false);
});
