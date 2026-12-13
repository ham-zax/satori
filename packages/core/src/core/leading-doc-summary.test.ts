import assert from 'node:assert/strict';
import test from 'node:test';
import type { CodeChunk } from '../language-analysis';
import type { SymbolRecord } from '../symbols';
import {
    extractLeadingDocSummary,
    MAX_LEADING_DOC_CHARS,
    MAX_LEADING_DOC_LINES,
} from './leading-doc-summary';

function makeSymbol(overrides: Partial<SymbolRecord> & { startLine: number; endLine: number; startByte?: number; endByte?: number }): SymbolRecord {
    const { startLine, endLine, startByte, endByte, ...rest } = overrides;
    return {
        symbolKey: rest.symbolKey ?? `sym:${rest.name ?? 'fn'}:${startLine}`,
        symbolInstanceId: rest.symbolInstanceId ?? `inst:${rest.name ?? 'fn'}:${startLine}`,
        language: rest.language ?? 'rust',
        kind: rest.kind ?? 'function',
        name: rest.name ?? 'take',
        qualifiedName: rest.qualifiedName ?? 'Value::take',
        label: rest.label ?? 'method take',
        file: rest.file ?? 'src/value.rs',
        span: { startLine, endLine, startByte, endByte },
        parentQualifiedNamePath: rest.parentQualifiedNamePath ?? [],
        fileHash: rest.fileHash ?? 'hash',
        extractorVersion: rest.extractorVersion ?? 'v1',
        ...rest,
    };
}

function makeChunk(content: string, startLine: number, endLine: number, language = 'rust', startByte?: number, endByte?: number): CodeChunk {
    return {
        content,
        metadata: { startLine, endLine, startByte, endByte, language },
    };
}

test('extracts Rust /// doc across attributes and rejects //! and /*! module docs', () => {
    const source = [
        '//! Crate-level documentation for value module.',
        '/*! Block module docs. */',
        'pub fn first() {}',
        '',
        '/// Removes the stored value and replaces it with null.',
        '///',
        '/// # Examples',
        '/// ```',
        '/// let v = val.take();',
        '/// ```',
        '/// # Panics',
        '/// Never panics.',
        '#[inline]',
        '#[must_use]',
        'pub fn take(&mut self) -> Value {',
        '    mem::replace(self, Value::Null)',
        '}',
    ].join('\n');
    const sourceLines = source.split(/\r?\n/);
    const first = makeSymbol({ name: 'first', startLine: 3, endLine: 3 });
    const take = makeSymbol({ name: 'take', kind: 'method', startLine: 15, endLine: 17 });
    const declarationEnds = new Set([first.span.endLine, take.span.endLine]);

    assert.equal(
        extractLeadingDocSummary({
            sourceLines,
            chunk: makeChunk('pub fn first() {}', 3, 3),
            owner: first,
            declarationEnds,
        }),
        undefined,
        'Rust inner/module docs must never attach to the next symbol',
    );

    const summary = extractLeadingDocSummary({
        sourceLines,
        chunk: makeChunk('pub fn take(&mut self) -> Value {\n    mem::replace(self, Value::Null)\n}', 15, 17),
        owner: take,
        declarationEnds,
    });
    assert.equal(summary, 'Removes the stored value and replaces it with null.\n# Panics\nNever panics.');
});

test('handles Go leading comments, skips //go: directives and copyright headers, stops at blank lines', () => {
    const source = [
        '// Copyright (c) 2026 Example Corp. All rights reserved.',
        '// Licensed under the MIT License.',
        'func init() {}',
        '',
        '// Unrelated comment above blank line.',
        '',
        '// ServeHTTP dispatches incoming HTTP requests',
        '// to the matched route handler.',
        '//go:noinline',
        'func (e *Engine) ServeHTTP(w ResponseWriter, r *Request) {}',
    ].join('\n');
    const sourceLines = source.split(/\r?\n/);
    const initSym = makeSymbol({ name: 'init', language: 'go', startLine: 3, endLine: 3 });
    const serveSym = makeSymbol({ name: 'ServeHTTP', kind: 'method', language: 'go', startLine: 10, endLine: 10 });

    assert.equal(
        extractLeadingDocSummary({
            sourceLines,
            chunk: makeChunk('func init() {}', 3, 3, 'go'),
            owner: initSym,
            declarationEnds: new Set([initSym, serveSym].map(s => s.span.endLine)),
        }),
        undefined,
        'license headers must be excluded',
    );

    assert.equal(
        extractLeadingDocSummary({
            sourceLines,
            chunk: makeChunk('func (e *Engine) ServeHTTP(w ResponseWriter, r *Request) {}', 10, 10, 'go'),
            owner: serveSym,
            declarationEnds: new Set([initSym, serveSym].map(s => s.span.endLine)),
        }),
        'ServeHTTP dispatches incoming HTTP requests\nto the matched route handler.',
    );
});

test('handles TypeScript JSDoc across decorators and excludes decorative banners and license blocks', () => {
    const source = [
        '/*! SPDX-License-Identifier: Apache-2.0 */',
        'export class Ignored {}',
        '',
        '/**',
        ' * ========================================',
        ' * Resolves the active session token.',
        ' * ```ts',
        ' * resolveSession(ctx);',
        ' * ```',
        ' */',
        '@Memoize()',
        'export function resolveSession() { return 1; }',
    ].join('\n');
    const sourceLines = source.split(/\r?\n/);
    const ignored = makeSymbol({ name: 'Ignored', kind: 'class', language: 'typescript', startLine: 2, endLine: 2 });
    const resolve = makeSymbol({ name: 'resolveSession', kind: 'function', language: 'typescript', startLine: 12, endLine: 12 });

    assert.equal(
        extractLeadingDocSummary({
            sourceLines,
            chunk: makeChunk('export class Ignored {}', 2, 2, 'typescript'),
            owner: ignored,
            declarationEnds: new Set([ignored, resolve].map(s => s.span.endLine)),
        }),
        undefined,
    );
    assert.equal(
        extractLeadingDocSummary({
            sourceLines,
            chunk: makeChunk('export function resolveSession() { return 1; }', 12, 12, 'typescript'),
            owner: resolve,
            declarationEnds: new Set([ignored, resolve].map(s => s.span.endLine)),
        }),
        'Resolves the active session token.',
    );
});

test('never duplicates Python docstrings or attaches trailing comments from previous declarations', () => {
    const source = [
        'def first(): pass  # trailing comment on previous decl',
        'def second():',
        '    """Compute the digest."""',
        '    return 1',
        '',
        '# Compute the digest.',
        '@staticmethod',
        'def third():',
        '    """Compute the digest."""',
        '    return 2',
    ].join('\n');
    const sourceLines = source.split(/\r?\n/);
    const first = makeSymbol({ name: 'first', language: 'python', startLine: 1, endLine: 1 });
    const second = makeSymbol({ name: 'second', language: 'python', startLine: 2, endLine: 4 });
    const third = makeSymbol({ name: 'third', language: 'python', startLine: 8, endLine: 10 });
    const declarationEnds = new Set([first, second, third].map(s => s.span.endLine));

    assert.equal(
        extractLeadingDocSummary({
            sourceLines,
            chunk: makeChunk('def second():\n    """Compute the digest."""\n    return 1', 2, 4, 'python'),
            owner: second,
            declarationEnds,
        }),
        undefined,
    );
    assert.equal(
        extractLeadingDocSummary({
            sourceLines,
            chunk: makeChunk('def third():\n    """Compute the digest."""\n    return 2', 8, 10, 'python'),
            owner: third,
            declarationEnds,
        }),
        undefined,
        'must not duplicate text already present inside chunk content',
    );
});

test('bounds lines and chars with Unicode-safe truncation, CRLF parity, multilingual text, and deterministic multi-chunk behavior', () => {
    const longEmoji = `/// ${'a'.repeat(MAX_LEADING_DOC_CHARS - 1)}😀tail`;
    const emojiLines = [longEmoji, 'pub fn f() {}'];
    const sym = makeSymbol({ name: 'f', startLine: 2, endLine: 2, startByte: 100, endByte: 200 });
    const truncated = extractLeadingDocSummary({
        sourceLines: emojiLines,
        chunk: makeChunk('pub fn f() {}', 2, 2, 'rust', 100, 150),
        owner: sym,
        declarationEnds: new Set([sym.span.endLine]),
    });
    assert.ok(truncated);
    assert.ok(truncated.length <= MAX_LEADING_DOC_CHARS);
    // Must not end with an unpaired high surrogate.
    const lastCode = truncated.charCodeAt(truncated.length - 1);
    assert.ok(!(lastCode >= 0xd800 && lastCode <= 0xdbff));

    // Continuation chunk of the same owner must return undefined regardless of call order.
    const continuation = extractLeadingDocSummary({
        sourceLines: emojiLines,
        chunk: makeChunk('continuation body', 3, 5, 'rust', 150, 200),
        owner: sym,
        declarationEnds: new Set([sym.span.endLine]),
    });
    assert.equal(continuation, undefined);

    // Max 6 lines and CRLF === LF parity with multilingual text.
    const lf = [
        '/// 日本語のドキュメント 1',
        '/// التوثيق العربي 2',
        '/// Line 3',
        '/// Line 4',
        '/// Line 5',
        '/// Line 6',
        '/// Line 7 should be dropped',
        'pub fn multi() {}',
    ].join('\n');
    const crlf = lf.replace(/\n/g, '\r\n');
    const multiSym = makeSymbol({ name: 'multi', startLine: 8, endLine: 8 });
    const fromLf = extractLeadingDocSummary({
        sourceLines: lf.split(/\r?\n/),
        chunk: makeChunk('pub fn multi() {}', 8, 8),
        owner: multiSym,
        declarationEnds: new Set([multiSym.span.endLine]),
    });
    const fromCrlf = extractLeadingDocSummary({
        sourceLines: crlf.split(/\r?\n/),
        chunk: makeChunk('pub fn multi() {}', 8, 8),
        owner: multiSym,
        declarationEnds: new Set([multiSym.span.endLine]),
    });
    assert.equal(fromLf, fromCrlf);
    assert.equal(fromLf?.split('\n').length, MAX_LEADING_DOC_LINES);
    assert.ok(fromLf?.includes('日本語のドキュメント 1'));
    assert.ok(fromLf?.includes('التوثيق العربي 2'));
    assert.ok(!fromLf?.includes('Line 7'));
});

test('abstains on section banners and mixed code/comment lines above a declaration', () => {
    const owner = makeSymbol({ name: 'read', startLine: 2, endLine: 2 });
    for (const line of ['// ------- Credential redaction -------', '/* previous */ doWork(); /* note */', '//// divider']) {
        assert.equal(extractLeadingDocSummary({
            sourceLines: [line, 'fn read() {}'],
            chunk: makeChunk('fn read() {}', 2, 2),
            owner, declarationEnds: new Set([owner.span.endLine]),
        }), undefined, line);
    }
});
