## gad -- File Modification Tracking

This project uses gad to track all agentic file modifications in `.gad/gad.db`
(SQLite). All sessions, conversation turns, tool calls, reads, and mutations
are recorded automatically. The tracked graph lets you trace any artifact
back toward the user statements that justify it.

### Mental model

User turns (`conversation_turns` rows where `role = 'user'`) are the only
literal ground truth in this project. Everything else — code, plans,
extracted summaries, agent claims — is a derivation. When you are about to
change something, or reviewing something that just changed, your job is to
walk the tracked graph in pursuit of one question:

> Does this trace back to a statement the user actually made, and does
> anything in scope contradict any user statement?

This is a search, not a checklist. The schema gives you expansion operators
(SQL hops); your semantic understanding is the heuristic. There is no
"constraint" type to consult and no rules to enforce — judgments are made
at traversal time, in your head, not stored in any table.

### Before non-trivial changes, before review

Use the **gad-review** skill (or the `/gad-review` and `/plan-review`
slash commands if the gad plugin is installed). Both surface the same
walk; the only difference is whether mutations already exist on your
frontier.

If you have to start from scratch without the skill, the minimum useful
hops are:

```bash
# From a file you're about to touch: most recent mutations and the turns behind them
sqlite3 -header -column .gad/gad.db "
SELECT tcm.mutation_type, tc.id AS tool_call_id, tc.turn_id,
       tc.session_id, tc.started_at,
       SUBSTR(tcm.old_string, 1, 200) AS old_preview,
       SUBSTR(tcm.new_string, 1, 200) AS new_preview
FROM tool_call_mutations tcm
JOIN tool_calls tc ON tcm.tool_call_id = tc.id
WHERE tcm.file_path = 'PATH'
ORDER BY tc.started_at DESC LIMIT 20;"

# From a tool call: the turn that produced it (your proximate context)
sqlite3 -header -column .gad/gad.db "
SELECT ct.id, ct.turn_index, ct.role, ct.content
FROM conversation_turns ct
WHERE ct.id = (SELECT turn_id FROM tool_calls WHERE id = TOOL_CALL_ID);"

# From a turn: the prior turns you walk back through to find user statements
sqlite3 -header -column .gad/gad.db "
SELECT id, turn_index, role, SUBSTR(content, 1, 400) AS preview
FROM conversation_turns
WHERE session_id = 'SESSION_ID' AND turn_index < TURN_INDEX
ORDER BY turn_index DESC LIMIT 20;"
```

The chain should bottom out in a `role = 'user'` turn that *concretely*
asks for what the mutation does. If the closest user turn is vague ("fix
the bug", "go ahead"), the agent filled in the rest — note it. If a prior
user turn conflicts with the change, that is a contradiction and the
highest-priority finding.

### Quick reference

```bash
# Tracked files
sqlite3 .gad/gad.db "SELECT path, current_hash FROM tracked_files ORDER BY path;"

# Recent sessions
sqlite3 .gad/gad.db "SELECT id, source, started_at FROM sessions ORDER BY started_at DESC LIMIT 5;"

# Mutations to a file (with the producing turn ids)
sqlite3 -header -column .gad/gad.db "
SELECT tcm.mutation_type, tc.turn_id, tc.session_id, tc.started_at
FROM tool_call_mutations tcm
JOIN tool_calls tc ON tcm.tool_call_id = tc.id
WHERE tcm.file_path = 'PATH'
ORDER BY tc.started_at DESC LIMIT 10;"

# All turns from a session
sqlite3 -header -column .gad/gad.db "
SELECT id, turn_index, role, SUBSTR(content, 1, 300) AS preview
FROM conversation_turns
WHERE session_id = 'SESSION_ID'
ORDER BY turn_index;"

# File version history
sqlite3 .gad/gad.db "
SELECT content_hash, git_commit, recorded_at
FROM file_versions WHERE path = 'PATH'
ORDER BY recorded_at DESC LIMIT 10;"

# Topical chunks attached to a file (signposts only — follow back to turns
# via semantic_chunk_mentions; do not treat chunks as authoritative)
sqlite3 .gad/gad.db "
SELECT DISTINCT sc.content_hash, sc.content
FROM semantic_chunks sc
JOIN semantic_relations sr ON sc.content_hash = sr.chunk_hash
WHERE sr.target_type = 'blob'
  AND sr.target_hash IN (SELECT content_hash FROM file_versions WHERE path = 'PATH');"
```

### Plugin

Install the gad plugin (`/plugin marketplace add <gad-dir>` then
`/plugin install gad`) for:

- `/gad-review [session|files|description]` -- agenda search over the
  tracked graph; trace artifacts back to user statements
- `/plan-review [files|description]` -- same walk, before mutations exist
- `/gad-status` -- tracking summary
- `/gad-history <file>` -- version history
- `/gad-context <file>` -- what was read before changes
