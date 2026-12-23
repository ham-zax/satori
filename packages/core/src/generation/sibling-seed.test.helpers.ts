import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { TestContext } from 'node:test';

import { Context, type ContextConfig } from '../core/context';
import { IndexingPipeline } from '../core/indexing-pipeline';
import { LazyTypeScriptSemanticProjectAnalyzer } from '../relationships/lazy-typescript-semantic-analyzer';
import { NativeVectorDatabase } from '../vectordb/native-vectordb';
import type { Work } from './branch-reuse.test.helpers';
import { RecordingEmbedding, snapshotPublication, withEnv, writeTree } from './index-equivalence-harness';
import { createSharedPublicationRuntime, resolvePublicationGenerationRoot } from './publication-store';
import { RootMutationRuntime } from './root-mutation-runtime';

export const SIBLING_TSCONFIG = JSON.stringify({
    compilerOptions: { strict: true, module: 'ESNext', types: [] },
    include: ['src'],
});

export const SIBLING_MAIN_FILES: Readonly<Record<string, string>> = {
    'tsconfig.json': SIBLING_TSCONFIG,
    'src/a.ts': 'export function alpha(): number {\n    return 1;\n}\n',
    'src/b.ts': 'import { alpha } from "./a";\n\nexport function beta(): number {\n    return alpha() + 1;\n}\n',
    'src/c.ts': 'import { beta } from "./b";\n\nexport function gamma(): number {\n    return beta() + 1;\n}\n',
    'src/d.ts': 'export function delta(): number {\n    return 4;\n}\n',
    'src/e.ts': 'export function epsilon(): number {\n    return 5;\n}\n',
    'src/f.ts': 'export function zeta(): number {\n    return 6;\n}\n',
    'py/util.py': 'def helper():\n    return 1\n',
    'py/main.py': 'from util import helper\n\ndef main():\n    return helper()\n',
    'py/keep_one.py': 'def keep_one():\n    return 10\n',
    'py/keep_two.py': 'def keep_two():\n    return 20\n',
    'go.mod': 'module example.org/app\n\ngo 1.22\n',
    'app.go': 'package app\n\nfunc Leaf() int { return 1 }\n\nfunc Root() int { return Leaf() }\n',
    'keep_go.go': 'package app\n\nfunc KeepGo() int { return 99 }\n',
};

export function runGit(cwd: string, ...args: string[]): string {
    // oxlint-disable-next-line satori-guardrails/no-raw-git-exec -- drives a throwaway test repository
    return execFileSync('git', [
        '-C', cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.org', ...args,
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

export function siblingFixture(t: TestContext, files: Readonly<Record<string, string>> = SIBLING_MAIN_FILES) {
    const tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'satori-sibling-seed-')));
    t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
    const main = path.join(tempRoot, 'main');
    const stateRoot = path.join(tempRoot, 'state');
    writeTree(main, files);
    const commit = (cwd: string) => {
        runGit(cwd, 'add', '-A');
        runGit(cwd, 'commit', '-qm', 'change');
        return runGit(cwd, 'rev-parse', 'HEAD');
    };
    runGit(main, 'init', '-q', '-b', 'main');
    commit(main);

    const open = <T>(
        run: (
            context: Context,
            embedding: RecordingEmbedding,
            database: NativeVectorDatabase,
            runtime: RootMutationRuntime,
        ) => Promise<T>,
        options: {
            state?: string;
            canReadSiblingRoot?: ContextConfig['canReadSiblingRoot'];
            disableSiblingPolicy?: boolean;
        } = {},
    ) => {
        const state = options.state ?? stateRoot;
        const canReadSiblingRoot = options.disableSiblingPolicy
            ? undefined
            : (options.canReadSiblingRoot ?? ((candidate: string) => candidate.startsWith(`${tempRoot}${path.sep}`)));
        return withEnv({ SATORI_STATE_ROOT: state }, async () => {
            const rootMutationRuntime = new RootMutationRuntime({ stateDir: path.join(state, 'mutations') });
            const embedding = new RecordingEmbedding();
            const database = new NativeVectorDatabase({ databasePath: path.join(state, 'vector', 'native') });
            const context = new Context({
                embedding,
                vectorDatabase: database,
                rootMutationRuntime,
                publicationRuntime: createSharedPublicationRuntime(rootMutationRuntime, { stateRoot: state }),
                ...(canReadSiblingRoot ? { canReadSiblingRoot } : {}),
            });
            try {
                return await run(context, embedding, database, rootMutationRuntime);
            } finally {
                await context.dispose();
                await database.close();
            }
        });
    };

    const addWorktree = (name: string, branch: string, change?: (wtRoot: string) => void): string => {
        const wtRoot = path.join(tempRoot, name);
        runGit(main, 'worktree', 'add', '-q', '-b', branch, wtRoot);
        if (change) {
            change(wtRoot);
            commit(wtRoot);
        }
        return fs.realpathSync(wtRoot);
    };

    const fullSnapshot = (targetRoot: string) => {
        const isolatedState = fs.mkdtempSync(path.join(tempRoot, 'fresh-'));
        return open(async (context, _embedding, database) => {
            await context.indexCodebase(targetRoot, undefined, true);
            return snapshotPublication(context, database, targetRoot);
        }, { state: isolatedState, disableSiblingPolicy: true });
    };

    const measure = async <T>(
        run: () => Promise<T>,
        embeddingRef: { current?: RecordingEmbedding },
    ): Promise<{ result: T; work: Work }> => {
        const work: Work = { parsedFiles: 0, embeddedTexts: 0, analyses: 0 };
        const pipeline = IndexingPipeline.prototype;
        const analyzer = LazyTypeScriptSemanticProjectAnalyzer.prototype;
        const processFileList = pipeline.processFileList;
        const analyze = analyzer.analyze;
        pipeline.processFileList = function (...args) {
            work.parsedFiles += args[0].filePaths.length;
            return processFileList.apply(this, args);
        };
        analyzer.analyze = function (input) {
            work.analyses += 1;
            return analyze.call(this, input);
        };
        try {
            const result = await run();
            work.embeddedTexts = embeddingRef.current?.embeddedTexts.length ?? 0;
            return { result, work };
        } finally {
            pipeline.processFileList = processFileList;
            analyzer.analyze = analyze;
        }
    };

    const indexMeasured = async (
        targetRoot: string,
        label: string,
        options: {
            forceReindex?: boolean;
            viaSync?: boolean;
            canReadSiblingRoot?: ContextConfig['canReadSiblingRoot'];
            disableSiblingPolicy?: boolean;
            compareFresh?: boolean;
        } = {},
    ) => {
        const embeddingRef: { current?: RecordingEmbedding } = {};
        const { result, work } = await measure(async () => open(async (context, embedding, database) => {
            embeddingRef.current = embedding;
            if (options.viaSync) {
                await context.reindexByChange(targetRoot);
            } else {
                await context.indexCodebase(targetRoot, undefined, options.forceReindex === true);
            }
            const current = context.getCurrentPublication(targetRoot);
            assert.ok(current, `${label}: expected a current publication`);
            const snapshot = await snapshotPublication(context, database, targetRoot);
            return { id: current.id, collection: current.publication.vector.collectionName, snapshot };
        }, {
            canReadSiblingRoot: options.canReadSiblingRoot,
            disableSiblingPolicy: options.disableSiblingPolicy,
        }), embeddingRef);

        if (options.compareFresh !== false) {
            const expected = await fullSnapshot(targetRoot);
            assert.equal(result.snapshot, expected, `${label} differs from a fresh index`);
        }
        return { ...result, work };
    };

    const generation = (targetRoot: string, id: string) => resolvePublicationGenerationRoot(targetRoot, id, stateRoot);
    const collectionFile = (collection: string) => path.join(stateRoot, 'vector', 'native', `${collection}.sqi`, 'index');

    return {
        tempRoot,
        main,
        stateRoot,
        commit,
        open,
        addWorktree,
        fullSnapshot,
        indexMeasured,
        generation,
        collectionFile,
    };
}
