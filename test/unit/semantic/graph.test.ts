import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { Database } from '../../../src/db/database.js';
import { MigrationRunner } from '../../../src/db/migrations.js';
import { migration001Initial } from '../../../src/db/migrations/001-initial.js';
import { BlobStore } from '../../../src/cas/blob-store.js';
import { ChunkStore } from '../../../src/semantic/chunk-store.js';
import { SemanticGraph } from '../../../src/semantic/graph.js';

function hashContent(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

describe('SemanticGraph', () => {
  let tmpDir: string;
  let db: Database;
  let blobs: BlobStore;
  let chunkStore: ChunkStore;
  let graph: SemanticGraph;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'gad-graph-test-'));
    const dbPath = join(tmpDir, 'test.db');
    db = new Database(dbPath);
    const runner = new MigrationRunner(db);
    runner.addMigration(migration001Initial);
    runner.runAll();
    blobs = new BlobStore(join(tmpDir, 'blobs'));
    chunkStore = new ChunkStore(db, blobs);
    graph = new SemanticGraph(db);
  });

  afterEach(() => {
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('relateChunk', () => {
    it('creates a relation', () => {
      const chunk = chunkStore.createChunk({ content: 'about a file' });

      graph.relateChunk(chunk.contentHash, 'file', 'filehash123');

      const rows = db.query<{
        chunk_hash: string;
        target_type: string;
        target_hash: string;
      }>(
        'SELECT chunk_hash, target_type, target_hash FROM semantic_relations WHERE chunk_hash = ?',
        [chunk.contentHash],
      );

      expect(rows).toHaveLength(1);
      expect(rows[0].target_type).toBe('file');
      expect(rows[0].target_hash).toBe('filehash123');
    });
  });

  describe('getChunksFor', () => {
    it('returns chunks related to a target', () => {
      const chunk1 = chunkStore.createChunk({ content: 'note about file' });
      const chunk2 = chunkStore.createChunk({ content: 'another note about file' });
      const chunk3 = chunkStore.createChunk({ content: 'unrelated note' });

      graph.relateChunk(chunk1.contentHash, 'file', 'target1');
      graph.relateChunk(chunk2.contentHash, 'file', 'target1');
      graph.relateChunk(chunk3.contentHash, 'file', 'target2');

      const chunks = graph.getChunksFor('file', 'target1');
      expect(chunks).toHaveLength(2);

      const hashes = chunks.map((c) => c.contentHash);
      expect(hashes).toContain(chunk1.contentHash);
      expect(hashes).toContain(chunk2.contentHash);
    });

    it('excludes superseded chunks by default', () => {
      const old = chunkStore.createChunk({ content: 'old note' });
      const newer = chunkStore.createChunk({ content: 'new note' });

      graph.relateChunk(old.contentHash, 'file', 'target1');
      graph.relateChunk(newer.contentHash, 'file', 'target1');

      chunkStore.supersedeChunk(old.contentHash, newer.contentHash);

      const chunks = graph.getChunksFor('file', 'target1');
      expect(chunks).toHaveLength(1);
      expect(chunks[0].contentHash).toBe(newer.contentHash);
    });

    it('includes superseded chunks when includeSuperseded is true', () => {
      const old = chunkStore.createChunk({ content: 'old note' });
      const newer = chunkStore.createChunk({ content: 'new note' });

      graph.relateChunk(old.contentHash, 'file', 'target1');
      graph.relateChunk(newer.contentHash, 'file', 'target1');

      chunkStore.supersedeChunk(old.contentHash, newer.contentHash);

      const chunks = graph.getChunksFor('file', 'target1', {
        includeSuperseded: true,
      });
      expect(chunks).toHaveLength(2);
    });

    it('filters by chunk type', () => {
      const note = chunkStore.createChunk({
        content: 'a note',
        chunkType: 'note',
      });
      const decision = chunkStore.createChunk({
        content: 'a decision',
        chunkType: 'decision',
      });

      graph.relateChunk(note.contentHash, 'file', 'target1');
      graph.relateChunk(decision.contentHash, 'file', 'target1');

      const chunks = graph.getChunksFor('file', 'target1', {
        chunkTypes: ['note'],
      });
      expect(chunks).toHaveLength(1);
      expect(chunks[0].chunkType).toBe('note');
    });
  });

  describe('getRelationsFor', () => {
    it('returns all relations for a chunk', () => {
      const chunk = chunkStore.createChunk({ content: 'multi-relation' });

      graph.relateChunk(chunk.contentHash, 'file', 'filehash1');
      graph.relateChunk(chunk.contentHash, 'function', 'funchash1');
      graph.relateChunk(chunk.contentHash, 'module', 'modhash1');

      const relations = graph.getRelationsFor(chunk.contentHash);
      expect(relations).toHaveLength(3);

      const types = relations.map((r) => r.targetType);
      expect(types).toContain('file');
      expect(types).toContain('function');
      expect(types).toContain('module');

      // Verify camelCase mapping
      expect(relations[0].chunkHash).toBe(chunk.contentHash);
      expect(relations[0].createdAt).toBeTruthy();
      expect(relations[0].id).toBeGreaterThan(0);
    });

    it('returns empty array for chunk with no relations', () => {
      const chunk = chunkStore.createChunk({ content: 'no relations' });
      const relations = graph.getRelationsFor(chunk.contentHash);
      expect(relations).toEqual([]);
    });
  });

  describe('walkDependencies', () => {
    it('traverses the graph', () => {
      // Create chunks that share a target
      const chunkA = chunkStore.createChunk({ content: 'chunk A' });
      const chunkB = chunkStore.createChunk({ content: 'chunk B' });

      // Both relate to the same file target
      graph.relateChunk(chunkA.contentHash, 'file', 'shared-file');
      graph.relateChunk(chunkB.contentHash, 'file', 'shared-file');

      const result = graph.walkDependencies(chunkA.contentHash);

      // Should discover chunkB through the shared target, plus the target node itself
      expect(result.nodes.size).toBe(3);
      expect(result.nodes.has(chunkA.contentHash)).toBe(true);
      expect(result.nodes.has(chunkB.contentHash)).toBe(true);
      expect(result.nodes.has('file:shared-file')).toBe(true);

      // Target node should have type metadata
      const targetNode = result.nodes.get('file:shared-file') as any;
      expect(targetNode.type).toBe('file');
      expect(targetNode.hash).toBe('shared-file');

      // Should have an edge from chunkA to the target (using type:hash key)
      expect(result.edges.length).toBeGreaterThanOrEqual(1);
      const edgeFromA = result.edges.find(
        (e) => e.from === chunkA.contentHash,
      );
      expect(edgeFromA).toBeTruthy();
      expect(edgeFromA!.to).toBe('file:shared-file');
      expect(edgeFromA!.relationType).toBe('file');
    });

    it('respects maxDepth', () => {
      // Create a chain: A -> target1 <- B -> target2 <- C -> target3 <- D
      const chunkA = chunkStore.createChunk({ content: 'chunk A' });
      const chunkB = chunkStore.createChunk({ content: 'chunk B' });
      const chunkC = chunkStore.createChunk({ content: 'chunk C' });
      const chunkD = chunkStore.createChunk({ content: 'chunk D' });

      graph.relateChunk(chunkA.contentHash, 'file', 'target1');
      graph.relateChunk(chunkB.contentHash, 'file', 'target1');
      graph.relateChunk(chunkB.contentHash, 'file', 'target2');
      graph.relateChunk(chunkC.contentHash, 'file', 'target2');
      graph.relateChunk(chunkC.contentHash, 'file', 'target3');
      graph.relateChunk(chunkD.contentHash, 'file', 'target3');

      // maxDepth=1: should find A and B (chunks) plus target1 (target node), but not C and D
      const shallow = graph.walkDependencies(chunkA.contentHash, {
        maxDepth: 1,
      });
      expect(shallow.nodes.has(chunkA.contentHash)).toBe(true);
      expect(shallow.nodes.has(chunkB.contentHash)).toBe(true);
      expect(shallow.nodes.has('file:target1')).toBe(true);
      expect(shallow.nodes.has(chunkC.contentHash)).toBe(false);
      expect(shallow.nodes.has(chunkD.contentHash)).toBe(false);
    });

    it('handles circular references', () => {
      // Create a cycle: A -> target1 <- B -> target2 <- A
      const chunkA = chunkStore.createChunk({ content: 'cycle A' });
      const chunkB = chunkStore.createChunk({ content: 'cycle B' });

      graph.relateChunk(chunkA.contentHash, 'file', 'target1');
      graph.relateChunk(chunkB.contentHash, 'file', 'target1');
      graph.relateChunk(chunkB.contentHash, 'file', 'target2');
      graph.relateChunk(chunkA.contentHash, 'file', 'target2');

      // Should not infinite loop
      const result = graph.walkDependencies(chunkA.contentHash);

      // 2 chunk nodes + 2 target nodes
      expect(result.nodes.size).toBe(4);
      expect(result.nodes.has(chunkA.contentHash)).toBe(true);
      expect(result.nodes.has(chunkB.contentHash)).toBe(true);
      expect(result.nodes.has('file:target1')).toBe(true);
      expect(result.nodes.has('file:target2')).toBe(true);
    });

    it('returns empty graph for non-existent hash', () => {
      const result = graph.walkDependencies('nonexistent');
      expect(result.nodes.size).toBe(0);
      expect(result.edges).toEqual([]);
    });

    it('filters by target types', () => {
      const chunk = chunkStore.createChunk({ content: 'multi-type chunk' });
      const other = chunkStore.createChunk({ content: 'other chunk' });

      graph.relateChunk(chunk.contentHash, 'file', 'filehash');
      graph.relateChunk(chunk.contentHash, 'function', 'funchash');
      graph.relateChunk(other.contentHash, 'function', 'funchash');

      const result = graph.walkDependencies(chunk.contentHash, {
        targetTypes: ['file'],
      });

      // Should only follow 'file' relations, not 'function'
      const fileEdges = result.edges.filter((e) => e.relationType === 'file');
      const funcEdges = result.edges.filter(
        (e) => e.relationType === 'function',
      );
      expect(fileEdges.length).toBeGreaterThanOrEqual(1);
      expect(funcEdges.length).toBe(0);

      // Target node for file should be materialized
      expect(result.nodes.has('file:filehash')).toBe(true);

      // 'other' chunk only connects via 'function', so should not be found
      expect(result.nodes.has(other.contentHash)).toBe(false);
    });
  });
});
