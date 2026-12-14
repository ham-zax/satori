# Whole-file identifier postings on MCP, 14 December 2026

## Decision and provenance

The candidate (`681825fa`) is **GO for release**. Whole-file identifier
postings retain large warm exact-reference and change-impact gains after the
synchronization hash-reuse repair, pass 26/26 normalized output equivalence
checks against `8adb9de2`, pass the full workspace suite and package-graph
checks, and handle both Native upgrades and legacy LanceDB migration cleanly. No
further identifier-postings optimization is warranted before shipping.

The Stage 5 tables below preserve Neon's initial prototype benchmark on the
pre-repair checkout. The disposable `qualify-mcp.mjs`, `supplement.mjs` and raw
trials under `/tmp/neon-stage5` were removed. That run was not replayed verbatim;
exact target lists, WebHarness revision, process-tree sampling scope and
per-trial outputs are unavailable. Post-repair verification, package-graph
checks, upgrade/migration qualification and a fresh two-repository benchmark on
committed `681825fa` are recorded separately below.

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

Post-repair verification on `681825fa` passed `pnpm run check`, clean build,
the workspace suite (`3,597 passed, 6 skipped`), and sequential MCP and CLI
packed smoke tests. The sync regression also restores the refreshed checkpoint
and verifies that the next unchanged scan hashes zero files.

## Post-repair release qualification (`681825fa`)

Independent post-repair checks, benchmark comparisons against `8adb9de2`
(`origin/master`), and disposable-home migration tests ran on committed
`681825fa` (`@satori-code/core@0.18.0`, `@satori-code/mcp@0.19.0`,
`@satori-code/cli@0.16.0`). The disposable `/tmp/satori-final.mbTrF17V`
workspace was removed after collecting results.

### Package graph and repository gates

- `pnpm run release:check:packed`: valid (`@satori-code/core@0.18.0`,
  `@satori-code/mcp@0.19.0`, and `@satori-code/cli@0.16.0` unpublished; packed
  edges `mcp → core@0.18.0` and `cli (managed) → mcp@0.19.0, core@0.18.0`).
- `pnpm run test:scripts`: `738 passed` across 54 files.
- `pnpm -C packages/mcp docs:check` and `manifest:check`: up to date.

### Post-repair MCP benchmark (`8adb9de2` → `681825fa`)

Latency values are milliseconds (baseline → candidate). Warm symbol, graph,
`detect_changes`, single-edit sync, `editedRefs`, and `rescan` entries are
medians of 3 warm trials; `create` and `first refs` are single trials (`n=1`).
Normalized JSON output comparison across `first`, `refs0–2`, `graph0–2`,
`impact0–2`, and `editedRefs0–2` matched **26/26** files identically across both
repositories after stripping `publicationId`, timestamp fields, and
`relationshipManifestSha256`.

| Workload | WebHarness | Satori |
|---|---:|---:|
| `create` (`n=1`, ms) | 8,589 → 9,045 | 58,415 → 75,829 |
| `first refs` (`n=1`, ms) | 554 → 91 | 1,406 → 109 |
| Warm `find_references` (ms) | 534 → 71 | 1,479 → 82 |
| Warm `call_graph` (ms) | 62 → 53 | 91 → 52 |
| Warm `detect_changes` (ms) | 1,334 → 864 | 4,265 → 2,551 |
| Single-edit sync (ms) | 3,746 → 3,588 | 21,522 → 18,121 |
| Edited `find_references` (ms) | 534 → 50 | 1,340 → 105 |
| Rescan after edit (ms) | 845 → 847 | 1,727 → 1,898 |
| Peak MCP main RSS / PSS (MB) | 353 / 309 → 327 / 280 | 562 / 512 → 556 / 511 |
| `identifier-postings.v1.bin` size | 0 → 816,842 B (0.78 MiB) | 0 → 4,133,642 B (3.94 MiB) |
| Publications directory size | 8.4M → 9.2M | 38M → 42M |

Methodology and scope limits:

- Arms ran sequentially (`new webharness`, `new satori`, `base webharness`,
  `base satori`) rather than interleaved, with system load drifting upward across
  the Satori runs (WebHarness new `1.71/2.69/3.75`→`2.05/2.69/3.71`, base
  `1.74/2.8/3.82`→`1.71/2.69/3.75`; Satori new `2.05/2.69/3.71`→`4.94/4.95/4.51`,
  base `4.94/4.95/4.51`→`6.92/6.24/5.13`). Warm 3-trial medians are the
  reliable signal.
- The single-trial Satori `create` delta (`+29.8%`) ran candidate first on a cold
  filesystem cache and baseline second on a warm cache. In the earlier
  3-trial alternating Stage 5 run, full-index median overhead was `+4.1%` on
  Satori and `+6.0%` on WebHarness. Index-construction cost is directionally
  higher, with exact steady-state magnitude deferred to alternating trials.
- Peak RSS/PSS covers the MCP main process only (excluding mutation-index
  workers and Potion helpers).
- Fresh benchmark clones recorded safe capture-time witnesses, so these timings
  do not measure first-sync rehashing overhead on upgraded legacy checkpoints.
- No new cancellation experiment ran; Stage 5's `~60 s` completion interval in
  both arms remains unattributed and pre-existing in `8adb9de2`.

### Upgrade and migration qualification

Tests ran in a sandboxed disposable `HOME` on a 2-line TypeScript fixture.
Because `0.18.0`/`0.19.0`/`0.16.0` are unpublished, candidate activation used the
local build via `scripts/install-local-mcp-runtime.mjs --no-build` rather than
an npm-packed install; packed dependency resolution was verified separately via
`release:check:packed`.

- **Legacy LanceDB migration (published `@satori-code/mcp@0.18.0` / `@satori-code/core@0.17.0`):**
  1. Legacy runtime indexed the fixture with `VECTOR_STORE_PROVIDER=LanceDB`
     (publication `8a3ff2fa-3c1a-4984-8427-dd4693dbf818`, 2 references verified).
  2. `executeManagedRuntimeUpgrade` rejected in-place upgrade as designed
     (`Managed launcher uses unsupported VECTOR_STORE_PROVIDER=LanceDB; Satori uses the native vector store. Reinstall with npx -y @satori-code/cli@latest install and reindex your repositories.`),
     leaving launcher and Codex config SHA-256 digests unchanged.
  3. Two disposable-harness prep errors triggered fail-closed refusals cleanly
     without corrupting config or runtime state:
     - Shorthand `command = <launcher>` in Codex config (instead of the real
       managed form `command = node, args = [<launcher>]`) failed with
       `Refusing to overwrite unmanaged Satori config in <home>/.codex/config.toml. The existing mcp_servers.satori entry uses a custom command or URL instead of this home's Satori launcher. Keep it, or explicitly remove that entry before retrying.`
     - Copying host `~/.satori/mcp-runtime` also copied a live `.leases` lock
       pointing at the host PID and failed activation with
       `Cannot safely activate a Satori runtime while managed launcher leases are unverified: Live managed runtime lease points outside the runtime store: <home>/.satori/mcp-runtime/.leases/<id>.json.`
  4. After normalizing the disposable Codex config and clearing only the copied
     disposable lease (leaving host `~/.satori` untouched), `install-local-mcp-runtime.mjs --no-build --client codex --no-skill`
     passed MCP preflight, activated a `Native` launcher, preserved
     `model = "preserve-setting"`, reindexed (`a50154d1-3ede-4af8-b884-44de85537e62`),
     served `search_codebase` and `find_references`, completed edit/sync
     (`b8963a0f-91b5-49f8-8290-801f9ab498af`, emitting `identifier-postings.v1.bin`,
     274 B) and rescan, and left the legacy `lancedb` directory untouched.
- **Native upgrade compatibility (`8adb9de2` → `681825fa` on shared state):**
  1. Baseline indexed the fresh fixture (`e66bb419-7399-4fce-a5c4-072dc065e4d9`,
     2 references).
  2. Candidate opened and reused the existing Native publication (`reused=true`)
     and served `find_references` cleanly via source fallback before any reindex.
  3. Edit/sync produced generation `90419a8f-7899-47a2-8883-b30ab7bac1ee` (3
     references), and explicit `reindex` built `identifier-postings.v1.bin`
     (`db2adad8-d017-48f5-b8bb-46032484269e`, 3 references).

### Independent review error and caveat disposition

Independent review confirmed **GO for release** on `681825fa`. None of the
surfaced errors or caveats represent a defect in the release candidate:

- **Prior P0 code defects:** All resolved before commit `681825fa` (query and
  synchronization capture-time freshness witnesses, optional artifact `EIO`
  handling, and oversized-file coverage parity).
- **Disposable migration refusals:** The `LanceDB` upgrade rejection is by
  design, and the two installer errors (`Refusing to overwrite unmanaged Satori config ...`
  and `Live managed runtime lease points outside the runtime store`) were
  harness-prep artifacts verifying fail-closed protection.
- **Benchmark caveats (`create` `+29.8%`, `~60 s` cancellation completion):**
  Deferred as non-blocking post-release follow-ups (`n=1` cold-cache ordering and
  pre-existing `8adb9de2` cancellation behavior).
- **Qualification runner note:** An external parent-thread `"Usage limit reached"`
  failure interrupted only the orchestrating Codex session after the benchmark
  and qualification subagent had already completed cleanly.

## Follow-up priorities (post-release)

| Priority | Investigation | Reason |
|---|---|---|
| P1 | `file_outline` and symbol-context profiling | Remaining impact-analysis bottleneck |
| P1 | Cancellation acknowledgement | Unresolved ~60-second completion interval |
| P2 | Index construction overhead | Establish actual cost through alternating trials |
| P2 | Legacy checkpoint rehash cost | Quantify first-sync overhead after upgrade |
| P2 | Large-repository and multi-root memory | Validate scaling beyond 1,600 files |
| P3 | Identifier storage redesign | Not currently justified |
