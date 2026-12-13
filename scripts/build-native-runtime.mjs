#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const crate = path.join(repository, 'packages/mcp/native/runtime-transport');
const assets = path.join(repository, 'packages/mcp/assets/runtime-transport');
const lateOnExecutable = 'satori-lateon';

export function readNativeRuntimeVersions(core, identity) {
  const read = (source, name) => {
    const matches = [...source.matchAll(new RegExp('export const ' + name + ' = ([0-9]+)(?: as const)?;', 'g'))];
    if (matches.length !== 1 || Number(matches[0][1]) <= 0) throw new Error('Missing or ambiguous canonical native protocol: ' + name);
    return Number(matches[0][1]);
  };
  return { native: read(core, 'SATORI_NATIVE_RUNTIME_PROTOCOL_VERSION'), shared: read(identity, 'SHARED_RUNTIME_PROTOCOL_VERSION') };
}

export function nativeRuntimeSourceDigest(root, versions) {
  const files = ['Cargo.toml', 'Cargo.lock', 'rust-toolchain.toml'];
  if (fs.existsSync(path.join(root, 'build.rs'))) files.push('build.rs');
  const visit = directory => {
    for (const entry of fs.readdirSync(path.join(root, directory), { withFileTypes: true })) {
      const relative = path.posix.join(directory, entry.name);
      if (entry.isDirectory()) visit(relative);
      else if (entry.isFile() && entry.name.endsWith('.rs')) files.push(relative);
      else if (entry.isSymbolicLink()) throw new Error('Native source symlink is not allowed: ' + relative);
    }
  };
  visit('src');
  const hash = crypto.createHash('sha256').update(JSON.stringify(versions));
  for (const file of files.sort()) hash.update(file + '\0').update(fs.readFileSync(path.join(root, file))).update('\0');
  return hash.digest('hex');
}

function command(argv, env) {
  const result = spawnSync(argv[0], argv.slice(1), { cwd: crate, env, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error('Native build command failed: ' + argv[0] + ' (' + result.status + ')');
}
function sha256(bytes) { return crypto.createHash('sha256').update(bytes).digest('hex'); }

function readNativeLateOnBinary(file, architecture) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size < 64 || stat.size > 32 * 1024 * 1024) {
    throw new Error(`Missing or invalid ${lateOnExecutable} binary: ${file}`);
  }
  const bytes = fs.readFileSync(file);
  if (bytes.length < 64 || bytes.readUInt32BE(0) !== 0x7f454c46 || bytes[4] !== 2 || bytes[5] !== 1
      || bytes.readUInt16LE(18) !== (architecture === 'x64' ? 62 : 183)) {
    throw new Error(`${lateOnExecutable} has the wrong ELF architecture for linux-${architecture}: ${file}`);
  }
  return bytes;
}
function readVersions() {
  return readNativeRuntimeVersions(
    fs.readFileSync(path.join(repository, 'packages/core/src/runtime-contract.ts'), 'utf8'),
    fs.readFileSync(path.join(repository, 'packages/mcp/src/server/shared-runtime-identity.ts'), 'utf8'),
  );
}
function writeAtomic(file, content, mode = 0o644) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(temporary, content, { mode });
  fs.renameSync(temporary, file);
}
function manifests(versions, digest, requireBoth) {
  const notice = fs.readFileSync(path.join(crate, 'THIRD_PARTY_NOTICES.txt'));
  if (!notice.equals(fs.readFileSync(path.join(assets, 'THIRD_PARTY_NOTICES.txt')))) {
    throw new Error('Native runtime third-party notices are stale.');
  }
  const pins = {};
  const lateOnPins = {};
  for (const architecture of ['x64', 'arm64']) {
    const directory = path.join(assets, 'linux-' + architecture);
    const manifestPath = path.join(directory, 'manifest.json');
    if (!fs.existsSync(manifestPath)) {
      if (requireBoth) throw new Error('Missing qualified native asset: linux-' + architecture);
      continue;
    }
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (manifest.protocolVersion !== versions.native
        || manifest.sharedProtocolVersion !== versions.shared || manifest.platform !== 'linux'
        || manifest.architecture !== architecture || manifest.executable !== 'satori-runtime-transport'
        || manifest.sourceSha256 !== digest
        || manifest.sha256 !== sha256(fs.readFileSync(path.join(directory, manifest.executable)))) {
      throw new Error('Native asset is stale or its integrity is invalid: linux-' + architecture);
    }
    const lateOn = readNativeLateOnBinary(path.join(directory, lateOnExecutable), architecture);
    if (manifest.lateOnSha256 !== sha256(lateOn)) {
      throw new Error(`${lateOnExecutable} manifest integrity is invalid: linux-${architecture}`);
    }
    pins[architecture] = manifest.sha256;
    lateOnPins[architecture] = manifest.lateOnSha256;
  }
  return { pins, lateOnPins };
}

export function main(argv = process.argv.slice(2)) {
  const versions = readVersions();
  const sourceSha256 = nativeRuntimeSourceDigest(crate, versions);
  const verify = argv.includes('--verify');
  if (verify || argv.includes('--refresh-pins')) {
    const { pins, lateOnPins } = manifests(versions, sourceSha256, !argv.includes('--allow-partial'));
    const pinDeclaration = (name, values) => 'export const ' + name
      + ': Readonly<Partial<Record<"x64" | "arm64", string>>> = ' + JSON.stringify(values, null, 4) + ';\n';
    const generated = '/** Generated by scripts/build-native-runtime.mjs from qualified platform outputs. */\n'
      + pinDeclaration('NATIVE_RUNTIME_ASSET_SHA256', pins)
      + pinDeclaration('NATIVE_LATEON_ASSET_SHA256', lateOnPins);
    const target = path.join(repository, 'packages/mcp/src/server/native-runtime-assets.ts');
    if (verify) {
      if (fs.readFileSync(target, 'utf8') !== generated) throw new Error('Native runtime asset pins are stale.');
    } else writeAtomic(target, generated);
    process.stdout.write(JSON.stringify({ verified: true, sourceSha256, architectures: Object.keys(pins) }) + '\n');
    return;
  }
  if (process.platform !== 'linux' || !['x64', 'arm64'].includes(process.arch)) throw new Error('Build native runtime on its qualified Linux architecture.');
  const toolchain = fs.readFileSync(path.join(crate, 'rust-toolchain.toml'), 'utf8').match(/channel\s*=\s*"([^"]+)"/)?.[1];
  if (!toolchain || !/^\d+\.\d+\.\d+$/.test(toolchain)) throw new Error('Native Rust toolchain must be pinned exactly.');
  const env = { ...process.env,
    SATORI_NATIVE_RUNTIME_PROTOCOL_VERSION: String(versions.native),
    SATORI_SHARED_RUNTIME_PROTOCOL_VERSION: String(versions.shared),
  };
  command(['cargo', '+' + toolchain, 'build', '--release', '--locked', '--offline',
    '--bin', 'satori-runtime-transport', '--bin', lateOnExecutable], env);
  if (nativeRuntimeSourceDigest(crate, readVersions()) !== sourceSha256) throw new Error('Native source changed during compilation; asset was not installed.');
  const release = path.join(crate, 'target/release');
  const transport = fs.readFileSync(path.join(release, 'satori-runtime-transport'));
  const lateOn = readNativeLateOnBinary(path.join(release, lateOnExecutable), process.arch);
  const directory = path.join(assets, 'linux-' + process.arch);
  const rust = spawnSync('rustc', ['+' + toolchain, '--version', '--verbose'], { encoding: 'utf8', env });
  if (rust.status !== 0) throw new Error('Cannot record native compiler provenance.');
  const manifest = {
    protocolVersion: versions.native, sharedProtocolVersion: versions.shared,
    platform: 'linux', architecture: process.arch, executable: 'satori-runtime-transport',
    sha256: sha256(transport), lateOnSha256: sha256(lateOn), sourceSha256, rustVersion: rust.stdout.trim(),
    target: process.arch === 'x64' ? 'x86_64-unknown-linux-gnu' : 'aarch64-unknown-linux-gnu',
  };
  for (const [name, bytes] of [[manifest.executable, transport], [lateOnExecutable, lateOn]]) {
    const executable = path.join(directory, name);
    writeAtomic(executable, bytes, 0o755);
    fs.chmodSync(executable, 0o755);
  }
  writeAtomic(path.join(directory, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  writeAtomic(path.join(assets, 'THIRD_PARTY_NOTICES.txt'), fs.readFileSync(path.join(crate, 'THIRD_PARTY_NOTICES.txt')));
  process.stdout.write(JSON.stringify({ built: process.arch, ...manifest }) + '\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(); } catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
}
