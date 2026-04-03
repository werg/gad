---
name: gad-review
description: >-
  Use this skill when reviewing code, reviewing a plan, understanding why
  something changed, preparing to modify code that was previously changed,
  investigating a bug's history, or assessing the impact of a proposed change.
  Guides iterative context expansion through the gad tracking database using
  successive SQL queries, each informed by the results of the previous one.
version: 1.0.0
---

# gad Review — Iterative Context Expansion

When reviewing code or plans, don't try to load all context at once. Instead,
start with a focused entry query, read the results, then make a *semantic
decision* about which thread to pull on next. Each query narrows or widens
your aperture based on what you find.

All queries use: `sqlite3 -header -column .gad/gad.db "..."`

---

## The method

**1. Enter** — Pick an entry point based on the question.
**2. Scan** — Read the results. Note IDs, hashes, session IDs, timestamps.
**3. Decide** — What's surprising, missing, or needs explanation? Pick one thread.
**4. Expand** — Run the follow-up query for that thread.
**5. Repeat** — Until you have enough context to answer the question or act.

Stop when you can explain the *why* behind the change, not just the *what*.

---

## Entry points

Choose one based on what you're investigating.

### A. Starting from a file you're about to modify

First: what has happened to this file?

```sql
SELECT tcm.mutation_type, tcm.old_string, tcm.new_string,
       tc.tool_name, tc.session_id, tc.started_at
FROM tool_call_mutations tcm
JOIN tool_calls tc ON tcm.tool_call_id = tc.id
WHERE tcm.file_path = 'PATH'
ORDER BY tc.started_at DESC
LIMIT 10;
```

This gives you the *recent mutation history*. From here you can:
- See a surprising mutation → **expand to "what was read first"** (Move 1)
- See a session ID → **expand to "what else happened in that session"** (Move 2)
- See nothing → the file has no tracked changes; proceed normally

### B. Starting from a session you want to understand

What did this session do?

```sql
SELECT tc.id, tc.tool_name, tc.is_mutation, tc.started_at,
       tcm.file_path AS mutated_file,
       tcr.file_path AS read_file
FROM tool_calls tc
LEFT JOIN tool_call_mutations tcm ON tc.id = tcm.tool_call_id
LEFT JOIN tool_call_reads tcr ON tc.id = tcr.tool_call_id
WHERE tc.session_id = 'SESSION_ID'
ORDER BY tc.id;
```

This gives you the *tool call timeline*. From here you can:
- See reads followed by mutations → **expand to "assumptions behind this change"** (Move 1)
- See many files touched → **expand to "what plan was active"** (Move 3)
- See conversation context needed → **expand to "what was discussed"** (Move 4)

### C. Starting from a function or symbol name

Where does this function exist, and has it moved?

```sql
SELECT ps.file_path, ps.node_type, ps.start_row, ps.end_row,
       ps.content_hash, ps.file_content_hash
FROM parsed_structures ps
WHERE ps.node_name = 'FUNCTION_NAME'
ORDER BY ps.file_path;
```

If you see the same `content_hash` in different `file_path` values, it was moved.
From here:
- See multiple locations → **expand to "was this a move"** (Move 5)
- See one location → **expand to "what semantic chunks relate"** (Move 6)

### D. Starting from a semantic question

What does gad know about goals, constraints, or decisions?

```sql
SELECT sc.chunk_type, sc.content,
       (SELECT COUNT(*) FROM semantic_relations sr WHERE sr.chunk_hash = sc.content_hash) AS relation_count
FROM semantic_chunks sc
WHERE sc.content_hash NOT IN (SELECT old_hash FROM semantic_supersedence)
ORDER BY sc.first_seen_at DESC
LIMIT 20;
```

From here:
- See a relevant chunk → **expand to "what does this relate to"** (Move 6)
- See contradictory chunks → **expand to "supersedence history"** (Move 7)

---

## Expansion moves

Each move takes an ID or hash from a previous query result.

### Move 1 — "What information went into this change?"

Given a mutation's `tool_call_id` or the session + file, find all reads that
preceded it in the same session. This is the core *assumptions* query.

```sql
SELECT tcr.file_path, tcr.read_type, tcr.start_line, tcr.end_line,
       tcr.content_hash, tc.tool_name
FROM tool_call_reads tcr
JOIN tool_calls tc ON tcr.tool_call_id = tc.id
WHERE tc.session_id = 'SESSION_ID'
  AND tc.id < MUTATION_TOOL_CALL_ID
ORDER BY tc.id;
```

**What to look for:** Which files were consulted? Were they the right files?
Was the read range sufficient? Missing reads suggest the agent acted on
incomplete information.

**Next moves:**
- A read covers an interesting file → **Move 8** (get the actual content)
- Want to know what structures were in the read range → **Move 9**

### Move 2 — "What else happened in this session?"

Given a `session_id`, get the full timeline of events.

```sql
SELECT 'tool' AS type, tc.id, tc.tool_name, tc.is_mutation, tc.started_at,
       NULL AS role, NULL AS content_preview
FROM tool_calls tc WHERE tc.session_id = 'SESSION_ID'
UNION ALL
SELECT 'turn', ct.id, NULL, NULL, ct.timestamp,
       ct.role, SUBSTR(ct.content, 1, 120)
FROM conversation_turns ct WHERE ct.session_id = 'SESSION_ID'
ORDER BY started_at;
```

**What to look for:** The interleaving of reads, turns, and mutations tells
you the agent's reasoning flow. Look for gaps — mutations without preceding
reads, or long stretches of conversation without tool use.

**Next moves:**
- See a plan reference in conversation → **Move 3**
- See a mutation to investigate → **Move 1**
- Want full conversation text for a turn → **Move 4**

### Move 3 — "What plan was driving this work?"

Find plans active in a session.

```sql
SELECT p.id, p.title, p.source_path, p.created_at,
       SUBSTR(p.content, 1, 300) AS content_preview,
       p.superseded_by
FROM plans p
WHERE p.session_id = 'SESSION_ID'
ORDER BY p.created_at;
```

If no plans are linked to the session, check for active (non-superseded) plans
at that time:

```sql
SELECT p.id, p.title, SUBSTR(p.content, 1, 300) AS content_preview
FROM plans p
WHERE p.superseded_by IS NULL
  AND p.created_at <= 'SESSION_START_TIME'
ORDER BY p.created_at DESC
LIMIT 5;
```

**Next moves:**
- Plan has `superseded_by` set → **Move 7** (what replaced it and why)
- Plan content mentions specific files → go back to **Entry A** for those files

### Move 4 — "What was the conversation context?"

Get the actual conversation content around a specific point.

```sql
SELECT ct.turn_index, ct.role, ct.content, ct.content_format
FROM conversation_turns ct
WHERE ct.session_id = 'SESSION_ID'
  AND ct.turn_index BETWEEN START_INDEX AND END_INDEX
ORDER BY ct.turn_index;
```

To find the turn index near a tool call:

```sql
SELECT ct.turn_index, ct.role
FROM conversation_turns ct
WHERE ct.session_id = 'SESSION_ID'
  AND ct.timestamp <= (SELECT started_at FROM tool_calls WHERE id = TOOL_CALL_ID)
ORDER BY ct.turn_index DESC
LIMIT 3;
```

**What to look for:** User instructions that motivated the change. Agent
reasoning that explains tool call choices. Corrections or redirections.

### Move 5 — "Was this code moved or renamed?"

Given a `content_hash` from parsed_structures, find all locations.

```sql
SELECT ps.file_path, ps.node_name, ps.node_type,
       ps.start_row, ps.end_row,
       fv.recorded_at
FROM parsed_structures ps
JOIN file_versions fv ON ps.file_content_hash = fv.content_hash
  AND ps.file_path = fv.path
WHERE ps.content_hash = 'STRUCTURE_CONTENT_HASH'
ORDER BY fv.recorded_at;
```

If the same content appears in different paths chronologically, it was moved.
Look at the mutations between those versions to see if it was a deliberate
refactor.

### Move 6 — "What semantic context relates to this?"

Given a file path or content hash, find related goals, constraints, facts.

```sql
SELECT sc.chunk_type, sc.content, sr.target_type
FROM semantic_chunks sc
JOIN semantic_relations sr ON sc.content_hash = sr.chunk_hash
WHERE sr.target_hash IN (
    SELECT content_hash FROM file_versions WHERE path = 'PATH'
  )
  AND sc.content_hash NOT IN (SELECT old_hash FROM semantic_supersedence)
ORDER BY sc.chunk_type, sc.first_seen_at;
```

**What to look for:** Constraints that might be violated by a proposed change.
Goals that explain why the code exists. Decisions that explain design choices.
Risks that were previously identified.

**Next moves:**
- A constraint seems relevant → check its provenance (who asserted it):
  ```sql
  SELECT scm.attribution, scm.source_session_id, scm.created_at
  FROM semantic_chunk_mentions scm
  WHERE scm.chunk_hash = 'CHUNK_HASH';
  ```
- Want to find *other* chunks about the same targets → **Move 10**

### Move 7 — "How has understanding evolved?"

Follow the supersedence chain for a semantic chunk.

```sql
SELECT sc.content, sc.chunk_type, sc.first_seen_at,
       CASE WHEN ss_old.old_hash IS NOT NULL THEN 'superseded' ELSE 'active' END AS status
FROM semantic_chunks sc
LEFT JOIN semantic_supersedence ss_old ON sc.content_hash = ss_old.old_hash
WHERE sc.content_hash IN (
  -- Walk forward
  WITH RECURSIVE fwd(hash) AS (
    VALUES('CHUNK_HASH')
    UNION SELECT ss.new_hash FROM semantic_supersedence ss JOIN fwd f ON ss.old_hash = f.hash
  ) SELECT hash FROM fwd
  UNION
  -- Walk backward
  WITH RECURSIVE bwd(hash) AS (
    VALUES('CHUNK_HASH')
    UNION SELECT ss.old_hash FROM semantic_supersedence ss JOIN bwd b ON ss.new_hash = b.hash
  ) SELECT hash FROM bwd
)
ORDER BY sc.first_seen_at;
```

**What to look for:** The evolution of understanding. Early chunks that were
wrong. Corrections and their justification. The *current* active understanding.

### Move 8 — "What was the actual content?"

Retrieve file content by hash (the blob store).

```sql
SELECT b.hash, b.size, b.created_at FROM blobs b WHERE b.hash = 'HASH';
```

The actual content is on disk at `.gad/blobs/{hash[0:2]}/{hash}`. Read it:

```bash
cat .gad/blobs/ab/abcdef1234...
```

Or to see a specific file version:

```sql
SELECT fv.content_hash FROM file_versions fv
WHERE fv.path = 'PATH' ORDER BY fv.recorded_at DESC LIMIT 1;
```

Then: `cat .gad/blobs/{first_two_chars}/{full_hash}`

### Move 9 — "What structures were in scope for a read?"

Given a `source_blob_hash` and line range from a read, find the parsed
structures that overlap.

```sql
SELECT ps.node_type, ps.node_name, ps.start_row, ps.end_row, ps.depth
FROM parsed_structures ps
WHERE ps.file_content_hash = 'SOURCE_BLOB_HASH'
  AND ps.start_row <= END_LINE
  AND ps.end_row >= START_LINE
ORDER BY ps.depth, ps.start_row;
```

**What to look for:** Which functions or classes the agent "saw" when reading.
This tells you what the agent's mental model likely included.

### Move 10 — "What else relates to the same targets?"

Find other chunks that share targets with a given chunk. This surfaces
potential contradictions and related context.

```sql
SELECT DISTINCT sc2.chunk_type, sc2.content, COUNT(*) AS shared_targets
FROM semantic_relations sr1
JOIN semantic_relations sr2 ON sr1.target_type = sr2.target_type
  AND sr1.target_hash = sr2.target_hash
  AND sr1.chunk_hash != sr2.chunk_hash
JOIN semantic_chunks sc2 ON sr2.chunk_hash = sc2.content_hash
WHERE sr1.chunk_hash = 'CHUNK_HASH'
  AND sc2.content_hash NOT IN (SELECT old_hash FROM semantic_supersedence)
GROUP BY sc2.content_hash
ORDER BY shared_targets DESC;
```

**What to look for:** Chunks that share many targets with yours are closely
related. If they express different things, there may be a contradiction or
a nuance worth understanding.

---

## Example review sequences

### "I'm about to modify auth.ts — what should I know?"

1. **Entry A** → mutations to `auth.ts` → see 3 recent edits
2. **Move 1** → reads before the last edit → agent read `config.ts` and `types.ts` first
3. **Move 6** → semantic chunks for `auth.ts` → find constraint: "session tokens must not be stored in plaintext"
4. **Move 6 provenance** → constraint was asserted in session X by the user
5. **Stop** — you now know: the last change read config and types, and there's an active constraint about token storage. Factor this into your modification.

### "Why was the cache TTL changed from 60 to 300?"

1. **Entry A** → mutations to `cache.ts` → find the specific Edit mutation
2. **Move 1** → reads before that edit → agent read `perf-report.md`
3. **Move 4** → conversation around that tool call → user said "increase TTL to reduce load"
4. **Move 6** → semantic chunks → find superseded fact "TTL is 60s" → current fact "TTL is 300s"
5. **Move 7** → supersedence chain confirms the change and its reason
6. **Stop** — full causal chain: user request → read perf report → change TTL → fact updated.

### "Is this function used anywhere else after the refactor?"

1. **Entry C** → find `processPayment` in parsed_structures → see it in two file paths
2. **Move 5** → same content_hash, different paths → confirms it was moved
3. **Entry A** → mutations to both files → find the session that did the move
4. **Move 2** → session timeline → see Read old file, Write new file, Edit old file (remove)
5. **Stop** — the function was moved, the old location was cleaned up.

### "Review this plan before I implement it"

1. **Move 3** → get active plans → find the relevant plan
2. Read the plan content, identify files it references
3. **Entry A** → for each referenced file, check recent mutations
4. **Move 6** → for each file, check semantic constraints
5. **Move 10** → check for contradictions between plan goals and existing constraints
6. **Stop** — you've validated the plan against the current state of the codebase and any constraints that might conflict with it.

---

## Principles

- **Start narrow, widen deliberately.** Don't SELECT * FROM everything. Start with the specific file, session, or chunk that matters.
- **Follow the IDs.** Every query result contains IDs and hashes that connect to other tables. Use them.
- **Read the timestamps.** Chronological ordering tells you what information the agent had *at the time* of a decision.
- **Check for supersedence.** Semantic chunks and plans can be superseded. Always filter for active-only unless you need the history.
- **Stop when you have the "why".** The goal is understanding motivation, not exhaustive enumeration.
