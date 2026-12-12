// Run node evals/reranker-benchmark/qualify-tokenizers.mjs <managed runtime directory>.
// Compare the installed worker with a tokenizer-only substitution in a disposable copy.
import assert from 'node:assert/strict';
import { fork, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const runtime = resolve(process.argv[2]);
const modules = join(runtime, 'node_modules');
const mcp = join(modules, '@satori-code/mcp');
const read = path => fs.readFileSync(path, 'utf8');
const json = path => JSON.parse(read(path));
const profile = json(join(mcp, 'assets/lateon/runtime-profile-v7-d24.json'));
const modelDirectory = join(homedir(), '.satori/models/lateon', profile.identity.repository.split('/')[1] + '@' + profile.identity.revision);
for (const artifact of profile.artifacts) {
  assert.equal(createHash('sha256').update(fs.readFileSync(join(modelDirectory, artifact.path))).digest('hex'), artifact.sha256);
}
const require = createRequire(join(mcp, 'package.json'));
const { AutoTokenizer, env } = await import(join(modules, '@huggingface/transformers/dist/transformers.node.mjs'));
env.allowRemoteModels = false;
const baseline = await AutoTokenizer.from_pretrained(modelDirectory);
baseline.truncation_side = 'right';
const { Tokenizer } = await import(join(modules, '@huggingface/tokenizers/dist/tokenizers.mjs'));
const config = json(join(modelDirectory, 'tokenizer_config.json'));
const candidate = new Tokenizer(json(join(modelDirectory, 'tokenizer.json')), config);
function tokenize(tokenizer, config, text, { max_length }) {
  const limit = Math.min(max_length, config.model_max_length);
  const { ids, attention_mask } = tokenizer.encode(text);
  const tensor = values => ({
    data: BigInt64Array.from(values.slice(0, limit), BigInt),
    dims: [1, Math.min(values.length, limit)],
  });
  return { input_ids: tensor(ids), attention_mask: tensor(attention_mask) };
}

const samples = ['', ' \t\r\n', 'İstanbul Straße e\u0301 中文 العربية 🧑🏽‍💻', '[Q] [D] [MASK] [SEP] [CLS] [UNK]',
  'function readFile(path) { return fs.readFileSync(path); }', 'x\0y\r\n👩‍🔬'];
const boundary = length => Array(length - 3).fill('x').join(' ');
for (const kind of ['query', 'document']) {
  const limit = profile.inference[kind + 'TokenLimit'];
  const effective = Math.min(limit, config.model_max_length);
  const prefix = profile.inference[kind + 'Prefix'];
  const cases = [...samples.map(text => ({ text: prefix + text.toLowerCase() })),
    { text: prefix + samples[3] }, ...[...new Set([effective - 1, effective, effective + 1, limit, limit + 1])].map(length => ({ length, text: prefix + boundary(length) }))];
  for (const { text, length } of cases) {
    const options = { truncation: true, max_length: limit };
    const expected = baseline(text, options);
    const actual = tokenize(candidate, config, text, options);
    if (length) {
      assert.equal(baseline(text).input_ids.dims[1], length);
      assert.equal(actual.input_ids.dims[1], Math.min(effective, length));
    }
    for (const field of ['input_ids', 'attention_mask']) {
      assert.deepEqual(actual[field].dims, expected[field].dims);
      assert.deepEqual(actual[field].data, expected[field].data);
    }
  }
  console.log(kind, cases.length, 'matches, effective limit', effective);
}

const documents = [samples[4], samples[2], samples[3], 'export function sum(a,b) { return a+b }', samples[4],
  boundary(2047), boundary(2048), boundary(2049)];
const queries = ['Read a file from disk', samples[2], samples[3], boundary(257)];
async function scores(worker) {
  const child = fork(worker, [], { execArgv: [] });
  const exit = once(child, 'exit');
  async function request(payload, type) {
    const message = once(child, 'message', { signal: AbortSignal.timeout(90000) });
    child.send(payload);
    const [reply] = await Promise.race([message, exit.then(() => { throw Error('Premature worker exit'); })]);
    assert.equal(reply.type, type, JSON.stringify(reply));
    return reply.results;
  }
  try {
    await request({ type: 'initialize', modelDirectory, profile, encoderSessions: 1, intraOpThreads: 1 }, 'ready');
    const rows = [];
    for (const query of queries) {
      const row = await request({ type: 'rerank', requestId: rows.length + 1, query, documents,
        identities: documents.map((_, i) => String(documents.length - i)) }, 'result');
      assert.deepEqual(row.map(r => r.index).sort(), documents.map((_, i) => i));
      assert(row.every(r => Number.isFinite(r.relevanceScore)));
      rows.push(row);
    }
    return rows;
  } finally {
    if (child.connected) child.disconnect();
    await exit;
  }
}

const temp = fs.mkdtempSync(join(tmpdir(), 'lateon-diff-'));
try {
  const worker = 'lateon-reranker-worker.js';
  const encoder = 'lateon-reranker-encoder.js';
  const server = join(mcp, 'dist/server');
  const before = await scores(join(server, worker));
  fs.mkdirSync(join(temp, 'node_modules/@huggingface'), { recursive: true });
  for (const name of ['@huggingface/tokenizers', 'onnxruntime-node']) {
    fs.symlinkSync(join(modules, name), join(temp, 'node_modules', name));
  }
  fs.writeFileSync(join(temp, 'package.json'), '{"type":"module"}');
  const source = read(join(server, encoder));
  const start = source.indexOf('const [transformersModule, onnxRuntimeModule]');
  const end = source.indexOf('const session = await', start);
  assert(start > 0 && end > start);
  fs.writeFileSync(join(temp, encoder), source.slice(0, start) + `
    const onnxRuntimeModule = await import('onnxruntime-node');
    const { Tokenizer } = await import('@huggingface/tokenizers');
    const { readFileSync } = await import('node:fs');
    const load = name => JSON.parse(readFileSync(path.join(request.modelDirectory, name), 'utf8'));
    const config = load('tokenizer_config.json');
    const raw = new Tokenizer(load('tokenizer.json'), config);
    ${tokenize}
    const tokenizer = tokenize.bind(null, raw, config);
  ` + source.slice(end));
  const version = json(join(modules, '@huggingface/tokenizers/package.json')).version;
  const sourceWorker = read(join(server, worker));
  assert(sourceWorker.includes('request.profile.runtime.transformersJs') && sourceWorker.includes('resolvePackageVersion("@huggingface/transformers")'));
  fs.writeFileSync(join(temp, worker), sourceWorker.replace('request.profile.runtime.transformersJs', JSON.stringify(version))
    .replace('resolvePackageVersion("@huggingface/transformers")', 'resolvePackageVersion("@huggingface/tokenizers")'));
  const after = await scores(join(temp, worker));
  assert.deepEqual(after, before);
  console.log('Identical ordered scores', JSON.stringify(before));
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}

// The managed installer omits optional dependencies and explicitly names the
// host binaries. In particular, a hoisted v4 package cannot satisfy a v3 peer.
const npmRoot = execFileSync('npm', ['root', '-g'], { encoding: 'utf8' }).trim();
const Arborist = require(join(npmRoot, 'npm/node_modules/@npmcli/arborist'));
const tree = await new Arborist({ path: runtime }).loadActual();
function closure(mode) {
  const seen = new Set([tree]);
  for (const node of seen) {
    for (const [name, edge] of node.edgesOut) {
      if (mode === 'withoutSharpRoots' && node === tree && name.startsWith('@img/sharp')) continue;
      if (mode !== 'baseline' && node.name === '@satori-code/mcp' && name === '@huggingface/transformers') {
        seen.add(tree.children.get('@huggingface/tokenizers'));
      } else if (edge.to && !edge.dev && !edge.optional && edge.valid) seen.add(edge.to);
    }
  }
  return seen;
}
const full = closure('baseline');
assert.equal(full.size, tree.inventory.size, 'Baseline does not account for all installed packages');
assert(full.has(tree.children.get('@huggingface/transformers')));
for (const mode of ['baseline', 'retainSharpRoots', 'withoutSharpRoots']) {
  const kept = closure(mode);
  for (const name of ['onnxruntime-node', '@huggingface/tokenizers', '@satori-code/core', '@satori-code/mcp']) {
    assert(kept.has(tree.children.get(name)), name);
  }
  const removed = [...full].filter(node => !kept.has(node)).map(node => node.location).sort();
  assert.equal(kept.has(tree.children.get('@huggingface/transformers')), mode === 'baseline');
  assert(removed.every(loc => loc.startsWith('node_modules/') && !/[?*[]/.test(loc)));
  for (const node of kept) assert(!removed.some(loc => node.location.startsWith(loc + '/')));
  const excludes = removed.map(loc => '--exclude=' + loc);
  const run = (cmd, args) => execFileSync(cmd, args, { cwd: runtime, encoding: 'utf8' }).trim();
  const installed = Number(run('du', ['-sb', ...excludes, 'node_modules']).split(/\s/)[0]);
  const packed = Number(run('bash', ['-o', 'pipefail', '-c',
    'tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner "$@" -cf - node_modules | gzip -n -1 | wc -c',
    'measure', ...excludes]));
  console.log(JSON.stringify({ mode, installed, packed, removed }));
}
