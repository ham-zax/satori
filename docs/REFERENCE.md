# Satori reference

For the first install and example question, see the [README](../README.md#install). For ways to use the tools together, see the [product guide](PRODUCT_GUIDE.md).

## Client setup

The managed offline runtime supports Node.js 22.22 or newer on Linux x64 and ARM64 with glibc, including WSL2. The qualified configuration assumes at least 2 GiB of available runtime capacity. On Windows, run the installer in WSL2 so it configures the Linux clients.

```bash
npx -y @satori-code/cli@latest install
npx -y @satori-code/cli@latest doctor
```

Use `install --client <name>` to configure a specific client. These are the default paths inside the user’s home directory.

| Client | Selector | Configuration |
| --- | --- | --- |
| Codex | `codex` | `~/.codex/config.toml` |
| Claude Code | `claude` | `~/.claude.json` |
| OpenCode | `opencode` | `~/.config/opencode/opencode.json` |
| Cursor | `cursor` | `~/.cursor/mcp.json` |
| VS Code | `vscode` | `~/.config/Code/User/mcp.json` on Linux |
| Windsurf | `windsurf` | `~/.codeium/windsurf/mcp_config.json` |
| Pi | `pi` | `~/.pi/agent/mcp.json` |
| Antigravity | `agy` | `~/.gemini/config/mcp_config.json` |

The default `auto` selector configures detected clients and leaves Antigravity opt-in. Use `--client agy` to select it explicitly, or `--client all` to write every supported client configuration. Use `install --dry-run` to preview changes. Restart clients after installing or changing their configuration.

For another stdio MCP client, register a server named `satori` with the path to your Node executable as the command and the absolute path to `~/.satori/bin/satori-mcp.js` as its only argument. If you have no detected client, install the shared runtime with an explicit supported selector first. The stable launcher keeps client configuration independent of the installed MCP version.

The installer puts the shared `satori` skill at `~/.agents/skills/satori/SKILL.md`. Claude Code and Antigravity receive links in their own skill directories. Use `--no-skill` to skip a new skill installation. An existing Satori-managed skill can still be refreshed.

### Agent navigation guidance

`satori install` configures navigation guidance by default for the selected clients. Preview the exact paths before writing anything.

```bash
satori install --client codex --dry-run
satori install --no-hooks --no-instructions --dry-run
```

| Client | What the installer adds | After installation |
| --- | --- | --- |
| Codex | User `AGENTS.md` guidance and native hooks in `$CODEX_HOME/hooks.json` (normally `~/.codex/hooks.json`) | Restart Codex and open `/hooks` to review and trust the Satori entries. |
| Claude Code | Session and tool hooks in Claude Code settings | Restart Claude Code. |
| OpenCode | User `AGENTS.md` and a local plugin in `plugins/satori-navigation.js` | Restart OpenCode. |
| Pi | User `AGENTS.md` and an extension in `extensions/satori-navigation.ts` | Restart Pi. |
| Antigravity (`--client agy`) | A `satori-navigation` entry in `~/.gemini/config/hooks.json` | Restart Antigravity. |

Codex works independently of Claude Code. The installer leaves [Codex hook trust](https://learn.chatgpt.com/docs/hooks) to you. Check `/hooks` again when a hook command changes. Codex receives workspace context on session start, resume, compaction and subagent start. Navigation suggestions are advisory by default. They never grant permission or change tool inputs.

For indexed workspaces, Codex and Claude Code can suggest Satori before literal read-only searches and range commands, including `cd src && rg name | head`, `nl -ba file | sed -n '1,8p'` and pairs of `sed -n` reads. Unknown pipeline stages, redirections, command substitution and in-place edits stay quiet. Claude Code also recognizes its native Grep tool. A single native Read stays quiet. In Codex, Claude Code, OpenCode and Pi, a larger script that mixes in other commands gets a suggestion when it makes two or more lookups of source files in the workspace. One lookup among other commands stays quiet.

Both hooks use the local transcript to suppress repeated suggestions. They check complete records in the most recent 256 KiB, so long sessions still get suggestions. Codex recognizes direct Satori calls, and literal shell commands and lookup scripts in completed Code Mode cells. A suggestion can recur when the earlier call falls outside that window. Neither hook stores a separate transcript.

After a Satori recovery error the next shell fallback stays quiet. Sustained shell navigation can trigger a reminder after a six-call cooldown. Hooks are advisory only and always allow shell fallback.

Antigravity cannot attach text to a tool result, so a suggestion after a shell lookup arrives just before the model's next step. It recognizes the same commands and scripts as OpenCode and Pi. It cannot see how large a result was, so it repeats a suggestion during any run of lookups, subject to the same cooldown. A `satori-navigation` entry that Satori did not write is left as it is.

OpenCode and Pi append navigation suggestions to relevant tool results. For a lookup made inside a Pi codemode script, the suggestion goes on the codemode result, which the model sees. Repeat reminders require at least 4 KiB of output. OpenCode keeps its system prompt stable across those calls.

The instructions ask agents to use `search_codebase` with `format="text"`, check the source excerpt first and batch remaining source ranges in `read_file`. The installer manages its own marked section of user-level `AGENTS.md`. You can keep your home directory or default client directory under Git. The installer skips project repositories and preserves manually edited sections.

Use `--no-hooks` to skip or remove Satori hooks, plugins and extensions. Use `--no-instructions` to skip or remove Satori instruction blocks independently. Both flags apply to the selected clients for that install. Repeat them on subsequent installs to keep those features off. Neither flag disables the MCP server or shared skill.

## Index lifecycle

Satori stores search, symbols, relationships, and source checkpoints in an immutable index generation called a **Publication**. A completed replacement becomes current atomically. While a compatible Publication remains readable, searches can use it with freshness warnings while a sync is pending.

Automatic indexing applies to eligible Git workspace source under the following budgets. A 50,000-file cap also applies.

| At MCP session startup | On first eligible Satori tool call |
| --- | --- |
| Up to 20 MiB | Up to 150 MiB |

Use `install --index` from a Git repository to index it during setup or `--no-index` to skip that installer step. Wait for background work when a tool reports `not_ready` with `indexing.mode="auto_indexing"`. Use native reads in the meantime, then retry the original tool. For a repository above the automatic limits, decide whether to explicitly create an index based on its size.

| `manage_index` action | When to use it |
| --- | --- |
| `status` | Inspect readiness, freshness, and active operation progress. Use `detail="capabilities"` for language coverage. A status check can start or join eligible automatic maintenance. |
| `create` | Explicitly create the first index when automatic indexing cannot cover the repository. |
| `sync` | Refresh indexed evidence after source or ignore-rule changes. |
| `reindex` | Rebuild after an incompatible runtime or policy change when automatic recovery is unavailable, or recover an index after a diagnosed failure. |
| `cancel` | Stop a supervised create, sync, or reindex by its exact operation ID. |
| `clear` | Remove that repository’s tracked index when deletion is intended. |

Managed offline runtimes can automatically rebuild eligible tracked indexes after a version or policy change. Check readiness before starting another job for the same root. Source freshness and recorded index age are separate. If a response warns about pending changes, verify exact code or call sites against the working tree before relying on stale indexed evidence.

## Index profiles

Place a regular `satori.toml` file at the repository root or use `install --profile <name>` from that repository.

```toml
[index]
profile = "minimal"
```

| Profile | Coverage |
| --- | --- |
| `default` | Catalogued languages, documentation, configuration, scripts, and recognized extensionless files. |
| `minimal` | Source and documentation, including files for all navigation languages. |
| `all-text` | Default coverage plus additional bounded UTF-8 text. |

Git exclusions apply first. Satori applies `.satoriignore` last, so it can override Git rules. A hard denylist protects files such as recognized secrets, dependencies, binaries, and generated output. A negation rule cannot re-include those paths. Overridable defaults cover additional paths such as vendored code and tool caches. Search defaults to `scope="runtime"` regardless of index profile. Use `scope="docs"` for documentation and `scope="mixed"` for both.

Individual searchable files are capped at 8 MiB. Source files of at least 256 KiB with a generated marker in a leading comment are not indexed; smaller generated files remain searchable. Structural analysis has separate limits and can be partial even when text search covers the file.

## Runtime choices

Satori runs a single local-first runtime: **Potion Code 16M v2** embeddings and **Native** vector storage, with **LateOn** local reranking enabled by default on qualified Linux hosts (`x64` and `arm64` glibc).

| Capability | Default | Alternatives |
| --- | --- | --- |
| Embeddings | Potion Code 16M v2 (local) | None |
| Vector storage | Native (local) | None |
| Reranking | LateOn (local) | `voyage` (explicit HTTP API), `none` |
| Network inference | Disabled | Explicit `satori reranker use voyage` |

Embeddings, LateOn reranking, and storage run locally after model acquisition. Setting `VOYAGEAI_API_KEY` alone never enables remote inference; remote reranking runs only when `voyage` is explicitly selected. Satori’s diagnostics stay local.

### Configuration

For a managed install, use the CLI to install and switch rerankers. The installer records non-secret settings in the launcher. Run `satori doctor --verbose` to see the effective configuration and its sources.

For a standalone MCP process, set runtime options in its environment.

| Settings | Environment variables |
| --- | --- |
| Runtime and embeddings | `SATORI_RUNTIME_PROFILE`, `EMBEDDING_PROVIDER`, `EMBEDDING_MODEL`, `EMBEDDING_OUTPUT_DIMENSION`, `POTION_HELPER_PATH`, `POTION_MODEL_PATH` |
| Vector storage | `VECTOR_STORE_PROVIDER`, `SATORI_VECTOR_PATH` |
| Reranking | `SATORI_RERANKER_PROVIDER`, `VOYAGEAI_API_KEY`, `VOYAGEAI_RERANKER_MODEL`, `SATORI_LATEON_MODEL_PATH`, `SATORI_LATEON_PROFILE`, `SATORI_LATEON_ACTIVATION_POLICY` |

### Choosing a reranker

| Option | When to use it |
| --- | --- |
| `lateon` | The default on qualified Linux hosts. Runs locally and reranks a bounded set of search candidates. |
| `voyage` | An explicit remote HTTP option. It sends queries and projected code excerpts to Voyage AI and requires `VOYAGEAI_API_KEY`. Its default model is `rerank-3-lite`. |
| `none` | Omit reranking and keep the exact, lexical, and embedding-based retrieval order. |

Use `satori reranker status` to inspect the active selection and `satori reranker use lateon|voyage|none` to change it. To choose another Voyage model, use `satori reranker use voyage --model <name>`. The CLI tests the Voyage key and model before switching unless you pass `--no-verify`. See [reranking benchmarks](BENCHMARKS.md#reranking) for measured differences.

The installer verifies and caches the pinned model files under `~/.satori/models/`. Interrupted downloads can resume. Set `HF_ENDPOINT` when you need a Hugging Face mirror. If the installer reports an unsupported older LateOn profile, reinstall with `install --reranker lateon`.

## CLI commands

Without the global command, replace `satori` with `npx -y @satori-code/cli@latest`. To put `satori` on your PATH, install it with `npm install -g @satori-code/cli@latest`.

| Command | Purpose |
| --- | --- |
| `satori install` | Configure clients and install the managed runtime. |
| `satori status` | Check installation health and see what needs attention. |
| `satori storage` | Inspect disk usage without deleting anything. Active sessions can prevent a reclaim estimate. |
| `satori index list` | List indexed repositories even with the compact tool profile. |
| `satori index [path]` | Index a repository. The path defaults to the current directory. |
| `satori index status [path]` | Inspect repository indexing progress and freshness. |
| `satori index rebuild [path]` | Request a fresh index for the repository. |
| `satori -v` | Print installed CLI, MCP, and Core versions. |
| `satori doctor --verbose` | Show launcher, runtime, and client configuration checks. Use `--json` for automation. |
| `satori upgrade` | Stage and verify a matched MCP and Core release before switching the managed launcher. |
| `satori terminate` | Stop verified Satori runtime processes while retaining client configuration and data. |
| `satori gc --dry-run` | Preview reclaimable storage. Omit `--dry-run` to apply cleanup. |
| `satori uninstall` | Remove installer-managed client configuration. |
| `satori uninstall --purge` | Also stop runtimes and delete stored models and indexes. |
| `satori tools list` | Inspect the active runtime’s tool names and schemas. |
| `satori tool call <tool> --args-json '<json>'` | Call an MCP tool directly. Use `--args-file` to supply arguments from a file. |

`satori upgrade` preserves client settings, reranker selection, and index locations. The shared hook launcher loads the upgraded runtime on its next run. Refresh the static managed skill by rerunning `satori install --client <configured-client> --no-index`. Check `satori doctor --verbose` for the current settings and use `--dry-run` to review the reinstall. Restart the client after upgrading or reinstalling. Use `satori <command> --help` to see supported arguments and flags.

By default `gc` can evict idle worktree indexes and enforce an index storage budget. To restrict cleanup to retired or orphaned data, use:

```bash
satori gc --dry-run --worktree-days 0 --max-size 0
```

Review the preview before applying it. Active runtime owners can prevent Publication cleanup. Disconnect clients when safe so GC can acquire exclusive ownership.

## MCP tools

| Tool | Purpose |
| --- | --- |
| `search_codebase` | Find behavior, configuration, and owning symbols using semantic, lexical, and exact evidence. |
| `read_file` | Read bounded UTF-8 text by path, including files outside the search index. Workspace, ignore, symlink and size restrictions still apply. Annotated and symbol reads require a current Publication. |
| `file_outline` | Inspect indexed symbols and spans in a file. |
| `architecture_overview` | Explore repository areas, boundaries, and hotspots. |
| `call_graph` | Inspect supported callers and callees for a concrete symbol. |
| `trace_path` | Find one bounded relationship path between published symbols. |
| `find_references` | Locate exact textual occurrences of a canonical symbol independently of ranking. |
| `detect_changes` | Map a Git diff to changed symbols, bounded caller evidence, and optional `includeIndirectTests` caller test candidates. |
| `continue_search` | Reveal another page of a frozen search ranking. |
| `list_codebases` | List known repositories and index readiness. |
| `run_script` | Run bounded JavaScript and return selected results from computation or nested tool calls. |
| `manage_index` | Inspect and manage index generations and supervised operations. |

Give tools absolute paths. Follow `recommendedNextAction` from a search response and preserve the supplied `codebaseRoot` when opening exact symbols. For a direct exact-symbol `read_file` request, use `open_symbol` with `contractVersion: 2` and the published `symbolId`. Search results may point to a matched span inside a larger symbol.

In grouped search, `limit` bounds the frozen result set and `disclosureLimit` bounds the first page. Continue with the returned handle and exact next offset. A completed continuation covers that frozen set. It can still omit results beyond the limit.

### Checkout identity and revision pins

Navigation results report `revision.publicationId`, `revision.indexed` and `revision.current`. The indexed observation belongs to the publication that served the result. The current observation comes from the checkout on the MCP server. Each observation contains the full Git commit ID and a dirty flag covering staged, unstaged and non-ignored untracked changes. A null observation means the evidence was unavailable or unstable. An unborn branch has a null commit. Search lists files reread from the working tree in `freshness.overlaidPaths`.

MCP clients can also read `_meta["satori/revision"]`. For `read_file`, use this metadata so raw source stays byte-for-byte intact.

For a remote checkout, run the stdio server on the machine that owns the checkout. For example, configure an MCP client to launch the following command with your SSH host, absolute repository path and remote Node executable.

```sh
ssh -T arm 'cd /home/hamza/repo/project && exec node "$HOME/.satori/bin/satori-mcp.js"'
```

Use the remote absolute path in tool calls. Get the intended full commit ID from the release or checkout you are verifying. Pass it as `revision` to search and subsequent navigation calls. For example, in CodeMode with `path` and `commit` set to those values, call `await tools.search_codebase({path, query: "request routing", revision: commit})`. Search recommendations carry the pin, and `continue_search` inherits it from the cursor.

A pin requires a clean publication and clean checkout at the same full commit ID. A mismatch returns `REVISION_MISMATCH`. Missing evidence returns `REVISION_UNVERIFIED`. Older indexes need a reindex to capture Git identity. After you commit content that is already indexed, run a sync on the clean checkout. It keeps the publication and updates its commit. Pinning never fetches or switches branches. For a second revision, point the server at a separate clean Git worktree.

### CodeMode

Send `run_script` a `code` string containing a JavaScript function body. Use `return` for a value and `text()` to emit text. Scripts can call all ten Satori read and discovery tools and `tools.manage_index({ action: "status", path })` under the originating session's workspace policy. Use a direct `manage_index` call for index mutations. Nested calls return structured content, decoded Satori JSON, or plain text. Tool errors reject the promise and can be caught inside the script. Set `SATORI_CODEMODE=0` in the Satori server environment to disable CodeMode.

Managed launchers default search, continuation, outline, graph, references, change impact, trace, architecture and exact symbol reads to compact text. Explicit `format` wins. Set `SATORI_SEARCH_DEFAULT_FORMAT=json` in the launcher environment for structured defaults. Raw servers and `run_script` default those calls to JSON. Plain reads keep their source format and batches default to text. Inside scripts, use `format:"json"` for a parsed read batch.

- Search for `{query:'"entry"',literalOutput:"count"}` or use `"files"` for unique paths. Counts are case-sensitive substring occurrences in inspected published paths. Check literal coverage for partial scans or omitted files. Use `rg` for regex or complete live workspace enumeration.
- Use `architecture_overview({glob:"src/**/*.ts",scope:"all",limit:50})` for a bounded publication inventory, including non-runtime paths. This snapshot can omit new or unindexed files. Globs are repo-relative and support `*`, `**` and `?`. Check `truncated` and narrow the subtree when needed.
- Search text shows attached verified calls, off-page locations, test references and partial coverage. Page numbers refer only to the current response. Use `continue_search({cursor,format:"json"})` to retrieve structured evidence.
- Use `read_file({path:"src/a.ts:12-25"})` for a span. A real filename takes precedence. Batch bodies with `read_file({targets:[{path:"src/a.ts",symbols:["foo","bar"]}]})`. An exact symbol still needs navigation evidence. Partial JSON results keep successful slices and report failed lookups in the same target’s `symbolErrors` array when space permits.
- With one workspace, omit the repository directory or use a contained relative directory for navigation. Use `{file,symbolLabel}` for unique names in `symbolRef` on graph and reference calls or in `sourceSymbolRef` and `targetSymbolRef` on traces. Use IDs to disambiguate. Index mutations still require an explicit root.

Inside `run_script`, searches default to parsed JSON even on a text-default launcher. Use `read_file({targets, format:"json"})` for parsed batches or omit the format for compact text. To identify callers, match `edges[].dstSymbolId` to the target and look up each `srcSymbolId` in `nodes`. An empty page alone cannot establish absence of callers.

Compact is the default. It exposes eight direct tools (`search_codebase`, `read_file`, `file_outline`, `find_references`, `continue_search`, `call_graph`, `manage_index`, and `run_script`). It omits field descriptions from the advertised input schemas while preserving validation. Invoke `architecture_overview`, `detect_changes`, `list_codebases`, and `trace_path` inside `run_script` using the signatures in its description. For example, send `{"code":"return await tools.list_codebases({});"}`.

For clients that call those four tools directly or need detailed field descriptions, set `SATORI_TOOL_PROFILE=full` and reconnect. Unset the variable or set it to `compact` to restore the default. With `SATORI_CODEMODE=0`, all eleven base tools are available directly regardless of profile.

For a persistent client setting, add an `env` object to the existing `satori` server entry in Claude Code's `~/.claude.json` or VS Code's `~/.config/Code/User/mcp.json`, keeping its existing command and arguments:

```json
"env": { "SATORI_TOOL_PROFILE": "full" }
```

Codex uses `[mcp_servers.satori.env]` with `SATORI_TOOL_PROFILE = "full"`; OpenCode uses `environment` on `mcp.satori`. Reconnect the client. For the terminal CLI, set the environment on the command itself:

```bash
SATORI_TOOL_PROFILE=full satori tools list --format text
satori tool call run_script --args-json '{"code":"return await tools.list_codebases({});"}'
```

The terminal inherits its own environment, independently of client-specific settings. `satori doctor` estimates client settings using the doctor's inherited environment and reports the terminal selection separately; it does not validate downstream configuration or launch a server. `install --profile` controls index coverage only; `~/.satori/.env` does not load the tool profile. Remove a client or terminal `SATORI_CODEMODE=0` setting to use `run_script`.

To give scripts access to additional tools, point `SATORI_CODEMODE_MCP_CONFIG` at an absolute path to an operator-controlled JSON file:

```json
{
  "mcpServers": {
    "catalog": {
      "command": "/opt/catalog/bin/mcp-server",
      "args": ["--stdio"],
      "allowedTools": ["lookup"]
    }
  }
}
```

A script can call `await tools["catalog__lookup"]({ id: "example" })`. `ALL_TOOLS` lists available names. Satori starts an allowed server over stdio on its first use in a script, using the configuration file's directory as the working directory and the MCP SDK's minimal child environment. Satori closes its downstream connections when the script ends. Each script has a 30-second execution deadline, 32 nested calls with up to four active at once, and up to 16 KiB of returned text.


## Language support

Search and bounded reads work across indexed source and text. Structural navigation depends on the file’s language and the evidence in the current Publication.

| Coverage | Examples |
| --- | --- |
| Symbols and supported call navigation | TypeScript, JavaScript, Python, Go, Java, C#, C++, Rust, Scala, Kotlin, PHP. |
| Symbols and file outlines | Swift, Ruby, Dart, Elixir, Haskell, Lua, PowerShell, and other languages covered by the definition extractors. |
| Search and bounded reads | Vue, Svelte, HTML, CSS, SQL, XML, and other indexed text outside the structural analyzers. |

C files route through a supported subset of the C++ analyzer. Language support is specific to constructions and parser coverage. Call evidence can be partial or unavailable for dynamic dispatch, ambiguous matches, and parse-error regions. Use `manage_index` capabilities for effective coverage and the [language architecture](architecture/LANGUAGE_INTELLIGENCE.md) for supported proof boundaries.

Some symbol analyzers use a separately downloaded language pack. If installation warns that the pack could not be fetched, affected languages remain searchable. Rerun `install` to retry the pack.

## Troubleshooting

| Symptom | Check or action |
| --- | --- |
| The client cannot see Satori | Run `doctor --verbose`, confirm the intended client config, and restart the client. Use an explicit `--client` if auto-detection missed it. |
| Install reports an unmanaged `satori` entry | Review the existing entry and rename or remove it before reinstalling if you intend to replace it. |
| The tool reports `not_ready` | Check the operation and retry guidance in the response. Wait for the active job while using native reads. |
| The tool reports pending changes | Verify source directly. Sync when you need updated search or graph evidence. |
| The tool reports `requires_reindex` | Identify the incompatible or missing index state. Let an eligible automatic rebuild finish or use an explicit reindex once the cause and scope are known. |
| The runtime reports incompatible live owners | Stop or reconnect older clients before retrying an index mutation with the intended runtime. |
| Voyage rejects a reranker or model | Verify the key and model name. Failed validation leaves the previous selection in place. |

For a checkout build, see [local MCP development](LOCAL_DEV_MCP.md). For contributing and release qualification, see the [documentation index](README.md).
