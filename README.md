# gad

Track agentic file modifications in SQLite with AST parsing and semantic review.

## Quick start

Run this in your project directory. Claude Code will clone gad, install it,
set up tracking, and walk you through the options:

```bash
claude "Read https://raw.githubusercontent.com/werg/gad/main/INSTALL.md and follow the steps to install gad and set up this project. Ask me before running the bootstrap or installing the plugin."
```

That's it. The agent handles cloning, `npm install`, `npm link`, `gad init`,
hook configuration, and explains what was set up.

## Manual install

If you prefer to do it yourself:

```bash
# 1. Clone and install (pick any location)
git clone https://github.com/werg/gad.git /path/to/gad
cd /path/to/gad && npm install && npm link

# 2. Set up any project
cd ~/myproject
gad init                    # snapshot files, import sessions, install hooks
gad init --bootstrap        # also populate semantic graph ($0.05-0.15)

# 3. Optional: install plugin for slash commands
# In a Claude Code session, `gad init` prints the exact commands, e.g.:
# /plugin marketplace add /path/to/gad
# /plugin install gad
```

## What gets installed

`gad init` creates three things in your project:

| What | Where | Purpose |
|------|-------|---------|
| **Database** | `.gad/gad.db` | SQLite DB with content-addressed blob store |
| **Hooks** | `.claude/settings.local.json` | PreToolUse/PostToolUse hooks via `gad-daemon` |
| **Agent context** | `.claude/CLAUDE.md` | SQL queries and instructions for the agent |

Hooks record every tool call automatically. The daemon starts on first
hook invocation and shuts down after 30 minutes of inactivity.

## What gad tracks

Every Read, Edit, Write, Bash, Grep, Glob, and Agent tool call is recorded:

- **File versions** — content-addressed by SHA-256, every snapshot stored
- **Reads** — exactly what was returned to the agent's context
- **Mutations** — before/after hashes, exact old_string/new_string for edits
- **Sessions** — full conversation turns with token counts
- **Plans** — immutable snapshots with supersedence chains
- **Parsed structures** — tree-sitter AST nodes (functions, classes, etc.)
- **Semantic chunks** — goals, constraints, facts, decisions, risks with relations

## Slash commands

Install the plugin (run `/plugin marketplace add /path/to/gad` then `/plugin install gad` — `gad init` prints the exact commands) to get:

| Command | What it does |
|---------|-------------|
| `/gad-review [session\|files]` | Review changes: verify reads-before-writes, check constraints, check completeness |
| `/plan-review [files\|description]` | Build a constraint map before implementing changes |
| `/gad-status` | Show tracking summary |
| `/gad-history <file>` | Show version history for a file |
| `/gad-context <file>` | Show what was read before changes to a file |

## Querying

All data lives in `.gad/gad.db`. Query with `gad query` or `sqlite3`:

```bash
gad query "SELECT path, current_hash FROM tracked_files LIMIT 10"
sqlite3 .gad/gad.db "SELECT * FROM sessions ORDER BY started_at DESC LIMIT 5"
```

### Key queries

```sql
-- What was read before the last edit?
SELECT tcr.file_path, tcr.read_type, tc.tool_name
FROM tool_call_reads tcr
JOIN tool_calls tc ON tcr.tool_call_id = tc.id
WHERE tc.session_id = (SELECT id FROM sessions ORDER BY started_at DESC LIMIT 1)
  AND tc.id < (SELECT id FROM tool_calls WHERE is_mutation = 1 ORDER BY id DESC LIMIT 1)
ORDER BY tc.id;

-- Topical signposts pointing at a file
SELECT sc.topic_label, sc.content
FROM semantic_chunks sc
JOIN semantic_relations sr ON sc.content_hash = sr.chunk_hash
WHERE sr.target_hash IN (SELECT content_hash FROM file_versions WHERE path = 'PATH');

-- Mutations to a file
SELECT tcm.mutation_type, tcm.old_string, tcm.new_string, tc.started_at
FROM tool_call_mutations tcm
JOIN tool_calls tc ON tcm.tool_call_id = tc.id
WHERE tcm.file_path = 'PATH'
ORDER BY tc.started_at;
```

See [QUERY_COOKBOOK.md](QUERY_COOKBOOK.md) for 10 more SQL patterns.

## How it works

```
Claude Code session
     |
  hook fires (PreToolUse / PostToolUse)
     |
  gad-daemon hook pre/post  (reads JSON from stdin)
     |
  gad-daemon (long-lived, Unix socket at .gad/gad.sock)
     |
  Gad library → SQLite (WAL) + CAS blob store + tree-sitter
```

The daemon auto-starts on first hook call, keeps the database and parser
caches alive, and exits after 30 minutes of inactivity. Each repo gets its
own daemon instance.

## Library API

```typescript
import { Gad, MockEmbedder } from 'gad';

const gad = Gad.init('/path/to/repo');
const version = gad.snapshotFile('src/main.ts');
const history = gad.getFileHistory('src/main.ts');

// Topical signposts: short summaries pointing at evidence. No taxonomy.
const chunk = gad.createChunk({
  content: 'Parameterized query pattern across the database layer',
  topicLabel: 'sql-safety',
});
gad.relateChunk(chunk.contentHash, 'blob', version.contentHash);

// Similarity hops (embedder is pluggable — see src/semantic/embeddings.ts)
const embedder = new MockEmbedder(16); // or createDefaultEmbedder() for SFR-400M
await gad.embedAndStoreChunk(embedder, chunk.contentHash, chunk.content);
const similar = await gad.findSimilarChunks(embedder, 'how do we prevent SQL injection', 5);

const allSignposts = gad.listChunks();
const graph = gad.walkDependencies(chunk.contentHash, { maxDepth: 3 });
gad.close();
```

## Customizing

gad is designed to be cloned and modified:

- **Skills** — edit `plugin/skills/gad-review/SKILL.md` to change review workflows
- **Commands** — edit `plugin/commands/*.md` to modify slash commands
- **Schema** — add migrations in `src/db/migrations/` (skills update in same commit)
- **Hooks** — edit `plugin/hooks/hook.mjs` to change what gets tracked
- **Bootstrap** — edit `src/bootstrap.ts` to change semantic graph population

## CLI reference

```
gad init                     Initialize + install hooks + import history
  --bootstrap                Also populate semantic graph
  --no-snapshot              Skip file snapshot
  --no-import                Skip session import and git replay

gad status                   Show tracking status
gad snapshot [patterns...]   Snapshot files
gad parse                    Parse files with tree-sitter
gad import sessions          Import Claude Code session logs
gad import git-history       Backfill from git history
gad bootstrap                Populate semantic graph via agent
gad query "SQL"              Query the database
gad setup-hooks              Install hooks in current project
gad help                     Show help
```

## Development

```bash
npm test                 # unit + integration (443 tests)
npm run test:all         # all 549 tests across 5 levels
npm run build            # build with tsup (CJS + ESM)
```
