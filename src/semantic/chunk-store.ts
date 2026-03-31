import { createHash } from 'node:crypto';
import { Database } from '../db/database.js';
import { BlobStore } from '../cas/blob-store.js';
import type {
  SemanticChunk,
  SemanticChunkMention,
  SemanticSupersedence,
} from '../types.js';

interface ChunkRow {
  content_hash: string;
  content: string;
  chunk_type: string | null;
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

function rowToChunk(row: ChunkRow): SemanticChunk {
  return {
    contentHash: row.content_hash,
    content: row.content,
    chunkType: row.chunk_type,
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

  createChunk(params: {
    content: string;
    chunkType?: string;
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
      `INSERT OR IGNORE INTO semantic_chunks (content_hash, content, chunk_type)
       VALUES (?, ?, ?)`,
      [contentHash, params.content, params.chunkType ?? null],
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

  supersedeChunk(oldHash: string, newHash: string): void {
    this.db.execute(
      `INSERT OR IGNORE INTO semantic_supersedence (old_hash, new_hash)
       VALUES (?, ?)`,
      [oldHash, newHash],
    );
  }

  getActiveChunks(opts?: {
    chunkTypes?: string[];
    attribution?: string;
    since?: string;
  }): SemanticChunk[] {
    const conditions: string[] = [];
    const queryParams: unknown[] = [];
    let needsMentionJoin = false;

    // Exclude superseded chunks
    conditions.push(
      `sc.content_hash NOT IN (SELECT old_hash FROM semantic_supersedence)`,
    );

    if (opts?.chunkTypes && opts.chunkTypes.length > 0) {
      const placeholders = opts.chunkTypes.map(() => '?').join(', ');
      conditions.push(`sc.chunk_type IN (${placeholders})`);
      queryParams.push(...opts.chunkTypes);
    }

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

  getChunkChain(hash: string): SemanticChunk[] {
    const visited = new Set<string>();
    const chunks = new Map<string, SemanticChunk>();

    // Load the starting chunk
    const startChunk = this.getChunk(hash);
    if (!startChunk) {
      return [];
    }
    visited.add(hash);
    chunks.set(hash, startChunk);

    // Walk backward: find predecessors (where this hash is new_hash)
    const backwardQueue: string[] = [hash];
    while (backwardQueue.length > 0) {
      const current = backwardQueue.shift()!;
      const predecessors = this.db.query<{ old_hash: string }>(
        'SELECT old_hash FROM semantic_supersedence WHERE new_hash = ?',
        [current],
      );
      for (const pred of predecessors) {
        if (!visited.has(pred.old_hash)) {
          visited.add(pred.old_hash);
          const chunk = this.getChunk(pred.old_hash);
          if (chunk) {
            chunks.set(pred.old_hash, chunk);
            backwardQueue.push(pred.old_hash);
          }
        }
      }
    }

    // Walk forward: find successors (where this hash is old_hash)
    const forwardQueue: string[] = [hash];
    while (forwardQueue.length > 0) {
      const current = forwardQueue.shift()!;
      const successors = this.db.query<{ new_hash: string }>(
        'SELECT new_hash FROM semantic_supersedence WHERE old_hash = ?',
        [current],
      );
      for (const succ of successors) {
        if (!visited.has(succ.new_hash)) {
          visited.add(succ.new_hash);
          const chunk = this.getChunk(succ.new_hash);
          if (chunk) {
            chunks.set(succ.new_hash, chunk);
            forwardQueue.push(succ.new_hash);
          }
        }
      }
    }

    // Return all chunks sorted by first_seen_at, with content_hash as tiebreaker
    return Array.from(chunks.values()).sort(
      (a, b) =>
        a.firstSeenAt.localeCompare(b.firstSeenAt) ||
        a.contentHash.localeCompare(b.contentHash),
    );
  }
}
