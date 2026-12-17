import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { verifiedExecutable } from './native-executable';

test('packed binaries regain execute permission only after manifest verification', t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-native-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const file = path.join(directory, 'semantic');
    const sha256 = createHash('sha256').update('original').digest('hex');
    fs.writeFileSync(path.join(directory, 'manifest.json'), JSON.stringify({ sha256 }));
    fs.writeFileSync(file, 'corrupt', { mode: 0o644 });
    assert.throws(() => verifiedExecutable(file));
    assert.equal(fs.statSync(file).mode & 0o111, 0);
    fs.writeFileSync(file, 'original');
    assert.equal(verifiedExecutable(file), file);
    fs.accessSync(file, fs.constants.X_OK);
});
