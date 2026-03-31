import { describe, it, expect, afterEach } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTestGad, type TestGad } from '../helpers/test-gad.js';
import {
  createSystemInitMessage,
  createResultMessage,
} from '../helpers/sdk-mock.js';
import type { AgentHooks } from '../../src/hooks/agents-sdk.js';

describe('SDK: Concurrent Agents', () => {
  let t: TestGad;
  let hooks1: AgentHooks;
  let hooks2: AgentHooks;

  afterEach(() => {
    try { hooks1?.close(); } catch { /* */ }
    try { hooks2?.close(); } catch { /* */ }
    t?.cleanup();
  });

  it('should handle two concurrent agent sessions without conflict', () => {
    t = createTestGad({
      'src/a.ts': 'const a = 1;\n',
      'src/b.ts': 'const b = 2;\n',
    });

    hooks1 = t.gad.createAgentHooks();
    hooks2 = t.gad.createAgentHooks();

    // Init separate sessions
    hooks1.recordMessage(createSystemInitMessage('session-agent-1'));
    hooks2.recordMessage(createSystemInitMessage('session-agent-2'));

    expect(hooks1.getSessionId()).toBe('session-agent-1');
    expect(hooks2.getSessionId()).toBe('session-agent-2');

    // Agent 1 reads file a
    const fileA = join(t.repoPath, 'src/a.ts');
    hooks1.sdkHooks.PreToolUse[0].callback(
      { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: fileA } },
      'tu-a1-read',
    );
    hooks1.sdkHooks.PostToolUse[0].callback(
      {
        hook_event_name: 'PostToolUse',
        tool_name: 'Read',
        tool_input: { file_path: fileA },
        tool_response: 'const a = 1;\n',
      },
      'tu-a1-read',
    );

    // Agent 2 reads file b
    const fileB = join(t.repoPath, 'src/b.ts');
    hooks2.sdkHooks.PreToolUse[0].callback(
      { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: fileB } },
      'tu-a2-read',
    );
    hooks2.sdkHooks.PostToolUse[0].callback(
      {
        hook_event_name: 'PostToolUse',
        tool_name: 'Read',
        tool_input: { file_path: fileB },
        tool_response: 'const b = 2;\n',
      },
      'tu-a2-read',
    );

    // Agent 1 edits file a
    hooks1.sdkHooks.PreToolUse[0].callback(
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'Edit',
        tool_input: { file_path: fileA, old_string: 'const a = 1;', new_string: 'const a = 10;' },
      },
      'tu-a1-edit',
    );
    writeFileSync(fileA, 'const a = 10;\n');
    hooks1.sdkHooks.PostToolUse[0].callback(
      {
        hook_event_name: 'PostToolUse',
        tool_name: 'Edit',
        tool_input: { file_path: fileA, old_string: 'const a = 1;', new_string: 'const a = 10;' },
        tool_response: 'Edit applied',
      },
      'tu-a1-edit',
    );

    // End both
    hooks1.recordMessage(createResultMessage());
    hooks2.recordMessage(createResultMessage());

    // Verify session 1
    const tc1 = t.gad.toolCalls.getToolCalls('session-agent-1');
    expect(tc1).toHaveLength(2);
    expect(tc1[0].toolName).toBe('Read');
    expect(tc1[1].toolName).toBe('Edit');

    // Verify session 2
    const tc2 = t.gad.toolCalls.getToolCalls('session-agent-2');
    expect(tc2).toHaveLength(1);
    expect(tc2[0].toolName).toBe('Read');

    // Verify both sessions exist
    const s1 = t.gad.sessions.getSession('session-agent-1');
    const s2 = t.gad.sessions.getSession('session-agent-2');
    expect(s1).not.toBeNull();
    expect(s2).not.toBeNull();
    expect(s1!.endedAt).not.toBeNull();
    expect(s2!.endedAt).not.toBeNull();
  });

  it('should record file versions from both agents', () => {
    t = createTestGad({
      'src/shared.ts': 'const x = 0;\n',
    });

    hooks1 = t.gad.createAgentHooks();
    hooks2 = t.gad.createAgentHooks();

    hooks1.recordMessage(createSystemInitMessage('fv-agent-1'));
    hooks2.recordMessage(createSystemInitMessage('fv-agent-2'));

    const filePath = join(t.repoPath, 'src/shared.ts');

    // Agent 1 edits the file
    hooks1.sdkHooks.PreToolUse[0].callback(
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'Edit',
        tool_input: { file_path: filePath, old_string: 'const x = 0;', new_string: 'const x = 1;' },
      },
      'tu-fv1-edit',
    );
    writeFileSync(filePath, 'const x = 1;\n');
    hooks1.sdkHooks.PostToolUse[0].callback(
      {
        hook_event_name: 'PostToolUse',
        tool_name: 'Edit',
        tool_input: { file_path: filePath, old_string: 'const x = 0;', new_string: 'const x = 1;' },
        tool_response: 'done',
      },
      'tu-fv1-edit',
    );

    // Agent 2 edits the file (sequentially)
    hooks2.sdkHooks.PreToolUse[0].callback(
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'Edit',
        tool_input: { file_path: filePath, old_string: 'const x = 1;', new_string: 'const x = 2;' },
      },
      'tu-fv2-edit',
    );
    writeFileSync(filePath, 'const x = 2;\n');
    hooks2.sdkHooks.PostToolUse[0].callback(
      {
        hook_event_name: 'PostToolUse',
        tool_name: 'Edit',
        tool_input: { file_path: filePath, old_string: 'const x = 1;', new_string: 'const x = 2;' },
        tool_response: 'done',
      },
      'tu-fv2-edit',
    );

    hooks1.recordMessage(createResultMessage());
    hooks2.recordMessage(createResultMessage());

    // Both agents' edits should be recorded in file history
    const history = t.gad.getFileHistory('src/shared.ts');
    expect(history.length).toBeGreaterThanOrEqual(2);
  });
});
