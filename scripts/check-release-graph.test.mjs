import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { checkReleaseGraph } from './check-release-graph.mjs';

function createWorkspace(files) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-check-'));
  for (const [relative, content] of Object.entries(files)) {
    const absolute = path.join(cwd, relative);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, typeof content === 'string' ? content : JSON.stringify(content));
  }
  return cwd;
}

function sourceCoreManifest(version = '3.6.0') {
  return {
    name: '@satori-code/core',
    version,
    dependencies: { '@satori-code/cbm-extractors': 'workspace:*', '@satori-code/language-runtime': 'workspace:*', '@lancedb/lancedb': '0.31.0', 'oxc-parser': '0.139.0' },
    optionalDependencies: { '@satori-code/native-linux-x64': 'workspace:*', '@satori-code/native-linux-arm64': 'workspace:*' },
  };
}

function sourceCbmManifest(version = '0.1.0') {
  return {
    name: '@satori-code/cbm-extractors',
    version,
    dependencies: {},
  };
}

function sourceNativeManifest(name, version = '0.1.0') {
  return { name, version, dependencies: {} };
}

function sourceLanguageRuntimeManifest(version = '0.1.0') {
  return {
    name: '@satori-code/language-runtime',
    version,
    dependencies: {},
  };
}

function sourceMcpManifest(version = '6.8.0') {
  return {
    name: '@satori-code/mcp',
    version,
    dependencies: {
      '@satori-code/core': 'workspace:*',
      '@huggingface/tokenizers': '0.2.0',
      'onnxruntime-node': '1.19.2',
    },
  };
}

function sourceCliManifest(version = '1.9.0', core = '3.6.0', mcp = '6.8.0') {
  return {
    name: '@satori-code/cli',
    version,
    dependencies: {},
    satoriManagedRuntime: {
      mcp,
      core,
      cbmExtractors: '0.1.0',
      languageRuntime: '0.1.0',
      nativeLinuxX64: '0.1.0',
      nativeLinuxArm64: '0.1.0',
      lanceDb: '0.31.0',
      oxcParser: '0.139.0',
      lateOn: { tokenizers: '0.2.0', onnxruntimeNode: '1.19.2' },
    },
  };
}

function standardWorkspace() {
  return createWorkspace({
    'packages/cbm-extractors/package.json': sourceCbmManifest(),
    'packages/language-runtime/package.json': sourceLanguageRuntimeManifest(),
    'packages/native-linux-x64/package.json': sourceNativeManifest('@satori-code/native-linux-x64'),
    'packages/native-linux-arm64/package.json': sourceNativeManifest('@satori-code/native-linux-arm64'),
    'packages/core/package.json': {
      name: '@satori-code/core',
      version: '3.6.0',
      dependencies: { '@satori-code/cbm-extractors': 'workspace:*', '@satori-code/language-runtime': 'workspace:*', '@lancedb/lancedb': '0.31.0', 'oxc-parser': '0.139.0' },
      optionalDependencies: { '@satori-code/native-linux-x64': 'workspace:*', '@satori-code/native-linux-arm64': 'workspace:*' },
    },
    'packages/mcp/package.json': {
      name: '@satori-code/mcp',
      version: '6.8.0',
      dependencies: {
        '@satori-code/core': 'workspace:*',
        '@huggingface/tokenizers': '0.2.0',
        'onnxruntime-node': '1.19.2',
      },
    },
    'packages/cli/package.json': {
      name: '@satori-code/cli',
      version: '1.9.0',
      dependencies: {},
      satoriManagedRuntime: {
        mcp: '6.8.0',
        core: '3.6.0',
        cbmExtractors: '0.1.0',
        languageRuntime: '0.1.0',
        nativeLinuxX64: '0.1.0',
        nativeLinuxArm64: '0.1.0',
        lanceDb: '0.31.0',
        oxcParser: '0.139.0',
        lateOn: { tokenizers: '0.2.0', onnxruntimeNode: '1.19.2' },
      },
    },
    'server.json': { version: '6.8.0' },
  });
}

function snapshotFor(manifestJson) {
  const content = JSON.stringify(manifestJson);
  return Object.freeze([
    Object.freeze({
      path: 'package.json',
      sha256: crypto.createHash('sha256').update(content).digest('hex'),
      executable: false,
      sizeBytes: content.length,
    }),
  ]);
}

function localManifests() {
  return {
    cbmExtractors: { name: '@satori-code/cbm-extractors', version: '0.1.0', dependencies: {} },
    languageRuntime: { name: '@satori-code/language-runtime', version: '0.1.0', dependencies: {} },
    nativeLinuxX64: { name: '@satori-code/native-linux-x64', version: '0.1.0', dependencies: {} },
    nativeLinuxArm64: { name: '@satori-code/native-linux-arm64', version: '0.1.0', dependencies: {} },
    core: {
      name: '@satori-code/core', version: '3.6.0',
      dependencies: { '@satori-code/cbm-extractors': '0.1.0', '@satori-code/language-runtime': '0.1.0' },
      optionalDependencies: { '@satori-code/native-linux-x64': '0.1.0', '@satori-code/native-linux-arm64': '0.1.0' },
    },
    mcp: { name: '@satori-code/mcp', version: '6.8.0', dependencies: { '@satori-code/core': '3.6.0' } },
    cli: {
      name: '@satori-code/cli',
      version: '1.9.0',
      dependencies: {},
      satoriManagedRuntime: {
        core: '3.6.0', mcp: '6.8.0', cbmExtractors: '0.1.0', languageRuntime: '0.1.0',
        nativeLinuxX64: '0.1.0', nativeLinuxArm64: '0.1.0',
      },
    },
  };
}

function defaultPackLocal() {
  const manifests = localManifests();
  return ({ packageName, workDirectory }) => {
    const key = { '@satori-code/cbm-extractors': 'cbmExtractors', '@satori-code/language-runtime': 'languageRuntime', '@satori-code/native-linux-x64': 'nativeLinuxX64', '@satori-code/native-linux-arm64': 'nativeLinuxArm64', '@satori-code/core': 'core', '@satori-code/mcp': 'mcp', '@satori-code/cli': 'cli' }[packageName];
    fs.mkdirSync(workDirectory, { recursive: true });
    const tarballPath = path.join(workDirectory, `${key}.tgz`);
    fs.writeFileSync(tarballPath, JSON.stringify(manifests[key]));
    return { manifest: manifests[key], snapshot: snapshotFor(manifests[key]), tarballPath };
  };
}

const VERSION_BY_NAME = Object.freeze({
  '@satori-code/cbm-extractors': '0.1.0',
  '@satori-code/language-runtime': '0.1.0',
  '@satori-code/native-linux-x64': '0.1.0',
  '@satori-code/native-linux-arm64': '0.1.0',
  '@satori-code/core': '3.6.0',
  '@satori-code/mcp': '6.8.0',
  '@satori-code/cli': '1.9.0',
});

function defaultRegistryVersions(publishedByName) {
  return (packageName) => {
    if (!Object.prototype.hasOwnProperty.call(publishedByName, packageName)) {
      return [];
    }
    return [VERSION_BY_NAME[packageName]];
  };
}

function stubFetch(publishedByName) {
  return ({ packageName, version }) => {
    const entry = publishedByName[packageName];
    if (entry === undefined) {
      return { status: 'unpublished' };
    }
    if (entry === null) {
      throw new Error(`registry unavailable for ${packageName}`);
    }
    return {
      status: 'published',
      version,
      snapshot: entry.packedSnapshot,
      manifest: entry.packedManifest,
    };
  };
}

async function runCheck(options = {}) {
  const lines = [];
  const tempRoot = options.tempRoot || fs.mkdtempSync(path.join(os.tmpdir(), 'satori-check-tmp-'));
  const publishedByName = options.publishedByName || {};
  const result = await checkReleaseGraph({
    cwd: options.cwd,
    tempRoot,
    output: (line) => lines.push(line),
    packLocalImpl: options.packLocalImpl || defaultPackLocal(),
    fetchPublishedImpl: options.fetchPublishedImpl || stubFetch(publishedByName),
    listPublishedStableVersionsImpl: options.listPublishedStableVersionsImpl
      || defaultRegistryVersions(publishedByName),
    keepTempDirectory: options.keepTempDirectory,
    ...(options.existingTarballs ? { existingTarballs: options.existingTarballs } : {}),
    ...(options.expectedCommit ? { expectedCommit: options.expectedCommit } : {}),
  });
  return { result, lines, tempRoot };
}

async function captureInvalidCheck(options = {}) {
  const lines = [];
  const tempRoot = options.tempRoot || fs.mkdtempSync(path.join(os.tmpdir(), 'satori-check-tmp-'));
  const publishedByName = options.publishedByName || {};
  const base = {
    cwd: options.cwd,
    tempRoot,
    output: (line) => lines.push(line),
    packLocalImpl: options.packLocalImpl || defaultPackLocal(),
    fetchPublishedImpl: options.fetchPublishedImpl || stubFetch(publishedByName),
    listPublishedStableVersionsImpl: options.listPublishedStableVersionsImpl
      || defaultRegistryVersions(publishedByName),
  };
  let error = null;
  try {
    await checkReleaseGraph(base);
  } catch (caught) {
    error = caught;
  }
  return { error, lines, tempRoot };
}

function packLocalFrom(manifestsByName) {
  return ({ packageName }) => ({
    manifest: manifestsByName[packageName],
    snapshot: snapshotFor(manifestsByName[packageName]),
  });
}

function rowFor(lines, name) {
  return lines.find((line) => line.startsWith(name));
}

function remainingTempChildren(tempRoot) {
  return fs.readdirSync(tempRoot).filter((name) => name.startsWith('satori-release-check-'));
}

test('all packages unpublished succeeds', async () => {
  const cwd = standardWorkspace();
  const { result, lines, tempRoot } = await runCheck({ cwd });
  assert.equal(result.valid, true);
  assert.equal(result.packages.cbmExtractors.status, 'unpublished');
  assert.equal(result.packages.languageRuntime.status, 'unpublished');
  assert.equal(result.packages.nativeLinuxX64.status, 'unpublished');
  assert.equal(result.packages.nativeLinuxArm64.status, 'unpublished');
  assert.equal(result.packages.core.status, 'unpublished');
  assert.equal(result.packages.mcp.status, 'unpublished');
  assert.equal(result.packages.cli.status, 'unpublished');
  assert.deepEqual(result.invalidPackages, []);
  assert.equal(lines[lines.length - 1], 'Release graph valid.');
  assert.equal(remainingTempChildren(tempRoot).length, 0);
});

test('published-identical Core plus unpublished MCP/CLI succeeds', async () => {
  const cwd = standardWorkspace();
  const coreManifest = localManifests().core;
  const { result, lines } = await runCheck({
    cwd,
    publishedByName: {
      '@satori-code/core': {
        packedSnapshot: snapshotFor(coreManifest),
        packedManifest: coreManifest,
      },
    },
  });
  assert.equal(result.packages.core.status, 'published-identical');
  assert.equal(result.packages.mcp.status, 'unpublished');
  assert.equal(result.packages.cli.status, 'unpublished');
  assert.equal(result.valid, true);
  assert.equal(lines[lines.length - 1], 'Release graph valid.');
});

test('unpublished local version must be newer than the registry maximum', async () => {
  const cwd = standardWorkspace();
  const { error, lines } = await captureInvalidCheck({
    cwd,
    listPublishedStableVersionsImpl: (packageName) => (
      packageName === '@satori-code/core' ? ['3.7.0'] : []
    ),
  });
  assert.match(error?.message || '', /Release graph invalid/);
  assert.match(rowFor(lines, '@satori-code/core'), /non-monotonic-version/);
  assert.equal(lines.some((line) => /registry maximum 3\.7\.0/.test(line)), true);
});

test('published-identical local version cannot trail the registry maximum', async () => {
  const cwd = standardWorkspace();
  const coreManifest = localManifests().core;
  const { error, lines } = await captureInvalidCheck({
    cwd,
    publishedByName: {
      '@satori-code/core': {
        packedSnapshot: snapshotFor(coreManifest),
        packedManifest: coreManifest,
      },
    },
    listPublishedStableVersionsImpl: (packageName) => (
      packageName === '@satori-code/core' ? ['3.6.0', '3.7.0'] : []
    ),
  });
  assert.match(error?.message || '', /Release graph invalid/);
  assert.match(rowFor(lines, '@satori-code/core'), /superseded-version/);
});

test('stale Core fails', async () => {
  const cwd = standardWorkspace();
  const coreManifest = localManifests().core;
  const publishedManifest = { ...coreManifest, version: '3.6.0', dependencies: { extra: '1.0.0' } };
  await assert.rejects(
    runCheck({
      cwd,
      publishedByName: {
        '@satori-code/core': {
          packedSnapshot: snapshotFor(publishedManifest),
          packedManifest: publishedManifest,
        },
      },
    }),
    /Release graph invalid\./
  );
});

test('Core identical but MCP stale through changed Core pin fails', async () => {
  const cwd = standardWorkspace();
  const manifests = localManifests();
  const publishedMcp = { ...manifests.mcp, dependencies: { '@satori-code/core': '3.5.0' } };
  await assert.rejects(
    runCheck({
      cwd,
      publishedByName: {
        '@satori-code/core': { packedSnapshot: snapshotFor(manifests.core), packedManifest: manifests.core },
        '@satori-code/mcp': { packedSnapshot: snapshotFor(publishedMcp), packedManifest: publishedMcp },
      },
    }),
    /Release graph invalid\./
  );
});

test('CLI stale through changed MCP target fails', async () => {
  const cwd = standardWorkspace();
  const manifests = localManifests();
  const publishedCli = { ...manifests.cli, satoriManagedRuntime: { core: '3.6.0', mcp: '6.7.0', cbmExtractors: '0.1.0', languageRuntime: '0.1.0', nativeLinuxX64: '0.1.0', nativeLinuxArm64: '0.1.0' } };
  const failed = await runCheck({
    cwd,
    publishedByName: {
      '@satori-code/core': { packedSnapshot: snapshotFor(manifests.core), packedManifest: manifests.core },
      '@satori-code/mcp': { packedSnapshot: snapshotFor(manifests.mcp), packedManifest: manifests.mcp },
      '@satori-code/cli': { packedSnapshot: snapshotFor(publishedCli), packedManifest: publishedCli },
    },
  }).then(() => false).catch(() => true);
  assert.equal(failed, true);
});

test('server.json mismatch fails before registry lookup', async () => {
  const cwd = createWorkspace({
    'packages/cbm-extractors/package.json': sourceCbmManifest(),
    'packages/language-runtime/package.json': sourceLanguageRuntimeManifest(),
    'packages/native-linux-x64/package.json': sourceNativeManifest('@satori-code/native-linux-x64'),
    'packages/native-linux-arm64/package.json': sourceNativeManifest('@satori-code/native-linux-arm64'),
    'packages/core/package.json': sourceCoreManifest(),
    'packages/mcp/package.json': sourceMcpManifest(),
    'packages/cli/package.json': sourceCliManifest(),
    'server.json': { version: '6.7.0' },
  });
  let packCalls = 0;
  const packLocalImpl = (input) => {
    packCalls += 1;
    return defaultPackLocal()(input);
  };
  await assert.rejects(
    checkReleaseGraph({ cwd, packLocalImpl, fetchPublishedImpl: () => assert.fail('registry must not be queried') }),
    /server\.json version/
  );
  assert.equal(packCalls, 0);
});

test('registry failure fails closed', async () => {
  const cwd = standardWorkspace();
  await assert.rejects(
    runCheck({ cwd, publishedByName: { '@satori-code/core': null } }),
    /registry unavailable for @satori-code\/core/
  );
});

test('deterministic package ordering in report output', async () => {
  const cwd = standardWorkspace();
  const { lines } = await runCheck({ cwd });
  const cbmRow = lines.findIndex((line) => line.startsWith('@satori-code/cbm-extractors'));
  const languageRuntimeRow = lines.findIndex((line) => line.startsWith('@satori-code/language-runtime'));
  const coreRow = lines.findIndex((line) => line.startsWith('@satori-code/core'));
  const mcpRow = lines.findIndex((line) => line.startsWith('@satori-code/mcp'));
  const cliRow = lines.findIndex((line) => line.startsWith('@satori-code/cli'));
  assert.ok(cbmRow >= 0 && languageRuntimeRow > cbmRow && coreRow > languageRuntimeRow && mcpRow > coreRow && cliRow > mcpRow);
  const graphHeader = lines.findIndex((line) => line === 'Packed release graph');
  assert.deepEqual(lines.slice(graphHeader + 1, graphHeader + 12), [
    '@satori-code/core dependency -> @satori-code/cbm-extractors@0.1.0',
    '@satori-code/core dependency -> @satori-code/language-runtime@0.1.0',
    '@satori-code/core dependency -> @satori-code/native-linux-x64@0.1.0',
    '@satori-code/core dependency -> @satori-code/native-linux-arm64@0.1.0',
    '@satori-code/mcp dependency -> @satori-code/core@3.6.0',
    '@satori-code/cli managed runtime -> @satori-code/mcp@6.8.0',
    '@satori-code/cli managed runtime -> @satori-code/core@3.6.0',
    '@satori-code/cli managed runtime -> @satori-code/native-linux-arm64@0.1.0',
    '@satori-code/cli managed runtime -> @satori-code/native-linux-x64@0.1.0',
    '@satori-code/cli managed runtime -> @satori-code/language-runtime@0.1.0',
    '@satori-code/cli managed runtime -> @satori-code/cbm-extractors@0.1.0',
  ]);
});

test('temporary directories are removed on success', async () => {
  const cwd = standardWorkspace();
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-check-tmp-'));
  await runCheck({ cwd, tempRoot });
  assert.equal(remainingTempChildren(tempRoot).length, 0);
});

test('temporary directories are removed on failure', async () => {
  const cwd = standardWorkspace();
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-check-tmp-'));
  const manifests = localManifests();
  const publishedCli = { ...manifests.cli, satoriManagedRuntime: { core: '3.6.0', mcp: '6.7.0', cbmExtractors: '0.1.0', languageRuntime: '0.1.0', nativeLinuxX64: '0.1.0', nativeLinuxArm64: '0.1.0' } };
  await assert.rejects(
    runCheck({
      cwd,
      tempRoot,
      publishedByName: {
        '@satori-code/core': { packedSnapshot: snapshotFor(manifests.core), packedManifest: manifests.core },
        '@satori-code/mcp': { packedSnapshot: snapshotFor(manifests.mcp), packedManifest: manifests.mcp },
        '@satori-code/cli': { packedSnapshot: snapshotFor(publishedCli), packedManifest: publishedCli },
      },
    }),
    /Release graph invalid\./
  );
  assert.equal(remainingTempChildren(tempRoot).length, 0);
});

test('kept verification directory retains the exact verified tarballs', async () => {
  const cwd = standardWorkspace();
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-check-tmp-'));
  const { result } = await runCheck({ cwd, tempRoot, keepTempDirectory: true });
  assert.equal(result.valid, true);
  assert.ok(remainingTempChildren(tempRoot).length > 0);
  for (const key of ['cbmExtractors', 'languageRuntime', 'core', 'mcp', 'cli']) {
    assert.ok(fs.existsSync(result.tarballs[key]), `${key} tarball must exist on disk`);
    assert.ok(result.tarballs[key].startsWith(result.tempDirectory), `${key} tarball must live in the verification temp directory`);
  }
  fs.rmSync(result.tempDirectory, { recursive: true, force: true });
  assert.equal(remainingTempChildren(tempRoot).length, 0);
});

test('ordinary verification does not return deleted temporary paths', async () => {
  const cwd = standardWorkspace();
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-check-tmp-'));
  const { result } = await runCheck({ cwd, tempRoot });
  assert.equal(Object.hasOwn(result, 'tarballs'), false);
  assert.equal(Object.hasOwn(result, 'tempDirectory'), false);
  assert.equal(remainingTempChildren(tempRoot).length, 0);
});

test('failed verification removes its temp directory even when keeping was requested', async () => {
  const cwd = standardWorkspace();
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-check-tmp-'));
  const manifests = localManifests();
  const publishedCli = { ...manifests.cli, satoriManagedRuntime: { core: '3.6.0', mcp: '6.7.0', cbmExtractors: '0.1.0', languageRuntime: '0.1.0', nativeLinuxX64: '0.1.0', nativeLinuxArm64: '0.1.0' } };
  await assert.rejects(
    runCheck({
      cwd,
      tempRoot,
      keepTempDirectory: true,
      publishedByName: {
        '@satori-code/core': { packedSnapshot: snapshotFor(manifests.core), packedManifest: manifests.core },
        '@satori-code/mcp': { packedSnapshot: snapshotFor(manifests.mcp), packedManifest: manifests.mcp },
        '@satori-code/cli': { packedSnapshot: snapshotFor(publishedCli), packedManifest: publishedCli },
      },
    }),
    /Release graph invalid\./
  );
  assert.equal(remainingTempChildren(tempRoot).length, 0);
});

test('Core change cannot silently reuse already-published downstream versions', async () => {
  const cwd = createWorkspace({
    'packages/cbm-extractors/package.json': sourceCbmManifest(),
    'packages/language-runtime/package.json': sourceLanguageRuntimeManifest(),
    'packages/native-linux-x64/package.json': sourceNativeManifest('@satori-code/native-linux-x64'),
    'packages/native-linux-arm64/package.json': sourceNativeManifest('@satori-code/native-linux-arm64'),
    'packages/core/package.json': sourceCoreManifest('3.6.0'),
    'packages/mcp/package.json': sourceMcpManifest('6.7.0'),
    'packages/cli/package.json': sourceCliManifest('1.8.0', '3.6.0', '6.7.0'),
    'server.json': { version: '6.7.0' },
  });
  const localByName = {
    '@satori-code/cbm-extractors': { name: '@satori-code/cbm-extractors', version: '0.1.0', dependencies: {} },
    '@satori-code/language-runtime': { name: '@satori-code/language-runtime', version: '0.1.0', dependencies: {} },
    '@satori-code/native-linux-x64': { name: '@satori-code/native-linux-x64', version: '0.1.0', dependencies: {} },
    '@satori-code/native-linux-arm64': { name: '@satori-code/native-linux-arm64', version: '0.1.0', dependencies: {} },
    '@satori-code/core': {
      name: '@satori-code/core', version: '3.6.0',
      dependencies: { '@satori-code/cbm-extractors': '0.1.0', '@satori-code/language-runtime': '0.1.0' },
      optionalDependencies: { '@satori-code/native-linux-x64': '0.1.0', '@satori-code/native-linux-arm64': '0.1.0' },
    },
    '@satori-code/mcp': {
      name: '@satori-code/mcp',
      version: '6.7.0',
      dependencies: { '@satori-code/core': '3.6.0' },
    },
    '@satori-code/cli': {
      name: '@satori-code/cli',
      version: '1.8.0',
      dependencies: {},
      satoriManagedRuntime: { core: '3.6.0', mcp: '6.7.0', cbmExtractors: '0.1.0', languageRuntime: '0.1.0', nativeLinuxX64: '0.1.0', nativeLinuxArm64: '0.1.0' },
    },
  };
  const publishedMcp = { ...localByName['@satori-code/mcp'], dependencies: { '@satori-code/core': '3.5.0' } };
  const publishedCli = {
    ...localByName['@satori-code/cli'],
    satoriManagedRuntime: { core: '3.5.0', mcp: '6.7.0', cbmExtractors: '0.1.0', languageRuntime: '0.1.0', nativeLinuxX64: '0.1.0', nativeLinuxArm64: '0.1.0' },
  };
  const { error, lines, tempRoot } = await captureInvalidCheck({
    cwd,
    packLocalImpl: packLocalFrom(localByName),
    publishedByName: {
      '@satori-code/mcp': { packedSnapshot: snapshotFor(publishedMcp), packedManifest: publishedMcp },
      '@satori-code/cli': { packedSnapshot: snapshotFor(publishedCli), packedManifest: publishedCli },
    },
  });
  assert.match(error.message, /Release graph invalid\./);
  assert.match(rowFor(lines, '@satori-code/core'), /unpublished/);
  assert.match(rowFor(lines, '@satori-code/mcp'), /stale-version/);
  assert.match(rowFor(lines, '@satori-code/cli'), /stale-version/);
  assert.equal(remainingTempChildren(tempRoot).length, 0);
});

test('MCP change cannot silently reuse an already-published CLI version', async () => {
  const cwd = createWorkspace({
    'packages/cbm-extractors/package.json': sourceCbmManifest(),
    'packages/language-runtime/package.json': sourceLanguageRuntimeManifest(),
    'packages/native-linux-x64/package.json': sourceNativeManifest('@satori-code/native-linux-x64'),
    'packages/native-linux-arm64/package.json': sourceNativeManifest('@satori-code/native-linux-arm64'),
    'packages/core/package.json': sourceCoreManifest('3.6.0'),
    'packages/mcp/package.json': sourceMcpManifest('6.8.0'),
    'packages/cli/package.json': sourceCliManifest('1.8.0', '3.6.0', '6.8.0'),
    'server.json': { version: '6.8.0' },
  });
  const localByName = {
    '@satori-code/cbm-extractors': { name: '@satori-code/cbm-extractors', version: '0.1.0', dependencies: {} },
    '@satori-code/language-runtime': { name: '@satori-code/language-runtime', version: '0.1.0', dependencies: {} },
    '@satori-code/native-linux-x64': { name: '@satori-code/native-linux-x64', version: '0.1.0', dependencies: {} },
    '@satori-code/native-linux-arm64': { name: '@satori-code/native-linux-arm64', version: '0.1.0', dependencies: {} },
    '@satori-code/core': {
      name: '@satori-code/core', version: '3.6.0',
      dependencies: { '@satori-code/cbm-extractors': '0.1.0', '@satori-code/language-runtime': '0.1.0' },
      optionalDependencies: { '@satori-code/native-linux-x64': '0.1.0', '@satori-code/native-linux-arm64': '0.1.0' },
    },
    '@satori-code/mcp': {
      name: '@satori-code/mcp',
      version: '6.8.0',
      dependencies: { '@satori-code/core': '3.6.0' },
    },
    '@satori-code/cli': {
      name: '@satori-code/cli',
      version: '1.8.0',
      dependencies: {},
      satoriManagedRuntime: {
        core: '3.6.0', mcp: '6.8.0', cbmExtractors: '0.1.0', languageRuntime: '0.1.0',
        nativeLinuxX64: '0.1.0', nativeLinuxArm64: '0.1.0',
      },
    },
  };
  const publishedCli = {
    ...localByName['@satori-code/cli'],
    satoriManagedRuntime: { core: '3.6.0', mcp: '6.7.0', cbmExtractors: '0.1.0', languageRuntime: '0.1.0', nativeLinuxX64: '0.1.0', nativeLinuxArm64: '0.1.0' },
  };
  const { error, lines, tempRoot } = await captureInvalidCheck({
    cwd,
    packLocalImpl: packLocalFrom(localByName),
    publishedByName: {
      '@satori-code/core': {
        packedSnapshot: snapshotFor(localByName['@satori-code/core']),
        packedManifest: localByName['@satori-code/core'],
      },
      '@satori-code/cli': { packedSnapshot: snapshotFor(publishedCli), packedManifest: publishedCli },
    },
  });
  assert.match(error.message, /Release graph invalid\./);
  assert.match(rowFor(lines, '@satori-code/core'), /published-identical/);
  assert.match(rowFor(lines, '@satori-code/mcp'), /unpublished/);
  assert.match(rowFor(lines, '@satori-code/cli'), /stale-version/);
  assert.equal(remainingTempChildren(tempRoot).length, 0);
});

test('CLI-only change skips unchanged upstream packages', async () => {
  const cwd = standardWorkspace();
  const manifests = localManifests();
  const { result, lines, tempRoot } = await runCheck({
    cwd,
    publishedByName: {
      '@satori-code/core': { packedSnapshot: snapshotFor(manifests.core), packedManifest: manifests.core },
      '@satori-code/mcp': { packedSnapshot: snapshotFor(manifests.mcp), packedManifest: manifests.mcp },
    },
  });
  assert.equal(result.valid, true);
  assert.equal(result.packages.core.status, 'published-identical');
  assert.equal(result.packages.mcp.status, 'published-identical');
  assert.equal(result.packages.cli.status, 'unpublished');
  assert.match(rowFor(lines, '@satori-code/core'), /skip/);
  assert.match(rowFor(lines, '@satori-code/mcp'), /skip/);
  assert.match(rowFor(lines, '@satori-code/cli'), /publish/);
  assert.equal(lines[lines.length - 1], 'Release graph valid.');
  assert.equal(remainingTempChildren(tempRoot).length, 0);
});

for (const mode of ['ETIMEDOUT', 'ECONNRESET', 'EAI_AGAIN', 'E401', 'malformed npm output']) {
  test(`registry failure ${mode} fails closed`, async () => {
    const cwd = standardWorkspace();
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-check-tmp-'));
    const { error, lines, tempRoot: usedRoot } = await captureInvalidCheck({
      cwd,
      tempRoot,
      fetchPublishedImpl: () => {
        throw new Error(`registry unavailable: ${mode}`);
      },
    });
    assert.equal(usedRoot, tempRoot);
    assert.match(error.message, new RegExp(mode));
    assert.equal(error.message.includes('unpublished'), false);
    assert.equal(remainingTempChildren(tempRoot).length, 0);
    assert.ok(lines.length === 0);
  });
}

test('report carries the registry integrity qualification verified', async () => {
  const cwd = standardWorkspace();
  const { result } = await runCheck({
    cwd,
    fetchPublishedImpl: (input) => (input.packageName === '@satori-code/core'
      ? {
        status: 'published',
        version: input.version,
        integrity: 'sha512-registry-core',
        snapshot: input.local.snapshot,
        manifest: input.local.manifest,
      }
      : { status: 'unpublished' }),
  });
  assert.equal(result.packages.core.status, 'published-identical');
  assert.equal(result.packages.core.registryIntegrity, 'sha512-registry-core');
  assert.equal(result.packages.mcp.registryIntegrity, null);
});

function writeExistingTarballs() {
  const tarDir = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-existing-tarballs-'));
  const manifests = localManifests();
  const sha256ByKey = {};
  for (const [key, manifest] of Object.entries(manifests)) {
    const root = fs.mkdtempSync(path.join(tarDir, 'pkg-'));
    fs.mkdirSync(path.join(root, 'package'), { recursive: true });
    fs.writeFileSync(path.join(root, 'package', 'package.json'), JSON.stringify(manifest));
    fs.writeFileSync(path.join(root, 'package', 'index.js'), 'export {};\n');
    const file = `${manifest.name.replace(/^@/, '').replace('/', '-')}-${manifest.version}.tgz`;
    execFileSync('tar', ['-czf', path.join(tarDir, file), '-C', root, 'package']);
    sha256ByKey[key] = crypto.createHash('sha256').update(fs.readFileSync(path.join(tarDir, file))).digest('hex');
  }
  return { tarDir, sha256ByKey, manifests };
}

test('existing candidate mode requires a valid SHA-256 digest for every package', async () => {
  const cwd = standardWorkspace();
  const { tarDir, sha256ByKey } = writeExistingTarballs();
  const noPack = () => { throw new Error('must not repack'); };
  await assert.rejects(runCheck({
    cwd,
    packLocalImpl: noPack,
    fetchPublishedImpl: () => ({ status: 'unpublished' }),
    existingTarballs: { dir: tarDir },
  }), /no valid SHA-256 digest/);
  await assert.rejects(runCheck({
    cwd,
    packLocalImpl: noPack,
    fetchPublishedImpl: () => ({ status: 'unpublished' }),
    existingTarballs: { dir: tarDir, sha256ByKey: { ...sha256ByKey, core: '' } },
  }), /no valid SHA-256 digest/);
  await assert.rejects(runCheck({
    cwd,
    packLocalImpl: noPack,
    fetchPublishedImpl: () => ({ status: 'unpublished' }),
    existingTarballs: { dir: tarDir, sha256ByKey: { ...sha256ByKey, core: 'not-a-digest' } },
  }), /no valid SHA-256 digest/);
});
