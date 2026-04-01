---
description: Show what the agent read before making a change to a file
argument-hint: <file-path>
allowed-tools: [Bash]
---

# gad Change Context

Show what information went into changes to: $ARGUMENTS

```bash
sqlite3 -header -column .gad/gad.db "
SELECT tc.tool_name, tcr.read_type, tcr.file_path, tcr.start_line, tcr.end_line
FROM tool_call_reads tcr
JOIN tool_calls tc ON tcr.tool_call_id = tc.id
WHERE tc.session_id IN (
  SELECT DISTINCT tc2.session_id FROM tool_calls tc2
  JOIN tool_call_mutations tcm ON tc2.id = tcm.tool_call_id
  WHERE tcm.file_path = '$ARGUMENTS'
)
ORDER BY tc.started_at;
"
```

Explain what information the agent consumed before modifying this file.
