// The MCP host reads artifacts. Its index and sync workers only stage them.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { retrieve } from './native.mjs';
import { generationReaders } from './generations.mjs';
import { project, terms } from './publication.mjs';

const require = createRequire(import.meta.url);
if (process.env.LOCAL_QUERY_CONFIG) {
  const config = JSON.parse(fs.readFileSync(process.env.LOCAL_QUERY_CONFIG));
  const workers = ['mutation-index-worker.js', 'mutation-sync-worker.js']
    .map(name => join(dirname(config.runtimeEntry), 'server', name));
  if (workers.includes(process.argv[1])) install({ ...config, writerOnly: true });
  if (process.argv[1] === config.runtimeEntry) {
    const readers = install(config);
    process.stdin.once('end', () => { void readers.close(); });
  }
}

export function install({ coreEntry, runtimeEntry, binary, arm, log, writerOnly = false }) {
  const record = event => fs.appendFileSync(log, JSON.stringify(event) + '\n');
  const { LanceDbVectorDatabase } = require(join(dirname(coreEntry), 'vectordb/lancedb-vectordb.js'));
  const { validateVectorFilter, compileVectorFilterPredicate } = require(join(dirname(coreEntry), 'vectordb/filters.js'));
  const { PublicationStore, resolvePublicationGenerationRoot } = require(join(dirname(coreEntry), 'generation/publication-store.js'));
  const { JsonNavigationStore } = require(coreEntry);
  const tokenize = arm === 'identifiers'
    ? require(join(dirname(runtimeEntry), 'core/search-symbol-metadata-bm25.js')).tokenizeMetadataField
    : terms;
  const analyzer = arm === 'identifiers' ? arm : 'bm25';
  const readers = generationReaders({ binary, analyzer, record });
  const enabled = arm !== 'lance';
  if (enabled) {
    LanceDbVectorDatabase.prototype.stageQueryArtifact = async function (candidate) {
      if (this.databasePath !== process.env.LANCEDB_PATH) throw Error('wrong database path');
      const store = new JsonNavigationStore({ persistentSnapshots: false });
      await project({ candidate, store, database: await this.getConnection(), binary, tokenize, analyzer });
      record({ op: 'stage', collection: candidate.collectionName });
    };
    if (writerOnly) return readers;
    const acquire = PublicationStore.prototype.acquireRef;
    PublicationStore.prototype.acquireRef = function (root, ref) {
      const lease = acquire.call(this, root, ref);
      if (!lease || ref.publication.status !== 'complete' || this.stateRoot !== process.env.SATORI_STATE_ROOT) return lease;
      try {
        return readers.bind(lease, resolvePublicationGenerationRoot(root, lease.id, this.stateRoot));
      } catch (error) {
        lease.release();
        throw error;
      }
    };
  }

  for (const method of ['retrieveDense', 'retrieveLexical']) {
    const original = LanceDbVectorDatabase.prototype[method];
    LanceDbVectorDatabase.prototype[method] = async function (collection, request) {
      const start = performance.now();
      const binding = enabled && this.databasePath === process.env.LANCEDB_PATH && readers.forCollection(collection);
      const dense = method === 'retrieveDense';
      const eligible = dense
        ? request.vector.length === 256 && request.vector.every(Number.isFinite)
        : arm !== 'mixed';
      let hits;
      if (binding && eligible) {
        try {
          const admit = request.filter && compileVectorFilterPredicate(validateVectorFilter(request.filter));
          const query = dense ? request.vector.join(' ') : tokenize(request.query).join(' ');
          const operation = dense ? 'dense' : request.matchMode === 'any_terms' ? 'lex' : 'all';
          hits = await retrieve(readers.worker(binding), request, operation, query, admit);
        } catch (error) {
          record({ op: 'error', message: error.message });
          throw error;
        }
      }
      const op = hits ? (dense ? 'dense' : 'lex') : method;
      hits ??= await original.call(this, collection, request);
      record({ op, ms: performance.now() - start, match: request.matchMode, filter: request.filter?.kind,
        limit: request.limit, length: hits.length, arm, path: this.databasePath === process.env.LANCEDB_PATH });
      return hits;
    };
  }
  if (!enabled) return readers;
  const original = JsonNavigationStore.prototype;
  const manifest = original.getManifest;
  const adjacency = original.getRelationshipAdjacency;
  const bound = readers.forNavigation;
  function read(binding, prefix, id) {
    const value = readers.get(binding, prefix + ':' + id);
    binding.lookups ??= new Set();
    if (value && !binding.lookups.has(prefix)) {
      record({ op: 'nav', prefix, publication: binding.publication });
      binding.lookups.add(prefix);
    }
    return value;
  }

  // Keep the normal registry for validation, enumeration and file/span indexes.
  // Only keyed symbol access and the two adjacency directions are selective.
  original.getManifest = async function (input) {
    const state = await manifest.call(this, input);
    const b = bound(input);
    if (!b || state.status !== 'ok' || state.manifestHash !== b.registryHash) return state;
    // The same registry can outlive a closed reader and later be pinned again.
    const views = b.views ??= new WeakMap();
    if (!views.has(state.registry)) {
      const symbolsByInstanceId = new Proxy(state.registry.symbolsByInstanceId, {
        get(map, prop) {
          if (prop === 'get') return id => read(b, 's', id);
          const value = Reflect.get(map, prop, map);
          return typeof value === 'function' ? value.bind(map) : value;
        },
      });
      views.set(state.registry, { ...state.registry, symbolsByInstanceId });
    }
    return { ...state, registry: views.get(state.registry) };
  };
  original.getRelationshipAdjacency = async function (input) {
    const b = bound(input);
    if (!b || input.expectedSymbolRegistryManifestHash !== b.registryHash) return adjacency.call(this, input);
    const verified = await this.verifyRelationships({ ...input, expectedRelationshipManifestHash: b.relationshipHash });
    if (verified.status !== 'ok') return verified;
    const bucket = prefix => ({ get: id => read(b, prefix, id) });
    return { ...verified, warnings: [], adjacency: {
      recordsBySourceInstanceId: bucket('out'), recordsByTargetInstanceId: bucket('in'),
      recordCount: b.recordCount, validatedRecordCount: b.validatedRecordCount,
    } };
  };
  return readers;
}
