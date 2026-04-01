import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createTestGad, type TestGad } from '../../helpers/test-gad.js';

describe('Dependency Graph Traversal', () => {
  let ctx: TestGad;

  beforeEach(() => {
    ctx = createTestGad({
      'src/app.ts': 'export const app = "hello";\n',
      'src/db.ts': 'export const db = "sqlite";\n',
    });
  });

  afterEach(() => ctx.cleanup());

  it('walks direct dependencies from a starting chunk', () => {
    const { gad } = ctx;

    // Snapshot files to get blob hashes
    const appSnapshot = gad.snapshotFile('src/app.ts');
    const dbSnapshot = gad.snapshotFile('src/db.ts');

    // Create a chunk related to both files
    const chunk = gad.createChunk({
      content: 'App module depends on DB module',
      chunkType: 'fact',
      relations: [
        { targetType: 'blob', targetHash: appSnapshot.contentHash },
        { targetType: 'blob', targetHash: dbSnapshot.contentHash },
      ],
    });

    // Walk dependencies from the chunk
    const graph = gad.walkDependencies(chunk.contentHash);

    expect(graph.nodes.size).toBeGreaterThanOrEqual(1);
    expect(graph.nodes.has(chunk.contentHash)).toBe(true);
    expect(graph.edges.length).toBe(2);

    const edgeTargets = graph.edges.map((e) => e.to);
    expect(edgeTargets).toContain(`blob:${appSnapshot.contentHash}`);
    expect(edgeTargets).toContain(`blob:${dbSnapshot.contentHash}`);
  });

  it('discovers cross-linked chunks through shared targets', () => {
    const { gad } = ctx;

    const appSnapshot = gad.snapshotFile('src/app.ts');

    // Two chunks related to the same blob
    const chunkA = gad.createChunk({
      content: 'App exports a greeting constant',
      chunkType: 'fact',
      relations: [{ targetType: 'blob', targetHash: appSnapshot.contentHash }],
    });
    const chunkB = gad.createChunk({
      content: 'App module entry point',
      chunkType: 'fact',
      relations: [{ targetType: 'blob', targetHash: appSnapshot.contentHash }],
    });

    // Walking from chunkA should discover chunkB through the shared blob target
    const graph = gad.walkDependencies(chunkA.contentHash);

    expect(graph.nodes.has(chunkA.contentHash)).toBe(true);
    expect(graph.nodes.has(chunkB.contentHash)).toBe(true);
    expect(graph.edges.length).toBeGreaterThanOrEqual(1);
  });

  it('respects depth limiting', () => {
    const { gad } = ctx;

    // Create a chain of chunks linked through shared targets:
    // chunk1 -> blob1 <- chunk2 -> blob2 <- chunk3 -> blob3 <- chunk4
    const blob1 = gad.blobs.store('blob-content-1');
    const blob2 = gad.blobs.store('blob-content-2');
    const blob3 = gad.blobs.store('blob-content-3');

    // Register blobs in the DB
    for (const h of [blob1, blob2, blob3]) {
      gad.execute('INSERT OR IGNORE INTO blobs (hash, size) VALUES (?, ?)', [h, 10]);
    }

    const chunk1 = gad.createChunk({
      content: 'Chunk at depth 0',
      chunkType: 'fact',
      relations: [{ targetType: 'blob', targetHash: blob1 }],
    });
    const _chunk2 = gad.createChunk({
      content: 'Chunk at depth 1 (shares blob1, links to blob2)',
      chunkType: 'fact',
      relations: [
        { targetType: 'blob', targetHash: blob1 },
        { targetType: 'blob', targetHash: blob2 },
      ],
    });
    const _chunk3 = gad.createChunk({
      content: 'Chunk at depth 2 (shares blob2, links to blob3)',
      chunkType: 'fact',
      relations: [
        { targetType: 'blob', targetHash: blob2 },
        { targetType: 'blob', targetHash: blob3 },
      ],
    });
    const chunk4 = gad.createChunk({
      content: 'Chunk at depth 3 (shares blob3)',
      chunkType: 'fact',
      relations: [{ targetType: 'blob', targetHash: blob3 }],
    });

    // Walk with maxDepth=1: should find chunk1 and chunk2, but not chunk3/chunk4
    const shallowGraph = gad.walkDependencies(chunk1.contentHash, { maxDepth: 1 });
    expect(shallowGraph.nodes.has(chunk1.contentHash)).toBe(true);
    // chunk4 should NOT be reachable at depth 1
    expect(shallowGraph.nodes.has(chunk4.contentHash)).toBe(false);

    // Walk with maxDepth=5: should find all chunks
    const deepGraph = gad.walkDependencies(chunk1.contentHash, { maxDepth: 5 });
    expect(deepGraph.nodes.size).toBeGreaterThanOrEqual(4);
  });

  it('filters by target type', () => {
    const { gad } = ctx;

    const blobHash = gad.blobs.store('some blob');
    gad.execute('INSERT OR IGNORE INTO blobs (hash, size) VALUES (?, ?)', [blobHash, 9]);

    const chunk = gad.createChunk({
      content: 'Chunk with mixed relations',
      chunkType: 'fact',
      relations: [
        { targetType: 'blob', targetHash: blobHash },
        { targetType: 'file', targetHash: 'src/app.ts' },
      ],
    });

    // Walk only blob-type relations
    const blobOnly = gad.walkDependencies(chunk.contentHash, {
      targetTypes: ['blob'],
    });
    const blobEdges = blobOnly.edges.filter((e) => e.relationType === 'blob');
    const fileEdges = blobOnly.edges.filter((e) => e.relationType === 'file');
    expect(blobEdges.length).toBeGreaterThan(0);
    expect(fileEdges.length).toBe(0);
  });
});
