import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { parseGrammarCases } from './cbm-grammar-cases.mts';
import { CBM_LANGUAGE_MAP_COMMIT } from '../packages/core/src/languages/cbm-language-map';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cbm = path.resolve(process.argv[2]);
const commit = CBM_LANGUAGE_MAP_COMMIT;
const source = (name: string) => execFileSync('git', ['show', commit + ':' + name], { cwd: cbm, encoding: 'utf8' });
const table = source('tests/test_grammar_regression.c');
const cases = parseGrammarCases(table);
const rows = table.slice(table.indexOf('CBM_GRAMMAR_CASES[] = {')).split('\n};')[0];
if (cases.length !== rows.match(/\bCBM_LANG_\w+\b/g)?.length) throw new Error('Incomplete CBM grammar fixture import');
// These entries have language specs but no row in CBM_GRAMMAR_CASES.
const additional = [
    { language: 'OBJECTSCRIPT_ROUTINE', path: 'demo.mac', src: 'ROUTINE demo\nMain()\n quit\n' },
    { language: 'OBJECTSCRIPT_UDL', path: 'Demo.cls', src: 'Class Demo.Example Extends %RegisteredObject\n{\nMethod Run() {}\n}\n' },
    { language: 'OPENAPI', path: 'openapi.json', src: '{"openapi":"3.0.0","paths":{}}' },
];
for (const sample of additional) {
    if (!cases.some(row => row.language === sample.language)) {
        cases.push({ ...sample, name: sample.language, minimum: 0, expected: [] });
    }
}
const fixture = { commit, cases };
fs.writeFileSync(path.join(root, 'scripts/cbm-grammar-fixtures.json'), JSON.stringify(fixture, null, 2) + '\n');

const grammars = 'internal/cbm/vendored/grammars';
const licenses = execFileSync('git', ['ls-tree', '-r', '--name-only', commit, '--', grammars],
    { cwd: cbm, encoding: 'utf8' }).split('\n').filter(file => /\/(LICENSE|COPYING|NOTICE)(\..*)?$/.test(file));
const notices = ['LICENSE', 'internal/cbm/vendored/ts_runtime/LICENSE', 'internal/cbm/vendored/verstable/LICENSE',
    'vendored/xxhash/LICENSE', ...licenses];
const text = ['https://github.com/DeusData/codebase-memory-mcp/tree/' + commit,
    ...notices.map(file => file + '\n\n' + source(file).trim().replace(/[ \t]+$/gm, ''))].join('\n\n');
fs.writeFileSync(path.join(root, 'packages/cbm-extractors/assets/THIRD_PARTY_NOTICES.txt'), text + '\n');
fs.writeFileSync(path.join(root, 'packages/cbm-extractors/maintainer-assets/THIRD_PARTY_NOTICES.txt'), text + '\n');
