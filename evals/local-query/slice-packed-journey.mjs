import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { LinuxProcessLedger, startBufferedSampling } from '../runtime-memory/process-evidence.mjs';
import { sha256, sleep, waitForOwnedExit } from '../runtime-memory/runner-support.mjs';
import { median, quantile } from '../runtime-memory/contracts.mjs';
import { nativeObservationCounter } from './slice-gate.mjs';
import { makeEvidence } from './slice-packed-evidence.mjs';
import { checkOutcomes } from './slice-oracle.mjs';
import { pathToFileURL } from 'node:url';
import { preparePackedSlice, digest, frozenPackedInputs, limits, exactPublicationReady, writeConfigLauncher } from './slice-packed-inputs.mjs';

const [mode, configPath, out] = process.argv.slice(2);
assert(['run','review'].includes(mode) && path.isAbsolute(configPath) && path.isAbsolute(out),
  'use slice-packed-journey.mjs run|review /abs/config.json /abs/output');
const plan = preparePackedSlice(configPath, out);
const { fixture, builds, noise, output, workspace, home, commonEnv, contracts, pairs } = plan;
const json = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const save = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { flag:'wx', mode:0o600 });
const useNative = arm => !noise && arm === 'candidate';
function checkNativeTreatment(arm, phases){
  assert(phases && Object.values(phases).every(n => Number.isSafeInteger(n) && n >= 0));
  for (const phase of ['coldRead', 'editRead', 'warm', 'reopen']) {
    assert.equal(phases[phase], 0, 'read path started native observation: ' + phase);
  }
  for (const phase of ['create', 'sync']) {
    if (useNative(arm)) assert(phases[phase] >= 1, 'writer did not use native observation: ' + phase);
    else assert.equal(phases[phase], 0, 'control ran native observation: ' + phase);
  }
}
const beginLimitMs = 90_000;
const mutationLimitMs = 240_000;
const first = fixture.initial, next = fixture.edited;
const third = 'stagingInterruptedObservationCase';
const word = name => new RegExp('\\b' + name + '\\b');
const failPhase = new Set(['failed','blocked','cancelled']);
const program = fs.realpathSync(process.execPath);
const observedSessions = new Set();
let activeSession = null;
let proof;
const frozen = () => frozenPackedInputs(plan, import.meta.filename);

function restoreWorkspace() {
  fs.rmSync(workspace, { recursive: true, force: true }); // owned disposable path
  fs.mkdirSync(workspace, { mode: 0o700 });
  execFileSync('tar', ['-xf', fixture.tar, '--no-same-owner', '--no-same-permissions', '-C', workspace], { timeout: 30_000 });
  assert.equal(fs.realpathSync.native(workspace), workspace, 'workspace must be canonical');
  const editFile = path.join(workspace, fixture.editPath);
  assert.equal(digest(editFile), fixture.fixtureSourceSha256, 'initial source differs from the pinned Git archive');
  assert.equal(digest(path.join(workspace, fixture.controlPath)), fixture.controlSourceSha256, 'control file differs from the archive');
  const original = fs.readFileSync(editFile, 'utf8');
  const make = name => original.replaceAll(new RegExp('\\b' + first + '\\b','g'), name);
  assert.equal(original.split(first).length - 1, fixture.oldCount, 'wrong exact rename count');
  assert(!word(next).test(original) && !word(third).test(original), 'new name already present');
  return { editFile, original, edited: make(next), provisional: make(third) };
}

async function connect(arm, state, onCreate = () => {}) {
  fs.mkdirSync(state, { recursive: true, mode: 0o700 });
  const install = builds[arm];
  const require = createRequire(install.sdkPackageJson);
  const clientModule = fs.realpathSync(require.resolve('@modelcontextprotocol/client'));
  assert(clientModule.startsWith(install.runtimeRoot + '/'), 'MCP SDK escaped the packaged install');
  const { Client } = require('@modelcontextprotocol/client');
  const { StdioClientTransport } = require('@modelcontextprotocol/client/stdio');
  const env = {
    ...commonEnv, POTION_HELPER_PATH: install.potionHelper, SATORI_STATE_ROOT: state,
    SATORI_VECTOR_PATH: path.join(state, 'vector', 'native'),
    SATORI_SESSION_ROOTS_JSON: JSON.stringify([workspace]),
    ...(useNative(arm) ? { SATORI_RUST_SOURCE_OBSERVE: '1' } : {}),
  };
  const wire = new StdioClientTransport({ command: program, args: [install.entry], env, cwd: workspace, stderr: 'pipe' });
  const ledger = new LinuxProcessLedger();
  const start = wire.start.bind(wire);
  let birth, phase = 'connect';
  wire.start = async (...args) => {
    const out = await start(...args);
    birth = ledger.addRoot(wire.pid, 'installed-mcp');
    onCreate({ ledger, phase: () => phase });
    return out;
  };
  const client = new Client({ name: 'satori-packed-real-qualification', version: '1.0.0' });
  let errors = [], tail = '', closed = false, killed = false;
  const observationTrace = nativeObservationCounter();
  client.onerror = e => { if (!closed && !killed) errors.push({ name: e.name, code: e.code ?? null }); };
  wire.stderr?.setEncoding('utf8').on('data', s => {
    observationTrace.write(s);
    tail = (tail + s).slice(-5000);
  });
  const at = performance.now();
  const s = {
    get birth() { return birth; },
    get errors() { return errors; },
    get tail() { return tail; },
    observationTrace: observationTrace.count, ledger, state,
    phase(p) { phase = p; },
    async call(name, args, timeout = 30_000) {
      const r = await client.callTool({ name, arguments: args }, { timeout });
      const txt = r.content?.find(x => x.type === 'text')?.text ?? '';
      if (r.isError) throw Error(`${name} rejected: ${txt.slice(0, 500)}`);
      try { return JSON.parse(txt); } catch { throw Error(`${name} did not return its JSON contract`); }
    },
    async hardStop() {
      const live = ledger.capture('before-hard-stop');
      assert(live.complete && live.processes.length > 1, 'test did not witness a live mutation worker');
      const current = ledger.identity(birth.pid);
      assert.equal(current?.startTime, birth.startTime, 'MCP identity changed before the test signal');
      assert.equal(current?.bootId, birth.bootId);
      killed = true;
      process.kill(birth.pid, 'SIGKILL'); // Only the process launched for this fixture.
      await s.close();
    },
    async close() {
      if (closed) return;
      closed = true;
      await client.close();
      const alive = await waitForOwnedExit(ledger, 5000);
      assert.equal(alive.length, 0, 'owned MCP worker did not exit');
      if (activeSession === s) activeSession = null;
    },
  };
  activeSession = s;
  const timeout = setTimeout(() => void s.close().catch(() => {}), beginLimitMs);
  try { await client.connect(wire); } catch (e) { throw Error(`installed MCP connect failed: ${e.message} ${tail.slice(-800)}`); }
  finally { clearTimeout(timeout); }
  s.connectMs = performance.now() - at;
  assert(birth && !observedSessions.has(birth.pid + ':' + birth.startTime), 'process was not a fresh installed MCP');
  observedSessions.add(birth.pid + ':' + birth.startTime);
  const cmd = fs.readFileSync('/proc/' + birth.pid + '/cmdline', 'utf8').split('\0').filter(Boolean);
  assert.equal(fs.realpathSync(cmd[1]), fs.realpathSync(install.entry), 'connected process did not execute the installed MCP entry');
  const listed = await client.listTools();
  assert(listed.tools.some(x => x.name === 'manage_index') && listed.tools.some(x => x.name === 'search_codebase'), 'installed stdio MCP lacked the actual tools');
  s.entry = cmd[1];
  return s;
}

const operationId = call => call?.pendingSync?.operationId ?? call?.operation?.id;
const publicationId = call => call?.publication?.publicationId;
function status(s) { return s.call('manage_index', { path: workspace, action: 'status' }); }
async function begin(s, action) {
  s.phase(action);
  const response = await s.call('manage_index', { path: workspace, action });
  const id = operationId(response);
  const phase = response.operation?.phase ?? response.pendingSync?.phase;
  assert(id && !failPhase.has(phase) && !['error','blocked'].includes(response.status),
    `could not start ${action}: ${JSON.stringify({ status: response.status, phase, reason: response.reason }).slice(0, 450)}`);
  return id;
}
async function complete(s, id) {
  const deadline = performance.now() + mutationLimitMs;
  while (performance.now() < deadline) {
    const observed = await status(s);
    const op = observed.operation;
    if (op?.id === id && failPhase.has(op.phase)) {
      throw Error(`operation ${id} ended ${op.phase}: ${String(op.error ?? observed.reason ?? '').slice(0, 420)}`);
    }
    // GenerationWorkflow uses the exact mutation id as the publication id.
    // Status shows only the latest operation, so a follow-up no-op can replace
    // the terminal receipt without changing this exact durable publication.
    if (exactPublicationReady(observed,id,()=>proof.current(s.state).id)) {
      return { id, status:observed };
    }
    await sleep(100);
  }
  throw Error('no completed publication before limit for ' + id);
}

async function search(s, needle, expectedFile, expectedSource = needle) {
  const result = await s.call('search_codebase', {
    path: workspace, query: needle, scope: 'runtime', format: 'json', limit: 8,
    resultMode: 'grouped', groupBy: 'symbol', debugMode: 'summary',
  }, 30_000);
  assert.equal(result.status, 'ok', 'search was not ready for ' + needle);
  const hits = result.results.map(hit => {
    const file = hit.target?.file;
    const content = hit.sourceExcerpt?.content ?? hit.sourceExcerpt?.text ?? '';
    return {
      file, label: hit.displayLabel ?? hit.target?.symbolLabel ?? null, symbolId: hit.target?.symbolId ?? null,
      startLine: hit.sourceExcerpt?.startLine ?? hit.target?.span?.startLine ?? null,
      endLine: hit.sourceExcerpt?.endLine ?? hit.target?.span?.endLine ?? null,
      hasExpected: word(expectedSource).test(content),
      hasOld: word(first).test(content),
    };
  });
  assert(hits.some(h => h.file === expectedFile), `missing independently expected file for ${needle}: ${JSON.stringify(hits.map(x => x.file)).slice(0,400)}`);
  return hits;
}

async function definition(s, name, file, hits) {
  const hit = hits.find(row => row.file === file && row.symbolId);
  assert(hit, 'search did not provide an exact symbol ID for ' + name);
  const answer = await s.call('read_file', {
    codebaseRoot: workspace, path: file, format: 'json',
    open_symbol: { contractVersion: 2, symbolId: hit.symbolId, context: { preset: 'definition', include: { source: true } } },
  }, 90_000);
  // The documented open_symbol envelope returns definition source as a JSON
  // string field. Match the actual Go declaration, not a bare echoed label.
  const text = JSON.stringify(answer);
  assert(!['error', 'not_found', 'blocked'].includes(answer.status), 'open_symbol did not return a definition for ' + name);
  assert(new RegExp('(?:func (?:\\(.*?\\)\\s+)?|function )' + name + '\\s*\\(').test(text),
    'MCP definition source did not contain the expected declaration: ' + name + ', shape ' + Object.keys(answer).join(','));
  if (name === next) assert(!word(first).test(text), 'old identifier still in the definition');
  return { file, name, rank: hits.indexOf(hit) + 1 };
}

async function interrupt(s, state, originalId, files, hard = false) {
  const original = proof.current(state);
  assert.equal(original.id, originalId);
  fs.writeFileSync(files.editFile, files.provisional);
  const id = await begin(s, 'sync');
  const until = performance.now() + beginLimitMs;
  let staged;
  while (performance.now() < until) {
    const candidate = proof.candidate(state, id);
    const leaseRecord = proof.lease(state);
    if (candidate?.phase === 'collection_created' && leaseRecord?.lease?.operationId === id) {
      staged = candidate.phase;
      break;
    }
    assert.equal(proof.current(state).id, originalId, 'cannot claim interruption after activation');
    await sleep(20);
  }
  assert.equal(staged, 'collection_created', 'did not observe a persisted unpublished candidate while its lease was live');
  const at = performance.now();
  if (hard) {
    await s.hardStop();
    assert.equal(proof.current(state).pointerSha256, original.pointerSha256, 'hard stop changed the current pointer');
    fs.writeFileSync(files.editFile, files.original);
    return { hardStoppedBeforeActivation:true, priorRetained:true, preActivationPhase:staged, operationId:id };
  }
  const cancelled = await s.call('manage_index', { path: workspace, action: 'cancel', operationId: id });
  assert.equal(cancelled.reason, 'cancellation_requested', 'server did not accept exact cancellation');
  const untilSettled = performance.now() + beginLimitMs;
  let settled = false;
  while (performance.now() < untilSettled) {
    const row = proof.lease(state);
    if (!row?.lease && row?.terminalOperation?.id === id && row.terminalOperation.phase === 'cancelled') {
      const read = await status(s);
      if (read.operation?.id === id && read.operation.phase === 'cancelled' && !read.hints?.activeMutation) {
        settled = true;
        break;
      }
    }
    assert.equal(proof.current(state).id, originalId, 'cancelled operation displaced prior publication');
    await sleep(80);
  }
  assert(settled, 'cancelled operation did not release its lease and become terminal');
  const after = proof.current(state);
  assert.equal(after.pointerSha256, original.pointerSha256, 'cancel changed the current pointer bytes');
  assert.equal(after.pubSha256, original.pubSha256, 'cancel changed the prior publication bytes');
  fs.writeFileSync(files.editFile, files.original);
  return { cancelMs: performance.now() - at, staged, priorRetained: true, leaseReleased: true };
}

function measured(sample) {
  assert(sample.samples.length >= 2 && sample.errors.length === 0 && sample.lostSamples === 0
    && sample.samples.every(s => s.complete && s.processes.length > 0 && Number.isFinite(s.pssMiB)),
  'incomplete installed-process memory sampling');
  return {
    intervalMs: sample.intervalMs, samples: sample.samples.map(s => ({ phase: s.phase, pssMiB: s.pssMiB })),
    peakPssMiB: Math.max(...sample.samples.map(s => s.pssMiB)),
  };
}

// Raw publication ids and file witnesses are deliberately unique per trial.
function comparableProof(value) {
  return { controls: value.controls, indexedFiles: value.indexedFiles, totalChunks: value.totalChunks,
    symbolCount: value.symbolCount, edgeCount: value.edgeCount, normalizedIndexBytes: value.normalizedIndexBytes,
    evidence: value.evidence };
}

async function trial(arm, pair, verify) {
  proof = makeEvidence({ install:builds[arm], workspace, fixture });
  const files = restoreWorkspace();
  const state = path.join(output, `state-${pair}-${arm}`);
  let session, sampler, cancel, interruptedReopenMs, memory;
  let nativeBatches = 0;
  const open = async sample => connect(arm, state, sample
    ? ({ ledger, phase }) => { sampler = startBufferedSampling(ledger, phase, { intervalMs: 200, maxSamples: 1800 }); }
    : undefined);
  async function close() {
    if (!session) return;
    sampler?.stop();
    sampler = null;
    nativeBatches += session.observationTrace();
    assert.deepEqual(session.errors, [], 'wire protocol errors in installed MCP session');
    await session.close();
    session = null;
  }
  try {
    const loadStart = os.loadavg()[0];
    session = await open(true);
    const serverPath = session.entry;
    const coldConnectMs = session.connectMs;
    console.log(JSON.stringify({ arm, pair, phase: 'connected-installed-stdio' }));
    const createAt = performance.now();
    const initial = (await complete(session, await begin(session, 'create'))).id;
    const fullCreateMs = performance.now() - createAt;
    const createBatches = session.observationTrace();
    session.phase('first-correct');
    const before = await search(session, first, fixture.editPath);
    const initialOutcome = await definition(session, first, fixture.editPath, before);
    const createToFirstCorrectMs = performance.now() - createAt;
    console.log(JSON.stringify({ arm, pair, phase: 'first-correct-indexed-source', createToFirstCorrectMs }));
    const initialMemory = measured(sampler.stop());
    const coldReadBatches = session.observationTrace() - createBatches;
    const oldProof = await proof.inspect(state, initial, first);
    if (verify) {
      cancel = await interrupt(session, state, initial, files);
      await close();
      const at = performance.now();
      session = await open(false);
      assert.equal(publicationId(await status(session)), initial, 'old index did not reopen after cancellation');
      const revived = await search(session, first, fixture.editPath);
      assert.deepEqual(revived, before, 'cancel/reopen changed the old ranked results');
      await definition(session, first, fixture.editPath, revived);
      interruptedReopenMs = performance.now() - at;
      const reopenedOld = await proof.inspect(state, initial, first);
      assert.deepEqual(comparableProof(reopenedOld), comparableProof(oldProof), 'reopened saved index after cancel differs');
      cancel.crash = await interrupt(session, state, initial, files, true);
      await close();
      session = await open(false);
      const restart = await status(session);
      assert.equal(publicationId(restart), initial, 'hard stop did not reopen the prior generation');
      assert(!restart.hints?.activeMutation, 'hard stop still looks active');
      // The coordinator excludes a dead lease from status, then replaces its
      // persisted record atomically at the next acquisition. Prove the owner
      // and process group are actually absent, not merely hidden by status.
      const stale = proof.lease(state)?.lease;
      if (stale) {
        assert.equal(stale.operationId,cancel.crash.operationId);
        for(const [pid,tick] of [[stale.pid,stale.processStartTime],[stale.executorPid,stale.executorProcessStartTime]]){
          if(!pid)continue;
          const current=session.ledger.identity(pid);
          assert(!current || current.state==='Z' || (tick && current.startTime!==tick),'hard-stopped lease still has a live owner');
        }
        if(stale.executorProcessGroupId)assert.throws(()=>process.kill(-stale.executorProcessGroupId,0), {code:'ESRCH'});
      }
      cancel.crash.deadLeaseOnly=!!stale;
      assert.deepEqual(await search(session, first, fixture.editPath), before);
      assert.deepEqual(comparableProof(await proof.inspect(state, initial, first)), comparableProof(oldProof));
      await close();
      session = await open(true);
    } else {
      await close();
      session = await open(true);
    }
    const editAt = performance.now();
    fs.writeFileSync(files.editFile, files.edited);
    const syncStartBatches = session.observationTrace();
    const synced = (await complete(session, await begin(session, 'sync'))).id;
    const syncBatches = session.observationTrace() - syncStartBatches;
    assert.notEqual(synced, initial, 'rename did not publish a new index');
    if (verify) assert(!proof.lease(state)?.lease,'next mutation did not finish and release its lease after recovery');
    session.phase('edit-answer');
    const after = await search(session, next, fixture.editPath, next);
    assert(after.every(h => !h.hasOld), 'stale identifier in fresh search result');
    const editedOutcome = await definition(session, next, fixture.editPath, after);
    const editToCorrectMs = performance.now() - editAt;
    const control = await search(session, fixture.controlSymbol, fixture.controlPath, fixture.controlSymbol);
    const stable = await definition(session, fixture.controlSymbol, fixture.controlPath, control);
    const editReadBatches = session.observationTrace() - syncStartBatches - syncBatches;
    const warmStartBatches = session.observationTrace();
    session.phase('warm-and-burst');
    const requests = [[next, fixture.editPath, after], [fixture.controlSymbol, fixture.controlPath, control]];
    async function sampled(req) {
      const at = performance.now();
      assert.deepEqual(await search(session, req[0], req[1]), req[2], 'warm or burst answer changed');
      return performance.now() - at;
    }
    const warm = [];
    for (let i=0;i<12;i++) warm.push(await sampled(requests[i%2]));
    const t = performance.now();
    const burst = await Promise.all([sampled(requests[0]),sampled(requests[1]),sampled(requests[0])]);
    const burstMs = performance.now()-t;
    const p95 = xs => quantile(xs,0.95);
    memory = measured(sampler.stop());
    const warmBatches = session.observationTrace() - warmStartBatches;
    const updatedProof = await proof.inspect(state, synced, next);
    await close();
    const reopenAt = performance.now();
    session = await open(false);
    assert.equal(publicationId(await status(session)), synced, 'new publication did not persist across reopen');
    const reopened = await search(session, next, fixture.editPath);
    assert.deepEqual(reopened, after, 'reopened result order changed');
    await definition(session, next, fixture.editPath, reopened);
    const reopenToCorrectMs = performance.now() - reopenAt;
    const nativePhases = { create: createBatches, sync: syncBatches, coldRead: coldReadBatches,
      editRead: editReadBatches, warm: warmBatches, reopen: session.observationTrace() };
    checkNativeTreatment(arm, nativePhases);
    await close();
    let cli = null;
    if (verify) {
      cli = await packedCli(arm, state, synced);
      const snap = proof.snapshotPath(state, synced);
      const saved = snap + '.qualification';
      fs.renameSync(snap, saved); // derived receipt only, disposable copy
      try {
        session = await open(false);
        assert.equal(publicationId(await status(session)), synced, 'fallback selected a different publication');
        const fallbackProof = await proof.inspect(state, synced, next, { requireSnapshot: false });
        for (const key of ['symbolsSha256', 'edgesSha256', 'chunksSha256']) {
          assert.equal(fallbackProof.evidence[key], updatedProof.evidence[key], 'fallback data differs: ' + key);
        }
        // Reuse the known symbol ID to exercise the authoritative symbol reader.
        await definition(session, next, fixture.editPath, after);
        assert.equal(fs.existsSync(snap), false, 'fallback result came from a rebuilt derived snapshot');
        cancel.fallback = fallbackProof;
      } finally {
        await close();
        fs.renameSync(saved, snap);
      }
    }
    assert(useNative(arm) ? nativeBatches >= 2 : nativeBatches === 0, 'missing or contaminated native treatment witness');
    const outcomes = { initial:initialOutcome, edited:editedOutcome, control:{file:stable.file,name:stable.name},
      oldGone:!after.some(h=>h.hasOld) };
    if (verify) outcomes.cli = cli;
    return { arm, pair, state, nativeBatches, nativePhases, serverPath, load: [loadStart, os.loadavg()[0]],
      outcomes,
      observations: { before, after, control, oldProof: comparableProof(oldProof), updatedProof: comparableProof(updatedProof) },
      metrics: { coldConnectMs,fullCreateMs,createToFirstCorrectMs,editToCorrectMs,reopenToCorrectMs,
        warmP50Ms:median(warm),warmP95Ms:p95(warm),burstMs,burstP95Ms:p95(burst),
        peakPssMiB: Math.max(initialMemory.peakPssMiB, memory.peakPssMiB) },
      samples: { initial: initialMemory, edit: memory },
      physicalIndex: {
        beforeBytes: oldProof.indexBytes, beforePathBytes: oldProof.pathBytes,
        afterBytes: updatedProof.indexBytes, afterPathBytes: updatedProof.pathBytes,
      },
      recovery: cancel ? { ...cancel, reopenMs: interruptedReopenMs } : null,
    };
  } catch (e) {
    if (session) e.message += '\nInstalled stderr tail: ' + session.tail.slice(-1000);
    throw e;
  } finally { await close(); }
}

async function packedCli(arm, state, publication) {
  const install = builds[arm], cliHome = path.join(state,'cli-home');
  const launcher = await writeConfigLauncher(install,cliHome);
  const ctl = spawnSync(program,[install.cliEntry,'--format','json','manage_index','--action','status','--path',workspace],{
    encoding:'utf8',timeout:40_000,maxBuffer:2*1024*1024,cwd:workspace,
    env:{...commonEnv,HOME:cliHome, XDG_CONFIG_HOME:path.join(cliHome,'config'), XDG_CACHE_HOME:path.join(cliHome,'cache'),
      POTION_HELPER_PATH:install.potionHelper,SATORI_STATE_ROOT:state,SATORI_VECTOR_PATH:path.join(state,'vector','native'),
      SATORI_SESSION_ROOTS_JSON:JSON.stringify([workspace]),
      ...(useNative(arm)?{SATORI_RUST_SOURCE_OBSERVE:'1'}:{})}
  });
  assert.equal(ctl.error,undefined);
  assert.equal(ctl.status,0,ctl.stderr);
  const output=JSON.parse(ctl.stdout), status=JSON.parse(output.content.find(x=>x.type==='text').text);
  assert.equal(publicationId(status),publication,'CLI opened another publication');
  assert(!status.hints?.activeMutation);
  return {exitCode:ctl.status,settledPublication:true,realInstalledLauncher:!!launcher};
}
function summarize(record, requiredPairs = pairs) {
  const { rows, fullRebuild, preflight } = record;
  assert.equal(rows.length, requiredPairs*2, 'incomplete matched pairs');
  assert.equal(preflight.length,noise?1:2,'missing correctness arms');
  const prime = preflight[0];
  for(const row of preflight){
    checkOutcomes(contracts,row.outcomes,row.outcomes);
    checkNativeTreatment(row.arm,row.nativePhases);
    assert.deepEqual(row.observations,prime.observations,'preflight changed the contract or storage');
    assert(row.recovery?.priorRetained && row.recovery?.fallback &&
      row.recovery?.crash?.hardStoppedBeforeActivation,'missing cancellation, crash or reader fallback');
  }
  for(let i=0;i<rows.length;i++){
    const row=rows[i], pair=(i >> 1)+1;
    assert.equal(row.pair,pair);
    assert.equal(row.arm,((i%2)^(pair%2===0))?'candidate':'baseline');
    assert.deepEqual(row.observations, prime.observations, 'stable result or index content differs across arms');
    assert(row.load.every(v => Number.isFinite(v) && v <= limits.load), 'machine load exceeded registered limit');
    assert(useNative(row.arm)?row.nativeBatches>=2:row.nativeBatches===0);
    checkNativeTreatment(row.arm,row.nativePhases);
    const cases = contracts.filter(c => c.id!=='cli');
    checkOutcomes(cases,row.outcomes,row.outcomes); // case contracts are independent even for this one arm
    assert(Object.values(row.metrics).every(v=>Number.isFinite(v)&&v>0),'missing measured value');
  }
  assert.deepEqual(fullRebuild, prime.observations.updatedProof, 'fresh rebuilt edited index differs');
  const metrics = Object.keys(prime.metrics);
  const measurements = Object.fromEntries(['baseline','candidate'].map(arm=>[
    arm,Object.fromEntries(metrics.map(k=>[k,median(rows.filter(r=>r.arm===arm).map(r=>r.metrics[k]))]))
  ]));
  const differences = Object.fromEntries(metrics.map(k=>[k,Array.from({length:requiredPairs},(_,i)=>{
    const [base,other]=rows.slice(i*2,i*2+2).toSorted((a,b)=>(a.arm==='baseline'?-1:1));
    return (other.metrics[k]-base.metrics[k])/base.metrics[k];
  })]));
  const limitsExceeded = metrics.filter(k=>{
    const a=measurements.baseline[k], b=measurements.candidate[k], {fraction,floor}=limits.metrics[k];
    return noise ? Math.abs(b-a)>Math.max(a*fraction,floor) : b-a>Math.max(a*fraction,floor);
  });
  return {correctness:'pass', pairs:requiredPairs, measurements,differences,limitsExceeded,
    performance:noise?'same-build-measured-noise':limitsExceeded.length?'regression-or-inconclusive':'inside-registered-budgets',
    defaultChanged:false,fullRebuild:Boolean(fullRebuild)};
}

async function rebuild() {
  proof = makeEvidence({ install:builds.baseline, workspace,fixture });
  const files = restoreWorkspace();
  fs.writeFileSync(files.editFile, files.edited);
  const state = path.join(output, 'clean-edited-reference');
  let s;
  try {
    s = await connect('baseline', state);
    const pub = (await complete(s, await begin(s, 'create'))).id;
    const hits = await search(s, next, fixture.editPath);
    await definition(s, next, fixture.editPath, hits);
    return comparableProof(await proof.inspect(state, pub, next));
  } finally { await s?.close(); }
}

if (mode === 'review') {
  const r = json(path.join(output, 'receipt.json'));
  const reg = json(path.join(output, 'registration.json'));
  assert.equal(r.status, 'complete', r.error ?? 'unfinished run');
  assert.equal(r.registrationSha256, sha256(JSON.stringify(reg)));
  assert.deepEqual(frozen(), reg.frozen, 'package, test source or host identity changed since the run');
  assert.deepEqual(reg.contracts,contracts);
  assert.deepEqual(reg.limits,limits);
  assert.equal(reg.pairs,pairs);
  const summary = summarize(r);
  assert.deepEqual(summary, r.summary);
  console.log(JSON.stringify(summary));
} else {
  fs.mkdirSync(output, { mode: 0o700 });
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const reg = {schema:3, fixture, contracts, limits, frozen:frozen(), pairs,
    policy:'offline packed MCP/CLI, fresh processes/index per arm with the same source path; OS cache not cleared',
    variants:{baseline:false,candidate:!noise}};
  save(path.join(output, 'registration.json'), reg);
  const record = { schema:3, registrationSha256:sha256(JSON.stringify(reg)), preflight:[], rows:[], status:'blocked' };
  try {
    for(const arm of noise?['baseline']:['baseline','candidate']) {
      const result=await trial(arm,0,true);
      checkOutcomes(contracts,result.outcomes,result.outcomes);
      if(record.preflight.length)assert.deepEqual(result.observations,record.preflight[0].observations);
      record.preflight.push(result);
    }
    record.fullRebuild=await rebuild();
    assert.deepEqual(record.fullRebuild,record.preflight[0].observations.updatedProof,'clean rebuild differs before timing');
    console.log(JSON.stringify({fixture:fixture.name,phase:'packed-correctness-passed-before-timing',arms:record.preflight.length}));
    for (let pair = 1; pair <= pairs; pair++) {
      const pairStart = performance.now();
      for (const arm of pair % 2 ? ['baseline','candidate'] : ['candidate','baseline']) {
        const row = await trial(arm, pair, false);
        record.rows.push(row);
        console.log(JSON.stringify({ arm,pair,fixture:fixture.name,nativeBatches:row.nativeBatches,
          nativePhases:row.nativePhases,metrics:row.metrics,load:row.load,elapsedMs:Math.round(performance.now()-pairStart) }));
      }
      summarize(record,pair);


    }
    assert.deepEqual(frozen(), reg.frozen, 'package, test source or host identity changed during the run');
    record.summary = summarize(record);
    record.status = 'complete';
  } catch (e) {
    record.error = e.message;
    process.exitCode = 1;
  } finally {
    await activeSession?.close().catch(() => {});
    save(path.join(output, 'receipt.json'), record);
  }
  console.log(JSON.stringify({ out: output, status: record.status, ...record.summary, error: record.error }));
}
