# Batch 4 — Neon experiments

**Research closed with 4.1A.5.** These prompts record the original experiments. No further runs are queued. See the [final findings and decisions](batch-4-code-intelligence-2026-12-13.md#41a5--final-adaptive-v4-results) and [implementation plan](batch-4-implementation-plan-2026-12-13.md). Keep prompts and grading files out of measured agent sessions.

The 4.1B.3 archive includes both source and selective relationship trials. The ranking investigation ended with frozen v4 and 36 independent questions. Production qualification belongs to the implementation plan. Do not rerun the historical prompts to qualify the combined policy.

## 4.1A.2 — Preserve correct retrieval

```text
Continue your 4.1A ranking experiment. Keep LateOn enabled in production.
Start with the archived satori-b41a-20261213 results. Among six Gin wins
for reranker=none, Zero ML recovered one and adaptive v2 recovered none.
Where did the other correct answers go? Trace the first changed order
through candidate selection, provider scores, blending and definition
fusion. Check whether preserving an existing order beats a new gate.

Derive every arm from one immutable build. Verify the complete runtime
actually served before and after each run, including dependencies, models,
LateOn modules, shared runtime and native binaries. Record intentional
diffs. Discard timing comparisons if anything else changes.

Separate lazy loading, skipping inference, fallback ordering and owner
selection. Change only one mechanism at a time where it affects a decision.
Keep the original discovery tasks, paraphrase rescue and th4 helper trap.
Explain the development repeat p95 and freshness peak PSS regressions.
Do not use repository, language or query exceptions to fit these examples.

The old 45 and 30 questions are diagnostic now. Freeze the candidate before
fresh independent questions. Report standard and strict Hit@1, Hit@3,
Hit@5, MRR, individual changes, inference attempts, evidence sufficiency,
cold and warm latency, p95, peak PSS and host load. Use at least three
alternating matched pairs for timing finalists through MCP. Distinguish
offline predictions from measured savings. Keep production if no simpler
alternative holds up on unseen cases.

Use disposable state. One heavy job at a time including Batch 3.7.
No production, fixture, scorer or dependency changes, paid calls or
delegation. Return a runnable script, complete patch, manifests, commands,
raw rows and strongest counterexample before cleaning up temporary state.
```

## 4.1B.4 — Selective relationships

```text
Continue your fixed-ranking 4.1B experiment. Can you tell when one
verified relationship would save a follow-up without paying for an
unused graph on ordinary source requests?

Recover your full 4.1B.2 patch and runner first. The report contains only
a partial diff and setup commands. If recovery fails, label the work a
reconstruction and re-establish control and source-only behavior.
Use source_only as the main baseline and keep the original control.
Hold retrieval, ranking, source policy and target selection fixed between
source_only and the relationship candidate. Verify ordered files, IDs and
spans. Derive the arms from one pinned build and verify all served files.

Trace why the full graph does more work than getGraphNeighbors. Compare
actual claims with the full path and raw call sites. What is lost in a
compact subset? Try a smaller representation or skip the lookup entirely.
Use only public request signals. If two identical requests need different
evidence, report the ambiguity. Never use grading keys to infer intent.

Include callers, callees, same-file and cross-file calls, high fanout,
ambiguous targets, tests, dirty endpoints, bare symbols and a wrong owner.
Preserve authorization, source freshness, resolution confidence, call-site
provenance, ordering and response limits. Keep a usable next action for
incomplete evidence. Leave the public call_graph contract unchanged.

Reuse prompt 2's visible budgets, shared stopping rule and unchanged
prefix scorer. Report misses separately, including the known partial
owner-span issue. Count saved calls, unused lookups, bytes, internal work,
time to sufficient evidence, peak RSS and load. Run three alternating
matched pairs cold and warm for finalists. Stop if source alone ties,
the subset misleads, or the saving depends on hidden task intent.

Use disposable state and one heavy job at a time including 3.7 and 4.1A.
No production, dependency, fixture or scorer changes, paid calls or
delegation. Return the full patch, runnable script, exact commands, build
manifests and raw rows. Verify replay before cleaning temporary state.
```

## Quick start

From the Satori root, check that the discovery tasks still describe real code. This runs locally without starting a model or changing an index.

```bash
node --input-type=module <<'NODE'
import { loadTaskManifest, validateTaskKey } from './evals/agent-discovery/run-opencode.mjs'
for (const task of loadTaskManifest().tasks) {
  console.log(validateTaskKey(process.cwd(), task))
}
NODE
```

Paste this into Satori's `run_script` on Hamza's indexed checkout. It shows which source the agent actually gets and what Satori suggests next. This is a diagnostic. It omits response bodies and cannot measure end-to-end speed or sufficiency.

```js
const path = '/home/hamza/repo/satori'
const queries = [
  'runExactRegistryFastPath',
  'Find the production code path that re-proves tracked-root readiness after source-freshness processing. Identify the active-sync previous-Publication branch, freshness blocking, the second readiness proof, and the root-identity guard.'
]
const rows = []
for (const query of queries) {
  const r = await tools.search_codebase({ path, query, scope: 'runtime', resultMode: 'grouped' })
  const hits = r.results ?? []
  const next = r.recommendedNextAction
  rows.push({
    query, status: r.status, revision: r.revision, freshness: r.freshness?.state,
    first: hits[0]?.displayLabel,
    inline: r.hydratedExactSource?.file ?? hits.find(h => h.sourceExcerpt)?.target.file,
    tool: next?.tool, recommended: hits[next?.resultIndex]?.displayLabel,
    rank: Number.isInteger(next?.resultIndex) ? next.resultIndex + 1 : null,
    reason: next?.reason
  })
}
return rows
```

## 1. Find and remove a round trip

```text
Neon, make Satori solve an unfamiliar code investigation dramatically faster.
You can rethink the whole interaction. You owe me a runnable experiment and
an honest result. There is no required speedup and no preferred algorithm.

Read docs/improvements/batch-4-code-intelligence-2026-12-13.md. Run the quick
start in docs/improvements/batch-4-neon-experiments-2026-12-13.md. Treat the
fifth-place owner as a clue. Try to disprove it before designing around it.

Build and RUN one small, replayable local script against actual Satori MCP.
Use a disposable directory outside the repo, isolated state and a matching
clean pinned checkout, runtime and index. Record their identities. Respect
AGENTS.md and the 3.7 run. Never alter the active installation, other work,
production files, tasks, expected answers or scoring. No paid calls, services,
new dependencies or delegation. Run only one heavy job at a time.

Start with the two development tasks loaded by loadTaskManifest() in
evals/agent-discovery/run-opencode.mjs. Validate their keys. Pass only the
public prompt/query and ordinary tool outputs to each strategy. Keep answers,
task IDs, paths from keys and scorer internals out of selection logic. Keep
unseen examples for a separate verifier. Do not tune on held-out cases.

Compare today's search and recommended follow-up with your best idea.
Give both the same queries, allowed tools, byte and call limits, cache
conditions and stopping rule. Fix these before viewing scores. Let the
control follow recommendedNextAction as issued. Record the first response
and each subsequent response. If the control runs out of guidance, use
the same declared fallback in both arms. Never tell a strategy the grader's
decision. Grade prefixes afterwards, including incomplete trajectories.

Ask where the work disappears. Could the user get the decisive fact before
asking for a file? Could you skip a retrieval stage, return less, exploit
an existing relationship or eliminate a decision altogether? Invent your
own alternative. A negative result is useful. If both examples are already
solved, find a real failure on another development task before optimizing.

Use scoreEvidenceTrajectory in evals/agent-discovery/ergonomics-scorer.mjs
with the actual visible payloads, matching fixture revisions and observed
dispatch and visibility times. See its adjacent test for the event format.
Check one delivered and one missing fact against raw source. Do not silently
credit unsupported payload formats. This measures evidence, not agent answers.

For a promising result, run at least three matched pairs with alternating
order. Separate prepared-cold and warm. Count client turns AND underlying
tool calls. Include all hidden reads, computation and serialization in time.
Report per task sufficient or missing facts, first-response success, time
and calls to sufficiency, total elapsed time, visible UTF-8 bytes, peak
process-tree memory and machine load. Show raw pairs and medians. For
paired successes give baseline/candidate speedup and 100*(1-candidate/baseline)
percent time saved where defined. Show misses separately. Charge precomputation
and storage separately and say how many queries would pay for them.

Return the exact command, complete runnable script or portable patch, input
identities, compact raw rows, best counterexample, and the simplest explanation
of the gain. Point to the production owner only if evidence supports it.
If blocked, give the failing command and what remains unmeasured. Remove
your temporary state after returning reproducible material. Stop before
implementation. Do not claim a product-wide speedup from two tasks.
```

## 2. Isolate evidence composition

```text
Neon, continue your Batch 4.1B experiment. Can you save a follow-up
using only the evidence Satori returns for the same ranked target?

Your first prototype reached sufficient evidence in one call instead
of three on two tasks. It also changed ranking. Another run owns 4.1A.
Leave retrieval, exact-registry detection, reranking, owner selection,
result order and recommendations about other targets unchanged.
Verify identical ordered target IDs and spans against control before
crediting a win. Never attach one symbol's source or edges to another.

Reuse your original report, patch and script at fixture 64e44052.
Run the unchanged control first through real MCP in disposable state.
Confirm the served builds, models and index. Keep the two discovery
queries, six-call limit, 32,768 visible bytes per call, shared fallback
and stopping rule. Grade every visible prefix offline with the unchanged
scoreEvidenceTrajectory. Never expose keys or scores to either strategy.

Start with the exact lookup where the correct owner already ranked first.
Try the smallest way to deliver the missing evidence. For example, compare
complete source when it fits against the same source with just enough
verified one-hop relationships. Inspect which facts each addition buys.
Try a cheaper idea if you see one. A smaller response that saves the same
calls wins. Count internal graph lookups, reads and serialization.

Keep the unfamiliar freshness query even if the wrong owner stays first.
Report a ranking miss honestly. Include a development case where source
alone suffices. Check the oversized executeSearchAttempt example, the
multi-owner full-debug query and a dirty edit in disposable state.
Preserve existing excerpts, usable continuations, authorization, source
freshness and server budgets. Do not spend extra bytes on a still-partial
body or drop existing evidence to fit the client's experimental cap.

For the smallest promising variant run three alternating matched pairs
per task, prepared-cold and warm separately. Record watcher readiness,
load, first sufficient call, missing facts, calls, visible bytes, time
to evidence and peak process-tree RSS. Report all misses and raw rows.
Distinguish median paired ratios from ratios of medians. Check changed
verdicts against source. Do not infer model turns from scripted calls.

Return runnable commands, script, minimal patch, rows, strongest failure
and an adopt, narrow or discard recommendation. Stop if the simpler
control ties or the benefit requires changed ranking. Leave independent
cases and 4.1A held-out data untouched. No production or fixture edits,
new dependencies, paid calls or delegation. One heavy job at a time.
Coordinate with 4.1A and 3.7 before benchmarking. Clean up your own state.
```

## 3. Verify independently before implementation

```text
Use a fresh session. Take the frozen script, exact commands and raw pairs.
Reproduce the original control and candidate independently in disposable
state. Confirm the runtime actually served by MCP and pin the same source,
model, revision and publication conditions. Preserve the experiment's
limits. No production edits, paid calls, new dependencies or delegation.

Before seeing candidate outputs, select unfamiliar tasks the inventor never
saw, including a different repository, an ambiguous owner and an exact
lookup. Establish the decisive facts and relationships from source privately.
Keep them out of both strategies. Do not modify existing fixtures. For
retrieval-only claims use evals/real-repo-quality/README.md and its unmodified
scorer. Owner rank alone cannot certify an investigation.

Run matched trials. Inspect raw visible evidence for every changed verdict.
Check a dirty edit in disposable state if selecting or caching source.
Report before/after task successes, missing facts, raw timings, medians,
calls, bytes, peak memory, setup cost and regressions. Separate scripted
delivery from actual agent conclusions. If no independent cases or matched
runtime are available, mark generalization unverified.

Recommend adopt, narrow, or discard. Identify the allocating or deciding
owner, smallest production change, regression test and rollback. Give the
maintainer enough to reproduce the result without trusting your summary.
Do not land the prototype.
```

## After verification

Bring the script and results back to the maintainer. For an agent-level claim, follow the [discovery protocol](../../evals/agent-discovery/HARNESS_PROTOCOL.md) with independent sessions and a blinded grader. The [runner](../../evals/agent-discovery/run-opencode.mjs) has a native/Satori comparison. Comparing two Satori builds requires separate matched runs and verification of which build each one launched. Use the [trajectory scorer](../../evals/agent-discovery/ergonomics-scorer.mjs) for evidence arrival and grade the final answer independently.
