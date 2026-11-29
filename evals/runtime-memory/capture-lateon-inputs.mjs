#!/usr/bin/env node
// Instrumented capture only: all query/latency/resource claims are excluded.
// It runs the normal frozen Phase1 managed launcher, with a pass-through Node
// preload that captures the exact v6 provider input and forwards its result.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { ensureIndexed, settleSync, runQualificationQuery } from '../reranker-benchmark/run.mjs';
import { buildIsolatedEnvironment, inspectInstalledLauncher, loadSdk } from './session.mjs';
import { LinuxProcessLedger } from './process-evidence.mjs';
import { validateRegistration } from './workload.mjs';
import {
  copyIndexSeeds, loadRuntimePorts, observeHost, readRunArguments, sha256,
  signalKnownHostForCleanup, verifyArtifacts, verifyWorkspaces, waitForOwnedExit,
} from './runner-support.mjs';

export async function captureLateOnInputs({ configPath, outputDirectory }) {
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const registration = validateRegistration(JSON.parse(fs.readFileSync(config.registrationPath, 'utf8')));
  if (config.scope !== 'instrumentation-only-current-v6-input-capture'
      || !path.isAbsolute(config.preloadPath ?? '') || fs.existsSync(outputDirectory)) {
    throw new Error('Fresh, explicitly instrumented capture configuration is required');
  }
  const names = registration.workload.repos.map((repo) => repo.name);
  const launcher = inspectInstalledLauncher(config.launcherPath);
  fs.mkdirSync(outputDirectory, { mode: 0o700 });
  const captureDirectory = path.join(outputDirectory, 'inputs');
  fs.mkdirSync(captureDirectory, { mode: 0o700 });
  const tagPath = path.join(outputDirectory, 'active-case.json');
  const stateRoot = path.join(outputDirectory, 'state');
  const report = {
    schemaVersion: 1, scope: config.scope, startedAt: new Date().toISOString(),
    performanceAcceptance: false, qualityAcceptance: false,
    configSha256: sha256(fs.readFileSync(configPath)),
    registrationSha256: sha256(fs.readFileSync(config.registrationPath)),
    sourceIdentity: config.sourceIdentity, setup: [], cases: [], cleanupErrors: [],
  };
  const ledger = new LinuxProcessLedger();
  const sessions = new Map();
  let metadata;
  let observe;
  let timer;
  let failure;
  try {
    report.artifactsBefore = verifyArtifacts(config.artifacts);
    report.workspaces = verifyWorkspaces(names, config.workspaces);
    report.copies = copyIndexSeeds(names, config.workspaces, stateRoot);
    const settings = buildIsolatedEnvironment({
      stateRoot, roots: names.map((name) => config.workspaces[name].path),
      managedEnv: launcher.managedEnv, runtimeEnv: config.runtimeEnv,
    });
    const ports = await loadRuntimePorts(launcher.runtimeEntry);
    const identity = ports.buildSharedRuntimeIdentity(launcher.runtimeEntry, settings.effective);
    const paths = ports.resolveSharedRuntimePaths(identity, settings.effective);
    report.runtimeIdentityHash = identity.hash;
    report.recordedSettings = settings.recordedSettings;
    observe = () => {
      const current = observeHost({ ports, paths, identity, ledger, native: false });
      if (current) metadata = current;
      return ledger.capture('instrumented-input-capture');
    };
    timer = setInterval(() => { try { observe(); } catch { /* final receipt verifies identities */ } }, 200);
    const { Client, StdioClientTransport, clientModule } = loadSdk(config.sdkPackageJson);
    report.sdkModule = clientModule;
    for (const name of names) {
      const scoped = buildIsolatedEnvironment({
        stateRoot, roots: [config.workspaces[name].path],
        managedEnv: launcher.managedEnv, runtimeEnv: config.runtimeEnv,
      });
      // This diagnostic overlay is explicitly excluded from the strict
      // acceptance adapter, whose NODE_OPTIONS prohibition remains unchanged.
      const env = {
        ...scoped.env,
        NODE_OPTIONS: '--import=' + pathToFileURL(config.preloadPath).href,
        SATORI_CAPTURE_RUNTIME_ENTRY: launcher.runtimeEntry,
        SATORI_CAPTURE_DIRECTORY: captureDirectory,
        SATORI_CAPTURE_TAG_PATH: tagPath,
      };
      const transport = new StdioClientTransport({
        command: process.execPath, args: [config.launcherPath], env, stderr: 'pipe',
      });
      const start = transport.start.bind(transport);
      let pid;
      transport.start = async (...args) => {
        const result = await start(...args);
        pid = transport.pid;
        ledger.addRoot(pid, 'legacy-relay');
        return result;
      };
      const client = new Client({ name: 'satori-current-input-capture-' + name, version: '1.0.0' });
      const stderr = [];
      let stderrBytes = 0;
      let stderrDroppedBytes = 0;
      const errors = [];
      transport.stderr?.on('data', (chunk) => {
        const bytes = Buffer.from(chunk);
        const keep = Math.min(bytes.length, Math.max(0, 1024 * 1024 - stderrBytes));
        if (keep) { stderr.push(bytes.subarray(0, keep)); stderrBytes += keep; }
        stderrDroppedBytes += bytes.length - keep;
      });
      client.onerror = (error) => errors.push({ name: error.name, code: error.code ?? null });
      let lastResponse;
      const session = {
        client, get pid() { return pid; }, errors,
        async call(tool, args) {
          const started = performance.now();
          const result = await client.callTool({ name: tool, arguments: args }, { timeout: 180_000 });
          const text = result.content?.find((entry) => entry.type === 'text')?.text ?? '';
          let json;
          try { json = JSON.parse(text); } catch { json = null; }
          const response = { json, text, isError: result.isError === true, elapsedMs: performance.now() - started };
          if (tool === 'search_codebase') lastResponse = response;
          return response;
        },
        lastResponse: () => lastResponse,
        async close() { await client.close(); },
        saveStderr() {
          const file = path.join(outputDirectory, name + '.stderr.log');
          fs.writeFileSync(file, Buffer.concat(stderr), { flag: 'wx', mode: 0o600 });
          return { path: file, pid, stderrBytes, stderrDroppedBytes, errors };
        },
      };
      sessions.set(name, session);
      await client.connect(transport);
      observe();
    }
    for (const repo of registration.workload.repos) {
      const session = sessions.get(repo.name);
      const root = config.workspaces[repo.name].path;
      const indexed = await ensureIndexed(session, root);
      const sync = await settleSync(session, root);
      report.setup.push({ repo: repo.name, indexed, sync });
      for (const queryCase of repo.queries) {
        const tag = { repo: repo.name, id: queryCase.id, query: queryCase.query };
        fs.writeFileSync(tagPath, JSON.stringify(tag), { mode: 0o600 });
        const qualification = await runQualificationQuery({
          session, repoPath: root, queryCase, classifyPathCategory: ports.classifyPathCategory,
        });
        const row = { repo: repo.name, id: queryCase.id, qualification };
        report.cases.push(row);
        if (qualification.failed || !qualification.rerankApplied) {
          throw new Error('Capture query was not a current successful rerank: ' + repo.name + '/' + queryCase.id);
        }
        const key = repo.name + '-' + queryCase.id;
        const inputFile = path.join(captureDirectory, key + '.input.json');
        const resultFile = path.join(captureDirectory, key + '.result.json');
        const input = JSON.parse(fs.readFileSync(inputFile, 'utf8'));
        const providerResult = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
        const response = session.lastResponse().json;
        const stages = response.hints?.debugSearch?.candidateSurvival?.stages ?? [];
        const stage = stages.filter((value) => value.stage === 'reranker_input');
        if (stage.length !== 1 || stage[0].candidates.some((candidate) =>
          candidate.rerankInput?.projectionIdentity !== 'search_rerank_document_v6'
          || candidate.rerankInput?.queryProjectionIdentity !== 'search_rerank_query_v2')
          || JSON.stringify(stage[0].candidates.map((candidate) => candidate.rerankInput.documentSha256))
            !== JSON.stringify(input.documentSha256)
          || input.profileId !== 'lateon_offline_quality_projection_v7_d24'
          || input.documents.length < 1 || input.documents.length > 24
          || input.case.repo !== repo.name || input.case.id !== queryCase.id
          || providerResult.sequence !== input.sequence || providerResult.processPid !== input.processPid) {
          throw new Error('Captured arguments differ from the actual v7/D24 search provenance: ' + key);
        }
        row.inputSha256 = sha256(fs.readFileSync(inputFile));
        row.resultSha256 = sha256(fs.readFileSync(resultFile));
        row.documents = input.documents.length;
        row.processPid = input.processPid;
        row.documentHashesVerified = true;
        const responseFile = path.join(captureDirectory, key + '.response.json');
        fs.writeFileSync(responseFile, JSON.stringify(response), { flag: 'wx', mode: 0o600 });
        row.responseSha256 = sha256(fs.readFileSync(responseFile));
        process.stdout.write(JSON.stringify({ phase: 'v6-input-capture', repo: repo.name, id: queryCase.id, documents: row.documents }) + '\n');
      }
    }
    report.afterWorkload = observe();
    if (!metadata) throw new Error('Capture host ownership was never observed');
    report.hostSmapsRollup = fs.readFileSync('/proc/' + metadata.hostPid + '/smaps_rollup', 'utf8');
    const cases = report.cases.map(({ repo, id }) => {
      const key = repo + '-' + id;
      const input = JSON.parse(fs.readFileSync(path.join(captureDirectory, key + '.input.json'), 'utf8'));
      const result = JSON.parse(fs.readFileSync(path.join(captureDirectory, key + '.result.json'), 'utf8'));
      return { key: repo + '/' + id, repo, id, query: input.query, documents: input.documents,
        identities: input.identities, capturedResult: result.result,
        inputSha256: sha256(fs.readFileSync(path.join(captureDirectory, key + '.input.json'))),
        memoryAtEntry: input.memoryAtEntry, memoryAtReturn: result.memoryAtReturn,
        processPid: input.processPid };
    });
    const corpusPath = path.join(outputDirectory, 'corpus.json');
    const corpus = { schemaVersion: 1, scope: 'Exact current-v6 provider bytes for a v7/D24 worker-only probe',
      workloadDigest: registration.workloadDigest, cases };
    fs.writeFileSync(corpusPath, JSON.stringify(corpus), { flag: 'wx', mode: 0o600 });
    report.corpus = { path: corpusPath, sha256: sha256(fs.readFileSync(corpusPath)), cases: cases.length };
  } catch (error) {
    failure = error;
    report.error = { name: error.name, message: error.message };
  } finally {
    if (timer) clearInterval(timer);
    if (observe) {
      try { report.beforeCleanup = observe(); } catch (error) { report.cleanupErrors.push(error.message); }
    }
    report.sessions = [];
    for (const session of [...sessions.values()].reverse()) {
      try { await session.close(); } catch (error) { report.cleanupErrors.push(error.message); }
      report.sessions.push(session.saveStderr());
    }
    if (metadata) {
      try { report.hostCleanup = signalKnownHostForCleanup(ledger, metadata); }
      catch (error) { report.cleanupErrors.push(error.message); }
    }
    report.remainingProcesses = await waitForOwnedExit(ledger);
    report.ownedProcesses = ledger.inventory();
    try { report.artifactsAfter = verifyArtifacts(config.artifacts); }
    catch (error) { failure ??= error; report.error ??= { message: error.message }; }
    report.finishedAt = new Date().toISOString();
    report.passed = !failure && report.cases.length === 45 && report.remainingProcesses.length === 0
      && report.cleanupErrors.length === 0 && report.sessions.every((session) => session.errors.length === 0);
    const reportPath = path.join(outputDirectory, 'capture.json');
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    process.stdout.write(JSON.stringify({ phase: 'v6-capture-complete', passed: report.passed,
      receipt: reportPath, sha256: sha256(fs.readFileSync(reportPath)), corpus: report.corpus }) + '\n');
  }
  if (failure) throw failure;
  if (!report.passed) throw new Error('Current-input capture failed');
  return report;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await captureLateOnInputs(readRunArguments(process.argv.slice(2))); }
  catch (error) { process.stderr.write(error.message + '\n'); process.exitCode = 1; }
}
