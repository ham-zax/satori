---
name: satori
description: "Satori MCP workflow for repository code intelligence: finding where unfamiliar behavior lives, quoted exact literal/diagnostic lookups, tracing ownership and callers, reviewing change impact, and handling index readiness (create, sync, reindex, cancel). Use for repository search, structure, navigation, or index lifecycle decisions."
---

<!-- satori-managed-skill: installed by satori-cli; edits are replaced on reinstall -->

# Satori

The Satori MCP server already sends its short tool guidance at session start.
For an unfamiliar behavior, start with `search_codebase`. If you already know
the source locations, go straight to `read_file`. Batch related files and ranges
in one `targets` array instead of running a series of `sed` or `cat` commands.
Skip the read when the search excerpt already answers the question.

## Explore the current workspace

With one workspace root, omit the repository path on search and navigation.
Use relative file names. These independent examples use Satori's own tree.
In `run_script`, return just the result you need. Direct calls take the same arguments.

```js
text(await tools.search_codebase({ query: '"readFileTargetSchema"', format: "text", limit: 1 }))
// After locating the file, read just the relevant ranges.
return await tools.read_file({
  targets: [
    { path: "packages/mcp/src/tools/read_file.ts", ranges: [[115, 121], [139, 142]] },
    { path: "packages/mcp/src/codemode/settings.ts", ranges: [[1, 6]] }
  ],
  max_tokens: 1500
})
```

For exact text, quote the literal inside the query. For behavior, use plain
language. Use the returned file and line spans for reads. The text footer's
`#0` identifies the first result. Pass its file and line range to `read_file`. Use `format: "json"`
when code needs `recommendedNextAction.args`. For symbol reads use a single
`path` with `open_symbol`. Keep native tools for edits, Git, commands and fallback.

## Investigation loop

1. With multiple roots or another checkout, pass its absolute `path` on
   search and navigation, and `codebaseRoot` for relative reads. An explicit
   path does not switch the session default. Automatic mode can
   admit Git repositories under the local home directory and index them on demand
   within the existing limits, even when they are absent from `list_codebases`.
   If Satori resolves an indexed parent, keep the requested subdirectory as the
   scope of subsequent searches. On `ROOT_NOT_AUTHORIZED`, report the blocked
   path, respect the workspace scope across tools, and ask the user about access
   if needed.
2. `search_codebase` with a plain-language description of the behavior, or quote
   exact strings (`"..."`) / paste error diagnostics for scoped exact substring
   lookup (clean hits include verified enclosing owner excerpts). Add
   `path:`/`lang:`/`must:`/`exclude:` prefixes to narrow scope. When a
   conceptual query uses words the code likely does not, pass up to 4 likely
   identifiers or code terms in `alt_terms` (e.g. `["destroy", "unmount"]` for
   "cleanup of useEffect"). Keep them grounded in the question; unrelated terms
   can rank worse than none.
3. Check the inline source against the question. If a fact is missing,
   follow the relevant `recommendedNextAction` and inspect all returned
   excerpts. A complete symbol can still be the wrong owner. Stop looking
   up a fact once the source or a verified call site establishes it.
4. Use `continue_search` only with a returned `cursor` (legacy `handle` and
   `nextOffset` also supported); it pages the same frozen ranking and never
   searches again.
5. Before editing, read the implementation and its call sites.
6. Keep parallel `search_codebase` calls to 1–3 focused queries (using `alt_terms`
   up to 4 grounded terms); local reranking serializes concurrent searches,
   whereas `read_file`, `file_outline`, and `find_references` parallelize cheaply.
7. When line numbers are already known (from `file_outline` or search), prefer
   `read_file` with `start_line`/`end_line` (raw source is default) or pass
   `format="text"` on `open_symbol` when compact text is preferred.

## Relationships and impact

If `run_script` is available, chain related calls in its `code` body and return
only the evidence you need. In the default compact profile, call `find_references` directly.
Use `tools.<name>(args)` inside `run_script` for `architecture_overview`,
`detect_changes`, `list_codebases`, and `trace_path`. The `run_script` description
gives their call signatures. For example, send `return await tools.list_codebases({});`
to discover indexed repositories. For direct access to all tools, set
`SATORI_TOOL_PROFILE=full` on the server and reconnect. Keep index mutations
in direct `manage_index` calls.

- `architecture_overview`: repository areas, cross-area boundaries, hotspots.
- `file_outline`: indexed symbols of one published file, with `call_graph`
  jump handles when available.
- `call_graph`: only when a grouped result has `navigation.graph="ready"`; pass
  its `target` as `symbolRef`. Specify `path` for another root or narrower scope.
- `trace_path`: one bounded path between two known symbol IDs.
- `find_references`: exact textual occurrences, independent of ranking.
- `detect_changes`: symbols and bounded callers affected by a Git diff.

You can cite a fresh `direct_binding` call site with no candidate conflict
directly from `call_graph`. The `hints.directCalls` summary lists examples.
Check missing or disputed relationships and wider impact with
`find_references`, tests, or direct reads. Empty results cannot rule out callers.

Parse-error and conditional-preprocessing regions are excluded from structure
and calls. `CALL_GRAPH_INBOUND_PARTIAL_FILES:n` and
`OUTLINE_PARTIAL_STRUCTURAL_COVERAGE:<reason>` mark such partial files; read
those files directly before relying on missing symbols or callers.

## Index lifecycle

- **Byte-budgeted background auto-indexing (`<= 50,000`-file OOM fuse):**
  - **Offline ($0 local cost):** Git workspaces `<= 20 MiB` of eligible source
    auto-index silently on session start; repositories up to `<= 150 MiB` defer
    on idle open and auto-index on first Satori tool call; incompatible
    Publications rebuild automatically in the background.
  - **Connected / Voyage API:** Defers on idle open; repositories `<= 8 MiB`
    (`~2M` tokens, `< 1%` of the 200M free tier) auto-index on first Satori tool
    call.
  - Never ask the user whether to index or migrate within these automatic
    budgets.
- **`not_ready` / `auto_indexing`:** Check `indexing.mode` (`"auto_indexing"` or
  `"indexing"`). Indexing runs in the background, so keep working instead of
  running `sleep` or polling in a loop: read the entry files named in the
  question (for example with `read_file`) or search with `rg`/grep, then retry
  after `retryAfterMs`. Do not start a duplicate mutation.
- **When to ask the user (`not_indexed` / `requires_reindex`):** Satori only
  skips automatic indexing when a repository exceeds the **paid API budget
  (`> 8 MiB` on Voyage)** or **massive monorepo limits (`> 150 MiB` or
  `> 50,000` files)**. In those cases, use native grep/read tools for quick
  tasks and ask the user once before running `manage_index` `action="create"` or
  `action="reindex"` (or suggest `.satoriignore` / `--runtime offline`).
- Stale or noisy results: update `.satoriignore` if needed, then
  `manage_index action="sync"`.
- Never run `action="clear"` unless the user explicitly asks for a reset.

## Warnings

Read every `warnings[].action`. A warning without `blocksUse=true` means the
result is usable but degraded; follow the action before trusting details it
names.
