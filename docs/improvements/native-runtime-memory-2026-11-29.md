# Native runtime memory and qualification, 29 November 2026

**Status** — The Linux x64 and ARM64 runtime milestone is committed. Build, package,
and lifecycle checks passed. The registered performance qualification remains open.
The follow-up work below records the measured trade-offs for deciding what to improve.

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
`14/28`, and `13/30` Strict@1 respectively. The full current x64 and ARM64 paired
matrix is pending.

## Registered single-root qualification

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

## Trade-offs and follow-up work

Measure each change against ranked output, warm and wake latency, and total process
memory. The registered suite also covers three-root peak PSS and concurrent burst
latency.

1. **Wall 1 — Cold ranked wake latency (`~4.78 s` committed vs. `~1.71–1.91 s` prototype):**
   After the engine parks, waking reloads the full symbol registry and relationship sidecar
   and runs `completionProof` (~440–500 ms) on top of ~800 ms Node/provider boot.
   Disposable prototypes reached `1,714–1,915 ms` ranked wake. Production work needs
   bounded snapshot custody tied to the publication, with invalidation cases for
   changed files and roots.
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
   cache change. The LateOn document cache and three-root LanceDB residency also
   remain open.
3. **Wall 3 — Warm p50 (`~505–563 ms`) & concurrent bursts under `1×4` LateOn:**
   Switching native LateOn from `4×2` to `1×4` saved `~300–450 MiB` PSS at the cost of
   `~40–100 ms` sequential warm p50 (`505–563 ms` vs. `403 ms` baseline) and serialized
   multi-client reranking. The paired three-client measurements are needed to
   quantify the concurrency effect. Compare any follow-up inference plan against
   the same ranking workload and include worker PSS.
4. **Wall 4 — Non-Linux platforms & pre-publish live checks:**
   The prebuilt native transport covers Linux x64 and ARM64 (`glibc`). macOS (`FSEvents` +
   Unix sockets) and Windows (directory change notifications + named pipes + Job Objects)
   remain future platform ports. Public release validation still includes the
   paired Linux x64 and ARM64 matrix and a live Voyage `v6` smoke on an authorized
   repository.
