import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { gradeAnswer, median, parseAnswer, summarize } from './run.mjs';
import { comparison } from './site.mjs';

const acceptable = [{ pathRegex: '^src/app\\.py$', symbolRegex: '^make_response$' }];

test('an answer passes only with the right file and the right symbol', () => {
    assert.equal(gradeAnswer({ file: './src/app.py', symbol: 'Flask.make_response()' }, acceptable), true);
    assert.equal(gradeAnswer({ file: 'src/app.py', symbol: 'finalize_request' }, acceptable), false);
    assert.equal(gradeAnswer({ file: 'src/helpers.py', symbol: 'make_response' }, acceptable), false);
    assert.equal(gradeAnswer(null, acceptable), false);
});

test('the last JSON line is the answer', () => {
    assert.deepEqual(parseAnswer('First {"file":"a","symbol":"b"}\nThen {"file":"c","symbol":"d"}'), { file: 'c', symbol: 'd' });
    assert.equal(parseAnswer('no answer'), null);
});

test('summaries keep the arms apart and count failures', () => {
    const run = (arm, pass, calls) => ({ arm, pass, calls, inputTokens: calls * 10, ms: calls * 1000 });
    const summary = summarize([run('native', false, 9), run('native', true, 3), run('satori', true, 2), run('satori', true, 4)]);
    assert.deepEqual([summary.native.passed, summary.native.runs, summary.native.toolCalls], [1, 2, 6]);
    assert.deepEqual([summary.satori.passed, summary.satori.runs, summary.satori.toolCalls], [2, 2, 3]);
    assert.equal(median([3, 1, 2]), 2);
});

test('questions are unique, pinned, and have valid keys', () => {
    const { repos } = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'questions.json'), 'utf8'));
    const ids = repos.flatMap((repo) => repo.questions.map((question) => question.id));
    assert.equal(new Set(ids).size, ids.length);
    for (const repo of repos) {
        assert.match(repo.commit, /^[0-9a-f]{40}$/);
        for (const question of repo.questions) {
            assert.ok(question.acceptable.length > 0);
            for (const key of question.acceptable) { new RegExp(key.pathRegex); new RegExp(key.symbolRegex); }
        }
    }
});

test('the site says so when Satori does worse, and never rounds a tie into a win', () => {
    const words = ['fewer', 'more'];
    assert.deepEqual(comparison(3, 13, words), { value: '4.3\u00d7', word: 'fewer' });
    assert.deepEqual(comparison(13, 3, words), { value: '4.3\u00d7', word: 'more' });
    assert.deepEqual(comparison(80, 100, words), { value: '20%', word: 'fewer' });
    assert.deepEqual(comparison(120, 100, words), { value: '20%', word: 'more' });
    assert.deepEqual(comparison(5, 5, words), { value: '0%', word: 'difference' });
});
