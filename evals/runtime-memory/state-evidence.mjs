import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const hash = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const inside = (candidate, root) => candidate === root || candidate.startsWith(root + path.sep);
const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function readRegularJson(filePath, maximum = 1024 * 1024) {
  let descriptor;
  try {
    descriptor = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const before = fs.fstatSync(descriptor);
    if (!before.isFile() || before.size > maximum) throw new Error('not a bounded regular file');
    const bytes = fs.readFileSync(descriptor);
    const after = fs.fstatSync(descriptor);
    if (bytes.length > maximum || before.dev !== after.dev || before.ino !== after.ino
        || before.size !== after.size || before.mtimeMs !== after.mtimeMs) throw new Error('file changed while read');
    return { exists: true, value: JSON.parse(bytes.toString('utf8')), sha256: hash(bytes), bytes: bytes.length };
  } catch (error) {
    if (error.code === 'ENOENT') return { exists: false };
    throw error;
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
}

// Read-only proof. Persistent generation/terminal receipts are expected after a
// released mutation; a nonempty mutation-leases directory is not an active lease.
export function inspectParkedAuthorityFiles(stateRoot) {
  if (!path.isAbsolute(stateRoot)) throw new Error('State root must be absolute');
  const failures = [];
  const mutations = [];
  const directory = path.join(stateRoot, 'runtime', 'mutation-leases');
  let entries = [];
  try { entries = fs.readdirSync(directory).sort(); }
  catch (error) { if (error.code !== 'ENOENT') failures.push({ code: 'mutation_directory_unreadable' }); }
  for (const name of entries) {
    if (!/^[a-f0-9]{64}\.json$/.test(name)) {
      failures.push({ code: name.includes('.lock') ? 'mutation_lock_present' : 'unexpected_mutation_artifact', name });
      continue;
    }
    try {
      const read = readRegularJson(path.join(directory, name));
      if (!read.exists) { failures.push({ code: 'mutation_receipt_disappeared', name }); continue; }
      const value = read.value;
      if (!record(value) || value.formatVersion !== 'v1' || !path.isAbsolute(value.canonicalRoot ?? '')
          || !Number.isSafeInteger(value.generation) || value.generation < 0
          || hash(value.canonicalRoot) + '.json' !== name) {
        failures.push({ code: 'invalid_mutation_receipt', name }); continue;
      }
      mutations.push({
        name, sha256: read.sha256, generation: value.generation,
        leasePresent: Object.hasOwn(value, 'lease'),
        terminalPhase: value.terminalOperation?.phase ?? null,
      });
      if (Object.hasOwn(value, 'lease')) failures.push({ code: 'mutation_lease_present', name });
    } catch { failures.push({ code: 'mutation_receipt_unreadable', name }); }
  }

  const ownerDirectory = path.join(stateRoot, 'runtime-owner');
  const ownerPath = path.join(ownerDirectory, 'owners.json');
  let owners = null;
  let ownerReceipt = null;
  try {
    const read = readRegularJson(ownerPath);
    ownerReceipt = { exists: read.exists, ...(read.sha256 ? { sha256: read.sha256 } : {}) };
    if (!read.exists) owners = [];
    else if (!record(read.value) || read.value.formatVersion !== 'v1' || !Array.isArray(read.value.owners)) {
      failures.push({ code: 'invalid_runtime_owner_registry' });
    } else {
      owners = read.value.owners.map((owner) => ({
        ownerId: typeof owner.ownerId === 'string' ? owner.ownerId : null,
        pid: Number.isSafeInteger(owner.pid) ? owner.pid : null,
        processStartTime: typeof owner.processStartTime === 'string' ? owner.processStartTime : null,
      }));
      if (owners.length) failures.push({ code: 'runtime_owner_records_remain', count: owners.length });
    }
  } catch { failures.push({ code: 'runtime_owner_registry_unreadable' }); }
  try {
    const names = fs.readdirSync(ownerDirectory).filter((name) => name !== 'owners.json');
    if (names.length) failures.push({ code: 'runtime_owner_lock_or_unexpected_artifact', names });
  } catch (error) {
    if (error.code !== 'ENOENT') failures.push({ code: 'runtime_owner_directory_unreadable' });
  }
  return {
    passed: failures.length === 0, stateRoot, mutations, owners, ownerReceipt, failures,
    publicationReadLeaseEvidence: 'Process-local PublicationStore read-leases require the prepared drain receipt and verified engine/process-group exit; no durable read-lease file exists.',
  };
}

export function readExecutionPlanReceipt(receiptPath) {
  const stat = fs.lstatSync(receiptPath);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 64 * 1024
      || (stat.mode & 0o077) !== 0 || (typeof process.getuid === 'function' && stat.uid !== process.getuid())) {
    throw new Error('Plan receipt is not a private bounded regular file');
  }
  const text = fs.readFileSync(receiptPath, 'utf8');
  if (!text || !text.endsWith('\n')) throw new Error('Plan receipt is missing or incomplete');
  const rows = text.trimEnd().split('\n').map((line) => JSON.parse(line));
  const keys = new Set();
  for (const row of rows) {
    if (!record(row) || !['enginePid', 'workerPid', 'sequence', 'encoderSessions', 'intraOpThreads']
      .every((name) => Number.isSafeInteger(row[name]) && row[name] > 0)
      || !Number.isSafeInteger(row.recordedAtMs) || !/^[a-f0-9]{64}$/.test(row.profileDigest ?? '')
      || typeof row.profileId !== 'string' || !row.profileId
      || typeof row.modelRevision !== 'string' || !row.modelRevision) {
      throw new Error('Invalid actual execution-plan receipt');
    }
    const key = row.enginePid + ':' + row.workerPid + ':' + row.sequence;
    if (keys.has(key)) throw new Error('Duplicate execution-plan observation');
    keys.add(key);
  }
  const plans = [...new Map(rows.map((row) => {
    const plan = { encoderSessions: row.encoderSessions, intraOpThreads: row.intraOpThreads,
      profileId: row.profileId, profileDigest: row.profileDigest, modelRevision: row.modelRevision };
    return [JSON.stringify(plan), plan];
  })).values()].sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
  return { sha256: hash(text), bytes: stat.size, rows, plans };
}

// Resolve existing symlink components even when their final target no longer
// exists. A dangling model/cache link into a cleanup root must still fail.
export function resolvePathReference(input, maximumLinks = 40) {
  if (!path.isAbsolute(input)) throw new Error('Resolved artifact references must be absolute');
  let current = path.resolve(input);
  for (let followed = 0; followed <= maximumLinks; followed++) {
    const parsed = path.parse(current);
    const pieces = current.slice(parsed.root.length).split(path.sep).filter(Boolean);
    let prefix = parsed.root;
    let changed = false;
    for (let index = 0; index < pieces.length; index++) {
      prefix = path.join(prefix, pieces[index]);
      let stat;
      try { stat = fs.lstatSync(prefix); }
      catch (error) {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return current;
        throw error;
      }
      if (!stat.isSymbolicLink()) continue;
      const target = fs.readlinkSync(prefix);
      current = path.resolve(path.dirname(prefix), target, ...pieces.slice(index + 1));
      changed = true;
      break;
    }
    if (!changed) return current;
  }
  throw new Error('Artifact reference has a symlink loop');
}

export function auditCleanupReferences(references, cleanupRoots) {
  if (!references.length || !cleanupRoots.length || cleanupRoots.some((root) => !path.isAbsolute(root))) {
    throw new Error('Cleanup path audit requires explicit references and roots');
  }
  const forbidden = cleanupRoots.map((root) => path.resolve(root));
  const failures = [];
  const rows = references.map(({ label, path: declaredPath }) => {
    try {
      const resolvedPath = resolvePathReference(declaredPath);
      const matchedRoots = forbidden.filter((root) =>
        inside(path.resolve(declaredPath), root) || inside(resolvedPath, root));
      if (matchedRoots.length) failures.push({ label, code: 'references_cleanup_root', matchedRoots });
      return { label, declaredPath, resolvedPath, matchedRoots };
    } catch {
      failures.push({ label, code: 'unresolvable_artifact_reference' });
      return { label, declaredPath, resolvedPath: null };
    }
  });
  return { passed: failures.length === 0, references: rows, cleanupRoots: forbidden, failures };
}
