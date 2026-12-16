# Satori retrieval, reliability and release plan

16 December 2026 · Matched quality reconfirmed at `852a7582` · Versions updated at `5b45bc9b` · Verify the final commit against its release receipt

**Release track.** Recover the live index (§1), freeze the matched quality and performance baseline (§2), repair snapshot shutdown (§3), and prove literal-first watcher continuity (§4). Reprofile before retaining further optimizations. Go directly to §6 for packed qualification. Keep H5 and the current ranking defaults.

**Post-release retrieval track.** The oracle audit, sealed corpus, ranking attribution, owner selection, manifest migration and model experiments in §5 have separate promotion decisions. They need not delay a qualified reliability release. Start with the [Astra handoff](satori-astra-handoff-2026-12-16.md).

The user workflow is discovery → inspect several relevant source ranges → identify the code responsible for the behavior. Judge progress at those MCP entry points. A fast inner search phase can coexist with a slow request, and a correct symbol can receive zero benchmark credit.

## Baseline and scope

| Evidence | What it establishes |
|---|---|
| HEAD `02b5cffa`, staged tree `58ea53a38854bf5cfade4fcac79ca0209d07b377` | 30 files, +3,626/−207, including both new search renderer files. No unstaged edits at qualification. This plan and its index entry are separate. |
| Sequential `pnpm run build`, `pnpm run check`, `pnpm run test:no-cache` | All exited 0 on that exact tree. CLI 572, MCP 1,890, core 1,359 + 53 passed. Total 3,874 passed, 6 skipped across 368 files. Existing lint warnings remained. Tree hash unchanged. |
| Live Satori lookup during review | The repository still returned `not_indexed` with reason `index_failed`. The Dec 14 operation reached 98% and exited 0 with descendants alive. Which helper survived remains unknown. |
| Earlier benchmark runs | Built local and installed runtimes, separate from qualification of the staged changes. Rebuild and record the actual runtime entry, tree and publication for every comparison. |

**Keep these verified repairs.** Worker shutdown waits for observed exit or rejects. Failed idle release blocks restart until exit, and the coordinator coalesces retries and respects a newer cancellation. The original never-exiting and delayed-exit probes passed. A previously rejected close promise remains rejected even if exit arrives later.

Single and batched reads share source acquisition. Narrower root bindings retain repository ignore rules. Preserve containment, publication checks, authorized unindexed plain reads and symbol-read requirements. A one-token 12×10 text request fell from 8,720 bytes to 80 bytes. Tiny JSON probes returned 107 bytes for both short and long missing names and 131 bytes for an existing file. The minimum envelope can exceed the nominal byte budget. Bounded metadata still varies.

Keep optional or relative paths for a single bound root, explicit absolute repository switching, JSON search defaults, compact text opt-in, batch reads, hook guidance and the 24,576-byte tools-list ceiling. Avoid duplicate source content in `structuredContent`. The previous registry and shared-runtime integration failures are resolved.

**Execution rules.** Work serially on this shared checkout, one heavy job at a time. Before each batch record HEAD, staged tree, relevant diffs, built runtime and input identities. Stop and reconcile drift before reusing results. Keep source changes outside the qualified baseline until it is recorded. This document authorizes no publication, index deletion, global migration or additional service.

**TDD route.** General Aegis TDD mode is off. Repository rules require deterministic failure tests before lifecycle repairs and differential tests plus witness mutation checks for optimizations. Use those explicit requirements. Documentation and measurement-only tasks use artifact validation. Keep fixtures, scoring and data splits frozen. Remove superseded paths once replacement behavior is proven. Retain correctness fallbacks whenever evidence is uncertain.

## 1. Preserve the baseline and recover the live workflow

- [x] Preserved the exact qualified tree in `e2de9a6d` (workers and recovery), `e81b5f94` (compact search and schema slimming), then `ffe63bd3` (authorized batch reads and the session hook advertising them). Search went first to free space under the tools-list limit. Split registry assertions by hunk. The middle source snapshot passed 68 focused tests. Verify with `git rev-parse ffe63bd3^{tree}`. Later documentation commits change the repository tree.
- [x] Identify the runtime serving the live session. Inspect index status and the current operation for the canonical repository root. Use the qualified runtime and normal maintenance path to recover the failed index. Respect backoff, cancellations, resource limits and active writers. Never erase leases or existing state to force a retry.
- [x] Verify a completed publication with a fresh session, quoted search, semantic search, symbol open and relative multi-range read against known source. Check for duplicate creates or surviving helpers. If still blocked, capture the operation ID, classification and descendant diagnostics. Distinguish a successful local build from the runtime actually serving MCP.

Recovery used one normal create through the qualified local MCP. Publication `2e2b9fbd-e918-4203-951c-c3cfdb0d5fbe` covered 1,639 files and 69,180 chunks. Installed MCP 0.19.1 and the local build have different provider code. Both served three quoted hits, semantic owner discovery and the expected symbol. The fresh local entry also returned three relative ranges matching disk. The installed entry lacks `targets[]` and was left unchanged.

Owners include `packages/core/src/embedding/potion-embedding{,-pool}.ts`, `language-analysis/process-service.ts` under core, and MCP's `index-maintenance-coordinator.ts`, `tracked-root-readiness.ts`, `provider-runtime.ts` and `mutation-worker-supervisor.ts`.

## 2. Freeze matched performance and quality before implementation

| Saved run | Hit@1 | Hit@5 | MRR@10 |
|---|---:|---:|---:|
| Gin and Flask prior baseline | 17/30 | 25/30 | 0.6733 |
| Gin and Flask at the reviewed build | 18/30 | 26/30 | 0.6883 |
| Tuning prior baseline | 34/45 | 42/45 | 0.8144 |
| Tuning at the reviewed build | 34/45 | 41/45 | 0.8193 |

The tuning runs used different Tessera revisions. The saved quality runs used full debug and did not sample RSS. An earlier Wave B candidate scored 0.6939 on Gin and Flask. Moving one query from rank 2 to 3 costs 0.00556 over 30 queries, enough to explain the observed gap. Reproduce the paired `f2` change and isolate skip vetoes before attributing the difference.

- [x] Freeze the baseline runtime, inputs, policy, scorer and measurements before implementation. Preserve the separate Tessera `df1ea55` result.
- [x] Record the final candidate identity, repeat both suites and verify all paired results and hashes against the frozen arm.

**Matched baseline.** HEAD `5209ae88` matches `ffe63bd3` outside documentation. Node 24.19.0, MCP 0.19.1, watcher enabled and Tessera `ff2c57f` were used. Private evidence is under `/tmp/satori-release-xIrR25p5/`. Check `baseline.sha256` before reuse. Historical scores above used different inputs.

| Frozen suite | Hit@1 | Hit@5 | MRR@10 | Strict @1 / @5 / MRR | Clean p50 / p95 in ms |
|---|---:|---:|---:|---|---|
| Validation | 18/30 | 26/30 | 0.688333 | 18 / 26 / 0.688333 | 67.8 / 100.3 (90 samples) |
| Tuning | 34/45 | 42/45 | 0.815556 | 34 / 40 / 0.805767 | 114.6 / 156.3 (135 samples) |

**Matched candidate.** Commit `21af284fec036016b9c1f50e2c01d69ad5fab1b8`, tree `17c723dbb1a209aa96fd2a1cb740f9cd43c8a85c`, includes implementation through `225e28f6`. Every ordinary and strict rank matched across all 75 cases. Neither gap widened. There were zero failed, stale or unknown-freshness reads, reranker failures, timeouts or remaining benchmark workers. Corpus revisions, policy, scorer, models and baseline checksums passed verification. See `candidate-quality.log`, `candidate/runtime.txt` and both `candidate/*/paired.json` files under the private evidence root.

| Suite | Candidate clean p50 / p95 in ms | Peak service KiB, baseline → candidate | Peak inference KiB, baseline → candidate | Candidate load, start → end |
|---|---:|---:|---:|---:|
| Validation, 90 samples | 66.9 / 108.2 | 1,027,396 → 1,029,548 | 681,684 → 680,204 | 1.83 → 3.08 |
| Tuning, 135 samples | 120.5 / 159.1 | 2,148,868 → 2,140,912 | 851,332 → 852,956 | 3.08 → 7.31 |

### Freeze inputs once before source changes

Use the [runner](../../evals/reranker-benchmark/run.mjs) on the same machine. The historical 0.18.1 comparison measures progress since that release. Require its actual package, model identities and corpus before claiming reproduction. The earlier latency audit compared installed 0.19.1 to a different local build. Neither comparison replaces the incremental gate against `ffe63bd3467044dad56f02e2818eea813490ad21` (MCP 0.19.1). Record the candidate commit, package version and built artifacts independently even when versions match.

Run from the clean repository root. Keep the same private evidence directory and both manifests across arms because the runner hashes raw manifest bytes. Save its printed path outside the checkout. Use a new directory for a new comparison. Git must support `clone --revision`. Only the isolated Tessera clone uses a different revision. Stop on any missing or dirty corpus instead of modifying a live checkout.

```bash
set -euo pipefail
run_root=$(mktemp -d)
export run_root
printf 'Evidence directory %s\n' "$run_root"
git clone --quiet --no-hardlinks --revision=ff2c57f2ccdf5edbea074a4222aef7eef86b6e9f \
  "$HOME/repo/tessera" "$run_root/tessera"
cp /tmp/eval-02b5cffa/cases-heldout-local.json "$run_root/validation.json"
node <<'NODE'
const fs = require('node:fs'), root = process.env.run_root
const cases = JSON.parse(fs.readFileSync('evals/reranker-benchmark/cases.json'))
cases.repos.find(r => r.name === 'tessera').path = root + '/tessera'
fs.writeFileSync(root + '/tuning.json', JSON.stringify(cases, null, 2) + '\n')
NODE
sha256sum "$run_root"/{validation,tuning}.json evals/reranker-benchmark/cases.json \
  evals/real-repo-quality/score.mjs > "$run_root/inputs.sha256"
```

### Run each arm separately

Build first. Run the next block once with `arm=baseline` before changing snapshot or watcher code. Repeat with `arm=candidate` on the clean candidate commit using the same exported `run_root`. Pin the known local model weights and compare all tokenizer, configuration and helper hashes. These digests identify current local files. Historical equality needs independent evidence. The helper path below targets Linux x64.

```bash
set -euo pipefail
: "${run_root:?restore the original evidence directory}"
export run_root
arm=baseline
out="$run_root/$arm"
mkdir "$out"
export SATORI_LATEON_PROFILE=lateon_offline_quality_projection_v7_d24
export SATORI_LATEON_ACTIVATION_POLICY=lateon_context_v7_d24_owner_default
potion="$HOME/.satori/models/potion/potion-code-16M-v2@e9d2a44ca6a05ac6685f3b23709ea57eb7352d5b"
lateon="$HOME/.satori/models/lateon/LateOn-Code-edge@07ef20f406c86badca122464808f4cac2f6e4b25"
helper=packages/mcp/assets/potion/linux-x64/satori-potion
test -x "$helper"
test -z "$(git status --porcelain --untracked-files=all)"
if [[ "$arm" == baseline ]]; then
  git diff --quiet ffe63bd3467044dad56f02e2818eea813490ad21 HEAD -- . ':(exclude)docs/**'
fi
sha256sum -c "$run_root/inputs.sha256"
printf '%s  %s\n' \
  75cf7a6c2171b230ad19b1e7d8e0b1aee86da5a02af8e7cacedd9921d227623c "$potion/model.safetensors" \
  ac5a92a685512b163c3c591438f518379309d2a98c4818a9c6e2986f789dc8ef "$lateon/model.onnx" | sha256sum -c -
find "$potion" "$lateon" "$helper" -type f -print0 | sort -z | xargs -0 sha256sum > "$out/models.sha256"
cmp "$run_root/baseline/models.sha256" "$out/models.sha256"
{
  git rev-parse HEAD HEAD^{tree}
  node --version
  node -p 'require("./packages/mcp/package.json").version'
  sha256sum packages/mcp/dist/index.js evals/reranker-benchmark/run.mjs
  find packages/{core,mcp}/dist -type f -print0 | sort -z | xargs -0 sha256sum | sha256sum
} > "$out/runtime.txt"
verify_corpora() {
  node <<'NODE'
const fs = require('node:fs'), {execFileSync} = require('node:child_process')
const expected = new Map(Object.entries({
  gin: '73726dc606796a025971fe451f0aa6f1b9b847f6',
  flask: '22d924701a6ae2e4cd01e9a15bbaf3946094af65',
  trufflehog: 'bcfcf73aaf4759d4dadc2783177c245a02792318',
  tessera: 'ff2c57f2ccdf5edbea074a4222aef7eef86b6e9f',
  claive: 'e9624014ce43cee787f044b4b33ec5112fab2c97'
}))
for (const [suite, size] of [['validation', 30], ['tuning', 45]]) {
  const {repos} = JSON.parse(fs.readFileSync(process.env.run_root + '/' + suite + '.json'))
  if (repos.flatMap(r => r.queries).length !== size) throw Error(suite)
  for (const {name, path} of repos) {
    const git = (...args) => execFileSync('git', args, {cwd:path, encoding:'utf8'}).trim()
    const head = git('rev-parse', 'HEAD')
    if (head !== expected.get(name) || git('status','--porcelain','--untracked-files=all'))
      throw Error('Dirty, unexpected or mismatched corpus ' + name + ' ' + head)
    expected.delete(name)
    console.log(name, head, path)
  }
}
if (expected.size) throw Error('Missing corpus')
NODE
}
verify_corpora | tee "$out/revisions.txt"
common=(--arms offline-lateon --freshness-mode production_watcher --runtime-mode local
        --potion-helper-path "$helper" --potion-model-path "$potion"
        --lateon-model-path "$lateon" --clean-timing-repeats 3)
for suite in validation tuning; do
  node evals/reranker-benchmark/run.mjs "${common[@]}" --cases "$run_root/$suite.json" \
    --state-root "$out/state-$suite" --out "$out/$suite"
  verify_corpora | cmp "$out/revisions.txt" -
done
```

Confirm both `results.json` files report the pinned profile and activation policy, matching corpus and configuration hashes, correct case counts, clean repository metadata and actual clean timing samples. Reject a run on mismatch. Keep the `df1ea55` run separate. Sample the whole process tree and inference host externally. Record startup, cold and clean p50/p95 with sample counts, load, and paired query changes. Capture the literal, script and batch baseline in §4 before any implementation edit.

## 3. Close the snapshot lifecycle gap before release

Before `9820f1de`, a settled strict failure could disappear before the next sync and disposal could finish during a pack. [Generation workflow](../../packages/core/src/generation/index-generation-workflow.ts) now owns per-root sets of writes. [Context disposal](../../packages/core/src/core/context.ts) and provider shutdown settle sibling cleanup before reporting failures.

- [x] Inject a controlled pending write and rejection. Cover rejection before and during the next sync, disposal while packing, overlapping drain attempts, multiple roots with one failure, and successful completion. Assert every task settles before shutdown returns or throws. Use barriers instead of sleeps.
- [x] Hold the snapshot writer behind a deterministic barrier. Reject an unrelated analyzer disposal while the pack is active. Assert that disposal remains unsettled until the barrier opens, all owned cleanup finishes and the failure reaches the caller. Cover a simultaneous strict pack failure. Simply adding a drain to fail-fast `Promise.all` still permits an early rejection. Check the analogous sibling failure in [provider shutdown](../../packages/mcp/src/server/provider-runtime.ts). Its navigation store drain does not cover the generation workflow map.
- [x] Trace [mutation-sync-worker.ts](../../packages/mcp/src/server/mutation-sync-worker.ts) through provider shutdown and context disposal. Prove `workerRuntime.complete(result)` cannot run before confirmed teardown and cannot signal success after a strict failure.
- [x] Keep task ownership in `IndexGenerationWorkflow`. Retain strict failures until observed, prevent a superseding pack from orphaning earlier work, and expose a shutdown drain that `Context.dispose()` delegates to. Preserve best-effort production diagnostics. Check the worker completion path reaches the drain.
- [x] Run focused lifecycle checks with and without `SATORI_STRICT_BACKGROUND=1`. Verify no unhandled rejection or retained completed-success entry. Measure first lookup after fresh creation, delta sync, delta with an active predecessor reader, and restart during deferred persistence.

Three isolated runs before and after `9820f1de` changed disposal from returning before the pack barrier to waiting in every run. First lookup medians after the change were 5.6 ms fresh, 4.3 ms after delta, 4.6 ms with a pinned predecessor, 20.2 ms after hard-link invalidation and 16.0 ms after simulated interruption. Sidecar results matched. The strict lifecycle subset passed. Two production-mode diagnostic tests also fail on the original tree when the whole snapshot file is forced into strict mode. Preserve their assertions.

- [x] Drain the same root before a full rebuild as well as an incremental sync. Verify blocked and failed writes. Make retirement of settled entries explicit in the drain.

`53030016` closes the full-rebuild gap. Both new tests failed before the fix. All 23 workflow and lifecycle checks passed in ordinary and strict modes.

H5 moved snapshot work to publication. Earlier implementation lookups reportedly fell from 3,135 to 157.5 ms cold and 38 to 17.9 ms warm. A later predecessor unlink can change hard-link ctime and invalidate a witness. Keep sidecar fallback and measure its cost. Never relax witness checks for latency.

## 4. Fix literal-first freshness before optimizing the literal engine

### What changed the diagnosis

Earlier measurements put warm literal search around 769 ms versus 60 ms for `rg`. The follow-up literal investigation reported 1,367 eligible files and roughly 1,003–1,328 ms end to end, yet only 45.8–46.4 ms inside `search.literal_occurrences`. After a semantic call warmed the embedding context, the reported warm literal range fell to 211–240 ms with watcher continuity. This shifts the first experiment away from native verification batching. Warming a second provider changes several variables, so isolate watcher coverage directly.

**Evidence correction.** The original `prof/warm.cpuprofile` came from a semantic query in `prof.mjs`. Use the separate `lit-prof/` capture for literal analysis. The report generator embeds `literalCoverageWarm` as a constant. Its 1,076,532 budgeted bytes cannot establish actual disk reads. Capture per-request coverage, selected paths and verified bytes separately. The local build changed after the original audit even though HEAD stayed fixed.

Independent component probes on the clone found 1,635 indexed paths before search scope selection. Intersecting identifier runs yielded two candidate files and three occurrences. Native verification of the other 1,633 paths took 18.2 ms, a JS path/stat loop 26.1 ms, and a full native scan 159–182 ms. The isolated ignore loop took 21–22 ms. These probes support deprioritizing native batching. They omit parts of the service request and cannot apportion its elapsed time. In particular, the recursive **freshness comparison** and the **literal content scan** are separate operations.

The local V8 profile corroborates directory scans. Its sampled stacks include about 216 ms in search-side ignore tests and 103 ms in synchronous Git work **across the four-call capture**. Descriptor matching accounted for about 288 ms during scans. These are CPU samples from that capture. Do not subtract them from a single watcher-ready request or assume the residual is Git.

### 4A. Observe the same root throughout the request

[Search routing](../../packages/mcp/src/tools/search_codebase.ts) uses `vector_only` for lexical requests and can use it for quoted preflight before embeddings are ready. [Provider startup](../../packages/mcp/src/server/provider-runtime.ts) now enables observation without scheduling background sync for a non-embedding tool context. [Search coordination](../../packages/mcp/src/core/search-request-coordinator.ts) checks watcher coverage and pending events before deciding on a full comparison. [SyncManager](../../packages/mcp/src/core/sync.ts) can delegate prepared observations later, after that decision.

- [x] Trace both observation points, watcher starts, whole-tree comparisons, exact-path checks, Git refreshes and provider initialization. Compare quoted-first, explicitly lexical, semantic-first then quoted, and disabled-watcher sessions on the same publication.
- [x] Preserve the metadata-only provider invariant. The shared lifecycle owns observation. Measure watcher startup time, idle RSS and descriptor counts with one and multiple roots, including repeat attach, provider handoff, detach and shutdown. Verify no duplicate watchers or retained resources.
- [x] Reuse a real root-scoped watcher where available. For literal-only startup, establish lightweight observation through the existing watcher lifecycle without scheduling embedding syncs or loading Potion or LateOn. Wiring only `preparedReadObservationSource` cannot supply an absent watcher or change the earlier scan decision. Avoid self-delegation through the active-context list. Keep one owner across provider handoff and disposal.
- [x] Prove clean continuity avoids repeated scans. Starting, pending, missed events, overflow, watcher loss, disabled mode and uncertain publication identity must retain conservative freshness behavior. Compare edits, replacement, deletion, rename, ignore changes and concurrent reads against forced comparison. Verify published results, drift handling and diagnostics. A genuine change to freshness provenance is expected.

Start with MCP `sync-read-freshness.test.ts`, `sync-watcher-lifecycle.test.ts`, `sync-source-observation.test.ts`, `shared-runtime.test.ts` and `search-literal-occurrences.differential.test.ts`. Stop if any stale source becomes visible or literal-only sessions initialize embedding services.

**Interim evidence.** On the same 1,367 eligible files, three cold and nine warm observations per route at `590e23dc` gave warm quoted medians of 821 → 174 ms and lexical medians of 666 → 52 ms. Traced full comparisons fell from five to one, including the separate debug call. No embedding service started. Two-root watcher counts stayed at 70 through promotion and reached zero on detach. Cold symbol open was 359 ms against 377 ms after restricting watcher startup to search.

Dropped notifications also exposed a stale semantic result immediately after deletion. `9061c546` checks checkout state across routes and refreshes the overlay during active sync. Forced comparison and missed-event replays agreed after deletion, restoration, editing and reversion. The 160 focused tests passed. Removing the 150 ms startup wait triggered a second whole-tree scan in the lexical control, so retain it.

- [x] Measure actual full comparisons and duplicate Git probes for dirty and non-Git roots. Preserve immediate visibility when notifications are dropped, coverage is lost or the publication changes.
- [x] Verify checkpoint restoration across reversed startup order, rollback after partial promotion, observation flags across stop and restart, the watcher policy argument and redundant manager construction.

**Follow-up evidence through `225e28f6`.** `1c1c0ddd` fixes the stop/restart flags and watcher policy type. `eac7b0a7` restores native checkpoints in either startup order, skips construction when the second role finds a manager and rolls back unrequested registrations on failure. A concurrent read retains its own watcher. The strict provider and worker run passed all 57 tests.

`0fee5ec4` limits live-path admission evidence to one read request. A second request sees a newly created file immediately and denies an unpublished path once it loses Git eligibility. All 42 read tests passed. `14a7db25` preserves full comparison paths when Git is unavailable and prevents a forced failure from reviving cached Git results. Previously a non-Git deletion still returned a lexical hit in all three runs.

The 151-file fixture used three sessions and two warm calls per route in each. The quoted and lexical medians below are in milliseconds. Load was higher on the candidate, so these controls establish the mechanism and do not replace the matched release measurements.

| Tree at indexing | Earlier quoted / lexical | Candidate quoted / lexical | Median load before / after |
|---|---|---|---|
| Clean Git | 37 / 24 | 40 / 26 | 1.20 / 2.89 |
| Dirty Git | 193 / 166 | 63 / 30 | 1.32 / 3.02 |
| No Git | 178 / 151 | 95 / 39 | 1.40 / 3.18 |

A single edit after clean indexing normally ended the exact comparison early. Repeated hashing dominated when dirty bytes already matched the publication or Git was unavailable. `ec88c7f9` reuses newly verified stats only after a complete match. In the non-Git trace, warm hashing fell from 151 files to one recently written file. Non-Git reads still enumerate the tree and refresh changed paths to detect missed events.

`225e28f6` obtains HEAD and paths in one pre-search Git call. The independent post-read revision observation remains necessary for edits during a read. Dirty publications require a whole-tree match before using exact paths, the same publication and commit, and all previously dirty paths still present in status. A revert can remove a path from status while leaving the indexed bytes stale. Each Git trace made 14 pre-search probes for 14 requests. Both Git traces made two whole-tree comparisons including the deletion retry. The non-Git trace made 14. All deletions were absent on both routes. The 92 focused tests passed, including revision and ignore checks. Removing the publication identity guard failed the new regression test.

### 4B. Reprofile after continuity works

The four-call CPU profiles in `serving/profile/` put most ignore work in watcher startup and scanning. Query normalization accounts for part of symbol supplementation. No additional cache, descriptor rewrite or native batching change has demonstrated a net win.

1. **Ignore matching.** [Search query support](../../packages/mcp/src/core/search-query-support.ts) checks a normalized path and, on a miss, its slash form. Cache only with a trustworthy root, ordered active patterns and publication or manifest identity. Prove invalidation on policy edits, negation, directory-only patterns, nested paths and publication swaps. A trailing slash can change matching semantics. Preserve both checks unless differential evidence proves equivalence. Bound retention and evict retired publications.
2. **Git and script overhead.** Time `getChangedFilesForCodebase`, identifier resolution, serialization, `search-file-symbol-supplement.ts` and CodeMode bridging separately on watcher-ready requests. Keep refresh when dirty or uncertain. Optimize only a measured repeat cost. Distinguish query-dependent normalization from immutable publication data.
3. **Cold scans.** If [descriptor matching](../../packages/core/src/semantic/descriptor.ts) remains material in [sync scanning](../../packages/core/src/sync/sync-scan.ts), precompute immutable exact and suffix match data in the registry. Preserve every language match, ordering, path normalization and configured extensions. Test against the existing matcher. Check duplicate auxiliary lookups before consolidating them. Suffix matching cost still depends on the representation.
4. Revisit `validateBudgetSafeElimination` only if a new profile identifies a significant cost there. Keep native and JS fallback parity.

### Measurement contract

Use `/tmp/eval-latency-audit/satori-clone` if still available. Record its revision, eligible count, runtime, policy, watcher state, OS load and publication. Use the literal `"Mutation worker exited while descendants were still live"` and include no-hit and frequent-hit controls. Run trace and freshness diagnostics separately from clean MCP timings. Compare equivalent scopes, paths and output with `rg` and `sed`.

The following local probes were prepared for the rebuilt runtime. Verify their entry path, preserve clone mtimes and use the same published state. Reject errors and wrong results before counting timings. For the literal probe, verify three occurrences across the supervisor and its test, treat call 1 as cold, use calls 2–4 for warm timing and exclude the final debug request. Repeat clean sessions three times. The individual read probe rotates files. Add a separate `targets[]` call for the same ranges before making any batch claim.

```bash
cd /tmp/eval-latency-audit
sha256sum /home/hamza/repo/satori/packages/mcp/dist/index.js
node literal_probe2.mjs local
node literal_probe2.mjs local --trace
node scenario_probe.mjs local run_script
node scenario_probe.mjs local read_file
rg -n --fixed-strings 'Mutation worker exited while descendants were still live' satori-clone
```

Record at least three comparable runs per condition before and after each isolated change, cold and warm medians, sample counts, p95 with adequate repeats, peak RSS, machine load, exact commands and result parity. Report the remaining largest costs. Measure batched `read_file` and `run_script` end to end. The earlier script result was 308 ms versus 55 ms for shell. Treat 60–110 ms warm literal as an aspiration. A verified scan reduction and clean results determine whether to proceed.

## 5. Post-release retrieval research

**Decision at `5b45bc9b`.** Complete §6 first. Then run local CPU Phase 0. Retain Potion-code-16M-v2, LateOn-Code-edge and the current defaults. The first deliverable is a reproducible explanation of where eligible owners are lost and which intervention recovers them. A measured decision to keep the incumbent is a successful outcome. No custom training, GPU spend, new serving runtime or index migration is part of Phase 0.

### Phase 0 findings on 16 December

**Keep Potion and LateOn.** The evaluation-only scorer and stage capture landed in `d920d257` and `4c0a029f`. Ordered control replay matched all 75 frozen and 40 sealed cases. Of the 75 frozen cases, 68 ran the provider, 64 windows contained a standard answer and 63 contained a strict answer. Five skips had forced experiment packets. Two configuration requests had no packets. Counting an answerable window as a provider invocation understates the latter by four.

On the 68 live windows LateOn FP32 won 40 first positions and Ettin-17M FP32 with the reranking query won 36. With policy replay on all 75 the paired outcomes were 46 both correct, six LateOn only, three Ettin only and 20 neither. The separate semantic-query comparison was 42/10/2/21. LateOn truncated none of 1,090 packets. Ettin truncated 155 at 512 tokens. Compact 512 reached 51/75 with four losses and three gains. Removing all truncation at 1,024 still yielded 49/75. A four-finalist cascade gained three and lost 15. No tested gate justified a second resident model or training.

**Retain ranking defaults.** Forcing aligned declaration skips hurt two first positions without recovering `g5`. Equal-rank blending alone dropped two net first positions. The declaration cue recovered `f12` at rank four. The grouping guard recovered the file for `th13` without finding its strict owner. The structural selector promoted `ts2`. Each first-position improvement was on tuning, widening the tuning–validation gap. Combined they reached 54/75 and 70/75 at five. The sealed control scored 17/40 at one (15 strict), 26/40 at five (25 strict) and 0.5131 MRR. No locked intervention improved it. The original grouping firing counter omitted grouping events, so use paired outcomes for promotion. Keep this corpus out of further tuning. Investigate window admission separately, accounting for skips and configuration routes before attributing losses to retrieval or inference.

**Indexing.** SQLGlot exposed a recursive Python field assignment. The first guard in `56617fa2` prevented the overflow but suppressed a competing origin through a parameter. `b7787efe` tracks the active assignment and permits other assignments to the same field. Both the pre-guard resolver and the corrected resolver report ambiguity in that case. The earlier resolver overflowed on the sibling fixture. SQLGlot indexed all 307 files and 11,170 chunks after the correction. Preserve the existing provider identity for prior successful releases. Discard experimental publications built with the intermediate guard when comparing results. No installed publication was migrated.

Evidence on the evaluation host lives under `/tmp/satori-phase0/` in `capture/`, `stage4/`, `sealed-eval-v2/locked-eval-output.txt`, `guard-tests.log` and `guard-index.log`. These files are transient. Preserve the original frozen labels and keep exploratory scores separate from live qualification.

### Matched evidence and limits

The ranking implementation is unchanged between `21af284f` and `5b45bc9b` (five commits). The intervening changes cover documentation, evaluation snapshot preparation and package versions. The scores below belong to the matched candidate, not a new HEAD run. Read `/tmp/satori-release-xIrR25p5/candidate/{tuning,validation}/results.json`, arm `offline-lateon`, field `qualityCases`. See §2 for identities and matched timing.

| Standard score | First | Ranks 2–5 | Ranks 6–10 | Outside ten | Hit@5 |
|---|---:|---:|---:|---:|---:|
| Tuning, Tessera `ff2c57f` | 34 | 8 | 0 | 3 | 42/45 |
| Validation, Gin and Flask | 18 | 8 | 0 | 4 | 26/30 |
| Combined | 52 | 16 | 0 | 7 | 68/75 |

A perfect selector limited to the disclosed top five could reach 68/75 on the standard oracle. This says nothing about Stage-1 recall or the attainable gain. The earlier 52/15/8 split and 67/75 ceiling belong to a different run. Do not pool revisions.

| Observed outcome among the 23 misses | Query IDs |
|---|---|
| No rerank, retrieval order (2) | `g5` #2, `ts14` #4 (no strict hit) |
| Rerank applied, ranks 2–5 (14) | `th7`, `th14`, `ts2`, `ts4`, `ts6`, `ts8`, `cl7`, `g1`, `g3`, `g6`, `g14`, `f2`, `f8`, `f14` |
| Rerank applied, outside ten (7) | `th13`, `th15`, `ts3`, `g4`, `g15`, `f1`, `f12` |

Final order authority was definition fusion for 15, reranker for six and retrieval for two. It identifies neither the damaging operation nor whether an accepted owner reached inference. The number of clean-packet neural failures is unknown. The older ten-case probe at `02b5cffa` includes `cl7` (provider fourth, final fifth). Its `ts8` ended third, whereas the matched run ended fourth. Treat every older transition below as a lead to reproduce.

### Phase 0A — Freeze before fixing

- [ ] Pin the actual source tree, built entry, publications, corpus revisions, queries, scorer, flags, model and tokenizer digests, projection, execution plan and cache state. Store hashes and replay inputs outside the checkout. Keep private source packets local. Verify existing checksums before reuse. If inputs have changed, establish a separately named matched control.
- [ ] Audit [the 45-query definitions](../../evals/reranker-benchmark/cases.json) separately. Both Tessera revisions define `mergeIncrement` in `packages/ssot/src/merge-kernel.ts` and `parseAiJsonText` in `packages/agent-runtime/src/model-json.ts`. The fixtures name importing files. Matched `ts3` returned `mergeIncrement` first. Matched `ts14` returned `cloud-compiler-provider.ts::postCompile` first. Resolve field updates versus increments and cost estimation versus parsing before attributing a defect. Keep frozen scores and report any adjudicated alternatives separately.
- [ ] Treat all 75 as regression data. Before tuning, seal independent unseen repositories with pinned revisions, intents, acceptable owners and scoring. Include diverse languages, mixed applications, opposite registration/execution intents, tests, configuration, scripts and schemas. Check React, Polars and FlatBuffers for prior exposure before assigning a role. Keep sealed labels and results out of development. Lock the selector and acceptance criteria before unsealing. Without a clean holdout, report diagnostic results only.

### Capture the missing decision

[Search reranking](../../packages/mcp/src/core/search-rerank-execution.ts) captures raw provider and fusion outputs. Record the actual blend order between them in evaluation diagnostics. The saved ten-case probe reconstructed it from ranks and selected spans. Match by stable candidate and owner identity and the [official scorer](../../evals/real-repo-quality/score.mjs). A containing span can represent a different owner.

- [ ] Track retrieval → candidate window → skip decision or raw provider → blend → definition fusion → final policy → grouping and disclosure for all 75. Preserve duplicate chunks and distinct-owner counts. Record first removal and recovery, including wins that would be lost by a change. Replay one stage at a time on identical inputs. A skip needs a forced-rerank counterfactual.
- [ ] Explain each of the 23 misses or mark it unresolved. Separate absent documents, window loss, ranking, grouping and scoring discrepancies. Use the ten traces as leads. `g4` appeared around rank 62 and missed the rerank window. `th7` entered first and LateOn returned fourth. `ts8` went from raw first to reconstructed second to final third. `f2` went from input third to raw sixth to final third.
- [ ] Keep global definition fusion and blend weights unchanged. Only `g6` worsened at fusion relative to the reconstructed blend among the ten audited cases. Several improved. Final order authority alone cannot identify the damaging step.

- [ ] Capture ordered Stage-1 pools before truncation, the actual provider slice, skip reason, scores, stable IDs, exact [v6 packets](../../packages/mcp/src/core/search-rerank-document.ts), and the text surviving each tokenizer's truncation. Hash packets individually. For skipped cases freeze a separate forced slice. Record standard and strict owner availability at 10, 24, the actual window and each finalist subset. Require unchanged replay to reproduce all 75 ranks and skip decisions before evaluating interventions. Keep instrumentation out of clean timings.
- [ ] Attribute each miss to the first demonstrated loss and record recoveries. Separate admission, retrieval, window, skip, projection or truncation, raw scoring, blend, fusion, role preference, grouping and oracle ambiguity. Count a neural error only after confirming the correct owner and distinguishing evidence were visible to the model. Mark residual uncertainty explicitly.

### Phase 0B — Isolate policy and structural effects

[Adaptive local LateOn](../../packages/mcp/src/core/search-adaptive-rerank-policy.ts) can skip, narrow to 14 or use the full v7 D24 budget. A veto prevents skipping. Since November, adaptive blending has changed from equal ranks to weighted reciprocal ranks (k = 10). Provider/slice weights are 0.75/0.25 at a finite top-two margin ≥0.20 and 0.62/0.38 otherwise. Nonadaptive blending retains equal ranks. [Execution](../../packages/mcp/src/core/search-rerank-execution.ts) defaults blending on for LateOn, then passes blended positions into eligible definition fusion. The [fusion rule](../../packages/mcp/src/core/search-definition-discovery.ts) still excludes Voyage rerank-3 and rerank-3-lite. [Role preference](../../packages/mcp/src/core/search-ranking-policy.ts) and subsequent owner ordering can move results again. Compare raw and policy results separately.

Replay a single change at a time against frozen inputs. Keep production behavior unchanged during diagnosis. Test whether `ts14` benefits from forced reranking independently of `g5`. For `g4`, compare the actual window with a wider one and measure cost. Never inject a labeled answer into a scored pool.



| Experiment | Smallest change and decision rule |
|---|---|
| `g5` skip | In [adaptive reranking](../../packages/mcp/src/core/search-adaptive-rerank-policy.ts), test a strictly stronger file-kind rival in positions 2–12 before accepting `attached_declaration_aligned`. The leading documentation chunk scored 3/7 versus 5/7 for the rival. Check same-declaration overlaps, banner comments, equal scores and window edges. Avoid identifier-specific rules and blanket threshold changes. Measure forced reranking first. Retain only if the expected owner improves without unexplained paired losses or latency regression. |
| Owner selection | Measure availability of call direction, containment, delegation, shared callback state and body evidence among existing top-five owners. Pair registration with invocation and API wrappers with transactional execution. Include `f2`, `f8`, `th7`, `ts2` and reversed intents. Keep current order when evidence is missing. Test one-hop expansion separately only where the correct owner is absent. |
| `g15` coverage | Gin observed 125 source files but indexed 124. `go.mod` was observed as an analyzer auxiliary. Prove searchable admission improves the actual query. Keep this policy experiment independent of ranking and obtain agreement on migration cost before deployment. |
| Conditional Ettin | Before integrating another runtime, compute the complementary oracle ceiling from both-win, LateOn-only, Ettin-only and both-lose counts on identical frozen candidates. Test whether a selector can predict unique wins without seeing labels. Compare LateOn alone, always-on top eight and a conditional 2–4 owner subset. Measure unique wins in each direction, both-loss cases, trigger predictability, cold and warm latency, trigger rate and total RSS. Keep the current model unless realizable gains survive sealed evaluation. Defer embedding changes until true recall loss warrants them. |

The identity-first v6 plain-text packet already budgets 3,200 UTF-8 bytes and includes available callers, callees and tests before source. Compare unchanged v6, a deterministic selector, and peer-relative evidence identifying verified edges among finalists. Measure truncation and lost source evidence. Detect contention separately from selecting the answer. A call edge alone cannot decide whether the query wants the wrapper or its callee.

- [ ] Evaluate compact relationship annotations independently in an offline rendering experiment. Show only verified edges with stable result references. Compare initial owner availability, correct direction and intent, unsupported claims, tokens and additional MCP calls to locate the owner. Do not infer delegation from a generic call or change public output in this experiment.

**Manifest compatibility.** [Index policy](../../packages/core/src/config/index-policy.ts) must keep synchronous and asynchronous admission aligned with delta inclusion and prepared-publication verification in the generation workflow. `go.mod` uses exact-name admission and `Cargo.toml` uses extension admission. In both sync and async paths, `isSemanticAuxiliaryFilename` rejects auxiliaries before either admission check. Apply any selective manifest decision consistently at that gate, preserving all other eligibility checks. A blanket auxiliary exception can expand other languages. First enumerate affected manifests. Preserve configured profiles, exclusions, size limits, lockfile behavior and analyzer inputs. Test fresh create, incremental sync and verification for both languages. A changed [policy identity](../../packages/core/src/policy/index-policy-runtime-service.ts) can require existing indexes to be rebuilt. Do not silently reuse incompatible publications or trigger a fleet-wide reindex for one query.

### Phase 0C — Measure the incremental value of Ettin

- [ ] Establish cost before adding inference. The [Node child process](../../packages/mcp/src/server/lateon-reranker-worker.ts) and [Rust worker](../../packages/mcp/native/runtime-transport/src/bin/lateon/rank.rs) cache 64 queries, 64 MiB of document vectors and 4,096 scores. Measure hits, evictions, restarts, packet churn, overlap and encoder time on repeated and distinct queries. Record [actual worker selection](../../packages/mcp/src/server/lateon-execution-plan.ts), including `SATORI_LATEON_NATIVE_WORKER` and `SATORI_LATEON_MODEL_PATH`. Compare Node and Rust LateOn serially under matched conditions. Revisit persistent Q8 only if measured misses warrant it. The [November experiment](offline-reranker-shootout-2026-11-27.md) measured 61.13 ms reopen p50, expensive eager encoding and only 4.16% candidate hits from graph prewarming.
- [ ] Verify local artifacts and dependencies before implementation. The [registry](../../evals/reranker-benchmark/models.json) pins experimental `ettin-reranker-17m-v1-avx2-full-head` (17,394,101 bytes, cap 512). [Qualification](../../evals/reranker-benchmark/qualify.mjs) checks head receipts. The [runner](../../evals/reranker-benchmark/run.mjs) lacks an Ettin arm. Neither LateOn worker implements joint pair logits. Build an evaluation-only scorer with verified pair tokenization, truncation, exact fused head and reference parity. Report unavailable artifacts or architectures explicitly. No production adapter is needed for this comparison.
- [ ] Compare both scorers on identical ordered packets for top 20, top eight and two to four distinct finalists. Define selection without labels and report short pools. Keep expanded windows separate from shipped 14/24 decisions. Also evaluate the actual cascade end to end, retaining incumbent answers on nontriggers. Include unchanged LateOn and structural-only controls. Distinguish raw ranking from replay under a common policy. Do not apply LateOn margins to Ettin logits. Fit any calibration only on development data. Per-query normalization alone does not establish calibrated confidence.
- [ ] Report paired both-win, LateOn-only, Ettin-only and both-lose counts per suite and subset, conditional on availability and across all queries. Include exact IDs, net flips, standard and strict metrics, trigger rate, unique wins captured and incumbent wins lost. Both losing can mean both misranked an available answer. Test margin, Stage-1 disagreement and structural contention independently and together. Compare the attainable label-free result with the oracle ceiling.
- [ ] Measure model-only and end-to-end cost separately. Follow §4B and §6, including triggered and untriggered p50/p95, idle and peak tree RSS, worker RSS, load and cleanup. Compare with the matched candidate's 66.9 ms validation and 120.5 ms tuning clean p50 under equivalent conditions. An absolute 700–800 ms ceiling alone would allow a major regression. November's 17M and 32M timings do not predict tiny-batch cost.

### Phase 0 decision and later research boundaries

Deliver a reproducible per-query ledger, matched controls, paired ablations, resource measurements and one recommendation per intervention. Keep raw data private and summarize evidence here. Require §6 and a sealed gain before promotion. Stop if the improvement disappears, evidence is missing or cost outweighs the gain. Separate changes to public disclosure, index admission and runtime dependencies require their own decisions.

1. **Policy first.** If losses concentrate in skip, window, postprocessing or insufficient packet evidence, propose the smallest repair at the demonstrated owner. Recheck all incumbent wins. If structural selection captures the gain, prefer it over a second resident model.
2. **Embedding only on proven recall loss.** The [historical shootout](offline-reranker-shootout-2026-11-27.md) tied Blink and Potion at 19/45 strict Stage-1 Hit@1. Potion admitted 44/45 strict owners and 43/45 inside 24 then. Remeasure on current inputs. If justified, compare independent offline projections over identical chunks, lexical and graph evidence using Recall@10/24, throughput, storage and RSS. Defer publication redesign and reindexing.
3. **Teacher ceiling only after a separate go decision.** Require residual clean-packet scoring errors, measured complementary wins and acceptable conditional serving cost. On disjoint answerable development groups compare candidate teachers (CoreB, Qwen3 rerankers or GTE ModernBERT) against both incumbents on the same contested subsets and only student-visible evidence. Require ≥10 percentage points of top-one improvement over each, report paired uncertainty and manually exclude leakage. Verify model terms, hardware, availability and spend before any external run. No uploads or Colab use are authorized by this plan.
4. **Distillation remains a hypothesis.** Only after the teacher gate and explicit approval, split licensed repositories before mining. Exclude TruffleHog, Tessera, Claive, Gin, Flask, React, Polars, FlatBuffers, all sealed repos, forks and duplicate snippets. Use real retrieved competitors, no injected positives, multi-positive labels and separate English replay. Audit language coverage and licensing before using generic negatives. Warm-start all Ettin-17M weights at 512 tokens, preserving CLS → bias-free dense → exact GELU → LayerNorm (1e-5) → scalar head. Test normalized teacher KL plus multi-positive NLL and frozen replay against simpler controls. Verify small-set overfit, FP32 export parity and dynamic U8U8 quantization including embeddings with a floating-point head. Require Node and Rust ORT verification on Linux x64 AVX2 and ARM64, then sealed comparisons against both controls and §6. Training volumes, cloud budgets and latency estimates remain unverified.

## 6. Release and promotion gates

Compare against the matched qualified baseline in §2. Use raw values before rounding. Missing evidence means the gate remains open.

| Gate | Required evidence |
|---|---|
| Correctness and freshness | Zero violations. Reject stale reads, unauthorized content, lost strict failures and work surviving shutdown. |
| Frozen quality | Hit@1 and MRR@10 each hold or improve on tuning and validation independently. For each metric the absolute tuning–validation gap must not widen. Score the same frozen 75 cases, including disputed answers. Report corrected scores separately. |
| Regression accounting | Identify every lost Hit@5 and strict-scoring result, with paired evidence and disposition. Hold promotion on any unaccounted loss. |
| Serving cost | No unexplained clean latency regression. Compare cold and warm p50/p95, whole-service peak and idle RSS, inference RSS, watcher startup and descriptors under matched conditions. Explain any resource increase and reject leaks. |
| New ranking mechanisms only | Require sealed evaluation and an independently demonstrated gain. Apply the same correctness and cost gates. Preserve existing defaults if evidence is insufficient. |

For the current release, skip §5 and qualify the reliability and watcher work. Keep only demonstrated follow-up wins from §4B. If a gate fails, isolate the responsible change, repair or exclude it, then rerun invalidated checks. Never change the frozen oracle to pass.

### Standalone inference at `852a7582`

The managed Linux engine already selected a single session. Standalone MCP, CLI, postflight and the Node socket host inherited a pool sized from free memory, replicating ONNX state. They now share the engine's selection policy. A local model on Linux x64 or arm64 uses one Rust session with up to four callers. An explicit `SATORI_LATEON_NATIVE_WORKER=0` selects one Node session. Explicit native requests still reach asset integrity checks. The change preserves injected plans and the direct adaptive planner. We exercised all four host constructors with unset, forced and disabled worker selection, rejected a corrupt executable in a temporary fixture and ran the real-model lifecycle suite on Linux x64.

**Measurement correction.** The v3 concurrent and sequential clean requests disagreed in all three runs. The v4 trace captured `sync_in_progress` and `SOURCE_CHANGES_PENDING` on all three concurrent queries in every run and none on their sequential comparisons. Those runs mixed freshness states. The v5 harness left the watcher on, waited 8.5 seconds after explicit sync and checked readiness again. It rejects overlapping sync, surviving children, missing worker attribution, burst differences and digest drift. This establishes parity under settled conditions only. An immediate post-search sample precedes idle eviction.

Three fresh sessions per arm used TruffleHog `bcfcf73a`, 25 ms process-tree sampling, receipt PIDs, 15 queries and a separate debug pass. All nine reproduced the 234 provider scores and ordered debug results. All concurrent clean results matched sequential clean results. No sampled child survived shutdown. Numbers are medians of per-session observations. Warm p95 is the largest of eleven novel requests per session.

| Standalone arm | Peak tree PSS / RSS MiB | Peak worker RSS MiB | Cold ms | Warm p50 / p95 ms | Three-query burst ms | Median starting load |
|---|---:|---:|---:|---:|---:|---:|
| Before, Node 3 sessions | 975.2 / 1070.5 | 648.9 | 1109.7 | 384.2 / 581.8 | 999.5 | 4.84 |
| Rust, shared session | 643.8 / 670.6 | 233.5 | 918.7 | 384.3 / 557.2 | 1170.7 | 3.94 |
| Node, single session | 632.6 / 712.0 | 297.7 | 1032.4 | 432.9 / 680.6 | 1474.7 | 4.28 |

The default saved 399.9 MiB peak tree RSS at the cost of 171.2 ms on the three-query burst. Both workers exited after 120.1 seconds idle in their last run. Tree RSS then measured 247.7 MiB on Rust and 242.3 MiB on Node. Run `node /tmp/satori-phase0/bench-v5.mjs before5 unset 3` against the original build and use `rust5 unset 3 --verify-idle-eviction` and `node5 0 3 --verify-idle-eviction` against the candidate. Preserve the original receipts before rerunning.

**Fresh matched check.** The §2 harness ran at `852a7582` against all five pinned checkouts with the watcher enabled. No standard or strict rank changed on any of the 75 queries. Tuning retained 34/45 at one, 42/45 at five and MRR 0.815556. Validation retained 18/30, 26/30 and 0.688333. Neither gap changed. No stale or unknown freshness reads, reranker failures, timeouts or remaining sampled processes were recorded.

The smaller session count trades document parallelism for memory. Across three clean timing passes tuning p50/p95 rose from 114.6/156.3 to 131.4/180.4 ms. Validation fell from 67.8/100.3 to 58.9/93.0 ms. Peak LateOn RSS fell from 790 to 240 MiB on tuning and 633 to 248 MiB on validation. Including indexing, peak whole-tree RSS was roughly flat on tuning (2,099 to 2,108 MiB) and fell on validation (1,003 to 942 MiB). Use both worker executable names when aggregating the saved PID observations. The original observer summary counts Node alone.

Use `/tmp/satori-release-xIrR25p5/single-852a7582/` for original observations and `/tmp/satori-phase0/final/paired-both.log` for the paired comparison. The previous release receipt predates the adapter, navigation, compact tools, capture and Python changes. Require a separate final SHA and packed receipt even when matched ranks agree.

**Historical checkpoint at `5b45bc9b`.** Core 0.19.0, MCP 0.20.0 and CLI 0.16.2 supersede the versions in the failed registry comparison. Verify a matching post-bump receipt or run `pnpm run release:check` serially before §5. Record the actual commit, versions, exit status, registry graph and packed results. A bump alone does not establish qualification. Do not change versions again, publish, push or replace the installed runtime.

**Historical checkpoint at `0cade6e1`.** The installed 0.19.1 runtime remained unchanged. Registry version conflicts blocked qualification.

- [x] Serial build, repository checks and uncached workspace suite passed. The suite took 8m 21s with 3,906 passes and six skips. The 90-second worker budget that failed on `590e23dc` passed unchanged. See `qualified-build-check.log` and `qualified-test.log`.
- [x] With `SATORI_STRICT_BACKGROUND=1`, 23 lifecycle and generation tests, four selected snapshot tests and 57 provider and worker tests passed. Forcing strict mode across the entire snapshot file also changes two production-mode diagnostic expectations on the original build. See `strict-*-final.log` and `original-strict.log`.
- [x] Matched quality and paired regression accounting passed (§2). Replaying dropped events on lexical, quoted and semantic routes agreed with forced comparison for deletion, restore, edit and revert. Three two-root trials retained 70 watches across promotion and zero on detach. See `qualified/replay.log` and `qualified/watch-*.json`.
- [x] Reproduce the semantic serving discrepancy, measure checkout costs and verify fresh packed symbol, literal and batched reads.
- [ ] Pass the registry graph at the end of `pnpm run release:check`. No version change, push, publication or installed runtime replacement is authorized.

**First candidate serving run.** The clone stayed at `02b5cffa` on publication `24e645d2-f1af-4b91-86c9-c84fe522200e`. Each route had three fresh sessions and nine warm requests. The separate five-call traces showed one whole-tree comparison for quoted and lexical search, five with watchers disabled and no embedding initialization for literal-only sessions. These are descriptive medians. Higher load coincided with slower cold calls and does not establish their cause.

| Route | Cold ms, baseline → candidate | Warm ms, baseline → candidate | Peak / idle MiB, candidate | Median load, baseline → candidate |
|---|---:|---:|---:|---:|
| Quoted | 1,590 → 1,765 | 821 → 184 | 332 / 331 | 2.62 → 5.32 |
| Lexical | 1,335 → 1,492 | 666 → 53 | 323 / 321 | 2.57 → 4.98 |
| Watcher disabled | 1,450 → 1,462 | 685 → 683 | 411 / 405 | 2.83 → 4.66 |
| Semantic | 2,556 → 3,018 | 176 → 211 | 1,147 / 1,140 | 2.42 → 5.83 |
| Symbol open | 377 → 470 | 34 → 43 | 252 / 244 | 2.62 → 7.78 |
| Single read | 67 → 80 | 18 → 20 | 148 / 146 | 2.87 → 7.51 |
| Batch | 95 → 79 | 27 → 25 | 147 / 147 | 2.77 → 6.91 |
| Script | 3,045 → 3,410 | 314 → 382 | 1,114 / 1,105 | 2.77 → 6.91 |

**Original failed control.** The unchanged `perf-summary.mjs qualified` comparison failed. In `qualified/clean/semantic-1.json`, the cold call took 12.1 seconds and all four calls put `search-adaptive-rerank-policy.ts:404` first instead of `config.ts:383`. Both other sessions matched. This query is separate from the frozen 75. Keep the original failure and compare the diagnostic repeat in `recheck/` and `recheck.err` against the same baseline. A passing repeat alone cannot explain the discrepancy.
**Diagnostic repeat.** The unchanged comparison passed on all 33 fresh sessions in `recheck/` with stderr retained. All 12 semantic calls matched the baseline first result. Cold / warm medians in ms were 2,665 / 216 semantic, 1,575 / 179 quoted, 1,404 / 50 lexical, 385 / 30 symbol open, 68 / 19 single read, 79 / 25 batch and 2,982 / 355 script. No sampled descendants survived. The original failing session lacks stderr. Its process sample includes a mutation sync worker during the first call. Both runs are retained.

**Sync replay.** In `resume-overlap.log` and `resume-overlap/schedule.jsonl`, admission during a real sync reproduced the eight outlier ranks and 8,131-byte response. Telemetry recorded `served_previous_generation`, 80 candidates and zero reranker calls. After sync the same publication returned the baseline order with reranking. Baseline `5209ae88` already disables reranking on this path. This explains how the observed order arises. The original session lacks telemetry, so its exact timing remains unconfirmed.

**Serving costs and freshness.** The packed repeat ran three semantic and three script sessions. Across nine warm calls per route, Git Trace2 recorded two status calls per semantic request (19 ms median combined Git time) and three per script (29 ms). The checkout check before search and revision check after reading protect against dropped events and mid-read changes. Warm medians were 198 and 348 ms, against 176 and 314 ms at baseline. See `packed-cost/clean/`, `packed-git.jsonl` and `recheck/perf-summary.json` for raw timings, p50/p95 and memory. The fault replay injected loss before admission. Overflow and ENOSPC forced comparison and reported index snapshot provenance. Missing, corrupt and failed checkpoint probes reported unverified freshness. Quoted and lexical missed-event results matched forced comparison through concurrent edits, replacement, rename, ignore changes and deletion. See `fault-before.log`, `resume-lexMiss/` and `resume-quotedMiss/`.

**Release run.** The first run failed seven seed tests because reads no longer build snapshots. Commit `0cade6e1` updated evaluation preparation and test setup to write verified snapshots explicitly. All seven passed. The rerun passed the clean build, workspace and script suites, docs, manifest and both packed smokes. The final registry graph exited 1 because Core 0.18.1 and MCP 0.19.1 differ from their published artifacts. See `release-resume.log`. The subsequent bump is recorded above.

**Isolated packed runtime.** A fresh pack of the same commit matched all tarball hashes in its manifest and all 172 Core and 187 MCP JavaScript files against the clean build. Symbol opens matched the pinned source. On a new fixture, cold, warm and immediately edited literal results and two-target reads matched disk. The probe checked the search warning object's code after correcting its original string assumption. No sampled children survived. See `local-pack.log`, `resume-packed/clean/` and `resume-packed-envelope/`.

- [ ] Reuse the qualified baseline only while its inputs match. After source changes, run affected checks and qualify the final combined candidate serially with `pnpm run build`, `pnpm run check`, `pnpm run test:no-cache`, strict snapshot checks and `pnpm run release:check`. Verify the packed runtime opens the expected source and preserves fresh literal and batched reads from a fresh session. Confirm a clean intended diff and no unfinished workers.
- [x] Require verified live reads, preserved ignore and freshness behavior, snapshot drains, matched quality evidence and clean latency plus memory measurements. Report unresolved regressions. A broader manifest migration or new neural model can remain outside this release.
- [ ] Record the installed runtime and test its actual MCP entry after any local update. Keep pushing, version changes and publication separate from qualification.

**Benchmark correction.** The original symbol-open harness passed a directory. All 24 samples returned errors. Discard the 1–2 ms warm claim. The rerun used the source file and validated response status, kind, symbol name, file, identity, span and source presence for `decideAdaptiveTier0Skip`. Three cold and nine warm observations per runtime yielded installed medians of 4,864/40 ms and local medians of 386/35 ms. Sampled peaks were 470/252 MB. Installed cold includes publication loading. Other earlier local medians were 2,558 ms cold semantic, 202 ms warm semantic and 18 ms single read. None certifies a newly built candidate.

**Local evidence is transient.** Under `/tmp/eval-latency-audit/`, retain `report.json`, `part1.json` (invalid symbol rows), `part1-open-symbol-rerun.json`, `part1.mjs`, `lit-prof/*.cpuprofile`, `part2-audit.json`, `stage_dump.mjs` and `stage-dump.json`. Saved quality runs are `/tmp/eval-02b5cffa/out-{heldout,tuning}/results.json`. If artifacts disappear, use the recorded methods and label new results separately. Do not reconstruct missing samples from summary statistics.
