# Batch 4 — Code intelligence and agent effectiveness

Updated 14 December 2026 · **B1–B3, A1, A3 and A4 implemented.** The [implementation plan](batch-4-implementation-plan-2026-12-13.md) tracks the remaining C ordinary `call_graph` scan reduction and D integrated qualification.

**Make the first useful answer arrive sooner.** When an agent describes unfamiliar behavior, can Satori show the code that makes the decision, the branch that explains it and the relationship that connects it to the caller in one response? Return only what the question needs. When the evidence is incomplete, say exactly what remains unknown.

The trials exposed two different failures. On exact lookups Satori found the owner but cut off the relevant code. On unfamiliar questions the owner could disappear during retrieval, ranking or presentation. Fix each at its source. Measure whether agents actually stop earlier in the combined check.

## Delivery decisions

| Slice | Decision | Boundary |
|---|---|---|
| B1–B3 | Complete exact source, target-bound graph actions and verified one-hop evidence implemented locally. | Bare symbols get no automatic relationships. Incomplete results keep a follow-up. |
| A1 | Prose acronym routing fixed locally. | Deliberate exact lookups still work. A fixture confirms routing, not final Serde quality. |
| A2 | Select one adaptive local LateOn policy. | Keep v3’s strict competition checks. A3 records the first combined measurements. |
| A3 | Adaptive local LateOn ranking implemented and qualified on the existing index. | Preserves other providers and explicit settings. Existing warm-up retained; progressive initialization not adopted. |
| A4 | Retain bounded leading documentation for dense and lexical retrieval. | Strict visibility improved by two answers. Standard visibility fell by three. Rebuild before use. |
| C | Reduce ordinary `call_graph` scan cost at the existing coverage boundary. | Preserve observational evidence and corruption detection. Changing promised coverage requires a decision. |
| D | Qualify the accepted changes together in installed shared serving and real agent tasks. | Count correct completions and losses before comparing speed. |

The [experiment sheet](batch-4-neon-experiments-2026-12-13.md) is historical. No new research run is planned.

### Local implementation checkpoint

The B1–B3 and A1 report for the working tree based on `59eb6785` records a successful MCP build, `pnpm run check`, 282/282 MCP tests across 24 files and 26/26 unchanged scorer tests. Two clients exercised the workspace build with shared serving enabled on a disposable fixture. The checks below establish behavior on that fixture. Paired timings, the 12-task replay and installed qualification remain open.

- **B1.** The 238- and 474-line exact definitions arrived in one response each. The 650-line fixture returned 200 lines and continued at 201. Ambiguous names skipped hydration.
- **B2/B3.** With the requested target off-page, caller and callee queries delivered three and two verified edges respectively. Both satisfied the scorer on call one. Editing a caller removed its claims and preserved an executable graph action for the original target. Editing the target suppressed attachment.
- **A1.** The question about moving a JSON value reached mixed retrieval and ranked the fixture’s `src/value.rs` first despite a colliding macro. Bare `JSON` still found the macro. On the real Serde index `serde3` now reaches mixed retrieval and ranks `Value::take` at rank 4 (`16` reranked docs); bounding implicit prose target extraction to `<= 3` non-frame tokens also closed the A1→A3 integration regression on `ais6` (rank 1) and `ais11` (rank 3).
- **A3.** Implemented in `packages/core` (`types.ts`, `vector-candidate-fusion.ts`, `semantic-search-service.ts`) and `packages/mcp` (`search-adaptive-rerank-policy.ts`, `search-ranking-policy.ts`, `search-rerank-policy.ts`, `search-candidate-fusion.ts`, `search-rerank-execution.ts`, `search-execution.ts`, `search-request-coordinator.ts`, `search-definition-discovery.ts`). Qualified on all 177 diagnostic queries (**103 Strict@1, 143 strict visible, 0.6607 strict MRR, 138 calls, 2,432 docs** vs production 91 / 141 / 0.6212 / 170 / 3,524 and frozen v3 102 / 142 / 0.6545 / 137 / 2,493), 3 alternating paired rounds on the 36-query set (cold median `1,299.4 → 753.2 ms`, paired `-550.2 ms`; novel warm median `310.5 → 215.8 ms`, paired `-98.1 ms`; 36-query session sum `15.3 → 9.6 s`; peak PSS `963.7 → 917.0 MiB`), and real native shared-runtime serving (`satori-runtime-broker` + single `satori-lateon` worker) across all 4 Satori evidence tasks (`4/4` pass), concurrent two-client requests, cancellation, and two-root isolation.

### Review checkpoint

The reported 91 to 103 Strict@1 change is **13 gains and one loss, net +12**. The same-name wrapper in `lin11` moved the implementation from first to second. The 177-query run and paired 36-query timings used isolated serving. Shared serving covered the four evidence tasks and the client, cancellation and isolation checks.

Review found that dense reserves could exceed Core’s `topK` and local signature demotion could reorder ordinary results. Core now returns its bounded fused cut and supplies reserves separately to eligible LateOn requests. The reviewed code also protects pinned owners, preserves scoped ownership and test-qualified references, and retains graph follow-ups when test callers are capped. The measurements above predate these fixes. The A4 comparison below uses the reviewed build.

### A4 — Production indexing qualification, 14 December 2026

The control is reviewed commit `164e734c7539ba527ba7fa099356ec48feacec27`. Both arms used Native storage, Potion 16M v2 (256 dimensions), the same local LateOn v7 profile and the same source revisions. SHA-256 prefixes matched for adaptive policy (`15f1b8d6`), rerank execution (`82414473`) and the Linux x64 projection addon (`36f17f92`). The projection builder changed from `d2221f55` to `42680c67`. The 177 questions are diagnostic. No ranking, scoring or query changes accompanied A4.

| Isolated MCP | Standard @1/3/5 | Standard MRR | Standard visible | Strict @1/3/5 | Strict MRR | Strict visible | LateOn calls / docs |
|---|---|---:|---:|---|---:|---:|---:|
| Reviewed A3 | 105/138/148 | 0.6898 | 153 | 103/129/139 | 0.6607 | 143 | 138 / 2,432 |
| A4 | 105/137/148 | 0.6859 | 150 | 104/131/142 | 0.6696 | 145 | 135 / 2,370 |

**Delivered results.** Strict first places improved on `th7` (reader over peek configuration) and `qd6` (the lock-owning save function over a sync helper). Both moved from second to first. On `g2` the query switched from skipping to reranking 13 documents and `HandlersChain.Last` beat recovery, a first-to-second loss. Standard also lost first on `g5` as a file hit gave way to the correct symbol at rank two. Strict visibility gained `ts2`, `g5`, `serde13` and `qd2`. It lost `g14` (a binding test at seven displaced by other binding results) and `qd7` (the settings resolver at three displaced by related helpers without reranking). Standard additionally lost `serde14` at six. These results show changed competition between plausible candidates. Inspection of the leading comments on the competing helpers found no cross-declaration attachment.

The newest 36 held at 24 strict first places and 34 visible. `ais6`, `th4`, `th5`, `ts6`, `serde6`, `serde7`, `serde10`, `semver2` and `semver3` stayed first. `los2` and `lin11` stayed second, `ais11` third, `serde3` fourth and `opt3` absent.

**Where the gain came from.** On the 30 Rust questions the strict target was indexed 30→30, retrieved by the first dense pass 18→24, by all-term lexical search 0→0 and by lexical fallback 17→19. Merged pool coverage rose 21→26, admission and provider output 13→15, final ordering before grouping 21→26 and visible answers 13→14. The five newly pooled targets all missed the visible page. The gain came from a previously buried target, `serde13`, moving from pool rank 79 to 8 and finishing fifth. `serde4` reached the reranker but fell from fourth to seventh. Only one of six new dense hits became newly visible.

**Evidence.** Both reviewed builds scored **3/4** on the pinned Satori fixture (`64e44052`) through both isolated MCP and the native shared broker. Exact source delivered 7/7 and freshness reuse 8/8 in two calls. The dirty-overlay paraphrase found `runSearchExecution` first. This is a question about edits on a clean checkout. Separate dirty-overlay tests exercise mutations. Both arms ranked `buildIndexFailedSearchPayload` first on the readiness decoy and delivered 1/8. The earlier pre-review 4/4 result did not reproduce. Preserve that failure for D.

**Ownership and compatibility.** [Leading documentation](../../packages/core/src/core/leading-doc-summary.ts) comes from the already-read file at the resolved declaration start. Only the first chunk qualifies. Rust outer docs, Go comments, JS/TS documentation blocks and selected C-family and hash-prefixed comments are recognized by syntax. Blank lines, previous declarations and unsupported shapes stop association. Recognized attributes can intervene. Banners, licenses, fenced examples, inner Rust docs and text already inside the body are excluded. This is an adjacency rule with limited knowledge of author intent. The [projection builder](../../packages/core/src/core/search-projections.ts) adds up to six lines and 360 UTF-16 code units without splitting surrogate pairs. Optional context yields to the provider's hard token limit. The native adapter handles plain chunks with the shipped addon after validating its version pair. Enriched inputs use TypeScript. No display, source or LateOn field was added.

**Rollout requires a rebuild.** Embedding v4 and lexical v3 change publication format and runtime fingerprint. An isolated A4 reader returned `requires_reindex` on an A3 Serde publication. The matching A3 runtime still served that publication. Rebuild into separate state before switching and retain the matched prior runtime and publication for rollback. Never relabel persisted inputs. No installed index was migrated.

**Replay.** A second pass reproduced all 354 ordered hit lists, scores, LateOn calls and submitted document counts. The adaptive policy chose skip / narrow / full on 33 / 60 / 78 A3 queries and 36 / 58 / 77 A4 queries. Six additional questions per arm bypassed adaptive selection without inference, including `qd7`. Total zero-call counts were 39 and 42.

**Index integrity and cost.** Across Serde and SemVer all 3,070 native rows matched by ID, owner, path, lines and source digest. Serde enriched 378 of 2,527 chunks. Both input strings for the remaining 2,149 matched A3 byte for byte. Full dense input grew from 1,125,876 to 1,172,473 bytes, lexical from 1,624,542 to 1,672,393. Total Native index bytes across 14 repositories rose from 428,521,926 to 428,898,559 (+0.088%). Full Serde state occupied 6,135,712 versus 6,146,875 bytes.

The Serde probe alternated three pairs, using the same 74-file source and Potion model. Full runs embedded 2,527 inputs in 40 batches on both arms. An edit to one leading comment re-embedded its 78 file chunks in two batches and reused the other 73 files. An unchanged sync submitted nothing. The table gives medians, with peak process-tree memory sampled per run.

| Phase | A3 ms | A4 ms | A3 PSS / RSS MiB | A4 PSS / RSS MiB |
|---|---:|---:|---:|---:|
| Full build | 2,755 | 2,334 | 400 / 408 | 382 / 416 |
| Documentation edit | 1,090 | 1,088 | 502 / 510 | 500 / 508 |
| Unchanged | 58 | 55 | 449 / 457 | 463 / 472 |

**Timing limitations.** Median one-minute load during full indexing was 4.12 and 4.03. A competing workspace sync overlapped the initial three 15-question query pairs. Median load was 7.20 and 6.48. A3/A4 cold medians were 2,585/1,275 ms, novel warm p50/p95 were 468/1,142 and 348/739 ms, and repeat p50/p95 were 73/1,296 and 68/113 ms. Median first passes took 8.87/5.84 s. Peak PSS/RSS reached 453/525 and 626/700 MiB. Most of the peak difference came from the LateOn worker in one round. These observations do not establish a speedup or a permanent memory cost.

**Safety.** Clean and incremental builds agreed through eight edits including equal-length replacement, detachment, transfer and removal. An old reader stayed pinned during publication. A cancellation injected during embedding exposed a gap where a writer retained its lease and could still publish. The publication store now checks the active mutation signal inside the lease guard before activation. Both cancellation and embedding failure kept the prior generation current and released the lease.

A repeat of the same three query pairs after the workspace sync showed nearly unchanged latency. At median loads 7.07 and 6.64, cold medians were 1,036/1,041 ms. Novel warm p50/p95 were 224/404 and 223/355 ms, repeat 64/73 and 65/75 ms. First passes took 4.33/4.08 s and both passes 5.30/5.07 s. Peak PSS/RSS was 811/885 versus 797/872 MiB. The earlier memory increase did not repeat. These samples cover Serde alone.

**Live dirty-file limitation.** With a fixed publication, a Serde edit changed documentation and added one body line. The immediate bare `pointer` lookup returned the old span 779–795 marked fresh on both A3 and A4. After dirty detection both returned 779–796 with the warning, and the new comment and body text were searchable. No stale enriched documentation was displayed. This existing detection delay and the readiness decoy remain open for integrated qualification.

**Decision.** Keep A4 for the additional correct implementations and improved strict MRR at small measured storage cost. Standard visibility regressed and the rebuild is operationally significant. The comparison does not establish a general latency or agent-turn improvement. The full installed runtime, multi-client qualification and live agent tasks remain in D. C can proceed independently.

**Verification.** 134 Core tests across 12 files, 11 CLI tests, 2 dirty-overlay tests and 26 unchanged scorer tests passed, as did the MCP build, local installed-layout addon probe and `pnpm run check`. The [implementation plan](batch-4-implementation-plan-2026-12-13.md) lists the focused commands. Raw results, scripts, fingerprints and replay commands are archived outside the checkout under `~/.satori/experiments/batch-4-a4/`.

## Why start here

On 13 December I ran the two existing discovery queries through local Satori. The [task validator](../../evals/agent-discovery/run-opencode.mjs) confirmed both working-tree keys and their required relationships.

| Query | First response | What to test |
|---|---|---|
| `unknown-freshness-reuse` | Inline source covered `TrackedRootReadiness`. The correct owner, `runSearchFrontDoor`, ranked fifth. Satori recommended that owner and following the recommendation opened lines 207–345. | Can we use the better signal before spending the first response's byte budget? |
| `known-exact-target` | `runExactRegistryFastPath` ranked first. The recommendation continued reading a long function. | Can a change preserve exact lookup and still surface the statements that matter? |

This is a lead from a dirty checkout at `64e44052` with an older publication at `d229e6ed`. It establishes neither frequency nor savings. The [earlier transcript study](codex-transcript-friction-2026-11-30.md) also cautions that a subsequent read can be legitimate.

The clean Native replay changed the diagnosis. On freshness and readiness the intended implementations ranked first before reranking, then third and fourth after the full ranking pipeline. Satori presented complete helpers and no next action. Restoring the same helper's read would not recover the owner. Disabling LateOn raised scripted sufficiency from 6/18 to 18/18, but both recoveries were in the same file and a paraphrase needed LateOn. That led to adaptive ranking. Bundling work with `run_script` also hid 150–287 ms of warm overhead. Include that work in any end-to-end comparison.

The [grouped response](../../packages/mcp/src/core/search-response-envelopes.ts) gets its action from [buildTopRecommendedSearchAction](../../packages/mcp/src/core/search-response-helpers.ts), which can select an enclosing implementation. The [request coordinator](../../packages/mcp/src/core/search-request-coordinator.ts) prepares an excerpt for the first result. [attachSearchEvidence](../../packages/mcp/src/core/search-evidence-composer.ts) checks that the source belongs to that result. That check is essential. A recommendation can also be wrong. Compare both against independent evidence before changing either.

## 4.1 results and next decisions

### 4.1A.1 — Ranking experiment complete

Keep LateOn, blending and definition fusion enabled. The [real-repository evaluation](../../evals/real-repo-quality/README.md) shows why turning off reranking globally is risky. Counts below use standard rank. Attempts count queries that attempted LateOn.

| Set | Strategy | Hit@1 | Hit@3 | Hit@5 | MRR | Attempts |
|---|---|---:|---:|---:|---:|---:|
| Development (45) | Production | 32 | 39 | 40 | .7944 | 45 |
| | Disabled | 18 | 32 | 38 | .5782 | 0 |
| | Zero ML | 25 | 38 | 39 | .6870 | 0 |
| | Adaptive v2 | 34 | 41 | 42 | .8278 | 29 |
| Held-out (30) | Production | 15 | 23 | 25 | .6237 | 28 |
| | Disabled | 16 | 23 | 24 | .6472 | 0 |
| | Zero ML | 10 | 20 | 21 | .5083 | 0 |
| | Adaptive v2 | 15 | 23 | 25 | .6356 | 22 |

Adaptive v2 gained four first places and lost two on development. It preserved each production Hit@1 verdict on the held-out set, where production and disabled both scored 15/30 under strict rank. Disabling LateOn helped Gin (5 → 10 first places) and hurt Flask (10 → 6). Among the six individual Gin wins, Zero ML recovered one and adaptive v2 recovered none. The choice of fallback ordering matters. These two repositories do not justify language-specific rules.

The prototype also changed owner selection. It recovered both scripted discovery failures and kept the dirty-overlay paraphrase at rank one. Freshness still invoked LateOn. On `th4`, identifier overlap favored a helper over the controlling implementation. On `g14`, the expected result fell from seventh to outside the top ten.

**The first timing comparison was confounded.** The archived quality rows and four frozen hashes checked out, but production was rebuilt during the run. The two manifests differ in LateOn and shared runtime modules outside the frozen hashes. Development repeat p95 rose from 163 to 318 ms and freshness peak PSS from 843 to 1,252 MiB. Neither those regressions nor the reported savings can be attributed to the gate alone.

### 4.1A.2 — Preserve correct retrieval

The matched replay reproduced v2's development quality. Its earlier repeat p95 and persistent memory regressions did not reproduce. Preserving native order recovered both discovery tasks without inference. The narrower structural candidate saved no calls on the 30 new Rust questions. Skipping inference, choosing an order and postponing initialization are separate decisions.

On `g6`, the Zero ML trace retained `RouterGroup.Group` at internal rank five but the response omitted it. The archived responses exposed at most eight hits even when ten were requested. Grade the delivered answer and record internal rank separately. A trace ending before presentation cannot establish where the target was removed.

### 4.1A.3 — Adaptive ranking selected for engineering

Three matched rounds, 105 diagnostic questions and 36 questions on three repositories introduced after the v3 freeze. Counts are per pass. Strict rank requires the intended implementation. The experimental builds ran with shared serving disabled.

| Strategy | Strict first of 105 | Strict first of 36 | Strict top three of 36 | Strict first of 141 | LateOn calls | Documents |
|---|---:|---:|---:|---:|---:|---:|
| Production | 51 | 16 | 29 | 67 | 136 | 2,816 |
| Adaptive v2 | 53 | 19 | 29 | 72 | 100 | 2,068 |
| Frozen v3 | 60 | 18 | 27 | 78 | 114 | 2,156 |

V3 gained 11 strict first places and lost none. It passed all four Satori tasks, including freshness and readiness without inference. It still lost `ts2` from visible strict results and moved `fc1` and `fc4` below third. V2 won `th7`, `ts6` and `los2` against v3 but displaced production winners `th4` and `th5`. Retain these cases to judge the cost of skipping.

On the 36 new questions v3's novel warm median fell from 299.7 to 222.4 ms. Its first request was slower in eight of nine sessions. The median paired cold penalty was about 89 ms, while the difference of pooled medians was 12.3 ms. Both adaptive variants finished all nine sessions faster including the cold request and excluding repeats. Report both short and sustained use.

The 30 Rust targets were indexed. Production admitted 20 to the candidate pool, 10 to the reranker and 11 to visible results. Candidates can return after reranking. These are stage counts, not a monotonic funnel. Pure dense hits were sometimes buried before admission, and equal rank blending sometimes displaced a decisive LateOn winner. The patch also deferred metadata and supplemental work. Qualify that change explicitly.

### 4.1A.5 — Final Adaptive v4 results

Neon froze both v4 builds before the 36 new questions on Optiloop, Lingua OS and Aistudio2api. The previous 141 questions were diagnostic. Three matched rounds used isolated serving with `SATORI_SHARED_RUNTIME_DISABLE=1`. The archived 4,230 diagnostic and 1,080 validation rows showed stable strict ranks. Counts below are per pass. Session time is the median of the three sums of first searches, including cold requests and excluding repeats.

| Build | Strict first / 141 | First / 36 new | Top three / 36 new | Visible / 36 new | LateOn calls / 36 new | Documents / 36 new | Session time / 36 new |
|---|---:|---:|---:|---:|---:|---:|---:|
| Production | 67 | 24 | 34 | 34 | 34 | 708 | 14.3 s |
| Adaptive v2 | 72 | 24 | 32 | 33 | 12 | 257 | 10.3 s |
| Frozen v3 | 78 | 24 | 32 | 34 | 23 | 337 | 11.0 s |
| V4 runtime | 81 | 23 | 30 | 32 | 14 | 218 | 8.8 s |
| V4 enriched | 80 | 23 | 30 | 32 | 14 | 218 | 8.8 s |

V4 runtime gained 14 diagnostic first places without losing a production first place. It reduced diagnostic calls from 136 to 101, documents from 2,816 to 1,939 and cumulative time from 56.4 to 46.7 seconds. Both v4 builds passed all four Satori evidence tasks. On the new set both gained `ais7` and lost `ais6` and `lin11` against production. Strict MRR fell from .7870 to .7326 and .7331 respectively. The combined 177-question totals favor v4 runtime for first place (104) and v4 enriched for strict MRR (.6632) and visible hits (143). Those totals include development data.

| Case | Observed behavior | Production implication |
|---|---|---|
| `ais6` | V4 skipped on the RPC caller and lost the encoder. V3 reranked 14 documents and put the encoder first. | Preserve v3’s competition checks. Verify the exact decision with the combined policy. |
| `ais11` | V3 and v4 both skipped. V3 returned the encoder third, v4 omitted it. | Check ordering and visibility on skipped requests. A veto alone cannot explain this difference. |
| `lin11` | The 14-document paths put a same-name wrapper first and the implementation second. | Count narrow-window losses alongside saved work. |
| `opt3` | Every adaptive build skipped on a helper for the first action and lost the parser for the second. | Keep this as a known miss. The proposed action-verb rule is untested. |

### 4.1A.4 — Production ranking decision

**A2 is closed.** Keep LateOn available with v3’s stricter skip decision, narrow and full reranking, top-four dense reservation and confidence-aware rank blending. A3 includes v4’s multiline signature handling, coverage-gated enclosing-owner promotion and parallel symbol metadata work. Keep existing startup behavior unless a shared-runtime comparison supports the change. Cold requests that still needed inference sometimes lost hundreds of milliseconds of startup overlap.

The combined policy was first measured in the A3 production port. The benefit of parallel prefetch alone is also unknown. Reject v4’s aggressive skips, executable-first displacement of file context, second-pass rescue and extra LateOn documentation line. The latter three regressed tested cases including the dirty paraphrase or `g7`. Defer the additional verb heuristic.

**A4 is a separate indexing change.** Earlier Rust traces showed dense coverage rising from 17 to 24 of 30 and pool coverage from 20 to 25. On the final diagnostic run enriched v4 had 111 visible hits versus 108 for runtime alone, but gave up first place on `g2` and `los2` and gained `qd6`. The two v4 arms tied on new-set strict first places and visible hits. Recorded size increases were at most 0.11% across the three new repositories. One indexing pair per repository cannot establish zero overhead. See the A4 production qualification above for the separate decision.

Local archives under `~/Downloads/satori-b412/`, `~/Downloads/satori-b413/` and `~/Downloads/satori-b415/` preserve the earlier traces, frozen patches, manifests and raw results. All 177 questions are diagnostic for the production port.

### 4.1B.1 — Combined prototype

Neon's first experiment used a clean fixture at `64e44052`, two discovery tasks, prepared-cold and warm processes, and three alternating pairs per condition. The 24 supplied rows show that both arms eventually satisfied the scorer in every run. Control first succeeded on call three in 12/12 runs. The prototype first succeeded on call one in 12/12. These are repeated scripted trials on two tasks. We checked the reported rows without rerunning the prototype.

| Task | Median cold time to evidence | Median warm time | Total visible bytes per trajectory |
|---|---:|---:|---:|
| Known exact target | 1,393.8 → 1,304.6 ms | 760.2 → 719.7 ms | 37,689 → 32,629 |
| Unfamiliar freshness behavior | 3,979.8 → 2,910.7 ms | 374.9 → 244.2 ms | 23,588 → 16,938 |

The patch combined ranking changes, a registry shortcut, longer source and one-hop relationships. The exact lookup already had the right owner but cut off the decisive branch. The unfamiliar query surfaced a bodyless declaration in the pinned control. A composer that respects that target may still miss. Report that outcome separately. The exact watcher was still settling and machine load drifted. No individual change can claim these timing gains or actual agent turns saved.

Blanket expansion made an oversized method grow from 5,987 to 28,336 bytes and still needed a read. A fixed 32 KiB internal cap also dropped existing source in full debug. Both failures motivated the second experiment.

### 4.1B.2 — Evidence composition at fixed ranking

[Prompt 2](batch-4-neon-experiments-2026-12-13.md#2-isolate-evidence-composition) is complete. Neon reported identical ordered files, symbol IDs and spans across 90 scripted MCP runs at `64e44052` (five tasks × three strategies × two temperatures × three repetitions). Each cell below gives **calls / total visible bytes** for the warm median. The graph variant also includes the source change.

| Task | Control | Source only | Source + compact graph |
|---|---:|---:|---:|
| Large exact target | 3 / 40,289 | 2 / 40,300 | 1 / 27,471 |
| Small exact target | 2 / 16,306 | 2 / 16,306 | 1 / 5,134 |
| Medium source only | 2 / 15,082 | 1 / 14,810 | 1 / 18,015 |
| Small source only | 1 / 6,385 | 1 / 6,385 | 1 / 7,329 |
| Freshness reuse | 3 / 13,560 | 3 / 13,560 | 3 / 13,560 |

- **Source alone** saved a read on two tasks. On the large exact target the warm median went from 2,077.2 to 2,151.8 ms despite fewer calls. The medium control covered every line over two calls, but [observeOwnerSpan](../../evals/agent-discovery/ergonomics-scorer.mjs) did not credit the partial hydrated start. Count only the call reduction there. Every freshness strategy missed because the wrong owner still ranked first.
- **Compact relationships** reduced warm medians to 292.9 ms on the large exact target and 296.1 ms on the small one (control 505.7 ms). The direct probe made one graph query instead of five. It also added an unused lookup and 944–3,205 visible bytes over source alone on the two source-only tasks.
- **Limits** — The oversized and full-debug probes retained baseline sizes. A dirty target suppressed evidence and a dirty caller was excluded. Another runtime workload ran concurrently. This earlier report had compact rows and a partial patch. Use the later 4.1B.3 archive for replay. Neither trial establishes a live-agent speedup.

### 4.1B.3 — Complete source for exact hits

**Prototype replay complete. B1 locally verified.** The archive at `~/.satori/experiments/batch-4-1b-3/` covers source and relationships. Five isolated builds at `8cf13ef1` used one pinned Satori publication, shared serving disabled, 12 scripted tasks, two temperatures and three alternating pairs. Clean replay recorded zero module hash, deterministic verdict, non-ephemeral payload or dirty-safety differences. Ordered results stayed fixed and none of 20 probes exposed a mutated endpoint.

| Warm scripted task | Control | Source only | Explicit intent arm |
|---|---|---|---|
| Large exact, source and relationships | 4 calls, 2,337 ms | 2 calls, 2,162 ms | 2 calls, 2,135 ms |
| Source only, `buildRerankInput` | 2 calls, 721 ms | 1 call, 682 ms | 1 call, 683 ms |
| Explicit callers | 2 calls, insufficient | 2 calls, insufficient | 1 call, 686 ms |
| Explicit callees | 2 calls, insufficient | 2 calls, insufficient | 1 call, 719 ms |
| High fanout and tests | 3 calls, insufficient | 2 calls, insufficient | Evidence at call 1, 2 calls total |

Both extra reads came from [exact hydration](../../packages/mcp/src/core/search-exact-registry-hit.ts). The implementation expands clean unique definitions up to 600 lines and 24,576 UTF-8 bytes when no explicit limits override the defaults. On envelope overflow it retries 200 lines / 12,288 bytes using verified bytes, then falls back to the unhydrated envelope. [Grouped excerpts](../../packages/mcp/src/core/search-evidence-composer.ts) remain at 60 lines / 4,096 bytes. Equalize cache state in D because the oversized control had a cache-order advantage.

### 4.1B.4 — Selective relationships

**B2 and B3 locally verified.** The exact reference route ranks peers first. The composer now binds the graph follow-up to the validated requested symbol and direction even if that symbol is off-page. The top excerpt stays with the peer. Dirty, capped, filtered or suppressed evidence retains the follow-up when the target is valid.

The successful `intent_gated` arm used nodes and edges only on explicit routes. It added zero bytes to bare source-only queries. The compact `related` arm attached more broadly. It delivered the large bare task in one call at 704 ms, but added 5,142 bytes to an identical source-only request. Full nodes and edges there grew 23,905 bytes to 35,461, clipping JSON under the experimental client's 32,768-byte limit. Compact evidence fit at 29,047. The client limit is separate from server policy.

Combining explicit intent with compact verified `nodes`/`edges` (plus optional `testReferences` and `hints.relationshipCoverage`) is now implemented in `search-relationship-evidence.ts` for explicit relationship/test queries only, reusing existing `call_graph` node/edge contracts so the unchanged `ergonomics-scorer.mjs` validates Call-1 evidence directly without introducing a new public `.related` schema. Bare names continue to incur zero relationship lookups and zero additional bytes. All five archived arms missed unfamiliar freshness because the top owner was wrong.

### 4.1C — Ordinary call graph

On `runExactRegistryFastPath`, both directions, limit 20, warm neighbors took 0.34 ms. Full MCP took 1,381.9 ms, including about 1,330 ms scanning 1,538 authorized source files (56.4 MB). Limit 64 avoided truncation and ran in about 55 ms. Changing the limit changes the request. No same-limit production repair has been measured.

The [coverage decision](../../packages/mcp/src/core/relationship-backed-call-graph.ts) triggers observational search for absent, suppressed or bounded inbound edges. A [regression test](../../packages/mcp/src/core/relationship-backed-call-graph.test.ts) requires the bounded case. Preserve that contract. Reject the experimental graph cache. It failed to detect a corrupted shard and did little on scanning cases. Independent registry and cold symbol work stays deferred unless the combined check identifies a remaining measured problem.

### 4.1D — Integrated qualification

Compare the accepted slices and their combination in the managed shared runtime. Verify actual task success and stopping behavior with the [discovery protocol](../../evals/agent-discovery/HARNESS_PROTOCOL.md). Keep the [Batch 3.7 installed acceptance and rollback](batch-3-runtime-and-native-query-2026-12-13.md#37d--installed-acceptance-and-rollback) decision separate. One heavy workload at a time.

## Workstreams in decision order

The delivery above covers 4.1, the evidence portion of 4.3, and focused checks from 4.6 and 4.7. The original questions below preserve the wider roadmap. They do not add work to this implementation. Reopen one only for a demonstrated remaining failure.

| Stage | Question and smallest experiment | Evidence to advance |
|---|---|---|
| 4.1 Retrieval intelligence | Was the owner missing, buried or already recommended? Inspect candidate survival on [pinned real repositories](../../evals/real-repo-quality/README.md). Try a different retrieval strategy or avoid reranking only where justified. | More unfamiliar owners reach the agent under equal budgets, or comparable quality costs less. Report lost queries and exact-symbol controls. |
| 4.2 Semantic code graph | Which missing edge prevented a correct conclusion? Try existing compiler-backed callers, references and selective navigation first. Explore dispatch, injection or cross-package resolution on the smallest real gap. | A previously missing relationship is verified. Ambiguous and wrong-target cases in the [relationship lab](../../evals/semantic-relationship-qualification/README.md) stay honest. |
| 4.3 Investigation intelligence | Can a better selection of source, caller and decisive branch eliminate the next read? Compare with following today's recommendation immediately. | More tasks have sufficient evidence on the first response, or reach it earlier with comparable bytes. The baseline gets the same opportunity to stop. |
| 4.4 Change intelligence | Can the agent predict which consumer, contract and test an edit affects? Replay a past change against its parent using existing references and `detect_changes`. Keep the actual patch hidden until grading. | A reviewer verifies more affected consumers without an explosion of false alarms. Treat the patch as evidence of changes, never exhaustive impact truth. |
| 4.5 Incremental intelligence | After an edit, does the answer stay current? Replay a rename, a new literal and a removed edge in disposable state. Compare with current source and a fresh index. | The first correct answer arrives sooner. No stale claims, missed new matches or changes to publication authority. |
| 4.6 Agent interface | If sufficient evidence already arrived, why did the agent continue? Compare a shorter response, clearer uncertainty or a different interaction using the same evidence. | Fewer newly dispatched calls after sufficiency and fewer visible bytes with correct answers. Count in-flight calls separately. |
| 4.7 Real-world qualification | Compare the unchanged runtime, candidate and native tools alone on fresh coding tasks with the same agent and budget. Include an unfamiliar repository and a real edit with a focused test. | Correct answers and working edits hold up. Report task time, time to evidence, calls, context, failures and where native tools win. |

## Decision and delivery

Rank by **correctly completed tasks first**, then elapsed time to sufficient verified evidence, then agent effort. Count every miss. Compare time only on paired successes and show changed success counts beside it. A faster empty answer loses. Scripted evidence delivery and actual agent performance are separate results.

Choose the smallest mechanism that survives a fresh replay. If the winning strategy is a better sequence of existing tools, try that before adding runtime behavior. If only an isolated benchmark improves, leave production alone. Stop a line of work when the proposed mechanism fails its comparison or the simpler control ties it.

This plan authorizes no runtime edits. TDD is off for this documentation and experimental design. For a separately approved implementation, reproduce the demonstrated gap at its owner, preserve unaffected behavior with focused differential checks, and repeat the winning comparison through the managed MCP entry point. Keep prototype code outside production. Revert the scoped change if the gain disappears or a contract regresses.

Preserve offline operation, authorization, isolation, current-source verification, dirty overlays, revision and lease checks, atomic publication, cancellation, deterministic order and continuation. Keep compiler-proven relationships distinct from guesses. Reopen storage, provider or language choices only if they explain lost tasks or measured cost.
