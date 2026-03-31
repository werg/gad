# gad Query Cookbook

Copy-paste SQL patterns for querying the gad database. All queries use `?` parameter placeholders and can be run with `gad.query()`.

---

## 1. What did the agent read before making this edit?

Find all reads from the same session that occurred before a given tool call. Establishes the information basis (assumptions) for a mutation.

```sql
SELECT tcr.file_path, tcr.content_hash, tcr.start_line, tcr.end_line,
       tcr.read_type, tc.tool_name, tc.started_at
FROM tool_call_reads tcr
JOIN tool_calls tc ON tcr.tool_call_id = tc.id
WHERE tc.session_id = (SELECT session_id FROM tool_calls WHERE id = ?)
  AND tc.started_at < (SELECT started_at FROM tool_calls WHERE id = ?)
ORDER BY tc.started_at;
```

**Parameters:**
1. `toolCallId` -- the ID of the mutating tool call

(Both `?` placeholders take the same `toolCallId` value.)

```typescript
const reads = gad.query(`
  SELECT tcr.file_path, tcr.content_hash, tcr.start_line, tcr.end_line,
         tcr.read_type, tc.tool_name, tc.started_at
  FROM tool_call_reads tcr
  JOIN tool_calls tc ON tcr.tool_call_id = tc.id
  WHERE tc.session_id = (SELECT session_id FROM tool_calls WHERE id = ?)
    AND tc.started_at < (SELECT started_at FROM tool_calls WHERE id = ?)
  ORDER BY tc.started_at
`, [toolCallId, toolCallId]);
```

Or use the typed helper:

```typescript
import { getAssumptionsForChange } from 'gad';
const assumptions = getAssumptionsForChange(gad.db, toolCallId);
```

---

## 2. Show me all versions of function X

Find every recorded version of a named code structure across file history. Uses tree-sitter parsed structures joined to file versions.

```sql
SELECT ps.node_name, ps.node_type, ps.content_hash, ps.content_size,
       ps.start_row, ps.end_row,
       fv.path, fv.recorded_at, fv.git_branch
FROM parsed_structures ps
JOIN file_versions fv ON ps.file_content_hash = fv.content_hash
  AND ps.file_path = fv.path
WHERE ps.node_name = ?
  AND ps.node_type = ?
ORDER BY fv.recorded_at;
```

**Parameters:**
1. `name` -- the function/class name (e.g., `'getToken'`)
2. `nodeType` -- tree-sitter node type (e.g., `'function_declaration'`)

```typescript
const versions = gad.query(`
  SELECT ps.node_name, ps.node_type, ps.content_hash, ps.content_size,
         ps.start_row, ps.end_row,
         fv.path, fv.recorded_at, fv.git_branch
  FROM parsed_structures ps
  JOIN file_versions fv ON ps.file_content_hash = fv.content_hash
    AND ps.file_path = fv.path
  WHERE ps.node_name = ?
    AND ps.node_type = ?
  ORDER BY fv.recorded_at
`, ['getToken', 'function_declaration']);
```

Or use the typed helper:

```typescript
import { getFunctionHistory } from 'gad';
const history = getFunctionHistory(gad.db, 'getToken', {
  nodeType: 'function_declaration',
});
```

---

## 3. Was this code moved or renamed?

Find parsed structures with the same content hash appearing in different file paths or under different names. A self-join on `content_hash` surfaces moves and copies.

```sql
SELECT a.file_path AS old_path, a.node_name AS old_name,
       a.start_row AS old_start, a.end_row AS old_end,
       b.file_path AS new_path, b.node_name AS new_name,
       b.start_row AS new_start, b.end_row AS new_end,
       a.content_hash, a.content_size
FROM parsed_structures a
JOIN parsed_structures b ON a.content_hash = b.content_hash
WHERE (a.file_path != b.file_path OR a.node_name != b.node_name)
  AND a.file_content_hash != b.file_content_hash
  AND a.content_size >= ?;
```

**Parameters:**
1. `minContentSize` -- minimum byte size to filter out trivial matches (e.g., `50`)

```typescript
const moves = gad.query(`
  SELECT a.file_path AS old_path, a.node_name AS old_name,
         b.file_path AS new_path, b.node_name AS new_name,
         a.content_hash, a.content_size
  FROM parsed_structures a
  JOIN parsed_structures b ON a.content_hash = b.content_hash
  WHERE (a.file_path != b.file_path OR a.node_name != b.node_name)
    AND a.file_content_hash != b.file_content_hash
    AND a.content_size >= ?
`, [50]);
```

Or use the typed helper:

```typescript
import { detectMoves } from 'gad';
const moves = detectMoves(gad.db, { minContentSize: 50 });
```

---

## 4. What goals/constraints relate to this file?

Find active (non-superseded) semantic chunks of a given type that are related to any content version of a file.

```sql
SELECT sc.content_hash, sc.content, sc.chunk_type, sc.first_seen_at
FROM semantic_chunks sc
JOIN semantic_relations sr ON sc.content_hash = sr.chunk_hash
LEFT JOIN semantic_supersedence ss ON sc.content_hash = ss.old_hash
WHERE sr.target_type = 'blob'
  AND sr.target_hash IN (SELECT content_hash FROM file_versions WHERE path = ?)
  AND ss.old_hash IS NULL
  AND sc.chunk_type = ?;
```

**Parameters:**
1. `filePath` -- relative file path (e.g., `'src/auth.ts'`)
2. `chunkType` -- chunk type to filter (e.g., `'goal'`, `'constraint'`, `'fact'`)

```typescript
const goals = gad.query(`
  SELECT sc.content_hash, sc.content, sc.chunk_type, sc.first_seen_at
  FROM semantic_chunks sc
  JOIN semantic_relations sr ON sc.content_hash = sr.chunk_hash
  LEFT JOIN semantic_supersedence ss ON sc.content_hash = ss.old_hash
  WHERE sr.target_type = 'blob'
    AND sr.target_hash IN (SELECT content_hash FROM file_versions WHERE path = ?)
    AND ss.old_hash IS NULL
    AND sc.chunk_type = ?
`, ['src/auth.ts', 'goal']);
```

Or use the typed helper:

```typescript
import { getRelatedChunks } from 'gad';
const goals = getRelatedChunks(gad.db, 'src/auth.ts', {
  chunkTypes: ['goal'],
});
```

---

## 5. Find potential contradictions

Find pairs of active semantic chunks that share relation targets, ranked by overlap count. Pairs with more shared targets are more likely to actually conflict.

```sql
SELECT a.content_hash AS hash_a, a.content AS content_a, a.chunk_type AS type_a,
       b.content_hash AS hash_b, b.content AS content_b, b.chunk_type AS type_b,
       COUNT(*) AS overlap_count,
       GROUP_CONCAT(sr_a.target_type || ':' || sr_a.target_hash) AS shared_targets
FROM semantic_chunks a
JOIN semantic_relations sr_a ON a.content_hash = sr_a.chunk_hash
JOIN semantic_relations sr_b ON sr_a.target_type = sr_b.target_type
                            AND sr_a.target_hash = sr_b.target_hash
JOIN semantic_chunks b ON sr_b.chunk_hash = b.content_hash
LEFT JOIN semantic_supersedence ss_a ON a.content_hash = ss_a.old_hash
LEFT JOIN semantic_supersedence ss_b ON b.content_hash = ss_b.old_hash
WHERE a.content_hash < b.content_hash
  AND ss_a.old_hash IS NULL
  AND ss_b.old_hash IS NULL
GROUP BY a.content_hash, b.content_hash
HAVING overlap_count >= ?
ORDER BY overlap_count DESC;
```

**Parameters:**
1. `minOverlap` -- minimum number of shared targets to report (e.g., `1`)

```typescript
const contradictions = gad.query(`
  SELECT a.content_hash AS hash_a, a.content AS content_a,
         b.content_hash AS hash_b, b.content AS content_b,
         COUNT(*) AS overlap_count
  FROM semantic_chunks a
  JOIN semantic_relations sr_a ON a.content_hash = sr_a.chunk_hash
  JOIN semantic_relations sr_b ON sr_a.target_type = sr_b.target_type
                              AND sr_a.target_hash = sr_b.target_hash
  JOIN semantic_chunks b ON sr_b.chunk_hash = b.content_hash
  LEFT JOIN semantic_supersedence ss_a ON a.content_hash = ss_a.old_hash
  LEFT JOIN semantic_supersedence ss_b ON b.content_hash = ss_b.old_hash
  WHERE a.content_hash < b.content_hash
    AND ss_a.old_hash IS NULL
    AND ss_b.old_hash IS NULL
  GROUP BY a.content_hash, b.content_hash
  HAVING overlap_count >= ?
  ORDER BY overlap_count DESC
`, [1]);
```

Or use the typed helper:

```typescript
import { findPotentialContradictions } from 'gad';
const contradictions = findPotentialContradictions(gad.db, { minOverlap: 2 });
```

---

## 6. What changed between two file versions?

Retrieve the content of two blob hashes and compare. For programmatic diff, use `gad.diffVersions()`. For raw access:

```sql
-- Get metadata for both versions
SELECT fv.id, fv.path, fv.content_hash, fv.recorded_at, fv.session_id,
       b.size
FROM file_versions fv
JOIN blobs b ON fv.content_hash = b.hash
WHERE fv.path = ?
ORDER BY fv.recorded_at;
```

**Parameters:**
1. `filePath` -- relative file path (e.g., `'src/main.ts'`)

```typescript
// Get version metadata
const versions = gad.query(`
  SELECT fv.id, fv.path, fv.content_hash, fv.recorded_at, b.size
  FROM file_versions fv
  JOIN blobs b ON fv.content_hash = b.hash
  WHERE fv.path = ?
  ORDER BY fv.recorded_at
`, ['src/main.ts']);

// Diff two versions using the library method
const diff = gad.diffVersions(versions[0].content_hash, versions[1].content_hash);
```

For edit-type mutations, the exact substitution is the primary diff mechanism:

```sql
SELECT old_string, new_string, mutation_type
FROM tool_call_mutations
WHERE file_path = ?
  AND before_hash = ?
  AND after_hash = ?;
```

**Parameters:**
1. `filePath` -- relative file path
2. `beforeHash` -- content hash before the change
3. `afterHash` -- content hash after the change

---

## 7. What plans were active during this session?

Find non-superseded plans associated with a session.

```sql
SELECT p.id, p.title, p.source_path, p.content, p.created_at, p.content_hash
FROM plans p
WHERE p.session_id = ?
  AND p.superseded_by IS NULL
ORDER BY p.created_at;
```

**Parameters:**
1. `sessionId` -- the session ID

```typescript
const activePlans = gad.query(`
  SELECT p.id, p.title, p.source_path, p.content, p.created_at
  FROM plans p
  WHERE p.session_id = ?
    AND p.superseded_by IS NULL
  ORDER BY p.created_at
`, [sessionId]);
```

To get the full plan chain (all versions including superseded):

```sql
SELECT p.id, p.title, p.content_hash, p.created_at, p.superseded_by
FROM plans p
WHERE p.source_path = ?
ORDER BY p.created_at;
```

**Parameters:**
1. `sourcePath` -- the plan file path (e.g., `'~/.claude/plans/auth-refactor.md'`)

---

## 8. What structures were in scope for a read?

Given a tool call read with a source file blob hash and line range, find the parsed structures that overlap that range.

```sql
SELECT ps.node_type, ps.node_name, ps.content_hash,
       ps.start_row, ps.end_row, ps.depth
FROM parsed_structures ps
WHERE ps.file_content_hash = ?
  AND ps.start_row <= ?
  AND ps.end_row >= ?
ORDER BY ps.depth, ps.start_row;
```

**Parameters:**
1. `sourceBlobHash` -- the `source_blob_hash` from the tool call read (full file content hash)
2. `endLine` -- the end line of the read range
3. `startLine` -- the start line of the read range

```typescript
// Get the read's line range and source blob
const reads = gad.query(`
  SELECT source_blob_hash, start_line, end_line
  FROM tool_call_reads
  WHERE tool_call_id = ? AND file_path = ?
`, [toolCallId, 'src/auth.ts']);

// Find overlapping structures
const structures = gad.query(`
  SELECT ps.node_type, ps.node_name, ps.content_hash,
         ps.start_row, ps.end_row, ps.depth
  FROM parsed_structures ps
  WHERE ps.file_content_hash = ?
    AND ps.start_row <= ?
    AND ps.end_row >= ?
  ORDER BY ps.depth, ps.start_row
`, [reads[0].source_blob_hash, reads[0].end_line, reads[0].start_line]);
```

Or use the library method:

```typescript
const structures = gad.getStructuresInRange(sourceBlobHash, startLine, endLine);
```

---

## 9. Show the full dependency graph

Walk the semantic graph starting from a chunk, following its relations to other chunks recursively. Uses a recursive CTE.

```sql
WITH RECURSIVE graph AS (
  -- Base case: start chunk and its direct relations
  SELECT sr.chunk_hash, sr.target_type, sr.target_hash, 1 AS depth
  FROM semantic_relations sr
  WHERE sr.chunk_hash = ?

  UNION ALL

  -- Recursive step: follow relations from chunks that are targets
  SELECT sr2.chunk_hash, sr2.target_type, sr2.target_hash, g.depth + 1
  FROM graph g
  JOIN semantic_relations sr2 ON sr2.chunk_hash = g.target_hash
  WHERE g.target_type = 'semantic_chunk'
    AND g.depth < ?
)
SELECT DISTINCT g.chunk_hash, g.target_type, g.target_hash, g.depth,
       sc.content, sc.chunk_type
FROM graph g
LEFT JOIN semantic_chunks sc ON g.chunk_hash = sc.content_hash
ORDER BY g.depth, g.chunk_hash;
```

**Parameters:**
1. `startChunkHash` -- content hash of the starting semantic chunk
2. `maxDepth` -- maximum recursion depth (e.g., `5`)

```typescript
const graph = gad.query(`
  WITH RECURSIVE graph AS (
    SELECT sr.chunk_hash, sr.target_type, sr.target_hash, 1 AS depth
    FROM semantic_relations sr
    WHERE sr.chunk_hash = ?
    UNION ALL
    SELECT sr2.chunk_hash, sr2.target_type, sr2.target_hash, g.depth + 1
    FROM graph g
    JOIN semantic_relations sr2 ON sr2.chunk_hash = g.target_hash
    WHERE g.target_type = 'semantic_chunk'
      AND g.depth < ?
  )
  SELECT DISTINCT g.chunk_hash, g.target_type, g.target_hash, g.depth,
         sc.content, sc.chunk_type
  FROM graph g
  LEFT JOIN semantic_chunks sc ON g.chunk_hash = sc.content_hash
  ORDER BY g.depth, g.chunk_hash
`, [startHash, 5]);
```

Or use the library method which returns a typed `DependencyGraph`:

```typescript
const graph = gad.walkDependencies(startHash, { maxDepth: 5 });
// graph.nodes: Map<string, SemanticChunk | Plan | FileVersion | ParsedStructure>
// graph.edges: Array<{ from: string; to: string; relationType: string }>
```

---

## 10. What sessions touched this file?

Find all sessions that have file versions recorded for a given path.

```sql
SELECT DISTINCT s.id, s.source, s.started_at, s.ended_at,
       s.git_branch, s.project_path,
       COUNT(fv.id) AS version_count,
       MIN(fv.recorded_at) AS first_change,
       MAX(fv.recorded_at) AS last_change
FROM sessions s
JOIN file_versions fv ON s.id = fv.session_id
WHERE fv.path = ?
GROUP BY s.id
ORDER BY s.started_at;
```

**Parameters:**
1. `filePath` -- relative file path (e.g., `'src/auth.ts'`)

```typescript
const sessions = gad.query(`
  SELECT DISTINCT s.id, s.source, s.started_at, s.ended_at,
         s.git_branch,
         COUNT(fv.id) AS version_count,
         MIN(fv.recorded_at) AS first_change,
         MAX(fv.recorded_at) AS last_change
  FROM sessions s
  JOIN file_versions fv ON s.id = fv.session_id
  WHERE fv.path = ?
  GROUP BY s.id
  ORDER BY s.started_at
`, ['src/auth.ts']);
```
