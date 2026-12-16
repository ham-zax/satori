#!/usr/bin/env node
// Evaluation-only offline replay, LateOn/Ettin tokenizer survival analyzer,
// and parity verifier against frozen benchmark results.json + captured stage traces.
//
// Usage:
//   node evals/reranker-benchmark/replay.mjs \
//     --capture-dir /tmp/eval-capture \
//     --results /tmp/results.json \
//     --cases evals/reranker-benchmark/cases.json \
//     --out-dir /tmp/eval-attribution \
//     [--arm offline-lateon] \
//     [--lateon-model-dir ~/.satori/models/lateon/LateOn-Code-edge@...] \
//     [--ettin-tokenizer /path/to/ettin/tokenizer.json] \
//     [--allow-parity-mismatch]

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { normalizeHit, scoreQuery } from '../real-repo-quality/score.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SATORI_REPO = path.resolve(HERE, '../..');
const LATEON_PROFILE_PATH = path.join(SATORI_REPO, 'packages/mcp/assets/lateon/runtime-profile-v7-d24.json');

export function parseReplayArgs(argv) {
  const opt = (name, fallback = null) => {
    const idx = argv.indexOf(`--${name}`);
    if (idx >= 0 && argv[idx + 1] !== undefined) return argv[idx + 1];
    const eq = argv.find((item) => item.startsWith(`--${name}=`));
    return eq ? eq.slice(name.length + 3) : fallback;
  };
  const splitList = (raw) => (raw ? raw.split(',').map((s) => s.trim()).filter(Boolean).map((s) => path.resolve(s)) : []);
  const captureDirRaw = opt('capture-dir', null);
  const outDirRaw = opt('out-dir', null);
  const lateonRaw = opt('lateon-model-dir', opt('lateon-tokenizer', null));
  const ettinRaw = opt('ettin-tokenizer', null);

  return {
    captureDirs: splitList(captureDirRaw),
    resultsPaths: splitList(opt('results', null)),
    casesPaths: splitList(opt('cases', path.join(HERE, 'cases.json'))),
    outDir: outDirRaw ? path.resolve(outDirRaw) : null,
    armId: opt('arm', 'offline-lateon'),
    lateonModelDir: lateonRaw ? path.resolve(lateonRaw) : null,
    ettinTokenizerPath: ettinRaw ? path.resolve(ettinRaw) : null,
    strict: argv.includes('--strict') || !argv.includes('--allow-parity-mismatch'),
  };
}

export async function loadProductionReplayModules(repoRoot = SATORI_REPO) {
  const distCore = path.join(repoRoot, 'packages/mcp/dist/core');
  const distServer = path.join(repoRoot, 'packages/mcp/dist/server');
  const importDist = async (rel) => import(pathToFileURL(path.join(distCore, rel)).href);
  const [
    rankingPolicy,
    adaptivePolicy,
    definitionDiscovery,
    rerankExecution,
    envelopes,
    groupResults,
    disclosure,
    candidateSurvival,
    constants,
    responseHelpers,
    evalCapture,
    flags,
    lateonEncoder,
  ] = await Promise.all([
    importDist('search-ranking-policy.js'),
    importDist('search-adaptive-rerank-policy.js'),
    importDist('search-definition-discovery.js'),
    importDist('search-rerank-execution.js'),
    importDist('search-response-envelopes.js'),
    importDist('search-group-results.js'),
    importDist('search-disclosure.js'),
    importDist('search-candidate-survival.js'),
    importDist('search-constants.js'),
    importDist('search-response-helpers.js'),
    importDist('search-eval-capture.js'),
    importDist('search-flags.js'),
    import(pathToFileURL(path.join(distServer, 'lateon-reranker-encoder.js')).href),
  ]);

  return {
    classifyPathCategory: rankingPolicy.classifyPathCategory,
    preferImplementationCandidates: rankingPolicy.preferImplementationCandidates,
    blendValidatedRerankItems: adaptivePolicy.blendValidatedRerankItems,
    fuseDefinitionDiscovery: definitionDiscovery.fuseDefinitionDiscovery,
    allowsDefinitionDiscovery: definitionDiscovery.allowsDefinitionDiscovery,
    applyRerankOrder: rerankExecution.applyRerankOrder,
    buildZeroInferenceOrder: rerankExecution.buildZeroInferenceOrder,
    orderImplementationOwners: rerankExecution.orderImplementationOwners,
    assignAuthoritativeRanks: rerankExecution.assignAuthoritativeRanks,
    decideAdaptiveTier0Skip: adaptivePolicy.decideAdaptiveTier0Skip,
    projectGroupedResultV2: envelopes.projectGroupedResultV2,
    evalDisclosureProbeKey: evalCapture.evalDisclosureProbeKey,
    summarizeEvalPolicyOrder: evalCapture.summarizeEvalPolicyOrder,
    summarizeEvalGroupEntry: evalCapture.summarizeEvalGroupEntry,
    summarizeEvalDisclosedItem: evalCapture.summarizeEvalDisclosedItem,
    sha256Hex: evalCapture.sha256Hex,
    buildVisibleGroupedSearchResults: groupResults.buildVisibleGroupedSearchResults,
    projectGroupedDisclosure: disclosure.projectGroupedDisclosure,
    resolveSearchGroupedResultCounts: disclosure.resolveSearchGroupedResultCounts,
    searchCandidateIdentity: candidateSurvival.searchCandidateIdentity,
    SEARCH_MAX_FROZEN_RESULTS: constants.SEARCH_MAX_FROZEN_RESULTS,
    SEARCH_DEFAULT_DISCLOSURE_LIMIT: constants.SEARCH_DEFAULT_DISCLOSURE_LIMIT,
    SEARCH_GROUP_PREVIEW_MAX_BYTES: responseHelpers.SEARCH_GROUP_PREVIEW_MAX_BYTES,
    serializeEvalCandidateList: evalCapture.serializeEvalCandidateList,
    searchFlagNames: Object.keys(flags.DEFAULT_SEARCH_FLAGS),
    resolveEvalOwnerId: evalCapture.resolveEvalOwnerId,
    createLateOnTokenizer: lateonEncoder.createLateOnTokenizer,
  };
}

export function discoverDefaultLateOnModelDir(env = process.env) {
  const fromEnv = env.SATORI_LATEON_MODEL_PATH?.trim();
  if (fromEnv && fs.existsSync(path.join(fromEnv, 'tokenizer.json'))) {
    return path.resolve(fromEnv);
  }
  const lateonParent = path.join(os.homedir(), '.satori', 'models', 'lateon');
  if (!fs.existsSync(lateonParent)) return null;
  const preferred = path.join(lateonParent, 'LateOn-Code-edge@07ef20f406c86badca122464808f4cac2f6e4b25');
  if (fs.existsSync(path.join(preferred, 'tokenizer.json'))) return preferred;
  for (const entry of fs.readdirSync(lateonParent, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const candidate = path.join(lateonParent, entry.name);
    if (fs.existsSync(path.join(candidate, 'tokenizer.json'))) return candidate;
  }
  return null;
}

function loadHfTokenizers(repoRoot = SATORI_REPO) {
  const req = createRequire(path.join(repoRoot, 'packages/mcp/package.json'));
  return req('@huggingface/tokenizers');
}

export async function createLateOnSurvivalAnalyzer({
  modelDir,
  profilePath = LATEON_PROFILE_PATH,
  repoRoot = SATORI_REPO,
  createLateOnTokenizer,
}) {
  if (!modelDir || !fs.existsSync(path.join(modelDir, 'tokenizer.json'))) {
    return null;
  }
  const profile = JSON.parse(fs.readFileSync(profilePath, 'utf8'));
  const tokenizerJson = JSON.parse(fs.readFileSync(path.join(modelDir, 'tokenizer.json'), 'utf8'));
  const tokenizerConfig = JSON.parse(fs.readFileSync(path.join(modelDir, 'tokenizer_config.json'), 'utf8'));
  const { Tokenizer } = loadHfTokenizers(repoRoot);
  const rawTokenizer = new Tokenizer(tokenizerJson, tokenizerConfig);
  const prodTokenizer = createLateOnTokenizer ? await createLateOnTokenizer(modelDir) : null;
  const modelMaxLength = Number(tokenizerConfig.model_max_length ?? 2047);
  const profileDocLimit = Number(profile.inference.documentTokenLimit ?? 2048);
  const effectiveCap = Math.min(profileDocLimit, modelMaxLength);
  const skipSet = new Set(profile.inference.documentSkipTokenIds ?? []);
  const documentPrefix = String(profile.inference.documentPrefix ?? '[D] ');
  const lowercase = Boolean(profile.inference.lowercase);

  const queryPrefix = String(profile.inference.queryPrefix ?? '[Q] ');
  const profileQueryLimit = Number(profile.inference.queryTokenLimit ?? 256);

  function analyze(text, prefix, tokenLimit, skipIds) {
    const cap = Math.min(tokenLimit, modelMaxLength);
    const normalizedText = lowercase ? text.toLowerCase() : text;
    const prefixed = `${prefix}${normalizedText}`;
    const encodedFull = rawTokenizer.encode(prefixed);
    const allIds = encodedFull.ids;
    let keptIds;
    let keptMask;
    if (prodTokenizer) {
      const prodOut = prodTokenizer(prefixed, { truncation: true, max_length: tokenLimit });
      const len = prodOut.input_ids.dims[1];
      keptIds = Array.from(prodOut.input_ids.data, (v) => Number(v));
      keptMask = Array.from(prodOut.attention_mask.data, (v) => Number(v));
      if (keptIds.length !== len) keptIds = keptIds.slice(0, len);
    } else {
      keptIds = allIds.slice(0, cap);
      keptMask = encodedFull.attention_mask.slice(0, cap);
    }
    const survivingIds = [];
    let droppedBySkipIds = 0;
    for (let i = 0; i < keptIds.length; i += 1) {
      if (keptMask[i] === 0) continue;
      if (skipIds?.has(keptIds[i])) {
        droppedBySkipIds += 1;
        continue;
      }
      survivingIds.push(keptIds[i]);
    }
    const droppedByCapIds = allIds.slice(keptIds.length);
    const survivingText = survivingIds.length > 0
      ? rawTokenizer.decode(survivingIds, { skip_special_tokens: true })
      : '';
    const truncatedTailText = droppedByCapIds.length > 0
      ? rawTokenizer.decode(droppedByCapIds, { skip_special_tokens: true })
      : '';
    return {
      effectiveCap: cap,
      totalTokens: allIds.length,
      keptTokens: keptIds.length,
      truncated: allIds.length > keptIds.length,
      droppedByCap: droppedByCapIds.length,
      droppedBySkipIds,
      survivingTokens: survivingIds.length,
      survivingText,
      ...(truncatedTailText ? { truncatedTailText } : {}),
    };
  }
  return {
    modelDir,
    effectiveCap,
    analyzeQuery: (text) => analyze(text, queryPrefix, profileQueryLimit),
    analyzePacket: (text) => analyze(text, documentPrefix, profileDocLimit, skipSet),
  };
}

export function createEttinSurvivalAnalyzer({ tokenizerPath, repoRoot = SATORI_REPO, maxTokenCap = 512 }) {
  if (!tokenizerPath) return null;
  const resolvedJson = fs.statSync(tokenizerPath).isDirectory()
    ? path.join(tokenizerPath, 'tokenizer.json')
    : tokenizerPath;
  if (!fs.existsSync(resolvedJson)) {
    throw new Error(`Ettin tokenizer.json not found at '${resolvedJson}'.`);
  }
  const configCandidate = path.join(path.dirname(resolvedJson), 'tokenizer_config.json');
  const tokenizerJson = JSON.parse(fs.readFileSync(resolvedJson, 'utf8'));
  const tokenizerConfig = fs.existsSync(configCandidate)
    ? JSON.parse(fs.readFileSync(configCandidate, 'utf8'))
    : {};
  const { Tokenizer } = loadHfTokenizers(repoRoot);
  const rawTokenizer = new Tokenizer(tokenizerJson, tokenizerConfig);
  const contentBudget = maxTokenCap - 3; // [CLS] A [SEP] B [SEP]

  return {
    tokenizerPath: resolvedJson,
    maxTokenCap,
    analyzePacket(queryText, docText) {
      const qIds = rawTokenizer.encode(queryText, { add_special_tokens: false }).ids;
      const dIds = rawTokenizer.encode(docText, { add_special_tokens: false }).ids;
      let qLen = qIds.length;
      let dLen = dIds.length;
      while (qLen + dLen > contentBudget) {
        if (dLen >= qLen && dLen > 0) dLen -= 1;
        else if (qLen > 0) qLen -= 1;
        else break;
      }
      const keptDocIds = dIds.slice(0, dLen);
      const survivingDocText = keptDocIds.length > 0
        ? rawTokenizer.decode(keptDocIds, { skip_special_tokens: true })
        : '';
      return {
        maxTokenCap,
        queryTokens: qIds.length,
        keptQueryTokens: qLen,
        docTokens: dIds.length,
        keptDocTokens: dLen,
        totalSequenceTokens: qLen + dLen + 3,
        truncated: qLen < qIds.length || dLen < dIds.length,
        droppedDocTokens: dIds.length - dLen,
        survivingDocText,
      };
    },
  };
}

function loadCaptureInventory(captureDirs) {
  const records = new Map();
  const manifests = [];
  const invalidCaptures = [];
  const visited = new Set();
  const visit = (dir) => {
    if (!fs.existsSync(dir) || visited.has(dir)) return;
    visited.add(dir);
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        visit(file);
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name.startsWith('.')) continue;
      try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (entry.name === 'capture-manifest.json') {
          manifests.push({ file, dir, manifest: parsed });
        } else if (parsed?.schema === 'satori_eval_capture') {
          records.set(file, parsed);
        } else if (['live', 'forced-adaptive', 'forced-full24'].includes(path.basename(dir))) {
          invalidCaptures.push({ file, reason: 'invalid capture schema' });
        }
      } catch (error) {
        invalidCaptures.push({ file, reason: error.message });
      }
    }
  };
  for (const dir of captureDirs) visit(dir);
  return { records, manifests, invalidCaptures };
}

const caseKey = (repo, id) => JSON.stringify([repo, id]);
const originKey = (repo, query) => JSON.stringify([repo, query]);

export function loadCasesAndResults(casesPaths, resultsPaths, armId) {
  const caseEntries = [];
  const resultsById = new Map();
  const duplicateCases = [];
  const duplicateResults = [];
  const inputErrors = [];
  const seenCases = new Set();
  const readInput = (file, kind) => {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
      inputErrors.push({ file, kind, reason: error.message });
      return null;
    }
  };
  for (const cp of casesPaths) {
    const raw = readInput(cp, 'cases');
    for (const repo of raw?.repos ?? []) {
      for (const q of repo.queries ?? []) {
        const key = caseKey(repo.name, q.id);
        if (seenCases.has(key) || typeof q.id !== 'string' || typeof q.query !== 'string') duplicateCases.push(key);
        seenCases.add(key);
        caseEntries.push({ key, repo: repo.name, repoPath: path.resolve(repo.path), queryCase: q });
      }
    }
  }
  for (const rp of resultsPaths) {
    const raw = readInput(rp, 'results');
    const arm = raw?.arms?.[armId];
    if (!arm) continue;
    for (const [repo, repoObj] of Object.entries(arm.repos ?? {})) {
      for (const row of repoObj.queries ?? []) {
        const key = caseKey(repo, row.id);
        if (resultsById.has(key)) duplicateResults.push(key);
        resultsById.set(key, { row, pinnedPublicationId: repoObj.pinnedPublicationId });
      }
    }
  }
  return { caseEntries, resultsById, duplicateCases, duplicateResults, inputErrors };
}

function bindReplayInputs(cfg) {
  const { records, manifests, invalidCaptures } = loadCaptureInventory(cfg.captureDirs);
  const { caseEntries, resultsById, duplicateCases, duplicateResults, inputErrors } =
    loadCasesAndResults(cfg.casesPaths, cfg.resultsPaths, cfg.armId);
  const coverage = {
    expectedCases: caseEntries.length,
    expectedResults: resultsById.size,
    resultsOmitted: cfg.resultsPaths.length === 0,
    missingCaptures: [],
    duplicateCaptures: [],
    extraCaptures: [],
    invalidCaptures,
    missingResults: [],
    extraResults: [],
    duplicateCases,
    duplicateResults,
    inputErrors,
    failedExpectedRows: [],
    publicationMismatches: [],
    resultBindingMismatches: [],
  };
  const caseByKey = new Map(caseEntries.map((entry) => [entry.key, entry]));
  const refs = new Map();
  const seenRepos = new Set();
  const usedFiles = new Set();
  const foreignFiles = new Set();
  const seenRequestIds = new Set();
  const bind = (file, entry, mode, manifestPublication) => {
    const record = records.get(file);
    if (!record) {
      coverage.missingCaptures.push({ key: entry.key, mode, file });
      return undefined;
    }
    if (usedFiles.has(file) || seenRequestIds.has(record.requestId)) coverage.duplicateCaptures.push(file);
    usedFiles.add(file);
    seenRequestIds.add(record.requestId);
    const request = record.request;
    if (typeof record.requestId !== 'string' || !record.requestId
      || request?.query !== entry.queryCase.query
      || typeof request?.effectiveRoot !== 'string' || path.resolve(request.effectiveRoot) !== entry.repoPath
      || (record.forceRerank ?? 'live') !== mode) {
      coverage.invalidCaptures.push({ file, key: entry.key, reason: 'capture identity mismatch' });
      return undefined;
    }
    const expected = resultsById.get(entry.key);
    const publication = request.publicationId;
    if (typeof publication !== 'string' || !publication || publication === 'unknown'
      || (expected && (expected.row.publicationId !== publication
        || (expected.pinnedPublicationId !== undefined && expected.pinnedPublicationId !== publication)))
      || (manifestPublication !== undefined && manifestPublication !== publication)) {
      coverage.publicationMismatches.push({ file, key: entry.key, publication, expected: expected?.row.publicationId, manifestPublication });
    }
    return record;
  };

  if (manifests.length) {
    const caseRepos = new Set(caseEntries.map(({ repo }) => repo));
    for (const { file, dir, manifest } of manifests) {
      if (typeof manifest?.armId !== 'string' || !manifest.armId || typeof manifest?.repoName !== 'string' || !manifest.repoName
        || typeof manifest?.publicationId !== 'string' || !manifest.publicationId || !Array.isArray(manifest?.cases)) {
        coverage.invalidCaptures.push({ file, reason: 'invalid capture manifest' });
        continue;
      }
      if (manifest.armId !== cfg.armId) {
        // Only explicitly bound files in a sibling arm's own directory are out of scope.
        if (path.basename(dir) === manifest.repoName && path.basename(path.dirname(dir)) === manifest.armId) {
          for (const row of manifest.cases) {
            for (const [field, subdir] of [['liveCaptureFile', 'live'], ['forcedAdaptiveFile', 'forced-adaptive'], ['forcedFull24File', 'forced-full24']]) {
              if (typeof row?.[field] !== 'string') continue;
              const candidate = path.resolve(dir, row[field]);
              if (path.dirname(candidate) === path.join(dir, subdir)) foreignFiles.add(candidate);
            }
          }
        }
        continue;
      }
      if (!caseRepos.has(manifest.repoName)) coverage.extraCaptures.push({ file, repo: manifest.repoName });
      if (seenRepos.has(manifest.repoName)) coverage.duplicateCaptures.push(file);
      seenRepos.add(manifest.repoName);
      for (const row of manifest.cases) {
        const key = caseKey(manifest.repoName, row?.id);
        const entry = caseByKey.get(key);
        if (!entry || row?.query !== entry.queryCase.query) {
          coverage.extraCaptures.push({ file, key });
          continue;
        }
        if (refs.has(key)) coverage.duplicateCaptures.push({ file, key });
        const use = (field, mode, required) => {
          const relative = row[field];
          if (!required && relative == null) return undefined;
          if (!required) coverage.extraCaptures.push({ file, key, mode });
          const subdir = mode === 'live' ? 'live' : `forced-${mode}`;
          const candidate = typeof relative === 'string' ? path.resolve(dir, relative) : null;
          if (!candidate || path.dirname(candidate) !== path.join(dir, subdir)) {
            coverage.missingCaptures.push({ key, mode, file: relative });
            return undefined;
          }
          return bind(candidate, entry, mode, manifest.publicationId);
        };
        const live = use('liveCaptureFile', 'live', true);
        const rerankApplied = resultsById.get(key)?.row.rerankApplied ?? live?.rerankApplied;
        refs.set(key, {
          manifested: true,
          live,
          forced: [
            use('forcedAdaptiveFile', 'adaptive', rerankApplied === false),
            use('forcedFull24File', 'full24', rerankApplied === false),
          ].filter(Boolean),
        });
      }
    }
  } else {
    const casesByOrigin = new Map();
    const rootToRepos = new Map();
    for (const entry of caseEntries) {
      const names = rootToRepos.get(entry.repoPath) ?? new Set();
      names.add(entry.repo);
      rootToRepos.set(entry.repoPath, names);
      const origin = originKey(entry.repo, entry.queryCase.query);
      const peers = casesByOrigin.get(origin) ?? [];
      peers.push(entry);
      casesByOrigin.set(origin, peers);
    }
    for (const [file, record] of records) {
      if (typeof record.request?.effectiveRoot !== 'string') continue;
      const names = rootToRepos.get(path.resolve(record.request.effectiveRoot));
      if (names?.size !== 1) continue;
      const peers = casesByOrigin.get(originKey([...names][0], record.request.query));
      if (peers?.length !== 1) continue;
      const [entry] = peers;
      if (refs.has(entry.key)) coverage.duplicateCaptures.push({ file, key: entry.key });
      refs.set(entry.key, { live: bind(file, entry, 'live'), forced: [] });
    }
  }

  for (const entry of caseEntries) {
    if (!refs.has(entry.key)) coverage.missingCaptures.push({ key: entry.key, mode: 'live' });
    const expected = resultsById.get(entry.key)?.row;
    if (!expected) coverage.missingResults.push(entry.key);
    else {
      if (expected.query !== entry.queryCase.query
        || (refs.get(entry.key)?.manifested && !Array.isArray(expected.disclosed))) {
        coverage.resultBindingMismatches.push(entry.key);
      }
      if (expected.failed === true) coverage.failedExpectedRows.push(entry.key);
    }
  }
  for (const key of resultsById.keys()) {
    if (!caseByKey.has(key)) coverage.extraResults.push(key);
  }
  for (const file of records.keys()) {
    if (!usedFiles.has(file) && !foreignFiles.has(file)) coverage.extraCaptures.push(file);
  }
  return { caseEntries, refs, resultsById, coverage };
}

function requireReplay(condition, message) {
  if (!condition) throw new Error(message);
}

function requireArray(value, name, nonempty = false) {
  requireReplay(Array.isArray(value) && (!nonempty || value.length > 0), `Missing or empty ${name}`);
  return value;
}

function capturedValue(map, key, name) {
  requireReplay(map && Object.hasOwn(map, key), `Missing ${name} for ${key}`);
  return map[key];
}

function buildSyntheticRegistry(record) {
  if (!record.grouping.registryLoaded) return undefined;
  const symbolsByInstanceId = new Map();
  for (const [id, symbol] of Object.entries(record.structuralGraph.symbols)) {
    requireReplay(symbol.record?.symbolInstanceId === id, `Missing the registry symbol record for ${id}`);
    symbolsByInstanceId.set(id, symbol.record);
  }
  return { symbolsByInstanceId };
}

function buildReplayExecutionInput(record) {
  const req = record.request;
  return {
    effectiveRoot: req.effectiveRoot,
    scope: req.scope,
    rankingMode: req.rankingMode,
    resultMode: req.resultMode,
    limit: req.limit,
    debugMode: 'full',
    semanticQuery: req.semanticQuery,
    answerFocus: req.answerFocus,
    rerankQuery: req.rerankQuery,
    rerankQueryProjectionIdentity: req.rerankQueryProjectionIdentity,
    parsedOperators: req.parsedOperators,
    ...(req.hasPathConstraint ? { requestedSubdirectory: '.' } : {}),
    queryPlan: req.queryPlan,
    resolvedAltTerms: { termsEmitted: record.definitionAltTerms },
  };
}

function replayGroupingAndDisclosure({ scored, orderAuthority, record, modules, input }) {
  const grouping = record.grouping;
  const budget = record.disclosureBudget;
  requireReplay(grouping && budget && record.resolvedOwnersByCandidateId, 'Missing grouping or disclosure inputs');
  requireReplay(typeof record.structuralGraph?.adjacencyAvailable === 'boolean'
    && record.structuralGraph.symbols, 'Missing structural graph evidence');
  const registry = buildSyntheticRegistry(record);
  const navigationTimes = requireArray(grouping.navigationNow, 'navigation clock samples').values();
  const groupingTimes = requireArray(grouping.now, 'grouping clock samples').values();
  const nextTime = (clock) => {
    const { value } = clock.next();
    requireReplay(Number.isFinite(value), 'Missing a grouping clock sample');
    return value;
  };
  const navHelpers = {
    now: () => nextTime(navigationTimes),
    sanitizeIndexedRelativeFilePath: (file) => capturedValue(grouping.sanitizedPaths, file, 'sanitized path') ?? undefined,
    isCallGraphLanguageSupported: (language, file) => capturedValue(grouping.callGraphLanguages, JSON.stringify([language, file]), 'language support'),
    getOutlineStatusForLanguage: (file) => capturedValue(grouping.outlineStatuses, file, 'outline status'),
  };
  const grouped = modules.buildVisibleGroupedSearchResults({
    scored,
    codebaseRoot: record.request.effectiveRoot,
    groupBy: record.request.groupBy,
    limit: Math.min(record.request.limit, modules.SEARCH_MAX_FROZEN_RESULTS),
    queryPlan: input.queryPlan,
    mustMatchesFirst: input.parsedOperators.must.length > 0,
    registry,
    registryUnavailableReason: grouping.registryUnavailableReason,
    navigationState: grouping.navigationState,
    graphUnavailableReasonOverride: grouping.graphUnavailableReasonOverride,
    debugMode: input.debugMode,
    now: () => nextTime(groupingTimes),
    previewMaxBytes: modules.SEARCH_GROUP_PREVIEW_MAX_BYTES,
    navigationHelpers: navHelpers,
    parseIndexedAtMs: (indexedAt) => capturedValue(grouping.indexedAtMs, JSON.stringify(indexedAt ?? null), 'indexed time') ?? undefined,
    resolveOwner: (result) => capturedValue(record.resolvedOwnersByCandidateId, modules.searchCandidateIdentity(result).candidateId, 'resolved owner'),
    orderAuthority,
  });
  requireReplay(groupingTimes.next().done && navigationTimes.next().done, 'Unused grouping clock samples');
  const { disclosureOrder } = grouped;
  const { disclosureLimit } = record.request;
  const counts = modules.resolveSearchGroupedResultCounts({
    requestedTotal: record.request.limit,
    availableGroupCount: disclosureOrder.length,
    returnedGroupCount: 0,
  });
  const eligible = disclosureOrder.slice(0, counts.effectiveFrozenTotal).map(modules.projectGroupedResultV2);
  const projection = modules.projectGroupedDisclosure({
    orderedResults: disclosureOrder,
    callerLimit: counts.effectiveFrozenTotal,
    disclosureLimit,
    maxResponseBytes: budget.maxResponseBytes,
    includeSummary: disclosureLimit < counts.effectiveFrozenTotal || disclosureOrder.length > counts.effectiveFrozenTotal,
    buildEnvelope: (results, disclosure) => {
      const key = modules.evalDisclosureProbeKey(results, disclosure);
      const overhead = capturedValue(budget.envelopeOverheadBytes, key, 'envelope byte overhead');
      const projected = results.map(modules.projectGroupedResultV2);
      const empty = { results: projected, padding: '' };
      const wrapperBytes = Buffer.byteLength(JSON.stringify({ results: [], padding: '' })) - 2;
      requireReplay(Number.isSafeInteger(overhead) && overhead >= wrapperBytes, 'Invalid envelope byte overhead');
      return { ...empty, padding: ' '.repeat(overhead - wrapperBytes) };
    },
  });
  requireReplay((projection.status === 'page_too_large') === (record.terminalPath === 'page_too_large'), 'Disclosure terminal status mismatch');
  return { grouped, eligible, disclosed: projection.results.map(modules.projectGroupedResultV2) };
}

function summarizeHit({ rank, path, symbol, granularity }) {
  return { rank, path, symbol, granularity };
}

export function replayCapturedRecord(record, modules) {
  const rerankApplied = record.rerankApplied;
  requireReplay(typeof rerankApplied === 'boolean', 'Missing final rerankApplied outcome');
  requireArray(record.disclosed?.results, 'disclosed.results', rerankApplied);
  requireArray(record.disclosed?.eligibleResults, 'disclosed.eligibleResults', rerankApplied);
  const finish = (replay) => {
    const hits = replay.disclosed.map((raw, index) => normalizeHit({ rank: index + 1, raw }, modules.classifyPathCategory));
    return { ...replay, hits, top3: hits.slice(0, 3).map(summarizeHit) };
  };
  if (record.terminalPath === 'exact_fast_path') {
    requireReplay(!rerankApplied && !record.forceRerank && record.disclosed.results.length > 0
      && record.disclosed.results.every((result, index) => {
        const eligible = record.disclosed.eligibleResults[index];
        // The disclosure budget may truncate a preview on the first result.
        return eligible && result.file === eligible.file && result.symbolId === eligible.symbolId
          && result.displayLabel === eligible.displayLabel && isDeepStrictEqual(result.span, eligible.span);
      }), 'Invalid exact fast-path capture');
    return finish({
      disclosed: record.disclosed.results,
      eligible: record.disclosed.eligibleResults,
      orderAuthority: 'retrieval_order',
      rerankApplied: false,
    });
  }

  requireReplay(record.request?.resultMode === 'grouped'
    && ['symbol', 'file'].includes(record.request.groupBy)
    && ['valid', 'unavailable'].includes(record.request.navigationAuthority)
    && typeof record.request.answerFocus === 'string'
    && record.request.queryPlan && Array.isArray(record.request.parsedOperators?.must)
    && Array.isArray(record.request.parsedOperators?.path) && Array.isArray(record.request.parsedOperators?.lang),
  'Missing or unsupported request for grouped replay');
  requireReplay(record.executionFlags && modules.searchFlagNames.every((key) => typeof record.executionFlags[key] === 'boolean')
    && Array.isArray(record.definitionAltTerms) && record.definitionAltTerms.every((term) => typeof term === 'string')
    && typeof record.adaptive?.rerankPolicyAdaptive === 'boolean'
    && typeof record.adaptive?.localLateOnEligible === 'boolean'
    && Object.hasOwn(record, 'provider')
    && (!record.provider || (typeof record.provider.provider === 'string' && typeof record.provider.model === 'string')),
  'Missing resolved rerank inputs');
  requireReplay(typeof record.request.rerankQuery === 'string'
    && modules.sha256Hex(record.request.rerankQuery) === record.request.rerankQuerySha256, 'Invalid rerank query');
  const input = buildReplayExecutionInput(record);
  const stage1 = requireArray(record.stage1?.postFilterScored, 'stage1.postFilterScored', rerankApplied);
  const adaptive = record.adaptive;
  const provider = record.provider;
  const idOf = (result) => modules.searchCandidateIdentity(result).candidateId;
  const metadataHost = (source, candidates) => {
    requireReplay(typeof source.definitionMetadataAvailable === 'boolean'
      && source.definitionMetadataByCandidateId && source.hasAttachedDeclarationByCandidateId, 'Missing definition inputs');
    const definitionMetadata = (result) => capturedValue(source.definitionMetadataByCandidateId, idOf(result), 'definition metadata') ?? undefined;
    const hasAttachedDeclaration = (result) => capturedValue(source.hasAttachedDeclarationByCandidateId, idOf(result), 'attached declaration status');
    for (const { result } of candidates) {
      const metadata = definitionMetadata(result);
      requireReplay((metadata === undefined || (source.definitionMetadataAvailable && typeof metadata === 'object'))
        && typeof hasAttachedDeclaration(result) === 'boolean', `Invalid definition inputs for ${idOf(result)}`);
    }
    return {
      ...(provider ? { reranker: { getIdentity: () => provider } } : {}),
      ...(source.definitionMetadataAvailable ? { definitionMetadata } : {}),
      hasAttachedDeclaration,
    };
  };
  const validBoundary = (boundary) => (boundary?.kind === 'skip' && boundary.reason === 'sole_exact_result')
    || (boundary?.kind === 'rerank' && ((boundary.reason === 'full_set' && boundary.startIndex === 0)
      || (boundary.reason === 'exact_prefix' && boundary.startIndex === 1)));
  requireReplay(validBoundary(adaptive.initialRerankBoundary) && validBoundary(adaptive.rerankBoundary), 'Missing or invalid rerank boundary');
  const prePolicy = adaptive.deferredEnrichment?.ran
    ? requireArray(adaptive.prePolicyScored, 'deferred candidate pool')
    : stage1;
  requireReplay(!record.forceRerank || (adaptive.rerankBoundary.reason === 'full_set' && !record.rerankerFailurePhase),
    'Forced rerank failed or used a pinned boundary');
  const policyPool = rerankApplied
    ? requireArray(record.windowAndPackets?.enrichedScoredSnapshots, 'enriched candidate pool', true)
    : prePolicy;
  const host = metadataHost(record, policyPool);
  const executionFlags = record.executionFlags;
  const checkTier0 = !record.forceRerank && adaptive.localLateOnEligible
    && adaptive.initialRerankBoundary?.reason === 'full_set' && stage1.length > 0;
  let tier0;
  if (checkTier0) {
    requireReplay(adaptive.tier0Inputs && adaptive.tier0, 'Missing Tier-0 evidence');
    const scored = modules.serializeEvalCandidateList(stage1);
    const tier0Host = metadataHost(adaptive.tier0Inputs, stage1);
    const zeroInference = modules.buildZeroInferenceOrder({
      input, host: tier0Host, scored, rerankBoundary: adaptive.initialRerankBoundary, executionFlags,
    });
    let tier0Reason;
    tier0 = modules.decideAdaptiveTier0Skip({
      scored,
      zeroInferenceOrder: zeroInference.reordered,
      zeroInferenceTop: zeroInference.topCandidate,
      definitionFusionApplied: zeroInference.definitionFusionApplied,
      semanticQuery: input.semanticQuery,
      answerFocus: input.answerFocus,
      queryPlan: input.queryPlan,
      hasPathConstraint: record.request.hasPathConstraint,
      definitionMetadata: tier0Host.definitionMetadata,
      hasAttachedDeclaration: tier0Host.hasAttachedDeclaration,
      neutralPrefersImplementation: executionFlags.neutral_owner_preference === true,
      onDiagnostics: ({ reason }) => { tier0Reason = reason; },
    });
    requireReplay(tier0.skip === adaptive.tier0.skip
      && zeroInference.definitionFusionApplied === adaptive.definitionFusionApplied
      && isDeepStrictEqual(zeroInference.reordered.map(({ result }) => idOf(result)), adaptive.zeroInferenceOrderIds)
      && (tier0.skip ? tier0.reason === adaptive.tier0.reason
        && isDeepStrictEqual(tier0.order.map(({ result }) => idOf(result)), adaptive.tier0.authoritativeOrderIds)
        : tier0Reason === adaptive.tier0.vetoReason),
    'Tier-0 parity mismatch');
  } else {
    requireReplay(!adaptive.tier0, 'Unexpected Tier-0 evidence');
  }

  let scored;
  let orderAuthority = 'retrieval_order';
  let postBlend;
  let postDefinitionFusion;
  let postPolicy;
  let rawProvider;
  const boundary = adaptive.rerankBoundary;
  requireReplay(adaptive.rerankPolicyAdaptive === (adaptive.localLateOnEligible && boundary.reason === 'full_set'),
    'Adaptive policy setting contradicts the rerank boundary');
  if (rerankApplied) {
    requireReplay(provider && boundary.kind === 'rerank' && !tier0?.skip
      && record.rawProvider?.rerankerApplied === true, 'Applied rerank contradicts provider or skip evidence');
    const window = record.windowAndPackets;
    scored = modules.serializeEvalCandidateList(policyPool);
    const slice = requireArray(window.rerankSlice, 'rerank slice', true);
    const packets = requireArray(window.packets, 'rerank packets', true);
    const raw = requireArray(record.rawProvider.validatedItems, 'provider output', true);
    requireArray(window.selectionSelected, 'selected window', true);
    requireReplay(slice.length === packets.length && raw.length === slice.length, 'Rerank window, packets and provider output disagree');
    const byId = new Map(scored.map((candidate) => [idOf(candidate.result), candidate]));
    const rerankSlice = slice.map(({ candidateId }, index) => {
      const packet = packets[index];
      requireReplay(byId.has(candidateId) && packet?.candidateId === candidateId
        && typeof packet.text === 'string' && Buffer.byteLength(packet.text) === packet.utf8Bytes
        && modules.sha256Hex(packet.text) === packet.sha256, `Invalid packet binding for ${candidateId}`);
      return byId.get(candidateId);
    });
    const rerankResults = raw.map((item, index) => {
      requireReplay(item.providerRank === index + 1 && slice[item.originalIndex]?.candidateId === item.candidateId,
        'Invalid provider output binding');
      return { document: packets[item.originalIndex].text, index: item.originalIndex, relevanceScore: item.relevanceScore };
    });
    const applied = modules.applyRerankOrder({
      input, host, scored, rerankSlice, rerankResults,
      adaptive: adaptive.rerankPolicyAdaptive,
      executionFlags,
      selectedWindowSize: window.selectionSelected.length,
      evalCaptureSink: {
        onRawProvider: (stage) => { rawProvider = stage; },
        onPostBlend: (stage) => { postBlend = stage; },
        onPostDefinitionFusion: (stage) => { postDefinitionFusion = stage; },
        onPostPolicy: (stage) => { postPolicy = stage; },
      },
    });
    requireReplay(applied.rerankerApplied, 'Production rerank policy rejected the captured provider results');
    orderAuthority = applied.orderAuthority;
  } else {
    requireReplay(!record.rawProvider?.rerankerApplied, 'Skipped rerank contradicts provider evidence');
    if (tier0?.skip) {
      scored = tier0.order;
      orderAuthority = tier0.authority;
    } else {
      scored = modules.serializeEvalCandidateList(prePolicy);
      if (boundary.kind !== 'skip' && scored.length > 1) {
        scored = modules.orderImplementationOwners(
          scored, input, host, executionFlags.neutral_owner_preference === true, adaptive.rerankPolicyAdaptive,
        );
      }
    }
  }
  modules.assignAuthoritativeRanks(scored);
  const finalPolicyOrder = modules.summarizeEvalPolicyOrder(scored, modules.resolveEvalOwnerId);
  const { grouped, eligible, disclosed } = replayGroupingAndDisclosure({ scored, orderAuthority, record, modules, input });
  return finish({
    rerankApplied,
    orderAuthority,
    rawProvider,
    postBlend,
    postDefinitionFusion,
    postPolicy: { ...postPolicy, finalPolicyOrder },
    postGrouping: grouped,
    eligible,
    disclosed,
  });
}

function scoreCandidateRefList(entries, queryCase, classifyPathCategory, limit = Number.POSITIVE_INFINITY) {
  if (!Array.isArray(entries) || entries.length === 0) {
    return { rank: null, strictRank: null, granularity: null, matched: null };
  }
  const sliced = entries.slice(0, limit).map((entry, idx) => {
    const resultObj = entry.result ?? entry;
    const raw = {
      target: {
        file: resultObj.relativePath ?? entry.path ?? null,
        span: {
          startLine: resultObj.startLine ?? entry.span?.startLine ?? 1,
          endLine: resultObj.endLine ?? entry.span?.endLine ?? 1,
        },
      },
      symbolKind: resultObj.symbolKind ?? entry.symbolKind ?? null,
      displayLabel: resultObj.symbolLabel ?? entry.symbol ?? entry.displayLabel ?? null,
      language: resultObj.language ?? null,
      quality: { owner: 'high', semantic: 'medium' },
    };
    return normalizeHit({ rank: idx + 1, raw }, classifyPathCategory);
  });
  return scoreQuery(queryCase, sliced);
}

function scoreDisclosedOrGroupList(entries, queryCase, classifyPathCategory, limit = Number.POSITIVE_INFINITY) {
  if (!Array.isArray(entries) || entries.length === 0) {
    return { rank: null, strictRank: null, granularity: null, matched: null };
  }
  const sliced = entries.slice(0, limit).map((entry, idx) => {
    const raw = entry.target
      ? entry
      : {
          target: {
            file: entry.file ?? entry.path ?? null,
            span: entry.span ?? { startLine: 1, endLine: 1 },
          },
          symbolKind: entry.symbolKind ?? null,
          displayLabel: entry.displayLabel ?? entry.symbol ?? null,
          language: entry.language ?? null,
        };
    return normalizeHit({ rank: entry.rank ?? (idx + 1), raw }, classifyPathCategory);
  });
  return scoreQuery(queryCase, sliced);
}

export function classifyQueryAttribution(stages, rowOrScore, record) {
  const disclosedRank = stages.disclosed.rank;
  const strictRank = stages.disclosed.strictRank;
  const finalStatus = disclosedRank === 1
    ? 'hit_at_1'
    : disclosedRank !== null && disclosedRank <= 5
      ? 'hit_top5'
      : disclosedRank !== null && disclosedRank <= 10
        ? 'hit_top10'
        : 'miss_outside_10';
  const strictOnlyMiss = disclosedRank === 1 && strictRank !== 1;

  const isRankOne = (s) => s && s.rank === 1;
  let firstLossStage = null;
  if (disclosedRank !== 1) {
    if (stages.stage1Pool.rank === null) {
      firstLossStage = 'stage1_pool_miss';
    } else if (stages.stage1Top10.rank === null && stages.stage1Top24.rank === null) {
      firstLossStage = 'stage1_truncation';
    } else if (!record.rawProvider?.rerankerApplied && record.adaptive?.tier0?.skip) {
      firstLossStage = 'adaptive_tier0_skip';
    } else if (!record.rawProvider?.rerankerApplied) {
      firstLossStage = 'exact_pin_or_fallback_skip';
    } else if (stages.rerankWindow.rank === null) {
      firstLossStage = record.windowAndPackets?.byteBudgetOmissions?.length > 0
        ? 'byte_budget_or_window_selection'
        : 'window_selection';
    } else if (stages.rawProvider.rank !== 1 && (stages.stage1Top24.rank === 1 || isRankOne(stages.rerankWindow))) {
      firstLossStage = 'raw_provider';
    } else if (stages.rawProvider.rank !== 1) {
      firstLossStage = 'raw_provider';
    } else if (stages.postBlend.rank !== 1) {
      firstLossStage = 'blend';
    } else if (stages.postDefinitionFusion.rank !== 1) {
      firstLossStage = 'definition_fusion';
    } else if (stages.postPolicy.rank !== 1) {
      firstLossStage = 'policy';
    } else if (stages.postGrouping.rank !== 1) {
      firstLossStage = 'grouping';
    } else if (stages.eligible.rank === 1 && disclosedRank === null) {
      firstLossStage = 'disclosure_cap';
    } else {
      firstLossStage = 'diversity_or_disclosure';
    }
  }

  let recoveryStage = null;
  if (disclosedRank === 1 && stages.stage1Top10.rank !== 1) {
    if (stages.rawProvider.rank === 1) recoveryStage = 'raw_provider';
    else if (stages.postBlend.rank === 1) recoveryStage = 'blend';
    else if (stages.postDefinitionFusion.rank === 1) recoveryStage = 'definition_fusion';
    else if (stages.postPolicy.rank === 1) recoveryStage = 'policy';
    else if (stages.postGrouping.rank === 1) recoveryStage = 'grouping';
  }

  return {
    finalStatus,
    strictOnlyMiss,
    firstLossStage,
    recoveryStage,
    expectedRank: rowOrScore?.score?.rank ?? disclosedRank,
  };
}

const asJson = (value) => value === undefined ? undefined : JSON.parse(JSON.stringify(value));

export function verifyQueryParity({ record, replay, expectedRow, queryCase, modules }) {
  const discrepancies = [];
  const compare = (name, captured, computed, { nonempty = false, array = false } = {}) => {
    if (captured === undefined || computed === undefined
      || (array && (!Array.isArray(captured) || !Array.isArray(computed)))
      || (nonempty && (!captured.length || !computed.length))
      || !isDeepStrictEqual(asJson(captured), asJson(computed))) {
      discrepancies.push(`${name} missing or divergent`);
    }
  };
  const nonempty = replay.rerankApplied === true;
  compare('rerankApplied', record.rerankApplied, replay.rerankApplied);
  compare('orderAuthority', record.adaptive?.orderAuthority, replay.orderAuthority);
  const projected = (list) => list?.map((item, index) => modules.summarizeEvalDisclosedItem(item, index + 1));
  if (record.terminalPath !== 'exact_fast_path') {
    compare('postPolicy.finalPolicyOrder', record.postPolicy?.finalPolicyOrder, replay.postPolicy?.finalPolicyOrder, { array: true, nonempty });
    compare('postGrouping.rankedResults', record.postGrouping?.rankedResults,
      replay.postGrouping?.rankedResults.map(modules.summarizeEvalGroupEntry), { array: true, nonempty });
    compare('postGrouping.postDiversityOrder', record.postGrouping?.postDiversityOrder,
      replay.postGrouping?.disclosureOrder.map(modules.summarizeEvalGroupEntry), { array: true, nonempty });
    compare('postGrouping.diversityOmissions', record.postGrouping?.diversityOmissions,
      replay.postGrouping?.diversityOmissions.map(({ group, reason }) => ({
        groupId: group.__groupId,
        path: group.target.file,
        symbol: group.displayLabel || undefined,
        authoritativeRank: group.__authoritativeRank,
        reason,
      })), { array: true });
    compare('disclosed.eligibleResults', record.disclosed?.eligibleResults, projected(replay.eligible), { array: true, nonempty });
    compare('disclosed.results', record.disclosed?.results, projected(replay.disclosed), { array: true, nonempty });
    if (nonempty) {
      compare('rawProvider', record.rawProvider, replay.rawProvider);
      compare('postBlend.items', record.postBlend?.items, replay.postBlend?.items, { array: true, nonempty });
      compare('postBlend', record.postBlend, replay.postBlend);
      compare('postDefinitionFusion.items', record.postDefinitionFusion?.items, replay.postDefinitionFusion?.items, { array: true, nonempty });
      compare('postDefinitionFusion', record.postDefinitionFusion, replay.postDefinitionFusion);
    }
  }
  const replayScore = scoreQuery(queryCase, replay.hits);
  if (expectedRow) {
    if (expectedRow.failed === true) discrepancies.push('Expected benchmark row failed');
    compare('results.json rerankApplied', expectedRow.rerankApplied, replay.rerankApplied);
    compare('results.json orderAuthority', expectedRow.orderAuthority, replay.orderAuthority);
    compare('results.json top3', expectedRow.top3, replay.top3, { array: true });
    compare('results.json score.rank', expectedRow.score?.rank, replayScore.rank);
    compare('results.json score.strictRank', expectedRow.score?.strictRank, replayScore.strictRank);
    if (expectedRow.disclosed !== undefined) {
      compare('results.json disclosed order', expectedRow.disclosed, replay.hits.map(summarizeHit), { array: true });
    }
  }

  return { passed: discrepancies.length === 0, discrepancies, replayScore };
}

export function analyzeCaptureAndScore({
  record,
  queryCase,
  repo,
  expectedRow,
  forcedRecords = [],
  modules,
  lateonAnalyzer,
  ettinAnalyzer,
}) {
  const classify = modules.classifyPathCategory;
  const replay = replayCapturedRecord(record, modules);
  const parity = verifyQueryParity({
    record,
    replay,
    expectedRow,
    queryCase,
    modules,
  });

  const stage1Scored = record.stage1?.postFilterScored ?? [];
  const enrichedById = new Map(
    (record.windowAndPackets?.enrichedScoredSnapshots ?? stage1Scored).map((c) => [
      modules.searchCandidateIdentity(c.result).candidateId,
      c,
    ]),
  );
  const joinIds = (items) => (items ?? []).map((item) => {
    const cand = enrichedById.get(item.candidateId);
    return cand ?? {
      relativePath: item.relativePath ?? '',
      symbolLabel: item.symbolLabel,
      symbolKind: item.symbolKind,
      startLine: item.startLine,
      endLine: item.endLine,
    };
  });

  const stages = {
    stage1Pool: scoreCandidateRefList(record.stage1?.preTruncationByChunkKey, queryCase, classify),
    stage1Top10: scoreCandidateRefList(stage1Scored, queryCase, classify, 10),
    stage1Top14: scoreCandidateRefList(stage1Scored, queryCase, classify, 14),
    stage1Top24: scoreCandidateRefList(stage1Scored, queryCase, classify, 24),
    rerankWindow: scoreCandidateRefList(joinIds(record.windowAndPackets?.rerankSlice), queryCase, classify),
    rawProvider: scoreCandidateRefList(joinIds(record.rawProvider?.validatedItems), queryCase, classify),
    postBlend: scoreCandidateRefList(joinIds(replay.postBlend?.items), queryCase, classify),
    postDefinitionFusion: scoreCandidateRefList(
      joinIds(replay.postDefinitionFusion?.items),
      queryCase,
      classify,
    ),
    postPolicy: scoreCandidateRefList(
      joinIds(replay.postPolicy?.finalPolicyOrder),
      queryCase,
      classify,
    ),
    postGrouping: scoreDisclosedOrGroupList(
      replay.postGrouping?.disclosureOrder,
      queryCase,
      classify,
    ),
    eligible: scoreDisclosedOrGroupList(
      replay.eligible,
      queryCase,
      classify,
    ),
    disclosed: scoreDisclosedOrGroupList(
      replay.disclosed,
      queryCase,
      classify,
    ),
  };

  const analyzePackets = (packets, queryText) => {
    if (!packets?.length || (!lateonAnalyzer && !ettinAnalyzer)) return null;
    const analyzed = packets.map((pkt) => ({
      candidateId: pkt.candidateId,
      relativePath: pkt.relativePath,
      symbolLabel: pkt.symbolLabel,
      utf8Bytes: pkt.utf8Bytes,
      sha256: pkt.sha256,
      ...(lateonAnalyzer ? { lateon: lateonAnalyzer.analyzePacket(pkt.text) } : {}),
      ...(ettinAnalyzer ? { ettin: ettinAnalyzer.analyzePacket(queryText, pkt.text) } : {}),
    }));
    const truncated = analyzed.filter((p) => p.lateon?.truncated || p.ettin?.truncated);
    return {
      ...(lateonAnalyzer?.analyzeQuery ? { lateonQuery: lateonAnalyzer.analyzeQuery(queryText) } : {}),
      packetCount: analyzed.length,
      truncatedCount: truncated.length,
      maxLateOnTokens: Math.max(0, ...analyzed.map((p) => p.lateon?.totalTokens ?? 0)),
      packets: analyzed,
    };
  };

  const counterfactuals = forcedRecords.map((cf) => {
    const forced = analyzeCaptureAndScore({
      record: cf, queryCase, repo, modules, lateonAnalyzer, ettinAnalyzer,
    });
    const cfDisclosed = forced.stages.disclosed;
    const liveRank = stages.disclosed.rank ?? Number.POSITIVE_INFINITY;
    const cfRank = cfDisclosed.rank ?? Number.POSITIVE_INFINITY;
    let delta = 'neutral';
    if (cfRank < liveRank) delta = cfDisclosed.rank === 1 ? 'improved_to_1' : 'improved';
    else if (cfRank > liveRank) delta = 'regressed';
    return {
      budgetTier: cf.forceRerank,
      maxDocuments: cf.adaptive?.adaptiveBudget?.maxDocuments ?? cf.windowAndPackets?.selectionSelected.length ?? null,
      orderAuthority: forced.orderAuthority,
      rerankerApplied: forced.rerankApplied,
      rawProvider: forced.stages.rawProvider,
      postPolicy: forced.stages.postPolicy,
      disclosed: cfDisclosed,
      tokenizerSurvival: forced.tokenizerSurvival,
      parity: forced.parity,
      deltaVsLive: delta,
    };
  });
  for (const cf of counterfactuals) {
    if (!cf.parity.passed) {
      parity.passed = false;
      parity.discrepancies.push(...cf.parity.discrepancies.map((reason) => `forced-${cf.budgetTier}: ${reason}`));
    }
  }

  const classification = classifyQueryAttribution(stages, expectedRow, record);

  return {
    id: queryCase.id,
    repo,
    query: queryCase.query,
    tags: queryCase.tags,
    rerankApplied: replay.rerankApplied,
    orderAuthority: replay.orderAuthority,
    adaptive: {
      boundaryReason: record.adaptive?.rerankBoundary?.reason ?? null,
      tier0Skip: record.adaptive?.tier0?.skip ?? false,
      tier0Reason: record.adaptive?.tier0?.reason ?? null,
      tier0VetoReason: record.adaptive?.tier0?.vetoReason ?? null,
      budgetTier: record.adaptive?.adaptiveBudget?.tier ?? null,
      maxDocuments: record.adaptive?.adaptiveBudget?.maxDocuments ?? null,
    },
    stages,
    classification,
    parity,
    counterfactuals,
    tokenizerSurvival: analyzePackets(record.windowAndPackets?.packets, record.request.rerankQuery),
  };
}

export function renderAttributionMarkdown(summary) {
  const fmt = (s) => (s?.rank === null || s?.rank === undefined ? '-' : String(s.rank));
  const lines = [
    '# Satori Retrieval Attribution & Replay Report',
    '',
    `- Cases analyzed: ${summary.totalCases}`,
    `- Parity verified: ${summary.parityPassed}/${summary.parityChecked} (${summary.parityFailures.length} mismatches)`,
    `- Hit@1: ${summary.hitAt1}/${summary.totalCases} | Hit@5: ${summary.hitAt5}/${summary.totalCases} | Hit@10: ${summary.hitAt10}/${summary.totalCases}`,
    '',
    '## Stage Trajectory Table',
    '',
    '| ID | Repo | Authority | Tier0 | Pool | S1@10 | S1@14 | S1@24 | Win | RawP | Blend | DefFus | Policy | Group | Discl | Strict | Loss Stage |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  ];

  for (const row of summary.cases) {
    const tier0 = row.adaptive.tier0Skip
      ? `skip:${row.adaptive.tier0Reason ?? ''}`
      : row.adaptive.budgetTier ?? row.adaptive.boundaryReason ?? '-';
    lines.push(
      `| ${row.id} | ${row.repo} | ${row.orderAuthority} | ${tier0} | ${fmt(row.stages.stage1Pool)} | `
      + `${fmt(row.stages.stage1Top10)} | ${fmt(row.stages.stage1Top14)} | ${fmt(row.stages.stage1Top24)} | `
      + `${fmt(row.stages.rerankWindow)} | ${fmt(row.stages.rawProvider)} | ${fmt(row.stages.postBlend)} | `
      + `${fmt(row.stages.postDefinitionFusion)} | ${fmt(row.stages.postPolicy)} | ${fmt(row.stages.postGrouping)} | `
      + `${fmt(row.stages.disclosed)} | ${row.stages.disclosed.strictRank ?? '-'} | ${row.classification.firstLossStage ?? '-'} |`,
    );
  }

  const skippedWithCf = summary.cases.filter((c) => c.counterfactuals.length > 0);
  if (skippedWithCf.length > 0) {
    lines.push('', '## Skipped Queries & Counterfactual Forced Rerank', '');
    lines.push('| ID | Live Discl | Live Reason | Budget | CF RawP | CF Policy | CF Discl | Delta |');
    lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
    for (const row of skippedWithCf) {
      for (const cf of row.counterfactuals) {
        lines.push(
          `| ${row.id} | ${fmt(row.stages.disclosed)} | ${row.adaptive.tier0Reason ?? row.adaptive.boundaryReason} | `
          + `${cf.budgetTier}(${cf.maxDocuments}) | ${fmt(cf.rawProvider)} | ${fmt(cf.postPolicy)} | `
          + `${fmt(cf.disclosed)} | ${cf.deltaVsLive} |`,
        );
      }
    }
  }
  return `${lines.join('\n')}\n`;
}

export async function runReplayCli(argv = process.argv.slice(2)) {
  const cfg = parseReplayArgs(argv);
  if (cfg.captureDirs.length === 0) {
    throw new Error('--capture-dir is required.');
  }
  const { caseEntries, refs, resultsById, coverage } = bindReplayInputs(cfg);
  const haveCaptures = [...refs.values()].some(({ live }) => live);
  const modules = haveCaptures ? await loadProductionReplayModules() : null;
  const lateonDir = haveCaptures ? (cfg.lateonModelDir ?? discoverDefaultLateOnModelDir()) : null;
  let lateonAnalyzer;
  let ettinAnalyzer;
  let tokenizerError;
  try {
    if (lateonDir) {
      lateonAnalyzer = await createLateOnSurvivalAnalyzer({ modelDir: lateonDir, createLateOnTokenizer: modules.createLateOnTokenizer });
    }
    if (haveCaptures && cfg.ettinTokenizerPath) {
      ettinAnalyzer = createEttinSurvivalAnalyzer({ tokenizerPath: cfg.ettinTokenizerPath });
    }
  } catch (error) {
    tokenizerError = error;
  }

  const analyzedCases = [];
  const parityFailures = [];
  let parityChecked = 0;
  let parityPassed = 0;
  for (const entry of caseEntries) {
    const bound = refs.get(entry.key);
    if (!bound?.live) continue;
    const expectedRow = resultsById.get(entry.key)?.row;
    if (expectedRow) parityChecked += 1;
    try {
      if ([bound.live, ...bound.forced].some((record) => record.windowAndPackets?.packets?.length > 0)) {
        if (tokenizerError) throw tokenizerError;
        requireReplay(lateonAnalyzer, 'LateOn tokenizer unavailable for captured rerank packets');
      }
      const analyzed = analyzeCaptureAndScore({
        record: bound.live,
        forcedRecords: bound.forced,
        queryCase: entry.queryCase,
        repo: entry.repo,
        expectedRow,
        modules,
        lateonAnalyzer,
        ettinAnalyzer,
      });
      analyzedCases.push(analyzed);
      if (!analyzed.parity.passed) {
        parityFailures.push({ id: entry.queryCase.id, repo: entry.repo, discrepancies: analyzed.parity.discrepancies });
      } else if (expectedRow) {
        parityPassed += 1;
      }
    } catch (error) {
      parityFailures.push({ id: entry.queryCase.id, repo: entry.repo, discrepancies: [error.message] });
    }
  }

  const coveragePassed = coverage.expectedCases > 0 && coverage.expectedResults > 0
    && !coverage.resultsOmitted && !Object.values(coverage).some((value) => Array.isArray(value) && value.length > 0);
  const summary = {
    generatedAt: new Date().toISOString(),
    armId: cfg.armId,
    lateonModelDir: lateonAnalyzer?.modelDir ?? null,
    ettinTokenizerPath: ettinAnalyzer?.tokenizerPath ?? null,
    totalCases: analyzedCases.length,
    ...coverage,
    coveragePassed,
    parityChecked,
    parityPassed,
    parityFailures,
    hitAt1: analyzedCases.filter((c) => c.stages.disclosed.rank === 1).length,
    hitAt5: analyzedCases.filter((c) => c.stages.disclosed.rank !== null && c.stages.disclosed.rank <= 5).length,
    hitAt10: analyzedCases.filter((c) => c.stages.disclosed.rank !== null && c.stages.disclosed.rank <= 10).length,
    cases: analyzedCases,
  };

  if (cfg.outDir) {
    fs.mkdirSync(cfg.outDir, { recursive: true });
    fs.writeFileSync(path.join(cfg.outDir, 'attribution.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
    fs.writeFileSync(path.join(cfg.outDir, 'attribution.md'), renderAttributionMarkdown(summary), 'utf8');
  }
  console.log(
    `[replay] cases=${summary.totalCases} missing=${coverage.missingCaptures.length} `
    + `parity=${summary.parityPassed}/${summary.parityChecked} `
    + `hit@1=${summary.hitAt1} hit@5=${summary.hitAt5}`,
  );
  if (!coveragePassed) {
    const problems = Object.entries(coverage).filter(([, value]) => Array.isArray(value) && value.length > 0)
      .map(([name, value]) => `${name}=${value.length}`);
    console.error(`[replay] INCOMPLETE COVERAGE cases=${coverage.expectedCases} expectedRows=${coverage.expectedResults} ${problems.join(' ')}`);
  }
  for (const failure of parityFailures) {
    console.error(`[replay] PARITY MISMATCH ${failure.repo}/${failure.id}: ${failure.discrepancies.join('; ')}`);
  }
  if (cfg.strict && (!coveragePassed || parityFailures.length > 0)) process.exitCode = 1;
  return summary;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runReplayCli().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
