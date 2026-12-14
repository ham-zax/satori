#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { brotliCompressSync, constants } from 'node:zlib';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as ts from 'typescript/ast';
import { API, ModuleKind } from 'typescript/sync';
import { splitLexer } from './cbm-lexer.mjs';
import { assertPromotedModulesPresent, partitionCbmModules, readPromotedCbmLanguageIds } from './cbm-production-modules.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
if (args.some((arg) => arg.startsWith('--') && arg !== '--check') || args.filter((arg) => arg !== '--check').length > 1) {
    throw new Error('Usage: node scripts/build-cbm-extractors.mjs [--check] [<cbm-checkout>]');
}
const checkOnly = args.includes('--check');
const cbmRoot = path.resolve(args.find((arg) => arg !== '--check') ?? '/home/hamza/repo/codebase-memory-mcp');
const vendorRoot = path.join(repoRoot, 'third_party/cbm-extractor');
const grammarRoot = path.join(cbmRoot, 'internal/cbm/vendored/grammars');
const assetRoot = path.join(repoRoot, 'packages/cbm-extractors/assets');
const maintainerAssetRoot = path.join(repoRoot, 'packages/cbm-extractors/maintainer-assets');
const manifestPath = path.join(assetRoot, 'manifest.json');
const maintainerManifestPath = path.join(maintainerAssetRoot, 'manifest.json');
const packageMaintainerManifestPath = path.join(repoRoot, 'packages/cbm-extractors/maintainer-manifest.json');
const gluePath = path.join(assetRoot, 'cbm-extractor.js');
const emscripten = '3.1.64';
const existingAnalyzers = new Set(['typescript', 'javascript', 'python', 'go', 'rust', 'java', 'csharp', 'cpp', 'scala']);
const coreLanguages = new Set([
    'kotlin', 'php', 'ruby', 'swift', 'lua', 'dart', 'bash', 'elixir', 'haskell', 'ocaml',
    'perl', 'r', 'zig', 'groovy', 'erlang', 'objective-c', 'julia', 'clojure', 'fsharp',
    'elm', 'nix', 'solidity', 'sql', 'hcl', 'css', 'scss', 'html', 'yaml', 'toml', 'vue',
    'svelte', 'protobuf', 'graphql', 'dockerfile', 'makefile', 'cmake', 'powershell',
    'gdscript', 'gleam', 'commonlisp',
]);
const sharedObjectSources = [
    'internal/cbm/callable_sig.c',
    'internal/cbm/extract_defs.c',
    'internal/cbm/helpers.c',
    'internal/cbm/lang_specs.c',
    'internal/cbm/ts_runtime.c',
    'src/foundation/arena.c',
    'src/foundation/hash_table.c',
    'src/foundation/secure_random.c',
    'src/foundation/sha256.c',
    'src/semantic/ast_profile.c',
    'src/simhash/minhash.c',
    'satori_shim.c',
];
const perLanguageSources = ['satori_extractor.c'];
const compileFlags = [
    '-std=gnu11', '-D_GNU_SOURCE', '-O2', '-ffunction-sections', '-fdata-sections',
];
const linkFlags = [
    '-Wl,--gc-sections', '-sSTACK_SIZE=8388608',
    '-sALLOW_MEMORY_GROWTH=1', '-sMAXIMUM_MEMORY=1073741824', '-sMODULARIZE=1',
    '-sEXPORT_NAME=createSatoriCbmExtractor', '-sENVIRONMENT=node',
    '-sEXPORTED_FUNCTIONS=["_satori_extract","_satori_result_ptr","_satori_result_len","_malloc","_free"]',
    '-sEXPORTED_RUNTIME_METHODS=HEAPU8', '-sERROR_ON_UNDEFINED_SYMBOLS=1',
];
function fail(message) { throw new Error(`CBM extractor build: ${message}`); }
function sha256(bytes) { return createHash('sha256').update(bytes).digest('hex'); }
function isMemoryFailureReason(reason) {
    return typeof reason === 'string' && reason.startsWith('exceeded the ') && reason.endsWith(' build memory budget');
}
function findKnownFailure(failures, row, sourceSha256, memoryFailure, checkOnly) {
    return failures.find((entry) => entry.cbmLanguage === row.cbmLanguage &&
        entry.sourceSha256 === sourceSha256 &&
        (checkOnly ? isMemoryFailureReason(entry.reason) : entry.reason === memoryFailure));
}
function resolveInitialGlue({ checkOnly, oldManifest, diskGlue, commit, hasReusableModule }) {
    const diskGlueMatchesManifest = Boolean(
        oldManifest?.glue && diskGlue && sha256(diskGlue) === oldManifest.glue.sha256,
    );
    if (checkOnly) {
        if (oldManifest?.glue && !diskGlueMatchesManifest) fail('shipped glue differs from manifest');
        return { glue: diskGlue, canReuseCache: true };
    }
    if (oldManifest && oldManifest.cbmCommit !== commit) {
        return { glue: null, canReuseCache: false };
    }
    if (oldManifest?.glue && !diskGlueMatchesManifest) {
        return { glue: null, canReuseCache: false };
    }
    if (!hasReusableModule) {
        return { glue: null, canReuseCache: false };
    }
    return { glue: diskGlue, canReuseCache: true };
}
function pruneStagedModuleFiles(stagingRoot, keepRelativePaths) {
    const keep = new Set(keepRelativePaths);
    const walk = (dir, relativeDir) => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
            const relative = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
            const absolute = path.join(dir, entry.name);
            if (entry.isDirectory()) walk(absolute, relative);
            else if (entry.isFile() && !keep.has(relative)) rmSync(absolute);
        }
    };
    walk(stagingRoot, '');
}
function publishBundle(stagingRoot, assetRoot) {
    if (existsSync(assetRoot)) {
        // Exchange both directory entries in one Linux filesystem operation.
        execFileSync('mv', ['--exchange', '--no-copy', '-T', stagingRoot, assetRoot]);
    } else {
        renameSync(stagingRoot, assetRoot);
    }
}
function filesUnder(dir) {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const filename = path.join(dir, entry.name);
        return entry.isDirectory() ? filesUnder(filename) : entry.isFile() ? [filename] : [];
    });
}
function hashFile(hash, filename, relativeName) {
    hash.update(relativeName.replaceAll(path.sep, '/'));
    hash.update('\0');
    hash.update(readFileSync(filename));
    hash.update('\0');
}
function moduleMetadata(filename) {
    const bytes = readFileSync(filename);
    return { sizeBytes: bytes.length, sha256: sha256(bytes) };
}
async function languageMap() {
    const filename = path.join(repoRoot, 'packages/core/src/languages/cbm-language-map.ts');
    const api = new API({ runExternalCode: false });
    let compiled;
    try {
        compiled = api.transpileModule(readFileSync(filename, 'utf8'), {
            compilerOptions: { module: ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 }, fileName: filename,
        }).outputText;
    } finally { api.close(); }
    return import(`data:text/javascript;base64,${Buffer.from(compiled).toString('base64')}`);
}
function grammarDirectories() {
    const byFactory = new Map();
    for (const entry of readdirSync(grammarRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const dir = path.join(grammarRoot, entry.name);
        const parser = path.join(dir, 'parser.c');
        if (!existsSync(parser)) continue;
        const size = statSync(parser).size;
        const handle = readFileSync(parser);
        const tail = handle.subarray(Math.max(0, size - 65536)).toString('utf8');
        for (const match of tail.matchAll(/\b(tree_sitter_[A-Za-z0-9_]+)\s*\(\s*void\s*\)\s*\{/g)) {
            const matches = byFactory.get(match[1]) ?? [];
            matches.push(dir);
            byFactory.set(match[1], matches);
        }
    }
    return byFactory;
}

const { CBM_LANGUAGE_MAP, CBM_LANGUAGE_MAP_COMMIT } = await languageMap();
const commit = execFileSync('git', ['-C', cbmRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
if (commit !== CBM_LANGUAGE_MAP_COMMIT) fail(`CBM checkout ${commit} is not pinned ${CBM_LANGUAGE_MAP_COMMIT}`);
const dirty = execFileSync('git', ['-C', cbmRoot, 'status', '--porcelain', '--', 'internal/cbm/vendored/grammars'], { encoding: 'utf8' }).trim();
if (dirty) fail('CBM grammar checkout has uncommitted changes');
execFileSync(process.execPath, [path.join(repoRoot, 'scripts/cbm-extractor-sync.mjs'), '--check', cbmRoot], { stdio: 'pipe' });
const selected = CBM_LANGUAGE_MAP.filter((row) => row.grammarFactory && row.satoriLanguageId && !existingAnalyzers.has(row.satoriLanguageId))
    .sort((left, right) => left.cbmLanguage < right.cbmLanguage ? -1 : left.cbmLanguage > right.cbmLanguage ? 1 : 0);
if (selected.length === 0) fail('no mapped extractor languages');
const factories = [...new Set([...readFileSync(path.join(vendorRoot, 'internal/cbm/lang_specs.c'), 'utf8')
    .matchAll(/extern const TSLanguage \*(tree_sitter_[A-Za-z0-9_]+)\(void\);/g)].map((match) => match[1]))].sort();
if (factories.length < 150) fail(`only ${factories.length} grammar factories in lang_specs.c`);
const dirs = grammarDirectories();
const sourceFiles = filesUnder(vendorRoot).filter((filename) => /\.(?:c|h|inc)$/.test(filename)).sort();
const sharedHash = createHash('sha256');
for (const filename of sourceFiles) hashFile(sharedHash, filename, path.relative(vendorRoot, filename));
sharedHash.update(JSON.stringify(compileFlags));
sharedHash.update(JSON.stringify(linkFlags));
sharedHash.update(emscripten);

const promotedLanguageIds = readPromotedCbmLanguageIds(repoRoot);
// Cache authority is the union of the on-disk manifests: the package-root
// maintainer manifest alone covers the full corpus once it exists, otherwise
// the production and maintainer manifests together do.
let oldManifest = null;
{
    const candidates = [];
    for (const candidatePath of [packageMaintainerManifestPath, maintainerManifestPath, manifestPath]) {
        if (!existsSync(candidatePath)) continue;
        try { candidates.push(JSON.parse(readFileSync(candidatePath, 'utf8'))); }
        catch (error) { fail(`invalid existing manifest at ${candidatePath}: ${error.message}`); }
    }
    if (candidates.length > 0) {
        const byLanguage = new Map();
        for (const candidate of candidates) {
            for (const entry of candidate.modules ?? []) {
                if (!byLanguage.has(entry.cbmLanguage)) byLanguage.set(entry.cbmLanguage, entry);
            }
        }
        oldManifest = { ...candidates[0], modules: [...byLanguage.values()] };
    }
}
const diskGlue = existsSync(gluePath) ? readFileSync(gluePath) : null;
if (!checkOnly) {
    const version = spawnSync('emcc', ['--version'], { encoding: 'utf8' });
    if (version.status !== 0 || !new RegExp(`\\b${emscripten.replaceAll('.', '\\.')}\\b`).test(version.stdout)) {
        fail(`emcc ${emscripten} is required: ${version.error?.message ?? version.stdout.trim()}`);
    }
}

// Every compile runs in a memory-capped systemd scope with swap disabled: a
// generated parser.c can need more RAM than the machine has (COBOL's 30 MB
// parser exceeds 3 GiB even at -O0), and swapping freezes WSL. A module whose
// compile is killed by the cap is recorded as a failure and its language
// stays search-only; any other compiler error still fails the build.
const memoryMax = process.env.SATORI_BUILD_MEMORY_MAX ?? '3G';
function cappedEmcc(args) {
    return spawnSync('systemd-run', ['--user', '--scope', '--quiet', '-p', `MemoryMax=${memoryMax}`,
        '-p', 'MemorySwapMax=0', 'emcc', ...args], { cwd: repoRoot, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
}
if (!checkOnly) {
    const probe = spawnSync('systemd-run', ['--user', '--scope', '--quiet', '-p', 'MemoryMax=64M', 'true'], { encoding: 'utf8' });
    if (probe.status !== 0) fail(`a memory-capped systemd user scope is required: ${probe.error?.message ?? probe.stderr.trim()}`);
}
const memoryFailure = `exceeded the ${memoryMax} build memory budget`;

const vendorIncludes = [
    path.join(vendorRoot, 'internal/cbm/vendored/ts_runtime/include'),
    path.join(vendorRoot, 'internal/cbm/vendored/ts_runtime/src'),
    path.join(vendorRoot, 'internal/cbm'),
    path.join(vendorRoot, 'src'),
    path.join(vendorRoot, 'vendored'),
];
let sharedObjRoot = null;
let sharedObjects = null;
function ensureSharedObjects() {
    if (sharedObjects) return sharedObjects;
    sharedObjRoot = mkdtempSync(path.join(os.tmpdir(), 'satori-cbm-shared-obj-'));
    const objects = [];
    for (let index = 0; index < sharedObjectSources.length; index++) {
        const relativeName = sharedObjectSources[index];
        const sourcePath = path.join(vendorRoot, relativeName);
        const objectPath = path.join(sharedObjRoot, `${index}_${path.basename(relativeName, '.c')}.o`);
        const compileArgs = [
            '-c', ...compileFlags,
            ...vendorIncludes.flatMap((include) => [`-I${include}`]),
            sourcePath, '-o', objectPath,
        ];
        const result = cappedEmcc(compileArgs);
        if (result.status !== 0) {
            const detail = result.error?.message ?? result.stderr.trim().split('\n').slice(0, 12).join('\n');
            fail(`shared object compile failed for ${relativeName}: ${detail}`);
        }
        objects.push(objectPath);
    }
    sharedObjects = objects;
    return sharedObjects;
}

const modules = [];
const failures = [];
let built = 0;
let reused = 0;
const startTime = Date.now();
// SATORI_BUILD_ONLY=KOTLIN,LUA builds a subset for quick checks; the manifest
// then lists only that subset, so finish with a full build before committing.
const only = process.env.SATORI_BUILD_ONLY ? new Set(process.env.SATORI_BUILD_ONLY.split(',')) : null;
const targetRows = only ? selected.filter((candidate) => only.has(candidate.cbmLanguage)) : selected;
const plans = targetRows.map((row) => {
    const matches = dirs.get(row.grammarFactory) ?? [];
    if (matches.length !== 1) fail(`${row.cbmLanguage}: expected one ${row.grammarFactory}(void) parser, found ${matches.length}`);
    const dir = matches[0];
    const scannerC = path.join(dir, 'scanner.c');
    const scannerCC = path.join(dir, 'scanner.cc');
    if (existsSync(scannerCC)) fail(`${row.cbmLanguage}: scanner.cc requires an em++ build`);
    const grammarFiles = filesUnder(dir).filter((filename) => /\.(?:c|cc|h|inc)$/.test(filename)).sort();
    const stubs = '#include "tree_sitter/api.h"\n' + factories.filter((factory) => factory !== row.grammarFactory)
        .map((factory) => `const TSLanguage *${factory}(void) { return NULL; }`).join('\n') + '\n';
    const sourceHash = sharedHash.copy();
    sourceHash.update(row.cbmLanguage);
    sourceHash.update('\0');
    sourceHash.update(stubs);
    for (const filename of grammarFiles) hashFile(sourceHash, filename, path.relative(dir, filename));
    const original = readFileSync(path.join(dir, 'parser.c'), 'utf8');
    const parser = splitLexer(original);
    if (parser !== original) sourceHash.update(parser);
    const sourceSha256 = sourceHash.digest('hex');
    const pack = coreLanguages.has(row.satoriLanguageId) ? 'core' : 'extended';
    const file = `${row.cbmLanguage.toLowerCase()}.wasm.br`;
    const outputRoot = promotedLanguageIds.has(row.satoriLanguageId) ? assetRoot : maintainerAssetRoot;
    const output = path.join(outputRoot, pack === 'core' ? '' : 'extended', file);
    const previous = oldManifest?.modules?.find((entry) => entry.cbmLanguage === row.cbmLanguage &&
        entry.sourceSha256 === sourceSha256 && entry.pack === pack && entry.file === file);
    const cachedOnDisk = Boolean(previous && existsSync(output) && previous.sizeBytes === statSync(output).size &&
        previous.sha256 === moduleMetadata(output).sha256);
    return { row, dir, scannerC, stubs, sourceSha256, pack, file, output, cachedOnDisk };
});
const initialGlueState = resolveInitialGlue({
    checkOnly,
    oldManifest,
    diskGlue,
    commit,
    hasReusableModule: plans.some((plan) => plan.cachedOnDisk),
});
let glue = initialGlueState.glue;
const canReuseCache = initialGlueState.canReuseCache;

const stagingRoot = checkOnly ? null : mkdtempSync(path.join(path.dirname(assetRoot), '.cbm-extractor-'));
const maintainerStagingRoot = checkOnly ? null : mkdtempSync(path.join(path.dirname(assetRoot), '.cbm-maintainer-'));
try {
if (stagingRoot) {
    if (existsSync(assetRoot)) cpSync(assetRoot, stagingRoot, { recursive: true });
    mkdirSync(path.join(stagingRoot, 'extended'), { recursive: true });
}
if (maintainerStagingRoot) {
    if (existsSync(maintainerAssetRoot)) cpSync(maintainerAssetRoot, maintainerStagingRoot, { recursive: true });
    mkdirSync(path.join(maintainerStagingRoot, 'extended'), { recursive: true });
}
for (const plan of plans) {
    const { row, dir, scannerC, stubs, sourceSha256, pack, file, output, cachedOnDisk } = plan;
    const outputInMaintainer = output.startsWith(maintainerAssetRoot + path.sep);
    const stagedOutput = !stagingRoot ? output
        : outputInMaintainer
            ? path.join(maintainerStagingRoot, path.relative(maintainerAssetRoot, output))
            : path.join(stagingRoot, path.relative(assetRoot, output));
    const cached = canReuseCache && cachedOnDisk;
    const knownFailure = findKnownFailure(oldManifest?.failures ?? [], row, sourceSha256, memoryFailure, checkOnly);
    if (knownFailure) {
        failures.push(knownFailure);
        continue;
    }
    if (checkOnly && !cached) fail(`${row.cbmLanguage}: source or module is stale`);
    if (!cached) {
        const objects = ensureSharedObjects();
        const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'satori-cbm-extractor-'));
        try {
            const tempJs = path.join(tempRoot, 'cbm-extractor.js');
            const tempWasm = path.join(tempRoot, 'cbm-extractor.wasm');
            const tempStubs = path.join(tempRoot, 'stubs.c');
            writeFileSync(tempStubs, stubs);
            const includes = [...vendorIncludes, dir];
            const sources = perLanguageSources.map((name) => path.join(vendorRoot, name));
            const original = readFileSync(path.join(dir, 'parser.c'), 'utf8');
            const parser = splitLexer(original);
            const parserPath = parser === original ? path.join(dir, 'parser.c') : path.join(tempRoot, 'parser.c');
            if (parser !== original) writeFileSync(parserPath, parser);
            const command = [
                ...compileFlags, `-DSATORI_CBM_LANG=CBM_LANG_${row.cbmLanguage}`,
                ...includes.flatMap((include) => [`-I${include}`]), ...sources, tempStubs,
                parserPath, ...(existsSync(scannerC) ? [scannerC] : []),
                ...objects,
                ...linkFlags, '-o', tempJs,
            ];
            let result = cappedEmcc(command);
            // Grammars whose static tables exceed the default 16 MiB initial
            // memory (e.g. Lean) are relinked with the size wasm-ld reports,
            // rounded up to 1 MiB. The emitted glue does not depend on it.
            const needed = /initial memory too small, (\d+) bytes needed/.exec(result.stderr ?? '');
            if (result.status !== 0 && needed) {
                const initialMemory = Math.ceil(Number(needed[1]) / 1048576) * 1048576;
                result = cappedEmcc([...command, `-sINITIAL_MEMORY=${initialMemory}`]);
            }
            // An OOM kill inside the scope surfaces as 137/SIGKILL, or as emcc exiting
            // non-zero after its compiler child died silently (empty stderr).
            const oomKilled = result.status === 137 || result.signal === 'SIGKILL'
                || (result.status !== 0 && !result.error && (!result.stderr.trim() || /killed|signal 9/i.test(result.stderr)));
            if (oomKilled) {
                failures.push({ cbmLanguage: row.cbmLanguage, satoriLanguageId: row.satoriLanguageId, sourceSha256, reason: memoryFailure });
                console.log(`skipped ${row.cbmLanguage}: ${memoryFailure}`);
                continue;
            }
            if (result.status !== 0) {
                // Record and keep going so the manifest (and the modules already
                // built) survive; the run still exits non-zero below.
                const detail = result.error?.message ?? result.stderr.trim().split('\n').find((line) => /error:/.test(line)) ?? `exit ${result.status}`;
                failures.push({ cbmLanguage: row.cbmLanguage, satoriLanguageId: row.satoriLanguageId, sourceSha256, reason: `emcc failed: ${detail}` });
                console.log(`failed ${row.cbmLanguage}: ${detail}`);
                continue;
            }
            const emittedGlue = readFileSync(tempJs);
            if (glue && !glue.equals(emittedGlue)) {
                const index = glue.findIndex((byte, position) => byte !== emittedGlue[position]);
                fail(`${row.cbmLanguage}: emitted JS differs from shared glue at byte ${index < 0 ? Math.min(glue.length, emittedGlue.length) : index}`);
            }
            glue = emittedGlue;
            writeFileSync(stagedOutput, brotliCompressSync(readFileSync(tempWasm), {
                params: { [constants.BROTLI_PARAM_QUALITY]: 6 },
            }));
            built++;
            console.log(`built ${row.cbmLanguage} (${pack}, ${(statSync(stagedOutput).size / 1048576).toFixed(2)} MiB)`);
        } finally {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    } else reused++;
    const metadata = moduleMetadata(stagedOutput);
    modules.push({ cbmLanguage: row.cbmLanguage, satoriLanguageId: row.satoriLanguageId, file,
        ...metadata, sourceSha256, pack });
}
if (!glue) fail('no shared Emscripten glue');
const { production, maintainerOnly } = partitionCbmModules(modules, promotedLanguageIds);
// A subset build (SATORI_BUILD_ONLY) partitions only what it built; a full
// build must cover every promoted language or the production manifest would
// silently shrink the published package.
if (!only) assertPromotedModulesPresent(production, promotedLanguageIds);
const languageByCbm = new Map(plans.map((plan) => [plan.row.cbmLanguage, plan.row.satoriLanguageId]));
const failureBelongsToProduction = (entry) => {
    const languageId = entry.satoriLanguageId ?? languageByCbm.get(entry.cbmLanguage);
    return languageId ? promotedLanguageIds.has(languageId) : false;
};
const productionFailures = failures.filter(failureBelongsToProduction);
const maintainerFailures = failures.filter((entry) => !failureBelongsToProduction(entry));
// Without SATORI_BUILD_ONLY the build covers the full corpus; a subset build
// partitions whatever it built, exactly like the manifest it replaces.
const manifestHeader = { schemaVersion: 1, cbmCommit: commit, emscripten, bundledExtended: true,
    glue: { file: 'cbm-extractor.js', sha256: sha256(glue) } };
const rendered = `${JSON.stringify({ ...manifestHeader, modules: production, failures: productionFailures }, null, 2)}\n`;
const renderedMaintainer = `${JSON.stringify({ ...manifestHeader, modules: maintainerOnly, failures: maintainerFailures }, null, 2)}\n`;
const renderedFull = `${JSON.stringify({ ...manifestHeader, modules, failures }, null, 2)}\n`;
if (checkOnly) {
    if (!existsSync(packageMaintainerManifestPath)) fail('full maintainer manifest is missing');
    if (readFileSync(manifestPath, 'utf8') !== rendered) fail('production manifest is stale');
    if (readFileSync(maintainerManifestPath, 'utf8') !== renderedMaintainer) fail('maintainer manifest is stale');
    if (readFileSync(packageMaintainerManifestPath, 'utf8') !== renderedFull) {
        fail('package maintainer manifest is stale');
    }
    console.log(`Manifest current: ${production.length} production modules, ${maintainerOnly.length} maintainer-only modules`);
} else {
    const buildErrors = failures.filter((entry) => !isMemoryFailureReason(entry.reason));
    if (buildErrors.length > 0) fail(`emcc failed for ${buildErrors.map((entry) => entry.cbmLanguage).join(', ')}`);
    writeFileSync(path.join(stagingRoot, 'cbm-extractor.js'), glue);
    writeFileSync(path.join(stagingRoot, 'manifest.json'), rendered);
    writeFileSync(path.join(maintainerStagingRoot, 'cbm-extractor.js'), glue);
    writeFileSync(path.join(maintainerStagingRoot, 'manifest.json'), renderedMaintainer);
    // Staging starts as a copy of the previous tree for cache reuse. When a
    // language changes promotion status its stale file would otherwise remain
    // in the old tree and ship as an orphan, so each published tree keeps
    // exactly its listed modules plus glue, notices, and manifest.
    const listedPath = (entry) => entry.pack === 'core' ? entry.file : `extended/${entry.file}`;
    const sharedKeep = ['manifest.json', 'cbm-extractor.js', 'THIRD_PARTY_NOTICES.txt'];
    pruneStagedModuleFiles(stagingRoot, [...sharedKeep, ...production.map(listedPath)]);
    pruneStagedModuleFiles(maintainerStagingRoot, [...sharedKeep, ...maintainerOnly.map(listedPath)]);
    publishBundle(stagingRoot, assetRoot);
    publishBundle(maintainerStagingRoot, maintainerAssetRoot);
    writeFileSync(packageMaintainerManifestPath, renderedFull);
    console.log(`Manifest written: ${production.length} production modules, ${maintainerOnly.length} maintainer-only modules, ${built} built, ${reused} reused, ${((Date.now() - startTime) / 1000).toFixed(1)} s`);
}
} finally {
    if (sharedObjRoot) rmSync(sharedObjRoot, { recursive: true, force: true });
    if (stagingRoot) rmSync(stagingRoot, { recursive: true, force: true });
    if (maintainerStagingRoot) rmSync(maintainerStagingRoot, { recursive: true, force: true });
}
