# Native runtime memory and qualification, 29 November 2026

**Status (30 November 2026)** — The Linux x64 and ARM64 runtime milestone is
committed. Build, package, and lifecycle checks passed. The 24 registered paired
trials (including the candidate navigation snapshot) are complete: concurrency,
ranking parity, parked memory, and the live Voyage v6 lifecycle smoke pass,
but active PSS, warm latency, and ranked wake acceptance do not. Public release
remains held. Historical and final registered measurements
are distinguished to avoid mixing workload or artifact revisions.

## Summary of Delivered Improvements

In the Phase 1 single-root trial (`1747421f0e0786030d6a316b3f7ec724180dfa29`),
connected-idle PSS was 773.5 MiB and active peak PSS was 1,762.7 MiB. The committed
milestone delivers five structural changes and preserves search quality on the cases
verified so far.

1. **Prebuilt Rust native relay/broker (`packages/mcp/native/runtime-transport`):**
   Replaces permanent Node stdio relays and externally visible Node host election on
   eligible managed Linux x64/ARM64 offline sessions. The broker owns authenticated Unix
   attachment (`SO_PEERCRED`), immutable session policies, bounded 16 MiB transport
   buffers, two-phase drain/checkpoint/commit hibernation, private inherited `fd 3` engine
   lifecycle, subreaper process-group draining, opaque continuation custody, and
   continuous kernel `inotify` watch custody. Idle tabs attach and detach without waking
   a sleeping engine, terminal `engine.shutdown` drains cleanly even on dirty watch states,
   and engine spawn/broker failures record explicit error receipts.
2. **Clean-wake watcher handoff (`native-source-observation.ts`, `sync.ts`):**
   Reuses the broker's live `inotify` watch manifest on wake when a single-policy root
   parked clean with matching policy fingerprint and unbroken kernel watch parity,
   avoiding redundant directory re-enumeration and watch reinstallation.
3. **Read-only memory-mapped F16 Potion helper (`experiments/potion-l0-l1/src/mapped_model.rs`):**
   Maps `model.safetensors` read-only with FD-anchored metadata/digest witnesses and widens
   only accessed rows on stack scratch, moving the dual-implementation `model2vec-rs`
   parity witness to build/qualification time. Cuts Potion steady PSS from **~102 MiB →
   ~25–29 MiB** (`-72%`) with bit-identical vector output.
4. **Shared compact relationship adjacency (`packages/core/src/navigation/relationship-adjacency.ts`):**
   Replaces per-session full-graph hydration with publication-bound exact-endpoint
   adjacency indexes owned by `JsonNavigationStore`.
5. **Scoped active-memory controls (`native-engine-memory.ts`, `lateon-execution-plan.ts`):**
   Applies `MALLOC_MMAP_THRESHOLD_=131072` exclusively to the spawned Node native engine
   (cleared before child worker forks, never overriding explicit user tunables) and runs
   one `1×4t` LateOn encoder session in native mode, cutting LateOn PSS from
   **~560–746 MiB → ~294 MiB** (`-50% to -61%`).

## Measured Before/After Results (Ryzen 7 3800X, Linux x64, TruffleHog 26k Chunks)

| Metric | Phase 1 Baseline (`1747421f`) | Current Stabilized Build | Change |
| --- | --- | --- | --- |
| **Connected-idle PSS (>120 s)** | `773.5 MiB` *(1-root)* | **`7.7 MiB`** *(relay `1.7` + broker `6.0`)* | **-99.0%** |
| **1-root active peak PSS (clean / full-debug)** | `1,653.9 MiB` / `1,762.7 MiB` | **`708.8 MiB`** / **`769.3 MiB`** | **-945 to -993 MiB (-56%)** |
| **Potion helper PSS** | `102.3 MiB` *(203 MiB wake peak)* | **`23.8–28.9 MiB`** | **-72%** |
| **LateOn worker PSS** | `560–746 MiB` *(4×2 sessions)* | **`210–295 MiB`** *(1×4 session)* | **-50% to -61%** |
| **Registered TruffleHog quality** | `12/15` Strict@1 | **`12/15` Strict@1**, all 15 reranked, zero stale reads and zero replay changes | **Matched** |
| **Dirty terminal shutdown** | Up to 30 s drain timeout | **`51 ms`** clean exit, `0` survivors | **Fixed** |

The earlier 45-case, main-28, and held-out-30 checks recorded `36/45`,
`14/28`, and `13/30` Strict@1 respectively. The frozen registered matrix below
has `35/45` Strict@1 in **both** arms; the shared fixture difference is
`tessera/ts7` (strict rank 1 -> 4), not a candidate ranking regression.

## Historical registered single-root qualification (before the final snapshot matrix)

The latest Ryzen candidate receipt is `registered-handoff-candidate-UxAPsp/summary.json`
under `/tmp/satori-memory-completion-20261129`. The sampler fix landed after this trial.
It confirms that a process has gone away before omitting its torn reading and still
reports missing counters on live processes.

| Metric | Candidate | Registered target |
| --- | --- | --- |
| Connected-idle peak PSS after 120 s | 7.67 MiB | ≤ 40 MiB |
| Active peak PSS | 769.26 MiB | ≤ 650 MiB |
| Warm clean p50 | 563.36 ms | ≤ 500 ms |
| First ranked wake | 4,780.28 ms | ≤ 2,000 ms |

The receipt recorded one `ESRCH` during parking. TruffleHog, Tessera, and Claive have
verified ARM64 index seeds and clean teardown receipts. The registered runs use the
same sampling, ranking, and acceptance rules as the original qualification.

## Final registered paired qualification — 30 November 2026

The original acceptance contract in `evals/runtime-memory/contracts.mjs`
is unchanged. Three pairs per scenario and platform were measured against
the frozen `1747421f` observer-v3 baseline and the packed `264f8f09` candidate
plus navigation snapshot. Both used the same repository commits, model
revision and profile digest. The registered execution-plan treatment uses
one LateOn session with 4 threads on Ryzen and 2 on ARM64.

Values below are the medians of the three per-trial metrics, rounded to the
nearest MiB or millisecond except parked memory. Parked PSS is the median
of per-trial parked medians; the 40 MiB gate applies to each candidate trial's
maximum parked PSS. All active peaks include bootstrap and wake.

| Metric | x64 one root B / C | x64 three roots B / C | ARM64 one root B / C | ARM64 three roots B / C |
| --- | ---: | ---: | ---: | ---: |
| Active peak PSS (MiB) | 1532 / 795 | 1901 / 1087 | 1282 / 823 | 1717 / 1199 |
| Parked PSS (MiB; candidate) | 7.7 | 10.7 | 7.5 | 10.4 |
| Warm clean p50 (ms) | 432 / 584 | 451 / 526 | 1477 / 1639 | 1606 / 1843 |
| Warm clean p95 (ms) | 504 / 779 | 1051 / 722 | 1887 / 2373 | 2449 / 2526 |
| First ranked wake (ms) | 1010 / 2338 | 1231 / 2958 | 2358 / 4198 | 5825 / 7146 |
| Concurrent request p95 (ms) | n/a | 2887 / 499 | n/a | 3485 / 697 |
| Concurrent wave p95 (ms) | n/a | 3104 / 697 | n/a | 3790 / 723 |
| Strict Hit@1 | 12/15 / 12/15 | 35/45 / 35/45 | 12/15 / 12/15 | 35/45 / 35/45 |

- All 12 paired quality and clean comparisons have empty difference lists,
  including exact top-three rankings and clean recommended-next-action parity.
  All 720 registered qualification queries reranked with no provider failures
  or timeouts, stale/unknown freshness, or failed queries.
- All 12 candidate trials established parked-engine/process-group exit and
  lease custody. Both registered concurrency assessments pass (request and wave).
- Both architectures miss the original 650/750 MiB active PSS, 500 ms warm p50,
  and 2000 ms ranked wake targets. Every candidate trial fails at least active
  PSS and wake. ARM64 baseline itself exceeds the absolute latency targets,
  but the candidate additionally regresses relative to it; do not relax the
  registered thresholds after observing results.
- x64 has no incomplete samples. ARM64 has four incomplete samples out of
  13,603, across three trials (two baseline, one candidate); all four are
  ESRCH reading an owned process's memory. Preserve these acceptance failures.
  A separate 48-round exit-race probe observed one smaps ESRCH with immediate
  zombie proof, but no initially nonterminal ESRCH; it does not establish a
  fix for the persistent sampler race. All 24 trials completed with zero lost
  samples, protocol errors, surviving owned processes, or cleanup errors.
- At the median x64 three-root active peak (1087 MiB), process PSS is engine
  685.3, LateOn 360.8, Potion 34.0, and broker/relays 6.8 MiB. The remaining
  memory opportunity is primarily engine residency; do not rework the broker
  or Potion for negligible gains.
- Replicated LateOn cache sweeps retain the 64 MiB default. x64 64/16/0 MiB
  caps gave median worker peaks 383.6/377.2/331.0 MiB and warm p50
  353.2/400.1/415.5 ms; ARM64 peaks 375.0/370.6/321.6 MiB and p50
  1339.4/1348.2/1452.0 ms. Scores matched within 1e-4; the small 16 MiB
  savings and latency cost of removing caching do not justify either change.
  The 32/16 MiB LanceDB cache-cap probe saved about 1 MiB; retain defaults.
- The x64 per-query paired medians are slower on 15/15 one-root cases and
  41/45 three-root cases; median per-case paired deltas are +114 ms and
  +103 ms respectively. This is not just a single outlier or a tail effect.

Evidence (disposable, retained in place):
- x64: `/tmp/satori-memory-completion-20261129/step3-paired-x64-r3/`
- ARM64: `/tmp/satori-step3-arm-mVZTeW/results-r3/`
- ARM sampler diagnostic: `/tmp/satori-step3-arm-mVZTeW/sampler-exit-race-probe.json`
- Each matrix includes `progress.json`, all twelve `trial.json` and
  `summary.json` receipts, six `pair-*.json` comparisons, and
  `concurrency-assessment.json`. The nonzero matrix exit codes correctly
  reflect failed registered acceptance, not aborted workloads.
- The initial live Voyage attempt on the frozen public TruffleHog commit
  established v6 document / v2 query projection, strict rank 1, 86 inputs,
  26,493 provider tokens and no reranker errors, but its disposable cleanup
  script used the wrong process-start field; the broker subsequently exited.
  The first corrected attempt stopped before inference because the original
  disposable model directory had disappeared. Ten model files were restored
  under a new directory with every registered SHA-256 matching (receipt:
  `/tmp/satori-memory-completion-20261129/step3-restored-models-r3/receipt.json`).
  The final live smoke (`step3-voyage-v6-public-smoke-r3`, task 108) **passed**:
  same v6/v2 projections, 86 inputs, 26,493 provider tokens, strict rank 1,
  3308 ms ranked query, acknowledged broker shutdown, zero protocol errors,
  reranker errors/timeouts, or surviving owned processes. Evidence:
  `/tmp/satori-memory-completion-20261129/step3-voyage-v6-public-trufflehog-r3/result.json`.
  No private repository was sent to the provider.

## Architecture & Compatibility Contracts

- The TypeScript engine remains the sole authority for MCP SDK negotiation, workspace
  authorization, provider/runtime ownership, mutation leases, publication, search quality,
  ignore policy, source parity, and continuation semantics.
- Wire specification: `packages/mcp/native/runtime-transport/README.md`; canonical version
  constants live in `packages/core/src/runtime-contract.ts`
  (`SATORI_NATIVE_RUNTIME_PROTOCOL_VERSION = 3`).
- Continuation handles preserve original scope/owner, absolute 15-minute expiry, LRU
  ordering, CAS offset, exact replay page, publication binding, and 16 MiB total / 8 MiB
  entry / 32-entry limits across engine park/wake cycles.
- Package upgrades retain restart-required behavior. Missing required native assets on
  eligible Linux offline installs fail closed clearly. Direct, non-offline, and non-Linux
  (macOS/Windows) paths retain their existing behavior unchanged.
- `evals/runtime-memory/` preserves the immutable Phase 1 baseline
  (`phase1-baseline.json`), preregistered acceptance criteria (`contracts.mjs`),
  and paired qualification harness so future work can measure directly against this
  stabilized baseline.

## Verification Coverage

- **Rust native crates:** `satori-runtime-transport` (`82` tests: unit + integration on
  both Linux x64 and ARM64) and `satori-potion-l0-l1` (`20` tests including bit-exact
  `model2vec-rs` qualification and mapped-file tamper checks).
- **Workspace suites & static checks:** `pnpm run check` (lint, 4 `tsc` targets,
  `versions:check`, `scope:check`, `native-runtime:verify` for x64 + ARM64), `docs:check`,
  `manifest:check`, `release:check:packed`, plus full Core, MCP, CLI, and script/eval
  test suites.
- **Packed & behavioral journeys:** Packed `release:smoke:mcp` and `release:smoke:cli`
  (default LateOn + explicit-none offline journeys), Node 22 minimum-version smoke,
  ARM64 park/wake & shutdown smoke, and packed behavioral suites covering continuation
  cursors across park/wake, watcher updates, cancellation, and dirty terminal shutdown.

## Trade-offs and follow-up work (historical component measurements)

Measure each change against ranked output, warm and wake latency, and total process
memory. The registered suite also covers three-root peak PSS and concurrent burst
latency.

1. **Wall 1 — Cold ranked wake latency (`~4.78 s` committed vs. `~1.71–1.91 s` prototype):**
   After the engine parks, waking reloads the full symbol registry and relationship sidecar
   and runs `completionProof` (~440–500 ms) on top of ~800 ms Node/provider boot.
   Disposable prototypes reached `1,714–1,915 ms` ranked wake. The integrated
   publication-bound snapshot is now qualified in the final matrix above; the
   remaining cold-path costs require independent profiling.
2. **Wall 2 — Active peak PSS (`709–769 MiB` single-root) & V8 young-space trade-off:**
   The registered active peak includes `engine` (`384–442 MiB` across clean and
   qualification), `lateon` (`294–295 MiB`), and `potion` (`29 MiB`). The engine heap
   samples identified `structuredClone` and rerank projections among the allocations.
   The engine also owns LanceDB native memory. A smaller V8 young generation saved
   `30–50 MiB` in the diagnostic workload while increasing warm p50 by `20–35 ms`.
   The prepared-read cache follow-up shares a frozen plain-data snapshot and
   copies mutable collections and binary data per reader. In a cache lookup
   microbenchmark using the TruffleHog publication metadata, median time fell from
   93.9 µs to 0.38 µs. In one packed TruffleHog pair with identical ranked
   results and next actions, clean peak PSS went from 727.2 to 719.5 MiB,
   qualification peak PSS from 782.9 to 781.0 MiB, and warm p50 from 509.8 to
   537.9 ms. Repeat the workload before attributing the latency difference to the
   cache change. The LateOn document cache and three-root LanceDB residency
   have since been measured as recorded above.
3. **Wall 3 — Warm p50 (`~505–563 ms`) & concurrent bursts under `1×4` LateOn:**
   Switching native LateOn from `4×2` to `1×4` saved `~300–450 MiB` PSS at the cost of
   `~40–100 ms` sequential warm p50 (`505–563 ms` vs. `403 ms` baseline) and serialized
   multi-client reranking in the earlier component study. The final registered
   combined treatment improves three-client request p95 by 82.7% on Ryzen
   and 80.0% on ARM64, despite a sequential regression. Do not attribute this
   combined effect to inference topology alone. Any follow-up plan must compare
   against the same workload and include worker PSS.
4. **Wall 4 — Non-Linux platforms & pre-publish live checks:**
   The prebuilt native transport covers Linux x64 and ARM64 (`glibc`). macOS (`FSEvents` +
   Unix sockets) and Windows (directory change notifications + named pipes + Job Objects)
   remain future platform ports. The paired Linux x64 and ARM64 matrix is
   complete but fails performance acceptance. The live Voyage v6 smoke passed
   with clean shutdown as recorded above.

## Deferred runtime roadmap — decision, 30 November 2026

Close the measured Linux runtime milestone as a functional improvement, not
as a passing performance qualification. Defer the remaining absolute-memory
and latency targets while independently qualifying agent ergonomics. No new
runtime architecture is approved by this decision, and the original gates
remain unchanged. A future release must either pass those gates or explicitly
document and approve a differently scoped release. This is not release
authorization.

| Follow-up | Evidence and proposed next experiment | Reopen/acceptance criteria |
| --- | --- | --- |
| 1. Process-sampling integrity (harness only) | Four ARM64 ESRCH samples across 13,603 observations, with surrounding exit evidence; the 48-round probe did not reproduce the nonterminal case. Prototype bounded identity-verified retry/retirement evidence in `evals/runtime-memory/process-evidence.mjs`. | Deterministic exit, PID reuse and permanently unreadable live-process tests; real native process churn; no silent omission of live memory and no rewriting failed receipts. |
| 2. Active engine residency | Three-root x64 peak contains 685.3 MiB engine PSS and 360.8 MiB LateOn PSS. The active-memory gaps to the 750 MiB gate are 337 MiB x64 and 449 MiB ARM64 (median). Separate retained JS objects, native allocations, Arrow buffers and file-backed pages; investigate on-demand compact navigation only if attributable retained memory warrants it. `navigation/snapshot.ts` currently uses V8 deserialization, not zero-copy access. | Isolated same-artifact A/B with total process PSS, full-debug and clean workload, all ranking/authority checks, warm/wake and three-client latency. Retain the current verified snapshot unless the replacement wins. |
| 3. Sequential search latency | x64 15/15 single-root and 41/45 three-root paired cases slowed; +114/+103 ms median paired case deltas. Compare one variable at a time: actual encoder topology, engine allocator and search pipeline phase timings. ARM64 500 ms absolute p50 is substantially below even the observed baseline; feasibility is unproven on its two CPUs. | No ranking loss; preserve concurrency wins and measure memory trade-offs. Recover regression against same-host baseline before proposing any larger redesign. |
| 4. Ranked wake critical path | Current x64 single/three-root medians 2338/2958 ms; ARM64 4198/7146 ms. Earlier diagnostic snapshot completion proof dropped from 1824 to 430 ms; separate instrumented startup runs reached around 1.9 s single-root. Measure startup overlap, compilation caching and asynchronous verified snapshot loading; distinguish diagnostic from registered results. | Same cold/warm ranked evidence and freshness, safe dirty/clean watcher handoff, <=40 MiB parked PSS, no regressions in warm search and active memory; then original 2000 ms gate. |

Preserve the single-session native LateOn default, 64 MiB document cache,
LanceDB defaults, model precision, candidate depth, broker/Potion architecture,
publication checks and all original acceptance thresholds. Do not tune these
merely to make a metric green. Use a short paired falsification experiment
before another 24-trial registered matrix. Repeat the full matrix only for
an integrated candidate with demonstrated improvements on both architectures.
Keep macOS/Windows native ports separate.

Agent ergonomics Streams 1–3 may proceed as isolated contracts/evidence/literal
work. Stream 4's provider lifecycle changes must not reopen or undo the proven
snapshot custody, idle memory or startup overlap; use the final measured
per-host runtime as its control. See the [cross-model ergonomics plan](cross-model-agent-ergonomics-plan-2026-11-30.md).
