#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { partitionCbmModules, readPromotedCbmLanguageIds } from './cbm-production-modules.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
if (args.some((arg) => arg !== '--all') || args.length > 1) {
    throw new Error('Usage: node scripts/verify-cbm-extractors.mjs [--all]');
}
const verifyAll = args.includes('--all');
const packageRoot = path.join(repoRoot, 'packages/cbm-extractors');
const assetRoot = path.join(packageRoot, 'assets');
const maintainerAssetRoot = path.join(packageRoot, 'maintainer-assets');
const promoted = readPromotedCbmLanguageIds(repoRoot);
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const failures = [];

function verifyTree(root, label) {
    const manifest = JSON.parse(readFileSync(path.join(root, 'manifest.json'), 'utf8'));
    if (manifest.schemaVersion !== 1 || manifest.bundledExtended !== true || !/^[0-9a-f]{40}$/.test(manifest.cbmCommit) ||
        manifest.emscripten !== '3.1.64' || manifest.glue?.file !== 'cbm-extractor.js' ||
        !/^[0-9a-f]{64}$/.test(manifest.glue.sha256) || !Array.isArray(manifest.modules)) {
        throw new Error(`Invalid CBM extractor manifest header in ${label}`);
    }
    const notices = readFileSync(path.join(root, 'THIRD_PARTY_NOTICES.txt'), 'utf8');
    if (!notices.startsWith('https://github.com/DeusData/codebase-memory-mcp/tree/' + manifest.cbmCommit + '\n')) {
        failures.push(`${label} grammar notices do not match the extractor revision`);
    }
    const glue = path.join(root, manifest.glue.file);
    if (!existsSync(glue) || digest(readFileSync(glue)) !== manifest.glue.sha256) {
        failures.push(`${label} shared glue missing or sha256 mismatch`);
    }
    const listed = new Set();
    const languages = new Set();
    const languageIds = new Set();
    let checked = 0;
    if (manifest.failures?.length) {
        failures.push(`${label} incomplete grammar build: ` + manifest.failures.map((entry) => entry.cbmLanguage).join(', '));
    }
    for (const entry of manifest.modules) {
        if (!/^[A-Z0-9_]+$/.test(entry.cbmLanguage) || !entry.satoriLanguageId ||
            !/^[a-z0-9_]+\.wasm\.br$/.test(entry.file) || entry.file !== `${entry.cbmLanguage.toLowerCase()}.wasm.br` ||
            !['core', 'extended'].includes(entry.pack) || !Number.isInteger(entry.sizeBytes) || entry.sizeBytes <= 0 ||
            !/^[0-9a-f]{64}$/.test(entry.sha256) || !/^[0-9a-f]{64}$/.test(entry.sourceSha256) ||
            languages.has(entry.cbmLanguage) || languageIds.has(entry.satoriLanguageId)) {
            failures.push(`${label} invalid manifest module ${entry.cbmLanguage}`);
            continue;
        }
        languages.add(entry.cbmLanguage);
        languageIds.add(entry.satoriLanguageId);
        const filename = path.join(root, entry.pack === 'core' ? '' : 'extended', entry.file);
        listed.add(filename);
        if (!existsSync(filename)) {
            failures.push(`${label} missing ${entry.pack} module ${entry.cbmLanguage}: ${entry.file}`);
            continue;
        }
        const bytes = readFileSync(filename);
        if (bytes.length !== entry.sizeBytes || digest(bytes) !== entry.sha256) {
            failures.push(`${label} size/sha256 mismatch ${entry.cbmLanguage}`);
        }
        checked++;
    }
    for (const dir of [root, path.join(root, 'extended')]) {
        if (!existsSync(dir)) continue;
        for (const name of readdirSync(dir).filter((file) => /\.wasm(?:\.br)?$/.test(file))) {
            const filename = path.join(dir, name);
            if (!listed.has(filename)) failures.push(`${label} unlisted module ${filename}`);
        }
    }
    return { manifest, checked };
}

function isCoveredByFiles(files, relativePath) {
    for (const pattern of files) {
        if (pattern === relativePath) return true;
        if (pattern.endsWith('/**') && relativePath.startsWith(pattern.slice(0, -3) + '/')) return true;
    }
    return false;
}

const production = verifyTree(assetRoot, 'production');
const productionIds = new Set(production.manifest.modules.map((entry) => entry.satoriLanguageId));
for (const languageId of promoted) {
    if (!productionIds.has(languageId)) failures.push(`production manifest is missing promoted module ${languageId}`);
}
for (const languageId of productionIds) {
    if (!promoted.has(languageId)) failures.push(`production manifest contains non-promoted module ${languageId}`);
}
const packageManifest = JSON.parse(readFileSync(path.join(packageRoot, 'package.json'), 'utf8'));
const packageFiles = packageManifest.files ?? [];
for (const entry of production.manifest.modules) {
    const relativePath = entry.pack === 'core' ? `assets/${entry.file}` : `assets/extended/${entry.file}`;
    if (!isCoveredByFiles(packageFiles, relativePath)) {
        failures.push(`production module ${entry.satoriLanguageId} is not covered by package.json files`);
    }
}
for (const relativePath of ['assets/manifest.json', 'assets/cbm-extractor.js', 'assets/THIRD_PARTY_NOTICES.txt']) {
    if (!isCoveredByFiles(packageFiles, relativePath)) {
        failures.push(`${relativePath} is not covered by package.json files`);
    }
}
if (packageFiles.some((pattern) => pattern.startsWith('maintainer'))) {
    failures.push('package.json files must not ship maintainer-only assets');
}

if (verifyAll) {
    const maintainer = verifyTree(maintainerAssetRoot, 'maintainer');
    const full = JSON.parse(readFileSync(path.join(packageRoot, 'maintainer-manifest.json'), 'utf8'));
    const maintainerIds = new Set(maintainer.manifest.modules.map((entry) => entry.satoriLanguageId));
    for (const languageId of maintainerIds) {
        if (promoted.has(languageId)) failures.push(`maintainer tree contains promoted module ${languageId}`);
        if (productionIds.has(languageId)) failures.push(`module ${languageId} is in both production and maintainer trees`);
    }
    const { maintainerOnly } = partitionCbmModules(full.modules ?? [], promoted);
    const fullByLanguage = new Map((full.modules ?? []).map((entry) => [entry.satoriLanguageId, entry]));
    const unionIds = new Set([...productionIds, ...maintainerIds]);
    if (unionIds.size !== productionIds.size + maintainerIds.size) {
        failures.push('production and maintainer module sets overlap');
    }
    for (const entry of full.modules ?? []) {
        if (!unionIds.has(entry.satoriLanguageId)) {
            failures.push(`full maintainer manifest module ${entry.satoriLanguageId} is in neither tree`);
        }
    }
    for (const languageId of unionIds) {
        if (!fullByLanguage.has(languageId)) {
            failures.push(`module ${languageId} is missing from the full maintainer manifest`);
        }
    }
    const sameModule = (left, right) => left.cbmLanguage === right.cbmLanguage && left.file === right.file
        && left.pack === right.pack && left.sizeBytes === right.sizeBytes
        && left.sha256 === right.sha256 && left.sourceSha256 === right.sourceSha256;
    for (const entry of [...production.manifest.modules, ...maintainer.manifest.modules]) {
        const fullEntry = fullByLanguage.get(entry.satoriLanguageId);
        if (fullEntry && !sameModule(entry, fullEntry)) {
            failures.push(`module ${entry.satoriLanguageId} differs between its tree manifest and the full maintainer manifest`);
        }
    }
    for (const entry of maintainerOnly) {
        if (!maintainerIds.has(entry.satoriLanguageId)) {
            failures.push(`maintainer-only module ${entry.satoriLanguageId} is missing from the maintainer tree`);
        }
    }
    for (const [label, tree] of [['production', production], ['maintainer', maintainer]]) {
        if (tree.manifest.cbmCommit !== full.cbmCommit || tree.manifest.glue?.sha256 !== full.glue?.sha256
            || tree.manifest.schemaVersion !== full.schemaVersion || tree.manifest.emscripten !== full.emscripten) {
            failures.push(`${label} manifest header differs from the full maintainer manifest`);
        }
    }
    if (failures.length) throw new Error(failures.join('\n'));
    console.log(`Verified production (${production.checked}), maintainer-only (${maintainer.checked}), and their exact union (${full.modules.length}) CBM extractor modules`);
} else {
    if (failures.length) throw new Error(failures.join('\n'));
    console.log(`Verified shared glue and ${production.checked} production CBM extractor modules`);
}
