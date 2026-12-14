# CBM Semantic Engine Synchronization & Maintenance Runbook

This document describes how to maintain, update, compile, and verify the WebAssembly semantic engine in Satori (`third_party/cbm-semantic` and `packages/core/assets/semantic-engine`).

---

## 1. Architecture & Invariants

The Satori Semantic Engine is a self-contained, native C/WASM semantic resolution module compiled using Emscripten.

### Key Invariants:
1. **ABI Stability**:
   - Fixed 64-byte POD structures for relationships (`SatoriSemanticResultV1`), definitions (`SatoriSemanticDefinitionV1`), and diagnostics (`SatoriSemanticDiagnosticV1`) with static assertions on sizeof/offsets.
   - String values across the WASM boundary are represented as `uint32_t` byte offsets into a contiguous UTF-8 string table.
2. **Resource Boundaries**:
   - Up to 64 concurrent session handles (`SATORI_MAX_HANDLES`).
   - Up to 20,000 source files per session (`SATORI_MAX_SOURCES`).
   - Up to 1,000 auxiliary files per session (`SATORI_MAX_AUXILIARIES`).
   - Up to 100 MiB aggregate source bytes and 10 MiB auxiliary bytes (110 MiB total input ceiling).
   - Strict linear memory ceilings (64 MiB initial, 2 GiB max memory growth).
3. **Reproducibility & Verification**:
   - `scripts/semantic-engine-build-config.mjs` defines the authoritative build units, include directories, flags, and exports.
   - `scripts/verify-semantic-engine-reproducibility.mjs` verifies SHA-256 digests of all sources, compiled artifacts, descriptors, and logical recipes without requiring Emscripten locally.

---

## 2. Toolchain Requirements

To rebuild the WASM artifacts, you must use the pinned Emscripten SDK version:
* **Emscripten Version**: `3.1.64`
* **C Standard**: `C11` (`-std=c11 -D_GNU_SOURCE`)

### Installing Pinned Emscripten:
```bash
git clone https://github.com/emscripten-core/emsdk.git /tmp/emsdk
cd /tmp/emsdk
./emsdk install 3.1.64
./emsdk activate 3.1.64
source ./emsdk_env.sh
```

---

## 3. Upstream Synchronization Steps

Local change (`java-v2`, `csharp-v2`, unreleased, not bumped again): a Java or C# file with
parse errors is no longer dropped. Definitions and calls outside ERROR regions (and parents of
MISSING nodes) publish, and the file reports one PARTIAL_SOURCE diagnostic, as for C++.

Local port: CBM `2ef6ba7101b9b0897cbd48c53254599b8bf43068` names directly nested
C/C++ macro-wrapped definitions after their single bare-name argument. The Satori
bridge and TypeScript structural extractor preserve qualified owners and reject
ambiguous wrappers. This port keeps the unreleased semantic revision `cpp-v3`.

Local port: CBM `d74579c9` resolves grouped PHP use declarations
(`use A\{C as D}`, per-clause `function`/`const`) under the group namespace.
The semantic revision is `php-v2`.

Local port: CBM `fa258d34` parses every semantic source as if its last line were
terminated (`satori_parse_source` in `satori_semantic.c`). A C# file ending in a
directive with no final newline no longer loses all call evidence. Revisions:
`go-v4`, `java-v2`, `csharp-v2`, `rust-v4`, `kotlin-v2`.

Local port: CBM `67ff40d5` resolves Kotlin calls on typed class properties
(primary-constructor `val`, body property, `this.prop`). The Kotlin driver in
`satori_semantic.c` walks each file on an own-file overlay registry chained to the
project registry. The upstream sole-definer hunk in `kotlin_resolve_function_name`
is not ported because Satori has no such name-guess fallback. Satori admits no
`lsp_kt_any` strategy, so those calls stay abstained. Revision: `kotlin-v2`
(unreleased, not bumped again).

Local port: CBM `ec4f0eaa` stops a type-qualified Rust call (`Opts::write`, `Self::f`,
`<T as Tr>::f`) from taking the free-function fallbacks (`lsp_cross_crate`,
`lsp_short_name_unique`). Satori admits `lsp_short_name_unique` as a direct call, so the
call bound to a same-named free function. Revision: `rust-v4` (unreleased, not bumped again).

Use the [maintainer sync workflow](../../docs/improvements/batch-5-cbm-2026-12-14.md#maintainer-workflow)
from the Satori checkout. The command prepares a disposable candidate and produces a reviewable
binary patch after qualification. Read the report even when a patch exists. A blocked
resolver stays on its existing implementation and will be retried on the next run.

Keep the original semantic base and [import ledger](imports.json) together. Changing the
base alone can skip a blocked change or replay an already accepted contribution. New compilation
units require a review of the bridge and its dependencies before joining the compiled source list.

---

## 4. Adding a New Language Grammar & Resolver

To add another CBM-backed language to the compiled semantic engine:

1. **Vendor Tree-sitter Grammar**:
   - Place the generated parser/scanner and that grammar snapshot's `tree_sitter/*.h` closure under `third_party/cbm-semantic/grammars/tree-sitter-<lang>/`; generated parsers must compile against their matching generated parser header.
2. **Vendor Language Resolver**:
   - Place language LSP / type-evaluator under `third_party/cbm-semantic/languages/<lang>/`.
3. **Update Satori Bridge (`satori_semantic.c`)**:
   - Register language parser and AST extractor in `satori_semantic_create()`.
4. **Declare in `semantic-languages.json`**:
   - Add language descriptor in `packages/core/assets/semantic-engine/semantic-languages.json` specifying extensions, auxiliary file patterns, revision, and grammar name.
5. **Compile and Verify**:
   - Run `pnpm semantic:build` then `pnpm semantic:verify`.
6. **Qualify Public Calls Conservatively**:
   - Characterize the upstream strategy labels and map only exact, configuration-proven direct bindings to `direct_call`.
   - Keep receiver/dynamic dispatch below the public boundary until `typeReceiverAwareCapability` is independently qualified.
   - Treat language build context as semantic authority: Go module/build tags, Java Maven/Gradle roots, C# `.csproj` roots, and Rust Cargo/`cfg` must fail closed when Satori does not model the relevant configuration. C/C++ visibility is modeled by resolved `#include` closure. Conditional regions are excluded, not modeled.
