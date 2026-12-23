#!/usr/bin/env node
/**
 * Workspace test orchestrator with adaptive concurrency, incremental build,
 * parallel package execution, and a cryptographic working-tree witness cache.
 *
 * Modes:
 *   node scripts/run-tests.mjs                      Run all packages (witness-cached locally, parallel)
 *   node scripts/run-tests.mjs --fast               Skip heavy Core tests and retain the previous full Core cache entry
 *   node scripts/run-tests.mjs --no-cache           Run all packages fresh without reading the cache
 *   node scripts/run-tests.mjs --suite core-heavy   Run the heavy Core tests with adaptive concurrency
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
const CACHE_VERSION = 2;
const CORE_ROOT = path.join(REPO_ROOT, 'packages', 'core');
const CORE_HEAVY_GLOB = 'src/generation/{index-equivalence-sync-*,index-equivalence-toggles*,typescript-semantic-publication*}.test.ts';
const GIB = 1024 ** 3;

export function discoverCoreTestFiles(cwd = CORE_ROOT) {
  const heavy = fs.globSync(CORE_HEAVY_GLOB, { cwd }).sort();
  const heavyFiles = new Set(heavy);
  const normal = fs.globSync('src/**/*.test.ts', { cwd }).filter((file) => !heavyFiles.has(file)).sort();
  return { normal, heavy };
}

function concurrencyOverride(envValue) {
  const parsed = Number.parseInt(envValue ?? '', 10);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : undefined;
}

function memoryWorkerLimit(totalMemoryBytes) {
  // Leave room for the host and navigation's low-memory threshold.
  return Math.max(1, Math.floor((totalMemoryBytes - 2 * GIB) / (1.5 * GIB)));
}

/**
 * Heavy equivalence files spawn TS/WASM/analysis workers. Reserve capacity for
 * each one and let the discovered file count cap the number of workers.
 */
export function computeHeavyConcurrency({
  cpus = os.availableParallelism(),
  totalMemoryBytes = os.totalmem(),
  fileCount = discoverCoreTestFiles().heavy.length,
  envValue = process.env.SATORI_HEAVY_TEST_CONCURRENCY,
} = {}) {
  const byCpu = Math.max(1, Math.floor(cpus * 0.75));
  const limit = concurrencyOverride(envValue) ?? Math.min(byCpu, memoryWorkerLimit(totalMemoryBytes));
  return Math.max(1, Math.min(fileCount, limit));
}

export function computeNormalConcurrency({
  cpus = os.availableParallelism(),
  totalMemoryBytes = os.totalmem(),
  envValue = process.env.SATORI_TEST_CONCURRENCY,
} = {}) {
  const byCpu = Math.max(1, Math.min(cpus, 12, Math.max(4, Math.floor(cpus * 0.75))));
  return concurrencyOverride(envValue) ?? Math.min(byCpu, memoryWorkerLimit(totalMemoryBytes));
}

/**
 * Core normal includes memory-heavy WASM/indexing/TS suites and navigation
 * tests that assert default residency above the 2 GiB low-memory threshold, so
 * bound workers by host RAM as well as CPUs.
 */
export function computeCoreNormalConcurrency({
  cpus = os.availableParallelism(),
  totalMemoryBytes = os.totalmem(),
  envValue = process.env.SATORI_TEST_CONCURRENCY,
} = {}) {
  return concurrencyOverride(envValue) ?? Math.min(10, computeNormalConcurrency({ cpus, totalMemoryBytes, envValue: '' }));
}

export function splitParallelPackageConcurrency(budget = computeNormalConcurrency()) {
  const mcp = Math.min(budget - 1, Math.round(budget * 2 / 3));
  return { mcp, cli: budget - mcp };
}

const SHARED_INPUT_FILES = new Set([
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'scripts/satori-test-reporter.mjs',
  'scripts/progress/terminal-frame.mjs',
  'scripts/run-tests.mjs',
]);

function isCoreInput(relPath) {
  if (SHARED_INPUT_FILES.has(relPath)) return true;
  if (relPath.startsWith('packages/core/')) return true;
  // Cross-package files read directly by core unit tests:
  if (relPath.startsWith('packages/mcp/assets/potion/')) return true;
  if (relPath === 'packages/mcp/package.json') return true;
  if (relPath === 'packages/cli/package.json' || relPath === 'packages/cli/tsconfig.json') return true;
  if (
    relPath === 'experiments/potion-l0-l1/package.json'
    || relPath === 'experiments/potion-l0-l1/fixtures/reference-fixtures.json'
  ) {
    return true;
  }
  return false;
}

function isMcpInput(relPath) {
  if (isCoreInput(relPath)) return true;
  if (relPath.startsWith('packages/mcp/')) return true;
  // phase9-architecture-boundary.test.ts scans packages/cli/src for retired imports.
  if (relPath.startsWith('packages/cli/src/')) return true;
  // symbol-context-public-contract.test.ts reads this fixture.
  if (relPath === 'evals/agent-discovery/bounded-symbol-context-phase-0.json') return true;
  return false;
}

function isCliInput(relPath) {
  if (isMcpInput(relPath)) return true;
  if (relPath.startsWith('packages/cli/')) return true;
  return false;
}

export const PACKAGE_INPUT_MATCHERS = Object.freeze({
  core: isCoreInput,
  mcp: isMcpInput,
  cli: isCliInput,
});

function isIgnoredBuildOutput(relPath) {
  return /(?:^|\/)(?:dist|node_modules|\.git)\//.test(relPath) || relPath.endsWith('.tsbuildinfo');
}

function relevantEnvFingerprint(env = process.env) {
  const keys = Object.keys(env)
    .filter((key) => key !== 'SATORI_TEST_CACHE' && (
      key.startsWith('SATORI_')
      || key === 'NODE_OPTIONS'
      || key === 'VERBOSE'
      || key === 'DEBUG'
    ))
    .sort();
  return JSON.stringify(keys.map((key) => [key, env[key]]));
}

function hashWorkingTreePath(cwd, relPath) {
  const fullPath = path.join(cwd, relPath);
  try {
    const stat = fs.lstatSync(fullPath);
    // Non-regular paths can depend on content outside the enumerated worktree.
    if (!stat.isFile()) throw new Error(`Unsupported test input: ${relPath}`);
    const digest = crypto.createHash('sha256').update(fs.readFileSync(fullPath)).digest('hex');
    return `${stat.mode}:${digest}`;
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      return null;
    }
    throw error;
  }
}

/**
 * Git enumerates candidate paths. Hash the bytes the tests actually see so
 * changing the index, Git filters, or status metadata cannot change the witness.
 */
export function computePackageWitnesses({
  cwd = REPO_ROOT,
  execFileSyncImpl = execFileSync,
  env = process.env,
  nodeVersion = process.version,
  platform = process.platform,
  arch = process.arch,
} = {}) {
  const envSig = relevantEnvFingerprint(env);
  const header = `v${CACHE_VERSION}\0${nodeVersion}\0${platform}\0${arch}\0${envSig}\0`;
  const packages = Object.entries(PACKAGE_INPUT_MATCHERS).map(([name, matches]) => ({
    name, matches, hash: crypto.createHash('sha256').update(header),
  }));
  try {
    const files = String(execFileSyncImpl(
      'git',
      ['--no-optional-locks', 'ls-files', '--cached', '--others', '--exclude-standard', '-z'],
      { cwd, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 },
    ));
    for (const relPath of [...new Set(files.split('\0'))].sort()) {
      if (!relPath || isIgnoredBuildOutput(relPath)) continue;
      const affected = packages.filter(({ matches }) => matches(relPath));
      if (affected.length === 0) continue;
      const signature = hashWorkingTreePath(cwd, relPath);
      if (signature === null) continue;
      for (const { hash } of affected) hash.update(relPath).update('\0').update(signature).update('\0');
    }
  } catch {
    return null;
  }
  return Object.fromEntries(packages.map(({ name, hash }) => [name, hash.digest('hex')]));
}

export function getCacheFilePath(cwd = REPO_ROOT) {
  return path.join(cwd, 'node_modules', '.cache', 'satori-test', 'package-witnesses.json');
}

export function readWitnessCache(cachePath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    if (parsed && parsed.version === CACHE_VERSION && parsed.packages && typeof parsed.packages === 'object') {
      return parsed;
    }
  } catch {
    // Missing or corrupt cache fails closed to uncached execution.
  }
  return { version: CACHE_VERSION, packages: {} };
}

export function writeWitnessCache(cachePath, cacheData) {
  fs.mkdirSync(path.dirname(cachePath), { recursive: true });
  const tempPath = `${cachePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tempPath, `${JSON.stringify(cacheData, null, 2)}\n`);
  fs.renameSync(tempPath, cachePath);
}

function formatMs(ms) {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const totalSeconds = Math.round(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return minutes > 0 ? `${minutes}m ${String(seconds).padStart(2, '0')}s` : `${(ms / 1000).toFixed(1)}s`;
}

function runCommand(command, args, { cwd, stdio = 'pipe', env = process.env } = {}) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const child = spawn(command, args, { cwd, stdio, env });
    const stdoutChunks = [];
    const stderrChunks = [];
    if (child.stdout) child.stdout.on('data', (chunk) => stdoutChunks.push(chunk));
    if (child.stderr) child.stderr.on('data', (chunk) => stderrChunks.push(chunk));
    child.on('error', (error) => {
      resolve({
        code: 1,
        durationMs: Date.now() - startedAt,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: `${Buffer.concat(stderrChunks).toString('utf8')}\n${error.message}`,
      });
    });
    child.on('close', (code, signal) => {
      resolve({
        code: code ?? (signal ? 1 : 0),
        durationMs: Date.now() - startedAt,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      });
    });
  });
}

function extractSummaryLine(output) {
  const lines = output
    .replace(/\x1b\[[0-9;]*m/g, '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const passedLine = [...lines].reverse().find((line) => /\d+ passed/.test(line) && !line.startsWith('[test]'));
  const filesLine = [...lines].reverse().find((line) => /\d+ files ·/.test(line));
  if (passedLine && filesLine) return `${passedLine} (${filesLine})`;
  return passedLine ?? filesLine ?? '';
}

function runCoreSuite(files, concurrency) {
  const args = [
    '--liftoff-only',
    '--import', 'tsx',
    '--import', './src/test-state-root.ts',
    '--test',
    '--test-reporter=../../scripts/satori-test-reporter.mjs',
    `--test-concurrency=${concurrency}`,
    ...files,
  ];
  return runCommand(process.execPath, args, {
    cwd: CORE_ROOT,
    stdio: 'inherit',
  });
}

function runCoreNormalSuite(files) {
  if (files.length === 0) throw new Error('No normal Core test files found.');
  return runCoreSuite(files, computeCoreNormalConcurrency());
}

async function runCoreHeavySuite(files) {
  if (files.length === 0) throw new Error('No heavy Core test files found.');
  const result = await runCoreSuite(files, computeHeavyConcurrency({ fileCount: files.length }));
  return result.code;
}

async function runMcpSuite({ inherit = false, concurrency = computeNormalConcurrency() } = {}) {
  const args = [
    '--import', 'tsx',
    '--import', './src/test-state-root.ts',
    '--test',
    '--test-reporter=../../scripts/satori-test-reporter.mjs',
    `--test-concurrency=${concurrency}`,
    'src/**/*.test.ts',
  ];
  return runCommand(process.execPath, args, {
    cwd: path.join(REPO_ROOT, 'packages', 'mcp'),
    stdio: inherit ? 'inherit' : 'pipe',
  });
}

async function runCliSuite({ inherit = false, concurrency = Math.min(8, computeNormalConcurrency()) } = {}) {
  const args = [
    '--import', 'tsx',
    '--import', './scripts/test-client-env.mjs',
    '--test',
    '--test-reporter=../../scripts/satori-test-reporter.mjs',
    `--test-concurrency=${concurrency}`,
    'src/**/*.test.ts',
  ];
  return runCommand(process.execPath, args, {
    cwd: path.join(REPO_ROOT, 'packages', 'cli'),
    stdio: inherit ? 'inherit' : 'pipe',
  });
}

async function runIncrementalBuildFor(packagesToRun) {
  const needsCore = packagesToRun.has('mcp') || packagesToRun.has('cli');
  const needsMcp = packagesToRun.has('cli');
  const needsCli = packagesToRun.has('cli');
  if (!needsCore && !needsMcp && !needsCli) return 0;

  const steps = [];
  if (needsCore) {
    steps.push(['--filter', '@satori-code/core', 'run', 'build:incremental']);
  }
  if (needsMcp) {
    steps.push(['--filter', '@satori-code/mcp', 'run', 'build:runtime:incremental']);
  }
  if (needsCli) {
    steps.push(['--filter', '@satori-code/cli', 'run', 'build:incremental']);
  }

  const startedAt = Date.now();
  for (const args of steps) {
    const res = await runCommand('pnpm', args, { cwd: REPO_ROOT, stdio: 'pipe' });
    if (res.code !== 0) {
      process.stdout.write(res.stdout);
      process.stderr.write(res.stderr);
      return res.code;
    }
  }
  console.log(`  ✓ incremental build (${formatMs(Date.now() - startedAt)})`);
  return 0;
}

export function shouldUseCache({ argv = [], env = process.env } = {}) {
  if (argv.includes('--no-cache')) return false;
  if (env.SATORI_TEST_CACHE === '0' || env.SATORI_TEST_CACHE === 'false') return false;
  if (env.CI && env.CI !== '0' && env.CI !== 'false') return false;
  return true;
}

async function runWorkspaceTests(argv) {
  const fast = argv.includes('--fast');
  const useCache = shouldUseCache({ argv });
  const totalStart = Date.now();
  const cachePath = getCacheFilePath(REPO_ROOT);

  // --no-cache runs fresh and can seed the next local run. CI and the env
  // opt-out disable both reads and writes.
  const preWitnesses = shouldUseCache() ? computePackageWitnesses() : null;
  const cacheData = useCache && preWitnesses ? readWitnessCache(cachePath) : { version: CACHE_VERSION, packages: {} };

  const allPackages = ['core', 'mcp', 'cli'];
  const toRun = new Set();
  const cached = [];

  for (const pkg of allPackages) {
    const witness = preWitnesses?.[pkg];
    if (useCache && witness && cacheData.packages[pkg]?.witness === witness) {
      cached.push(pkg);
    } else {
      toRun.add(pkg);
    }
  }

  const modeNote = fast ? ' [fast: skipping heavy Core tests]' : '';
  console.log(`◆ Satori workspace tests${modeNote}`);
  if (cached.length > 0) {
    console.log(`  ↺ cached (unchanged): ${cached.join(', ')}`);
  }

  if (toRun.size === 0) {
    console.log(`✓ All workspace tests cached and up to date (${formatMs(Date.now() - totalStart)})`);
    return 0;
  }

  const buildCode = await runIncrementalBuildFor(toRun);
  if (buildCode !== 0) return buildCode;

  const budget = computeNormalConcurrency();
  const results = new Map();
  let coreHeavyCode = 0;
  let coreHeavyDurationMs = 0;

  // Run MCP and CLI before Core. They share one CPU and memory budget.
  const packageSuites = [['mcp', runMcpSuite], ['cli', runCliSuite]].filter(([pkg]) => toRun.has(pkg));
  const parallel = packageSuites.length === 2 && budget > 1;
  const packageConcurrency = parallel
    ? splitParallelPackageConcurrency(budget)
    : { mcp: budget, cli: Math.min(8, budget) };
  const runPackageSuite = async ([pkg, run]) => {
    const res = await run({ inherit: !parallel, concurrency: packageConcurrency[pkg] });
    results.set(pkg, res);
    if (parallel) {
      const mark = res.code === 0 ? '✓' : '✖';
      const detail = extractSummaryLine(res.stdout);
      console.log(`  ${mark} ${pkg} · ${formatMs(res.durationMs)}${detail ? ` · ${detail}` : ''}`);
    }
  };
  if (parallel) await Promise.all(packageSuites.map(runPackageSuite));
  else for (const suite of packageSuites) await runPackageSuite(suite);

  // Stage 2: run core alone with full CPU+RAM headroom (live inherited reporter).
  if (toRun.has('core')) {
    const { normal, heavy } = discoverCoreTestFiles();
    const coreNormal = await runCoreNormalSuite(normal);
    results.set('core-normal', coreNormal);
    if (coreNormal.code === 0 && !fast) {
      const heavyStart = Date.now();
      coreHeavyCode = await runCoreHeavySuite(heavy);
      coreHeavyDurationMs = Date.now() - heavyStart;
    }
  }

  // Dump full buffered logs for any failing piped suite.
  let overallExit = 0;
  for (const [label, res] of results.entries()) {
    if (res.code !== 0) {
      overallExit = res.code;
      if (parallel && (label === 'mcp' || label === 'cli')) {
        console.error(`\n--- ${label} failure output ---`);
        if (res.stdout) process.stdout.write(res.stdout);
        if (res.stderr) process.stderr.write(res.stderr);
      }
    }
  }
  if (coreHeavyCode !== 0) {
    overallExit = coreHeavyCode;
  }

  // Persist witnesses only for packages that passed fully and stayed unchanged during the run.
  if (preWitnesses) {
    const postWitnesses = computePackageWitnesses();
    if (postWitnesses) {
      const nextCache = readWitnessCache(cachePath);
      let updated = false;
      const nowIso = new Date().toISOString();

      if (
        toRun.has('core')
        && !fast
        && results.get('core-normal')?.code === 0
        && coreHeavyCode === 0
        && preWitnesses.core === postWitnesses.core
      ) {
        nextCache.packages.core = {
          witness: preWitnesses.core,
          passedAt: nowIso,
          durationMs: (results.get('core-normal')?.durationMs ?? 0) + coreHeavyDurationMs,
        };
        updated = true;
      }
      for (const pkg of ['mcp', 'cli']) {
        if (
          toRun.has(pkg)
          && results.get(pkg)?.code === 0
          && preWitnesses[pkg] === postWitnesses[pkg]
        ) {
          nextCache.packages[pkg] = {
            witness: preWitnesses[pkg],
            passedAt: nowIso,
            durationMs: results.get(pkg)?.durationMs ?? 0,
          };
          updated = true;
        }
      }
      if (updated) {
        writeWitnessCache(cachePath, nextCache);
      }
    }
  }

  const totalElapsed = formatMs(Date.now() - totalStart);
  if (overallExit === 0) {
    console.log(`✓ Satori workspace tests passed in ${totalElapsed}`);
  } else {
    console.error(`✖ Satori workspace tests failed in ${totalElapsed}`);
  }
  return overallExit;
}

async function main() {
  const argv = process.argv.slice(2);
  const suiteIndex = argv.indexOf('--suite');
  if (suiteIndex >= 0) {
    const suite = argv[suiteIndex + 1];
    const extraFiles = argv.slice(suiteIndex + 2);
    if (suite === 'core-heavy') {
      process.exitCode = await runCoreHeavySuite(extraFiles.length > 0 ? extraFiles : discoverCoreTestFiles().heavy);
      return;
    }
    if (suite === 'core') {
      const { normal, heavy } = discoverCoreTestFiles();
      const result = await runCoreNormalSuite(normal);
      process.exitCode = result.code || await runCoreHeavySuite(heavy);
      return;
    }
    console.error(`Unknown --suite value: ${suite ?? '(missing)'}`);
    process.exitCode = 2;
    return;
  }
  process.exitCode = await runWorkspaceTests(argv);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main();
}
