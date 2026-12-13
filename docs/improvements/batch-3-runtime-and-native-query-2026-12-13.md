# Batch 3 — Runtime simplification and native queries

Updated 13 December 2026 against runtime `d229e6ed` and plan `64e44052`. **3.7 is open. The first single-root candidate failed three performance limits.** Stage 3.3 passed focused retention checks. The remaining retention question is whether the installed worker and parent reproduce the same lifecycle with live clients. No production code changed in the initial qualification.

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

## 3.7 — Delivery checklist and remaining gates

Run one heavy job at a time. Use isolated state and pinned inputs. Keep the active installation and indexes untouched.

1. **Package and recover.** Record commits, package versions, architecture and model identities. Verify clean local installation, offline launch, managed reuse, repair, optional Voyage configuration and packed release smoke tests. Record installed and packed sizes separately. Check release version requirements before publishing.
2. **Exercise retention across processes.** Hold a real reader on A while a worker publishes B. Verify A finishes consistently and B serves new reads. Release A, complete a no-edit sync and verify only A is reclaimed. Exercise interrupted publication, failed deletion and retry, cancellation, corrupt snapshot rebuild and cold reopen. Stop on lost data, stale evidence, orphaned work or a leaked lease.
3. **Measure the combined runtime.** Replay the [registered managed workload](../../evals/runtime-memory/README.md) on matched baseline and candidate installations with separate compatible indexes. Include one and three roots, cold wake, warm search, incremental indexing, graph queries, concurrent clients, parking and restart. Report quality by query, latency distributions, three-run medians, peak RSS, PSS, disk, load and commands. Verify real ARM64 execution separately. Cross-built binaries alone leave that gate open.
4. **Decide.** Require intact publication, freshness, isolation, ordering, pagination and offline contracts. Investigate changed rankings and repeatable regressions against the paired baseline. Stop when those checks pass or a specific regression identifies its owner. Avoid speculative tuning. For rollback, restore the previous matched runtime and its independent state or rebuild a compatible index. Never point the previous engine at the new collection format. Snapshot-only failures can rebuild from verified shards.
