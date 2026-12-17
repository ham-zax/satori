import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { CBM_SRC_DIR, COMPILE_UNITS, INCLUDE_DIRS, REPO_ROOT, computeSourceDigest } from './semantic-engine-build-config.mjs';

const build = process.argv[2] === '--build';
if (!build && process.argv[2] !== '--verify') throw new Error('Use --build or --verify');
const zig = process.env.ZIG || 'zig';
const version = '0.14.1';
if (build && execFileSync(zig, ['version'], { encoding: 'utf8' }).trim() !== version) {
    throw new Error(`Native semantic build requires Zig ${version}`);
}
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const wrapper = '../../packages/core/native/semantic-engine.c';
const foundation = '../cbm-extractor/src/foundation/';
const support = ['sha256', 'secure_random'].map(name => foundation + name);
const source = digest(computeSourceDigest() + support.flatMap(base => ['.c', '.h'].map(ext =>
    digest(fs.readFileSync(path.join(CBM_SRC_DIR, base + ext))))).join(''));
for (const [arch, target, machine] of [['x64', 'x86_64-linux-gnu.2.28', 62], ['arm64', 'aarch64-linux-gnu.2.28', 183]]) {
    const dir = path.join(REPO_ROOT, 'packages', 'native-linux-' + arch, 'assets', 'semantic-engine');
    const binary = path.join(dir, 'semantic');
    const manifest = path.join(dir, 'manifest.json');
    const args = ['cc', '-target', target, '-std=c11', '-D_GNU_SOURCE', '-DSATORI_NATIVE',
        '-O2', '-s', '-pthread', '-lm', ...INCLUDE_DIRS.map(dir => '-I' + dir), '-I../cbm-extractor/src', ...COMPILE_UNITS, ...support.map(base => base + '.c'), wrapper];
    if (build) {
        fs.mkdirSync(dir, { recursive: true });
        execFileSync(zig, [...args, '-o', binary], { cwd: CBM_SRC_DIR, stdio: 'inherit' });
    }
    const bytes = fs.readFileSync(binary);
    if (bytes.readUInt32BE() !== 0x7f454c46 || bytes.readUInt16LE(18) !== machine) throw new Error(binary);
    fs.accessSync(binary, fs.constants.X_OK);
    const expected = JSON.stringify({ target, zig: version, source, wrapper: digest(fs.readFileSync(path.join(CBM_SRC_DIR, wrapper))),
        recipe: digest(JSON.stringify(args)), sha256: digest(bytes) }, null, 2) + '\n';
    if (build) fs.writeFileSync(manifest, expected);
    if (fs.readFileSync(manifest, 'utf8') !== expected) throw new Error('Stale native semantic package ' + arch);
    console.log('Verified native semantic engine', arch, bytes.length);
}
