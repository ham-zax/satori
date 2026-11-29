import assert from 'node:assert/strict';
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
