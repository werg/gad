---
description: Show change history for a file
argument-hint: <file-path>
allowed-tools: [Bash]
---

# gad File History

Show the change history for the file: $ARGUMENTS

```bash
sqlite3 -header -column .gad/gad.db "
SELECT fv.recorded_at, fv.content_hash, fv.git_commit,
       tc.tool_name, tcm.mutation_type
FROM file_versions fv
LEFT JOIN tool_calls tc ON fv.tool_call_id = tc.id
LEFT JOIN tool_call_mutations tcm ON tc.id = tcm.tool_call_id AND tcm.file_path = fv.path
WHERE fv.path = '$ARGUMENTS'
ORDER BY fv.recorded_at;
"
```

Report the file's version history to the user, highlighting key changes.
