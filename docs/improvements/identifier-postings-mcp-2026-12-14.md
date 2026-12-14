# Whole-file identifier postings on MCP, 14 December 2026

## Decision and provenance

The reported gain is largest for warm exact references. Historical change analysis
also improved on both repositories. These results support retaining the prototype
for correctness review. They do not establish release readiness or the benefit of
another index.

Source is Neon's Stage 5 report supplied in the review conversation. The disposable
`qualify-mcp.mjs`, `supplement.mjs` and raw trials under `/tmp/neon-stage5` were
removed. The tables preserve reported medians. The benchmark was not rerun during
review. Exact target lists, WebHarness revision, process-tree sampling scope and
per-trial outputs are unavailable.

- Baseline was `8adb9de2e72965a00834efb3e3cc3d6c4ac4ad6b`. The candidate was the
  uncommitted identifier-postings implementation with capture-time and EIO fixes.
  Both include the earlier trace changes. The proposed third arm `adb1acc8` was absent.
- At review, SHA-256 of `git diff HEAD -- packages` was
  `dcbd0560826f70c38210ccac02967c311372e940c7e630fe75a15317ac67f053`.
  The separately untracked `packages/core/src/sync/source-stat-witness.ts` had SHA-256
  `5dc45c874aa2f1139b8116a5fe8882b66f210339b1e17baf2dfbff61b074c5cb`.
  These identify the reviewed checkout only. The timed build had no recorded digest.
- Three alternating trials per arm on disposable clones and state roots, real stdio
  MCP, offline Potion, `VECTOR_STORE_PROVIDER=Native`, `MCP_ENABLE_WATCHER=false`,
  `SATORI_SHARED_RUNTIME_DISABLE=1`. Cold means navigation wake. OS page cache state
  was uncontrolled. Three observations cannot characterize tail latency.
- WSL2, Ryzen 7 3800X, 16 logical CPUs, reported 10.43 GB RAM, Node 24.19.0.
  Load averages before and after WebHarness were 0.74/1.71/2.09 and 2.22/1.98/2.26,
  then 4.86/3.57/3.88 after Satori. WebHarness had 557 files (5.14 MiB),
  Satori 1,600 files (55.76 MiB).

## MCP latency

All values in milliseconds. Each pair shows baseline → candidate. Warm symbol
workloads used five targets, and trace used five pairs. Historical ranges refer
to each benchmark clone's HEAD.

| Workload | WebHarness | Satori |
|---|---:|---:|
| Cold rare find_references | 1261.8 → 695.5 | 2836.5 → 1329.2 |
| Cold call_graph | 1092.6 → 1077.1 | 4479.8 → 4105.8 |
| Cold detect_changes HEAD~1 | 2401.9 → 2008.2 | 7723.7 → 5722.7 |
| Warm rare find_references | 511.1 → 59.5 | 1307.4 → 72.5 |
| Warm common find_references | 519.9 → 125.0 | 1393.6 → 160.4 |
| Warm call_graph with source fallback | 82.6 → 68.5 | 143.3 → 61.7 |
| Warm call_graph from graph | 38.7 → 40.2 | 31.7 → 30.2 |
| Warm trace_path | 47.7 → 45.2 | 83.6 → 76.9 |
| Warm detect_changes HEAD~1 | 1215.0 → 788.3 | 3620.0 → 1576.0 |
| Warm detect_changes HEAD~3 | 1454.8 → 1077.7 | 5358.7 → 3092.1 |
| Warm detect_changes HEAD~5 | 1643.4 → 1286.3 | 4217.0 → 2804.8 |
| Warm detect_changes HEAD~10 | 1663.5 → 1318.8 | 4372.8 → 2960.9 |
| Controlled 1 seed | 114.3 → 118.4 | 1768.3 → 371.2 |
| Controlled 5 seeds | 294.9 → 298.0 | 2563.7 → 1254.8 |
| Controlled 20 edits | 1529.9 → 1313.4 | 4300.8 → 3145.1 |
| Controlled 50 edits | 3352.2 → 2999.4 | 7774.3 → 5670.4 |
| Follow-up find_references after cancelling HEAD~5 at 15 ms | 800.2 → 80.4 | 1450.4 → 144.4 |

The 20/50-edit cases reached 9/9 seeds on WebHarness and 6/5 on Satori.
The follow-up includes the faster reference request itself and cannot isolate
cancellation or lease-release latency. A separate review of the retained main
run (Pueue task 503) reported about 60 seconds to cancellation completion in
both arms. The reason for that interval is unresolved. No acknowledgement
speedup can be inferred from the supplemental follow-up. Small differences in either direction
are inconclusive. The graph fallback targets were common on WebHarness and rare
on Satori.

## Costs

Times are seconds with trial ranges in brackets. Memory and storage are MiB.
RSS/PSS pairs reflect the reported measurements.

| Metric | WebHarness | Satori |
|---|---:|---:|
| Full index | 8.37 [8.21–10.65] → 8.87 [8.01–18.56] | 66.71 [63.42–72.69] → 69.46 [68.32–75.05] |
| Sync one modification | 3.82 [3.72–4.25] → 4.06 [3.66–4.06] | 16.30 [15.24–17.06] → 16.06 [14.64–16.58] |
| Sync five modifications and two deletions | 4.39 [4.18–4.56] → 4.43 [4.24–4.61] | 18.75 [17.13–22.40] → 19.83 [17.42–22.74] |
| Full index peak RSS/PSS | 168.3/129.0 → 158.4/120.9 | 311.3/268.5 → 301.0/266.6 |
| One-edit sync peak RSS/PSS | 202.0/166.8 → 211.9/176.8 | 395.8/361.8 → 388.3/346.3 |
| Warm session RSS/PSS | 340.8/299.2 → 321.3/279.6 | 583.5/541.6 → 520.8/479.0 |
| Warm session peak RSS | 380.9 → 321.3 | 661.8 → 582.7 |
| Navigation directory | 4.97 → 5.75 | 28.64 → 32.57 |
| Generation directory | 5.20 → 6.00 | 29.34 → 33.33 |
| Identifier artifact | 0 → 0.779 | 0 → 3.931 |
| Warm session rchar | 842.0 → 621.2 | 4375.7 → 1089.5 |
| Warm session syscr (calls) | 230878 → 174429 | 440987 → 171201 |
| Rare find_references rchar | 8.88 → 3.83 | 55.90 → 1.16 |
| Common find_references rchar | 8.88 → 5.03 | 55.90 → 6.59 |

Linux process I/O counters include cached reads and other descriptors. They do
not count physical disk traffic or unique source files. The measurement ledger
did not cover all authorized reads. The generation directory excludes storage
outside that directory.

The candidate had 26,260 terms on WebHarness and 112,932 on Satori (one capped
file). Reported eligible checkpoint entries were 559/559 and 1615/1615,
respectively. Fresh edits and upgraded checkpoints may have much lower coverage.
Satori's isolated postings merge took 20.0 ms for one edit and 27.6 ms for five
edits and two deletions. The earlier map prototype took 92.6 ms for one edit.
Merge timings exclude durability and other publication work.

## Correctness and limits

Neon reported 86/86 response comparisons matching after volatile timing fields
were removed. Review independently reran 90 Core and 137 MCP tests, including
the capture-time query regressions and descriptor failure handling. These checks
do not cover all synchronization outcomes.

A separate review probe passed the real synchronizer scanner a simulated
same-tick checkpoint with the SHA-256 of `alpha();`, the current stat tuple for
`bravo();` and no safe capture timestamp. Ordinary scanning reused the stale
hash and hashed zero files. Forced hashing read one file and returned the correct
hash. This was controlled metadata simulation. After benchmarking, sync adopted
the same capture-time check as the query prefilters. The regression in
`sync-scan.test.ts` failed before the repair and now agrees with forced hashing
for both legacy and ambiguous observations. Safe observations still reuse hashes.
The timing tables above exclude the cost of rehashing uncertain files.

A missing base artifact stays absent across ordinary delta reuse. Existing
publications can fall back to source scans. A full reindex can populate postings
when within budget. Upgrade recovery, larger repositories, multiple roots,
LanceDB, the full workspace suite and packed release remain outside this run.

Post-repair verification on the working tree passed the workspace suite
(3,597 passed, 6 skipped), build, repository checks and sequential MCP and CLI
packed smoke tests. The sync regression also restores the refreshed checkpoint
and verifies that the next unchanged scan hashes zero files. These checks did
not repeat the latency trials or exercise an installed upgrade.
