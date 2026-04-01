import type { Database } from './db/database.js';
import type {
  ToolCallRead,
  ToolCallMutation,
  ToolCall,
  ConversationTurn,
  Plan,
  SemanticChunk,
  FileVersion,
  ParsedStructure,
} from './types.js';

// ── Mapper helpers ──────────────────────────────────────────────────

function mapToolCallRead(row: any): ToolCallRead {
  return {
    id: row.id,
    toolCallId: row.tool_call_id,
    readType: row.read_type,
    filePath: row.file_path,
    contentHash: row.content_hash,
    sourceBlobHash: row.source_blob_hash,
    startLine: row.start_line,
    endLine: row.end_line,
    byteOffset: row.byte_offset,
    byteLength: row.byte_length,
    metadata: row.metadata,
  };
}

function mapToolCallMutation(row: any): ToolCallMutation {
  return {
    id: row.id,
    toolCallId: row.tool_call_id,
    filePath: row.file_path,
    renamedFromPath: row.renamed_from_path,
    beforeHash: row.before_hash,
    afterHash: row.after_hash,
    mutationType: row.mutation_type,
    oldString: row.old_string,
    newString: row.new_string,
    description: row.description,
  };
}

function mapToolCall(row: any, prefix = ''): ToolCall {
  return {
    id: row[prefix + 'id'],
    sessionId: row[prefix + 'session_id'],
    turnId: row[prefix + 'turn_id'] ?? null,
    toolName: row[prefix + 'tool_name'],
    parameters: row[prefix + 'parameters'] ?? null,
    resultSummary: row[prefix + 'result_summary'] ?? null,
    isMutation: Boolean(row[prefix + 'is_mutation']),
    startedAt: row[prefix + 'started_at'],
    completedAt: row[prefix + 'completed_at'] ?? null,
    gitBranch: row[prefix + 'git_branch'] ?? null,
    gitCommit: row[prefix + 'git_commit'] ?? null,
  };
}

function mapConversationTurn(row: any): ConversationTurn {
  return {
    id: row.id,
    sessionId: row.session_id,
    role: row.role,
    content: row.content,
    contentFormat: row.content_format,
    turnIndex: row.turn_index,
    tokenCount: row.token_count,
    timestamp: row.timestamp,
  };
}

function mapPlan(row: any): Plan {
  return {
    id: row.id,
    contentHash: row.content_hash,
    sourcePath: row.source_path,
    title: row.title,
    content: row.content,
    sessionId: row.session_id,
    toolCallId: row.tool_call_id,
    createdAt: row.created_at,
    supersededBy: row.superseded_by,
  };
}

function mapSemanticChunk(row: any): SemanticChunk {
  return {
    contentHash: row.content_hash,
    content: row.content,
    chunkType: row.chunk_type,
    firstSeenAt: row.first_seen_at,
  };
}

function mapFileVersion(row: any, prefix = ''): FileVersion {
  return {
    id: row[prefix + 'id'],
    path: row[prefix + 'path'],
    contentHash: row[prefix + 'content_hash'],
    gitBranch: row[prefix + 'git_branch'],
    gitCommit: row[prefix + 'git_commit'] ?? null,
    sessionId: row[prefix + 'session_id'] ?? null,
    toolCallId: row[prefix + 'tool_call_id'] ?? null,
    recordedAt: row[prefix + 'recorded_at'],
  };
}

function mapParsedStructure(row: any): ParsedStructure {
  return {
    id: row.id,
    fileContentHash: row.file_content_hash,
    filePath: row.file_path,
    language: row.language,
    nodeType: row.node_type,
    nodeName: row.node_name,
    contentHash: row.content_hash,
    contentSize: row.content_size,
    startByte: row.start_byte,
    endByte: row.end_byte,
    startRow: row.start_row,
    startCol: row.start_col,
    endRow: row.end_row,
    endCol: row.end_col,
    parentNodeId: row.parent_node_id,
    depth: row.depth,
  };
}

// ── Query functions ─────────────────────────────────────────────────

/**
 * Find all reads from the same session that occurred before a given tool call.
 * Useful for understanding what the agent "saw" before making a change.
 */
export function getAssumptionsForChange(
  db: Database,
  toolCallId: number,
): Array<{ read: ToolCallRead; toolCall: ToolCall; structures?: ParsedStructure[] }> {
  const rows = db.query<any>(
    `
    SELECT tcr.*, tc2.id as tc_id, tc2.session_id as tc_session_id, tc2.turn_id as tc_turn_id,
           tc2.tool_name as tc_tool_name, tc2.parameters as tc_parameters,
           tc2.result_summary as tc_result_summary, tc2.is_mutation as tc_is_mutation,
           tc2.started_at as tc_started_at, tc2.completed_at as tc_completed_at,
           tc2.git_branch as tc_git_branch, tc2.git_commit as tc_git_commit
    FROM tool_call_reads tcr
    JOIN tool_calls tc2 ON tcr.tool_call_id = tc2.id
    WHERE tc2.session_id = (SELECT session_id FROM tool_calls WHERE id = ?)
      AND tc2.id < ?
    ORDER BY tc2.id
    `,
    [toolCallId, toolCallId],
  );

  return rows.map((row: any) => {
    const read = mapToolCallRead(row);
    const toolCall = mapToolCall(row, 'tc_');
    let structures: ParsedStructure[] | undefined;

    // If this read has a source blob and line range, find overlapping structures
    if (read.sourceBlobHash && read.startLine != null && read.endLine != null) {
      const structRows = db.query<any>(
        `
        SELECT * FROM parsed_structures
        WHERE file_content_hash = ?
          AND start_row <= ?
          AND end_row >= ?
        `,
        [read.sourceBlobHash, read.endLine, read.startLine],
      );

      if (structRows.length > 0) {
        structures = structRows.map(mapParsedStructure);
      }
    }

    return { read, toolCall, structures };
  });
}

/**
 * Get the full context around a mutation: the mutation itself, prior reads,
 * conversation turns, active plans, and related semantic chunks.
 */
export function getChangeContext(
  db: Database,
  toolCallId: number,
): {
  mutation: ToolCallMutation | null;
  priorReads: ToolCallRead[];
  conversationContext: ConversationTurn[];
  activePlans: Plan[];
  relatedChunks: SemanticChunk[];
} {
  // Get the mutation
  const mutations = db.query<any>(
    `SELECT * FROM tool_call_mutations WHERE tool_call_id = ?`,
    [toolCallId],
  );
  const mutation = mutations.length > 0 ? mapToolCallMutation(mutations[0]) : null;

  // Get prior reads (same session, earlier id)
  const reads = db.query<any>(
    `
    SELECT tcr.* FROM tool_call_reads tcr
    JOIN tool_calls tc ON tcr.tool_call_id = tc.id
    WHERE tc.session_id = (SELECT session_id FROM tool_calls WHERE id = ?)
      AND tc.id < ?
    ORDER BY tc.id
    `,
    [toolCallId, toolCallId],
  );

  // Get conversation context (turns in this session)
  const turns = db.query<any>(
    `
    SELECT ct.* FROM conversation_turns ct
    WHERE ct.session_id = (SELECT session_id FROM tool_calls WHERE id = ?)
    ORDER BY ct.turn_index
    `,
    [toolCallId],
  );

  // Get active plans in this session
  const plans = db.query<any>(
    `
    SELECT * FROM plans
    WHERE session_id = (SELECT session_id FROM tool_calls WHERE id = ?)
      AND superseded_by IS NULL
    ORDER BY created_at
    `,
    [toolCallId],
  );

  // Get related chunks (chunks related to the mutated file's content hashes
  // via any target type — blob, parsed_structure, etc.)
  let relatedChunks: SemanticChunk[] = [];
  if (mutation) {
    const hashes = [mutation.beforeHash, mutation.afterHash].filter(Boolean);
    if (hashes.length > 0) {
      const placeholders = hashes.map(() => '?').join(',');
      // Direct blob relations
      const chunks = db.query<any>(
        `
        SELECT DISTINCT sc.* FROM semantic_chunks sc
        JOIN semantic_relations sr ON sc.content_hash = sr.chunk_hash
        WHERE sr.target_hash IN (${placeholders})
          AND sc.content_hash NOT IN (SELECT old_hash FROM semantic_supersedence)
        `,
        hashes,
      );
      relatedChunks = chunks.map(mapSemanticChunk);

      // Also find chunks related via parsed structures derived from these file hashes
      const structChunks = db.query<any>(
        `
        SELECT DISTINCT sc.* FROM semantic_chunks sc
        JOIN semantic_relations sr ON sc.content_hash = sr.chunk_hash
        JOIN parsed_structures ps ON sr.target_hash = ps.content_hash
          AND sr.target_type = 'parsed_structure'
        WHERE ps.file_content_hash IN (${placeholders})
          AND sc.content_hash NOT IN (SELECT old_hash FROM semantic_supersedence)
        `,
        hashes,
      );
      const existingHashes = new Set(relatedChunks.map(c => c.contentHash));
      for (const row of structChunks) {
        const chunk = mapSemanticChunk(row);
        if (!existingHashes.has(chunk.contentHash)) {
          relatedChunks.push(chunk);
          existingHashes.add(chunk.contentHash);
        }
      }
    }
  }

  return {
    mutation,
    priorReads: reads.map(mapToolCallRead),
    conversationContext: turns.map(mapConversationTurn),
    activePlans: plans.map(mapPlan),
    relatedChunks,
  };
}

/**
 * Find the history of a named code structure (function, class, etc.)
 * across file versions.
 */
export function getFunctionHistory(
  db: Database,
  name: string,
  opts?: {
    nodeType?: string;
    filePath?: string;
    branch?: string;
  },
): Array<{ structure: ParsedStructure; fileVersion: FileVersion }> {
  let sql = `
    SELECT ps.*, fv.id as fv_id, fv.path as fv_path, fv.content_hash as fv_content_hash,
           fv.git_branch as fv_git_branch, fv.git_commit as fv_git_commit,
           fv.session_id as fv_session_id, fv.tool_call_id as fv_tool_call_id,
           fv.recorded_at as fv_recorded_at
    FROM parsed_structures ps
    JOIN file_versions fv ON ps.file_content_hash = fv.content_hash AND ps.file_path = fv.path
    WHERE ps.node_name = ?
  `;
  const params: unknown[] = [name];

  if (opts?.nodeType) {
    sql += ' AND ps.node_type = ?';
    params.push(opts.nodeType);
  }
  if (opts?.filePath) {
    sql += ' AND ps.file_path = ?';
    params.push(opts.filePath);
  }
  if (opts?.branch) {
    sql += ' AND fv.git_branch = ?';
    params.push(opts.branch);
  }

  sql += ' ORDER BY fv.recorded_at';

  const rows = db.query<any>(sql, params);
  return rows.map((row: any) => ({
    structure: mapParsedStructure(row),
    fileVersion: mapFileVersion(row, 'fv_'),
  }));
}

/**
 * Detect code structures that appear with the same content hash in
 * different file paths or under different names -- potential moves/copies.
 */
export function detectMoves(
  db: Database,
  opts?: {
    since?: string;
    nodeTypes?: string[];
    minContentSize?: number;
  },
): Array<{
  contentHash: string;
  occurrences: Array<{ structure: ParsedStructure; fileVersion: FileVersion }>;
}> {
  const minSize = opts?.minContentSize ?? 50;
  let sql = `
    SELECT ps.content_hash, COUNT(DISTINCT ps.file_path || ':' || ps.node_name) as variant_count
    FROM parsed_structures ps
    WHERE ps.content_size >= ?
  `;
  const params: unknown[] = [minSize];

  if (opts?.nodeTypes && opts.nodeTypes.length > 0) {
    sql += ` AND ps.node_type IN (${opts.nodeTypes.map(() => '?').join(',')})`;
    params.push(...opts.nodeTypes);
  }

  sql += ` GROUP BY ps.content_hash HAVING variant_count > 1`;

  const groups = db.query<any>(sql, params);

  return groups
    .map((g: any) => {
      let detailSql = `
      SELECT ps.*, fv.id as fv_id, fv.path as fv_path, fv.content_hash as fv_content_hash,
             fv.git_branch as fv_git_branch, fv.git_commit as fv_git_commit,
             fv.session_id as fv_session_id, fv.tool_call_id as fv_tool_call_id,
             fv.recorded_at as fv_recorded_at
      FROM parsed_structures ps
      JOIN file_versions fv ON ps.file_content_hash = fv.content_hash AND ps.file_path = fv.path
      WHERE ps.content_hash = ?
    `;
      const detailParams: unknown[] = [g.content_hash];

      if (opts?.since) {
        detailSql += ' AND fv.recorded_at >= ?';
        detailParams.push(opts.since);
      }

      detailSql += ' ORDER BY fv.recorded_at';

      const details = db.query<any>(detailSql, detailParams);
      return {
        contentHash: g.content_hash as string,
        occurrences: details.map((row: any) => ({
          structure: mapParsedStructure(row),
          fileVersion: mapFileVersion(row, 'fv_'),
        })),
      };
    })
    .filter((g) => g.occurrences.length > 0);
}

/**
 * Find semantic chunks related to any version of a file.
 */
export function getRelatedChunks(
  db: Database,
  filePath: string,
  opts?: {
    chunkTypes?: string[];
    branch?: string;
    includeSuperseded?: boolean;
  },
): SemanticChunk[] {
  let fvWhere = 'WHERE path = ?';
  const params: unknown[] = [filePath];

  if (opts?.branch) {
    fvWhere += ' AND git_branch = ?';
    params.push(opts.branch);
  }

  // Find chunks related via any target type (blob, parsed_structure, etc.)
  // whose target_hash matches a file version content_hash directly,
  // or a parsed structure derived from a file version.
  let sql = `
    SELECT DISTINCT sc.* FROM semantic_chunks sc
    JOIN semantic_relations sr ON sc.content_hash = sr.chunk_hash
    WHERE (
      sr.target_hash IN (
        SELECT content_hash FROM file_versions ${fvWhere}
      )
      OR (
        sr.target_type = 'parsed_structure'
        AND sr.target_hash IN (
          SELECT ps.content_hash FROM parsed_structures ps
          WHERE ps.file_content_hash IN (
            SELECT content_hash FROM file_versions ${fvWhere}
          )
        )
      )
    )
  `;
  // Duplicate params for the second subquery
  params.push(...params.slice(0));

  if (!opts?.includeSuperseded) {
    sql += ' AND sc.content_hash NOT IN (SELECT old_hash FROM semantic_supersedence)';
  }

  if (opts?.chunkTypes && opts.chunkTypes.length > 0) {
    sql += ` AND sc.chunk_type IN (${opts.chunkTypes.map(() => '?').join(',')})`;
    params.push(...opts.chunkTypes);
  }

  const rows = db.query<any>(sql, params);
  return rows.map(mapSemanticChunk);
}

/**
 * Find pairs of active (non-superseded) semantic chunks that share
 * relation targets -- potential contradictions.
 */
export function findPotentialContradictions(
  db: Database,
  opts?: {
    targetType?: string;
    targetHash?: string;
    minOverlap?: number;
  },
): Array<{
  chunkA: SemanticChunk;
  chunkB: SemanticChunk;
  sharedTargets: Array<{ targetType: string; targetHash: string }>;
  overlapCount: number;
}> {
  const minOverlap = opts?.minOverlap ?? 1;

  let sql = `
    SELECT sr1.chunk_hash as hash_a, sr2.chunk_hash as hash_b,
           COUNT(*) as overlap_count
    FROM semantic_relations sr1
    JOIN semantic_relations sr2 ON sr1.target_type = sr2.target_type
      AND sr1.target_hash = sr2.target_hash
      AND sr1.chunk_hash < sr2.chunk_hash
    WHERE sr1.chunk_hash NOT IN (SELECT old_hash FROM semantic_supersedence)
      AND sr2.chunk_hash NOT IN (SELECT old_hash FROM semantic_supersedence)
  `;
  const params: unknown[] = [];

  if (opts?.targetType) {
    sql += ' AND sr1.target_type = ?';
    params.push(opts.targetType);
  }
  if (opts?.targetHash) {
    sql += ' AND sr1.target_hash = ?';
    params.push(opts.targetHash);
  }

  sql += ` GROUP BY sr1.chunk_hash, sr2.chunk_hash HAVING overlap_count >= ?`;
  params.push(minOverlap);
  sql += ' ORDER BY overlap_count DESC';

  const pairs = db.query<any>(sql, params);

  return pairs.map((p: any) => {
    const chunkARows = db.query<any>(
      'SELECT * FROM semantic_chunks WHERE content_hash = ?',
      [p.hash_a],
    );
    const chunkBRows = db.query<any>(
      'SELECT * FROM semantic_chunks WHERE content_hash = ?',
      [p.hash_b],
    );

    const sharedTargetsRows = db.query<any>(
      `
      SELECT sr1.target_type, sr1.target_hash
      FROM semantic_relations sr1
      JOIN semantic_relations sr2 ON sr1.target_type = sr2.target_type AND sr1.target_hash = sr2.target_hash
      WHERE sr1.chunk_hash = ? AND sr2.chunk_hash = ?
      `,
      [p.hash_a, p.hash_b],
    );

    return {
      chunkA: mapSemanticChunk(chunkARows[0]),
      chunkB: mapSemanticChunk(chunkBRows[0]),
      sharedTargets: sharedTargetsRows.map((r: any) => ({
        targetType: r.target_type,
        targetHash: r.target_hash,
      })),
      overlapCount: p.overlap_count as number,
    };
  });
}

/**
 * Build a chronological timeline of all events in a session:
 * conversation turns, tool calls (with their reads/mutations), and plans.
 */
export function getSessionTimeline(
  db: Database,
  sessionId: string,
): Array<
  | { type: 'turn'; data: ConversationTurn }
  | {
      type: 'tool_call';
      data: ToolCall;
      reads: ToolCallRead[];
      mutations: ToolCallMutation[];
    }
  | { type: 'plan'; data: Plan }
> {
  // Get turns
  const turns = db.query<any>(
    'SELECT * FROM conversation_turns WHERE session_id = ? ORDER BY turn_index',
    [sessionId],
  );

  // Get tool calls
  const toolCalls = db.query<any>(
    'SELECT * FROM tool_calls WHERE session_id = ? ORDER BY id',
    [sessionId],
  );

  // Get plans
  const plans = db.query<any>(
    'SELECT * FROM plans WHERE session_id = ? ORDER BY created_at',
    [sessionId],
  );

  // Interleave by timestamp
  const timeline: Array<any> = [];

  for (const turn of turns) {
    timeline.push({
      type: 'turn',
      data: mapConversationTurn(turn),
      sortKey: turn.timestamp,
    });
  }

  for (const tc of toolCalls) {
    const reads = db.query<any>(
      'SELECT * FROM tool_call_reads WHERE tool_call_id = ?',
      [tc.id],
    );
    const mutations = db.query<any>(
      'SELECT * FROM tool_call_mutations WHERE tool_call_id = ?',
      [tc.id],
    );
    timeline.push({
      type: 'tool_call',
      data: mapToolCall(tc),
      reads: reads.map(mapToolCallRead),
      mutations: mutations.map(mapToolCallMutation),
      sortKey: tc.started_at,
    });
  }

  for (const plan of plans) {
    timeline.push({
      type: 'plan',
      data: mapPlan(plan),
      sortKey: plan.created_at,
    });
  }

  // Sort by timestamp
  timeline.sort((a, b) => a.sortKey.localeCompare(b.sortKey));

  // Strip the sortKey before returning
  return timeline.map(({ sortKey: _sortKey, ...rest }) => rest);
}

/**
 * Get the version history of a file, optionally filtered by branch or
 * time range, with the associated tool call and mutation for each version.
 */
export function getFileTimeline(
  db: Database,
  filePath: string,
  opts?: {
    branch?: string;
    since?: string;
  },
): Array<{
  version: FileVersion;
  toolCall?: ToolCall;
  mutation?: ToolCallMutation;
}> {
  let sql = 'SELECT * FROM file_versions WHERE path = ?';
  const params: unknown[] = [filePath];

  if (opts?.branch) {
    sql += ' AND git_branch = ?';
    params.push(opts.branch);
  }
  if (opts?.since) {
    sql += ' AND recorded_at >= ?';
    params.push(opts.since);
  }

  sql += ' ORDER BY recorded_at';

  const versions = db.query<any>(sql, params);

  return versions.map((fv: any) => {
    const result: any = { version: mapFileVersion(fv) };

    if (fv.tool_call_id) {
      const tcs = db.query<any>('SELECT * FROM tool_calls WHERE id = ?', [
        fv.tool_call_id,
      ]);
      if (tcs.length > 0) result.toolCall = mapToolCall(tcs[0]);

      const muts = db.query<any>(
        'SELECT * FROM tool_call_mutations WHERE tool_call_id = ? AND file_path = ?',
        [fv.tool_call_id, filePath],
      );
      if (muts.length > 0) result.mutation = mapToolCallMutation(muts[0]);
    }

    return result;
  });
}

/**
 * Walk the supersedence chain in both directions from a chunk hash,
 * returning predecessors, successors, and the full ordered chain.
 */
export function getSupersedenceHistory(
  db: Database,
  chunkHash: string,
): {
  predecessors: SemanticChunk[];
  successors: SemanticChunk[];
  chain: SemanticChunk[];
} {
  // Walk backward: find chunks where this hash is new_hash
  const predecessors: SemanticChunk[] = [];
  const visited = new Set<string>();
  function walkBack(hash: string): void {
    if (visited.has(hash)) return;
    visited.add(hash);
    const prevs = db.query<any>(
      'SELECT old_hash FROM semantic_supersedence WHERE new_hash = ?',
      [hash],
    );
    for (const p of prevs) {
      const chunks = db.query<any>(
        'SELECT * FROM semantic_chunks WHERE content_hash = ?',
        [p.old_hash],
      );
      if (chunks.length > 0) {
        predecessors.push(mapSemanticChunk(chunks[0]));
        walkBack(p.old_hash);
      }
    }
  }
  walkBack(chunkHash);

  // Walk forward: find chunks where this hash is old_hash
  const successors: SemanticChunk[] = [];
  const visited2 = new Set<string>();
  function walkForward(hash: string): void {
    if (visited2.has(hash)) return;
    visited2.add(hash);
    const nexts = db.query<any>(
      'SELECT new_hash FROM semantic_supersedence WHERE old_hash = ?',
      [hash],
    );
    for (const n of nexts) {
      const chunks = db.query<any>(
        'SELECT * FROM semantic_chunks WHERE content_hash = ?',
        [n.new_hash],
      );
      if (chunks.length > 0) {
        successors.push(mapSemanticChunk(chunks[0]));
        walkForward(n.new_hash);
      }
    }
  }
  walkForward(chunkHash);

  // Build full chain sorted by first_seen_at
  const current = db.query<any>(
    'SELECT * FROM semantic_chunks WHERE content_hash = ?',
    [chunkHash],
  );
  const allChunks = [...predecessors];
  if (current.length > 0) allChunks.push(mapSemanticChunk(current[0]));
  allChunks.push(...successors);

  // Deduplicate and sort
  const seen = new Set<string>();
  const chain = allChunks
    .filter((c) => {
      if (seen.has(c.contentHash)) return false;
      seen.add(c.contentHash);
      return true;
    })
    .sort((a, b) => a.firstSeenAt.localeCompare(b.firstSeenAt));

  return { predecessors, successors, chain };
}
