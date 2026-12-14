# Batch 5 — Product readiness and lifecycle management

Started 14 December 2026. [Batch 4](batch-4-code-intelligence-2026-12-13.md) is closed.
Start with [5D, CBM integration](batch-5-cbm-2026-12-14.md). A user should be able to leave
Satori running for six months and return to a current, healthy installation with explainable disk use.

Next within 5D, follow the [5D.2 implementation plan](batch-5d2-semantic-accuracy-2026-12-14.md) for call accuracy, symbol metadata and test impact.
Before automating updates, review [5D.2.1 language ownership](batch-5d2-1-language-ownership-2026-12-14.md) to decide which Python and JavaScript rules can leave Satori.
After 5D.2, use the [CBM maintenance and feature plan](batch-5d3-cbm-roadmap-2026-12-14.md) to select the next increment. Optional extensions do not gate release.

## Order and acceptance

| Stage | Where to start | Evidence required to close |
|---|---|---|
| **5D · CBM integration and comparison** | [Upstream sync](../../scripts/sync-cbm.mjs), then [comparison harness](../../scripts/bench-vs-cbm.mjs) | Repeat a sync without duplicate imports, explain blocked and unowned changes, verify generated assets and real symbol/call behavior. Compare current packed products on independently labelled tasks. |
| **5A · Storage** | [Core maintenance](../../packages/core/src/generation/storage-maintenance.ts), [shared runtime](../../packages/mcp/src/server/shared-runtime.ts) and [CLI GC](../../packages/cli/src/gc.ts) | Reconcile reported bytes with disk, explain protected and reclaimable data, bound growth through churn. A live reader survives retirement and released data is eventually collected during normal use. |
| **5B · CLI and diagnostics** | [CLI entry](../../packages/cli/src/index.ts), [doctor](../../packages/cli/src/doctor.ts) | A user can identify active clients, models, runtime, indexed roots, disk use, blockers and next action. Index actions use existing authorization, publication and lease owners. |
| **5C · Installation and migration** | [Install planning](../../packages/cli/src/install-planning.ts), [postflight](../../packages/cli/src/install-postflight.ts) | Packed clean install, upgrade, targeted repair, rollback, uninstall and explicit purge pass in disposable homes. Preserve user config, recover from interruption and avoid needless rebuilds. |
| **5E · Reliability** | Exercise the installed broker with real clients and workers | Concurrent roots, edits, cancellations, hibernation, low disk, worker death and interrupted maintenance leave no leaked leases or partial publications. Reopen and query the surviving generation. |
| **5F · Platform and offline readiness** | Revisit [3.7D](batch-3-runtime-and-native-query-2026-12-13.md#37d--installed-acceptance-and-rollback) | Execute the shipping Rust worker on Linux x64, live ARM64 and WSL2. Verify native dependencies, offline operation after provisioning, wake, search, peak and idle memory on one and three roots against the recorded limits. |
| **5G · Release acceptance** | Run the documented lifecycle against the final packages | Reproduce the user journey from a clean home and an older installation. Publish only measured claims with versions, caveats and a tested recovery path. |

The earlier 3.7D trial stopped after two x64 pairs and one ARM64 candidate run. Memory exceeded
the single-root limit on both hosts. ARM64 also missed search and wake limits. The default worker
changed later. Building a binary alone cannot close 5F.

## Storage and migration fixtures

The prior user installation snapshot reported 4.77 GiB, 18 index directories, 302 generations,
17 current pointers, a maximum of 171 generations in one root, and 301 legacy LanceDB collections
using about 860 MiB. GC saw two live servers, zero managed vector bytes and zero reclaimable bytes.
These are historical observations. They establish no safe deletion count. The 4 GiB managed index
budget excludes models, installed runtimes and other state.

1. Reproduce mixed legacy and native storage in a disposable home. Inventory by owner and inode,
   including unknown files, active writers, leases, rollback data and blocked work. Match dry-run
   decisions with subsequent real reclamation. Protect current publications throughout.
2. Compress months of use into repeated edits, no-op syncs, abandoned worktrees, missing repositories,
   upgrades, budget pressure and two long-lived clients. Check free space before costly writes.
   Interrupt cleanup and retry. Require eventual progress after protection ends, without eviction loops.
3. Test migration from five stale client configurations, Codex launcher drift and an existing
   Antigravity target omitted from the previous preview. Preserve unrelated settings. Keep the previous
   runtime and compatible publications recoverable until the replacement serves a verified query.
4. Check ordinary uninstall explains retained state. Test explicit purge only on disposable data.
   Stop on unexplained deletion, cross-root access, broken rollback or loss of a supported client.

Proposed UX to evaluate in 5B includes `status`, `storage`, `index list`, `index .`, `index remove`,
`index rebuild` and `repair`. These are proposals. Start from the existing install, doctor, upgrade,
terminate, GC, reranker, policy, tool and uninstall commands.

After acceptance, reconcile the README, troubleshooting guide, package contents, versions,
licenses, notices, migration notes, benchmark report and changelog. Retire obsolete experiments
only after retaining the reusable checks. Finish with release smoke tests.
