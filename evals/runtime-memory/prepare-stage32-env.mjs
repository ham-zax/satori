#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildLauncherScript } from '../../packages/cli/src/managed-launcher-script.mjs';
import { inspectRuntimeClosure, readHostSnapshot, sha256File } from './attribution-metrics.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../..');

const PNPM_ONLY_NPM_ENV_KEYS = new Set([
  'NPM_CONFIG__JSR_REGISTRY',
  'NPM_CONFIG_ALLOW_SCRIPTS',
  'NPM_CONFIG_AUTO_INSTALL_PEERS',
  'NPM_CONFIG_CACHE_DIR',
  'NPM_CONFIG_CHILD_CONCURRENCY',
  'NPM_CONFIG_DEDUPE_PEER_DEPENDENTS',
  'NPM_CONFIG_DIR',
  'NPM_CONFIG_IGNORE_WORKSPACE_ROOT_CHECK',
  'NPM_CONFIG_NPM_GLOBALCONFIG',
  'NPM_CONFIG_PREFER_FROZEN_LOCKFILE',
  'NPM_CONFIG_SHELL_EMULATOR',
  'NPM_CONFIG_STORE_DIR',
  'NPM_CONFIG_VERIFY_DEPS_BEFORE_RUN',
]);

function packPackage(packageRoot, packDir) {
  const before = new Set(fs.readdirSync(packDir));
  execFileSync('pnpm', ['pack', '--pack-destination', packDir], {
    cwd: packageRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const tgz = fs.readdirSync(packDir).find((name) => name.endsWith('.tgz') && !before.has(name));
  if (!tgz) throw new Error('pnpm pack did not emit a tarball for ' + packageRoot);
  return path.join(packDir, tgz);
}

function findFrozenModelDir(modelsRoot, subdir) {
  const base = path.join(modelsRoot, subdir);
  if (!fs.existsSync(base)) throw new Error('Missing frozen model directory: ' + base);
  const entries = fs.readdirSync(base).filter((name) => !name.startsWith('.')).sort();
  if (entries.length === 0) throw new Error('Empty frozen model directory: ' + base);
  return path.join(base, entries[entries.length - 1]);
}

function parseArgs(argv) {
  const out = { workDir: null, modelsRoot: path.join(os.homedir(), '.satori', 'models'), skipBuild: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--work-dir') { out.workDir = path.resolve(argv[++i]); continue; }
    if (argv[i] === '--models-root') { out.modelsRoot = path.resolve(argv[++i]); continue; }
    if (argv[i] === '--skip-build') { out.skipBuild = true; continue; }
    throw new Error('Unknown argument: ' + argv[i]);
  }
  if (!out.workDir) throw new Error('--work-dir <abs-path> is required');
  return out;
}

export async function prepareStage32Env({ workDir, modelsRoot, skipBuild = false }) {
  fs.mkdirSync(workDir, { recursive: true, mode: 0o700 });
  const packDir = path.join(workDir, 'pack');
  const homeDir = path.join(workDir, 'home');
  const runtimeRoot = path.join(homeDir, '.satori', 'mcp-runtime', '@satori-code-mcp@0.18.0');
  const binDir = path.join(homeDir, '.satori', 'bin');
  const launcherPath = path.join(binDir, 'satori-mcp.js');
  const probePath = path.join(workDir, 'glibc-usage.node');

  if (!skipBuild) {
    execFileSync('pnpm', ['--filter', '@satori-code/core', 'build'], { cwd: REPO_ROOT, stdio: 'inherit' });
    execFileSync('pnpm', ['--filter', '@satori-code/mcp', 'build:runtime'], { cwd: REPO_ROOT, stdio: 'inherit' });
    execFileSync('pnpm', ['--filter', '@satori-code/cli', 'build'], { cwd: REPO_ROOT, stdio: 'inherit' });
  }

  const closureMod = await import(pathToFileURL(path.join(REPO_ROOT, 'packages/cli/dist/managed-runtime-closure.js')).href);
  const pruneMod = await import(pathToFileURL(path.join(REPO_ROOT, 'packages/cli/dist/managed-runtime-prune.js')).href);
  const resolvedClosure = closureMod.resolveManagedRuntimeDependencyClosure({ vectorStore: 'Native' });

  fs.rmSync(packDir, { recursive: true, force: true });
  fs.mkdirSync(packDir, { recursive: true });
  const coreTarball = packPackage(path.join(REPO_ROOT, 'packages/core'), packDir);
  const mcpTarball = packPackage(path.join(REPO_ROOT, 'packages/mcp'), packDir);

  fs.rmSync(runtimeRoot, { recursive: true, force: true });
  fs.mkdirSync(runtimeRoot, { recursive: true });
  execFileSync('npm', [
    'install',
    '--prefix', runtimeRoot,
    '--omit=dev',
    '--omit=optional',
    '--no-package-lock',
    '--ignore-scripts',
    '--no-audit',
    '--no-fund',
    '--prefer-offline',
    '--',
    coreTarball,
    mcpTarball,
    ...resolvedClosure.nativeInstallTargets,
  ], {
    cwd: workDir,
    encoding: 'utf8',
    env: {
      ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !PNPM_ONLY_NPM_ENV_KEYS.has(k.toUpperCase()))),
      npm_config_package_lock: 'false',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  pruneMod.pruneManagedRuntimeDeadWeight(runtimeRoot, {
    platform: process.platform,
    architecture: process.arch,
  });
  closureMod.writeManagedRuntimeClosureManifest(runtimeRoot, { vectorStore: 'Native' });

  const runtimeEntry = path.join(runtimeRoot, 'node_modules', '@satori-code', 'mcp', 'dist', 'index.js');
  const coreEntry = path.join(runtimeRoot, 'node_modules', '@satori-code', 'core', 'dist', 'index.js');
  const potionHelperPath = path.join(runtimeRoot, 'node_modules', '@satori-code', 'mcp', 'assets', 'potion', 'linux-' + process.arch, 'satori-potion');
  const nativeExecutable = path.join(runtimeRoot, 'node_modules', '@satori-code', 'mcp', 'assets', 'runtime-transport', 'linux-' + process.arch, 'satori-runtime-transport');
  fs.chmodSync(potionHelperPath, 0o755);
  fs.chmodSync(nativeExecutable, 0o755);
  const potionModelPath = findFrozenModelDir(modelsRoot, 'potion');
  const lateonModelPath = findFrozenModelDir(modelsRoot, 'lateon');
  const cbmExtendedDir = findFrozenModelDir(modelsRoot, 'cbm-extractors');

  // Keep SATORI_STATE_ROOT / SATORI_VECTOR_PATH unset in managedEnv so isolated trials
  // supply their own state roots without violating session.mjs precedence checks.
  const managedEnv = {
    SATORI_RUNTIME_PROFILE: 'offline',
    VECTOR_STORE_PROVIDER: 'Native',
    EMBEDDING_PROVIDER: 'Potion',
    EMBEDDING_MODEL: 'minishlab/potion-code-16M-v2@e9d2a44ca6a05ac6685f3b23709ea57eb7352d5b',
    EMBEDDING_OUTPUT_DIMENSION: '256',
    POTION_HELPER_PATH: potionHelperPath,
    POTION_MODEL_PATH: potionModelPath,
    POTION_REQUEST_TIMEOUT_MS: '5000',
    SATORI_RERANKER_PROVIDER: 'lateon',
    SATORI_LATEON_MODEL_PATH: lateonModelPath,
    SATORI_LATEON_PROFILE: 'lateon_offline_quality_projection_v7_d24',
    SATORI_LATEON_ACTIVATION_POLICY: 'lateon_context_v7_d24_owner_default',
    SATORI_CBM_EXTENDED_DIR: cbmExtendedDir,
  };

  fs.mkdirSync(binDir, { recursive: true });
  const script = buildLauncherScript({
    command: process.execPath,
    args: [runtimeEntry],
    managedEnv,
    managedRuntimeRoot: runtimeRoot,
    managedLauncherPath: launcherPath,
  });
  fs.writeFileSync(launcherPath, script, { mode: 0o755 });

  // Compile glibc-usage.c into the disposable work directory
  const nodeInclude = path.resolve(path.dirname(process.execPath), '../include/node');
  execFileSync('cc', [
    '-shared', '-fPIC', '-O2',
    `-I${nodeInclude}`,
    path.join(HERE, 'instrumentation', 'glibc-usage.c'),
    '-o', probePath,
  ], { stdio: 'inherit' });

  const closure = inspectRuntimeClosure(runtimeRoot);
  if (closure.retiredPresent.length > 0) {
    throw new Error('Retired packages unexpectedly present: ' + closure.retiredPresent.join(', '));
  }

  const manifest = {
    createdAt: new Date().toISOString(),
    repoRoot: REPO_ROOT,
    workDir,
    homeDir,
    runtimeRoot,
    launcherPath,
    runtimeEntry,
    coreEntry,
    nativeExecutable,
    potionHelperPath,
    potionModelPath,
    lateonModelPath,
    cbmExtendedDir,
    allocatorProbePath: probePath,
    managedEnv,
    host: readHostSnapshot(),
    closure,
    digests: {
      runtimeEntrySha256: sha256File(runtimeEntry),
      coreEntrySha256: sha256File(coreEntry),
      repoRuntimeEntrySha256: sha256File(path.join(REPO_ROOT, 'packages/mcp/dist/index.js')),
      repoCoreEntrySha256: sha256File(path.join(REPO_ROOT, 'packages/core/dist/index.js')),
      launcherSha256: sha256File(launcherPath),
      nativeExecutableSha256: sha256File(nativeExecutable),
      potionHelperSha256: sha256File(potionHelperPath),
      potionSafetensorsSha256: sha256File(path.join(potionModelPath, 'model.safetensors')),
      lateonOnnxSha256: sha256File(path.join(lateonModelPath, 'model.onnx')),
      lateonTokenizerSha256: sha256File(path.join(lateonModelPath, 'tokenizer.json')),
    },
  };
  if (manifest.digests.runtimeEntrySha256 !== manifest.digests.repoRuntimeEntrySha256
      || manifest.digests.coreEntrySha256 !== manifest.digests.repoCoreEntrySha256) {
    throw new Error('Packed runtime entry digests do not match built workspace dist');
  }
  const manifestPath = path.join(workDir, 'env-manifest.json');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 });
  return manifest;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2));
  const manifest = await prepareStage32Env(args);
  process.stdout.write(JSON.stringify({
    ok: true,
    manifestPath: path.join(args.workDir, 'env-manifest.json'),
    retiredPresent: manifest.closure.retiredPresent,
    packages: manifest.closure.keyPackages.map((p) => `${p.pkg}@${p.info?.version ?? 'missing'}`),
  }, null, 2) + '\n');
}
