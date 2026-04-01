---
name: gad-context
description: >-
  This skill should be used when the user asks about "change history",
  "what changed", "why was this changed", "assumptions behind this code",
  "who modified this", "track changes", or when the user mentions "gad".
  Provides SQL queries and gad API patterns for exploring tracked file
  modifications, tool calls, session history, and semantic chunks.
version: 1.0.0
---

# gad Context Skill

gad tracks all agentic file modifications in a SQLite database at `.gad/gad.db`. Use this skill to answer questions about code history, change provenance, and semantic context.

## Quick Reference

### Check if gad is initialized
```bash
ls .gad/gad.db
```

### Query gad database
All queries run via Bash:
```bash
sqlite3 .gad/gad.db "SELECT ..."
```

## Common Queries

### What files have been tracked?
```bash
sqlite3 -header -column .gad/gad.db "
SELECT path, current_hash, is_deleted
FROM tracked_files
ORDER BY path;
"
```

### What sessions exist?
```bash
sqlite3 -header -column .gad/gad.db "
SELECT id, source, git_branch, started_at, ended_at
FROM sessions
ORDER BY started_at DESC
LIMIT 10;
"
```

### What tool calls happened in the most recent session?
```bash
sqlite3 -header -column .gad/gad.db "
SELECT tc.tool_name, tc.started_at, tc.is_mutation, tc.git_branch, tc.git_commit
FROM tool_calls tc
JOIN sessions s ON tc.session_id = s.id
ORDER BY s.started_at DESC, tc.id
LIMIT 20;
"
```

### What was read before the last edit to a file? (core "assumptions" query)

This is the key provenance query: find all reads that preceded mutations to a given file within the same session.

```bash
sqlite3 -header -column .gad/gad.db "
SELECT tcr.file_path, tcr.read_type, tcr.start_line, tcr.end_line, tcr.content_hash
FROM tool_call_reads tcr
JOIN tool_calls tc ON tcr.tool_call_id = tc.id
WHERE tc.session_id = (
    SELECT tc2.session_id FROM tool_calls tc2
    JOIN tool_call_mutations tcm ON tc2.id = tcm.tool_call_id
    WHERE tcm.file_path = 'PATH_HERE'
    ORDER BY tc2.started_at DESC LIMIT 1
  )
  AND tc.id < (
    SELECT tc2.id FROM tool_calls tc2
    JOIN tool_call_mutations tcm ON tc2.id = tcm.tool_call_id
    WHERE tcm.file_path = 'PATH_HERE'
    ORDER BY tc2.id DESC LIMIT 1
  )
ORDER BY tc.id;
"
```

### What mutations were made to a specific file?
```bash
sqlite3 -header -column .gad/gad.db "
SELECT tcm.mutation_type, tcm.before_hash, tcm.after_hash,
       tcm.old_string, tcm.new_string, tcm.description,
       tc.tool_name, tc.started_at
FROM tool_call_mutations tcm
JOIN tool_calls tc ON tcm.tool_call_id = tc.id
WHERE tcm.file_path = 'PATH_HERE'
ORDER BY tc.started_at;
"
```

### Show all versions of a file
```bash
sqlite3 -header -column .gad/gad.db "
SELECT fv.id, fv.path, fv.content_hash, fv.git_branch, fv.git_commit,
       fv.session_id, fv.tool_call_id, fv.recorded_at
FROM file_versions fv
WHERE fv.path = 'PATH_HERE'
ORDER BY fv.recorded_at;
"
```

### What reads happened during a tool call?
```bash
sqlite3 -header -column .gad/gad.db "
SELECT tcr.read_type, tcr.file_path, tcr.content_hash,
       tcr.source_blob_hash, tcr.start_line, tcr.end_line,
       tcr.byte_offset, tcr.byte_length
FROM tool_call_reads tcr
WHERE tcr.tool_call_id = TOOL_CALL_ID_HERE;
"
```

## Semantic Graph Queries

### What semantic chunks (goals, constraints, facts) exist?
```bash
sqlite3 -header -column .gad/gad.db "
SELECT content_hash, chunk_type, content, first_seen_at
FROM semantic_chunks
ORDER BY first_seen_at;
"
```

### What chunks relate to a specific file?
```bash
sqlite3 -header -column .gad/gad.db "
SELECT sc.chunk_type, sc.content, sr.target_type, sr.target_hash
FROM semantic_chunks sc
JOIN semantic_relations sr ON sc.content_hash = sr.chunk_hash
WHERE sr.target_type = 'blob'
  AND sr.target_hash IN (
    SELECT content_hash FROM file_versions WHERE path = 'PATH_HERE'
  );
"
```

### What are the semantic relations for a chunk?
```bash
sqlite3 -header -column .gad/gad.db "
SELECT sr.target_type, sr.target_hash, sr.created_at
FROM semantic_relations sr
WHERE sr.chunk_hash = 'CHUNK_HASH_HERE';
"
```

### Get chunk provenance (who said it, when)
```bash
sqlite3 -header -column .gad/gad.db "
SELECT scm.attribution, scm.source_session_id, scm.source_turn_id, scm.created_at
FROM semantic_chunk_mentions scm
WHERE scm.chunk_hash = 'CHUNK_HASH_HERE';
"
```

### Follow chunk supersedence chain
```bash
sqlite3 -header -column .gad/gad.db "
SELECT ss.old_hash, ss.new_hash, ss.created_at,
       sc_old.content AS old_content,
       sc_new.content AS new_content
FROM semantic_supersedence ss
JOIN semantic_chunks sc_old ON ss.old_hash = sc_old.content_hash
JOIN semantic_chunks sc_new ON ss.new_hash = sc_new.content_hash
WHERE ss.old_hash = 'CHUNK_HASH_HERE'
   OR ss.new_hash = 'CHUNK_HASH_HERE'
ORDER BY ss.created_at;
"
```

## Parsed Structures Queries

### What parsed structures exist for a file?
```bash
sqlite3 -header -column .gad/gad.db "
SELECT ps.node_type, ps.node_name, ps.language,
       ps.start_row, ps.start_col, ps.end_row, ps.end_col,
       ps.depth, ps.content_size
FROM parsed_structures ps
WHERE ps.file_path = 'PATH_HERE'
ORDER BY ps.start_row;
"
```

### Find a function/class by name across all files
```bash
sqlite3 -header -column .gad/gad.db "
SELECT ps.file_path, ps.node_type, ps.node_name,
       ps.start_row, ps.end_row, ps.file_content_hash
FROM parsed_structures ps
WHERE ps.node_name = 'FUNCTION_NAME_HERE'
ORDER BY ps.file_path;
"
```

### Get structures at a specific line range
```bash
sqlite3 -header -column .gad/gad.db "
SELECT ps.node_type, ps.node_name, ps.start_row, ps.end_row, ps.depth
FROM parsed_structures ps
WHERE ps.file_content_hash = 'FILE_HASH_HERE'
  AND ps.start_row <= END_LINE
  AND ps.end_row >= START_LINE
ORDER BY ps.depth, ps.start_row;
"
```

## Plan Queries

### List all plans
```bash
sqlite3 -header -column .gad/gad.db "
SELECT p.id, p.title, p.source_path, p.content_hash,
       p.session_id, p.created_at, p.superseded_by
FROM plans p
ORDER BY p.created_at;
"
```

### Get active (non-superseded) plans
```bash
sqlite3 -header -column .gad/gad.db "
SELECT p.id, p.title, p.source_path, p.content_hash, p.created_at
FROM plans p
WHERE p.superseded_by IS NULL
ORDER BY p.created_at;
"
```

### Follow plan supersedence chain
```bash
sqlite3 -header -column .gad/gad.db "
WITH RECURSIVE chain(id, title, content_hash, created_at, superseded_by, depth) AS (
  SELECT id, title, content_hash, created_at, superseded_by, 0
  FROM plans WHERE id = PLAN_ID_HERE
  UNION ALL
  SELECT p.id, p.title, p.content_hash, p.created_at, p.superseded_by, c.depth + 1
  FROM plans p JOIN chain c ON p.id = c.superseded_by
)
SELECT * FROM chain ORDER BY depth;
"
```

### Get plan content
```bash
sqlite3 -header -column .gad/gad.db "
SELECT p.id, p.title, p.content
FROM plans p
WHERE p.id = PLAN_ID_HERE;
"
```

## Conversation History Queries

### Get conversation turns for a session
```bash
sqlite3 -header -column .gad/gad.db "
SELECT ct.turn_index, ct.role, ct.content_format, ct.token_count, ct.timestamp
FROM conversation_turns ct
WHERE ct.session_id = 'SESSION_ID_HERE'
ORDER BY ct.turn_index;
"
```

## When to Use

- Before modifying code that was previously changed by another agent session
- When the user asks "why was this changed?" or "what assumptions went into this?"
- To find related semantic chunks (goals, constraints) for a file being modified
- To check if a function was moved or renamed across versions
- To understand the full provenance chain of a change
