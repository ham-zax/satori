import test from 'node:test';
import assert from 'node:assert/strict';
import {
    serializeLanceDbFilter,
    validateVectorFilter,
} from './filters';

test('LanceDB filter serialization escapes SQL literals and keeps the field allowlist', () => {
    assert.equal(
        serializeLanceDbFilter({
            kind: 'and',
            operands: [
                {
                    kind: 'comparison',
                    field: 'relativePath',
                    operator: 'eq',
                    value: "src/O'Brien.ts' OR 1=1 --",
                },
                {
                    kind: 'in',
                    field: 'fileExtension',
                    values: ['.ts', '.tsx'],
                },
            ],
        }),
        "(relativePath = 'src/O''Brien.ts'' OR 1=1 --') AND (fileExtension IN ('.ts', '.tsx'))",
    );
});

test('vector filter validation rejects unsupported runtime shapes', () => {
    const invalidFilters: unknown[] = [
        { kind: 'comparison', field: 'language', operator: 'eq', value: 'typescript' },
        { kind: 'comparison', field: 'relativePath', operator: 'contains', value: 'src' },
        { kind: 'comparison', field: 'relativePath', operator: 'eq', value: 1 },
        { kind: 'in', field: 'id', values: [] },
        { kind: 'and', operands: [] },
        { kind: 'or', operands: [] },
    ];
    for (const filter of invalidFilters) {
        assert.throws(() => validateVectorFilter(filter), /Vector|Unsupported/);
    }
});

test('vector filter validation bounds recursive input', () => {
    let filter: unknown = {
        kind: 'comparison',
        field: 'id',
        operator: 'eq',
        value: 'chunk-1',
    };
    for (let depth = 0; depth < 16; depth++) {
        filter = { kind: 'and', operands: [filter] };
    }
    assert.throws(() => validateVectorFilter(filter), /maximum depth/);
});

test('vector filter validation returns an immutable canonical copy', () => {
    const source = {
        kind: 'in' as const,
        field: 'id' as const,
        values: ['chunk-1'],
    };
    const validated = validateVectorFilter(source);

    source.values.push('chunk-2');
    assert.deepEqual(validated, {
        kind: 'in',
        field: 'id',
        values: ['chunk-1'],
    });
    assert.equal(Object.isFrozen(validated), true);
    assert.equal(validated.kind === 'in' && Object.isFrozen(validated.values), true);
});
