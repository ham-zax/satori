import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PRODUCTION_NPM_REGISTRY,
  PRODUCTION_NPM_TAG,
  assertNpmCliSupportsDistTagPromotion,
  createProductionReleaseRegistryHttpClient,
  createReleaseRegistryClient,
  registryMaxStableVersion,
  verifyPublishedIdenticalLatest,
  verifyReleaseRegistry,
} from './release-registry.mjs';
import { RELEASE_EDGES, RELEASE_ORDER, RELEASE_PACKAGES } from './release-graph.mjs';

const LOCAL_VERSIONS = Object.freeze({ cbmExtractors: '0.1.0', languageRuntime: '0.2.0', nativeLinuxX64: '0.3.0', nativeLinuxArm64: '0.4.0', core: '3.6.1', mcp: '6.8.2', cli: '1.9.3' });

test('package registry verification checks only the selected latest tag and metadata', async () => {
  const names = { cbmExtractors: '@satori-code/cbm-extractors', languageRuntime: '@satori-code/language-runtime', nativeLinuxX64: '@satori-code/native-linux-x64', nativeLinuxArm64: '@satori-code/native-linux-arm64', core: '@satori-code/core', mcp: '@satori-code/mcp', cli: '@satori-code/cli' };
  for (const key of ['cbmExtractors', 'core', 'mcp', 'cli']) {
    const calls = [];
    await verifyReleaseRegistry({
      localGraph: {},
      localVersions: LOCAL_VERSIONS,
      packageKeys: [key],
      registryClient: {
        viewVersion(name, version) {
          calls.push([name, version]);
          assert.equal(name, names[key]);
          return LOCAL_VERSIONS[key];
        },
        viewDependencies: (name) => (name === names.core
          ? { '@satori-code/cbm-extractors': LOCAL_VERSIONS.cbmExtractors, '@satori-code/language-runtime': LOCAL_VERSIONS.languageRuntime, '@satori-code/native-linux-x64': LOCAL_VERSIONS.nativeLinuxX64, '@satori-code/native-linux-arm64': LOCAL_VERSIONS.nativeLinuxArm64 }
          : { '@satori-code/core': LOCAL_VERSIONS.core }),
        viewManagedRuntime: () => ({ core: LOCAL_VERSIONS.core, mcp: LOCAL_VERSIONS.mcp, cbmExtractors: LOCAL_VERSIONS.cbmExtractors, languageRuntime: LOCAL_VERSIONS.languageRuntime, nativeLinuxX64: LOCAL_VERSIONS.nativeLinuxX64, nativeLinuxArm64: LOCAL_VERSIONS.nativeLinuxArm64 }),
      },
    });
    assert.deepEqual(calls, [[names[key], LOCAL_VERSIONS[key]], [names[key], 'latest']]);
  }
});

test('registry client pins production registry and returns sorted stable versions', () => {
  const calls = [];
  const client = createReleaseRegistryClient({
    cwd: '/repo',
    execFileSyncImpl: (command, args, options) => {
      calls.push({ command, args, options });
      return JSON.stringify(['3.10.0', '3.9.9', '4.0.0-beta.1', '3.6.1']);
    },
  });

  const versions = client.listStableVersions('@satori-code/core');
  assert.deepEqual(versions, ['3.6.1', '3.9.9', '3.10.0']);
  assert.equal(registryMaxStableVersion(['3.10.0', '3.6.1', '3.9.9']), '3.10.0');
  assert.deepEqual(calls[0].args.slice(-2), ['--registry', PRODUCTION_NPM_REGISTRY]);
});

test('registry client normalizes npm 11 and npm 12 view output shapes', () => {
  for (const versionOutput of ['3.6.1', ['3.6.1']]) {
    const client = createReleaseRegistryClient({
      execFileSyncImpl: () => JSON.stringify(versionOutput),
    });
    assert.equal(client.viewVersion('@satori-code/core', '3.6.1'), '3.6.1');
  }

  const dependencies = { '@satori-code/core': '3.6.1' };
  for (const dependenciesOutput of [dependencies, [dependencies]]) {
    const client = createReleaseRegistryClient({
      execFileSyncImpl: () => JSON.stringify(dependenciesOutput),
    });
    assert.deepEqual(
      client.viewDependencies('@satori-code/mcp', '6.8.2'),
      dependencies,
    );
  }

  const runtime = { core: '3.6.1', mcp: '6.8.2' };
  for (const runtimeOutput of [runtime, [runtime]]) {
    const client = createReleaseRegistryClient({
      execFileSyncImpl: () => JSON.stringify(runtimeOutput),
    });
    assert.deepEqual(client.viewManagedRuntime('@satori-code/cli', '1.9.3'), runtime);
  }

  for (const versionsOutput of [
    ['3.6.0', '3.6.1'],
    [['3.6.0', '3.6.1']],
    ['3.6.1'],
  ]) {
    const client = createReleaseRegistryClient({
      execFileSyncImpl: () => JSON.stringify(versionsOutput),
    });
    assert.deepEqual(
      client.listStableVersions('@satori-code/core'),
      versionsOutput.flat(),
    );
  }
});

test('registry version listing fails closed on malformed structured output', () => {
  for (const output of [{ versions: ['3.6.1'] }, ['3.6.1', null]]) {
    const client = createReleaseRegistryClient({
      execFileSyncImpl: () => JSON.stringify(output),
    });
    assert.throws(
      () => client.listStableVersions('@satori-code/core'),
      /Malformed npm view versions output/,
    );
  }
});

test('registry scalar and object queries fail closed on ambiguous npm output', () => {
  const versionClient = createReleaseRegistryClient({
    execFileSyncImpl: () => JSON.stringify(['3.6.0', '3.6.1']),
  });
  assert.throws(
    () => versionClient.viewVersion('@satori-code/core', 'latest'),
    /expected one version string/,
  );

  const dependenciesClient = createReleaseRegistryClient({
    execFileSyncImpl: () => JSON.stringify([{ a: '1.0.0' }, { a: '2.0.0' }]),
  });
  assert.throws(
    () => dependenciesClient.viewDependencies('@satori-code/mcp', '6.8.2'),
    /expected one dependencies object/,
  );
});

test('release verification checks exact versions, latest tags, and dependency closure', async () => {
  const calls = [];
  const registryClient = {
    viewVersion(packageName, selector) {
      calls.push(`version:${packageName}@${selector}`);
      const key = packageName.endsWith('/cbm-extractors') ? 'cbmExtractors' : packageName.endsWith('/language-runtime') ? 'languageRuntime' : packageName.endsWith('/native-linux-x64') ? 'nativeLinuxX64' : packageName.endsWith('/native-linux-arm64') ? 'nativeLinuxArm64' : packageName.endsWith('/core') ? 'core' : packageName.endsWith('/mcp') ? 'mcp' : 'cli';
      return LOCAL_VERSIONS[key];
    },
    viewDependencies(packageName) {
      calls.push(`dependencies:${packageName}`);
      if (packageName.endsWith('/core')) return { '@satori-code/cbm-extractors': LOCAL_VERSIONS.cbmExtractors, '@satori-code/language-runtime': LOCAL_VERSIONS.languageRuntime, '@satori-code/native-linux-x64': LOCAL_VERSIONS.nativeLinuxX64, '@satori-code/native-linux-arm64': LOCAL_VERSIONS.nativeLinuxArm64 };
      return { '@satori-code/core': LOCAL_VERSIONS.core };
    },
    viewManagedRuntime(packageName) {
      calls.push(`runtime:${packageName}`);
      return { core: LOCAL_VERSIONS.core, mcp: LOCAL_VERSIONS.mcp, cbmExtractors: LOCAL_VERSIONS.cbmExtractors, languageRuntime: LOCAL_VERSIONS.languageRuntime, nativeLinuxX64: LOCAL_VERSIONS.nativeLinuxX64, nativeLinuxArm64: LOCAL_VERSIONS.nativeLinuxArm64 };
    },
  };

  const result = await verifyReleaseRegistry({ localVersions: LOCAL_VERSIONS, registryClient });
  assert.equal(result.verified, true);
  for (const version of Object.values(LOCAL_VERSIONS)) {
    assert.equal(calls.some((call) => call.endsWith(`@${version}`)), true);
  }
  assert.equal(calls.filter((call) => call.endsWith(`@${PRODUCTION_NPM_TAG}`)).length, 7);
  assert.equal(calls.filter((call) => call.startsWith('dependencies:')).length, 3);
  assert.equal(calls.filter((call) => call.startsWith('runtime:')).length, 1);
});

test('release verification rejects a stale latest tag', async () => {
  const registryClient = {
    viewVersion(packageName, selector) {
      if (packageName.endsWith('/cli') && selector === PRODUCTION_NPM_TAG) {
        return '1.9.2';
      }
      return packageName.endsWith('/cbm-extractors') ? LOCAL_VERSIONS.cbmExtractors : packageName.endsWith('/language-runtime') ? LOCAL_VERSIONS.languageRuntime : packageName.endsWith('/native-linux-x64') ? LOCAL_VERSIONS.nativeLinuxX64 : packageName.endsWith('/native-linux-arm64') ? LOCAL_VERSIONS.nativeLinuxArm64 : packageName.endsWith('/core') ? LOCAL_VERSIONS.core : packageName.endsWith('/mcp') ? LOCAL_VERSIONS.mcp : LOCAL_VERSIONS.cli;
    },
    viewDependencies(packageName) {
      if (packageName.endsWith('/core')) return { '@satori-code/cbm-extractors': LOCAL_VERSIONS.cbmExtractors, '@satori-code/language-runtime': LOCAL_VERSIONS.languageRuntime, '@satori-code/native-linux-x64': LOCAL_VERSIONS.nativeLinuxX64, '@satori-code/native-linux-arm64': LOCAL_VERSIONS.nativeLinuxArm64 };
      return { '@satori-code/core': LOCAL_VERSIONS.core };
    },
    viewManagedRuntime() {
      return { core: LOCAL_VERSIONS.core, mcp: LOCAL_VERSIONS.mcp, cbmExtractors: LOCAL_VERSIONS.cbmExtractors, languageRuntime: LOCAL_VERSIONS.languageRuntime, nativeLinuxX64: LOCAL_VERSIONS.nativeLinuxX64, nativeLinuxArm64: LOCAL_VERSIONS.nativeLinuxArm64 };
    },
  };

  await assert.rejects(
    verifyReleaseRegistry({ localVersions: LOCAL_VERSIONS, registryClient }),
    /@satori-code\/cli@latest is "1\.9\.2"; expected 1\.9\.3/,
  );
});

test('published-identical latest preflight rejects stale tags before publication', () => {
  assert.throws(
    () => verifyPublishedIdenticalLatest({
      packageKeys: ['core'],
      localVersions: LOCAL_VERSIONS,
      registryClient: { viewVersion: () => '3.6.0' },
    }),
    /Cannot publish because @satori-code\/core@latest is "3\.6\.0"; expected skipped version 3\.6\.1/,
  );
});

test('final verification retries transient and propagating registry state', async () => {
  let firstLookup = true;
  let sleeps = 0;
  const registryClient = {
    viewVersion(packageName, selector) {
      if (firstLookup) {
        firstLookup = false;
        throw { status: 1, stderr: 'npm error code ECONNRESET' };
      }
      const key = packageName.endsWith('/cbm-extractors') ? 'cbmExtractors' : packageName.endsWith('/language-runtime') ? 'languageRuntime' : packageName.endsWith('/native-linux-x64') ? 'nativeLinuxX64' : packageName.endsWith('/native-linux-arm64') ? 'nativeLinuxArm64' : packageName.endsWith('/core') ? 'core' : packageName.endsWith('/mcp') ? 'mcp' : 'cli';
      if (packageName.endsWith('/cli') && selector === PRODUCTION_NPM_TAG && sleeps === 1) {
        return '1.9.2';
      }
      return LOCAL_VERSIONS[key];
    },
    viewDependencies(packageName) {
      if (packageName.endsWith('/core')) return { '@satori-code/cbm-extractors': LOCAL_VERSIONS.cbmExtractors, '@satori-code/language-runtime': LOCAL_VERSIONS.languageRuntime, '@satori-code/native-linux-x64': LOCAL_VERSIONS.nativeLinuxX64, '@satori-code/native-linux-arm64': LOCAL_VERSIONS.nativeLinuxArm64 };
      return { '@satori-code/core': LOCAL_VERSIONS.core };
    },
    viewManagedRuntime() {
      return { core: LOCAL_VERSIONS.core, mcp: LOCAL_VERSIONS.mcp, cbmExtractors: LOCAL_VERSIONS.cbmExtractors, languageRuntime: LOCAL_VERSIONS.languageRuntime, nativeLinuxX64: LOCAL_VERSIONS.nativeLinuxX64, nativeLinuxArm64: LOCAL_VERSIONS.nativeLinuxArm64 };
    },
  };

  const result = await verifyReleaseRegistry({
    localVersions: LOCAL_VERSIONS,
    registryClient,
    attempts: 3,
    retryDelayMs: 0,
    sleepImpl: async () => { sleeps += 1; },
  });
  assert.equal(result.verified, true);
  assert.equal(sleeps, 2);
});

test('final verification fails immediately on authentication and malformed output', async () => {
  for (const registryClient of [
    {
      viewVersion() {
        throw { status: 1, stderr: 'npm error code E401 Unauthorized' };
      },
    },
    createReleaseRegistryClient({ execFileSyncImpl: () => JSON.stringify(['3.6.0', '3.6.1']) }),
  ]) {
    let sleeps = 0;
    await assert.rejects(
      verifyReleaseRegistry({
        localVersions: LOCAL_VERSIONS,
        registryClient,
        attempts: 3,
        retryDelayMs: 0,
        sleepImpl: async () => { sleeps += 1; },
      }),
      /Release registry verification failed/,
    );
    assert.equal(sleeps, 0);
  }
});

test('registry client reads dist.integrity across npm output shapes', () => {
  for (const output of [
    JSON.stringify('sha512-integrity'),
    JSON.stringify({ 'dist.integrity': 'sha512-integrity' }),
    JSON.stringify({ dist: { integrity: 'sha512-integrity' } }),
    JSON.stringify(['sha512-integrity']),
  ]) {
    const client = createReleaseRegistryClient({ execFileSyncImpl: () => output });
    assert.equal(client.viewIntegrity('@satori-code/core', '3.6.1'), 'sha512-integrity');
  }
  const malformed = createReleaseRegistryClient({ execFileSyncImpl: () => JSON.stringify({}) });
  assert.throws(() => malformed.viewIntegrity('@satori-code/core', '3.6.1'), /dist\.integrity/);
});

function dynamicGraphVersions() {
  return Object.fromEntries(RELEASE_ORDER.map((key, index) => [key, `1.0.${index}`]));
}

function snapshotSectionsFor(key, versions) {
  const sections = {};
  for (const edge of RELEASE_EDGES.filter((candidate) => candidate.from === key)) {
    sections[edge.section] ??= {};
    sections[edge.section][edge.field] = versions[edge.to];
  }
  return sections;
}

function syncRegistryFake(versions) {
  const keyByName = (name) => RELEASE_ORDER.find((key) => RELEASE_PACKAGES[key].name === name);
  return {
    viewVersion: (name) => versions[keyByName(name)],
    viewDependencies: (name, _version, section) => snapshotSectionsFor(keyByName(name), versions)[section] ?? {},
    viewManagedRuntime: (name) => snapshotSectionsFor(keyByName(name), versions).satoriManagedRuntime ?? {},
    viewIntegrity: (name) => `sha512-${keyByName(name)}`,
  };
}

test('HTTP final verification retries stale pins and tag lag, then confirms via npm views', async () => {
  const versions = dynamicGraphVersions();
  let mcpLookups = 0;
  let cliTagLookups = 0;
  const lookupCounts = {};
  const httpClient = {
    async lookupVersion({ packageName, version }) {
      const key = RELEASE_ORDER.find((candidate) => RELEASE_PACKAGES[candidate].name === packageName);
      lookupCounts[key] = (lookupCounts[key] ?? 0) + 1;
      const sections = snapshotSectionsFor(key, versions);
      if (key === 'mcp') {
        mcpLookups += 1;
        if (mcpLookups === 1) sections.dependencies[RELEASE_PACKAGES.core.name] = '0.0.0';
      }
      return {
        packageName,
        version,
        integrity: `sha512-${key}`,
        sections,
        diagnostics: { status: 200, durationMs: 1, attempts: 1, cache: {} },
      };
    },
    async lookupDistTag({ packageName }) {
      const key = RELEASE_ORDER.find((candidate) => RELEASE_PACKAGES[candidate].name === packageName);
      if (key === 'cli') {
        cliTagLookups += 1;
        if (cliTagLookups === 1) return { packageName, tag: 'latest', version: '0.0.0', diagnostics: {} };
      }
      return { packageName, tag: 'latest', version: versions[key], diagnostics: {} };
    },
  };
  let sleeps = 0;
  const result = await verifyReleaseRegistry({
    localVersions: versions,
    registryClient: syncRegistryFake(versions),
    httpClient,
    attempts: 5,
    retryDelayMs: 0,
    sleepImpl: async () => { sleeps += 1; },
  });
  assert.equal(result.verified, true);
  assert.equal(sleeps, 2);
  assert.ok(mcpLookups >= 2 && cliTagLookups >= 2);
  // Immutable exact evidence is reused across tag-lag retries: only the
  // package whose pins failed is ever re-fetched.
  assert.equal(lookupCounts.core, 1);
  assert.equal(lookupCounts.cli, 1);
  assert.equal(lookupCounts.mcp, 2);
});

test('npm probe children are bounded by the configured timeout', () => {
  const seen = [];
  const client = createReleaseRegistryClient({
    timeoutMs: 1234,
    execFileSyncImpl: (_command, _args, options) => { seen.push(options); return JSON.stringify('3.6.1'); },
  });
  assert.equal(client.viewVersion('@satori-code/core', '3.6.1'), '3.6.1');
  assert.equal(seen[0].timeout, 1234);

  const defaultSeen = [];
  const defaultClient = createReleaseRegistryClient({
    execFileSyncImpl: (_command, _args, options) => { defaultSeen.push(options); return JSON.stringify('3.6.1'); },
  });
  defaultClient.viewVersion('@satori-code/core', '3.6.1');
  assert.equal(defaultSeen[0].timeout, 30_000);
});

test('npm probe timeout may be a function of the remaining budget', () => {
  const seen = [];
  const values = [111, 222];
  const client = createReleaseRegistryClient({
    timeoutMs: () => values.shift() ?? 333,
    execFileSyncImpl: (_command, _args, options) => { seen.push(options.timeout); return JSON.stringify('3.6.1'); },
  });
  client.viewVersion('@satori-code/core', '3.6.1');
  client.viewVersion('@satori-code/core', '3.6.1');
  assert.deepEqual(seen, [111, 222]);
});

test('npm fallback lookup verifies the observed version identity explicitly', async () => {
  const versions = dynamicGraphVersions();
  const syncClient = {
    ...syncRegistryFake(versions),
    viewVersion: () => '0.0.0',
  };
  const client = createProductionReleaseRegistryHttpClient({
    env: { npm_config_https_proxy: 'http://proxy.invalid:8080' },
    registryClient: syncClient,
    fetchImpl: async () => { throw new Error('direct fetch must not be used'); },
  });
  await assert.rejects(
    client.lookupVersion({ packageName: RELEASE_PACKAGES.core.name, version: versions.core }),
    /unexpected version "0\.0\.0"/,
  );
});

test('production HTTP client probes effective npm config once and falls back with integrity', async () => {
  const versions = dynamicGraphVersions();
  const configCalls = [];
  let fetchCalls = 0;
  const execFileSyncImpl = (_command, args) => {
    configCalls.push(args[2]);
    if (args[2] === 'https-proxy') return 'http://proxy.invalid:8080\n';
    if (args[2] === 'registry') return `${PRODUCTION_NPM_REGISTRY}\n`;
    if (args[2] === 'strict-ssl') return 'true\n';
    return 'undefined\n';
  };
  const client = createProductionReleaseRegistryHttpClient({
    env: {},
    fetchImpl: async () => { fetchCalls += 1; throw new Error('direct fetch must not be used'); },
    registryClient: syncRegistryFake(versions),
    execFileSyncImpl,
  });
  const first = await client.lookupVersion({ packageName: RELEASE_PACKAGES.core.name, version: versions.core });
  assert.equal(first.integrity, 'sha512-core');
  assert.equal(first.diagnostics.transport, 'npm-fallback');
  assert.equal(first.sections.dependencies[RELEASE_PACKAGES.cbmExtractors.name], versions.cbmExtractors);
  const second = await client.lookupDistTag({ packageName: RELEASE_PACKAGES.cli.name, tag: 'latest' });
  assert.equal(second.version, versions.cli);
  assert.equal(fetchCalls, 0);
  assert.equal(configCalls.length, 9);
});

test('npm-fallback final verification does not repeat resolver calls', async () => {
  const versions = dynamicGraphVersions();
  const base = syncRegistryFake(versions);
  const counts = { viewVersion: 0, viewIntegrity: 0, viewDependencies: 0, viewManagedRuntime: 0 };
  const countingSync = {
    viewVersion: (...args) => { counts.viewVersion += 1; return base.viewVersion(...args); },
    viewDependencies: (...args) => { counts.viewDependencies += 1; return base.viewDependencies(...args); },
    viewManagedRuntime: (...args) => { counts.viewManagedRuntime += 1; return base.viewManagedRuntime(...args); },
    viewIntegrity: (...args) => { counts.viewIntegrity += 1; return base.viewIntegrity(...args); },
  };
  const httpClient = createProductionReleaseRegistryHttpClient({
    env: {},
    fetchImpl: async () => { throw new Error('direct fetch must not be used'); },
    registryClient: countingSync,
    execFileSyncImpl: (_command, args) => {
      if (args[2] === 'https-proxy') return 'http://proxy.invalid:8080\n';
      if (args[2] === 'registry') return `${PRODUCTION_NPM_REGISTRY}\n`;
      if (args[2] === 'strict-ssl') return 'true\n';
      return 'undefined\n';
    },
  });
  const result = await verifyReleaseRegistry({
    localVersions: versions,
    registryClient: countingSync,
    httpClient,
    attempts: 1,
  });
  assert.equal(result.verified, true);
  // One identity view per exact fallback lookup plus one latest-tag view
  // per package; the exact-version resolver confirmation is not repeated.
  assert.equal(counts.viewVersion, RELEASE_ORDER.length * 2);
  assert.equal(counts.viewIntegrity, RELEASE_ORDER.length);
});

test('registry client issues dist-tag add and rm against the production registry', () => {
  const calls = [];
  const client = createReleaseRegistryClient({
    execFileSyncImpl: (_command, args) => { calls.push(args); return ''; },
  });
  client.addDistTag('@satori-code/cli', '1.9.3', 'latest');
  client.removeDistTag('@satori-code/cli', 'staging-head');
  assert.deepEqual(calls[0].slice(0, -2), ['dist-tag', 'add', '@satori-code/cli@1.9.3', 'latest']);
  assert.deepEqual(calls[1].slice(0, -2), ['dist-tag', 'rm', '@satori-code/cli', 'staging-head']);
  for (const args of calls) assert.deepEqual(args.slice(-2), ['--registry', PRODUCTION_NPM_REGISTRY]);
});

test('dist-tag promotion requires npm 11.21+ (11.x) or 12.2+ (12.x)', () => {
  const withVersion = (version) => () => `${version}\n`;
  for (const version of ['11.21.0', '11.99.0', '12.2.0', '12.5.1', '13.0.0']) {
    assert.equal(assertNpmCliSupportsDistTagPromotion({ execFileSyncImpl: withVersion(version) }), version);
  }
  for (const version of ['10.9.0', '11.20.9', '12.1.0']) {
    assert.throws(
      () => assertNpmCliSupportsDistTagPromotion({ execFileSyncImpl: withVersion(version) }),
      /does not support OIDC dist-tag management/,
    );
  }
  assert.throws(
    () => assertNpmCliSupportsDistTagPromotion({ execFileSyncImpl: () => { throw new Error('boom'); } }),
    /Cannot verify npm CLI version/,
  );
});

test('HTTP final verification stops initiating probes after the deadline (fake clock)', async () => {
  const versions = dynamicGraphVersions();
  let now = 0;
  let lookups = 0;
  const httpClient = {
    async lookupVersion({ packageName, version }) {
      lookups += 1;
      now += 600;
      const key = RELEASE_ORDER.find((candidate) => RELEASE_PACKAGES[candidate].name === packageName);
      return {
        packageName,
        version,
        integrity: `sha512-${key}`,
        sections: snapshotSectionsFor(key, versions),
        diagnostics: { status: 200, durationMs: 600, attempts: 1, cache: {} },
      };
    },
    async lookupDistTag({ packageName }) {
      const key = RELEASE_ORDER.find((candidate) => RELEASE_PACKAGES[candidate].name === packageName);
      return { packageName, tag: 'latest', version: versions[key], diagnostics: {} };
    },
  };
  await assert.rejects(
    verifyReleaseRegistry({
      localVersions: versions,
      registryClient: syncRegistryFake(versions),
      httpClient,
      deadlineMs: 1000,
      retryDelayMs: 0,
      nowImpl: () => now,
      sleepImpl: async () => { now += 1; },
    }),
    /Release registry verification failed:.*deadline of 1000ms exceeded/,
  );
  // Two 600ms exact probes exhaust the 1000ms budget; no further package
  // probes are initiated in the multi-package pass.
  assert.equal(lookups, 2);
});
