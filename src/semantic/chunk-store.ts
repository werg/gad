import { createHash } from 'node:crypto';
import { Database } from '../db/database.js';
import { BlobStore } from '../cas/blob-store.js';
import type {
  SemanticChunk,
  SemanticChunkMention,
  ChunkEmbedding,
  TurnEmbedding,
} from '../types.js';

interface ChunkRow {
  content_hash: string;
  content: string;
  topic_label: string | null;
  first_seen_at: string;
}

interface MentionRow {
  id: number;
  chunk_hash: string;
  attribution: string | null;
  source_session_id: string | null;
  source_turn_id: number | null;
  created_at: string;
}

interface ChunkEmbeddingRow {
  chunk_hash: string;
  model: string;
  dim: number;
  vector: Buffer;
  created_at: string;
}

interface TurnEmbeddingRow {
  turn_id: number;
  model: string;
  dim: number;
  vector: Buffer;
  created_at: string;
}

function rowToChunk(row: ChunkRow): SemanticChunk {
  return {
    contentHash: row.content_hash,
    content: row.content,
    topicLabel: row.topic_label,
    firstSeenAt: row.first_seen_at,
  };
}

function rowToMention(row: MentionRow): SemanticChunkMention {
  return {
    id: row.id,
    chunkHash: row.chunk_hash,
    attribution: row.attribution,
    sourceSessionId: row.source_session_id,
    sourceTurnId: row.source_turn_id,
    createdAt: row.created_at,
  };
}

export class ChunkStore {
  constructor(
    private db: Database,
    private blobs: BlobStore,
  ) {}

  /**
   * Create a topical signpost (semantic chunk). The chunk is identified by
   * its content hash; calling createChunk twice with the same content is a
   * no-op for the chunk row but still records a new mention.
   */
  createChunk(params: {
    content: string;
    topicLabel?: string;
    attribution?: string;
    sourceSessionId?: string;
    sourceTurnId?: number;
    relations?: Array<{ targetType: string; targetHash: string }>;
  }): SemanticChunk {
    const contentHash = createHash('sha256')
      .update(params.content)
      .digest('hex');

    // Store blob on disk and register in blobs table
    this.blobs.store(params.content);
    const size = Buffer.byteLength(params.content);
    this.db.execute(
      'INSERT OR IGNORE INTO blobs (hash, size) VALUES (?, ?)',
      [contentHash, size],
    );

    // Upsert canonical chunk row (same content = same identity)
    this.db.execute(
      `INSERT OR IGNORE INTO semantic_chunks (content_hash, content, topic_label)
       VALUES (?, ?, ?)`,
      [contentHash, params.content, params.topicLabel ?? null],
    );

    // Insert provenance mention
    this.db.execute(
      `INSERT OR IGNORE INTO semantic_chunk_mentions
         (chunk_hash, attribution, source_session_id, source_turn_id)
       VALUES (?, ?, ?, ?)`,
      [
        contentHash,
        params.attribution ?? null,
        params.sourceSessionId ?? null,
        params.sourceTurnId ?? null,
      ],
    );

    // Insert relations if provided
    if (params.relations) {
      for (const rel of params.relations) {
        this.db.execute(
          `INSERT OR IGNORE INTO semantic_relations (chunk_hash, target_type, target_hash)
           VALUES (?, ?, ?)`,
          [contentHash, rel.targetType, rel.targetHash],
        );
      }
    }

    // Return canonical chunk
    const rows = this.db.query<ChunkRow>(
      'SELECT * FROM semantic_chunks WHERE content_hash = ?',
      [contentHash],
    );

    return rowToChunk(rows[0]);
  }

  getChunk(hash: string): SemanticChunk | null {
    const rows = this.db.query<ChunkRow>(
      'SELECT * FROM semantic_chunks WHERE content_hash = ?',
      [hash],
    );

    if (rows.length === 0) {
      return null;
    }

    return rowToChunk(rows[0]);
  }

  getChunkMentions(hash: string): SemanticChunkMention[] {
    const rows = this.db.query<MentionRow>(
      'SELECT * FROM semantic_chunk_mentions WHERE chunk_hash = ? ORDER BY created_at',
      [hash],
    );

    return rows.map(rowToMention);
  }

  addChunkMention(params: {
    chunkHash: string;
    attribution?: string;
    sourceSessionId?: string;
    sourceTurnId?: number;
  }): void {
    this.db.execute(
      `INSERT OR IGNORE INTO semantic_chunk_mentions
         (chunk_hash, attribution, source_session_id, source_turn_id)
       VALUES (?, ?, ?, ?)`,
      [
        params.chunkHash,
        params.attribution ?? null,
        params.sourceSessionId ?? null,
        params.sourceTurnId ?? null,
      ],
    );
  }

  /**
   * List chunks, optionally filtered by attribution or first-seen time.
   * No notion of "active" — there is no supersedence in the new model.
   */
  listChunks(opts?: {
    attribution?: string;
    since?: string;
  }): SemanticChunk[] {
    const conditions: string[] = [];
    const queryParams: unknown[] = [];
    let needsMentionJoin = false;

    if (opts?.since) {
      conditions.push(`sc.first_seen_at >= ?`);
      queryParams.push(opts.since);
    }

    if (opts?.attribution) {
      needsMentionJoin = true;
      conditions.push(`m.attribution = ?`);
      queryParams.push(opts.attribution);
    }

    const joinClause = needsMentionJoin
      ? 'JOIN semantic_chunk_mentions m ON m.chunk_hash = sc.content_hash'
      : '';

    const whereClause =
      conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const rows = this.db.query<ChunkRow>(
      `SELECT DISTINCT sc.* FROM semantic_chunks sc
       ${joinClause}
       ${whereClause}
       ORDER BY sc.first_seen_at`,
      queryParams,
    );

    return rows.map(rowToChunk);
  }

  // ── Embeddings ─────────────────────────────────────────────────────

  upsertChunkEmbedding(params: {
    chunkHash: string;
    model: string;
    dim: number;
    vector: Buffer;
  }): void {
    this.db.execute(
      `INSERT OR REPLACE INTO chunk_embeddings (chunk_hash, model, dim, vector)
       VALUES (?, ?, ?, ?)`,
      [params.chunkHash, params.model, params.dim, params.vector],
    );
  }

  getChunkEmbedding(chunkHash: string, model: string): ChunkEmbedding | null {
    const rows = this.db.query<ChunkEmbeddingRow>(
      `SELECT chunk_hash, model, dim, vector, created_at
       FROM chunk_embeddings WHERE chunk_hash = ? AND model = ?`,
      [chunkHash, model],
    );
    if (rows.length === 0) return null;
    const row = rows[0];
    return {
      chunkHash: row.chunk_hash,
      model: row.model,
      dim: row.dim,
      vector: row.vector,
      createdAt: row.created_at,
    };
  }

  listChunkEmbeddings(model: string): ChunkEmbedding[] {
    const rows = this.db.query<ChunkEmbeddingRow>(
      `SELECT chunk_hash, model, dim, vector, created_at
       FROM chunk_embeddings WHERE model = ?`,
      [model],
    );
    return rows.map((row) => ({
      chunkHash: row.chunk_hash,
      model: row.model,
      dim: row.dim,
      vector: row.vector,
      createdAt: row.created_at,
    }));
  }

  upsertTurnEmbedding(params: {
    turnId: number;
    model: string;
    dim: number;
    vector: Buffer;
  }): void {
    this.db.execute(
      `INSERT OR REPLACE INTO turn_embeddings (turn_id, model, dim, vector)
       VALUES (?, ?, ?, ?)`,
      [params.turnId, params.model, params.dim, params.vector],
    );
  }

  getTurnEmbedding(turnId: number, model: string): TurnEmbedding | null {
    const rows = this.db.query<TurnEmbeddingRow>(
      `SELECT turn_id, model, dim, vector, created_at
       FROM turn_embeddings WHERE turn_id = ? AND model = ?`,
      [turnId, model],
    );
    if (rows.length === 0) return null;
    const row = rows[0];
    return {
      turnId: row.turn_id,
      model: row.model,
      dim: row.dim,
      vector: row.vector,
      createdAt: row.created_at,
    };
  }

  listTurnEmbeddings(model: string): TurnEmbedding[] {
    const rows = this.db.query<TurnEmbeddingRow>(
      `SELECT turn_id, model, dim, vector, created_at
       FROM turn_embeddings WHERE model = ?`,
      [model],
    );
    return rows.map((row) => ({
      turnId: row.turn_id,
      model: row.model,
      dim: row.dim,
      vector: row.vector,
      createdAt: row.created_at,
    }));
  }
}
