import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readAnonVmaPartition } from './exp-32a-init-attribution.mjs';
import { analyzeHeapSnapshotFile } from './exp-32a-heap-retainers.mjs';

test('readAnonVmaPartition partitions /proc/self/smaps into non-negative disjoint MiB buckets', () => {
  const part = readAnonVmaPartition(process.pid);
  for (const key of ['vma256kCount', 'vma256kPssMiB', 'heapBrkPssMiB', 'anonOtherRwPssMiB', 'anonExecPssMiB', 'stackPssMiB']) {
    assert.equal(typeof part[key], 'number', `${key} must be a number`);
    assert.ok(Number.isFinite(part[key]) && part[key] >= 0, `${key} must be non-negative finite`);
  }
  assert.ok(part.vma256kPssMiB + part.heapBrkPssMiB + part.anonOtherRwPssMiB > 0);
});

test('analyzeHeapSnapshotFile computes exact reachability-based owner and field retention', () => {
  // Synthetic minimal V8 heap snapshot graph:
  //   0: (GC roots) -> property "coord" -> 1 (object:SearchRequestCoordinator)
  //                 -> property "shared" -> 4 (string, 2048 B)
  //   1: SearchRequestCoordinator (100 B)
  //        -> property "verifiedRerankSourceCache" -> 2 (object:VerifiedRerankSourceCache, 200 B)
  //        -> property "sharedRef" -> 4 (string, 2048 B, ALSO reachable from root!)
  //   2: VerifiedRerankSourceCache (200 B)
  //        -> property "sourceLines" -> 3 (array, 1048576 B, exclusively retained by 1 & 2)
  //        -> weak "weakRef" -> 5 (string, 524288 B, NOT strongly reachable!)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 's32a-unit-'));
  const snapPath = path.join(tmpDir, 'synthetic.heapsnapshot');
  try {
    const strings = [
      '',
      '(GC roots)',
      'SearchRequestCoordinator',
      'VerifiedRerankSourceCache',
      'lines',
      'sharedStr',
      'weakOnly',
      'coord',
      'shared',
      'verifiedRerankSourceCache',
      'sharedRef',
      'sourceLines',
      'weakRef',
    ];
    const NODE_STRIDE = 4;
    // node_fields: type, name, self_size, edge_count
    // node_types: 0=synthetic, 1=object, 2=string, 3=array
    // edge_fields: type, name_or_index, to_node
    // edge_types: 0=property, 1=weak
    const nodes = [
      0, 1, 0, 2,         // 0: root
      1, 2, 100, 2,       // 1: SearchRequestCoordinator
      1, 3, 200, 2,       // 2: VerifiedRerankSourceCache
      3, 4, 1048576, 0,   // 3: sourceLines (1.00 MiB)
      2, 5, 2048, 0,      // 4: sharedStr (2 KiB, shared with root)
      2, 6, 524288, 0,    // 5: weakOnly (0.5 MiB, weak edge only)
    ];
    const edges = [
      // from 0
      0, 7, 1 * NODE_STRIDE,
      0, 8, 4 * NODE_STRIDE,
      // from 1
      0, 9, 2 * NODE_STRIDE,
      0, 10, 4 * NODE_STRIDE,
      // from 2
      0, 11, 3 * NODE_STRIDE,
      1, 12, 5 * NODE_STRIDE,
    ];
    const snapshot = {
      snapshot: {
        meta: {
          node_fields: ['type', 'name', 'self_size', 'edge_count'],
          node_types: [['synthetic', 'object', 'string', 'array']],
          edge_fields: ['type', 'name_or_index', 'to_node'],
          edge_types: [['property', 'weak']],
        },
      },
      nodes,
      edges,
      strings,
    };
    fs.writeFileSync(snapPath, JSON.stringify(snapshot));

    const analysis = analyzeHeapSnapshotFile(snapPath);
    // Node 5 is weak-only so reachableCount must be 5 (nodes 0..4), NOT 6
    assert.equal(analysis.nodeCount, 6);
    assert.equal(analysis.reachableNodes, 5);
    assert.equal(analysis.reachableSelfMiB, 1);

    const coord = analysis.ownerRetention.find((o) => o.owner === 'SearchRequestCoordinator');
    const cache = analysis.ownerRetention.find((o) => o.owner === 'VerifiedRerankSourceCache');
    assert.ok(coord && cache);
    // Shared node 4 must NOT be counted as exclusively retained by coord
    assert.equal(coord.retainedNodes, 3); // nodes 1, 2, 3
    assert.equal(coord.retainedMiB, 1);
    assert.equal(cache.retainedNodes, 2); // nodes 2, 3
    assert.equal(cache.retainedMiB, 1);

    const srcLines = analysis.fieldRetention.find((f) => f.field === 'sourceLines');
    assert.ok(srcLines);
    assert.equal(srcLines.retainedNodes, 1);
    assert.equal(srcLines.retainedMiB, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
