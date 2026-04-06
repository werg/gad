## gad -- File Modification Tracking

This project uses gad to track all agentic file modifications in `.gad/gad.db` (SQLite).
All tool calls, reads, mutations, sessions, and semantic context are recorded automatically.

### When planning changes

Before implementing non-trivial changes, check gad for constraints and context.
At minimum, run this for each file you intend to modify:

```bash
# Active constraints on this file (MUST be respected)
sqlite3 -header -column .gad/gad.db "
SELECT sc.chunk_type, sc.content
FROM semantic_chunks sc
JOIN semantic_relations sr ON sc.content_hash = sr.chunk_hash
WHERE sc.chunk_type = 'constraint'
  AND sc.content_hash NOT IN (SELECT old_hash FROM semantic_supersedence)
  AND sr.target_hash IN (SELECT content_hash FROM file_versions WHERE path = 'PATH');"
```

If any constraints exist, verify your planned changes respect them.

For comprehensive planning, use `/plan-review file1.ts file2.ts` (if the
gad plugin is installed) or follow the iterative expansion method: check
mutation history → check reads/assumptions → check semantic chunks → check
coupled files.

### When reviewing changes

After a group of changes, verify they are correct and complete:

```bash
# What was changed in the most recent session?
sqlite3 -header -column .gad/gad.db "
SELECT tcm.file_path, tcm.mutation_type, tc.tool_name, tc.started_at
FROM tool_call_mutations tcm
JOIN tool_calls tc ON tcm.tool_call_id = tc.id
WHERE tc.session_id = (SELECT id FROM sessions ORDER BY started_at DESC LIMIT 1)
ORDER BY tc.id;"

# Were there blind edits (mutations with no prior reads)?
sqlite3 -header -column .gad/gad.db "
SELECT tc.id, tcm.file_path, tcm.mutation_type,
  (SELECT COUNT(*) FROM tool_call_reads tcr
   JOIN tool_calls tr ON tcr.tool_call_id = tr.id
   WHERE tr.session_id = tc.session_id AND tr.id < tc.id) AS reads_before
FROM tool_calls tc
JOIN tool_call_mutations tcm ON tc.id = tcm.tool_call_id
WHERE tc.session_id = (SELECT id FROM sessions ORDER BY started_at DESC LIMIT 1);"
```

For comprehensive review, use `/gad-review` (if the gad plugin is installed).

### Quick reference

```bash
# Tracked files
sqlite3 .gad/gad.db "SELECT path, current_hash FROM tracked_files ORDER BY path;"

# Recent sessions
sqlite3 .gad/gad.db "SELECT id, source, started_at FROM sessions ORDER BY started_at DESC LIMIT 5;"

# Mutations to a file
sqlite3 -header -column .gad/gad.db "
SELECT tcm.mutation_type, tcm.old_string, tcm.new_string, tc.started_at
FROM tool_call_mutations tcm
JOIN tool_calls tc ON tcm.tool_call_id = tc.id
WHERE tcm.file_path = 'PATH' ORDER BY tc.started_at DESC LIMIT 5;"

# Active semantic chunks (goals, constraints, facts, decisions)
sqlite3 .gad/gad.db "SELECT chunk_type, content FROM semantic_chunks
WHERE content_hash NOT IN (SELECT old_hash FROM semantic_supersedence)
ORDER BY chunk_type;"

# File version history
sqlite3 .gad/gad.db "SELECT content_hash, git_commit, recorded_at
FROM file_versions WHERE path = 'PATH' ORDER BY recorded_at DESC LIMIT 10;"
```

### Plugin

Install the gad plugin (`/plugin marketplace add <gad-dir>` then `/plugin install gad`) for:
- `/gad-review [session|files]` -- review changes against constraints and goals
- `/plan-review [files|description]` -- build a constraint map before implementing
- `/gad-status` -- tracking summary
- `/gad-history <file>` -- version history
- `/gad-context <file>` -- what was read before changes
