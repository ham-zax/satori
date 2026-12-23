#!/usr/bin/env node
// Launch benchmark: the same agent answers the same questions with and without Satori installed.
// See README.md. Usage: node run.mjs [prepare|run|report|site] [--reps 3] [--lanes 3] [--out DIR]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync, spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const HERE = import.meta.dirname;
const HOME = os.homedir();
const CACHE = process.env.SATORI_LAUNCH_BENCH_HOME ?? path.join(HOME, '.cache', 'satori-launch-benchmark');
const MODEL = process.env.SATORI_LAUNCH_BENCH_MODEL ?? 'opencode2api/deepseek-v4.1-flash-free';
const RESULT = path.join(HERE, 'latest.json');
const ARMS = ['native', 'satori'];
const RUN_TIMEOUT_MS = 480_000;
// The agent streams events continuously, so this much silence means the connection to the model died.
const STALL_MS = 90_000;

export function gradeAnswer(answer, acceptable) {
    const file = String(answer?.file ?? '').replace(/^\.\//, '');
    const symbol = String(answer?.symbol ?? '').replace(/\(.*$/, '').trim();
    const bare = symbol.split(/\.|::/).at(-1);
    return acceptable.some(({ pathRegex, symbolRegex }) => new RegExp(pathRegex).test(file)
        && [symbol, bare].some((name) => new RegExp(symbolRegex).test(name)));
}

export function parseAnswer(text) {
    const candidates = text.match(/\{[^{}]*"file"[^{}]*\}/g) ?? [];
    try { return JSON.parse(candidates.at(-1)); } catch { return null; }
}

export function median(values) {
    const sorted = [...values].sort((a, b) => a - b);
    const middle = sorted.length >> 1;
    return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

export function summarize(runs) {
    const arm = (name) => {
        const own = runs.filter((run) => run.arm === name);
        return {
            passed: own.filter((run) => run.pass).length,
            runs: own.length,
            toolCalls: median(own.map((run) => run.calls)),
            inputTokens: median(own.map((run) => run.inputTokens)),
            seconds: median(own.map((run) => run.ms / 1000)),
            totalToolCalls: own.reduce((sum, run) => sum + run.calls, 0),
            totalInputTokens: own.reduce((sum, run) => sum + run.inputTokens, 0),
        };
    };
    return Object.fromEntries(ARMS.map((name) => [name, arm(name)]));
}

/**
 * The question the homepage replays: the less-known-code question whose native/satori time ratio is
 * closest to that group's ratio of medians, so it is typical rather than the best case.
 */
export function typicalQuestion(runs) {
    const ratio = (set) => { const s = summarize(set); return s.native.seconds / s.satori.seconds; };
    const pool = runs.filter((run) => run.group === 'unfamiliar');
    const target = ratio(pool);
    const [id] = [...new Set(pool.map((run) => run.id))].sort()
        .map((question) => [question, Math.abs(Math.log(ratio(pool.filter((run) => run.id === question)) / target))])
        .sort((a, b) => a[1] - b[1])[0];
    const replay = (arm) => {
        const own = pool.filter((run) => run.id === id && run.arm === arm).sort((a, b) => a.ms - b.ms);
        const { tools, inputTokens, ms, pass } = own[(own.length - 1) >> 1];
        return { tools, inputTokens, seconds: Math.round(ms / 1000), pass };
    };
    return { id, ...Object.fromEntries(ARMS.map((arm) => [arm, replay(arm)])) };
}

const corpus = () => JSON.parse(fs.readFileSync(path.join(HERE, 'questions.json'), 'utf8'));
const repoDir = (repo) => path.join(CACHE, 'repos', `${repo.name}@${repo.commit.slice(0, 12)}`);
const agentDir = (arm) => path.join(CACHE, `agent-${arm}`);

/** The installed launcher names the published runtime and its settings; the benchmark runs that runtime. */
function installedRuntime() {
    const lines = fs.readFileSync(path.join(HOME, '.satori/bin/satori-mcp.js'), 'utf8').split(/\r?\n/);
    const value = (name) => JSON.parse(lines.find((line) => line.startsWith(`const ${name} = `)).slice(`const ${name} = `.length, -1));
    const args = value('baseArgs');
    const state = path.join(CACHE, 'state');
    const version = JSON.parse(fs.readFileSync(path.join(path.dirname(args[0]), '../package.json'), 'utf8')).version;
    return { args, version, env: { ...value('managedEnv'), SATORI_STATE_ROOT: state, SATORI_VECTOR_PATH: path.join(state, 'vector/native') } };
}

/** The guidance block that a normal install adds to the agent's user-level AGENTS.md. */
function installedGuidance() {
    const text = fs.readFileSync(path.join(HOME, '.pi/agent/AGENTS.md'), 'utf8');
    const block = text.match(/<!-- satori-managed-instructions begin.*?-->\n([\s\S]*?)<!-- satori-managed-instructions end/);
    if (!block) throw new Error('No Satori guidance block for Pi. Run `satori install --client pi` first.');
    return block[1];
}

function link(target, file) {
    if (!fs.existsSync(file)) fs.symlinkSync(target, file);
}

async function prepare() {
    const runtime = installedRuntime();
    fs.mkdirSync(runtime.env.SATORI_STATE_ROOT, { recursive: true });
    link(path.join(HOME, '.satori/models'), path.join(runtime.env.SATORI_STATE_ROOT, 'models'));
    for (const arm of ARMS) {
        fs.mkdirSync(agentDir(arm), { recursive: true });
        for (const file of ['auth.json', 'models.json']) link(path.join(HOME, '.pi/agent', file), path.join(agentDir(arm), file));
        const satori = { type: 'stdio', command: process.execPath, args: runtime.args, env: runtime.env, exposure: 'direct' };
        fs.writeFileSync(path.join(agentDir(arm), 'mcp.json'), JSON.stringify({ mcpServers: arm === 'satori' ? { satori } : {} }));
    }
    const require = createRequire(runtime.args[0]);
    const { Client } = require('@modelcontextprotocol/client');
    const { StdioClientTransport } = require('@modelcontextprotocol/client/stdio');
    for (const repo of corpus().repos) {
        const dir = repoDir(repo);
        const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
        if (!fs.existsSync(path.join(dir, '.git'))) {
            fs.mkdirSync(dir, { recursive: true });
            git('init', '-q');
            git('fetch', '-q', '--depth', '1', repo.url, repo.commit);
            git('checkout', '-q', 'FETCH_HEAD');
        }
        if (git('rev-parse', 'HEAD') !== repo.commit || git('status', '--porcelain')) throw new Error(`${dir} is not a clean ${repo.commit}`);
        const transport = new StdioClientTransport({
            command: process.execPath, args: runtime.args, cwd: dir, stderr: 'ignore',
            env: { ...process.env, ...runtime.env, SATORI_SESSION_ROOTS_JSON: JSON.stringify([dir]) },
        });
        const client = new Client({ name: 'launch-benchmark', version: '1' });
        await client.connect(transport);
        try {
            const manage = async (action) => (await client.callTool({ name: 'manage_index', arguments: { action, path: dir } }, { timeout: 900_000 }))
                .content.map((item) => item.text).join('\n');
            const started = Date.now();
            await manage('create');
            for (;;) {
                const status = await manage('status');
                const ready = status.match(/(\d+) files, (\d+) chunks/);
                if (ready && /complete readable index/.test(status)) {
                    console.log(`${repo.name}: ${ready[0]}, ready after ${((Date.now() - started) / 1000).toFixed(0)} s`);
                    break;
                }
                if (Date.now() - started > 900_000) throw new Error(`${repo.name} did not become ready: ${status.slice(0, 400)}`);
                await new Promise((resolve) => setTimeout(resolve, 1000));
            }
        } finally {
            await client.close();
        }
    }
}

const prompt = (question) => `Answer this question about the repository in the current directory:\n\n${question}\n\n`
    + 'Find the function that owns this behavior and verify it by reading its source. '
    + 'Finish with one line of JSON and nothing after it: {"file":"<repository-relative path>","symbol":"<exact function or method name>"}';

function ask(repo, item, arm, repetition, guidance) {
    return new Promise((resolve) => {
        const started = Date.now();
        const child = spawn('pi', [
            '-p', '--mode', 'json', '--no-session', '--agent-dir', agentDir(arm), '--model', MODEL, '--thinking', 'high',
            '--no-skills', '--no-context-files', '--no-approve', '--exclude-tools', 'bash,edit,write',
            ...(arm === 'satori' ? ['--append-system-prompt', guidance] : ['--no-mcp']), prompt(item.question),
        ], { cwd: repoDir(repo), stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '';
        let stderr = '';
        let stalled = false;
        const stall = setTimeout(() => { stalled = true; child.kill('SIGTERM'); }, STALL_MS);
        child.stdout.on('data', (chunk) => { stdout += chunk; stall.refresh(); });
        child.stderr.on('data', (chunk) => { stderr += chunk; });
        const timer = setTimeout(() => child.kill('SIGTERM'), RUN_TIMEOUT_MS);
        child.on('close', (code) => {
            clearTimeout(timer);
            clearTimeout(stall);
            const events = stdout.split('\n').flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } });
            const replies = events.filter((event) => event.type === 'message_end' && event.message?.role === 'assistant').map((event) => event.message);
            const last = replies.at(-1);
            const answer = parseAnswer((last?.content ?? []).filter((part) => part.type === 'text').map((part) => part.text).join(''));
            const tools = events.filter((event) => event.type === 'tool_execution_start').map((event) => event.toolName);
            const usage = (field) => replies.reduce((sum, reply) => sum + (reply.usage?.[field] ?? 0), 0);
            resolve({
                id: item.id, group: repo.group, arm, repetition, pass: gradeAnswer(answer, item.acceptable), answer,
                calls: tools.length, tools, inputTokens: usage('input') + usage('cacheRead') + usage('cacheWrite'), outputTokens: usage('output'),
                ms: Date.now() - started, load: Number(os.loadavg()[0].toFixed(1)),
                // A provider failure is not an answer; it is retried once and then recorded.
                error: stalled ? `no response for ${STALL_MS / 1000} s` : last?.stopReason === 'error' || !last ? (last?.errorMessage ?? (stderr.slice(-300) || `exit ${code}`)) : undefined,
            });
        });
    });
}

async function run({ reps, lanes, out }) {
    const guidance = installedGuidance();
    const { repos } = corpus();
    const items = repos.flatMap((repo) => repo.questions.map((item) => ({ repo, item })));
    fs.mkdirSync(out, { recursive: true });
    const file = path.join(out, 'runs.jsonl');
    const done = new Set(fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => { const r = JSON.parse(line); return `${r.id}/${r.arm}/${r.repetition}`; }) : []);
    const queue = Array.from({ length: reps }, (_, index) => items.map((entry, position) => ({
        ...entry, repetition: index + 1, arms: (index + position) % 2 ? ARMS : [...ARMS].reverse(),
    }))).flat();
    await Promise.all(Array.from({ length: lanes }, async () => {
        for (let job = queue.shift(); job; job = queue.shift()) {
            for (const arm of job.arms) {
                if (done.has(`${job.item.id}/${arm}/${job.repetition}`)) continue;
                let result = await ask(job.repo, job.item, arm, job.repetition, guidance);
                if (result.error) result = { ...await ask(job.repo, job.item, arm, job.repetition, guidance), retried: true };
                fs.appendFileSync(file, `${JSON.stringify(result)}\n`);
                console.log([result.id, arm, result.repetition, result.pass ? 'PASS' : 'fail', `${result.calls} calls`, `${result.inputTokens} tokens`, `${(result.ms / 1000).toFixed(0)} s`, result.error ?? ''].join('  '));
            }
        }
    }));
}

function report({ out }) {
    const runs = fs.readFileSync(path.join(out, 'runs.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const { repos } = corpus();
    const result = {
        schemaVersion: 1,
        date: new Date().toISOString().slice(0, 10),
        satoriVersion: installedRuntime().version,
        agent: `pi ${execFileSync('pi', ['--version'], { encoding: 'utf8' }).trim()}`,
        model: MODEL,
        host: `${os.cpus()[0].model.trim()}, ${os.cpus().length} threads, load ${Math.min(...runs.map((r) => r.load))}-${Math.max(...runs.map((r) => r.load))}`,
        questions: repos.flatMap((repo) => repo.questions).length,
        errors: runs.filter((r) => r.error).length,
        all: summarize(runs),
        groups: Object.fromEntries(['famous', 'unfamiliar'].map((group) => [group, summarize(runs.filter((r) => r.group === group))])),
        typical: typicalQuestion(runs),
        byQuestion: Object.fromEntries(repos.flatMap((repo) => repo.questions).map(({ id }) => [id, summarize(runs.filter((r) => r.id === id))])),
    };
    const typical = repos.flatMap((repo) => repo.questions.map((item) => ({ repo, item }))).find(({ item }) => item.id === result.typical.id);
    Object.assign(result.typical, { repo: typical.repo.name, question: typical.item.question });
    fs.writeFileSync(RESULT, `${JSON.stringify(result, null, 2)}\n`);
    const row = (label, s) => console.log(`${label.padEnd(22)}${ARMS.map((a) => `${a}: ${s[a].passed}/${s[a].runs}, ${s[a].toolCalls} calls, ${Math.round(s[a].inputTokens)} tokens, ${s[a].seconds.toFixed(0)} s`).join('  |  ')}`);
    row('all', result.all);
    for (const [name, summary] of Object.entries(result.groups)) row(name, summary);
    for (const [name, summary] of Object.entries(result.byQuestion)) row(`  ${name}`, summary);
}

function option(name, fallback) {
    const index = process.argv.indexOf(`--${name}`);
    return index < 0 ? fallback : process.argv[index + 1];
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
    const options = {
        reps: Number(option('reps', 3)), lanes: Number(option('lanes', 3)),
        out: path.resolve(option('out', path.join(CACHE, 'results', new Date().toISOString().slice(0, 10)))),
    };
    const command = process.argv[2]?.startsWith('--') ? undefined : process.argv[2];
    if (!command || command === 'prepare') await prepare();
    if (!command || command === 'run') await run(options);
    if (!command || command === 'report') report(options);
    if (command === 'site') (await import('./site.mjs')).updateSite(JSON.parse(fs.readFileSync(RESULT, 'utf8')));
}
