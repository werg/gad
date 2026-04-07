// Main Gad class
export { Gad } from './gad.js';

// Error types
export {
  GadError,
  BlobNotFoundError,
  DatabaseError,
  MigrationError,
  FileNotFoundError,
  SessionNotFoundError,
  ToolCallNotFoundError,
} from './errors.js';

// Embeddings (similarity-search hop primitive)
export {
  MockEmbedder,
  HuggingFaceEmbedder,
  createDefaultEmbedder,
  cosineSimilarity,
  l2Normalize,
  topKBySimilarity,
  packVector,
  unpackVector,
} from './semantic/embeddings.js';
export type { Embedder, HuggingFaceEmbedderOptions } from './semantic/embeddings.js';

// Type definitions
export type {
  TrackedFile,
  FileVersion,
  Session,
  ConversationTurn,
  ToolCall,
  ToolCallRead,
  ToolCallMutation,
  Plan,
  ParsedStructure,
  SemanticChunk,
  SemanticChunkMention,
  SemanticRelation,
  ChunkEmbedding,
  TurnEmbedding,
  DependencyGraph,
  GadInitOptions,
  GadConfig,
} from './types.js';

// CAS blob store
export { BlobStore } from './cas/blob-store.js';

// Database
export { Database } from './db/database.js';
export type { ExecuteResult } from './db/database.js';

// Migrations
export { MigrationRunner } from './db/migrations.js';
export type { Migration } from './db/migrations.js';

// Built-in migrations
export { migration001Initial } from './db/migrations/001-initial.js';

// Tracking
export { FileTracker } from './tracking/file-tracker.js';
export { PlanTracker } from './tracking/plan-tracker.js';
export { SessionTracker } from './tracking/session-tracker.js';
export { ToolCallTracker } from './tracking/tool-call-tracker.js';
export type { ToolCallHandle } from './tracking/tool-call-tracker.js';

// Git context
export { getCurrentBranch, getCurrentCommit, isGitRepo, getRepoRoot, getChangedFilesSince, getGitLog, getTrackedGitFiles, getClaudeCodeProjectDir } from './git/context.js';
export type { GitLogEntry } from './git/context.js';

// Parsing (Tree-sitter)
export { TreeSitterParser } from './parsing/parser.js';
export { detectLanguage, getSupportedLanguages } from './parsing/languages.js';
export { extractName } from './parsing/name-extractor.js';

// Semantic graph
export { ChunkStore } from './semantic/chunk-store.js';
export { SemanticGraph } from './semantic/graph.js';

// Claude Code hooks
export { createClaudeCodeHooks } from './hooks/claude-code.js';
export type { ClaudeCodeHooks } from './hooks/claude-code.js';

// Agents SDK hooks
export { createAgentHooks } from './hooks/agents-sdk.js';
export type { AgentHooks, AgentHooksOptions, SDKMessage } from './hooks/agents-sdk.js';

// Bootstrap
export {
  bootstrapSemanticGraph,
  parseSignpostsFromText,
  classifyEvidence,
} from './bootstrap.js';
export type { BootstrapOptions, BootstrapResult, ParsedSignpost } from './bootstrap.js';

// Setup
export { setupHooks } from './setup.js';
export type { SetupResult } from './setup.js';

// Daemon
export { DaemonServer } from './daemon/server.js';
export type { DaemonRequest, DaemonResponse } from './daemon/server.js';
export { DaemonClient } from './daemon/client.js';

// JSONL ingest
export { JsonlParser } from './ingest/jsonl-parser.js';

// Query helpers
export {
  getAssumptionsForChange,
  getChangeContext,
  getFunctionHistory,
  detectMoves,
  getRelatedChunks,
  getSessionTimeline,
  getFileTimeline,
} from './queries.js';
