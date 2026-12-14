import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { packReleaseCandidates } from './release-workspace.mjs';
import { RELEASE_ORDER, RELEASE_PACKAGES } from './release-graph.mjs';

test('packReleaseCandidates packs every graph package once and binds digests to the commit', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-pack-cwd-'));
  const destDir = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-pack-dest-'));
  const versions = {};
  for (const key of RELEASE_ORDER) {
    const pkg = RELEASE_PACKAGES[key];
    versions[key] = `1.0.${RELEASE_ORDER.indexOf(key)}`;
    fs.mkdirSync(path.join(cwd, pkg.directory), { recursive: true });
    fs.writeFileSync(
      path.join(cwd, pkg.directory, 'package.json'),
      JSON.stringify({ name: pkg.name, version: versions[key], dependencies: {} }),
    );
  }
  const packedRoots = [];
  const result = packReleaseCandidates({
    cwd,
    destDir,
    expectedCommit: 'abc123',
    packImpl: (packageRoot, dir) => {
      packedRoots.push(packageRoot);
      const manifest = JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8'));
      const file = path.join(dir, `${manifest.name.replace(/^@/, '').replace('/', '-')}-${manifest.version}.tgz`);
      fs.writeFileSync(file, `bytes-${manifest.name}`);
      return file;
    },
  });
  assert.equal(packedRoots.length, RELEASE_ORDER.length);
  assert.equal(result.manifest.commit, 'abc123');
  for (const key of RELEASE_ORDER) {
    const entry = result.manifest.files[key];
    assert.equal(entry.name, RELEASE_PACKAGES[key].name);
    assert.equal(entry.version, versions[key]);
    assert.equal(entry.sha256, result.sha256ByKey[key]);
    assert.equal(
      entry.sha256,
      crypto.createHash('sha256').update(fs.readFileSync(path.join(destDir, entry.file))).digest('hex'),
    );
  }
  const written = JSON.parse(fs.readFileSync(path.join(destDir, 'satori-tarballs.json'), 'utf8'));
  assert.deepEqual(written, result.manifest);
});
