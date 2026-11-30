# Homepage benchmark refresh (Streams 1–3 default-on & `production_watcher`), 30 November 2026

Date: 2026-11-30
Revision under test: `6acfa636` (`9913e45d` Streams 1–3 default-on + steering/`SKILL.md`/`readOnlyHint` alignment; `@satori-code/core@0.15.0`, `@satori-code/mcp@0.16.0`, `@satori-code/cli@0.13.0`)
Host: WSL2 Linux x64, AMD Ryzen 7 3800X (8C/16T), 9.7 GiB RAM, Node `v24.19.0`.
Transient raw artifacts: `/tmp/satori-homepage-bench-20261130/{tier1/summary-r2.json,live-latency/exact-latency-summary.json,reranker-45/*/results.json}`.

## Executive summary

Re-measured the three homepage benchmark suites against commit `6acfa636` with zero protocol mixing:

1. **Multi-repo reranker shootout (`production_watcher`, 45 queries across Go `trufflehog`, TS/TSX `tessera`, Python/Rust `claive`, 3 clean-timing repeats per repo/arm, 0 failed, 0 stale):**
   - **Local `LateOn-Code-edge` (default, offline):** jumped to **`80.0%` (`36/45`) Hit@1** (`39/45` Top-3, `41/45` Top-5, MRR **`0.8433`**, `12/15` on all three repos) at **`693 ms`** novel-query full-debug p50 (`162 ms` repeat-warm clean p50) and `0` API tokens — up from `63.3%` (`19/30`) / `2.69 s` on Nov 26 (**+16.7 pp Hit@1 on the same 30 `tessera`+`claive` queries and 3.9× faster**).
   - **Voyage `rerank-3-lite` (opt-in, online):** **`84.4%` (`38/45`) Hit@1** (`42/45` Top-3, `44/45` Top-5, MRR **`0.8926`**, `15/15` on `claive`), `1,036 ms` novel-query p50 (`888 ms` clean p50), `970,937` tokens across 45 queries.
   - **Voyage `rerank-3` (opt-in, online):** **`82.2%` (`37/45`) Hit@1** (`43/45` Top-3, `44/45` Top-5, MRR **`0.8907`**), `1,047 ms` novel-query p50 (`896 ms` clean p50), `971,580` tokens.
   - **None (Potion + BM25 only):** **`42.2%` (`19/45`) Hit@1** (`37/45` Top-3, `38/45` Top-5, MRR **`0.6132`**), **`102 ms`** clean warm p50 (`63–282 ms` across the three repos; `206 ms` full-debug p50).
2. **Warm single-repo latency probe (`satori`, 30 samples per workload, `production_watcher`, `offline-none`):**
   - **Exact symbol lookup (with verified Call-1 inline source hydration, `30/30` hydrated):** **`11.4 ms` p50** (`13.2 ms` p95, `10.4 ms` min).
   - **Fast semantic + keyword search (no rerank):** **`62.5 ms` p50** (`109.4 ms` p95, `51.9 ms` min).
   - **Quoted exact literal (`"..."`):** `2,196 ms` p50 (`2,349 ms` p95, `30/30` hits) — functional and accurate, flagged for future latency optimization rather than marketed as a speed claim.
3. **Paired Agent Discovery (protocol v4, Pi `1.7.0`, `opencode2api/deepseek-v4.1-flash-free`, thinking `max`, 15 runs: 12 paired + 3 `known-exact-small-target`):**
   - **Satori passed `9/9` (`6/6` paired vs `2/6` native, `100%` vs `33.3%`)**, located the target on **Call 1 across all `9/9` runs**, and delivered verified owner source on **Call 1 across `6/6` exact-symbol runs** (`known-exact-target` + `known-exact-small-target`). On conceptual `unknown-freshness-reuse`, Call 1 surfaced `runSearchFrontDoor` in the top 5 (rank 4, with Stream 2 `sourceExcerpt` attached to rank 1 `TrackedRootReadiness`) and opened `runSearchFrontDoor` source on **Call 3 `[3–4]`** (vs Call 15 `[14–22]` native).
   - On `unknown-freshness-reuse` (Satori vs Native medians): **`3/3` vs `1/3`**, **`6` vs `26` calls (`-76.9%`)**, owner source on Call **`3` vs `15`**, **`56,300` vs `121,979` input tokens (`-53.8%`, `2.2×`)**, **`2,030` vs `4,408` reasoning tokens (`-53.9%`)**, **`75.6 s` vs `130.8 s` wall time (`-42.2%`)**, **`38.1 KB` vs `70.7 KB` visible bytes (`-46.1%`)**.
   - On `known-exact-target` (span updated to `235–706` via `working-tree-task-keys.json`): **`3/3` vs `1/3`**, **`7` vs `19` calls (`-63.2%`)**, source on Call **`1` vs `6`**, **`55,687` vs `83,324` input tokens (`-33.2%`)**, **`2,140` vs `3,586` reasoning (`-40.3%`)**, **`74.9 s` vs `105.6 s` (`-29.1%`)**.
   - On `known-exact-small-target` (Satori): **`3/3`**, **`4` calls** (r2 finished in **`2` calls / `20,931` input tokens**), **`32,751` input tokens**, **`34.6 s`** wall time, **`18.4 KB`** visible bytes (improved over Nov 25's `5` calls / `33,340` tokens / `46.7 s` / `22.5 KB`).
   - **Trace friction surfaced & fixed:** Flash sent camelCase `startLine`/`endLine` to `read_file` (which declares snake_case `start_line`/`end_line`), causing 2 wasted validation retries on `known-exact-target-r3-satori` (`11` calls / `139.3k` tokens) and 1 retry on `unknown-freshness-reuse-r1-satori`. Fixed after this benchmark via schema-driven input normalization (`packages/mcp/src/tools/input-normalization.ts`).
4. **Local model footprint on disk (`du -sh ~/.satori/models/*`):**
   - **`101 MB`** local models (`69 MB` `LateOn-Code-edge` + `32 MB` `potion-code-16M-v2`) + **`123 MB`** extended language extractors (101 languages).

---

## 1. Multi-Repo Reranker Benchmark (45 queries, `production_watcher`, local runtime)

Command (run per arm on isolated per-repo state roots in `/tmp/satori-homepage-bench-20261130/reranker-state-r2`):

```bash
node evals/reranker-benchmark/run.mjs \
  --freshness-mode production_watcher \
  --runtime-mode local \
  --model-root /home/hamza/.satori/models \
  --repos trufflehog,tessera,claive \
  --arms <arm> \
  --clean-timing-repeats 3 \
  --state-root /tmp/satori-homepage-bench-20261130/reranker-state-r2 \
  --out /tmp/satori-homepage-bench-20261130/reranker-45/<arm>
```

### Overall 45-Query Results (`trufflehog` 15 + `tessera` 15 + `claive` 15)

| Arm | Hit@1 | Strict Hit@1 | Hit@3 | Hit@5 | MRR@10 | Novel-Query p50 (`debug`) | Repeat-Warm p50 / p95 (`clean`) | Failed / Stale | Voyage Tokens |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **None** (Potion + BM25) | 42.2% (19/45) | 37.8% (17/45) | 82.2% (37/45) | 84.4% (38/45) | 0.6132 | 206 ms | **102 ms** / 305 ms | 0 / 0 | 0 |
| **LateOn-Code-edge** (local CPU, default) | **80.0% (36/45)** | **80.0% (36/45)** | 86.7% (39/45) | 91.1% (41/45) | **0.8433** | **693 ms** | 162 ms / 364 ms | 0 / 0 | 0 |
| **Voyage `rerank-3`** (opt-in) | 82.2% (37/45) | 82.2% (37/45) | **95.6% (43/45)** | **97.8% (44/45)** | 0.8907 | 1,047 ms | 896 ms / 1,333 ms | 0 / 0 | 971,580 |
| **Voyage `rerank-3-lite`** (Voyage default) | **84.4% (38/45)** | **84.4% (38/45)** | 93.3% (42/45) | **97.8% (44/45)** | **0.8926** | 1,036 ms | 888 ms / 1,403 ms | 0 / 0 | 970,937 |

### Per-Repository Breakdown

| Arm | `trufflehog` (Go, 15q) | `tessera` (TS/TSX, 15q) | `claive` (Py/Rust, 15q) | Same 30q (`tessera` + `claive`) |
|---|---|---|---|---|
| **None** | `4/15` (MRR `0.522`, clean `63 ms`) | `9/15` (MRR `0.731`, clean `282 ms`) | `6/15` (MRR `0.587`, clean `102 ms`) | `50.0%` (`15/30`), MRR `0.659` |
| **LateOn** | **`12/15`** (MRR `0.813`, debug `593 ms`) | **`12/15`** (MRR `0.833`, debug `817 ms`) | **`12/15`** (MRR `0.883`, debug `653 ms`) | **`80.0%` (`24/30`)**, MRR `0.858` |
| **Voyage `rerank-3`** | `12/15` (MRR `0.850`, debug `889 ms`) | `11/15` (MRR `0.856`, debug `1,143 ms`) | `14/15` (MRR `0.967`, debug `1,047 ms`) | `83.3%` (`25/30`), MRR `0.911` |
| **Voyage `rerank-3-lite`** | `12/15` (MRR `0.839`, debug `889 ms`) | `11/15` (MRR `0.839`, debug `1,345 ms`) | **`15/15`** (MRR `1.000`, debug `988 ms`) | `86.7%` (`26/30`), MRR `0.919` |

*Timing note:* `debug` p50 measures novel queries on a fresh cold-query cache (`debugMode="full"`). `clean` p50 repeats the same 15 queries 3 times without debug output; for LateOn, we report the conservative **`693 ms` novel-query p50** on the homepage rather than the `162 ms` repeat-warm median.

---

## 2. Paired Agent Discovery (Protocol v4, Pi `1.7.0`, DeepSeek V4.1 Flash `max`)

- **Tasks & Oracle:** `evals/agent-discovery/evaluator-tasks.json` with `working-tree-task-keys.json` (`runExactRegistryFastPath` span `235–706`, `runSearchFrontDoor` span `207–345`) plus `evaluator-tasks-exploratory.json` (`projectCallGraphEvidence` span `288–342`), all verified via `validateTaskKey` prior to execution.
- **Guard & Runtime:** Pi `1.7.0` with v4 guard extension (`evals/agent-discovery/opencode-guard.mjs` rules: production scope only, 24-call budget, `limit <= 200`, `.test.ts` stripped, 32,768-byte cap); isolated warm offline Satori shared runtime (`Potion-code-16M-v2` + `LanceDB` + `LateOn-Code-edge` on CPU, `MCP_ENABLE_WATCHER=true`).

### Median Summary

| Task | Arm | Strict v4 Pass | Tool Calls (med) | First Target / Source Call | Input Tokens (med) | Reasoning Tokens (med) | Wall Time (med) | Visible Bytes (med) |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| `unknown-freshness-reuse` | Native | 1/3 | 26 | — / 15 | 121,979 | 4,408 | 130.8 s | 70,699 B |
| `unknown-freshness-reuse` | **Satori (offline)** | **3/3** | **6 (-76.9%)** | **1 / 2** *(range 2–4)* | **56,300 (-53.8%)** | **2,030 (-53.9%)** | **75.6 s (-42.2%)** | **38,091 B (-46.1%)** |
| `known-exact-target` | Native | 1/3 | 19 | — / 6 | 83,324 | 3,586 | 105.6 s | 54,631 B |
| `known-exact-target` | **Satori (offline)** | **3/3** | **7 (-63.2%)** | **1 / 1** | **55,687 (-33.2%)** | **2,140 (-40.3%)** | **74.9 s (-29.1%)** | **42,459 B (-22.3%)** |
| `known-exact-small-target` | **Satori (offline)** | **3/3** | **4** *(range 2–5)* | **1 / 1** | **32,751** *(r2: 20,931)* | **913** | **34.6 s** | **18,354 B** |
| **Combined paired (6/arm)** | **Satori vs Native** | **6/6 vs 2/6** | **6.5 vs 21 (-69.0%)** | **1 / 1.5** | **55,994 vs 121,717 (-54.0%)** | **2,085 vs 3,997 (-47.8%)** | **75.3 s vs 115.7 s (-34.9%)** | **41,080 vs 54,811 B (-25.1%)** |

### Explicit Limits

1. **No protocol mixing:** This run uses Pi `1.7.0` and target revision `6acfa636` (where `runExactRegistryFastPath` spans 472 lines `235–706` vs 434 lines `227–660` on Nov 23). Keep Nov 23 (Pi `1.6.0`, `1dca4466`) and Nov 30 (Pi `1.7.0`, `6acfa636`) tables separate.
2. **Pre-normalization casing retries:** `known-exact-target-r3-satori` incurred 2 `read_file` schema retries (`startLine`/`endLine` instead of `start_line`/`end_line`) and `unknown-freshness-reuse-r1-satori` incurred 1 retry. Those retries are included honestly in the medians above rather than filtered out.
3. **Sample size:** 3 alternating repetitions per task on one TypeScript repository (`satori`); results reflect this harness and task set.
4. **Owner-source replay.** In the three Satori unfamiliar-owner traces, the first read containing the pinned declaration body was call 4, 2, and 2 respectively. The exact-target traces supplied a verified partial owner span on call 1. The legacy runner could credit mentions in the wrong source, and the native source milestones above still use its original output. Use the checked-in `ergonomics-scorer.mjs` and the registered evidence requirements for new first-sufficient-evidence comparisons.
