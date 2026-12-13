# Native runtime memory qualification

This harness exercises the normal installed managed launcher with real MCP SDK
clients. It never treats an externally killed engine as successful parking.
The native broker's private diagnostics supply identity and drain evidence;
search results, continuations and watcher visibility remain public MCP behavior.

## Frozen inputs and registration

Run registration before inspecting candidate measurements:

```sh
node evals/runtime-memory/workload.mjs --out /absolute/task/registration.json
```

The registration fixes the existing TruffleHog/Tessera/Claive cases, a 15-case
single-root scenario, the 45-case three-root scenario, a separate full-debug
qualification pass over the same cases, nine ordered three-client waves, and
130 seconds of attached idle. Each measured trial wakes once; three fresh
repeats give three real park/wake cycles for each scenario. Broader protocol,
watcher, continuation and failure cases are separate lifecycle gates.

`contracts.mjs` records the approved limits before results: total process PSS
peaks of 650 MiB with one root and 750 MiB with three roots, including bootstrap
and wake; no more than 40 MiB after 120 seconds of connected idle with only
native transport processes left; warm clean-query p50 no greater than 500 ms
per trial; and a first ranked wake answer no greater than 2 seconds. For a
simultaneous wake, this is the earliest answer, with every queued request and
wave latency retained. Concurrency compares the median of three trial request
p95 values and the median of three trial wave p95 values against paired Phase 1
runs. Neither metric may regress.

The immutable raw Phase 1 source/artifact identities and measured results are
preserved in `phase1-baseline.json`. Its historical memory medians are descriptive.
They are not substituted for the new paired workload. In particular, final
Phase 1 LateOn residency was about 746 MiB, not the earlier 560 MiB observation.
All three rejected arena2 pairs and their concurrency limitation remain recorded.

`instrumentation/lateon-plan-observer-v3.json` registers a common, read-only
instrumentation overlay for the control and treatment. It writes one bounded
actual-plan receipt per worker initialization. The original Phase 1 snapshot
remains untouched; a separately built instrumented control gets its own identity.
An adaptive execution plan is never inferred from CPU count or free memory.

## One serialized trial

```sh
node evals/runtime-memory/run.mjs \
  --config /absolute/task/trial-config.json \
  --out /absolute/task/new-trial
```

The configuration names an already prepared **normal installed launcher**,
the SDK package used by the evaluator, immutable workspace heads, copied-index
seed roots, and the exact installed artifact inventory. It has this shape:

```json
{
  "registrationPath": "/absolute/task/registration.json",
  "arm": "candidate",
  "scenario": "three",
  "pair": 1,
  "launcherPath": "/absolute/install/bin/satori-mcp.js",
  "sdkPackageJson": "/absolute/repo/packages/mcp/package.json",
  "nativeExecutable": "/absolute/install/native/satori-runtime",
  "sourceIdentity": { "head": "record-the-exact-source-and-built-closure" },
  "artifacts": [
    { "path": "/absolute/install/native/satori-runtime", "sha256": "record-the-actual-64-hex-digest" }
  ],
  "runtimeEnv": {
    "POTION_MODEL_PATH": "/absolute/frozen-models/potion",
    "SATORI_LATEON_MODEL_PATH": "/absolute/frozen-models/lateon"
  },
  "workspaces": {
    "trufflehog": { "path": "/absolute/repo/trufflehog", "sourceHead": "actual-40-hex-head", "seedStateRoot": "/absolute/seed/trufflehog" },
    "tessera": { "path": "/absolute/repo/tessera", "sourceHead": "actual-40-hex-head", "seedStateRoot": "/absolute/seed/tessera" },
    "claive": { "path": "/absolute/repo/claive", "sourceHead": "actual-40-hex-head", "seedStateRoot": "/absolute/seed/claive" }
  }
}
```

Use a complete frozen inventory, not the abbreviated illustration above.
The runner creates a new state root, copies only publication/vector/resolution
data, pins offline Potion and LateOn with production watchers, and
checks the real managed-env precedence. It refuses an installed launcher that
redirects these settings. It never changes the user's installed state.
Use separate compatible seeds for each arm. The historical baseline uses LanceDB
under `vector/lancedb`. The candidate uses Native under `vector/native`.

### Shared-session LateOn candidate

Register before measurement with the existing immutable case file and thresholds.

```sh
node evals/runtime-memory/workload.mjs --out /absolute/new-registration.json \
  --inference-plan-treatment native-worker-single-session-v1
```

Only the candidate's trial configuration sets `runtimeEnv.SATORI_LATEON_NATIVE_WORKER` to the string `"1"`. Omit it for the control. Outside the harness, the native engine defaults to Rust when a LateOn model is configured. Set `SATORI_LATEON_NATIVE_WORKER=0` to select the Node worker. Each backend has a separate broker identity. On Linux x64 and ARM64 the Rust child uses the CPU library shipped by `onnxruntime-node`, one session, one intra-op thread, CPU arena enabled and one caller per available CPU up to four. The engine launches Rust directly, checks the child handshake and records the Rust PID. Rust owns tokenization, ONNX inference, MaxSim scoring, ranking and bounded caches. Each concurrent group has a sum-of-squared-token-counts budget of 2 × 1,024². Two 1,024-token documents can share a group. A document that exceeds the budget runs alone. The worker applies the tokenizer limit after encoding and accepts text and identities over IPC. The harness checks the observed affinity and receipts across engine births including wake. Older registrations retain their previous topology.

For correctness replay, supply two built MCP package directories, the model directory and the matching registered 45-case capture. The first package is the unchanged Node control. A successful replay verifies ordered scores for both passes and the Unicode, truncation and cache probes. It does not qualify latency or memory.

```sh
node evals/reranker-benchmark/qualify-native-lateon.mjs \
  "$NODE_MCP" "$CANDIDATE_MCP" "$SATORI_LATEON_MODEL_PATH" "$REGISTRATION" "$CORPUS"
```

### Navigation seed conditions

New registrations default to `valid`. After copying to the final isolated path,
a short-lived process loads that installation's Core, checks each expected
publication and its authoritative navigation, and rebuilds only invalid derived
snapshots. It verifies the result and exits before sampling starts. The pinned
Phase 1 baseline has shards only. Its reader still checks the publication and
navigation. Bootstrap, setup, search, parking and wake stay inside the original
measurement window. Archived registrations without a seed condition retain
their original copy-only behavior.

To exercise recovery, create separate registrations before running the same
launcher with fresh state and output directories. Set each config's
`registrationPath` to the corresponding file.

```sh
node evals/runtime-memory/workload.mjs --out "$D/moved.json" --seed-condition moved
node evals/runtime-memory/workload.mjs --out "$D/corrupt.json" --seed-condition corrupt
```

`moved` leaves the copied snapshot in place and requires Core to reject it.
`corrupt` first verifies a valid copy, flips its last byte, then requires
rejection. Inspect `trial.json` for `seedSnapshots.preparationMs`, the per-root
`before` and `after` records, and `seedSnapshots.verified`. Steady state requires
an unchanged publication and snapshot witness through shutdown. Recovery
requires a new witness and a readable snapshot on the original publication.
Compare clean fingerprints and full-debug ranking evidence with the valid run.
These diagnostics always fail performance admission with
`not_verified_steady_state` and exit nonzero. Check completion, recovery,
sampling, output equivalence and cleanup separately. Never include recovery
in steady-state pairs.

The PSS observer follows children created by every thread and retains identities
of reparented children. It counts each process once, rejects missing counters,
records swap/load/headroom, and buffers samples in memory during timed work.
Startup, clean calls, qualification, concurrency, idle and wake are separately
labeled. A private diagnostic response must match the runtime hash, nonce,
broker PID, boot ID and process start time.

Parking requires the ordinary lifecycle transition, a matching prepared/committed
engine receipt, no transport work, verified engine/process-group exit, unchanged
frontends, and no mutation leases, registry owners or locks. Persistent terminal
mutation JSON files are expected. Publication read leases are process-local, so
their absence is supported by the prepared drain and real engine exit, not by
inventing a disk lease directory.

Every trial writes `trial.json` and a compact `summary.json`, including failures,
raw samples, all request latencies, actual execution plans and cleanup outcomes.
Existing output is never replaced. Baseline teardown uses identity-checked
SIGTERM only after measurements; candidate teardown uses the broker's normal
shutdown. Neither teardown mechanism counts as park evidence.

Run three fresh alternating pairs per scenario on each supported architecture.
Keep builds and other heavy jobs out of the measurement window. Preserve load,
memory and plan mismatches; do not retry for a favorable machine state or pool
unmatched observations into a causal performance claim.

## Final installation and cleanup

`auditCleanupReferences` checks explicit resolved model, configuration and cache
paths, including dangling symlinks, against every named directory proposed for
cleanup. Run it against the final installed configuration after the user-approved
upgrade and before deletion. Successful disposable tests alone cannot establish
that the installed runtime no longer references an old temporary model directory.

Focused harness tests are included in the root script-test/lint gates. They
exercise failure detection and observer safety without starting a model.
