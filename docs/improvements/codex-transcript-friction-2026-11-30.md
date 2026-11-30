# Codex/Claive transcript evidence and deferred Satori friction — 30 November 2026

Status: recorded for follow-up; not a new runtime optimization or release gate.
Related: [Cross-model ergonomics](cross-model-agent-ergonomics-plan-2026-11-30.md).

## Method and limitations

Read-only audit of completed tool events in 20 distinct Claive-linked Codex
threads (27–30 November, deduplicated by session directory and thread ID),
including alternative Codex profiles. In those threads: 1,047 completed shell
commands, 595 containing SATORI_FALLBACK=1, 17 direct Satori invocations (13
completed, 4 failed), 5 routed invocations (all approval-denied), and 15
successful catalog inspections. A fallback prefix is not evidence of a failed
retrieval. Many commands are valid native reads, tests or edits.

Separate wider scan of the main ~/.codex/sessions/2026/11/{27,28,29,30}
rollouts: nine threads with 338 direct Satori calls, including 66 successful
search_codebase and 243 successful read_file calls. The historical installed
runtime is not the final registered 8ce4b4f3 treatment. Counts describe this
sample, not current population error rates. Do not copy private transcript
contents into distributable eval fixtures. Keep raw logs local.

## Satori-owned issues and evidence

| Finding | Evidence | Follow-up |
| --- | --- | --- |
| EOF and range pagination | 15 failed reads in one Learning OS session used the same 421–850 / 851–1430 ranges across short files. selector.ts was 739 lines; continuation.ts 180. | P2: inspect existing compact/text response contracts; add machine-readable total lines, EOF, valid next range where missing, preserving exact requested content and raw full-read compatibility. Fail clearly on invalid starts; no silent clamping of a wrong start. |
| Opaque symbol workflow | 66/66 successful searches recommended a next action; 24 had an immediate read_file completion, 7 used open_symbol, 5 matched the recommended symbol request. | Stream 1 typed schema; Stream 2 actionable source and stop-when-sufficient. Count dispatch and evidence sufficiency, not recommendation acceptance alone. |
| Continuation discovery | 32 of 66 searches offered a continuation; zero continue_search calls observed. | Stream 1 opaque cursor alongside legacy fields; validate replay, owner restore, expiry, response budgets and conflicting input. Lack of use alone is not proof of a broken cursor. |
| Missing inline body | Exact-source hydration appeared in 1/66 successful search responses. | Stream 2 compare bounded top-one excerpts versus locators; enforce source authority, token cost and paired +20 ms warm p50 guardrail. Omit stale spans unless re-anchored. |
| Exact recall ambiguity | 10 MUST_RESULTS_MAY_BE_INCOMPLETE_WITHIN_RETRIEVAL_BUDGET warnings. | Stream 3 explicit literal mode and scoped quoted-literal path; report partial coverage truthfully. No broad conceptual scan tax. |
| Source authority/degradation | 9 RERANKER_INPUT_DEGRADED, 5 SOURCE_CHANGES_PENDING, 4 SEARCH_DIRTY_WORKTREE_NOT_SYNCED, 2 SEARCH_DIRTY_FILE_EVIDENCE_UNAVAILABLE warnings (can overlap). | Preserve authority checks. Separate repo freshness from verified individual evidence; make missing evidence and recovery actionable; evaluate dirty shifted spans with pinned fixtures. |
| Session scope recovery | 11 ROOT_NOT_AUTHORIZED calls (including deliberate security tests); some repeated across roots. | Preserve isolation; improve visible authorized-root/recovery guidance without disclosing inaccessible roots or bypassing policy. Host/Claive owns root admission and switching. |

Remaining direct errors: 2 approval-required, plus the 15 range and 11
authorization errors above (28/338 reported failures). Approval denials are
host-side, not Satori retrieval failures. Wider direct search historical p50
2152.7 ms, p95 19558.1 ms; reads p50 15.1 ms, p95 76.7 ms. These are not matched
performance benchmarks. Preserve the separate registered runtime gate.

Next recorded completion after successful search (same turn): 24 read_file,
20 shell, 18 search_codebase, 1 file_outline, 2 other MCP, 1 none. Concurrent
dispatch and unrelated investigations make this an adjacency measure, not
causal fallback or rank accuracy. Do not score top-1 quality from these counts.

## Positive witness

Tessera native-session transcript ending 01a21afa-7ecf-7f62-b000-15a220a6ade8,
lines 23/28/35 and 77/82/87: remote-op transaction query returned
applyRemoteOpsInTx in packages/ssot/src/sync.ts first, createSsotStore second;
the agent used open_symbol then a targeted read. The reopened session preserved
that order. At lines 42–59 a showcase metadata query refined to scoped
must:bookshelf, illustrating a useful literal recovery path and coverage warning.

Representative EOF evidence: rollout ending
01a21ad3-f2bc-7712-9912-7c646af63a91, lines 231–258. Approval and root-denial
witnesses are kept in local rollout logs, not copied into this repository.

## Ownership and promotion

Claive agent owns --ignore-user-config, noninteractive scoped approvals,
profile hook presence, root-aware hook recognition and fallback routing.
Do not modify those settings in this Satori stream. The hook currently permits
failed/unrelated-root navigation attempts and misses routed calls; changing
hook behavior cannot substitute for useful, available Satori tools.

Stream 1 gate: deterministic schema/runtime compatibility, actual catalog
capture, real single/batch correlation witness. Do not block on a full
multi-family evaluation. Streams 2–3: primary current-hybrid vs treatment-hybrid
outcome comparisons using the prepared 14-task pack, revalidated at each
revision; native-only vs hybrid is a separate overall-value comparison. Small
pilot before broad repetition. Stream 4 readiness remains isolated. No ranking
or publication-integrity compromise to increase tool share.
