# gad

Fine-grained, SQL-based tracking of agentic file modifications in conversation context.

## What it does

- **Tracks every file read and mutation** made by AI agents, recording before/after content hashes, exact edit substitutions, tool call parameters, and session context
- **Parses file structure with tree-sitter** to track functions, classes, and other AST nodes across versions, enabling queries like "show me all versions of function X" or "was this code moved?"
- **Maintains a semantic graph** of goals, constraints, facts, and decisions related to tracked files, plans, and code structures, with supersedence chains for evolving understanding
- **Works alongside git** as a complementary layer, providing content-addressed storage and SQL-queryable history that git does not offer

## Quick Start

```bash
npm install gad
```

```typescript
import { Gad } from 'gad';

// Initialize gad in a repo (creates .gad/ directory, SQLite DB, blob store)
const gad = Gad.init('/path/to/repo');

// Snapshot existing files
gad.snapshotAll(['src/**/*.ts']);

// Track a session
const session = gad.createSession({ source: 'manual' });

// Snapshot a file after modification
const version = gad.snapshotFile('src/index.ts', { sessionId: session.id });

// Query file history
const history = gad.getFileHistory('src/index.ts');

// Open an existing gad instance
const gad2 = Gad.open('/path/to/repo');

// Done
gad.close();
```

## Library API

### Initialization

```typescript
// Create a new .gad/ directory and initialize the database
const gad = Gad.init('/path/to/repo', {
  trackPatterns: ['src/**/*.ts', 'lib/**/*.js'],  // default: ['**/*']
  ignorePatterns: ['.git/**', '.gad/**', 'node_modules/**'],
  parseLanguages: ['typescript', 'python'],        // default: all available
});

// Open an existing instance
const gad = Gad.open('/path/to/repo');
```

### File Tracking

```typescript
// Snapshot a file (hash, store blob, record version)
const version = gad.snapshotFile('src/main.ts', {
  sessionId: session.id,
  toolCallId: handle.id,
});

// Snapshot multiple files by glob patterns
const versions = gad.snapshotAll(['src/**/*.ts']);

// Query current state
const tracked = gad.getTrackedFile('src/main.ts');
const allTracked = gad.getTrackedFiles();

// File history
const history = gad.getFileHistory('src/main.ts', {
  branch: 'main',
  limit: 50,
  since: '2025-01-01T00:00:00Z',
});

// Read content by hash
const content = gad.getFileContent(version.contentHash);

// Diff two versions
const diff = gad.diffVersions(hashA, hashB);
```

### Sessions and Tool Calls

```typescript
// Create a session
const session = gad.createSession({
  source: 'agents_sdk',  // 'claude_code', 'agents_sdk', 'manual'
  parentSessionId: parentId,  // for subagent sessions
  metadata: { model: 'claude-sonnet-4-20250514' },
});

// Record conversation turns
gad.recordTurn({
  sessionId: session.id,
  role: 'user',
  content: 'Refactor the auth module',
  turnIndex: 0,
});

// Track tool calls with reads and mutations
const handle = gad.beginToolCall({
  sessionId: session.id,
  toolName: 'Edit',
  parameters: { file_path: 'src/auth.ts', old_string: '...', new_string: '...' },
  isMutation: true,
});

handle.recordRead({
  readType: 'file',
  filePath: 'src/auth.ts',
  contentHash: beforeHash,
  sourceBlobHash: fullFileBlobHash,
  startLine: 10,
  endLine: 25,
});

handle.recordMutation({
  filePath: 'src/auth.ts',
  beforeHash,
  afterHash,
  mutationType: 'edit',
  oldString: 'const token = getToken();',
  newString: 'const token = await getToken();',
});

handle.complete('Edit applied');

// End session
gad.endSession(session.id);
```

### Plans

```typescript
const plan = gad.recordPlan({
  sourcePath: '~/.claude/plans/auth-refactor.md',
  content: '# Auth Refactor\n- [ ] Make getToken async\n- [ ] Update callers',
  title: 'Auth Refactor',
  sessionId: session.id,
});

// Supersede a plan
const newPlan = gad.recordPlan({ content: updatedContent, sessionId: session.id });
gad.supersedePlan(plan.id, newPlan.id);

// Query plans
const active = gad.getActivePlans();
const chain = gad.getPlanChain(plan.id);
const history = gad.getPlanHistory('~/.claude/plans/auth-refactor.md');
```

### Semantic Graph

```typescript
// Create a semantic chunk
const chunk = gad.createChunk({
  content: 'The auth module must use async token fetching',
  chunkType: 'constraint',
  attribution: 'user',
  sourceSessionId: session.id,
  relations: [
    { targetType: 'blob', targetHash: fileContentHash },
  ],
});

// Add more relations
gad.relateChunk(chunk.contentHash, 'parsed_structure', functionContentHash);

// Supersede a chunk when understanding evolves
const updated = gad.createChunk({
  content: 'The auth module must use async token fetching with retry logic',
  chunkType: 'constraint',
});
gad.supersedeChunk(chunk.contentHash, updated.contentHash);

// Query the graph
const related = gad.getChunksFor('blob', fileContentHash);
const active = gad.getActiveChunks({ chunkTypes: ['goal', 'constraint'] });
const graph = gad.walkDependencies(chunk.contentHash, { maxDepth: 3 });
```

### Tree-sitter Parsing

```typescript
// Parse a file version
const structures = await gad.parseFileVersion({
  filePath: 'src/auth.ts',
  contentHash: version.contentHash,
  content: fileContent,
});

// Query structures
const functions = gad.getStructures(contentHash, {
  nodeTypes: ['function_declaration'],
});

const matches = gad.findByName('getToken', {
  nodeType: 'function_declaration',
  filePath: 'src/auth.ts',
});

// Detect code moves (same content hash, different path/name)
const moved = gad.findByContentHash(structureContentHash);

// Languages
const langs = gad.getSupportedLanguages();
```

## Agents SDK Integration

Use `createAgentHooks` with the Anthropic Agents SDK `query()` to automatically track all tool calls, reads, and mutations.

```typescript
import { query } from '@anthropic-ai/claude-agent-sdk';
import { Gad } from 'gad';

const gad = Gad.open('/path/to/repo');
const hooks = gad.createAgentHooks();

for await (const msg of query({
  prompt: 'Refactor the auth module to use async tokens',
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

`hooks.sdkHooks` provides `PreToolUse` and `PostToolUse` arrays. `hooks.recordMessage(msg)` records session lifecycle and conversation turns. Subagent sessions are tracked via the session stack when `Agent` tool calls are detected.

## Claude Code Hook Setup

gad integrates with Claude Code via the plugin hook system. A daemon process keeps the Gad instance alive across hook invocations.

### 1. Initialize gad in your repo

```bash
cd /path/to/repo
node -e "const { Gad } = require('gad'); Gad.init('.');"
```

### 2. Install the hooks plugin

```typescript
import { setupHooks } from 'gad';

// Writes hooks.json to ~/.claude/plugins/gad/hooks/
const pluginDir = setupHooks();
```

This creates the plugin at `~/.claude/plugins/gad/hooks/hooks.json` which registers `PreToolUse` and `PostToolUse` hooks for Edit, Write, Read, Bash, Grep, Glob, and Agent tools.

### 3. Start the daemon

```bash
npx gad-daemon start              # starts daemon at .gad/gad.sock
npx gad-daemon status             # check if daemon is running
npx gad-daemon stop               # stop the daemon
```

The daemon auto-starts when a hook fires if it is not already running. Each repo has its own daemon instance. Hook scripts resolve the target daemon via `git rev-parse --show-toplevel` to find the repo root.

## Query Examples

gad exports typed query helpers for common patterns.

```typescript
import {
  getAssumptionsForChange,
  getFunctionHistory,
  detectMoves,
  findPotentialContradictions,
  getChangeContext,
  getSessionTimeline,
  getFileTimeline,
  getSupersedenceHistory,
} from 'gad';

// What did the agent read before making this edit?
const assumptions = getAssumptionsForChange(gad.db, toolCallId);
// Returns: Array<{ read: ToolCallRead; toolCall: ToolCall }>

// Show all versions of a function across file history
const history = getFunctionHistory(gad.db, 'getToken', {
  nodeType: 'function_declaration',
  filePath: 'src/auth.ts',
});
// Returns: Array<{ structure: ParsedStructure; fileVersion: FileVersion }>

// Detect code that was moved or renamed (same content hash, different location)
const moves = detectMoves(gad.db, { minContentSize: 50 });
// Returns: Array<{ contentHash; occurrences: Array<{ structure; fileVersion }> }>

// Find potential contradictions (active chunks sharing relation targets)
const contradictions = findPotentialContradictions(gad.db, { minOverlap: 2 });
// Returns: Array<{ chunkA; chunkB; sharedTargets; overlapCount }>
```

## Raw SQL

For queries not covered by the helpers, use `gad.query()` with raw SQL against the schema.

```typescript
// Find all reads in a session that occurred before a specific tool call
const reads = gad.query<{
  file_path: string;
  content_hash: string;
  start_line: number | null;
  end_line: number | null;
}>(`
  SELECT tcr.file_path, tcr.content_hash, tcr.start_line, tcr.end_line
  FROM tool_call_reads tcr
  JOIN tool_calls tc ON tcr.tool_call_id = tc.id
  WHERE tc.session_id = ?
    AND tc.started_at < (SELECT started_at FROM tool_calls WHERE id = ?)
  ORDER BY tc.started_at
`, [sessionId, toolCallId]);
```

See [QUERY_COOKBOOK.md](QUERY_COOKBOOK.md) for more SQL patterns.

## Configuration

`.gad/config.json` is created on `Gad.init()`:

```json
{
  "version": 1,
  "repoRoot": "/absolute/path/to/repo",
  "trackPatterns": ["**/*"],
  "respectGitignore": true,
  "ignorePatterns": [".git/**", ".gad/**"],
  "planDirectories": ["~/.claude/plans"],
  "treeSitter": {
    "enabled": true,
    "languages": [],
    "nodeFilter": null
  },
  "sqlite": {
    "busyTimeout": 5000,
    "walMode": true
  }
}
```

## Architecture

```
┌─────────────────────────────────────────────────────┐
│                   Consumer Layer                     │
│  Claude Code Hooks │ Agents SDK │ Background Agents  │
└────────────┬───────┴────────────┴───────┬────────────┘
             │                            │
             ▼                            ▼
┌─────────────────────────────────────────────────────┐
│                    gad API (Gad class)               │
│                                                      │
│  FileTracker  ToolCallTracker  SessionTracker        │
│  PlanTracker  TreeSitterParser SemanticGraph          │
│  SessionImporter  QueryEngine                        │
└──────┬──────────────────┬───────────────────┬────────┘
       │                  │                   │
       ▼                  ▼                   ▼
┌──────────────┐  ┌──────────────┐  ┌─────────────────┐
│  CAS Blob    │  │   SQLite     │  │  web-tree-sitter│
│  Store       │  │   (WAL mode) │  │   (WASM grammars│
│  .gad/blobs/ │  │  .gad/gad.db │  │    per-lang)    │
└──────────────┘  └──────────────┘  └─────────────────┘
```

gad runs in two modes:

- **Library mode**: imported directly into a Node.js process. The `Gad` class is instantiated and methods called in-process. Suitable for Agents SDK integration and programmatic use.
- **Daemon mode**: a long-lived process with a Unix socket interface. Claude Code hooks connect to the daemon, which keeps the Gad instance and tree-sitter caches alive across hook invocations.

Both modes use the same `Gad` class internally.

### Directory layout

```
<repo-root>/
  .gad/
    gad.db              # SQLite database (WAL mode)
    config.json         # gad configuration
    blobs/              # CAS blob store
      ab/
        cdef01234...    # SHA-256 content-addressed blobs
```

## Development

```bash
npm test                 # run unit + integration tests
npm run test:unit        # unit tests only
npm run test:integration # integration tests only
npm run test:sdk         # Agents SDK tests (needs API key)
npm run test:cli         # CLI hook + daemon tests
npm run test:eval        # semantic evaluation tests (needs API key)
npm run test:all         # all test suites
npm run build            # build with tsup (CJS + ESM)
```
