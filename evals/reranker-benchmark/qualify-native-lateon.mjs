import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { resolve } from 'node:path';
import { validProviderOutput, workerProbeWorkload } from '../runtime-memory/lateon-probe-contracts.mjs';
import { validateRegistration } from '../runtime-memory/workload.mjs';

const usage = 'node evals/reranker-benchmark/qualify-native-lateon.mjs '
  + '<node MCP package dir> <rust MCP package dir> <model dir> <registration.json> <corpus.json>';
const args = process.argv.slice(2);
if (args.length === 1 && args[0] === '--help') {
  console.log(usage);
  process.exit(0);
}
if (args.length !== 5) {
  console.error(usage);
  process.exit(2);
}

const [nodeMcp, rustMcp, modelDirectory, registrationPath, corpusPath] = args.map((value) => resolve(value));
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));
const profilePath = 'assets/lateon/runtime-profile-v7-d24.json';
const nodeProfile = readJson(resolve(nodeMcp, profilePath));
const rustProfile = readJson(resolve(rustMcp, profilePath));
for (const field of ['profileId', 'identity', 'artifacts', 'inference']) {
  assert.deepEqual(rustProfile[field], nodeProfile[field], `Mismatched profile ${field}`);
}
assert.equal(nodeProfile.inference.candidateDepth, 24);
const registration = validateRegistration(readJson(registrationPath));
const corpusBytes = readFileSync(corpusPath);
const { coldWaves, remainingCold, warmCases } = workerProbeWorkload(JSON.parse(corpusBytes), registration);
const coldCases = [...coldWaves.flatMap((wave) => wave.cases), ...remainingCold];
assert.deepEqual(coldCases.map(({ key }) => key).sort(), warmCases.map(({ key }) => key).sort());

const cap = Math.min(nodeProfile.inference.documentTokenLimit,
  readJson(resolve(modelDirectory, 'tokenizer_config.json')).model_max_length);
assert.equal(cap, 2047);
const unicode = 'İstanbul Straße e\u0301 中文 العربية 🧑🏽‍💻\r\n[Q] [D]';
// The repeated x tokens fill the window before the two different suffixes.
const longPrefix = 'x '.repeat(cap);
const mixed = {
  query: unicode,
  documents: [longPrefix + 'visible', unicode, longPrefix + 'discarded', 'export const x = 1;'],
  identities: ['z', 'b', 'a', 'c'],
};
const probes = [
  ['cold-mixed-unicode-and-cap', mixed],
  ['warm-mixed-unicode-and-cap', mixed],
  ['document-hit-and-miss', {
    query: 'Where is Unicode decoded?',
    documents: [unicode, 'function decode(bytes) { return new TextDecoder().decode(bytes); }'],
    identities: ['cached', 'new'],
  }],
  ['query-hit-document-miss', { query: unicode, documents: ['normalize text'], identities: ['new'] }],
];

function scoreBytes(score) {
  const bytes = Buffer.alloc(8);
  bytes.writeDoubleBE(score);
  return bytes.toString('hex');
}

function assertExact(actual, expected, count, label) {
  assert.ok(validProviderOutput(actual, count), `${label}: invalid actual results`);
  assert.ok(validProviderOutput(expected, count), `${label}: invalid expected results`);
  for (let rank = 0; rank < count; rank++) {
    assert.equal(actual[rank].index, expected[rank].index, `${label}: order at rank ${rank}`);
    assert.equal(scoreBytes(actual[rank].relevanceScore), scoreBytes(expected[rank].relevanceScore),
      `${label}: Float64 score at rank ${rank}, document ${actual[rank].index}`);
  }
}

async function runArm(mcpDirectory, profile, name, plan) {
  // Advanced serialization preserves signed zero on the same worker protocol.
  const child = fork(resolve(mcpDirectory, 'dist/server/lateon-reranker-worker.js'), [], {
    execArgv: [], serialization: 'advanced', stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const lifetime = new AbortController();
  const exited = new Promise((done) => {
    child.once('exit', (code, signal) => {
      lifetime.abort(new Error(`Worker exited (${signal ?? code})`));
      done({ code, signal });
    });
    child.on('error', (error) => {
      lifetime.abort(error);
      if (!child.pid) done({ code: null, signal: null });
    });
  });
  let requestId = 0;
  let completed = false;

  async function request(payload, expectedType, label) {
    const deadline = AbortSignal.timeout(90_000);
    try {
      const replyPromise = once(child, 'message', { signal: AbortSignal.any([lifetime.signal, deadline]) });
      child.send(payload, (error) => { if (error) lifetime.abort(error); });
      const [reply] = await replyPromise;
      assert.equal(reply?.type, expectedType, reply?.message ?? `Expected ${expectedType}`);
      assert.equal(reply.requestId, payload.requestId, 'Unexpected response request ID');
      return reply;
    } catch (error) {
      const cause = error.cause ?? error;
      throw new Error(`${name} ${label}: ${cause.message}`, { cause: error });
    }
  }

  async function rerank(input, label) {
    const { query, documents, identities } = input;
    const reply = await request({ type: 'rerank', requestId: ++requestId, query, documents,
      identities: identities ?? documents.map((_, index) => String(index)) }, 'result', label);
    assert.ok(validProviderOutput(reply.results, documents.length), `${name} ${label}: invalid results`);
    return reply.results;
  }

  try {
    const ready = await request({ type: 'initialize', modelDirectory, profile, ...plan }, 'ready', 'initialize');
    assert.equal(ready.modelRevision, profile.identity.revision);
    assert.equal(ready.projectionVersion, profile.identity.projectionVersion);
    assert.equal(ready.candidateDepth, profile.inference.candidateDepth);
    if (plan.concurrentCallers !== undefined) {
      assert.deepEqual(ready.executionPlan, plan, `${name}: native execution plan was not attested`);
    }
    const observations = new Map();
    for (const [phase, cases] of [['cold', coldCases], ['warm', warmCases]]) {
      for (const input of cases) {
        const label = `${phase}/${input.key}`;
        const results = await rerank(input, label);
        assertExact(results, input.capturedResult, input.documents.length, `${name} ${label} vs capture`);
        observations.set(label, results);
      }
    }
    for (const [label, input] of probes) observations.set(label, await rerank(input, label));
    const coldMixed = observations.get(probes[0][0]);
    const capped = coldMixed.filter(({ index }) => index === 0 || index === 2);
    assert.deepEqual(capped.map(({ index }) => index), [2, 0], `${name}: cap tie order`);
    assert.equal(scoreBytes(capped[0].relevanceScore), scoreBytes(capped[1].relevanceScore),
      `${name}: text beyond the document cap affected scoring`);
    assertExact(observations.get(probes[1][0]), coldMixed, mixed.documents.length, `${name}: warm score cache`);
    completed = true;
    return observations;
  } finally {
    if (child.connected) child.disconnect();
    const terminate = setTimeout(() => child.kill('SIGKILL'), 5_000);
    const status = await exited;
    clearTimeout(terminate);
    if (completed) assert.deepEqual(status, { code: 0, signal: null }, `${name}: worker cleanup failed`);
  }
}

const cpus = availableParallelism();
const nodePlan = { encoderSessions: 1, intraOpThreads: 4 };
const rustPlan = { encoderSessions: 1, intraOpThreads: 1, concurrentCallers: Math.min(4, cpus),
  affinityCpuCount: cpus, cpuMemArena: true };
const baseline = await runArm(nodeMcp, nodeProfile, 'Node', nodePlan);
const candidate = await runArm(rustMcp, rustProfile, 'Rust', rustPlan);
for (const [label, expected] of baseline) {
  assertExact(candidate.get(label), expected, expected.length, `${label}: Rust vs Node`);
}
console.log(JSON.stringify({ passed: true, modelRevision: nodeProfile.identity.revision,
  corpusSha256: createHash('sha256').update(corpusBytes).digest('hex'), capturedCases: warmCases.length,
  capturedComparisons: coldCases.length + warmCases.length, probeComparisons: probes.length, nodePlan, rustPlan }));
