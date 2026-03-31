import { describe, it, expect, afterEach } from 'vitest';
import { writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTestGad, type TestGad } from '../helpers/test-gad.js';
import {
  createSystemInitMessage,
  createAssistantMessage,
  createToolResultMessage,
  createResultMessage,
} from '../helpers/sdk-mock.js';
import type { AgentHooks } from '../../src/hooks/agents-sdk.js';

describe('SDK: Basic Agent Tracking (Read -> Edit workflow)', () => {
  let t: TestGad;
  let hooks: AgentHooks;

  afterEach(() => {
    try { hooks?.close(); } catch { /* already closed */ }
    t?.cleanup();
  });

  it('should track a full Read -> Edit workflow end-to-end', () => {
    const initialContent = 'export function hello() {\n  return "hello";\n}\n';
    t = createTestGad({ 'src/hello.ts': initialContent });
    hooks = t.gad.createAgentHooks();

    const sessionId = 'sdk-basic-session-1';
    const readFilePath = join(t.repoPath, 'src/hello.ts');

    // 1. System init
    hooks.recordMessage(createSystemInitMessage(sessionId));
    expect(hooks.getSessionId()).toBe(sessionId);

    // 2. Assistant decides to read a file
    hooks.recordMessage(createAssistantMessage([
      { type: 'tool_use', id: 'tu-read-1', name: 'Read', input: { file_path: readFilePath } },
    ]));

    // 3. PreToolUse for Read
    hooks.sdkHooks.PreToolUse[0].callback(
      { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: readFilePath } },
      'tu-read-1',
    );

    // 4. PostToolUse for Read
    const readResponse = `1\t${initialContent}`;
    hooks.sdkHooks.PostToolUse[0].callback(
      {
        hook_event_name: 'PostToolUse',
        tool_name: 'Read',
        tool_input: { file_path: readFilePath },
        tool_response: readResponse,
      },
      'tu-read-1',
    );

    // 5. User sends tool_result
    hooks.recordMessage(createToolResultMessage([
      { type: 'tool_result', tool_use_id: 'tu-read-1', content: readResponse },
    ]));

    // 6. Assistant decides to edit
    hooks.recordMessage(createAssistantMessage([
      {
        type: 'tool_use',
        id: 'tu-edit-1',
        name: 'Edit',
        input: {
          file_path: readFilePath,
          old_string: 'return "hello"',
          new_string: 'return "world"',
        },
      },
    ]));

    // 7. PreToolUse for Edit (captures before state)
    hooks.sdkHooks.PreToolUse[0].callback(
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'Edit',
        tool_input: {
          file_path: readFilePath,
          old_string: 'return "hello"',
          new_string: 'return "world"',
        },
      },
      'tu-edit-1',
    );

    // 8. Simulate the edit on disk
    const editedContent = 'export function hello() {\n  return "world";\n}\n';
    writeFileSync(readFilePath, editedContent);

    // 9. PostToolUse for Edit
    hooks.sdkHooks.PostToolUse[0].callback(
      {
        hook_event_name: 'PostToolUse',
        tool_name: 'Edit',
        tool_input: {
          file_path: readFilePath,
          old_string: 'return "hello"',
          new_string: 'return "world"',
        },
        tool_response: 'Edit applied successfully',
      },
      'tu-edit-1',
    );

    // 10. User sends tool_result for edit
    hooks.recordMessage(createToolResultMessage([
      { type: 'tool_result', tool_use_id: 'tu-edit-1', content: 'Edit applied successfully' },
    ]));

    // 11. Final assistant message
    hooks.recordMessage(createAssistantMessage('I have updated hello() to return "world".'));

    // 12. Result message ends session
    hooks.recordMessage(createResultMessage());

    // --- Verify ---

    // Session
    const session = t.gad.sessions.getSession(sessionId);
    expect(session).not.toBeNull();
    expect(session!.id).toBe(sessionId);
    expect(session!.source).toBe('agents_sdk');
    expect(session!.endedAt).not.toBeNull();

    // Turns recorded
    const turns = t.gad.sessions.getTurns(sessionId);
    // assistant (tool_use), tool_result, assistant (tool_use), tool_result, assistant (text), -> 5 turns
    expect(turns.length).toBeGreaterThanOrEqual(5);

    // Tool calls
    const toolCalls = t.gad.toolCalls.getToolCalls(sessionId);
    expect(toolCalls).toHaveLength(2);
    expect(toolCalls[0].toolName).toBe('Read');
    expect(toolCalls[1].toolName).toBe('Edit');

    // Read recorded with content hash
    const reads = t.gad.toolCalls.getReadsForToolCall(toolCalls[0].id);
    expect(reads).toHaveLength(1);
    expect(reads[0].readType).toBe('file');
    expect(reads[0].filePath).toBe('src/hello.ts');
    expect(reads[0].contentHash).toBeDefined();
    expect(reads[0].contentHash!.length).toBeGreaterThan(0);

    // Mutation recorded
    const mutations = t.gad.toolCalls.getMutationsForToolCall(toolCalls[1].id);
    expect(mutations).toHaveLength(1);
    expect(mutations[0].filePath).toBe('src/hello.ts');
    expect(mutations[0].mutationType).toBe('edit');
    expect(mutations[0].beforeHash).not.toBeNull();
    expect(mutations[0].afterHash).not.toBeNull();
    expect(mutations[0].beforeHash).not.toBe(mutations[0].afterHash);
    expect(mutations[0].oldString).toBe('return "hello"');
    expect(mutations[0].newString).toBe('return "world"');
  });

  it('should auto-create session if no system init message sent', () => {
    t = createTestGad({ 'src/file.ts': 'const a = 1;\n' });
    hooks = t.gad.createAgentHooks();

    const filePath = join(t.repoPath, 'src/file.ts');

    // Jump straight to tool use without system init
    hooks.sdkHooks.PreToolUse[0].callback(
      { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: filePath } },
      'tu-read-auto',
    );
    hooks.sdkHooks.PostToolUse[0].callback(
      {
        hook_event_name: 'PostToolUse',
        tool_name: 'Read',
        tool_input: { file_path: filePath },
        tool_response: 'const a = 1;\n',
      },
      'tu-read-auto',
    );

    // Session should be created automatically by PostToolUse
    const sid = hooks.getSessionId();
    expect(sid).toBeDefined();
    const session = t.gad.sessions.getSession(sid!);
    expect(session).not.toBeNull();
    expect(session!.source).toBe('agents_sdk');
  });

  it('should record read with source blob hash from disk', () => {
    const content = 'export const data = [1, 2, 3];\n';
    t = createTestGad({ 'data.ts': content });
    hooks = t.gad.createAgentHooks();

    hooks.recordMessage(createSystemInitMessage('read-hash-session'));

    const filePath = join(t.repoPath, 'data.ts');

    hooks.sdkHooks.PreToolUse[0].callback(
      { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: filePath } },
      'tu-read-hash',
    );

    // The tool response might be a partial read (with line numbers)
    const partialResponse = '1\texport const data = [1, 2, 3];\n';
    hooks.sdkHooks.PostToolUse[0].callback(
      {
        hook_event_name: 'PostToolUse',
        tool_name: 'Read',
        tool_input: { file_path: filePath },
        tool_response: partialResponse,
      },
      'tu-read-hash',
    );

    const sid = hooks.getSessionId()!;
    const toolCalls = t.gad.toolCalls.getToolCalls(sid);
    const reads = t.gad.toolCalls.getReadsForToolCall(toolCalls[0].id);

    expect(reads).toHaveLength(1);
    expect(reads[0].contentHash).toBeDefined();
    // sourceBlobHash should be from the full file on disk
    expect(reads[0].sourceBlobHash).toBeDefined();
    // They should differ because contentHash is from the tool response (with line numbers)
    // and sourceBlobHash is from the raw file
    expect(reads[0].contentHash).not.toBe(reads[0].sourceBlobHash);
  });

  it('should handle Write (new file creation) tracking', () => {
    t = createTestGad({ 'existing.ts': 'old content\n' });
    hooks = t.gad.createAgentHooks();

    hooks.recordMessage(createSystemInitMessage('write-session'));

    const newFilePath = join(t.repoPath, 'brand-new.ts');

    // PreToolUse for Write - file doesn't exist yet
    hooks.sdkHooks.PreToolUse[0].callback(
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'Write',
        tool_input: { file_path: newFilePath, content: 'new file content\n' },
      },
      'tu-write-new',
    );

    // Simulate the write on disk
    writeFileSync(newFilePath, 'new file content\n');

    // PostToolUse for Write
    hooks.sdkHooks.PostToolUse[0].callback(
      {
        hook_event_name: 'PostToolUse',
        tool_name: 'Write',
        tool_input: { file_path: newFilePath, content: 'new file content\n' },
        tool_response: 'File written successfully',
      },
      'tu-write-new',
    );

    const sid = hooks.getSessionId()!;
    const toolCalls = t.gad.toolCalls.getToolCalls(sid);
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0].toolName).toBe('Write');
    expect(toolCalls[0].isMutation).toBe(true);

    const mutations = t.gad.toolCalls.getMutationsForToolCall(toolCalls[0].id);
    expect(mutations).toHaveLength(1);
    expect(mutations[0].filePath).toBe('brand-new.ts');
    expect(mutations[0].beforeHash).toBeNull();
    expect(mutations[0].afterHash).not.toBeNull();
    expect(mutations[0].mutationType).toBe('create');
  });
});
