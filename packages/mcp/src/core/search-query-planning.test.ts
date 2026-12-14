import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSearchQueryPlan, parseSearchOperators } from './search-query-planning.js';

test('quoted must: value stays one literal token after unquoting', () => {
    const parsed = parseSearchOperators('must:"replace(tzinfo=None)" where is naive utc handling');
    assert.deepEqual(parsed.must, ['replace(tzinfo=None)']);
    assert.deepEqual(parsed.semanticQuery, 'where is naive utc handling');
});

test('quoted must: value with escaped quotes is unquoted without splitting', () => {
    const parsed = parseSearchOperators('must:"a \\"quoted\\" phrase" other');
    assert.deepEqual(parsed.must, ['a "quoted" phrase']);
});

test('multiple must: values remain separate tokens', () => {
    const parsed = parseSearchOperators('must:tzinfo must:None check');
    assert.deepEqual(parsed.must, ['tzinfo', 'None']);
});

test('wildcard-looking quoted must: values are treated literally, not as globs', () => {
    const parsed = parseSearchOperators('must:"replace(*, None)" caller');
    assert.deepEqual(parsed.must, ['replace(*, None)']);
    assert.equal(parsed.must[0].includes('*'), true);
    assert.equal(parsed.must[0].includes('('), true);
});

test('unquoted must: value with punctuation stays a single token', () => {
    const parsed = parseSearchOperators('must:replace(tzinfo=None)');
    assert.deepEqual(parsed.must, ['replace(tzinfo=None)']);
});

test('lang: aliases normalize through the canonical language registry', () => {
    assert.deepEqual(parseSearchOperators('lang:py worker').lang, ['python']);
    assert.deepEqual(parseSearchOperators('lang:python worker').lang, ['python']);
    assert.deepEqual(parseSearchOperators('lang:ts worker').lang, ['typescript']);
    assert.deepEqual(parseSearchOperators('lang:tsx worker').lang, ['typescript']);
    assert.equal(parseSearchOperators('lang:py').semanticQuery, 'python');
});

test('lang: preserves unregistered normalized values instead of guessing', () => {
    const parsed = parseSearchOperators('lang:NotARegisteredLanguage worker');
    assert.deepEqual(parsed.lang, ['notaregisteredlanguage']);
});

test('semantic words remain intact across the operator cutoff', () => {
    const query = 'frozen '.padEnd(191, ' ') + 'unknown-freshness-reuse benchmark';
    const parsed = parseSearchOperators(query);
    assert.equal(parsed.semanticQuery, 'frozen unknown-freshness-reuse benchmark');
});

test('operators starting before the cutoff consume their entire values', () => {
    const prefix = 'path:packages/mcp/src/core';
    const file = 'packages/mcp/src/core/search-exact-fast-path.ts';
    const exclusion = '-path:' + file;
    for (const end of [199, 200, 201]) {
        const query = prefix.padEnd(end - exclusion.length, ' ') + exclusion + ' runExactRegistryFastPath';
        const parsed = parseSearchOperators(query);
        assert.deepEqual(parsed.path, ['packages/mcp/src/core']);
        assert.deepEqual(parsed.excludePath, [file], query);
        assert.equal(parsed.semanticQuery, 'runExactRegistryFastPath');
    }
    const quoted = parseSearchOperators(' '.repeat(194) + 'must:"scope with -path:example" lang:ts target');
    assert.deepEqual(quoted.must, ['scope with -path:example']);
    assert.deepEqual(quoted.excludePath, []);
    assert.deepEqual(quoted.lang, []);
    assert.equal(quoted.semanticQuery, 'lang:ts target');
    const after = parseSearchOperators(prefix.padEnd(200, ' ') + exclusion + ' runExactRegistryFastPath');
    assert.deepEqual(after.excludePath, []);
    assert.equal(after.semanticQuery, exclusion + ' runExactRegistryFastPath');
});

test('operator-looking text in quotations is preserved as semantic input', () => {
    for (const quote of ['"', "'", '`']) {
        const quoted = quote + 'literal path:excerpt\n\nmust:example' + quote;
        const parsed = parseSearchOperators(quoted + ' -path:tests lookup');
        assert.deepEqual(parsed.path, []);
        assert.deepEqual(parsed.must, []);
        assert.deepEqual(parsed.excludePath, ['tests']);
        assert.equal(parsed.semanticQuery, quoted + ' lookup');
    }
    const afterBlankLine = parseSearchOperators('path:src topic\n\n-path:tests lookup');
    assert.deepEqual(afterBlankLine.path, ['src']);
    assert.deepEqual(afterBlankLine.excludePath, []);
    assert.equal(afterBlankLine.semanticQuery, 'topic\n-path:tests lookup');
});

test('query plans do not carry a numeric lexical relevance weight', () => {
    const parsed = parseSearchOperators('where is the search reranker order decided');
    const plan = buildSearchQueryPlan(parsed.semanticQuery, true, parsed);

    assert.equal('lexicalWeight' in plan, false);
});

test('single bare lowercase words skip reranking without changing intent', () => {
    const plan = buildSearchQueryPlan('satoriprobe', true);

    assert.equal(plan.rerankAllowed, false);
    assert.equal(plan.intent, 'uncertain');
});

test('two-word lowercase queries keep reranking enabled', () => {
    const plan = buildSearchQueryPlan('freshness checkpoint', true);

    assert.equal(plan.rerankAllowed, true);
});

test('query plans flag documentation-seeking queries', () => {
    assert.equal(buildSearchQueryPlan('where is trade veto documented', true).documentationSeeking, true);
    assert.equal(buildSearchQueryPlan('readme for the reranker contract', true).documentationSeeking, true);
    assert.equal(buildSearchQueryPlan('guide to index rebuilds', true).documentationSeeking, true);
});

test('query plans do not flag documentation-seeking for unrelated queries', () => {
    assert.equal(buildSearchQueryPlan('how does regime filtering gate entry decisions', true).documentationSeeking, false);
    assert.equal(buildSearchQueryPlan('who calls validate_order', true).documentationSeeking, false);
});

test('how-does behavioral questions request owner-oriented semantic expansion', () => {
    const plan = buildSearchQueryPlan(
        'how does the decision worker send board snapshots and reject late responses',
        true,
    );

    assert.equal(plan.behavioralOwnerSeeking, true);
    assert.equal(plan.documentationSeeking, false);
    assert.equal(plan.route.kind, 'conceptual');

    const documentationPlan = buildSearchQueryPlan(
        'how does the README explain deployment configuration',
        true,
    );
    assert.equal(documentationPlan.behavioralOwnerSeeking, false);
});

test('behavioral questions keep calls in when clauses out of reference intent', () => {
    const queries = [
        'where does useState schedule a re-render when you call the setter',
        'where does useState schedule a re-render when I call the setter',
        'where does React throw when a hook is called outside a component',
    ];
    for (const query of queries) {
        const plan = buildSearchQueryPlan(query, true);
        assert.equal(plan.referenceSeeking, false, query);
        assert.notEqual(plan.route.kind, 'references', query);
        assert.equal(plan.implementationSeeking, true, query);
        assert.equal(plan.referenceDirection, undefined, query);
    }
});

test('explicit reference questions retain reference routing and direction', () => {
    const cases = [
        ['who calls useState', 'callers'],
        ['what does dispatchSetState call', 'callees'],
        ['references to useState', 'callers'],
        ['where is useState called', 'both'],
        ['where is useState used', 'both'],
        ['where does dispatchSetState call scheduleUpdateOnFiber', undefined],
        ['where is useState called when rendering a component', 'both'],
        ['how does dispatchSetState call scheduleUpdateOnFiber when updating state', undefined],
    ] as const;
    for (const [query, direction] of cases) {
        const plan = buildSearchQueryPlan(query, true);
        assert.equal(plan.referenceSeeking, true, query);
        assert.equal(plan.route.kind, 'references', query);
        assert.equal(plan.referenceDirection, direction, query);
    }
});

test('a single bare lowercase word pins whole-term matches', () => {
    const cases = [
        ['uncertain', true],
        ['satoriprobeznwkinly', true],
        ['the', false],
        ['uncertain words', false],
    ] as const;
    for (const [query, pinned] of cases) {
        const plan = buildSearchQueryPlan(query, true);
        assert.equal(plan.exactMatchPinningEnabled, pinned, query);
    }
});

test('writer-seeking pin needs an identifier-shaped token, not a capitalised word', () => {
    const cases = [
        ['in the Go builder where is the vtable written', false],
        ['where does the C++ generator emit code for a table', false],
        ['where is the React fiber created', false],
        ['where is FlatBufferBuilder created', true],
        ['where is MAX_DEPTH updated', true],
        ['where does useState persist the hook', true],
    ] as const;
    for (const [query, pinned] of cases) {
        const plan = buildSearchQueryPlan(query, true);
        assert.equal(plan.writerSeeking, true, query);
        assert.equal(plan.exactMatchPinningEnabled, pinned, query);
    }
});

test('writer cues cannot pin an incidental identifier without a resolved query target', () => {
    for (const query of [
        'Find the production helper that maps non-ready tracked-root readiness states (requires_reindex, indexing, index_failed, not_indexed) into blocked search response envelopes with retryAfterMs and create hints.',
        'Which handler writes pending_count and retry_count to the worker summary?',
        'Where does the server create a response for a rejected request that includes retryAfterMs?',
    ]) {
        const plan = buildSearchQueryPlan(query, true);
        assert.equal(plan.writerSeeking, true, query);
        assert.equal(plan.exactIdentifierTarget, undefined, query);
        assert.equal(plan.rerankAllowed, true, query);
        assert.equal(plan.exactMatchPinningEnabled, false, query);
    }
});

test('capitalization alone in prose does not extract an implicit exactIdentifierTarget (A1)', () => {
    const proseQueries = [
        'Where is a JSON value moved out and replaced with null',
        'where does the JSON binding decode a request body into a Go struct',
        'where does Flask parse cookies',
        'where is the React fiber created',
        'where is Value replaced with null',
        'where are JSON and HTTP headers validated',
    ];
    for (const query of proseQueries) {
        const plan = buildSearchQueryPlan(query, true);
        assert.equal(plan.exactIdentifierTarget, undefined, query);
        assert.notEqual(plan.route.kind, 'ownership', query);
        assert.notEqual(plan.route.kind, 'exact_identifier', query);
        assert.equal(plan.rerankAllowed, true, query);
    }
});

test('a scoped ownership question does not bind the language name as a symbol', () => {
    const plan = buildSearchQueryPlan('In the Kotlin runtime, where is a buffer allocated?', true);
    assert.equal(plan.route.kind, 'ownership');
    assert.equal(plan.exactIdentifierTarget, undefined);
    assert.equal(plan.rerankAllowed, true);
});

test('intentional acronym, qualified, code-shaped, and explicit reference queries preserve exactIdentifierTarget (A1)', () => {
    const preserved = [
        ['JSON', 'JSON', 'exact_identifier', undefined],
        ['HTTP', 'HTTP', 'exact_identifier', undefined],
        ['callers of JSON', 'JSON', 'references', 'callers'],
        ['who calls JSON tests', 'JSON', 'references', 'callers'],
        ['callers of Foo tests', 'Foo', 'references', 'callers'],
        ['who calls JSON?', 'JSON', 'references', 'callers'],
        ['what does JSON call', 'JSON', 'references', 'callees'],
        ['references to HTTP', 'HTTP', 'references', 'callers'],
        ['where is JSON called', 'JSON', 'references', 'both'],
        ['who owns JSON', 'JSON', 'ownership', undefined],
        ['where is JSON.parse called', 'JSON.parse', 'references', 'both'],
        ['where is JSON.parse implemented', 'JSON.parse', 'ownership', undefined],
        ['where is Value::take implemented', 'Value::take', 'ownership', undefined],
        ['where is FlatBufferBuilder created', 'FlatBufferBuilder', 'ownership', undefined],
        ['where is MAX_DEPTH updated', 'MAX_DEPTH', 'ownership', undefined],
        ['where is snake_case_fn handled', 'snake_case_fn', 'ownership', undefined],
        ['In Flask where is rankCandidates handled', 'rankCandidates', 'ownership', undefined],
    ] as const;
    for (const [query, expectedTarget, expectedRoute, expectedDirection] of preserved) {
        const plan = buildSearchQueryPlan(query, true);
        assert.equal(plan.exactIdentifierTarget, expectedTarget, query);
        assert.equal(plan.route.kind, expectedRoute, query);
        assert.equal(plan.referenceDirection, expectedDirection, query);
    }

    // Long multi-concept behavioral questions mentioning one code-shaped subject
    // must reach normal behavioral retrieval instead of exact-registry shortcutting.
    const behavioralSubjectQueries = [
        'Where is a CreateDecision RPC request encoded into array wire format along with the proof byte offset?',
        'Where is a Gemini countTokens request path and JSON payload encoded for Build proxy calls?',
    ];
    for (const query of behavioralSubjectQueries) {
        const plan = buildSearchQueryPlan(query, true);
        assert.equal(plan.exactIdentifierTarget, undefined, query);
        assert.notEqual(plan.route.kind, 'ownership', query);
    }

    // Multiple plausible code identifiers stay ambiguous (no single exact target).
    const multiCode = buildSearchQueryPlan('where is parseJSON or stringifyJSON handled', true);
    assert.equal(multiCode.exactIdentifierTarget, undefined);
    const multiAcronymRef = buildSearchQueryPlan('callers of JSON and HTTP', true);
    assert.equal(multiAcronymRef.exactIdentifierTarget, undefined);

    // Quoted literals and operator-scoped acronym lookups stay intact.
    const quoted = buildSearchQueryPlan('"JSON" value moved out', true);
    assert.equal(quoted.route.kind, 'literal');
    const opScoped = parseSearchOperators('path:src/json.rs JSON');
    const opPlan = buildSearchQueryPlan(opScoped.semanticQuery, true, opScoped);
    assert.equal(opPlan.exactIdentifierTarget, 'JSON');
    assert.equal(opPlan.route.kind, 'exact_path');
});
