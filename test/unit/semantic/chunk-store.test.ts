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

describe('ChunkStore', () => {
  let tmpDir: string;
  let db: Database;
  let blobs: BlobStore;
  let store: ChunkStore;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'gad-chunk-store-test-'));
    const dbPath = join(tmpDir, 'test.db');
    db = new Database(dbPath);
    const runner = new MigrationRunner(db);
    runner.addMigration(migration001Initial);
    runner.runAll();
    blobs = new BlobStore(join(tmpDir, 'blobs'));
    store = new ChunkStore(db, blobs);
  });

  afterEach(() => {
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('createChunk', () => {
    it('creates a chunk with correct fields', () => {
      const chunk = store.createChunk({
        content: 'hello world',
        chunkType: 'note',
        attribution: 'user',
      });

      const expectedHash = createHash('sha256')
        .update('hello world')
        .digest('hex');

      expect(chunk.contentHash).toBe(expectedHash);
      expect(chunk.content).toBe('hello world');
      expect(chunk.chunkType).toBe('note');
      expect(chunk.firstSeenAt).toBeTruthy();
    });

    it('is idempotent for same content', () => {
      const chunk1 = store.createChunk({
        content: 'duplicate content',
        chunkType: 'note',
      });

      const chunk2 = store.createChunk({
        content: 'duplicate content',
        chunkType: 'note',
      });

      expect(chunk1.contentHash).toBe(chunk2.contentHash);
      expect(chunk1.firstSeenAt).toBe(chunk2.firstSeenAt);
    });

    it('preserves multiple mentions for the same chunk', () => {
      // Create real sessions to satisfy FK constraint
      db.execute(
        `INSERT INTO sessions (id, source, started_at) VALUES (?, ?, datetime('now'))`,
        ['session-1', 'test'],
      );
      db.execute(
        `INSERT INTO sessions (id, source, started_at) VALUES (?, ?, datetime('now'))`,
        ['session-2', 'test'],
      );

      const content = 'shared knowledge';

      store.createChunk({
        content,
        attribution: 'alice',
        sourceSessionId: 'session-1',
      });

      store.createChunk({
        content,
        attribution: 'bob',
        sourceSessionId: 'session-2',
      });

      const hash = createHash('sha256').update(content).digest('hex');
      const mentions = store.getChunkMentions(hash);

      expect(mentions).toHaveLength(2);
      expect(mentions[0].attribution).toBe('alice');
      expect(mentions[0].sourceSessionId).toBe('session-1');
      expect(mentions[1].attribution).toBe('bob');
      expect(mentions[1].sourceSessionId).toBe('session-2');
    });

    it('creates relations when provided', () => {
      const chunk = store.createChunk({
        content: 'relates to a file',
        relations: [
          { targetType: 'file', targetHash: 'abc123' },
          { targetType: 'function', targetHash: 'def456' },
        ],
      });

      const relations = db.query<{
        chunk_hash: string;
        target_type: string;
        target_hash: string;
      }>(
        'SELECT chunk_hash, target_type, target_hash FROM semantic_relations WHERE chunk_hash = ? ORDER BY target_type',
        [chunk.contentHash],
      );

      expect(relations).toHaveLength(2);
      expect(relations[0].target_type).toBe('file');
      expect(relations[0].target_hash).toBe('abc123');
      expect(relations[1].target_type).toBe('function');
      expect(relations[1].target_hash).toBe('def456');
    });
  });

  describe('getChunk', () => {
    it('returns null for non-existent hash', () => {
      expect(store.getChunk('nonexistent')).toBeNull();
    });

    it('returns the chunk for a valid hash', () => {
      const created = store.createChunk({ content: 'find me' });
      const found = store.getChunk(created.contentHash);

      expect(found).not.toBeNull();
      expect(found!.content).toBe('find me');
    });
  });

  describe('getChunkMentions', () => {
    it('returns empty array for non-existent chunk', () => {
      expect(store.getChunkMentions('nonexistent')).toEqual([]);
    });

    it('returns mentions with correct camelCase fields', () => {
      // Create real session and turn to satisfy FK constraints
      db.execute(
        `INSERT INTO sessions (id, source, started_at) VALUES (?, ?, datetime('now'))`,
        ['sess-1', 'test'],
      );
      db.execute(
        `INSERT INTO conversation_turns (id, session_id, role, content, turn_index, timestamp)
         VALUES (?, ?, ?, ?, ?, datetime('now'))`,
        [42, 'sess-1', 'user', 'test turn', 0],
      );

      const chunk = store.createChunk({
        content: 'mention test',
        attribution: 'tester',
        sourceSessionId: 'sess-1',
        sourceTurnId: 42,
      });

      const mentions = store.getChunkMentions(chunk.contentHash);
      expect(mentions).toHaveLength(1);
      expect(mentions[0].chunkHash).toBe(chunk.contentHash);
      expect(mentions[0].attribution).toBe('tester');
      expect(mentions[0].sourceSessionId).toBe('sess-1');
      expect(mentions[0].sourceTurnId).toBe(42);
      expect(mentions[0].createdAt).toBeTruthy();
      expect(mentions[0].id).toBeGreaterThan(0);
    });
  });

  describe('supersedeChunk', () => {
    it('links old chunk to new chunk', () => {
      const old = store.createChunk({ content: 'version 1' });
      const newer = store.createChunk({ content: 'version 2' });

      store.supersedeChunk(old.contentHash, newer.contentHash);

      const rows = db.query<{ old_hash: string; new_hash: string }>(
        'SELECT old_hash, new_hash FROM semantic_supersedence',
      );
      expect(rows).toHaveLength(1);
      expect(rows[0].old_hash).toBe(old.contentHash);
      expect(rows[0].new_hash).toBe(newer.contentHash);
    });
  });

  describe('getActiveChunks', () => {
    it('excludes superseded chunks', () => {
      const old = store.createChunk({ content: 'old content' });
      const newer = store.createChunk({ content: 'new content' });
      store.supersedeChunk(old.contentHash, newer.contentHash);

      const active = store.getActiveChunks();

      const hashes = active.map((c) => c.contentHash);
      expect(hashes).toContain(newer.contentHash);
      expect(hashes).not.toContain(old.contentHash);
    });

    it('filters by chunk type', () => {
      store.createChunk({ content: 'note a', chunkType: 'note' });
      store.createChunk({ content: 'decision b', chunkType: 'decision' });
      store.createChunk({ content: 'note c', chunkType: 'note' });

      const notes = store.getActiveChunks({ chunkTypes: ['note'] });
      expect(notes).toHaveLength(2);
      expect(notes.every((c) => c.chunkType === 'note')).toBe(true);
    });

    it('filters by attribution via mention join', () => {
      store.createChunk({
        content: 'alice note',
        attribution: 'alice',
      });
      store.createChunk({
        content: 'bob note',
        attribution: 'bob',
      });

      const aliceChunks = store.getActiveChunks({ attribution: 'alice' });
      expect(aliceChunks).toHaveLength(1);
      expect(aliceChunks[0].content).toBe('alice note');
    });

    it('returns all active chunks when no filters', () => {
      store.createChunk({ content: 'one' });
      store.createChunk({ content: 'two' });
      store.createChunk({ content: 'three' });

      const active = store.getActiveChunks();
      expect(active).toHaveLength(3);
    });
  });

  describe('getChunkChain', () => {
    it('follows supersedence in both directions', () => {
      const v1 = store.createChunk({ content: 'version 1' });
      const v2 = store.createChunk({ content: 'version 2' });
      const v3 = store.createChunk({ content: 'version 3' });

      store.supersedeChunk(v1.contentHash, v2.contentHash);
      store.supersedeChunk(v2.contentHash, v3.contentHash);

      // Starting from the middle should discover all three
      const chain = store.getChunkChain(v2.contentHash);
      expect(chain).toHaveLength(3);

      const contents = chain.map((c) => c.content);
      expect(contents).toContain('version 1');
      expect(contents).toContain('version 2');
      expect(contents).toContain('version 3');
    });

    it('returns empty array for non-existent hash', () => {
      const chain = store.getChunkChain('nonexistent');
      expect(chain).toEqual([]);
    });

    it('returns single chunk if no supersedence', () => {
      const chunk = store.createChunk({ content: 'standalone' });
      const chain = store.getChunkChain(chunk.contentHash);
      expect(chain).toHaveLength(1);
      expect(chain[0].contentHash).toBe(chunk.contentHash);
    });

    it('handles fan-out supersedence', () => {
      // One chunk superseded by two different chunks
      const original = store.createChunk({ content: 'original' });
      const branchA = store.createChunk({ content: 'branch A' });
      const branchB = store.createChunk({ content: 'branch B' });

      store.supersedeChunk(original.contentHash, branchA.contentHash);
      store.supersedeChunk(original.contentHash, branchB.contentHash);

      const chain = store.getChunkChain(original.contentHash);
      expect(chain).toHaveLength(3);

      const contents = chain.map((c) => c.content);
      expect(contents).toContain('original');
      expect(contents).toContain('branch A');
      expect(contents).toContain('branch B');
    });
  });
});
