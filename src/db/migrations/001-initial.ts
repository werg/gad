import type { Migration } from '../migrations.js';
import type { Database } from '../database.js';

function up(db: Database): void {
  // 4.1 Blobs
  db.execute(`
    CREATE TABLE blobs (
      hash TEXT PRIMARY KEY,
      size INTEGER NOT NULL,
      mime_type TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  // 4.2 Tracked Files
  db.execute(`
    CREATE TABLE tracked_files (
      path TEXT NOT NULL,
      git_branch TEXT NOT NULL,
      current_hash TEXT REFERENCES blobs(hash),
      is_deleted INTEGER NOT NULL DEFAULT 0,
      last_modified TEXT NOT NULL DEFAULT (datetime('now')),
      fs_mtime INTEGER,
      PRIMARY KEY (path, git_branch)
    )
  `);

  // 4.4 Sessions
  db.execute(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      parent_session_id TEXT REFERENCES sessions(id),
      source TEXT NOT NULL,
      project_path TEXT,
      git_branch TEXT,
      started_at TEXT NOT NULL,
      ended_at TEXT,
      metadata TEXT
    )
  `);

  db.execute(`
    CREATE INDEX idx_sessions_parent ON sessions(parent_session_id)
  `);

  // 4.5 Conversation Turns
  db.execute(`
    CREATE TABLE conversation_turns (
      id INTEGER PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id),
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      content_format TEXT NOT NULL DEFAULT 'text',
      turn_index INTEGER NOT NULL,
      token_count INTEGER,
      timestamp TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  db.execute(`
    CREATE INDEX idx_turns_session ON conversation_turns(session_id, turn_index)
  `);

  // 4.6 Tool Calls
  db.execute(`
    CREATE TABLE tool_calls (
      id INTEGER PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id),
      turn_id INTEGER REFERENCES conversation_turns(id),
      tool_name TEXT NOT NULL,
      parameters TEXT,
      result_summary TEXT,
      is_mutation INTEGER NOT NULL DEFAULT 0,
      started_at TEXT NOT NULL DEFAULT (datetime('now')),
      completed_at TEXT,
      git_branch TEXT,
      git_commit TEXT
    )
  `);

  db.execute(`
    CREATE INDEX idx_tool_calls_session ON tool_calls(session_id)
  `);
  db.execute(`
    CREATE INDEX idx_tool_calls_tool ON tool_calls(tool_name)
  `);
  db.execute(`
    CREATE INDEX idx_tool_calls_time ON tool_calls(started_at)
  `);

  // 4.3 File Versions (depends on sessions, tool_calls)
  db.execute(`
    CREATE TABLE file_versions (
      id INTEGER PRIMARY KEY,
      path TEXT NOT NULL,
      content_hash TEXT NOT NULL REFERENCES blobs(hash),
      git_branch TEXT NOT NULL,
      git_commit TEXT,
      session_id TEXT REFERENCES sessions(id),
      tool_call_id INTEGER REFERENCES tool_calls(id),
      recorded_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  db.execute(`
    CREATE INDEX idx_file_versions_path_branch ON file_versions(path, git_branch)
  `);
  db.execute(`
    CREATE INDEX idx_file_versions_hash ON file_versions(content_hash)
  `);
  db.execute(`
    CREATE INDEX idx_file_versions_session ON file_versions(session_id)
  `);

  // 4.7 Tool Call Reads
  db.execute(`
    CREATE TABLE tool_call_reads (
      id INTEGER PRIMARY KEY,
      tool_call_id INTEGER NOT NULL REFERENCES tool_calls(id),
      read_type TEXT NOT NULL DEFAULT 'file',
      file_path TEXT,
      content_hash TEXT NOT NULL REFERENCES blobs(hash),
      source_blob_hash TEXT REFERENCES blobs(hash),
      start_line INTEGER,
      end_line INTEGER,
      byte_offset INTEGER,
      byte_length INTEGER,
      metadata TEXT
    )
  `);

  db.execute(`
    CREATE INDEX idx_reads_tool_call ON tool_call_reads(tool_call_id)
  `);
  db.execute(`
    CREATE INDEX idx_reads_hash ON tool_call_reads(content_hash)
  `);
  db.execute(`
    CREATE INDEX idx_reads_path ON tool_call_reads(file_path)
  `);
  db.execute(`
    CREATE INDEX idx_reads_source_blob ON tool_call_reads(source_blob_hash)
  `);

  // 4.8 Tool Call Mutations
  db.execute(`
    CREATE TABLE tool_call_mutations (
      id INTEGER PRIMARY KEY,
      tool_call_id INTEGER NOT NULL REFERENCES tool_calls(id),
      file_path TEXT NOT NULL,
      renamed_from_path TEXT,
      before_hash TEXT REFERENCES blobs(hash),
      after_hash TEXT REFERENCES blobs(hash),
      mutation_type TEXT NOT NULL,
      old_string TEXT,
      new_string TEXT,
      description TEXT
    )
  `);

  db.execute(`
    CREATE INDEX idx_mutations_tool_call ON tool_call_mutations(tool_call_id)
  `);
  db.execute(`
    CREATE INDEX idx_mutations_path ON tool_call_mutations(file_path)
  `);
  db.execute(`
    CREATE INDEX idx_mutations_renamed_from ON tool_call_mutations(renamed_from_path)
  `);
  db.execute(`
    CREATE INDEX idx_mutations_before ON tool_call_mutations(before_hash)
  `);
  db.execute(`
    CREATE INDEX idx_mutations_after ON tool_call_mutations(after_hash)
  `);

  // 4.9 Plans
  db.execute(`
    CREATE TABLE plans (
      id INTEGER PRIMARY KEY,
      content_hash TEXT NOT NULL REFERENCES blobs(hash),
      source_path TEXT,
      title TEXT,
      content TEXT NOT NULL,
      session_id TEXT REFERENCES sessions(id),
      tool_call_id INTEGER REFERENCES tool_calls(id),
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      superseded_by INTEGER REFERENCES plans(id)
    )
  `);

  db.execute(`
    CREATE INDEX idx_plans_hash ON plans(content_hash)
  `);
  db.execute(`
    CREATE INDEX idx_plans_session ON plans(session_id)
  `);
  db.execute(`
    CREATE INDEX idx_plans_superseded ON plans(superseded_by)
  `);

  // 4.10 Parsed Structures
  db.execute(`
    CREATE TABLE parsed_structures (
      id INTEGER PRIMARY KEY,
      file_content_hash TEXT NOT NULL REFERENCES blobs(hash),
      file_path TEXT NOT NULL,
      language TEXT NOT NULL,
      node_type TEXT NOT NULL,
      node_name TEXT,
      content_hash TEXT NOT NULL,
      content_size INTEGER NOT NULL,
      start_byte INTEGER NOT NULL,
      end_byte INTEGER NOT NULL,
      start_row INTEGER NOT NULL,
      start_col INTEGER NOT NULL,
      end_row INTEGER NOT NULL,
      end_col INTEGER NOT NULL,
      parent_node_id INTEGER REFERENCES parsed_structures(id),
      depth INTEGER NOT NULL DEFAULT 0
    )
  `);

  db.execute(`
    CREATE INDEX idx_parsed_file_hash ON parsed_structures(file_content_hash)
  `);
  db.execute(`
    CREATE INDEX idx_parsed_content_hash ON parsed_structures(content_hash)
  `);
  db.execute(`
    CREATE INDEX idx_parsed_name_type ON parsed_structures(node_name, node_type)
  `);
  db.execute(`
    CREATE INDEX idx_parsed_type ON parsed_structures(node_type)
  `);
  db.execute(`
    CREATE INDEX idx_parsed_path ON parsed_structures(file_path)
  `);
  db.execute(`
    CREATE INDEX idx_parsed_parent ON parsed_structures(parent_node_id)
  `);

  // 4.11 Semantic Chunks (topical signposts)
  // A chunk is a short summary pointing to evidence (turns, files, AST nodes)
  // via semantic_chunk_mentions and semantic_relations. There is no taxonomy
  // (no chunk_type) and no supersedence — those are traversal-time judgments
  // an agent makes by walking the graph, not stored verdicts.
  db.execute(`
    CREATE TABLE semantic_chunks (
      content_hash TEXT PRIMARY KEY,
      content TEXT NOT NULL,
      topic_label TEXT,
      first_seen_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  // 4.12 Semantic Chunk Mentions
  db.execute(`
    CREATE TABLE semantic_chunk_mentions (
      id INTEGER PRIMARY KEY,
      chunk_hash TEXT NOT NULL REFERENCES semantic_chunks(content_hash),
      attribution TEXT,
      source_session_id TEXT REFERENCES sessions(id),
      source_turn_id INTEGER REFERENCES conversation_turns(id),
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE (chunk_hash, attribution, source_session_id, source_turn_id)
    )
  `);

  db.execute(`
    CREATE INDEX idx_chunk_mentions_hash ON semantic_chunk_mentions(chunk_hash)
  `);
  db.execute(`
    CREATE INDEX idx_chunk_mentions_session ON semantic_chunk_mentions(source_session_id)
  `);

  // 4.13 Semantic Relations
  db.execute(`
    CREATE TABLE semantic_relations (
      id INTEGER PRIMARY KEY,
      chunk_hash TEXT NOT NULL REFERENCES semantic_chunks(content_hash),
      target_type TEXT NOT NULL,
      target_hash TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  db.execute(`
    CREATE INDEX idx_relations_chunk ON semantic_relations(chunk_hash)
  `);
  db.execute(`
    CREATE INDEX idx_relations_target ON semantic_relations(target_type, target_hash)
  `);

  // 4.14 Embeddings (similarity-search hop primitive)
  // One embedding per (source, model). Vector is packed float32 little-endian.
  // Generic over model so we can swap embedders without schema change; the
  // model column records which embedder produced the vector and the dim
  // column lets a query layer reject mismatches.
  db.execute(`
    CREATE TABLE chunk_embeddings (
      chunk_hash TEXT NOT NULL REFERENCES semantic_chunks(content_hash),
      model TEXT NOT NULL,
      dim INTEGER NOT NULL,
      vector BLOB NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (chunk_hash, model)
    )
  `);

  db.execute(`
    CREATE INDEX idx_chunk_embeddings_model ON chunk_embeddings(model)
  `);

  db.execute(`
    CREATE TABLE turn_embeddings (
      turn_id INTEGER NOT NULL REFERENCES conversation_turns(id),
      model TEXT NOT NULL,
      dim INTEGER NOT NULL,
      vector BLOB NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (turn_id, model)
    )
  `);

  db.execute(`
    CREATE INDEX idx_turn_embeddings_model ON turn_embeddings(model)
  `);
}

export const migration001Initial: Migration = {
  version: 1,
  name: 'initial',
  up,
};
