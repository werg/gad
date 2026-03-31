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

describe('PostToolUse error handling', () => {
  let tmpDir: string;
  let repoPath: string;
  let db: Database;
  let blobs: BlobStore;
  let fileTracker: FileTracker;
  let sessionTracker: SessionTracker;
  let toolCallTracker: ToolCallTracker;
  let planTracker: PlanTracker;
  const sessionId = 'error-handling-session';

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'gad-error-test-'));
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

    writeFileSync(join(repoPath, 'src', 'index.ts'), 'export const x = 1;');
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

  it('should not crash when Edit tool_input is missing file_path', () => {
    const hooks = makeHooks();

    // PreToolUse with missing file_path
    expect(() => {
      hooks.preToolUse('Edit', {
        old_string: 'foo',
        new_string: 'bar',
      }, 'tu-no-path');
    }).not.toThrow();

    // PostToolUse with missing file_path
    expect(() => {
      hooks.postToolUse('Edit', {
        old_string: 'foo',
        new_string: 'bar',
      }, 'Edit applied', 'tu-no-path');
    }).not.toThrow();

    // Tool call should still be recorded
    const toolCalls = toolCallTracker.getToolCalls(sessionId);
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0].toolName).toBe('Edit');
  });

  it('should handle gracefully when Read targets non-existent file', () => {
    const hooks = makeHooks();
    const fakePath = join(repoPath, 'src', 'does-not-exist.ts');

    expect(() => {
      hooks.preToolUse('Read', { file_path: fakePath }, 'tu-nofile');
    }).not.toThrow();

    expect(() => {
      hooks.postToolUse('Read', { file_path: fakePath }, 'Error: file not found', 'tu-nofile');
    }).not.toThrow();

    const toolCalls = toolCallTracker.getToolCalls(sessionId);
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0].toolName).toBe('Read');
  });

  it('should not crash when PostToolUse has null tool_response', () => {
    const hooks = makeHooks();
    const filePath = join(repoPath, 'src', 'index.ts');

    hooks.preToolUse('Read', { file_path: filePath }, 'tu-null-resp');

    expect(() => {
      hooks.postToolUse('Read', { file_path: filePath }, null, 'tu-null-resp');
    }).not.toThrow();

    const toolCalls = toolCallTracker.getToolCalls(sessionId);
    expect(toolCalls).toHaveLength(1);
  });

  it('should handle Write with missing file_path gracefully', () => {
    const hooks = makeHooks();

    expect(() => {
      hooks.preToolUse('Write', { content: 'some content' }, 'tu-write-nopath');
    }).not.toThrow();

    expect(() => {
      hooks.postToolUse('Write', { content: 'some content' }, 'done', 'tu-write-nopath');
    }).not.toThrow();

    const toolCalls = toolCallTracker.getToolCalls(sessionId);
    expect(toolCalls).toHaveLength(1);
    // No mutations recorded since there was no file_path
    const mutations = toolCallTracker.getMutationsForToolCall(toolCalls[0].id);
    expect(mutations).toHaveLength(0);
  });
});
