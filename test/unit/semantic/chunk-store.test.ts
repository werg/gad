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
        topicLabel: 'greetings',
        attribution: 'user',
      });

      const expectedHash = createHash('sha256')
        .update('hello world')
        .digest('hex');

      expect(chunk.contentHash).toBe(expectedHash);
      expect(chunk.content).toBe('hello world');
      expect(chunk.topicLabel).toBe('greetings');
      expect(chunk.firstSeenAt).toBeTruthy();
    });

    it('creates a chunk without a topic label', () => {
      const chunk = store.createChunk({ content: 'no label' });
      expect(chunk.topicLabel).toBeNull();
    });

    it('is idempotent for same content', () => {
      const chunk1 = store.createChunk({
        content: 'duplicate content',
        topicLabel: 'note',
      });

      const chunk2 = store.createChunk({
        content: 'duplicate content',
        topicLabel: 'note',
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

  describe('listChunks', () => {
    it('filters by attribution via mention join', () => {
      store.createChunk({
        content: 'alice note',
        attribution: 'alice',
      });
      store.createChunk({
        content: 'bob note',
        attribution: 'bob',
      });

      const aliceChunks = store.listChunks({ attribution: 'alice' });
      expect(aliceChunks).toHaveLength(1);
      expect(aliceChunks[0].content).toBe('alice note');
    });

    it('returns all chunks when no filters', () => {
      store.createChunk({ content: 'one' });
      store.createChunk({ content: 'two' });
      store.createChunk({ content: 'three' });

      const chunks = store.listChunks();
      expect(chunks).toHaveLength(3);
    });
  });

  describe('chunk_embeddings', () => {
    it('upserts and retrieves a chunk embedding', () => {
      const chunk = store.createChunk({ content: 'embed me' });
      const vector = Buffer.from(new Float32Array([0.1, 0.2, 0.3]).buffer);

      store.upsertChunkEmbedding({
        chunkHash: chunk.contentHash,
        model: 'test-model',
        dim: 3,
        vector,
      });

      const got = store.getChunkEmbedding(chunk.contentHash, 'test-model');
      expect(got).not.toBeNull();
      expect(got!.chunkHash).toBe(chunk.contentHash);
      expect(got!.model).toBe('test-model');
      expect(got!.dim).toBe(3);
      expect(got!.vector.equals(vector)).toBe(true);
    });

    it('replaces an existing embedding for the same (chunk, model) pair', () => {
      const chunk = store.createChunk({ content: 'embed me' });
      const v1 = Buffer.from(new Float32Array([0.1]).buffer);
      const v2 = Buffer.from(new Float32Array([0.9]).buffer);

      store.upsertChunkEmbedding({ chunkHash: chunk.contentHash, model: 'm', dim: 1, vector: v1 });
      store.upsertChunkEmbedding({ chunkHash: chunk.contentHash, model: 'm', dim: 1, vector: v2 });

      const got = store.getChunkEmbedding(chunk.contentHash, 'm');
      expect(got!.vector.equals(v2)).toBe(true);
    });

    it('listChunkEmbeddings returns all embeddings for a model', () => {
      const a = store.createChunk({ content: 'a' });
      const b = store.createChunk({ content: 'b' });
      const c = store.createChunk({ content: 'c' });
      const v = Buffer.from(new Float32Array([0]).buffer);

      store.upsertChunkEmbedding({ chunkHash: a.contentHash, model: 'm', dim: 1, vector: v });
      store.upsertChunkEmbedding({ chunkHash: b.contentHash, model: 'm', dim: 1, vector: v });
      store.upsertChunkEmbedding({ chunkHash: c.contentHash, model: 'other', dim: 1, vector: v });

      const m = store.listChunkEmbeddings('m');
      expect(m).toHaveLength(2);
      expect(m.map((e) => e.chunkHash).sort()).toEqual([a.contentHash, b.contentHash].sort());
    });
  });

  describe('turn_embeddings', () => {
    it('upserts and retrieves a turn embedding', () => {
      // Need a real session and turn to satisfy FK constraints
      db.execute(
        `INSERT INTO sessions (id, source, started_at) VALUES (?, ?, datetime('now'))`,
        ['s1', 'test'],
      );
      db.execute(
        `INSERT INTO conversation_turns (id, session_id, role, content, turn_index, timestamp)
         VALUES (?, ?, ?, ?, ?, datetime('now'))`,
        [7, 's1', 'user', 'hi', 0],
      );

      const vector = Buffer.from(new Float32Array([1, 2, 3, 4]).buffer);
      store.upsertTurnEmbedding({ turnId: 7, model: 'test-model', dim: 4, vector });

      const got = store.getTurnEmbedding(7, 'test-model');
      expect(got).not.toBeNull();
      expect(got!.turnId).toBe(7);
      expect(got!.dim).toBe(4);
      expect(got!.vector.equals(vector)).toBe(true);
    });
  });
});
