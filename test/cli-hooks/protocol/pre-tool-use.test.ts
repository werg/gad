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

describe('PreToolUse hook behavior', () => {
  let tmpDir: string;
  let repoPath: string;
  let db: Database;
  let blobs: BlobStore;
  let fileTracker: FileTracker;
  let sessionTracker: SessionTracker;
  let toolCallTracker: ToolCallTracker;
  let planTracker: PlanTracker;
  const sessionId = 'pre-tool-session';

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'gad-pre-tool-test-'));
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

    writeFileSync(join(repoPath, 'src', 'app.ts'), 'export const app = "v1";');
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

  it('should capture before hash for Edit and verify mutation after postToolUse', () => {
    const hooks = makeHooks();
    const filePath = join(repoPath, 'src', 'app.ts');

    hooks.preToolUse('Edit', { file_path: filePath, old_string: '"v1"', new_string: '"v2"' }, 'tool-1');

    // Simulate the edit
    writeFileSync(filePath, 'export const app = "v2";');

    hooks.postToolUse('Edit', { file_path: filePath, old_string: '"v1"', new_string: '"v2"' }, 'Edit completed', 'tool-1');

    // Verify mutation was recorded with correct before/after hashes
    const toolCalls = toolCallTracker.getToolCalls(sessionId);
    expect(toolCalls).toHaveLength(1);

    const mutations = toolCallTracker.getMutationsForToolCall(toolCalls[0].id);
    expect(mutations).toHaveLength(1);
    expect(mutations[0].beforeHash).not.toBeNull();
    expect(mutations[0].afterHash).not.toBeNull();
    expect(mutations[0].beforeHash).not.toBe(mutations[0].afterHash);
    expect(mutations[0].mutationType).toBe('edit');
    expect(mutations[0].oldString).toBe('"v1"');
    expect(mutations[0].newString).toBe('"v2"');
  });

  it('should be a no-op pre for Read, with read recorded in post', () => {
    const hooks = makeHooks();
    const filePath = join(repoPath, 'src', 'app.ts');

    // preToolUse for Read should not throw and should not record anything
    hooks.preToolUse('Read', { file_path: filePath }, 'tool-2');

    // No session or tool calls yet (session is created in postToolUse)
    expect(sessionTracker.getSession(sessionId)).toBeNull();

    // Now post
    hooks.postToolUse('Read', { file_path: filePath }, 'export const app = "v1";', 'tool-2');

    // Read should be recorded
    const toolCalls = toolCallTracker.getToolCalls(sessionId);
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0].toolName).toBe('Read');
    expect(toolCalls[0].isMutation).toBe(false);

    const reads = toolCallTracker.getReadsForToolCall(toolCalls[0].id);
    expect(reads).toHaveLength(1);
    expect(reads[0].readType).toBe('file');
    expect(reads[0].filePath).toBe('src/app.ts');
  });

  it('should not crash with unknown tool_name', () => {
    const hooks = makeHooks();

    // Unknown tool should not throw
    expect(() => {
      hooks.preToolUse('UnknownTool', { some_param: 'value' }, 'tool-3');
    }).not.toThrow();

    expect(() => {
      hooks.postToolUse('UnknownTool', { some_param: 'value' }, 'some response', 'tool-3');
    }).not.toThrow();

    // Tool call should still be recorded (just no mutation or read)
    const toolCalls = toolCallTracker.getToolCalls(sessionId);
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0].toolName).toBe('UnknownTool');
    expect(toolCalls[0].isMutation).toBe(false);
    expect(toolCalls[0].completedAt).not.toBeNull();
  });

  it('should capture null beforeHash for Write of new file', () => {
    const hooks = makeHooks();
    const filePath = join(repoPath, 'src', 'new-file.ts');

    hooks.preToolUse('Write', { file_path: filePath }, 'tool-4');

    // File does not exist yet, so beforeHash should be null
    writeFileSync(filePath, 'export const x = 1;');

    hooks.postToolUse('Write', { file_path: filePath, content: 'export const x = 1;' }, 'Write done', 'tool-4');

    const toolCalls = toolCallTracker.getToolCalls(sessionId);
    const mutations = toolCallTracker.getMutationsForToolCall(toolCalls[0].id);
    expect(mutations).toHaveLength(1);
    expect(mutations[0].beforeHash).toBeNull();
    expect(mutations[0].afterHash).not.toBeNull();
    expect(mutations[0].mutationType).toBe('create');
  });

  it('should handle multiple sequential pre/post cycles correctly', () => {
    const hooks = makeHooks();
    const filePath = join(repoPath, 'src', 'app.ts');

    // First edit
    hooks.preToolUse('Edit', { file_path: filePath, old_string: '"v1"', new_string: '"v2"' }, 'tool-5a');
    writeFileSync(filePath, 'export const app = "v2";');
    hooks.postToolUse('Edit', { file_path: filePath, old_string: '"v1"', new_string: '"v2"' }, 'done', 'tool-5a');

    // Second edit on same file
    hooks.preToolUse('Edit', { file_path: filePath, old_string: '"v2"', new_string: '"v3"' }, 'tool-5b');
    writeFileSync(filePath, 'export const app = "v3";');
    hooks.postToolUse('Edit', { file_path: filePath, old_string: '"v2"', new_string: '"v3"' }, 'done', 'tool-5b');

    const toolCalls = toolCallTracker.getToolCalls(sessionId);
    expect(toolCalls).toHaveLength(2);

    // First mutation
    const mut1 = toolCallTracker.getMutationsForToolCall(toolCalls[0].id);
    expect(mut1).toHaveLength(1);

    // Second mutation
    const mut2 = toolCallTracker.getMutationsForToolCall(toolCalls[1].id);
    expect(mut2).toHaveLength(1);

    // Second edit's beforeHash should equal first edit's afterHash
    expect(mut2[0].beforeHash).toBe(mut1[0].afterHash);
    expect(mut2[0].afterHash).not.toBe(mut2[0].beforeHash);
  });
});
