#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { requestDiagnostic, parkedTransportFailures } from './diagnostics.mjs';
import { LinuxProcessLedger } from './process-evidence.mjs';
import { buildIsolatedEnvironment, inspectInstalledLauncher, openInstalledSession } from './session.mjs';
import { inspectParkedAuthorityFiles } from './state-evidence.mjs';
import { validateRegistration } from './workload.mjs';
import {
  loadRuntimePorts, observeHost, processGroupGone, readRunArguments, sameProcessLive,
  sha256, sleep, validateRunConfig, verifyArtifacts, verifyWorkspaces, waitForOwnedExit,
} from './runner-support.mjs';

// First real integration gate only. It deliberately makes no search, watcher,
// continuation, resource-budget or latency-qualification claim.
export async function runTransportSmoke({ configPath, outputDirectory }) {
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const registration = validateRegistration(JSON.parse(fs.readFileSync(config.registrationPath, 'utf8')));
  const names = validateRunConfig(config, registration, outputDirectory);
  if (config.arm !== 'candidate' || config.scenario !== 'three') throw new Error('Native smoke requires the three-client candidate configuration');
  fs.mkdirSync(outputDirectory, { mode: 0o700 });
  const stateRoot = path.join(outputDirectory, 'state');
  fs.mkdirSync(stateRoot, { mode: 0o700 });
  const report = {
    schemaVersion: 1, scope: 'Normal-installed-launcher transport and lifecycle smoke',
    doesNotQualify: ['search quality', 'continuations', 'watchers/overflow', 'memory budgets', 'warm/wake latency'],
    startedAt: new Date().toISOString(), stateRoot, cycles: [], protocolErrors: [], remainingProcesses: [],
    engineRetirements: [],
  };
  const ledger = new LinuxProcessLedger();
  const sessions = [];
  let diagnostic;
  let refreshStatus;
  let failure;
  try {
    report.artifactsBefore = verifyArtifacts(config.artifacts);
    report.workspaces = verifyWorkspaces(names, config.workspaces);
    const launcher = inspectInstalledLauncher(config.launcherPath);
    const settings = buildIsolatedEnvironment({
      stateRoot, roots: names.map((name) => config.workspaces[name].path),
      managedEnv: launcher.managedEnv, runtimeEnv: config.runtimeEnv,
    });
    const ports = await loadRuntimePorts(launcher.runtimeEntry);
    const identity = ports.buildSharedRuntimeIdentity(launcher.runtimeEntry, settings.effective);
    const paths = ports.resolveSharedRuntimePaths(identity, settings.effective);
    let metadata;
    const status = async (command = 'status') => {
      metadata = observeHost({ ports, paths, identity, ledger, native: true });
      ledger.capture('ownership');
      if (!metadata?.diagnosticSocketPath || !ports.nativeProtocolVersion) throw new Error('Native diagnostic discovery is unavailable');
      if (metadata.nativeProtocolVersion !== ports.nativeProtocolVersion) throw new Error('Native metadata protocol version differs from the installed contract');
      diagnostic = {
        socketPath: metadata.diagnosticSocketPath, protocolVersion: ports.nativeProtocolVersion,
        runtimeIdentityHash: identity.hash,
        expectedBroker: { pid: metadata.hostPid, bootId: metadata.bootId, processStartTime: metadata.processStartTime },
      };
      const response = await requestDiagnostic({ ...diagnostic, command });
      if (response.status.engine) {
        const engine = response.status.engine;
        const observation = ledger.observeRoot(engine.pid, 'engine', {
          bootId: engine.bootId, startTime: engine.processStartTime,
        }, { allowKnownRetirement: response.status.phase === 'preparing' });
        if (observation.observation === 'retired-known') report.engineRetirements.push({
          at: new Date().toISOString(), phase: response.status.phase, ...observation,
        });
      }
      ledger.capture('ownership');
      return response;
    };
    refreshStatus = status;
    report.launcher = { path: config.launcherPath, sha256: launcher.launcherSha256, runtimeEntry: launcher.runtimeEntry };
    report.sourceIdentity = config.sourceIdentity;
    report.recordedSettings = settings.recordedSettings;
    report.runtimeIdentityHash = identity.hash;
    for (const name of names) {
      const session = await openInstalledSession({
        launcherPath: config.launcherPath, stateRoot, roots: [config.workspaces[name].path],
        runtimeEnv: config.runtimeEnv, sdkPackageJson: config.sdkPackageJson,
        name: 'satori-native-lifecycle-smoke-' + name,
        onSpawn: (pid) => ledger.addRoot(pid, 'native-relay'),
        onConnectionFailure: ({ stderr, ...evidence }) => {
          fs.writeFileSync(path.join(outputDirectory, name + '-failed-stderr.log'), stderr, { flag: 'wx', mode: 0o600 });
          report.failedConnection = { name, ...evidence };
        },
      });
      sessions.push(session);
      await status();
    }
    const firstTools = await Promise.all(sessions.map(async (session) => {
      await session.client.ping({ timeout: 10000 });
      const tools = await session.client.listTools({}, { timeout: 10000 });
      return { sha256: sha256(JSON.stringify(tools)), tools: tools.tools?.length ?? 0 };
    }));
    report.firstTools = firstTools;
    if (firstTools.some((tools) => tools.tools === 0 || tools.sha256 !== firstTools[0].sha256)) {
      throw new Error('Initial tools/list differs between native frontends');
    }
    const frontendIdentities = sessions.map((session) => ledger.identity(session.pid));
    const executable = fs.realpathSync(config.nativeExecutable);
    for (const session of sessions) {
      if (fs.readlinkSync('/proc/' + session.pid + '/exe') !== executable) throw new Error('Frontend is not the installed native relay');
    }
    report.frontends = frontendIdentities;
    for (let cycle = 1; cycle <= 3; cycle++) {
      const before = await status();
      const engine = before.status.engine;
      if (!engine) throw new Error('Ping did not wake a real engine');
      const admission = await status('request-park');
      const row = { cycle, previousEngine: engine, parkAdmission: admission };
      report.cycles.push(row);
      if (!admission.accepted) throw new Error('Ordinary request-park refused a drained smoke session');
      let parked;
      const deadline = performance.now() + 30000;
      while (performance.now() < deadline) {
        const observed = await status();
        if (observed.status.phase === 'failed') throw new Error('Broker failed while preparing park');
        if (observed.status.phase === 'sleeping') { parked = observed.status; break; }
        await sleep(25);
      }
      if (!parked) throw new Error('Broker did not complete ordinary parking');
      row.parked = parked;
      row.authority = inspectParkedAuthorityFiles(stateRoot);
      row.engineGone = !sameProcessLive(ledger, engine);
      row.groupGone = processGroupGone(engine.pid);
      row.transportFailures = parkedTransportFailures(parked, {
        expectedSessions: 3, expectedBroker: before.status.broker,
      });
      const last = parked.lastHibernate;
      if (row.transportFailures.length || !row.authority.passed || !row.engineGone || !row.groupGone
          || last?.epoch !== engine.epoch || last?.engine?.pid !== engine.pid
          || last?.engine?.bootId !== engine.bootId || last?.engine?.processStartTime !== engine.processStartTime
          || last?.drain?.sessions !== 3 || last.drain.operations !== 0
          || last.drain.activeToolCalls !== 0 || last.drain.watchParityReady !== true) {
        throw new Error('Park lacks matching transport, drain, lease or process proof');
      }
      const started = performance.now();
      await Promise.all(sessions.map((session) => session.client.ping({ timeout: 10000 })));
      row.descriptivePingWakeMs = performance.now() - started;
      const tools = await Promise.all(sessions.map((session) => session.client.listTools({}, { timeout: 10000 })));
      row.toolsEqual = tools.every((result, index) => sha256(JSON.stringify(result)) === firstTools[index].sha256);
      row.frontendsUnchanged = sessions.every((session, index) => {
        const current = ledger.identity(session.pid);
        const original = frontendIdentities[index];
        return current && original && current.pid === original.pid && current.startTime === original.startTime
          && current.bootId === original.bootId && current.state !== 'Z';
      });
      row.afterWake = (await status()).status;
      if (!row.toolsEqual || !row.frontendsUnchanged || !row.afterWake.engine
          || row.afterWake.engine.epoch <= engine.epoch || row.afterWake.engine.pid === engine.pid
          || sessions.some((session) => session.evidence().prematureCloseEvents || session.evidence().protocolErrors.length)) {
        throw new Error('Frontend continuity or actual engine replacement failed');
      }
      process.stdout.write(JSON.stringify({ phase: 'native-smoke-cycle', cycle, passed: true }) + '\n');
    }
  } catch (error) {
    failure = error;
    report.error = { name: error.name, message: error.message };
  } finally {
    // Recover the ordinary diagnostic endpoint even if SDK attachment failed
    // before the first successful ping. It does not wake or create an engine.
    if (refreshStatus) {
      try { report.preCleanupStatus = (await refreshStatus()).status; }
      catch (error) { report.cleanupDiscoveryError = { message: error.message }; }
    }
    for (const session of sessions.reverse()) {
      try { await session.close(); } catch (error) { report.protocolErrors.push({ code: error.code ?? 'CLIENT_CLOSE_FAILED' }); }
      fs.writeFileSync(path.join(outputDirectory, 'session-' + session.pid + '-stderr.log'), session.stderr(), { flag: 'wx', mode: 0o600 });
      const evidence = session.evidence();
      report.protocolErrors.push(...evidence.protocolErrors);
      if (evidence.prematureCloseEvents) report.protocolErrors.push({ code: 'PREMATURE_CLOSE', count: evidence.prematureCloseEvents });
    }
    if (diagnostic) {
      try { report.shutdown = await requestDiagnostic({ ...diagnostic, command: 'shutdown', timeoutMs: 30000 }); }
      catch (error) {
        if (ledger.remaining().some((row) => row.role === 'broker')) report.protocolErrors.push({ code: 'SHUTDOWN_FAILED', message: error.message });
      }
    }
    report.remainingProcesses = await waitForOwnedExit(ledger);
    report.ownedProcesses = ledger.inventory();
    try { report.artifactsAfter = verifyArtifacts(config.artifacts); }
    catch (error) { report.error ??= { message: error.message }; failure ??= error; }
    report.finishedAt = new Date().toISOString();
    report.passed = !failure && report.cycles.length === 3 && !report.protocolErrors.length && !report.remainingProcesses.length;
    const output = path.join(outputDirectory, 'smoke.json');
    fs.writeFileSync(output, JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    process.stdout.write(JSON.stringify({ phase: 'native-smoke-finished', passed: report.passed, receipt: output, sha256: sha256(fs.readFileSync(output)) }) + '\n');
  }
  if (failure) throw failure;
  if (!report.passed) throw new Error('Native lifecycle smoke failed');
  return report;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await runTransportSmoke(readRunArguments(process.argv.slice(2))); }
  catch (error) { process.stderr.write(error.message + '\n'); process.exitCode = 1; }
}
