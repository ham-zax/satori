import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

// Reads only the disposable installed gate's state. Do not use Main Satori
// state or Core's mutable PublicationStore from this evidence collector.
const sha = value => createHash('sha256').update(value).digest('hex');
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const validCount = count => Number.isSafeInteger(count) && count >= 0;
function assertPathPart(id) {
  assert.equal(typeof id, 'string', 'missing publication/mutation identifier');
  assert(id.length && !['.', '..'].includes(id) && !/[/\\\0]/u.test(id), 'unsafe publication/mutation identifier');
  return id;
}
function json(file, optional = false) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    assert(fs.fstatSync(fd).isFile(), 'evidence must come from a regular file: ' + file);
    const bytes = fs.readFileSync(fd);
    return { value: JSON.parse(bytes), sha256: sha(bytes) };
  } catch (error) {
    if (optional && error.code === 'ENOENT') return null;
    throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
function sorted(value) {
  if (Array.isArray(value)) return value.map(sorted);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort(compare).map(k => [k, sorted(value[k])]));
  }
  return value;
}
const stableHash = value => sha(JSON.stringify(sorted(value)));
const unorderedHash = values => stableHash(values.map(stableHash).sort(compare));
const bytesOf = offsets => Buffer.from(offsets.buffer, offsets.byteOffset, offsets.byteLength);
const posixPath = p => typeof p === 'string' && !path.isAbsolute(p) && !p.split('/').some(x => !x || x === '.' || x === '..');

export function makeEvidence({ install, workspace, fixture }) {
  // The runner creates and validates this canonical disposable path before launch.
  const canonical = path.resolve(workspace);
  const rootKey = sha(canonical);
  const direct = typeof install === 'string' ? install : undefined;
  const from = install?.sdkPackageJson || install?.entry || install?.runtimeEntry;
  const resolvedRoot = install?.runtimeRoot || install?.root || direct;
  const sdkRequire = createRequire(from || path.join(resolvedRoot, 'package.json'));
  const coreEntry = fs.realpathSync.native(install?.coreEntry || install?.resolution?.['@satori-code/core'] || sdkRequire.resolve('@satori-code/core'));
  if (install?.runtimeRoot) {
    const relative = path.relative(fs.realpathSync.native(install.runtimeRoot), coreEntry);
    assert(relative && !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep),
      'Core resolved outside the isolated installed closure');
  }
  const coreRequire = createRequire(coreEntry);
  const { readSymbolRegistrySidecar } = coreRequire(coreEntry);
  const { readRelationshipSidecar } = coreRequire('./symbols/sidecar-reads.js');
  const { NavigationPack, QUERY_INDEX } = coreRequire('./symbols/navigation-pack.js');
  const { decodeSnapshot } = coreRequire('./navigation/snapshot-codec.js');
  const { readNavigationSnapshot, resolveNavigationSnapshotPath } = coreRequire('./navigation/snapshot.js');
  const { snapshotSymbols, snapshotEdges, lookupRegistryBucket } = coreRequire('./navigation/snapshot-index.js');
  const { openArtifact, documentAt, vectorAt } = coreRequire('./vectordb/native-artifact.js');
  const { IDENTIFIER_POSTINGS_FILE_NAME, parseIdentifierPostingsBuffer } = coreRequire('./navigation/identifier-postings.js');

  const pubs = state => path.join(state, 'publications', rootKey);
  const gen = (state, id) => path.join(pubs(state), 'generations', assertPathPart(id));
  const snapshotPath = (state, id) => resolveNavigationSnapshotPath(path.join(gen(state, id), 'navigation'), id);
  function lease(state) {
    const row = json(path.join(state, 'runtime', 'mutation-leases', rootKey + '.json'), true)?.value;
    if (row === undefined) return null;
    assert.equal(row.formatVersion, 'v1', 'invalid mutation state version');
    assert.equal(row.canonicalRoot, canonical, 'wrong root in mutation state');
    assert(validCount(row.generation), 'invalid mutation generation');
    if (row.lease) {
      assert.equal(row.lease.canonicalRoot, canonical, 'wrong root in mutation lease');
      assert.equal(row.lease.generation, row.generation, 'wrong lease generation');
      assertPathPart(row.lease.operationId);
    }
    if (row.terminalOperation) {
      assert.equal(row.terminalOperation.canonicalRoot, canonical, 'wrong terminal operation root');
      assert.equal(row.terminalOperation.generation, row.generation, 'wrong terminal operation generation');
      assertPathPart(row.terminalOperation.id);
      assert(!row.lease, 'terminal receipt cannot coexist with a live writer lease');
    }
    return row;
  }
  function candidate(state, id) {
    assertPathPart(id);
    const row = json(path.join(pubs(state), 'candidates', id + '.json'), true)?.value;
    if (row === undefined) return null;
    assert.equal(row.version, 1, 'invalid candidate receipt version');
    assert.equal(row.canonicalRoot, canonical, 'wrong root in candidate receipt');
    assert.equal(row.operationId, id, 'wrong operation in candidate receipt');
    assert(['reserved', 'collection_created'].includes(row.phase), 'unexpected candidate phase');
    assert(validCount(row.generation) && row.generation > 0, 'invalid candidate generation');
    assert(/^[A-Za-z0-9_]+$/u.test(row.collectionName), 'invalid candidate native collection name');
    return row;
  }
  function loadCurrent(state) {
    const pointer = json(path.join(pubs(state), 'current.json'));
    assert.equal(pointer.value.version, 1, 'wrong on-disk current-pointer version');
    const id = assertPathPart(pointer.value.publicationId);
    const generation = gen(state, id);
    const saved = json(path.join(generation, 'publication.json'));
    const publication = saved.value;
    assert.equal(publication.version, 2, 'wrong on-disk Publication version');
    assert.equal(publication.id, id, 'current pointer/descriptor mismatch');
    assert.equal(publication.canonicalRoot, canonical, 'Publication was created for another checkout');
    assert.equal(publication.status, 'complete', 'Published index is not complete');
    assert.equal(publication.navigation?.relativeRoot, 'navigation', 'navigation path not canonical');
    assert(validCount(publication.vector?.indexedFiles), 'invalid indexed file count');
    assert(validCount(publication.vector?.totalChunks), 'invalid chunk count');
    assert(/^[A-Za-z0-9_]+$/u.test(publication.vector?.collectionName ?? ''), 'invalid native vector collection name');
    const navigationRoot = path.join(generation, 'navigation');
    assert(fs.lstatSync(navigationRoot).isDirectory(), 'current navigation root is not a real directory');
    return { id, pubSha256: saved.sha256, pointerSha256: pointer.sha256, generation, navigationRoot, publication };
  }
  function current(state) {
    const { publication: _publication, ...receipt } = loadCurrent(state);
    return receipt;
  }

  // Oracle derived from the pinned real source fixture, not from legacy output.
  // oldCount is the number of textual occurrences (one declaration plus calls).
  function proveSymbol(registry, symbol) {
    const expected = [
      [fixture.editPath, symbol, fixture.expectedLine],
      [fixture.editPath, fixture.stableSameFile, undefined],
      [fixture.controlPath, fixture.controlSymbol, fixture.controlLine],
    ];
    const named = (file, name) => (lookupRegistryBucket(registry, 'symbolsByName', name) || [])
      .filter(row => row.file === file && row.name === name && row.kind !== 'file');
    const controls = expected.map(([file, name, line]) => {
      assert(posixPath(file) && typeof name === 'string' && name, 'invalid pinned symbol oracle');
      const rows = named(file, name);
      assert.equal(rows.length, 1, 'expected one exact declaration for ' + file + ':' + name);
      const row = rows[0];
      assert.equal(row.language, fixture.language ?? 'go');
      assert(row.span && validCount(row.span.startLine) && row.span.startLine >= 1
        && row.span.endLine >= row.span.startLine, 'invalid declaration span for ' + name);
      if (line !== undefined) {
        assert(row.span.startLine <= line && line <= row.span.endLine,
          'source-declared line not in indexed declaration span for ' + name);
      }
      // Cross-check the file bucket against the directory's name bucket, even
      // before comparing all verified rows with another arm.
      const fromFile = (lookupRegistryBucket(registry, 'symbolsByFile', file) || [])
        .filter(value => value.name === name && value.kind !== 'file');
      assert.deepEqual(fromFile, rows, 'name and file directory point at different declarations');
      return { file, name, count: 1, startLine: row.span.startLine, endLine: row.span.endLine };
    });
    // A caller expecting the edited publication specifically requires the
    // superseded declaration to disappear; cancellation callers pass initial.
    if (symbol === fixture.edited) {
      assert.equal(named(fixture.editPath, fixture.initial).length, 0, 'superseded declaration survived resync');
    }
    return controls;
  }

  function trimRoot(value) {
    if (typeof value !== 'string') return value;
    if (value === canonical) return '<workspace>';
    if (value.startsWith(canonical + '/')) return '<workspace>/' + value.slice(canonical.length + 1);
    return value;
  }
  function chunkEvidence(state, publication, verifyAll) {
    const { collectionName, totalChunks, indexedFiles } = publication.vector;
    const file = path.join(state, 'vector', 'native', collectionName + '.sqi', 'index');
    const artifact = openArtifact(file, collectionName); // verifies artifact footer checksum and branded identity
    try {
      assert.equal(artifact.rows.length, totalChunks, 'vector artifact/published chunk-count mismatch');
      if (!verifyAll) return { dimension: artifact.dimension };
      const hashes = artifact.rows.map(row => {
        const doc = documentAt(row);
        assert.equal(doc.relativePath, row.relativePath, 'chunk document/filter path mismatch');
        assert(posixPath(doc.relativePath) && typeof doc.content === 'string', 'invalid stored chunk source');
        const { indexedAt: _indexedAt, ...metadata } = doc.metadata;
        if ('filePath' in metadata) metadata.filePath = trimRoot(metadata.filePath);
        // Reindex and incremental writes can legitimately produce a different
        // physical row order. Multiplicity stays exact via one digest per row.
        const { vector: _vector, ...rest } = doc;
        return stableHash({ ...rest, id: trimRoot(doc.id), metadata, vectorSha256: sha(vectorAt(row)) });
      });
      const files = new Set(artifact.rows.map(row => row.relativePath));
      // Some supported, definition-free files yield zero chunks; counts need
      // not be identical, but no extra searchable path may appear.
      assert(files.size <= indexedFiles, 'chunk file count exceeds published indexed file count');
      return { dimension: artifact.dimension, vectorPaths: files.size, chunksSha256: stableHash(hashes.sort(compare)) };
    } finally {
      artifact.close();
    }
  }

  async function inspect(state, expectedId, symbol, { requireSnapshot = true, verifyAll = true } = {}) {
    const before = loadCurrent(state);
    assert.equal(before.id, expectedId, 'unexpected active publication before inspection');
    const nav = { publicationId: before.id, normalizedRootPath: canonical, navigationRoot: before.navigationRoot };
    let registry, edgeCount, symbolsSha256, edgesSha256, claimsSha256, directorySha256,
      symbolRowsSha256, edgeRowsSha256, importersSha256, indexBytes = 0, pathBytes = 0, contributionsVerified = 0, controls;
    const lexicalFile = snapshotPath(state, before.id);
    assert(lexicalFile, 'snapshot receipt path could not be resolved');
    if (!requireSnapshot) {
      assert(!fs.lstatSync(lexicalFile, { throwIfNoEntry: false }), 'fallback gate must remove the derived receipt only');
    }
    const snapshot = await readNavigationSnapshot(nav);
    const pack = await NavigationPack.open(nav.navigationRoot);
    try {
      const keys = [...pack.keys('symbols'), ...pack.keys('relationships')].sort(compare);
      assert(keys.length > 0, 'no authoritative navigation contributions found');
      const index = pack.index();
      indexBytes = index?.length ?? 0;
      if (verifyAll) {
        for (const key of keys) {
          await pack.verify(key);
          contributionsVerified++;
        }
      }
      if (requireSnapshot) {
        assert(snapshot && index, 'verified native snapshot was absent or unreadable');
        assert.equal(snapshot.header.payloadSha256, index.hash, 'snapshot receipt/index checksum mismatch');
        assert.equal(snapshot.header.payloadLength, index.length, 'snapshot receipt/index length mismatch');
        if (before.publication.navigation.relationshipManifestHash !== undefined) {
          assert.equal(snapshot.verification.manifestHash, before.publication.navigation.relationshipManifestHash,
            'snapshot/Publication relationship manifest mismatch');
        }
        registry = snapshot.registry.registry;
        assert(snapshotSymbols.has(registry) && snapshotEdges.has(snapshot.adjacency.adjacency),
          'read unexpectedly bypassed the native symbol/edge directory');
        controls = proveSymbol(registry, symbol);
        const packed = decodeSnapshot(await pack.read(QUERY_INDEX));
        // The same format embeds the absolute generation path three times.
        // Compare its size minus those proven local path bytes, not raw size.
        for (const section of [packed.registry, packed.verification, packed.adjacency]) {
          assert.equal(section.rootPath, nav.navigationRoot, 'unexpected absolute path in snapshot metadata');
          pathBytes += Buffer.byteLength(JSON.stringify(section.rootPath), 'utf8') - 2;
        }
        edgeCount = packed.edges.offsets.length - 1;
        assert.equal(edgeCount, snapshot.adjacency.adjacency.validatedRecordCount,
          'packed edge count differs from verified adjacency');
        symbolRowsSha256 = stableHash({
          offsets: sha(bytesOf(packed.symbols.offsets)), rows: sha(packed.symbols.bytes),
          shapes: packed.symbols.shapes, extractorVersion: packed.symbols.extractorVersion,
        });
        edgeRowsSha256 = stableHash({ offsets: sha(bytesOf(packed.edges.offsets)), rows: sha(packed.edges.bytes) });
        claimsSha256 = sha(packed.claims);
        directorySha256 = sha(packed.directory);
        importersSha256 = stableHash([...packed.importersByFile].sort(([a], [b]) => compare(a, b))
          .map(([file, ids]) => [file, [...ids].sort(compare)]));
        // Same logical hash as fallback, omitting only representation/order.
        const edgeHashes = [];
        for (let i = 0; i < edgeCount; i++) {
          const row = JSON.parse(packed.edges.bytes.toString('utf8', packed.edges.offsets[i], packed.edges.offsets[i + 1]));
          edgeHashes.push(stableHash(row));
        }
        edgesSha256 = stableHash(edgeHashes.sort(compare));
        assert.equal(packed.symbols.offsets.length - 1, registry.symbols.length, 'decoded symbol row count mismatch');
      } else {
        assert.equal(snapshot, null, 'sidecar fallback test used derived native snapshot');
        const symbols = await readSymbolRegistrySidecar(nav);
        assert.equal(symbols.status, 'ok', 'invalid authoritative symbol sidecars: ' + symbols.reason);
        registry = symbols.registry;
        assert(!snapshotSymbols.has(registry), 'fallback unexpectedly read the snapshot symbol index');
        controls = proveSymbol(registry, symbol);
        const edges = await readRelationshipSidecar({ ...nav, expectedSymbolRegistryManifestHash: symbols.manifestHash });
        assert.equal(edges.status, 'ok', 'invalid authoritative relationship sidecars: ' + edges.reason);
        if (before.publication.navigation.relationshipManifestHash !== undefined) {
          assert.equal(edges.manifestHash, before.publication.navigation.relationshipManifestHash,
            'sidecar/Publication relationship manifest mismatch');
        }
        edgeCount = edges.records.length;
        edgesSha256 = unorderedHash(edges.records);
        if (verifyAll && index) await pack.verify(QUERY_INDEX);
      }
      assert.equal(registry.manifest.files.reduce((sum, file) => sum + file.symbolCount, 0),
        registry.symbols.length, 'symbol manifest count does not equal decoded symbol count');
      symbolsSha256 = unorderedHash(registry.symbols);
    } finally {
      await pack.file.close();
    }
    const leaf = path.join(before.navigationRoot, IDENTIFIER_POSTINGS_FILE_NAME);
    const ident = fs.openSync(leaf, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    let identifier;
    try {
      assert(fs.fstatSync(ident).isFile(), 'identifier index is not regular');
      identifier = fs.readFileSync(ident);
    } finally { fs.closeSync(ident); }
    assert.equal(identifier.subarray(0, 8).toString(), 'SATID001');
    assert.equal(identifier.readUInt32LE(8), 2);
    assert.equal(sha(identifier.subarray(0, -32)), identifier.subarray(-32).toString('hex'), 'identifier checksum');
    const parsed = parseIdentifierPostingsBuffer(identifier);
    assert.equal(parsed.status, 'ok', 'saved identifier index could not be read');
    const sourceHash = sha(fs.readFileSync(path.join(canonical, fixture.editPath)));
    const hashes = new Map([[fixture.editPath, sourceHash]]);
    const candidates = parsed.index.resolveCandidates([symbol, symbol === fixture.initial ? fixture.edited : fixture.initial], hashes);
    assert(candidates.indexedPaths.has(fixture.editPath) && candidates.validUtf8Paths.has(fixture.editPath),
      'saved identifier index has no current verified evidence for the edited source');
    assert(candidates.perIdentifierCandidates.get(symbol)?.has(fixture.editPath), 'saved identifier index lost the actual declaration');
    assert(!candidates.perIdentifierCandidates.get(symbol === fixture.initial ? fixture.edited : fixture.initial)?.has(fixture.editPath),
      'saved identifier index returned an obsolete or not-yet-existing name');
    const chunks = chunkEvidence(state, before.publication, verifyAll);
    const after = current(state);
    assert.equal(after.id, before.id, 'active publication moved during inspection');
    assert.equal(after.pointerSha256, before.pointerSha256, 'Publication pointer changed during inspection');
    assert.equal(after.pubSha256, before.pubSha256, 'Publication descriptor changed during inspection');
    const evidence = {
      symbolsSha256, edgesSha256, claimsSha256, directorySha256, symbolRowsSha256, edgeRowsSha256, importersSha256,
      identifierSha256: sha(identifier), ...chunks,
    };
    return {
      id: before.id, symbol, requireSnapshot, controls, indexBytes, pathBytes,
      normalizedIndexBytes: indexBytes - pathBytes, contributionsVerified,
      symbolCount: registry.symbols.length, edgeCount,
      indexedFiles: before.publication.vector.indexedFiles, totalChunks: before.publication.vector.totalChunks, evidence,
    };
  }
  return { current, lease, candidate, inspect, snapshotPath };
}
