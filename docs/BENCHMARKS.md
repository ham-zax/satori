# Satori benchmarks

These runs measure different tasks and use specific repository snapshots, runtime builds, and hardware. Use each result with the method and limits in its linked evidence.

## Agent discovery

### November 30, 2026 (Streams 1–3 default-on, `6acfa636`, Pi `1.7.0`)

Paired run using Pi `1.7.0` with DeepSeek V4.1 Flash (`max` thinking) comparing 100% local offline Satori (`Potion-code-16M-v2` + `LanceDB` + `LateOn-Code-edge` on CPU, `MCP_ENABLE_WATCHER=true`) against guarded native `grep`/`find`/`read` across 3 alternating runs per arm per task (`runExactRegistryFastPath` span `235–706`, `runSearchFrontDoor` span `207–345`), plus 3 Satori runs on `known-exact-small-target` (`projectCallGraphEvidence` `288–342`). Times and token counts are all-run medians within each task.

| Task | Arm | Strict v4 Pass | Total input tokens | Reasoning tokens | Tool calls | Source call | Wall time |
|---|---|---:|---:|---:|---:|---:|---:|
| `unknown-freshness-reuse` | Native | 1/3 | 121,979 | 4,408 | 26 | 15 [14–22] | 130.8 s |
| | **Satori (offline)** | **3/3** | **56,300 (-53.8%)** | **2,030 (-53.9%)** | **6 (-76.9%)** | **2 [2–4]** | **75.6 s (-42.2%)** |
| `known-exact-target` | Native | 1/3 | 83,324 | 3,586 | 19 | 6 [5–8] | 105.6 s |
| | **Satori (offline)** | **3/3** | **55,687 (-33.2%)** | **2,140 (-40.3%)** | **7 (-63.2%)** | **1 [1–1]** | **74.9 s (-29.1%)** |
| `known-exact-small-target` | **Satori (offline)** | **3/3** | **32,751** | **913** | **4 [2–5]** | **1 [1–1]** | **34.6 s** |

Across the paired tasks, Satori passed **6 of 6** strict v4 runs (`9/9` including the small target) vs **2 of 6** for native search. Exact symbol lookups delivered verified owner source on **Call 1 (6/6 runs)**, while `unknown-freshness-reuse` surfaced `runSearchFrontDoor` in Call 1's top 5 results and opened its source on **Call 2 [2–4]** (vs Call 15 [14–22] native). Across both paired tasks, Satori reached the target on **Call 1** and owner source at a median of **Call 1.5**. Combined paired medians: **6.5 vs 21 calls (-69.0%)**, **56.0k vs 121.7k input tokens (-54.0%)**, **2,085 vs 3,997 reasoning (-47.8%)**, and **75.3 s vs 115.7 s wall time (-34.9%)**. See the [November 30 refresh report](improvements/homepage-benchmark-refresh-2026-11-30.md).

### November 23, 2026 baseline (`1dca4466`, Pi `1.6.0`)

The November 23, 2026 paired run used Claive and Pi `1.6.0` with DeepSeek V4.1 Flash at `xhigh`. It compared offline Satori with guarded native search on the same two frozen tasks, three alternating runs per arm per task. The Satori arm started with a warm local index and a harness-supplied first query. Times and token counts are all-run medians within each task.

| Task | Arm | Strict v4 Pass | Total input tokens | Reasoning tokens | Tool calls | Source call | Wall time |
|---|---|---:|---:|---:|---:|---:|---:|
| `unknown-freshness-reuse` | Native | 0/3 | 201,905 | 6,975 | 25 | 24 [16–26] | 151.4 s |
| | **Satori (offline)** | **3/3** | **37,549 (-81.4%)** | **1,571 (-77.5%)** | **5 (-80.0%)** | **2 [2–2]** | **58.2 s (-61.6%)** |
| `known-exact-target` | Native | 2/3 | 77,784 | 2,504 | 13 | 3 [3–3] | 73.5 s |
| | **Satori (offline)** | **3/3** | **72,022 (-7.4%)** | **1,257 (-49.8%)** | **9 (-30.8%)** | **2 [2–2]** | **52.3 s (-28.8%)** |

Across both tasks, Satori passed 6 of 6 strict v4 runs and the native arm passed 2 of 6. The results apply to this harness and task set. The [full v4 report](improvements/agent-discovery-benchmark-2026-11-23.md) includes passing-only medians and limitations. The [earlier v3 report](improvements/agent-discovery-benchmark-2026-10-26.md) used a different setup.

## Reranking

### November 30, 2026 (45 queries across 3 repos, `production_watcher`, `6acfa636`)

Measured on `6acfa636` under the default `production_watcher` mode (`MCP_ENABLE_WATCHER=true`) with isolated per-repo state roots across **45 behavioral queries** (15 each on Go `trufflehog`, TS/TSX `tessera`, and Python/Rust `claive`), zero failed queries, zero stale reads, and 3 clean-timing repeats per arm.

| Reranker | Hit@1 (45q) | Top-3 (45q) | Hit@5 (45q) | MRR@10 | Novel-query p50 | Clean warm p50 | Voyage tokens |
|---|---:|---:|---:|---:|---:|---:|---:|
| None (Potion + BM25 only) | 42.2% (19/45) | 82.2% (37/45) | 84.4% (38/45) | 0.613 | 206 ms | **102 ms** | 0 |
| **LateOn (local CPU, default)** | **80.0% (36/45)** | 86.7% (39/45) | 91.1% (41/45) | **0.843** | **693 ms** | 162 ms | 0 |
| Voyage `rerank-3` | 82.2% (37/45) | **95.6% (43/45)** | **97.8% (44/45)** | 0.891 | 1,047 ms | 896 ms | 971,580 |
| **Voyage `rerank-3-lite` (Voyage default)** | **84.4% (38/45)** | 93.3% (42/45) | **97.8% (44/45)** | **0.893** | 1,036 ms | 888 ms | 970,937 |

In a companion 30-sample warm latency probe on `satori` (`production_watcher`, `offline-none`), exact symbol lookup with verified Call-1 source hydration (`30/30`) measured **`11.4 ms` p50** (`13.2 ms` p95) and fast non-reranked search measured **`62.5 ms` p50** (`109.4 ms` p95). See the [November 30 refresh report](improvements/homepage-benchmark-refresh-2026-11-30.md).

The earlier November 26 comparison (`@satori-code/mcp@0.14.1`, watcher disabled) measured 30 behavior questions across Tessera and Claive (`12/30` none → `19/30` LateOn @ `2.69 s` → `25/30` Voyage `rerank-3` → `28/30` Voyage `rerank-3-lite`). [November 26 reranker benchmark](improvements/reranker-local-repos-benchmark-2026-11-26.md)

An earlier tuning run used 36 owner-finding tasks across six repositories and measured the effect of adding LateOn at a candidate depth of 32. The [evidence and limits](evidence/lateon-quality-20260804/) describe the tuning set and the projection used in that run.

| Stack | Owner at 1 | Owner at 3 | MRR |
|---|---:|---:|---:|
| Potion + BM25 + exact | 0.19 | 0.36 | 0.29 |
| + LateOn reranking (depth 32) | **0.39** | **0.64** | **0.50** |

A separate [named-symbol comparison](improvements/reranker-owner-investigation.md) went from 4 to 13 first-ranked owners across 19 questions when LateOn and definition fusion were enabled. Both arms found 15 owners in the top 10.

The following comparison used 28 plain-language questions across React, Polars, and FlatBuffers with the same Potion index. Each row has three runs. Times cover the reranking phase on one WSL2 laptop, including network latency for Voyage.

| Reranker | Right answer first | In top 5 | In top 10 | MRR | Rerank median |
|---|---:|---:|---:|---:|---:|
| LateOn (local, default) | 13/28 | 22/28 | 24/28 | 0.566 | 2.58 s |
| Voyage `rerank-3-lite` (Voyage default) | 23/28 | 27/28 | 27/28 | 0.881 | 1.03 s |

The comparison used build `fb125738`. A later behavior-term change was measured with Voyage `rerank-3` and moved one case to rank 1. The `rerank-3-lite` row is from the earlier build. For setup and data handling, see [choosing a reranker](REFERENCE.md#choosing-a-reranker).

### Alternative query terms

This tuning set used 46 questions across React, Polars, and FlatBuffers. Grounded terms helped with vocabulary that differed from the wording of the question. Terms taken from unrelated queries served as a stress test.

| `alt_terms` | Owner at 1 | Owner in top 10 | Median request |
|---|---:|---:|---:|
| None | 8 | 16 | 2.7 s |
| The agent's own guesses | **16** | **34** | 2.9 s |
| Another question's guesses (stress test) | 1 | 8 | 2.8 s |

See the [run details and label corrections](improvements/agent-alt-terms-definition-discovery.md).

### Local reranker performance

The offline React run reported 178 ms median retrieval on a 6,918-file index before reranking. In a separate WSL2 run on a Ryzen 7 3800X with 15 logical CPUs visible, an adaptive pool reduced median reranking time and used more memory.

| Measurement | One session (1 × 8 threads) | Adaptive pool (4 × 2) |
|---|---:|---:|
| Rerank 64 candidates (median of 3 runs) | 1.86 s | **1.22 s** |
| Plain-English question to ranked owners (46 questions, median) | 2.63 s | **2.24 s** |
| Rerank phase of those requests (median) | 2.12 s | **1.68 s** |
| Peak reranker memory | 0.53 GB | 1.64 GB |

## Satori versus codebase-memory-mcp

Five pinned repositories, two sequential runs each, measured on the same machine with [`scripts/bench-vs-cbm.mjs`](../scripts/bench-vs-cbm.mjs). Satori used build `3a438a96` with offline Potion, LanceDB, and LateOn. Codebase Memory used version 0.11.0. The ranges span two runs, with 20 unique called functions per repository.

| Repository | System | Full index | Symbol lookup (p50) | Callers (p50) | One-file edit |
|:---|:---|---:|---:|---:|---:|
| **satori** (TypeScript) | **Satori** | 42–46 s | **11 ms** | 21–24 ms | **13 s** |
| | CBM 0.11 | **20 s** | 29–30 ms | **20 ms** | 13 s |
| **trufflehog** (Go) | **Satori** | 42–55 s | 22–23 ms | 29–30 ms | **19 s** |
| | CBM 0.11 | **8.9–9.2 s** | **17–18 ms** | **15 ms** | 24–32 s |
| **ripgrep** (Rust) | **Satori** | 5.8 s | **8–9 ms** | 136–146 ms | 3.3 s |
| | CBM 0.11 | **2.8–2.9 s** | 13 ms | **13 ms** | **2.1–2.2 s** |
| **kotlinpoet** (Kotlin) | **Satori** | 5.9–6.7 s | **8.6–8.9 ms** | 171–172 ms | 3.3–3.4 s |
| | CBM 0.11 | **2.7–2.8 s** | 13 ms | **12.7 ms** | **2.1–2.2 s** |
| **fastapi-template** (Python + TS) | **Satori** | 5.9–8.0 s | **7.6–8.0 ms** | 189–192 ms | 3.9–4.0 s |
| | CBM 0.11 | **2.2 s** | 12.5 ms | **12.3 ms** | **2.0 s** |

Satori found a same-name definition in the defining file for 80–100% of sampled lookups. Its outlines covered 76–100% of Codebase Memory’s definitions across 30 sampled files per repository. Peak indexing RSS was 1.9–3.8 GB for Satori’s process tree and 0.1–1.7 GB for the Codebase Memory daemon. See the [committed results](evidence/benchmarks/2026-10-01.json) for the run data.
