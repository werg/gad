# gad — Design Document

## 1. Overview

gad is a TypeScript library that provides fine-grained, SQL-based tracking of agentic file modifications in conversation context. It sits alongside git, recording every read and mutation made by AI agents, the plans that motivated them, the parsed structures they affected, and a semantic graph of goals, constraints, and facts derived from this activity.

### Goals

- **Complete edit provenance**: every file mutation is recorded with before/after content hashes, exact substitutions (for edit operations), the tool call that made it, and the session/conversation context
- **Read tracking**: every read records exactly what was returned and injected into the agent's context (by content hash, line range, and parsed sub-structures), establishing the information basis for subsequent changes
- **Content-addressed storage**: file versions identified by SHA-256 content hash, stored in a CAS blob store on disk
- **Git branch awareness**: all records tagged with the active git branch; gad's own branching model can be added later
- **Plan tracking**: immutable snapshots of plan files with a superseded-by relation, tied to sessions and changes
- **Tree-sitter parsing**: full AST node extraction for all tracked file versions across all supported languages, queryable by content hash, name, and type to track moves and refactors
- **Semantic graph**: text chunks (goals, constraints, facts, decisions, risks) related to files, plans, parsed structures, and other chunks, with supersedence chains
- **Multi-agent support**: concurrent agent sessions can read/write through SQLite WAL mode
- **Library-first**: consumed as a TypeScript import with a documented API; raw SQL access for advanced queries

### Non-Goals (for now)

- Web UI or visualization
- Real-time file system watching (all changes go through gad's API)
- Distributed/multi-machine coordination
- Git replacement (gad is complementary to git)

---

## 2. Architecture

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

### Execution Modes

gad can run in two modes:

- **Library mode**: imported directly into a Node.js process. The `Gad` class is instantiated and used in-process. Suitable for Agents SDK integration and programmatic use.
- **Daemon mode**: a long-lived process with a Unix socket or HTTP interface. Claude Code hooks connect to the daemon, which keeps the Gad instance (and tree-sitter caches) alive across hook invocations. This avoids cold-start overhead per tool call.

Both modes use the same `Gad` class internally. The daemon is a thin server wrapper around the library API.

### Directory Layout

```
<repo-root>/
  .gad/
    gad.db              # SQLite database (WAL mode)
    gad.db-wal          # WAL file (auto-managed)
    gad.db-shm          # shared memory (auto-managed)
    config.json         # gad configuration
    blobs/              # CAS blob store
      ab/
        cdef01234...    # blob files: first 2 hex chars as dir prefix
```

---

## 3. Content-Addressed Blob Store

### Design

- **Hash function**: SHA-256 (hex-encoded, lowercase)
- **Storage layout**: `.gad/blobs/{hash[0:2]}/{hash}` — 256 prefix directories for filesystem scalability
- **Content**: stored verbatim (no compression for v1; zlib compression as a future optimization)
- **Write semantics**: idempotent — writing the same content twice is a no-op (check hash existence before write)
- **Concurrency**: safe for concurrent writes due to content addressing (same content → same path)
- **Blob metadata**: tracked in the `blobs` SQLite table (hash, size, created_at)

### Operations

```
store(content: Buffer | string) → hash
retrieve(hash: string) → Buffer | null
exists(hash: string) → boolean
```

The blob store is the single source of truth for file content. All other tables reference content by hash.

---

## 4. Data Model (SQLite Schema)

### 4.1 Blobs (metadata only; content on disk)

```sql
CREATE TABLE blobs (
  hash TEXT PRIMARY KEY,            -- SHA-256 hex
  size INTEGER NOT NULL,
  mime_type TEXT,                    -- detected or inferred
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
```

### 4.2 Tracked Files

Maintains the current state of every tracked file per git branch.

```sql
CREATE TABLE tracked_files (
  path TEXT NOT NULL,               -- relative to repo root
  git_branch TEXT NOT NULL,
  current_hash TEXT REFERENCES blobs(hash),
  is_deleted INTEGER NOT NULL DEFAULT 0,
  last_modified TEXT NOT NULL DEFAULT (datetime('now')),
  fs_mtime INTEGER,                 -- filesystem mtime (ms since epoch) at last snapshot;
                                    -- used to skip re-hashing unchanged files during Bash mutation detection
  PRIMARY KEY (path, git_branch)
);
```

### 4.3 File Versions

Every recorded state of a file.

```sql
CREATE TABLE file_versions (
  id INTEGER PRIMARY KEY,
  path TEXT NOT NULL,
  content_hash TEXT NOT NULL REFERENCES blobs(hash),
  git_branch TEXT NOT NULL,
  git_commit TEXT,                  -- nearest git commit hash if known
  session_id TEXT REFERENCES sessions(id),
  tool_call_id INTEGER REFERENCES tool_calls(id),
  recorded_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX idx_file_versions_path_branch ON file_versions(path, git_branch);
CREATE INDEX idx_file_versions_hash ON file_versions(content_hash);
CREATE INDEX idx_file_versions_session ON file_versions(session_id);
```

### 4.4 Sessions

```sql
CREATE TABLE sessions (
  id TEXT PRIMARY KEY,              -- UUID or claude code session ID
  parent_session_id TEXT REFERENCES sessions(id),  -- for subagent sessions
  source TEXT NOT NULL,             -- 'claude_code', 'agents_sdk', 'manual'
  project_path TEXT,                -- working directory
  git_branch TEXT,                  -- branch at session start
  started_at TEXT NOT NULL,
  ended_at TEXT,
  metadata TEXT                     -- JSON: model, config, etc.
);

CREATE INDEX idx_sessions_parent ON sessions(parent_session_id);
```

### 4.5 Conversation Turns

Full content of every conversation turn within a session. Content is stored as raw JSON when structured (Claude Code messages have arrays of text/tool_use/tool_result blocks) or plain text when simple.

```sql
CREATE TABLE conversation_turns (
  id INTEGER PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id),
  role TEXT NOT NULL,               -- 'user', 'assistant', 'system', 'tool_result'
  content TEXT NOT NULL,            -- full content
  content_format TEXT NOT NULL DEFAULT 'text',  -- 'text' or 'json' (for structured Claude messages)
  turn_index INTEGER NOT NULL,
  token_count INTEGER,              -- if known
  timestamp TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX idx_turns_session ON conversation_turns(session_id, turn_index);
```

### 4.6 Tool Calls

```sql
CREATE TABLE tool_calls (
  id INTEGER PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id),
  turn_id INTEGER REFERENCES conversation_turns(id),
  tool_name TEXT NOT NULL,          -- 'Edit', 'Write', 'Read', 'Bash', 'Glob', 'Grep', etc.
  parameters TEXT,                  -- JSON: full parameters
  result_summary TEXT,              -- JSON or text: abbreviated result
  is_mutation INTEGER NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL DEFAULT (datetime('now')),
  completed_at TEXT,
  git_branch TEXT,
  git_commit TEXT
);

CREATE INDEX idx_tool_calls_session ON tool_calls(session_id);
CREATE INDEX idx_tool_calls_tool ON tool_calls(tool_name);
CREATE INDEX idx_tool_calls_time ON tool_calls(started_at);
```

### 4.7 Tool Call Reads

What a tool call read — establishes the information basis for subsequent changes.

```sql
CREATE TABLE tool_call_reads (
  id INTEGER PRIMARY KEY,
  tool_call_id INTEGER NOT NULL REFERENCES tool_calls(id),
  read_type TEXT NOT NULL DEFAULT 'file',  -- 'file', 'grep_match', 'glob_result', 'command_output'
  file_path TEXT,                   -- referenced file when applicable
  content_hash TEXT NOT NULL REFERENCES blobs(hash),  -- exact bytes injected into context
  source_blob_hash TEXT REFERENCES blobs(hash),       -- full file blob if read derived from a file
  start_line INTEGER,               -- line range within source file when applicable
  end_line INTEGER,
  byte_offset INTEGER,
  byte_length INTEGER,
  metadata TEXT                     -- JSON for tool-specific details (glob pattern, grep match index, etc.)
);

CREATE INDEX idx_reads_tool_call ON tool_call_reads(tool_call_id);
CREATE INDEX idx_reads_hash ON tool_call_reads(content_hash);
CREATE INDEX idx_reads_path ON tool_call_reads(file_path);
CREATE INDEX idx_reads_source_blob ON tool_call_reads(source_blob_hash);
```

### 4.8 Tool Call Mutations

What a tool call changed, including exact substitutions for edit operations.

```sql
CREATE TABLE tool_call_mutations (
  id INTEGER PRIMARY KEY,
  tool_call_id INTEGER NOT NULL REFERENCES tool_calls(id),
  file_path TEXT NOT NULL,          -- primary affected path; destination path for renames
  renamed_from_path TEXT,           -- source path for renames/moves
  before_hash TEXT REFERENCES blobs(hash),  -- null for new files
  after_hash TEXT REFERENCES blobs(hash),   -- null for deletions
  mutation_type TEXT NOT NULL,       -- 'edit', 'write', 'create', 'delete', 'bash', 'rename'
  old_string TEXT,                   -- for 'edit': exact old text
  new_string TEXT,                   -- for 'edit': exact new text
  description TEXT                   -- for 'bash': what changed
);

CREATE INDEX idx_mutations_tool_call ON tool_call_mutations(tool_call_id);
CREATE INDEX idx_mutations_path ON tool_call_mutations(file_path);
CREATE INDEX idx_mutations_renamed_from ON tool_call_mutations(renamed_from_path);
CREATE INDEX idx_mutations_before ON tool_call_mutations(before_hash);
CREATE INDEX idx_mutations_after ON tool_call_mutations(after_hash);
```

### 4.9 Plans

Immutable snapshots of plan files with supersedence.

```sql
CREATE TABLE plans (
  id INTEGER PRIMARY KEY,
  content_hash TEXT NOT NULL REFERENCES blobs(hash),
  source_path TEXT,                 -- e.g., ~/.claude/plans/abc123.md
  title TEXT,                       -- extracted from plan content
  content TEXT NOT NULL,            -- full plan text
  session_id TEXT REFERENCES sessions(id),
  tool_call_id INTEGER REFERENCES tool_calls(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  superseded_by INTEGER REFERENCES plans(id)
);

CREATE INDEX idx_plans_hash ON plans(content_hash);
CREATE INDEX idx_plans_session ON plans(session_id);
CREATE INDEX idx_plans_superseded ON plans(superseded_by);
```

### 4.10 Parsed Structures (Tree-sitter)

Structural AST nodes for every tracked file version. By default, stores only **named nodes with at least one named child** (`node.isNamed && node.namedChildCount > 0`). This cross-language heuristic captures all declarations, statements, and compound expressions while excluding leaf atoms (identifiers, literals, comments). Configurable to include leaves for finer-grained tracking.

Parsed structures link to file versions transitively: `parsed_structures.file_content_hash` → `file_versions.content_hash`. To find all parsed structures for a specific file version, join on `file_content_hash = content_hash AND file_path = path`.

```sql
CREATE TABLE parsed_structures (
  id INTEGER PRIMARY KEY,
  file_content_hash TEXT NOT NULL REFERENCES blobs(hash),
  file_path TEXT NOT NULL,          -- path at time of parsing
  language TEXT NOT NULL,           -- 'typescript', 'python', etc.
  node_type TEXT NOT NULL,          -- tree-sitter node type: 'function_declaration', etc.
  node_name TEXT,                   -- extracted identifier name, if applicable
  content_hash TEXT NOT NULL,       -- SHA-256 of this node's text
  content_size INTEGER NOT NULL,    -- byte length of node text
  start_byte INTEGER NOT NULL,
  end_byte INTEGER NOT NULL,
  start_row INTEGER NOT NULL,
  start_col INTEGER NOT NULL,
  end_row INTEGER NOT NULL,
  end_col INTEGER NOT NULL,
  parent_node_id INTEGER REFERENCES parsed_structures(id),
  depth INTEGER NOT NULL DEFAULT 0  -- nesting depth in AST
);

CREATE INDEX idx_parsed_file_hash ON parsed_structures(file_content_hash);
CREATE INDEX idx_parsed_content_hash ON parsed_structures(content_hash);
CREATE INDEX idx_parsed_name_type ON parsed_structures(node_name, node_type);
CREATE INDEX idx_parsed_type ON parsed_structures(node_type);
CREATE INDEX idx_parsed_path ON parsed_structures(file_path);
CREATE INDEX idx_parsed_parent ON parsed_structures(parent_node_id);
```

### 4.11 Semantic Chunks (topical signposts)

Topical signposts are short summaries pointing at evidence (files, code
regions, conversation turns). They are **not normative claims** — no
taxonomy of goal/constraint/fact/decision/risk. Each signpost is a
content-addressed piece of text with an optional short topic label for
listing UIs. **The content hash is the logical identity** — two signposts
with identical text are the same signpost. The canonical `semantic_chunks`
row stores the stable content identity; per-session provenance is recorded
separately in `semantic_chunk_mentions`.

Whether a signpost is "load-bearing" for a given review is a judgment an
agent makes at traversal time, not a property recorded in the schema.

```sql
CREATE TABLE semantic_chunks (
  content_hash TEXT PRIMARY KEY,    -- SHA-256 of content; this IS the identity
  content TEXT NOT NULL,            -- the topical summary, as written
  topic_label TEXT,                 -- optional short label for listing UIs
  first_seen_at TEXT NOT NULL DEFAULT (datetime('now'))
);
```

### 4.12 Semantic Chunk Mentions

Each time a chunk is asserted, restated, or reused, gad records a mention row. This preserves provenance without fragmenting identity.

```sql
CREATE TABLE semantic_chunk_mentions (
  id INTEGER PRIMARY KEY,
  chunk_hash TEXT NOT NULL REFERENCES semantic_chunks(content_hash),
  attribution TEXT,                 -- 'agent', 'user', 'system'
  source_session_id TEXT REFERENCES sessions(id),
  source_turn_id INTEGER REFERENCES conversation_turns(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (chunk_hash, attribution, source_session_id, source_turn_id)
);

CREATE INDEX idx_chunk_mentions_hash ON semantic_chunk_mentions(chunk_hash);
CREATE INDEX idx_chunk_mentions_session ON semantic_chunk_mentions(source_session_id);
```

### 4.13 Embeddings (similarity-search hop primitive)

Embeddings power the "no-extraction fallback" hop: given a query string,
find topically similar signposts or conversation turns via cosine
similarity over stored float32 vectors. Embedder is pluggable (see
`src/semantic/embeddings.ts`); the default is
`Salesforce/SFR-Embedding-Code-400M_R` via `@huggingface/transformers`.

Two parallel tables — one for signposts, one for turns — so the walking
agent can hop into either domain without an extra join. The `model` column
lets multiple embedders coexist in the same DB without collision; the
`dim` column lets queries reject mismatched vectors fast.

```sql
CREATE TABLE chunk_embeddings (
  chunk_hash TEXT NOT NULL REFERENCES semantic_chunks(content_hash),
  model TEXT NOT NULL,
  dim INTEGER NOT NULL,
  vector BLOB NOT NULL,             -- packed float32 little-endian
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (chunk_hash, model)
);

CREATE INDEX idx_chunk_embeddings_model ON chunk_embeddings(model);

CREATE TABLE turn_embeddings (
  turn_id INTEGER NOT NULL REFERENCES conversation_turns(id),
  model TEXT NOT NULL,
  dim INTEGER NOT NULL,
  vector BLOB NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (turn_id, model)
);

CREATE INDEX idx_turn_embeddings_model ON turn_embeddings(model);
```

### 4.14 Semantic Relations

Links from semantic chunks to any other tracked object. The relation semantics are expressed in the chunk text itself — this table only records that a chunk pertains to a target. **Targets use content identity by default**: for blobs, plans, parsed structures, and other semantic chunks, `target_hash` stores the hash of the content the chunk refers to. Follow-up queries expand that content identity transitively to occurrences, paths, newer versions, renames, and related structures. For entities without content hashes (sessions, tool calls), the entity ID is used.

```sql
CREATE TABLE semantic_relations (
  id INTEGER PRIMARY KEY,
  chunk_hash TEXT NOT NULL REFERENCES semantic_chunks(content_hash),
  target_type TEXT NOT NULL,        -- 'blob', 'plan', 'semantic_chunk',
                                   -- 'parsed_structure', 'tool_call', 'session'
  target_hash TEXT NOT NULL,        -- content identity hash for blob/plan/semantic_chunk/parsed_structure;
                                   -- id for tool_call/session
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX idx_relations_chunk ON semantic_relations(chunk_hash);
CREATE INDEX idx_relations_target ON semantic_relations(target_type, target_hash);
```

Common expansion rules:
- `blob` hash → all `file_versions` with that `content_hash`, then current and historical `tracked_files` rows by path/branch
- `parsed_structure` hash → all `parsed_structures` rows with that `content_hash`, then enclosing file versions and paths
- `plan` hash → all `plans` rows with that `content_hash`, then `source_path`, `session_id`, and supersedence chain
- `semantic_chunk` hash → chunk row, mentions, relations, and supersedence chain

This is intentional: a relation records "this chunk is about this content identity". Navigation to specific occurrences is a second query step.

### 4.15 Migrations

```sql
CREATE TABLE migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at TEXT NOT NULL DEFAULT (datetime('now'))
);
```

---

## 5. API Design

### 5.1 Initialization

```typescript
import { Gad } from 'gad';

// Initialize in a repo (creates .gad/ directory, DB, takes baseline snapshot)
const gad = await Gad.init('/path/to/repo', options?);

// Open existing gad instance
const gad = await Gad.open('/path/to/repo');

// Options
interface GadInitOptions {
  snapshotBaseline?: boolean;       // default: true — hash and record all existing files
  trackPatterns?: string[];         // glob patterns to track (default: all non-ignored files)
  ignorePatterns?: string[];        // additional patterns to ignore
  parseLanguages?: string[];        // tree-sitter languages to enable (default: all available)
  parseNodeFilter?: (node: TreeSitterNode) => boolean;  // filter which nodes to store
}
```

### 5.2 Blob Store

```typescript
interface BlobStore {
  store(content: string | Buffer): string;        // returns hash
  retrieve(hash: string): Buffer | null;
  retrieveString(hash: string): string | null;
  exists(hash: string): boolean;
  hash(content: string | Buffer): string;         // compute hash without storing
}

gad.blobs: BlobStore;
```

### 5.3 File Tracking

```typescript
// Snapshot a file: hash it, store the blob, record the version
gad.snapshotFile(path: string, opts?: {
  sessionId?: string;
  toolCallId?: number;
}): FileVersion;

// Get current tracked state
gad.getTrackedFile(path: string, branch?: string): TrackedFile | null;

// Get all tracked files
gad.getTrackedFiles(branch?: string): TrackedFile[];

// Get version history for a file
gad.getFileHistory(path: string, opts?: {
  branch?: string;
  limit?: number;
  since?: string;           // ISO datetime
}): FileVersion[];

// Get file content by hash
gad.getFileContent(hash: string): string | null;

// Diff two versions (returns unified diff; uses `diff` npm package as fallback
// when exact substitution info is not available from tool call mutations)
gad.diffVersions(hashA: string, hashB: string): string;

// Take baseline snapshot of all tracked files
gad.snapshotAll(sessionId?: string): FileVersion[];
```

### 5.4 Tool Call Tracking

```typescript
// Record a tool call (returns mutable handle for adding reads/mutations)
gad.beginToolCall(params: {
  sessionId: string;
  turnId?: number;
  toolName: string;
  parameters?: Record<string, unknown>;
  gitBranch?: string;              // auto-detected if omitted
}): ToolCallHandle;

interface ToolCallHandle {
  id: number;

  // Record exactly what this tool call injected into context.
  // `contentHash` is the hash of the returned bytes/snippet/path text.
  // `sourceBlobHash` links back to the full file version when the read came from a file.
  recordRead(params: {
    readType?: 'file' | 'grep_match' | 'glob_result' | 'command_output';
    filePath?: string;
    contentHash: string;
    sourceBlobHash?: string;
    startLine?: number;
    endLine?: number;
    byteOffset?: number;
    byteLength?: number;
    metadata?: Record<string, unknown>;
  }): void;

  // Record that this tool call mutated a file.
  // When beforeHash is null (new file), automatically adds the file to tracked_files.
  recordMutation(params: {
    filePath: string;               // destination path for rename
    renamedFromPath?: string;       // source path for rename
    beforeHash: string | null;     // null for new files → auto-creates tracked_files entry
    afterHash: string | null;      // null for deletions
    mutationType: 'edit' | 'write' | 'create' | 'delete' | 'bash' | 'rename';
    oldString?: string;            // for edit operations
    newString?: string;            // for edit operations
  }): void;

  // Mark tool call as complete
  complete(resultSummary?: string): void;
}
```

### 5.5 Session Tracking

```typescript
// Create a new session
gad.createSession(params: {
  id?: string;                     // auto-generated if omitted
  parentSessionId?: string;        // for subagent sessions
  source: 'claude_code' | 'agents_sdk' | 'manual';
  projectPath?: string;
  metadata?: Record<string, unknown>;
}): Session;

// Record a conversation turn
gad.recordTurn(params: {
  sessionId: string;
  role: 'user' | 'assistant' | 'system' | 'tool_result';
  content: string;                 // plain text or JSON string
  contentFormat?: 'text' | 'json'; // default: 'text'; use 'json' for structured Claude messages
  turnIndex: number;
  tokenCount?: number;
}): ConversationTurn;

// End a session
gad.endSession(sessionId: string): void;

// Import a past session from Claude Code JSONL logs
gad.importSessionFromLog(logPath: string): Session;

// Import all sessions from a Claude Code project
gad.importProjectSessions(projectPath: string): Session[];
```

### 5.6 Plan Tracking

```typescript
// Record a plan snapshot
gad.recordPlan(params: {
  sourcePath?: string;             // path to plan file
  content: string;                 // full plan text
  title?: string;
  sessionId?: string;
  toolCallId?: number;
}): Plan;

// Mark a plan as superseded
gad.supersedePlan(oldPlanId: number, newPlanId: number): void;

// Get plan history for a path
gad.getPlanHistory(sourcePath: string): Plan[];

// Find all recorded plan snapshots for a content identity
gad.getPlansByHash(contentHash: string): Plan[];

// Get current (non-superseded) plans
gad.getActivePlans(): Plan[];

// Get the supersedence chain for a plan
gad.getPlanChain(planId: number): Plan[];
```

### 5.7 Tree-sitter Parsing

```typescript
// Parse a file version and store all structures
gad.parseFileVersion(params: {
  filePath: string;
  contentHash: string;
  language?: string;               // auto-detected from extension if omitted
  includeLeaves?: boolean;         // default: false — include leaf nodes (identifiers, literals)
}): ParsedStructure[];

// Get all parsed structures for a file version
gad.getStructures(contentHash: string, opts?: {
  nodeTypes?: string[];            // filter by node type
  minDepth?: number;
  maxDepth?: number;
}): ParsedStructure[];

// Find structures by name across all versions
gad.findByName(name: string, opts?: {
  nodeType?: string;
  filePath?: string;               // scope to a specific file
  branch?: string;
}): ParsedStructure[];

// Find all occurrences of identical content across versions/files
gad.findByContentHash(contentHash: string): ParsedStructure[];

// Get the structures that were in scope for a read range
gad.getStructuresInRange(params: {
  fileContentHash: string;
  startLine: number;
  endLine: number;
}): ParsedStructure[];

// Get supported languages
gad.getSupportedLanguages(): string[];
```

### 5.8 Semantic Graph

All semantic graph operations use **content hashes** as identifiers.
`createChunk` returns the canonical topical signpost. Relations reference
content identity hashes by default, and callers use follow-up queries to
expand from an identity to occurrences, renamed paths, later versions, and
related artifacts. There is no taxonomy (no `chunkType`) and no
supersedence — those were removed in favor of traversal-time judgment
by the walking agent.

```typescript
// Create a topical signpost (upsert by content identity) and record one mention
gad.createChunk(params: {
  content: string;                  // the topical summary
  topicLabel?: string;              // optional short label for listing UIs
  attribution?: 'agent' | 'user' | 'system';
  sourceSessionId?: string;
  sourceTurnId?: number;
  relations?: Array<{
    targetType: string;
    targetHash: string;             // content hash for content-addressed targets; id for others
  }>;
}): SemanticChunk;

// Get all provenance mentions for a signpost
gad.getChunkMentions(chunkHash: string): SemanticChunkMention[];

// Add a relation from a signpost to a target
gad.relateChunk(chunkHash: string, targetType: string, targetHash: string): void;

// Get all signposts related to a target (by content identity hash)
gad.getChunksFor(targetType: string, targetHash: string): SemanticChunk[];

// List all signposts (no "active" qualifier — supersedence is gone)
gad.listChunks(opts?: {
  attribution?: string;             // filters by provenance mentions
  since?: string;
}): SemanticChunk[];

// Walk semantic dependencies: from a signpost, traverse its relations,
// find related signposts via shared targets, and continue recursively
gad.walkDependencies(startHash: string, opts?: {
  maxDepth?: number;                // default: 5
  targetTypes?: string[];           // filter which relation types to follow
}): DependencyGraph;

// Embeddings — similarity-search hop primitive. The Embedder is pluggable
// (see src/semantic/embeddings.ts for alternatives); default is
// Salesforce/SFR-Embedding-Code-400M_R via @huggingface/transformers.
gad.embedAndStoreChunk(embedder: Embedder, chunkHash: string, content: string): Promise<void>;
gad.embedAndStoreTurn(embedder: Embedder, turnId: number, content: string): Promise<void>;
gad.findSimilarChunks(embedder: Embedder, query: string, k: number): Promise<Array<{ chunkHash: string; score: number }>>;
gad.findSimilarTurns(embedder: Embedder, query: string, k: number): Promise<Array<{ turnId: number; score: number }>>;

interface DependencyGraph {
  nodes: Map<string, SemanticChunk | Plan | FileVersion | ParsedStructure>;
  edges: Array<{ from: string; to: string; relationType: string }>;
}
```

### 5.9 Query Engine

Direct SQL access for advanced queries.

```typescript
// Run a read-only SQL query
gad.query<T = unknown>(sql: string, params?: unknown[]): T[];

// Run a SQL statement (insert/update/delete)
gad.execute(sql: string, params?: unknown[]): { changes: number; lastInsertRowid: number };

// Transaction support
gad.transaction<T>(fn: (gad: Gad) => T): T;
```

### 5.10 Git Context

```typescript
// Get current git branch
gad.getCurrentBranch(): string | null;

// Get current git commit
gad.getCurrentCommit(): string | null;

// Detect files changed since a git commit
gad.getChangedFilesSince(commit: string): string[];
```

---

## 6. Integration Points

### 6.1 Claude Code Hooks

gad integrates with Claude Code via the plugin hook system. Hooks are registered in a plugin directory and fire on tool calls.

**Hook events used:**
- `PreToolUse` — before tool execution: snapshot target files (before-hash)
- `PostToolUse` — after tool execution: record mutation/read, snapshot after-hash

**Pre-hook behavior:**
- For mutating tools (Edit, Write): snapshot the target file (before-hash), store in daemon state keyed by tool use ID
- For Bash: hash all tracked (non-gitignored) files, using filesystem `mtime` to skip files unchanged since last snapshot
- For Read/Grep/Glob: no-op (content captured in post-hook)

**Post-hook behavior:**
- For Edit: record mutation with `old_string`/`new_string` from params (the primary diff mechanism), snapshot after hash
- For Write: record mutation with before/after hash
- For Bash: re-hash tracked files (filtering by `mtime` changes), record any detected mutations
- For Read: record exactly what was returned to context as a `file` read; `content_hash` is the returned bytes, `source_blob_hash` is the full file version
- For Grep: record one `grep_match` read per returned match snippet; if a file has three returned matches, insert three reads
- For Glob: record one `glob_result` read per returned path; `content_hash` hashes the exact returned path text
- For all: record the tool call with full parameters

**Read tracking semantics:** reads track only information that was returned and injected into the agent's context. A Grep that searched 1000 files but returned 3 matches records 3 reads, not 1000. Reads always hash the exact returned bytes; when the read came from a file, `source_blob_hash` links back to the full file content so later queries can expand from the injected snippet to the file version it came from.

**Hook registration** (as a Claude Code plugin at `~/.claude/plugins/gad/hooks/hooks.json`):
```json
{
  "description": "gad file tracking hooks",
  "hooks": {
    "PreToolUse": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "gad-daemon hook pre",
            "timeout": 30
          }
        ],
        "matcher": "Edit|Write|Read|Bash|Grep|Glob|Agent"
      }
    ],
    "PostToolUse": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "gad-daemon hook post",
            "timeout": 30
          }
        ]
      }
    ]
  }
}
```

**Multi-repo routing:** Hook scripts resolve the target daemon by running `git rev-parse --show-toplevel` in `cwd` to find the repo root, then connecting to `.gad/gad.sock` within that repo. Each repo has its own daemon instance.

Hook scripts communicate with the gad daemon (which keeps the Gad instance and tree-sitter caches alive) via Unix socket. The daemon receives tool name, parameters, and results via stdin from the hook scripts.

The library also exports programmatic hook handlers for direct (non-daemon) integration:

```typescript
import { createClaudeCodeHooks } from 'gad/hooks/claude-code';

const hooks = createClaudeCodeHooks(gad, sessionId);
// hooks.preToolUse(toolName, params) → void
// hooks.postToolUse(toolName, params, result) → void
```

### 6.2 Anthropic Agents SDK Integration

For agents built with the Anthropic Agents SDK (`@anthropic-ai/claude-agent-sdk`), gad provides in-process hooks that plug directly into the SDK's `query()` options:

```typescript
import { query } from '@anthropic-ai/claude-agent-sdk';
import { createAgentHooks } from 'gad/hooks/agents-sdk';

const gad = await Gad.open('/path/to/repo');
const hooks = createAgentHooks(gad);

for await (const msg of query({
  prompt: 'Your task here',
  options: {
    hooks: hooks.sdkHooks,  // PreToolUse + PostToolUse callbacks
    allowedTools: ['Read', 'Edit', 'Write', 'Bash', 'Grep', 'Glob'],
  },
})) {
  hooks.recordMessage(msg);   // Records session init, conversation turns
}
```

- `hooks.sdkHooks` — object with `PreToolUse` (snapshots before-state) and `PostToolUse` (records reads/mutations) hook arrays
- `hooks.recordMessage(msg)` — on `SystemMessage` init, creates gad session with SDK session_id; on `AssistantMessage`/`UserMessage`, records turns with `content_format: 'json'`
- Subagent sessions detected via `SubagentStart`/`SubagentStop` events, created with `parent_session_id`

### 6.3 Plan File Integration

Plans are captured through tool call hooks (when plan editing tools fire) and explicit API calls. The library monitors edits to plan files (detected by path pattern matching against known plan directories like `~/.claude/plans/`).

---

## 7. Tree-sitter Integration Details

### Runtime: web-tree-sitter (WASM)

gad uses `web-tree-sitter` (the WASM build) rather than the native `tree-sitter` package. This trades ~3x parsing speed for universal portability — no native compilation, no platform-specific build failures. Since gad is not latency-sensitive, this is the right tradeoff.

Grammar WASM files (`.wasm`) are bundled with or downloaded by gad for each supported language.

### Language Detection

File extension → language mapping, with override capability:

```typescript
const LANGUAGE_MAP: Record<string, string> = {
  '.ts': 'typescript', '.tsx': 'tsx',
  '.js': 'javascript', '.jsx': 'javascript',
  '.py': 'python',
  '.rs': 'rust',
  '.go': 'go',
  '.java': 'java',
  '.rb': 'ruby',
  '.c': 'c', '.h': 'c',
  '.cpp': 'cpp', '.hpp': 'cpp',
  '.cs': 'c_sharp',
  '.sh': 'bash', '.bash': 'bash',
  '.json': 'json',
  '.yaml': 'yaml', '.yml': 'yaml',
  '.toml': 'toml',
  '.html': 'html',
  '.css': 'css',
  '.md': 'markdown',
  // ... extensible
};
```

### Node Storage Strategy

- **Default: structural nodes only** — named nodes with `namedChildCount > 0`
- This cross-language heuristic captures all declarations, statements, and compound expressions while excluding leaf atoms (identifiers, literals, comments)
- **Configurable**: `includeLeaves: true` stores all named nodes including leaves, for finer-grained tracking
- Anonymous nodes (punctuation, keyword tokens) are never stored
- Each node stored with its content hash, enabling cross-version and cross-file matching

The `namedChildCount > 0` cutoff works across all tree-sitter grammars because it's a structural property of the parse tree, not dependent on naming conventions.

### Name Extraction

For nodes that represent declarations, extract the identifier name:
- `function_declaration` → name from first `identifier` child
- `class_declaration` → name from first `type_identifier` child
- `variable_declarator` → name from `identifier` child
- `method_definition` → name from `property_identifier` child
- etc., per language grammar

Name extraction is best-effort; the `node_name` field is nullable.

### Parsing Strategy

- Parse on demand when `snapshotFile` or `parseFileVersion` is called
- Cache parsed trees in memory per Gad instance lifetime (not persisted; tree-sitter trees are not serializable)
- For incremental parsing: if the previous tree for the same file is still in memory, use `tree.edit()` + `parser.parse()` for efficiency
- If not in memory, full re-parse (still fast — web-tree-sitter parses most files in < 30ms)
- In daemon mode, the tree cache persists across hook invocations, making incremental parsing effective

---

## 8. Semantic Graph Details

### Philosophy

The semantic graph is intentionally simple. A `semantic_chunk` is a piece of text that says something meaningful about the project — a goal, a constraint, a fact, a risk, a decision. The meaning of the chunk and its relationship to targets is expressed *in the text itself*, not in typed edges. The `semantic_relations` table only records *which content identities a chunk pertains to*.

This means:
- The relation type is not enumerated in the schema — it's in the prose
- An LLM or human reads the signpost to understand what's being pointed at
- Relations default to content identity, not a single occurrence row
- Follow-up queries expand an identity to occurrences, paths, renamed files, later versions, and neighboring structures
- The graph is queryable: "give me all signposts related to function X" returns text you can read and use to drive agentic exploration

### Contradictions and theory update (traversal-time, not stored)

Under the current model, **contradiction detection and theory update are
traversal-time judgments an agent makes by walking the graph**, not stored
structures. There is no `semantic_supersedence` table and no
`findPotentialContradictions()` query — those were deliberately removed.

When a walking agent (e.g., one using the `gad-review` skill) believes two
signposts contradict each other, or that a newer user turn supersedes an
earlier one, that conclusion lives in the agent's report, not in the
schema. This keeps gad's data layer agnostic about what's "current" or
"correct" and avoids materializing verdicts that depend on the reviewer's
question.

### Background Extraction Pattern

Background agents use gad's API to produce topical signposts:
1. Query recent sessions, turns, edits, plans
2. Read project files and conversation turns
3. Emit TOPIC + EVIDENCE pairs describing what each region is *about*
4. Write signposts back via `createChunk()` with proper relations to the
   cited evidence (files, parsed structures, turns)
5. Optionally embed signposts and turns so walking agents can find them
   via similarity search (`findSimilarChunks`, `findSimilarTurns`)

This is not built into gad — gad provides the storage and query API. The
extraction logic lives in the consuming agent prompt (see `src/bootstrap.ts`
for the reference extractor).

---

## 9. Concurrency Model

- **SQLite WAL mode**: enables concurrent readers with a single writer
- **gad as CRUD library**: each method call is a self-contained transaction
- **Multi-agent**: multiple Gad instances (in different processes) can safely operate on the same `.gad/` database
- **Blob store writes**: idempotent due to content addressing; no coordination needed
- **Busy timeout**: configured to wait (e.g., 5 seconds) if another writer holds the lock
- **No in-process locking**: SQLite handles all coordination

---

## 10. Configuration

`.gad/config.json`:

```json
{
  "version": 1,
  "repoRoot": "/absolute/path/to/repo",
  "trackPatterns": ["**/*"],
  "respectGitignore": true,          // filter out all gitignored files (default: true)
  "ignorePatterns": [                // additional patterns beyond .gitignore
    ".git/**",
    ".gad/**"
  ],
  "planDirectories": [
    "~/.claude/plans"
  ],
  "treeSitter": {
    "enabled": true,
    "languages": "all",
    "nodeFilter": null
  },
  "sqlite": {
    "busyTimeout": 5000,
    "walMode": true
  }
}
```

---

## 11. Key Query Patterns

These queries illustrate the kinds of questions gad can answer:

### "What assumptions went into this change?"

```sql
-- Given a mutation, find what the same session read before making it
SELECT tcr.file_path, tcr.content_hash, tcr.start_line, tcr.end_line
FROM tool_call_reads tcr
JOIN tool_calls tc ON tcr.tool_call_id = tc.id
WHERE tc.session_id = ?
  AND tc.started_at < (SELECT started_at FROM tool_calls WHERE id = ?)
ORDER BY tc.started_at;
```

### "What changed in this function across versions?"

```sql
-- Find all versions of a function by name
SELECT ps.*, fv.path, fv.recorded_at, b.size
FROM parsed_structures ps
JOIN file_versions fv ON ps.file_content_hash = fv.content_hash AND ps.file_path = fv.path
JOIN blobs b ON ps.content_hash = b.hash
WHERE ps.node_name = 'myFunction'
  AND ps.node_type = 'function_declaration'
ORDER BY fv.recorded_at;
```

### "Was this function moved or renamed?"

```sql
-- Find structures with the same content hash but different name or location
SELECT a.file_path AS old_path, a.node_name AS old_name,
       b.file_path AS new_path, b.node_name AS new_name,
       a.content_hash
FROM parsed_structures a
JOIN parsed_structures b ON a.content_hash = b.content_hash
WHERE (a.file_path != b.file_path OR a.node_name != b.node_name)
  AND a.file_content_hash != b.file_content_hash;
```

### "What topical signposts relate to this file?"

```sql
SELECT sc.*
FROM semantic_chunks sc
JOIN semantic_relations sr ON sc.content_hash = sr.chunk_hash
WHERE sr.target_type = 'blob'
  AND sr.target_hash IN (SELECT content_hash FROM file_versions WHERE path = ?);
```

### "What turns are topically similar to this query?" (similarity hop)

Cosine similarity over stored float32 vectors is not expressible in plain
SQL. Use the library API:

```typescript
const similar = await gad.findSimilarTurns(
  embedder,
  'where did we decide on SQL parameterization',
  5,
);
```

The underlying raw SQL just lists the embeddings for your model; the
cosine computation happens in JS. See `src/semantic/embeddings.ts`.

---

## 12. Type Definitions

See `src/types.ts` for the complete TypeScript type definitions. Key interfaces:

```typescript
interface TrackedFile {
  path: string;
  gitBranch: string;
  currentHash: string | null;
  isDeleted: boolean;
  lastModified: string;
}

interface FileVersion {
  id: number;
  path: string;
  contentHash: string;
  gitBranch: string;
  gitCommit: string | null;
  sessionId: string | null;
  toolCallId: number | null;
  recordedAt: string;
}

interface Session {
  id: string;
  parentSessionId: string | null;  // for subagent sessions
  source: 'claude_code' | 'agents_sdk' | 'manual';
  projectPath: string | null;
  gitBranch: string | null;
  startedAt: string;
  endedAt: string | null;
  metadata: Record<string, unknown> | null;
}

interface ConversationTurn {
  id: number;
  sessionId: string;
  role: 'user' | 'assistant' | 'system' | 'tool_result';
  content: string;
  contentFormat: 'text' | 'json';  // 'json' for structured Claude messages
  turnIndex: number;
  tokenCount: number | null;
  timestamp: string;
}

interface ToolCall {
  id: number;
  sessionId: string;
  turnId: number | null;
  toolName: string;
  parameters: Record<string, unknown> | null;
  resultSummary: string | null;
  isMutation: boolean;
  startedAt: string;
  completedAt: string | null;
  gitBranch: string | null;
  gitCommit: string | null;
}

interface Plan {
  id: number;
  contentHash: string;
  sourcePath: string | null;
  title: string | null;
  content: string;
  sessionId: string | null;
  toolCallId: number | null;
  createdAt: string;
  supersededBy: number | null;
}

interface ParsedStructure {
  id: number;
  fileContentHash: string;
  filePath: string;
  language: string;
  nodeType: string;
  nodeName: string | null;
  contentHash: string;
  contentSize: number;
  startByte: number;
  endByte: number;
  startRow: number;
  startCol: number;
  endRow: number;
  endCol: number;
  parentNodeId: number | null;
  depth: number;
}

interface SemanticChunk {
  contentHash: string;             // primary identity (SHA-256 of content)
  content: string;                 // the topical summary
  topicLabel: string | null;       // optional short label for listing UIs
  firstSeenAt: string;
}

interface SemanticChunkMention {
  id: number;
  chunkHash: string;
  attribution: 'agent' | 'user' | 'system' | null;
  sourceSessionId: string | null;
  sourceTurnId: number | null;
  createdAt: string;
}

interface ChunkEmbedding {
  chunkHash: string;
  model: string;                   // e.g. 'Salesforce/SFR-Embedding-Code-400M_R'
  dim: number;
  vector: Buffer;                  // packed float32 little-endian
  createdAt: string;
}

interface TurnEmbedding {
  turnId: number;
  model: string;
  dim: number;
  vector: Buffer;
  createdAt: string;
}

interface SemanticRelation {
  id: number;
  chunkHash: string;               // content hash of the chunk
  targetType: string;
  targetHash: string;              // content identity hash or id of target
  createdAt: string;
}
```

---

## 13. Claude Code JSONL Log Format (for session import)

Claude Code stores full conversation logs as JSONL files. gad's session importer parses these for retrospective ingestion.

### Log location

```
~/.claude/projects/-home-{user}-{project-name}/{session-uuid}/subagents/agent-{id}.jsonl
```

### Message structure (one JSON object per line)

```typescript
interface ClaudeCodeLogEntry {
  uuid: string;                    // unique message UUID
  parentUuid: string | null;       // reply-to (forms a tree)
  type: 'user' | 'assistant';
  sessionId: string;               // Claude Code session ID
  timestamp: string;               // ISO 8601
  gitBranch?: string;
  cwd?: string;
  version?: string;                // Claude Code version
  agentId?: string;                // short agent identifier
  isSidechain?: boolean;           // true for subagent conversations

  message: {
    role: 'user' | 'assistant';
    content: string | Array<
      | { type: 'text'; text: string }
      | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
      | { type: 'tool_result'; tool_use_id: string; content: string }
    >;
    model?: string;                // e.g., 'claude-sonnet-4-6-20250514'
    usage?: {
      input_tokens: number;
      output_tokens: number;
      cache_creation_input_tokens: number;
      cache_read_input_tokens: number;
    };
    stop_reason?: 'end_turn' | 'tool_use' | 'max_tokens';
  };
}
```

### Import mapping

| JSONL field | gad table | notes |
|-------------|-----------|-------|
| file path + `sessionId` + `agentId` | `sessions.id` | one gad session per imported agent log file; sidechains become child sessions |
| `sessionId` | `sessions.metadata.claudeSessionId` | preserved as the Claude Code root session ID |
| `gitBranch` | `sessions.git_branch` | from first entry |
| `cwd` | `sessions.project_path` | from first entry |
| `isSidechain` / `agentId` | `sessions.parent_session_id` + metadata | importer creates a child session when the log file represents a sidechain agent |
| each line | `conversation_turns` | role, content, turn_index by order |
| `tool_use` content blocks | `tool_calls` | name, input → parameters |
| `tool_result` content blocks | `tool_calls.result_summary` | matched via `tool_use_id` |
| `parentUuid` | turn metadata | preserved within the imported session to track intra-log reply chains |

### Plan files

Plans are stored at `~/.claude/plans/{plan-name}.md` as markdown with optional YAML frontmatter (created, updated, status fields). gad tracks these as immutable snapshots.

---

## 14. Future Considerations

These are explicitly out of scope for v1 but inform the design:

- **gad's own branch model**: parallel to git, enabling branch-scoped views of tracked state
- **Blob compression**: zlib or LZ4 compression in the CAS store
- **Blob deduplication with git**: ability to reference git objects instead of storing duplicates
- **Web UI**: browsable interface for file history, semantic graph, plan chains
- **Streaming/real-time**: event-based API for reacting to changes as they happen
- **Distributed sync**: syncing gad state across machines
- **Garbage collection**: pruning old blobs that are no longer referenced
- **Partial file tracking**: tracking only specific regions of large files
- **Embedding-based search**: vector embeddings for semantic chunk similarity
