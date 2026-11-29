// Instrumentation-only input capture. Never loaded by resource acceptance.
// The wrapper forwards every original argument, result and exception unchanged.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';

const entry = process.env.SATORI_CAPTURE_RUNTIME_ENTRY;
if (entry && process.argv[1] && path.resolve(process.argv[1]) === entry) {
  const directory = process.env.SATORI_CAPTURE_DIRECTORY;
  const tagPath = process.env.SATORI_CAPTURE_TAG_PATH;
  if (!path.isAbsolute(directory ?? '') || !path.isAbsolute(tagPath ?? '')) {
    throw new Error('Capture paths must be explicit absolute paths');
  }
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0) {
    throw new Error('Capture directory must be private and regular');
  }
  const modulePath = path.join(path.dirname(entry), 'server/lateon-reranker.js');
  const { LateOnReranker } = await import(pathToFileURL(modulePath).href);
  const original = LateOnReranker.prototype.rerank;
  const digest = (value) => crypto.createHash('sha256').update(value).digest('hex');
  const write = (file, value) => {
    const bytes = Buffer.from(JSON.stringify(value));
    if (bytes.length > 2 * 1024 * 1024) throw new Error('Capture record exceeds its byte bound');
    fs.writeFileSync(path.join(directory, file), bytes, { flag: 'wx', mode: 0o600 });
  };
  let sequence = 0;
  LateOnReranker.prototype.rerank = async function (...args) {
    const memoryAtEntry = process.memoryUsage();
    const sequenceNumber = ++sequence;
    let tag;
    try {
      tag = JSON.parse(fs.readFileSync(tagPath, 'utf8'));
      if (!/^[a-z0-9-]+$/.test(tag.id ?? '') || !/^[a-z0-9-]+$/.test(tag.repo ?? '')) {
        throw new Error('Invalid capture case identity');
      }
      const [query, documents, options] = args;
      if (typeof query !== 'string' || !Array.isArray(documents)
          || documents.some((document) => typeof document !== 'string')) {
        throw new Error('Invalid original reranker input');
      }
      write(tag.repo + '-' + tag.id + '.input.json', {
        schemaVersion: 1, processPid: process.pid, sequence: sequenceNumber,
        case: tag, query, documents, querySha256: digest(query),
        documentSha256: documents.map(digest),
        identities: options?.identities ? [...options.identities] : null,
        signalPresent: Boolean(options?.signal),
        profileId: this.getProfileId(), identity: this.getIdentity(),
        memoryAtEntry,
      });
    } catch {
      process.stderr.write('[runtime-memory-capture] input receipt failed\n');
      tag = null;
    }
    try {
      const result = await original.apply(this, args);
      if (tag) {
        try {
          write(tag.repo + '-' + tag.id + '.result.json', {
            schemaVersion: 1, processPid: process.pid, sequence: sequenceNumber,
            memoryAtReturn: process.memoryUsage(), result,
          });
        } catch { process.stderr.write('[runtime-memory-capture] result receipt failed\n'); }
      }
      return result;
    } catch (error) {
      if (tag) {
        try {
          write(tag.repo + '-' + tag.id + '.error.json', {
            processPid: process.pid, sequence: sequenceNumber,
            memoryAtReturn: process.memoryUsage(),
            error: { name: error.name, message: error.message },
          });
        } catch { /* The original provider error remains authoritative. */ }
      }
      throw error;
    }
  };
}
