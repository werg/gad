import { mkdirSync, existsSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { setupHooks } from './setup.js';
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
import {
  packVector,
  unpackVector,
  topKBySimilarity,
  type Embedder,
} from './semantic/embeddings.js';
import { getCurrentBranch, getCurrentCommit, getChangedFilesSince, getGitLog, isGitRepo, getTrackedGitFiles, getClaudeCodeProjectDir } from './git/context.js';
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
import type { BootstrapOptions, BootstrapResult } from './bootstrap.js';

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
    this.jsonl = new JsonlParser(this.sessions, this.toolCalls, blobs, db);
  }

  // === Static constructors ===

  /** Initialize a new gad instance, creating the .gad/ directory, database, and config. */
  static init(repoPath: string, options?: GadInitOptions): Gad {
    const gadDir = join(repoPath, '.gad');

    // If already initialized, open instead of re-creating
    if (existsSync(join(gadDir, 'gad.db'))) {
      return Gad.open(repoPath);
    }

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
      // Use git ls-files if in a git repo and using default patterns (respects .gitignore automatically)
      const usingDefaultPatterns = !options?.trackPatterns || options.trackPatterns.length === 0 ||
        (options.trackPatterns.length === 1 && options.trackPatterns[0] === '**/*');
      if (isGitRepo(repoPath) && usingDefaultPatterns) {
        const gitFiles = getTrackedGitFiles(repoPath);
        if (gitFiles.length > 0) {
          gad.files.snapshotAll(gitFiles.map(f => f), []);  // git already filtered
        }
      } else {
        gad.snapshotAll(config.trackPatterns);
      }
    }

    return gad;
  }

  /** Open an existing gad instance from a .gad/ directory. Runs any pending migrations. */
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
  /** Snapshot a file: read from disk, hash, store blob, record version. Path is relative to repo root. */
  snapshotFile(path: string, opts?: { sessionId?: string; toolCallId?: number }): FileVersion {
    return this.files.snapshotFile(path, opts);
  }

  /** Get the current tracked state of a file. */
  getTrackedFile(path: string, branch?: string): TrackedFile | null {
    return this.files.getTrackedFile(path, branch);
  }

  /** List all tracked files for a branch. */
  getTrackedFiles(branch?: string): TrackedFile[] {
    return this.files.getTrackedFiles(branch);
  }

  /** Get version history for a file, ordered by recording time. */
  getFileHistory(path: string, opts?: { branch?: string; limit?: number; since?: string }): FileVersion[] {
    return this.files.getFileHistory(path, opts);
  }

  /** Retrieve file content by its SHA-256 hash. Returns null if blob not found. */
  getFileContent(hash: string): string | null {
    return this.blobs.retrieveString(hash);
  }

  /** Compute a unified diff between two file versions by content hash. */
  diffVersions(hashA: string, hashB: string): string {
    return this.files.diffVersions(hashA, hashB);
  }

  /** Snapshot multiple files matching glob patterns. Uses fast-glob for matching. */
  snapshotAll(patterns: string[]): FileVersion[] {
    return this.files.snapshotAll(patterns, this.config.ignorePatterns);
  }

  // Session tracking
  /** Create a new tracking session. Auto-detects git branch. */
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

  /** Record a conversation turn within a session. */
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

  /** End a session, setting its ended_at timestamp. */
  endSession(sessionId: string): void {
    this.sessions.endSession(sessionId);
  }

  // Tool call tracking
  /** Begin tracking a tool call. Returns a handle for recording reads and mutations. */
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
  /** Record an immutable plan snapshot. Content is stored in the blob store. */
  recordPlan(params: {
    sourcePath?: string;
    content: string;
    title?: string;
    sessionId?: string;
    toolCallId?: number;
  }): Plan {
    return this.plans.recordPlan(params);
  }

  /** Mark a plan as superseded by another plan. */
  supersedePlan(oldPlanId: number, newPlanId: number): void {
    this.plans.supersedePlan(oldPlanId, newPlanId);
  }

  /** Get all non-superseded plans. */
  getActivePlans(): Plan[] {
    return this.plans.getActivePlans();
  }

  /** Follow the supersedence chain for a plan (forward and backward). */
  getPlanChain(planId: number): Plan[] {
    return this.plans.getPlanChain(planId);
  }

  /** Get all plan snapshots for a given source path. */
  getPlanHistory(sourcePath: string): Plan[] {
    return this.plans.getPlanHistory(sourcePath);
  }

  /** Find all plans with a specific content hash. */
  getPlansByHash(hash: string): Plan[] {
    return this.plans.getPlansByHash(hash);
  }

  // Semantic graph
  /** Create a topical signpost (semantic chunk). Upsert by content hash;
   * optional topic_label, attribution, mentions, and relations. */
  createChunk(params: {
    content: string;
    topicLabel?: string;
    attribution?: string;
    sourceSessionId?: string;
    sourceTurnId?: number;
    relations?: Array<{ targetType: string; targetHash: string }>;
  }): SemanticChunk {
    return this.chunks.createChunk(params);
  }

  /** Add a relation from a semantic chunk to a target (by content hash or ID). */
  relateChunk(chunkHash: string, targetType: string, targetHash: string): void {
    this.semantic.relateChunk(chunkHash, targetType, targetHash);
  }

  /** BFS traversal of the semantic dependency graph from a starting chunk. */
  walkDependencies(
    startHash: string,
    opts?: { maxDepth?: number; targetTypes?: string[] },
  ): DependencyGraph {
    return this.semantic.walkDependencies(startHash, opts);
  }

  /** List semantic chunks (topical signposts), with optional filters. */
  listChunks(opts?: { attribution?: string; since?: string }): SemanticChunk[] {
    return this.chunks.listChunks(opts);
  }

  /** Get all provenance mentions for a semantic chunk. */
  getChunkMentions(chunkHash: string): SemanticChunkMention[] {
    return this.chunks.getChunkMentions(chunkHash);
  }

  /** Add a provenance or grounding mention to an existing semantic chunk. */
  addChunkMention(params: {
    chunkHash: string;
    attribution?: string;
    sourceSessionId?: string;
    sourceTurnId?: number;
  }): void {
    this.chunks.addChunkMention(params);
  }

  /** Get all semantic chunks related to a target. */
  getChunksFor(targetType: string, targetHash: string): SemanticChunk[] {
    return this.semantic.getChunksFor(targetType, targetHash);
  }

  /** Get all relations for a semantic chunk. */
  getRelationsFor(chunkHash: string): SemanticRelation[] {
    return this.semantic.getRelationsFor(chunkHash);
  }

  // Embeddings
  /** Upsert a chunk embedding for a given model. */
  upsertChunkEmbedding(params: {
    chunkHash: string;
    model: string;
    dim: number;
    vector: Buffer;
  }): void {
    this.chunks.upsertChunkEmbedding(params);
  }

  /** Upsert a turn embedding for a given model. */
  upsertTurnEmbedding(params: {
    turnId: number;
    model: string;
    dim: number;
    vector: Buffer;
  }): void {
    this.chunks.upsertTurnEmbedding(params);
  }

  /**
   * Embed a single text and store the vector against a chunk hash. Convenience
   * over `upsertChunkEmbedding` that handles the embedder call + packing.
   */
  async embedAndStoreChunk(
    embedder: Embedder,
    chunkHash: string,
    content: string,
  ): Promise<void> {
    const [vec] = await embedder.embed([content]);
    this.chunks.upsertChunkEmbedding({
      chunkHash,
      model: embedder.model,
      dim: vec.length,
      vector: packVector(vec),
    });
  }

  /**
   * Embed a single text and store the vector against a turn id. Convenience
   * over `upsertTurnEmbedding` that handles the embedder call + packing.
   */
  async embedAndStoreTurn(
    embedder: Embedder,
    turnId: number,
    content: string,
  ): Promise<void> {
    const [vec] = await embedder.embed([content]);
    this.chunks.upsertTurnEmbedding({
      turnId,
      model: embedder.model,
      dim: vec.length,
      vector: packVector(vec),
    });
  }

  /**
   * Find the top-K most similar chunks (topical signposts) to a query string,
   * using the given embedder. Brute-force cosine over all chunk_embeddings
   * for the embedder's model. Adequate for <10k chunks; swap in a vector
   * index when scale demands.
   */
  async findSimilarChunks(
    embedder: Embedder,
    query: string,
    k: number,
  ): Promise<Array<{ chunkHash: string; score: number }>> {
    const [queryVec] = await embedder.embed([query]);
    const rows = this.chunks.listChunkEmbeddings(embedder.model);
    const candidates = rows.map((row) => ({
      id: row.chunkHash,
      vector: unpackVector(row.vector, row.dim),
    }));
    return topKBySimilarity(queryVec, candidates, k).map((r) => ({
      chunkHash: r.id,
      score: r.score,
    }));
  }

  /**
   * Find the top-K most similar conversation turns to a query string. Same
   * approach as findSimilarChunks but over turn_embeddings.
   */
  async findSimilarTurns(
    embedder: Embedder,
    query: string,
    k: number,
  ): Promise<Array<{ turnId: number; score: number }>> {
    const [queryVec] = await embedder.embed([query]);
    const rows = this.chunks.listTurnEmbeddings(embedder.model);
    const candidates = rows.map((row) => ({
      id: row.turnId,
      vector: unpackVector(row.vector, row.dim),
    }));
    return topKBySimilarity(queryVec, candidates, k).map((r) => ({
      turnId: r.id,
      score: r.score,
    }));
  }

  // Tree-sitter parsing
  /** Parse a file version with tree-sitter and store structural AST nodes. */
  async parseFileVersion(params: {
    filePath: string;
    contentHash: string;
    content: string;
    language?: string;
    includeLeaves?: boolean;
  }): Promise<ParsedStructure[]> {
    return this.parser.parseFileVersion(params);
  }

  /** Get parsed structures for a file version by content hash. */
  getStructures(contentHash: string, opts?: { nodeTypes?: string[]; minDepth?: number; maxDepth?: number }): ParsedStructure[] {
    return this.parser.getStructures(contentHash, opts);
  }

  /** Find parsed structures by name across all versions. */
  findByName(name: string, opts?: { nodeType?: string; filePath?: string }): ParsedStructure[] {
    return this.parser.findByName(name, opts);
  }

  /** Find all occurrences of identical content (by hash) across files and versions. */
  findByContentHash(contentHash: string): ParsedStructure[] {
    return this.parser.findByContentHash(contentHash);
  }

  /** Get parsed structures overlapping a line range in a file version. */
  getStructuresInRange(fileHash: string, startLine: number, endLine: number): ParsedStructure[] {
    return this.parser.getStructuresInRange(fileHash, startLine, endLine);
  }

  /** Get list of languages supported by tree-sitter parsing. */
  getSupportedLanguages(): string[] {
    return getSupportedLanguages();
  }

  // Git context
  /** Get the current git branch, or null if not in a git repo. */
  getCurrentBranch(): string | null {
    return getCurrentBranch(this.repoPath);
  }

  /** Get the current git commit hash, or null if not in a git repo. */
  getCurrentCommit(): string | null {
    return getCurrentCommit(this.repoPath);
  }

  /** Get files changed since a git commit. */
  getChangedFilesSince(commit: string): string[] {
    return getChangedFilesSince(this.repoPath, commit);
  }

  // Raw SQL
  /** Run a read-only SQL query against the gad database. */
  query<T = unknown>(sql: string, params?: unknown[]): T[] {
    return this.db.query<T>(sql, params);
  }

  /** Execute a SQL statement (INSERT/UPDATE/DELETE). */
  execute(sql: string, params?: unknown[]): ExecuteResult {
    return this.db.execute(sql, params);
  }

  /** Run a function inside a SQLite transaction. */
  transaction<T>(fn: (gad: Gad) => T): T {
    return this.db.transaction(() => fn(this));
  }

  // JSONL import
  /** Import a Claude Code JSONL session log file. */
  importSessionFromLog(path: string, opts?: { parentSessionId?: string }): Session {
    return this.jsonl.importSession(path, opts);
  }

  /** Import all sessions from a Claude Code project directory. */
  importProjectSessions(projectDir: string): Session[] {
    return this.jsonl.importProjectSessions(projectDir);
  }

  // Hook factories
  /** Create Claude Code hook handlers for a session. */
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

  /** Create Agents SDK hook handlers with session tracking and message recording. */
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

  // Git history replay
  /** Replay git history to backfill file versions from past commits. */
  async replayGitHistory(opts?: { limit?: number; since?: string }): Promise<number> {
    const log = getGitLog(this.repoPath, opts);
    let count = 0;

    for (const entry of log.reverse()) { // oldest first
      for (const filePath of entry.files) {
        try {
          // Get file content at that commit
          const content = execFileSync('git', ['show', `${entry.hash}:${filePath}`], {
            cwd: this.repoPath,
            encoding: 'utf-8',
            stdio: ['pipe', 'pipe', 'pipe'],
          });

          const hash = this.blobs.store(content);

          // Check if already replayed — skip if a version with same path + content_hash + git_commit exists
          const existingVersion = this.db.query<{ id: number }>(
            `SELECT id FROM file_versions WHERE path = ? AND content_hash = ? AND git_commit = ?`,
            [filePath, hash, entry.hash],
          );
          if (existingVersion.length > 0) continue;

          // Register blob
          this.db.execute('INSERT OR IGNORE INTO blobs (hash, size) VALUES (?, ?)', [hash, Buffer.byteLength(content)]);

          // Insert file version
          const branch = this.getCurrentBranch() ?? 'unknown';
          this.db.execute(
            `INSERT INTO file_versions (path, content_hash, git_branch, git_commit, recorded_at)
             VALUES (?, ?, ?, ?, ?)`,
            [filePath, hash, branch, entry.hash, entry.date],
          );
          count++;
        } catch {
          // File might not exist at that commit (deleted, binary, etc.)
        }
      }
    }

    return count;
  }

  // Bootstrap
  /** Run an agent to analyze the project and bootstrap the semantic graph with goals, constraints, facts, and decisions. */
  async bootstrap(options?: BootstrapOptions): Promise<BootstrapResult> {
    const { bootstrapSemanticGraph } = await import('./bootstrap.js');
    return bootstrapSemanticGraph(this, options);
  }

  // Onboarding
  /**
   * Full onboarding: snapshot files, import Claude Code sessions, replay git history, parse files.
   * Call after init() or open() for a comprehensive setup.
   */
  async onboard(options?: {
    importSessions?: boolean;    // default: true
    replayGitHistory?: boolean;  // default: true
    gitHistoryLimit?: number;    // default: 50
    bootstrap?: boolean;         // default: false (costs money)
    bootstrapModel?: string;     // default: claude-haiku-4-5-20251001
    onProgress?: (step: string, detail: string) => void;
  }): Promise<{
    filesTracked: number;
    sessionsImported: number;
    gitVersionsBackfilled: number;
    chunksCreated: number;
    bootstrapConfig: Record<string, any> | null;
  }> {
    const progress = options?.onProgress ?? (() => {});
    const result: {
      filesTracked: number;
      sessionsImported: number;
      gitVersionsBackfilled: number;
      chunksCreated: number;
      bootstrapConfig: Record<string, any> | null;
    } = { filesTracked: 0, sessionsImported: 0, gitVersionsBackfilled: 0, chunksCreated: 0, bootstrapConfig: null };

    // 0. Ensure Claude Code hooks are in place
    const hookResult = setupHooks({ projectPath: this.repoPath });
    if (hookResult.hooksInstalled) {
      progress('hooks', `Hooks installed in ${hookResult.settingsPath}`);
    } else {
      progress('hooks', `Hooks already configured in ${hookResult.settingsPath}`);
    }
    if (hookResult.claudeMdUpdated) {
      progress('hooks', `gad context added to .claude/CLAUDE.md`);
    }
    for (const w of hookResult.warnings) {
      progress('hooks', `WARNING: ${w}`);
    }

    // 1. Count tracked files
    result.filesTracked = this.getTrackedFiles().length;
    progress('snapshot', `${result.filesTracked} files tracked`);

    // 2. Import Claude Code sessions
    if (options?.importSessions !== false) {
      const projectDir = getClaudeCodeProjectDir(this.repoPath);
      if (projectDir) {
        progress('import', `Found Claude Code logs at ${projectDir}`);
        const sessions = this.importProjectSessions(projectDir);
        result.sessionsImported = sessions.length;
        progress('import', `Imported ${sessions.length} sessions`);
      } else {
        progress('import', 'No Claude Code sessions found');
      }
    }

    // 3. Replay git history
    if (options?.replayGitHistory !== false) {
      progress('git', 'Replaying git history...');
      const count = await this.replayGitHistory({ limit: options?.gitHistoryLimit ?? 50 });
      result.gitVersionsBackfilled = count;
      progress('git', `Backfilled ${count} file versions`);
    }

    // 4. Parse files with tree-sitter
    progress('parse', 'Parsing files with tree-sitter...');
    const tracked = this.getTrackedFiles();
    let parsed = 0;
    for (const file of tracked) {
      if (!file.currentHash) continue;
      const existing = this.getStructures(file.currentHash);
      if (existing.length > 0) continue;
      const content = this.getFileContent(file.currentHash);
      if (!content) continue;
      const structures = await this.parseFileVersion({
        filePath: file.path,
        contentHash: file.currentHash,
        content,
      });
      if (structures.length > 0) parsed++;
    }
    progress('parse', `Parsed ${parsed} files`);

    // 5. Bootstrap semantic graph (optional, costs money)
    if (options?.bootstrap) {
      progress('bootstrap', 'Running semantic bootstrap agent...');
      const bootstrapResult = await this.bootstrap({
        model: options.bootstrapModel ?? 'claude-haiku-4-5-20251001',
        maxTurns: 15,
        onProgress: (msg) => progress('bootstrap', msg),
      });
      result.chunksCreated = bootstrapResult.chunks.length;
      result.bootstrapConfig = bootstrapResult.config;
      progress('bootstrap', `Created ${bootstrapResult.chunks.length} semantic chunks ($${bootstrapResult.cost.toFixed(4)})`);
    }

    return result;
  }

  // Lifecycle
  /** Close the database connection and release resources. */
  close(): void {
    this.db.close();
  }

  /** Get the absolute path to the repository root. */
  getRepoPath(): string {
    return this.repoPath;
  }

  /** Get the absolute path to the .gad/ directory. */
  getGadDir(): string {
    return this.gadDir;
  }

  /** Get a copy of the current gad configuration. */
  getConfig(): GadConfig {
    return { ...this.config };
  }
}
