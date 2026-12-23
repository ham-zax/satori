import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import test, { type TestContext } from 'node:test';

import { Context } from '../core/context';
import { IndexingPipeline } from '../core/indexing-pipeline';
import { LazyTypeScriptSemanticProjectAnalyzer } from '../relationships/lazy-typescript-semantic-analyzer';
import { NativeVectorDatabase } from '../vectordb/native-vectordb';
import { RecordingEmbedding, snapshotPublication, withEnv, writeTree } from './index-equivalence-harness';
import { createSharedPublicationRuntime, resolvePublicationGenerationRoot } from './publication-store';
import { RootMutationRuntime } from './root-mutation-runtime';

export const TSCONFIG = JSON.stringify({ compilerOptions: { strict: true, module: 'ESNext' }, include: ['src'] });
const MAIN = {
    'tsconfig.json': TSCONFIG,
    'src/a.ts': 'export function alpha(): number {\n    return 1;\n}\n',
    'src/b.ts': 'import { alpha } from "./a";\n\nexport function beta(): number {\n    return alpha() + 1;\n}\n',
    'src/c.ts': 'import { beta } from "./b";\n\nexport function gamma(): number {\n    return beta() + 1;\n}\n',
    'py/util.py': 'def helper():\n    return 1\n',
    'py/main.py': 'from util import helper\n\ndef main():\n    return helper()\n',
    'go.mod': 'module example.org/app\n\ngo 1.22\n',
    'app.go': 'package app\n\nfunc Leaf() int { return 1 }\n\nfunc Root() int { return Leaf() }\n',
};

/** Work a reused index must not repeat. */
export interface Work { parsedFiles: number; embeddedTexts: number; analyses: number }

export type BranchFixture = ReturnType<typeof branchFixture>;

/** A Git repository in three languages, synced by a fresh Context per operation. */
export function branchFixture(t: TestContext) {
    const tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'satori-branch-reuse-')));
    t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
    const root = path.join(tempRoot, 'repo');
    const stateRoot = path.join(tempRoot, 'state');
    writeTree(root, MAIN);
    // oxlint-disable-next-line satori-guardrails/no-raw-git-exec -- drives a throwaway test repository
    const git = (...args: string[]) => execFileSync('git', [
        '-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@example.org', ...args,
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    const commit = () => { git('add', '-A'); git('commit', '-qm', 'change'); return git('rev-parse', 'HEAD'); };
    git('init', '-q', '-b', 'main');
    commit();

    /** One operation in a fresh Context, as each sync worker process has. */
    const open = <T>(
        run: (context: Context, embedding: RecordingEmbedding, database: NativeVectorDatabase, runtime: RootMutationRuntime) => Promise<T>,
        state = stateRoot,
    ) => withEnv({ SATORI_STATE_ROOT: state }, async () => {
        const rootMutationRuntime = new RootMutationRuntime({ stateDir: path.join(state, 'mutations') });
        const embedding = new RecordingEmbedding();
        const database = new NativeVectorDatabase({ databasePath: path.join(state, 'vector', 'native') });
        const context = new Context({
            embedding, vectorDatabase: database, rootMutationRuntime,
            publicationRuntime: createSharedPublicationRuntime(rootMutationRuntime, { stateRoot: state }),
        });
        try {
            return await run(context, embedding, database, rootMutationRuntime);
        } finally {
            await context.dispose();
            await database.close();
        }
    });
    const fullIndex = () => {
        const state = fs.mkdtempSync(path.join(tempRoot, 'full-'));
        return open(async (context, _embedding, database) => {
            await context.indexCodebase(root);
            return snapshotPublication(context, database, root);
        }, state);
    };
    const currentId = () => open(async (context) => context.getCurrentPublication(root)!.id);
    const generation = (id: string) => resolvePublicationGenerationRoot(root, id, stateRoot);
    /** Syncs, requires the result to equal a fresh index, and reports the work done. */
    const sync = async (label: string): Promise<{ id: string; work: Work; collection: string }> => {
        const work: Work = { parsedFiles: 0, embeddedTexts: 0, analyses: 0 };
        const pipeline = IndexingPipeline.prototype;
        const analyzer = LazyTypeScriptSemanticProjectAnalyzer.prototype;
        const processFileList = pipeline.processFileList;
        const analyze = analyzer.analyze;
        pipeline.processFileList = function (...args) { work.parsedFiles += args[0].filePaths.length; return processFileList.apply(this, args); };
        analyzer.analyze = function (input) { work.analyses += 1; return analyze.call(this, input); };
        let result;
        try {
            result = await open(async (context, embedding, database) => {
                await context.reindexByChange(root);
                work.embeddedTexts = embedding.embeddedTexts.length;
                const { id, publication } = context.getCurrentPublication(root)!;
                return { id, collection: publication.vector.collectionName, snapshot: await snapshotPublication(context, database, root) };
            });
        } finally {
            pipeline.processFileList = processFileList;
            analyzer.analyze = analyze;
        }
        assert.ok(result.snapshot === await fullIndex(), `${label} differs from a fresh index`);
        return { id: result.id, collection: result.collection, work };
    };
    const collectionFile = (collection: string) => path.join(stateRoot, 'vector', 'native', `${collection}.sqi`, 'index');
    const index = async () => { await open((context) => context.indexCodebase(root)); return currentId(); };
    const branch = (name: string, change: () => void) => { git('checkout', '-q', '-b', name); change(); commit(); };
    return { tempRoot, root, stateRoot, git, commit, open, index, sync, currentId, generation, collectionFile, branch };
}

export const NO_WORK: Work = { parsedFiles: 0, embeddedTexts: 0, analyses: 0 };

/** Edits, adds, deletes and renames files on a branch. */
export function feature(root: string) {
    writeTree(root, {
        'src/b.ts': 'import { alpha } from "./a";\n\nexport function beta(): number {\n    return alpha() * 2;\n}\n\nexport function extra(): number {\n    return beta();\n}\n',
        'src/new.ts': 'import { extra } from "./b";\n\nexport const made = (): number => extra();\n',
        'py/util.py': 'def helper():\n    return other()\n\ndef other():\n    return 2\n',
        'app.go': 'package app\n\nfunc Leaf() int { return 2 }\n\nfunc Extra() int { return Leaf() }\n',
    });
    fs.rmSync(path.join(root, 'src/c.ts'));
    fs.renameSync(path.join(root, 'py/main.py'), path.join(root, 'py/start.py'));
}

/** Damages the retained index of `main`; switching back must rebuild instead of reusing it. */
export function testRefusals(cases: Record<string, (f: BranchFixture, id: string, collection: string) => void>) {
    for (const [name, damage] of Object.entries(cases)) {
        test(`a retained index with ${name} is refused`, async (t) => {
            const f = branchFixture(t);
            const main = await f.index();
            const collection = await f.open(async (context) => context.getCurrentPublication(f.root)!.publication.vector.collectionName);
            f.branch('feature', () => feature(f.root));
            await f.open((context) => context.reindexByChange(f.root));
            assert.ok(fs.existsSync(f.generation(main)));
            damage(f, main, collection);
            f.git('checkout', '-q', 'main');
            const rebuilt = await f.sync('main');
            assert.notEqual(rebuilt.id, main);
            assert.ok(rebuilt.work.parsedFiles > 0);
        });
    }
}
