# gad — Implementation Plan

> **HISTORICAL NOTE (2026-04-07):** This document describes the *original*
> implementation plan that gad was built against. Several features
> described here — specifically the `chunk_type` taxonomy
> (goal/constraint/fact/decision/risk), `semantic_supersedence`,
> `supersedeChunk`, `getChunkChain`, `getActiveChunks`,
> `findPotentialContradictions`, and `getSupersedenceHistory` — were
> **deliberately removed** in the topical-signposts refactor. The
> contradiction-detection machinery and supersedence are now
> traversal-time judgments made by the walking agent (see `gad-review`
> skill), not stored structures.
>
> For the current state of the system, see `DESIGN.md` and `README.md`.
> Sections below that describe removed features are preserved as a
> historical record of what was built, not as a description of what
> exists today.

## Overview

This document breaks the implementation into phases organized into **7 waves of parallel agents**. Within each wave, independent phases run concurrently on separate agents. Each wave's output is the input for the next.

**Tech stack:**
- TypeScript (strict mode, ESM)
- `better-sqlite3` — synchronous SQLite driver, handles WAL mode, fast
- `web-tree-sitter` — WASM-based tree-sitter for universal portability (no native compilation)
- `diff` — npm package for unified diff generation (fallback when substitution info unavailable)
- `vitest` — testing
- `tsup` — bundling
- No runtime dependencies beyond these (no ORMs, no frameworks)

**Project structure:**
```
gad/
  src/
    index.ts                    # public API exports
    gad.ts                      # Gad class — main entry point
    cas/
      blob-store.ts             # CAS blob store
    db/
      database.ts               # SQLite wrapper, WAL config, busy timeout
      migrations.ts             # migration runner
      migrations/
        001-initial.ts          # initial schema
    tracking/
      file-tracker.ts           # file version tracking
      tool-call-tracker.ts      # tool call recording (reads + mutations)
      session-tracker.ts        # session and conversation tracking
      plan-tracker.ts           # plan tracking with supersedence
    parsing/
      parser.ts                 # tree-sitter orchestration
      languages.ts              # language detection, grammar loading
      name-extractor.ts         # node name extraction per language
    semantic/
      chunk-store.ts            # semantic chunk CRUD
      graph.ts                  # relation management, dependency walking
    hooks/
      claude-code.ts            # Claude Code hook handlers
      agents-sdk.ts             # Anthropic Agents SDK middleware
    daemon/
      server.ts                 # Unix socket daemon server
      client.ts                 # Client for hook scripts to talk to daemon
    ingest/
      jsonl-parser.ts           # Claude Code JSONL log parser
      session-importer.ts       # past session import
    git/
      context.ts                # git branch/commit detection
    types.ts                    # all TypeScript interfaces
    errors.ts                   # error types
  test/
    fixtures/
      sample-files/             # TS, Python, Bash, JSON, binary, empty, unicode
      jsonl/                    # Claude Code JSONL log fixtures
      plans/                    # Plan file fixtures
      hook-payloads/            # JSON hook protocol fixtures
    helpers/
      test-db.ts                # Isolated Database/BlobStore factories
      test-repo.ts              # Temp git repo creation
      test-gad.ts               # Full Gad instance factory
      snapshot-assertions.ts    # Custom vitest matchers
      sdk-mock.ts               # Mock Agents SDK query()
      hook-simulator.ts         # Simulate Claude Code hook protocol
      judge-framework.ts        # Judge agent orchestration
      rubric.ts                 # Rubric types and evaluation helpers
    unit/                       # Level 1: fast, isolated per-module
      cas/
        blob-store.test.ts
      db/
        database.test.ts
        migrations.test.ts
      tracking/
        file-tracker.test.ts
        tool-call-tracker.test.ts
        session-tracker.test.ts
        plan-tracker.test.ts
      parsing/
        parser.test.ts
        languages.test.ts
        name-extractor.test.ts
      semantic/
        chunk-store.test.ts
        graph.test.ts
      hooks/
        claude-code.test.ts
        agents-sdk.test.ts
      ingest/
        jsonl-parser.test.ts
      git/
        context.test.ts
      errors.test.ts
    integration/                # Level 2: real SQLite + CAS, cross-module
      full-workflow.test.ts
      multi-session.test.ts
      import-and-continue.test.ts
      plan-lifecycle.test.ts
      large-file-handling.test.ts
      concurrent-access.test.ts
      edge-cases.test.ts
      benchmarks.test.ts
    sdk/                        # Level 3: live Agents SDK (needs API key)
      basic-agent-tracking.test.ts
      multi-tool-agent.test.ts
      subagent-sessions.test.ts
      custom-tool-tracking.test.ts
      plan-driven-agent.test.ts
      error-recovery.test.ts
      session-resume.test.ts
      hook-interception.test.ts
      concurrent-agents.test.ts
      large-context.test.ts
    cli-hooks/                  # Level 4: hook protocol + daemon
      protocol/
        pre-tool-use.test.ts
        post-tool-use.test.ts
        session-lifecycle.test.ts
        error-handling.test.ts
      daemon/
        lifecycle.test.ts
        concurrent-requests.test.ts
        multi-repo.test.ts
        auto-start.test.ts
      end-to-end/
        edit-workflow.test.ts
        bash-mutation-detection.test.ts
        read-tracking.test.ts
        grep-glob-tracking.test.ts
        plan-file-detection.test.ts
    semantic-eval/              # Level 5: live agent + judge (needs API key)
      scenarios/
        read-before-write.eval.ts
        chunk-accuracy.eval.ts
        plan-change-association.eval.ts
        dependency-walker.eval.ts
        goal-retrieval.eval.ts
        multi-session-coherence.eval.ts
        refactor-tracking.eval.ts
        contradiction-detection.eval.ts
      rubrics/
        read-before-write.rubric.ts
        chunk-accuracy.rubric.ts
        plan-change-association.rubric.ts
        dependency-walker.rubric.ts
        goal-retrieval.rubric.ts
        multi-session-coherence.rubric.ts
        refactor-tracking.rubric.ts
        contradiction-detection.rubric.ts
      judge/
        judge-agent.ts
        judge-prompts.ts
        result-schema.ts
  package.json
  tsconfig.json
  tsup.config.ts
  vitest.config.ts
  vitest.workspace.ts          # Workspace config: 5 test levels
  .gitignore
```

---

## Phase 1: Project Scaffolding & Core Infrastructure [Wave 1, solo]

**Goal:** Working TypeScript project with types, schema, CAS blob store, DB wrapper, and migration system. Everything else depends on this.

### 1.1 Project Setup

- [ ] Initialize `package.json` with name `gad`, type `module`
- [ ] Configure `tsconfig.json` — strict, ESM, target ES2022, outDir `dist/`
- [ ] Configure `tsup` for library bundling (CJS + ESM dual output)
- [ ] Configure `vitest`
- [ ] `.gitignore` — dist, node_modules, .gad (for test repos), *.db

### 1.2 Dependencies

```json
{
  "dependencies": {
    "better-sqlite3": "^11.x",
    "diff": "^7.x"
  },
  "peerDependencies": {
    "@anthropic-ai/claude-agent-sdk": "^1.x"
  },
  "peerDependenciesMeta": {
    "@anthropic-ai/claude-agent-sdk": { "optional": true }
  },
  "devDependencies": {
    "@anthropic-ai/claude-agent-sdk": "^1.x",
    "@types/better-sqlite3": "^7.x",
    "@types/diff": "^6.x",
    "typescript": "^5.x",
    "tsup": "^8.x",
    "vitest": "^2.x"
  }
}
```

Tree-sitter and grammar packages added in Phase 5.

### 1.3 CAS Blob Store (`src/cas/blob-store.ts`)

- [ ] `BlobStore` class with constructor taking `blobsDir` path
- [ ] `hash(content)` — SHA-256 hex digest
- [ ] `store(content)` — write to `{dir}/{hash[0:2]}/{hash}`, return hash, idempotent
- [ ] `retrieve(hash)` — read from disk, return Buffer or null
- [ ] `retrieveString(hash)` — retrieve as UTF-8 string
- [ ] `exists(hash)` — check file existence
- [ ] Tests: store/retrieve roundtrip, idempotent writes, hash correctness, missing blob returns null

### 1.4 Database Layer (`src/db/database.ts`)

- [ ] `Database` class wrapping `better-sqlite3`
- [ ] Constructor: open/create db file, enable WAL mode, set busy timeout (5s), enable foreign keys
- [ ] `query<T>(sql, params?)` — run SELECT, return rows
- [ ] `execute(sql, params?)` — run INSERT/UPDATE/DELETE, return changes + lastInsertRowid
- [ ] `transaction<T>(fn)` — run function in a transaction
- [ ] `close()` — close the database
- [ ] Tests: basic CRUD, WAL mode enabled, transactions commit/rollback

### 1.5 Migration System (`src/db/migrations.ts`)

- [ ] `MigrationRunner` class
- [ ] Reads `migrations` table to determine current version
- [ ] Runs pending migrations in order
- [ ] Each migration is a TypeScript module exporting `up(db)` function
- [ ] `001-initial.ts` — creates all tables and indexes from DESIGN.md §4
- [ ] Tests: fresh DB gets all tables, re-running is idempotent, migrations table tracks versions

### 1.6 Error Types (`src/errors.ts`)

- [ ] `GadError` base class
- [ ] `BlobNotFoundError`, `DatabaseError`, `MigrationError`, `FileNotFoundError`

### 1.7 Shared Types (`src/types.ts`)

- [ ] All TypeScript interfaces from DESIGN.md §12: `TrackedFile`, `FileVersion`, `Session`, `ConversationTurn`, `ToolCall`, `ToolCallRead`, `ToolCallMutation`, `Plan`, `ParsedStructure`, `SemanticChunk`, `SemanticSupersedence`, `SemanticRelation`, `DependencyGraph`
- [ ] `GadInitOptions` interface
- [ ] This file is the contract between all Wave 2+ agents — must be complete before they start

### Deliverable

A working `Database`, `BlobStore`, migration system, complete `types.ts`, and error types. All Wave 2 agents can start working against these.

---

## Phase 2: File Tracking & Git Context [Wave 2, Agent A]

**Goal:** Track files by content hash with git branch awareness. Snapshot baseline on init.

**Depends on:** Phase 1 (Database, BlobStore, types.ts)

### 2.1 Git Context (`src/git/context.ts`)

- [ ] `getCurrentBranch(repoPath)` — runs `git rev-parse --abbrev-ref HEAD`
- [ ] `getCurrentCommit(repoPath)` — runs `git rev-parse HEAD`
- [ ] `isGitRepo(path)` — check if path is inside a git repo
- [ ] `getRepoRoot(path)` — find the repo root
- [ ] `getIgnoredFiles(repoPath)` — parse .gitignore (or shell out to `git ls-files`)
- [ ] Tests: works in a git repo, graceful failure outside git

### 2.2 File Tracker (`src/tracking/file-tracker.ts`)

- [ ] `FileTracker` class taking `Database`, `BlobStore`, git context
- [ ] `snapshotFile(path, opts?)` — read file, hash, store blob, insert `blobs` + `file_versions`, upsert `tracked_files`
- [ ] `getTrackedFile(path, branch?)` — query `tracked_files`
- [ ] `getTrackedFiles(branch?)` — list all tracked files
- [ ] `getFileHistory(path, opts?)` — query `file_versions` with optional filters
- [ ] `snapshotAll(patterns, ignorePatterns)` — glob for files, snapshot each
- [ ] `diffVersions(hashA, hashB)` — retrieve both blobs, compute unified diff using `diff` npm package. Note: for edit-type mutations, the exact `old_string`/`new_string` substitution is the primary diff mechanism; `diffVersions` is a fallback for full-file comparisons
- [ ] Tests: snapshot creates blob + version + tracked file, history returns correct order, branch scoping

### Deliverable

FileTracker and git context modules work independently. Can snapshot files, record versions, query history, detect git branch. (Gad class wiring happens in Phase 9a.)

---

## Phase 3: Session & Tool Call Tracking [Wave 2, Agent B]

**Goal:** Record agentic sessions, conversation turns, and tool calls with read/mutation tracking.

**Depends on:** Phase 1 (Database, BlobStore, types.ts)

### 3.1 Session Tracker (`src/tracking/session-tracker.ts`)

- [ ] `createSession(params)` — insert into `sessions`, auto-generate UUID if no id, optional `parentSessionId` for subagent sessions
- [ ] `recordTurn(params)` — insert into `conversation_turns` with `content_format` ('text' or 'json'); store raw JSON for structured Claude messages
- [ ] `endSession(sessionId)` — set `ended_at`
- [ ] `getSession(id)` — query single session
- [ ] `getSessions(opts?)` — query with filters (source, date range, branch)
- [ ] `getTurns(sessionId)` — query turns in order
- [ ] Tests: create/end lifecycle, turns ordered correctly

### 3.2 Tool Call Tracker (`src/tracking/tool-call-tracker.ts`)

- [ ] `beginToolCall(params)` — insert into `tool_calls`, return `ToolCallHandle`
- [ ] `ToolCallHandle.recordRead(params)` — insert into `tool_call_reads` using the hash of the exact returned bytes/snippet/path text; when the read came from a file, also snapshot/link the full file blob via `source_blob_hash`
- [ ] `ToolCallHandle.recordMutation(params)` — insert into `tool_call_mutations`, update `tracked_files`, insert `file_versions`. Support `renamedFromPath` for rename/move operations. When `beforeHash` is null (new file), auto-create the `tracked_files` entry
- [ ] `ToolCallHandle.complete(result?)` — set `completed_at` and `result_summary`
- [ ] `getToolCalls(sessionId)` — query tool calls for a session
- [ ] `getReadsForToolCall(toolCallId)` — query reads
- [ ] `getMutationsForToolCall(toolCallId)` — query mutations
- [ ] `getReadsBefore(sessionId, beforeToolCallId)` — find what was read before a given tool call (for "what assumptions went into this change")
- [ ] Tests: full lifecycle, reads and mutations recorded correctly, before-query works

### Deliverable

SessionTracker and ToolCallTracker work independently. Can record sessions, turns, tool calls, reads, and mutations. (Gad class wiring happens in Phase 9a.)

---

## Phase 4: Plan Tracking [Wave 2, Agent C]

**Goal:** Immutable plan snapshots with supersedence chains.

**Depends on:** Phase 1 (Database, BlobStore, types.ts)

### 4.1 Plan Tracker (`src/tracking/plan-tracker.ts`)

- [ ] `recordPlan(params)` — hash content, store blob, insert into `plans`
- [ ] `supersedePlan(oldId, newId)` — set `superseded_by` on old plan
- [ ] `getPlan(id)` — query single plan
- [ ] `getPlansByHash(hash)` — find all plan snapshots for a content identity
- [ ] `getPlanHistory(sourcePath)` — all plan versions for a path
- [ ] `getActivePlans()` — non-superseded plans
- [ ] `getPlanChain(planId)` — follow supersedence chain (forward and backward)
- [ ] Tests: create, supersede, chain traversal
- [ ] Note: supersedence is always explicit — no auto-detection

### Deliverable

PlanTracker works independently. Plans can be recorded, explicitly superseded, and queried with chain traversal. (Gad class wiring happens in Phase 9a.)

---

## Phase 5: Tree-sitter Integration [Wave 2, Agent D]

**Goal:** Parse file versions with tree-sitter, store structural AST nodes, enable cross-version queries.

**Depends on:** Phase 1 (Database, BlobStore, types.ts)

### 5.1 Dependencies

Add to `package.json`:
```json
{
  "dependencies": {
    "web-tree-sitter": "^0.24.x"
  }
}
```

WASM grammar files (`.wasm`) for each language are either bundled with gad or downloaded on first use. Using `web-tree-sitter` (WASM) instead of native `tree-sitter` for universal portability — no platform-specific native compilation needed.

Grammar WASM files sourced from `tree-sitter/tree-sitter-{language}` repos, pre-compiled. Languages: TypeScript, TSX, JavaScript, Python, Rust, Go, Java, Ruby, Bash, JSON, YAML, TOML, HTML, CSS, C, C++, C#, Markdown. Graceful degradation: if a grammar WASM is unavailable, skip that language.

### 5.2 Language Detection (`src/parsing/languages.ts`)

- [ ] `detectLanguage(filePath)` — file extension → language name mapping
- [ ] `getGrammar(language)` — load and cache tree-sitter grammar
- [ ] `getSupportedLanguages()` — list available languages
- [ ] Graceful degradation: if a grammar package isn't installed, skip that language
- [ ] Tests: detection works for all mapped extensions, unknown extensions return null

### 5.3 Name Extractor (`src/parsing/name-extractor.ts`)

- [ ] `extractName(node, language)` — extract identifier name from a node based on its type and language
- [ ] Per-language rules for common declaration types
- [ ] Returns null for nodes without a meaningful name
- [ ] Tests: extracts names from function declarations, class declarations, etc. across languages

### 5.4 Parser (`src/parsing/parser.ts`)

- [ ] `TreeSitterParser` class
- [ ] `parseFileVersion(filePath, contentHash, content, language?, includeLeaves?)` — parse content, walk tree, store structural nodes
- [ ] Walk algorithm: recursive DFS, for each named node with `namedChildCount > 0` (or all named nodes if `includeLeaves`):
  - Compute content hash of node text
  - Extract name if applicable
  - Insert into `parsed_structures` with parent reference and depth
- [ ] `getStructures(contentHash, opts?)` — query parsed_structures
- [ ] `findByName(name, opts?)` — search by node name
- [ ] `findByContentHash(hash)` — find identical content across versions
- [ ] `getStructuresInRange(fileHash, startLine, endLine)` — nodes overlapping a line range
- [ ] In-memory tree cache: keep recent trees for incremental re-parsing
- [ ] Tests: parses TS/JS/Python files, stores correct node types/names/hashes, range queries work

### 5.5 Integration with Tool Call Tracking

- [ ] Parsed structures link to file versions transitively via `file_content_hash` → `file_versions.content_hash`
- [ ] To find structures a read covered: join `tool_call_reads.source_blob_hash` → `parsed_structures.file_content_hash`, filter by line range overlap (`start_row`/`end_row` vs `start_line`/`end_line`)
- [ ] Document these transitive query patterns in the query cookbook

### Deliverable

File versions are parsed with tree-sitter. Structural AST nodes are queryable by name, content hash, type, and location. Reads connect to parsed structures via transitive joins on `source_blob_hash`.

---

## Phase 6: Semantic Graph [Wave 3, Agent E]

**Goal:** CRUD for semantic chunks with relations and supersedence, plus dependency walking.

**Depends on:** Phase 1 (Database, types.ts)

### 6.1 Chunk Store (`src/semantic/chunk-store.ts`)

- [ ] `createChunk(params)` — hash content, upsert canonical row into `semantic_chunks`, insert one provenance row into `semantic_chunk_mentions`, create relations. Same content = same chunk identity, but repeated mentions preserve provenance.
- [ ] `getChunk(hash)` — query by content hash
- [ ] `getChunkMentions(hash)` — all provenance mentions for a chunk
- [ ] `supersedeChunk(oldHash, newHash)` — insert into `semantic_supersedence` table (supports fan-out: one chunk can have multiple successors)
- [ ] `getActiveChunks(opts?)` — chunks with no entry as `old_hash` in `semantic_supersedence`
- [ ] `getChunkChain(hash)` — follow supersedence chain (both directions, handles fan-out)
- [ ] Tests: create, upsert idempotency, repeated mentions preserve provenance, supersede, fan-out supersedence, chain traversal, active-only queries

### 6.2 Relation Management (`src/semantic/graph.ts`)

- [ ] `relateChunk(chunkHash, targetType, targetHash)` — insert relation (all references via content hash where possible)
- [ ] `getChunksFor(targetType, targetHash, opts?)` — all chunks about a target
- [ ] `getRelationsFor(chunkHash)` — all relations for a chunk
- [ ] `walkDependencies(startId, opts?)` — BFS/DFS traversal of the semantic graph
  - From a chunk, get its relations
  - For each related object, find other chunks that relate to it
  - Continue up to maxDepth
  - Return a `DependencyGraph` with nodes and edges
- [ ] Tests: relation CRUD, walk traversal, depth limiting, circular reference handling

### Deliverable

ChunkStore and Graph work independently. Semantic chunks can be created, related to any tracked object, superseded, and traversed. The dependency walker produces a navigable graph. (Gad class wiring happens in Phase 9a.)

---

## Phase 7: Claude Code Integration [Wave 3, Agent F]

**Goal:** Daemon server, hook handlers, plugin setup, and JSONL session importer.

**Depends on:** Phases 2, 3, 4 (FileTracker, SessionTracker, ToolCallTracker, PlanTracker interfaces)

### 7.1 Daemon Server (`src/daemon/server.ts`, `src/daemon/client.ts`)

gad runs as a daemon for Claude Code integration, keeping the Gad instance and tree-sitter caches alive across hook invocations.

**Protocol:** Simple newline-delimited JSON over Unix socket (not full JSON-RPC — too heavy for this use case). Each request is one JSON line, each response is one JSON line.

```typescript
// Request (hook script → daemon)
interface DaemonRequest {
  method: 'preToolUse' | 'postToolUse' | 'ping' | 'shutdown';
  params: {
    sessionId: string;
    toolName: string;
    toolUseId: string;         // unique per tool invocation, for pre/post matching
    toolInput: Record<string, unknown>;
    toolResponse?: unknown;    // only for postToolUse
    cwd: string;
    gitBranch?: string;
  };
}

// Response (daemon → hook script)
interface DaemonResponse {
  ok: boolean;
  error?: string;
  hookOutput?: {               // returned to Claude Code via hook script stdout
    continue?: boolean;
    hookSpecificOutput?: Record<string, unknown>;
  };
}
```

**Daemon state:**
- One `Gad` instance (opened on startup, closed on shutdown)
- `Map<string, PreState>` keyed by `toolUseId` — stores before-hashes from preToolUse, consumed by postToolUse
- `Map<string, string>` keyed by Claude Code `sessionId` → gad session ID — reuses sessions across hook calls
- Tree-sitter parser with in-memory tree cache (benefits from daemon lifetime)

**Implementation:**
- [ ] `DaemonServer` class wrapping `net.createServer()` with Unix socket
- [ ] Socket path: `.gad/gad.sock` (one per repo)
- [ ] PID file: `.gad/gad.pid` (checked before starting, stale PID detection)
- [ ] Request handler: parse JSON line, dispatch to `preToolUse`/`postToolUse`/`ping`/`shutdown`, return JSON line
- [ ] Graceful shutdown: on `SIGTERM`/`SIGINT`, close socket, close Gad instance, remove socket + PID files
- [ ] Idle timeout: auto-shutdown after 30 minutes of no requests (configurable)
- [ ] `DaemonClient` class: connects to socket, sends JSON request, reads JSON response, with timeout
- [ ] Auto-start: client checks if socket exists and is responsive (ping); if not, spawns daemon as detached child process, waits for socket to appear

**CLI entry points** (thin wrappers in `src/daemon/cli.ts`):
- [ ] `gad-daemon start [--repo-path]` — resolve repo root, check for existing daemon, start if needed
- [ ] `gad-daemon stop [--repo-path]` — send shutdown request, wait for exit, clean up
- [ ] `gad-daemon status [--repo-path]` — ping daemon, report running/stopped + PID + uptime

**Multi-repo routing** (in hook scripts and client):
- [ ] Hook script receives `cwd` from Claude Code stdin
- [ ] Runs `git rev-parse --show-toplevel` in `cwd` to find repo root
- [ ] Connects to `{repoRoot}/.gad/gad.sock`
- [ ] If socket doesn't exist, auto-starts daemon for that repo

- [ ] Tests: start/stop lifecycle, concurrent requests, multi-repo routing, stale PID handling, idle timeout

### 7.2 Claude Code Hook Handlers (`src/hooks/claude-code.ts`)

Claude Code hooks fire via the plugin system (`~/.claude/plugins/gad/hooks/hooks.json`).

Hook events: `PreToolUse` (with matcher `Edit|Write|Read|Bash|Grep|Glob|Agent`) and `PostToolUse`.

- [ ] `preToolUse(toolName, params)`:
  - For Edit/Write: snapshot target file (before hash)
  - For Bash: hash all tracked non-gitignored files, using filesystem `mtime` to skip unchanged files
  - For Read/Grep/Glob: no-op (handled in post)
  - Store pre-state in daemon memory keyed by tool_use_id
- [ ] `postToolUse(toolName, params, result)`:
  - Create tool call record
  - For Edit: record mutation with `old_string`/`new_string` from params (primary diff info), snapshot after hash
  - For Write: record mutation with before/after hash
  - For Bash: re-hash tracked files (filter by `mtime` changes), record any detected mutations
  - For Read: record a `file` read for the exact returned bytes/snippet; store the full file version as `source_blob_hash`
  - For Grep: record one `grep_match` read per returned match snippet; only matched content that entered agent context is stored
  - For Glob: record one `glob_result` read per returned path; hash the exact returned path text
  - For Agent: record as a composite (track sub-calls if possible)
- [ ] Session management: use Claude Code's `sessionId` from JSONL entries, auto-create gad session on first hook
- [ ] Tests: simulate hook calls, verify correct records created

### 7.3 Plugin Setup

- [ ] `gad setup-hooks` — creates `~/.claude/plugins/gad/` directory structure with `hooks.json` and hook scripts
- [ ] Hook scripts are thin clients that forward to the daemon via Unix socket

### 7.4 JSONL Session Importer (`src/ingest/jsonl-parser.ts`, `session-importer.ts`)

Claude Code logs live at `~/.claude/projects/-home-{user}-{project}/{session-uuid}/subagents/agent-{id}.jsonl`.

Each line is a JSON object with: `uuid`, `parentUuid`, `sessionId`, `type` (user/assistant), `timestamp`, `gitBranch`, `cwd`, `message` (containing `role`, `content` array with text/tool_use/tool_result blocks, `model`, `usage`, `stop_reason`).

- [ ] Parse JSONL: one JSON object per line, each with full message content
- [ ] Extract sessions: one gad session per imported agent log file. Preserve Claude Code `sessionId` in metadata, use `gitBranch`/`cwd` from first entry, and derive child sessions for sidechain agent logs
- [ ] Extract turns: each line → `conversation_turns` row, ordered by file position
- [ ] Extract tool calls: `content[].type === 'tool_use'` → `tool_calls` with `name`, `input` as parameters
- [ ] Match tool results: `content[].type === 'tool_result'` matched to tool calls via `tool_use_id`
- [ ] Handle subagents: sidechain agent logs get their own session with `parent_session_id` pointing to the main session. Preserve `parentUuid` chains in turn metadata
- [ ] Extract token usage from `message.usage` into session/turn metadata
- [ ] Best-effort: handle incomplete/malformed logs gracefully, skip unparseable lines
- [ ] `gad.importSessionFromLog(path)` — import a single JSONL file
- [ ] `gad.importProjectSessions(projectDir)` — scan `~/.claude/projects/{projectDir}/*/subagents/*.jsonl` and import all
- [ ] Tests: parse sample JSONL fixture, verify session/turn/tool-call records match expected structure

### Deliverable

Claude Code hooks auto-track all tool calls. Past sessions can be imported from JSONL logs.

---

## Phase 8: Anthropic Agents SDK Integration [Wave 3, Agent G]

**Goal:** In-process hooks for the Agents SDK that instrument tool calls and conversation flow.

**Depends on:** Phases 2, 3 (FileTracker, SessionTracker, ToolCallTracker interfaces)

### 8.1 SDK Hook Architecture

The Anthropic Agents SDK (`@anthropic-ai/claude-agent-sdk`) provides in-process hooks via the `query()` options:

```typescript
import { query } from '@anthropic-ai/claude-agent-sdk';
```

- `PreToolUse` hooks receive `{ hook_event_name, tool_name, tool_input }` and can return `{ hookSpecificOutput: { permissionDecision, updatedInput } }`
- `PostToolUse` hooks receive `{ hook_event_name, tool_name, tool_input, tool_response }`
- Message stream yields `SystemMessage` (with session_id), `AssistantMessage`, `UserMessage`, `ResultMessage`
- Custom tools via `tool()` + `createSdkMcpServer()`

### 8.2 Agents SDK Integration (`src/hooks/agents-sdk.ts`)

- [ ] `createAgentHooks(gad, opts?)` — factory returning `AgentHooks`:

```typescript
interface AgentHooksOptions {
  sessionSource?: string;      // default: 'agents_sdk'
  parentSessionId?: string;    // for nested agent invocations
  trackStreamEvents?: boolean; // default: false — whether to record StreamEvent deltas
}

interface AgentHooks {
  sdkHooks: {
    PreToolUse: HookEntry[];
    PostToolUse: HookEntry[];
  };
  recordMessage(msg: SDKMessage): void;
  getSessionId(): string | undefined;
  close(): void;               // flush pending state, end session
}
```

**PreToolUse callback:**
- [ ] Receives `{ hook_event_name, tool_name, tool_input }` and `toolUseID`
- [ ] For Edit/Write: extract `file_path` from `tool_input`, snapshot file → store before-hash in `Map<toolUseID, PreState>`
- [ ] For Bash: hash all tracked non-gitignored files (mtime optimization), store full snapshot in pre-state map
- [ ] For Read/Grep/Glob: no-op (captured in post)
- [ ] Returns `{}` (allow, no modification)
- [ ] Error handling: if snapshot fails (file doesn't exist yet for Write/create), store `beforeHash: null` — this is expected for new files

**PostToolUse callback:**
- [ ] Receives `{ hook_event_name, tool_name, tool_input, tool_response }` and `toolUseID`
- [ ] Look up pre-state by `toolUseID`, consume it (delete from map)
- [ ] Create `tool_calls` record with parameters from `tool_input`, result from `tool_response`
- [ ] Dispatch by `tool_name`:
  - **Edit**: `recordMutation` with `old_string`/`new_string` from `tool_input`, before-hash from pre-state, snapshot after-hash from current file
  - **Write**: `recordMutation` with before-hash from pre-state (null for new files), after-hash from current file content
  - **Read**: `recordRead` with `readType: 'file'`, hash of exact returned bytes, `source_blob_hash` for the full file, `start_line`/`end_line` from `tool_input.offset`/`tool_input.limit`
  - **Grep**: parse `tool_response` for matched file paths and line ranges, `recordRead` one `grep_match` row per returned snippet
  - **Glob**: parse `tool_response` for matched file list, `recordRead` one `glob_result` row per returned path
  - **Bash**: compare current file hashes against pre-state snapshot, `recordMutation` for each changed file with `mutation_type: 'bash'`
  - **Agent**: record the tool call; subagent tracking handled via `SubagentStart`/`SubagentStop` hooks
- [ ] If pre-state is missing (no matching `toolUseID`): log warning, record tool call without before-hash. This can happen if PreToolUse hook was skipped or errored.
- [ ] Returns `{}` (no modification to tool output)

**`recordMessage(msg)` — message type dispatch:**
- [ ] `SystemMessage` (`msg.type === 'system' && msg.subtype === 'init'`):
  - Create gad session with `id: msg.session_id`, `source: 'agents_sdk'`
  - Store session ID for subsequent turn recording
- [ ] `AssistantMessage` (`msg.type === 'assistant'`):
  - Record turn with `role: 'assistant'`, `content: JSON.stringify(msg.message.content)`, `content_format: 'json'`
  - Extract `token_count` from `msg.message.usage.output_tokens` if available
  - Increment turn index
- [ ] `UserMessage` (`msg.type === 'user'`):
  - Record turn with `role: 'user'` or `role: 'tool_result'` (detect from content array: if all blocks are `tool_result` type → 'tool_result', otherwise 'user')
  - `content: JSON.stringify(msg.message.content)`, `content_format: 'json'`
  - Increment turn index
- [ ] `ResultMessage` (`msg.type === 'result'`):
  - End session: set `ended_at`
  - Store `total_cost_usd`, `usage`, `session_id` in session metadata
  - If `msg.subtype === 'error'`: record error in session metadata
- [ ] `StreamEvent` (`msg.type === 'stream_event'`):
  - Skip by default (`trackStreamEvents: false`) — these are partial deltas, not complete turns
  - If enabled: append to a buffer, flush on next complete message
- [ ] Unknown message types: ignore (forward-compatible with future SDK versions)

**Subagent lifecycle:**
- [ ] Register `SubagentStart` hook: create child session with `parent_session_id` pointing to current session
- [ ] Register `SubagentStop` hook: end child session
- [ ] Maintain a stack of active session IDs; tool calls and turns record against the top-of-stack session
- [ ] If SDK doesn't provide `SubagentStart`/`SubagentStop` hooks: detect from `Agent` tool calls in PostToolUse and create child sessions heuristically

**Edge cases:**
- [ ] `max_tokens` stop reason: session may not have a clean `ResultMessage`. Handle by checking if session is still open on `close()` and ending it.
- [ ] Agent crashes/throws: `close()` should be called in a `finally` block by the consumer. Document this pattern.
- [ ] Resumed sessions (`options.resume: sessionId`): if gad session already exists for that ID, reopen it (set `ended_at` back to null) rather than creating a duplicate.
- [ ] Multiple `query()` calls sharing the same `AgentHooks` instance: not supported. Each `createAgentHooks()` call creates a new instance tied to one session.

- [ ] Tests (Level 1): mock SDKMessage sequences via `sdk-mock.ts`, verify:
  - SystemMessage creates session
  - AssistantMessage with tool_use blocks recorded as turns
  - UserMessage with tool_result blocks recorded correctly
  - ResultMessage ends session with metadata
  - PreToolUse/PostToolUse create correct tool_call + read/mutation records
  - Missing pre-state logs warning but doesn't crash
  - Subagent start/stop creates child sessions

### Deliverable

Agents built with the Anthropic Agents SDK can be instrumented by passing `hooks.sdkHooks` to `query()` and calling `hooks.recordMessage()` on each streamed message. All tool calls, reads, mutations, conversation turns, subagent sessions, and cost tracking are captured.

---

## Phase 9a: Gad Class Wiring [Wave 4, Agent H]

**Goal:** Wire all modules from Waves 2-3 into the unified `Gad` class with init/open lifecycle.

**Depends on:** Phases 2-8 (all modules)

### 9a.1 Gad Class (`src/gad.ts`)

- [ ] `Gad.init(repoPath, options?)` — create `.gad/` dir, initialize DB, run migrations, create blob store, snapshot baseline if enabled
- [ ] `Gad.open(repoPath)` — open existing `.gad/`, verify DB, load config
- [ ] Wire all subsystems: `gad.blobs`, `gad.db`, `gad.files` (FileTracker), `gad.sessions` (SessionTracker), `gad.toolCalls` (ToolCallTracker), `gad.plans` (PlanTracker), `gad.parser` (TreeSitterParser), `gad.semantic` (ChunkStore + Graph)
- [ ] Top-level convenience methods: `gad.snapshotFile()`, `gad.beginToolCall()`, `gad.createSession()`, `gad.recordTurn()`, `gad.recordPlan()`, `gad.createChunk()`, `gad.relateChunk()`, `gad.walkDependencies()`, etc.
- [ ] `gad.query()` and `gad.execute()` — raw SQL pass-through
- [ ] `gad.transaction()` — transaction wrapper
- [ ] `gad.getCurrentBranch()`, `gad.getCurrentCommit()` — git context
- [ ] Write `config.json` on init
- [ ] `gad.close()` — close DB, release resources
- [ ] Option to auto-parse on `snapshotFile()` (configurable, default on)
- [ ] Tests: init creates directory structure, open loads existing, all subsystems accessible, init + snapshot baseline records files

### 9a.2 Public Exports (`src/index.ts`)

- [ ] Export `Gad` class, all types, hook factories (`createAgentHooks`, `createClaudeCodeHooks`), error types
- [ ] Subpath exports: `gad/hooks/agents-sdk`, `gad/hooks/claude-code`

### Deliverable

Single `Gad` class unifying all modules. `Gad.init()` and `Gad.open()` work end-to-end.

---

## Phase 9b: Query Engine & Skill Documentation [Wave 4, Agent I]

**Goal:** Named query functions for the key questions gad answers, SQL query cookbook, and documentation for LLM skill/tool integration.

**Depends on:** Phases 2-6 (tracker and semantic graph types/interfaces)

### 9b.1 Query Helpers (`src/queries.ts`)

Named query functions that wrap the SQL patterns from DESIGN.md §11. These are convenience methods on the `Gad` class — raw SQL via `gad.query()` is always available.

**Provenance queries:**

- [ ] `getAssumptionsForChange(toolCallId: number)` — given a mutation's tool call, return all reads from the same session that occurred *before* this tool call. Returns `ToolCallRead[]` with file paths, content hashes, and line ranges. This answers "what information went into this change?"

```typescript
// SQL: join tool_call_reads → tool_calls where same session_id and earlier started_at
gad.getAssumptionsForChange(toolCallId: number): Array<{
  read: ToolCallRead;
  toolCall: ToolCall;          // the read's parent tool call
  structures?: ParsedStructure[]; // parsed structures in the read range (if available)
}>;
```

- [ ] `getChangeContext(toolCallId: number)` — comprehensive context for a single mutation: the mutation itself, all prior reads in the session, the session's conversation turns leading up to it, any active plans in the session, and semantic chunks related to the affected file. This is the primary "explain this change" query.

```typescript
gad.getChangeContext(toolCallId: number): {
  mutation: ToolCallMutation;
  priorReads: ToolCallRead[];
  conversationContext: ConversationTurn[];  // turns before this tool call
  activePlans: Plan[];                      // non-superseded plans in this session
  relatedChunks: SemanticChunk[];           // chunks related to the mutated file's hashes
};
```

**History queries:**

- [ ] `getFunctionHistory(name: string, opts?)` — all versions of a parsed structure by name, across file versions and locations. Returns structures ordered by the recording time of the file version they belong to.

```typescript
gad.getFunctionHistory(name: string, opts?: {
  nodeType?: string;           // filter by node type (e.g., 'function_declaration')
  filePath?: string;           // scope to a specific file
  branch?: string;
}): Array<{
  structure: ParsedStructure;
  fileVersion: FileVersion;
  content: string;             // the actual node text (retrieved from blob store via content_hash)
}>;
```

- [ ] `detectMoves(opts?)` — find parsed structures with the same content hash but different file path or name. These are candidates for code that was moved or renamed.

```typescript
gad.detectMoves(opts?: {
  since?: string;              // ISO datetime — only consider file versions after this time
  nodeTypes?: string[];        // filter by node type
  minContentSize?: number;     // ignore trivially small nodes (default: 50 bytes)
}): Array<{
  contentHash: string;
  occurrences: Array<{
    structure: ParsedStructure;
    fileVersion: FileVersion;
  }>;
}>;
```

**Semantic graph queries:**

- [ ] `getRelatedChunks(filePath: string, opts?)` — all active semantic chunks related to any version of a file. Joins through `file_versions.content_hash` → `semantic_relations.target_hash`.
- [ ] Relation helpers document that `semantic_relations.target_hash` is a content identity. Callers use follow-up queries to expand to concrete occurrences, renamed paths, and later versions.

```typescript
gad.getRelatedChunks(filePath: string, opts?: {
  chunkTypes?: string[];       // filter by chunk type
  branch?: string;
  includeSuperseded?: boolean;
}): SemanticChunk[];
```

- [ ] `findPotentialContradictions(opts?)` — find pairs of active semantic chunks that share targets. Sorted by **overlap count** (number of shared targets) descending — pairs that pertain to many of the same objects are more likely to conflict.

```typescript
gad.findPotentialContradictions(opts?: {
  targetType?: string;         // scope to a specific target type
  targetHash?: string;         // scope to a specific target
  minOverlap?: number;         // minimum shared targets to include (default: 1)
}): Array<{
  chunkA: SemanticChunk;
  chunkB: SemanticChunk;
  sharedTargets: Array<{ targetType: string; targetHash: string }>;
  overlapCount: number;        // number of shared targets (sorted by this descending)
}>;
```

- [ ] `getSupersedenceHistory(chunkHash: string)` — full supersedence chain for a chunk, in both directions (predecessors and successors), handling fan-out.

```typescript
gad.getSupersedenceHistory(chunkHash: string): {
  predecessors: SemanticChunk[];  // chunks this one superseded (walking backward)
  successors: SemanticChunk[];    // chunks that supersede this one (walking forward)
  chain: SemanticChunk[];         // flattened chronological order
};
```

**Timeline queries:**

- [ ] `getSessionTimeline(sessionId: string)` — complete chronological view of a session: turns, tool calls, reads, mutations, plans recorded, and semantic chunks created, all interleaved by timestamp.

```typescript
gad.getSessionTimeline(sessionId: string): Array<
  | { type: 'turn'; data: ConversationTurn }
  | { type: 'tool_call'; data: ToolCall; reads: ToolCallRead[]; mutations: ToolCallMutation[] }
  | { type: 'plan'; data: Plan }
  | { type: 'chunk'; data: SemanticChunk }
>;
```

- [ ] `getFileTimeline(filePath: string, opts?)` — complete history of a file: all versions, the tool calls that created them, and related semantic chunks.

```typescript
gad.getFileTimeline(filePath: string, opts?: {
  branch?: string;
  since?: string;
}): Array<{
  version: FileVersion;
  toolCall?: ToolCall;
  mutation?: ToolCallMutation;
  parsedStructures?: ParsedStructure[];  // top-level structures in this version
  relatedChunks?: SemanticChunk[];
}>;
```

### 9b.2 SQL Query Cookbook

A document (`QUERY_COOKBOOK.md`) with copy-paste SQL for common questions, organized by use case:

- [ ] **"What did the agent read before making this edit?"** — tool_call_reads JOIN tool_calls with timestamp ordering
- [ ] **"Show me all versions of function X"** — parsed_structures JOIN file_versions by content_hash
- [ ] **"Was this code moved or renamed?"** — self-join parsed_structures on content_hash with different file_path/node_name
- [ ] **"What goals/constraints relate to this file?"** — semantic_chunks JOIN semantic_relations JOIN file_versions
- [ ] **"Find potential contradictions"** — self-join semantic_relations on same target, join to active semantic_chunks
- [ ] **"What changed between these two file versions?"** — retrieve both blobs, or find tool_call_mutations between them
- [ ] **"What plans were active during this session?"** — plans WHERE session_id AND superseded_by IS NULL
- [ ] **"What structures were in scope for a read?"** — parsed_structures WHERE `file_content_hash = tool_call_reads.source_blob_hash` AND row range overlaps
- [ ] **"Show the full dependency graph for a semantic chunk"** — recursive CTE walking semantic_relations → semantic_chunks
- [ ] **"What sessions touched this file?"** — file_versions JOIN sessions

Each entry includes: the question in plain English, the SQL query, parameter descriptions, and example output.

### 9b.3 LLM Skill/Tool Documentation

Document how gad's API would be exposed to an LLM as a skill or MCP tool:

- [ ] **Skill definition example** — a Claude Code skill that wraps `getChangeContext()` and presents it as natural language context to the LLM. The skill would be invoked when the agent is about to modify code that was previously changed by another agent session.

```typescript
// Example skill: "What was the intent behind the last change to this file?"
async function reviewPriorIntent(filePath: string, gad: Gad): string {
  const history = gad.getFileTimeline(filePath, { branch: gad.getCurrentBranch() });
  const lastChange = history[history.length - 1];
  if (!lastChange?.toolCall) return 'No tracked changes found.';

  const context = gad.getChangeContext(lastChange.toolCall.id);
  // Format as readable text for the LLM...
}
```

- [ ] **MCP tool definitions** — document how to wrap gad queries as MCP tools for the Agents SDK:
  - `gad_query` — run arbitrary SQL against the gad database (read-only)
  - `gad_get_change_context` — get full context for a tool call
  - `gad_get_related_chunks` — get semantic chunks for a file
  - `gad_create_chunk` — create a semantic chunk with relations
  - `gad_walk_dependencies` — traverse the semantic graph
  - `gad_find_contradictions` — find potential contradictions

- [ ] **Background agent patterns** — document the workflow for agents that enrich the semantic graph:
  1. Query recent sessions/turns/edits via `getSessionTimeline()`
  2. Generate goals/constraints/facts from conversation and code context
  3. Write via `createChunk()` with proper relations to file hashes, plan hashes, etc.
  4. Check for contradictions via `findPotentialContradictions()`
  5. Resolve via `supersedeChunk()` with a new conflict-resolution chunk

### 9b.4 API Documentation

- [ ] JSDoc on all public methods of the `Gad` class
- [ ] JSDoc on all query helper return types
- [ ] README with:
  - Quick start (init, track files, record tool calls)
  - Agents SDK integration example
  - Claude Code hook setup
  - Query cookbook reference
  - Background agent pattern

### Deliverable

Named query functions for the 10 key questions gad answers. SQL query cookbook. Skill/tool documentation with MCP tool definitions and background agent patterns.

---

## Phase 10: Test Infrastructure & Helpers [Wave 5, solo]

**Goal:** Build shared test infrastructure used by all subsequent test phases.

**Depends on:** Phase 9a (Gad class must exist for test helpers to wrap it)

### 10.1 Vitest Workspace Configuration

```typescript
// vitest.workspace.ts — separate projects for each test level
export default [
  { test: { name: 'unit',          include: ['test/unit/**/*.test.ts'],          testTimeout: 5_000 } },
  { test: { name: 'integration',   include: ['test/integration/**/*.test.ts'],   testTimeout: 30_000 } },
  { test: { name: 'sdk',           include: ['test/sdk/**/*.test.ts'],           testTimeout: 120_000 } },
  { test: { name: 'cli-hooks',     include: ['test/cli-hooks/**/*.test.ts'],     testTimeout: 60_000 } },
  { test: { name: 'semantic-eval', include: ['test/semantic-eval/**/*.eval.ts'], testTimeout: 600_000 } },
];
```

```json
// package.json scripts
{
  "test": "vitest run --project unit --project integration",
  "test:unit": "vitest run --project unit",
  "test:integration": "vitest run --project integration",
  "test:sdk": "vitest run --project sdk",
  "test:cli": "vitest run --project cli-hooks",
  "test:eval": "vitest run --project semantic-eval",
  "test:all": "vitest run",
  "test:expensive": "vitest run --project sdk --project semantic-eval"
}
```

### 10.2 Test Helpers (`test/helpers/`)

- [ ] `test-db.ts` — factory for isolated Database instances (in-memory or temp file), with migrations pre-applied
- [ ] `test-repo.ts` — creates temporary git repos with pre-populated files; returns `{ path, cleanup }`
- [ ] `test-gad.ts` — full Gad instance factory: creates temp repo, calls `Gad.init()`, returns `{ gad, repoPath, cleanup }`
- [ ] `snapshot-assertions.ts` — custom vitest matchers:
  - `toHaveRecordedRead(gad, filePath)` — asserts tool_call_reads entry exists
  - `toHaveRecordedMutation(gad, filePath, mutationType)` — asserts tool_call_mutations entry
  - `toHaveFileVersion(gad, filePath, contentHash)` — asserts file_versions entry
  - `toHaveBlobFor(gad, contentHash)` — asserts blob exists in DB and CAS
  - `toHaveSession(gad, sessionId)` — asserts sessions entry
  - `toHaveParsedStructure(gad, nodeName, nodeType)` — asserts parsed_structures entry
  - `toHaveSemanticChunk(gad, chunkType, contentSubstring)` — asserts semantic_chunks entry
  - `toHaveSemanticChunkMention(gad, chunkHash, sessionId)` — asserts semantic_chunk_mentions provenance row
- [ ] `sdk-mock.ts` — mock Agents SDK `query()` that yields pre-scripted `SDKMessage` sequences without API calls; enables fast structural testing of hook wiring
- [ ] `hook-simulator.ts` — simulates Claude Code hook JSON protocol: spawns hook script as child process, writes JSON to stdin, captures JSON from stdout
- [ ] `judge-framework.ts` — orchestrates semantic evaluation: runs subject agent → extracts gad state → runs judge agent → parses verdict (see Phase 14)
- [ ] `rubric.ts` — types for `RubricCriterion`, `JudgeVerdict`, `CriterionResult`

### 10.3 Test Fixtures (`test/fixtures/`)

- [ ] `sample-files/` — real source files covering common patterns:
  - `hello.ts`, `utils.py`, `component.tsx`, `script.sh`, `data.json`
  - `binary.png`, `empty.txt`, `unicode-content.ts`
- [ ] `jsonl/` — Claude Code JSONL log fixtures matching format from DESIGN.md §13:
  - `simple-session.jsonl` — user message, assistant with Read tool_use, tool_result, assistant with Edit
  - `multi-tool-session.jsonl` — Glob→Grep→Read→Edit sequence
  - `subagent-session.jsonl` — parent + sidechain agent logs that import into parent/child gad sessions
  - `malformed-session.jsonl` — incomplete lines, missing fields
- [ ] `plans/` — sample plan markdown files with YAML frontmatter
- [ ] `hook-payloads/` — JSON files matching `PreToolUseHookInput` and `PostToolUseHookInput` for each tool type

### Deliverable

All test helpers, fixtures, custom matchers, and vitest workspace config in place. `npm test` runs (with no tests yet for later phases).

---

## Phase 11: Integration Tests, Level 2 [Wave 6, Agent J]

**Goal:** Real SQLite + CAS, full gad lifecycle, cross-module interactions. Each test creates a fresh Gad instance in a temp directory.

**Depends on:** Phase 10 (test helpers)

### 11.1 Full Workflow (`test/integration/full-workflow.test.ts`)

- [ ] Complete cycle: init → create session → record turns → begin tool calls → record reads → record mutations → parse file versions → create semantic chunks → relate chunks → walk dependencies → query everything
- [ ] Assert all foreign key relationships are valid
- [ ] Assert `getReadsBefore(sessionId, mutationToolCallId)` returns the reads made before a mutation
- [ ] Assert parsed structures link to file versions via content_hash
- [ ] Assert semantic chunks relate to correct tool calls and blobs

### 11.2 Multi-Session (`test/integration/multi-session.test.ts`)

- [ ] Two sessions modifying the same files concurrently
- [ ] Assert WAL mode allows concurrent reads
- [ ] Assert both sessions' tool calls recorded without conflict
- [ ] Assert file version history correctly interleaves changes
- [ ] Assert busy timeout handles write contention

### 11.3 Import + Live (`test/integration/import-and-continue.test.ts`)

- [ ] Import a JSONL fixture, then continue with live tool call tracking
- [ ] Assert imported session has correct turns and tool calls
- [ ] Assert new live session references the same files
- [ ] Assert file history includes both imported and live versions

### 11.4 Plan Lifecycle (`test/integration/plan-lifecycle.test.ts`)

- [ ] Create → supersede → create → supersede chain
- [ ] Assert chain traversal returns all plans in order
- [ ] Assert `getActivePlans()` returns only the non-superseded plan

### 11.5 Large Files & Scale (`test/integration/large-file-handling.test.ts`)

- [ ] Snapshot file >1MB, verify blob store handles it
- [ ] Create 100 file versions, verify history query performance
- [ ] Parse deeply nested TypeScript (>20 AST levels)
- [ ] Benchmark assertions with generous thresholds

### 11.6 Concurrent Access (`test/integration/concurrent-access.test.ts`)

- [ ] Two Gad instances opening the same `.gad/` directory
- [ ] Both writing file snapshots simultaneously
- [ ] Assert idempotent blob writes do not corrupt
- [ ] Assert SQLite busy timeout handles contention

### 11.7 Edge Cases (`test/integration/edge-cases.test.ts`)

- [ ] Binary file: store blob, skip parsing, verify retrieval
- [ ] Empty file: snapshot, verify zero-size blob
- [ ] No tree-sitter grammar: unknown extension tracked but not parsed
- [ ] Unicode: emoji, CJK, RTL text stored and retrieved correctly
- [ ] Very deep AST: 50+ nesting levels
- [ ] Circular semantic graph: chunks indirectly referencing each other
- [ ] No git: `Gad.init()` outside a git repo (branch/commit are null)

### 11.8 Performance Benchmarks (`test/integration/benchmarks.test.ts`)

- [ ] Snapshot 1000 files — target < 10s
- [ ] Tree-sitter parse 100 TypeScript files — target < 30s
- [ ] Query file history with 10,000 versions — target < 1s
- [ ] Semantic graph walk with 1,000 chunks — target < 2s

### Deliverable

All cross-module interactions validated. Edge cases covered. Performance baselined.

---

## Phase 12: SDK Integration Tests, Level 3 [Wave 6, Agent L]

**Goal:** Actual Anthropic Agents SDK `query()` with gad hooks wired in, running test agents that perform file operations. These tests call the Anthropic API.

**Depends on:** Phase 10 (test helpers, sdk-mock)

**Gating:** All tests use `describe.skipIf(!process.env.ANTHROPIC_API_KEY)`. Budget cap `maxBudgetUsd: 0.50` per test. Model pinned to exact version string. Run with `npm run test:sdk`.

### 12.1 Agent Test Pattern

Every SDK test follows this pattern:

```typescript
import { query } from '@anthropic-ai/claude-agent-sdk';
import { createAgentHooks } from 'gad/hooks/agents-sdk';

// 1. Initialize gad in temp repo with test helpers
const { gad, repoPath, cleanup } = await createTestGad(files);

// 2. Create gad hooks (in-process PreToolUse/PostToolUse callbacks)
const hooks = createAgentHooks(gad);

// 3. Run agent
for await (const msg of query({
  prompt: taskPrompt,
  options: {
    cwd: repoPath,
    hooks: hooks.sdkHooks,     // { PreToolUse: [...], PostToolUse: [...] }
    allowedTools: ['Read', 'Edit', 'Write', 'Bash', 'Grep', 'Glob'],
    model: 'claude-sonnet-4-5-20250929',
    maxTurns: 10,
    maxBudgetUsd: 0.50,
  },
})) {
  hooks.recordMessage(msg);     // Record conversation turns
}

// 4. Assert gad state using custom matchers
```

### 12.2 Non-Determinism Strategy

Agent behavior is non-deterministic. Tests use:
- **Structural assertions** — "at least 1 Read recorded" not "Read of exactly these lines"
- **Constraint prompts** — specific, narrow tasks with little room for variation
- **Budget + turn limits** — `maxBudgetUsd: 0.50`, `maxTurns: 10`
- **Retry** — `vitest retry: 2` for flaky agent behavior
- **Model pinning** — exact version string to avoid drift

### 12.3 Test Scenarios (10)

**3.1 `test/sdk/basic-agent-tracking.test.ts` — Read then Edit**
- [ ] Prompt: "Read src/hello.ts, then add a JSDoc comment to the greet function"
- [ ] Assert: ≥1 Read tool call with exact returned-content hash and `source_blob_hash`; ≥1 Edit mutation with old_string/new_string; file_versions has before/after; reads precede mutations chronologically

**3.2 `test/sdk/multi-tool-agent.test.ts` — Multi-Tool Sequence**
- [ ] Prompt: "Use Glob to find all .ts files, then Grep for 'TODO', then Read the first match, then Edit to resolve the TODO"
- [ ] Assert: Glob recorded as one `glob_result` read per returned path; Grep recorded as `grep_match` rows for matched results only; Read recorded with exact returned-content hash plus `source_blob_hash`; Edit recorded as mutation; sequential ordering in started_at

**3.3 `test/sdk/subagent-sessions.test.ts` — Subagent Hierarchy**
- [ ] Prompt that triggers Agent tool delegation
- [ ] Assert: parent and child sessions exist; child has `parent_session_id`; tool calls correctly attributed; both share git branch

**3.4 `test/sdk/custom-tool-tracking.test.ts` — Custom MCP Tool**
- [ ] Define custom tool via `tool()` + `createSdkMcpServer()` that reads/writes files
- [ ] Assert: gad middleware captures custom tool call; reads/mutations from custom tool recorded; tool_name matches custom name

**3.5 `test/sdk/plan-driven-agent.test.ts` — Plan + Execution**
- [ ] Pre-populate plan file; prompt: "read the plan and implement step 1"
- [ ] Assert: plan recorded via `recordPlan()`; tool calls associated with correct session; plan and changes share session_id

**3.6 `test/sdk/error-recovery.test.ts` — Agent Error Recovery**
- [ ] Agent encounters edit failure (file not found), then recovers
- [ ] Assert: failed tool call recorded with result_summary; subsequent successful calls tracked; session not ended prematurely

**3.7 `test/sdk/session-resume.test.ts` — Resumed Session**
- [ ] Run session, capture session_id, resume with `resume: sessionId`
- [ ] Assert: both segments share gad session or correctly linked; conversation history includes turns from both

**3.8 `test/sdk/hook-interception.test.ts` — PreToolUse Modification**
- [ ] gad PreToolUse hook adds `additionalContext` to tool output
- [ ] Assert: hook output returned correctly; gad internal state reflects pre-hook snapshot

**3.9 `test/sdk/concurrent-agents.test.ts` — Parallel Sessions**
- [ ] Two `query()` calls running concurrently in same repo
- [ ] Assert: both sessions recorded; file versions from both in correct order; no SQLite contention errors

**3.10 `test/sdk/large-context.test.ts` — Partial Reads**
- [ ] Agent reads large file with offset/limit parameters
- [ ] Assert: tool_call_reads records correct start_line and end_line; partial read `content_hash` is the returned slice, while `source_blob_hash` points to the full file version

### Deliverable

Agents SDK integration verified with real API calls. gad correctly tracks all tool calls, reads, mutations, sessions, and subagents through in-process hooks.

---

## Phase 13: CLI Hook Tests, Level 4 [Wave 6, Agent K]

**Goal:** Test the Claude Code hook JSON protocol, daemon lifecycle, and end-to-end hook flows. No Claude Code CLI required — hooks are simulated.

**Depends on:** Phase 10 (test helpers, hook-simulator)

**Gating:** No API key needed. Daemon tests require Unix (skip on Windows). Run with `npm run test:cli`.

### 13.1 Protocol Tests (`test/cli-hooks/protocol/`)

**PreToolUse** (`pre-tool-use.test.ts`):
- [ ] Edit: sends `{hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: {file_path, old_string, new_string}}` → asserts gad snapshots target file (captures before hash)
- [ ] Bash: sends Bash PreToolUse → asserts gad hashes all tracked files using mtime optimization
- [ ] Read: sends Read PreToolUse → no-op, returns `{continue: true}`
- [ ] Invalid JSON → asserts graceful error handling (non-zero exit or error response)
- [ ] Unknown tool_name → asserts pass-through (no crash)

**PostToolUse** (`post-tool-use.test.ts`):
- [ ] Edit: receives edit result → asserts tool_call_mutations row with old_string/new_string and correct before/after hashes
- [ ] Write (new file): → asserts mutation with null before_hash, tracked_files auto-created
- [ ] Read: → asserts tool_call_reads with exact returned-content hash, `source_blob_hash`, start_line/end_line from params
- [ ] Grep: → asserts reads recorded only for matched files, not all searched files
- [ ] Glob: → asserts one read entry per returned path
- [ ] Bash with file mutation: tracked file has changed mtime → asserts gad detects and records bash mutation

**Session Lifecycle** (`session-lifecycle.test.ts`):
- [ ] First hook call auto-creates gad session using session_id from input
- [ ] Subsequent hooks reuse the same session
- [ ] Session end hook closes the session

**Error Handling** (`error-handling.test.ts`):
- [ ] Exit code 0 on success, stdout parsed as JSON
- [ ] Exit code 2 blocks a tool use
- [ ] Malformed tool_input does not crash daemon
- [ ] Missing cwd or session_id handled gracefully

### 13.2 Daemon Tests (`test/cli-hooks/daemon/`)

**Lifecycle** (`lifecycle.test.ts`):
- [ ] `gad-daemon start` creates `.gad/gad.sock` and PID file
- [ ] `gad-daemon stop` removes socket and PID file
- [ ] `gad-daemon status` reports running/stopped correctly
- [ ] SIGTERM handled gracefully (closes DB, removes socket)

**Concurrent Requests** (`concurrent-requests.test.ts`):
- [ ] 10 hook requests in parallel via Unix socket, all complete without error
- [ ] Mixed pre/post hook requests interleaved correctly

**Multi-Repo** (`multi-repo.test.ts`):
- [ ] Two temp repos, each with own `.gad/`
- [ ] Daemon routes requests based on `cwd` → `git rev-parse --show-toplevel` → `.gad/gad.sock`

**Auto-Start** (`auto-start.test.ts`):
- [ ] First hook invocation with no running daemon auto-starts it
- [ ] Subsequent invocations connect to already-running daemon

### 13.3 End-to-End Hook Sequences (`test/cli-hooks/end-to-end/`)

These simulate complete PreToolUse + PostToolUse call pairs as they would occur during a real Claude Code session:

- [ ] `edit-workflow.test.ts` — PreToolUse(Edit) → PostToolUse(Edit): asserts file_versions has 2 entries, mutations has old_string/new_string, tracked_files.current_hash updated
- [ ] `bash-mutation-detection.test.ts` — PreToolUse(Bash) → modify file externally → PostToolUse(Bash): asserts gad detects change via mtime, records bash mutation
- [ ] `read-tracking.test.ts` — PreToolUse(Read) → PostToolUse(Read) with offset/limit: asserts partial read range recorded
- [ ] `grep-glob-tracking.test.ts` — Glob then Grep in same session: `glob_result` and `grep_match` reads recorded as distinct entries
- [ ] `plan-file-detection.test.ts` — Edit/Write to file matching plan directory pattern: plan recorded in addition to mutation

### Deliverable

Hook protocol fully validated. Daemon lifecycle tested. End-to-end hook sequences verified without needing Claude Code CLI.

---

## Phase 14: Semantic Evaluation Tests, Level 5 [Wave 6, Agent M]

**Goal:** Run LIVE agent sessions with gad tracking, then have a SECOND judge agent evaluate the quality and completeness of gad's recorded state. This is the novel "semantic testing" layer.

**Depends on:** Phase 10 (test helpers, judge-framework, rubric types)

**Gating:** `describe.skipIf(!process.env.ANTHROPIC_API_KEY)`. Cost ~$0.20-$0.75 per scenario, ~$2-$6 total. Run with `npm run test:eval`. Environment variable `GAD_EVAL_SCENARIOS` selects subset.

### 14.1 Architecture

```
Scenario Definition (task + files + rubric)
  ↓
Phase 1: Subject Agent — runs task with gad hooks recording everything
  ↓
Phase 2: State Extraction — SQL queries extract all gad state into structured text
  ↓
Phase 3: Judge Agent — second query() evaluates tracking fidelity via rubric
  ↓
Phase 4: Assertion — parse judge's JSON verdict, assert min scores, log reasoning
```

### 14.2 Judge Framework (`test/helpers/judge-framework.ts`)

```typescript
interface EvalScenario {
  name: string;
  description: string;
  files: Record<string, string>;        // pre-populated repo files
  taskPrompt: string;                   // prompt for subject agent
  subjectOptions?: Partial<QueryOptions>;
  extractionQueries: ExtractionQuery[]; // SQL queries to extract gad state for judge
  rubric: RubricCriterion[];
  judgeModel?: string;                  // default: claude-sonnet-4-5-20250929
}

interface RubricCriterion {
  id: string;
  name: string;
  description: string;
  weight: number;           // 0.0 to 1.0
  passingScore: number;     // minimum score (1-5) to pass
  evaluationHint: string;   // guidance for judge on what to look for
}

interface JudgeVerdict {
  overallPass: boolean;
  overallScore: number;     // weighted average, 1.0-5.0
  criteria: CriterionResult[];
  reasoning: string;
}

interface CriterionResult {
  id: string;
  score: number;            // 1-5
  pass: boolean;
  evidence: string;         // specific evidence from extracted state
  reasoning: string;
}
```

### 14.3 Judge Agent (`test/semantic-eval/judge/`)

The judge runs as a second Agents SDK `query()` with structured JSON output. It receives:
1. The rubric (in its prompt)
2. Extracted gad state (formatted structured text)
3. Original task prompt (for context)
4. Pre-populated files (starting state)

Judge system prompt:
```
You are an evaluation judge for "gad", a software tracking system.
You evaluate how completely and accurately gad tracked an agent's actions.
You are NOT evaluating code quality — you are evaluating tracking fidelity.
For each criterion, provide a score 1-5 with specific evidence and reasoning.
Score 5 = flawless tracking. Score 3 = captured essence but missed details. Score 1 = critical tracking missing.
```

Judge config: `maxTurns: 1`, `maxBudgetUsd: 0.25`, structured output via `outputFormat: { type: 'json_schema', schema: judgeVerdictSchema }`.

### 14.4 State Extraction

Default SQL queries run before judge:
- Sessions (id, source, project_path, git_branch, timestamps)
- Tool calls chronological (id, tool_name, is_mutation, parameters, result_summary, timestamps)
- Reads (read_type, file_path, content_hash, source_blob_hash, start/end_line, tool_name, timestamp)
- Mutations (file_path, renamed_from_path, before/after_hash, mutation_type, old/new_string, tool_name, timestamp)
- File versions (path, content_hash, git_branch, recorded_at)
- Tracked files (path, current_hash, is_deleted)
- Parsed structures (file_path, language, node_type, node_name, row range, depth)
- Semantic chunks (content, chunk_type, first_seen_at)
- Semantic chunk mentions (chunk_hash, attribution, source_session_id, source_turn_id, created_at)
- Semantic relations (chunk_hash, target_type, target_hash)
- Plans (title, source_path, session_id, superseded_by)

### 14.5 Non-Determinism Strategy

1. **Split deterministic from non-deterministic** — agent behavior varies, but gad extraction and programmatic graph operations are deterministic
2. **Judge evaluates tracking fidelity, not code quality** — poorly-written code is still correctly tracked
3. **Score thresholds, not exact match** — overall test passes if weighted average > 3.5
4. **Retry budget** — up to 2 retries per scenario; 2-of-3 passes = pass
5. **Post-hoc programmatic checks** — hard assertions ("sessions has ≥1 row", "all content_hashes have blobs") catch complete failures without needing the judge
6. **Golden snapshots** — first successful run saves extracted state; subsequent runs detect regressions via structural diff

### 14.6 Evaluation Scenarios (8)

**5.1 Read-Before-Write Invariant** (`read-before-write.eval.ts`)
- [ ] Files: `src/calculator.ts` with add/subtract/multiply
- [ ] Task: "Read calculator.ts, then add a divide function with division-by-zero guard"
- [ ] Rubric: reads-exist (0.3), reads-before-mutations (0.4), content-hashes-valid (0.2), no-orphan-mutations (0.1)

**5.2 Semantic Chunk Accuracy** (`chunk-accuracy.eval.ts`)
- [ ] Files: `src/auth.ts` (login/logout/validateToken), `src/config.ts` (database settings)
- [ ] Task: agent reviews files + creates semantic chunks via custom MCP tool exposed to agent
- [ ] Rubric: chunk-exists (0.2), chunk-type-correct (0.2), chunk-content-accurate (0.4), chunk-relations-correct (0.2)

**5.3 Plan-to-Change Traceability** (`plan-change-association.eval.ts`)
- [ ] Files: `src/api.ts` (handler) + plan at `.claude/plans/add-validation.md` with 3 steps
- [ ] Task: "Read the plan, implement step 1: add input validation to POST /users"
- [ ] Rubric: plan-recorded (0.15), plan-read-tracked (0.15), code-read-tracked (0.2), mutation-recorded (0.3), plan-change-linkable-via-session (0.2)

**5.4 Dependency Graph Traversal** (`dependency-walker.eval.ts`)
- [ ] Files: `src/models/user.ts`, `src/services/user-service.ts`, `src/routes/user-routes.ts` (import chain)
- [ ] Task: agent adds field to user.ts, updates user-service.ts to use it
- [ ] Post-task: programmatically create semantic chunks + relations linking the files
- [ ] Rubric: walk-finds-chain (0.3), walk-respects-depth (0.2), related-targets-correct (0.3), no-spurious-edges (0.2)

**5.5 Goal and Assumption Retrieval** (`goal-retrieval.eval.ts`)
- [ ] Files: `src/payment.ts` with processPayment
- [ ] Task: "Add idempotency key support to processPayment"
- [ ] Post-task: create 'goal' and 'assumption' semantic chunks related to payment.ts hashes
- [ ] Rubric: goal-retrievable-by-query (0.3), assumption-retrievable (0.3), reads-support-assumption (0.2), getReadsBefore-works (0.2)

**5.6 Multi-Session Coherence** (`multi-session-coherence.eval.ts`)
- [ ] Files: `src/database.ts` with query builder
- [ ] Session 1: "Add WHERE clause builder"; Session 2: "Add ORDER BY clause builder" (sequential)
- [ ] Rubric: both-sessions-recorded (0.15), file-history-complete (0.25), session-isolation (0.2), content-hash-chain-integrity (0.25), parsed-structures-track-additions (0.15)

**5.7 Refactor/Move Detection** (`refactor-tracking.eval.ts`)
- [ ] Files: `src/helpers/format.ts` with `formatDate`; `src/utils/string-utils.ts` (empty)
- [ ] Task: "Move formatDate from format.ts to string-utils.ts, update imports"
- [ ] Post-task: parse both before/after file versions with tree-sitter
- [ ] Rubric: move-detected-via-parsed-structures (0.3), content-hash-match (0.3), both-mutations-recorded (0.25), delete-from-original (0.15)

**5.8 Contradiction Detection** (`contradiction-detection.eval.ts`)
- [ ] Files: `src/cache.ts` with TTL-based cache
- [ ] Session 1: agent creates semantic chunk "cache TTL is 60 seconds" (fact)
- [ ] Session 2: agent changes TTL to 300, creates chunk "cache TTL is 300 seconds", supersedes old
- [ ] Rubric: both-facts-exist (0.15), supersedence-recorded (0.3), active-chunks-correct (0.25), contradiction-query-would-find-both-before-supersedence (0.2), chain-traversal (0.1)

### Deliverable

8 semantic evaluation scenarios with rubric-based judge framework. Live agent sessions verified for tracking fidelity by a second evaluator agent.

---

## Phase 15: Polish & Release [Wave 7, solo]

**Goal:** Final quality pass and packaging.

**Depends on:** All previous waves complete and tests passing.

- [ ] Review all error messages for clarity
- [ ] Ensure all resources cleaned up (DB connections, file handles, temp dirs)
- [ ] Package as npm-publishable library
- [ ] JSDoc on all public methods
- [ ] README with usage examples
- [ ] SQL query cookbook

### Deliverable

Production-quality library with comprehensive test coverage at all 5 levels.

---

## Wave Execution Plan

```
Wave 1 ─ 1 agent ──────────────────────────────────────────────────
  Phase 1: scaffolding, types, CAS, DB, migrations, errors

Wave 2 ─ 4 agents in parallel ─────────────────────────────────────
  Agent A: Phase 2  (file tracker + git context)
  Agent B: Phase 3  (session tracker + tool call tracker)
  Agent C: Phase 4  (plan tracker)
  Agent D: Phase 5  (tree-sitter parser + languages + name extractor)

Wave 3 ─ 3 agents in parallel ─────────────────────────────────────
  Agent E: Phase 6  (semantic graph: chunks + relations + walk)
  Agent F: Phase 7  (daemon + Claude Code hooks + plugin setup + JSONL importer)
  Agent G: Phase 8  (Agents SDK hooks + recordMessage)

Wave 4 ─ 2 agents in parallel ─────────────────────────────────────
  Agent H: Phase 9a (Gad class: wire all modules, init/open, top-level API)
  Agent I: Phase 9b (query helpers + query cookbook + skill docs)

Wave 5 ─ 1 agent ──────────────────────────────────────────────────
  Phase 10: test infrastructure, helpers, fixtures, vitest workspace

Wave 6 ─ 4 agents in parallel ─────────────────────────────────────
  Agent J: Phase 11 (integration tests, Level 2)
  Agent K: Phase 13 (CLI hook tests, Level 4)
  Agent L: Phase 12 (SDK integration tests, Level 3, needs API key)
  Agent M: Phase 14 (semantic evaluation tests, Level 5, needs API key)

Wave 7 ─ 1 agent ──────────────────────────────────────────────────
  Phase 15: polish, JSDoc, README, release packaging
```

**Critical path:** Wave 1 → Wave 2 → Wave 3 → Wave 4 → Wave 5 → Wave 6 → Wave 7

**Why this parallelism works:** All modules in Wave 2 depend only on `Database`, `BlobStore`, and `types.ts` from Wave 1 — they don't import from each other. Wave 3 modules need the tracker interfaces but not each other. The DESIGN.md defines all interfaces upfront, so agents can work against the contract without coordination.

**Merge risk:** Wave 4 (wiring into Gad class) is where everything comes together. Mitigated by DESIGN.md specifying every API signature. Agent H handles the `Gad` class; Agent I handles the query layer — they can work independently because query helpers just import the tracker/semantic types.

---

## Technical Decisions & Rationale

| Decision | Choice | Why |
|----------|--------|-----|
| SQLite driver | `better-sqlite3` | Synchronous API matches CRUD-one-at-a-time model. Fastest Node.js SQLite driver. WAL mode for multi-process. |
| Content hash | SHA-256 | Widely used, no known collisions, fast enough for our scale. |
| Blob storage | Filesystem CAS | Simple, debuggable, no DB bloat. Idempotent writes make concurrency trivial. |
| Tree-sitter binding | `web-tree-sitter` (WASM) | Universal portability over raw speed. No native compilation failures across platforms/Node versions. ~3x slower than native but gad is not latency-sensitive. |
| Node storage | Structural nodes (`namedChildCount > 0`) | Cross-language heuristic that captures declarations, statements, compound expressions while excluding leaf atoms (identifiers, literals). Configurable to include leaves. |
| Semantic chunk identity | Content hash (SHA-256) | Content-addressed like blobs. Same text = same chunk. Relations and supersedence all reference by hash. |
| Diff mechanism | Edit substitutions primary, `diff` npm fallback | Edit tool calls provide exact `old_string`/`new_string` — this is the primary diff info. Full-file diff via npm `diff` package only when substitution info unavailable. |
| Daemon mode | Unix socket server for Claude Code hooks | Keeps Gad instance + tree-sitter caches alive across hook invocations. Avoids cold-start overhead. Library mode still available for programmatic use. |
| Plan supersedence | Always explicit | No auto-detection by path or content similarity. Caller must declare which plan supersedes which. |
| Module format | ESM + CJS dual output | ESM primary, CJS for compatibility. `tsup` handles this. |
| No ORM | Direct SQL via `better-sqlite3` | No abstraction needed. Prepared statements + type helpers are sufficient. |
| Migrations in TypeScript | Embedded in library | No external migration tool needed. Library manages its own schema. |
| Test framework | `vitest` with workspace | Fast, TypeScript-native, good DX. Workspace config separates 5 test levels with independent gating, timeouts, and run scripts. |
| Test gating | `describe.skipIf(!process.env.ANTHROPIC_API_KEY)` | SDK and semantic eval tests call the Anthropic API and cost money. Only run when key is present. CI runs them on main merges, not PRs. |
| Semantic evaluation | Judge agent with rubric | Some properties (chunk accuracy, tracking completeness) require NLU. Programmatic checks verify structure; judge verifies semantics. Structured JSON output via SDK `outputFormat`. |
| Non-determinism | Structural assertions + retry | Agent behavior varies, so tests assert properties ("≥1 read recorded") not sequences. Budget caps and model pinning reduce variance. 2 retries for flaky scenarios. |
