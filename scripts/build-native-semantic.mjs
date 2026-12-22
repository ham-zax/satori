import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CBM_SRC_DIR, COMPILE_UNITS, INCLUDE_DIRS, REPO_ROOT, computeSourceDigest } from './semantic-engine-build-config.mjs';

const [mode, selected] = process.argv.slice(2);
if (!['--build', '--verify', '--reproduce'].includes(mode)) throw new Error('Use --build, --verify or --reproduce [x64|arm64]');
if (selected && !['x64', 'arm64'].includes(selected)) throw new Error('Unsupported architecture');
const build = mode === '--build';
const reproduce = mode === '--reproduce';
const zig = process.env.ZIG || 'zig';
const version = '0.14.1';
if ((build || reproduce) && execFileSync(zig, ['version'], { encoding: 'utf8' }).trim() !== version) {
    throw new Error(`Native semantic build requires Zig ${version}`);
}
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const wrapper = '../../packages/core/native/semantic-engine.c';
const foundation = '../cbm-extractor/src/foundation/';
const support = ['sha256', 'secure_random'].map(name => foundation + name);
const source = digest(computeSourceDigest() + support.flatMap(base => ['.c', '.h'].map(ext =>
    digest(fs.readFileSync(path.join(CBM_SRC_DIR, base + ext))))).join(''));
for (const [arch, target, machine] of [['x64', 'x86_64-linux-gnu.2.28', 62], ['arm64', 'aarch64-linux-gnu.2.28', 183]]) {
    if (selected && selected !== arch) continue;
    const dir = path.join(REPO_ROOT, 'packages', 'native-linux-' + arch, 'assets', 'semantic-engine');
    const binary = path.join(dir, 'semantic');
    const manifest = path.join(dir, 'manifest.json');
    const args = ['cc', '-target', target, '-std=c11', '-D_GNU_SOURCE', '-DSATORI_NATIVE',
        '-O2', '-s', '-pthread', '-lm', ...INCLUDE_DIRS.map(dir => '-I' + dir), '-I../cbm-extractor/src', ...COMPILE_UNITS, ...support.map(base => base + '.c'), wrapper];
    const compile = output => execFileSync(zig, [...args, '-o', output], { cwd: CBM_SRC_DIR, stdio: 'inherit' });
    if (build) {
        fs.mkdirSync(dir, { recursive: true });
        compile(binary);
    }
    const bytes = fs.readFileSync(binary);
    if (bytes.readUInt32BE() !== 0x7f454c46 || bytes.readUInt16LE(18) !== machine) throw new Error(binary);
    fs.accessSync(binary, fs.constants.X_OK);
    const expected = JSON.stringify({ target, zig: version, source, wrapper: digest(fs.readFileSync(path.join(CBM_SRC_DIR, wrapper))),
        recipe: digest(JSON.stringify(args)), sha256: digest(bytes) }, null, 2) + '\n';
    if (build) fs.writeFileSync(manifest, expected);
    if (fs.readFileSync(manifest, 'utf8') !== expected) throw new Error('Stale native semantic package ' + arch);
    console.log('Verified native semantic engine', arch, bytes.length);
    // The manifest only records a digest. Rebuilding proves the committed bytes come from this source.
    if (reproduce) {
        const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-native-semantic-'));
        try {
            const rebuilt = path.join(temporary, 'semantic');
            compile(rebuilt);
            if (digest(fs.readFileSync(rebuilt)) !== digest(bytes)) throw new Error('Native semantic engine does not match its source for ' + arch);
            console.log('Reproduced native semantic engine', arch);
        } finally {
            fs.rmSync(temporary, { recursive: true, force: true });
        }
    }
}
