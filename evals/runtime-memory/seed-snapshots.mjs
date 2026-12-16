import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const here = fileURLToPath(import.meta.url);

// Keep the installed reader, decoded navigation and allocator residency out of the measured tree.
// execFile resolves only after the inspector exits and closes its streams.
export async function inspectSeedSnapshots({ coreEntry, stateRoot, roots, prepare = false, corrupt = false }) {
  if (!path.isAbsolute(coreEntry)) throw new Error('coreEntry must be an absolute path');
  if (!path.isAbsolute(stateRoot) || !fs.lstatSync(stateRoot).isDirectory()) throw new Error('Invalid seed directory');
  if (!roots.length || roots.some(root => !path.isAbsolute(root) || fs.realpathSync.native(root) !== root)) {
    throw new Error('Each workspace must have an absolute canonical path');
  }
  if (new Set(roots).size !== roots.length) throw new Error('Duplicate workspace root');
  const payload = JSON.stringify({ coreEntry, stateRoot, roots, prepare, corrupt });
  const { stdout } = await promisify(execFile)(process.execPath, [here, payload]);
  return JSON.parse(stdout);
}

function witness(file) {
  const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  return stat ? [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':') : 'missing';
}

async function inspect(file, input, reader) {
  const before = witness(file);
  const valid = Boolean(await reader(input));
  if (witness(file) !== before) throw new Error('Snapshot changed during verification: ' + file);
  return { valid, witness: valid || before === 'missing' ? before : 'invalid:' + before };
}

async function verifyNavigation(store, input, expectedRelationshipManifestHash, rebuild) {
  const manifest = await store.getManifest(input);
  if (manifest.status !== 'ok') throw new Error('Authoritative symbol registry check failed: ' + input.normalizedRootPath);
  const request = { ...input, expectedSymbolRegistryManifestHash: manifest.manifestHash };
  if (expectedRelationshipManifestHash === undefined) {
    const relationships = await store.getRelationshipManifest(request);
    if (relationships.status !== 'ok') throw new Error('Missing relationship manifest: ' + input.normalizedRootPath);
    expectedRelationshipManifestHash = relationships.manifestHash;
  }
  const verified = await store.verifyRelationships({ ...request, expectedRelationshipManifestHash });
  if (verified.status !== 'ok') throw new Error('Authoritative relationship verification failed: ' + input.normalizedRootPath);
  if (!rebuild) return;
  const adjacency = await store.getRelationshipAdjacency(request);
  if (adjacency.status !== 'ok') {
    throw new Error('Snapshot adjacency rebuild failed: ' + input.normalizedRootPath);
  }
  return { registry: manifest, verification: verified, adjacency };
}

async function inspectRoots({ coreEntry, stateRoot, roots, prepare, corrupt }) {
  const require = createRequire(coreEntry);
  const { JsonNavigationStore } = require('./navigation/store.js');
  const optional = relative => fs.existsSync(path.resolve(path.dirname(coreEntry), relative)) ? require(relative) : null;
  const publication = optional('./generation/publication-store.js');
  const snapshot = optional('./navigation/snapshot.js');
  const base = path.join(stateRoot, 'publications');
  const keys = new Map(roots.map(root => [createHash('sha256').update(root).digest('hex'), root]));
  for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
    if (!entry.isDirectory() || !keys.has(entry.name)) throw new Error('Unaccounted root: ' + entry.name);
  }
  const records = [];
  for (const [key, root] of keys) {
    const directory = path.join(base, key);
    if (!fs.existsSync(directory)) throw new Error('Missing authoritative publication root: ' + root);
    const pointer = JSON.parse(fs.readFileSync(path.join(directory, 'current.json'), 'utf8'));
    const publicationId = pointer.publicationId ?? pointer.activePublicationId;
    if (!publicationId || path.basename(publicationId) !== publicationId || ['.', '..'].includes(publicationId)) {
      throw new Error('Invalid publication id');
    }
    if (publication?.probeCurrentPublicationForPath) {
      const probe = publication.probeCurrentPublicationForPath(root, { stateRoot });
      if (probe.kind !== 'current' || probe.canonicalRoot !== root || probe.publicationId !== publicationId) {
        throw new Error('Core rejected current publication: ' + root);
      }
    }
    const generation = path.join(directory, 'generations', publicationId);
    const navigationRoot = path.join(generation, 'navigation');
    if (fs.realpathSync(navigationRoot) !== navigationRoot) throw new Error('Unexpected symlink in seed navigation');
    const pub = JSON.parse(fs.readFileSync(path.join(generation, 'publication.json'), 'utf8'));
    if (pub.id !== publicationId || pub.canonicalRoot !== root || pub.status !== 'complete' || pub.navigation?.relativeRoot !== 'navigation') {
      throw new Error('Publication descriptor mismatch: ' + root);
    }
    const input = { normalizedRootPath: root, publicationId, navigationRoot };
    // A readable derived file must never mask missing or invalid authoritative shards.
    await verifyNavigation(new JsonNavigationStore({ persistentSnapshots: false }), input, pub.navigation.relationshipManifestHash, false);
    if (!snapshot) {
      records.push({ root, publicationId, validBefore: false, valid: false, witness: 'unsupported' });
      continue;
    }
    const file = snapshot.resolveNavigationSnapshotPath(navigationRoot, publicationId);
    let current = await inspect(file, input, snapshot.readNavigationSnapshot);
    const validBefore = current.valid;
    if (prepare && !validBefore) {
      // Only disposable copies are prepared. Never follow a snapshot symlink or remove a directory.
      if (fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) fs.unlinkSync(file);
      for (const entry of fs.readdirSync(generation, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.startsWith('.' + path.basename(file) + '.') && entry.name.endsWith('.tmp')) {
          fs.unlinkSync(path.join(generation, entry.name));
        }
      }
      const store = new JsonNavigationStore({ persistentSnapshots: true });
      const initialWitness = await snapshot.captureNavigationDirectoryWitness?.(navigationRoot);
      let payload;
      try {
        payload = await verifyNavigation(store, input, pub.navigation.relationshipManifestHash, true);
      } finally {
        await store.drainPendingSnapshotWrites();
      }
      current = await inspect(file, input, snapshot.readNavigationSnapshot);
      // Older readers build on demand. Publication-only readers need an explicit write.
      if (!current.valid && initialWitness && snapshot.writeNavigationSnapshot) {
        await snapshot.writeNavigationSnapshot({ ...input, initialWitness, ...payload });
        current = await inspect(file, input, snapshot.readNavigationSnapshot);
      }
      if (!current.valid) throw new Error('Rebuilt snapshot failed verification: ' + root);
    }
    if (corrupt) {
      if (!current.valid) throw new Error('Corruption control requires a valid snapshot');
      const bytes = fs.readFileSync(file);
      bytes[bytes.length - 1] ^= 1;
      fs.writeFileSync(file, bytes);
      current = await inspect(file, input, snapshot.readNavigationSnapshot);
      if (current.valid) throw new Error('Corrupt snapshot accepted: ' + root);
    }
    records.push({ root, publicationId, validBefore, ...current });
  }
  return records;
}

if (process.argv[1] === here) {
  console.log = console.error;
  process.stdout.write(JSON.stringify(await inspectRoots(JSON.parse(process.argv[2]))));
}
