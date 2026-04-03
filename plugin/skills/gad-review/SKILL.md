---
name: gad-review
description: >-
  Use this skill when planning changes to code, reviewing a set of changes
  (PR review, session review), preparing to modify files with prior history,
  or when the user asks "is this change safe", "what might break", "review
  these changes", "what should I know before changing this", or "what
  constraints apply". Guides iterative context expansion through the gad
  tracking database to build a complete picture before acting.
version: 2.0.0
---

# gad Review

Two workflows: **planning changes** (before you act) and **reviewing changes**
(after someone acted). Both use the same iterative method — start narrow,
expand based on what you find, stop when you have the *why*.

All queries: `sqlite3 -header -column .gad/gad.db "..."`

---

## Workflow 1: Planning Changes

Before modifying files, build a constraint map. You need to know: what rules
apply to these files, what assumptions prior changes relied on, and what else
might be affected.

### Step 1 — Identify the change surface

List the files you intend to modify. For each, check what gad knows:

```sql
SELECT tcm.file_path, COUNT(*) AS change_count,
       MAX(tc.started_at) AS last_changed,
       tc.session_id AS last_session
FROM tool_call_mutations tcm
JOIN tool_calls tc ON tcm.tool_call_id = tc.id
WHERE tcm.file_path IN ('file1.ts', 'file2.ts')
GROUP BY tcm.file_path
ORDER BY last_changed DESC;
```

Files with high `change_count` or recent changes deserve more investigation.
Files with no results have no tracked history — proceed with normal caution.

### Step 2 — Gather constraints and goals

For each file on your change surface, find the semantic context:

```sql
SELECT sc.chunk_type, sc.content, sc.content_hash
FROM semantic_chunks sc
JOIN semantic_relations sr ON sc.content_hash = sr.chunk_hash
WHERE sr.target_hash IN (
    SELECT content_hash FROM file_versions WHERE path = 'PATH'
  )
  AND sc.content_hash NOT IN (SELECT old_hash FROM semantic_supersedence)
ORDER BY sc.chunk_type;
```

**Read every constraint.** Constraints are non-negotiable requirements — your
change must satisfy all of them. Goals tell you *why* the code exists.
Decisions explain *why it was done this way* (not some other way). Risks flag
things that are known to be fragile.

If you find constraints, verify your planned change doesn't violate them.
If it must violate one, that constraint needs to be explicitly superseded.

### Step 3 — Understand the assumptions behind the current code

For each heavily-changed file, look at what the last agent read before
modifying it:

```sql
SELECT tcr.file_path, tcr.read_type, tcr.start_line, tcr.end_line,
       tc.tool_name
FROM tool_call_reads tcr
JOIN tool_calls tc ON tcr.tool_call_id = tc.id
WHERE tc.session_id = 'LAST_SESSION_FROM_STEP_1'
  AND tc.id < (
    SELECT MIN(tc2.id) FROM tool_calls tc2
    JOIN tool_call_mutations tcm ON tc2.id = tcm.tool_call_id
    WHERE tcm.file_path = 'PATH' AND tc2.session_id = 'LAST_SESSION_FROM_STEP_1'
  )
ORDER BY tc.id;
```

**What to look for:** The reads tell you what information the previous agent
considered sufficient before making its change. If your change invalidates
something it relied on, you need to re-examine whether its change still holds.

If the read list seems thin (few files, narrow ranges), the previous change
may have been made with incomplete context. This is a risk signal.

### Step 4 — Check for cross-file dependencies

Your change surface may connect to other files through semantic relations:

```sql
SELECT DISTINCT sr2.target_hash, fv.path AS related_file
FROM semantic_relations sr1
JOIN semantic_relations sr2 ON sr1.chunk_hash = sr2.chunk_hash
  AND sr1.target_hash != sr2.target_hash
JOIN file_versions fv ON sr2.target_hash = fv.content_hash
WHERE sr1.target_hash IN (
    SELECT content_hash FROM file_versions WHERE path = 'PATH'
  )
  AND sr2.target_type = 'blob'
ORDER BY related_file;
```

Files that share semantic chunks with your target are conceptually coupled.
Changes to one may require changes to the other. If a constraint chunk relates
to both `auth.ts` and `session.ts`, changing auth may affect session handling.

### Step 5 — Check for active plans

Are there plans that govern this area of the code?

```sql
SELECT p.id, p.title, SUBSTR(p.content, 1, 300) AS preview
FROM plans p
WHERE p.superseded_by IS NULL
ORDER BY p.created_at DESC
LIMIT 5;
```

If a plan covers the files you're changing, your modification should align
with it — or the plan should be superseded first.

### Step 6 — Decide and document

At this point you should know:
- What constraints must be satisfied
- What assumptions the current code relies on
- What other files are conceptually coupled
- What plans are active

If you proceed with the change, consider creating semantic chunks to record
your own goals and assumptions, so the next agent has the same context.

---

## Workflow 2: Reviewing a Group of Changes

Given a session, a PR, or a set of mutations — verify that the changes are
correct, complete, and consistent with known goals and constraints.

### Step 1 — Enumerate the changes

Get all mutations from a session:

```sql
SELECT tcm.file_path, tcm.mutation_type, tcm.old_string, tcm.new_string,
       tc.id AS tool_call_id, tc.tool_name, tc.started_at
FROM tool_call_mutations tcm
JOIN tool_calls tc ON tcm.tool_call_id = tc.id
WHERE tc.session_id = 'SESSION_ID'
ORDER BY tc.id;
```

Or find mutations across recent sessions for a set of files:

```sql
SELECT tcm.file_path, tcm.mutation_type,
       tcm.old_string, tcm.new_string,
       tc.session_id, tc.started_at
FROM tool_call_mutations tcm
JOIN tool_calls tc ON tcm.tool_call_id = tc.id
WHERE tcm.file_path IN ('file1.ts', 'file2.ts')
  AND tc.started_at >= 'SINCE_DATE'
ORDER BY tc.started_at;
```

Scan the mutations. Note: what files were changed, what the actual edits were
(`old_string` → `new_string`), and whether the changes seem coherent.

### Step 2 — Verify reads preceded writes

For each mutation, check that the agent read relevant context first:

```sql
SELECT tc_m.id AS mutation_id, tcm.file_path,
       COUNT(tcr.id) AS reads_before,
       GROUP_CONCAT(DISTINCT tcr.file_path) AS files_read
FROM tool_calls tc_m
JOIN tool_call_mutations tcm ON tc_m.id = tcm.tool_call_id
LEFT JOIN tool_call_reads tcr ON tcr.tool_call_id IN (
    SELECT tc2.id FROM tool_calls tc2
    WHERE tc2.session_id = tc_m.session_id AND tc2.id < tc_m.id
  )
WHERE tc_m.session_id = 'SESSION_ID'
GROUP BY tc_m.id, tcm.file_path;
```

**Red flags:**
- `reads_before = 0` — mutation with no prior reads. The agent edited blind.
- `files_read` doesn't include the mutated file — agent didn't read what it changed.
- `files_read` is very narrow — agent may have missed relevant context.

### Step 3 — Check constraint compliance

For each mutated file, find active constraints and verify they're respected:

```sql
SELECT sc.chunk_type, sc.content
FROM semantic_chunks sc
JOIN semantic_relations sr ON sc.content_hash = sr.chunk_hash
WHERE sc.chunk_type = 'constraint'
  AND sc.content_hash NOT IN (SELECT old_hash FROM semantic_supersedence)
  AND sr.target_hash IN (
    SELECT content_hash FROM file_versions WHERE path = 'MUTATED_FILE'
  );
```

For each constraint, evaluate: does the change respect it? If the constraint
says "all queries must use parameterized statements" and the change adds a
string-concatenated query, that's a violation.

### Step 4 — Check goal alignment

Do the changes serve a stated goal?

```sql
SELECT sc.content
FROM semantic_chunks sc
JOIN semantic_relations sr ON sc.content_hash = sr.chunk_hash
WHERE sc.chunk_type = 'goal'
  AND sc.content_hash NOT IN (SELECT old_hash FROM semantic_supersedence)
  AND sr.target_hash IN (
    SELECT content_hash FROM file_versions
    WHERE path IN ('file1.ts', 'file2.ts')
  );
```

If no goals relate to the changed files, check if there's an active plan
that motivated the work (Step 5 from Workflow 1).

Changes that don't serve any tracked goal may be scope creep — or the goal
simply hasn't been recorded yet.

### Step 5 — Look for contradiction signals

Check if the changes introduce contradictions with existing semantic knowledge:

```sql
SELECT sc1.content AS existing_knowledge, sc1.chunk_type,
       sc2.content AS new_knowledge, sc2.chunk_type,
       COUNT(*) AS shared_targets
FROM semantic_relations sr1
JOIN semantic_relations sr2 ON sr1.target_type = sr2.target_type
  AND sr1.target_hash = sr2.target_hash
  AND sr1.chunk_hash < sr2.chunk_hash
JOIN semantic_chunks sc1 ON sr1.chunk_hash = sc1.content_hash
JOIN semantic_chunks sc2 ON sr2.chunk_hash = sc2.content_hash
WHERE sc1.content_hash NOT IN (SELECT old_hash FROM semantic_supersedence)
  AND sc2.content_hash NOT IN (SELECT old_hash FROM semantic_supersedence)
  AND (sr1.target_hash IN (
    SELECT content_hash FROM file_versions
    WHERE path IN ('file1.ts', 'file2.ts')
  ))
GROUP BY sc1.content_hash, sc2.content_hash
HAVING shared_targets >= 2
ORDER BY shared_targets DESC;
```

Pairs with high `shared_targets` that express different things about the same
code may indicate a contradiction the changes introduced or failed to resolve.

### Step 6 — Trace the conversation for intent

If anything looks questionable, check what the user asked for:

```sql
SELECT ct.turn_index, ct.role, SUBSTR(ct.content, 1, 200) AS preview
FROM conversation_turns ct
WHERE ct.session_id = 'SESSION_ID'
ORDER BY ct.turn_index;
```

The conversation reveals *intent*. A change that looks wrong in isolation
may be exactly what the user requested. Conversely, a change that looks
fine may have drifted from the user's actual request.

### Step 7 — Assess completeness

Check if the change is complete — did it touch all the files it should have?

For each mutated file, find conceptually coupled files:

```sql
SELECT DISTINCT fv.path AS coupled_file
FROM semantic_relations sr1
JOIN semantic_relations sr2 ON sr1.chunk_hash = sr2.chunk_hash
  AND sr1.target_hash != sr2.target_hash
JOIN file_versions fv ON sr2.target_hash = fv.content_hash
WHERE sr1.target_hash IN (
    SELECT content_hash FROM file_versions WHERE path = 'MUTATED_FILE'
  )
  AND sr2.target_type = 'blob'
  AND fv.path NOT IN ('file1.ts', 'file2.ts')
ORDER BY coupled_file;
```

Files in `coupled_file` that weren't part of the change set may need
corresponding updates. If `user.ts` was changed but `user-service.ts` (which
shares constraints with it) wasn't touched, that may be an omission.

---

## Expansion queries

When any step above reveals something worth investigating further:

**Get the actual edit diff:**
```sql
SELECT tcm.old_string, tcm.new_string
FROM tool_call_mutations tcm
WHERE tcm.tool_call_id = TOOL_CALL_ID;
```

**Get what structures (functions, classes) overlap a read range:**
```sql
SELECT ps.node_type, ps.node_name, ps.start_row, ps.end_row
FROM parsed_structures ps
WHERE ps.file_content_hash = 'SOURCE_BLOB_HASH'
  AND ps.start_row <= END_LINE AND ps.end_row >= START_LINE
ORDER BY ps.depth, ps.start_row;
```

**See if a function was moved or renamed:**
```sql
SELECT ps.file_path, ps.node_name, fv.recorded_at
FROM parsed_structures ps
JOIN file_versions fv ON ps.file_content_hash = fv.content_hash AND ps.file_path = fv.path
WHERE ps.content_hash = 'STRUCTURE_HASH'
ORDER BY fv.recorded_at;
```

**Follow a chunk's supersedence history:**
```sql
WITH RECURSIVE chain(hash, depth) AS (
  VALUES('CHUNK_HASH', 0)
  UNION SELECT ss.new_hash, c.depth + 1
  FROM semantic_supersedence ss JOIN chain c ON ss.old_hash = c.hash
)
SELECT sc.chunk_type, sc.content, sc.first_seen_at, c.depth
FROM chain c JOIN semantic_chunks sc ON c.hash = sc.content_hash
ORDER BY c.depth;
```

**Get the content of a blob:**
```bash
# Find the hash, then read from CAS
sqlite3 .gad/gad.db "SELECT content_hash FROM file_versions WHERE path='PATH' ORDER BY recorded_at DESC LIMIT 1;"
cat .gad/blobs/{first_two_chars}/{full_hash}
```

**Check who asserted a semantic chunk:**
```sql
SELECT scm.attribution, s.source, scm.created_at
FROM semantic_chunk_mentions scm
LEFT JOIN sessions s ON scm.source_session_id = s.id
WHERE scm.chunk_hash = 'CHUNK_HASH';
```

---

## Principles

- **Constraints are load-bearing.** Every constraint must be checked against
  every change in its scope. A constraint violation is the highest-priority
  finding in a review.
- **Reads reveal assumptions.** If an agent read files A and B before changing
  C, its change assumes A and B are correct. If A or B have since changed,
  the change to C may be invalid.
- **Semantic coupling > file coupling.** Two files that share semantic chunks
  are coupled even if they don't import each other. Changes to one may
  require changes to the other.
- **Stop when you can explain the change.** The goal of review is to be able
  to state: "this change does X, because of Y, and it respects constraints
  Z." If you can't fill in Y or Z, keep expanding.
- **Record what you find.** If you discover a new constraint or goal during
  review, create a semantic chunk for it. The next reviewer should have an
  easier time.
