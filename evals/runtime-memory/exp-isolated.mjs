#!/usr/bin/env node
// Stage 3.2 isolated component memory attribution runner (Experiments A, B, C1, D, F, G).
// Spawns fresh child processes per treatment/trial so initialization and glibc arena
// state are never contaminated across components.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
import {
  parseMallocInfoSummary,
  readHostSnapshot,
  readProcStatMetrics,
  readProcStatusMetrics,
  readSmapsGrouped,
  readSmapsRollup,
  readV8MemorySnapshot,
  round2,
  summarizeNumericValues,
} from './attribution-metrics.mjs';

const SELF = fileURLToPath(import.meta.url);

function parseArgs(argv) {
  const out = {
    envManifest: null,
    seedsManifest: null,
    outFile: null,
    experiments: ['A', 'B', 'C1', 'D', 'F'],
    trials: 3,
    worker: null,
    workerArgs: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--env-manifest') { out.envManifest = path.resolve(argv[++i]); continue; }
    if (argv[i] === '--seeds-manifest') { out.seedsManifest = path.resolve(argv[++i]); continue; }
    if (argv[i] === '--out') { out.outFile = path.resolve(argv[++i]); continue; }
    if (argv[i] === '--experiments') { out.experiments = argv[++i].split(',').filter(Boolean); continue; }
    if (argv[i] === '--trials') { out.trials = Number(argv[++i]); continue; }
    if (argv[i] === '--worker') { out.worker = argv[++i]; continue; }
    if (argv[i] === '--worker-args') { out.workerArgs = JSON.parse(argv[++i]); continue; }
    throw new Error('Unknown argument: ' + argv[i]);
  }
  return out;
}

function createProbe(probePath) {
  if (!probePath) return null;
  const { createRequire } = process.getBuiltinModule('node:module');
  const req = createRequire(import.meta.url);
  return req(probePath);
}

function captureSelf(label, allocator, { doGc = true, trim = false, includeSmaps = false } = {}) {
  if (doGc && typeof global.gc === 'function') {
    global.gc();
    global.gc();
  }
  let alloc = null;
  let mallocInfo = null;
  if (allocator) {
    const raw = typeof allocator.details === 'function' ? allocator.details(trim) : allocator(trim);
    const { mallocInfoXml, ...rest } = raw;
    alloc = Object.fromEntries(Object.entries(rest).map(([k, v]) => [k, typeof v === 'number' && !['ordblks', 'hblks'].includes(k) ? round2(v / 1048576) : v]));
    if (mallocInfoXml) mallocInfo = parseMallocInfoSummary(mallocInfoXml);
  }
  const rollup = readSmapsRollup(process.pid);
  const v8Mem = readV8MemorySnapshot();
  const stat = readProcStatMetrics(process.pid);
  const status = readProcStatusMetrics(process.pid);
  const smaps = includeSmaps ? readSmapsGrouped(process.pid) : null;
  const residualAnonMiB = round2((rollup.pssAnonMiB ?? 0) - v8Mem.heapUsedMiB - v8Mem.externalMiB);
  return {
    label,
    atMs: round2(performance.now()),
    os: {
      pssMiB: round2(rollup.pssMiB),
      rssMiB: round2(rollup.rssMiB),
      pssAnonMiB: round2(rollup.pssAnonMiB),
      pssFileMiB: round2(rollup.pssFileMiB),
      pssShmemMiB: round2(rollup.pssShmemMiB),
      privateDirtyMiB: round2(rollup.privateDirtyMiB),
      privateCleanMiB: round2(rollup.privateCleanMiB),
      sharedCleanMiB: round2(rollup.sharedCleanMiB),
      swapPssMiB: round2(rollup.swapPssMiB),
      vmSizeMiB: status.vmSizeMiB,
      vmHwmMiB: status.vmHwmMiB,
      threads: status.threads,
      minflt: stat.minflt,
      majflt: stat.majflt,
    },
    v8: {
      heapUsedMiB: v8Mem.heapUsedMiB,
      heapTotalMiB: v8Mem.heapTotalMiB,
      externalMiB: v8Mem.externalMiB,
      arrayBuffersMiB: v8Mem.arrayBuffersMiB,
      mallocedMiB: v8Mem.mallocedMiB,
      peakMallocedMiB: v8Mem.peakMallocedMiB,
    },
    residualAnonMiB,
    allocator: alloc,
    mallocInfo,
    ...(smaps ? { smapsGrouped: smaps.grouped, smapsTop: smaps.topMappings.slice(0, 12) } : {}),
  };
}

async function runWorkerA(args) {
  const allocator = args.withProbe ? createProbe(args.probePath) : null;
  const stages = [];
  stages.push(captureSelf('bare-node', allocator, { includeSmaps: true }));
  if (args.stopAfter === 'bare-node') return { stages };

  const core = await import(pathToFileURL(args.coreEntry).href);
  stages.push(captureSelf('core-loaded', allocator, { includeSmaps: true }));
  if (args.stopAfter === 'core-loaded') return { stages };

  const mcpDir = path.dirname(args.runtimeEntry);
  const configMod = await import(pathToFileURL(path.join(mcpDir, 'config.js')).href);
  const sharedMod = await import(pathToFileURL(path.join(mcpDir, 'server/shared-runtime.js')).href);
  stages.push(captureSelf('mcp-modules-loaded', allocator, { includeSmaps: true }));
  if (args.stopAfter === 'mcp-modules-loaded') return { stages };

  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 's32-expA-'));
  try {
    process.env.SATORI_STATE_ROOT = tmpState;
    process.env.LANCEDB_PATH = path.join(tmpState, 'vector', 'lancedb');
    for (const [k, v] of Object.entries(args.managedEnv)) process.env[k] = v;
    const rawConfig = configMod.createMcpConfig();
    const { config, runtimeFingerprint } = await configMod.resolveMcpRuntimeBootstrap(rawConfig);
    stages.push(captureSelf('config-resolved', allocator));

    const host = new sharedMod.SharedRuntimeHost(config, runtimeFingerprint, 'mcp');
    stages.push(captureSelf('host-constructed-unused', allocator, { includeSmaps: true }));
    await host.shutdown();
    stages.push(captureSelf('host-shutdown-gc', allocator));
    if (allocator) stages.push(captureSelf('host-shutdown-trimmed', allocator, { trim: true }));
  } finally {
    fs.rmSync(tmpState, { recursive: true, force: true });
  }
  void core;
  return { stages };
}

async function runWorkerB(args) {
  const allocator = args.withProbe ? createProbe(args.probePath) : null;
  const stages = [];
  stages.push(captureSelf('before-lancedb', allocator));

  const runtimeNm = path.join(args.runtimeRoot, 'node_modules');
  const lancedb = await import(pathToFileURL(path.join(runtimeNm, '@lancedb/lancedb/dist/index.js')).href);
  await import(pathToFileURL(path.join(runtimeNm, 'apache-arrow/Arrow.node.mjs')).href).catch(() => undefined);
  stages.push(captureSelf('lancedb-loaded', allocator, { includeSmaps: true }));

  const tmpDb = fs.mkdtempSync(path.join(os.tmpdir(), 's32-expB-'));
  try {
    fs.cpSync(args.vectorDir, tmpDb, { recursive: true });
    const session = new lancedb.Session(128n * 1024n * 1024n, 128n * 1024n * 1024n);
    const conn = await lancedb.connect(tmpDb, { session });
    stages.push(captureSelf('connected', allocator));

    const tableNames = await conn.tableNames();
    const targetName = args.collectionName && tableNames.includes(args.collectionName)
      ? args.collectionName
      : tableNames[0];
    const table = await conn.openTable(targetName);
    stages.push(captureSelf('table-opened', allocator));

    const rowCount = await table.countRows();
    stages.push(captureSelf('count-rows', allocator));

    // Read one real stored vector to use as a realistic cosine query vector
    const sampleRows = await table.query().select(['vector']).limit(1).toArray();
    const qVec = Array.from(sampleRows[0].vector);
    const DATA_FIELDS = ['id', 'content', 'relativePath', 'startLine', 'endLine', 'fileExtension', 'metadataJson'];

    async function doDense(narrow = false) {
      const cols = narrow ? ['id', '_distance'] : [...DATA_FIELDS, '_distance'];
      const rows = await table.query()
        .nearestTo(qVec)
        .distanceType('cosine')
        .bypassVectorIndex()
        .select(cols)
        .limit(32)
        .toArray();
      if (!narrow) {
        return rows.map((r) => ({ id: r.id, score: 1 - r._distance, meta: JSON.parse(r.metadataJson), len: r.content.length }));
      }
      return rows.map((r) => ({ id: r.id, score: 1 - r._distance }));
    }

    async function doLexical(term) {
      const rows = await table.query()
        .fullTextSearch(new lancedb.MatchQuery(term, 'lexicalText', { operator: lancedb.Operator.Or }))
        .select([...DATA_FIELDS, '_score'])
        .limit(32)
        .toArray();
      return rows.map((r) => ({ id: r.id, score: r._score, meta: JSON.parse(r.metadataJson), len: r.content.length }));
    }

    const terms = ['verify', 'detector', 'cache', 'secret', 'token', 'config', 'client', 'error', 'handler', 'parse'];

    if (args.order === 'dense-first') {
      await doDense(false);
      stages.push(captureSelf('first-dense', allocator, { includeSmaps: true }));
      for (let i = 0; i < 10; i += 1) await doDense(false);
      stages.push(captureSelf('repeat-dense-10', allocator));

      await doLexical(terms[0]);
      stages.push(captureSelf('first-lexical', allocator, { includeSmaps: true }));
      for (let i = 0; i < 10; i += 1) await doLexical(terms[i % terms.length]);
      stages.push(captureSelf('repeat-lexical-10', allocator));
    } else if (args.order === 'lexical-first') {
      await doLexical(terms[0]);
      stages.push(captureSelf('first-lexical', allocator, { includeSmaps: true }));
      for (let i = 0; i < 10; i += 1) await doLexical(terms[i % terms.length]);
      stages.push(captureSelf('repeat-lexical-10', allocator));

      await doDense(false);
      stages.push(captureSelf('first-dense', allocator, { includeSmaps: true }));
      for (let i = 0; i < 10; i += 1) await doDense(false);
      stages.push(captureSelf('repeat-dense-10', allocator));
    } else if (args.order === 'narrow-only') {
      await doDense(true);
      stages.push(captureSelf('first-dense-narrow', allocator, { includeSmaps: true }));
      for (let i = 0; i < 10; i += 1) await doDense(true);
      stages.push(captureSelf('repeat-dense-narrow-10', allocator));
    }

    if (args.order !== 'narrow-only') {
      for (let i = 0; i < 5; i += 1) {
        await doDense(false);
        await doLexical(terms[i % terms.length]);
      }
      stages.push(captureSelf('hybrid-5', allocator, { includeSmaps: true }));
    }

    table.close();
    conn.close();
    stages.push(captureSelf('closed-gc', allocator, { includeSmaps: true }));
    if (allocator) stages.push(captureSelf('trimmed', allocator, { trim: true, includeSmaps: true }));
    return { rowCount, targetName, order: args.order, stages };
  } finally {
    fs.rmSync(tmpDb, { recursive: true, force: true });
  }
}

async function runWorkerC1(args) {
  const allocator = args.withProbe ? createProbe(args.probePath) : null;
  const stages = [];
  const core = await import(pathToFileURL(args.coreEntry).href);
  const navSnapMod = await import(pathToFileURL(path.join(path.dirname(args.coreEntry), 'navigation/snapshot.js')).href);
  stages.push(captureSelf('core-loaded', allocator));

  const store = new core.JsonNavigationStore({ persistentSnapshots: true });
  stages.push(captureSelf('store-constructed', allocator));

  const inputs = args.roots.map((r) => ({
    normalizedRootPath: r.repoPath,
    publicationId: r.publicationId,
    navigationRoot: r.navigationRoot,
  }));

  // Measure raw snapshot read for root 0 independently first
  const rawSnap = await navSnapMod.readNavigationSnapshot(inputs[0]);
  stages.push(captureSelf('snapshot-deserialized-1root', allocator, { includeSmaps: true }));
  void rawSnap;

  // Now measure via JsonNavigationStore (which caches registry, verification, adjacency)
  const reg0 = await store.getManifest(inputs[0]);
  if (reg0.status !== 'ok') throw new Error('Registry load failed: ' + reg0.reason);
  stages.push(captureSelf('registry-1root', allocator));

  const ver0 = await store.verifyRelationships({
    ...inputs[0],
    expectedSymbolRegistryManifestHash: reg0.manifestHash,
  });
  if (ver0.status !== 'ok') throw new Error('Verification failed: ' + ver0.reason);
  stages.push(captureSelf('verification-1root', allocator));

  const adj0 = await store.getRelationshipAdjacency({
    ...inputs[0],
    expectedSymbolRegistryManifestHash: reg0.manifestHash,
  });
  if (adj0.status !== 'ok') throw new Error('Adjacency failed: ' + adj0.reason);
  stages.push(captureSelf('adjacency-1root', allocator, { includeSmaps: true }));

  const sampleFiles = [...reg0.registry.symbolsByFile.keys()].slice(0, 10);
  await store.getAnalysisEvidenceForFiles({
    ...inputs[0],
    expectedSymbolRegistryManifestHash: reg0.manifestHash,
    files: sampleFiles,
  });
  stages.push(captureSelf('analysis-evidence-10files', allocator));

  await store.getRelationships({
    ...inputs[0],
    expectedSymbolRegistryManifestHash: reg0.manifestHash,
  });
  stages.push(captureSelf('full-relationships-1root', allocator, { includeSmaps: true }));

  await store.getAllResolutionClaims({
    ...inputs[0],
    expectedSymbolRegistryManifestHash: reg0.manifestHash,
  });
  stages.push(captureSelf('resolution-claims-1root', allocator));

  // Load remaining roots (2 and 3)
  for (let i = 1; i < inputs.length; i += 1) {
    const reg = await store.getManifest(inputs[i]);
    if (reg.status === 'ok') {
      await store.verifyRelationships({ ...inputs[i], expectedSymbolRegistryManifestHash: reg.manifestHash });
      await store.getRelationshipAdjacency({ ...inputs[i], expectedSymbolRegistryManifestHash: reg.manifestHash });
    }
  }
  stages.push(captureSelf('three-roots-loaded', allocator, { includeSmaps: true }));

  await store.drainPendingSnapshotWrites();
  // Release internal caches via prototype/map inspection for diagnostic measurement
  for (const field of ['registries', 'relationships', 'relationshipAdjacencies', 'relationshipVerifications']) {
    const cache = store[field];
    if (cache && cache.entries) {
      for (const [root, entry] of [...cache.entries]) cache.release(root, entry);
    }
  }
  stages.push(captureSelf('released-gc', allocator, { includeSmaps: true }));
  if (allocator) stages.push(captureSelf('trimmed', allocator, { trim: true, includeSmaps: true }));

  return {
    root0Stats: {
      symbols: reg0.registry.symbolsByInstanceId.size,
      files: reg0.registry.symbolsByFile.size,
      adjacencyRecords: adj0.adjacency.recordCount,
      validatedRecords: adj0.adjacency.validatedRecordCount,
    },
    stages,
  };
}

async function runWorkerD(args) {
  const allocator = args.withProbe ? createProbe(args.probePath) : null;
  const stages = [];
  stages.push(captureSelf('bare-node', allocator));

  const runtimeNm = path.join(args.runtimeRoot, 'node_modules');
  const coreDist = path.dirname(args.coreEntry);

  if (args.analyzer === 'oxc') {
    const oxc = await import(pathToFileURL(path.join(runtimeNm, 'oxc-parser/src-js/index.js')).href);
    stages.push(captureSelf('oxc-loaded', allocator, { includeSmaps: true }));
    const tsFiles = args.sampleFiles.slice(0, 60);
    let parsedCount = 0;
    for (const f of tsFiles) {
      const src = fs.readFileSync(f, 'utf8');
      oxc.parseSync(f, src);
      parsedCount += 1;
    }
    stages.push(captureSelf('oxc-parsed-60', allocator, { includeSmaps: true }));
    if (allocator) stages.push(captureSelf('oxc-trimmed', allocator, { trim: true }));
    return { analyzer: 'oxc', parsedCount, stages };
  }

  if (args.analyzer === 'tree-sitter') {
    const adapter = await import(pathToFileURL(path.join(coreDist, 'language-analysis/tree-sitter-adapter.js')).href);
    stages.push(captureSelf('treesitter-module-loaded', allocator));
    let parsedGo = 0;
    for (const f of args.goFiles.slice(0, 40)) {
      const src = fs.readFileSync(f, 'utf8');
      await adapter.analyzeWithTreeSitter({ relativePath: path.relative(args.goRoot, f), language: 'go', content: src });
      parsedGo += 1;
    }
    stages.push(captureSelf('treesitter-go-40', allocator, { includeSmaps: true }));
    let parsedPy = 0;
    for (const f of args.pyFiles.slice(0, 40)) {
      const src = fs.readFileSync(f, 'utf8');
      await adapter.analyzeWithTreeSitter({ relativePath: path.relative(args.pyRoot, f), language: 'python', content: src });
      parsedPy += 1;
    }
    stages.push(captureSelf('treesitter-go-py-80', allocator, { includeSmaps: true }));
    if (allocator) stages.push(captureSelf('treesitter-trimmed', allocator, { trim: true }));
    return { analyzer: 'tree-sitter', parsedGo, parsedPy, stages };
  }

  if (args.analyzer === 'wasm-semantic') {
    const wasmMod = await import(pathToFileURL(path.join(coreDist, 'semantic/wasm/wasm-threaded-analyzer.js')).href);
    const analyzer = new wasmMod.ThreadedWasmSemanticProjectAnalyzer(undefined, { idleReleaseMs: 0 });
    stages.push(captureSelf('wasm-semantic-constructed', allocator));
    const sourceFiles = args.goFiles.slice(0, 80).map((f) => ({
      path: path.relative(args.goRoot, f),
      source: fs.readFileSync(f, 'utf8'),
    }));
    const evidence = await analyzer.analyze({ language: 'go', rootPath: args.goRoot, sourceFiles, auxiliaryFiles: [] });
    stages.push(captureSelf('wasm-semantic-after-analyze', allocator, { includeSmaps: true }));
    await analyzer.releaseIdleWorker();
    stages.push(captureSelf('wasm-semantic-after-release-worker', allocator, { includeSmaps: true }));
    if (allocator) stages.push(captureSelf('wasm-semantic-trimmed', allocator, { trim: true }));
    return { analyzer: 'wasm-semantic', files: sourceFiles.length, resolvedFiles: evidence.occurrencesByFile.size, stages };
  }

  if (args.analyzer === 'typescript') {
    const core = await import(pathToFileURL(args.coreEntry).href);
    const tsMod = await import(pathToFileURL(path.join(coreDist, 'relationships/typescript-semantic-analyzer.js')).href);
    const store = new core.JsonNavigationStore({ persistentSnapshots: true });
    const regState = await store.getManifest(args.tsNavInput);
    if (regState.status !== 'ok') throw new Error('TS nav load failed: ' + regState.reason);
    const analyzer = new tsMod.TypeScriptSemanticProjectAnalyzer();
    stages.push(captureSelf('ts-analyzer-constructed', allocator));
    const result = await analyzer.analyze({
      rootPath: args.tsRoot,
      language: 'typescript',
      registry: regState.registry,
    });
    stages.push(captureSelf('ts-after-analyze', allocator, { includeSmaps: true }));
    if (typeof analyzer.dispose === 'function') await analyzer.dispose();
    stages.push(captureSelf('ts-after-dispose-gc', allocator, { includeSmaps: true }));
    if (allocator) stages.push(captureSelf('ts-trimmed', allocator, { trim: true, includeSmaps: true }));
    return { analyzer: 'typescript', claims: result?.claims?.length ?? 0, stages };
  }

  throw new Error('Unknown analyzer: ' + args.analyzer);
}

async function runWorkerF(args) {
  const { LinuxProcessLedger } = await import('./process-evidence.mjs');
  const ledger = new LinuxProcessLedger();
  const mcpDir = path.dirname(args.runtimeEntry);

  if (args.target === 'potion') {
    const embMod = await import(pathToFileURL(path.join(mcpDir, 'embedding.js')).href);
    const t0 = performance.now();
    const potion = await embMod.createEmbeddingInstance({
      encoderProvider: 'Potion',
      encoderModel: args.managedEnv.EMBEDDING_MODEL,
      encoderOutputDimension: 256,
      potionHelperPath: args.managedEnv.POTION_HELPER_PATH,
      potionModelPath: args.managedEnv.POTION_MODEL_PATH,
      potionRequestTimeoutMs: 5000,
    });
    await potion.detectDimension();
    const initMs = round2(performance.now() - t0);
    const readChildren = (label) => {
      const childPids = ledger.children(process.pid, []);
      if (!childPids.length) return { label, missing: true };
      let pssMiB = 0; let rssMiB = 0; let pssAnonMiB = 0; let pssFileMiB = 0;
      for (const cpid of childPids) {
        const r = readSmapsRollup(cpid);
        pssMiB += r.pssMiB; rssMiB += r.rssMiB; pssAnonMiB += r.pssAnonMiB; pssFileMiB += r.pssFileMiB;
      }
      const s = readSmapsGrouped(childPids[0]);
      return {
        label,
        helperCount: childPids.length,
        pssMiB: round2(pssMiB),
        rssMiB: round2(rssMiB),
        pssAnonMiB: round2(pssAnonMiB),
        pssFileMiB: round2(pssFileMiB),
        smapsGrouped: s.grouped,
      };
    };
    const stages = [readChildren('potion-ready')];
    await potion.embedQuery('find secret verification cache implementation');
    stages.push(readChildren('potion-after-1-query'));
    for (let i = 0; i < 50; i += 1) {
      await potion.embedQuery(`search query number ${i} for detector and token validation`);
    }
    stages.push(readChildren('potion-after-50-queries'));
    if (typeof potion.close === 'function') await potion.close();
    return { target: 'potion', initMs, stages };
  }

  if (args.target === 'lateon') {
    const lateonMod = await import(pathToFileURL(path.join(mcpDir, 'server/lateon-reranker.js')).href);
    let workerPid = null;
    const reranker = new lateonMod.LateOnReranker({
      modelDirectory: args.managedEnv.SATORI_LATEON_MODEL_PATH,
      profileId: args.managedEnv.SATORI_LATEON_PROFILE,
      executionPlan: { encoderSessions: 1, intraOpThreads: 4 },
      idleShutdownMs: 0,
      onExecutionPlanSelected: (obs) => { workerPid = obs.workerPid; },
    });
    const t0 = performance.now();
    await reranker.waitUntilReady();
    const initMs = round2(performance.now() - t0);
    const readWorker = (label) => {
      if (!workerPid) return { label, missing: true };
      const r = readSmapsRollup(workerPid);
      const s = readSmapsGrouped(workerPid);
      return {
        label,
        pid: workerPid,
        pssMiB: round2(r.pssMiB),
        rssMiB: round2(r.rssMiB),
        pssAnonMiB: round2(r.pssAnonMiB),
        pssFileMiB: round2(r.pssFileMiB),
        smapsGrouped: s.grouped,
      };
    };
    const stages = [readWorker('lateon-ready')];
    const makeDocs = (offset) => Array.from({ length: 24 }, (_, idx) => (
      `// File src/module_${offset}_${idx}.ts\nexport function verifyToken_${offset}_${idx}(input: string): boolean {\n  return input.length > 0 && input.startsWith("tok_");\n}\n`
    ));
    const q1Start = performance.now();
    await reranker.rerank('verify token implementation', makeDocs(0));
    const firstRerankMs = round2(performance.now() - q1Start);
    stages.push(readWorker('lateon-after-1-rerank-24docs'));

    for (let i = 1; i <= 15; i += 1) {
      await reranker.rerank(`query ${i} verify token`, makeDocs(i));
    }
    stages.push(readWorker('lateon-after-15-reranks'));

    for (let i = 16; i <= 45; i += 1) {
      await reranker.rerank(`query ${i} detector scan`, makeDocs(i));
    }
    stages.push(readWorker('lateon-after-45-reranks'));
    await reranker.close();
    return { target: 'lateon', initMs, firstRerankMs, stages };
  }

  throw new Error('Unknown F target: ' + args.target);
}

function spawnWorker(workerName, workerArgs, extraEnv = {}) {
  const stdout = execFileSync(process.execPath, [
    '--expose-gc',
    SELF,
    '--worker', workerName,
    '--worker-args', JSON.stringify(workerArgs),
  ], {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, ...extraEnv },
  });
  const lines = stdout.trim().split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (lines[i].startsWith('__STAGE32_RESULT__')) {
      return JSON.parse(lines[i].slice('__STAGE32_RESULT__'.length));
    }
  }
  throw new Error('Worker ' + workerName + ' did not emit a result marker');
}

function summarizeStageTrials(trials, pathFn = (s) => s.os?.pssMiB ?? s.pssMiB) {
  const labels = trials[0].stages.map((s) => s.label);
  const summary = {};
  for (const label of labels) {
    const matching = trials.map((t) => t.stages.find((s) => s.label === label)).filter(Boolean);
    const pss = summarizeNumericValues(matching.map(pathFn));
    const rss = summarizeNumericValues(matching.map((s) => s.os?.rssMiB ?? s.rssMiB));
    const anon = summarizeNumericValues(matching.map((s) => s.os?.pssAnonMiB ?? s.pssAnonMiB));
    const file = summarizeNumericValues(matching.map((s) => s.os?.pssFileMiB ?? s.pssFileMiB));
    const heapUsed = matching[0].v8 ? summarizeNumericValues(matching.map((s) => s.v8.heapUsedMiB)) : null;
    const external = matching[0].v8 ? summarizeNumericValues(matching.map((s) => s.v8.externalMiB)) : null;
    const residual = matching[0].residualAnonMiB !== undefined ? summarizeNumericValues(matching.map((s) => s.residualAnonMiB)) : null;
    const allocInUse = matching[0].allocator ? summarizeNumericValues(matching.map((s) => s.allocator.allocator)) : null;
    const glibcFree = matching[0].allocator ? summarizeNumericValues(matching.map((s) => s.allocator.glibcFree)) : null;
    const arenaFree = matching[0].mallocInfo ? summarizeNumericValues(matching.map((s) => s.mallocInfo.totalFreeInArenasMiB)) : null;
    const arenaCount = matching[0].mallocInfo ? summarizeNumericValues(matching.map((s) => s.mallocInfo.nonEmptyArenas)) : null;
    summary[label] = {
      pssMiB: pss,
      rssMiB: rss,
      pssAnonMiB: anon,
      pssFileMiB: file,
      ...(heapUsed ? { heapUsedMiB: heapUsed, externalMiB: external, residualAnonMiB: residual } : {}),
      ...(allocInUse ? { allocInUseMiB: allocInUse, glibcFreeMiB: glibcFree } : {}),
      ...(arenaFree ? { arenaFreeMiB: arenaFree, nonEmptyArenas: arenaCount } : {}),
      ...(matching[0].smapsGrouped ? { sampleSmapsGrouped: matching[0].smapsGrouped } : {}),
    };
  }
  return summary;
}

function listFilesByExt(root, exts, limit = 200) {
  const out = [];
  const walk = (dir) => {
    if (out.length >= limit) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (out.length >= limit) return;
      if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name === 'dist') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && exts.some((e) => entry.name.endsWith(e))) out.push(full);
    }
  };
  walk(root);
  return out.sort();
}

function findNavRoot(seedDir) {
  const pubRoot = path.join(seedDir, 'publications');
  for (const hash of fs.readdirSync(pubRoot)) {
    const curPath = path.join(pubRoot, hash, 'current.json');
    if (!fs.existsSync(curPath)) continue;
    const cur = JSON.parse(fs.readFileSync(curPath, 'utf8'));
    const pubId = cur.publicationId ?? cur.activePublicationId;
    return {
      publicationId: pubId,
      navigationRoot: path.join(pubRoot, hash, 'generations', pubId, 'navigation'),
    };
  }
  throw new Error('Could not find navigation root in ' + seedDir);
}

async function runCoordinator(args) {
  const envManifest = JSON.parse(fs.readFileSync(args.envManifest, 'utf8'));
  const seedsManifest = JSON.parse(fs.readFileSync(args.seedsManifest, 'utf8'));
  const report = {
    createdAt: new Date().toISOString(),
    trialsPerTreatment: args.trials,
    hostBefore: readHostSnapshot(),
    experiments: {},
  };

  if (args.experiments.includes('A')) {
    const probed = [];
    const control = [];
    const mmap128k = [];
    for (let t = 0; t < args.trials; t += 1) {
      probed.push(spawnWorker('A', {
        withProbe: true, probePath: envManifest.allocatorProbePath,
        coreEntry: envManifest.coreEntry, runtimeEntry: envManifest.runtimeEntry,
        managedEnv: envManifest.managedEnv,
      }));
      control.push(spawnWorker('A', {
        withProbe: false, probePath: null,
        coreEntry: envManifest.coreEntry, runtimeEntry: envManifest.runtimeEntry,
        managedEnv: envManifest.managedEnv,
      }));
      mmap128k.push(spawnWorker('A', {
        withProbe: true, probePath: envManifest.allocatorProbePath,
        coreEntry: envManifest.coreEntry, runtimeEntry: envManifest.runtimeEntry,
        managedEnv: envManifest.managedEnv,
      }, { MALLOC_MMAP_THRESHOLD_: '131072' }));
    }
    report.experiments.A = {
      probed: summarizeStageTrials(probed),
      uninstrumentedControl: summarizeStageTrials(control),
      withMmapThreshold128k: summarizeStageTrials(mmap128k),
    };
    process.stderr.write('[Exp A] done\n');
  }

  if (args.experiments.includes('B')) {
    const th = seedsManifest.repos.trufflehog;
    const vectorDir = path.join(th.seedDir, 'vector', 'lancedb');
    const orders = ['dense-first', 'lexical-first', 'narrow-only'];
    report.experiments.B = {};
    for (const order of orders) {
      const runs = [];
      for (let t = 0; t < args.trials; t += 1) {
        runs.push(spawnWorker('B', {
          withProbe: true, probePath: envManifest.allocatorProbePath,
          runtimeRoot: envManifest.runtimeRoot,
          vectorDir,
          collectionName: th.artifacts.collectionName,
          order,
        }));
      }
      report.experiments.B[order] = {
        rowCount: runs[0].rowCount,
        targetName: runs[0].targetName,
        summary: summarizeStageTrials(runs),
      };
    }
    // Also test with MALLOC_MMAP_THRESHOLD_=131072 on dense-first
    const mmapRuns = [];
    for (let t = 0; t < args.trials; t += 1) {
      mmapRuns.push(spawnWorker('B', {
        withProbe: true, probePath: envManifest.allocatorProbePath,
        runtimeRoot: envManifest.runtimeRoot,
        vectorDir,
        collectionName: th.artifacts.collectionName,
        order: 'dense-first',
      }, { MALLOC_MMAP_THRESHOLD_: '131072' }));
    }
    report.experiments.B['dense-first-mmap128k'] = {
      rowCount: mmapRuns[0].rowCount,
      summary: summarizeStageTrials(mmapRuns),
    };
    process.stderr.write('[Exp B] done\n');
  }

  if (args.experiments.includes('C1')) {
    const roots = ['trufflehog', 'tessera', 'claive'].map((name) => {
      const info = seedsManifest.repos[name];
      return { name, repoPath: info.path, ...findNavRoot(info.seedDir) };
    });
    const runs = [];
    for (let t = 0; t < args.trials; t += 1) {
      runs.push(spawnWorker('C1', {
        withProbe: true, probePath: envManifest.allocatorProbePath,
        coreEntry: envManifest.coreEntry,
        roots,
      }));
    }
    report.experiments.C1 = {
      root0Stats: runs[0].root0Stats,
      summary: summarizeStageTrials(runs),
    };
    process.stderr.write('[Exp C1] done\n');
  }

  if (args.experiments.includes('D')) {
    const tsRoot = seedsManifest.repos.tessera.path;
    const tsNavInput = { normalizedRootPath: tsRoot, ...findNavRoot(seedsManifest.repos.tessera.seedDir) };
    const goRoot = seedsManifest.repos.trufflehog.path;
    const pyRoot = seedsManifest.repos.claive.path;
    const tsFiles = listFilesByExt(tsRoot, ['.ts', '.tsx'], 200);
    const goFiles = listFilesByExt(goRoot, ['.go'], 120);
    const pyFiles = listFilesByExt(pyRoot, ['.py'], 80);
    report.experiments.D = {};
    for (const analyzer of ['oxc', 'tree-sitter', 'wasm-semantic', 'typescript']) {
      const runs = [];
      for (let t = 0; t < args.trials; t += 1) {
        runs.push(spawnWorker('D', {
          withProbe: true, probePath: envManifest.allocatorProbePath,
          runtimeRoot: envManifest.runtimeRoot,
          coreEntry: envManifest.coreEntry,
          analyzer,
          sampleFiles: tsFiles,
          tsRoot, tsNavInput,
          goRoot, goFiles,
          pyRoot, pyFiles,
        }));
      }
      report.experiments.D[analyzer] = {
        summary: summarizeStageTrials(runs),
      };
      process.stderr.write(`[Exp D:${analyzer}] done\n`);
    }
  }

  if (args.experiments.includes('F')) {
    report.experiments.F = {};
    for (const target of ['potion', 'lateon']) {
      const runs = [];
      for (let t = 0; t < args.trials; t += 1) {
        runs.push(spawnWorker('F', {
          runtimeEntry: envManifest.runtimeEntry,
          managedEnv: envManifest.managedEnv,
          target,
        }));
      }
      report.experiments.F[target] = {
        initMs: summarizeNumericValues(runs.map((r) => r.initMs)),
        ...(runs[0].firstRerankMs !== undefined ? { firstRerankMs: summarizeNumericValues(runs.map((r) => r.firstRerankMs)) } : {}),
        summary: summarizeStageTrials(runs),
      };
      process.stderr.write(`[Exp F:${target}] done\n`);
    }
  }

  report.hostAfter = readHostSnapshot();
  if (args.outFile) {
    fs.mkdirSync(path.dirname(args.outFile), { recursive: true });
    fs.writeFileSync(args.outFile, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  }
  process.stdout.write(JSON.stringify({ ok: true, outFile: args.outFile, experiments: Object.keys(report.experiments) }) + '\n');
}

const args = parseArgs(process.argv.slice(2));
if (args.worker) {
  let result;
  if (args.worker === 'A') result = await runWorkerA(args.workerArgs);
  else if (args.worker === 'B') result = await runWorkerB(args.workerArgs);
  else if (args.worker === 'C1') result = await runWorkerC1(args.workerArgs);
  else if (args.worker === 'D') result = await runWorkerD(args.workerArgs);
  else if (args.worker === 'F') result = await runWorkerF(args.workerArgs);
  else throw new Error('Unknown worker: ' + args.worker);
  process.stdout.write('__STAGE32_RESULT__' + JSON.stringify(result) + '\n');
} else {
  await runCoordinator(args);
}
