# Batch 4 qualification replay

These scripts preserve the reusable parts of the [integrated qualification](../../docs/improvements/batch-4-code-intelligence-2026-12-13.md#41d--integrated-qualification). They measure what reaches an MCP client. They do not run OpenCode or measure autonomous task completion.

Use Linux, the project's Node and pnpm environment, local Git history including the pinned commits, and a managed offline Native installation with Potion and LateOn. Graph cancellation also uses `uv run --offline --no-project python` and Linux inotify. Run one command at a time from the repository root. Supply the absolute path of the installation under test. A previous LanceDB launcher is incompatible.

```bash
launcher="$HOME/.satori/bin/satori-mcp.js"
node --test evals/batch-4/verify-reindex.test.mjs
node evals/batch-4/graph.mjs "$launcher"
node evals/batch-4/relationships.mjs "$launcher"
```

The [session](session.mjs) reads the launcher's configuration and invokes the [native shared relay](installed-shared-relay.mjs) for its installed MCP entry. Each fixture gets a temporary home, vector store and state root. The scripts stop the private runtime and remove their disposable state. They exercise the installed engine separately from CLI installation and repair. The launcher hash identifies the descriptor. For build comparisons also record the exact installed package hashes, machine load and model identities. These commands emit observations for one build per invocation. Repeat matched runs in alternating order before drawing performance conclusions.

## Graph and relationships

- [Graph](graph.mjs) creates a disposable checkout of `90386b22`, indexes it, edits five files and cancels each scanning operation after [observing reads](observe-reads.py) on 160 distinct published files. It checks that reads stop, source descriptors close, full retries succeed and impact uses multiple seeds. The [reindex check](verify-reindex.mjs) requires the accepted operation to complete within five minutes and the reported publication to match a changed active pointer. A new directory alone proves nothing.
- [Relationships](relationships.mjs) uses a disposable checkout of `8cf13ef1`. It preserves the 12 Gate 2 tasks, six-call limit, 32 KiB visible window, raw source checks and trajectory scoring. Inspect each row for missing evidence, clipped output and incorrect direction. It separately checks dirty caller, callee and target behavior. A named dirty target must never redirect the graph action to a peer. This is a single-build replay through installed serving. The historical B2-only ablation used workspace builds.

## Ranking and evidence

Supply a parent directory containing clean checkouts named and pinned as in [revisions.json](revisions.json). The script checks every selected revision before starting. Some repositories are private. It does not download, reset or edit them. Use a subset if only some checkouts are available and report its size.

```bash
node evals/batch-4/search.mjs --check "$REPOS"
node evals/batch-4/search.mjs "$launcher" "$REPOS" serde satori
node evals/batch-4/search.mjs "$launcher" "$REPOS"
```

[Search](search.mjs) combines the [45 reranker cases](../reranker-benchmark/cases.json), [30 held-out cases](../real-repo-quality/cases-heldout.json), [30 Rust cases](fresh.json), [36 unfamiliar queries](unseen.json) and [36 final queries](unseen-b415.json). The last three files preserve the original case data. These questions have been used during development and can no longer serve as unseen tests. Only queries are passed to search. The [existing scorer](../real-repo-quality/score.mjs) grades returned results. Compare per-query ranks and top three before interpreting totals. The reference run had 104 strict first places, 145 strict visible hits, 0.6696 strict MRR, 135 LateOn calls and 2,370 reranked documents.

The Satori checkout adds two [discovery tasks](../agent-discovery/evaluator-tasks.json) and [two additional probes](evidence.json). Three use the existing evidence grader. The dirty-overlay paraphrase measures owner rank only. The reference outcome after E was three sufficient trajectories and the overlay owner first. Each run emits JSON lines. Store captured results outside the measured repositories.
