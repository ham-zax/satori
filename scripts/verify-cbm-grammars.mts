// Run with --liftoff-only so checking every grammar does not launch hundreds
// of optimizing compiler jobs. This is CBM's grammar floor, not a precision score.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CBM_LANGUAGE_MAP, CBM_LANGUAGE_MAP_COMMIT, SATORI_EXTENSION_SPLITS } from '../packages/core/src/languages/cbm-language-map';
import { cbmExtractorHost } from '../packages/core/src/language-analysis/cbm-extractor-host';
import { createLanguageAnalysisService } from '../packages/core/src/language-analysis/service';
import { detectLanguageId, isLanguageCapabilitySupportedForLanguage } from '../packages/core/src/language/registry';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'packages/cbm-extractors/maintainer-manifest.json'), 'utf8'));
const fixtures = JSON.parse(fs.readFileSync(path.join(root, 'scripts/cbm-grammar-fixtures.json'), 'utf8'));
if (manifest.cbmCommit !== CBM_LANGUAGE_MAP_COMMIT || fixtures.commit !== CBM_LANGUAGE_MAP_COMMIT) {
    throw new Error('Grammar fixture, build and language map pins do not agree');
}
const productionHost = cbmExtractorHost();
const maintainerHost = cbmExtractorHost(path.join(root, 'packages/cbm-extractors/maintainer-assets'));
// Grammar fixtures cover the full maintainer corpus: promoted languages
// extract from the production package, qualification-only languages from
// maintainer-assets. Production has no fallback into the maintainer tree.
const host = {
    supports: (language: string) => productionHost.supports(language) || maintainerHost.supports(language),
    extractInProcess: (language: string, relativePath: string, source: string) => (
        productionHost.supports(language) ? productionHost : maintainerHost
    ).extractInProcess(language, relativePath, source),
};
const service = createLanguageAnalysisService();
const failures: string[] = [];
const routing: string[] = [];
let checked = 0;
let named = 0;
let dedicated = 0;
const active = CBM_LANGUAGE_MAP.filter(row => row.grammarFactory);
const covered = new Set<string>();
const routes = new Set<string>();
const symbolRoutes = new Set<string>();
for (const row of active) {
    const id = row.satoriLanguageId;
    if (!id) {
        failures.push(row.cbmLanguage + ': missing language route');
        continue;
    }
    // CBM tests explicitly select a grammar, sometimes using a generic filename.
    // Check its actual path catalog independently of those example paths.
    const paths = [
        ...row.filenames.map(file => ({ file, expected: id })),
        ...row.extensions.map(ext => ({ file: 'example' + ext, expected: SATORI_EXTENSION_SPLITS[ext] ?? id })),
    ];
    for (const { file, expected } of paths) {
        const actual = detectLanguageId(file, '');
        if (actual !== expected) failures.push(row.cbmLanguage + ': ' + file + ' routed to ' + actual + ', expected ' + expected);
        if (actual === id) routes.add(row.cbmLanguage);
    }
    const hasSymbols = isLanguageCapabilitySupportedForLanguage(id, 'symbols');
    if (hasSymbols) symbolRoutes.add(id);
    const cases = fixtures.cases.filter((test: { language: string }) => test.language === row.cbmLanguage);
    if (!cases.length) failures.push(row.cbmLanguage + ': no grammar fixture');
    for (const test of cases) {
        const detected = detectLanguageId(test.path, test.src);
        if (detected !== id) routing.push(row.cbmLanguage + ': ' + test.path + ' routed to ' + detected);
        let definitions;
        if (host.supports(id)) {
            definitions = await host.extractInProcess(id, test.path, test.src);
            // The raw extractor can work even when normal indexing falls back to text.
            if (hasSymbols && test.minimum > 0) {
                const result = await service.analyze({ language: id, relativePath: test.path, content: test.src });
                if (result.backend !== 'cbm_definitions' || result.structuralStatus !== 'complete' || !result.symbols.length) {
                    failures.push(test.name + ': indexing did not produce structural symbols');
                }
            }
        } else {
            const result = await service.analyze({ language: id, relativePath: test.path, content: test.src });
            if (result.backend === 'bounded_text') failures.push(row.cbmLanguage + ': no structural analyzer');
            definitions = result.symbols;
            dedicated++;
        }
        checked++;
        if (test.expected.length) named++;
        covered.add(row.cbmLanguage);
        const missing = test.expected.filter((name: string) => !definitions.some(definition => definition.name === name));
        if (definitions.length < test.minimum || missing.length) {
            failures.push(test.name + ': ' + definitions.length + ' definitions, minimum ' + test.minimum + ', missing [' + missing + ']');
        }
    }
}
console.log(JSON.stringify({ checked, named, dedicated, covered: covered.size, active: active.length,
    catalogRoutes: routes.size, symbolLanguages: symbolRoutes.size, routing, failures }, null, 2));
if (failures.length) process.exitCode = 1;
