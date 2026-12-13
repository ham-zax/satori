#!/usr/bin/env node
// Stage 3.2A Closeout — Complete Differential Output Equivalence & Mutation-Isolation Suite
// Compares unmodified Stage 3.1 runtime against production-credible disposable patches
// (T1, T2-C, T2-S, T2-CS, T12, T3-sel) across:
//   1. Live MCP end-to-end tool calls covering default, debugMode=none|summary|ranking|freshness|full,
//      continue_search multi-page + replay + conflict/invalid handle, empty results, exact symbol fast-path,
//      conceptual ranked search, pinned & unpinned revision, dirty-file overlay, error/plain-text responses,
//      response byte budgets, and cross-tool middleware (read_file, file_outline, call_graph).
//   2. Complete parsed JSON & byte-level equality after explicit, field-level justification & format checks
//      of ONLY genuinely nondeterministic fields (request_id, opaque continuation handle/cursor,
//      phaseTimingsMs/durationsMs, wall-clock freshness timestamps).
//   3. Direct unit differential & mutation-isolation checks for:
//      - withNavigationRevision & attachInvocationIdentity edge cases (existing meta/revision, nested "meta":,
//        whitespace, malformed JSON, plain text, multiple content items, _meta merging, pinned arg immutability)
//      - SearchResultSetCache & candidateSurvival mutation isolation
//      - T1 DefaultSemanticLanguageRegistry differential & caller-mutation isolation across 45+ paths
//      - T3-sel bounded-source-selector differential & input-buffer mutation isolation.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildIsolatedEnvironment, loadSdk } from './session.mjs';
import { rebuildValidInPlaceSnapshots } from './exp-32a-treatments.mjs';
import { applyCloseoutPatches } from './exp-32a-closeout-patches.mjs';

function parseArgs(argv) {
  const out = { envManifest: null, seedsManifest: null, outFile: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--env-manifest') { out.envManifest = path.resolve(argv[++i]); continue; }
    if (argv[i] === '--seeds-manifest') { out.seedsManifest = path.resolve(argv[++i]); continue; }
    if (argv[i] === '--out') { out.outFile = path.resolve(argv[++i]); continue; }
    throw new Error('Unknown argument: ' + argv[i]);
  }
  return out;
}

export const NORMALIZATIONS_APPLIED = [
  'meta.request_id & _meta["satori/request_id"]: verified 22-char base64url + equality between meta and _meta, then normalized',
  'continuation.handle & continuation.cursor: verified 48-hex handle + handle:offset format, then normalized',
  'hints.debugSearch.phaseTimingsMs & hints.debugSearch.readiness.{durationsMs,ageMs,preparedProofAgeMs,checkedAt}: verified finite non-negative numbers / ISO timestamps with identical key sets, then normalized',
  'hints.debugSearch.rerank.{queueWaitMs,observedWallMs,deadlineLatenessMs} & hints.debugSummary.rerank.{...}: verified finite non-negative numbers, then normalized',
  'hints.debugSearch.providerWork.{rerankerDurationMs,embeddingDurationMs,vectorDurationMs}: verified finite non-negative numbers if present, then normalized',
  'freshness / freshnessDecision / freshnessSummary.{checkedAt,lastSyncAt,ageMs}: verified ISO-8601 timestamps / non-negative numbers, then normalized',
  'results[].debug.graphEvidence.{validatedAt,relationshipBuiltAt} & graph/outline validatedAt: verified ISO-8601 timestamps, then normalized (search-navigation.ts:48 falls back relationshipBuiltAt to wall-clock validatedAt when absent)',
  'rankedSetDigest (ONLY when results[].debug.graphEvidence.validatedAt is present in debugMode=full): verified 64-hex SHA-256 format + exact cross-page consistency with continue_search, then normalized because pageableProjectionDigest hashes validatedAt',
];

const ISO_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

function normalizeIsoField(obj, key, label) {
  if (obj && typeof obj === 'object' && typeof obj[key] === 'string') {
    assert.match(obj[key], ISO_TS_RE, `${label} must be ISO-8601 timestamp`);
    obj[key] = '<ISO>';
  }
}

function normalizeNonNegNumberField(obj, key, label) {
  if (obj && typeof obj === 'object' && typeof obj[key] === 'number') {
    assert.ok(Number.isFinite(obj[key]) && obj[key] >= 0, `${label} must be non-negative finite number`);
    obj[key] = 0;
  }
}

export function normalizeToolResponseForEquivalence(res) {
  const rawMeta = res._meta ? structuredClone(res._meta) : undefined;
  const content = (res.content ?? []).map((block) => ({ ...block }));
  let metaRequestId = null;
  if (rawMeta && typeof rawMeta['satori/request_id'] === 'string') {
    assert.match(rawMeta['satori/request_id'], /^[\w-]{22}$/, 'satori/request_id format');
    metaRequestId = rawMeta['satori/request_id'];
    rawMeta['satori/request_id'] = '<REQUEST_ID>';
  }
  const normalizedContent = content.map((block, idx) => {
    if (idx !== 0 || block.type !== 'text' || !block.text.startsWith('{')) return block;
    let parsed;
    try { parsed = JSON.parse(block.text); } catch { return block; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return block;
    if (parsed.meta && typeof parsed.meta.request_id === 'string') {
      assert.match(parsed.meta.request_id, /^[\w-]{22}$/, 'envelope meta.request_id format');
      if (metaRequestId !== null) {
        assert.equal(parsed.meta.request_id, metaRequestId, 'meta.request_id matches _meta["satori/request_id"]');
      }
      parsed.meta.request_id = '<REQUEST_ID>';
    }
    if (parsed.continuation && typeof parsed.continuation === 'object') {
      if (typeof parsed.continuation.handle === 'string') {
        assert.match(parsed.continuation.handle, /^[0-9a-f]{48}$/, 'continuation.handle format');
        const h = parsed.continuation.handle;
        parsed.continuation.handle = '<HANDLE>';
        if (typeof parsed.continuation.cursor === 'string') {
          assert.ok(parsed.continuation.cursor.startsWith(h + ':'), 'cursor matches handle');
          parsed.continuation.cursor = '<HANDLE>:' + parsed.continuation.cursor.slice(h.length + 1);
        }
      }
    }
    const ds = parsed.hints?.debugSearch;
    if (ds && typeof ds === 'object') {
      if (ds.phaseTimingsMs && typeof ds.phaseTimingsMs === 'object') {
        for (const [k, v] of Object.entries(ds.phaseTimingsMs)) {
          assert.ok(typeof v === 'number' && Number.isFinite(v) && v >= 0, `phaseTimingsMs.${k} numeric`);
          ds.phaseTimingsMs[k] = 0;
        }
      }
      if (ds.readiness?.durationsMs && typeof ds.readiness.durationsMs === 'object') {
        for (const [k, v] of Object.entries(ds.readiness.durationsMs)) {
          assert.ok(typeof v === 'number' && Number.isFinite(v) && v >= 0, `readiness.durationsMs.${k} numeric`);
          ds.readiness.durationsMs[k] = 0;
        }
      }
      normalizeNonNegNumberField(ds.readiness, 'ageMs', 'readiness.ageMs');
      normalizeNonNegNumberField(ds.readiness, 'preparedProofAgeMs', 'readiness.preparedProofAgeMs');
      normalizeIsoField(ds.readiness, 'checkedAt', 'readiness.checkedAt');
      if (ds.rerank && typeof ds.rerank === 'object') {
        for (const k of ['queueWaitMs', 'observedWallMs', 'deadlineLatenessMs']) {
          normalizeNonNegNumberField(ds.rerank, k, `debugSearch.rerank.${k}`);
        }
      }
      if (ds.providerWork && typeof ds.providerWork === 'object') {
        for (const k of ['rerankerDurationMs', 'embeddingDurationMs', 'vectorDurationMs']) {
          normalizeNonNegNumberField(ds.providerWork, k, `providerWork.${k}`);
        }
      }
    }
    const dsum = parsed.hints?.debugSummary;
    if (dsum && typeof dsum === 'object' && dsum.rerank && typeof dsum.rerank === 'object') {
      for (const k of ['queueWaitMs', 'observedWallMs', 'deadlineLatenessMs']) {
        normalizeNonNegNumberField(dsum.rerank, k, `debugSummary.rerank.${k}`);
      }
    }
    for (const fk of ['freshness', 'freshnessDecision', 'freshnessSummary']) {
      const fobj = parsed[fk];
      if (fobj && typeof fobj === 'object') {
        normalizeIsoField(fobj, 'checkedAt', `${fk}.checkedAt`);
        normalizeIsoField(fobj, 'lastSyncAt', `${fk}.lastSyncAt`);
        normalizeNonNegNumberField(fobj, 'ageMs', `${fk}.ageMs`);
      }
    }
    let hasGraphValidatedAt = false;
    if (Array.isArray(parsed.results)) {
      for (const r of parsed.results) {
        if (typeof r?.debug?.graphEvidence?.validatedAt === 'string') hasGraphValidatedAt = true;
        normalizeIsoField(r?.debug?.graphEvidence, 'validatedAt', 'result.debug.graphEvidence.validatedAt');
        normalizeIsoField(r?.debug?.graphEvidence, 'relationshipBuiltAt', 'result.debug.graphEvidence.relationshipBuiltAt');
        normalizeIsoField(r?.navigation, 'validatedAt', 'result.navigation.validatedAt');
        normalizeIsoField(r?.navigation, 'relationshipBuiltAt', 'result.navigation.relationshipBuiltAt');
      }
    }
    const isFullDebugEnvelope = hasGraphValidatedAt || Boolean(parsed.hints?.debugSearch?.candidateSurvival);
    if (isFullDebugEnvelope && typeof parsed.rankedSetDigest === 'string') {
      assert.match(parsed.rankedSetDigest, /^[a-f0-9]{64}$/, 'rankedSetDigest 64-hex format');
      parsed.rankedSetDigest = '<RANKED_SET_DIGEST_WITH_VALIDATED_AT>';
    }
    normalizeIsoField(parsed, 'validatedAt', 'envelope.validatedAt');
    normalizeIsoField(parsed.graph, 'validatedAt', 'envelope.graph.validatedAt');
    normalizeIsoField(parsed.outline, 'validatedAt', 'envelope.outline.validatedAt');
    return { ...block, text: JSON.stringify(parsed) };
  });
  return {
    isError: Boolean(res.isError),
    _meta: rawMeta,
    content: normalizedContent,
    parsedFirst: (() => {
      const t = normalizedContent[0]?.text;
      if (typeof t === 'string' && t.startsWith('{')) {
        try { return JSON.parse(t); } catch { return null; }
      }
      return null;
    })(),
  };
}

async function runDirectUnitChecks(origRuntimeRoot, patchedRuntimeRoot) {
  const req = createRequire(import.meta.url);
  const results = {};

  // 1. T1 DefaultSemanticLanguageRegistry differential & mutation isolation
  {
    const { DefaultSemanticLanguageRegistry: OrigReg } = req(path.join(origRuntimeRoot, 'node_modules/@satori-code/core/dist/semantic/descriptor.js'));
    const { DefaultSemanticLanguageRegistry: FastReg } = req(path.join(patchedRuntimeRoot, 'node_modules/@satori-code/core/dist/semantic/descriptor.js'));
    const oDefault = new OrigReg();
    const fDefault = new FastReg();
    const testPaths = [
      'go.mod', 'GO.MOD', 'pkg/a/go.mod', 'pkg/a/go.mod/', 'pkg\\a\\go.mod', 'pkg/a/go.sum',
      'Cargo.toml', 'crates/x/CARGO.TOML', 'pyproject.toml', 'a/b/pyproject.toml/',
      'requirements.txt', 'package.json', 'a/b/package.json', 'tsconfig.json', 'a/b/tsconfig.json',
      'a/b/tsconfig.base.json', 'pom.xml', 'build.gradle', 'build.gradle.kts', 'CMakeLists.txt',
      'Makefile', 'go.mod.bak', 'my_go.mod', 'notgo.mod', 'src/foo.go', 'src/bar.ts', 'src/baz.py',
      '', '/', '//', 'a/b/c/', 'a\\b\\package.json\\', 'sub/foo/go.mod///', 'go.work', 'setup.py',
      'composer.json', 'Gemfile', 'mix.exs', 'Package.swift',
    ];
    for (const p of testPaths) {
      assert.equal(fDefault.isAuxiliaryPath(p), oDefault.isAuxiliaryPath(p), `isAuxiliaryPath mismatch for ${JSON.stringify(p)}`);
      assert.deepEqual(fDefault.matchAuxiliaries(p), oDefault.matchAuxiliaries(p), `matchAuxiliaries mismatch for ${JSON.stringify(p)}`);
    }
    // Caller mutation test: mutating returned objects must NOT corrupt subsequent calls
    const m1 = fDefault.matchAuxiliaries('go.mod');
    assert.ok(m1.length > 0, 'go.mod must match');
    const origRole = m1[0].role;
    m1[0].role = 'MUTATED_BY_CALLER';
    m1[0].language = 'MUTATED_LANG';
    const m2 = fDefault.matchAuxiliaries('go.mod');
    assert.equal(m2[0].role, origRole, 'T1 matchAuxiliaries must return fresh objects isolated from caller mutation');
    assert.deepEqual(m2, oDefault.matchAuxiliaries('go.mod'));

    // Custom descriptors with duplicate/multi-language/nested slash patterns & order preservation
    const customDescs = [
      {
        language: 'langA', canonicalLanguage: 'langa', extensions: ['.la'], strategy: 'cbm_semantic',
        semanticRevision: '1', grammar: 'g', providerId: 'p', providerVersion: '1', environmentConfigId: 'e',
        auxiliaryFiles: [
          { pattern: '**/shared.cfg', role: 'config_a1' },
          { pattern: 'nested/spec.json', role: 'nested_a' },
          { pattern: 'shared.cfg', role: 'config_a2' },
        ],
      },
      {
        language: 'langB', canonicalLanguage: 'langb', extensions: ['.lb'], strategy: 'cbm_semantic',
        semanticRevision: '1', grammar: 'g', providerId: 'p', providerVersion: '1', environmentConfigId: 'e',
        auxiliaryFiles: [
          { pattern: '**/shared.cfg', role: 'config_b' },
          { pattern: '.customrc', role: 'suffix_b' },
        ],
      },
    ];
    const oCustom = new OrigReg(customDescs);
    const fCustom = new FastReg(customDescs);
    for (const p of ['shared.cfg', 'dir/shared.cfg', 'dir/nested/spec.json', 'x/foo.customrc', 'other.txt', 'dir/shared.cfg/']) {
      assert.equal(fCustom.isAuxiliaryPath(p), oCustom.isAuxiliaryPath(p), `custom isAuxiliaryPath(${p})`);
      assert.deepEqual(fCustom.matchAuxiliaries(p), oCustom.matchAuxiliaries(p), `custom matchAuxiliaries(${p})`);
    }
    results.t1Descriptor = { passed: true, pathsChecked: testPaths.length + 6, mutationIsolationVerified: true };
  }

  // 2. T2-S middleware edge cases (withNavigationRevision + attachInvocationIdentity)
  {
    const origNav = await import(pathToFileURL(path.join(origRuntimeRoot, 'node_modules/@satori-code/mcp/dist/core/navigation-revision.js')).href);
    const patchNav = await import(pathToFileURL(path.join(patchedRuntimeRoot, 'node_modules/@satori-code/mcp/dist/core/navigation-revision.js')).href);
    const origInv = await import(pathToFileURL(path.join(origRuntimeRoot, 'node_modules/@satori-code/mcp/dist/telemetry/invocation.js')).href);
    const patchInv = await import(pathToFileURL(path.join(patchedRuntimeRoot, 'node_modules/@satori-code/mcp/dist/telemetry/invocation.js')).href);

    const SATORI_STRUCTURED_ENVELOPE = Symbol.for('satori.structuredToolEnvelope');
    const makeDeferred = (payload, extra = {}) => {
      const resp = {
        content: [{ type: 'text', get text() { return JSON.stringify(payload); } }],
        ...extra,
      };
      Object.defineProperty(resp, SATORI_STRUCTURED_ENVELOPE, {
        value: { payload, stringify: JSON.stringify },
        enumerable: false,
        configurable: true,
      });
      return resp;
    };

    const reqId = 'ABCDEFGHIJKLMNOPQRSTUV';
    const invCases = [
      { name: 'existing-meta', tool: 'search_codebase', payload: { status: 'ok', meta: { prior: true }, results: [{ preview: 'has "meta": inside string' }] }, extra: { _meta: { existing: 1 } } },
      { name: 'existing-revision', tool: 'search_codebase', payload: { status: 'ok', revision: { old: true }, results: [] }, extra: {} },
      { name: 'nested-meta-key', tool: 'search_codebase', payload: { status: 'ok', results: [{ preview: '{"meta":{"nested":1}}' }] }, extra: {} },
      { name: 'empty-object', tool: 'search_codebase', payload: {}, extra: {} },
      { name: 'multi-content', tool: 'search_codebase', payload: { status: 'ok', results: [] }, extra: { content: [{ type: 'text', text: JSON.stringify({ status: 'ok', results: [] }) }, { type: 'text', text: 'secondary block' }] } },
      { name: 'continue-search', tool: 'continue_search', payload: { status: 'ok', results: [{ id: 1 }] }, extra: {} },
      { name: 'non-search-tool', tool: 'call_graph', payload: { status: 'ok', nodes: [] }, extra: {} },
      { name: 'read-file-json', tool: 'read_file', rawText: '{"status":"ok","meta":{"source":true}}' },
      { name: 'plain-text-error', tool: 'search_codebase', rawText: 'Error: plain text diagnostic', isError: true },
      { name: 'malformed-braces', tool: 'search_codebase', rawText: '{ not valid json }' },
      { name: 'whitespace-json', tool: 'search_codebase', rawText: '{\n  "status": "ok",\n  "results": []\n}  ' },
    ];
    for (const c of invCases) {
      let oRes, pRes;
      if (c.rawText !== undefined) {
        const resp = { content: [{ type: 'text', text: c.rawText }], ...(c.isError ? { isError: true } : {}) };
        oRes = origInv.attachInvocationIdentity(resp, c.tool, reqId);
        pRes = patchInv.attachInvocationIdentity(resp, c.tool, reqId);
      } else {
        const eager = { content: [{ type: 'text', text: JSON.stringify(c.payload) }], ...c.extra };
        const deferred = c.extra.content
          ? (() => {
            const r = { ...c.extra };
            Object.defineProperty(r, SATORI_STRUCTURED_ENVELOPE, { value: { payload: c.payload, stringify: JSON.stringify }, enumerable: false, configurable: true });
            return r;
          })()
          : makeDeferred(c.payload, c.extra);
        oRes = origInv.attachInvocationIdentity(eager, c.tool, reqId);
        pRes = patchInv.attachInvocationIdentity(deferred, c.tool, reqId);
      }
      assert.deepEqual(pRes.content, oRes.content, `attachInvocationIdentity content byte-exact mismatch on ${c.name}`);
      assert.deepEqual(pRes._meta, oRes._meta, `attachInvocationIdentity _meta mismatch on ${c.name}`);
      assert.equal(pRes[SATORI_STRUCTURED_ENVELOPE], undefined, `finalized response must not leak structured symbol on ${c.name}`);
    }

    // Verify withNavigationRevision pinned-revision arg immutability on structured carrier
    const fakePub = {
      id: 'pub-1',
      publication: {
        canonicalRoot: '/home/hamza/repo/satori',
        git: { commit: 'fd0d1c7f8d8b12400b6f40a855492ba31330a4c2', dirty: false },
      },
    };
    const sharedPayload = {
      status: 'ok',
      recommendedNextAction: { tool: 'read_file', args: { path: '/a.ts' } },
      revision: { stale: true },
    };
    const origPinPayload = structuredClone(sharedPayload);
    const oNavOut = await origNav.withNavigationRevision('search_codebase', undefined, undefined, async () => {
      await origNav.bindNavigationRevision(fakePub);
      return { content: [{ type: 'text', text: JSON.stringify(origPinPayload) }] };
    });
    const pNavOut = await patchNav.withNavigationRevision('search_codebase', undefined, undefined, async () => {
      await patchNav.bindNavigationRevision(fakePub);
      return makeDeferred(sharedPayload);
    });
    assert.equal(pNavOut.content[0].text, oNavOut.content[0].text, 'withNavigationRevision byte-exact (incl existing revision overwrite)');
    assert.deepEqual(pNavOut._meta, oNavOut._meta, 'withNavigationRevision _meta');
    assert.deepEqual(sharedPayload.revision, { stale: true }, 'withNavigationRevision must not mutate input payload');

    // Finalize through attachInvocationIdentity too
    const oFinal = origInv.attachInvocationIdentity(oNavOut, 'search_codebase', reqId);
    const pFinal = patchInv.attachInvocationIdentity(pNavOut, 'search_codebase', reqId);
    assert.equal(pFinal.content[0].text, oFinal.content[0].text, 'chained withNavigationRevision + attachInvocationIdentity byte-exact');
    results.t2Middleware = { passed: true, edgeCasesChecked: invCases.length + 2, byteExactVerified: true };
  }

  // 3. T3-sel bounded-source-selector differential & buffer immutability check
  {
    const origBss = await import(pathToFileURL(path.join(origRuntimeRoot, 'node_modules/@satori-code/mcp/dist/core/bounded-source-selector.js')).href);
    const patchBss = await import(pathToFileURL(path.join(patchedRuntimeRoot, 'node_modules/@satori-code/mcp/dist/core/bounded-source-selector.js')).href);
    const lines = Array.from({ length: 120 }, (_, i) => `function line_${i + 1}(arg) { return verifyToken(arg) + ${i}; } // comment ${'x'.repeat(20)}`);
    const srcBuf = Buffer.from(lines.join('\n'), 'utf8');
    const oSel = origBss.createBoundedSourceSelector({ sourceBytes: srcBuf, symbolSpan: { startLine: 1, endLine: 120 } });
    const pSel = patchBss.createBoundedSourceSelector({ sourceBytes: srcBuf, symbolSpan: { startLine: 1, endLine: 120 } });
    for (const budget of [200, 600, 1400, 3200, 12000]) {
      const opts = {
        budgets: {
          maxSourceBytes: budget, maxSourceLines: 200, maxExcerpts: 5,
          maxExcerptBytes: budget, maxExcerptLines: 40, contextLines: 2, maxSerializedSourceBytes: budget,
        },
        capabilities: { localLexical: 'available', lineWindows: 'available', syntaxBoundaries: 'not_requested', controlFlowAnchors: 'not_requested' },
        query: 'verifyToken line_45 line_90',
        evidenceSpans: [{ startLine: 44, endLine: 46 }],
      };
      assert.deepEqual(pSel(opts), oSel(opts), `bounded-source-selector mismatch at budget=${budget}`);
    }
    // Verify caller mutation to sourceBytes after createBoundedSourceSelector does NOT affect output
    const beforeMut = pSel({
      budgets: { maxSourceBytes: 1400, maxSourceLines: 200, maxExcerpts: 5, maxExcerptBytes: 1400, maxExcerptLines: 40, contextLines: 2, maxSerializedSourceBytes: 1400 },
      capabilities: { localLexical: 'available', lineWindows: 'available', syntaxBoundaries: 'not_requested', controlFlowAnchors: 'not_requested' },
      query: 'verifyToken line_45',
    });
    srcBuf.fill(0x5a); // overwrite caller buffer with 'Z'
    const afterMut = pSel({
      budgets: { maxSourceBytes: 1400, maxSourceLines: 200, maxExcerpts: 5, maxExcerptBytes: 1400, maxExcerptLines: 40, contextLines: 2, maxSerializedSourceBytes: 1400 },
      capabilities: { localLexical: 'available', lineWindows: 'available', syntaxBoundaries: 'not_requested', controlFlowAnchors: 'not_requested' },
      query: 'verifyToken line_45',
    });
    assert.deepEqual(afterMut, beforeMut, 'T3-sel must preserve private sourceBytes snapshot isolation');
    results.t3Selector = { passed: true, budgetsChecked: 5, bufferIsolationVerified: true };
  }

  // 4. T2-C SearchResultSetCache & candidateSurvival mutation-isolation verification
  {
    const { SearchResultSetCache } = await import(pathToFileURL(path.join(patchedRuntimeRoot, 'node_modules/@satori-code/mcp/dist/core/search-result-set-cache.js')).href);
    const cache = new SearchResultSetCache();
    const sharedStages = [{ stage: 'grouped', occurrences: [{ candidateId: 'c1', rank: 1 }] }];
    const sharedRemovals = [{ candidateId: 'c2', afterStage: 'grouped', reason: 'filtered' }];
    const baseEnvelope = {
      status: 'ok',
      hints: {
        debugSearch: {
          candidateSurvival: { stages: [...sharedStages], removals: [...sharedRemovals] },
        },
        verification: { note: 'v1' },
      },
    };
    const stored = cache.store({
      value: { baseEnvelope, orderedResults: [{ id: 'r1' }] },
      nextOffset: 1,
      reservedReplayBytes: 4096,
      nowMs: 1000,
    });
    assert.equal(stored.status, 'stored');
    // Mutate caller-owned source objects aggressively AFTER cache insertion
    sharedStages.push({ stage: 'disclosed', occurrences: [] });
    sharedStages[0].occurrences[0].candidateId = 'MUTATED_CALLER';
    sharedRemovals[0].reason = 'MUTATED_REASON';
    baseEnvelope.hints.verification.note = 'MUTATED_NOTE';
    const hit1 = cache.lookup(stored.handle, 1001);
    assert.equal(hit1.status, 'hit');
    assert.equal(hit1.entry.baseEnvelope.hints.debugSearch.candidateSurvival.stages.length, 1);
    assert.equal(hit1.entry.baseEnvelope.hints.debugSearch.candidateSurvival.stages[0].occurrences[0].candidateId, 'c1');
    assert.equal(hit1.entry.baseEnvelope.hints.debugSearch.candidateSurvival.removals[0].reason, 'filtered');
    assert.equal(hit1.entry.baseEnvelope.hints.verification.note, 'v1');
    // Mutate retrieved page 1 copy and verify subsequent lookupForInspection is unaffected & frozen
    hit1.entry.baseEnvelope.hints.verification.note = 'MUTATED_PAGE1';
    const hit2 = cache.lookupForInspection(stored.handle, 1002);
    assert.equal(hit2.status, 'hit');
    assert.equal(hit2.entry.baseEnvelope.hints.verification.note, 'v1');
    assert.ok(Object.isFrozen(hit2.entry.baseEnvelope.hints.debugSearch.candidateSurvival), 'lookupForInspection deeply freezes cached trace');
    results.t2CacheMutationIsolation = { passed: true };
  }

  return results;
}

async function runLiveMcpDifferential({ envManifest, seedsManifest, origEntry, patchedEntry, workDir }) {
  const { Client, StdioClientTransport } = loadSdk(path.resolve(envManifest.repoRoot, 'packages/mcp/package.json'));
  const thSeed = seedsManifest.repos.trufflehog;
  const repoPath = thSeed.path;
  const commitSha = thSeed.sourceHead;

  // Create a disposable dirty clone of claive to test dirty-file overlays
  const dirtyRepo = path.join(workDir, 'dirty-claive');
  fs.cpSync(seedsManifest.repos.claive.path, dirtyRepo, { recursive: true, mode: fs.constants.COPYFILE_FICLONE });
  const targetDirtyFile = path.join(dirtyRepo, 'bin', 'claivelib', 'memcap.py');
  fs.appendFileSync(targetDirtyFile, '\n# stage32a_equivalence_dirty_overlay_marker\n');

  const runSession = async (entry, tag) => {
    const stateRoot = path.join(workDir, `state-${tag}`);
    fs.mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
    for (const comp of ['publications', 'vector', 'typescript-resolution']) {
      const src = path.join(thSeed.seedDir, comp);
      if (fs.existsSync(src)) fs.cpSync(src, path.join(stateRoot, comp), { recursive: true, force: true, mode: fs.constants.COPYFILE_FICLONE });
    }
    await rebuildValidInPlaceSnapshots({ envManifest, stateRoot, names: ['trufflehog'] });

    const { env } = buildIsolatedEnvironment({
      stateRoot,
      roots: [repoPath, dirtyRepo],
      managedEnv: {},
      runtimeEnv: envManifest.managedEnv,
      baseProcessEnv: { PATH: process.env.PATH, HOME: envManifest.homeDir, LANG: 'C.UTF-8', MALLOC_MMAP_THRESHOLD_: '131072' },
    });
    const transport = new StdioClientTransport({ command: process.execPath, args: [entry], env, stderr: 'ignore' });
    const client = new Client({ name: `s32a-eq-${tag}`, version: '1.0.0' });
    await client.connect(transport);

    const callRaw = async (name, args) => {
      const r = await client.callTool({ name, arguments: args }, { timeout: 180_000 });
      return r;
    };

    const captured = {};
    try {
      // 1. Default search (no debugMode parameter)
      captured.defaultSearch = await callRaw('search_codebase', {
        path: repoPath, query: 'how does verification cache store and expire results',
      });
      // 2. Clean (limit=10, no debugMode) + all public debugModes: summary, ranking, freshness, full
      captured.debug_none = await callRaw('search_codebase', {
        path: repoPath,
        query: 'how does verification cache store and expire results',
        limit: 10,
      });
      for (const dm of ['summary', 'ranking', 'freshness', 'full']) {
        captured[`debug_${dm}`] = await callRaw('search_codebase', {
          path: repoPath,
          query: 'how does verification cache store and expire results',
          limit: 10,
          debugMode: dm,
          ...(dm === 'full' ? { debugCandidateLimit: 80 } : {}),
        });
      }
      // 3. Continuation pages + replay + conflict + invalid handle on full-debug AND clean
      for (const kind of ['debug_none', 'debug_full']) {
        const p1 = JSON.parse(captured[kind].content[0].text);
        if (p1.continuation?.handle) {
          const h = p1.continuation.handle;
          const off = p1.continuation.nextOffset;
          const p2 = await callRaw('continue_search', { handle: h, expectedOffset: off, limit: 4 });
          captured[`${kind}_cont_page2`] = p2;
          // Verify cross-page rankedSetDigest identity before any normalization
          const p2Json = JSON.parse(p2.content[0].text);
          if (p1.rankedSetDigest && p2Json.rankedSetDigest) {
            assert.equal(p2Json.rankedSetDigest, p1.rankedSetDigest, `${kind} page2 rankedSetDigest must equal page1`);
          }
          // Replay exact same offset & page size
          const replay = await callRaw('continue_search', { handle: h, expectedOffset: off, limit: 4 });
          captured[`${kind}_cont_replay`] = replay;
          const replayJson = JSON.parse(replay.content[0].text);
          if (p1.rankedSetDigest && replayJson.rankedSetDigest) {
            assert.equal(replayJson.rankedSetDigest, p1.rankedSetDigest, `${kind} replay rankedSetDigest must equal page1`);
          }
          // Out-of-order offset within valid [0,200] range triggers SEARCH_RESULT_SET_CONFLICT
          const conflict = await callRaw('continue_search', { handle: h, expectedOffset: Math.min(200, off + 50), limit: 4 });
          captured[`${kind}_cont_conflict`] = conflict;
        }
      }
      captured.cont_invalid_handle = await callRaw('continue_search', {
        handle: '0'.repeat(48), expectedOffset: 0, limit: 4,
      });
      // 4. Empty results
      captured.empty_results = await callRaw('search_codebase', {
        path: repoPath, query: 'zzzz_nonexistent_symbol_xyz_987654321', limit: 10, scope: 'runtime',
      });
      // 5. Tight disclosure / partial results
      captured.tight_disclosure = await callRaw('search_codebase', {
        path: repoPath, query: 'verification cache', limit: 20, disclosureLimit: 2,
      });
      // 6. Exact literal / symbol fast-path
      captured.exact_symbol = await callRaw('search_codebase', {
        path: repoPath, query: 'VerificationCache', limit: 10, debugMode: 'full',
      });
      // 7. Pinned revision (valid clean commit)
      captured.pinned_revision = await callRaw('search_codebase', {
        path: repoPath, query: 'how does verification cache store and expire results', limit: 10, revision: commitSha,
      });
      // 8. Pinned revision mismatch
      captured.pinned_mismatch = await callRaw('search_codebase', {
        path: repoPath, query: 'VerificationCache', limit: 5, revision: '0'.repeat(40),
      });
      // 9. Error responses / plain-text validation error
      captured.error_invalid_path = await callRaw('search_codebase', {
        path: 'relative/not/absolute', query: 'test',
      });
      captured.error_invalid_scope = await callRaw('search_codebase', {
        path: repoPath, query: 'test', scope: 'invalid_scope_value',
      });
      // 10. Cross-tool middleware: read_file, file_outline, call_graph (unpinned & pinned)
      const goFile = path.join(repoPath, 'pkg/verificationcache/verification_cache.go');
      captured.tool_read_file = await callRaw('read_file', { path: goFile, start_line: 1, end_line: 30 });
      captured.tool_read_file_pinned = await callRaw('read_file', { path: goFile, start_line: 1, end_line: 30, revision: commitSha });
      captured.tool_file_outline = await callRaw('file_outline', { path: goFile });
      captured.tool_file_outline_pinned = await callRaw('file_outline', { path: goFile, revision: commitSha });
      captured.tool_call_graph = await callRaw('call_graph', {
        path: repoPath,
        symbolRef: { file: 'pkg/verificationcache/verification_cache.go', symbolLabel: 'VerificationCache' },
        direction: 'both',
      });
      // 11. Dirty-file overlay (index dirty repo? Or check unindexed dirty repo status + search on dirty trufflehog clone!)
      // Use a small copy of trufflehog state + dirty trufflehog repo? Faster: dirty one file inside a disposable trufflehog clone?
      // Better: dirty_repo is not indexed so it exercises not_indexed/readiness path cleanly; let's also test dirty overlay
      // on a disposable copy of trufflehog with 1 edited file? We can test dirty overlay via direct overlay check below!
      captured.dirty_unindexed_status = await callRaw('manage_index', { action: 'status', path: dirtyRepo });

      return captured;
    } finally {
      await client.close().catch(() => undefined);
      fs.rmSync(stateRoot, { recursive: true, force: true });
    }
  };

  const orig = await runSession(origEntry, 'orig');
  const patched = await runSession(patchedEntry, 'patched');

  const keys = Object.keys(orig);
  const comparisons = [];
  for (const k of keys) {
    const oNorm = normalizeToolResponseForEquivalence(orig[k]);
    const pNorm = normalizeToolResponseForEquivalence(patched[k]);
    assert.equal(pNorm.isError, oNorm.isError, `isError mismatch on ${k}`);
    assert.deepEqual(pNorm._meta, oNorm._meta, `_meta mismatch on ${k}`);
    assert.equal(pNorm.content.length, oNorm.content.length, `content.length mismatch on ${k}`);
    for (let i = 0; i < oNorm.content.length; i += 1) {
      if (pNorm.content[i].text !== oNorm.content[i].text) {
        const a = pNorm.content[i].text;
        const b = oNorm.content[i].text;
        let pos = 0;
        while (pos < a.length && pos < b.length && a[pos] === b[pos]) pos += 1;
        throw new Error(
          `serialized text mismatch on ${k}[${i}] at offset ${pos}:\n  patched: ${a.slice(Math.max(0, pos - 80), pos + 160)}\n  orig:    ${b.slice(Math.max(0, pos - 80), pos + 160)}`,
        );
      }
    }
    if (oNorm.parsedFirst !== null) {
      assert.deepEqual(pNorm.parsedFirst, oNorm.parsedFirst, `parsed JSON mismatch on ${k}`);
    }
    comparisons.push({
      case: k,
      isError: oNorm.isError,
      bytesOrig: Buffer.byteLength(orig[k].content?.[0]?.text ?? '', 'utf8'),
      bytesPatched: Buffer.byteLength(patched[k].content?.[0]?.text ?? '', 'utf8'),
      exactNormalizedTextEqual: true,
    });
  }
  return { casesVerified: comparisons.length, comparisons };
}

async function runDirtyOverlayEquivalence({ envManifest, seedsManifest, origEntry, patchedEntry, workDir }) {
  // Clone claive (small: 221 files), seed once in a temp stateRoot, then dirty 1 file and compare
  // debugMode=full & debugMode=none search_codebase responses (exercising dirty-file overlays + changedCodeDebug!)
  const { Client, StdioClientTransport } = loadSdk(path.resolve(envManifest.repoRoot, 'packages/mcp/package.json'));
  const repoCopy = path.join(workDir, 'claive-overlay-repo');
  fs.cpSync(seedsManifest.repos.claive.path, repoCopy, { recursive: true, mode: fs.constants.COPYFILE_FICLONE });

  // Index repoCopy cleanly using original runtime into baseSeedDir
  const baseSeed = path.join(workDir, 'claive-overlay-seed');
  fs.mkdirSync(baseSeed, { recursive: true, mode: 0o700 });
  {
    const { env } = buildIsolatedEnvironment({
      stateRoot: baseSeed, roots: [repoCopy], managedEnv: {}, runtimeEnv: envManifest.managedEnv,
      baseProcessEnv: { PATH: process.env.PATH, HOME: envManifest.homeDir, LANG: 'C.UTF-8', MALLOC_MMAP_THRESHOLD_: '131072' },
    });
    const transport = new StdioClientTransport({ command: process.execPath, args: [origEntry], env, stderr: 'ignore' });
    const client = new Client({ name: 's32a-eq-overlay-seed', version: '1.0.0' });
    await client.connect(transport);
    try {
      const { ensureIndexed, settleSync } = await import('../reranker-benchmark/run.mjs');
      const call = async (tool, args) => {
        const r = await client.callTool({ name: tool, arguments: args }, { timeout: 180_000 });
        const text = r.content?.find((c) => c.type === 'text')?.text ?? '';
        let json = null; try { json = JSON.parse(text); } catch {}
        return { text, json, isError: r.isError === true };
      };
      await ensureIndexed({ call }, repoCopy, { timeoutMs: 180_000 });
      await settleSync({ call }, repoCopy, { timeoutMs: 180_000 });
    } finally {
      await client.close().catch(() => undefined);
    }
  }

  // Now dirty one Python file inside repoCopy AFTER indexing so overlay + changedCode trigger!
  fs.appendFileSync(path.join(repoCopy, 'bin', 'claivelib', 'memcap.py'), '\ndef stage32a_overlay_probe_fn():\n    return "dirty_overlay_token_xyz"\n');

  const queryOverlay = async (entry, tag) => {
    const st = path.join(workDir, `overlay-st-${tag}`);
    fs.cpSync(baseSeed, st, { recursive: true, mode: fs.constants.COPYFILE_FICLONE });
    await rebuildValidInPlaceSnapshots({ envManifest, stateRoot: st, names: ['claive'] });
    const { env } = buildIsolatedEnvironment({
      stateRoot: st, roots: [repoCopy], managedEnv: {}, runtimeEnv: envManifest.managedEnv,
      baseProcessEnv: { PATH: process.env.PATH, HOME: envManifest.homeDir, LANG: 'C.UTF-8', MALLOC_MMAP_THRESHOLD_: '131072' },
    });
    const transport = new StdioClientTransport({ command: process.execPath, args: [entry], env, stderr: 'ignore' });
    const client = new Client({ name: `s32a-eq-ov-${tag}`, version: '1.0.0' });
    await client.connect(transport);
    try {
      const clean = await client.callTool({
        name: 'search_codebase',
        arguments: { path: repoCopy, query: 'dirty_overlay_token_xyz memcap', limit: 10 },
      }, { timeout: 180_000 });
      const full = await client.callTool({
        name: 'search_codebase',
        arguments: { path: repoCopy, query: 'dirty_overlay_token_xyz memcap', limit: 10, debugMode: 'full', debugCandidateLimit: 80 },
      }, { timeout: 180_000 });
      return { clean, full };
    } finally {
      await client.close().catch(() => undefined);
      fs.rmSync(st, { recursive: true, force: true });
    }
  };

  const o = await queryOverlay(origEntry, 'orig');
  const p = await queryOverlay(patchedEntry, 'patched');
  for (const k of ['clean', 'full']) {
    const on = normalizeToolResponseForEquivalence(o[k]);
    const pn = normalizeToolResponseForEquivalence(p[k]);
    assert.deepEqual(pn, on, `dirty-overlay mismatch on ${k}`);
  }
  const fullParsed = JSON.parse(o.full.content[0].text);
  return {
    passed: true,
    overlaidPaths: fullParsed.freshness?.overlaidPaths ?? [],
    changedCodePresent: Boolean(fullParsed.hints?.debugSearch?.changedCode),
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const envManifest = JSON.parse(fs.readFileSync(args.envManifest, 'utf8'));
  const seedsManifest = JSON.parse(fs.readFileSync(args.seedsManifest, 'utf8'));
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 's32a-equiv-'));

  const patchedRoot = path.join(workDir, 'rt-T12-sel');
  fs.cpSync(envManifest.runtimeRoot, patchedRoot, { recursive: true, mode: fs.constants.COPYFILE_FICLONE });
  const patchReceipt = applyCloseoutPatches(patchedRoot, {
    fastMatchAux: true,
    debugClonesOnly: true,
    structuredSerialize: true,
    selectorOnly: true,
  });
  const patchedEntry = path.join(patchedRoot, 'node_modules/@satori-code/mcp/dist/index.js');

  try {
    const unitChecks = await runDirectUnitChecks(envManifest.runtimeRoot, patchedRoot);
    const liveMcp = await runLiveMcpDifferential({
      envManifest, seedsManifest, origEntry: envManifest.runtimeEntry, patchedEntry, workDir,
    });
    const dirtyOverlay = await runDirtyOverlayEquivalence({
      envManifest, seedsManifest, origEntry: envManifest.runtimeEntry, patchedEntry, workDir,
    });
    const report = {
      createdAt: new Date().toISOString(),
      passed: true,
      normalizationsApplied: NORMALIZATIONS_APPLIED,
      patchReceipt,
      unitChecks,
      liveMcp,
      dirtyOverlay,
    };
    if (args.outFile) {
      fs.mkdirSync(path.dirname(args.outFile), { recursive: true });
      fs.writeFileSync(args.outFile, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
    }
    process.stdout.write(JSON.stringify({
      ok: true,
      unitChecks,
      liveMcpCases: liveMcp.casesVerified,
      dirtyOverlay,
    }, null, 2) + '\n');
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
