# Batch 4 — Implementation plan

Updated 14 December 2026 · **B1–B3, A1, A3 and A4 implemented.** C graph scan reduction can proceed independently. D still needs integrated qualification with a rebuilt index.

**Goal.** Get the correct implementation, decisive source and requested relationships to an agent sooner. Count a task as complete only when the answer or edit is correct. A shorter failed investigation is still a failure.

**Architecture.** Core owns retrieval evidence. MCP query planning owns routing. The existing ranking policy selects work for local LateOn. The composer spends the response budget after ranking is frozen. Navigation owns relationship authority and observational coverage. Keep the coordinator limited to passing inputs and results. No new service, dependency, storage format or parallel ranking engine.

**Tech stack.** TypeScript Core and MCP, Native retrieval, local Potion and the current Rust LateOn worker, pnpm and Node tests. Keep the configured Node fallback and Voyage paths working. This plan does not change worker defaults.

**Baseline and authority.** Use the [Batch 4 decisions](batch-4-code-intelligence-2026-12-13.md) and repository verification rules. Planning checkout `59eb6785`. Before each slice record current HEAD, local edits and relevant served build identities. Reproduce only the affected case if the owner or behavior has changed. Preserve unrelated work. Experimental patches describe behavior and include compiled or disposable code. Port the necessary logic into the owners below.

**Compatibility boundary.** Preserve authorization, workspace and path scope, publication and fingerprint checks, current-source validation, dirty overlays, deterministic ties, cursors, cancellation and lease cleanup. Keep observations distinct from proven edges. No new public parameter. A new response shape, reduced coverage or incompatible index requires a separate decision before that part proceeds.

**TDD route.** Off, skipped per local Aegis configuration. Repository rules still require deterministic failure-path tests before repairs, equivalence checks for unchanged paths and mutation checks for a new fast path or cache. Reuse existing assertions. Add only missing regression cases.

**Verification.** Execute serially, one heavy job at a time. Each slice has its own acceptance and rollback below. Keep the accepted slices when another fails. Use the [focused commands](#focused-commands) and finish with D once. Report unverified conditions separately. Do not launch another research cycle.

## Evidence to reuse

| Local archive | Use |
|---|---|
| `~/.satori/experiments/batch-4-1b-3/` | `REPORT.md`, `patches/`, `results/benchmark-primary.json`, raw trajectories, replay verification and Step 3 profiles. The isolated reference is `8cf13ef1`, publication `fa66d13b-b69f-4da1-9fa8-2eac851082ad`. |
| `~/Downloads/satori-b412/` | Earlier ordering, inference and visible response counterexamples, especially `diagnosis.jsonl` for `g6`. |
| `~/Downloads/satori-b413/` | `v3_final.patch`, frozen hashes, `survival-ledger.json`, `matched_v3_105.jsonl`, `matched_v3_ev.jsonl` and `unseen_v3_val.jsonl`. |
| `~/Downloads/satori-b415/` | `FROZEN_V4.sha256`, `UNSEEN_B415_TRUTH.sha256`, `v4_runtime.patch`, `v4_docidx.patch`, `matched_v4_141.jsonl`, `unseen_v4_val.jsonl`, `matched_v4_ev.jsonl` and `indexes-v4.jsonl`. Use the final arms for comparison. |

The archives are outside Git. Verify the baseline, query set and actual loaded modules before comparing numbers. Never apply prototype patches to the live checkout or let an archived runner silently serve its old build. Keep scoring keys out of clients and runtime decisions.

## Completed local implementation

The B1–B3 and A1 report records a passing MCP build and `pnpm run check`, 282/282 MCP tests across 24 files and 26/26 scorer tests. Two clients exercised the workspace build with shared serving enabled and disposable state. No paired performance run or full workspace test suite was reported. Keep the current B1–B3/A1 behavior in the A3 control. Preserve a reproducible B2-only comparison for D.

## B1 — Complete source for exact hits

- [x] Reproduce the extra read for `buildRerankInput` and the split body of `runExactRegistryFastPath`. Record which of exact hydration and grouped excerpts produced the visible source. (Both delivered via `hydratedExactSource` in `search-exact-registry-hit.ts`, truncated at 200 lines.)
- [x] In [search-exact-registry-hit.ts](../../packages/mcp/src/core/search-exact-registry-hit.ts), extend `buildHydratedExactSource` only for a unique, authorized, hash-matched definition with a validated span. Require **both** ≤600 lines and ≤24,576 UTF-8 bytes. Reuse the verified bytes. Avoid a second disk read.
- [x] In `attachHydratedExactSource`, measure the entire serialized response including escaping, debug and action. On overflow, retry the existing 200-line / 12,288-byte partial path, then the original unhydrated response. Compute completion, returned span and the next read from what actually fits. Preserve the frozen result set, cursors, unrelated actions and locators.
- [x] Keep [ordinary excerpts](../../packages/mcp/src/core/search-evidence-composer.ts) at 60 lines / 4,096 bytes. If an exact route reaches only the excerpt path, apply the same eligibility there using verified exact identity. Do not expand general semantic hits. No graph work in B1.

**Status (verified locally on base `59eb6785`).** Focused unit tests (`search-exact-registry-hit.test.ts`, `search-exact-hydration.test.ts`, `search-evidence-composer.test.ts`) cover 599/600/601 lines, 24,575/24,576/24,577 multibyte UTF-8 bytes, JSON escaping overflow fallback to 200-line/12 KiB partial with gap-free continuation, ambiguous symbols, dirty files, stale publications, and full debug. Live shared-runtime MCP verification confirmed 1-call complete source for 238-line `buildRerankInput` and 474-line `runExactRegistryFastPath` and gap-free line-201 continuation for 650-line `executeSearchAttempt`. Full 12-task paired benchmark replay against pinned `8cf13ef1` remains for D.

## B2 — Bind the graph action to the requested symbol

- [x] Trace `callers of X` and `what does X call` through [runExactRegistryFastPath](../../packages/mcp/src/core/search-exact-fast-path.ts). The reference path has a resolved target before replacing the first result with a peer. Carry that validated identity and direction through [the request coordinator](../../packages/mcp/src/core/search-request-coordinator.ts) to [attachSearchEvidence](../../packages/mcp/src/core/search-evidence-composer.ts).
- [x] Build the graph action from the requested symbol. Set `resultIndex` only if the target is actually present at that index. Keep the top excerpt bound to its own result. Do not reorder peers, manufacture a target from ambiguous text or replace a needed source continuation.

**Status (verified locally).** Unit tests (`search-evidence-composer.test.ts`, `search-exact-hydration.test.ts`) and live shared-runtime MCP execution verified `recommendedNextAction: call_graph` executes cleanly against the requested off-page target symbol (`src/projection.ts`, `direction: "callers"`, `resultIndex` omitted) while keeping `results[0].sourceExcerpt` bound to the top peer and failing closed on dirty targets, missing navigation, invalid authority, and ambiguous names.

## B3 — Compact evidence on explicit relationship routes

- [x] Use [query intent and direction](../../packages/mcp/src/core/search-query-planning.ts) and the validated reference target. Reuse a single authorized one-hop lookup for peers and evidence where it can reproduce the existing peer set. Reuse [graph evidence projection](../../packages/mcp/src/core/call-graph-evidence-projection.ts) and [relationship semantics](../../packages/mcp/src/core/relationship-backed-call-graph.ts). Preserve the full path for cases the subset cannot resolve, including dynamic or suppressed edges and separate test relationships.
- [x] Validate target, peers and sites against current source and prepared authority. Preserve scope, direction, confidence, same-file edges and stable ordering. Omit stale claims. Keep `call_graph` for missing, dirty, clipped or high-fanout evidence. Never present an unverified site as a call or a bounded subset as exhaustive.
- [x] Check [the grouped contract](../../packages/mcp/src/core/search-types.ts), [response construction](../../packages/mcp/src/core/search-response-envelopes.ts) and [tool consumers](../../packages/mcp/src/tools/search_codebase.ts) before selecting a representation. Prefer an existing supported form carrying the target, peer, relationship and site. (Implemented in [search-relationship-evidence.ts](../../packages/mcp/src/core/search-relationship-evidence.ts) reusing existing `CallGraphNodeResult[]` `nodes`, `CallGraphEdgeResult[]` `edges`, optional `CallGraphTestReferenceResult[]` `testReferences`, and bounded `hints.relationshipCoverage` with `exhaustive: false`—no new public `.related` schema required.)
- [x] Fit the optional attachment after source, locators and continuation. Omit it first on overflow. Bare names and source-only requests must have zero extra lookup and zero additional bytes versus B1. No hidden intent, full graph on bare hits or client-specific server limit.

**Status (verified locally).** Unit tests (`search-relationship-evidence.test.ts`) and live shared-runtime MCP verification confirmed 1-call verified caller/callee evidence (scored `sufficient: true` at Call 1 by unchanged `ergonomics-scorer.mjs`), zero lookups/bytes on bare symbol queries, path-scope filtering, Python low-confidence and corrupt-shard fallback, tight-budget omission preserving B2 `call_graph`, and zero stale leaks on mutated callers or target. Full 12-task paired benchmark replay on `8cf13ef1` with high-fanout telemetry remains for D.

## A1 — Fix acronym misrouting independently

- [x] In [search-query-planning.ts](../../packages/mcp/src/core/search-query-planning.ts), reproduce `serde3` with “Where is a JSON value moved out and replaced with null”. Confirm `exactIdentifierTarget` selects `JSON` and the registry shortcut returns a macro before ordinary retrieval.
- [x] Narrow implicit target extraction in prose. Capitalization alone cannot prove an identifier. Reuse the existing token and intent rules, preserving qualified names, camel case, snake case, explicit references, bare exact names, operators and quoted literals. Avoid a list of acronyms or a second parser in the fast path.

**Status (verified locally).** Unit tests (`search-query-planning.test.ts`, `search-exact-hydration.test.ts`) and live shared-runtime MCP verification confirmed `"Where is a JSON value moved out and replaced with null"` bypasses the exact registry fast path and retrieves `src/value.rs` even when a colliding `JSON` macro exists, while bare `"JSON"`, `"callers of JSON"`, `"JSON.parse"`, `"Value::take"`, camelCase, snake_case, quoted literals, and `path:` operator queries remain intact.

## A2 — Select one ranking policy

- [x] **Selection closed.** Use v3’s stricter competitor checks with three LateOn budgets, dense reservation and margin-aware blending. Include v4’s multiline signature handling, coverage-gated enclosing-owner promotion and parallel metadata prefetch in A3. Keep documentation enrichment in A4. A3 and A4 were qualified separately.
- [x] **Research closed.** The [frozen comparisons](batch-4-code-intelligence-2026-12-13.md#41a5--final-adaptive-v4-results) favor v4 on diagnostic first places but expose losses on the 36 new questions. The A3 checkpoint below records the selected combination. All 177 questions are now diagnostic. Use one production policy with no runtime variant selector.
- [x] **Excluded.** Do not port v4’s looser skip rules, executable-first admission, a 36-document tier, a second inference pass or an extra LateOn documentation line. Defer the untested compound-symbol/action-verb heuristic. A1 already owns acronym routing.

## A3 — Port the selected policy in small changes

Keep each change independently removable. The large execution and coordinator modules already have multiple responsibilities. Put decisions in the existing policy modules and pass narrow typed evidence through execution. No duplicate pipeline, permanent experiment switches or changes to `Context`.

1. [x] **Admission.** Preserved deterministic 1-based pre-fusion dense rank via `annotateAndPreserveTopDenseCandidates` in [vector-candidate-fusion.ts](../../packages/core/src/core/vector-candidate-fusion.ts) and [semantic-search-service.ts](../../packages/core/src/core/semantic-search-service.ts) (reinserting buried top-6 dense hits at a bounded floor score, internal `denseTopRank` excluded from public raw/grouped outputs), merged best `denseTopRank` in [search-candidate-fusion.ts](../../packages/mcp/src/core/search-candidate-fusion.ts), and protected top-4 distinct pure-dense families via `selectDenseReservedCandidates` in [search-rerank-policy.ts](../../packages/mcp/src/core/search-rerank-policy.ts).
2. [x] **Work selection.** Implemented cohesive local-LateOn policy owner [search-adaptive-rerank-policy.ts](../../packages/mcp/src/core/search-adaptive-rerank-policy.ts) wired into [search-rerank-execution.ts](../../packages/mcp/src/core/search-rerank-execution.ts): strict Tier-0 competitor vetoes (top-12 higher-ratio rival, top-6 cross-file tie, top-8 native file disagreement across both pools), Tier-1 narrow 14-document budget on strong runtime top-3, and Tier-2 full budget (24 default, respecting tighter provider caps). Preserved non-LateOn providers and explicit settings.
3. [x] **Owner selection.** Added multiline bodyless signature demotion (`isBodylessSignatureCandidate`, `demoteBodylessSignatureCandidates`) and coverage-gated same-file enclosing-owner promotion (`promoteCoveringEnclosingOwner`) in [search-ranking-policy.ts](../../packages/mcp/src/core/search-ranking-policy.ts), preserving declaration queries and short executable bodies.
4. [x] **Metadata.** Deferred `symbol_metadata_bm25` and `file_symbols` enrichment past Tier-0 skip in [search-execution.ts](../../packages/mcp/src/core/search-execution.ts) with settled parallel `symbol_metadata_bm25` prefetch via `Promise.allSettled` on likely non-skip expanded queries (preventing unhandled rejections or dangling work on skip/abort/error).
5. [x] **Blending.** Added `blendValidatedRerankItems` in [search-adaptive-rerank-policy.ts](../../packages/mcp/src/core/search-adaptive-rerank-policy.ts) (`0.70/(10 + providerRank) + 0.30/(10 + sliceRank)` when local LateOn blending is enabled and top-two finite provider scores differ by `>= 0.25`; equal-rank blend otherwise, providerRank tie-break).
6. [x] **Initialization, conditional.** Retained existing warm-up timing in [search-request-coordinator.ts](../../packages/mcp/src/core/search-request-coordinator.ts) because 3-round paired measurements showed cold search latency improved in 9/9 sessions (`1,299.4 → 753.2 ms`, `-550.2 ms` median delta) and peak PSS dropped (`963.7 → 917.0 MiB`) without sacrificing warm-up overlap.

**Pre-review measurements on base `59eb6785`.** Isolated serving covered 177 diagnostic queries (**103 Strict@1, 143 strict visible, 0.6607 strict MRR, 138 calls, 2,432 docs**; 141 set: `79` Strict@1 / `0.6332` MRR / `115` calls / `2,106` docs; 36 newest set: `24` Strict@1 / `34` visible / `0.7685` MRR / `23` calls / `326` docs; 13 Strict@1 gains and one loss (`lin11` `1→2`) vs production, net +12, `+1` (`ts6` `6→1`) and `0` losses vs frozen v3), 3 alternating paired rounds on the 36-query set (`15.3 → 9.6 s` median session time, `-550.2 ms` paired cold delta, `-98.1 ms` paired warm-novel delta), and real shared-runtime verification (`satori-runtime-broker` + single `satori-lateon` worker) passing `4/4` Satori evidence tasks, concurrent two-client search, cancellation, and two-root isolation. Also fixed the A1→A3 prose target integration defect (`<= 3` non-frame tokens in `search-query-planning.ts`) so `ais6` (rank 1) and `ais11` (rank 3) are preserved while `serde3` reaches mixed retrieval (`Value::take` rank 4).

**Review fixes.** The public Core result stays within `topK`. Only eligible local LateOn searches request separate dense reserves. Preserve non-adaptive ordering and pinned declarations. Keep test-qualified reference targets, distinguish scoped ownership from exact registry lookups and retain `call_graph` when the caller cap omits tests. The preceding benchmark and shared-serving checks apply to the build before these corrections.

## A4 — Enrich dense and lexical indexing separately

[A4 results](batch-4-code-intelligence-2026-12-13.md#a4--production-indexing-qualification-14-december-2026) compare reviewed A3 at `164e734c` with A4 on separate compatible publications and identical queries. Retain A4 for the net gain in exact symbol retrieval. During D, track standard visibility losses, the readiness miss and the delay between an edit and dirty-file detection. Both runtime versions showed the last two issues.

1. [x] **Associate documentation at indexing time.** In [indexing-pipeline.ts](../../packages/core/src/core/indexing-pipeline.ts), use the source already read for the file. Attach only a declaration’s contiguous leading documentation. Bound it to six lines and 360 characters. Exclude separators, fenced examples and unrelated comments. Stop at blank lines or uncertain ownership. Cover attributes, adjacent declarations, multibyte text and multilingual comments.
2. [x] **Change only retrieval inputs.** Pass the summary to [buildSearchProjections](../../packages/core/src/core/search-projections.ts) for embedding and lexical text. Preserve stored source, symbol and chunk identities, spans, ownership, display and LateOn input. Compare against the old path on identical source. Require byte-equivalent projections for ineligible chunks.
3. [x] **Prove invalidation.** Trace reuse through both projection versions in [runtime-contract.ts](../../packages/core/src/runtime-contract.ts). Ensure previous artifacts cannot be mistaken for enriched ones. Use the existing version boundaries where invalidation is required. Compare incremental sync against a clean build after adding, editing, detaching and deleting only documentation. Break the reuse witness to confirm the check detects stale projections.
4. [x] **Protect publication and rollback.** Check reuse of unchanged files, cancellation before publication and readers pinned to the previous generation. Keep prior compatible state available. Document any required rebuild and obtain approval before an incompatible migration. On failure restore the matched runtime and prior publication, or rebuild compatible state without mixing projection versions.

**Deployment gate.** A4 requires a fresh index. Keep the old runtime and its compatible publication together for rollback. The A3 publication failed A4 admission as expected and remained readable with A3. No user deployment or migration has been performed.

## C — Reduce ordinary call graph scan cost

1. [ ] Use the same MCP request before and after. Start with `runExactRegistryFastPath`, both directions, depth 1, limit 20. Include limit 64 as a separate control, `executeSearchAttempt` at 5 and small both/callee-only cases. Record scan reason, files, bytes, authorization/read/hash time, reference matching, total latency and returned facts. Check the actual trigger on the current publication.
2. [ ] Keep [shouldInspectInboundSourceReferences](../../packages/mcp/src/core/relationship-backed-call-graph.ts) responsible for incomplete inbound coverage. The [existing assertion](../../packages/mcp/src/core/relationship-backed-call-graph.test.ts#L121) requires fallback on truncation even with inbound edges. Removing that warning trigger would also hide partial coverage. [findExactPublishedSourceReferences](../../packages/mcp/src/core/exact-reference-search.ts) visits eligible files before limiting results. A smaller result limit cannot solve this.
3. [ ] First target redundant work in the [authorized scan](../../packages/mcp/src/core/navigation-handlers.ts) and exact matcher. Measure which work repeats under the same authority. Reuse a validated read only with proof of unchanged publication, file identity, bytes and authorization for the operation. Otherwise use the current reader. If using existing candidate data to omit matching work, prove complete coverage including dirty or unknown files and identical skipped-file diagnostics. No stale postings, unconditional cache, weakened checksum, increased user limit or replacement with bare neighbors.
4. [ ] If avoiding the scan requires dropping observations, stop that change and present the contract choice separately. The alternative would keep bounded semantic results, explicitly disclose unattempted observational coverage and offer a verified follow-up. It requires approval and consumer review. Until then retain the original scan.

**Accept** a measured same-limit reduction with equivalent non-ephemeral payloads and coverage. Compare exact sites, `TESTS`, confidence, ambiguous claims, Python fallback, suppressed and absent callers, warnings, path scope and all pages. Inject changed, unreadable and replaced files, cancellation, publication turnover and a corrupted warm shard. Require the control's failure or partial result, no stale success and released leases. Break any proposed reuse witness to prove the test detects it. If parity or savings fail, remove only the optimization. The 55 ms control at limit 64 is not a target.

## Focused commands

From the repository root, run the relevant block after its slice. Use the package test runners' flags with explicit files. Build Core first when its exports change. Run one block at a time.

```bash
# B1–B3
(cd packages/mcp && node --import tsx --import ./src/test-state-root.ts --test --test-reporter=../../scripts/satori-test-reporter.mjs --test-concurrency=8 \
  src/core/search-{exact-hydration,exact-registry-hit,exact-fast-path.stale-publication,evidence-composer,response-helpers,relationship-evidence}.test.ts \
  src/core/{source-continuation-fingerprint,call-graph-evidence-projection}.test.ts src/tools/{search_codebase,continue_search}.test.ts)

# A1
(cd packages/mcp && node --import tsx --import ./src/test-state-root.ts --test --test-reporter=../../scripts/satori-test-reporter.mjs --test-concurrency=8 \
  src/core/search-{query-planning,query-support,exact-registry-hit}.test.ts)

# A3
pnpm --filter @satori-code/core run build:incremental
(cd packages/core && node --liftoff-only --import tsx --import ./src/test-state-root.ts --test --test-reporter=../../scripts/satori-test-reporter.mjs --test-concurrency=1 \
  src/core/{vector-candidate-fusion,semantic-search-cancellation}.test.ts)
(cd packages/mcp && node --import tsx --import ./src/test-state-root.ts --test --test-reporter=../../scripts/satori-test-reporter.mjs --test-concurrency=8 \
  src/core/search-rerank-{policy,boundary,blend-flag,owner-floor,projection}.test.ts \
  src/core/search-execution.{native-order,dirty-overlay,stale-publication,golden}.test.ts src/core/search-native-rerank.test.ts)

# A4
(cd packages/core && node --liftoff-only --import tsx --import ./src/test-state-root.ts --test --test-reporter=../../scripts/satori-test-reporter.mjs --test-concurrency=1 \
  src/core/{leading-doc-summary,search-projections,native-search-projections,indexing-pipeline.native-projections,indexing-projection-stream}.test.ts \
  src/generation/{index-equivalence-doc-enrichment,index-equivalence-sync-typescript-warm,index-generation-workflow,parser-process-publication,publication-store-immutable-files,publication-store-incompatible,root-mutation-coordinator}.test.ts)
pnpm --filter @satori-code/cli run build:incremental
(cd packages/cli && node --import tsx --test --test-reporter=../../scripts/satori-test-reporter.mjs --test-concurrency=1 src/{local-runtime-contract,release-smoke}.test.ts)

# C
(cd packages/mcp && node --import tsx --import ./src/test-state-root.ts --test --test-reporter=../../scripts/satori-test-reporter.mjs --test-concurrency=8 \
  src/core/{relationship-backed-call-graph,relationship-continuation,exact-reference-search,call-graph-evidence-projection}.test.ts)
```

## D — Integrated qualification and stop

- [ ] Run `pnpm run check`, `node --test evals/agent-discovery/ergonomics-scorer.test.mjs` and the affected hot-path suites serially. Rebuild matched control and candidate artifacts using the normal managed packaging path. Use isolated state and the same offline models. Verify actual served fingerprints, native worker, watcher and **shared runtime enabled**. The [local ranking harness](../../evals/real-repo-quality/README.md) alone exercises workspace builds.
- [ ] Replay the 12 tasks at `8cf13ef1` with three alternating cold and warm pairs. Compare corrected B2 alone with B2+B3, including high fanout, the 32,768-byte client window and unchanged scoring alongside raw source checks. Treat the prototype numbers as historical.
- [ ] Reuse the 177 diagnostic queries, four evidence tasks and same-limit graph probes. Separate A3 from A4, then compare the accepted combination with unchanged production. Do not sum isolated savings. Separate cold, novel warm and repeat data, including the first search and cumulative session time. Use at least three alternating matched pairs per performance claim. Record commands, load, peak process-tree PSS/RSS, p50/p95 where supported, paired deltas, visible UTF-8 bytes, calls, reranked documents and failures.
- [ ] Exercise simultaneous clients, a second root, changed source, wake, cancellation and stale cursors through actual MCP clients. Check isolation, authority and cleanup. Confirm a correct first hit actually carries the decisive lines. Check the delivered page after grouping and clipping. Keep [Batch 3.7 runtime qualification](batch-3-runtime-and-native-query-2026-12-13.md#37d--installed-acceptance-and-rollback) independent.
- [ ] Follow the [agent discovery protocol](../../evals/agent-discovery/HARNESS_PROTOCOL.md) for fresh matched tasks on unfamiliar code, including an edit with a focused test. Use equal budgets, native tools as a reference and blinded answer grading. Let every arm follow its recommendations and stop. Count already in-flight calls separately from new calls after sufficiency.

**Decision.** Compare correct completions first, then time to sufficient verified evidence on paired successes, then calls, context and compute. Report all misses, severity of regressions and cold costs. Keep a slice only if it fixes its demonstrated defect or improves the intended user outcome without violating the compatibility boundary. Restore the previous matched behavior for failing slices. Any approved index change needs its own compatible prior state. Record the result in the Batch 4 document, remove disposable state and stop. No automatic release, new experiment, commit or delegation follows this plan.
