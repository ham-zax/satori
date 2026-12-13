// node evals/local-query/journey.mjs ENV_MANIFEST
// Uses the workspace build with the same local model assets as live.mjs.
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { buildIsolatedEnvironment, loadSdk } from '../runtime-memory/session.mjs';

const manifest = JSON.parse(fs.readFileSync(process.argv[2]));
const { Client, StdioClientTransport } = loadSdk(resolve('packages/mcp/package.json'));
const dir = fs.mkdtempSync(join(tmpdir(), 'satori-native-journey-'));
const root = join(dir, 'repo');
const runtimeEntry = resolve('packages/mcp/dist/index.js');
const stateRoot = join(dir, 'state');
const edit = name => fs.writeFileSync(join(root, 'validation.js'),
  'export function ' + name + '(token) { return token.startsWith("validated"); }\n');
const { env } = buildIsolatedEnvironment({
  stateRoot, roots: [root], managedEnv: {}, runtimeEnv: manifest.managedEnv,
  baseProcessEnv: { PATH: process.env.PATH, HOME: dir, LANG: 'C.UTF-8' },
});
// Control the edit boundary explicitly for this test.
env.MCP_ENABLE_WATCHER = 'false';
env.VECTOR_STORE_PROVIDER = 'Native';
env.SATORI_VECTOR_PATH = join(stateRoot, 'vector', 'native');
delete env.LANCEDB_PATH;
env.SATORI_CODEMODE = '0';

async function session(run) {
  const client = new Client({ name: 'native-journey', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath, args: [runtimeEntry],
    env, stderr: 'pipe',
  });
  let errors = '';
  transport.stderr.on('data', chunk => { errors = (errors + chunk).slice(-2100); });
  async function call(name, args) {
    const result = await client.callTool({ name, arguments: { path: root, ...args } });
    const text = result.content[0].text;
    assert(!result.isError, text.slice(0, 600));
    return JSON.parse(text);
  }
  async function publish(action) {
    const start = await call('manage_index', { action });
    const deadline = Date.now() + 60_000;
    let status = start;
    while (Date.now() < deadline) {
      status = await call('manage_index', { action: 'status' });
      const op = status.operation;
      assert(!['failed', 'blocked', 'cancelled'].includes(op?.phase), JSON.stringify(status).slice(0, 600));
      if (op?.phase === 'completed' && (!start.operation || start.operation.id === op.id)) {
        assert(status.publication?.publicationId);
        return status.publication.publicationId;
      }
      await delay(100);
    }
    throw Error('Publication did not finish: ' + JSON.stringify(status).slice(0, 600));
  }
  async function search(marker) {
    const result = await call('search_codebase', { query: 'Where does ' + marker + ' validate tokens?', limit: 5 });
    assert.equal(result.status, 'ok');
    assert(result.results.some(hit => hit.target.file === 'validation.js' &&
      hit.sourceExcerpt?.content?.includes(marker)), JSON.stringify(result).slice(0, 600));
  }
  try {
    await client.connect(transport);
    await run({ search, publish });
  } catch (error) {
    console.error(errors);
    throw error;
  } finally { await client.close(); }
}

try {
  fs.mkdirSync(root);
  fs.writeFileSync(join(root, 'caller.js'), 'export function normalizeToken(token) { return token.trim(); }\n');
  edit('verifyOldToken');
  let synced;
  await session(async ({ publish, search }) => {
    const first = await publish('create');
    await search('verifyOldToken');
    edit('verifyReplacementToken');
    const second = await publish('sync');
    assert.notEqual(first, second);
    synced = second;
    await search('verifyReplacementToken');
    console.log({ first, second });
  });
  // A successful search alone could hide a permanent fallback to sidecar reads.
  const require = createRequire(new URL('../../packages/core/dist/index.js', import.meta.url));
  const { readNavigationSnapshot } = require('./navigation/snapshot.js');
  const { snapshotSymbols } = require('./navigation/snapshot-index.js');
  const generation = fs.readdirSync(stateRoot, { recursive: true })
    .find(name => name.endsWith('/generations/' + synced));
  assert(generation);
  const snapshot = await readNavigationSnapshot({ publicationId: synced, normalizedRootPath: root,
    navigationRoot: join(stateRoot, generation, 'navigation') });
  assert(snapshot && snapshotSymbols.has(snapshot.registry.registry), 'sync must produce a readable native index');
  await session(({ search }) => search('verifyReplacementToken'));
  assert(fs.readdirSync(env.SATORI_VECTOR_PATH).some(name => name.endsWith('.sqi')));
  console.log('Native MCP create, search, sync, search and cold reopen passed');
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
