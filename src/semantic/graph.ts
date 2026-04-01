import { Database } from '../db/database.js';
import type {
  SemanticChunk,
  SemanticRelation,
  DependencyGraph,
} from '../types.js';

interface ChunkRow {
  content_hash: string;
  content: string;
  chunk_type: string | null;
  first_seen_at: string;
}

interface RelationRow {
  id: number;
  chunk_hash: string;
  target_type: string;
  target_hash: string;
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

function rowToRelation(row: RelationRow): SemanticRelation {
  return {
    id: row.id,
    chunkHash: row.chunk_hash,
    targetType: row.target_type,
    targetHash: row.target_hash,
    createdAt: row.created_at,
  };
}

export class SemanticGraph {
  constructor(private db: Database) {}

  relateChunk(
    chunkHash: string,
    targetType: string,
    targetHash: string,
  ): void {
    this.db.execute(
      `INSERT INTO semantic_relations (chunk_hash, target_type, target_hash)
       VALUES (?, ?, ?)`,
      [chunkHash, targetType, targetHash],
    );
  }

  getChunksFor(
    targetType: string,
    targetHash: string,
    opts?: {
      chunkTypes?: string[];
      includeSuperseded?: boolean;
    },
  ): SemanticChunk[] {
    const conditions: string[] = [
      'r.target_type = ?',
      'r.target_hash = ?',
    ];
    const queryParams: unknown[] = [targetType, targetHash];

    if (!opts?.includeSuperseded) {
      conditions.push(
        'sc.content_hash NOT IN (SELECT old_hash FROM semantic_supersedence)',
      );
    }

    if (opts?.chunkTypes && opts.chunkTypes.length > 0) {
      const placeholders = opts.chunkTypes.map(() => '?').join(', ');
      conditions.push(`sc.chunk_type IN (${placeholders})`);
      queryParams.push(...opts.chunkTypes);
    }

    const whereClause = `WHERE ${conditions.join(' AND ')}`;

    const rows = this.db.query<ChunkRow>(
      `SELECT DISTINCT sc.*
       FROM semantic_relations r
       JOIN semantic_chunks sc ON sc.content_hash = r.chunk_hash
       ${whereClause}
       ORDER BY sc.first_seen_at`,
      queryParams,
    );

    return rows.map(rowToChunk);
  }

  getRelationsFor(chunkHash: string): SemanticRelation[] {
    const rows = this.db.query<RelationRow>(
      'SELECT * FROM semantic_relations WHERE chunk_hash = ? ORDER BY created_at',
      [chunkHash],
    );

    return rows.map(rowToRelation);
  }

  walkDependencies(
    startHash: string,
    opts?: {
      maxDepth?: number;
      targetTypes?: string[];
      includeSuperseded?: boolean;
    },
  ): DependencyGraph {
    const maxDepth = opts?.maxDepth ?? 5;
    const nodes = new Map<string, unknown>();
    const edges: Array<{ from: string; to: string; relationType: string }> = [];
    const visited = new Set<string>();

    // Load the starting chunk
    const startRows = this.db.query<ChunkRow>(
      'SELECT * FROM semantic_chunks WHERE content_hash = ?',
      [startHash],
    );
    if (startRows.length === 0) {
      return { nodes, edges };
    }

    nodes.set(startHash, rowToChunk(startRows[0]));
    visited.add(startHash);

    // BFS queue: [chunkHash, currentDepth]
    const queue: Array<[string, number]> = [[startHash, 0]];

    while (queue.length > 0) {
      const [currentHash, depth] = queue.shift()!;

      if (depth >= maxDepth) {
        continue;
      }

      // Get relations for the current chunk
      const relations = this.getRelationsForInternal(
        currentHash,
        opts?.targetTypes,
      );

      for (const rel of relations) {
        // Materialize the target node so edge endpoints are never dangling
        const targetKey = `${rel.target_type}:${rel.target_hash}`;
        if (!nodes.has(targetKey)) {
          nodes.set(targetKey, {
            type: rel.target_type,
            hash: rel.target_hash,
          });
        }

        // Record the edge from chunk to target
        edges.push({
          from: currentHash,
          to: targetKey,
          relationType: rel.target_type,
        });

        // Find other chunks that relate to the same target
        const relatedChunks = this.getChunksForInternal(
          rel.target_type,
          rel.target_hash,
          opts?.includeSuperseded ?? false,
        );

        for (const chunk of relatedChunks) {
          if (!visited.has(chunk.content_hash)) {
            visited.add(chunk.content_hash);
            nodes.set(chunk.content_hash, rowToChunk(chunk));
            queue.push([chunk.content_hash, depth + 1]);
          }
        }
      }
    }

    return { nodes, edges };
  }

  private getRelationsForInternal(
    chunkHash: string,
    targetTypes?: string[],
  ): RelationRow[] {
    if (targetTypes && targetTypes.length > 0) {
      const placeholders = targetTypes.map(() => '?').join(', ');
      return this.db.query<RelationRow>(
        `SELECT * FROM semantic_relations
         WHERE chunk_hash = ? AND target_type IN (${placeholders})
         ORDER BY created_at`,
        [chunkHash, ...targetTypes],
      );
    }

    return this.db.query<RelationRow>(
      'SELECT * FROM semantic_relations WHERE chunk_hash = ? ORDER BY created_at',
      [chunkHash],
    );
  }

  private getChunksForInternal(
    targetType: string,
    targetHash: string,
    includeSuperseded: boolean,
  ): ChunkRow[] {
    const conditions = ['r.target_type = ?', 'r.target_hash = ?'];
    const params: unknown[] = [targetType, targetHash];

    if (!includeSuperseded) {
      conditions.push(
        'sc.content_hash NOT IN (SELECT old_hash FROM semantic_supersedence)',
      );
    }

    return this.db.query<ChunkRow>(
      `SELECT DISTINCT sc.*
       FROM semantic_relations r
       JOIN semantic_chunks sc ON sc.content_hash = r.chunk_hash
       WHERE ${conditions.join(' AND ')}`,
      params,
    );
  }
}
