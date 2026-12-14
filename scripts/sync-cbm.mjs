#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { REPO_ROOT, PINNED_UPSTREAM_COMMIT, COMPILE_UNITS, INCLUDE_DIRS } from './semantic-engine-build-config.mjs';

const vendor = 'third_party/cbm-semantic';
const descriptors = 'packages/language-runtime/assets/semantic-engine/semantic-languages.json';
const ledger = vendor + '/imports.json';
const read = file => fs.readFileSync(file, 'utf8');
const save = (file, data) => fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
const git = (cwd, ...args) => execFileSync('git', args, { cwd, maxBuffer: 96 << 20 });
const lines = bytes => bytes.toString().split('\n').filter(Boolean);

// Map only sources actually compiled or included by the Satori bridge. Forwarding
// headers, the bridge, compatibility shims and the separately pinned TS runtime stay local.
export function upstreamPath(name) {
    const base = path.basename(name);
    if (/^grammars\/tree-sitter-[^/]+\//.test(name)) {
        return 'internal/cbm/vendored/' + name.replace('tree-sitter-', '').replace('c-sharp/', 'c_sharp/');
    }
    if (!/^(common|languages\/[^/]+)\/[^/]+\.[ch]$/.test(name)) return;
    if (/^(arena\.[ch]|php_inline_html\.c)$/.test(base)) return 'internal/cbm/' + base;
    return 'internal/cbm/lsp/' + (/(stdlib_data|crates_seed)\.c$/.test(base) ? 'generated/' : '') + base;
}

// Normalize upstream foundation includes to Satori's minimal-compat shim names
// so three-way merges do not fail on CBM's relative src/foundation/ layout.
export function normalizeUpstreamSource(bytes) {
    if (!bytes || !bytes.length) return bytes;
    const text = bytes.toString('utf8');
    const rewritten = text.replace(/#include\s+"(?:\.\.\/)+src\/foundation\/([^"]+)"/g, '#include "$1"');
    return rewritten === text ? bytes : Buffer.from(rewritten, 'utf8');
}

export function showUpstreamFile(cbm, revision, file) {
    const entries = git(cbm, 'ls-tree', '-z', revision, '--', file);
    if (!entries.length) return Buffer.alloc(0);
    return normalizeUpstreamSource(git(cbm, 'show', revision + ':' + file));
}

export function mergeSource(current, base, next, scratch) {
    if (current.equals(base) || current.equals(next)) return next;
    const files = [current, base, next].map((bytes, i) => {
        const file = path.join(scratch, String(i));
        fs.writeFileSync(file, bytes);
        return file;
    });
    return execFileSync('git', ['merge-file', '-p', ...files], { maxBuffer: 96 << 20 });
}

// A first-parent delta includes the merged contribution and any merge resolution
// exactly once. An incompatible contribution must not suppress later independent fixes.
export function replay(root, changes, scratch, validate) {
    const previous = new Map();
    try {
        for (const { base, next, destinations } of changes) {
            for (const destination of destinations) {
                const file = path.join(root, destination);
                const current = fs.readFileSync(file);
                let merged;
                try {
                    merged = mergeSource(current, base, next, scratch);
                } catch (error) {
                    if (error.status > 0 && error.stdout?.includes('<<<<<<<')) {
                        throw new Error('Conflict in ' + destination, { cause: error });
                    }
                    throw error;
                }
                if (current.equals(merged)) continue;
                previous.set(file, current);
                fs.writeFileSync(file, merged);
            }
        }
        const changed = [...previous.keys()].map(file => path.relative(root, file));
        if (changed.length) validate(changed);
        return changed;
    } catch (error) {
        for (const [file, bytes] of previous) fs.writeFileSync(file, bytes);
        throw error;
    }
}

function syntaxCheck(root, changed) {
    const units = changed.some(name => name.endsWith('.h'))
        ? COMPILE_UNITS.filter(name => !name.startsWith('grammars/'))
        : changed.filter(name => name.endsWith('.c'));
    if (!units.length) return;
    execFileSync('emcc', ['-fsyntax-only', '-std=c11', '-D_GNU_SOURCE',
        ...INCLUDE_DIRS.map(dir => '-I' + dir), ...units], { cwd: root, stdio: 'pipe' });
}

function semantic(candidate, cbm, target, scratch, report) {
    const root = path.join(candidate, vendor);
    const mapping = new Map();
    for (const name of fs.readdirSync(root, { recursive: true })) {
        const source = upstreamPath(name);
        if (!source || !fs.statSync(path.join(root, name)).isFile()) continue;
        if (!mapping.has(source)) mapping.set(source, []);
        mapping.get(source).push(name);
    }
    const history = path.join(candidate, ledger);
    const imports = fs.existsSync(history) ? JSON.parse(read(history)) : [];
    const accepted = new Set(imports.map(entry => entry.revision));
    const touched = new Set();
    const range = PINNED_UPSTREAM_COMMIT + '..' + target;
    const revisions = lines(git(cbm, 'rev-list', '--first-parent', '--reverse', range));
    const reachable = new Set(revisions);
    for (const revision of accepted) {
        if (!reachable.has(revision)) throw new Error('Target omits previously imported change ' + revision);
    }
    if (revisions.length && git(cbm, 'rev-parse', revisions[0] + '^1').toString().trim() !== PINNED_UPSTREAM_COMMIT) {
        throw new Error('Semantic base is outside first-parent history');
    }
    for (const revision of revisions) {
        const files = git(cbm, 'diff', '--no-renames', '--name-only', '-z', revision + '^1', revision)
            .toString().split('\0').filter(Boolean);
        const review = files.filter(file => !mapping.has(file) &&
            /^(internal\/cbm\/(lsp\/|extract_|vendored\/grammars\/)|src\/pipeline\/)/.test(file));
        const group = { revision, files, review, semantic: 'outside closure' };
        report.changes.push(group);
        const sources = files.filter(file => mapping.has(file));
        if (!sources.length) continue;
        if (accepted.has(revision)) {
            group.semantic = 'previously imported';
            continue;
        }
        try {
            const changes = sources.map(file => ({
                base: showUpstreamFile(cbm, revision + '^1', file),
                next: normalizeUpstreamSource(git(cbm, 'show', revision + ':' + file)),
                destinations: mapping.get(file),
            }));
            const changed = replay(root, changes, scratch, names => syntaxCheck(root, names));
            group.semantic = changed.length ? 'merged' : 'already present';
            if (!changed.length) continue;
            imports.push({ revision, changed });
            for (const name of changed) touched.add(name);
        } catch (error) {
            if (error.code === 'ENOENT') throw error;
            group.semantic = 'blocked';
            const detail = error.stderr?.toString() || error.message;
            group.reason = detail.split('\n').find(line => line.includes('error:')) || detail.split('\n')[0];
        }
    }
    if (!touched.size) return;
    save(history, imports);
    // A shared allocator or a header may affect no language or all of them.
    // Surface those decisions separately from language-specific resolver changes.
    report.reviewShared = [...touched].filter(name => name.startsWith('common/') || name.endsWith('.h'));
    const config = JSON.parse(read(path.join(candidate, descriptors)));
    for (const lang of config.languages) {
        if (![...touched].some(name => (name.endsWith('.c') && name.startsWith('languages/' + lang.language + '/')) ||
            name.startsWith('grammars/' + lang.grammar + '/'))) continue;
        for (const key of ['semanticRevision', 'providerVersion', 'environmentConfigId']) {
            if (!/-v\d+$/.test(lang[key])) throw new Error('Unknown revision format ' + lang[key]);
            lang[key] = lang[key].replace(/-v(\d+)$/, (_, version) => '-v' + (Number(version) + 1));
        }
    }
    save(path.join(candidate, descriptors), config);
}

const outputs = [vendor, 'third_party/cbm-extractor', 'packages/language-runtime', 'scripts/cbm-grammar-fixtures.json',
    'packages/cbm-extractors', 'packages/core/src/languages/cbm-language-map.ts'];

export function snapshot(root, dest) {
    for (const name of outputs) {
        if (fs.existsSync(path.join(root, name))) fs.cpSync(path.join(root, name), path.join(dest, name), { recursive: true });
    }
}

// Ship both packs together. A partially replaced pack fails
// its hash checks even when the distributable core pack is correct.
export function reviewPatch(root, candidate, scratch, out) {
    snapshot(candidate, path.join(scratch, 'after'));
    const file = path.join(out, 'candidate.patch.tmp');
    const fd = fs.openSync(file, 'wx');
    let diff;
    try {
        diff = spawnSync('git', ['diff', '--no-index', '--no-renames', '--binary', '--no-ext-diff', 'before', 'after'],
            { cwd: scratch, stdio: ['ignore', fd, 'inherit'] });
    } finally {
        fs.closeSync(fd);
    }
    if (diff.error) throw diff.error;
    if (diff.status === 0) {
        fs.unlinkSync(file);
        return 'unchanged';
    }
    if (diff.status !== 1) throw new Error('Unable to generate CBM patch');
    const published = path.join(out, 'candidate.patch');
    try {
        execFileSync('git', ['apply', '--check', '-p2', file], { cwd: root, stdio: 'pipe' });
        fs.renameSync(file, published);
        return published;
    } finally {
        fs.rmSync(file, { force: true });
    }
}

export function qualify(candidate, cbm, target) {
    const node = (...args) => execFileSync(process.execPath, args, {
        cwd: candidate, stdio: 'inherit', env: { ...process.env, CBM_CHECKOUT: cbm, SATORI_CBM_EXTENDED_DIR: '' },
    });
    if (git(cbm, 'rev-parse', 'HEAD').toString().trim() !== target || git(cbm, 'status', '--porcelain').length) {
        throw new Error('CBM changed during sync');
    }
    node('scripts/verify-semantic-engine-reproducibility.mjs');
    node('scripts/sync-cbm-language-map.mjs', '--check', cbm);
    node('scripts/build-cbm-extractors.mjs', '--check', cbm);
    node('scripts/verify-cbm-extractors.mjs');
    node('--liftoff-only', '--import', 'tsx', 'scripts/verify-cbm-grammars.mts');
    const tests = ['semantic/descriptor', 'semantic/wasm/cbm-slice1b-accuracy', 'semantic/wasm/utf8-span-parity',
        'relationships/cbm-language-call-qualification', 'relationships/cbm-multi-language-acceptance',
        'languages/cbm-language-map', 'language/registry', 'language-analysis/cbm-extractor-modules', 'language-analysis/cbm-definition-adapter',
        'language-analysis/versions'];
    node('--liftoff-only', '--import', 'tsx', '--test', '--test-concurrency=1', ...tests.map(test => 'packages/core/src/' + test + '.test.ts'));
}

function run() {
    const { values: { upstream, output, build } } = parseArgs({ options: {
        upstream: { type: 'string' }, output: { type: 'string' }, build: { type: 'boolean' },
    } });
    if (!output) throw new Error('Usage: pnpm cbm:sync --output NEW_DIRECTORY [--upstream CLEAN_CHECKOUT] [--build]');
    const out = path.resolve(output);
    if (build && process.env.SATORI_BUILD_ONLY) throw new Error('A partial extractor build cannot qualify a sync');
    if (out.startsWith(REPO_ROOT + path.sep)) throw new Error('Choose an output directory outside Satori');
    fs.mkdirSync(out);
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'cbm-sync-'));
    try {
        const cbm = upstream ? path.resolve(upstream) : path.join(scratch, 'cbm');
        if (!upstream) git(scratch, 'clone', '--quiet', '--single-branch', '--branch', 'main',
            'https://github.com/DeusData/codebase-memory-mcp.git', cbm);
        if (git(cbm, 'status', '--porcelain').length) throw new Error('Use a clean CBM checkout');
        const target = git(cbm, 'rev-parse', 'HEAD').toString().trim();
        const base = PINNED_UPSTREAM_COMMIT;
        git(cbm, 'merge-base', '--is-ancestor', base, target);
        const manifest = 'packages/cbm-extractors/maintainer-manifest.json';
        const previous = JSON.parse(read(path.join(REPO_ROOT, manifest)));
        git(cbm, 'merge-base', '--is-ancestor', previous.cbmCommit, target);
        const report = { base, target, commits: lines(git(cbm, 'rev-list', base + '..' + target)), changes: [] };
        const candidate = path.join(out, 'candidate');
        const copy = name => fs.cpSync(path.join(REPO_ROOT, name), path.join(candidate, name), { recursive: true });
        for (const name of ['third_party', 'packages/core/src', 'packages/core/package.json',
            'packages/cbm-extractors', 'packages/language-runtime', 'scripts', 'package.json']) copy(name);
        fs.symlinkSync(path.join(REPO_ROOT, 'node_modules'), path.join(candidate, 'node_modules'), 'dir');
        // Core resolves @satori-code/cbm-extractors and
        // @satori-code/language-runtime from its own node_modules, so the
        // candidate must link those packages to the candidate copies; every
        // other Core dependency keeps the workspace link.
        const candidateCoreModules = path.join(candidate, 'packages/core/node_modules');
        const sourceCoreModules = path.join(REPO_ROOT, 'packages/core/node_modules');
        fs.mkdirSync(path.join(candidateCoreModules, '@satori-code'), { recursive: true });
        for (const splitPackage of ['cbm-extractors', 'language-runtime']) {
            fs.symlinkSync(path.join(candidate, 'packages', splitPackage),
                path.join(candidateCoreModules, '@satori-code', splitPackage), 'dir');
        }
        for (const entry of fs.readdirSync(sourceCoreModules, { withFileTypes: true })) {
            if (entry.name === '@satori-code') {
                for (const scoped of fs.readdirSync(path.join(sourceCoreModules, '@satori-code'), { withFileTypes: true })) {
                    if (scoped.name !== 'cbm-extractors' && scoped.name !== 'language-runtime') {
                        fs.symlinkSync(path.join(sourceCoreModules, '@satori-code', scoped.name),
                            path.join(candidateCoreModules, '@satori-code', scoped.name), 'dir');
                    }
                }
                continue;
            }
            fs.symlinkSync(path.join(sourceCoreModules, entry.name), path.join(candidateCoreModules, entry.name), 'dir');
        }
        if (build) snapshot(candidate, path.join(scratch, 'before'));
        const node = (...args) => execFileSync(process.execPath, args, { cwd: candidate, stdio: 'inherit' });
        const script = (name, ...args) => node('scripts/' + name + '.mjs', ...args);
        const lane = (name, fn) => {
            try {
                fn();
                report[name] = build ? 'checked' : 'prepared';
            } catch (error) {
                report[name] = 'failed';
                report[name + 'Error'] = error.message;
                console.error(name, error.message);
                process.exitCode = 1;
            }
            save(path.join(out, 'report.json'), report);
        };
        lane('semantic', () => {
            semantic(candidate, cbm, target, scratch, report);
            if (!build) return;
            if (report.changes.some(change => change.semantic === 'merged')) script('build-semantic-engine');
            script('verify-semantic-engine-reproducibility');
        });
        lane('extractor', () => {
            script('sync-cbm-language-map', cbm);
            node('--import', 'tsx', 'scripts/sync-cbm-grammars.mts', cbm);
            script('cbm-extractor-sync', cbm);
            script('sync-cbm-language-map', '--check', cbm);
            script('cbm-extractor-sync', '--check', cbm);
            if (!build) return;
            script('build-cbm-extractors', cbm);
            const current = JSON.parse(read(path.join(candidate, manifest)));
            if (current.failures.length) throw new Error('Incomplete grammar build: ' + current.failures.map(f => f.cbmLanguage).join(', '));
            const available = new Set(current.modules.map(entry => entry.cbmLanguage));
            const lost = previous.modules.filter(entry => !available.has(entry.cbmLanguage));
            if (lost.length) throw new Error('Lost extractors: ' + lost.map(entry => entry.cbmLanguage).join(', '));
        });
        if (build && report.semantic === 'checked' && report.extractor === 'checked') {
            lane('combined', () => {
                qualify(candidate, cbm, target);
                report.patch = reviewPatch(REPO_ROOT, candidate, scratch, out);
            });
        }
        const blocked = report.changes.filter(change => change.semantic === 'blocked');
        if (blocked.length) process.exitCode = 1;
        console.log({ target, commits: report.commits.length, merged: report.changes.filter(c => c.semantic === 'merged').length,
            blocked: blocked.length, semantic: report.semantic, extractor: report.extractor, out });
    } finally {
        fs.rmSync(scratch, { recursive: true, force: true });
    }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) run();
