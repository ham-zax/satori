# Batch 5D.2 — Semantic accuracy and relationship intelligence

Implementation plan · 14 December 2026 · Ready for one implementing agent

**Goal.** Recover correct call targets, expose useful symbol facts and help an agent choose tests after editing code. Start with the two Java calls that Satori demonstrably misses. Keep the offline install small.

**Architecture.** The maintainer sync owns upstream changes. Core resolves symbols and admits relationships. MCP reports the evidence available in the authorized publication. A resolver improvement only counts when the right fact reaches the user. A test suggestion must explain how it relates to the change.

**Tech stack.** Existing C resolvers and definition bridge, Emscripten WASM, TypeScript Core and MCP, pnpm and Node tests. Keep Rust retrieval, the broker and TypeScript compiler intelligence unchanged.

**Baseline and authority.** Satori `a65a8d4f`, CBM checkout `6e4a1b2635c35af2c0cf4ec674bd6ba97d0f46f7`, semantic base `9a4da7a314833d8d965b74612e1f25fef5371861` plus the [import ledger](../../third_party/cbm-semantic/imports.json). Read [5D](batch-5-cbm-2026-12-14.md) for the pilot, build environment and held changes. The pilot binary was CBM 0.13.0. Keep its results separate from experiments on upstream main. Follow repository AGENTS.md. This plan authorizes no Git history changes, delegation or publication.

**Compatibility boundary.** Preserve existing MCP defaults, IDs, direct test semantics, source authority, path scope, reader leases, generation switching and offline operation. Use existing installers and compressed grammar assets. No CBM service, additional model, coverage collector, separate graph, runtime fetch or new dependency. Data flow, HTTP routes, CI selection, ranking experiments and the full product comparison are separate work.

**TDD route.** Auto mode, strict for implementation because resolver proofs, persisted facts and MCP responses cross shared boundaries. Reproduce each missing behavior with a focused failing test before changing its owner. Keep negative cases and existing assertions intact. Use the compiler or independently inspected source as truth. A passing CBM comparison alone cannot establish correctness.

**Verification.** Each slice ends at a real public tool response from a disposable indexed repository. Retain the smallest deterministic tests that explain the result. Run one heavy command at a time. No production edits are part of writing this plan.

## Execution order and baseline

One agent works sequentially. Complete the Java case before widening the semantic work. Metadata and test impact can proceed independently if an upstream conflict remains. Record blocked items explicitly. Do not turn a blocked item into a reason to repeat the entire benchmark.

1. Check `git status --short` and both HEADs. Preserve concurrent edits. If HEAD advanced, compare the affected owners against the pins. Reuse a completed fix if the same assertion already passes. Do not switch either checkout. Use Satori first for unfamiliar owners.
2. Inspect [sync](../../scripts/sync-cbm.mjs), [semantic update rules](../../third_party/cbm-semantic/UPDATING.md) and the ledger. Run the source-only command below with the clean pinned upstream checkout. The output directory must be new. Use a private temporary parent and clean up your own disposable state after recording results.
3. Read the report even on nonzero exit. Distinguish held contributions from a broken build. Confirm six previous imports are preserved and identify the actual reason each pending change was held. Compare a merge to its first parent with `git -C ../codebase-memory-mcp diff <revision>^1 <revision>`. Never replay the merge and its branch commits twice.

```bash
git status --short
git rev-parse HEAD
git -C ../codebase-memory-mcp status --short
git -C ../codebase-memory-mcp rev-parse HEAD
work=$(mktemp -d)
pnpm cbm:sync --upstream ../codebase-memory-mcp --output "$work/baseline"
```

Baseline from 5D includes 156 compressed modules totaling 47,125,884 bytes, Core tarball 51,506,667 bytes, 168 grammar examples and 108 symbol languages. Compare like-for-like packages. Record any size increase and what behavior justifies it. Never ship raw and compressed copies together.

## A. Recover trustworthy calls

### A1. Prove the Java failure end to end

- [ ] In [relationship qualification](../../packages/core/src/relationships/cbm-language-call-qualification.test.ts), build a tiny Java example with interface `Task.value()`, concrete `Only.value()`, and separate caller methods accepting `Task` and `Only`. Compile in temporary storage with `javac` and inspect `javap -c`. Record the two invocation owners and instruction kinds. Assert the actual source sites and target identities. Add a second implementor and an unrelated same-name method. A call through the interface must never become a proven call to an arbitrary implementation.
- [ ] Trace each site through raw semantic resolution, bridge output, [CBM admission](../../packages/core/src/relationships/contributions/cbm.ts), [relationship assembly](../../packages/core/src/relationships/builder.ts), persisted records and `call_graph`. Find the first loss. Check receiver binding, strategy, symbol identity and ambiguity separately. Distinguish a declared interface target from a runtime dispatch prediction. If the current contract cannot express a target truthfully, preserve uncertainty and document the exact missing proof.
- [ ] Repair the earliest failing owner. If the proof already exists, avoid a resolver rewrite. If it is absent, import its upstream prerequisites through A2 and return to this case. Keep the TypeScript compiler path untouched. Avoid global admission changes for a language-specific issue.
- [ ] Verify inbound and outbound results on a fresh index, then change the receiver type, sync and reopen. The old edge must disappear. Check an ambiguous or unresolved receiver and a dirty endpoint. No stale or guessed proven edges. Report each pilot call separately.

### A2. Resolve the nine held upstream contributions

The table gives investigation targets from upstream merge subjects. Confirm mapped files and dependencies from the actual diffs. It does not assert that all nine changes apply.

| Upstream merge | First question and minimum check |
|---|---|
| Java `0fe8b0cf` | Can the declared-type step carry the receiver proof required by A1? Check interface and concrete calls. |
| Java `99fda2aa` | Does field lookup preserve shadowing and inherited members? Compare targets on a multi-field class. Claim speed only after measurement. |
| Java `869c0305` | Which slot bounds affect executable code? Keep boundary tests separate from comment-only changes. |
| PHP `886bd512` | Identify the common member walker dependencies. Check class, inherited and trait dispatch plus an ambiguous receiver. |
| PHP `c705624b` | Exercise a deep member walk and cyclic ancestry. Require bounded termination and no fabricated target. |
| PHP `84e0ca44` | Resolve same-namespace definitions with a conflicting short name in another namespace. |
| Rust `8633025a` | Check scratch allocation lifetime across repeated analyses, including the existing vector macro regression. Preserve literal-only exclusions. |
| Rust `93709101` | Determine whether HTTP client classification reaches Satori's resolver. If it only affects route discovery, leave that behavior outside 5D.2. |
| C++ `e34b1d78` | Check whether Catch2 test recognition reaches the vendored surface. Verify ordinary functions remain ordinary and test recognition alone creates no proven call. |

- [ ] Process changes in upstream dependency order. Use [sync tests](../../scripts/sync-cbm.test.mjs) for missing helper mappings, conflict rollback, partial application and repeated replay. Adapt the reusable mapping or existing Satori bridge where justified. Keep Satori shims separate. Avoid one patch script per upstream revision.
- [ ] Keep each mapped contribution atomic. Failed syntax, unresolved prerequisites or failed behavior checks must leave no accepted ledger entry or partial files. Do not mark skipped work as imported to make the command exit successfully. Classify each as imported and verified, already equivalent, outside the owned surface, or blocked with the exact reason and effect.
- [ ] Rebuild through the existing candidate workflow. Inspect the candidate diff and report before applying a verified patch to the matching checkout. Respect the sync tool's patch eligibility checks. Review the existing shared allocator and Go header changes where a new dependency touches them. Verify relevant artifact fingerprints and language revisions invalidate stale results without invalidating unrelated languages unnecessarily.
- [ ] Repeat the pinned sync after integration. Expect no duplicate imports or second content patch. Report any outstanding nonzero exit honestly. A blocked replay remains open even when other slices pass.

## B. Carry useful symbol metadata through the existing path

**First deliverable.** A supported language exposes accurate public visibility in an existing symbol response. The [CBM definition structure](../../third_party/cbm-extractor/internal/cbm/cbm.h) contains more information than the eight fields Satori currently reads. The [symbol contract](../../packages/core/src/symbols/contracts.ts) and [canonical projection](../../packages/mcp/src/core/canonical-symbol-identity.ts) already have optional `exported` support.

- [ ] Inspect [definition extraction](../../third_party/cbm-extractor/internal/cbm/extract_defs.c) and select one CBM-backed language with demonstrable explicit public and private declarations. Check raw output for both and a case where visibility is unknown. Some upstream paths infer export from names or zero-initialize the flag. Omit unknown values. Never turn an unsupported default into a private declaration.
- [ ] Trace [C bridge](../../third_party/cbm-extractor/satori_extractor.c) → [WASM host](../../packages/core/src/language-analysis/cbm-extractor-host.ts) → [definition adapter](../../packages/core/src/language-analysis/cbm-definition-adapter.ts) → [registry](../../packages/core/src/symbols/registry.ts) → sidecar validation and readback → existing MCP symbol projection. Confirm which public tool actually consumes the projection before editing. Extend only the missing links. Check isolated Swift extraction where the shared bridge changes.
- [ ] Test absent, true and false values, Unicode spans, nested declarations and same-name symbols. Preserve IDs, source ranges, qualified names, existing export relationships and search ordering. Verify the value after incremental visibility changes and cold reopen. Check that the existing extractor fingerprint forces refresh when required.
- [ ] Evaluate parameter signatures and return types against one concrete overloaded or ambiguous lookup. Carry a bounded fact only if the existing consumer can use it to distinguish the correct declaration. Keep unknown types absent. Avoid duplicating full source text or adding fields that no tool reads. If a new public shape or persistence contract is necessary, present the smallest proposed change and its migration cost for approval before crossing that boundary. Record the remaining opportunity separately.
- [ ] A shared C bridge edit affects every module. Build it once after the representation is fixed. Verify the generated manifest, digests, compressed-only pack, all grammar cases and offline loading. If costs outweigh the demonstrated output, leave that extension out. Keep A independent.

## C. Explain which tests a change may affect

**Existing behavior.** [detect_changes](../../packages/mcp/src/tools/detect_changes.ts) already returns direct seed test references when space permits. [Change impact](../../packages/mcp/src/core/change-impact.ts) traverses bounded callers and labels evidence. [Relationship-backed call graph](../../packages/mcp/src/core/relationship-backed-call-graph.ts) fetches persisted TESTS for the resolved target. Direct reference coverage currently describes JS, TS, Python and Go. CBM's coverage-driven CI selector has additional inputs Satori does not own.

**Proposed contract for implementation.** Keep ordinary calls unchanged. Offer an opt-in test-impact view on `detect_changes` using existing caller depth and limit. Review the exact additive input and result fields with the owner before changing the MCP contract. The schema is strict today. Never overload `directSeedTestReferences` or change the meaning of its disclosure. No new MCP tool.

- [ ] Create a tracked fixture with `leaf`, `wrapper → leaf`, a direct test of leaf, a test of wrapper, an unrelated same-name helper and a test file with no relevant edge. Edit only leaf. First demonstrate which direct facts already reach the user. Then assert the additional indirect test and its reason. Use real TESTS relationships and the existing caller evidence classes.
- [ ] Reuse the bounded caller traversal and authorized publication. Fetch persisted TESTS for unique eligible caller IDs through existing navigation reads. Do not launch a full graph traversal per caller, scan the repository or add a parallel index. Preserve path restrictions, root identity, cancellation, leases, corruption handling and dirty-source checks for every endpoint.
- [ ] Return a compact explanation for each candidate, including the changed seed, shortest supported caller chain, test location and evidence strength. A heuristic leg makes the chain heuristic. Keep recorded call sites distinct from fallback symbol locations. Deduplicate repeated paths deterministically while retaining distinct seed causes within budget. Prefer direct evidence, then shorter paths, then stable file, line and symbol order.
- [ ] Respect existing limits of 50 files, 50 seeds, depth 1–3, result limit 1–200 and 20 KiB serialized response. Bound work before reading extra edges. Preserve existing change evidence when trimming. Disclose partial, missing, stale or unsupported coverage. Empty results never establish that a test can safely be skipped.
- [ ] Extend [change-impact tests](../../packages/mcp/src/core/change-impact.test.ts) and [omitted-seed tests](../../packages/mcp/src/core/change-impact-omitted-seeds.test.ts) where needed. Cover fan-in, cycles, cross-root exclusions, stale tests, deleted files, truncation, cancellation and a corrupt shard. Compare default responses before and after on identical inputs. Verify direct MCP and compact CodeMode agree. Update [reference](../REFERENCE.md), [product guide](../PRODUCT_GUIDE.md) and tool descriptions with the approved contract.

## Verification and handoff

Run only the checks affected by each slice from the repository root. The Core suite wrapper discovers the whole suite, so these focused commands use its Node test flags directly. Rebuild Core before MCP tests. Use a fresh output directory for every sync.

```bash
node --test scripts/sync-cbm.test.mjs scripts/build-cbm-extractors.test.mjs
pnpm cbm:sync --build --upstream ../codebase-memory-mcp --output "$work/candidate-run"
(cd packages/core && node --import tsx --import ./src/test-state-root.ts --test --test-concurrency=1 \
  src/relationships/cbm-language-call-qualification.test.ts \
  src/language-analysis/cbm-definition-adapter.test.ts \
  src/language-analysis/cbm-extractor-isolation.test.ts)
pnpm cbm:verify
pnpm --dir packages/core run build:incremental
(cd packages/mcp && node --import tsx --import ./src/test-state-root.ts --test --test-concurrency=1 \
  src/core/change-impact.test.ts src/core/change-impact-omitted-seeds.test.ts)
pnpm run check
git diff --check
git diff --stat
git status --short
```

For the installed check, pack the changed packages into a disposable home with local assets. Use the actual managed MCP path, separate from the user's active installation. Exercise A1, B and C through public tools, including a cold reopen and a tracked edit. Check that grammar loading makes no network request. Record package sizes and any additional read work. For a performance claim, compare at least three matched runs on identical input with median, peak PSS, load and command. Skip an unrelated benchmark campaign.

**Stop and rollback.** Stop the affected slice on a false proven edge, data leak, unbounded work, stale success, incompatible data or an unapproved contract change. Remove only that slice's own failed changes and regenerate matching assets from the last verified inputs. Preserve other work and user state. If a historical publication is incompatible, use existing rebuild handling. Never repoint an active index or rewrite evidence to force a pass.

**Return to Hamza.** Give the Java before/after targets and evidence, a disposition for each of the nine revisions, one verified metadata example, one direct and one indirect test explanation, unchanged-default proof, size deltas, checks run and remaining blockers. Distinguish completed behavior from proposals. Leave changes uncommitted unless asked. Stop here.
