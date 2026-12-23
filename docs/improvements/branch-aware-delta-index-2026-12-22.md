# Branch-aware reuse and delta storage

Status: step 1 implemented on 2026-12-23; steps 2-4 proposed. Recorded 2026-12-22 at `2844d07c`.

## Problem

- One edit copies the whole index. On this repository (1,707 files) a one-line
  edit writes about 356 MB: 237 MB search index and 119 MB `contributions.bin`.
- Before step 1, only the current Publication was kept. Switching from branch A to B and back
  to A analyzes the changed files twice, although A was already indexed.
- A new worktree starts from nothing, although its sibling is indexed.

## Where an edit's time goes now

Medians after `2844d07c`, load 6-12, one-line edits, 3-4 runs each:

| Step | TypeScript (this repo) | Go (331 files) | Python (351 files) |
|---|---:|---:|---:|
| Whole sync | 5.8 s | 2.4 s | 3.4 s |
| Scan and prepare | 0.75 s | 0.27 s | 0.29 s |
| Language analysis | 1.7 s | 0.8 s | 0.06 s |
| Relationships | 0.7 s | 0.3 s | 0.6 s |
| Navigation files | 1.1 s | 0.3 s | 0.5 s |
| Search index, in parallel | 1.6 s | 0.3 s | 0.5 s |
| Activation | 0.3 s | 0.1 s | 0.3 s |

The search index finished 1.3-3.7 s before navigation in all 10 syncs. A delta
search index therefore saves disk writes and storage, not waiting time. The
navigation files are on the critical path.

## Order

1. **Branch reuse.** Largest saving, no storage format change.
2. **Navigation base + delta.** At most about 1.1 s per edit here.
3. **Search index base + delta.** Makes retained branches cheap on disk.
4. **Worktree seeding.** Needs 3, and root-independent navigation data.

Stop after any step that misses its gate.

## 1. Branch reuse

- Keep up to 2 earlier complete Publications per root, only those labelled with
  a clean commit, within 1 GiB. Branch tips are kept first, then the most
  recent. `generation/storage-maintenance.ts` owns this rule.
- At sync, hash the changed files as today. Compare the result with the current
  and retained Publications and start from the one with the fewest differences.
- No differences: make the retained content current again without parsing,
  embedding or analysis. Content hashes decide; the commit is only a label.
- Keep each retained Publication's TypeScript resolution state with it.
  `.base.json` holds one base only, so without this the first edit after a
  switch back re-analyzes every project.
- A policy, format, embedding, parser or analyzer identity mismatch makes a
  retained Publication ineligible.
- During a Git operation: wait while `index.lock` exists, for at most 10 s. Do
  not wait on `rebase-merge` or `MERGE_HEAD`; a conflict can stay open for
  hours. The final source observation remains the safety check.

| Case | Behaviour |
|---|---|
| Switch back to an indexed branch | Reuse it, no analysis |
| Switch to a new branch | Delta from the closest retained Publication |
| Switch with uncommitted edits | Delta from the closest; the dirty result is not retained |
| Files change during the sync | Abandon as today; every retained Publication survives |
| Rebase through many commits | Current quiet delay coalesces; index the final state |
| Force-push, amend, detached HEAD | No special case; hashes decide |
| Branch deleted | Its Publication ages out |

Measured on this repository, medians of 3 pairs on a busy WSL machine:

| Operation | Before | After |
|---|---:|---:|
| Switch back to an indexed branch | 49.8 s | 8.0 s |
| Undo an edit | 13.3 s | 6.3 s |
| Switch to a new branch | 88.0 s | 68.0 s (noisy) |
| First edit after switching back | 15.7 s | 22.9 s |
| Ordinary edit | 26.9 s | 26.9 s |

The first edit after a switch back loads the relationships of a full index, as
the first edit after any full index does. Disk use for this repository grew from
344 MB to at most about 1,021 MB.

## 2 and 3. Base + delta storage

- A full build writes one file, as today. A sync hard-links the parent's base
  into the new directory and writes one small delta. Each directory stays
  self-contained, so deleting any Publication needs no reference counting.
- A delta is cumulative against its base. A reader opens at most two files.
- A delta directory uses new file names, so an older Satori fails to open it
  instead of silently reading only the base. Existing single-file indexes stay
  readable, so no forced reindex is expected.
- Merge into a new base inside the sync when the delta passes 10% of the rows or
  32 MB, or when hard links are unavailable. No background process.
- Search results must be bit-identical to a full build: documents keep their
  merged ID order, because order breaks score ties and drives paging, and
  document frequency, document count and average length cover live rows only.
- Creating a hard link changes the inode's ctime. The current file identity
  includes ctime, so linking would make open readers report "changed during
  read". This must be solved without weakening the content check.

## 4. Worktree seeding

Chunk IDs and search rows do not contain the root path, so a new worktree can
link a sibling's base. Navigation files record the root and must be rebuilt
until they do not. Allow this only for worktrees of the same Git common
directory that the session may already read.

## Not chosen

- **A resident analysis process.** It cannot reach 5 s on the earlier busy-machine
  profile and holds memory. Reconsider after step 2.
- **A chain of deltas.** Every search would read more files after every edit.
- **One index per branch.** Costs a full copy per branch and goes stale.
