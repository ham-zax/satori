# Batch 5D.3 onward — Keeping CBM improvements low-maintenance

Proposed implementation plan · 14 December 2026 · Companion to [5D.2](batch-5d2-semantic-accuracy-2026-12-14.md)

**Goal.** Make compatible CBM improvements arrive without hand-porting. Reserve human attention for exceptions. Focus first on facts that help an agent choose a test, follow an argument or locate a handler. The Pareto principle guides priority. The benefit percentages are unmeasured.

**Architecture.** One maintainer sync, one offline bundle and Satori's existing publication and MCP owners. Prefer existing facts, then unchanged upstream producers with a narrow Satori bridge. Reject a permanent parallel implementation of CBM's application logic.

**Tech stack.** Existing Git, pnpm, Emscripten, C, TypeScript, MCP and repository CI. No new end-user service, model, package, network operation or separate grammar installation.

**Baseline and authority.** Satori `a65a8d4f`, CBM `6e4a1b2635c35af2c0cf4ec674bd6ba97d0f46f7`. Read [5D](batch-5-cbm-2026-12-14.md) and the actual 5D.2 result before editing. This document proposes work. It grants no repository write permissions, scheduled jobs, publication or public API changes.

**Compatibility boundary.** Preserve default responses, ranking, authorization, current-source checks, dirty overlays, pagination, cancellation and immutable reader generations. Installs must work with CBM unavailable. Keep source pins, notices and existing package integrity checks.

**TDD route.** Auto, strict for implementation because update integrity and public evidence cross shared boundaries. Start each chosen increment with one failing user case and one misleading counterexample. Keep existing fixtures and scoring intact. Deferred ideas need a real use case before code.

**Verification.** A compatible upstream change survives replay and appears in a real installed tool response. Repeating the update produces no new delta. A rejected candidate leaves the shipping package usable. Each feature below has an independent stopping condition.

## Priority and cost

Ranges are estimated engineering days for one experienced implementer including focused tests, integration and documentation. They assume a working build environment and exclude runner setup, approval delays, additional languages and the active 5D.2 work. They are neither measured timings nor agent delivery promises.

| Priority | Increment | Extra effort | Ongoing Satori cost | Decision |
|---|---|---:|---|---|
| P0 | 5D.2 A · Semantic resolver accuracy | Assigned | Low for clean imports, higher for conflicts | Finish before unattended promotion |
| P0 | 5D.2 B/C · Symbol metadata and indirect tests | Assigned | Low to medium | Reuse the active agent's work |
| P0 | 5D.3 · Automated update candidate and exceptions | 2–4 days | Low on a compatible runner | Start here |
| P1 | 5D.4 · Remaining signature or return evidence | 1–2 days | Low with existing fields | Skip if 5D.2 covers the use case |
| P1 | 5D.5 · Argument-aware call traces | 3–5 days | Low to medium for one language | First new investigation feature |
| P1 | 5D.6 · Same-root HTTP client to handler | 4–7 days | Medium with upstream producers, high otherwise | Require reusable facts on both sides |
| P2 | 5D.7 · One structural ranking improvement | 2–3 days | Medium, ranking regressions need checks | Require a reproducible miss |
| P2 | 5D.8 · Further test impact | 1–3 days | Low with existing TESTS facts | Only if 5D.2 leaves a demonstrated gap |
| P3 | 5D.9 · Deployment links | 4–8 days | High across ecosystems | Defer |
| P3 | 5D.10 · Two authorized repositories | 6–10 days | High, two publication lifecycles | Defer until same-root resolution works |

**Recommended stopping point.** Spend 5–9 days after 5D.2 on automation and one argument-aware trace. Allow 1–2 more days only if an additional signature fact is necessary. Check one real investigation. Resume Batch 5A storage work unless HTTP has an immediate use case. Every proposed increment together would take roughly 23–42 days. Keep the optional backlog out of release acceptance.

**Parallel work now.** Inspect runner capabilities and upstream producers read-only. Wait for 5D.2 before editing shared scripts, ledgers, assets, bridges or MCP schemas. Recheck the actual result and skip completed work. One heavy job at a time.

## What follows upstream?

| Source | Existing coverage | Maintenance boundary |
|---|---|---|
| Grammar catalog, parsers, definition extraction and smoke cases | Snapshot and build pipeline | CBM maintains behavior. Satori regenerates, verifies and bundles |
| Mapped semantic C sources and headers | First-parent replay and import ledger | CBM maintains algorithms. Satori maintains build inputs and proof admission |
| New upstream files, renames and helpers | Existing mapping starts from files already in Satori | Detect dependency changes. Review expansions of the compiled boundary |
| Test selection, argument presentation, route joining, ranking, infrastructure and cross-root joins | Outside current automatic mapping | Reuse standalone producers when available. Satori owns local projections |
| Authorization, publication, ranking decisions and MCP contracts | Satori-specific | Keep local. Never let a source sync silently redefine these guarantees |

For each new import identify the upstream producer, its dependencies and a consuming tool. Prefer an existing field. Then try an unchanged source module with its required files. If the feature requires a local framework catalog, parallel database or per-revision patch pile, defer it. Track relevant source inputs in the existing sync. Keep one build recipe and one test across future revisions.

## 5D.3 — Automate the existing update path

[Sync](../../scripts/sync-cbm.mjs) already obtains full main history, replays merged contributions once and builds a disposable candidate. [CI](../../.github/workflows/ci.yml) checks shipped assets. No scheduled importer exists. The sync can produce a patch and still exit unsuccessfully for blocked semantic revisions. Patch existence is insufficient for promotion.

### A. Prove replay is safe

- [ ] Inspect the post-5D.2 [ledger](../../third_party/cbm-semantic/imports.json) and [sync tests](../../scripts/sync-cbm.test.mjs). Reuse report.json. Keep the semantic base distinct from the extractor pin. Never advance past an unresolved semantic change.
- [ ] Test unchanged input, two updates to one file, a newly included helper, a rename or deletion, a conflicting contribution and an independent later fix. Roll back every mapped file of a failed contribution. Retry unresolved work without duplicating accepted imports.
- [ ] Derive the monitored source set from existing build inputs. Surface newly required dependencies and removals separately from unrelated upstream churn. Include all intervening changes in order. Skip expensive builds only when the relevant inputs have already passed and nothing remains unresolved.

### B. Schedule one candidate

- [ ] Proposed default is weekly plus manual dispatch in repository CI. Resolve upstream main to one immutable SHA per run. Serialize jobs and refuse stale output if Satori HEAD moves. Coalesce updates into one candidate. End users continue to receive assets through normal Satori upgrades.
- [ ] First prove the Linux runner supports Emscripten 3.1.64, the semantic build and the [extractor builder's](../../scripts/build-cbm-extractors.mjs) memory-capped systemd user scope. If unavailable, report the missing capability and retain the local command. Do not disable memory bounds or provision a permanent runner without approval.
- [ ] Build on a disposable runner without write credentials or release secrets. Treat upstream inputs and artifacts as untrusted. Separate publishing from execution. A trusted job verifies source and base revisions, allowed destinations, path containment, notices and output hashes. Reject unexpected workflow edits, new dependencies or links escaping the tree. Never run candidate code with write credentials.
- [ ] Until authorized to publish updates, return a candidate artifact and concise job summary. When authorized, create one update PR with source, ledger, manifests, tests and compressed assets together. No PR on a no-op. Avoid duplicate PRs and never overwrite independent edits.
- [ ] Automatic merging requires separate authorization and branch protection checks. Only unchanged ownership boundaries with clean replay, all required checks, no changed contract or capability claim, no unexplained growth and no unresolved relevant changes qualify. Route exceptions to review with revision, reason and affected capability. Never auto-release.

### C. Verify through the normal entry point

Run in a disposable Satori checkout beside the clean upstream checkout. Use fresh output paths and follow the [patch procedure](batch-5-cbm-2026-12-14.md#maintainer-workflow) only after checking eligibility.

```bash
node --test scripts/sync-cbm.test.mjs scripts/build-cbm-extractors.test.mjs
work=$(mktemp -d)
pnpm cbm:sync --build --upstream ../codebase-memory-mcp --output "$work/first"
```

Apply the verified patch only in the disposable checkout. Run `pnpm cbm:verify` there, then repeat the sync into a new directory and require zero second patch. Exercise one historical change with an observable symbol or call difference. Inject a broken input, require no promotion and confirm corrected retry. Test duplicate runs and upstream outage. The last accepted packed assets must load offline.

**Exit.** A compatible change needs no hand-port, a no-op is quiet, and an exception identifies the responsible revision. If 5D.2 leaves known conflicts, keep promotion disabled and report those conflicts once per distinct failure. Retain the same command for manual recovery.

## 5D.4 — Make one additional symbol fact useful

Can an agent distinguish two similarly named APIs without opening both files? Skip this slice if [5D.2 B](batch-5d2-semantic-accuracy-2026-12-14.md) already solves it.

- [ ] Inspect the [definition fields](../../third_party/cbm-extractor/internal/cbm/cbm.h), [bridge](../../third_party/cbm-extractor/satori_extractor.c), [adapter](../../packages/core/src/language-analysis/cbm-definition-adapter.ts) and [symbol projection](../../packages/mcp/src/core/canonical-symbol-identity.ts). Find the first lost parameter name, signature or declared return type that changes an actual answer.
- [ ] Prefer an existing bounded source projection. Persist a missing fact only when needed after reopen. Keep unknown values absent. Defer decorators until a route or discovery case needs them. Never guess visibility or infer types from spelling.
- [ ] Check two overloads, a generic return, missing annotations, Unicode spans and an edited signature after sync. Preserve IDs, locations and unrelated search ordering. Stop when one installed response distinguishes the declarations.

## 5D.5 — Follow arguments along an existing call path

Given `loadConfig(path) → parseConfig(input) → validate(value)`, where does each argument bind and where does the evidence stop? CBM's [trace implementation](https://github.com/DeusData/codebase-memory-mcp/blob/6e4a1b2635c35af2c0cf4ec674bd6ba97d0f46f7/src/mcp/mcp.c#L9440) combines calls and flow facts. Its [call pass](https://github.com/DeusData/codebase-memory-mcp/blob/6e4a1b2635c35af2c0cf4ec674bd6ba97d0f46f7/src/pipeline/pass_calls.c#L701) preserves argument expressions. Static bindings cannot establish a runtime value.

- [ ] Begin with one proof-backed TypeScript path. Inspect [traversal](../../packages/core/src/navigation/trace-path.ts), [compiler evidence](../../packages/core/src/semantic/typescript-compiler-provider.ts), [schema](../../packages/mcp/src/tools/trace_path.ts) and [handler](../../packages/mcp/src/core/navigation-handlers.ts). Current paths can include CALLS, IMPORTS, EXPORTS and TESTS. Only a verified call site supports an argument binding.
- [ ] Enrich just the selected hops. Prefer existing facts or demand-driven inspection of authorized revision-verified source. No new parser, scan or persisted flow graph. Propose the smallest opt-in response before changing the public contract.
- [ ] Show the call site, argument position, parameter declaration and evidence status. Reference source locations instead of copying literal values. Distinguish forwarding from transformation. Break continuity at reassignment, unsupported aliasing, spread, ambiguous overloads or dynamic targets. Adjacent calls alone do not establish value flow.
- [ ] Test renamed parameters, reordered arguments, an unused argument, two calls to one target, shadowing, transformation, dirty source and limited path scope. Extend [Core](../../packages/core/src/navigation/trace-path.test.ts) and [MCP](../../packages/mcp/src/core/navigation-handlers.trace-path.test.ts) trace tests. Require correct sites, explicit gaps and identical default responses.

Stop after one language and one useful installed trace. TypeScript compiler integration stays local. Expand only where synced upstream facts suffice. Full assignment, heap and alias analysis remain deferred.

## 5D.6 — Connect a client request to a handler

Read CBM's [route pass](https://github.com/DeusData/codebase-memory-mcp/blob/6e4a1b2635c35af2c0cf4ec674bd6ba97d0f46f7/src/pipeline/pass_route_nodes.c) and trace both client calls and server registrations. This pass alone cannot supply both endpoints.

- [ ] Pick one same-repository client and server pair. Compare raw upstream records to source. If the producers require importing CBM's graph buffer or maintaining a separate framework catalog, stop before building a join. Report the missing independent producer.
- [ ] Keep HTTP evidence separate from proven function calls. Match service identity, method, literal segments, known parameter slots and mount prefix. Show both locations. Preserve ambiguity for unknown hosts, dynamic paths, unresolved prefixes or multiple matches.
- [ ] Prefer [architecture overview](../../packages/mcp/src/core/architecture-overview.ts) or existing navigation evidence after contract approval. Test GET versus POST, duplicate paths in two services, a path parameter, a prefix, a client mistaken for a route and a removed handler after sync. Never persist credentials, headers or query values.
- [ ] Accept when a real request reaches its handler with source evidence and no decoy becomes a confirmed link. Stay within one publication. Stop before framework expansion.

## 5D.7 — Improve one ranking decision

Satori already uses up to three direct callers, three callees and two supporting tests in [structural context](../../packages/mcp/src/core/search-rerank-structural-context.ts). Use CBM's [semantic scoring](https://github.com/DeusData/codebase-memory-mcp/blob/6e4a1b2635c35af2c0cf4ec674bd6ba97d0f46f7/src/semantic/semantic.c) as a reference. Importing the entire scoring system would duplicate behavior.

- [ ] Find a real query with a correct owner present but misplaced. If it is missing from the candidate pool, stop this ranking experiment.
- [ ] Try one bounded tie-break using proof-backed proximity to an explicit query anchor through [existing adjacency](../../packages/mcp/src/core/search-rerank-adjacency.ts). No extra model calls, global centrality index or unbounded walk. No anchor means unchanged behavior.
- [ ] Use one matched [Batch 4 replay](../../evals/batch-4/README.md) with fixed candidate pools. Inspect strict gains and losses, visible evidence, inference work, cold and warm latency, deterministic pagination and an unrelated high-degree decoy. Confirm a gain on an independently chosen task. Retire the change if it only helps the motivating example or demotes an established correct leader.

## 5D.8 — Extend test impact only for missing evidence

- [ ] Review 5D.2 C first. Close without code if direct tests and indirect explanations suffice. Otherwise inspect [CBM test edges](https://github.com/DeusData/codebase-memory-mcp/blob/6e4a1b2635c35af2c0cf4ec674bd6ba97d0f46f7/src/pipeline/pass_tests.c), [Satori classification](../../packages/core/src/relationships/test-path.ts) and [change impact](../../packages/mcp/src/core/change-impact.ts). Fix one demonstrated missing TESTS producer before expanding traversal.
- [ ] Test a wrapper call, a misleading filename, a production helper with a test-like name, a changed test and a stale endpoint. Keep filename suggestions distinct from witnessed relationships. Static absence cannot establish that a test is safe to skip.
- [ ] Require an installed `detect_changes` example showing why a test was selected within the current response budget. Leave coverage collection, test execution and CI selection out.

## 5D.9 and 5D.10 — Deferred proposals

**Deployment.** Prove one Dockerfile entry point can be linked to a program using CBM's [Docker pass](https://github.com/DeusData/codebase-memory-mcp/blob/6e4a1b2635c35af2c0cf4ec674bd6ba97d0f46f7/src/pipeline/pass_docker.c). Reuse architecture evidence. Test multistage builds, unresolved variables, ambiguous shell commands and a removed stage. Emit locations and unresolved steps. Never execute manifests or expose environment values. Stop before Kubernetes, Helm or CI. Defer if a second infrastructure parser is required.

**Cross-repository.** Start after 5D.6 demonstrates service identity for both endpoints. CBM's [cross-repository pass](https://github.com/DeusData/codebase-memory-mcp/blob/6e4a1b2635c35af2c0cf4ec674bd6ba97d0f46f7/src/pipeline/pass_cross_repo.c) writes both project databases. Preserve Satori's immutable publication model with a request-time join between two explicitly selected, independently authorized roots. Pin and revalidate both revisions. Release both leases on every exit. Test denied roots, nested scopes, a stale peer, duplicate services, concurrent publication, cancellation and removal. Do not enumerate unrelated roots or reveal unauthorized names. Require a separate design decision before changing the single-publication contract.

## Agent handoff

1. Select one increment. Record the actual revision, existing owner, missing user-visible fact and smallest disproof. Skip completed 5D.2 work. Never edit a boundary another agent owns concurrently.
2. Change the owning producer, projection or workflow. Retire duplicate local rules only after proving equivalence. Retain Satori authorization and evidence checks. Obtain approval before adding a dependency, service, persistent format or public contract.
3. Run only relevant checks from the root. Use a disposable packed launcher and pinned repositories per the Batch 4 guide. Run heavy commands sequentially.

```bash
pnpm --dir packages/core run build:incremental
(cd packages/core && node --import tsx --import ./src/test-state-root.ts --test --test-concurrency=1 src/navigation/trace-path.test.ts)
(cd packages/mcp && node --import tsx --import ./src/test-state-root.ts --test --test-concurrency=1 \
  src/core/navigation-handlers.trace-path.test.ts src/core/architecture-overview.test.ts \
  src/core/change-impact.test.ts src/core/search-rerank-structural-context.test.ts)
node evals/batch-4/search.mjs --check "$REPOS"
node evals/batch-4/search.mjs "$launcher" "$REPOS" serde satori
git diff --check
git diff --stat
```

4. Compare install bytes, index growth, ordinary request costs and calls to sufficient evidence against the actual baseline. Use three matched runs, load and peak PSS for performance claims. Stop on fabricated evidence, unauthorized results, stale success or source mismatch. Remove only the failed increment's own changes and retain the last verified bundle.
5. Return one before/after example, tests, upstream revision, what updates automatically, what Satori still owns and remaining costs. Stop at the selected increment. No commit, push, schedule or publication without authorization.
