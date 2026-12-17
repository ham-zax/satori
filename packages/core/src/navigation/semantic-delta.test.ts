import assert from 'node:assert/strict';
import test from 'node:test';
import type { SemanticProjectEvidence, SemanticProviderCoverage } from '../semantic/contracts';
import { inheritedSemanticKeys, indexSemanticEvidence } from './semantic-delta';

test('only complete, unchanged CBM results with untouched targets allow shard reuse', () => {
    const files = ['caller.go', 'target.go', 'other.go'].map(path => ({ path }));
    const coverage: SemanticProviderCoverage = {
        language: 'go', providerId: 'go', providerVersion: '1', status: 'complete',
        sourceFileCount: 3, analyzedSourceFileCount: 3,
    };
    const span = { startLine: 1, endLine: 1, startColumn: 1, endColumn: 4, startByte: 0, endByte: 3 };
    const evidence: SemanticProjectEvidence = {
        language: 'go',
        occurrencesByFile: new Map([['caller.go', [{
            sourceFile: 'caller.go', callSpan: span, decision: 'resolved', confidence: 1,
            proof: { strategy: 'direct_call' },
            targetProvenance: { file: 'target.go', span, name: 'Run', kind: 'function' },
        }]]]),
    };
    const keys = new Map<string, string>();
    indexSemanticEvidence(keys, files, evidence, coverage);
    const retained = new Map([...keys].map(([file, key]) => [file, [key]]));
    function affected(file: string, next = evidence, provider = coverage) {
        return indexSemanticEvidence(new Map(), files, next, provider, {
            retained, changed: new Set([file]),
        }).affectedSourceFiles;
    }
    assert.deepEqual(affected('other.go'), new Set(['other.go']));
    assert.deepEqual(affected('target.go'), new Set(['caller.go', 'target.go']));
    assert.deepEqual(affected('other.go', { ...evidence, occurrencesByFile: new Map() }), new Set(['caller.go', 'other.go']));
    assert.equal(affected('other.go', evidence, { ...coverage, status: 'unavailable' }), undefined);
    assert.equal(affected('other.go', evidence, { ...coverage, providerVersion: '2' })?.size, 3);
    retained.delete('caller.go');
    assert.deepEqual(affected('other.go'), new Set(['caller.go', 'other.go']));
});

test('a mixed sync keeps semantic keys independent of which evidence was loaded', () => {
    const retained = new Map([['main.go', ['d\0complete', 'd\0cbm:a']], ['app.ts', ['d\0complete']]]);
    const warm = inheritedSemanticKeys(retained);
    retained.delete('main.go');
    assert.deepEqual([...warm], [['main.go', 'd\0cbm:a']]);
    const next = new Map(warm);
    indexSemanticEvidence(next, [{ path: 'main.go' }], { language: 'go', occurrencesByFile: new Map() },
        { language: 'go', providerId: 'go', providerVersion: '1', status: 'unavailable', sourceFileCount: 1, analyzedSourceFileCount: 0 });
    assert.equal(next.size, 0);
    assert.equal(warm.size, 1);
});
