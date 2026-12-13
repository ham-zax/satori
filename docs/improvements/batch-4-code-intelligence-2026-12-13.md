# Batch 4 — Code intelligence and agent effectiveness

13 December 2026 · **Keep LateOn enabled. Qualify [complete source for exact hits](#41b3--complete-source-for-exact-hits) first.** Ranking and compact relationships remain separate [experiments](batch-4-neon-experiments-2026-12-13.md). No Batch 4 runtime change has been adopted.

**Make the first useful answer arrive sooner.** When an agent describes unfamiliar behavior, can Satori show the code that makes the decision, the branch that explains it and the relationship that connects it to the caller in one response? Return only what the question needs. When the evidence is incomplete, say exactly what remains unknown.

The first bet is that Satori often already found the answer and spent its source budget on something else. A competing explanation is that the right evidence never entered the candidate set. A third is that the agent already had enough and kept looking. These imply different changes. Test them together before picking an architecture.

## Why start here

On 13 December I ran the two existing discovery queries through local Satori. The [task validator](../../evals/agent-discovery/run-opencode.mjs) confirmed both working-tree keys and their required relationships.

| Query | First response | What to test |
|---|---|---|
| `unknown-freshness-reuse` | Inline source covered `TrackedRootReadiness`. The correct owner, `runSearchFrontDoor`, ranked fifth. Satori recommended that owner and following the recommendation opened lines 207–345. | Can we use the better signal before spending the first response's byte budget? |
| `known-exact-target` | `runExactRegistryFastPath` ranked first. The recommendation continued reading a long function. | Can a change preserve exact lookup and still surface the statements that matter? |

This is a lead from a dirty checkout at `64e44052` with an older publication at `d229e6ed`. It establishes neither frequency nor savings. The [earlier transcript study](codex-transcript-friction-2026-11-30.md) also cautions that a subsequent read can be legitimate.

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

**Performance remains unproven.** The archived quality rows and four frozen hashes checked out, but production was rebuilt during the run. The two manifests differ in LateOn and shared runtime modules outside the frozen hashes. Development repeat p95 rose from 163 to 318 ms and freshness peak PSS from 843 to 1,252 MiB. Neither those regressions nor the reported savings can be attributed to the gate alone.

### 4.1A.2 — Preserve correct retrieval

[Compare ordering and inference separately](batch-4-neon-experiments-2026-12-13.md#41a2--preserve-correct-retrieval). Use one immutable build, isolate lazy initialization, inference skipping and owner selection, and trace where correct results disappear. The original 30 held-out questions are now diagnostic only. Freeze any new candidate before fresh validation.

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
- **Limits** — The oversized and full-debug probes retained baseline sizes. A dirty target suppressed evidence and a dirty caller was excluded. Another runtime workload ran concurrently. The supplied report included compact rows and a partial patch, without the full patch or executable runner. Recover those or label a reconstruction explicitly. No independent replay or live-agent speedup has been established.

### 4.1B.3 — Complete source for exact hits

**First implementation candidate, pending focused verification.** Start at [buildHydratedExactSource and attachHydratedExactSource](../../packages/mcp/src/core/search-exact-registry-hit.ts). Try returning a verified, single exact definition only in full above the existing limit, up to 600 lines and 24,576 UTF-8 bytes. Require the serialized response to fit `maxResponseBytes`. Otherwise preserve the existing 200-line / 12,288-byte behavior, including continuation and recommendation. Keep the client's 32 KiB experimental limit separate from server policy.

Check line and multibyte boundaries, tight response budgets, dirty targets, oversized definitions and full debug against control. Require a saved read on a fresh exact lookup with unchanged ranking and no graph lookup. Reject expansion if it drops evidence or breaks continuation. Leave the [grouped excerpt](../../packages/mcp/src/core/search-evidence-composer.ts) at 60 lines / 4,096 bytes until a separate comparison justifies expanding ordinary search hits.

### 4.1B.4 — Selective relationships

[Test relationship intent](batch-4-neon-experiments-2026-12-13.md#41b4--selective-relationships) against source alone. The prototype used a 4 KiB subset of one-hop calls with cross-file callees. Check what it omits against the [full graph path](../../packages/mcp/src/core/relationship-backed-call-graph.ts), including confidence, call-site provenance and same-file edges. Retain a useful follow-up whenever the subset leaves a gap. Defer a new public option and any change to `call_graph`. Carry verified relationship gaps into 4.2.

### Remaining checks

**4.1C — Conditional.** Investigate exact-registry work on prose and cold symbol reads separately only if traces reproduce the cost. Keep those paths unchanged in 4.1B.

**4.1D — Combined check.** After [independent replay](batch-4-neon-experiments-2026-12-13.md#3-verify-independently-before-implementation), compare surviving changes alone and together on fresh agent tasks. Verify correct answers and actual stopping behavior. Coordinate with [Batch 3.7](batch-3-runtime-and-native-query-2026-12-13.md#37--first-candidate-result-13-december). Run one heavy workload at a time and retain the 3.7 production adoption gate.

## Workstreams in decision order

Start with **4.1 and 4.3 together**. Pull in 4.2 only for a relationship that would have changed the answer. The rest are options selected by observed failures. Each row ends when its question is answered.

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
