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
import { createAgentHooks } from '../../../src/hooks/agents-sdk.js';
import type { AgentHooks, SDKMessage } from '../../../src/hooks/agents-sdk.js';

describe('AgentHooks (Agents SDK Integration)', () => {
  let tmpDir: string;
  let repoPath: string;
  let db: Database;
  let blobs: BlobStore;
  let fileTracker: FileTracker;
  let sessionTracker: SessionTracker;
  let toolCallTracker: ToolCallTracker;
  let hooks: AgentHooks;

  const testFilePath = 'src/test-file.ts';
  const testFileContent = 'const x = 1;\n';

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'gad-agents-sdk-test-'));
    repoPath = join(tmpDir, 'repo');
    mkdirSync(join(repoPath, 'src'), { recursive: true });

    // Write a test file into the fake repo
    writeFileSync(join(repoPath, testFilePath), testFileContent);

    // Set up database and migrations
    db = new Database(join(tmpDir, 'test.db'));
    const runner = new MigrationRunner(db);
    runner.addMigration(migration001Initial);
    runner.runAll();

    // Set up components
    blobs = new BlobStore(join(tmpDir, 'blobs'));
    fileTracker = new FileTracker(db, blobs, repoPath);
    sessionTracker = new SessionTracker(db);
    toolCallTracker = new ToolCallTracker(db, blobs);

    // Snapshot the initial test file so it's tracked
    fileTracker.snapshotFile(testFilePath, { gitBranch: 'main' });

    // Create hooks
    hooks = createAgentHooks({
      fileTracker,
      sessionTracker,
      toolCallTracker,
      blobs,
      repoPath,
      gitBranch: 'main',
    });
  });

  afterEach(() => {
    try {
      db.close();
    } catch {
      // already closed
    }
    rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('recordMessage', () => {
    it('should create a session on system init message', () => {
      const msg: SDKMessage = {
        type: 'system',
        subtype: 'init',
        session_id: 'test-session-123',
      };
      hooks.recordMessage(msg);

      const sid = hooks.getSessionId();
      expect(sid).toBe('test-session-123');

      const session = sessionTracker.getSession(sid!);
      expect(session).not.toBeNull();
      expect(session!.source).toBe('agents_sdk');
      expect(session!.projectPath).toBe(repoPath);
    });

    it('should record assistant message as turn with role assistant', () => {
      // Init session first
      hooks.recordMessage({ type: 'system', subtype: 'init' });

      const msg: SDKMessage = {
        type: 'assistant',
        message: {
          role: 'assistant',
          content: 'Hello, I can help with that.',
          usage: { output_tokens: 42 },
        },
      };
      hooks.recordMessage(msg);

      const sid = hooks.getSessionId()!;
      const turns = sessionTracker.getTurns(sid);
      expect(turns).toHaveLength(1);
      expect(turns[0].role).toBe('assistant');
      expect(turns[0].content).toBe('Hello, I can help with that.');
      expect(turns[0].contentFormat).toBe('text');
      expect(turns[0].tokenCount).toBe(42);
    });

    it('should record user message as turn with role user', () => {
      hooks.recordMessage({ type: 'system', subtype: 'init' });

      const msg: SDKMessage = {
        type: 'user',
        message: {
          role: 'user',
          content: 'Please fix the bug.',
        },
      };
      hooks.recordMessage(msg);

      const sid = hooks.getSessionId()!;
      const turns = sessionTracker.getTurns(sid);
      expect(turns).toHaveLength(1);
      expect(turns[0].role).toBe('user');
      expect(turns[0].content).toBe('Please fix the bug.');
      expect(turns[0].contentFormat).toBe('text');
    });

    it('should record user message with all tool_result blocks as role tool_result', () => {
      hooks.recordMessage({ type: 'system', subtype: 'init' });

      const msg: SDKMessage = {
        type: 'user',
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'tu1', content: 'result1' },
            { type: 'tool_result', tool_use_id: 'tu2', content: 'result2' },
          ],
        },
      };
      hooks.recordMessage(msg);

      const sid = hooks.getSessionId()!;
      const turns = sessionTracker.getTurns(sid);
      expect(turns).toHaveLength(1);
      expect(turns[0].role).toBe('tool_result');
      expect(turns[0].contentFormat).toBe('json');
    });

    it('should end session on result message', () => {
      hooks.recordMessage({ type: 'system', subtype: 'init' });

      const msg: SDKMessage = { type: 'result' };
      hooks.recordMessage(msg);

      const sid = hooks.getSessionId()!;
      const session = sessionTracker.getSession(sid);
      expect(session).not.toBeNull();
      expect(session!.endedAt).not.toBeNull();
    });
  });

  describe('turn linkage on tool calls', () => {
    it('should link tool calls to the most recent recorded turn', () => {
      hooks.recordMessage({ type: 'system', subtype: 'init', session_id: 'turn-link-1' });

      // User asks something
      hooks.recordMessage({
        type: 'user',
        message: { role: 'user', content: 'please grep for foo' },
      });

      // Assistant emits a tool_use (this is the turn that "produces" the tool call)
      hooks.recordMessage({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Searching...' },
            { type: 'tool_use', id: 'tu-grep', name: 'Grep', input: { pattern: 'foo' } },
          ],
        },
      });

      // Then PreToolUse / PostToolUse fire as the tool actually runs
      hooks.sdkHooks.PreToolUse[0].callback(
        { hook_event_name: 'PreToolUse', tool_name: 'Grep', tool_input: { pattern: 'foo' } },
        'tu-grep',
      );
      hooks.sdkHooks.PostToolUse[0].callback(
        {
          hook_event_name: 'PostToolUse',
          tool_name: 'Grep',
          tool_input: { pattern: 'foo' },
          tool_response: 'src/a.ts: foo',
        },
        'tu-grep',
      );

      const sid = hooks.getSessionId()!;
      const turns = sessionTracker.getTurns(sid);
      const assistantTurn = turns.find((t) => t.role === 'assistant')!;
      expect(assistantTurn).toBeDefined();

      const toolCalls = toolCallTracker.getToolCalls(sid);
      expect(toolCalls).toHaveLength(1);
      expect(toolCalls[0].turnId).toBe(assistantTurn.id);
    });

    it('should re-link tool calls when a new assistant turn arrives', () => {
      hooks.recordMessage({ type: 'system', subtype: 'init', session_id: 'turn-link-2' });

      hooks.recordMessage({
        type: 'user',
        message: { role: 'user', content: 'first request' },
      });
      hooks.recordMessage({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'tu-1', name: 'Grep', input: { pattern: 'a' } }],
        },
      });
      hooks.sdkHooks.PreToolUse[0].callback(
        { hook_event_name: 'PreToolUse', tool_name: 'Grep', tool_input: { pattern: 'a' } },
        'tu-1',
      );
      hooks.sdkHooks.PostToolUse[0].callback(
        { hook_event_name: 'PostToolUse', tool_name: 'Grep', tool_input: { pattern: 'a' }, tool_response: 'r1' },
        'tu-1',
      );

      // Tool result comes back, then a new assistant turn with a new tool call
      hooks.recordMessage({
        type: 'user',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: 'r1' }],
        },
      });
      hooks.recordMessage({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'tu-2', name: 'Grep', input: { pattern: 'b' } }],
        },
      });
      hooks.sdkHooks.PreToolUse[0].callback(
        { hook_event_name: 'PreToolUse', tool_name: 'Grep', tool_input: { pattern: 'b' } },
        'tu-2',
      );
      hooks.sdkHooks.PostToolUse[0].callback(
        { hook_event_name: 'PostToolUse', tool_name: 'Grep', tool_input: { pattern: 'b' }, tool_response: 'r2' },
        'tu-2',
      );

      const sid = hooks.getSessionId()!;
      const turns = sessionTracker.getTurns(sid);
      const assistantTurns = turns.filter((t) => t.role === 'assistant');
      expect(assistantTurns).toHaveLength(2);

      const toolCalls = toolCallTracker.getToolCalls(sid);
      expect(toolCalls).toHaveLength(2);
      // Each tool call should be linked to its emitting assistant turn
      expect(toolCalls[0].turnId).toBe(assistantTurns[0].id);
      expect(toolCalls[1].turnId).toBe(assistantTurns[1].id);
    });
  });

  describe('sdkHooks.PreToolUse', () => {
    it('should snapshot before hash for Edit tool', () => {
      const fullPath = join(repoPath, testFilePath);
      const event = {
        hook_event_name: 'PreToolUse',
        tool_name: 'Edit',
        tool_input: {
          file_path: fullPath,
          old_string: 'const x = 1;',
          new_string: 'const x = 2;',
        },
      };

      const result = hooks.sdkHooks.PreToolUse[0].callback(event, 'tu-edit-1');
      expect(result).toEqual({});

      // The pre-state is stored internally; we verify it indirectly
      // through PostToolUse behavior (tested below)
    });
  });

  describe('sdkHooks.PostToolUse', () => {
    it('should record Edit mutation with old_string/new_string', () => {
      const fullPath = join(repoPath, testFilePath);

      // Pre hook captures before state
      hooks.sdkHooks.PreToolUse[0].callback(
        {
          hook_event_name: 'PreToolUse',
          tool_name: 'Edit',
          tool_input: {
            file_path: fullPath,
            old_string: 'const x = 1;',
            new_string: 'const x = 2;',
          },
        },
        'tu-edit-1',
      );

      // Simulate the edit happening on disk
      writeFileSync(fullPath, 'const x = 2;\n');

      // Post hook records the mutation
      hooks.sdkHooks.PostToolUse[0].callback(
        {
          hook_event_name: 'PostToolUse',
          tool_name: 'Edit',
          tool_input: {
            file_path: fullPath,
            old_string: 'const x = 1;',
            new_string: 'const x = 2;',
          },
          tool_response: 'Edit applied successfully',
        },
        'tu-edit-1',
      );

      const sid = hooks.getSessionId()!;
      const toolCalls = toolCallTracker.getToolCalls(sid);
      expect(toolCalls).toHaveLength(1);
      expect(toolCalls[0].toolName).toBe('Edit');
      expect(toolCalls[0].isMutation).toBe(true);

      const mutations = toolCallTracker.getMutationsForToolCall(toolCalls[0].id);
      expect(mutations).toHaveLength(1);
      expect(mutations[0].filePath).toBe(testFilePath);
      expect(mutations[0].mutationType).toBe('edit');
      expect(mutations[0].oldString).toBe('const x = 1;');
      expect(mutations[0].newString).toBe('const x = 2;');
      expect(mutations[0].beforeHash).not.toBeNull();
      expect(mutations[0].afterHash).not.toBeNull();
      expect(mutations[0].beforeHash).not.toBe(mutations[0].afterHash);
    });

    it('should record Write (new file) as create mutation with null beforeHash', () => {
      const newFilePath = join(repoPath, 'src/brand-new.ts');

      // Pre hook - file doesn't exist yet
      hooks.sdkHooks.PreToolUse[0].callback(
        {
          hook_event_name: 'PreToolUse',
          tool_name: 'Write',
          tool_input: { file_path: newFilePath, content: 'export const y = 42;\n' },
        },
        'tu-write-1',
      );

      // Simulate the write
      writeFileSync(newFilePath, 'export const y = 42;\n');

      // Post hook
      hooks.sdkHooks.PostToolUse[0].callback(
        {
          hook_event_name: 'PostToolUse',
          tool_name: 'Write',
          tool_input: { file_path: newFilePath, content: 'export const y = 42;\n' },
          tool_response: 'File written successfully',
        },
        'tu-write-1',
      );

      const sid = hooks.getSessionId()!;
      const toolCalls = toolCallTracker.getToolCalls(sid);
      expect(toolCalls).toHaveLength(1);
      expect(toolCalls[0].toolName).toBe('Write');

      const mutations = toolCallTracker.getMutationsForToolCall(toolCalls[0].id);
      expect(mutations).toHaveLength(1);
      expect(mutations[0].filePath).toBe('src/brand-new.ts');
      expect(mutations[0].beforeHash).toBeNull();
      expect(mutations[0].afterHash).not.toBeNull();
      expect(mutations[0].mutationType).toBe('create');
    });

    it('should record Read as file read', () => {
      const fullPath = join(repoPath, testFilePath);

      // Pre hook for Read (no special behavior)
      hooks.sdkHooks.PreToolUse[0].callback(
        {
          hook_event_name: 'PreToolUse',
          tool_name: 'Read',
          tool_input: { file_path: fullPath },
        },
        'tu-read-1',
      );

      // Post hook records the read
      hooks.sdkHooks.PostToolUse[0].callback(
        {
          hook_event_name: 'PostToolUse',
          tool_name: 'Read',
          tool_input: { file_path: fullPath },
          tool_response: '1\tconst x = 1;\n',
        },
        'tu-read-1',
      );

      const sid = hooks.getSessionId()!;
      const toolCalls = toolCallTracker.getToolCalls(sid);
      expect(toolCalls).toHaveLength(1);
      expect(toolCalls[0].toolName).toBe('Read');
      expect(toolCalls[0].isMutation).toBe(false);

      const reads = toolCallTracker.getReadsForToolCall(toolCalls[0].id);
      expect(reads).toHaveLength(1);
      expect(reads[0].readType).toBe('file');
      expect(reads[0].filePath).toBe(testFilePath);
      expect(reads[0].contentHash).toBeDefined();
      expect(reads[0].sourceBlobHash).toBeDefined();
    });

    it('should record Grep as grep_match read', () => {
      hooks.sdkHooks.PreToolUse[0].callback(
        {
          hook_event_name: 'PreToolUse',
          tool_name: 'Grep',
          tool_input: { pattern: 'const x', path: repoPath },
        },
        'tu-grep-1',
      );

      hooks.sdkHooks.PostToolUse[0].callback(
        {
          hook_event_name: 'PostToolUse',
          tool_name: 'Grep',
          tool_input: { pattern: 'const x', path: repoPath },
          tool_response: 'src/test-file.ts:1:const x = 1;',
        },
        'tu-grep-1',
      );

      const sid = hooks.getSessionId()!;
      const toolCalls = toolCallTracker.getToolCalls(sid);
      expect(toolCalls).toHaveLength(1);
      expect(toolCalls[0].toolName).toBe('Grep');

      const reads = toolCallTracker.getReadsForToolCall(toolCalls[0].id);
      expect(reads).toHaveLength(1);
      expect(reads[0].readType).toBe('grep_match');
      expect(reads[0].contentHash).toBeDefined();
      const meta = JSON.parse(reads[0].metadata!);
      expect(meta.pattern).toBe('const x');
    });

    it('should record Glob as glob_result read', () => {
      hooks.sdkHooks.PreToolUse[0].callback(
        {
          hook_event_name: 'PreToolUse',
          tool_name: 'Glob',
          tool_input: { pattern: '**/*.ts' },
        },
        'tu-glob-1',
      );

      hooks.sdkHooks.PostToolUse[0].callback(
        {
          hook_event_name: 'PostToolUse',
          tool_name: 'Glob',
          tool_input: { pattern: '**/*.ts' },
          tool_response: ['src/test-file.ts'],
        },
        'tu-glob-1',
      );

      const sid = hooks.getSessionId()!;
      const toolCalls = toolCallTracker.getToolCalls(sid);
      expect(toolCalls).toHaveLength(1);
      expect(toolCalls[0].toolName).toBe('Glob');

      const reads = toolCallTracker.getReadsForToolCall(toolCalls[0].id);
      expect(reads).toHaveLength(1);
      expect(reads[0].readType).toBe('glob_result');
      expect(reads[0].contentHash).toBeDefined();
      const meta = JSON.parse(reads[0].metadata!);
      expect(meta.pattern).toBe('**/*.ts');
    });

    it('should not crash when pre-state is missing', () => {
      // Call PostToolUse without a prior PreToolUse call for the same toolUseId
      expect(() => {
        hooks.sdkHooks.PostToolUse[0].callback(
          {
            hook_event_name: 'PostToolUse',
            tool_name: 'Edit',
            tool_input: {
              file_path: join(repoPath, testFilePath),
              old_string: 'const x = 1;',
              new_string: 'const x = 99;',
            },
            tool_response: 'Edit applied',
          },
          'tu-no-pre-state',
        );
      }).not.toThrow();

      // Should still have created the tool call record
      const sid = hooks.getSessionId()!;
      const toolCalls = toolCallTracker.getToolCalls(sid);
      expect(toolCalls).toHaveLength(1);
      expect(toolCalls[0].toolName).toBe('Edit');
    });
  });

  describe('close', () => {
    it('should end an open session', () => {
      hooks.recordMessage({ type: 'system', subtype: 'init' });
      const sid = hooks.getSessionId()!;

      // Session should be open
      let session = sessionTracker.getSession(sid);
      expect(session!.endedAt).toBeNull();

      hooks.close();

      // Session should now be ended
      session = sessionTracker.getSession(sid);
      expect(session!.endedAt).not.toBeNull();
    });

    it('should not crash when no session exists', () => {
      expect(() => hooks.close()).not.toThrow();
    });

    it('should not crash when session is already ended', () => {
      hooks.recordMessage({ type: 'system', subtype: 'init' });
      hooks.recordMessage({ type: 'result' }); // ends session
      expect(() => hooks.close()).not.toThrow();
    });

    it('should end all sessions in the stack', () => {
      hooks.recordMessage({ type: 'system', subtype: 'init', session_id: 'close-root' });

      // Push a child via Agent PreToolUse
      hooks.sdkHooks.PreToolUse[0].callback(
        {
          hook_event_name: 'PreToolUse',
          tool_name: 'Agent',
          tool_input: { prompt: 'child task' },
        },
        'tu-close-agent',
      );

      const stack = hooks.getSessionStack();
      expect(stack).toHaveLength(2);
      const childId = stack[1];

      // Close should end both
      hooks.close();

      expect(hooks.getSessionStack()).toEqual([]);
      expect(sessionTracker.getSession('close-root')!.endedAt).not.toBeNull();
      expect(sessionTracker.getSession(childId)!.endedAt).not.toBeNull();
    });
  });

  describe('subagent session stack', () => {
    it('should create child session with parent_session_id on Agent PreToolUse', () => {
      // Init the parent session
      hooks.recordMessage({ type: 'system', subtype: 'init', session_id: 'parent-1' });
      expect(hooks.getSessionId()).toBe('parent-1');
      expect(hooks.getSessionStack()).toEqual(['parent-1']);

      // Simulate Agent tool PreToolUse (subagent starts)
      hooks.sdkHooks.PreToolUse[0].callback(
        {
          hook_event_name: 'PreToolUse',
          tool_name: 'Agent',
          tool_input: { prompt: 'do something' },
        },
        'tu-agent-1',
      );

      // Stack should now have parent + child
      const stack = hooks.getSessionStack();
      expect(stack).toHaveLength(2);
      expect(stack[0]).toBe('parent-1');

      // The child session should exist in DB with parent_session_id
      const childId = stack[1];
      const childSession = sessionTracker.getSession(childId);
      expect(childSession).not.toBeNull();
      expect(childSession!.parentSessionId).toBe('parent-1');
      expect(childSession!.source).toBe('agents_sdk');
    });

    it('should pop and end child session on Agent PostToolUse', () => {
      hooks.recordMessage({ type: 'system', subtype: 'init', session_id: 'parent-2' });

      // PreToolUse pushes child
      hooks.sdkHooks.PreToolUse[0].callback(
        {
          hook_event_name: 'PreToolUse',
          tool_name: 'Agent',
          tool_input: { prompt: 'do something' },
        },
        'tu-agent-2',
      );

      const childId = hooks.getSessionStack()[1];
      expect(childId).toBeDefined();

      // PostToolUse pops child
      hooks.sdkHooks.PostToolUse[0].callback(
        {
          hook_event_name: 'PostToolUse',
          tool_name: 'Agent',
          tool_input: { prompt: 'do something' },
          tool_response: 'Agent completed successfully',
        },
        'tu-agent-2',
      );

      // Stack should be back to parent only
      expect(hooks.getSessionStack()).toEqual(['parent-2']);
      expect(hooks.getSessionId()).toBe('parent-2');

      // Child session should be ended
      const childSession = sessionTracker.getSession(childId);
      expect(childSession!.endedAt).not.toBeNull();
    });

    it('should handle nested subagents (two levels deep)', () => {
      hooks.recordMessage({ type: 'system', subtype: 'init', session_id: 'root' });

      // First Agent PreToolUse
      hooks.sdkHooks.PreToolUse[0].callback(
        {
          hook_event_name: 'PreToolUse',
          tool_name: 'Agent',
          tool_input: { prompt: 'level 1' },
        },
        'tu-agent-L1',
      );

      expect(hooks.getSessionStack()).toHaveLength(2);
      const level1Id = hooks.getSessionStack()[1];

      // Second Agent PreToolUse (nested inside the first)
      hooks.sdkHooks.PreToolUse[0].callback(
        {
          hook_event_name: 'PreToolUse',
          tool_name: 'Agent',
          tool_input: { prompt: 'level 2' },
        },
        'tu-agent-L2',
      );

      expect(hooks.getSessionStack()).toHaveLength(3);
      const level2Id = hooks.getSessionStack()[2];

      // Verify parent chain
      const level2Session = sessionTracker.getSession(level2Id);
      expect(level2Session!.parentSessionId).toBe(level1Id);
      const level1Session = sessionTracker.getSession(level1Id);
      expect(level1Session!.parentSessionId).toBe('root');

      // Pop level 2
      hooks.sdkHooks.PostToolUse[0].callback(
        {
          hook_event_name: 'PostToolUse',
          tool_name: 'Agent',
          tool_input: { prompt: 'level 2' },
          tool_response: 'done L2',
        },
        'tu-agent-L2',
      );

      expect(hooks.getSessionStack()).toHaveLength(2);
      expect(hooks.getSessionId()).toBe(level1Id);
      expect(sessionTracker.getSession(level2Id)!.endedAt).not.toBeNull();

      // Pop level 1
      hooks.sdkHooks.PostToolUse[0].callback(
        {
          hook_event_name: 'PostToolUse',
          tool_name: 'Agent',
          tool_input: { prompt: 'level 1' },
          tool_response: 'done L1',
        },
        'tu-agent-L1',
      );

      expect(hooks.getSessionStack()).toHaveLength(1);
      expect(hooks.getSessionId()).toBe('root');
      expect(sessionTracker.getSession(level1Id)!.endedAt).not.toBeNull();
    });
  });

  describe('session resume', () => {
    it('should reopen a previously ended session', () => {
      // Create first hooks instance, init and close
      hooks.recordMessage({ type: 'system', subtype: 'init', session_id: 'resume-session' });
      hooks.recordMessage({ type: 'result' });

      const session = sessionTracker.getSession('resume-session');
      expect(session!.endedAt).not.toBeNull();

      // Create new hooks instance with the same session ID
      const hooks2 = createAgentHooks({
        fileTracker,
        sessionTracker,
        toolCallTracker,
        blobs,
        repoPath,
        gitBranch: 'main',
      });

      // Init with the same session ID should resume
      hooks2.recordMessage({ type: 'system', subtype: 'init', session_id: 'resume-session' });
      expect(hooks2.getSessionId()).toBe('resume-session');

      // Session should now be open again (ended_at cleared)
      const resumed = sessionTracker.getSession('resume-session');
      expect(resumed!.endedAt).toBeNull();
    });

    it('should reuse an already-open session without error', () => {
      // Create a session that is still open
      sessionTracker.createSession({ id: 'open-session', source: 'test' });

      const hooks2 = createAgentHooks({
        fileTracker,
        sessionTracker,
        toolCallTracker,
        blobs,
        repoPath,
        gitBranch: 'main',
      });

      hooks2.recordMessage({ type: 'system', subtype: 'init', session_id: 'open-session' });
      expect(hooks2.getSessionId()).toBe('open-session');

      const session = sessionTracker.getSession('open-session');
      expect(session!.endedAt).toBeNull();
    });
  });

  describe('getSessionStack', () => {
    it('should return empty array before init', () => {
      expect(hooks.getSessionStack()).toEqual([]);
    });

    it('should return array with single session after init', () => {
      hooks.recordMessage({ type: 'system', subtype: 'init', session_id: 'stack-test' });
      expect(hooks.getSessionStack()).toEqual(['stack-test']);
    });

    it('should return a copy (not a reference to internal state)', () => {
      hooks.recordMessage({ type: 'system', subtype: 'init' });
      const stack1 = hooks.getSessionStack();
      const stack2 = hooks.getSessionStack();
      expect(stack1).toEqual(stack2);
      expect(stack1).not.toBe(stack2); // different array instances
    });
  });

  describe('getSessionId', () => {
    it('should return undefined before any init', () => {
      expect(hooks.getSessionId()).toBeUndefined();
    });

    it('should return the correct session id after init', () => {
      hooks.recordMessage({
        type: 'system',
        subtype: 'init',
        session_id: 'my-session-42',
      });

      expect(hooks.getSessionId()).toBe('my-session-42');
    });

    it('should return auto-generated session id when no id in init message', () => {
      hooks.recordMessage({ type: 'system', subtype: 'init' });
      const sid = hooks.getSessionId();
      expect(sid).toBeDefined();
      expect(typeof sid).toBe('string');
      expect(sid!.length).toBeGreaterThan(0);
    });
  });
});
