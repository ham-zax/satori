import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  computeCoreNormalConcurrency,
  computeHeavyConcurrency,
  computeNormalConcurrency,
  computePackageWitnesses,
  discoverCoreTestFiles,
  PACKAGE_INPUT_MATCHERS,
  readWitnessCache,
  shouldUseCache,
  splitParallelPackageConcurrency,
  writeWitnessCache,
} from './run-tests.mjs';

const GIB = 1024 ** 3;

test('computeHeavyConcurrency bounds concurrency by both CPUs and RAM', () => {
  // 4-vCPU / 16 GiB CI runner -> c=3
  assert.equal(computeHeavyConcurrency({ cpus: 4, totalMemoryBytes: 16 * GIB, envValue: '' }), 3);
  // 16-vCPU / 9.7 GiB WSL -> c=5 with headroom for the host
  assert.equal(computeHeavyConcurrency({ cpus: 16, totalMemoryBytes: 9.7 * GIB, envValue: '' }), 5);
  // 16-vCPU / 32 GiB workstation -> capped at 9 heavy files
  assert.equal(computeHeavyConcurrency({ cpus: 16, totalMemoryBytes: 32 * GIB, fileCount: 9, envValue: '' }), 9);
  // Explicit env override wins (still capped at heavy file count)
  assert.equal(computeHeavyConcurrency({ cpus: 4, totalMemoryBytes: 4 * GIB, envValue: '5' }), 5);
  assert.equal(computeHeavyConcurrency({ cpus: 4, totalMemoryBytes: 4 * GIB, fileCount: 9, envValue: '99' }), 9);
});

test('computeNormalConcurrency scales cleanly across CI and workstations', () => {
  assert.equal(computeNormalConcurrency({ cpus: 4, totalMemoryBytes: 16 * GIB, envValue: '' }), 4);
  assert.equal(computeNormalConcurrency({ cpus: 16, totalMemoryBytes: 32 * GIB, envValue: '' }), 12);
  assert.equal(computeNormalConcurrency({ cpus: 16, totalMemoryBytes: 9.7 * GIB, envValue: '' }), 5);
  assert.equal(computeNormalConcurrency({ cpus: 16, totalMemoryBytes: 2 * GIB, envValue: '' }), 1);
  assert.equal(computeNormalConcurrency({ cpus: 16, envValue: '6' }), 6);
  assert.deepEqual(splitParallelPackageConcurrency(12), { mcp: 8, cli: 4 });
  assert.deepEqual(splitParallelPackageConcurrency(4), { mcp: 3, cli: 1 });
  assert.deepEqual(splitParallelPackageConcurrency(5), { mcp: 3, cli: 2 });
  assert.deepEqual(splitParallelPackageConcurrency(2), { mcp: 1, cli: 1 });
  assert.equal(computeCoreNormalConcurrency({ cpus: 4, totalMemoryBytes: 16 * GIB, envValue: '' }), 4);
  assert.equal(computeCoreNormalConcurrency({ cpus: 16, totalMemoryBytes: 9.7 * GIB, envValue: '' }), 5);
  assert.equal(computeCoreNormalConcurrency({ cpus: 16, totalMemoryBytes: 32 * GIB, envValue: '' }), 10);
  assert.equal(computeCoreNormalConcurrency({ cpus: 16, totalMemoryBytes: Math.round(9.7 * GIB), envValue: '8' }), 8);
});

test('the Core suite patterns partition all test files and discover new heavy sync cases', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-core-suite-test-'));
  try {
    const files = [
      'src/generation/index-equivalence-sync-new.test.ts',
      'src/generation/index-equivalence-toggles.test.ts',
      'src/generation/index-equivalence-toggles-partial-builds.test.ts',
      'src/generation/typescript-semantic-publication.test.ts',
      'src/generation/typescript-semantic-publication-interop.test.ts',
      'src/generation/core-other.test.ts',
      'src/core/root.test.ts',
    ];
    for (const file of files) {
      const absolute = path.join(cwd, file);
      fs.mkdirSync(path.dirname(absolute), { recursive: true });
      fs.writeFileSync(absolute, '');
    }
    const suites = discoverCoreTestFiles(cwd);
    assert.deepEqual(suites.heavy, files.slice(0, 5).sort());
    assert.deepEqual(suites.normal, files.slice(5).sort());
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('shouldUseCache disables caching on CI, --no-cache, or SATORI_TEST_CACHE=0', () => {
  assert.equal(shouldUseCache({ argv: [], env: {} }), true);
  assert.equal(shouldUseCache({ argv: ['--no-cache'], env: {} }), false);
  assert.equal(shouldUseCache({ argv: [], env: { CI: 'true' } }), false);
  assert.equal(shouldUseCache({ argv: [], env: { CI: '1' } }), false);
  assert.equal(shouldUseCache({ argv: [], env: { CI: 'false' } }), true);
  assert.equal(shouldUseCache({ argv: [], env: { SATORI_TEST_CACHE: '0' } }), false);
});

test('package input matchers enforce dependency boundaries and cross-package test reads', () => {
  // Editing mcp/src invalidates mcp and cli, NOT core.
  assert.equal(PACKAGE_INPUT_MATCHERS.core('packages/mcp/src/index.ts'), false);
  assert.equal(PACKAGE_INPUT_MATCHERS.mcp('packages/mcp/src/index.ts'), true);
  assert.equal(PACKAGE_INPUT_MATCHERS.cli('packages/mcp/src/index.ts'), true);

  // Editing core/src invalidates all three.
  assert.equal(PACKAGE_INPUT_MATCHERS.core('packages/core/src/index.ts'), true);
  assert.equal(PACKAGE_INPUT_MATCHERS.mcp('packages/core/src/index.ts'), true);
  assert.equal(PACKAGE_INPUT_MATCHERS.cli('packages/core/src/index.ts'), true);

  // Cross-package reads: potion assets in mcp are read by core tests.
  assert.equal(PACKAGE_INPUT_MATCHERS.core('packages/mcp/assets/potion/linux-x64/manifest.json'), true);
  // phase9-architecture-boundary.test.ts in mcp scans packages/cli/src.
  assert.equal(PACKAGE_INPUT_MATCHERS.core('packages/cli/src/index.ts'), false);
  assert.equal(PACKAGE_INPUT_MATCHERS.mcp('packages/cli/src/index.ts'), true);
  assert.equal(PACKAGE_INPUT_MATCHERS.cli('packages/cli/src/index.ts'), true);
  // Docs outside packages invalidate none of the unit suites.
  assert.equal(PACKAGE_INPUT_MATCHERS.core('docs/README.md'), false);
  assert.equal(PACKAGE_INPUT_MATCHERS.mcp('docs/README.md'), false);
  assert.equal(PACKAGE_INPUT_MATCHERS.cli('docs/README.md'), false);
});

test('computePackageWitnesses detects uncommitted, untracked, and env mutations and ignores unrelated edits', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-witness-test-'));
  try {
    const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
    git('init', '-q');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'Test');

    const write = (rel, content) => {
      const full = path.join(repo, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    };
    write('package.json', '{"name":"fixture"}\n');
    write('packages/core/src/a.ts', 'export const a = 1;\n');
    write('packages/mcp/src/b.ts', 'export const b = 1;\n');
    write('packages/cli/src/c.ts', 'export const c = 1;\n');
    write('docs/note.md', 'hello\n');
    git('add', '.');
    git('commit', '-q', '-m', 'init');

    const base = computePackageWitnesses({ cwd: repo, env: {} });
    assert.ok(base);

    // Unrelated doc edit changes no package witness.
    write('docs/note.md', 'changed\n');
    assert.deepEqual(computePackageWitnesses({ cwd: repo, env: {} }), base);

    // Editing mcp/src changes mcp + cli, NOT core.
    write('packages/mcp/src/b.ts', 'export const b = 2;\n');
    const afterMcp = computePackageWitnesses({ cwd: repo, env: {} });
    assert.equal(afterMcp.core, base.core);
    assert.notEqual(afterMcp.mcp, base.mcp);
    assert.notEqual(afterMcp.cli, base.cli);

    git('add', 'packages/mcp/src/b.ts');
    assert.deepEqual(computePackageWitnesses({ cwd: repo, env: {} }), afterMcp);

    // Reverting restores exact witness.
    write('packages/mcp/src/b.ts', 'export const b = 1;\n');
    assert.deepEqual(computePackageWitnesses({ cwd: repo, env: {} }), base);

    // Untracked file in core invalidates all three.
    write('packages/core/src/new.ts', 'export const n = 1;\n');
    const afterCoreUntracked = computePackageWitnesses({ cwd: repo, env: {} });
    assert.notEqual(afterCoreUntracked.core, base.core);
    assert.notEqual(afterCoreUntracked.mcp, base.mcp);
    assert.notEqual(afterCoreUntracked.cli, base.cli);
    fs.rmSync(path.join(repo, 'packages/core/src/new.ts'));

    // SATORI_* env var mutation invalidates witnesses.
    const afterEnv = computePackageWitnesses({ cwd: repo, env: { SATORI_ANALYSIS_WORKERS: '0' } });
    assert.notEqual(afterEnv.core, base.core);

    // Build outputs in dist/ are ignored.
    write('packages/core/dist/a.js', 'compiled\n');
    assert.deepEqual(computePackageWitnesses({ cwd: repo, env: {} }), base);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('computePackageWitnesses returns null when git fails so callers fall back to uncached runs', () => {
  const result = computePackageWitnesses({
    cwd: '/nonexistent',
    execFileSyncImpl: () => {
      throw new Error('git unavailable');
    },
  });
  assert.equal(result, null);
});

test('a stricter reporter budget cannot reuse any package witness', () => {
  const cwd = path.resolve(import.meta.dirname, '..');
  const laxBudget = computePackageWitnesses({ cwd, env: { SATORI_TEST_FILE_BUDGET_MS: '0' } });
  const strictBudget = computePackageWitnesses({ cwd, env: { SATORI_TEST_FILE_BUDGET_MS: '1' } });
  assert.ok(laxBudget && strictBudget);
  for (const pkg of Object.keys(laxBudget)) assert.notEqual(strictBudget[pkg], laxBudget[pkg]);
});

test('witness cache round-trips cleanly and recovers from corrupt JSON', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-cache-test-'));
  try {
    const cachePath = path.join(tempDir, 'witnesses.json');
    const empty = readWitnessCache(cachePath);
    assert.deepEqual(empty.packages, {});

    writeWitnessCache(cachePath, { ...empty, packages: { core: { witness: 'abc' } } });
    assert.equal(readWitnessCache(cachePath).packages.core.witness, 'abc');

    fs.writeFileSync(cachePath, '{not-json');
    assert.deepEqual(readWitnessCache(cachePath).packages, {});
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
