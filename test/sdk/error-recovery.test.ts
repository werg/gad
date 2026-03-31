import { describe, it, expect, afterEach } from 'vitest';
import { join } from 'node:path';
import { createTestGad, type TestGad } from '../helpers/test-gad.js';
import { createSystemInitMessage } from '../helpers/sdk-mock.js';
import type { AgentHooks } from '../../src/hooks/agents-sdk.js';

describe('SDK: Error Recovery', () => {
  let t: TestGad;
  let hooks: AgentHooks;

  afterEach(() => {
    try { hooks?.close(); } catch { /* */ }
    t?.cleanup();
  });

  it('should handle PostToolUse without prior PreToolUse (missing pre-state)', () => {
    t = createTestGad({ 'src/file.ts': 'const x = 1;\n' });
    hooks = t.gad.createAgentHooks();
    hooks.recordMessage(createSystemInitMessage('error-recovery-1'));

    const filePath = join(t.repoPath, 'src/file.ts');

    // Call PostToolUse directly without PreToolUse
    expect(() => {
      hooks.sdkHooks.PostToolUse[0].callback(
        {
          hook_event_name: 'PostToolUse',
          tool_name: 'Read',
          tool_input: { file_path: filePath },
          tool_response: 'const x = 1;\n',
        },
        'tu-orphan-read',
      );
    }).not.toThrow();

    // Tool call should still be recorded
    const sid = hooks.getSessionId()!;
    const toolCalls = t.gad.toolCalls.getToolCalls(sid);
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0].toolName).toBe('Read');

    // Read should still be recorded
    const reads = t.gad.toolCalls.getReadsForToolCall(toolCalls[0].id);
    expect(reads).toHaveLength(1);
    expect(reads[0].readType).toBe('file');
  });

  it('should handle PostToolUse for Edit without PreToolUse (no before hash)', () => {
    t = createTestGad({ 'src/code.ts': 'let y = 2;\n' });
    hooks = t.gad.createAgentHooks();
    hooks.recordMessage(createSystemInitMessage('error-recovery-2'));

    const filePath = join(t.repoPath, 'src/code.ts');

    // PostToolUse for Edit without PreToolUse - beforeHash will be null from pre-state
    expect(() => {
      hooks.sdkHooks.PostToolUse[0].callback(
        {
          hook_event_name: 'PostToolUse',
          tool_name: 'Edit',
          tool_input: {
            file_path: filePath,
            old_string: 'let y = 2',
            new_string: 'let y = 3',
          },
          tool_response: 'Edit applied',
        },
        'tu-orphan-edit',
      );
    }).not.toThrow();

    const sid = hooks.getSessionId()!;
    const toolCalls = t.gad.toolCalls.getToolCalls(sid);
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0].toolName).toBe('Edit');
    expect(toolCalls[0].isMutation).toBe(true);

    // Mutation should still be recorded, but beforeHash will be null
    const mutations = t.gad.toolCalls.getMutationsForToolCall(toolCalls[0].id);
    expect(mutations).toHaveLength(1);
    expect(mutations[0].beforeHash).toBeNull();
    expect(mutations[0].afterHash).not.toBeNull();
  });
});
