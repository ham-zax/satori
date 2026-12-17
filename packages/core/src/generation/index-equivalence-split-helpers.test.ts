import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import test, { type TestContext } from 'node:test';

import type { SemanticSourceFile } from '../semantic/contracts';
import { ThreadedWasmSemanticProjectAnalyzer } from '../semantic/wasm/wasm-threaded-analyzer';
import {
    POLYGLOT,
    SYNC_EQUIVALENCE_SETTINGS,
    TS_CROSS_PROJECT_EDITS,
    assertSyncMatchesFullIndex,
    tsCrossProject,
} from './index-equivalence-harness';

export type EquivalenceFiles = Readonly<Record<string, string>>;
export type EquivalenceEdit = readonly [string, (root: string) => void];
type EquivalenceSetting = (typeof SYNC_EQUIVALENCE_SETTINGS)[keyof typeof SYNC_EQUIVALENCE_SETTINGS];

/** Materialize `initial` with `edits` applied so split equivalence files start from the exact prior tree. */
export function applyEquivalenceEdits(
    initial: EquivalenceFiles,
    edits: ReadonlyArray<EquivalenceEdit>,
): EquivalenceFiles {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-equivalence-tree-'));
    try {
        for (const [relativePath, source] of Object.entries(initial)) {
            const absolutePath = path.join(tempRoot, relativePath);
            fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
            fs.writeFileSync(absolutePath, source);
        }
        for (const [, edit] of edits) edit(tempRoot);
        const files: Record<string, string> = {};
        const collect = (directory: string) => {
            for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
                const absolute = path.join(directory, entry.name);
                if (entry.isDirectory()) collect(absolute);
                else if (entry.isFile()) {
                    const relative = path.relative(tempRoot, absolute).split(path.sep).join('/');
                    files[relative] = fs.readFileSync(absolute, 'utf8');
                }
            }
        };
        collect(tempRoot);
        return files;
    } finally {
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }
}

const editPrewarmedFile = (file: string, change: (source: string) => string) => (root: string) => {
    const fullPath = path.join(root, file);
    fs.writeFileSync(fullPath, change(fs.readFileSync(fullPath, 'utf8')));
};

export function prewarmedInitial(): EquivalenceFiles {
    const native = Object.fromEntries(
        Object.entries(POLYGLOT).filter(([file]) => file === 'go.mod' || file.endsWith('.go')),
    );
    return { ...native, ...tsCrossProject() };
}

export const PREWARMED_EDITS: ReadonlyArray<EquivalenceEdit> = [
    ['trailing Go comment', editPrewarmedFile('cmd/app/main.go', source => `${source}// comment\n`)],
    ['line before a Go declaration', editPrewarmedFile('pkg/greet/greet.go', source => source.replace('func Hello', '\nfunc Hello'))],
    ['changed Go call', editPrewarmedFile('pkg/greet/greet.go', source => source.replace('fmt.Println(format(name))', 'fmt.Println(name)'))],
    TS_CROSS_PROJECT_EDITS[1],
];

export async function assertPrewarmedSyncMatchesFullIndex(
    t: TestContext,
    name: string,
    settings: readonly EquivalenceSetting[],
    initial: EquivalenceFiles = prewarmedInitial(),
    edits: ReadonlyArray<EquivalenceEdit> = PREWARMED_EDITS,
): Promise<void> {
    const original = ThreadedWasmSemanticProjectAnalyzer.prototype.prepareSourceTreesLazy;
    let preparations = 0;
    t.mock.method(ThreadedWasmSemanticProjectAnalyzer.prototype, 'prepareSourceTreesLazy', function (
        this: ThreadedWasmSemanticProjectAnalyzer,
        language: string, load: () => readonly SemanticSourceFile[], signal?: AbortSignal,
    ) {
        preparations++;
        return original.call(this, language, load, signal);
    });
    await assertSyncMatchesFullIndex(name, initial, edits, true, true, settings);
    assert.ok(preparations > 0, 'the fixture must warm the semantic worker');
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
    test('applyEquivalenceEdits materializes edits and deletions cleanly', () => {
        const result = applyEquivalenceEdits(
            { 'a.ts': 'a = 1', 'b.ts': 'b = 2' },
            [
                ['edit a', (root) => fs.writeFileSync(path.join(root, 'a.ts'), 'a = 2')],
                ['delete b', (root) => fs.rmSync(path.join(root, 'b.ts'))],
            ],
        );
        assert.deepEqual(result, { 'a.ts': 'a = 2' });
    });
}
