# Astra execution handoff · 16 December 2026

## Start the next session

> Act as the Astra orchestrator for Satori. Read AGENTS.md and the [implementation plan](satori-retrieval-release-plan-2026-12-16.md). Execute and independently verify the release track in order, §§1–4 then §6. Start by checking the live index and identifying the runtime serving this session. Preserve the qualified code baseline. Capture matched measurements before editing implementation files. Report the evidence for each gate and any blocker. Leave §5 for separate retrieval work.

Use the current checkout under `~/repo/satori`. Follow the user's authorization for Git operations and delegation. Astra coordinates and can work directly. If delegation is authorized, use Pi models only, such as Muse Ember 1.1 or DeepSeek V4.1. No Astra children. Keep one heavy job running at a time on this machine. The previous agents finished. No outstanding agent needs polling.

## Already done

- The three local code commits are `e2de9a6d` (lifecycle and retries), `e81b5f94` (search text and tool schemas), `ffe63bd3` (batch reads and hook). Documentation follows separately. Do not repeat the split.
- `git rev-parse ffe63bd3^{tree}` must give `58ea53a38854bf5cfade4fcac79ca0209d07b377`. The code passed build, check and uncached tests with 3,874 passing and 6 skipped. The middle commit passed 68 search and registry tests. These results cover that source, not future edits.
- Start with `git status --short`, `git log -4 --oneline` and `git diff --stat ffe63bd3 HEAD`. Expect only documentation differences at handoff. Reconcile any later edits before relying on this baseline.

## Execution checkpoints

1. **Live recovery.** Last observed MCP search returned `index_failed` after the Dec 14 worker exited with surviving descendants. Recheck now. Use normal supported maintenance without deleting leases, indexes or user state. Confirm publication and real search, symbol and batch reads through the serving session.
2. **Matched baseline.** Run §2 and the §4 performance controls before source edits. Preserve the printed evidence directory, runtime digests, fresh state per arm, original manifests and paired query results. The live Tessera checkout differed from the historical pin. The isolated checkout fixes comparability, while disputed answers remain frozen. The saved latency audit used a different build.
3. **Shutdown.** Test strict rejection before the next sync and an analyzer failing while snapshot packing remains blocked. Require all cleanup to settle through worker shutdown. Preserve best-effort diagnostics and hard-link witnesses.
4. **Literal-first sessions.** Verify watcher coverage at the early comparison decision. The literal phase took about 46 ms in a roughly one-second request. Avoid duplicate watchers, eager embeddings and any weakening of freshness. Compare dirty, clean and uncertain cases. Reprofile before considering caches or native changes.
5. **Promotion.** Apply §6 to the final candidate. Report exact commits, package and runtime identities, paired quality and resource results, checks, skipped cases and outstanding risks. Keep release qualification separate from publishing, pushing, version bumps and changes to the installed runtime. Verify the actual launcher after any authorized local update.

Treat missing artifacts under `/tmp/eval-*` as evidence gaps. Restore the pinned inputs or label a new comparison explicitly. Do not silently substitute current worktrees. Leave ranking defaults, manifest admission and model dependencies untouched during the release track.
