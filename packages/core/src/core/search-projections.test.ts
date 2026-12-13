import assert from 'node:assert/strict';
import test from 'node:test';
import type { CodeChunk } from '../language-analysis';
import {
    buildSearchProjections,
    EMBEDDING_PROJECTION_VERSION,
    LEXICAL_PROJECTION_VERSION,
} from './search-projections';

test('buildSearchProjections produces byte-stable text from canonical chunk inputs', () => {
    const chunk: CodeChunk = {
        content: 'export function parseHTTPResponse(raw_value: string): ResultType {\n  return decode(raw_value);\n}',
        metadata: {
            startLine: 10,
            endLine: 12,
            language: 'typescript',
            symbolKind: 'function',
            symbolLabel: 'Parser.parseHTTPResponse',
            breadcrumbs: ['Parser', 'parseHTTPResponse'],
            symbolId: 'ignored-identity-field',
            ownerSymbolInstanceId: 'ignored-relationship-field',
        },
    };

    const first = buildSearchProjections({ chunk, relativePath: 'src/http/parser_utils.ts' });
    const second = buildSearchProjections({
        chunk: {
            content: chunk.content,
            metadata: {
                ...chunk.metadata,
                breadcrumbs: [...(chunk.metadata.breadcrumbs ?? [])],
            },
        },
        relativePath: 'src/http/parser_utils.ts',
    });

    assert.deepEqual(first, second);
    assert.equal(first.embeddingVersion, EMBEDDING_PROJECTION_VERSION);
    assert.equal(first.lexicalVersion, LEXICAL_PROJECTION_VERSION);
    const metadata = '{"path":"src/http/parser_utils.ts","language":"typescript","symbolKind":"function","symbolLabel":"Parser.parseHTTPResponse","breadcrumbs":["Parser","parseHTTPResponse"]}';
    assert.equal(first.embeddingText, [
        'search-identity:',
        'path:"src/http/parser_utils.ts"',
        'language:"typescript"',
        'symbol-kind:"function"',
        'symbol:"Parser.parseHTTPResponse"',
        'symbol-terms:"parse HTTP Response"',
        'breadcrumbs:["Parser","parseHTTPResponse"]',
        `content:${chunk.content.length}`,
        chunk.content,
    ].join('\n'));
    assert.equal(first.lexicalText, [
        `content:${chunk.content.length}`,
        chunk.content,
        `metadata:${metadata}`,
        'identifier-components:["parser","utils","parse","HTTP","Response","raw","value","Result","Type"]',
        'identifier-aliases:["Pars","Parse","parseHTTPResponse","pars","Resp","Respo","Respon","Respons","rawvalue","valu","ResultType","Resu","Resul"]',
    ].join('\n'));
    assert.ok(!first.embeddingText.includes('ignored-identity-field'));
    assert.ok(!first.lexicalText.includes('ignored-relationship-field'));
});

test('buildSearchProjections enriches embedding and lexical text with leadingDocSummary without mutating chunk content', () => {
    const chunk: CodeChunk = {
        content: 'pub fn take(&mut self) -> Value { mem::replace(self, Value::Null) }',
        metadata: {
            startLine: 5,
            endLine: 5,
            language: 'rust',
            symbolKind: 'method',
            symbolLabel: 'Value::take',
        },
    };
    const withoutDoc = buildSearchProjections({ chunk, relativePath: 'src/value.rs' });
    const withEmptyDoc = buildSearchProjections({ chunk, relativePath: 'src/value.rs', leadingDocSummary: '   ' });
    assert.deepEqual(withEmptyDoc, withoutDoc);

    const summary = 'Removes the storedJsonValue and replaces it with null.';
    const withDoc = buildSearchProjections({ chunk, relativePath: 'src/value.rs', leadingDocSummary: summary });
    assert.equal(chunk.content, 'pub fn take(&mut self) -> Value { mem::replace(self, Value::Null) }');
    assert.ok(withDoc.embeddingText.includes(`doc:${summary.length}\n${summary}\ncontent:${chunk.content.length}\n${chunk.content}`));
    assert.ok(withDoc.lexicalText.includes(`content:${chunk.content.length}\n${chunk.content}\ndoc:${summary.length}\n${summary}\nmetadata:`));
    assert.ok(withDoc.lexicalText.includes('"stored"'));
    assert.ok(withDoc.lexicalText.includes('"Json"'));
});

test('buildSearchProjections preserves byte-equivalent output when leadingDocSummary is omitted and enriches when provided', () => {
    const chunk: CodeChunk = {
        content: 'pub fn take(&mut self) -> Value { Value::Null }',
        metadata: {
            startLine: 10,
            endLine: 10,
            language: 'rust',
            symbolKind: 'function',
            symbolLabel: 'Value::take',
        },
    };
    const baseline = buildSearchProjections({ chunk, relativePath: 'src/value.rs' });
    const emptySummary = buildSearchProjections({ chunk, relativePath: 'src/value.rs', leadingDocSummary: '   \n  ' });
    assert.deepEqual(emptySummary, baseline);

    const docSummary = 'Removes the stored value and replaces it with null.\nPreserves UTF-8 multibyte text: 日本語.';
    const enriched = buildSearchProjections({
        chunk,
        relativePath: 'src/value.rs',
        leadingDocSummary: docSummary,
    });
    assert.equal(enriched.embeddingVersion, EMBEDDING_PROJECTION_VERSION);
    assert.equal(enriched.lexicalVersion, LEXICAL_PROJECTION_VERSION);
    assert.match(enriched.embeddingText, /doc:\d+\nRemoves the stored value and replaces it with null\./);
    assert.match(enriched.lexicalText, /doc:\d+\nRemoves the stored value and replaces it with null\./);
    assert.ok(enriched.embeddingText.includes('日本語'));
    assert.ok(enriched.lexicalText.includes('日本語'));
});

test('buildSearchProjections preserves original source and identifiers in lexical text', () => {
    const content = 'const snake_case = camelCaseIdentifier + HTTPServer2;';
    const projections = buildSearchProjections({
        relativePath: 'src/example.ts',
        chunk: {
            content,
            metadata: { startLine: 1, endLine: 1 },
        },
    });

    assert.ok(projections.lexicalText.startsWith(`content:${content.length}\n${content}\n`));
    assert.ok(projections.lexicalText.includes('snake_case'));
    assert.ok(projections.lexicalText.includes('camelCaseIdentifier'));
    assert.ok(projections.lexicalText.includes('HTTPServer2'));
    assert.ok(projections.lexicalText.includes(
        'identifier-components:["snake","case","camel","Case","Identifier","HTTP","Server2"]\n',
    ));
});

test('buildSearchProjections rejects noncanonical relative paths deterministically', () => {
    const chunk: CodeChunk = {
        content: 'const value = true;',
        metadata: { startLine: 1, endLine: 1 },
    };
    for (const relativePath of [
        '',
        './src/value.ts',
        '../src/value.ts',
        '/src/value.ts',
        'C:/src/value.ts',
        'src\\value.ts',
        'src//value.ts',
    ]) {
        assert.throws(
            () => buildSearchProjections({ chunk, relativePath }),
            /canonical repository-relative path/,
            relativePath,
        );
    }
});

test('buildSearchProjections serializes newline-bearing metadata without collisions', () => {
    const content = 'const value = true;';
    const pathWithHeaderText = buildSearchProjections({
        relativePath: 'a\nlanguage: typescript',
        chunk: { content, metadata: { startLine: 1, endLine: 1 } },
    });
    const separateLanguage = buildSearchProjections({
        relativePath: 'a',
        chunk: {
            content,
            metadata: { startLine: 1, endLine: 1, language: 'typescript' },
        },
    });

    assert.notEqual(pathWithHeaderText.embeddingText, separateLanguage.embeddingText);
    assert.notEqual(pathWithHeaderText.lexicalText, separateLanguage.lexicalText);
    assert.match(pathWithHeaderText.embeddingText, /path:"a\\nlanguage: typescript"/);
});

// Reference copy of the uncached identifier helpers. The projection memoizes
// splitting per chunk and must publish exactly what these produce.
const referenceTokenPattern = /[\p{L}\p{N}_$]+/gu;
function referenceSplit(token: string): string[] {
    return token
        .replace(/([\p{Ll}\p{N}])([\p{Lu}])/gu, '$1 $2')
        .replace(/([\p{Lu}])([\p{Lu}][\p{Ll}])/gu, '$1 $2')
        .split(/[_$\s]+/u)
        .filter(Boolean);
}
function referenceAdditiveTerms(values: readonly string[]): string[] {
    const terms = new Set<string>();
    for (const value of values) {
        for (const token of value.match(referenceTokenPattern) ?? []) {
            for (const component of referenceSplit(token)) if (component !== token) terms.add(component);
        }
    }
    return [...terms];
}
function referenceAliases(identityValues: readonly string[], content: string): string[] {
    const aliases = new Set<string>();
    const add = (token: string): void => {
        const components = referenceSplit(token);
        if (components.length > 1) aliases.add(components.join(''));
        for (const component of components) {
            for (let length = 4; length < component.length; length++) aliases.add(component.slice(0, length));
        }
    };
    for (const value of identityValues) for (const token of value.match(referenceTokenPattern) ?? []) add(token);
    for (const token of content.match(referenceTokenPattern) ?? []) if (referenceSplit(token).length > 1) add(token);
    return [...aliases];
}

test('buildSearchProjections memoized splitting matches the uncached identifier helpers', () => {
    const fixtures: Array<{ content: string; symbolLabel?: string; breadcrumbs?: string[]; path: string }> = [
        // Repeated tokens, same-length distinct tokens, and case-only variants.
        { content: 'fooBar foobar FooBar fooBaz fooBar FOO_BAR fooBar', symbolLabel: 'fooBar', breadcrumbs: ['FooBar'], path: 'a/foo_bar.ts' },
        { content: 'HTTPServer_v2 parseHTTPResponse utf8Decode $scope __proto__ a$b$c', symbolLabel: 'HTTPServer_v2', path: 'src/HTTPServer.ts' },
        { content: 'ÄpfelBaum café_au_lait naïveCase ΔeltaValue 東京Tower ÄpfelBaum', symbolLabel: 'ÄpfelBaum', breadcrumbs: ['naïveCase'], path: 'unicode/ÄpfelBaum.java' },
        { content: '', path: 'empty.c' },
        { content: 'plain words only here and here', breadcrumbs: [], path: 'notes.md' },
    ];
    for (const fixture of fixtures) {
        const chunk: CodeChunk = {
            content: fixture.content,
            metadata: {
                startLine: 1,
                endLine: 1,
                language: 'typescript',
                ...(fixture.symbolLabel ? { symbolLabel: fixture.symbolLabel } : {}),
                ...(fixture.breadcrumbs ? { breadcrumbs: fixture.breadcrumbs } : {}),
            },
        };
        const projection = buildSearchProjections({ chunk, relativePath: fixture.path });
        const identity = [fixture.symbolLabel ?? '', ...(fixture.breadcrumbs ?? [])];
        const lexicalJson = (label: string): unknown =>
            JSON.parse(new RegExp(`\\n${label}:(.*)$`, 'm').exec(projection.lexicalText)?.[1] ?? 'null');
        assert.deepEqual(
            lexicalJson('identifier-components'),
            referenceAdditiveTerms([fixture.path, 'typescript', ...identity.filter(Boolean), fixture.content]),
            fixture.path,
        );
        assert.deepEqual(lexicalJson('identifier-aliases'), referenceAliases(identity, fixture.content), fixture.path);
        const symbolTerms = referenceAdditiveTerms(identity);
        const embeddedTerms = /\nsymbol-terms:(.*)\n/.exec(projection.embeddingText)?.[1];
        assert.equal(embeddedTerms, symbolTerms.length ? JSON.stringify(symbolTerms.join(' ')) : undefined, fixture.path);
    }
});
