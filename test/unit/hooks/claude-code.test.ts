import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Database } from '../../../src/db/database.js';
import { BlobStore } from '../../../src/cas/blob-store.js';
import { MigrationRunner } from '../../../src/db/migrations.js';
import { migration001Initial } from '../../../src/db/migrations/001-initial.js';
import { FileTracker } from '../../../src/tracking/file-tracker.js';
import { SessionTracker } from '../../../src/tracking/session-tracker.js';
import { ToolCallTracker } from '../../../src/tracking/tool-call-tracker.js';
import { PlanTracker } from '../../../src/tracking/plan-tracker.js';
import { createClaudeCodeHooks } from '../../../src/hooks/claude-code.js';

describe('ClaudeCodeHooks', () => {
  let tmpDir: string;
  let repoPath: string;
  let db: Database;
  let blobs: BlobStore;
  let fileTracker: FileTracker;
  let sessionTracker: SessionTracker;
  let toolCallTracker: ToolCallTracker;
  let planTracker: PlanTracker;
  const sessionId = 'test-session-001';

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'gad-hooks-test-'));
    repoPath = join(tmpDir, 'repo');
    mkdirSync(repoPath, { recursive: true });
    mkdirSync(join(repoPath, 'src'), { recursive: true });

    db = new Database(join(tmpDir, 'test.db'));
    blobs = new BlobStore(join(tmpDir, 'blobs'));
    const runner = new MigrationRunner(db);
    runner.addMigration(migration001Initial);
    runner.runAll();

    fileTracker = new FileTracker(db, blobs, repoPath);
    sessionTracker = new SessionTracker(db);
    toolCallTracker = new ToolCallTracker(db, blobs);
    planTracker = new PlanTracker(db, blobs);

    // Create a test file in the repo
    writeFileSync(join(repoPath, 'src', 'hello.ts'), 'export const hello = "world";');
  });

  afterEach(() => {
    try {
      db.close();
    } catch { /* already closed */ }
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeHooks() {
    return createClaudeCodeHooks({
      fileTracker,
      sessionTracker,
      toolCallTracker,
      planTracker,
      blobs,
      repoPath,
      sessionId,
      gitBranch: 'main',
    });
  }

  describe('preToolUse', () => {
    it('should snapshot before hash for Edit tool', () => {
      const hooks = makeHooks();
      const filePath = join(repoPath, 'src', 'hello.ts');

      // preToolUse should not throw
      hooks.preToolUse('Edit', { file_path: filePath }, 'tu-1');

      // The before hash should be captured internally (we verify via postToolUse)
    });

    it('should handle non-existent file for Write tool', () => {
      const hooks = makeHooks();
      const filePath = join(repoPath, 'src', 'new-file.ts');

      // preToolUse should not throw even though the file doesn't exist
      hooks.preToolUse('Write', { file_path: filePath }, 'tu-2');
    });

    it('should not throw for Read tool', () => {
      const hooks = makeHooks();
      hooks.preToolUse('Read', { file_path: join(repoPath, 'src', 'hello.ts') }, 'tu-3');
    });
  });

  describe('postToolUse for Edit', () => {
    it('should record mutation with before and after hashes', () => {
      const hooks = makeHooks();
      const filePath = join(repoPath, 'src', 'hello.ts');

      // Pre-tool: captures before state
      hooks.preToolUse('Edit', {
        file_path: filePath,
        old_string: '"world"',
        new_string: '"universe"',
      }, 'tu-edit-1');

      // Simulate the edit actually happening
      writeFileSync(filePath, 'export const hello = "universe";');

      // Post-tool: records the mutation
      hooks.postToolUse('Edit', {
        file_path: filePath,
        old_string: '"world"',
        new_string: '"universe"',
      }, 'Edit completed', 'tu-edit-1');

      // Verify: session was created
      const session = sessionTracker.getSession(sessionId);
      expect(session).not.toBeNull();
      expect(session!.source).toBe('claude_code');

      // Verify: tool call was recorded
      const toolCalls = toolCallTracker.getToolCalls(sessionId);
      expect(toolCalls).toHaveLength(1);
      expect(toolCalls[0].toolName).toBe('Edit');
      expect(toolCalls[0].isMutation).toBe(true);
      expect(toolCalls[0].completedAt).not.toBeNull();

      // Verify: mutation was recorded
      const mutations = toolCallTracker.getMutationsForToolCall(toolCalls[0].id);
      expect(mutations).toHaveLength(1);
      expect(mutations[0].filePath).toBe('src/hello.ts');
      expect(mutations[0].mutationType).toBe('edit');
      expect(mutations[0].beforeHash).not.toBeNull();
      expect(mutations[0].afterHash).not.toBeNull();
      expect(mutations[0].beforeHash).not.toBe(mutations[0].afterHash);
      expect(mutations[0].oldString).toBe('"world"');
      expect(mutations[0].newString).toBe('"universe"');
    });
  });

  describe('postToolUse for Write', () => {
    it('should record create mutation for new file', () => {
      const hooks = makeHooks();
      const filePath = join(repoPath, 'src', 'brand-new.ts');

      hooks.preToolUse('Write', { file_path: filePath }, 'tu-write-1');

      // Simulate writing the file
      writeFileSync(filePath, 'export const brand = "new";');

      hooks.postToolUse('Write', {
        file_path: filePath,
        content: 'export const brand = "new";',
      }, 'Write completed', 'tu-write-1');

      const toolCalls = toolCallTracker.getToolCalls(sessionId);
      expect(toolCalls).toHaveLength(1);
      expect(toolCalls[0].toolName).toBe('Write');
      expect(toolCalls[0].isMutation).toBe(true);

      const mutations = toolCallTracker.getMutationsForToolCall(toolCalls[0].id);
      expect(mutations).toHaveLength(1);
      expect(mutations[0].filePath).toBe('src/brand-new.ts');
      expect(mutations[0].mutationType).toBe('create');
      expect(mutations[0].beforeHash).toBeNull();
      expect(mutations[0].afterHash).not.toBeNull();
    });

    it('should record write mutation for existing file', () => {
      const hooks = makeHooks();
      const filePath = join(repoPath, 'src', 'hello.ts');

      hooks.preToolUse('Write', { file_path: filePath }, 'tu-write-2');

      // Simulate overwriting the file
      writeFileSync(filePath, 'export const hello = "overwritten";');

      hooks.postToolUse('Write', {
        file_path: filePath,
        content: 'export const hello = "overwritten";',
      }, 'Write completed', 'tu-write-2');

      const toolCalls = toolCallTracker.getToolCalls(sessionId);
      const mutations = toolCallTracker.getMutationsForToolCall(toolCalls[0].id);
      expect(mutations).toHaveLength(1);
      expect(mutations[0].mutationType).toBe('write');
      expect(mutations[0].beforeHash).not.toBeNull();
    });
  });

  describe('postToolUse for Read', () => {
    it('should record a file read', () => {
      const hooks = makeHooks();
      const filePath = join(repoPath, 'src', 'hello.ts');

      hooks.preToolUse('Read', { file_path: filePath }, 'tu-read-1');
      hooks.postToolUse('Read', { file_path: filePath }, 'export const hello = "world";', 'tu-read-1');

      const toolCalls = toolCallTracker.getToolCalls(sessionId);
      expect(toolCalls).toHaveLength(1);
      expect(toolCalls[0].toolName).toBe('Read');
      expect(toolCalls[0].isMutation).toBe(false);

      const reads = toolCallTracker.getReadsForToolCall(toolCalls[0].id);
      expect(reads).toHaveLength(1);
      expect(reads[0].readType).toBe('file');
      expect(reads[0].filePath).toBe('src/hello.ts');
      expect(reads[0].contentHash).toBeDefined();
      expect(reads[0].sourceBlobHash).toBeDefined();
    });
  });

  describe('postToolUse for Grep', () => {
    it('should record a grep read', () => {
      const hooks = makeHooks();

      hooks.preToolUse('Grep', { pattern: 'hello' }, 'tu-grep-1');
      hooks.postToolUse('Grep', { pattern: 'hello' }, 'src/hello.ts:1:export const hello', 'tu-grep-1');

      const toolCalls = toolCallTracker.getToolCalls(sessionId);
      expect(toolCalls).toHaveLength(1);
      expect(toolCalls[0].toolName).toBe('Grep');

      const reads = toolCallTracker.getReadsForToolCall(toolCalls[0].id);
      expect(reads).toHaveLength(1);
      expect(reads[0].readType).toBe('grep_match');
      expect(reads[0].contentHash).toBeDefined();
    });
  });

  describe('postToolUse for Glob', () => {
    it('should record a glob read', () => {
      const hooks = makeHooks();

      hooks.preToolUse('Glob', { pattern: '**/*.ts' }, 'tu-glob-1');
      hooks.postToolUse('Glob', { pattern: '**/*.ts' }, ['src/hello.ts'], 'tu-glob-1');

      const toolCalls = toolCallTracker.getToolCalls(sessionId);
      expect(toolCalls).toHaveLength(1);
      expect(toolCalls[0].toolName).toBe('Glob');

      const reads = toolCallTracker.getReadsForToolCall(toolCalls[0].id);
      expect(reads).toHaveLength(1);
      expect(reads[0].readType).toBe('glob_result');
      expect(reads[0].contentHash).toBeDefined();
    });
  });

  describe('userPromptSubmit and turn linkage', () => {
    it('should create a user turn when userPromptSubmit is called', () => {
      const hooks = makeHooks();

      hooks.userPromptSubmit('please refactor the auth module');

      const turns = sessionTracker.getTurns(sessionId);
      expect(turns).toHaveLength(1);
      expect(turns[0].role).toBe('user');
      expect(turns[0].content).toBe('please refactor the auth module');
      expect(turns[0].turnIndex).toBe(0);
    });

    it('should link subsequent tool calls to the most recent user turn', () => {
      const hooks = makeHooks();

      hooks.userPromptSubmit('read the hello file');

      hooks.preToolUse('Read', { file_path: join(repoPath, 'src', 'hello.ts') }, 'tu-r1');
      hooks.postToolUse('Read', { file_path: join(repoPath, 'src', 'hello.ts') }, 'export const hello = "world";', 'tu-r1');

      const turns = sessionTracker.getTurns(sessionId);
      expect(turns).toHaveLength(1);
      const userTurn = turns[0];

      const toolCalls = toolCallTracker.getToolCalls(sessionId);
      expect(toolCalls).toHaveLength(1);
      expect(toolCalls[0].turnId).toBe(userTurn.id);
    });

    it('should re-link tool calls when a new user prompt arrives', () => {
      const hooks = makeHooks();

      hooks.userPromptSubmit('first prompt');
      hooks.preToolUse('Grep', { pattern: 'a' }, 'tu-1');
      hooks.postToolUse('Grep', { pattern: 'a' }, 'result-a', 'tu-1');

      hooks.userPromptSubmit('second prompt');
      hooks.preToolUse('Grep', { pattern: 'b' }, 'tu-2');
      hooks.postToolUse('Grep', { pattern: 'b' }, 'result-b', 'tu-2');

      const turns = sessionTracker.getTurns(sessionId);
      expect(turns).toHaveLength(2);
      expect(turns[0].content).toBe('first prompt');
      expect(turns[1].content).toBe('second prompt');

      const toolCalls = toolCallTracker.getToolCalls(sessionId);
      expect(toolCalls).toHaveLength(2);
      expect(toolCalls[0].turnId).toBe(turns[0].id);
      expect(toolCalls[1].turnId).toBe(turns[1].id);
    });

    it('should leave turn_id null when no userPromptSubmit was called', () => {
      const hooks = makeHooks();

      // No userPromptSubmit — tool fires anyway (e.g. agent acted before any prompt was captured)
      hooks.preToolUse('Grep', { pattern: 'x' }, 'tu-x');
      hooks.postToolUse('Grep', { pattern: 'x' }, 'result', 'tu-x');

      const toolCalls = toolCallTracker.getToolCalls(sessionId);
      expect(toolCalls).toHaveLength(1);
      expect(toolCalls[0].turnId).toBeNull();
    });
  });

  describe('session auto-creation', () => {
    it('should auto-create session on first postToolUse', () => {
      const hooks = makeHooks();

      // Before any tool use, session should not exist
      expect(sessionTracker.getSession(sessionId)).toBeNull();

      hooks.preToolUse('Grep', { pattern: 'test' }, 'tu-auto-1');
      hooks.postToolUse('Grep', { pattern: 'test' }, 'no results', 'tu-auto-1');

      // Now session should exist
      const session = sessionTracker.getSession(sessionId);
      expect(session).not.toBeNull();
      expect(session!.id).toBe(sessionId);
      expect(session!.source).toBe('claude_code');
      expect(session!.projectPath).toBe(repoPath);
      expect(session!.gitBranch).toBe('main');
    });

    it('should reuse session across multiple postToolUse calls', () => {
      const hooks = makeHooks();

      hooks.preToolUse('Grep', { pattern: 'a' }, 'tu-reuse-1');
      hooks.postToolUse('Grep', { pattern: 'a' }, 'result1', 'tu-reuse-1');

      hooks.preToolUse('Grep', { pattern: 'b' }, 'tu-reuse-2');
      hooks.postToolUse('Grep', { pattern: 'b' }, 'result2', 'tu-reuse-2');

      // Should still be one session
      const sessions = sessionTracker.getSessions({ source: 'claude_code' });
      expect(sessions).toHaveLength(1);

      // Should have two tool calls in that session
      const toolCalls = toolCallTracker.getToolCalls(sessionId);
      expect(toolCalls).toHaveLength(2);
    });

    it('should reuse an existing session and last user turn after hooks are recreated', () => {
      const hooks1 = makeHooks();
      hooks1.userPromptSubmit('persist this prompt across daemon restarts');

      const existingTurn = sessionTracker.getTurns(sessionId)[0];
      expect(existingTurn.turnIndex).toBe(0);

      const hooks2 = makeHooks();
      hooks2.preToolUse('Grep', { pattern: 'hello' }, 'tu-recreated-1');
      hooks2.postToolUse('Grep', { pattern: 'hello' }, 'src/hello.ts:1:hello', 'tu-recreated-1');

      const sessions = sessionTracker.getSessions({ source: 'claude_code' });
      expect(sessions).toHaveLength(1);

      const toolCalls = toolCallTracker.getToolCalls(sessionId);
      expect(toolCalls).toHaveLength(1);
      expect(toolCalls[0].turnId).toBe(existingTurn.id);
    });

    it('should continue turn numbering when hooks are recreated', () => {
      const hooks1 = makeHooks();
      hooks1.userPromptSubmit('first prompt before restart');

      const hooks2 = makeHooks();
      hooks2.userPromptSubmit('second prompt after restart');

      const sessions = sessionTracker.getSessions({ source: 'claude_code' });
      expect(sessions).toHaveLength(1);

      const turns = sessionTracker.getTurns(sessionId);
      expect(turns).toHaveLength(2);
      expect(turns[0].turnIndex).toBe(0);
      expect(turns[1].turnIndex).toBe(1);
      expect(turns[1].content).toBe('second prompt after restart');
    });
  });
});
