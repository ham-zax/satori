import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
    captureFileWitness, fileWitnessEqual, isRegularFileStat, readFileWitnessSync,
    readStableFileWithWitnessSync, type FileWitness,
} from './file-witness';

function tempRoot(): string {
    return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'satori-file-witness-')));
}

function existingWitness(witness: FileWitness): Extract<FileWitness, { exists: true }> {
    if (!witness.exists) throw new Error('expected an exists witness');
    return witness;
}

test('file witness reports ENOENT and ENOTDIR paths as absent', () => {
    const root = tempRoot();
    try {
        const missing = readFileWitnessSync(path.join(root, 'missing.txt'));
        assert.deepEqual(missing.witness, { exists: false });
        assert.equal(missing.stat, undefined);

        const nestedParentMissing = readFileWitnessSync(path.join(root, 'no/such/file.txt'));
        assert.deepEqual(nestedParentMissing.witness, { exists: false });

        // A path underneath a regular file is ENOTDIR, not an error.
        const regular = path.join(root, 'regular.txt');
        fs.writeFileSync(regular, 'bytes');
        const underFile = readFileWitnessSync(path.join(regular, 'child.txt'));
        assert.deepEqual(underFile.witness, { exists: false });
        assert.equal(underFile.stat, undefined);

        const underFileFollowed = readFileWitnessSync(path.join(regular, 'child.txt'), { followSymlinks: true });
        assert.deepEqual(underFileFollowed.witness, { exists: false });
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('file witness captures every bigint field of a regular file', () => {
    const root = tempRoot();
    try {
        const file = path.join(root, 'data.txt');
        fs.writeFileSync(file, 'hello witness');
        const { witness, stat } = readFileWitnessSync(file);
        const existing = existingWitness(witness);
        const bigStat = fs.statSync(file, { bigint: true });
        assert.equal(typeof existing.dev, 'bigint');
        assert.equal(existing.dev, bigStat.dev);
        assert.equal(existing.ino, bigStat.ino);
        assert.equal(existing.size, bigStat.size);
        assert.equal(existing.mtimeNs, bigStat.mtimeNs);
        assert.equal(existing.ctimeNs, bigStat.ctimeNs);
        assert.equal(existing.size, BigInt(fs.readFileSync(file).length));
        assert.ok(stat, 'a present file returns its stat alongside the witness');
        assert.equal(stat.ino, bigStat.ino);
        assert.equal(isRegularFileStat(stat), true);
        assert.deepEqual(captureFileWitness(bigStat), existing);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('captureFileWitness converts a mocked regular Stats cleanly', () => {
    // A mocked fs.statSync that ignores `{ bigint: true }` (or overrides
    // fields with numbers, as older mocks do) must still yield a witness
    // instead of crashing on undefined bigint fields.
    const regular = {
        dev: 7,
        ino: 9,
        size: 11,
        mode: 0o100644,
        mtimeMs: 1234.5678,
        ctimeMs: 2345.25,
    } as unknown as fs.BigIntStats;
    const fromRegular = captureFileWitness(regular);
    assert.equal(fromRegular.dev, 7n);
    assert.equal(fromRegular.ino, 9n);
    assert.equal(fromRegular.size, 11n);
    assert.equal(fromRegular.mtimeNs, BigInt(Math.round(1234.5678 * 1_000_000)));
    assert.equal(fromRegular.ctimeNs, BigInt(Math.round(2345.25 * 1_000_000)));
    assert.equal(isRegularFileStat(regular), true);

    const mixed = {
        dev: 7n,
        ino: 9n,
        size: 11,
        mode: 0o100644n,
        mtimeNs: 5n,
        ctimeNs: 6n,
        mtimeMs: 9999,
        ctimeMs: 8888,
    } as unknown as fs.BigIntStats;
    const fromMixed = captureFileWitness(mixed);
    assert.equal(fromMixed.size, 11n, 'a number-overridden bigint size converts to bigint');
    assert.equal(fromMixed.mtimeNs, 5n, 'native nanosecond fields win over milliseconds');
    assert.equal(fromMixed.ctimeNs, 6n);
});

test('file witness equality compares existence and every single field', () => {
    const base: Extract<FileWitness, { exists: true }> = {
        exists: true,
        dev: 10n,
        ino: 20n,
        size: 30n,
        mtimeNs: 40n,
        ctimeNs: 50n,
    };
    assert.equal(fileWitnessEqual(base, { ...base }), true);
    assert.equal(fileWitnessEqual(base, base), true);
    for (const field of ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'] as const) {
        assert.equal(
            fileWitnessEqual(base, { ...base, [field]: base[field] + 1n }),
            false,
            `mutating only ${field} must make witnesses unequal`,
        );
    }
    assert.equal(fileWitnessEqual({ exists: false }, { exists: false }), true);
    assert.equal(fileWitnessEqual({ exists: false }, base), false);
    assert.equal(fileWitnessEqual(base, { exists: false }), false);
});

test('file witness stats the link by default and the target when following symlinks', () => {
    const root = tempRoot();
    try {
        const target = path.join(root, 'target.txt');
        fs.writeFileSync(target, 'target-bytes');
        const link = path.join(root, 'link.txt');
        fs.symlinkSync(target, link);

        const linkStat = fs.lstatSync(link, { bigint: true });
        const viaLstat = readFileWitnessSync(link);
        const linkWitness = existingWitness(viaLstat.witness);
        assert.equal(linkWitness.ino, linkStat.ino);
        assert.equal(linkWitness.size, linkStat.size);
        assert.equal(linkWitness.size, BigInt(target.length), 'the link size is its target path length');
        assert.ok(viaLstat.stat);
        assert.equal(isRegularFileStat(viaLstat.stat), false, 'a symlink itself is not a regular file');

        const targetStat = fs.statSync(target, { bigint: true });
        const viaFollow = readFileWitnessSync(link, { followSymlinks: true });
        const targetWitness = existingWitness(viaFollow.witness);
        assert.equal(targetWitness.ino, targetStat.ino);
        assert.equal(targetWitness.size, BigInt('target-bytes'.length));
        assert.ok(viaFollow.stat);
        assert.equal(isRegularFileStat(viaFollow.stat), true);
        assert.equal(fileWitnessEqual(linkWitness, targetWitness), false);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('file witness sees a dangling symlink itself but not its missing target', () => {
    const root = tempRoot();
    try {
        const link = path.join(root, 'dangling.txt');
        fs.symlinkSync(path.join(root, 'absent.txt'), link);
        assert.equal(existingWitness(readFileWitnessSync(link).witness).exists, true);
        assert.deepEqual(readFileWitnessSync(link, { followSymlinks: true }).witness, { exists: false });
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('file witness rethrows unexpected IO errors instead of reporting absence', () => {
    const root = tempRoot();
    try {
        const loop = path.join(root, 'loop.txt');
        fs.symlinkSync(loop, loop);
        assert.throws(
            () => readFileWitnessSync(loop, { followSymlinks: true }),
            (error: unknown) => (error as NodeJS.ErrnoException).code === 'ELOOP',
            'a symlink loop is a real IO error, not a missing file',
        );
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('stable read returns a witness for an unchanged regular file', () => {
    const root = tempRoot();
    try {
        const file = path.join(root, 'stable.txt');
        fs.writeFileSync(file, 'stable content');
        let statIno: bigint | undefined;
        const { value, witness } = readStableFileWithWitnessSync(file, (beforeStat) => {
            statIno = beforeStat.ino;
            return fs.readFileSync(file, 'utf8');
        });
        assert.equal(value, 'stable content');
        assert.ok(witness, 'an unchanged file yields the before witness');
        assert.equal(witness.ino, statIno as bigint);
        assert.ok(fileWitnessEqual(witness, existingWitness(readFileWitnessSync(file).witness)));
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('stable read refuses to stamp a witness after a same-size atomic rename replacement', () => {
    const root = tempRoot();
    try {
        const file = path.join(root, 'replaced.txt');
        fs.writeFileSync(file, 'aaaaaaaaaa');
        const beforeWitness = existingWitness(readFileWitnessSync(file).witness);
        const { value, witness } = readStableFileWithWitnessSync(file, () => {
            // A concurrent writer atomically replaces the file with a
            // same-size document while the read is in flight.
            const replacement = `${file}.replacement.tmp`;
            fs.writeFileSync(replacement, 'bbbbbbbbbb');
            fs.renameSync(replacement, file);
            return fs.readFileSync(file, 'utf8');
        });
        assert.equal(value, 'bbbbbbbbbb', 'the reader value is the callback result');
        assert.equal(witness, undefined, 'a replaced file must never yield a stampable witness');
        assert.equal(
            fileWitnessEqual(beforeWitness, existingWitness(readFileWitnessSync(file).witness)),
            false,
            'the replacement really is a different generation (new inode)',
        );
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('stable read yields no witness when the file is deleted during the read', () => {
    const root = tempRoot();
    try {
        const file = path.join(root, 'deleted.txt');
        fs.writeFileSync(file, 'gone soon');
        const { value, witness } = readStableFileWithWitnessSync(file, () => {
            const content = fs.readFileSync(file, 'utf8');
            fs.unlinkSync(file);
            return content;
        });
        assert.equal(value, 'gone soon');
        assert.equal(witness, undefined);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('stable read yields no witness for a directory', () => {
    const root = tempRoot();
    try {
        const { value, witness } = readStableFileWithWitnessSync(root, () => 'directory read');
        assert.equal(value, 'directory read');
        assert.equal(witness, undefined, 'only regular files can carry a stampable witness');
        assert.equal(isRegularFileStat(fs.statSync(root, { bigint: true })), false);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});
