import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CANONICAL_MASTER_FETCH_ARGS,
  CANONICAL_RELEASE_REF,
  CANONICAL_RELEASE_REPOSITORY,
  ensureNpmAuthenticated,
  publishReleaseGraph,
} from './publish-release-graph.mjs';
import { createNpmChildEnvironment, REGISTRY_PROBE_STDIO } from './npm-child-process.mjs';

const NAMES = {
  cbmExtractors: '@satori-code/cbm-extractors',
  languageRuntime: '@satori-code/language-runtime',
  nativeLinuxX64: '@satori-code/native-linux-x64',
  nativeLinuxArm64: '@satori-code/native-linux-arm64',
  core: '@satori-code/core',
  mcp: '@satori-code/mcp',
  cli: '@satori-code/cli',
};

const VERSIONS = Object.freeze({ cbmExtractors: '0.1.0', languageRuntime: '0.2.0', nativeLinuxX64: '0.3.0', nativeLinuxArm64: '0.4.0', core: '3.6.0', mcp: '6.8.0', cli: '1.9.0' });

function fakeReport(statuses, extra = {}) {
  return {
    valid: Object.values(statuses).every((status) => status === 'unpublished' || status === 'published-identical'),
    packages: Object.fromEntries(
      Object.entries(statuses).map(([key, status]) => [
        key,
        { key, name: NAMES[key], localVersion: VERSIONS[key], status },
      ])
    ),
    tarballs: extra.tarballs || {
      cbmExtractors: 'verified/@satori-code/cbm-extractors-0.1.0.tgz',
      languageRuntime: 'verified/@satori-code/language-runtime-0.2.0.tgz',
      nativeLinuxX64: 'verified/@satori-code/native-linux-x64-0.3.0.tgz',
      nativeLinuxArm64: 'verified/@satori-code/native-linux-arm64-0.4.0.tgz',
      core: 'verified/@satori-code/core-3.6.0.tgz',
      mcp: 'verified/@satori-code/mcp-6.8.0.tgz',
      cli: 'verified/@satori-code/cli-1.9.0.tgz',
    },
    ...(extra.tempDirectory ? { tempDirectory: extra.tempDirectory } : {}),
  };
}

function verifiedTarballFixture(statuses = { cbmExtractors: 'unpublished', languageRuntime: 'unpublished', nativeLinuxX64: 'unpublished', nativeLinuxArm64: 'unpublished', core: 'unpublished', mcp: 'unpublished', cli: 'unpublished' }, parent) {
  const tempDirectory = fs.mkdtempSync(path.join(parent || os.tmpdir(), 'satori-verified-'));
  const tarballs = {
    cbmExtractors: path.join(tempDirectory, 'satori-code-cbm-extractors-0.1.0.tgz'),
      languageRuntime: path.join(tempDirectory, 'satori-code-language-runtime-0.2.0.tgz'),
      nativeLinuxX64: path.join(tempDirectory, 'satori-code-native-linux-x64-0.3.0.tgz'),
      nativeLinuxArm64: path.join(tempDirectory, 'satori-code-native-linux-arm64-0.4.0.tgz'),
    core: path.join(tempDirectory, 'satori-code-core-3.6.0.tgz'),
    mcp: path.join(tempDirectory, 'satori-code-mcp-6.8.0.tgz'),
    cli: path.join(tempDirectory, 'satori-code-cli-1.9.0.tgz'),
  };
  for (const file of Object.values(tarballs)) {
    fs.writeFileSync(file, 'verified tarball');
  }
  return { tempDirectory, tarballs, report: fakeReport(statuses, { tarballs, tempDirectory }) };
}

function retainedReport(statuses) {
  return (cwd, tempRoot) => {
    const tempDirectory = fs.mkdtempSync(path.join(tempRoot, 'satori-release-check-'));
    const tarballs = {
      cbmExtractors: path.join(tempDirectory, 'satori-code-cbm-extractors-0.1.0.tgz'),
      languageRuntime: path.join(tempDirectory, 'satori-code-language-runtime-0.2.0.tgz'),
      nativeLinuxX64: path.join(tempDirectory, 'satori-code-native-linux-x64-0.3.0.tgz'),
      nativeLinuxArm64: path.join(tempDirectory, 'satori-code-native-linux-arm64-0.4.0.tgz'),
      core: path.join(tempDirectory, 'satori-code-core-3.6.0.tgz'),
      mcp: path.join(tempDirectory, 'satori-code-mcp-6.8.0.tgz'),
      cli: path.join(tempDirectory, 'satori-code-cli-1.9.0.tgz'),
    };
    for (const file of Object.values(tarballs)) {
      fs.writeFileSync(file, 'verified tarball');
    }
    return fakeReport(statuses, { tarballs, tempDirectory });
  };
}

function runnerOptions(extra = {}) {
  const published = [];
  const skipped = [];
  const publishCalls = [];
  const viewCalls = [];
  const sleepCalls = [];
  const verifyReleaseCalls = [];
  const fetchCalls = [];
  const ancestorCalls = [];
  const skippedLatestCalls = [];
  let coreVisibleAfter = 0;
  let mcpDependencies = { '@satori-code/core': VERSIONS.core };
  let cliManagedRuntime = { core: VERSIONS.core, mcp: VERSIONS.mcp, cbmExtractors: VERSIONS.cbmExtractors, languageRuntime: VERSIONS.languageRuntime, nativeLinuxX64: VERSIONS.nativeLinuxX64, nativeLinuxArm64: VERSIONS.nativeLinuxArm64 };
  const gitStatusImpl = extra.gitStatusImpl || (() => '');
  const versionsCheckImpl = extra.versionsCheckImpl || (() => '');
  const buildImpl = extra.buildImpl || (() => '');
  const smokeMcpImpl = extra.smokeMcpImpl || (() => '');
  const smokeCliImpl = extra.smokeCliImpl || (() => '');
  const checkGraphImpl = extra.checkGraphImpl || retainedReport({ cbmExtractors: 'unpublished', languageRuntime: 'unpublished', nativeLinuxX64: 'unpublished', nativeLinuxArm64: 'unpublished', core: 'unpublished', mcp: 'unpublished', cli: 'unpublished' });
  const options = {
    log: extra.log || (() => {}),
    gitStatusImpl,
    branchImpl: extra.branchImpl || (() => 'master'),
    fetchCanonicalMasterImpl: extra.fetchCanonicalMasterImpl || (() => { fetchCalls.push(true); }),
    headImpl: extra.headImpl || (() => 'release-head'),
    canonicalMasterImpl: extra.canonicalMasterImpl || (() => 'release-head'),
    canonicalMasterIsAncestorImpl: extra.canonicalMasterIsAncestorImpl || (() => {
      ancestorCalls.push(true);
      return true;
    }),
    qualifyImpl: extra.qualifyImpl || (async (tempRoot) => {
      versionsCheckImpl();
      buildImpl();
      smokeMcpImpl();
      smokeCliImpl();
      const status = String(gitStatusImpl()).trim();
      if (status !== '') {
        throw new Error(`Working tree became dirty during release qualification:\n${status}`);
      }
      return checkGraphImpl(extra.cwd || process.cwd(), tempRoot);
    }),
    verifyReleaseImpl: extra.verifyReleaseImpl || ((localVersions) => {
      verifyReleaseCalls.push(localVersions);
    }),
    verifySkippedLatestImpl: extra.verifySkippedLatestImpl || ((packageKeys, localVersions) => {
      skippedLatestCalls.push({ packageKeys, localVersions });
    }),
    sleepImpl: (milliseconds) => {
      sleepCalls.push(milliseconds);
      return Promise.resolve();
    },
    ...(extra.cwd ? { cwd: extra.cwd } : {}),
    ...(extra.execFileSyncImpl ? { execFileSyncImpl: extra.execFileSyncImpl } : {}),
    ...(extra.allowUnpushedHead === true ? { allowUnpushedHead: true } : {}),
  };
  if (!extra.useDefaultExecImpls) {
    options.publishImpl = extra.publishImpl || ((packageName) => {
      publishCalls.push(packageName);
      published.push(packageName);
    });
    options.viewVersionImpl = extra.viewVersionImpl || ((packageName, version) => {
      viewCalls.push(`version:${packageName}@${version}`);
      if (packageName === '@satori-code/core' && viewCalls.length > coreVisibleAfter) {
        return version;
      }
      return version;
    });
    options.viewDependenciesImpl = extra.viewDependenciesImpl || ((packageName, version) => {
      viewCalls.push(`deps:${packageName}@${version}`);
      if (packageName === '@satori-code/mcp') return mcpDependencies;
      if (packageName === '@satori-code/core') return { '@satori-code/cbm-extractors': VERSIONS.cbmExtractors, '@satori-code/language-runtime': VERSIONS.languageRuntime, '@satori-code/native-linux-x64': VERSIONS.nativeLinuxX64, '@satori-code/native-linux-arm64': VERSIONS.nativeLinuxArm64 };
      return {};
    });
    options.viewManagedRuntimeImpl = extra.viewManagedRuntimeImpl || ((packageName, version) => {
      viewCalls.push(`runtime:${packageName}@${version}`);
      return packageName === '@satori-code/cli' ? cliManagedRuntime : {};
    });
  }
  options.records = {
    publishCalls,
    viewCalls,
    sleepCalls,
    verifyReleaseCalls,
    fetchCalls,
    ancestorCalls,
    skippedLatestCalls,
  };
  return options;
}

test('all-unpublished graph publishes cbm-extractors, Core, MCP, CLI in order', async () => {
  const options = runnerOptions();
  const result = await publishReleaseGraph(options);
  assert.deepEqual(options.records.publishCalls, ['@satori-code/cbm-extractors', '@satori-code/language-runtime', '@satori-code/native-linux-x64', '@satori-code/native-linux-arm64', '@satori-code/core', '@satori-code/mcp', '@satori-code/cli']);
  assert.deepEqual(result.published.map((entry) => entry.key), ['cbmExtractors', 'languageRuntime', 'nativeLinuxX64', 'nativeLinuxArm64', 'core', 'mcp', 'cli']);
  assert.deepEqual(result.skipped, []);
});

test('publication waits for dependency visibility and metadata before each dependent', async () => {
  const events = [];
  let coreReads = 0;
  const options = runnerOptions({
    publishImpl: (name) => events.push(`publish:${name}`),
    viewVersionImpl: (name, version) => {
      events.push(`version:${name}`);
      if (name === NAMES.core && ++coreReads === 1) {
        throw { status: 1, stderr: 'npm error code E404\nversion not found' };
      }
      return version;
    },
    viewDependenciesImpl: (name) => {
      events.push(`metadata:${name}`);
      if (name === NAMES.core) return { [NAMES.cbmExtractors]: VERSIONS.cbmExtractors, [NAMES.languageRuntime]: VERSIONS.languageRuntime, [NAMES.nativeLinuxX64]: VERSIONS.nativeLinuxX64, [NAMES.nativeLinuxArm64]: VERSIONS.nativeLinuxArm64 };
      if (name === NAMES.mcp) return { [NAMES.core]: VERSIONS.core };
      return {};
    },
    viewManagedRuntimeImpl: (name) => {
      events.push(`metadata:${name}`);
      return { core: VERSIONS.core, mcp: VERSIONS.mcp, cbmExtractors: VERSIONS.cbmExtractors, languageRuntime: VERSIONS.languageRuntime, nativeLinuxX64: VERSIONS.nativeLinuxX64, nativeLinuxArm64: VERSIONS.nativeLinuxArm64 };
    },
  });
  await publishReleaseGraph(options);
  assert.deepEqual(events, [
    `publish:${NAMES.cbmExtractors}`, `version:${NAMES.cbmExtractors}`,
    `publish:${NAMES.languageRuntime}`, `version:${NAMES.languageRuntime}`,
    `publish:${NAMES.nativeLinuxX64}`, `version:${NAMES.nativeLinuxX64}`,
    `publish:${NAMES.nativeLinuxArm64}`, `version:${NAMES.nativeLinuxArm64}`,
    `publish:${NAMES.core}`, `version:${NAMES.core}`, `version:${NAMES.core}`, `metadata:${NAMES.core}`, `metadata:${NAMES.core}`,
    `publish:${NAMES.mcp}`, `version:${NAMES.mcp}`, `metadata:${NAMES.mcp}`,
    `publish:${NAMES.cli}`, `version:${NAMES.cli}`, `metadata:${NAMES.cli}`,
  ]);
  assert.equal(options.records.sleepCalls.length, 1);
});

test('final verification failure reports successful commands without claiming latest closure', async () => {
  const logs = [];
  const options = runnerOptions({
    log: (line) => logs.push(line),
    verifyReleaseImpl: async () => { throw new Error('CLI latest is stale'); },
  });
  await assert.rejects(publishReleaseGraph(options), (error) => {
    assert.match(error.message, /Final release verification failed\.\nCLI latest is stale/);
    assert.match(error.message, /latest closure is not confirmed/);
    for (const key of ['cbmExtractors', 'languageRuntime', 'nativeLinuxX64', 'nativeLinuxArm64', 'core', 'mcp', 'cli']) {
      assert.ok(error.message.includes(`${NAMES[key]}@${VERSIONS[key]}: exact version and metadata verified`));
    }
    assert.match(error.message, /Check exact versions, dependency metadata, and latest tags before retrying/);
    return true;
  });
  assert.equal(logs.some((line) => line.startsWith('Release verified:')), false);
});

test('final verification reports skipped packages and all-published retries', async () => {
  for (const alreadyPublished of [false, true]) {
    const options = runnerOptions({
      checkGraphImpl: retainedReport({ cbmExtractors: 'published-identical', languageRuntime: 'published-identical', nativeLinuxX64: 'published-identical', nativeLinuxArm64: 'published-identical', core: 'published-identical', mcp: 'published-identical', cli: 'published-identical' }),
      verifyReleaseImpl: () => { throw new Error('latest is stale'); },
    });
    if (alreadyPublished) options.alreadyPublishedImpl = () => VERSIONS;
    await assert.rejects(publishReleaseGraph(options), (error) => {
      assert.match(error.message, /Final release verification failed/);
      for (const key of ['cbmExtractors', 'languageRuntime', 'nativeLinuxX64', 'nativeLinuxArm64', 'core', 'mcp', 'cli']) {
        assert.ok(error.message.includes(`${NAMES[key]}@${VERSIONS[key]}: already published; skipped`));
      }
      return true;
    });
    assert.deepEqual(options.records.publishCalls, []);
  }
});

test('success output lists each package including packages skipped as identical', async () => {
  const logs = [];
  const options = runnerOptions({
    log: (line) => logs.push(line),
    checkGraphImpl: retainedReport({ cbmExtractors: 'unpublished', languageRuntime: 'unpublished', nativeLinuxX64: 'unpublished', nativeLinuxArm64: 'unpublished', core: 'published-identical', mcp: 'unpublished', cli: 'unpublished' }),
  });
  await publishReleaseGraph(options);
  for (const key of ['cbmExtractors', 'languageRuntime', 'nativeLinuxX64', 'nativeLinuxArm64', 'core', 'mcp', 'cli']) {
    assert.ok(logs.includes(`Release verified: ${NAMES[key]}@${VERSIONS[key]} (exact version, metadata, latest).`));
  }
});

test('partial release reports skipped, uncertain, and unattempted packages separately', async () => {
  const options = runnerOptions({
    checkGraphImpl: retainedReport({ cbmExtractors: 'published-identical', languageRuntime: 'published-identical', nativeLinuxX64: 'published-identical', nativeLinuxArm64: 'published-identical', core: 'published-identical', mcp: 'unpublished', cli: 'unpublished' }),
    publishImpl: () => { throw new Error('Connection lost after upload'); },
  });
  await assert.rejects(publishReleaseGraph(options), (error) => {
    assert.ok(error.message.includes(`${NAMES.cbmExtractors}@${VERSIONS.cbmExtractors}: already published; skipped`));
    assert.ok(error.message.includes(`${NAMES.core}@${VERSIONS.core}: already published; skipped`));
    assert.ok(error.message.includes(`${NAMES.mcp}@${VERSIONS.mcp}: publish command failed; registry state unknown`));
    assert.ok(error.message.includes(`${NAMES.cli}@${VERSIONS.cli}: publish not attempted`));
    return true;
  });
});

test('a package release publishes only its selected package', async () => {
  for (const packageKey of ['cbmExtractors', 'languageRuntime', 'nativeLinuxX64', 'nativeLinuxArm64', 'core', 'mcp', 'cli']) {
    const options = runnerOptions();
    options.packageKey = packageKey;
    const result = await publishReleaseGraph(options);
    assert.deepEqual(options.records.publishCalls, [NAMES[packageKey]]);
    assert.deepEqual(result.published.map((entry) => entry.key), [packageKey]);
    assert.deepEqual(options.records.skippedLatestCalls[0].packageKeys, []);
  }
});

test('a package release refuses missing prerequisites before publishing', async () => {
  for (const packageKey of ['mcp', 'cli']) {
    const options = runnerOptions({
      viewVersionImpl: (name, version) => name === NAMES.core ? null : version,
    });
    options.packageKey = packageKey;
    await assert.rejects(publishReleaseGraph(options), /prerequisite @satori-code\/core.*must already be published/);
    assert.deepEqual(options.records.publishCalls, []);
  }
});

test('a CLI release refuses an incompatible published MCP before publishing', async () => {
  const options = runnerOptions({
    viewDependenciesImpl: (packageName) => {
      if (packageName === NAMES.mcp) return { '@satori-code/core': '0.0.1' };
      if (packageName === NAMES.core) return { '@satori-code/cbm-extractors': VERSIONS.cbmExtractors, '@satori-code/language-runtime': VERSIONS.languageRuntime, '@satori-code/native-linux-x64': VERSIONS.nativeLinuxX64, '@satori-code/native-linux-arm64': VERSIONS.nativeLinuxArm64 };
      return {};
    },
  });
  options.packageKey = 'cli';
  await assert.rejects(publishReleaseGraph(options), /Published MCP does not pin the selected Core version/);
  assert.deepEqual(options.records.publishCalls, []);
});

test('a wrong languageRuntime pin in Core prevents MCP and CLI publication', async () => {
  const options = runnerOptions({
    viewDependenciesImpl: (packageName) => {
      if (packageName === NAMES.core) {
        return { '@satori-code/cbm-extractors': VERSIONS.cbmExtractors, '@satori-code/language-runtime': '0.0.0' };
      }
      if (packageName === NAMES.mcp) return { '@satori-code/core': VERSIONS.core };
      return {};
    },
  });
  await assert.rejects(publishReleaseGraph(options), /@satori-code\/language-runtime is "0\.0\.0", expected 0\.2\.0/);
  assert.deepEqual(options.records.publishCalls, [NAMES.cbmExtractors, NAMES.languageRuntime, NAMES.nativeLinuxX64, NAMES.nativeLinuxArm64, NAMES.core]);
});

test('a Core release refuses a missing languageRuntime prerequisite before publishing', async () => {
  const options = runnerOptions({
    viewVersionImpl: (name, version) => name === NAMES.languageRuntime ? null : version,
  });
  options.packageKey = 'core';
  await assert.rejects(publishReleaseGraph(options), /prerequisite @satori-code\/language-runtime@0\.2\.0.*must already be published/);
  assert.deepEqual(options.records.publishCalls, []);
});

test('an unknown package is rejected before source or registry operations', async () => {
  const options = runnerOptions();
  options.packageKey = 'unknown';
  await assert.rejects(publishReleaseGraph(options), /Unknown release package/);
  assert.deepEqual(options.records.fetchCalls, []);
  assert.deepEqual(options.records.publishCalls, []);
});

test('published-identical Core is skipped while MCP/CLI publish', async () => {
  const options = runnerOptions({
    checkGraphImpl: retainedReport({ cbmExtractors: 'published-identical', languageRuntime: 'published-identical', nativeLinuxX64: 'published-identical', nativeLinuxArm64: 'published-identical', core: 'published-identical', mcp: 'unpublished', cli: 'unpublished' }),
  });
  const result = await publishReleaseGraph(options);
  assert.deepEqual(options.records.publishCalls, ['@satori-code/mcp', '@satori-code/cli']);
  assert.deepEqual(options.records.skippedLatestCalls, [{ packageKeys: ['cbmExtractors', 'languageRuntime', 'nativeLinuxX64', 'nativeLinuxArm64', 'core'], localVersions: VERSIONS }]);
  assert.deepEqual(result.skipped, ['cbmExtractors', 'languageRuntime', 'nativeLinuxX64', 'nativeLinuxArm64', 'core']);
});

test('stale latest on a skipped package prevents the first registry write', async () => {
  const options = runnerOptions({
    checkGraphImpl: retainedReport({ cbmExtractors: 'published-identical', languageRuntime: 'published-identical', nativeLinuxX64: 'published-identical', nativeLinuxArm64: 'published-identical', core: 'published-identical', mcp: 'unpublished', cli: 'unpublished' }),
    verifySkippedLatestImpl: () => {
      throw new Error('@satori-code/core@latest is stale');
    },
  });
  await assert.rejects(publishReleaseGraph(options), /@satori-code\/core@latest is stale/);
  assert.deepEqual(options.records.publishCalls, []);
});

test('CLI-only release skips Core and MCP', async () => {
  const options = runnerOptions({
    checkGraphImpl: retainedReport({ cbmExtractors: 'published-identical', languageRuntime: 'published-identical', nativeLinuxX64: 'published-identical', nativeLinuxArm64: 'published-identical', core: 'published-identical', mcp: 'published-identical', cli: 'unpublished' }),
  });
  const result = await publishReleaseGraph(options);
  assert.deepEqual(options.records.publishCalls, ['@satori-code/cli']);
  assert.deepEqual(result.skipped, ['cbmExtractors', 'languageRuntime', 'nativeLinuxX64', 'nativeLinuxArm64', 'core', 'mcp']);
});

test('stale graph publishes nothing', async () => {
  const options = runnerOptions({
    checkGraphImpl: () => {
      throw new Error('Release graph invalid.');
    },
  });
  await assert.rejects(publishReleaseGraph(options), /Release graph invalid/);
  assert.deepEqual(options.records.publishCalls, []);
});

test('async check graph results are awaited', async () => {
  const options = runnerOptions({
    checkGraphImpl: (cwd, tempRoot) => Promise.resolve(retainedReport({ cbmExtractors: 'unpublished', languageRuntime: 'unpublished', nativeLinuxX64: 'unpublished', nativeLinuxArm64: 'unpublished', core: 'unpublished', mcp: 'unpublished', cli: 'unpublished' })(cwd, tempRoot)),
  });
  const result = await publishReleaseGraph(options);
  assert.deepEqual(options.records.publishCalls, ['@satori-code/cbm-extractors', '@satori-code/language-runtime', '@satori-code/native-linux-x64', '@satori-code/native-linux-arm64', '@satori-code/core', '@satori-code/mcp', '@satori-code/cli']);
  assert.deepEqual(result.published.map((entry) => entry.key), ['cbmExtractors', 'languageRuntime', 'nativeLinuxX64', 'nativeLinuxArm64', 'core', 'mcp', 'cli']);
});

for (const mode of ['ETIMEDOUT', 'ECONNRESET', 'EAI_AGAIN', 'E401', 'malformed npm output']) {
  test(`publisher publishes nothing when the registry cannot be verified (${mode})`, async () => {
    const options = runnerOptions({
      checkGraphImpl: () => {
        throw new Error(`registry unavailable: ${mode}`);
      },
    });
    await assert.rejects(publishReleaseGraph(options), new RegExp(mode));
    assert.deepEqual(options.records.publishCalls, []);
  });
}

test('dirty tree publishes nothing', async () => {
  const options = runnerOptions({ gitStatusImpl: () => ' M packages/core/package.json' });
  await assert.rejects(publishReleaseGraph(options), /Working tree is not clean/);
  assert.deepEqual(options.records.publishCalls, []);
});

test('non-master branch publishes nothing', async () => {
  const options = runnerOptions({ branchImpl: () => 'develop' });
  await assert.rejects(publishReleaseGraph(options), /expected master/);
  assert.deepEqual(options.records.publishCalls, []);
});

test('canonical master fetch binds the release repository to a dedicated authority ref', () => {
  assert.equal(CANONICAL_RELEASE_REPOSITORY, 'https://github.com/ham-zax/satori.git');
  assert.equal(CANONICAL_RELEASE_REF, 'refs/remotes/satori-release/master');
  assert.deepEqual(CANONICAL_MASTER_FETCH_ARGS, [
    'fetch',
    '--no-tags',
    CANONICAL_RELEASE_REPOSITORY,
    `+refs/heads/master:${CANONICAL_RELEASE_REF}`,
  ]);
});

test('unpushed or diverged master publishes nothing', async () => {
  const options = runnerOptions({
    headImpl: () => 'local-head',
    canonicalMasterImpl: () => 'canonical-head',
  });
  await assert.rejects(publishReleaseGraph(options), /does not equal canonical release master/);
  assert.deepEqual(options.records.publishCalls, []);
});

test('canonical authority is refetched after qualification before the first registry write', async () => {
  let canonicalReadCount = 0;
  const options = runnerOptions({
    headImpl: () => 'head-a',
    canonicalMasterImpl: () => {
      canonicalReadCount += 1;
      return canonicalReadCount === 1 ? 'head-a' : 'head-b';
    },
  });
  await assert.rejects(
    publishReleaseGraph(options),
    /HEAD head-a does not equal canonical release master head-b/,
  );
  assert.equal(options.records.fetchCalls.length, 2);
  assert.deepEqual(options.records.publishCalls, []);
});

test('explicit emergency override permits only a locally-ahead master', async () => {
  const options = runnerOptions({
    headImpl: () => 'local-head',
    canonicalMasterImpl: () => 'canonical-head',
    allowUnpushedHead: true,
  });
  const result = await publishReleaseGraph(options);
  assert.equal(result.published.length, 7);
  assert.equal(options.records.fetchCalls.length, 2);
  assert.equal(options.records.ancestorCalls.length, 2);
});

test('explicit emergency override rejects stale or diverged history', async () => {
  let fetched = 0;
  const options = runnerOptions({
    headImpl: () => 'local-head',
    canonicalMasterImpl: () => 'canonical-head',
    canonicalMasterIsAncestorImpl: () => false,
    fetchCanonicalMasterImpl: () => { fetched += 1; },
    allowUnpushedHead: true,
  });
  await assert.rejects(
    publishReleaseGraph(options),
    /canonical release master .* is not an ancestor of HEAD/,
  );
  assert.equal(fetched, 1);
  assert.deepEqual(options.records.publishCalls, []);
});

test('cbm-extractors registry verification failure prevents downstream publication', async () => {
  const options = runnerOptions({
    viewVersionImpl: () => {
      throw { status: 1, stderr: 'npm error code E404\nversion not found' };
    },
  });
  await assert.rejects(publishReleaseGraph(options), /not visible on the registry/);
  assert.deepEqual(options.records.publishCalls, ['@satori-code/cbm-extractors']);
  assert.equal(options.records.sleepCalls.length, 180);
});

test('Core registry verification failure after cbm-extractors succeeds prevents MCP and CLI publication', async () => {
  const options = runnerOptions({
    viewVersionImpl: (packageName, version) => {
      if (packageName === NAMES.core) {
        throw { status: 1, stderr: 'npm error code E404\nversion not found' };
      }
      return version;
    },
  });
  await assert.rejects(publishReleaseGraph(options), /not visible on the registry/);
  assert.deepEqual(options.records.publishCalls, ['@satori-code/cbm-extractors', '@satori-code/language-runtime', '@satori-code/native-linux-x64', '@satori-code/native-linux-arm64', '@satori-code/core']);
  assert.equal(options.records.sleepCalls.length, 180);
});

test('MCP dependency mismatch prevents CLI publication', async () => {
  const options = runnerOptions({
    viewDependenciesImpl: (packageName) => {
      if (packageName === '@satori-code/mcp') {
        return { '@satori-code/core': '3.5.0' };
      }
      if (packageName === NAMES.core) return { '@satori-code/cbm-extractors': VERSIONS.cbmExtractors, '@satori-code/language-runtime': VERSIONS.languageRuntime, '@satori-code/native-linux-x64': VERSIONS.nativeLinuxX64, '@satori-code/native-linux-arm64': VERSIONS.nativeLinuxArm64 };
      return {};
    },
  });
  await assert.rejects(publishReleaseGraph(options), /expected 3\.6\.0/);
  assert.deepEqual(options.records.publishCalls, ['@satori-code/cbm-extractors', '@satori-code/language-runtime', '@satori-code/native-linux-x64', '@satori-code/native-linux-arm64', '@satori-code/core', '@satori-code/mcp']);
});

test('CLI managed-runtime verification succeeds', async () => {
  const options = runnerOptions();
  const result = await publishReleaseGraph(options);
  assert.deepEqual(result.published.map((entry) => entry.key), ['cbmExtractors', 'languageRuntime', 'nativeLinuxX64', 'nativeLinuxArm64', 'core', 'mcp', 'cli']);
  const cliRuntimeCalls = options.records.viewCalls.filter((call) => call.includes('@satori-code/cli') && call.startsWith('runtime:'));
  assert.equal(cliRuntimeCalls.length, 1);
});

test('publish command failure reports uncertain registry state and prior verification', async () => {
  const recordedCalls = [];
  const options = runnerOptions({
    publishImpl: (packageName) => {
      recordedCalls.push(packageName);
      if (packageName === '@satori-code/mcp') {
        throw new Error('EPUBLISHCONFLICT');
      }
    },
  });
  await assert.rejects(
    publishReleaseGraph(options),
    /The publish command for @satori-code\/mcp@6\.8\.0 failed\.[\s\S]*registry state of @satori-code\/mcp@6\.8\.0 may be unknown[\s\S]*Query the exact version before retrying[\s\S]*Registry-verified packages:[\s\S]*@satori-code\/core@3\.6\.0/,
  );
  assert.deepEqual(recordedCalls, ['@satori-code/cbm-extractors', '@satori-code/language-runtime', '@satori-code/native-linux-x64', '@satori-code/native-linux-arm64', '@satori-code/core', '@satori-code/mcp']);
});

test('registry visibility retries are bounded', async () => {
  const recordedVersionCalls = [];
  const options = runnerOptions({
    viewVersionImpl: (packageName, version) => {
      recordedVersionCalls.push(`${packageName}@${version}`);
      throw { status: 1, stderr: 'npm error code E404\nversion not found' };
    },
  });
  await assert.rejects(publishReleaseGraph(options), /not visible on the registry after waiting up to 15 minutes/);
  assert.deepEqual(recordedVersionCalls, Array.from({ length: 181 }, () => '@satori-code/cbm-extractors@0.1.0'));
  assert.equal(options.records.sleepCalls.length, 180);
});

test('registry visibility may arrive after the legacy one-minute window', async () => {
  let coreVersionCalls = 0;
  const logs = [];
  const options = runnerOptions({
    log: (line) => logs.push(line),
    viewVersionImpl: (packageName, version) => {
      if (packageName === NAMES.core) {
        coreVersionCalls += 1;
        if (coreVersionCalls <= 13) {
          throw { status: 1, stderr: 'npm error code E404\nversion not found' };
        }
      }
      return version;
    },
  });
  const result = await publishReleaseGraph(options);
  assert.deepEqual(result.published.map((entry) => entry.key), ['cbmExtractors', 'languageRuntime', 'nativeLinuxX64', 'nativeLinuxArm64', 'core', 'mcp', 'cli']);
  assert.equal(coreVersionCalls, 14);
  assert.equal(options.records.sleepCalls.length, 13);
  assert.ok(logs.some((line) => line.includes('Waiting for npm registry processing')));
});

test('publish itself is never automatically retried', async () => {
  let mcpAttempts = 0;
  const options = runnerOptions({
    publishImpl: (packageName) => {
      if (packageName === '@satori-code/mcp') {
        mcpAttempts += 1;
        throw new Error('EPUBLISHCONFLICT');
      }
    },
  });
  await assert.rejects(publishReleaseGraph(options), /The publish command for @satori-code\/mcp@6\.8\.0 failed/);
  assert.equal(mcpAttempts, 1);
});

test('GitHub releases defer authentication to npm publish without starting a web login', () => {
  const env = {
    GITHUB_ACTIONS: 'true', GITHUB_REF_TYPE: 'tag',
    ACTIONS_ID_TOKEN_REQUEST_URL: 'https://example.invalid/oidc',
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'test-request-token',
  };
  const commands = [];
  const options = { env, log: () => {}, execFileSyncImpl: (_, args) => commands.push(args[0]) };
  ensureNpmAuthenticated(options);
  assert.deepEqual(commands, []);
  ensureNpmAuthenticated({ ...options, env: { ...env, GITHUB_REF_TYPE: 'branch', GITHUB_EVENT_NAME: 'workflow_dispatch' } });
  assert.deepEqual(commands, []);
  for (const key of ['ACTIONS_ID_TOKEN_REQUEST_URL', 'ACTIONS_ID_TOKEN_REQUEST_TOKEN']) {
    assert.throws(() => ensureNpmAuthenticated({ ...options, env: { ...env, [key]: '' } }), /id-token: write/);
  }
  assert.deepEqual(commands, []);
});

test('a local release still verifies the npm account and opens web login when expired', () => {
  const commands = [];
  const username = ensureNpmAuthenticated({
    env: {}, log: () => {},
    execFileSyncImpl: (_, args) => {
      commands.push(args[0]);
      if (commands.length === 1) throw Object.assign(new Error('expired'), { status: 1, stderr: 'npm error code E401' });
      return 'maintainer\n';
    },
  });
  assert.equal(username, 'maintainer');
  assert.deepEqual(commands, ['whoami', 'login', 'whoami']);
});

test('default publish uses the exact verified tarballs in graph order', async () => {
  const calls = [];
  const execFileSyncImpl = (command, args, callOptions) => {
    calls.push({ command, args, callOptions });
    if (command === 'npm' && args[0] === 'view') {
      if (args.includes('optionalDependencies')) {
        return JSON.stringify({ '@satori-code/native-linux-x64': VERSIONS.nativeLinuxX64, '@satori-code/native-linux-arm64': VERSIONS.nativeLinuxArm64 });
      }
      if (args.includes('dependencies')) {
        if (args[1].startsWith('@satori-code/core@')) {
          return JSON.stringify({ '@satori-code/cbm-extractors': VERSIONS.cbmExtractors, '@satori-code/language-runtime': VERSIONS.languageRuntime, '@satori-code/native-linux-x64': VERSIONS.nativeLinuxX64, '@satori-code/native-linux-arm64': VERSIONS.nativeLinuxArm64 });
        }
        return JSON.stringify({ '@satori-code/core': VERSIONS.core });
      }
      if (args.includes('satoriManagedRuntime')) {
        return JSON.stringify({ core: VERSIONS.core, mcp: VERSIONS.mcp, cbmExtractors: VERSIONS.cbmExtractors, languageRuntime: VERSIONS.languageRuntime, nativeLinuxX64: VERSIONS.nativeLinuxX64, nativeLinuxArm64: VERSIONS.nativeLinuxArm64 });
      }
      return JSON.stringify(args[1].slice(args[1].lastIndexOf('@') + 1));
    }
    return '';
  };
  let fixture = null;
  const options = runnerOptions({
    useDefaultExecImpls: true,
    execFileSyncImpl,
    versionsCheckImpl: () => execFileSyncImpl('pnpm', ['run', 'versions:check'], {}),
    buildImpl: () => execFileSyncImpl('pnpm', ['run', 'build'], {}),
    smokeMcpImpl: () => execFileSyncImpl('pnpm', ['-C', 'packages/mcp', 'release:smoke'], {}),
    smokeCliImpl: () => execFileSyncImpl('pnpm', ['-C', 'packages/cli', 'release:smoke'], {}),
    checkGraphImpl: (cwd, tempRoot) => {
      fixture = verifiedTarballFixture(undefined, tempRoot);
      return fixture.report;
    },
  });
  const result = await publishReleaseGraph(options);
  assert.equal(result.published.length, 7);
  const { tarballs } = fixture;
  const expectedEnv = createNpmChildEnvironment(process.env);
  const publishCalls = calls.filter((call) => call.command === 'npm' && call.args[0] === 'publish');
  assert.equal(publishCalls.length, 7);
  assert.deepEqual(
    publishCalls.map((call) => call.args),
    [
      ['publish', tarballs.cbmExtractors, '--registry', 'https://registry.npmjs.org/', '--tag', 'latest', '--access', 'public'],
      ['publish', tarballs.languageRuntime, '--registry', 'https://registry.npmjs.org/', '--tag', 'latest', '--access', 'public'],
      ['publish', tarballs.nativeLinuxX64, '--registry', 'https://registry.npmjs.org/', '--tag', 'latest', '--access', 'public'],
      ['publish', tarballs.nativeLinuxArm64, '--registry', 'https://registry.npmjs.org/', '--tag', 'latest', '--access', 'public'],
      ['publish', tarballs.core, '--registry', 'https://registry.npmjs.org/', '--tag', 'latest', '--access', 'public'],
      ['publish', tarballs.mcp, '--registry', 'https://registry.npmjs.org/', '--tag', 'latest', '--access', 'public'],
      ['publish', tarballs.cli, '--registry', 'https://registry.npmjs.org/', '--tag', 'latest', '--access', 'public'],
    ]
  );
  for (const call of publishCalls) {
    assert.equal(call.callOptions.stdio, 'inherit');
    assert.deepEqual(call.callOptions.env, expectedEnv);
    assert.equal('encoding' in call.callOptions, false);
    assert.equal(call.callOptions.cwd, process.cwd());
  }
  const probeCalls = calls.filter((call) => call.command === 'npm' && call.args[0] === 'view');
  assert.equal(probeCalls.length, 11);
  for (const call of probeCalls) {
    assert.deepEqual(call.callOptions.stdio, REGISTRY_PROBE_STDIO);
    assert.deepEqual(call.callOptions.env, expectedEnv);
    assert.deepEqual(call.args.slice(-2), ['--registry', 'https://registry.npmjs.org/']);
  }
  const pnpmCalls = calls.filter((call) => call.command === 'pnpm');
  assert.equal(pnpmCalls.length, 4);
  for (const call of pnpmCalls) {
    assert.equal('env' in call.callOptions, false);
    assert.equal(call.args.includes('publish'), false);
    assert.equal(call.args.includes('pack'), false);
  }
});

test('EOTP failure reports no verified publication and runs no verification', async () => {
  const options = runnerOptions({
    publishImpl: () => {
      const error = new Error('Command failed: pnpm publish');
      error.status = 1;
      error.stderr = 'npm error code EOTP\nThis operation requires a one-time password.';
      throw error;
    },
  });
  await assert.rejects(
    publishReleaseGraph(options),
    /The publish command for @satori-code\/cbm-extractors@0\.1\.0 failed\.[\s\S]*registry state of @satori-code\/cbm-extractors@0\.1\.0 may be unknown[\s\S]*Query the exact version before retrying/,
  );
  assert.deepEqual(options.records.viewCalls, []);
  assert.deepEqual(options.records.sleepCalls, []);
});

test('EOTP failure on a later package retains prior registry verification', async () => {
  const publishAttempts = [];
  const options = runnerOptions({
    publishImpl: (packageName) => {
      publishAttempts.push(packageName);
      if (packageName === '@satori-code/mcp') {
        const error = new Error('Command failed: pnpm publish');
        error.status = 1;
        error.stderr = 'npm error code EOTP\nThis operation requires a one-time password.';
        throw error;
      }
    },
  });
  await assert.rejects(
    publishReleaseGraph(options),
    /The publish command for @satori-code\/mcp@6\.8\.0 failed\.[\s\S]*Publish commands that succeeded:\n- @satori-code\/cbm-extractors@0\.1\.0\n- @satori-code\/language-runtime@0\.2\.0\n- @satori-code\/native-linux-x64@0\.3\.0\n- @satori-code\/native-linux-arm64@0\.4\.0\n- @satori-code\/core@3\.6\.0\n/,
  );
  assert.deepEqual(publishAttempts, ['@satori-code/cbm-extractors', '@satori-code/language-runtime', '@satori-code/native-linux-x64', '@satori-code/native-linux-arm64', '@satori-code/core', '@satori-code/mcp']);
  const coreVerifications = options.records.viewCalls.filter(
    (call) => call.startsWith('version:') && call.includes('@satori-code/core')
  );
  assert.equal(coreVerifications.length, 1);
  assert.equal(options.records.viewCalls.filter((call) => call.includes('@satori-code/mcp')).length, 0);
});

test('build and release smokes run before graph validation', async () => {
  const order = [];
  const options = runnerOptions({
    versionsCheckImpl: () => order.push('versionsCheck'),
    buildImpl: () => order.push('build'),
    smokeMcpImpl: () => order.push('smokeMcp'),
    smokeCliImpl: () => order.push('smokeCli'),
    checkGraphImpl: (cwd, tempRoot) => {
      order.push('checkGraph');
      return retainedReport({ cbmExtractors: 'unpublished', languageRuntime: 'unpublished', nativeLinuxX64: 'unpublished', nativeLinuxArm64: 'unpublished', core: 'unpublished', mcp: 'unpublished', cli: 'unpublished' })(cwd, tempRoot);
    },
    publishImpl: () => order.push('publish'),
  });
  await publishReleaseGraph(options);
  const checkIndex = order.indexOf('checkGraph');
  assert.ok(order.indexOf('versionsCheck') < checkIndex);
  assert.ok(order.indexOf('build') < checkIndex);
  assert.ok(order.indexOf('smokeMcp') < checkIndex);
  assert.ok(order.indexOf('smokeCli') < checkIndex);
  assert.ok(order.indexOf('publish') > checkIndex);
});

test('graph validation sees the post-build state', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-publish-cwd-'));
  const builtMarker = path.join(cwd, 'built.marker');
  try {
    const options = runnerOptions({
      cwd,
      buildImpl: () => fs.writeFileSync(builtMarker, 'final artifacts'),
      checkGraphImpl: (cwd, tempRoot) => {
        if (!fs.existsSync(builtMarker)) {
          throw new Error('graph validated before build completed');
        }
        return retainedReport({ cbmExtractors: 'unpublished', languageRuntime: 'unpublished', nativeLinuxX64: 'unpublished', nativeLinuxArm64: 'unpublished', core: 'unpublished', mcp: 'unpublished', cli: 'unpublished' })(cwd, tempRoot);
      },
    });
    const result = await publishReleaseGraph(options);
    assert.equal(result.published.length, 7);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('dirty tree after build or smokes prevents every publish call', async () => {
  let statusCalls = 0;
  let graphChecked = false;
  const options = runnerOptions({
    gitStatusImpl: () => {
      statusCalls += 1;
      return statusCalls === 1 ? '' : ' M server.json';
    },
    checkGraphImpl: (cwd, tempRoot) => {
      graphChecked = true;
      return retainedReport({ cbmExtractors: 'unpublished', languageRuntime: 'unpublished', nativeLinuxX64: 'unpublished', nativeLinuxArm64: 'unpublished', core: 'unpublished', mcp: 'unpublished', cli: 'unpublished' })(cwd, tempRoot);
    },
  });
  await assert.rejects(
    publishReleaseGraph(options),
    /Working tree became dirty during release qualification/
  );
  assert.equal(statusCalls, 2);
  assert.equal(graphChecked, false);
  assert.deepEqual(options.records.publishCalls, []);
});

test('publisher verifies the complete release closure after publication', async () => {
  const options = runnerOptions();
  await publishReleaseGraph(options);
  assert.deepEqual(options.records.verifyReleaseCalls, [VERSIONS]);
});

test('verified tarballs exist during publishing and publisher-owned storage is cleaned after success', async () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-publish-parent-'));
  const seen = [];
  let createdRetainedDir = null;
  let receivedTempRoot = null;
  const options = runnerOptions({
    tempRoot: parent,
    checkGraphImpl: (cwd, tempRoot) => {
      receivedTempRoot = tempRoot;
      const fixture = verifiedTarballFixture(undefined, tempRoot);
      createdRetainedDir = fixture.tempDirectory;
      return fixture.report;
    },
    publishImpl: (packageName, version, tarballPath) => {
      seen.push({ packageName, exists: fs.existsSync(tarballPath) });
    },
  });
  const result = await publishReleaseGraph(options);
  assert.equal(result.published.length, 7);
  assert.deepEqual(
    seen.map((entry) => entry.exists),
    [true, true, true, true, true, true, true]
  );
  assert.equal(fs.existsSync(receivedTempRoot), false);
  assert.equal(fs.existsSync(createdRetainedDir), false);
  assert.deepEqual(fs.readdirSync(parent), []);
  fs.rmSync(parent, { recursive: true, force: true });
});

test('publisher-owned storage is cleaned after a publish failure', async () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-publish-parent-'));
  let receivedTempRoot = null;
  let createdRetainedDir = null;
  const options = runnerOptions({
    tempRoot: parent,
    checkGraphImpl: (cwd, tempRoot) => {
      receivedTempRoot = tempRoot;
      const fixture = verifiedTarballFixture(undefined, tempRoot);
      createdRetainedDir = fixture.tempDirectory;
      return fixture.report;
    },
    publishImpl: (packageName) => {
      if (packageName === '@satori-code/mcp') {
        throw new Error('EPUBLISHCONFLICT');
      }
    },
  });
  await assert.rejects(publishReleaseGraph(options), /may be unknown/);
  assert.equal(fs.existsSync(receivedTempRoot), false);
  assert.equal(fs.existsSync(createdRetainedDir), false);
  assert.deepEqual(fs.readdirSync(parent), []);
  fs.rmSync(parent, { recursive: true, force: true });
});

test('a successful publish with failed registry verification is reported without retrying', async () => {
  const options = runnerOptions({
    viewDependenciesImpl: (packageName) => {
      if (packageName === NAMES.mcp) {
        return { '@satori-code/core': '3.5.0' };
      }
      if (packageName === NAMES.core) return { '@satori-code/cbm-extractors': VERSIONS.cbmExtractors, '@satori-code/language-runtime': VERSIONS.languageRuntime, '@satori-code/native-linux-x64': VERSIONS.nativeLinuxX64, '@satori-code/native-linux-arm64': VERSIONS.nativeLinuxArm64 };
      return {};
    },
  });
  await assert.rejects(
    publishReleaseGraph(options),
    /The publish command succeeded for @satori-code\/mcp@6\.8\.0,[\s\S]*registry verification failed[\s\S]*Publish commands that succeeded:[\s\S]*@satori-code\/core@3\.6\.0[\s\S]*@satori-code\/mcp@6\.8\.0[\s\S]*Registry-verified packages:[\s\S]*@satori-code\/core@3\.6\.0/,
  );
  assert.deepEqual(options.records.publishCalls, [NAMES.cbmExtractors, NAMES.languageRuntime, NAMES.nativeLinuxX64, NAMES.nativeLinuxArm64, NAMES.core, NAMES.mcp]);
  assert.equal(options.records.viewCalls.filter((call) => call.startsWith('version:') && call.includes(NAMES.cli)).length, 0);
});

test('dependency metadata that appears after the version is polled until it matches', async () => {
  let dependencyCalls = 0;
  const options = runnerOptions({
    viewDependenciesImpl: (packageName) => {
      if (packageName === NAMES.mcp) {
        dependencyCalls += 1;
        return dependencyCalls < 3 ? {} : { '@satori-code/core': VERSIONS.core };
      }
      if (packageName === NAMES.core) return { '@satori-code/cbm-extractors': VERSIONS.cbmExtractors, '@satori-code/language-runtime': VERSIONS.languageRuntime, '@satori-code/native-linux-x64': VERSIONS.nativeLinuxX64, '@satori-code/native-linux-arm64': VERSIONS.nativeLinuxArm64 };
      return {};
    },
  });
  const result = await publishReleaseGraph(options);
  assert.deepEqual(result.published.map((entry) => entry.key), ['cbmExtractors', 'languageRuntime', 'nativeLinuxX64', 'nativeLinuxArm64', 'core', 'mcp', 'cli']);
  assert.equal(dependencyCalls, 3);
  assert.equal(options.records.sleepCalls.length, 2);
});

test('incorrect dependency pins remain bounded and fail after all verification attempts', async () => {
  let dependencyCalls = 0;
  const options = runnerOptions({
    viewDependenciesImpl: (packageName) => {
      if (packageName === NAMES.mcp) {
        dependencyCalls += 1;
        return { '@satori-code/core': '3.5.0' };
      }
      if (packageName === NAMES.core) return { '@satori-code/cbm-extractors': VERSIONS.cbmExtractors, '@satori-code/language-runtime': VERSIONS.languageRuntime, '@satori-code/native-linux-x64': VERSIONS.nativeLinuxX64, '@satori-code/native-linux-arm64': VERSIONS.nativeLinuxArm64 };
      return {};
    },
  });
  await assert.rejects(publishReleaseGraph(options), /expected 3\.6\.0/);
  assert.equal(dependencyCalls, 181);
  assert.equal(options.records.sleepCalls.length, 180);
  assert.deepEqual(options.records.publishCalls, [NAMES.cbmExtractors, NAMES.languageRuntime, NAMES.nativeLinuxX64, NAMES.nativeLinuxArm64, NAMES.core, NAMES.mcp]);
});

test('a malformed report is rejected and its foreign temp path is never deleted', async () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-publish-parent-'));
  const fixture = verifiedTarballFixture(undefined, parent);
  const options = runnerOptions({
    tempRoot: parent,
    checkGraphImpl: () => ({ valid: true, tempDirectory: fixture.tempDirectory, packages: null }),
  });
  await assert.rejects(publishReleaseGraph(options), /packages are missing/);
  assert.equal(fs.existsSync(fixture.tempDirectory), true);
  assert.deepEqual(fs.readdirSync(parent), [path.basename(fixture.tempDirectory)]);
  assert.deepEqual(options.records.publishCalls, []);
  fs.rmSync(parent, { recursive: true, force: true });
});

test('a malformed report cannot delete unrelated paths', async () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-publish-parent-'));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-publish-cwd-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-publish-home-'));
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-publish-repo-'));
  fs.writeFileSync(path.join(cwd, 'marker'), 'keep');
  fs.writeFileSync(path.join(home, 'marker'), 'keep');
  fs.writeFileSync(path.join(repoRoot, 'marker'), 'keep');
  const fixture = verifiedTarballFixture(undefined, parent);
  const options = runnerOptions({
    tempRoot: parent,
    cwd,
    checkGraphImpl: () => ({
      valid: true,
      tempDirectory: fixture.tempDirectory,
      packages: null,
      tarballs: { core: path.join(home, 'core.tgz') },
    }),
  });
  await assert.rejects(publishReleaseGraph(options), /packages are missing/);
  for (const dir of [cwd, home, repoRoot, fixture.tempDirectory]) {
    assert.equal(fs.existsSync(dir), true, `${dir} must not be removed`);
  }
  assert.deepEqual(fs.readdirSync(parent), [path.basename(fixture.tempDirectory)]);
  for (const dir of [cwd, home, repoRoot, parent]) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the real checker receives the publisher root and its retained child is deleted on success and failure', async () => {
  for (const outcome of ['success', 'failure']) {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-publish-parent-'));
    let receivedTempRoot = null;
    let createdRetainedDir = null;
    const options = runnerOptions({
      tempRoot: parent,
      checkGraphImpl: (cwd, tempRoot) => {
        receivedTempRoot = tempRoot;
        createdRetainedDir = fs.mkdtempSync(path.join(tempRoot, 'satori-release-check-'));
        const tarballs = {
          cbmExtractors: path.join(createdRetainedDir, 'satori-code-cbm-extractors-0.1.0.tgz'),
          languageRuntime: path.join(createdRetainedDir, 'satori-code-language-runtime-0.2.0.tgz'),
          nativeLinuxX64: path.join(createdRetainedDir, 'satori-code-native-linux-x64-0.3.0.tgz'),
          nativeLinuxArm64: path.join(createdRetainedDir, 'satori-code-native-linux-arm64-0.4.0.tgz'),
          core: path.join(createdRetainedDir, 'satori-code-core-3.6.0.tgz'),
          mcp: path.join(createdRetainedDir, 'satori-code-mcp-6.8.0.tgz'),
          cli: path.join(createdRetainedDir, 'satori-code-cli-1.9.0.tgz'),
        };
        for (const file of Object.values(tarballs)) {
          fs.writeFileSync(file, 'verified tarball');
        }
        return fakeReport(
          { cbmExtractors: 'unpublished', languageRuntime: 'unpublished', nativeLinuxX64: 'unpublished', nativeLinuxArm64: 'unpublished', core: 'unpublished', mcp: 'unpublished', cli: 'unpublished' },
          { tarballs, tempDirectory: createdRetainedDir },
        );
      },
      publishImpl: (packageName) => {
        if (outcome === 'failure' && packageName === NAMES.mcp) {
          throw new Error('EPUBLISHCONFLICT');
        }
      },
    });
    if (outcome === 'success') {
      await publishReleaseGraph(options);
    } else {
      await assert.rejects(publishReleaseGraph(options), /may be unknown/);
    }
    assert.ok(receivedTempRoot, 'checker must receive the publisher-created root');
    assert.ok(createdRetainedDir && createdRetainedDir.startsWith(receivedTempRoot));
    assert.equal(fs.existsSync(receivedTempRoot), false, `${outcome}: publisher root must be removed`);
    assert.equal(fs.existsSync(createdRetainedDir), false, `${outcome}: retained child must be removed`);
    assert.deepEqual(fs.readdirSync(parent), []);
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('a report pointing at a foreign retained directory is rejected without publishing', async () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-publish-parent-'));
  const foreign = verifiedTarballFixture(undefined, parent);
  let receivedTempRoot = null;
  const options = runnerOptions({
    tempRoot: parent,
    checkGraphImpl: (cwd, tempRoot) => {
      receivedTempRoot = tempRoot;
      return foreign.report;
    },
    publishImpl: () => {},
  });
  await assert.rejects(publishReleaseGraph(options), /outside the publisher-owned root/);
  assert.deepEqual(options.records.publishCalls, []);
  assert.equal(fs.existsSync(foreign.tempDirectory), true, 'foreign directory must not be deleted');
  fs.rmSync(parent, { recursive: true, force: true });
});

test('a foreign tarball with the expected filename is rejected without publishing', async () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-publish-parent-'));
  const foreignDir = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-foreign-tarball-'));
  const foreignTarball = path.join(foreignDir, 'satori-code-core-3.6.0.tgz');
  fs.writeFileSync(foreignTarball, 'foreign');
  let receivedTempRoot = null;
  const options = runnerOptions({
    tempRoot: parent,
    checkGraphImpl: (cwd, tempRoot) => {
      receivedTempRoot = tempRoot;
      const tempDirectory = fs.mkdtempSync(path.join(tempRoot, 'satori-release-check-'));
      const tarballs = {
        cbmExtractors: path.join(tempDirectory, 'satori-code-cbm-extractors-0.1.0.tgz'),
      languageRuntime: path.join(tempDirectory, 'satori-code-language-runtime-0.2.0.tgz'),
      nativeLinuxX64: path.join(tempDirectory, 'satori-code-native-linux-x64-0.3.0.tgz'),
      nativeLinuxArm64: path.join(tempDirectory, 'satori-code-native-linux-arm64-0.4.0.tgz'),
        core: foreignTarball,
        mcp: path.join(tempDirectory, 'satori-code-mcp-6.8.0.tgz'),
        cli: path.join(tempDirectory, 'satori-code-cli-1.9.0.tgz'),
      };
      for (const [key, file] of Object.entries(tarballs)) {
        if (key !== 'core') {
          fs.writeFileSync(file, 'verified tarball');
        }
      }
      return fakeReport(
        { cbmExtractors: 'unpublished', languageRuntime: 'unpublished', nativeLinuxX64: 'unpublished', nativeLinuxArm64: 'unpublished', core: 'unpublished', mcp: 'unpublished', cli: 'unpublished' },
        { tarballs, tempDirectory },
      );
    },
    publishImpl: () => {},
  });
  await assert.rejects(publishReleaseGraph(options), /outside the retained verification directory/);
  assert.deepEqual(options.records.publishCalls, []);
  assert.equal(fs.existsSync(foreignTarball), true, 'foreign tarball must not be deleted');
  fs.rmSync(parent, { recursive: true, force: true });
  fs.rmSync(foreignDir, { recursive: true, force: true });
});

test('a report with an unknown status publishes nothing', async () => {
  const options = runnerOptions({
    checkGraphImpl: () => ({
      valid: true,
      packages: {
        cbmExtractors: { key: 'cbmExtractors', name: NAMES.cbmExtractors, localVersion: VERSIONS.cbmExtractors, status: 'unpublished' },
        languageRuntime: { key: 'languageRuntime', name: NAMES.languageRuntime, localVersion: VERSIONS.languageRuntime, status: 'unpublished' },
        nativeLinuxX64: { key: 'nativeLinuxX64', name: NAMES.nativeLinuxX64, localVersion: VERSIONS.nativeLinuxX64, status: 'unpublished' },
        nativeLinuxArm64: { key: 'nativeLinuxArm64', name: NAMES.nativeLinuxArm64, localVersion: VERSIONS.nativeLinuxArm64, status: 'unpublished' },
        core: { key: 'core', name: NAMES.core, localVersion: VERSIONS.core, status: 'unpublished' },
        mcp: { key: 'mcp', name: NAMES.mcp, localVersion: VERSIONS.mcp, status: 'unknown' },
        cli: { key: 'cli', name: NAMES.cli, localVersion: VERSIONS.cli, status: 'unpublished' },
      },
    }),
  });
  await assert.rejects(publishReleaseGraph(options), /known status/);
  assert.deepEqual(options.records.publishCalls, []);
});

test('a report with a wrong package key publishes nothing', async () => {
  const options = runnerOptions({
    checkGraphImpl: () => ({
      valid: true,
      packages: {
        cbmExtractors: { key: 'cbmExtractors', name: NAMES.cbmExtractors, localVersion: VERSIONS.cbmExtractors, status: 'unpublished' },
        languageRuntime: { key: 'languageRuntime', name: NAMES.languageRuntime, localVersion: VERSIONS.languageRuntime, status: 'unpublished' },
        nativeLinuxX64: { key: 'nativeLinuxX64', name: NAMES.nativeLinuxX64, localVersion: VERSIONS.nativeLinuxX64, status: 'unpublished' },
        nativeLinuxArm64: { key: 'nativeLinuxArm64', name: NAMES.nativeLinuxArm64, localVersion: VERSIONS.nativeLinuxArm64, status: 'unpublished' },
        core: { key: 'core', name: NAMES.core, localVersion: VERSIONS.core, status: 'unpublished' },
        mcp: { key: 'mcp', name: NAMES.mcp, localVersion: VERSIONS.mcp, status: 'unpublished' },
        cli: { key: 'not-cli', name: NAMES.cli, localVersion: VERSIONS.cli, status: 'unpublished' },
      },
    }),
  });
  await assert.rejects(publishReleaseGraph(options), /must carry its key/);
  assert.deepEqual(options.records.publishCalls, []);
});

test('a report with a wrong package name publishes nothing', async () => {
  const options = runnerOptions({
    checkGraphImpl: () => ({
      valid: true,
      packages: {
        cbmExtractors: { key: 'cbmExtractors', name: NAMES.cbmExtractors, localVersion: VERSIONS.cbmExtractors, status: 'unpublished' },
        languageRuntime: { key: 'languageRuntime', name: NAMES.languageRuntime, localVersion: VERSIONS.languageRuntime, status: 'unpublished' },
        nativeLinuxX64: { key: 'nativeLinuxX64', name: NAMES.nativeLinuxX64, localVersion: VERSIONS.nativeLinuxX64, status: 'unpublished' },
        nativeLinuxArm64: { key: 'nativeLinuxArm64', name: NAMES.nativeLinuxArm64, localVersion: VERSIONS.nativeLinuxArm64, status: 'unpublished' },
        core: { key: 'core', name: 'wrong-core', localVersion: VERSIONS.core, status: 'unpublished' },
        mcp: { key: 'mcp', name: NAMES.mcp, localVersion: VERSIONS.mcp, status: 'unpublished' },
        cli: { key: 'cli', name: NAMES.cli, localVersion: VERSIONS.cli, status: 'unpublished' },
      },
    }),
  });
  await assert.rejects(publishReleaseGraph(options), /must carry its key/);
  assert.deepEqual(options.records.publishCalls, []);
});

test('a truthy non-boolean valid flag publishes nothing', async () => {
  const options = runnerOptions({
    checkGraphImpl: () => ({
      valid: 'yes',
      packages: {
        cbmExtractors: { key: 'cbmExtractors', name: NAMES.cbmExtractors, localVersion: VERSIONS.cbmExtractors, status: 'unpublished' },
        languageRuntime: { key: 'languageRuntime', name: NAMES.languageRuntime, localVersion: VERSIONS.languageRuntime, status: 'unpublished' },
        nativeLinuxX64: { key: 'nativeLinuxX64', name: NAMES.nativeLinuxX64, localVersion: VERSIONS.nativeLinuxX64, status: 'unpublished' },
        nativeLinuxArm64: { key: 'nativeLinuxArm64', name: NAMES.nativeLinuxArm64, localVersion: VERSIONS.nativeLinuxArm64, status: 'unpublished' },
        core: { key: 'core', name: NAMES.core, localVersion: VERSIONS.core, status: 'unpublished' },
        mcp: { key: 'mcp', name: NAMES.mcp, localVersion: VERSIONS.mcp, status: 'unpublished' },
        cli: { key: 'cli', name: NAMES.cli, localVersion: VERSIONS.cli, status: 'unpublished' },
      },
    }),
  });
  await assert.rejects(publishReleaseGraph(options), /valid must be exactly true/);
  assert.deepEqual(options.records.publishCalls, []);
});

test('transient version-lookup failures retry within the bounded window', async () => {
  let coreVersionCalls = 0;
  const options = runnerOptions({
    viewVersionImpl: (packageName, version) => {
      if (packageName === NAMES.core) {
        coreVersionCalls += 1;
        if (coreVersionCalls < 4) {
          throw { status: 1, stderr: 'npm error code ETIMEDOUT\nrequest timed out' };
        }
      }
      return version;
    },
  });
  const result = await publishReleaseGraph(options);
  assert.deepEqual(result.published.map((entry) => entry.key), ['cbmExtractors', 'languageRuntime', 'nativeLinuxX64', 'nativeLinuxArm64', 'core', 'mcp', 'cli']);
  assert.equal(coreVersionCalls, 4);
  assert.equal(options.records.sleepCalls.length, 3);
});

test('HTTP 5xx and ECONNRESET during verification are transient', async () => {
  let versionCalls = 0;
  const options = runnerOptions({
    viewVersionImpl: (packageName, version) => {
      versionCalls += 1;
      if (packageName === NAMES.cbmExtractors && versionCalls === 1) {
        throw { status: 1, stderr: 'npm error HTTP 503 Service Unavailable' };
      }
      if (packageName === NAMES.core && versionCalls === 3) {
        throw { status: 1, stderr: 'npm error code ECONNRESET\nsocket closed' };
      }
      return version;
    },
  });
  const result = await publishReleaseGraph(options);
  assert.deepEqual(result.published.map((entry) => entry.key), ['cbmExtractors', 'languageRuntime', 'nativeLinuxX64', 'nativeLinuxArm64', 'core', 'mcp', 'cli']);
});

test('authentication failures during verification fail immediately', async () => {
  let versionCalls = 0;
  const options = runnerOptions({
    viewVersionImpl: (packageName, version) => {
      versionCalls += 1;
      throw { status: 1, stderr: 'npm error code E401\nUnauthorized' };
    },
  });
  await assert.rejects(publishReleaseGraph(options), /authentication failed while verifying/);
  assert.equal(versionCalls, 1);
  assert.equal(options.records.sleepCalls.length, 0);
});

test('authentication failures during dependency verification fail immediately', async () => {
  let dependencyCalls = 0;
  const options = runnerOptions({
    viewDependenciesImpl: (packageName) => {
      if (packageName === NAMES.mcp) {
        dependencyCalls += 1;
        throw { status: 1, stderr: 'npm error code E403\nForbidden' };
      }
      if (packageName === NAMES.core) return { '@satori-code/cbm-extractors': VERSIONS.cbmExtractors, '@satori-code/language-runtime': VERSIONS.languageRuntime, '@satori-code/native-linux-x64': VERSIONS.nativeLinuxX64, '@satori-code/native-linux-arm64': VERSIONS.nativeLinuxArm64 };
      return {};
    },
  });
  await assert.rejects(publishReleaseGraph(options), /authentication failed while verifying/);
  assert.equal(dependencyCalls, 1);
});

test('publisher rejects a verified tarball outside the retained verification directory', async () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-publish-parent-'));
  const outsideRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-outside-tarball-'));
  const outsideTarball = path.join(outsideRoot, 'satori-code-core-3.6.0.tgz');
  fs.writeFileSync(outsideTarball, 'outside');
  const calls = [];
  const options = runnerOptions({
    tempRoot: parent,
    useDefaultExecImpls: true,
    execFileSyncImpl: (command, args) => {
      calls.push({ command, args });
      return '';
    },
    checkGraphImpl: (cwd, tempRoot) => {
      const fixture = verifiedTarballFixture(
        { cbmExtractors: 'unpublished', languageRuntime: 'unpublished', nativeLinuxX64: 'unpublished', nativeLinuxArm64: 'unpublished', core: 'unpublished', mcp: 'published-identical', cli: 'published-identical' },
        tempRoot,
      );
      return fakeReport(
        { cbmExtractors: 'unpublished', languageRuntime: 'unpublished', nativeLinuxX64: 'unpublished', nativeLinuxArm64: 'unpublished', core: 'unpublished', mcp: 'published-identical', cli: 'published-identical' },
        { tarballs: { ...fixture.tarballs, core: outsideTarball }, tempDirectory: fixture.tempDirectory },
      );
    },
  });
  await assert.rejects(publishReleaseGraph(options), /outside the retained verification directory/);
  assert.equal(calls.some((call) => call.command === 'npm' && call.args[0] === 'publish'), false);
  assert.equal(fs.existsSync(outsideTarball), true);
  assert.deepEqual(fs.readdirSync(parent), []);
  fs.rmSync(parent, { recursive: true, force: true });
  fs.rmSync(outsideRoot, { recursive: true, force: true });
});

test('publisher rejects a symlink tarball before publishing', async () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-publish-parent-'));
  const calls = [];
  let createdRetainedDir = null;
  const options = runnerOptions({
    tempRoot: parent,
    useDefaultExecImpls: true,
    execFileSyncImpl: (command, args) => {
      calls.push({ command, args });
      return '';
    },
    checkGraphImpl: (cwd, tempRoot) => {
      const fixture = verifiedTarballFixture(undefined, tempRoot);
      createdRetainedDir = fixture.tempDirectory;
      const outsideTarball = path.join(fixture.tempDirectory, 'real-core.tgz');
      fs.writeFileSync(outsideTarball, 'outside');
      fs.rmSync(fixture.tarballs.core);
      fs.symlinkSync(outsideTarball, fixture.tarballs.core);
      return fixture.report;
    },
  });
  await assert.rejects(publishReleaseGraph(options), /symbolic link/);
  assert.equal(calls.some((call) => call.command === 'npm' && call.args[0] === 'publish'), false);
  assert.equal(fs.existsSync(createdRetainedDir), false);
  assert.deepEqual(fs.readdirSync(parent), []);
  fs.rmSync(parent, { recursive: true, force: true });
});

test('published-identical graph cleans publisher-owned verification storage', async () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-publish-parent-'));
  const fixture = verifiedTarballFixture({ cbmExtractors: 'published-identical', languageRuntime: 'published-identical', nativeLinuxX64: 'published-identical', nativeLinuxArm64: 'published-identical', core: 'published-identical', mcp: 'published-identical', cli: 'published-identical' }, parent);
  const options = runnerOptions({ tempRoot: parent, checkGraphImpl: () => fixture.report });
  const result = await publishReleaseGraph(options);
  assert.deepEqual(result.published, []);
  assert.deepEqual(fs.readdirSync(parent), [path.basename(fixture.tempDirectory)]);
  fs.rmSync(parent, { recursive: true, force: true });
});

test('already-published local versions skip qualification and only verify the registry', async () => {
  let qualified = false;
  const options = runnerOptions({
    qualifyImpl: async () => {
      qualified = true;
      throw new Error('qualification must not run');
    },
  });
  options.alreadyPublishedImpl = () => ({ cbmExtractors: '1.0.0', languageRuntime: '1.0.0', nativeLinuxX64: '1.0.0', nativeLinuxArm64: '1.0.0', core: '1.0.0', mcp: '1.0.0', cli: '1.0.0' });
  const result = await publishReleaseGraph(options);
  assert.equal(qualified, false);
  assert.deepEqual(options.records.publishCalls, []);
  assert.deepEqual(options.records.verifyReleaseCalls, [{ cbmExtractors: '1.0.0', languageRuntime: '1.0.0', nativeLinuxX64: '1.0.0', nativeLinuxArm64: '1.0.0', core: '1.0.0', mcp: '1.0.0', cli: '1.0.0' }]);
  assert.deepEqual(result.skipped, ['cbmExtractors', 'languageRuntime', 'nativeLinuxX64', 'nativeLinuxArm64', 'core', 'mcp', 'cli']);
});
