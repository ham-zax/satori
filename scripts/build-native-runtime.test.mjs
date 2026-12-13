import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { readNativeRuntimeVersions, nativeRuntimeSourceDigest } from './build-native-runtime.mjs';

test('native build reads both canonical protocol owners and rejects missing/ambiguous versions', () => {
  assert.deepEqual(readNativeRuntimeVersions(
    'export const SATORI_NATIVE_RUNTIME_PROTOCOL_VERSION = 9 as const;',
    'export const SHARED_RUNTIME_PROTOCOL_VERSION = 4;',
  ), { native: 9, shared: 4 });
  assert.throws(() => readNativeRuntimeVersions('', 'export const SHARED_RUNTIME_PROTOCOL_VERSION = 4;'));
  assert.throws(() => readNativeRuntimeVersions(
    'export const SATORI_NATIVE_RUNTIME_PROTOCOL_VERSION = 0 as const;',
    'export const SHARED_RUNTIME_PROTOCOL_VERSION = 4;',
  ));
});

test('native asset verification requires and pins the LateOn sibling on both architectures', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-native-package-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const crate = path.join(root, 'packages/mcp/native/runtime-transport');
  const assets = path.join(root, 'packages/mcp/assets/runtime-transport');
  const write = (file, content) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  };
  const digest = bytes => createHash('sha256').update(bytes).digest('hex');
  const script = path.join(root, 'scripts/build-native-runtime.mjs');
  write(script, fs.readFileSync(new URL('./build-native-runtime.mjs', import.meta.url)));
  write(path.join(crate, 'Cargo.toml'), '[package]\nname="fixture"\n');
  write(path.join(crate, 'Cargo.lock'), '# locked\n');
  write(path.join(crate, 'rust-toolchain.toml'), '[toolchain]\nchannel="1.97.1"\n');
  write(path.join(crate, 'src/main.rs'), 'fn main() {}\n');
  write(path.join(crate, 'src/bin/satori-lateon.rs'), 'fn main() {}\n');
  write(path.join(crate, 'THIRD_PARTY_NOTICES.txt'), 'notices');
  write(path.join(assets, 'THIRD_PARTY_NOTICES.txt'), 'notices');
  write(path.join(root, 'packages/core/src/runtime-contract.ts'), 'export const SATORI_NATIVE_RUNTIME_PROTOCOL_VERSION = 1;');
  write(path.join(root, 'packages/mcp/src/server/shared-runtime-identity.ts'), 'export const SHARED_RUNTIME_PROTOCOL_VERSION = 2;');

  const sourceSha256 = nativeRuntimeSourceDigest(crate, { native: 1, shared: 2 });
  const transport = Buffer.from('transport fixture');
  const workers = {};
  for (const [architecture, machine] of [['x64', 62], ['arm64', 183]]) {
    const directory = path.join(assets, 'linux-' + architecture);
    const worker = Buffer.alloc(64);
    worker.writeUInt32BE(0x7f454c46);
    worker[4] = 2;
    worker[5] = 1;
    worker.writeUInt16LE(machine, 18);
    workers[architecture] = worker;
    write(path.join(directory, 'satori-runtime-transport'), transport);
    write(path.join(directory, 'satori-lateon'), worker);
    write(path.join(directory, 'manifest.json'), JSON.stringify({
      protocolVersion: 1, sharedProtocolVersion: 2, platform: 'linux', architecture,
      executable: 'satori-runtime-transport', sha256: digest(transport), lateOnSha256: digest(worker), sourceSha256,
    }));
  }
  const run = flag => spawnSync(process.execPath, [script, flag], { encoding: 'utf8' });
  const refresh = run('--refresh-pins');
  assert.equal(refresh.status, 0, refresh.stderr);
  const pins = path.join(root, 'packages/mcp/src/server/native-runtime-assets.ts');
  const generated = fs.readFileSync(pins, 'utf8');
  assert.ok(generated.includes(`"arm64": "${digest(workers.arm64)}"`));
  const verify = run('--verify');
  assert.equal(verify.status, 0, verify.stderr);

  write(pins, generated.replace(digest(workers.arm64), '0'.repeat(64)));
  assert.match(run('--verify').stderr, /asset pins are stale/);
  write(pins, generated);

  const armWorker = path.join(assets, 'linux-arm64/satori-lateon');
  const tampered = Buffer.from(workers.arm64);
  tampered[63] = 1;
  write(armWorker, tampered);
  assert.match(run('--verify').stderr, /satori-lateon manifest integrity is invalid: linux-arm64/);
  write(armWorker, workers.x64);
  assert.match(run('--verify').stderr, /wrong ELF architecture for linux-arm64/);
  fs.unlinkSync(armWorker);
  assert.match(run('--verify').stderr, /Missing or invalid satori-lateon binary/);
});

test('native source digest binds locked source and protocol values but excludes build outputs', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-native-build-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'Cargo.toml'), '[package]\nname="fixture"\n');
  fs.writeFileSync(path.join(root, 'Cargo.lock'), '# locked\n');
  fs.writeFileSync(path.join(root, 'rust-toolchain.toml'), '[toolchain]\nchannel="1.97.1"\n');
  fs.writeFileSync(path.join(root, 'src', 'main.rs'), 'fn main() {}\n');
  const first = nativeRuntimeSourceDigest(root, { native: 1, shared: 2 });
  fs.mkdirSync(path.join(root, 'target'));
  fs.writeFileSync(path.join(root, 'target', 'ignored'), 'build output');
  assert.equal(nativeRuntimeSourceDigest(root, { native: 1, shared: 2 }), first);
  assert.notEqual(nativeRuntimeSourceDigest(root, { native: 2, shared: 2 }), first);
  fs.appendFileSync(path.join(root, 'src', 'main.rs'), '// changed\n');
  assert.notEqual(nativeRuntimeSourceDigest(root, { native: 1, shared: 2 }), first);
});
