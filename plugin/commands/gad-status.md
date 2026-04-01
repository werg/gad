---
description: Show gad tracking status for the current project
allowed-tools: [Bash]
---

# gad Status

Show the current gad tracking status. Run:

```bash
sqlite3 .gad/gad.db "
SELECT 'Tracked files' as metric, COUNT(*) as value FROM tracked_files
UNION ALL SELECT 'File versions', COUNT(*) FROM file_versions
UNION ALL SELECT 'Sessions', COUNT(*) FROM sessions
UNION ALL SELECT 'Tool calls', COUNT(*) FROM tool_calls
UNION ALL SELECT 'Semantic chunks', COUNT(*) FROM semantic_chunks
UNION ALL SELECT 'Parsed structures', COUNT(*) FROM parsed_structures
UNION ALL SELECT 'Plans', COUNT(*) FROM plans;
"
```

Report the results to the user.
