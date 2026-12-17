import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const core = resolve(import.meta.dirname, '../packages/core');
const nativePackages = resolve(import.meta.dirname, '../packages');
const source = 'native/local-query.rs';
const modules = ['native/source-observation.rs'];
const hash = file => createHash('sha256').update(readFileSync(file)).digest('hex');
const [mode, selected] = process.argv.slice(2);
if (mode !== '--verify' && mode !== '--build') throw new Error('Specify --verify or --build [x64|arm64]');
if (selected && !['x64', 'arm64'].includes(selected)) throw new Error('Unsupported architecture');
for (const arch of selected ? [selected] : ['x64', 'arm64']) {
    const target = (arch === 'x64' ? 'x86_64' : 'aarch64') + '-unknown-linux-musl';
    const directory = join(nativePackages, 'native-linux-' + arch, 'assets/local-query');
    const output = join(directory, 'query');
    const manifest = join(directory, 'manifest.json');
    if (mode === '--build') {
        const sysroot = process.env.SATORI_RUST_SYSROOT;
        execFileSync('rustc', ['+1.97.1', '--edition=2021', '-O', '-Dwarnings', '-C', 'strip=symbols',
            '-C', 'linker=rust-lld', '-C', 'link-self-contained=yes', '--target', target,
            ...(sysroot ? ['--sysroot', sysroot] : []), source, '-o', output], { cwd: core, stdio: 'inherit' });
    }
    const expected = JSON.stringify({ target, source: hash(join(core, source)),
        modules: Object.fromEntries(modules.map(file => [file, hash(join(core,file))])),
        sha256: hash(output) }, null, 2) + '\n';
    if (mode === '--build') writeFileSync(manifest, expected);
    if (readFileSync(manifest, 'utf8') !== expected) throw new Error('Stale local query engine for ' + target);
}
