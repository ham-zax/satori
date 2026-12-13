import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
import { ACCEPTANCE } from './contracts.mjs';

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

export function validateRunConfig(config, registration, outputDirectory) {
  if (!['baseline', 'candidate'].includes(config.arm) || !ACCEPTANCE.scenarios[config.scenario]
      || !Number.isSafeInteger(config.pair) || config.pair < 1 || config.pair > ACCEPTANCE.repeats) {
    throw new Error('A registered arm, scenario and pair are required');
  }
  for (const value of [config.launcherPath, config.sdkPackageJson, outputDirectory]) {
    if (typeof value !== 'string' || !path.isAbsolute(value)) throw new Error('Run paths must be explicit absolute paths');
  }
  if (fs.existsSync(outputDirectory)) throw new Error('Refusing to reuse a prior run directory');
  if (!Array.isArray(config.artifacts) || config.artifacts.length < 1
      || config.artifacts.some((row) => !path.isAbsolute(row.path ?? '') || !/^[a-f0-9]{64}$/.test(row.sha256 ?? ''))) {
    throw new Error('A frozen installed-artifact inventory is required');
  }
  if (config.arm === 'candidate' && (!path.isAbsolute(config.nativeExecutable ?? '')
      || !config.artifacts.some((row) => row.path === config.nativeExecutable))) {
    throw new Error('Candidate native executable must be in the frozen installed inventory');
  }
  const names = config.scenario === 'single' ? [registration.workload.singleRepoName]
    : registration.workload.repos.map((repo) => repo.name);
  for (const name of names) {
    const workspace = config.workspaces?.[name];
    if (!workspace || !path.isAbsolute(workspace.path ?? '') || !path.isAbsolute(workspace.seedStateRoot ?? '')
        || !/^[a-f0-9]{40}$/.test(workspace.sourceHead ?? '')) {
      throw new Error('Missing frozen workspace/index seed: ' + name);
    }
  }
  return names;
}

export function verifyArtifacts(artifacts) {
  return artifacts.map((row) => {
    const bytes = fs.readFileSync(row.path);
    const actual = sha256(bytes);
    if (actual !== row.sha256) throw new Error('Frozen artifact changed: ' + row.path);
    return { path: row.path, realpath: fs.realpathSync(row.path), bytes: bytes.length, sha256: actual };
  });
}

export function verifyWorkspaces(names, workspaces) {
  return names.map((name) => {
    const workspace = workspaces[name];
    const head = execFileSync('git', ['-C', workspace.path, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const dirty = execFileSync('git', ['-C', workspace.path, 'status', '--porcelain'], { encoding: 'utf8' }).trim();
    if (head !== workspace.sourceHead || dirty) throw new Error('Frozen workspace source changed: ' + name);
    return { name, path: workspace.path, sourceHead: head, dirty };
  });
}

export function copyIndexSeeds(names, workspaces, stateRoot) {
  if (fs.existsSync(stateRoot)) throw new Error('Refusing to reuse index state');
  fs.mkdirSync(stateRoot, { mode: 0o700 });
  const copies = [];
  for (const name of names) {
    const seed = workspaces[name].seedStateRoot;
    if (!fs.existsSync(path.join(seed, 'publications')) || !fs.existsSync(path.join(seed, 'vector'))) {
      throw new Error('Publication/vector index seed is missing: ' + name);
    }
    for (const component of ['publications', 'vector', 'typescript-resolution']) {
      const source = path.join(seed, component);
      if (!fs.existsSync(source)) continue;
      fs.cpSync(source, path.join(stateRoot, component), {
        recursive: true, errorOnExist: true, force: false, mode: fs.constants.COPYFILE_FICLONE,
      });
      copies.push({ name, source, component });
    }
  }
  return copies;
}

export function verifySeedContinuity(condition, before, after) {
  if (!before.length || after.length !== before.length) throw new Error('Seed root count changed');
  for (const initial of before) {
    const current = after.find((entry) => entry.root === initial.root);
    if (!current || current.publicationId !== initial.publicationId) throw new Error('Seed publication changed: ' + initial.root);
    if (condition === 'shards-only' && initial.witness === 'unsupported' && current.witness === 'unsupported') continue;
    if (initial.valid !== (condition === 'valid') || !current.valid) throw new Error('Unexpected invalid snapshot state: ' + initial.root);
    // Snapshot publication uses atomic rename. Even a byte-identical rewrite changes the witness.
    if (!initial.witness || !current.witness || (current.witness === initial.witness.replace(/^invalid:/, '')) !== (condition === 'valid')) {
      throw new Error('Unexpected snapshot witness after ' + condition + ' trial: ' + initial.root);
    }
  }
}

export async function loadRuntimePorts(runtimeEntry) {
  const directory = path.dirname(runtimeEntry);
  const identity = await import(pathToFileURL(path.join(directory, 'server/shared-runtime-identity.js')).href);
  const lifecycle = await import(pathToFileURL(path.join(directory, 'server/shared-runtime-lifecycle.js')).href);
  const ranking = await import(pathToFileURL(path.join(directory, 'core/search-ranking-policy.js')).href);
  const require = createRequire(path.resolve(directory, '../package.json'));
  const contract = await import(pathToFileURL(require.resolve('@satori-code/core/runtime-contract')).href);
  return {
    ...identity, ...lifecycle, classifyPathCategory: ranking.classifyPathCategory,
    coreEntry: require.resolve('@satori-code/core'),
    nativeProtocolVersion: contract.SATORI_NATIVE_RUNTIME_PROTOCOL_VERSION ?? null,
  };
}

export function observeHost({ ports, paths, identity, ledger, native }) {
  const metadata = ports.readHostMetadata(paths.metadataPath);
  if (!metadata) return null;
  if (metadata.sharedRuntimeIdentityHash !== identity.hash
      || !ports.isLinuxProcessIdentityLive({
        pid: metadata.hostPid, bootId: metadata.bootId, startTime: metadata.processStartTime,
      })) throw new Error('Host metadata has the wrong runtime or live process identity');
  ledger.addRoot(metadata.hostPid, native ? 'broker' : 'engine', {
    bootId: metadata.bootId, startTime: metadata.processStartTime,
  });
  return metadata;
}

export function sameProcessLive(ledger, identity) {
  const current = ledger.identity(identity.pid);
  return current !== null && current.state !== 'Z'
    && current.bootId === identity.bootId && current.startTime === identity.processStartTime;
}

export function processGroupGone(processGroupId) {
  try { process.kill(-processGroupId, 0); return false; }
  catch (error) {
    if (error.code === 'ESRCH') return true;
    if (error.code === 'EPERM') return false;
    throw error;
  }
}

export async function waitForOwnedExit(ledger, timeoutMs = 30_000) {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const remaining = ledger.remaining();
    if (!remaining.length || performance.now() >= deadline) return remaining;
    await sleep(50);
  }
}

export function signalKnownHostForCleanup(ledger, metadata) {
  const identity = { pid: metadata.hostPid, bootId: metadata.bootId, processStartTime: metadata.processStartTime };
  if (!sameProcessLive(ledger, identity)) return { signalled: false, reason: 'already_exited' };
  process.kill(identity.pid, 'SIGTERM');
  return { signalled: true, signal: 'SIGTERM', reason: 'post-trial cleanup; never used as park proof', identity };
}

export function readRunArguments(argv) {
  if (argv.length !== 4 || argv[0] !== '--config' || argv[2] !== '--out') {
    throw new Error('Usage: node evals/runtime-memory/run.mjs --config /absolute/config.json --out /absolute/new-run');
  }
  if (!path.isAbsolute(argv[1]) || !path.isAbsolute(argv[3])) throw new Error('Absolute config/output paths are required');
  return { configPath: argv[1], outputDirectory: argv[3] };
}
