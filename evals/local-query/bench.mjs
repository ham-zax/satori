// Linux, repo root. Set ENV_MANIFEST and SEEDS_MANIFEST to the runtime-memory
// packed environment and frozen seeds manifests. Scratch includes source text.
// scratch=$(mktemp -d)
// echo '{"private":true}' > "$scratch/package.json"
// pnpm --dir "$scratch" add --ignore-scripts @tursodatabase/database@0.8.4
// node evals/local-query/prepare.mjs "$ENV_MANIFEST" "$SEEDS_MANIFEST" "$scratch/data"
// TURSO_MODULES="$scratch/node_modules" node evals/local-query/bench.mjs "$scratch/data" "$scratch/results"
// node evals/local-query/score.mjs "$scratch/data" "$scratch/results" "$ENV_MANIFEST"
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { loadavg } from 'node:os';
import { join, resolve } from 'node:path';
import { createRegistration } from '../runtime-memory/workload.mjs';

const [data, out] = process.argv.slice(2);
assert(out, 'node bench.mjs DATA NEW_RESULTS_DIR');
fs.mkdirSync(out, { mode: 0o700 });
const rust = resolve(out, 'rust');
execFileSync('rustc', ['--edition=2021', '-O', '-C', 'target-cpu=native', join(import.meta.dirname, 'rust.rs'), '-o', rust]);
const engines = { rust: [rust], turso: [process.execPath, join(import.meta.dirname, 'turso.mjs')] };
const { repos } = createRegistration().workload;
for (const [i, { name }] of repos.entries()) {
  const input = resolve(data, name);
  const queries = resolve(out, name);
  fs.mkdirSync(queries);
  for (const file of ['queries.f32', 'queries.txt', 'keys.txt']) fs.copyFileSync(join(input, file), join(queries, file));
  for (const engine of i % 2 ? ['turso', 'rust'] : ['rust', 'turso']) {
    const dir = resolve(out, name + '-' + engine);
    fs.mkdirSync(dir);
    const [cmd, ...args] = engines[engine];
    const execute = (op, src) => execFileSync(cmd, [...args, op, src, join(dir, 'db')], {
      cwd: dir, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 300_000, stdio: ['ignore', 'pipe', 'inherit'],
    });
    const load = loadavg();
    const start = performance.now();
    execute('build', input);
    const buildMs = performance.now() - start;
    const run = execute('run', queries);
    const files = fs.readdirSync(dir, { recursive: true });
    const bytes = files.reduce((n, file) => n + fs.statSync(join(dir, file)).size, 0);
    const summary = { name, engine, load, buildMs, bytes, files: files.length };
    console.log(JSON.stringify(summary));
    fs.writeFileSync(dir + '.json', JSON.stringify({ ...summary, events: run.trim().split('\n').map(line => JSON.parse(line)) }));
  }
}
