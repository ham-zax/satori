# Batch 5D.2.1 — Language ownership consolidation

Implementation brief · 14 December 2026 · One implementing agent · Proposed

**Goal.** Reduce the language rules Hamza must maintain while improving the targets an agent can find. Decide whether CBM can replace Satori's Python call resolver, whether the installed TypeScript compiler can improve JavaScript, and how to expose JSX component usage accurately. A justified decision to keep an existing provider is a successful outcome.

**Architecture.** Keep one authoritative provider per language. Keep OXC structural ownership for TS/JS, Tree-sitter structural ownership for Python and compiler authority for TypeScript. Change call resolution only where the replacement demonstrably wins. Satori owns symbol identity, project boundaries, admission, publication, freshness, test evidence and user-facing contracts. Prefer upstream code that the existing sync can refresh unchanged.

**Tech stack.** Existing Node, pnpm, OXC, TypeScript native API, Tree-sitter, CBM C/WASM, Emscripten and MCP. No additional runtime, package, model, daemon or user download from CBM. No Python interpreter requirement for indexing.

**Baseline and authority.** Planning snapshot Satori `a65a8d4f`, upstream CBM `6e4a1b2635c35af2c0cf4ec674bd6ba97d0f46f7` in `../codebase-memory-mcp`. Read [5D](batch-5-cbm-2026-12-14.md), the [5D.2 handoff](batch-5d2-semantic-accuracy-2026-12-14.md), [architecture](../architecture/LANGUAGE_INTELLIGENCE.md) and applicable AGENTS.md. Use the actual accepted 5D.2 state for before and after. Record revisions and relevant uncommitted deltas. Do not reset either checkout.

**Compatibility boundary.** Preserve public tool inputs, symbol identities, supported calls, TESTS and import evidence, provenance, uncertainty, deterministic ordering, workspace boundaries, publication validation and offline installation. Keep default TypeScript project semantics. Exclude Scala redesign, full data flow, ranking, new UI, scheduler changes and the rest of [5D.3](batch-5d3-cbm-roadmap-2026-12-14.md). No new public relationship kind or breaking schema under this plan.

**TDD route.** Auto, strict for implementation. Reproduce the missing fact or threatened guarantee in a focused failing check, change the responsible owner, then retain the smallest regression test. Preserve existing fixtures, labels and negative assertions. Compare the unchanged baseline and candidate on identical content. No tuning on held-out cases.

**Verification.** A resolver must return the correct declaration at the correct source site and survive admission, real indexing, incremental sync and cold reopen. A compiler result or an upstream graph alone is insufficient. Compare maintenance, package size and runtime cost alongside accuracy. Stop a losing candidate early.

## Order, effort and coordination

| Order | Decision | Estimated engineering effort | Stop early when |
|---|---|---:|---|
| 0 | Reuse current evidence and establish baseline | Included below | A prior run matches the actual inputs and answers the same question |
| A | Can upstream own Python resolution? | 1–2 days assessment, 3–5 more for a qualified migration | An essential proof cannot cross the bridge or a second handwritten resolver would remain |
| B | Can the existing compiler improve JavaScript? | 1–2 days assessment, 2–4 more if integrated | Gains require widening TS authority or routinely building unrelated projects |
| C | Close the TSX/JSX component evidence gap | 1–2 days for a bounded case | The only available representation would assert an unjustified runtime call |
| D | Retire superseded behavior and verify | Included per adopted slice | No replacement qualified, so there is nothing to retire |

These are estimates for one engineer with working prerequisites, not agent runtimes. Reassess after the first disproof. The minimum useful outcome is a Python ownership decision and one verified improvement where supported. Do not spend the migration budget automatically.

**While 5D.2 is running**, perform read-only inspection and prepare disposable evaluation inputs. Check ownership before edits. Avoid overlapping changes to sync, the semantic bridge, admission, shared fixtures, metadata, manifests or generated assets. Do not compete for the heavy workload slot. If blocked on those files, inspect the independent JSX and JS paths. Refresh baseline evidence for changed inputs once the shared work settles. No branch operations, delegation, commits or edits to the active installation.

## 0. Establish the comparable baseline

1. Check both Git states, the installed TypeScript version, semantic manifest and language descriptors. Distinguish upstream HEAD, the vendored semantic base plus ledger and any installed CBM binary. The old T2 report used TypeScript 6.0.3. The planning checkout pins 7.1.0-beta. Never transfer old accuracy figures to this build.
2. Trace one case per language through [analysis routing](../../packages/core/src/language-analysis/service.ts), [strategy selection](../../packages/core/src/relationships/resolution-strategy-registry.ts), [assembly](../../packages/core/src/relationships/builder.ts) and [admission](../../packages/core/src/relationships/admission.ts). Record the first missing or incorrect fact. Distinguish an absent symbol, missing occurrence, rejected claim and omitted MCP result.
3. Reuse the [qualification lab](../../evals/semantic-relationship-qualification/README.md). The common corpus has 12 cases. The Python overlay adds 13 and the TS overlay adds nine. They are regression evidence, not fresh generalization data. Preserve each overlay's identity during scoring. The Python qualification script calls the local resolver directly. It cannot measure CBM merely by switching a descriptor. Confirm the actual provider ID and execution path for each arm.
4. Use the following baseline recipe from the repository root. It concatenates unchanged inputs for adapters that require one corpus, then scores against the original corpus and overlay. Keep temporary data outside both checkouts. If an adapter fails, report the reason and fix only a demonstrated harness issue without changing truth.

```bash
set -euo pipefail
git status --short
git rev-parse HEAD
git -C ../codebase-memory-mcp rev-parse HEAD
git -C ../codebase-memory-mcp status --short
work=$(mktemp -d)
lab=evals/semantic-relationship-qualification
for lang in python typescript; do
  node - "$lab" "$lang" "$work" <<'NODE'
const fs = require('node:fs')
const [dir, lang, out] = process.argv.slice(2)
const read = name => JSON.parse(fs.readFileSync(dir + '/' + name + '.json', 'utf8'))
const common = read('corpus')
const overlay = read(lang + '-held-out')
const cases = [...common.cases, ...overlay.cases]
if (new Set(cases.map(c => c.id)).size !== cases.length) throw Error('duplicate case')
fs.writeFileSync(out + '/' + lang + '.json', JSON.stringify({...common, cases}))
NODE
  adapter=scripts/python-semantic-qualification.mts
  if [ "$lang" = typescript ]; then adapter=scripts/typescript-semantic-qualification.mjs; fi
  node --import tsx "$adapter" --corpus "$work/$lang.json" --out "$work/$lang-report.json" > "$work/$lang.stdout"
  node scripts/jev-retrieval-lab.mjs --mode relationship --deterministic-only \
    --report "$work/$lang-report.json" --corpus "$lab/corpus.json" \
    --overlay "$lab/$lang-held-out.json" --out "$work/$lang-score.json"
done
```

Check returned case IDs and unsupported rows before reading totals. The [TS production fixtures](../../scripts/typescript-production-qualification-support.mts) handle project boundary, alias configuration and incremental cases. Reuse [the comparison script](../../scripts/semantic-relationship-comparison.mjs) for qualified reports with the same case sets. Add one independently labelled realistic example per candidate before looking at its outputs. Do not create another benchmark framework.

## A. Python — decide before porting

**Question.** Can we remove local Python inference while keeping correct call targets, abstentions and incremental behavior? Upstream's [Python resolver](https://github.com/DeusData/codebase-memory-mcp/blob/6e4a1b2635c35af2c0cf4ec674bd6ba97d0f46f7/internal/cbm/lsp/py_lsp.c) and [Satori's resolver](../../packages/core/src/relationships/python-resolution.ts) independently implement imports, origin tracking and C3 inheritance. Source length alone cannot decide accuracy or maintenance.

### A1. Check whether the upstream code is actually reusable

- [ ] Inspect the upstream Python entry point, shared member walker, import indexes, builtins, grammar, memory lifetime and cross-file setup. Map each dependency to the [build inputs](../../scripts/semantic-engine-build-config.mjs), [C bridge](../../third_party/cbm-semantic/satori_semantic.c), [WASM analyzer](../../packages/core/src/semantic/wasm/wasm-analyzer.ts) and [CBM contribution](../../packages/core/src/relationships/contributions/cbm.ts). Identify which facts rely on CBM's host pipeline.
- [ ] Test a tiny two-module import, a same-name decoy and an ambiguous receiver first. An existing local CBM binary can screen feasibility. Identify its exact version. A positive result must be reproduced in the actual proposed Satori bridge before promotion. If the binary and source differ, resolve the discrepancy against the target pin.
- [ ] Require source path and span, unambiguous target identity, evidence authority and dependency information sufficient to invalidate stale answers. Do not translate a confidence score into semantic proof. If required facts need a parallel resolver, stop the port, keep Python local and identify the smallest useful upstream test or fact.

### A2. Compare without changing production routing

- [ ] Reuse [Python fixtures](../../scripts/python-semantic-qualification.mts) and the provider-neutral report format. Use an evaluation-only adapter for the candidate. Feed the same source files, root, symbol registry and case identities to both. Record raw upstream output, mapped claim and admitted edge separately. Validate call-site bytes, caller, target file and declaration span. Include non-ASCII and duplicate names.
- [ ] Cover relative imports, package re-exports, TYPE_CHECKING, conditional imports, global and local rebinding, forward annotations, aliases, inheritance diamonds and inconsistent C3 order. Include callbacks, keyword and positional propagation, overloads, decorators, protocols, inherited constructors, custom __new__ and metaclasses. Reuse [existing tests](../../packages/core/src/relationships/python-resolution.test.ts) rather than duplicating every case.
- [ ] For each changed verdict report correct target, wrong target, missing target, justified uncertainty or unsupported. Count lost positives and new false claims individually. Preserve a deliberate abstention when runtime dispatch cannot be established. Compare TESTS edges and import relationships separately from CALLS. Use independent source labels, not whichever provider returned more edges.

### A3. Adopt only if it removes work

Proceed only if all required exact cases are preserved, no new forbidden or falsely proven target appears, real examples remain correct, and a meaningful body of Satori-maintained inference can go away. Report the recurring rules removed, upstream files added, local patches required and measured costs. If results are tied and the maintenance saving is unclear, retain the current resolver.

- [ ] Extend the existing [sync](../../scripts/sync-cbm.mjs) with the minimum reproducible source closure. It currently maps existing vendored files. Prove clean initial import and a subsequent upstream delta, including a required helper. Keep local shims out of the upstream source. Do not introduce a second updater or per-revision patches.
- [ ] Use the existing [descriptor registry](../../packages/core/src/semantic/descriptor.ts) and [strategy registry](../../packages/core/src/relationships/resolution-strategy-registry.ts). A registered descriptor takes precedence over the built-in Python strategy. Do not activate it during a shadow comparison. At cutover leave one authoritative writer, with matching provider identity, artifact hashes and dependency invalidation.
- [ ] Retire the superseded [Python contribution](../../packages/core/src/relationships/contributions/python.ts) and only the inference code it replaces. The [syntactic contribution](../../packages/core/src/relationships/contributions/syntactic.ts) and builder import shared helpers from python-resolution.ts. Preserve those consumers, Python module resolution and test derivation. Keep Tree-sitter for structural facts. Remove unused flow extraction only after tracing all consumers.
- [ ] Exercise the publication path with an import target edited, renamed and deleted. Compare incremental results to a clean rebuild and reopen. Check an unaffected JS and Scala caller and the other seven CBM semantic languages if the common WASM changes. A broken resolver must not fall through to guessed targets.

## B. JavaScript — reuse one semantic owner

**Question.** Would the already installed TS compiler correctly resolve JS calls that Satori's syntactic strategy misses? Compare the current baseline to one challenger at a time. Keep OXC for symbol and source structure.

1. **Baseline.** Trace one ES module import, CommonJS require, JSDoc-typed receiver, factory return, optional chain, re-export and duplicate method name. Check .js, .jsx, .mjs and .cjs routing. Include an unknown dynamic property and a test calling an imported function. Build a mixed TS/JS project and a JS-only project. Keep a JS file explicitly excluded by the project as a negative control.
2. **Compiler first.** Inspect [compiler defaults and call collection](../../packages/core/src/semantic/typescript-compiler-provider.ts), [project sessions](../../packages/core/src/semantic/typescript-program-session.ts), [TS resolution](../../packages/core/src/relationships/typescript-resolution.ts) and [provider identity](../../packages/core/src/semantic/typescript-provider-identity.ts). The default options include allowJs false and some types assume TypeScript. Check file discovery, configured versus inferred projects, jsconfig, declaration origins, path mappings, workspace boundaries, cache identity and stale dependents. A global allowJs flip would change unrelated TS programs. Start with an explicitly JS-enabled project.
3. **Admit exact claims only.** Bind compiler sites and targets to the existing OXC spans. Retain JS provenance. Never label a plain JS result as TS or use an inferred type alone to prove an open-world target. Preserve documented behavior outside the selected project boundary. No dual engines on a single occurrence or silent fallback after a proof failure.
4. **Alternative only if needed.** If compiler integration widens project authority, incurs disproportionate work or requires recreating module resolution, screen [CBM's JS/TS resolver](https://github.com/DeusData/codebase-memory-mcp/blob/6e4a1b2635c35af2c0cf4ec674bd6ba97d0f46f7/internal/cbm/lsp/ts_lsp.c) on the same cases. Require the same evidence and repeatable import checks as Python. If both approaches fail, retain syntactic JS and report the precise blocker.
5. **Decision.** Require a real corrected call, no new false proof or lost supported test relationship, identical existing TS outcomes and no additional runtime package. Compare cold indexing, one-file sync, peak memory and affected file counts on the same project. If a candidate wins, retire displaced JS-only logic while preserving Scala. Avoid permanent provider selection flags.

## C. TypeScript and JSX — preserve compiler semantics

**Reproduction.** The planning probe produced two OXC symbols and zero ordinary call sites for the JSX form below. Replacing the expression with Card() produced one site. That establishes an extraction difference only. JSX creates an element, and a framework may render it later. Treating it as an ordinary immediate invocation would be misleading.

```tsx
function Card() { return null }
export function View() { return <Card /> }
```

- [ ] Reproduce both forms in [OXC tests](../../packages/core/src/language-analysis/oxc-adapter.test.ts) and inspect the actual MCP search, reference and graph responses. Check whether existing references already serve the investigation. Preserve the distinction between textual mention, component use and proven execution.
- [ ] Inspect [OXC](../../packages/core/src/language-analysis/oxc-adapter.ts) and the compiler occurrence collector, which currently considers CallExpression and NewExpression. Reuse upstream JSX cases as test inputs. Resolve the component through the existing compiler binding and a canonical declaration. Prefer an existing evidence surface. Avoid a second TS resolver or name-only edges.
- [ ] Test local and aliased imports, namespace components, a shadowed name, lowercase intrinsic tags, paired tags, fragments, an unresolved component and ordinary Card(). Count an opening and closing pair once. Verify no fabricated CALLS, no guessed target and unchanged normal TS/TSX behavior. Verify JS/JSX only where B established an authoritative binding.
- [ ] Stop if the existing contract cannot represent this accurately. Return one minimal proposed representation and its cost for approval. Do not change MCP semantics to satisfy a comparison. Keep OXC and the official TS compiler regardless of the JSX result.

## D. Verification, retirement and handoff

Run relevant checks from the repository root, one heavy workload at a time. Use focused Node flags because the Core suite wrapper discovers the whole suite. Adapt paths only when an approved replacement actually moves tests. Preserve independent behavior assertions through retirement.

```bash
(cd packages/core && node --import tsx --import ./src/test-state-root.ts --test --test-concurrency=1 \
  src/language-analysis/python-structural-analysis.test.ts \
  src/relationships/python-resolution.test.ts src/relationships/contributions/python.test.ts \
  src/relationships/contributions/syntactic.test.ts src/relationships/resolution-strategy-registry.test.ts)
(cd packages/core && node --import tsx --import ./src/test-state-root.ts --test --test-concurrency=1 \
  src/language-analysis/oxc-adapter.test.ts src/relationships/typescript-resolution.test.ts \
  src/semantic/typescript-compiler-provider.test.ts src/semantic/typescript-compiler-provider-adversarial.test.ts \
  src/semantic/typescript-configured-project.test.ts src/semantic/typescript-fs-boundary.test.ts)
```

For changed upstream inputs run `node --test scripts/sync-cbm.test.mjs`, then the [5D maintainer workflow](batch-5-cbm-2026-12-14.md#maintainer-workflow) in disposable state. Check report, held revisions and exit status independently. Never apply a partial candidate automatically. Prove the second sync produces no duplicate import. Run `pnpm cbm:verify` for changed assets, rebuild Core and run `pnpm run check` for integrated changes. Report unrelated failures honestly.

**Public acceptance.** Use disposable homes and packed packages with the managed offline runtime. Index the same files on each arm. Locate exact owner IDs via file_outline, then inspect call_graph in both directions, trace_path and detect_changes for a tracked edit. Check find_references for JSX without treating text results as semantic proof. Exercise freshness, dirty targets, cancellation, reindex and reopen. Assert source sites, target identity, TESTS provenance, stable ordering, bounded output and no unrelated workspace reads. Check that no upstream checkout or network is required on the user machine.

**Cost and reversibility.** Compare packed and installed bytes, index size, cold and incremental work, peak process-tree PSS and time to correct evidence. For performance claims use at least three matched runs with command, input, load and median. Do not interpret source line counts as measured savings. Keep a record of the last accepted source and artifact pins. On failure remove only the candidate's changes, regenerate matching assets if needed and verify the baseline. Preserve active installations, indexes and concurrent edits. Use existing invalidation when provider identity changes. Never keep both resolvers live as a rollback mechanism.

**Return to Hamza.** Give a keep, replace or defer decision independently for Python, JavaScript and JSX. Include one before/after example per changed behavior, exact gains and losses, unsupported cases, cost, files retired, remaining local rules, what future CBM syncs will refresh and any specific blocker. Separate observed outputs from estimates. Remove disposable state after recording results. Check `git diff --check`, `git diff --stat` and `git status --short`. Leave changes uncommitted unless explicitly asked. Stop before 5D.3.
