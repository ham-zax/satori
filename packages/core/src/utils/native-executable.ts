import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function verifiedExecutable(file: string): string {
    const manifest = path.join(path.dirname(file), 'manifest.json');
    const { sha256 } = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    if (createHash('sha256').update(fs.readFileSync(file)).digest('hex') !== sha256) {
        throw new Error('Invalid native executable digest');
    }
    // pnpm packs non-bin assets as 0644. Only restore mode after checking the bytes.
    if (!(fs.statSync(file).mode & 0o111)) fs.chmodSync(file, 0o755);
    return file;
}
