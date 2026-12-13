import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const runner = fileURLToPath(new URL('./run.mjs', import.meta.url));
const workspaceRoot = path.resolve(path.dirname(runner), '../..');
const commit = 'a'.repeat(40);
const query = id => ({ id, query: 'find owner', tags: [], acceptable: [
    { pathRegex: '^src/owner\\.ts$', symbolRegex: '^owner$', evidence: 'src/owner.ts:1' },
] });

function fixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-harness-run-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const outDir = path.join(root, 'out');
    const stateRoot = path.join(root, 'state');
    const repos = ['react', 'polars'].map(name => ({
        name, commit, url: `https://example.invalid/${name}`, queries: [query(`${name}1`)],
    }));
    for (const repo of repos) {
        fs.mkdirSync(path.join(root, 'home/.cache/satori-eval-repos', `${repo.name}@${commit}`, '.git'), { recursive: true });
    }
    const casesFile = path.join(root, 'cases.json');
    const writeCases = () => fs.writeFileSync(casesFile, JSON.stringify({ topK: 10, repos }));
    writeCases();

    // Replace external I/O at the CLI boundary; keep the runner, scorer, logger,
    // JSON writes, and target resolution against a real temporary native collection.
    fs.writeFileSync(path.join(root, 'os.mjs'), `export default { homedir: () => ${JSON.stringify(path.join(root, 'home'))} };`);
    fs.writeFileSync(path.join(root, 'git.mjs'), `
        export function execFileSync(command, args) {
            if (command !== 'git') throw new Error('unexpected command: ' + command);
            if (args.includes('rev-parse')) return ${JSON.stringify(commit)};
            if (args.includes('status') || args.includes('diff') || args.includes('ls-files')) return '';
            throw new Error('unexpected git operation: ' + args.join(' '));
        }
    `);
    fs.writeFileSync(path.join(root, 'dist.mjs'), `
        export class DistStaleError extends Error {}
        export function assertRuntimeDistFresh() {}
        export async function importFreshDist() {
            return {
                buildSearchQueryPlan: query => ({ semanticQuery: query }),
                resolveSearchAnswerFocus: () => ({ focus: 'neutral', reasons: [] }),
                classifyPathCategory: () => 'srcRuntime',
                isNonProductionDistractor: () => false,
                resolveSearchFlags: () => ({ compound_join: true, path_demotion: true }),
                SEARCH_ALT_TERMS_MAX: 4,
                reservationCapForPolicy: () => 55,
            };
        }
    `);
    const nativeUrl = pathToFileURL(path.join(workspaceRoot, 'packages/core/dist/native.js')).href;
    fs.writeFileSync(path.join(root, 'session.mjs'), `
        import { NativeVectorDatabase } from ${JSON.stringify(nativeUrl)};
        import path from 'node:path';
        import fs from 'node:fs';
        export function explicitRuntimeEnvironment() {
            return {
                SATORI_RERANKER_PROVIDER: process.env.SATORI_RERANKER_PROVIDER,
                VOYAGEAI_RERANKER_MODEL: process.env.VOYAGEAI_RERANKER_MODEL,
            };
        }
        export async function localOfflineEnvironment() { return {}; }
        export async function openLocalSession({ stateRoot }) {
            fs.appendFileSync(${JSON.stringify(path.join(root, 'sessions'))}, 'started\\n');
            const db = new NativeVectorDatabase({ databasePath: path.join(stateRoot, 'vector/native') });
            const startupSync = process.env.SATORI_HARNESS_TEST_STARTUP_SYNC === '1';
            let syncRequested = false;
            let syncStatusPolls = 0;
            let syncCompleted = false;
            return {
                stderr: [], protocolErrors: [], async close() {},
                async call(tool, args) {
                    if (tool === 'list_codebases') return { text: '[]' };
                    const repo = path.basename(args.path).split('@')[0];
                    const id = 'chunk-' + repo;
                    if (tool === 'manage_index') {
                        if (args.action === 'clear') await db.dropCollection(repo);
                        if (args.action === 'create') {
                            await db.createHybridCollection(repo, 2);
                            await db.writeDocuments(repo, [{
                                document: { id, relativePath: 'src/owner.ts', startLine: 1, endLine: 10,
                                    vector: [1, 0], fileExtension: '.ts', content: '',
                                    metadata: { codebasePath: args.path, symbolLabel: 'function owner' } },
                                projections: { lexicalText: 'owner' },
                            }]);
                        }
                        const status = (await db.listCollections()).includes(repo) ? 'ok' : 'not_indexed';
                        let json = { status };
                        if (startupSync && status === 'ok') {
                            if (args.action === 'sync') {
                                syncRequested = true;
                                json = { status, operation: { id: 'sync-current', phase: process.env.SATORI_HARNESS_TEST_SYNC_FAIL === '1' ? 'failed' : 'running' } };
                            } else if (args.action === 'status' && syncRequested) {
                                syncStatusPolls += 1;
                                if (syncStatusPolls === 1) {
                                    json = { status, operation: { id: 'sync-old', phase: 'completed' } };
                                } else if (syncStatusPolls === 2) {
                                    json = { status, operation: { id: 'sync-current', phase: 'completed' }, pendingSync: { operationId: 'sync-next', phase: 'queued' } };
                                } else {
                                    syncCompleted = true;
                                    json = { status, operation: { id: 'sync-current', phase: 'completed' }, publication: { publicationId: 'pub-ready' } };
                                }
                            } else {
                                json = { status, operation: { id: 'startup-sync', phase: 'running' }, publication: { publicationId: 'pub-previous' } };
                            }
                        }
                        return { text: JSON.stringify(json), json, isError: false };
                    }
                    if (tool !== 'search_codebase') throw new Error('unexpected tool: ' + tool);
                    if (startupSync && !syncCompleted) throw new Error('search started before startup synchronization settled');
                    if (process.env.SATORI_HARNESS_TEST_FAIL_SEARCH === '1') {
                        const failed = {
                            status: 'not_ready', reason: 'search_backend_failed',
                            message: 'Search backend failed: all semantic search passes failed.',
                        };
                        return { text: JSON.stringify(failed), json: failed, isError: true };
                    }
                    const candidate = { candidateId: id, relativePath: 'src/owner.ts', startLine: 1, endLine: 10, rank: 1, score: 0.9 };
                    const json = {
                        status: 'ok', fixtureRevision: process.env.SATORI_HARNESS_TEST_REVISION,
                        results: [{ target: { file: 'src/owner.ts', span: { startLine: 1, endLine: 10 } }, displayLabel: 'function owner', symbolKind: 'function' }],
                        hints: { debugSearch: {
                            phaseTimingsMs: { semanticSearch: 19.6, rerank: 4.4 },
                            candidateSurvival: { stages: [
                                { stage: 'mcp_pass', passId: 'attempt:1/primary', candidates: [candidate] },
                                { stage: 'mcp_fusion', candidates: [candidate] },
                                { stage: 'grouped', candidates: [{ ...candidate, groupReplay: { displayLabel: 'function owner' } }] },
                            ] },
                        } },
                    };
                    return { text: JSON.stringify(json), json, isError: false };
                },
            };
        }
    `);
    fs.writeFileSync(path.join(root, 'sync.mjs'), `
        import { settleSync as settle } from ${JSON.stringify(pathToFileURL(path.join(workspaceRoot, 'evals/reranker-benchmark/run.mjs')).href)};
        export const settleSync = (session, repo, options) => settle(session, repo, { ...options, sleep: async () => {} });
    `);
    fs.writeFileSync(path.join(root, 'loader.mjs'), `
        import { pathToFileURL } from 'node:url';
        const runner = ${JSON.stringify(pathToFileURL(runner).href)};
        const replacements = {
            'node:os': 'os.mjs', 'node:child_process': 'git.mjs',
            './session.mjs': 'session.mjs', './dist-freshness.mjs': 'dist.mjs',
            '../reranker-benchmark/run.mjs': 'sync.mjs',
        };
        export function resolve(specifier, context, nextResolve) {
            if (context.parentURL === runner && replacements[specifier]) {
                return { url: pathToFileURL(${JSON.stringify(root)} + '/' + replacements[specifier]).href, shortCircuit: true };
            }
            return nextResolve(specifier, context);
        }
    `);
    const preload = path.join(root, 'preload.mjs');
    fs.writeFileSync(preload, `import { register } from 'node:module'; register('./loader.mjs', import.meta.url);`);

    return {
        repos, writeCases, root, outDir,
        sessionsStarted: () => fs.existsSync(path.join(root, 'sessions')),
        run(names, revision = '1', extraArgs = [], extraEnv = {}, unsetEnv = []) {
            const env = { ...process.env, SATORI_HARNESS_TEST_REVISION: revision, ...extraEnv };
            for (const key of unsetEnv) delete env[key];
            execFileSync(process.execPath, ['--import', preload, runner,
                '--cases', casesFile, '--repos', names, '--state-root', stateRoot, '--out', outDir, ...extraArgs], {
                cwd: workspaceRoot, encoding: 'utf8', timeout: 30_000,
                env,
                stdio: ['ignore', 'pipe', 'pipe'],
            });
            return Object.fromEntries(['result', 'harness-log', 'fused-pool'].map(name =>
                [name, JSON.parse(fs.readFileSync(path.join(outDir, `${name}.json`), 'utf8'))]));
        },
    };
}

test('a fresh state indexes before resolving targets and searching', t => {
    const output = fixture(t).run('react');
    const repo = output.result.repos[0];
    assert.equal(repo.indexing.succeeded, true);
    assert.ok(repo.indexing.events.some(event => event.args.action === 'create'));
    assert.deepEqual(output['harness-log'][0].targets, ['chunk-react']);
    assert.equal(repo.queries[0].responseStatus, 'ok');
});

test('a readable previous publication waits for the exact sync before resolving targets and scoring', t => {
    const output = fixture(t).run('react', '1', [], { SATORI_HARNESS_TEST_STARTUP_SYNC: '1' });
    const repo = output.result.repos[0];
    assert.equal(repo.indexing.succeeded, true, 'a readable publication can coexist with a running startup sync');
    assert.equal(repo.sync.outcome, 'completed');
    assert.equal(repo.sync.operationId, 'sync-current');
    assert.equal(repo.sync.publicationId, 'pub-ready');
    assert.equal(repo.queries[0].score.strictRank, 1);
    assert.deepEqual(output['harness-log'][0].targets, ['chunk-react']);
});

test('a failed settling sync stops evaluation before any query is scored', t => {
    assert.throws(
        () => fixture(t).run('react', '1', [], {
            SATORI_HARNESS_TEST_STARTUP_SYNC: '1',
            SATORI_HARNESS_TEST_SYNC_FAIL: '1',
        }),
        /Sync request failed.*failed/,
    );
});

test('reranker provenance records a model only for the Voyage provider', t => {
    const f = fixture(t);
    const lateonRuntime = f.run('react', 'lateon', [], {
        SATORI_RERANKER_PROVIDER: 'lateon',
        VOYAGEAI_RERANKER_MODEL: 'rerank-3',
    })['harness-log'][0].provenance.runtime;
    assert.deepEqual(lateonRuntime, {
        profile: null,
        rerankerProvider: 'lateon',
        rerankerModel: null,
        embeddingProvider: null,
        embeddingModel: null,
    });

    const voyageRuntime = f.run('react', 'voyage', [], {
        SATORI_RERANKER_PROVIDER: 'voyage',
        VOYAGEAI_RERANKER_MODEL: 'rerank-3-lite',
    })['harness-log'][0].provenance.runtime;
    assert.deepEqual(voyageRuntime, {
        profile: null,
        rerankerProvider: 'voyage',
        rerankerModel: 'rerank-3-lite',
        embeddingProvider: null,
        embeddingModel: null,
    });

    const missingProviderRuntime = f.run('react', 'missing-provider', [], {
        VOYAGEAI_RERANKER_MODEL: 'rerank-3',
    }, ['SATORI_RERANKER_PROVIDER'])['harness-log'][0].provenance.runtime;
    assert.deepEqual(missingProviderRuntime, {
        profile: null,
        rerankerProvider: null,
        rerankerModel: null,
        embeddingProvider: null,
        embeddingModel: null,
    });
});

test('a failed search reports the tool error, not a missing fused pool', t => {
    const f = fixture(t);
    assert.throws(
        () => f.run('react', '1', [], { SATORI_HARNESS_TEST_FAIL_SEARCH: '1' }),
        /Search failed for react\/react1: .*all semantic search passes failed/,
    );
});

test('sequential React and Polars runs retain both repositories in all JSON outputs', t => {
    const f = fixture(t);
    const react = f.run('react');
    const both = f.run('polars');
    assert.deepEqual(both.result.repos.map(repo => repo.name), ['react', 'polars']);
    assert.deepEqual(both['harness-log'].map(record => record.repo), ['react', 'polars']);
    assert.deepEqual(Object.values(both['fused-pool'].queries).map(record => record.repo), ['react', 'polars']);
    assert.deepEqual(both.result.repos[0], react.result.repos[0]);
    assert.deepEqual(both['harness-log'][0], react['harness-log'][0]);
    assert.deepEqual(both['fused-pool'].queries.react1, react['fused-pool'].queries.react1);
});

test('rerunning React replaces its records and preserves Polars in all JSON outputs', t => {
    const f = fixture(t);
    const before = f.run('react,polars');
    f.repos[0].queries = [query('react2')];
    f.writeCases();
    const after = f.run('react', '2');
    assert.deepEqual(after.result.repos.map(repo => repo.name), ['polars', 'react']);
    assert.deepEqual(after.result.repos.find(repo => repo.name === 'react').queries.map(q => q.id), ['react2']);
    assert.equal(after.result.repos.find(repo => repo.name === 'react').queries[0].response.fixtureRevision, '2');
    assert.deepEqual(after['harness-log'].map(record => record.query_id), ['polars1', 'react2']);
    assert.deepEqual(Object.keys(after['fused-pool'].queries), ['polars1', 'react2']);
    assert.deepEqual(after.result.repos[0], before.result.repos[1]);
    assert.deepEqual(after['harness-log'][0], before['harness-log'][1]);
    assert.deepEqual(after['fused-pool'].queries.polars1, before['fused-pool'].queries.polars1);
});

for (const kind of ['missing', 'malformed', 'unreadable']) {
    test(`an explicitly requested ${kind} baseline fails before starting sessions`, t => {
        const f = fixture(t);
        const baseline = path.join(f.root, 'baseline.json');
        if (kind === 'malformed') fs.writeFileSync(baseline, '{broken');
        if (kind === 'unreadable') fs.mkdirSync(baseline);
        assert.throws(() => f.run('react', '1', ['--baseline', baseline]), error => {
            assert.notEqual(error.status, 0);
            assert.ok(error.stderr.includes(baseline));
            assert.match(error.stderr, kind === 'missing' ? /ENOENT/ : kind === 'unreadable' ? /EISDIR/ : /SyntaxError/);
            return true;
        });
        assert.equal(f.sessionsStarted(), false);
        assert.equal(fs.existsSync(f.outDir), false);
    });
}

for (const wrapped of [false, true]) {
    test(`a valid ${wrapped ? 'records-wrapper' : 'array'} baseline retains paired comparisons`, t => {
        const f = fixture(t);
        const records = f.run('react')['harness-log'];
        const baseline = path.join(f.root, 'baseline.json');
        fs.writeFileSync(baseline, JSON.stringify(wrapped ? { records } : records));
        f.run('react', '1', ['--baseline', baseline]);
        const summary = fs.readFileSync(path.join(f.outDir, 'harness-summary.md'), 'utf8');
        assert.match(summary, /Paired Baseline Comparison/);
        assert.match(summary, /UNCHANGED/);
    });
}

test('an empty baseline retains the ordinary report without paired rows', t => {
    const f = fixture(t);
    const baseline = path.join(f.root, 'baseline.json');
    fs.writeFileSync(baseline, '[]');
    f.run('react', '1', ['--baseline', baseline]);
    const summary = fs.readFileSync(path.join(f.outDir, 'harness-summary.md'), 'utf8');
    assert.doesNotMatch(summary, /Paired Baseline Comparison/);
});
