---
description: Review an intended change before implementing by tracing relevant user statements
argument-hint: <file1.ts file2.ts ... | "plan description">
allowed-tools: [Bash, Read, Glob, Grep]
model: sonnet
---

# gad Plan Review

Same agenda search as `/gad-review`, but the frontier starts before any
mutations exist. Use the **gad-review** skill.

Scope: **$ARGUMENTS**

Build your initial frontier:
1. Identify the files the planned change would touch. If `$ARGUMENTS` is a
   list of paths, those. If it's a description, locate the likely files
   first.
2. Add the most recent user turn that requested this work as a starting
   node — it is the proximate axiom for the change you're about to make.

Then follow the gad-review skill. The questions are unchanged: for each
file you intend to touch, walk back to user statements that justify (or
contradict) what you're about to do; surface inferred steps the user has
not yet sanctioned; flag prior user statements your plan would violate;
detect theory updates that may have stranded earlier work in the same
area.

Report under the four buckets (Justified / Inferred / Contradicted /
Stranded, plus Untraceable when relevant) framed as *what your plan needs
to address before you act*. End with one actionable line: proceed,
revise, or escalate.
