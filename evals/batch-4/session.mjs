import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { inspectInstalledLauncher, loadSdk } from '../runtime-memory/session.mjs';
import { ensureIndexed } from '../reranker-benchmark/run.mjs';

export const readJson = file => JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, file), 'utf8'));

export function checkFixture(repo, revision) {
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  assert.equal(git('rev-parse', 'HEAD'), revision, repo);
  assert.equal(git('status', '--porcelain'), '', repo + ' must be clean');
}

// Only the private state created below may be stopped. The broker outlives its client.
function processes(state) {
  return fs.readdirSync('/proc').filter(id => /^\d+$/.test(id)).map(Number).filter(pid => {
    try {
      return fs.readFileSync('/proc/' + pid + '/environ', 'utf8').split('\0').includes('SATORI_STATE_ROOT=' + state);
    } catch { return false; }
  });
}

export async function withSession(launcher, repo, run, { graph = false, watcher = !graph } = {}) {
  const { managedEnv, runtimeEntry, launcherSha256 } = inspectInstalledLauncher(path.resolve(launcher));
  assert.equal(managedEnv.VECTOR_STORE_PROVIDER, 'Native');
  assert.equal(managedEnv.SATORI_RUNTIME_PROFILE, 'offline');
  assert.equal(managedEnv.SATORI_RERANKER_PROVIDER, 'lateon');
  const { Client, StdioClientTransport } = loadSdk(path.resolve(import.meta.dirname, '../../packages/mcp/package.json'));
  const client = new Client({ name: 'batch-4', version: '1.0.0' });
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-b4-'));
  try {
    const transport = new StdioClientTransport({
      command: process.execPath, cwd: repo,
      args: [path.join(import.meta.dirname, 'installed-shared-relay.mjs'), runtimeEntry],
      env: {
        ...managedEnv, HOME: state, SATORI_STATE_ROOT: state,
        SATORI_VECTOR_PATH: path.join(state, 'vector/native'),
        SATORI_WORKSPACE_ROOTS: repo, SATORI_SESSION_ROOTS_JSON: JSON.stringify([repo]),
        SATORI_AUTO_INDEX_WORKSPACE: 'false', MCP_ENABLE_WATCHER: String(watcher),
        // Opt-in source-ledger capture for serial reconciliation runs only
        // (SATORI_B4_SOURCE_LEDGER=1). Default off: workload unchanged. The
        // ledger file lives under the disposable state root and is removed
        // with it; callers must read/summarize it before the session ends.
        ...(process.env.SATORI_B4_SOURCE_LEDGER ? {
          SATORI_SOURCE_MEASUREMENT_LEDGER: path.join(state, 'source-ledger.jsonl'),
          SATORI_SOURCE_MEASUREMENT_ROOT: repo,
        } : {}),
        SATORI_RERANKER_PROVIDER: graph ? 'none' : 'lateon', POTION_REQUEST_TIMEOUT_MS: '15000',
      },
    });
    await client.connect(transport);
    const session = {
      state, runtimeEntry, launcherSha256, pids: () => processes(state),
      sourceLedgerFile: process.env.SATORI_B4_SOURCE_LEDGER ? path.join(state, 'source-ledger.jsonl') : null,
      // Append-only ledger size for bracketing one execution's byte window;
      // null when capture is disabled, 0 when enabled but nothing flushed yet.
      sourceLedgerSize: () => {
        if (!process.env.SATORI_B4_SOURCE_LEDGER) return null;
        const file = path.join(state, 'source-ledger.jsonl');
        return fs.existsSync(file) ? fs.statSync(file).size : 0;
      },
      async call(name, args, { timeoutMs = 300_000, signal } = {}) {
        const dispatchedAtMs = Date.now();
        const result = await client.callTool({ name, arguments: args }, { timeout: timeoutMs, signal });
        const visibleAtMs = Date.now();
        const text = result.content.filter(c => c.type === 'text').map(c => c.text).join('\n');
        assert.ok(!result.isError, text);
        let json = null;
        try { json = JSON.parse(text); } catch (err) {
          // Range reads can return the source itself, including plain text.
          if (name !== 'read_file') throw err;
        }
        return { json, text, isError: false, dispatchedAtMs, visibleAtMs };
      },
    };
    const index = await ensureIndexed(session, repo);
    return await run(session, index);
  } finally {
    try { await client.close(); } finally {
      await closeState(state);
    }
  }
}

async function closeState(state) {
  for (const pid of processes(state)) {
    try { process.kill(pid, 'SIGTERM'); } catch (err) { if (err.code !== 'ESRCH') throw err; }
  }
  for (let i = 0; i < 100 && processes(state).length; i++) await delay(100);
  assert.deepEqual(processes(state), [], 'Runtime still using ' + state);
  fs.rmSync(state, { recursive: true, force: true });
}

export async function withFixture(revision, run) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'b4-fixture-'));
  const repo = path.join(tmp, 'repo');
  try {
    execFileSync('git', ['clone', '-q', '--no-hardlinks', '--no-checkout', path.resolve(import.meta.dirname, '../..'), repo]);
    execFileSync('git', ['-C', repo, 'checkout', '-q', '--detach', revision]);
    checkFixture(repo, revision);
    return await run(repo);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
