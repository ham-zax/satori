# Batch 3 — Runtime simplification and native queries

Updated 13 December 2026 at `8cf13ef1`. **3.7 remains open.** Stage 3.7A is complete. All three valid-seed controls missed active memory and clean latency limits. Two missed ranked wake. A separate replay supports developing a shared-session LateOn worker. Node remains the production implementation pending installed qualification. See the [diagnostic findings](#diagnostic-findings) and [delivery plan](#delivery-plan).

## Plan and decision record

The goal is a smaller offline installation and less work per query while preserving verified source evidence, atomic publication and predictable recovery. Stage numbers identify workstreams. Retention was revisited after navigation because the native collection and snapshot formats had changed.

| Stage | Decision and status | Evidence or remaining gate |
|---|---|---|
| 3.1 Providers and tokenizer | Shipped in source, `18a95c2c`. Keep local Potion and LateOn, lightweight tokenization and opt-in Voyage HTTP reranking. Remove retired connected SDKs and Transformers.js. | Managed installation checks the dependency closure and import targets on reuse and repair. Recheck the final packed installation in 3.7. |
| 3.2 Memory attribution | Investigation complete, `fd0d1c7f`. Separate live heap, native retention and process footprint. | Allocator retention was measurable. Leave speculative V8 and cache tuning closed. |
| 3.2A Engine allocation | Close investigation with existing evidence, `a84d2f4b`. Harness lint fixes in `c935ccc7`. | Probe and treatment code is experimental. No production savings credited to the trial variants. |
| 3.2B LateOn | Implemented, `d229e6ed`. Cache original Float32 document outputs and reconstruct normalized Float64 vectors for scoring. | Keep existing eviction and scoring. Reject arena changes on peak memory or latency and weight prepacking on score drift. |
| 3.3 Generation retention | Background sweep landed in `ef8cb1ce`. Focused verification passed on the current native backend. | See the lease and retry checks below. Repeat across the real worker boundary in 3.7. |
| 3.4 Local retrieval | Prototype `05706f89`, replacement `730d987c`. Keep immutable Rust exact cosine and BM25 collections. LanceDB and Arrow removed. | Reinstall and reindex for the storage transition. Recheck quality, installation and recovery together. |
| 3.5 Native navigation | Indexed Rust directory and metadata ranking `c88cf5eb`, shared decoded rows `c13c1adf`, compact symbol rows `fde5bcbd`. | Retain the N-API reader and bounded decoded working set. |
| 3.5A Selective traversal | Implemented, `7e9a7d07`. Index qualification and resolution evidence. Avoid full graph loads in MCP readiness and cold evidence lookup. | Snapshot version 4 regenerates from authoritative shards. Keep bulk access for genuine whole-graph operations. |
| 3.5B Direct mapping | Reject mapping mutable snapshot files in the engine. Experiment removed. | Verified bytes changed after overwrite. Truncation caused SIGBUS. |
| 3.5C Navigation consolidation | Reject the tested index-only reader. Keep per-file contributions and the derived indexed snapshot. Experiment removed. | Smaller files came with much higher first-read latency and peak RSS. |
| 3.6 Broader storage consolidation | Defer. No new database, shared storage service or merged native process planned. | Reopen only if a measured cost justifies replacing an owner and its recovery path. SQLite and specialized binary trials covered query layouts only. `rkyv` remains untested. |
| 3.7 Production qualification | In progress. Packed smoke tests passed. The first x64 trial missed active memory, warm latency and wake latency limits. | Acceptance, rollback and stopping conditions below. |

## Ownership and invariants

- The Rust broker supervises wake, idle parking and shutdown. TypeScript owns authorization, root isolation, freshness, dirty overlays, compiler semantics, query interpretation, evidence, ordering, pagination and MCP contracts.
- Core stages a candidate under a root mutation lease. The [publication store](../../packages/core/src/generation/publication-store.ts) commits the current pointer only after staging durable resources. Readers pin a publication before opening its data. Cancellation and failure must release ownership without exposing partial results.
- [Native retrieval](../../packages/core/src/vectordb/native-vectordb.ts) owns immutable checksummed collections. The Rust query executable and [navigation addon](../../experiments/napi-search-projections/src/navigation.rs) have different lifetimes. Neither decides which publication is current.
- [Per-file contributions](../../packages/core/src/symbols/sidecar-lifecycle.ts) support incremental reuse, analysis evidence, resolution claims and rebuilding. The [snapshot](../../packages/core/src/navigation/snapshot.ts) is disposable. It combines a verified V8 envelope, compact rows and posting directories for selective queries. Retain checksum, revision and file-witness checks. Any future literal accelerator must cover changed files and verify current source, including newly introduced matches.

## 3.3 — What actually retires a generation

A successful worker sync returns to [SyncManager](../../packages/mcp/src/core/sync.ts). After completion callbacks, the parent runs collection while it still owns the sync mutation. The [shared runtime](../../packages/mcp/src/server/shared-runtime.ts) supplies the coordinated publication store that can see local readers. A standalone store without coordinated readers declines destructive runtime GC.

1. `PublicationStore.collectGarbage` protects current and pinned collections, skips shared references and reserves retired IDs against new readers. It rechecks the pointer and pins under mutation authority.
2. It records pending deletion, removes the generation, then drops the collection through [Context](../../packages/core/src/core/context.ts). Failed drops can be retried. A pending delete that regained a publication or candidate reference must leave that collection intact.
3. Release makes a generation eligible. A skipped freshness check performs no sweep. The next completed worker sync can reclaim it even with zero edits. No guarantee of immediate deletion or fixed elapsed time follows from release. Separate [storage maintenance](../../packages/core/src/generation/storage-maintenance.ts) handles broader orphan and budget work under its own ownership and reader guards.

**Verified on 13 December.** The focused suites passed 22 Core tests and 28 MCP tests. Coverage includes descriptor-first removal, injected failures and retry, renewed references, incompatible generations, malformed pointers, non-sole-owner behavior, hard links, maintenance guards and parent sweep ordering. The scheduling test uses a stub for collection.

A disposable integration probe exercised the built SyncManager, Context collection methods, shared PublicationStore, mutation runtime and two real empty native collections. It supplied a worker callback and synthetic complete publications, with empty navigation directories. It pinned the first generation, activated the second, and observed no removals. After release an immediate fresh pass skipped work. Advancing the injected clock 181 seconds past the original sync admitted a zero-edit pass. Only the first descriptor and collection disappeared, the second stayed current and the mutation ended. This verifies the parent path. Real worker IPC, process death and live client overlap remain for 3.7.

Repeat the checked-in coverage from the repo root with built Core available.

```sh
(cd packages/core && node --liftoff-only --import tsx --import ./src/test-state-root.ts \
  --test --test-reporter=../../scripts/satori-test-reporter.mjs --test-concurrency=1 \
  src/generation/{publication-store-gc,publication-store-incompatible,storage-maintenance}.test.ts)
(cd packages/mcp && node --import tsx --import ./src/test-state-root.ts \
  --test --test-reporter=../../scripts/satori-test-reporter.mjs --test-concurrency=1 \
  src/core/sync-background-scheduling.test.ts)
```

## Earlier qualification evidence

These are recorded stage results, not a fresh combined benchmark. Temporary probes and raw trial logs were removed. The checked-in harnesses provide the workloads, but recreating discarded experimental arms requires rebuilding the prototypes. Do not add savings across different processes or baselines.

- **Installation.** The historical 689 MiB installed footprint and estimated 193 MiB dependency savings used different measures from the later 232.6 MB packed runtime. Compare clean installed trees separately from packed bytes. [Tokenizer qualification](../../evals/reranker-benchmark/qualify-tokenizers.mjs) reported 21 token comparisons and 32 exact scores with stable order. Preserve the effective 2,047-token cap when the model profile allows 2,048.
- **Memory.** [Earlier attribution](native-runtime-memory-2026-11-29.md) and the [runtime probes](../../evals/runtime-memory/README.md) separated roughly 37–64 MiB of live navigation heap from 64–89 MiB of PSS recovered by native trimming. The historical engine range was 893–1,084 MiB. Residual memory remains unattributed. LateOn later saved 32.5 MiB with all 90 paired scores and rankings identical. Warm latency stayed at 20 ms. Three-request bursts moved from 60 to 61 ms. Uncached timing was inconclusive.
- **Retrieval.** Across 45 queries, first hits moved from 31 to 32, top five stayed at 39, top ten moved from 40 to 41 and MRR from 0.763 to 0.792. Five queries improved and one regressed. Keep that regression visible when replaying the workload. Host load limited timing conclusions.
- **Selective traversal.** Three runs of 24 traversals on a Satori publication with 30,495 symbols and 58,743 relationships matched result digests. Decoded edge rows fell from 59,077 to 924, additional retained JS heap from 36.65 to 1.19 MiB, peak RSS from 248.5 to 142.5 MiB and median batch time from 1,281 to 15.2 ms. All 24 MCP graph-builder comparisons matched. Timings cover Core traversal only.

### Storage experiments

The [navigation harness](../../evals/local-query/navigation.mjs) used private copies of TruffleHog, Tessera and Claive, one and three roots, three fresh-process trials per configuration on x64. Values below are three-root medians. Each experiment has its own baseline.

| 3.5B reader | Anonymous PSS increase | Total PSS increase | Peak RSS | Wake | Warm lookup |
|---|---:|---:|---:|---:|---:|
| Buffered | 98.2 MiB | 97.9 MiB | 245.9 MiB | 195 ms | 5.79 ms |
| Direct mapping | 57.8 MiB | 98.8 MiB | 243.6 MiB | 234 ms | 4.16 ms |

All 12 trials matched. Atomic replacement preserved the old reader in both arms. Overwrite and truncation broke the mapped reader in isolated processes. Multi-process sharing was unmeasured. Timing was load-sensitive.

| 3.5C reader | Snapshot bytes in MiB | First lookup batch | Warm lookup | Graph batch | Additional PSS before traversal | Peak RSS before traversal |
|---|---:|---:|---:|---:|---:|---:|
| Current | 40.95 | 40.81 ms | 4.05 ms | 13.55 ms | 98.84 MiB | 246.08 MiB |
| Index only, 16 shards | 19.09 | 1,060.51 ms | 3.05 ms | 407.37 ms | 229.08 MiB | 385.44 MiB |
| Index only, 256 shards | 19.09 | 819.16 ms | 3.22 ms | 39.28 ms | 202.47 MiB | 356.07 MiB |

All 18 trials matched. The prototype retained indexes and row locations, checked shard digests, decompressed when necessary and parsed whole files on demand. The larger per-table, per-root cache still required 1,930 shard reads across the workload. The [alternative query layouts](../../evals/local-query/navigation-index.mjs) occupied 43.78 MiB for specialized binary and 59.09 MiB for SQLite. These sizes exclude authoritative shards. They do not establish how a redesigned authoritative database would perform.

## 3.7 — First candidate result, 13 December

**Hold qualification.** The registered single-root candidate run completed and exited with failed acceptance. This is one trial, with no paired baseline. It establishes a miss against the registered limits. It cannot establish a regression attributable to Batch 3. Preserve the failed observation and diagnose it before tuning.

| Registered measure | Single-root candidate | Limit | Result |
|---|---:|---:|---|
| Active process tree peak PSS | 763.0 MiB | 650 MiB | Fail |
| Clean search p50, 15 queries | 565.5 ms | 500 ms | Fail |
| First ranked answer after parking | 3,012 ms | 2,000 ms | Fail |
| Connected idle PSS after 120 seconds, maximum | 7.08 MiB | 40 MiB | Pass |

Peak RSS was 869.0 MiB. PSS peaked after the burst, before parking. The engine accounted for 423.6 MiB, LateOn 266.7, Potion 38.5, other processes 30.0 and native transport 4.2. The engine and LateOn alone exceeded the entire limit. Process attribution does not identify which allocations can be removed. Bootstrap already reached 657.6 MiB. Clean p95 was 767.3 ms. The engine parked, woke with unchanged repeated-query semantics and exited cleanly. No stale reads, failed queries, reranker timeouts, cleanup errors or surviving processes were recorded.

TruffleHog at bcfcf73aaf4759d4dadc2783177c245a02792318 produced 3,454 indexed files and 26,140 chunks in 27.76 seconds including sync. The Native collection used 68.10 MiB. Clean and debug ranks matched, with 11/15 first hits, 13/15 top-ten hits and 0.7833 MRR. All queries ranked first except th7 (2), th14 (4), th13 and th15 (outside ten).

### Reproduction and scope

- Linux x64, WSL2, Ryzen 7 3800X, Node 24.19.0, initial load averages 6.26 / 3.17 / 1.74. CLI 0.15.0, Core 0.17.0, MCP 0.18.0. Potion revision e9d2a44ca6a05ac6685f3b23709ea57eb7352d5b. LateOn revision 07ef20f406c86badca122464808f4cac2f6e4b25, D24, one encoder session and four intra-op threads.
- Both pnpm release:smoke:cli and release:smoke:mcp passed, including two offline clients with LateOn and with reranking disabled. The CLI smoke reported 232,735,929 bytes for its packed installation. The separate pruned test installation measured 231,837,810 apparent bytes with du -sb. Core and MCP tarballs were 18,488,391 and 5,093,536 bytes respectively. Model directories were external. The 39 CLI checks covered dependency closure, reuse, repair and reranker selection with simulated Voyage verification. No live Voyage request was made.
- The previous harness rejected the candidate by forcing LanceDB. Preparation, seed accounting and both candidate launch paths now use Native. The historical baseline keeps its own LanceDB path. Workload and acceptance rules are unchanged. The registered workload digest was 536b2214c3eb9a5a3dd7bd94e9a3355dc9cab804c765b4e537c2d14e2956d4eb.
- Use the [configuration format](../../evals/runtime-memory/README.md) with candidate, single, pair 1. Hash every installed file, the launcher and frozen model files. Bind the pinned checkout to its own seed. The following commands use a fresh temporary directory D and frozen repository parent REPOS. The disposable trial files were removed after recording the result.

```sh
node evals/runtime-memory/workload.mjs --out "$D/registration.json"
node evals/runtime-memory/prepare-stage32-env.mjs --work-dir "$D/candidate" --skip-build
node evals/runtime-memory/seed-stage32-indexes.mjs --env-manifest "$D/candidate/env-manifest.json" \
  --repos-dir "$REPOS" --repos trufflehog --out "$D/seed"
# Supply the registered config and full inventory before starting the trial.
HOME="$D/candidate/home" node evals/runtime-memory/run.mjs --config "$D/config.json" --out "$D/t1"
```

## Diagnostic findings

### Copied seeds and wake

Six diagnostic runs on the unchanged managed runtime compared three copied seeds with three snapshots rebuilt and verified at their destination before measurement. Copying invalidated path and file witnesses. The engine then reconstructed navigation from shards during setup. Clean and full-debug response digests matched across all six runs.

| Median | Copied snapshot | Valid at destination |
|---|---:|---:|
| Process tree peak PSS | 801.8 MiB | 679.9 MiB |
| Engine PSS at tree peak | 463.2 MiB | 344.2 MiB |
| Peak RSS | 885.5 MiB | 758.8 MiB |
| Setup | 11.16 s | 6.31 s |
| First ranked search | 2,952 ms | 1,229 ms |
| Clean p50 | 585 ms | 513 ms |

The 121.9 MiB difference belongs to this comparison. It cannot be subtracted from the registered 763.0 MiB result. Even the valid condition missed memory and clean latency. Wake already used a rebuilt snapshot, so seed preparation alone cannot explain the 3,012 ms wake.

A separate 3.92 s instrumented wake included storage maintenance before restore, 299 ms reading and decoding navigation, 248 ms opening and validating the collection, 1,402 ms bringing up LateOn and 814 ms encoding and scoring. LateOn started about 1.25 s after engine entry. Some phases overlap. The 248 ms includes metadata work. Neither the digest cost nor a causal regression against an earlier LanceDB wake has been isolated.

After GC, the engine retained 90.7 MiB of live JS heap. The largest named cache retained about 7.2 MiB. GC plus allocator trimming moved engine PSS from 442.2 to 319.7 MiB in an instrumented run. LateOn rose from 79.1 MiB before session creation to 185.0 MiB after creation and 270.8 MiB after inference. GC and trimming left 267.1 MiB, including 12.8 MiB of cached vector data. These observations leave the native allocation split unresolved.

### Shared-session OrtRun replay

**Develop the Rust candidate with four callers, one session, one intra-op thread and the CPU arena enabled.** Keep the current Node path as the comparison and rollback until the installed candidate qualifies. The preferred 20% latency reduction and 200 MiB peak were diagnostic targets.

The frozen Stage 3.2A LanceDB launcher supplied 15 TruffleHog inputs. Clean and debug projections matched. Three queries (th2, th3, th15) reached 24 documents. The others supplied 14–23. Each measured pass covered 303 documents and 94,510 document tokens. Two untimed warmups preceded each pass. All arms used identical pretokenized inputs, batch one, no padding or document cache reuse, and the installed ONNX Runtime 1.30.0 CPU library. The Node control ran one session directly. Rust used a temporary C shim calling OrtRun and independently implemented Float64 normalization and MaxSim.

| Callers × intra-op threads | CPU arena | 24 documents, ms | All 15 p50, ms | Peak PSS median / highest, MiB | Peak RSS median, MiB |
|---|---|---:|---:|---:|---:|
| Node 1×4 | Default | 501.1 | 434.5 | 220.8 / 221.8 | 249.7 |
| Rust 1×4 | On | 504.0 | 465.3 | 174.7 / 175.1 | 178.8 |
| Rust 1×4 | Off | 545.7 | 457.0 | 161.2 / 172.4 | 169.7 |
| Rust 2×1 | On | 578.7 | 521.2 | 178.0 / 180.4 | 183.8 |
| Rust 2×1 | Off | 564.8 | 551.3 | 187.2 / 199.4 | 199.5 |
| **Rust 4×1** | **On** | **423.3** | **379.3** | **195.0 / 202.3** | **205.8** |
| Rust 4×1 | Off | 434.7 | 401.9 | 233.9 / 246.3 | 249.3 |

- **Equivalence.** All 21 processes produced the same 19,927,592 bytes of raw Float32 query and document outputs and Float64 scores including warmups. SHA-256 `ebf4f660881d194a80e56698fbc6f7a3d8b1717bc7e7e501c5633c300fe8d7a7`. Pretokenized replay leaves native tokenization untested.
- **Latency.** Each column takes the median of three fresh-process medians. The 24-document medians were 599.1 / 501.1 / 461.5 ms for Node and 434.4 / 313.7 / 423.3 ms for Rust 4×1 with arena. The reduction between medians was 15.5%. Pairing by query and round gave a median reduction of 25.4% across nine observations (8 faster), and 21.4% across all 45 (39 faster). Against Rust 1×4 with arena, 4×1 won 44/45 with a 19.2% median paired reduction. These are repeated observations of 15 queries.
- **Scope.** The timed interval covers document inference and scoring. Tokenization, query encoding, process startup, IPC, retrieval and cache behavior are outside it. Median process peak PSS fell 25.8 MiB against the stripped Node control. The projected 80–120 MiB production saving remains unproven. Do not compare the replay directly with the 500 ms MCP limit.
- **Provenance.** Linux x64 WSL2, Ryzen 7 3800X, one-minute load 4.21–7.09 at run starts. Three interleaved rounds, one process at a time, sampled from smaps_rollup about every 10 ms. The disposable harness used `gcc -O3 -c shim.c`, `rustc -O` linked to the installed libonnxruntime.so.1 and `uv run --no-project --offline python bench.py`. Input SHA-256 `13a879ad8d35b2a285e8fb7234ebf2df398d4a549d109dc92d9997c1f14537d4`. Harness, inputs and raw logs were removed. A fresh replay requires recapture and reconstruction.

## Delivery plan

**Goal and proof.** An offline MCP client launches the managed installation, searches a pinned root, stays connected through hibernation and receives a fresh ranked answer after wake. Prove the same journey with three clients, including an edit while parked and recovery from invalid derived navigation. Keep lifecycle variations separate from the frozen performance workload. Start by establishing valid seeds and an explicit recovery control.

**Architecture and baseline.** Keep Rust broker supervision, TypeScript authorization, publication authority, source verification, dirty overlays, compiler intelligence and MCP contracts. Change only LateOn execution behind the existing reranker boundary. Use the [registered contract](../../evals/runtime-memory/contracts.mjs) and [workload](../../evals/runtime-memory/workload.mjs). Compare worker variants on identical Native retrieval inputs separately from the historical paired baseline. The failed trial above remains on record.

**Verification and TDD route.** Configured mode off, strict TDD skipped. Follow repository requirements for deterministic failure injection before repairs, differential checks for unchanged behavior, and mutation checks for any new fast path. Execute inline, one heavy job at a time in isolated state. Stage 3.7A records executed checks. Stages 3.7B–D remain planned work.

### 3.7A — Steady state and recovery, 13 December

**Measurement gate complete. Production qualification remains open.** The [runner](../../evals/runtime-memory/run.mjs) now [registers the seed condition](../../evals/runtime-memory/README.md#navigation-seed-conditions). The [inspector](../../evals/runtime-memory/seed-snapshots.mjs) uses installed Core in a separate process before bootstrap and after shutdown. Preparation time is reported separately. All setup, full-debug work, idle and wake remain measured. The original failed trial stays in the record.

| Valid TruffleHog control | Load at start, 1 min | Preparation, s | Bootstrap PSS, MiB | Peak PSS, MiB | Peak RSS, MiB | Clean p50 / p95, ms | Ranked wake, ms | Idle max PSS, MiB |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | 4.49 | 7.00 | 538.1 | 696.6 | 781.6 | 569.0 / 743.4 | 3,090.0 | 7.13 |
| 2 | 4.28 | 5.94 | 528.7 | 686.0 | 780.6 | 523.3 / 657.5 | 2,579.5 | 7.73 |
| 3 | 1.75 | 6.21 | 522.7 | 690.6 | 779.0 | 575.5 / 744.5 | 1,833.5 | 7.84 |
| **Median** | **4.28** | **6.21** | **528.7** | **690.6** | **780.6** | **569.0 / 743.4** | **2,579.5** | **7.73** |

Every peak occurred during full-debug qualification. At those peaks the engine used 343.2–346.5 MiB and LateOn used 271.1–280.7 MiB. The median gaps are 40.6 MiB, 69.0 ms clean and 579.5 ms wake. Trial 3 disproves a universal two-second wake floor inferred from the earlier instrumented timings. Three observations cannot attribute the variation to host load. Apply the limits to each trial individually.

- **Controls.** Three original snapshots were readable. All three became invalid after copying. Preparation rebuilt one snapshot per root at its destination and all three reopened on unchanged publications. Each measured single-root trial independently prepared one derived snapshot. Its device, inode, size, mtime and ctime remained identical through shutdown, establishing zero published rebuilds during measurement. All 45 full-debug queries reranked, with no stale reads, dropped samples, protocol errors or surviving processes. Each trial reproduced 11/15 first hits, 13/15 top-ten hits and 0.7833 MRR.
- **Recovery proof.** A separate managed replay used valid, moved and single-byte-corrupted snapshots on the same publication. All 15 clean and 15 full-debug responses per condition matched after [existing normalization](../../evals/runtime-memory/exp-32a-equivalence.mjs). Clean and debug content SHA-256 values were `9f4ca834cdb22b3aa9b2077b87ae5900da87ff8fc30391dc480670c1e6e28a2c` and `858ec27f5d2578689e6fa02f2b5d638e89287603b78d4467fa7770b1223d96db`. Core rejected both invalid copies and reopened their replacements. A [fault-injection test](../../evals/runtime-memory/seed-snapshots.test.mjs) interrupts the rebuild before rename, checks that no partial final snapshot is accepted and verifies successful retry.
- **Reproduction.** Use the [commands above](#reproduction-and-scope) at runtime `8cf13ef1` with the 3.7A harness, one fresh directory per trial, pairs 1–3, and the same workload digest. Linux x64 WSL2, Ryzen 7 3800X, Node 24.19.0, Node LateOn 1×4, 3,630 installed and model files checked. Use `--repos trufflehog,tessera,claive` for the three-root seed check. The frozen commits were TruffleHog `bcfcf73a`, Tessera `e9b3328a` and Claive `9b998016`. The separate response capture was disposable. The pinned Phase 1 baseline predates persistent snapshots. Only its shard-only behavior was exercised with a test double. Historical paired performance, three-root performance and ARM64 remain in 3.7D.

**Registered recovery diagnostics.** The moved run completed at 790.9 MiB peak PSS. The first corrupt run reached 782.6 MiB and completed all searches, then a parked diagnostic timed out. A single sample took 106.3 s and the one-minute host load reached 140.11. The cause of the stall remains unresolved. Post-exit inspection verified the replacement and matching results. Keep that run incomplete. A separate corrupt run with unchanged settings completed the missing wake and reopen checks at 788.9 MiB peak PSS. Both completed recovery runs matched the controls on clean fingerprints and full-debug ranking evidence. Both were rejected for steady-state admission as intended. No processes remained. Do not pool recovery timings with the controls.

**Measurement lesson.** A successful seed copy and matching answers hid a rebuild. Retain the installed reader check and publication witnesses on future runs. For timeouts, inspect the recorded sample duration and host load before attributing the delay to a runtime component.

### 3.7B — Shorten wake without losing maintenance or integrity

- **Maintenance.** With A's control, trace [SharedRuntime startup](../../packages/mcp/src/server/shared-runtime.ts) through checkpoint restore and first response. Move the synchronous sweep out of that path. Preserve sole ownership, lease guards, retries and shutdown cleanup. Verify it eventually runs under repeated wakes, cannot collect a live generation and leaves no timer or task on shutdown. Undo the scheduling change on starvation, unsafe deletion or no repeatable benefit.
- **Collection open.** Profiling can start independently. In [openArtifact](../../packages/core/src/vectordb/native-artifact.ts), time digest reads and SHA-256 separately from header and offset reads, metadata decoding, JSON parsing and validation. Account for executable verification separately. Compare matched cold and warm opens and ranked wake. Keep full verification unless a material cost and equally strong replacement are demonstrated. Inode or stat identity alone cannot establish unchanged bytes. Test same-size overwrite, replacement, truncation, malformed metadata and checksum failure before accepting any change. Reject corrupt data before serving results. Revert to full verification on uncertainty.
- Measure each change separately against A with matched output digests and process peaks. If the digest is immaterial, close that branch. Worker development can proceed independently of the hash result.

**3.7B findings, Linux x64.** The original synchronous sweep ran between engine readiness and checkpoint restore on all three instrumented wakes (190.5, 193.3 and 180.1 ms). Running it immediately after a response moved the stall to a back-to-back search (358–389 ms in two candidate wakes versus 212 ms in one control). Discarded this variant. The second control did not park within the diagnostic window. The final native host waits for one quiet second after operations drain, cancels the timer on new activity or shutdown, and flushes pending maintenance after hibernation commits. Sustained activity can postpone the sweep until idle or park. The synchronous owner lock, mutation and reader guards remain in force. Standalone startup is unchanged.

**Matched diagnostic.** Used the 3.7A managed launcher and seed tooling with frozen TruffleHog `bcfcf73a`, Native publication `16db8370-4365-4f7f-8d33-4bcc1aeac761` and the registered single-root wake query. A disposable driver (`node wake.mjs base 3`, then `node wake.mjs candidate 3`) copied and prepared independent valid seeds, checked publication and snapshot continuity, sent the query twice, waited two seconds, requested diagnostic park, verified sleeping and repeated the pair on each fresh engine. This timing comparison isolated the compiled shared runtime. Subsequent fixes to retry denied ownership and defer passive cleanup until commit were checked separately. Sampled the process tree every 200 ms through the first answer. These forced parks do not qualify connected idle or production peak memory.

| Three wakes per build | First answer (ms) | Median (ms) | Immediate repeat median (ms) | Median sampled wake peak PSS (MiB) | One-minute load range |
|---|---|---:|---:|---:|---:|
| Original | 2652, 2711, 2751 | 2711 | 315 | 452.4 | 13.34–13.75 |
| Quiet interval | 3269, 2170, 2028 | 2170 | 239 | 442.2 | 10.32–10.69 |

All six wakes matched on results and recommended action (SHA-256 prefix `4b99d67d`). Both initial attachments matched each other (`929ca7a6`) but showed a file-level first result where wake returned a symbol. This variation also occurred on unchanged startup. Investigate separately before qualification. Host load differed, so the full 541 ms gap cannot be attributed to maintenance. All six wakes missed 2 seconds.

**Keep full integrity verification.** Medians in ms for the same 68.1 MiB collection, three opens each. For isolated opens, `uv run --no-project --offline python opens.py` launched fresh Node readers against a disposable copy, evicting only that copy with POSIX_FADV_DONTNEED before each pair. Linux mincore confirmed 0 then 17,433 resident pages. Host load was 10.19–10.98. Executable verification is separate from open.

| Condition | Digest reads | SHA-256 | Header/index | Metadata read | Decode | JSON parse | Row validation/build | Whole open | Executable |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Cold pages | 54.88 | 42.40 | 0.56 | 3.59 | 2.93 | 20.67 | 15.97 | 144.35 | 1.34 |
| Resident pages | 19.48 | 37.18 | 0.42 | 2.45 | 2.19 | 18.80 | 20.37 | 106.68 | 1.14 |
| Ranked restore | 15.22 | 36.62 | 0.25 | 1.60 | 1.68 | 10.08 | 6.67 | 72.86 | 1.02 |

The prior 248 ms estimate cannot be assigned to SHA-256 alone. Digest reads plus hashing cost about 52 ms on restore. No equally strong cheaper replacement was demonstrated. Leave the descriptor and full checksum checks intact. Both temporary drivers were diagnostic only.

**Ordering and failure checks.** An instrumented candidate run timed out at the 180 s client deadline amid severe host contention (load reached 139, swap usage 7.3 GiB). It exited cleanly. A separate retry with unchanged settings confirmed one sweep after both responses on every restored engine. Keep these timings out of the uninstrumented comparison. Review identified two lifecycle issues. A denied sole-owner lock now leaves the sweep pending for the next quiet interval or committed park. Preparing or aborting a checkpoint no longer forces the sweep. The engine flushes after sending `hibernate_committed`. Focused tests covered admission refusal, burst deferral, cancellation on shutdown, aborted park, reader and mutation leases.

**Final installed check and measurement lesson.** A 500 ms park request after initial attachment also left the final engine active. Waiting 2.5 s on initial attachment and requesting park 500 ms after the first restored burst exercised the committed fallback before the quiet timer. Two restores matched the control digest and each swept once after both replies. All trial processes exited. For faster diagnostic iterations, check a back-to-back pair and park readiness first, reuse the attached broker for repeated wakes and keep heavy workloads serial. Preserve fresh paired installations and the full idle window for production qualification.

### 3.7C — Qualify a crash-isolated LateOn candidate

1. Before candidate measurements, extend [plan registration and validation](../../evals/runtime-memory/contracts.mjs), [receipt reading](../../evals/runtime-memory/state-evidence.mjs) and [plan tests](../../evals/runtime-memory/plan-treatment.test.mjs) together. Preserve historical declarations. Attest actual session count, concurrent callers, intra-op threads, arena and CPU affinity for every initialization including wake. Reject missing or mismatched receipts. Define the bounded policy for hosts with fewer than four available CPUs before testing them. Keep model revision, profile ID, digest, D24, batch one and all acceptance rules fixed.
2. Reuse [LateOnReranker](../../packages/mcp/src/server/lateon-reranker.ts) for selection, deadlines and child supervision. Implement one isolated Rust candidate owning the shared session, bounded work queue and ordered results. Keep model integrity checks, cache identities and limits, cancellation and cleanup. Resolve ORT distribution, tokenizer parity and x64/ARM64 packaging before adding a dependency or build requirement. Obtain approval for any such addition. No broker inference or permanent dual execution.
3. Compare against the [Node encoder](../../packages/mcp/src/server/lateon-reranker-encoder.ts) from original text through token IDs, masks, skipped rows, Float32 outputs, Float64 scores and tie order. Include the effective 2,047-token cap, Unicode, mixed lengths, cache hits and misses, the prior 90 comparisons and all 45 registered queries on Native. Exercise concurrent completion out of order, timeout, cancellation during inference, child crash and restart. Require no late reply, leaked work or partial cache publication. Run `node --test evals/runtime-memory/plan-treatment.test.mjs` and the focused LateOn execution-plan and reranker tests.
4. Compare installed Node and candidate on the same Native state before changing launch timing. Then overlap startup with [checkpoint restore](../../packages/mcp/src/server/native-runtime-engine.ts) only when ranked demand and provider eligibility are known. Prove one initialization, no model launch for passive attachment or disabled reranking, and safe drain on cancellation. Measure overlap and peak PSS together. Drop early launch if it worsens the combined outcome.

Stop on drift, unsupported packaging or lifecycle failure. Restore the matched Node installation. Reconsider the single-isolate Node fallback only if the native path fails qualification. Retire the superseded Node worker and encoder execution path only after D passes and the final package passes again without them. Preserve a tested rollback installation.

**3.7C decision.** Keep Node as the default. The opt-in [Rust child](../../packages/mcp/native/runtime-transport/src/bin/satori-lateon.rs) passed exactness and lifecycle checks. It improved latency in three paired diagnostics but increased process-tree memory. The projected 80–120 MiB saving did not materialize. Do not promote without 3.7D.

**Boundary.** The broker retains no inference state. The supervised Node worker reuses tokenization, masking, normalization, scoring and bounded caches. It stages native cache writes until the entire request succeeds. The Rust child owns one CPU session and one to four concurrent batch-one calls. Each caller can have one outstanding tensor. Lane numbers route completions and the worker orders final results. The Linux parent-death signal covers abrupt supervisor death. Both Linux binaries were built with the pinned Rust 1.97.1 toolchain and verified with `node scripts/build-native-runtime.mjs --verify`. The packed archive contained both pinned executables. They add about 771 KiB unpacked together. The ONNX library comes from the existing 1.30.0 package. The [registration and opt-in instructions](../../evals/runtime-memory/README.md#shared-session-lateon-candidate) isolate the candidate by asset hash. Omit the opt-in to return to Node.

**Parity and failures.** Captured 899 candidate documents across 45 Native queries on frozen TruffleHog `bcfcf73a`, Tessera `e9b3328a` and Claive `9b998016`. The [worker replay](../../evals/reranker-benchmark/qualify-native-lateon.mjs) passed 90 ordered Float64 comparisons against this capture and between implementations, plus four probes for mixed lengths, Unicode, the 2,047-token limit, ties and cache reuse. Separate instrumentation compared the multiset of SHA-256 digests for input text, IDs, attention masks, raw Float32 output and retained rows. All 883 actual encodings per arm matched, including probes. Cache hits and duplicate groups need no new inference. On ARM64 a separate five-document worker smoke using the installed library and model matched Node at two available CPUs and two callers. This does not establish ARM64 workload performance.

A disposable Linux supervisor probe waited for the inference child to read an input before cancellation, forced child exit and injected deadline expiry. Each returned its expected error, a subsequent search matched the reference and no pending request remained. Tests cover reversed completions, unpublished cancelled writes and rejection of missing handshake evidence. Passive attachment produced no plan. A separate installed run with reranking disabled produced no LateOn plan or process on startup or wake.

**Paired x64 diagnostics.** On `8cf13ef1` plus working changes, used the managed offline installation with compiled candidate files and verified assets in an isolated copy. Both arms used that same installation, with only the candidate opt-in differing. A disposable driver ran `node managed.mjs <rust|node> candidate trufflehog` in order Rust/Node, Node/Rust, Rust/Node. Each fresh state prepared the same valid publication, ran the 15 queries in order including first use, requested diagnostic park after 2.5 seconds, verified sleeping, repeated the first query and verified publication continuity on exit. Sampled process-tree PSS every 200 ms during requests and at answer. All 96 responses matched by query on results and recommended action. Each engine recorded one plan, including after wake. One-minute load ranged from 2.81–4.17 for Node and 2.63–3.82 for Rust.

| Pair | Node / Rust 15-query p50 (ms) | Node / Rust ranked wake (ms) | Node / Rust sampled peak PSS (MiB) |
|---|---:|---:|---:|
| 1 | 486.6 / 412.6 | 1440.5 / 1423.5 | 595.7 / 630.3 |
| 2 | 557.6 / 384.0 | 1863.4 / 1302.5 | 577.2 / 640.6 |
| 3 | 663.9 / 491.4 | 1566.3 / 1509.9 | 592.9 / 627.9 |
| Median | 557.6 / 412.6 | 1566.3 / 1423.5 | 592.9 / 630.3 |

Median sampled wake peak rose from 439.1 to 484.7 MiB. The extra memory belongs to the measured topology as a whole. These data cannot attribute it to specific allocations. The diagnostic omitted full-debug traffic, the 130-second idle period and concurrent roots. In 3.7A peak memory occurred during full-debug traffic, so a 630.3 MiB diagnostic peak does not establish compliance.

**Startup overlap deferred.** [Broker restore](../../packages/mcp/native/runtime-transport/src/broker.rs) holds client messages until the engine is active. The [search coordinator](../../packages/mcp/src/core/search-request-coordinator.ts) first establishes eligible ranked demand after restore. Starting a model earlier would require speculative launch or a new contract transferring demand before restore. Neither was introduced. Existing warmup still overlaps retrieval. No pre-restore performance claim.

**Measurement lesson.** The first TruffleHog index timed out in Potion under severe memory pressure. A fresh run passed at unchanged settings. Claive's status poll reported an error but the publication was present. Installed Core reopened it and all 15 queries succeeded. Inspect publication state before repeating expensive setup and preserve the status failure separately. Use parallel work for independent code and evidence checks while keeping heavy jobs serial.

### 3.7D — Installed acceptance and rollback

**Outcome.** The installed trial series stopped after two complete x64 pairs and one ARM64 candidate run. The earlier candidate exceeded the single-root PSS limit on both hosts. The ARM64 run also missed search and wake limits. The original plan below is historical. The direct Rust worker subsequently became the default by explicit decision, without completing the matrix. Set `SATORI_LATEON_NATIVE_WORKER=0` for the Node fallback.

**Current implementation.** The TypeScript engine starts Rust directly. Rust owns tokenization, model inference, MaxSim, ranking and caches. The former Node supervisor is gone. The [model module](../../packages/mcp/native/runtime-transport/src/bin/lateon/model.rs) owns LateOn-specific configuration and math. The [ranking module](../../packages/mcp/native/runtime-transport/src/bin/lateon/rank.rs) schedules documents by encoded length and publishes cache writes after successful completion.

**Scheduler comparison.** On Linux x64, doubling the sum-of-squares budget to 2 × 1,024² let two 1,024-token documents run together. Median latency for eight such documents fell from 1,800 to 1,209 ms. Median peak worker PSS rose from 184 to 258 MiB. Eight 512-token documents took 249 and 240 ms respectively (189 and 192 MiB). A mixed group of 2,047, 1,024, 769, 512, 512, 320, 220 and 120 tokens took 1,314 and 1,235 ms (375 MiB for both). The budget limits concurrent work, not total resident memory.

The temporary Node probe ran three alternating pairs per input using fresh Rust workers, four available callers, one ONNX session and one intra-op thread. It timed the first request after readiness, sampled worker PSS every 10 ms and checked exact ordered results. One-minute load ranged from 4.65 to 5.72. The final x64 build also matched the original results in nine replays after the model extraction. These measurements cover the worker alone.

**Original qualification plan**

- Run `pnpm release:smoke:cli` and `pnpm release:smoke:mcp`. Record commits, versions, model identities, installed and packed sizes separately. Check offline launch, reuse, repair, reranking disabled and optional Voyage configuration. Check release version requirements before publication.
- Run the [managed harness](../../evals/runtime-memory/README.md) on real Linux x64 and ARM64 with separate compatible seeds and three fresh paired repetitions per scenario. Include setup and wake in whole-tree PSS sampled every 200 ms. Require single/three-root peaks ≤650/750 MiB, clean p50 ≤500 ms, first ranked wake ≤2,000 ms and maximum connected idle ≤40 MiB after 120 s. Observe 130 s attached idle. Report every simultaneous answer and use the earliest ranked answer per contract. Across nine waves per three-root trial, both request and wave p95 medians must be no worse than the paired baseline. Preserve per-trial failures, quality by query, RSS, disk, load, commands and latency distributions.
- Through normal clients, test incremental indexing, graph queries, dirty overlays, revision and fingerprint mismatches, workspace isolation, pagination and watcher visibility after wake. Hold a reader on A while a worker publishes B. Verify A completes consistently and new reads use B. Release A and run a no-edit sync. Only A may be reclaimed. Repeat with interrupted publication, failed deletion and retry, cancellation, corrupt snapshot and cold restart. Require no stale evidence, leaked leases or surviving processes.
- Promote only after all gates pass. On failure retain Node and isolate the failing owner. Restore the previous matched runtime and independent state or rebuild a compatible index. Never open Native collections with the legacy engine. Revisit N-API consolidation only for a measured three-root memory miss attributable to query processes, and persistent vectors only for a wake miss attributable to repeat encoding. Keep speculative cache tuning, earlier rejected storage layouts and ranking-depth cuts closed.
