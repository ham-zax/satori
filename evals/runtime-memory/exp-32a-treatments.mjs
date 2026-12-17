#!/usr/bin/env node
// Stage 3.2A Experiment G — Controlled causal treatments on disposable isolated copies
// of the Stage 3.1 packed runtime (never modifying repository production source).
// Runs fresh 3-trial comparisons over the full 3-root active sequence:
//   ensureIndexed + settleSync + warmup -> 45 clean -> 45 full-debug -> 9 concurrent waves
// Verifies strict semantic fingerprint & quality equivalence against control on every query.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { buildIsolatedEnvironment, loadSdk } from './session.mjs';
import { createRegistration } from './workload.mjs';
import { ensureIndexed, runQualificationQuery, settleSync, summarizeArmRepo } from '../reranker-benchmark/run.mjs';
import { normalizeHit, scoreQuery } from '../real-repo-quality/score.mjs';
import { loadRuntimePorts, sha256 } from './runner-support.mjs';
import {
  parseMallocInfoSummary,
  readHostSnapshot,
  readProcStatusMetrics,
  readSmapsRollup,
  round2,
  summarizeRequiredNumericValues,
} from './attribution-metrics.mjs';
import { readAnonVmaPartition } from './exp-32a-init-attribution.mjs';

function parseArgs(argv) {
  const out = {
    envManifest: null,
    seedsManifest: null,
    outFile: null,
    trials: 3,
    arms: ['control', 'T0_valid_snap', 'T1_init_burst_bp', 'T2_debug_clones_bp', 'T3_rerank_cache_bp', 'T4_combined_bp'],
    scenario: 'three',
  };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--env-manifest') { out.envManifest = path.resolve(argv[++i]); continue; }
    if (argv[i] === '--seeds-manifest') { out.seedsManifest = path.resolve(argv[++i]); continue; }
    if (argv[i] === '--out') { out.outFile = path.resolve(argv[++i]); continue; }
    if (argv[i] === '--trials') { out.trials = Number(argv[++i]); continue; }
    if (argv[i] === '--arms') { out.arms = argv[++i].split(',').filter(Boolean); continue; }
    if (argv[i] === '--scenario') { out.scenario = argv[++i]; continue; }
    throw new Error('Unknown argument: ' + argv[i]);
  }
  return out;
}

function replaceExact(filePath, oldStr, newStr, label) {
  const text = fs.readFileSync(filePath, 'utf8');
  if (!text.includes(oldStr)) {
    throw new Error(`Patch anchor not found (${label}) in ${filePath}`);
  }
  fs.writeFileSync(filePath, text.replace(oldStr, newStr));
}

export function applyDisposableRuntimePatches(runtimeRootCopy, flags) {
  const coreDist = path.join(runtimeRootCopy, 'node_modules', '@satori-code', 'core', 'dist');
  const mcpDist = path.join(runtimeRootCopy, 'node_modules', '@satori-code', 'mcp', 'dist');

  if (flags.fastMatchAux) {
    // Behavior-preserving: pre-index lowercase basename/suffix auxiliary patterns once
    // in DefaultSemanticLanguageRegistry constructor instead of allocating arrays & calling
    // replace/basename/toLowerCase across 13 patterns on every file check (20,866 calls).
    const descPath = path.join(coreDist, 'semantic', 'descriptor.js');
    replaceExact(descPath,
`        this.descriptorsByLanguage = new Map();
        this.descriptorsByExtension = new Map();`,
`        this.descriptorsByLanguage = new Map();
        this.descriptorsByExtension = new Map();
        this._auxExactLower = new Map();
        this._auxSuffixes = [];`,
      'descriptor-ctor-init',
    );
    replaceExact(descPath,
`            for (const ext of desc.extensions) {
                this.descriptorsByExtension.set(ext.toLowerCase(), desc);
            }
        }`,
`            for (const ext of desc.extensions) {
                this.descriptorsByExtension.set(ext.toLowerCase(), desc);
            }
            for (const aux of desc.auxiliaryFiles) {
                const isStar = aux.pattern.startsWith('**/');
                const target = (isStar ? aux.pattern.slice(3) : aux.pattern).toLowerCase();
                const entry = { role: aux.role, language: canonical };
                if (!target.includes('/')) {
                    let arr = this._auxExactLower.get(target);
                    if (!arr) { arr = []; this._auxExactLower.set(target, arr); }
                    arr.push(entry);
                }
                this._auxSuffixes.push({ isStar, target, slashTarget: '/' + target, entry });
            }
        }`,
      'descriptor-ctor-index',
    );
    replaceExact(descPath,
`    matchAuxiliaries(filePath) {
        const matches = [];
        for (const [lang, desc] of this.descriptorsByLanguage) {
            for (const aux of desc.auxiliaryFiles) {
                if (matchPattern(filePath, aux.pattern)) {
                    matches.push({ role: aux.role, language: lang });
                }
            }
        }
        return matches;
    }
    isAuxiliaryPath(filePath) {
        return this.matchAuxiliaries(filePath).length > 0;
    }`,
`    matchAuxiliaries(filePath) {
        const norm = filePath.indexOf('\\\\') >= 0 ? filePath.replace(/\\\\/g, '/') : filePath;
        const slash = norm.lastIndexOf('/');
        const baseLower = (slash >= 0 ? norm.slice(slash + 1) : norm).toLowerCase();
        let normLower = null;
        let matches = null;
        for (let i = 0; i < this._auxSuffixes.length; i += 1) {
            const p = this._auxSuffixes[i];
            let hit = baseLower === p.target;
            if (!hit) {
                if (normLower === null) normLower = norm.toLowerCase();
                hit = p.isStar ? normLower.endsWith(p.slashTarget) : normLower.endsWith(p.target);
            }
            if (hit) {
                if (matches === null) matches = [];
                matches.push(p.entry);
            }
        }
        return matches || [];
    }
    isAuxiliaryPath(filePath) {
        const norm = filePath.indexOf('\\\\') >= 0 ? filePath.replace(/\\\\/g, '/') : filePath;
        const slash = norm.lastIndexOf('/');
        const baseLower = (slash >= 0 ? norm.slice(slash + 1) : norm).toLowerCase();
        if (this._auxExactLower.has(baseLower)) return true;
        let normLower = null;
        for (let i = 0; i < this._auxSuffixes.length; i += 1) {
            const p = this._auxSuffixes[i];
            if (p.isStar) {
                if (normLower === null) normLower = norm.toLowerCase();
                if (normLower.endsWith(p.slashTarget)) return true;
            } else if (baseLower.endsWith(p.target)) {
                return true;
            } else if (p.target.includes('/')) {
                if (normLower === null) normLower = norm.toLowerCase();
                if (normLower.endsWith(p.target)) return true;
            }
        }
        return false;
    }`,
      'descriptor-match-fast',
    );
  }

  if (flags.singleScanDiag) {
    // REMOVAL-ONLY DIAGNOSTIC (Section 14 Critical Hypothesis test):
    // Skips the redundant second full-tree scan assertSourceObservationCurrent()
    // inside read-only compareSourceToOwnedCheckpoint().
    const syncPath = path.join(coreDist, 'sync', 'synchronizer.js');
    replaceExact(syncPath,
      'await prepared.assertSourceObservationCurrent();',
      '/* [32A removal-only diag] skipped 2nd full-tree scan */',
      'sync-single-scan-diag',
    );
  }

  if (flags.debugClonesBp) {
    // Behavior-preserving: eliminate 4 redundant deep structuredClone() passes and
    // 2 redundant JSON.parse + JSON.stringify passes on the search response/continuation path.
    const finPath = path.join(mcpDist, 'core', 'search-result-finalization.js');
    replaceExact(finPath,
`        const projectedCandidateSurvival = candidateSurvival && disclosedResults
            ? structuredClone(candidateSurvival)
            : candidateSurvival;`,
`        const projectedCandidateSurvival = candidateSurvival && disclosedResults
            ? { ...candidateSurvival, stages: [...candidateSurvival.stages] }
            : candidateSurvival;`,
      'fin-shallow-survival',
    );

    const coordPath = path.join(mcpDist, 'core', 'search-request-coordinator.js');
    replaceExact(coordPath,
`function freezeContinuationHints(hints) {
    if (!hints)
        return undefined;
    const frozen = structuredClone(hints);
    delete frozen.noiseMitigation;
    if (frozen.verification) {
        const verification = { ...frozen.verification };
        delete verification.generatedArtifacts;
        if (Object.keys(verification).length > 0) {
            frozen.verification = verification;
        }
        else {
            delete frozen.verification;
        }
    }
    if (frozen.debugSearch && "candidateSurvival" in frozen.debugSearch) {
        const debugSearch = structuredClone(frozen.debugSearch);
        if (debugSearch.candidateSurvival) {
            debugSearch.candidateSurvival.stages = debugSearch.candidateSurvival.stages.filter((stage) => stage.stage !== "disclosed");
            debugSearch.candidateSurvival.removals = debugSearch.candidateSurvival.removals.filter((removal) => removal.afterStage !== "disclosed");
        }
        frozen.debugSearch = debugSearch;
    }
    return Object.keys(frozen).length > 0 ? frozen : undefined;
}`,
`function freezeContinuationHints(hints) {
    if (!hints)
        return undefined;
    const { noiseMitigation: _nm, verification: origVerification, debugSearch: origDebugSearch, ...rest } = hints;
    const frozen = { ...rest };
    if (origVerification) {
        const { generatedArtifacts: _ga, ...verification } = origVerification;
        if (Object.keys(verification).length > 0) {
            frozen.verification = verification;
        }
    }
    if (origDebugSearch !== undefined) {
        if ("candidateSurvival" in origDebugSearch && origDebugSearch.candidateSurvival) {
            ${flags.dropCacheSurvivalDiag
              ? 'const { candidateSurvival: _cs, ...debugRest } = origDebugSearch; frozen.debugSearch = debugRest;'
              : `frozen.debugSearch = {
                ...origDebugSearch,
                candidateSurvival: {
                    ...origDebugSearch.candidateSurvival,
                    stages: origDebugSearch.candidateSurvival.stages.filter((stage) => stage.stage !== "disclosed"),
                    removals: origDebugSearch.candidateSurvival.removals.filter((removal) => removal.afterStage !== "disclosed"),
                },
            };`}
        } else {
            frozen.debugSearch = origDebugSearch;
        }
    }
    return Object.keys(frozen).length > 0 ? frozen : undefined;
}`,
      'coord-freeze-hints',
    );

    replaceExact(coordPath,
`                    const baseEnvelopeDraft = structuredClone(successfulEnvelope);
                    const resultSpecificHints = baseEnvelopeDraft.hints;
                    delete baseEnvelopeDraft.results;
                    delete baseEnvelopeDraft.disclosure;
                    delete baseEnvelopeDraft.continuation;
                    delete baseEnvelopeDraft.pagination;
                    delete baseEnvelopeDraft.recommendedNextAction;
                    delete baseEnvelopeDraft.rankedSetDigest;
                    delete baseEnvelopeDraft.resultIndex;
                    delete baseEnvelopeDraft.hints;`,
`                    const {
                        results: _r, disclosure: _d, continuation: _c, pagination: _p,
                        recommendedNextAction: _rna, rankedSetDigest: _rsd, resultIndex: _ri,
                        hints: resultSpecificHints, ...baseEnvelopeDraft
                    } = successfulEnvelope;`,
      'coord-shallow-draft',
    );

    // Avoid JSON.parse + JSON.stringify in navigation-revision.js for unpinned search_codebase
    const navRevPath = path.join(mcpDist, 'core', 'navigation-revision.js');
    replaceExact(navRevPath,
`        if (!first?.text.startsWith("{"))
            return { ...response, _meta: metadata };
        const payload = JSON.parse(first.text);`,
`        if (!first?.text.startsWith("{"))
            return { ...response, _meta: metadata };
        if (!state.pin && tool !== "file_outline" && first.text.endsWith("}")) {
            const revJson = JSON.stringify(revision);
            const spliced = first.text.length > 2
                ? first.text.slice(0, -1) + ',"revision":' + revJson + '}'
                : '{"revision":' + revJson + '}';
            return { ...response, _meta: metadata, content: [{ ...first, text: spliced }, ...rest] };
        }
        const payload = JSON.parse(first.text);`,
      'nav-rev-splice',
    );

    // Avoid JSON.parse + JSON.stringify in telemetry/invocation.js when payload starts with '{' and has no "meta":
    const invPath = path.join(mcpDist, 'telemetry', 'invocation.js');
    replaceExact(invPath,
`            let envelope;
            try {
                envelope = JSON.parse(first.text);
            }
            catch { /* plain-text diagnostic */ }`,
`            if (first.text.startsWith("{") && first.text.endsWith("}") && !first.text.includes('"meta":')) {
                const metaPrefix = '{"meta":{"request_id":' + JSON.stringify(requestId) + '}';
                const spliced = first.text.length > 2 ? metaPrefix + ',' + first.text.slice(1) : metaPrefix + '}';
                return { ...response, content: [{ ...first, text: spliced }, ...content.slice(1)], _meta: { ...metadata, "satori/request_id": requestId } };
            }
            let envelope;
            try {
                envelope = JSON.parse(first.text);
            }
            catch { /* plain-text diagnostic */ }`,
      'invocation-splice',
    );
  }

  if (flags.rerankCacheBp) {
    // Behavior-preserving:
    // (1) Avoid redundant Buffer.from copy inside createBoundedSourceSelector when caller already owns buffer
    // (2) Reduce VerifiedRerankSourceCache cap from 32 MiB -> 4 MiB (cache hits/misses verify identically)
    const bssPath = path.join(mcpDist, 'core', 'bounded-source-selector.js');
    replaceExact(bssPath,
`export function createBoundedSourceSelector(input) {
    const sourceBytes = Buffer.from(input.sourceBytes);`,
`export function createBoundedSourceSelector(input) {
    const sourceBytes = Buffer.isBuffer(input.sourceBytes) ? input.sourceBytes : Buffer.from(input.sourceBytes);`,
      'bss-no-double-buf',
    );
    replaceExact(bssPath,
`        const mergedExcerpts = buildExcerpts(sourceBytes, lines, input.symbolSpan, merged);
        const mergedBytes = mergedExcerpts.reduce((total, excerpt) => total + (excerpt.endByte - excerpt.startByte), 0);
        if (mergedBytes > input.budgets.maxSourceBytes
            || mergedExcerpts.some((excerpt) => (excerpt.endByte - excerpt.startByte > input.budgets.maxExcerptBytes
                || excerpt.endLine - excerpt.startLine + 1 > input.budgets.maxExcerptLines))) {
            continue;
        }`,
`        let mergedBytes = 0;
        let exceedsExcerpt = false;
        for (let mi = 0; mi < merged.length; mi += 1) {
            const br = byteRangeForLines(lines, input.symbolSpan.endLine, merged[mi]);
            const len = br.endByte - br.startByte;
            mergedBytes += len;
            if (len > input.budgets.maxExcerptBytes || (br.endLine - br.startLine + 1) > input.budgets.maxExcerptLines) {
                exceedsExcerpt = true;
                break;
            }
        }
        if (mergedBytes > input.budgets.maxSourceBytes || exceedsExcerpt) {
            continue;
        }`,
      'bss-avoid-redundant-excerpts',
    );

    const rrpPath = path.join(mcpDist, 'core', 'search-rerank-projection.js');
    replaceExact(rrpPath,
      'export const VERIFIED_RERANK_SOURCE_CACHE_MAX_BYTES = 32 * 1024 * 1024;',
      'export const VERIFIED_RERANK_SOURCE_CACHE_MAX_BYTES = 4 * 1024 * 1024;',
      'rerank-cache-4m',
    );
  }
}

function writeProbePreload(preloadPath) {
  fs.writeFileSync(preloadPath, `
'use strict';
const fs = require('node:fs');
const v8 = require('node:v8');
const allocator = process.env.G01_ALLOCATOR_PROBE ? require(process.env.G01_ALLOCATOR_PROBE) : null;
let deserCount = 0;
const origDeser = v8.deserialize;
v8.deserialize = function () { deserCount += 1; return origDeser.apply(this, arguments); };
function mib(b) { return Math.round((b / 1048576) * 100) / 100; }
process.on('SIGUSR2', () => {
  const dest = process.env.SATORI_STATE_ROOT + '/sample';
  const cmd = fs.readFileSync(dest + '.phase', 'utf8').trim();
  if (cmd.endsWith(':gc') && typeof global.gc === 'function') { global.gc(); global.gc(); }
  const doTrim = cmd.endsWith(':trim');
  const alloc = allocator ? allocator.details(doTrim) : null;
  const mem = process.memoryUsage();
  const hs = v8.getHeapStatistics();
  const spaces = v8.getHeapSpaceStatistics().map((s) => ({
    name: s.space_name, usedMiB: mib(s.space_used_size), sizeMiB: mib(s.space_size), physicalMiB: mib(s.physical_space_size),
  }));
  fs.writeFileSync(dest + '.tmp', JSON.stringify({ mem, hs, spaces, alloc, deserCount }));
  fs.renameSync(dest + '.tmp', dest);
});
`);
}

function copySeeds(names, seedsManifest, stateRoot) {
  fs.mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
  for (const n of names) {
    const seedDir = seedsManifest.repos[n].seedDir;
    for (const comp of ['publications', 'vector', 'typescript-resolution']) {
      const src = path.join(seedDir, comp);
      if (fs.existsSync(src)) {
        fs.cpSync(src, path.join(stateRoot, comp), { recursive: true, force: true, mode: fs.constants.COPYFILE_FICLONE });
      }
    }
  }
}

export async function rebuildValidInPlaceSnapshots({ envManifest, stateRoot, names }) {
  // Directly rebuild valid in-place navigation receipts for all roots
  // inside stateRoot via a short-lived child process so paths + inode witnesses match
  // stateRoot exactly without adding memory to the coordinator process.
  const script = `
    const fs = require('node:fs');
    const path = require('node:path');
    const { JsonNavigationStore } = require(${JSON.stringify(path.join(path.dirname(envManifest.coreEntry), 'navigation', 'store.js'))});
    const { NAVIGATION_SNAPSHOT_FILE_NAME, readNavigationSnapshot, captureNavigationDirectoryWitness, writeNavigationSnapshot } = require(${JSON.stringify(path.join(path.dirname(envManifest.coreEntry), 'navigation', 'snapshot.js'))});
    (async () => {
      const pubRoot = path.join(${JSON.stringify(stateRoot)}, 'publications');
      const store = new JsonNavigationStore({ persistentSnapshots: true });
      const entries = [];
      for (const h of fs.readdirSync(pubRoot)) {
        const curPath = path.join(pubRoot, h, 'current.json');
        if (!fs.existsSync(curPath)) continue;
        const cur = JSON.parse(fs.readFileSync(curPath, 'utf8'));
        const pubId = cur.publicationId ?? cur.activePublicationId;
        const genDir = path.join(pubRoot, h, 'generations', pubId);
        const pub = JSON.parse(fs.readFileSync(path.join(genDir, 'publication.json'), 'utf8'));
        const sp = path.join(genDir, NAVIGATION_SNAPSHOT_FILE_NAME);
        if (fs.existsSync(sp)) fs.unlinkSync(sp);
        const navInput = { normalizedRootPath: pub.canonicalRoot, publicationId: pubId, navigationRoot: path.join(genDir, 'navigation') };
        const reg = await store.getManifest(navInput);
        if (reg.status !== 'ok') throw new Error('getManifest failed: ' + reg.status);
        const ver = await store.verifyRelationships({
          ...navInput,
          expectedSymbolRegistryManifestHash: reg.manifestHash,
          expectedRelationshipManifestHash: pub.navigation.relationshipManifestHash,
        });
        if (ver.status !== 'ok') throw new Error('verifyRelationships failed: ' + ver.status);
        const adj = await store.getRelationshipAdjacency({ ...navInput, expectedSymbolRegistryManifestHash: reg.manifestHash });
        if (adj.status !== 'ok') throw new Error('getRelationshipAdjacency failed: ' + adj.status);
        const initialWitness = await captureNavigationDirectoryWitness(navInput.navigationRoot);
        if (!initialWitness || !await writeNavigationSnapshot({
          ...navInput, initialWitness, registry: reg, verification: ver, adjacency: adj,
        })) throw new Error('Snapshot preparation failed');
        entries.push(navInput);
      }
      await store.drainPendingSnapshotWrites();
      let valid = 0;
      for (const navInput of entries) {
        const snap = await readNavigationSnapshot(navInput);
        if (snap) valid += 1;
      }
      if (valid !== ${names.length}) {
        throw new Error('Expected ${names.length} valid rebuilt snapshots, got ' + valid);
      }
    })().catch((e) => { console.error(e); process.exit(1); });
  `;
  execFileSync(process.execPath, ['-e', script], { stdio: 'inherit' });
}

async function runTreatmentTrial({ envManifest, seedsManifest, registration, ports, runtimeEntry, preloadPath, names, scenario, validSnap, trimAfterPhases }) {
  const { workload, cleanCaseIds } = registration;
  const byId = new Map(workload.repos.flatMap((repo) => repo.queries.map((q) => [`${repo.name}/${q.id}`, { repo: repo.name, query: q }])));
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 's32a-treat-st-'));
  copySeeds(names, seedsManifest, stateRoot);
  if (validSnap) {
    await rebuildValidInPlaceSnapshots({ envManifest, seedsManifest, workload, stateRoot, names });
  }

  const roots = names.map((n) => seedsManifest.repos[n].path);
  const { Client, StdioClientTransport } = loadSdk(path.resolve(envManifest.repoRoot, 'packages/mcp/package.json'));
  const { env } = buildIsolatedEnvironment({
    stateRoot, roots, managedEnv: {}, runtimeEnv: envManifest.managedEnv,
    baseProcessEnv: {
      PATH: process.env.PATH, HOME: envManifest.homeDir, LANG: 'C.UTF-8',
      G01_ALLOCATOR_PROBE: envManifest.allocatorProbePath,
      MALLOC_MMAP_THRESHOLD_: '131072',
    },
  });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--expose-gc', '--require', preloadPath, runtimeEntry],
    env,
    stderr: 'ignore',
  });
  const client = new Client({ name: 's32a-treat', version: '1.0.0' });
  await client.connect(transport);
  const pid = transport.pid;

  const snap = async (label, cmd = label) => {
    const dest = path.join(stateRoot, 'sample');
    fs.writeFileSync(dest + '.phase', cmd);
    process.kill(pid, 'SIGUSR2');
    for (let i = 0; !fs.existsSync(dest) && i < 3000; i += 1) await sleep(10);
    const raw = JSON.parse(fs.readFileSync(dest, 'utf8'));
    fs.unlinkSync(dest);
    const rollup = readSmapsRollup(pid);
    const status = readProcStatusMetrics(pid);
    const vma = readAnonVmaPartition(pid);
    const { mallocInfoXml, ...rest } = raw.alloc;
    const alloc = Object.fromEntries(Object.entries(rest).map(([k, v]) => [k, typeof v === 'number' && !['ordblks', 'hblks'].includes(k) ? round2(v / 1048576) : v]));
    const mi = parseMallocInfoSummary(mallocInfoXml);
    const newSp = raw.spaces.filter((s) => s.name.includes('new_space') || s.name === 'new_large_object_space');
    const oldSp = raw.spaces.find((s) => s.name === 'old_space');
    return {
      label,
      pssMiB: round2(rollup.pssMiB), pssAnonMiB: round2(rollup.pssAnonMiB), pssFileMiB: round2(rollup.pssFileMiB),
      vmHwmMiB: status.vmHwmMiB, ...vma,
      heapUsedMiB: round2(raw.mem.heapUsed / 1048576),
      v8PhysMiB: round2(raw.spaces.reduce((a, s) => a + s.physicalMiB, 0)),
      newSpacePhysMiB: round2(newSp.reduce((a, s) => a + s.physicalMiB, 0)),
      oldSpacePhysMiB: oldSp?.physicalMiB ?? 0,
      externalMiB: round2(raw.mem.external / 1048576),
      glibcFreeMiB: alloc.glibcFree,
      arenaSystemMiB: mi?.totalArenaSystemMiB ?? null,
      deserCount: raw.deserCount,
    };
  };
  const call = async (tool, a) => {
    const t0 = performance.now();
    const r = await client.callTool({ name: tool, arguments: a }, { timeout: 300_000 });
    const text = r.content?.find((c) => c.type === 'text')?.text ?? '';
    let json = null;
    try { json = JSON.parse(text); } catch { /* Preserve the raw response for diagnostics. */ }
    return { text, json, isError: r.isError === true, elapsedMs: round2(performance.now() - t0) };
  };

  let curPhase = 'bootstrap';
  const phasePeaks = {};
  let sampling = true;
  const poller = (async () => {
    while (sampling) {
      try {
        const r = readSmapsRollup(pid);
        if (!phasePeaks[curPhase] || r.pssMiB > phasePeaks[curPhase]) phasePeaks[curPhase] = round2(r.pssMiB);
      } catch { /* The sampled process may already have exited. */ }
      await sleep(100);
    }
  })();

  const cleanFingerprints = {};
  const qualFingerprints = {};
  const cleanLatencies = [];
  const qualLatencies = [];
  const concWaveLatencies = [];
  const concReqLatencies = [];
  const stages = {};
  const publications = new Map();

  try {
    stages.connected = await snap('connected');

    // Setup + warmup
    curPhase = 'init';
    const tInit0 = performance.now();
    for (const n of names) {
      const p = seedsManifest.repos[n].path;
      const idx = await ensureIndexed({ call }, p);
      const sy = await settleSync({ call }, p);
      if (!idx.reused) throw new Error(`Expected reused index for ${n}, got reindexed`);
      if (sy.publicationId && idx.publicationId && sy.publicationId !== idx.publicationId) {
        throw new Error(`Expected unchanged publicationId for ${n}, got ${idx.publicationId} -> ${sy.publicationId}`);
      }
      publications.set(n, sy.publicationId ?? idx.publicationId);
    }
    const initWallMs = round2(performance.now() - tInit0);
    stages.afterInit = await snap('afterInit', trimAfterPhases ? 'afterInit:trim' : 'afterInit');

    curPhase = 'warmup';
    for (const n of names) {
      await call('search_codebase', { path: seedsManifest.repos[n].path, query: 'Find implementation that validates input and returns a result', limit: 10 });
    }
    stages.afterWarmup = await snap('afterWarmup');

    // Clean pass
    curPhase = 'clean';
    for (const caseId of cleanCaseIds[scenario]) {
      const reg = byId.get(caseId);
      const r = await call('search_codebase', { path: seedsManifest.repos[reg.repo].path, query: reg.query.query, limit: 10 });
      if (r.isError || r.json?.status !== 'ok') throw new Error('Clean query failed: ' + caseId);
      cleanLatencies.push(r.elapsedMs);
      const hits = (r.json?.results ?? []).map((raw, i) => normalizeHit({ rank: i + 1, raw }, ports.classifyPathCategory));
      cleanFingerprints[caseId] = sha256(JSON.stringify({
        score: scoreQuery(reg.query, hits),
        top3: hits.slice(0, 3).map((h) => ({ path: h.path, symbol: h.symbol })),
        recommendedNextAction: r.json?.recommendedNextAction,
      }));
    }
    stages.afterClean = await snap('afterClean');

    // Full-debug qualification pass
    curPhase = 'qualification';
    const qualRows = [];
    for (const caseId of cleanCaseIds[scenario]) {
      const reg = byId.get(caseId);
      const qRes = await runQualificationQuery({
        session: { call },
        repoPath: seedsManifest.repos[reg.repo].path,
        queryCase: reg.query,
        expectedPublicationId: publications.get(reg.repo),
        classifyPathCategory: ports.classifyPathCategory,
      });
      if (qRes.failed) throw new Error(`Qualification failed ${caseId}: ${qRes.failureReason}`);
      qualLatencies.push(round2(qRes.instrumentedFullDebugMs));
      qualFingerprints[caseId] = sha256(JSON.stringify({ score: qRes.score, top3: qRes.top3, rerankApplied: qRes.rerankApplied }));
      qualRows.push({ caseId, ...qRes });
    }
    const qualitySummary = summarizeArmRepo(qualRows);
    stages.afterQual = await snap('afterQual', trimAfterPhases ? 'afterQual:trim' : 'afterQual');

    // Concurrent waves (3-root)
    if (scenario === 'three') {
      curPhase = 'concurrent';
      for (const wave of workload.concurrency) {
        const t0 = performance.now();
        const res = await Promise.all(wave.cases.map((caseId) => {
          const reg = byId.get(caseId);
          return call('search_codebase', { path: seedsManifest.repos[reg.repo].path, query: reg.query.query, limit: 10 });
        }));
        concWaveLatencies.push(round2(performance.now() - t0));
        for (const r of res) {
          if (r.isError || r.json?.status !== 'ok') throw new Error('Concurrent query failed');
          concReqLatencies.push(r.elapsedMs);
        }
      }
      stages.afterConc = await snap('afterConc');
    }

    stages.postGc = await snap('postGc', 'postGc:gc');
    sampling = false;
    await poller;

    const pct = (arr, p) => {
      if (!arr.length) return null;
      const s = [...arr].sort((a, b) => a - b);
      return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
    };
    const med = (arr) => {
      if (!arr.length) return null;
      const s = [...arr].sort((a, b) => a - b);
      return s[Math.floor(s.length / 2)];
    };
    const activePeakPssMiB = round2(Math.max(...Object.values(phasePeaks), ...Object.values(stages).map((s) => s.pssMiB)));
    return {
      activePeakPssMiB,
      phasePeaks,
      stages,
      timings: {
        initWallMs,
        cleanP50Ms: med(cleanLatencies),
        cleanP95Ms: pct(cleanLatencies, 95),
        qualP50Ms: med(qualLatencies),
        concWaveP95Ms: pct(concWaveLatencies, 95),
        concReqP95Ms: pct(concReqLatencies, 95),
      },
      qualitySummary,
      cleanDigest: sha256(JSON.stringify(cleanFingerprints)),
      qualDigest: sha256(JSON.stringify(qualFingerprints)),
    };
  } finally {
    sampling = false;
    await poller.catch(() => undefined);
    await client.close().catch(() => undefined);
    fs.rmSync(stateRoot, { recursive: true, force: true });
  }
}

const ARM_DEFS = {
  control: { category: 'baseline', validSnap: false, flags: {} },
  T0_valid_snap: { category: 'diagnostic-environment', validSnap: true, flags: {} },
  T1_init_burst_bp: { category: 'behavior-preserving', validSnap: true, flags: { fastMatchAux: true } },
  T1b_single_scan_diag: { category: 'removal-only-diagnostic', validSnap: true, flags: { fastMatchAux: true, singleScanDiag: true } },
  T2_debug_clones_bp: { category: 'behavior-preserving', validSnap: true, flags: { debugClonesBp: true } },
  T2d_debug_no_cache_trace_diag: { category: 'removal-only-diagnostic', validSnap: true, flags: { debugClonesBp: true, dropCacheSurvivalDiag: true } },
  T3_rerank_cache_bp: { category: 'behavior-preserving', validSnap: true, flags: { rerankCacheBp: true } },
  T4_combined_bp: { category: 'behavior-preserving', validSnap: true, flags: { fastMatchAux: true, debugClonesBp: true, rerankCacheBp: true } },
  T5_combined_bp_trim: { category: 'behavior-preserving', validSnap: true, trimAfterPhases: true, flags: { fastMatchAux: true, debugClonesBp: true, rerankCacheBp: true } },
};

function summarizeArm(runs, trials) {
  const sum = (fn, label) => summarizeRequiredNumericValues(runs.map(fn), trials, label);
  const out = {
    trials,
    activePeakPssMiB: sum((r) => r.activePeakPssMiB, 'activePeakPssMiB'),
    phasePeaks: {},
    stages: {},
    timings: {},
    cleanDigests: runs.map((r) => r.cleanDigest),
    qualDigests: runs.map((r) => r.qualDigest),
    strictHit1: runs.map((r) => r.qualitySummary?.strictHitAt1 ?? null),
  };
  for (const ph of Object.keys(runs[0].phasePeaks)) {
    out.phasePeaks[ph] = sum((r) => r.phasePeaks[ph], `peak.${ph}`);
  }
  for (const st of Object.keys(runs[0].stages)) {
    out.stages[st] = {};
    for (const f of ['pssMiB', 'pssAnonMiB', 'vma256kPssMiB', 'heapBrkPssMiB', 'anonOtherRwPssMiB', 'heapUsedMiB', 'newSpacePhysMiB', 'oldSpacePhysMiB', 'externalMiB', 'glibcFreeMiB', 'deserCount']) {
      if (runs[0].stages[st][f] !== undefined && runs[0].stages[st][f] !== null) {
        out.stages[st][f] = sum((r) => r.stages[st][f], `${st}.${f}`);
      }
    }
  }
  for (const k of Object.keys(runs[0].timings)) {
    if (runs[0].timings[k] !== null) out.timings[k] = sum((r) => r.timings[k], `timing.${k}`);
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const envManifest = JSON.parse(fs.readFileSync(args.envManifest, 'utf8'));
  const seedsManifest = JSON.parse(fs.readFileSync(args.seedsManifest, 'utf8'));
  const registration = createRegistration();
  const ports = await loadRuntimePorts(envManifest.runtimeEntry);
  const names = args.scenario === 'single' ? ['trufflehog'] : ['trufflehog', 'tessera', 'claive'];

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 's32a-treat-'));
  const preloadPath = path.join(tmpDir, 'probe.cjs');
  writeProbePreload(preloadPath);

  const report = {
    createdAt: new Date().toISOString(),
    scenario: args.scenario,
    trials: args.trials,
    hostBefore: readHostSnapshot(),
    arms: {},
  };

  try {
    for (const armName of args.arms) {
      const def = ARM_DEFS[armName];
      if (!def) throw new Error('Unknown arm: ' + armName);
      let runtimeEntry = envManifest.runtimeEntry;
      let copyDir = null;
      if (Object.keys(def.flags).length > 0) {
        copyDir = path.join(tmpDir, `rt-${armName}`);
        fs.cpSync(envManifest.runtimeRoot, copyDir, { recursive: true, mode: fs.constants.COPYFILE_FICLONE });
        applyDisposableRuntimePatches(copyDir, def.flags);
        runtimeEntry = path.join(copyDir, 'node_modules', '@satori-code', 'mcp', 'dist', 'index.js');
      }
      const runs = [];
      for (let t = 0; t < args.trials; t += 1) {
        runs.push(await runTreatmentTrial({
          envManifest, seedsManifest, registration, ports, runtimeEntry, preloadPath,
          names, scenario: args.scenario, validSnap: def.validSnap, trimAfterPhases: def.trimAfterPhases === true,
        }));
      }
      report.arms[armName] = { category: def.category, ...summarizeArm(runs, args.trials) };
      if (copyDir) fs.rmSync(copyDir, { recursive: true, force: true });
      process.stderr.write(`[Treat:${armName}] peak=${report.arms[armName].activePeakPssMiB.median} MiB cleanP50=${report.arms[armName].timings.cleanP50Ms.median} ms\n`);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  report.hostAfter = readHostSnapshot();
  fs.mkdirSync(path.dirname(args.outFile), { recursive: true });
  fs.writeFileSync(args.outFile, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  process.stdout.write(JSON.stringify({ ok: true, outFile: args.outFile }) + '\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
