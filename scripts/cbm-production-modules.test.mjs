import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertPromotedModulesPresent,
  partitionCbmModules,
  readPromotedCbmLanguageIds,
} from './cbm-production-modules.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const packageRoot = path.join(repoRoot, 'packages/cbm-extractors');

test('promoted set is derived from capabilities.ts and matches an independent load', async () => {
  const promoted = readPromotedCbmLanguageIds(repoRoot);
  const capabilities = await import('../packages/core/src/languages/capabilities.ts');
  assert.deepEqual([...promoted].sort(), [...capabilities.CBM_SYMBOL_LANGUAGE_IDS].sort());
  assert.equal(promoted.size, 99);
  assert.equal(promoted.has('kotlin'), true);
  assert.equal(promoted.has('cobol'), true);
  assert.equal(promoted.has('css'), false);
  assert.equal(promoted.has('xml'), false);
});

test('full maintainer manifest partitions into exact production and maintainer-only sets', () => {
  const promoted = readPromotedCbmLanguageIds(repoRoot);
  const full = JSON.parse(fs.readFileSync(path.join(packageRoot, 'maintainer-manifest.json'), 'utf8'));
  const { production, maintainerOnly } = partitionCbmModules(full.modules, promoted);
  assert.equal(production.length, 99);
  assert.equal(maintainerOnly.length, 57);
  assert.equal(maintainerOnly.reduce((total, entry) => total + entry.sizeBytes, 0), 14939276);
  const productionIds = new Set(production.map((entry) => entry.satoriLanguageId));
  const maintainerIds = new Set(maintainerOnly.map((entry) => entry.satoriLanguageId));
  assert.deepEqual([...productionIds].filter((id) => maintainerIds.has(id)), []);
  assert.deepEqual(
    new Set([...productionIds, ...maintainerIds]),
    new Set(full.modules.map((entry) => entry.satoriLanguageId)),
  );
  assert.doesNotThrow(() => assertPromotedModulesPresent(production, promoted));
  assert.throws(
    () => assertPromotedModulesPresent(maintainerOnly, promoted),
    /Promoted CBM modules are missing: .*kotlin/,
  );
  // On-disk production manifest is exactly the production partition.
  const productionManifest = JSON.parse(fs.readFileSync(path.join(packageRoot, 'assets/manifest.json'), 'utf8'));
  assert.deepEqual(
    productionManifest.modules.map((entry) => entry.satoriLanguageId),
    production.map((entry) => entry.satoriLanguageId),
  );
  const maintainerManifest = JSON.parse(fs.readFileSync(path.join(packageRoot, 'maintainer-assets/manifest.json'), 'utf8'));
  assert.deepEqual(
    maintainerManifest.modules.map((entry) => entry.satoriLanguageId),
    maintainerOnly.map((entry) => entry.satoriLanguageId),
  );
});

test('verify-cbm-extractors --all proves the exact on-disk union', () => {
  const result = spawnSync(process.execPath, [path.join(repoRoot, 'scripts/verify-cbm-extractors.mjs'), '--all'], {
    cwd: repoRoot, encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /production \(99\), maintainer-only \(57\), and their exact union \(156\)/);
});

test('maintainer host extracts excluded core-pack and extended-pack modules through its own glue', async () => {
  const { cbmExtractorHost } = await import('../packages/core/src/language-analysis/cbm-extractor-host.ts');
  const fixtures = JSON.parse(fs.readFileSync(path.join(repoRoot, 'scripts/cbm-grammar-fixtures.json'), 'utf8'));
  const maintainerHost = cbmExtractorHost(path.join(packageRoot, 'maintainer-assets'));
  const productionHost = cbmExtractorHost();
  for (const [language, promoted] of [['css', false], ['xml', false], ['kotlin', true]]) {
    assert.equal(productionHost.supports(language), promoted, `production supports ${language}`);
    assert.equal(maintainerHost.supports(language), !promoted, `maintainer supports ${language}`);
  }
  for (const cbmLanguage of ['CSS', 'XML']) {
    const fixtureCase = fixtures.cases.find((entry) => entry.language === cbmLanguage);
    assert.ok(fixtureCase, `grammar fixture for ${cbmLanguage}`);
    const language = cbmLanguage.toLowerCase();
    const records = await maintainerHost.extractInProcess(language, fixtureCase.path, fixtureCase.src);
    assert.ok(Array.isArray(records), `${cbmLanguage} maintainer extraction returns records`);
  }
});
