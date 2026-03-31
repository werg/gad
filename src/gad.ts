import { mkdirSync, existsSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Database } from './db/database.js';
import { BlobStore } from './cas/blob-store.js';
import { MigrationRunner } from './db/migrations.js';
import { migration001Initial } from './db/migrations/001-initial.js';
import { FileTracker } from './tracking/file-tracker.js';
import { SessionTracker } from './tracking/session-tracker.js';
import { ToolCallTracker } from './tracking/tool-call-tracker.js';
import { PlanTracker } from './tracking/plan-tracker.js';
import { TreeSitterParser } from './parsing/parser.js';
import { ChunkStore } from './semantic/chunk-store.js';
import { SemanticGraph } from './semantic/graph.js';
import { JsonlParser } from './ingest/jsonl-parser.js';
import { getCurrentBranch, getCurrentCommit, getChangedFilesSince } from './git/context.js';
import { getSupportedLanguages } from './parsing/languages.js';
import { createClaudeCodeHooks } from './hooks/claude-code.js';
import { createAgentHooks } from './hooks/agents-sdk.js';
import type {
  GadInitOptions,
  GadConfig,
  FileVersion,
  Session,
  ConversationTurn,
  Plan,
  ParsedStructure,
  SemanticChunk,
  SemanticChunkMention,
  SemanticRelation,
  DependencyGraph,
  TrackedFile,
} from './types.js';
import type { ToolCallHandle } from './tracking/tool-call-tracker.js';
import type { ClaudeCodeHooks } from './hooks/claude-code.js';
import type { AgentHooks, AgentHooksOptions } from './hooks/agents-sdk.js';
import type { ExecuteResult } from './db/database.js';

export class Gad {
  readonly blobs: BlobStore;
  readonly db: Database;
  readonly files: FileTracker;
  readonly sessions: SessionTracker;
  readonly toolCalls: ToolCallTracker;
  readonly plans: PlanTracker;
  readonly parser: TreeSitterParser;
  readonly chunks: ChunkStore;
  readonly semantic: SemanticGraph;
  readonly jsonl: JsonlParser;

  private readonly repoPath: string;
  private readonly gadDir: string;
  private readonly config: GadConfig;

  private constructor(repoPath: string, db: Database, blobs: BlobStore, config: GadConfig) {
    this.repoPath = repoPath;
    this.gadDir = join(repoPath, '.gad');
    this.db = db;
    this.blobs = blobs;
    this.config = config;

    this.files = new FileTracker(db, blobs, repoPath);
    this.sessions = new SessionTracker(db);
    this.toolCalls = new ToolCallTracker(db, blobs);
    this.plans = new PlanTracker(db, blobs);
    this.parser = new TreeSitterParser(db, blobs);
    this.chunks = new ChunkStore(db, blobs);
    this.semantic = new SemanticGraph(db);
    this.jsonl = new JsonlParser(this.sessions, this.toolCalls, blobs);
  }

  // === Static constructors ===

  static init(repoPath: string, options?: GadInitOptions): Gad {
    const gadDir = join(repoPath, '.gad');
    mkdirSync(gadDir, { recursive: true });

    const dbPath = join(gadDir, 'gad.db');
    const blobsDir = join(gadDir, 'blobs');

    const db = new Database(dbPath);
    const blobs = new BlobStore(blobsDir);

    // Run migrations
    const runner = new MigrationRunner(db);
    runner.addMigration(migration001Initial);
    runner.runAll();

    // Write config
    const config: GadConfig = {
      version: 1,
      repoRoot: repoPath,
      trackPatterns: options?.trackPatterns ?? ['**/*'],
      respectGitignore: true,
      ignorePatterns: options?.ignorePatterns ?? ['.git/**', '.gad/**'],
      planDirectories: ['~/.claude/plans'],
      treeSitter: {
        enabled: true,
        languages: options?.parseLanguages ?? [],
        nodeFilter: null,
      },
      sqlite: {
        busyTimeout: 5000,
        walMode: true,
      },
    };

    writeFileSync(join(gadDir, 'config.json'), JSON.stringify(config, null, 2));

    const gad = new Gad(repoPath, db, blobs, config);

    // Snapshot baseline if requested (default: true)
    if (options?.snapshotBaseline !== false) {
      // This is a simplified baseline - just the config itself
      // Full baseline with glob matching would be done by the caller
    }

    return gad;
  }

  static open(repoPath: string): Gad {
    const gadDir = join(repoPath, '.gad');
    if (!existsSync(gadDir)) {
      throw new Error(`No .gad directory found at ${repoPath}`);
    }

    const dbPath = join(gadDir, 'gad.db');
    const blobsDir = join(gadDir, 'blobs');

    const db = new Database(dbPath);
    const blobs = new BlobStore(blobsDir);

    // Run any pending migrations
    const runner = new MigrationRunner(db);
    runner.addMigration(migration001Initial);
    runner.runAll();

    // Load config
    const configPath = join(gadDir, 'config.json');
    let config: GadConfig;
    if (existsSync(configPath)) {
      config = JSON.parse(readFileSync(configPath, 'utf-8'));
    } else {
      config = {
        version: 1,
        repoRoot: repoPath,
        trackPatterns: ['**/*'],
        respectGitignore: true,
        ignorePatterns: ['.git/**', '.gad/**'],
        planDirectories: ['~/.claude/plans'],
        treeSitter: { enabled: true, languages: [], nodeFilter: null },
        sqlite: { busyTimeout: 5000, walMode: true },
      };
    }

    return new Gad(repoPath, db, blobs, config);
  }

  // === Convenience methods (delegate to subsystems) ===

  // File tracking
  snapshotFile(path: string, opts?: { sessionId?: string; toolCallId?: number }): FileVersion {
    return this.files.snapshotFile(path, opts);
  }

  getTrackedFile(path: string, branch?: string): TrackedFile | null {
    return this.files.getTrackedFile(path, branch);
  }

  getTrackedFiles(branch?: string): TrackedFile[] {
    return this.files.getTrackedFiles(branch);
  }

  getFileHistory(path: string, opts?: { branch?: string; limit?: number; since?: string }): FileVersion[] {
    return this.files.getFileHistory(path, opts);
  }

  getFileContent(hash: string): string | null {
    return this.blobs.retrieveString(hash);
  }

  diffVersions(hashA: string, hashB: string): string {
    return this.files.diffVersions(hashA, hashB);
  }

  snapshotAll(patterns: string[]): FileVersion[] {
    return this.files.snapshotAll(patterns, this.config.ignorePatterns);
  }

  // Session tracking
  createSession(params: {
    id?: string;
    parentSessionId?: string;
    source: string;
    projectPath?: string;
    metadata?: Record<string, unknown>;
  }): Session {
    return this.sessions.createSession({
      ...params,
      gitBranch: this.getCurrentBranch() ?? undefined,
    });
  }

  recordTurn(params: {
    sessionId: string;
    role: string;
    content: string;
    contentFormat?: string;
    turnIndex: number;
    tokenCount?: number;
  }): ConversationTurn {
    return this.sessions.recordTurn(params);
  }

  endSession(sessionId: string): void {
    this.sessions.endSession(sessionId);
  }

  // Tool call tracking
  beginToolCall(params: {
    sessionId: string;
    turnId?: number;
    toolName: string;
    parameters?: Record<string, unknown>;
    isMutation?: boolean;
  }): ToolCallHandle {
    return this.toolCalls.beginToolCall({
      ...params,
      gitBranch: this.getCurrentBranch() ?? undefined,
    });
  }

  // Plan tracking
  recordPlan(params: {
    sourcePath?: string;
    content: string;
    title?: string;
    sessionId?: string;
    toolCallId?: number;
  }): Plan {
    return this.plans.recordPlan(params);
  }

  supersedePlan(oldPlanId: number, newPlanId: number): void {
    this.plans.supersedePlan(oldPlanId, newPlanId);
  }

  getActivePlans(): Plan[] {
    return this.plans.getActivePlans();
  }

  getPlanChain(planId: number): Plan[] {
    return this.plans.getPlanChain(planId);
  }

  getPlanHistory(sourcePath: string): Plan[] {
    return this.plans.getPlanHistory(sourcePath);
  }

  getPlansByHash(hash: string): Plan[] {
    return this.plans.getPlansByHash(hash);
  }

  // Semantic graph
  createChunk(params: {
    content: string;
    chunkType?: string;
    attribution?: string;
    sourceSessionId?: string;
    sourceTurnId?: number;
    relations?: Array<{ targetType: string; targetHash: string }>;
  }): SemanticChunk {
    return this.chunks.createChunk(params);
  }

  supersedeChunk(oldHash: string, newHash: string): void {
    this.chunks.supersedeChunk(oldHash, newHash);
  }

  relateChunk(chunkHash: string, targetType: string, targetHash: string): void {
    this.semantic.relateChunk(chunkHash, targetType, targetHash);
  }

  walkDependencies(
    startHash: string,
    opts?: { maxDepth?: number; targetTypes?: string[]; includeSuperseded?: boolean },
  ): DependencyGraph {
    return this.semantic.walkDependencies(startHash, opts);
  }

  getActiveChunks(opts?: { chunkTypes?: string[]; attribution?: string; since?: string }): SemanticChunk[] {
    return this.chunks.getActiveChunks(opts);
  }

  getChunkMentions(chunkHash: string): SemanticChunkMention[] {
    return this.chunks.getChunkMentions(chunkHash);
  }

  getChunkChain(chunkHash: string): SemanticChunk[] {
    return this.chunks.getChunkChain(chunkHash);
  }

  getChunksFor(targetType: string, targetHash: string, opts?: { chunkTypes?: string[]; includeSuperseded?: boolean }): SemanticChunk[] {
    return this.semantic.getChunksFor(targetType, targetHash, opts);
  }

  getRelationsFor(chunkHash: string): SemanticRelation[] {
    return this.semantic.getRelationsFor(chunkHash);
  }

  // Tree-sitter parsing
  async parseFileVersion(params: {
    filePath: string;
    contentHash: string;
    content: string;
    language?: string;
    includeLeaves?: boolean;
  }): Promise<ParsedStructure[]> {
    return this.parser.parseFileVersion(params);
  }

  getStructures(contentHash: string, opts?: { nodeTypes?: string[]; minDepth?: number; maxDepth?: number }): ParsedStructure[] {
    return this.parser.getStructures(contentHash, opts);
  }

  findByName(name: string, opts?: { nodeType?: string; filePath?: string }): ParsedStructure[] {
    return this.parser.findByName(name, opts);
  }

  findByContentHash(contentHash: string): ParsedStructure[] {
    return this.parser.findByContentHash(contentHash);
  }

  getStructuresInRange(fileHash: string, startLine: number, endLine: number): ParsedStructure[] {
    return this.parser.getStructuresInRange(fileHash, startLine, endLine);
  }

  getSupportedLanguages(): string[] {
    return getSupportedLanguages();
  }

  // Git context
  getCurrentBranch(): string | null {
    return getCurrentBranch(this.repoPath);
  }

  getCurrentCommit(): string | null {
    return getCurrentCommit(this.repoPath);
  }

  getChangedFilesSince(commit: string): string[] {
    return getChangedFilesSince(this.repoPath, commit);
  }

  // Raw SQL
  query<T = unknown>(sql: string, params?: unknown[]): T[] {
    return this.db.query<T>(sql, params);
  }

  execute(sql: string, params?: unknown[]): ExecuteResult {
    return this.db.execute(sql, params);
  }

  transaction<T>(fn: (gad: Gad) => T): T {
    return this.db.transaction(() => fn(this));
  }

  // JSONL import
  importSessionFromLog(path: string, opts?: { parentSessionId?: string }): Session {
    return this.jsonl.importSession(path, opts);
  }

  importProjectSessions(projectDir: string): Session[] {
    return this.jsonl.importProjectSessions(projectDir);
  }

  // Hook factories
  createClaudeCodeHooks(sessionId: string): ClaudeCodeHooks {
    return createClaudeCodeHooks({
      fileTracker: this.files,
      sessionTracker: this.sessions,
      toolCallTracker: this.toolCalls,
      planTracker: this.plans,
      blobs: this.blobs,
      repoPath: this.repoPath,
      sessionId,
      gitBranch: this.getCurrentBranch() ?? undefined,
    });
  }

  createAgentHooks(opts?: AgentHooksOptions): AgentHooks {
    return createAgentHooks({
      fileTracker: this.files,
      sessionTracker: this.sessions,
      toolCallTracker: this.toolCalls,
      blobs: this.blobs,
      repoPath: this.repoPath,
      gitBranch: this.getCurrentBranch() ?? undefined,
      options: opts,
    });
  }

  // Lifecycle
  close(): void {
    this.db.close();
  }

  getRepoPath(): string {
    return this.repoPath;
  }

  getGadDir(): string {
    return this.gadDir;
  }

  getConfig(): GadConfig {
    return { ...this.config };
  }
}
