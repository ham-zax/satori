# Cross-Model Agent-First MCP Ergonomics & Lookup Plan, 30 November 2026

Status: Stream 1 contract, native telemetry custody, and passive trajectory scorer implemented on the isolated integration branch (30 November 2026), including a verified managed-native join across hibernation/wake. Hosted schema acceptance and per-family promotion remain open; Streams 2–4 proposed. Native-runtime performance follow-ups remain deferred.
Prototype baseline: `264f8f09`; integration control must include the qualified navigation-snapshot milestone and final runtime receipts in [native-runtime-memory-2026-11-29.md](native-runtime-memory-2026-11-29.md).
Synthesis inputs: 48-hour and all-time multi-client WebHarness telemetry (`telemetry.jsonl`), live MCP reproductions on `264f8f09`, prior ergonomics evidence ([agent-first-mcp-ergonomics-plan-2026-11-23.md](agent-first-mcp-ergonomics-plan-2026-11-23.md), [mcp-ergonomics-a5-default-on-2026-11-25.md](mcp-ergonomics-a5-default-on-2026-11-25.md), [satori-codemode-plan-2026-11-27.md](satori-codemode-plan-2026-11-27.md), [native-runtime-memory-2026-11-29.md](native-runtime-memory-2026-11-29.md)), read-only `gpt-6-astra` reviews (`ac5f1dafa896`, `4adb6a0a776b`), and Satori-specialist architecture review of prototype worktree `88bac4d34f93`.

---

## 1. Executive Thesis & Ownership Boundary

Satori's evidence-integrity machinery (atomic Publications, hash/span validation, workspace authorization, dirty-source honesty, and replay-safe continuations) is stronger than its day-to-day workflow ergonomics. The objective is **not** to make agents call Satori more often, nor to let WebHarness-specific routing quirks dictate Satori's architecture. The objective is to **help autonomous coding agents reach correct, verified, actionable code evidence with fewer calls, lower latency, and lower context consumption** across Claude, OpenAI (Codex/ChatGPT), Gemini, and budget/open models—while keeping all 12 tools (including `call_graph`, `find_references`, `trace_path`, `detect_changes`, and `architecture_overview`) intact.

| Satori owns | Agent harness owns |
|---|---|
| Finding unfamiliar code and implementation owners | Reading already-known files directly |
| Exact source-occurrence discovery (explicitly literal / diagnostic) | Arbitrary shell and filesystem operations |
| Publication-backed source evidence | Tool routing and cross-server scheduling |
| Caller, dependency, and impact analysis | Model-specific tool-schema adaptation |
| Search relevance and freshness guarantees | Transport reliability and output visibility |

---

## 2. Verified Ground-Truth Evidence

### Live Multi-Client Telemetry (`telemetry.jsonl`, observed 30 November 2026)

* **Outer call mix:** `default` (OpenAI Codex / ChatGPT): `3,923`–`3,936`; `gemini`: `1,229`–`1,234`.
* **Satori tool distribution (all-time in window):** `default:search_codebase` `44`, `gemini:search_codebase` `18`, `default:read_file` `17`, `gemini:list_codebases` `8`, `default:file_outline` `6`, `default:list_codebases` `2`, `default:manage_index` `1`. Zero live calls to `continue_search`, `call_graph`, `find_references`, `trace_path`, `detect_changes`, `architecture_overview`, or `run_script` during a window dominated by release and memory maintenance on known paths.
* **Denominator caveat:** Native `dev/read` (`1,593`), `dev/exec` (`1,644`), `dev/bash` (`484`), and `dev/search` (`416`) on `satori` include git operations, tests, edits, and reads of already-known paths—all legitimate native-tool territory. Headline call share is not a valid product metric.
* **Immediate next call within 2 minutes of `satori/search_codebase`:** `default -> dev/read` (`21`), `default -> dev/bash` (`9`), `default -> dev/exec` (`8`), `default -> dev/search` (`6`), `default -> satori/search_codebase` (`3`), `default -> dev/edit` (`3`), `default -> satori/read_file` (`2`), `default -> dev/wait` (`2`), `gemini -> dev/read` (`1`), `gemini -> dev/exec` (`1`). Over half of follow-ups immediately read the file through Dev rather than following `read_file(open_symbol)`.
* **Latency:** Pre-native rollout (29 Nov, `n=40`): `13.9 s` p50 / `21.7 s` p90 / `23.3 s` max (batch durations included). Post-native rollout (30 Nov, `n=3`): `433 ms` warm, `4.67 s` cold/sync.

### Live & Component Reproductions on `264f8f09`

* **Literal error-string miss:** Querying `search_codebase` on `/home/hamza/repo/satori` with both unquoted `Managed Satori runtime package identity is incomplete` and quoted `"Managed Satori runtime package identity is incomplete"` returned 8 results and **missed** `packages/cli/src/runtime-upgrade.ts:224,241`, even though `readInstalledMcpLauncher` in that exact file is indexed and returns full 61-line `hydratedExactSource` on an identifier query.
* **Signature-only preview on top semantic hit:** Querying `"continue_search expectedOffset continuation handle replay check"` ranked `continueOwned` (`packages/mcp/src/core/search-request-coordinator.ts:2295-2334`) at `#1`, but returned only a 5-line signature preview (0 body lines), sliced `#2` mid-word (`"alid search result-set checkpoint replay"`), stripped indentation, and spent ~6.4 KB on envelope metadata while rationing actual code to ~200 bytes.
* **Live advertised catalog (`packages/mcp/src/tools/registry.ts`):** `23,066` serialized UTF-8 bytes across 12 tools (`search_codebase`: `4,652 B` / 15 top-level params; `call_graph`: `3,071 B` / 6 params; `find_references`: `2,624 B` / 7 params; `read_file`: `2,369 B` / 8 params; `file_outline`: `2,349 B` / 9 params; `continue_search`: `1,080 B` / 3 params; `run_script`: `493 B` / 1 param).

---

## 3. Structural Problems Ranked by Cross-Model Impact

1. **"Exact" is an overloaded ranking signal, not a reliable literal-search contract.**
   * **Evidence:** `packages/mcp/src/core/search-lexical-scoring.ts:191` sets the same `exactLexicalMatch` boolean for both a complete quoted phrase and individual whole-word hits. `packages/mcp/src/core/search-query-support.ts:790,971` scans at most `128` files / `2 MiB`, sorts by `exactLexicalMatch`, content evidence, and earliest line (not phrase completeness), and keeps `16` candidates. Component probes confirmed a partial-word hit (`cli-command.ts`) outranks the exact phrase (`runtime-upgrade.ts`), and unquoted error text disables the tracked supplement completely.
   * **Why patches fail:** Raising the 128-file cap only shifts the failure to larger repositories; boosting phrase weight cannot recover a file excluded before ranking.
2. **Source delivery is coupled to retrieval route rather than source authority.**
   * **Evidence:** `A5` (`hydrateExact`) requires one unique exact-registry hit, no relationship expansion, clean source, and no continuation (`packages/mcp/src/core/search-exact-fast-path.ts:457`, `search-exact-registry-hit.ts:98`). Every ordinary semantic/hybrid hit falls back to `buildSearchGroupPreview` (`search-response-helpers.ts:895`), which returns 5 whitespace-collapsed lines (often only a signature).
   * **Why patches fail:** Raising preview lines from 5 to 7 still breaks on long signatures and does not select query-relevant body lines. Relevance uncertainty and source-byte authority are independent.
3. **Runtime validation erased the machine-readable schema on `read_file(open_symbol)`.**
   * **Evidence:** `packages/mcp/src/core/symbol-context-public-contract.ts:174` uses `z.unknown()` with custom post-parse validation, causing live `tools/list` to advertise `contractVersion`, `symbolId`, `symbolLabel`, `context`, and `continuation` as `{}`. Meanwhile `search_codebase` mixes everyday task arguments with operator tuning (`reservation_policy`, arbitrary `flags`, `debugCandidateLimit`) and splits `limit` (frozen total) from `disclosureLimit` (visible page).
   * **Cross-model constraint:** Claude benefits from clear descriptions and examples alongside JSON Schema; OpenAI strict function calling prefers typed, closed objects; Gemini has schema-complexity ceilings. A small, shallow, typed common path verified on each host adapter helps every family without overfitting.
4. **Relationship capabilities exist, but the default discovery flow does not surface their payoff at the decision point.**
   * **Evidence:** `search-response-helpers.ts:518` defaults `recommendedNextAction` to `read_file`. `call_graph` accepts `{file, symbolLabel}`, yet its description leads with requiring a graph-ready search result.
   * **Why patches fail:** Prompting models to "use `call_graph` more" measures compliance rather than utility, while deleting relationship tools before measuring demand on impact/caller tasks would discard irreplaceable capabilities.
5. **Repository-wide freshness warnings leave the agent to guess the scope of distrust.**
   * **Evidence:** `SOURCE_CHANGES_PENDING` (`search-response-helpers.ts:135`) fires at repository scope even when an agent edited one unrelated file, despite `exact-reference-search.ts:252` already distinguishing `current_source_text` vs. `published_source_text`.
   * **Why patches fail:** Hiding the warning breaks honesty; repeating it pushes agents to re-read clean files via Dev. Responses need separate, explicit statements for returned source bytes, symbol identity, relationship edges, and retrieval coverage.
6. **Cheap evidence operations still pay heavy provider-readiness and scheduling costs.**
   * **Evidence:** `packages/mcp/src/tools/provider-context.ts:81` (`resolveVectorBackedToolContext`) routes symbol reads and graph tools through `vector_only`, and search resolves provider context before the exact-registry fast path. The final registered runtime matrix measures x64 ranked wake at `2338/2958 ms` (one/three roots) against `2000 ms`, and ARM64 at `4198/7146 ms`. Despite serialized single-session reranking, the combined native-runtime treatment improves three-client request p95 by 82.7% on x64 and 80.0% on ARM64; preserve those gains ([native-runtime-memory-2026-11-29.md](native-runtime-memory-2026-11-29.md)).
7. **Evaluation coverage lags behind product default decisions.**
   * **Evidence:** `A5` was gated on one model (`deepseek-v4.1-flash-free`), one repo, and scripted Call 1; `CodeMode`'s `67.6%` token reduction came from synthetic replay of preselected facts. Unscripted multi-model selection across Claude, Codex/ChatGPT, Gemini, and budget models is not yet part of promotion gates.

---

## 4. Feedback Loop Policy: Passive Trajectory Telemetry Over In-Loop Self-Reports

**Decision:** Do **not** ask coding agents to log 2–3 lines of friction after Satori calls during normal sessions.

* **Why in-loop self-reporting fails:** It adds recurring attention and token overhead to every turn, only fires when the agent *already chose* Satori (missing the larger population that skipped Satori for `rg`), and produces plausible post-hoc rationalizations rather than reliable causal data.
* **Lightweight passive alternative:** Extend harness and Satori telemetry (`packages/mcp/src/telemetry/search.ts` + gateway trajectory logs) to correlate:
  * `request_id`, host/model identity (when available), schema version, dispatch/completion/visibility timestamps, nested-call IDs, and host truncation.
  * Returned targets/spans, source-authority class, continuation state, `recommendedNextAction`, and byte split (`source` vs. `metadata`).
  * Subsequent-call transitions within the same session—classified accurately:
    * `search_codebase -> dev/read` on a returned target = discovery followed by needed source (flag as duplication/distrust only when complete source was already hydrated).
    * `search_codebase -> rg/dev_search` finding a target **absent** from Satori results = high-confidence retrieval failure.
    * Schema validation errors and immediate retries = schema-ergonomics defect.
    * Calls dispatched before the previous result became visible = parallel dispatch, not ignored output.
    * Ambiguous transitions remain explicitly labelled `unknown`.
* **Targeted post-task audit (optional):** Only after a flagged anomalous session, ask one specific question with the exact tool output attached, treating the answer as a reproduction lead—never inside the active coding loop.

---

## 5. Five System-Level Bets

1. **Scoped source-occurrence retrieval contract (Bet 1 — revised):** Separate explicitly requested literal lookups (quoted phrases and high-signal diagnostic strings) from ordinary conceptual semantic queries. **Do not** run multi-thousand-file source scans on every 3+ word English query (all 45 queries in Satori's frozen qualification workload have ≥3 words, and scanning up to 4,096 files / 48 MiB per ordinary semantic query risks hundreds of milliseconds of latency regression on repos like TruffleHog with 3,454 files / 15.7 MiB). Reuse authorized published/current-source reading and hashing machinery with exact inner-byte fidelity. Either expose a truly executable, query/scope/source-hash-guarded continuation cursor for literal recovery, or report partial coverage honestly without emitting an unexecutable `resumeFrom` field. If broader exact recall is later needed, evaluate publication-bound text postings rather than repeated filesystem scans.
2. **Route-independent evidence composition & stop-when-sufficient actions (Bet 2 — revised):** Introduce one post-ranking evidence composer that covers both ordinary grouped hits and exact-registry hits when A5 cannot hydrate, budgeting response bytes across faithful indented excerpts, actionable freshness/coverage state, and remaining locators. Measure source I/O and context-size impact independently before making excerpts default-on. When complete verified evidence for the requested decision is already inline, **allow the agent to stop**—recommend `call_graph` or `call_context` only when relationship evidence is actually requested or useful, rather than automatically nudging another `read_file(call_context)` call after every complete symbol.
3. **Typed, shallow schemas & cross-layer correlation (Bet 3 — revised):** Replace `z.unknown()` (`{}`) in `open_symbol` with explicit closed typed schemas while preserving server-side validation diagnostics; demote experimental controls (`reservation_policy`, arbitrary `flags`, `debugCandidateLimit`) from the everyday advertised profile; add a single opaque continuation cursor alongside legacy `{handle, expectedOffset}`; fix `call_graph`'s description so `{file, symbolLabel}` callers do not think a prerequisite search is mandatory. For passive telemetry, establish a real cross-layer correlation contract: propagate the generated `request_id` (or accept a caller/transport request ID) through response metadata so harness trajectories can join it live, and record an actual fingerprint/hash of the advertised MCP tool catalog (`tools_catalog_sha256`) separately from the runtime index schema version (`runtimeFingerprint.schemaVersion`).
4. **Capability-specific readiness without regressing semantic warm-up (Bet 4 — revised):** Keep lazy initialization strictly for genuinely cheap operations (source reads, exact-symbol lookups, explicit literal lookups, relationship reads) so they never initialize or block behind embedding/reranking bootstrap, while guaranteeing cold/warm result equivalence. **Preserve `reranker.warmUp()` overlap for ordinary semantic searches** (do not delete warm-up overlap that hides cold LateOn ONNX startup behind readiness and retrieval—first ranked wake is currently `2,958 ms` against the `2,000 ms` target). Qualify readiness/scheduling changes independently against the measured native runtime and snapshot custody; the 24-trial measurement is complete but the original absolute performance gates remain unmet and deferred.
5. **Unscripted cross-model outcome promotion (Bet 5):** Extend `evals/agent-discovery/ergonomics-scorer.mjs` and telemetry to compare native-only, current hybrid, and treatment hybrid with **unscripted Call 1** across Claude, GPT/Codex, Gemini, and one budget/open model over three repositories (known paths, unknown ownership, literals, relationships, dirty edits, cold wake). Promote changes only on per-family task outcomes, never on raw Satori call share.

---

## 6. Simplification & Consolidation List (What to Fold vs. Keep)

**Simplify / fold / demote:**
1. Demote experimental search knobs (`reservation_policy`, arbitrary `flags`, `debugCandidateLimit`) out of the everyday advertised profile.
2. Consolidate `A5` attachment, ordinary previews, and symbol excerpts behind one evidence-budget owner while preserving distinct source-authority labels.
3. Demote non-actionable infrastructure metadata (`servedCollection`, `rankedSetDigest`, repeated `indexedAt`, verbose `structuralAnalysis`) to debug mode.
4. Repair `{}` (`z.unknown()`) on `open_symbol`, unify internal target resolution across reads/references/graphs, and evaluate a single opaque continuation cursor.
5. Keep all 5 relationship tools (`call_graph`, `find_references`, `trace_path`, `detect_changes`, `architecture_overview`) intact while sharing underlying evidence and composition primitives.

**Preserve unconditionally (durable truth):**
* Atomic Publication acquisition and `PreparedPublicationReadSession` lease custody, source-hash and span validation, workspace authorization, honest partial coverage, bounded traversal, continuation replay checks, and explicit cancellation/drain ownership.

---

## 7. Four-Stream Independently Qualified Integration Plan

Do **not** integrate all streams as one monolithic change. Split prototype worktree `88bac4d34f93` into four independently qualified PRs/streams:

### Stream 1 — Contract Ergonomics & Live Telemetry Correlation
* **Scope:** Typed closed `open_symbol` public schema, demoted experimental search knobs, single opaque continuation `cursor` (preserving legacy `{handle, expectedOffset}`), `call_graph` description fix, hardened transition classifier (`ergonomics-scorer.mjs`), and real end-to-end passive telemetry correlation (propagated `request_id` + advertised MCP tool-catalog hash separate from runtime index `schemaVersion`).
* **Exit gates:**
  * Full `tools/list` stays `<= 24,576 B` with zero `{}` properties under `open_symbol`.
  * **≥95% first-attempt schema validity** on changed contracts in every tested model family (Claude, GPT/Codex, Gemini, budget/open).
  * One demonstrated live end-to-end joined trajectory witness (not synthetic-only scorer tests).
  * Zero regressions in publication authority, authorization, span validation, or continuation replay.

### Stream 2 — Route-Independent Evidence Delivery & Stop-When-Sufficient Actions
* **Scope:** Unified `composeSearchEvidence` covering both grouped semantic hits and exact-registry hits when A5 cannot hydrate (preserving A5 without duplication), plus decision-aware `recommendedNextAction` that surfaces `call_graph` when relationships are requested and **allows the agent to stop** when complete symbol source is already sufficient (no automatic `call_context` nudge on non-relationship lookups).
* **Exit gates:**
  * Independent before/after measurement of source I/O overhead, response byte split, and context consumption.
  * On eligible discovery tasks: **≥1 fewer call** to sufficient evidence and **≥20% median reduction in time to verified evidence**, with zero drop in strict correctness and **≤5%** total input-token regression per family.
  * Caller/impact tasks demonstrate measurable source-backed relationship value; maintenance tasks remain free to use native reads.
  * Host truncation preserves required evidence and recovery handles.

### Stream 3 — Scoped Literal Retrieval (No Tax on Conceptual Search)
* **Scope:** Reliable exact-literal lookup for explicitly quoted literals (preserving exact inner bytes/whitespace) and explicitly recognized diagnostic-string queries—**never** invoking multi-thousand-file source scans on ordinary 3+ word conceptual semantic queries. Honest partial coverage reporting, with a literal continuation mechanism exposed **only** when publicly executable, query/scope-bound, and source-hash-guarded against file drift. Evaluate publication-bound text postings only if measured latency requires broader exact recall.
* **Exit gates:**
  * Both quoted and diagnostic error-string reproductions rank the emitting source #1 with full-phrase priority over partial-word distractors.
  * Zero filesystem-scan latency regression across the frozen 45-query qualification workload (including 3,454-file TruffleHog).
  * Cold and warm literal paths produce identical results, coverage, warnings, and dirty-source targets.

### Stream 4 — Capability-Specific Readiness & Scheduling Isolation (Post-Memory Qualification)
* **Scope:** Non-blocking `vector_only` readiness and cheap-first preflight for exact-symbol and explicit literal lookups while **preserving `reranker.warmUp()` overlap for ordinary semantic searches**, coordinated with the integrated `navigation/snapshot` lifecycle. The native-runtime measurement is complete; use its same-host control and qualify this stream independently after Streams 1–3. Do not fold in deferred runtime redesign.
* **Exit gates:**
  * Cheap source, exact-symbol, and explicit literal operations initialize zero embedding/reranking resources and never block behind an in-flight embedding bootstrap.
  * Ordinary semantic searches retain `reranker.warmUp()` overlap. No warm p50 or ranked-wake regression against a matched contemporary control on either host and scenario (historical x64 warm/wake: one root 584/2338 ms, three roots 526/2958 ms; ARM64 1639/4198 and 1843/7146 ms). Retain original deferred absolute runtime gates; historical medians are context, not a replacement control.
  * Mixed multi-client bursts meet a preregistered latency bound without starving cheap lookups; paired runs confirm exact cold/warm parity and Phase/Stream 2 cross-model gains hold on held-out hybrid tasks.

---

## 8. Prototype Audit Status (`88bac4d34f93`) & Remaining Fixes Before Splitting

Prototype worktree `/home/hamza/.local/state/claive/88bac4d34f93/worktree` (`HEAD 264f8f09`) implemented an initial combined pass and closed Astra's H1/H2/M1–M4 component findings (`190` focused MCP tests + `37` eval tests passing), but **must not be merged as-is**. Before splitting into Streams 1–4, fix these five verified gaps caught by the Satori-specialist review:

1. **Remove broad 3-word literal scanning on ordinary semantic searches** (`search-literal-occurrences.ts:52`, `search-execution.ts:804`): gate literal scanning to quoted literals and explicit diagnostic patterns so the 45-query conceptual workload pays zero repository-scan tax.
2. **Do not expose unexecutable `resumeFrom` in `literalCoverage`** (`search-literal-occurrences.ts:35,113`): either wire an executable, query/scope/source-hash-validated continuation path or omit `resumeFrom` and report honest partial coverage (`status: "partial"`, `resultsTruncated`, `omittedOccurrences`).
3. **Restore `this.reranker?.warmUp?.()` overlap for ordinary semantic searches** (`search-request-coordinator.ts`): keep `warmUp()` skipped only on `cheapPreflightOnly` / exact-symbol / literal paths.
4. **Stop auto-nudging `read_file(call_context)` after complete symbol delivery** (`search-response-helpers.ts:575`): recommend `call_graph` only when relationship-seeking (and graph-ready), and omit or neutralize unnecessary follow-up prompts when complete source already answers the lookup.
5. **Fix cross-layer telemetry correlation** (`search_codebase.ts:438`, `telemetry/search.ts`): propagate `request_id` (or accept a caller-supplied correlation ID) in response metadata and log an actual advertised MCP tool-catalog hash separately from `runtimeFingerprint.schemaVersion`.

---

## 9. Stream 1 Implementation Receipt (30 November 2026)

* Branch `ergonomics/stream1-20261130`, worktree `/tmp/satori-stream1-20261130`, integration baseline `8ce4b4f3`. Commit `8ef22c41` records [Codex transcript friction](codex-transcript-friction-2026-11-30.md); commit `3cfddc0c` implements the first stream. The combined prototype and independently modified main checkout were left untouched.
* Advertised and runtime schemas are separated: closed typed `open_symbol`, portable integer bounds and singleton enums, and demoted operator knobs without removing legacy runtime acceptance. All twelve tools remain available. `continue_search` accepts a single cursor while preserving legacy handles/offsets, conflict rejection, existing page budgets and dormant-owner restoration. The graph description advertises direct file/symbol-label entry.
* The MCP invocation boundary generates a unique request ID, adds `_meta["satori/request_id"]`, records the actual advertised catalog hash separately from the index schema version, and emits one terminal invocation receipt including failures. Search and continuation JSON envelopes carry a text-compatibility ID without modifying raw file or script output. The existing search diagnostic event is integrated into that receipt. Model-visible timestamps and host truncation are not inferred from server completion.
* WebHarness commit `c39bef5` correlates individual responses, including partial batches, excludes duplicate child IDs, and matches the originating JSON-RPC ID in SSE streams. Full WebHarness task 128 passed: 186 fast tests, 392 extended tests, 33 harness checks and 41 lifecycle checks. Publication checks passed in the preceding agent's checkpoint; the telemetry-specific suite was independently rerun (8/8).
* Satori core/MCP build task 138 passed, focused suite 129/129 passed, full MCP task 141 passed (1,592 passed, 3 skipped, 167 files). Repository check task 143 passed, including lint, typecheck, versions, package scope and verification of x64/ARM64 native artifacts. Initial test-fixture and lint failures were corrected.
* Actual offline loopback witness task 140 passed six ranked calls across single fallback dispatch, batch fallback dispatch, single local tool call and batch local tool call. Public TruffleHog fixture at `bcfcf73aaf4759d4dadc2783177c245a02792318`; expected rank-one file on every call; exact per-call correlation across response metadata, text, Satori stderr and WebHarness telemetry, with matching catalog and transport IDs and raw-byte counts. Actual advertised catalog: 12 tools, 23,447 UTF-8 bytes (budget 24,576), hash `182144c67676`; no advertised `const` or `exclusiveMinimum: 0`. Receipts: `/tmp/satori-stream1-live-join-x6ZYA9/join-receipt.json`, `satori-tools.json`, `telemetry.jsonl` and `local-inner.log`; executable witness: `/tmp/satori-parallel-coord/probe-stream1-live-join.mjs`. These are local evidence paths, not checked-in fixtures. The witness uses actual standalone Satori stdio, 1MCP and the WebHarness broker, not mock retrieval, production OAuth or the managed native relay.

**Managed-native telemetry custody — resolved in `1f311ca7`.** The Rust broker redirects stderr to null, so the native engine now uses an injected, runtime-owned sink at `<stateRoot>/runtime-host/<runtimeIdentityHash>/invocation-telemetry.v1.jsonl`. Standalone stdio continues to emit the existing terminal stderr event. The native sink records the same canonical receipt with runtime identity, engine PID and epoch; no wire-protocol or native binary change. The broker's lifetime election lock and single-engine lifecycle serialize writers across epochs. The active and previous segments are each at most 4 MiB per identity; rows are at most 4096 B. The writer opens a verified same-owner private directory and anchors child access through its descriptor, refuses symlinks/nonregular/hard-linked/public/oversized files, and repairs only interrupted final appends. Logging failure is observational, not an authority failure; absent or evicted receipts remain unmatched. This is bounded best-effort local diagnostics (no fsync durability, no global cross-identity retention limit or automatic upload). Never infer model visibility from it.

* Task 144 build passed; task 145 repository checks passed; task 146 full MCP suite passed (1,597 passed, 3 skipped, 168 files), including seven focused invocation/native-receipt tests. The first permission fixture needed explicit chmod because restrictive umask made the intended public file private.
* Task 147 retained a failed ranked witness: copied frozen seed was served as a previous generation while native watcher readiness settled; reranker was not attempted and th2 ranked the wrong owner. Task 148 added the same ensureIndexed/settleSync/warmup procedure as the registered runtime trials, restoring both expected rank-one owners and reranking; it stopped on an observer exit race during parking. Both attempts retain cleanup receipts with zero remaining owned processes. The observer was corrected to admit retirement only for an already-attested engine in the preparing phase; no product ranking or authority check was weakened.
* Task 149 passed: `/tmp/satori-stream1-native-join-pwE6XH/join-receipt.json`, `cleanup-receipt.json`, `telemetry.jsonl`, native receipt file, and executable `/tmp/satori-parallel-coord/probe-stream1-native-join-r3.mjs`. Six setup calls and six ranked calls joined uniquely to native receipts. All six ranked calls had expected rank-one owners, actual reranking, and read_only freshness. A drained diagnostic park retired the original engine/process group while retaining one frontend session and the same broker; the subsequent ranked calls ran on a new PID and engine epoch 2. Receipt file mode 0600, zero remaining owned processes. The frozen public TruffleHog source commit and advertised catalog hash are unchanged from the standalone witness.
* Disposable append-cost microbenchmark (`/tmp/satori-native-receipt-cost-p1CE62/receipt-cost.json`) used 2,000 actual receipt-shaped rows; 2,676,874 B written, 2,000 parsed rows, p50 0.0628 ms, p95 0.1130 ms, p99 0.2775 ms, max 0.7166 ms. This measures the synchronous local append only, not paired end-to-end latency or power-loss durability.

**Passive trajectory scoring — implemented in `7b573e4d`.** Join only exact Satori invocation identities from the text or MCP carrier, or a unique observed wake parent/child pair. Duplicate receipts, repeated claimants, contradictory carriers and mismatched session/catalog/transport identities are ambiguous. Never join by timing, query length, a host UUID alone, or batch ordinal alone. The scorer separates catalog and index-schema identities, and leaves unobserved host truncation/visibility null. The transition classifier requires observed dispatch/visibility, preserves discovery-then-read, distinguishes complete verified source from unproved or partial hydration, and only labels literal fallback omission for an identical explicit quoted query and fixed-string source-bearing result within scope (not merely a related grep or a paginated search). Legacy timing metrics remain unchanged; inferred completion timestamps are not used for passive classification. CLI replay accepts `--satori-receipts <jsonl>` and optional `--wake-telemetry <jsonl>`; provide already flattened per-invocation host records for batch trajectories and combine retained native segments in chronological order when needed.

* Scorer focused tests passed 24/24. Actual wake/native replay of the successful task 149 witness joined 7/7 search calls (six ranked plus one warmup), zero ambiguous/unmatched. Injecting a duplicate receipt yielded six exact joins and one ambiguous; no timing recovery. All six adjacent transitions correctly remained unknown because wake records do not attest model-visible delivery. Evidence: `/tmp/satori-stream1-native-join-pwE6XH/passive-trajectory-replay.json`. Repository checks passed (task 153). Script task 152 found a stale working-tree span: the Stream 1 receipt-headroom import moved runExactRegistryFastPath from lines 230–679 to 231–680 without changing its graded behavior. The working-tree key alone was corrected in `3b0d75bc`; the frozen task manifest and expected behavioral facts were retained. Task 156 passed all 685 script tests.

**Integrated Stream 1 qualification, 30 November 2026:** all eight Stream 1 commits cherry-picked without conflict onto committed master `b001e078` in `ergonomics/stream2-20261130` at `c6fd7f1d`. Despite the branch name, this tested tree contains no Stream 2 implementation. Full dependency installation and build (157–158), repository checks (159), package tests (160: Core 1282 passed/1 skipped, MCP 1597 passed/3 skipped, CLI 561 passed; total 3440 passed/4 skipped), and script tests (161: 686 passed) succeeded. Task 162 reran the real managed-native join with the integrated runtime and helper closure: 5 setup calls, 6/6 ranked invocations correlated, all reranked with read_only freshness, expected rank-one files preserved, same broker/session across engine epochs 1→2, no surviving owned processes; catalog unchanged (12 tools, 23447 B, 182144c67676). Evidence: `/tmp/satori-stream1-native-join-NMEeWC/{join-receipt.json,cleanup-receipt.json,telemetry.jsonl}`; executable witness `/tmp/satori-parallel-coord/probe-stream1-integrated-native-join.mjs`. All tasks finished successfully. No merge into master: concurrent uncommitted runtime/retrieval work overlaps search-request-coordinator.ts, native-runtime-engine.ts and shared-runtime.ts. Preserve that work, integrate its eventual committed revision and rerun affected checks before advancing master. No Stream 2 code changes have been made.

**Remaining promotion gates:** actual hosted ChatGPT/Gemini/OpenCode adapter schema acceptance, first-attempt schema validity by model family, and qualification against any subsequent mainline runtime changes. No production OAuth, packed-install, native ARM64 live join, deployment, or release qualification is implied by the isolated x64 managed development-launcher witness. Do not combine this stream with the deferred absolute runtime performance work.

**Stream 2 extraction review (next independently qualified treatment):** the prototype composer must not reuse a published symbol span to present edited bytes as if they were symbol-owned. Require Publication/hash agreement for the first version of inline evidence; otherwise retain the locator with the existing freshness warning. Only add current-source evidence after a verified current-coordinate re-anchor exists. Avoid rebuilding an entire manifest map per query and reading multiple 8 MiB files solely for excerpts; measure a conservative top-result, aggregate bounded source-I/O path, deduplicating any file already hydrated by A5. Keep rank order and frozen continuation semantics unchanged, include receipt headroom in serialization budgets, and omit/neutralize the automatic read_file(call_context) action when complete verified body is already sufficient for a non-relationship query. Keep a relationship action only when requested and supported. Require deterministic authority, dirty-source, byte-budget, replay and cold/warm controls before any default-on promotion.

Streams 2–3 should use the prepared fourteen-task pilot, compare current hybrid with treatment hybrid first, then native-only against hybrid as a separate overall-value comparison. Revalidate tasks against the evaluated revisions. Leave the native-runtime absolute performance gates unchanged and defer broad multi-model trials until the evidence and literal retrieval streams are ready.

---

## 10. Limits & Operational Guardrails

* Live multi-model unscripted trials have not been run yet; cross-model effects above are testable hypotheses gated by Streams 1–4.
* Run one heavy benchmark/qualification job at a time on the workstation to avoid CPU/memory interference.
* Never promote a change merely because it increases Satori's share of total tool calls.
