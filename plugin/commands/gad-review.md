---
description: Review changes (or planned changes) by tracing them back to user statements
argument-hint: [session-id | latest | file1.ts file2.ts ... | "intended change description"]
allowed-tools: [Bash, Read, Glob, Grep]
model: sonnet
---

# gad Review

Use the **gad-review** skill to walk gad's tracking graph as an agenda
search. Your job is one question, asked for each artifact in scope:

> Does this trace back to a statement the user actually made, and does
> anything in scope contradict any user statement?

Scope: **$ARGUMENTS**

Resolve scope as follows:
- If `$ARGUMENTS` is empty or `latest` → use the most recent session:
  ```bash
  sqlite3 .gad/gad.db "SELECT id FROM sessions ORDER BY started_at DESC LIMIT 1;"
  ```
  Frontier = mutations in that session.
- If `$ARGUMENTS` looks like a session id → frontier = mutations in that
  session.
- If `$ARGUMENTS` is a list of file paths → frontier = recent mutations on
  those files.
- If `$ARGUMENTS` is a free-text description of an intended change with no
  mutations yet → identify the files you would touch; frontier = those
  files plus the user turn that asked for the work. (This is the same as
  `/plan-review`.)

Then follow the gad-review skill: pick expansion operators, walk, judge,
report under the four buckets (Justified / Inferred / Contradicted /
Stranded, plus Untraceable when relevant). End with one actionable line.
