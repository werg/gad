---
name: gad-review
description: >-
  Use this skill when reviewing changes, planning changes, or asking "is this
  justified", "what should I know before changing this", "what might break",
  "what did the user actually ask for". Frames the work as an agenda search
  through gad's tracking graph: SQL queries are expansion operators, your
  semantic understanding is the heuristic. Works the same whether mutations
  already exist or you are about to make them.
version: 3.0.0
---

# gad Review

## What you are doing

You are performing an **agenda search** over the project's tracked context.

The graph lives in `.gad/gad.db`. Each query in this skill is an *expansion
operator* — it takes a node you already know about (a mutation, a turn, a
file, a chunk) and yields neighbours. Your semantic understanding is the
*heuristic*: it decides which neighbour to expand next, which to ignore, and
when the question is answered. There is no fixed order. There is no
checklist. You are searching, not enumerating.

The question you are searching for an answer to, asked once per artifact in
scope:

> **Does this artifact trace back to a statement the user actually made,
> and does anything in scope contradict any user statement?**

The only literal ground truth is rows in `conversation_turns` where
`role = 'user'`. Direct user statements are the highest authority; turns
where the user responds to something the agent just said are next.
Everything else — code, plans, agent claims, extracted summaries — is a
*derivation*. Your job is to find:

- where the derivation chain holds and bottoms out in user words,
- where it dangles in agent inference the user never sanctioned,
- where it conflicts with something the user said (current or earlier),
- where a newer user statement has superseded an older one and left
  downstream artifacts stranded.

There is no taxonomy of "constraints" or "goals" to consult. Whether
anything is load-bearing is a judgment you make at traversal time, not
something the schema records. Treat every row in `semantic_chunks` as a
topical signpost — a hint about where evidence might live — and nothing
more.

## Data prerequisites — check before walking

The walk depends on two things being populated for every session in scope:

1. `conversation_turns` rows for the session.
2. `tool_calls.turn_id` populated, linking each tool call to the turn that
   produced it.

Without both, the chain cannot bottom out in user words. **Stop and report
the missing prerequisite.** Do not try to limp along with a degraded walk —
the result would be misleading.

Verify before walking:

```sql
SELECT s.id, s.source,
  (SELECT COUNT(*) FROM conversation_turns WHERE session_id = s.id) AS turns,
  (SELECT COUNT(*) FROM tool_calls WHERE session_id = s.id) AS calls,
  (SELECT COUNT(turn_id) FROM tool_calls WHERE session_id = s.id) AS calls_linked
FROM sessions s WHERE s.id = '$SESSION_ID';
```

If `turns = 0`, or `calls_linked < calls`, the session is not fully
captured. Stop. Tell the user the session is missing turn data and that
the JSONL log needs to be imported (or that the live hook may have failed
to capture user prompts). Do not proceed with the walk.

## Picking your starting frontier

The user invoked you with one of:

- A session id, or `latest` → start from the mutations in that session.
- A list of files → start from recent mutations on those files.
- A description of an *intended* change with no mutations yet → start from
  the files you plan to touch and from the user turn that is asking for
  the work.

In all cases, the walk is the same. The only difference is which nodes are
on your initial frontier.

## Expansion operators

Atomic hops. Compose them. Don't run them all. Each one is shown as a
template — fill in the placeholders from what's already on your frontier.

All commands: `sqlite3 -header -column .gad/gad.db "..."`

### From a mutation

The producing tool call:

```sql
SELECT tc.id, tc.tool_name, tc.turn_id, tc.session_id, tc.started_at
FROM tool_calls tc
WHERE tc.id = $TOOL_CALL_ID;
```

The turn that produced the tool call (this is the proximate user/agent
context — read it before walking further):

```sql
SELECT ct.id, ct.turn_index, ct.role, ct.content
FROM conversation_turns ct
WHERE ct.id = (SELECT turn_id FROM tool_calls WHERE id = $TOOL_CALL_ID);
```

What the agent had read before this mutation (the assumptions baked in):

```sql
SELECT tc.id, tc.tool_name, tcr.file_path, tcr.start_line, tcr.end_line
FROM tool_call_reads tcr
JOIN tool_calls tc ON tcr.tool_call_id = tc.id
WHERE tc.session_id = '$SESSION_ID' AND tc.id < $MUTATION_TC_ID
ORDER BY tc.id DESC LIMIT 50;
```

The before/after blob hashes for the actual diff:

```sql
SELECT mutation_type, before_hash, after_hash, old_string, new_string
FROM tool_call_mutations WHERE tool_call_id = $TOOL_CALL_ID;
```

### From a turn

Walk back through prior turns in the same session (the chain you're trying
to bottom out in user words):

```sql
SELECT id, turn_index, role, SUBSTR(content, 1, 400) AS preview
FROM conversation_turns
WHERE session_id = '$SESSION_ID' AND turn_index < $TURN_INDEX
ORDER BY turn_index DESC LIMIT 20;
```

Walk forward (theory update — did a later turn retract or refine this
one?):

```sql
SELECT id, turn_index, role, SUBSTR(content, 1, 400) AS preview
FROM conversation_turns
WHERE session_id = '$SESSION_ID' AND turn_index > $TURN_INDEX
ORDER BY turn_index LIMIT 20;
```

The tool calls this turn produced (forward direction — what did the agent
do in response?):

```sql
SELECT id, tool_name, is_mutation, started_at
FROM tool_calls WHERE turn_id = $TURN_ID ORDER BY id;
```

Topical chunks introduced or mentioned in this turn:

```sql
SELECT sc.content_hash, sc.content
FROM semantic_chunks sc
JOIN semantic_chunk_mentions scm ON sc.content_hash = scm.chunk_hash
WHERE scm.source_turn_id = $TURN_ID;
```

Read a turn in full when the preview is not enough:

```sql
SELECT content FROM conversation_turns WHERE id = $TURN_ID;
```

### From a file

Recent mutations and the turns behind them (the change history with intent
attached):

```sql
SELECT tcm.mutation_type, tc.id AS tool_call_id, tc.turn_id, tc.session_id,
       tc.started_at,
       SUBSTR(tcm.old_string, 1, 200) AS old_preview,
       SUBSTR(tcm.new_string, 1, 200) AS new_preview
FROM tool_call_mutations tcm
JOIN tool_calls tc ON tcm.tool_call_id = tc.id
WHERE tcm.file_path = '$PATH'
ORDER BY tc.started_at DESC LIMIT 20;
```

Topical chunks attached to any version of this file (signposts toward
turns that discussed it):

```sql
SELECT DISTINCT sc.content_hash, sc.content
FROM semantic_chunks sc
JOIN semantic_relations sr ON sc.content_hash = sr.chunk_hash
WHERE sr.target_type = 'blob'
  AND sr.target_hash IN (SELECT content_hash FROM file_versions WHERE path = '$PATH');
```

Files that share at least one chunk with this one (topically coupled —
follow only when relevant to your scope):

```sql
SELECT DISTINCT fv.path
FROM semantic_relations sr1
JOIN semantic_relations sr2 ON sr1.chunk_hash = sr2.chunk_hash
  AND sr1.target_hash != sr2.target_hash
JOIN file_versions fv ON sr2.target_hash = fv.content_hash
WHERE sr1.target_type = 'blob' AND sr2.target_type = 'blob'
  AND sr1.target_hash IN (SELECT content_hash FROM file_versions WHERE path = '$PATH')
  AND fv.path != '$PATH';
```

### From a chunk

Turns that mention this chunk (this is the bridge from a topical signpost
back to user words):

```sql
SELECT scm.source_session_id, scm.source_turn_id, scm.attribution,
       ct.role, SUBSTR(ct.content, 1, 300) AS preview
FROM semantic_chunk_mentions scm
LEFT JOIN conversation_turns ct ON ct.id = scm.source_turn_id
WHERE scm.chunk_hash = '$CHUNK_HASH';
```

Files this chunk relates to:

```sql
SELECT DISTINCT fv.path
FROM semantic_relations sr
JOIN file_versions fv ON sr.target_hash = fv.content_hash
WHERE sr.chunk_hash = '$CHUNK_HASH' AND sr.target_type = 'blob';
```

### From a tool call

The conversation context immediately around it (when you need surrounding
turns, not just the producing one):

```sql
WITH t AS (
  SELECT session_id, (SELECT turn_index FROM conversation_turns
                      WHERE id = (SELECT turn_id FROM tool_calls WHERE id = $TC_ID)) AS ti
  FROM tool_calls WHERE id = $TC_ID
)
SELECT ct.turn_index, ct.role, SUBSTR(ct.content, 1, 400) AS preview
FROM conversation_turns ct, t
WHERE ct.session_id = t.session_id
  AND ct.turn_index BETWEEN t.ti - 5 AND t.ti + 2
ORDER BY ct.turn_index;
```

AST structures touched by this tool call's reads (when you need to know
which functions/classes were actually in view):

```sql
SELECT ps.node_type, ps.node_name, ps.start_row, ps.end_row, ps.file_path
FROM tool_call_reads tcr
JOIN parsed_structures ps
  ON ps.file_path = tcr.file_path
 AND ps.file_content_hash = COALESCE(tcr.source_blob_hash, tcr.content_hash)
WHERE tcr.tool_call_id = $TC_ID
  AND ps.start_row <= COALESCE(tcr.end_line, 999999)
  AND ps.end_row >= COALESCE(tcr.start_line, 0)
ORDER BY ps.depth, ps.start_row;
```

### Similarity hops (no-extraction fallback)

When the explicit back-link graph is sparse — e.g., a session hasn't been
indexed with topical signposts yet, or you want to find topically-related
turns/files that weren't explicitly linked — use the embedding-based
similarity hops. These let you find the top-K most topically similar turns
or signposts to a query string, without relying on any extracted chunks or
relations.

Prerequisite: the `chunk_embeddings` and/or `turn_embeddings` tables must
be populated for the session(s) in scope. Check with:

```sql
SELECT COUNT(*) AS embedded_turns FROM turn_embeddings
WHERE turn_id IN (SELECT id FROM conversation_turns WHERE session_id = '$SESSION_ID');

SELECT COUNT(*) AS embedded_chunks FROM chunk_embeddings;
```

If the counts are zero, **stop and tell the user the embeddings have not
been populated** — the similarity hop will return empty results. Populate
via `gad embed` (or whatever the user's embedding workflow is) before
retrying.

Similarity hops are done via the gad API, not raw SQL — cosine similarity
over BLOB vectors isn't expressible in plain SQLite. Use the Bash tool to
call a helper like:

```bash
node -e '
  import("gad").then(async ({ Gad, createDefaultEmbedder }) => {
    const gad = Gad.open(process.cwd());
    const embedder = createDefaultEmbedder();
    const similar = await gad.findSimilarTurns(embedder, "YOUR QUERY", 5);
    console.log(JSON.stringify(similar, null, 2));
    gad.close();
  });
'
```

The result is an array of `{ turnId, score }` (score = cosine similarity,
range -1 to 1, higher = more similar). Walk from those turn ids using the
normal turn hops (prior turns, related chunks, mentioning chunks, tool
calls produced by the turn) to ground the match in actual content.

Use this hop when:
- You have a concrete question ("where did the user discuss X?") and the
  explicit signposts don't cover it.
- The session is not yet indexed with topical signposts but has turns.
- You want to sanity-check an explicit signpost by seeing what else is
  topically close to it.

### Reading actual content

Get a tracked file's current blob (the table is keyed on `(path, git_branch)`,
so disambiguate by branch or take the most recent):

```bash
HASH=$(sqlite3 .gad/gad.db "
  SELECT current_hash FROM tracked_files
  WHERE path='$PATH' ORDER BY last_modified DESC LIMIT 1;")
cat ".gad/blobs/${HASH:0:2}/${HASH}"
```

Read any historical blob directly when you already have its hash (e.g.,
from `before_hash`/`after_hash` on a mutation, or `content_hash` on a read):

```bash
cat ".gad/blobs/${HASH:0:2}/${HASH}"
```

## Walking heuristics

This is search. You're not enumerating; you're choosing.

**Walk backward toward user words.** From a mutation, the very first hop is
to its tool call's producing turn. Read that turn in full. Often the answer
is right there and you don't need to walk further. Don't expand a frontier
you don't need.

**The chain must bottom out in something the user said.** When the
producing turn is `role = 'assistant'`, walk to the turn just before it.
Keep walking backward until you reach a `role = 'user'` turn that
*concretely* asks for what the mutation does. "Fix the bug", "go ahead",
"sounds good" are vague — you have not bottomed out. Either the chain is
weaker than it looks (mark as *inferred*) or there is a more specific user
turn earlier still. Go look.

**Look for contradiction by walking outward, not just backward.** Once you
know what the change does, sweep earlier turns in the session for anything
the user said that conflicts with it. Use chunks-as-signposts to find
candidates: file → chunks → mentioning turns is the cheap version. Read
the actual turn content; do not trust chunk summaries. Cross-session sweeps
are expensive — do them only when on-topic evidence is missing in-session.

**Theory update is a forward walk.** When you find a concrete user turn N,
walk forward from N. If a later turn N+k says something incompatible with
N, every artifact derived between them on the basis of N is potentially
*stranded*. The mutations between N and N+k that depended on N's premise
need re-checking.

**Coupled files are a hint, not a verdict.** Two files sharing a chunk
means *something* was once said about both. Follow the link only when it
helps you answer the justification question for an artifact already in
scope. Do not crawl the coupling graph for its own sake.

**Reads tell you what was assumed.** A mutation assumes the things its
agent had read are true. If a prior read range has since been mutated by
something else, the original mutation's basis may now be wrong — flag for
re-check. This is a yellow flag, not a verdict.

**Stop expanding a single lead when:**
- You can state the user-statement chain that justifies the artifact, OR
- You can state plainly that no such chain exists (inferred /
  contradicted / stranded), OR
- The lead has clearly drifted off-topic from anything in scope.

**Stop the whole search when** every artifact in scope has landed in one
of the buckets below. Don't expand paths whose answer you don't need.

**When evidence is missing, say so.** If the user statement that would
justify a mutation predates gad's tracking, lives outside the session log,
or simply isn't in the database, the correct answer is "cannot trace —
evidence not in tracked context." That is a valid result; do not
hallucinate a chain.

## What to report

Group the in-scope artifacts into buckets. Cite session ids and turn
indexes (or tool call ids) for everything.

**Justified** — the chain bottoms out in concrete user statement(s). One
line per artifact: what was changed, the chain you walked, the
user-turn citation(s).

**Inferred** — the chain bottoms out in agent reasoning the user did not
explicitly endorse, or in a vague user turn ("go ahead", "fix it"). Quote
the relevant agent text and the closest user turn. State exactly what the
agent filled in. This is not necessarily wrong; it is a place where the
user should look.

**Contradicted** — a user statement, current or earlier, conflicts with the
artifact. Quote both sides with citations. This is the highest-priority
finding. Do not soften it.

**Stranded** (when applicable) — a later user turn supersedes an earlier
one, and downstream artifacts derived from the earlier one have not been
revisited. List them with both turns cited.

**Untraceable** (when applicable) — relevant evidence is not in gad's
tracked context. Say so explicitly.

End with a one-line overall judgment that the user can act on.

## What this skill is not

- Not a constraint compliance checker. There is no taxonomy of chunks
  (goal/constraint/fact/decision/risk) to filter by — that's been removed
  from the schema entirely. Signposts are untyped topical pointers.
- Not a fixed procedure. Hops and heuristics, not steps.
- Not an enumeration. Searching is selective; expand only what you need.
- Not a producer of stored verdicts. Your judgments live in your output, not
  in any new table. Do not write to the database.
