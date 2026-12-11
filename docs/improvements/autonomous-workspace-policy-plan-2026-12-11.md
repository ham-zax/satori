# Autonomous Workspace Policy & Cross-Repo Switching Plan (11 December 2026)

## Problem

When a direct MCP client (such as Codex) launches Satori from a repository working directory (e.g., `/home/hamza/repo/webharness`), `SATORI_SESSION_ROOTS_JSON` is unset and Satori binds `roots = [process.cwd()]`. Moving to a sibling repository (e.g., `/home/hamza/repo/gemini-autopilot`) fails with `ROOT_NOT_AUTHORIZED` before Satori checks index status or triggers demand auto-indexing.

Meanwhile, implicit local sessions previously used a per-request `createPublishedReadPolicy()` exception that allowed read-only access to already-published repositories outside `roots`, while still blocking index creation and automatic indexing. That created machine-dependent behavior where a warm sibling index succeeded while a cold sibling index failed.

## Design Decision

Keep workspace admission owned by `SessionWorkspacePolicy` (`packages/mcp/src/core/session-workspace-policy.ts`) with no native Rust broker or wire-protocol changes:

1. **Explicit sessions (`SATORI_SESSION_ROOTS_JSON`) remain immutable.** Launcher-defined roots are the sole authority for all tools and ignore user policy settings.
2. **Implicit local sessions (`allowImplicitBroadContainerRoot: true`) consult `<stateRoot>/workspace-policy.json`** behind a nanosecond `lstat` stat-signature witness (`dev`, `ino`, `size`, `mtimeNs`, `ctimeNs`) opened with `O_RDONLY | O_NOFOLLOW` (64 KiB cap):
   * **Absent file or `mode: "automatic"` (default):** Authorize non-broad launch `roots` plus descendant Git repositories (`.git` directory or worktree file) under `$HOME` (and under `/` only when launched from `/`), while continuing to reject `/`, `$HOME`, `stateRoot`, non-Git paths, and symlink escapes. Startup `indexWorkspaceRoots` stays bound to launch `roots`.
   * **`mode: "approved_only"` (literal):** Authorize **only** the canonicalized `approvedRoots` listed in the policy file. Launch `roots` are not implicitly grandfathered; an empty list denies all paths.
   * **Malformed, symlinked, or unreadable policy file:** Fail closed with `INVALID_WORKSPACE_ROOT`; never fall back to `automatic`.
3. **Retire `createPublishedReadPolicy` without widening destructive actions:**
   * Search, navigation, reads, `list_codebases`, automatic indexing (`requestAutomaticCreate` / `requestAutomaticReindex`), and `manage_index` (`status`, `create`, `reindex`, `sync`, `cancel`) all share `authorizePath` / `authorizeRoot`.
   * `manage_index(action="clear")` uses `authorizeDestructiveRoot`, which stays limited to the launch scope in `automatic` mode (no deletion authority over ambient sibling repos) and to literal `approvedRoots` in `approved_only` mode.
4. **Reauthorize `continue_search` cursors at disclosure time:**
   * Thread `ctx.workspacePolicy` from `continue_search.ts` → `handlers.ts` → `search-request-coordinator.ts` (`continueOwned`).
   * Re-authorize the original search scope before binding checks, publication admission, and the `lookup.lastPage` replay shortcut. Fall back to the canonical root for entries without a stored search scope. Evict the handle on denial.
5. **CLI control surface (`@satori-code/cli`):**
   * `satori policy [status | mode <automatic|approved_only> | approve <path...> | revoke <path...>]` writes `<stateRoot>/workspace-policy.json` atomically (`0o600`, temp file + rename).

## Threat-Model Boundary

`<stateRoot>/workspace-policy.json` is a user control surface for trusted local agents. Because an agent with unrestricted shell access under the same OS user can edit files under `~/.satori`, hard isolation against an untrusted shell agent remains the host's responsibility via `SATORI_SESSION_ROOTS_JSON` or OS sandboxing.

## Implementation Slices & Acceptance Criteria

1. **Contract & policy owner:** Add `SATORI_WORKSPACE_POLICY_VERSION` / `SATORI_WORKSPACE_POLICY_FILENAME` to `packages/core/src/runtime-contract.ts`, implement `user-workspace-policy-file.ts` and updated `session-workspace-policy.ts`.
2. **Runtime, `manage_index`, `list_codebases`, `continue_search`:** Remove `createPublishedReadPolicy` / `PUBLISHED_READ_TOOLS`, split `clear` onto `authorizeDestructiveRoot`, skip `ROOT_NOT_AUTHORIZED` quietly during startup `indexWorkspaceRoots`, and enforce `workspacePolicy` in `continueOwned`.
3. **CLI:** Implement `satori policy` subcommands with `--format json` and atomic writes.
4. **Acceptance proof:** On a single direct MCP session launched in repo A, a cold sibling Git repo B under `$HOME` auto-indexes and serves verified search results with zero prompts (`clear` on B denied), then switching to `approved_only` immediately denies fresh searches, open `continue_search` cursors, and same-offset page replays for B, while malformed policy files fail closed.
