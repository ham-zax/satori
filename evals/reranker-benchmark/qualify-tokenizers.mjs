// Run node evals/reranker-benchmark/qualify-tokenizers.mjs <baseline runtime directory> <candidate runtime directory>.
// Compare an unmodified Transformers.js baseline runtime with an unmodified direct-@huggingface/tokenizers candidate runtime.
// Token-level parity calls the candidate's actual production `createLateOnTokenizer` from dist/server/lateon-reranker-encoder.js.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

if (process.argv.length < 4) {
  console.error('Usage: node evals/reranker-benchmark/qualify-tokenizers.mjs <baseline runtime dir> <candidate runtime dir>');
  process.exit(2);
}

const baselineRuntime = resolve(process.argv[2]);
const candidateRuntime = resolve(process.argv[3]);
const baselineModules = join(baselineRuntime, 'node_modules');
const candidateModules = join(candidateRuntime, 'node_modules');
const baselineMcp = join(baselineModules, '@satori-code/mcp');
const candidateMcp = join(candidateModules, '@satori-code/mcp');
const read = (filePath) => fs.readFileSync(filePath, 'utf8');
const json = (filePath) => JSON.parse(read(filePath));

const baselineProfile = json(join(baselineMcp, 'assets/lateon/runtime-profile-v7-d24.json'));
const candidateProfile = json(join(candidateMcp, 'assets/lateon/runtime-profile-v7-d24.json'));
const modelDirectory = join(
  homedir(),
  '.satori/models/lateon',
  baselineProfile.identity.repository.split('/')[1] + '@' + baselineProfile.identity.revision,
);
for (const artifact of candidateProfile.artifacts) {
  assert.equal(
    createHash('sha256').update(fs.readFileSync(join(modelDirectory, artifact.path))).digest('hex'),
    artifact.sha256,
  );
}

// Confirm candidate runtime has retired Transformers.js, Sharp, and onnxruntime-web.
for (const retired of ['@huggingface/transformers', 'sharp', 'onnxruntime-web']) {
  assert.equal(
    fs.existsSync(join(candidateModules, retired)),
    false,
    `Candidate runtime must not install retired dependency '${retired}'.`,
  );
}

const { AutoTokenizer, env } = await import(
  pathToFileURL(join(baselineModules, '@huggingface/transformers/dist/transformers.node.mjs')).href
);
env.allowRemoteModels = false;
const baselineTokenizer = await AutoTokenizer.from_pretrained(modelDirectory);
baselineTokenizer.truncation_side = 'right';

// Exercise the candidate's actual production tokenizer function directly (no duplicated wrapper).
const { createLateOnTokenizer } = await import(
  pathToFileURL(join(candidateMcp, 'dist/server/lateon-reranker-encoder.js')).href
);
assert.equal(typeof createLateOnTokenizer, 'function', 'Candidate encoder must export createLateOnTokenizer');
const candidateTokenizer = await createLateOnTokenizer(modelDirectory);
const config = json(join(modelDirectory, 'tokenizer_config.json'));

const samples = [
  '',
  ' \t\r\n',
  'İstanbul Straße e\u0301 中文 العربية 🧑🏽‍💻',
  '[Q] [D] [MASK] [SEP] [CLS] [UNK]',
  'function readFile(path) { return fs.readFileSync(path); }',
  'x\0y\r\n👩‍🔬',
];
const boundary = (length) => Array(length - 3).fill('x').join(' ');
let totalTokenCases = 0;
for (const kind of ['query', 'document']) {
  const limit = candidateProfile.inference[kind + 'TokenLimit'];
  const effective = Math.min(limit, config.model_max_length);
  const prefix = candidateProfile.inference[kind + 'Prefix'];
  const cases = [
    ...samples.map((text) => ({ text: prefix + text.toLowerCase() })),
    { text: prefix + samples[3] },
    ...[...new Set([effective - 1, effective, effective + 1, limit, limit + 1])].map((length) => ({
      length,
      text: prefix + boundary(length),
    })),
  ];
  for (const { text, length } of cases) {
    const options = { truncation: true, max_length: limit };
    const expected = baselineTokenizer(text, options);
    const actual = candidateTokenizer(text, options);
    assert.ok(actual.input_ids.data instanceof BigInt64Array, 'input_ids.data must be BigInt64Array');
    assert.ok(actual.attention_mask.data instanceof BigInt64Array, 'attention_mask.data must be BigInt64Array');
    if (length) {
      assert.equal(baselineTokenizer(text).input_ids.dims[1], length);
      assert.equal(actual.input_ids.dims[1], Math.min(effective, length));
    }
    for (const field of ['input_ids', 'attention_mask']) {
      assert.deepEqual(actual[field].dims, expected[field].dims);
      assert.deepEqual(actual[field].data, expected[field].data);
    }
  }
  totalTokenCases += cases.length;
  console.log(kind, cases.length, 'matches, effective limit', effective);
}
assert.equal(totalTokenCases, 21);

const documents = [
  samples[4],
  samples[2],
  samples[3],
  'export function sum(a,b) { return a+b }',
  samples[4],
  boundary(2047),
  boundary(2048),
  boundary(2049),
];
const queries = ['Read a file from disk', samples[2], samples[3], boundary(257)];

async function scores(workerPath, profile) {
  const child = fork(workerPath, [], { execArgv: [] });
  const exit = once(child, 'exit');
  async function request(payload, type) {
    const message = once(child, 'message', { signal: AbortSignal.timeout(90000) });
    child.send(payload);
    const [reply] = await Promise.race([
      message,
      exit.then(() => {
        throw Error('Premature worker exit');
      }),
    ]);
    assert.equal(reply.type, type, JSON.stringify(reply));
    return reply.results;
  }
  try {
    await request({ type: 'initialize', modelDirectory, profile, encoderSessions: 1, intraOpThreads: 1 }, 'ready');
    const rows = [];
    for (const query of queries) {
      const row = await request(
        {
          type: 'rerank',
          requestId: rows.length + 1,
          query,
          documents,
          identities: documents.map((_, i) => String(documents.length - i)),
        },
        'result',
      );
      assert.deepEqual(row.map((r) => r.index).sort(), documents.map((_, i) => i));
      assert(row.every((r) => Number.isFinite(r.relevanceScore)));
      rows.push(row);
    }
    return rows;
  } finally {
    if (child.connected) child.disconnect();
    await exit;
  }
}

const baselineWorker = join(baselineMcp, 'dist/server/lateon-reranker-worker.js');
const candidateWorker = join(candidateMcp, 'dist/server/lateon-reranker-worker.js');
const before = await scores(baselineWorker, baselineProfile);
const after = await scores(candidateWorker, candidateProfile);
assert.deepEqual(after, before);
console.log('Token comparisons matched:', totalTokenCases);
console.log('Reranker scores matched:', after.reduce((sum, row) => sum + row.length, 0));
console.log('Identical ordered scores:', JSON.stringify(before));
