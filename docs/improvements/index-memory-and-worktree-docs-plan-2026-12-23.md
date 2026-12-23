# Lower indexing memory, and document worktree indexing

Status: website package shipped; memory package stopped at its measurement gate (see the B1 result). Recorded 2026-12-23 at `a8a50b67`.

Two independent packages. A changes only `satori-landing/`. B changes only
`packages/core`. Each is built in its own worktree and reviewed before merge.

## Evidence

A full index of this repository, one run per figure, busy WSL machine:

| Process tree at the peak | Memory |
|---|---:|
| Indexing process | 1.85-1.93 GB |
| Two `tsc --api` processes | 1.0 GB |
| Everything else | about 0.3 GB |
| Total | 3.2 GB |

Inside the indexing process at 1.85 GB:

| Part | Memory | How known |
|---|---:|---|
| Main thread JavaScript heap | about 500 MB | `v8.getHeapStatistics` |
| Worker thread JavaScript heaps | about 850 MB | Inferred: 1,361 MB in 5,446 mappings of about 256 KB, the V8 page size, less the main heap |
| Native memory in use | about 145 MB | `mallinfo2` |
| Native memory freed, not returned | about 230 MB | `mallinfo2` |

- `ShardedTypeScriptResolutionAnalyzer.analyzeFullIndex` starts one worker per
  project job. `analyzeShard(input)` posts the whole `ResolutionProjectInput`,
  so every live worker holds a structured clone of the complete `SymbolRegistry`
  and all of its maps.
- A warm edit avoids this: `prepareWorkerSymbolIndex` sends packed rows. A full
  index cannot use it as it is, because no `PackedSnapshot` exists yet.
- Calling `malloc_trim` every second lowered the peak by about 6% in one run.
- codebase-memory-mcp 0.13.0 peaks at 2.0-2.1 GB on the same repository. It runs
  no TypeScript compiler, embedding model or reranker.

Not known: how the 850 MB splits between the registry copy, the claims each
worker builds, and garbage not yet collected. B1 answers this first.

## Package A: website

**Goal:** a visitor learns that Satori reuses indexes across branches and
worktrees, and no page describes storage that Satori no longer uses.

1. `index.html`: one block in the existing feature grid.
   - Heading: "Switch branches without starting over"
   - Text: "New worktrees start from your closest indexed checkout, and returning
     to a recent branch reuses its index. In our test, a new worktree was ready in
     28 s instead of 87 s."
   - Beside the number, link to the docs section that states its conditions.
2. `docs/index.html`: a "Branches and worktrees" section, in the page navigation,
   plus one FAQ entry. State only what
   [the design record](branch-aware-delta-index-2026-12-22.md) supports:
   - what is reused, and that up to 2 earlier indexes are kept within 1 GiB;
   - it is automatic, and needs a sibling checkout that is already indexed and
     that the session may read;
   - fallbacks: different ignore rules, more than half of the files different, or
     a forced reindex build a full index;
   - the measured table with its conditions: this repository, a busy WSL2
     machine, medians;
   - limits: packages not installed means TypeScript is analyzed again (49 s),
     and each worktree uses about 300 MB of disk.
3. LanceDB: correct every statement about the current product on the three pages,
   including diagram labels. The README calls the replacement native local
   storage. Benchmark notes that describe what was measured at the time keep
   LanceDB and say it was the storage at the time. Check CLI behaviour in
   `packages/cli/src` before changing any documented flag.

**Done when:** `rg -i lance satori-landing` returns only dated benchmark notes or
migration text; internal links and anchors resolve; the pages render at 1440 px
and 390 px without overflow; asset cache-busters are updated if an asset changed.

**Out of scope:** redesign, other claims or benchmark numbers, and the README.

## Package B: indexing memory

**Goal:** the peak of a full index of this repository falls from 3.2 GB to 2.5 GB
or less, with identical published output and no more than 5% extra CPU time.

One step at a time: equivalence test, measurement, commit. Stop at the first gate
that fails and report the numbers.

### B1. Measure what the workers hold

Record, inside each full-index worker, heap used after a forced collection at
three points: after the input arrives, after the programs load, and after the
claims are built. Temporary instrumentation, not committed.

**Gate:** go to B2 only if the registry copies hold at least 200 MB in total at
the peak. Otherwise stop and report what holds the memory.

**Result (2026-12-23): gate failed, so package B stopped here.** Each worker's
registry copy is 58 MB of live heap (34,991 symbols). Two workers are live at the
peak, so the copies hold about 116 MB; three lanes would hold about 174 MB. Two
instrumented runs gave the same per-worker values. At the peak (3,115 MB for the
process tree) the indexing process holds 1,723 MB and two `tsc` processes 1,035 MB.
Live heap in the two large workers is 543 MB: TypeScript programs and claims are
the larger parts. B2 and B3 were not built.

### B2. Share one compact registry between full-index workers

- List every registry field the worker really reads on a full index, by tracing
  `typescript-semantic-analyzer.ts` and what it calls. Send only those.
- Encode the symbols once, before the lanes start, into `SharedArrayBuffer`
  rows with a per-file directory. Workers decode a file's symbols when asked.
- Owner: the encoding belongs in `packages/core/src/navigation/`, next to
  `prepareWorkerSymbolIndex`. Reuse its row format where it fits. Do not add a
  second symbol format if the existing one can be used.
- It must work without the native addon, or fall back to today's path without it.
- The warm-edit path and all persisted formats stay unchanged.

**Tests**
- Differential: the evidence from the shared path equals the evidence from the
  cloned path, for a multi-project TypeScript fixture with cross-project targets,
  JavaScript, an empty project, and non-ASCII names.
- Fallback: without the native addon, and when encoding fails.
- Mutation: corrupt one directory entry and confirm a test fails. Restore it.

**Gate:** peak falls by at least 200 MB. Otherwise revert and report.

### B3. Release data by stage

Only with a profile that names the retained object and its owner. Candidates:
source text and extracted records still referenced from the main thread after
they are written, and the input held by a lane after its worker has read it.

**Gate:** at least 100 MB per change, else leave it out.

### B4. Slow down near the limit (decide after B3)

`indexing/resources.ts` already sets `typescriptProjectConcurrency` from the
budget before indexing starts. Propose a runtime check in the report only if the
measured peak still exceeds the plan's budget. Do not build it.

**Out of scope:** Rust, the `tsc` processes, search memory, allocator tuning.

### Measuring

- Compare on one machine, alternating old and new builds, 3 runs each. Report the
  median peak of the process tree, CPU seconds, and machine load.
- Wall time is unreliable here because other work shares the machine. CPU seconds
  come from the cgroup of each run.
- Cap every run with `systemd-run --user --scope -p MemoryMax=6G`. One heavy job
  at a time.

## After both

The director reviews each diff, runs the heavy equivalence suite on B, then
merges. Publishing the website and releasing packages wait for Hamza's approval.
B changes no persisted format, so users will not re-index.
