---
description: Review a plan against gad tracking data before implementing
argument-hint: <file1.ts file2.ts ... | "plan description">
allowed-tools: [Bash, Read, Glob, Grep]
model: sonnet
---

# gad Plan Review

Review planned changes against gad tracking data before implementation.

Target files or plan: $ARGUMENTS

## Procedure

Follow these steps in order. Run each query, read the results, then proceed.
The goal is to build a **constraint map** — everything you need to know before
making changes.

### 1. Identify the change surface

Determine which files will be modified. If the user provided file paths, use
those. If they provided a plan description, identify the likely files from
the codebase.

For each target file, check its change history:

```bash
sqlite3 -header -column .gad/gad.db "
SELECT tcm.file_path, COUNT(*) AS change_count,
       MAX(tc.started_at) AS last_changed,
       tc.session_id AS last_session
FROM tool_call_mutations tcm
JOIN tool_calls tc ON tcm.tool_call_id = tc.id
WHERE tcm.file_path IN ('FILE1', 'FILE2')
GROUP BY tcm.file_path
ORDER BY last_changed DESC;"
```

Files with high change counts or very recent changes deserve careful review.

### 2. Gather constraints

For each target file, find ALL active constraints:

```bash
sqlite3 -header -column .gad/gad.db "
SELECT sc.chunk_type, sc.content, sc.content_hash
FROM semantic_chunks sc
JOIN semantic_relations sr ON sc.content_hash = sr.chunk_hash
WHERE sc.chunk_type = 'constraint'
  AND sc.content_hash NOT IN (SELECT old_hash FROM semantic_supersedence)
  AND sr.target_hash IN (
    SELECT content_hash FROM file_versions WHERE path IN ('FILE1', 'FILE2')
  )
ORDER BY sc.first_seen_at;"
```

**Every constraint must be satisfied by the planned change.** If the plan
would violate a constraint, flag it.

### 3. Gather goals and decisions

```bash
sqlite3 -header -column .gad/gad.db "
SELECT sc.chunk_type, sc.content
FROM semantic_chunks sc
JOIN semantic_relations sr ON sc.content_hash = sr.chunk_hash
WHERE sc.chunk_type IN ('goal', 'decision', 'risk')
  AND sc.content_hash NOT IN (SELECT old_hash FROM semantic_supersedence)
  AND sr.target_hash IN (
    SELECT content_hash FROM file_versions WHERE path IN ('FILE1', 'FILE2')
  )
ORDER BY sc.chunk_type, sc.first_seen_at;"
```

Goals tell you *why* the code exists. Decisions explain *why it was done this
way*. Risks flag known fragile areas. Factor all of these into the plan.

### 4. Understand assumptions of the current code

For each target file, check what the last agent relied on:

```bash
sqlite3 -header -column .gad/gad.db "
SELECT tcr.file_path AS file_read, tcr.read_type,
       tcr.start_line, tcr.end_line, tc.tool_name
FROM tool_call_reads tcr
JOIN tool_calls tc ON tcr.tool_call_id = tc.id
WHERE tc.session_id = 'LAST_SESSION_FOR_FILE'
  AND tc.id < (
    SELECT MIN(tc2.id) FROM tool_calls tc2
    JOIN tool_call_mutations tcm ON tc2.id = tcm.tool_call_id
    WHERE tcm.file_path = 'TARGET_FILE'
      AND tc2.session_id = 'LAST_SESSION_FOR_FILE'
  )
ORDER BY tc.id;"
```

These reads are the *assumptions* the current code was built on. If the plan
would invalidate any of those assumptions, the existing code may need
re-examination.

### 5. Find cross-file dependencies

```bash
sqlite3 -header -column .gad/gad.db "
SELECT DISTINCT fv.path AS coupled_file, sc.chunk_type, sc.content
FROM semantic_relations sr1
JOIN semantic_relations sr2 ON sr1.chunk_hash = sr2.chunk_hash
  AND sr1.target_hash != sr2.target_hash
JOIN semantic_chunks sc ON sr1.chunk_hash = sc.content_hash
JOIN file_versions fv ON sr2.target_hash = fv.content_hash
WHERE sr1.target_hash IN (
    SELECT content_hash FROM file_versions WHERE path IN ('FILE1', 'FILE2')
  )
  AND sr2.target_type = 'blob'
  AND fv.path NOT IN ('FILE1', 'FILE2')
  AND sc.content_hash NOT IN (SELECT old_hash FROM semantic_supersedence)
ORDER BY coupled_file;"
```

These files share semantic chunks with your targets. The plan may need to
account for them — changes to one may require changes to the other.

### 6. Check active plans

```bash
sqlite3 -header -column .gad/gad.db "
SELECT p.id, p.title, SUBSTR(p.content, 1, 300) AS preview, p.created_at
FROM plans p
WHERE p.superseded_by IS NULL
ORDER BY p.created_at DESC
LIMIT 5;"
```

If an existing plan covers the same area, the new plan should either extend
it or explicitly supersede it.

### 7. Produce the constraint map

Summarize your findings as a structured plan review:

- **Target files**: list with change history summary
- **Active constraints**: every constraint that applies, whether the plan
  respects each one
- **Relevant goals/decisions**: context for why the code is the way it is
- **Assumption risks**: anything the current code assumes that the plan
  might invalidate
- **Coupled files**: files that may need corresponding changes
- **Active plans**: existing plans in the same area
- **Recommendation**: proceed as-is, modify the plan, or investigate further
