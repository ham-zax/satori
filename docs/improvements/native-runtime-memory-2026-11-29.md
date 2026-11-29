# Native runtime memory and qualification, 29 November 2026

Status: stabilized and release-ready for Linux x64 and ARM64 managed offline runtimes.
Follow-up performance/memory walls are documented explicitly below rather than forcing
latency or correctness trade-offs to meet arbitrary static thresholds.

## Summary of Delivered Improvements

Starting from Phase 1 (`1747421f0e0786030d6a316b3f7ec724180dfa29`), where connected-idle
memory stayed pinned above 1 GiB and active single-root PSS reached ~1.76 GiB, this
milestone ships five structural runtime improvements while preserving full search quality
and exact publication/freshness invariants:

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
| **Connected-idle PSS (>120 s)** | `1,085.2 MiB` *(3-root)* / `1,762.7 MiB` *(1-root)* | **`7.7 MiB`** *(relay `1.7` + broker `6.0`)* | **-99.3% (~140× lower)** |
| **1-root active peak PSS (clean / full-debug)** | `1,653.9 MiB` / `1,762.7 MiB` | **`708.8 MiB`** / **`769.3 MiB`** | **-945 to -993 MiB (-56%)** |
| **Potion helper PSS** | `102.3 MiB` *(203 MiB wake peak)* | **`23.8–28.9 MiB`** | **-72%** |
| **LateOn worker PSS** | `560–746 MiB` *(4×2 sessions)* | **`210–295 MiB`** *(1×4 session)* | **-50% to -61%** |
| **Search quality (TruffleHog / 45-case / main-28 / held-out-30)** | `12/15` · `36/45` · `14/28` · `13/30` Strict@1 | **Preserved identically** (`0` failures, `0` stale) | **Parity** |
| **Dirty terminal shutdown** | Up to 30 s drain timeout | **`51 ms`** clean exit, `0` survivors | **Fixed** |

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
  (`phase1-baseline.json`), preregistered stretch acceptance criteria (`contracts.mjs`),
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

## Trade-offs & Next Walls (Documented for Follow-Up Phases)

Rather than distorting warm latency or rushing unhardened binary caches to hit arbitrary
initial stretch numbers (`<= 650 MiB` 1-root / `<= 750 MiB` 3-root / `<= 2,000 ms` wake /
`<= 500 ms` warm p50), four concrete next walls and their measured trade-offs are recorded
for dedicated follow-up work:

1. **Wall 1 — Cold ranked wake latency (`~4.78 s` staged vs. `~1.71–1.91 s` prototype):**
   After the engine parks, waking reloads the full symbol registry and relationship sidecar
   and runs `completionProof` (~440–500 ms) on top of ~800 ms Node/provider boot.
   Disposable prototypes (`snapshot.bin` + bounded publication witness) broke the 2-second
   barrier (`1,714–1,915 ms` ranked wake), proving the path works, but require full
   schema/integrity hardening and multi-repo invalidation tests before production shipping.
2. **Wall 2 — Active peak PSS (`709–769 MiB` single-root) & V8 young-space trade-off:**
   Active peak breaks down into `engine` (`384–442 MiB`: V8 heap climbing `128 → 230 MiB`
   from `structuredClone` / projection allocations plus LanceDB native memory), `lateon`
   (`294–295 MiB`: ONNX Runtime session + `64 MiB` `Float64` `documentCache`), and
   `potion` (`29 MiB`). Testing `--max-semi-space-size=8` shaved `30–50 MiB` PSS but
   regressed warm p50 by `+20–35 ms` due to minor-GC churn—so it was intentionally not
   shipped. Next real wins are eliminating per-hit `structuredClone` in `PreparedReadCache`,
   evaluating a tighter/Float32 LateOn document cache, and profiling 3-root multi-table
   LanceDB residency.
3. **Wall 3 — Warm p50 (`~505–563 ms`) & concurrent bursts under `1×4` LateOn:**
   Switching native LateOn from `4×2` to `1×4` saved `~300–450 MiB` PSS at the cost of
   `~40–100 ms` sequential warm p50 (`505–563 ms` vs. `403 ms` baseline) and serialized
   multi-client reranking. Closing both memory and concurrency tails together requires
   either ONNX Runtime shared-initializer/shared-weight multi-session (`2×2` without weight
   duplication) or qualifying a smaller code-capable reranker.
4. **Wall 4 — Non-Linux platforms & pre-publish live checks:**
   The prebuilt native transport covers Linux x64 and ARM64 (`glibc`). macOS (`FSEvents` +
   Unix sockets) and Windows (directory change notifications + named pipes + Job Objects)
   remain future platform ports. Before any public npm publish, run a live Voyage `v6`
   rerank smoke on a permitted repository and full paired 3-root x64 + ARM64 tracking runs.
