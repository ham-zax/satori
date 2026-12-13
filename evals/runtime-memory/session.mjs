import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';
import {
  parseManagedLauncherDescriptor, parseManagedLauncherEnvironment,
} from '../../packages/cli/src/managed-launcher-script.mjs';

const STRIPPED_KEYS = [
  'NODE_OPTIONS', 'MALLOC_ARENA_MAX', 'SATORI_SEARCH_FLAGS', 'SATORI_PERF_TRACE',
  'SATORI_SHARED_RUNTIME_DISABLE', 'SATORI_RUN_MODE', 'SATORI_NATIVE_BOOTSTRAP',
  'SATORI_NATIVE_CONTROL_FD', 'SATORI_NATIVE_ENGINE_EPOCH', 'SATORI_NATIVE_ENGINE_NONCE',
];
const RECORDED_KEYS = [
  'SATORI_RUNTIME_PROFILE', 'EMBEDDING_PROVIDER', 'VECTOR_STORE_PROVIDER',
  'SATORI_RERANKER_PROVIDER', 'MCP_ENABLE_WATCHER', 'SATORI_AUTO_INDEX_WORKSPACE',
  'SATORI_LATEON_PROFILE', 'SATORI_LATEON_ACTIVATION_POLICY',
];

export function inspectInstalledLauncher(launcherPath) {
  if (!path.isAbsolute(launcherPath)) throw new Error('Installed launcher path must be absolute');
  const source = fs.readFileSync(launcherPath, 'utf8');
  const descriptor = parseManagedLauncherDescriptor(source);
  if (descriptor.args.length !== 1 || !path.isAbsolute(descriptor.args[0])) {
    throw new Error('Acceptance requires a normal single-entry managed launcher');
  }
  return {
    launcherPath, launcherSha256: crypto.createHash('sha256').update(source).digest('hex'),
    runtimeEntry: descriptor.args[0], command: descriptor.command,
    managedEnv: parseManagedLauncherEnvironment(source),
  };
}

export function buildIsolatedEnvironment({
  stateRoot, roots, managedEnv, runtimeEnv = {}, baseProcessEnv = process.env, arm = 'candidate',
}) {
  if (!path.isAbsolute(stateRoot) || !Array.isArray(roots) || roots.length === 0
      || roots.some((root) => !path.isAbsolute(root))) {
    throw new Error('Acceptance state and workspace roots must be explicit absolute paths');
  }
  if (!managedEnv || typeof managedEnv !== 'object' || Array.isArray(managedEnv)) {
    throw new Error('Managed launcher environment is required');
  }
  const env = { ...baseProcessEnv, ...runtimeEnv };
  for (const key of ['SATORI_LATEON_PROFILE', 'SATORI_LATEON_ACTIVATION_POLICY', 'SATORI_LATEON_PLAN_RECEIPT_PATH']) {
    if (runtimeEnv[key] === undefined && managedEnv[key] === undefined) delete env[key];
  }
  for (const key of STRIPPED_KEYS) {
    if (runtimeEnv[key] !== undefined) throw new Error('Registered runtime contains a disallowed override: ' + key);
    delete env[key];
    if (managedEnv[key] !== undefined) {
      throw new Error('Managed launcher contains a disallowed measurement override: ' + key);
    }
  }
  const legacy = arm === 'baseline';
  const unusedPath = legacy ? 'SATORI_VECTOR_PATH' : 'LANCEDB_PATH';
  const pinned = {
    SATORI_RUNTIME_PROFILE: 'offline', EMBEDDING_PROVIDER: 'Potion',
    ...legacy
      ? { VECTOR_STORE_PROVIDER: 'LanceDB', LANCEDB_PATH: path.join(stateRoot, 'vector', 'lancedb') }
      : { VECTOR_STORE_PROVIDER: 'Native', SATORI_VECTOR_PATH: path.join(stateRoot, 'vector', 'native') },
    SATORI_RERANKER_PROVIDER: 'lateon',
    MCP_ENABLE_WATCHER: 'true', SATORI_AUTO_INDEX_WORKSPACE: 'false', SATORI_STATE_ROOT: stateRoot,
    SATORI_SESSION_ROOTS_JSON: JSON.stringify(roots), SATORI_ALLOW_BROAD_ROOTS: 'false',
  };
  Object.assign(env, pinned);
  delete env[unusedPath];
  if (managedEnv[unusedPath] !== undefined) throw new Error('Managed launcher sets incompatible ' + unusedPath);
  // The real launcher merges managedEnv after process.env. Verify that exact
  // merge here; passing a desired value on the child environment is not proof
  // the installed launcher actually used it.
  const effective = { ...env, ...managedEnv };
  for (const [key, expected] of Object.entries(pinned)) {
    if (effective[key] !== expected) throw new Error('Managed launcher defeats the registered runtime setting: ' + key);
  }
  for (const [key, expected] of Object.entries(runtimeEnv)) {
    if (!STRIPPED_KEYS.includes(key) && !(key in pinned) && effective[key] !== expected) {
      throw new Error('Managed launcher defeats the registered artifact setting: ' + key);
    }
  }
  const recordedSettings = Object.fromEntries(RECORDED_KEYS.flatMap((key) =>
    effective[key] === undefined ? [] : [[key, effective[key]]]));
  return { env, effective, recordedSettings };
}

export function loadSdk(sdkPackageJson) {
  if (!path.isAbsolute(sdkPackageJson)) throw new Error('SDK resolution path must be absolute');
  const require = createRequire(sdkPackageJson);
  return {
    Client: require('@modelcontextprotocol/client').Client,
    StdioClientTransport: require('@modelcontextprotocol/client/stdio').StdioClientTransport,
    clientModule: fs.realpathSync(require.resolve('@modelcontextprotocol/client')),
  };
}

export async function openInstalledSession({
  launcherPath, stateRoot, roots, runtimeEnv, sdkPackageJson, name, arm,
  baseProcessEnv, onSpawn = () => {}, onConnectionFailure = () => {}, sdk, negotiation = 'default',
  maxStderrBytes = 256 * 1024,
}) {
  if (!['default', 'legacy'].includes(negotiation)) throw new Error('Unsupported SDK negotiation case');
  if (!Number.isSafeInteger(maxStderrBytes) || maxStderrBytes < 1) throw new Error('Invalid stderr bound');
  const launcher = inspectInstalledLauncher(launcherPath);
  const settings = buildIsolatedEnvironment({
    stateRoot, roots, runtimeEnv, managedEnv: launcher.managedEnv, baseProcessEnv, arm,
  });
  const { Client, StdioClientTransport, clientModule } = sdk ?? loadSdk(sdkPackageJson);
  const transport = new StdioClientTransport({
    command: process.execPath, args: [launcherPath], env: settings.env, stderr: 'pipe',
  });
  const originalStart = transport.start.bind(transport);
  transport.start = async (...args) => {
    const result = await originalStart(...args);
    if (!Number.isSafeInteger(transport.pid) || transport.pid <= 0) throw new Error('Managed launcher has no process identity');
    onSpawn(transport.pid);
    return result;
  };
  const client = negotiation === 'legacy'
    ? new Client({ name, version: '1.0.0' }, { versionNegotiation: { mode: 'legacy' } })
    : new Client({ name, version: '1.0.0' });
  const protocolErrors = [];
  let closeEvents = 0;
  let closing = false;
  let prematureCloseEvents = 0;
  client.onerror = (error) => protocolErrors.push({ name: error.name ?? 'Error', code: error.code ?? null });
  client.onclose = () => { closeEvents++; if (!closing) prematureCloseEvents++; };
  const stderr = [];
  let stderrBytes = 0;
  let stderrDroppedBytes = 0;
  transport.stderr?.on('data', (chunk) => {
    const bytes = Buffer.from(chunk);
    const keep = Math.max(0, Math.min(bytes.length, maxStderrBytes - stderrBytes));
    if (keep) { stderr.push(bytes.subarray(0, keep)); stderrBytes += keep; }
    stderrDroppedBytes += bytes.length - keep;
  });
  const started = performance.now();
  try {
    await client.connect(transport);
  } catch (error) {
    closing = true;
    try { await client.close(); } catch { /* original connection error remains authoritative */ }
    try {
      onConnectionFailure({ pid: transport.pid, protocolErrors: [...protocolErrors],
        closeEvents, prematureCloseEvents, stderrBytes, stderrDroppedBytes,
        stderr: Buffer.concat(stderr) });
    } catch { /* diagnostic evidence never replaces the connection failure */ }
    throw error;
  }
  return {
    client, transport, pid: transport.pid, connectedMs: performance.now() - started,
    launcher: {
      path: launcherPath, sha256: launcher.launcherSha256, runtimeEntry: launcher.runtimeEntry,
      command: launcher.command, negotiation, sdkModule: clientModule,
    },
    recordedSettings: settings.recordedSettings,
    async call(tool, args, { timeoutMs = 180_000, signal } = {}) {
      const at = performance.now();
      const result = await client.callTool({ name: tool, arguments: args }, { timeout: timeoutMs, signal });
      const text = result.content?.find((entry) => entry.type === 'text')?.text ?? '';
      let json = null;
      try { json = JSON.parse(text); } catch { /* callers reject a missing structured result */ }
      return { text, json, isError: result.isError === true, elapsedMs: performance.now() - at };
    },
    evidence() {
      return {
        pid: transport.pid, closeEvents, prematureCloseEvents, protocolErrors: [...protocolErrors],
        stderrBytes, stderrDroppedBytes,
      };
    },
    stderr() { return Buffer.concat(stderr); },
    async close() { closing = true; await client.close(); },
  };
}
