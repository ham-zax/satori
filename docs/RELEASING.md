# Releasing Satori

Satori is published as three packages:

- `@satori-code/core`
- `@satori-code/mcp`
- `@satori-code/cli`

They have independent versions but form one exact release closure:

```text
CLI -> exact MCP version
CLI -> exact Core version
MCP -> the same exact Core version
```

`satori upgrade` reads the latest CLI manifest as the release authority. It
does not independently select the latest MCP or Core package. A runtime release
therefore becomes visible to users only when the latest CLI points to that
exact compatible closure.

## What to Publish

| Changed package | Required publication order |
|---|---|
| CLI only | CLI |
| MCP, with the same Core | MCP, then CLI |
| Core | Core, then a new MCP bound to it, then CLI |
| MCP and Core | Core, then MCP, then CLI |
| All three | Core, then MCP, then CLI |

Even when CLI implementation code did not change, publish a new CLI version
when it must expose a new MCP/Core closure. When Core changes, MCP also needs a
new publication because MCP's packed manifest owns an exact Core dependency.

Publishing MCP or Core alone is safe, but existing users will not receive that
package through `satori upgrade` until a compatible CLI release points to it.
This prevents partially published releases from being assembled into an
untested runtime.

## Manifest Contract

The workspace source manifests use `workspace:*` for first-party dependencies.
`pnpm pack` must rewrite those entries to exact stable versions in the
published manifests.

Before publishing, the packed-release smoke verifies:

- packed CLI version matches the source CLI version;
- packed MCP version matches the source MCP version;
- packed Core version matches the source Core version;
- CLI depends on those exact MCP and Core versions;
- MCP depends on that exact Core version;
- the packed Core package metadata is resolvable; and
- MCP resolves Core from inside the installed release closure.

Do not replace these exact dependencies with ranges. The upgrade command rejects
incomplete, mismatched, out-of-root, or downgrade-producing closures.

## Native verification for Core 0.19.3

On 2026-12-18 the release candidate passed on Linux x64 under WSL and on
native AArch64 hardware via ARM WebHarness (OCI, job 301, Node 24.19.0,
hardware SHA2 available). Each packaged local-query binary matched 20
independent SHA-256 cases. Native semantic results and diagnostics matched
WASM for Go, Java, C#, C++, Rust, Kotlin and PHP. The fixtures also checked
known targets independently, including four explicit Java imports.

The runs used packages assembled before the version bump. Compare the SHA-256
digests of the extracted binaries when repacking. Repeat the hardware checks
if the executable bytes change.

| Asset | SHA-256 |
|---|---|
| native-linux-x64/assets/local-query/query | f1a37a9d5ebbdfad16a179abed26a5d3281bf106eacf4f4f80e6e85d9120734f |
| native-linux-x64/assets/semantic-engine/semantic | 3218aefd3e2f1b5fbc3825f36594034e1e52ccc261dfd45e63fd87048ef7e1be |
| native-linux-arm64/assets/local-query/query | 034fbbdfda3c5f776aa8d88ffbcdff1208f62f0d1377b3cbea3d66c36020d396 |
| native-linux-arm64/assets/semantic-engine/semantic | c5c633e5aacee379f652100de487a64b1b128b2982324c3d0a5ef04ce9391bbe |
| Semantic WASM (uncompressed) | 3cfe6b442f7635b63894539ae111c2a6e7fb104ccd9659b292bf4cae5f659c90 |

## Native source checks

`pnpm run native-runtime:reproduce` rebuilds the local query and semantic engines
for both architectures and compares them byte for byte with the committed files.
It needs Rust 1.97.1 with both musl targets and Zig 0.14.1 (`ZIG=/path/to/zig`).
The Release workflow runs it before publishing. It does not cover the projection
addon or the MCP runtime transport. For those, `--verify` checks recorded digests.

`pnpm run semantic:races` runs the semantic engine under ThreadSanitizer. CI runs
it on every push. Extend its inputs when a CBM update adds shared state that is
filled during resolution.

## Release Procedure

### GitHub Actions with npm trusted publishing

From a clean `master` checkout, run `npm run release`. The command uses your
GitHub CLI login (`gh auth status`) to start the Release workflow and wait for
the result. Pushing a `v*` tag on the current `master` commit also triggers
that workflow. Pushing `master` alone does not publish.

The workflow fans qualification out across unprivileged jobs, each bound to the
exact requested commit with one frozen install: workspace tests (Core, MCP,
and CLI suites in parallel matrix jobs), script/lint/version/docs/manifest
checks, a rebuild of the native engines from source, and a pack-and-smoke job that packs each candidate package **once**,
runs both packed smokes against those same tarballs, and uploads them with a
`satori-tarballs.json` manifest binding file SHA-256 digests to the commit.
Those jobs may use the pnpm store cache; it never carries qualification
state. A single privileged publish job (the only job with `id-token: write`)
downloads that artifact, re-verifies the manifest commit and digests, the
packed graph against the registry, source authority, and the final
exact/`latest` closure, then publishes the same tarball bytes with provenance
and no package-manager cache. Local `pnpm run release:all` is unchanged: it
runs the full local qualification (which packs once and reuses those tarballs
for smokes, graph verification, and publishing). The publisher's
`--tarball-dir` mode is accepted only with trusted fan-out evidence (the
Release workflow's publish job plus the pack job's manifest digest supplied
through job outputs); local invocations fail closed and must use full local
qualification.

Each npm package must trust GitHub Actions for the repository
`ham-zax/satori` and workflow filename `release.yml`, with direct publishing
enabled. The npm CLI exchanges the publish job identity for a short-lived
credential when it publishes each package. No npm secret or interactive login
is needed on the runner. See [npm trusted publishers](https://docs.npmjs.com/trusted-publishers/).

### Local authentication

Running `pnpm run release:all` locally uses your npm account.
The publisher checks `npm whoami` and opens web login if the session has expired.
To authenticate ahead of time, run

```bash
pnpm run release:login
npm whoami --registry=https://registry.npmjs.org/
```

`release:login` runs npm's web-login flow. The `whoami` command must return the
npm account that has publish access to the `@satori-code` packages. Do not continue
with publication if it returns `E401`, an unexpected identity, or an account
without package write access. npm can surface a scoped-package write-permission
failure as `E404 Not Found` on the publish `PUT`, so verify identity before
interpreting a publish-time 404 as a missing package.

The repository release commands are:

```text
versions:check
    fast, offline literal current-version reference validation

release:check
    runs the complete release qualification suite, then verifies the packed
    graph against the production registry

release:bump
    previews or applies an idempotent coordinated bump plan

release:all
    qualifies once, publishes the retained verified tarballs in
    Core -> MCP -> CLI order, and verifies the production latest closure

release:verify
    verifies the exact local versions, latest tags, and published dependency
    closure on the production registry
```

### `pnpm run versions:check`

Scans the fixed list of package manifests plus generated references and fails
when a literal `@satori-code/<package>@x.y.z` reference does not match the local
manifest version. This is the fast literal-reference gate; it is part of
`pnpm run check`.

### `pnpm run release:check`

Requires a clean working tree, then runs `pnpm check`, the full Core, MCP, CLI,
and release-script tests, the MCP request-contract, documentation, and manifest
checks, a clean root build, and both packed release smokes. It refuses the
candidate if any command or the subsequent packed graph verification dirties
the working tree.

After qualification, it packs Core, MCP and CLI into a temporary directory,
verifies the packed release graph is exact, queries the production registry
for every published stable version, and compares normalized packed file trees
when the exact local version is already published.

A release graph is valid when every package is either:

- `unpublished` — the version does not exist on npm and needs publication; or
- `published-identical` — the version exists and the local packed artifact is
  byte-for-byte equivalent after normalized extraction, so it must be skipped.

Any `stale-version` (same version already published with a different artifact),
`invalid-graph` (packed dependencies do not match local versions),
`non-monotonic-version` (an unpublished local version is not greater than the
registry's highest stable version), or `superseded-version` (an identical local
artifact is older than the registry maximum) makes the release invalid, and
`release:check` exits nonzero.

The packed artifact, not Git tags or source timestamps, is the release truth:

- compiled JavaScript and declarations;
- package metadata;
- generated files;
- executable permissions;
- packaged assets;
- `workspace:*` dependencies rewritten by `pnpm pack`;
- transitive release-graph changes such as a stale Core pin in a packed MCP
  manifest.

If npm metadata cannot be verified (network failure, malformed output,
authentication error, registry outage), the check fails closed. A registry 404
for the exact version is the only response treated as "unpublished".

Example shape of a valid release candidate:

```text
Satori release graph

Package                         Local            Registry state   Action
@satori-code/core           <core-version>   unpublished      publish
@satori-code/mcp            <mcp-version>    unpublished      publish
@satori-code/cli            <cli-version>    unpublished      publish

Packed release graph
@satori-code/mcp dependency -> @satori-code/core@<core-version>
@satori-code/cli managed runtime -> @satori-code/mcp@<mcp-version>
@satori-code/cli managed runtime -> @satori-code/core@<core-version>

Release graph valid.
```

### `pnpm release:bump`

Plans coordinated version changes for one target and its reverse dependency
closure:

```text
Core changes
    -> Core must receive an unpublished version
    -> MCP must receive an unpublished version because it pins Core
    -> CLI must receive an unpublished version because its managed-runtime target records Core and MCP

MCP changes
    -> MCP must receive an unpublished version
    -> CLI must receive an unpublished version because its managed-runtime target records MCP

CLI-only changes
    -> only CLI must receive an unpublished version
```

"Receive an unpublished version" does not always mean increment again. A local
version that is already prepared, greater than the registry maximum, and high
enough to satisfy the requested major, minor, or patch intent remains unchanged
and absorbs additional coordinated changes. If a later explicit bump request is
stronger than the prepared version, the command advances it to the requested
minimum instead of making the result depend on bump-command order.

Usage:

```bash
pnpm release:bump -- core minor
pnpm release:bump -- core minor --apply
pnpm release:bump minor # shorthand for core minor; preview only
```

Preview mode performs no writes. Mutation requires `--apply`, which also
requires a clean working tree, runs `versions:check`, regenerates `server.json`
when MCP changes, and restores every file if generation or validation fails.

From a fully published state, the planner advances the requested package and
every reverse dependency whose exact dependency or managed-runtime target must change. From a
prepared-but-unpublished state, a version already high enough for the requested
intent remains unchanged and absorbs the coordinated changes. Always use the
planner output rather than copying version numbers from this document.

### `npm run release` or `pnpm release [major|minor|patch]`

The one-command release. The bump defaults to `minor`; pass `major` or `patch`
only when you need them. The command requires a clean working tree and a local
`master` that contains canonical `master`, so commit your implementation
changes first. It then:

1. builds the workspace, and stops if the build changes tracked files;
2. packs Core, MCP, and CLI and compares each one with its published version on
   npm (the `release:check` registry comparison);
3. stops without changes when every package matches its published version;
4. applies the coordinated bump (`release:bump`) to every package whose content
   changed since publication, with downstream pins following, and commits only
   the release manifests as `chore(release): bump ...`;
5. pushes `master` to the canonical repository, requests the GitHub Actions
   release for that commit, and watches the returned run. The job stops before
   publishing if `master` has moved.

```bash
npm run release           # default minor bump for changed packages
npm run release -- patch  # patch bump for changed packages
pnpm release major
```

An unpublished prepared version is reused. If the command loses contact with
GitHub, check the [Release runs](https://github.com/ham-zax/satori/actions/workflows/release.yml)
before retrying. Stopping the local watch leaves the remote job running.
After resolving a failed run, rerun the same command to compare npm again.

`pnpm release --allow-unpushed-head` and `pnpm run release:all` only publish
and never bump.

### `pnpm run release:all`

The coordinated publication path for all three packages. It runs:

1. the same complete qualification owned by `release:check`;
2. publication of only the retained, already-verified tarballs in Core -> MCP
   -> CLI order;
3. exact-version verification plus dependency or managed-runtime target verification after each package, before publishing the next;
4. final verification that all exact versions and all three `latest` tags form
   the expected local Core -> MCP -> CLI closure.

Preconditions: GitHub Actions trusted publishing or a local npm account with
publish access to the scoped packages, a
clean working tree, `master` branch, `HEAD` exactly equal to `master` fetched
directly from `https://github.com/ham-zax/satori.git` into the dedicated
`refs/remotes/satori-release/master` authority ref, and a valid monotonic
release graph. Source authority is fetched and checked both before
and after qualification, immediately before any registry write.
Already-published identical packages are skipped only after their `latest` tags
are verified before the first registry write. An intentional emergency release
from locally-ahead commits requires the explicit `--allow-unpushed-head`
override; canonical release master must still be an ancestor of `HEAD`, so
stale or diverged history is rejected.

`release:all` waits for the exact Core version to become visible before
publishing MCP. It checks that MCP pins the exact Core version before
publishing CLI. It then checks the CLI's exact `satoriManagedRuntime` targets.
The final check covers all selected exact versions, metadata, and `latest` tags.
Success output lists each selected package and version, including skipped packages.

npm does not publish multiple packages atomically. A failure can leave a partial
release. The publisher stops before publishing further dependent packages when
a package check fails. It never retries a publish command automatically.
Failure reports distinguish successful publish commands, checked exact versions
and metadata, packages skipped as already published, and packages not attempted.
A failed publish command leaves that package's registry state unknown.
A final-check failure includes package status and does not claim that `latest`
tags form a complete release. Check exact versions, metadata, and `latest` tags
before retrying. A later run skips versions that qualification finds identical.

The GitHub workflow uses the same publisher for dispatches and tags. It requires
the requested commit to equal canonical `master` and serializes release jobs.

Registry reads normalize and validate both npm 11 and npm 12 `npm view --json`
shapes. Final propagation checks retry transient network, not-found, and
temporarily stale registry state, while authentication failures and malformed
responses fail immediately.

All registry probes, tarball downloads, and publication commands are pinned to
`https://registry.npmjs.org/`; publication explicitly uses `--tag latest` and
`--access public`. Package `publishConfig` repeats those constraints as
defense-in-depth.

### Staged promotion (opt-in)

Direct-to-`latest` publication above remains the default. Where every package
has the separate dist-tag trusted-publishing permission, an explicitly opted-in
run can instead upload independent packages to a release-scoped staging tag in
parallel, verify the whole graph, and only then flip `latest`:

```bash
SATORI_RELEASE_PROMOTE_DIST_TAGS=1 SATORI_RELEASE_DIST_TAG_PERMISSION_CONFIRMED=1 pnpm run release:all
# equivalent flags:
node scripts/publish-release-graph.mjs --promote-dist-tags --dist-tag-permission-confirmed
```

Prerequisites, checked before any registry write:

- npm CLI **11.21+ within 11.x, or 12.2+ within 12.x** (required for OIDC
  dist-tag management; see the
  [npm trusted publishers documentation](https://docs.npmjs.com/trusted-publishers/#managing-dist-tags-with-trusted-publishing)).
- The trusted publisher for **every** package must have **Allow npm dist-tag**
  enabled on npmjs.com. This permission is separate from direct publishing,
  is disabled by default, and cannot be granted from this repository; the
  confirmation opt-in above asserts it has been enabled.

Behavior of an opted-in run: the staging tag is `staging-<first 12 chars of the
verified commit>`; graph-independent packages upload concurrently (dependents
start only after prerequisites are exact-visible with matching integrity,
pins, and npm-resolver visibility); existing exact versions and partial tag
state are reconciled without republishing (identical staged bytes or
qualification-proven identical content are reused; conflicting bytes, wrong
pins, foreign staging-tag values, and downgrades are refused). After the
entire graph verifies, `latest` flips in topological order with the CLI last,
each flip is confirmed by tag lookup (a lost `dist-tag add` response is
reconciled the same way), and the run's own staging tags are removed only
after the final verification succeeds. Failures leave staging tags in place
so a retry resumes without republishing. The Release workflow exposes the
same opt-in as dispatch inputs (`promote_dist_tags` and
`dist_tag_permission_confirmed`, both default false); tag-triggered runs
always use direct publishing.

### Package-specific publication

Publish only one package through the same qualification and graph publisher:

```bash
pnpm run release:core
pnpm run release:mcp
pnpm run release:cli
```

These commands retain the clean-tree, canonical-master, authentication, packed
graph, and full qualification checks. Only the selected package is published,
and only its exact version, `latest` tag, and dependency metadata are verified
at the end. Other packages are not published automatically.

For MCP, the exact local Core version must already be published. For CLI, the
exact local Core and MCP versions must already be published, and that MCP must
pin the same Core. Missing or incompatible prerequisites stop the command before
any publication. Prepare a coherent version graph with `release:bump` first;
publish prerequisites individually in Core -> MCP -> CLI order, or use
`release:all` for the coordinated release.

### `pnpm run release:verify`

Reads the local Core, MCP, and CLI versions and fails unless every exact version
exists on the production registry, every package's `latest` tag equals that
version, published MCP pins the exact local Core, and published CLI pins the
exact local Core and MCP.

## After Publishing: Launch Benchmark

Rerun the [launch benchmark](../evals/launch-benchmark/README.md) against the published release, so
the homepage and docs show numbers for the version people install:

```bash
npx -y @satori-code/cli@latest install --client pi
pnpm bench:launch
pnpm bench:launch:site
```

Review the diff, then commit `latest.json` with the two updated pages. Publish the result even when
it is less flattering than the last one.

## Rules for Manual Publication

- never manually publish MCP before its exact Core version exists on npm;
- never manually publish CLI before its exact MCP and Core versions exist on
  npm;
- an already-published same version with a different packed artifact is a
  release error and requires a new version;
- unpublished prepared versions may accumulate coordinated changes without
  another bump;
- `workspace:*` remains in source manifests and must appear as exact versions
  in the packed (published) manifests;
- do not publish at all when npm metadata cannot be verified.

The release smokes run inside both `release:check` and `release:all` before any
publication.

### Managed runtime size gate

The Linux packed CLI smoke test prunes unused runtime artifacts before measuring
the installed managed runtime. The gate uses a 960 MiB budget for that installed
closure. If it fails, inspect the packed dependency footprint and the required
host-native artifacts before changing the budget.

## User-Visible Upgrade Behavior

Users run:

```bash
satori upgrade
```

or, without a global CLI installation:

```bash
npx -y @satori-code/cli@latest upgrade
```

The CLI update occurs first. The exact MCP/Core candidate is then installed,
validated, and activated through the stable launcher. Client configuration,
indexes, hooks, and repository profiles are preserved. Running coding
agents must be restarted to use an activated runtime update.
