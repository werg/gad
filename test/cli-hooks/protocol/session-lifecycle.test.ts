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

describe('Session lifecycle', () => {
  let tmpDir: string;
  let repoPath: string;
  let db: Database;
  let blobs: BlobStore;
  let fileTracker: FileTracker;
  let sessionTracker: SessionTracker;
  let toolCallTracker: ToolCallTracker;
  let planTracker: PlanTracker;
  const sessionId = 'lifecycle-session';

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'gad-lifecycle-test-'));
    repoPath = join(tmpDir, 'repo');
    mkdirSync(repoPath, { recursive: true });

    db = new Database(join(tmpDir, 'test.db'));
    blobs = new BlobStore(join(tmpDir, 'blobs'));
    const runner = new MigrationRunner(db);
    runner.addMigration(migration001Initial);
    runner.runAll();

    fileTracker = new FileTracker(db, blobs, repoPath);
    sessionTracker = new SessionTracker(db);
    toolCallTracker = new ToolCallTracker(db, blobs);
    planTracker = new PlanTracker(db, blobs);

    writeFileSync(join(repoPath, 'file.txt'), 'hello');
  });

  afterEach(() => {
    try { db.close(); } catch { /* already closed */ }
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

  it('should auto-create session on first hook call', () => {
    const hooks = makeHooks();

    // Session should not exist yet
    expect(sessionTracker.getSession(sessionId)).toBeNull();

    // First postToolUse triggers session creation
    hooks.preToolUse('Grep', { pattern: 'test' }, 'tu-1');
    hooks.postToolUse('Grep', { pattern: 'test' }, 'no results', 'tu-1');

    const session = sessionTracker.getSession(sessionId);
    expect(session).not.toBeNull();
    expect(session!.id).toBe(sessionId);
    expect(session!.source).toBe('claude_code');
    expect(session!.projectPath).toBe(repoPath);
    expect(session!.gitBranch).toBe('main');
    expect(session!.endedAt).toBeNull();
  });

  it('should reuse the same session across subsequent hook calls', () => {
    const hooks = makeHooks();

    // First tool call
    hooks.preToolUse('Grep', { pattern: 'a' }, 'tu-a');
    hooks.postToolUse('Grep', { pattern: 'a' }, 'result-a', 'tu-a');

    // Second tool call
    hooks.preToolUse('Grep', { pattern: 'b' }, 'tu-b');
    hooks.postToolUse('Grep', { pattern: 'b' }, 'result-b', 'tu-b');

    // Third tool call
    hooks.preToolUse('Read', { file_path: join(repoPath, 'file.txt') }, 'tu-c');
    hooks.postToolUse('Read', { file_path: join(repoPath, 'file.txt') }, 'hello', 'tu-c');

    // Only one session should exist
    const sessions = sessionTracker.getSessions({ source: 'claude_code' });
    expect(sessions).toHaveLength(1);
    expect(sessions[0].id).toBe(sessionId);

    // All three tool calls should belong to the same session
    const toolCalls = toolCallTracker.getToolCalls(sessionId);
    expect(toolCalls).toHaveLength(3);
  });

  it('should allow different hook instances to create separate sessions', () => {
    const hooks1 = createClaudeCodeHooks({
      fileTracker,
      sessionTracker,
      toolCallTracker,
      planTracker,
      blobs,
      repoPath,
      sessionId: 'session-alpha',
      gitBranch: 'main',
    });

    const hooks2 = createClaudeCodeHooks({
      fileTracker,
      sessionTracker,
      toolCallTracker,
      planTracker,
      blobs,
      repoPath,
      sessionId: 'session-beta',
      gitBranch: 'main',
    });

    hooks1.preToolUse('Grep', { pattern: 'x' }, 'tu-x');
    hooks1.postToolUse('Grep', { pattern: 'x' }, 'result-x', 'tu-x');

    hooks2.preToolUse('Grep', { pattern: 'y' }, 'tu-y');
    hooks2.postToolUse('Grep', { pattern: 'y' }, 'result-y', 'tu-y');

    const sessions = sessionTracker.getSessions({ source: 'claude_code' });
    expect(sessions).toHaveLength(2);

    const ids = sessions.map(s => s.id).sort();
    expect(ids).toEqual(['session-alpha', 'session-beta']);
  });
});
