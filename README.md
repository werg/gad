# gad

Track agentic file modifications in SQLite with AST parsing and semantic review.

## Install

```bash
git clone <repo-url> ~/gad
cd ~/gad
npm install
npm link
```

This puts `gad` and `gad-daemon` on your PATH.

```bash
gad help          # verify installation
```

## Set up a project

```bash
cd ~/myproject
gad init                    # snapshot files, import sessions, install hooks
gad init --bootstrap        # also populate semantic graph ($0.05-0.15)
```

This creates:

- `.gad/` -- SQLite database (`gad.db`) and content-addressed blob store
- `.claude/settings.local.json` -- hooks for automatic tracking via `gad-daemon`
- `.claude/CLAUDE.md` -- gad context and SQL queries for the agent

### Optional: install the plugin for slash commands

In a Claude Code session:

```
/plugin install ~/gad/plugin
```

This adds `/gad-status`, `/gad-history`, and `/gad-context` commands.

## How it works

```
Claude Code / Agents SDK
         |
    hook fires (PreToolUse / PostToolUse)
         |
    gad-daemon (long-lived process, Unix socket)
         |
    Gad library (FileTracker, ToolCallTracker, SessionTracker, ...)
         |
    SQLite (WAL mode) + CAS blob store + tree-sitter
```

Hooks in `.claude/settings.local.json` call `gad-daemon hook pre` and `gad-daemon hook post`.
The daemon auto-starts on first hook invocation and keeps the database connection and tree-sitter
caches alive across tool calls. Each repo gets its own daemon instance at `.gad/gad.sock`.

## Querying

All data lives in `.gad/gad.db`. Query with `gad query` or `sqlite3` directly.

```bash
# CLI
gad query "SELECT path, current_hash FROM tracked_files LIMIT 10"

# sqlite3
sqlite3 .gad/gad.db "SELECT * FROM sessions ORDER BY started_at DESC LIMIT 5"
```

### Key queries

**What files are tracked?**
```sql
SELECT path, current_hash, is_deleted FROM tracked_files ORDER BY path;
```

**What was read before the last edit?**
```sql
SELECT tcr.file_path, tcr.read_type, tc.tool_name
FROM tool_call_reads tcr
JOIN tool_calls tc ON tcr.tool_call_id = tc.id
WHERE tc.session_id = (SELECT id FROM sessions ORDER BY started_at DESC LIMIT 1)
  AND tc.id < (SELECT id FROM tool_calls WHERE is_mutation = 1 ORDER BY id DESC LIMIT 1)
ORDER BY tc.id;
```

**Mutations to a file:**
```sql
SELECT tcm.mutation_type, tcm.old_string, tcm.new_string, tc.started_at
FROM tool_call_mutations tcm
JOIN tool_calls tc ON tcm.tool_call_id = tc.id
WHERE tcm.file_path = 'src/auth.ts'
ORDER BY tc.started_at;
```

**Semantic chunks (goals, constraints, facts):**
```sql
SELECT chunk_type, content FROM semantic_chunks ORDER BY first_seen_at;
```

**Chunks related to a file:**
```sql
SELECT sc.chunk_type, sc.content
FROM semantic_chunks sc
JOIN semantic_relations sr ON sc.content_hash = sr.chunk_hash
WHERE sr.target_type = 'blob'
  AND sr.target_hash IN (SELECT content_hash FROM file_versions WHERE path = 'src/auth.ts');
```

See [QUERY_COOKBOOK.md](QUERY_COOKBOOK.md) for more SQL patterns.

## Library API

```typescript
import { Gad } from 'gad';

// Initialize (creates .gad/)
const gad = Gad.init('/path/to/repo', {
  trackPatterns: ['src/**/*.ts'],
  ignorePatterns: ['.git/**', '.gad/**', 'node_modules/**'],
});

// Or open existing
const gad = Gad.open('/path/to/repo');

// File tracking
const version = gad.snapshotFile('src/main.ts', { sessionId: session.id });
const tracked = gad.getTrackedFiles();
const history = gad.getFileHistory('src/main.ts');
const content = gad.getFileContent(version.contentHash);

// Sessions and tool calls
const session = gad.createSession({ source: 'manual' });
const handle = gad.beginToolCall({
  sessionId: session.id,
  toolName: 'Edit',
  parameters: { file_path: 'src/auth.ts' },
  isMutation: true,
});
handle.recordRead({ readType: 'file', filePath: 'src/auth.ts', contentHash: hash });
handle.recordMutation({ filePath: 'src/auth.ts', beforeHash, afterHash, mutationType: 'edit' });
handle.complete('Edit applied');

// Semantic graph
const chunk = gad.createChunk({
  content: 'Auth must use async token fetching',
  chunkType: 'constraint',
  attribution: 'user',
});
gad.relateChunk(chunk.contentHash, 'blob', fileContentHash);

// Tree-sitter parsing
const structures = await gad.parseFileVersion({
  filePath: 'src/auth.ts',
  contentHash: version.contentHash,
  content: fileContent,
});
const functions = gad.getStructures(contentHash, { nodeTypes: ['function_declaration'] });

// Raw SQL
const rows = gad.query('SELECT * FROM sessions LIMIT 5');

gad.close();
```

## Agents SDK integration

```typescript
import { query } from '@anthropic-ai/claude-agent-sdk';
import { Gad } from 'gad';

const gad = Gad.open('/path/to/repo');
const hooks = gad.createAgentHooks();

for await (const msg of query({
  prompt: 'Refactor the auth module',
  options: {
    hooks: hooks.sdkHooks,
    allowedTools: ['Read', 'Edit', 'Write', 'Bash', 'Grep', 'Glob'],
  },
})) {
  hooks.recordMessage(msg);
}

hooks.close();
gad.close();
```

## CLI reference

```
gad init [patterns...]       Initialize tracking + install hooks
  --no-snapshot              Skip initial file snapshot
  --no-import                Skip session import, git replay, and parsing
  --bootstrap                Also populate semantic graph

gad status                   Show tracking status
gad snapshot [patterns...]   Snapshot files
gad parse                    Parse files with tree-sitter

gad import sessions          Import Claude Code session logs
gad import git-history       Backfill from git history

gad bootstrap [files...]     Populate semantic graph via agent
  --model <model>            Model to use (default: claude-haiku-4-5-20251001)
  --max-turns <n>            Max agent turns (default: 15)

gad query "SQL"              Query the gad database
gad setup-hooks              Install hooks in current project
gad help                     Show this help
```

## Development

```bash
npm test                 # unit + integration tests
npm run test:unit        # unit tests only
npm run test:integration # integration tests
npm run test:sdk         # Agents SDK tests (needs API key)
npm run test:cli         # CLI hook + daemon tests
npm run test:all         # all test suites
npm run build            # build with tsup (CJS + ESM)
```

### Project structure

```
src/
  gad.ts                 # Main Gad class
  cli.ts                 # gad CLI
  setup.ts               # Hook and CLAUDE.md installation
  db/                    # SQLite database, migrations
  cas/                   # Content-addressed blob store
  tracking/              # File, session, tool call, plan trackers
  parsing/               # Tree-sitter AST parsing
  semantic/              # Chunk store and graph
  hooks/                 # Claude Code and Agents SDK hooks
  daemon/                # Long-lived daemon (Unix socket)
  ingest/                # JSONL session log parser
  git/                   # Git context helpers
plugin/
  hooks/                 # Plugin hook scripts
  skills/                # Plugin skills (gad-context)
  commands/              # Slash commands (gad-status, gad-history, gad-context)
```
