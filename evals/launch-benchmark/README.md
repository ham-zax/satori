# Launch benchmark

Rerun after every release. It asks the same agent the same questions with and without Satori
installed, and the homepage shows its numbers.

```bash
npx -y @satori-code/cli@latest install --client pi   # the benchmark measures the installed release
pnpm bench:launch                                    # index, run, report
pnpm bench:launch:site                               # copy latest.json into satori-landing/
```

`node evals/launch-benchmark/run.mjs prepare|run|report|site` runs one stage. `run` appends to
`runs.jsonl` and resumes after an interruption. `--reps` and `--lanes` default to 3.

## What it measures

- **Questions:** 17 plain-English "where does X happen" questions in seven pinned public
  repositories (`questions.json`). Nine are about famous projects (React, Polars, FlatBuffers, Gin,
  Flask), which a model may partly know from training. Eight are about less-known code (TruffleHog and
  Satori), which is closer to private code. Both groups are always reported.
- **Arms:** `native` has file listing, text search and file reading. `satori` has the same tools plus
  the installed Satori MCP server and the guidance block that `satori install` writes. Same model,
  prompt, thinking level and repository.
- **Score:** an answer passes when both the file and the function match the answer key.
- **Also recorded:** tool calls, input tokens (cached included), and wall time per run, and the
  machine load. Medians are over all runs of an arm, including failed ones.

## Rules

- Do not edit a question or its key because of a result. To change the set, bump `schemaVersion` and
  treat earlier results as a different benchmark.
- Publish the result whether or not it flatters Satori.
- A provider error, or 90 seconds without any response from the model, is retried once, then recorded as
  a failure and counted in `errors`.
- Indexing happens before the timed runs and is not included in the times.

Raw runs stay in `~/.cache/satori-launch-benchmark/results/<date>/`. `latest.json` is the summary that
the site uses. The model defaults to `opencode2api/deepseek-v4.1-flash-free`; override it with
`SATORI_LAUNCH_BENCH_MODEL`.
