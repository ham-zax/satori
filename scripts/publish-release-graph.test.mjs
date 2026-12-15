import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  CANONICAL_MASTER_FETCH_ARGS,
  CANONICAL_RELEASE_REF,
  CANONICAL_RELEASE_REPOSITORY,
  ensureNpmAuthenticated,
  publishReleaseGraph,
} from './publish-release-graph.mjs';
import { createNpmChildEnvironment, REGISTRY_PROBE_STDIO } from './npm-child-process.mjs';
import { RELEASE_EDGES, RELEASE_ORDER, RELEASE_PACKAGES } from './release-graph.mjs';
import { createProductionReleaseRegistryHttpClient } from './release-registry.mjs';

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

const GITHUB_ACTIONS_ENV_KEYS = [
  'GITHUB_ACTIONS',
  'GITHUB_WORKFLOW',
  'GITHUB_EVENT_NAME',
  'GITHUB_REF',
  'GITHUB_REF_TYPE',
  'GITHUB_JOB',
  'GITHUB_SHA',
  'ACTIONS_ID_TOKEN_REQUEST_URL',
  'ACTIONS_ID_TOKEN_REQUEST_TOKEN',
  'SATORI_TRUSTED_FANOUT_DIGEST',
];

function isolateLocalProcessEnv(t) {
  const saved = new Map();
  for (const key of GITHUB_ACTIONS_ENV_KEYS) {
    if (Object.hasOwn(process.env, key)) saved.set(key, process.env[key]);
    delete process.env[key];
  }
  t.after(() => {
    for (const key of GITHUB_ACTIONS_ENV_KEYS) {
      if (saved.has(key)) process.env[key] = saved.get(key);
      else delete process.env[key];
    }
  });
}

test('default publish uses the exact verified tarballs in graph order', async (t) => {
  isolateLocalProcessEnv(t);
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

test('publisher rejects a verified tarball outside the retained verification directory', async (t) => {
  isolateLocalProcessEnv(t);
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

test('publisher rejects a symlink tarball before publishing', async (t) => {
  isolateLocalProcessEnv(t);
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

function httpGraphVersions() {
  return Object.fromEntries(RELEASE_ORDER.map((key, index) => [key, `2.0.${index}`]));
}

function httpTarballIntegrity(content) {
  return `sha512-${crypto.createHash('sha512').update(content).digest('base64')}`;
}

function httpSectionsFor(key, versions) {
  const sections = {};
  for (const edge of RELEASE_EDGES.filter((candidate) => candidate.from === key)) {
    sections[edge.section] ??= {};
    sections[edge.section][edge.field] = versions[edge.to];
  }
  return sections;
}

function httpPublishFixture({ lookupVersion, lookupDistTag, viewVersionImpl, registryClient, omitFinalVerify = false, versions: versionsOverride } = {}) {
  const versions = versionsOverride ?? httpGraphVersions();
  const contents = Object.fromEntries(RELEASE_ORDER.map((key) => [key, `tarball-bytes-${key}`]));
  const integrities = Object.fromEntries(RELEASE_ORDER.map((key) => [key, httpTarballIntegrity(contents[key])]));
  const keyByName = (name) => RELEASE_ORDER.find((key) => RELEASE_PACKAGES[key].name === name);
  const publishCalls = [];
  const sleepCalls = [];
  const logs = [];
  const httpClient = {
    lookupVersion: lookupVersion ?? (async ({ packageName, version }) => {
      const key = keyByName(packageName);
      return {
        packageName,
        version,
        integrity: integrities[key],
        sections: httpSectionsFor(key, versions),
        diagnostics: { status: 200, durationMs: 3, attempts: 1, cache: { cfCacheStatus: 'HIT' } },
      };
    }),
    lookupDistTag: lookupDistTag ?? (async ({ packageName }) => ({
      packageName,
      tag: 'latest',
      version: versions[keyByName(packageName)],
      diagnostics: { status: 200, durationMs: 2, attempts: 1, cache: {} },
    })),
  };
  const options = {
    log: (line) => logs.push(line),
    gitStatusImpl: () => '',
    branchImpl: () => 'master',
    fetchCanonicalMasterImpl: () => {},
    headImpl: () => 'head',
    canonicalMasterImpl: () => 'head',
    qualifyImpl: async (tempRoot) => {
      const tempDirectory = fs.mkdtempSync(path.join(tempRoot, 'satori-release-check-'));
      const tarballs = {};
      for (const key of RELEASE_ORDER) {
        const name = RELEASE_PACKAGES[key].name;
        const file = path.join(tempDirectory, `${name.replace(/^@/, '').replace('/', '-')}-${versions[key]}.tgz`);
        fs.writeFileSync(file, contents[key]);
        tarballs[key] = file;
      }
      return {
        valid: true,
        tempDirectory,
        tarballs,
        packages: Object.fromEntries(RELEASE_ORDER.map((key) => [key, {
          key,
          name: RELEASE_PACKAGES[key].name,
          localVersion: versions[key],
          status: 'unpublished',
        }])),
      };
    },
    publishImpl: (packageName) => { publishCalls.push(packageName); },
    viewVersionImpl: viewVersionImpl ?? ((packageName, version) => version),
    viewDependenciesImpl: (packageName, _version, section) => httpSectionsFor(keyByName(packageName), versions)[section] ?? {},
    viewManagedRuntimeImpl: (packageName) => httpSectionsFor(keyByName(packageName), versions).satoriManagedRuntime ?? {},
    sleepImpl: async (ms) => { sleepCalls.push(ms); },
    httpClient,
    ...(registryClient ? { registryClient } : {}),
    ...(omitFinalVerify ? {} : { verifyReleaseImpl: async () => {} }),
  };
  return { options, versions, integrities, contents, publishCalls, sleepCalls, logs, httpClient, keyByName };
}

test('HTTP publish verification fails closed on registry integrity mismatch', async () => {
  const fixture = httpPublishFixture();
  const baseLookup = fixture.httpClient.lookupVersion;
  fixture.options.httpClient = {
    ...fixture.httpClient,
    lookupVersion: async (args) => {
      const snapshot = await baseLookup(args);
      return snapshot.packageName === RELEASE_PACKAGES.core.name
        ? { ...snapshot, integrity: 'sha512-wrong-digest' }
        : snapshot;
    },
  };
  await assert.rejects(publishReleaseGraph(fixture.options), (error) => {
    assert.match(error.message, /Registry integrity for @satori-code\/core@2\.0\.\d+ is "sha512-wrong-digest", expected sha512-/);
    assert.match(error.message, /registry verification failed/);
    return true;
  });
  const coreIndex = RELEASE_ORDER.indexOf('core');
  assert.deepEqual(fixture.publishCalls, RELEASE_ORDER.slice(0, coreIndex + 1).map((key) => RELEASE_PACKAGES[key].name));
});

test('HTTP publish verification polls stale pins before dependents publish', async () => {
  const fixture = httpPublishFixture();
  const baseLookup = fixture.httpClient.lookupVersion;
  let mcpLookups = 0;
  fixture.options.httpClient = {
    ...fixture.httpClient,
    lookupVersion: async (args) => {
      const snapshot = await baseLookup(args);
      if (snapshot.packageName === RELEASE_PACKAGES.mcp.name) {
        mcpLookups += 1;
        if (mcpLookups < 3) {
          return {
            ...snapshot,
            sections: { ...snapshot.sections, dependencies: { [RELEASE_PACKAGES.core.name]: '0.0.0' } },
          };
        }
      }
      return snapshot;
    },
  };
  const result = await publishReleaseGraph(fixture.options);
  assert.deepEqual(result.published.map((entry) => entry.key), [...RELEASE_ORDER]);
  assert.equal(mcpLookups, 3);
  assert.ok(fixture.sleepCalls.length >= 2);
});

test('HTTP visibility alone does not authorize publication until resolver sees the version', async () => {
  let coreViewCalls = 0;
  const fixture = httpPublishFixture({
    viewVersionImpl: (packageName, version) => {
      if (packageName === RELEASE_PACKAGES.core.name) {
        coreViewCalls += 1;
        if (coreViewCalls < 3) throw { status: 1, stderr: 'npm error code E404\nversion not found' };
      }
      return version;
    },
  });
  const result = await publishReleaseGraph(fixture.options);
  assert.deepEqual(result.published.map((entry) => entry.key), [...RELEASE_ORDER]);
  assert.equal(coreViewCalls, 3);
  assert.ok(fixture.sleepCalls.length >= 2);
});

test('HTTP final verification survives tag lag through the real publisher', async () => {
  let cliTagCalls = 0;
  const versions = httpGraphVersions();
  const keyByName = (name) => RELEASE_ORDER.find((key) => RELEASE_PACKAGES[key].name === name);
  const syncRegistry = {
    viewVersion: (name) => versions[keyByName(name)],
    viewDependencies: (name, _version, section) => httpSectionsFor(keyByName(name), versions)[section] ?? {},
    viewManagedRuntime: (name) => httpSectionsFor(keyByName(name), versions).satoriManagedRuntime ?? {},
    viewIntegrity: (name) => 'sha512-unused-in-final-verify',
  };
  const fixture = httpPublishFixture({
    registryClient: syncRegistry,
    omitFinalVerify: true,
    lookupDistTag: async ({ packageName }) => {
      const key = keyByName(packageName);
      if (key === 'cli') {
        cliTagCalls += 1;
        if (cliTagCalls < 3) {
          return { packageName, tag: 'latest', version: '0.0.0', diagnostics: { status: 200, durationMs: 1, attempts: 1, cache: {} } };
        }
      }
      return { packageName, tag: 'latest', version: versions[key], diagnostics: { status: 200, durationMs: 1, attempts: 1, cache: {} } };
    },
  });
  const baseLookup = fixture.options.httpClient.lookupVersion;
  const lookupCounts = {};
  fixture.options.httpClient = {
    ...fixture.options.httpClient,
    lookupVersion: async (args) => {
      lookupCounts[args.packageName] = (lookupCounts[args.packageName] ?? 0) + 1;
      return baseLookup(args);
    },
  };
  const result = await publishReleaseGraph(fixture.options);
  assert.deepEqual(result.published.map((entry) => entry.key), [...RELEASE_ORDER]);
  assert.ok(cliTagCalls >= 3);
  assert.ok(fixture.sleepCalls.length >= 2);
  assert.ok(fixture.logs.some((line) => line.startsWith('Registry verified:') && line.includes('[http status=200')));
  // Tag-lag retries re-poll only the mutable tag, not confirmed exact data:
  // one publish-phase lookup plus one final-verify lookup, despite >=3 tag polls.
  assert.equal(lookupCounts[RELEASE_PACKAGES.mcp.name], 2);
});

test('HTTP publish verification logs monotonic elapsed and preserves the >15m visibility allowance', async () => {
  const fixture = httpPublishFixture();
  let now = 0;
  fixture.options.nowImpl = () => now;
  fixture.options.sleepImpl = async (ms) => { fixture.sleepCalls.push(ms); now += ms; };
  const baseLookup = fixture.options.httpClient.lookupVersion;
  fixture.options.httpClient = {
    ...fixture.options.httpClient,
    lookupVersion: async (args) => {
      if (args.packageName === RELEASE_PACKAGES.core.name && now < 16 * 60 * 1000) {
        throw Object.assign(new Error('npm error code E404 version not found'), { status: 1, stderr: 'E404' });
      }
      return baseLookup(args);
    },
  };
  const result = await publishReleaseGraph(fixture.options);
  assert.deepEqual(result.published.map((entry) => entry.key), [...RELEASE_ORDER]);
  assert.ok(now >= 16 * 60 * 1000);
  // First progress log fires on attempt 6, after five 5s sleeps: monotonic
  // elapsed is 25s (an attempt-count formula would incorrectly say 30s).
  assert.ok(fixture.logs.some((line) => line.includes('after 25s')), fixture.logs.join('\n'));
});

test('proxy-configured production HTTP client falls back to npm views during publication', async () => {
  const versions = httpGraphVersions();
  const keyByName = (name) => RELEASE_ORDER.find((key) => RELEASE_PACKAGES[key].name === name);
  const syncRegistry = {
    viewVersion: (name) => versions[keyByName(name)],
    viewDependencies: (name, _version, section) => httpSectionsFor(keyByName(name), versions)[section] ?? {},
    viewManagedRuntime: (name) => httpSectionsFor(keyByName(name), versions).satoriManagedRuntime ?? {},
    viewIntegrity: (name) => fixtureIntegrities[keyByName(name)],
  };
  let fetchCalls = 0;
  const configCalls = [];
  const httpClient = createProductionReleaseRegistryHttpClient({
    env: {},
    fetchImpl: async () => { fetchCalls += 1; throw new Error('direct fetch must not be used'); },
    registryClient: syncRegistry,
    execFileSyncImpl: (_command, args) => {
      configCalls.push(args[2]);
      if (args[2] === 'https-proxy') return 'http://proxy.invalid:8080\n';
      if (args[2] === 'registry') return 'https://registry.npmjs.org/\n';
      if (args[2] === 'strict-ssl') return 'true\n';
      return 'undefined\n';
    },
  });
  const fixture = httpPublishFixture();
  const fixtureIntegrities = fixture.integrities;
  fixture.options.httpClient = httpClient;
  let resolverViewCalls = 0;
  const baseView = fixture.options.viewVersionImpl;
  fixture.options.viewVersionImpl = (...args) => { resolverViewCalls += 1; return baseView(...args); };
  const result = await publishReleaseGraph(fixture.options);
  assert.deepEqual(result.published.map((entry) => entry.key), [...RELEASE_ORDER]);
  assert.equal(fetchCalls, 0);
  assert.equal(configCalls.length, 9);
  // Fallback snapshots already are resolver evidence; no duplicate confirm.
  assert.equal(resolverViewCalls, 0);
});

function identicalCoreFixture({ lookupCore }) {
  const fixture = promotionFixture();
  const baseQualify = fixture.options.qualifyImpl;
  fixture.options.qualifyImpl = async (tempRoot) => {
    const report = await baseQualify(tempRoot);
    report.packages.core = {
      ...report.packages.core,
      status: 'published-identical',
      registryIntegrity: 'sha512-registry-core',
    };
    return report;
  };
  const baseLookup = fixture.options.httpClient.lookupVersion;
  fixture.options.httpClient = {
    ...fixture.options.httpClient,
    lookupVersion: async (args) => {
      if (args.packageName === RELEASE_PACKAGES.core.name) return lookupCore(args, fixture);
      return baseLookup(args);
    },
  };
  return fixture;
}

function coreSnapshot(fixture, integrity) {
  return {
    packageName: RELEASE_PACKAGES.core.name,
    version: fixture.versions.core,
    integrity,
    sections: httpSectionsFor('core', fixture.versions),
    diagnostics: { status: 200, durationMs: 1, attempts: 1, cache: {} },
  };
}

const notFoundError = () => Object.assign(new Error('npm error code E404 version not found'), { status: 1, stderr: 'E404' });

test('promotion bounded-waits an in-flight identical Core instead of republishing it', async () => {
  let coreCalls = 0;
  const fixture = identicalCoreFixture({
    lookupCore: async (args, fx) => {
      coreCalls += 1;
      if (coreCalls < 3) throw notFoundError();
      return coreSnapshot(fx, 'sha512-registry-core');
    },
  });
  fixture.seedExact('core');
  const result = await publishReleaseGraph(fixture.options);
  assert.deepEqual(result.promoted.map((entry) => entry.key), [...RELEASE_ORDER]);
  assert.ok(!fixture.publishStarts.includes(RELEASE_PACKAGES.core.name));
  assert.ok(coreCalls >= 3);
});

test('promotion fails closed when identical Core digest changes after qualification', async () => {
  const fixture = identicalCoreFixture({
    lookupCore: async (_args, fx) => coreSnapshot(fx, 'sha512-changed-core'),
  });
  await assert.rejects(
    publishReleaseGraph(fixture.options),
    /does not match the integrity qualification verified/,
  );
  assert.equal(fixture.publishStarts.length, 0);
  assert.equal(fixture.addCalls.length, 0);
});

test('promotion fails closed when identical Core never becomes visible', async () => {
  const fixture = identicalCoreFixture({
    lookupCore: async () => { throw notFoundError(); },
  });
  await assert.rejects(
    publishReleaseGraph(fixture.options),
    /still not visible after a bounded wait; refusing to publish/,
  );
  assert.equal(fixture.publishStarts.length, 0);
  assert.equal(fixture.addCalls.length, 0);
});

test('promotion bounded-waits when a tag already points at an invisible exact version', async () => {
  const fixture = promotionFixture();
  fixture.latestTags.set(RELEASE_PACKAGES.core.name, fixture.versions.core);
  const baseLookup = fixture.options.httpClient.lookupVersion;
  let coreCalls = 0;
  fixture.options.httpClient = {
    ...fixture.options.httpClient,
    lookupVersion: async (args) => {
      if (args.packageName === RELEASE_PACKAGES.core.name) {
        coreCalls += 1;
        if (coreCalls < 2) throw notFoundError();
        return coreSnapshot(fixture, fixture.integrities.core);
      }
      return baseLookup(args);
    },
  };
  fixture.seedExact('core');
  const result = await publishReleaseGraph(fixture.options);
  assert.deepEqual(result.promoted.map((entry) => entry.key), [...RELEASE_ORDER]);
  assert.ok(!fixture.publishStarts.includes(RELEASE_PACKAGES.core.name));
  assert.ok(!fixture.addCalls.some(([name]) => name === RELEASE_PACKAGES.core.name));
});

test('unknown upload response reconciles remotely without relaunching the upload', async () => {
  const fixture = promotionFixture();
  const basePublish = fixture.options.publishImpl;
  fixture.options.publishImpl = (name, version, tarball, tag) => {
    if (name === RELEASE_PACKAGES.languageRuntime.name) {
      fixture.publishStarts.push(name);
      fixture.seedExact('languageRuntime');
      fixture.stagingTags.set(name, version);
      throw new Error('response lost');
    }
    return basePublish(name, version, tarball, tag);
  };
  const result = await publishReleaseGraph(fixture.options);
  assert.deepEqual(result.promoted.map((entry) => entry.key), [...RELEASE_ORDER]);
  assert.equal(fixture.publishStarts.filter((name) => name === RELEASE_PACKAGES.languageRuntime.name).length, 1);
});

test('explicit auth dist-tag failure stops immediately without polling', async () => {
  const fixture = promotionFixture({
    onAddDistTag: ({ name }) => {
      if (name === RELEASE_PACKAGES.mcp.name) {
        throw Object.assign(new Error('npm error code E403'), { status: 1, stderr: 'npm error code E403\nForbidden' });
      }
      return undefined;
    },
  });
  await assert.rejects(publishReleaseGraph(fixture.options), /Dist-tag promotion failed for @satori-code\/mcp@/);
  assert.equal(fixture.sleepCalls.length, 0);
  assert.ok(!fixture.addCalls.some(([name]) => name === RELEASE_PACKAGES.cli.name));
});

test('newer latest appearing during promotion poll is a conflict, not convergence', async () => {
  const fixture = promotionFixture({
    onAddDistTag: ({ name, latestTags }) => {
      if (name === RELEASE_PACKAGES.cbmExtractors.name) {
        latestTags.set(name, '9.9.9');
        return 'handled';
      }
      return undefined;
    },
  });
  await assert.rejects(publishReleaseGraph(fixture.options), /latest points at newer 9\.9\.9/);
  assert.equal(fixture.removeCalls.length, 0);
});

test('latest is rechecked immediately before each write and refuses a newer tag', async () => {
  const fixture = promotionFixture({
    onAddDistTag: ({ name, latestTags }) => {
      if (name === RELEASE_PACKAGES.cbmExtractors.name) {
        latestTags.set(RELEASE_PACKAGES.mcp.name, '9.9.9');
      }
      return undefined;
    },
  });
  await assert.rejects(publishReleaseGraph(fixture.options), /Refusing to promote @satori-code\/mcp@.*downgrade/);
  assert.ok(!fixture.addCalls.some(([name]) => name === RELEASE_PACKAGES.mcp.name));
  assert.ok(!fixture.addCalls.some(([name]) => name === RELEASE_PACKAGES.cli.name));
  assert.equal(fixture.removeCalls.length, 0);
});

test('cleanup rechecks staging ownership and leaves foreign tags in place', async () => {
  const fixture = promotionFixture({
    onAddDistTag: ({ name, stagingTags }) => {
      if (name === RELEASE_PACKAGES.cli.name) {
        stagingTags.set(RELEASE_PACKAGES.core.name, '9.9.9');
      }
      return undefined;
    },
  });
  const result = await publishReleaseGraph(fixture.options);
  assert.deepEqual(result.promoted.map((entry) => entry.key), [...RELEASE_ORDER]);
  assert.ok(!fixture.removeCalls.some(([name]) => name === RELEASE_PACKAGES.core.name));
  assert.equal(fixture.stagingTags.get(RELEASE_PACKAGES.core.name), '9.9.9');
  assert.ok(fixture.logs.some((line) => line.includes('leaving staging tag staging-head on @satori-code/core')));
});

function promotionFixture({ npmVersion = '11.21.0', latestInit = {}, onAddDistTag, gated = false, failPublishFor = null, versions: versionsOverride } = {}) {
  const fixture = httpPublishFixture({ omitFinalVerify: true, versions: versionsOverride });
  const { versions, integrities } = fixture;
  const keyByName = (name) => RELEASE_ORDER.find((key) => RELEASE_PACKAGES[key].name === name);
  const events = [];
  const exacts = new Map();
  const stagingTags = new Map();
  const latestTags = new Map(RELEASE_ORDER.map((key) => [RELEASE_PACKAGES[key].name, latestInit[key] ?? '0.0.0']));
  const addCalls = [];
  const removeCalls = [];
  const publishStarts = [];
  const publishTags = [];
  const gates = new Map();
  const seedExact = (key) => {
    exacts.set(RELEASE_PACKAGES[key].name, {
      integrity: integrities[key],
      sections: httpSectionsFor(key, versions),
    });
  };
  const doPublish = (name, version, tag) => {
    publishTags.push(tag);
    seedExact(keyByName(name));
    stagingTags.set(name, version);
  };
  const syncRegistry = {
    viewVersion(name, selector) {
      if (selector === 'latest') return latestTags.get(name);
      if (!exacts.has(name)) throw Object.assign(new Error('npm error code E404'), { status: 1, stderr: 'E404' });
      return versions[keyByName(name)];
    },
    viewDependencies: (name, _version, section) => exacts.get(name).sections[section] ?? {},
    viewManagedRuntime: (name) => exacts.get(name).sections.satoriManagedRuntime ?? {},
    viewIntegrity: (name) => exacts.get(name).integrity,
    listStableVersions: () => [],
    addDistTag(name, version, tag) {
      addCalls.push([name, version, tag]);
      events.push(`add:${name}`);
      const handled = onAddDistTag?.({ name, version, tag, latestTags, stagingTags, events });
      if (handled !== 'handled') latestTags.set(name, version);
      return undefined;
    },
    removeDistTag(name, tag) {
      removeCalls.push([name, tag]);
      events.push(`rm:${name}`);
      stagingTags.delete(name);
    },
  };
  const httpClient = {
    async lookupVersion({ packageName, version }) {
      const found = exacts.get(packageName);
      if (!found) throw Object.assign(new Error('npm error code E404 version not found'), { status: 1, stderr: 'E404' });
      return {
        packageName,
        version,
        integrity: found.integrity,
        sections: found.sections,
        diagnostics: { status: 200, durationMs: 1, attempts: 1, cache: {} },
      };
    },
    async lookupDistTag({ packageName, tag }) {
      const version = tag === 'latest' ? latestTags.get(packageName) : stagingTags.get(packageName);
      return { packageName, tag, version: version ?? null, diagnostics: { status: 200, durationMs: 1, attempts: 1, cache: {} } };
    },
  };
  fixture.options.httpClient = httpClient;
  fixture.options.registryClient = syncRegistry;
  fixture.options.promoteDistTags = true;
  fixture.options.distTagPermissionConfirmed = true;
  fixture.options.execFileSyncImpl = () => `${npmVersion}\n`;
  fixture.options.publishImpl = (name, version, _tarball, tag) => {
    publishStarts.push(name);
    events.push(`publish:${name}`);
    if (failPublishFor === name) return Promise.reject(new Error('upload exploded'));
    if (gated && RELEASE_EDGES.every((edge) => edge.from !== RELEASE_ORDER.find((key) => RELEASE_PACKAGES[key].name === name))) {
      return new Promise((resolve) => gates.set(name, () => { doPublish(name, version, tag); resolve(); }));
    }
    doPublish(name, version, tag);
    return undefined;
  };
  let qualifyCalls = 0;
  const baseQualify = fixture.options.qualifyImpl;
  fixture.options.qualifyImpl = async (tempRoot) => { qualifyCalls += 1; return baseQualify(tempRoot); };
  let fakeNow = 0;
  fixture.options.nowImpl = () => fakeNow;
  fixture.options.sleepImpl = async (ms) => { fixture.sleepCalls.push(ms); fakeNow += ms; };
  return {
    ...fixture, events, exacts, stagingTags, latestTags, addCalls, removeCalls, publishStarts, publishTags, gates, seedExact,
    qualifyCalls: () => qualifyCalls,
  };
}

const flushMicrotasks = async () => { for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setImmediate(resolve)); };

test('promotion parallelizes independent staged uploads and flips latest in order, CLI last', async () => {
  const fixture = promotionFixture({ gated: true });
  const promise = publishReleaseGraph(fixture.options);
  await flushMicrotasks();
  const level0 = ['cbmExtractors', 'languageRuntime', 'nativeLinuxX64', 'nativeLinuxArm64'].map((key) => RELEASE_PACKAGES[key].name);
  assert.deepEqual(new Set(fixture.publishStarts), new Set(level0));
  assert.ok(!fixture.publishStarts.includes(RELEASE_PACKAGES.core.name));
  for (const name of [...fixture.latestTags.keys()]) assert.equal(fixture.latestTags.get(name), '0.0.0');
  for (const resolveGate of fixture.gates.values()) resolveGate();
  const result = await promise;
  assert.deepEqual(result.promoted.map((entry) => entry.key), [...RELEASE_ORDER]);
  assert.deepEqual(fixture.addCalls.map(([name]) => name), RELEASE_ORDER.map((key) => RELEASE_PACKAGES[key].name));
  assert.ok(fixture.addCalls.every(([, , tag]) => tag === 'latest'));
  assert.ok(fixture.publishTags.every((tag) => tag === 'staging-head'));
  assert.equal(fixture.removeCalls.length, RELEASE_ORDER.length);
  assert.ok(fixture.removeCalls.every(([, tag]) => tag === 'staging-head'));
  assert.equal(fixture.stagingTags.size, 0);
  for (const key of RELEASE_ORDER) assert.equal(fixture.latestTags.get(RELEASE_PACKAGES[key].name), fixture.versions[key]);
  const lastAdd = Math.max(...fixture.events.map((event, index) => (event.startsWith('add:') ? index : -1)));
  const firstRemove = Math.min(...fixture.events.map((event, index) => (event.startsWith('rm:') ? index : Infinity)));
  assert.ok(firstRemove > lastAdd);
});

test('promotion resumes partial tag state without republishing staged exact versions', async () => {
  const fixture = promotionFixture();
  for (const key of ['cbmExtractors', 'languageRuntime', 'nativeLinuxX64', 'nativeLinuxArm64', 'core']) {
    fixture.seedExact(key);
    fixture.stagingTags.set(RELEASE_PACKAGES[key].name, fixture.versions[key]);
  }
  fixture.latestTags.set(RELEASE_PACKAGES.cbmExtractors.name, fixture.versions.cbmExtractors);
  const result = await publishReleaseGraph(fixture.options);
  assert.deepEqual(fixture.publishStarts, [RELEASE_PACKAGES.mcp.name, RELEASE_PACKAGES.cli.name]);
  assert.deepEqual(
    fixture.addCalls.map(([name]) => name),
    ['languageRuntime', 'nativeLinuxX64', 'nativeLinuxArm64', 'core', 'mcp', 'cli'].map((key) => RELEASE_PACKAGES[key].name),
  );
  assert.deepEqual(result.promoted.map((entry) => entry.key), [...RELEASE_ORDER]);
  assert.equal(fixture.removeCalls.length, RELEASE_ORDER.length);
});

test('interrupted parallel upload settles peers and publishes nothing downstream', async () => {
  const fixture = promotionFixture({ failPublishFor: RELEASE_PACKAGES.languageRuntime.name });
  await assert.rejects(publishReleaseGraph(fixture.options), /publish command for @satori-code\/language-runtime@.*failed/);
  assert.deepEqual(new Set(fixture.publishStarts), new Set([
    RELEASE_PACKAGES.cbmExtractors.name, RELEASE_PACKAGES.languageRuntime.name,
    RELEASE_PACKAGES.nativeLinuxX64.name, RELEASE_PACKAGES.nativeLinuxArm64.name,
  ]));
  assert.equal(fixture.addCalls.length, 0);
  assert.equal(fixture.removeCalls.length, 0);
  for (const name of fixture.latestTags.keys()) assert.equal(fixture.latestTags.get(name), '0.0.0');
});

test('lost dist-tag response is reconciled by tag lookup without republishing', async () => {
  const fixture = promotionFixture({
    onAddDistTag: ({ name, version, latestTags }) => {
      latestTags.set(name, version);
      if (name === RELEASE_PACKAGES.mcp.name) throw new Error('response lost');
      return undefined;
    },
  });
  const result = await publishReleaseGraph(fixture.options);
  assert.deepEqual(result.promoted.map((entry) => entry.key), [...RELEASE_ORDER]);
  assert.equal(fixture.publishStarts.length, RELEASE_ORDER.length);
});

test('failed promotion stops before CLI and retains staging tags', async () => {
  const fixture = promotionFixture({
    onAddDistTag: ({ name }) => {
      if (name === RELEASE_PACKAGES.mcp.name) throw new Error('npm error code E403');
      return undefined;
    },
  });
  await assert.rejects(publishReleaseGraph(fixture.options), /Dist-tag promotion failed for @satori-code\/mcp@/);
  assert.ok(!fixture.addCalls.some(([name]) => name === RELEASE_PACKAGES.cli.name));
  assert.equal(fixture.removeCalls.length, 0);
  assert.equal(fixture.stagingTags.size, RELEASE_ORDER.length);
});

test('promotion refuses a downgrade before flipping any latest tag', async () => {
  const fixture = promotionFixture({ latestInit: { core: '9.9.9' } });
  await assert.rejects(publishReleaseGraph(fixture.options), /Refusing to promote @satori-code\/core@.*downgrade/);
  assert.equal(fixture.addCalls.length, 0);
  assert.equal(fixture.publishStarts.length, 0);
});

test('promotion preflight rejects old npm CLI and unconfirmed permission before writes', async () => {
  const oldNpm = promotionFixture({ npmVersion: '11.20.0' });
  await assert.rejects(publishReleaseGraph(oldNpm.options), /does not support OIDC dist-tag management/);
  assert.equal(oldNpm.publishStarts.length, 0);
  assert.equal(oldNpm.qualifyCalls(), 0);

  const unconfirmed = promotionFixture();
  delete unconfirmed.options.distTagPermissionConfirmed;
  await assert.rejects(publishReleaseGraph(unconfirmed.options), /Allow npm dist-tag/);
  assert.equal(unconfirmed.publishStarts.length, 0);
  assert.equal(unconfirmed.qualifyCalls(), 0);
});

function writeCandidateTarballs(fixture) {
  const tarDir = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-candidate-'));
  const sha256ByKey = {};
  const sha512ByName = {};
  const files = {};
  for (const key of RELEASE_ORDER) {
    const name = RELEASE_PACKAGES[key].name;
    const version = fixture.versions[key];
    const manifest = { name, version, ...httpSectionsFor(key, fixture.versions) };
    const root = fs.mkdtempSync(path.join(tarDir, 'pkg-'));
    fs.mkdirSync(path.join(root, 'package'), { recursive: true });
    fs.writeFileSync(path.join(root, 'package', 'package.json'), JSON.stringify(manifest));
    fs.writeFileSync(path.join(root, 'package', 'index.js'), `export const key = '${key}';\n`);
    const file = `${name.replace(/^@/, '').replace('/', '-')}-${version}.tgz`;
    execFileSync('tar', ['-czf', path.join(tarDir, file), '-C', root, 'package']);
    const bytes = fs.readFileSync(path.join(tarDir, file));
    sha256ByKey[key] = crypto.createHash('sha256').update(bytes).digest('hex');
    sha512ByName[name] = `sha512-${crypto.createHash('sha512').update(bytes).digest('base64')}`;
    files[key] = { name, version, file, sha256: sha256ByKey[key] };
  }
  return { tarDir, sha256ByKey, sha512ByName, files };
}

function existingCandidateFixture() {
  const realVersions = Object.fromEntries(RELEASE_ORDER.map((key) => [key,
    JSON.parse(fs.readFileSync(path.join(process.cwd(), RELEASE_PACKAGES[key].directory, 'package.json'), 'utf8')).version]));
  const fixture = promotionFixture({ versions: realVersions });
  const { tarDir, sha512ByName, files } = writeCandidateTarballs(fixture);
  fs.writeFileSync(path.join(tarDir, 'satori-tarballs.json'), JSON.stringify({ commit: 'head', files }));
  fixture.options.existingTarballsDir = tarDir;
  fixture.options.trustedFanoutContext = {
    githubActions: true,
    workflow: 'Release',
    eventName: 'workflow_dispatch',
    ref: 'refs/heads/master',
    job: 'publish',
    expectedSha: 'head',
    packJobDigest: crypto.createHash('sha256')
      .update(fs.readFileSync(path.join(tarDir, 'satori-tarballs.json'))).digest('hex'),
  };
  fixture.options.execFileSyncImpl = (command, args, options) => {
    if (command === 'tar') return execFileSync(command, args, options);
    if (command === 'npm' && args[0] === '--version') return '11.21.0\n';
    if (command === 'npm' && args[0] === 'view') {
      throw Object.assign(new Error('npm error code E404'), { status: 1, stderr: 'E404' });
    }
    return execFileSync(command, args, options);
  };
  const baseLookup = fixture.options.httpClient.lookupVersion;
  fixture.options.httpClient = {
    ...fixture.options.httpClient,
    lookupVersion: async (args) => {
      const snapshot = await baseLookup(args);
      return { ...snapshot, integrity: sha512ByName[args.packageName] };
    },
  };
  return { fixture, tarDir };
}

test('existing candidate tarballs publish by manifest binding without requalification', async () => {
  const { fixture, tarDir } = existingCandidateFixture();
  const result = await publishReleaseGraph(fixture.options);
  assert.deepEqual(result.promoted.map((entry) => entry.key), [...RELEASE_ORDER]);
  assert.equal(fixture.qualifyCalls(), 0);
  assert.equal(fixture.publishStarts.length, RELEASE_ORDER.length);

  const wrongCommit = promotionFixture();
  const wrong = existingCandidateFixture();
  fs.writeFileSync(
    path.join(tarDir, 'satori-tarballs.json'),
    JSON.stringify({ commit: 'other-commit', files: JSON.parse(fs.readFileSync(path.join(tarDir, 'satori-tarballs.json'), 'utf8')).files }),
  );
  wrong.fixture.options.existingTarballsDir = tarDir;
  wrong.fixture.options.trustedFanoutContext = {
    ...wrong.fixture.options.trustedFanoutContext,
    packJobDigest: crypto.createHash('sha256')
      .update(fs.readFileSync(path.join(tarDir, 'satori-tarballs.json'))).digest('hex'),
  };
  await assert.rejects(publishReleaseGraph(wrong.fixture.options), /does not match verified HEAD/);
  assert.equal(wrong.fixture.publishStarts.length, 0);
  assert.equal(wrongCommit.publishStarts.length, 0);
});

test('existing candidate tarball digest mismatch fails closed before publishing', async () => {
  const { fixture, tarDir } = existingCandidateFixture();
  const coreFile = path.join(tarDir, `satori-code-core-${fixture.versions.core}.tgz`);
  fs.appendFileSync(coreFile, 'corruption');
  await assert.rejects(publishReleaseGraph(fixture.options), /Tarball SHA-256 mismatch for @satori-code\/core@/);
  assert.equal(fixture.publishStarts.length, 0);
  assert.equal(fixture.addCalls.length, 0);
});

test('existing candidate mode fails closed without trusted fan-out evidence', async (t) => {
  isolateLocalProcessEnv(t);
  const { fixture } = existingCandidateFixture();
  delete fixture.options.trustedFanoutContext;
  await assert.rejects(
    publishReleaseGraph(fixture.options),
    /Refusing --tarball-dir candidate publishing without trusted fan-out evidence: not running in GitHub Actions/,
  );
  assert.equal(fixture.publishStarts.length, 0);
});

test('existing candidate mode rejects a manifest digest that differs from the pack job output', async () => {
  const { fixture } = existingCandidateFixture();
  fixture.options.trustedFanoutContext = {
    ...fixture.options.trustedFanoutContext,
    packJobDigest: '0'.repeat(64),
  };
  await assert.rejects(publishReleaseGraph(fixture.options), /does not match the pack job output digest/);
  assert.equal(fixture.publishStarts.length, 0);
});

test('existing candidate mode rejects a non-publish job context', async () => {
  const { fixture } = existingCandidateFixture();
  fixture.options.trustedFanoutContext = {
    ...fixture.options.trustedFanoutContext,
    job: 'workspace-tests',
  };
  await assert.rejects(publishReleaseGraph(fixture.options), /unexpected job "workspace-tests"/);
  assert.equal(fixture.publishStarts.length, 0);
});

test('promotion re-verifies tarball digest immediately before upload after inter-level mutation', async () => {
  const fixture = promotionFixture();
  const baseQualify = fixture.options.qualifyImpl;
  let mutatedPath = null;
  fixture.options.qualifyImpl = async (tempRoot) => {
    const report = await baseQualify(tempRoot);
    report.tarballSha256 = Object.fromEntries(RELEASE_ORDER.map((key) => [key,
      crypto.createHash('sha256').update(fs.readFileSync(report.tarballs[key])).digest('hex')]));
    mutatedPath = report.tarballs.mcp;
    return report;
  };
  const basePublish = fixture.options.publishImpl;
  fixture.options.publishImpl = (name, version, tarball, tag) => {
    if (name === RELEASE_PACKAGES.cbmExtractors.name) fs.appendFileSync(mutatedPath, 'mutated-between-levels');
    return basePublish(name, version, tarball, tag);
  };
  await assert.rejects(
    publishReleaseGraph(fixture.options),
    /Tarball SHA-256 mismatch for @satori-code\/mcp@/,
  );
  assert.ok(!fixture.publishStarts.includes(RELEASE_PACKAGES.mcp.name));
  assert.ok(!fixture.publishStarts.includes(RELEASE_PACKAGES.cli.name));
  assert.equal(fixture.addCalls.length, 0);
});

test('direct mode re-verifies tarball digest immediately before each upload', async () => {
  let coreTarball = null;
  const mutated = [];
  const options = runnerOptions({
    checkGraphImpl: (cwd, tempRoot) => {
      const report = retainedReport({
        cbmExtractors: 'unpublished',
        languageRuntime: 'unpublished',
        nativeLinuxX64: 'unpublished',
        nativeLinuxArm64: 'unpublished',
        core: 'unpublished',
        mcp: 'unpublished',
        cli: 'unpublished',
      })(cwd, tempRoot);
      report.tarballSha256 = Object.fromEntries(Object.entries(report.tarballs).map(([key, file]) => [key,
        crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')]));
      coreTarball = report.tarballs.core;
      return report;
    },
    publishImpl: (packageName) => {
      mutated.push(packageName);
      if (packageName === NAMES.cbmExtractors) fs.appendFileSync(coreTarball, 'mutated-between-uploads');
    },
  });
  await assert.rejects(publishReleaseGraph(options), (error) => {
    assert.match(error.message, /Tarball SHA-256 mismatch for @satori-code\/core@/);
    assert.ok(!error.message.includes('may be unknown'), 'local digest rejection must not claim unknown registry state');
    return true;
  });
  assert.deepEqual(mutated, [
    NAMES.cbmExtractors, NAMES.languageRuntime, NAMES.nativeLinuxX64, NAMES.nativeLinuxArm64,
  ]);
});
