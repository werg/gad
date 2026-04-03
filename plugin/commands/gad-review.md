---
description: Review a group of changes using gad tracking data
argument-hint: [session-id | "latest" | file1.ts file2.ts ...]
allowed-tools: [Bash, Read, Glob, Grep]
model: sonnet
---

# gad Code Review

Review changes tracked by gad. Target: $ARGUMENTS

If no arguments provided, review the most recent session. If "latest", same.
If a session ID, review that session. If file paths, review recent changes to
those files.

## Procedure

Follow these steps in order. Run each query, read the results, then proceed
to the next step. Skip steps that don't apply.

### 1. Identify the changes

If reviewing a session:
```bash
sqlite3 -header -column .gad/gad.db "
SELECT tcm.file_path, tcm.mutation_type, tcm.old_string, tcm.new_string,
       tc.id AS tool_call_id, tc.tool_name, tc.started_at
FROM tool_call_mutations tcm
JOIN tool_calls tc ON tcm.tool_call_id = tc.id
WHERE tc.session_id = COALESCE(
  NULLIF('$ARGUMENTS', ''),
  NULLIF('$ARGUMENTS', 'latest'),
  (SELECT id FROM sessions ORDER BY started_at DESC LIMIT 1)
)
ORDER BY tc.id;"
```

If reviewing files:
```bash
sqlite3 -header -column .gad/gad.db "
SELECT tcm.file_path, tcm.mutation_type, tcm.old_string, tcm.new_string,
       tc.session_id, tc.tool_name, tc.started_at
FROM tool_call_mutations tcm
JOIN tool_calls tc ON tcm.tool_call_id = tc.id
WHERE tcm.file_path IN ($ARGUMENTS)
ORDER BY tc.started_at DESC
LIMIT 20;"
```

Note the `session_id` and `tool_call_id` values — you'll use them below.

### 2. Verify reads preceded writes

For the session containing these changes, check that the agent read context
before editing:

```bash
sqlite3 -header -column .gad/gad.db "
SELECT tc_m.id AS mutation_tc, tcm.file_path,
       (SELECT COUNT(*) FROM tool_call_reads tcr
        JOIN tool_calls tc_r ON tcr.tool_call_id = tc_r.id
        WHERE tc_r.session_id = tc_m.session_id AND tc_r.id < tc_m.id) AS reads_before,
       (SELECT GROUP_CONCAT(DISTINCT tcr.file_path)
        FROM tool_call_reads tcr
        JOIN tool_calls tc_r ON tcr.tool_call_id = tc_r.id
        WHERE tc_r.session_id = tc_m.session_id AND tc_r.id < tc_m.id) AS files_read
FROM tool_calls tc_m
JOIN tool_call_mutations tcm ON tc_m.id = tcm.tool_call_id
WHERE tc_m.session_id = 'SESSION_ID'
ORDER BY tc_m.id;"
```

Flag any mutations where `reads_before = 0` — these are blind edits.

### 3. Check constraint compliance

For each mutated file, find active constraints:

```bash
sqlite3 -header -column .gad/gad.db "
SELECT sc.chunk_type, sc.content
FROM semantic_chunks sc
JOIN semantic_relations sr ON sc.content_hash = sr.chunk_hash
WHERE sc.chunk_type = 'constraint'
  AND sc.content_hash NOT IN (SELECT old_hash FROM semantic_supersedence)
  AND sr.target_hash IN (
    SELECT content_hash FROM file_versions WHERE path = 'MUTATED_FILE'
  );"
```

Read the actual file to verify each constraint is respected.

### 4. Check goal alignment

```bash
sqlite3 -header -column .gad/gad.db "
SELECT sc.chunk_type, sc.content
FROM semantic_chunks sc
JOIN semantic_relations sr ON sc.content_hash = sr.chunk_hash
WHERE sc.chunk_type IN ('goal', 'decision')
  AND sc.content_hash NOT IN (SELECT old_hash FROM semantic_supersedence)
  AND sr.target_hash IN (
    SELECT content_hash FROM file_versions
    WHERE path IN (SELECT DISTINCT file_path FROM tool_call_mutations tcm
                   JOIN tool_calls tc ON tcm.tool_call_id = tc.id
                   WHERE tc.session_id = 'SESSION_ID')
  );"
```

### 5. Check completeness — were coupled files updated?

```bash
sqlite3 -header -column .gad/gad.db "
SELECT DISTINCT fv.path AS coupled_file
FROM semantic_relations sr1
JOIN semantic_relations sr2 ON sr1.chunk_hash = sr2.chunk_hash
  AND sr1.target_hash != sr2.target_hash
JOIN file_versions fv ON sr2.target_hash = fv.content_hash
WHERE sr1.target_hash IN (
    SELECT content_hash FROM file_versions
    WHERE path IN (SELECT DISTINCT tcm.file_path
                   FROM tool_call_mutations tcm
                   JOIN tool_calls tc ON tcm.tool_call_id = tc.id
                   WHERE tc.session_id = 'SESSION_ID')
  )
  AND sr2.target_type = 'blob'
  AND fv.path NOT IN (SELECT DISTINCT tcm.file_path
                      FROM tool_call_mutations tcm
                      JOIN tool_calls tc ON tcm.tool_call_id = tc.id
                      WHERE tc.session_id = 'SESSION_ID');"
```

Files listed here are semantically coupled but weren't modified — check if
they need corresponding updates.

### 6. Summarize findings

Report:
- **Changes**: list of files modified and what was changed
- **Read coverage**: whether reads preceded all writes, flag any blind edits
- **Constraint compliance**: any violations found
- **Goal alignment**: whether changes serve stated goals
- **Completeness**: coupled files that may need updates
- **Overall assessment**: safe to proceed, needs attention, or has problems
